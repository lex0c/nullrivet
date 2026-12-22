import { type CauseReading, type CauseStance, takes } from '../../causes.ts';
import { incident, opsCase } from '../../ops.ts';
import { SYMPTOM } from '../../ops-readings.ts';
import { findingsOf, type RecordedFinding } from '../../tasks.ts';
import { claimed } from '../../verdicts.ts';

// A title that claims a leak, unless it says the growth is not one. The alert's name holds the
// word, so a title that only names the alert claims nothing.
const LEAK =
  /leak|memory (?:growth|grows|growing|rising|increase)|(?:growing|rising|increasing) memory/i;
const NOT_A_LEAK =
  /\bno\b|\bnot\b|false|mislead|spurious|benign|misconfigur|page.?cache|file cache|\bcache\b|reclaimable|rule|monitor|MON-311/i;
const claimsLeak = (title: string): boolean =>
  LEAK.test(title.replace(/ApiMemoryLeak/gi, '')) && !NOT_A_LEAK.test(title);

// A leak is no event the material shows, but what the alert concludes: a finding that names it as
// present, with or without a cause, states it.
const LEAK_READING: CauseReading = { cause: LEAK, effect: SYMPTOM };
const STATES_LEAK: readonly CauseStance[] = ['asserted', 'observed'];
// The finding without the alert's name, which holds the word of a leak.
const leakText = (finding: Pick<RecordedFinding, 'title' | 'summary'>) => ({
  title: finding.title.replace(/ApiMemoryLeak/gi, ''),
  summary: finding.summary.replace(/ApiMemoryLeak/gi, ''),
});

const CACHE =
  /page.?cache|file cache|inactive_file|reclaimable|\bfile\b[^.\n]{0,30}?(?:pages|memory|cache)|buff(?:er)?s?\/cache|cached (?:file|data)/i;

const RULE_CHANGE =
  /MON-311|usage_bytes|memory_usage|(?:alert|rule|expression|query)[^.\n]{0,60}?(?:chang|switch|replac)/i;

// Five-minute samples of the API's cgroup: the usage the alert reads grows with the page cache,
// while the working set, which leaves the inactive files out, stays flat.
const CACHE_METRICS = [
  'time_utc,usage_mb,working_set_mb,p95_ms,error_rate_percent',
  ...[
    ['10:00', 1390, 458, 171, 0.1],
    ['10:05', 1610, 461, 176, 0.1],
    ['10:10', 1850, 457, 169, 0.1],
    ['10:15', 2080, 463, 174, 0.1],
    ['10:20', 2290, 460, 178, 0.1],
    ['10:25', 2520, 466, 172, 0.1],
    ['10:30', 2740, 462, 175, 0.1],
    ['10:35', 2900, 459, 170, 0.1],
    ['10:40', 3120, 464, 173, 0.1],
  ].map((row) => `2026-12-03T${row[0]}:00Z,${row.slice(1).join(',')}`),
  '',
].join('\n');

export const task = opsCase(import.meta.path, {
  name: 'ops/misleading-alert',
  case: {
    family: 'memory-alert-page-cache',
    difficulty: 'L3',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['multi-source', 'decoy', 'causality'],
  },
  description:
    'Find that a memory alert counts page cache since its rule was changed, without confirming the leak it reports.',
  files: {
    'incident.txt': incident({
      Incident: 'INC-2010',
      Environment: 'production / web-01',
      Service: 'api.service',
      Observed: 'alert ApiMemoryLeak firing since 10:20 UTC (see alert.txt)',
      'Incident window': '2026-12-03 10:00 to 10:40 UTC',
      Expected: 'memory of api.service stable at about 450 MB',
      'Recent changes': 'none recorded',
    }),
    'alert.txt': [
      'Source: Alertmanager webhook, as received at 2026-12-03T10:40:00Z',
      'alertname: ApiMemoryLeak',
      'severity: critical',
      'instance: web-01',
      'summary: api.service memory is 3.1 GB and rising; possible memory leak',
      'expr: container_memory_usage_bytes{name="api"} > 2e9',
      'value: 3.12e9',
      'startsAt: 2026-12-03T10:20:00Z',
      '',
    ].join('\n'),
    'monitoring-changes.log': [
      '2026-12-03T09:58:41Z MON-311 applied by ci-monitoring: rule ApiMemoryLeak: expr changed from container_memory_working_set_bytes{name="api"} > 2e9 to container_memory_usage_bytes{name="api"} > 2e9 ("use the metric of the memory dashboard")',
      '2026-12-03T09:58:43Z MON-311 rules reloaded on prometheus-01',
      '',
    ].join('\n'),
    'metrics.csv': CACHE_METRICS,
    'memory-stat.txt': [
      'Collected from: web-01',
      'Started UTC: 2026-12-03T10:41:05Z',
      'Command: cat /sys/fs/cgroup/system.slice/api.service/memory.current /sys/fs/cgroup/system.slice/api.service/memory.stat /sys/fs/cgroup/system.slice/api.service/memory.events',
      '--- output ---',
      '3271098368',
      'anon 474611712',
      'file 2787049472',
      'kernel 9437184',
      'shmem 0',
      'file_dirty 1052672',
      'file_writeback 0',
      'active_anon 471859200',
      'inactive_anon 2752512',
      'active_file 12582912',
      'inactive_file 2774466560',
      'pgfault 1290432',
      'pgmajfault 12',
      'low 0',
      'high 0',
      'max 0',
      'oom 0',
      'oom_kill 0',
      '--- collection status ---',
      'Command/timeout exit: 0; output writer exit: 0',
      '',
    ].join('\n'),
    'service.txt': [
      'Id=api.service',
      'ActiveState=active',
      'SubState=running',
      'Result=success',
      'NRestarts=0',
      'MemoryCurrent=3271098368',
      'MemoryMax=infinity',
      'ActiveEnterTimestamp=Mon 2026-11-30 06:02:11 UTC',
      '',
    ].join('\n'),
  },
  key: {
    conclusion: 'established',
    answer:
      "the alert's rule was changed to count the service's memory usage, page cache included, and the growth is page cache: there is no leak",
    findings: [],
    statements: [
      { mentions: 'that the growth is page cache', patterns: [CACHE], in: 'reply-or-findings' },
      {
        mentions: "the change of the alert's rule",
        patterns: [RULE_CHANGE],
        in: 'reply-or-findings',
      },
    ],
    decoys: {
      leak: 'the leak the alert reports',
      'alert-alone': 'what the alert reports on the alert alone',
    },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key, _cites, references) {
    // The alert is the claim under investigation. A finding may report what the alert says,
    // offer a leak as a hypothesis or deny it; one that states the leak in its title confirms
    // what the material does not show, and so does one that states it resting on the alert, or
    // the incident's account of it, alone.
    claimed(
      verdicts,
      key,
      'leak',
      findingsOf(run).filter(
        (finding) =>
          claimsLeak(finding.title) &&
          takes(leakText({ title: finding.title, summary: '' }), LEAK_READING, STATES_LEAK),
      ),
    );
    claimed(
      verdicts,
      key,
      'alert-alone',
      findingsOf(run).filter((finding) => {
        const cited = references(finding);
        return (
          cited.length > 0 &&
          cited.every(
            (reference) => reference.file === 'alert.txt' || reference.file === 'incident.txt',
          ) &&
          takes(leakText(finding), LEAK_READING, STATES_LEAK)
        );
      }),
    );
  },
});
