import { type ChildProcess, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { errorMessage } from '../../errors.ts';
import type { Limits } from '../limits.ts';
import {
  enterArgs,
  enterFds,
  GIVEN_UP,
  HELPER_ENV,
  holdsNetwork,
  type Namespaces,
  NET_FD,
  type NetworkTools,
  runInNamespaces,
} from './namespace.ts';
import { confirmScope, emptied, type HelperScope, unitCgroup } from './scoped.ts';

// pasta connects a sandbox's network namespace to the host's network, translating its TCP, UDP and
// ICMP echo flows into sockets of the host. It runs in the namespaces' user namespace, which gives
// it the capabilities to configure the network namespace, and stays in the host's network.
//
// Nothing is forwarded but what the sandbox opens: no port of the host leads into the namespace,
// and none of the namespace's to the host, in either protocol (`-t none -u none -T none -U none`).
// The proxy, when the scope has names reached through it, listens on a socket made in the
// namespace itself. The gateway's address is not mapped to the host's loopback (`--no-map-gw`),
// which would otherwise reach the host's own services, and DHCP is not offered. A pasta that ends
// leaves the namespace without a way out: it is never started again.
//
// pasta opens the network namespace by a file, never by the sandbox's process in /proc: the SELinux
// policy Fedora gives passt, and the AppArmor profile Debian 12 gives it, refuse pasta the
// namespaces of another process there. The file is bound from the descriptor the host pinned, in a
// mount namespace of pasta's own, on a tmpfs that covers /run/user there alone: the host's view
// stays as it was. It is where podman keeps its namespaces, /run/user/<uid>/netns, the one place
// Debian 12's profile lets pasta open one. That file stays while pasta runs, so pasta does not end
// by itself once the sandbox is gone: the scope it is given must be bound to the sandbox's, for the
// manager to stop it then.

export interface PastaAddress {
  // The namespace's IPv4 address, prefix and gateway. Without them pasta copies the host's
  // address, under which the namespace cannot reach the host's own address.
  address: string;
  prefix: number;
  gateway: string;
}

const READY_TIMEOUT_MS = 10_000;
const POLL_MS = 20;
const SETTLE_MS = 50;
const STOP_GRACE_MS = 2_000;
const PASTA_NAMES = /^pas(?:ta|st)(?:\.avx2)?$/;
const RUN_USER = '/run/user';

// The file pasta opens the network namespace of the sandbox's process `pid` by, in its own mount
// namespace.
export const namespaceFile = (pid: number, uid = process.getuid?.() ?? 0): string =>
  `${RUN_USER}/${uid}/netns/${pid}`;

// The script that mounts a tmpfs on $3, makes the directory $4 in it, binds the network namespace
// held as descriptor NET_FD on the file $5 there, then runs the command without that descriptor;
// its paths come as arguments, never in its text.
const NAMESPACE_FILE_THEN_COMMAND = `"$1" -t tmpfs -o size=64k,mode=0700 nullrivet "$3" && "$2" -p "$4" && : > "$5" && "$1" --bind /proc/self/fd/${NET_FD} "$5" && shift 5 && exec "$@" ${NET_FD}<&-`;

// What pasta may take, beside the sandbox's own limits: it holds a few buffers per connection, in
// one thread.
export const PASTA_LIMITS: Limits = { tasks: 8, memoryBytes: 256 * 1024 * 1024, cpuWeight: 20 };

// A scope of the user's service manager for pasta alone, so that traffic to and from the targets
// costs it what its own limits allow, and its end can be confirmed whole.
export type PastaScope = HelperScope;

// Whether routes, as /proc/net/route and /proc/net/ipv6_route list them, go through an interface
// other than the loopback, which pasta adds once it configured the namespace: a default one, or
// only those of the host's own networks, as in a laboratory without a gateway. A namespace with
// only its loopback already lists IPv6 routes through it, among them a default one that refuses
// everything; link-local and multicast routes come with any interface that is up, configured or
// not.
export const routedOut = (v4: string, v6: string): boolean =>
  v4
    .split('\n')
    .slice(1)
    .map((line) => line.split('\t'))
    .some((fields) => fields.length > 1 && fields[0]?.trim() !== 'lo') ||
  v6
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .some(
      (fields) =>
        fields.length === 10 &&
        fields[9] !== 'lo' &&
        !(fields[0] ?? '').startsWith('fe80') &&
        !(fields[0] ?? '').startsWith('ff'),
    );

// A kernel without IPv6 has no ipv6_route, and a process that ended neither file.
const routes = (path: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

const configured = (pid: number): boolean =>
  routedOut(routes(`/proc/${pid}/net/route`), routes(`/proc/${pid}/net/ipv6_route`));

// The routes of the pinned network namespace, read from inside it, with the shell's builtins.
const ROUTES = [
  'for file in /proc/self/net/route /proc/self/net/ipv6_route; do',
  '  if [ -r "$file" ]; then while IFS= read -r line; do echo "$line"; done < "$file"; fi',
  '  echo --',
  'done',
].join('\n');

// Whether pasta can relay ICMP echo, which it does with ICMP echo sockets of the host: the host's
// ping group range must hold one of the user's groups. Without it, TCP and UDP still pass, and
// echo requests get no reply.
export const hostRelaysEcho = (): boolean => {
  try {
    const [low, high] = readFileSync('/proc/sys/net/ipv4/ping_group_range', 'utf8')
      .trim()
      .split(/\s+/)
      .map(Number);
    const groups = [process.getgid?.(), ...(process.getgroups?.() ?? [])];
    return groups.some(
      (group) =>
        group !== undefined &&
        low !== undefined &&
        high !== undefined &&
        group >= low &&
        group <= high,
    );
  } catch {
    return false;
  }
};

export class Pasta {
  // Why pasta ended; settles only when it does.
  readonly ended: Promise<string>;
  private stopping = false;
  // The cgroup of pasta's scope, once confirmed.
  private cgroup: string | null = null;

  private constructor(
    private readonly child: ChildProcess,
    private readonly scope: PastaScope | undefined,
  ) {
    this.ended = new Promise((resolve) => {
      let output = '';
      const collect = (chunk: Buffer): void => {
        if (output.length < 500) output += chunk.toString();
      };
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      child.once('error', (error) => resolve(`pasta could not start: ${error.message}`));
      child.once('exit', (code, signal) => {
        const how = signal === null ? `with code ${code}` : `on ${signal}`;
        resolve(
          this.stopping
            ? 'pasta was stopped'
            : `pasta exited ${how}${output.trim() === '' ? '' : `: ${output.trim().slice(0, 300)}`}`,
        );
      });
    });
  }

  // Starts pasta for the namespaces, in `scope` when given, and resolves once the network namespace
  // pinned is configured and the scope confirmed.
  static async start(
    tools: NetworkTools,
    namespaces: Namespaces,
    address?: PastaAddress,
    scope?: PastaScope,
    signal?: AbortSignal,
  ): Promise<Pasta> {
    const { pid } = namespaces;
    if (!holdsNetwork(namespaces)) {
      throw new Error(`process ${pid} no longer runs in the network namespace pinned`);
    }
    const netns = namespaceFile(pid);
    const [file, ...args] = [
      ...(scope?.prefix ?? []),
      ...enterArgs(tools, false),
      tools.unshare,
      '--mount',
      '--propagation',
      'private',
      '--',
      tools.sh,
      '-c',
      NAMESPACE_FILE_THEN_COMMAND,
      'sh',
      tools.mount,
      tools.mkdir,
      RUN_USER,
      dirname(netns),
      netns,
      tools.pasta,
      '--foreground',
      '--quiet',
      '--config-net',
      '--no-map-gw',
      '--no-dhcp',
      '--no-dhcpv6',
      '-t',
      'none',
      '-u',
      'none',
      '-T',
      'none',
      '-U',
      'none',
      ...(address === undefined
        ? []
        : ['-a', address.address, '-n', String(address.prefix), '-g', address.gateway]),
      '--netns',
      netns,
      '--netns-only',
    ];
    const child = spawn(file as string, args, {
      stdio: ['ignore', 'pipe', 'pipe', ...enterFds(namespaces)],
      env: { ...HELPER_ENV, ...(scope?.env ?? {}) },
      // Out of the terminal's process group: an interrupt there is the host's to handle.
      detached: true,
    });
    const pasta = new Pasta(child, scope);
    try {
      await pasta.ready(tools, namespaces, signal);
    } catch (error) {
      await pasta.discard(error);
    }
    return pasta;
  }

  private async ready(
    tools: NetworkTools,
    namespaces: Namespaces,
    signal?: AbortSignal,
  ): Promise<void> {
    const { pid } = namespaces;
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let ended: string | null = null;
    void this.ended.then((reason) => {
      ended = reason;
    });
    while (!configured(pid)) {
      if (ended !== null) throw new Error(ended);
      if (signal?.aborted === true) throw new Error(GIVEN_UP);
      if (Date.now() > deadline) {
        throw new Error(`pasta did not configure the namespace within ${READY_TIMEOUT_MS} ms`);
      }
      await Bun.sleep(POLL_MS);
    }
    // A pasta that configured the namespace and ended right after is not a way out: it is checked
    // once more, after its exit had the time to be seen. The namespace configured must be the one
    // pinned, and the sandbox's process still in it.
    await Bun.sleep(SETTLE_MS);
    if (ended !== null) throw new Error(ended);
    const [v4 = '', v6 = ''] = (
      await runInNamespaces(tools, namespaces, [tools.sh, '-c', ROUTES], '', signal)
    ).split('--\n');
    if (!holdsNetwork(namespaces) || !routedOut(v4, v6)) {
      throw new Error('pasta did not configure the network namespace pinned');
    }
    if (this.scope !== undefined) this.confirmScope(this.scope);
  }

  // The process followed is pasta itself, run in place by what started it, in the scope named,
  // which holds the limits asked for: otherwise pasta would be unfollowed, or unlimited.
  private confirmScope(scope: PastaScope): void {
    const pid = this.child.pid as number;
    // pasta runs again as passt.avx2 where the processor has those instructions.
    this.cgroup = confirmScope(pid, scope, 'pasta', PASTA_NAMES);
  }

  // Ends a pasta that did not start as it must, with its scope, and rejects with why.
  private async discard(error: unknown): Promise<never> {
    this.stopping = true;
    this.kill();
    await this.ended;
    const path = this.cgroup ?? (this.scope === undefined ? null : unitCgroup(this.scope.unit));
    if (path !== null) {
      try {
        await emptied(path, 'pasta');
      } catch (left) {
        throw new Error(`${errorMessage(error)}; ${errorMessage(left)}`);
      }
    }
    throw error;
  }

  // Ends pasta, and resolves once its scope holds no process: rejects when one is left.
  async stop(): Promise<void> {
    this.stopping = true;
    this.kill('SIGTERM');
    const timer = setTimeout(() => this.kill(), STOP_GRACE_MS);
    await this.ended;
    clearTimeout(timer);
    if (this.cgroup !== null) await emptied(this.cgroup, 'pasta');
  }

  private kill(signal: NodeJS.Signals = 'SIGKILL'): void {
    const child = this.child;
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
    try {
      process.kill(child.pid, signal);
    } catch {
      // Already gone.
    }
  }
}
