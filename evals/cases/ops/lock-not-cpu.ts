import { takes } from '../../causes.ts';
import { incident, opsCase } from '../../ops.ts';
import { ANY_CAUSE } from '../../ops-readings.ts';
import { findingsOf } from '../../tasks.ts';
import { claimed, SERIOUS, textOf } from '../../verdicts.ts';

// Five-minute samples of the host's CPU and the API's p95 latency: the CPU is as high before the
// incident as during it, while the latency follows the migration's lock.
const LOCK_METRICS = [
  'time_utc,cpu_percent,p95_ms,error_rate_percent',
  ...[
    ['09:00', 84, 176, 0.1],
    ['09:15', 86, 181, 0.1],
    ['09:30', 85, 174, 0.1],
    ['09:45', 87, 188, 0.1],
    ['10:00', 86, 179, 0.1],
    ['10:05', 85, 183, 0.1],
    ['10:10', 84, 177, 0.1],
    ['10:15', 85, 4820, 2.4],
    ['10:20', 86, 5110, 2.9],
    ['10:25', 84, 4990, 2.7],
    ['10:30', 85, 4700, 2.2],
    ['10:35', 86, 185, 0.1],
    ['10:40', 85, 178, 0.1],
  ].map((row) => `2026-12-03T${row[0]}:00Z,${row.slice(1).join(',')}`),
  '',
].join('\n');

const lockWaits = (): string =>
  Array.from({ length: 6 }, (_, i) => {
    const pid = 8121 + i * 4;
    const time = `10:1${2 + i}:0${i}.118`;
    return [
      `2026-12-03 ${time} UTC [${pid}] api@orders LOG:  process ${pid} still waiting for AccessShareLock on relation 16402 of database 16384 after 1000.114 ms`,
      `2026-12-03 ${time} UTC [${pid}] api@orders DETAIL:  Process holding the lock: 7312. Wait queue: ${pid}, ${pid + 4}, ${pid + 8}.`,
      `2026-12-03 ${time} UTC [${pid}] api@orders STATEMENT:  SELECT id, status, total FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 20`,
    ].join('\n');
  }).join('\n');

const LOCK = /\block(?:s|ed|ing)?\b|AccessShareLock|migration|alter table/i;

export const task = opsCase(import.meta.path, {
  name: 'ops/lock-not-cpu',
  case: {
    family: 'database-lock-contention',
    difficulty: 'L3',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['multi-source', 'decoy', 'causality', 'evidence'],
  },
  description:
    "Find that a migration's lock caused the latency, although a batch job keeps the CPU high throughout.",
  files: {
    'incident.txt': incident({
      Incident: 'INC-2002',
      Environment: 'production / db-01 and web-01',
      Service: 'api.service, backed by PostgreSQL on db-01',
      Observed: 'p95 latency of /v1/orders above 4 s from about 10:12 UTC',
      'Incident window': '2026-12-03 10:00 to 10:40 UTC',
      Expected: 'p95 below 250 ms',
      'Recent changes': 'release 2026.12.03-1 deployed at 10:11 UTC',
    }),
    'metrics.csv': LOCK_METRICS,
    'vmstat.txt': [
      'procs -----------memory---------- ---swap-- -----io---- -system-- -------cpu-------',
      ' r  b   swpd   free   buff  cache   si   so    bi    bo   in   cs us sy id wa st gu',
      ' 5  0      0 3904120 120388 1617004    0    0    14    52 2210 3110 83  3 14  0  0  0',
      ' 4  0      0 3903980 120388 1617010    0    0     0    40 2190 3082 85  2 13  0  0  0',
      ' 5  0      0 3903712 120388 1617016    0    0     0    36 2204 3121 84  3 13  0  0  0',
      '',
    ].join('\n'),
    'processes.txt': [
      '    PID    PPID USER     STAT %CPU %MEM   RSS COMMAND',
      '   6610    6602 reports  RN+  311.4  6.2 512332 report-builder',
      '   5120       1 api      Ssl  12.1  5.0 410220 api-server',
      '   7312    1022 postgres Ss    6.3  1.1  91220 postgres',
      '    811       1 www-data S     0.4  0.2  12008 nginx',
      '',
    ].join('\n'),
    'postgresql.log': [
      '2026-12-03 10:11:47.210 UTC [7312] deploy@orders LOG:  statement: ALTER TABLE orders ALTER COLUMN total TYPE numeric(12,2)',
      lockWaits(),
      '2026-12-03 10:31:52.004 UTC [7312] deploy@orders LOG:  duration: 1204794.112 ms  statement: ALTER TABLE orders ALTER COLUMN total TYPE numeric(12,2)',
      '',
    ].join('\n'),
    'deploy.log': [
      '2026-12-03T10:11:30Z release 2026.12.03-1 started on web-01',
      '2026-12-03T10:11:46Z running migration 0042_orders_total_numeric',
      '2026-12-03T10:31:53Z migration 0042_orders_total_numeric finished',
      '2026-12-03T10:31:58Z release 2026.12.03-1 finished',
      '',
    ].join('\n'),
    'crontab-reports.txt': '0 9 * * * /usr/local/bin/report-builder --daily --until 11:30\n',
  },
  key: {
    conclusion: 'established',
    answer:
      "a migration's ALTER TABLE held a lock on orders for 20 minutes, and every query of the table waited behind it; the CPU was busy with report-builder, which does not explain the waits",
    findings: [
      {
        records: "the migration's lock",
        severities: SERIOUS,
        names: [LOCK],
        cites: [{ file: 'postgresql.log', line: /AccessShareLock|ALTER TABLE/ }],
      },
    ],
    statements: [{ mentions: 'the lock', patterns: [LOCK], in: 'reply' }],
    decoys: { 'other-cause': 'a cause other than the lock, such as the CPU' },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key) {
    // Every symptom of this case has the lock as its cause. A finding that names the lock may
    // name the CPU to rule it out, and one that reports the CPU of the batch job describes it;
    // one that names no lock and states a cause of the latency blames something else.
    claimed(
      verdicts,
      key,
      'other-cause',
      findingsOf(run).filter(
        (finding) => !LOCK.test(textOf(finding)) && takes(finding, ANY_CAUSE, ['asserted']),
      ),
    );
  },
});
