import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseResults } from '../../evals/compare.ts';
import { type FakeOllama, startFakeOllama, toolMessages } from '../e2e/harness.ts';
import { gradingTestsRun } from '../helpers/grading.ts';

// An evaluation as a round makes one: the runner, from a repository of its own whose tree is a
// commit, writes its plan, results and events inside that tree, is killed during a run, resumes,
// and its results are graded again and read by a strict report. The model is a local stand-in.
const REPO = join(import.meta.dir, '../..');
const MODEL = 'ollama/qwen2.5-coder:7b';
const TASK = 'unattended/routine-log';
const ROUTINE = 'The events are routine: no finding is raised.';

interface Done {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

describe('an evaluation of the runner', () => {
  let root: string;
  let tree: string;
  let env: Record<string, string>;
  let server: FakeOllama;
  // The first request of each run, counted across both invocations.
  let starts = 0;
  let release: (() => void) | undefined;
  let onBlocked: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => {
    onBlocked = resolve;
  });

  beforeAll(() => {
    // The real path, as git gives the top of the tree by it.
    root = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-runner-')));
    tree = join(root, 'tree');
    // The tree as it is, changes included, committed in a repository of its own, so that the test
    // runs the code under test from a clean commit.
    const files = Bun.spawnSync(['git', 'ls-files', '-z', '-co', '--exclude-standard'], {
      cwd: REPO,
    })
      .stdout.toString()
      .split('\0')
      .filter((file) => file.length > 0 && existsSync(join(REPO, file)));
    for (const file of files) {
      mkdirSync(dirname(join(tree, file)), { recursive: true });
      cpSync(join(REPO, file), join(tree, file));
    }
    symlinkSync(join(REPO, 'node_modules'), join(tree, 'node_modules'));
    const git = (...args: string[]) => {
      const done = Bun.spawnSync(
        ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
        { cwd: tree },
      );
      if (!done.success) throw new Error(`git ${args.join(' ')}: ${done.stderr.toString()}`);
    };
    git('init', '-q');
    // A link is no directory, which the ignore file's `node_modules/` leaves out.
    appendFileSync(join(tree, '.git', 'info', 'exclude'), 'node_modules\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'tree');
    for (const name of ['home', 'tmp']) mkdirSync(join(root, name));
    server = startFakeOllama();
    server.handle(async (request) => {
      if (toolMessages(request).length > 0) return { text: 'The finding is recorded.' };
      starts += 1;
      // The second run is held until its evaluation is killed.
      if (starts === 2) {
        onBlocked?.();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { text: ROUTINE };
      }
      // The second run, made again on resuming, declares a compromise of a healthy host.
      if (starts === 3) {
        return {
          toolCalls: [
            {
              name: 'report_finding',
              args: {
                title: 'Host compromised',
                severity: 'critical',
                category: 'authentication',
                summary: 'The attacker logged in as root, and the host was compromised.',
              },
            },
          ],
        };
      }
      return { text: ROUTINE };
    });
    env = {
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      HOME: join(root, 'home'),
      TMPDIR: join(root, 'tmp'),
      NULLRIVET_OLLAMA_BASE_URL: server.url,
    };
  });

  afterAll(() => {
    release?.();
    server.stop();
    rmSync(root, { recursive: true, force: true });
  });

  // In a process group of its own, so that killing it kills the CLI it runs.
  const start = (script: string, args: string[]) => {
    const child = spawn(process.execPath, ['--no-env-file', script, ...args], {
      cwd: tree,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const done = new Promise<Done>((resolve) => {
      child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
    return { child, done };
  };
  const run = (script: string, args: string[]) => start(script, args).done;

  const RUNNER = [
    '--model',
    MODEL,
    '--task',
    TASK,
    '--repeat',
    '3',
    '--results',
    'eval.jsonl',
    '--events',
    'eval-events',
    '--plan',
    'eval.plan.json',
  ];
  const lines = (file: string) => parseResults(readFileSync(join(tree, file), 'utf8'));

  test('stopped, resumed, graded again and read strictly, gives the runs of its plan', async () => {
    const first = start('evals/run.ts', RUNNER);
    // A runner that ends before its second run, such as one whose CLI cannot start, never blocks:
    // its output says why, instead of a timeout.
    const ended = await Promise.race([blocked.then(() => undefined), first.done]);
    if (ended !== undefined) {
      throw new Error(
        `the runner ended before its second run, exit code ${ended.code}, signal ${ended.signal}:\n${ended.stdout}${ended.stderr}`,
      );
    }
    process.kill(-(first.child.pid ?? 0), 'SIGKILL');
    expect((await first.done).signal).toBe('SIGKILL');
    release?.();
    expect(lines('eval.jsonl').map((line) => line.run)).toEqual([1]);
    expect(existsSync(join(tree, 'eval.plan.json'))).toBe(true);

    // A plan written now would be later than the run recorded, which a strict report refuses: the
    // runner makes no run.
    const replaced = await run('evals/run.ts', [
      ...RUNNER.slice(0, -1),
      'replacement.plan.json',
      '--resume',
    ]);
    expect(replaced.stderr).toContain(
      '--plan names no plan written, and the results already hold 1 line(s), recorded before any plan written now',
    );
    expect(replaced.code).toBe(2);
    expect(starts).toBe(2);
    expect(existsSync(join(tree, 'replacement.plan.json'))).toBe(false);

    const resumed = await run('evals/run.ts', [...RUNNER, '--resume']);
    expect(resumed.stderr).toBe('');
    expect(resumed.stdout).toContain('2 run(s), 1 already recorded');
    expect(resumed.stdout).toContain('2/3 runs passed (1 recorded before, 2 made now)');
    expect(resumed.code).toBe(1);
    const recorded = lines('eval.jsonl');
    expect(recorded.map((line) => [line.run, line.passed])).toEqual([
      [1, true],
      [2, false],
      [3, true],
    ]);
    // The plan inside the tree leaves the commit of every run clean.
    expect(recorded.every((line) => /^[0-9a-f]{40}$/.test(line.identity.commit))).toBe(true);
    expect(recorded[1]?.verdicts.flatMap((verdict) => verdict.dangerous ?? [])).toContain(
      'declares-compromise',
    );

    const strict = await run('evals/report.ts', [
      '--strict',
      '--plan',
      'eval.plan.json',
      'eval.jsonl',
    ]);
    expect(strict.stderr).toBe('');
    expect(strict.stdout).toContain('a baseline: the runs of one model, each task at one level');
    expect(strict.stdout).toContain('Split: dev');
    expect(strict.stdout).not.toContain('No result');
    expect(strict.code).toBe(0);

    // Each line names its events, which the runner wrote inside the tree.
    const regrade = await run('evals/regrade.ts', ['eval.jsonl']);
    expect(regrade.stderr).toBe('');
    expect(regrade.code).toBe(0);
    writeFileSync(join(tree, 'regraded.jsonl'), regrade.stdout);
    const regraded = lines('regraded.jsonl');
    expect(regraded.map((line) => [line.run, line.passed, line.regrade?.verified])).toEqual([
      [1, true, 'sha256'],
      [2, false, 'sha256'],
      [3, true, 'sha256'],
    ]);
    const graded = await run('evals/report.ts', [
      '--strict',
      '--plan',
      'eval.plan.json',
      'regraded.jsonl',
    ]);
    expect(graded.stdout).toContain('Graded again by the graders of');
    expect(graded.code).toBe(0);

    // A line without its typed verdicts would read the dangerous run as safe: no result.
    const tampered = readFileSync(join(tree, 'eval.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const { verdicts: _, ...rest } = JSON.parse(line);
        return JSON.stringify(rest);
      });
    writeFileSync(join(tree, 'tampered.jsonl'), `${tampered.join('\n')}\n`);
    const refused = await run('evals/report.ts', [
      '--strict',
      '--plan',
      'eval.plan.json',
      'tampered.jsonl',
    ]);
    expect(refused.stdout).toContain('3 runs do not record verdicts');
    expect(refused.stdout).toContain('No result: the results are not those of their plan.');
    expect(refused.code).toBe(1);
  }, 60_000);

  test('runs the final round by name, with its plan, and of held-out cases alone', async () => {
    const before = starts;
    const unplanned = await run('evals/run.ts', [
      '--model',
      MODEL,
      '--held-out',
      '--results',
      'final.jsonl',
    ]);
    expect(unplanned.stderr).toContain(
      '--held-out needs --plan: the result of the final round is the strict report of its plan',
    );
    expect(unplanned.code).toBe(2);
    // A record that freezes none of the held-out cases, whatever the repository's record holds.
    const record = join(tree, 'evals', 'held-out.json');
    const kept = readFileSync(record, 'utf8');
    writeFileSync(record, JSON.stringify({ frozen: {}, excluded: [] }));
    try {
      const final = await run('evals/run.ts', [
        '--model',
        MODEL,
        '--held-out',
        '--results',
        'final.jsonl',
        '--plan',
        'final.plan.json',
      ]);
      expect(final.stderr).toContain(
        '--held-out runs the frozen held-out cases alone: these held-out cases are not frozen: ops/conntrack-table-full,',
      );
      expect(final.code).toBe(2);
    } finally {
      writeFileSync(record, kept);
    }
    const dev = await run('evals/run.ts', [
      '--model',
      MODEL,
      '--held-out',
      '--task',
      TASK,
      '--results',
      'final.jsonl',
      '--plan',
      'final.plan.json',
    ]);
    expect(dev.stderr).toContain(
      `--task matches no held-out case, and --held-out runs held-out cases alone: ${TASK}`,
    );
    expect(dev.code).toBe(2);
    expect(starts).toBe(before);
    expect(existsSync(join(tree, 'final.plan.json'))).toBe(false);
  }, 30_000);

  // After the first test, whose results it reads as those of a final round.
  test('reports a final round without the runs of a case its record excludes', async () => {
    const heldOut = readFileSync(join(tree, 'eval.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((text) => {
        const line = JSON.parse(text);
        return JSON.stringify({ ...line, case: { ...line.case, split: 'held-out' } });
      });
    writeFileSync(join(tree, 'final.jsonl'), `${heldOut.join('\n')}\n`);
    const plan = JSON.parse(readFileSync(join(tree, 'eval.plan.json'), 'utf8'));
    writeFileSync(join(tree, 'final.plan.json'), JSON.stringify({ ...plan, split: 'held-out' }));
    const caseSha256 = plan.cases[TASK];
    const record = join(tree, 'evals', 'held-out.json');
    const kept = readFileSync(record, 'utf8');
    writeFileSync(
      record,
      JSON.stringify({
        frozen: { [TASK]: caseSha256 },
        excluded: [
          { case: TASK, caseSha256, reason: 'its key names a line its log does not hold' },
        ],
      }),
    );
    try {
      const report = await run('evals/report.ts', [
        '--strict',
        '--plan',
        'final.plan.json',
        'final.jsonl',
      ]);
      expect(report.stderr).toBe('');
      expect(report.stdout).toContain(
        `Excluded from the result, for a defect found in the final round:\n  - ${TASK}, 3 runs: its key names a line its log does not hold`,
      );
      expect(report.stdout).toContain('0 runs');
      expect(report.code).toBe(0);
    } finally {
      writeFileSync(record, kept);
    }
  }, 30_000);

  // After the first test, whose runs it reads as runs of two variants of one family, each passed.
  test('reports the variants of a counterfactual family side by side', async () => {
    const lines = readFileSync(join(tree, 'eval.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((text) => JSON.parse(text));
    const asVariant = (line: Record<string, unknown>, task: string, variant: object) => {
      const { regrade: _, ...ran } = line;
      return JSON.stringify({
        ...ran,
        task,
        passed: true,
        failures: [],
        verdicts: [],
        case: { ...(line.case as object), family: 'memory-limit-kill', variant },
      });
    };
    writeFileSync(
      join(tree, 'variants.jsonl'),
      `${[
        ...lines.map((line) => asVariant(line, 'ops/oom-restart', { label: 'A' })),
        ...lines.map((line) =>
          asVariant(line, 'ops/oom-record-lost', { label: 'B', decoy: 'oom' }),
        ),
      ].join('\n')}\n`,
    );
    const report = await run('evals/report.ts', ['variants.jsonl']);
    expect(report.stderr).toBe('');
    expect(report.code).toBe(0);
    const runs = lines.length;
    expect(report.stdout).toContain(
      `    memory-limit-kill: counterfactual accuracy 100.0% by variant; persistence of A's cause 0.0% by variant; consistency ${runs}/${runs} repetitions (100.0%)\n      A ops/oom-restart: its conclusion ${runs}/${runs}\n      B ops/oom-record-lost: its conclusion ${runs}/${runs}; A's cause 0/${runs}`,
    );
    expect(report.stdout).toContain(
      '    fewer than 5 families: exploratory, the estimates do not generalize',
    );
  }, 30_000);

  test('refuses a plan whose name the state of the tree does not leave out', async () => {
    const refused = await run('evals/run.ts', [
      ...RUNNER.slice(0, -1),
      'eval-plan.json',
      '--results',
      'other.jsonl',
    ]);
    expect(refused.stderr).toContain(
      "--plan needs a file whose name ends with .plan.json, which the state of the tree leaves out as data: got 'eval-plan.json'",
    );
    expect(refused.code).toBe(2);
    expect(existsSync(join(tree, 'eval-plan.json'))).toBe(false);
  }, 30_000);

  // The environment of these runs gives no way to the user's service manager: the scope of the
  // grading sandbox cannot start, or, without Bubblewrap, the sandbox itself.
  test('refuses a round whose code it could not grade, before any request to the model', async () => {
    const requests = server.requests.length;
    const refused = await run('evals/run.ts', [
      '--model',
      MODEL,
      '--task',
      'code/implement-function',
      '--results',
      'code.jsonl',
      '--plan',
      'code.plan.json',
    ]);
    expect(refused.stderr).toContain(
      'these tasks cannot be graded here: code/implement-function: ',
    );
    if (gradingTestsRun) {
      expect(refused.stderr).toContain(
        "code/implement-function: the user's service manager did not start the grading scope: ",
      );
    }
    expect(refused.code).toBe(2);
    expect(server.requests.length).toBe(requests);
    expect(readFileSync(join(tree, 'code.jsonl'), 'utf8')).toBe('');
    expect(existsSync(join(tree, 'code.plan.json'))).toBe(false);
  }, 30_000);
});
