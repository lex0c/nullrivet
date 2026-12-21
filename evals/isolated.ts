import { lstatSync, readlinkSync } from 'node:fs';
import { BWRAP_LOCATIONS, ETC_FILES, findBwrap, ROOT_LINKS } from '../src/sandbox/bwrap.ts';

// Runs a command of a grader on code the model wrote, such as the tests of its change, in
// Bubblewrap: with no network, no host processes and none of the runner's environment, where its
// provider keys are, and with only /usr, the runtime the command names and the directory graded
// visible. A new directory keeps the run's other files from the command; it is no boundary for
// code that reads the runner's files or sends them out.

// A command that has not ended by then fails, as code that never returns. The sandbox has its own
// process namespace, which ends with it: what the command started ends too.
export const GRADING_TIMEOUT_MS = 60_000;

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

// The exit code of `command` run in `dir` in the sandbox, or null when it was killed at its
// timeout.
export const runIsolated = (
  dir: string,
  command: readonly string[],
  timeoutMs = GRADING_TIMEOUT_MS,
): number | null => {
  const bwrap = findBwrap();
  if (bwrap === null) {
    throw new Error(
      `grading this task runs its tests in Bubblewrap, which is not in ${BWRAP_LOCATIONS.join(', ')}`,
    );
  }
  return Bun.spawnSync(isolatedArgs(bwrap, dir, command), {
    env: {},
    stdout: 'ignore',
    stderr: 'ignore',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  }).exitCode;
};
