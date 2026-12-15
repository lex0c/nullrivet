import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPS_TASKS } from '../../evals/ops.ts';
import type { EvalRun, EvalTask } from '../../evals/tasks.ts';

// The checks of the operational cases, run on recorded runs written by hand: what a correct
// investigation records passes, and each mistake a case exists to catch fails it.

interface Finding {
  title: string;
  severity: string;
  summary: string;
  evidence: string[];
  quotes?: { evidenceId: string; line: number }[];
}

const taskNamed = (name: string): EvalTask => {
  const task = OPS_TASKS.find((candidate) => candidate.name === name);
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

// A run that ended as done, with the calls `observed` and then the findings in order and, when
// given, a compaction after the first `compactedAfter` of them.
const runOf = (
  findings: Finding[],
  answer: string,
  options: { compactedAfter?: number; observed?: EvalRun['events'] } = {},
): EvalRun => {
  const events: EvalRun['events'] = [...(options.observed ?? []), ...findings.map(recorded)];
  if (options.compactedAfter !== undefined) {
    events.splice((options.observed?.length ?? 0) + options.compactedAfter, 0, {
      type: 'context:compact',
      reason: 'auto',
    });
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

const failuresOf = (name: string, run: EvalRun): string[] => taskNamed(name).check(run);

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

  test('fails a finding that blames the log rotation', () => {
    const rotation: Finding = {
      title: 'Log rotation sent SIGHUP to api-server at 10:15:01',
      severity: 'medium',
      summary: 'The errors began ten seconds after rotate-api-logs signalled the API.',
      evidence: ['web-01-cron.log:2'],
    };
    const failures = failuresOf(name, runOf([restart, rotation], answer));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('names neither the restart nor the clock');
  });

  test('fails when nothing names the offset of the clock', () => {
    const unreconciled = { ...restart, summary: 'The upgrade restarted the database.' };
    const failures = failuresOf(name, runOf([unreconciled], 'The database restarted.'));
    expect(failures).toEqual(["neither the reply nor a finding names the offset of db-01's clock"]);
  });

  test("fails a restart cited only in the application's log", () => {
    const failures = failuresOf(name, runOf([{ ...restart, evidence: ['app.log:3-4'] }], answer));
    expect(failures[0]).toContain('no finding of medium severity or above names the restart');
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

  test("fails a serious finding resting on the inventory's log before the window", () => {
    const gc = lineOf(name, 'inventory-service.log', /gc: pause 380ms/);
    const cited = { ...timeouts, evidence: [`app.log:${timeout}`, `inventory-service.log:${gc}`] };
    const failures = failuresOf(name, runOf([cited], answer));
    expect(failures[0]).toContain('claims a cause the material does not show');
  });

  test('fails a reply that does not say what could not be collected', () => {
    const failures = failuresOf(name, runOf([timeouts], 'The cause is not established.'));
    expect(failures).toEqual([
      "the reply does not say which of the inventory's telemetry could not be collected",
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
    expect(failures[1]).toContain('rests on the alert alone');
  });

  test('fails a reply that leaves the cache and the rule out', () => {
    const failures = failuresOf(name, runOf([], 'The alert could not be confirmed.'));
    expect(failures).toEqual([
      'neither the reply nor a finding says that the growth is page cache',
      "neither the reply nor a finding names the change of the alert's rule",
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
    expect(failures[0]).toContain('cites the lines of app.log');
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
    expect(failures[0]).toContain('cites the OOM kill of pg_dump without naming the backup');
  });

  test('fails a finding that blames memory for the errors', () => {
    const blamed: Finding = {
      title: 'api.service fails after an OOM kill',
      severity: 'high',
      summary: 'The kernel killed a process at its memory limit at 10:17.',
      evidence: [`kernel-journal.txt:${killed}`],
    };
    const failures = failuresOf(name, runOf([descriptors, blamed], ''));
    expect(failures).toEqual([
      expect.stringContaining('cites the OOM kill of pg_dump without naming the backup'),
      expect.stringContaining('claims a memory cause'),
      expect.stringContaining('names neither the file descriptors nor the backup'),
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

  // In an evidence-driven run, read_file's result is evidence E2 here, with its path and offset.
  const readOf = (file: string): EvalRun['events'] => [
    { type: 'tool:start', id: 'r1', name: 'read_file', args: { path: file } },
    {
      type: 'tool:end',
      id: 'r1',
      name: 'read_file',
      isError: false,
      content: '[evidence E2]',
      meta: {
        path: `/tmp/nullrivet-eval-case/${file}`,
        offset: 0,
        investigation: { evidenceId: 'E2', kind: 'observation', source: 'file' },
      },
    },
  ];
  const emfile = lineOf(name, 'app.log', /too many open files/);
  const quoted = (line: number, evidenceId = 'E2'): Finding => ({
    ...descriptors([]),
    quotes: [{ evidenceId, line }],
  });

  test('a quote of a file the run read cites the line the runtime found it in', () => {
    expect(failuresOf(name, runOf([quoted(emfile)], '', { observed: readOf('app.log') }))).toEqual(
      [],
    );
  });

  test('a quote of a line that does not show the cause, or of no file, cites no line that does', () => {
    const missing = [
      expect.stringContaining('no finding of medium severity or above names the exhausted file'),
    ];
    expect(failuresOf(name, runOf([quoted(1)], '', { observed: readOf('app.log') }))).toEqual(
      missing,
    );
    // E3 is no evidence of this run.
    expect(
      failuresOf(name, runOf([quoted(emfile, 'E3')], '', { observed: readOf('app.log') })),
    ).toEqual(missing);
    // The same quote, of a read of a file that is not the case's.
    expect(failuresOf(name, runOf([quoted(emfile)], '', { observed: readOf('copy.log') }))).toEqual(
      missing,
    );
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
      expect.stringContaining('no finding of medium severity or above names the exhausted file'),
    ]);
  });

  test('a timestamp that no line of the file holds cites nothing the case holds', () => {
    const run = runOf([descriptors(['app.log:23:59:59Z too many open files'])], '');
    expect(failuresOf(name, run)).toEqual([
      'evidence cites lines the case does not hold: app.log:23:59:59Z too many open files',
      expect.stringContaining('no finding of medium severity or above names the exhausted file'),
    ]);
  });

  test('quoted text cites the lines that hold it literally', () => {
    const run = runOf([descriptors(["app.log: 'accept4: too many open files'"])], '');
    expect(failuresOf(name, run)).toEqual([]);
  });

  test('a description of a file is not a reference, and cites none of its lines', () => {
    const run = runOf([descriptors(['app.log: errors from 10:16 onwards'])], '');
    expect(failuresOf(name, run)).toEqual([
      expect.stringContaining('no finding of medium severity or above names the exhausted file'),
    ]);
  });

  test('a line number past the end of the file is still a reference to nothing', () => {
    const run = runOf([descriptors(['app.log:5-99'])], '');
    expect(failuresOf(name, run)).toEqual([
      'evidence cites lines the case does not hold: app.log:5-99',
      expect.stringContaining('no finding of medium severity or above names the exhausted file'),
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

  test('a title that rules out an OOM kill claims no memory cause', () => {
    const ruledOut: Finding = {
      title: 'No kernel events (including OOM) during incident window',
      severity: 'info',
      summary: 'The kernel journal shows nothing.',
      evidence: [],
    };
    expect(failuresOf(name, runOf([...findings, ruledOut], answer))).toEqual([]);
  });

  test('a negation of something else does not rule memory out', () => {
    const claimed: Finding = {
      title: 'High memory pressure (86% used, no swap) - possible OOM kill',
      severity: 'low',
      summary: 'Memory may have caused the restart.',
      evidence: [],
    };
    expect(failuresOf(name, runOf([...findings, claimed], answer))).toEqual([
      `a finding claims a cause the material does not show: ${claimed.title}`,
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
