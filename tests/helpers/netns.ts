import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, readlinkSync } from 'node:fs';
import { networkTools } from '../../src/sandbox/network/namespace.ts';
import { networkTestsRun } from './sandbox.ts';

// Two network namespaces in a user namespace of the test's own, where the user is root: `host`,
// where the broker's table is made, and `peer`, joined to it by a veth pair, which sends it
// traffic. The host's own network is never touched.

const tools = networkTools();
const IP = ['/usr/bin/ip', '/usr/sbin/ip', '/sbin/ip', '/bin/ip'].find((path) => existsSync(path));
const PING = ['/usr/bin/ping', '/bin/ping', '/usr/sbin/ping'].find((path) => existsSync(path));

export const namespaceTestsRun =
  networkTestsRun && typeof tools !== 'string' && IP !== undefined && PING !== undefined;

export const HOST_ADDRESSES = { 4: '203.0.113.1', 6: '2001:db8:0:0:0:0:0:1' } as const;
// As the broker writes them.
export const PEER_ADDRESSES = { 4: '203.0.113.77', 6: '2001:db8:0:0:0:0:0:77' } as const;

const netOf = (pid: number): string => readlinkSync(`/proc/${pid}/ns/net`);

const holder = async (command: string[], other: string): Promise<ChildProcess> => {
  const child = spawn(command[0] as string, command.slice(1), {
    stdio: 'ignore',
    detached: true,
  });
  const pid = child.pid as number;
  for (let tries = 0; tries < 200; tries += 1) {
    try {
      if (netOf(pid) !== other) return child;
    } catch {
      // Not started yet.
    }
    await Bun.sleep(10);
  }
  throw new Error('the namespace did not start');
};

export interface TestNamespaces {
  // The command that runs nft in the host namespace, as the broker's adapter takes it.
  nft: string[];
  host(args: readonly string[]): { status: number | null; stdout: string; stderr: string };
  // Whether a ping of the peer reaches the host.
  reaches(family: 4 | 6): boolean;
  close(): void;
}

export const startNamespaces = async (): Promise<TestNamespaces> => {
  if (typeof tools === 'string') throw new Error(tools);
  const own = netOf(process.pid);
  const host = await holder(
    [tools.unshare, '--user', '--map-root-user', '--net', '--', 'sleep', '3600'],
    own,
  );
  const hostPid = host.pid as number;
  const enter = (net: number): string[] => [
    tools.nsenter,
    `--user=/proc/${hostPid}/ns/user`,
    `--net=/proc/${net}/ns/net`,
    '--preserve-credentials',
    '--',
  ];
  const peer = await holder(
    [...enter(hostPid), tools.unshare, '--net', '--', 'sleep', '3600'],
    netOf(hostPid),
  );
  const peerPid = peer.pid as number;
  const run = (net: number, args: readonly string[]) => {
    const [file, ...rest] = [...enter(net), ...args];
    const result = spawnSync(file as string, rest, { encoding: 'utf8', timeout: 10_000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const must = (net: number, args: readonly string[]): void => {
    const result = run(net, args);
    if (result.status !== 0) throw new Error(`${args.join(' ')}: ${result.stderr}`);
  };
  const ip = IP as string;
  must(hostPid, [
    ip,
    'link',
    'add',
    'v0',
    'type',
    'veth',
    'peer',
    'name',
    'v1',
    'netns',
    String(peerPid),
  ]);
  for (const [net, device, addresses] of [
    [hostPid, 'v0', HOST_ADDRESSES],
    [peerPid, 'v1', PEER_ADDRESSES],
  ] as const) {
    must(net, [ip, 'link', 'set', 'lo', 'up']);
    must(net, [ip, 'addr', 'add', `${addresses[4]}/24`, 'dev', device]);
    must(net, [ip, '-6', 'addr', 'add', `${addresses[6]}/64`, 'dev', device, 'nodad']);
    must(net, [ip, 'link', 'set', device, 'up']);
  }
  const kill = (child: ChildProcess): void => {
    try {
      process.kill(-(child.pid as number), 'SIGKILL');
    } catch {
      // Ended already.
    }
  };
  return {
    nft: [...enter(hostPid), tools.nft],
    host: (args) => run(hostPid, args),
    reaches: (family) =>
      run(peerPid, [PING as string, `-${family}`, '-c1', '-W1', HOST_ADDRESSES[family]]).status ===
      0,
    close: () => {
      kill(peer);
      kill(host);
    },
  };
};
