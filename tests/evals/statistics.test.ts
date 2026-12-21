import { describe, expect, test } from 'bun:test';
import {
  BOOTSTRAP,
  type CaseCount,
  MIN_CASES,
  pairedByCase,
  summarizeRate,
} from '../../evals/statistics.ts';

const count = (name: string, runs: number, hits: number): CaseCount => ({
  case: name,
  runs,
  hits,
});
const cases = (spec: [number, number][]): CaseCount[] =>
  spec.map(([runs, hits], index) => count(`case-${index}`, runs, hits));

describe('a rate over the runs of cases', () => {
  test('of no failure in 20 runs is zero, and its interval bounds nothing', () => {
    const summary = summarizeRate(
      cases([
        [5, 0],
        [5, 0],
        [5, 0],
        [5, 0],
      ]),
      false,
    );
    expect(summary).toMatchObject({ runs: 20, hits: 0, perRun: 0, cases: 4, perCase: 0 });
    expect(summary.perRunInterval).toEqual({ low: 0, high: 0, degenerate: true });
    expect(summary.perCaseInterval?.degenerate).toBe(true);
  });

  test('over no run is null, not zero', () => {
    const summary = summarizeRate([], true);
    expect(summary).toMatchObject({
      runs: 0,
      hits: 0,
      perRun: null,
      cases: 0,
      perCase: null,
      perRunInterval: null,
      perCaseInterval: null,
      fewCases: true,
    });
  });

  test('leaves out the cases without a run that counts, as those of runs not tested', () => {
    const summary = summarizeRate([count('a', 0, 0), count('b', 0, 0)], true);
    expect(summary.perRun).toBeNull();
    expect(summary.cases).toBe(0);
    const some = summarizeRate([count('a', 0, 0), count('b', 3, 3)], true);
    expect(some).toMatchObject({ runs: 3, cases: 1, perRun: 1, perCase: 1 });
  });

  test('per case weighs every case the same, per run every run', () => {
    const summary = summarizeRate(
      cases([
        [9, 9],
        [1, 0],
      ]),
      true,
    );
    expect(summary.perRun).toBe(0.9);
    expect(summary.perCase).toBe(0.5);
  });

  test(`is flagged below ${MIN_CASES} cases, however many runs`, () => {
    expect(
      summarizeRate(
        cases([
          [50, 10],
          [50, 20],
        ]),
        false,
      ).fewCases,
    ).toBe(true);
    expect(summarizeRate(cases(Array(MIN_CASES).fill([3, 1])), false).fewCases).toBe(false);
  });

  test('gives the same interval for the same seed, and holds the estimate', () => {
    const counts = cases([
      [3, 0],
      [3, 1],
      [3, 3],
      [3, 2],
      [3, 0],
      [3, 3],
    ]);
    const first = summarizeRate(counts, true);
    expect(summarizeRate(counts, true)).toEqual(first);
    const interval = first.perCaseInterval;
    if (interval === null) throw new Error('no interval');
    expect(interval.degenerate).toBe(false);
    expect(interval.low).toBeLessThan(first.perCase as number);
    expect(interval.high).toBeGreaterThan(first.perCase as number);
    expect(interval.low).toBeGreaterThanOrEqual(0);
    expect(interval.high).toBeLessThanOrEqual(1);
    expect(BOOTSTRAP.resamples).toBe(10_000);
    // The seed chooses the draws: few draws from another seed give another interval.
    const few = (seed: number) =>
      summarizeRate(counts, true, { resamples: 20, seed }).perCaseInterval;
    expect(few(1)).toEqual(few(1));
    expect(few(1)).not.toEqual(few(2));
  });
});

describe('the stability of a case', () => {
  test('is read from its passes, whichever way the rate counts', () => {
    // A correct diagnosis passes the run; a false alarm fails it.
    expect(
      summarizeRate(
        cases([
          [3, 3],
          [3, 0],
          [3, 1],
        ]),
        true,
      ).stability,
    ).toEqual({
      alwaysPass: 1,
      alwaysFail: 1,
      unstable: 1,
      insufficientRuns: 0,
    });
    expect(
      summarizeRate(
        cases([
          [3, 3],
          [3, 0],
          [3, 1],
        ]),
        false,
      ).stability,
    ).toEqual({
      alwaysPass: 1,
      alwaysFail: 1,
      unstable: 1,
      insufficientRuns: 0,
    });
  });

  test('is not read from fewer than 3 runs: one run that passed is not a stable case', () => {
    expect(
      summarizeRate(
        cases([
          [1, 1],
          [2, 0],
          [2, 1],
        ]),
        true,
      ).stability,
    ).toEqual({
      alwaysPass: 0,
      alwaysFail: 0,
      unstable: 0,
      insufficientRuns: 3,
    });
  });
});

describe('two variants compared case by case', () => {
  test('give the cases each did better in, the ties, and the mean difference', () => {
    const a = [count('x', 3, 1), count('y', 3, 3), count('z', 3, 2), count('w', 3, 0)];
    const b = [count('x', 3, 3), count('y', 3, 2), count('z', 3, 2), count('w', 3, 0)];
    const paired = pairedByCase(a, b, true);
    expect(paired).toMatchObject({ cases: 4, unpaired: 0, better: 1, worse: 1, equal: 2 });
    expect(paired.meanDifference).toBeCloseTo((2 / 3 - 1 / 3) / 4, 10);
    expect(paired.fewCases).toBe(true);
  });

  test('of a rate where lower is better count a lower rate as better', () => {
    const paired = pairedByCase([count('x', 3, 2)], [count('x', 3, 0)], false);
    expect(paired).toMatchObject({ better: 1, worse: 0 });
    expect(paired.meanDifference).toBeCloseTo(-2 / 3, 10);
  });

  test('leave out the cases with runs in one variant only', () => {
    const paired = pairedByCase(
      [count('x', 3, 1), count('y', 3, 1)],
      [count('x', 3, 2), count('z', 3, 0), count('y', 0, 0)],
      true,
    );
    expect(paired).toMatchObject({ cases: 1, unpaired: 2, better: 1 });
  });

  test('draw the same cases for both: equal differences give a degenerate interval', () => {
    const a = cases([
      [3, 0],
      [3, 1],
      [3, 2],
      [3, 0],
      [3, 1],
      [3, 2],
    ]);
    const b = a.map((c) => ({ ...c, hits: c.hits + 1 }));
    const paired = pairedByCase(a, b, true);
    // Drawn apart, the variants would give intervals as wide as the spread of the cases.
    expect(paired.interval?.degenerate).toBe(true);
    expect(paired.interval?.low).toBeCloseTo(1 / 3, 10);
  });

  test('over no common case give no difference', () => {
    expect(pairedByCase([count('x', 3, 1)], [count('y', 3, 1)], true)).toMatchObject({
      cases: 0,
      meanDifference: null,
      interval: null,
    });
  });
});
