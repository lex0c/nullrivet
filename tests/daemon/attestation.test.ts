import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import {
  attestationIdentity,
  parseAttestation,
  signedBytes,
} from '../../src/daemon/attestation.ts';

const event = { source: 'suricata', severity: 'high' as const };

const CLAIMS = {
  issuer: 'suricata-vm-prod-01',
  sensor: 'boot-6f1c:pid-812:1733580000',
  asset: 'vm-prod-01',
  source: 'suricata',
  severity: 'high',
  role: 'inbound-source' as const,
  address: '203.0.113.77',
  rule: '2024897:3',
  flow: '1234567890123456',
  observedAt: '2026-12-07T13:00:00.123456Z',
};

const encode = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');

const attestation = (
  claims: Record<string, unknown> = CLAIMS,
  extra: Record<string, unknown> = {},
) => ({
  v: 1,
  payload: encode(JSON.stringify(claims)),
  ...extra,
});

const errorOf = (value: unknown, of: { source: string; severity?: 'high' | 'low' } = event) => {
  const result = parseAttestation(value, of);
  return result.ok ? null : result.error;
};

describe('parseAttestation', () => {
  test('reads the claims of an attestation that repeats its event', () => {
    const value = attestation();
    expect(parseAttestation(value, event)).toEqual({
      ok: true,
      value: {
        claims: { ...CLAIMS, severity: 'high', observedAt: Date.parse(CLAIMS.observedAt) },
      },
    });
  });

  test('writes an address as parseNetwork does', () => {
    const result = parseAttestation(attestation({ ...CLAIMS, address: '2001:DB8::1' }), event);
    expect(result.ok && result.value.claims.address).toBe('2001:db8:0:0:0:0:0:1');
  });

  test('keeps the key id of a signature of the right form, and not the signature', () => {
    const signature = Buffer.alloc(64, 7).toString('base64url');
    const result = parseAttestation(
      attestation(CLAIMS, { keyId: 'suricata-2026-12', signature }),
      event,
    );
    expect(result.ok && result.value).toEqual({
      keyId: 'suricata-2026-12',
      claims: { ...CLAIMS, severity: 'high', observedAt: Date.parse(CLAIMS.observedAt) },
    });
  });

  test.each([
    ['not an object', 'attestation must be an object'],
    [[attestation()], 'attestation must be an object'],
    [{ ...attestation(), extra: 1 }, 'unknown attestation field "extra"'],
    [{ ...attestation(), v: 2 }, 'attestation v must be 1'],
    [
      { v: 1, payload: `${encode(JSON.stringify(CLAIMS))}=` },
      'attestation payload must be base64url without padding',
    ],
    [{ v: 1, payload: 'a+b/' }, 'attestation payload must be base64url without padding'],
    [{ v: 1, payload: 'AB' }, 'attestation payload must be base64url without padding'],
    [{ v: 1, payload: encode('x'.repeat(4097)) }, 'attestation payload must be at most 4096 bytes'],
    [
      { v: 1, payload: Buffer.from([0xff, 0xfe]).toString('base64url') },
      'attestation payload is not UTF-8',
    ],
    [{ v: 1, payload: encode('{') }, 'attestation payload is not JSON'],
    [{ v: 1, payload: encode('[]') }, 'attestation payload is not an object'],
    [attestation(CLAIMS, { keyId: 'k' }), 'attestation keyId and signature must be given together'],
    [
      attestation(CLAIMS, { keyId: 'k', signature: Buffer.alloc(63).toString('base64url') }),
      'attestation signature must be 64 bytes in base64url without padding',
    ],
    [
      attestation(CLAIMS, { keyId: 'a key', signature: Buffer.alloc(64).toString('base64url') }),
      'attestation keyId must be 1 to 128 letters, digits, dots, underscores, colons or hyphens',
    ],
  ])('refuses the envelope %j', (value, error) => {
    expect(errorOf(value)).toBe(error);
  });

  test.each([
    [{ ...CLAIMS, extra: 1 }, 'unknown attestation claim "extra"'],
    [(({ flow: _, ...rest }) => rest)(CLAIMS), 'attestation claim "flow" is required'],
    [
      { ...CLAIMS, issuer: 'Suricata' },
      'attestation issuer must be 1 to 128 lower-case letters, digits, dots, underscores or hyphens',
    ],
    [
      { ...CLAIMS, asset: '' },
      'attestation asset must be 1 to 128 lower-case letters, digits, dots, underscores or hyphens',
    ],
    [
      { ...CLAIMS, sensor: 'a b' },
      'attestation sensor must be 1 to 128 letters, digits, dots, underscores, colons or hyphens',
    ],
    [
      { ...CLAIMS, flow: 7 },
      'attestation flow must be 1 to 128 letters, digits, dots, underscores, colons or hyphens',
    ],
    [{ ...CLAIMS, source: 'wazuh' }, 'attestation source differs from the event source'],
    [{ ...CLAIMS, severity: 'critical' }, 'attestation severity differs from the event severity'],
    [{ ...CLAIMS, role: 'outbound-destination' }, 'attestation role must be one of inbound-source'],
    [
      { ...CLAIMS, address: '203.0.113.0/24' },
      'attestation address must be one IPv4 or IPv6 address',
    ],
    [
      { ...CLAIMS, address: '203.0.113.077' },
      'attestation address must be one IPv4 or IPv6 address',
    ],
    [
      { ...CLAIMS, address: 'attacker.example' },
      'attestation address must be one IPv4 or IPv6 address',
    ],
    [
      { ...CLAIMS, address: 'fe80::1%eth0' },
      'attestation address must be one IPv4 or IPv6 address',
    ],
    [
      { ...CLAIMS, address: '::ffff:203.0.113.77' },
      'attestation address must be written as IPv4, not as an IPv4-mapped IPv6 address',
    ],
    [
      { ...CLAIMS, observedAt: '2026-02-30T00:00:00Z' },
      'attestation observedAt must be a UTC time such as 2026-01-31T12:00:00Z',
    ],
    [
      { ...CLAIMS, observedAt: '2026-12-07T13:00:00+00:00' },
      'attestation observedAt must be a UTC time such as 2026-01-31T12:00:00Z',
    ],
  ])('refuses the claims %j', (claims, error) => {
    expect(errorOf(attestation(claims))).toBe(error);
  });

  test('refuses a payload that repeats a claim, whichever value a reader would keep', () => {
    const text = JSON.stringify(CLAIMS).replace('{', '{"address":"198.51.100.10",');
    expect(errorOf({ v: 1, payload: encode(text) })).toBe(
      'attestation claim "address" appears twice',
    );
  });

  test('refuses an attestation on an event without a severity', () => {
    expect(errorOf(attestation(), { source: 'suricata' })).toBe(
      'an attested event must have a severity',
    );
  });
});

describe('signedBytes', () => {
  test('is what an Ed25519 signature of the shim covers, and no other payload', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const value = attestation();
    const signature = sign(
      null,
      Buffer.concat([
        Buffer.from('nullrivet.attestation.v1\n'),
        Buffer.from(JSON.stringify(CLAIMS)),
      ]),
      privateKey,
    );
    expect(verify(null, signedBytes(value), publicKey, signature)).toBe(true);
    const changed = attestation({ ...CLAIMS, address: '198.51.100.10' });
    expect(verify(null, signedBytes(changed), publicKey, signature)).toBe(false);
  });
});

describe('attestationIdentity', () => {
  test('names an observation by issuer, sensor run, host, flow and time alone', () => {
    const read = (claims: Record<string, unknown>) => {
      const result = parseAttestation(attestation(claims), event);
      if (!result.ok) throw new Error(result.error);
      return attestationIdentity(result.value.claims);
    };
    const first = read(CLAIMS);
    // Two rules that matched one packet name one observation.
    expect(read({ ...CLAIMS, rule: '2010935:2' })).toBe(first);
    expect(read({ ...CLAIMS, sensor: 'boot-6f1c:pid-990:1733590000' })).not.toBe(first);
    expect(read({ ...CLAIMS, flow: '99' })).not.toBe(first);
    expect(read({ ...CLAIMS, observedAt: '2026-12-07T13:00:05Z' })).not.toBe(first);
  });
});
