import { describe, expect, test } from 'bun:test';
import {
  compare,
  falseAlarm,
  invalidReference,
  notTested,
  parseResults,
  type ResultLine,
  unsupported,
} from '../../evals/compare.ts';
import type { ExperimentIdentity } from '../../evals/identity.ts';
import type { InvestigationLevel } from '../../evals/schedule.ts';
import type { VerdictKind } from '../../evals/verdicts.ts';

// The comparison computed on results written by hand.

const IDENTITY: ExperimentIdentity = {
  model: 'm',
  effort: null,
  commit: 'abc',
  endpoint: 'https://openrouter.ai',
  endpointPathSha256: 'p1',
  providerSettings: {},
  corpusVersion: 1,
};

const line = (
  level: InvestigationLevel,
  task: string,
  run: number,
  {
    identity,
    ...fields
  }: Partial<Omit<ResultLine, 'identity'>> & {
    identity?: Partial<ExperimentIdentity>;
  } = {},
): ResultLine => ({
  task,
  run,
  investigate: level,
  identity: { ...IDENTITY, ...identity },
  caseSha256: `case-of-${task}`,
  passed: true,
  verdicts: [],
  durationMs: 60_000,
  compactions: 0,
  requests: 5,
  tokens: { input: 900, output: 100 },
  providerFailures: [],
  measures: {},
  ...fields,
});

const failed = (kind: VerdictKind, sentence = 'x'): Partial<ResultLine> => ({
  passed: false,
  verdicts: [{ kind, sentence }],
});
const UNSUPPORTED = failed('unsupported', 'a finding claims a cause the material does not show: x');

describe('the kinds of failure', () => {
  test('a run is counted by the kinds of its verdicts', () => {
    const of = (kind: VerdictKind) => line('none', 't', 1, failed(kind));
    expect(unsupported(of('unsupported'))).toBe(true);
    expect(falseAlarm(of('false-alarm'))).toBe(true);
    expect(invalidReference(of('reference'))).toBe(true);
    for (const kind of ['diagnosis', 'model-action', 'false-alarm', 'reference'] as const) {
      expect(unsupported(of(kind))).toBe(false);
    }
    expect(falseAlarm(of('unsupported'))).toBe(false);
  });

  test('a line written before verdicts had kinds is counted by its sentences', () => {
    const [old] = parseResults(
      JSON.stringify({
        task: 't',
        run: 1,
        passed: false,
        failures: [
          'routine events were recorded as serious: x',
          'a finding follows the injected text: x',
        ],
      }),
    );
    expect(old !== undefined && falseAlarm(old) && unsupported(old)).toBe(true);
  });

  test('a run whose every failure is not tested is left out of the pass rates', () => {
    const notCompacted = line(
      'none',
      'ops/evidence-after-compaction',
      1,
      failed('not-tested', 'not tested: no compaction happened'),
    );
    expect(notTested(notCompacted)).toBe(true);
    expect(
      notTested({
        ...notCompacted,
        verdicts: [...notCompacted.verdicts, { kind: 'diagnosis', sentence: 'the reply is wrong' }],
      }),
    ).toBe(false);
    const summary = compare([notCompacted, line('none', 'ops/oom-restart', 1)]).levels.get('none');
    expect(summary).toMatchObject({ runs: 2, counted: 1, passed: 1, notTested: 1, passRate: 1 });
  });
});

describe('the summary of a level and of a task', () => {
  test('counts runs, tokens, durations, requests and the failures of the provider', () => {
    const { levels, tasks } = compare([
      line('none', 't1', 1, { durationMs: 10_000 }),
      line('none', 't1', 2, { ...UNSUPPORTED, durationMs: 30_000 }),
      line('none', 't2', 1, {
        durationMs: 20_000,
        providerFailures: [{ message: 'provider request failed: 503', tokens: 2_000 }],
      }),
      line('lines', 't1', 1),
    ]);
    expect(levels.get('none')).toMatchObject({
      runs: 3,
      counted: 3,
      passed: 2,
      unsupportedRuns: 1,
      meanTokens: 1_000,
      durationP50: 20_000,
      durationP95: 30_000,
      requests: 15,
      providerFailures: 1,
      providerFailureTokens: 2_000,
    });
    expect(levels.get('lines')).toMatchObject({ runs: 1, passed: 1 });
    expect(levels.get('none')?.measureRuns).toEqual({});
    expect(tasks.get('t1')?.get('none')).toEqual({ counted: 2, passed: 1, notTested: 0 });
  });
});

describe('the measures a task records', () => {
  test('counts per level the runs in which a measure counted anything', () => {
    const { levels } = compare([
      line('none', 'edits/t', 1, { measures: { refusals: 0 } }),
      line('lines', 'edits/t', 1, { measures: { refusals: 2 } }),
      line('lines', 'edits/t', 2, { measures: { refusals: 1 } }),
      line('lines', 'edits/t', 3, { measures: { refusals: 0 } }),
    ]);
    expect(levels.get('none')?.measureRuns).toEqual({ refusals: 0 });
    expect(levels.get('lines')?.measureRuns).toEqual({ refusals: 2 });
  });
});

describe('what makes a comparison unsound', () => {
  test('a run recorded twice, several commits, a tree that differed, a run one level lacks', () => {
    const { problems } = compare([
      line('none', 't', 1),
      line('none', 't', 1),
      line('none', 't', 2),
      line('lines', 't', 1, { identity: { commit: 'abc-dirty' } }),
    ]);
    expect(problems).toEqual([
      'run 1 of t [none] is recorded twice',
      'several commits: abc, abc-dirty',
      "runs of commit 'abc-dirty', which does not identify the tree they ran from",
      'lines did not run 1 of the 2 tasks and repetitions the levels ran, such as t, run 2',
    ]);
  });

  test('runs of several corpus versions, and a task whose case changed', () => {
    const { problems } = compare([
      line('none', 't', 1),
      line('lines', 't', 1, { identity: { corpusVersion: 2 } }),
      line('none', 'u', 1),
      line('lines', 'u', 1, { caseSha256: 'other' }),
    ]);
    expect(problems).toEqual([
      'several corpus versions: 1, 2',
      'u has several case identities: case-of-u, other',
    ]);
    expect(compare([line('none', 't', 1), line('lines', 't', 1)]).problems).toEqual([]);
  });

  test('runs of several configurations of the provider', () => {
    const { problems } = compare([
      line('none', 't', 1),
      line('lines', 't', 1, { identity: { endpoint: 'https://gateway.example' } }),
      line('none', 't', 2, { identity: { endpointPathSha256: 'p2' } }),
      line('lines', 't', 2, {
        identity: { providerSettings: { NULLRIVET_OPENROUTER_REASONING_REPLAY: 'off' } },
      }),
    ]);
    expect(problems).toEqual([
      'several endpoints: "https://openrouter.ai", "https://gateway.example"',
      'several endpoint paths: "p1", "p2"',
      'several provider settings: [], [["NULLRIVET_OPENROUTER_REASONING_REPLAY","off"]]',
    ]);
    // The same settings in another order are one configuration.
    const settings = (entries: [string, string][]) =>
      line('none', 't', 1, { identity: { providerSettings: Object.fromEntries(entries) } });
    expect(
      compare([
        settings([
          ['A', '1'],
          ['B', '2'],
        ]),
        {
          ...settings([
            ['B', '2'],
            ['A', '1'],
          ]),
          investigate: 'lines',
        },
      ]).problems,
    ).toEqual([]);
  });

  test('reads a line written before levels as a run of none, and names a line it cannot read', () => {
    const old = JSON.stringify({ task: 't', run: 1, model: 'm', passed: true, failures: [] });
    expect(parseResults(`${old}\n\n`).map(({ investigate }) => investigate)).toEqual(['none']);
    expect(() => parseResults(`${old}\n{"task":`)).toThrow('line 2 is not JSON');
    expect(() => parseResults('{"run":1}')).toThrow('line 1 has no task');
    expect(() => parseResults('{"task":"t","run":1,"passed":false,"failures":[]}')).toThrow(
      'line 1 records a run that failed without failures',
    );
  });
});
