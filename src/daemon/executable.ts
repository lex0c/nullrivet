import { statSync } from 'node:fs';
import { errorMessage } from '../errors.ts';
import { compareVersions, parseVersion } from '../update/release.ts';
import type { SessionDeps } from './session.ts';
import type { OutputRecord } from './supervisor.ts';

// What tells the file at `path` from the one an installation puts in its place.
const identityOf = (path: string): string => {
  const info = statSync(path, { bigint: true });
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
};

interface Look {
  // The file the answer is about, or null when it could not be read.
  identity: string | null;
  problem: string | null;
}

// The executable the daemon starts its tasks from, which an update can replace while the daemon
// runs its own version: the tasks it starts then run the new one. Each replacement is recorded
// once, as daemon.restart_required. A task takes the daemon's options and environment as before
// when the new executable is of the same major version and not older: an older release may not
// know an option the daemon passes. Any other replacement, or one that reports no version, starts
// no task until the daemon is restarted.
export class ExecutableWatch {
  private readonly started: string;
  private seen: { identity: string; version: string | null } | null = null;
  private looking: Promise<Look> | null = null;

  // `image` names the file the daemon runs, as /proc/self/exe does even after the file at `path`
  // was replaced: a replacement made before the watch began is then seen as one.
  constructor(
    private readonly path: string,
    image: string,
    private readonly running: string,
    private readonly versionOf: (path: string) => Promise<string | null>,
    private readonly record: (record: OutputRecord) => void,
  ) {
    this.started = identityOf(image);
  }

  // Why a task may not start now, or null. Sessions that start together share one look. The answer
  // is given only while the file is still the one it is about, compared as it is given: the file
  // the caller starts next, with nothing awaited in between, is then the one that was judged.
  async problem(): Promise<string | null> {
    for (;;) {
      this.looking ??= this.look().finally(() => {
        this.looking = null;
      });
      const { identity, problem } = await this.looking;
      if (this.identity() === identity) return problem;
    }
  }

  private identity(): string | null {
    try {
      return identityOf(this.path);
    } catch {
      return null;
    }
  }

  private async look(): Promise<Look> {
    let identity: string;
    try {
      identity = identityOf(this.path);
    } catch (error) {
      return {
        identity: null,
        problem: `the executable ${this.path} cannot be read: ${errorMessage(error)}`,
      };
    }
    if (identity === this.started) return { identity, problem: null };
    if (this.seen?.identity !== identity) {
      const version = await this.versionOf(this.path);
      this.seen = { identity, version };
      this.record({
        type: 'daemon.restart_required',
        executable: this.path,
        runningVersion: this.running,
        installedVersion: version,
      });
    }
    return { identity, problem: this.versionProblem(this.seen.version) };
  }

  private versionProblem(version: string | null): string | null {
    if (version === null) {
      return `the executable ${this.path} was replaced by one that reports no version: restart the daemon`;
    }
    const installed = parseVersion(version);
    const running = parseVersion(this.running);
    if (installed === null || running === null || installed[0] !== running[0]) {
      return `the executable ${this.path} was replaced by nullrivet ${version}, of another major version than the daemon's ${this.running}: restart the daemon`;
    }
    if (compareVersions(installed, running) < 0) {
      return `the executable ${this.path} was replaced by nullrivet ${version}, older than the daemon's ${this.running}: restart the daemon`;
    }
    return null;
  }
}

type Verify = NonNullable<SessionDeps['verify']>;

// The evidence verifier, run from the executable only while it would start a task: one that would
// not may read a log otherwise than the release that wrote it, and the log is left unverified
// rather than judged by it.
export const verifiedWhileUsable =
  (watch: ExecutableWatch | null, verify: Verify): Verify =>
  async (path, hash, signal) =>
    watch === null || (await watch.problem()) === null ? verify(path, hash, signal) : null;
