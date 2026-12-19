import { getRandomValues, randomUUID } from 'node:crypto';
import { errorMessage } from '../errors.ts';
import type { VerdictStatus } from '../sandbox/evidence-verify.ts';
import type { Secret } from '../sandbox/redaction.ts';
import type {
  ExportOutcome,
  InstrumentSpec,
  MetricsExport,
  MetricsOptions,
  Observation,
  OpenSpan,
  SpanCounts,
  SpanKindSpec,
  SpanRef,
  TelemetryFault,
  TracesExport,
  TracesOptions,
} from '../telemetry/otlp.ts';
import type { CanaryStats } from './canary.ts';
import type { DaemonConfig, DaemonRule, DaemonTelemetry } from './config.ts';
import type { Batch } from './events.ts';
import type { HeartbeatStats } from './heartbeat.ts';
import { type Notification, plainText } from './notifications.ts';
import type { ChannelStats, Delivery, DeliveryOutcome, DeliveryWatch } from './notifier.ts';
import { DROP_REASONS, type DropReason, type Operation, SessionOperations } from './operations.ts';
import { type SessionRecord, type SessionSteps, sessionFailed } from './session.ts';
import type { OutputRecord, SupervisorCounts, SupervisorHealth } from './supervisor.ts';
import { TaskClock } from './task-clock.ts';

// The daemon's metrics and traces, exported over OTLP/HTTP to the endpoint the configuration names.
// Each attribute is one of the instrument's or the span's declared keys, and each value comes from
// the configuration (rule, channel and model names) or from the daemon's own fixed vocabularies
// (reasons, outcomes, severities): nothing a task, a model or an event wrote is exported. A failure
// of an export is told in the records and never stops or holds back the daemon. Each signal is
// exported on its own: one whose receiver fails does not hold back the other.

export type StartMetrics = (options: MetricsOptions) => MetricsExport;
export type StartTraces = (options: TracesOptions) => TracesExport;

export interface ExportModule {
  startMetrics: StartMetrics;
  startTraces: StartTraces;
}

export type TelemetrySignal = 'metrics' | 'traces';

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

const loadExportModule = async (): Promise<ExportModule> =>
  (await import(exportModuleUrl())) as ExportModule;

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
const NOTIFICATION_ATTEMPTS = 'nullrivet.notification.attempts';
const TOKEN_TYPE = 'nullrivet.token.type';
const VERDICT = 'nullrivet.verdict';
const RESOURCE = 'nullrivet.budget.resource';
const SIGNAL = 'nullrivet.signal';
const EVENTS_COUNT = 'nullrivet.events.count';
const FINDINGS_COUNT = 'nullrivet.findings.count';
const ACCOUNTING = 'nullrivet.accounting';
const TOKENS = {
  input: 'nullrivet.tokens.input',
  output: 'nullrivet.tokens.output',
  cacheRead: 'nullrivet.tokens.cache_read',
  cacheWrite: 'nullrivet.tokens.cache_write',
  estimated: 'nullrivet.tokens.estimated',
} as const;
// Of the GenAI semantic conventions of OpenTelemetry, the spans of the agent and of its tool calls:
// their names, `invoke_agent` with the agent's and `execute_tool` with the tool's, and these
// attributes.
const GENAI_OPERATION = 'gen_ai.operation.name';
const GENAI_AGENT = 'gen_ai.agent.name';
const GENAI_TOOL = 'gen_ai.tool.name';
const TOOL = 'nullrivet.tool';
const TOOLS_COUNT = 'nullrivet.tools.count';
const TOOLS_FAILED = 'nullrivet.tools.failed';
// The stable attribute of OpenTelemetry for the class of an error.
const ERROR_TYPE = 'error.type';
const COMPACT_REASON = 'nullrivet.compaction.reason';
const COMPACT_STRATEGY = 'nullrivet.compaction.strategy';
const TOKEN_SOURCE = 'nullrivet.token.source';
const MODEL_ATTEMPT = 'nullrivet.model.attempt';
const MODEL_FIRST_TOKEN = 'nullrivet.model.time_to_first_token';
// Of the GenAI semantic conventions of OpenTelemetry, release v0.1.0 of semantic-conventions-genai,
// the span of a request to a model: its name, `chat` and the model, its CLIENT kind, and these
// attributes. The tokens are the provider's report alone, the input with its cached tokens. The
// package @opentelemetry/semantic-conventions still declares the tokens written to the cache as
// `gen_ai.usage.cache_creation.input_tokens`, deprecated there since the conventions moved to their
// own repository; v0.1.0 names them `cache_write`.
const GENAI_PROVIDER = 'gen_ai.provider.name';
const GENAI_REQUEST_MODEL = 'gen_ai.request.model';
const GENAI_USAGE = {
  input: 'gen_ai.usage.input_tokens',
  output: 'gen_ai.usage.output_tokens',
  cacheRead: 'gen_ai.usage.cache_read.input_tokens',
  cacheWrite: 'gen_ai.usage.cache_write.input_tokens',
} as const;
// The conventions' name of each provider of the runtime; OpenRouter has none of its own there.
const GENAI_PROVIDERS: Readonly<Record<string, string>> = {
  anthropic: 'anthropic',
  google: 'gcp.gemini',
  ollama: 'ollama',
  openai: 'openai',
  openrouter: 'openrouter',
  xai: 'x_ai',
};

// Seconds, for durations from a second to an hour.
const SESSION_BUCKETS = [1, 5, 10, 30, 60, 120, 300, 600, 1200, 1800, 3600];
const WAIT_BUCKETS = [0.1, 0.5, 1, 5, 10, 30, 60, 300, 900, 1800, 3600];
const EXPORT_BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
const TOOL_BUCKETS = [0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30, 60, 300, 900];
const STARTUP_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
const MODEL_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600];
const FIRST_TOKEN_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120];
const BACKOFF_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
const TOKEN_BUCKETS = [1, 4, 16, 64, 256, 1_024, 4_096, 16_384, 65_536, 262_144, 1_048_576];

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
  // Counts of sessions, tokens or MCP calls, by the resource. The unit 1 is a ratio's, which a
  // receiver names as one, as Prometheus does with a suffix `_ratio`.
  gauge(
    'nullrivet.daemon.budget.used',
    '{count}',
    'What the hourly budget counts in the last hour; it falls as entries leave the hour.',
    [RESOURCE],
  ),
  gauge('nullrivet.daemon.budget.limit', '{count}', "The hourly budget's limits.", [RESOURCE]),
  gauge(
    'nullrivet.daemon.budget.held',
    '{state}',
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
  {
    name: 'nullrivet.daemon.tool.calls',
    kind: 'counter',
    unit: '{call}',
    description: "The sessions' tool calls, by tool, outcome and the family of an error's code.",
    integer: true,
    attributes: [RULE, TOOL, OUTCOME, ERROR_TYPE],
  },
  {
    name: 'nullrivet.daemon.tool.duration',
    kind: 'histogram',
    unit: 's',
    description: "How long the sessions' tool calls took, from their start to their end.",
    integer: false,
    attributes: [TOOL, OUTCOME],
    buckets: TOOL_BUCKETS,
  },
  {
    name: 'nullrivet.daemon.context.compactions',
    kind: 'counter',
    unit: '{compaction}',
    description: "The compactions of the sessions' contexts, by reason and strategy.",
    integer: true,
    attributes: [RULE, COMPACT_REASON, COMPACT_STRATEGY, OUTCOME],
  },
  {
    name: 'nullrivet.daemon.task.startup',
    kind: 'histogram',
    unit: 's',
    description: "From a task's start to its agent's: the start of its sandbox or VM.",
    integer: false,
    attributes: [RULE],
    buckets: STARTUP_BUCKETS,
  },
  {
    name: 'nullrivet.daemon.model.duration',
    kind: 'histogram',
    unit: 's',
    description: 'Each attempt of a request to the model, from its start to its end.',
    integer: false,
    attributes: [MODEL, OUTCOME, ERROR_TYPE],
    buckets: MODEL_BUCKETS,
  },
  {
    name: 'nullrivet.daemon.model.tokens',
    kind: 'histogram',
    unit: '{token}',
    description:
      'The tokens of each attempt of a request to the model, by type, those the provider reported apart from those estimated.',
    integer: true,
    attributes: [MODEL, TOKEN_TYPE, TOKEN_SOURCE],
    buckets: TOKEN_BUCKETS,
  },
  {
    name: 'nullrivet.daemon.model.time_to_first_token',
    kind: 'histogram',
    unit: 's',
    description:
      "From an attempt's start to the first text, reasoning or tool call of its response.",
    integer: false,
    attributes: [MODEL],
    buckets: FIRST_TOKEN_BUCKETS,
  },
  {
    name: 'nullrivet.daemon.model.retries',
    kind: 'counter',
    unit: '{retry}',
    description: 'Attempts that sent a request to the model again after one that failed.',
    integer: true,
    attributes: [MODEL],
  },
  {
    name: 'nullrivet.daemon.model.backoff.duration',
    kind: 'histogram',
    unit: 's',
    description: 'The wait before a retry, after the attempt it repeats.',
    integer: false,
    attributes: [MODEL],
    buckets: BACKOFF_BUCKETS,
  },
  counter(
    'nullrivet.telemetry.exports',
    '{export}',
    'Exports by signal and outcome: exported, failed, or answered by what is not OTLP.',
    [SIGNAL, OUTCOME],
  ),
  {
    name: 'nullrivet.telemetry.export.duration',
    kind: 'histogram',
    unit: 's',
    description: 'How long an export took, its attempts included.',
    integer: false,
    attributes: [SIGNAL, OUTCOME],
    buckets: EXPORT_BUCKETS,
  },
  counter(
    'nullrivet.telemetry.rejected',
    '{data_point}',
    'Data points of the metrics the receiver refused in answers that took the others.',
  ),
  counter(
    'nullrivet.telemetry.spans',
    '{span}',
    'Spans ended, and what became of them: exported, rejected, lost, dropped, dropped_root, or limited, never kept.',
    [OUTCOME],
  ),
  counter(
    'nullrivet.telemetry.events.dropped',
    '{event}',
    "Events of the sessions' tasks the telemetry could not use, by why.",
    [REASON],
  ),
  counter('nullrivet.telemetry.faults', '{fault}', 'Errors inside the telemetry, by kind.', [
    REASON,
  ]),
];

const FAULT_TEXT: Record<TelemetryFault, string> = {
  collection: "the daemon's counts could not be read for a collection",
  attributes: 'an observation or a span carried an attribute it does not declare',
  serialization: 'the export could not be serialized',
  internal: 'the OpenTelemetry SDK reported or raised an error',
};

// The exports of a signal, by outcome. `invalid`: answered with what is not an OTLP response.
interface ExportCounts {
  exported: number;
  failed: number;
  invalid: number;
}

export interface TelemetryStats {
  // Present for a signal the configuration exports. `rejected`: data points refused.
  metrics?: ExportCounts & { rejected: number };
  traces?: ExportCounts & { spans: SpanCounts };
  // Events of the tasks the telemetry dropped, by why.
  events: Record<DropReason, number>;
  faults: Record<TelemetryFault, number>;
}

// The spans of a session's trace, by kind: the session, its root; the agent, from the task's start
// to its end; the steps the daemon times; the verification of the evidence log; the agent's tool
// calls, compactions, requests to the model and waits before their retries; and the delivery of a
// notification to a channel, of a session's or, in a trace of its own, of the daemon's.
export const SPANS: readonly SpanKindSpec[] = [
  {
    kind: 'session',
    attributes: [
      RULE,
      PRESET,
      MODEL,
      EVENTS_COUNT,
      OUTCOME,
      FINDINGS_COUNT,
      TOOLS_COUNT,
      TOOLS_FAILED,
      ...Object.values(TOKENS),
      VERDICT,
      ACCOUNTING,
    ],
  },
  { kind: 'agent', attributes: [GENAI_OPERATION, GENAI_AGENT] },
  { kind: 'step', attributes: [] },
  { kind: 'verify', attributes: [VERDICT] },
  { kind: 'tool', attributes: [GENAI_OPERATION, GENAI_TOOL, OUTCOME, ERROR_TYPE] },
  { kind: 'compaction', attributes: [COMPACT_REASON, COMPACT_STRATEGY, OUTCOME] },
  {
    kind: 'chat',
    client: true,
    attributes: [
      GENAI_OPERATION,
      GENAI_PROVIDER,
      GENAI_REQUEST_MODEL,
      OUTCOME,
      ERROR_TYPE,
      MODEL_ATTEMPT,
      MODEL_FIRST_TOKEN,
      ...Object.values(GENAI_USAGE),
      TOKENS.estimated,
    ],
  },
  { kind: 'backoff', attributes: [MODEL_ATTEMPT] },
  {
    kind: 'notification',
    attributes: [CHANNEL, NOTIFICATION_TYPE, RULE, NOTIFICATION_ATTEMPTS, OUTCOME],
  },
];

// A session's trace while the session runs: its root, its agent's span once the task started, the
// time the agent's span ends at, by the monotonic clock, and the tool calls counted on the root.
interface SessionTrace {
  traceId: string;
  root: OpenSpan;
  // From the monotonic clock to the epoch, as it was when the session started: a change of the
  // date while it runs moves none of its spans against the others.
  epoch: (at: number) => number;
  // A step of the daemon's under the root, ended at once.
  step(name: string, from: number, to: number, failed?: boolean): void;
  agent: OpenSpan | null;
  taskEndedAt?: number;
  // The latest end of the agent's start, a tool call, a compaction or a request placed so far.
  settledAt?: number;
  // What had ended when the daemon read the end of the request it holds: that request, and the
  // wait before it, start no earlier, as the agent makes a request once what came before it ended.
  // A request is placed once its usage has come, after the tool calls that follow it; the order of
  // the events tells those apart, which their times, in whole milliseconds, may not. The task's
  // requests come one after the other. Tool calls are not held to it: those of one step run
  // together.
  requestFloor?: number;
  tools: number;
  toolsFailed: number;
}

const settle = (trace: SessionTrace, endedAt: number): void => {
  trace.settledAt = Math.max(trace.settledAt ?? endedAt, endedAt);
};

// Of the session a notification tells of: when the first event of its batch was taken, for one of
// a batch of events, and its trace, when it was drawn.
interface NotificationOrigin {
  receivedAt?: number;
  trace?: SessionTrace;
}

const NO_SPANS: SpanCounts = {
  created: 0,
  exported: 0,
  rejected: 0,
  lost: 0,
  dropped: 0,
  droppedRoots: 0,
  limited: 0,
};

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
  now?: () => number;
  // A number from 0 up to 1, for the draw of the sessions traced.
  random?: () => number;
  fetch?: typeof fetch;
  // The export's module, in place of the one the executable embeds.
  load?: () => Promise<ExportModule>;
}

const randomFraction = (): number => (getRandomValues(new Uint32Array(1))[0] ?? 0) / 2 ** 32;

interface SignalState {
  exports: ExportCounts;
  // What the last export came to: a record is written when that changes, not at every export.
  last: 'none' | 'exported' | 'failed';
  // A partial success is told once until an export is taken whole.
  partial: boolean;
}

const signalState = (): SignalState => ({
  exports: { exported: 0, failed: 0, invalid: 0 },
  last: 'none',
  partial: false,
});

const seconds = (ms: number): number => Math.max(0, ms) / 1000;

export class Telemetry implements DeliveryWatch {
  private metrics: MetricsExport | null = null;
  private traces: TracesExport | null = null;
  private readonly signals: Partial<Record<TelemetrySignal, SignalState>> = {};
  private rejected = 0;
  private spans: Readonly<SpanCounts> = NO_SPANS;
  private readonly faults: Record<TelemetryFault, number> = {
    collection: 0,
    attributes: 0,
    serialization: 0,
    internal: 0,
  };
  private readonly faultsTold = new Set<string>();
  private readonly eventsDropped = Object.fromEntries(
    DROP_REASONS.map((reason) => [reason, 0]),
  ) as Record<DropReason, number>;
  private readonly monotonic: () => number;
  // Keyed by the batch a session runs, which nothing keeps once the session ended or was lost: the
  // trace of a session that has no record is let go with it, never exported.
  private readonly sessionTraces = new WeakMap<Batch, SessionTrace>();
  // Kept beside the notification, which is what a webhook receives, and let go with it.
  private readonly origins = new WeakMap<Notification, NotificationOrigin>();

  private constructor(private readonly deps: TelemetryDeps) {
    this.monotonic = deps.monotonic ?? (() => performance.now());
    const { telemetry: settings } = deps.config;
    if (settings.metrics !== undefined) this.signals.metrics = signalState();
    if (settings.traces !== undefined) this.signals.traces = signalState();
  }

  // What the exports came to, as the stats record holds it.
  get stats(): TelemetryStats {
    const { metrics, traces } = this.signals;
    return {
      ...(metrics === undefined
        ? {}
        : { metrics: { ...metrics.exports, rejected: this.rejected } }),
      ...(traces === undefined ? {} : { traces: { ...traces.exports, spans: { ...this.spans } } }),
      events: { ...this.eventsDropped },
      faults: { ...this.faults },
    };
  }

  // Starts the export of each signal the configuration names. One that cannot be started is told
  // in the records, and the daemon runs on without it: the configuration was valid, so the cause is
  // the runtime's, not the operator's.
  static async start(deps: TelemetryDeps): Promise<Telemetry> {
    const telemetry = new Telemetry(deps);
    const { telemetry: settings } = deps.config;
    const failed = (signal: TelemetrySignal, error: unknown): void =>
      deps.write({
        type: 'telemetry.failed',
        signal,
        error: plainText(`the export could not be started: ${errorMessage(error)}`, deps.secrets),
      });
    let module: ExportModule;
    try {
      module = await (deps.load ?? loadExportModule)();
    } catch (error) {
      for (const signal of Object.keys(telemetry.signals) as TelemetrySignal[]) {
        failed(signal, error);
      }
      return telemetry;
    }
    const common = {
      protocol: settings.protocol,
      headers: Object.fromEntries(
        Object.entries(settings.headers).map(([name, header]) => [
          name,
          header.scheme === undefined ? header.value : `${header.scheme} ${header.value}`,
        ]),
      ),
      timeoutMs: settings.timeoutMs,
      resource: {
        'service.name': 'nullrivet',
        'service.version': deps.version,
        // Tells apart the daemons of one fleet, and two runs of one daemon, without naming the
        // host: an operator who wants that declares host.name.
        'service.instance.id': randomUUID(),
        ...settings.resource,
      },
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    };
    if (settings.metrics !== undefined) {
      try {
        telemetry.metrics = module.startMetrics({
          ...common,
          url: settings.metricsUrl,
          intervalMs: settings.metrics.intervalMs,
          instruments: INSTRUMENTS,
          observe: () => telemetry.observations(),
          exported: (outcome) => telemetry.exported('metrics', outcome),
          faulted: (fault) => telemetry.faulted('metrics', fault),
        });
      } catch (error) {
        failed('metrics', error);
      }
    }
    if (settings.traces !== undefined) {
      try {
        const traces = module.startTraces({
          ...common,
          url: settings.tracesUrl,
          spans: SPANS,
          exported: (outcome) => telemetry.exported('traces', outcome),
          faulted: (fault) => telemetry.faulted('traces', fault),
        });
        telemetry.traces = traces;
        telemetry.spans = traces.counts;
      } catch (error) {
        failed('traces', error);
      }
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
      ...Object.entries(this.signals).flatMap(([signal, state]) =>
        Object.entries(state.exports).map(([outcome, value]) => ({
          name: 'nullrivet.telemetry.exports',
          value,
          attributes: { [SIGNAL]: signal, [OUTCOME]: outcome },
        })),
      ),
      { name: 'nullrivet.telemetry.rejected', value: this.rejected },
      ...(this.signals.traces === undefined
        ? []
        : (
            [
              ['created', this.spans.created],
              ['exported', this.spans.exported],
              ['rejected', this.spans.rejected],
              ['lost', this.spans.lost],
              ['dropped', this.spans.dropped],
              ['dropped_root', this.spans.droppedRoots],
              ['limited', this.spans.limited],
            ] as const
          ).map(([outcome, value]) => ({
            name: 'nullrivet.telemetry.spans',
            value,
            attributes: { [OUTCOME]: outcome },
          }))),
      ...Object.entries(this.eventsDropped).map(([reason, value]) => ({
        name: 'nullrivet.telemetry.events.dropped',
        value,
        attributes: { [REASON]: reason },
      })),
      ...Object.entries(this.faults).map(([reason, value]) => ({
        name: 'nullrivet.telemetry.faults',
        value,
        attributes: { [REASON]: reason },
      })),
    ];
    return observations;
  }

  // The steps of a session as it starts, or null when nothing of it is exported. Every session's
  // start, tool calls and compactions are counted in the metrics; its spans are made when the
  // traces are exported and the session is drawn for them.
  sessionStarted(batch: Batch): SessionSteps | null {
    const trace = this.openTrace(batch);
    if (trace === null && this.metrics === null) return null;
    const { rule } = batch;
    let taskStartedAt: number | undefined;
    let clock: TaskClock | undefined;
    let agentStarted = false;
    // An error in what the telemetry does of a session is the telemetry's, never the session's.
    const guarded = (part: () => void): void => {
      try {
        part();
      } catch {
        this.faulted(trace === null ? 'metrics' : 'traces', 'internal');
      }
    };
    // An event's time, from the `at` the task gave it, or the time it was read.
    const placed = (time: unknown, readAt: number): number => {
      if (clock === undefined) return readAt;
      const { at, refused } = clock.place(time, readAt);
      if (refused) this.eventsDropped.field += 1;
      return at;
    };
    const operations = new SessionOperations({
      ended: (operation) =>
        guarded(() =>
          this.operationEnded(rule, trace, operation, taskStartedAt ?? operation.startedAt),
        ),
      dropped: (reason) => {
        this.eventsDropped[reason] += 1;
      },
    });
    return {
      ...(trace === null ? {} : { traceId: trace.traceId }),
      checked: (start, end, refused) =>
        guarded(() => trace?.step('nullrivet.session.check', start, end, refused)),
      taskStarted: (at) =>
        guarded(() => {
          taskStartedAt = at;
          clock = new TaskClock(at, (this.deps.now ?? Date.now)() - this.monotonic());
          if (trace === null) return;
          trace.agent = trace.root.child({
            kind: 'agent',
            name: `invoke_agent ${rule.id}`,
            startMs: trace.epoch(at),
            attributes: { [GENAI_OPERATION]: 'invoke_agent', [GENAI_AGENT]: rule.id },
          });
        }),
      agentStarted: (readAt, time) =>
        guarded(() => {
          if (agentStarted || taskStartedAt === undefined) return;
          agentStarted = true;
          const at = placed(time, readAt);
          if (trace !== null) settle(trace, at);
          this.record('nullrivet.daemon.task.startup', seconds(at - taskStartedAt), {
            [RULE]: rule.id,
          });
          trace?.agent
            ?.child({
              kind: 'step',
              name: 'nullrivet.task.start',
              startMs: trace.epoch(taskStartedAt),
            })
            .end({ endMs: trace.epoch(at) });
        }),
      event: (event, readAt) =>
        guarded(() => {
          operations.take(event, placed(event.at, readAt));
          if (trace?.settledAt !== undefined && event.type === 'model:end') {
            trace.requestFloor = trace.settledAt;
          }
        }),
      taskEnded: (at) =>
        guarded(() => {
          operations.close(at);
          if (trace !== null) trace.taskEndedAt = at;
        }),
      verified: (start, end, verdict) =>
        guarded(() =>
          trace?.root
            .child({
              kind: 'verify',
              name: 'nullrivet.evidence.verify',
              startMs: trace.epoch(start),
              attributes: { [VERDICT]: verdictOf(verdict) },
            })
            .end({ endMs: trace.epoch(end) }),
        ),
    };
  }

  // Opens a session's trace, when the traces are exported and the session is drawn for them: the
  // draw is the session's alone.
  private openTrace(batch: Batch): SessionTrace | null {
    const traces = this.traces;
    const rate = this.deps.config.telemetry.traces?.sampleRate;
    if (traces === null || rate === undefined) return null;
    if (rate < 1 && (this.deps.random ?? randomFraction)() >= rate) return null;
    return this.traced(() => {
      const monotonic = this.monotonic();
      const anchor = (this.deps.now ?? Date.now)() - monotonic;
      const epoch = (at: number): number => anchor + at;
      const { rule, receivedAt, queuedAt } = batch;
      const startedAt = batch.startedAt ?? monotonic;
      const root = traces.trace({
        kind: 'session',
        name: 'nullrivet.session',
        startMs: epoch(receivedAt ?? queuedAt ?? startedAt),
        attributes: {
          [RULE]: rule.id,
          [PRESET]: rule.preset,
          [MODEL]: rule.model,
          [EVENTS_COUNT]: batch.events.length,
        },
      });
      const ref = root.ref;
      if (ref === undefined) return null;
      const trace: SessionTrace = {
        traceId: ref.traceId,
        root,
        epoch,
        step: (name, from, to, failed = false) =>
          root.child({ kind: 'step', name, startMs: epoch(from) }).end({
            endMs: epoch(to),
            ...(failed ? { status: 'error', description: 'unsafe' } : {}),
          }),
        agent: null,
        tools: 0,
        toolsFailed: 0,
      };
      if (receivedAt !== undefined && queuedAt !== undefined) {
        trace.step('nullrivet.batch.window', receivedAt, queuedAt);
      }
      if (queuedAt !== undefined) trace.step('nullrivet.queue.wait', queuedAt, startedAt);
      this.sessionTraces.set(batch, trace);
      return trace;
    });
  }

  // A tool call, a compaction or a request to the model of a session ended: counted, and a span of
  // its trace. `taskStartedAt` bounds the times the task reports, which the daemon cannot see.
  private operationEnded(
    rule: DaemonRule,
    trace: SessionTrace | null,
    operation: Operation,
    taskStartedAt: number,
  ): void {
    switch (operation.kind) {
      case 'tool':
        this.toolEnded(rule, trace, operation);
        break;
      case 'compaction':
        this.compactionEnded(rule, trace, operation);
        break;
      case 'model':
        this.requestEnded(rule, trace, operation, taskStartedAt);
        break;
    }
  }

  private toolEnded(
    rule: DaemonRule,
    trace: SessionTrace | null,
    operation: Extract<Operation, { kind: 'tool' }>,
  ): void {
    const error = operation.errorType === undefined ? {} : { [ERROR_TYPE]: operation.errorType };
    this.record('nullrivet.daemon.tool.calls', 1, {
      [RULE]: rule.id,
      [TOOL]: operation.tool,
      [OUTCOME]: operation.outcome,
      ...error,
    });
    this.record(
      'nullrivet.daemon.tool.duration',
      seconds(operation.endedAt - operation.startedAt),
      {
        [TOOL]: operation.tool,
        [OUTCOME]: operation.outcome,
      },
    );
    if (trace === null) return;
    trace.tools += 1;
    if (operation.outcome === 'error') trace.toolsFailed += 1;
    settle(trace, operation.endedAt);
    (trace.agent ?? trace.root)
      .child({
        kind: 'tool',
        name: `execute_tool ${operation.tool}`,
        startMs: trace.epoch(operation.startedAt),
        attributes: {
          [GENAI_OPERATION]: 'execute_tool',
          [GENAI_TOOL]: operation.tool,
          [OUTCOME]: operation.outcome,
          ...error,
        },
      })
      .end({
        endMs: trace.epoch(operation.endedAt),
        ...(operation.outcome === 'error'
          ? { status: 'error', description: operation.errorType ?? 'other' }
          : {}),
      });
  }

  private compactionEnded(
    rule: DaemonRule,
    trace: SessionTrace | null,
    operation: Extract<Operation, { kind: 'compaction' }>,
  ): void {
    const strategy =
      operation.strategy === undefined ? {} : { [COMPACT_STRATEGY]: operation.strategy };
    this.record('nullrivet.daemon.context.compactions', 1, {
      [RULE]: rule.id,
      [COMPACT_REASON]: operation.reason,
      [OUTCOME]: operation.outcome,
      ...strategy,
    });
    if (trace === null) return;
    settle(trace, operation.endedAt);
    (trace.agent ?? trace.root)
      .child({
        kind: 'compaction',
        name: 'nullrivet.context.compact',
        startMs: trace.epoch(operation.startedAt),
        attributes: {
          [COMPACT_REASON]: operation.reason,
          [OUTCOME]: operation.outcome,
          ...strategy,
        },
      })
      .end({ endMs: trace.epoch(operation.endedAt) });
  }

  // An attempt of a request to the model, with the usage of its response. It ends at its end's
  // time, the task's `at` or the daemon's reading. Its length, first token and the wait before it
  // are the agent's measures: events held in a buffer arrive together, which would shorten the
  // attempt to the time between their reading. Each measure is bounded: the attempt and the wait by
  // the task's start, the first token by the attempt. An attempt whose length the task did not
  // give, as one still open at the task's end, is the daemon's measure.
  private requestEnded(
    rule: DaemonRule,
    trace: SessionTrace | null,
    operation: Extract<Operation, { kind: 'model' }>,
    taskStartedAt: number,
  ): void {
    const model = { [MODEL]: rule.model };
    const duration =
      operation.durationMs === undefined
        ? operation.endedAt - operation.startedAt
        : Math.min(operation.durationMs, Math.max(0, operation.endedAt - taskStartedAt));
    const startedAt = operation.endedAt - duration;
    const error = operation.errorType === undefined ? {} : { [ERROR_TYPE]: operation.errorType };
    this.record('nullrivet.daemon.model.duration', seconds(duration), {
      ...model,
      [OUTCOME]: operation.outcome,
      ...error,
    });
    const firstToken =
      operation.firstTokenMs === undefined ? undefined : Math.min(operation.firstTokenMs, duration);
    if (firstToken !== undefined) {
      this.record('nullrivet.daemon.model.time_to_first_token', seconds(firstToken), model);
    }
    const retried = (operation.attempt ?? 1) > 1;
    const backoff =
      retried && operation.backoffMs !== undefined
        ? Math.min(operation.backoffMs, Math.max(0, startedAt - taskStartedAt))
        : undefined;
    if (retried) this.record('nullrivet.daemon.model.retries', 1, model);
    if (backoff !== undefined) {
      this.record('nullrivet.daemon.model.backoff.duration', seconds(backoff), model);
    }
    const { reported, estimated } = operation.usage;
    for (const [source, tokens] of [
      ['reported', reported],
      ['estimated', estimated],
    ] as const) {
      if (tokens === undefined) continue;
      for (const [type, value] of [
        ['input', tokens.input],
        ['output', tokens.output],
        ['cache_read', tokens.cacheRead],
        ['cache_write', tokens.cacheWrite],
      ] as const) {
        if (value === 0) continue;
        this.record('nullrivet.daemon.model.tokens', value, {
          ...model,
          [TOKEN_TYPE]: type,
          [TOKEN_SOURCE]: source,
        });
      }
    }
    if (trace === null) return;
    const parent = trace.agent ?? trace.root;
    // The attempt, and the wait before it, start no earlier than what ended before them: the times
    // in whole milliseconds, or read without the task's `at`, would otherwise place them across it.
    const settled = Math.max(taskStartedAt, trace.requestFloor ?? taskStartedAt);
    const spanStartedAt = Math.max(startedAt, settled);
    if (backoff !== undefined) {
      parent
        .child({
          kind: 'backoff',
          name: 'nullrivet.model.backoff',
          startMs: trace.epoch(Math.max(spanStartedAt - backoff, settled)),
          attributes: { [MODEL_ATTEMPT]: operation.attempt ?? 1 },
        })
        .end({ endMs: trace.epoch(spanStartedAt) });
    }
    settle(trace, operation.endedAt);
    // A span moved later, to start after what ended before it, may end before the first token the
    // agent measured from the request's start: the span then leaves it out, and the metric keeps it.
    const spanFirstToken =
      firstToken !== undefined && firstToken <= operation.endedAt - spanStartedAt
        ? firstToken
        : undefined;
    const slash = rule.model.indexOf('/');
    const provider = slash < 0 ? rule.model : rule.model.slice(0, slash);
    const requested = slash < 0 ? rule.model : rule.model.slice(slash + 1);
    const estimatedTotal =
      estimated === undefined
        ? 0
        : estimated.input + estimated.output + estimated.cacheRead + estimated.cacheWrite;
    parent
      .child({
        kind: 'chat',
        name: `chat ${requested}`,
        startMs: trace.epoch(spanStartedAt),
        attributes: {
          [GENAI_OPERATION]: 'chat',
          [GENAI_PROVIDER]: GENAI_PROVIDERS[provider] ?? provider,
          [GENAI_REQUEST_MODEL]: requested,
          [OUTCOME]: operation.outcome,
          ...error,
          ...(operation.attempt === undefined ? {} : { [MODEL_ATTEMPT]: operation.attempt }),
          ...(spanFirstToken === undefined ? {} : { [MODEL_FIRST_TOKEN]: seconds(spanFirstToken) }),
          ...(reported === undefined
            ? {}
            : {
                [GENAI_USAGE.input]: reported.input + reported.cacheRead + reported.cacheWrite,
                [GENAI_USAGE.output]: reported.output,
                ...(reported.cacheRead === 0
                  ? {}
                  : { [GENAI_USAGE.cacheRead]: reported.cacheRead }),
                ...(reported.cacheWrite === 0
                  ? {}
                  : { [GENAI_USAGE.cacheWrite]: reported.cacheWrite }),
              }),
          ...(estimatedTotal === 0 ? {} : { [TOKENS.estimated]: estimatedTotal }),
        },
      })
      .end({
        endMs: trace.epoch(operation.endedAt),
        ...(operation.outcome === 'error'
          ? { status: 'error', description: operation.errorType ?? 'other' }
          : {}),
      });
  }

  // Ends a session's trace with its record: the agent's span at the task's end, the root now.
  private endTrace(trace: SessionTrace, record: SessionRecord): void {
    const failed = sessionFailed(record);
    const status = failed
      ? ({ status: 'error', description: record.failure ?? record.reason ?? 'error' } as const)
      : {};
    trace.agent?.end({
      endMs: trace.epoch(trace.taskEndedAt ?? this.monotonic()),
      ...status,
    });
    const { tokens } = record;
    trace.root.end({
      endMs: trace.epoch(this.monotonic()),
      ...status,
      attributes: {
        [OUTCOME]: record.failure ?? record.reason ?? 'unknown',
        [FINDINGS_COUNT]: record.findings.length,
        [TOOLS_COUNT]: trace.tools,
        [TOOLS_FAILED]: trace.toolsFailed,
        [TOKENS.input]: tokens.input,
        [TOKENS.output]: tokens.output,
        [TOKENS.cacheRead]: tokens.cacheRead,
        [TOKENS.cacheWrite]: tokens.cacheWrite,
        [TOKENS.estimated]: tokens.estimated,
        [ACCOUNTING]: record.accounting,
        ...(record.evidence === null ? {} : { [VERDICT]: verdictOf(record.evidence.verified) }),
      },
    });
  }

  // Runs a part of a session's trace: an error in it is a fault of the traces, never the session's.
  private traced<T>(part: () => T): T | null {
    try {
      return part();
    } catch {
      this.faulted('traces', 'internal');
      return null;
    }
  }

  // A session's record, with the batch it ran.
  sessionEnded(record: SessionRecord, batch: Batch | undefined): void {
    const trace = batch === undefined ? undefined : this.sessionTraces.get(batch);
    if (trace !== undefined && batch !== undefined) {
      this.sessionTraces.delete(batch);
      this.traced(() => this.endTrace(trace, record));
    }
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
        [VERDICT]: verdictOf(record.evidence.verified),
      });
    }
  }

  // A notification made of a session's record, which the notifier sees before the session's trace
  // ends.
  made(notification: Notification, batch: Batch | undefined): void {
    if (batch === undefined) return;
    const trace = this.sessionTraces.get(batch);
    if (trace === undefined && batch.receivedAt === undefined) return;
    this.origins.set(notification, {
      ...(batch.receivedAt === undefined ? {} : { receivedAt: batch.receivedAt }),
      ...(trace === undefined ? {} : { trace }),
    });
  }

  taken(channel: string, notification: Notification, held: readonly Notification[]): Delivery {
    const takenAt = this.monotonic();
    return {
      ended: (outcome, attempts) => {
        // An error in what the telemetry does of a notification is the telemetry's, never the
        // notification's.
        try {
          this.deliveryEnded(channel, notification, held, takenAt, outcome, attempts);
        } catch {
          this.faulted(this.traces === null ? 'metrics' : 'traces', 'internal');
        }
      },
    };
  }

  // A notification's delivery to a channel, from when the channel took it to its end: an alert is
  // timed from its batch's first event when delivered; a session's notification is a span of its
  // trace, or of none when the session was not drawn; the daemon's own, and the summary of what a
  // minute held back, are traces of their own, the summary's linked to the sessions it held back.
  private deliveryEnded(
    channel: string,
    notification: Notification,
    held: readonly Notification[],
    takenAt: number,
    outcome: DeliveryOutcome,
    attempts: number,
  ): void {
    const endedAt = this.monotonic();
    const origin = this.origins.get(notification);
    if (outcome === 'sent' && origin?.receivedAt !== undefined) {
      this.record(
        'nullrivet.daemon.alert.delivery.duration',
        seconds(endedAt - origin.receivedAt),
        { [CHANNEL]: channel, [NOTIFICATION_TYPE]: notification.type },
      );
    }
    const traces = this.traces;
    if (traces === null) return;
    const span = {
      kind: 'notification',
      name: 'nullrivet.notification.send',
      attributes: {
        [CHANNEL]: channel,
        [NOTIFICATION_TYPE]: notification.type,
        ...(notification.rule === undefined ? {} : { [RULE]: notification.rule }),
      },
    };
    const end = {
      ...(outcome === 'sent' ? {} : { status: 'error' as const, description: outcome }),
      attributes: { [NOTIFICATION_ATTEMPTS]: attempts, [OUTCOME]: outcome },
    };
    if (notification.session !== undefined) {
      const trace = origin?.trace;
      if (trace === undefined) return;
      trace.root
        .child({ ...span, startMs: trace.epoch(takenAt) })
        .end({ ...end, endMs: trace.epoch(endedAt) });
      return;
    }
    const anchor = (this.deps.now ?? Date.now)() - endedAt;
    const links = new Map<string, SpanRef>();
    for (const other of held) {
      const ref = this.origins.get(other)?.trace?.root.ref;
      if (ref !== undefined) links.set(ref.traceId, ref);
    }
    traces
      .trace({ ...span, startMs: anchor + takenAt, links: [...links.values()] })
      .end({ ...end, endMs: anchor + endedAt });
  }

  private exported(signal: TelemetrySignal, outcome: ExportOutcome): void {
    const state = this.signals[signal];
    if (state === undefined) return;
    this.record('nullrivet.telemetry.export.duration', seconds(outcome.durationMs), {
      [SIGNAL]: signal,
      [OUTCOME]: outcome.outcome,
    });
    state.exports[outcome.outcome] += 1;
    // An answer that is not OTLP is no export: it neither counts as one nor ends a failure.
    if (outcome.outcome !== 'exported') {
      if (state.last !== 'failed') {
        this.deps.write({
          type: 'telemetry.failed',
          signal,
          error: outcome.error ?? 'the export failed',
        });
      }
      state.last = 'failed';
      return;
    }
    if (state.last === 'failed') this.deps.write({ type: 'telemetry.restored', signal });
    state.last = 'exported';
    if (outcome.rejected === 0 && !outcome.warning) {
      state.partial = false;
      return;
    }
    // The spans' share is counted by the export, which knows how many each export held.
    if (signal === 'metrics') this.rejected += outcome.rejected;
    if (state.partial) return;
    state.partial = true;
    this.deps.write({
      type: 'telemetry.partial',
      signal,
      rejected: outcome.rejected,
      warning: outcome.warning,
    });
  }

  // Each kind of fault is told once for a signal: a fault that repeats at every collection would
  // otherwise write a record a minute.
  private faulted(signal: TelemetrySignal, fault: TelemetryFault): void {
    this.faults[fault] += 1;
    const told = `${signal}:${fault}`;
    if (this.faultsTold.has(told)) return;
    this.faultsTold.add(told);
    this.deps.write({
      type: 'telemetry.fault',
      signal,
      fault,
      error: FAULT_TEXT[fault],
    });
  }

  // Exports what is left of each signal and stops, within `ms` for both.
  async shutdown(ms: number): Promise<void> {
    const { metrics, traces } = this;
    this.metrics = null;
    this.traces = null;
    await Promise.all([metrics?.shutdown(ms), traces?.shutdown(ms)]);
  }
}

const verdictOf = (verdict: VerdictStatus | null): string => verdict ?? 'unverified';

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
