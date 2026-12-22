import { describe, expect, test } from 'bun:test';
import {
  defaultLevel,
  endingOf,
  levelArgs,
  pauseAfter,
  planRuns,
  recordedRuns,
  selectTasks,
} from '../../evals/schedule.ts';
import type { EvalRun, EvalTask } from '../../evals/tasks.ts';

describe('the order of the runs', () => {
  test('runs each task in every level back to back, the levels turning each repetition', () => {
    const order = planRuns(['t1', 't2'], () => ['none', 'lines'], 3).map(
      ({ run, task, level }) => `${run} ${task} ${level}`,
    );
    expect(order).toEqual([
      '1 t1 none',
      '1 t1 lines',
      '1 t2 none',
      '1 t2 lines',
      '2 t1 lines',
      '2 t1 none',
      '2 t2 lines',
      '2 t2 none',
      '3 t1 none',
      '3 t1 lines',
      '3 t2 none',
      '3 t2 lines',
    ]);
  });

  test('runs one level as before, task after task', () => {
    expect(
      planRuns(['t1', 't2'], () => ['none'], 2).map(({ run, task }) => `${run} ${task}`),
    ).toEqual(['1 t1', '1 t2', '2 t1', '2 t2']);
  });

  test('runs each task at its own levels', () => {
    const levelsOf = (task: string) => [defaultLevel(task.startsWith('unattended'))];
    expect(
      planRuns(['unattended/a', 'code/b'], levelsOf, 2).map(
        ({ run, task, level }) => `${run} ${task} ${level}`,
      ),
    ).toEqual(['1 unattended/a lines', '1 code/b none', '2 unattended/a lines', '2 code/b none']);
  });

  test('gives an unattended task its level explicitly, and any other task none', () => {
    expect(levelArgs('none', true)).toEqual(['--investigate', 'none']);
    expect(levelArgs('lines', true)).toEqual(['--investigate', 'lines']);
    expect(levelArgs('none', false)).toEqual([]);
  });
});

describe('resuming from a results file', () => {
  const identity = {
    model: 'm',
    effort: null,
    commit: 'c1',
    endpoint: 'https://openrouter.ai',
    endpointPathSha256: 'p1',
    providerSettings: { A: '1', B: '2' },
    corpusVersion: 1,
  };
  // The case identity of each task the evaluation runs now.
  const CASES: Record<string, string> = { t1: 'h1', t2: 'h2' };
  const caseOf = (task: string): string | undefined => CASES[task];
  const line = (fields: Record<string, unknown>) => {
    const task = String(fields.task ?? 't1');
    return JSON.stringify({
      ...identity,
      task,
      caseSha256: CASES[task],
      run: 1,
      passed: true,
      failures: [],
      ...fields,
    });
  };
  const FAILED = { passed: false, failures: ['the answer does not name the cause'] };
  const keysOf = (text: string) => recordedRuns(text, identity, caseOf).runs;

  test('leaves out the runs recorded for the same model and effort, and only those', () => {
    const results = [
      line({ investigate: 'lines' }),
      line({ investigate: 'lines', run: 2, task: 't2' }),
      // Another model, another effort: not this evaluation's runs.
      line({ investigate: 'none', model: 'other' }),
      line({ investigate: 'none', effort: 'high' }),
      '',
    ].join('\n');
    const recorded = keysOf(results);
    const left = planRuns(['t1', 't2'], () => ['none', 'lines'], 2, recorded).map(
      ({ run, task, level }) => `${run} ${task} ${level}`,
    );
    expect(left).toHaveLength(6);
    expect(left).not.toContain('1 t1 lines');
    expect(left).not.toContain('2 t2 lines');
    expect(left).toContain('1 t1 none');
  });

  test('takes a line without a level for a run without --investigate', () => {
    const recorded = keysOf(line({}));
    expect(
      planRuns(['t1'], () => ['none', 'lines'], 1, recorded).map(({ level }) => level),
    ).toEqual(['lines']);
  });

  test('refuses a file it cannot read as results, naming the line', () => {
    expect(() => keysOf(`${line({})}\nnot json\n`)).toThrow('line 2 of the results is not JSON');
    expect(() => keysOf(line({ investigate: 'deep' }))).toThrow(
      'line 1 of the results has an unknown level: deep',
    );
    // A level this runner does not run, such as one recorded by another branch's runner.
    expect(() => keysOf(line({ investigate: 'evidence' }))).toThrow(
      'line 1 of the results has an unknown level: evidence',
    );
  });

  test('makes again a run recorded at another commit or configuration of the provider', () => {
    const others = [
      line({ investigate: 'lines', commit: 'c0', ...FAILED }),
      line({ investigate: 'lines', endpoint: 'https://gateway.example' }),
      line({ investigate: 'lines', endpointPathSha256: 'p2' }),
      line({ investigate: 'lines', providerSettings: {} }),
      line({ investigate: 'lines', providerSettings: undefined }),
      line({ investigate: 'lines', corpusVersion: 2 }),
      line({ investigate: 'lines', corpusVersion: undefined }),
    ];
    for (const other of others) {
      const { runs, elsewhere } = recordedRuns(other, identity, caseOf);
      expect(runs.size).toBe(0);
      expect(elsewhere).toBe(1);
      expect(planRuns(['t1'], () => ['lines'], 1, runs)).toHaveLength(1);
    }
    // The same settings in another order are the same configuration.
    const reordered = line({ investigate: 'lines', providerSettings: { B: '2', A: '1' } });
    const { runs, elsewhere } = recordedRuns(reordered, identity, caseOf);
    expect([...runs.keys()]).toEqual([JSON.stringify(['t1', 'lines', 1])]);
    expect(runs.get(JSON.stringify(['t1', 'lines', 1]))).toMatchObject({ task: 't1' });
    expect(elsewhere).toBe(0);
  });

  test('refuses a run of the evaluation whose line does not hold a whole outcome', () => {
    expect(() => keysOf(line({ passed: false, failures: undefined }))).toThrow(
      'line 1 of the results has no list of failures',
    );
    expect(() => keysOf(line({ passed: undefined }))).toThrow(
      'line 1 of the results has no outcome, `passed`',
    );
    expect(() => keysOf('null')).toThrow('line 1 of the results is not a JSON object');
    // A line of another identity is not this evaluation's, and is not read for its outcome.
    expect(keysOf(line({ commit: 'c0', passed: undefined })).size).toBe(0);
  });

  test('refuses a run recorded twice for the evaluation', () => {
    const twice = [line({ investigate: 'lines', ...FAILED }), line({ investigate: 'lines' })];
    expect(() => keysOf(twice.join('\n'))).toThrow(
      'line 2 of the results records again run 1 of t1 [lines]',
    );
    // Once for this evaluation and once for another identity, it is one run of each.
    expect(keysOf([twice[0], line({ investigate: 'lines', commit: 'c0' })].join('\n')).size).toBe(
      1,
    );
  });

  test('makes again a run whose case changed since it was recorded', () => {
    for (const caseSha256 of ['h0', undefined]) {
      const { runs, elsewhere } = recordedRuns(
        line({ investigate: 'lines', caseSha256 }),
        identity,
        caseOf,
      );
      expect(runs.size).toBe(0);
      expect(elsewhere).toBe(1);
    }
    // A run of a task the evaluation does not run now is neither left out nor counted.
    const { runs, elsewhere } = recordedRuns(
      line({ investigate: 'lines', task: 't3', caseSha256: 'h3' }),
      identity,
      caseOf,
    );
    expect(runs.size + elsewhere).toBe(0);
  });
});

describe('selecting the tasks of an evaluation', () => {
  const task = (name: string, split?: 'dev' | 'held-out'): EvalTask => ({
    name,
    description: '',
    args: [],
    prompt: '',
    graders: [],
    setup() {},
    check: () => [],
    ...(split === undefined
      ? {}
      : {
          case: {
            suite: 'ops',
            family: name,
            difficulty: 'L1',
            split,
            origin: 'nullrivet',
            tags: [],
          },
        }),
  });
  const TASKS = [
    task('ops/a', 'dev'),
    task('ops/b', 'held-out'),
    task('edits/c'),
    task('x/d', 'held-out'),
  ];
  const names = (tasks: readonly EvalTask[]) => tasks.map((t) => t.name);

  test('leaves held-out cases out of every selection', () => {
    const all = selectTasks(TASKS, undefined);
    expect(names(all.selected)).toEqual(['ops/a']);
    expect(all.leftOut).toBe(2);
    const ops = selectTasks(TASKS, ['ops/']);
    expect(names(ops.selected)).toEqual(['ops/a']);
    expect(ops.leftOut).toBe(1);
    expect(ops.otherSplitOnly).toEqual([]);
  });

  test('without a pattern, of the cases of the corpus: a task of one round runs when named', () => {
    expect(names(selectTasks(TASKS, undefined).selected)).toEqual(['ops/a']);
    expect(names(selectTasks(TASKS, ['edits/']).selected)).toEqual(['edits/c']);
    expect(names(selectTasks(TASKS, ['ops/', 'edits/']).selected)).toEqual(['ops/a', 'edits/c']);
  });

  test('names a pattern that matches only held-out cases, and one that matches nothing', () => {
    expect(selectTasks(TASKS, ['ops/b', 'x/'])).toMatchObject({
      selected: [],
      otherSplitOnly: ['ops/b', 'x/'],
      unmatched: [],
    });
    expect(selectTasks(TASKS, ['ops/a', 'nope'])).toMatchObject({
      unmatched: ['nope'],
      otherSplitOnly: [],
    });
  });

  test('of the final round, selects held-out cases alone', () => {
    const all = selectTasks(TASKS, undefined, 'held-out');
    expect(names(all.selected)).toEqual(['ops/b', 'x/d']);
    // The dev case; the task of one round is no case of the corpus, which the selection holds.
    expect(all.leftOut).toBe(1);
    expect(selectTasks(TASKS, ['ops/'], 'held-out')).toMatchObject({
      otherSplitOnly: [],
      leftOut: 1,
    });
    // A task that is no case of the corpus is never held out.
    expect(selectTasks(TASKS, ['ops/a', 'edits/'], 'held-out')).toMatchObject({
      selected: [],
      otherSplitOnly: ['ops/a', 'edits/'],
    });
  });
});

describe('how a run ended', () => {
  const ended = (end: Record<string, unknown> | null, extra: EvalRun['events'] = []) => [
    { type: 'agent:start' },
    ...extra,
    ...(end === null ? [] : [{ type: 'agent:end', ...end }]),
  ];

  test('a task that never started is not a run', () => {
    expect(endingOf([])).toEqual({ kind: 'not_started' });
  });

  test('a limit, an answer, a crash of the agent and a lost sandbox are results', () => {
    expect(endingOf(ended({ reason: 'done' }))).toEqual({ kind: 'result' });
    expect(endingOf(ended({ reason: 'budget', limit: 'steps' }))).toEqual({ kind: 'result' });
    expect(endingOf(ended(null))).toEqual({ kind: 'result' });
    expect(
      endingOf(
        ended({ reason: 'error', message: 'the tool sandbox stopped: x' }, [
          { type: 'error', message: 'the tool sandbox stopped: x', code: 'sandbox.lost' },
        ]),
      ),
    ).toEqual({ kind: 'result' });
  });

  test('a failed request, a cut stream and a stall are transient failures of the provider', () => {
    for (const message of [
      'provider request failed: 429 Rate limit exceeded: free-models-per-day',
      'provider request failed: 503 Service Unavailable',
      'provider request failed: 408 Request Timeout',
      'provider request failed: Connection error.',
      'stream.incomplete: the response stream ended before the model finished',
      'the provider stopped responding (no data for 120s)',
    ]) {
      expect(endingOf(ended({ reason: 'error', message }))).toEqual({
        kind: 'provider',
        transient: true,
        message,
      });
    }
  });

  test('a request the provider refused is a failure that a later attempt is likely to meet', () => {
    for (const message of [
      'provider request failed: 400 Provider returned error',
      'provider request failed: 401 No auth credentials found',
      'provider request failed: 402 Insufficient credits',
    ]) {
      expect(endingOf(ended({ reason: 'error', message }))).toEqual({
        kind: 'provider',
        transient: false,
        message,
      });
    }
  });

  test('a run whose model capabilities could not be read ran as another model', () => {
    const unread =
      'capabilities of "openrouter/x/y" are unknown (GET https://openrouter.ai/api/v1/models failed: ECONNREFUSED); using defaults: context window 32768';
    expect(endingOf([{ type: 'warning', message: unread }, ...ended({ reason: 'done' })])).toEqual({
      kind: 'provider',
      transient: true,
      message: unread,
    });
    // A family without that endpoint always runs with the defaults.
    const none =
      'capabilities of "openai/x" are unknown (the provider has no discovery endpoint); using defaults';
    expect(endingOf([{ type: 'warning', message: none }, ...ended({ reason: 'done' })])).toEqual({
      kind: 'result',
    });
  });

  test('waits a minute after the first failure, doubling up to half an hour', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((n) => pauseAfter(n) / 60_000)).toEqual([
      1, 2, 4, 8, 16, 30, 30, 30,
    ]);
  });
});
