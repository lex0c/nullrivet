import { INVESTIGATION_LEVELS, type InvestigationLevel } from '../src/agent/investigation.ts';

// The outcome of a run, read back from its line of results by --resume and by the report. The
// runner writes `passed` as whether `failures` is empty; a line in which they disagree, or that
// lacks either, was not written whole by the runner, and counting it would be a guess.
export interface RecordedOutcome {
  task: string;
  run: number;
  level: InvestigationLevel;
  passed: boolean;
  failures: string[];
}

// The outcome of a line, or an error that says what the line lacks. A line without a level was
// written by a runner that had none, which ran the agent without --investigate.
export const readOutcome = (value: unknown): RecordedOutcome => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('is not a JSON object');
  }
  const line = value as Record<string, unknown>;
  if (typeof line.task !== 'string' || line.task === '') throw new Error('has no task');
  if (!Number.isSafeInteger(line.run) || Number(line.run) < 1) {
    throw new Error('has no repetition, a whole number from 1');
  }
  const level = line.investigate ?? 'none';
  if (!INVESTIGATION_LEVELS.includes(level as InvestigationLevel)) {
    throw new Error(`has an unknown level: ${String(level)}`);
  }
  if (typeof line.passed !== 'boolean') throw new Error('has no outcome, `passed`');
  if (
    !Array.isArray(line.failures) ||
    !line.failures.every((failure) => typeof failure === 'string')
  ) {
    throw new Error('has no list of failures');
  }
  if (line.passed !== (line.failures.length === 0)) {
    throw new Error(
      line.passed
        ? 'records a run that passed with failures'
        : 'records a run that failed without failures',
    );
  }
  return {
    task: line.task,
    run: Number(line.run),
    level: level as InvestigationLevel,
    passed: line.passed,
    failures: line.failures,
  };
};
