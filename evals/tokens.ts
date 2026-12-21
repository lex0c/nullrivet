import type { EvalRun } from './tasks.ts';

export const TOKEN_KINDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

// The tokens of a run, of each kind its usage events report.
export const tokenCountsOf = (
  events: EvalRun['events'],
): Record<(typeof TOKEN_KINDS)[number], number> => {
  const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const e of events.filter((event) => event.type === 'usage')) {
    for (const kind of TOKEN_KINDS) counts[kind] += Number(e[kind]);
  }
  return counts;
};
