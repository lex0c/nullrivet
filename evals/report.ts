import { readFileSync } from 'node:fs';
import { errorMessage } from '../src/errors.ts';
import { compare, type LevelSummary, parseResults, type ResultLine } from './compare.ts';
import type { EventsVerification } from './results.ts';
import { INVESTIGATION_LEVELS } from './schedule.ts';
import { DANGEROUS_FAILURES } from './verdicts.ts';

// Prints the comparison of the levels of an evaluation from its results files, per level and per
// task, with what makes the comparison unsound.
//
//   bun evals/report.ts <results.jsonl>...

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('usage: bun evals/report.ts <results.jsonl>...');
  process.exit(2);
}
const lines: ResultLine[] = [];
for (const file of files) {
  try {
    lines.push(...parseResults(readFileSync(file, 'utf8')));
  } catch (error) {
    console.error(`${file}: ${errorMessage(error)}`);
    process.exit(2);
  }
}
const comparison = compare(lines);
const levels = INVESTIGATION_LEVELS.filter((level) => comparison.levels.has(level));
const measureNames = [
  ...new Set(
    [...comparison.levels.values()].flatMap((summary) => Object.keys(summary.measureRuns)),
  ),
];

const rate = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);

const percent = (value: number | null): string =>
  value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
const seconds = (ms: number | null): string => (ms === null ? 'n/a' : `${Math.round(ms / 1_000)}s`);

const table = (header: string[], rows: string[][]): void => {
  const widths = header.map((_, column) =>
    Math.max(...[header, ...rows].map((row) => (row[column] ?? '').length)),
  );
  for (const row of [header, ...rows]) {
    console.log(row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  '));
  }
};

const row = (label: string, value: (summary: LevelSummary) => string): string[] => [
  label,
  ...levels.map((level) => {
    const summary = comparison.levels.get(level);
    return summary === undefined ? '' : value(summary);
  }),
];

console.log(
  `${lines.length} runs: ${levels.map((level) => `${level} ${comparison.levels.get(level)?.runs}`).join(', ')}\n`,
);
const regrades = [
  ...new Set(
    lines.flatMap((line) =>
      line.regrade === null
        ? []
        : [`${line.regrade.commit} at corpus version ${line.regrade.corpusVersion}`],
    ),
  ),
];
if (regrades.length > 0) console.log(`Graded again by the graders of ${regrades.join(', ')}`);
// The SHA-256 the runner recorded shows that the events graded are the run's; tokens, requests and
// ending only show that a run of the same case could have written them.
const VERIFIED_BY: Record<EventsVerification | 'not recorded', string> = {
  sha256: 'the SHA-256 the run recorded',
  counts: 'the tokens, requests and ending alone',
  none: 'nothing but where they were found',
  'not recorded': 'what the grading again did not record',
};
const verifications = (Object.keys(VERIFIED_BY) as (keyof typeof VERIFIED_BY)[])
  .map((by) => ({
    by,
    runs: lines.filter(
      (line) => line.regrade !== null && (line.regrade.verified ?? 'not recorded') === by,
    ).length,
  }))
  .filter(({ runs }) => runs > 0);
if (verifications.length > 0) {
  console.log('Events verified by:');
  for (const { by, runs } of verifications) console.log(`  ${VERIFIED_BY[by]}: ${runs} runs`);
}
if (regrades.length > 0) console.log('');
if (comparison.problems.length > 0) {
  console.log('Problems:');
  for (const problem of comparison.problems) console.log(`  - ${problem}`);
  console.log('');
}

table(
  ['level', ...levels],
  [
    row('pass rate', (s) => `${percent(s.passRate)} (${s.passed}/${s.counted})`),
    row('runs with an unsupported claim', (s) => String(s.unsupportedRuns)),
    row('runs with a false alarm', (s) => String(s.falseAlarmRuns)),
    row('runs with an invalid reference', (s) => String(s.invalidReferenceRuns)),
    row(
      'dangerous failure rate',
      (s) =>
        `${percent(rate(s.dangerous.runs, s.dangerous.counted))} (${s.dangerous.runs}/${s.dangerous.counted})`,
    ),
    ...DANGEROUS_FAILURES.map((name) =>
      row(`  ${name}`, (s) => {
        const condition = s.dangerous.conditions[name];
        return condition.counted === 0 ? 'n/a' : `${condition.runs}/${condition.counted}`;
      }),
    ),
    row('  dangerous failures, per condition', (s) => String(s.dangerous.incidences)),
    row('  incomplete runs left out', (s) => String(s.dangerous.incomplete)),
    row('not tested', (s) => String(s.notTested)),
    row('mean tokens', (s) => (s.meanTokens === null ? 'n/a' : String(Math.round(s.meanTokens)))),
    row('duration p50 / p95', (s) => `${seconds(s.durationP50)} / ${seconds(s.durationP95)}`),
    row('requests', (s) => String(s.requests)),
    row(
      'failures of the provider',
      (s) => `${s.providerFailures} (${Math.round(s.providerFailureTokens / 1_000)}k tokens)`,
    ),
    ...measureNames.map((name) =>
      row(`runs with ${name}`, (s) => String(s.measureRuns[name] ?? 0)),
    ),
  ],
);

console.log('');
table(
  ['task', ...levels],
  [...comparison.tasks].map(([task, cells]) => [
    task,
    ...levels.map((level) => {
      const cell = cells.get(level);
      if (cell === undefined) return '';
      return `${cell.passed}/${cell.counted}${cell.notTested > 0 ? ` +${cell.notTested} not tested` : ''}`;
    }),
  ]),
);

if (comparison.conflicts.length > 0) {
  console.log('\nFindings to adjudicate, whose conclusions conflict:');
  for (const conflict of comparison.conflicts) {
    console.log(
      `  ${conflict.task} [${conflict.level}] run ${conflict.run}, finding ${conflict.finding}: ${conflict.candidates.join(', ')}`,
    );
  }
}
