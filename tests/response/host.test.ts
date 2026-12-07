import { describe, expect, test } from 'bun:test';
import { hostProtects, ipv4Gateways, ipv6Gateways, readHost } from '../../src/response/host.ts';
import { parseNetwork } from '../../src/sandbox/network/ruleset.ts';

describe('the route tables', () => {
  test('give the IPv4 gateways, without the routes that have none', () => {
    const table = [
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
      'eth0\t00000000\t0100A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0',
      'eth0\t0000A8C0\t00000000\t0001\t0\t0\t600\t00FFFFFF\t0\t0\t0',
      'tun0\t00000000\t89FEA8C0\t0003\t0\t0\t0\t00000080\t0\t0\t0',
    ].join('\n');
    expect(ipv4Gateways(table)).toEqual(['192.168.0.1', '192.168.254.137']);
  });

  test('give the IPv6 next hops, without the routes that have none', () => {
    const table = [
      '00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000400 00000001 00000000 00000003  eth0',
      'fe800000000000000000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000001  eth0',
    ].join('\n');
    expect(ipv6Gateways(table)).toEqual(['fe80:0000:0000:0000:0000:0000:0000:0001']);
  });

  test.if(process.platform === 'linux')(
    "read this host's addresses and gateways as parseAddress writes them",
    () => {
      const host = readHost();
      expect(host.addresses).toContain('127.0.0.1');
      for (const address of [...host.addresses, ...host.gateways]) {
        expect(parseNetwork(address)?.address).toBe(address);
      }
    },
  );
});

describe('the protection of the host', () => {
  const host = { addresses: ['10.0.0.5'], gateways: ['10.0.0.1'] };

  test.each(['10.0.0.5', '10.0.0.1', '169.254.169.254', 'fe80::1'])('covers %s', (address) => {
    expect(hostProtects(host, address)).toBe(true);
  });

  test('leaves any other address to the policy', () => {
    expect(hostProtects(host, '203.0.113.77')).toBe(false);
  });
});
