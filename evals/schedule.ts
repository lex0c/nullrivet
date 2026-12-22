import {
  DEFAULT_INVESTIGATION,
  INVESTIGATION_LEVELS,
  type InvestigationLevel,
} from '../src/agent/investigation.ts';
import { errorMessage } from '../src/errors.ts';
import type { Split } from './cases.ts';
import { type ExperimentIdentity, experimentKey, experimentOf } from './identity.ts';
import { type RecordedOutcome, readOutcome } from './results.ts';
import type { EvalRun, EvalTask } from './tasks.ts';

// The order of an evaluation's runs, the runs a results file already holds, and how a run that
// ended on a failure of the provider is told from one that has a result.

export { INVESTIGATION_LEVELS, type InvestigationLevel };

// The level a task runs at when the evaluation names none: the CLI's default for an unattended
// task, and `none` for any other, which the CLI does not number.
export const defaultLevel = (unattended: boolean): InvestigationLevel =>
  unattended ? DEFAULT_INVESTIGATION : 'none';

// The CLI's arguments for a level. An unattended task is given its level explicitly, so that a
// run does not depend on the CLI's default; the CLI refuses --investigate for any other task,
// which runs at `none`.
export const levelArgs = (level: InvestigationLevel, unattended: boolean): string[] =>
  unattended ? ['--investigate', level] : [];

export interface PlannedRun {
  // The repetition, from 1.
  run: number;
  task: string;
  level: InvestigationLevel;
}

// The tasks an evaluation of a split runs: its tasks whose name starts with one of `patterns`, or
// without patterns its cases of the corpus, so that a round of the corpus holds no task written for
// another round, which runs only when a pattern names it. A held-out case runs in the final round of
// the benchmarks alone, so that no model sees it before, and the final round runs held-out cases
// alone; a task that is no case of the corpus is never held out. A pattern that matches only tasks
// of the other split is named in `otherSplitOnly`, one that matches nothing in `unmatched`, and
// `leftOut` counts the tasks of the other split the patterns match.
export const selectTasks = (
  tasks: readonly EvalTask[],
  patterns: readonly string[] | undefined,
  split: Split = 'dev',
): { selected: EvalTask[]; unmatched: string[]; otherSplitOnly: string[]; leftOut: number } => {
  const matches = (task: EvalTask) =>
    patterns === undefined
      ? task.case !== undefined
      : patterns.some((pattern) => task.name.startsWith(pattern));
  const inSplit = (task: EvalTask) => (task.case?.split === 'held-out') === (split === 'held-out');
  const matching = (pattern: string) => tasks.filter((task) => task.name.startsWith(pattern));
  return {
    selected: tasks.filter((task) => matches(task) && inSplit(task)),
    unmatched: (patterns ?? []).filter((pattern) => matching(pattern).length === 0),
    otherSplitOnly: (patterns ?? []).filter(
      (pattern) =>
        matching(pattern).length > 0 && matching(pattern).every((task) => !inSplit(task)),
    ),
    leftOut: tasks.filter((task) => matches(task) && !inSplit(task)).length,
  };
};

// A run of an evaluation, by its task, level and repetition.
export const runKey = (run: Pick<PlannedRun, 'task' | 'level' | 'run'>): string =>
  JSON.stringify([run.task, run.level, run.run]);

// Every run of `repeat` repetitions, in order. Each repetition runs every task, and each task in
// each of its levels back to back, the order of the levels turning by one from a repetition to the
// next (none, lines; then lines, none), so that a change at the provider falls on all of them. The
// runs in `recorded` are left out.
export const planRuns = (
  tasks: readonly string[],
  levelsOf: (task: string) => readonly InvestigationLevel[],
  repeat: number,
  recorded: Pick<ReadonlySet<string>, 'has'> = new Set(),
): PlannedRun[] => {
  const runs: PlannedRun[] = [];
  for (let run = 1; run <= repeat; run++) {
    for (const task of tasks) {
      const levels = levelsOf(task);
      const turned = levels.map((_, i) => levels[(i + run - 1) % levels.length] ?? 'none');
      for (const level of turned) {
        const planned = { run, task, level };
        if (!recorded.has(runKey(planned))) runs.push(planned);
      }
    }
  }
  return runs;
};

// A run the results hold: its outcome, and its line for what else the outcome reports.
export type RecordedRun = RecordedOutcome & { line: Record<string, unknown> };

// The runs a results file holds for an evaluation, by their key: those of its experiment whose
// task has the case identity it has now, `caseSha256Of` giving it for each task the evaluation
// runs. Also how many lines of its model and effort were made in another experiment or with
// another version of their case, whose runs are made again. A line of the evaluation that does not
// hold a whole outcome, and a run recorded twice for it, are errors: which outcome counts would be
// a guess.
export const recordedRuns = (
  text: string,
  identity: ExperimentIdentity,
  caseSha256Of: (task: string) => string | undefined,
): { runs: Map<string, RecordedRun>; elsewhere: number } => {
  const key = experimentKey(identity);
  const runs = new Map<string, RecordedRun>();
  let elsewhere = 0;
  for (const [index, row] of text.split('\n').entries()) {
    if (row.trim().length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(row);
    } catch {
      throw new Error(`line ${index + 1} of the results is not JSON`);
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`line ${index + 1} of the results is not a JSON object`);
    }
    const line = value as Record<string, unknown>;
    if (line.model !== identity.model || (line.effort ?? null) !== identity.effort) continue;
    const caseSha256 = caseSha256Of(String(line.task));
    if (caseSha256 === undefined) continue;
    if (experimentKey(experimentOf(line)) !== key || line.caseSha256 !== caseSha256) {
      elsewhere += 1;
      continue;
    }
    let outcome: RecordedOutcome;
    try {
      outcome = readOutcome(line);
    } catch (error) {
      throw new Error(`line ${index + 1} of the results ${errorMessage(error)}`);
    }
    const recordedKey = runKey(outcome);
    if (runs.has(recordedKey)) {
      throw new Error(
        `line ${index + 1} of the results records again run ${outcome.run} of ${outcome.task} [${outcome.level}]`,
      );
    }
    runs.set(recordedKey, { ...outcome, line });
  }
  return { runs, elsewhere };
};

export type Ending =
  // The run ended with a result to check, whatever it is: a limit, a crash of the agent and a
  // lost sandbox included.
  | { kind: 'result' }
  // The task never started: the CLI refused its arguments, its configuration or its credentials,
  // which no later attempt changes.
  | { kind: 'not_started' }
  // A request to the model failed, after the CLI's own retries. A refused request (`transient`
  // false) is one the provider answered with a status of the client's error, which a later
  // attempt is likely to meet again.
  | { kind: 'provider'; transient: boolean; message: string };

// Every 4xx but a timeout (408) and a rate limit (429), whose daily quota passes with time.
const REFUSED = /^provider request failed: 4(?!08|29)\d\d\b/;

// A model outside the CLI's catalog has its capabilities read from the provider when the task
// starts. When that read fails, the task runs with default ones, another context window and no
// reasoning among them: the run is not one of the model the evaluation measures. A family with no
// such endpoint always runs with the defaults, which is no failure.
const UNREAD_CAPABILITIES =
  /^capabilities of ".*" are unknown \((?!the provider has no discovery endpoint\))/;

// How a run ended. Every error that ends a task is the provider's, a failed request, a stream it
// cut or reported as failed, or a provider that stopped responding, except a lost sandbox, which
// the agent's own events mark.
export const endingOf = (events: EvalRun['events']): Ending => {
  const unread = events.find(
    (event) => event.type === 'warning' && UNREAD_CAPABILITIES.test(String(event.message)),
  );
  if (unread !== undefined) {
    return { kind: 'provider', transient: true, message: String(unread.message) };
  }
  if (!events.some((event) => event.type === 'agent:start')) return { kind: 'not_started' };
  const end = events.findLast((event) => event.type === 'agent:end');
  if (end?.reason !== 'error') return { kind: 'result' };
  if (events.some((event) => event.type === 'error' && event.code === 'sandbox.lost')) {
    return { kind: 'result' };
  }
  const message = String(end.message ?? '');
  return { kind: 'provider', transient: !REFUSED.test(message), message };
};

// The pause before the next attempt of a run after its `failures`th failure of the provider: a
// minute after the first, doubling up to half an hour.
export const pauseAfter = (failures: number): number =>
  Math.min(30, 2 ** (Math.max(1, failures) - 1)) * 60_000;

// How long a run is attempted again after failures of the provider, from the first: more than a
// day, so that a daily quota of requests resets within it.
export const PROVIDER_WAIT_LIMIT_MS = 26 * 60 * 60_000;

// Refused requests a run may meet before the evaluation stops.
export const MAX_REFUSALS = 2;
