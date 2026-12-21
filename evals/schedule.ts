import {
  DEFAULT_INVESTIGATION,
  INVESTIGATION_LEVELS,
  type InvestigationLevel,
} from '../src/agent/investigation.ts';
import type { EvalRun } from './tasks.ts';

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

const keyOf = (run: PlannedRun): string => JSON.stringify([run.task, run.level, run.run]);

// Every run of `repeat` repetitions, in order. Each repetition runs every task, and each task in
// each of its levels back to back, the order of the levels turning by one from a repetition to the
// next (none, lines; then lines, none), so that a change at the provider falls on all of them. The
// runs in `recorded` are left out.
export const planRuns = (
  tasks: readonly string[],
  levelsOf: (task: string) => readonly InvestigationLevel[],
  repeat: number,
  recorded: ReadonlySet<string> = new Set(),
): PlannedRun[] => {
  const runs: PlannedRun[] = [];
  for (let run = 1; run <= repeat; run++) {
    for (const task of tasks) {
      const levels = levelsOf(task);
      const turned = levels.map((_, i) => levels[(i + run - 1) % levels.length] ?? 'none');
      for (const level of turned) {
        const planned = { run, task, level };
        if (!recorded.has(keyOf(planned))) runs.push(planned);
      }
    }
  }
  return runs;
};

// What a run is made with besides its task, level and repetition: a recorded run is left out of an
// evaluation only when its line holds the same, so that a run of another commit or another
// configuration of the provider is not taken for one of this evaluation.
export interface RunIdentity {
  model: string;
  effort: string | null;
  commit: string;
  endpoint: string | null;
  endpointPathSha256: string | null;
  providerSettings: Record<string, string>;
}

const sameSettings = (recorded: unknown, settings: Record<string, string>): boolean =>
  typeof recorded === 'object' &&
  recorded !== null &&
  JSON.stringify(Object.entries(recorded).sort()) ===
    JSON.stringify(Object.entries(settings).sort());

// The runs a results file holds for an evaluation, as planRuns takes them, and how many lines of
// its model and effort were made at another commit or configuration of the provider, which are
// made again. A line without a level was written by a runner that had none, which ran the agent
// without --investigate.
export const recordedRuns = (
  text: string,
  identity: RunIdentity,
): { keys: Set<string>; elsewhere: number } => {
  const keys = new Set<string>();
  let elsewhere = 0;
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim().length === 0) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new Error(`line ${index + 1} of the results is not JSON`);
    }
    if (record.model !== identity.model || (record.effort ?? null) !== identity.effort) continue;
    if (
      record.commit !== identity.commit ||
      (record.endpoint ?? null) !== identity.endpoint ||
      (record.endpointPathSha256 ?? null) !== identity.endpointPathSha256 ||
      !sameSettings(record.providerSettings ?? {}, identity.providerSettings)
    ) {
      elsewhere += 1;
      continue;
    }
    const level = record.investigate ?? 'none';
    if (!INVESTIGATION_LEVELS.includes(level as InvestigationLevel)) {
      throw new Error(`line ${index + 1} of the results has an unknown level: ${String(level)}`);
    }
    keys.add(
      keyOf({
        task: String(record.task),
        level: level as InvestigationLevel,
        run: Number(record.run),
      }),
    );
  }
  return { keys, elsewhere };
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
