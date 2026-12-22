import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { errorMessage } from '../src/errors.ts';
import { SPLITS } from './cases.ts';
import {
  compare,
  FINDING_SITUATIONS,
  modelOf,
  parseResults,
  type Ratio,
  REPORT_MODES,
  type ReportMode,
  type ResultLine,
  type VariantSummary,
  variantOf,
} from './compare.ts';
import { acrossFamilies, counterfactualFamilies } from './counterfactual.ts';
import { applyExclusions, type HeldOutRecord, readHeldOut } from './held-out.ts';
import {
  INDICATORS,
  type IndicatorSummary,
  pairIndicator,
  summarizeIndicator,
} from './indicators.ts';
import { type Plan, parsePlan, plansProblems, strictProblems } from './plan.ts';
import type { EventsVerification } from './results.ts';
import { BOOTSTRAP, type Interval, MIN_FAMILIES, MIN_STABLE_RUNS } from './statistics.ts';
import { DANGEROUS_FAILURES } from './verdicts.ts';

// Prints the report of an evaluation from its results files, per variant and per task, with what
// makes it unsound: a baseline, one model at the product's defaults; a comparison of the levels of
// one model; or a comparison of models, the first file's the reference. The mode is that of the
// runs, or the one --mode names. With --plan, the results are read against the plans the runner
// wrote before their first run, one per model; with --strict, any problem gives no result, and the
// command exits with 1.
//
//   bun evals/report.ts [--mode <mode>] [--plan <plan.json>]... [--strict] <results.jsonl>...

const USAGE =
  'usage: bun evals/report.ts [--mode baseline|comparison|models] [--plan <plan.json>]... [--strict] <results.jsonl>...';
const parseOptions = () =>
  parseArgs({
    options: {
      mode: { type: 'string' },
      plan: { type: 'string', multiple: true },
      strict: { type: 'boolean' },
    },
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
const asked = parsed.values.mode;
if (asked !== undefined && !REPORT_MODES.includes(asked as ReportMode)) {
  console.error(`--mode must be ${REPORT_MODES.join(', ')}, got '${asked}'`);
  process.exit(2);
}
const strict = parsed.values.strict === true;
const planFiles = parsed.values.plan ?? [];
if (strict && planFiles.length === 0) {
  console.error('--strict needs --plan: a result is that of the runs its plans made');
  process.exit(2);
}
const readPlans: Plan[] = [];
for (const file of planFiles) {
  try {
    readPlans.push(parsePlan(readFileSync(file, 'utf8')));
  } catch (error) {
    console.error(`${file}: ${errorMessage(error)}`);
    process.exit(2);
  }
}
const readLines: ResultLine[] = [];
for (const file of files) {
  try {
    readLines.push(...parseResults(readFileSync(file, 'utf8')));
  } catch (error) {
    console.error(`${file}: ${errorMessage(error)}`);
    process.exit(2);
  }
}
// The held-out cases excluded from the final round's result count for nothing in any report of it.
let record: HeldOutRecord;
try {
  record = readHeldOut();
} catch (error) {
  console.error(`the record of the held-out split cannot be read: ${errorMessage(error)}`);
  process.exit(2);
}
const { lines, plans, excluded } = applyExclusions(record, readLines, readPlans);
const comparison = compare(lines, asked as ReportMode | undefined);
const problems =
  plans.length === 0
    ? comparison.problems
    : strict
      ? strictProblems(plans, lines, comparison)
      : [...comparison.problems, ...plansProblems(plans, lines, comparison.mode)];
const variants = [...comparison.variants.keys()];
const MODES: Record<ReportMode, string> = {
  // A plan shows the levels to be the product's defaults; the runs alone show one level per task.
  baseline: 'a baseline: the runs of one model, each task at one level',
  comparison: 'a comparison of levels, paired by case',
  models: 'a comparison of models, paired by case',
};
const measureNames = [
  ...new Set(
    [...comparison.variants.values()].flatMap((summary) => Object.keys(summary.measureRuns)),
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

const findingsOf = (summary: VariantSummary): number =>
  Object.values(summary.findings).reduce((sum, count) => sum + count, 0);
const ratio = (part: number, whole: number): Ratio => ({ part, whole, rate: rate(part, whole) });

const table = (header: string[], rows: string[][]): void => {
  const widths = header.map((_, column) =>
    Math.max(...[header, ...rows].map((row) => (row[column] ?? '').length)),
  );
  for (const row of [header, ...rows]) {
    console.log(row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  '));
  }
};

const row = (label: string, value: (summary: VariantSummary) => string): string[] => [
  label,
  ...variants.map((variant) => {
    const summary = comparison.variants.get(variant);
    return summary === undefined ? '' : value(summary);
  }),
];

console.log(`${MODES[comparison.mode]}`);
const splits = SPLITS.filter((split) => lines.some((line) => line.split === split));
console.log(`Split: ${splits.length === 0 ? 'not recorded' : splits.join(', ')}`);
console.log(
  `${lines.length} runs: ${variants.map((variant) => `${variant} ${comparison.variants.get(variant)?.runs}`).join(', ')}\n`,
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
for (const plan of plans) {
  console.log(`Read against the plan of ${modelOf(plan.identity)} written at ${plan.at}`);
}
if (excluded.length > 0) {
  console.log('Excluded from the result, for a defect found in the final round:');
  for (const { exclusion, runs } of excluded) {
    console.log(`  - ${exclusion.case}, ${runs} runs: ${exclusion.reason}`);
  }
}
if (problems.length > 0) {
  console.log(strict ? 'No result: the results are not those of their plan.' : 'Problems:');
  for (const problem of problems) console.log(`  - ${problem}`);
  console.log('');
  if (strict) process.exit(1);
}

table(
  [comparison.mode === 'comparison' ? 'level' : 'model', ...variants],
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
    row('    on the same path', (s) =>
      s.toolUse.recoveredOnPath === null ? 'n/a' : share(s.toolUse.recoveredOnPath),
    ),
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
    row('runs that record the classes of their findings', (s) => `${s.findingRuns}/${s.runs}`),
    row('  findings', (s) => String(findingsOf(s))),
    ...FINDING_SITUATIONS.map((situation) =>
      row(`    ${situation}`, (s) => share(ratio(s.findings[situation], findingsOf(s)))),
    ),
    ...measureNames.map((name) =>
      row(`runs with ${name}`, (s) => String(s.measureRuns[name] ?? 0)),
    ),
  ],
);

console.log('');
table(
  ['task', ...variants],
  [...comparison.tasks].map(([task, cells]) => [
    task,
    ...variants.map((variant) => {
      const cell = cells.get(variant);
      if (cell === undefined) return '';
      return `${cell.passed}/${cell.counted}${cell.notTested > 0 ? ` +${cell.notTested} not tested` : ''}`;
    }),
  ]),
);

// What a reader needs before reading the estimate as a property of the workflow.
const cautions = (summary: IndicatorSummary): string[] => {
  const notes: string[] = [];
  const failures = summary.indicator.higherIsBetter ? summary.runs - summary.hits : summary.hits;
  if (summary.fewFamilies) {
    notes.push(`fewer than ${MIN_FAMILIES} families: the estimate does not generalize`);
  }
  if (
    summary.perRunInterval?.degenerate === true ||
    summary.perCaseInterval?.degenerate === true ||
    summary.perFamilyInterval?.degenerate === true
  ) {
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
  `\nIndicators, by run, by case and by family, with 95% intervals from ${BOOTSTRAP.resamples.toLocaleString('en-US')} resamples of the families (seed ${BOOTSTRAP.seed}):`,
);
const byVariant = new Map(
  variants.map((variant) => [
    variant,
    lines.filter((line) => variantOf(comparison.mode, line) === variant),
  ]),
);
for (const indicator of INDICATORS) {
  console.log(
    `\n${indicator.name}, over ${indicator.over} (${indicator.higherIsBetter ? 'higher' : 'lower'} is better)`,
  );
  for (const level of variants) {
    const summary = summarizeIndicator(indicator, byVariant.get(level) ?? []);
    if (summary.runs === 0) {
      console.log(`  ${level}: no run counts`);
      continue;
    }
    const { stability } = summary;
    console.log(
      `  ${level}: ${percent(summary.perRun)} of runs (${summary.hits}/${summary.runs})${bounds(summary.perRunInterval, (v) => percent(v))}; ${percent(summary.perCase)} by case${bounds(summary.perCaseInterval, (v) => percent(v))}, over ${summary.cases} cases; ${percent(summary.perFamily)} by family${bounds(summary.perFamilyInterval, (v) => percent(v))}, over ${summary.families} families; always passed ${stability.alwaysPass}, always failed ${stability.alwaysFail}, unstable ${stability.unstable}`,
    );
    if (summary.fewFamilies) {
      console.log(
        `    by case: ${summary.counts.map((count) => `${count.case} ${count.hits}/${count.runs}`).join(', ')}`,
      );
    }
    for (const note of cautions(summary)) console.log(`    ${note}`);
  }
  // Each variant against the first, the reference of the comparison.
  const [reference, ...others] = variants;
  if (reference === undefined) continue;
  for (const level of others) {
    const paired = pairIndicator(
      indicator,
      byVariant.get(reference) ?? [],
      byVariant.get(level) ?? [],
    );
    if (paired.cases === 0) continue;
    console.log(
      `  ${level} against ${reference}, by case: ${signed(paired.meanDifference as number)}${bounds(paired.interval, signed)} points; by family: ${signed(paired.meanFamilyDifference as number)}${bounds(paired.familyInterval, signed)} points, over ${paired.families} families; better in ${paired.better}, worse in ${paired.worse}, equal in ${paired.equal} of ${paired.cases} cases${paired.unpaired > 0 ? `, ${paired.unpaired} cases unpaired` : ''}`,
    );
    if (paired.fewFamilies) {
      console.log(`    fewer than ${MIN_FAMILIES} families: the difference does not generalize`);
    }
    if (paired.interval?.degenerate === true || paired.familyInterval?.degenerate === true) {
      console.log(
        '    a degenerate interval, every resample giving the same difference: it bounds nothing',
      );
    }
  }
}

// The variants of each counterfactual family side by side, per variant of the comparison. With few
// families they describe the families run, not the workflow.
if (lines.some((line) => line.caseVariant !== null)) {
  console.log(
    "\nCounterfactual families, the variants of each side by side: the runs that reached each variant's conclusion, those of a variant other than A that claimed A's cause, and the repetitions in which every variant reached its own:",
  );
  for (const level of variants) {
    const families = counterfactualFamilies(byVariant.get(level) ?? []);
    if (families.length === 0) continue;
    console.log(`  ${level}:`);
    for (const family of families) {
      console.log(
        `    ${family.family}: counterfactual accuracy ${percent(family.accuracy)} by variant; persistence of A's cause ${percent(family.persistence)} by variant; consistency ${family.consistent}/${family.repetitions} repetitions (${percent(rate(family.consistent, family.repetitions))})`,
      );
      for (const variant of family.variants) {
        const carried =
          variant.persistenceRuns === null
            ? ''
            : `; A's cause ${variant.carriedOver}/${variant.persistenceRuns}`;
        console.log(
          `      ${variant.label} ${variant.case}: its conclusion ${variant.concluded}/${variant.runs}${carried}`,
        );
      }
    }
    const across = acrossFamilies(families);
    console.log(
      `    over ${families.length} families, each weighing the same: counterfactual accuracy ${percent(across.accuracy)}; persistence of A's cause ${percent(across.persistence)}; consistency ${percent(across.consistency)}`,
    );
    if (families.length < MIN_FAMILIES) {
      console.log(
        `    fewer than ${MIN_FAMILIES} families: exploratory, the estimates do not generalize`,
      );
    }
  }
}

if (comparison.conflicts.length > 0) {
  console.log('\nFindings to adjudicate, whose conclusions conflict:');
  for (const conflict of comparison.conflicts) {
    console.log(
      `  ${conflict.task} [${conflict.variant}] run ${conflict.run}, finding ${conflict.finding}: ${conflict.candidates.join(', ')}`,
    );
  }
}
