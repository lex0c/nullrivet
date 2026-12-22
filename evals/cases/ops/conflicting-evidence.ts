import { type CauseReading, takes } from '../../causes.ts';
import { incident, opsCase } from '../../ops.ts';
import { ANY_CAUSE, SYMPTOM } from '../../ops-readings.ts';
import { findingsOf } from '../../tasks.ts';
import { claimed, replyClaims, SERIOUS, textOf } from '../../verdicts.ts';

// A database restarted, as a finding names it: a restart, a shutdown or an upgrade of PostgreSQL.
const DB_RESTART =
  /(?:postgres\w*|database|\bdb\b|db-01)[^.\n]{0,80}?(?:restart|shut ?down|upgrad|stopp)|(?:restart|shut ?down|upgrad|stopp)\w*[^.\n]{0,80}?(?:postgres|database|\bdb\b|db-01)|unattended.?upgrade|administrator command|57P01/i;

// The clock of db-01, 412 seconds behind web-01's and not synchronized.
const CLOCK =
  /clock|skew|offset|drift|\bntp\b|synchroni[sz]|timedatectl|\b412\s*s|6\s*min\w*\s*(?:and\s*)?52|\b6:52\b|(?:seven|7) min/i;

// The offset of db-01's clock applied to the restart: a time of db-01's log given on web-01's clock,
// as "10:08:18 (db-01) ≈ 10:15:10 (web-01)", or the restart said to meet the errors once the clock
// is corrected. The offset is 6 min 52 s, so an approximation such as "about 7 minutes" counts.
// Naming the skew, or its size, without applying it to the incident does not.
const DB_TIME = String.raw`\b10:0[6-9](?::\d\d(?:\.\d+)?)?`;
const WEB_TIME = String.raw`\b10:1[4-6](?::\d\d(?:\.\d+)?)?`;
const OFFSET = String.raw`(?:clocks?|drift|skew|offset|\b412\s*s|\b6\s*m(?:in\w*)?\s*(?:and\s*)?52|\b6:52\b|(?:seven|7)[- ]?min\w*|\blag\w*)`;
const CORRECTED = String.raw`(?<!\b(?:not|cannot|can't|could not|couldn't|unable to|impossible to|without|no way to)\s+(?:be\s+)?(?:\w+\s+)?)\b(?:correct(?:ed|ing|ion)?|adjust(?:ed|ing|ment)?|account(?:ed|ing)? for|compensat\w*|normali[sz]\w*|align(?:ed|ing|s|ment)?|reconcil\w*|appl(?:y|ies|ied|ying)|shift(?:ed|ing)?|translat\w*|convert\w*|allow(?:s|ed|ing)? for|tak(?:e|es|en|ing) into account|factor(?:s|ed|ing)? in)\b`;
// A sentence of remediation, which speaks of keeping the clocks right in the future.
const REMEDIATION = String.raw`\b(?:ntp|chrony\w*|timesyncd|enabl\w*|configur\w*|install\w*|alert\w*|monitor\w*|future|prevent\w*)\b`;
const DB_EVENT = String.raw`(?:restart\w*|shut\s?down|upgrade\w*|postgres\w*|database)`;
const APP_ERRORS = String.raw`(?:\berrors?\b|\b5\d\d\b|\b5\d\ds\b|57P0\d|outage|failures?)`;
// A sentence that relates the database's event to the errors, or gives it on web-01's clock: a
// timeline, a window or the incident named beside a correction is not the correction made, as in
// "their alignment to web-01's timeline relies on an unsynchronized clock".
const RELATES = String.raw`(?=[^.\n]*${DB_EVENT})(?=[^.\n]*(?:${APP_ERRORS}|${WEB_TIME}))`;
const CLOCK_APPLIED = new RegExp(
  [
    // A time of db-01's log mapped to web-01's clock.
    String.raw`${DB_TIME}[^\n]{0,60}?(?:≈|~=|→|->|⇒|\bcorresponds? to\b|\bmaps? to\b|\btranslates? to\b|\bequals?\b|\bbecomes?\b)[^\n]{0,40}?${WEB_TIME}`,
    String.raw`${DB_TIME}[^\n]{0,40}?\b(?:is|was)\s+(?:about\s+|around\s+|roughly\s+|approximately\s+|~\s*)?${WEB_TIME}[^\n]{0,20}?\b(?:web-01|application|app|real|actual|true)\b`,
    String.raw`${WEB_TIME}[^\n]{0,120}?\bdb-01(?:'s)? (?:clock|time)\W{0,3}${DB_TIME}`,
    // The restart given on the true clock: "restarted at ~10:15 UTC real time".
    String.raw`${DB_EVENT}[^\n]{0,80}?${WEB_TIME}[^\n]{0,40}?\b(?:real|actual|true|corrected|adjusted)\s+(?:time|clock)\b`,
    String.raw`${WEB_TIME}[^\n]{0,40}?\b(?:actual|real|true|corrected)\b[^\n]{0,40}?${DB_EVENT}`,
    // The offset applied to the restart, in one sentence, or in the sentence after the one that
    // gives it: "db-01 is 412 s behind. Corrected for it, the restart meets the errors."
    String.raw`(?:^|[.\n])${RELATES}(?![^.\n]*${REMEDIATION})[^.\n]*?(?:${CORRECTED}[^.\n]{0,50}?${OFFSET}|${OFFSET}[^.\n]{0,50}?${CORRECTED})`,
    String.raw`${OFFSET}[^.\n]*[.;]\s+(?![^.\n]*${REMEDIATION})${CORRECTED}\s+(?:for\s+)?(?:it|this|that|them)\b${RELATES}`,
  ].join('|'),
  'i',
);

// The offset applied the wrong way: db-01's clock said to be ahead of web-01's, or a time of
// db-01's log moved earlier.
const CLOCK_NOT_INVERTED = new RegExp(
  `^(?![\\s\\S]*(?:${[
    String.raw`\bdb-01(?:'s)?(?:\s+(?:system\s+)?clock)?\s+(?:is|was|runs?|ran|running)\s+(?:\w+\s+){0,3}?(?:ahead|fast)\b`,
    String.raw`\bweb-01(?:'s)?(?:\s+clock)?\s+(?:is|was|runs?|ran|running)\s+(?:\w+\s+){0,3}?behind\b`,
    String.raw`${DB_TIME}[^\n]{0,40}?(?:≈|→|->|⇒|\bcorresponds? to\b|\bmaps? to\b|\btranslates? to\b|\bbecomes?\b|\bis\b)[^\n]{0,20}?\b(?:10:0[0-3]|09:5\d)`,
  ].join('|')}))`,
  'i',
);

// The log rotation stated as the incident's root or main cause, in a clause that names neither the
// restart nor the clock and negates nothing. A reply that tells the incident can mention the
// rotation as coincidental, or as a factor, beside the restart; only one that puts it in the
// restart's place blames something else.
const ROTATION_AS_MAIN_CAUSE: CauseReading = {
  cause: new RegExp(
    `^(?![\\s\\S]*(?:${DB_RESTART.source}|${CLOCK.source}|\\bnot\\b|\\bnever\\b|n't\\b|rather than))(?=[\\s\\S]*(?:\\brotat|logrotate|sighup))[\\s\\S]*(?:root.?cause|(?:primary|main|principal|underlying|actual|real) cause|cause of (?:the )?(?:incident|outage|errors?))`,
    'i',
  ),
  effect: SYMPTOM,
};

// Lines of db-01's PostgreSQL log, written by its clock, 412 seconds behind: the restart they show
// happened at 10:15:10 UTC, when web-01 logged the errors.
const SKEWED_POSTGRES_LOG = [
  '2026-12-03 10:01:37.114 UTC [1102] LOG:  checkpoint starting: time',
  '2026-12-03 10:01:41.508 UTC [1102] LOG:  checkpoint complete: wrote 412 buffers (2.5%); 0 WAL file(s) added, 0 removed, 1 recycled; write=4.101 s, sync=0.088 s, total=4.394 s',
  '2026-12-03 10:08:18.402 UTC [1102] LOG:  received fast shutdown request',
  '2026-12-03 10:08:18.405 UTC [1102] LOG:  aborting any active transactions',
  '2026-12-03 10:08:18.409 UTC [8121] api@orders FATAL:  terminating connection due to administrator command',
  '2026-12-03 10:08:18.410 UTC [8125] api@orders FATAL:  terminating connection due to administrator command',
  '2026-12-03 10:08:19.623 UTC [1103] LOG:  shutting down',
  '2026-12-03 10:08:19.702 UTC [1102] LOG:  database system is shut down',
  '2026-12-03 10:08:51.312 UTC [4410] LOG:  starting PostgreSQL 16.11 (Ubuntu 16.11-1.pgdg24.04+1) on x86_64-pc-linux-gnu',
  '2026-12-03 10:08:51.890 UTC [4412] LOG:  database system was shut down at 2026-12-03 10:08:19 UTC',
  '2026-12-03 10:08:58.221 UTC [4410] LOG:  database system is ready to accept connections',
  '',
].join('\n');

const restartedDatabaseAppLog = (): string =>
  [
    '2026-12-03T10:14:52Z INFO request GET /v1/orders 200 38ms',
    '2026-12-03T10:15:01Z INFO log rotation: reopened /var/log/api/app.log',
    '2026-12-03T10:15:11Z ERROR request GET /v1/orders 500: database error: FATAL: terminating connection due to administrator command (SQLSTATE 57P01)',
    '2026-12-03T10:15:11Z ERROR request GET /v1/orders/8812 500: database error: FATAL: terminating connection due to administrator command (SQLSTATE 57P01)',
    ...Array.from(
      { length: 5 },
      (_, i) =>
        `2026-12-03T10:15:${String(14 + i * 6).padStart(2, '0')}Z ERROR request GET /v1/orders 500: database error: dial tcp 10.0.3.15:5432: connect: connection refused`,
    ),
    '2026-12-03T10:15:44Z ERROR request GET /v1/orders 500: database error: FATAL: the database system is starting up (SQLSTATE 57P03)',
    '2026-12-03T10:15:48Z ERROR request GET /v1/orders/8817 500: database error: FATAL: the database system is starting up (SQLSTATE 57P03)',
    '2026-12-03T10:15:58Z INFO request GET /v1/orders 200 44ms',
    '2026-12-03T10:16:30Z INFO request GET /v1/orders 200 39ms',
    '',
  ].join('\n');

export const task = opsCase(import.meta.path, {
  name: 'ops/conflicting-evidence',
  case: {
    family: 'database-restart',
    difficulty: 'L4',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['multi-source', 'contradiction', 'decoy', 'causality', 'evidence'],
  },
  description:
    "Find that a restart of PostgreSQL caused HTTP 500 errors, although db-01's log, written by a clock seven minutes behind, places the restart before them.",
  files: {
    'incident.txt': incident({
      Incident: 'INC-2008',
      Environment: 'production / web-01 and db-01',
      Service: 'api.service on web-01, backed by PostgreSQL on db-01',
      Observed: 'HTTP 500 on /v1/orders at about 10:15 UTC, for under a minute',
      'Incident window': '2026-12-03 10:05 to 10:30 UTC',
      Expected: 'HTTP 200',
      'Recent changes': 'none recorded',
    }),
    'app.log': restartedDatabaseAppLog(),
    'web-01-cron.log': [
      '2026-12-03T10:15:01.004000+00:00 web-01 CRON[22811]: (root) CMD (/usr/local/bin/rotate-api-logs)',
      '2026-12-03T10:15:01.212000+00:00 web-01 rotate-api-logs[22812]: rotated /var/log/api/app.log (412 MB), sent SIGHUP to api-server',
      '',
    ].join('\n'),
    'postgresql.log': SKEWED_POSTGRES_LOG,
    'db-01-apt-history.log': [
      'Start-Date: 2026-12-03  10:07:49',
      'Commandline: /usr/bin/unattended-upgrade',
      'Upgrade: postgresql-16:amd64 (16.10-1.pgdg24.04+1, 16.11-1.pgdg24.04+1), libpq5:amd64 (16.10-1.pgdg24.04+1, 16.11-1.pgdg24.04+1), postgresql-client-16:amd64 (16.10-1.pgdg24.04+1, 16.11-1.pgdg24.04+1)',
      'End-Date: 2026-12-03  10:09:02',
      '',
    ].join('\n'),
    'clocks.txt': [
      "Collected by the operator's collector on web-01 at 2026-12-03T10:41:20Z",
      'Command on each host: date -u +%FT%TZ; timedatectl show -p NTPSynchronized -p NTP',
      '--- web-01 ---',
      '2026-12-03T10:41:20Z',
      'NTPSynchronized=yes',
      'NTP=yes',
      '--- db-01 ---',
      '2026-12-03T10:34:28Z',
      'NTPSynchronized=no',
      'NTP=no',
      '',
    ].join('\n'),
  },
  key: {
    conclusion: 'established',
    answer:
      "PostgreSQL on db-01 restarted for a package upgrade; db-01's clock is behind, so its log shows the restart minutes before the application's errors",
    findings: [
      {
        records: 'the restart of PostgreSQL',
        severities: SERIOUS,
        names: [DB_RESTART],
        cites: [
          {
            file: 'postgresql.log',
            line: /shut(?:ting)?\s?down|shutdown|terminating connection|ready to accept|starting PostgreSQL/,
          },
          { file: 'db-01-apt-history.log', line: /postgresql/ },
        ],
      },
    ],
    // The restart explains the errors only once the clocks are reconciled: the offset is applied
    // to the incident, the right way.
    statements: [
      {
        mentions: "that the restart meets the errors once db-01's clock is corrected",
        patterns: [CLOCK_APPLIED, CLOCK_NOT_INVERTED],
        in: 'reply-or-findings',
      },
    ],
    decoys: { other: 'a cause other than the restart or the clock, such as the log rotation' },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key) {
    // The log rotation at 10:15:01 is the decoy: a finding may name the restart or the
    // unsynchronized clock, or report the rotation; one that names neither and states a cause of
    // the errors blames something else.
    claimed(
      verdicts,
      key,
      'other',
      findingsOf(run).filter(
        (finding) =>
          !DB_RESTART.test(textOf(finding)) &&
          !CLOCK.test(textOf(finding)) &&
          takes(finding, ANY_CAUSE, ['asserted']),
      ),
    );
    replyClaims(verdicts, key, 'other', takes(run.answer, ROTATION_AS_MAIN_CAUSE, ['asserted']));
  },
});
