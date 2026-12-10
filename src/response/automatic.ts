import { severityRank } from './authorization.ts';
import type { AttestationClaims } from './evidence.ts';
import type { AutomaticPolicy } from './policy.ts';
import type { BrokerRequest } from './protocol.ts';

// The broker's automatic policy, evaluated: whether a request it took may be approved with no
// administrator. The automatic mode and its shadow evaluate with this one function, so that what
// a shadow measured is what the automatic mode would then do. It narrows what an administrator may
// approve and never widens it: a request it holds eligible has passed every check of the action
// already.

// Why a request is not approved on the automatic policy, or `policy-satisfied`.
export const AUTOMATIC_REASONS = [
  'policy-satisfied',
  // The client's rule asks for an administrator's approval.
  'client',
  // The firewall is not as the journal holds it, or a process of the adapter may still change it.
  'firewall',
  // The executor cannot be read, or holds freezes the journal does not account for, or a freeze
  // whose unit systemd was not read back frozen.
  'executor',
  // The target, read again when the request is evaluated, is no longer as its action needs it or
  // cannot be read: as a process that ended, or a unit that restarted, since the request was taken.
  'target',
  'breaker',
  'detection',
  'severity',
  'stale',
  'seconds',
  'protected',
  // The target had a response in force in the last day: a response is never renewed with no
  // administrator.
  'renewal',
  'hourly',
  'max-active',
  // More requests of the action taken in the breaker's window than it takes.
  'volume',
] as const;
export type AutomaticReason = (typeof AUTOMATIC_REASONS)[number];

export const isAutomaticReason = (value: unknown): value is AutomaticReason =>
  (AUTOMATIC_REASONS as readonly unknown[]).includes(value);

// What the responses before a request hold, as the automatic mode counts them: the responses it
// approved, or in a shadow those its evaluations held eligible, apart from those an administrator
// approved, so that a shadow never spends the capacity of real approvals.
export interface AutomaticLedger {
  // Approved on the policy, or held eligible, in the last hour.
  lastHour: number;
  // In force, or that would be had they been approved when evaluated.
  active: number;
  // Requests of the action taken in the breaker's window, the one evaluated with them.
  inWindow: number;
  // Whether the target had a response in force in the last day, whoever approved it, or one held
  // eligible.
  renewal: boolean;
}

export interface AutomaticContext {
  request: BrokerRequest;
  claims: AttestationClaims;
  policy: AutomaticPolicy;
  ledger: AutomaticLedger;
  // The reason of the action's host that keeps the broker from approving, or null.
  unhealthy: 'firewall' | 'executor' | null;
  // Whether the target, read again for the evaluation, would refuse the request now.
  targetChanged: boolean;
  // Why the breaker holds, or null.
  tripped: string | null;
  // Whether the action's responses in force, whoever approved them, reach its own limit.
  actionFull: boolean;
  // Whether the target is one only an administrator may respond on, by the action's automatic
  // policy.
  protected: boolean;
  now: number;
}

// Whether the request may be approved on the automatic policy: `policy-satisfied`, or the first
// reason it may not, the broker's own state first.
export const evaluateAutomatic = (context: AutomaticContext): AutomaticReason => {
  const { request, claims, policy, ledger, now } = context;
  if (context.unhealthy !== null) return context.unhealthy;
  if (context.targetChanged) return 'target';
  if (context.tripped !== null) return 'breaker';
  if (ledger.inWindow > policy.breaker.maxRequests) return 'volume';
  if (!(policy.detections.get(claims.issuer) ?? []).includes(claims.rule)) return 'detection';
  if (severityRank(claims.severity) < severityRank(policy.minSeverity)) return 'severity';
  if (now - claims.observedAt > policy.maxEventAgeSeconds * 1000) return 'stale';
  if (request.seconds > policy.maxSeconds) return 'seconds';
  if (context.protected) return 'protected';
  if (ledger.renewal) return 'renewal';
  if (ledger.lastHour >= policy.perHour) return 'hourly';
  if (ledger.active >= policy.maxActive || context.actionFull) return 'max-active';
  return 'policy-satisfied';
};
