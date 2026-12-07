import { type Network, parseNetwork } from '../sandbox/network/ruleset.ts';

// IPv4 addresses written as IPv6 ones, which no packet carries as its source in that form: an IPv6
// rule for one would never match the client's traffic. 64:ff9b::/96 is not among them: a host
// behind a stateless translator sees its IPv4 clients at those addresses, and a rule must name
// them so.
const EMBEDDED_V4: [range: string, kind: string][] = [
  ['::ffff:0:0/96', 'IPv4-mapped'],
  ['::ffff:0:0:0/96', 'IPv4-translated'],
  ['::/96', 'IPv4-compatible'],
];

// Addresses that name no single remote host, from which no connection to this host comes: a
// block of one would break traffic of this host's own, or match nothing.
const NOT_A_HOST: [range: string, kind: string][] = [
  ['0.0.0.0/8', 'an unspecified address'],
  ['127.0.0.0/8', 'a loopback address'],
  ['224.0.0.0/4', 'a multicast address'],
  ['255.255.255.255/32', 'the broadcast address'],
  ['::/128', 'an unspecified address'],
  ['::1/128', 'a loopback address'],
  ['ff00::/8', 'a multicast address'],
];

const within = (address: string, range: string): boolean => {
  const [base, prefix] = range.split('/');
  return parseNetwork(`${address}/${prefix}`)?.address === parseNetwork(base as string)?.address;
};

// A range of addresses as an operator writes it, `address/prefix` or one address, or null. The
// address must be the range's first, so that the range taken is the one written: 10.0.0.5/8 is
// refused rather than read as 10.0.0.0/8.
export const parseRange = (text: unknown): Network | null => {
  if (typeof text !== 'string') return null;
  const network = parseNetwork(text);
  const written = parseNetwork(text.split('/')[0] as string);
  return network !== null && written?.address === network.address ? network : null;
};

// The addresses of private networks: those of RFC 1918, the carrier-grade NAT range and IPv6 unique
// local addresses.
export const PRIVATE_RANGES: readonly Network[] = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  'fc00::/7',
].map((range) => parseRange(range) as Network);

// Whether `address`, as parseAddress writes it, lies in `range`.
export const inRange = (address: string, range: Network): boolean =>
  within(address, `${range.address}/${range.prefix}`);

// One IPv4 or IPv6 address of a remote host, as parseNetwork writes it, or why it is refused.
// Every address a response compares, attested or proposed, is read here, so that two forms of one
// address are one text: leading zeros, a zone, a prefix and an IPv4 address written as IPv6 are
// refused.
export const parseAddress = (
  value: unknown,
): { ok: true; value: string } | { ok: false; error: string } => {
  const network = typeof value === 'string' && !value.includes('/') ? parseNetwork(value) : null;
  if (network === null) return { ok: false, error: 'must be one IPv4 or IPv6 address' };
  const notAHost = NOT_A_HOST.find(([range]) => within(network.address, range));
  if (notAHost !== undefined) {
    return { ok: false, error: `must be the address of a host, not ${notAHost[1]}` };
  }
  if (network.family === 6) {
    const embedded = EMBEDDED_V4.find(([range]) => within(network.address, range));
    if (embedded !== undefined) {
      return { ok: false, error: `must be written as IPv4, not as an ${embedded[1]} IPv6 address` };
    }
  }
  return { ok: true, value: network.address };
};
