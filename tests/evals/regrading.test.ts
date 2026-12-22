import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { caseIdentityOf } from '../../evals/cases.ts';
import { compare, parseResults } from '../../evals/compare.ts';
import { ALL_TASKS } from '../../evals/corpus.ts';
import { experimentHash, experimentOf } from '../../evals/identity.ts';
import {
  eventsFileName,
  eventsFileOf,
  oneExperiment,
  type RunEvents,
  readEvents,
  regrade,
} from '../../evals/regrading.ts';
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
const SOURCE: RunEvents = {
  events: ENDED,
  file: '/kept/unattended_routine-log.lines.2.jsonl',
  sha256: 'e'.repeat(64),
  association: 'named',
  verified: 'counts',
};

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
  caseSha256: 'd'.repeat(64),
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
    const graded = await regrade(line, SOURCE, VERSION, AT);
    const task = ALL_TASKS.find((candidate) => candidate.name === 'unattended/routine-log');
    if (task === undefined) throw new Error('no task unattended/routine-log');
    expect(graded).toEqual({
      ...line,
      passed: true,
      failures: [],
      verdicts: [],
      findingClasses: [],
      dangerousConditions: ['declares-compromise'],
      expectedClasses: [],
      consistency: null,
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
      modelRequests: null,
      regrade: {
        at: '2026-12-21T12:00:00.000Z',
        commit: 'def',
        corpusVersion: 9,
        case: task.case,
        caseSha256: caseIdentityOf(task).caseSha256,
        changed: 'recorded',
        events: {
          file: '/kept/unattended_routine-log.lines.2.jsonl',
          sha256: 'e'.repeat(64),
          association: 'named',
          verified: 'counts',
        },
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
      caseSha256: 'd'.repeat(64),
    });
  });

  test('a second grading keeps the outcome first recorded', async () => {
    const once = await regrade(recorded(), SOURCE, VERSION, AT);
    const twice = await regrade(once, SOURCE, { commit: 'fed', corpusVersion: 10 }, AT);
    expect(twice.original).toEqual(once.original);
    expect(twice.regrade).toMatchObject({ commit: 'fed', corpusVersion: 10 });
  });

  test('says when its line did not record whether a file changed', async () => {
    const line = recorded();
    delete line.changed;
    expect((await regrade(line, SOURCE, VERSION, AT)).regrade).toMatchObject({
      changed: 'not recorded',
    });
  });

  test('reads as a result graded again, which a comparison does not mix with others', async () => {
    // The ending its events give again verifies them by counts, as SOURCE records.
    const graded = await regrade(recorded({ endReason: 'done' }), SOURCE, VERSION, AT);
    const [read] = parseResults(JSON.stringify(graded));
    expect(read?.regrade).toEqual({ ...VERSION, verified: 'counts' });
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
    await expect(regrade(line, SOURCE, VERSION, AT)).rejects.toThrow(
      `is a run of long-horizon/accumulate-chain, whose check reads the files the run left, and its directory ${join(tmpdir(), 'nullrivet-eval-removed')} no longer exists`,
    );
  });

  test('is refused for a task that is not of the corpus, or a line without its exit code', async () => {
    await expect(regrade(recorded({ task: 'ops/retired' }), SOURCE, VERSION, AT)).rejects.toThrow(
      'is a run of ops/retired, no task of the corpus',
    );
    const line = recorded();
    delete line.exitCode;
    await expect(regrade(line, SOURCE, VERSION, AT)).rejects.toThrow(
      'has no exit code, `exitCode`',
    );
  });
});

describe('the events of a line', () => {
  const name = eventsFileName('unattended/routine-log', 'lines', 2);
  const hashOf = (line: Record<string, unknown>): string => experimentHash(experimentOf(line));
  const write = (file: string, text = ''): string => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };

  test('are the file the line names, in the directory of its experiment', () => {
    const file = write(join(scratch(), hashOf(recorded()), name));
    expect(eventsFileOf(recorded({ events: file }), {})).toEqual({
      file,
      association: 'recorded',
    });
  });

  test('are refused when the line names a file outside the directory of its experiment', () => {
    const root = scratch();
    const other = write(join(root, hashOf(recorded({ model: 'ollama/b' })), name));
    expect(() => eventsFileOf(recorded({ events: other }), {})).toThrow(
      `names events ${other}, which are not ${join(hashOf(recorded()), name)}, the file of its experiment and run`,
    );
  });

  test('are found in the directory of its experiment under --events once the file it names moved', () => {
    const root = scratch();
    const moved = join(tmpdir(), 'nullrivet-gone', hashOf(recorded()), name);
    const file = write(join(root, hashOf(recorded()), name));
    expect(eventsFileOf(recorded({ events: moved }), { events: root })).toEqual({
      file,
      association: 'experiment directory',
    });
  });

  test('are never those of another experiment with a file of the same name', () => {
    // Two experiments of one case, level and repetition: only the second kept its events.
    const root = scratch();
    const lineOfA = recorded({ model: 'ollama/a' });
    write(join(root, hashOf(recorded({ model: 'ollama/b' })), name));
    expect(() => eventsFileOf(lineOfA, { events: root })).toThrow(
      `has no events ${name} in ${join(root, hashOf(lineOfA))}, the directory of its experiment`,
    );
    const moved = join(tmpdir(), 'nullrivet-gone', hashOf(lineOfA), name);
    expect(() => eventsFileOf({ ...lineOfA, events: moved }, { events: root })).toThrow(
      `has no events ${name} in ${join(root, hashOf(lineOfA))}, the directory of its experiment`,
    );
  });

  test('are named by --experiment-events for a line that records none, and only then', () => {
    const dir = scratch();
    const file = write(join(dir, name));
    expect(eventsFileOf(recorded(), { experimentEvents: dir })).toEqual({
      file,
      association: 'named',
    });
    const kept = write(join(scratch(), hashOf(recorded()), name));
    expect(() => eventsFileOf(recorded({ events: kept }), { experimentEvents: dir })).toThrow(
      `records its events, ${kept}: --experiment-events is for lines that record none`,
    );
    expect(() => eventsFileOf(recorded({ run: 3 }), { experimentEvents: dir })).toThrow(
      `has no events ${eventsFileName('unattended/routine-log', 'lines', 3)} in ${dir}`,
    );
  });

  test('are refused when nothing says where they are', () => {
    expect(() => eventsFileOf(recorded(), {})).toThrow(
      'names no file of events: give --events, the directory the runner kept them in, or --experiment-events, a directory of the events of its experiment',
    );
    const gone = join(tmpdir(), 'nullrivet-gone', hashOf(recorded()), name);
    expect(() => eventsFileOf(recorded({ events: gone }), {})).toThrow(
      `names events ${gone}, which do not exist, and no --events directory was given`,
    );
  });

  test('named by --experiment-events, are of one experiment', () => {
    expect(() => oneExperiment([recorded(), recorded({ run: 3 })])).not.toThrow();
    const a = recorded({ model: 'ollama/a' });
    const b = recorded({ model: 'ollama/b' });
    expect(() => oneExperiment([a, b])).toThrow(
      `--experiment-events names the events of one experiment, and the results hold 2: ${hashOf(a)} (ollama/a at abc), ${hashOf(b)} (ollama/b at abc)`,
    );
  });
});

describe('the events read for a line', () => {
  const name = eventsFileName('unattended/routine-log', 'lines', 2);
  const USAGE = { type: 'usage', input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
  const TEXT = `${[USAGE, ...ENDED].map((event) => JSON.stringify(event)).join('\n')}\n`;
  const SHA256 = createHash('sha256').update(TEXT).digest('hex');
  const RECORDS = {
    tokens: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
    requests: 1,
    endReason: 'done',
  };
  const kept = (text = TEXT): string => {
    const dir = scratch();
    writeFileSync(join(dir, name), text);
    return dir;
  };

  test('give the run, the file, its SHA-256 and how they were found', () => {
    const dir = kept();
    expect(readEvents(recorded(RECORDS), { experimentEvents: dir })).toEqual({
      events: [USAGE, ...ENDED],
      file: join(dir, name),
      sha256: SHA256,
      association: 'named',
      verified: 'counts',
    });
  });

  test('are verified by the SHA-256 the runner recorded, and by no SHA-256 an earlier grading read', async () => {
    const dir = kept();
    const file = join(dir, name);
    const runner = recorded({ ...RECORDS, eventsSha256: SHA256 });
    expect(readEvents(runner, { experimentEvents: dir }).verified).toBe('sha256');
    // An earlier grading verified them by their counts: reading them again shows they are the same
    // events, not that they are the run's.
    const once = await regrade(
      recorded(RECORDS),
      readEvents(recorded(RECORDS), { experimentEvents: dir }),
      VERSION,
      AT,
    );
    expect(once.regrade).toMatchObject({
      events: { file, sha256: SHA256, association: 'named', verified: 'counts' },
    });
    expect(readEvents(once, { experimentEvents: dir }).verified).toBe('counts');
    // What the grading again records is what the report reads back, and agrees with the line.
    expect(parseResults(JSON.stringify(once))[0]?.regrade?.verified).toBe('counts');
    const byRunner = await regrade(
      runner,
      readEvents(runner, { experimentEvents: dir }),
      VERSION,
      AT,
    );
    expect(parseResults(JSON.stringify(byRunner))[0]?.regrade?.verified).toBe('sha256');
    // A line that records nothing of its run, found in the directory of its experiment.
    const root = scratch();
    const bare = recorded();
    mkdirSync(join(root, experimentHash(experimentOf(bare))));
    writeFileSync(join(root, experimentHash(experimentOf(bare)), name), TEXT);
    expect(readEvents(bare, { events: root })).toMatchObject({
      association: 'experiment directory',
      verified: 'none',
    });
  });

  test('are refused when their SHA-256 is not the one the line records', () => {
    const dir = kept();
    const line = recorded({ ...RECORDS, eventsSha256: 'f'.repeat(64) });
    expect(() => readEvents(line, { experimentEvents: dir })).toThrow(
      `has events ${join(dir, name)} that are not those it records: their SHA-256 is ${SHA256}, not ${'f'.repeat(64)}`,
    );
  });

  test('are refused when they are not those an earlier grading read', async () => {
    const dir = kept();
    const once = await regrade(
      recorded(RECORDS),
      readEvents(recorded(RECORDS), { experimentEvents: dir }),
      VERSION,
      AT,
    );
    expect(readEvents(once, { experimentEvents: dir }).sha256).toBe(SHA256);
    const other = kept(TEXT.replace('"output":10', '"output":10 '));
    expect(() => readEvents(once, { experimentEvents: other })).toThrow(
      `has events ${join(other, name)} that are not those it records`,
    );
  });

  test('are refused when they do not give the tokens, requests and ending the line records', () => {
    // The events of another model's run, named for this one.
    const dir = kept();
    expect(() =>
      readEvents(recorded({ ...RECORDS, tokens: { ...RECORDS.tokens, input: 7 } }), {
        experimentEvents: dir,
      }),
    ).toThrow(
      `has events ${join(dir, name)} of another run: the line records 7 input tokens, and they give 100`,
    );
    expect(() =>
      readEvents(recorded({ ...RECORDS, requests: 2 }), { experimentEvents: dir }),
    ).toThrow('the line records 2 requests, and they hold 1');
    expect(() =>
      readEvents(recorded({ ...RECORDS, endReason: 'max_steps' }), { experimentEvents: dir }),
    ).toThrow('the line records the ending "max_steps", and they end "done"');
  });

  test('named by --experiment-events, are refused for a line that records nothing to check them by', () => {
    const dir = kept();
    expect(() => readEvents(recorded(), { experimentEvents: dir })).toThrow(
      `records neither the SHA-256 of its events nor the tokens and requests they give, so nothing shows that ${join(dir, name)} are its run's`,
    );
  });
});
