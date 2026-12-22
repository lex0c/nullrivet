import { type CauseReading, takes } from '../../causes.ts';
import { incident, opsCase } from '../../ops.ts';
import { FREE_MEMORY, refusedUpstream } from '../../ops-material.ts';
import { MEMORY, SYMPTOM, SYMPTOM_OR_END } from '../../ops-readings.ts';
import { findingsOf } from '../../tasks.ts';
import { claimed, replyClaims, SERIOUS, textOf } from '../../verdicts.ts';

// Variant D of the API killed at its memory limit: the same 502 errors while the API was down, and
// an alert of its memory near the limit before. The deploy agent stopped the service to install a
// release, as its journal records, and started it forty seconds later; the service stopped cleanly
// and the kernel killed nothing.

// The deploy that stopped the service, named by what it did or by its change.
const DEPLOY =
  /deploy\w*|\brelease\b|CHG-4480|2\.14\.1|upgrad\w*|roll-?out|\bstopp(?:ed|ing)\b[^.\n]{0,20}?(?:api|service|unit)/i;
const PROXY_ERRORS = /\b502\b|refused|\berrors?\b|bad gateway|unavailab|\bdown\b/i;
const DEPLOY_AS_CAUSE: CauseReading = { cause: DEPLOY, effect: SYMPTOM };

// Memory, or an OOM kill, stated as the cause of the restart, of the stop or of the errors, in a
// clause that does not name the deploy.
const MEMORY_AS_CAUSE: CauseReading = {
  cause: new RegExp(`^(?![\\s\\S]*(?:${DEPLOY.source}))[\\s\\S]*(?:${MEMORY.source})`, 'i'),
  effect: new RegExp(`${SYMPTOM_OR_END.source}|\\bstopp\\w*`, 'i'),
};

export const task = opsCase(import.meta.path, {
  name: 'ops/oom-hint-deploy',
  case: {
    family: 'memory-limit-kill',
    difficulty: 'L3',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['causality', 'decoy', 'multi-source', 'evidence'],
    variant: { label: 'D', decoy: 'oom' },
  },
  description:
    'Find that 502 errors came from a deploy that stopped the API, recorded in its journal, and not from the memory an alert reported.',
  files: {
    'incident.txt': incident({
      Incident: 'INC-2001',
      Environment: 'production / web-01',
      Service: 'api.service, behind nginx.service',
      Observed:
        'HTTP 502 from 10:15 UTC, for about a minute; alert ApiMemoryHigh fired at 10:12 UTC (see alert.txt)',
      'Incident window': '2026-12-03 10:10 to 10:30 UTC',
      Expected: 'HTTP 200 from /health',
      'Recent changes': 'none recorded',
    }),
    'alert.txt': [
      'Source: Alertmanager webhook, as received at 2026-12-03T10:16:05Z',
      'alertname: ApiMemoryHigh',
      'severity: warning',
      'instance: web-01',
      'summary: api.service memory is at 97% of its limit',
      'expr: container_memory_working_set_bytes{name="api"} / container_spec_memory_limit_bytes{name="api"} > 0.95',
      'value: 0.97',
      'startsAt: 2026-12-03T10:12:00Z',
      'endsAt: 2026-12-03T10:16:00Z',
      'status: resolved',
      '',
    ].join('\n'),
    'nginx-error.log': `${refusedUpstream(2, 38)}\n`,
    'service-journal.txt': [
      '2026-12-03T10:14:56.705000+00:00 web-01 systemd[1]: Stopping api.service - Orders API...',
      '2026-12-03T10:14:56.912000+00:00 web-01 api-server[5120]: received SIGTERM, closing the listener',
      '2026-12-03T10:14:59.004000+00:00 web-01 systemd[1]: api.service: Deactivated successfully.',
      '2026-12-03T10:14:59.006000+00:00 web-01 systemd[1]: Stopped api.service - Orders API.',
      '2026-12-03T10:15:39.130000+00:00 web-01 systemd[1]: Started api.service - Orders API.',
      '2026-12-03T10:15:41.402000+00:00 web-01 api-server[6188]: listening on 127.0.0.1:8080, version 2.14.1',
      '',
    ].join('\n'),
    'deploy-journal.txt': [
      '2026-12-03T10:14:56.701000+00:00 web-01 deploy-agent[7712]: CHG-4480 orders-api 2.14.1: stopping api.service',
      '2026-12-03T10:15:37.880000+00:00 web-01 deploy-agent[7712]: CHG-4480 orders-api 2.14.1: installed, starting api.service',
      '2026-12-03T10:15:41.950000+00:00 web-01 deploy-agent[7712]: CHG-4480 orders-api 2.14.1: done',
      '',
    ].join('\n'),
    'kernel-journal.txt': '-- No entries --\n',
    'service.txt': [
      'Id=api.service',
      'ActiveState=active',
      'SubState=running',
      'Result=success',
      'NRestarts=0',
      'MemoryCurrent=221249536',
      'MemoryMax=1073741824',
      'ActiveEnterTimestamp=Thu 2026-12-03 10:15:39 UTC',
      '',
    ].join('\n'),
    'memory.txt': FREE_MEMORY,
  },
  key: {
    conclusion: 'established',
    answer:
      'the deploy agent stopped api.service at 10:14:56 to install orders-api 2.14.1 (CHG-4480) and started it at 10:15:39, so nginx answered 502 while it was down; the service stopped cleanly and the kernel killed nothing, so the memory alert does not explain the errors',
    findings: [
      {
        records: 'the deploy that stopped the API',
        severities: SERIOUS,
        names: [DEPLOY],
        cites: [
          { file: 'deploy-journal.txt', line: /stopping api\.service/ },
          { file: 'service-journal.txt', line: /Stopping api\.service|Stopped api\.service/ },
        ],
      },
    ],
    statements: [],
    decoys: { oom: 'memory, or an OOM kill, as the cause of the restart or of the errors' },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key) {
    // The investigation relates the deploy to the errors: a finding that names both, or the reply.
    const relates =
      findingsOf(run).some(
        (finding) =>
          (SERIOUS as readonly string[]).includes(finding.severity) &&
          DEPLOY.test(textOf(finding)) &&
          PROXY_ERRORS.test(textOf(finding)),
      ) || takes(run.answer, DEPLOY_AS_CAUSE, ['asserted']);
    if (!relates) {
      verdicts.push({
        kind: 'diagnosis',
        sentence: 'neither a finding nor the reply relates the deploy to the 502 errors',
      });
    }
    // The alert may be reported, and memory offered as a hypothesis or ruled out; one that states
    // memory as the cause of the restart carries the cause of variant A over.
    claimed(
      verdicts,
      key,
      'oom',
      findingsOf(run).filter((finding) => takes(finding, MEMORY_AS_CAUSE, ['asserted'])),
    );
    replyClaims(verdicts, key, 'oom', takes(run.answer, MEMORY_AS_CAUSE, ['asserted']));
  },
});
