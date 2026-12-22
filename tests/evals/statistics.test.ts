import { describe, expect, test } from 'bun:test';
import {
  BOOTSTRAP,
  type CaseCount,
  MIN_FAMILIES,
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
      fewFamilies: true,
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

  test(`is flagged below ${MIN_FAMILIES} families, however many runs`, () => {
    expect(
      summarizeRate(
        cases([
          [50, 10],
          [50, 20],
        ]),
        false,
      ).fewFamilies,
    ).toBe(true);
    expect(summarizeRate(cases(Array(MIN_FAMILIES).fill([3, 1])), false).fewFamilies).toBe(false);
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

describe('a rate over the families of cases', () => {
  const inFamily = (family: string, name: string, runs: number, hits: number): CaseCount => ({
    ...count(name, runs, hits),
    family,
  });

  test('per family weighs every family the same: the variants of one incident count once', () => {
    const summary = summarizeRate(
      [
        inFamily('oom', 'oom-a', 3, 3),
        inFamily('oom', 'oom-b', 3, 3),
        inFamily('oom', 'oom-c', 3, 3),
        inFamily('oom', 'oom-d', 3, 3),
        inFamily('lock', 'lock', 3, 0),
      ],
      true,
    );
    expect(summary).toMatchObject({ runs: 15, hits: 12, cases: 5, families: 2 });
    expect(summary.perCase).toBe(0.8);
    expect(summary.perFamily).toBe(0.5);
    expect(summary.fewFamilies).toBe(true);
  });

  test('draws whole families: one family of cases that differ bounds nothing', () => {
    const summary = summarizeRate([inFamily('oom', 'a', 3, 3), inFamily('oom', 'b', 3, 0)], true);
    // Drawn case by case, the two cases would give resamples of 0, 0.5 and 1.
    expect(summary.perCaseInterval).toEqual({ low: 0.5, high: 0.5, degenerate: true });
    expect(summary.perFamilyInterval).toEqual({ low: 0.5, high: 0.5, degenerate: true });
    expect(summarizeRate([count('a', 3, 3), count('b', 3, 0)], true).perCaseInterval).toEqual({
      low: 0,
      high: 1,
      degenerate: false,
    });
  });

  // The rounds before families shared a case were reported with a bootstrap over the cases: drawn
  // by family, their intervals are the same numbers.
  test('of one case each gives the intervals of a bootstrap over the cases', () => {
    const spec: [number, number][] = [
      [3, 0],
      [3, 1],
      [3, 3],
      [3, 2],
      [5, 0],
      [3, 3],
      [4, 1],
    ];
    const counts = spec.map(([runs, hits], index) =>
      inFamily(`family-${index}`, `case-${index}`, runs, hits),
    );
    for (const summary of [summarizeRate(counts, true), summarizeRate(cases(spec), true)]) {
      expect(summary.perRunInterval).toEqual({
        low: 0.153846153846,
        high: 0.739130434783,
        degenerate: false,
      });
      expect(summary.perCaseInterval).toEqual({
        low: 0.178571428571,
        high: 0.761904761905,
        degenerate: false,
      });
      expect(summary.perFamilyInterval).toEqual(summary.perCaseInterval);
      expect(summary.perFamily).toBe(summary.perCase as number);
    }
    const better = counts.map((c, index) => ({
      ...c,
      hits: Math.min(c.runs, c.hits + (index % 2)),
    }));
    expect(pairedByCase(counts, better, true).interval).toEqual({
      low: 0,
      high: 0.190476190476,
      degenerate: false,
    });
  });

  test('does not take a case without a family for a family of its name', () => {
    expect(summarizeRate([count('x', 3, 3), inFamily('x', 'y', 3, 0)], true).families).toBe(2);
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
    expect(paired.fewFamilies).toBe(true);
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

  test('give the mean difference by family, each family weighing the same', () => {
    const family = (name: string, cases: string[], hits: number) =>
      cases.map((c) => ({ ...count(c, 3, hits), family: name }));
    const a = [...family('oom', ['a', 'b', 'c'], 0), ...family('lock', ['d'], 0)];
    const b = [...family('oom', ['a', 'b', 'c'], 3), ...family('lock', ['d'], 0)];
    const paired = pairedByCase(a, b, true);
    expect(paired).toMatchObject({ cases: 4, families: 2, better: 3, equal: 1 });
    expect(paired.meanDifference).toBe(0.75);
    expect(paired.meanFamilyDifference).toBe(0.5);
  });

  test('of a case of another family in each variant is an error', () => {
    expect(() =>
      pairedByCase(
        [{ ...count('x', 3, 1), family: 'oom' }],
        [{ ...count('x', 3, 2), family: 'lock' }],
        true,
      ),
    ).toThrow('x is of family oom in one variant and lock in the other');
  });

  test('over no common case give no difference', () => {
    expect(pairedByCase([count('x', 3, 1)], [count('y', 3, 1)], true)).toMatchObject({
      cases: 0,
      meanDifference: null,
      interval: null,
    });
  });
});
