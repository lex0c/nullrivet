import {
  type AttestationClaims,
  type Result,
  readClaims,
  readSignedAttestation,
  type SignedAttestation,
} from '../response/evidence.ts';
import type { FindingSeverity } from '../tools/report-finding.ts';

// The attestation of an event, besides routing it: the shim's own statement, trusted as its
// source, key and severity are, and taken only from a producer authorized for its source. The
// event's data is material anyone may have written.

// What the daemon keeps of an attestation while its event waits: the claims, and the envelope as
// the producer wrote it, which the response broker verifies again against the keys of its own
// policy. The daemon checks the signature's form, not the signature. An event is counted by its
// line, which holds neither the payload nor the signature.
export interface Attestation extends SignedAttestation {
  claims: AttestationClaims;
}

// Reads the `attestation` field of an event of `source` and `severity`, or says why it is refused.
// Its claims must repeat the event's source and severity: the event routes and sets the floor, and
// a verifier that reads only the signed bytes must find the same values there.
export const parseAttestation = (
  value: unknown,
  event: { source: string; severity?: FindingSeverity },
): Result<Attestation> => {
  const read = readSignedAttestation(value);
  if (!read.ok) return read;
  const claims = readClaims(read.value.payload);
  if (!claims.ok) return claims;
  if (claims.value.source !== event.source) {
    return { ok: false, error: 'attestation source differs from the event source' };
  }
  if (event.severity === undefined) {
    return { ok: false, error: 'an attested event must have a severity' };
  }
  if (claims.value.severity !== event.severity) {
    return { ok: false, error: 'attestation severity differs from the event severity' };
  }
  return { ok: true, value: { ...read.value.signed, claims: claims.value } };
};

// The bytes an attestation holds while its event waits: the payload's text, the claims read from
// it, which take about as much, and the key and signature.
export const attestationBytes = (attestation: Attestation): number =>
  2 * attestation.payload.length +
  (attestation.keyId?.length ?? 0) +
  (attestation.signature?.length ?? 0);
