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
  // Whether a call of `unit` it made has not been seen to end: until it does, it may reach systemd
  // after a later call, and undo it.
  pending(unit: string): boolean;
  // Whether any call it made has not been seen to end.
  busy(): boolean;
}

export interface CallLimits {
  // The time systemd has to answer, which busctl waits: FreezeUnit answers only once the unit is
  // frozen, and a task held in the kernel holds it.
  answerMs: number;
  // How long past that a busctl that did not end is killed, and how long after it is waited for.
  killMs: number;
  graceMs: number;
}

export const CALL_LIMITS: CallLimits = { answerMs: 25_000, killMs: 5_000, graceMs: 5_000 };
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
  private readonly read: (unit: string) => Promise<Result<UnitProperties>>;
  private readonly limits: CallLimits;

  constructor(
    private readonly busctl: string,
    systemctl: string,
    limits: Partial<CallLimits> = {},
    readTimeoutMs = READ_TIMEOUT_MS,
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
    return (this.alive.get(unit) ?? 0) > 0;
  }

  busy(): boolean {
    return this.alive.size > 0;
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
      const settle = (outcome: CallOutcome): void => {
        if (settled) return;
        settled = true;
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
            settle({
              ok: false,
              error: `${method} got no answer in ${(answerMs + killMs) / 1000} seconds, and busctl was not seen to end once killed`,
            }),
          graceMs,
        );
      }, answerMs + killMs);
      child.once('error', (error) => {
        end();
        settle({ ok: false, error: `busctl could not run: ${error.message}` });
      });
      child.once('close', (code, signal) => {
        end();
        settle(
          code === 0
            ? { ok: true }
            : {
                ok: false,
                error:
                  signal === null
                    ? `${method} failed: ${firstLine(stderr) || `busctl exited with ${code}`}`
                    : `${method} got no answer in ${(answerMs + killMs) / 1000} seconds, and busctl was killed`,
              },
        );
      });
    });
  }
}
