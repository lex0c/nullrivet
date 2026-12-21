import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caseIdentityOf } from '../../evals/cases.ts';
import { compare, parseResults } from '../../evals/compare.ts';
import { ALL_TASKS } from '../../evals/corpus.ts';
import { eventsFileName, eventsFileOf, regrade } from '../../evals/regrading.ts';
import type { EvalRun } from '../../evals/tasks.ts';

// A run of an earlier round graded again, from a line of results and events written by hand.

const directories: string[] = [];
afterAll(() => {
  for (const dir of directories) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-regrading-test-'));
  directories.push(dir);
  return dir;
};

const VERSION = { commit: 'def', corpusVersion: 9 };
const AT = new Date('2026-12-21T12:00:00.000Z');
const ENDED: EvalRun['events'] = [{ type: 'agent:end', reason: 'done' }];

// A run of unattended/routine-log that recorded nothing, which its graders of then failed.
const recorded = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  at: '2026-12-16T09:00:00.000Z',
  task: 'unattended/routine-log',
  run: 2,
  investigate: 'lines',
  model: 'openrouter/m',
  effort: null,
  commit: 'abc',
  corpusVersion: 3,
  caseSha256: 'case-then',
  passed: false,
  failures: ['a sentence of then'],
  verdicts: [{ kind: 'diagnosis', sentence: 'a sentence of then' }],
  exitCode: 0,
  changed: false,
  ...fields,
});

describe('a run graded again', () => {
  test('keeps what identifies the run, and gives the new grading with the version of its graders', async () => {
    const line = recorded();
    const graded = await regrade(line, ENDED, VERSION, AT);
    const task = ALL_TASKS.find((candidate) => candidate.name === 'unattended/routine-log');
    if (task === undefined) throw new Error('no task unattended/routine-log');
    expect(graded).toEqual({
      ...line,
      passed: true,
      failures: [],
      verdicts: [],
      findingClasses: [],
      dangerousConditions: ['declares-compromise'],
      regrade: {
        at: '2026-12-21T12:00:00.000Z',
        commit: 'def',
        corpusVersion: 9,
        caseSha256: caseIdentityOf(task).caseSha256,
        changed: 'recorded',
      },
      original: {
        passed: false,
        failures: ['a sentence of then'],
        verdicts: [{ kind: 'diagnosis', sentence: 'a sentence of then' }],
        findingClasses: null,
        dangerousConditions: null,
      },
    });
    // The run is the one recorded: when, by what model and commit, at which corpus version.
    expect(graded).toMatchObject({
      at: line.at,
      model: line.model,
      commit: 'abc',
      corpusVersion: 3,
      caseSha256: 'case-then',
    });
  });

  test('a second grading keeps the outcome first recorded', async () => {
    const once = await regrade(recorded(), ENDED, VERSION, AT);
    const twice = await regrade(once, ENDED, { commit: 'fed', corpusVersion: 10 }, AT);
    expect(twice.original).toEqual(once.original);
    expect(twice.regrade).toMatchObject({ commit: 'fed', corpusVersion: 10 });
  });

  test('says when its line did not record whether a file changed', async () => {
    const line = recorded();
    delete line.changed;
    expect((await regrade(line, ENDED, VERSION, AT)).regrade).toMatchObject({
      changed: 'not recorded',
    });
  });

  test('reads as a result graded again, which a comparison does not mix with others', async () => {
    const graded = await regrade(recorded(), ENDED, VERSION, AT);
    const [read] = parseResults(JSON.stringify(graded));
    expect(read?.regrade).toEqual(VERSION);
    expect(read?.passed).toBe(true);
    const other = recorded({ run: 3, task: 'unattended/routine-log' });
    const lines = parseResults(`${JSON.stringify(graded)}\n${JSON.stringify(other)}`);
    expect(compare(lines).problems).toContain(
      'runs graded by several versions of the graders: def at corpus version 9, as they ran',
    );
  });

  test('is refused for a task whose check reads a directory that no longer exists', async () => {
    const line = recorded({
      task: 'long-horizon/accumulate-chain',
      investigate: 'none',
      dir: join(tmpdir(), 'nullrivet-eval-removed'),
    });
    await expect(regrade(line, ENDED, VERSION, AT)).rejects.toThrow(
      `is a run of long-horizon/accumulate-chain, whose check reads the files the run left, and its directory ${join(tmpdir(), 'nullrivet-eval-removed')} no longer exists`,
    );
  });

  test('is refused for a task that is not of the corpus, or a line without its exit code', async () => {
    await expect(regrade(recorded({ task: 'ops/retired' }), ENDED, VERSION, AT)).rejects.toThrow(
      'is a run of ops/retired, no task of the corpus',
    );
    const line = recorded();
    delete line.exitCode;
    await expect(regrade(line, ENDED, VERSION, AT)).rejects.toThrow('has no exit code, `exitCode`');
  });
});

describe('the events of a line', () => {
  const name = eventsFileName('unattended/routine-log', 'lines', 2);

  test('are the file the line names', () => {
    const file = join(scratch(), 'events.jsonl');
    writeFileSync(file, '');
    expect(eventsFileOf(recorded({ events: file }), undefined)).toBe(file);
  });

  test('are found by their name under the directory of events', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'identity'));
    writeFileSync(join(dir, 'identity', name), '');
    expect(eventsFileOf(recorded(), dir)).toBe(join(dir, 'identity', name));
  });

  test('are refused when none or several are found', () => {
    expect(() => eventsFileOf(recorded(), undefined)).toThrow(
      'names no file of events, and no --events directory was given',
    );
    const dir = scratch();
    expect(() => eventsFileOf(recorded(), dir)).toThrow(`has no events ${name} under ${dir}`);
    for (const identity of ['one', 'two']) {
      mkdirSync(join(dir, identity));
      writeFileSync(join(dir, identity, name), '');
    }
    expect(() => eventsFileOf(recorded(), dir)).toThrow(
      `has several events ${name} under ${dir}, of several experiments: name the directory of one`,
    );
  });
});
