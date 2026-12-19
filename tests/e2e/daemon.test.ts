import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import packageJson from '../../package.json' with { type: 'json' };
import type { McpToolDefinition } from '../../src/mcp/client.ts';
import { verifyEvidence } from '../../src/sandbox/evidence-verify.ts';
import { remoteMcpFile, startRemoteMcp } from '../helpers/mcp-http.ts';
import {
  cgroupTestsRun,
  networkTestsRun,
  overlayTestsRun,
  sandboxTestsRun,
} from '../helpers/sandbox.ts';
import {
  type ChatRequest,
  cliCommand,
  type FakeOllama,
  MODEL,
  startFakeOllama,
  toolMessages,
} from './harness.ts';

let server: FakeOllama;
const dirs: string[] = [];
beforeAll(() => {
  server = startFakeOllama();
});
afterAll(() => server.stop());
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A daemon's directory: its configuration, the project its rule works in, and a home.
const setUp = (rule: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-e2e-daemon-')));
  dirs.push(base);
  const project = join(base, 'project');
  const home = join(base, 'home');
  mkdirSync(project);
  mkdirSync(home);
  writeFileSync(join(project, 'notes.txt'), 'project notes\n');
  const config = join(base, 'daemon.json');
  writeFileSync(
    config,
    JSON.stringify({
      budget: { sessionsPerHour: 10, tokensPerHour: 1_000_000 },
      output: './records.jsonl',
      rules: [
        {
          id: 'ssh',
          source: 'sshd',
          preset: 'monitor',
          cwd: './project',
          model: MODEL,
          objective: 'Classify the authentication events in the input.',
          batch: { events: 2, seconds: 60 },
          maxTokens: 200_000,
          ...rule,
        },
      ],
      ...extra,
    }),
    { mode: 0o600 },
  );
  return { base, config, home };
};

const env = (home: string): Record<string, string> => ({
  PATH: process.env.PATH ?? '',
  HOME: home,
  // The security profile reaches the user's service manager by these.
  ...Object.fromEntries(
    ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  ),
  NULLRIVET_OLLAMA_BASE_URL: server.url,
  // Never passed to a task: the daemon gives each only its own family's key.
  OPENAI_API_KEY: 'sk-not-for-the-task',
});

// `stdin` is a pipe left open when undefined, and /dev/null, as a unit gives, when null.
const startDaemon = (
  args: string[],
  home: string,
  stdin?: string | null,
  extraEnv: Record<string, string> = {},
) => {
  const child = Bun.spawn(cliCommand(['--daemon', ...args]), {
    env: { ...env(home), ...extraEnv },
    stdin: stdin === undefined ? 'pipe' : stdin === null ? 'ignore' : Buffer.from(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const finished = (async () => {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    // --check answers in a sentence; a running daemon writes one record per line.
    const records = stdout
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown> & { type: string });
    return { code, stdout, stderr, records };
  })();
  return { child, finished };
};

const events = (lines: Record<string, unknown>[]): string =>
  lines.map((line) => `${JSON.stringify(line)}\n`).join('');

// The daemon runs on Linux only; elsewhere it refuses to start, which the last block tests.
describe.if(process.platform === 'linux')('--daemon --check', () => {
  test('says a configuration is valid, and names the item of one that is not', async () => {
    const { config, home } = setUp();
    const valid = await startDaemon([config, '--check'], home, '').finished;
    expect(valid.code).toBe(0);
    expect(valid.stdout).toContain('is valid: 1 rule(s)');
    const invalid = setUp({ preset: 'auditor' });
    const refused = await startDaemon([invalid.config, '--check'], invalid.home, '').finished;
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('rules[0].preset: must be monitor, defensive or offensive');
  }, 30_000);
});

describe.if(process.platform === 'linux')('--daemon input', () => {
  test('takes a last event without its line break, and counts what no rule takes', async () => {
    const { config, home } = setUp();
    const input = `${JSON.stringify({ source: 'other', data: 1 })}\n${JSON.stringify({ source: 'other', data: 2 })}`;
    const { code, records } = await startDaemon([config], home, input).finished;
    expect(code).toBe(0);
    expect(records.find((record) => record.type === 'stats')).toMatchObject({
      events: { received: 2, dropped: { unrouted: 2 } },
    });
  }, 30_000);
});

describe.if(process.platform === 'linux')('--daemon records', () => {
  test('on SIGHUP, goes on and writes its next records to a new file at their path', async () => {
    const { base, config, home } = setUp();
    const records = join(base, 'records.jsonl');
    const { child, finished } = startDaemon([config], home);
    const until = async (done: () => boolean): Promise<void> => {
      const deadline = Date.now() + 20_000;
      while (!done() && Date.now() < deadline) await Bun.sleep(50);
    };
    await until(
      () => existsSync(records) && readFileSync(records, 'utf8').includes('daemon.started'),
    );
    renameSync(records, `${records}.1`);
    child.kill('SIGHUP');
    await until(() => existsSync(records));
    child.kill('SIGTERM');
    const { code, records: written } = await finished;
    expect(code).toBe(0);
    expect(written.find((record) => record.type === 'daemon.stopping')).toMatchObject({
      reason: 'signal SIGTERM',
    });
    const types = (file: string) =>
      readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(types(`${records}.1`)).toEqual(['daemon.started']);
    expect(types(records)).toEqual(['daemon.stopping', 'stats']);
  }, 30_000);

  test('refuses to start while another daemon keeps the same hourly budget', async () => {
    const { config, home } = setUp(
      {},
      { budget: { sessionsPerHour: 10, tokensPerHour: 1_000_000, file: './budget.json' } },
    );
    const first = startDaemon([config], home);
    const deadline = Date.now() + 20_000;
    while (!existsSync(join(config, '..', 'budget.json.lock')) && Date.now() < deadline)
      await Bun.sleep(50);
    await Bun.sleep(200);
    const second = await startDaemon([config], home, events([{ source: 'other', data: 1 }]))
      .finished;
    expect(second.stderr).toContain('another daemon keeps its hourly budget in');
    expect(second.code).toBe(1);
    first.child.kill('SIGTERM');
    expect((await first.finished).code).toBe(0);
  }, 30_000);

  test('refuses to run as a systemd service without a budget file, which each restart would begin again', async () => {
    const unit = { INVOCATION_ID: '0123456789abcdef0123456789abcdef' };
    const { config, home } = setUp();
    for (const args of [[config], [config, '--check']]) {
      const refused = await startDaemon(args, home, '', unit).finished;
      expect(refused.stderr).toContain(
        'budget.file: is required when systemd runs the daemon, which INVOCATION_ID says',
      );
      expect(refused.code).toBe(2);
    }
    expect((await startDaemon([config, '--check'], home, '').finished).code).toBe(0);
    const kept = setUp(
      {},
      { budget: { sessionsPerHour: 10, tokensPerHour: 1_000_000, file: './budget.json' } },
    );
    expect((await startDaemon([kept.config, '--check'], kept.home, '', unit).finished).code).toBe(
      0,
    );
  });
});

describe.if(sandboxTestsRun)('--daemon with a monitor rule', () => {
  test('runs a task for a batch of events, records its findings, and ends when its input does', async () => {
    const { base, config, home } = setUp();
    const finding = {
      title: 'Repeated authentication failures',
      severity: 'medium',
      category: 'authentication',
      summary: 'Two failures for root from 10.0.0.7.',
    };
    server.handle((request: ChatRequest) =>
      toolMessages(request).length === 0
        ? { toolCalls: [{ name: 'report_finding', args: finding }] }
        : { text: 'Two failed logins for root; recorded.' },
    );
    const before = server.requests.length;
    const { finished } = startDaemon(
      [config],
      home,
      events([
        {
          source: 'sshd',
          key: 'root',
          severity: 'high',
          data: 'Failed password for root from 10.0.0.7',
        },
        { source: 'other', data: 'no rule takes this' },
        { source: 'sshd', data: 'Failed password for root from 10.0.0.7' },
      ]),
    );
    const { code, records } = await finished;
    expect(code).toBe(0);
    expect(records.map((record) => record.type)).toEqual([
      'daemon.started',
      'input.closed',
      'session',
      'daemon.stopping',
      'events.dropped',
      'stats',
    ]);
    const session = records.find((record) => record.type === 'session');
    expect(session).toMatchObject({
      rule: 'ssh',
      events: 2,
      exit: 0,
      reason: 'done',
      report: 'Two failed logins for root; recorded.',
      // The model said medium; the shim said high.
      findings: [
        expect.objectContaining({
          modelSeverity: 'medium',
          sourceSeverity: 'high',
          severity: 'high',
        }),
      ],
    });
    expect(records.find((record) => record.type === 'events.dropped')).toMatchObject({
      unrouted: 1,
    });
    // The task ran unattended in its preset, with the events as data after the objective.
    const request = server.requests[before];
    expect(String(request?.messages[0]?.content)).toContain('# Preset: monitor');
    const task = String(request?.messages[1]?.content);
    expect(task).toStartWith('Classify the authentication events in the input.');
    expect(task.indexOf('<input fence=')).toBeLessThan(task.indexOf('Failed password for root'));
    // The file holds the same records as stdout.
    const file = readFileSync(join(base, 'records.jsonl'), 'utf8').trim().split('\n');
    expect(file.map((line) => (JSON.parse(line) as { type: string }).type)).toEqual(
      records.map((record) => record.type),
    );
  }, 60_000);

  test("a task reaches none of the daemon's secrets, files or records, and cannot change its project", async () => {
    const { base, config, home } = setUp({ preset: 'defensive' });
    const runtime = process.env.XDG_RUNTIME_DIR ?? '/run';
    let probe = '';
    server.handle((request: ChatRequest) => {
      if (toolMessages(request).length > 0) return { text: 'done' };
      return { toolCalls: [{ name: 'bash', args: { command: probe } }] };
    });
    const { child, finished } = startDaemon([config], home);
    // The daemon's own process, its configuration, its records and the runtime directory where
    // its socket will live, then a write to the project.
    probe = [
      `cat /proc/${child.pid}/environ`,
      `cat ${config}`,
      `cat ${join(base, 'records.jsonl')}`,
      `ls ${runtime}`,
      'echo changed > notes.txt',
      'cat notes.txt',
      'env',
    ]
      .map((command) => `${command} 2>&1`)
      .join('; ');
    const before = server.requests.length;
    const stdin = child.stdin as Bun.FileSink;
    stdin.write(
      events([
        { source: 'sshd', data: 'a' },
        { source: 'sshd', data: 'b' },
      ]),
    );
    stdin.end();
    const { code, records } = await finished;
    expect(code).toBe(0);
    expect(records.find((record) => record.type === 'session')).toMatchObject({ reason: 'done' });
    const result = toolMessages(server.requests.at(-1))
      .map((m) => m.content)
      .join('\n');
    expect(server.requests.length).toBeGreaterThan(before);
    expect(result).toContain('No such file');
    expect(result).not.toContain('sk-not-for-the-task');
    expect(result).not.toContain('tokensPerHour');
    expect(result).not.toContain('daemon.started');
    expect(result).toContain('Read-only file system');
    expect(result).toContain('project notes');
    expect(readFileSync(join(base, 'project', 'notes.txt'), 'utf8')).toBe('project notes\n');
  }, 60_000);

  test('keeps its hourly budget across a restart in its budget file', async () => {
    const { base, config, home } = setUp(
      {},
      { budget: { sessionsPerHour: 1, tokensPerHour: 1_000_000, file: './budget.json' } },
    );
    server.handle(() => ({ text: 'Nothing to record.' }));
    const failures = events([
      { source: 'sshd', data: 'Failed password for root' },
      { source: 'sshd', data: 'Failed password for admin' },
    ]);
    const first = await startDaemon([config], home, failures).finished;
    expect(first.code).toBe(0);
    expect(first.records.filter((record) => record.type === 'session')).toHaveLength(1);
    expect(statSync(join(base, 'budget.json')).mode & 0o777).toBe(0o600);
    // Started again within the hour, the daemon holds the session the hour has no room for.
    const { child, finished } = startDaemon([config], home);
    const stdin = child.stdin as Bun.FileSink;
    stdin.write(failures);
    stdin.flush();
    const deadline = Date.now() + 20_000;
    const held = () =>
      readFileSync(join(base, 'records.jsonl'), 'utf8').includes('budget.exceeded');
    while (!held() && Date.now() < deadline) await Bun.sleep(50);
    child.kill('SIGTERM');
    const second = await finished;
    expect(second.code).toBe(0);
    expect(second.records.find((record) => record.type === 'budget.exceeded')).toMatchObject({
      sessions: 1,
    });
    expect(second.records.filter((record) => record.type === 'session')).toHaveLength(0);
  }, 60_000);

  test('when stopped by a signal, cancels its sessions and drains', async () => {
    const { config, home } = setUp({ batch: { events: 1, seconds: 60 } });
    let answer: (() => void) | null = null;
    server.handle(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ text: 'late' });
        }),
    );
    const { child, finished } = startDaemon([config], home);
    const stdin = child.stdin as Bun.FileSink;
    stdin.write(events([{ source: 'sshd', data: 'Failed password for root' }]));
    stdin.flush();
    const deadline = Date.now() + 20_000;
    while (answer === null && Date.now() < deadline) await Bun.sleep(50);
    expect(answer).not.toBeNull();
    child.kill('SIGTERM');
    const { code, records } = await finished;
    (answer as unknown as () => void)();
    expect(code).toBe(0);
    expect(records.find((record) => record.type === 'daemon.stopping')).toMatchObject({
      reason: 'signal SIGTERM',
    });
    expect(records.find((record) => record.type === 'session')).toMatchObject({
      failure: 'cancelled',
      reason: 'aborted',
    });
  }, 60_000);
});

// Receivers of notifications on this host, and a port nothing listens on.
const receivers: { stop: (force?: boolean) => unknown }[] = [];
afterEach(() => {
  for (const receiver of receivers.splice(0)) receiver.stop(true);
});

// `answerAfterMs`: how long each request waits for its answer.
const receiver = (answerAfterMs = 0) => {
  const received: { path: string; headers: Headers; body: string }[] = [];
  const listening = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      received.push({
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: await request.text(),
      });
      if (answerAfterMs > 0) await Bun.sleep(answerAfterMs);
      return new Response(JSON.stringify({ ok: true }));
    },
  });
  receivers.push(listening);
  return { url: `http://127.0.0.1:${listening.port}/`, received };
};

const closedPort = (): string => {
  const listening = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const url = `http://127.0.0.1:${listening.port}/`;
  listening.stop(true);
  return url;
};

const CHANNEL_ENV = {
  SIEM_HMAC: 'siem-hmac-key-of-the-test',
  NTFY_TOKEN: 'tk_ntfy_token_of_the_test',
  TELEGRAM_BOT_TOKEN: '123456:telegram-token-of-the-test',
};

const channelsOf = (urls: { siem: string; phone: string; tg: string; gone: string }) => [
  { id: 'siem', type: 'webhook', url: `${urls.siem}in`, secretEnv: 'SIEM_HMAC' },
  { id: 'phone', type: 'ntfy', url: `${urls.phone}alerts`, tokenEnv: 'NTFY_TOKEN' },
  { id: 'tg', type: 'telegram', url: urls.tg, tokenEnv: 'TELEGRAM_BOT_TOKEN', chat: '-100123' },
  { id: 'gone', type: 'webhook', url: urls.gone, secretEnv: 'SIEM_HMAC' },
];

describe.if(sandboxTestsRun)('--daemon with an MCP server', () => {
  test("a defensive rule's tasks call its read tools with the rule's credential, up to their limit", async () => {
    const tools: McpToolDefinition[] = [
      { name: 'echo', inputSchema: { type: 'object' } },
      { name: 'update', inputSchema: { type: 'object' } },
    ];
    const remote = startRemoteMcp(tools);
    try {
      const { base, config, home } = setUp({
        preset: 'defensive',
        mcp: { file: './mcp.json', maxCalls: 2 },
      });
      remoteMcpFile(base, remote, tools, ['inspect']);
      const token = 'token-of-the-daemon-rule-1';
      const probe = [
        `token=$(echo ${Buffer.from(token).toString('base64')} | base64 -d)`,
        'env | grep -c "$token"',
        'grep -l "$token" /proc/*/environ 2>/dev/null | wc -l',
      ].join('; ');
      server.handle((request: ChatRequest) =>
        toolMessages(request).length === 0
          ? {
              toolCalls: [
                { name: 'mcp__remote__echo', args: { n: 1 } },
                { name: 'mcp__remote__echo', args: { n: 2 } },
                { name: 'mcp__remote__echo', args: { n: 3 } },
                { name: 'bash', args: { command: probe } },
              ],
            }
          : { text: 'looked up' },
      );
      const before = server.requests.length;
      const { finished } = startDaemon(
        [config],
        home,
        events([
          { source: 'sshd', data: 'a' },
          { source: 'sshd', data: 'b' },
        ]),
        { MCP_TOKEN: token },
      );
      const { code, records } = await finished;
      expect(code).toBe(0);
      // The record counts the calls, without their arguments.
      expect(records.find((record) => record.type === 'session')).toMatchObject({
        rule: 'ssh',
        reason: 'done',
        mcp: { calls: 3, charged: 2, failed: 0, limited: 1, servers: ['remote'] },
      });
      const first = server.requests[before];
      expect(String(first?.messages[0]?.content)).toContain('# Preset: defensive');
      const offered = (first?.tools ?? []).map((tool) => tool.function.name);
      expect(offered).toContain('mcp__remote__echo');
      expect(offered).not.toContain('mcp__remote__update');
      // Two calls reached the server with the rule's credential; the third was over the limit.
      expect(remote.called).toEqual(['echo', 'echo']);
      expect(remote.authorizations).toEqual([`Bearer ${token}`, `Bearer ${token}`]);
      const results = toolMessages(server.requests[before + 1]).map((m) => String(m.content));
      expect(results.filter((result) => result.includes('[mcp.limit]'))).toHaveLength(1);
      // In the sandbox, the credential is in no environment.
      expect(results.at(-1)?.split('\n').slice(0, 2)).toEqual(['0', '0']);
    } finally {
      remote.stop();
    }
  }, 60_000);
});

describe.if(process.platform === 'linux')('--daemon with an MCP file that changes', () => {
  test('starts no session once the file differs from the one it validated', async () => {
    const tools: McpToolDefinition[] = [{ name: 'echo', inputSchema: { type: 'object' } }];
    const remote = startRemoteMcp(tools);
    try {
      const { base, config, home } = setUp({ preset: 'defensive', mcp: { file: './mcp.json' } });
      const file = remoteMcpFile(base, remote, tools, ['inspect']);
      server.handle(() => ({ text: 'never' }));
      const before = server.requests.length;
      const { child, finished } = startDaemon([config], home, undefined, {
        MCP_TOKEN: 'token-of-the-changed-rule',
      });
      // The file is changed once the daemon has read it, which daemon.started follows.
      const records = join(base, 'records.jsonl');
      const started = () =>
        existsSync(records) && readFileSync(records, 'utf8').includes('daemon.started');
      const deadline = Date.now() + 20_000;
      while (!started() && Date.now() < deadline) await Bun.sleep(50);
      if (!started()) throw new Error('the daemon did not record daemon.started within 20 s');
      writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);
      const stdin = child.stdin as Bun.FileSink;
      stdin.write(
        events([
          { source: 'sshd', data: 'a' },
          { source: 'sshd', data: 'b' },
        ]),
      );
      stdin.end();
      const { code, records: written } = await finished;
      expect(code).toBe(0);
      expect(written.find((record) => record.type === 'session')).toMatchObject({
        failure: 'unsafe',
        problem: `the MCP file ${file} changed since the daemon read it; restart the daemon to take the new one`,
      });
      expect(server.requests.length).toBe(before);
    } finally {
      remote.stop();
    }
  }, 60_000);
});

describe.if(process.platform === 'linux')('--daemon --test-notifications', () => {
  test('sends a test notification to each channel, and fails when one was not delivered', async () => {
    const siem = receiver();
    const phone = receiver();
    const tg = receiver();
    const { config, home } = setUp(
      {},
      {
        notifications: {
          channels: channelsOf({
            siem: siem.url,
            phone: phone.url,
            tg: tg.url,
            gone: closedPort(),
          }),
          routes: [{ events: ['finding'], channels: ['siem'] }],
        },
      },
    );
    const { code, stdout } = await startDaemon(
      [config, '--test-notifications'],
      home,
      '',
      CHANNEL_ENV,
    ).finished;
    expect(code).toBe(1);
    expect(stdout).toContain('channel siem (webhook): delivered');
    expect(stdout).toContain('channel phone (ntfy): delivered');
    expect(stdout).toContain('channel tg (telegram): delivered');
    expect(stdout).toContain('channel gone (webhook): not delivered: the request failed');
    expect([siem, phone, tg].map((channel) => channel.received.length)).toEqual([1, 1, 1]);
    expect(stdout).not.toContain('telegram-token-of-the-test');
  }, 30_000);

  test("sends a test beat to the heartbeat's check, and fails when it was not taken", async () => {
    const check = receiver();
    const run = (url: string) => {
      const { config, home } = setUp(
        {},
        { heartbeat: { urlEnv: 'HEARTBEAT_URL', secretEnv: 'SIEM_HMAC' } },
      );
      return startDaemon([config, '--test-notifications'], home, '', {
        ...CHANNEL_ENV,
        HEARTBEAT_URL: url,
      }).finished;
    };
    const taken = await run(`${check.url}ping/id-of-the-check`);
    expect(taken.code).toBe(0);
    expect(taken.stdout).toBe('heartbeat: delivered\n');
    expect(check.received.map((request) => request.path)).toEqual(['/ping/id-of-the-check']);
    expect(JSON.parse(check.received[0]?.body ?? '')).toMatchObject({
      v: 1,
      type: 'heartbeat',
      test: true,
    });
    const lost = await run(`${closedPort()}ping/id-of-the-check`);
    expect(lost.code).toBe(1);
    expect(lost.stdout).toStartWith('heartbeat: not delivered: the request failed');
    expect(lost.stdout).not.toContain('id-of-the-check');
  }, 30_000);

  test('refuses a channel whose variable is not set, without starting', async () => {
    const { config, home } = setUp(
      {},
      {
        notifications: {
          channels: [{ id: 'tg', type: 'telegram', tokenEnv: 'TELEGRAM_BOT_TOKEN', chat: '-1' }],
          routes: [{ events: ['finding'], channels: ['tg'] }],
        },
      },
    );
    const { code, stderr } = await startDaemon([config, '--check'], home, '').finished;
    expect(code).toBe(2);
    expect(stderr).toContain(
      'notifications.channels[0].tokenEnv: the variable TELEGRAM_BOT_TOKEN is not set',
    );
  }, 30_000);
});

describe.if(sandboxTestsRun)('--daemon notifications', () => {
  test('sends a high finding to its three channels, and tells only a channel that is down as failed', async () => {
    const siem = receiver();
    const phone = receiver();
    const tg = receiver();
    const { config, home } = setUp(
      {},
      {
        notifications: {
          channels: channelsOf({
            siem: siem.url,
            phone: phone.url,
            tg: tg.url,
            gone: closedPort(),
          }),
          routes: [
            { events: ['finding'], minSeverity: 'high', channels: ['siem', 'phone', 'tg', 'gone'] },
          ],
        },
      },
    );
    const title = 'Repeated failures, see https://evil.example @everyone';
    server.handle((request: ChatRequest) =>
      toolMessages(request).length === 0
        ? {
            toolCalls: [
              {
                name: 'report_finding',
                args: {
                  title,
                  severity: 'high',
                  category: 'authentication',
                  summary: 'The summary stays in the record.',
                },
              },
            ],
          }
        : { text: 'Recorded.' },
    );
    const { code, records } = await startDaemon(
      [config],
      home,
      events([{ source: 'sshd', key: 'root', data: 'Failed password for root' }]),
      CHANNEL_ENV,
    ).finished;
    expect(code).toBe(0);
    const session = records.find((record) => record.type === 'session') as unknown as {
      id: string;
    };
    for (const channel of [siem, phone, tg]) {
      expect(channel.received).toHaveLength(1);
      const text = channel.received[0]?.body ?? '';
      // The title only, made plain; the summary stays in the record.
      expect(text).toContain('Repeated failures, see hxxps://evil[.]example \uff20everyone');
      expect(text).not.toContain('The summary stays in the record.');
      expect(text).toContain(session.id);
    }
    expect(tg.received[0]?.path).toBe(`/bot${CHANNEL_ENV.TELEGRAM_BOT_TOKEN}/sendMessage`);
    expect(JSON.parse(phone.received[0]?.body ?? '{}')).toMatchObject({
      topic: 'alerts',
      priority: 4,
    });
    const failed = records.filter((record) => record.type === 'notification.failed');
    expect(failed).toEqual([
      expect.objectContaining({ channel: 'gone', kind: 'finding', rule: 'ssh' }),
    ]);
    expect(JSON.stringify(failed)).not.toContain('127.0.0.1');
    expect(records.find((record) => record.type === 'stats')).toMatchObject({
      notifications: {
        channels: {
          siem: { sent: 1, failed: 0 },
          phone: { sent: 1, failed: 0 },
          tg: { sent: 1, failed: 0 },
          gone: { sent: 0, failed: 1 },
        },
      },
    });
  }, 60_000);
});

const waitFor = async (done: () => boolean, ms = 30_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(50);
  }
};

describe.if(process.platform === 'linux')('--daemon without an input', () => {
  test('refuses to start with stdin at /dev/null and neither a socket nor a periodic rule', async () => {
    const { config, home } = setUp();
    const { code, stderr } = await startDaemon([config], home, null).finished;
    expect(code).toBe(2);
    expect(stderr).toContain('the daemon has no input');
  }, 30_000);
});

describe.if(process.platform === 'linux')('--daemon inputs', () => {
  const started = async (base: string) => {
    const recordsFile = join(base, 'records.jsonl');
    await waitFor(
      () => existsSync(recordsFile) && readFileSync(recordsFile, 'utf8').includes('daemon.started'),
    );
  };

  test('with a periodic rule alone and stdin at /dev/null, runs until it is stopped', async () => {
    const { base, config, home } = setUp({ source: undefined, batch: undefined, every: '24h' });
    const { child, finished } = startDaemon([config], home, null);
    await started(base);
    await Bun.sleep(1_000);
    expect(child.exitCode).toBeNull();
    child.kill('SIGTERM');
    const { code, records } = await finished;
    expect(code).toBe(0);
    expect(records.find((record) => record.type === 'daemon.started')).toMatchObject({
      inputs: [],
    });
    expect(records.find((record) => record.type === 'daemon.stopping')).toMatchObject({
      reason: 'signal SIGTERM',
    });
  }, 30_000);

  test('goes on reading its socket when stdin ends, telling which input closed', async () => {
    const { base, config, home } = setUp({}, { socket: './run/daemon.sock' });
    // A pipe closed at once: an empty buffer would be /dev/null to the daemon, no input.
    const { child, finished } = startDaemon([config], home);
    (child.stdin as Bun.FileSink).end();
    await started(base);
    await waitFor(() => readFileSync(join(base, 'records.jsonl'), 'utf8').includes('input.closed'));
    await Bun.sleep(500);
    expect(child.exitCode).toBeNull();
    child.kill('SIGTERM');
    const { code, records } = await finished;
    expect(code).toBe(0);
    expect(records.filter((record) => record.type === 'input.closed')).toEqual([
      { v: 1, type: 'input.closed', input: 'stdin' },
    ]);
  }, 30_000);

  test('drains, and exits with 1, when its socket cannot be removed at the end', async () => {
    const { base, config, home } = setUp({}, { socket: './run/daemon.sock' });
    const { child, finished } = startDaemon([config], home, null);
    await started(base);
    // The socket's directory can no longer be read: its removal fails.
    chmodSync(join(base, 'run'), 0o000);
    try {
      child.kill('SIGTERM');
      const { code, stderr, records } = await finished;
      expect(code).toBe(1);
      expect(stderr).toContain('could not be closed');
      // The drain went on past it, to the last records.
      expect(records.map((record) => record.type).slice(-2)).toEqual(['daemon.stopping', 'stats']);
    } finally {
      chmodSync(join(base, 'run'), 0o700);
    }
  }, 30_000);

  test('exits with 1 when its socket cannot be opened, leaving what is at its path', async () => {
    const { base, config, home } = setUp({}, { socket: './run/daemon.sock' });
    mkdirSync(join(base, 'run'), { mode: 0o700 });
    writeFileSync(join(base, 'run', 'daemon.sock'), 'not a socket');
    const { code, stderr } = await startDaemon([config], home, null).finished;
    expect(code).toBe(1);
    expect(stderr).toContain('is not a socket; the daemon removes only a socket it left');
    expect(readFileSync(join(base, 'run', 'daemon.sock'), 'utf8')).toBe('not a socket');
  }, 30_000);
});

describe.if(process.platform === 'linux')('--daemon heartbeat', () => {
  const KEY = 'heartbeat-hmac-key-of-the-test';
  const recordsOf = (base: string) => join(base, 'records.jsonl');

  test("beats while it runs, signed, with the runtime's facts", async () => {
    const check = receiver();
    const { config, home } = setUp(
      { source: undefined, batch: undefined, every: '24h' },
      { heartbeat: { urlEnv: 'HEARTBEAT_URL', secretEnv: 'HEARTBEAT_HMAC', intervalSeconds: 30 } },
    );
    const { child, finished } = startDaemon([config], home, null, {
      HEARTBEAT_URL: `${check.url}ping/id-of-the-check`,
      HEARTBEAT_HMAC: KEY,
    });
    await waitFor(() => check.received.length === 1);
    child.kill('SIGTERM');
    const { code, records } = await finished;
    expect(code).toBe(0);
    const beat = check.received[0] as (typeof check.received)[number];
    expect(beat.path).toBe('/ping/id-of-the-check');
    const body = JSON.parse(beat.body);
    expect(body).toMatchObject({
      v: 1,
      type: 'heartbeat',
      uptimeSeconds: expect.any(Number),
      version: expect.any(String),
      sessions: { running: 0, queued: 0, started: 0, failed: 0 },
      events: { dropped: 0 },
    });
    // Without channels, there is no count of failed notifications.
    expect(body.notifications).toBeUndefined();
    const timestamp = beat.headers.get('x-nullrivet-timestamp');
    expect(beat.headers.get('x-nullrivet-delivery')).toBe(body.id);
    expect(beat.headers.get('x-nullrivet-signature')).toBe(
      `sha256=${createHmac('sha256', KEY).update(`${timestamp}.${beat.body}`).digest('hex')}`,
    );
    expect(records.filter((record) => record.type.startsWith('heartbeat.'))).toEqual([]);
    // The beat counts as sent once the daemon has its answer, which nothing it writes tells: the
    // stop can come first and end it, uncounted and not told as failed.
    const beats = records.find((record) => record.type === 'stats')?.heartbeat as
      | { sent: number; failed: number; withheld: number }
      | undefined;
    expect(beats).toEqual({ sent: expect.any(Number), failed: 0, withheld: 0 });
    expect([0, 1]).toContain(beats?.sent ?? -1);
  }, 30_000);

  test('withholds its beat once an input closed, and tells why', async () => {
    const check = receiver();
    const { base, config, home } = setUp(
      {},
      {
        socket: './run/daemon.sock',
        heartbeat: { urlEnv: 'HEARTBEAT_URL', intervalSeconds: 30 },
      },
    );
    // stdin ends before the first beat is due, a second after the start.
    const { child, finished } = startDaemon([config], home, undefined, {
      HEARTBEAT_URL: check.url,
    });
    (child.stdin as Bun.FileSink).end();
    await waitFor(
      () =>
        existsSync(recordsOf(base)) &&
        readFileSync(recordsOf(base), 'utf8').includes('heartbeat.withheld'),
    );
    child.kill('SIGTERM');
    const { code, records } = await finished;
    expect(code).toBe(0);
    expect(check.received).toEqual([]);
    expect(records.filter((record) => record.type === 'heartbeat.withheld')).toEqual([
      { v: 1, type: 'heartbeat.withheld', reason: 'the input stdin closed' },
    ]);
    expect(records.find((record) => record.type === 'stats')).toMatchObject({
      heartbeat: { sent: 0, failed: 0, withheld: 1 },
    });
  }, 30_000);
});

describe.if(process.platform === 'linux')('--daemon telemetry', () => {
  const TOKEN = 'otlp-e2e-token-0123';
  const telemetry = {
    endpointEnv: 'OTLP_ENDPOINT',
    timeoutSeconds: 2,
    headers: { Authorization: { scheme: 'Bearer', valueEnv: 'OTLP_TOKEN' } },
    metrics: { intervalSeconds: 10 },
    resource: { 'deployment.environment.name': 'e2e-environment' },
  };

  test('says in --check that it exports its metrics', async () => {
    const { config, home } = setUp({}, { telemetry });
    const { code, stdout } = await startDaemon([config, '--check'], home, '', {
      OTLP_ENDPOINT: 'https://otel.example',
      OTLP_TOKEN: TOKEN,
    }).finished;
    expect(code).toBe(0);
    expect(stdout).toContain('metrics exported every 10 s over http/protobuf');
    expect(stdout).not.toContain(TOKEN);
    const variables = { OTLP_ENDPOINT: 'https://otel.example', OTLP_TOKEN: TOKEN };
    const { metrics: _metrics, ...traced } = telemetry;
    for (const [given, said] of [
      [
        { ...traced, traces: { sampleRate: 0.1 } },
        'traces of 10% of the sessions over http/protobuf',
      ],
      [
        { ...telemetry, traces: {} },
        'metrics exported every 10 s and traces of 100% of the sessions over http/protobuf',
      ],
    ] as const) {
      const other = setUp({}, { telemetry: given });
      const checked = await startDaemon([other.config, '--check'], other.home, '', variables)
        .finished;
      expect(checked.code).toBe(0);
      expect(checked.stdout).toContain(said);
    }
  }, 30_000);

  // An OTLP receiver: each request kept, and answered as the test sets, a full success by default.
  const collectors: { stop: (force?: boolean) => unknown }[] = [];
  afterAll(() => {
    for (const collector of collectors) collector.stop(true);
  });
  const otlpReceiver = (
    answer: () => Response = () =>
      new Response(new Uint8Array(), { headers: { 'content-type': 'application/x-protobuf' } }),
  ) => {
    const received: { path: string; headers: Headers; body: string }[] = [];
    const listening = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        received.push({
          path: new URL(request.url).pathname,
          headers: request.headers,
          body: await request.text(),
        });
        return answer();
      },
    });
    collectors.push(listening);
    return { url: `http://127.0.0.1:${listening.port}/`, received };
  };

  test('exports its metrics at its end, with its headers, and counts the export in its last stats', async () => {
    const collector = otlpReceiver();
    const { config, home } = setUp({}, { telemetry });
    const { code, records, stderr } = await startDaemon(
      [config],
      home,
      events([{ source: 'other', data: 1 }]),
      { OTLP_ENDPOINT: collector.url, OTLP_TOKEN: TOKEN },
    ).finished;
    expect(code).toBe(0);
    expect(collector.received).toHaveLength(1);
    const [request] = collector.received;
    expect(request?.path).toBe('/v1/metrics');
    expect(request?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(request?.headers.get('content-type')).toBe('application/x-protobuf');
    // The strings of a protobuf body are its bytes as they are.
    expect(request?.body).toContain('nullrivet.daemon.events.received');
    expect(request?.body).toContain(packageJson.version);
    expect(request?.body).toContain('e2e-environment');
    expect(records.filter((record) => record.type.startsWith('telemetry.'))).toEqual([]);
    expect(records.find((record) => record.type === 'stats')).toMatchObject({
      telemetry: { metrics: { exported: 1, failed: 0, invalid: 0, rejected: 0 } },
    });
    expect(`${stderr}${JSON.stringify(records)}`).not.toContain(TOKEN);
  }, 30_000);

  test('takes a page that answers 200 for no export, and writes no text of it', async () => {
    // A portal in front of the receiver: its page echoes the credential it was sent.
    const portal = otlpReceiver(
      () =>
        new Response(`<html>login, Bearer ${TOKEN}</html>`, {
          headers: { 'content-type': 'text/html' },
        }),
    );
    const { config, home } = setUp({}, { telemetry });
    const { code, records, stderr } = await startDaemon(
      [config],
      home,
      events([{ source: 'other', data: 1 }]),
      { OTLP_ENDPOINT: portal.url, OTLP_TOKEN: TOKEN },
    ).finished;
    expect(code).toBe(0);
    expect(portal.received).toHaveLength(1);
    expect(records.filter((record) => record.type.startsWith('telemetry.'))).toEqual([
      {
        v: 1,
        type: 'telemetry.failed',
        signal: 'metrics',
        error: 'an answer that is not application/x-protobuf',
      },
    ]);
    expect(records.find((record) => record.type === 'stats')).toMatchObject({
      telemetry: { metrics: { exported: 0, failed: 0, invalid: 1 } },
    });
    expect(`${stderr}${JSON.stringify(records)}`).not.toContain(TOKEN);
  }, 30_000);

  test.if(sandboxTestsRun)(
    "exports each session's trace, whose id its record holds, and nothing the events or the model wrote",
    async () => {
      const collector = otlpReceiver(() => Response.json({}));
      const finding = {
        title: 'MARKER-title',
        severity: 'medium',
        category: 'authentication',
        summary: 'MARKER-finding of the model.',
      };
      server.handle((request: ChatRequest) =>
        toolMessages(request).length === 0
          ? { toolCalls: [{ name: 'report_finding', args: finding }] }
          : { text: 'MARKER-report of the model.' },
      );
      const siem = receiver();
      const { config, home } = setUp(
        {},
        {
          telemetry: { ...telemetry, protocol: 'http/json', traces: {} },
          notifications: {
            channels: [{ id: 'siem', type: 'webhook', url: siem.url, secretEnv: 'SIEM_HMAC' }],
            routes: [{ events: ['finding'], channels: ['siem'] }],
          },
        },
      );
      const { code, records } = await startDaemon(
        [config],
        home,
        events([
          { source: 'sshd', data: 'MARKER-event Failed password for root from 10.9.9.9' },
          { source: 'sshd', data: 'MARKER-event again' },
        ]),
        { OTLP_ENDPOINT: collector.url, OTLP_TOKEN: TOKEN, SIEM_HMAC: CHANNEL_ENV.SIEM_HMAC },
      ).finished;
      expect(code).toBe(0);
      const session = records.find((record) => record.type === 'session');
      expect(session).toMatchObject({ reason: 'done', findings: [{ severity: 'medium' }] });
      const traced = collector.received.filter((request) => request.path === '/v1/traces');
      const spans = traced.flatMap((request) =>
        (
          JSON.parse(request.body) as {
            resourceSpans: {
              scopeSpans: { spans: { traceId: string; name: string; status?: unknown }[] }[];
            }[];
          }
        ).resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)),
      );
      // The verification of the evidence log has a span when the task kept a log.
      const verified = session?.evidence !== null && session?.evidence !== undefined;
      const names = [
        // The request that called the tool, and the one that wrote the report.
        'chat qwen2.5-coder:7b',
        'chat qwen2.5-coder:7b',
        'execute_tool report_finding',
        'invoke_agent ssh',
        'nullrivet.batch.window',
        ...(verified ? ['nullrivet.evidence.verify'] : []),
        // The finding's notification, delivered to the channel after the session's end.
        'nullrivet.notification.send',
        'nullrivet.queue.wait',
        'nullrivet.session',
        'nullrivet.session.check',
        'nullrivet.task.start',
      ];
      expect(spans.map((span) => span.name).sort()).toEqual(names);
      const traceId = String(session?.traceId);
      expect(traceId).toMatch(/^[0-9a-f]{32}$/);
      for (const span of spans) expect(span.traceId).toBe(traceId);
      const sent = traced.map((request) => request.body).join('\n');
      for (const kept of ['MARKER', '10.9.9.9', TOKEN, String(session?.id)]) {
        expect(sent).not.toContain(kept);
      }
      // The channel was given the finding's title; the trace, none of it.
      expect(siem.received.map((request) => JSON.parse(request.body).title)).toEqual([
        'MARKER-title',
      ]);
      expect(sent).not.toContain(CHANNEL_ENV.SIEM_HMAC);
      const metrics = collector.received.find((request) => request.path === '/v1/metrics');
      expect(metrics?.body).toContain('nullrivet.daemon.tool.calls');
      expect(metrics?.body).toContain('nullrivet.daemon.model.duration');
      expect(metrics?.body).toContain('nullrivet.daemon.model.tokens');
      expect(metrics?.body).toContain('nullrivet.daemon.task.startup');
      expect(metrics?.body).not.toContain('MARKER');
      expect(records.find((record) => record.type === 'stats')).toMatchObject({
        telemetry: {
          metrics: { exported: 1, failed: 0 },
          traces: {
            failed: 0,
            spans: { created: names.length, exported: names.length, dropped: 0 },
          },
        },
      });
    },
    60_000,
  );

  test('a receiver that does not answer holds back neither the heartbeat nor the stop past its time', async () => {
    const silent = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: { data: () => undefined },
    });
    const check = receiver();
    const endpoint = `127.0.0.1:${silent.port}`;
    try {
      const { config, home } = setUp(
        { source: undefined, batch: undefined, every: '24h' },
        {
          telemetry: { ...telemetry, traces: {} },
          heartbeat: { urlEnv: 'HEARTBEAT_URL', intervalSeconds: 30 },
        },
      );
      const { child, finished } = startDaemon([config], home, null, {
        OTLP_ENDPOINT: `http://${endpoint}`,
        OTLP_TOKEN: TOKEN,
        HEARTBEAT_URL: check.url,
      });
      await waitFor(() => check.received.length === 1);
      const stoppedAt = performance.now();
      child.kill('SIGTERM');
      const { code, records } = await finished;
      expect(code).toBe(0);
      expect(performance.now() - stoppedAt).toBeLessThan(5_000);
      expect(records.filter((record) => record.type.startsWith('telemetry.'))).toEqual([
        { v: 1, type: 'telemetry.failed', signal: 'metrics', error: 'no answer in time' },
      ]);
      // No session ran: the traces had nothing to send.
      expect(records.find((record) => record.type === 'stats')).toMatchObject({
        telemetry: {
          metrics: { exported: 0, failed: 1 },
          traces: { exported: 0, failed: 0, spans: { created: 0 } },
        },
      });
      expect(JSON.stringify(records)).not.toContain(endpoint);
    } finally {
      silent.stop(true);
    }
  }, 30_000);
});

describe.if(process.platform === 'linux')('--daemon canaries', () => {
  const KEY = 'canary-hmac-key-of-the-test';

  test('passes a canary in time on to its check, refuses an old one, and opens no session for either', async () => {
    const check = receiver();
    const { config, home } = setUp(
      {},
      {
        canaries: [
          {
            source: 'canary.tetragon',
            key: 'vm-prod-01',
            urlEnv: 'TETRAGON_CHECK_URL',
            secretEnv: 'CANARY_HMAC',
          },
          { source: 'canary.fim', key: 'vm-prod-01', urlEnv: 'FIM_CHECK_URL' },
        ],
      },
    );
    const { child, finished } = startDaemon([config], home, undefined, {
      TETRAGON_CHECK_URL: `${check.url}ping/tetragon`,
      FIM_CHECK_URL: `${check.url}ping/fim`,
      CANARY_HMAC: KEY,
    });
    const now = Date.now();
    const at = (ageMs: number) => ({ at: new Date(now - ageMs).toISOString() });
    const stdin = child.stdin as Bun.FileSink;
    stdin.write(
      events([
        { source: 'canary.fim', key: 'vm-prod-01', data: at(3_600_000) },
        { source: 'canary.tetragon', key: 'vm-prod-02', data: at(0) },
        { source: 'canary.tetragon', key: 'vm-prod-01', data: at(2_000) },
      ]),
    );
    stdin.flush();
    await waitFor(() => check.received.length === 1);
    child.kill('SIGTERM');
    const { code, records } = await finished;
    expect(code).toBe(0);
    const signal = check.received[0] as (typeof check.received)[number];
    expect(signal.path).toBe('/ping/tetragon');
    const body = JSON.parse(signal.body);
    expect(body).toMatchObject({
      v: 1,
      type: 'canary',
      source: 'canary.tetragon',
      key: 'vm-prod-01',
      generatedAt: new Date(now - 2_000).toISOString(),
    });
    expect(body.ageSeconds).toBeGreaterThanOrEqual(2);
    const timestamp = signal.headers.get('x-nullrivet-timestamp');
    expect(signal.headers.get('x-nullrivet-signature')).toBe(
      `sha256=${createHmac('sha256', KEY).update(`${timestamp}.${signal.body}`).digest('hex')}`,
    );
    expect(records.filter((record) => record.type.startsWith('canary.'))).toEqual([
      {
        v: 1,
        type: 'canary.refused',
        source: 'canary.fim',
        key: 'vm-prod-01',
        reason: expect.stringMatching(/^it is 360\d seconds old, past the 600 its check allows$/),
      },
    ]);
    expect(records.filter((record) => record.type === 'session')).toEqual([]);
    const stats = records.find((record) => record.type === 'stats') as Record<string, unknown>;
    expect(stats).toMatchObject({
      events: { received: 3, dropped: { unrouted: 0 } },
      sessions: { started: 0 },
      canaries: { received: 2, sent: 1, refused: 1, failed: 0, unknown: 1 },
    });
  }, 30_000);

  test('gives the post under way its answer when stdin ends, and counts it in the last stats', async () => {
    const check = receiver(1_500);
    const { config, home } = setUp(
      {},
      { canaries: [{ source: 'canary.fim', key: 'vm-prod-01', urlEnv: 'FIM_CHECK_URL' }] },
    );
    const { finished } = startDaemon(
      [config],
      home,
      events([
        {
          source: 'canary.fim',
          key: 'vm-prod-01',
          data: { at: new Date(Date.now() - 1_000).toISOString() },
        },
      ]),
      { FIM_CHECK_URL: `${check.url}ping/fim` },
    );
    const { code, records } = await finished;
    expect(code).toBe(0);
    expect(check.received).toHaveLength(1);
    expect(records.filter((record) => record.type.startsWith('canary.'))).toEqual([]);
    const stopping = records.findIndex((record) => record.type === 'daemon.stopping');
    const stats = records.findLast((record) => record.type === 'stats');
    expect(records[stopping]).toMatchObject({ reason: 'input closed' });
    expect(stats).toMatchObject({ canaries: { received: 1, sent: 1, failed: 0 } });
  }, 30_000);
});

describe.if(sandboxTestsRun)('--daemon socket', () => {
  test("takes events on its socket with stdin at /dev/null, as a unit, out of its tasks' reach", async () => {
    const { base, config, home } = setUp({ preset: 'defensive' }, { socket: './run/daemon.sock' });
    const directory = join(base, 'run');
    const socket = join(directory, 'daemon.sock');
    server.handle((request: ChatRequest) =>
      toolMessages(request).length === 0
        ? {
            toolCalls: [
              { name: 'bash', args: { command: `ls ${directory} 2>&1; ls ${socket} 2>&1` } },
            ],
          }
        : { text: 'done' },
    );
    const before = server.requests.length;
    const { child, finished } = startDaemon([config], home, null);
    await waitFor(() => existsSync(socket));
    const client = createConnection(socket);
    client.end(
      events([
        { source: 'sshd', data: 'Failed password for root' },
        { source: 'sshd', data: 'Failed password for admin' },
      ]),
    );
    const recordsFile = join(base, 'records.jsonl');
    await waitFor(
      () =>
        existsSync(recordsFile) && readFileSync(recordsFile, 'utf8').includes('"type":"session"'),
    );
    child.kill('SIGTERM');
    const { code, records } = await finished;
    expect(code).toBe(0);
    expect(records.find((record) => record.type === 'daemon.started')).toMatchObject({
      inputs: ['socket'],
    });
    expect(records.find((record) => record.type === 'session')).toMatchObject({
      events: 2,
      reason: 'done',
    });
    // The socket is a listener: the end of one connection is no end of the input.
    expect(records.some((record) => record.type === 'input.closed')).toBe(false);
    expect(records.find((record) => record.type === 'stats')).toMatchObject({
      inputs: { socket: { connections: 0, refused: 0 } },
    });
    const result = toolMessages(server.requests.at(-1))
      .map((m) => m.content)
      .join('\n');
    expect(server.requests.length).toBeGreaterThan(before);
    expect(result).toContain('No such file');
    expect(result).not.toContain('daemon.sock.lock');
    // Removed at the end, while its lock still kept another daemon from the path.
    expect(existsSync(socket)).toBe(false);
  }, 60_000);
});

describe.if(overlayTestsRun && networkTestsRun && cgroupTestsRun)(
  '--daemon with an offensive rule',
  () => {
    test("runs a laboratory's task in the security sandbox, with its evidence log in the record", async () => {
      const until = new Date(Date.now() + 3_600_000).toISOString();
      const { base, config, home } = setUp({
        preset: 'offensive',
        environment: 'lab',
        engagement: './lab.json',
      });
      writeFileSync(
        join(base, 'lab.json'),
        JSON.stringify({
          scope: { allow: [{ cidr: '198.51.100.0/24', ports: [443] }] },
          window: { from: '2020-01-01T00:00:00Z', until },
          evidence: { dir: './evidence' },
        }),
      );
      server.handle(() => ({ text: 'Nothing to validate.' }));
      const { finished } = startDaemon(
        [config],
        home,
        events([
          { source: 'sshd', data: 'a' },
          { source: 'sshd', data: 'b' },
        ]),
      );
      const { code, records } = await finished;
      expect(code).toBe(0);
      const session = records.find((record) => record.type === 'session') as unknown as {
        reason: string;
        accounting: string;
        evidence: {
          path: string;
          declared: { hash: string } | null;
          verified: string | null;
        } | null;
      };
      expect(session.reason).toBe('done');
      expect(session.accounting).toBe('complete');
      expect(session.evidence?.path).toStartWith(join(base, 'evidence'));
      // The daemon verified the log against the hash the task declared, and so does this test.
      expect(session.evidence?.verified).toBe('complete');
      const declared = session.evidence?.declared?.hash;
      expect(declared).toMatch(/^[0-9a-f]{64}$/);
      expect(verifyEvidence(session.evidence?.path ?? '', declared).status).toBe('complete');
    }, 60_000);
  },
);

// A fault is injected by preloading a module into the daemon, which a compiled executable does
// not take.
describe.if(process.platform === 'linux' && process.env.NULLRIVET_EXECUTABLE === undefined)(
  '--daemon fault',
  () => {
    const MAIN = join(import.meta.dir, '../../src/main.ts');
    const FAULT = join(import.meta.dir, '../helpers/daemon-fault.ts');

    // `kind`: the fault the module makes, as DAEMON_TEST_FAULT takes it.
    const startFaulty = (
      kind: string,
      config: string,
      home: string,
      extraEnv: Record<string, string> = {},
    ) => {
      const child = Bun.spawn(
        [
          process.execPath,
          '--no-env-file',
          '--config=/dev/null',
          '--preload',
          FAULT,
          MAIN,
          '--daemon',
          config,
        ],
        {
          env: { ...env(home), ...extraEnv, DAEMON_TEST_FAULT: kind },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const finished = (async () => {
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        const records = stdout
          .split('\n')
          .filter((line) => line.startsWith('{'))
          .map((line) => JSON.parse(line) as Record<string, unknown> & { type: string });
        return { code, stderr, records };
      })();
      return { child, finished };
    };

    // The daemon's end, or null when it has not ended within `ms`, which kills it.
    const endedWithin = async (
      started: ReturnType<typeof startFaulty>,
      ms: number,
    ): Promise<Awaited<ReturnType<typeof startFaulty>['finished']> | null> => {
      const late = Symbol('late');
      const end = await Promise.race([started.finished, Bun.sleep(ms).then(() => late)]);
      if (end !== late) return end as Awaited<ReturnType<typeof startFaulty>['finished']>;
      started.child.kill('SIGKILL');
      await started.finished;
      return null;
    };

    test('on an internal error, drains, writes its last records, and exits with 1', async () => {
      for (const kind of ['exception', 'rejection']) {
        const { base, config, home } = setUp({}, { socket: './run/daemon.sock' });
        const { code, stderr, records } = await startFaulty(kind, config, home).finished;
        expect(`${kind}: ${code}`).toBe(`${kind}: 1`);
        expect(stderr).toContain('error: an internal error of the daemon: Error: a');
        expect(stderr).toContain(`${kind} the test injected`);
        expect(records.find((record) => record.type === 'daemon.stopping')).toMatchObject({
          reason: 'internal error',
        });
        expect(records.at(-1)?.type).toBe('stats');
        expect(existsSync(join(base, 'run', 'daemon.sock'))).toBe(false);
      }
    }, 60_000);

    test('exits with 1 when its own code fails as it stops', async () => {
      const { base, config, home } = setUp({}, { socket: './run/daemon.sock' });
      const started = startFaulty('stop', config, home);
      await waitFor(() => existsSync(join(base, 'run', 'daemon.sock')));
      started.child.kill('SIGTERM');
      const end = await endedWithin(started, 20_000);
      expect(end).not.toBeNull();
      expect(end?.code).toBe(1);
      expect(end?.stderr).toContain(
        'error: an internal error of the daemon: Error: a stop the test injected',
      );
    }, 60_000);

    test('a signal that comes while it starts stops it once started, with its last records', async () => {
      const { base, config, home } = setUp({}, { socket: './run/daemon.sock' });
      const end = await endedWithin(startFaulty('signal', config, home), 20_000);
      expect(end).not.toBeNull();
      expect(end?.code).toBe(0);
      expect(end?.records.find((record) => record.type === 'daemon.stopping')).toMatchObject({
        reason: 'signal SIGTERM',
      });
      expect(end?.records.at(-1)?.type).toBe('stats');
      expect(existsSync(join(base, 'run', 'daemon.sock'))).toBe(false);
    }, 60_000);

    test('takes the first signal after an internal error as the second, and ends at once', async () => {
      // A channel that answers late holds the drain's last notifications for their time.
      const siem = receiver(30_000);
      const { config, home } = setUp(
        {},
        {
          socket: './run/daemon.sock',
          notifications: {
            channels: [{ id: 'siem', type: 'webhook', url: siem.url, secretEnv: 'SIEM_HMAC' }],
            routes: [{ events: ['daemon.stopping'], channels: ['siem'] }],
          },
        },
      );
      const started = startFaulty('exception', config, home, CHANNEL_ENV);
      await waitFor(() => siem.received.length === 1);
      started.child.kill('SIGTERM');
      const end = await endedWithin(started, 5_000);
      expect(end).not.toBeNull();
      expect(end?.code).toBe(1);
      // Ended before the drain wrote its last stats.
      expect(end?.records.some((record) => record.type === 'stats')).toBe(false);
    }, 60_000);
  },
);

describe.if(process.platform !== 'linux')('--daemon off Linux', () => {
  test('refuses to start, saying why', async () => {
    const { config, home } = setUp();
    const { code, stderr } = await startDaemon([config, '--check'], home, '').finished;
    expect(code).toBe(2);
    expect(stderr).toContain('the daemon runs on Linux only');
  }, 30_000);
});

// The compiled executable only: from source, the daemon's tasks run the sources, which an update
// does not replace.
describe.if(process.platform === 'linux' && process.env.NULLRIVET_EXECUTABLE !== undefined)(
  '--daemon after an update',
  () => {
    test('records the replacement of its executable once, and starts no task of another major version', async () => {
      const { base, config, home } = setUp();
      const bin = join(base, 'bin');
      mkdirSync(bin);
      const executable = join(bin, 'nullrivet');
      copyFileSync(resolve(process.env.NULLRIVET_EXECUTABLE as string), executable);
      chmodSync(executable, 0o755);
      const child = Bun.spawn([executable, '--daemon', config], {
        env: env(home),
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const output = join(base, 'records.jsonl');
      const recorded = (): Record<string, unknown>[] =>
        existsSync(output)
          ? readFileSync(output, 'utf8')
              .split('\n')
              .filter((line) => line.startsWith('{'))
              .map((line) => JSON.parse(line))
          : [];
      await waitFor(() => recorded().some((record) => record.type === 'daemon.started'));
      // What --update does: a new executable put in place by a rename.
      writeFileSync(join(bin, 'staged'), '#!/bin/sh\necho "nullrivet 99.0.0"\n', { mode: 0o755 });
      renameSync(join(bin, 'staged'), executable);
      child.stdin.write(
        events([
          { source: 'sshd', data: 'Failed password for root from 10.0.0.7' },
          { source: 'sshd', data: 'Failed password for root from 10.0.0.8' },
        ]),
      );
      await child.stdin.end();
      expect(await child.exited).toBe(0);
      const records = recorded();
      expect(records.filter((record) => record.type === 'daemon.restart_required')).toEqual([
        expect.objectContaining({
          executable,
          runningVersion: packageJson.version,
          installedVersion: '99.0.0',
        }),
      ]);
      expect(records.find((record) => record.type === 'session')).toMatchObject({
        failure: 'unsafe',
        problem: `the executable ${executable} was replaced by nullrivet 99.0.0, of another major version than the daemon's ${packageJson.version}: restart the daemon`,
      });
    }, 60_000);
  },
);
