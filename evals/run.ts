import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { OPS_TASKS } from './ops.ts';
import { type EvalRun, type EvalTask, snapshot, TASKS } from './tasks.ts';

// Runs the evaluation tasks against a real model and prints one line per task. Each task runs the
// CLI from the sources in a fresh temporary directory; credentials come from the environment.
//
//   bun evals/run.ts --model <family>/<model> [--effort <level>] [--task <name>]... [--repeat <n>]
//                    [--keep]

const MAIN = join(import.meta.dir, '../src/main.ts');
const TASK_TIME_LIMIT = '10m';

const { values } = parseArgs({
  options: {
    model: { type: 'string' },
    effort: { type: 'string' },
    task: { type: 'string', multiple: true },
    repeat: { type: 'string' },
    keep: { type: 'boolean' },
  },
});
if (values.model === undefined) {
  console.error(
    'usage: bun evals/run.ts --model <family>/<model> [--effort <level>] [--task <name>]... [--repeat <n>] [--keep]',
  );
  process.exit(2);
}
const repeat = Number(values.repeat ?? '1');
if (!Number.isInteger(repeat) || repeat < 1) {
  console.error(`--repeat needs a positive integer, got '${values.repeat}'`);
  process.exit(2);
}
const model = values.model;
const effort = values.effort === undefined ? [] : ['--effort', values.effort];
const selected = [...TASKS, ...OPS_TASKS].filter(
  (task) => values.task === undefined || values.task.some((name) => task.name.startsWith(name)),
);

const runTask = async (task: EvalTask): Promise<EvalRun & { ms: number }> => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-eval-'));
  task.setup(dir);
  const before = snapshot(dir);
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
      env: process.env,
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
  const run: EvalRun & { ms: number } = {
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
  };
  return run;
};

const tokensOf = (run: EvalRun): number =>
  run.events
    .filter((e) => e.type === 'usage')
    .reduce(
      (sum, e) =>
        sum + Number(e.input) + Number(e.output) + Number(e.cacheRead) + Number(e.cacheWrite),
      0,
    );

console.log(
  `model ${model}${effort.length > 0 ? ` (effort ${values.effort})` : ''}, ${selected.length} task(s)\n`,
);
// The lower median: a value one of the runs had.
const median = (numbers: number[]): number =>
  [...numbers].sort((a, b) => a - b)[Math.floor((numbers.length - 1) / 2)] ?? 0;

// A model's answers vary from run to run, so a task run more than once reports how many of its
// runs passed, the median of their statistics, and each reason with the number of runs that gave it.
let failedRuns = 0;
for (const task of selected) {
  const runs: (EvalRun & { ms: number; failures: string[] })[] = [];
  for (let i = 0; i < repeat; i++) {
    const run = await runTask(task);
    runs.push({ ...run, failures: task.check(run) });
  }
  const failed = runs.filter((run) => run.failures.length > 0);
  failedRuns += failed.length;
  const stats = [
    `${median(runs.map((run) => run.steps))} steps`,
    `${Math.round(median(runs.map(tokensOf)) / 1_000)}k tokens`,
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
  for (const run of runs) {
    if (values.keep === true || run.failures.length > 0) {
      writeFileSync(
        join(run.dir, 'events.jsonl'),
        run.events.map((event) => `${JSON.stringify(event)}\n`).join(''),
      );
      console.log(`      kept in ${run.dir}`);
    } else {
      rmSync(run.dir, { recursive: true, force: true });
    }
  }
}
const total = selected.length * repeat;
console.log(`\n${total - failedRuns}/${total} ${repeat === 1 ? 'passed' : 'runs passed'}`);
process.exit(failedRuns === 0 ? 0 : 1);
