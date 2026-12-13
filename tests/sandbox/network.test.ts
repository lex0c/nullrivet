import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, Socket } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandboxHost } from '../../src/sandbox/bwrap.ts';
import { prepareLimits } from '../../src/sandbox/limits.ts';
import {
  NetworkControl,
  type NetworkOptions,
  normalizedListing,
} from '../../src/sandbox/network/control.ts';
import { namespaceEndpoint } from '../../src/sandbox/network/endpoint.ts';
import {
  GIVEN_UP,
  holdsNetwork,
  inNewNamespaces,
  type Namespaces,
  type NetworkTools,
  networkTools,
  pinNamespaces,
  releaseNamespaces,
  runInNamespaces,
} from '../../src/sandbox/network/namespace.ts';
import {
  hostRelaysEcho,
  namespaceFile,
  PASTA_LIMITS,
  type PastaScope,
  routedOut,
} from '../../src/sandbox/network/pasta.ts';
import {
  type Network,
  NOTHING,
  parseNetwork,
  rulesetFor,
  type Scope,
} from '../../src/sandbox/network/ruleset.ts';
import { cgroupTestsRun, networkTestsRun } from '../helpers/sandbox.ts';

// The transactions of a scope installed into one table in place of the other.
const generate = (scope: Scope): string[] => rulesetFor(scope, 'nullrivet_b', 'nullrivet_a');

const net = (text: string): Network => {
  const parsed = parseNetwork(text);
  if (parsed === null) throw new Error(`not a network: ${text}`);
  return parsed;
};

describe("pasta's readiness", () => {
  const HEADER =
    'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n';
  test('takes an IPv4 route out for configured, on a host without IPv6 too', () => {
    const v4 = `${HEADER}eth0\t00000000\t0102000A\t0003\t0\t0\t0\t00000000\t0\t0\t0\n`;
    expect(routedOut(v4, '')).toBe(true);
    expect(
      routedOut(`${HEADER}lo\t0000007F\t00000000\t0001\t0\t0\t0\t000000FF\t0\t0\t0\n`, ''),
    ).toBe(false);
    expect(routedOut('', '')).toBe(false);
  });
});

describe('the ruleset of a scope', () => {
  test("holds the proxy's port to 127.0.0.1 and to the window, ahead of the loopback", () => {
    const window = {
      from: new Date('2026-11-20T12:00:00Z'),
      until: new Date('2026-11-20T21:00:00Z'),
    };
    const lines = rulesetFor({ allow: [], deny: [], window }, 'nullrivet_a', null, 3128)
      .join('')
      .split('\n')
      .map((line) => line.trim());
    const out = lines.indexOf('oif "lo" accept');
    expect(lines.slice(out - 4, out)).toEqual([
      'oif "lo" meta nfproto ipv6 tcp dport 3128 goto refuse',
      'oif "lo" ip daddr != 127.0.0.1 tcp dport 3128 goto refuse',
      'oif "lo" tcp dport 3128 meta time < "2026-11-20 12:00:00" goto refuse',
      'oif "lo" tcp dport 3128 meta time >= "2026-11-20 21:00:00" goto refuse',
    ]);
    expect(rulesetFor({ allow: [], deny: [] }, 'nullrivet_a', null).join('')).not.toContain(
      'dport 3128',
    );
  });

  test('refuses packets outside its window, inward to the second, in both directions', () => {
    const text = generate({
      allow: [],
      deny: [],
      window: {
        from: new Date('2026-11-20T12:00:00.250Z'),
        until: new Date('2026-11-20T21:00:00.750Z'),
      },
    }).join('');
    const lines = text.split('\n').map((line) => line.trim());
    // Right after the loopback, before neighbour discovery and anything else that accepts.
    const out = lines.indexOf('oif "lo" accept');
    expect(lines.slice(out + 1, out + 3)).toEqual([
      'meta time < "2026-11-20 12:00:01" goto refuse',
      'meta time >= "2026-11-20 21:00:00" goto refuse',
    ]);
    const into = lines.indexOf('iif "lo" accept');
    expect(lines.slice(into + 1, into + 3)).toEqual([
      'meta time < "2026-11-20 12:00:01" drop',
      'meta time >= "2026-11-20 21:00:00" drop',
    ]);
    expect(() =>
      generate({
        allow: [],
        deny: [],
        window: {
          from: new Date('2026-11-20T12:00:00.250Z'),
          until: new Date('2026-11-20T12:00:00.750Z'),
        },
      }),
    ).toThrow('the window must last at least a second');
    expect(() =>
      generate({
        allow: [],
        deny: [],
        window: { from: new Date('1900-01-01T00:00:00Z'), until: new Date('2026-01-01T00:00:00Z') },
      }),
    ).toThrow('the window must lie between 1970 and 2500');
  });

  test('parses networks into the full form it writes, host bits cleared', () => {
    expect(parseNetwork('203.0.113.7/28')).toEqual({
      family: 4,
      address: '203.0.113.0',
      prefix: 28,
    });
    expect(parseNetwork('198.51.100.9')).toEqual({
      family: 4,
      address: '198.51.100.9',
      prefix: 32,
    });
    expect(parseNetwork('2001:db8::1/64')).toEqual({
      family: 6,
      address: '2001:db8:0:0:0:0:0:0',
      prefix: 64,
    });
    expect(parseNetwork('::ffff:198.51.100.9')?.address).toBe('0:0:0:0:0:ffff:c633:6409');
    for (const bad of [
      '203.0.113.0/33',
      '2001:db8::/129',
      'fe80::1%eth0',
      '203.0.113.0/28; flush ruleset',
      'app.example',
      '',
      '1.2.3',
    ]) {
      expect(parseNetwork(bad)).toBeNull();
    }
  });

  test('refuses values it did not write: a network out of its form, ports, a rate', () => {
    const forged = { family: 4 as const, address: '1.2.3.4/0 accept', prefix: 32 };
    expect(() => generate({ allow: [{ network: forged }], deny: [] })).toThrow();
    expect(() =>
      generate({ allow: [{ network: net('203.0.113.0/28'), ports: [0] }], deny: [] }),
    ).toThrow();
    expect(() =>
      generate({ allow: [{ network: net('203.0.113.0/28'), ports: [] }], deny: [] }),
    ).toThrow();
    expect(() => generate({ ...NOTHING, newConnectionsPerSecond: 0.5 })).toThrow();
  });

  test('denies before it allows, and accepts an incoming packet only from where it may go', () => {
    const transactions = generate({
      allow: [
        { network: net('203.0.113.0/28'), ports: [443, 80, 443] },
        // Inside the network above, for the same port: an interval set refuses the overlap.
        { network: net('203.0.113.8/30'), ports: [443] },
        { network: net('2001:db8::/64') },
      ],
      deny: [net('203.0.113.5')],
      newConnectionsPerSecond: 20,
    });
    const text = transactions.join('');
    const lines = text.split('\n').map((line) => line.trim());
    const at = (start: string) => lines.findIndex((line) => line.startsWith(start));
    expect(at('ip daddr @deny4 goto refuse')).toBeLessThan(
      at('ip daddr . tcp dport @tcp4 goto admit'),
    );
    expect(at('meta nfproto ipv6 exthdr rt exists goto refuse')).toBeLessThan(
      at('ip6 daddr . tcp dport @tcp6 goto admit'),
    );
    // With a rate, what the scope authorizes is metered, and only that, once for each flow; a
    // meter that could not take the address refuses.
    expect(lines.slice(at('chain admit {') + 1, at('chain admit {') + 7)).toEqual([
      'ct mark 0x00000001 accept',
      'ct state new meta nfproto ipv4 update @new4 { ip daddr limit rate over 20/second burst 20 packets } goto refuse',
      'ct state new meta nfproto ipv4 ip daddr != @new4 goto refuse',
      'ct state new meta nfproto ipv6 update @new6 { ip6 daddr limit rate over 20/second burst 20 packets } goto refuse',
      'ct state new meta nfproto ipv6 ip6 daddr != @new6 goto refuse',
      'ct mark set 0x00000001 accept',
    ]);
    // A routing header is refused first in both directions, before neighbour discovery.
    expect(at('meta nfproto ipv6 exthdr rt exists goto refuse')).toBeLessThan(
      at('icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit }'),
    );
    expect(at('meta nfproto ipv6 exthdr rt exists drop')).toBeLessThan(
      at('icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-advert }'),
    );
    expect(lines.filter((line) => line.includes('update @new4'))).toHaveLength(1);
    // Without a rate, what the scope authorizes is accepted at once.
    expect(generate({ allow: [], deny: [] }).join('')).toContain(
      'ip daddr . tcp dport @tcp4 accept',
    );
    expect(lines).toContain(
      'set tcp4 { type ipv4_addr . inet_service; flags interval; elements = { 203.0.113.0/28 . 80, 203.0.113.0/28 . 443 }; }',
    );
    expect(lines).toContain(
      'set any6 { type ipv6_addr; flags interval; elements = { 2001:db8:0:0:0:0:0:0/64 }; }',
    );
    expect(lines).toContain(
      'set deny4 { type ipv4_addr; flags interval; elements = { 203.0.113.5/32 }; }',
    );
    // No rule accepts a packet only because its connection is established.
    for (const line of lines.filter((rule) => rule.includes('ct state established'))) {
      expect(line).toMatch(/saddr( \. (tcp|udp) sport)? @(tcp|udp|any|echo)[46] /);
    }
    expect(lines.filter((line) => line.includes('policy drop;'))).toHaveLength(2);
    // The scope's table is made anew, and put in force with the deletion of the other in one last
    // transaction: the table that closes the network stays.
    expect(lines.slice(0, 2)).toEqual([
      'add table inet nullrivet_b',
      'delete table inet nullrivet_b',
    ]);
    expect(transactions[0]).not.toContain('hook');
    expect(transactions.at(-1)).toContain('type filter hook output');
    expect(transactions.at(-1)).toMatch(
      /add table inet nullrivet_a\ndelete table inet nullrivet_a\n$/,
    );
    expect(text).not.toContain('flush');
  });

  test('stages a large scope in transactions that decide nothing, then puts it in force in one', () => {
    const allow = Array.from({ length: 1500 }, (_, i) => ({
      network: net(`10.${100 + Math.floor(i / 250)}.${i % 250}.0/24`),
      ports: [443],
    }));
    const transactions = generate({ allow, deny: [] });
    expect(transactions.length).toBeGreaterThan(2);
    expect(transactions[0]).toContain('delete table inet nullrivet_b');
    // Until the last, no chain is on a hook: what is staged decides nothing.
    for (const staged of transactions.slice(0, -1)) expect(staged).not.toContain('hook');
    for (const later of transactions.slice(1, -1)) {
      expect(
        later
          .split('\n')
          .filter((line) => line !== '')
          .every((line) => line.startsWith('add element inet nullrivet_b ')),
      ).toBe(true);
    }
  });
});

describe('the listing an installed ruleset is checked by', () => {
  const listing = (sets: Record<string, unknown>[]): string =>
    JSON.stringify({
      nftables: [
        { metainfo: { version: '1.1.7', json_schema_version: 1 } },
        { table: { family: 'inet', name: 'nullrivet_a', handle: 1 } },
        ...sets.map((set, index) => ({
          set: { family: 'inet', table: 'nullrivet_a', handle: index + 2, ...set },
        })),
      ],
    });
  const rate = {
    name: 'new4',
    type: 'ipv4_addr',
    flags: ['dynamic', 'timeout'],
    size: 65536,
    timeout: 10,
  };
  const deny = { name: 'deny4', type: 'ipv4_addr', flags: ['interval'], elem: ['192.0.2.1'] };

  // A kernel that reports the number of a set's elements has nft list it as the set's count.
  test("leaves out the elements of the rate limit's sets and their count, which the traffic sets", () => {
    expect(normalizedListing(listing([{ ...rate, elem: ['192.0.2.1'], count: 1 }, deny]))).toBe(
      normalizedListing(listing([rate, deny])),
    );
  });

  test('keeps the elements and the count of the other sets', () => {
    const plain = normalizedListing(listing([rate, deny]));
    expect(normalizedListing(listing([rate, { ...deny, count: 1 }]))).not.toBe(plain);
    expect(normalizedListing(listing([rate, { ...deny, elem: ['192.0.2.2'] }]))).not.toBe(plain);
  });
});

// A sandbox in new namespaces, as the security profile starts it, whose command waits until the
// host writes to its block descriptor.
const tools = networkTools();
const hostAddress = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry !== undefined && entry.family === 'IPv4' && !entry.internal)?.address;

// The sandbox's address and gateway, so that the host's own address is another machine's to it.
const ADDRESS = { address: '10.0.2.15', prefix: 24, gateway: '10.0.2.2' };

// The client the sandbox runs: each check prints one JSON line, [name, outcome].
const CLIENT = `
import json, os, socket, struct, subprocess, sys, time
host, gw, marker, tcp_ok, tcp_other, udp_ok, udp_other, loop_port, udp_loop = sys.argv[1:10]
open(os.path.join(marker, 'ran'), 'w').close()
def out(name, value): print(json.dumps([name, value]), flush=True)
def outcome(e): return type(e).__name__
def tcp(name, addr, port, family=socket.AF_INET, timeout=3):
    s = socket.socket(family); s.settimeout(timeout)
    try: s.connect((addr, int(port))); s.sendall(b'x'); out(name, 'reply ' + s.recv(50).decode())
    except OSError as e: out(name, outcome(e))
    finally: s.close()
def udp(name, addr, port):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(3)
    try: s.sendto(b'x', (addr, int(port))); out(name, 'reply ' + s.recvfrom(50)[0].decode())
    except OSError as e: out(name, outcome(e))
def ping(name, addr):
    try:
        p = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_ICMP); p.settimeout(3)
        p.sendto(struct.pack('!BBHHH', 8, 0, 0, 0, 1) + b'ping', (addr, 0)); out(name, 'reply type %d' % p.recvfrom(100)[0][0])
    except OSError as e: out(name, outcome(e))
def run(name, argv):
    try: out(name, subprocess.run(argv, capture_output=True, timeout=10).returncode)
    except OSError as e: out(name, outcome(e))
def wait(name):
    while not os.path.exists(os.path.join(marker, name)): time.sleep(0.05)
mode, nft = sys.argv[10:12]
if mode == 'probe':
    tcp('tcp allowed', host, tcp_ok)
    tcp('tcp other port', host, tcp_other)
    tcp('tcp host loopback service', host, loop_port)
    tcp('tcp own loopback to host service', '127.0.0.1', loop_port)
    tcp('tcp gateway to host loopback', gw, loop_port)
    tcp('tcp cloud metadata', '169.254.169.254', 80)
    tcp('tcp ipv6', '2001:db8::1', 80, socket.AF_INET6)
    udp('udp allowed', host, udp_ok)
    udp('udp other port', host, udp_other)
    udp('udp own loopback to host service', '127.0.0.1', udp_loop)
    ping('icmp allowed', host)
    ping('icmp other', '192.0.2.1')
    run('nft flush', [nft, 'flush', 'ruleset'])
    run('sysctl write', ['sh', '-c', 'echo "1 0" > /proc/sys/net/ipv4/ping_group_range'])
    run('new user namespace', ['unshare', '--user', 'true'])
    listener = socket.socket(); listener.bind(('0.0.0.0', 47199)); listener.listen()
    out('listening', 47199); wait('go')
elif mode == 'gateway':
    tcp('tcp gateway to host loopback', gw, loop_port, timeout=2)
elif mode == 'keep':
    s = socket.socket(); s.settimeout(3); s.connect((host, int(tcp_ok)))
    s.sendall(b'1'); out('kept first', s.recv(50).decode()); wait('go')
    try: s.sendall(b'2'); out('kept after', 'reply ' + s.recv(50).decode())
    except OSError as e: out('kept after', outcome(e))
    tcp('tcp allowed after', host, tcp_ok)
elif mode == 'rate':
    made = 0
    for _ in range(10):
        s = socket.socket(); s.settimeout(3)
        try: s.connect((host, int(tcp_ok))); made += 1
        except OSError: pass
        finally: s.close()
    out('rate made', made)
elif mode == 'watch':
    end = time.time() + 20
    while time.time() < end and not os.path.exists(os.path.join(marker, 'stop')):
        s = socket.socket(); s.settimeout(0.2)
        try: s.connect((host, int(tcp_ok))); out('reached', time.time())
        except OSError: pass
        finally: s.close()
        time.sleep(0.05)
    out('watched', True)
elif mode == 'stream':
    s = socket.socket(); s.settimeout(3); s.connect((host, int(tcp_ok)))
    out('streaming', True)
    end = time.time() + 20
    try:
        while time.time() < end and not os.path.exists(os.path.join(marker, 'stop')):
            s.sendall(('%.6f\\n' % time.time()).encode()); time.sleep(0.01)
    except OSError as e: out('stream ended', outcome(e))
    out('streamed', True)
elif mode == 'udp listen':
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(0.2)
    s.sendto(b'x', (host, int(udp_ok))); out('udp listening', True)
    end = time.time() + 20
    while time.time() < end and not os.path.exists(os.path.join(marker, 'stop')):
        try: out('udp got', float(s.recv(100).decode()))
        except OSError: pass
    out('udp listened', True)
elif mode == 'flood':
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    refused = 0
    for i in range(70000):
        try: s.sendto(b'x', ('10.%d.%d.%d' % (200 + i // 65536, (i // 256) % 256, i % 256), 9))
        except OSError: refused += 1
    out('flooded', refused)
    made = 0
    for _ in range(10):
        c = socket.socket(); c.settimeout(3)
        try: c.connect((host, int(tcp_ok))); made += 1
        except OSError: pass
        finally: c.close()
    out('rate made', made)
elif mode == 'connected':
    tcp('tcp allowed', host, tcp_ok); wait('go'); tcp('tcp allowed after', host, tcp_ok, timeout=2)
`;

interface Servers {
  tcpOk: number;
  tcpOther: number;
  udpOk: number;
  udpOther: number;
  loopback: number;
  udpLoopback: number;
  close: () => void;
}

const servers = async (): Promise<Servers> => {
  const opened: (Server | UdpSocket)[] = [];
  const tcpServer = async (host: string, tag: string): Promise<number> => {
    const server = createServer((socket) => {
      socket.on('data', (data) => socket.write(`${tag}${data}`));
      socket.on('error', () => undefined);
    });
    opened.push(server);
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    return (server.address() as { port: number }).port;
  };
  const udpServer = async (host = '0.0.0.0'): Promise<number> => {
    const socket = createSocket('udp4');
    opened.push(socket);
    socket.on('message', (data, from) => socket.send(`udp${data}`, from.port, from.address));
    await new Promise<void>((resolve) => socket.bind(0, host, resolve));
    return socket.address().port;
  };
  return {
    tcpOk: await tcpServer('0.0.0.0', 'ok'),
    tcpOther: await tcpServer('0.0.0.0', 'other'),
    udpOk: await udpServer(),
    udpOther: await udpServer(),
    loopback: await tcpServer('127.0.0.1', 'loopback'),
    udpLoopback: await udpServer('127.0.0.1'),
    close: () => {
      for (const server of opened) server.close();
    },
  };
};

interface Sandbox {
  child: ChildProcess;
  pid: number;
  marker: string;
  lines: [string, unknown][];
  release: () => void;
  waitFor: (name: string) => Promise<unknown>;
  ended: Promise<number | null>;
}

const started: Sandbox[] = [];
const cleanups: (() => void | Promise<void>)[] = [];
// A control releases its namespaces once its helpers have ended, which for one that hangs takes the
// helper's timeout.
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const sandbox of started.splice(0)) {
    if (sandbox.child.exitCode === null) sandbox.child.kill('SIGKILL');
    rmSync(sandbox.marker, { recursive: true, force: true });
  }
}, 30_000);

const startSandbox = (t: NetworkTools, s: Servers, mode: string): Sandbox => {
  const host = sandboxHost();
  if (typeof host === 'string') throw new Error(host);
  const marker = mkdtempSync(join(tmpdir(), 'nullrivet-network-'));
  const uid = String(process.getuid?.() ?? 1000);
  const gid = String(process.getgid?.() ?? 1000);
  const [file, ...args] = inNewNamespaces(t, [
    host.bwrap,
    '--unshare-all',
    '--share-net',
    '--unshare-user',
    '--uid',
    uid,
    '--gid',
    gid,
    '--disable-userns',
    '--cap-drop',
    'ALL',
    '--die-with-parent',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--bind',
    marker,
    marker,
    '--block-fd',
    '3',
    'python3',
    '-I',
    '-c',
    CLIENT,
    hostAddress as string,
    ADDRESS.gateway,
    marker,
    String(s.tcpOk),
    String(s.tcpOther),
    String(s.udpOk),
    String(s.udpOther),
    String(s.loopback),
    String(s.udpLoopback),
    mode,
    // By its path: a user's PATH, as Debian gives it, leaves out the system directories.
    t.nft,
  ]);
  const child = spawn(file as string, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  const lines: [string, unknown][] = [];
  let buffer = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
      lines.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  child.stderr?.on('data', () => undefined);
  const block = child.stdio[3] as NodeJS.WritableStream;
  const sandbox: Sandbox = {
    child,
    pid: child.pid as number,
    marker,
    lines,
    release: () => block.write('x'),
    waitFor: async (name) => {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const found = lines.find(([line]) => line === name);
        if (found !== undefined) return found[1];
        if (Date.now() > deadline) throw new Error(`no ${name} in ${JSON.stringify(lines)}`);
        await Bun.sleep(20);
      }
    },
    ended: new Promise((resolve) => child.once('exit', (code) => resolve(code))),
  };
  started.push(sandbox);
  return sandbox;
};

const signal = (sandbox: Sandbox, name: string): void =>
  writeFileSync(join(sandbox.marker, name), '');

// The scope of the tests: one TCP and one UDP port of the host's address, and ICMP echo to it.
const hostScope = (s: Servers): Scope => ({
  allow: [{ network: net(hostAddress as string), ports: [s.tcpOk, s.udpOk] }],
  deny: [],
});

const prepared = async (
  t: NetworkTools,
  s: Servers,
  mode: string,
  scope = hostScope(s),
  options: NetworkOptions = {},
) => {
  const sandbox = startSandbox(t, s, mode);
  // The namespaces exist once the sandbox's process runs Bubblewrap in them.
  await Bun.sleep(200);
  const control = await NetworkControl.prepare(t, pinNamespaces(sandbox.pid), scope, {
    address: ADDRESS,
    ...options,
  });
  cleanups.push(() => control.dispose());
  return { sandbox, control };
};

// The namespaces of `pid`, pinned for a test, released after it.
const pinned = (pid: number): Namespaces => {
  const namespaces = pinNamespaces(pid);
  cleanups.push(() => releaseNamespaces(namespaces));
  return namespaces;
};

const pastaOf = (pid: number): number | undefined =>
  readdirSync('/proc')
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number)
    .find((candidate) => {
      try {
        const cmdline = readFileSync(`/proc/${candidate}/cmdline`, 'utf8').split('\0');
        return (
          cmdline.includes('--netns') &&
          cmdline.includes(namespaceFile(pid)) &&
          cmdline.some((arg) => arg.endsWith('pasta'))
        );
      } catch {
        return false;
      }
    });

describe.if(networkTestsRun && process.platform === 'linux')('the network of a sandbox', () => {
  const t = (): NetworkTools => {
    if (typeof tools === 'string') throw new Error(tools);
    if (hostAddress === undefined) throw new Error('the host has no IPv4 address to test with');
    return tools;
  };

  test('lets through what the scope authorizes and refuses the rest at once', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const { sandbox } = await prepared(t(), s, 'probe');
    sandbox.release();
    expect(await sandbox.waitFor('listening')).toBe(47199);
    // Nothing of the namespace is forwarded to the host, even once pasta would have looked for
    // ports to forward, which it does each second when told to.
    await Bun.sleep(2_500);
    for (const address of ['127.0.0.1', hostAddress as string]) {
      const refused = await new Promise<boolean>((resolve) => {
        const socket = new Socket();
        socket.once('connect', () => {
          socket.destroy();
          resolve(false);
        });
        socket.once('error', () => resolve(true));
        socket.connect(47199, address);
      });
      expect(refused).toBe(true);
    }
    signal(sandbox, 'go');
    await sandbox.ended;
    const {
      'nft flush': flush,
      'sysctl write': sysctl,
      'new user namespace': userns,
      ...rest
    } = Object.fromEntries(sandbox.lines);
    // Refused, with whatever code the program gives its failure.
    for (const code of [flush, sysctl, userns]) expect(code).toBeGreaterThan(0);
    expect(rest).toEqual({
      'tcp allowed': 'reply okx',
      'tcp other port': 'ConnectionRefusedError',
      'tcp host loopback service': 'ConnectionRefusedError',
      'tcp own loopback to host service': 'ConnectionRefusedError',
      'tcp gateway to host loopback': 'ConnectionRefusedError',
      'tcp cloud metadata': 'ConnectionRefusedError',
      'tcp ipv6': expect.stringMatching(/Error$/),
      'udp allowed': 'reply udpx',
      'udp other port': 'PermissionError',
      // No answer: the sandbox's own loopback holds nothing pasta would forward to the host's.
      'udp own loopback to host service': 'TimeoutError',
      // pasta relays echo with the host's ICMP echo sockets, which the host's ping group range
      // may refuse the user.
      'icmp allowed': hostRelaysEcho() ? 'reply type 0' : 'TimeoutError',
      'icmp other': 'PermissionError',
      listening: 47199,
    });
  }, 60_000);

  test('does not map the gateway to the host loopback, even where the scope allows it', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const { sandbox } = await prepared(t(), s, 'gateway', {
      allow: [{ network: net(`${ADDRESS.gateway}/32`) }],
      deny: [],
    });
    sandbox.release();
    await sandbox.ended;
    expect(Object.fromEntries(sandbox.lines)['tcp gateway to host loopback']).not.toMatch(/^reply/);
  }, 60_000);

  test('limits the new connections each destination gets per second', async () => {
    const s = await servers();
    cleanups.push(s.close);
    for (const [rate, expected] of [
      [undefined, 10],
      [2, 'limited'],
    ] as const) {
      const { sandbox } = await prepared(t(), s, 'rate', {
        ...hostScope(s),
        ...(rate === undefined ? {} : { newConnectionsPerSecond: rate }),
      });
      sandbox.release();
      const made = (await sandbox.waitFor('rate made')) as number;
      if (expected === 'limited') {
        // Ten at once, for two a second: two pass, three if a second turned meanwhile.
        expect(made).toBeGreaterThanOrEqual(1);
        expect(made).toBeLessThanOrEqual(3);
      } else {
        expect(made).toBe(expected);
      }
      await sandbox.ended;
    }
  }, 60_000);

  test('keeps its rate when a flood of destinations out of scope would fill its meter', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const { sandbox } = await prepared(t(), s, 'flood', {
      ...hostScope(s),
      newConnectionsPerSecond: 2,
    });
    sandbox.release();
    // Every one refused, and none of them takes a place in the meter.
    expect(await sandbox.waitFor('flooded')).toBe(70_000);
    const made = (await sandbox.waitFor('rate made')) as number;
    expect(made).toBeGreaterThanOrEqual(1);
    expect(made).toBeLessThanOrEqual(3);
    await sandbox.ended;
  }, 60_000);

  test('cuts an open connection at its next packet once its destination is revoked', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const { sandbox, control } = await prepared(t(), s, 'keep');
    sandbox.release();
    expect(await sandbox.waitFor('kept first')).toBe('ok1');
    await control.replace(NOTHING);
    signal(sandbox, 'go');
    await sandbox.ended;
    const outcome = Object.fromEntries(sandbox.lines);
    expect(outcome['kept after']).toBe('ConnectionResetError');
    expect(outcome['tcp allowed after']).toBe('ConnectionRefusedError');
  }, 60_000);

  test("gives pasta the namespace by a file of its own, never by the sandbox's process in /proc", async () => {
    const s = await servers();
    cleanups.push(s.close);
    const { sandbox } = await prepared(t(), s, 'probe');
    const pasta = pastaOf(sandbox.pid) as number;
    const args = readFileSync(`/proc/${pasta}/cmdline`, 'utf8').split('\0');
    expect(args[args.indexOf('--netns') + 1]).toBe(namespaceFile(sandbox.pid));
    expect(args.filter((arg) => arg.startsWith('/proc/'))).toEqual([]);
    // The file is in pasta's mount namespace alone.
    expect(existsSync(namespaceFile(sandbox.pid))).toBe(false);
  }, 60_000);

  test('closes the network, an open connection with it, and ends pasta', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const { sandbox, control } = await prepared(t(), s, 'keep');
    sandbox.release();
    await sandbox.waitFor('kept first');
    await control.close();
    signal(sandbox, 'go');
    await sandbox.ended;
    // Revoked, then without a way out once pasta ended: the connection carries nothing more.
    const outcome = Object.fromEntries(sandbox.lines);
    expect(outcome['kept after']).not.toMatch(/^reply/);
    expect(outcome['tcp allowed after']).not.toMatch(/^reply/);
  }, 60_000);

  // An nft that, once, takes a second to install a scope, as a helper slowed down would, installs
  // something else than it is given, cannot list the ruleset, or hangs installing the table that
  // closes the network.
  const brokenNft = (
    behavior: 'slow' | 'tamper' | 'unlisted' | 'hang' | 'failAddition' | 'failActivation',
  ) => {
    const dir = mkdtempSync(join(tmpdir(), 'nullrivet-nft-test-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const once = join(dir, 'once');
    const nft = join(dir, 'nft');
    const scope = '[ "$1" = -f ] && ! grep -q nullrivet_closed "$2"';
    // When the condition holds, once, the action runs instead of nft.
    const [condition, action] = {
      slow: [scope, `sleep 1; exec ${t().nft} "$@"`],
      tamper: [
        scope,
        `table=$(sed -n 's/^table inet \\(nullrivet_[ab]\\) {$/\\1/p' "$2" | head -n 1); { cat "$2"; echo "add element inet $table any4 { 192.0.2.99/32 }"; } > ${dir}/tampered; exec ${t().nft} -f ${dir}/tampered`,
      ],
      // A scope's transaction fails, once: one that adds elements, or the one that puts the scope
      // in force. What the namespace holds at that moment is kept.
      failAddition: [
        `${scope} && grep -q '^add element' "$2"`,
        `${t().nft} list ruleset > ${dir}/at-failure; exit 1`,
      ],
      failActivation: [
        `${scope} && grep -q 'hook output' "$2"`,
        `${t().nft} list ruleset > ${dir}/at-failure; exit 1`,
      ],
      unlisted: ['[ "$1" = -j ]', 'exit 1'],
      hang: ['[ "$1" = -f ] && grep -q nullrivet_closed "$2"', 'exec sleep 30'],
    }[behavior];
    writeFileSync(
      nft,
      `#!/bin/sh\nif [ -e ${once} ] && ${condition}; then rm -f ${once}; ${action}; fi\nexec ${t().nft} "$@"\n`,
      { mode: 0o755 },
    );
    return {
      tools: { ...t(), nft },
      arm: () => writeFileSync(once, ''),
      atFailure: () => readFileSync(join(dir, 'at-failure'), 'utf8'),
    };
  };

  const watched = async (
    behavior: Parameters<typeof brokenNft>[0],
    scope?: (s: Servers) => Scope,
  ) => {
    const s = await servers();
    cleanups.push(s.close);
    const nft = brokenNft(behavior);
    const sandbox = startSandbox(nft.tools, s, 'watch');
    await Bun.sleep(200);
    const control = await NetworkControl.prepare(
      nft.tools,
      pinNamespaces(sandbox.pid),
      (scope ?? hostScope)(s),
      {
        address: ADDRESS,
      },
    );
    cleanups.push(() => control.dispose());
    sandbox.release();
    await sandbox.waitFor('reached');
    const reachedAfter = (seconds: number) =>
      sandbox.lines.filter(([name, at]) => name === 'reached' && (at as number) > seconds);
    return { s, nft, sandbox, control, reachedAfter };
  };

  test('lets nothing through once closed, and keeps it so whatever installation lands after', async () => {
    const { s, nft, sandbox, control, reachedAfter } = await watched('slow');
    // An installation that lands a second later, after the close.
    nft.arm();
    const granting = control.replace(hostScope(s));
    await Bun.sleep(100);
    await control.close();
    const closedAt = Date.now() / 1000;
    await expect(control.replace(hostScope(s))).rejects.toThrow('the network was closed');
    await granting.catch(() => undefined);
    // Beside pasta's end, the table that stops everything, which the late installation left.
    const held = await runInNamespaces(t(), pinned(sandbox.pid), [t().nft, 'list', 'ruleset']);
    expect(held).toContain('table inet nullrivet_closed');
    await Bun.sleep(1_500);
    signal(sandbox, 'stop');
    await sandbox.waitFor('watched');
    expect(reachedAfter(closedAt + 0.05)).toEqual([]);
    expect(control.failure()).toBeNull();
  }, 60_000);

  test('closes at once even when nft hangs installing the table that closes', async () => {
    const { nft, sandbox, control, reachedAfter } = await watched('hang');
    nft.arm();
    const started = Date.now();
    await control.close();
    // pasta ended without waiting for the helper, which hangs until its timeout.
    expect(Date.now() - started).toBeLessThan(2_000);
    await Bun.sleep(1_500);
    signal(sandbox, 'stop');
    await sandbox.waitFor('watched');
    expect(reachedAfter(started / 1000 + 0.5)).toEqual([]);
  }, 60_000);

  test('keeps the scope when traffic fills the sets of the rate limit during a replacement', async () => {
    const { s, sandbox, control, reachedAfter } = await watched('slow', (servers) => ({
      ...hostScope(servers),
      newConnectionsPerSecond: 1000,
    }));
    const startedAt = Date.now() / 1000;
    for (let i = 0; i < 3; i++) {
      await control.replace({ ...hostScope(s), newConnectionsPerSecond: 1000 });
      await Bun.sleep(200);
    }
    expect(control.failure()).toBeNull();
    await Bun.sleep(1_500);
    signal(sandbox, 'stop');
    await sandbox.waitFor('watched');
    expect(reachedAfter(startedAt + 0.8).length).toBeGreaterThan(0);
  }, 60_000);

  test('installs a scope of thousands of networks, in several transactions', async () => {
    const { s, control, sandbox, reachedAfter } = await watched('slow');
    const networks = Array.from({ length: 3000 }, (_, i) => ({
      network: net(`10.${100 + Math.floor(i / 250)}.${i % 250}.0/24`),
      ports: [443],
    }));
    const scope = { ...hostScope(s), allow: [...hostScope(s).allow, ...networks] };
    expect(generate(scope).length).toBeGreaterThan(2);
    const installedAt = Date.now() / 1000;
    await control.replace(scope);
    expect(control.failure()).toBeNull();
    await Bun.sleep(1_500);
    signal(sandbox, 'stop');
    await sandbox.waitFor('watched');
    expect(reachedAfter(installedAt + 0.5).length).toBeGreaterThan(0);
  }, 60_000);

  test('puts a large scope in force whole or not at all: a failure leaves the old one, then closes', async () => {
    for (const behavior of ['failAddition', 'failActivation'] as const) {
      const { s, nft, sandbox, control, reachedAfter } = await watched(behavior);
      // The new scope: thousands of networks, and the host on another port than the old one.
      const networks = Array.from({ length: 3000 }, (_, i) => ({
        network: net(`10.${100 + Math.floor(i / 250)}.${i % 250}.0/24`),
        ports: [443],
      }));
      const scope = {
        allow: [{ network: net(hostAddress as string), ports: [s.tcpOther] }, ...networks],
        deny: [],
      };
      nft.arm();
      await expect(control.replace(scope)).rejects.toThrow();
      const closedAt = Date.now() / 1000;
      // At the failure, the old scope was in force, and nothing of the new one.
      const held = nft.atFailure();
      expect(held).toContain(`. ${s.tcpOk}`);
      expect(held.match(/hook output/g)).toHaveLength(1);
      expect(control.failure()).toContain('the scope could not be installed');
      await Bun.sleep(1_500);
      signal(sandbox, 'stop');
      await sandbox.waitFor('watched');
      expect(reachedAfter(closedAt + 0.05)).toEqual([]);
      sandbox.child.kill('SIGKILL');
      await sandbox.ended;
    }
  }, 120_000);

  test('closes the network when the kernel does not hold the scope as written', async () => {
    const s = await servers();
    cleanups.push(s.close);
    for (const behavior of ['tamper', 'unlisted'] as const) {
      const nft = brokenNft(behavior);
      const sandbox = startSandbox(nft.tools, s, 'connected');
      await Bun.sleep(200);
      const control = await NetworkControl.prepare(
        nft.tools,
        pinNamespaces(sandbox.pid),
        hostScope(s),
        {
          address: ADDRESS,
        },
      );
      cleanups.push(() => control.dispose());
      sandbox.release();
      expect(await sandbox.waitFor('tcp allowed')).toBe('reply okx');
      nft.arm();
      await expect(control.replace(hostScope(s))).rejects.toThrow();
      expect(control.failure()).toContain('the scope could not be installed');
      signal(sandbox, 'go');
      await sandbox.ended;
      expect(Object.fromEntries(sandbox.lines)['tcp allowed after']).not.toMatch(/^reply/);
    }
  }, 60_000);

  test('stays closed when pasta ends, and says so', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const { sandbox, control } = await prepared(t(), s, 'connected');
    sandbox.release();
    expect(await sandbox.waitFor('tcp allowed')).toBe('reply okx');
    const pasta = pastaOf(sandbox.pid);
    expect(pasta).toBeDefined();
    process.kill(pasta as number, 'SIGKILL');
    const deadline = Date.now() + 5_000;
    while (control.failure() === null && Date.now() < deadline) await Bun.sleep(20);
    expect(control.failure()).toContain('pasta exited');
    signal(sandbox, 'go');
    await sandbox.ended;
    expect(Object.fromEntries(sandbox.lines)['tcp allowed after']).not.toMatch(/^reply/);
    expect(pastaOf(sandbox.pid)).toBeUndefined();
  }, 60_000);

  test('never runs the command when the network cannot be prepared', async () => {
    const s = await servers();
    cleanups.push(s.close);
    for (const broken of [
      // The ruleset cannot be installed.
      { ...t(), nft: '/bin/false' },
      // pasta cannot start.
      { ...t(), pasta: '/bin/false' },
    ]) {
      const sandbox = startSandbox(broken, s, 'probe');
      await Bun.sleep(200);
      await expect(
        NetworkControl.prepare(broken, pinNamespaces(sandbox.pid), hostScope(s), {
          address: ADDRESS,
        }),
      ).rejects.toThrow();
      // The caller ends the sandbox without releasing it.
      sandbox.child.kill('SIGKILL');
      await sandbox.ended;
      expect(existsSync(join(sandbox.marker, 'ran'))).toBe(false);
    }
  }, 60_000);

  test("runs the helpers without the host's environment, which holds provider keys", async () => {
    const holder = spawn(
      inNewNamespaces(t(), ['sleep', '10'])[0] as string,
      inNewNamespaces(t(), ['sleep', '10']).slice(1),
    );
    cleanups.push(() => {
      holder.kill('SIGKILL');
    });
    await Bun.sleep(200);
    process.env.NULLRIVET_TEST_SECRET = 'key';
    try {
      const seen = await runInNamespaces(t(), pinned(holder.pid as number), [
        t().sh,
        '-c',
        'echo "[$NULLRIVET_TEST_SECRET]"',
      ]);
      expect(seen).toBe('[]\n');
    } finally {
      delete process.env.NULLRIVET_TEST_SECRET;
    }
  });

  test("refuses to pin the host's own namespaces", () => {
    expect(() => pinNamespaces(process.pid)).toThrow(
      `process ${process.pid} runs in the host's user namespace`,
    );
  });

  test('enters the namespaces pinned, even once the process they were taken from has ended', async () => {
    const holder = spawn(t().unshare, ['--user', '--map-root-user', '--net', '--', 'sleep', '30'], {
      stdio: 'ignore',
    });
    await Bun.sleep(200);
    const namespaces = pinned(holder.pid as number);
    const net = readlinkSync(`/proc/${holder.pid}/ns/net`);
    holder.kill('SIGKILL');
    await new Promise((resolve) => holder.once('exit', resolve));
    const seen = await runInNamespaces(t(), namespaces, [
      t().sh,
      '-c',
      'readlink /proc/self/ns/net',
    ]);
    expect(seen.trim()).toBe(net);
    expect(holdsNetwork(namespaces)).toBe(false);
  });

  test('does not take a pasta that ends right after configuring the namespace for ready', async () => {
    const s = await servers();
    cleanups.push(s.close);
    // A pasta that gives the namespace a route, then ends.
    const dir = mkdtempSync(join(tmpdir(), 'nullrivet-fake-pasta-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const pasta = join(dir, 'pasta');
    writeFileSync(
      pasta,
      [
        '#!/bin/sh',
        'for arg; do [ "$previous" = --netns ] && namespace=$arg; previous=$arg; done',
        `${t().nsenter} --net="$namespace" ${t().sh} -c 'ip tuntap add mode tap name t0 && ip addr add 10.9.9.9/24 dev t0 && ip link set t0 up' || exit 3`,
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const broken = { ...t(), pasta };
    const sandbox = startSandbox(broken, s, 'probe');
    await Bun.sleep(200);
    await expect(
      NetworkControl.prepare(broken, pinNamespaces(sandbox.pid), hostScope(s), {
        address: ADDRESS,
      }),
    ).rejects.toThrow('pasta exited with code 0');
    sandbox.child.kill('SIGKILL');
    await sandbox.ended;
    expect(existsSync(join(sandbox.marker, 'ran'))).toBe(false);
  }, 60_000);

  test('never runs the command when the sandbox ends before it is released', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const { sandbox } = await prepared(t(), s, 'probe');
    sandbox.child.kill('SIGKILL');
    await sandbox.ended;
    expect(existsSync(join(sandbox.marker, 'ran'))).toBe(false);
  }, 60_000);
});

// The ruleset alone, in a namespace of its own with an interface that answers nothing: what its
// rules do to real packets, which the sandbox's tests reach only through pasta.
describe.if(networkTestsRun && process.platform === 'linux')('the ruleset on real packets', () => {
  const inNamespace = (scope: Scope, python: string): string => {
    const tools = networkTools() as NetworkTools;
    const dir = mkdtempSync(join(tmpdir(), 'nullrivet-ruleset-'));
    try {
      const scripts = rulesetFor(scope, 'nullrivet_a', null).map((text, index) => {
        const path = join(dir, `${index}.nft`);
        writeFileSync(path, text);
        return path;
      });
      writeFileSync(join(dir, 'client.py'), python);
      const setup = [
        'ip link add d0 type dummy && ip link set d0 up',
        'ip addr add 10.9.0.1/16 dev d0 && ip -6 addr add fd00:99::1/64 dev d0 nodad',
        `for script in ${scripts.join(' ')}; do ${tools.nft} -f "$script" || exit 1; done`,
        `python3 -I ${join(dir, 'client.py')}`,
      ].join(' && ');
      const run = Bun.spawnSync(
        [tools.unshare, '--user', '--map-root-user', '--net', tools.sh, '-c', setup],
        { env: { PATH: '/usr/bin:/usr/sbin:/bin:/sbin', TZ: 'UTC' } },
      );
      if (run.exitCode !== 0) throw new Error(run.stderr.toString());
      return run.stdout.toString().trim();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test('refuses a packet with an IPv6 routing header to an authorized destination', () => {
    const result = inNamespace(
      { allow: [{ network: net('fd00:99::/64') }], deny: [] },
      [
        'import socket, ipaddress',
        'def send(header):',
        '    s = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)',
        '    if header: s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_RTHDR, header)',
        '    try: s.sendto(b"x", ("fd00:99::2", 9)); return "sent"',
        '    except OSError as e: return type(e).__name__',
        // Segment routing, which an unprivileged process may set: the packet goes to the first
        // segment, which the rules see, and on to the last, which they do not.
        'segments = [ipaddress.IPv6Address(a).packed for a in ("fd00:98::1", "fd00:99::2")]',
        'header = bytes([0, 4, 4, 1, 1, 0, 0, 0]) + b"".join(segments)',
        'print(send(None), send(header))',
      ].join('\n'),
    );
    expect(result).toBe('sent PermissionError');
  });

  test('counts a flow once against the rate, however many datagrams it sends unanswered', () => {
    const result = inNamespace(
      { allow: [{ network: net('10.9.0.0/16') }], deny: [], newConnectionsPerSecond: 2 },
      [
        'import socket',
        'def send(address, sock=None):',
        '    s = sock or socket.socket(socket.AF_INET, socket.SOCK_DGRAM)',
        '    try: s.sendto(b"x", (address, 9)); return 1',
        '    except OSError: return 0',
        'one = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)',
        'print(sum(send("10.9.1.1", one) for _ in range(10)), sum(send("10.9.1.2") for _ in range(10)))',
      ].join('\n'),
    );
    // One flow: its ten datagrams. Ten flows, one socket each: two, the rate.
    expect(result).toBe('10 2');
  });
});

describe.if(networkTestsRun && process.platform === 'linux')("the proxy's port", () => {
  const t = (): NetworkTools => {
    if (typeof tools === 'string') throw new Error(tools);
    if (hostAddress === undefined) throw new Error('the host has no IPv4 address to test with');
    return tools;
  };
  const ENDPOINT_PROBE = join(import.meta.dir, '..', 'helpers', 'endpoint-probe.ts');
  // The proxy's socket, made in the sandbox's namespace as the session makes it, served by this
  // process: it answers "proxy" to whoever reaches it.
  const proxyIn = async (pid: number): Promise<void> => {
    const endpoint = await namespaceEndpoint(t(), pinned(pid), 3128);
    const server = createServer((socket) => socket.end('proxy\n'));
    await new Promise<void>((resolve) => server.listen({ fd: endpoint.fd }, resolve));
    // Closing the server closes the socket.
    cleanups.push(() => void server.close());
  };
  const PROBE = [
    'import socket',
    'for host in ("127.0.0.1", "127.0.0.2", "::1"):',
    '    try:',
    '        s = socket.create_connection((host, 3128), timeout=3)',
    '        print(host, s.recv(64).decode().strip() or "nothing")',
    '    except OSError as e:',
    '        print(host, type(e).__name__)',
  ].join('\n');

  test('reaches the proxy at 127.0.0.1 alone, on a socket of the namespace no process of the host reaches', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const { sandbox } = await prepared(t(), s, 'probe', hostScope(s), { proxyPort: 3128 });
    await proxyIn(sandbox.pid);
    const seen = await runInNamespaces(t(), pinned(sandbox.pid), [
      t().sh,
      '-c',
      `python3 -I -c '${PROBE}'`,
    ]);
    expect(seen).toBe(
      '127.0.0.1 proxy\n127.0.0.2 ConnectionRefusedError\n::1 ConnectionRefusedError\n',
    );
    // The socket listens in the namespace, and nothing of the host's network leads to it: pasta
    // forwards none of the namespace's ports.
    const listening = (table: string) => /^\s*\d+: 0100007F:0C38 00000000:0000 0A /m.test(table);
    expect(listening(readFileSync(`/proc/${sandbox.pid}/net/tcp`, 'utf8'))).toBe(true);
    const pasta = readFileSync(`/proc/${pastaOf(sandbox.pid)}/cmdline`, 'utf8').split('\0');
    expect(pasta[pasta.indexOf('-T') + 1]).toBe('none');
  }, 60_000);

  test("refuses the proxy's port once the network closes, by a close or by pasta's end, while the proxy still listens", async () => {
    // The sandbox's own services of the loopback stay, apart from the proxy's port.
    const OWN = [
      'import socket',
      'own = socket.socket(); own.bind(("127.0.0.1", 0)); own.listen()',
      'c = socket.create_connection(own.getsockname(), timeout=2); print("own", "reached")',
    ].join('\n');
    for (const how of ['close', 'pasta'] as const) {
      const s = await servers();
      cleanups.push(s.close);
      const { sandbox, control } = await prepared(t(), s, 'probe', hostScope(s), {
        proxyPort: 3128,
      });
      await proxyIn(sandbox.pid);
      const namespaces = pinned(sandbox.pid);
      const run = (script: string) =>
        runInNamespaces(t(), namespaces, [t().sh, '-c', `python3 -I -c '${script}'`]);
      const proxy = async () => (await run(PROBE)).split('\n')[0];
      expect(await proxy()).toBe('127.0.0.1 proxy');
      if (how === 'close') await control.close();
      else process.kill(pastaOf(sandbox.pid) as number, 'SIGKILL');
      // The table that closes the network goes in without the close waiting for it.
      const deadline = Date.now() + 5_000;
      let seen = await proxy();
      while (seen !== '127.0.0.1 ConnectionRefusedError' && Date.now() < deadline) {
        await Bun.sleep(100);
        seen = await proxy();
      }
      expect(`${how}: ${seen}`).toBe(`${how}: 127.0.0.1 ConnectionRefusedError`);
      expect(control.failure() === null ? 'none' : how).toBe(how === 'pasta' ? 'pasta' : 'none');
      // A pasta that ends by itself is a failure, told at once to those that hold another way out;
      // a close without one is not.
      const stopped = await Promise.race([control.stopped, Bun.sleep(100).then(() => 'pending')]);
      if (how === 'pasta') expect(stopped).toStartWith('pasta exited on SIGKILL');
      else expect(stopped).toBe('pending');
      expect(await run(OWN)).toBe('own reached\n');
    }
  }, 90_000);

  test('cuts a connection to the proxy open across the close, in both directions', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const { sandbox, control } = await prepared(t(), s, 'probe', hostScope(s), {
      proxyPort: 3128,
    });
    const namespaces = pinned(sandbox.pid);
    const sockets: Socket[] = [];
    // Closing a server leaves the connections it accepted open.
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
    });
    const serve = async (port: number, onConnection: (socket: Socket) => void): Promise<void> => {
      const endpoint = await namespaceEndpoint(t(), namespaces, port);
      const server = createServer((socket) => {
        sockets.push(socket);
        socket.on('error', () => undefined);
        onConnection(socket);
      });
      await new Promise<void>((resolve) => server.listen({ fd: endpoint.fd }, resolve));
      cleanups.push(() => void server.close());
    };
    // The proxy's side keeps the first connection alone: any other, such as a probe accepted
    // before the table that closes the network is in, is not the one under test.
    let original: Socket | null = null;
    const received: string[] = [];
    await serve(3128, (socket) => {
      if (original !== null) return;
      original = socket;
      socket.on('data', (data) => received.push(data.toString()));
      socket.write('before\n');
    });
    // A channel of the namespace's loopback, which the close keeps, tells the sandbox's side when
    // to go on: once it read the first line, it waits for the test to close the network.
    let channel: Socket | null = null;
    let markReady: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    await serve(3129, (socket) => {
      channel = socket;
      socket.once('data', () => markReady());
    });
    const client = runInNamespaces(t(), namespaces, [
      t().sh,
      '-c',
      `python3 -I -c '${[
        'import socket',
        'proxy = socket.create_connection(("127.0.0.1", 3128), timeout=5)',
        'channel = socket.create_connection(("127.0.0.1", 3129), timeout=8)',
        'seen = proxy.recv(64)',
        'channel.sendall(b"ready\\n")',
        'channel.recv(64)',
        // The proxy's line, written before the go, would be there by now.
        'proxy.settimeout(1)',
        'try:',
        '    seen += proxy.recv(64)',
        '    print("read", "returned")',
        'except OSError as e:',
        '    print("read", type(e).__name__)',
        'try:',
        '    proxy.sendall(b"from the sandbox\\n")',
        '    proxy.recv(64)',
        '    print("sent", "answered")',
        'except OSError as e:',
        '    print("sent", type(e).__name__)',
        'print(seen.decode().replace("\\n", " ").strip())',
      ].join('\n')}'`,
    ]);
    await Promise.race([
      ready,
      client.then((output) => {
        throw new Error(`the sandbox's side ended before it read the first line: ${output}`);
      }),
    ]);
    // Closed, with the table that closes the network in: its installation sets a failure when it
    // fails, and a probe is refused.
    await control.dispose();
    expect(control.failure()).toBeNull();
    const probe = await runInNamespaces(t(), namespaces, [
      t().sh,
      '-c',
      `python3 -I -c '${PROBE}'`,
    ]);
    expect(probe.split('\n')[0]).toBe('127.0.0.1 ConnectionRefusedError');
    const proxySide = original as Socket | null;
    if (proxySide === null) throw new Error('the proxy did not accept the connection');
    await new Promise<void>((resolve, reject) =>
      proxySide.write('after\n', (error) => (error ? reject(error) : resolve())),
    );
    (channel as Socket | null)?.write('go\n');
    // Neither side gets what the other sent after the close: the proxy's line is not read, and
    // the sandbox's is refused with a reset.
    expect(await client).toBe('read TimeoutError\nsent ConnectionResetError\nbefore\n');
    // A turn of the event loop or two, for the proxy's side to read what reached it.
    await Bun.sleep(200);
    expect(received.join('')).toBe('');
  }, 60_000);

  test("holds a virtual machine's loopback to the proxy alone, and to nothing once closed", async () => {
    const s = await servers();
    cleanups.push(s.close);
    const { sandbox, control } = await prepared(t(), s, 'probe', hostScope(s), {
      proxyPort: 3128,
      loopback: 'proxy-only',
    });
    await proxyIn(sandbox.pid);
    const namespaces = pinned(sandbox.pid);
    // A service of the namespace's own loopback, which answers whoever reaches it.
    const probe = (port: number, name: string) =>
      [
        'import socket, threading',
        'own = socket.socket(); own.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)',
        `own.bind(("127.0.0.1", ${port})); own.listen()`,
        'def serve():',
        '    while True:',
        '        c, _ = own.accept(); c.sendall(b"own"); c.close()',
        'threading.Thread(target=serve, daemon=True).start()',
        `for port in (${port === 3128 ? '3128,' : `${port}, 3128`}):`,
        '    try:',
        '        s = socket.create_connection(("127.0.0.1", port), timeout=2)',
        `        print(${JSON.stringify(name)}, port, s.recv(64).decode().strip() or "nothing")`,
        '    except OSError as e:',
        `        print(${JSON.stringify(name)}, port, type(e).__name__)`,
      ].join('\n');
    const run = (script: string) =>
      runInNamespaces(t(), namespaces, [t().sh, '-c', `python3 -I -c '${script}'`]);
    expect(await run(probe(47300, 'open'))).toBe(
      'open 47300 ConnectionRefusedError\nopen 3128 proxy\n',
    );
    await control.close();
    // Closed: the proxy's socket is still there, and reached by nothing.
    expect(await run(probe(47301, 'closed'))).toBe(
      'closed 47301 TimeoutError\nclosed 3128 TimeoutError\n',
    );
  }, 60_000);

  test("says why the proxy's socket cannot be made in the namespace, and leaves no socket open", async () => {
    const [file, ...args] = inNewNamespaces(t(), ['sleep', '30']);
    const holder = spawn(file as string, args);
    cleanups.push(() => {
      holder.kill('SIGKILL');
    });
    await Bun.sleep(200);
    const probe = Bun.spawn(
      [process.execPath, '--no-env-file', ENDPOINT_PROBE, String(holder.pid), '3128'],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const [output, errors, code] = await Promise.all([
      new Response(probe.stdout).text(),
      new Response(probe.stderr).text(),
      probe.exited,
    ]);
    if (code !== 0) throw new Error(`the probe failed (code ${code}): ${errors}`);
    const seen = JSON.parse(output) as {
      port: number;
      endpoint: string;
      held: { sockets: string[] };
      taken: string | null;
      givenUp: string | null;
      left: { sockets: string[] };
    };
    expect(seen.port).toBe(3128);
    // Once the helpers' standard streams closed, the socket of the endpoint alone is held, and
    // none is left after it closed. The whole of what the probe saw is printed on a failure.
    expect(seen).toMatchObject({ held: { sockets: [seen.endpoint] }, left: { sockets: [] } });
    // The port is taken in the namespace by the first socket.
    expect(seen.taken).toMatch(
      /^the proxy's socket could not be made in the sandbox's network: .*the proxy's socket could not listen on port 3128 of the loopback$/,
    );
    // A start given up is told as such, which the session leaves out of what failed.
    expect(seen.givenUp).toBe(GIVEN_UP);
  }, 30_000);

  test('refuses the proxy outside the window, in the kernel', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const window = {
      from: new Date(Date.now() + 3_600_000),
      until: new Date(Date.now() + 7_200_000),
    };
    const { sandbox } = await prepared(
      t(),
      s,
      'probe',
      { ...hostScope(s), window },
      { proxyPort: 3128 },
    );
    await proxyIn(sandbox.pid);
    const seen = await runInNamespaces(t(), pinned(sandbox.pid), [
      t().sh,
      '-c',
      `python3 -I -c '${PROBE}'`,
    ]);
    expect(seen.split('\n')[0]).toBe('127.0.0.1 ConnectionRefusedError');
  }, 60_000);
});

describe.if(networkTestsRun && process.platform === 'linux')('the window of a scope', () => {
  const t = (): NetworkTools => {
    if (typeof tools === 'string') throw new Error(tools);
    if (hostAddress === undefined) throw new Error('the host has no IPv4 address to test with');
    return tools;
  };
  // A window that ends on a whole second, `seconds` from now, as the kernel holds it.
  const endingIn = (seconds: number) => ({
    from: new Date(Date.now() - 60_000),
    until: new Date((Math.ceil(Date.now() / 1000) + seconds) * 1000),
  });

  test('ends in the kernel, with the host doing nothing: its event loop held across the end', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const window = endingIn(2);
    const { sandbox } = await prepared(t(), s, 'watch', { ...hostScope(s), window });
    sandbox.release();
    await sandbox.waitFor('reached');
    // Nothing of the host runs until well past the end, as when it is suspended or starved.
    Bun.sleepSync(window.until.getTime() - Date.now() + 1_500);
    signal(sandbox, 'stop');
    await sandbox.waitFor('watched');
    const reached = sandbox.lines
      .filter(([name]) => name === 'reached')
      .map(([, at]) => at as number);
    expect(reached.length).toBeGreaterThan(0);
    expect(reached.filter((at) => at >= window.until.getTime() / 1000)).toEqual([]);
  }, 60_000);

  test('lets no byte through that a connection wrote after the end', async () => {
    const s = await servers();
    cleanups.push(s.close);
    // A server that keeps what arrives: the client sends the time it writes, every 10 ms.
    let received = '';
    const capture = createServer((socket) => {
      socket.on('data', (data) => {
        received += data.toString();
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => capture.listen(0, '0.0.0.0', resolve));
    cleanups.push(() => {
      capture.close();
    });
    const custom = { ...s, tcpOk: (capture.address() as { port: number }).port };
    const window = endingIn(2);
    const { sandbox } = await prepared(t(), custom, 'stream', { ...hostScope(custom), window });
    sandbox.release();
    await sandbox.waitFor('streaming');
    await Bun.sleep(window.until.getTime() - Date.now() + 1_500);
    signal(sandbox, 'stop');
    await sandbox.waitFor('streamed');
    const written = received
      .split('\n')
      .filter((line) => /^\d+\.\d{6}$/.test(line))
      .map(Number);
    expect(written.length).toBeGreaterThan(20);
    expect(Math.max(...written)).toBeLessThan(window.until.getTime() / 1000);
  }, 60_000);

  test('lets no packet in after the end, on a flow the sandbox opened before it', async () => {
    const s = await servers();
    cleanups.push(s.close);
    // A server that answers the first datagram with one every 10 ms, holding the time it is sent.
    const sender = createSocket('udp4');
    let timer: ReturnType<typeof setInterval> | undefined;
    sender.on('message', (_, from) => {
      timer ??= setInterval(
        () => sender.send(String(Date.now() / 1000), from.port, from.address),
        10,
      );
    });
    await new Promise<void>((resolve) => sender.bind(0, '0.0.0.0', resolve));
    cleanups.push(() => {
      clearInterval(timer);
      sender.close();
    });
    const custom = { ...s, udpOk: sender.address().port };
    const window = endingIn(2);
    const { sandbox } = await prepared(t(), custom, 'udp listen', { ...hostScope(custom), window });
    sandbox.release();
    await sandbox.waitFor('udp listening');
    await Bun.sleep(window.until.getTime() - Date.now() + 1_500);
    signal(sandbox, 'stop');
    await sandbox.waitFor('udp listened');
    const got = sandbox.lines.filter(([name]) => name === 'udp got').map(([, at]) => at as number);
    expect(got.length).toBeGreaterThan(20);
    expect(got.filter((at) => at >= window.until.getTime() / 1000)).toEqual([]);
  }, 60_000);

  test('refuses everything before its start', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const window = {
      from: new Date(Date.now() + 3_600_000),
      until: new Date(Date.now() + 7_200_000),
    };
    const { sandbox } = await prepared(t(), s, 'connected', { ...hostScope(s), window });
    sandbox.release();
    expect(await sandbox.waitFor('tcp allowed')).toBe('ConnectionRefusedError');
  }, 60_000);
});

describe.if(networkTestsRun && cgroupTestsRun)('pasta in a scope of its own', () => {
  const tools = networkTools();
  const t = (): NetworkTools => {
    if (typeof tools === 'string') throw new Error(tools);
    return tools;
  };
  const fakes = mkdtempSync(join(tmpdir(), 'nullrivet-pasta-scope-'));
  afterAll(() => rmSync(fakes, { recursive: true, force: true }));
  let made = 0;
  const script = (body: string): string => {
    made += 1;
    const path = join(fakes, `fake-${made}`);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };
  // A scope for pasta, made as a session makes it; `systemdRun` in place of the real one.
  const scope = async (systemdRun?: string): Promise<PastaScope> => {
    const limited = await prepareLimits(process.env);
    if (limited.scope === undefined) throw new Error(limited.warnings.join('; '));
    made += 1;
    const unit = `nullrivet-pasta-test-${process.pid}-${made}.scope`;
    const prefix = limited.scope(unit, PASTA_LIMITS);
    return {
      prefix: systemdRun === undefined ? prefix : [systemdRun, ...prefix.slice(1)],
      env: limited.env,
      unit,
      limits: PASTA_LIMITS,
    };
  };
  const cgroupOf = (pid: number): string =>
    readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().replace(/^0::/, '');

  test('runs pasta in its scope, with its limits, and ends it whole', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const own = await scope();
    const { sandbox, control } = await prepared(t(), s, 'probe', hostScope(s), { pasta: own });
    const pasta = pastaOf(sandbox.pid) as number;
    const path = cgroupOf(pasta);
    expect(path).toEndWith(`/${own.unit}`);
    expect(readFileSync(`/sys/fs/cgroup${path}/pids.max`, 'utf8').trim()).toBe('8');
    expect(readFileSync(`/sys/fs/cgroup${path}/memory.max`, 'utf8').trim()).toBe(
      String(PASTA_LIMITS.memoryBytes),
    );
    await control.dispose();
    // Empty: the manager removes the scope a moment later.
    const events = `/sys/fs/cgroup${path}/cgroup.events`;
    expect(existsSync(events) ? readFileSync(events, 'utf8') : 'populated 0').toContain(
      'populated 0',
    );
  }, 60_000);

  test('does not end before every process of the scope has, one that ignores TERM included', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const left = `sleep 3599.${process.pid % 1000}`;
    // A pasta that leaves a process in its scope, which ignores SIGTERM.
    const pasta = script(`(trap '' TERM; exec ${left}) &\nexec ${t().pasta} "$@"`);
    const own = await scope();
    const { control } = await prepared({ ...t(), pasta }, s, 'probe', hostScope(s), {
      pasta: own,
    });
    expect(Bun.spawnSync(['pgrep', '-f', left]).exitCode).toBe(0);
    await control.dispose();
    expect(Bun.spawnSync(['pgrep', '-f', left]).exitCode).toBe(1);
  }, 60_000);

  test('refuses a scope that does not hold its limits, and leaves nothing of it', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const ignoring = script(
      'n=$#\nfor arg; do case $arg in MemoryMax=*) arg=MemoryMax=infinity;; esac; set -- "$@" "$arg"; done\nshift $n\nexec /usr/bin/systemd-run "$@"',
    );
    const own = await scope(ignoring);
    await expect(prepared(t(), s, 'probe', hostScope(s), { pasta: own })).rejects.toThrow(
      'the scope of pasta does not hold its limits: memory.max is max instead of 268435456',
    );
    expect(Bun.spawnSync(['pgrep', '-f', own.unit]).exitCode).toBe(1);
    expect(
      Bun.spawnSync(['systemctl', '--user', 'is-active', own.unit], { env: own.env })
        .stdout.toString()
        .trim(),
    ).not.toBe('active');
  }, 60_000);

  test('refuses a pasta its systemd-run did not start', async () => {
    const s = await servers();
    cleanups.push(s.close);
    const own = await scope(script('echo "Failed to start transient scope unit" >&2\nexit 1'));
    await expect(prepared(t(), s, 'probe', hostScope(s), { pasta: own })).rejects.toThrow(
      'pasta exited with code 1: Failed to start transient scope unit',
    );
  }, 60_000);

  test('refuses a pasta it does not follow, and ends it all the same', async () => {
    const s = await servers();
    cleanups.push(s.close);
    // A systemd-run that does not run pasta in place: the process followed is the wrapper.
    const own = await scope(script('/usr/bin/systemd-run "$@"'));
    await expect(prepared(t(), s, 'probe', hostScope(s), { pasta: own })).rejects.toThrow(
      'not pasta',
    );
    await Bun.sleep(200);
    expect(
      Bun.spawnSync(['systemctl', '--user', 'is-active', own.unit], { env: own.env })
        .stdout.toString()
        .trim(),
    ).not.toBe('active');
  }, 60_000);
});
