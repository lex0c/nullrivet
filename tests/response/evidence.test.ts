import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import {
  attestationIdentity,
  readClaims,
  readSignedAttestation,
  signedBytes,
} from '../../src/response/evidence.ts';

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

const read = (value: unknown) => {
  const signed = readSignedAttestation(value);
  if (!signed.ok) return signed;
  const claims = readClaims(signed.value.payload);
  return claims.ok
    ? { ok: true as const, value: { signed: signed.value.signed, claims: claims.value } }
    : claims;
};

const errorOf = (value: unknown) => {
  const result = read(value);
  return result.ok ? null : result.error;
};

describe('readSignedAttestation and readClaims', () => {
  test('read the claims, and keep the envelope as it was written', () => {
    const signature = Buffer.alloc(64, 7).toString('base64url');
    const value = attestation(CLAIMS, { keyId: 'suricata-2026-12', signature });
    expect(read(value)).toEqual({
      ok: true,
      value: {
        signed: { payload: value.payload, keyId: 'suricata-2026-12', signature },
        claims: { ...CLAIMS, severity: 'high', observedAt: Date.parse(CLAIMS.observedAt) },
      },
    });
  });

  test('write an address as parseNetwork does', () => {
    const result = read(attestation({ ...CLAIMS, address: '2001:DB8::1' }));
    expect(
      result.ok && result.value.claims.role === 'inbound-source' && result.value.claims.address,
    ).toBe('2001:db8:0:0:0:0:0:1');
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
    [{ ...CLAIMS, extra: 1 }, 'unknown attestation claim "extra" of the role inbound-source'],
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
    [
      { ...CLAIMS, source: 'Suricata' },
      'attestation source must be 1 to 64 lower-case letters, digits, dots, underscores or hyphens',
    ],
    [
      { ...CLAIMS, severity: 'urgent' },
      'attestation severity must be one of info, low, medium, high, critical',
    ],
    [
      { ...CLAIMS, role: 'outbound-destination' },
      'attestation role must be one of inbound-source, process',
    ],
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
    const identity = (claims: Record<string, unknown>) => {
      const result = read(attestation(claims));
      if (!result.ok) throw new Error(result.error);
      return attestationIdentity(result.value.claims);
    };
    const first = identity(CLAIMS);
    // Two rules that matched one packet name one observation.
    expect(identity({ ...CLAIMS, rule: '2010935:2' })).toBe(first);
    expect(identity({ ...CLAIMS, sensor: 'boot-6f1c:pid-990:1733590000' })).not.toBe(first);
    expect(identity({ ...CLAIMS, flow: '99' })).not.toBe(first);
    expect(identity({ ...CLAIMS, observedAt: '2026-12-07T13:00:05Z' })).not.toBe(first);
  });
});

const PROCESS = {
  issuer: 'falco-vm-prod-01',
  sensor: 'falco:boot-d915e035:start-1765198300',
  asset: 'vm-prod-01',
  source: 'falco',
  severity: 'critical' as const,
  role: 'process' as const,
  rule: 'Outbound connection to a mining pool',
  observedAt: '2026-12-07T13:00:00.123456789Z',
  bootId: 'd915e035-1f2a-4c3b-9d4e-5f6a7b8c9d0e',
  pid: 1842,
  starttime: '12938742',
  startedAt: '1796734777123456789',
  uid: 1001,
  exe: '/tmp/.x/kworker',
  exeIno: '8391827',
  exeCtime: '1796734770000000001',
  unit: 'batch-worker.service',
  invocationId: 'd130ee06d6054a7ab209d417989ae883',
  cgroupId: '98217',
};

describe('the claims of a process', () => {
  test('are read with their 64-bit numbers as the exact text the shim wrote', () => {
    expect(read(attestation(PROCESS))).toEqual({
      ok: true,
      value: {
        signed: { payload: attestation(PROCESS).payload },
        claims: { ...PROCESS, observedAt: Date.parse(PROCESS.observedAt) },
      },
    });
    // Past 2^53, where a JSON number would be read rounded.
    const large = { ...PROCESS, cgroupId: '18446744073709551615', exeIno: '9007199254740993' };
    const result = read(attestation(large));
    expect(result.ok && result.value.claims).toMatchObject({
      cgroupId: '18446744073709551615',
      exeIno: '9007199254740993',
    });
  });

  test('take a template instance and a scope, with the escapes systemd writes', () => {
    for (const unit of [
      'getty@tty1.service',
      'session-3.scope',
      'run-u12.service',
      'a\\x2db.service',
    ]) {
      expect(errorOf(attestation({ ...PROCESS, unit }))).toBeNull();
    }
  });

  test.each([
    [
      { ...PROCESS, starttime: 12938742 },
      'attestation starttime must be decimal text of an unsigned 64-bit number',
    ],
    [
      { ...PROCESS, startedAt: 1796734777123456800 },
      'attestation startedAt must be decimal text of an unsigned 64-bit number',
    ],
    [
      { ...PROCESS, exeIno: '18446744073709551616' },
      'attestation exeIno must be decimal text of an unsigned 64-bit number',
    ],
    [
      { ...PROCESS, exeCtime: '-1' },
      'attestation exeCtime must be decimal text of an unsigned 64-bit number',
    ],
    [
      { ...PROCESS, cgroupId: '0x17fa9' },
      'attestation cgroupId must be decimal text of an unsigned 64-bit number',
    ],
    [
      { ...PROCESS, cgroupId: '098217' },
      'attestation cgroupId must be decimal text of an unsigned 64-bit number',
    ],
    [
      { ...PROCESS, starttime: '1.5' },
      'attestation starttime must be decimal text of an unsigned 64-bit number',
    ],
    [
      { ...PROCESS, observedAt: 1796734800123 },
      'attestation observedAt must be a UTC time such as 2026-01-31T12:00:00Z',
    ],
    [
      { ...PROCESS, observedAt: '2026-12-07T13:00:00.1234567891Z' },
      'attestation observedAt must be a UTC time such as 2026-01-31T12:00:00Z',
    ],
    [{ ...PROCESS, pid: 0 }, 'attestation pid must be an integer from 1 to 4194304'],
    [{ ...PROCESS, pid: '1842' }, 'attestation pid must be an integer from 1 to 4194304'],
    [{ ...PROCESS, uid: -1 }, 'attestation uid must be an integer from 0 to 4294967294'],
    [{ ...PROCESS, uid: 4294967295 }, 'attestation uid must be an integer from 0 to 4294967294'],
    [
      { ...PROCESS, bootId: 'd915e035' },
      'attestation bootId must be a boot id as /proc/sys/kernel/random/boot_id gives it',
    ],
    [
      { ...PROCESS, exe: 'kworker' },
      'attestation exe must be an absolute path of at most 1024 characters, with no control character',
    ],
    [
      { ...PROCESS, exe: '/tmp/x\nrecommended' },
      'attestation exe must be an absolute path of at most 1024 characters, with no control character',
    ],
    [
      { ...PROCESS, unit: 'batch-worker' },
      'attestation unit must be the name of a systemd service or scope',
    ],
    [
      { ...PROCESS, unit: 'user.slice' },
      'attestation unit must be the name of a systemd service or scope',
    ],
    [
      { ...PROCESS, unit: 'a b.service' },
      'attestation unit must be the name of a systemd service or scope',
    ],
    [
      { ...PROCESS, invocationId: 'D130EE06D6054A7AB209D417989AE883' },
      'attestation invocationId must be 32 lower-case hexadecimal digits',
    ],
    [
      { ...PROCESS, rule: ' leading space' },
      'attestation rule must be 1 to 128 printable ASCII characters, with no space at either end',
    ],
    // The claims of the other role are not taken with this one, nor this one's without it.
    [
      { ...PROCESS, address: '203.0.113.77' },
      'unknown attestation claim "address" of the role process',
    ],
    [{ ...CLAIMS, pid: 1842 }, 'unknown attestation claim "pid" of the role inbound-source'],
    [(({ cgroupId: _, ...rest }) => rest)(PROCESS), 'attestation claim "cgroupId" is required'],
    [
      (({ invocationId: _, ...rest }) => rest)(PROCESS),
      'attestation claim "invocationId" is required',
    ],
  ])('refuses the claims %j', (claims, error) => {
    expect(errorOf(attestation(claims))).toBe(error);
  });

  test('name an observation by its process and rule, apart from its unit', () => {
    const identity = (claims: Record<string, unknown>) => {
      const result = read(attestation(claims));
      if (!result.ok) throw new Error(result.error);
      return attestationIdentity(result.value.claims);
    };
    const first = identity(PROCESS);
    // The same process, rule and time, as one alert sent twice.
    expect(identity({ ...PROCESS, exe: '/usr/bin/other' })).toBe(first);
    // Another process with the same pid: another start, or another boot.
    expect(identity({ ...PROCESS, starttime: '12938743' })).not.toBe(first);
    expect(identity({ ...PROCESS, bootId: 'e915e035-1f2a-4c3b-9d4e-5f6a7b8c9d0e' })).not.toBe(
      first,
    );
    expect(identity({ ...PROCESS, pid: 1843 })).not.toBe(first);
    expect(identity({ ...PROCESS, rule: 'Another rule' })).not.toBe(first);
    expect(identity({ ...PROCESS, observedAt: '2026-12-07T13:00:05Z' })).not.toBe(first);
    // Never the observation of a flow, whatever its fields.
    expect(identity(CLAIMS)).not.toBe(first);
  });
});
