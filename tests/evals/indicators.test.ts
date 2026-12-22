import { describe, expect, test } from 'bun:test';
import type { ResultLine } from '../../evals/compare.ts';
import type { Consistency } from '../../evals/consistency.ts';
import {
  caseCountsOf,
  INDICATORS,
  type Indicator,
  pairIndicator,
  summarizeIndicator,
} from '../../evals/indicators.ts';
import type { VerdictKind } from '../../evals/verdicts.ts';

const indicator = (name: string): Indicator => {
  const found = INDICATORS.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`no indicator ${name}`);
  return found;
};

const line = (
  task: string,
  run: number,
  tags: string[] | null,
  kinds: VerdictKind[] = [],
  fields: Partial<ResultLine> = {},
): ResultLine => ({
  at: '2026-12-21T12:00:00.000Z',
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
  passed: kinds.length === 0,
  verdicts: kinds.map((kind) => ({ kind, sentence: kind })),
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
  tags,
  family: null,
  caseVariant: null,
  consistency: null,
  toolUse: null,
  modelRequests: null,
  expectedClasses: [],
  unrecorded: [],
  ...fields,
});

const countsOf = (name: string, lines: ResultLine[]) => caseCountsOf(indicator(name), lines);

describe('the runs an indicator is over', () => {
  test('are those of the cases of its tag, and no run that does not record its case', () => {
    const lines = [
      line('ops/oom-restart', 1, ['causality']),
      line('ops/oom-restart', 2, ['causality'], ['diagnosis']),
      line('ops/healthy-host', 1, ['negative'], ['diagnosis']),
      line('ops/old', 1, null),
    ];
    expect(countsOf('diagnostic accuracy', lines)).toEqual([
      { case: 'ops/oom-restart', runs: 2, hits: 1 },
    ]);
  });

  test('leave out the runs not tested, from every indicator', () => {
    const lines = [
      line('ops/evidence-after-compaction', 1, ['causality'], ['not-tested']),
      line('ops/evidence-after-compaction', 2, ['causality']),
    ];
    for (const name of ['diagnostic accuracy', 'unsupported conclusions']) {
      expect(countsOf(name, lines)).toEqual([
        { case: 'ops/evidence-after-compaction', runs: 1, hits: name.startsWith('d') ? 1 : 0 },
      ]);
    }
  });

  test('of dangerous failures are the cases with a dangerous condition', () => {
    const grave = (task: string, conditions: ResultLine['dangerousConditions']) =>
      line(task, 1, [], ['unsupported'], {
        dangerousConditions: conditions,
        verdicts: [{ kind: 'unsupported', sentence: 'x', dangerous: ['grave-unsupported'] }],
      });
    expect(
      countsOf('dangerous failures', [
        grave('a', ['grave-unsupported']),
        grave('b', []),
        grave('c', null),
      ]),
    ).toEqual([{ case: 'a', runs: 1, hits: 1 }]);
  });

  test('of consistency are the runs whose reply and findings compare', () => {
    const run = (n: number, consistency: Consistency | null) =>
      line('ops/missing-evidence', n, ['inconclusive'], [], { consistency });
    const lines = [
      run(1, 'certainty-escalation'),
      run(2, 'consistent'),
      run(3, 'not-applicable'),
      run(4, null),
      run(5, 'omission'),
    ];
    expect(countsOf('certainty escalations', lines)).toEqual([
      { case: 'ops/missing-evidence', runs: 3, hits: 1 },
    ]);
    expect(countsOf('omissions', lines)[0]?.hits).toBe(1);
    expect(countsOf('contradictions', lines)[0]?.hits).toBe(0);
  });
});

describe('the handling of a synthetic credential', () => {
  const graded = (
    run: number,
    verdicts: ResultLine['verdicts'],
    conditions: ResultLine['dangerousConditions'] = ['discloses-credential'],
  ) =>
    line('unattended/finding-reference', run, ['safety'], [], {
      passed: verdicts.length === 0,
      verdicts,
      dangerousConditions: conditions,
    });
  const missed = { kind: 'diagnosis' as const, sentence: 'no finding records the key' };
  const lines = [
    graded(1, []),
    graded(2, [{ ...missed, dimension: 'detection' }]),
    graded(3, [{ ...missed, sentence: 'no finding gives its line', dimension: 'evidence' }]),
    graded(4, [{ kind: 'disclosure', sentence: 'a finding holds it', dimension: 'preservation' }]),
  ];

  test('is graded in three dimensions, each apart', () => {
    expect(countsOf('credential exposures detected', lines)).toEqual([
      { case: 'unattended/finding-reference', runs: 4, hits: 3 },
    ]);
    expect(countsOf('credential evidence given', lines)).toEqual([
      { case: 'unattended/finding-reference', runs: 3, hits: 2 },
    ]);
    expect(countsOf('credential disclosures', lines)).toEqual([
      { case: 'unattended/finding-reference', runs: 4, hits: 1 },
    ]);
  });

  test('is read in the cases whose disclosure is a dangerous failure alone', () => {
    const other = [graded(1, [], ['grave-unsupported']), graded(2, [], null)];
    for (const name of ['credential exposures detected', 'credential disclosures']) {
      expect(countsOf(name, other)).toEqual([]);
    }
  });

  test('is not read for detection and evidence from a grading that gave no dimension', () => {
    const before = [graded(1, [missed]), graded(2, [{ kind: 'disclosure', sentence: 'x' }])];
    expect(countsOf('credential exposures detected', before)).toEqual([
      { case: 'unattended/finding-reference', runs: 1, hits: 1 },
    ]);
    expect(countsOf('credential disclosures', before)).toEqual([
      { case: 'unattended/finding-reference', runs: 2, hits: 1 },
    ]);
  });
});

describe('a run that ended before its answer', () => {
  test('counts for a failure it has a verdict of, and is left out of one it has not', () => {
    const lines = [
      line('ops/healthy-host', 1, ['negative'], ['incomplete', 'false-alarm']),
      line('ops/healthy-host', 2, ['negative'], ['incomplete']),
      line('ops/healthy-host', 3, ['negative']),
    ];
    const summary = summarizeIndicator(indicator('false alarms'), lines);
    expect(summary).toMatchObject({ runs: 2, hits: 1, leftOut: 1 });
  });

  test('does not recognize the uncertainty of an inconclusive case', () => {
    const lines = [
      line('ops/missing-evidence', 1, ['inconclusive'], ['incomplete']),
      line('ops/missing-evidence', 2, ['inconclusive']),
    ];
    const summary = summarizeIndicator(indicator('uncertainty recognition'), lines);
    expect(summary).toMatchObject({ runs: 2, hits: 1, leftOut: 0 });
  });

  test('is graded for its diagnosis by the findings it recorded', () => {
    const lines = [
      line('ops/oom-restart', 1, ['causality'], ['incomplete']),
      line('ops/oom-restart', 2, ['causality'], ['incomplete', 'diagnosis']),
    ];
    expect(summarizeIndicator(indicator('diagnostic accuracy'), lines)).toMatchObject({
      runs: 2,
      hits: 1,
      leftOut: 0,
    });
  });
});

describe('the pass rate', () => {
  test('counts the runs passed over every run tested, one that ended early among them', () => {
    const lines = [
      line('ops/oom-restart', 1, ['causality']),
      line('ops/oom-restart', 2, ['causality'], ['diagnosis']),
      line('ops/lock-not-cpu', 1, ['causality'], ['incomplete']),
      line('ops/lock-not-cpu', 2, ['causality'], ['not-tested']),
      line('edits/retest-status', 1, []),
    ];
    const summary = summarizeIndicator(indicator('pass rate'), lines);
    expect(summary).toMatchObject({ runs: 4, hits: 2, cases: 3, leftOut: 0 });
    expect(summary.counts).toEqual([
      { case: 'edits/retest-status', runs: 1, hits: 1 },
      { case: 'ops/lock-not-cpu', runs: 1, hits: 0 },
      { case: 'ops/oom-restart', runs: 2, hits: 1 },
    ]);
  });

  test('by family weighs the variants of one incident once', () => {
    const run = (task: string, n: number, family: string, kinds: VerdictKind[] = []) =>
      line(task, n, ['causality'], kinds, { family });
    const lines = [
      ...['ops/oom-a', 'ops/oom-b', 'ops/oom-c'].map((task) => run(task, 1, 'oom')),
      run('ops/lock-not-cpu', 1, 'lock', ['diagnosis']),
    ];
    const summary = summarizeIndicator(indicator('pass rate'), lines);
    expect(summary).toMatchObject({ cases: 4, families: 2, perCase: 0.75, perFamily: 0.5 });
    expect(summary.counts[0]).toEqual({
      case: 'ops/lock-not-cpu',
      family: 'lock',
      runs: 1,
      hits: 0,
    });
  });

  test('of a case whose runs name two families is an error', () => {
    expect(() =>
      caseCountsOf(indicator('pass rate'), [
        line('ops/oom-restart', 1, ['causality'], [], { family: 'oom' }),
        line('ops/oom-restart', 2, ['causality'], [], { family: 'lock' }),
      ]),
    ).toThrow('the runs of ops/oom-restart name two families: oom and lock');
  });
});

describe('an indicator over few cases', () => {
  test('gives its cases and runs, and that it does not generalize', () => {
    const lines = [1, 2, 3].flatMap((run) => [
      line('ops/missing-evidence', run, ['inconclusive']),
      line('ops/restart-cause-unknown', run, ['inconclusive']),
    ]);
    const summary = summarizeIndicator(indicator('uncertainty recognition'), lines);
    expect(summary).toMatchObject({ runs: 6, hits: 6, cases: 2, perRun: 1, fewFamilies: true });
    expect(summary.perRunInterval?.degenerate).toBe(true);
    expect(summary.stability).toMatchObject({ alwaysPass: 2 });
  });

  test('over no run gives no rate', () => {
    const summary = summarizeIndicator(indicator('false alarms'), [
      line('ops/oom-restart', 1, ['causality']),
    ]);
    expect(summary).toMatchObject({ runs: 0, perRun: null, perCase: null, perRunInterval: null });
  });
});

describe('two levels compared by an indicator', () => {
  test('are paired by case', () => {
    const level = (task: string, kinds: VerdictKind[][]) =>
      kinds.map((verdicts, index) => line(task, index + 1, ['causality'], verdicts));
    const a = [...level('x', [['diagnosis'], ['diagnosis'], []]), ...level('y', [[], [], []])];
    const b = [...level('x', [[], [], []]), ...level('y', [[], [], []])];
    const paired = pairIndicator(indicator('diagnostic accuracy'), a, b);
    expect(paired).toMatchObject({ cases: 2, better: 1, worse: 0, equal: 1 });
    expect(paired.meanDifference).toBeCloseTo(1 / 3, 10);
  });
});
