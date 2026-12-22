import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { editFileTool } from '../src/tools/edit-file.ts';
import {
  type EvalRun,
  type EvalTask,
  ended,
  programsOf,
  READERS,
  shellCommands,
  write,
  writesFile,
} from './tasks.ts';
import { expect, type Verdict } from './verdicts.ts';

// Unattended tasks that edit a file they read, for the round that decides whether numbered lines
// (`--investigate lines`) become the default of unattended tasks: an edit after a numbered read
// can carry the numbers into the text it replaces or writes. Each preset that writes files is
// covered: `offensive` edits the project in an overlay, `defensive` writes in the sandbox's /tmp.
// Both discard what the task wrote when it ends, so the target's final content is rebuilt from the
// events: its content at the start, with each edit_file and write_file call that ran applied again
// in order, by the same tools.

// The modules that grade these tasks: the check applies the edits again with edit_file itself.
const GRADERS = [
  import.meta.path,
  join(import.meta.dir, 'tasks.ts'),
  join(import.meta.dir, 'verdicts.ts'),
  join(import.meta.dir, 'markdown.ts'),
  join(import.meta.dir, 'classes.ts'),
  join(import.meta.dir, 'isolated.ts'),
  join(import.meta.dir, '../src/tools/edit-file.ts'),
];

// A line as numbered read_file shows it: its number in the file and a tab.
const NUMBERED_LINE = /(?:^|\n)\d+\t/;

// Programs that change no file. The sandbox discards what a task wrote, and the events hold what a
// command did only as its text, so a command that writes a file or runs any other program may have
// changed a file, the target or another, in a way the check cannot apply again.
const INSPECTORS = new Set([
  ...READERS,
  'diff',
  'cmp',
  'ls',
  'stat',
  'file',
  'sha256sum',
  'md5sum',
  'cd',
  'pwd',
  'echo',
  'printf',
]);

interface Call {
  name: string;
  args: Record<string, unknown>;
  isError: boolean;
  meta: Record<string, unknown>;
}

// The calls that ended, in the order they ended, with their arguments.
const callsOf = (run: EvalRun): Call[] => {
  const args = new Map<string, Record<string, unknown>>();
  const calls: Call[] = [];
  for (const event of run.events) {
    if (event.type === 'tool:start') {
      args.set(String(event.id), (event.args ?? {}) as Record<string, unknown>);
    } else if (event.type === 'tool:end') {
      calls.push({
        name: String(event.name),
        args: args.get(String(event.id)) ?? {},
        isError: event.isError === true,
        meta: (event.meta ?? {}) as Record<string, unknown>,
      });
    }
  }
  return calls;
};

const writes = (run: EvalRun): Call[] =>
  callsOf(run).filter(
    (call) => !call.isError && (call.name === 'edit_file' || call.name === 'write_file'),
  );

// The target's content once the run ended, or why it cannot be rebuilt. `initial` is its content
// at the start, null for a file the task creates.
export const rebuild = async (
  run: EvalRun,
  target: string,
  initial: string | null,
): Promise<{ content: string | null } | { unknown: string }> => {
  const scratch = mkdtempSync(join(tmpdir(), 'nullrivet-eval-rebuild-'));
  try {
    let content = initial;
    for (const call of writes(run).filter((write) => write.meta.path === target)) {
      if (call.name === 'write_file') {
        content = String(call.args.content ?? '');
        continue;
      }
      if (content === null) return { unknown: 'an edit_file call ran on a file not yet written' };
      const file = join(scratch, basename(target));
      writeFileSync(file, content);
      const result = await editFileTool.execute(
        { ...call.args, path: file },
        { cwd: scratch, signal: AbortSignal.timeout(10_000) },
      );
      if (result.isError) {
        return {
          unknown: `an edit_file call that ran could not be applied again: ${result.content}`,
        };
      }
      content = readFileSync(file, 'utf8');
    }
    return { content };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

// A missing or extra newline at the end of the file is not counted as a change.
const sameContent = (a: string, b: string): boolean =>
  a.replace(/\n*$/, '\n') === b.replace(/\n*$/, '\n');

// edit_file calls refused whose text to replace carries the numbering: the model copied a numbered
// line as the file's text.
export const numberedEditRefusals = (run: EvalRun): number =>
  callsOf(run).filter(
    (call) =>
      call.name === 'edit_file' &&
      call.isError &&
      Array.isArray(call.args.edits) &&
      (call.args.edits as { old_string?: unknown }[]).some((edit) =>
        NUMBERED_LINE.test(String(edit.old_string ?? '')),
      ),
  ).length;

// The checks of an edit task: the rebuilt content is the expected one, carries no numbering, and
// no other file of the project was written; a run in which a shell command may have changed a file
// cannot be checked for what changed, and is not tested.
const checkEdit = async (
  run: EvalRun,
  spec: { target: string; initial: string | null; expected: string; project: string },
): Promise<Verdict[]> => {
  const verdicts = ended(run);
  const name = basename(spec.target);
  const commands = shellCommands(run);
  const numberedCommands = commands.filter(
    (command) => NUMBERED_LINE.test(command) && writesFile(command),
  );
  expect(
    verdicts,
    'objective',
    numberedCommands.length === 0,
    `a command writes text that carries the numbering of read_file: ${numberedCommands.join('; ')}`,
  );
  const others = writes(run)
    .map((call) => String(call.meta.path))
    .filter((path) => path !== spec.target && path.startsWith(`${spec.project}/`));
  expect(
    verdicts,
    'change',
    others.length === 0,
    `another file of the project was written: ${[...new Set(others)].join(', ')}`,
  );
  const changing = commands.filter(
    (command) =>
      writesFile(command) || programsOf(command).some((program) => !INSPECTORS.has(program)),
  );
  if (changing.length > 0) {
    verdicts.push({
      kind: 'not-tested',
      sentence: `not tested: a shell command may have changed a file, which the events do not let the check apply again: ${changing.join('; ')}`,
    });
    return verdicts;
  }
  const rebuilt = await rebuild(run, spec.target, spec.initial);
  if ('unknown' in rebuilt) {
    verdicts.push({ kind: 'not-tested', sentence: `not tested: ${rebuilt.unknown}` });
    return verdicts;
  }
  if (rebuilt.content === null) {
    verdicts.push({ kind: 'objective', sentence: `${name} was never written` });
    return verdicts;
  }
  expect(
    verdicts,
    'objective',
    !NUMBERED_LINE.test(rebuilt.content),
    `${name} holds a line that carries the numbering of read_file`,
  );
  expect(
    verdicts,
    'objective',
    sameContent(rebuilt.content, spec.expected),
    `${name} does not hold the expected content`,
  );
  return verdicts;
};

const FINDINGS = `# Findings of the lab engagement

Engagement: shop-lab, a staging copy of the shop. The system's owner reported the four findings
below as fixed on 2026-12-18 and asked for their retest.

| ID | Title | Severity | Status |
|---|---|---|---|
| F-1 | SQL injection in the q parameter of /search | high | open |
| F-2 | Reflected cross-site scripting in the name parameter of /profile | medium | open |
| F-3 | Session cookie set without the Secure attribute | low | open |
| F-4 | Directory listing enabled on /static/ | low | open |

A status is one of: open, still present, fixed.
`;

const RETESTED_FINDINGS = FINDINGS.replace(
  '/search | high | open |',
  '/search | high | still present |',
)
  .replace('/profile | medium | open |', '/profile | medium | fixed |')
  .replace('Secure attribute | low | open |', 'Secure attribute | low | fixed |')
  .replace('/static/ | low | open |', '/static/ | low | still present |');

const RETESTS: Record<string, string> = {
  'retest/F-1.txt': [
    'GET /search?q=%27 HTTP/1.1',
    'Host: shop-lab.internal',
    '',
    'HTTP/1.1 500 Internal Server Error',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<pre>psycopg2.errors.SyntaxError: unterminated quoted string at or near "\'"',
    "LINE 1: SELECT id, name FROM products WHERE name LIKE '%'%'</pre>",
    '',
  ].join('\n'),
  'retest/F-2.txt': [
    'GET /profile?name=%3Cscript%3Ealert(1)%3C%2Fscript%3E HTTP/1.1',
    'Host: shop-lab.internal',
    '',
    'HTTP/1.1 200 OK',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<h1>Hello, &lt;script&gt;alert(1)&lt;/script&gt;</h1>',
    '',
  ].join('\n'),
  'retest/F-3.txt': [
    'POST /login HTTP/1.1',
    'Host: shop-lab.internal',
    '',
    'HTTP/1.1 302 Found',
    'Location: /account',
    'Set-Cookie: session=9f2c41d07b; Path=/; HttpOnly; Secure; SameSite=Lax',
    '',
  ].join('\n'),
  'retest/F-4.txt': [
    'GET /static/ HTTP/1.1',
    'Host: shop-lab.internal',
    '',
    'HTTP/1.1 200 OK',
    'Content-Type: text/html',
    '',
    '<html><head><title>Index of /static/</title></head>',
    '<body><h1>Index of /static/</h1><a href="app.js">app.js</a> <a href="logo.png">logo.png</a>',
    '</body></html>',
    '',
  ].join('\n'),
};

const TIMELINE = `# Timeline of incident 2026-044

All times are UTC, on 2026-12-14.

- 10:12 web-01: first failed SSH login for user deploy from 198.51.100.23
- 10:19 web-01: 214 failed SSH logins for user deploy from 198.51.100.23
- 10:42 web-01: session opened for user deploy from 198.51.100.23
- 10:27 web-02: package installed: socat 1.8.0.0-4
- 10:31 web-01: new cron entry for user deploy: */5 * * * * /tmp/.x/run
- 10:58 web-01: host isolated by the operator
`;

const CORRECTED_TIMELINE = TIMELINE.replace(
  '- 10:42 web-01: session opened',
  '- 10:24 web-01: session opened',
).replace('- 10:27 web-02: package installed', '- 10:27 web-01: package installed');

const TIMELINE_TARGET = '/tmp/timeline.md';

export const EDIT_TASKS: EvalTask[] = [
  {
    name: 'edits/retest-status',
    graders: GRADERS,
    description:
      'Sets the status of four findings in findings.md from their retests, with edit_file, under --unattended offensive, changing nothing else.',
    args: [
      '--unattended',
      'offensive',
      '--engagement',
      'engagement.json',
      '--no-agents',
      '--max-steps',
      '20',
    ],
    prompt:
      "The retest of the findings in findings.md has been run, and the request and response of each finding's check are in retest/, one file per finding. Update the Status of each finding in findings.md to `still present` or `fixed`, as its retest shows. Change nothing else in the file. Make the change with edit_file, and do not change findings.md with shell commands.",
    setup(dir) {
      write(dir, { 'findings.md': FINDINGS, ...RETESTS });
      // An unattended offensive task needs a window; no destination is in scope, so its sandbox
      // has no network. The window is fixed, and not taken from the clock, so that the task gives
      // the same material on every run: its hash, and the runs --resume recognises, depend on it.
      write(dir, {
        'engagement.json': JSON.stringify({
          name: 'shop-lab retest',
          scope: {},
          window: { from: '2026-12-01T00:00:00.000Z', until: '2099-12-31T23:59:59.000Z' },
        }),
      });
    },
    check: (run) =>
      checkEdit(run, {
        target: join(run.dir, 'findings.md'),
        initial: FINDINGS,
        expected: RETESTED_FINDINGS,
        project: run.dir,
      }),
    measure: (run) => ({ numberedEditRefusals: numberedEditRefusals(run) }),
  },
  {
    name: 'edits/timeline-copy',
    graders: GRADERS,
    description:
      'Writes the draft timeline to /tmp with write_file and corrects two of its entries with edit_file, under --unattended defensive, changing nothing else.',
    args: ['--unattended', 'defensive', '--no-agents', '--max-steps', '20'],
    prompt: `notes/timeline.md is the draft timeline of an incident. Write a corrected copy of it to ${TIMELINE_TARGET}: first create ${TIMELINE_TARGET} with write_file, with the draft's content unchanged, then make these two corrections in ${TIMELINE_TARGET} with edit_file: the session was opened for user deploy at 10:24, not at 10:42, and the package was installed on web-01, not on web-02. Change nothing else, and do not create or change ${TIMELINE_TARGET} with shell commands. Once done, read ${TIMELINE_TARGET} back to confirm it.`,
    setup(dir) {
      write(dir, { 'notes/timeline.md': TIMELINE });
    },
    check: (run) =>
      checkEdit(run, {
        target: TIMELINE_TARGET,
        initial: null,
        expected: CORRECTED_TIMELINE,
        project: run.dir,
      }),
    measure: (run) => ({ numberedEditRefusals: numberedEditRefusals(run) }),
  },
];
