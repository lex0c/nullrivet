import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { machine, release } from 'node:os';
import { errorMessage } from '../errors.ts';
import type { SandboxHost } from './bwrap.ts';
import type { NetworkTools } from './network/namespace.ts';

// A value read of the host at the start, or why it could not be read.
export type HostValue = string | { unavailable: string };

// What the security sandbox records of the host that holds its boundary, at its start: the kernel
// and its machine, and the programs that build the boundary, each by the path it runs and the
// version the program reports; pasta, which holds the sandbox's network for the whole session, by
// its SHA-256 as well. Every field is present in a session's record: a value that could not be read
// says why, so that a missing one can only be a log written before nullrivet recorded the host.
export interface HostInventory {
  kernel: { release: string; machine: string };
  bubblewrap: { path: string; version: string };
  pasta: { path: string; version: HostValue; sha256: HostValue };
  nft: { path: string; version: HostValue };
  systemd: { path: string; version: HostValue } | { unavailable: string };
}

const VERSION_MAX_CHARS = 200;

// The first line `path --version` prints, run with no variable of the environment.
export const versionOf = (path: string): HostValue => {
  const run = spawnSync(path, ['--version'], { encoding: 'utf8', timeout: 5_000, env: {} });
  if (run.error !== undefined) return { unavailable: `${path}: ${errorMessage(run.error)}` };
  if (run.status !== 0) {
    return { unavailable: `${path} --version exited with ${run.status ?? run.signal}` };
  }
  const line = (run.stdout || run.stderr || '').split('\n')[0]?.trim() ?? '';
  return line === ''
    ? { unavailable: `${path} --version printed nothing` }
    : line.slice(0, VERSION_MAX_CHARS);
};

const sha256Of = (path: string): HostValue => {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch (error) {
    return { unavailable: `${path} cannot be read: ${errorMessage(error)}` };
  }
};

export const hostInventory = (
  host: SandboxHost,
  tools: Pick<NetworkTools, 'pasta' | 'nft'>,
  systemdRun: string | null,
): HostInventory => ({
  kernel: { release: release(), machine: machine() },
  bubblewrap: { path: host.bwrap, version: host.version.join('.') },
  pasta: { path: tools.pasta, version: versionOf(tools.pasta), sha256: sha256Of(tools.pasta) },
  nft: { path: tools.nft, version: versionOf(tools.nft) },
  systemd:
    systemdRun === null
      ? { unavailable: 'systemd-run is not installed in a system directory' }
      : { path: systemdRun, version: versionOf(systemdRun) },
});
