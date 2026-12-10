import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_MESSAGE_BYTES } from '../../src/response/protocol.ts';
import { RequestSocket } from '../../src/response/request-socket.ts';
import { groupDirectoryProblem } from '../../src/unix-socket.ts';

let base = '';
let open: RequestSocket | null = null;
afterEach(() => {
  open?.close();
  open = null;
  if (base !== '') rmSync(base, { recursive: true, force: true });
  base = '';
});

const serving = async (
  limits: { maxConnections?: number; requestMs?: number } = {},
  answer = async (line: string, party: { uid: number }) =>
    JSON.stringify({ echo: line, uid: party.uid }),
) => {
  base = mkdtempSync(join(tmpdir(), 'request-socket-'));
  mkdirSync(join(base, 'sockets'));
  chmodSync(join(base, 'sockets'), 0o2750);
  const path = join(base, 'sockets', 'broker.sock');
  const dropped: string[] = [];
  open = await RequestSocket.open(
    path,
    {
      authorize: (peer) => ({ uid: peer.uid }),
      answer,
      dropped: (why) => dropped.push(why),
      failed: () => {},
    },
    (directory) => groupDirectoryProblem(directory, 'the directory', 'the group'),
    limits,
  );
  return { path, dropped };
};

const answerOf = (connection: Socket): Promise<string> =>
  new Promise((resolve) => {
    let out = '';
    connection.on('data', (chunk) => {
      out += chunk;
    });
    connection.on('error', () => {});
    connection.on('close', () => resolve(out));
  });

describe.if(process.platform === 'linux')('a request socket', () => {
  test('answers the first line of a connection and ends it, even after the client closed its side', async () => {
    const { path } = await serving();
    const connection = createConnection(path);
    const answer = answerOf(connection);
    // Two lines, then the end of the client's side: the second is not read.
    connection.end('first\nsecond\n');
    expect(await answer).toBe(`${JSON.stringify({ echo: 'first', uid: process.getuid?.() })}\n`);
    const unterminated = createConnection(path);
    const other = answerOf(unterminated);
    unterminated.end('only');
    expect(await other).toContain('"echo":"only"');
  });

  test('drops a connection that writes no line in time, or one too long', async () => {
    const { path, dropped } = await serving({ requestMs: 100 });
    const idle = createConnection(path);
    expect(await answerOf(idle)).toBe('');
    const long = createConnection(path);
    const answer = answerOf(long);
    long.write('x'.repeat(MAX_MESSAGE_BYTES + 1));
    expect(await answer).toBe('');
    expect(dropped.join('\n')).toContain('wrote no line in 100 ms');
    expect(dropped.join('\n')).toContain(`wrote a line longer than ${MAX_MESSAGE_BYTES} bytes`);
  });

  test('drops a connection past the most it holds at once', async () => {
    const { path, dropped } = await serving({ maxConnections: 1, requestMs: 2_000 });
    const first = createConnection(path);
    await new Promise((resolve) => first.once('connect', resolve));
    const second = createConnection(path);
    expect(await answerOf(second)).toBe('');
    expect(dropped.join('\n')).toContain('1 are open already');
    first.destroy();
  });

  test('holds the place of a connection its client closed until its answer is written', async () => {
    let taken: () => void = () => {};
    const isTaken = new Promise<void>((resolve) => {
      taken = resolve;
    });
    let answer: () => void = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { path, dropped } = await serving({ maxConnections: 1, requestMs: 2_000 }, async () => {
      taken();
      await answered;
      return 'answer';
    });
    const closed = createConnection(path);
    closed.on('error', () => {});
    closed.write('line\n');
    await isTaken;
    closed.destroy();
    // Its line is still being answered: the client cannot hold more by asking again.
    const again = createConnection(path);
    expect(await answerOf(again)).toBe('');
    expect(dropped.join('\n')).toContain('1 are open already');
    answer();
    // Written to a connection the client closed, the answer frees its place.
    let later = '';
    for (let attempt = 0; attempt < 50 && later === ''; attempt += 1) {
      const connection = createConnection(path);
      const out = answerOf(connection);
      connection.end('line\n');
      later = await out;
    }
    expect(later).toBe('answer\n');
  });
});
