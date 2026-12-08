import { type ChildProcess, spawn } from 'node:child_process';
import { trustedExecutable } from '../../trusted-file.ts';
import type { Result } from '../evidence.ts';
import { SYSTEMCTL_LOCATIONS, type UnitProperties, unitReader } from '../unit-state.ts';

// What the executor asks of systemd: FreezeUnit and ThawUnit, through busctl, the two methods its
// D-Bus policy lets its user call besides reading properties, and the properties of a unit,
// through systemctl show, which only reads them. systemctl's own freeze and thaw are not used:
// they call methods besides these.

export type CallOutcome = { ok: true } | { ok: false; error: string };

export interface UnitControl {
  show(unit: string): Promise<Result<UnitProperties>>;
  freeze(unit: string): Promise<CallOutcome>;
  thaw(unit: string): Promise<CallOutcome>;
  // Whether a call of `unit` it made may still be carried out by systemd, after a later call, and
  // undo it: a busctl not seen to end, or a FreezeUnit that got no answer, until systemd was seen
  // carrying it out or a ThawUnit sent after it was answered `lateMs` ago.
  pending(unit: string): boolean;
  // Takes the FreezeUnit of `unit` that got no answer as carried out: the unit's freezer state was
  // read freezing or frozen after it.
  processed(unit: string): void;
  // Takes `unit` as having a FreezeUnit that got no answer: one an earlier executor may have sent,
  // whose answer was not written, and that systemd may still carry out.
  assumeUnanswered(unit: string): void;
  // Whether a call of any unit is pending.
  busy(): boolean;
}

export interface CallLimits {
  // The time systemd has to answer, which busctl waits: FreezeUnit answers only once the unit is
  // frozen, and a task held in the kernel holds it.
  answerMs: number;
  // How long past that a busctl that did not end is killed, and how long after it is waited for.
  killMs: number;
  graceMs: number;
  // How long after a ThawUnit is answered a FreezeUnit sent before it that got no answer may still
  // be carried out. systemd takes the calls of the bus in the order they came, asks polkit whether
  // the caller may make each, and carries a call out once polkit answers, waiting 25 seconds at
  // most, while it takes the next ones: a FreezeUnit may be carried out after a ThawUnit sent after
  // it, but not later than 25 seconds after systemd took the ThawUnit.
  lateMs: number;
}

export const CALL_LIMITS: CallLimits = {
  answerMs: 25_000,
  killMs: 5_000,
  graceMs: 5_000,
  lateMs: 30_000,
};
const READ_TIMEOUT_MS = 5_000;
const SHOWN_ERROR_CHARS = 200;

const BUSCTL_LOCATIONS = ['/usr/bin/busctl', '/bin/busctl', '/run/current-system/sw/bin/busctl'];

const firstLine = (text: string): string =>
  text.trim().split('\n')[0]?.slice(0, SHOWN_ERROR_CHARS) ?? '';

// The busctl and systemctl of the host, files of root's that no one else can replace, or why there
// are none.
export const findSystemd = (): Result<{ busctl: string; systemctl: string }> => {
  const busctl = BUSCTL_LOCATIONS.map(trustedExecutable).find((path) => path !== null) ?? null;
  const systemctl =
    SYSTEMCTL_LOCATIONS.map(trustedExecutable).find((path) => path !== null) ?? null;
  if (busctl === null) {
    return { ok: false, error: `no busctl owned by root in ${BUSCTL_LOCATIONS.join(', ')}` };
  }
  if (systemctl === null) {
    return { ok: false, error: `no systemctl owned by root in ${SYSTEMCTL_LOCATIONS.join(', ')}` };
  }
  return { ok: true, value: { busctl, systemctl } };
};

export class SystemdControl implements UnitControl {
  // The calls of each unit that have not been seen to end.
  private readonly alive = new Map<string, number>();
  // The units with a FreezeUnit that got no answer: null until a ThawUnit of the unit is answered,
  // then the time past which that FreezeUnit can no longer be carried out.
  private readonly unanswered = new Map<string, number | null>();
  private readonly read: (unit: string) => Promise<Result<UnitProperties>>;
  private readonly limits: CallLimits;

  constructor(
    private readonly busctl: string,
    systemctl: string,
    limits: Partial<CallLimits> = {},
    readTimeoutMs = READ_TIMEOUT_MS,
    // A clock that the wall clock's steps do not move.
    private readonly clock: () => number = () => performance.now(),
  ) {
    this.read = unitReader(systemctl, readTimeoutMs);
    this.limits = { ...CALL_LIMITS, ...limits };
  }

  show(unit: string): Promise<Result<UnitProperties>> {
    return this.read(unit);
  }

  freeze(unit: string): Promise<CallOutcome> {
    return this.call('FreezeUnit', unit);
  }

  thaw(unit: string): Promise<CallOutcome> {
    return this.call('ThawUnit', unit);
  }

  pending(unit: string): boolean {
    if ((this.alive.get(unit) ?? 0) > 0) return true;
    const until = this.unanswered.get(unit);
    if (until === undefined) return false;
    if (until !== null && this.clock() >= until) {
      this.unanswered.delete(unit);
      return false;
    }
    return true;
  }

  processed(unit: string): void {
    this.unanswered.delete(unit);
  }

  assumeUnanswered(unit: string): void {
    if (!this.unanswered.has(unit)) this.unanswered.set(unit, null);
  }

  busy(): boolean {
    return this.alive.size > 0 || [...this.unanswered.keys()].some((unit) => this.pending(unit));
  }

  private track(unit: string, change: 1 | -1): void {
    const count = (this.alive.get(unit) ?? 0) + change;
    if (count > 0) this.alive.set(unit, count);
    else this.alive.delete(unit);
  }

  // Calls `method` of systemd's manager on `unit`. A busctl that does not end within systemd's time
  // to answer and the kill's is killed with its group; it counts as pending until it is seen to
  // end, since a message it sent may still be in the bus's queue.
  private call(method: 'FreezeUnit' | 'ThawUnit', unit: string): Promise<CallOutcome> {
    return new Promise((resolve) => {
      const { answerMs, killMs, graceMs } = this.limits;
      let child: ChildProcess;
      try {
        child = spawn(
          this.busctl,
          [
            '--system',
            `--timeout=${answerMs / 1000}`,
            '--',
            'call',
            'org.freedesktop.systemd1',
            '/org/freedesktop/systemd1',
            'org.freedesktop.systemd1.Manager',
            method,
            's',
            unit,
          ],
          { stdio: ['ignore', 'ignore', 'pipe'], env: { LC_ALL: 'C' }, detached: true },
        );
      } catch (error) {
        resolve({ ok: false, error: `busctl could not run: ${(error as Error).message}` });
        return;
      }
      this.track(unit, 1);
      let ended = false;
      let settled = false;
      let stderr = '';
      let grace: ReturnType<typeof setTimeout> | undefined;
      // `answered`: systemd answered the call, or it was never sent.
      const settle = (outcome: CallOutcome, answered: boolean): void => {
        if (settled) return;
        settled = true;
        if (method === 'FreezeUnit' && !answered) this.unanswered.set(unit, null);
        if (method === 'ThawUnit' && answered && this.unanswered.get(unit) === null) {
          this.unanswered.set(unit, this.clock() + this.limits.lateMs);
        }
        resolve(outcome);
      };
      const end = (): void => {
        if (ended) return;
        ended = true;
        this.track(unit, -1);
        clearTimeout(timer);
        clearTimeout(grace);
      };
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < SHOWN_ERROR_CHARS * 4) stderr += chunk.toString();
      });
      const timer = setTimeout(() => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        } catch {
          // ESRCH: the group ended as it was killed.
        }
        grace = setTimeout(
          () =>
            settle(
              {
                ok: false,
                error: `${method} got no answer in ${(answerMs + killMs) / 1000} seconds, and busctl was not seen to end once killed`,
              },
              false,
            ),
          graceMs,
        );
      }, answerMs + killMs);
      child.once('error', (error) => {
        end();
        settle({ ok: false, error: `busctl could not run: ${error.message}` }, true);
      });
      child.once('close', (code, signal) => {
        end();
        if (code === 0) {
          settle({ ok: true }, true);
        } else if (signal !== null) {
          settle(
            {
              ok: false,
              error: `${method} got no answer in ${(answerMs + killMs) / 1000} seconds, and busctl was killed`,
            },
            false,
          );
        } else {
          const shown = firstLine(stderr);
          // busctl's own timeout, which LC_ALL=C words so: the call may not have been taken yet.
          settle(
            { ok: false, error: `${method} failed: ${shown || `busctl exited with ${code}`}` },
            !shown.includes('Connection timed out'),
          );
        }
      });
    });
  }
}
