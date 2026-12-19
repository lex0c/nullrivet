import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { errorMessage } from '../errors.ts';
import { scrubAgentEnv } from '../tools/env.ts';
import { REPOSITORY, SIGNER_WORKFLOW } from './release.ts';

// What the verification of an executable's attestation came to. `unavailable`: gh could not be
// asked, for the reason given; only then may --allow-unverified install it on its checksum.
// `rejected`: gh was asked and did not verify it, which nothing overrides.
export type Provenance =
  | { status: 'verified' }
  | { status: 'unavailable'; reason: string }
  | { status: 'rejected'; reason: string };

// gh attestation came in gh 2.49.
const MIN_GH = [2, 49] as const;
const GH_TIMEOUT_MS = 30_000;
const VERIFY_TIMEOUT_MS = 120_000;
const KEPT_OUTPUT_CHARS = 2_000;
// The releases and their attestations are on github.com. gh is held to it whatever GH_HOST names:
// a gh set up for a GitHub Enterprise server would ask that server, and its refusal would be taken
// for a rejection of the release. The server's tokens are of no use to gh here, and are not given.
const GITHUB_HOST = 'github.com';
const ENTERPRISE_TOKENS = ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];

// Groups whose members are administrators, who can replace any file already: root's, and on macOS
// admin, which Homebrew's directories belong to and are writable by.
export const ADMIN_GROUPS: readonly number[] = process.platform === 'darwin' ? [0, 80] : [0];

// Why `path` could be replaced by a user other than root, an administrator and `uid`, or null. gh
// decides what is installed, so a gh another user can replace is not asked. The file and every
// directory above it must belong to root or `uid`, and be writable by no one else: neither by any
// user nor by a group other than the administrators'. A group is refused even when `uid` is its
// only member, as on systems that give each user a group of their own: who else belongs to it
// cannot be told from here. A sticky directory lets no one rename or remove another's entries, and
// is accepted.
export const replaceableBy = (
  path: string,
  uid: number,
  adminGroups: readonly number[] = ADMIN_GROUPS,
): string | null => {
  let real: string;
  try {
    real = realpathSync(path);
  } catch (error) {
    return `${path} cannot be resolved: ${errorMessage(error)}`;
  }
  for (let level = real; ; level = dirname(level)) {
    const info = lstatSync(level);
    if (info.uid !== 0 && info.uid !== uid) return `${level} belongs to uid ${info.uid}`;
    const sticky = info.isDirectory() && (info.mode & 0o1000) !== 0;
    if (!sticky && (info.mode & 0o002) !== 0) return `${level} can be written by any user`;
    if (!sticky && (info.mode & 0o020) !== 0 && !adminGroups.includes(info.gid)) {
      return `${level} can be written by the members of group ${info.gid}`;
    }
    if (dirname(level) === level) return null;
  }
};

// The first gh on PATH, as a shell would find it, or why there is none to ask. Entries that are not
// absolute depend on the current directory, which a project controls, and are skipped. The file
// returned is the one the path resolves to, and the one checked: a link, and every directory it
// is reached through, could be repointed by whoever can write where it lies, which is not checked.
export const findGh = (
  path: string | undefined,
  uid: number,
): { gh: string } | { reason: string } => {
  for (const dir of (path ?? '').split(':')) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, 'gh');
    let isFile: boolean;
    try {
      isFile = statSync(candidate).isFile();
    } catch {
      continue;
    }
    if (!isFile) continue;
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch (error) {
      return { reason: `the gh at ${candidate} cannot be resolved: ${errorMessage(error)}` };
    }
    const problem = replaceableBy(real, uid);
    if (problem !== null)
      return { reason: `the gh at ${candidate} can be replaced by others: ${problem}` };
    return { gh: real };
  }
  return { reason: 'the GitHub CLI (gh) is not installed' };
};

interface Ran {
  code: number | null;
  output: string;
}

const run = async (
  command: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Ran> => {
  const child = Bun.spawn(command, {
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: timeoutMs,
    signal,
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  return { code: child.signalCode === null ? code : null, output: `${stdout}\n${stderr}` };
};

// gh's own words, on one line and bounded: they end up in a terminal and in a daemon's logs.
const said = (output: string): string =>
  output.replace(/\s+/g, ' ').trim().slice(0, KEPT_OUTPUT_CHARS) || 'gh said nothing';

// gh is not given the providers' keys, which it does not use.
const ghEnv = (
  environment: Record<string, string | undefined>,
): Record<string, string | undefined> => ({
  ...scrubAgentEnv(environment, ENTERPRISE_TOKENS),
  GH_HOST: GITHUB_HOST,
});

// The gh on PATH that can hold an attestation to a tag, as gh tells it without the network, or why
// there is none. Whether it is signed in is asked of github.com, and is not checked here.
export const usableGh = async (
  environment: Record<string, string | undefined>,
  uid: number,
  signal: AbortSignal,
): Promise<{ gh: string; version: string } | { reason: string }> => {
  const found = findGh(environment.PATH, uid);
  if ('reason' in found) return found;
  const { gh } = found;
  const env = ghEnv(environment);
  const printed = await run([gh, '--version'], env, GH_TIMEOUT_MS, signal);
  const match = /^gh version (\d+)\.(\d+)/.exec(printed.output.trim());
  if (printed.code !== 0 || match === null) {
    return { reason: `the version of the gh at ${gh} cannot be read` };
  }
  const [major, minor] = [Number(match[1]), Number(match[2])];
  const version = `${major}.${minor}`;
  if (major < MIN_GH[0] || (major === MIN_GH[0] && minor < MIN_GH[1])) {
    return {
      reason: `gh ${version} is older than ${MIN_GH.join('.')}, which verifies attestations`,
    };
  }
  const help = await run([gh, 'attestation', 'verify', '--help'], env, GH_TIMEOUT_MS, signal);
  if (!help.output.includes('--source-ref')) {
    return { reason: `gh ${version} has no --source-ref, which holds an attestation to a tag` };
  }
  return { gh, version };
};

// Verifies the attestation of `file` with gh: from this repository, signed by its release workflow
// for the tag of `version`. --source-ref holds it to the tag, so an authentic executable of another
// release does not pass for this one. gh asks github.com, and is signed in when it is signed in
// there, whatever other host it knows.
export const verifyProvenance = async (
  file: string,
  version: string,
  environment: Record<string, string | undefined>,
  uid: number,
  signal: AbortSignal,
): Promise<Provenance> => {
  const usable = await usableGh(environment, uid, signal);
  if ('reason' in usable) return { status: 'unavailable', reason: usable.reason };
  const { gh } = usable;
  const env = ghEnv(environment);
  const signedIn = await run(
    [gh, 'auth', 'status', '--hostname', GITHUB_HOST],
    env,
    GH_TIMEOUT_MS,
    signal,
  );
  if (signedIn.code !== 0) {
    return { status: 'unavailable', reason: `gh is not signed in to ${GITHUB_HOST}` };
  }
  const verified = await run(
    [
      gh,
      'attestation',
      'verify',
      file,
      '--repo',
      REPOSITORY,
      '--signer-workflow',
      SIGNER_WORKFLOW,
      '--source-ref',
      `refs/tags/v${version}`,
    ],
    env,
    VERIFY_TIMEOUT_MS,
    signal,
  );
  if (verified.code === 0) return { status: 'verified' };
  return {
    status: 'rejected',
    reason:
      verified.code === null
        ? `gh attestation verify did not finish within ${VERIFY_TIMEOUT_MS / 1000} s`
        : said(verified.output),
  };
};
