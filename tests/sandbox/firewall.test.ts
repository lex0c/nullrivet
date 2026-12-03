import { afterAll, describe, expect, test } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  HELPER_ENV,
  inNewNamespaces,
  type NetworkTools,
  networkTools,
} from '../../src/sandbox/network/namespace.ts';
import {
  type Network,
  parseNetwork,
  rulesetFor,
  SCOPE_TABLES,
  type Scope,
} from '../../src/sandbox/network/ruleset.ts';
import { networkTestsRun } from '../helpers/sandbox.ts';

// The firewall against a model of the scope: random scopes, installed as the sandbox installs them
// into a namespace of their own, and random destinations around their networks, each sent one
// packet; what the kernel let through is compared with what the scope, read by this model alone,
// authorizes. The model shares nothing with the ruleset's code but its input. The seed is printed;
// NULLRIVET_TEST_FIREWALL_SEED replays one, NULLRIVET_TEST_FIREWALL_SCOPES runs more.

const SCOPES = Number(process.env.NULLRIVET_TEST_FIREWALL_SCOPES ?? 40);
const SEED = Number(
  process.env.NULLRIVET_TEST_FIREWALL_SEED ?? Math.floor(Math.random() * 2 ** 31),
);
const IP = ['/usr/bin/ip', '/usr/sbin/ip', '/sbin/ip', '/bin/ip'].find((path) => existsSync(path));

// A generator of its own, so that a seed gives the same scopes everywhere.
const random = (() => {
  let state = SEED >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
})();
const below = (n: number): number => Math.floor(random() * n);
const pick = <T>(items: readonly T[]): T => items[below(items.length)] as T;

type Family = 4 | 6;
const BITS = { 4: 32n, 6: 128n } as const;

// Addresses as numbers, read and written here, apart from the code under test.
const addressValue = (family: Family, text: string): bigint => {
  if (family === 4) return text.split('.').reduce((sum, part) => (sum << 8n) | BigInt(part), 0n);
  let groups = text;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(groups)?.[1];
  if (dotted !== undefined) {
    const v4 = addressValue(4, dotted);
    groups = `${groups.slice(0, -dotted.length)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const [head = '', tail] = groups.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const all = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return all.reduce((sum, group) => (sum << 16n) | BigInt(`0x${group}`), 0n);
};
const textOf = (family: Family, value: bigint): string =>
  family === 4
    ? [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 0xffn)).join('.')
    : Array.from({ length: 8 }, (_, index) =>
        ((value >> BigInt(112 - 16 * index)) & 0xffffn).toString(16),
      ).join(':');

interface Range {
  family: Family;
  first: bigint;
  last: bigint;
}
const rangeOf = (network: Network): Range => {
  const family = network.family as Family;
  const host = (1n << (BITS[family] - BigInt(network.prefix))) - 1n;
  const first = addressValue(family, network.address);
  return { family, first, last: first | host };
};
const holds = (range: Range, family: Family, value: bigint): boolean =>
  range.family === family && value >= range.first && value <= range.last;

// Addresses no packet of the probe may be sent to: the namespace's own and its loopback, an
// unspecified or broadcast one, multicast and link-local, which do not take the default route.
const special = (family: Family, value: bigint): boolean => {
  if (family === 4) {
    const first = Number(value >> 24n);
    return (
      first === 0 ||
      first === 127 ||
      first >= 224 ||
      value >> 16n === 0x0a63n ||
      value >> 16n === 0xa9fen
    );
  }
  const top = value >> 112n;
  return (
    value <= 1n ||
    top >= 0xff00n ||
    (top & 0xffc0n) === 0xfe80n ||
    top === 0xfd99n ||
    value >> 32n === 0xffffn
  );
};

const randomNetwork = (family: Family): Network => {
  for (;;) {
    const value =
      family === 4
        ? BigInt(below(2 ** 32))
        : (BigInt(pick([0x2001, 0x2400, 0x2600, 0x2a00, 0x2c0f])) << 112n) |
          (BigInt(below(2 ** 16)) << 96n) |
          (BigInt(below(2 ** 32)) << 64n) |
          (BigInt(below(2 ** 32)) << 32n) |
          BigInt(below(2 ** 32));
    if (special(family, value)) continue;
    const prefix =
      family === 4
        ? pick([8, 12, 16, 20, 24, 28, 30, 31, 32])
        : pick([32, 48, 56, 64, 96, 112, 120, 127, 128]);
    const network = parseNetwork(`${textOf(family, value)}/${prefix}`) as Network;
    if (!special(family, rangeOf(network).first) && !special(family, rangeOf(network).last))
      return network;
  }
};

// A network inside `outer`, for a deny that wins over part of an allow.
const inside = (outer: Network): Network => {
  const family = outer.family as Family;
  const range = rangeOf(outer);
  const prefix = Math.min(Number(BITS[family]), outer.prefix + 1 + below(4));
  const span = range.last - range.first + 1n;
  const offset =
    span <= 1n ? 0n : BigInt(Math.floor(random() * Number(span > 2n ** 52n ? 2n ** 52n : span)));
  return parseNetwork(`${textOf(family, range.first + offset)}/${prefix}`) as Network;
};

const PORTS = [1, 22, 53, 80, 443, 1024, 8080, 65535];

// The network of the same size right after `network`, or null past the family's last address.
const adjacent = (network: Network): Network | null => {
  const family = network.family as Family;
  const next = rangeOf(network).last + 1n;
  if (next >= 1n << BITS[family] || special(family, next)) return null;
  return parseNetwork(`${textOf(family, next)}/${network.prefix}`) as Network;
};

const randomPorts = (): number[] => [
  ...new Set(Array.from({ length: 1 + below(3) }, () => pick(PORTS))),
];

const randomScope = (): Scope => {
  const allow: { network: Network; ports?: number[] }[] = Array.from(
    { length: 1 + below(6) },
    () => {
      const network = randomNetwork(random() < 0.5 ? 4 : 6);
      return random() < 0.3 ? { network } : { network, ports: randomPorts() };
    },
  );
  // Networks the sets must hold apart or together as they are: one right after another, and one
  // inside another, with ports of their own.
  for (const entry of [...allow]) {
    const roll = random();
    const near = roll < 0.3 ? adjacent(entry.network) : roll < 0.6 ? inside(entry.network) : null;
    if (near !== null)
      allow.push(random() < 0.3 ? { network: near } : { network: near, ports: randomPorts() });
  }
  const deny = Array.from({ length: below(3) }, () =>
    random() < 0.7
      ? inside((pick(allow) as { network: Network }).network)
      : randomNetwork(random() < 0.5 ? 4 : 6),
  );
  const now = Date.now();
  const hour = 3_600_000;
  const window = pick([
    undefined,
    undefined,
    undefined,
    { from: new Date(now - hour), until: new Date(now + hour) },
    { from: new Date(now + hour), until: new Date(now + 2 * hour) },
    { from: new Date(now - 2 * hour), until: new Date(now - hour) },
  ]);
  return { allow, deny, ...(window === undefined ? {} : { window }) };
};

interface Destination {
  family: Family;
  // As sent: a mapped IPv6 address goes out as the IPv4 one it holds.
  address: string;
  protocol: 'tcp' | 'udp' | 'icmp';
  port: number;
}

// The destinations a scope is probed at: the edges of each of its networks and just past them,
// with ports in and out of each entry's, addresses elsewhere, and IPv4 ones written as mapped IPv6.
const destinationsOf = (scope: Scope): Destination[] => {
  const found: Destination[] = [];
  const at = (family: Family, value: bigint, ports: readonly number[]) => {
    if (value < 0n || value >= 1n << BITS[family] || special(family, value)) return;
    const address = textOf(family, value);
    for (const port of ports) {
      for (const protocol of ['tcp', 'udp'] as const)
        found.push({ family, address, protocol, port });
      if (family === 4 && random() < 0.3) {
        found.push({ family: 6, address: `::ffff:${address}`, protocol: 'tcp', port });
      }
    }
    found.push({ family, address, protocol: 'icmp', port: 0 });
  };
  const ports = (entry?: readonly number[]) => {
    const own = entry ?? [pick(PORTS)];
    const other = PORTS.find((port) => !own.includes(port)) ?? 2;
    return [...own, other];
  };
  for (const entry of scope.allow) {
    const range = rangeOf(entry.network);
    const mid = range.first + (range.last - range.first) / 2n;
    for (const value of [range.first, range.last, mid, range.first - 1n, range.last + 1n]) {
      at(range.family, value, ports(entry.ports));
    }
  }
  for (const network of scope.deny) {
    const range = rangeOf(network);
    for (const value of [range.first, range.last, range.first - 1n, range.last + 1n])
      at(range.family, value, ports());
  }
  for (let count = 0; count < 10; count += 1) {
    const network = randomNetwork(random() < 0.5 ? 4 : 6);
    at(network.family as Family, rangeOf(network).first, [pick(PORTS)]);
  }
  return found;
};

// What the scope authorizes, read by the model: within the window, a destination no denied
// network holds; for TCP and UDP, one an allowed network holds on one of its ports, or any port;
// for ICMP echo, one any allowed network holds.
const authorizes = (scope: Scope, destination: Destination): boolean => {
  const now = Date.now();
  if (
    scope.window !== undefined &&
    (now < scope.window.from.getTime() || now >= scope.window.until.getTime())
  ) {
    return false;
  }
  const mapped = destination.address.startsWith('::ffff:');
  const family: Family = mapped ? 4 : destination.family;
  const value = addressValue(family, mapped ? destination.address.slice(7) : destination.address);
  if (scope.deny.some((network) => holds(rangeOf(network), family, value))) return false;
  return scope.allow.some(
    (entry) =>
      holds(rangeOf(entry.network), family, value) &&
      (destination.protocol === 'icmp' ||
        entry.ports === undefined ||
        entry.ports.includes(destination.port)),
  );
};

// A destination as the observer records it: mapped addresses as the IPv4 packets they are.
const keyOf = (destination: Destination): string => {
  const mapped = destination.address.startsWith('::ffff:');
  const family: Family = mapped ? 4 : destination.family;
  const value = addressValue(family, mapped ? destination.address.slice(7) : destination.address);
  return `${family} ${value} ${destination.protocol} ${destination.protocol === 'icmp' ? 0 : destination.port}`;
};

const tools = networkTools();
const helpers: ChildProcess[] = [];
afterAll(() => {
  for (const helper of helpers) helper.kill('SIGKILL');
});

// The namespace's helper, and a way to ask it one thing at a time.
const startProbe = async () => {
  const t = tools as NetworkTools;
  const [file, ...args] = inNewNamespaces(t, [
    'python3',
    '-I',
    '-u',
    join(import.meta.dir, 'firewall-probe.py'),
    t.nft,
    IP as string,
  ]);
  // In the helpers' environment: nft reads a window's times in the zone TZ names.
  const helper = spawn(file as string, args, { stdio: ['pipe', 'pipe', 'pipe'], env: HELPER_ENV });
  helpers.push(helper);
  let buffer = '';
  const waiting: ((line: string) => void)[] = [];
  helper.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      waiting.shift()?.(line);
    }
  });
  let errors = '';
  helper.stderr?.on('data', (chunk: Buffer) => {
    errors += chunk.toString();
  });
  const next = () =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`the probe did not answer: ${errors.slice(0, 500)}`)),
        20_000,
      );
      waiting.push((line) => {
        clearTimeout(timer);
        resolve(JSON.parse(line) as Record<string, unknown>);
      });
    });
  const ready = await next();
  if (ready.ready !== true) throw new Error(`the probe could not start: ${String(ready.error)}`);
  const ask = async (request: unknown) => {
    const answer = next();
    helper.stdin?.write(`${JSON.stringify(request)}\n`);
    return answer;
  };
  return { ask };
};

describe.if(networkTestsRun && process.platform === 'linux' && IP !== undefined)(
  'the firewall against a model of the scope',
  () => {
    test(`lets through exactly what the scope authorizes, for random scopes (seed ${SEED})`, async () => {
      const { ask } = await startProbe();
      const mismatches: unknown[] = [];
      let probed = 0;
      let accepted = 0;
      for (let index = 0; index < SCOPES; index += 1) {
        const scope = randomScope();
        // Installed in turns, each replacing the one before, as a refresh does.
        const table = SCOPE_TABLES[index % 2] as (typeof SCOPE_TABLES)[number];
        const previous =
          index === 0 ? null : (SCOPE_TABLES[(index + 1) % 2] as (typeof SCOPE_TABLES)[number]);
        const installed = await ask({ install: rulesetFor(scope, table, previous) });
        expect(installed.errors).toEqual([]);
        const destinations = destinationsOf(scope);
        const answer = await ask({
          probe: destinations.map((destination) => [
            destination.family,
            destination.address,
            destination.protocol,
            destination.port,
          ]),
        });
        const seen = new Set<string>();
        for (const [set, elements] of Object.entries(answer.seen as Record<string, unknown[][]>)) {
          const family = Number(set.slice(-1)) as Family;
          const protocol = set.startsWith('echo') ? 'icmp' : set.slice(0, 3);
          for (const [address, port] of elements) {
            seen.add(
              `${family} ${addressValue(family, String(address))} ${protocol} ${protocol === 'icmp' ? 0 : Number(port)}`,
            );
          }
        }
        for (const destination of destinations) {
          probed += 1;
          const expected = authorizes(scope, destination);
          if (expected) accepted += 1;
          if (seen.has(keyOf(destination)) !== expected) {
            mismatches.push({
              destination,
              expected: expected ? 'authorized' : 'refused',
              scope: {
                allow: scope.allow.map((entry) => ({
                  network: `${entry.network.address}/${entry.network.prefix}`,
                  ports: entry.ports,
                })),
                deny: scope.deny.map((network) => `${network.address}/${network.prefix}`),
                window: scope.window,
              },
            });
          }
        }
      }
      console.log(
        `seed ${SEED}: ${SCOPES} scopes, ${probed} destinations, ${accepted} authorized, ${mismatches.length} different`,
      );
      expect(mismatches.slice(0, 5)).toEqual([]);
      // The probe must have tried both: a run where every destination fell one way shows nothing.
      expect(accepted).toBeGreaterThan(probed / 20);
      expect(accepted).toBeLessThan(probed);
    }, 300_000);
  },
);
