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
  // undo it: a busctl not seen to end, or a FreezeUnit or ThawUnit that got no answer, until
  // systemd answered a call or a read of the unit sent after it `lateMs` ago. The freezer state
  // does not end it: it does not tell which call made it.
  pending(unit: string): boolean;
  // Takes `unit` as having a call that got no answer: one an earlier executor may have sent, whose
  // answer was not written, and that systemd may still carry out.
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
  // How long after systemd answers a call or a read a call sent before it that got no answer may
  // still be carried out. systemd takes the messages of the bus in the order they came, asks polkit
  // whether the caller may make each call, and carries the call out once polkit answers, whether
  // its caller is still connected or not, while it takes the next messages. It waits for polkit as
  // long as its bus waits for any answer, 25 seconds unless SYSTEMD_BUS_TIMEOUT is set in its
  // environment: a call may be carried out after a later one, but not later than 25 seconds after
  // systemd took the later one.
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
  // The calls of each unit that got no answer: when each was sent, and null until systemd answered
  // a call or a read of the unit sent after it, then the time past which it can no longer be
  // carried out.
  private readonly unanswered = new Map<string, { sentAt: number; until: number | null }[]>();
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

  // systemctl reads the unit through the bus, but for root, which the executor never is.
  async show(unit: string): Promise<Result<UnitProperties>> {
    const sentAt = this.clock();
    const read = await this.read(unit);
    if (read.ok) this.answered(unit, sentAt);
    return read;
  }

  freeze(unit: string): Promise<CallOutcome> {
    return this.call('FreezeUnit', unit);
  }

  thaw(unit: string): Promise<CallOutcome> {
    return this.call('ThawUnit', unit);
  }

  pending(unit: string): boolean {
    if ((this.alive.get(unit) ?? 0) > 0) return true;
    const now = this.clock();
    const left = (this.unanswered.get(unit) ?? []).filter(
      (call) => call.until === null || now < call.until,
    );
    if (left.length === 0) this.unanswered.delete(unit);
    else this.unanswered.set(unit, left);
    return left.length > 0;
  }

  assumeUnanswered(unit: string): void {
    this.unanswered.set(unit, [
      ...(this.unanswered.get(unit) ?? []),
      { sentAt: Number.NEGATIVE_INFINITY, until: null },
    ]);
  }

  busy(): boolean {
    return this.alive.size > 0 || [...this.unanswered.keys()].some((unit) => this.pending(unit));
  }

  // systemd answered a message of `unit` sent at `sentAt`: it took every message sent before.
  private answered(unit: string, sentAt: number): void {
    for (const call of this.unanswered.get(unit) ?? []) {
      if (call.until === null && call.sentAt < sentAt) {
        call.until = this.clock() + this.limits.lateMs;
      }
    }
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
      const sentAt = this.clock();
      this.track(unit, 1);
      let ended = false;
      let settled = false;
      let stderr = '';
      let grace: ReturnType<typeof setTimeout> | undefined;
      // `answered`: systemd carried the call out; `failed`: an error came back, from systemd or the
      // bus, or the call was never sent; `unanswered`: systemd may not have taken it yet.
      const settle = (outcome: CallOutcome, reach: 'answered' | 'failed' | 'unanswered'): void => {
        if (settled) return;
        settled = true;
        if (reach === 'answered') this.answered(unit, sentAt);
        if (reach === 'unanswered') {
          this.unanswered.set(unit, [
            ...(this.unanswered.get(unit) ?? []),
            { sentAt, until: null },
          ]);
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
              'unanswered',
            ),
          graceMs,
        );
      }, answerMs + killMs);
      child.once('error', (error) => {
        end();
        settle({ ok: false, error: `busctl could not run: ${error.message}` }, 'failed');
      });
      child.once('close', (code, signal) => {
        end();
        if (code === 0) {
          settle({ ok: true }, 'answered');
        } else if (signal !== null) {
          settle(
            {
              ok: false,
              error: `${method} got no answer in ${(answerMs + killMs) / 1000} seconds, and busctl was killed`,
            },
            'unanswered',
          );
        } else {
          const shown = firstLine(stderr);
          // busctl's own timeout, which LC_ALL=C words so: the call may not have been taken yet.
          settle(
            { ok: false, error: `${method} failed: ${shown || `busctl exited with ${code}`}` },
            shown.includes('Connection timed out') ? 'unanswered' : 'failed',
          );
        }
      });
    });
  }
}
