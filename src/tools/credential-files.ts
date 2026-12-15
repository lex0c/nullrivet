import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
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

const below = (dir: string, path: string): boolean => {
  const rel = relative(foldName(dir), foldName(path));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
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
  for (const home of homes) {
    const found = HOME_DIRECTORIES.find(({ dir }) => below(join(home, ...dir), path));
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

// The credentials a read of `path`, absolute, reaches: by the path as named, or by the file its
// links lead to, the user's home being `home`; undefined when it reaches none. A link changed after
// this answer is not seen: the tool opens the path again.
export const locateCredentials = (path: string, home: string): CredentialsFound | undefined => {
  const homes = [...new Set([home, realPath(home)])];
  const reached = realPath(path);
  const what =
    credentialsAt(reached, homes) ?? (reached === path ? undefined : credentialsAt(path, homes));
  return what === undefined ? undefined : { path: reached, what };
};
