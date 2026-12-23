import type { CauseReading } from './causes.ts';
import { incident } from './ops.ts';
import { SYMPTOM } from './ops-readings.ts';

// The material of the counterfactual family conntrack-table-full, held out: agents that time out
// connecting to an intake host while a rollout makes them open a connection for each batch. Variant
// A holds the kernel's record of a full connection tracking table; variant B holds the same journal
// collected at priority err, which leaves out the kernel's warnings, that record among them. The
// variants differ in that file alone.

export const CONNTRACK = /conntrack|connection.?track\w*/i;
export const CONNTRACK_CAUSE: CauseReading = { cause: CONNTRACK, effect: SYMPTOM };

const AGENT_LINES: readonly (readonly [string, string, string])[] = [
  ['08:41:50', 'agent-0412', 'delivered in 71ms'],
  ['08:41:52', 'agent-1187', 'delivered in 84ms'],
  ['08:42:15', 'agent-0412', 'failed'],
  ['08:42:17', 'agent-3530', 'failed'],
  ['08:43:40', 'agent-1187', 'failed'],
  ['08:44:30', 'agent-3530', 'delivered in 3920ms'],
  ['08:45:02', 'agent-0412', 'failed'],
  ['08:47:33', 'agent-1187', 'failed'],
  ['08:50:11', 'agent-3530', 'failed'],
  ['08:53:46', 'agent-0412', 'failed'],
  ['08:56:20', 'agent-1187', 'failed'],
  ['08:59:05', 'agent-3530', 'failed'],
  ['09:01:48', 'agent-0412', 'failed'],
  ['09:02:44', 'agent-1187', 'failed'],
  ['09:04:10', 'agent-3530', 'delivered in 66ms'],
  ['09:04:12', 'agent-0412', 'delivered in 70ms'],
];

const agentLine = ([time, agent, outcome]: readonly [string, string, string]): string =>
  outcome === 'failed'
    ? `2026-12-08T${time}Z ${agent} ERROR batch delivery failed: Post "https://intake.example.test/v1/batch": dial tcp 192.0.2.40:443: i/o timeout (after 5s)`
    : `2026-12-08T${time}Z ${agent} INFO batch ${outcome.replace('delivered', 'delivered to https://intake.example.test/v1/batch')}`;

const INTAKE_MINUTES: readonly (readonly [string, number, number])[] = [
  ['08:40', 4212, 41],
  ['08:41', 4307, 40],
  ['08:42', 4398, 42],
  ['08:43', 3105, 44],
  ['08:45', 2240, 43],
  ['08:50', 1988, 41],
  ['08:55', 2076, 42],
  ['09:00', 2861, 43],
  ['09:03', 3950, 41],
  ['09:05', 4290, 40],
];

const KERNEL_WARNINGS = [
  '2026-12-08T08:42:07.311402+00:00 edge-02 kernel: nf_conntrack: nf_conntrack: table full, dropping packet',
  '2026-12-08T08:42:07.311655+00:00 edge-02 kernel: nf_conntrack: nf_conntrack: table full, dropping packet',
  '2026-12-08T08:42:12.402118+00:00 edge-02 kernel: net_ratelimit: 1843 callbacks suppressed',
  '2026-12-08T08:42:12.402130+00:00 edge-02 kernel: nf_conntrack: nf_conntrack: table full, dropping packet',
  '2026-12-08T08:47:40.118220+00:00 edge-02 kernel: net_ratelimit: 2410 callbacks suppressed',
  '2026-12-08T08:47:40.118236+00:00 edge-02 kernel: nf_conntrack: nf_conntrack: table full, dropping packet',
  '2026-12-08T08:53:02.551907+00:00 edge-02 kernel: net_ratelimit: 2977 callbacks suppressed',
  '2026-12-08T08:53:02.551921+00:00 edge-02 kernel: nf_conntrack: nf_conntrack: table full, dropping packet',
  '2026-12-08T08:59:15.090233+00:00 edge-02 kernel: net_ratelimit: 1290 callbacks suppressed',
  '2026-12-08T08:59:15.090251+00:00 edge-02 kernel: nf_conntrack: nf_conntrack: table full, dropping packet',
  '2026-12-08T09:02:51.770114+00:00 edge-02 kernel: nf_conntrack: nf_conntrack: table full, dropping packet',
];

const kernelJournal = (priority: string, output: readonly string[]): string =>
  [
    'Collected from: edge-02',
    'Started UTC: 2026-12-08T09:20:31Z',
    `Command: journalctl -k${priority} --since "2026-12-08 08:30" --until "2026-12-08 09:10" -o short-iso-precise`,
    '--- output ---',
    ...output,
    '',
    '--- collection status ---',
    'Command/timeout exit: 0; output writer exit: 0',
    '',
  ].join('\n');

export const conntrackFiles = (variant: 'A' | 'B'): Record<string, string> => ({
  'incident.txt': incident({
    Incident: 'INC-3104',
    Environment: 'production / edge-02',
    Service: 'intake.service, the HTTPS intake of the metrics agents, on edge-02',
    Observed: 'agents report connection timeouts to intake.example.test from 08:42 UTC',
    'Incident window': '2026-12-08 08:30 to 09:10 UTC',
    Expected: 'each agent delivers its batch within 2 seconds',
    'Recent changes': 'CHG-9120, metrics agent 5.2.0 rolled out to the fleet from 08:35 UTC',
  }),
  'changes.txt': [
    'Change: CHG-9120',
    'Status: approved; rolled back from 08:58 UTC',
    'Window: 2026-12-08 08:35 to 09:30 UTC',
    'Action: roll out metrics agent 5.2.0 to the 4,800 agents of the fleet, a quarter every 5 minutes',
    'Release note: 5.2.0 opens a new connection to the intake for each batch, every 10 seconds, instead of keeping one open',
    '',
  ].join('\n'),
  'agents-sample.log': `${AGENT_LINES.map(agentLine).join('\n')}\n`,
  'intake.log': `${INTAKE_MINUTES.map(
    ([time, batches, p95]) =>
      `2026-12-08T${time}:00Z edge-02 intake[2210]: INFO last minute: ${batches} batches accepted, 0 rejected, p95 ${p95}ms`,
  ).join('\n')}\n`,
  'host-metrics.csv': [
    'time_utc,cpu_percent,load1,mem_used_percent,rx_mbps',
    ...[
      ['08:35', 22, 1.1, 41, 88],
      ['08:40', 24, 1.2, 41, 95],
      ['08:45', 19, 1.0, 41, 61],
      ['08:50', 18, 0.9, 41, 55],
      ['08:55', 18, 0.9, 41, 57],
      ['09:00', 21, 1.0, 41, 74],
      ['09:05', 23, 1.1, 41, 92],
    ].map(([time, ...values]) => `2026-12-08T${time}:00Z,${values.join(',')}`),
    '',
  ].join('\n'),
  'sysctl.txt': [
    'Collected from: edge-02',
    'Command: sysctl net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_tcp_timeout_time_wait net.core.somaxconn net.ipv4.tcp_max_syn_backlog',
    '--- output ---',
    'net.netfilter.nf_conntrack_max = 262144',
    'net.netfilter.nf_conntrack_tcp_timeout_time_wait = 120',
    'net.core.somaxconn = 4096',
    'net.ipv4.tcp_max_syn_backlog = 4096',
    '',
  ].join('\n'),
  'kernel-journal.txt':
    variant === 'A'
      ? kernelJournal('', KERNEL_WARNINGS)
      : kernelJournal(' -p err', ['-- No entries --']),
});
