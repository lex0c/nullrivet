import { describe, expect, test } from 'bun:test';
import { attestationBytes, parseAttestation } from '../../src/daemon/attestation.ts';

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
        payload: value.payload,
        claims: { ...CLAIMS, severity: 'high', observedAt: Date.parse(CLAIMS.observedAt) },
      },
    });
  });

  test('keeps the envelope as the producer wrote it, for the broker to verify', () => {
    const signature = Buffer.alloc(64, 7).toString('base64url');
    const value = attestation(CLAIMS, { keyId: 'suricata-2026-12', signature });
    const result = parseAttestation(value, event);
    expect(result.ok && result.value).toMatchObject({
      payload: value.payload,
      keyId: 'suricata-2026-12',
      signature,
    });
    // The payload's text and the claims read from it, with the key and the signature.
    expect(result.ok && attestationBytes(result.value)).toBe(
      2 * value.payload.length + 'suricata-2026-12'.length + signature.length,
    );
  });

  test('refuses an envelope or claims of the wrong form, as the shared reader does', () => {
    expect(errorOf({ ...attestation(), extra: 1 })).toBe('unknown attestation field "extra"');
    expect(errorOf(attestation({ ...CLAIMS, role: 'outbound-destination' }))).toBe(
      'attestation role must be one of inbound-source, process',
    );
  });

  test.each([
    [{ ...CLAIMS, source: 'wazuh' }, 'attestation source differs from the event source'],
    [{ ...CLAIMS, severity: 'critical' }, 'attestation severity differs from the event severity'],
  ])('refuses claims that do not repeat their event %j', (claims, error) => {
    expect(errorOf(attestation(claims))).toBe(error);
  });

  test('refuses an attestation on an event without a severity', () => {
    expect(errorOf(attestation(), { source: 'suricata' })).toBe(
      'an attested event must have a severity',
    );
  });
});
