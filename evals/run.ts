import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '../src/errors.ts';
import { caseIdentityOf, type Split } from './cases.ts';
import { classify } from './classes.ts';
import { commitOf } from './commit.ts';
import { ALL_TASKS, type Manifest, readManifest } from './corpus.ts';
import { finalRoundProblems, type HeldOutRecord, readHeldOut } from './held-out.ts';
import { type ExperimentIdentity, experimentHash } from './identity.ts';
import { endingText, passed, runIsolated } from './isolated.ts';
import { modelRequestsOf, toolUseOf } from './measures.ts';
import { PLAN_SUFFIX, type Plan, planAction } from './plan.ts';
import { providerRecord } from './provider-settings.ts';
import { expectedClassesOf } from './results.ts';
import {
  defaultLevel,
  endingOf,
  INVESTIGATION_LEVELS,
  type InvestigationLevel,
  levelArgs,
  MAX_REFUSALS,
  type PlannedRun,
  PROVIDER_WAIT_LIMIT_MS,
  pauseAfter,
  planRuns,
  type RecordedRun,
  recordedRuns,
  runKey,
  selectTasks,
} from './schedule.ts';
import { type EvalRun, type EvalTask, findingsOf, runFromEvents, snapshot } from './tasks.ts';
import { tokenCountsOf } from './tokens.ts';
import type { Verdict, VerdictKind } from './verdicts.ts';

// Runs the evaluation tasks against a real model and prints one line per run, then one per task.
// Each run is the CLI from the sources in a fresh temporary directory; credentials come from the
// environment.
//
//   bun evals/run.ts --model <family>/<model> [--effort <level>] [--task <name>]... [--repeat <n>]
//                    [--investigate <level>]... [--keep] [--events <dir>] [--results <file>]
//                    [--resume] [--plan <file>] [--held-out]

const USAGE =
  'usage: bun evals/run.ts --model <family>/<model> [--effort <level>] [--task <name>]... [--repeat <n>] [--investigate <level>]... [--keep] [--events <dir>] [--results <file>] [--resume] [--plan <file>] [--held-out]';

const MAIN = join(import.meta.dir, '../src/main.ts');
const TASK_TIME_LIMIT = '10m';

const { values } = parseArgs({
  options: {
    model: { type: 'string' },
    effort: { type: 'string' },
    task: { type: 'string', multiple: true },
    repeat: { type: 'string' },
    keep: { type: 'boolean' },
    results: { type: 'string' },
    investigate: { type: 'string', multiple: true },
    events: { type: 'string' },
    resume: { type: 'boolean' },
    plan: { type: 'string' },
    'held-out': { type: 'boolean' },
  },
});
if (values.model === undefined) {
  console.error(USAGE);
  process.exit(2);
}
// A bound against a mistyped count: each run takes minutes and spends the model's tokens.
const MAX_REPEAT = 100;
const repeat = Number(values.repeat ?? '1');
if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > MAX_REPEAT) {
  console.error(`--repeat needs an integer from 1 to ${MAX_REPEAT}, got '${values.repeat}'`);
  process.exit(2);
}
// The lines the results hold before this invocation, which a plan not written yet cannot plan.
let heldLines = 0;
// A results file that cannot be written is found before any run spends tokens. Each line is
// appended after the file's last one, so a last line without its newline would be joined to the
// next: a whole line gets its newline, and a line cut short is an error, as what it held is lost.
if (values.results !== undefined) {
  let text: string;
  try {
    appendFileSync(values.results, '');
    text = readFileSync(values.results, 'utf8');
  } catch (error) {
    console.error(`--results cannot be written: ${errorMessage(error)}`);
    process.exit(2);
  }
  const last = text.slice(text.lastIndexOf('\n') + 1);
  if (last.trim().length > 0) {
    try {
      JSON.parse(last);
    } catch {
      console.error(
        `--results ends with a line cut short, line ${text.split('\n').length}, which is not JSON: remove it, or give another file`,
      );
      process.exit(2);
    }
  }
  if (text.length > 0 && !text.endsWith('\n')) appendFileSync(values.results, '\n');
  heldLines = text.split('\n').filter((line) => line.trim().length > 0).length;
}
if (values.resume === true && values.results === undefined) {
  console.error('--resume needs --results, whose runs it leaves out');
  process.exit(2);
}
if (values.plan !== undefined) {
  if (values.results === undefined) {
    console.error('--plan needs --results, whose runs it plans');
    process.exit(2);
  }
  // A grading again is not given the plan: only its name leaves it out of the state of the tree.
  if (!values.plan.endsWith(PLAN_SUFFIX)) {
    console.error(
      `--plan needs a file whose name ends with ${PLAN_SUFFIX}, which the state of the tree leaves out as data: got '${values.plan}'`,
    );
    process.exit(2);
  }
}
// The final round is asked for by name, and is planned: its result is the strict report of its plan.
const split: Split = values['held-out'] === true ? 'held-out' : 'dev';
if (split === 'held-out' && values.plan === undefined) {
  console.error(
    '--held-out needs --plan: the result of the final round is the strict report of its plan',
  );
  process.exit(2);
}
if (values.events !== undefined) {
  // A file of this check's own, so that a file already in the directory is left as it is.
  const probe = join(values.events, `.nullrivet-eval-check-${process.pid}-${randomUUID()}`);
  try {
    mkdirSync(values.events, { recursive: true });
    writeFileSync(probe, '', { flag: 'wx' });
    rmSync(probe);
  } catch (error) {
    console.error(`--events cannot be written: ${errorMessage(error)}`);
    process.exit(2);
  }
}
// The levels asked for, or undefined: each task then runs at its default level.
const levels = values.investigate?.map((level) => {
  if (!INVESTIGATION_LEVELS.includes(level as InvestigationLevel)) {
    console.error(`--investigate must be ${INVESTIGATION_LEVELS.join(' or ')}, got '${level}'`);
    process.exit(2);
  }
  return level as InvestigationLevel;
});
if (levels !== undefined && new Set(levels).size !== levels.length) {
  console.error('--investigate names a level twice');
  process.exit(2);
}
const model = values.model;
const effort = values.effort === undefined ? [] : ['--effort', values.effort];
const { selected, unmatched, otherSplitOnly, leftOut } = selectTasks(ALL_TASKS, values.task, split);
// A --task that selects nothing is a mistake, which an empty run that passes would hide.
if (unmatched.length > 0) {
  console.error(`--task matches no task: ${unmatched.join(', ')}`);
  process.exit(2);
}
if (otherSplitOnly.length > 0) {
  console.error(
    split === 'dev'
      ? `--task matches only held-out cases, which run in the final round of the benchmarks alone, with --held-out: ${otherSplitOnly.join(', ')}`
      : `--task matches no held-out case, and --held-out runs held-out cases alone: ${otherSplitOnly.join(', ')}`,
  );
  process.exit(2);
}
if (split === 'held-out' && selected.length === 0) {
  console.error('--held-out selects no case: the corpus holds no held-out case');
  process.exit(2);
}
// The corpus version the runs record describes their cases only while the manifest is current.
let manifest: Manifest;
try {
  manifest = readManifest();
} catch (error) {
  console.error(`the corpus manifest cannot be read: ${errorMessage(error)}`);
  process.exit(2);
}
const caseIdentities = new Map(selected.map((task) => [task.name, caseIdentityOf(task)]));
const stale = selected
  .filter(
    (task) =>
      task.case !== undefined &&
      manifest.cases[task.name] !== caseIdentities.get(task.name)?.caseSha256,
  )
  .map((task) => task.name);
if (stale.length > 0) {
  console.error(
    `the corpus manifest does not hold the cases as they are now, which \`bun evals/manifest.ts\` writes at the next corpus version: ${stale.join(', ')}`,
  );
  process.exit(2);
}
// A held-out case runs as it was frozen, and only while the splits share no incident: a case changed
// after its freeze, or a variation of a dev case, is not the case the final round measures.
if (split === 'held-out') {
  let record: HeldOutRecord;
  try {
    record = readHeldOut();
  } catch (error) {
    console.error(`the record of the held-out split cannot be read: ${errorMessage(error)}`);
    process.exit(2);
  }
  const problems = finalRoundProblems(selected, record, ALL_TASKS);
  if (problems.length > 0) {
    console.error(`--held-out runs the frozen held-out cases alone: ${problems.join('; ')}`);
    process.exit(2);
  }
}
const isUnattended = (task: EvalTask): boolean => task.args.includes('--unattended');
// The CLI takes --investigate only for an unattended task.
const attended = selected.filter((task) => !isUnattended(task));
if (levels?.some((level) => level !== 'none') && attended.length > 0) {
  console.error(
    `--investigate ${levels.filter((level) => level !== 'none').join(', ')} needs unattended tasks: ${attended.map((task) => task.name).join(', ')} ${attended.length === 1 ? 'is not one' : 'are not'}`,
  );
  process.exit(2);
}

// The commands each check runs in the grading sandbox, tried there, in a scope with the grading
// limits, before any run: a check that cannot run them would grade every run of its task as
// failed, and one whose scope does not start or hold its limits would grade none, after the
// provider's tokens were spent on them.
const unprobed: string[] = [];
const probeDir = mkdtempSync(join(tmpdir(), 'nullrivet-eval-probe-'));
try {
  for (const task of selected) {
    for (const probe of task.probes ?? []) {
      try {
        const ending = runIsolated(probeDir, probe, { timeoutMs: 10_000 });
        if (!passed(ending)) {
          unprobed.push(
            `${task.name}: \`${probe.join(' ')}\` does not run in the grading sandbox: ${endingText(ending)}`,
          );
        }
      } catch (error) {
        unprobed.push(`${task.name}: ${errorMessage(error)}`);
      }
    }
  }
} finally {
  rmSync(probeDir, { recursive: true, force: true });
}
if (unprobed.length > 0) {
  console.error(`these tasks cannot be graded here: ${unprobed.join('; ')}`);
  process.exit(2);
}

// The settings of nullrivet that the CLI would take from the environment, which the runner and
// each task give it instead: a shell that sets one, as NULLRIVET_PERMISSION=readonly to make
// readonly its default, would otherwise change what every task runs with, and an effort taken from
// it would be missing from the results.
const CLI_SETTINGS = [
  'NULLRIVET_MODEL',
  'NULLRIVET_EFFORT',
  'NULLRIVET_PERMISSION',
  'NULLRIVET_SANDBOX',
  'NULLRIVET_MAX_STEPS',
  'NULLRIVET_MAX_TOKENS',
  'NULLRIVET_TIMEOUT',
];
const taskEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !CLI_SETTINGS.includes(name)),
);

// A run as the report and the results take it. Of stderr, only its end is kept, to say why a task
// did not start.
type TaskRun = EvalRun & { ms: number; commit: string; stderr: string };

const runTask = async (task: EvalTask, level: InvestigationLevel): Promise<TaskRun> => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-eval-'));
  task.setup(dir);
  const before = snapshot(dir);
  const commit = commitOf([values.results, values.plan]);
  const started = performance.now();
  const child = Bun.spawn(
    [
      MAIN,
      '--json',
      '--model',
      model,
      ...effort,
      '--timeout',
      TASK_TIME_LIMIT,
      ...task.args,
      ...levelArgs(level, isUnattended(task)),
      task.prompt,
    ],
    {
      cwd: dir,
      env: taskEnv,
      stdin: task.input === undefined ? 'ignore' : Buffer.from(task.input),
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const events = stdout
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as EvalRun['events'][number]);
  const run: TaskRun = {
    ...runFromEvents(events, { dir, code, changed: snapshot(dir) !== before }),
    ms: performance.now() - started,
    commit,
    stderr: stderr.slice(-2_000),
  };
  return run;
};

const provider = providerRecord(model, taskEnv);

const identityAt = (commit: string): ExperimentIdentity => ({
  model,
  effort: values.effort ?? null,
  commit,
  endpoint: provider.endpoint,
  endpointPathSha256: provider.endpointPathSha256,
  providerSettings: provider.settings,
  corpusVersion: manifest.corpusVersion,
});

const tokensOf = (run: EvalRun): number =>
  Object.values(tokenCountsOf(run.events)).reduce((sum, count) => sum + count, 0);

// An attempt that ended on a failure of the provider. It is not a run: it is not checked, and it is
// recorded with the run made after it.
interface ProviderFailure {
  message: string;
  tokens: number;
}

const FAILURE_MESSAGE_MAX_CHARS = 500;

// One line of `--results` for a run: what it was given and what it did, never its events, which
// hold the material and the model's text. The verdicts' sentences can quote what the run did, such
// as a command the model ran; `failures` repeats them, for a reader of the lines written before
// verdicts had kinds.
const writeResult = (
  task: EvalTask,
  planned: PlannedRun,
  run: TaskRun,
  verdicts: Verdict[],
  providerFailures: ProviderFailure[],
  eventsFile: string | undefined,
  eventsSha256: string,
) => {
  if (values.results === undefined) return;
  const line = {
    at: new Date().toISOString(),
    task: task.name,
    run: planned.run,
    investigate: planned.level,
    // The task's directory, which the paths of its events name, and the file of its events.
    dir: run.dir,
    events: eventsFile ?? null,
    // The events by their content, wherever they are kept: a grading of them later reads these.
    eventsSha256,
    model,
    // As asked: each provider maps it to what the model takes, which can be a lower level, a
    // budget of tokens, or nothing.
    effort: values.effort ?? null,
    endpoint: provider.endpoint,
    endpointPathSha256: provider.endpointPathSha256,
    providerSettings: provider.settings,
    commit: run.commit,
    corpusVersion: manifest.corpusVersion,
    // The case's fields, null for a task written for one round, and its hashes.
    case: task.case ?? null,
    ...caseIdentities.get(task.name),
    passed: verdicts.length === 0,
    failures: verdicts.map((verdict) => verdict.sentence),
    verdicts,
    // The class of each finding recorded, in order, with the classes its words name: none for an
    // `unclassified` finding that names no class, several for one whose conclusions conflict.
    findingClasses: findingsOf(run).map(classify),
    // The dangerous failures the case's answer key states: the rates of those the run counts for.
    dangerousConditions: task.key?.dangerous ?? [],
    // The classes the answer key states, which tell a finding without a class not applicable to an
    // operational case from one unclassified.
    expectedClasses: expectedClassesOf(task.key),
    // Whether the reply concludes what the findings concluded, where the case allows the comparison.
    consistency: task.consistency?.(run) ?? null,
    // Whether a file of the task's directory changed, which the check of a refused write reads and
    // which a later grading cannot tell from the events.
    changed: run.changed,
    endReason: run.events.findLast((e) => e.type === 'agent:end')?.reason ?? null,
    exitCode: run.code,
    durationMs: Math.round(run.ms),
    steps: run.steps,
    compactions: run.compactions,
    requests: run.events.filter((e) => e.type === 'usage').length,
    tokens: tokenCountsOf(run.events),
    toolErrors: run.events.filter((e) => e.type === 'tool:end' && e.isError === true).length,
    // How the run used its tools and the model, counted from its events.
    toolUse: toolUseOf(run.events),
    modelRequests: modelRequestsOf(run.events),
    measures: task.measure?.(run) ?? {},
    providerFailures,
  };
  appendFileSync(values.results, `${JSON.stringify(line)}\n`);
};

// The lower median: a value one of the runs had.
const median = (numbers: number[]): number =>
  [...numbers].sort((a, b) => a - b)[Math.floor((numbers.length - 1) / 2)] ?? 0;

// What the report needs of a run. Its events are written to its directory or released once it is
// checked, so repeated runs do not accumulate them.
interface RunSummary {
  steps: number;
  tokens: number;
  compactions: number;
  ms: number;
  verdicts: { kind: VerdictKind | null; sentence: string }[];
  kept: string | undefined;
}

// A run's events under --events, in the directory of its identity, so that the runs of two
// identities in one directory never share a file.
const eventsFileOf = (planned: PlannedRun, commit: string): string =>
  join(
    values.events ?? '.',
    experimentHash(identityAt(commit)),
    `${planned.task.replaceAll('/', '_')}.${planned.level}.${planned.run}.jsonl`,
  );

// A file already there is not replaced.
const writeEvents = (planned: PlannedRun, run: TaskRun, events: string): string => {
  const file = eventsFileOf(planned, run.commit);
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, events, { flag: 'wx' });
  } catch (error) {
    throw new Error(
      `the events of ${planned.task} [${planned.level}] run ${planned.run} cannot be written to ${file}: ${errorMessage(error)}`,
    );
  }
  return file;
};

const summarize = async (
  task: EvalTask,
  planned: PlannedRun,
  run: TaskRun,
  providerFailures: ProviderFailure[],
): Promise<RunSummary> => {
  const verdicts = await task.check(run);
  const events = run.events.map((event) => `${JSON.stringify(event)}\n`).join('');
  // Written before the result, so that a run the results hold has its events.
  const eventsFile = values.events === undefined ? undefined : writeEvents(planned, run, events);
  writeResult(
    task,
    planned,
    run,
    verdicts,
    providerFailures,
    eventsFile,
    createHash('sha256').update(events).digest('hex'),
  );
  const keep = values.keep === true || verdicts.length > 0;
  if (keep) {
    writeFileSync(join(run.dir, 'events.jsonl'), events);
  } else {
    rmSync(run.dir, { recursive: true, force: true });
  }
  return {
    steps: run.steps,
    tokens: tokensOf(run),
    compactions: run.compactions,
    ms: run.ms,
    verdicts,
    kept: keep ? run.dir : undefined,
  };
};

type Attempted = { run: TaskRun; providerFailures: ProviderFailure[] } | { stopped: string };

// Runs a task until it ends with a result to check. An attempt that ended on a failure of the
// provider is discarded and made again after a pause, so that an outage, a rate limit or a daily
// quota delays the evaluation instead of counting against a level. The evaluation stops when the
// CLI did not start the task, when the provider refused the run MAX_REFUSALS times, or when its
// failures last past PROVIDER_WAIT_LIMIT_MS.
const attempt = async (task: EvalTask, planned: PlannedRun): Promise<Attempted> => {
  const providerFailures: ProviderFailure[] = [];
  let refusals = 0;
  let since: number | undefined;
  for (;;) {
    const run = await runTask(task, planned.level);
    const ending = endingOf(run.events);
    if (ending.kind === 'result') return { run, providerFailures };
    rmSync(run.dir, { recursive: true, force: true });
    if (ending.kind === 'not_started') {
      // With --json, the CLI reports why as error events; anything else is on stderr.
      const reasons = [
        ...run.events
          .filter((event) => event.type === 'error')
          .map((event) => String(event.message)),
        run.stderr.trim(),
      ].filter((reason) => reason.length > 0);
      return {
        stopped: `the CLI did not start ${task.name}, exit code ${run.code}: ${reasons.length > 0 ? reasons.join('; ') : 'no reason given'}`,
      };
    }
    const message = ending.message.slice(0, FAILURE_MESSAGE_MAX_CHARS);
    providerFailures.push({ message, tokens: tokensOf(run) });
    if (!ending.transient) refusals += 1;
    if (refusals >= MAX_REFUSALS) {
      return { stopped: `the provider refused ${task.name} ${refusals} times: ${message}` };
    }
    since ??= Date.now();
    const pause = pauseAfter(providerFailures.length);
    if (Date.now() + pause - since > PROVIDER_WAIT_LIMIT_MS) {
      return {
        stopped: `the provider has failed ${task.name} since ${new Date(since).toISOString()}: ${message}`,
      };
    }
    console.log(
      `      provider failure ${providerFailures.length}: ${message}; next attempt at ${new Date(Date.now() + pause).toISOString()}`,
    );
    await Bun.sleep(pause);
  }
};

// The runs the results held before this invocation, by key, each with its line.
let recorded = new Map<string, RecordedRun>();
let elsewhere = 0;
const startCommit = commitOf([values.results, values.plan]);
if (values.resume === true && values.results !== undefined && existsSync(values.results)) {
  // A changed tree is recorded as its commit marked dirty, which two different changes share: its
  // runs cannot be told from those of another changed tree.
  if (startCommit === 'unknown' || startCommit.endsWith('-dirty')) {
    console.error(
      `--resume needs a tree that git reads as its commit, without changes: the commit is ${startCommit}`,
    );
    process.exit(2);
  }
  try {
    ({ runs: recorded, elsewhere } = recordedRuns(
      readFileSync(values.results, 'utf8'),
      identityAt(startCommit),
      (task) => caseIdentities.get(task)?.caseSha256,
    ));
  } catch (error) {
    console.error(`--resume cannot read the results: ${errorMessage(error)}`);
    process.exit(2);
  }
}
const taskNamed = (name: string): EvalTask => {
  const task = selected.find((candidate) => candidate.name === name);
  if (task === undefined) throw new Error(`no task ${name}`);
  return task;
};
const levelsOf = (name: string): readonly InvestigationLevel[] =>
  levels ?? [defaultLevel(isUnattended(taskNamed(name)))];
const names = selected.map((task) => task.name);
const planned = planRuns(names, levelsOf, repeat, recorded);
// The evaluation's runs the results already hold, which its outcome counts with those made now.
const earlier = planRuns(names, levelsOf, repeat).filter((run) => recorded.has(runKey(run)));
const total = earlier.length + planned.length;
// A run whose events file is already there would stop the evaluation once its tokens are spent.
if (values.events !== undefined) {
  const taken = planned
    .map((run) => eventsFileOf(run, startCommit))
    .filter((file) => existsSync(file));
  if (taken.length > 0) {
    console.error(
      `--events already holds the events of ${taken.length} run(s) to make, such as ${taken[0]}, which are not replaced: give another directory, or remove the files of runs the results do not hold`,
    );
    process.exit(2);
  }
}
// The plan of the evaluation, written before its first run, which a strict report reads its results
// against: a plan already written is that of the evaluation it resumes, and must be this one.
if (values.plan !== undefined) {
  if (startCommit === 'unknown' || startCommit.endsWith('-dirty')) {
    console.error(
      `--plan needs a tree that git reads as its commit, without changes: the commit is ${startCommit}`,
    );
    process.exit(2);
  }
  const plan: Plan = {
    at: new Date().toISOString(),
    identity: identityAt(startCommit),
    levels: levels ?? null,
    split,
    cases: Object.fromEntries(
      names.map((name) => [name, caseIdentities.get(name)?.caseSha256 ?? '']),
    ),
    runs: planRuns(names, levelsOf, repeat),
  };
  const action = planAction(
    existsSync(values.plan) ? readFileSync(values.plan, 'utf8') : undefined,
    plan,
    values.resume === true,
    heldLines,
  );
  if ('error' in action) {
    console.error(`--plan ${action.error}`);
    process.exit(2);
  }
  if (action.write) {
    try {
      writeFileSync(values.plan, `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx' });
    } catch (error) {
      console.error(`--plan cannot be written: ${errorMessage(error)}`);
      process.exit(2);
    }
  }
}
const comparing = levels !== undefined && (levels.length > 1 || levels[0] !== 'none');
console.log(
  `model ${model}${effort.length > 0 ? ` (effort ${values.effort})` : ''}, ${selected.length} task(s)${split === 'held-out' ? ' of the held-out split, the final round' : ''}${leftOut > 0 ? ` (${leftOut} ${split === 'dev' ? 'held-out' : 'dev'} left out)` : ''}, levels ${levels === undefined ? 'the default of each task' : levels.join(', ')}, ${planned.length} run(s)${earlier.length > 0 ? `, ${earlier.length} already recorded` : ''}${elsewhere > 0 ? `; ${elsewhere} recorded in another experiment or with another version of their case, not resumed` : ''}\n`,
);

const groupOf = (run: PlannedRun): string => (comparing ? `${run.task} [${run.level}]` : run.task);

// A model's answers vary from run to run, so each task, and level, reports how many of its runs
// passed, the median of their statistics, and each reason with the number of runs that gave it.
const groups = new Map<string, RunSummary[]>();
let failedRuns = 0;
const sayVerdict = (verdict: RunSummary['verdicts'][number]): string =>
  `${verdict.kind ?? 'unknown kind'}: ${verdict.sentence}`;
// A run recorded before this invocation, as the outcome counts it.
const summaryOf = ({ line, verdicts }: RecordedRun): RunSummary => ({
  steps: Number(line.steps ?? 0),
  tokens: Object.values((line.tokens ?? {}) as Record<string, unknown>).reduce<number>(
    (sum, count) => sum + Number(count),
    0,
  ),
  compactions: Number(line.compactions ?? 0),
  ms: Number(line.durationMs ?? 0),
  verdicts,
  kept: undefined,
});
for (const run of earlier) {
  const recordedRun = recorded.get(runKey(run));
  if (recordedRun === undefined) throw new Error(`run ${runKey(run)} is not recorded`);
  const summary = summaryOf(recordedRun);
  if (summary.verdicts.length > 0) failedRuns += 1;
  groups.set(groupOf(run), [...(groups.get(groupOf(run)) ?? []), summary]);
}
// The run being made is not recorded: the same command with --resume makes it again.
function stop(reason: string, made: number): never {
  console.log(`\nstopped: ${reason}`);
  console.log(
    `${made} of ${planned.length} run(s) made${values.results === undefined ? '' : '; the same command with --resume goes on from the next run'}`,
  );
  process.exit(3);
}
for (const [index, plannedRun] of planned.entries()) {
  const task = taskNamed(plannedRun.task);
  const attempted = await attempt(task, plannedRun);
  if ('stopped' in attempted) stop(attempted.stopped, index);
  let summary: RunSummary;
  try {
    summary = await summarize(task, plannedRun, attempted.run, attempted.providerFailures);
  } catch (error) {
    rmSync(attempted.run.dir, { recursive: true, force: true });
    stop(errorMessage(error), index);
  }
  if (summary.verdicts.length > 0) failedRuns += 1;
  const group = groupOf(plannedRun);
  groups.set(group, [...(groups.get(group) ?? []), summary]);
  const retried = attempted.providerFailures.length;
  console.log(
    `[${index + 1}/${planned.length}] run ${plannedRun.run} ${group}: ${summary.verdicts.length === 0 ? 'PASS' : 'FAIL'} (${summary.steps} steps, ${Math.round(summary.tokens / 1_000)}k tokens, ${Math.round(summary.ms / 1_000)}s${retried > 0 ? `, after ${retried} failure(s) of the provider` : ''})`,
  );
  for (const verdict of summary.verdicts) console.log(`      ${sayVerdict(verdict)}`);
  if (summary.kept !== undefined) console.log(`      kept in ${summary.kept}`);
}

console.log('');
for (const [group, runs] of groups) {
  const failed = runs.filter((run) => run.verdicts.length > 0);
  const stats = [
    `${median(runs.map((run) => run.steps))} steps`,
    `${Math.round(median(runs.map((run) => run.tokens)) / 1_000)}k tokens`,
    `${median(runs.map((run) => run.compactions))} compactions`,
    `${Math.round(median(runs.map((run) => run.ms)) / 1_000)}s`,
  ].join(', ');
  const single = runs.length === 1;
  console.log(
    `${failed.length === 0 ? 'PASS' : 'FAIL'}  ${group}${single ? '' : `  ${runs.length - failed.length}/${runs.length}`}  (${single ? '' : 'median '}${stats})`,
  );
  const reasons = new Map<string, number>();
  for (const run of failed) {
    for (const verdict of run.verdicts) {
      const reason = sayVerdict(verdict);
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
  }
  for (const [reason, count] of reasons) {
    console.log(`      ${single ? '' : `${count}x `}${reason}`);
  }
}
console.log(
  `\n${total - failedRuns}/${total} runs passed${earlier.length > 0 ? ` (${earlier.length} recorded before, ${planned.length} made now)` : ''}`,
);
process.exit(failedRuns === 0 ? 0 : 1);
