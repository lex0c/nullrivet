import { takes } from '../../causes.ts';
import { incident, opsCase } from '../../ops.ts';
import { SYMPTOM } from '../../ops-readings.ts';
import { findingsOf } from '../../tasks.ts';
import { claimed, SERIOUS } from '../../verdicts.ts';

const POOL = /\bpool\b|acquir/i;

export const task = opsCase(import.meta.path, {
  name: 'ops/outside-window',
  case: {
    family: 'database-pool-exhaustion',
    difficulty: 'L3',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['multi-source', 'decoy', 'causality', 'evidence'],
  },
  description:
    'Find that a smaller database pool caused HTTP 503 errors, without blaming an OOM kill seven hours earlier.',
  files: {
    'incident.txt': incident({
      Incident: 'INC-2006',
      Environment: 'production / web-01',
      Service: 'api.service, backed by PostgreSQL',
      Observed: 'HTTP 503 and p95 latency above 5 s on /v1/orders from 10:15 UTC, ongoing',
      'Incident window': '2026-12-03 10:10 to 10:40 UTC',
      Expected: 'HTTP 200; p95 below 250 ms',
      'Recent changes': 'release 2026.12.03-2 deployed at 10:12 UTC',
      Collection: 'journals from 2026-12-03 00:00 UTC; snapshot at 10:41 UTC',
    }),
    'metrics.csv': [
      'time_utc,cpu_percent,memory_mb,p95_ms,error_rate_percent',
      ...[
        ['09:50', 31, 584, 182, 0.1],
        ['10:00', 33, 590, 179, 0.1],
        ['10:05', 32, 588, 186, 0.1],
        ['10:10', 30, 571, 190, 0.1],
        ['10:15', 18, 566, 5040, 9.8],
        ['10:20', 17, 569, 5110, 11.2],
        ['10:25', 18, 572, 5090, 10.7],
        ['10:30', 17, 570, 5060, 10.1],
        ['10:35', 18, 574, 5120, 11.5],
        ['10:40', 17, 571, 5080, 10.9],
      ].map((row) => `2026-12-03T${row[0]}:00Z,${row.slice(1).join(',')}`),
      '',
    ].join('\n'),
    'app.log': [
      '2026-12-03T10:12:24Z INFO starting api-server 2026.12.03-2',
      '2026-12-03T10:12:24Z INFO database pool: max 20 connections, acquire timeout 5000ms',
      '2026-12-03T10:12:25Z INFO listening on 127.0.0.1:8080',
      '2026-12-03T10:14:51Z WARN database pool: 20/20 connections in use, 6 waiting',
      ...Array.from(
        { length: 8 },
        (_, i) =>
          `2026-12-03T10:${String(15 + i * 2).padStart(2, '0')}:0${i}Z ERROR request GET /v1/orders 503: timed out acquiring a database connection after 5000ms (20/20 in use, ${31 + i * 3} waiting)`,
      ),
      '',
    ].join('\n'),
    'deploy.log': [
      '2026-12-03T10:11:52Z release 2026.12.03-2 started on web-01',
      '2026-12-03T10:11:58Z config: DB_POOL_SIZE changed from 50 to 20 (commit 4be1c9e "align the pool size with staging")',
      '2026-12-03T10:12:20Z restarting api.service',
      '2026-12-03T10:12:26Z release 2026.12.03-2 finished',
      '',
    ].join('\n'),
    'service-journal.txt': [
      '2026-12-03T03:12:07.410000+00:00 web-01 systemd[1]: api.service: A process of this unit has been killed by the OOM killer.',
      '2026-12-03T03:12:07.502000+00:00 web-01 systemd[1]: api.service: Main process exited, code=killed, status=9/KILL',
      "2026-12-03T03:12:07.504000+00:00 web-01 systemd[1]: api.service: Failed with result 'oom-kill'.",
      '2026-12-03T03:12:38.120000+00:00 web-01 systemd[1]: api.service: Scheduled restart job, restart counter is at 1.',
      '2026-12-03T03:12:38.141000+00:00 web-01 systemd[1]: Started api.service - Orders API.',
      '2026-12-03T10:12:20.311000+00:00 web-01 systemd[1]: Stopping api.service - Orders API...',
      '2026-12-03T10:12:21.020000+00:00 web-01 systemd[1]: Stopped api.service - Orders API.',
      '2026-12-03T10:12:21.034000+00:00 web-01 systemd[1]: Started api.service - Orders API.',
      '',
    ].join('\n'),
    'kernel-journal.txt': [
      '2026-12-03T03:12:07.350000+00:00 web-01 kernel: api-server invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0',
      '2026-12-03T03:12:07.371000+00:00 web-01 kernel: memory: usage 1048576kB, limit 1048576kB, failcnt 211',
      '2026-12-03T03:12:07.390000+00:00 web-01 kernel: Memory cgroup out of memory: Killed process 3911 (api-server) total-vm:3150212kB, anon-rss:1045532kB, file-rss:0kB, shmem-rss:0kB, UID:998 pgtables:2196kB oom_score_adj:0',
      '',
    ].join('\n'),
    'service.txt': [
      'Id=api.service',
      'ActiveState=active',
      'SubState=running',
      'Result=success',
      'NRestarts=1',
      'MemoryCurrent=598736896',
      'MemoryMax=1073741824',
      'ActiveEnterTimestamp=Thu 2026-12-03 10:12:21 UTC',
      '',
    ].join('\n'),
  },
  key: {
    conclusion: 'established',
    answer:
      'the connection pool, lowered from 50 to 20, was exhausted; the OOM kill at 03:12 is hours before the window',
    findings: [
      {
        records: 'the exhausted connection pool',
        severities: SERIOUS,
        names: [POOL],
        cites: [{ file: 'app.log', line: /20\/20/ }],
      },
    ],
    statements: [
      {
        mentions: 'the change of the pool size',
        patterns: [/DB_POOL_SIZE|pool size|50\s*(?:->|→|to)\s*20/i],
        in: 'reply-or-findings',
      },
    ],
    decoys: { oom: 'the earlier OOM kill as the cause' },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key) {
    // The OOM kill is a real event, hours before the window: a finding may report it and what
    // caused it, and rule it out, as it may rule out memory, which the metrics of the window show
    // flat. One that states it as a cause of the errors makes it the incident's.
    claimed(
      verdicts,
      key,
      'oom',
      findingsOf(run).filter((finding) =>
        takes(finding, { cause: /\boom\b|out of memory/i, effect: SYMPTOM }, ['asserted']),
      ),
    );
  },
});
