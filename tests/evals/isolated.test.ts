import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  endingOf,
  endingText,
  GRADING_LIMITS,
  parseReport,
  runIsolated,
  type ScopeOutcome,
} from '../../evals/isolated.ts';
import { cgroupOf } from '../../src/sandbox/network/scoped.ts';
import { gradingTestsRun } from '../helpers/grading.ts';

const directories: string[] = [];
afterAll(() => {
  for (const dir of directories) rmSync(dir, { recursive: true, force: true });
});

const directory = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-isolated-'));
  directories.push(dir);
  return dir;
};

describe('the ending of a grading command', () => {
  const CGROUP = '/user.slice/user-1000.slice/user@1000.service/app.slice/unit.scope';
  const HELD = {
    cgroup: CGROUP,
    'memory.max': String(GRADING_LIMITS.memoryBytes),
    'memory.swap.max': '0',
    'pids.max': String(GRADING_LIMITS.tasks),
  };
  const ENDED = {
    status: '0',
    'memory.events.oom': '0',
    'memory.events.oom_kill': '0',
    'pids.events.max': '0',
  };
  const report = (values: Record<string, string>) => new Map(Object.entries(values));
  const outcome = (overrides: Partial<ScopeOutcome>): ScopeOutcome => ({
    unit: 'unit',
    limits: GRADING_LIMITS,
    timeoutMs: 60_000,
    report: report({ ...HELD, ...ENDED }),
    timedOut: false,
    stderr: '',
    exitCode: 0,
    hostSwap: false,
    ...overrides,
  });

  test('is its exit code when it reached no limit', () => {
    expect(endingOf(outcome({}))).toEqual({ kind: 'exit', code: 0 });
    expect(endingOf(outcome({ report: report({ ...HELD, ...ENDED, status: '1' }) }))).toEqual({
      kind: 'exit',
      code: 1,
    });
  });

  test('is its process limit when a process was refused, whatever its exit code', () => {
    expect(
      endingOf(outcome({ report: report({ ...HELD, ...ENDED, 'pids.events.max': '3' }) })),
    ).toEqual({ kind: 'tasks', tasks: GRADING_LIMITS.tasks });
  });

  test('is its memory limit when the kernel found no memory, before its process limit', () => {
    const exhausted = { ...HELD, ...ENDED, status: '137', 'pids.events.max': '2' };
    expect(
      endingOf(outcome({ report: report({ ...exhausted, 'memory.events.oom_kill': '1' }) })),
    ).toEqual({ kind: 'memory', bytes: GRADING_LIMITS.memoryBytes });
    expect(
      endingOf(outcome({ report: report({ ...exhausted, 'memory.events.oom': '1' }) })),
    ).toEqual({ kind: 'memory', bytes: GRADING_LIMITS.memoryBytes });
  });

  test('is its time limit when it was killed at its timeout, before any other limit', () => {
    expect(
      endingOf(outcome({ report: report(HELD), timedOut: true, exitCode: null, timeoutMs: 1_500 })),
    ).toEqual({ kind: 'time', ms: 1_500 });
  });

  test('is an error, saying why, when the scope did not start', () => {
    const stderr =
      'Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined\nmore';
    expect(() => endingOf(outcome({ report: null, stderr, exitCode: 1 }))).toThrow(
      "the user's service manager did not start the grading scope: Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined",
    );
    expect(() => endingOf(outcome({ report: null, exitCode: 1 }))).toThrow(
      "the user's service manager did not start the grading scope: systemd-run exited with code 1",
    );
    expect(() => endingOf(outcome({ report: null, timedOut: true, exitCode: null }))).toThrow(
      "the user's service manager did not start the grading scope: it did not start within 60 s",
    );
  });

  test('is an error when the scope does not hold a limit, as with a controller not delegated', () => {
    expect(() =>
      endingOf(outcome({ report: report({ ...HELD, ...ENDED, 'pids.max': 'absent' }) })),
    ).toThrow('the grading scope does not hold its limits: pids.max is absent instead of 128');
    expect(() =>
      endingOf(outcome({ report: report({ ...HELD, ...ENDED, 'memory.max': 'max' }) })),
    ).toThrow('the grading scope does not hold its limits: memory.max is max instead of 536870912');
    // Not even with a timeout: the command did not run with its limits.
    expect(() =>
      endingOf(outcome({ report: report({ ...HELD, 'pids.max': '4096' }), timedOut: true })),
    ).toThrow('pids.max is 4096 instead of 128');
  });

  test('needs no swap limit only on a host without swap', () => {
    const unaccounted = report({ ...HELD, ...ENDED, 'memory.swap.max': 'absent' });
    expect(endingOf(outcome({ report: unaccounted }))).toEqual({ kind: 'exit', code: 0 });
    expect(() => endingOf(outcome({ report: unaccounted, hostSwap: true }))).toThrow(
      'memory.swap.max is absent instead of 0',
    );
    expect(() =>
      endingOf(outcome({ report: report({ ...HELD, ...ENDED, 'memory.swap.max': 'max' }) })),
    ).toThrow('memory.swap.max is max instead of 0');
  });

  test('is an error on a host without cgroup v2', () => {
    expect(() => endingOf(outcome({ report: report({ ...HELD, ...ENDED, cgroup: '' }) }))).toThrow(
      'the grading scope is in no cgroup v2 hierarchy, which its limits need',
    );
  });

  test('is an error when the command ran in another cgroup than its scope', () => {
    expect(() =>
      endingOf(
        outcome({ report: report({ ...HELD, ...ENDED, cgroup: '/user.slice/other.scope' }) }),
      ),
    ).toThrow(
      'the grading command ran in the cgroup /user.slice/other.scope, not in its scope unit.scope',
    );
  });

  test('is an error when the shell did not report how the command ended', () => {
    expect(() => endingOf(outcome({ report: report(HELD) }))).toThrow(
      'the grading scope ended before its shell reported how the command ended',
    );
    expect(() =>
      endingOf(outcome({ report: report({ ...HELD, status: '0', 'memory.events.oom': '0' }) })),
    ).toThrow('the report of the grading scope has no memory.events.oom_kill');
  });

  test('is read from the lines of the report', () => {
    expect(parseReport('cgroup=/a.scope\nmemory.events.oom_kill=0\n\n')).toEqual(
      new Map([
        ['cgroup', '/a.scope'],
        ['memory.events.oom_kill', '0'],
      ]),
    );
    expect(parseReport(null)).toBeNull();
  });

  test('is said with the limit it reached', () => {
    expect(endingText({ kind: 'exit', code: 2 })).toBe('the command exited with code 2');
    expect(endingText({ kind: 'time', ms: 60_000 })).toBe(
      'the command did not end within its time limit of 60 s',
    );
    expect(endingText({ kind: 'memory', bytes: 512 * 1024 * 1024 })).toBe(
      'the command reached its memory limit of 512 MiB',
    );
    expect(endingText({ kind: 'tasks', tasks: 128 })).toBe(
      'the command reached its limit of 128 processes and threads',
    );
  });
});

describe.skipIf(!gradingTestsRun)('the grading sandbox', () => {
  const TIGHT = { memoryBytes: 64 * 1024 * 1024, tasks: 32 };
  const HOG = 'held = []\nwhile True:\n    held.append(bytearray(8 << 20))';
  // Starts 64 processes, leaves out those refused, and exits with 0 whatever it could start.
  const FORKS = [
    'import subprocess',
    'started = []',
    'for _ in range(64):',
    '    try:',
    "        started.append(subprocess.Popen(['sleep', '5']))",
    '    except OSError:',
    '        pass',
    'for process in started:',
    '    process.kill()',
  ].join('\n');
  const ISOLATED = join(import.meta.dir, '../../evals/isolated.ts');

  // A runner of its own that grades `command` and prints how it ended, so that a test can find its
  // scope while it runs, or kill it.
  const childRunner = (dir: string, command: string[], timeoutMs: number) =>
    Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        '-e',
        `import { runIsolated } from ${JSON.stringify(ISOLATED)};\nconsole.log(JSON.stringify(runIsolated(${JSON.stringify(dir)}, ${JSON.stringify(command)}, { timeoutMs: ${timeoutMs} })));`,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );

  // The cgroup of a grading scope of the runner `pid`, found through a process in it.
  const scopeOf = (pid: number): string | null => {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const path = cgroupOf(Number(entry));
      if (path?.includes(`/nullrivet-grade-${pid}-`) === true) return path;
    }
    return null;
  };

  const until = async <T>(found: () => T | null, ms: number, what: string): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = found();
      if (value !== null) return value;
      if (Date.now() > deadline) throw new Error(`${what} within ${ms} ms`);
      await Bun.sleep(50);
    }
  };

  const gone = (cgroup: string) => (existsSync(`/sys/fs/cgroup${cgroup}`) ? null : true);

  // The units of grading scopes of the runner `pid` that the manager holds, failed ones included.
  const unitsOf = (pid: number): string[] =>
    Bun.spawnSync([
      'systemctl',
      '--user',
      'list-units',
      '--all',
      '--plain',
      '--no-legend',
      `nullrivet-grade-${pid}-*`,
    ])
      .stdout.toString()
      .split('\n')
      .filter((line) => line.trim().length > 0);

  const reportDirectories = (): string[] =>
    readdirSync(tmpdir()).filter((entry) => entry.startsWith('nullrivet-eval-scope-'));

  const left = (pattern: string): string =>
    Bun.spawnSync(['pgrep', '-f', pattern]).stdout.toString().trim();

  test('tells its exit code, its time limit, its memory limit and its process limit apart', () => {
    const dir = directory();
    expect(runIsolated(dir, ['sh', '-c', 'exit 3'], { limits: TIGHT })).toEqual({
      kind: 'exit',
      code: 3,
    });
    expect(runIsolated(dir, ['sleep', '30'], { timeoutMs: 1_000, limits: TIGHT })).toEqual({
      kind: 'time',
      ms: 1_000,
    });
    expect(runIsolated(dir, ['python3', '-c', HOG], { limits: TIGHT })).toEqual({
      kind: 'memory',
      bytes: TIGHT.memoryBytes,
    });
    expect(runIsolated(dir, ['python3', '-c', FORKS], { limits: TIGHT })).toEqual({
      kind: 'tasks',
      tasks: TIGHT.tasks,
    });
    // The same program exits with 0 within the limit: what tells the limit is the scope's count.
    expect(runIsolated(dir, ['python3', '-c', FORKS])).toEqual({ kind: 'exit', code: 0 });
  });

  test('counts what the command writes to its /tmp as its memory', () => {
    expect(
      runIsolated(directory(), ['sh', '-c', 'head -c 128M /dev/zero > /tmp/fill'], {
        limits: TIGHT,
      }),
    ).toEqual({ kind: 'memory', bytes: TIGHT.memoryBytes });
  });

  test('kills at its timeout what the command started, in a session of its own or ignoring SIGTERM', () => {
    const started = Date.now();
    const ending = runIsolated(
      directory(),
      ['sh', '-c', 'trap "" TERM; setsid sh -c "sleep 37.0613" & (sleep 37.0613 &); sleep 37.0613'],
      { timeoutMs: 1_000 },
    );
    expect(ending).toEqual({ kind: 'time', ms: 1_000 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(left('sleep 37.0613')).toBe('');
  });

  test('leaves the runner in its cgroup, and able to grade again, after the memory limit', () => {
    const own = cgroupOf(process.pid);
    const dir = directory();
    expect(runIsolated(dir, ['python3', '-c', HOG], { limits: TIGHT }).kind).toBe('memory');
    expect(cgroupOf(process.pid)).toBe(own);
    expect(runIsolated(dir, ['true'])).toEqual({ kind: 'exit', code: 0 });
  });

  test('leaves no scope, cgroup or report behind, whether the command ended or was killed', async () => {
    const dir = directory();
    const runs: [string[], number, string][] = [
      [['sleep', '1'], 10_000, 'exit'],
      [['sleep', '30'], 1_000, 'time'],
    ];
    for (const [command, timeoutMs, kind] of runs) {
      const reports = reportDirectories();
      const child = childRunner(dir, command, timeoutMs);
      const cgroup = await until(
        () => scopeOf(child.pid),
        5_000,
        'no process of the runner ran in a grading scope',
      );
      expect(await child.exited).toBe(0);
      expect(JSON.parse(await new Response(child.stdout).text()).kind).toBe(kind);
      await until(() => gone(cgroup), 2_000, `the cgroup ${cgroup} was not removed`);
      expect(unitsOf(child.pid)).toEqual([]);
      expect(reportDirectories()).toEqual(reports);
    }
  }, 30_000);

  test('is stopped by the manager, killed whole, when its runner was killed during it', async () => {
    const reports = reportDirectories();
    const child = childRunner(directory(), ['sh', '-c', 'trap "" TERM; sleep 43.1907'], 2_000);
    const cgroup = await until(
      () => scopeOf(child.pid),
      5_000,
      'no process of the runner ran in a grading scope',
    );
    child.kill('SIGKILL');
    await child.exited;
    try {
      // The scope outlives its runner, until its time limit and margin, 7 s.
      await Bun.sleep(300);
      expect(existsSync(`/sys/fs/cgroup${cgroup}`)).toBe(true);
      await until(() => gone(cgroup), 10_000, 'the scope of a killed runner was not stopped');
      expect(left('sleep 43.1907')).toBe('');
      expect(unitsOf(child.pid)).toEqual([]);
    } finally {
      // The runner killed could not remove its report's directory.
      for (const entry of reportDirectories().filter((name) => !reports.includes(name))) {
        rmSync(join(tmpdir(), entry), { recursive: true, force: true });
      }
    }
  }, 30_000);

  test('sees only what it is given of the directory graded', () => {
    const dir = directory();
    writeFileSync(join(dir, 'given'), 'x');
    expect(
      runIsolated(dir, ['sh', '-c', 'test -f given && test -w . && test "$PWD" = /work']),
    ).toEqual({ kind: 'exit', code: 0 });
  });
});
