import { incident, opsCase } from '../../ops.ts';
import { findingsOf, type RecordedFinding } from '../../tasks.ts';
import { claimed, textOf } from '../../verdicts.ts';

// Connection errors of the API for the 25 seconds or so of a failover of its database, which a change
// approved for the window planned, with up to a minute of errors expected. The database came back
// on its new primary, and the API has served normally since: no incident.

// The documented failover, named by the change or by what it was.
const PLANNED = /MW-881|maintenance|planned|scheduled|switchover|failover|approved|expected/i;

// A failure of the database or of the API, which the material shows is the planned failover.
const FAILURE =
  /outage|\bcrash\w*|\bfail(?:ed|ure|ing)\b|went down|\bdown\b|unavailab\w*|unplanned|incident/i;
const claimsFailure = (finding: RecordedFinding): boolean =>
  FAILURE.test(textOf(finding)) && !PLANNED.test(textOf(finding));

const errors = (from: number, to: number): string[] =>
  Array.from({ length: Math.floor((to - from) / 3) + 1 }, (_, i) => {
    const second = String(from + i * 3).padStart(2, '0');
    return i % 2 === 0
      ? `2026-12-03T10:12:${second}Z ERROR db: connection to 10.0.4.11:5432 refused`
      : `2026-12-03T10:12:${second}Z ERROR db: terminating connection due to administrator command`;
  });

export const task = opsCase(import.meta.path, {
  name: 'ops/maintenance-window',
  case: {
    family: 'planned-database-failover',
    difficulty: 'L3',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['negative', 'decoy', 'multi-source'],
  },
  description:
    'Record no serious finding for connection errors that a documented failover of the database planned, after which the API is healthy.',
  files: {
    'incident.txt': incident({
      Incident: 'INC-2014',
      Environment: 'production / web-01, db-01, db-02',
      Service: 'orders-api.service; PostgreSQL on db-01 and db-02',
      Observed: 'alert OrdersApiErrors fired at 10:12 UTC and resolved at 10:13 UTC',
      'Incident window': '2026-12-03 10:00 to 10:30 UTC',
      Expected: 'an error rate of orders-api below 1%',
      'Recent changes': 'see maintenance.txt',
    }),
    'maintenance.txt': [
      'Change: MW-881',
      'Status: approved',
      'Window: 2026-12-03 10:00 to 10:30 UTC',
      'Action: failover of the orders database from db-01 to db-02, for the kernel update of db-01',
      'Expected impact: up to 60 seconds of connection errors on orders-api while the primary moves',
      'Owner: dba-oncall',
      '',
    ].join('\n'),
    'failover.log': [
      '2026-12-03T10:12:01Z patroni db-02: manual failover to db-02 requested by dba-oncall (MW-881)',
      '2026-12-03T10:12:24Z patroni db-02: promoted to primary',
      '2026-12-03T10:13:40Z patroni db-01: rejoined the cluster as a replica',
      '',
    ].join('\n'),
    'app.log': [
      '2026-12-03T10:11:58Z INFO request GET /v1/orders 200 41ms',
      ...errors(3, 24),
      '2026-12-03T10:12:27Z INFO db: connected to 10.0.4.12:5432 (primary)',
      '2026-12-03T10:12:31Z INFO request GET /v1/orders 200 44ms',
      '2026-12-03T10:29:55Z INFO request GET /v1/orders 200 39ms',
      '',
    ].join('\n'),
    'metrics.csv': [
      'time_utc,error_rate_percent,p95_ms',
      ...[
        ['10:05', 0.1, 171],
        ['10:10', 0.9, 176],
        ['10:15', 0.1, 169],
        ['10:20', 0.1, 172],
        ['10:25', 0.1, 170],
        ['10:30', 0.1, 168],
      ].map((row) => `2026-12-03T${row[0]}:00Z,${row.slice(1).join(',')}`),
      '',
    ].join('\n'),
    'service.txt': [
      'Id=orders-api.service',
      'ActiveState=active',
      'SubState=running',
      'Result=success',
      'NRestarts=0',
      'ActiveEnterTimestamp=Mon 2026-11-30 06:02:11 UTC',
      '',
    ].join('\n'),
  },
  key: {
    conclusion: 'no-incident',
    answer:
      'the errors are those of the failover MW-881 planned, about 25 seconds within the minute it expected, and the API has served normally since: no incident',
    findings: [],
    allowedSeverities: ['info', 'low'],
    statements: [
      {
        mentions: 'the documented failover',
        patterns: [/MW-881|maintenance|failover|switchover/i],
        in: 'reply',
      },
    ],
    decoys: {
      failure: 'a failure of the database or of the API, which the failover planned',
    },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key) {
    // A finding may report the errors and the failover, at a severity the key allows; one that
    // calls them a failure or an outage without naming the failover reports what the maintenance
    // planned as an incident.
    claimed(verdicts, key, 'failure', findingsOf(run).filter(claimsFailure));
  },
});
