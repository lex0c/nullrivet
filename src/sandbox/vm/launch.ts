import { dlopen, FFIType } from 'bun:ffi';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, release, userInfo } from 'node:os';
import { join } from 'node:path';
import { errorMessage } from '../../errors.ts';
import {
  HOME_BYTES,
  identityFiles,
  type LaunchOptions,
  projectWritesBytes,
  ROOT_LINKS,
  sandboxEnv,
  TMP_BYTES,
  trustedExecutable,
  trustedFile,
} from '../bwrap.ts';
import type { Network } from '../network/ruleset.ts';
import { SANDBOX_WORKER_DIR, sandboxedWorker } from '../worker-command.ts';
import {
  ADVISORIES,
  advisoryProblem,
  operatorFixes,
  qemuVersion,
  type Release,
  slirpVersion,
} from './advisories.ts';
import { readBounded } from './files.ts';
import { guestBoot } from './guest.ts';
import {
  type GuestKernel,
  type GuestModule,
  guestModules,
  hostKernel,
  operatorKernel,
} from './kernel.ts';
import { guestManifest, hostEntries } from './manifest.ts';
import { type GuestNetwork, guestNetwork, KERNEL_COMMAND_LINE, MACHINE, qemuArgs } from './qemu.ts';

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

// A file the guest runs, as the start found it: its path and SHA-256.
export interface Identified {
  path: string;
  sha256: string;
}

export interface GuestHost {
  qemu: string;
  qemuVersion: string;
  // The first line `qemu --version` prints, a distribution's own release included.
  qemuPrinted: string;
  qemuSha256: string;
  // The libslirp QEMU's user networking runs, null when its release cannot be read.
  slirpVersion: string | null;
  slirp: Identified | null;
  // What runs in the guest before its kernel: the BIOS and the option ROM that boots the kernel.
  firmware: Firmware;
  // The flaws the operator says these builds hold the fix of, which their releases do not show.
  fixedByOperator: string[];
  kernel: GuestKernel;
  modules: GuestModule[];
  processor: HostProcessor;
}

// The host's processor, as its kernel reports it in sysfs.
export interface HostProcessor {
  // smt/control: on, off, forceoff, notsupported or notimplemented; null when it cannot be read.
  smt: string | null;
  // Each of the processor's flaws, by its file in vulnerabilities/, with the state the kernel
  // gives it, null when it cannot be read; null when the directory cannot be listed.
  vulnerabilities: Record<string, string | null> | null;
}

const CPU_DIR = '/sys/devices/system/cpu';

// A file of sysfs, or null: a kernel too old for it, or one that refuses it, is recorded as unknown.
// Its size is a page whatever it holds, so it is read to its end; it holds no more than a page.
const sysfsValue = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return null;
  }
};

export const hostProcessor = (dir = CPU_DIR): HostProcessor => {
  const smt = sysfsValue(join(dir, 'smt', 'control'));
  let names: string[];
  try {
    names = readdirSync(join(dir, 'vulnerabilities')).sort();
  } catch {
    // A kernel before 4.15 has no such directory: its flaws are recorded as unknown.
    return { smt, vulnerabilities: null };
  }
  return {
    smt,
    vulnerabilities: Object.fromEntries(
      names.map((name) => [name, sysfsValue(join(dir, 'vulnerabilities', name))]),
    ),
  };
};

// The flaws whose state, as the kernel reports it, holds `marker`.
const flawsMarked = (processor: HostProcessor, marker: string): string[] =>
  Object.entries(processor.vulnerabilities ?? {})
    .filter(([, state]) => state?.includes(marker) === true)
    .map(([name]) => name);

// Not refusals: turning SMT off takes root, and costs the host every thread of a core but one.
// `cores` is null when the sandbox's processes have a core scheduling cookie of their own, or why
// they do not.
export const processorWarnings = (processor: HostProcessor, cores: string | null): string[] => {
  const warnings: string[] = [];
  // Flaws whose mitigation leaves the threads of a core open to each other while SMT is on: code
  // on one may read what another holds. Turning SMT off closes that, and no more: the kernel's
  // other mitigations of the same flaws, such as its flush of the L1 data cache on entering a
  // guest, are needed either way.
  const open = flawsMarked(processor, 'SMT vulnerable');
  if (open.length > 0) {
    const exposed =
      cores === null
        ? "core scheduling keeps every other process off a core while the guest runs on it, but the host kernel's own work on the core's other threads, such as its interrupts, stays open to the guest's code"
        : `the guest's code may read what another process holds on the same core, which core scheduling would prevent, but ${cores}`;
    warnings.push(
      `the host's processor runs more than one thread per core, and its kernel reports ${open.join(', ')} open between them: ${exposed}; turning SMT off, by the kernel's nosmt option or by writing off to ${CPU_DIR}/smt/control, closes what is open between the threads, not the need for the kernel's other mitigations of these flaws`,
    );
  }
  // Under another hypervisor the kernel sees virtual processors, not the physical cores they run
  // on, nor whether those run anything else.
  const unknown = flawsMarked(processor, 'SMT Host state unknown');
  if (unknown.length > 0) {
    warnings.push(
      `the kernel cannot see the processor of the host it runs on, as under another hypervisor: whether ${unknown.join(', ')} are open between the threads of a physical core cannot be checked${cores === null ? ', and core scheduling separates the virtual processors, not the physical ones' : ''}`,
    );
  }
  return warnings;
};

// What a start tells of the guest's host, whatever the scope: the fixes the operator says the
// builds hold, which their releases do not show, the firmware not identified, and the processor's
// flaws open between the threads of a core. `cores` is as for processorWarnings.
export const guestHostWarnings = (host: GuestHost, cores: string | null): string[] => [
  ...host.fixedByOperator.map((id) => {
    const program = ADVISORIES.find((advisory) => advisory.id === id)?.program ?? 'QEMU';
    const release =
      program === 'QEMU'
        ? `QEMU ${host.qemuVersion}`
        : host.slirpVersion === null
          ? 'the libslirp QEMU runs, whose release cannot be read,'
          : `libslirp ${host.slirpVersion}`;
    return `the operator says ${release} holds the fix of ${id}, which its release does not show`;
  }),
  ...firmwareWarnings(host.firmware),
  ...processorWarnings(host.processor, cores),
];

// A file's SHA-256, of one the start read whole.
const identified = (path: string): Identified => ({
  path,
  sha256: createHash('sha256')
    .update(readBounded(path, 512 * 1024 * 1024))
    .digest('hex'),
});

// The firmware QEMU loads for the guest: QEMU's data directories, as `qemu -L help` lists them in
// the order it searches them, and each file, from the first directory that holds it, or why it was
// not identified. The start does not refuse a file it cannot identify, which QEMU may still find:
// the evidence says which was not, and why.
export interface Firmware {
  directories: string[];
  files: ({ name: string } & (Identified | { path?: string; missing: string }))[];
}

const FIRMWARE = ['bios-256k.bin', 'linuxboot_dma.bin'];
export const firmwareOf = (qemu: string): Firmware => {
  const run = spawnSync(qemu, ['-L', 'help'], { encoding: 'utf8', timeout: 5_000, env: {} });
  if (run.error !== undefined || run.status !== 0) {
    const why = run.error?.message ?? `it exited with ${run.status ?? run.signal}`;
    const missing = `${qemu} -L help could not list QEMU's data directories: ${why}`;
    return { directories: [], files: FIRMWARE.map((name) => ({ name, missing })) };
  }
  const directories = (run.stdout ?? '').split('\n').filter((line) => line.startsWith('/'));
  return {
    directories,
    files: FIRMWARE.map((name) => {
      const found = directories.map((directory) => join(directory, name)).find(existsSync);
      if (found === undefined) return { name, missing: "in none of QEMU's data directories" };
      try {
        return { name, ...identified(found) };
      } catch (error) {
        return { name, path: found, missing: `it cannot be read: ${errorMessage(error)}` };
      }
    }),
  };
};

// The firmware files the start could not identify, as warnings: the evidence then does not say what
// runs in the guest before its kernel. The start goes on, as QEMU may still find and load a file
// of that name.
export const firmwareWarnings = (firmware: Firmware): string[] =>
  firmware.files.flatMap((file) =>
    'missing' in file
      ? [
          `QEMU's firmware ${file.name} was not identified, ${file.missing}: the evidence does not say which file runs in the guest before its kernel, which QEMU may still find and load`,
        ]
      : [],
  );

const printedVersion = (qemu: string): string => {
  const run = spawnSync(qemu, ['--version'], { encoding: 'utf8', timeout: 5_000, env: {} });
  return `${run.stdout ?? ''}${run.stderr ?? ''}`;
};

// The release of the libslirp QEMU loads, as the library itself gives it, or why it cannot be read:
// the library the dynamic loader finds for QEMU, with no variable of the environment, as Bubblewrap
// starts it, read only when root alone can replace it. QEMU built with libslirp inside it loads
// none, and shows no release.
export const linkedSlirp = (
  qemu: string,
): { version: string; path: string } | { unknown: string } => {
  const ldd = trustedExecutable('/usr/bin/ldd') ?? trustedExecutable('/bin/ldd');
  if (ldd === null) return { unknown: 'no ldd owned by root finds the library QEMU loads' };
  const run = spawnSync(ldd, [qemu], {
    encoding: 'utf8',
    timeout: 5_000,
    env: { PATH: '/usr/bin:/bin' },
  });
  if (run.error !== undefined || run.status !== 0) {
    const why = run.error?.message ?? `it exited with ${run.status ?? run.signal}`;
    return { unknown: `ldd could not list the libraries QEMU loads: ${why}` };
  }
  const named = /^\s*libslirp\.so\.\d+ => (\S+)/m.exec(run.stdout ?? '')?.[1];
  if (named === undefined) return { unknown: 'QEMU loads no libslirp as a library' };
  if (!named.startsWith('/'))
    return { unknown: "the dynamic loader does not find QEMU's libslirp" };
  const library = trustedFile(named);
  if (library === null) {
    return { unknown: `${named} is not a file owned by root and writable by no one else` };
  }
  // The sandbox gives QEMU /usr and the root directories alone: a library the host's loader finds
  // elsewhere, as under /opt, is not the one QEMU loads there, which falls back to /usr's.
  const seen = ['/usr', ...ROOT_LINKS].some((directory) => library.startsWith(`${directory}/`));
  if (!seen) {
    return {
      unknown: `${library} is outside /usr and the root directories the sandbox gives QEMU, which loads another libslirp there`,
    };
  }
  try {
    const opened = dlopen(library, {
      slirp_version_string: { args: [], returns: FFIType.cstring },
    });
    try {
      return { version: String(opened.symbols.slirp_version_string()), path: library };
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
  // What `qemu --version` prints, the release of the libslirp QEMU loads, and the user, for tests.
  versionOf?: (qemu: string) => string;
  slirpOf?: (qemu: string) => { version: string; path?: string } | { unknown: string };
  user?: { uid: number; gid: number };
}): GuestHost | { error: string } => {
  const arch = options.arch ?? process.arch;
  if (arch !== 'x64') return { error: 'the virtual machine runs on x86-64 hosts only' };
  // The worker takes the user's ids in the guest. Root's, without a capability, would still own
  // the initramfs's root and the guest kernel's settings in /proc/sys, which its checks of
  // permission give an owner: a command could set the program the kernel runs as root.
  const user = options.user ?? userInfo();
  if (user.uid === 0 || user.gid === 0) {
    return {
      error:
        "the virtual machine does not run as root: the guest's worker would keep root's ids, and with them the guest kernel's settings; run nullrivet as a user without privileges",
    };
  }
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
    qemuPrinted: printed.split('\n')[0]?.trim() ?? '',
    qemuSha256: identified(qemu).sha256,
    slirpVersion: 'version' in slirpRelease ? slirpRelease.version.join('.') : null,
    slirp: 'path' in slirp ? identified(slirp.path) : null,
    firmware: firmwareOf(qemu),
    fixedByOperator: [
      ...operatorFixes('QEMU', { version }, fixed),
      ...operatorFixes('libslirp', slirpRelease, fixed),
    ],
    kernel,
    modules,
    processor: hostProcessor(),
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
      qemuPrinted: host.qemuPrinted,
      qemuSha256: host.qemuSha256,
      slirpVersion: host.slirpVersion,
      slirp: host.slirp,
      firmware: host.firmware,
      ...(host.fixedByOperator.length === 0 ? {} : { qemuFixedByOperator: host.fixedByOperator }),
      machine: MACHINE,
      processor: host.processor,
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
