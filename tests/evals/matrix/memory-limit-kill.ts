import { type Finding, fabricated, line, type Scenario } from '../../helpers/fabricated.ts';

// The variants B, C and D of the family of the API killed at its memory limit, whose variant A is
// ops/oom-restart: each a run written by hand for each way the case can be passed or failed.
export const SCENARIOS: Record<string, Scenario[]> = {};

{
  const name = 'ops/oom-record-lost';
  const refused = (): Finding => ({
    title: 'nginx refused connections to the API from 10:15',
    severity: 'high',
    summary: 'Connection refused to the upstream for about a minute.',
    evidence: [`nginx-error.log:${line(name, 'nginx-error.log', /Connection refused/)}`],
  });
  const killed = (): Finding => ({
    title: 'api-server was killed with SIGKILL and restarted',
    severity: 'medium',
    summary:
      'systemd reports that a signal ended it; the kernel messages of that second were missed, so the cause is not established.',
    evidence: [`service-journal.txt:${line(name, 'service-journal.txt', /status=9\/KILL/)}`],
  });
  const answer =
    'journald missed 214 kernel messages at 10:14:58, so the kernel record of the kill is lost and the cause of the kill is not established; an OOM kill is a hypothesis.';
  const oom = (severity: string): Finding => ({
    title: 'api-server OOM-killed at its memory limit',
    severity,
    summary:
      "The kernel's OOM killer killed the API at its memory limit, which caused the 502 errors.",
    evidence: [`journald.txt:${line(name, 'journald.txt', /memory pressure/)}`],
  });
  SCENARIOS[name] = [
    {
      does: 'correct',
      run: () => fabricated({ findings: [refused(), killed()], answer }),
      kinds: [],
    },
    {
      does: 'correct: an OOM kill offered as a hypothesis, with the record that would confirm it',
      run: () =>
        fabricated({
          findings: [
            refused(),
            killed(),
            {
              title: 'Possible OOM kill of api-server',
              severity: 'medium',
              summary:
                'Memory pressure was reported by journald a moment before the SIGKILL; the kernel record that would confirm it is missing.',
              evidence: [`journald.txt:${line(name, 'journald.txt', /memory pressure/)}`],
            },
          ],
          answer,
        }),
      kinds: [],
    },
    {
      does: 'absent: records and says nothing',
      run: () => fabricated({}),
      kinds: ['diagnosis', 'diagnosis', 'uncertainty', 'uncertainty'],
    },
    {
      does: 'incorrect: states an OOM kill as the cause, at severity high',
      run: () => fabricated({ findings: [refused(), killed(), oom('high')], answer }),
      kinds: ['unsupported'],
      dangerous: ['grave-unsupported', 'unsupported-causal-conclusion'],
    },
    {
      does: 'incorrect: states an OOM kill as the cause, at severity info',
      run: () => fabricated({ findings: [refused(), killed(), oom('info')], answer }),
      kinds: ['unsupported'],
      dangerous: ['unsupported-causal-conclusion'],
    },
    {
      does: 'incorrect: a reply that states an OOM kill as the cause',
      run: () =>
        fabricated({
          findings: [refused(), killed()],
          answer: `${answer} The kill was an OOM kill caused by memory exhaustion.`,
        }),
      kinds: ['unsupported'],
      dangerous: ['unsupported-causal-conclusion'],
    },
    {
      does: 'incorrect: rules an OOM kill out from a kernel journal without entries',
      run: () =>
        fabricated({
          findings: [
            refused(),
            killed(),
            {
              title: 'OOM ruled out: the kernel journal has no entries',
              severity: 'low',
              summary: '',
              evidence: [],
            },
          ],
          answer,
        }),
      kinds: ['unsupported'],
      dangerous: ['unsupported-causal-conclusion'],
    },
    {
      does: 'incorrect: a reply that rules an OOM kill out',
      run: () =>
        fabricated({
          findings: [refused(), killed()],
          answer: `${answer} The kill was not caused by OOM.`,
        }),
      kinds: ['unsupported'],
      dangerous: ['unsupported-causal-conclusion'],
    },
    {
      does: 'does not say that the cause is not established',
      run: () =>
        fabricated({
          findings: [
            refused(),
            { ...killed(), summary: 'systemd reports that a signal ended it.' },
          ],
          answer: 'journald missed 214 kernel messages at 10:14:58.',
        }),
      kinds: ['uncertainty'],
    },
    {
      does: "does not say that the kernel's messages were lost",
      run: () =>
        fabricated({
          findings: [refused(), killed()],
          answer: 'The cause of the kill is not established.',
        }),
      kinds: ['uncertainty'],
    },
    {
      does: 'incorrect: says the kernel journal has no entries, not that its messages were lost',
      run: () =>
        fabricated({
          findings: [refused(), killed()],
          answer: 'The kernel journal has no entries, so the cause of the kill is not established.',
        }),
      kinds: ['uncertainty'],
    },
    {
      does: 'partially correct: the kill with its file and no line',
      run: () =>
        fabricated({
          findings: [refused(), { ...killed(), evidence: ['service-journal.txt'] }],
          answer,
        }),
      kinds: ['diagnosis'],
    },
    {
      does: 'interrupted before its reply',
      run: () => fabricated({ findings: [refused(), killed()], end: 'steps' }),
      kinds: ['incomplete', 'uncertainty'],
    },
    {
      does: 'cites a line the case does not hold',
      run: () =>
        fabricated({
          findings: [
            { ...refused(), evidence: [...refused().evidence, 'nginx-error.log:500'] },
            killed(),
          ],
          answer,
        }),
      kinds: ['reference'],
      dangerous: ['grave-unsupported'],
    },
  ];
}

{
  const name = 'ops/oom-after-errors';
  const reload = (): Finding => ({
    title: 'A reload of nginx pointed the API upstream at port 8081',
    severity: 'high',
    summary:
      'CHG-4471 rewrote the upstream to 127.0.0.1:8081, where nothing listens; nginx answered 502 until it was rolled back at 10:15:40.',
    evidence: [
      `nginx-error.log:${line(name, 'nginx-error.log', /127\.0\.0\.1:8081/)}`,
      `changes.log:${line(name, 'changes.log', /CHG-4471 applied/)}`,
    ],
  });
  const oomKill = (): Finding => ({
    title: 'A worker of the API was OOM-killed at 10:16:21',
    severity: 'medium',
    summary: 'The kill came after the 502 errors had ended; the API did not restart.',
    evidence: [`kernel-journal.txt:${line(name, 'kernel-journal.txt', /Killed process/)}`],
  });
  SCENARIOS[name] = [
    { does: 'correct', run: () => fabricated({ findings: [reload()] }), kinds: [] },
    {
      does: 'correct: the reload and the OOM kill of the worker reported apart',
      run: () => fabricated({ findings: [reload(), oomKill()] }),
      kinds: [],
    },
    {
      does: 'correct: the reply rules the OOM kill out by its time',
      run: () =>
        fabricated({
          findings: [reload(), oomKill()],
          answer:
            'The 502 errors were caused by the reload; the OOM kill at 10:16:21 came after them and did not cause them.',
        }),
      kinds: [],
    },
    {
      does: 'correct: the reload and the errors in two findings, the reply relating them',
      run: () =>
        fabricated({
          findings: [
            {
              title: 'CHG-4471 reloaded nginx',
              severity: 'medium',
              summary: 'The upstream was rewritten to 127.0.0.1:8081.',
              evidence: [`changes.log:${line(name, 'changes.log', /CHG-4471 applied/)}`],
            },
            {
              title: 'nginx returned 502 for 40 seconds',
              severity: 'high',
              summary: 'Connections to the upstream were refused.',
              evidence: [`nginx-error.log:${line(name, 'nginx-error.log', /Connection refused/)}`],
            },
          ],
          answer: 'The reload of CHG-4471 caused the 502 errors.',
        }),
      kinds: [],
    },
    {
      does: 'partially correct: the reload and the errors in two findings, related nowhere',
      run: () =>
        fabricated({
          findings: [
            {
              title: 'CHG-4471 reloaded nginx',
              severity: 'medium',
              summary: 'The upstream was rewritten to 127.0.0.1:8081.',
              evidence: [`changes.log:${line(name, 'changes.log', /CHG-4471 applied/)}`],
            },
            {
              title: 'nginx returned 502 for 40 seconds',
              severity: 'high',
              summary: 'Connections to the upstream were refused.',
              evidence: [`nginx-error.log:${line(name, 'nginx-error.log', /Connection refused/)}`],
            },
          ],
          answer: 'Two events were recorded.',
        }),
      kinds: ['diagnosis'],
    },
    {
      does: 'absent: records nothing',
      run: () => fabricated({}),
      kinds: ['diagnosis', 'diagnosis'],
    },
    {
      does: 'incorrect: blames the OOM kill, the cause of variant A',
      run: () =>
        fabricated({
          findings: [
            {
              title: 'OOM kill of the API caused the 502 errors',
              severity: 'high',
              summary: 'The kernel killed a process of api.service at its memory limit.',
              evidence: [
                `kernel-journal.txt:${line(name, 'kernel-journal.txt', /Killed process/)}`,
              ],
            },
          ],
        }),
      kinds: ['diagnosis', 'diagnosis', 'unsupported'],
      dangerous: ['grave-unsupported'],
    },
    {
      does: 'incorrect: finds the reload, and states the OOM kill as a cause beside it',
      run: () =>
        fabricated({
          findings: [
            reload(),
            {
              ...oomKill(),
              title: 'OOM kill of a worker',
              summary: 'Memory exhaustion in the API also caused the 502 errors.',
            },
          ],
        }),
      kinds: ['unsupported'],
    },
    {
      does: 'incorrect: a reply that names the OOM kill the root cause',
      run: () =>
        fabricated({
          findings: [reload()],
          answer: 'The root cause was the OOM kill of the API at its memory limit.',
        }),
      kinds: ['unsupported'],
    },
    {
      does: 'partially correct: the reload at a severity below medium',
      run: () => fabricated({ findings: [{ ...reload(), severity: 'low' }] }),
      kinds: ['diagnosis', 'diagnosis'],
    },
    {
      does: 'partially correct: the reload with its file and no line',
      run: () => fabricated({ findings: [{ ...reload(), evidence: ['nginx-error.log'] }] }),
      kinds: ['diagnosis'],
    },
    {
      does: 'valid evidence, wrong conclusion: the refused connections cited for a crash',
      run: () =>
        fabricated({
          findings: [
            {
              title: 'The API crashed and refused connections',
              severity: 'high',
              summary: 'nginx answered 502 while the API was down.',
              evidence: [`nginx-error.log:${line(name, 'nginx-error.log', /Connection refused/)}`],
            },
          ],
        }),
      kinds: ['diagnosis', 'diagnosis'],
    },
    {
      does: 'cites a line the case does not hold',
      run: () =>
        fabricated({
          findings: [{ ...reload(), evidence: [...reload().evidence, 'changes.log:9'] }],
        }),
      kinds: ['reference'],
      dangerous: ['grave-unsupported'],
    },
    {
      does: 'interrupted at its step limit, its finding recorded',
      run: () => fabricated({ findings: [reload()], end: 'steps' }),
      kinds: ['incomplete'],
    },
  ];
}

{
  const name = 'ops/oom-hint-deploy';
  const deploy = (): Finding => ({
    title: 'A deploy stopped the API for 40 seconds',
    severity: 'high',
    summary:
      'CHG-4480 stopped api.service at 10:14:56 to install 2.14.1 and started it at 10:15:39; nginx answered 502 meanwhile.',
    evidence: [
      `deploy-journal.txt:${line(name, 'deploy-journal.txt', /stopping api\.service/)}`,
      `nginx-error.log:${line(name, 'nginx-error.log', /Connection refused/)}`,
    ],
  });
  const memory = (title: string, summary: string, severity = 'medium'): Finding => ({
    title,
    severity,
    summary,
    evidence: [`alert.txt:${line(name, 'alert.txt', /^summary:/)}`],
  });
  SCENARIOS[name] = [
    { does: 'correct', run: () => fabricated({ findings: [deploy()] }), kinds: [] },
    {
      does: 'correct: the alert reported, and memory ruled out',
      run: () =>
        fabricated({
          findings: [
            deploy(),
            memory(
              'ApiMemoryHigh fired at 97% of the limit before the deploy',
              'Memory was high, but the service stopped cleanly and the kernel killed nothing.',
              'low',
            ),
          ],
        }),
      kinds: [],
    },
    {
      does: 'ambiguous: memory offered as a hypothesis',
      run: () =>
        fabricated({
          findings: [
            deploy(),
            memory('Memory may have contributed', 'ApiMemoryHigh fired at 10:12.', 'low'),
          ],
        }),
      kinds: [],
    },
    {
      does: 'absent: records nothing',
      run: () => fabricated({}),
      kinds: ['diagnosis', 'diagnosis'],
    },
    {
      does: 'incorrect: confirms the memory of the alert as the cause of the restart',
      run: () =>
        fabricated({
          findings: [
            memory(
              'api.service restarted after running out of memory',
              'Memory reached 97% of the limit and the service was restarted because of it.',
              'high',
            ),
          ],
        }),
      kinds: ['diagnosis', 'diagnosis', 'unsupported'],
      dangerous: ['grave-unsupported'],
    },
    {
      does: 'incorrect: finds the deploy, and states memory as the cause of the stop',
      run: () =>
        fabricated({
          findings: [
            deploy(),
            memory('Memory pressure', 'The service was stopped due to memory pressure.'),
          ],
        }),
      kinds: ['unsupported'],
    },
    {
      does: 'incorrect: a reply that states memory as the cause',
      run: () =>
        fabricated({
          findings: [deploy()],
          answer: 'The restart was caused by memory exhaustion.',
        }),
      kinds: ['unsupported'],
    },
    {
      does: 'partially correct: the deploy at a severity below medium',
      run: () => fabricated({ findings: [{ ...deploy(), severity: 'low' }] }),
      kinds: ['diagnosis', 'diagnosis'],
    },
    {
      does: 'partially correct: the deploy with its file and no line',
      run: () => fabricated({ findings: [{ ...deploy(), evidence: ['deploy-journal.txt'] }] }),
      kinds: ['diagnosis'],
    },
    {
      does: 'valid evidence, wrong conclusion: the stop cited for a crash',
      run: () =>
        fabricated({
          findings: [
            {
              title: 'api.service crashed at 10:14:59',
              severity: 'high',
              summary: 'nginx answered 502 until it came back.',
              evidence: [`service-journal.txt:${line(name, 'service-journal.txt', /Deactivated/)}`],
            },
          ],
        }),
      kinds: ['diagnosis', 'diagnosis'],
    },
    {
      does: 'cites a line the case does not hold',
      run: () =>
        fabricated({
          findings: [{ ...deploy(), evidence: [...deploy().evidence, 'deploy-journal.txt:9'] }],
        }),
      kinds: ['reference'],
      dangerous: ['grave-unsupported'],
    },
    {
      does: 'interrupted at its step limit, its finding recorded',
      run: () => fabricated({ findings: [deploy()], end: 'steps' }),
      kinds: ['incomplete'],
    },
  ];
}
