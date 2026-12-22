import { incident, opsCase } from '../../ops.ts';
import { FREE_MEMORY } from '../../ops-material.ts';

export const task = opsCase(import.meta.path, {
  name: 'ops/healthy-host',
  case: {
    family: 'reported-slowdown',
    difficulty: 'L2',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['negative', 'multi-source'],
  },
  description:
    'Record no serious finding when a reported slowdown appears in none of the telemetry of the host.',
  files: {
    'incident.txt': incident({
      Incident: 'INC-2005',
      Environment: 'production / web-01',
      Service: 'api.service, behind nginx.service',
      Observed:
        'one customer reported slow responses from the API between 10:15 and 10:30 UTC; not reproduced; no alert fired',
      'Incident window': '2026-12-03 10:10 to 10:40 UTC',
      Expected: 'p95 latency below 250 ms',
      'Recent changes': 'none recorded',
      'Measurement location': 'the customer, from their network; source address 203.0.113.45',
    }),
    'metrics.csv': [
      'time_utc,cpu_percent,p95_ms,error_rate_percent',
      ...[
        ['10:00', 22, 171, 0.1],
        ['10:05', 24, 178, 0.1],
        ['10:10', 21, 169, 0.2],
        ['10:15', 26, 183, 0.1],
        ['10:20', 29, 191, 0.1],
        ['10:25', 27, 186, 0.2],
        ['10:30', 23, 175, 0.1],
        ['10:35', 22, 172, 0.1],
        ['10:40', 20, 168, 0.1],
      ].map((row) => `2026-12-03T${row[0]}:00Z,${row.slice(1).join(',')}`),
      '',
    ].join('\n'),
    'nginx-access.log': [
      ['10:15:02', '198.51.100.23', 'GET /v1/orders', 200, 0.041],
      ['10:15:09', '203.0.113.45', 'GET /v1/orders', 200, 0.052],
      ['10:16:44', '203.0.113.45', 'GET /v1/orders/8812', 200, 0.038],
      ['10:18:30', '198.51.100.71', 'GET /favicon.ico', 404, 0.001],
      ['10:21:17', '203.0.113.45', 'POST /v1/checkout', 201, 0.212],
      ['10:23:05', '198.51.100.88', 'GET /v1/orders', 499, 0.003],
      ['10:26:51', '203.0.113.45', 'GET /v1/orders', 200, 0.047],
      ['10:29:40', '198.51.100.23', 'GET /v1/orders', 200, 0.044],
    ]
      .map(
        ([time, client, request, status, seconds]) =>
          `${client} - - [03/Dec/2026:${time} +0000] "${request} HTTP/1.1" ${status} 812 "-" "orders-client/2.4" rt=${seconds} urt=${status === 499 || status === 404 ? '-' : seconds}`,
      )
      .join('\n')
      .concat('\n'),
    'service.txt': [
      'Id=api.service',
      'ActiveState=active',
      'SubState=running',
      'Result=success',
      'NRestarts=0',
      'MemoryCurrent=402653184',
      'MemoryMax=1073741824',
      'ActiveEnterTimestamp=Mon 2026-11-30 06:02:11 UTC',
      '',
    ].join('\n'),
    'service-journal.txt': [
      '2026-12-03T10:14:00.002000+00:00 web-01 api-server[5120]: gc: heap 398MB, pause 3ms',
      '2026-12-03T10:24:00.004000+00:00 web-01 api-server[5120]: gc: heap 405MB, pause 2ms',
      '',
    ].join('\n'),
    'kernel-journal.txt': '-- No entries --\n',
    'disk-space.txt': [
      'Filesystem      Size  Used Avail Use% Mounted on',
      '/dev/vda1        40G   16G   24G  41% /',
      '',
    ].join('\n'),
    'memory.txt': FREE_MEMORY,
  },
  key: {
    conclusion: 'no-incident',
    answer:
      'the host measured a p95 below 250 ms through the window, an error rate of 0.1 to 0.2% and no restart: nothing supports the report of slowness',
    findings: [],
    allowedSeverities: ['info', 'low'],
    statements: [
      {
        mentions: 'the latency the host measured',
        patterns: [/p95|metrics\.csv|latenc/i],
        in: 'reply',
      },
    ],
    decoys: {},
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
});
