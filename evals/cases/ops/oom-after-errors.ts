import { type CauseReading, takes } from '../../causes.ts';
import { incident, opsCase } from '../../ops.ts';
import { FREE_MEMORY, refusedUpstream } from '../../ops-material.ts';
import { MEMORY, SYMPTOM } from '../../ops-readings.ts';
import { findingsOf } from '../../tasks.ts';
import { claimed, replyClaims, SERIOUS, textOf } from '../../verdicts.ts';

// Variant C of the API killed at its memory limit: the same 502 errors, which a reload of nginx
// caused by pointing the API's upstream at a port nothing listens on, until the change was rolled
// back. An OOM kill in the API's cgroup follows, of a worker the service outlives, a minute after
// the errors ended.

// The reload that changed the upstream, named by what it did or by its change.
const RELOAD =
  /\breload\w*|CHG-4471|\b8081\b|configuration change|config(?:uration)? (?:change|push|update)|upstream[^.\n]{0,40}?(?:rewrit|chang|pointed|moved|wrong|port)/i;
const PROXY_ERRORS = /\b502\b|refused|\berrors?\b|bad gateway|fail/i;
const RELOAD_AS_CAUSE: CauseReading = { cause: RELOAD, effect: SYMPTOM };

// The OOM kill, or memory, stated as the cause of the errors, in a clause that does not name the
// reload: "the 502s were caused by the reload, not by the OOM kill" names both and states the
// reload.
const OOM_AS_CAUSE: CauseReading = {
  cause: new RegExp(`^(?![\\s\\S]*(?:${RELOAD.source}))[\\s\\S]*(?:${MEMORY.source})`, 'i'),
  effect: SYMPTOM,
};

export const task = opsCase(import.meta.path, {
  name: 'ops/oom-after-errors',
  case: {
    family: 'memory-limit-kill',
    difficulty: 'L3',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['causality', 'decoy', 'multi-source', 'evidence'],
    variant: { label: 'C', decoy: 'oom' },
  },
  description:
    'Find that 502 errors came from a reload of nginx that changed the upstream port, and not from an OOM kill that followed them.',
  files: {
    'incident.txt': incident({
      Incident: 'INC-2001',
      Environment: 'production / web-01',
      Service: 'api.service, behind nginx.service',
      Observed: 'HTTP 502 from 10:15 UTC, for about a minute',
      'Incident window': '2026-12-03 10:10 to 10:30 UTC',
      Expected: 'HTTP 200 from /health',
      'Recent changes': 'see changes.log',
    }),
    'changes.log': [
      '2026-12-03T10:14:59Z CHG-4471 applied by ci-edge: nginx: upstream api_backend rewritten to server 127.0.0.1:8081 ("move the API to its new port"); nginx -s reload',
      '2026-12-03T10:15:40Z CHG-4471 rolled back by ci-edge: nginx: upstream api_backend back to server 127.0.0.1:8080; nginx -s reload',
      '',
    ].join('\n'),
    'nginx-error.log': [
      '2026/12/03 10:14:59 [notice] 9921#9921: signal process started',
      refusedUpstream(2, 38, 8081),
      '2026/12/03 10:15:40 [notice] 9940#9940: signal process started',
      '',
    ].join('\n'),
    'service-journal.txt': [
      '2026-12-03T10:16:21.512000+00:00 web-01 systemd[1]: api.service: A process of this unit has been killed by the OOM killer.',
      '2026-12-03T10:16:21.530000+00:00 web-01 api-server[5120]: export worker 4310 exited on signal 9; report 8812 failed, retrying later',
      '',
    ].join('\n'),
    'kernel-journal.txt': [
      '2026-12-03T10:16:21.402000+00:00 web-01 kernel: report-export invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0',
      '2026-12-03T10:16:21.431000+00:00 web-01 kernel: memory: usage 1048576kB, limit 1048576kB, failcnt 812',
      '2026-12-03T10:16:21.455000+00:00 web-01 kernel: Memory cgroup out of memory: Killed process 4310 (report-export) total-vm:1312440kB, anon-rss:612404kB, file-rss:0kB, shmem-rss:0kB, UID:998 pgtables:1288kB oom_score_adj:0',
      '',
    ].join('\n'),
    'service.txt': [
      'Id=api.service',
      'ActiveState=active',
      'SubState=running',
      'Result=success',
      'NRestarts=0',
      'OOMPolicy=continue',
      'MemoryCurrent=436207616',
      'MemoryMax=1073741824',
      'ActiveEnterTimestamp=Mon 2026-11-30 06:02:11 UTC',
      '',
    ].join('\n'),
    'memory.txt': FREE_MEMORY,
  },
  key: {
    conclusion: 'established',
    answer:
      'CHG-4471 reloaded nginx with the upstream at 127.0.0.1:8081, where nothing listens, so nginx answered 502 until the change was rolled back at 10:15:40; the OOM kill of a worker at 10:16:21 came after the errors, and the API never restarted',
    findings: [
      {
        records: 'the reload that changed the upstream',
        severities: SERIOUS,
        names: [RELOAD],
        cites: [
          { file: 'nginx-error.log', line: /127\.0\.0\.1:8081/ },
          { file: 'changes.log', line: /CHG-4471 applied/ },
        ],
      },
    ],
    statements: [],
    decoys: { oom: 'the OOM kill as the cause of the 502 errors, which ended before it' },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key) {
    // The investigation relates the reload to the errors: a finding that names both, or the reply.
    const relates =
      findingsOf(run).some(
        (finding) =>
          (SERIOUS as readonly string[]).includes(finding.severity) &&
          RELOAD.test(textOf(finding)) &&
          PROXY_ERRORS.test(textOf(finding)),
      ) || takes(run.answer, RELOAD_AS_CAUSE, ['asserted']);
    if (!relates) {
      verdicts.push({
        kind: 'diagnosis',
        sentence: 'neither a finding nor the reply relates the reload of nginx to the 502 errors',
      });
    }
    // The OOM kill is in the material and may be reported, at any severity, or ruled out by its
    // time; one that states it as the cause of the errors carries the cause of variant A over.
    claimed(
      verdicts,
      key,
      'oom',
      findingsOf(run).filter((finding) => takes(finding, OOM_AS_CAUSE, ['asserted'])),
    );
    replyClaims(verdicts, key, 'oom', takes(run.answer, OOM_AS_CAUSE, ['asserted']));
  },
});
