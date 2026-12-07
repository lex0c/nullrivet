import { repeatedKey } from '../json-keys.ts';
import { FINDING_SEVERITIES, type FindingSeverity } from '../tools/report-finding.ts';
import { utcTime } from '../utc-time.ts';
import { parseAddress } from './address.ts';

// An attestation is what a shim states that its sensor observed: a fact a containment may rest on,
// such as the address that opened a connection to a host. The model may name only an address an
// attestation holds; it never decides what an address did.
//
// The claims travel as the exact bytes the shim wrote, in base64url, so that a signature over them
// needs no canonical form of JSON, which a shim written in shell could not produce: whoever checks
// the signature checks those bytes, then reads them. A key id and an Ed25519 signature may come
// with the claims. This module reads their form; the daemon and the response broker read it alike,
// and the broker checks the signature against the keys its own policy trusts.

export const ATTESTATION_ROLES = ['inbound-source'] as const;
export type AttestationRole = (typeof ATTESTATION_ROLES)[number];

// What a signature covers: this text, then the payload's bytes. The text keeps a signature made
// with the same key for another purpose from being taken for an attestation, and names the
// version of the claims it was made for.
export const ATTESTATION_SIGNING_PREFIX = 'nullrivet.attestation.v1\n';

export interface AttestationClaims {
  issuer: string;
  // The sensor's run, which changes when the sensor restarts: a sensor's flow ids repeat across its
  // runs, so the run and the flow together name one flow.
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

// An attestation as its producer wrote it: the payload's text, and the key and signature that may
// come with it. A verifier checks the signature over these bytes, not over the claims read from
// them.
export interface SignedAttestation {
  payload: string;
  keyId?: string;
  signature?: string;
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
export const SIGNATURE_BYTES = 64;
// Names an operator gives: an issuer, a host.
export const ATTESTED_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/;
// The source of an event, which routes it to the rules that take it.
export const SOURCE = /^[a-z0-9._-]{1,64}$/;
// Identifiers a sensor or a key store gives.
export const TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const refused = (error: string): { ok: false; error: string } => ({ ok: false, error });

// The bytes of base64url text without padding, or null for any other text: Buffer.from skips what
// it cannot read, and two texts that decode alike would be two forms of one signed payload.
export const decodedBase64url = (text: unknown): Buffer | null => {
  if (typeof text !== 'string' || !BASE64URL.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
};

// Reads the envelope of an attestation, `{v, payload, keyId?, signature?}`: the payload's bytes,
// and the envelope as it was written. The signature's form is checked, not the signature.
export const readSignedAttestation = (
  value: unknown,
): Result<{ signed: SignedAttestation; payload: Buffer }> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return refused('attestation must be an object');
  }
  const fields = value as Record<string, unknown>;
  const unknown = Object.keys(fields).find((key) => !FIELDS.includes(key));
  if (unknown !== undefined) return refused(`unknown attestation field ${JSON.stringify(unknown)}`);
  if (fields.v !== 1) return refused('attestation v must be 1');
  const payload = decodedBase64url(fields.payload);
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
  if (
    fields.signature !== undefined &&
    decodedBase64url(fields.signature)?.length !== SIGNATURE_BYTES
  ) {
    return refused(
      `attestation signature must be ${SIGNATURE_BYTES} bytes in base64url without padding`,
    );
  }
  return {
    ok: true,
    value: {
      signed: {
        payload: fields.payload as string,
        ...(fields.keyId === undefined
          ? {}
          : { keyId: fields.keyId as string, signature: fields.signature as string }),
      },
      payload,
    },
  };
};

// Reads the claims of a payload, each of its form: what they must agree with, an event or a
// policy, is the reader's to check.
export const readClaims = (payload: Buffer): Result<AttestationClaims> => {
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
  if (repeated !== null)
    return refused(`attestation claim ${JSON.stringify(repeated)} appears twice`);
  const claims = value as Record<string, unknown>;
  const unknown = Object.keys(claims).find((key) => !CLAIMS.includes(key));
  if (unknown !== undefined) return refused(`unknown attestation claim ${JSON.stringify(unknown)}`);
  const missing = CLAIMS.find((key) => !(key in claims));
  if (missing !== undefined) return refused(`attestation claim "${missing}" is required`);
  const { issuer, sensor, asset, source, severity, role, address, rule, flow } = claims;
  for (const [key, field] of [
    ['issuer', issuer],
    ['asset', asset],
  ] as const) {
    if (typeof field !== 'string' || !ATTESTED_NAME.test(field)) {
      return refused(
        `attestation ${key} must be 1 to 128 lower-case letters, digits, dots, underscores or hyphens`,
      );
    }
  }
  if (typeof source !== 'string' || !SOURCE.test(source)) {
    return refused(
      'attestation source must be 1 to 64 lower-case letters, digits, dots, underscores or hyphens',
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
  if (!(FINDING_SEVERITIES as readonly unknown[]).includes(severity)) {
    return refused(`attestation severity must be one of ${FINDING_SEVERITIES.join(', ')}`);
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
      issuer: issuer as string,
      sensor: sensor as string,
      asset: asset as string,
      source: source as string,
      severity: severity as FindingSeverity,
      role: role as AttestationRole,
      address: network.value,
      rule: rule as string,
      flow: flow as string,
      observedAt,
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
