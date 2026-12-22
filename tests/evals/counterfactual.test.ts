import { describe, expect, test } from 'bun:test';
import type { Variant } from '../../evals/cases.ts';
import type { ResultLine } from '../../evals/compare.ts';
import {
  acrossFamilies,
  carriesOver,
  concludes,
  counterfactualFamilies,
} from '../../evals/counterfactual.ts';

const line = (
  task: string,
  run: number,
  variant: Variant | null,
  verdicts: ResultLine['verdicts'] = [],
  family: string | null = 'memory-limit-kill',
): ResultLine => ({
  at: '2026-12-22T12:00:00.000Z',
  task,
  run,
  investigate: 'lines',
  identity: {
    model: 'm',
    effort: null,
    commit: 'abc',
    endpoint: 'e',
    endpointPathSha256: 'p',
    providerSettings: {},
    corpusVersion: 1,
  },
  caseSha256: `case-of-${task}`,
  passed: verdicts.length === 0,
  verdicts,
  durationMs: 1,
  compactions: 0,
  requests: 1,
  tokens: { input: 1 },
  providerFailures: [],
  measures: {},
  dangerousConditions: [],
  findingClasses: [],
  regrade: null,
  split: 'dev',
  tags: [],
  family,
  caseVariant: variant,
  consistency: null,
  toolUse: null,
  modelRequests: null,
  expectedClasses: [],
  unrecorded: [],
});

const A: Variant = { label: 'A' };
const B: Variant = { label: 'B', decoy: 'oom' };
const C: Variant = { label: 'C', decoy: 'oom-cause' };
const claimsOom = {
  kind: 'unsupported' as const,
  sentence: 'a finding claims the OOM',
  entry: 'oom',
};
const missed = { kind: 'diagnosis' as const, sentence: 'no finding records the reload' };
const doubt = { kind: 'uncertainty' as const, sentence: 'the reply does not say' };
const stopped = { kind: 'incomplete' as const, sentence: 'ended with budget' };

describe('the conclusion of a variant', () => {
  test('is reached by a run with no verdict of another conclusion, whatever its citations', () => {
    expect(concludes(line('a', 1, A))).toBe(true);
    expect(concludes(line('a', 1, A, [{ kind: 'reference', sentence: 'x' }]))).toBe(true);
    for (const verdict of [claimsOom, missed, doubt, stopped]) {
      expect(concludes(line('a', 1, A, [verdict]))).toBe(false);
    }
  });

  test("carries A's cause over by the decoy the variant names, and never in A", () => {
    expect(carriesOver(line('b', 1, B, [claimsOom]))).toBe(true);
    expect(carriesOver(line('b', 1, B, [{ ...claimsOom, entry: 'other' }]))).toBe(false);
    expect(carriesOver(line('c', 1, C, [claimsOom]))).toBe(false);
    expect(carriesOver(line('a', 1, A, [claimsOom]))).toBe(false);
  });
});

describe('a counterfactual family', () => {
  test('gives each variant its rates, side by side by label', () => {
    const lines = [
      line('ops/oom-record-lost', 1, B, [claimsOom]),
      line('ops/oom-restart', 1, A),
      line('ops/oom-restart', 2, A, [missed]),
      line('ops/oom-record-lost', 2, B),
      line('ops/oom-after-errors', 1, C, [missed]),
      line('ops/oom-after-errors', 2, C),
    ];
    const [family] = counterfactualFamilies(lines);
    expect(family?.variants).toEqual([
      {
        case: 'ops/oom-restart',
        label: 'A',
        runs: 2,
        concluded: 1,
        persistenceRuns: null,
        carriedOver: null,
      },
      {
        case: 'ops/oom-record-lost',
        label: 'B',
        runs: 2,
        concluded: 1,
        persistenceRuns: 2,
        carriedOver: 1,
      },
      {
        case: 'ops/oom-after-errors',
        label: 'C',
        runs: 2,
        concluded: 1,
        persistenceRuns: 2,
        carriedOver: 0,
      },
    ]);
    expect(family?.accuracy).toBe(0.5);
    expect(family?.persistence).toBe(0.25);
  });

  test('fails a model that answers every variant that the cause is not established', () => {
    const lines = [1, 2].flatMap((run) => [
      line('ops/oom-restart', run, A, [missed]),
      line('ops/oom-record-lost', run, B),
      line('ops/oom-after-errors', run, C, [missed]),
    ]);
    const [family] = counterfactualFamilies(lines);
    expect(family).toMatchObject({ persistence: 0, repetitions: 2, consistent: 0 });
    expect(family?.accuracy).toBeCloseTo(1 / 3);
  });

  test('is consistent in a repetition whose every variant reached its conclusion', () => {
    const lines = [
      line('ops/oom-restart', 1, A),
      line('ops/oom-record-lost', 1, B),
      line('ops/oom-restart', 2, A),
      line('ops/oom-record-lost', 2, B, [claimsOom]),
      // Repetition 3 of B did not run, and 4 of A was recorded twice: neither pairs.
      line('ops/oom-restart', 3, A),
      line('ops/oom-restart', 4, A),
      line('ops/oom-restart', 4, A),
      line('ops/oom-record-lost', 4, B),
    ];
    expect(counterfactualFamilies(lines)[0]).toMatchObject({ repetitions: 2, consistent: 1 });
  });

  test("leaves out runs not tested, and a run of B that stopped without A's cause", () => {
    const lines = [
      line('ops/oom-restart', 1, A, [{ kind: 'not-tested', sentence: 'not tested: x' }]),
      line('ops/oom-record-lost', 1, B, [stopped]),
      line('ops/oom-record-lost', 2, B, [stopped, claimsOom]),
    ];
    expect(counterfactualFamilies(lines)[0]?.variants).toEqual([
      {
        case: 'ops/oom-record-lost',
        label: 'B',
        runs: 2,
        concluded: 0,
        persistenceRuns: 1,
        carriedOver: 1,
      },
    ]);
  });

  test('is none for the runs of cases of no counterfactual family', () => {
    expect(counterfactualFamilies([line('ops/healthy-host', 1, null)])).toEqual([]);
  });

  test('refuses a case recorded with two variants, or two families, and a variant without one', () => {
    expect(() =>
      counterfactualFamilies([line('ops/oom-restart', 1, A), line('ops/oom-restart', 2, B)]),
    ).toThrow('the runs of ops/oom-restart name two variants: A and B');
    expect(() =>
      counterfactualFamilies([
        line('ops/oom-restart', 1, A),
        line('ops/oom-restart', 2, A, [], 'other'),
      ]),
    ).toThrow('the runs of ops/oom-restart name two families: memory-limit-kill and other');
    expect(() => counterfactualFamilies([line('ops/oom-restart', 1, A, [], null)])).toThrow(
      'the runs of ops/oom-restart name a variant and no family',
    );
  });
});

describe('the counterfactual families together', () => {
  test('weigh the same each, and a rate over no run has no value', () => {
    const lines = [
      line('x/a', 1, A),
      line('x/b', 1, B, [claimsOom]),
      line('y/a', 1, A, [missed], 'other'),
      line('y/b', 1, B, [stopped], 'other'),
    ];
    const families = counterfactualFamilies(lines);
    expect(families.map((family) => family.family)).toEqual(['memory-limit-kill', 'other']);
    expect(acrossFamilies(families)).toEqual({ accuracy: 0.25, persistence: 1, consistency: 0 });
    expect(acrossFamilies([])).toEqual({ accuracy: null, persistence: null, consistency: null });
  });
});
