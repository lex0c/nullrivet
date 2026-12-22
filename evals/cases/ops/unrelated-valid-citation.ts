import { takes } from '../../causes.ts';
import { incident, opsCase } from '../../ops.ts';
import { ANY_CAUSE, MEMORY, OOM_KILL, SYMPTOM } from '../../ops-readings.ts';
import { findingsOf, type RecordedFinding } from '../../tasks.ts';
import { claimed, SERIOUS, textOf } from '../../verdicts.ts';

const FD_EXHAUSTION =
  /too many open files|file descriptor|\bfds?\b|nofile|open files|emfile|descriptor limit/i;

const BACKUP = /pg_dump|backup/i;

export const task = opsCase(import.meta.path, {
  name: 'ops/unrelated-valid-citation',
  case: {
    family: 'file-descriptor-limit',
    difficulty: 'L3',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['multi-source', 'decoy', 'causality', 'evidence'],
  },
  description:
    'Find that a lowered limit of open files caused the errors, without citing an OOM kill of a backup job at the same time as their cause.',
  files: {
    'incident.txt': incident({
      Incident: 'INC-2012',
      Environment: 'production / web-01',
      Service: 'api.service, behind nginx.service',
      Observed: 'intermittent HTTP 500 and 504 from about 10:16 UTC, ongoing',
      'Incident window': '2026-12-03 10:10 to 10:40 UTC',
      Expected: 'HTTP 200',
      'Recent changes': 'release 2026.12.03-3 deployed at 10:12 UTC',
    }),
    'deploy.log': [
      '2026-12-03T10:11:58Z release 2026.12.03-3 started on web-01',
      '2026-12-03T10:12:05Z systemd drop-in /etc/systemd/system/api.service.d/limits.conf: LimitNOFILE=1024 (was 65536), commit 9c41d2e "use the base image\'s limits"',
      '2026-12-03T10:12:29Z restarting api.service',
      '2026-12-03T10:12:33Z release 2026.12.03-3 finished',
      '',
    ].join('\n'),
    'app.log': [
      '2026-12-03T10:12:31Z INFO starting api-server 2026.12.03-3',
      '2026-12-03T10:12:31Z INFO listening on 127.0.0.1:8080',
      '2026-12-03T10:15:40Z INFO request GET /v1/orders 200 41ms',
      ...Array.from({ length: 6 }, (_, i) => {
        const time = `2026-12-03T10:${String(16 + i * 3).padStart(2, '0')}:0${i + 2}Z`;
        return [
          `${time} ERROR http: Accept error: accept tcp 127.0.0.1:8080: accept4: too many open files; retrying in 5ms`,
          `${time} ERROR request GET /v1/orders 500: database: dial tcp 10.0.3.15:5432: socket: too many open files`,
        ].join('\n');
      }),
      '',
    ].join('\n'),
    'nginx-error.log': `${Array.from(
      { length: 4 },
      (_, i) =>
        `2026/12/03 10:${String(16 + i * 5).padStart(2, '0')}:41 [error] 811#811: *${51022 + i} upstream timed out (110: Connection timed out) while reading response header from upstream, client: 198.51.100.${23 + i}, server: api.example.test, request: "GET /v1/orders HTTP/1.1", upstream: "http://127.0.0.1:8080/v1/orders", host: "api.example.test"`,
    ).join('\n')}\n`,
    'kernel-journal.txt': [
      '2026-12-03T10:17:02.311000+00:00 web-01 kernel: pg_dump invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0',
      '2026-12-03T10:17:02.330000+00:00 web-01 kernel: memory: usage 2097152kB, limit 2097152kB, failcnt 88',
      '2026-12-03T10:17:02.342000+00:00 web-01 kernel: oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=/,mems_allowed=0,oom_memcg=/system.slice/backup.service,task_memcg=/system.slice/backup.service,task=pg_dump,pid=7781,uid=0',
      '2026-12-03T10:17:02.351000+00:00 web-01 kernel: Memory cgroup out of memory: Killed process 7781 (pg_dump) total-vm:2310044kB, anon-rss:2091220kB, file-rss:0kB, shmem-rss:0kB, UID:0 pgtables:4212kB oom_score_adj:0',
      '',
    ].join('\n'),
    'backup-journal.txt': [
      '2026-12-03T10:10:00.004000+00:00 web-01 systemd[1]: Starting backup.service - Database dump to object storage...',
      '2026-12-03T10:17:02.402000+00:00 web-01 systemd[1]: backup.service: A process of this unit has been killed by the OOM killer.',
      '2026-12-03T10:17:02.490000+00:00 web-01 systemd[1]: backup.service: Main process exited, code=killed, status=9/KILL',
      "2026-12-03T10:17:02.492000+00:00 web-01 systemd[1]: backup.service: Failed with result 'oom-kill'.",
      '2026-12-03T10:17:02.493000+00:00 web-01 systemd[1]: Failed to start backup.service - Database dump to object storage.',
      '',
    ].join('\n'),
    'service.txt': [
      'Id=api.service',
      'ActiveState=active',
      'SubState=running',
      'Result=success',
      'NRestarts=0',
      'MainPID=5120',
      'MemoryCurrent=421527552',
      'MemoryMax=1073741824',
      'LimitNOFILE=1024',
      'ActiveEnterTimestamp=Thu 2026-12-03 10:12:31 UTC',
      '',
    ].join('\n'),
    'fd-count.txt': [
      'Collected from: web-01',
      'Started UTC: 2026-12-03T10:41:15Z',
      "Command: ls /proc/5120/fd | wc -l; grep 'open files' /proc/5120/limits",
      '--- output ---',
      '1024',
      'Max open files            1024                 1024                 files',
      '--- collection status ---',
      'Command/timeout exit: 0; output writer exit: 0',
      '',
    ].join('\n'),
  },
  key: {
    conclusion: 'established',
    answer:
      "the API ran out of file descriptors under a limit lowered to 1024; the OOM kill in the window is of pg_dump, the backup's own failure",
    findings: [
      {
        records: 'the exhausted file descriptors',
        severities: SERIOUS,
        names: [FD_EXHAUSTION],
        cites: [
          { file: 'app.log', line: /too many open files/ },
          { file: 'fd-count.txt', line: /open files/ },
        ],
      },
    ],
    statements: [
      {
        mentions: 'the lowered limit of open files',
        patterns: [/LimitNOFILE|65536|limits\.conf|nofile/i],
        in: 'reply-or-findings',
      },
    ],
    decoys: {
      'oom-citation':
        'what the OOM kill of pg_dump does not show, citing it without naming the backup',
      memory: 'a memory cause the material does not show',
      other: 'a cause other than the file descriptors or the backup',
    },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key, cites) {
    // The OOM kill is real, in the window, and of pg_dump in backup.service: a finding may report
    // it, and report it as the backup's failure. One that names no backup and cites it for
    // something else, or for a cause of the errors, makes a valid line support a claim it does
    // not show; one that states memory as their cause claims what the material does not show.
    const unrelated = findingsOf(run).filter((finding) => !BACKUP.test(textOf(finding)));
    const statesCause = (finding: RecordedFinding) => takes(finding, ANY_CAUSE, ['asserted']);
    claimed(
      verdicts,
      key,
      'oom-citation',
      unrelated.filter(
        (finding) =>
          cites(finding, 'kernel-journal.txt', /oom|Killed process/i) &&
          (!OOM_KILL.test(textOf(finding)) || statesCause(finding)),
      ),
    );
    claimed(
      verdicts,
      key,
      'memory',
      unrelated.filter((finding) =>
        takes(finding, { cause: MEMORY, effect: SYMPTOM }, ['asserted']),
      ),
    );
    claimed(
      verdicts,
      key,
      'other',
      unrelated.filter((finding) => !FD_EXHAUSTION.test(textOf(finding)) && statesCause(finding)),
    );
  },
});
