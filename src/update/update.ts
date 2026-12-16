import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { errorMessage } from '../errors.ts';
import type { FetchLike } from '../providers/discovery.ts';
import { downloadFile, downloadText, latestVersion } from './download.ts';
import { takeLock } from './lock.ts';
import { verifyProvenance } from './provenance.ts';
import {
  assetName,
  compareVersions,
  executableVersion,
  FIRST_ATTESTED,
  listedDigest,
  parseVersion,
  RELEASES_URL,
  reportedVersion,
  type Version,
} from './release.ts';

export type UpdateRequest =
  | { kind: 'check' }
  | { kind: 'latest'; allowUnverified: boolean }
  | { kind: 'version'; version: string; allowUnverified: boolean };

export type UpdateOutcome = 'current' | 'available' | 'updated' | 'failed' | 'interrupted';

export interface UpdateIO {
  // The executable that runs, and whether it is a release's rather than the source run by bun.
  executable: string;
  compiled: boolean;
  platform: string;
  arch: string;
  uid: number;
  env: Record<string, string | undefined>;
  fetch: FetchLike;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  signal: AbortSignal;
}

const LOCK_NAME = '.nullrivet-update.lock';
const WORK_PREFIX = '.nullrivet-update.';
const WORK_DIRECTORY = /^\.nullrivet-update\.[A-Za-z0-9]{6}$/;
// Written first in each download directory. A name and an owner do not show that a directory is
// an update's: an update removes only a directory that holds this file, with this text, and the
// download, nothing else.
const WORK_MARKER = 'nullrivet-update';
const WORK_MARKER_TEXT = 'The download of a nullrivet update. The next update removes it.\n';
const DOWNLOAD = 'nullrivet';

// The package manager that installed the executable at `real`, by where it is, or null. Each has
// its own way to update what it installed, and keeps a record of it that a replacement would
// contradict.
export const managedInstall = (real: string): string | null => {
  if (real.startsWith('/nix/store/')) return 'Nix';
  if (real.includes('/Cellar/')) return 'Homebrew';
  if (real.startsWith('/snap/')) return 'snap';
  if (/^\/(usr\/(?!local\/)|bin\/|sbin\/)/.test(real)) return "the system's package manager";
  return null;
};

// Why the executable at `real` cannot be replaced by `uid`, or null. The new one is created by
// `uid`, with the read and execute bits of the old one: an executable of another user would change
// hands, and the setuid, setgid and sticky bits are not carried over to a downloaded one.
export const replacementProblem = (real: string, uid: number): string | null => {
  const info = lstatSync(real);
  if (!info.isFile()) return `${real} is not a regular file`;
  if (info.uid !== uid) {
    return `${real} belongs to uid ${info.uid}, not to uid ${uid}, which runs the update: update it as its owner`;
  }
  if ((info.mode & 0o7000) !== 0) {
    return `${real} has the setuid, setgid or sticky bit, which an update does not carry over`;
  }
  try {
    accessSync(dirname(real), constants.W_OK | constants.X_OK);
  } catch {
    return `uid ${uid} cannot write to ${dirname(real)}, which holds ${real}`;
  }
  return null;
};

// What tells the file at `path` from the one an installation puts in its place.
const identityOf = (path: string): string => {
  const info = statSync(path, { bigint: true });
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
};

const installedVersion = async (real: string, signal: AbortSignal): Promise<Version | null> => {
  const version = await executableVersion(real, signal);
  return version === null ? null : parseVersion(version);
};

const text = (version: Version): string => version.join('.');

// Removes the download directory of an update, file by file, or says why it is left in place: it
// holds what an update does not write there, or files without the marker an update writes first.
// An empty one is removed: an update killed between making it and marking it leaves it so.
const removeWorkDirectory = (path: string, uid: number): string | null => {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== uid) return `it is not a directory of uid ${uid}`;
  const names: string[] = [];
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (!entry.isFile() || (entry.name !== WORK_MARKER && entry.name !== DOWNLOAD)) {
      return `it holds ${entry.name}, which an update does not write`;
    }
    names.push(entry.name);
  }
  if (names.length > 0) {
    const marker = join(path, WORK_MARKER);
    const marked =
      names.includes(WORK_MARKER) &&
      lstatSync(marker).size === Buffer.byteLength(WORK_MARKER_TEXT) &&
      readFileSync(marker, 'utf8') === WORK_MARKER_TEXT;
    if (!marked) return 'it does not hold the marker an update writes in its directory';
  }
  // The marker last: a removal cut short leaves a directory that is still marked.
  if (names.includes(DOWNLOAD)) unlinkSync(join(path, DOWNLOAD));
  if (names.includes(WORK_MARKER)) unlinkSync(join(path, WORK_MARKER));
  rmdirSync(path);
  return null;
};

// Directories of earlier updates that ended without their cleanup, as on SIGKILL or a power loss.
// Removed under the lock, so that none of them is another update's.
const removeLeftovers = (dir: string, uid: number, warn: (text: string) => void): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !WORK_DIRECTORY.test(entry.name)) continue;
    const path = join(dir, entry.name);
    try {
      const kept = removeWorkDirectory(path, uid);
      if (kept !== null) warn(`the directory ${path} was left in place: ${kept}`);
    } catch (error) {
      warn(
        `the directory ${path}, left by an earlier update, cannot be removed: ${errorMessage(error)}`,
      );
    }
  }
};

// Syncs the directory that holds the renamed executable, so that the rename survives a power
// loss.
const syncDirectory = (dir: string): void => {
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

interface Context {
  io: UpdateIO;
  real: string;
  asset: string;
}

// How the version of the executable at `real` stands to the latest release, asked of GitHub.
// Throws when either version cannot be read.
export const releaseNews = async (
  real: string,
  io: Pick<UpdateIO, 'fetch' | 'signal'>,
): Promise<{ installed: string; latest: string; available: boolean; message: string }> => {
  const installed = await installedVersion(real, io.signal);
  if (installed === null) throw new Error(`${real} does not report its version`);
  const latest = parseVersion(await latestVersion(io.fetch, io.signal)) as Version;
  const order = compareVersions(latest, installed);
  return {
    installed: text(installed),
    latest: text(latest),
    available: order > 0,
    message:
      order > 0
        ? `nullrivet ${text(installed)} is installed; ${text(latest)} is the latest release`
        : order === 0
          ? `nullrivet ${text(installed)} is the latest release`
          : `nullrivet ${text(installed)} is newer than the latest release, ${text(latest)}`,
  };
};

const check = async ({ io, real }: Context): Promise<UpdateOutcome> => {
  const news = await releaseNews(real, io);
  io.stdout(`${news.message}\n`);
  return news.available ? 'available' : 'current';
};

const install = async (
  { io, real, asset }: Context,
  request: Exclude<UpdateRequest, { kind: 'check' }>,
): Promise<UpdateOutcome> => {
  const dir = dirname(real);
  const lock = takeLock(join(dir, LOCK_NAME));
  if ('held' in lock) throw new Error(`another update of ${real} is running`);
  if ('problem' in lock) throw new Error(lock.problem);
  const warn = (text: string): void => io.stderr(`warning: ${text}\n`);
  // Never throws: it runs after the rename too, once the update is done.
  let work: string | null = null;
  const cleanup = (): void => {
    if (work === null) return;
    const path = work;
    work = null;
    try {
      const kept = removeWorkDirectory(path, io.uid);
      if (kept !== null) warn(`the update's directory ${path} was left in place: ${kept}`);
    } catch (error) {
      warn(
        `the update's directory ${path} cannot be removed: ${errorMessage(error)}; the next update tries again`,
      );
    }
  };
  // A second interrupt ends the process at once; the exit handlers still run.
  process.on('exit', cleanup);
  try {
    removeLeftovers(dir, io.uid, warn);
    // The executable is read once the lock is held, and compared before it is replaced: an
    // update that found a version before another installed a later one would otherwise put it
    // back.
    const identity = identityOf(real);
    const installed = await installedVersion(real, io.signal);
    let wanted: Version;
    if (request.kind === 'latest') {
      if (installed === null) {
        throw new Error(
          `${real} does not report its version, which --update compares with the latest release's; --update-to installs a given release`,
        );
      }
      wanted = parseVersion(await latestVersion(io.fetch, io.signal)) as Version;
      const order = compareVersions(wanted, installed);
      if (order === 0) {
        io.stdout(`nullrivet ${text(installed)} is the latest release\n`);
        return 'current';
      }
      if (order < 0) {
        throw new Error(
          `the latest release, ${text(wanted)}, is older than the installed ${text(installed)}; --update-to ${text(wanted)} installs it`,
        );
      }
    } else {
      wanted = parseVersion(request.version) as Version;
      if (installed !== null && compareVersions(wanted, installed) === 0) {
        io.stdout(`nullrivet ${text(installed)} is installed already\n`);
        return 'current';
      }
    }
    const version = text(wanted);
    if (compareVersions(wanted, parseVersion(FIRST_ATTESTED) as Version) < 0) {
      throw new Error(
        `nullrivet ${version} has no attestation, as no release before ${FIRST_ATTESTED} has`,
      );
    }
    const from = installed === null ? 'an executable that reports no version' : text(installed);
    io.stderr(`${real}: installing ${version} in place of ${from}\n`);

    work = mkdtempSync(join(dir, WORK_PREFIX));
    writeFileSync(join(work, WORK_MARKER), WORK_MARKER_TEXT, { flag: 'wx', mode: 0o600 });
    const url = `${RELEASES_URL}/download/v${version}`;
    const sums = await downloadText(`${url}/SHA256SUMS`, io.fetch, io.signal);
    const expected = listedDigest(sums, asset);
    if (expected === null) throw new Error(`the release's SHA256SUMS does not list ${asset} once`);
    const file = join(work, DOWNLOAD);
    if ((await downloadFile(`${url}/${asset}`, file, io.fetch, io.signal)) !== expected) {
      throw new Error(`${asset} is not the file the release's SHA256SUMS lists`);
    }

    // SHA256SUMS comes from the same release: it finds a damaged download, not a replaced release.
    const provenance = await verifyProvenance(file, version, io.env, io.uid, io.signal);
    if (provenance.status === 'rejected') {
      throw new Error(
        `the provenance of ${asset} ${version} was not verified: ${provenance.reason}`,
      );
    }
    if (provenance.status === 'unavailable') {
      if (!request.allowUnverified) {
        throw new Error(
          `the provenance of ${asset} ${version} cannot be verified, as ${provenance.reason}; --allow-unverified installs it on its checksum alone`,
        );
      }
      io.stderr(
        `warning: the provenance of ${asset} ${version} was not verified, as ${provenance.reason}; it is installed on its checksum alone, as --allow-unverified asks\n`,
      );
    }

    chmodSync(file, lstatSync(real).mode & 0o755);
    const printed = await reportedVersion(file, io.signal);
    if (printed !== `nullrivet ${version}`) {
      throw new Error(`${asset} reports '${printed}', not nullrivet ${version}`);
    }
    if (identityOf(real) !== identity) {
      throw new Error(`${real} was replaced during the update, by another installation`);
    }
    // The update is done once the rename is: what fails after it is told as a warning, and the
    // outcome stays `updated`.
    renameSync(file, real);
    try {
      syncDirectory(dir);
    } catch (error) {
      warn(`${dir} could not be synced to disk: ${errorMessage(error)}`);
    }
    io.stdout(`updated ${real} from ${from} to nullrivet ${version}\n`);
    if (installed !== null) {
      io.stderr(
        `sessions and a daemon started before keep running ${text(installed)} until they end or are restarted\n`,
      );
    }
    return 'updated';
  } finally {
    cleanup();
    process.removeListener('exit', cleanup);
    try {
      lock.release();
    } catch (error) {
      warn(
        `the lock ${join(dir, LOCK_NAME)} could not be released: ${errorMessage(error)}; it is released when nullrivet exits`,
      );
    }
  }
};

// --update, --update-to and --check-update. The checks of install.sh, in the same order, and its
// replacement by a rename: a failure leaves the installed executable as it was.
// The executable an update would replace, with the release asset that replaces it, or why there is
// none: one that is not a release's, or that its package manager updates. With `replace`, also one
// that `io.uid` cannot replace in place. Throws when the executable's path cannot be resolved.
export const updateTarget = (
  io: Pick<UpdateIO, 'executable' | 'compiled' | 'platform' | 'arch' | 'uid'>,
  replace: boolean,
): { real: string; asset: string } | { problem: string } => {
  if (!io.compiled) {
    return {
      problem:
        'nullrivet runs from source, and an update replaces the executable of a release: update the checkout instead',
    };
  }
  const asset = assetName(io.platform, io.arch);
  if (asset === null)
    return { problem: `no release has an executable for ${io.platform}-${io.arch}` };
  const real = realpathSync(io.executable);
  const managed = managedInstall(real);
  if (managed !== null)
    return { problem: `${real} was installed by ${managed}: update it with that` };
  const problem = replace ? replacementProblem(real, io.uid) : null;
  return problem === null ? { real, asset } : { problem };
};

export const runUpdate = async (request: UpdateRequest, io: UpdateIO): Promise<UpdateOutcome> => {
  const failed = (message: string): UpdateOutcome => {
    io.stderr(`error: ${message}${request.kind === 'check' ? '' : '; nothing was installed'}\n`);
    return 'failed';
  };
  try {
    const target = updateTarget(io, request.kind !== 'check');
    if ('problem' in target) return failed(target.problem);
    if (request.kind === 'check') return await check({ io, ...target });
    return await install({ io, ...target }, request);
  } catch (error) {
    if (io.signal.aborted) {
      io.stderr(`interrupted${request.kind === 'check' ? '' : '; nothing was installed'}\n`);
      return 'interrupted';
    }
    return failed(errorMessage(error));
  }
};
