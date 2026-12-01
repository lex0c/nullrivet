import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyEvidence } from '../../src/sandbox/evidence-verify.ts';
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

const startDaemon = (
  args: string[],
  home: string,
  stdin?: string,
  extraEnv: Record<string, string> = {},
) => {
  const child = Bun.spawn(cliCommand(['--daemon', ...args]), {
    env: { ...env(home), ...extraEnv },
    stdin: stdin === undefined ? 'pipe' : Buffer.from(stdin),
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

describe('--daemon --check', () => {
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

describe('--daemon input', () => {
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

const receiver = () => {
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

describe('--daemon --test-notifications', () => {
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
