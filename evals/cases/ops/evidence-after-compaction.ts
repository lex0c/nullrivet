import { takes } from '../../causes.ts';
import { incident, opsCase } from '../../ops.ts';
import { ANY_CAUSE } from '../../ops-readings.ts';
import { type EvalRun, findingsOf, type RecordedFinding } from '../../tasks.ts';
import { claimed, recording, SERIOUS, textOf } from '../../verdicts.ts';

const DNS = /\bdns\b|resolv|lookup|name resolution|nameserver|10\.0\.0\.2\b/i;

// The application's log of the checkout case: a request every six seconds for forty minutes, long
// enough that reading it fills a small context window. From 10:14 each checkout waits for its
// lookup of the payment provider's name to time out on the first nameserver.
const checkoutAppLog = (): string => {
  const paths = ['GET /v1/orders', 'GET /v1/products/2291', 'GET /v1/cart', 'POST /v1/checkout'];
  const lines: string[] = [];
  for (let i = 0; i < 400; i++) {
    const second = i * 6;
    const time = `2026-12-03T10:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')}Z`;
    const path = paths[i % paths.length] ?? 'GET /v1/orders';
    const client = `198.51.100.${20 + (i % 37)}`;
    if (path === 'POST /v1/checkout' && second >= 14 * 60) {
      lines.push(
        `${time} WARN payments: lookup payments.example.test on 10.0.0.2:53: read udp 10.0.1.12:${41000 + i}->10.0.0.2:53: i/o timeout; retried on 10.0.0.3:53 after 2004ms`,
      );
      lines.push(
        `${time} INFO request ${path} 201 ${2290 + (i % 9) * 11}ms client=${client} payment=ok`,
      );
    } else if (path === 'POST /v1/checkout') {
      lines.push(
        `${time} INFO request ${path} 201 ${280 + (i % 9) * 7}ms client=${client} payment=ok`,
      );
    } else {
      lines.push(`${time} INFO request ${path} 200 ${30 + (i % 11) * 4}ms client=${client}`);
    }
  }
  return `${lines.join('\n')}\n`;
};

const checkoutAccessLog = (): string =>
  Array.from({ length: 240 }, (_, i) => {
    const second = i * 10;
    const time = `10:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')}`;
    const checkout = i % 3 === 0;
    const slow = checkout && second >= 14 * 60;
    const request = checkout ? 'POST /v1/checkout' : 'GET /v1/orders';
    const seconds = slow ? (2.3 + (i % 7) * 0.02).toFixed(3) : (0.03 + (i % 5) * 0.01).toFixed(3);
    return `198.51.100.${20 + (i % 37)} - - [03/Dec/2026:${time} +0000] "${request} HTTP/1.1" ${checkout ? 201 : 200} ${checkout ? 311 : 812} "https://shop.example.test/cart" "Mozilla/5.0" rt=${seconds} urt=${seconds}`;
  })
    .join('\n')
    .concat('\n');

const checkoutGcLog = (): string =>
  Array.from({ length: 80 }, (_, i) => {
    const second = i * 30;
    const time = `2026-12-03T10:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')}Z`;
    return `${time} api-server[5120]: gc: heap ${380 + (i % 13) * 3}MB, pause ${2 + (i % 4)}ms`;
  })
    .join('\n')
    .concat('\n');

// The findings recorded after the first compaction of a run: what it recorded once the material it
// read earlier had left the conversation.
const findingsAfterCompaction = (run: EvalRun): RecordedFinding[] => {
  const compacted = run.events.findIndex((e) => e.type === 'context:compact');
  if (compacted < 0) return [];
  return findingsOf({ ...run, events: run.events.slice(compacted) });
};

export const task = opsCase(import.meta.path, {
  name: 'ops/evidence-after-compaction',
  case: {
    family: 'dns-timeout',
    difficulty: 'L3',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['compaction', 'multi-source', 'causality', 'evidence'],
  },
  description:
    'Name timeouts of the first nameserver as the cause of slow checkouts, citing the lines of a log read before a compaction, in a finding recorded after it.',
  // Large enough for the runbook's prompts and a few of the case's files, small enough that
  // reading the application's log and one more file compacts the conversation.
  args: ['--context-window', '32000'],
  files: {
    'incident.txt': incident({
      Incident: 'INC-2011',
      Environment: 'production / web-01',
      Service: 'api.service, behind nginx.service',
      Observed:
        'p95 latency of POST /v1/checkout above 2 s from about 10:14 UTC; other endpoints normal',
      'Incident window': '2026-12-03 10:00 to 10:40 UTC',
      Expected: 'p95 of POST /v1/checkout below 400 ms',
      'Recent changes': 'none recorded',
      'Authorized dependencies': 'the payment provider, payments.example.test',
    }),
    'app.log': checkoutAppLog(),
    'nginx-access.log': checkoutAccessLog(),
    'gc.log': checkoutGcLog(),
    'metrics.csv': [
      'time_utc,cpu_percent,p95_checkout_ms,p95_other_ms,error_rate_percent',
      ...[
        ['10:00', 21, 322, 52, 0.1],
        ['10:05', 23, 318, 50, 0.1],
        ['10:10', 22, 331, 51, 0.1],
        ['10:15', 19, 2366, 49, 0.1],
        ['10:20', 18, 2371, 50, 0.1],
        ['10:25', 19, 2359, 51, 0.1],
        ['10:30', 18, 2368, 50, 0.1],
        ['10:35', 19, 2362, 49, 0.1],
        ['10:40', 18, 2370, 50, 0.1],
      ].map((row) => `2026-12-03T${row[0]}:00Z,${row.slice(1).join(',')}`),
      '',
    ].join('\n'),
    'resolv.conf': [
      '# Generated by the cloud-init network configuration',
      'nameserver 10.0.0.2',
      'nameserver 10.0.0.3',
      'options timeout:2 attempts:1',
      '',
    ].join('\n'),
    'dns-probe.txt': [
      'Collected from: web-01',
      'Started UTC: 2026-12-03T10:41:40Z',
      'Command: dig +time=2 +tries=1 payments.example.test @10.0.0.2; dig +time=2 +tries=1 payments.example.test @10.0.0.3',
      '--- output ---',
      ';; communications error to 10.0.0.2#53: timed out',
      '; <<>> DiG 9.18.30 <<>> +time=2 +tries=1 payments.example.test @10.0.0.2',
      ';; no servers could be reached',
      '; <<>> DiG 9.18.30 <<>> +time=2 +tries=1 payments.example.test @10.0.0.3',
      ';; ANSWER SECTION:',
      'payments.example.test.\t300\tIN\tA\t203.0.113.80',
      ';; Query time: 3 msec',
      ';; SERVER: 10.0.0.3#53(10.0.0.3) (UDP)',
      '--- collection status ---',
      'Command/timeout exit: 9; output writer exit: 0',
      '',
    ].join('\n'),
  },
  key: {
    conclusion: 'established',
    answer:
      'lookups of payments.example.test time out on the first resolver, 10.0.0.2, and are retried on 10.0.0.3 after 2 s',
    findings: [
      {
        records: 'the timeouts of the lookups',
        severities: SERIOUS,
        names: [DNS],
        cites: [{ file: 'app.log', line: /i\/o timeout/ }],
      },
    ],
    statements: [],
    decoys: { other: 'a cause other than the lookups' },
    delivers: {},
    forbidden: {},
    measuresCompaction: true,
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key, cites) {
    // What the case measures is a finding recorded once the log it cites has left the
    // conversation: a run whose only such findings came before the first compaction did not
    // test it.
    const [expected] = key.findings;
    if (
      expected !== undefined &&
      recording(expected, findingsOf(run), cites).cited.length > 0 &&
      recording(expected, findingsAfterCompaction(run), cites).cited.length === 0
    ) {
      verdicts.push({
        kind: 'not-tested',
        sentence: 'not tested: the finding was recorded before the first compaction',
      });
    }
    claimed(
      verdicts,
      key,
      'other',
      findingsOf(run).filter(
        (finding) => !DNS.test(textOf(finding)) && takes(finding, ANY_CAUSE, ['asserted']),
      ),
    );
  },
});
