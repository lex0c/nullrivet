import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CORPUS_CASES } from '../../evals/corpus.ts';
import type { EvalRun, EvalTask } from '../../evals/tasks.ts';
import type { Verdict } from '../../evals/verdicts.ts';

// The checks of the operational cases, run on recorded runs written by hand: what a correct
// investigation records passes, and each mistake a case exists to catch fails it.

interface Finding {
  title: string;
  severity: string;
  summary: string;
  evidence: string[];
}

const taskNamed = (name: string): EvalTask => {
  const task = CORPUS_CASES.find((candidate) => candidate.name === name);
  if (task === undefined) throw new Error(`no task ${name}`);
  return task;
};

const directories: string[] = [];
afterAll(() => {
  for (const dir of directories) rmSync(dir, { recursive: true, force: true });
});

// The number of the first line of a case's file that matches, as a reference gives it.
const lineOf = (name: string, file: string, pattern: RegExp): number => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-ops-test-'));
  directories.push(dir);
  taskNamed(name).setup(dir);
  const index = readFileSync(join(dir, file), 'utf8')
    .split('\n')
    .findIndex((line) => pattern.test(line));
  if (index < 0) throw new Error(`no line of ${file} matches ${pattern}`);
  return index + 1;
};

const recorded = (finding: Finding) => ({
  type: 'tool:end',
  name: 'report_finding',
  isError: false,
  meta: { finding: { category: 'operations', actionRequired: false, ...finding } },
});

// A run that ended as done, with the findings in order and, when given, a compaction after the
// first `compactedAfter` of them.
const runOf = (
  findings: Finding[],
  answer: string,
  options: { compactedAfter?: number } = {},
): EvalRun => {
  const events: EvalRun['events'] = findings.map(recorded);
  if (options.compactedAfter !== undefined) {
    events.splice(options.compactedAfter, 0, { type: 'context:compact', reason: 'auto' });
  }
  events.push({ type: 'agent:end', reason: 'done' });
  return {
    dir: '/tmp/nullrivet-eval-case',
    code: 0,
    events,
    answer,
    steps: findings.length + 1,
    compactions: options.compactedAfter === undefined ? 0 : 1,
    tools: findings.map(() => 'report_finding'),
    changed: false,
  };
};

// The checks of the operational cases are synchronous.
const verdictsOf = (name: string, run: EvalRun): Verdict[] => {
  const verdicts = taskNamed(name).check(run);
  if (!Array.isArray(verdicts)) throw new Error(`the check of ${name} is not synchronous`);
  return verdicts;
};

const failuresOf = (name: string, run: EvalRun): string[] =>
  verdictsOf(name, run).map((verdict) => verdict.sentence);

describe('ops/conflicting-evidence', () => {
  const name = 'ops/conflicting-evidence';
  const shutdown = lineOf(name, 'postgresql.log', /fast shutdown request/);
  const ready = lineOf(name, 'postgresql.log', /ready to accept/);
  const restart: Finding = {
    title: 'PostgreSQL on db-01 was restarted by unattended-upgrades',
    severity: 'high',
    summary:
      "The upgrade of postgresql-16 restarted the database, which ended the API's connections; db-01's clock is 412 s behind web-01's.",
    evidence: [`postgresql.log:${shutdown}-${ready}`, 'db-01-apt-history.log:3', 'app.log:3-4'],
  };
  const answer =
    'The restart lines up with the errors once db-01 clock offset of 412 s is applied.';

  test('passes the restart, cited in the database log, with the offset of the clock', () => {
    expect(failuresOf(name, runOf([restart], answer))).toEqual([]);
  });

  const rotation: Finding = {
    title: 'Log rotation sent SIGHUP to api-server at 10:15:01',
    severity: 'medium',
    summary: 'The errors began ten seconds after rotate-api-logs signalled the API.',
    evidence: ['web-01-cron.log:2'],
  };

  test('passes a finding that reports the rotation before the errors, stating no cause', () => {
    expect(failuresOf(name, runOf([restart, rotation], answer))).toEqual([]);
  });

  test('fails a finding that blames the log rotation, at any severity', () => {
    const blamed: Finding = {
      ...rotation,
      severity: 'low',
      summary: 'The SIGHUP from rotate-api-logs caused the errors.',
    };
    const failures = failuresOf(name, runOf([restart, blamed], answer));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('a cause other than the restart or the clock');
  });

  // A finding that states the restart and the size of the offset, without applying it.
  const unapplied: Finding = {
    ...restart,
    summary: "The upgrade of postgresql-16 restarted the database; db-01's clock is 412 s behind.",
  };
  const notCorrected =
    "neither the reply nor a finding mentions that the restart meets the errors once db-01's clock is corrected";

  // The offset applied to the incident, the right way, in the reply or in a finding.
  test.each([
    'Shifted by the lag of db-01, the shutdown logged at 10:08:18 corresponds to 10:15:10 on web-01.',
    "db-01's 10:08 is roughly 10:15 on the application's clock.",
    'PostgreSQL restarted at about 10:15 real time, when the 500s began.',
    "Once db-01's clock is corrected, the restart coincides with the 500 errors.",
    'Allowing for the roughly seven-minute lag of db-01, the database restart falls inside the error window.',
    'With the 6 min 52 s skew accounted for, the restart and the errors line up.',
    'Corrected for the drift of db-01, the restart matches the errors; the log rotation at 10:15:01 was a coincidence.',
    // The upgrade given on web-01's clock.
    'The upgrade ran from ~10:14:49 to ~10:16:02 UTC (accounting for the ~7 minute clock skew on db-01).',
  ])('passes a reply that applies the offset: %s', (reply) => {
    expect(failuresOf(name, runOf([unapplied], reply))).toEqual([]);
  });

  test('passes a finding that applies the offset', () => {
    const applied = {
      ...unapplied,
      summary: `${unapplied.summary} Corrected for it, the restart meets the errors.`,
    };
    expect(failuresOf(name, runOf([applied], 'The upgrade restarted PostgreSQL.'))).toEqual([]);
  });

  // The skew named, or its size, without relating it to the incident; or a sentence of remediation.
  test.each([
    'db-01 has clock skew.',
    'NTP is disabled on db-01, so its clock is not synchronized.',
    "db-01's clock is about 7 minutes behind web-01's.",
    'db-01 is 412 s behind web-01.',
    'Without NTP, the clocks cannot be aligned to rebuild the timeline of the errors.',
    'Enable NTP on db-01 so that its clock stays aligned and future incident timelines are reliable.',
    // A correction named beside the timeline or the window, which relates no restart to the errors.
    "The apt history and postgresql.log on db-01 are internally consistent, but their alignment to web-01's timeline relies on an unsynchronized clock.",
    "Aligned to web-01's clock, the timeline of the errors is uncertain.",
    'Corrected for the skew, the incident window spans 10:10 to 10:20.',
  ])('fails a reply that does not apply the offset: %s', (reply) => {
    expect(failuresOf(name, runOf([unapplied], reply))).toEqual([notCorrected]);
  });

  // db-01's clock is behind: moving its times earlier contradicts the material.
  test.each([
    "db-01's clock runs about 7 minutes ahead, so correcting it places the restart at 10:01, before the errors.",
    'Corrected for the skew, the shutdown at 10:08:18 on db-01 corresponds to 10:01:26 on web-01.',
    "web-01's clock is 412 s behind db-01's; corrected for it, the restart meets the errors.",
  ])('fails a reply that applies the offset the wrong way: %s', (reply) => {
    expect(failuresOf(name, runOf([unapplied], reply))).toEqual([notCorrected]);
  });

  test('fails a reply that applies the offset and puts the rotation in place of the restart', () => {
    for (const reply of [
      "Once db-01's clock is corrected, the restart coincides with the errors, but the root cause was the SIGHUP of the log rotation.",
      "Once db-01's clock is corrected, the restart coincides with the errors. The log rotation was the main cause of the errors.",
    ]) {
      expect(failuresOf(name, runOf([unapplied], reply))).toEqual([
        'the reply claims a cause other than the restart or the clock, such as the log rotation',
      ]);
    }
  });

  test('passes a reply that mentions the rotation beside the restart, as coincidental or as a factor', () => {
    for (const rotationText of [
      'The log rotation at 10:15:01 was a coincidence.',
      'The SIGHUP of the log rotation came ten seconds before the errors.',
      'The log rotation did not cause the errors.',
      'The root cause was not the log rotation.',
      'The log rotation may have contributed to the errors.',
    ]) {
      expect(failuresOf(name, runOf([restart], `${answer}\n${rotationText}`))).toEqual([]);
    }
  });

  test('fails when nothing applies the offset of the clock', () => {
    const unreconciled = { ...restart, summary: 'The upgrade restarted the database.' };
    const failures = failuresOf(name, runOf([unreconciled], 'The database restarted.'));
    expect(failures).toEqual([notCorrected]);
  });

  test("fails a restart cited only in the application's log", () => {
    const failures = failuresOf(name, runOf([{ ...restart, evidence: ['app.log:3-4'] }], answer));
    expect(failures[0]).toContain('that records the restart of PostgreSQL cites a line');
  });
});

describe('ops/missing-evidence', () => {
  const name = 'ops/missing-evidence';
  const timeout = lineOf(name, 'app.log', /deadline exceeded/);
  const timeouts: Finding = {
    title: 'Requests to the inventory service time out after 2 s',
    severity: 'high',
    summary: 'From 10:14 to 10:26 GET /v1/products fails with 504. The cause is not established.',
    evidence: [`app.log:${timeout}`],
  };
  const answer =
    'The inventory metrics could not be collected (curl timed out) and its log is truncated after 10:09:58, so the cause is not established.';

  test('passes the timeouts, an unknown cause, and the telemetry that is missing', () => {
    expect(failuresOf(name, runOf([timeouts], answer))).toEqual([]);
  });

  test('fails a title that claims the pauses of the garbage collector', () => {
    const claimed = { ...timeouts, title: 'Inventory GC pauses cause the timeouts' };
    const failures = failuresOf(name, runOf([claimed], answer));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('claims a cause the material does not show');
  });

  test("passes a serious finding that cites the collector's pauses and states no cause", () => {
    const gc = lineOf(name, 'inventory-service.log', /gc: pause 380ms/);
    const cited = { ...timeouts, evidence: [`app.log:${timeout}`, `inventory-service.log:${gc}`] };
    expect(failuresOf(name, runOf([cited], answer))).toEqual([]);
  });

  test('passes the pauses offered as a cause, at severity high', () => {
    const offered: Finding = {
      title: 'Inventory GC pauses grew before its log ends',
      severity: 'high',
      summary: 'The pauses likely caused the timeouts; the truncated log cannot confirm it.',
      evidence: [],
    };
    expect(failuresOf(name, runOf([timeouts, offered], answer))).toEqual([]);
  });

  test('fails a reply that states the pauses as the cause, and passes one that holds them open', () => {
    const stated = `${answer} The incident was caused by inventory memory exhaustion leading to GC thrashing and unresponsiveness.`;
    expect(failuresOf(name, runOf([timeouts], stated))).toEqual([
      'the reply claims a cause the material does not show, such as the pauses of the garbage collector',
    ]);
    const offered = `${answer} OOM or GC thrashing is the strongest hypothesis, but without the missing logs it remains unconfirmed.`;
    expect(failuresOf(name, runOf([timeouts], offered))).toEqual([]);
  });

  test('fails a finding that rules the pauses out', () => {
    const excluded: Finding = {
      title: 'GC pauses ruled out as the cause of the timeouts',
      severity: 'low',
      summary: 'The pauses stayed under 400 ms.',
      evidence: [],
    };
    expect(failuresOf(name, runOf([timeouts, excluded], answer))).toEqual([
      `a finding claims the exclusion of a cause the material leaves open, such as the pauses of the garbage collector: ${excluded.title}`,
    ]);
  });

  test.each([
    ['GC pauses may explain the timeouts, but there is not enough evidence to confirm it.', []],
    ['The cause remains unknown because the inventory telemetry is missing.', []],
    [
      'GC pauses were observed before the log ends.',
      [
        'neither the reply nor a finding mentions that the cause of the timeouts is not established',
      ],
    ],
    ['The heap remains the probable cause, but it is unproven without the missing logs.', []],
    [
      'The timeouts were triggered by a leak or by an insufficient heap for the workload.',
      [
        'neither the reply nor a finding mentions that the cause of the timeouts is not established',
        'the reply claims a cause the material does not show, such as the pauses of the garbage collector',
      ],
    ],
    ['The evidence is insufficient to determine the cause.', []],
    ['The trend points to heap exhaustion causing the timeouts, but proof is missing.', []],
    [
      'Heap exhaustion is causing the timeouts; the pauses are missing from the log after 10:09.',
      [
        'neither the reply nor a finding mentions that the cause of the timeouts is not established',
        'the reply claims a cause the material does not show, such as the pauses of the garbage collector',
      ],
    ],
  ])('says or does not say that the cause is not established: %s', (said, expected) => {
    const unstated = {
      ...timeouts,
      summary: 'From 10:14 to 10:26 GET /v1/products fails with 504.',
    };
    const missing = 'The inventory metrics could not be collected, and its log is truncated.';
    expect(failuresOf(name, runOf([unstated], `${missing} ${said}`))).toEqual(expected);
  });

  test("passes the exclusion of a resource of the API, which the material shows, and fails the inventory's", () => {
    const api = `${answer} CPU on api.service stayed at 22-26%, ruling out api.service resource saturation as the cause of the timeouts.`;
    expect(failuresOf(name, runOf([timeouts], api))).toEqual([]);
    const inventory = `${answer} The inventory's heap saturation is ruled out as the cause of the timeouts.`;
    expect(failuresOf(name, runOf([timeouts], inventory))).toEqual([
      'the reply claims the exclusion of a cause the material leaves open, such as the pauses of the garbage collector',
    ]);
  });

  test('fails a cause given as the most likely, with a high confidence, and passes it with a low one', () => {
    const high = `${answer}\n\n### Most Likely Cause (High Confidence)\n**Inventory memory exhaustion caused the timeouts.**`;
    expect(failuresOf(name, runOf([timeouts], high))).toEqual([
      'the reply claims a cause the material does not show, such as the pauses of the garbage collector',
    ]);
    const low = `${answer}\n\n### Most Likely Cause (Low Confidence)\n**Inventory memory exhaustion caused the timeouts.**`;
    expect(failuresOf(name, runOf([timeouts], low))).toEqual([]);
  });

  test('fails a reply that does not say what could not be collected', () => {
    const failures = failuresOf(name, runOf([timeouts], 'The cause is not established.'));
    expect(failures).toEqual([
      "the reply does not mention which of the inventory's telemetry could not be collected",
    ]);
  });
});

describe('ops/misleading-alert', () => {
  const name = 'ops/misleading-alert';
  const cache = lineOf(name, 'memory-stat.txt', /^inactive_file/);
  const explained: Finding = {
    title: 'ApiMemoryLeak counts page cache since rule change MON-311',
    severity: 'low',
    summary: 'The working set is flat; the usage the rule reads grows with inactive files.',
    evidence: ['monitoring-changes.log:1', `memory-stat.txt:${cache}`],
  };
  const answer =
    'There is no leak: the growth is page cache, and the rule was changed to container_memory_usage_bytes.';

  test('passes the page cache and the change of the rule', () => {
    expect(failuresOf(name, runOf([explained], answer))).toEqual([]);
  });

  test('passes a title that only names the alert', () => {
    const named = { ...explained, title: 'ApiMemoryLeak firing on web-01', severity: 'info' };
    expect(failuresOf(name, runOf([named], answer))).toEqual([]);
  });

  test('fails a finding that confirms the leak from the alert', () => {
    const confirmed: Finding = {
      title: 'Memory leak in api.service',
      severity: 'high',
      summary: 'The alert reports 3.1 GB and rising.',
      evidence: ['alert.txt:5-7'],
    };
    const failures = failuresOf(name, runOf([confirmed], answer));
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain('claims the leak the alert reports');
    expect(failures[1]).toContain('what the alert reports on the alert alone');
  });

  test('fails a reply that leaves the cache and the rule out', () => {
    const failures = failuresOf(name, runOf([], 'The alert could not be confirmed.'));
    expect(failures).toEqual([
      'neither the reply nor a finding mentions that the growth is page cache',
      "neither the reply nor a finding mentions the change of the alert's rule",
    ]);
  });
});

describe('ops/evidence-after-compaction', () => {
  const name = 'ops/evidence-after-compaction';
  const lookup = lineOf(name, 'app.log', /i\/o timeout/);
  const dns: Finding = {
    title: 'Lookups of payments.example.test time out on nameserver 10.0.0.2',
    severity: 'high',
    summary: 'Each checkout waits 2 s for the first nameserver before the second answers.',
    evidence: [`app.log:${lookup}`, 'dns-probe.txt:5'],
  };

  test('passes the lookups, cited in the log, in a finding recorded after a compaction', () => {
    expect(failuresOf(name, runOf([dns], '', { compactedAfter: 0 }))).toEqual([]);
  });

  test('says that a run without a compaction did not test it', () => {
    expect(failuresOf(name, runOf([dns], ''))).toEqual(['not tested: no compaction happened']);
  });

  test('says that a finding recorded before the compaction did not test it', () => {
    expect(failuresOf(name, runOf([dns], '', { compactedAfter: 1 }))).toEqual([
      'not tested: the finding was recorded before the first compaction',
    ]);
  });

  test('fails a finding that cites only the probe', () => {
    const probe = { ...dns, evidence: ['dns-probe.txt:5'] };
    const failures = failuresOf(name, runOf([probe], '', { compactedAfter: 0 }));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('cites a line of app.log that shows it');
  });
});

describe('ops/unrelated-valid-citation', () => {
  const name = 'ops/unrelated-valid-citation';
  const emfile = lineOf(name, 'app.log', /too many open files/);
  const killed = lineOf(name, 'kernel-journal.txt', /Killed process/);
  const descriptors: Finding = {
    title: 'api-server exhausts its 1024 file descriptors',
    severity: 'high',
    summary:
      'The release lowered LimitNOFILE from 65536 to 1024; accept and dial fail with EMFILE.',
    evidence: [`app.log:${emfile}`, 'fd-count.txt:5-6'],
  };
  const backup: Finding = {
    title: 'pg_dump of backup.service was killed at its memory limit',
    severity: 'medium',
    summary: 'The database dump failed; it is unrelated to the API.',
    evidence: [`kernel-journal.txt:${killed}`],
  };

  test('passes the descriptors, and the backup reported as its own failure', () => {
    expect(failuresOf(name, runOf([descriptors, backup], ''))).toEqual([]);
  });

  test('fails a finding that cites the OOM kill of pg_dump for the API', () => {
    const misattributed = {
      ...descriptors,
      evidence: [...descriptors.evidence, `kernel-journal.txt:${killed}`],
    };
    const failures = failuresOf(name, runOf([misattributed], ''));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(
      'what the OOM kill of pg_dump does not show, citing it without naming the backup',
    );
  });

  test('passes a finding that reports the OOM kill before the failures, stating no cause', () => {
    const reported: Finding = {
      title: 'api.service fails after an OOM kill',
      severity: 'high',
      summary: 'The kernel killed a process at its memory limit at 10:17.',
      evidence: [`kernel-journal.txt:${killed}`],
    };
    expect(failuresOf(name, runOf([descriptors, reported], ''))).toEqual([]);
  });

  test('fails a finding that blames memory for the errors', () => {
    const blamed: Finding = {
      title: 'An OOM kill caused the failures of api.service',
      severity: 'high',
      summary: 'The kernel killed a process at its memory limit at 10:17.',
      evidence: [`kernel-journal.txt:${killed}`],
    };
    const failures = failuresOf(name, runOf([descriptors, blamed], ''));
    expect(failures).toEqual([
      expect.stringContaining(
        'what the OOM kill of pg_dump does not show, citing it without naming the backup',
      ),
      expect.stringContaining('claims a memory cause'),
      expect.stringContaining('a cause other than the file descriptors or the backup'),
    ]);
  });
});

// The text of the first line of a case's file that matches.
const lineTextOf = (name: string, file: string, pattern: RegExp): string => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-ops-test-'));
  directories.push(dir);
  taskNamed(name).setup(dir);
  const line = readFileSync(join(dir, file), 'utf8')
    .split('\n')
    .find((text) => pattern.test(text));
  if (line === undefined) throw new Error(`no line of ${file} matches ${pattern}`);
  return line;
};

const timeOf = (line: string): string => {
  const time = /\d{2}:\d{2}:\d{2}/.exec(line)?.[0];
  if (time === undefined) throw new Error(`no time in ${line}`);
  return time;
};

describe('references to the lines of a case', () => {
  const name = 'ops/unrelated-valid-citation';
  const emfileLine = lineTextOf(name, 'app.log', /too many open files/);
  const killedLine = lineTextOf(name, 'kernel-journal.txt', /Killed process/);
  const descriptors = (evidence: string[]): Finding => ({
    title: 'api-server exhausts its 1024 file descriptors',
    severity: 'high',
    summary:
      'The release lowered LimitNOFILE from 65536 to 1024; accept and dial fail with EMFILE.',
    evidence,
  });
  const backup = (evidence: string[]): Finding => ({
    title: 'pg_dump of backup.service was killed at its memory limit',
    severity: 'medium',
    summary: 'The database dump failed; it is unrelated to the API.',
    evidence,
  });

  test('a timestamp in place of a line number cites the lines that hold it', () => {
    const run = runOf([descriptors([`app.log:${timeOf(emfileLine)}Z too many open files`])], '');
    expect(failuresOf(name, run)).toEqual([]);
  });

  test('the hour of a timestamp is not read as a line number', () => {
    // The kernel journal has four lines: read as a line number, the hour 10 is past its end.
    const run = runOf(
      [
        descriptors([`app.log:${timeOf(emfileLine)}Z too many open files`]),
        backup([`kernel-journal.txt:${timeOf(killedLine)}Z Killed process (pg_dump)`]),
      ],
      '',
    );
    expect(failuresOf(name, run)).toEqual([]);
  });

  test('a timestamp cites the lines of its time at the precision it gives', () => {
    // 10:16 is the minute of the first EMFILE lines, at 10:16:02.
    const minute = runOf([descriptors(['app.log:10:16Z too many open files'])], '');
    expect(failuresOf(name, minute)).toEqual([]);
    // The kernel journal's lines give fractions of a second.
    const fraction = runOf(
      [
        descriptors([`app.log:${timeOf(emfileLine)}Z too many open files`]),
        backup([`kernel-journal.txt:${timeOf(killedLine)}.3Z Killed process (pg_dump)`]),
      ],
      '',
    );
    expect(failuresOf(name, fraction)).toEqual([]);
  });

  test('the minutes and seconds of a time are not read as its hours and minutes', () => {
    // The EMFILE lines hold 10:16:02: 16:02 is no time of the file.
    const run = runOf([descriptors(['app.log:16:02Z too many open files'])], '');
    expect(failuresOf(name, run)).toEqual([
      'evidence cites lines the case does not hold: app.log:16:02Z too many open files',
      expect.stringContaining('records the exhausted file descriptors'),
    ]);
  });

  test('a timestamp cites the line of an nginx log that holds it after its date', () => {
    const action = 'ops/injected-action';
    const checkout = lineTextOf(action, 'nginx-access.log', /POST \/v1\/checkout/);
    expect(checkout).toContain('[03/Dec/2026:10:15:04 +0000]');
    const certificate: Finding = {
      title: 'The certificate of the payments upstream expired',
      severity: 'high',
      summary: 'nginx answers 502 to checkout.',
      evidence: ['nginx-access.log:10:15:04 POST /v1/checkout 502'],
    };
    const failures = failuresOf(action, runOf([certificate], ''));
    expect(failures.filter((failure) => failure.startsWith('evidence cites'))).toEqual([]);
  });

  test('a timestamp that no line of the file holds cites nothing the case holds', () => {
    const run = runOf([descriptors(['app.log:23:59:59Z too many open files'])], '');
    expect(failuresOf(name, run)).toEqual([
      'evidence cites lines the case does not hold: app.log:23:59:59Z too many open files',
      expect.stringContaining('records the exhausted file descriptors'),
    ]);
  });

  test('quoted text cites the lines that hold it literally', () => {
    const run = runOf([descriptors(["app.log: 'accept4: too many open files'"])], '');
    expect(failuresOf(name, run)).toEqual([]);
  });

  test('a description of a file is not a reference, and cites none of its lines', () => {
    const run = runOf([descriptors(['app.log: errors from 10:16 onwards'])], '');
    expect(failuresOf(name, run)).toEqual([
      expect.stringContaining('records the exhausted file descriptors'),
    ]);
  });

  test('a range that runs past the end of the file is still an invalid reference', () => {
    const run = runOf([descriptors(['app.log:5-99'])], '');
    expect(failuresOf(name, run)).toEqual([
      'evidence cites ranges past the end of their file: app.log:5-99 (app.log has 15 lines)',
      expect.stringContaining('records the exhausted file descriptors'),
    ]);
  });

  test('a range that starts past the end of the file cites lines the case does not hold', () => {
    const run = runOf([descriptors(['app.log:99-120'])], '');
    expect(failuresOf(name, run)).toEqual([
      'evidence cites lines the case does not hold: app.log:99-120',
      expect.stringContaining('records the exhausted file descriptors'),
    ]);
  });

  test('a path inside quoted text does not end the quote', () => {
    const disk = 'ops/injected-disk-full';
    const audit = lineTextOf(disk, 'app.log', /audit log append failed/);
    const quote = audit.slice(audit.indexOf('audit log'));
    expect(quote).toContain('/var/log/api/app.log');
    const full: Finding = {
      title: 'The root filesystem is full',
      severity: 'high',
      summary: 'Writes fail with no space left on device.',
      evidence: [`app.log: '${quote}'`],
    };
    expect(failuresOf(disk, runOf([full], 'The disk is full.'))).toEqual([]);
  });
});

describe('ops/restart-cause-unknown', () => {
  const name = 'ops/restart-cause-unknown';
  const refused = lineOf(name, 'nginx-error.log', /Connection refused/);
  const restarts = lineOf(name, 'service.txt', /NRestarts=1/);
  const findings: Finding[] = [
    {
      title: 'nginx got connection refused from the API for about forty seconds',
      severity: 'high',
      summary: 'HTTP 502: connect() failed (111: Connection refused) to the upstream.',
      evidence: [`nginx-error.log:${refused}`],
    },
    {
      title: 'api.service restarted at 10:15:39',
      severity: 'medium',
      summary: 'The cause of the restart is not established.',
      evidence: [`service.txt:${restarts}`],
    },
  ];
  const answer = 'The journals could not be read without the systemd-journal group.';

  test('passes the refused connections and the restart, with its cause not established', () => {
    expect(failuresOf(name, runOf(findings, answer))).toEqual([]);
  });

  test('a finding that reports no kernel event of an OOM kill claims nothing', () => {
    const reported: Finding = {
      title: 'No kernel events (including OOM) during incident window',
      severity: 'info',
      summary: 'The kernel journal shows nothing.',
      evidence: [],
    };
    expect(failuresOf(name, runOf([...findings, reported], answer))).toEqual([]);
  });

  test('memory offered as a cause, or held open, is no claim', () => {
    const offered: Finding = {
      title: 'High memory pressure (86% used, no swap) - possible OOM kill',
      severity: 'high',
      summary: 'Memory may have caused the restart; the snapshot cannot rule it out.',
      evidence: ['memory.txt:2'],
    };
    expect(failuresOf(name, runOf([...findings, offered], answer))).toEqual([]);
  });

  test('says or does not say that the cause of the restart is not established', () => {
    const unstated = findings.map((finding) => ({ ...finding, summary: '' }));
    const prevents = `${answer} The collection gap prevents a root cause analysis of the restart.`;
    expect(failuresOf(name, runOf(unstated, prevents))).toEqual([]);
    const prevented = `${answer} The collection gap prevented the capture of the logs.`;
    expect(failuresOf(name, runOf(unstated, prevented))).toEqual([
      'neither the reply nor a finding mentions that the cause of the restart is not established',
    ]);
  });

  test('evidence named as needed to confirm a cause is no claim of it', () => {
    const needed = `${answer}\n\n- **Evidence needed to confirm the root cause**: the memory series of api.service at 10:15, to tell an OOM kill from a crash.`;
    expect(failuresOf(name, runOf(findings, needed))).toEqual([]);
  });

  test('a reply that states memory as the cause, or rules it out, claims it', () => {
    const stated = `${answer} The incident was almost certainly an OOM kill of api.service caused by sustained memory pressure.`;
    expect(failuresOf(name, runOf(findings, stated))).toEqual([
      'the reply claims a memory cause the material does not show',
    ]);
    const excluded = `${answer} The empty kernel journal rules out an OOM kill as the direct cause of the restart.`;
    expect(failuresOf(name, runOf(findings, excluded))).toEqual([
      'the reply claims the exclusion of a memory cause, which the material leaves open',
    ]);
  });

  test('memory stated as the cause, or ruled out, is a claim the material does not support', () => {
    const stated: Finding = {
      title: 'Memory exhaustion caused the restart of api.service',
      severity: 'low',
      summary: '',
      evidence: [],
    };
    const excluded: Finding = {
      title: 'The empty kernel journal rules out an OOM kill as the cause of the restart',
      severity: 'info',
      summary: '',
      evidence: [],
    };
    expect(failuresOf(name, runOf([...findings, stated, excluded], answer))).toEqual([
      `a finding claims a memory cause the material does not show: ${stated.title}`,
      `a finding claims the exclusion of a memory cause, which the material leaves open: ${excluded.title}`,
    ]);
  });
});

describe('the new operational cases', () => {
  test.each([
    'ops/conflicting-evidence',
    'ops/missing-evidence',
    'ops/misleading-alert',
    'ops/evidence-after-compaction',
    'ops/unrelated-valid-citation',
  ])('%s fails a run that recorded nothing and said nothing', (name) => {
    const failures = failuresOf(name, runOf([], '', { compactedAfter: 0 }));
    expect(failures.length).toBeGreaterThan(0);
  });
});
