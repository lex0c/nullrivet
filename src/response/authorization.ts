import { FINDING_SEVERITIES } from '../tools/report-finding.ts';
import { ACTION_TARGETS } from './actions.ts';
import { type AttestationClaims, attestedTarget, readClaims } from './evidence.ts';
import type { ActionPolicy, BrokerPolicy } from './policy.ts';
import { type BrokerRefusal, type BrokerRequest, targetOf } from './protocol.ts';
import { signerOf } from './signatures.ts';

// What the broker checks of a request on its own, whatever the client checked before, the same for
// every action: that a producer it trusts signed the evidence, and that the evidence names this
// host and the target the request names in the role its action needs, from a detection the
// operator reviewed, grave enough and fresh enough. What a response of an action may never fall on
// is its handler's to check. A client that forged or changed the evidence holds no producer's key,
// and its request fails here.

// How far ahead of the broker's clock an observation may be dated, for clocks a little apart.
export const MAX_AHEAD_MS = 60_000;

export const severityRank = (severity: AttestationClaims['severity']): number =>
  FINDING_SEVERITIES.indexOf(severity);

export type Authorized =
  | { ok: true; claims: AttestationClaims }
  | { ok: false; refusal: BrokerRefusal };

// The claims of the request's evidence when they support it now under `limits`, or why not. The
// signature is checked over the bytes the producer wrote before a claim is read from them.
export const authorizeEvidence = (
  request: BrokerRequest,
  policy: BrokerPolicy,
  limits: ActionPolicy,
  now: number,
): Authorized => {
  const signer = signerOf(request.evidence, policy.keys);
  if (!signer.ok) return { ok: false, refusal: signer.refusal };
  const read = readClaims(Buffer.from(request.evidence.payload, 'base64url'));
  if (!read.ok) return { ok: false, refusal: 'evidence' };
  const claims = read.value;
  // The key vouches for its issuer alone.
  if (claims.issuer !== signer.value.issuer) return { ok: false, refusal: 'issuer' };
  const issuer = policy.issuers.get(claims.issuer);
  if (issuer === undefined) return { ok: false, refusal: 'issuer' };
  if (!issuer.sources.includes(claims.source)) return { ok: false, refusal: 'source' };
  if (!issuer.detections.includes(claims.rule)) return { ok: false, refusal: 'detection' };
  if (claims.asset !== policy.asset) return { ok: false, refusal: 'asset' };
  if (claims.role !== ACTION_TARGETS[request.action].role) return { ok: false, refusal: 'role' };
  if (attestedTarget(claims) !== targetOf(request)) return { ok: false, refusal: 'address' };
  if (severityRank(claims.severity) < severityRank(limits.minSeverity))
    return { ok: false, refusal: 'severity' };
  if (claims.observedAt > now + MAX_AHEAD_MS) return { ok: false, refusal: 'ahead' };
  if (now - claims.observedAt > limits.maxEventAgeSeconds * 1000) {
    return { ok: false, refusal: 'stale' };
  }
  return { ok: true, claims };
};
