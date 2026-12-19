// When a task's events happened, by the daemon's monotonic clock. The task writes in each event
// `at`, the time it emitted it by its own monotonic clock from its start: events read together, as
// a pipe's buffer holds them, keep the times they happened at. The task's clock is not assumed to
// agree with the daemon's: a time before the task's start or after its event was read, by more than
// CLOCK_TOLERANCE_MS, is refused, as one that is not a time, and the time the daemon read the event
// is used, as for an event without one. A time within the tolerance is brought within the task's
// run. No event is placed before the one read before it.
//
// The time serves the telemetry alone: the budget, the deadlines and the session's checks keep the
// daemon's own clock.

// What the clocks of two processes on one host may differ by, read a millisecond apart: their dates
// are read at their starts, in whole milliseconds.
export const CLOCK_TOLERANCE_MS = 10;

const EVENT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export interface PlacedTime {
  at: number;
  // The event's `at` was there and could not be used.
  refused: boolean;
}

export class TaskClock {
  private last: number;

  // `startedAt`: the task's start, by the daemon's monotonic clock. `epochOffset`: the date less
  // the monotonic clock, read at that start.
  constructor(
    private readonly startedAt: number,
    private readonly epochOffset: number,
  ) {
    this.last = startedAt;
  }

  place(time: unknown, readAt: number): PlacedTime {
    let at = readAt;
    let refused = false;
    if (time !== undefined) {
      const epoch =
        typeof time === 'string' && EVENT_TIME.test(time) ? Date.parse(time) : Number.NaN;
      const given = epoch - this.epochOffset;
      if (
        Number.isFinite(given) &&
        given >= this.startedAt - CLOCK_TOLERANCE_MS &&
        given <= readAt + CLOCK_TOLERANCE_MS
      ) {
        at = Math.min(readAt, Math.max(this.startedAt, given));
      } else {
        refused = true;
      }
    }
    at = Math.max(at, this.last);
    this.last = at;
    return { at, refused };
  }
}
