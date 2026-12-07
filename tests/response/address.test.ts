import { describe, expect, test } from 'bun:test';
import { parseAddress } from '../../src/response/address.ts';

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
