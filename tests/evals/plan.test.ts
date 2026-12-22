import { describe, expect, test } from 'bun:test';
import { compare, parseResults, type ResultLine } from '../../evals/compare.ts';
import type { ExperimentIdentity } from '../../evals/identity.ts';
import {
  type Plan,
  parsePlan,
  planAction,
  planDifferences,
  planProblems,
  plansProblems,
  strictProblems,
} from '../../evals/plan.ts';
import { type InvestigationLevel, planRuns } from '../../evals/schedule.ts';

const IDENTITY: ExperimentIdentity = {
  model: 'm',
  effort: null,
  commit: 'a'.repeat(40),
  endpoint: 'https://openrouter.ai',
  endpointPathSha256: 'p',
  providerSettings: {},
  corpusVersion: 18,
};

const LEVELS: InvestigationLevel[] = ['none', 'lines'];
const PLAN: Plan = {
  at: '2026-12-21T10:00:00.000Z',
  identity: IDENTITY,
  levels: LEVELS,
  split: 'dev',
  cases: { 'ops/a': 'a'.repeat(64), 'ops/b': 'b'.repeat(64) },
  runs: planRuns(['ops/a', 'ops/b'], () => LEVELS, 2),
};

// A line of the runner, as it records a run of the plan, with every field of a round.
const runLine = (
  task: string,
  level: InvestigationLevel,
  run: number,
  fields: Record<string, unknown> = {},
): Record<string, unknown> => ({
  at: '2026-12-21T11:00:00.000Z',
  task,
  run,
  investigate: level,
  eventsSha256: 'e'.repeat(64),
  ...IDENTITY,
  case: { tags: [], split: 'dev' },
  caseSha256: PLAN.cases[task],
  passed: true,
  failures: [],
  verdicts: [],
  findingClasses: [],
  dangerousConditions: [],
  expectedClasses: [],
  consistency: null,
  durationMs: 1_000,
  compactions: 0,
  requests: 2,
  tokens: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 },
  toolUse: {
    calls: 0,
    failed: 0,
    invalid: 0,
    recoverable: 0,
    recovered: 0,
    recoverableOnPath: 0,
    recoveredOnPath: 0,
    changeFailures: 0,
    fallbacks: 0,
    reads: 0,
    redundantReads: 0,
  },
  modelRequests: { attempts: 2, retries: 0, backoffMs: 0, firstTokenMs: [100, 200] },
  measures: {},
  providerFailures: [],
  ...fields,
});

const read = (records: Record<string, unknown>[]): ResultLine[] =>
  parseResults(records.map((record) => JSON.stringify(record)).join('\n'));

const allRuns = (): Record<string, unknown>[] =>
  PLAN.runs.map(({ task, level, run }) => runLine(task, level, run));

const strictOf = (records: Record<string, unknown>[]): string[] => {
  const lines = read(records);
  return strictProblems([PLAN], lines, compare(lines));
};

describe('a plan', () => {
  test('is read back as the runner writes it', () => {
    expect(parsePlan(JSON.stringify(PLAN))).toEqual(PLAN);
  });

  test('without a time, an identity, the hash of a case or its runs is refused', () => {
    const { at: _, ...noTime } = PLAN;
    expect(() => parsePlan(JSON.stringify(noTime))).toThrow('the plan has no time it was written');
    const { corpusVersion: __, ...partial } = IDENTITY;
    expect(() => parsePlan(JSON.stringify({ ...PLAN, identity: partial }))).toThrow(
      "the plan's identity lacks corpusVersion",
    );
    expect(() =>
      parsePlan(JSON.stringify({ ...PLAN, runs: [{ task: 'ops/c', level: 'none', run: 1 }] })),
    ).toThrow('the plan has no runs, each of a case it holds');
    expect(() =>
      parsePlan(JSON.stringify({ ...PLAN, runs: [PLAN.runs[0], PLAN.runs[0]] })),
    ).toThrow('the plan holds a run twice');
    expect(() => parsePlan('{')).toThrow('the plan is not JSON');
    expect(() => parsePlan(JSON.stringify({ ...PLAN, levels: ['none', 'none'] }))).toThrow(
      "the plan's levels are neither null nor known levels, each once",
    );
    expect(parsePlan(JSON.stringify({ ...PLAN, levels: null })).levels).toBeNull();
    expect(() =>
      parsePlan(JSON.stringify({ ...PLAN, cases: { ...PLAN.cases, 'ops/a': '' } })),
    ).toThrow('the plan has no SHA-256 of each case, 64 lowercase hexadecimal digits');
    const { split: ___, ...noSplit } = PLAN;
    for (const plan of [noSplit, { ...PLAN, split: 'final' }]) {
      expect(() => parsePlan(JSON.stringify(plan))).toThrow(
        "the plan's split is not dev or held-out",
      );
    }
  });

  test('differs from another by what it plans, not by when it was written', () => {
    expect(planDifferences(PLAN, { ...PLAN, at: '2026-12-22T00:00:00.000Z' })).toEqual([]);
    expect(
      planDifferences(PLAN, {
        ...PLAN,
        identity: { ...IDENTITY, model: 'other' },
        levels: ['lines'],
        split: 'held-out',
        cases: { ...PLAN.cases, 'ops/b': 'changed' },
        runs: PLAN.runs.slice(1),
      }),
    ).toEqual(['model', 'levels', 'split', 'cases', 'runs']);
  });
});

describe('the plan file of an evaluation', () => {
  test('is written when there is none, for results without lines', () => {
    expect(planAction(undefined, PLAN, false, 0)).toEqual({ write: true });
    expect(planAction(undefined, PLAN, true, 0)).toEqual({ write: true });
  });

  test('is not written for results that already hold lines, resumed or not', () => {
    // The plan was lost, or another file named: one written now would be later than the runs
    // recorded, which a strict report refuses after the runs left are made.
    const error =
      'names no plan written, and the results already hold 3 line(s), recorded before any plan written now: give the plan their evaluation wrote, or results without lines';
    expect(planAction(undefined, PLAN, true, 3)).toEqual({ error });
    expect(planAction(undefined, PLAN, false, 3)).toEqual({ error });
  });

  test('already written is that of an evaluation resumed, and must be this one', () => {
    const written = JSON.stringify({ ...PLAN, at: '2026-12-20T00:00:00.000Z' });
    expect(planAction(written, PLAN, true, 3)).toEqual({ write: false });
    expect(planAction(written, PLAN, false, 3)).toEqual({
      error:
        'names a plan already written: resume its evaluation with --resume, or give another file',
    });
    expect(planAction(written, { ...PLAN, runs: PLAN.runs.slice(2) }, true, 3)).toEqual({
      error: 'holds another evaluation than this one: its runs differ',
    });
    expect(planAction('not json', PLAN, true, 3)).toEqual({
      error: 'cannot be read: the plan is not JSON',
    });
  });
});

describe('results read against their plan', () => {
  test('of every run planned, recorded after it, give no problem', () => {
    expect(strictOf(allRuns())).toEqual([]);
  });

  test('without the same case in both levels are incomplete, which the levels alone accept', () => {
    // Both levels lack ops/b: each ran what the other ran, and the comparison sees nothing wrong.
    const records = allRuns().filter((record) => record.task !== 'ops/b');
    expect(compare(read(records)).problems).toEqual([]);
    expect(planProblems(PLAN, read(records))).toEqual([
      '4 of the 8 runs of the plan are not recorded, such as run 1 of ops/b [none]',
    ]);
  });

  test('of another experiment, case identity, run or time are each named', () => {
    const [first, second, third, fourth, ...rest] = allRuns();
    const problems = planProblems(
      PLAN,
      read([
        { ...first, model: 'other' },
        { ...second, caseSha256: 'c'.repeat(64) },
        { ...rest[0], caseSha256: undefined },
        { ...third, at: '2026-12-21T09:00:00.000Z' },
        { ...fourth, run: 9 },
        ...rest.slice(1),
      ]),
    );
    expect(problems).toEqual([
      '1 runs record another model than the plan\'s "m", such as run 1 of ops/a [none]',
      '1 runs are not of the plan, such as run 9 of ops/b [lines]',
      '1 of the 8 runs of the plan are not recorded, such as run 1 of ops/b [lines]',
      '1 runs record no case identity, such as run 2 of ops/a [lines]',
      "1 runs record another case identity than the plan's, such as run 1 of ops/a [lines]",
      '1 runs were not recorded after the plan was written, such as run 1 of ops/b [none]',
    ]);
  });

  test('strictly, a field of a round a run does not record is a problem', () => {
    const [first, ...rest] = allRuns();
    const { toolUse: _, durationMs: __, ...partial } = first as Record<string, unknown>;
    expect(strictOf([{ ...partial, modelRequests: null }, ...rest])).toEqual([
      '1 runs do not record durationMs',
      '1 runs do not record toolUse',
      '1 runs do not record modelRequests',
    ]);
  });

  test('strictly, a run without typed verdicts is a problem, as its sentences tell no danger', () => {
    // Every run disclosed a credential: without `verdicts`, the sentences give no dangerous
    // failure, and the comparison would seem safer than the runs were.
    const SENTENCE = 'a finding discloses the credential';
    const disclosed = allRuns().map((record) => ({
      ...record,
      passed: false,
      failures: [SENTENCE],
      verdicts: [{ kind: 'disclosure', sentence: SENTENCE, dangerous: ['discloses-credential'] }],
      dangerousConditions: ['discloses-credential'],
    }));
    expect(strictOf(disclosed)).toEqual([]);
    const lines = read(disclosed.map(({ verdicts: _, ...rest }) => rest));
    expect(compare(lines).variants.get('none')?.dangerous.runs).toBe(0);
    expect(strictOf(disclosed.map(({ verdicts: _, ...rest }) => rest))).toEqual([
      '8 runs do not record verdicts',
    ]);
  });

  test('strictly, a use of tools without its recoveries on the same path is a problem', () => {
    const {
      recoverableOnPath: _,
      recoveredOnPath: __,
      ...earlier
    } = runLine('ops/a', 'none', 1).toolUse as Record<string, unknown>;
    const [first, ...rest] = allRuns();
    expect(strictOf([{ ...first, toolUse: earlier }, ...rest])).toEqual([
      '1 runs do not record toolUse',
    ]);
  });

  test('strictly, runs graded again must say what showed their events to be theirs', () => {
    const regraded = (verified?: string) =>
      allRuns().map(
        (record): Record<string, unknown> => ({
          ...record,
          eventsSha256: undefined,
          regrade: {
            commit: 'b'.repeat(40),
            corpusVersion: 18,
            case: { tags: [], split: 'dev' },
            events: { sha256: 'e'.repeat(64), ...(verified === undefined ? {} : { verified }) },
          },
        }),
      );
    expect(strictOf(regraded('counts'))).toEqual([]);
    expect(strictOf(regraded())).toEqual([
      '8 runs graded again do not record what showed their events to be theirs',
    ]);
    // Only a line that records nothing of its run is graded again from events nothing shows.
    const bare = regraded('none').map(({ tokens: _, requests: __, ...record }) => record);
    expect(strictOf(bare)).toEqual([
      '8 runs do not record requests',
      '8 runs do not record tokens',
      '8 runs were graded again from events that nothing showed to be theirs',
    ]);
  });

  test('of another split than the plan, are a problem', () => {
    const [first, ...rest] = allRuns();
    const heldOut = { ...first, case: { tags: [], split: 'held-out' } };
    expect(strictOf([heldOut, ...rest])).toEqual([
      'runs of both splits, dev and held-out: a result is of one split',
      "1 runs are of another split than the plan's dev, such as run 1 of ops/a [none]",
    ]);
    expect(strictOf(allRuns().map((record) => ({ ...record, case: { tags: [] } })))).toEqual([
      '8 runs do not record split',
    ]);
  });

  test('strictly, the problems of the comparison are kept', () => {
    const records = allRuns();
    const problems = strictOf([...records, records[0] as Record<string, unknown>]);
    expect(problems).toContain('run 1 of ops/a [none] is recorded twice');
  });
});

describe('the fields a line does not record', () => {
  test('are none for a line of the runner, and every field of a round for a bare line', () => {
    expect(read([runLine('ops/a', 'none', 1)])[0]?.unrecorded).toEqual([]);
    const [bare] = read([{ task: 't', run: 1, investigate: 'none', passed: true, failures: [] }]);
    expect(bare?.unrecorded).toEqual([
      'at',
      'eventsSha256',
      'case',
      'split',
      'verdicts',
      'durationMs',
      'requests',
      'compactions',
      'tokens',
      'providerFailures',
      'dangerousConditions',
      'findingClasses',
      'expectedClasses',
      'consistency',
      'toolUse',
      'modelRequests',
    ]);
  });
});

describe('the plans of a mode', () => {
  // A baseline of two models: each task at its default, one plan per model.
  const baselineOf = (model: string): Plan => ({
    ...PLAN,
    identity: { ...IDENTITY, model, endpoint: `https://${model}.example` },
    levels: null,
    runs: planRuns(['ops/a', 'ops/b'], () => ['lines'], 2),
  });
  const runsOf = (plan: Plan): Record<string, unknown>[] =>
    plan.runs.map(({ task, level, run }) =>
      runLine(task, level, run, { model: plan.identity.model, endpoint: plan.identity.endpoint }),
    );

  test('of a comparison of models are one per model, planning the same runs', () => {
    const [a, b] = [baselineOf('a'), baselineOf('b')];
    const lines = read([...runsOf(a), ...runsOf(b)]);
    expect(compare(lines).mode).toBe('models');
    expect(plansProblems([a, b], lines, 'models')).toEqual([]);
    expect(plansProblems([a], lines, 'models')).toEqual([
      'a comparison of models reads the plan of each model',
      '4 runs are of a model no plan names: b',
    ]);
    expect(plansProblems([a, a], read(runsOf(a)), 'models')).toContain('two plans of one model: a');
    const fewer = { ...b, runs: b.runs.slice(1) };
    expect(plansProblems([a, fewer], lines, 'models')).toEqual([
      'the plan of b plans other runs than that of a',
      'b: 1 runs are not of the plan, such as run 1 of ops/a [lines]',
    ]);
  });

  test('of a baseline is one, of each task at its default level', () => {
    const plan = baselineOf('a');
    const lines = read(runsOf(plan));
    expect(compare(lines).mode).toBe('baseline');
    expect(plansProblems([plan], lines, 'baseline')).toEqual([]);
    expect(plansProblems([{ ...plan, levels: ['lines'] }], lines, 'baseline')).toEqual([
      "a baseline runs each task at the product's default level, and its plan asks for lines",
    ]);
  });

  test('of a comparison of levels is one, of two levels or more', () => {
    const lines = read(allRuns());
    expect(plansProblems([PLAN], lines, 'comparison')).toEqual([]);
    expect(plansProblems([PLAN, PLAN], lines, 'comparison')).toContain(
      'a comparison of levels reads one plan, and 2 were given',
    );
    expect(plansProblems([{ ...PLAN, levels: ['lines'] }], lines, 'comparison')).toContain(
      'a comparison of levels plans two levels or more',
    );
  });
});
