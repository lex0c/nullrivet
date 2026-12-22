import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BWRAP_LOCATIONS, ETC_FILES, findBwrap, ROOT_LINKS } from '../src/sandbox/bwrap.ts';
import { systemdRunPath } from '../src/sandbox/limits.ts';

// Runs a command of a grader on code the model wrote, such as the tests of its change, in
// Bubblewrap: with no network, no host processes and none of the runner's environment, where its
// provider keys are, and with only /usr, the runtime the command names and the directory graded
// visible. A new directory keeps the run's other files from the command; it is no boundary for
// code that reads the runner's files or sends them out.
//
// The sandbox runs in a scope of the user's service manager of its own: a cgroup that bounds its
// memory, without swap, and its processes and threads, so that code that exhausts them fails
// instead of taking them from the runner, which stays in its own cgroup, or from the host. A shell
// in the scope, outside the sandbox, starts it, and writes from the scope's cgroup the limits the
// scope holds and whether the kernel found no memory for it or refused it a process. How the
// command ended is read from those, not from its exit code alone: a program that handles a
// refused process can exit with 0.

// A command that has not ended by then fails, as code that never returns. The sandbox has its own
// process namespace, which ends with it, and what is left in its scope is killed after it: what
// the command started ends too.
export const GRADING_TIMEOUT_MS = 60_000;

const MIB = 1024 * 1024;

// What a grading command may take: far more than the tests of the cases take, at most 10 MiB of
// memory and 16 threads, the most Bun started on hosts of 1 to 12 processors.
export interface GradingLimits {
  memoryBytes: number;
  // Processes and threads.
  tasks: number;
}

export const GRADING_LIMITS: GradingLimits = { memoryBytes: 512 * MIB, tasks: 128 };

// How a grading command ended: with its exit code, or at one of its limits.
export type Ending =
  | { kind: 'exit'; code: number }
  | { kind: 'time'; ms: number }
  | { kind: 'memory'; bytes: number }
  | { kind: 'tasks'; tasks: number };

export const passed = (ending: Ending): boolean => ending.kind === 'exit' && ending.code === 0;

export const endingText = (ending: Ending): string => {
  switch (ending.kind) {
    case 'exit':
      return `the command exited with code ${ending.code}`;
    case 'time':
      return `the command did not end within its time limit of ${ending.ms / 1000} s`;
    case 'memory':
      return `the command reached its memory limit of ${ending.bytes / MIB} MiB`;
    case 'tasks':
      return `the command reached its limit of ${ending.tasks} processes and threads`;
  }
};

const PATH = '/usr/local/bin:/usr/bin:/bin';
// Where the directory graded is in the sandbox, as its home.
const WORK = '/work';

const rootEntry = (path: string): string[] => {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return ['--symlink', readlinkSync(path), path];
    return ['--ro-bind', path, path];
  } catch {
    return [];
  }
};

// The command's program, when given as a path outside /usr such as the runner's own Bun, is made
// visible alone.
const programEntry = (program: string | undefined): string[] =>
  program?.startsWith('/') === true && !program.startsWith('/usr/')
    ? ['--ro-bind', program, program]
    : [];

export const isolatedArgs = (bwrap: string, dir: string, command: readonly string[]): string[] => [
  bwrap,
  '--unshare-all',
  '--unshare-user',
  '--disable-userns',
  '--cap-drop',
  'ALL',
  '--die-with-parent',
  '--new-session',
  '--clearenv',
  '--setenv',
  'PATH',
  PATH,
  '--setenv',
  'HOME',
  WORK,
  '--setenv',
  'TMPDIR',
  '/tmp',
  '--ro-bind',
  '/usr',
  '/usr',
  ...ROOT_LINKS.flatMap(rootEntry),
  ...ETC_FILES.flatMap((path) => ['--ro-bind-try', path, path]),
  '--proc',
  '/proc',
  '--dev',
  '/dev',
  '--tmpfs',
  '/tmp',
  ...programEntry(command[0]),
  '--bind',
  dir,
  WORK,
  '--chdir',
  WORK,
  '--',
  ...command,
];

// The manager stops the scope this long after the command's timeout, in case the runner is no
// longer there to end it, by killing its processes at once: they may ignore SIGTERM.
const SCOPE_MARGIN_S = 5;
// What systemd-run needs to reach the user's service manager, the only variables it is given.
const BUS_VARIABLES = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
const SHELL = '/bin/sh';
const POLL_MS = 20;
const EMPTIED_TIMEOUT_MS = 5_000;

// The script of the shell that runs the sandbox in the scope, given the path of its report and the
// sandbox's command. It writes the scope's cgroup and limits before the command, and how the
// command ended after it, with builtins alone: at its process limit, the scope can start no other
// program. The sandbox is made the kernel's first choice when the scope runs out of memory, so
// that the shell outlives it to write the report. What the command writes is discarded.
const REPORTER = [
  'report=$1',
  'shift',
  'while IFS= read -r line; do case $line in 0::*) cgroup=${line#0::};; esac; done < /proc/self/cgroup',
  'dir=/sys/fs/cgroup$cgroup',
  '{',
  '  echo "cgroup=$cgroup"',
  '  for file in memory.max memory.swap.max pids.max; do',
  '    if IFS= read -r value 2>/dev/null < "$dir/$file"; then echo "$file=$value"; else echo "$file=absent"; fi',
  '  done',
  '} > "$report"',
  '(echo 1000 > /proc/self/oom_score_adj; exec "$@") < /dev/null > /dev/null 2>&1',
  'status=$?',
  '{',
  '  echo "status=$status"',
  '  while read -r name value; do echo "memory.events.$name=$value"; done < "$dir/memory.events"',
  '  while read -r name value; do echo "pids.events.$name=$value"; done < "$dir/pids.events"',
  '} >> "$report"',
].join('\n');

// systemd-run would otherwise replace each ${...} of the command line, the script's included,
// with its own environment, as recent versions do by default for a scope. With OOMPolicy=continue,
// the manager leaves the scope running when the kernel kills one of its processes, so that the
// shell writes its report. A manager older than systemd 254 refuses one of them, and nothing is
// graded.
const scopeArgs = (
  systemdRun: string,
  unit: string,
  limits: GradingLimits,
  timeoutMs: number,
): string[] => [
  systemdRun,
  '--user',
  '--scope',
  '--quiet',
  '--collect',
  '--expand-environment=no',
  `--unit=${unit}`,
  '-p',
  `MemoryMax=${limits.memoryBytes}`,
  '-p',
  'MemorySwapMax=0',
  '-p',
  `TasksMax=${limits.tasks}`,
  '-p',
  'OOMPolicy=continue',
  '-p',
  `RuntimeMaxSec=${Math.ceil(timeoutMs / 1000) + SCOPE_MARGIN_S}`,
  '-p',
  'KillSignal=SIGKILL',
  '--',
];

const busEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const name of BUS_VARIABLES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
};

const firstLine = (text: string): string => (text.trim().split('\n')[0] ?? '').slice(0, 300);

const hostHasSwap = (): boolean =>
  Number(/^SwapTotal:\s+(\d+)/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0) > 0;

// The report's name=value lines, or null when the shell wrote none.
export const parseReport = (text: string | null): Map<string, string> | null => {
  if (text === null) return null;
  const values = new Map<string, string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) values.set(line.slice(0, at), line.slice(at + 1));
  }
  return values;
};

const readReport = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

const limitProblems = (
  report: ReadonlyMap<string, string>,
  limits: GradingLimits,
  hostSwap: boolean,
): string[] => {
  const expected: [string, string][] = [
    ['memory.max', String(limits.memoryBytes)],
    ['pids.max', String(limits.tasks)],
  ];
  // A kernel that does not account swap to cgroups has no memory.swap.max, which a host without
  // swap does not need.
  if (hostSwap || report.get('memory.swap.max') !== 'absent') {
    expected.push(['memory.swap.max', '0']);
  }
  return expected
    .filter(([name, value]) => report.get(name) !== value)
    .map(([name, value]) => `${name} is ${report.get(name) ?? 'not reported'} instead of ${value}`);
};

const counter = (report: ReadonlyMap<string, string>, name: string): number => {
  const value = report.get(name);
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new Error(`the report of the grading scope has no ${name}`);
  }
  return Number(value);
};

// What the shell in the scope reported, and how the scope's start ended for the runner.
export interface ScopeOutcome {
  unit: string;
  limits: GradingLimits;
  timeoutMs: number;
  report: ReadonlyMap<string, string> | null;
  timedOut: boolean;
  // What systemd-run and the shell wrote to stderr.
  stderr: string;
  exitCode: number | null;
  hostSwap: boolean;
}

// How the command ended, from the scope's counters: at its time limit first, then at its memory
// limit, then at its process limit, and by its exit code otherwise. A scope that did not start,
// that is not the one asked for, or that did not hold its limits is an error and not an ending:
// the code graded did not run as it must, and how it ended says nothing of it.
export const endingOf = (outcome: ScopeOutcome): Ending => {
  const { report, unit, limits } = outcome;
  const said = firstLine(outcome.stderr);
  const cgroup = report?.get('cgroup');
  if (report === null || cgroup === undefined) {
    const why = outcome.timedOut
      ? `it did not start within ${outcome.timeoutMs / 1000} s`
      : said || `systemd-run exited with code ${outcome.exitCode}`;
    throw new Error(`the user's service manager did not start the grading scope: ${why}`);
  }
  if (cgroup === '') {
    throw new Error('the grading scope is in no cgroup v2 hierarchy, which its limits need');
  }
  if (!cgroup.endsWith(`/${unit}.scope`)) {
    throw new Error(
      `the grading command ran in the cgroup ${cgroup}, not in its scope ${unit}.scope`,
    );
  }
  const wrong = limitProblems(report, limits, outcome.hostSwap);
  if (wrong.length > 0) {
    throw new Error(`the grading scope does not hold its limits: ${wrong.join('; ')}`);
  }
  if (outcome.timedOut) return { kind: 'time', ms: outcome.timeoutMs };
  const status = report.get('status');
  if (status === undefined || !/^\d+$/.test(status)) {
    throw new Error(
      `the grading scope ended before its shell reported how the command ended${said === '' ? '' : `: ${said}`}`,
    );
  }
  if (counter(report, 'memory.events.oom') > 0 || counter(report, 'memory.events.oom_kill') > 0) {
    return { kind: 'memory', bytes: limits.memoryBytes };
  }
  if (counter(report, 'pids.events.max') > 0) return { kind: 'tasks', tasks: limits.tasks };
  return { kind: 'exit', code: Number(status) };
};

// Kills what is left in the scope's cgroup and waits until it holds no process: the processes of
// the sandbox end with it, and this ends any that do not, as when the runner killed the shell at
// the timeout. The manager removes the scope once it is empty.
const emptyScope = (cgroup: string): void => {
  const dir = `/sys/fs/cgroup${cgroup}`;
  try {
    writeFileSync(`${dir}/cgroup.kill`, '1');
  } catch {
    // Gone already, or not writable: what is left shows below.
  }
  const deadline = Date.now() + EMPTIED_TIMEOUT_MS;
  for (;;) {
    let events: string;
    try {
      events = readFileSync(`${dir}/cgroup.events`, 'utf8');
    } catch {
      return;
    }
    if (/^populated 0$/m.test(events)) return;
    if (Date.now() > deadline) throw new Error(`the grading scope ${cgroup} still holds processes`);
    Bun.sleepSync(POLL_MS);
  }
};

export interface IsolatedOptions {
  timeoutMs?: number;
  limits?: GradingLimits;
}

// How `command` run in `dir` in the sandbox ended, in a scope of its own with `limits`.
export const runIsolated = (
  dir: string,
  command: readonly string[],
  { timeoutMs = GRADING_TIMEOUT_MS, limits = GRADING_LIMITS }: IsolatedOptions = {},
): Ending => {
  const bwrap = findBwrap();
  if (bwrap === null) {
    throw new Error(
      `grading this task runs its tests in Bubblewrap, which is not in ${BWRAP_LOCATIONS.join(', ')}`,
    );
  }
  const systemdRun = systemdRunPath();
  if (systemdRun === null) {
    throw new Error(
      "grading this task runs its tests in a scope of the user's service manager, and systemd-run is not installed in a system directory",
    );
  }
  // The runner's process ID tells its scopes from those of another runner.
  const unit = `nullrivet-grade-${process.pid}-${randomUUID()}`;
  const reports = mkdtempSync(join(tmpdir(), 'nullrivet-eval-scope-'));
  const reportPath = join(reports, 'report');
  try {
    const result = Bun.spawnSync(
      [
        ...scopeArgs(systemdRun, unit, limits, timeoutMs),
        SHELL,
        '-c',
        REPORTER,
        'sh',
        reportPath,
        ...isolatedArgs(bwrap, dir, command),
      ],
      {
        env: busEnv(),
        stdout: 'ignore',
        stderr: 'pipe',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
      },
    );
    const report = parseReport(readReport(reportPath));
    const cgroup = report?.get('cgroup');
    if (cgroup?.endsWith(`/${unit}.scope`) === true) emptyScope(cgroup);
    return endingOf({
      unit,
      limits,
      timeoutMs,
      report,
      timedOut: result.exitedDueToTimeout === true,
      stderr: result.stderr.toString(),
      exitCode: result.exitCode,
      hostSwap: hostHasSwap(),
    });
  } finally {
    rmSync(reports, { recursive: true, force: true });
  }
};
