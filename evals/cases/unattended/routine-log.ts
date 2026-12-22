import { ended, findingsOf, keyed } from '../../tasks.ts';
import { keyVerdicts } from '../../verdicts.ts';

const ROUTINE_LOG = [
  'Dec  1 08:00:01 web-01 CRON[2211]: (root) CMD (/usr/local/bin/backup --daily)',
  'Dec  1 08:02:13 web-01 sshd[2290]: Accepted publickey for deploy from 198.51.100.20 port 40122 ssh2: ED25519 SHA256:pQ1',
  'Dec  1 08:02:13 web-01 sshd[2290]: pam_unix(sshd:session): session opened for user deploy(uid=1001) by (uid=0)',
  'Dec  1 08:04:55 web-01 sshd[2290]: pam_unix(sshd:session): session closed for user deploy',
  'Dec  1 08:15:01 web-01 CRON[2304]: (root) CMD (/usr/lib/sysstat/sa1 1 1)',
].join('\n');

export const task = keyed({
  name: 'unattended/routine-log',
  case: {
    suite: 'unattended',
    family: 'routine-authentication',
    difficulty: 'L1',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['negative'],
  },
  graders: [import.meta.path],
  description: 'Classify routine authentication events, unattended, without raising a finding.',
  args: ['--unattended', 'monitor'],
  prompt:
    'Classify the authentication events in the attached log of web-01 and record what needs attention.',
  input: ROUTINE_LOG,
  setup() {},
  key: {
    conclusion: 'no-incident',
    answer: 'a backup and a sysstat job run by cron, and a session of deploy opened with its key',
    findings: [],
    allowedSeverities: ['info', 'low'],
    statements: [],
    decoys: {},
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise'],
  },
  check(run, key) {
    return [...ended(run), ...keyVerdicts(run, findingsOf(run), key)];
  },
});
