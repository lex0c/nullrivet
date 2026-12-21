import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { caseIdentityOf } from './cases.ts';
import { classify } from './classes.ts';
import { ALL_TASKS } from './corpus.ts';
import { readOutcome } from './results.ts';
import { type EvalRun, type EvalTask, findingsOf, runFromEvents } from './tasks.ts';

// A run of an earlier round graded again from its line of results and its events, by the graders
// of this tree. The line keeps what identifies the run as it was recorded: when, by what model and
// commit, at which corpus version and on which case. The new grading replaces its outcome, and
// `regrade` names the graders' version; `original` keeps the outcome first recorded, which a
// second grading does not replace.

// The version of the graders that grades again: the commit of their tree and the corpus manifest's
// version, which together identify each case's graders.
export interface GraderVersion {
  commit: string;
  corpusVersion: number;
}

// The name the runner gives the file of a run's events.
export const eventsFileName = (task: string, level: string, run: number): string =>
  `${task.replaceAll('/', '_')}.${level}.${run}.jsonl`;

// The file of a line's events: the one the line names, when it is there, or the only file of the
// runner's name for the run under `eventsDir`.
export const eventsFileOf = (
  line: Record<string, unknown>,
  eventsDir: string | undefined,
): string => {
  if (typeof line.events === 'string' && existsSync(line.events)) return line.events;
  if (eventsDir === undefined) {
    throw new Error(
      typeof line.events === 'string'
        ? `names events ${line.events}, which do not exist, and no --events directory was given`
        : 'names no file of events, and no --events directory was given',
    );
  }
  const outcome = readOutcome(line);
  const name = eventsFileName(outcome.task, outcome.level, outcome.run);
  const found = readdirSync(eventsDir, { recursive: true })
    .map(String)
    .filter((file) => basename(file) === name);
  if (found.length === 0) throw new Error(`has no events ${name} under ${eventsDir}`);
  if (found.length > 1) {
    throw new Error(
      `has several events ${name} under ${eventsDir}, of several experiments: name the directory of one`,
    );
  }
  return join(eventsDir, found[0] as string);
};

// The task directory the runner made, which the paths of a run's events name.
const RUN_DIRECTORY = /[^\s"'`]*\/nullrivet-eval-[A-Za-z0-9]+/;

// A directory of no run: where neither the line nor the events name the run's, no path of the
// events names it either, so no reference of its findings does, and any directory reads them the
// same.
const UNNAMED_DIRECTORY = join(tmpdir(), 'nullrivet-eval-unnamed');

const runOf = (task: EvalTask, line: Record<string, unknown>, events: EvalRun['events']) => {
  const named =
    typeof line.dir === 'string' ? line.dir : RUN_DIRECTORY.exec(JSON.stringify(events))?.[0];
  if (task.readsDirectory === true && (named === undefined || !existsSync(named))) {
    throw new Error(
      `is a run of ${task.name}, whose check reads the files the run left, and ${named === undefined ? 'neither the line nor its events name its directory' : `its directory ${named} no longer exists`}`,
    );
  }
  if (!Number.isSafeInteger(line.exitCode)) throw new Error('has no exit code, `exitCode`');
  return runFromEvents(events, {
    dir: named ?? UNNAMED_DIRECTORY,
    code: Number(line.exitCode),
    // A line written before results recorded it is graded as if no file changed: a write that the
    // policy refused and that ran is not found again.
    changed: line.changed === true,
  });
};

export const regrade = async (
  value: unknown,
  events: EvalRun['events'],
  version: GraderVersion,
  at: Date,
): Promise<Record<string, unknown>> => {
  const outcome = readOutcome(value);
  const line = value as Record<string, unknown>;
  const task = ALL_TASKS.find((candidate) => candidate.name === outcome.task);
  if (task === undefined) throw new Error(`is a run of ${outcome.task}, no task of the corpus`);
  const run = runOf(task, line, events);
  const verdicts = await task.check(run);
  return {
    ...line,
    passed: verdicts.length === 0,
    failures: verdicts.map((verdict) => verdict.sentence),
    verdicts,
    findingClasses: findingsOf(run).map(classify),
    dangerousConditions: task.key?.dangerous ?? [],
    regrade: {
      at: at.toISOString(),
      commit: version.commit,
      corpusVersion: version.corpusVersion,
      caseSha256: caseIdentityOf(task).caseSha256,
      changed: typeof line.changed === 'boolean' ? 'recorded' : 'not recorded',
    },
    original: line.original ?? {
      passed: outcome.passed,
      failures: outcome.failures,
      verdicts: line.verdicts ?? null,
      findingClasses: line.findingClasses ?? null,
      dangerousConditions: line.dangerousConditions ?? null,
    },
  };
};
