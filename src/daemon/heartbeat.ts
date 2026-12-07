import type { Secret } from '../sandbox/redaction.ts';
import { post, type SendDeps, signatureHeaders } from './channels.ts';
import type { DaemonHeartbeat } from './config.ts';
import { notificationId } from './notifications.ts';
import type { Notifier } from './notifier.ts';
import type { OutputRecord, Supervisor } from './supervisor.ts';

// Sends a beat to a check outside the host once an interval, while the daemon can vouch for its
// pipeline: the check alerts when the beats stop. A daemon that hangs or stops sends none, and one
// whose pipeline is broken withholds them. A beat is not a notification: no route, limit or repeat
// applies to it, it is tried once, and a beat withheld or failed is told in the records only.

// How long a beat waits for its answer. The shortest interval is three times as long, so one beat
// ends before the next is due.
export const BEAT_ATTEMPT_MS = 10_000;

export interface HeartbeatStatus {
  // Why the daemon cannot vouch for its pipeline now, or null.
  problem: string | null;
  // The runtime's facts a beat carries.
  facts: Record<string, unknown>;
}

export interface HeartbeatStats {
  sent: number;
  failed: number;
  withheld: number;
}

// What a beat of the daemon says now. Its problem names every reason the daemon cannot vouch for
// its pipeline: an input that closed brings no more events; a channel whose last notification was
// given up gives no sign that it would deliver the next; a budget that holds sessions back leaves
// events unread; a session that runs past every limit it holds keeps its place of the
// concurrency, and the events behind it wait; a rule whose checks are held by its filesystem runs
// no session until they end; a budget file that cannot be written would let a restart spend the
// budget again, and a follow file that cannot be written would let a restart lose the requests
// the daemon follows. `notifier` is null without channels; `unsaved` says why each file the
// daemon keeps could not be written, or null.
export const heartbeatStatus = (
  version: string,
  supervisor: Pick<Supervisor, 'health'>,
  notifier: Pick<Notifier, 'failing' | 'stats'> | null,
  closedInputs: readonly string[],
  unsaved: readonly (string | null)[] = [],
): HeartbeatStatus => {
  const health = supervisor.health();
  const problems = [
    ...closedInputs.map((input) => `the input ${input} closed`),
    ...(notifier?.failing() ?? []).map(
      (channel) => `the channel ${channel} failed its last notification`,
    ),
    ...(health.budgetHeld ? ['the hourly budget holds sessions back'] : []),
    ...(health.overdue === 0
      ? []
      : [
          health.overdue === 1
            ? 'a session runs past every limit it holds'
            : `${health.overdue} sessions run past every limit they hold`,
        ]),
    ...(health.stalledChecks === 0
      ? []
      : [
          health.stalledChecks === 1
            ? 'the checks before a session of a rule did not end in time and still run'
            : `the checks before a session of ${health.stalledChecks} rules did not end in time and still run`,
        ]),
    ...unsaved.filter((problem) => problem !== null),
  ];
  return {
    problem: problems.length === 0 ? null : problems.join('; '),
    facts: {
      version,
      sessions: {
        running: health.running,
        queued: health.queued,
        started: health.started,
        failed: health.failed,
      },
      events: { dropped: health.dropped },
      ...(notifier === null
        ? {}
        : {
            notifications: {
              failed: Object.values(notifier.stats().channels).reduce(
                (sum, channel) => sum + channel.failed,
                0,
              ),
            },
          }),
    },
  };
};

// Posts one signal to a check outside the host, a beat or a canary's, signed when the check has a
// key. Resolves null when the server took it, or why it did not, without the URL, which is the
// check's credential.
export const sendSignal = async (
  check: Pick<DaemonHeartbeat, 'url' | 'secret'>,
  type: 'heartbeat' | 'canary',
  facts: Record<string, unknown>,
  signal: AbortSignal,
  deps: SendDeps = {},
): Promise<string | null> => {
  const now = (deps.now ?? Date.now)();
  const id = notificationId();
  const body = JSON.stringify({
    v: 1,
    type,
    id,
    at: new Date(now).toISOString(),
    ...facts,
  });
  const answer = await post(
    {
      url: check.url,
      headers: {
        'content-type': 'application/json',
        ...(check.secret === undefined ? {} : signatureHeaders(check.secret, id, body, now)),
      },
      body,
    },
    signal,
    deps,
  );
  if (typeof answer === 'string') return answer;
  await answer.body?.cancel().catch(() => undefined);
  return answer.ok ? null : `the server answered HTTP ${answer.status}`;
};

export interface HeartbeatDeps {
  heartbeat: DaemonHeartbeat;
  status: () => HeartbeatStatus;
  // Where a beat withheld or failed is told: the daemon's records.
  write: (record: OutputRecord) => void;
  // Taken out of the errors told.
  secrets: readonly Secret[];
  now?: () => number;
  fetch?: typeof fetch;
  attemptMs?: number;
}

export class Heartbeat {
  readonly stats: HeartbeatStats = { sent: 0, failed: 0, withheld: 0 };
  private readonly now: () => number;
  private readonly startedAt: number;
  private nextAt: number;
  private sending = false;
  private readonly stopped = new AbortController();
  // What the last beat due came to, and why it was withheld. A record is written when that
  // changes, not at every beat: a reason that lasts would otherwise write one a minute.
  private last: 'sent' | 'failed' | 'withheld' = 'sent';
  private withheldFor = '';

  constructor(private readonly deps: HeartbeatDeps) {
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    this.nextAt = this.startedAt;
  }

  // Once a second: the beat that is due is sent, or withheld. One still under way holds the next
  // back, so that beats never overlap.
  tick(): void {
    if (this.sending || this.stopped.signal.aborted) return;
    const now = this.now();
    const every = this.deps.heartbeat.intervalMs;
    // A clock set back would otherwise hold the next beat off by as much.
    if (this.nextAt - now > every) this.nextAt = now;
    if (now < this.nextAt) return;
    this.nextAt = now + every;
    const { problem, facts } = this.deps.status();
    if (problem !== null) {
      this.stats.withheld += 1;
      if (this.last !== 'withheld' || this.withheldFor !== problem) {
        this.deps.write({ type: 'heartbeat.withheld', reason: problem });
      }
      this.last = 'withheld';
      this.withheldFor = problem;
      return;
    }
    void this.send({
      uptimeSeconds: Math.max(0, Math.floor((now - this.startedAt) / 1000)),
      ...facts,
    });
  }

  private async send(facts: Record<string, unknown>): Promise<void> {
    this.sending = true;
    const error = await sendSignal(
      this.deps.heartbeat,
      'heartbeat',
      facts,
      AbortSignal.any([
        this.stopped.signal,
        AbortSignal.timeout(this.deps.attemptMs ?? BEAT_ATTEMPT_MS),
      ]),
      {
        now: this.now,
        secrets: this.deps.secrets,
        ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }),
      },
    );
    this.sending = false;
    // A beat the stop cut short tells nothing of the check.
    if (this.stopped.signal.aborted) return;
    if (error === null) {
      this.stats.sent += 1;
      if (this.last !== 'sent') this.deps.write({ type: 'heartbeat.restored' });
      this.last = 'sent';
      return;
    }
    this.stats.failed += 1;
    if (this.last !== 'failed') this.deps.write({ type: 'heartbeat.failed', error });
    this.last = 'failed';
  }

  // Sends no more beats and ends the one under way: a daemon that stops no longer vouches for its
  // pipeline.
  stop(): void {
    this.stopped.abort();
  }
}
