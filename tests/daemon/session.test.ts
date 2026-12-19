import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonRule } from '../../src/daemon/config.ts';
import { parseEnvelope } from '../../src/daemon/events.ts';
import {
  DEFAULT_TIMING,
  type SessionDeps,
  type SessionRecord,
  type SessionSteps,
  type SessionTiming,
  StalledChecks,
  sessionArgs,
  sessionEnv,
  startSession,
} from '../../src/daemon/session.ts';
import { Telemetry } from '../../src/daemon/telemetry.ts';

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
// What the stand-in verifier was asked; it answers complete with a hash, incomplete without.
const verified: { path: string; hash: string | undefined }[] = [];
const verify: SessionDeps['verify'] = async (path, hash) => {
  verified.push({ path, hash });
  return hash === undefined ? 'incomplete' : 'complete';
};

const run = (
  scenario: string,
  batchRule = rule(),
  timing?: Partial<SessionTiming>,
  extra: Partial<SessionDeps> = {},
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
      verify,
      ...(timing === undefined ? {} : { timing: { ...DEFAULT_TIMING, ...timing } }),
      ...extra,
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
          engagement: {
            path: '/lab.json',
            from: new Date(0),
            until: new Date(1),
            sha256: 'e'.repeat(64),
          },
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
      '--engagement-sha256',
      'e'.repeat(64),
      '--vm',
      // The project's AGENTS.md is read only by a rule that trusts it.
      '--no-agents',
      '--',
      '--permission auto',
    ]);
    expect(sessionArgs(rule({ agentsMd: true }))).not.toContain('--no-agents');
  });

  test('name the MCP file of the rule, its hash and the calls a session may make', () => {
    const mcp = {
      path: '/etc/rules/mcp.json',
      sha256: 'b'.repeat(64),
      variables: [],
      maxCalls: 20,
    };
    const args = sessionArgs(rule({ mcp }));
    expect(args.slice(args.indexOf('--mcp'), args.indexOf('--mcp') + 6)).toEqual([
      '--mcp',
      '/etc/rules/mcp.json',
      '--mcp-sha256',
      'b'.repeat(64),
      '--max-mcp-calls',
      '20',
    ]);
    expect(args.indexOf('--mcp')).toBeLessThan(args.indexOf('--'));
    expect(sessionArgs(rule())).not.toContain('--mcp');
  });

  test("give the credentials of the rule's MCP file to its tasks only", () => {
    const daemonEnv = { PATH: '/usr/bin', RECORDS_TOKEN: 'r', DEPLOYS_TOKEN: 'd' };
    const mcp = { path: '/m.json', sha256: '', variables: ['RECORDS_TOKEN'], maxCalls: 50 };
    expect(sessionEnv(rule({ mcp }), daemonEnv)).toEqual({ PATH: '/usr/bin', RECORDS_TOKEN: 'r' });
    expect(sessionEnv(rule(), daemonEnv)).toEqual({ PATH: '/usr/bin' });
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
        // The telemetry's endpoint and headers, and the SDK's own variables.
        NULLRIVET_OTLP_ENDPOINT: 'https://otel.example',
        NULLRIVET_OTLP_TOKEN: 'otlp-token',
        OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer otlp-token',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example',
      }),
    ).toEqual({
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'a',
      NULLRIVET_ANTHROPIC_BASE_URL: 'http://proxy',
    });
  });
});

describe('the steps of a traced session', () => {
  // Steps told as the session takes them, each with the times of the clock given.
  const told = () => {
    const steps: (string | number | boolean | null)[][] = [];
    let clock = 0;
    const tracing: SessionSteps = {
      traceId: 'f'.repeat(32),
      checked: (start, end, refused) => steps.push(['checked', start, end, refused]),
      taskStarted: (at) => steps.push(['taskStarted', at]),
      agentStarted: (at, time) => steps.push(['agentStarted', at, String(time)]),
      taskEnded: (at) => steps.push(['taskEnded', at]),
      verified: (start, end, verdict) => steps.push(['verified', start, end, verdict]),
      event: (event, at) => steps.push([`event ${String(event.type)}`, at]),
    };
    return { steps, tracing, monotonic: () => ++clock };
  };

  test('are told in their order by the monotonic clock, and the record holds the trace', async () => {
    const { steps, tracing, monotonic } = told();
    const { session } = run('complete', rule(), undefined, {
      check: async () => null,
      steps: tracing,
      monotonic,
    });
    const record = await session.record;
    expect(record.traceId).toBe('f'.repeat(32));
    expect(steps.map(([name]) => name)).toEqual([
      'checked',
      'taskStarted',
      'agentStarted',
      'event model:start',
      'event model:end',
      'event usage',
      'event tool:start',
      'event tool:end',
      'event tool:start',
      'event tool:end',
      'event model:start',
      'event model:end',
      'event usage',
      'taskEnded',
      'verified',
    ]);
    expect(steps[0]?.[3]).toBe(false);
    expect(steps.at(-1)?.[3]).toBe('complete');
    // The agent's start comes with the time the task wrote in it.
    expect(steps[2]?.[2]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // Each step's times come after the last's.
    const times = steps.flatMap((step) => step.filter((value) => typeof value === 'number'));
    expect(times).toEqual([...times].sort((a, b) => (a as number) - (b as number)));
  });

  test('stop at the checks that keep the task from starting, and the record of an untraced one holds none', async () => {
    const { steps, tracing, monotonic } = told();
    const { session } = run('complete', rule(), undefined, {
      check: async () => 'the directory its sandbox exposes holds the records file',
      steps: tracing,
      monotonic,
    });
    expect((await session.record).failure).toBe('unsafe');
    expect(steps.map(([name, , , refused]) => [name, refused])).toEqual([['checked', true]]);
    const untraced = await run('complete').session.record;
    expect(untraced).not.toHaveProperty('traceId');
  });

  test('tell no task started for a command that cannot be spawned, and no check without checks', async () => {
    const { steps, tracing, monotonic } = told();
    const session = startSession(
      { rule: rule(), events: [event({ data: 'one' })] },
      { command: () => ['/nonexistent/nullrivet'], env: {}, steps: tracing, monotonic },
    );
    const record = await session.record;
    expect(record.failure).toBe('spawn');
    // An executable that is not there fails after the process was asked for, by its error.
    expect(steps.map(([name]) => name)).toEqual(['taskStarted', 'taskEnded']);
  });
});

describe('a session and its telemetry', () => {
  // The telemetry as the daemon starts it, with an export that keeps what it is given.
  const telemetryOf = async () => {
    const recorded: {
      name: string;
      value: number;
      attributes?: Readonly<Record<string, string>>;
    }[] = [];
    const telemetry = await Telemetry.start({
      config: {
        budget: { sessionsPerHour: 10, tokensPerHour: 100_000 },
        rules: [rule()],
        telemetry: {
          endpoint: 'http://127.0.0.1:1',
          metricsUrl: 'http://127.0.0.1:1/v1/metrics',
          tracesUrl: 'http://127.0.0.1:1/v1/traces',
          protocol: 'http/json',
          timeoutMs: 1_000,
          headers: {},
          metrics: { intervalMs: 3_600_000 },
          resource: {},
        },
      },
      version: '9.9.9',
      snapshot: () => {
        throw new Error('not collected here');
      },
      write: () => undefined,
      secrets: [],
      load: async () => ({
        startMetrics: () => ({
          record: (name, value, attributes) =>
            recorded.push({ name, value, ...(attributes === undefined ? {} : { attributes }) }),
          shutdown: async () => true,
        }),
        startTraces: () => {
          throw new Error('not traced here');
        },
      }),
    });
    return { telemetry, recorded };
  };
  const comparable = (record: SessionRecord) => {
    const { id: _id, startedAt: _started, endedAt: _ended, traceId: _trace, ...rest } = record;
    return rest;
  };

  // Six tasks, one after another: on a slow runner they take longer than the default 5 seconds.
  test('makes the same record with the telemetry as without it', async () => {
    for (const scenario of ['complete', 'odd-tools', 'report-with-finding']) {
      const batchRule = rule();
      const { telemetry } = await telemetryOf();
      const steps = telemetry.sessionStarted({ rule: batchRule, events: [] });
      const without = await run(scenario, batchRule).session.record;
      const withIt = await run(scenario, batchRule, undefined, steps === null ? {} : { steps })
        .session.record;
      expect(comparable(withIt)).toEqual(comparable(without));
    }
  }, 30_000);

  test('drops the tool events the telemetry cannot use, and the session goes on as if it had none', async () => {
    const { telemetry, recorded } = await telemetryOf();
    const steps = telemetry.sessionStarted({ rule: rule(), events: [] });
    const record = await run('odd-tools', rule(), undefined, steps === null ? {} : { steps })
      .session.record;
    expect(record).toMatchObject({ reason: 'budget', exit: 3, report: 'The report.' });
    expect(record).not.toHaveProperty('failure');
    expect(telemetry.stats.events).toEqual({
      id: 1,
      name: 1,
      field: 0,
      unmatched: 2,
      duplicate: 0,
      open_limit: 0,
    });
    // The tool left open ended with the task.
    expect(
      recorded.filter((observation) => observation.name === 'nullrivet.daemon.tool.calls'),
    ).toEqual([
      {
        name: 'nullrivet.daemon.tool.calls',
        value: 1,
        attributes: {
          'nullrivet.rule': 'ssh',
          'nullrivet.tool': 'bash',
          'nullrivet.outcome': 'cancelled',
        },
      },
    ]);
    expect(recorded.map((observation) => observation.name)).toContain(
      'nullrivet.daemon.task.startup',
    );
  });

  test("counts the tokens of its requests, which add up to the session record's", async () => {
    const { telemetry, recorded } = await telemetryOf();
    const steps = telemetry.sessionStarted({ rule: rule(), events: [] });
    const record = await run('complete', rule(), undefined, steps === null ? {} : { steps }).session
      .record;
    const tokens = recorded.filter(
      (observation) => observation.name === 'nullrivet.daemon.model.tokens',
    );
    const sum = (type: string, source?: string) =>
      tokens
        .filter(
          (observation) =>
            observation.attributes?.['nullrivet.token.type'] === type &&
            (source === undefined || observation.attributes?.['nullrivet.token.source'] === source),
        )
        .reduce((total, observation) => total + observation.value, 0);
    expect({
      input: sum('input'),
      output: sum('output'),
      cacheRead: sum('cache_read'),
      cacheWrite: sum('cache_write'),
    }).toEqual({
      input: record.tokens.input,
      output: record.tokens.output,
      cacheRead: record.tokens.cacheRead,
      cacheWrite: record.tokens.cacheWrite,
    });
    const estimated = ['input', 'output', 'cache_read', 'cache_write'].reduce(
      (total, type) => total + sum(type, 'estimated'),
      0,
    );
    expect(estimated).toBe(record.tokens.estimated);
    // Two requests, the second a retry that failed: their durations, and the one retry.
    expect(
      recorded
        .filter((observation) => observation.name === 'nullrivet.daemon.model.duration')
        .map((observation) => observation.attributes?.['nullrivet.outcome']),
    ).toEqual(['ok', 'error']);
    expect(
      recorded.filter((observation) => observation.name === 'nullrivet.daemon.model.retries'),
    ).toHaveLength(1);
  });
});

describe('the MCP calls of a session', () => {
  const mcp = { path: '/m.json', sha256: '', variables: [], maxCalls: 2 };

  test('are counted from the marks the runtime put on their results, not from their text', async () => {
    const { session } = run('mcp', rule({ mcp }));
    const record = await session.record;
    // Charged: the success, the HTTP error, the timeout and the success that reads as a refusal;
    // not the call the server was unavailable for, nor the one the limit refused.
    expect(record.mcp).toEqual({
      calls: 6,
      charged: 4,
      failed: 3,
      limited: 1,
      servers: ['records', 'tickets'],
    });
    expect(JSON.stringify(record)).not.toContain('"q"');
  });

  test('a call without its server breaks the protocol', async () => {
    const { session } = run('mcp-without-server', rule({ mcp }));
    expect((await session.record).failure).toBe('protocol');
  });

  test('a rule without an MCP file has none in its record', async () => {
    const { session } = run('complete');
    expect((await session.record).mcp).toBeUndefined();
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
      accounting: 'complete',
      // What the task declared, and what the verifier found against its hash.
      evidence: {
        path: '/evidence/log.jsonl',
        declared: { hash: 'a'.repeat(64), entries: 9 },
        verified: 'complete',
      },
    });
    expect(verified.at(-1)).toEqual({ path: '/evidence/log.jsonl', hash: 'a'.repeat(64) });
    // The floor the events' shims gave, which tells a grave alert left without a finding.
    expect(record.sourceSeverity).toBe('high');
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
    // The deadline leaves the task a second to start and ignore the signals: a SIGINT sent before
    // would end it by the default action, as on a loaded runner.
    const { session } = run('deaf', rule({ timeoutMs: 100 }), {
      marginMs: 1_000,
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
    expect(record.accounting).toBe('incomplete');
    expect(record.evidence).toEqual({
      path: '/nonexistent/log.jsonl',
      declared: null,
      verified: 'incomplete',
    });
  });

  test('keeps the report written in the same response as a finding, before it', async () => {
    const record = await run('report-with-finding').session.record;
    expect(record.report).toBe('The final report.');
    expect(record.findings).toHaveLength(1);
    expect(record.failure).toBeUndefined();
  });

  test('says a task whose exit code disagrees with its end failed, its accounting unclear', async () => {
    const record = await run('inconsistent').session.record;
    expect(record).toMatchObject({
      reason: 'done',
      exit: 1,
      failure: 'inconsistent',
      accounting: 'incomplete',
    });
  });

  test('ends a task whose usage, finding or end the protocol does not allow', async () => {
    const timing = { marginMs: 60_000, interruptMs: 2_000, terminateMs: 1_000 };
    for (const scenario of ['bad-usage', 'bad-finding', 'bad-end']) {
      const record = await run(scenario, rule(), timing).session.record;
      expect(`${scenario}: ${record.failure}`).toBe(`${scenario}: protocol`);
      expect(record.findings).toEqual([]);
    }
  });

  test('gives up an evidence verifier past its time, and when the session is killed', async () => {
    // A verifier that never answers but to its signal.
    const hanging: SessionDeps['verify'] = (_path, _hash, signal) =>
      new Promise((resolve) => {
        if (signal.aborted) resolve(null);
        signal.addEventListener('abort', () => resolve(null));
      });
    const timed = await run('no-end', rule(), { verifyMs: 200 }, { verify: hanging }).session
      .record;
    expect(timed.evidence?.verified).toBeNull();
    const { session } = run('no-end', rule(), { verifyMs: 60_000 }, { verify: hanging });
    // Killed while it verifies, once the task has ended.
    setTimeout(() => session.kill(), 1_000);
    const killed = await session.record;
    expect(killed.evidence?.verified).toBeNull();
  });

  test("ends a cancelled session's verifier within the time a cancel gives the session to end", async () => {
    const hanging: SessionDeps['verify'] = (_path, _hash, signal) =>
      new Promise((resolve) => {
        if (signal.aborted) resolve(null);
        signal.addEventListener('abort', () => resolve(null));
      });
    const { session } = run('open-log', rule(), { cancelMs: 1_000 }, { verify: hanging });
    // Cancelled while its task runs, with its evidence log open.
    await Bun.sleep(1_000);
    const cancelledAt = performance.now();
    session.cancel();
    const record = await session.record;
    expect(record.failure).toBe('cancelled');
    expect(record.evidence?.verified).toBeNull();
    expect(performance.now() - cancelledAt).toBeLessThan(3_000);
  });

  test('lets the verifier of a session cancelled while it verifies end in its time', async () => {
    let verifierStarted: () => void = () => {};
    const verifying = new Promise<void>((resolve) => {
      verifierStarted = resolve;
    });
    const slow: SessionDeps['verify'] = (_path, _hash, signal) =>
      new Promise((resolve) => {
        verifierStarted();
        const timer = setTimeout(() => resolve('incomplete'), 300);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve(null);
        });
      });
    const { session } = run('no-end', rule(), { cancelMs: 5_000 }, { verify: slow });
    await verifying;
    session.cancel();
    expect((await session.record).evidence?.verified).toBe('incomplete');
  });

  test('starts no task when the directory its sandbox would expose is not safe', async () => {
    const { session } = run('complete', rule(), undefined, {
      check: async () => 'the directory its sandbox exposes holds the records file',
    });
    const record = await session.record;
    expect(record).toMatchObject({
      failure: 'unsafe',
      problem: 'the directory its sandbox exposes holds the records file',
      exit: null,
      accounting: 'complete',
    });
  });

  test('starts no task when its checks do not end in time, as on a filesystem that stopped answering', async () => {
    const { session, given } = run(
      'complete',
      rule(),
      { checkMs: 200 },
      { check: () => new Promise(() => {}) },
    );
    const record = await session.record;
    expect(record).toMatchObject({
      failure: 'unsafe',
      problem: 'the checks before the task starts did not end within 0.2 seconds',
      exit: null,
    });
    expect(given).toThrow();
  });

  test("starts no other check of a rule while one past its time runs, nor holds another rule's", async () => {
    const stalled = new StalledChecks();
    let calls = 0;
    let answer: (problem: string | null) => void = () => {};
    const hung = (): Promise<string | null> => {
      calls += 1;
      return new Promise((resolve) => {
        answer = resolve;
      });
    };
    const first = run('complete', rule(), { checkMs: 100 }, { check: hung, stalled });
    expect(await first.session.record).toMatchObject({ failure: 'unsafe' });
    expect(stalled.rules()).toBe(1);
    const second = run('complete', rule(), { checkMs: 100 }, { check: hung, stalled });
    expect(await second.session.record).toMatchObject({
      failure: 'unsafe',
      problem: 'the checks before an earlier task of the rule did not end in time and still run',
    });
    expect(calls).toBe(1);
    // Another rule's checks run.
    const other = run('complete', rule({ id: 'other' }), undefined, {
      check: async () => 'checked',
      stalled,
    });
    expect(await other.session.record).toMatchObject({ problem: 'checked' });
    // Once the check held by the filesystem ends, the rule checks again.
    answer(null);
    await Bun.sleep(0);
    expect(stalled.rules()).toBe(0);
    const third = run('complete', rule(), undefined, { check: async () => 'checked', stalled });
    expect(await third.session.record).toMatchObject({ problem: 'checked' });
  });

  test('starts no task when its checks fail', async () => {
    const { session } = run('complete', rule(), undefined, {
      check: async () => {
        throw new Error('EIO: i/o error, realpath');
      },
    });
    expect(await session.record).toMatchObject({
      failure: 'unsafe',
      problem: 'the checks before the task starts failed: EIO: i/o error, realpath',
      exit: null,
    });
  });

  test('a session cancelled while its checks run ends without waiting for them', async () => {
    const { session, given } = run('complete', rule(), undefined, {
      check: () => new Promise(() => {}),
    });
    session.cancel();
    expect(await session.record).toMatchObject({ failure: 'cancelled', exit: null });
    expect(given).toThrow();
  });

  test('is overdue once past its checks, its deadline, its steps of ending and its verifier', async () => {
    const timing: SessionTiming = {
      checkMs: 1,
      marginMs: 10,
      interruptMs: 100,
      terminateMs: 1_000,
      verifyMs: 10_000,
      cancelMs: 1_000,
    };
    // By the monotonic clock, not the date.
    const { session } = run('complete', rule({ timeoutMs: 100_000 }), timing, {
      now: () => 9_000_000_000,
      monotonic: () => 5_000_000,
    });
    // The time a killed task is given to be reaped comes last.
    expect(session.overdueAt).toBe(5_000_000 + 111_111 + 60_000);
    await session.record;
  });
});
