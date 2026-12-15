import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { foldName } from './paths.ts';

// Files that hold credentials, found by their names and places. The security sandbox hides those
// of the project from its tools; in ask mode without a sandbox, a read of one by the user's own
// tools waits for the operator. Both lists are a guard, not a boundary: a credential in a file of
// any other name or place stays readable.

const NAMED = new Set(['.env', '.netrc', '.npmrc', '.pypirc', '.git-credentials']);
// Examples of a .env file, committed for others to copy, which hold no credentials.
const ENV_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template']);
// A file of this name inside a directory of that name.
const IN_DIRECTORY = new Map([
  ['credentials', '.aws'],
  ['config.json', '.docker'],
]);
// Private keys, or certificates beside them, by their usual names.
export const KEY_FILE = /\.(?:pem|key)$|^id_(?:rsa|dsa|ecdsa|ed25519)$/;

// Whether a file of this name, in a directory of that name, holds credentials by its name alone.
export const namedAsCredentials = (name: string, parent: string): boolean =>
  NAMED.has(name) ||
  (name.startsWith('.env.') && !ENV_EXAMPLES.has(name)) ||
  IN_DIRECTORY.get(name) === parent;

// Directories of the user's home that hold credentials, with all they hold.
const HOME_DIRECTORIES: readonly { dir: readonly string[]; what: string }[] = [
  { dir: ['.ssh'], what: 'SSH keys and their configuration' },
  { dir: ['.gnupg'], what: 'GnuPG keys' },
  { dir: ['.aws'], what: 'AWS credentials' },
  { dir: ['.azure'], what: 'Azure credentials' },
  { dir: ['.config', 'gcloud'], what: 'Google Cloud credentials' },
  { dir: ['.config', 'gh'], what: "the GitHub CLI's credentials" },
  { dir: ['.kube'], what: 'Kubernetes credentials' },
  { dir: ['.password-store'], what: 'a password store' },
  { dir: ['.local', 'share', 'keyrings'], what: "the desktop's keyrings" },
];

const SHADOW_FILES = new Set(['/etc/shadow', '/etc/shadow-', '/etc/gshadow', '/etc/gshadow-']);
const SSH_HOST_KEY = /^\/etc\/ssh\/ssh_host_[^/]*_key$/;
// The environment a process started with, which can hold credentials: its own and its threads'.
const PROCESS_ENVIRONMENT = /^\/proc\/[^/]+\/(?:task\/[^/]+\/)?environ$/;

// A path folded as a case-insensitive filesystem compares it, then normalized.
const foldedPath = (path: string): string => resolve(foldName(path));

// The directories of credentials of each home, folded once: a search checks every file it lists.
const homeCredentials = new Map<string, readonly { dir: string; what: string }[]>();

const credentialsOfHome = (home: string): readonly { dir: string; what: string }[] => {
  let directories = homeCredentials.get(home);
  if (directories === undefined) {
    directories = HOME_DIRECTORIES.map(({ dir, what }) => ({
      dir: foldedPath(join(home, ...dir)),
      what,
    }));
    homeCredentials.set(home, directories);
  }
  return directories;
};

// What the file or directory at `path`, absolute, holds when it is credentials, by its name and
// place, the user's home being one of `homes`; undefined for any other. Names are compared as a
// case-insensitive filesystem compares them.
export const credentialsAt = (path: string, homes: readonly string[]): string | undefined => {
  const name = foldName(basename(path));
  if (namedAsCredentials(name, foldName(basename(dirname(path))))) {
    return 'a file of credentials, by its name';
  }
  if (KEY_FILE.test(name)) return 'a private key or a certificate, by its name';
  const folded = foldedPath(path);
  for (const home of homes) {
    const found = credentialsOfHome(home).find(
      ({ dir }) => folded === dir || folded.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`),
    );
    if (found !== undefined) return found.what;
  }
  if (SHADOW_FILES.has(path)) return 'password hashes of the system';
  if (SSH_HOST_KEY.test(path)) return 'an SSH host private key';
  if (PROCESS_ENVIRONMENT.test(path)) return "a process's environment, which can hold credentials";
  return undefined;
};

export interface CredentialsFound {
  // The file the read reaches, links followed.
  path: string;
  what: string;
}

const realPath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

// The user's home, as named and as reached through its links: resolved once for a session.
export const homeDirectories = (home: string): string[] => [...new Set([home, realPath(home)])];

const found = (
  path: string,
  reached: string,
  homes: readonly string[],
): CredentialsFound | undefined => {
  const what =
    credentialsAt(reached, homes) ?? (reached === path ? undefined : credentialsAt(path, homes));
  return what === undefined ? undefined : { path: reached, what };
};

// The credentials a read of `path`, absolute, reaches: by the path as named, or by the file its
// links lead to, the user's home being one of `homes`; undefined when it reaches none. A link
// changed after this answer is not seen: the tool opens the path again.
export const locateCredentials = (
  path: string,
  homes: readonly string[],
): CredentialsFound | undefined => found(path, realPath(path), homes);

// locateCredentials for the many files of a search: each directory is resolved once, and a file on
// its own only when it is a link, since a search can list hundreds of thousands of them.
export const credentialsFilter = (
  homes: readonly string[],
): ((path: string) => CredentialsFound | undefined) => {
  const directories = new Map<string, string>();
  return (path) => {
    const dir = dirname(path);
    let reachedDir = directories.get(dir);
    if (reachedDir === undefined) {
      reachedDir = realPath(dir);
      directories.set(dir, reachedDir);
    }
    let link = false;
    try {
      link = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
    } catch {
      // Unreadable: the search does not read it either.
    }
    return found(path, link ? realPath(path) : join(reachedDir, basename(path)), homes);
  };
};
