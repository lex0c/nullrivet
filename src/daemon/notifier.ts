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
// A notification that repeats one a channel delivered within this is not given to it again,
// unless it routes higher.
const REPEAT_MS = 10 * MINUTE_MS;
// The notifications a channel holds waiting; past it the least severe is dropped.
export const MAX_QUEUED = 100;
// What the channels hold of the notifications they were given, to tell repeats, each channel its
// share; past it the oldest leave.
const MAX_FINGERPRINTS = 10_000;
// After the drain's time, how long the attempts it ended are given to return.
const STOP_WAIT_MS = 1_000;
// The sessions a summary of what a minute held back names to the watch, one notification of each.
export const MAX_HELD_SESSIONS = 32;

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

// Of a minute's places, the share only a critical notification takes: a flood of less severe ones
// does not leave a critical one a mere count at the minute's end. The limit holds for every
// notification, critical ones included.
export const criticalReserve = (perMinute: number): number => Math.floor(perMinute / 5);

// Every notification a channel is given is sent, told as failed in a notification.failed record,
// dropped from its full queue, held back past its limit, or held back as a repeat, and counted.
export interface ChannelStats {
  sent: number;
  // Given up after its attempts, or not sent when the daemon stopped.
  failed: number;
  // Dropped from a full queue.
  dropped: number;
  // Past the channel's limit of a minute, told by count at the minute's end.
  limited: number;
  // Repeats of one it delivered, or has still to send.
  suppressed: number;
}

export type NotifierConfig = Pick<DaemonConfig, 'rules' | 'output'> & {
  notifications: NonNullable<DaemonConfig['notifications']>;
};

// What became of a notification a channel took to send: delivered, given up after its attempts or
// at the daemon's stop, or dropped from the channel's full queue.
export type DeliveryOutcome = 'sent' | 'failed' | 'dropped';

// A notification a channel took, told once what became of it.
export interface Delivery {
  ended(outcome: DeliveryOutcome, attempts: number): void;
}

// Follows the notifications, for the telemetry. It must not throw: it runs on the notifications'
// path.
export interface DeliveryWatch {
  // A notification made of a record, with the batch of the session it tells of.
  made(notification: Notification, batch: Batch | undefined): void;
  // A channel took a notification to send. A notification held back as a repeat, or past the
  // channel's limit, is not taken; the summary of a minute's is, with `held`, a notification of
  // each of the first MAX_HELD_SESSIONS sessions it held back.
  taken(
    channel: string,
    notification: Notification,
    held: readonly Notification[],
  ): Delivery | undefined;
}

export interface NotifierDeps {
  config: NotifierConfig;
  // Where a failed notification is told: the daemon's records, never a channel.
  write: (record: OutputRecord) => void;
  // Taken out of the texts sent and of the errors told.
  secrets: readonly Secret[];
  now?: () => number;
  fetch?: typeof fetch;
  timing?: NotifierTiming;
  watch?: DeliveryWatch;
}

// Where a notification says the full record is.
export const recordLocation = (config: Pick<DaemonConfig, 'output'>): string =>
  config.output ?? "the daemon's stdout";

interface SenderDeps {
  record: string;
  timing: NotifierTiming;
  send: SendDeps;
  write: (record: OutputRecord) => void;
  now: () => number;
  maxHolds: number;
  taken: (notification: Notification, held: readonly Notification[]) => Delivery | undefined;
}

// What a channel was given of one fingerprint: the highest severity it delivered and until when
// that holds repeats back, and the notifications of it queued or under way, by id, with the rank
// of their severity. Only what was delivered, or is still to be, holds a repeat back: one that
// failed or was dropped holds nothing.
interface Hold {
  delivered: { rank: number; until: number } | null;
  pending: Map<string, number>;
}

interface Queued {
  notification: Notification;
  fingerprint: string | null;
  // What its attempts came to: their count, the error of the last, and the wait before the next,
  // kept while it gives its turn to a graver notification.
  attempts: number;
  error: string;
  wait: number | null;
  delivery: Delivery | undefined;
}

class ChannelSender {
  readonly stats: ChannelStats = { sent: 0, failed: 0, dropped: 0, limited: 0, suppressed: 0 };
  // The last notification it finished with was given up: none was delivered since.
  failing = false;
  private readonly queue: Queued[] = [];
  // Per fingerprint, in the order of their last delivery, which is the order they expire in.
  private readonly holds = new Map<string, Hold>();
  private windowStart = Number.NEGATIVE_INFINITY;
  private sentInWindow = 0;
  // What this minute held back, per rule, '' for the daemon's own notifications.
  private readonly limited = new Map<string, { count: number; severity: FindingSeverity }>();
  // A notification of each of the first sessions this minute held back.
  private readonly held: Notification[] = [];
  private sending = false;
  // Set while the notification under way waits for its next attempt: told the severity of each
  // notification that comes to wait.
  private arrived: ((rank: number) => void) | null = null;
  // Until when, by the monotonic clock, the server asked the channel to wait: no notification is
  // tried before it, graver ones included, since such a request holds for the client, not for the
  // notification it answered.
  private heldUntil = Number.NEGATIVE_INFINITY;
  private readonly stopped = new AbortController();
  private readonly idleWaiters: (() => void)[] = [];

  constructor(
    readonly channel: DaemonChannel,
    private readonly deps: SenderDeps,
  ) {}

  private queued(
    notification: Notification,
    fingerprint: string | null,
    held: readonly Notification[] = [],
  ): Queued {
    return {
      notification,
      fingerprint,
      attempts: 0,
      error: '',
      wait: null,
      delivery: this.deps.taken(notification, held),
    };
  }

  private ended(item: Queued, outcome: DeliveryOutcome): void {
    item.delivery?.ended(outcome, item.attempts);
  }

  // A delivery that still holds repeats back; one more than REPEAT_MS ahead was made before the
  // clock was set back, and has ended.
  private inTime(
    delivered: Hold['delivered'],
    now: number,
  ): delivered is { rank: number; until: number } {
    return delivered !== null && now < delivered.until && delivered.until - now <= REPEAT_MS;
  }

  // Whether a notification of this fingerprint and rank repeats one the channel delivered, or has
  // still to send, at no lower a severity.
  private isRepeat(fingerprint: string, rank: number, now: number): boolean {
    const hold = this.holds.get(fingerprint);
    if (hold === undefined) return false;
    const delivered = this.inTime(hold.delivered, now) ? hold.delivered.rank : -1;
    return rank <= Math.max(delivered, ...hold.pending.values());
  }

  admit(notification: Notification, fingerprint: string | null, now: number): void {
    if (
      fingerprint !== null &&
      this.isRepeat(fingerprint, severityRank(notification.routeSeverity), now)
    ) {
      this.stats.suppressed += 1;
      return;
    }
    if (this.windowEnded(now)) this.closeWindow(now);
    const room =
      notification.routeSeverity === 'critical'
        ? this.channel.perMinute
        : this.channel.perMinute - criticalReserve(this.channel.perMinute);
    if (this.sentInWindow < room) {
      this.sentInWindow += 1;
      this.enqueue(this.queued(notification, fingerprint));
      return;
    }
    this.stats.limited += 1;
    const { session } = notification;
    if (
      session !== undefined &&
      this.held.length < MAX_HELD_SESSIONS &&
      !this.held.some((other) => other.session === session)
    ) {
      this.held.push(notification);
    }
    const key = notification.rule ?? '';
    const held = this.limited.get(key);
    this.limited.set(key, {
      count: (held?.count ?? 0) + 1,
      severity:
        held === undefined || severityRank(notification.routeSeverity) > severityRank(held.severity)
          ? notification.routeSeverity
          : held.severity,
    });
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
    const summary: Notification = {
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
    };
    this.enqueue(this.queued(summary, null, this.held.splice(0)));
    this.limited.clear();
  }

  // Once a second: a minute that held notifications back ends on time, not at the next
  // notification, and the holds past their time are removed, the oldest first.
  tick(now: number): void {
    if (this.limited.size > 0 && this.windowEnded(now)) this.closeWindow(now);
    for (const [fingerprint, hold] of this.holds) {
      if (hold.pending.size > 0) continue;
      if (this.inTime(hold.delivered, now)) break;
      this.holds.delete(fingerprint);
    }
  }

  // Keeps the holds within the channel's share, the oldest leaving first.
  private bound(): void {
    if (this.holds.size <= this.deps.maxHolds) return;
    const oldest = this.holds.keys().next().value;
    if (oldest !== undefined) this.holds.delete(oldest);
  }

  private pending(item: Queued): void {
    if (item.fingerprint === null) return;
    let hold = this.holds.get(item.fingerprint);
    if (hold === undefined) {
      hold = { delivered: null, pending: new Map() };
      this.holds.set(item.fingerprint, hold);
      this.bound();
    }
    hold.pending.set(item.notification.id, severityRank(item.notification.routeSeverity));
  }

  // A notification that failed, or was dropped, holds its repeats back no more.
  private release(item: Queued): void {
    if (item.fingerprint === null) return;
    const hold = this.holds.get(item.fingerprint);
    if (hold === undefined) return;
    hold.pending.delete(item.notification.id);
    if (hold.pending.size === 0 && hold.delivered === null) this.holds.delete(item.fingerprint);
  }

  // A notification delivered holds its repeats back from now on, at the highest severity
  // delivered of it within that time.
  private delivered(item: Queued): void {
    if (item.fingerprint === null) return;
    const now = this.deps.now();
    const hold = this.holds.get(item.fingerprint) ?? { delivered: null, pending: new Map() };
    hold.pending.delete(item.notification.id);
    const rank = severityRank(item.notification.routeSeverity);
    hold.delivered = {
      rank: this.inTime(hold.delivered, now) ? Math.max(rank, hold.delivered.rank) : rank,
      until: now + REPEAT_MS,
    };
    // Moved to the end, the order the holds expire in.
    this.holds.delete(item.fingerprint);
    this.holds.set(item.fingerprint, hold);
    this.bound();
  }

  private rankAt(index: number): number {
    return severityRank((this.queue[index] as Queued).notification.routeSeverity);
  }

  // A full queue drops its least severe notification, the oldest of them, for a more severe one,
  // and drops the new one otherwise: a critical one never leaves for a less severe one.
  private enqueue(item: Queued): void {
    if (this.stopped.signal.aborted) {
      this.fail(item);
      return;
    }
    if (this.queue.length >= MAX_QUEUED) {
      let lowest = 0;
      for (let index = 1; index < this.queue.length; index += 1) {
        if (this.rankAt(index) < this.rankAt(lowest)) lowest = index;
      }
      this.stats.dropped += 1;
      if (severityRank(item.notification.routeSeverity) <= this.rankAt(lowest)) {
        this.ended(item, 'dropped');
        return;
      }
      const [evicted] = this.queue.splice(lowest, 1);
      if (evicted !== undefined) {
        this.release(evicted);
        this.ended(evicted, 'dropped');
      }
    }
    this.queue.push(item);
    this.pending(item);
    this.arrived?.(severityRank(item.notification.routeSeverity));
    void this.sendAll();
  }

  // The gravest notification waiting, the first of them to arrive. One that gave its turn is put
  // back first: it came before every notification as grave as itself still waiting.
  private next(): Queued {
    let gravest = 0;
    for (let index = 1; index < this.queue.length; index += 1) {
      if (this.rankAt(index) > this.rankAt(gravest)) gravest = index;
    }
    return this.queue.splice(gravest, 1)[0] as Queued;
  }

  private async sendAll(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    while (this.queue.length > 0 && !this.stopped.signal.aborted) {
      await this.deliver(this.next());
    }
    this.sending = false;
    this.failWaiting();
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  private failWaiting(): void {
    if (!this.stopped.signal.aborted) return;
    for (const item of this.queue.splice(0)) this.fail(item);
  }

  // Tells a notification not sent. One the daemon stopped before it was sent says so, with the
  // error of its last attempt, if it had one.
  private fail(item: Queued): void {
    const { notification, attempts, error } = item;
    this.release(item);
    this.ended(item, 'failed');
    this.stats.failed += 1;
    const stopped = this.stopped.signal.aborted;
    // One the stop kept from being sent says nothing of the channel.
    if (!stopped) this.failing = true;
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

  // Tries a notification until it is delivered or given up. Between its attempts it gives its turn
  // to a graver notification that came to wait, which would otherwise wait for all of them, a
  // minute or more on a channel that does not answer, and takes it back with the attempts it made
  // and its whole wait still to come. An attempt under way is never cut short for it: the server
  // may have acted on its request. The graver one still waits for the time the server asked for.
  private async deliver(item: Queued): Promise<void> {
    const { notification } = item;
    const { timing } = this.deps;
    for (;;) {
      if (item.wait !== null) {
        const waited = await this.pause(item, item.wait);
        if (waited === 'graver') {
          this.queue.unshift(item);
          return;
        }
        if (waited === 'stopped') break;
        item.wait = null;
      }
      const held = this.heldUntil - performance.now();
      if (held > 0) {
        const waited = await this.pause(item, held);
        if (waited === 'graver') {
          this.queue.unshift(item);
          return;
        }
        if (waited === 'stopped') break;
      }
      item.attempts += 1;
      const attempt = await sendNotification(
        this.channel,
        notification,
        this.deps.record,
        AbortSignal.any([this.stopped.signal, AbortSignal.timeout(timing.attemptMs)]),
        this.deps.send,
      );
      if (attempt.ok) {
        this.stats.sent += 1;
        this.failing = false;
        this.delivered(item);
        this.ended(item, 'sent');
        return;
      }
      // An attempt the stop cut short is not one.
      if (this.stopped.signal.aborted) {
        item.attempts -= 1;
        break;
      }
      item.error = attempt.error;
      if (attempt.retryAfterMs !== undefined) {
        this.heldUntil = performance.now() + Math.min(attempt.retryAfterMs, timing.maxRetryAfterMs);
      }
      if (!attempt.retry || item.attempts > timing.backoffMs.length) break;
      item.wait = Math.min(
        attempt.retryAfterMs ?? (timing.backoffMs[item.attempts - 1] as number),
        timing.maxRetryAfterMs,
      );
    }
    this.fail(item);
  }

  // Waits `ms` before the item's next attempt: 'due' once they passed, 'graver' as soon as a
  // notification graver than the item waits, 'stopped' when the daemon stops.
  private pause(item: Queued, ms: number): Promise<'due' | 'graver' | 'stopped'> {
    const rank = severityRank(item.notification.routeSeverity);
    const { signal } = this.stopped;
    if (signal.aborted) return Promise.resolve('stopped');
    for (let index = 0; index < this.queue.length; index += 1) {
      if (this.rankAt(index) > rank) return Promise.resolve('graver');
    }
    return new Promise((resolve) => {
      const end = (outcome: 'due' | 'graver' | 'stopped'): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.arrived = null;
        resolve(outcome);
      };
      const onAbort = (): void => end('stopped');
      const timer = setTimeout(() => end('due'), ms);
      signal.addEventListener('abort', onAbort, { once: true });
      this.arrived = (arrivedRank) => {
        if (arrivedRank > rank) end('graver');
      };
    });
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
  private closed = false;
  private readonly now: () => number;

  constructor(private readonly deps: NotifierDeps) {
    this.now = deps.now ?? Date.now;
    const send: SendDeps = {
      now: this.now,
      secrets: deps.secrets,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    };
    const { channels } = deps.config.notifications;
    for (const channel of channels) {
      this.senders.set(
        channel.id,
        new ChannelSender(channel, {
          record: recordLocation(deps.config),
          timing: deps.timing ?? DEFAULT_NOTIFIER_TIMING,
          send,
          write: deps.write,
          now: this.now,
          maxHolds: Math.max(1, Math.floor(MAX_FINGERPRINTS / channels.length)),
          taken: (notification, held) => deps.watch?.taken(channel.id, notification, held),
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
      this.deps.watch?.made(notification, batch);
      // Each channel tells repeats by what it was given: one that failed to deliver a notification
      // is given its repeat.
      for (const sender of this.sendersOf(notification))
        sender.admit(notification, fingerprint, now);
    }
  }

  tick(): void {
    const now = this.now();
    for (const sender of this.senders.values()) sender.tick(now);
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

  // The channels whose last notification was given up, with none delivered since: the daemon has
  // no sign that they would deliver the next one.
  failing(): string[] {
    return [...this.senders].flatMap(([id, sender]) => (sender.failing ? [id] : []));
  }

  stats(): { channels: Record<string, ChannelStats> } {
    return {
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
