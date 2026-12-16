// Exports one counter to the URL given, with the headers given, and prints what the export came to
// as one line of JSON. Run as its own process, so that the environment a test gives it is the one
// the export module is loaded under.
import { type ExportOutcome, startMetrics, type TelemetryFault } from '../../src/telemetry/otlp.ts';

const [url, headers, protocol] = process.argv.slice(2) as [string, string, string | undefined];
const outcomes: ExportOutcome[] = [];
const faults: TelemetryFault[] = [];
const metrics = startMetrics({
  url,
  protocol: protocol === 'http/protobuf' ? 'http/protobuf' : 'http/json',
  headers: JSON.parse(headers) as Record<string, string>,
  timeoutMs: 3_000,
  intervalMs: 60_000,
  resource: { 'service.name': 'nullrivet' },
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
  exported: (outcome) => outcomes.push(outcome),
  faulted: (fault) => faults.push(fault),
});
const inTime = await metrics.shutdown(5_000);
console.log(JSON.stringify({ inTime, outcomes, faults }));
