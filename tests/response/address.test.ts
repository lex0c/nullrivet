import { describe, expect, test } from 'bun:test';
import { inRange, parseAddress, parseRange } from '../../src/response/address.ts';

const errorOf = (value: string): string => {
  const parsed = parseAddress(value);
  return parsed.ok ? 'accepted' : parsed.error;
};

describe('parseAddress', () => {
  test('writes an address of a remote host in the one form a response compares', () => {
    const cases: [string, string][] = [
      ['203.0.113.77', '203.0.113.77'],
      ['10.0.0.7', '10.0.0.7'],
      ['2001:DB8::1', '2001:db8:0:0:0:0:0:1'],
      ['fe80::1', 'fe80:0:0:0:0:0:0:1'],
      // The addresses at which a stateless translator shows a host its IPv4 clients.
      ['64:ff9b::203.0.113.77', '64:ff9b:0:0:0:0:cb00:714d'],
    ];
    for (const [value, written] of cases) {
      expect([value, parseAddress(value)]).toEqual([value, { ok: true, value: written }]);
    }
  });

  test('refuses an address that names no single remote host', () => {
    const cases: [string, string][] = [
      ['0.0.0.0', 'an unspecified address'],
      ['0.1.2.3', 'an unspecified address'],
      ['127.0.0.1', 'a loopback address'],
      ['127.255.255.254', 'a loopback address'],
      ['224.0.0.1', 'a multicast address'],
      ['239.255.255.250', 'a multicast address'],
      ['255.255.255.255', 'the broadcast address'],
      ['::', 'an unspecified address'],
      ['::1', 'a loopback address'],
      ['ff02::1', 'a multicast address'],
    ];
    for (const [value, kind] of cases) {
      expect([value, errorOf(value)]).toEqual([
        value,
        `must be the address of a host, not ${kind}`,
      ]);
    }
  });

  test('refuses an IPv4 address written as IPv6, which no rule of IPv6 would match', () => {
    const cases: [string, string][] = [
      ['::ffff:203.0.113.77', 'IPv4-mapped'],
      ['::ffff:0:203.0.113.77', 'IPv4-translated'],
      ['::203.0.113.77', 'IPv4-compatible'],
    ];
    for (const [value, kind] of cases) {
      expect([value, errorOf(value)]).toEqual([
        value,
        `must be written as IPv4, not as an ${kind} IPv6 address`,
      ]);
    }
  });

  test('refuses a prefix, a zone, leading zeros and a name', () => {
    for (const value of ['203.0.113.0/24', 'fe80::1%eth0', '203.0.113.077', 'attacker.example']) {
      expect([value, errorOf(value)]).toEqual([value, 'must be one IPv4 or IPv6 address']);
    }
  });
});

describe('parseRange and inRange', () => {
  test('read a range whose address is its first, and tell the addresses in it', () => {
    const range = parseRange('10.0.0.0/8');
    expect(range).toEqual({ family: 4, address: '10.0.0.0', prefix: 8 });
    if (range === null) return;
    expect(inRange('10.200.1.2', range)).toBe(true);
    expect(inRange('11.0.0.1', range)).toBe(false);
    const v6 = parseRange('2001:db8::/32');
    expect(v6 !== null && inRange('2001:db8:0:0:0:0:0:1', v6)).toBe(true);
    expect(v6 !== null && inRange('10.0.0.1', v6)).toBe(false);
    // One address is a range of one.
    const one = parseRange('198.51.100.10');
    expect(one !== null && inRange('198.51.100.10', one)).toBe(true);
    expect(one !== null && inRange('198.51.100.11', one)).toBe(false);
  });

  test('refuses a range written with host bits, or that is not one', () => {
    for (const text of ['10.0.0.5/8', '10.0.0.0/33', 'fe80::1%eth0/64', 'example.org', '', 8]) {
      expect(parseRange(text)).toBeNull();
    }
  });
});
