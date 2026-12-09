import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OutcomeUnknown } from '../../../src/response/adapters/adapter.ts';
import {
  EXECUTOR_ANSWER_MS,
  ExecutorUnreached,
  executorClient,
  readFreezeAnswer,
  readReading,
  readThawAnswer,
} from '../../../src/response/executor/client.ts';
import { BOOT, INVOCATION } from './fake-systemd.ts';

const ID = '8f14e45f-ceea-4e67-a2b1-3c4d5e6f7a8b';
const ORDER = {
  id: ID,
  unit: 'web.service',
  endsAt: Date.parse('2026-12-07T13:03:00Z'),
  process: {
    bootId: BOOT,
    pid: 1842,
    starttime: '1203384',
    uid: 1001,
    cgroupId: '7421',
    invocationId: INVOCATION,
  },
};

let base = '';
let server: Server | null = null;
// The connections a server left open, which its close would wait for.
const open = new Set<Socket>();
const closeServer = async (): Promise<void> => {
  for (const connection of open) connection.destroy();
  open.clear();
  await new Promise<void>((resolve) =>
    server === null ? resolve() : server.close(() => resolve()),
  );
  server = null;
};
afterEach(async () => {
  await closeServer();
  if (base !== '') rmSync(base, { recursive: true, force: true });
  base = '';
});

// A program at a socket that answers each request with `answer`, given the line it read, and keeps
// the lines it read.
const serving = async (answer: (line: string) => string | null) => {
  base = mkdtempSync(join(tmpdir(), 'executor-client-'));
  const socket = join(base, 'executor.sock');
  const read: string[] = [];
  // Half-open, as the executor's server is: the request's end does not end the answer.
  server = createServer({ allowHalfOpen: true }, (connection) => {
    open.add(connection);
    let text = '';
    connection.on('data', (chunk) => {
      text += chunk;
    });
    connection.on('end', () => {
      read.push(text);
      const line = answer(text);
      if (line !== null) connection.end(line);
    });
    connection.on('error', () => {});
  });
  await new Promise<void>((resolve) => server?.listen(socket, resolve));
  return { socket, read };
};

describe('executorClient', () => {
  test('writes one request a connection, and reads the one line of its answer', async () => {
    const { socket, read } = await serving((line) =>
      JSON.parse(line).type === 'freeze'
        ? '{"v":1,"state":"frozen","tasks":3}\n'
        : '{"v":1,"state":"thawed"}\n',
    );
    const client = executorClient(socket);
    expect(await client.freeze(ORDER)).toEqual({ state: 'frozen', tasks: 3 });
    expect(await client.thaw([ID])).toEqual({ state: 'thawed' });
    expect(await client.clear()).toEqual({ state: 'thawed' });
    expect(read.map((line) => JSON.parse(line))).toEqual([
      {
        v: 1,
        type: 'freeze',
        id: ID,
        unit: 'web.service',
        endsAt: '2026-12-07T13:03:00.000Z',
        process: ORDER.process,
      },
      { v: 1, type: 'thaw', ids: [ID] },
      { v: 1, type: 'clear' },
    ]);
    expect(
      read.every((line) => line.endsWith('\n') && line.indexOf('\n') === line.length - 1),
    ).toBe(true);
  });

  test('tells a request that never reached the executor from one whose answer was not read', async () => {
    base = mkdtempSync(join(tmpdir(), 'executor-client-'));
    const absent = executorClient(join(base, 'absent.sock'));
    await expect(absent.freeze(ORDER)).rejects.toBeInstanceOf(ExecutorUnreached);
    await expect(absent.read()).rejects.toBeInstanceOf(ExecutorUnreached);
    rmSync(base, { recursive: true, force: true });
    base = '';
    for (const [line, why] of [
      [null, 'closed the connection without an answer of one line'],
      ['{"v":1,"state":"frozen","tasks":3}', 'closed the connection without an answer of one line'],
      ['{"v":1,"state":"thawed"}\n{"v":1,"state":"thawed"}\n', 'without an answer of one line'],
      ['frozen\n', 'answered with a line that is not JSON'],
      ['{"v":1,"state":"frozen","tasks":3,"unit":"other.service"}\n', 'a line it never writes'],
      ['{"v":1,"state":"thawed"}\n', 'a line it never writes'],
    ] as const) {
      const { socket } = await serving(() => line ?? '');
      const answered = executorClient(socket).freeze(ORDER);
      await expect(answered).rejects.toBeInstanceOf(OutcomeUnknown);
      await expect(answered).rejects.toThrow(why);
      await closeServer();
      rmSync(base, { recursive: true, force: true });
      base = '';
    }
  });

  test('takes a request not answered in time as one that may have been carried out', async () => {
    const { socket } = await serving(() => null);
    const client = executorClient(socket, { ...EXECUTOR_ANSWER_MS, freeze: 50 });
    const answered = client.freeze(ORDER);
    await expect(answered).rejects.toBeInstanceOf(OutcomeUnknown);
    await expect(answered).rejects.toThrow('the executor did not answer in 0.05 seconds');
  });
});

describe('the readers of the executor’s answers', () => {
  test('take the answers the executor writes, and no other', () => {
    expect(readFreezeAnswer({ v: 1, state: 'frozen', tasks: null })).toEqual({
      state: 'frozen',
      tasks: null,
    });
    expect(
      readFreezeAnswer({ v: 1, state: 'refused', refusal: 'busy', reasons: ['a call is pending'] }),
    ).toEqual({ state: 'refused', refusal: 'busy', reasons: ['a call is pending'] });
    expect(readFreezeAnswer({ v: 1, state: 'unknown', error: 'no answer' })).toEqual({
      state: 'unknown',
      error: 'no answer',
    });
    for (const value of [
      { v: 2, state: 'frozen', tasks: 3 },
      { v: 1, state: 'frozen', tasks: -1 },
      { v: 1, state: 'frozen' },
      { v: 1, state: 'refused', refusal: 'tired', reasons: [] },
      { v: 1, state: 'refused', refusal: 'unit', reasons: [1] },
      { v: 1, state: 'failed', error: null },
      { v: 1, state: 'thawed' },
      [],
      null,
    ]) {
      expect(readFreezeAnswer(value)).toBeNull();
    }
    expect(readThawAnswer({ v: 1, state: 'refused', refusal: 'overloaded', reasons: [] })).toEqual({
      state: 'refused',
      refusal: 'overloaded',
      reasons: [],
    });
    // A thaw is never refused for what only a freeze is.
    expect(readThawAnswer({ v: 1, state: 'refused', refusal: 'unit', reasons: [] })).toBeNull();
    expect(readThawAnswer({ v: 1, state: 'frozen', tasks: 1 })).toBeNull();
  });

  test('take the long texts the executor writes, cut, and count the reasons past the first', () => {
    // The reasons of a unit not eligible, and the units of a thaw that failed one by one.
    const reasons = Array.from({ length: 20 }, (_, index) => `reason ${index}`);
    expect(readFreezeAnswer({ v: 1, state: 'refused', refusal: 'ineligible', reasons })).toEqual({
      state: 'refused',
      refusal: 'ineligible',
      reasons: [...reasons.slice(0, 15), 'and 5 reasons more'],
    });
    const units = Array.from({ length: 256 }, (_, index) => `worker-${index}.service`).join(', ');
    const error = readThawAnswer({ v: 1, state: 'failed', error: `could not thaw ${units}` });
    const text = error?.state === 'failed' ? error.error : '';
    expect(text).toHaveLength(1000);
    expect(text).toStartWith('could not thaw worker-0.service, ');
    expect(text).toEndWith('…');
    // Cut before a pair of UTF-16 units, never between them.
    const astral = readFreezeAnswer({ v: 1, state: 'unknown', error: `${'x'.repeat(998)}😀😀` });
    expect(astral?.state === 'unknown' && astral.error).toBe(`${'x'.repeat(998)}…`);
    const reading = readReading({
      v: 1,
      state: 'read',
      freezes: [],
      busy: false,
      problem: `the record cannot be read; ${units} are thawed`,
    });
    expect(reading?.problem?.length).toBe(1000);
  });

  test('take a reading of distinct freezes with the fields the executor writes', () => {
    const freeze = {
      id: ID,
      unit: 'web.service',
      endsAt: '2026-12-07T13:03:00.000Z',
      state: 'frozen',
      freezer: 'frozen',
    } as const;
    const reading = { v: 1, state: 'read', freezes: [freeze], busy: false, problem: null };
    expect(readReading(reading)).toEqual({
      freezes: [{ ...freeze, endsAt: Date.parse(freeze.endsAt) }],
      busy: false,
      problem: null,
    });
    for (const freezes of [
      [freeze, freeze],
      [{ ...freeze, id: 'not-an-id' }],
      [{ ...freeze, unit: 'web service' }],
      [{ ...freeze, state: 'freezing' }],
      [{ ...freeze, freezer: 'FROZEN; rm' }],
      [{ ...freeze, endsAt: 'tomorrow' }],
      [{ ...freeze, pid: 1842 }],
    ]) {
      expect(readReading({ ...reading, freezes })).toBeNull();
    }
    expect(readReading({ ...reading, busy: 'no' })).toBeNull();
    expect(readReading({ ...reading, extra: true })).toBeNull();
  });
});
