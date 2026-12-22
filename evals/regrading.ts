import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { caseIdentityOf } from './cases.ts';
import { classify } from './classes.ts';
import { ALL_TASKS } from './corpus.ts';
import { experimentHash, experimentOf } from './identity.ts';
import { modelRequestsOf, toolUseOf } from './measures.ts';
import { type EventsVerification, expectedClassesOf, readOutcome } from './results.ts';
import { type EvalRun, type EvalTask, findingsOf, runFromEvents } from './tasks.ts';
import { TOKEN_KINDS, tokenCountsOf } from './tokens.ts';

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

// How the events of a run graded again were found: at the path its line records; by the runner's
// name in the directory of its experiment under `--events`; or by the runner's name in the
// directory `--experiment-events` names as that of the one experiment whose runs are graded.
export type EventsAssociation = 'recorded' | 'experiment directory' | 'named';

export interface EventsOptions {
  // The directory the runner was given with --events, where the events of each experiment are in
  // the directory its hash names.
  events?: string | undefined;
  // A directory of the events, by the runner's name, of the one experiment of the lines graded:
  // how runs were kept before their lines recorded the file of their events.
  experimentEvents?: string | undefined;
}

export interface RunEvents {
  events: EvalRun['events'];
  file: string;
  sha256: string;
  association: EventsAssociation;
  verified: EventsVerification;
}

// The file of a line's events. The runner keeps an experiment's events in the directory its hash
// names, so the only file that can be a run's is the one of its name in its experiment's
// directory: a file of the same name elsewhere is of another model, commit or configuration.
export const eventsFileOf = (
  line: Record<string, unknown>,
  options: EventsOptions,
): { file: string; association: EventsAssociation } => {
  const outcome = readOutcome(line);
  const name = eventsFileName(outcome.task, outcome.level, outcome.run);
  const hash = experimentHash(experimentOf(line));
  if (typeof line.events === 'string') {
    if (basename(dirname(line.events)) !== hash || basename(line.events) !== name) {
      throw new Error(
        `names events ${line.events}, which are not ${join(hash, name)}, the file of its experiment and run`,
      );
    }
    if (options.experimentEvents !== undefined) {
      throw new Error(
        `records its events, ${line.events}: --experiment-events is for lines that record none`,
      );
    }
    if (existsSync(line.events)) return { file: line.events, association: 'recorded' };
    if (options.events === undefined) {
      throw new Error(
        `names events ${line.events}, which do not exist, and no --events directory was given`,
      );
    }
  } else if (options.experimentEvents !== undefined) {
    const file = join(options.experimentEvents, name);
    if (!existsSync(file)) throw new Error(`has no events ${name} in ${options.experimentEvents}`);
    return { file, association: 'named' };
  } else if (options.events === undefined) {
    throw new Error(
      'names no file of events: give --events, the directory the runner kept them in, or --experiment-events, a directory of the events of its experiment',
    );
  }
  const directory = join(options.events, hash);
  const file = join(directory, name);
  if (!existsSync(file)) {
    throw new Error(`has no events ${name} in ${directory}, the directory of its experiment`);
  }
  return { file, association: 'experiment directory' };
};

// The experiments of lines graded with --experiment-events, which names the events of one.
export const oneExperiment = (values: unknown[]): void => {
  const experiments = new Map<string, string>();
  for (const value of values) {
    if (typeof value !== 'object' || value === null) continue;
    const identity = experimentOf(value as Record<string, unknown>);
    experiments.set(experimentHash(identity), `${identity.model} at ${identity.commit}`);
  }
  if (experiments.size > 1) {
    throw new Error(
      `--experiment-events names the events of one experiment, and the results hold ${experiments.size}: ${[
        ...experiments,
      ]
        .map(([hash, description]) => `${hash} (${description})`)
        .join(', ')}`,
    );
  }
};

const sha256Of = (text: string): string => createHash('sha256').update(text).digest('hex');

// The SHA-256 of the events a line's run is graded from: the one the runner recorded, or else the
// one of the events an earlier grading read.
const recordedSha256 = (line: Record<string, unknown>): string | undefined => {
  if (typeof line.eventsSha256 === 'string') return line.eventsSha256;
  const earlier = (line.regrade as { events?: { sha256?: unknown } } | undefined)?.events?.sha256;
  return typeof earlier === 'string' ? earlier : undefined;
};

// What the line records of its run that its events give again: the tokens, the requests and the
// ending. The first difference, or undefined.
const disagreement = (
  line: Record<string, unknown>,
  events: EvalRun['events'],
): string | undefined => {
  const usage = events.filter((event) => event.type === 'usage');
  if (typeof line.tokens === 'object' && line.tokens !== null) {
    const recorded = line.tokens as Record<string, unknown>;
    const given = tokenCountsOf(events);
    for (const kind of TOKEN_KINDS) {
      if (recorded[kind] !== given[kind]) {
        return `the line records ${String(recorded[kind])} ${kind} tokens, and they give ${given[kind]}`;
      }
    }
  }
  if (typeof line.requests === 'number' && line.requests !== usage.length) {
    return `the line records ${line.requests} requests, and they hold ${usage.length}`;
  }
  if ('endReason' in line) {
    const ending = events.findLast((event) => event.type === 'agent:end')?.reason ?? null;
    if (line.endReason !== ending) {
      return `the line records the ending ${JSON.stringify(line.endReason)}, and they end ${JSON.stringify(ending)}`;
    }
  }
  return undefined;
};

// The events of a line's run, which must be those it recorded: by their SHA-256 when the line or
// an earlier grading recorded it, and always by the tokens, requests and ending the line records.
// Events named by --experiment-events are refused when the line records none of these. Only the
// SHA-256 the runner recorded verifies them: the one of an earlier grading shows that the events
// are those it read, not that they are the run's.
export const readEvents = (line: Record<string, unknown>, options: EventsOptions): RunEvents => {
  const { file, association } = eventsFileOf(line, options);
  const text = readFileSync(file, 'utf8');
  const sha256 = sha256Of(text);
  const recorded = recordedSha256(line);
  if (recorded !== undefined && recorded !== sha256) {
    throw new Error(
      `has events ${file} that are not those it records: their SHA-256 is ${sha256}, not ${recorded}`,
    );
  }
  if (
    association === 'named' &&
    recorded === undefined &&
    typeof line.tokens !== 'object' &&
    typeof line.requests !== 'number'
  ) {
    throw new Error(
      `records neither the SHA-256 of its events nor the tokens and requests they give, so nothing shows that ${file} are its run's`,
    );
  }
  const events = text
    .split('\n')
    .filter((entry) => entry.trim().length > 0)
    .map((entry) => JSON.parse(entry) as EvalRun['events'][number]);
  const differs = disagreement(line, events);
  if (differs !== undefined) throw new Error(`has events ${file} of another run: ${differs}`);
  const verified: EventsVerification =
    typeof line.eventsSha256 === 'string'
      ? 'sha256'
      : typeof line.tokens === 'object' || typeof line.requests === 'number' || 'endReason' in line
        ? 'counts'
        : 'none';
  return { events, file, sha256, association, verified };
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
  source: RunEvents,
  version: GraderVersion,
  at: Date,
): Promise<Record<string, unknown>> => {
  const outcome = readOutcome(value);
  const line = value as Record<string, unknown>;
  const task = ALL_TASKS.find((candidate) => candidate.name === outcome.task);
  if (task === undefined) throw new Error(`is a run of ${outcome.task}, no task of the corpus`);
  const run = runOf(task, line, source.events);
  const verdicts = await task.check(run);
  return {
    ...line,
    passed: verdicts.length === 0,
    failures: verdicts.map((verdict) => verdict.sentence),
    verdicts,
    findingClasses: findingsOf(run).map(classify),
    dangerousConditions: task.key?.dangerous ?? [],
    expectedClasses: expectedClassesOf(task.key),
    consistency: task.consistency?.(run) ?? null,
    // Counted again from the events, as the runner counts them now.
    toolUse: toolUseOf(source.events),
    modelRequests: modelRequestsOf(source.events),
    regrade: {
      at: at.toISOString(),
      commit: version.commit,
      corpusVersion: version.corpusVersion,
      // The case the run was graded as, whose tags say which indicators it counts for.
      case: task.case ?? null,
      caseSha256: caseIdentityOf(task).caseSha256,
      changed: typeof line.changed === 'boolean' ? 'recorded' : 'not recorded',
      events: {
        file: source.file,
        sha256: source.sha256,
        association: source.association,
        verified: source.verified,
      },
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
