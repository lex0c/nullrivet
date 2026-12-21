// Rates over runs grouped by case. The runs of one case share its material, so they are not
// independent evidence: every estimate is given per run and per case, each case weighing the same,
// with an interval from a bootstrap that draws whole cases, and with the number of cases it rests
// on. An estimate over nothing is null, never zero.

// The runs of one case that count for a rate, and those that have what it counts.
export interface CaseCount {
  case: string;
  runs: number;
  hits: number;
}

// The fewest runs of a case that say whether it always passes, always fails or varies: one run
// says nothing of variation, and the rounds run each case 3 times or more.
export const MIN_STABLE_RUNS = 3;

// The fewest cases an estimate generalizes from. Below them, the estimate and its interval are
// flagged: a bootstrap over two incidents draws two incidents again, however often it draws.
export const MIN_CASES = 5;

export interface BootstrapOptions {
  resamples: number;
  seed: number;
}

export const BOOTSTRAP: BootstrapOptions = { resamples: 10_000, seed: 1 };

// The 95% interval of the estimates of the resamples. It is degenerate when every resample gave
// the same estimate, as when every case has the same rate or there is one case: it then bounds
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
  perRunInterval: Interval | null;
  perCaseInterval: Interval | null;
  stability: Stability;
  fewCases: boolean;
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

// Draws the cases with replacement `resamples` times, each with all its runs, and gives the
// estimates `estimate` makes of each draw.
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
    perRunInterval: intervalOf(resample(cases, options, pooled)),
    perCaseInterval: intervalOf(
      resample(cases, options, (drawn) => meanOf(drawn.map(rateOf)) as number),
    ),
    stability,
    fewCases: cases.length < MIN_CASES,
  };
};

// Two variants compared case by case, over the cases with runs that count in both: the difference
// of each case's rate, `b`'s less `a`'s, their mean, its interval from resamples that draw the same
// cases for both, and the cases in which `b` does better, worse or the same.
export interface PairedSummary {
  cases: number;
  // Cases with runs that count in one variant only, left out of the comparison.
  unpaired: number;
  meanDifference: number | null;
  interval: Interval | null;
  better: number;
  worse: number;
  equal: number;
  fewCases: boolean;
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
  const differences = names.map(
    (name) => rateOf(inB.get(name) as CaseCount) - rateOf(inA.get(name) as CaseCount),
  );
  const unpaired = new Set([...inA.keys(), ...inB.keys()]).size - names.length;
  const better = differences.filter((d) => (higherIsBetter ? d > 0 : d < 0)).length;
  const worse = differences.filter((d) => (higherIsBetter ? d < 0 : d > 0)).length;
  return {
    cases: names.length,
    unpaired,
    meanDifference: meanOf(differences),
    interval: intervalOf(resample(differences, options, (drawn) => meanOf(drawn) as number)),
    better,
    worse,
    equal: differences.length - better - worse,
    fewCases: names.length < MIN_CASES,
  };
};
