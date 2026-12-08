import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrokerClient, type BrokerOutcome, readAnswer } from '../../src/daemon/response-client.ts';

let base = '';
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  if (base !== '') rmSync(base, { recursive: true, force: true });
  base = '';
});

// A broker that answers each connection's line with `answer`, or not at all when it gives null.
const broker = async (answer: (request: { id: string }, index: number) => string | null) => {
  base = mkdtempSync(join(tmpdir(), 'broker-client-'));
  const path = join(base, 'broker.sock');
  const lines: string[] = [];
  const server = createServer({ allowHalfOpen: true }, (connection: Socket) => {
    let text = '';
    connection.on('data', (chunk) => {
      text += chunk;
      const end = text.indexOf('\n');
      if (end === -1) return;
      const line = text.slice(0, end);
      lines.push(line);
      const reply = answer(JSON.parse(line), lines.length - 1);
      if (reply === null) return;
      if (reply === '') connection.destroy();
      else connection.end(`${reply}\n`);
    });
    connection.on('error', () => {});
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, lines };
};

const outcomeOf = (client: BrokerClient, id = randomUUID()): Promise<BrokerOutcome> =>
  new Promise((resolve) => client.submit(id, { v: 1, type: 'request', id }, resolve));

describe('BrokerClient', () => {
  test("gives the broker's answer: pending until a time, or refused for a reason", async () => {
    const expiresAt = '2026-12-07T13:15:00.000Z';
    const { path } = await broker(({ id }, index) =>
      JSON.stringify(
        index === 0
          ? { v: 1, id, state: 'pending', expiresAt }
          : { v: 1, id, state: 'refused', refusal: 'protected' },
      ),
    );
    const client = new BrokerClient(path);
    expect(await outcomeOf(client)).toEqual({ state: 'pending', expiresAt });
    expect(await outcomeOf(client)).toEqual({ state: 'refused', refusal: 'protected' });
    expect(client.stats()).toEqual({ queued: 0, sent: 2, answered: 2, failed: 0 });
  });

  test('sends a request whose answer was lost again, once, with its id', async () => {
    const { path, lines } = await broker(({ id }, index) =>
      index === 0 ? '' : JSON.stringify({ v: 1, id, state: 'pending' }),
    );
    const client = new BrokerClient(path, { retryMs: 10 });
    expect(await outcomeOf(client)).toEqual({ state: 'pending' });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(lines[1] as string);
  });

  test('fails a request when no broker listens, or none answers in time, and goes on', async () => {
    base = mkdtempSync(join(tmpdir(), 'broker-client-'));
    const absent = new BrokerClient(join(base, 'none.sock'), { retryMs: 10 });
    expect(await outcomeOf(absent)).toEqual({
      error: expect.stringContaining('cannot be reached'),
    });
    const { path } = await broker(() => null);
    const silent = new BrokerClient(path, { answerMs: 50, retryMs: 10 });
    expect(await outcomeOf(silent)).toEqual({
      error: expect.stringContaining('did not answer in 0.05 seconds'),
    });
    expect(silent.stats()).toMatchObject({ sent: 1, failed: 1 });
  });

  test('gives a request of the automatic mode, which the broker carries out before it answers, longer', async () => {
    base = mkdtempSync(join(tmpdir(), 'broker-client-'));
    const path = join(base, 'slow.sock');
    const server = createServer({ allowHalfOpen: true }, (connection: Socket) => {
      connection.on('data', (chunk) => {
        const { id } = JSON.parse(chunk.toString());
        setTimeout(
          () => connection.end(`${JSON.stringify({ v: 1, id, state: 'applied' })}\n`),
          150,
        );
      });
      connection.on('error', () => {});
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const client = new BrokerClient(path, { answerMs: 50, automaticAnswerMs: 1_000, retryMs: 10 });
    const id = randomUUID();
    const automatic = await new Promise<BrokerOutcome>((resolve) =>
      client.submit(id, { v: 1, type: 'request', id, mode: 'automatic' }, resolve),
    );
    expect(automatic).toEqual({ state: 'applied' });
    expect(await outcomeOf(client)).toEqual({
      error: expect.stringContaining('did not answer in 0.05 seconds'),
    });
  });

  test('fails at once a request the queue cannot hold', async () => {
    const { path } = await broker(() => null);
    const client = new BrokerClient(path, { maxQueued: 1, answerMs: 200, retryMs: 10 });
    const settled: BrokerOutcome[] = [];
    for (let index = 0; index < 3; index += 1) {
      client.submit(randomUUID(), {}, (outcome) => settled.push(outcome));
    }
    // The first is being sent, the second waits, and the third finds the queue full.
    expect(settled).toEqual([{ error: '1 requests wait for the broker already' }]);
    await client.drain(1_000);
  });

  test('records every request when the daemon stops: the one being sent and those waiting', async () => {
    const { path } = await broker(() => null);
    const client = new BrokerClient(path, { answerMs: 5_000 });
    const settled: BrokerOutcome[] = [];
    client.submit(randomUUID(), {}, (outcome) => settled.push(outcome));
    client.submit(randomUUID(), {}, (outcome) => settled.push(outcome));
    await client.drain(50);
    expect(settled).toEqual([
      { error: 'the daemon stopped before the broker answered' },
      { error: 'the daemon stopped before the request was sent' },
    ]);
    client.submit(randomUUID(), {}, (outcome) => settled.push(outcome));
    expect(settled[2]).toEqual({ error: 'the daemon is stopping' });
  });
});

describe('BrokerClient.check', () => {
  test('asks for a state by the id alone, once, unqueued, and fails when no broker answers', async () => {
    const endsAt = '2026-12-07T13:30:00.000Z';
    const { path, lines } = await broker(({ id }) =>
      JSON.stringify({ v: 1, id, state: 'applied', endsAt }),
    );
    const client = new BrokerClient(path);
    const id = randomUUID();
    expect(await client.check(id)).toEqual({ state: 'applied', endsAt });
    expect(lines).toEqual([JSON.stringify({ v: 1, type: 'state', id })]);
    expect(client.stats()).toEqual({ queued: 0, sent: 0, answered: 0, failed: 0 });
    const missing = new BrokerClient(join(base, 'missing.sock'));
    expect(await missing.check(id)).toEqual({
      error: expect.stringContaining('cannot be reached'),
    });
    await client.drain(10);
    expect(await client.check(id)).toEqual({ error: 'the daemon is stopping' });
  });
});

describe('readAnswer', () => {
  test('takes only an answer to the request, in a state the broker names', () => {
    const id = randomUUID();
    expect(readAnswer('{"v":1}', id)).toMatchObject({ error: expect.any(String) });
    expect(readAnswer(JSON.stringify({ v: 1, id: randomUUID(), state: 'pending' }), id)).toEqual({
      error: 'the broker answered with a line that is not the answer to the request',
    });
    expect(readAnswer(JSON.stringify({ v: 1, id, state: 'granted' }), id)).toEqual({
      error: 'the broker answered with a state it does not name',
    });
    expect(readAnswer(JSON.stringify({ v: 1, id, state: 'refused', refusal: 'x' }), id)).toEqual({
      error: 'the broker refused the request without a reason it names',
    });
  });

  test('takes whether the broker read the block of a response it ended back removed', () => {
    const id = randomUUID();
    const endsAt = '2026-12-07T13:30:00.000Z';
    expect(
      readAnswer(JSON.stringify({ v: 1, id, state: 'reverted', endsAt, removed: false }), id),
    ).toEqual({ state: 'reverted', endsAt, removed: false });
    // A field of another form is not taken as removed.
    expect(readAnswer(JSON.stringify({ v: 1, id, state: 'cleared', removed: 'yes' }), id)).toEqual({
      state: 'cleared',
    });
  });

  test('takes that the broker approved a response on its automatic policy, and nothing else as such', () => {
    const id = randomUUID();
    const endsAt = '2026-12-07T13:30:00.000Z';
    expect(
      readAnswer(
        JSON.stringify({ v: 1, id, state: 'applied', endsAt, authorization: 'automatic' }),
        id,
      ),
    ).toEqual({ state: 'applied', endsAt, authorization: 'automatic' });
    expect(
      readAnswer(JSON.stringify({ v: 1, id, state: 'applied', endsAt, authorization: 'root' }), id),
    ).toEqual({ state: 'applied', endsAt });
  });
});
