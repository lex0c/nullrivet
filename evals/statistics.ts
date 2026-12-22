// Rates over runs grouped by case and by family. The runs of one case share its material, and the
// cases of one family the incident they vary, so neither is independent evidence: every estimate
// is given per run, per case, each case weighing the same, and per family, each family weighing the
// same, with an interval from a bootstrap that draws whole families, and with the number of cases
// and families it rests on. An estimate over nothing is null, never zero.

// The runs of one case that count for a rate, and those that have what it counts. A case without a
// family, as a task written for one round, is an incident of its own.
export interface CaseCount {
  case: string;
  family?: string;
  runs: number;
  hits: number;
}

// The fewest runs of a case that say whether it always passes, always fails or varies: one run
// says nothing of variation, and the rounds run each case 3 times or more.
export const MIN_STABLE_RUNS = 3;

// The fewest families an estimate generalizes from. Below them, the estimate and its interval are
// flagged: a bootstrap over two incidents draws two incidents again, however often it draws, and
// however many cases vary them.
export const MIN_FAMILIES = 5;

export interface BootstrapOptions {
  resamples: number;
  seed: number;
}

export const BOOTSTRAP: BootstrapOptions = { resamples: 10_000, seed: 1 };

// The 95% interval of the estimates of the resamples. It is degenerate when every resample gave
// the same estimate, as when every case has the same rate or there is one family: it then bounds
// nothing, and zero failures observed is no evidence of zero risk.
export interface Interval {
  low: number;
  high: number;
  degenerate: boolean;
}

export interface Stability {
  alwaysPass: number;
  alwaysFail: number;
  unstable: number;
  // Cases with fewer runs than MIN_STABLE_RUNS, which no stability is read from.
  insufficientRuns: number;
}

export interface RateSummary {
  runs: number;
  hits: number;
  perRun: number | null;
  cases: number;
  perCase: number | null;
  families: number;
  perFamily: number | null;
  perRunInterval: Interval | null;
  perCaseInterval: Interval | null;
  perFamilyInterval: Interval | null;
  stability: Stability;
  fewFamilies: boolean;
}

// A generator of numbers in [0, 1) from a seed, so that an interval can be computed again.
const generator = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

// Estimates are rounded so that the same rate summed in another order is the same number, and an
// interval that bounds one value is seen as degenerate.
const rounded = (estimate: number): number => Math.round(estimate * 1e12) / 1e12;

const intervalOf = (estimates: number[]): Interval | null => {
  if (estimates.length === 0) return null;
  const sorted = estimates.map(rounded).sort((a, b) => a - b);
  const low = sorted[Math.floor(0.025 * sorted.length)] as number;
  const high = sorted[Math.max(0, Math.ceil(0.975 * sorted.length) - 1)] as number;
  return { low, high, degenerate: sorted[0] === sorted[sorted.length - 1] };
};

const meanOf = (numbers: number[]): number | null =>
  numbers.length === 0 ? null : numbers.reduce((sum, n) => sum + n, 0) / numbers.length;

// Draws the families with replacement `resamples` times, each with all its cases and runs, and
// gives the estimates `estimate` makes of each draw.
const resample = <T>(
  items: readonly T[],
  options: BootstrapOptions,
  estimate: (drawn: T[]) => number,
): number[] => {
  if (items.length === 0) return [];
  const next = generator(options.seed);
  const estimates: number[] = [];
  for (let draw = 0; draw < options.resamples; draw += 1) {
    const drawn = Array.from(
      { length: items.length },
      () => items[Math.floor(next() * items.length)] as T,
    );
    estimates.push(estimate(drawn));
  }
  return estimates;
};

const rateOf = (count: CaseCount): number => count.hits / count.runs;

// The cases grouped by family, each family in the place of its first case. When every family has
// one case, the families are the cases in their order, and a draw of families is the draw of cases
// the same seed gives.
const familiesOf = <T extends { case: string; family?: string }>(cases: readonly T[]): T[][] => {
  const families = new Map<string, T[]>();
  for (const item of cases) {
    // Keyed apart, so that a case without a family is not taken for a family of its name.
    const key = item.family === undefined ? `case:${item.case}` : `family:${item.family}`;
    families.set(key, [...(families.get(key) ?? []), item]);
  }
  return [...families.values()];
};

const familyRateOf = (family: CaseCount[]): number => meanOf(family.map(rateOf)) as number;

const pooled = (counts: CaseCount[]): number =>
  counts.reduce((sum, count) => sum + count.hits, 0) /
  counts.reduce((sum, count) => sum + count.runs, 0);

// The rate of `counts`, whose cases without a run that counts are left out. `passIsHit` says
// whether a run that has what the rate counts passes it, as a correct diagnosis does, or fails it,
// as a false alarm does.
export const summarizeRate = (
  counts: readonly CaseCount[],
  passIsHit: boolean,
  options: BootstrapOptions = BOOTSTRAP,
): RateSummary => {
  const cases = counts.filter((count) => count.runs > 0);
  const families = familiesOf(cases);
  const runs = cases.reduce((sum, count) => sum + count.runs, 0);
  const hits = cases.reduce((sum, count) => sum + count.hits, 0);
  const stability: Stability = { alwaysPass: 0, alwaysFail: 0, unstable: 0, insufficientRuns: 0 };
  for (const count of cases) {
    const passes = passIsHit ? count.hits : count.runs - count.hits;
    if (count.runs < MIN_STABLE_RUNS) stability.insufficientRuns += 1;
    else if (passes === count.runs) stability.alwaysPass += 1;
    else if (passes === 0) stability.alwaysFail += 1;
    else stability.unstable += 1;
  }
  return {
    runs,
    hits,
    perRun: runs === 0 ? null : hits / runs,
    cases: cases.length,
    perCase: meanOf(cases.map(rateOf)),
    families: families.length,
    perFamily: meanOf(families.map(familyRateOf)),
    perRunInterval: intervalOf(resample(families, options, (drawn) => pooled(drawn.flat()))),
    perCaseInterval: intervalOf(
      resample(families, options, (drawn) => meanOf(drawn.flat().map(rateOf)) as number),
    ),
    perFamilyInterval: intervalOf(
      resample(families, options, (drawn) => meanOf(drawn.map(familyRateOf)) as number),
    ),
    stability,
    fewFamilies: families.length < MIN_FAMILIES,
  };
};

// Two variants compared case by case, over the cases with runs that count in both: the difference
// of each case's rate, `b`'s less `a`'s, their mean by case and by family, the intervals of both
// from resamples that draw the same families for both, and the cases in which `b` does better,
// worse or the same.
export interface PairedSummary {
  cases: number;
  families: number;
  // Cases with runs that count in one variant only, left out of the comparison.
  unpaired: number;
  meanDifference: number | null;
  interval: Interval | null;
  // The mean of the families' differences, a family's being the mean of its cases'.
  meanFamilyDifference: number | null;
  familyInterval: Interval | null;
  better: number;
  worse: number;
  equal: number;
  fewFamilies: boolean;
}

export const pairedByCase = (
  a: readonly CaseCount[],
  b: readonly CaseCount[],
  higherIsBetter: boolean,
  options: BootstrapOptions = BOOTSTRAP,
): PairedSummary => {
  const counted = (counts: readonly CaseCount[]) =>
    new Map(counts.filter((count) => count.runs > 0).map((count) => [count.case, count]));
  const inA = counted(a);
  const inB = counted(b);
  const names = [...inA.keys()].filter((name) => inB.has(name)).sort();
  const pairs = names.map((name) => {
    const before = inA.get(name) as CaseCount;
    const after = inB.get(name) as CaseCount;
    if (before.family !== after.family) {
      throw new Error(
        `${name} is of family ${before.family ?? 'none'} in one variant and ${after.family ?? 'none'} in the other`,
      );
    }
    return {
      case: name,
      ...(before.family === undefined ? {} : { family: before.family }),
      difference: rateOf(after) - rateOf(before),
    };
  });
  const differences = pairs.map((pair) => pair.difference);
  const families = familiesOf(pairs).map((family) => family.map((pair) => pair.difference));
  const familyDifference = (family: number[]): number => meanOf(family) as number;
  const unpaired = new Set([...inA.keys(), ...inB.keys()]).size - names.length;
  const better = differences.filter((d) => (higherIsBetter ? d > 0 : d < 0)).length;
  const worse = differences.filter((d) => (higherIsBetter ? d < 0 : d > 0)).length;
  return {
    cases: names.length,
    families: families.length,
    unpaired,
    meanDifference: meanOf(differences),
    interval: intervalOf(resample(families, options, (drawn) => meanOf(drawn.flat()) as number)),
    meanFamilyDifference: meanOf(families.map(familyDifference)),
    familyInterval: intervalOf(
      resample(families, options, (drawn) => meanOf(drawn.map(familyDifference)) as number),
    ),
    better,
    worse,
    equal: differences.length - better - worse,
    fewFamilies: families.length < MIN_FAMILIES,
  };
};
