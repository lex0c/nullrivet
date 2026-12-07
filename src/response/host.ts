import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { type Network, parseNetwork } from '../sandbox/network/ruleset.ts';
import { inRange } from './address.ts';

// What a response never falls on, whatever the policy says: the host's own addresses, the
// gateways its routes go through, and the link-local ranges, where the cloud's metadata service
// and the neighbours of the host's links are. Read again for each decision, since an address or a
// route may change while the broker runs.

export interface HostView {
  addresses: readonly string[];
  gateways: readonly string[];
}

const LINK_LOCAL = [parseNetwork('169.254.0.0/16'), parseNetwork('fe80::/10')] as Network[];

// An address as parseAddress writes it, without the zone a link-local address is listed with.
const written = (address: string): string | null =>
  parseNetwork(address.split('%')[0] as string)?.address ?? null;

// The gateways of /proc/net/route, whose third column is the gateway's IPv4 address in hex, its
// bytes in the host's order (little-endian on the hosts the broker runs on).
export const ipv4Gateways = (table: string): string[] =>
  table
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[2])
    .filter((hex): hex is string => hex !== undefined && /^[0-9A-Fa-f]{8}$/.test(hex))
    .filter((hex) => !/^0+$/.test(hex))
    .map((hex) => {
      const bytes = (hex.match(/../g) as string[]).map((byte) => Number.parseInt(byte, 16));
      return bytes.reverse().join('.');
    });

// The next hops of /proc/net/ipv6_route, its fifth column, 32 hex digits.
export const ipv6Gateways = (table: string): string[] =>
  table
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[4])
    .filter((hex): hex is string => hex !== undefined && /^[0-9a-f]{32}$/.test(hex))
    .filter((hex) => !/^0+$/.test(hex))
    .map((hex) => (hex.match(/.{4}/g) as string[]).join(':'));

const optional = (path: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    // A host without IPv6 has no table of its routes; any other failure is not taken as no route.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
};

// The host as the kernel sees it now. It throws when the routes cannot be read: a gateway the
// broker cannot name is one it cannot protect.
export const readHost = (): HostView => ({
  addresses: Object.values(networkInterfaces())
    .flat()
    .map((entry) => (entry === undefined ? null : written(entry.address)))
    .filter((address): address is string => address !== null),
  gateways: [
    ...ipv4Gateways(readFileSync('/proc/net/route', 'utf8')),
    ...ipv6Gateways(optional('/proc/net/ipv6_route')),
  ]
    .map(written)
    .filter((address): address is string => address !== null),
});

// Whether `address`, as parseAddress writes it, is one the broker always protects on `host`.
export const hostProtects = (host: HostView, address: string): boolean =>
  host.addresses.includes(address) ||
  host.gateways.includes(address) ||
  LINK_LOCAL.some((range) => inRange(address, range));
