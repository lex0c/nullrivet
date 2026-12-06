// The hourly budget of the daemon: sessions started, tokens spent and, when it is limited, MCP calls
// made in the last hour. A session reserves its rule's token limit and limit of MCP calls when it
// starts, which holds since its task cannot spend more than those limits allow it to start, and
// settles at what its events added up to when it ends. The hour is measured by the monotonic clock,
// which a change of the date does not move; the entries a budget file keeps across a restart are
// dated by the wall clock, the only one a restart keeps.
const HOUR_MS = 3_600_000;

interface Entry {
  // When the session started, which counts it against sessionsPerHour for an hour.
  startedAt: number;
  // When its tokens were spent, its end, which counts them against tokensPerHour for an hour: a
  // session's spending is known when it ends, whenever it started. Null while it runs, when its
  // reservation counts, however long ago it started.
  spentAt: number | null;
  tokens: number;
  mcpCalls: number;
}

// An entry as a budget file holds it, its times of the wall clock, in milliseconds since the epoch.
export type SavedEntry = Entry;

export interface BudgetLimits {
  sessionsPerHour: number;
  tokensPerHour: number;
  mcpCallsPerHour?: number;
}

// A session's place in the budget: settled at what it spent once it ends, or released, as if it
// had never been reserved, when its session does not start.
export interface Reservation {
  // Calls not given stay at their reservation.
  settle(spent: number, spentCalls?: number): void;
  release(): void;
}

export interface BudgetUsage {
  sessions: number;
  tokens: number;
  // Given when the budget limits MCP calls.
  mcpCalls?: number;
}

export class HourlyBudget {
  private entries: Entry[] = [];

  constructor(
    private readonly limits: BudgetLimits,
    private readonly now: () => number = () => performance.now(),
    // Told of each reservation, settling and release, to keep the budget.
    private readonly changed: () => void = () => {},
  ) {}

  // What the last hour holds: the sessions started in it, or running, and the tokens spent in it,
  // or reserved by a session running.
  private counted(): { sessions: number; tokens: number; mcpCalls: number } {
    const since = this.now() - HOUR_MS;
    this.entries = this.entries.filter(
      (entry) => entry.spentAt === null || entry.spentAt > since || entry.startedAt > since,
    );
    let sessions = 0;
    let tokens = 0;
    let mcpCalls = 0;
    for (const entry of this.entries) {
      if (entry.spentAt === null || entry.startedAt > since) sessions += 1;
      if (entry.spentAt === null || entry.spentAt > since) {
        tokens += entry.tokens;
        mcpCalls += entry.mcpCalls;
      }
    }
    return { sessions, tokens, mcpCalls };
  }

  // Reserves a session of `tokens` and `mcpCalls` when the hour holds it, or returns null.
  reserve(tokens: number, mcpCalls = 0): Reservation | null {
    const used = this.counted();
    if (used.sessions + 1 > this.limits.sessionsPerHour) return null;
    if (used.tokens + tokens > this.limits.tokensPerHour) return null;
    const calls = this.limits.mcpCallsPerHour;
    if (calls !== undefined && used.mcpCalls + mcpCalls > calls) return null;
    const entry: Entry = { startedAt: this.now(), spentAt: null, tokens, mcpCalls };
    this.entries.push(entry);
    this.changed();
    return {
      settle: (spent, spentCalls) => {
        entry.tokens = spent;
        if (spentCalls !== undefined) entry.mcpCalls = spentCalls;
        entry.spentAt = this.now();
        this.changed();
      },
      release: () => {
        this.entries = this.entries.filter((kept) => kept !== entry);
        this.changed();
      },
    };
  }

  // In how many milliseconds a reservation refused now may be accepted, as a settled session or
  // its tokens leave the hour; null when only running sessions hold the budget, whose end is the
  // next chance.
  retryIn(): number | null {
    this.counted();
    const now = this.now();
    const since = now - HOUR_MS;
    const leaving = this.entries.flatMap((entry) =>
      entry.spentAt === null
        ? []
        : [
            ...(entry.startedAt > since ? [entry.startedAt + HOUR_MS] : []),
            ...(entry.spentAt > since ? [entry.spentAt + HOUR_MS] : []),
          ],
    );
    return leaving.length === 0 ? null : Math.min(...leaving) - now;
  }

  usage(): BudgetUsage {
    const { sessions, tokens, mcpCalls } = this.counted();
    return {
      sessions,
      tokens,
      ...(this.limits.mcpCallsPerHour === undefined ? {} : { mcpCalls }),
    };
  }

  // The entries of the last hour, dated by the wall clock, which reads `wallNow` now.
  saved(wallNow: number): SavedEntry[] {
    this.counted();
    const now = this.now();
    const wall = (at: number): number => Math.round(wallNow - (now - at));
    return this.entries.map((entry) => ({
      startedAt: wall(entry.startedAt),
      spentAt: entry.spentAt === null ? null : wall(entry.spentAt),
      tokens: entry.tokens,
      mcpCalls: entry.mcpCalls,
    }));
  }

  // Takes the entries an earlier daemon saved, the wall clock reading `wallNow` now. A session
  // that ran when that daemon ended spent its reservation, as far as anything tells, by now. A
  // time ahead of now, written before the date was set back, is taken as now: the entry counts
  // for a whole hour rather than for longer.
  restore(saved: readonly SavedEntry[], wallNow: number): void {
    const now = this.now();
    const at = (wall: number): number => now - Math.max(0, wallNow - wall);
    for (const entry of saved) {
      this.entries.push({
        startedAt: at(entry.startedAt),
        spentAt: entry.spentAt === null ? now : at(entry.spentAt),
        tokens: entry.tokens,
        mcpCalls: entry.mcpCalls,
      });
    }
  }

  // Takes the hour after `wallAt`, by the wall clock reading `wallNow` now, as spent whole, when
  // what was spent in it cannot be known: no session starts until it has passed, since every
  // session reserves at least one token. A time ahead of now is taken as now.
  exhaust(wallAt: number, wallNow: number): void {
    const at = this.now() - Math.max(0, wallNow - wallAt);
    this.entries.push({
      startedAt: at,
      spentAt: at,
      tokens: this.limits.tokensPerHour,
      mcpCalls: this.limits.mcpCallsPerHour ?? 0,
    });
  }
}
