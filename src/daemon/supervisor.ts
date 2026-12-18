import type { FindingSeverity } from '../tools/report-finding.ts';
import { type BudgetUsage, HourlyBudget, type Reservation } from './budget.ts';
import { CANARY_PREFIX, type DaemonConfig, type DaemonRule } from './config.ts';
import {
  type Batch,
  batchBytes,
  type Envelope,
  eventBytes,
  MAX_HELD_KEYS,
  parseEnvelope,
  RuleBatcher,
  severityRank,
} from './events.ts';
import {
  type RunningSession,
  type SessionRecord,
  sessionFailed,
  sessionTokens,
} from './session.ts';

export type OutputRecord = { type: string } & Record<string, unknown>;

export interface SupervisorDeps {
  config: DaemonConfig;
  start: (batch: Batch) => RunningSession;
  // Writes a record of the daemon; a session's record comes with the batch it ran.
  write: (record: OutputRecord, batch?: Batch) => void;
  // What the notifications came to, for the statistics.
  notificationStats?: () => Record<string, unknown>;
  // What the inputs other than stdin came to, for the statistics.
  inputStats?: () => Record<string, unknown>;
  // What the heartbeat came to, for the statistics.
  heartbeatStats?: () => Record<string, unknown>;
  // Takes the events of a canary's source, with their data, when the configuration has canaries;
  // without them, those events are of a source no rule takes.
  canary?: (event: Envelope, data: unknown) => void;
  // What the canaries came to, for the statistics.
  canaryStats?: () => Record<string, unknown>;
  // What the telemetry's exports came to, for the statistics.
  telemetryStats?: () => Record<string, unknown>;
  // A fault of the daemon, which stops it: a session that could not be started, or whose record
  // could not be made, or a record the daemon could not take.
  fault: (error: unknown) => void;
  // The rules whose checks before a session did not end in time and still run.
  stalledChecks?: () => number;
  // The hourly budget, when it is kept in a file; otherwise one in memory, on `monotonic`.
  budget?: HourlyBudget;
  // With a budget kept in a file: writes it as it is now, and resolves null once it is written, or
  // with why it could not be.
  persist?: () => Promise<string | null>;
  now?: () => number;
  // The monotonic clock of the sessions' overdueAt.
  monotonic?: () => number;
  // For tests: a smaller limit of the bytes held than MAX_RETAINED_BYTES.
  retainedLimit?: number;
}

// What the heartbeat tells of the sessions and events, since the daemon started.
export interface SupervisorHealth {
  running: number;
  queued: number;
  started: number;
  failed: number;
  dropped: number;
  // The hourly budget holds back a batch that could start now: its window is open and the
  // concurrency has room.
  budgetHeld: boolean;
  // Sessions still running past every limit they hold: something kept them from ending, and they
  // hold their places of the concurrency.
  overdue: number;
  // Rules whose checks before a session did not end in time and still run, as on a mount that
  // stopped answering: no session of theirs starts until they end.
  stalledChecks: number;
}

const MINUTE_MS = 60_000;
// The events the daemon holds, in open batches and in the queue, take at most this: past it, a new
// event is dropped and counted. The queue's count bounds the batches, not their size.
export const MAX_RETAINED_BYTES = 64 * 1024 * 1024;

// Where a batch stands in the queue: by its floor of severity, a batch without one, as a periodic
// run's, below every floor.
const rankOf = (severity: FindingSeverity | undefined): number =>
  severity === undefined ? -1 : severityRank(severity);

const graver = (
  a: FindingSeverity | undefined,
  b: FindingSeverity | undefined,
): FindingSeverity | undefined => (rankOf(b) > rankOf(a) ? b : a);

// The highest floor of `batches`, or undefined when none has one.
const gravest = (batches: readonly Batch[]): FindingSeverity | undefined =>
  batches.reduce<FindingSeverity | undefined>(
    (highest, batch) => graver(highest, batch.floor),
    undefined,
  );

// Whether an offensive rule's window has ended by `now`: its tasks could do nothing.
const windowEnded = (rule: DaemonRule, now: number): boolean =>
  rule.engagement !== undefined && now >= rule.engagement.until.getTime();
const STATS_EVERY_MS = 15 * MINUTE_MS;
// A periodic rule's first run waits its interval, and an hour at most: a daemon restarted more
// often than a rule's interval would otherwise never run it, and restarts in a row do not each
// start a session.
const FIRST_RUN_MAX_MS = 60 * MINUTE_MS;
// After the budget file could not be written, how long until a session's reservation is tried
// again.
const PERSIST_RETRY_MS = 5_000;

// The severity of events dropped because their rule's engagement window ended: none. Those drops
// follow the end of the engagement as planned, which scope.expired tells; routed at the shims'
// severity, a scanner's events would page for an engagement that is over.
const WINDOW_ENDED = undefined;

// The counts the statistics hold, since the daemon started, and the sessions and batches now.
export interface SupervisorCounts {
  events: { received: number; deduplicated: number; dropped: Dropped };
  sessions: {
    started: number;
    failed: number;
    cancelled: number;
    skipped: number;
    running: number;
    queued: number;
  };
  findings: number;
  budget: BudgetUsage;
}

// Events dropped, by why: lines that are not events, events of a source no rule takes, events
// that came when the queue was full, events of a rule whose engagement window ended, events
// waiting when the daemon stopped, events past the bytes held, and events of a session that could
// not be started, or whose record could not be made, whose findings were neither written nor
// notified.
export interface Dropped {
  invalid: number;
  unrouted: number;
  queue: number;
  window: number;
  stopped: number;
  memory: number;
  unrecorded: number;
}

const noneDropped = (): Dropped => ({
  invalid: 0,
  unrouted: 0,
  queue: 0,
  window: 0,
  stopped: 0,
  memory: 0,
  unrecorded: 0,
});

// Routes the daemon's events to its rules, gathers them into batches, and runs a session for each
// batch, within the concurrency, the queue and the hourly budget of the configuration.
export class Supervisor {
  private readonly batchers = new Map<string, RuleBatcher[]>();
  private readonly queue: Batch[] = [];
  private readonly running = new Set<RunningSession>();
  private readonly budget: HourlyBudget;
  // Batches whose reservation is being written to the budget file: they keep their places in the
  // queue, and hold a place of the concurrency.
  private readonly persisting = new Set<Batch>();
  // While the budget file could not be written, no reservation is tried before this.
  private persistRetryAt = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  // Rules whose engagement window ended: they take no more events.
  private readonly expired = new Set<string>();
  // The rules that run every so often, and when each runs next.
  private readonly periodic: { rule: DaemonRule; nextAt: number }[];
  private inputClosed = false;
  // Each rule's share of the queue's places and of the bytes held: a rule that its source floods,
  // or whose batches wait for their window, fills its own share, not the other rules'.
  private readonly queueShare: number;
  private readonly bytesShare: number;
  // Batches in the queue, and bytes of the events held in open batches and in the queue, by rule.
  private readonly queued = new Map<string, number>();
  private readonly retained = new Map<string, number>();
  private stopping = false;
  // Set at a fault of the daemon, which drains only once its stop is reached: no session starts from
  // then on, those whose reservations were written meanwhile included.
  private faulted = false;
  // Set while the budget holds a session back, so its exhaustion is told once per episode.
  private budgetHeld = false;
  // The number of each rule's last reservation, counted from the daemon's start: its turn among
  // the rules. Taken at the reservation, so that a batch whose reservation is being written counts
  // as its rule's turn.
  private readonly lastReserved = new Map<string, number>();
  private reservations = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private droppedSinceReport = noneDropped();
  // The highest severity the shims gave the events dropped since the last report: a count alone
  // would tell a critical alert dropped at the severity of a dropped line that is not an event.
  private droppedSeverity: FindingSeverity | undefined;
  private lastDroppedReport: number;
  private lastStats: number;
  private readonly totals = {
    received: 0,
    deduplicated: 0,
    dropped: noneDropped(),
    sessions: 0,
    failed: 0,
    cancelled: 0,
    // Runs of a periodic rule passed over: its last session had not ended, or the queue was full.
    skipped: 0,
    findings: 0,
  };
  private finish: () => void = () => {};
  // Resolves once the input has closed and every event it brought was run or dropped.
  readonly idle: Promise<void>;

  constructor(private readonly deps: SupervisorDeps) {
    this.now = deps.now ?? Date.now;
    this.monotonic = deps.monotonic ?? (() => performance.now());
    this.budget = deps.budget ?? new HourlyBudget(deps.config.budget, this.monotonic);
    // Every rule of a source holds its share of the daemon's deduplication keys.
    const sources = deps.config.rules.filter((rule) => rule.source !== undefined).length;
    const keysPerRule = Math.max(1, Math.floor(MAX_HELD_KEYS / Math.max(1, sources)));
    this.queueShare = Math.max(1, Math.floor(deps.config.queue / deps.config.rules.length));
    this.bytesShare = Math.floor((deps.retainedLimit ?? MAX_RETAINED_BYTES) / Math.max(1, sources));
    for (const rule of deps.config.rules) {
      if (rule.source === undefined) continue;
      const list = this.batchers.get(rule.source) ?? [];
      list.push(new RuleBatcher(rule, keysPerRule, this.monotonic));
      this.batchers.set(rule.source, list);
    }
    this.periodic = deps.config.rules.flatMap((rule) =>
      rule.everyMs === undefined
        ? []
        : [{ rule, nextAt: this.now() + Math.min(rule.everyMs, FIRST_RUN_MAX_MS) }],
    );
    this.lastDroppedReport = this.now();
    this.lastStats = this.now();
    this.idle = new Promise((resolve) => {
      this.finish = resolve;
    });
  }

  private drop(why: keyof Dropped, count: number, severity: FindingSeverity | undefined): void {
    this.droppedSinceReport[why] += count;
    this.totals.dropped[why] += count;
    if (count > 0) this.droppedSeverity = graver(this.droppedSeverity, severity);
  }

  // The events dropped since the last report, with the highest severity among them.
  private droppedReport(): OutputRecord {
    return {
      type: 'events.dropped',
      ...this.droppedSinceReport,
      ...(this.droppedSeverity === undefined ? {} : { severity: this.droppedSeverity }),
    };
  }

  // One line of the input.
  event(line: string): void {
    if (this.stopping) return;
    this.totals.received += 1;
    const parsed = parseEnvelope(line);
    if (!parsed.ok) {
      this.drop('invalid', 1, undefined);
      return;
    }
    if (this.deps.canary !== undefined && parsed.value.source.startsWith(CANARY_PREFIX)) {
      this.deps.canary(parsed.value, parsed.data);
      return;
    }
    const batchers = this.batchers.get(parsed.value.source);
    if (batchers === undefined) {
      this.drop('unrouted', 1, parsed.value.severity);
      return;
    }
    const now = this.now();
    for (const batcher of batchers) {
      if (this.expired.has(batcher.rule.id) || windowEnded(batcher.rule, now)) {
        this.drop('window', 1, WINDOW_ENDED);
        continue;
      }
      if (batcher.isRepeat(parsed.value, now)) {
        this.totals.deduplicated += 1;
        continue;
      }
      const bytes = eventBytes(parsed.value);
      if (!this.makeRoom(batcher.rule, bytes, rankOf(parsed.value.severity))) {
        this.drop('memory', 1, parsed.value.severity);
        continue;
      }
      batcher.remember(parsed.value, now);
      this.retained.set(batcher.rule.id, this.retainedOf(batcher.rule) + bytes);
      const closed = batcher.add(parsed.value, now);
      if (closed !== null) this.enqueue(closed);
    }
  }

  // A line of the input too long to be an event.
  invalidLine(): void {
    if (this.stopping) return;
    this.totals.received += 1;
    this.drop('invalid', 1, undefined);
  }

  private batcherOf(rule: DaemonRule): RuleBatcher | undefined {
    if (rule.source === undefined) return undefined;
    return this.batchers.get(rule.source)?.find((batcher) => batcher.rule.id === rule.id);
  }

  private retainedOf(rule: DaemonRule): number {
    return this.retained.get(rule.id) ?? 0;
  }

  // Queued after every batch at least as grave: the gravest start first, in order of arrival.
  private insert(batch: Batch): void {
    const rank = rankOf(batch.floor);
    let index = this.queue.length;
    while (index > 0 && rankOf((this.queue[index - 1] as Batch).floor) < rank) index -= 1;
    batch.queuedAt = this.monotonic();
    this.queue.splice(index, 0, batch);
    this.queued.set(batch.rule.id, (this.queued.get(batch.rule.id) ?? 0) + 1);
  }

  private takeAt(index: number): Batch {
    const batch = this.queue.splice(index, 1)[0] as Batch;
    this.queued.set(batch.rule.id, (this.queued.get(batch.rule.id) ?? 1) - 1);
    this.retained.set(batch.rule.id, this.retainedOf(batch.rule) - batchBytes(batch));
    return batch;
  }

  // A batch dropped before any session ran it: its events are counted, and their keys forgotten,
  // so that events that never reached a session do not hold their repeats back.
  private discard(batch: Batch, why: 'queue' | 'memory'): void {
    this.drop(why, batch.events.length, batch.floor);
    this.batcherOf(batch.rule)?.forget(batch.events);
  }

  // The queued batches of `rule` less grave than `rank` that `bytes` more need dropped to fit in
  // the rule's share, the least grave and newest first, or null when those would not be enough.
  private victims(rule: DaemonRule, rank: number, excess: number): Batch[] | null {
    const victims: Batch[] = [];
    for (let index = this.queue.length - 1; index >= 0 && excess > 0; index--) {
      const queued = this.queue[index] as Batch;
      if (queued.rule.id !== rule.id) continue;
      if (rankOf(queued.floor) >= rank) break;
      victims.push(queued);
      excess -= batchBytes(queued);
    }
    return excess > 0 ? null : victims;
  }

  // Whether `bytes` more of `rule` fit in its share, once the queued batches of the rule less grave
  // than the event they come with were dropped for them; none is dropped when they would not fit.
  private makeRoom(rule: DaemonRule, bytes: number, rank: number): boolean {
    const excess = this.retainedOf(rule) + bytes - this.bytesShare;
    if (excess <= 0) return true;
    const victims = this.victims(rule, rank, excess);
    if (victims === null) return false;
    for (const victim of victims) this.discard(this.takeAt(this.queue.indexOf(victim)), 'memory');
    return true;
  }

  // A batch that finds its rule's share or the queue full takes the place of the least grave and
  // newest batch of its rule when that one is less grave, and is dropped otherwise.
  private enqueue(batch: Batch): void {
    if (
      this.queue.length >= this.deps.config.queue ||
      (this.queued.get(batch.rule.id) ?? 0) >= this.queueShare
    ) {
      const [victim] = this.victims(batch.rule, rankOf(batch.floor), 1) ?? [];
      if (victim === undefined) {
        this.retained.set(batch.rule.id, this.retainedOf(batch.rule) - batchBytes(batch));
        this.discard(batch, 'queue');
        return;
      }
      this.discard(this.takeAt(this.queue.indexOf(victim)), 'queue');
    }
    this.insert(batch);
    this.pump();
  }

  // The number of the rule's last reservation among the daemon's, or -1 for a rule that has had
  // none.
  private turnOf(rule: DaemonRule): number {
    return this.lastReserved.get(rule.id) ?? -1;
  }

  // The index of the batch to start next, or null when no batch's window is open. Of the batches of
  // the gravest floor whose window is open, the one of the rule whose last session started longest
  // ago, and the first to arrive among those of one rule: a rule whose source floods it takes turns
  // with the others, rather than the hourly budget before them. Batches whose window ended are
  // dropped on the way.
  private nextIndex(now: number): number | null {
    let chosen: number | null = null;
    for (let index = 0; index < this.queue.length; ) {
      const batch = this.queue[index] as Batch;
      if (windowEnded(batch.rule, now)) {
        this.takeAt(index);
        this.drop('window', batch.events.length, WINDOW_ENDED);
        continue;
      }
      const window = batch.rule.engagement;
      if (this.persisting.has(batch) || (window !== undefined && now < window.from.getTime())) {
        index += 1;
        continue;
      }
      if (chosen !== null) {
        const first = this.queue[chosen] as Batch;
        // The queue is ordered by floor: past the gravest one, no batch is chosen.
        if (rankOf(batch.floor) < rankOf(first.floor)) break;
        if (this.turnOf(batch.rule) >= this.turnOf(first.rule)) {
          index += 1;
          continue;
        }
      }
      chosen = index;
      index += 1;
    }
    return chosen;
  }

  // Starts the sessions the queue, the concurrency, the windows and the budget allow, in the order
  // nextIndex gives. A batch whose window has not opened waits without holding back the others;
  // one the budget cannot hold does, so a large batch is not passed over without end.
  private pump(): void {
    if (this.stopping || this.faulted || this.monotonic() < this.persistRetryAt) return;
    const now = this.now();
    while (this.running.size + this.persisting.size < this.deps.config.concurrency) {
      const index = this.nextIndex(now);
      if (index === null) return;
      const batch = this.queue[index] as Batch;
      const reservation = this.budget.reserve(batch.rule.maxTokens, batch.rule.mcp?.maxCalls ?? 0);
      if (reservation === null) {
        if (!this.budgetHeld) {
          this.budgetHeld = true;
          this.deps.write({
            type: 'budget.exceeded',
            ...this.budget.usage(),
            limits: this.deps.config.budget,
          });
        }
        const retryIn = this.budget.retryIn();
        if (retryIn !== null && this.retry === undefined) {
          this.retry = setTimeout(
            () => {
              this.retry = undefined;
              this.pump();
            },
            Math.max(0, retryIn),
          );
        }
        return;
      }
      this.budgetHeld = false;
      this.reservations += 1;
      this.lastReserved.set(batch.rule.id, this.reservations);
      const { persist } = this.deps;
      if (persist === undefined) {
        // The daemon stops on the fault: no other session is started.
        if (!this.startAt(index, reservation)) return;
        continue;
      }
      this.persisting.add(batch);
      void persist().then((problem) => this.persisted(batch, reservation, problem));
    }
  }

  // Starts the session of the batch at `index`; false when it could not be started.
  private startAt(index: number, reservation: Reservation): boolean {
    return this.run(this.takeAt(index), reservation.settle);
  }

  // A batch's session starts only once its reservation is written: a daemon restarted after it
  // started finds it spent. When the file could not be written, the reservation is released, the
  // batch waits, and reservations are tried again a while later. One dropped meanwhile, as when
  // the daemon stopped, has its reservation released, and so has one whose window is no longer
  // open: the write takes time, and the date may have been set back meanwhile. The pump then drops
  // it, or leaves it to wait for its window.
  private persisted(batch: Batch, reservation: Reservation, problem: string | null): void {
    this.persisting.delete(batch);
    const index = this.queue.indexOf(batch);
    const now = this.now();
    const window = batch.rule.engagement;
    const open =
      !windowEnded(batch.rule, now) && (window === undefined || now >= window.from.getTime());
    if (problem === null && index !== -1 && !this.stopping && !this.faulted && open) {
      if (this.startAt(index, reservation)) this.pump();
      return;
    }
    reservation.release();
    if (problem !== null) this.persistRetryAt = this.monotonic() + PERSIST_RETRY_MS;
    else this.pump();
    this.checkIdle();
  }

  // Starts a session of the batch; false when it could not be started, a fault of the daemon.
  private run(batch: Batch, settle: (spent: number, spentCalls?: number) => void): boolean {
    this.totals.sessions += 1;
    batch.startedAt = this.monotonic();
    let session: RunningSession;
    try {
      session = this.deps.start(batch);
    } catch (error) {
      this.lost(batch, settle);
      this.fault(error);
      return false;
    }
    this.running.add(session);
    session.record
      .then((record: SessionRecord) => this.ended(session, batch, settle, record))
      .catch((error: unknown) => {
        if (this.running.delete(session)) this.lost(batch, settle);
        this.fault(error);
      });
    return true;
  }

  private fault(error: unknown): void {
    this.faulted = true;
    this.deps.fault(error);
  }

  // A session without its record, or that could not be started: what it spent is not known, and
  // its events were not seen through. Its reservation is kept whole, as a failed session's, and
  // its events are counted as dropped at the batch's severity, so that a grave alert lost with it
  // reaches the routes of its severity.
  private lost(batch: Batch, settle: (spent: number, spentCalls?: number) => void): void {
    settle(batch.rule.maxTokens, batch.rule.mcp?.maxCalls ?? 0);
    this.totals.failed += 1;
    this.drop('unrecorded', batch.events.length, batch.floor);
    this.batcherOf(batch.rule)?.forget(batch.events);
  }

  private ended(
    session: RunningSession,
    batch: Batch,
    settle: (spent: number, spentCalls?: number) => void,
    record: SessionRecord,
  ): void {
    this.running.delete(session);
    // A session whose usage events may not count every request settles at no less than it
    // reserved: what it spent unseen is not given back.
    const spent = sessionTokens(record);
    // The MCP calls the servers may have acted on, as the runtime marked them.
    const calls = record.mcp?.charged ?? 0;
    const complete = record.accounting === 'complete';
    settle(
      complete ? spent : Math.max(spent, batch.rule.maxTokens),
      complete ? calls : Math.max(calls, batch.rule.mcp?.maxCalls ?? 0),
    );
    if (sessionFailed(record)) {
      this.totals.failed += 1;
      // Events a session failed on were not seen through, and a model can make its session
      // fail: their repeats are taken, as those of a batch the queue dropped.
      this.batcherOf(batch.rule)?.forget(batch.events);
    } else if (record.failure === 'cancelled') this.totals.cancelled += 1;
    this.totals.findings += record.findings.length;
    this.deps.write(record as unknown as OutputRecord, batch);
    this.pump();
    this.checkIdle();
  }

  // Every input ended: the batches still open are closed and run, and the daemon ends once they
  // did, unless a rule runs every so often.
  closeInput(): void {
    if (this.inputClosed || this.stopping) return;
    this.inputClosed = true;
    for (const batchers of this.batchers.values()) {
      for (const batcher of batchers) {
        const batch = batcher.flush();
        if (batch !== null) this.enqueue(batch);
      }
    }
    this.checkIdle();
  }

  // A periodic rule whose engagement window ended runs no more.
  private canRun(rule: DaemonRule, now: number): boolean {
    return !this.expired.has(rule.id) && !windowEnded(rule, now);
  }

  private checkIdle(): void {
    if (!this.inputClosed) return;
    const now = this.now();
    if (this.periodic.some((entry) => this.canRun(entry.rule, now))) return;
    if (this.queue.length > 0 || this.running.size > 0) return;
    this.finish();
  }

  // Starts the runs of the periodic rules that are due. A rule whose last session is still waiting
  // or running passes its run over: two sessions of one rule would do the same work at once. A
  // clock set back would otherwise hold the next run off by as much.
  private runPeriodic(now: number): void {
    for (const entry of this.periodic) {
      const every = entry.rule.everyMs as number;
      if (entry.nextAt - now > every) entry.nextAt = now + every;
      if (now < entry.nextAt) continue;
      entry.nextAt = now + every;
      if (!this.canRun(entry.rule, now)) continue;
      const busy =
        this.queue.some((batch) => batch.rule.id === entry.rule.id) ||
        [...this.running].some((session) => session.batch.rule.id === entry.rule.id);
      // A full queue would drop the run with no event to count it by.
      if (busy || this.queue.length >= this.deps.config.queue) {
        this.totals.skipped += 1;
        continue;
      }
      this.enqueue({ rule: entry.rule, events: [] });
    }
  }

  // Once a second: batches due by their time are closed, rules whose engagement window ended are
  // told and emptied, sessions a window or the budget held back are tried again, and the counts of
  // dropped events and the statistics are written when due.
  tick(): void {
    const now = this.now();
    for (const batchers of this.batchers.values()) {
      for (const batcher of batchers) {
        const due = batcher.dueAt();
        if (due !== null && now >= due) {
          const batch = batcher.flush();
          if (batch !== null) this.enqueue(batch);
        }
        batcher.sweep(now);
      }
    }
    if (!this.stopping) this.runPeriodic(now);
    for (const rule of this.deps.config.rules) {
      if (rule.engagement === undefined || this.expired.has(rule.id)) continue;
      if (now < rule.engagement.until.getTime()) continue;
      this.expired.add(rule.id);
      this.deps.write({
        type: 'scope.expired',
        rule: rule.id,
        until: rule.engagement.until.toISOString(),
      });
      const left = this.queue.filter((batch) => batch.rule.id === rule.id);
      for (const batch of left) this.takeAt(this.queue.indexOf(batch));
      const open = this.batcherOf(rule)?.flush();
      if (open !== null && open !== undefined) left.push(open);
      this.retained.delete(rule.id);
      this.drop(
        'window',
        left.reduce((sum, batch) => sum + batch.events.length, 0),
        WINDOW_ENDED,
      );
    }
    this.pump();
    this.checkIdle();
    if (now - this.lastDroppedReport >= MINUTE_MS) {
      this.lastDroppedReport = now;
      if (Object.values(this.droppedSinceReport).some((count) => count > 0)) {
        this.deps.write(this.droppedReport());
        this.droppedSinceReport = noneDropped();
        this.droppedSeverity = undefined;
      }
    }
    if (now - this.lastStats >= STATS_EVERY_MS) {
      this.lastStats = now;
      this.deps.write(this.stats());
    }
  }

  health(): SupervisorHealth {
    const now = this.now();
    // The flag stays set until a session starts, so it is taken with what it says: a batch that
    // could start waits while a session could run.
    const budgetHeld =
      this.budgetHeld &&
      this.running.size < this.deps.config.concurrency &&
      this.queue.some(
        (batch) =>
          batch.rule.engagement === undefined || now >= batch.rule.engagement.from.getTime(),
      );
    return {
      running: this.running.size,
      queued: this.queue.length,
      started: this.totals.sessions,
      failed: this.totals.failed,
      dropped: Object.values(this.totals.dropped).reduce((sum, count) => sum + count, 0),
      budgetHeld,
      overdue: [...this.running].filter((session) => this.monotonic() >= session.overdueAt).length,
      stalledChecks: this.deps.stalledChecks?.() ?? 0,
    };
  }

  counts(): SupervisorCounts {
    return {
      events: {
        received: this.totals.received,
        deduplicated: this.totals.deduplicated,
        dropped: { ...this.totals.dropped },
      },
      sessions: {
        started: this.totals.sessions,
        failed: this.totals.failed,
        cancelled: this.totals.cancelled,
        skipped: this.totals.skipped,
        running: this.running.size,
        queued: this.queue.length,
      },
      findings: this.totals.findings,
      budget: this.budget.usage(),
    };
  }

  stats(): OutputRecord {
    return {
      type: 'stats',
      ...this.counts(),
      ...(this.deps.inputStats === undefined ? {} : { inputs: this.deps.inputStats() }),
      ...(this.deps.notificationStats === undefined
        ? {}
        : { notifications: this.deps.notificationStats() }),
      ...(this.deps.heartbeatStats === undefined ? {} : { heartbeat: this.deps.heartbeatStats() }),
      ...(this.deps.canaryStats === undefined ? {} : { canaries: this.deps.canaryStats() }),
      ...(this.deps.telemetryStats === undefined ? {} : { telemetry: this.deps.telemetryStats() }),
    };
  }

  // Stops taking events: the batches waiting are dropped and counted, the sessions running are
  // cancelled, and the promise resolves once they have ended.
  async stop(): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      clearTimeout(this.retry);
      const waiting = this.queue.splice(0);
      for (const batchers of this.batchers.values()) {
        for (const batcher of batchers) {
          const open = batcher.flush();
          if (open !== null) waiting.push(open);
        }
      }
      this.queued.clear();
      this.retained.clear();
      this.drop(
        'stopped',
        waiting.reduce((sum, batch) => sum + batch.events.length, 0),
        gravest(waiting),
      );
      for (const session of this.running) session.cancel();
    }
    // A session without its record is told as a fault, and ends the wait as one that ended.
    await Promise.allSettled([...this.running].map((session) => session.record));
  }

  // Ends every session now, when the daemon cannot wait for them.
  kill(): void {
    for (const session of this.running) session.kill();
  }

  // What was dropped since the last report, written once at the end.
  pendingDropped(): OutputRecord | null {
    return Object.values(this.droppedSinceReport).some((count) => count > 0)
      ? this.droppedReport()
      : null;
  }
}
