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
const setUp = (rule: Record<string, unknown> = {}) => {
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

const startDaemon = (args: string[], home: string, stdin?: string) => {
  const child = Bun.spawn(cliCommand(['--daemon', ...args]), {
    env: env(home),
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
