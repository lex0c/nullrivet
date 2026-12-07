import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { ATTESTATION_SIGNING_PREFIX, type SignedAttestation } from '../../src/response/evidence.ts';
import { readPublicKey, signerOf, type TrustedKey } from '../../src/response/signatures.ts';

const der = (key: KeyObject): string =>
  key.export({ format: 'der', type: 'spki' }).toString('base64');

const signed = (payload: string, keyId: string, privateKey: KeyObject): SignedAttestation => ({
  payload: Buffer.from(payload).toString('base64url'),
  keyId,
  signature: sign(
    null,
    Buffer.concat([Buffer.from(ATTESTATION_SIGNING_PREFIX), Buffer.from(payload)]),
    privateKey,
  ).toString('base64url'),
});

describe('readPublicKey', () => {
  test('reads an Ed25519 key as openssl writes it in DER and base64', () => {
    const { publicKey } = generateKeyPairSync('ed25519');
    const read = readPublicKey(der(publicKey));
    expect(read.ok && read.value.equals(publicKey)).toBe(true);
  });

  test('refuses another kind of key, and text that is not one key written one way', () => {
    const { publicKey: x25519 } = generateKeyPairSync('x25519');
    const { publicKey: rsa } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ed = der(generateKeyPairSync('ed25519').publicKey);
    expect(readPublicKey(der(x25519))).toEqual({
      ok: false,
      error: 'must be an Ed25519 key, not x25519',
    });
    expect(readPublicKey(der(rsa))).toEqual({
      ok: false,
      error: 'must be an Ed25519 key, not rsa',
    });
    for (const text of ['', 'not base64!', ed.replace(/=+$/, ''), `${ed}\n`, 'AAAA', 7]) {
      expect(readPublicKey(text)).toEqual({
        ok: false,
        error: 'must be a public key in base64, as DER SubjectPublicKeyInfo',
      });
    }
  });
});

describe('signerOf', () => {
  const producer = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519');
  const keys = new Map<string, TrustedKey>([
    ['suricata-2026-12', { issuer: 'suricata-vm01', key: producer.publicKey }],
  ]);
  const payload = '{"address":"203.0.113.77"}';

  test("names the trusted key whose signature covers the payload's bytes", () => {
    expect(signerOf(signed(payload, 'suricata-2026-12', producer.privateKey), keys)).toEqual({
      ok: true,
      value: { issuer: 'suricata-vm01', key: producer.publicKey },
    });
  });

  test('refuses an attestation without a signature, of a key not trusted, or changed after it was signed', () => {
    const valid = signed(payload, 'suricata-2026-12', producer.privateKey);
    expect(signerOf({ payload: valid.payload }, keys)).toEqual({ ok: false, refusal: 'unsigned' });
    expect(signerOf({ ...valid, keyId: 'another-key' }, keys)).toEqual({
      ok: false,
      refusal: 'key',
    });
    // Another key under the trusted key's id: what a client that holds no producer's key can make.
    expect(signerOf(signed(payload, 'suricata-2026-12', other.privateKey), keys)).toEqual({
      ok: false,
      refusal: 'signature',
    });
    const changed = Buffer.from(payload.replace('77', '78')).toString('base64url');
    expect(signerOf({ ...valid, payload: changed }, keys)).toEqual({
      ok: false,
      refusal: 'signature',
    });
    // A signature over the payload alone, without the prefix, made for another purpose.
    const bare = sign(null, Buffer.from(payload), producer.privateKey).toString('base64url');
    expect(signerOf({ ...valid, signature: bare }, keys)).toEqual({
      ok: false,
      refusal: 'signature',
    });
  });
});
