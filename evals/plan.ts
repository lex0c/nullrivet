import { errorMessage } from '../src/errors.ts';
import { SPLITS, type Split } from './cases.ts';
import {
  type Comparison,
  modelOf,
  RECORDED_FIELDS,
  type ReportMode,
  type ResultLine,
} from './compare.ts';
import { EXPERIMENT_FIELDS, type ExperimentIdentity, experimentOf, fieldText } from './identity.ts';
import {
  INVESTIGATION_LEVELS,
  type InvestigationLevel,
  type PlannedRun,
  runKey,
} from './schedule.ts';

// The runs an evaluation is to make, written by the runner before its first run: its experiment,
// the identity of each case, and every run by task, level and repetition. A result is read against
// it, so that a run missing from both variants, or a case changed between them, is seen: a
// comparison of what was recorded alone would accept either.
// The end of the name of a plan's file, which the state of the tree leaves out, as it does results.
export const PLAN_SUFFIX = '.plan.json';

export interface Plan {
  at: string;
  identity: ExperimentIdentity;
  // The levels the evaluation was asked for; null when each task runs at the product's default.
  levels: InvestigationLevel[] | null;
  // The split of every case it runs: dev, or held-out in the final round alone.
  split: Split;
  cases: Record<string, string>;
  runs: PlannedRun[];
}

export const parsePlan = (text: string): Plan => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('the plan is not JSON');
  }
  const plan = value as Record<string, unknown> | null;
  if (typeof plan !== 'object' || plan === null || Array.isArray(plan)) {
    throw new Error('the plan is not a JSON object');
  }
  if (typeof plan.at !== 'string' || Number.isNaN(Date.parse(plan.at))) {
    throw new Error('the plan has no time it was written, `at`');
  }
  const identity = plan.identity as Record<string, unknown> | null;
  if (typeof identity !== 'object' || identity === null) {
    throw new Error('the plan has no identity of its experiment');
  }
  const missing = EXPERIMENT_FIELDS.filter((field) => !(field in identity));
  if (missing.length > 0) {
    throw new Error(`the plan's identity lacks ${missing.join(', ')}`);
  }
  const levels = plan.levels;
  if (
    levels !== null &&
    !(
      Array.isArray(levels) &&
      levels.length > 0 &&
      levels.every((level) => INVESTIGATION_LEVELS.includes(level as InvestigationLevel)) &&
      new Set(levels).size === levels.length
    )
  ) {
    throw new Error("the plan's levels are neither null nor known levels, each once");
  }
  if (!SPLITS.includes(plan.split as Split)) {
    throw new Error(`the plan's split is not ${SPLITS.join(' or ')}`);
  }
  const cases = plan.cases as Record<string, unknown> | null;
  if (
    typeof cases !== 'object' ||
    cases === null ||
    !Object.values(cases).every((hash) => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash))
  ) {
    throw new Error('the plan has no SHA-256 of each case, 64 lowercase hexadecimal digits');
  }
  const runs = plan.runs;
  if (
    !Array.isArray(runs) ||
    runs.length === 0 ||
    !runs.every(
      (run) =>
        typeof run?.task === 'string' &&
        run.task in cases &&
        INVESTIGATION_LEVELS.includes(run.level as InvestigationLevel) &&
        Number.isSafeInteger(run.run) &&
        run.run >= 1,
    )
  ) {
    throw new Error(
      'the plan has no runs, each of a case it holds, a known level and a repetition',
    );
  }
  const keys = new Set(runs.map((run) => runKey(run)));
  if (keys.size !== runs.length) throw new Error('the plan holds a run twice');
  return {
    at: plan.at,
    identity: experimentOf(identity),
    levels: levels as InvestigationLevel[] | null,
    split: plan.split as Split,
    cases: cases as Record<string, string>,
    runs: runs.map(({ task, level, run }) => ({ task, level, run })),
  };
};

// What differs between two plans but the time they were written, as the names of what differs.
export const planDifferences = (a: Plan, b: Plan): string[] => [
  ...EXPERIMENT_FIELDS.filter(
    (field) => fieldText(a.identity, field) !== fieldText(b.identity, field),
  ),
  ...(JSON.stringify(a.levels) === JSON.stringify(b.levels) ? [] : ['levels']),
  ...(a.split === b.split ? [] : ['split']),
  ...(JSON.stringify(Object.entries(a.cases).sort()) ===
  JSON.stringify(Object.entries(b.cases).sort())
    ? []
    : ['cases']),
  ...(JSON.stringify(a.runs.map(runKey).sort()) === JSON.stringify(b.runs.map(runKey).sort())
    ? []
    : ['runs']),
];

const lineKey = (line: ResultLine): string =>
  runKey({ task: line.task, level: line.investigate, run: line.run });

const some = (keys: string[]): string => {
  const [first] = keys;
  if (first === undefined) return '';
  const [task, level, run] = JSON.parse(first) as [string, string, number];
  return `, such as run ${run} of ${task} [${level}]`;
};

// What makes the results other than the runs the plan made: a run of another experiment or case
// identity, one the plan does not hold or recorded before it, and a planned run not recorded.
export const planProblems = (plan: Plan, lines: readonly ResultLine[]): string[] => {
  const problems: string[] = [];
  for (const field of EXPERIMENT_FIELDS) {
    const expected = fieldText(plan.identity, field);
    const other = lines.filter((line) => fieldText(line.identity, field) !== expected);
    if (other.length > 0) {
      problems.push(
        `${other.length} runs record another ${field} than the plan's ${expected || 'none'}${some(other.map(lineKey))}`,
      );
    }
  }
  const planned = new Set(plan.runs.map((run) => runKey(run)));
  const unplanned = lines.map(lineKey).filter((key) => !planned.has(key));
  if (unplanned.length > 0) {
    problems.push(`${unplanned.length} runs are not of the plan${some(unplanned)}`);
  }
  const recorded = new Set(lines.map(lineKey));
  const absent = plan.runs.map((run) => runKey(run)).filter((key) => !recorded.has(key));
  if (absent.length > 0) {
    problems.push(
      `${absent.length} of the ${plan.runs.length} runs of the plan are not recorded${some(absent)}`,
    );
  }
  const otherSplit = lines.filter((line) => line.split !== null && line.split !== plan.split);
  if (otherSplit.length > 0) {
    problems.push(
      `${otherSplit.length} runs are of another split than the plan's ${plan.split}${some(otherSplit.map(lineKey))}`,
    );
  }
  const unidentified = lines.filter((line) => line.caseSha256 === null);
  if (unidentified.length > 0) {
    problems.push(
      `${unidentified.length} runs record no case identity${some(unidentified.map(lineKey))}`,
    );
  }
  const changed = lines.filter(
    (line) =>
      line.caseSha256 !== null &&
      line.task in plan.cases &&
      line.caseSha256 !== plan.cases[line.task],
  );
  if (changed.length > 0) {
    problems.push(
      `${changed.length} runs record another case identity than the plan's${some(changed.map(lineKey))}`,
    );
  }
  const before = lines.filter(
    (line) => line.at === null || Date.parse(line.at) < Date.parse(plan.at),
  );
  if (before.length > 0) {
    problems.push(
      `${before.length} runs were not recorded after the plan was written${some(before.map(lineKey))}`,
    );
  }
  return problems;
};

// What an evaluation does with the plan file it names, given the lines its results already hold:
// write its plan when there is none, go on when the plan written is its own and it resumes, or
// stop, with the reason. A plan is written before the first run of its evaluation, and a strict
// report refuses a run recorded before it: one written for results that already hold lines would
// leave the runs still to make with no result.
export const planAction = (
  written: string | undefined,
  plan: Plan,
  resuming: boolean,
  held: number,
): { write: boolean } | { error: string } => {
  if (written === undefined) {
    return held === 0
      ? { write: true }
      : {
          error: `names no plan written, and the results already hold ${held} line(s), recorded before any plan written now: give the plan their evaluation wrote, or results without lines`,
        };
  }
  if (!resuming) {
    return {
      error:
        'names a plan already written: resume its evaluation with --resume, or give another file',
    };
  }
  let earlier: Plan;
  try {
    earlier = parsePlan(written);
  } catch (error) {
    return { error: `cannot be read: ${errorMessage(error)}` };
  }
  const differences = planDifferences(earlier, plan);
  return differences.length === 0
    ? { write: false }
    : { error: `holds another evaluation than this one: its ${differences.join(', ')} differ` };
};

// The fields of an experiment that are the model's own, which the plans of a comparison of models
// differ by.
const MODEL_FIELDS: readonly string[] = [
  'model',
  'effort',
  'endpoint',
  'endpointPathSha256',
  'providerSettings',
];

// What makes results other than the runs their plans made, by the mode of their comparison: a
// baseline and a comparison of levels read one plan, a comparison of models one plan per model,
// each planning the same runs; each plan's runs are read against it.
export const plansProblems = (
  plans: readonly Plan[],
  lines: readonly ResultLine[],
  mode: ReportMode,
): string[] => {
  const problems: string[] = [];
  const models = plans.map((plan) => modelOf(plan.identity));
  if (mode === 'models') {
    if (plans.length < 2) problems.push('a comparison of models reads the plan of each model');
    const twice = models.filter((model, index) => models.indexOf(model) !== index);
    if (twice.length > 0) {
      problems.push(`two plans of one model: ${[...new Set(twice)].join(', ')}`);
    }
  } else if (plans.length !== 1) {
    problems.push(
      `a ${mode === 'baseline' ? 'baseline' : 'comparison of levels'} reads one plan, and ${plans.length} were given`,
    );
  }
  const [first, ...others] = plans;
  for (const other of others) {
    if (first === undefined) break;
    const differences = planDifferences(first, other).filter(
      (field) => !MODEL_FIELDS.includes(field),
    );
    if (differences.length > 0) {
      problems.push(
        `the plan of ${modelOf(other.identity)} plans other ${differences.join(', ')} than that of ${modelOf(first.identity)}`,
      );
    }
  }
  for (const plan of plans) {
    if (mode === 'baseline' && plan.levels !== null) {
      problems.push(
        `a baseline runs each task at the product's default level, and its plan asks for ${plan.levels.join(', ')}`,
      );
    }
    if (mode === 'comparison' && (plan.levels === null || plan.levels.length < 2)) {
      problems.push('a comparison of levels plans two levels or more');
    }
    const model = modelOf(plan.identity);
    const own = lines.filter((line) => modelOf(line.identity) === model);
    problems.push(
      ...planProblems(plan, own).map((problem) =>
        mode === 'models' ? `${model}: ${problem}` : problem,
      ),
    );
  }
  const planless = lines.filter((line) => !models.includes(modelOf(line.identity)));
  if (planless.length > 0) {
    problems.push(
      `${planless.length} runs are of a model no plan names: ${[...new Set(planless.map((line) => modelOf(line.identity)))].join(', ')}`,
    );
  }
  return problems;
};

// What keeps results from being the result of their plans: the problems of their comparison and of
// their plans, a field of a round a run does not record, and a run graded again from events whose
// association nothing shows.
export const strictProblems = (
  plans: readonly Plan[],
  lines: readonly ResultLine[],
  comparison: Pick<Comparison, 'mode' | 'problems'>,
): string[] => {
  const unrecorded = RECORDED_FIELDS.flatMap((field) => {
    const runs = lines.filter((line) => line.unrecorded.includes(field)).length;
    return runs === 0 ? [] : [`${runs} runs do not record ${field}`];
  });
  const graded = lines.filter((line) => line.regrade !== null);
  const unverified = graded.filter((line) => line.regrade?.verified === null).length;
  const unshown = graded.filter((line) => line.regrade?.verified === 'none').length;
  return [
    ...comparison.problems,
    ...plansProblems(plans, lines, comparison.mode),
    ...unrecorded,
    ...(unverified > 0
      ? [`${unverified} runs graded again do not record what showed their events to be theirs`]
      : []),
    ...(unshown > 0
      ? [`${unshown} runs were graded again from events that nothing showed to be theirs`]
      : []),
  ];
};
