// The export of the daemon's metrics over OTLP/HTTP, on the OpenTelemetry SDK.
//
// This module is an entry point of its own in the executable, loaded only when the configuration
// enables telemetry: in the main bundle, the SDK would lengthen every start of the CLI. It imports
// the SDK and types alone, and is given what it needs of the daemon, so that no module of the
// daemon is bundled into it a second time.
//
// The SDK's OTLP exporter classes read OTEL_EXPORTER_OTLP_* variables and add the headers found
// there to every request, whatever the code gives them; none of them is used. The SDK keeps the
// instruments and serializes; the request is made here with fetch, told to follow no redirect, and
// its answer is read within a bound.

import { type Attributes, ValueType } from '@opentelemetry/api';
import { ExportResultCode, setGlobalErrorHandler } from '@opentelemetry/core';
import { JsonMetricsSerializer, ProtobufMetricsSerializer } from '@opentelemetry/otlp-transformer';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AggregationTemporality,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from '@opentelemetry/sdk-metrics';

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
// an observation carried an attribute its instrument does not declare, the metrics could not be
// serialized, or the SDK reported an error of its own.
export type TelemetryFault = 'collection' | 'attributes' | 'serialization' | 'internal';

export interface ExportOutcome {
  // `exported`: the receiver took the metrics, whole or in part. `failed`: no answer came, or one
  // that refused them. `invalid`: the answer is not an OTLP response, as a proxy's login page.
  outcome: 'exported' | 'failed' | 'invalid';
  durationMs: number;
  // Data points the receiver refused, in an answer that took the others.
  rejected: number;
  // The receiver's answer held a message. Its text is not kept: it comes from outside the host,
  // and can quote what the request carried, its headers included.
  warning: boolean;
  // Why the export did not succeed, in the transport's words: never the endpoint, a header or
  // text of the answer.
  error?: string;
}

export interface MetricsOptions {
  url: string;
  protocol: 'http/protobuf' | 'http/json';
  headers: Readonly<Record<string, string>>;
  timeoutMs: number;
  intervalMs: number;
  resource: Readonly<Record<string, string>>;
  instruments: readonly InstrumentSpec[];
  // Read at each collection, for the observable instruments.
  observe: () => readonly Observation[];
  exported: (outcome: ExportOutcome) => void;
  faulted: (fault: TelemetryFault) => void;
  fetch?: typeof fetch;
}

export interface MetricsExport {
  record(name: string, value: number, attributes?: Readonly<Record<string, string>>): void;
  // Exports what is left and stops, within `ms`: an export still under way then is ended. Resolves
  // whether it ended in time.
  shutdown(ms: number): Promise<boolean>;
}

const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_ATTEMPTS = 3;
const FIRST_BACKOFF_MS = 1_000;
// A receiver that asks for a longer wait is not retried within this export: the metrics are
// cumulative, and the next export carries what this one would have.
const MAX_RETRY_AFTER_MS = 30_000;
const RETRIED_STATUSES = new Set([429, 502, 503, 504]);
const ABORTED_EXPORT_MS = 250;
const ERROR_CODE = /^[A-Za-z_]{1,64}$/;

type Attempt =
  | { kind: 'accepted'; rejected: number; warning: boolean }
  | { kind: 'retry'; error: string; retryAfterMs?: number }
  | { kind: 'refused'; error: string }
  | { kind: 'invalid'; error: string };

interface PartialSuccess {
  partialSuccess?: { rejectedDataPoints?: unknown; errorMessage?: unknown };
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
const partialOf = (answer: unknown): { rejected: number; warning: boolean } | null => {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) return null;
  const partial = (answer as PartialSuccess).partialSuccess;
  if (partial === undefined || partial === null) return { rejected: 0, warning: false };
  if (typeof partial !== 'object' || Array.isArray(partial)) return null;
  const { rejectedDataPoints = 0, errorMessage = '' } = partial;
  const rejected =
    typeof rejectedDataPoints === 'string' && /^\d{1,15}$/.test(rejectedDataPoints)
      ? Number(rejectedDataPoints)
      : rejectedDataPoints;
  if (typeof rejected !== 'number' || !Number.isSafeInteger(rejected) || rejected < 0) return null;
  if (typeof errorMessage !== 'string') return null;
  return { rejected, warning: errorMessage !== '' };
};

const declared = (spec: InstrumentSpec, attributes: Observation['attributes']): boolean =>
  attributes === undefined || Object.keys(attributes).every((key) => spec.attributes.includes(key));

export const startMetrics = (options: MetricsOptions): MetricsExport => {
  const doFetch = options.fetch ?? fetch;
  const stopped = new AbortController();
  const serializer =
    options.protocol === 'http/json' ? JsonMetricsSerializer : ProtobufMetricsSerializer;
  const contentType =
    options.protocol === 'http/json' ? 'application/json' : 'application/x-protobuf';
  const safely = (call: () => void): void => {
    try {
      call();
    } catch {
      // The daemon's callbacks write records; one that throws must not reach the SDK's loop.
    }
  };
  const fault = (kind: TelemetryFault): void => safely(() => options.faulted(kind));

  // A 200 is an export only with an OTLP response in the request's format: a proxy or a portal
  // that answers 200 with a page of its own took nothing. An empty body is the empty message in
  // protobuf; in JSON it is `{}`. An empty body without a Content-Type is taken as an export in
  // either format, because the native OTLP receiver of Prometheus answers so, against the
  // protocol: a receiver of the daemon's metrics that needs no Collector in front of it. An
  // intermediary that answers 200 with nothing and no type is taken for it.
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
    if (body.byteLength === 0 && type === '')
      return { kind: 'accepted', rejected: 0, warning: false };
    if (type !== contentType) {
      return { kind: 'invalid', error: `an answer that is not ${contentType}` };
    }
    if (body.byteLength === 0) {
      return options.protocol === 'http/protobuf'
        ? { kind: 'accepted', rejected: 0, warning: false }
        : { kind: 'invalid', error: 'an empty answer, where an OTLP receiver answers in JSON' };
    }
    let answer: unknown;
    try {
      // The SDK's JSON parser takes what it cannot parse for an empty response.
      answer =
        options.protocol === 'http/json'
          ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
          : ProtobufMetricsSerializer.deserializeResponse(body);
    } catch {
      answer = undefined;
    }
    const partial = partialOf(answer);
    if (partial === null)
      return { kind: 'invalid', error: 'an answer that is not an OTLP response' };
    return { kind: 'accepted', ...partial };
  };

  const post = async (body: Uint8Array, remainingMs: number): Promise<Attempt> => {
    let response: Response;
    try {
      response = await doFetch(options.url, {
        method: 'POST',
        headers: { ...options.headers, 'content-type': contentType },
        body,
        redirect: 'manual',
        signal: AbortSignal.any([AbortSignal.timeout(Math.max(1, remainingMs)), stopped.signal]),
      });
    } catch (error) {
      return { kind: 'retry', error: requestError(error) };
    }
    const { status } = response;
    if (status === 200) return answerOf(response);
    await response.body?.cancel().catch(() => undefined);
    // A receiver of OTLP answers 200; another success, as a proxy's 204, says nothing of the
    // metrics.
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
  // receiver asks, or twice as long each time, with a jitter. Never rejects.
  const send = async (body: Uint8Array): Promise<ExportOutcome> => {
    const started = performance.now();
    const deadline = started + options.timeoutMs;
    let backoff = FIRST_BACKOFF_MS;
    let attempt: Attempt = { kind: 'refused', error: 'not sent' };
    for (let tries = 1; tries <= MAX_ATTEMPTS && !stopped.signal.aborted; tries++) {
      attempt = await post(body, deadline - performance.now());
      if (attempt.kind !== 'retry' || tries === MAX_ATTEMPTS) break;
      const wait = attempt.retryAfterMs ?? backoff * (0.8 + Math.random() * 0.4);
      if (wait > MAX_RETRY_AFTER_MS || performance.now() + wait >= deadline) break;
      await sleep(wait, stopped.signal);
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

  // The SDK reports its own errors here; by default it hands them to a logger that is never set.
  setGlobalErrorHandler(() => fault('internal'));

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
      const inTime = await settledWithin(ended, ms);
      stopped.abort();
      // An export under way ends as soon as its request is aborted. It is waited for, briefly, so
      // that its outcome is told before the daemon writes its last records.
      if (!inTime) await settledWithin(ended, ABORTED_EXPORT_MS);
      return inTime;
    },
  };
};
