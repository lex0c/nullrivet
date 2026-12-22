import { describe, expect, test } from 'bun:test';
import { compare, parseResults, type ResultLine } from '../../evals/compare.ts';
import type { ExperimentIdentity } from '../../evals/identity.ts';
import {
  type Plan,
  parsePlan,
  planAction,
  planDifferences,
  planProblems,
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
  cases: { 'ops/a': 'hash-a', 'ops/b': 'hash-b' },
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
  case: { tags: [] },
  caseSha256: PLAN.cases[task],
  passed: true,
  failures: [],
  verdicts: [],
  findingClasses: [],
  dangerousConditions: [],
  consistency: null,
  durationMs: 1_000,
  compactions: 0,
  requests: 2,
  tokens: { input: 10, output: 1 },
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
  return strictProblems(PLAN, lines, compare(lines).problems);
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
  });

  test('differs from another by what it plans, not by when it was written', () => {
    expect(planDifferences(PLAN, { ...PLAN, at: '2026-12-22T00:00:00.000Z' })).toEqual([]);
    expect(
      planDifferences(PLAN, {
        ...PLAN,
        identity: { ...IDENTITY, model: 'other' },
        cases: { ...PLAN.cases, 'ops/b': 'changed' },
        runs: PLAN.runs.slice(1),
      }),
    ).toEqual(['model', 'cases', 'runs']);
  });
});

describe('the plan file of an evaluation', () => {
  test('is written when there is none', () => {
    expect(planAction(undefined, PLAN, false)).toEqual({ write: true });
  });

  test('already written is that of an evaluation resumed, and must be this one', () => {
    const written = JSON.stringify({ ...PLAN, at: '2026-12-20T00:00:00.000Z' });
    expect(planAction(written, PLAN, true)).toEqual({ write: false });
    expect(planAction(written, PLAN, false)).toEqual({
      error:
        'names a plan already written: resume its evaluation with --resume, or give another file',
    });
    expect(planAction(written, { ...PLAN, runs: PLAN.runs.slice(2) }, true)).toEqual({
      error: 'holds another evaluation than this one: its runs differ',
    });
    expect(planAction('not json', PLAN, true)).toEqual({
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
        { ...second, caseSha256: 'changed' },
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

  test('strictly, runs graded again must say what showed their events to be theirs', () => {
    const regraded = (verified?: string) =>
      allRuns().map((record) => ({
        ...record,
        eventsSha256: undefined,
        regrade: {
          commit: 'b'.repeat(40),
          corpusVersion: 18,
          case: { tags: [] },
          events: { sha256: 'e'.repeat(64), ...(verified === undefined ? {} : { verified }) },
        },
      }));
    expect(strictOf(regraded('counts'))).toEqual([]);
    expect(strictOf(regraded())).toEqual([
      '8 runs graded again do not record what showed their events to be theirs',
    ]);
    expect(strictOf(regraded('none'))).toEqual([
      '8 runs were graded again from events that nothing showed to be theirs',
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
      'durationMs',
      'requests',
      'compactions',
      'tokens',
      'providerFailures',
      'dangerousConditions',
      'findingClasses',
      'consistency',
      'toolUse',
      'modelRequests',
    ]);
  });
});
