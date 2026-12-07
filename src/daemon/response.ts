import { randomUUID } from 'node:crypto';
import type { ResponseAction } from '../response/actions.ts';
import {
  type AttestationClaims,
  type AttestationRole,
  attestationIdentity,
} from '../response/evidence.ts';
import type { BrokerRefusal, RequestState } from '../response/protocol.ts';
import type { Proposal } from '../tools/propose-response.ts';
import type { Attestation } from './attestation.ts';
import type { DaemonRule, RuleResponseAction } from './config.ts';
import { severityRank } from './events.ts';
import type { BrokerClient, BrokerOutcome } from './response-client.ts';
import type { OutputRecord } from './supervisor.ts';

// The response stage: what the daemon makes of a proposal a task recorded. The task only proposed;
// the stage checks the proposal against what the producers attested and the rule allows, and
// records its decision. In the recommend mode nothing is carried out: a person reads the record or
// its notification and decides. In the approval mode a proposal the stage accepts is sent to the
// response broker, with the attestation as its producer signed it, and recorded once the broker
// answered: the broker checks it again under its own policy, and an administrator of the broker
// approves it or not. The stage then follows the request, asking the broker for its state, and
// records each state it reaches: carried out, not known, failed, lost, ended or reverted. It asks
// by the request's id alone, which the broker never takes as a request.

// Why a proposal was refused. A proposal the task's tool would refuse, or for a finding it did not
// record, never reaches the stage: the session takes it as a broken protocol.
export const RESPONSE_REFUSALS = [
  'not-attested',
  'role',
  'asset',
  'severity',
  'stale',
  'ahead',
  'consumed',
] as const;
export type ResponseRefusal = (typeof RESPONSE_REFUSALS)[number];

// What an attestation must say the address did for each action to fall on it.
const REQUIRED_ROLE: Record<ResponseAction, AttestationRole> = {
  'firewall.block_ip': 'inbound-source',
};

// How far ahead of the daemon's clock an observation may be dated, for clocks a little apart.
const MAX_AHEAD_MS = 60_000;
// Observations the stage remembers as consumed. Past it the oldest are forgotten, and the low-water
// mark refuses them and everything older, so that forgetting refuses more, never less.
export const MAX_CONSUMED = 100_000;

// The states of a request the broker may still change, which the stage follows.
const FOLLOWED_STATES: readonly RequestState[] = ['pending', 'approved', 'applied', 'unknown'];
// How often the stage asks the broker for the state of the requests it follows.
export const FOLLOW_MS = 10_000;
// How long past a request's time the stage still follows it: the broker writes the end of a
// response at its next reading of the firewall, and the dry run, which has none, never writes it.
const FOLLOW_GRACE_MS = 120_000;
// Requests followed at once. Past it, a new request the broker took is recorded, and not followed.
export const MAX_FOLLOWED = 1024;

export interface ResponseRecord extends OutputRecord {
  v: 1;
  type: 'response';
  id: string;
  session: string;
  rule: string;
  action: ResponseAction;
  address: string;
  seconds: number;
  // The number of the session's finding the proposal rests on, from 1.
  finding: number;
  // Pending, taken, failed and outcome are of the approval mode: the broker took the request and it
  // waits for an administrator; the broker took it, and it no longer waited when its answer
  // reached the daemon, as when an answer was lost and the request sent again; the request did not
  // reach the broker or the broker refused it; or a later state of a request the broker took, as
  // the stage followed it.
  decision: 'recommended' | 'refused' | 'pending' | 'taken' | 'failed' | 'outcome';
  refusal?: ResponseRefusal;
  // What the broker answered, or why it did not: of the approval mode.
  broker?: {
    state?: RequestState;
    refusal?: BrokerRefusal;
    // Until when an administrator may approve it.
    expiresAt?: string;
    // Until when the response is in force, once approved.
    endsAt?: string;
    error?: string;
  };
  // The observation the decision rests on: the one consumed, or for a refusal the latest the task
  // was given of the address. Absent when none attests it.
  evidence?: {
    issuer: string;
    sensor: string;
    flow: string;
    rule: string;
    source: string;
    severity: AttestationClaims['severity'];
    observedAt: string;
    keyId?: string;
  };
  // Text of the model, which read events anyone may have written: kept in the record, never sent
  // to a channel.
  rationale: string;
  at: string;
}

// What a session knows of a proposal it took: the rule's limits, and the attestations of the
// events its task was given whole.
export interface ProposalContext {
  session: string;
  rule: DaemonRule;
  attested: readonly Attestation[];
}

export interface ResponseStageDeps {
  // The host the responses are about, as the configuration names it.
  asset: string;
  write: (record: ResponseRecord) => void;
  // The broker the rules of the approval mode ask.
  broker?: Pick<BrokerClient, 'submit' | 'check'>;
  now?: () => number;
  // For tests: a smaller limit than MAX_CONSUMED.
  maxConsumed?: number;
}

// The time past which a request in `outcome`'s state is no longer followed: its evidence's age while
// it waits, its response's end once approved, and the grace after either.
const untilOf = (outcome: BrokerOutcome, record: ResponseRecord, now: number): number => {
  const end =
    'state' in outcome && outcome.state !== 'pending' && outcome.state !== 'refused'
      ? outcome.endsAt
      : 'expiresAt' in outcome
        ? outcome.expiresAt
        : undefined;
  const at = end === undefined ? Number.NaN : Date.parse(end);
  return (Number.isNaN(at) ? now + record.seconds * 1000 : at) + FOLLOW_GRACE_MS;
};

export class ResponseStage {
  // Observations a response rested on, by identity, with their time.
  private readonly consumed = new Map<string, number>();
  // The latest time of an observation forgotten: one no later than it is refused as consumed,
  // whatever the clock says now, which may have gone back.
  private lowWater = Number.NEGATIVE_INFINITY;
  // The requests the broker took whose state it may still change, by id, with the state last
  // recorded and the time past which they are no longer followed.
  private readonly followed = new Map<
    string,
    { record: ResponseRecord; state: RequestState; until: number }
  >();
  private round: Promise<void> | null = null;
  private readonly counts = {
    recommended: 0,
    pending: 0,
    taken: 0,
    failed: 0,
    outcomes: 0,
    // Requests not followed: the stage followed as many as it holds, or their time ran out first.
    unfollowed: 0,
    refused: Object.fromEntries(RESPONSE_REFUSALS.map((refusal) => [refusal, 0])) as Record<
      ResponseRefusal,
      number
    >,
  };

  constructor(
    private readonly deps: ResponseStageDeps,
    // The longest age of an observation any rule takes: past it, no rule would take it again.
    private readonly windowMs: number,
  ) {}

  // Why `claims` cannot support `proposal` now, or null.
  private refusalOf(
    claims: AttestationClaims,
    proposal: Proposal,
    limits: RuleResponseAction,
    now: number,
  ): ResponseRefusal | null {
    if (claims.role !== REQUIRED_ROLE[proposal.action]) return 'role';
    if (claims.asset !== this.deps.asset) return 'asset';
    // The severity of the event that attested the address, as its producer gave it: the floor of
    // the batch would let a minor event of the same batch name any address.
    if (severityRank(claims.severity) < severityRank(limits.minSourceSeverity)) return 'severity';
    if (claims.observedAt > now + MAX_AHEAD_MS) return 'ahead';
    if (now - claims.observedAt > limits.maxEventAgeSeconds * 1000) return 'stale';
    if (claims.observedAt <= this.lowWater || this.consumed.has(attestationIdentity(claims))) {
      return 'consumed';
    }
    return null;
  }

  // Forgets the observations no rule would take again, and the oldest past the limit.
  private prune(now: number): void {
    const forget = (identity: string, observedAt: number): void => {
      this.consumed.delete(identity);
      this.lowWater = Math.max(this.lowWater, observedAt);
    };
    for (const [identity, observedAt] of this.consumed) {
      if (now - observedAt > this.windowMs + MAX_AHEAD_MS) forget(identity, observedAt);
    }
    const limit = this.deps.maxConsumed ?? MAX_CONSUMED;
    if (this.consumed.size <= limit) return;
    const oldest = [...this.consumed].sort((a, b) => a[1] - b[1]);
    for (const [identity, observedAt] of oldest.slice(0, this.consumed.size - limit)) {
      forget(identity, observedAt);
    }
  }

  // Decides on a proposal of a session of `context.rule`, which the session checked against the
  // rule's actions, and records the decision: at once, or in the approval mode for a proposal it
  // accepts, once the broker answered, when it returns null. Of the observations of the address
  // the task was given, the latest that supports the proposal is consumed: each observation
  // supports one response at most, whichever rule or proposal names it again.
  propose(proposal: Proposal, context: ProposalContext): ResponseRecord | null {
    const now = (this.deps.now ?? Date.now)();
    this.prune(now);
    const limits = context.rule.response?.actions[proposal.action];
    if (limits === undefined) {
      throw new Error(`the rule ${context.rule.id} has no limits of ${proposal.action}`);
    }
    const candidates = context.attested
      .filter((attestation) => attestation.claims.address === proposal.address)
      .sort((a, b) => b.claims.observedAt - a.claims.observedAt);
    const judged = candidates.map((attestation) => ({
      attestation,
      refusal: this.refusalOf(attestation.claims, proposal, limits, now),
    }));
    const chosen = judged.find((candidate) => candidate.refusal === null) ?? judged[0];
    const refusal: ResponseRefusal | null = chosen === undefined ? 'not-attested' : chosen.refusal;
    if (refusal === null && chosen !== undefined) {
      this.consumed.set(
        attestationIdentity(chosen.attestation.claims),
        chosen.attestation.claims.observedAt,
      );
      // Held to its limit at once: an observation forgotten now is refused by the low-water mark.
      this.prune(now);
    }
    const claims = chosen?.attestation.claims;
    const keyId = chosen?.attestation.keyId;
    const record: ResponseRecord = {
      v: 1,
      type: 'response',
      id: randomUUID(),
      session: context.session,
      rule: context.rule.id,
      action: proposal.action,
      address: proposal.address,
      seconds: proposal.seconds,
      finding: proposal.finding,
      decision: refusal === null ? 'recommended' : 'refused',
      ...(refusal === null ? {} : { refusal }),
      ...(claims === undefined
        ? {}
        : {
            evidence: {
              issuer: claims.issuer,
              sensor: claims.sensor,
              flow: claims.flow,
              rule: claims.rule,
              source: claims.source,
              severity: claims.severity,
              observedAt: new Date(claims.observedAt).toISOString(),
              ...(keyId === undefined ? {} : { keyId }),
            },
          }),
      rationale: proposal.reason,
      at: new Date(now).toISOString(),
    };
    if (refusal === null && chosen !== undefined && context.rule.response?.mode === 'approval') {
      this.ask(record, chosen.attestation);
      return null;
    }
    if (refusal === null) this.counts.recommended += 1;
    else this.counts.refused[refusal] += 1;
    this.deps.write(record);
    return record;
  }

  // Asks the broker for the response of `record`, on the attestation as its producer wrote it, and
  // records its answer.
  private ask(record: ResponseRecord, attestation: Attestation): void {
    const broker = this.deps.broker;
    if (broker === undefined) throw new Error(`the rule ${record.rule} asks a broker none names`);
    const request = {
      v: 1,
      type: 'request',
      id: record.id,
      action: record.action,
      address: record.address,
      seconds: record.seconds,
      rule: record.rule,
      session: record.session,
      finding: record.finding,
      rationale: record.rationale,
      evidence: {
        v: 1,
        payload: attestation.payload,
        ...(attestation.keyId === undefined ? {} : { keyId: attestation.keyId }),
        ...(attestation.signature === undefined ? {} : { signature: attestation.signature }),
      },
    };
    broker.submit(record.id, request, (outcome: BrokerOutcome) => {
      const decision =
        !('state' in outcome) || outcome.state === 'refused'
          ? 'failed'
          : outcome.state === 'pending'
            ? 'pending'
            : 'taken';
      this.counts[decision] += 1;
      const now = (this.deps.now ?? Date.now)();
      this.deps.write({ ...record, decision, broker: outcome, at: new Date(now).toISOString() });
      if (!('state' in outcome) || !FOLLOWED_STATES.includes(outcome.state)) return;
      if (this.followed.size >= MAX_FOLLOWED) {
        this.counts.unfollowed += 1;
        return;
      }
      this.followed.set(record.id, {
        record,
        state: outcome.state,
        until: untilOf(outcome, record, now),
      });
    });
  }

  // Asks the broker for the state of each request it follows, one at a time, and records each
  // state reached since the last. Called while a round runs, it gives that round.
  follow(): Promise<void> {
    this.round ??= this.followRound().finally(() => {
      this.round = null;
    });
    return this.round;
  }

  private async followRound(): Promise<void> {
    const broker = this.deps.broker;
    if (broker === undefined) return;
    for (const [id, followed] of [...this.followed]) {
      if ((this.deps.now ?? Date.now)() > followed.until) {
        this.followed.delete(id);
        this.counts.unfollowed += 1;
        continue;
      }
      const outcome = await broker.check(id);
      // A broker that does not answer, or refuses for now, as one whose operations wait too many,
      // is asked again at the next round.
      if (!('state' in outcome) || outcome.state === followed.state) continue;
      if (outcome.state === 'refused' && outcome.refusal !== 'not-known') continue;
      const now = (this.deps.now ?? Date.now)();
      this.counts.outcomes += 1;
      this.deps.write({
        ...followed.record,
        decision: 'outcome',
        broker: outcome,
        at: new Date(now).toISOString(),
      });
      // A request the broker took and no longer knows: it forgot it long since, or it runs on a new
      // journal.
      if (outcome.state === 'refused' || !FOLLOWED_STATES.includes(outcome.state)) {
        this.followed.delete(id);
      } else {
        followed.state = outcome.state;
        followed.until = untilOf(outcome, followed.record, now);
      }
    }
  }

  stats(): Record<string, unknown> {
    return {
      recommended: this.counts.recommended,
      pending: this.counts.pending,
      taken: this.counts.taken,
      failed: this.counts.failed,
      outcomes: this.counts.outcomes,
      following: this.followed.size,
      unfollowed: this.counts.unfollowed,
      refused: { ...this.counts.refused },
      consumed: this.consumed.size,
    };
  }
}
