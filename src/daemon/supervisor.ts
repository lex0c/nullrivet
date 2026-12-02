import { HourlyBudget } from './budget.ts';
import type { DaemonConfig, DaemonRule } from './config.ts';
import {
  type Batch,
  batchBytes,
  eventBytes,
  MAX_HELD_KEYS,
  parseEnvelope,
  RuleBatcher,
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
  now?: () => number;
  // For tests: a smaller limit of the bytes held than MAX_RETAINED_BYTES.
  retainedLimit?: number;
}

const MINUTE_MS = 60_000;
// The events the daemon holds, in open batches and in the queue, take at most this: past it, a new
// event is dropped and counted. The queue's count bounds the batches, not their size.
export const MAX_RETAINED_BYTES = 64 * 1024 * 1024;

// Whether an offensive rule's window has ended by `now`: its tasks could do nothing.
const windowEnded = (rule: DaemonRule, now: number): boolean =>
  rule.engagement !== undefined && now >= rule.engagement.until.getTime();
const STATS_EVERY_MS = 15 * MINUTE_MS;
// A periodic rule's first run waits its interval, and an hour at most: a daemon restarted more
// often than a rule's interval would otherwise never run it, and restarts in a row, which a
// unit's StartLimitBurst bounds, do not each start a session.
const FIRST_RUN_MAX_MS = 60 * MINUTE_MS;

// Events dropped, by why: lines that are not events, events of a source no rule takes, events
// that came when the queue was full, events of a rule whose engagement window ended, and events
// waiting when the daemon stopped.
interface Dropped {
  invalid: number;
  unrouted: number;
  queue: number;
  window: number;
  stopped: number;
  memory: number;
}

const noneDropped = (): Dropped => ({
  invalid: 0,
  unrouted: 0,
  queue: 0,
  window: 0,
  stopped: 0,
  memory: 0,
});

// Routes the daemon's events to its rules, gathers them into batches, and runs a session for each
// batch, within the concurrency, the queue and the hourly budget of the configuration.
export class Supervisor {
  private readonly batchers = new Map<string, RuleBatcher[]>();
  private readonly queue: Batch[] = [];
  private readonly running = new Set<RunningSession>();
  private readonly budget: HourlyBudget;
  private readonly now: () => number;
  // Rules whose engagement window ended: they take no more events.
  private readonly expired = new Set<string>();
  // The rules that run every so often, and when each runs next.
  private readonly periodic: { rule: DaemonRule; nextAt: number }[];
  private inputClosed = false;
  // Bytes of the events held in open batches and in the queue.
  private retained = 0;
  private stopping = false;
  // Set while the budget holds a session back, so its exhaustion is told once per episode.
  private budgetHeld = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private droppedSinceReport = noneDropped();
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
    this.budget = new HourlyBudget(deps.config.budget, this.now);
    // Every rule of a source holds its share of the daemon's deduplication keys.
    const sources = deps.config.rules.filter((rule) => rule.source !== undefined).length;
    const keysPerRule = Math.max(1, Math.floor(MAX_HELD_KEYS / Math.max(1, sources)));
    for (const rule of deps.config.rules) {
      if (rule.source === undefined) continue;
      const list = this.batchers.get(rule.source) ?? [];
      list.push(new RuleBatcher(rule, keysPerRule));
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

  private drop(why: keyof Dropped, count = 1): void {
    this.droppedSinceReport[why] += count;
    this.totals.dropped[why] += count;
  }

  // One line of the input.
  event(line: string): void {
    if (this.stopping) return;
    this.totals.received += 1;
    const parsed = parseEnvelope(line);
    if (!parsed.ok) {
      this.drop('invalid');
      return;
    }
    const batchers = this.batchers.get(parsed.value.source);
    if (batchers === undefined) {
      this.drop('unrouted');
      return;
    }
    const now = this.now();
    for (const batcher of batchers) {
      if (this.expired.has(batcher.rule.id) || windowEnded(batcher.rule, now)) {
        this.drop('window');
        continue;
      }
      if (batcher.isRepeat(parsed.value, now)) {
        this.totals.deduplicated += 1;
        continue;
      }
      const bytes = eventBytes(parsed.value);
      if (this.retained + bytes > (this.deps.retainedLimit ?? MAX_RETAINED_BYTES)) {
        this.drop('memory');
        continue;
      }
      batcher.remember(parsed.value, now);
      this.retained += bytes;
      const closed = batcher.add(parsed.value, now);
      if (closed !== null) this.enqueue(closed);
    }
  }

  // A line of the input too long to be an event.
  invalidLine(): void {
    if (this.stopping) return;
    this.totals.received += 1;
    this.drop('invalid');
  }

  private batcherOf(rule: DaemonRule): RuleBatcher | undefined {
    if (rule.source === undefined) return undefined;
    return this.batchers.get(rule.source)?.find((batcher) => batcher.rule.id === rule.id);
  }

  private enqueue(batch: Batch): void {
    if (this.queue.length >= this.deps.config.queue) {
      this.drop('queue', batch.events.length);
      this.retained -= batchBytes(batch);
      // Events that never reached a session do not hold their repeats back.
      this.batcherOf(batch.rule)?.forget(batch.events);
      return;
    }
    this.queue.push(batch);
    this.pump();
  }

  // Starts the sessions the queue, the concurrency, the windows and the budget allow, in order. A
  // batch whose window has not opened waits without holding back the ones behind it; one the budget
  // cannot hold does, so a large batch is not passed over without end.
  private pump(): void {
    if (this.stopping) return;
    const now = this.now();
    for (let index = 0; index < this.queue.length; ) {
      if (this.running.size >= this.deps.config.concurrency) return;
      const batch = this.queue[index] as Batch;
      const window = batch.rule.engagement;
      if (windowEnded(batch.rule, now)) {
        this.queue.splice(index, 1);
        this.retained -= batchBytes(batch);
        this.drop('window', batch.events.length);
        continue;
      }
      if (window !== undefined && now < window.from.getTime()) {
        index += 1;
        continue;
      }
      const settle = this.budget.reserve(batch.rule.maxTokens, batch.rule.mcp?.maxCalls ?? 0);
      if (settle === null) {
        if (!this.budgetHeld) {
          this.budgetHeld = true;
          this.deps.write({
            type: 'budget.exceeded',
            ...this.budget.usage(),
            limits: this.deps.config.budget,
          });
        }
        const retryAt = this.budget.retryAt();
        if (retryAt !== null && this.retry === undefined) {
          this.retry = setTimeout(
            () => {
              this.retry = undefined;
              this.pump();
            },
            Math.max(0, retryAt - now),
          );
        }
        return;
      }
      this.budgetHeld = false;
      this.queue.splice(index, 1);
      this.retained -= batchBytes(batch);
      this.run(batch, settle);
    }
  }

  private run(batch: Batch, settle: (spent: number, spentCalls?: number) => void): void {
    const session = this.deps.start(batch);
    this.running.add(session);
    this.totals.sessions += 1;
    void session.record.then((record: SessionRecord) => {
      this.running.delete(session);
      // A session whose usage events may not count every request settles at no less than it
      // reserved: what it spent unseen is not given back.
      const spent = sessionTokens(record);
      // The MCP calls made, those the limit refused aside, which never left.
      const calls = record.mcp === undefined ? 0 : record.mcp.calls - record.mcp.limited;
      const complete = record.accounting === 'complete';
      settle(
        complete ? spent : Math.max(spent, batch.rule.maxTokens),
        complete ? calls : Math.max(calls, batch.rule.mcp?.maxCalls ?? 0),
      );
      if (sessionFailed(record)) this.totals.failed += 1;
      else if (record.failure === 'cancelled') this.totals.cancelled += 1;
      this.totals.findings += record.findings.length;
      this.deps.write(record as unknown as OutputRecord, batch);
      this.pump();
      this.checkIdle();
    });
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
      for (const batch of left) this.queue.splice(this.queue.indexOf(batch), 1);
      const open = this.batcherOf(rule)?.flush();
      if (open !== null && open !== undefined) left.push(open);
      for (const batch of left) this.retained -= batchBytes(batch);
      this.drop(
        'window',
        left.reduce((sum, batch) => sum + batch.events.length, 0),
      );
    }
    this.pump();
    this.checkIdle();
    if (now - this.lastDroppedReport >= MINUTE_MS) {
      this.lastDroppedReport = now;
      if (Object.values(this.droppedSinceReport).some((count) => count > 0)) {
        this.deps.write({ type: 'events.dropped', ...this.droppedSinceReport });
        this.droppedSinceReport = noneDropped();
      }
    }
    if (now - this.lastStats >= STATS_EVERY_MS) {
      this.lastStats = now;
      this.deps.write(this.stats());
    }
  }

  stats(): OutputRecord {
    return {
      type: 'stats',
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
      ...(this.deps.inputStats === undefined ? {} : { inputs: this.deps.inputStats() }),
      ...(this.deps.notificationStats === undefined
        ? {}
        : { notifications: this.deps.notificationStats() }),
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
      this.retained = 0;
      this.drop(
        'stopped',
        waiting.reduce((sum, batch) => sum + batch.events.length, 0),
      );
      for (const session of this.running) session.cancel();
    }
    await Promise.all([...this.running].map((session) => session.record));
  }

  // Ends every session now, when the daemon cannot wait for them.
  kill(): void {
    for (const session of this.running) session.kill();
  }

  // What was dropped since the last report, written once at the end.
  pendingDropped(): OutputRecord | null {
    return Object.values(this.droppedSinceReport).some((count) => count > 0)
      ? { type: 'events.dropped', ...this.droppedSinceReport }
      : null;
  }
}
