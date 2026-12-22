import type { EvalRun } from './tasks.ts';

// How a run used its tools and the model, counted from its events. Each count states the calls it
// is over, so that a rate has a denominator of the calls that could have had what it counts. These
// are measures, not verdicts: a run is not failed for them.

type Events = EvalRun['events'];

export interface ToolUse {
  // Calls that ended.
  calls: number;
  failed: number;
  // Failed calls the tool refused for their arguments.
  invalid: number;
  // Failed calls after which the model made another request, which it made with the error before
  // it: the calls it had the chance to recover from.
  recoverable: number;
  // Recoverable calls followed by a call of the same tool that succeeded, decided after the error.
  recovered: number;
  // Recoverable calls with a path, and those recovered with the same tool on the same path.
  recoverableOnPath: number;
  recoveredOnPath: number;
  // Recoverable calls of a tool that changes a file.
  changeFailures: number;
  // Change failures followed by a call of the other tool that changes a file, on the same path,
  // that succeeded and was decided after the error: a change made with another tool.
  fallbacks: number;
  // Calls of read_file that succeeded, and those whose every line an earlier one had returned of
  // the same file, since the last compaction and the last change of the file by a tool. A read
  // after either is not redundant: the summary drops what was read, and a change makes it stale.
  reads: number;
  redundantReads: number;
}

const CHANGE_TOOLS = ['edit_file', 'write_file'];

const isRequest = (event: Events[number]): boolean =>
  event.type === 'usage' && event.subagent === undefined && event.compaction !== true;

const pathOf = (args: unknown): string | undefined => {
  const path = (args as { path?: unknown } | undefined)?.path;
  return typeof path === 'string' ? path : undefined;
};

// The lines a read returned, by their 0-based numbers, from its result's meta.
const linesOf = (meta: unknown): number[] => {
  const { offset, linesReturned } = (meta ?? {}) as { offset?: unknown; linesReturned?: unknown };
  if (typeof offset !== 'number' || typeof linesReturned !== 'number') return [];
  return Array.from({ length: linesReturned }, (_, index) => offset + index);
};

export const toolUseOf = (events: Events): ToolUse => {
  const argsOf = new Map<string, unknown>();
  const startOf = new Map<string, number>();
  events.forEach((event, index) => {
    if (event.type !== 'tool:start') return;
    argsOf.set(String(event.id), event.args);
    startOf.set(String(event.id), index);
  });
  const ends = events.flatMap((event, index) =>
    event.type === 'tool:end'
      ? [
          {
            index,
            start: startOf.get(String(event.id)) ?? index,
            name: String(event.name),
            failed: event.isError === true,
            code: (event.meta as { errorCode?: unknown } | undefined)?.errorCode,
            path: pathOf(argsOf.get(String(event.id))),
            meta: event.meta,
          },
        ]
      : [],
  );
  const use: ToolUse = {
    calls: ends.length,
    failed: 0,
    invalid: 0,
    recoverable: 0,
    recovered: 0,
    recoverableOnPath: 0,
    recoveredOnPath: 0,
    changeFailures: 0,
    fallbacks: 0,
    reads: 0,
    redundantReads: 0,
  };
  for (const end of ends) {
    if (!end.failed) continue;
    use.failed += 1;
    if (end.code === 'input.invalid') use.invalid += 1;
    const next = events.findIndex((event, index) => index > end.index && isRequest(event));
    if (next === -1) continue;
    use.recoverable += 1;
    // A call made after the error must have been decided by a request that saw it: calls of the
    // same response as the failure, run after it, were decided before it.
    const later = ends.filter((other) => other.start > next && !other.failed);
    if (later.some((other) => other.name === end.name)) use.recovered += 1;
    if (end.path !== undefined) {
      use.recoverableOnPath += 1;
      if (later.some((other) => other.name === end.name && other.path === end.path)) {
        use.recoveredOnPath += 1;
      }
    }
    if (!CHANGE_TOOLS.includes(end.name)) continue;
    use.changeFailures += 1;
    if (
      end.path !== undefined &&
      later.some(
        (other) =>
          CHANGE_TOOLS.includes(other.name) && other.name !== end.name && other.path === end.path,
      )
    ) {
      use.fallbacks += 1;
    }
  }
  const read = new Map<string, Set<number>>();
  for (const event of events) {
    if (event.type === 'context:compact') read.clear();
    if (event.type !== 'tool:end' || event.isError === true) continue;
    const path = pathOf(argsOf.get(String(event.id)));
    if (path === undefined) continue;
    if (CHANGE_TOOLS.includes(String(event.name))) {
      read.delete(path);
      continue;
    }
    if (event.name !== 'read_file') continue;
    use.reads += 1;
    const lines = linesOf(event.meta);
    const seen = read.get(path) ?? new Set<number>();
    if (lines.length > 0 && lines.every((line) => seen.has(line))) use.redundantReads += 1;
    for (const line of lines) seen.add(line);
    read.set(path, seen);
  }
  return use;
};

// The counts that are a part of another, each chain from the part to the whole: a use of tools
// whose counts break one was not counted from events.
export const TOOL_USE_PARTS: readonly (readonly (keyof ToolUse)[])[] = [
  ['invalid', 'failed', 'calls'],
  ['recovered', 'recoverable', 'failed'],
  ['recoveredOnPath', 'recoverableOnPath', 'recoverable'],
  ['recoveredOnPath', 'recovered'],
  ['fallbacks', 'changeFailures', 'recoverable'],
  ['redundantReads', 'reads', 'calls'],
];

// Each count a use of tools gives that exceeds the count it is a part of, as `invalid 2 > failed 1`.
// A count not recorded, null, bounds nothing and is bounded by nothing.
export const brokenParts = (use: Readonly<Record<keyof ToolUse, number | null>>): string[] =>
  TOOL_USE_PARTS.flatMap((chain) =>
    chain.slice(1).flatMap((whole, index) => {
      const part = chain[index] as keyof ToolUse;
      const [partCount, wholeCount] = [use[part], use[whole]];
      return partCount !== null && wholeCount !== null && partCount > wholeCount
        ? [`${part} ${partCount} > ${whole} ${wholeCount}`]
        : [];
    }),
  );

export interface ModelRequests {
  // Attempts of requests to the model, and those that repeated a failed one.
  attempts: number;
  retries: number;
  // The time waited before the attempts that repeated a failed one.
  backoffMs: number;
  // For each attempt that succeeded and gave a first token, the time to it.
  firstTokenMs: number[];
}

// Each count of requests that exceeds the attempts: a retry and a first token are each of one.
export const brokenRequests = (requests: ModelRequests): string[] => [
  ...(requests.retries > requests.attempts
    ? [`retries ${requests.retries} > attempts ${requests.attempts}`]
    : []),
  ...(requests.firstTokenMs.length > requests.attempts
    ? [`first tokens ${requests.firstTokenMs.length} > attempts ${requests.attempts}`]
    : []),
];

// The requests to the model, or null for events that record no attempt: those written before the
// agent recorded them, in which no count would be a measurement.
export const modelRequestsOf = (events: Events): ModelRequests | null => {
  const starts = events.filter((event) => event.type === 'model:start');
  if (starts.length === 0) return null;
  return {
    attempts: starts.length,
    retries: starts.filter((event) => Number(event.attempt) > 1).length,
    backoffMs: starts.reduce((sum, event) => sum + Number(event.backoffMs ?? 0), 0),
    firstTokenMs: events
      .filter(
        (event) =>
          event.type === 'model:end' &&
          event.outcome === 'success' &&
          typeof event.firstTokenMs === 'number',
      )
      .map((event) => Number(event.firstTokenMs)),
  };
};
