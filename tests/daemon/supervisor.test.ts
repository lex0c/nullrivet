import { describe, expect, test } from 'bun:test';
import { HourlyBudget } from '../../src/daemon/budget.ts';
import type { DaemonConfig, DaemonRule } from '../../src/daemon/config.ts';
import type { Batch } from '../../src/daemon/events.ts';
import type { RunningSession, SessionRecord } from '../../src/daemon/session.ts';
import { type OutputRecord, Supervisor, type SupervisorDeps } from '../../src/daemon/supervisor.ts';
import { LineSplitter } from '../../src/sandbox/lines.ts';

const rule = (extra: Partial<DaemonRule> = {}): DaemonRule => ({
  id: 'r',
  source: 'wazuh',
  preset: 'monitor',
  cwd: '/work',
  model: 'ollama/m',
  objective: 'o',
  batch: { events: 1, seconds: 60, bytes: 65_536 },
  dedupSeconds: 0,
  timeoutMs: 60_000,
  maxTokens: 10_000,
  vm: false,
  ...extra,
});

const config = (rules: DaemonRule[], extra: Partial<DaemonConfig> = {}): DaemonConfig => ({
  path: '/etc/daemon.json',
  concurrency: 1,
  queue: 10,
  budget: { sessionsPerHour: 100, tokensPerHour: 1_000_000 },
  rules,
  ...extra,
});

const line = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ source: 'wazuh', data: 'x', ...fields });

// A fault where none is expected fails the test that met it.
const unexpected = (error: unknown): never => {
  throw error;
};

// When a session of the harness has passed every limit it holds, after its start.
const OVERDUE_AFTER_MS = 3_600_000;

// Sessions the test ends by hand, with the tokens they report.
const harness = (cfg: DaemonConfig, retainedLimit?: number) => {
  let clock = 0;
  // How far the date was moved from the monotonic clock.
  let dateShift = 0;
  const written: OutputRecord[] = [];
  const started: {
    batch: Batch;
    end: (
      tokens?: number,
      accounting?: 'complete' | 'incomplete',
      mcp?: SessionRecord['mcp'],
      extra?: Partial<SessionRecord>,
    ) => void;
    cancelled: boolean;
    // Ends the session without its record, as a fault of the daemon would.
    lose: (error: Error) => void;
  }[] = [];
  const faults: unknown[] = [];
  const supervisor = new Supervisor({
    config: cfg,
    now: () => clock + dateShift,
    monotonic: () => clock,
    fault: (error) => faults.push(error),
    ...(retainedLimit === undefined ? {} : { retainedLimit }),
    write: (record) => written.push(record),
    start: (batch) => {
      let finish: (record: SessionRecord) => void = () => {};
      let lose: (error: Error) => void = () => {};
      const record = new Promise<SessionRecord>((resolve, reject) => {
        finish = resolve;
        lose = reject;
      });
      const entry = {
        batch,
        end: (
          _?: number,
          __?: 'complete' | 'incomplete',
          ___?: SessionRecord['mcp'],
          ____?: Partial<SessionRecord>,
        ) => {},
        cancelled: false,
        lose,
      };
      entry.end = (tokens = 0, accounting = 'complete', mcp = undefined, extra = {}) =>
        finish({
          ...(mcp === undefined ? {} : { mcp }),
          v: 1,
          type: 'session',
          id: `s${started.length}`,
          rule: batch.rule.id,
          preset: batch.rule.preset,
          startedAt: '',
          endedAt: '',
          events: batch.events.length,
          reduced: false,
          exit: 0,
          reason: 'done',
          codes: [],
          tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, estimated: 0 },
          accounting,
          findings: [],
          report: '',
          evidence: null,
          ...extra,
        });
      started.push(entry);
      const session: RunningSession = {
        id: `s${started.length}`,
        batch,
        overdueAt: clock + OVERDUE_AFTER_MS,
        cancel: () => {
          entry.cancelled = true;
          entry.end();
        },
        kill: () => entry.end(),
        record,
      };
      return session;
    },
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    supervisor,
    written,
    started,
    faults,
    settle,
    advance: (ms: number) => {
      clock += ms;
    },
    shiftDate: (ms: number) => {
      dateShift += ms;
    },
  };
};

describe('Supervisor', () => {
  test('routes an event to every rule of its source, and counts one no rule takes', async () => {
    const h = harness(
      config([rule({ id: 'a' }), rule({ id: 'b' }), rule({ id: 'c', source: 'other' })], {
        concurrency: 3,
      }),
    );
    h.supervisor.event(line());
    h.supervisor.event(line({ source: 'nobody' }));
    h.supervisor.event('not json');
    expect(h.started.map((s) => s.batch.rule.id)).toEqual(['a', 'b']);
    expect(h.supervisor.stats()).toMatchObject({
      events: { received: 3, dropped: { unrouted: 1, invalid: 1 } },
    });
  });

  test("gives a rule's session the attestation of a producer's event, and drops one from another input", () => {
    const h = harness(config([rule({ source: 'suricata' })]));
    const payload = Buffer.from(
      JSON.stringify({
        issuer: 'suricata-vm-prod-01',
        sensor: 'run-1',
        asset: 'vm-prod-01',
        source: 'suricata',
        severity: 'high',
        role: 'inbound-source',
        address: '203.0.113.77',
        rule: '2024897:3',
        flow: '42',
        observedAt: '2026-12-07T13:00:00Z',
      }),
    ).toString('base64url');
    const attested = line({
      source: 'suricata',
      severity: 'high',
      attestation: { v: 1, payload },
    });
    h.supervisor.event(attested);
    h.supervisor.event(line({ source: 'suricata', data: 'y' }), {
      producer: { uid: 990, sources: new Set(['wazuh']) },
    });
    expect(h.started).toHaveLength(0);
    h.supervisor.event(attested, { producer: { uid: 990, sources: new Set(['suricata']) } });
    expect(h.started).toHaveLength(1);
    expect(h.started[0]?.batch.events[0]?.attestation?.claims).toMatchObject({
      address: '203.0.113.77',
      flow: '42',
    });
    expect(h.supervisor.stats()).toMatchObject({
      events: { received: 3, dropped: { invalid: 2 } },
    });
  });

  test("passes a canary's events to the canaries with their data, never to a rule, and counts them without", () => {
    const taken: unknown[] = [];
    // A rule of a canary's source, which the configuration refuses, would still not take them.
    const canaryRule = rule({ source: 'canary.tetragon' });
    const supervisor = new Supervisor({
      config: config([canaryRule]),
      start: () => {
        throw new Error('a canary started a session');
      },
      write: () => {},
      fault: unexpected,
      canary: (event, data) => taken.push({ event, data }),
      canaryStats: () => ({ sent: 0 }),
    });
    const canary = line({
      source: 'canary.tetragon',
      key: 'vm-prod-01',
      data: { at: '2026-01-31T12:00:00Z' },
    });
    supervisor.event(canary);
    expect(taken).toEqual([
      {
        event: {
          source: 'canary.tetragon',
          key: 'vm-prod-01',
          line: '{"source":"canary.tetragon","key":"vm-prod-01","data":{"at":"2026-01-31T12:00:00Z"}}',
        },
        data: { at: '2026-01-31T12:00:00Z' },
      },
    ]);
    expect(supervisor.stats()).toMatchObject({
      events: { received: 1, dropped: { unrouted: 0 } },
      canaries: { sent: 0 },
    });
    const without = harness(config([rule()]));
    without.supervisor.event(canary);
    expect(without.started).toEqual([]);
    expect(without.supervisor.stats()).toMatchObject({ events: { dropped: { unrouted: 1 } } });
  });

  test('counts in its statistics what the response stage decided, when the daemon has one', () => {
    const supervisor = new Supervisor({
      config: config([rule()]),
      start: () => {
        throw new Error('no session was expected');
      },
      write: () => {},
      fault: unexpected,
      responseStats: () => ({ recommended: 2 }),
    });
    expect(supervisor.stats()).toMatchObject({ responses: { recommended: 2 } });
    expect(harness(config([rule()])).supervisor.stats()).not.toHaveProperty('responses');
  });

  test('runs as many sessions as its concurrency, the others waiting in a bounded queue', async () => {
    const h = harness(config([rule()], { concurrency: 2, queue: 1 }));
    for (let i = 0; i < 4; i += 1) h.supervisor.event(line({ data: i }));
    expect(h.started).toHaveLength(2);
    expect(h.supervisor.stats()).toMatchObject({
      sessions: { queued: 1 },
      events: { dropped: { queue: 1 } },
    });
    h.started[0]?.end(500);
    await h.settle();
    expect(h.started).toHaveLength(3);
    expect(h.written.find((record) => record.type === 'session')).toMatchObject({ rule: 'r' });
  });

  test('closes a batch its seconds after its first event', async () => {
    const h = harness(config([rule({ batch: { events: 10, seconds: 30, bytes: 65_536 } })]));
    h.supervisor.event(line({ data: 1 }));
    h.supervisor.event(line({ data: 2 }));
    h.supervisor.tick();
    expect(h.started).toHaveLength(0);
    h.advance(30_000);
    h.supervisor.tick();
    expect(h.started[0]?.batch.events).toHaveLength(2);
  });

  test('holds a session the hourly budget cannot reserve, tells it once, and runs it when it can', async () => {
    const h = harness(
      config([rule({ maxTokens: 600 })], {
        concurrency: 5,
        budget: { sessionsPerHour: 100, tokensPerHour: 1_000 },
      }),
    );
    h.supervisor.event(line({ data: 1 }));
    h.supervisor.event(line({ data: 2 }));
    h.supervisor.event(line({ data: 3 }));
    expect(h.started).toHaveLength(1);
    expect(h.written.filter((record) => record.type === 'budget.exceeded')).toHaveLength(1);
    // Settled at what it spent, the first session leaves room for the next.
    h.started[0]?.end(100);
    await h.settle();
    expect(h.started).toHaveLength(2);
  });

  test('tells the heartbeat whether the hourly budget holds back a batch that could start', async () => {
    const h = harness(
      config([rule({ maxTokens: 600 })], {
        concurrency: 2,
        budget: { sessionsPerHour: 100, tokensPerHour: 1_000 },
      }),
    );
    h.supervisor.invalidLine();
    expect(h.supervisor.health()).toEqual({
      running: 0,
      queued: 0,
      started: 0,
      failed: 0,
      dropped: 1,
      budgetHeld: false,
      overdue: 0,
      stalledChecks: 0,
    });
    h.supervisor.event(line({ data: 1 }));
    h.supervisor.event(line({ data: 2 }));
    expect(h.supervisor.health()).toMatchObject({
      running: 1,
      queued: 1,
      started: 1,
      budgetHeld: true,
    });
    h.started[0]?.end(100);
    await h.settle();
    expect(h.supervisor.health()).toMatchObject({
      running: 1,
      queued: 0,
      started: 2,
      budgetHeld: false,
    });
  });

  test('tells the heartbeat of a session that runs past every limit it holds', async () => {
    const h = harness(config([rule()], { concurrency: 2 }));
    h.supervisor.event(line({ data: 1 }));
    h.advance(1_000);
    h.supervisor.event(line({ data: 2 }));
    h.advance(OVERDUE_AFTER_MS - 1_000);
    expect(h.supervisor.health()).toMatchObject({ running: 2, overdue: 1 });
    h.advance(1_000);
    expect(h.supervisor.health()).toMatchObject({ running: 2, overdue: 2 });
    h.started[0]?.end();
    await h.settle();
    expect(h.supervisor.health()).toMatchObject({ running: 1, overdue: 1 });
  });

  test('tells a session as overdue by the monotonic clock, which a change of the date does not move', () => {
    let wall = 1_000_000;
    let monotonic = 0;
    const supervisor = new Supervisor({
      config: config([rule()]),
      now: () => wall,
      monotonic: () => monotonic,
      write: () => {},
      fault: unexpected,
      start: (batch) => ({
        id: 's',
        batch,
        overdueAt: monotonic + OVERDUE_AFTER_MS,
        cancel: () => {},
        kill: () => {},
        record: new Promise<SessionRecord>(() => {}),
      }),
    });
    supervisor.event(line());
    // The clock is set two hours ahead, as by a first synchronization or a resume.
    wall += 2 * OVERDUE_AFTER_MS;
    expect(supervisor.health()).toMatchObject({ running: 1, overdue: 0 });
    monotonic += OVERDUE_AFTER_MS;
    expect(supervisor.health()).toMatchObject({ running: 1, overdue: 1 });
  });

  test("measures the budget's hour by the monotonic clock, which a change of the date does not move", async () => {
    const h = harness(
      config([rule()], { budget: { sessionsPerHour: 1, tokensPerHour: 1_000_000 } }),
    );
    h.supervisor.event(line({ data: 1 }));
    h.started[0]?.end(100);
    await h.settle();
    h.supervisor.event(line({ data: 2 }));
    expect(h.started).toHaveLength(1);
    // The date moves two hours ahead: the session still counts against the hour.
    h.shiftDate(2 * 3_600_000);
    h.supervisor.tick();
    expect(h.started).toHaveLength(1);
    expect(h.supervisor.stats()).toMatchObject({ budget: { sessions: 1, tokens: 100 } });
    h.advance(3_600_001);
    h.supervisor.tick();
    expect(h.started).toHaveLength(2);
    await h.supervisor.stop();
  });

  test('tells the heartbeat of the rules whose checks still run past their time', () => {
    let stalled = 2;
    const supervisor = new Supervisor({
      config: config([rule()]),
      now: () => 0,
      write: () => {},
      fault: unexpected,
      stalledChecks: () => stalled,
      start: () => {
        throw new Error('no session starts');
      },
    });
    expect(supervisor.health()).toMatchObject({ stalledChecks: 2 });
    stalled = 0;
    expect(supervisor.health()).toMatchObject({ stalledChecks: 0 });
  });

  test('does not tell the budget as holding a batch back while every session runs', () => {
    const h = harness(
      config([rule({ maxTokens: 600 })], {
        budget: { sessionsPerHour: 100, tokensPerHour: 1_000 },
      }),
    );
    h.supervisor.event(line({ data: 1 }));
    h.supervisor.event(line({ data: 2 }));
    expect(h.supervisor.health()).toMatchObject({ running: 1, queued: 1, budgetHeld: false });
  });

  test('holds a session the hourly MCP calls cannot reserve, and settles at the calls that left', async () => {
    const mcp = { path: '/m.json', sha256: '', variables: [], maxCalls: 50 };
    const h = harness(
      config([rule({ mcp })], {
        concurrency: 5,
        budget: { sessionsPerHour: 100, tokensPerHour: 1_000_000, mcpCallsPerHour: 60 },
      }),
    );
    h.supervisor.event(line({ data: 1 }));
    h.supervisor.event(line({ data: 2 }));
    expect(h.started).toHaveLength(1);
    expect(h.written.find((record) => record.type === 'budget.exceeded')).toMatchObject({
      mcpCalls: 50,
    });
    // Thirteen calls: one refused by the limit, three a server never received, nine it may have
    // acted on. Settled at the nine, which leave room for fifty more.
    h.started[0]?.end(100, 'complete', {
      calls: 13,
      charged: 9,
      failed: 3,
      limited: 1,
      servers: ['records'],
    });
    await h.settle();
    expect(h.started).toHaveLength(2);
  });

  test('keeps the MCP reservation of a session whose accounting is incomplete', async () => {
    const mcp = { path: '/m.json', sha256: '', variables: [], maxCalls: 50 };
    const h = harness(
      config([rule({ mcp })], {
        concurrency: 5,
        budget: { sessionsPerHour: 100, tokensPerHour: 1_000_000, mcpCallsPerHour: 60 },
      }),
    );
    h.supervisor.event(line({ data: 1 }));
    h.supervisor.event(line({ data: 2 }));
    // Two calls seen, but a call may have left without its result: the fifty stay reserved.
    h.started[0]?.end(100, 'incomplete', {
      calls: 2,
      charged: 2,
      failed: 0,
      limited: 0,
      servers: ['records'],
    });
    await h.settle();
    expect(h.started).toHaveLength(1);
  });

  test("starts an offensive rule's sessions only within its window, and drops its events after it", async () => {
    const window = { path: '/e.json', from: new Date(10_000), until: new Date(20_000), sha256: '' };
    const h = harness(
      config([rule({ id: 'lab', preset: 'offensive', engagement: window }), rule({ id: 'mon' })], {
        concurrency: 5,
      }),
    );
    h.supervisor.event(line());
    // The lab's batch waits for its window without holding back the other rule's.
    expect(h.started.map((s) => s.batch.rule.id)).toEqual(['mon']);
    h.advance(10_000);
    h.supervisor.tick();
    expect(h.started.map((s) => s.batch.rule.id)).toEqual(['mon', 'lab']);
    h.advance(10_000);
    h.supervisor.tick();
    expect(h.written).toContainEqual(
      expect.objectContaining({ type: 'scope.expired', rule: 'lab' }),
    );
    h.supervisor.event(line());
    expect(h.started.map((s) => s.batch.rule.id)).toEqual(['mon', 'lab', 'mon']);
    expect(h.supervisor.stats()).toMatchObject({ events: { dropped: { window: 1 } } });
  });

  test('forgets the keys of a batch the full queue dropped, so a repeat is taken', async () => {
    const h = harness(config([rule({ dedupSeconds: 3_600 })], { queue: 1 }));
    h.supervisor.event(line({ key: 'a' }));
    h.supervisor.event(line({ key: 'b' }));
    h.supervisor.event(line({ key: 'c' }));
    expect(h.supervisor.stats()).toMatchObject({ events: { dropped: { queue: 1 } } });
    h.started[0]?.end();
    await h.settle();
    h.supervisor.event(line({ key: 'c' }));
    expect(h.supervisor.stats()).toMatchObject({ events: { deduplicated: 0 } });
  });

  test('forgets the keys of a batch whose session failed, so a repeat is taken', async () => {
    const h = harness(config([rule({ dedupSeconds: 3_600 })]));
    h.supervisor.event(line({ key: 'a', severity: 'critical' }));
    h.started[0]?.end(0, 'incomplete', undefined, { exit: 1, reason: 'error' });
    await h.settle();
    h.supervisor.event(line({ key: 'a', severity: 'critical' }));
    expect(h.started).toHaveLength(2);
    expect(h.supervisor.stats()).toMatchObject({ events: { deduplicated: 0 } });
    // A session that did not fail still holds its repeats back.
    h.started[1]?.end();
    await h.settle();
    h.supervisor.event(line({ key: 'a', severity: 'critical' }));
    expect(h.started).toHaveLength(2);
    expect(h.supervisor.stats()).toMatchObject({ events: { deduplicated: 1 } });
  });

  test('keeps the key a graver repeat holds when the session of an earlier event fails', async () => {
    const h = harness(config([rule({ dedupSeconds: 3_600 })]));
    h.supervisor.event(line({ key: 'a', severity: 'low' }));
    // Taken while the first session runs, since it is graver.
    h.supervisor.event(line({ key: 'a', severity: 'critical' }));
    h.started[0]?.end(0, 'incomplete', undefined, { exit: 1, reason: 'error' });
    await h.settle();
    expect(h.started).toHaveLength(2);
    h.supervisor.event(line({ key: 'a', severity: 'critical' }));
    expect(h.started).toHaveLength(2);
    expect(h.supervisor.stats()).toMatchObject({ events: { deduplicated: 1 } });
  });

  test("holds the batches that wait for a rule's window to its share, not the other rules' places", async () => {
    const window = {
      path: '/e.json',
      from: new Date(7 * 86_400_000),
      until: new Date(8 * 86_400_000),
      sha256: '',
    };
    const h = harness(
      config([
        rule({ id: 'lab', source: 'lab', preset: 'offensive', engagement: window }),
        rule({ id: 'ids', source: 'ids' }),
      ]),
    );
    for (let i = 0; i < 10; i += 1) h.supervisor.event(line({ source: 'lab', data: i }));
    expect(h.supervisor.stats()).toMatchObject({
      sessions: { queued: 5 },
      events: { dropped: { queue: 5 } },
    });
    h.supervisor.event(line({ source: 'ids', severity: 'critical', data: 'intrusion' }));
    expect(h.started.map((session) => session.batch.rule.id)).toEqual(['ids']);
  });

  test('holds a flooded rule to its share of the queue, and starts the gravest batch first', async () => {
    const h = harness(
      config([rule({ id: 'web', source: 'nginx' }), rule({ id: 'ids', source: 'suricata' })], {
        queue: 4,
      }),
    );
    for (let i = 0; i < 20; i += 1) h.supervisor.event(line({ source: 'nginx', data: i }));
    // One runs, two wait in the rule's two places, and the rest is dropped.
    expect(h.supervisor.stats()).toMatchObject({
      sessions: { started: 1, queued: 2 },
      events: { dropped: { queue: 17 } },
    });
    h.supervisor.event(line({ source: 'suricata', severity: 'critical', data: 'intrusion' }));
    expect(h.supervisor.stats()).toMatchObject({ sessions: { queued: 3 } });
    h.started[0]?.end();
    await h.settle();
    expect(h.started.map((session) => session.batch.rule.id)).toEqual(['web', 'ids']);
  });

  test('among batches equally grave, starts the one of the rule whose last session is the oldest', async () => {
    const h = harness(
      config([rule({ id: 'scans', source: 'ids' }), rule({ id: 'logins', source: 'sshd' })], {
        queue: 20,
        budget: { sessionsPerHour: 4, tokensPerHour: 1_000_000 },
      }),
    );
    for (let i = 0; i < 6; i += 1)
      h.supervisor.event(line({ source: 'ids', severity: 'high', data: `scan ${i}` }));
    h.supervisor.event(line({ source: 'sshd', severity: 'high', data: 'root login' }));
    h.supervisor.event(line({ source: 'sshd', severity: 'high', data: 'second login' }));
    // A batch less grave waits for every graver one, whatever its rule's turn.
    h.supervisor.event(line({ source: 'sshd', severity: 'low', data: 'a low one' }));
    for (let i = 0; i < 3; i += 1) {
      h.started[i]?.end();
      await h.settle();
    }
    // The flood of one rule does not take the hour's sessions before the other rule's first one.
    expect(h.started.map((session) => session.batch.events[0]?.line)).toEqual([
      expect.stringContaining('scan 0'),
      expect.stringContaining('root login'),
      expect.stringContaining('scan 1'),
      expect.stringContaining('second login'),
    ]);
  });

  test('lets a graver batch take the place of the least grave and newest of its rule', async () => {
    const h = harness(config([rule({ dedupSeconds: 3_600 })], { queue: 3 }));
    h.supervisor.event(line({ key: 'running' }));
    h.supervisor.event(line({ key: 'm', severity: 'medium' }));
    h.supervisor.event(line({ key: 'l1', severity: 'low' }));
    h.supervisor.event(line({ key: 'l2', severity: 'low' }));
    h.supervisor.event(line({ key: 'c', severity: 'critical' }));
    // A batch no graver than the least grave waiting is dropped itself.
    h.supervisor.event(line({ key: 'l3', severity: 'low' }));
    expect(h.supervisor.stats()).toMatchObject({
      sessions: { queued: 3 },
      events: { dropped: { queue: 2 } },
    });
    for (let i = 0; i < 4; i += 1) {
      h.started[i]?.end();
      await h.settle();
    }
    expect(h.started.map((session) => session.batch.events[0]?.key)).toEqual([
      'running',
      'c',
      'm',
      'l1',
    ]);
    // The dropped batch's key holds no repeat back.
    h.supervisor.event(line({ key: 'l2', severity: 'low' }));
    expect(h.supervisor.stats()).toMatchObject({ events: { deduplicated: 0 } });
  });

  test("drops a rule's less grave batches for the room of a graver event, and none when that is not enough", async () => {
    const event = (key: string, severity: string, size: number) =>
      line({ key, severity, data: 'x'.repeat(size) });
    const h = harness(config([rule()]), 3_000);
    h.supervisor.event(line({ key: 'running' }));
    h.supervisor.event(event('c1', 'critical', 1_000));
    h.supervisor.event(event('low', 'low', 200));
    // 2,000 more would not fit even without the low batch: nothing is dropped for them.
    h.supervisor.event(event('c2', 'critical', 2_000));
    expect(h.supervisor.stats()).toMatchObject({
      sessions: { queued: 2 },
      events: { dropped: { memory: 1 } },
    });
    // 1,800 more fit once the low batch is dropped.
    h.supervisor.event(event('c3', 'critical', 1_800));
    expect(h.supervisor.stats()).toMatchObject({
      sessions: { queued: 2 },
      events: { dropped: { memory: 2 } },
    });
    for (let i = 0; i < 3; i += 1) {
      h.started[i]?.end();
      await h.settle();
    }
    expect(h.started.map((session) => session.batch.events[0]?.key)).toEqual([
      'running',
      'c1',
      'c3',
    ]);
  });

  test('starts no session for a window that ended since the last tick', async () => {
    const window = { path: '/e.json', from: new Date(0), until: new Date(1_000), sha256: '' };
    const h = harness(config([rule({ preset: 'offensive', engagement: window })]));
    h.advance(1_500);
    h.supervisor.event(line({ severity: 'critical' }));
    expect(h.started).toHaveLength(0);
    expect(h.supervisor.stats()).toMatchObject({ events: { dropped: { window: 1 } } });
    // Dropped as the engagement's end planned: not routed at the shim's severity.
    expect(h.supervisor.pendingDropped()).toEqual(
      expect.not.objectContaining({ severity: expect.anything() }),
    );
  });

  test("drops a rule's queued batches once its window ends, without their severity", async () => {
    const window = { path: '/e.json', from: new Date(0), until: new Date(1_000), sha256: '' };
    const h = harness(config([rule({ preset: 'offensive', engagement: window })]));
    h.supervisor.event(line({ data: 'runs' }));
    h.supervisor.event(line({ data: 'waits', severity: 'critical' }));
    expect(h.supervisor.stats()).toMatchObject({ sessions: { queued: 1 } });
    h.advance(1_500);
    h.started[0]?.end();
    await h.settle();
    expect(h.supervisor.stats()).toMatchObject({
      sessions: { queued: 0 },
      events: { dropped: { window: 1 } },
    });
    expect(h.supervisor.pendingDropped()).toEqual(
      expect.not.objectContaining({ severity: expect.anything() }),
    );
  });

  test("drops a rule's batches waiting and open when its window ends, without their severity", () => {
    const window = { path: '/e.json', from: new Date(0), until: new Date(1_000), sha256: '' };
    const h = harness(
      config(
        [
          rule({
            preset: 'offensive',
            engagement: window,
            batch: { events: 2, seconds: 60, bytes: 65_536 },
          }),
        ],
        { concurrency: 1 },
      ),
    );
    // One session runs, one batch waits for its place and one is still open.
    h.supervisor.event(line({ data: 'a', severity: 'critical' }));
    h.supervisor.event(line({ data: 'b', severity: 'critical' }));
    h.supervisor.event(line({ data: 'c', severity: 'critical' }));
    h.supervisor.event(line({ data: 'd', severity: 'critical' }));
    h.supervisor.event(line({ data: 'e', severity: 'critical' }));
    expect(h.supervisor.stats()).toMatchObject({ sessions: { running: 1, queued: 1 } });
    h.advance(1_500);
    h.supervisor.tick();
    expect(h.written).toContainEqual(expect.objectContaining({ type: 'scope.expired' }));
    expect(h.supervisor.stats()).toMatchObject({
      sessions: { queued: 0 },
      events: { dropped: { window: 3 } },
    });
    expect(h.supervisor.pendingDropped()).toEqual(
      expect.not.objectContaining({ severity: expect.anything() }),
    );
  });

  test('settles a session whose usage may not count every request at no less than it reserved', async () => {
    const h = harness(
      config([rule({ maxTokens: 600 })], {
        concurrency: 5,
        budget: { sessionsPerHour: 100, tokensPerHour: 1_000 },
      }),
    );
    h.supervisor.event(line({ data: 1 }));
    h.started[0]?.end(100, 'incomplete');
    await h.settle();
    expect(h.supervisor.stats()).toMatchObject({ budget: { tokens: 600 } });
    // A clean one gives back what it did not spend.
    const clean = harness(
      config([rule({ maxTokens: 600 })], {
        budget: { sessionsPerHour: 100, tokensPerHour: 1_000 },
      }),
    );
    clean.supervisor.event(line({ data: 1 }));
    clean.started[0]?.end(100);
    await clean.settle();
    expect(clean.supervisor.stats()).toMatchObject({ budget: { tokens: 100 } });
  });

  test('lets an event dropped for room through again once there is room', async () => {
    const big = (key: string) => line({ data: 'x'.repeat(1_000), key });
    const h = harness(
      config([rule({ dedupSeconds: 3_600, batch: { events: 100, seconds: 60, bytes: 131_072 } })]),
      1_500,
    );
    h.supervisor.event(big('first'));
    h.supervisor.event(big('alert'));
    expect(h.supervisor.stats()).toMatchObject({ events: { dropped: { memory: 1 } } });
    // The held batch runs, freeing its room; the dropped alert, sent again, is taken.
    h.supervisor.closeInput();
    h.supervisor.event(big('alert'));
    expect(h.supervisor.stats()).toMatchObject({
      events: { deduplicated: 0, dropped: { memory: 1 } },
    });
  });

  test('holds a bounded number of bytes of events waiting, dropping the next past it', async () => {
    const big = (i: number) => line({ data: 'x'.repeat(1_000), key: `k${i}` });
    const h = harness(
      config([rule({ batch: { events: 100, seconds: 60, bytes: 131_072 } })]),
      3_000,
    );
    for (let i = 0; i < 4; i += 1) h.supervisor.event(big(i));
    expect(h.supervisor.stats()).toMatchObject({ events: { dropped: { memory: 2 } } });
    // Once the held batch runs, its bytes are free again.
    h.supervisor.closeInput();
    expect(h.started[0]?.batch.events).toHaveLength(2);
    h.supervisor.event(big(9));
    expect(h.supervisor.stats()).toMatchObject({ events: { dropped: { memory: 2 } } });
  });

  test("counts an attested event's attestation in the bytes it holds, besides its line", () => {
    const long = (prefix: string) => `${prefix}${'x'.repeat(120)}`;
    const payload = Buffer.from(
      JSON.stringify({
        issuer: long('issuer-'),
        sensor: long('sensor-'),
        asset: long('asset-'),
        source: 'suricata',
        severity: 'high',
        role: 'inbound-source',
        address: '203.0.113.77',
        rule: long('rule-'),
        flow: long('flow-'),
        observedAt: '2026-12-07T13:00:00Z',
      }),
    ).toString('base64url');
    const producer = { producer: { uid: 990, sources: new Set(['suricata']) } };
    const attested = (key: string) =>
      line({ source: 'suricata', severity: 'high', key, attestation: { v: 1, payload } });
    const plain = (key: string) => line({ source: 'suricata', severity: 'high', key, data: 'y' });
    const batch = { events: 100, seconds: 60, bytes: 131_072 };
    // A share that holds two of either line, but not two lines with their attestations.
    const share = 2 * payload.length + 1_000;
    const h = harness(config([rule({ source: 'suricata', batch })]), share);
    h.supervisor.event(attested('a'), producer);
    h.supervisor.event(attested('b'), producer);
    expect(h.supervisor.stats()).toMatchObject({ events: { dropped: { memory: 1 } } });
    const without = harness(config([rule({ source: 'suricata', batch })]), share);
    without.supervisor.event(plain('a'));
    without.supervisor.event(plain('b'));
    expect(without.supervisor.stats()).toMatchObject({ events: { dropped: { memory: 0 } } });
  });

  test('when its input closes, runs what it holds and is idle once the sessions end', async () => {
    const h = harness(config([rule({ batch: { events: 10, seconds: 60, bytes: 65_536 } })]));
    h.supervisor.event(line());
    let idle = false;
    void h.supervisor.idle.then(() => {
      idle = true;
    });
    h.supervisor.closeInput();
    expect(h.started).toHaveLength(1);
    await h.settle();
    expect(idle).toBe(false);
    h.started[0]?.end();
    await h.settle();
    expect(idle).toBe(true);
    // Which input closed is the daemon's to tell; the supervisor writes the session.
    expect(h.written.map((record) => record.type)).toEqual(['session']);
  });

  test('takes back the place and the reservation of a session without its record, and tells the fault', async () => {
    const h = harness(
      config([rule({ maxTokens: 600, dedupSeconds: 60 })], {
        budget: { sessionsPerHour: 100, tokensPerHour: 1_000 },
      }),
    );
    h.supervisor.event(line({ data: 1, key: 'k', severity: 'critical' }));
    h.started[0]?.lose(new Error('the record could not be made'));
    await h.settle();
    expect(h.faults).toEqual([new Error('the record could not be made')]);
    expect(h.supervisor.health()).toMatchObject({ running: 0, started: 1, failed: 1 });
    // Its events are dropped at their severity: the alert lost with it is told as one.
    expect(h.supervisor.pendingDropped()).toMatchObject({ unrecorded: 1, severity: 'critical' });
    // Its reservation is kept whole: what it spent is not known.
    expect(h.supervisor.stats()).toMatchObject({ budget: { sessions: 1, tokens: 600 } });
    // Its events were not seen through: a repeat is taken.
    h.supervisor.event(line({ data: 2, key: 'k' }));
    expect(h.started).toHaveLength(1);
    expect(h.supervisor.stats()).toMatchObject({ events: { deduplicated: 0 } });
    await h.supervisor.stop();
  });

  test('takes back the reservation of a session that could not be started, tells the fault and starts no other', () => {
    const window = { path: '/e.json', from: new Date(1_000), until: new Date(9_000), sha256: '' };
    let clock = 0;
    const faults: unknown[] = [];
    const starts: Batch[] = [];
    const supervisor = new Supervisor({
      config: config(
        [rule({ preset: 'offensive', engagement: window, maxTokens: 600, dedupSeconds: 60 })],
        { concurrency: 2, budget: { sessionsPerHour: 100, tokensPerHour: 10_000 } },
      ),
      now: () => clock,
      monotonic: () => clock,
      fault: (error) => faults.push(error),
      write: () => {},
      start: (batch) => {
        starts.push(batch);
        throw new Error('the session could not be started');
      },
    });
    // Two batches wait for the window, which opens for both at once.
    supervisor.event(line({ data: 1, key: 'k', severity: 'critical' }));
    supervisor.event(line({ data: 2, key: 'other' }));
    clock = 1_000;
    supervisor.tick();
    expect(faults).toEqual([new Error('the session could not be started')]);
    // The daemon stops on the fault: the other batch waits, to be dropped as the drain drops it.
    expect(starts).toHaveLength(1);
    expect(supervisor.health()).toMatchObject({ running: 0, queued: 1, started: 1, failed: 1 });
    // Its events are dropped at their severity: the alert lost with it is told as one.
    expect(supervisor.pendingDropped()).toMatchObject({ unrecorded: 1, severity: 'critical' });
    // Its reservation is kept whole, never left as one running.
    expect(supervisor.stats()).toMatchObject({ budget: { sessions: 1, tokens: 600 } });
    // Its events were not seen through: a repeat is taken.
    supervisor.event(line({ data: 3, key: 'k' }));
    expect(supervisor.stats()).toMatchObject({ events: { deduplicated: 0 } });
  });

  test('a drain ends with a session that loses its record as it is cancelled', async () => {
    const faults: unknown[] = [];
    const supervisor = new Supervisor({
      config: config([rule()]),
      now: () => 0,
      write: () => {},
      fault: (error) => faults.push(error),
      start: (batch) => {
        let lose: (error: Error) => void = () => {};
        const record = new Promise<SessionRecord>((_, reject) => {
          lose = reject;
        });
        return {
          id: 's',
          batch,
          overdueAt: Number.POSITIVE_INFINITY,
          cancel: () => lose(new Error('lost as it was cancelled')),
          kill: () => {},
          record,
        };
      },
    });
    supervisor.event(line());
    await supervisor.stop();
    expect(faults).toEqual([new Error('lost as it was cancelled')]);
    expect(supervisor.health()).toMatchObject({ running: 0, failed: 1 });
  });

  test('when stopped, drops what waits and cancels what runs', async () => {
    const h = harness(config([rule()], { queue: 5 }));
    for (let i = 0; i < 3; i += 1) h.supervisor.event(line({ data: i }));
    await h.supervisor.stop();
    expect(h.started).toHaveLength(1);
    expect(h.started[0]?.cancelled).toBe(true);
    expect(h.supervisor.stats()).toMatchObject({ events: { dropped: { stopped: 2 } } });
    h.supervisor.event(line());
    expect(h.supervisor.stats()).toMatchObject({ events: { received: 3 } });
  });

  test('tells the highest severity among the events it dropped, at the end and once a minute', async () => {
    const h = harness(config([rule()], { queue: 5 }));
    h.supervisor.event(line({ data: 'runs', severity: 'critical' }));
    h.supervisor.event(line({ data: 'waits', severity: 'critical' }));
    h.supervisor.event(line({ data: 'waits too', severity: 'low' }));
    h.supervisor.invalidLine();
    await h.supervisor.stop();
    expect(h.supervisor.pendingDropped()).toEqual({
      type: 'events.dropped',
      invalid: 1,
      unrouted: 0,
      queue: 0,
      window: 0,
      stopped: 2,
      memory: 0,
      unrecorded: 0,
      severity: 'critical',
    });

    // Lines that are not events, and events without a severity, have none to tell.
    const minute = harness(config([rule()]));
    minute.supervisor.invalidLine();
    minute.supervisor.event(line({ source: 'nobody' }));
    minute.advance(60_000);
    minute.supervisor.tick();
    minute.supervisor.event(line({ source: 'nobody', severity: 'high' }));
    minute.advance(60_000);
    minute.supervisor.tick();
    const reports = minute.written.filter((record) => record.type === 'events.dropped');
    expect(reports).toEqual([
      expect.not.objectContaining({ severity: expect.anything() }),
      expect.objectContaining({ unrouted: 1, invalid: 0, severity: 'high' }),
    ]);
  });
});

describe('HourlyBudget', () => {
  test('with MCP calls limited, holds a session only when the calls its rule may make fit, and settles at those made', () => {
    let now = 0;
    const budget = new HourlyBudget(
      { sessionsPerHour: 10, tokensPerHour: 1_000, mcpCallsPerHour: 60 },
      () => now,
    );
    const first = budget.reserve(100, 50);
    expect(first).not.toBeNull();
    expect(budget.usage()).toEqual({ sessions: 1, tokens: 100, mcpCalls: 50 });
    // Fifty reserved leave ten: a rule that may make twenty waits.
    expect(budget.reserve(100, 20)).toBeNull();
    first?.settle(80, 12);
    expect(budget.usage()).toEqual({ sessions: 1, tokens: 80, mcpCalls: 12 });
    expect(budget.reserve(100, 20)).not.toBeNull();
    // An hour after they were spent, they leave the budget.
    now = 3_600_001;
    expect(budget.usage()).toMatchObject({ mcpCalls: 20 });
  });

  test('counts no MCP calls, and says none, when it does not limit them', () => {
    const budget = new HourlyBudget({ sessionsPerHour: 10, tokensPerHour: 1_000 });
    expect(budget.reserve(100, 5_000)).not.toBeNull();
    expect(budget.usage()).toEqual({ sessions: 1, tokens: 100 });
  });
  test("counts a session's tokens for an hour from when they were spent, its end", () => {
    let now = 0;
    const budget = new HourlyBudget({ sessionsPerHour: 10, tokensPerHour: 1_000_000 }, () => now);
    const long = budget.reserve(1_000_000);
    // Two hours later the session ends, having spent its limit: those tokens are of this hour.
    now = 7_200_000;
    long?.settle(1_000_000);
    expect(budget.usage()).toEqual({ sessions: 0, tokens: 1_000_000 });
    expect(budget.reserve(1)).toBeNull();
    expect(budget.retryIn()).toBe(3_600_000);
    now = 7_200_000 + 3_600_001;
    expect(budget.reserve(1)).not.toBeNull();
  });

  test('reserves within the hour, settles at what was spent, and keeps a running reservation', () => {
    let now = 0;
    const budget = new HourlyBudget({ sessionsPerHour: 2, tokensPerHour: 1_000 }, () => now);
    const first = budget.reserve(600);
    expect(first).not.toBeNull();
    expect(budget.reserve(600)).toBeNull();
    const second = budget.reserve(400);
    expect(budget.reserve(1)).toBeNull();
    first?.settle(100);
    expect(budget.usage()).toEqual({ sessions: 2, tokens: 500 });
    // Past the hour, the session settled at 0 leaves it; the running one stays, however old.
    now = 3_600_001;
    expect(budget.usage()).toEqual({ sessions: 1, tokens: 400 });
    expect(budget.retryIn()).toBeNull();
    // Settled now, its tokens count for an hour from now; it started too long ago to count as a
    // session of this hour.
    second?.settle(50);
    expect(budget.usage()).toEqual({ sessions: 0, tokens: 50 });
    expect(budget.retryIn()).toBe(3_600_000);
  });

  test('takes a released reservation back whole, and tells each change', () => {
    let changes = 0;
    const budget = new HourlyBudget(
      { sessionsPerHour: 1, tokensPerHour: 1_000 },
      () => 0,
      () => {
        changes += 1;
      },
    );
    budget.reserve(600)?.release();
    expect(budget.usage()).toEqual({ sessions: 0, tokens: 0 });
    budget.reserve(1_000)?.settle(10);
    expect(changes).toBe(4);
  });
});

describe('Supervisor with its budget kept in a file', () => {
  // A supervisor whose writes of the budget the test answers.
  const kept = (cfg: DaemonConfig, extra: Partial<SupervisorDeps> = {}) => {
    let clock = 0;
    // How far the date was moved from the monotonic clock.
    let shift = 0;
    const answers: ((problem: string | null) => void)[] = [];
    const started: Batch[] = [];
    const budget = new HourlyBudget(cfg.budget, () => clock);
    const supervisor = new Supervisor({
      config: cfg,
      now: () => clock + shift,
      monotonic: () => clock,
      fault: unexpected,
      write: () => {},
      budget,
      persist: () => new Promise((resolve) => answers.push(resolve)),
      start: (batch) => {
        started.push(batch);
        return {
          id: `s${started.length}`,
          batch,
          overdueAt: Number.POSITIVE_INFINITY,
          cancel: () => {},
          kill: () => {},
          record: new Promise<SessionRecord>(() => {}),
        };
      },
      ...extra,
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    return {
      supervisor,
      budget,
      answers,
      started,
      settle,
      advance: (ms: number) => (clock += ms),
      shiftDate: (ms: number) => (shift += ms),
    };
  };

  test('starts no other session once one could not be started, of the reservations written with it', async () => {
    const faults: unknown[] = [];
    let starts = 0;
    const k = kept(
      config([rule({ id: 'a', source: 'a' }), rule({ id: 'b', source: 'b' })], { concurrency: 2 }),
      {
        fault: (error) => faults.push(error),
        start: () => {
          starts += 1;
          throw new Error('the session could not be spawned');
        },
      },
    );
    k.supervisor.event(line({ source: 'a' }));
    k.supervisor.event(line({ source: 'b' }));
    expect(k.answers).toHaveLength(2);
    // One write answers both.
    for (const answer of k.answers) answer(null);
    await k.settle();
    expect(starts).toBe(1);
    expect(faults).toHaveLength(1);
    // The session that could not start keeps its reservation whole; the other's is released.
    expect(k.budget.usage()).toEqual({ sessions: 1, tokens: 10_000 });
    k.supervisor.event(line({ source: 'b', data: 2 }));
    expect(k.answers).toHaveLength(2);
  });

  test('starts no session for a window that ended while its reservation was written', async () => {
    const window = { path: '/e.json', from: new Date(0), until: new Date(1_000), sha256: '' };
    const k = kept(config([rule({ preset: 'offensive', engagement: window })]));
    k.supervisor.event(line({ severity: 'high' }));
    expect(k.answers).toHaveLength(1);
    k.advance(1_500);
    k.answers[0]?.(null);
    await k.settle();
    expect(k.started).toHaveLength(0);
    expect(k.budget.usage()).toEqual({ sessions: 0, tokens: 0 });
    expect(k.supervisor.stats()).toMatchObject({ events: { dropped: { window: 1 } } });
  });

  test('starts no session for a window the date was set back before while its reservation was written', async () => {
    const window = { path: '/e.json', from: new Date(1_000), until: new Date(60_000), sha256: '' };
    const k = kept(config([rule({ preset: 'offensive', engagement: window })]));
    k.advance(2_000);
    k.supervisor.event(line({ severity: 'high' }));
    expect(k.answers).toHaveLength(1);
    k.shiftDate(-1_500);
    k.answers[0]?.(null);
    await k.settle();
    expect(k.started).toHaveLength(0);
    expect(k.budget.usage()).toEqual({ sessions: 0, tokens: 0 });
    // It waits for its window, and starts once it opens.
    expect(k.supervisor.health()).toMatchObject({ queued: 1 });
    k.shiftDate(1_500);
    k.supervisor.tick();
    k.answers[1]?.(null);
    await k.settle();
    expect(k.started).toHaveLength(1);
  });

  test("counts a reservation being written as its rule's turn", async () => {
    const k = kept(
      config([rule({ id: 'a', source: 'a' }), rule({ id: 'b', source: 'b' })], { concurrency: 2 }),
    );
    // A failed write holds the reservations back while the batches gather.
    k.supervisor.event(line({ source: 'a', data: 1 }));
    k.answers[0]?.('the budget file /b.json cannot be written: ENOSPC');
    await k.settle();
    k.supervisor.event(line({ source: 'a', data: 2 }));
    k.supervisor.event(line({ source: 'b', data: 3 }));
    k.advance(5_000);
    k.supervisor.tick();
    // Both places are reserved at once: the second goes to the other rule, not to a's next batch.
    expect(k.answers).toHaveLength(3);
    for (const answer of k.answers.slice(1)) answer(null);
    await k.settle();
    expect(k.started.map((batch) => batch.rule.id).sort()).toEqual(['a', 'b']);
  });

  test('starts a session only once its reservation is written, and holds its place meanwhile', async () => {
    const k = kept(config([rule()], { concurrency: 1 }));
    k.supervisor.event(line({ data: 1 }));
    k.supervisor.event(line({ data: 2 }));
    expect(k.started).toHaveLength(0);
    // The second batch waits for the place the first holds while its reservation is written.
    expect(k.answers).toHaveLength(1);
    expect(k.budget.usage()).toEqual({ sessions: 1, tokens: 10_000 });
    k.answers[0]?.(null);
    await k.settle();
    expect(k.started).toHaveLength(1);
    expect(k.answers).toHaveLength(1);
  });

  test('releases the reservation when the budget file cannot be written, and tries again later', async () => {
    const k = kept(config([rule()]));
    k.supervisor.event(line({ severity: 'critical' }));
    k.answers[0]?.('the budget file /b.json cannot be written: ENOSPC');
    await k.settle();
    expect(k.started).toHaveLength(0);
    expect(k.budget.usage()).toEqual({ sessions: 0, tokens: 0 });
    expect(k.supervisor.health()).toMatchObject({ queued: 1 });
    k.advance(1_000);
    k.supervisor.tick();
    expect(k.answers).toHaveLength(1);
    k.advance(5_000);
    k.supervisor.tick();
    expect(k.answers).toHaveLength(2);
    k.answers[1]?.(null);
    await k.settle();
    expect(k.started).toHaveLength(1);
  });

  test('releases the reservation of a batch dropped while it was written, as when the daemon stops', async () => {
    const k = kept(config([rule()]));
    k.supervisor.event(line({ severity: 'high' }));
    await k.supervisor.stop();
    k.answers[0]?.(null);
    await k.settle();
    expect(k.started).toHaveLength(0);
    expect(k.budget.usage()).toEqual({ sessions: 0, tokens: 0 });
    expect(k.supervisor.pendingDropped()).toMatchObject({ stopped: 1, severity: 'high' });
  });
});

describe('LineSplitter with resync', () => {
  test('drops a line too long and goes on at the next, where it would otherwise stop', () => {
    const lines: string[] = [];
    let overflows = 0;
    const splitter = new LineSplitter(
      8,
      (line) => lines.push(line),
      () => (overflows += 1),
      true,
    );
    splitter.push(Buffer.from('ok\nmuch too long'));
    splitter.push(Buffer.from(' still\nnext\n'));
    expect(lines).toEqual(['ok', 'next']);
    expect(overflows).toBe(1);
    const strict: string[] = [];
    const stopping = new LineSplitter(
      8,
      (line) => strict.push(line),
      () => {},
    );
    stopping.push(Buffer.from('ok\nmuch too long\nnext\n'));
    expect(strict).toEqual(['ok']);
  });

  test('passes on a last line without its newline when the stream ends, not the rest of one too long', () => {
    const lines: string[] = [];
    const splitter = new LineSplitter(
      8,
      (line) => lines.push(line),
      () => {},
      true,
    );
    splitter.push(Buffer.from('ok\nlast'));
    splitter.end();
    expect(lines).toEqual(['ok', 'last']);
    const cut: string[] = [];
    const skipping = new LineSplitter(
      8,
      (line) => cut.push(line),
      () => {},
      true,
    );
    skipping.push(Buffer.from('much too long'));
    skipping.end();
    expect(cut).toEqual([]);
  });
});

describe('Supervisor and its notifications', () => {
  test("writes a session's record with the batch it ran, and the notifications in the statistics", async () => {
    const written: [OutputRecord, Batch | undefined][] = [];
    const supervisor = new Supervisor({
      config: config([rule({ dedupSeconds: 60 })]),
      now: () => 0,
      write: (record, batch) => written.push([record, batch]),
      fault: unexpected,
      notificationStats: () => ({ suppressed: 2 }),
      start: (batch) => ({
        id: 's',
        batch,
        overdueAt: Number.POSITIVE_INFINITY,
        cancel: () => {},
        kill: () => {},
        record: Promise.resolve({
          v: 1,
          type: 'session',
          id: 's',
          rule: batch.rule.id,
          preset: batch.rule.preset,
          startedAt: '',
          endedAt: '',
          events: batch.events.length,
          reduced: false,
          exit: 0,
          reason: 'done',
          codes: [],
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, estimated: 0 },
          accounting: 'complete',
          findings: [],
          report: '',
          evidence: null,
        } as SessionRecord),
      }),
    });
    supervisor.event(line({ key: '10.0.0.7' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const [record, batch] = written.find(([candidate]) => candidate.type === 'session') ?? [];
    expect(record?.id).toBe('s');
    // Repeats of its findings are told by the keys of the batch's events.
    expect(batch?.events.map((event) => event.key)).toEqual(['10.0.0.7']);
    expect(supervisor.stats().notifications).toEqual({ suppressed: 2 });
  });
});

// A rule that runs every `everyMs`, without a source.
const periodic = (everyMs: number, extra: Partial<DaemonRule> = {}): DaemonRule => {
  const { source: _, ...rest } = rule({ id: 'p', ...extra });
  return { ...rest, everyMs };
};

describe('Supervisor with a periodic rule', () => {
  test('runs it a whole interval after the start and every interval after, without events', async () => {
    const h = harness(config([periodic(60_000)]));
    h.advance(59_000);
    h.supervisor.tick();
    expect(h.started).toHaveLength(0);
    h.advance(1_000);
    h.supervisor.tick();
    expect(h.started).toHaveLength(1);
    expect(h.started[0]?.batch.events).toEqual([]);
    h.started[0]?.end();
    await h.settle();
    h.advance(60_000);
    h.supervisor.tick();
    expect(h.started).toHaveLength(2);
  });

  test('passes a run over while its last session has not ended, and counts it', async () => {
    const h = harness(config([periodic(60_000)]));
    h.advance(60_000);
    h.supervisor.tick();
    h.advance(60_000);
    h.supervisor.tick();
    expect(h.started).toHaveLength(1);
    expect(h.supervisor.stats()).toMatchObject({ sessions: { skipped: 1 } });
    h.started[0]?.end();
    await h.settle();
    h.advance(60_000);
    h.supervisor.tick();
    expect(h.started).toHaveLength(2);
  });

  test('keeps the daemon going when the input ends, until no periodic rule can run', async () => {
    const window = { path: '/e.json', from: new Date(0), until: new Date(90_000), sha256: '' };
    const h = harness(config([periodic(60_000, { preset: 'offensive', engagement: window })]));
    let idle = false;
    void h.supervisor.idle.then(() => {
      idle = true;
    });
    h.supervisor.closeInput();
    await h.settle();
    expect(idle).toBe(false);
    h.advance(60_000);
    h.supervisor.tick();
    h.started[0]?.end();
    await h.settle();
    h.advance(60_000);
    h.supervisor.tick();
    expect(h.started).toHaveLength(1);
    // Its window ended: nothing is left to run.
    await h.settle();
    expect(idle).toBe(true);
  });

  test('runs a long interval first an hour after the start, so that daily restarts do not starve it', () => {
    const h = harness(config([periodic(24 * 3_600_000)]));
    h.advance(3_600_000 - 1_000);
    h.supervisor.tick();
    expect(h.started).toHaveLength(0);
    h.advance(1_000);
    h.supervisor.tick();
    expect(h.started).toHaveLength(1);
  });

  test('counts a run the full queue has no room for', () => {
    const h = harness(config([periodic(60_000), rule({ id: 'busy' })], { queue: 1 }));
    // One session runs, one batch waits: the queue is full.
    h.supervisor.event(line());
    h.supervisor.event(line());
    h.advance(60_000);
    h.supervisor.tick();
    expect(h.started.map((session) => session.batch.rule.id)).toEqual(['busy']);
    expect(h.supervisor.stats()).toMatchObject({ sessions: { skipped: 1, queued: 1 } });
  });
});

describe('Supervisor statistics', () => {
  test('counts a session the daemon cancelled apart from one that failed', async () => {
    const outcomes: Partial<SessionRecord>[] = [
      { failure: 'cancelled', reason: 'aborted' },
      { reason: 'error' },
      // Cancelled once its task had ended with an error: it failed, as its notification says.
      { failure: 'cancelled', reason: 'error' },
    ];
    const supervisor = new Supervisor({
      config: config([rule()], { concurrency: 3 }),
      now: () => 0,
      write: () => {},
      fault: unexpected,
      start: (batch) => ({
        id: 's',
        batch,
        overdueAt: Number.POSITIVE_INFINITY,
        cancel: () => {},
        kill: () => {},
        record: Promise.resolve({
          v: 1,
          type: 'session',
          id: 's',
          rule: batch.rule.id,
          preset: batch.rule.preset,
          startedAt: '',
          endedAt: '',
          events: 1,
          reduced: false,
          exit: 1,
          codes: [],
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, estimated: 0 },
          accounting: 'complete',
          findings: [],
          report: '',
          evidence: null,
          ...outcomes.shift(),
        } as SessionRecord),
      }),
    });
    for (let index = 0; index < 3; index += 1) supervisor.event(line());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(supervisor.stats()).toMatchObject({ sessions: { started: 3, failed: 2, cancelled: 1 } });
  });
});
