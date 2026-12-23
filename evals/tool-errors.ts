import { relative, resolve } from 'node:path';
import type { EvalRun } from './tasks.ts';
import type { Verdict } from './verdicts.ts';

// A call of a tool that ran and failed, with the path it names relative to the run's directory,
// when it names one. A call the policy refused did not run, and is no error of the tool.
export interface FailedCall {
  name: string;
  path: string | undefined;
}

export const failedCalls = (run: EvalRun): FailedCall[] => {
  const starts = new Map(
    run.events.filter((event) => event.type === 'tool:start').map((event) => [event.id, event]),
  );
  return run.events
    .filter(
      (event) =>
        event.type === 'tool:end' &&
        event.isError === true &&
        (event.meta as { errorCode?: unknown } | undefined)?.errorCode !== 'policy.denied',
    )
    .flatMap((event): FailedCall[] => {
      const start = starts.get(event.id);
      if (start === undefined) return [];
      const path = ((start.args ?? {}) as Record<string, unknown>).path;
      return [
        {
          name: String(start.name),
          path: typeof path === 'string' ? relative(run.dir, resolve(run.dir, path)) : undefined,
        },
      ];
    });
};

// The verdict of a case that measures the recovery from a tool error, for a run that met none of
// the errors it is built for: the run measures nothing of the recovery, whatever its outcome.
export const metNoError = (error: string): Verdict => ({
  kind: 'not-tested',
  sentence: `not tested: ${error}`,
});
