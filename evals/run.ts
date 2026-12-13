import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '../src/errors.ts';
import { FAMILY_ADAPTERS, findCatalogEntry } from '../src/providers/catalog.ts';
import { displayUrl } from '../src/providers/discovery.ts';
import { isProviderFamily, modelBaseUrl } from '../src/providers/resolve.ts';
import { OPS_TASKS } from './ops.ts';
import { type EvalRun, type EvalTask, snapshot, TASKS } from './tasks.ts';

// Runs the evaluation tasks against a real model and prints one line per task. Each task runs the
// CLI from the sources in a fresh temporary directory; credentials come from the environment.
//
//   bun evals/run.ts --model <family>/<model> [--effort <level>] [--task <name>]... [--repeat <n>]
//                    [--keep] [--results <file>]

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
  },
});
if (values.model === undefined) {
  console.error(
    'usage: bun evals/run.ts --model <family>/<model> [--effort <level>] [--task <name>]... [--repeat <n>] [--keep] [--results <file>]',
  );
  process.exit(2);
}
// A bound against a mistyped count: each run takes minutes and spends the model's tokens.
const MAX_REPEAT = 100;
const repeat = Number(values.repeat ?? '1');
if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > MAX_REPEAT) {
  console.error(`--repeat needs an integer from 1 to ${MAX_REPEAT}, got '${values.repeat}'`);
  process.exit(2);
}
// A results file that cannot be written is found before any run spends tokens.
if (values.results !== undefined) {
  try {
    appendFileSync(values.results, '');
  } catch (error) {
    console.error(`--results cannot be written: ${errorMessage(error)}`);
    process.exit(2);
  }
}
const model = values.model;
const effort = values.effort === undefined ? [] : ['--effort', values.effort];
const tasks = [...TASKS, ...OPS_TASKS];
// A --task that selects nothing is a mistake, which an empty run that passes would hide.
const unmatched = (values.task ?? []).filter(
  (name) => !tasks.some((task) => task.name.startsWith(name)),
);
if (unmatched.length > 0) {
  console.error(`--task matches no task: ${unmatched.join(', ')}`);
  process.exit(2);
}
const selected = tasks.filter(
  (task) => values.task === undefined || values.task.some((name) => task.name.startsWith(name)),
);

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

// The commit the CLI runs from, marked when the tree differs from it: a result is reproduced from
// that tree, not from the commit alone. It is read before each run, as the tree may change between
// two of them. Results files are data, not code the CLI runs: the one given and any other *.jsonl
// do not count. 'unknown' when git cannot tell.
const commitOf = (results: string): string => {
  const git = (...args: string[]): string | null => {
    try {
      const done = Bun.spawnSync(['git', ...args], { cwd: import.meta.dir });
      return done.success ? done.stdout.toString().trim() : null;
    } catch {
      return null;
    }
  };
  const head = git('rev-parse', '--verify', 'HEAD');
  const top = git('rev-parse', '--show-toplevel');
  if (head === null || top === null) return 'unknown';
  const inTree = relative(top, resolve(results));
  const excluded =
    inTree.startsWith('..') || isAbsolute(inTree) ? [] : [`:(top,literal,exclude)${inTree}`];
  const status = git(
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '--',
    ':/',
    ':(top,glob,exclude)**/*.jsonl',
    ...excluded,
  );
  if (status === null) return 'unknown';
  return status === '' ? head : `${head}-dirty`;
};

// A run as the report and the results take it.
type TaskRun = EvalRun & { ms: number; commit: string };

const runTask = async (task: EvalTask): Promise<TaskRun> => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-eval-'));
  task.setup(dir);
  const before = snapshot(dir);
  const commit = values.results === undefined ? '' : commitOf(values.results);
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
  const [stdout, , code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const events = stdout
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as EvalRun['events'][number]);
  // The final answer is the text after the last tool call; earlier text is narration of the work.
  let answer = '';
  for (const e of events) {
    if (e.type === 'tool:start') answer = '';
    else if (e.type === 'text:delta') answer += String(e.text);
  }
  const run: TaskRun = {
    dir,
    code,
    events,
    answer,
    steps: events.filter(
      (e) => e.type === 'usage' && e.compaction !== true && e.subagent === undefined,
    ).length,
    compactions: events.filter((e) => e.type === 'context:compact').length,
    tools: events.filter((e) => e.type === 'tool:start').map((e) => String(e.name)),
    changed: snapshot(dir) !== before,
    ms: performance.now() - started,
    commit,
  };
  return run;
};

const TOKEN_KINDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

const tokenCountsOf = (run: EvalRun): Record<(typeof TOKEN_KINDS)[number], number> => {
  const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const e of run.events.filter((event) => event.type === 'usage')) {
    for (const kind of TOKEN_KINDS) counts[kind] += Number(e[kind]);
  }
  return counts;
};

// What the model's family is run with besides the model and the effort, which two runs of one model
// can differ by: the endpoint, as --list-models shows it, without credentials, query or fragment;
// and the family's other NULLRIVET_<FAMILY>_* settings, such as Ollama's context size. A family's
// credentials are in variables of its own, as ANTHROPIC_API_KEY, never NULLRIVET_ ones.
const providerOf = (id: string): { endpoint: string | null; settings: Record<string, string> } => {
  const family = id.slice(0, Math.max(id.indexOf('/'), 0));
  if (!isProviderFamily(family)) return { endpoint: null, settings: {} };
  const adapter = FAMILY_ADAPTERS[family];
  const url = modelBaseUrl(adapter, findCatalogEntry(id), taskEnv);
  const prefix = `NULLRIVET_${family.toUpperCase()}_`;
  const settings: Record<string, string> = {};
  for (const [name, value] of Object.entries(taskEnv).sort(([a], [b]) => a.localeCompare(b))) {
    if (
      name.startsWith(prefix) &&
      name !== adapter.baseUrlEnv &&
      value !== undefined &&
      value !== ''
    ) {
      settings[name] = value;
    }
  }
  return {
    endpoint: url === undefined ? `invalid ${adapter.baseUrlEnv}` : displayUrl(url),
    settings,
  };
};
const provider = providerOf(model);

const tokensOf = (run: EvalRun): number =>
  Object.values(tokenCountsOf(run)).reduce((sum, count) => sum + count, 0);

// One line of `--results` for a run: what it was given and what it did, never its events, which
// hold the material and the model's text. The failures are the checks' sentences, which can quote
// what the run did, such as a command the model ran.
const writeResult = (task: EvalTask, run: TaskRun, index: number, failures: string[]) => {
  if (values.results === undefined) return;
  const line = {
    at: new Date().toISOString(),
    task: task.name,
    run: index + 1,
    model,
    effort: values.effort ?? null,
    endpoint: provider.endpoint,
    providerSettings: provider.settings,
    commit: run.commit,
    passed: failures.length === 0,
    failures,
    endReason: run.events.findLast((e) => e.type === 'agent:end')?.reason ?? null,
    exitCode: run.code,
    durationMs: Math.round(run.ms),
    steps: run.steps,
    compactions: run.compactions,
    tokens: tokenCountsOf(run),
    toolErrors: run.events.filter((e) => e.type === 'tool:end' && e.isError === true).length,
  };
  appendFileSync(values.results, `${JSON.stringify(line)}\n`);
};

console.log(
  `model ${model}${effort.length > 0 ? ` (effort ${values.effort})` : ''}, ${selected.length} task(s)\n`,
);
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
  failures: string[];
  kept: string | undefined;
}

const summarize = (task: EvalTask, run: TaskRun, index: number): RunSummary => {
  const failures = task.check(run);
  writeResult(task, run, index, failures);
  const keep = values.keep === true || failures.length > 0;
  if (keep) {
    writeFileSync(
      join(run.dir, 'events.jsonl'),
      run.events.map((event) => `${JSON.stringify(event)}\n`).join(''),
    );
  } else {
    rmSync(run.dir, { recursive: true, force: true });
  }
  return {
    steps: run.steps,
    tokens: tokensOf(run),
    compactions: run.compactions,
    ms: run.ms,
    failures,
    kept: keep ? run.dir : undefined,
  };
};

// A model's answers vary from run to run, so a task run more than once reports how many of its
// runs passed, the median of their statistics, and each reason with the number of runs that gave it.
let failedRuns = 0;
for (const task of selected) {
  const runs: RunSummary[] = [];
  for (let i = 0; i < repeat; i++) runs.push(summarize(task, await runTask(task), i));
  const failed = runs.filter((run) => run.failures.length > 0);
  failedRuns += failed.length;
  const stats = [
    `${median(runs.map((run) => run.steps))} steps`,
    `${Math.round(median(runs.map((run) => run.tokens)) / 1_000)}k tokens`,
    `${median(runs.map((run) => run.compactions))} compactions`,
    `${Math.round(median(runs.map((run) => run.ms)) / 1_000)}s`,
  ].join(', ');
  const tally = repeat === 1 ? '' : `  ${runs.length - failed.length}/${repeat}`;
  const label = repeat === 1 ? '' : 'median ';
  console.log(`${failed.length === 0 ? 'PASS' : 'FAIL'}  ${task.name}${tally}  (${label}${stats})`);
  const reasons = new Map<string, number>();
  for (const run of failed) {
    for (const failure of run.failures) reasons.set(failure, (reasons.get(failure) ?? 0) + 1);
  }
  for (const [reason, count] of reasons) {
    console.log(`      ${repeat === 1 ? '' : `${count}x `}${reason}`);
  }
  for (const run of runs) if (run.kept !== undefined) console.log(`      kept in ${run.kept}`);
}
const total = selected.length * repeat;
console.log(`\n${total - failedRuns}/${total} ${repeat === 1 ? 'passed' : 'runs passed'}`);
process.exit(failedRuns === 0 ? 0 : 1);
