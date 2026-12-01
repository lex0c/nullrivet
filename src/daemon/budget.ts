// The hourly budget of the daemon: sessions started and tokens spent in the last hour. A session
// reserves its rule's token limit when it starts, which holds since its task cannot spend more
// than that limit allows it to start, and settles at what its usage events added up to when it
// ends. The budget lives in memory: a restart starts it again.
const HOUR_MS = 3_600_000;

interface Entry {
  // When the session started, which counts it against sessionsPerHour for an hour.
  startedAt: number;
  // When its tokens were spent, its end, which counts them against tokensPerHour for an hour: a
  // session's spending is known when it ends, whenever it started. Null while it runs, when its
  // reservation counts, however long ago it started.
  spentAt: number | null;
  tokens: number;
}

export class HourlyBudget {
  private entries: Entry[] = [];

  constructor(
    private readonly limits: { sessionsPerHour: number; tokensPerHour: number },
    private readonly now: () => number = Date.now,
  ) {}

  // What the last hour holds: the sessions started in it, or running, and the tokens spent in it,
  // or reserved by a session running.
  private counted(): { sessions: number; tokens: number } {
    const since = this.now() - HOUR_MS;
    this.entries = this.entries.filter(
      (entry) => entry.spentAt === null || entry.spentAt > since || entry.startedAt > since,
    );
    let sessions = 0;
    let tokens = 0;
    for (const entry of this.entries) {
      if (entry.spentAt === null || entry.startedAt > since) sessions += 1;
      if (entry.spentAt === null || entry.spentAt > since) tokens += entry.tokens;
    }
    return { sessions, tokens };
  }

  // Reserves a session of `tokens` when the hour holds it; returns how to settle it, or null.
  reserve(tokens: number): ((spent: number) => void) | null {
    const used = this.counted();
    if (used.sessions + 1 > this.limits.sessionsPerHour) return null;
    if (used.tokens + tokens > this.limits.tokensPerHour) return null;
    const entry: Entry = { startedAt: this.now(), spentAt: null, tokens };
    this.entries.push(entry);
    return (spent) => {
      entry.tokens = spent;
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

  usage(): { sessions: number; tokens: number } {
    return this.counted();
  }
}
