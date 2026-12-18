import { afterAll, describe, expect, test } from 'bun:test';
import type { DaemonRule, DaemonTelemetry } from '../../src/daemon/config.ts';
import type { Batch } from '../../src/daemon/events.ts';
import type { Notification } from '../../src/daemon/notifications.ts';
import type { SessionRecord } from '../../src/daemon/session.ts';
import type { OutputRecord } from '../../src/daemon/supervisor.ts';
import {
  type DaemonSnapshot,
  type ExportModule,
  INSTRUMENTS,
  SPANS,
  Telemetry,
  type TelemetryDeps,
} from '../../src/daemon/telemetry.ts';
import type {
  ExportOutcome,
  MetricsOptions,
  Observation,
  OpenSpan,
  SpanCounts,
  SpanEnd,
  SpanStart,
  TelemetryFault,
  TracesOptions,
} from '../../src/telemetry/otlp.ts';
import { startMetrics, startTraces } from '../../src/telemetry/otlp.ts';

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
  tracesUrl: 'http://127.0.0.1:1/v1/traces',
  protocol: 'http/json',
  timeoutMs: 5_000,
  headers: { Authorization: { scheme: 'Bearer', value: 'otlp-token-secret' } },
  metrics: { intervalMs: 3_600_000 },
  resource: { 'deployment.environment.name': 'production' },
};

const BOTH: DaemonTelemetry = { ...SETTINGS, traces: { sampleRate: 1 } };
const { metrics: _metrics, ...TRACES_ONLY } = BOTH;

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

const NO_SPANS: SpanCounts = {
  created: 0,
  exported: 0,
  rejected: 0,
  lost: 0,
  dropped: 0,
  droppedRoots: 0,
  limited: 0,
};

// A span the fake export made: what it was started and ended with, and its parent.
interface MadeSpan extends SpanStart {
  parent: MadeSpan | null;
  ref: { traceId: string; spanId: string };
  ended?: SpanEnd;
}

// The date the fake clocks start at; the monotonic clock starts at 1000.
const WALL = Date.UTC(2026, 11, 16, 10, 0, 0) - 1_000;

// Starts the telemetry with exports that keep what they are given, in place of the SDK's.
const started = async (
  extra: Partial<TelemetryDeps> = {},
  settings: DaemonTelemetry = SETTINGS,
  shutdownMs = 0,
) => {
  const written: OutputRecord[] = [];
  const recorded: Observation[] = [];
  let options: MetricsOptions | undefined;
  let tracesOptions: TracesOptions | undefined;
  const spans: SpanCounts = { ...NO_SPANS };
  const made: MadeSpan[] = [];
  const open = (start: SpanStart, parent: MadeSpan | null): OpenSpan => {
    const span: MadeSpan = {
      ...start,
      parent,
      ref: {
        traceId: parent?.ref.traceId ?? `trace-${made.length}`,
        spanId: `span-${made.length}`,
      },
    };
    made.push(span);
    return {
      ref: span.ref,
      child: (child) => open(child, span),
      end: (end) => {
        span.ended ??= end;
      },
    };
  };
  let clock = 1_000;
  let wall = WALL;
  const stop = () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), shutdownMs));
  const load = async (): Promise<ExportModule> => ({
    startMetrics: (given) => {
      options = given;
      return {
        record: (name, value, attributes) =>
          recorded.push({ name, value, ...(attributes === undefined ? {} : { attributes }) }),
        shutdown: stop,
      };
    },
    startTraces: (given) => {
      tracesOptions = given;
      return {
        trace: (start) => open(start, null),
        counts: spans,
        shutdown: stop,
      };
    },
  });
  const telemetry = await Telemetry.start({
    config: {
      budget: { sessionsPerHour: 30, tokensPerHour: 2_000_000, mcpCallsPerHour: 50 },
      rules: [rule()],
      telemetry: settings,
    },
    version: '9.9.9',
    snapshot,
    write: (record) => written.push(record),
    secrets: [{ value: 'otlp-token-secret', what: 'header Authorization of the telemetry' }],
    monotonic: () => clock,
    now: () => wall + clock,
    load,
    ...extra,
  });
  return {
    telemetry,
    written,
    recorded,
    spans,
    made,
    options: () => {
      if (options === undefined) throw new Error('the export was not started');
      return options;
    },
    tracesOptions: () => {
      if (tracesOptions === undefined) throw new Error('the traces were not started');
      return tracesOptions;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    // The date moves, as an operator or NTP setting it would; the monotonic clock does not.
    setDate: (ms: number) => {
      wall += ms;
    },
  };
};

// A span's times and place, without what is the same for every span.
const shape = (span: MadeSpan) => ({
  name: span.name,
  parent: span.parent?.name ?? null,
  from: span.startMs - WALL,
  to: (span.ended?.endMs ?? Number.NaN) - WALL,
});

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
    expect(
      value('nullrivet.telemetry.exports', {
        'nullrivet.signal': 'metrics',
        'nullrivet.outcome': 'failed',
      }),
    ).toBe(0);
    // No traces are configured: no series of them.
    expect(JSON.stringify(observations)).not.toContain('traces');
    expect(JSON.stringify(observations)).not.toContain('nullrivet.telemetry.spans');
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
    const notification = { type: 'finding', session: 'session-id-1' } as Notification;
    telemetry.made(notification, batch({ receivedAt: 500 }));
    const delivery = telemetry.taken('phone', notification, []);
    advance(2_500);
    delivery.ended('sent', 1);
    // A notification of no batch of events, as a daemon's own, is not timed, nor one not delivered.
    const own = { type: 'input.closed' } as Notification;
    telemetry.made(own, undefined);
    telemetry.taken('phone', own, []).ended('sent', 1);
    const lost = { type: 'finding', session: 'session-id-1' } as Notification;
    telemetry.made(lost, batch({ receivedAt: 500 }));
    telemetry.taken('phone', lost, []).ended('failed', 4);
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
    expect(telemetry.stats.metrics).toEqual({ exported: 2, failed: 3, invalid: 0, rejected: 0 });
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
    expect(telemetry.stats.metrics).toMatchObject({ exported: 1, failed: 1, invalid: 3 });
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
    expect(telemetry.stats.metrics?.rejected).toBe(5);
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

  test('starts the traces beside the metrics, to their own URL, as one instance of the daemon', async () => {
    const { options, tracesOptions } = await started({}, BOTH);
    expect(tracesOptions().url).toBe(SETTINGS.tracesUrl);
    expect(tracesOptions().headers).toEqual({ Authorization: 'Bearer otlp-token-secret' });
    expect(tracesOptions().resource).toEqual(options().resource);
    const only = await started({}, TRACES_ONLY);
    expect(() => only.options()).toThrow('the export was not started');
    expect(only.telemetry.stats).toEqual({
      traces: { exported: 0, failed: 0, invalid: 0, spans: NO_SPANS },
      events: { id: 0, name: 0, field: 0, unmatched: 0, duplicate: 0, open_limit: 0 },
      faults: { collection: 0, attributes: 0, serialization: 0, internal: 0 },
    });
  });

  test("tells each signal's failures, recoveries and faults apart", async () => {
    const { written, options, tracesOptions, telemetry } = await started({}, BOTH);
    const outcome = (extra: Partial<ExportOutcome>): ExportOutcome => ({
      outcome: 'exported',
      durationMs: 12,
      rejected: 0,
      warning: false,
      ...extra,
    });
    tracesOptions().exported(outcome({ outcome: 'failed', error: 'HTTP 503' }));
    options().exported(outcome({}));
    options().exported(
      outcome({ outcome: 'invalid', error: 'HTTP 204, where an OTLP receiver answers 200' }),
    );
    tracesOptions().exported(outcome({ rejected: 4, warning: true }));
    options().faulted('internal');
    tracesOptions().faulted('internal');
    tracesOptions().faulted('internal');
    expect(written).toEqual([
      { type: 'telemetry.failed', signal: 'traces', error: 'HTTP 503' },
      {
        type: 'telemetry.failed',
        signal: 'metrics',
        error: 'HTTP 204, where an OTLP receiver answers 200',
      },
      { type: 'telemetry.restored', signal: 'traces' },
      { type: 'telemetry.partial', signal: 'traces', rejected: 4, warning: true },
      {
        type: 'telemetry.fault',
        signal: 'metrics',
        fault: 'internal',
        error: 'the OpenTelemetry SDK reported or raised an error',
      },
      {
        type: 'telemetry.fault',
        signal: 'traces',
        fault: 'internal',
        error: 'the OpenTelemetry SDK reported or raised an error',
      },
    ]);
    // The spans a receiver refused are counted by the export, not as data points.
    expect(telemetry.stats).toMatchObject({
      metrics: { exported: 1, failed: 0, invalid: 1, rejected: 0 },
      traces: { exported: 1, failed: 1, invalid: 0 },
      faults: { internal: 3 },
    });
  });

  test("reads the spans' counts from the export, for the stats and the observations", async () => {
    const { telemetry, spans, options } = await started({}, BOTH);
    Object.assign(spans, { created: 9, exported: 5, rejected: 1, dropped: 2, droppedRoots: 1 });
    expect(telemetry.stats.traces?.spans).toEqual({
      ...NO_SPANS,
      created: 9,
      exported: 5,
      rejected: 1,
      dropped: 2,
      droppedRoots: 1,
    });
    // A copy: the stats record does not change after it was written.
    const stats = telemetry.stats;
    spans.created = 10;
    expect(stats.traces?.spans.created).toBe(9);
    const observed = options()
      .observe()
      .filter((observation) => observation.name === 'nullrivet.telemetry.spans');
    expect(
      Object.fromEntries(
        observed.map((observation) => [
          observation.attributes?.['nullrivet.outcome'],
          observation.value,
        ]),
      ),
    ).toEqual({
      created: 10,
      exported: 5,
      rejected: 1,
      lost: 0,
      dropped: 2,
      dropped_root: 1,
      limited: 0,
    });
    for (const observation of options().observe())
      expect(declaredIn(observation, options())).toBe(true);
  });

  test('stops both signals within one time, not one after the other', async () => {
    const { telemetry } = await started({}, BOTH, 300);
    const begun = performance.now();
    await telemetry.shutdown(1_000);
    expect(performance.now() - begun).toBeLessThan(550);
  });

  test('tells a signal that could not be started, and exports the other', async () => {
    const written: OutputRecord[] = [];
    let metricsStarted = false;
    const telemetry = await Telemetry.start({
      config: {
        budget: { sessionsPerHour: 1, tokensPerHour: 1 },
        rules: [rule()],
        telemetry: BOTH,
      },
      version: '9.9.9',
      snapshot,
      write: (record) => written.push(record),
      secrets: [],
      load: async () => ({
        startMetrics: () => {
          metricsStarted = true;
          return { record: () => undefined, shutdown: async () => true };
        },
        startTraces: () => {
          throw new Error('the tracer could not be made');
        },
      }),
    });
    expect(metricsStarted).toBe(true);
    expect(written).toEqual([
      {
        type: 'telemetry.failed',
        signal: 'traces',
        error: 'the export could not be started: the tracer could not be made',
      },
    ]);
    expect(telemetry.stats.traces?.spans).toEqual(NO_SPANS);
    await telemetry.shutdown(100);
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
    const notification = { type: 'finding', session: 'session-id-1' } as Notification;
    telemetry.made(notification, batch());
    telemetry.taken('phone', notification, []).ended('sent', 1);
    await telemetry.shutdown(100);
    // A module that cannot be loaded fails each signal configured.
    const both = await started(
      {
        load: async () => {
          throw new Error('module not found');
        },
      },
      BOTH,
    );
    expect(both.written.map((record) => record.signal)).toEqual(['metrics', 'traces']);
  });

  test('records nothing once it was shut down', async () => {
    const { telemetry, recorded } = await started();
    await telemetry.shutdown(100);
    telemetry.sessionEnded(session(), batch());
    expect(recorded).toEqual([]);
  });

  test('traces a session from its first event: its window, wait, checks, agent and verification', async () => {
    const { telemetry, made, advance, setDate } = await started({}, TRACES_ONLY);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    // Set back an hour while the session runs: its spans keep the times it started with.
    setDate(-3_600_000);
    steps?.checked(1_000, 1_010, false);
    steps?.taskStarted(1_020);
    steps?.agentStarted(1_500, undefined);
    steps?.agentStarted(1_600, undefined);
    steps?.taskEnded(5_000);
    steps?.verified(5_000, 5_200, 'complete');
    advance(4_300);
    telemetry.sessionEnded(session(), running);
    const [root] = made;
    expect(steps?.traceId).toBe(root?.ref.traceId ?? '');
    expect(made.map(shape)).toEqual([
      { name: 'nullrivet.session', parent: null, from: 100, to: 5_300 },
      { name: 'nullrivet.batch.window', parent: 'nullrivet.session', from: 100, to: 400 },
      { name: 'nullrivet.queue.wait', parent: 'nullrivet.session', from: 400, to: 900 },
      { name: 'nullrivet.session.check', parent: 'nullrivet.session', from: 1_000, to: 1_010 },
      { name: 'invoke_agent ssh', parent: 'nullrivet.session', from: 1_020, to: 5_000 },
      { name: 'nullrivet.task.start', parent: 'invoke_agent ssh', from: 1_020, to: 1_500 },
      { name: 'nullrivet.evidence.verify', parent: 'nullrivet.session', from: 5_000, to: 5_200 },
    ]);
    expect(root?.attributes).toEqual({
      'nullrivet.rule': 'ssh',
      'nullrivet.preset': 'monitor',
      'nullrivet.model': 'ollama/qwen2.5-coder:7b',
      'nullrivet.events.count': 1,
    });
    expect(root?.ended).toEqual({
      endMs: WALL + 5_300,
      attributes: {
        'nullrivet.outcome': 'done',
        'nullrivet.findings.count': 2,
        'nullrivet.tools.count': 0,
        'nullrivet.tools.failed': 0,
        'nullrivet.tokens.input': 1_000,
        'nullrivet.tokens.output': 200,
        'nullrivet.tokens.cache_read': 50,
        'nullrivet.tokens.cache_write': 0,
        'nullrivet.tokens.estimated': 300,
        'nullrivet.accounting': 'complete',
        'nullrivet.verdict': 'complete',
      },
    });
    const agent = made.find((span) => span.kind === 'agent');
    expect(agent?.attributes).toEqual({
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'ssh',
    });
    expect(made.find((span) => span.kind === 'verify')?.attributes).toEqual({
      'nullrivet.verdict': 'complete',
    });
    // Every attribute is one its kind declares, and none holds what a task or an event wrote.
    for (const span of made) {
      const declared = SPANS.find((spec) => spec.kind === span.kind)?.attributes ?? [];
      const keys = Object.keys({ ...span.attributes, ...span.ended?.attributes });
      expect(keys.filter((key) => !declared.includes(key))).toEqual([]);
      expect(span.ended).toBeDefined();
    }
    const text = JSON.stringify(made);
    for (const kept of ['MARKER', 'session-id-1', '10.9.9.9']) expect(text).not.toContain(kept);
  });

  test("starts a periodic rule's trace as it was queued, and one with no queue as it started", async () => {
    const { telemetry, made } = await started({}, TRACES_ONLY);
    const { receivedAt: _received, ...periodic } = batch({ events: [] });
    telemetry.sessionStarted(periodic);
    telemetry.sessionEnded(session(), periodic);
    const { queuedAt: _queued, ...direct } = { ...periodic, startedAt: 700 };
    telemetry.sessionStarted(direct);
    telemetry.sessionEnded(session(), direct);
    expect(made.map(shape)).toEqual([
      { name: 'nullrivet.session', parent: null, from: 400, to: 1_000 },
      { name: 'nullrivet.queue.wait', parent: 'nullrivet.session', from: 400, to: 900 },
      { name: 'nullrivet.session', parent: null, from: 700, to: 1_000 },
    ]);
  });

  test("ends a failed session's spans in error, by the failure's name; a cancelled one in none", async () => {
    const { telemetry, made } = await started({}, TRACES_ONLY);
    const run = (record: SessionRecord, refused = false, spawned = true) => {
      const running = batch();
      const steps = telemetry.sessionStarted(running);
      steps?.checked(1_000, 1_001, refused);
      if (spawned) steps?.taskStarted(1_002);
      telemetry.sessionEnded(record, running);
    };
    const { reason: _reason, ...unended } = session();
    run({ ...unended, failure: 'deadline' });
    run({ ...unended, failure: 'unsafe', evidence: null }, true, false);
    run(session({ reason: 'aborted', failure: 'cancelled' }));
    run(session({ reason: 'error' }));
    const ends = made
      .filter((span) => span.kind !== 'step' || span.name === 'nullrivet.session.check')
      .map((span) => [span.name, span.ended?.status ?? null, span.ended?.description ?? null]);
    expect(ends).toEqual([
      ['nullrivet.session', 'error', 'deadline'],
      ['nullrivet.session.check', null, null],
      ['invoke_agent ssh', 'error', 'deadline'],
      ['nullrivet.session', 'error', 'unsafe'],
      ['nullrivet.session.check', 'error', 'unsafe'],
      ['nullrivet.session', null, null],
      ['nullrivet.session.check', null, null],
      ['invoke_agent ssh', null, null],
      ['nullrivet.session', 'error', 'error'],
      ['nullrivet.session.check', null, null],
      ['invoke_agent ssh', 'error', 'error'],
    ]);
    const unsafe = made.filter((span) => span.parent === null)[1];
    expect(unsafe?.ended?.attributes).toMatchObject({ 'nullrivet.outcome': 'unsafe' });
    expect(unsafe?.ended?.attributes).not.toHaveProperty('nullrivet.verdict');
  });

  test('draws the sessions it traces at the rate, and records the metrics of every one', async () => {
    const draws = [0.05, 0.5, 0.0999, 0.1];
    const left = [...draws];
    const { telemetry, made, recorded } = await started(
      { random: () => left.shift() ?? 0 },
      { ...BOTH, traces: { sampleRate: 0.1 } },
    );
    const traced = draws.map(() => {
      const running = batch();
      const steps = telemetry.sessionStarted(running);
      telemetry.sessionEnded(session(), running);
      return steps?.traceId !== undefined;
    });
    expect(traced).toEqual([true, false, true, false]);
    expect(made.filter((span) => span.parent === null)).toHaveLength(2);
    expect(
      recorded.filter((observation) => observation.name === 'nullrivet.daemon.session.duration'),
    ).toHaveLength(4);
  });

  test('traces no session without the traces, nor once it was shut down', async () => {
    const metricsOnly = await started();
    const steps = metricsOnly.telemetry.sessionStarted(batch());
    expect(steps).not.toBeNull();
    expect(steps).not.toHaveProperty('traceId');
    const { telemetry, made } = await started({}, TRACES_ONLY);
    await telemetry.shutdown(0);
    expect(telemetry.sessionStarted(batch())).toBeNull();
    expect(made).toEqual([]);
  });

  test('keeps apart the traces of sessions of one rule that run at once', async () => {
    const { telemetry, made } = await started({}, TRACES_ONLY);
    // One rule, as the daemon's batches of a rule share it.
    const shared = rule();
    const first = batch({ rule: shared });
    const second = batch({ rule: shared });
    const one = telemetry.sessionStarted(first);
    const two = telemetry.sessionStarted(second);
    two?.taskStarted(1_100);
    one?.taskStarted(1_200);
    telemetry.sessionEnded(session({ findings: [] }), second);
    one?.verified(1_300, 1_400, null);
    telemetry.sessionEnded(session(), first);
    expect(one?.traceId).not.toBe(two?.traceId);
    for (const span of made) {
      let root = span;
      while (root.parent !== null) root = root.parent;
      expect(span.ref.traceId).toBe(root.ref.traceId);
    }
    const traceOf = (span: MadeSpan) => span.parent?.ref.traceId;
    expect(made.filter((span) => span.kind === 'agent').map(traceOf)).toEqual([
      two?.traceId,
      one?.traceId,
    ]);
    expect(traceOf(made.find((span) => span.kind === 'verify') as MadeSpan)).toBe(one?.traceId);
    const findings = Object.fromEntries(
      made
        .filter((span) => span.parent === null)
        .map((span) => [span.ref.traceId, span.ended?.attributes?.['nullrivet.findings.count']]),
    );
    expect(findings).toEqual({ [one?.traceId ?? '']: 2, [two?.traceId ?? '']: 0 });
    expect(made.every((span) => span.ended !== undefined)).toBe(true);
  });

  test("counts an error while a session's trace is made as a fault of the traces, never the session's", async () => {
    const failing = await started(
      {
        load: async () => ({
          startMetrics: () => ({ record: () => undefined, shutdown: async () => true }),
          startTraces: () => ({
            trace: () => {
              throw new Error('the SDK failed');
            },
            counts: NO_SPANS,
            shutdown: async () => true,
          }),
        }),
      },
      TRACES_ONLY,
    );
    expect(failing.telemetry.sessionStarted(batch())?.traceId).toBeUndefined();
    expect(failing.telemetry.stats.faults.internal).toBe(1);
    expect(failing.written).toEqual([
      {
        type: 'telemetry.fault',
        signal: 'traces',
        fault: 'internal',
        error: 'the OpenTelemetry SDK reported or raised an error',
      },
    ]);
    // A step that fails is counted, and the session is told nothing of it.
    const throwing: OpenSpan = {
      ref: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) },
      child: () => {
        throw new Error('the SDK failed');
      },
      end: () => {
        throw new Error('the SDK failed');
      },
    };
    const partly = await started(
      {
        load: async () => ({
          startMetrics: () => ({ record: () => undefined, shutdown: async () => true }),
          startTraces: () => ({
            trace: () => throwing,
            counts: NO_SPANS,
            shutdown: async () => true,
          }),
        }),
      },
      TRACES_ONLY,
    );
    const running = batch();
    const steps = partly.telemetry.sessionStarted(running);
    expect(steps?.traceId).toBeUndefined();
    const { receivedAt: _r, queuedAt: _q, ...unqueued } = batch();
    const later = partly.telemetry.sessionStarted(unqueued);
    expect(later?.traceId).toBe('a'.repeat(32));
    expect(() => {
      later?.checked(1, 2, false);
      later?.taskStarted(3);
      later?.verified(4, 5, 'complete');
      partly.telemetry.sessionEnded(session(), unqueued);
    }).not.toThrow();
    expect(partly.telemetry.stats.faults.internal).toBe(5);
  });

  test('counts each attempt of a request to the model, its tokens and its wait, and traces it as a chat', async () => {
    const { telemetry, made, recorded } = await started({}, BOTH);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    steps?.taskStarted(1_000);
    steps?.agentStarted(1_200, undefined);
    // Refused, then retried after a wait: the second attempt is cut part-way, and its usage comes
    // in two events, what the provider reported and an estimate of the rest.
    steps?.event({ type: 'model:start', id: 'm1', attempt: 1 }, 1_300);
    steps?.event({ type: 'model:end', id: 'm1', outcome: 'error', error: 'rate_limit' }, 1_400);
    steps?.event({ type: 'model:start', id: 'm2', attempt: 2, backoffMs: 800 }, 2_200);
    steps?.event(
      { type: 'model:end', id: 'm2', outcome: 'error', error: 'stream', firstTokenMs: 250 },
      3_200,
    );
    steps?.event(
      { type: 'usage', id: 'm2', input: 900, output: 12, cacheRead: 300, cacheWrite: 0 },
      3_201,
    );
    steps?.event(
      {
        type: 'usage',
        id: 'm2',
        input: 0,
        output: 988,
        cacheRead: 0,
        cacheWrite: 0,
        estimated: true,
      },
      3_201,
    );
    steps?.taskEnded(4_000);
    telemetry.sessionEnded(session(), running);
    const of = (name: string) =>
      recorded
        .filter((observation) => observation.name === name)
        .map(({ value, attributes }) => ({ value, attributes }));
    const model = { 'nullrivet.model': 'ollama/qwen2.5-coder:7b' };
    expect(of('nullrivet.daemon.model.duration')).toEqual([
      {
        value: 0.1,
        attributes: { ...model, 'nullrivet.outcome': 'error', 'error.type': 'rate_limit' },
      },
      { value: 1, attributes: { ...model, 'nullrivet.outcome': 'error', 'error.type': 'stream' } },
    ]);
    expect(of('nullrivet.daemon.model.time_to_first_token')).toEqual([
      { value: 0.25, attributes: model },
    ]);
    expect(of('nullrivet.daemon.model.retries')).toEqual([{ value: 1, attributes: model }]);
    expect(of('nullrivet.daemon.model.backoff.duration')).toEqual([
      { value: 0.8, attributes: model },
    ]);
    // One observation for each type of token, each source apart; a type of none is not observed.
    expect(of('nullrivet.daemon.model.tokens')).toEqual([
      {
        value: 900,
        attributes: {
          ...model,
          'nullrivet.token.type': 'input',
          'nullrivet.token.source': 'reported',
        },
      },
      {
        value: 12,
        attributes: {
          ...model,
          'nullrivet.token.type': 'output',
          'nullrivet.token.source': 'reported',
        },
      },
      {
        value: 300,
        attributes: {
          ...model,
          'nullrivet.token.type': 'cache_read',
          'nullrivet.token.source': 'reported',
        },
      },
      {
        value: 988,
        attributes: {
          ...model,
          'nullrivet.token.type': 'output',
          'nullrivet.token.source': 'estimated',
        },
      },
    ]);
    const agent = made.find((span) => span.kind === 'agent');
    expect(made.filter((span) => span.parent === agent).map(shape)).toEqual([
      { name: 'nullrivet.task.start', parent: 'invoke_agent ssh', from: 1_000, to: 1_200 },
      { name: 'chat qwen2.5-coder:7b', parent: 'invoke_agent ssh', from: 1_300, to: 1_400 },
      { name: 'nullrivet.model.backoff', parent: 'invoke_agent ssh', from: 1_400, to: 2_200 },
      { name: 'chat qwen2.5-coder:7b', parent: 'invoke_agent ssh', from: 2_200, to: 3_200 },
    ]);
    const retried = made.filter((span) => span.kind === 'chat')[1];
    expect(retried?.attributes).toEqual({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'ollama',
      'gen_ai.request.model': 'qwen2.5-coder:7b',
      'nullrivet.outcome': 'error',
      'error.type': 'stream',
      'nullrivet.model.attempt': 2,
      'nullrivet.model.time_to_first_token': 0.25,
      'gen_ai.usage.input_tokens': 1_200,
      'gen_ai.usage.output_tokens': 12,
      'gen_ai.usage.cache_read.input_tokens': 300,
      'nullrivet.tokens.estimated': 988,
    });
    expect(retried?.ended).toMatchObject({ status: 'error', description: 'stream' });
    expect(made.find((span) => span.kind === 'backoff')?.attributes).toEqual({
      'nullrivet.model.attempt': 2,
    });
  });

  test("bounds what the task reports of a request's times by what the daemon saw", async () => {
    const { telemetry, made, recorded } = await started({}, BOTH);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    steps?.taskStarted(1_000);
    steps?.event({ type: 'model:start', id: 'm1', attempt: 2, backoffMs: 3_600_000 }, 1_500);
    steps?.event({ type: 'model:end', id: 'm1', outcome: 'success', firstTokenMs: 9_000 }, 1_600);
    steps?.taskEnded(2_000);
    telemetry.sessionEnded(session(), running);
    const value = (name: string) =>
      recorded.find((observation) => observation.name === name)?.value;
    // The wait cannot begin before the task, nor the first token come after the end.
    expect(value('nullrivet.daemon.model.backoff.duration')).toBe(0.5);
    expect(value('nullrivet.daemon.model.time_to_first_token')).toBe(0.1);
    expect(made.filter((span) => span.kind === 'backoff').map(shape)).toEqual([
      { name: 'nullrivet.model.backoff', parent: 'invoke_agent ssh', from: 1_000, to: 1_500 },
    ]);
  });

  test("measures an attempt by the task's clock, its events read together, within the task", async () => {
    const { telemetry, made, recorded } = await started({}, BOTH);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    steps?.taskStarted(1_000);
    steps?.agentStarted(1_200, undefined);
    // Both events of the first attempt read at once, as from a buffer.
    steps?.event({ type: 'model:start', id: 'm1', attempt: 1 }, 2_500);
    steps?.event(
      {
        type: 'model:end',
        id: 'm1',
        outcome: 'error',
        error: 'server',
        durationMs: 900,
        firstTokenMs: 450,
      },
      2_501,
    );
    // A length past the task's own: the attempt and its wait begin no earlier than the task, and
    // their spans no earlier than the attempt before them ended.
    steps?.event({ type: 'model:start', id: 'm2', attempt: 2, backoffMs: 400 }, 3_000);
    steps?.event({ type: 'model:end', id: 'm2', outcome: 'success', durationMs: 3_600_000 }, 3_100);
    steps?.taskEnded(4_000);
    telemetry.sessionEnded(session(), running);
    const values = (name: string) =>
      recorded.filter((observation) => observation.name === name).map(({ value }) => value);
    expect(values('nullrivet.daemon.model.duration')).toEqual([0.9, 2.1]);
    expect(values('nullrivet.daemon.model.time_to_first_token')).toEqual([0.45]);
    expect(values('nullrivet.daemon.model.backoff.duration')).toEqual([0]);
    expect(
      made.filter((span) => span.kind === 'chat' || span.kind === 'backoff').map(shape),
    ).toEqual([
      { name: 'chat qwen2.5-coder:7b', parent: 'invoke_agent ssh', from: 1_601, to: 2_501 },
      { name: 'nullrivet.model.backoff', parent: 'invoke_agent ssh', from: 2_501, to: 2_501 },
      { name: 'chat qwen2.5-coder:7b', parent: 'invoke_agent ssh', from: 2_501, to: 3_100 },
    ]);
  });

  test("leaves out of a request's span a first token past its end, which the metric keeps", async () => {
    const { telemetry, made, recorded } = await started({}, BOTH);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    steps?.taskStarted(1_000);
    steps?.agentStarted(1_200, undefined);
    // Events without times, read at once: each request's span starts after what ended before it.
    steps?.event({ type: 'tool:start', id: 't1', name: 'grep' }, 2_500);
    steps?.event({ type: 'tool:end', id: 't1', isError: false }, 2_500);
    steps?.event({ type: 'model:start', id: 'm1', attempt: 1 }, 2_500);
    steps?.event(
      { type: 'model:end', id: 'm1', outcome: 'success', durationMs: 900, firstTokenMs: 450 },
      2_500,
    );
    steps?.event({ type: 'tool:start', id: 't2', name: 'grep' }, 2_700);
    steps?.event({ type: 'tool:end', id: 't2', isError: false }, 2_700);
    steps?.event({ type: 'model:start', id: 'm2', attempt: 1 }, 2_700);
    steps?.event(
      { type: 'model:end', id: 'm2', outcome: 'success', durationMs: 900, firstTokenMs: 250 },
      3_000,
    );
    steps?.taskEnded(3_100);
    telemetry.sessionEnded(session(), running);
    const values = (name: string) =>
      recorded.filter((observation) => observation.name === name).map(({ value }) => value);
    expect(values('nullrivet.daemon.model.time_to_first_token')).toEqual([0.45, 0.25]);
    expect(
      made
        .filter((span) => span.kind === 'chat')
        .map((span) => [
          shape(span).from,
          shape(span).to,
          span.attributes?.['nullrivet.model.time_to_first_token'],
        ]),
    ).toEqual([
      [2_500, 2_500, undefined],
      [2_700, 3_000, 0.25],
    ]);
  });

  // A time the task wrote, for an event at `ms` of the daemon's monotonic clock.
  const stamp = (ms: number, moved = 0) => new Date(WALL + moved + ms).toISOString();
  // The spans under the agent, by their start: a request's is made once its usage has come.
  const operationSpans = (made: MadeSpan[]) =>
    made
      .filter((span) => ['chat', 'backoff', 'tool', 'step'].includes(span.kind))
      .map(shape)
      .filter((span) => span.parent === 'invoke_agent ssh')
      .sort((a, b) => a.from - b.from || a.to - b.to);

  test('places the events read at once by the times the task wrote in them', async () => {
    const { telemetry, made, recorded } = await started({}, BOTH);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    steps?.taskStarted(1_000);
    // The whole run read at once, at 5,000, as from a buffer.
    steps?.agentStarted(5_000, stamp(1_100));
    const read = (event: Record<string, unknown>, ms: number) =>
      steps?.event({ ...event, at: stamp(ms) }, 5_000);
    read({ type: 'model:start', id: 'm1', attempt: 1 }, 1_200);
    read(
      { type: 'model:end', id: 'm1', outcome: 'error', error: 'server', durationMs: 600 },
      1_800,
    );
    read({ type: 'model:start', id: 'm2', attempt: 2, backoffMs: 300 }, 2_100);
    read({ type: 'model:end', id: 'm2', outcome: 'success', durationMs: 900 }, 3_000);
    read({ type: 'tool:start', id: 'a', name: 'read_file' }, 3_010);
    read({ type: 'tool:end', id: 'a', isError: false }, 3_050);
    steps?.taskEnded(5_100);
    telemetry.sessionEnded(session(), running);
    expect(operationSpans(made)).toEqual([
      { name: 'nullrivet.task.start', parent: 'invoke_agent ssh', from: 1_000, to: 1_100 },
      { name: 'chat qwen2.5-coder:7b', parent: 'invoke_agent ssh', from: 1_200, to: 1_800 },
      { name: 'nullrivet.model.backoff', parent: 'invoke_agent ssh', from: 1_800, to: 2_100 },
      { name: 'chat qwen2.5-coder:7b', parent: 'invoke_agent ssh', from: 2_100, to: 3_000 },
      { name: 'execute_tool read_file', parent: 'invoke_agent ssh', from: 3_010, to: 3_050 },
    ]);
    const values = (name: string) =>
      recorded.filter((observation) => observation.name === name).map(({ value }) => value);
    expect(values('nullrivet.daemon.task.startup')).toEqual([0.1]);
    expect(values('nullrivet.daemon.model.duration')).toEqual([0.6, 0.9]);
    expect(values('nullrivet.daemon.model.backoff.duration')).toEqual([0.3]);
    expect(values('nullrivet.daemon.tool.duration')).toEqual([0.04]);
    expect(telemetry.stats.events?.field).toBe(0);
  });

  test("keeps the task's times when the date moves, before the task or during it", async () => {
    for (const [before, during] of [
      [3_600_000, 0],
      [-3_600_000, 0],
      [0, 86_400_000],
      [0, -86_400_000],
    ] as const) {
      const { telemetry, made, setDate } = await started({}, BOTH);
      const running = batch();
      const steps = telemetry.sessionStarted(running);
      // A date moved before the task's start moves the task's clock with it, as it reads the date
      // at its start; one moved after it moves neither clock.
      setDate(before);
      steps?.taskStarted(1_000);
      setDate(during);
      steps?.event({ type: 'tool:start', id: 'a', name: 'grep', at: stamp(1_200, before) }, 3_000);
      steps?.event({ type: 'tool:end', id: 'a', isError: false, at: stamp(1_700, before) }, 3_000);
      steps?.taskEnded(3_100);
      telemetry.sessionEnded(session(), running);
      expect(operationSpans(made)).toEqual([
        { name: 'execute_tool grep', parent: 'invoke_agent ssh', from: 1_200, to: 1_700 },
      ]);
      expect(telemetry.stats.events?.field).toBe(0);
    }
  });

  test('refuses a time outside the task, and places no event before the one read before it', async () => {
    const { telemetry, made } = await started({}, BOTH);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    steps?.taskStarted(1_000);
    const tool = (id: string, start: [unknown, number], end: [unknown, number]) => {
      steps?.event({ type: 'tool:start', id, name: 'grep', at: start[0] }, start[1]);
      steps?.event({ type: 'tool:end', id, isError: false, at: end[0] }, end[1]);
    };
    // A few milliseconds before the task's start: within the task.
    tool('a', [stamp(995), 2_000], [stamp(1_500), 2_000]);
    // Before the task's start: refused, the reading used.
    tool('b', [stamp(900), 2_000], [stamp(2_400), 2_500]);
    // After its reading: refused; a few milliseconds after it: at the reading.
    tool('c', [stamp(9_000), 3_000], [stamp(3_105), 3_100]);
    // Out of order: no earlier than the event before it.
    tool('d', [stamp(3_500), 3_600], [stamp(3_200), 3_700]);
    // Not a time: refused.
    tool('e', [12_345, 4_000], ['2026-12-16T10:00:61.000Z', 4_100]);
    steps?.taskEnded(5_000);
    telemetry.sessionEnded(session(), running);
    expect(operationSpans(made).map(({ from, to }) => [from, to])).toEqual([
      [1_000, 1_500],
      [2_000, 2_400],
      [3_000, 3_100],
      [3_500, 3_500],
      [4_000, 4_100],
    ]);
    expect(telemetry.stats.events?.field).toBe(4);
  });

  test("places events without a time by their reading, among the others, in the task's order", async () => {
    const { telemetry, made } = await started({}, BOTH);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    steps?.taskStarted(1_000);
    steps?.agentStarted(1_100, undefined);
    steps?.event({ type: 'model:start', id: 'm1', attempt: 1 }, 2_000);
    steps?.event(
      { type: 'model:end', id: 'm1', outcome: 'success', durationMs: 500, at: stamp(2_400) },
      2_600,
    );
    steps?.event({ type: 'tool:start', id: 'a', name: 'grep', at: stamp(2_450) }, 2_700);
    steps?.event({ type: 'tool:end', id: 'a', isError: false }, 3_000);
    steps?.event({ type: 'model:start', id: 'm2', attempt: 1, at: stamp(3_050) }, 3_100);
    steps?.event({ type: 'model:end', id: 'm2', outcome: 'success', durationMs: 200 }, 3_400);
    steps?.taskEnded(3_500);
    telemetry.sessionEnded(session(), running);
    expect(operationSpans(made).map(({ name, from, to }) => [name, from, to])).toEqual([
      ['nullrivet.task.start', 1_000, 1_100],
      ['chat qwen2.5-coder:7b', 1_900, 2_400],
      ['execute_tool grep', 2_450, 3_000],
      ['chat qwen2.5-coder:7b', 3_200, 3_400],
    ]);
    expect(telemetry.stats.events?.field).toBe(0);
  });

  test('tells what ended before a request from what ended after it by their order, within one millisecond', async () => {
    const { telemetry, made } = await started({}, BOTH);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    steps?.taskStarted(1_000);
    const read = (event: Record<string, unknown>, ms: number) =>
      steps?.event({ ...event, at: stamp(ms) }, 3_000);
    // A tool call, then a request of less than a millisecond, its length rounded up to one.
    read({ type: 'tool:start', id: 'a', name: 'grep' }, 1_380);
    read({ type: 'tool:end', id: 'a', isError: false }, 1_383);
    read({ type: 'model:start', id: 'm1', attempt: 1 }, 1_383);
    read({ type: 'model:end', id: 'm1', outcome: 'success', durationMs: 1 }, 1_383);
    // A request of 5 milliseconds, then a tool call that fails at once, in the same millisecond.
    read({ type: 'model:start', id: 'm2', attempt: 1 }, 1_390);
    read({ type: 'model:end', id: 'm2', outcome: 'success', durationMs: 5 }, 1_395);
    read({ type: 'tool:start', id: 'b', name: 'grep' }, 1_395);
    read({ type: 'tool:end', id: 'b', isError: true }, 1_395);
    steps?.taskEnded(3_100);
    telemetry.sessionEnded(session(), running);
    expect(operationSpans(made).map(({ name, from, to }) => [name, from, to])).toEqual([
      ['execute_tool grep', 1_380, 1_383],
      ['chat qwen2.5-coder:7b', 1_383, 1_383],
      ['chat qwen2.5-coder:7b', 1_390, 1_395],
      ['execute_tool grep', 1_395, 1_395],
    ]);
  });

  test('keeps the tool calls of one step that ran together over one another', async () => {
    const { telemetry, made } = await started({}, BOTH);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    steps?.taskStarted(1_000);
    const read = (event: Record<string, unknown>, ms: number) =>
      steps?.event({ ...event, at: stamp(ms) }, 3_000);
    read({ type: 'tool:start', id: 'a', name: 'grep' }, 2_000);
    read({ type: 'tool:start', id: 'b', name: 'read_file' }, 2_010);
    read({ type: 'tool:end', id: 'b', isError: false }, 2_300);
    read({ type: 'tool:end', id: 'a', isError: false }, 2_500);
    read({ type: 'model:start', id: 'm1', attempt: 1 }, 2_510);
    read({ type: 'model:end', id: 'm1', outcome: 'success', durationMs: 390 }, 2_900);
    steps?.taskEnded(3_100);
    telemetry.sessionEnded(session(), running);
    expect(operationSpans(made).map(({ name, from, to }) => [name, from, to])).toEqual([
      ['execute_tool grep', 2_000, 2_500],
      ['execute_tool read_file', 2_010, 2_300],
      ['chat qwen2.5-coder:7b', 2_510, 2_900],
    ]);
  });

  test("counts every session's tool calls, compactions and start, and traces them under the agent", async () => {
    const { telemetry, made, recorded } = await started({}, BOTH);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    steps?.taskStarted(1_000);
    steps?.agentStarted(3_500, undefined);
    steps?.event({ type: 'tool:start', id: 'a', name: 'read_file', args: { p: 'MARKER' } }, 4_000);
    steps?.event({ type: 'tool:end', id: 'a', isError: false, content: 'MARKER' }, 4_250);
    steps?.event({ type: 'tool:start', id: 'b', name: 'mcp__intel__whois' }, 4_300);
    steps?.event(
      { type: 'tool:end', id: 'b', isError: true, meta: { errorCode: 'mcp.timeout' } },
      5_300,
    );
    steps?.event({ type: 'context:compact:start', reason: 'auto' }, 6_000);
    steps?.event({ type: 'context:compact', reason: 'auto', strategy: 'llm' }, 7_000);
    steps?.event({ type: 'tool:start', id: 'c', name: 'bash' }, 8_000);
    steps?.taskEnded(9_000);
    telemetry.sessionEnded(session(), running);
    const of = (name: string) =>
      recorded
        .filter((observation) => observation.name === name)
        .map(({ value, attributes }) => ({ value, attributes }));
    expect(of('nullrivet.daemon.task.startup')).toEqual([
      { value: 2.5, attributes: { 'nullrivet.rule': 'ssh' } },
    ]);
    expect(of('nullrivet.daemon.tool.calls').map(({ attributes }) => attributes)).toEqual([
      { 'nullrivet.rule': 'ssh', 'nullrivet.tool': 'read_file', 'nullrivet.outcome': 'ok' },
      {
        'nullrivet.rule': 'ssh',
        'nullrivet.tool': 'mcp',
        'nullrivet.outcome': 'error',
        'error.type': 'mcp',
      },
      { 'nullrivet.rule': 'ssh', 'nullrivet.tool': 'bash', 'nullrivet.outcome': 'cancelled' },
    ]);
    expect(of('nullrivet.daemon.tool.duration').map(({ value }) => value)).toEqual([0.25, 1, 1]);
    expect(of('nullrivet.daemon.context.compactions')).toEqual([
      {
        value: 1,
        attributes: {
          'nullrivet.rule': 'ssh',
          'nullrivet.compaction.reason': 'auto',
          'nullrivet.outcome': 'ok',
          'nullrivet.compaction.strategy': 'llm',
        },
      },
    ]);
    const agent = made.find((span) => span.kind === 'agent');
    const under = made.filter((span) => span.parent === agent).map(shape);
    expect(under).toEqual([
      { name: 'nullrivet.task.start', parent: 'invoke_agent ssh', from: 1_000, to: 3_500 },
      { name: 'execute_tool read_file', parent: 'invoke_agent ssh', from: 4_000, to: 4_250 },
      { name: 'execute_tool mcp', parent: 'invoke_agent ssh', from: 4_300, to: 5_300 },
      { name: 'nullrivet.context.compact', parent: 'invoke_agent ssh', from: 6_000, to: 7_000 },
      { name: 'execute_tool bash', parent: 'invoke_agent ssh', from: 8_000, to: 9_000 },
    ]);
    const failed = made.find((span) => span.name === 'execute_tool mcp');
    expect(failed?.attributes).toEqual({
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'mcp',
      'nullrivet.outcome': 'error',
      'error.type': 'mcp',
    });
    expect(failed?.ended).toMatchObject({ status: 'error', description: 'mcp' });
    expect(made[0]?.ended?.attributes).toMatchObject({
      'nullrivet.tools.count': 3,
      'nullrivet.tools.failed': 1,
    });
    expect(JSON.stringify({ made, recorded })).not.toContain('MARKER');
  });

  test('counts the tools of a session it does not trace, and of one with the metrics alone', async () => {
    for (const settings of [SETTINGS, { ...BOTH, traces: { sampleRate: 0.5 } }]) {
      const { telemetry, made, recorded } = await started({ random: () => 0.9 }, settings);
      const running = batch();
      const steps = telemetry.sessionStarted(running);
      expect(steps?.traceId).toBeUndefined();
      steps?.event({ type: 'tool:start', id: 'a', name: 'grep' }, 1);
      steps?.event({ type: 'tool:end', id: 'a', isError: false }, 2);
      telemetry.sessionEnded(session(), running);
      expect(made).toEqual([]);
      expect(
        recorded.filter((observation) => observation.name === 'nullrivet.daemon.tool.calls'),
      ).toHaveLength(1);
    }
    // With the traces alone, a session not drawn has nothing exported.
    const tracesOnly = await started(
      { random: () => 0.9 },
      {
        ...TRACES_ONLY,
        traces: { sampleRate: 0.5 },
      },
    );
    expect(tracesOnly.telemetry.sessionStarted(batch())).toBeNull();
  });

  test('drops the events it cannot use, counted by why, in the stats and the metrics', async () => {
    const { telemetry, options } = await started();
    const steps = telemetry.sessionStarted(batch());
    steps?.event({ type: 'tool:start', id: 'x'.repeat(10_000), name: 'bash' }, 1);
    steps?.event({ type: 'tool:start', id: 'a', name: 7 }, 1);
    steps?.event({ type: 'tool:end', id: 'never' }, 2);
    expect(telemetry.stats.events).toEqual({
      id: 1,
      name: 1,
      field: 0,
      unmatched: 1,
      duplicate: 0,
      open_limit: 0,
    });
    const dropped = options()
      .observe()
      .filter((observation) => observation.name === 'nullrivet.telemetry.events.dropped');
    expect(
      dropped.find((observation) => observation.attributes?.['nullrivet.reason'] === 'id'),
    ).toMatchObject({ value: 1 });
  });

  test('records any number of tools it does not know under one name', async () => {
    const { telemetry, recorded } = await started();
    const steps = telemetry.sessionStarted(batch());
    for (let index = 0; index < 100_000; index++) {
      steps?.event({ type: 'tool:start', id: `id-${index}`, name: `MARKER-${index}` }, index);
      steps?.event({ type: 'tool:end', id: `id-${index}`, isError: false }, index + 1);
    }
    const calls = recorded.filter(
      (observation) => observation.name === 'nullrivet.daemon.tool.calls',
    );
    expect(calls).toHaveLength(100_000);
    expect(new Set(calls.map((observation) => JSON.stringify(observation.attributes)))).toEqual(
      new Set([
        JSON.stringify({
          'nullrivet.rule': 'ssh',
          'nullrivet.tool': 'unknown',
          'nullrivet.outcome': 'ok',
        }),
      ]),
    );
  });

  test('declares the kinds of span it makes, each with its attribute keys', () => {
    expect(SPANS.map((spec) => spec.kind)).toEqual([
      'session',
      'agent',
      'step',
      'verify',
      'tool',
      'compaction',
      'chat',
      'backoff',
      'notification',
    ]);
    for (const spec of SPANS) expect(new Set(spec.attributes).size).toBe(spec.attributes.length);
  });

  test('declares each instrument once, with its attribute keys', () => {
    const names = INSTRUMENTS.map((instrument) => instrument.name);
    expect(new Set(names).size).toBe(names.length);
    for (const instrument of INSTRUMENTS) {
      expect(instrument.name).toMatch(/^nullrivet\.(daemon|telemetry)\.[a-z_.]+$/);
      // `error.type` is the stable attribute of OpenTelemetry for the class of an error.
      for (const key of instrument.attributes) {
        expect(key).toMatch(/^(nullrivet\.[a-z_.]+|error\.type)$/);
      }
      // Seconds, or what is counted: a receiver names a metric by its unit, and the unit 1 is a
      // ratio's, which none of these is.
      expect(instrument.unit).toMatch(/^(s|\{[a-z_]+\})$/);
    }
  });
});

describe('Telemetry of the notifications', () => {
  // A notification as the notifier makes it, with text of the model in its title.
  const notification = (extra: Partial<Notification> = {}): Notification => ({
    id: 'MARKER-id',
    type: 'finding',
    severity: 'high',
    routeSeverity: 'high',
    rule: 'ssh',
    session: 'session-id-1',
    title: 'MARKER-title from 10.9.9.9',
    titleFromModel: true,
    at: '2026-12-16T10:00:00.000Z',
    ...extra,
  });

  test("traces a session's notification under its session, to each channel, from when the channel took it", async () => {
    const { telemetry, made, advance } = await started({}, BOTH);
    const running = batch();
    telemetry.sessionStarted(running);
    advance(1_000);
    const finding = notification();
    // The notifier sees the record before the session's trace ends, and the channels send after.
    telemetry.made(finding, running);
    telemetry.sessionEnded(session(), running);
    const phone = telemetry.taken('phone', finding, []);
    const siem = telemetry.taken('siem', finding, []);
    advance(300);
    phone.ended('sent', 1);
    advance(200);
    siem.ended('failed', 4);
    const sent = made.filter((span) => span.kind === 'notification');
    expect(sent.map(shape)).toEqual([
      { name: 'nullrivet.notification.send', parent: 'nullrivet.session', from: 2_000, to: 2_300 },
      { name: 'nullrivet.notification.send', parent: 'nullrivet.session', from: 2_000, to: 2_500 },
    ]);
    expect(sent.map((span) => [span.attributes, span.ended])).toEqual([
      [
        {
          'nullrivet.channel': 'phone',
          'nullrivet.notification.type': 'finding',
          'nullrivet.rule': 'ssh',
        },
        {
          endMs: WALL + 2_300,
          attributes: { 'nullrivet.notification.attempts': 1, 'nullrivet.outcome': 'sent' },
        },
      ],
      [
        {
          'nullrivet.channel': 'siem',
          'nullrivet.notification.type': 'finding',
          'nullrivet.rule': 'ssh',
        },
        {
          endMs: WALL + 2_500,
          status: 'error',
          description: 'failed',
          attributes: { 'nullrivet.notification.attempts': 4, 'nullrivet.outcome': 'failed' },
        },
      ],
    ]);
    expect(JSON.stringify(made)).not.toContain('MARKER');
    expect(JSON.stringify(made)).not.toContain('session-id-1');
  });

  test('makes no span of the notification of a session not drawn, and still times its delivery', async () => {
    const { telemetry, made, recorded } = await started(
      { random: () => 0.9 },
      { ...BOTH, traces: { sampleRate: 0.5 } },
    );
    const running = batch();
    telemetry.sessionStarted(running);
    const finding = notification();
    telemetry.made(finding, running);
    telemetry.sessionEnded(session(), running);
    telemetry.taken('phone', finding, []).ended('sent', 1);
    expect(made).toEqual([]);
    expect(
      recorded.filter(
        (observation) => observation.name === 'nullrivet.daemon.alert.delivery.duration',
      ),
    ).toHaveLength(1);
  });

  test("traces the daemon's own notifications and a minute's summary apart, the summary linked to the sessions drawn", async () => {
    const draws = [0.1, 0.1, 0.9];
    const { telemetry, made, advance } = await started(
      { random: () => draws.shift() ?? 0 },
      { ...BOTH, traces: { sampleRate: 0.5 } },
    );
    const held = ['first', 'second', 'not drawn'].map((id) => {
      const running = batch();
      telemetry.sessionStarted(running);
      const finding = notification({ session: id });
      telemetry.made(finding, running);
      telemetry.sessionEnded(session({ id }), running);
      return finding;
    });
    const roots = made.filter((span) => span.parent === null);
    expect(roots).toHaveLength(2);
    const summary = notification({
      type: 'notifications.limited',
      title: '+4 notifications from the rule ssh',
    });
    delete summary.session;
    delete summary.titleFromModel;
    telemetry.made(summary, undefined);
    // A session held back twice is linked once.
    const delivery = telemetry.taken('phone', summary, [...held, held[0] as Notification]);
    const own = notification({ type: 'daemon.started', title: 'MARKER-started' });
    delete own.session;
    delete own.rule;
    telemetry.made(own, undefined);
    const dropped = telemetry.taken('siem', own, []);
    advance(50);
    delivery.ended('sent', 2);
    dropped.ended('dropped', 0);
    const sent = made.filter((span) => span.kind === 'notification');
    expect(sent.map((span) => [span.parent, span.links, span.attributes])).toEqual([
      [
        null,
        roots.map((root) => root.ref),
        {
          'nullrivet.channel': 'phone',
          'nullrivet.notification.type': 'notifications.limited',
          'nullrivet.rule': 'ssh',
        },
      ],
      [null, [], { 'nullrivet.channel': 'siem', 'nullrivet.notification.type': 'daemon.started' }],
    ]);
    expect(sent.map(shape)).toEqual([
      { name: 'nullrivet.notification.send', parent: null, from: 1_000, to: 1_050 },
      { name: 'nullrivet.notification.send', parent: null, from: 1_000, to: 1_050 },
    ]);
    expect(sent[1]?.ended).toMatchObject({ status: 'error', description: 'dropped' });
    expect(JSON.stringify(sent)).not.toContain('MARKER');
  });

  test("keeps an error of a notification's telemetry from the notification, and counts it", async () => {
    const { telemetry, written } = await started({}, BOTH);
    const own = notification({ type: 'daemon.started' });
    delete own.session;
    telemetry.made(own, undefined);
    const delivery = telemetry.taken('phone', own, null as unknown as readonly Notification[]);
    expect(() => delivery.ended('sent', 1)).not.toThrow();
    expect(telemetry.stats.faults.internal).toBe(1);
    expect(written).toEqual([
      expect.objectContaining({ type: 'telemetry.fault', signal: 'traces', fault: 'internal' }),
    ]);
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
        // With the traces, whose counts the metrics then hold; no session makes a span here.
        telemetry: {
          ...BOTH,
          metricsUrl: `http://127.0.0.1:${server.port}/v1/metrics`,
          tracesUrl: `http://127.0.0.1:${server.port}/v1/traces`,
        },
      },
      version: '9.9.9',
      snapshot,
      write: (record) => written.push(record),
      secrets,
      load: async () => ({ startMetrics, startTraces }),
    });

  test("exports counts and the configuration's names, nothing a task, a model or an event wrote", async () => {
    const written: OutputRecord[] = [];
    const telemetry = await startedWith(written);
    const running = batch();
    const steps = telemetry.sessionStarted(running);
    steps?.taskStarted(1_000);
    steps?.agentStarted(1_500, undefined);
    steps?.event(
      { type: 'tool:start', id: 't1', name: 'MARKER-tool', args: { a: 'MARKER' } },
      1_600,
    );
    steps?.event({ type: 'tool:end', id: 't1', isError: true, content: 'MARKER' }, 1_700);
    steps?.event({ type: 'context:compact:start', reason: 'auto' }, 1_800);
    steps?.event({ type: 'context:compact', reason: 'auto', strategy: 'llm' }, 1_900);
    steps?.event({ type: 'model:start', id: 'MARKER-1', attempt: 2, backoffMs: 50 }, 1_910);
    steps?.event({ type: 'model:end', id: 'MARKER-1', outcome: 'success', firstTokenMs: 5 }, 1_950);
    steps?.event(
      { type: 'usage', id: 'MARKER-1', input: 7, output: 3, cacheRead: 0, cacheWrite: 0 },
      1_951,
    );
    steps?.taskEnded(2_000);
    const notification = { type: 'finding', session: 'session-id-1' } as Notification;
    telemetry.made(notification, running);
    telemetry.sessionEnded(session(), running);
    telemetry.taken('phone', notification, []).ended('sent', 1);
    await telemetry.shutdown(5_000);
    expect(written).toEqual([]);
    // The metrics, and the session's trace.
    expect(bodies).toHaveLength(2);
    const body = bodies.find((sent) => sent.includes('resourceMetrics')) ?? '';
    // The duration of an export is recorded once one ended: the first export cannot hold its own.
    for (const { name } of INSTRUMENTS) {
      if (name !== 'nullrivet.telemetry.export.duration') expect(body).toContain(`"${name}"`);
    }
    expect(body).toContain('"ssh"');
    expect(body).toContain('ollama/qwen2.5-coder:7b');
    // A tool not of the runtime is counted as unknown, by no name of its own.
    expect(body).toContain('"unknown"');
    for (const sent of bodies) {
      for (const kept of ['MARKER', 'session-id-1', '10.9.9.9', 'otlp-token-secret']) {
        expect(sent).not.toContain(kept);
      }
    }
    expect(headers[0]?.authorization).toBe('Bearer otlp-token-secret');
  });

  test("exports a session's trace with the SDK: one trace, its hierarchy, and none of what the task or the events wrote", async () => {
    bodies.length = 0;
    const written: OutputRecord[] = [];
    const telemetry = await startedWith(written);
    const running = batch({
      receivedAt: performance.now() - 3_000,
      queuedAt: performance.now() - 2_000,
      startedAt: performance.now() - 1_000,
    });
    const steps = telemetry.sessionStarted(running);
    const at = performance.now();
    steps?.checked(at - 1_000, at - 990, false);
    steps?.taskStarted(at - 980);
    steps?.agentStarted(at - 900, undefined);
    steps?.event({ type: 'model:start', id: 'MARKER-m', attempt: 1 }, at - 800);
    steps?.event({ type: 'model:end', id: 'MARKER-m', outcome: 'success' }, at - 700);
    steps?.taskEnded(at - 100);
    steps?.verified(at - 100, at - 50, 'complete');
    telemetry.sessionEnded(session(), running);
    await telemetry.shutdown(5_000);
    expect(written).toEqual([]);
    const traced = bodies.find((body) => body.includes('resourceSpans')) ?? '';
    const spans = (
      JSON.parse(traced) as {
        resourceSpans: {
          scopeSpans: {
            spans: {
              traceId: string;
              spanId: string;
              parentSpanId?: string;
              name: string;
              kind: number;
            }[];
          }[];
        }[];
      }
    ).resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
    const byName = new Map(spans.map((span) => [span.name, span]));
    const root = byName.get('nullrivet.session');
    expect(root?.traceId).toBe(steps?.traceId ?? '');
    expect([...byName.keys()].sort()).toEqual([
      'chat qwen2.5-coder:7b',
      'invoke_agent ssh',
      'nullrivet.batch.window',
      'nullrivet.evidence.verify',
      'nullrivet.queue.wait',
      'nullrivet.session',
      'nullrivet.session.check',
      'nullrivet.task.start',
    ]);
    for (const span of spans) expect(span.traceId).toBe(root?.traceId ?? '');
    expect(byName.get('nullrivet.task.start')?.parentSpanId).toBe(
      byName.get('invoke_agent ssh')?.spanId ?? '',
    );
    expect(byName.get('invoke_agent ssh')?.parentSpanId).toBe(root?.spanId ?? '');
    // The request to the model is a CLIENT span (3) under the agent's; the others are INTERNAL (1).
    expect(byName.get('chat qwen2.5-coder:7b')).toMatchObject({
      kind: 3,
      parentSpanId: byName.get('invoke_agent ssh')?.spanId ?? '',
    });
    expect(byName.get('invoke_agent ssh')?.kind).toBe(1);
    for (const kept of ['MARKER', 'session-id-1', '10.9.9.9', 'otlp-token-secret']) {
      expect(traced).not.toContain(kept);
    }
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
    expect(telemetry.stats.metrics).toMatchObject({ exported: 0, failed: 0, invalid: 1 });
  });
});
