import { mkdtempSync, realpathSync, rmSync, type Stats, statSync } from 'node:fs';
import { networkInterfaces, release } from 'node:os';
import { join } from 'node:path';
import { errorMessage } from '../../src/errors.ts';
import { atLeast, OVERLAY_BWRAP_VERSION, sandboxHost } from '../../src/sandbox/bwrap.ts';
import { setXattr } from '../../src/sandbox/changeset/dirfd.ts';
import { prepareLimits } from '../../src/sandbox/limits.ts';
import { networkTools } from '../../src/sandbox/network/namespace.ts';
import { ADVISORIES } from '../../src/sandbox/vm/advisories.ts';
import { guestHost } from '../../src/sandbox/vm/launch.ts';

// Whether the tests that need a part of the host run: where it is present, or where `required`, a
// NULLRIVET_TEST_REQUIRE_* variable, is set, as in CI, where a part that is missing must fail them
// instead of letting the run pass unchecked. Where they are skipped, why is printed.
export const runWhere = (tests: string, missing: string | null, required: string): boolean => {
  if (missing === null || process.env[required] === '1') return true;
  console.warn(`skipped ${tests}: ${missing}; with ${required}=1 they run, and fail`);
  return false;
};

// The sandbox tests need Bubblewrap and unprivileged user namespaces.
const host = sandboxHost();
const sandboxMissing = (): string | null => {
  if (typeof host === 'string') return host;
  const trial = Bun.spawnSync(
    [host.bwrap, '--unshare-all', '--unshare-user', '--ro-bind', '/', '/', 'true'],
    { stdout: 'ignore', stderr: 'pipe' },
  );
  if (trial.exitCode === 0) return null;
  const said = trial.stderr.toString().trim();
  return `${host.bwrap} cannot start a sandbox: ${said === '' ? `exit code ${trial.exitCode}` : said}`;
};

export const sandboxTestsRun = runWhere(
  'the sandbox tests',
  sandboxMissing(),
  'NULLRIVET_TEST_REQUIRE_SANDBOX',
);

// The overlay options came in Bubblewrap 0.10.0. The overlay tests are skipped with an older one,
// as Ubuntu 24.04 ships, and decided by its version, not by a trial mount: on a version that has
// them, an overlay that fails is a failure. NULLRIVET_TEST_REQUIRE_OVERLAY, set in CI where the
// Bubblewrap installed has them, runs them whatever the version found, so a runner that loses
// them fails instead of skipping them.
const overlayMissing = (): string | null => {
  if (!sandboxTestsRun) return 'they need the sandbox tests';
  if (typeof host === 'string') return host;
  return atLeast(host.version, OVERLAY_BWRAP_VERSION)
    ? null
    : `Bubblewrap ${host.version.join('.')} has no overlay options, which came in ${OVERLAY_BWRAP_VERSION.join('.')}`;
};

export const overlayTestsRun = runWhere(
  'the overlay tests',
  overlayMissing(),
  'NULLRIVET_TEST_REQUIRE_OVERLAY',
);

// A new directory for a runtime directory of the user, which the workspace profile requires on a
// tmpfs: in /dev/shm, a tmpfs on Linux, since the temporary directory can be on disk, as in CI.
export const tmpfsDirectory = (prefix: string): string =>
  realpathSync(mkdtempSync(join('/dev/shm', prefix)));

// The owner of `path`, or why it cannot be read.
const ownerOf = (path: string): number | string => {
  let stats: Stats;
  try {
    stats = statSync(path);
  } catch (error) {
    return `${path} cannot be read: ${errorMessage(error)}`;
  }
  return stats.uid;
};

// Why `path` is not root's as this process sees it, or null. In a user namespace that does not map
// root, as a rootless container's, the system's files belong to the overflow user instead.
const notRoots = (path: string): string | null => {
  const owner = ownerOf(path);
  if (typeof owner === 'string') return owner;
  return owner === 0
    ? null
    : `${path} belongs to uid ${owner}, not to root, as in a user namespace that does not map root`;
};

// The workspace sandbox keeps its overlay's markers in user.* extended attributes of a directory
// on a tmpfs, which tmpfs holds from Linux 6.6 on. It refuses a runtime directory under one that
// another user can change, and the tests take one in /dev/shm, which is root's. They are skipped
// where either is missing, unless NULLRIVET_TEST_REQUIRE_OVERLAY is set, as where the workspace
// sandbox runs.
const workspaceDirectoryMissing = (): string | null => {
  if (process.platform !== 'linux') return 'the workspace sandbox runs on Linux';
  const shm = notRoots('/dev/shm');
  if (shm !== null) return shm;
  const dir = tmpfsDirectory('nullrivet-xattr-');
  try {
    setXattr(dir, 'user.nullrivet', Buffer.alloc(0));
    return null;
  } catch (error) {
    return `the tmpfs of /dev/shm holds no user.* extended attributes, which it does from Linux 6.6: ${errorMessage(error)}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export const workspaceDirectoryTestsRun = runWhere(
  'the workspace directory tests',
  workspaceDirectoryMissing(),
  'NULLRIVET_TEST_REQUIRE_OVERLAY',
);

// Tests take /usr/bin/true and /usr/bin/env for executables only root can replace, as Bubblewrap,
// QEMU and the libraries it loads must be.
export const systemFilesTestsRun = runWhere(
  'the tests that take a system file for one only root can replace',
  notRoots('/') ?? notRoots('/usr/bin/true') ?? notRoots('/usr/bin/env'),
  'NULLRIVET_TEST_REQUIRE_SANDBOX',
);

// The host's first IPv4 address other than the loopback's, which the network tests reach from a
// sandbox as another machine's, or why there is none.
const hostIPv4 = ((): { address: string } | { missing: string } => {
  let interfaces: ReturnType<typeof networkInterfaces>;
  try {
    interfaces = networkInterfaces();
  } catch (error) {
    return { missing: `the host's interfaces cannot be listed: ${errorMessage(error)}` };
  }
  const address = Object.values(interfaces)
    .flat()
    .find((entry) => entry !== undefined && entry.family === 'IPv4' && !entry.internal)?.address;
  return address === undefined
    ? { missing: "the host has no IPv4 address other than the loopback's" }
    : { address };
})();

export const HOST_ADDRESS: string | undefined =
  'address' in hostIPv4 ? hostIPv4.address : undefined;

// The network tests need the sandbox; nftables, util-linux and passt in system directories; and
// the host's IPv4 address. They are skipped where one is missing, unless
// NULLRIVET_TEST_REQUIRE_NETWORK is set, as in CI, where a missing one must fail them instead.
const networkMissing = (): string | null => {
  if (!sandboxTestsRun) return 'they need the sandbox tests';
  const tools = networkTools();
  if (typeof tools === 'string') return tools;
  return 'missing' in hostIPv4 ? hostIPv4.missing : null;
};

export const networkTestsRun = runWhere(
  'the network tests',
  networkMissing(),
  'NULLRIVET_TEST_REQUIRE_NETWORK',
);

// The cgroup tests need the user's service manager, with the CPU, memory and process controllers
// delegated. They are skipped where it is missing, unless NULLRIVET_TEST_REQUIRE_CGROUP is set, as
// in CI where one is started, so a manager that cannot hold the limits fails them instead.
const cgroupMissing = async (): Promise<string | null> => {
  const limits = await prepareLimits(process.env);
  return limits.how === 'cgroup' ? null : limits.warnings.join('; ');
};

export const cgroupTestsRun =
  sandboxTestsRun &&
  runWhere('the cgroup tests', await cgroupMissing(), 'NULLRIVET_TEST_REQUIRE_CGROUP');

// The virtual machine tests boot the host's own kernel, or the one NULLRIVET_TEST_VM_KERNEL names
// with its modules installed, as --vm-kernel would: in CI, the kernels of other distributions.
const vmKernel = process.env.NULLRIVET_TEST_VM_KERNEL || undefined;
const kernelOption = vmKernel === undefined ? {} : { kernel: vmKernel };

// The virtual machine tests run against whatever QEMU and libslirp the host has: they say fixed
// the flaws those releases show no fix of, as an operator would, and those alone, so that the
// check of every other flaw is the start's own. Where no guest can start, every flaw.
const EVERY_FLAW = ADVISORIES.map((advisory) => advisory.id);
const testHost = guestHost({ qemuFixed: EVERY_FLAW, ...kernelOption });
export const QEMU_FIXED_FOR_TESTS: readonly string[] =
  'error' in testHost ? EVERY_FLAW : testHost.fixedByOperator;

// The options of the tests' virtual machines.
export const VM_FOR_TESTS: { kernel?: string; qemuFixed: readonly string[] } = {
  qemuFixed: QEMU_FIXED_FOR_TESTS,
  ...kernelOption,
};

// Where the guest's kernel comes from, and its release, which uname gives in the guest.
export const GUEST_KERNEL = {
  source: vmKernel === undefined ? 'distribution' : 'operator',
  release: 'error' in testHost ? release() : testHost.kernel.release,
} as const;

// The virtual machine tests need the network tests' hosts, and KVM, QEMU and a readable kernel with
// its modules. They are skipped where those are missing, unless NULLRIVET_TEST_REQUIRE_VM is set,
// as in the CI job that provides them, where a guest that cannot start must fail them instead.
export const vmTestsRun = runWhere(
  'the virtual machine tests',
  !networkTestsRun ? 'they need the network tests' : 'error' in testHost ? testHost.error : null,
  'NULLRIVET_TEST_REQUIRE_VM',
);
