import { randomUUID } from 'node:crypto';
import { errorMessage } from '../errors.ts';
import type { Secret } from '../sandbox/redaction.ts';
import type {
  ExportOutcome,
  InstrumentSpec,
  MetricsExport,
  MetricsOptions,
  Observation,
  TelemetryFault,
} from '../telemetry/otlp.ts';
import type { CanaryStats } from './canary.ts';
import type { DaemonConfig, DaemonTelemetry } from './config.ts';
import type { Batch } from './events.ts';
import type { HeartbeatStats } from './heartbeat.ts';
import { type Notification, plainText } from './notifications.ts';
import type { ChannelStats } from './notifier.ts';
import type { SessionRecord } from './session.ts';
import type { OutputRecord, SupervisorCounts, SupervisorHealth } from './supervisor.ts';

// The daemon's metrics, exported over OTLP/HTTP to the endpoint the configuration names. Each
// attribute is one of the instrument's declared keys, and each value comes from the configuration
// (rule, channel and model names) or from the daemon's own fixed vocabularies (reasons, outcomes,
// severities): nothing a task, a model or an event wrote is exported. A failure of the export is
// told in the records and never stops or holds back the daemon.

export type StartMetrics = (options: MetricsOptions) => MetricsExport;

// The export runs from a module the build embeds as an entry point of its own, by its path
// relative to src/, and that is loaded only when the configuration enables telemetry. The URL is
// absolute in both cases: a relative specifier that is not embedded would be looked up in the
// working directory, where a repository could place a file of that name.
const COMPILED_ROOT = 'file:///$bunfs/';
const exportModuleUrl = (): string =>
  (import.meta.url.startsWith(COMPILED_ROOT)
    ? new URL('./telemetry/otlp.ts', import.meta.url)
    : new URL('../telemetry/otlp.ts', import.meta.url)
  ).href;

const loadStartMetrics = async (): Promise<StartMetrics> =>
  ((await import(exportModuleUrl())) as { startMetrics: StartMetrics }).startMetrics;

// What the daemon's parts count, read at each collection.
export interface DaemonSnapshot {
  counts: SupervisorCounts;
  health: SupervisorHealth;
  notifications?: Record<string, ChannelStats>;
  heartbeat?: HeartbeatStats;
  canaries?: CanaryStats;
  socket?: { connections: number; refused: number; evicted: number };
}

const RULE = 'nullrivet.rule';
const PRESET = 'nullrivet.preset';
const MODEL = 'nullrivet.model';
const OUTCOME = 'nullrivet.outcome';
const REASON = 'nullrivet.reason';
const SEVERITY = 'nullrivet.severity';
const CHANNEL = 'nullrivet.channel';
const NOTIFICATION_TYPE = 'nullrivet.notification.type';
const TOKEN_TYPE = 'nullrivet.token.type';
const VERDICT = 'nullrivet.verdict';
const RESOURCE = 'nullrivet.budget.resource';

// Seconds, for durations from a second to an hour.
const SESSION_BUCKETS = [1, 5, 10, 30, 60, 120, 300, 600, 1200, 1800, 3600];
const WAIT_BUCKETS = [0.1, 0.5, 1, 5, 10, 30, 60, 300, 900, 1800, 3600];
const EXPORT_BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

const counter = (
  name: string,
  unit: string,
  description: string,
  attributes: readonly string[] = [],
): InstrumentSpec => ({
  name,
  kind: 'observableCounter',
  unit,
  description,
  integer: true,
  attributes,
});

const gauge = (
  name: string,
  unit: string,
  description: string,
  attributes: readonly string[] = [],
): InstrumentSpec => ({
  name,
  kind: 'observableGauge',
  unit,
  description,
  integer: true,
  attributes,
});

export const INSTRUMENTS: readonly InstrumentSpec[] = [
  counter(
    'nullrivet.daemon.events.received',
    '{event}',
    'Lines read on the inputs, events or not.',
  ),
  counter(
    'nullrivet.daemon.events.deduplicated',
    '{event}',
    'Events taken as repeats of one taken before.',
  ),
  counter('nullrivet.daemon.events.dropped', '{event}', 'Events dropped, by why.', [REASON]),
  counter('nullrivet.daemon.sessions.started', '{session}', 'Sessions started.'),
  counter('nullrivet.daemon.sessions.failed', '{session}', 'Sessions that failed.'),
  counter('nullrivet.daemon.sessions.cancelled', '{session}', 'Sessions cancelled by a drain.'),
  counter(
    'nullrivet.daemon.periodic.skipped',
    '{run}',
    'Runs of a periodic rule passed over: its last session had not ended, or the queue was full.',
  ),
  gauge('nullrivet.daemon.sessions.running', '{session}', 'Sessions running.'),
  gauge(
    'nullrivet.daemon.sessions.overdue',
    '{session}',
    'Sessions running past every limit they hold.',
  ),
  gauge('nullrivet.daemon.queue.depth', '{batch}', 'Batches waiting for a session.'),
  gauge(
    'nullrivet.daemon.checks.stalled',
    '{rule}',
    'Rules whose checks before a session did not end in time and still run.',
  ),
  gauge(
    'nullrivet.daemon.budget.used',
    '1',
    'What the hourly budget counts in the last hour; it falls as entries leave the hour.',
    [RESOURCE],
  ),
  gauge('nullrivet.daemon.budget.limit', '1', "The hourly budget's limits.", [RESOURCE]),
  gauge(
    'nullrivet.daemon.budget.held',
    '1',
    '1 while the hourly budget holds back a batch that could start, 0 otherwise.',
  ),
  counter(
    'nullrivet.daemon.notifications',
    '{notification}',
    'Notifications given to each channel, by what became of them.',
    [CHANNEL, OUTCOME],
  ),
  counter('nullrivet.daemon.heartbeat.beats', '{beat}', 'Beats due, by what became of them.', [
    OUTCOME,
  ]),
  counter('nullrivet.daemon.canaries', '{canary}', 'Canaries, by what became of them.', [OUTCOME]),
  gauge('nullrivet.daemon.socket.connections', '{connection}', 'Connections open on the socket.'),
  counter(
    'nullrivet.daemon.socket.rejected',
    '{connection}',
    'Connections the socket refused, or closed for a new one.',
    [REASON],
  ),
  {
    name: 'nullrivet.daemon.session.duration',
    kind: 'histogram',
    unit: 's',
    description: 'From the start of a session to its record, its checks and verifier included.',
    integer: false,
    attributes: [RULE, PRESET, OUTCOME],
    buckets: SESSION_BUCKETS,
  },
  {
    name: 'nullrivet.daemon.queue.wait',
    kind: 'histogram',
    unit: 's',
    description: 'From the close of a batch to the start of its session.',
    integer: false,
    attributes: [RULE],
    buckets: WAIT_BUCKETS,
  },
  {
    name: 'nullrivet.daemon.alert.delivery.duration',
    kind: 'histogram',
    unit: 's',
    description:
      'From the first event of a batch to the delivery of a notification of its session, by channel.',
    integer: false,
    attributes: [CHANNEL, NOTIFICATION_TYPE],
    buckets: SESSION_BUCKETS,
  },
  {
    name: 'nullrivet.daemon.tokens',
    kind: 'counter',
    unit: '{token}',
    description: "Tokens of the sessions' usage events, estimated ones included.",
    integer: true,
    attributes: [RULE, MODEL, TOKEN_TYPE],
  },
  {
    name: 'nullrivet.daemon.tokens.estimated',
    kind: 'counter',
    unit: '{token}',
    description:
      'Of nullrivet.daemon.tokens, those counted at estimates for requests the provider reported no usage of.',
    integer: true,
    attributes: [RULE, MODEL],
  },
  {
    name: 'nullrivet.daemon.findings',
    kind: 'counter',
    unit: '{finding}',
    description: 'Findings the sessions recorded, by severity.',
    integer: true,
    attributes: [RULE, SEVERITY],
  },
  {
    name: 'nullrivet.daemon.evidence.verifications',
    kind: 'counter',
    unit: '{log}',
    description: "What the daemon's verifier found of the sessions' evidence logs.",
    integer: true,
    attributes: [RULE, VERDICT],
  },
  counter(
    'nullrivet.telemetry.exports',
    '{export}',
    'Exports of the metrics, by outcome: exported, failed, or answered by what is not OTLP.',
    [OUTCOME],
  ),
  {
    name: 'nullrivet.telemetry.export.duration',
    kind: 'histogram',
    unit: 's',
    description: 'How long an export took, its attempts included.',
    integer: false,
    attributes: [OUTCOME],
    buckets: EXPORT_BUCKETS,
  },
  counter(
    'nullrivet.telemetry.rejected',
    '{data_point}',
    'Data points the receiver refused in answers that took the others.',
  ),
  counter('nullrivet.telemetry.faults', '{fault}', 'Errors inside the telemetry, by kind.', [
    REASON,
  ]),
];

const FAULT_TEXT: Record<TelemetryFault, string> = {
  collection: "the daemon's counts could not be read for a collection",
  attributes: 'an observation carried an attribute its instrument does not declare',
  serialization: 'the metrics could not be serialized',
  internal: 'the OpenTelemetry SDK reported an error',
};

export interface TelemetryStats {
  exported: number;
  failed: number;
  // Answered with what is not an OTLP response.
  invalid: number;
  rejected: number;
  faults: Record<TelemetryFault, number>;
}

export interface TelemetryDeps {
  config: Pick<DaemonConfig, 'budget' | 'rules'> & { telemetry: DaemonTelemetry };
  version: string;
  snapshot: () => DaemonSnapshot;
  // Where the telemetry's failures are told: the daemon's records, never a channel and never the
  // telemetry itself, so that a failing receiver makes no work for itself.
  write: (record: OutputRecord) => void;
  // Taken out of the error of a start that failed before it is written. Nothing of the receiver's
  // answers is written: their text could quote a header the daemon sent.
  secrets: readonly Secret[];
  monotonic?: () => number;
  fetch?: typeof fetch;
  // The export's module, in place of the one the executable embeds.
  load?: () => Promise<StartMetrics>;
}

const seconds = (ms: number): number => Math.max(0, ms) / 1000;

export class Telemetry {
  readonly stats: TelemetryStats = {
    exported: 0,
    failed: 0,
    invalid: 0,
    rejected: 0,
    faults: { collection: 0, attributes: 0, serialization: 0, internal: 0 },
  };
  private metrics: MetricsExport | null = null;
  private readonly monotonic: () => number;
  // What the last export came to: a record is written when that changes, not at every export.
  private last: 'none' | 'exported' | 'failed' = 'none';
  // A partial success is told once until an export is taken whole.
  private partial = false;
  private readonly faultsTold = new Set<TelemetryFault>();

  private constructor(private readonly deps: TelemetryDeps) {
    this.monotonic = deps.monotonic ?? (() => performance.now());
  }

  // Starts the export. One that cannot be started is told in the records, and the daemon runs on
  // without it: the configuration was valid, so the cause is the runtime's, not the operator's.
  static async start(deps: TelemetryDeps): Promise<Telemetry> {
    const telemetry = new Telemetry(deps);
    const { telemetry: settings } = deps.config;
    try {
      const start = await (deps.load ?? loadStartMetrics)();
      telemetry.metrics = start({
        url: settings.metricsUrl,
        protocol: settings.protocol,
        headers: Object.fromEntries(
          Object.entries(settings.headers).map(([name, header]) => [
            name,
            header.scheme === undefined ? header.value : `${header.scheme} ${header.value}`,
          ]),
        ),
        timeoutMs: settings.timeoutMs,
        intervalMs: settings.metrics.intervalMs,
        resource: {
          'service.name': 'nullrivet',
          'service.version': deps.version,
          // Tells apart the daemons of one fleet, and two runs of one daemon, without naming the
          // host: an operator who wants that declares host.name.
          'service.instance.id': randomUUID(),
          ...settings.resource,
        },
        instruments: INSTRUMENTS,
        observe: () => telemetry.observations(),
        exported: (outcome) => telemetry.exported(outcome),
        faulted: (fault) => telemetry.faulted(fault),
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      });
    } catch (error) {
      deps.write({
        type: 'telemetry.failed',
        signal: 'metrics',
        error: plainText(`the export could not be started: ${errorMessage(error)}`, deps.secrets),
      });
    }
    return telemetry;
  }

  private record(name: string, value: number, attributes?: Record<string, string>): void {
    this.metrics?.record(name, value, attributes);
  }

  private observations(): Observation[] {
    const { counts, health, notifications, heartbeat, canaries, socket } = this.deps.snapshot();
    const { budget } = this.deps.config;
    const observations: Observation[] = [
      { name: 'nullrivet.daemon.events.received', value: counts.events.received },
      { name: 'nullrivet.daemon.events.deduplicated', value: counts.events.deduplicated },
      ...Object.entries(counts.events.dropped).map(([reason, value]) => ({
        name: 'nullrivet.daemon.events.dropped',
        value,
        attributes: { [REASON]: reason },
      })),
      { name: 'nullrivet.daemon.sessions.started', value: counts.sessions.started },
      { name: 'nullrivet.daemon.sessions.failed', value: counts.sessions.failed },
      { name: 'nullrivet.daemon.sessions.cancelled', value: counts.sessions.cancelled },
      { name: 'nullrivet.daemon.periodic.skipped', value: counts.sessions.skipped },
      { name: 'nullrivet.daemon.sessions.running', value: counts.sessions.running },
      { name: 'nullrivet.daemon.sessions.overdue', value: health.overdue },
      { name: 'nullrivet.daemon.queue.depth', value: counts.sessions.queued },
      { name: 'nullrivet.daemon.checks.stalled', value: health.stalledChecks },
      { name: 'nullrivet.daemon.budget.held', value: health.budgetHeld ? 1 : 0 },
      ...budgetObservations('nullrivet.daemon.budget.used', counts.budget),
      ...budgetObservations('nullrivet.daemon.budget.limit', {
        sessions: budget.sessionsPerHour,
        tokens: budget.tokensPerHour,
        ...(budget.mcpCallsPerHour === undefined ? {} : { mcpCalls: budget.mcpCallsPerHour }),
      }),
      ...Object.entries(notifications ?? {}).flatMap(([channel, stats]) =>
        Object.entries(stats).map(([outcome, value]) => ({
          name: 'nullrivet.daemon.notifications',
          value,
          attributes: { [CHANNEL]: channel, [OUTCOME]: outcome },
        })),
      ),
      ...Object.entries(heartbeat ?? {}).map(([outcome, value]) => ({
        name: 'nullrivet.daemon.heartbeat.beats',
        value,
        attributes: { [OUTCOME]: outcome },
      })),
      ...(canaries === undefined
        ? []
        : (['received', 'sent', 'failed', 'limited', 'refused', 'unknown'] as const).map(
            (outcome) => ({
              name: 'nullrivet.daemon.canaries',
              value: canaries[outcome],
              attributes: { [OUTCOME]: outcome },
            }),
          )),
      ...(socket === undefined
        ? []
        : [
            { name: 'nullrivet.daemon.socket.connections', value: socket.connections },
            ...(['refused', 'evicted'] as const).map((reason) => ({
              name: 'nullrivet.daemon.socket.rejected',
              value: socket[reason],
              attributes: { [REASON]: reason },
            })),
          ]),
      {
        name: 'nullrivet.telemetry.exports',
        value: this.stats.exported,
        attributes: { [OUTCOME]: 'exported' },
      },
      {
        name: 'nullrivet.telemetry.exports',
        value: this.stats.failed,
        attributes: { [OUTCOME]: 'failed' },
      },
      {
        name: 'nullrivet.telemetry.exports',
        value: this.stats.invalid,
        attributes: { [OUTCOME]: 'invalid' },
      },
      { name: 'nullrivet.telemetry.rejected', value: this.stats.rejected },
      ...Object.entries(this.stats.faults).map(([reason, value]) => ({
        name: 'nullrivet.telemetry.faults',
        value,
        attributes: { [REASON]: reason },
      })),
    ];
    return observations;
  }

  // A session's record, with the batch it ran.
  sessionEnded(record: SessionRecord, batch: Batch | undefined): void {
    const rule = { [RULE]: record.rule };
    const outcome = record.failure ?? record.reason ?? 'unknown';
    if (batch?.startedAt !== undefined) {
      this.record(
        'nullrivet.daemon.session.duration',
        seconds(this.monotonic() - batch.startedAt),
        {
          ...rule,
          [PRESET]: record.preset,
          [OUTCOME]: outcome,
        },
      );
      if (batch.queuedAt !== undefined) {
        this.record('nullrivet.daemon.queue.wait', seconds(batch.startedAt - batch.queuedAt), rule);
      }
    }
    // The model as the rule names it: a session record does not hold it.
    const model = batch?.rule.model;
    if (model !== undefined) {
      const { input, output, cacheRead, cacheWrite, estimated } = record.tokens;
      for (const [type, value] of [
        ['input', input],
        ['output', output],
        ['cache_read', cacheRead],
        ['cache_write', cacheWrite],
      ] as const) {
        if (value > 0) {
          this.record('nullrivet.daemon.tokens', value, {
            ...rule,
            [MODEL]: model,
            [TOKEN_TYPE]: type,
          });
        }
      }
      if (estimated > 0) {
        this.record('nullrivet.daemon.tokens.estimated', estimated, { ...rule, [MODEL]: model });
      }
    }
    const bySeverity = new Map<string, number>();
    for (const finding of record.findings) {
      bySeverity.set(finding.severity, (bySeverity.get(finding.severity) ?? 0) + 1);
    }
    for (const [severity, count] of bySeverity) {
      this.record('nullrivet.daemon.findings', count, { ...rule, [SEVERITY]: severity });
    }
    if (record.evidence !== null) {
      this.record('nullrivet.daemon.evidence.verifications', 1, {
        ...rule,
        [VERDICT]: record.evidence.verified ?? 'unverified',
      });
    }
  }

  // A notification a channel delivered; `receivedAt` is set for one of a batch of events.
  delivered(channel: string, notification: Notification, receivedAt: number | undefined): void {
    if (receivedAt === undefined) return;
    this.record(
      'nullrivet.daemon.alert.delivery.duration',
      seconds(this.monotonic() - receivedAt),
      {
        [CHANNEL]: channel,
        [NOTIFICATION_TYPE]: notification.type,
      },
    );
  }

  private exported(outcome: ExportOutcome): void {
    this.record('nullrivet.telemetry.export.duration', seconds(outcome.durationMs), {
      [OUTCOME]: outcome.outcome,
    });
    // An answer that is not OTLP is no export: it neither counts as one nor ends a failure.
    if (outcome.outcome !== 'exported') {
      this.stats[outcome.outcome] += 1;
      if (this.last !== 'failed') {
        this.deps.write({
          type: 'telemetry.failed',
          signal: 'metrics',
          error: outcome.error ?? 'the export failed',
        });
      }
      this.last = 'failed';
      return;
    }
    this.stats.exported += 1;
    if (this.last === 'failed') this.deps.write({ type: 'telemetry.restored', signal: 'metrics' });
    this.last = 'exported';
    if (outcome.rejected === 0 && !outcome.warning) {
      this.partial = false;
      return;
    }
    this.stats.rejected += outcome.rejected;
    if (this.partial) return;
    this.partial = true;
    this.deps.write({
      type: 'telemetry.partial',
      signal: 'metrics',
      rejected: outcome.rejected,
      warning: outcome.warning,
    });
  }

  // Each kind of fault is told once: a fault that repeats at every collection would otherwise
  // write a record a minute.
  private faulted(fault: TelemetryFault): void {
    this.stats.faults[fault] += 1;
    if (this.faultsTold.has(fault)) return;
    this.faultsTold.add(fault);
    this.deps.write({
      type: 'telemetry.fault',
      signal: 'metrics',
      fault,
      error: FAULT_TEXT[fault],
    });
  }

  // Exports what is left and stops, within `ms`.
  async shutdown(ms: number): Promise<void> {
    const metrics = this.metrics;
    this.metrics = null;
    await metrics?.shutdown(ms);
  }
}

const budgetObservations = (
  name: string,
  values: { sessions: number; tokens: number; mcpCalls?: number },
): Observation[] => [
  { name, value: values.sessions, attributes: { [RESOURCE]: 'sessions' } },
  { name, value: values.tokens, attributes: { [RESOURCE]: 'tokens' } },
  ...(values.mcpCalls === undefined
    ? []
    : [{ name, value: values.mcpCalls, attributes: { [RESOURCE]: 'mcp_calls' } }]),
];
