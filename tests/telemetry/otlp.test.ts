import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { globalErrorHandler } from '@opentelemetry/core';
import { JsonMetricsSerializer } from '@opentelemetry/otlp-transformer';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import {
  type ExportOutcome,
  type InstrumentSpec,
  type MetricsOptions,
  type OpenSpan,
  type SpanKindSpec,
  startMetrics,
  startTraces,
  type TelemetryFault,
  type TracesOptions,
} from '../../src/telemetry/otlp.ts';

interface Received {
  path: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

type Answer = (request: Request) => Response | Promise<Response>;

// A full success, as an OTLP receiver answers it: the empty message, in the request's format.
const otlpAnswer: Answer = (request) =>
  request.headers.get('content-type') === 'application/x-protobuf'
    ? new Response(new Uint8Array(), { headers: { 'content-type': 'application/x-protobuf' } })
    : Response.json({});

// A stand-in OTLP receiver: it keeps each request, and answers as the test sets.
const receiver = (answer: Answer = otlpAnswer) => {
  const received: Received[] = [];
  let current = answer;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      received.push({
        path: new URL(request.url).pathname,
        headers: Object.fromEntries(request.headers),
        body: new Uint8Array(await request.arrayBuffer()),
      });
      return current(request);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1/metrics`,
    received,
    answer: (next: Answer) => {
      current = next;
    },
    stop: () => server.stop(true),
  };
};

// A server that takes connections and never answers.
const blackhole = () => {
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data: () => undefined },
  });
  return { url: `http://127.0.0.1:${server.port}/v1/metrics`, stop: () => server.stop(true) };
};

const stops: (() => void)[] = [];
afterAll(() => {
  for (const stop of stops) stop();
});
const restores: (() => void)[] = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

const RECEIVER = receiver();
stops.push(RECEIVER.stop);
afterEach(() => {
  RECEIVER.received.length = 0;
  RECEIVER.answer(otlpAnswer);
});

const INSTRUMENTS: InstrumentSpec[] = [
  {
    name: 'test.events',
    kind: 'observableCounter',
    unit: '{event}',
    description: 'Events.',
    integer: true,
    attributes: ['reason'],
  },
  {
    name: 'test.depth',
    kind: 'observableGauge',
    unit: '{batch}',
    description: 'Batches waiting.',
    integer: true,
    attributes: [],
  },
  {
    name: 'test.duration',
    kind: 'histogram',
    unit: 's',
    description: 'Durations.',
    integer: false,
    attributes: ['rule'],
    buckets: [1, 5, 10],
  },
  {
    name: 'test.tokens',
    kind: 'counter',
    unit: '{token}',
    description: 'Tokens.',
    integer: true,
    attributes: ['rule'],
  },
];

// Starts an export to `url` whose only export is the last one, at shutdown, unless the test sets
// a shorter interval.
const start = (url: string, extra: Partial<MetricsOptions> = {}) => {
  const outcomes: ExportOutcome[] = [];
  const faults: TelemetryFault[] = [];
  const metrics = startMetrics({
    url,
    protocol: 'http/json',
    headers: { Authorization: 'Bearer otlp-token' },
    timeoutMs: 5_000,
    intervalMs: 3_600_000,
    resource: { 'service.name': 'nullrivet', 'service.instance.id': 'instance-1' },
    instruments: INSTRUMENTS,
    observe: () => [
      { name: 'test.events', value: 7, attributes: { reason: 'queue' } },
      { name: 'test.depth', value: 2 },
    ],
    exported: (outcome) => outcomes.push(outcome),
    faulted: (fault) => faults.push(fault),
    ...extra,
  });
  return { metrics, outcomes, faults };
};

interface JsonMetric {
  name: string;
  unit?: string;
  sum?: {
    dataPoints: { asInt?: string | number; attributes?: unknown[] }[];
    aggregationTemporality: number;
    isMonotonic: boolean;
  };
  gauge?: { dataPoints: { asInt?: string | number }[] };
  histogram?: {
    dataPoints: { count: string | number; explicitBounds: number[]; attributes?: unknown[] }[];
    aggregationTemporality: number;
  };
}

interface JsonRequest {
  resourceMetrics: {
    resource: { attributes: { key: string; value: { stringValue?: string } }[] };
    scopeMetrics: { metrics: JsonMetric[] }[];
  }[];
}

const decoded = (request: Received | undefined): JsonRequest =>
  JSON.parse(new TextDecoder().decode(request?.body)) as JsonRequest;

const metricsOf = (request: Received | undefined): Map<string, JsonMetric> =>
  new Map(
    decoded(request)
      .resourceMetrics.flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics)
      .map((metric) => [metric.name, metric]),
  );

// An ExportMetricsServiceResponse in protobuf, with a partial success.
const protobufPartial = (rejected: number, message: string): Uint8Array => {
  const text = new TextEncoder().encode(message);
  const partial = [0x08, rejected, 0x12, text.length, ...text];
  return new Uint8Array([0x0a, partial.length, ...partial]);
};

describe('startMetrics', () => {
  test('exports in JSON what was observed and recorded, with the resource given and nothing else', async () => {
    const { metrics, outcomes, faults } = start(RECEIVER.url);
    metrics.record('test.duration', 3.5, { rule: 'ssh' });
    metrics.record('test.tokens', 120, { rule: 'ssh' });
    expect(await metrics.shutdown(5_000)).toBe(true);
    expect(faults).toEqual([]);
    expect(outcomes).toMatchObject([{ outcome: 'exported', rejected: 0, warning: false }]);
    const [request] = RECEIVER.received;
    expect(RECEIVER.received).toHaveLength(1);
    expect(request?.path).toBe('/v1/metrics');
    expect(request?.headers['content-type']).toBe('application/json');
    expect(request?.headers.authorization).toBe('Bearer otlp-token');
    expect(request?.headers['content-encoding']).toBeUndefined();
    expect(decoded(request).resourceMetrics[0]?.resource.attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'nullrivet' } },
      { key: 'service.instance.id', value: { stringValue: 'instance-1' } },
    ]);
    const exported = metricsOf(request);
    const events = exported.get('test.events');
    // Counts go as integers, cumulative from the start.
    expect(Number(events?.sum?.dataPoints[0]?.asInt)).toBe(7);
    expect(events?.sum).toMatchObject({ aggregationTemporality: 2, isMonotonic: true });
    expect(Number(exported.get('test.depth')?.gauge?.dataPoints[0]?.asInt)).toBe(2);
    expect(Number(exported.get('test.tokens')?.sum?.dataPoints[0]?.asInt)).toBe(120);
    const duration = exported.get('test.duration');
    expect(duration?.unit).toBe('s');
    expect(duration?.histogram?.dataPoints[0]?.explicitBounds).toEqual([1, 5, 10]);
    expect(Number(duration?.histogram?.dataPoints[0]?.count)).toBe(1);
  });

  test('exports in protobuf, and reads a partial success from a protobuf answer', async () => {
    RECEIVER.answer(
      () =>
        new Response(protobufPartial(3, 'unknown unit'), {
          headers: { 'content-type': 'application/x-protobuf; charset=binary' },
        }),
    );
    const { metrics, outcomes } = start(RECEIVER.url, { protocol: 'http/protobuf' });
    await metrics.shutdown(5_000);
    const [request] = RECEIVER.received;
    expect(request?.headers['content-type']).toBe('application/x-protobuf');
    expect(Buffer.from(request?.body ?? []).includes('test.events')).toBe(true);
    expect(outcomes).toMatchObject([{ outcome: 'exported', rejected: 3, warning: true }]);
  });

  test("keeps no text of the receiver's answer, which can quote the headers it was sent", async () => {
    // A credential too short for the daemon's redaction, and one longer than any cut of a text.
    const short = 'k3y9z1';
    const long = `t${'0123456789'.repeat(60)}`;
    for (const protocol of ['http/json', 'http/protobuf'] as const) {
      RECEIVER.answer(() =>
        protocol === 'http/json'
          ? Response.json({
              partialSuccess: {
                rejectedDataPoints: '2',
                errorMessage: `header Authorization: Bearer ${short} ${long}`,
              },
            })
          : new Response(protobufPartial(2, `Bearer ${short}`), {
              headers: { 'content-type': 'application/x-protobuf' },
            }),
      );
      const { metrics, outcomes } = start(RECEIVER.url, { protocol });
      await metrics.shutdown(5_000);
      expect(outcomes).toMatchObject([{ outcome: 'exported', rejected: 2, warning: true }]);
      expect(JSON.stringify(outcomes)).not.toContain(short);
      expect(JSON.stringify(outcomes)).not.toContain(long.slice(0, 20));
    }
  });

  describe('answers', () => {
    const page = (type: string) =>
      new Response('<html>login</html>', { headers: { 'content-type': type } });
    const typed = (body: string) =>
      new Response(body, { headers: { 'content-type': 'application/json' } });
    const cases: [string, Answer, Partial<ExportOutcome>, number, MetricsOptions['protocol']?][] = [
      ['a full success in JSON', otlpAnswer, { outcome: 'exported', rejected: 0 }, 1],
      [
        'a full success in protobuf, the empty message',
        () =>
          new Response(new Uint8Array(), { headers: { 'content-type': 'application/x-protobuf' } }),
        { outcome: 'exported', rejected: 0, warning: false },
        1,
        'http/protobuf',
      ],
      [
        // As the native OTLP receiver of Prometheus answers a success, against the protocol.
        'an empty answer without a type to protobuf',
        () => new Response(null),
        { outcome: 'exported', rejected: 0, warning: false },
        1,
        'http/protobuf',
      ],
      [
        'an empty answer without a type to JSON',
        () => new Response(null),
        { outcome: 'exported', rejected: 0, warning: false },
        1,
      ],
      [
        'an empty page that answers 200 to protobuf',
        () => new Response(null, { headers: { 'content-type': 'text/html' } }),
        { outcome: 'invalid', error: 'an answer that is not application/x-protobuf' },
        1,
        'http/protobuf',
      ],
      [
        'an empty answer in JSON to protobuf',
        () => new Response(null, { headers: { 'content-type': 'application/json' } }),
        { outcome: 'invalid', error: 'an answer that is not application/x-protobuf' },
        1,
        'http/protobuf',
      ],
      [
        'an empty answer in protobuf to JSON',
        () => new Response(null, { headers: { 'content-type': 'application/x-protobuf' } }),
        { outcome: 'invalid', error: 'an answer that is not application/json' },
        1,
      ],
      [
        // Never sent again: the receiver took the other data points.
        'a partial success',
        () =>
          Response.json({
            partialSuccess: { rejectedDataPoints: '3', errorMessage: 'bad attribute' },
          }),
        { outcome: 'exported', rejected: 3, warning: true },
        1,
      ],
      [
        'a warning without a rejection',
        () => Response.json({ partialSuccess: { errorMessage: 'deprecated field' } }),
        { outcome: 'exported', rejected: 0, warning: true },
        1,
      ],
      // A proxy, a portal or a server that is not an OTLP receiver answers 200 with a page.
      [
        'a page that answers 200 to JSON',
        () => page('text/html'),
        { outcome: 'invalid', error: 'an answer that is not application/json' },
        1,
      ],
      [
        'a page that answers 200 to protobuf',
        () => page('text/html'),
        { outcome: 'invalid', error: 'an answer that is not application/x-protobuf' },
        1,
        'http/protobuf',
      ],
      [
        'a page that calls itself protobuf',
        () => page('application/x-protobuf'),
        { outcome: 'invalid', error: 'an answer that is not an OTLP response' },
        1,
        'http/protobuf',
      ],
      [
        'JSON that does not parse',
        () => typed('not json'),
        { outcome: 'invalid', error: 'an answer that is not an OTLP response' },
        1,
      ],
      [
        'JSON that is not an object',
        () => typed('null'),
        { outcome: 'invalid', error: 'an answer that is not an OTLP response' },
        1,
      ],
      [
        'a partial success whose count is not one',
        () => Response.json({ partialSuccess: { rejectedDataPoints: 'many' } }),
        { outcome: 'invalid', error: 'an answer that is not an OTLP response' },
        1,
      ],
      [
        'an empty answer in JSON',
        () => new Response(null, { headers: { 'content-type': 'application/json' } }),
        { outcome: 'invalid', error: 'an empty answer, where an OTLP receiver answers in JSON' },
        1,
      ],
      [
        'a 204',
        () => new Response(null, { status: 204 }),
        { outcome: 'invalid', error: 'HTTP 204, where an OTLP receiver answers 200' },
        1,
      ],
      [
        'a 202 with an OTLP body',
        () => Response.json({}, { status: 202 }),
        { outcome: 'invalid', error: 'HTTP 202, where an OTLP receiver answers 200' },
        1,
      ],
      [
        'an answer too long to read',
        () => typed('x'.repeat(1024 * 1024)),
        { outcome: 'invalid', error: 'an answer longer than 64 KiB' },
        1,
      ],
      [
        'a 400',
        () => new Response('bad', { status: 400 }),
        { outcome: 'failed', error: 'HTTP 400' },
        1,
      ],
      [
        'a 500',
        () => new Response('', { status: 500 }),
        { outcome: 'failed', error: 'HTTP 500' },
        1,
      ],
      [
        'a 503 that asks to retry at once',
        () => new Response('', { status: 503, headers: { 'retry-after': '0' } }),
        { outcome: 'failed', error: 'HTTP 503' },
        3,
      ],
      [
        'a 429 that asks for longer than an export may wait',
        () => new Response('', { status: 429, headers: { 'retry-after': '3600' } }),
        { outcome: 'failed', error: 'HTTP 429' },
        1,
      ],
    ];
    for (const [what, answer, expected, requests, protocol = 'http/json'] of cases) {
      test(`tells ${what}, after ${requests} request(s)`, async () => {
        RECEIVER.answer(answer);
        const { metrics, outcomes } = start(RECEIVER.url, { protocol });
        await metrics.shutdown(10_000);
        expect(outcomes).toMatchObject([expected]);
        expect(RECEIVER.received).toHaveLength(requests);
      });
    }

    test('waits longer before each new attempt, within the time of the export', async () => {
      RECEIVER.answer(() => new Response('', { status: 503 }));
      const { metrics, outcomes } = start(RECEIVER.url, { timeoutMs: 1_500 });
      await metrics.shutdown(5_000);
      // A first wait of about a second fits; the next, of about two, does not.
      expect(RECEIVER.received).toHaveLength(2);
      expect(outcomes).toMatchObject([{ outcome: 'failed', error: 'HTTP 503' }]);
      expect(outcomes[0]?.durationMs).toBeGreaterThan(750);
      expect(outcomes[0]?.durationMs).toBeLessThan(1_600);
    });

    test('follows no redirect', async () => {
      const target = receiver();
      stops.push(target.stop);
      RECEIVER.answer(() => Response.redirect(target.url, 307));
      const { metrics, outcomes } = start(RECEIVER.url);
      await metrics.shutdown(5_000);
      expect(outcomes).toMatchObject([{ outcome: 'failed' }]);
      expect(outcomes[0]?.error).toContain('a redirect, which is not followed');
      expect(target.received).toHaveLength(0);
    });

    test('ends a request that gets no answer in time', async () => {
      const silent = blackhole();
      stops.push(silent.stop);
      const { metrics, outcomes } = start(silent.url, { timeoutMs: 1_000 });
      const started = performance.now();
      await metrics.shutdown(5_000);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(outcomes).toMatchObject([{ outcome: 'failed', error: 'no answer in time' }]);
    });

    test('tells a refused connection without its address', async () => {
      const closed = receiver();
      closed.stop();
      const { metrics, outcomes } = start(closed.url, { timeoutMs: 1_000 });
      await metrics.shutdown(5_000);
      expect(outcomes).toMatchObject([{ outcome: 'failed' }]);
      expect(outcomes[0]?.error).not.toContain('127.0.0.1');
      expect(outcomes[0]?.error).toMatch(/^[A-Za-z_ ]+$/);
    });

    test('tries again a 200 whose answer is cut before its end, as a connection reset', async () => {
      let requests = 0;
      const cut = Bun.listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
          data: (socket) => {
            requests += 1;
            socket.write(
              'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{"part',
            );
            socket.end();
          },
        },
      });
      stops.push(() => cut.stop(true));
      const { metrics, outcomes } = start(`http://127.0.0.1:${cut.port}/v1/metrics`, {
        timeoutMs: 10_000,
      });
      await metrics.shutdown(15_000);
      expect(outcomes).toMatchObject([{ outcome: 'failed', error: 'ECONNRESET' }]);
      expect(requests).toBe(3);
    }, 20_000);
  });

  describe('failures inside the telemetry', () => {
    test('counts counts it could not read, and still exports what was recorded', async () => {
      const { metrics, outcomes, faults } = start(RECEIVER.url, {
        observe: () => {
          throw new Error('the supervisor is gone');
        },
      });
      metrics.record('test.tokens', 5, { rule: 'ssh' });
      await metrics.shutdown(5_000);
      expect(faults).toEqual(['collection']);
      expect(outcomes).toMatchObject([{ outcome: 'exported' }]);
      expect(metricsOf(RECEIVER.received[0]).has('test.tokens')).toBe(true);
    });

    test('drops an observation with an attribute its instrument does not declare', async () => {
      const { metrics, faults } = start(RECEIVER.url, {
        observe: () => [
          { name: 'test.events', value: 1, attributes: { reason: 'queue', title: 'from a model' } },
          { name: 'test.unknown', value: 1 },
          { name: 'test.depth', value: 4 },
        ],
      });
      metrics.record('test.tokens', 5, { rule: 'ssh', prompt: 'from a model' });
      metrics.record('test.events', 1);
      await metrics.shutdown(5_000);
      expect(faults).toEqual(['attributes', 'attributes', 'attributes', 'attributes']);
      const exported = metricsOf(RECEIVER.received[0]);
      expect([...exported.keys()]).toEqual(['test.depth']);
      expect(new TextDecoder().decode(RECEIVER.received[0]?.body)).not.toContain('from a model');
    });

    test('sends nothing for metrics it could not serialize', async () => {
      const spy = spyOn(JsonMetricsSerializer, 'serializeRequest').mockImplementation(() => {
        throw new Error('cannot serialize');
      });
      restores.push(() => spy.mockRestore());
      const { metrics, outcomes, faults } = start(RECEIVER.url);
      expect(await metrics.shutdown(5_000)).toBe(true);
      expect(faults).toEqual(['serialization']);
      expect(outcomes).toEqual([]);
      expect(RECEIVER.received).toHaveLength(0);
    });

    test("counts the SDK's own errors", async () => {
      const { metrics, faults } = start(RECEIVER.url);
      globalErrorHandler(new Error('an error of the SDK'));
      await metrics.shutdown(5_000);
      expect(faults).toEqual(['internal']);
    });

    test('goes on when the callbacks it is given throw', async () => {
      const { metrics } = start(RECEIVER.url, {
        exported: () => {
          throw new Error('the output is gone');
        },
        faulted: () => {
          throw new Error('the output is gone');
        },
      });
      metrics.record('test.tokens', 5, { undeclared: 'x' });
      expect(await metrics.shutdown(5_000)).toBe(true);
      expect(RECEIVER.received).toHaveLength(1);
    });

    test('counts a shutdown of the SDK that fails, and still ends', async () => {
      const spy = spyOn(MeterProvider.prototype, 'shutdown').mockRejectedValue(new Error('x'));
      restores.push(() => spy.mockRestore());
      const { metrics, faults } = start(RECEIVER.url);
      expect(await metrics.shutdown(5_000)).toBe(true);
      expect(faults).toEqual(['internal']);
    });

    test('stops exporting when its start fails part of the way', async () => {
      const broken = {
        get name(): string {
          throw new Error('an instrument it cannot make');
        },
      } as unknown as InstrumentSpec;
      expect(() =>
        start(RECEIVER.url, {
          instruments: [...INSTRUMENTS, broken],
          intervalMs: 50,
          timeoutMs: 50,
        }),
      ).toThrow('an instrument it cannot make');
      await Bun.sleep(300);
      expect(RECEIVER.received).toHaveLength(0);
    });
  });

  test('ends a last export that gets no answer within the time given, and tells it first', async () => {
    const silent = blackhole();
    stops.push(silent.stop);
    const { metrics, outcomes } = start(silent.url, { timeoutMs: 10_000 });
    const started = performance.now();
    expect(await metrics.shutdown(1_000)).toBe(false);
    // The time given holds the end of the aborted export.
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(outcomes).toMatchObject([{ outcome: 'failed', error: 'no answer in time' }]);
  });
});

const SPAN_KINDS: SpanKindSpec[] = [
  { kind: 'session', attributes: ['rule', 'outcome'] },
  { kind: 'step', attributes: ['step', ...Array.from({ length: 30 }, (_, index) => `a${index}`)] },
];

const traced = (url: string, extra: Partial<TracesOptions> = {}) => {
  const outcomes: ExportOutcome[] = [];
  const faults: TelemetryFault[] = [];
  const traces = startTraces({
    url,
    protocol: 'http/json',
    headers: { Authorization: 'Bearer otlp-token' },
    timeoutMs: 5_000,
    resource: { 'service.name': 'nullrivet', 'service.instance.id': 'instance-1' },
    spans: SPAN_KINDS,
    exported: (outcome) => outcomes.push(outcome),
    faulted: (fault) => faults.push(fault),
    ...extra,
  });
  return { traces, outcomes, faults };
};

interface JsonSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string | number;
  endTimeUnixNano: string | number;
  attributes: { key: string; value: { stringValue?: string; intValue?: string | number } }[];
  links?: { traceId: string; spanId: string }[];
  status?: { code?: number; message?: string };
}

const spansOf = (requests: readonly Received[]): JsonSpan[] =>
  requests.flatMap((request) =>
    (
      JSON.parse(new TextDecoder().decode(request.body)) as {
        resourceSpans: { scopeSpans: { spans: JsonSpan[] }[] }[];
      }
    ).resourceSpans
      .flatMap((resource) => resource.scopeSpans)
      .flatMap((scope) => scope.spans),
  );

const attributeOf = (span: JsonSpan | undefined, key: string) =>
  span?.attributes.find((attribute) => attribute.key === key)?.value;

const T0 = Date.UTC(2026, 11, 16, 10, 0, 0);
const TRACES_URL = RECEIVER.url.replace('/v1/metrics', '/v1/traces');

describe('startTraces', () => {
  test('exports a trace as the daemon builds it: random ids, parents, times, attributes and status', async () => {
    // The SDK's own ids come from Math.random: with it fixed, two traces would share theirs.
    const random = spyOn(Math, 'random').mockReturnValue(0.5);
    restores.push(() => random.mockRestore());
    const { traces, outcomes, faults } = traced(TRACES_URL);
    const root = traces.trace({
      kind: 'session',
      name: 'nullrivet.session',
      startMs: T0,
      attributes: { rule: 'ssh', undeclared: 'MARKER-undeclared' },
    });
    // Ended before it started: it ends at its start, never with a negative duration.
    root.child({ kind: 'step', name: 'nullrivet.queue.wait', startMs: T0 + 10 }).end({
      endMs: T0 + 5,
    });
    root.end({
      endMs: T0 + 2_000,
      status: 'error',
      description: 'deadline',
      attributes: { outcome: 'deadline' },
    });
    const other = traces.trace({ kind: 'session', name: 'nullrivet.session', startMs: T0 });
    other.end({ endMs: T0 + 1 });
    expect(await traces.shutdown(5_000)).toBe(true);
    expect(faults).toEqual(['attributes']);
    expect(outcomes).toMatchObject([{ outcome: 'exported', rejected: 0 }]);
    expect(traces.counts).toMatchObject({ created: 3, exported: 3, lost: 0, dropped: 0 });
    const [request] = RECEIVER.received;
    expect(request?.path).toBe('/v1/traces');
    expect(request?.headers['content-type']).toBe('application/json');
    expect(request?.headers.authorization).toBe('Bearer otlp-token');
    const spans = spansOf(RECEIVER.received);
    const [first, second] = spans.filter((span) => span.name === 'nullrivet.session');
    const step = spans.find((span) => span.name === 'nullrivet.queue.wait');
    expect(first?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(first?.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(first?.traceId).not.toBe(second?.traceId);
    expect(root.ref).toEqual({ traceId: first?.traceId ?? '', spanId: first?.spanId ?? '' });
    expect(first?.parentSpanId ?? '').toBe('');
    expect(step?.traceId).toBe(first?.traceId);
    expect(step?.parentSpanId).toBe(first?.spanId);
    const nanos = (value: string | number | undefined) => BigInt(value ?? -1);
    expect(nanos(first?.startTimeUnixNano)).toBe(BigInt(T0) * 1_000_000n);
    expect(nanos(first?.endTimeUnixNano)).toBe(BigInt(T0 + 2_000) * 1_000_000n);
    expect(nanos(step?.endTimeUnixNano)).toBe(nanos(step?.startTimeUnixNano));
    expect(first?.status).toEqual({ code: 2, message: 'deadline' });
    expect(first?.attributes.map((attribute) => attribute.key)).toEqual(['rule', 'outcome']);
    expect(JSON.stringify(spans)).not.toContain('MARKER');
  });

  test('cuts long values, caps the links, and keeps a trace within its spans, the root included', async () => {
    const { traces } = traced(TRACES_URL);
    const root = traces.trace({
      kind: 'session',
      name: 'nullrivet.session',
      startMs: T0,
      attributes: { rule: 'r'.repeat(300) },
    });
    const ref = root.ref ?? { traceId: '', spanId: '' };
    for (let index = 0; index < 600; index++) {
      root
        .child({
          kind: 'step',
          name: 'step',
          startMs: T0,
          ...(index === 0 ? { links: Array.from({ length: 40 }, () => ref) } : {}),
        })
        .end({ endMs: T0 + 1 });
    }
    // A span past the limit has no ids, and what is made of it is not kept either.
    const past = root.child({ kind: 'step', name: 'step', startMs: T0 });
    expect(past.ref).toBeUndefined();
    past.child({ kind: 'step', name: 'step', startMs: T0 }).end({ endMs: T0 });
    root.end({ endMs: T0 + 2 });
    await traces.shutdown(5_000);
    expect(traces.counts).toMatchObject({ created: 512, exported: 512, limited: 90 });
    const spans = spansOf(RECEIVER.received);
    expect(spans).toHaveLength(512);
    const exportedRoot = spans.find((span) => span.name === 'nullrivet.session');
    expect(attributeOf(exportedRoot, 'rule')?.stringValue).toHaveLength(255);
    expect(Number(attributeOf(exportedRoot, 'nullrivet.spans.limited')?.intValue)).toBe(90);
    expect(spans.find((span) => (span.links ?? []).length > 0)?.links).toHaveLength(32);
  });

  test('keeps room for the roots in a full queue, dropping the children first', async () => {
    const silent = blackhole();
    stops.push(silent.stop);
    const { traces } = traced(silent.url, { timeoutMs: 30_000 });
    const roots = Array.from({ length: 8 }, () =>
      traces.trace({ kind: 'session', name: 'nullrivet.session', startMs: T0 }),
    );
    for (const root of roots) {
      for (let index = 0; index < 400; index++) {
        root.child({ kind: 'step', name: 'step', startMs: T0 }).end({ endMs: T0 });
      }
    }
    // The first 256 are in an export that does not end; the children may take the queue but for
    // the share kept for the roots.
    expect(traces.counts).toMatchObject({ created: 3_200, dropped: 3_200 - 256 - 1_792 });
    for (const root of roots) root.end({ endMs: T0 + 1 });
    // Past the queue's room, each root takes the place of a child.
    for (let index = 0; index < 300; index++) {
      traces.trace({ kind: 'session', name: 'nullrivet.session', startMs: T0 }).end({ endMs: T0 });
    }
    expect(traces.counts).toMatchObject({
      created: 3_508,
      dropped: 3_200 - 256 - 1_792 + 52,
      droppedRoots: 0,
    });
    const begun = performance.now();
    expect(await traces.shutdown(1_000)).toBe(false);
    expect(performance.now() - begun).toBeLessThan(1_000);
    // What was ended is counted once: exported, refused, lost with an export, or dropped.
    const { created, exported, rejected, lost, dropped, droppedRoots } = traces.counts;
    expect(lost).toBe(256);
    expect(exported + rejected + lost + dropped + droppedRoots).toBe(created);
  });

  test('sends the full batches that ended during an export as soon as it is taken, burst after burst', async () => {
    const { traces } = traced(TRACES_URL);
    for (let burst = 1; burst <= 3; burst++) {
      // Four traces of 256 spans, the root included: four full batches at once.
      for (let index = 0; index < 4; index++) {
        const root = traces.trace({ kind: 'session', name: 'nullrivet.session', startMs: T0 });
        for (let child = 0; child < 255; child++) {
          root.child({ kind: 'step', name: 'step', startMs: T0 }).end({ endMs: T0 });
        }
        root.end({ endMs: T0 + 1 });
      }
      // Far within the 5 seconds of the interval: the batches follow one another, not the timer.
      for (let waited = 0; traces.counts.exported < burst * 1_024 && waited < 2_000; waited += 20) {
        await Bun.sleep(20);
      }
      expect(traces.counts).toMatchObject({
        created: burst * 1_024,
        exported: burst * 1_024,
        dropped: 0,
        droppedRoots: 0,
      });
    }
    expect(RECEIVER.received).toHaveLength(12);
    await traces.shutdown(5_000);
  });

  test('drops children past the bytes the queue holds, before it is full of them', async () => {
    const silent = blackhole();
    stops.push(silent.stop);
    const { traces } = traced(silent.url, { timeoutMs: 30_000 });
    const wide = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`a${index}`, 'v'.repeat(300)]),
    );
    const roots = Array.from({ length: 3 }, () =>
      traces.trace({ kind: 'session', name: 'nullrivet.session', startMs: T0 }),
    );
    for (const root of roots) {
      for (let index = 0; index < 400; index++) {
        root
          .child({ kind: 'step', name: 'step', startMs: T0, attributes: wide })
          .end({ endMs: T0 });
      }
    }
    const { dropped } = traces.counts;
    expect(dropped).toBeGreaterThan(0);
    expect(1_200 - 256 - dropped).toBeLessThan(1_792);
    for (const root of roots) root.end({ endMs: T0 + 1 });
    expect(traces.counts.droppedRoots).toBe(0);
    await traces.shutdown(300);
  });

  describe('answers', () => {
    const exportOne = async (answer: Answer, protocol: TracesOptions['protocol'] = 'http/json') => {
      RECEIVER.answer(answer);
      const { traces, outcomes } = traced(TRACES_URL, { protocol });
      const root = traces.trace({ kind: 'session', name: 'nullrivet.session', startMs: T0 });
      for (let index = 0; index < 2; index++) {
        root.child({ kind: 'step', name: 'step', startMs: T0 }).end({ endMs: T0 });
      }
      root.end({ endMs: T0 + 1 });
      await traces.shutdown(5_000);
      return { outcomes, counts: traces.counts };
    };

    test('takes an empty answer without a type for no export: the exception is the metrics only', async () => {
      for (const protocol of ['http/json', 'http/protobuf'] as const) {
        const { outcomes, counts } = await exportOne(() => new Response(null), protocol);
        expect(outcomes).toMatchObject([{ outcome: 'invalid' }]);
        expect(counts).toMatchObject({ exported: 0, lost: 3 });
      }
    });

    test('counts the spans a receiver refused in an answer that took the others', async () => {
      const json = await exportOne(() =>
        Response.json({ partialSuccess: { rejectedSpans: '2', errorMessage: 'bad span' } }),
      );
      expect(json.outcomes).toMatchObject([{ outcome: 'exported', rejected: 2, warning: true }]);
      expect(json.counts).toMatchObject({ exported: 1, rejected: 2 });
      const protobuf = await exportOne(
        () =>
          new Response(protobufPartial(1, 'bad span'), {
            headers: { 'content-type': 'application/x-protobuf' },
          }),
        'http/protobuf',
      );
      expect(protobuf.outcomes).toMatchObject([{ outcome: 'exported', rejected: 1 }]);
      expect(protobuf.counts).toMatchObject({ exported: 2, rejected: 1 });
    });

    test('sends a full batch at once only to a receiver whose last export was taken', async () => {
      RECEIVER.answer(() => new Response('', { status: 400 }));
      const { traces, outcomes } = traced(TRACES_URL);
      // A trace a batch, each within the spans a trace may hold.
      const roots = [0, 1, 2].map(() =>
        traces.trace({ kind: 'session', name: 'nullrivet.session', startMs: T0 }),
      );
      const batch = (root: OpenSpan | undefined) => {
        for (let index = 0; index < 256; index++) {
          root?.child({ kind: 'step', name: 'step', startMs: T0 }).end({ endMs: T0 });
        }
      };
      // The second batch ends during the first export, and the third after it failed: neither
      // follows it.
      batch(roots[0]);
      batch(roots[1]);
      for (let waited = 0; outcomes.length === 0 && waited < 2_000; waited += 20) {
        await Bun.sleep(20);
      }
      batch(roots[2]);
      await Bun.sleep(200);
      expect(RECEIVER.received).toHaveLength(1);
      for (const root of roots) root.end({ endMs: T0 + 1 });
      await traces.shutdown(5_000);
      // At its stop, what is left is sent: the 512 spans held back and the roots.
      expect(RECEIVER.received).toHaveLength(4);
      expect(outcomes.map((outcome) => outcome.error)).toEqual([
        'HTTP 400',
        'HTTP 400',
        'HTTP 400',
        'HTTP 400',
      ]);
      expect(traces.counts).toMatchObject({ created: 771, lost: 771 });
    });
  });

  test('exports each signal on its own: one whose receiver fails does not hold the other back', async () => {
    let down = '/v1/traces';
    const routed = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request) =>
        new URL(request.url).pathname === down
          ? new Response('', { status: 503 })
          : request.headers.get('content-type') === 'application/json'
            ? Response.json({})
            : new Response(null),
    });
    stops.push(() => routed.stop(true));
    const base = `http://127.0.0.1:${routed.port}`;
    for (const path of ['/v1/traces', '/v1/metrics']) {
      down = path;
      const metrics = start(`${base}/v1/metrics`, { timeoutMs: 1_000 });
      const spans = traced(`${base}/v1/traces`, { timeoutMs: 1_000 });
      spans.traces.trace({ kind: 'session', name: 'nullrivet.session', startMs: T0 }).end({
        endMs: T0,
      });
      await Promise.all([metrics.metrics.shutdown(5_000), spans.traces.shutdown(5_000)]);
      expect(metrics.outcomes).toMatchObject([
        { outcome: path === '/v1/metrics' ? 'failed' : 'exported' },
      ]);
      expect(spans.outcomes).toMatchObject([
        { outcome: path === '/v1/traces' ? 'failed' : 'exported' },
      ]);
    }
  });

  test('counts an error of the SDK once, as a fault of the earliest export that still runs', async () => {
    const metrics = start(RECEIVER.url);
    const spans = traced(TRACES_URL);
    globalErrorHandler(new Error('an error of the SDK'));
    expect(metrics.faults).toEqual(['internal']);
    expect(spans.faults).toEqual([]);
    await metrics.metrics.shutdown(5_000);
    globalErrorHandler(new Error('an error of the SDK'));
    expect(spans.faults).toEqual(['internal']);
    await spans.traces.shutdown(5_000);
  });

  test('makes no span of a kind it was not given, nor once it stopped', async () => {
    const { traces, faults } = traced(TRACES_URL);
    expect(traces.trace({ kind: 'unknown', name: 'x', startMs: T0 }).ref).toBeUndefined();
    expect(faults).toEqual(['attributes']);
    await traces.shutdown(5_000);
    const late = traces.trace({ kind: 'session', name: 'nullrivet.session', startMs: T0 });
    expect(late.ref).toBeUndefined();
    late.end({ endMs: T0 });
    expect(traces.counts.created).toBe(0);
    expect(RECEIVER.received).toHaveLength(0);
  });
});

describe('startMetrics in its own process', () => {
  const PROBE = join(import.meta.dir, '..', 'helpers', 'otlp-probe.ts');
  const TOKEN = 'otlp-probe-token';

  const probe = async (
    url: string,
    env: Record<string, string>,
    protocol = 'http/json',
    signal = 'metrics',
  ): Promise<{ stdout: string; stderr: string; result: Record<string, unknown> }> => {
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        PROBE,
        url,
        JSON.stringify({ Authorization: `Bearer ${TOKEN}` }),
        protocol,
        signal,
      ],
      { env: { PATH: process.env.PATH ?? '', ...env }, stdout: 'pipe', stderr: 'pipe' },
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const last = stdout.trim().split('\n').at(-1) ?? '{}';
    return { stdout, stderr, result: JSON.parse(last) as Record<string, unknown> };
  };

  test('reads none of the OTEL_ variables of its environment', async () => {
    const decoy = receiver();
    stops.push(decoy.stop);
    const base = decoy.url.replace('/v1/metrics', '');
    const hostile = {
      OTEL_SDK_DISABLED: 'true',
      OTEL_SERVICE_NAME: 'LEAK-service',
      OTEL_RESOURCE_ATTRIBUTES: 'leak=LEAK-resource,host.name=LEAK-host',
      OTEL_EXPORTER_OTLP_ENDPOINT: base,
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: decoy.url,
      OTEL_EXPORTER_OTLP_HEADERS: 'x-leak=LEAK-header',
      OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'x-leak-metrics=LEAK-header',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
      OTEL_EXPORTER_OTLP_COMPRESSION: 'gzip',
      OTEL_EXPORTER_OTLP_TIMEOUT: '1',
      OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'delta',
      OTEL_EXPORTER_OTLP_CERTIFICATE: '/nonexistent/ca.pem',
      OTEL_EXPORTER_OTLP_CLIENT_KEY: '/nonexistent/key.pem',
      OTEL_METRIC_EXPORT_INTERVAL: '1',
      OTEL_METRICS_EXEMPLAR_FILTER: 'always_on',
      OTEL_LOG_LEVEL: 'all',
    };
    for (const protocol of ['http/json', 'http/protobuf']) {
      RECEIVER.received.length = 0;
      const { stdout, stderr, result } = await probe(RECEIVER.url, hostile, protocol);
      expect(result).toMatchObject({
        inTime: true,
        outcomes: [{ outcome: 'exported' }],
        faults: [],
      });
      // Nothing of the SDK's own logging reaches the daemon's outputs.
      expect(stdout.trim().split('\n')).toHaveLength(1);
      expect(stderr).toBe('');
      expect(RECEIVER.received).toHaveLength(1);
      const [request] = RECEIVER.received;
      const everything = `${JSON.stringify(request?.headers)}${Buffer.from(request?.body ?? []).toString('latin1')}`;
      expect(everything).not.toContain('LEAK');
      expect(request?.headers['content-encoding']).toBeUndefined();
      if (protocol === 'http/json') {
        expect(metricsOf(request).get('probe.count')?.sum?.aggregationTemporality).toBe(2);
      }
    }
    expect(decoy.received).toHaveLength(0);
  }, 30_000);

  test('reads none of the OTEL_ variables of the traces either', async () => {
    const decoy = receiver();
    stops.push(decoy.stop);
    const hostile = {
      OTEL_SDK_DISABLED: 'true',
      OTEL_SERVICE_NAME: 'LEAK-service',
      OTEL_RESOURCE_ATTRIBUTES: 'leak=LEAK-resource',
      OTEL_EXPORTER_OTLP_ENDPOINT: decoy.url.replace('/v1/metrics', ''),
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: decoy.url,
      OTEL_EXPORTER_OTLP_HEADERS: 'x-leak=LEAK-header',
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-leak-traces=LEAK-header',
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'grpc',
      OTEL_TRACES_EXPORTER: 'none',
      OTEL_TRACES_SAMPLER: 'always_off',
      OTEL_TRACES_SAMPLER_ARG: '0',
      OTEL_BSP_MAX_QUEUE_SIZE: '1',
      OTEL_BSP_SCHEDULE_DELAY: '1',
      OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT: '1',
      OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT: '0',
      OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT: '1',
      OTEL_PROPAGATORS: 'b3',
      OTEL_LOG_LEVEL: 'all',
    };
    for (const protocol of ['http/json', 'http/protobuf']) {
      RECEIVER.received.length = 0;
      const { stdout, stderr, result } = await probe(TRACES_URL, hostile, protocol, 'traces');
      expect(result).toMatchObject({
        inTime: true,
        outcomes: [{ outcome: 'exported' }],
        faults: [],
      });
      expect(stdout.trim().split('\n')).toHaveLength(1);
      expect(stderr).toBe('');
      expect(RECEIVER.received).toHaveLength(1);
      const [request] = RECEIVER.received;
      expect(request?.path).toBe('/v1/traces');
      const everything = `${JSON.stringify(request?.headers)}${Buffer.from(request?.body ?? []).toString('latin1')}`;
      expect(everything).not.toContain('LEAK');
      if (protocol === 'http/json') {
        const [span] = spansOf(RECEIVER.received);
        expect(attributeOf(span, 'probe.value')?.stringValue).toHaveLength(255);
      }
    }
    expect(decoy.received).toHaveLength(0);
  }, 30_000);

  test('sends an endpoint of this host direct when the exemption lists name it', async () => {
    const proxy = receiver();
    stops.push(proxy.stop);
    const via = proxy.url.replace('/v1/metrics', '');
    const cases: Record<string, string>[] = [
      { HTTP_PROXY: via, NO_PROXY: '127.0.0.1' },
      { http_proxy: via, no_proxy: '127.0.0.1' },
      { ALL_PROXY: via, NO_PROXY: '127.0.0.1' },
      { all_proxy: via, no_proxy: '127.0.0.1' },
      { HTTPS_PROXY: via },
      { https_proxy: via },
    ];
    for (const env of cases) {
      RECEIVER.received.length = 0;
      const { result } = await probe(RECEIVER.url, env);
      expect(`${JSON.stringify(env)}: ${JSON.stringify(result.outcomes)}`).toContain(
        '"outcome":"exported"',
      );
      expect(RECEIVER.received).toHaveLength(1);
    }
    expect(proxy.received).toHaveLength(0);
  }, 60_000);

  test('gives a proxy of an https:// endpoint a tunnel only, never the headers', async () => {
    const seen: string[] = [];
    const proxy = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data: (socket, data) => {
          seen.push(data.toString('latin1'));
          socket.end();
        },
      },
    });
    stops.push(() => proxy.stop(true));
    const via = `http://127.0.0.1:${proxy.port}`;
    for (const env of [{ HTTPS_PROXY: via }, { https_proxy: via }, { ALL_PROXY: via }]) {
      const { result } = await probe('https://otel.example:4318/v1/metrics', env);
      expect(result).toMatchObject({ outcomes: [{ outcome: 'failed' }] });
    }
    expect(seen.join('')).toContain('CONNECT otel.example:4318');
    expect(seen.join('')).not.toContain(TOKEN);
  }, 60_000);
});
