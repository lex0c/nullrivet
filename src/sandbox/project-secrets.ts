import {
  accessSync,
  closeSync,
  constants,
  type Dirent,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { errorMessage } from '../errors.ts';
import { configArgs, GIT_TIMEOUT_MS, gitEnv, HARDENING_CONFIG } from '../tools/git.ts';
import { runProcess } from '../tools/process.ts';

// Files of the project that hold credentials, which the security profile hides from its tools. That
// profile joins the project to content of the targets, which may be written to steer the model, and
// to a network that reaches them: a credential the tools can read can be sent to a target in
// scope. They are found by name and, for private keys, by content; a credential in a file of any
// other name stays visible. The project is writable in the sandbox, which runs as this user: a file
// or directory of the user's that this process may not read, the sandbox could make readable, so
// permissions hide nothing on their own.

// Directories not looked into: git's own store, which git inside the sandbox needs whole, and
// dependencies, which make most of a tree's entries.
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);
// Bounds the walk of a huge tree: past it, the files left are not looked at, and the start says so.
export const MAX_PROJECT_ENTRIES = 200_000;
// Each file or directory hidden is a mount of the sandbox: past this many, the start is refused.
export const MAX_HIDDEN_PATHS = 1000;
// How many paths a line of facts or a warning names.
const SHOWN_PATHS = 20;
// How much of a file named as a key is read for one.
const KEY_SCAN_BYTES = 1024 * 1024;

const NAMED = new Set(['.env', '.netrc', '.npmrc', '.pypirc', '.git-credentials']);
// Examples of a .env file, committed for others to copy, which hold no credentials.
const ENV_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template']);
// A file of this name inside a directory of that name.
const IN_DIRECTORY = new Map([
  ['credentials', '.aws'],
  ['config.json', '.docker'],
]);
const KEY_FILE = /\.(?:pem|key)$|^id_(?:rsa|dsa|ecdsa|ed25519)$/;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/;

// Relative to the project, with '/' between their parts, sorted.
export interface HiddenPaths {
  // Files that hold credentials, each covered by an empty file.
  hidden: readonly string[];
  // Directories this user cannot list or search, whose files were not looked at: each covered
  // whole by an empty directory.
  covered: readonly string[];
}

export interface ProjectSecrets extends HiddenPaths {
  warnings: string[];
}

const byName = (name: string, parent: string): boolean =>
  NAMED.has(name) ||
  (name.startsWith('.env.') && !ENV_EXAMPLES.has(name)) ||
  IN_DIRECTORY.get(name) === parent;

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? '';

// Whether the start of the file at `path` holds a private key in PEM form. One that cannot be read,
// for its permissions or otherwise, is taken to hold one, since what it holds is not known; one
// gone, or replaced by a link, holds none.
const GONE_FILE = new Set(['ENOENT', 'ELOOP']);
const holdsPrivateKey = (path: string, buffer: Buffer): boolean => {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    return !GONE_FILE.has(codeOf(error));
  }
  try {
    if (!fstatSync(fd).isFile()) return false;
    let read = 0;
    while (read < buffer.length) {
      const got = readSync(fd, buffer, read, buffer.length - read, read);
      if (got === 0) break;
      read += got;
    }
    return PRIVATE_KEY.test(buffer.subarray(0, read).toString('latin1'));
  } catch {
    return true;
  } finally {
    closeSync(fd);
  }
};

// Whether the regular file at `path` is still there, to be mounted over at its path.
const reachable = (path: string): boolean => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

// An entry as a directory to walk, a regular file to look at, or neither. A filesystem may list an
// entry without its type, which is then read.
const kindOf = (entry: Dirent, path: string): 'directory' | 'file' | 'other' => {
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  if (
    entry.isSymbolicLink() ||
    entry.isFIFO() ||
    entry.isSocket() ||
    entry.isBlockDevice() ||
    entry.isCharacterDevice()
  ) {
    return 'other';
  }
  const info = lstatSync(path);
  return info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other';
};

// Of the files `others`, those that are another name, a hard link, of one of the files `found`:
// they show what it holds. Each file's identity is read only when one of those found has more than
// one name, which few do. A file gone since the walk is passed over.
const aliasesOf = (
  root: string,
  found: ReadonlySet<string>,
  others: readonly string[],
): string[] => {
  const identity = (path: string): string | null => {
    try {
      const info = lstatSync(join(root, path), { bigint: true });
      return info.nlink > 1n ? `${info.dev}:${info.ino}` : null;
    } catch {
      return null;
    }
  };
  const linked = new Set([...found].map(identity).filter((id): id is string => id !== null));
  if (linked.size === 0) return [];
  return others.filter((path) => {
    const id = identity(path);
    return id !== null && linked.has(id);
  });
};

// Whether this user can list and search the directory at `path`: 'open'; 'closed' when it cannot;
// 'gone' when it is no longer a directory there.
const GONE_DIRECTORY = new Set(['ENOENT', 'ENOTDIR']);
const accessOf = (path: string): 'open' | 'closed' | 'gone' => {
  try {
    accessSync(path, constants.R_OK | constants.X_OK);
    return 'open';
  } catch (error) {
    return GONE_DIRECTORY.has(codeOf(error)) ? 'gone' : 'closed';
  }
};

const quoted = (paths: readonly string[]): string => {
  const listed = paths.slice(0, SHOWN_PATHS).map((path) => JSON.stringify(path));
  const more = paths.length > SHOWN_PATHS ? ` and ${paths.length - SHOWN_PATHS} more` : '';
  return `${listed.join(', ')}${more}`;
};

// Whether `root` lies in a git repository: git looks for .git in it and in each directory above.
const inRepository = (root: string): boolean => {
  for (let directory = root; ; directory = dirname(directory)) {
    if (existsSync(join(directory, '.git'))) return true;
    if (dirname(directory) === directory) return false;
  }
};

// A warning when git tracks any of the `hidden` files of the project at `root`: git keeps what was
// committed of them, which the tools can read through it, since .git stays whole. git runs with
// the configuration that keeps the repository from making it run programs.
const trackedWarning = async (root: string, hidden: readonly string[]): Promise<string[]> => {
  if (hidden.length === 0 || !inRepository(root)) return [];
  const subject = 'the files hidden for holding credentials';
  try {
    const run = await runProcess({
      file: 'git',
      args: [
        '--no-pager',
        '--literal-pathspecs',
        ...configArgs(HARDENING_CONFIG),
        'ls-files',
        '-z',
        '--',
        ...hidden,
      ],
      cwd: root,
      env: gitEnv(),
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (run.termination !== 'exited' || run.exitCode !== 0) {
      const why = run.stderr.trim().split('\n')[0]?.slice(0, 500) || `git ${run.termination}`;
      return [`whether git tracks ${subject} could not be checked: ${why}`];
    }
    const tracked = [...new Set(run.stdout.split('\0').filter((path) => path !== ''))].sort();
    if (tracked.length === 0) return [];
    return [
      `git tracks files hidden for holding credentials, and keeps what was committed of them, which the tools can read through git: ${quoted(tracked)}`,
    ];
  } catch (error) {
    return [`whether git tracks ${subject} could not be checked: ${errorMessage(error)}`];
  }
};

// The files of the project at `root` to hide, those `reveal` names left out, and the directories to
// cover. Links are not followed: a link shows what its target is, hidden when the target is.
export const projectSecrets = async (
  root: string,
  reveal: readonly string[],
  maxEntries = MAX_PROJECT_ENTRIES,
): Promise<ProjectSecrets | { error: string }> => {
  const found = new Set<string>();
  const covered = new Set<string>();
  // The regular files not found by name or content, among which a hard link to one found may be.
  const others: string[] = [];
  const warnings: string[] = [];
  const buffer = Buffer.alloc(KEY_SCAN_BYTES);
  const pending = [''];
  let entries = 0;
  walk: while (pending.length > 0) {
    const directory = pending.pop() as string;
    let listed: Dirent[];
    try {
      listed = await readdir(join(root, directory), { withFileTypes: true });
    } catch (error) {
      if (directory === '') {
        return { error: `the project cannot be listed for credentials: ${errorMessage(error)}` };
      }
      if (!GONE_DIRECTORY.has(codeOf(error))) covered.add(directory);
      continue;
    }
    const parent = directory.slice(directory.lastIndexOf('/') + 1);
    for (const entry of listed) {
      entries += 1;
      if (entries > maxEntries) {
        warnings.push(
          `the project holds more than ${maxEntries} entries out of .git and node_modules: those past them were not looked at for credentials`,
        );
        break walk;
      }
      const path = directory === '' ? entry.name : `${directory}/${entry.name}`;
      const absolute = join(root, path);
      let kind: 'directory' | 'file' | 'other';
      try {
        kind = kindOf(entry, absolute);
      } catch {
        // Gone since the listing.
        continue;
      }
      if (kind === 'directory') {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        const access = accessOf(absolute);
        if (access === 'open') pending.push(path);
        else if (access === 'closed') covered.add(path);
      } else if (
        kind === 'file' &&
        (byName(entry.name, parent) ||
          (KEY_FILE.test(entry.name) && holdsPrivateKey(absolute, buffer))) &&
        reachable(absolute)
      ) {
        found.add(path);
      } else if (kind === 'file') {
        others.push(path);
      }
    }
  }
  for (const path of aliasesOf(root, found, others)) found.add(path);
  for (const path of reveal) {
    if (!found.has(path)) {
      warnings.push(
        `project.reveal names ${JSON.stringify(path)}, which is not among the files hidden for holding credentials`,
      );
    }
  }
  const revealed = new Set(reveal);
  const hidden = [...found].filter((path) => !revealed.has(path)).sort();
  if (hidden.length + covered.size > MAX_HIDDEN_PATHS) {
    return {
      error: `the project holds more than ${MAX_HIDDEN_PATHS} files and directories to hide; name the files of credentials the tools may read in the engagement file's project.reveal, keep the credentials out of the project, or make its directories readable`,
    };
  }
  warnings.push(...(await trackedWarning(root, hidden)));
  return { hidden, covered: [...covered].sort(), warnings };
};

// The hidden files and directories as lines of facts, for the operator and the model: each path
// quoted, since a file's name is data of the project.
export const describeHidden = ({ hidden, covered }: HiddenPaths): string[] => [
  ...(hidden.length === 0
    ? []
    : [
        `Hidden from the tools, since they hold credentials of the project, each an empty read-only file in the sandbox: ${quoted(hidden)}.`,
      ]),
  ...(covered.length === 0
    ? []
    : [
        `Hidden from the tools, since the user lacks the permission to list or search them, each an empty read-only directory in the sandbox: ${quoted(covered)}.`,
      ]),
];
