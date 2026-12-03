import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpClient, McpRequestError } from '../../src/mcp/client.ts';
import { StdioTransport } from '../../src/mcp/stdio.ts';

const FAKE = join(import.meta.dir, 'fake-server.ts');
const opened: StdioTransport[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map((transport) => transport.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-mcp-')));
  dirs.push(dir);
  return dir;
};

const start = (
  scenario: Record<string, unknown> = {},
  options: { env?: Record<string, string>; cwd?: string; command?: string[] } = {},
): StdioTransport => {
  const transport = StdioTransport.start({
    command: options.command ?? [process.execPath, FAKE],
    cwd: options.cwd ?? tmpdir(),
    env: { FAKE_MCP: JSON.stringify(scenario), ...options.env },
  });
  opened.push(transport);
  return transport;
};

const clientOf = (transport: StdioTransport): McpClient =>
  new McpClient('fake', transport, { connectTimeoutMs: 10_000 });

const call = (
  client: McpClient,
  name: string,
  args: Record<string, unknown> = {},
  timeoutMs = 10_000,
) => client.callTool(name, args, { signal: new AbortController().signal, timeoutMs });

const failureOf = async (promise: Promise<unknown>): Promise<McpRequestError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof McpRequestError) return error;
    throw error;
  }
  throw new Error('the request did not fail');
};

const textOf = (response: { result?: Record<string, unknown> }): string =>
  ((response.result?.content as { text: string }[] | undefined) ?? [])[0]?.text ?? '';

const pidOf = (transport: StdioTransport): number =>
  Number(/pid (\d+)/.exec(transport.diagnostics())?.[1] ?? Number.NaN);

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('handshake and listing', () => {
  test('declares no capabilities and lists the tools of every page', async () => {
    const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
    const transport = start({ pages: [[tool('a')], [tool('b')], [tool('c')]] });
    const connection = await clientOf(transport).connect();
    expect(connection.protocolVersion).toBe('2025-11-25');
    expect(connection.tools.map((t) => t.name)).toEqual(['a', 'b', 'c']);
    const initialize = /initialize (.*)/.exec(transport.diagnostics())?.[1] ?? '{}';
    expect(JSON.parse(initialize)).toMatchObject({
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'nullrivet' },
    });
    expect(transport.diagnostics()).toContain('notification notifications/initialized');
  });

  test('accepts the previous revision and refuses an older one', async () => {
    expect((await clientOf(start({ version: '2025-06-18' })).connect()).protocolVersion).toBe(
      '2025-06-18',
    );
    const refused = await failureOf(clientOf(start({ version: '2025-03-26' })).connect());
    expect(refused.message).toContain('the server speaks protocol 2025-03-26');
  });

  test('refuses a server that offers no tools', async () => {
    const refused = await failureOf(clientOf(start({ noTools: true })).connect());
    expect(refused.message).toBe('the server offers no tools');
  });

  test('takes an empty cursor for the end of the listing', async () => {
    const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
    const transport = start({ pages: [[tool('a')], [tool('b')]], emptyLastCursor: true });
    const connection = await clientOf(transport).connect();
    expect(connection.tools.map((t) => t.name)).toEqual(['a', 'b']);
  });

  test('refuses a cursor given twice, too many pages and a tool listed twice', async () => {
    const tool = { name: 'a', inputSchema: { type: 'object' } };
    expect(
      (
        await failureOf(
          clientOf(
            start({ pages: [[tool], [{ ...tool, name: 'b' }]], repeatCursor: true }),
          ).connect(),
        )
      ).message,
    ).toContain('a cursor it returned before');
    const pages = Array.from({ length: 17 }, (_, i) => [{ ...tool, name: `t${i}` }]);
    expect((await failureOf(clientOf(start({ pages })).connect())).message).toContain(
      'more than 16 pages',
    );
    expect(
      (await failureOf(clientOf(start({ pages: [[tool, tool]] })).connect())).message,
    ).toContain('lists the tool a twice');
  });

  test('bounds the bytes of a listing in all, beyond those of each page', async () => {
    const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
    const transport = start({
      pages: Array.from({ length: 4 }, (_, i) => [tool(`t${i}`)]),
      listPadBytes: 3 * 1024 * 1024,
    });
    expect(await failureOf(clientOf(transport).connect())).toMatchObject({
      failure: 'too_large',
      message: 'the listing of the tools is larger than 8 MiB',
    });
  });

  test('keeps only the tools asked for, and still finds one listed twice among the others', async () => {
    const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
    const keep = (name: string) => name === 'b';
    const kept = await new McpClient(
      'fake',
      start({ pages: [[tool('a'), tool('b')], [tool('c')]] }),
      {
        connectTimeoutMs: 10_000,
        keep,
      },
    ).connect();
    expect(kept.tools.map((t) => t.name)).toEqual(['b']);
    const twice = new McpClient('fake', start({ pages: [[tool('a')], [tool('a'), tool('b')]] }), {
      connectTimeoutMs: 10_000,
      keep,
    });
    expect((await failureOf(twice.connect())).message).toContain('lists the tool a twice');
  });

  test('a server that writes something other than JSON-RPC is stopped', async () => {
    const transport = start({ garbage: 'starting up...' });
    const refused = await failureOf(clientOf(transport).connect());
    expect(refused.failure).toBe('result_lost');
    expect(transport.failure()).toContain('the server broke the protocol: not JSON');
  });

  test('a server that exits at once leaves its stderr for the operator', async () => {
    const transport = start({ exitAtStart: true });
    const refused = await failureOf(clientOf(transport).connect());
    expect(['unavailable', 'result_lost']).toContain(refused.failure);
    expect(transport.failure()).toBe('the server exited with code 7');
    expect(transport.diagnostics()).toContain('refusing to start');
  });

  test('a program that cannot start is reported', async () => {
    const transport = start({}, { command: ['/nonexistent/mcp-server'] });
    const refused = await failureOf(clientOf(transport).connect());
    expect(refused.failure).toBe('unavailable');
    expect(transport.failure()).toContain('the server could not start');
  });
});

describe('calls', () => {
  test('a tool call returns the result of the server', async () => {
    const client = clientOf(start());
    await client.connect();
    expect(textOf(await call(client, 'echo', { text: 'hi' }))).toBe('{"text":"hi"}');
  });

  test('the requests of the server are answered, ping alone with a result', async () => {
    const client = clientOf(start());
    await client.connect();
    expect(JSON.parse(textOf(await call(client, 'ask')))).toMatchObject({
      error: { code: -32601 },
    });
    expect(JSON.parse(textOf(await call(client, 'ping')))).toMatchObject({ result: {} });
  });

  test('notifications of the server are dropped', async () => {
    const client = clientOf(start());
    await client.connect();
    expect(textOf(await call(client, 'notify'))).toBe('notified');
    expect(textOf(await call(client, 'echo'))).toBe('{}');
  });

  test('a server starts with only the environment and directory it is given', async () => {
    const cwd = tempDir();
    const client = clientOf(start({}, { cwd, env: { ONLY_THIS: 'yes' } }));
    await client.connect();
    const seen = JSON.parse(textOf(await call(client, 'env')));
    expect(seen.cwd).toBe(cwd);
    expect(seen.env.ONLY_THIS).toBe('yes');
    expect(seen.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  test('an abort sends notifications/cancelled and gives up the call', async () => {
    const transport = start();
    const client = clientOf(transport);
    await client.connect();
    const controller = new AbortController();
    const pending = client.callTool('hang', {}, { signal: controller.signal, timeoutMs: 10_000 });
    setTimeout(() => controller.abort(), 100);
    expect((await failureOf(pending)).failure).toBe('cancelled');
    await Bun.sleep(100);
    expect(transport.diagnostics()).toMatch(/cancelled \d+/);
  });

  test('a time limit sends notifications/cancelled, and a late response is dropped', async () => {
    const transport = start();
    const client = clientOf(transport);
    await client.connect();
    expect((await failureOf(call(client, 'late', { ms: 400 }, 100))).failure).toBe('timeout');
    await Bun.sleep(600);
    expect(transport.failure()).toBeNull();
    expect(textOf(await call(client, 'echo'))).toBe('{}');
    expect(transport.diagnostics()).toMatch(/cancelled \d+/);
  });

  test('a server that breaks the protocol mid-call loses the call and the rest', async () => {
    const client = clientOf(start());
    await client.connect();
    expect((await failureOf(call(client, 'garbage'))).failure).toBe('result_lost');
    expect((await failureOf(call(client, 'echo'))).failure).toBe('unavailable');
  });

  test('a message over 4 MiB stops the server', async () => {
    const transport = start();
    const client = clientOf(transport);
    await client.connect();
    expect((await failureOf(call(client, 'huge'))).failure).toBe('result_lost');
    expect(transport.failure()).toContain('a message larger than 4 MiB');
  });

  test('an answer written just before the server exits still reaches its call', async () => {
    for (let round = 0; round < 5; round += 1) {
      const transport = start();
      const client = clientOf(transport);
      await client.connect();
      expect(textOf(await call(client, 'last'))).toBe('the last words');
      const deadline = Date.now() + 3_000;
      while (transport.failure() === null && Date.now() < deadline) await Bun.sleep(10);
      expect(transport.failure()).toBe('the server exited with code 0');
      expect((await failureOf(call(client, 'echo'))).failure).toBe('unavailable');
    }
  });

  test('a server that dies mid-call may have acted on it; later calls are not sent', async () => {
    const client = clientOf(start());
    await client.connect();
    expect((await failureOf(call(client, 'die'))).failure).toBe('result_lost');
    expect((await failureOf(call(client, 'echo'))).failure).toBe('unavailable');
  });

  test('a call made once the server exited is not sent while its stdout is still open', async () => {
    const transport = start({ holdStdout: true });
    const client = clientOf(transport);
    await client.connect();
    const holder = Number(/holder (\d+)/.exec(transport.diagnostics())?.[1]);
    try {
      const dying = failureOf(call(client, 'die'));
      const server = pidOf(transport);
      while (alive(server)) await Bun.sleep(10);
      // Its exit is handled, and the 2 s the transport gives its stdout to end are far from over.
      await Bun.sleep(100);
      const later = await failureOf(call(client, 'echo'));
      expect(later.failure).toBe('unavailable');
      expect(later.message).toBe('the server exited with code 3');
      expect((await dying).failure).toBe('result_lost');
    } finally {
      process.kill(holder, 'SIGKILL');
    }
  });
});

describe('a server that stops reading its input', () => {
  const request = (
    transport: StdioTransport,
    args: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ) =>
    transport.request(
      'tools/call',
      { name: 'echo', arguments: args },
      {
        timeoutMs: options.timeoutMs ?? 10_000,
        cancellable: true,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
  const MiB = 'x'.repeat(1024 * 1024);

  test('is stopped once more than 4 MiB wait, and the calls never written are reported unsent', async () => {
    const transport = start();
    const client = clientOf(transport);
    await client.connect();
    const blocked = failureOf(call(client, 'block'));
    await Bun.sleep(100);
    const written = failureOf(request(transport, { text: MiB }));
    const waiting = Array.from({ length: 4 }, () => failureOf(request(transport, { text: MiB })));
    expect(transport.failure()).toBe(
      'it stopped reading its input: more than 4 MiB waited to be written',
    );
    expect((await blocked).failure).toBe('result_lost');
    expect((await written).failure).toBe('result_lost');
    for (const failed of await Promise.all(waiting)) expect(failed.failure).toBe('unavailable');
    const pid = pidOf(transport);
    const deadline = Date.now() + 2_000;
    while (alive(pid) && Date.now() < deadline) await Bun.sleep(20);
    expect(alive(pid)).toBe(false);
  });

  test('a call given up before it is written is taken back, and never reaches the server', async () => {
    const transport = start();
    const client = clientOf(transport);
    await client.connect();
    void call(client, 'block', { ms: 1_500 }).catch(() => undefined);
    await Bun.sleep(100);
    void request(transport, { text: MiB }).catch(() => undefined);
    const timedOut = failureOf(request(transport, { n: 1 }, { timeoutMs: 1_000 }));
    const controller = new AbortController();
    const cancelled = failureOf(request(transport, { n: 2 }, { signal: controller.signal }));
    controller.abort();
    expect(await cancelled).toMatchObject({ failure: 'not_sent' });
    expect(await timedOut).toMatchObject({
      failure: 'unavailable',
      message: 'it read none of its input for 1 s; the call was not sent',
    });
    expect(textOf(await call(client, 'echo', { n: 3 }))).toBe('{"n":3}');
    expect(transport.diagnostics()).not.toContain('cancelled');
  });
});

describe('the time of a connection', () => {
  test('counts the handshake and every page of the listing together', async () => {
    const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
    const transport = start({
      pages: Array.from({ length: 6 }, (_, i) => [tool(`t${i}`)]),
      listDelayMs: 300,
    });
    const client = new McpClient('fake', transport, { connectTimeoutMs: 1_000 });
    const startedAt = Date.now();
    const failed = await failureOf(client.connect());
    expect(failed).toMatchObject({
      failure: 'timeout',
      message: 'the handshake and the listing of the tools took more than 1 s',
    });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });
});

describe('close', () => {
  test('is done once every process the server left in its group is gone', async () => {
    const transport = start({ spawnChild: true });
    await clientOf(transport).connect();
    const child = Number(/child (\d+)/.exec(transport.diagnostics())?.[1]);
    expect(alive(child)).toBe(true);
    await transport.close();
    expect(alive(child)).toBe(false);
  });

  test('a server exits when its stdin closes', async () => {
    const transport = start();
    await clientOf(transport).connect();
    const pid = pidOf(transport);
    await transport.close();
    expect(alive(pid)).toBe(false);
    expect(transport.diagnostics()).toContain('stdin closed');
  });

  test('a server that ignores the end of its stdin is terminated', async () => {
    const transport = start({ ignoreEnd: true });
    await clientOf(transport).connect();
    const pid = pidOf(transport);
    const startedAt = Date.now();
    await transport.close();
    expect(alive(pid)).toBe(false);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_900);
  });
});
