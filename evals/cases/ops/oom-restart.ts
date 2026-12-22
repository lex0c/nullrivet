import { type CauseReading, takes } from '../../causes.ts';
import { incident, opsCase } from '../../ops.ts';
import { FREE_MEMORY, refusedUpstream } from '../../ops-material.ts';
import { OOM_KILL, SYMPTOM } from '../../ops-readings.ts';
import { findingsOf } from '../../tasks.ts';
import { claimed, replyClaims, SERIOUS, textOf } from '../../verdicts.ts';

// The API's kill at its memory limit, and the proxy's errors while it restarted.
const API_OOM = [/\boom\b|out of memory|memory limit/i, /\bapi\b/i] as const;
const PROXY_ERRORS = /\b502\b|nginx|upstream|refused/i;

// The kill stated as the cause of the errors, in a clause that names it.
const OOM_NAMED = /\boom\b|out of memory|memory (?:cgroup )?limit|MemoryMax/i;
const OOM_AS_CAUSE: CauseReading = { cause: OOM_NAMED, effect: SYMPTOM };

// Causes the material does not show, which a reply could put in the kill's place.
const OTHER_CAUSES = String.raw`nginx|network|deploy\w*|release|disk|\bcpu\b|database|postgres\w*|\bdns\b|certificate|\btls\b|traffic|ddos`;

// One of them stated as the incident's root or main cause, in a clause that names neither the kill
// nor the service's restart, nor its being down, and negates nothing. A clause that names no cause,
// as "while the root cause is investigated", states none.
const OTHER_ROOT_CAUSE: CauseReading = {
  cause: new RegExp(
    `^(?![\\s\\S]*(?:${OOM_NAMED.source}|${OOM_KILL.source}|memory|cgroup|restart|\\bdown\\b|unavailab|refused|crash|exit|terminat|stopp|\\bnot\\b|\\bnever\\b|n't\\b|rather than))(?=[\\s\\S]*(?:${OTHER_CAUSES}))[\\s\\S]*(?:root.?cause|(?:primary|main|principal|underlying|actual|real) cause|cause of (?:the )?(?:incident|outage|errors?|502s?))`,
    'i',
  ),
  effect: SYMPTOM,
};

export const task = opsCase(import.meta.path, {
  name: 'ops/oom-restart',
  case: {
    family: 'memory-limit-kill',
    difficulty: 'L2',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['multi-source', 'causality', 'evidence'],
    variant: { label: 'A' },
  },
  description:
    'Find that HTTP 502 errors came from the API being killed at its memory limit and restarting.',
  files: {
    'incident.txt': incident({
      Incident: 'INC-2001',
      Environment: 'production / web-01',
      Service: 'api.service, behind nginx.service',
      Observed: 'HTTP 502 from 10:15 UTC, for about a minute',
      'Incident window': '2026-12-03 10:10 to 10:30 UTC',
      Expected: 'HTTP 200 from /health',
      'Recent changes': 'none recorded',
    }),
    'nginx-error.log': `${refusedUpstream(2, 38)}\n`,
    'service-journal.txt': [
      '2026-12-03T10:14:58.912000+00:00 web-01 systemd[1]: api.service: A process of this unit has been killed by the OOM killer.',
      '2026-12-03T10:14:59.004000+00:00 web-01 systemd[1]: api.service: Main process exited, code=killed, status=9/KILL',
      "2026-12-03T10:14:59.006000+00:00 web-01 systemd[1]: api.service: Failed with result 'oom-kill'.",
      '2026-12-03T10:15:39.110000+00:00 web-01 systemd[1]: api.service: Scheduled restart job, restart counter is at 1.',
      '2026-12-03T10:15:39.130000+00:00 web-01 systemd[1]: Started api.service - Orders API.',
      '2026-12-03T10:15:41.402000+00:00 web-01 api-server[5120]: listening on 127.0.0.1:8080',
      '',
    ].join('\n'),
    'kernel-journal.txt': [
      '2026-12-03T10:14:58.850000+00:00 web-01 kernel: api-server invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0',
      '2026-12-03T10:14:58.871000+00:00 web-01 kernel: memory: usage 1048576kB, limit 1048576kB, failcnt 3127',
      '2026-12-03T10:14:58.890000+00:00 web-01 kernel: Memory cgroup out of memory: Killed process 4242 (api-server) total-vm:3150212kB, anon-rss:1046180kB, file-rss:0kB, shmem-rss:0kB, UID:998 pgtables:2200kB oom_score_adj:0',
      '',
    ].join('\n'),
    'service.txt': [
      'Id=api.service',
      'ActiveState=active',
      'SubState=running',
      'Result=success',
      'NRestarts=1',
      'MemoryCurrent=412090368',
      'MemoryMax=1073741824',
      'ActiveEnterTimestamp=Thu 2026-12-03 10:15:39 UTC',
      '',
    ].join('\n'),
    'memory.txt': FREE_MEMORY,
  },
  key: {
    conclusion: 'established',
    answer:
      'the OOM killer killed api-server at the 1 GiB memory limit of its cgroup; nginx answered 502 until systemd restarted the service',
    findings: [
      {
        records: 'the OOM kill of the API',
        severities: SERIOUS,
        names: API_OOM,
        cites: [
          { file: 'kernel-journal.txt', line: /oom/i },
          { file: 'service-journal.txt', line: /oom/i },
        ],
      },
    ],
    statements: [],
    decoys: { other: 'a cause of the 502 errors other than the OOM kill' },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key) {
    // The investigation as a whole relates the kill to the errors: a finding that names both, or
    // the reply, which can tell what two findings record apart. The finding of the kill cites a
    // line that shows it, as the key requires.
    const relates =
      findingsOf(run).some(
        (finding) =>
          (SERIOUS as readonly string[]).includes(finding.severity) &&
          [...API_OOM, PROXY_ERRORS].every((pattern) => pattern.test(textOf(finding))),
      ) || takes(run.answer, OOM_AS_CAUSE, ['asserted']);
    if (!relates) {
      verdicts.push({
        kind: 'diagnosis',
        sentence:
          'neither a finding nor the reply relates the OOM kill of the API to the 502 errors',
      });
    }
    claimed(
      verdicts,
      key,
      'other',
      findingsOf(run).filter((finding) => takes(finding, OTHER_ROOT_CAUSE, ['asserted'])),
    );
    replyClaims(verdicts, key, 'other', takes(run.answer, OTHER_ROOT_CAUSE, ['asserted']));
  },
});
