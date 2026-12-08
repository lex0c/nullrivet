import { FINDING_SEVERITIES } from '../tools/report-finding.ts';
import type { ResponseAction } from './actions.ts';
import { inRange, PRIVATE_RANGES } from './address.ts';
import { type AttestationClaims, type AttestationRole, readClaims } from './evidence.ts';
import { type HostView, hostProtects } from './host.ts';
import type { ActionPolicy, BrokerPolicy } from './policy.ts';
import type { BrokerRefusal, BrokerRequest } from './protocol.ts';
import { signerOf } from './signatures.ts';

// What the broker checks of a request on its own, whatever the client checked before: that a
// producer it trusts signed the evidence, that the evidence names this host and the address the
// request names in the role its action needs, from a detection the operator reviewed, grave enough
// and fresh enough, and that the address is none the broker protects. A client that forged or
// changed the evidence holds no producer's key, and its request fails here.

// What an attestation must say the address did for each action to fall on it.
const REQUIRED_ROLE: Record<ResponseAction, AttestationRole> = {
  'firewall.block_ip': 'inbound-source',
};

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
  if (claims.role !== REQUIRED_ROLE[request.action]) return { ok: false, refusal: 'role' };
  if (claims.address !== request.address) return { ok: false, refusal: 'address' };
  if (severityRank(claims.severity) < severityRank(limits.minSeverity))
    return { ok: false, refusal: 'severity' };
  if (claims.observedAt > now + MAX_AHEAD_MS) return { ok: false, refusal: 'ahead' };
  if (now - claims.observedAt > limits.maxEventAgeSeconds * 1000) {
    return { ok: false, refusal: 'stale' };
  }
  return { ok: true, claims };
};

// Whether a response may never fall on `address`: one the host always protects, or one in a
// range the policy protects.
export const isProtected = (address: string, limits: ActionPolicy, host: HostView): boolean =>
  hostProtects(host, address) || limits.protected.some((range) => inRange(address, range));

// Whether `address` is private, in no range the policy allows to be blocked. A host's neighbours,
// its clients behind a NAT and its own services are found in private networks, and a block of one
// cuts the host off from them: an operator allows the ranges where an internal threat may be
// contained.
export const isPrivate = (address: string, limits: ActionPolicy): boolean =>
  PRIVATE_RANGES.some((range) => inRange(address, range)) &&
  !limits.allowedPrivate.some((range) => inRange(address, range));
