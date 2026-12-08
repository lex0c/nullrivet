import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonRule } from '../../src/daemon/config.ts';
import { type Envelope, parseEnvelope } from '../../src/daemon/events.ts';
import { type ResponseRecord, ResponseStage } from '../../src/daemon/response.ts';
import {
  DEFAULT_TIMING,
  type SessionDeps,
  type SessionTiming,
  StalledChecks,
  sessionArgs,
  sessionEnv,
  startSession,
} from '../../src/daemon/session.ts';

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
  events: Envelope[] = [event({ data: 'one' }), event({ data: 'two', severity: 'high' })],
) => {
  runs += 1;
  const record = join(dir, `run-${runs}.json`);
  const session = startSession(
    {
      rule: batchRule,
      events,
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

  test("name the rule's response actions with their longest durations, and none of its other limits", () => {
    const response = {
      mode: 'recommend' as const,
      actions: {
        'firewall.block_ip': {
          maxSeconds: 1800,
          minSourceSeverity: 'high' as const,
          maxEventAgeSeconds: 300,
        },
      },
    };
    const args = sessionArgs(rule({ response }));
    expect(args.slice(args.indexOf('--response'), args.indexOf('--response') + 2)).toEqual([
      '--response',
      'firewall.block_ip=1800',
    ]);
    expect(args.indexOf('--response')).toBeLessThan(args.indexOf('--'));
    expect(sessionArgs(rule())).not.toContain('--response');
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
      }),
    ).toEqual({
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'a',
      NULLRIVET_ANTHROPIC_BASE_URL: 'http://proxy',
    });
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

describe('the proposals of a task', () => {
  const response = {
    mode: 'recommend' as const,
    actions: {
      'firewall.block_ip': {
        maxSeconds: 1800,
        minSourceSeverity: 'high' as const,
        maxEventAgeSeconds: 300,
      },
    },
  };
  const responding = rule({ response });
  // An event of the producer of wazuh, which attests the address the task's proposal names.
  const attested = (() => {
    const payload = Buffer.from(
      JSON.stringify({
        issuer: 'sensor-vm-prod-01',
        sensor: 'run-1',
        asset: 'vm-prod-01',
        source: 'wazuh',
        severity: 'high',
        role: 'inbound-source',
        address: '203.0.113.77',
        rule: '5712:1',
        flow: '42',
        observedAt: '2026-12-07T13:00:00Z',
      }),
    ).toString('base64url');
    const parsed = parseEnvelope(
      JSON.stringify({
        source: 'wazuh',
        severity: 'high',
        attestation: { v: 1, payload },
        // The data names another address, which an attacker could have written.
        data: { srcip: '198.51.100.9' },
      }),
      { producer: { uid: 990, sources: new Set(['wazuh']) } },
    );
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  })();
  const stage = () => {
    const written: ResponseRecord[] = [];
    const responses = new ResponseStage(
      {
        asset: 'vm-prod-01',
        write: (record) => written.push(record),
        now: () => Date.parse('2026-12-07T13:01:00Z'),
      },
      300_000,
    );
    return { written, responses };
  };

  test("passes each proposal to the response stage, with the attestations of the task's input", async () => {
    const { written, responses } = stage();
    const { session, given } = run(
      'proposals',
      responding,
      undefined,
      { respond: (proposal, context) => responses.propose(proposal, context) },
      [attested, event({ data: 'unattested', severity: 'high' })],
    );
    const record = await session.record;
    expect(record.failure).toBeUndefined();
    expect(record.findings).toHaveLength(1);
    expect(
      given().args.slice(
        given().args.indexOf('--response'),
        given().args.indexOf('--response') + 2,
      ),
    ).toEqual(['--response', 'firewall.block_ip=1800']);
    expect(written).toMatchObject([
      {
        type: 'response',
        session: record.id,
        rule: 'ssh',
        address: '203.0.113.77',
        decision: 'recommended',
        evidence: { flow: '42', issuer: 'sensor-vm-prod-01' },
      },
      { address: '198.51.100.9', decision: 'refused', refusal: 'not-attested' },
    ]);
    expect(written[1]?.evidence).toBeUndefined();
  });

  test('passes a freeze to the response stage, which records it once the unit was read', async () => {
    const freezing = rule({
      response: {
        mode: 'recommend',
        actions: {
          'systemd.freeze_unit': {
            maxSeconds: 3600,
            minSourceSeverity: 'high',
            maxEventAgeSeconds: 300,
          },
        },
      },
    });
    const payload = Buffer.from(
      JSON.stringify({
        issuer: 'falco-vm-prod-01',
        sensor: 'falco:run-1',
        asset: 'vm-prod-01',
        source: 'wazuh',
        severity: 'critical',
        role: 'process',
        rule: 'Outbound connection to a mining pool',
        observedAt: '2026-12-07T13:00:00.123456789Z',
        bootId: 'd915e035-1f2a-4c3b-9d4e-5f6a7b8c9d0e',
        pid: 1842,
        starttime: '12938742',
        startedAt: '1796734777123456789',
        uid: 1001,
        exe: '/tmp/.x/kworker',
        exeIno: '8391827',
        exeCtime: '1796734770000000001',
        unit: 'batch-worker.service',
        invocationId: 'd130ee06d6054a7ab209d417989ae883',
        cgroupId: '98217',
      }),
    ).toString('base64url');
    const parsed = parseEnvelope(
      JSON.stringify({
        source: 'wazuh',
        severity: 'critical',
        attestation: { v: 1, payload },
        data: { unit: 'sshd.service' },
      }),
      { producer: { uid: 990, sources: new Set(['wazuh']) } },
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const written: ResponseRecord[] = [];
    const read: string[] = [];
    const responses = new ResponseStage(
      {
        asset: 'vm-prod-01',
        write: (record) => written.push(record),
        now: () => Date.parse('2026-12-07T13:01:00Z'),
        readUnit: async (unit) => {
          read.push(unit);
          return { ok: false, error: 'systemctl exited with 1: x' };
        },
      },
      300_000,
    );
    const { session, given } = run(
      'freeze-proposals',
      freezing,
      undefined,
      { respond: (proposal, context) => responses.propose(proposal, context) },
      [parsed.value],
    );
    const record = await session.record;
    await responses.sent();
    expect(record.failure).toBeUndefined();
    expect(
      given().args.slice(
        given().args.indexOf('--response'),
        given().args.indexOf('--response') + 2,
      ),
    ).toEqual(['--response', 'systemd.freeze_unit=3600']);
    // The refusal is recorded at once, the recommendation once its unit was read.
    expect(written).toMatchObject([
      { unit: 'sshd.service', decision: 'refused', refusal: 'not-attested' },
      {
        session: record.id,
        unit: 'batch-worker.service',
        decision: 'recommended',
        evidence: { process: { pid: 1842, starttime: '12938742' } },
        eligibility: { status: 'unknown', reasons: ['systemctl exited with 1: x'] },
      },
    ]);
    expect(read).toEqual(['batch-worker.service']);
  });

  test('ends a task whose proposal the tool would not have recorded', async () => {
    const timing = { marginMs: 60_000, interruptMs: 2_000, terminateMs: 1_000 };
    const cases: [string, DaemonRule][] = [
      // A rule without responses gives its task no tool to propose with.
      ['proposals', rule()],
      ['proposal-without-finding', responding],
      ['bad-proposal', responding],
      ['widened-proposal', responding],
      ['many-proposals', responding],
      // A freeze the rule does not offer, as a task its input led past its tool.
      ['unoffered-freeze', responding],
    ];
    for (const [scenario, batchRule] of cases) {
      const proposed: unknown[] = [];
      const record = await run(
        scenario,
        batchRule,
        timing,
        { respond: (proposal) => proposed.push(proposal) },
        [attested],
      ).session.record;
      expect(`${scenario}: ${record.failure}`).toBe(`${scenario}: protocol`);
      expect(`${scenario}: ${proposed.length}`).toBe(
        `${scenario}: ${scenario === 'many-proposals' ? 5 : 0}`,
      );
    }
  });
});
