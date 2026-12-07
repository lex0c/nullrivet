import { parseAddress } from '../response/address.ts';
import { repeatedKey } from '../sandbox/engagement.ts';
import type { FindingSeverity } from '../tools/report-finding.ts';
import { utcTime } from './canary.ts';

// An attestation is what a shim states that its sensor observed, besides routing the event: a fact
// a containment may rest on, such as the address that opened a connection to a host. The event's
// data is material anyone may have written; the attestation is the shim's own statement, trusted
// as its source, key and severity are, and taken only from a producer authorized for its source.
// The model may name only an address an attestation holds; it never decides what an address did.
//
// The claims travel as the exact bytes the shim wrote, in base64url, so that a signature over them
// needs no canonical form of JSON, which a shim written in shell could not produce: whoever checks
// the signature checks those bytes, then reads them. A key id and an Ed25519 signature may come
// with the claims; this module checks their form, not the signature.

export const ATTESTATION_ROLES = ['inbound-source'] as const;
export type AttestationRole = (typeof ATTESTATION_ROLES)[number];

// What a signature covers: this text, then the payload's bytes. The text keeps a signature made
// with the same key for another purpose from being taken for an attestation, and names the
// version of the claims it was made for.
export const ATTESTATION_SIGNING_PREFIX = 'nullrivet.attestation.v1\n';

export interface AttestationClaims {
  issuer: string;
  // The sensor's run, which changes when the sensor restarts: a sensor's flow ids repeat across its
  // runs, so the run and the flow together name one observation.
  sensor: string;
  // The host the observation was about, which a containment may act on.
  asset: string;
  source: string;
  severity: FindingSeverity;
  // What the address did, as the shim verified it: inbound-source, the remote end that opened a
  // connection the asset accepted, seen in both directions.
  role: AttestationRole;
  // As parseNetwork writes it.
  address: string;
  // The sensor's rule that raised the event, such as a signature's id and revision.
  rule: string;
  flow: string;
  // In milliseconds since the epoch.
  observedAt: number;
}

// What the daemon keeps of an attestation while its event waits: the claims, and the key the
// producer signed them with, which a response's record names. The payload and the signature are
// checked for their form and not kept: the daemon does not verify the signature, and an event is
// counted by its line, which holds neither.
export interface Attestation {
  keyId?: string;
  claims: AttestationClaims;
}

const FIELDS = ['v', 'payload', 'keyId', 'signature'];
const CLAIMS = [
  'issuer',
  'sensor',
  'asset',
  'source',
  'severity',
  'role',
  'address',
  'rule',
  'flow',
  'observedAt',
];
const MAX_PAYLOAD_BYTES = 4096;
const SIGNATURE_BYTES = 64;
// Names an operator gives: an issuer, a host.
export const ATTESTED_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/;
// Identifiers a sensor or a key store gives.
const TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const refused = (error: string): { ok: false; error: string } => ({ ok: false, error });

// The bytes of base64url text without padding, or null for any other text: Buffer.from skips what
// it cannot read, and two texts that decode alike would be two forms of one signed payload.
const decoded = (text: unknown): Buffer | null => {
  if (typeof text !== 'string' || !BASE64URL.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
};

const claimsOf = (
  payload: Buffer,
  event: { source: string; severity?: FindingSeverity },
): Result<AttestationClaims> => {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
  } catch {
    return refused('attestation payload is not UTF-8');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refused('attestation payload is not JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return refused('attestation payload is not an object');
  }
  // JSON.parse keeps the last of a repeated key; a verifier that kept the first would read
  // other claims from the same signed bytes.
  const repeated = repeatedKey(text);
  if (repeated !== null) return refused(`attestation claim "${repeated}" appears twice`);
  const claims = value as Record<string, unknown>;
  const unknown = Object.keys(claims).find((key) => !CLAIMS.includes(key));
  if (unknown !== undefined) return refused(`unknown attestation claim "${unknown}"`);
  const missing = CLAIMS.find((key) => !(key in claims));
  if (missing !== undefined) return refused(`attestation claim "${missing}" is required`);
  const { issuer, sensor, asset, source, severity, role, address, rule, flow } = claims;
  if (typeof issuer !== 'string' || !ATTESTED_NAME.test(issuer)) {
    return refused(
      'attestation issuer must be 1 to 128 lower-case letters, digits, dots, underscores or hyphens',
    );
  }
  if (typeof asset !== 'string' || !ATTESTED_NAME.test(asset)) {
    return refused(
      'attestation asset must be 1 to 128 lower-case letters, digits, dots, underscores or hyphens',
    );
  }
  for (const [key, field] of [
    ['sensor', sensor],
    ['rule', rule],
    ['flow', flow],
  ] as const) {
    if (typeof field !== 'string' || !TOKEN.test(field)) {
      return refused(
        `attestation ${key} must be 1 to 128 letters, digits, dots, underscores, colons or hyphens`,
      );
    }
  }
  if (source !== event.source) return refused('attestation source differs from the event source');
  if (event.severity === undefined) return refused('an attested event must have a severity');
  if (severity !== event.severity) {
    return refused('attestation severity differs from the event severity');
  }
  if (!(ATTESTATION_ROLES as readonly unknown[]).includes(role)) {
    return refused(`attestation role must be one of ${ATTESTATION_ROLES.join(', ')}`);
  }
  const network = parseAddress(address);
  if (!network.ok) return refused(`attestation address ${network.error}`);
  const observedAt = utcTime(claims.observedAt);
  if (observedAt === null) {
    return refused('attestation observedAt must be a UTC time such as 2026-01-31T12:00:00Z');
  }
  return {
    ok: true,
    value: {
      issuer,
      sensor: sensor as string,
      asset,
      source: event.source,
      severity: event.severity,
      role: role as AttestationRole,
      address: network.value,
      rule: rule as string,
      flow: flow as string,
      observedAt,
    },
  };
};

// Reads the `attestation` field of an event of `source` and `severity`, or says why it is refused.
// Its claims must repeat the event's source and severity: the event routes and sets the floor, and
// a verifier that reads only the signed bytes must find the same values there.
export const parseAttestation = (
  value: unknown,
  event: { source: string; severity?: FindingSeverity },
): Result<Attestation> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return refused('attestation must be an object');
  }
  const fields = value as Record<string, unknown>;
  const unknown = Object.keys(fields).find((key) => !FIELDS.includes(key));
  if (unknown !== undefined) return refused(`unknown attestation field "${unknown}"`);
  if (fields.v !== 1) return refused('attestation v must be 1');
  const payload = decoded(fields.payload);
  if (payload === null) return refused('attestation payload must be base64url without padding');
  if (payload.length > MAX_PAYLOAD_BYTES) {
    return refused(`attestation payload must be at most ${MAX_PAYLOAD_BYTES} bytes`);
  }
  if ((fields.keyId === undefined) !== (fields.signature === undefined)) {
    return refused('attestation keyId and signature must be given together');
  }
  if (
    fields.keyId !== undefined &&
    (typeof fields.keyId !== 'string' || !TOKEN.test(fields.keyId))
  ) {
    return refused(
      'attestation keyId must be 1 to 128 letters, digits, dots, underscores, colons or hyphens',
    );
  }
  if (fields.signature !== undefined && decoded(fields.signature)?.length !== SIGNATURE_BYTES) {
    return refused(
      `attestation signature must be ${SIGNATURE_BYTES} bytes in base64url without padding`,
    );
  }
  const claims = claimsOf(payload, event);
  if (!claims.ok) return claims;
  return {
    ok: true,
    value: {
      ...(fields.keyId === undefined ? {} : { keyId: fields.keyId as string }),
      claims: claims.value,
    },
  };
};

// The bytes a signature of `attestation` covers.
export const signedBytes = (attestation: { payload: string }): Buffer =>
  Buffer.concat([
    Buffer.from(ATTESTATION_SIGNING_PREFIX, 'utf8'),
    Buffer.from(attestation.payload, 'base64url'),
  ]);

// What names one observation, one alert, which a containment may rest on once: the same issuer,
// sensor run, host, flow and time, whatever proposal or event carries it again. The time is part
// of it because a flow is not bounded in time: a flow alone, forgotten once its first alert is
// older than every rule takes, would let a later alert of it rest a second containment on what
// was taken as used. A later alert of a flow is another observation, of activity that goes on.
export const attestationIdentity = (claims: AttestationClaims): string =>
  JSON.stringify([claims.issuer, claims.sensor, claims.asset, claims.flow, claims.observedAt]);
