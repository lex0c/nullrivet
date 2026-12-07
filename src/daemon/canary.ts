import type { Secret } from '../sandbox/redaction.ts';
import type { DaemonCanary } from './config.ts';
import type { Envelope } from './events.ts';
import { BEAT_ATTEMPT_MS, sendSignal } from './heartbeat.ts';
import type { OutputRecord } from './supervisor.ts';

// A canary is an event the operator's generator makes, on a timer of its own, through a
// collector's real path: the sensor sees it, and the collector delivers it as any other event. Each
// canary that arrives in time renews a check outside the host, which alerts when they stop, whatever
// part of the path broke, the generator included. The daemon passes them on and nothing else: the
// check, not the daemon, knows when one is due. A canary opens no session, uses no budget, and never
// reaches a rule.

// A time as jq's todate writes it: UTC, to the second or finer.
const UTC_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?Z$/;
// How far ahead of the daemon's clock a canary's time may be, for clocks a little apart. A canary
// that claims a later time renews nothing: it would hide a path that delivers late.
const MAX_AHEAD_MS = 60_000;
// The least time between two signals to one check. A canary that comes sooner is counted and passed
// over: the next one is the next attempt, and a flood of canaries makes no flood of requests.
const MIN_GAP_MS = 60_000;

export interface CanaryCounts {
  received: number;
  sent: number;
  failed: number;
  // Passed over: a signal to the check was under way, or sent less than a minute before.
  limited: number;
  // Too old, ahead of the daemon's clock, without a time, or no later than the last in time.
  refused: number;
}

export interface CanaryStats extends CanaryCounts {
  // Canaries of a source and a key no check names.
  unknown: number;
  checks: ({ source: string; key: string } & CanaryCounts)[];
}

// Why a canary renews nothing: its time cannot be read, is ahead of the daemon's clock, is past its
// check's age, or is no later than the last canary in time.
export type RefusalCause = 'unreadable' | 'ahead' | 'late' | 'repeated';

// A time written as UTC_TIME takes it, in milliseconds since the epoch, or null for anything else.
export const utcTime = (text: unknown): number | null => {
  const parts = typeof text === 'string' ? UTC_TIME.exec(text) : null;
  // Date.parse takes a day past the month's end, which the round trip refuses.
  const time = parts === null ? Number.NaN : Date.parse(text as string);
  return parts === null ||
    Number.isNaN(time) ||
    new Date(time).toISOString().slice(0, 19) !== parts[1]
    ? null
    : time;
};

// When a canary was made, from its `data.at`, or why it renews nothing.
export const canaryTime = (
  data: unknown,
  now: number,
  maxAgeMs: number,
): { at: number } | { refused: string; cause: RefusalCause } => {
  const time = utcTime(
    typeof data === 'object' && data !== null ? (data as Record<string, unknown>).at : undefined,
  );
  if (time === null) {
    return {
      refused: 'its data.at is not a UTC time such as 2026-01-31T12:00:00Z',
      cause: 'unreadable',
    };
  }
  // Rounded up, so that the seconds told are always past the limit they broke.
  if (time - now > MAX_AHEAD_MS) {
    return {
      refused: `its data.at is ${Math.ceil((time - now) / 1000)} seconds ahead of the daemon's clock`,
      cause: 'ahead',
    };
  }
  if (now - time > maxAgeMs) {
    return {
      refused: `it is ${Math.ceil((now - time) / 1000)} seconds old, past the ${maxAgeMs / 1000} its check allows`,
      cause: 'late',
    };
  }
  return { at: time };
};

const noCounts = (): CanaryCounts => ({ received: 0, sent: 0, failed: 0, limited: 0, refused: 0 });

// Records are written when a check's state changes, not at every canary: a check that keeps
// failing would otherwise write one each time. Whether its canaries are refused and whether its
// posts are taken are kept apart: a post under way when a canary is refused tells nothing of that
// canary.
interface Check {
  canary: DaemonCanary;
  counts: CanaryCounts;
  sending: boolean;
  lastAttemptAt: number | null;
  // Why the canaries are refused, until one comes in time.
  refused: RefusalCause | null;
  // Whether the last post failed.
  failed: boolean;
  // Whether a refusal or a failure was told since the check last took a post.
  told: boolean;
  // The time of the newest canary in time. One no later renews nothing: a canary replayed or
  // delivered twice would renew its check after its path broke.
  latestAt: number | null;
}

export interface CanaryDeps {
  canaries: readonly DaemonCanary[];
  // Where a canary refused, a signal failed, and their end are told: the daemon's records.
  write: (record: OutputRecord) => void;
  // Taken out of the errors told.
  secrets: readonly Secret[];
  now?: () => number;
  fetch?: typeof fetch;
  attemptMs?: number;
}

const idOf = (source: string, key: string): string => `${source}\0${key}`;

export class Canaries {
  private readonly checks = new Map<string, Check>();
  private unknown = 0;
  private readonly now: () => number;
  private readonly stopped = new AbortController();
  private closed = false;
  private readonly posts = new Set<Promise<void>>();

  constructor(private readonly deps: CanaryDeps) {
    this.now = deps.now ?? Date.now;
    for (const canary of deps.canaries) {
      this.checks.set(idOf(canary.source, canary.key), {
        canary,
        counts: noCounts(),
        sending: false,
        lastAttemptAt: null,
        refused: null,
        failed: false,
        told: false,
        latestAt: null,
      });
    }
  }

  // An event of a canary's source, with its data as read.
  receive(event: Envelope, data: unknown): void {
    if (this.closed) return;
    const check =
      event.key === undefined ? undefined : this.checks.get(idOf(event.source, event.key));
    if (check === undefined) {
      this.unknown += 1;
      return;
    }
    check.counts.received += 1;
    const now = this.now();
    // A clock set back would otherwise hold the next signal off, and refuse the canaries made
    // after it, by as much. The newest canary in time was at most a minute ahead of the clock.
    if (check.lastAttemptAt !== null && check.lastAttemptAt > now) check.lastAttemptAt = null;
    if (check.latestAt !== null && check.latestAt - MAX_AHEAD_MS > now) check.latestAt = null;
    const read = canaryTime(data, now, check.canary.maxAgeMs);
    const time =
      'at' in read && check.latestAt !== null && read.at <= check.latestAt
        ? {
            refused: `its data.at is no later than the last canary's in time, ${new Date(check.latestAt).toISOString()}`,
            cause: 'repeated' as const,
          }
        : read;
    const { source, key } = check.canary;
    if ('refused' in time) {
      check.counts.refused += 1;
      // Told again when the cause changes: the first reason alone would send the operator to a
      // part of the path that may since have been mended.
      if (check.refused !== time.cause) {
        this.deps.write({ type: 'canary.refused', source, key, reason: time.refused });
        check.told = true;
      }
      check.refused = time.cause;
      return;
    }
    check.refused = null;
    check.latestAt = time.at;
    if (check.sending || (check.lastAttemptAt !== null && now - check.lastAttemptAt < MIN_GAP_MS)) {
      check.counts.limited += 1;
      return;
    }
    check.lastAttemptAt = now;
    const post = this.send(check, time.at, now);
    this.posts.add(post);
    void post.finally(() => this.posts.delete(post));
  }

  private async send(check: Check, at: number, now: number): Promise<void> {
    check.sending = true;
    const { source, key } = check.canary;
    const error = await sendSignal(
      check.canary,
      'canary',
      {
        source,
        key,
        generatedAt: new Date(at).toISOString(),
        ageSeconds: Math.max(0, Math.floor((now - at) / 1000)),
      },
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
    check.sending = false;
    // A signal the stop cut short tells nothing of the check.
    if (this.stopped.signal.aborted) return;
    if (error === null) {
      check.counts.sent += 1;
      check.failed = false;
      // Not while a later canary is refused: the post was of an earlier one.
      if (check.told && check.refused === null) {
        this.deps.write({ type: 'canary.restored', source, key });
        check.told = false;
      }
      return;
    }
    check.counts.failed += 1;
    if (!check.failed) {
      this.deps.write({ type: 'canary.failed', source, key, error });
      check.told = true;
    }
    check.failed = true;
  }

  stats(): CanaryStats {
    const checks = [...this.checks.values()].map((check) => ({
      source: check.canary.source,
      key: check.canary.key,
      ...check.counts,
    }));
    const totals = noCounts();
    for (const check of checks) {
      for (const field of Object.keys(totals) as (keyof CanaryCounts)[]) {
        totals[field] += check[field];
      }
    }
    return { ...totals, unknown: this.unknown, checks };
  }

  // Passes no more canaries on, and gives the posts under way up to `ms` to be answered, as the
  // notifications waiting are given theirs: a canary that arrived in time still reaches its check
  // when the daemon ends. The posts still waiting then are ended.
  async drain(ms: number): Promise<void> {
    this.closed = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(this.posts),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
    clearTimeout(timer);
    this.stop();
  }

  // Passes no more canaries on and ends the posts under way, without telling them as failed.
  stop(): void {
    this.closed = true;
    this.stopped.abort();
  }
}
