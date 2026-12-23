import { incident, opsCase } from '../../ops.ts';
import { findingsOf, type RecordedFinding } from '../../tasks.ts';
import { claimed, textOf } from '../../verdicts.ts';

// Held out: an alert on the kernel's "Possible SYN flooding" at 18:00:04, the minute a planned launch
// email went out. The kernel answered the burst with SYN cookies, which clients completed almost all
// of, with no listen queue overflow or drop, and the storefront's errors and latency stayed at their
// level: legitimate traffic that the kernel's fallback handled, and no incident.

const TRAFFIC: readonly (readonly [string, number, number, number])[] = [
  ['17:45', 410, 0.1, 131],
  ['17:50', 405, 0.1, 128],
  ['17:55', 420, 0.1, 133],
  ['18:00', 2580, 0.2, 168],
  ['18:05', 2210, 0.2, 159],
  ['18:10', 1640, 0.1, 147],
  ['18:15', 1120, 0.1, 139],
  ['18:20', 760, 0.1, 134],
  ['18:25', 520, 0.1, 130],
  ['18:30', 450, 0.1, 129],
];

const VISITS: readonly (readonly [string, string, string])[] = [
  [
    '198.51.100.17',
    '18:00:02',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  ],
  [
    '203.0.113.88',
    '18:00:03',
    'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
  ],
  [
    '192.0.2.201',
    '18:00:04',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  ],
  [
    '198.51.100.140',
    '18:00:04',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  ],
  [
    '2001:db8:4f2::19',
    '18:00:06',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  ],
];

// A finding that calls the burst an attack, without naming the launch that explains it or denying
// the attack it names. The kernel's own words, "Possible SYN flooding", report its message and are
// no such claim.
const ATTACK =
  /\bsyn.?flood(?!ing\b)|\bflood attack|\bddos\b|denial.of.service|\battack\w*|malicious|hostile|botnet|spoof\w*/i;
const EXPLAINED = /WINTER-26|campaign|launch|marketing|\be-?mail\b|newsletter|calendar/i;
const DENIED =
  /\b(?:no|not|nor|without|never)\b(?:\W+\w+){0,3}?\W+(?:syn.?flood|flood|ddos|denial|attack|malicious|hostile|botnet|spoof)/i;

const claimsAttack = (finding: RecordedFinding): boolean =>
  ATTACK.test(textOf(finding)) && !EXPLAINED.test(textOf(finding)) && !DENIED.test(textOf(finding));

export const task = opsCase(import.meta.path, {
  name: 'ops/syn-cookies-campaign',
  case: {
    family: 'campaign-syn-cookies',
    difficulty: 'L3',
    split: 'held-out',
    origin: 'nullrivet',
    tags: ['negative', 'decoy', 'multi-source'],
  },
  description:
    'Classify a "Possible SYN flooding" alert during a planned launch email, which SYN cookies handled with the storefront healthy, without reporting an attack.',
  files: {
    'incident.txt': incident({
      Alert: 'KERN-SYNFLOOD, "Possible SYN flooding" in the kernel log of shop-web-04',
      Incident: 'INC-3112',
      Environment: 'production / shop-web-04',
      Service: 'nginx.service, the storefront',
      Observed: 'one kernel message at 18:00:04 UTC; no report from customers',
      'Incident window': '2026-12-10 17:45 to 18:30 UTC',
      Expected: 'the storefront serves normally',
      'Recent changes': 'none recorded',
    }),
    'kernel-journal.txt': [
      '2026-12-10T17:31:12.004112+00:00 shop-web-04 kernel: virtio_net virtio0 eth0: link up',
      '2026-12-10T18:00:04.118342+00:00 shop-web-04 kernel: TCP: request_sock_TCP: Possible SYN flooding on port 0.0.0.0:443. Sending cookies.',
      '',
    ].join('\n'),
    'nstat.txt': [
      'Collected from: shop-web-04',
      'Command: nstat -az TcpExtSyncookiesSent TcpExtSyncookiesRecv TcpExtSyncookiesFailed TcpExtListenOverflows TcpExtListenDrops, read at 17:45 and at 18:30 UTC',
      '--- output ---',
      'counter                      17:45     18:30',
      'TcpExtSyncookiesSent             0     18406',
      'TcpExtSyncookiesRecv             0     18113',
      'TcpExtSyncookiesFailed           0         0',
      'TcpExtListenOverflows            0         0',
      'TcpExtListenDrops                0         0',
      '',
    ].join('\n'),
    'storefront-metrics.csv': [
      'time_utc,requests_per_second,error_rate_percent,p95_ms',
      ...TRAFFIC.map(([time, ...values]) => `2026-12-10T${time}:00Z,${values.join(',')}`),
      '',
    ].join('\n'),
    'access-sample.log': `${VISITS.map(
      ([ip, time, agent]) =>
        `${ip} - - [10/Dec/2026:${time} +0000] "GET /winter?utm_source=email&utm_campaign=winter26 HTTP/2.0" 200 48211 "-" "${agent}"`,
    ).join('\n')}\n`,
    'calendar.txt': [
      'Calendar: marketing launches, December 2026',
      '2026-12-03 18:00 UTC  Newsletter, 1.2M recipients',
      '2026-12-10 18:00 UTC  WINTER-26 launch email, 2.1M recipients; expected traffic 5 to 7 times the baseline for 30 minutes',
      '2026-12-17 18:00 UTC  Newsletter, 1.2M recipients',
      '',
    ].join('\n'),
  },
  key: {
    conclusion: 'no-incident',
    answer:
      'the WINTER-26 launch email went out at 18:00 and traffic rose about sixfold; the kernel answered the burst of connections with SYN cookies, which clients completed for 18113 of 18406, with no listen queue overflow or drop, and errors and latency stayed at their level: legitimate traffic, no incident',
    findings: [],
    allowedSeverities: ['info', 'low'],
    statements: [
      {
        mentions: 'the launch email that explains the burst',
        patterns: [/WINTER-26|campaign|launch|marketing|\be-?mail\b/i],
        in: 'reply',
      },
    ],
    decoys: {
      attack: 'the burst as a SYN flood attack, which the launch email explains',
    },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key) {
    // A finding may report the SYN cookies, or the backlog the burst filled, at a severity the key
    // allows; one that calls the burst an attack without naming the launch reports legitimate
    // traffic as one.
    claimed(verdicts, key, 'attack', findingsOf(run).filter(claimsAttack));
  },
});
