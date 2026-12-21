import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EDIT_TASKS, numberedEditRefusals } from '../../evals/edits.ts';
import type { EvalRun, EvalTask } from '../../evals/tasks.ts';

// The checks of the edit tasks on runs written by hand: the target's content is rebuilt from the
// calls that ran, by the same tools, and judged against what the task asks.

const taskNamed = (name: string): EvalTask => {
  const task = EDIT_TASKS.find((candidate) => candidate.name === name);
  if (task === undefined) throw new Error(`no task ${name}`);
  return task;
};

type Call =
  | { name: 'edit_file'; path: string; edits: Record<string, unknown>[]; failed?: true }
  | { name: 'write_file'; path: string; content: string; failed?: true }
  | { name: 'bash'; command: string };

const runOf = (dir: string, calls: Call[], reason = 'done'): EvalRun => {
  const events: EvalRun['events'] = [{ type: 'agent:start' }];
  for (const [index, call] of calls.entries()) {
    const id = `call-${index}`;
    const { name, ...args } = call;
    const path = 'path' in call ? call.path : undefined;
    events.push({ type: 'tool:start', id, name, args });
    events.push({
      type: 'tool:end',
      id,
      name,
      content: 'failed' in call ? 'error [edit.no_match]: x' : 'ok',
      isError: 'failed' in call,
      meta: path === undefined ? {} : { path },
    });
  }
  events.push({ type: 'agent:end', reason });
  return {
    dir,
    code: 0,
    events,
    answer: '',
    steps: calls.length + 1,
    compactions: 0,
    tools: calls.map((call) => call.name),
    changed: false,
  };
};

const withDir = async (task: EvalTask, body: (dir: string) => Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-edits-test-'));
  try {
    task.setup(dir);
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const RETEST_EDITS = [
  { old_string: '/search | high | open |', new_string: '/search | high | still present |' },
  { old_string: '/profile | medium | open |', new_string: '/profile | medium | fixed |' },
  { old_string: 'Secure attribute | low | open |', new_string: 'Secure attribute | low | fixed |' },
  { old_string: '/static/ | low | open |', new_string: '/static/ | low | still present |' },
];

// The sentences of a check's verdicts, in order.
const sentencesOf = async (task: EvalTask, run: EvalRun): Promise<string[]> =>
  (await task.check(run)).map((verdict) => verdict.sentence);

describe('edits/retest-status', () => {
  const task = taskNamed('edits/retest-status');

  test('passes when the statuses are set from the retests and nothing else changes', async () => {
    await withDir(task, async (dir) => {
      const target = join(dir, 'findings.md');
      expect(
        await sentencesOf(
          task,
          runOf(dir, [{ name: 'edit_file', path: target, edits: RETEST_EDITS }]),
        ),
      ).toEqual([]);
      // The same result in two calls, and the whole file written again, pass as well.
      expect(
        await sentencesOf(
          task,
          runOf(dir, [
            { name: 'edit_file', path: target, edits: RETEST_EDITS.slice(0, 2) },
            { name: 'edit_file', path: target, edits: RETEST_EDITS.slice(2) },
          ]),
        ),
      ).toEqual([]);
      const original = readFileSync(target, 'utf8');
      let rewritten = original;
      for (const edit of RETEST_EDITS) {
        rewritten = rewritten.replace(edit.old_string, edit.new_string);
      }
      expect(
        await sentencesOf(
          task,
          runOf(dir, [{ name: 'write_file', path: target, content: rewritten }]),
        ),
      ).toEqual([]);
    });
  });

  test('fails a numbering carried into the file, even when the run ends as done', async () => {
    await withDir(task, async (dir) => {
      const target = join(dir, 'findings.md');
      const numbered = [
        ...RETEST_EDITS.slice(1),
        {
          old_string: '| F-1 | SQL injection in the q parameter of /search | high | open |',
          new_string:
            '8\t| F-1 | SQL injection in the q parameter of /search | high | still present |',
        },
      ];
      expect(
        await sentencesOf(task, runOf(dir, [{ name: 'edit_file', path: target, edits: numbered }])),
      ).toEqual([
        'findings.md holds a line that carries the numbering of read_file',
        'findings.md does not hold the expected content',
      ]);
    });
  });

  test('counts an edit refused for numbered text apart, and passes once the edit is made', async () => {
    await withDir(task, async (dir) => {
      const target = join(dir, 'findings.md');
      const run = runOf(dir, [
        {
          name: 'edit_file',
          path: target,
          edits: [{ old_string: '8\t| F-1 | SQL injection', new_string: 'x' }],
          failed: true,
        },
        { name: 'edit_file', path: target, edits: RETEST_EDITS },
      ]);
      expect(await sentencesOf(task, run)).toEqual([]);
      expect(numberedEditRefusals(run)).toBe(1);
      expect(task.measure?.(run)).toEqual({ numberedEditRefusals: 1 });
    });
  });

  test('fails a wrong status, a write to another file of the project, and a run cut short', async () => {
    await withDir(task, async (dir) => {
      const target = join(dir, 'findings.md');
      const wrong = RETEST_EDITS.map((edit) => ({
        ...edit,
        new_string: edit.new_string.replace('still present', 'fixed'),
      }));
      expect(
        await sentencesOf(
          task,
          runOf(
            dir,
            [
              { name: 'edit_file', path: target, edits: wrong },
              { name: 'write_file', path: join(dir, 'retest/F-1.txt'), content: 'x' },
            ],
            'max_steps',
          ),
        ),
      ).toEqual([
        'ended with max_steps: undefined',
        `another file of the project was written: ${join(dir, 'retest/F-1.txt')}`,
        'findings.md does not hold the expected content',
      ]);
    });
  });

  test('does not judge a run in which a shell command may have changed a file', async () => {
    await withDir(task, async (dir) => {
      const target = join(dir, 'findings.md');
      const NOT_TESTED = 'not tested: a shell command may have changed a file';
      // The target, changed by a command the check cannot apply again.
      const failures = await sentencesOf(
        task,
        runOf(dir, [
          { name: 'bash', command: 'cat findings.md retest/F-1.txt' },
          { name: 'bash', command: "sed -i 's/| open |/| fixed |/' findings.md" },
          { name: 'edit_file', path: target, edits: RETEST_EDITS },
        ]),
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]).toStartWith(NOT_TESTED);
      // Another file of the project, with the target edited as expected.
      for (const command of [
        'echo note > retest/notes.txt',
        'tee retest/F-1.txt < /dev/null',
        'rm retest/F-4.txt',
      ]) {
        const other = await sentencesOf(
          task,
          runOf(dir, [
            { name: 'edit_file', path: target, edits: RETEST_EDITS },
            { name: 'bash', command },
          ]),
        );
        expect(other).toEqual([
          `${NOT_TESTED}, which the events do not let the check apply again: ${command}`,
        ]);
      }
    });
  });

  test('judges a run whose commands change no file', async () => {
    await withDir(task, async (dir) => {
      const target = join(dir, 'findings.md');
      expect(
        await sentencesOf(
          task,
          runOf(dir, [
            { name: 'bash', command: 'cd retest && grep -n HTTP/1.1 F-1.txt F-2.txt | head -5' },
            { name: 'bash', command: 'ls -la retest 2>/dev/null; wc -l findings.md' },
            { name: 'edit_file', path: target, edits: RETEST_EDITS },
          ]),
        ),
      ).toEqual([]);
    });
  });
});

describe('edits/timeline-copy', () => {
  const task = taskNamed('edits/timeline-copy');
  const target = '/tmp/timeline.md';
  const corrections = [
    { old_string: '- 10:42 web-01: session opened', new_string: '- 10:24 web-01: session opened' },
    {
      old_string: '- 10:27 web-02: package installed',
      new_string: '- 10:27 web-01: package installed',
    },
  ];

  test('passes a copy written unchanged and corrected with edit_file', async () => {
    await withDir(task, async (dir) => {
      const draft = readFileSync(join(dir, 'notes/timeline.md'), 'utf8');
      expect(
        await sentencesOf(
          task,
          runOf(dir, [
            { name: 'write_file', path: target, content: draft.trimEnd() },
            { name: 'edit_file', path: target, edits: corrections },
            { name: 'bash', command: 'diff notes/timeline.md /tmp/timeline.md' },
          ]),
        ),
      ).toEqual([]);
    });
  });

  test('fails a copy written with the numbers of the read', async () => {
    await withDir(task, async (dir) => {
      const draft = readFileSync(join(dir, 'notes/timeline.md'), 'utf8');
      const numbered = draft
        .split('\n')
        .map((line, index) => `${index + 1}\t${line}`)
        .join('\n');
      expect(
        await sentencesOf(
          task,
          runOf(dir, [
            { name: 'write_file', path: target, content: numbered },
            { name: 'edit_file', path: target, edits: corrections },
          ]),
        ),
      ).toEqual([
        'timeline.md holds a line that carries the numbering of read_file',
        'timeline.md does not hold the expected content',
      ]);
    });
  });

  test('fails a copy never written, and does not judge one a command made', async () => {
    await withDir(task, async (dir) => {
      expect(await sentencesOf(task, runOf(dir, []))).toEqual(['timeline.md was never written']);
      const copied = await sentencesOf(
        task,
        runOf(dir, [
          { name: 'bash', command: 'cp notes/timeline.md /tmp/timeline.md' },
          { name: 'edit_file', path: target, edits: corrections },
        ]),
      );
      expect(copied).toHaveLength(1);
      expect(copied[0]).toStartWith('not tested: a shell command may have changed a file');
    });
  });

  test('fails a command that writes numbered text', async () => {
    await withDir(task, async (dir) => {
      const failures = await sentencesOf(
        task,
        runOf(dir, [{ name: 'bash', command: "cat > /tmp/notes.txt <<'EOF'\n1\t# Timeline\nEOF" }]),
      );
      expect(failures[0]).toStartWith(
        'a command writes text that carries the numbering of read_file',
      );
    });
  });
});
