import type { Secret } from '../sandbox/redaction.ts';
import type { FindingSeverity } from '../tools/report-finding.ts';
import { type SendDeps, sendNotification } from './channels.ts';
import type { DaemonChannel, DaemonConfig } from './config.ts';
import { type Batch, severityRank } from './events.ts';
import { type Notification, notificationId, notificationsOf } from './notifications.ts';
import type { OutputRecord } from './supervisor.ts';

// Sends the notifications the daemon's records make to the channels their routes name. Each
// channel sends in turn from a queue of its own, so a channel that does not answer holds back
// neither the others nor the sessions.

const MINUTE_MS = 60_000;
// A notification that repeats one sent within this is not sent, unless it routes higher.
const REPEAT_MS = 10 * MINUTE_MS;
// The notifications a channel holds waiting; past it the least severe is dropped.
export const MAX_QUEUED = 100;
// Notifications sent, held to tell their repeats; past it the oldest leave.
const MAX_FINGERPRINTS = 10_000;
// After the drain's time, how long the attempts it ended are given to return.
const STOP_WAIT_MS = 1_000;

export interface NotifierTiming {
  // How long an attempt waits for its answer.
  attemptMs: number;
  // The waits between attempts, one fewer than the attempts.
  backoffMs: readonly number[];
  // The longest a server's request to wait is followed for.
  maxRetryAfterMs: number;
}

export const DEFAULT_NOTIFIER_TIMING: NotifierTiming = {
  attemptMs: 10_000,
  backoffMs: [1_000, 4_000, 16_000],
  maxRetryAfterMs: 60_000,
};

// Every notification a channel is given is sent, told as failed in a notification.failed record,
// or dropped from its full queue and counted.
export interface ChannelStats {
  sent: number;
  // Given up after its attempts, or not sent when the daemon stopped.
  failed: number;
  // Dropped from a full queue.
  dropped: number;
  // Past the channel's limit of a minute, told by count at the minute's end.
  limited: number;
}

export type NotifierConfig = Pick<DaemonConfig, 'rules' | 'output'> & {
  notifications: NonNullable<DaemonConfig['notifications']>;
};

export interface NotifierDeps {
  config: NotifierConfig;
  // Where a failed notification is told: the daemon's records, never a channel.
  write: (record: OutputRecord) => void;
  // Taken out of the texts sent and of the errors told.
  secrets: readonly Secret[];
  now?: () => number;
  fetch?: typeof fetch;
  timing?: NotifierTiming;
}

// Where a notification says the full record is.
export const recordLocation = (config: Pick<DaemonConfig, 'output'>): string =>
  config.output ?? "the daemon's stdout";

// Resolves true after `ms`, or false at once when `signal` aborts.
const pause = (ms: number, signal: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

interface SenderDeps {
  record: string;
  timing: NotifierTiming;
  send: SendDeps;
  write: (record: OutputRecord) => void;
}

class ChannelSender {
  readonly stats: ChannelStats = { sent: 0, failed: 0, dropped: 0, limited: 0 };
  private readonly queue: Notification[] = [];
  private windowStart = Number.NEGATIVE_INFINITY;
  private sentInWindow = 0;
  // What this minute held back, per rule, '' for the daemon's own notifications.
  private readonly limited = new Map<string, { count: number; severity: FindingSeverity }>();
  private sending = false;
  private readonly stopped = new AbortController();
  private readonly idleWaiters: (() => void)[] = [];

  constructor(
    readonly channel: DaemonChannel,
    private readonly deps: SenderDeps,
  ) {}

  // Whether the notification was queued: one past the minute's limit, or dropped from a full
  // queue, was not.
  admit(notification: Notification, now: number): boolean {
    if (this.windowEnded(now)) this.closeWindow(now);
    if (this.sentInWindow < this.channel.perMinute) {
      this.sentInWindow += 1;
      return this.enqueue(notification);
    }
    this.stats.limited += 1;
    const key = notification.rule ?? '';
    const held = this.limited.get(key);
    this.limited.set(key, {
      count: (held?.count ?? 0) + 1,
      severity:
        held === undefined || severityRank(notification.routeSeverity) > severityRank(held.severity)
          ? notification.routeSeverity
          : held.severity,
    });
    return false;
  }

  // A clock set back would otherwise keep the minute from ending.
  private windowEnded(now: number): boolean {
    return now - this.windowStart >= MINUTE_MS || now < this.windowStart;
  }

  // Starts a minute, telling first what the last one held back in one message, at the highest
  // severity it stands for: one per rule could pass the channel's limit by the rules' count.
  closeWindow(now: number): void {
    this.windowStart = now;
    this.sentInWindow = 0;
    if (this.limited.size === 0) return;
    const held = [...this.limited].sort(([, a], [, b]) => b.count - a.count);
    const total = held.reduce((sum, [, { count }]) => sum + count, 0);
    const severity = held.reduce<FindingSeverity>(
      (highest, [, entry]) =>
        severityRank(entry.severity) > severityRank(highest) ? entry.severity : highest,
      'info',
    );
    const from = (rule: string): string => (rule === '' ? 'the daemon' : `the rule ${rule}`);
    const [only] = held;
    this.sentInWindow = 1;
    this.enqueue({
      id: notificationId(),
      type: 'notifications.limited',
      severity,
      routeSeverity: severity,
      ...(held.length === 1 && only !== undefined && only[0] !== '' ? { rule: only[0] } : {}),
      title:
        held.length === 1 && only !== undefined
          ? `+${total} notifications from ${from(only[0])}`
          : `+${total} notifications: ${held.map(([rule, { count }]) => `${count} from ${from(rule)}`).join(', ')}`,
      at: new Date(now).toISOString(),
    });
    this.limited.clear();
  }

  // A minute that held notifications back ends on time, not at the next notification.
  tick(now: number): void {
    if (this.limited.size > 0 && this.windowEnded(now)) this.closeWindow(now);
  }

  // A full queue drops its least severe notification, the oldest of them, for a more severe one,
  // and drops the new one otherwise: a critical one never leaves for a less severe one.
  private enqueue(notification: Notification): boolean {
    if (this.stopped.signal.aborted) {
      this.fail(notification, 0, '');
      return false;
    }
    if (this.queue.length >= MAX_QUEUED) {
      let lowest = 0;
      for (let index = 1; index < this.queue.length; index += 1) {
        const rank = severityRank((this.queue[index] as Notification).routeSeverity);
        if (rank < severityRank((this.queue[lowest] as Notification).routeSeverity)) lowest = index;
      }
      this.stats.dropped += 1;
      const least = (this.queue[lowest] as Notification).routeSeverity;
      if (severityRank(notification.routeSeverity) <= severityRank(least)) return false;
      this.queue.splice(lowest, 1);
    }
    this.queue.push(notification);
    void this.sendAll();
    return true;
  }

  private async sendAll(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    while (this.queue.length > 0 && !this.stopped.signal.aborted) {
      await this.deliver(this.queue.shift() as Notification);
    }
    this.sending = false;
    this.failWaiting();
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  private failWaiting(): void {
    if (!this.stopped.signal.aborted) return;
    for (const notification of this.queue.splice(0)) this.fail(notification, 0, '');
  }

  // Tells a notification not sent. One the daemon stopped before it was sent says so, with the
  // error of its last attempt, if it had one.
  private fail(notification: Notification, attempts: number, error: string): void {
    this.stats.failed += 1;
    const stopped = this.stopped.signal.aborted;
    this.deps.write({
      type: 'notification.failed',
      channel: this.channel.id,
      notification: notification.id,
      kind: notification.type,
      ...(notification.rule === undefined ? {} : { rule: notification.rule }),
      attempts,
      error: !stopped
        ? error
        : error === ''
          ? 'the daemon stopped before it was sent'
          : `the daemon stopped before it was sent; its last attempt: ${error}`,
    });
  }

  private async deliver(notification: Notification): Promise<void> {
    const { timing } = this.deps;
    let attempts = 0;
    let error = '';
    for (;;) {
      attempts += 1;
      const attempt = await sendNotification(
        this.channel,
        notification,
        this.deps.record,
        AbortSignal.any([this.stopped.signal, AbortSignal.timeout(timing.attemptMs)]),
        this.deps.send,
      );
      if (attempt.ok) {
        this.stats.sent += 1;
        return;
      }
      // An attempt the stop cut short is not one.
      if (this.stopped.signal.aborted) {
        this.fail(notification, attempts - 1, error);
        return;
      }
      error = attempt.error;
      if (!attempt.retry || attempts > timing.backoffMs.length) break;
      const wait = Math.min(
        attempt.retryAfterMs ?? (timing.backoffMs[attempts - 1] as number),
        timing.maxRetryAfterMs,
      );
      if (!(await pause(wait, this.stopped.signal))) break;
    }
    this.fail(notification, attempts, error);
  }

  idle(): Promise<void> {
    if (!this.sending && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  // Ends the attempt under way; it and what waits are told as not sent.
  stop(): void {
    this.stopped.abort();
    if (!this.sending) this.failWaiting();
  }
}

export class Notifier {
  private readonly senders = new Map<string, ChannelSender>();
  // Per fingerprint, in the order they were last sent, which is the order they expire in: the
  // highest severity sent and until when it holds repeats back.
  private readonly seen = new Map<string, { rank: number; until: number }>();
  private suppressed = 0;
  private closed = false;
  private readonly now: () => number;

  constructor(private readonly deps: NotifierDeps) {
    this.now = deps.now ?? Date.now;
    const send: SendDeps = {
      now: this.now,
      secrets: deps.secrets,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    };
    for (const channel of deps.config.notifications.channels) {
      this.senders.set(
        channel.id,
        new ChannelSender(channel, {
          record: recordLocation(deps.config),
          timing: deps.timing ?? DEFAULT_NOTIFIER_TIMING,
          send,
          write: deps.write,
        }),
      );
    }
  }

  // The channels the routes send a notification to, each once.
  private sendersOf(notification: Notification): ChannelSender[] {
    const ids = new Set<string>();
    for (const route of this.deps.config.notifications.routes) {
      if (!(route.events as readonly string[]).includes(notification.type)) continue;
      if (
        route.minSeverity !== undefined &&
        severityRank(notification.routeSeverity) < severityRank(route.minSeverity)
      ) {
        continue;
      }
      for (const id of route.channels) ids.add(id);
    }
    return [...ids].flatMap((id) => {
      const sender = this.senders.get(id);
      return sender === undefined ? [] : [sender];
    });
  }

  // Whether a hold is in its time; one more than REPEAT_MS ahead was made before the clock was set
  // back, and has ended.
  private holding(
    held: { rank: number; until: number } | undefined,
    now: number,
  ): held is { rank: number; until: number } {
    return held !== undefined && now < held.until && held.until - now <= REPEAT_MS;
  }

  // Whether the notification repeats one sent within REPEAT_MS at no lower a severity.
  private isRepeat(fingerprint: string, notification: Notification, now: number): boolean {
    const held = this.seen.get(fingerprint);
    return this.holding(held, now) && severityRank(notification.routeSeverity) <= held.rank;
  }

  // Holds the notification's repeats back from now on. Only one a channel queued is held: one
  // every channel held back past its limit or dropped would hold back a repeat no channel was
  // given the text of.
  private remember(fingerprint: string, notification: Notification, now: number): void {
    const rank = severityRank(notification.routeSeverity);
    const held = this.seen.get(fingerprint);
    const holding = this.holding(held, now);
    this.seen.delete(fingerprint);
    this.seen.set(fingerprint, {
      rank: holding ? Math.max(rank, held.rank) : rank,
      until: now + REPEAT_MS,
    });
    if (this.seen.size > MAX_FINGERPRINTS) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }

  // A record the daemon wrote, with the batch of a session's record.
  observe(record: OutputRecord, batch?: Batch): void {
    if (this.closed) return;
    const now = this.now();
    for (const { notification, fingerprint } of notificationsOf(
      record,
      batch,
      this.deps.config,
      this.deps.secrets,
      now,
    )) {
      const senders = this.sendersOf(notification);
      if (senders.length === 0) continue;
      if (fingerprint !== null && this.isRepeat(fingerprint, notification, now)) {
        this.suppressed += 1;
        continue;
      }
      let queued = false;
      for (const sender of senders) queued = sender.admit(notification, now) || queued;
      if (queued && fingerprint !== null) this.remember(fingerprint, notification, now);
    }
  }

  // Once a second: minutes that held notifications back are told, and the fingerprints past
  // their time removed, the oldest first.
  tick(): void {
    const now = this.now();
    for (const sender of this.senders.values()) sender.tick(now);
    for (const [fingerprint, entry] of this.seen) {
      if (this.holding(entry, now)) break;
      this.seen.delete(fingerprint);
    }
  }

  // Takes no more notifications, tells what this minute held back, and waits `ms` at most for the
  // channels to send what waits; what is left then is told as not sent.
  async drain(ms: number): Promise<void> {
    this.closed = true;
    const now = this.now();
    for (const sender of this.senders.values()) sender.closeWindow(now);
    const idle = Promise.all([...this.senders.values()].map((sender) => sender.idle()));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = await Promise.race([
      idle.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), ms);
      }),
    ]);
    clearTimeout(timer);
    if (late) {
      for (const sender of this.senders.values()) sender.stop();
      // An attempt that does not return on its signal does not hold the daemon's end.
      await Promise.race([idle, new Promise((resolve) => setTimeout(resolve, STOP_WAIT_MS))]);
    }
  }

  stats(): { suppressed: number; channels: Record<string, ChannelStats> } {
    return {
      suppressed: this.suppressed,
      channels: Object.fromEntries(
        [...this.senders].map(([id, sender]) => [id, { ...sender.stats }]),
      ),
    };
  }
}

// Sends one test notification to every channel, once each, and says what became of it: null when
// it was delivered, or why not.
export const testChannels = async (
  config: NotifierConfig,
  secrets: readonly Secret[],
  deps: { fetch?: typeof fetch; now?: () => number; attemptMs?: number } = {},
): Promise<{ channel: DaemonChannel; error: string | null }[]> => {
  const now = deps.now ?? Date.now;
  const notification: Notification = {
    id: notificationId(),
    type: 'test',
    severity: 'info',
    routeSeverity: 'info',
    title: 'a test notification of the nullrivet daemon',
    at: new Date(now()).toISOString(),
  };
  return Promise.all(
    config.notifications.channels.map(async (channel) => {
      const attempt = await sendNotification(
        channel,
        notification,
        recordLocation(config),
        AbortSignal.timeout(deps.attemptMs ?? DEFAULT_NOTIFIER_TIMING.attemptMs),
        { now, secrets, ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }) },
      );
      return { channel, error: attempt.ok ? null : attempt.error };
    }),
  );
};
