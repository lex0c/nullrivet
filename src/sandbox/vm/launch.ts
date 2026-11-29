import { dlopen, FFIType } from 'bun:ffi';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { availableParallelism, release, userInfo } from 'node:os';
import { join } from 'node:path';
import { errorMessage } from '../../errors.ts';
import {
  HOME_BYTES,
  identityFiles,
  type LaunchOptions,
  projectWritesBytes,
  sandboxEnv,
  TMP_BYTES,
  trustedExecutable,
  trustedFile,
} from '../bwrap.ts';
import type { Network } from '../network/ruleset.ts';
import { SANDBOX_WORKER_DIR, sandboxedWorker } from '../worker-command.ts';
import {
  advisoryProblem,
  operatorFixes,
  qemuVersion,
  type Release,
  slirpVersion,
} from './advisories.ts';
import { guestBoot } from './guest.ts';
import {
  type GuestKernel,
  type GuestModule,
  guestModules,
  hostKernel,
  operatorKernel,
} from './kernel.ts';
import { guestManifest, hostEntries } from './manifest.ts';
import { type GuestNetwork, guestNetwork, KERNEL_COMMAND_LINE, qemuArgs } from './qemu.ts';

// What a security session needs of the host to run its commands in a virtual machine, and the
// files and the command line of that machine. QEMU runs inside the profile's sandbox, in the
// worker's place: the sandbox binds it /dev/kvm, the kernel and the initramfs besides what it
// binds the worker, which the guest reaches through QEMU's exports.

// QEMU sets the guest up from inside the sandbox, with the user's access: like Bubblewrap, it is
// taken from system directories only, never from PATH.
export const QEMU_LOCATIONS = [
  '/usr/bin/qemu-system-x86_64',
  '/usr/local/bin/qemu-system-x86_64',
  '/bin/qemu-system-x86_64',
  '/run/current-system/sw/bin/qemu-system-x86_64',
];

// Where the sandbox binds the guest's kernel and initramfs, read-only.
export const GUEST_FILES_DIR = '/.nullrivet-vm';

// QEMU's own memory beside the guest's, measured at about 150 MiB, with room: the sandbox's limit
// holds both.
const QEMU_OVERHEAD_MIB = 512;
// The sandbox's /tmp, home and project's writes, which the guest reaches as exports: memory of the
// same limit, which a guest that used all of its own and filled them would otherwise take past it,
// for the kernel to end QEMU.
const storageMiB = (memoryBytes: number): number =>
  (TMP_BYTES + HOME_BYTES + projectWritesBytes(memoryBytes)) / 1024 / 1024;
const MIN_GUEST_MIB = 256;
const MAX_GUEST_MIB = 4096;
const MAX_GUEST_CPUS = 4;

export interface GuestHost {
  qemu: string;
  qemuVersion: string;
  // The libslirp QEMU's user networking runs, null when its release cannot be read.
  slirpVersion: string | null;
  // The flaws the operator says these builds hold the fix of, which their releases do not show.
  fixedByOperator: string[];
  kernel: GuestKernel;
  modules: GuestModule[];
}

const printedVersion = (qemu: string): string => {
  const run = spawnSync(qemu, ['--version'], { encoding: 'utf8', timeout: 5_000, env: {} });
  return `${run.stdout ?? ''}${run.stderr ?? ''}`;
};

// The release of the libslirp QEMU loads, as the library itself gives it, or why it cannot be read:
// the library the dynamic loader finds for QEMU, with no variable of the environment, as Bubblewrap
// starts it, read only when root alone can replace it. QEMU built with libslirp inside it loads
// none, and shows no release.
export const linkedSlirp = (qemu: string): { version: string } | { unknown: string } => {
  const ldd = trustedExecutable('/usr/bin/ldd') ?? trustedExecutable('/bin/ldd');
  if (ldd === null) return { unknown: 'no ldd owned by root finds the library QEMU loads' };
  const run = spawnSync(ldd, [qemu], {
    encoding: 'utf8',
    timeout: 5_000,
    env: { PATH: '/usr/bin:/bin' },
  });
  const found = /^\s*libslirp\.so\.\d+ => (\/\S+)/m.exec(run.stdout ?? '')?.[1];
  if (found === undefined) return { unknown: 'QEMU loads no libslirp as a library' };
  const library = trustedFile(found);
  if (library === null) {
    return { unknown: `${found} is not a file owned by root and writable by no one else` };
  }
  try {
    const opened = dlopen(library, {
      slirp_version_string: { args: [], returns: FFIType.cstring },
    });
    try {
      return { version: String(opened.symbols.slirp_version_string()) };
    } finally {
      opened.close();
    }
  } catch (error) {
    return { unknown: `${library} does not give its release: ${errorMessage(error)}` };
  }
};

// What the host must have for a guest, or the first thing it lacks, with what to do about it.
export const guestHost = (options: {
  kernel?: string;
  arch?: string;
  kvm?: string;
  qemuLocations?: readonly string[];
  // Flaws the operator says the QEMU found holds the fix of, by their identifiers.
  qemuFixed?: readonly string[];
  // What `qemu --version` prints, and the release of the libslirp QEMU loads, for tests.
  versionOf?: (qemu: string) => string;
  slirpOf?: (qemu: string) => { version: string } | { unknown: string };
}): GuestHost | { error: string } => {
  const arch = options.arch ?? process.arch;
  if (arch !== 'x64') return { error: 'the virtual machine runs on x86-64 hosts only' };
  const kvm = options.kvm ?? '/dev/kvm';
  try {
    closeSync(openSync(kvm, constants.O_RDWR));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      error:
        code === 'ENOENT'
          ? `this host has no ${kvm}: the virtual machine needs KVM, with the processor's virtualization on`
          : code === 'EACCES'
            ? `the user cannot open ${kvm}: it needs read and write access, usually by the group kvm`
            : `${kvm} cannot be opened: ${errorMessage(error)}`,
    };
  }
  const locations = options.qemuLocations ?? QEMU_LOCATIONS;
  const qemu = locations.map(trustedExecutable).find((path) => path !== null);
  if (qemu === undefined || qemu === null) {
    return {
      error: `the virtual machine needs QEMU, in one of ${locations.join(', ')}, owned by root and writable by no one else`,
    };
  }
  const printed = (options.versionOf ?? printedVersion)(qemu);
  const version = qemuVersion(printed);
  if (version === null) {
    return { error: `${qemu} does not tell its version: ${printed.trim().slice(0, 200)}` };
  }
  const fixed = options.qemuFixed ?? [];
  const problem = advisoryProblem('QEMU', { version }, fixed);
  if (problem !== null) return { error: problem };
  const slirp = (options.slirpOf ?? linkedSlirp)(qemu);
  const slirpRelease: Release =
    'unknown' in slirp
      ? slirp
      : (() => {
          const parsed = slirpVersion(slirp.version);
          return parsed === null
            ? { unknown: `libslirp gives ${JSON.stringify(slirp.version.slice(0, 40))}` }
            : { version: parsed };
        })();
  const slirpProblem = advisoryProblem('libslirp', slirpRelease, fixed);
  if (slirpProblem !== null) return { error: slirpProblem };
  const kernel =
    options.kernel === undefined ? hostKernel(release()) : operatorKernel(options.kernel);
  if ('error' in kernel) return kernel;
  const modules = guestModules(kernel.release);
  if ('error' in modules) return modules;
  return {
    qemu,
    qemuVersion: version.join('.'),
    slirpVersion: 'version' in slirpRelease ? slirpRelease.version.join('.') : null,
    fixedByOperator: [
      ...operatorFixes('QEMU', { version }, fixed),
      ...operatorFixes('libslirp', slirpRelease, fixed),
    ],
    kernel,
    modules,
  };
};

// The guest's memory and processors under the sandbox's memory limit, or why that limit holds too
// little for QEMU and the smallest guest.
export const guestResources = (
  memoryBytes: number,
  cpus: number = availableParallelism(),
): { memoryMiB: number; cpus: number } | { error: string } => {
  const storage = storageMiB(memoryBytes);
  const left = Math.floor(memoryBytes / 1024 / 1024) - QEMU_OVERHEAD_MIB - storage;
  if (left < MIN_GUEST_MIB) {
    return {
      error: `the sandbox's memory, ${Math.floor(memoryBytes / 1024 / 1024)} MiB, holds less than QEMU's ${QEMU_OVERHEAD_MIB} MiB, the ${storage} MiB of the sandbox's /tmp, home and project's writes, and the guest's ${MIN_GUEST_MIB} MiB`,
    };
  }
  return {
    memoryMiB: Math.min(MAX_GUEST_MIB, left),
    cpus: Math.max(1, Math.min(MAX_GUEST_CPUS, cpus)),
  };
};

export interface GuestLaunch {
  // What the sandbox runs in the worker's place, binds for it, and gives it of the host's devices.
  command: string[];
  binds: { source: string; target: string }[];
  devices: string[];
  network: GuestNetwork;
  // The scope's networks that hold the guest's own, whose addresses there the guest cannot reach.
  shadowed: Network[];
  // For the evidence: what the guest boots, by its hashes.
  record: Record<string, unknown>;
}

// Writes `bytes` to a new file only the user can read.
const writePrivate = (path: string, bytes: Uint8Array): void => {
  writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
};

// The guest of a session whose sandbox is launched with `launch`, its files written in the
// session's `directory`, its networks away from the scope's `networks`.
export const guestLaunch = (
  host: GuestHost,
  launch: LaunchOptions,
  options: {
    directory: string;
    networks: readonly Network[];
    memoryBytes: number;
    hashOutputs: boolean;
  },
): GuestLaunch | { error: string } => {
  const resources = guestResources(options.memoryBytes);
  if ('error' in resources) return resources;
  const chosen = guestNetwork(options.networks);
  if ('error' in chosen) return chosen;
  const { network, shadowed } = chosen;
  const entries = hostEntries();
  if ('error' in entries) return entries;
  const manifest = guestManifest(
    {
      project: launch.root,
      home: launch.home,
      readOnlyDirs: launch.readOnlyDirs,
      workerDir: SANDBOX_WORKER_DIR,
      identity: identityFiles(launch.home),
    },
    entries,
  );
  if ('error' in manifest) return manifest;
  const command = sandboxedWorker(launch.tools, launch.jobs, options.hashOutputs).command;
  const user = userInfo();
  let boot: ReturnType<typeof guestBoot>;
  try {
    boot = guestBoot(
      manifest,
      host.modules,
      {
        path: command[0] as string,
        argv: [...command],
        env: sandboxEnv(launch.hostEnv, launch.home),
        cwd: launch.cwd,
        uid: user.uid,
        gid: user.gid,
      },
      network,
    );
  } catch (error) {
    return { error: `the guest's initramfs cannot be made: ${errorMessage(error)}` };
  }
  const dir = join(options.directory, 'vm');
  const kernel = join(dir, 'kernel');
  const initrd = join(dir, 'initrd');
  try {
    mkdirSync(dir, { mode: 0o700 });
    writePrivate(kernel, host.kernel.image);
    writePrivate(initrd, boot.initramfs);
  } catch (error) {
    return { error: `the guest's files cannot be written: ${errorMessage(error)}` };
  }
  const args = qemuArgs({
    kernel: `${GUEST_FILES_DIR}/kernel`,
    initrd: `${GUEST_FILES_DIR}/initrd`,
    ...resources,
    exports: manifest.exports,
    network,
  });
  return {
    command: [host.qemu, ...args],
    binds: [
      { source: kernel, target: `${GUEST_FILES_DIR}/kernel` },
      { source: initrd, target: `${GUEST_FILES_DIR}/initrd` },
    ],
    devices: ['/dev/kvm'],
    network,
    shadowed,
    record: {
      qemu: host.qemu,
      qemuVersion: host.qemuVersion,
      slirpVersion: host.slirpVersion,
      ...(host.fixedByOperator.length === 0 ? {} : { qemuFixedByOperator: host.fixedByOperator }),
      machine: 'q35',
      kernelSource: host.kernel.source,
      kernel: { path: host.kernel.path, release: host.kernel.release, sha256: host.kernel.sha256 },
      modules: host.modules.map(({ name, sha256 }) => ({ name, sha256 })),
      initramfsSha256: boot.sha256,
      commandLine: KERNEL_COMMAND_LINE,
      memoryMiB: resources.memoryMiB,
      cpus: resources.cpus,
      network: { ipv4: network.network, ipv6: network.network6 },
    },
  };
};
