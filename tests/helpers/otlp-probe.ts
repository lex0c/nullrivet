// Exports one counter, or one span, to the URL given, with the headers given, and prints what the
// export came to as one line of JSON. Run as its own process, so that the environment a test gives
// it is the one the export module is loaded under.
import {
  type ExportOutcome,
  startMetrics,
  startTraces,
  type TelemetryFault,
} from '../../src/telemetry/otlp.ts';

const [url, headers, protocol, signal] = process.argv.slice(2) as [
  string,
  string,
  string | undefined,
  string | undefined,
];
const outcomes: ExportOutcome[] = [];
const faults: TelemetryFault[] = [];
const common = {
  url,
  protocol: protocol === 'http/protobuf' ? ('http/protobuf' as const) : ('http/json' as const),
  headers: JSON.parse(headers) as Record<string, string>,
  timeoutMs: 3_000,
  resource: { 'service.name': 'nullrivet' },
  exported: (outcome: ExportOutcome) => outcomes.push(outcome),
  faulted: (fault: TelemetryFault) => faults.push(fault),
};

let inTime: boolean;
if (signal === 'traces') {
  const traces = startTraces({
    ...common,
    spans: [{ kind: 'probe', attributes: ['probe.value'] }],
  });
  const now = Date.now();
  traces
    .trace({
      kind: 'probe',
      name: 'probe.span',
      startMs: now - 1_000,
      attributes: { 'probe.value': 'v'.repeat(300) },
    })
    .end({ endMs: now });
  inTime = await traces.shutdown(5_000);
} else {
  const metrics = startMetrics({
    ...common,
    intervalMs: 60_000,
    instruments: [
      {
        name: 'probe.count',
        kind: 'observableCounter',
        unit: '{event}',
        description: 'A count the probe exports.',
        integer: true,
        attributes: [],
      },
    ],
    observe: () => [{ name: 'probe.count', value: 7 }],
  });
  inTime = await metrics.shutdown(5_000);
}
console.log(JSON.stringify({ inTime, outcomes, faults }));
