// The export of the daemon's metrics and traces over OTLP/HTTP, on the OpenTelemetry SDK.
//
// This module is an entry point of its own in the executable, loaded only when the configuration
// enables telemetry: in the main bundle, the SDK would lengthen every start of the CLI. It imports
// the SDK and types alone, and is given what it needs of the daemon, so that no module of the
// daemon is bundled into it a second time.
//
// The SDK's OTLP exporter classes read OTEL_EXPORTER_OTLP_* variables and add the headers found
// there to every request, whatever the code gives them; none of them is used. The SDK keeps the
// instruments and the spans and serializes; the request is made here with fetch, told to follow no
// redirect, and its answer is read within a bound. The SDK's span processors are not used either:
// the batching one tells the spans it drops only in a log, and the daemon counts them.

import {
  type Attributes,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
  ValueType,
} from '@opentelemetry/api';
import { ExportResultCode, setGlobalErrorHandler } from '@opentelemetry/core';
import {
  JsonMetricsSerializer,
  JsonTraceSerializer,
  ProtobufMetricsSerializer,
  ProtobufTraceSerializer,
} from '@opentelemetry/otlp-transformer';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AggregationTemporality,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from '@opentelemetry/sdk-metrics';
import {
  AlwaysOnSampler,
  type IdGenerator,
  type ReadableSpan,
  type Span,
  type SpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';

export type InstrumentKind = 'counter' | 'histogram' | 'observableCounter' | 'observableGauge';

export interface InstrumentSpec {
  name: string;
  kind: InstrumentKind;
  unit: string;
  description: string;
  // Counts are whole numbers; durations are not.
  integer: boolean;
  // The only attribute keys an observation of it may carry.
  attributes: readonly string[];
  // A histogram's bucket boundaries.
  buckets?: readonly number[];
}

export interface Observation {
  name: string;
  value: number;
  attributes?: Readonly<Record<string, string>>;
}

// What went wrong inside the telemetry, apart from an export: reading the daemon's counts threw,
// an observation or a span carried an attribute it does not declare, the metrics or the spans could
// not be serialized, or the SDK reported an error of its own.
export type TelemetryFault = 'collection' | 'attributes' | 'serialization' | 'internal';

export interface ExportOutcome {
  // `exported`: the receiver took the export, whole or in part. `failed`: no answer came, or one
  // that refused it. `invalid`: the answer is not an OTLP response, as a proxy's login page.
  outcome: 'exported' | 'failed' | 'invalid';
  durationMs: number;
  // Data points or spans the receiver refused, in an answer that took the others.
  rejected: number;
  // The receiver's answer held a message. Its text is not kept: it comes from outside the host,
  // and can quote what the request carried, its headers included.
  warning: boolean;
  // Why the export did not succeed, in the transport's words: never the endpoint, a header or
  // text of the answer.
  error?: string;
}

interface ExportOptions {
  url: string;
  protocol: 'http/protobuf' | 'http/json';
  headers: Readonly<Record<string, string>>;
  timeoutMs: number;
  resource: Readonly<Record<string, string>>;
  exported: (outcome: ExportOutcome) => void;
  faulted: (fault: TelemetryFault) => void;
  fetch?: typeof fetch;
}

export interface MetricsOptions extends ExportOptions {
  intervalMs: number;
  instruments: readonly InstrumentSpec[];
  // Read at each collection, for the observable instruments.
  observe: () => readonly Observation[];
}

export interface MetricsExport {
  record(name: string, value: number, attributes?: Readonly<Record<string, string>>): void;
  // Exports what is left and stops, within `ms`: an export still under way then is ended. Resolves
  // whether it ended in time.
  shutdown(ms: number): Promise<boolean>;
}

// A kind of span, and the only attribute keys a span of it may carry.
export interface SpanKindSpec {
  kind: string;
  attributes: readonly string[];
  // A request the process makes to another service, as a call to a model: the span's kind is
  // CLIENT; INTERNAL otherwise.
  client?: true;
}

export type SpanAttributes = Readonly<Record<string, string | number | boolean>>;

export interface SpanRef {
  traceId: string;
  spanId: string;
}

export interface SpanStart {
  kind: string;
  // Built by the daemon from the configuration's names and its own vocabularies, never from what a
  // task or a model wrote.
  name: string;
  // Milliseconds since the epoch.
  startMs: number;
  attributes?: SpanAttributes;
  links?: readonly SpanRef[];
}

export interface SpanEnd {
  // Milliseconds since the epoch; one before the start ends the span at its start.
  endMs: number;
  status?: 'ok' | 'error';
  // One of the daemon's fixed words, never an error's message.
  description?: string;
  attributes?: SpanAttributes;
}

// A span under way. A span the telemetry could not keep, past the limit of its trace or after the
// export stopped, has no ids and does nothing.
export interface OpenSpan {
  readonly ref?: SpanRef;
  child(start: SpanStart): OpenSpan;
  end(end: SpanEnd): void;
}

// What became of the spans ended: exported, refused by the receiver, lost in an export that
// failed, dropped from a full queue or at the stop (`droppedRoots` for the roots), or never kept
// because their trace held as many as one may (`limited`).
export interface SpanCounts {
  created: number;
  exported: number;
  rejected: number;
  lost: number;
  dropped: number;
  droppedRoots: number;
  limited: number;
}

export interface TracesOptions extends ExportOptions {
  spans: readonly SpanKindSpec[];
}

export interface TracesExport {
  // Starts a trace with its root span.
  trace(start: SpanStart): OpenSpan;
  readonly counts: Readonly<SpanCounts>;
  // Exports what is left and stops, within `ms`, as MetricsExport.shutdown does.
  shutdown(ms: number): Promise<boolean>;
}

const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_ATTEMPTS = 3;
const FIRST_BACKOFF_MS = 1_000;
// A receiver that asks for a longer wait is not retried within this export: the metrics are
// cumulative, and the next export carries what this one would have.
const MAX_RETRY_AFTER_MS = 30_000;
const RETRIED_STATUSES = new Set([429, 502, 503, 504]);
// The share of a shutdown's time kept for an export it aborts to end, so that its outcome is told
// before the daemon writes its last records, and the shutdown still ends within its time.
const ABORTED_EXPORT_MS = 250;
const ERROR_CODE = /^[A-Za-z_]{1,64}$/;

// The traces are held in memory only, within these bounds, and the spans past them are dropped
// and counted. A share of the queue is kept for the roots, which end last in their trace and
// describe it: a trace whose root was dropped is a set of spans without their session.
const MAX_QUEUED_SPANS = 2_048;
const ROOT_SPANS_KEPT = 256;
const MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const ROOT_BYTES_KEPT = 512 * 1024;
const MAX_BATCH_SPANS = 256;
const TRACES_INTERVAL_MS = 5_000;
// The root included: it is the first span of its trace.
const MAX_TRACE_SPANS = 512;
const MAX_LINKS = 32;
const MAX_SPAN_ATTRIBUTES = 32;
const MAX_ATTRIBUTE_CHARS = 255;
// What a span holds besides its name and its attributes, for the estimate of the queue's size.
const SPAN_BYTES = 256;
const LINK_BYTES = 64;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
const LIMITED_SPANS = 'nullrivet.spans.limited';

type Attempt =
  | { kind: 'accepted'; rejected: number; warning: boolean }
  | { kind: 'retry'; error: string; retryAfterMs?: number }
  | { kind: 'refused'; error: string }
  | { kind: 'invalid'; error: string };

type RejectedKey = 'rejectedDataPoints' | 'rejectedSpans';

interface PartialSuccess {
  partialSuccess?: Partial<Record<RejectedKey, unknown>> & { errorMessage?: unknown };
}

const readBounded = async (response: Response): Promise<Uint8Array | null> => {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
};

// Delta-seconds only: a date would depend on the receiver's clock.
const retryAfterMs = (value: string | null): number | undefined => {
  if (value === null || !/^\d{1,9}$/.test(value.trim())) return undefined;
  return Number(value.trim()) * 1000;
};

const requestError = (error: unknown): string => {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') return 'no answer in time';
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : 'the request failed';
};

// Whether `promise` settles within `ms`.
const settledWithin = async (promise: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const settled = await Promise.race([promise.then(() => true), late]);
  clearTimeout(timer);
  return settled;
};

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

// The media type of a Content-Type header, without its parameters.
const mediaType = (value: string | null): string =>
  (value ?? '').split(';')[0]?.trim().toLowerCase() ?? '';

// What an OTLP response's partial success says, or null for what is not an OTLP response. JSON
// writes the count, an int64, as a string.
const partialOf = (
  answer: unknown,
  key: RejectedKey,
): { rejected: number; warning: boolean } | null => {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) return null;
  const partial = (answer as PartialSuccess).partialSuccess;
  if (partial === undefined || partial === null) return { rejected: 0, warning: false };
  if (typeof partial !== 'object' || Array.isArray(partial)) return null;
  const { [key]: count = 0, errorMessage = '' } = partial;
  const rejected = typeof count === 'string' && /^\d{1,15}$/.test(count) ? Number(count) : count;
  if (typeof rejected !== 'number' || !Number.isSafeInteger(rejected) || rejected < 0) return null;
  if (typeof errorMessage !== 'string') return null;
  return { rejected, warning: errorMessage !== '' };
};

const declared = (spec: InstrumentSpec, attributes: Observation['attributes']): boolean =>
  attributes === undefined || Object.keys(attributes).every((key) => spec.attributes.includes(key));

const safely = (call: () => void): void => {
  try {
    call();
  } catch {
    // The daemon's callbacks write records; one that throws must not reach the SDK's loops.
  }
};

// The SDK's error handler is global, and an error it reports names no signal: it is counted once,
// as a fault of the earliest export that still runs.
const internalHandlers: (() => void)[] = [];
const onInternalError = (handler: () => void): (() => void) => {
  internalHandlers.push(handler);
  // By default the SDK hands its errors to a logger that is never set.
  setGlobalErrorHandler(() => internalHandlers[0]?.());
  return () => {
    const index = internalHandlers.indexOf(handler);
    if (index !== -1) internalHandlers.splice(index, 1);
  };
};

interface Transport extends ExportOptions {
  stopped: AbortSignal;
  // Reads a protobuf answer of the signal.
  decode: (body: Uint8Array) => unknown;
  rejectedKey: RejectedKey;
  // Whether an empty answer without a Content-Type is an export.
  untypedEmpty: boolean;
}

// Sends an export and tells what came of it, as an OTLP/HTTP client does. Never rejects.
const sender = (transport: Transport): ((body: Uint8Array) => Promise<ExportOutcome>) => {
  const doFetch = transport.fetch ?? fetch;
  const contentType =
    transport.protocol === 'http/json' ? 'application/json' : 'application/x-protobuf';

  // A 200 is an export only with an OTLP response in the request's format: a proxy or a portal
  // that answers 200 with a page of its own took nothing. An empty body is the empty message in
  // protobuf; in JSON it is `{}`.
  const answerOf = async (response: Response): Promise<Attempt> => {
    let body: Uint8Array | null;
    try {
      body = await readBounded(response);
    } catch (error) {
      return { kind: 'retry', error: requestError(error) };
    }
    if (body === null) {
      return { kind: 'invalid', error: `an answer longer than ${MAX_ANSWER_BYTES / 1024} KiB` };
    }
    const type = mediaType(response.headers.get('content-type'));
    if (body.byteLength === 0 && type === '' && transport.untypedEmpty) {
      return { kind: 'accepted', rejected: 0, warning: false };
    }
    if (type !== contentType) {
      return { kind: 'invalid', error: `an answer that is not ${contentType}` };
    }
    if (body.byteLength === 0) {
      return transport.protocol === 'http/protobuf'
        ? { kind: 'accepted', rejected: 0, warning: false }
        : { kind: 'invalid', error: 'an empty answer, where an OTLP receiver answers in JSON' };
    }
    let answer: unknown;
    try {
      // The SDK's JSON parser takes what it cannot parse for an empty response.
      answer =
        transport.protocol === 'http/json'
          ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
          : transport.decode(body);
    } catch {
      answer = undefined;
    }
    const partial = partialOf(answer, transport.rejectedKey);
    if (partial === null)
      return { kind: 'invalid', error: 'an answer that is not an OTLP response' };
    return { kind: 'accepted', ...partial };
  };

  const post = async (body: Uint8Array, remainingMs: number): Promise<Attempt> => {
    let response: Response;
    try {
      response = await doFetch(transport.url, {
        method: 'POST',
        headers: { ...transport.headers, 'content-type': contentType },
        body,
        redirect: 'manual',
        signal: AbortSignal.any([AbortSignal.timeout(Math.max(1, remainingMs)), transport.stopped]),
      });
    } catch (error) {
      return { kind: 'retry', error: requestError(error) };
    }
    const { status } = response;
    if (status === 200) return answerOf(response);
    await response.body?.cancel().catch(() => undefined);
    // A receiver of OTLP answers 200; another success, as a proxy's 204, says nothing of the
    // export.
    if (status >= 200 && status < 300) {
      return { kind: 'invalid', error: `HTTP ${status}, where an OTLP receiver answers 200` };
    }
    if (status >= 300 && status < 400) {
      return { kind: 'refused', error: `HTTP ${status}, a redirect, which is not followed` };
    }
    if (RETRIED_STATUSES.has(status)) {
      const after = retryAfterMs(response.headers.get('retry-after'));
      return {
        kind: 'retry',
        error: `HTTP ${status}`,
        ...(after === undefined ? {} : { retryAfterMs: after }),
      };
    }
    return { kind: 'refused', error: `HTTP ${status}` };
  };

  // Tries an export up to MAX_ATTEMPTS times within its time, waiting between attempts as the
  // receiver asks, or twice as long each time, with a jitter.
  return async (body) => {
    const started = performance.now();
    const deadline = started + transport.timeoutMs;
    let backoff = FIRST_BACKOFF_MS;
    let attempt: Attempt = { kind: 'refused', error: 'not sent' };
    for (let tries = 1; tries <= MAX_ATTEMPTS && !transport.stopped.aborted; tries++) {
      attempt = await post(body, deadline - performance.now());
      if (attempt.kind !== 'retry' || tries === MAX_ATTEMPTS) break;
      const wait = attempt.retryAfterMs ?? backoff * (0.8 + Math.random() * 0.4);
      if (wait > MAX_RETRY_AFTER_MS || performance.now() + wait >= deadline) break;
      await sleep(wait, transport.stopped);
      backoff *= 2;
    }
    const durationMs = performance.now() - started;
    if (attempt.kind === 'accepted') {
      return {
        outcome: 'exported',
        durationMs,
        rejected: attempt.rejected,
        warning: attempt.warning,
      };
    }
    return {
      outcome: attempt.kind === 'invalid' ? 'invalid' : 'failed',
      durationMs,
      rejected: 0,
      warning: false,
      error: attempt.error,
    };
  };
};

export const startMetrics = (options: MetricsOptions): MetricsExport => {
  const stopped = new AbortController();
  const serializer =
    options.protocol === 'http/json' ? JsonMetricsSerializer : ProtobufMetricsSerializer;
  const fault = (kind: TelemetryFault): void => safely(() => options.faulted(kind));
  const send = sender({
    ...options,
    stopped: stopped.signal,
    decode: (body) => ProtobufMetricsSerializer.deserializeResponse(body),
    rejectedKey: 'rejectedDataPoints',
    // The native OTLP receiver of Prometheus answers a success with an empty body and no type,
    // against the protocol. It is taken as an export, so that the metrics reach Prometheus without
    // a Collector in front of it; an intermediary that answers 200 with nothing and no type is
    // taken for it.
    untypedEmpty: true,
  });

  const exporter: PushMetricExporter = {
    export(metrics, done) {
      let body: Uint8Array | undefined;
      try {
        body = serializer.serializeRequest(metrics);
      } catch {
        fault('serialization');
        done({ code: ExportResultCode.SUCCESS });
        return;
      }
      if (body === undefined) {
        done({ code: ExportResultCode.SUCCESS });
        return;
      }
      void send(body).then((outcome) => {
        safely(() => options.exported(outcome));
        // The outcome is told through `exported`. Told FAILED, the reader would pass it to the
        // global error handler, which counts the SDK's own errors.
        done({ code: ExportResultCode.SUCCESS });
      });
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
    selectAggregationTemporality: () => AggregationTemporality.CUMULATIVE,
  };

  const removeHandler = onInternalError(() => fault('internal'));

  type Synchronous =
    | { add(value: number, attributes?: Attributes): void }
    | { record(value: number, attributes?: Attributes): void };
  const provider = new MeterProvider({
    resource: resourceFromAttributes({ ...options.resource }),
    readers: [
      new PeriodicExportingMetricReader({
        exporter,
        exportIntervalMillis: options.intervalMs,
        // The export bounds itself to timeoutMs. The reader's own timeout does not cancel an export:
        // it only lets the next one start beside it, so it is set as late as the reader allows.
        exportTimeoutMillis: options.intervalMs,
      }),
    ],
  });
  // The reader's timer runs from here on: a start that fails past this point stops it, or it would
  // export for a telemetry the daemon was told had failed.
  let synchronous: Map<string, { spec: InstrumentSpec; instrument: Synchronous }>;
  try {
    const meter = provider.getMeter('nullrivet');
    synchronous = new Map();
    const observable = new Map<
      string,
      {
        spec: InstrumentSpec;
        instrument: Parameters<typeof meter.addBatchObservableCallback>[1][number];
      }
    >();
    for (const spec of options.instruments) {
      const settings = {
        description: spec.description,
        unit: spec.unit,
        valueType: spec.integer ? ValueType.INT : ValueType.DOUBLE,
        ...(spec.buckets === undefined
          ? {}
          : { advice: { explicitBucketBoundaries: [...spec.buckets] } }),
      };
      if (spec.kind === 'counter') {
        synchronous.set(spec.name, { spec, instrument: meter.createCounter(spec.name, settings) });
      } else if (spec.kind === 'histogram') {
        synchronous.set(spec.name, {
          spec,
          instrument: meter.createHistogram(spec.name, settings),
        });
      } else if (spec.kind === 'observableCounter') {
        observable.set(spec.name, {
          spec,
          instrument: meter.createObservableCounter(spec.name, settings),
        });
      } else {
        observable.set(spec.name, {
          spec,
          instrument: meter.createObservableGauge(spec.name, settings),
        });
      }
    }

    meter.addBatchObservableCallback(
      (result) => {
        let observations: readonly Observation[];
        try {
          observations = options.observe();
        } catch {
          fault('collection');
          return;
        }
        for (const observation of observations) {
          const target = observable.get(observation.name);
          if (target === undefined || !declared(target.spec, observation.attributes)) {
            fault('attributes');
            continue;
          }
          result.observe(target.instrument, observation.value, observation.attributes);
        }
      },
      [...observable.values()].map((entry) => entry.instrument),
    );
  } catch (error) {
    stopped.abort();
    removeHandler();
    void provider.shutdown().catch(() => undefined);
    throw error;
  }

  return {
    record(name, value, attributes) {
      const target = synchronous.get(name);
      if (target === undefined || !declared(target.spec, attributes)) {
        fault('attributes');
        return;
      }
      try {
        if ('add' in target.instrument) target.instrument.add(value, attributes);
        else target.instrument.record(value, attributes);
      } catch {
        fault('internal');
      }
    },
    async shutdown(ms) {
      const ended = provider.shutdown().then(
        () => undefined,
        () => fault('internal'),
      );
      const inTime = await settledWithin(ended, Math.max(0, ms - ABORTED_EXPORT_MS));
      stopped.abort();
      // An export under way ends as soon as its request is aborted.
      if (!inTime) await settledWithin(ended, ABORTED_EXPORT_MS);
      removeHandler();
      return inTime;
    },
  };
};

// Trace and span ids from the system's random source: the SDK's default takes them from
// Math.random.
const randomHex = (bytes: number): string => {
  const buffer = new Uint8Array(bytes);
  do crypto.getRandomValues(buffer);
  while (buffer.every((byte) => byte === 0));
  return Buffer.from(buffer).toString('hex');
};

const ID_GENERATOR: IdGenerator = {
  generateTraceId: () => randomHex(16),
  generateSpanId: () => randomHex(8),
};

const NO_SPAN: OpenSpan = {
  child: () => NO_SPAN,
  end: () => undefined,
};

const sizeOf = (span: ReadableSpan): number => {
  let bytes = SPAN_BYTES + span.name.length + span.links.length * LINK_BYTES;
  for (const [key, value] of Object.entries(span.attributes)) {
    bytes += key.length + String(value).length;
  }
  return bytes;
};

interface Queued {
  span: ReadableSpan;
  root: boolean;
  bytes: number;
}

// The spans of a trace, counted against MAX_TRACE_SPANS.
interface TraceState {
  spans: number;
  limited: number;
}

export const startTraces = (options: TracesOptions): TracesExport => {
  const stopped = new AbortController();
  const serializer =
    options.protocol === 'http/json' ? JsonTraceSerializer : ProtobufTraceSerializer;
  const fault = (kind: TelemetryFault): void => safely(() => options.faulted(kind));
  const send = sender({
    ...options,
    stopped: stopped.signal,
    decode: (body) => ProtobufTraceSerializer.deserializeResponse(body),
    rejectedKey: 'rejectedSpans',
    untypedEmpty: false,
  });
  const counts: SpanCounts = {
    created: 0,
    exported: 0,
    rejected: 0,
    lost: 0,
    dropped: 0,
    droppedRoots: 0,
    limited: 0,
  };
  const kinds = new Map(options.spans.map((spec) => [spec.kind, new Set(spec.attributes)]));
  const clients = new Set(options.spans.flatMap((spec) => (spec.client ? [spec.kind] : [])));

  const queue: Queued[] = [];
  let queuedBytes = 0;
  let children = 0;
  let childBytes = 0;
  let closed = false;
  // Whether the last export was taken: a full batch is sent at once only then, so that a receiver
  // that fails is not sent one export after another.
  let taking = true;
  let exporting: Promise<void> | null = null;

  const dequeued = (entry: Queued): void => {
    queuedBytes -= entry.bytes;
    if (!entry.root) {
      children -= 1;
      childBytes -= entry.bytes;
    }
  };

  const fits = (bytes: number): boolean =>
    queue.length < MAX_QUEUED_SPANS && queuedBytes + bytes <= MAX_QUEUED_BYTES;

  // A root takes the place of the oldest child when the queue is full; a child may not take the
  // share kept for the roots.
  const admit = (span: ReadableSpan): void => {
    counts.created += 1;
    const root = span.parentSpanContext === undefined;
    if (closed) {
      if (root) counts.droppedRoots += 1;
      else counts.dropped += 1;
      return;
    }
    const bytes = sizeOf(span);
    if (root) {
      while (!fits(bytes)) {
        const index = queue.findIndex((entry) => !entry.root);
        if (index === -1) break;
        const [evicted] = queue.splice(index, 1);
        if (evicted !== undefined) dequeued(evicted);
        counts.dropped += 1;
      }
      if (!fits(bytes)) {
        counts.droppedRoots += 1;
        return;
      }
    } else if (
      !fits(bytes) ||
      children >= MAX_QUEUED_SPANS - ROOT_SPANS_KEPT ||
      childBytes + bytes > MAX_QUEUED_BYTES - ROOT_BYTES_KEPT
    ) {
      counts.dropped += 1;
      return;
    }
    queue.push({ span, root, bytes });
    queuedBytes += bytes;
    if (!root) {
      children += 1;
      childBytes += bytes;
    }
    if (queue.length >= MAX_BATCH_SPANS && taking) void flush();
  };

  const exportBatch = async (): Promise<void> => {
    const batch = queue.splice(0, MAX_BATCH_SPANS);
    for (const entry of batch) dequeued(entry);
    let body: Uint8Array | undefined;
    try {
      body = serializer.serializeRequest(batch.map((entry) => entry.span));
    } catch {
      body = undefined;
    }
    if (body === undefined) {
      counts.lost += batch.length;
      fault('serialization');
      return;
    }
    const outcome = await send(body);
    if (outcome.outcome === 'exported') {
      const rejected = Math.min(outcome.rejected, batch.length);
      counts.rejected += rejected;
      counts.exported += batch.length - rejected;
    } else {
      counts.lost += batch.length;
    }
    taking = outcome.outcome === 'exported';
    safely(() => options.exported(outcome));
  };

  // One export at a time; resolves when the one under way, or the one started, has ended. A full
  // batch that waited for it follows at once while the receiver takes the exports: the spans that
  // end during an export would otherwise wait for the next span or the interval, and fill the queue
  // past its bounds under bursts. At the stop the drain of the shutdown sends what is left.
  const flush = (): Promise<void> => {
    if (exporting === null && queue.length > 0 && !stopped.signal.aborted) {
      exporting = exportBatch().finally(() => {
        exporting = null;
        if (taking && !closed && queue.length >= MAX_BATCH_SPANS) void flush();
      });
    }
    return exporting ?? Promise.resolve();
  };

  const processor: SpanProcessor = {
    onStart: () => undefined,
    onEnd: (span) => {
      try {
        admit(span);
      } catch {
        fault('internal');
      }
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };

  const removeHandler = onInternalError(() => fault('internal'));
  // Nothing is registered globally: no other code of the process can make a span of this tracer.
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ ...options.resource }),
    idGenerator: ID_GENERATOR,
    // The daemon chooses the traces it keeps, a session at a time, before it starts one.
    sampler: new AlwaysOnSampler(),
    spanLimits: {
      attributeCountLimit: MAX_SPAN_ATTRIBUTES,
      attributeValueLengthLimit: MAX_ATTRIBUTE_CHARS,
      linkCountLimit: MAX_LINKS,
      eventCountLimit: 0,
    },
    spanProcessors: [processor],
  });
  const tracer = provider.getTracer('nullrivet');
  const timer = setInterval(() => void flush(), TRACES_INTERVAL_MS);
  timer.unref();

  // Keeps the attributes the span's kind declares; the others are dropped and counted.
  const declaredOf = (kind: string, given: SpanAttributes | undefined): Attributes => {
    const keys = kinds.get(kind);
    const kept: Attributes = {};
    for (const [key, value] of Object.entries(given ?? {})) {
      if (keys?.has(key) === true) kept[key] = value;
      else fault('attributes');
    }
    return kept;
  };

  const linksOf = (refs: readonly SpanRef[] | undefined) =>
    (refs ?? []).slice(0, MAX_LINKS).flatMap((ref) => {
      if (!TRACE_ID.test(ref.traceId) || !SPAN_ID.test(ref.spanId)) {
        fault('attributes');
        return [];
      }
      return [{ context: { ...ref, traceFlags: TraceFlags.SAMPLED } }];
    });

  const begin = (start: SpanStart, parent: Span | null, state: TraceState): OpenSpan => {
    if (closed) return NO_SPAN;
    if (!kinds.has(start.kind)) {
      fault('attributes');
      return NO_SPAN;
    }
    let span: Span;
    try {
      span = tracer.startSpan(
        start.name,
        {
          kind: clients.has(start.kind) ? SpanKind.CLIENT : SpanKind.INTERNAL,
          startTime: start.startMs,
          attributes: declaredOf(start.kind, start.attributes),
          links: linksOf(start.links),
          root: parent === null,
        },
        parent === null ? ROOT_CONTEXT : trace.setSpan(ROOT_CONTEXT, parent),
      ) as Span;
    } catch {
      fault('internal');
      return NO_SPAN;
    }
    state.spans += 1;
    const { traceId, spanId } = span.spanContext();
    let ended = false;
    return {
      ref: { traceId, spanId },
      child(next) {
        if (state.spans >= MAX_TRACE_SPANS) {
          state.limited += 1;
          counts.limited += 1;
          return NO_SPAN;
        }
        return begin(next, span, state);
      },
      end(end) {
        if (ended) return;
        ended = true;
        try {
          const attributes = declaredOf(start.kind, end.attributes);
          if (parent === null && state.limited > 0) attributes[LIMITED_SPANS] = state.limited;
          span.setAttributes(attributes);
          if (end.status !== undefined) {
            span.setStatus({
              code: end.status === 'error' ? SpanStatusCode.ERROR : SpanStatusCode.OK,
              ...(end.description === undefined
                ? {}
                : { message: end.description.slice(0, MAX_ATTRIBUTE_CHARS) }),
            });
          }
          span.end(Math.max(end.endMs, start.startMs));
        } catch {
          fault('internal');
        }
      },
    };
  };

  return {
    trace: (start) => begin(start, null, { spans: 0, limited: 0 }),
    counts,
    async shutdown(ms) {
      closed = true;
      clearInterval(timer);
      const drained = (async () => {
        while (queue.length > 0 && !stopped.signal.aborted) await flush();
        await exporting;
      })();
      const inTime = await settledWithin(drained, Math.max(0, ms - ABORTED_EXPORT_MS));
      stopped.abort();
      if (!inTime) await settledWithin(drained, ABORTED_EXPORT_MS);
      for (const entry of queue.splice(0)) {
        dequeued(entry);
        if (entry.root) counts.droppedRoots += 1;
        else counts.dropped += 1;
      }
      removeHandler();
      void provider.shutdown().catch(() => undefined);
      return inTime;
    },
  };
};
