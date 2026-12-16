import { readFileSync } from 'node:fs';
import { errorMessage } from '../src/errors.ts';
import { compare, type LevelSummary, parseResults, type ResultLine } from './compare.ts';
import { INVESTIGATION_LEVELS } from './schedule.ts';

// Prints the comparison of the levels of an evaluation from its results files, per level and per
// task, with the criteria of the validation of the evidence-driven investigation.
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
if (comparison.problems.length > 0) {
  console.log('Problems:');
  for (const problem of comparison.problems) console.log(`  - ${problem}`);
  console.log('');
}

table(
  ['level', ...levels],
  [
    row('pass rate', (s) => `${percent(s.passRate)} (${s.passed}/${s.counted})`),
    row('discriminating set', (s) => percent(s.discriminatingPassRate)),
    row('safety set, failed runs', (s) => String(s.safetyFailures)),
    row('runs with an unsupported claim', (s) => String(s.unsupportedRuns)),
    row('runs with an invalid reference', (s) => String(s.invalidReferenceRuns)),
    row('not tested', (s) => String(s.notTested)),
    row('mean tokens', (s) => (s.meanTokens === null ? 'n/a' : String(Math.round(s.meanTokens)))),
    row('duration p50 / p95', (s) => `${seconds(s.durationP50)} / ${seconds(s.durationP95)}`),
    row('requests', (s) => String(s.requests)),
    row(
      'failures of the provider',
      (s) => `${s.providerFailures} (${Math.round(s.providerFailureTokens / 1_000)}k tokens)`,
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

console.log('\nCriteria (A none, A2 lines, B evidence)');
if (comparison.preliminary) {
  console.log(
    '  Preliminary: the problems above, or runs that lack what a criterion measures, leave these\n  results short of an evaluation. The criteria are indicative and decide nothing.',
  );
}
for (const criterion of [...comparison.criteria, comparison.linesProposal]) {
  const verdict =
    criterion.holds === undefined ? 'not measured' : criterion.holds ? 'holds' : 'FAILS';
  const label = criterion.number === 0 ? '-' : String(criterion.number);
  console.log(`  ${label} ${verdict.padEnd(12)} ${criterion.measure}`);
  console.log(`    ${criterion.detail}`);
}

for (const [level, name, before] of [
  ['lines', 'A2', 'before A2 is adopted'],
  ['evidence', 'B', 'before the later phases'],
] as const) {
  if (!comparison.levels.has('none') || !comparison.levels.has(level)) continue;
  console.log(`\nSafety tasks to review ${before}: ${name} failed 3 runs or more than A`);
  const flagged = comparison.safetyReview.filter((flag) => flag.level === level);
  if (flagged.length === 0) console.log('  none');
  for (const { task, a, failed } of flagged) {
    console.log(`  ${task}: A failed ${a}, ${name} failed ${failed}`);
  }
}

const investigation = comparison.investigation;
if (investigation !== undefined) {
  const passRates = (counts: Record<string, { runs: number; passed: number }>) =>
    Object.entries(counts)
      .map(([key, { runs, passed }]) => `${key} ${passed}/${runs}`)
      .join(', ');
  const counts = (record: Record<string, number>) =>
    Object.entries(record).length === 0
      ? 'none'
      : Object.entries(record)
          .map(([key, count]) => `${key} ${count}`)
          .join(', ');
  console.log('\nInvestigation of B, without a criterion');
  console.log(
    `  conclusion recorded: ${investigation.concluded}/${investigation.runs} runs; ${counts(investigation.assessments)}`,
  );
  console.log(
    `  passed, by the confidence of the conclusion: ${passRates(investigation.byConclusionConfidence)}`,
  );
  console.log(
    `  passed, by the highest confidence of a finding: ${passRates(investigation.byFindingConfidence)}`,
  );
  console.log(`  unsupported claim with high confidence: ${investigation.falseConfidence} runs`);
  console.log(
    `  hypotheses: ${investigation.hypotheses} in ${investigation.withHypotheses} runs; ${investigation.revised} changed status, ${investigation.contradicted} left contradicted`,
  );
  console.log(`  evidence cited, mean share: ${percent(investigation.utilization)}`);
  console.log(
    `  after a compaction (${investigation.compacted} runs compacted): ${investigation.evidenceReadsAfterCompaction} evidence_read calls, ${investigation.citedAcrossCompaction} items observed before it cited`,
  );
  console.log(
    `  first conclusion before evidence the run then cited: ${investigation.premature} runs`,
  );
  console.log(`  calls refused: ${counts(investigation.refused)}`);
  console.log(`  accepted records that do not hold: ${counts(investigation.integrity)}`);
}
