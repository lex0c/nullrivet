import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from '../errors.ts';

// Files of the project that hold credentials, which the security profile hides from its tools. That
// profile joins the project to content of the targets, which may be written to steer the model, and
// to a network that reaches them: a credential the tools can read can be sent to a target in
// scope. They are found by name and, for private keys, by content; a credential in a file of any
// other name stays visible.

// Directories not looked into: git's own store, which git inside the sandbox needs whole, and
// dependencies, which make most of a tree's entries.
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);
// Bounds the walk of a huge tree: past it, the files left are not looked at, and the start says so.
export const MAX_PROJECT_ENTRIES = 200_000;
// Each one is a mount of the sandbox: past this many, the start is refused.
export const MAX_HIDDEN_FILES = 1000;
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

export interface ProjectSecrets {
  // Relative to the project, with '/' between their parts, sorted.
  hidden: string[];
  warnings: string[];
}

const byName = (name: string, parent: string): boolean =>
  NAMED.has(name) ||
  (name.startsWith('.env.') && !ENV_EXAMPLES.has(name)) ||
  IN_DIRECTORY.get(name) === parent;

// Whether the start of the file at `path` holds a private key in PEM form. The sandbox runs as
// this user, so a file this process may not open, it may not open either; one that fails otherwise
// is taken to hold a key, since what it holds is not known.
const UNREACHABLE = new Set(['EACCES', 'EPERM', 'ENOENT', 'ELOOP']);
const holdsPrivateKey = (path: string, buffer: Buffer): boolean => {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    return !UNREACHABLE.has((error as NodeJS.ErrnoException).code ?? '');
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

// Whether the regular file at `path` can be looked up by this user, and so by the sandbox, which
// runs as this user: a hidden file is mounted over at its path.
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

// The files of the project at `root` to hide, those `reveal` names left out. Links are not
// followed: a link shows what its target is, hidden when the target is.
export const projectSecrets = async (
  root: string,
  reveal: readonly string[],
  maxEntries = MAX_PROJECT_ENTRIES,
): Promise<ProjectSecrets | { error: string }> => {
  const found = new Set<string>();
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
      warnings.push(
        `${JSON.stringify(directory === '' ? '.' : directory)} of the project cannot be listed, so its files were not looked at for credentials: ${errorMessage(error)}`,
      );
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
        // Gone since the listing, or in a directory this user cannot search, as the sandbox cannot.
        continue;
      }
      if (kind === 'directory') {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(path);
      } else if (
        kind === 'file' &&
        (byName(entry.name, parent) ||
          (KEY_FILE.test(entry.name) && holdsPrivateKey(absolute, buffer))) &&
        reachable(absolute)
      ) {
        found.add(path);
      }
    }
  }
  for (const path of reveal) {
    if (!found.has(path)) {
      warnings.push(
        `project.reveal names ${JSON.stringify(path)}, which is not among the files hidden for holding credentials`,
      );
    }
  }
  const revealed = new Set(reveal);
  const hidden = [...found].filter((path) => !revealed.has(path)).sort();
  if (hidden.length > MAX_HIDDEN_FILES) {
    return {
      error: `the project holds more than ${MAX_HIDDEN_FILES} files of credentials to hide; name those the tools may read in the engagement file's project.reveal, or keep the credentials out of the project`,
    };
  }
  return { hidden, warnings };
};

// The hidden files as a line of facts, for the operator and the model: each path quoted, since a
// file's name is data of the project.
export const describeHidden = (hidden: readonly string[], shown = 20): string[] => {
  if (hidden.length === 0) return [];
  const listed = hidden.slice(0, shown).map((path) => JSON.stringify(path));
  const more = hidden.length > shown ? ` and ${hidden.length - shown} more` : '';
  return [
    `Hidden from the tools, since they hold credentials of the project, each an empty read-only file in the sandbox: ${listed.join(', ')}${more}.`,
  ];
};
