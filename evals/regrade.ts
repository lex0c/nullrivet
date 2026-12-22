import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '../src/errors.ts';
import { caseIdentityOf } from './cases.ts';
import { commitOf } from './commit.ts';
import { ALL_TASKS, readManifest } from './corpus.ts';
import { endingText, passed, runIsolated } from './isolated.ts';
import { oneExperiment, readEvents, regrade } from './regrading.ts';

// Grades again, with the graders of this tree, the runs of results files from their events, and
// prints their lines with the new grading. Nothing is printed when a line cannot be graded again.
//
//   bun evals/regrade.ts [--events <dir> | --experiment-events <dir>] <results.jsonl>...

const USAGE =
  'usage: bun evals/regrade.ts [--events <dir> | --experiment-events <dir>] <results.jsonl>...';

const { values, positionals } = parseArgs({
  options: { events: { type: 'string' }, 'experiment-events': { type: 'string' } },
  allowPositionals: true,
});
if (positionals.length === 0) {
  console.error(USAGE);
  process.exit(2);
}
if (values.events !== undefined && values['experiment-events'] !== undefined) {
  console.error(`--events and --experiment-events name the events in two ways: give one\n${USAGE}`);
  process.exit(2);
}
const eventsOptions = { events: values.events, experimentEvents: values['experiment-events'] };

// The version the lines record names the graders only when the tree is that of its commit and the
// manifest holds the cases as they are.
const commit = commitOf([]);
if (commit === 'unknown' || commit.endsWith('-dirty')) {
  console.error(
    `the graders' tree is commit '${commit}', which does not identify it: commit the graders before grading again`,
  );
  process.exit(2);
}
let corpusVersion: number;
try {
  const manifest = readManifest();
  const stale = ALL_TASKS.filter(
    (task) =>
      task.case !== undefined && manifest.cases[task.name] !== caseIdentityOf(task).caseSha256,
  ).map((task) => task.name);
  if (stale.length > 0) {
    throw new Error(
      `it does not hold the cases as they are now, which \`bun evals/manifest.ts\` writes at the next corpus version: ${stale.join(', ')}`,
    );
  }
  corpusVersion = manifest.corpusVersion;
} catch (error) {
  console.error(`the corpus manifest cannot be used: ${errorMessage(error)}`);
  process.exit(2);
}

const lines: { file: string; index: number; value: unknown }[] = [];
const problems: string[] = [];
for (const file of positionals) {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    console.error(`${file}: ${errorMessage(error)}`);
    process.exit(2);
  }
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim().length === 0) continue;
    try {
      lines.push({ file, index, value: JSON.parse(line) });
    } catch {
      problems.push(`${file}: line ${index + 1} is not JSON`);
    }
  }
}

// The commands the checks run in the grading sandbox, tried there first, as the runner does.
const probeDir = mkdtempSync(join(tmpdir(), 'nullrivet-eval-probe-'));
try {
  const names = new Set(
    lines.map(({ value }) => (value as Record<string, unknown> | null)?.task).map(String),
  );
  for (const task of ALL_TASKS.filter((candidate) => names.has(candidate.name))) {
    for (const probe of task.probes ?? []) {
      try {
        const ending = runIsolated(probeDir, probe, { timeoutMs: 10_000 });
        if (!passed(ending)) {
          problems.push(
            `${task.name}: \`${probe.join(' ')}\` does not run in the grading sandbox: ${endingText(ending)}`,
          );
        }
      } catch (error) {
        problems.push(`${task.name}: ${errorMessage(error)}`);
      }
    }
  }
} finally {
  rmSync(probeDir, { recursive: true, force: true });
}

if (eventsOptions.experimentEvents !== undefined) {
  try {
    oneExperiment(lines.map(({ value }) => value));
  } catch (error) {
    problems.push(errorMessage(error));
  }
}

const at = new Date();
const graded: string[] = [];
for (const { file, index, value } of lines) {
  try {
    const source = readEvents(value as Record<string, unknown>, eventsOptions);
    graded.push(JSON.stringify(await regrade(value, source, { commit, corpusVersion }, at)));
  } catch (error) {
    problems.push(`${file}: line ${index + 1} ${errorMessage(error)}`);
  }
}
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
for (const line of graded) console.log(line);
