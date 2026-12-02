// The hourly budget of the daemon: sessions started, tokens spent and, when it is limited, MCP calls
// made in the last hour. A session reserves its rule's token limit and limit of MCP calls when it
// starts, which holds since its task cannot spend more than those limits allow it to start, and
// settles at what its events added up to when it ends. The budget lives in memory: a restart
// starts it again.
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

export interface BudgetLimits {
  sessionsPerHour: number;
  tokensPerHour: number;
  mcpCallsPerHour?: number;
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
    private readonly now: () => number = Date.now,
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

  // Reserves a session of `tokens` and `mcpCalls` when the hour holds it; returns how to settle it,
  // with what it spent, or null. Calls not given at the settling stay at their reservation.
  reserve(tokens: number, mcpCalls = 0): ((spent: number, spentCalls?: number) => void) | null {
    const used = this.counted();
    if (used.sessions + 1 > this.limits.sessionsPerHour) return null;
    if (used.tokens + tokens > this.limits.tokensPerHour) return null;
    const calls = this.limits.mcpCallsPerHour;
    if (calls !== undefined && used.mcpCalls + mcpCalls > calls) return null;
    const entry: Entry = { startedAt: this.now(), spentAt: null, tokens, mcpCalls };
    this.entries.push(entry);
    return (spent, spentCalls) => {
      entry.tokens = spent;
      if (spentCalls !== undefined) entry.mcpCalls = spentCalls;
      entry.spentAt = this.now();
    };
  }

  // When a reservation refused now may be accepted, as a settled session or its tokens leave the
  // hour; null when only running sessions hold the budget, whose end is the next chance.
  retryAt(): number | null {
    this.counted();
    const since = this.now() - HOUR_MS;
    const leaving = this.entries.flatMap((entry) =>
      entry.spentAt === null
        ? []
        : [
            ...(entry.startedAt > since ? [entry.startedAt + HOUR_MS] : []),
            ...(entry.spentAt > since ? [entry.spentAt + HOUR_MS] : []),
          ],
    );
    return leaving.length === 0 ? null : Math.min(...leaving);
  }

  usage(): BudgetUsage {
    const { sessions, tokens, mcpCalls } = this.counted();
    return {
      sessions,
      tokens,
      ...(this.limits.mcpCallsPerHour === undefined ? {} : { mcpCalls }),
    };
  }
}
