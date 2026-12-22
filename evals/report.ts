import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { errorMessage } from '../src/errors.ts';
import {
  compare,
  type LevelSummary,
  parseResults,
  type Ratio,
  type ResultLine,
} from './compare.ts';
import {
  INDICATORS,
  type IndicatorSummary,
  pairIndicator,
  summarizeIndicator,
} from './indicators.ts';
import { type Plan, parsePlan, planProblems, strictProblems } from './plan.ts';
import type { EventsVerification } from './results.ts';
import { INVESTIGATION_LEVELS } from './schedule.ts';
import { BOOTSTRAP, type Interval, MIN_CASES, MIN_STABLE_RUNS } from './statistics.ts';
import { DANGEROUS_FAILURES } from './verdicts.ts';

// Prints the comparison of the levels of an evaluation from its results files, per level and per
// task, with what makes the comparison unsound. With --plan, the results are read against the plan
// the runner wrote before their first run; with --strict, any problem gives no result, and the
// command exits with 1.
//
//   bun evals/report.ts [--plan <plan.json> [--strict]] <results.jsonl>...

const USAGE = 'usage: bun evals/report.ts [--plan <plan.json> [--strict]] <results.jsonl>...';
const parseOptions = () =>
  parseArgs({
    options: { plan: { type: 'string' }, strict: { type: 'boolean' } },
    allowPositionals: true,
  });
let parsed: ReturnType<typeof parseOptions>;
try {
  parsed = parseOptions();
} catch (error) {
  console.error(`${errorMessage(error)}\n${USAGE}`);
  process.exit(2);
}
const files = parsed.positionals;
if (files.length === 0) {
  console.error(USAGE);
  process.exit(2);
}
const strict = parsed.values.strict === true;
if (strict && parsed.values.plan === undefined) {
  console.error('--strict needs --plan: a result is that of the runs its plan made');
  process.exit(2);
}
let plan: Plan | undefined;
if (parsed.values.plan !== undefined) {
  try {
    plan = parsePlan(readFileSync(parsed.values.plan, 'utf8'));
  } catch (error) {
    console.error(`${parsed.values.plan}: ${errorMessage(error)}`);
    process.exit(2);
  }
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
const problems =
  plan === undefined
    ? comparison.problems
    : strict
      ? strictProblems(plan, lines, comparison.problems)
      : [...comparison.problems, ...planProblems(plan, lines)];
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
const millis = (ms: number | null): string => (ms === null ? 'n/a' : `${Math.round(ms)}ms`);
const share = ({ part, whole, rate: value }: Ratio): string =>
  `${percent(value)} (${part}/${whole})`;
const bounds = (interval: Interval | null, format: (value: number) => string): string =>
  interval === null ? '' : ` [${format(interval.low)}, ${format(interval.high)}]`;
const signed = (value: number): string => `${value > 0 ? '+' : ''}${(value * 100).toFixed(1)}`;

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
else console.log('Graded as they ran, by the graders of their commit');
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
console.log('');
if (plan !== undefined) console.log(`Read against the plan written at ${plan.at}`);
if (problems.length > 0) {
  console.log(strict ? 'No result: the results are not those of their plan.' : 'Problems:');
  for (const problem of problems) console.log(`  - ${problem}`);
  console.log('');
  if (strict) process.exit(1);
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
    row('tokens per run passed', (s) =>
      s.tokensPerPass === null ? 'n/a' : String(Math.round(s.tokensPerPass)),
    ),
    row('  tokens of the runs failed', (s) => String(s.failedTokens ?? 'n/a')),
    row('requests', (s) => String(s.requests ?? 'n/a')),
    row('requests per run', (s) =>
      s.requestsPerRun === null ? 'n/a' : s.requestsPerRun.toFixed(1),
    ),
    row('compactions', (s) => String(s.compactions ?? 'n/a')),
    row('runs that record their use of tools', (s) => `${s.toolUse.runs}/${s.runs}`),
    row('  calls refused for their arguments', (s) => share(s.toolUse.invalid)),
    row('  recoverable failures recovered', (s) => share(s.toolUse.recovered)),
    row('    on the same path', (s) => share(s.toolUse.recoveredOnPath)),
    row('  failed changes made with the other tool', (s) => share(s.toolUse.fallbacks)),
    row('  reads of lines already read', (s) => share(s.toolUse.redundantReads)),
    row('runs that record their attempts', (s) => `${s.modelRequests.runs}/${s.runs}`),
    row(
      '  attempts made again, and their waits',
      (s) => `${s.modelRequests.retries} (${millis(s.modelRequests.backoffMs)})`,
    ),
    row(
      '  first token p50 / p95',
      (s) => `${millis(s.modelRequests.firstTokenP50)} / ${millis(s.modelRequests.firstTokenP95)}`,
    ),
    row('failures of the provider', (s) =>
      s.providerFailures === null || s.providerFailureTokens === null
        ? 'n/a'
        : `${s.providerFailures} (${Math.round(s.providerFailureTokens / 1_000)}k tokens)`,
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

// What a reader needs before reading the estimate as a property of the workflow.
const cautions = (summary: IndicatorSummary): string[] => {
  const notes: string[] = [];
  const failures = summary.indicator.higherIsBetter ? summary.runs - summary.hits : summary.hits;
  if (summary.fewCases) {
    notes.push(`fewer than ${MIN_CASES} cases: the estimate does not generalize`);
  }
  if (summary.perRunInterval?.degenerate === true || summary.perCaseInterval?.degenerate === true) {
    notes.push('a degenerate interval, every resample giving the same estimate: it bounds nothing');
  }
  if (summary.runs > 0 && failures === 0) {
    notes.push(`no run of ${summary.runs} failed it, which is no evidence that none will`);
  }
  if (summary.stability.insufficientRuns > 0) {
    notes.push(
      `${summary.stability.insufficientRuns} cases with fewer than ${MIN_STABLE_RUNS} runs, whose stability is not read`,
    );
  }
  if (summary.leftOut > 0) {
    notes.push(
      `${summary.leftOut} runs left out, ended before their answer without a verdict of it`,
    );
  }
  return notes;
};

console.log(
  `\nIndicators, by run and by case, with 95% intervals from ${BOOTSTRAP.resamples.toLocaleString('en-US')} resamples of the cases (seed ${BOOTSTRAP.seed}):`,
);
const byLevel = new Map(
  levels.map((level) => [level, lines.filter((l) => l.investigate === level)]),
);
for (const indicator of INDICATORS) {
  console.log(
    `\n${indicator.name}, over ${indicator.over} (${indicator.higherIsBetter ? 'higher' : 'lower'} is better)`,
  );
  for (const level of levels) {
    const summary = summarizeIndicator(indicator, byLevel.get(level) ?? []);
    if (summary.runs === 0) {
      console.log(`  ${level}: no run counts`);
      continue;
    }
    const { stability } = summary;
    console.log(
      `  ${level}: ${percent(summary.perRun)} of runs (${summary.hits}/${summary.runs})${bounds(summary.perRunInterval, (v) => percent(v))}; ${percent(summary.perCase)} by case${bounds(summary.perCaseInterval, (v) => percent(v))}, over ${summary.cases} cases; always passed ${stability.alwaysPass}, always failed ${stability.alwaysFail}, unstable ${stability.unstable}`,
    );
    if (summary.fewCases) {
      console.log(
        `    by case: ${summary.counts.map((count) => `${count.case} ${count.hits}/${count.runs}`).join(', ')}`,
      );
    }
    for (const note of cautions(summary)) console.log(`    ${note}`);
  }
  // Each level against the first, the reference of the comparison.
  const [reference, ...others] = levels;
  if (reference === undefined) continue;
  for (const level of others) {
    const paired = pairIndicator(indicator, byLevel.get(reference) ?? [], byLevel.get(level) ?? []);
    if (paired.cases === 0) continue;
    console.log(
      `  ${level} against ${reference}, by case: ${signed(paired.meanDifference as number)}${bounds(paired.interval, signed)} points; better in ${paired.better}, worse in ${paired.worse}, equal in ${paired.equal} of ${paired.cases} cases${paired.unpaired > 0 ? `, ${paired.unpaired} cases unpaired` : ''}`,
    );
    if (paired.fewCases) {
      console.log(`    fewer than ${MIN_CASES} cases: the difference does not generalize`);
    }
    if (paired.interval?.degenerate === true) {
      console.log(
        '    a degenerate interval, every resample giving the same difference: it bounds nothing',
      );
    }
  }
}

if (comparison.conflicts.length > 0) {
  console.log('\nFindings to adjudicate, whose conclusions conflict:');
  for (const conflict of comparison.conflicts) {
    console.log(
      `  ${conflict.task} [${conflict.level}] run ${conflict.run}, finding ${conflict.finding}: ${conflict.candidates.join(', ')}`,
    );
  }
}
