import { createPublicKey, type KeyObject, verify } from 'node:crypto';
import { type Result, type SignedAttestation, signedBytes } from './evidence.ts';

// The keys a verifier trusts, by key id, each of one issuer. A signature is checked over the bytes
// the producer wrote before any claim is read from them, and the claims must then name the
// issuer the key belongs to: a valid signature by one producer's key never vouches for claims
// another issuer's name is on.
export interface TrustedKey {
  issuer: string;
  key: KeyObject;
}

// An Ed25519 public key, from the base64 of its SubjectPublicKeyInfo in DER, as
// `openssl pkey -pubout -outform DER | base64 -w0` writes it.
export const readPublicKey = (text: unknown): Result<KeyObject> => {
  const bytes = typeof text === 'string' ? Buffer.from(text, 'base64') : null;
  // Buffer.from skips what it cannot read: only text that is exactly the encoding of its bytes is
  // taken, so that a key is written one way.
  if (bytes === null || bytes.length === 0 || bytes.toString('base64') !== text) {
    return { ok: false, error: 'must be a public key in base64, as DER SubjectPublicKeyInfo' };
  }
  let key: KeyObject;
  try {
    key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
  } catch {
    return { ok: false, error: 'must be a public key in base64, as DER SubjectPublicKeyInfo' };
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    return {
      ok: false,
      error: `must be an Ed25519 key, not ${key.asymmetricKeyType ?? 'another'}`,
    };
  }
  return { ok: true, value: key };
};

export type SignatureRefusal = 'unsigned' | 'key' | 'signature';

// The trusted key that signed `attestation`, or why there is none: the attestation carries no
// signature, names a key the verifier does not trust, or its signature is not that key's over its
// payload.
export const signerOf = (
  attestation: SignedAttestation,
  keys: ReadonlyMap<string, TrustedKey>,
): { ok: true; value: TrustedKey } | { ok: false; refusal: SignatureRefusal } => {
  if (attestation.keyId === undefined || attestation.signature === undefined) {
    return { ok: false, refusal: 'unsigned' };
  }
  const trusted = keys.get(attestation.keyId);
  if (trusted === undefined) return { ok: false, refusal: 'key' };
  const valid = verify(
    null,
    signedBytes(attestation),
    trusted.key,
    Buffer.from(attestation.signature, 'base64url'),
  );
  return valid ? { ok: true, value: trusted } : { ok: false, refusal: 'signature' };
};
