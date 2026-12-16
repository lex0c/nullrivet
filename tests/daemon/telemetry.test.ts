import { afterAll, describe, expect, test } from 'bun:test';
import type { DaemonRule, DaemonTelemetry } from '../../src/daemon/config.ts';
import type { Batch } from '../../src/daemon/events.ts';
import type { Notification } from '../../src/daemon/notifications.ts';
import type { SessionRecord } from '../../src/daemon/session.ts';
import type { OutputRecord } from '../../src/daemon/supervisor.ts';
import {
  type DaemonSnapshot,
  INSTRUMENTS,
  type StartMetrics,
  Telemetry,
  type TelemetryDeps,
} from '../../src/daemon/telemetry.ts';
import type {
  ExportOutcome,
  MetricsOptions,
  Observation,
  TelemetryFault,
} from '../../src/telemetry/otlp.ts';
import { startMetrics } from '../../src/telemetry/otlp.ts';

const rule = (extra: Partial<DaemonRule> = {}): DaemonRule => ({
  id: 'ssh',
  source: 'sshd',
  preset: 'monitor',
  cwd: '/work',
  model: 'ollama/qwen2.5-coder:7b',
  objective: 'Classify the events. MARKER-objective',
  batch: { events: 1, seconds: 60, bytes: 65_536 },
  dedupSeconds: 0,
  timeoutMs: 60_000,
  maxTokens: 10_000,
  vm: false,
  ...extra,
});

const SETTINGS: DaemonTelemetry = {
  endpoint: 'http://127.0.0.1:1',
  metricsUrl: 'http://127.0.0.1:1/v1/metrics',
  protocol: 'http/json',
  timeoutMs: 5_000,
  headers: { Authorization: { scheme: 'Bearer', value: 'otlp-token-secret' } },
  metrics: { intervalMs: 3_600_000 },
  resource: { 'deployment.environment.name': 'production' },
};

const snapshot = (): DaemonSnapshot => ({
  counts: {
    events: {
      received: 12,
      deduplicated: 2,
      dropped: {
        invalid: 1,
        unrouted: 3,
        queue: 0,
        window: 0,
        stopped: 0,
        memory: 0,
        unrecorded: 0,
      },
    },
    sessions: { started: 4, failed: 1, cancelled: 0, skipped: 2, running: 1, queued: 3 },
    findings: 5,
    budget: { sessions: 4, tokens: 9_000, mcpCalls: 2 },
  },
  health: {
    running: 1,
    queued: 3,
    started: 4,
    failed: 1,
    dropped: 4,
    budgetHeld: true,
    overdue: 0,
    stalledChecks: 1,
  },
  notifications: { phone: { sent: 3, failed: 1, dropped: 0, limited: 0, suppressed: 2 } },
  heartbeat: { sent: 10, failed: 1, withheld: 0 },
  canaries: {
    received: 6,
    sent: 5,
    failed: 0,
    limited: 1,
    refused: 0,
    unknown: 0,
    checks: [
      {
        source: 'canary.tetragon',
        key: 'vm-prod-01',
        received: 6,
        sent: 5,
        failed: 0,
        limited: 1,
        refused: 0,
      },
    ],
  },
  socket: { connections: 2, refused: 1, evicted: 0 },
});

// Starts the telemetry with an export that keeps what it is given, in place of the SDK's.
const started = async (extra: Partial<TelemetryDeps> = {}) => {
  const written: OutputRecord[] = [];
  const recorded: Observation[] = [];
  let options: MetricsOptions | undefined;
  let clock = 1_000;
  const load = async (): Promise<StartMetrics> => (given) => {
    options = given;
    return {
      record: (name, value, attributes) =>
        recorded.push({ name, value, ...(attributes === undefined ? {} : { attributes }) }),
      shutdown: async () => true,
    };
  };
  const telemetry = await Telemetry.start({
    config: {
      budget: { sessionsPerHour: 30, tokensPerHour: 2_000_000, mcpCallsPerHour: 50 },
      rules: [rule()],
      telemetry: SETTINGS,
    },
    version: '9.9.9',
    snapshot,
    write: (record) => written.push(record),
    secrets: [{ value: 'otlp-token-secret', what: 'header Authorization of the telemetry' }],
    monotonic: () => clock,
    load,
    ...extra,
  });
  return {
    telemetry,
    written,
    recorded,
    options: () => {
      if (options === undefined) throw new Error('the export was not started');
      return options;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
};

const declaredIn = (observation: Observation, options: MetricsOptions): boolean => {
  const spec = options.instruments.find((instrument) => instrument.name === observation.name);
  return (
    spec !== undefined &&
    Object.keys(observation.attributes ?? {}).every((key) => spec.attributes.includes(key))
  );
};

const session = (extra: Partial<SessionRecord> = {}): SessionRecord => ({
  v: 1,
  type: 'session',
  id: 'session-id-1',
  rule: 'ssh',
  preset: 'monitor',
  startedAt: '2026-12-16T10:00:00.000Z',
  endedAt: '2026-12-16T10:01:00.000Z',
  events: 2,
  reduced: false,
  exit: 0,
  reason: 'done',
  message: 'MARKER-message',
  codes: ['provider.retry'],
  tokens: { input: 1_000, output: 200, cacheRead: 50, cacheWrite: 0, estimated: 300 },
  accounting: 'complete',
  findings: [
    {
      title: 'MARKER-title',
      category: 'MARKER-category',
      summary: 'MARKER-summary',
      evidence: ['MARKER-evidence 10.1.2.3'],
      actionRequired: true,
      action: 'MARKER-action',
      modelSeverity: 'high',
      severity: 'high',
    },
    {
      title: 'MARKER-title-2',
      category: 'auth',
      summary: 's',
      evidence: [],
      actionRequired: false,
      modelSeverity: 'low',
      severity: 'low',
    },
  ],
  report: 'MARKER-report',
  evidence: { path: '/MARKER-path/log.jsonl', declared: null, verified: 'complete' },
  stderr: 'MARKER-stderr',
  ...extra,
});

const batch = (extra: Partial<Batch> = {}): Batch => ({
  rule: rule(),
  events: [{ source: 'sshd', line: 'MARKER-event Failed password for root from 10.9.9.9' }],
  receivedAt: 100,
  queuedAt: 400,
  startedAt: 900,
  ...extra,
});

describe('Telemetry', () => {
  test('starts the export with the resource of the daemon and the operator, and the headers composed', async () => {
    const { options } = await started();
    const given = options();
    expect(given.url).toBe(SETTINGS.metricsUrl);
    expect(given.headers).toEqual({ Authorization: 'Bearer otlp-token-secret' });
    expect(Object.keys(given.resource).sort()).toEqual([
      'deployment.environment.name',
      'service.instance.id',
      'service.name',
      'service.version',
    ]);
    expect(given.resource).toMatchObject({
      'service.name': 'nullrivet',
      'service.version': '9.9.9',
      'deployment.environment.name': 'production',
    });
    expect(given.resource['service.instance.id']).toMatch(/^[0-9a-f-]{36}$/);
    // Another start is another instance.
    const other = await started();
    expect(other.options().resource['service.instance.id']).not.toBe(
      given.resource['service.instance.id'],
    );
  });

  test("observes the daemon's counts as instruments it declares, by known reasons only", async () => {
    const { options } = await started();
    const observations = options().observe();
    for (const observation of observations) {
      expect(`${observation.name} ${JSON.stringify(observation.attributes)}`).toSatisfy(() =>
        declaredIn(observation, options()),
      );
    }
    const value = (name: string, attributes?: Record<string, string>) =>
      observations.find(
        (observation) =>
          observation.name === name &&
          JSON.stringify(observation.attributes ?? {}) === JSON.stringify(attributes ?? {}),
      )?.value;
    expect(value('nullrivet.daemon.events.received')).toBe(12);
    expect(value('nullrivet.daemon.events.dropped', { 'nullrivet.reason': 'unrouted' })).toBe(3);
    expect(value('nullrivet.daemon.queue.depth')).toBe(3);
    expect(value('nullrivet.daemon.budget.held')).toBe(1);
    expect(value('nullrivet.daemon.budget.used', { 'nullrivet.budget.resource': 'tokens' })).toBe(
      9_000,
    );
    expect(
      value('nullrivet.daemon.budget.limit', { 'nullrivet.budget.resource': 'mcp_calls' }),
    ).toBe(50);
    expect(
      value('nullrivet.daemon.notifications', {
        'nullrivet.channel': 'phone',
        'nullrivet.outcome': 'suppressed',
      }),
    ).toBe(2);
    expect(value('nullrivet.daemon.heartbeat.beats', { 'nullrivet.outcome': 'sent' })).toBe(10);
    expect(value('nullrivet.daemon.canaries', { 'nullrivet.outcome': 'limited' })).toBe(1);
    expect(value('nullrivet.daemon.socket.rejected', { 'nullrivet.reason': 'refused' })).toBe(1);
    expect(value('nullrivet.telemetry.exports', { 'nullrivet.outcome': 'failed' })).toBe(0);
    // The canaries' checks are counted together: a check's key is the operator's, but one series
    // per key would grow with them.
    expect(JSON.stringify(observations)).not.toContain('vm-prod-01');
  });

  test("records a session's durations, tokens, findings and evidence, by the rule's names", async () => {
    const { telemetry, recorded, advance } = await started();
    advance(-1_000 + 60_900);
    telemetry.sessionEnded(session(), batch());
    const of = (name: string) => recorded.filter((observation) => observation.name === name);
    expect(of('nullrivet.daemon.session.duration')).toEqual([
      {
        name: 'nullrivet.daemon.session.duration',
        value: 60,
        attributes: {
          'nullrivet.rule': 'ssh',
          'nullrivet.preset': 'monitor',
          'nullrivet.outcome': 'done',
        },
      },
    ]);
    expect(of('nullrivet.daemon.queue.wait')).toEqual([
      { name: 'nullrivet.daemon.queue.wait', value: 0.5, attributes: { 'nullrivet.rule': 'ssh' } },
    ]);
    // Reported and estimated tokens are told apart, each counted once.
    expect(of('nullrivet.daemon.tokens').map((observation) => observation.value)).toEqual([
      1_000, 200, 50,
    ]);
    expect(of('nullrivet.daemon.tokens.estimated')).toEqual([
      {
        name: 'nullrivet.daemon.tokens.estimated',
        value: 300,
        attributes: { 'nullrivet.rule': 'ssh', 'nullrivet.model': 'ollama/qwen2.5-coder:7b' },
      },
    ]);
    expect(of('nullrivet.daemon.findings').map((observation) => observation.attributes)).toEqual([
      { 'nullrivet.rule': 'ssh', 'nullrivet.severity': 'high' },
      { 'nullrivet.rule': 'ssh', 'nullrivet.severity': 'low' },
    ]);
    expect(of('nullrivet.daemon.evidence.verifications')[0]?.attributes).toEqual({
      'nullrivet.rule': 'ssh',
      'nullrivet.verdict': 'complete',
    });
    const failed = await started();
    failed.telemetry.sessionEnded(
      session({ reason: 'error', failure: 'deadline', evidence: null, findings: [] }),
      batch(),
    );
    expect(
      failed.recorded.find(
        (observation) => observation.name === 'nullrivet.daemon.session.duration',
      )?.attributes?.['nullrivet.outcome'],
    ).toBe('deadline');
  });

  test('times an alert from the first event of its batch to its delivery', async () => {
    const { telemetry, recorded, advance } = await started();
    advance(2_500);
    const notification = { type: 'finding' } as Notification;
    telemetry.delivered('phone', notification, 500);
    // A notification of no batch of events, as a daemon's own, is not timed.
    telemetry.delivered('phone', notification, undefined);
    expect(recorded).toEqual([
      {
        name: 'nullrivet.daemon.alert.delivery.duration',
        value: 3,
        attributes: { 'nullrivet.channel': 'phone', 'nullrivet.notification.type': 'finding' },
      },
    ]);
  });

  const exporter = (options: () => MetricsOptions) => (outcome: Partial<ExportOutcome>) =>
    options().exported({
      outcome: 'exported',
      durationMs: 12,
      rejected: 0,
      warning: false,
      ...outcome,
    });

  test("tells an export's failure once until one succeeds, and its recovery", async () => {
    const { written, options, telemetry } = await started();
    const exported = exporter(options);
    exported({ outcome: 'failed', error: 'HTTP 503' });
    exported({ outcome: 'failed', error: 'no answer in time' });
    exported({});
    exported({});
    exported({ outcome: 'failed', error: 'HTTP 503' });
    expect(written).toEqual([
      { type: 'telemetry.failed', signal: 'metrics', error: 'HTTP 503' },
      { type: 'telemetry.restored', signal: 'metrics' },
      { type: 'telemetry.failed', signal: 'metrics', error: 'HTTP 503' },
    ]);
    expect(telemetry.stats).toMatchObject({ exported: 2, failed: 3, invalid: 0, rejected: 0 });
  });

  test('takes an answer that is not OTLP for no export: no success and no recovery', async () => {
    const { written, options, telemetry, recorded } = await started();
    const exported = exporter(options);
    exported({ outcome: 'failed', error: 'HTTP 503' });
    exported({ outcome: 'invalid', error: 'an answer that is not application/x-protobuf' });
    exported({ outcome: 'invalid', error: 'an answer that is not application/x-protobuf' });
    expect(written).toEqual([{ type: 'telemetry.failed', signal: 'metrics', error: 'HTTP 503' }]);
    exported({});
    exported({ outcome: 'invalid', error: 'an answer that is not application/x-protobuf' });
    expect(written.slice(1)).toEqual([
      { type: 'telemetry.restored', signal: 'metrics' },
      {
        type: 'telemetry.failed',
        signal: 'metrics',
        error: 'an answer that is not application/x-protobuf',
      },
    ]);
    expect(telemetry.stats).toMatchObject({ exported: 1, failed: 1, invalid: 3 });
    expect(
      recorded
        .filter((observation) => observation.name === 'nullrivet.telemetry.export.duration')
        .map((observation) => observation.attributes?.['nullrivet.outcome']),
    ).toEqual(['failed', 'invalid', 'invalid', 'exported', 'invalid']);
    expect(
      options()
        .observe()
        .find(
          (observation) =>
            observation.name === 'nullrivet.telemetry.exports' &&
            observation.attributes?.['nullrivet.outcome'] === 'invalid',
        )?.value,
    ).toBe(3);
  });

  test('tells a partial success once, by its counts and with no text of the receiver', async () => {
    const { written, options, telemetry } = await started();
    const exported = exporter(options);
    exported({ rejected: 3, warning: true });
    exported({ rejected: 2 });
    exported({});
    exported({ warning: true });
    expect(written).toEqual([
      { type: 'telemetry.partial', signal: 'metrics', rejected: 3, warning: true },
      { type: 'telemetry.partial', signal: 'metrics', rejected: 0, warning: true },
    ]);
    expect(telemetry.stats.rejected).toBe(5);
  });

  test('tells each kind of fault once, and counts every one', async () => {
    const { written, options, telemetry } = await started();
    const faults: TelemetryFault[] = ['collection', 'collection', 'attributes', 'internal'];
    for (const fault of faults) options().faulted(fault);
    expect(written.map((record) => record.fault)).toEqual(['collection', 'attributes', 'internal']);
    expect(telemetry.stats.faults).toEqual({
      collection: 2,
      attributes: 1,
      serialization: 0,
      internal: 1,
    });
  });

  test('tells a start that failed, and runs on without an export', async () => {
    const { telemetry, written } = await started({
      load: async () => {
        throw new Error('module not found: Bearer otlp-token-secret');
      },
    });
    expect(written).toEqual([
      {
        type: 'telemetry.failed',
        signal: 'metrics',
        error:
          'the export could not be started: module not found: Bearer [removed: header Authorization of the telemetry]',
      },
    ]);
    telemetry.sessionEnded(session(), batch());
    telemetry.delivered('phone', { type: 'finding' } as Notification, 1);
    await telemetry.shutdown(100);
  });

  test('records nothing once it was shut down', async () => {
    const { telemetry, recorded } = await started();
    await telemetry.shutdown(100);
    telemetry.sessionEnded(session(), batch());
    expect(recorded).toEqual([]);
  });

  test('declares each instrument once, with its attribute keys', () => {
    const names = INSTRUMENTS.map((instrument) => instrument.name);
    expect(new Set(names).size).toBe(names.length);
    for (const instrument of INSTRUMENTS) {
      expect(instrument.name).toMatch(/^nullrivet\.(daemon|telemetry)\.[a-z_.]+$/);
      for (const key of instrument.attributes) expect(key).toMatch(/^nullrivet\.[a-z_.]+$/);
    }
  });
});

describe('Telemetry with the export of the SDK', () => {
  const bodies: string[] = [];
  const headers: Record<string, string>[] = [];
  let answer: () => Response = () => Response.json({});
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      bodies.push(await request.text());
      headers.push(Object.fromEntries(request.headers));
      return answer();
    },
  });
  afterAll(() => server.stop(true));
  const startedWith = async (written: OutputRecord[], secrets: TelemetryDeps['secrets'] = []) =>
    Telemetry.start({
      config: {
        budget: { sessionsPerHour: 30, tokensPerHour: 2_000_000 },
        rules: [rule()],
        telemetry: { ...SETTINGS, metricsUrl: `http://127.0.0.1:${server.port}/v1/metrics` },
      },
      version: '9.9.9',
      snapshot,
      write: (record) => written.push(record),
      secrets,
      load: async () => startMetrics,
    });

  test("exports counts and the configuration's names, nothing a task, a model or an event wrote", async () => {
    const written: OutputRecord[] = [];
    const telemetry = await startedWith(written);
    telemetry.sessionEnded(session(), batch());
    telemetry.delivered('phone', { type: 'finding' } as Notification, 1);
    await telemetry.shutdown(5_000);
    expect(written).toEqual([]);
    expect(bodies).toHaveLength(1);
    const [body = ''] = bodies;
    // The duration of an export is recorded once one ended: the first export cannot hold its own.
    for (const { name } of INSTRUMENTS) {
      if (name !== 'nullrivet.telemetry.export.duration') expect(body).toContain(`"${name}"`);
    }
    expect(body).toContain('"ssh"');
    expect(body).toContain('ollama/qwen2.5-coder:7b');
    expect(body).not.toContain('MARKER');
    expect(body).not.toContain('session-id-1');
    expect(body).not.toContain('10.9.9.9');
    expect(body).not.toContain('otlp-token-secret');
    expect(headers[0]?.authorization).toBe('Bearer otlp-token-secret');
  });

  test("writes no text of a receiver's answer that quotes a header, however short", async () => {
    // Shorter than what the redaction of secrets takes out, as a receiver may echo a header.
    const short = 'k3y9z1';
    answer = () =>
      Response.json({
        partialSuccess: {
          rejectedDataPoints: '1',
          errorMessage: `invalid header Authorization: Bearer ${short}`,
        },
      });
    const written: OutputRecord[] = [];
    const telemetry = await startedWith(written, [
      { value: short, what: 'header Authorization of the telemetry' },
    ]);
    await telemetry.shutdown(5_000);
    answer = () => Response.json({});
    expect(written).toEqual([
      { type: 'telemetry.partial', signal: 'metrics', rejected: 1, warning: true },
    ]);
    expect(JSON.stringify(telemetry.stats)).not.toContain(short);
  });

  test('counts a page that answers 200 as no export, and writes nothing of it', async () => {
    answer = () =>
      new Response('<html>login: Bearer k3y9z1</html>', {
        headers: { 'content-type': 'text/html' },
      });
    const written: OutputRecord[] = [];
    const telemetry = await startedWith(written);
    await telemetry.shutdown(5_000);
    answer = () => Response.json({});
    expect(written).toEqual([
      {
        type: 'telemetry.failed',
        signal: 'metrics',
        error: 'an answer that is not application/json',
      },
    ]);
    expect(telemetry.stats).toMatchObject({ exported: 0, failed: 0, invalid: 1 });
  });
});
