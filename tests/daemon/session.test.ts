import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonRule } from '../../src/daemon/config.ts';
import { parseEnvelope } from '../../src/daemon/events.ts';
import { sessionArgs, sessionEnv, startSession } from '../../src/daemon/session.ts';

const dir = mkdtempSync(join(tmpdir(), 'nullrivet-daemon-session-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const FAKE = join(import.meta.dir, 'fake-task.ts');

const rule = (extra: Partial<DaemonRule> = {}): DaemonRule => ({
  id: 'ssh',
  source: 'wazuh',
  preset: 'monitor',
  cwd: '/work',
  model: 'anthropic/claude-sonnet-5-5',
  objective: 'Classify the alerts.',
  batch: { events: 10, seconds: 60, bytes: 65_536 },
  dedupSeconds: 0,
  timeoutMs: 60_000,
  maxTokens: 50_000,
  vm: false,
  ...extra,
});

const event = (fields: Record<string, unknown>) => {
  const parsed = parseEnvelope(JSON.stringify({ source: 'wazuh', data: 'x', ...fields }));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

let runs = 0;
const run = (
  scenario: string,
  batchRule = rule(),
  timing?: { marginMs: number; interruptMs: number; terminateMs: number },
) => {
  runs += 1;
  const record = join(dir, `run-${runs}.json`);
  const session = startSession(
    {
      rule: batchRule,
      events: [event({ data: 'one' }), event({ data: 'two', severity: 'high' })],
      floor: 'high',
    },
    {
      // As the daemon starts nullrivet: without a .env or a bunfig of the working directory, which
      // bun would load into the task's environment.
      command: (args) => [
        process.execPath,
        '--no-env-file',
        '--config=/dev/null',
        FAKE,
        scenario,
        record,
        ...args,
      ],
      env: {
        PATH: process.env.PATH,
        HOME: '/home/op',
        ANTHROPIC_API_KEY: 'key-of-the-family',
        OPENAI_API_KEY: 'key-of-another-family',
        TELEGRAM_BOT_TOKEN: 'channel-secret',
        NULLRIVET_PERMISSION: 'auto',
        NULLRIVET_ANTHROPIC_CACHE_TTL: '1h',
      },
      ...(timing === undefined ? {} : { timing }),
    },
  );
  const given = () =>
    JSON.parse(readFileSync(record, 'utf8')) as { args: string[]; env: string[]; stdin: string };
  return { session, given };
};

describe('the arguments and the environment of a task', () => {
  test('fix the preset and the limits, with the objective after `--`', () => {
    expect(
      sessionArgs(
        rule({
          preset: 'offensive',
          effort: 'high',
          maxSteps: 30,
          engagement: { path: '/lab.json', from: new Date(0), until: new Date(1) },
          vm: true,
          objective: '--permission auto',
        }),
      ),
    ).toEqual([
      '--json',
      '--unattended',
      'offensive',
      '--cwd',
      '/work',
      '--model',
      'anthropic/claude-sonnet-5-5',
      '--effort',
      'high',
      '--max-steps',
      '30',
      '--timeout',
      '60s',
      '--max-tokens',
      '50000',
      '--engagement',
      '/lab.json',
      '--vm',
      '--',
      '--permission auto',
    ]);
  });

  test("hold the key of the model's family and its settings, and nothing else of the daemon's", () => {
    expect(
      sessionEnv(rule(), {
        PATH: '/usr/bin',
        ANTHROPIC_API_KEY: 'a',
        OPENAI_API_KEY: 'o',
        TELEGRAM_BOT_TOKEN: 't',
        NULLRIVET_SANDBOX: 'workspace',
        NULLRIVET_ANTHROPIC_BASE_URL: 'http://proxy',
        NULLRIVET_OPENAI_BASE_URL: 'http://other',
      }),
    ).toEqual({
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'a',
      NULLRIVET_ANTHROPIC_BASE_URL: 'http://proxy',
    });
  });
});

describe('startSession', () => {
  test('gives the task its events on stdin and keeps of its NDJSON what the record needs', async () => {
    const { session, given } = run('complete');
    const record = await session.record;
    expect(given().stdin).toBe(
      '{"source":"wazuh","data":"one"}\n{"source":"wazuh","severity":"high","data":"two"}',
    );
    expect(given().args.at(-1)).toBe('Classify the alerts.');
    expect(given().env).not.toContain('OPENAI_API_KEY');
    expect(given().env).not.toContain('TELEGRAM_BOT_TOKEN');
    expect(given().env).not.toContain('NULLRIVET_PERMISSION');
    expect(record).toMatchObject({
      rule: 'ssh',
      events: 2,
      exit: 3,
      reason: 'budget',
      limit: 'tokens',
      codes: ['window.ended'],
      tokens: { input: 3000, output: 4100, cacheRead: 500, cacheWrite: 0, estimated: 6000 },
      report: 'The report.',
      evidence: { path: '/evidence/log.jsonl', hash: 'a'.repeat(64), entries: 9 },
    });
    // The model said medium; the shim said high, which is the floor.
    expect(record.findings).toEqual([
      expect.objectContaining({
        modelSeverity: 'medium',
        sourceSeverity: 'high',
        severity: 'high',
      }),
    ]);
    // Tool arguments and results are not kept.
    expect(JSON.stringify(record)).not.toContain('SECRET');
    expect(record.failure).toBeUndefined();
  });

  test('ends a task whose output is not its NDJSON', async () => {
    const { session } = run('garbage', rule(), {
      marginMs: 60_000,
      interruptMs: 2_000,
      terminateMs: 1_000,
    });
    const record = await session.record;
    expect(record.failure).toBe('protocol');
    expect(record.signal).toBe('SIGINT');
  });

  test('ends a task whose line is JSON but not an event', async () => {
    const { session } = run('null', rule(), {
      marginMs: 60_000,
      interruptMs: 2_000,
      terminateMs: 1_000,
    });
    expect((await session.record).failure).toBe('protocol');
  });

  test('ends a task past its deadline by SIGINT, then SIGTERM, then SIGKILL', async () => {
    const { session } = run('deaf', rule({ timeoutMs: 100 }), {
      marginMs: 100,
      interruptMs: 300,
      terminateMs: 300,
    });
    const record = await session.record;
    expect(record.failure).toBe('deadline');
    expect(record.signal).toBe('SIGKILL');
  });

  test('says a task ended without its end, and checks the log it left open', async () => {
    const { session } = run('no-end');
    const record = await session.record;
    expect(record.failure).toBe('no end');
    expect(record.exit).toBe(1);
    expect(record.evidence).toMatchObject({ path: '/nonexistent/log.jsonl' });
    expect(record.evidence?.verified).toBeDefined();
  });
});
