import { randomUUID } from 'node:crypto';
import { errorMessage } from '../errors.ts';
import { ACTION_TARGETS, type ResponseAction } from '../response/actions.ts';
import {
  type AttestationClaims,
  attestationIdentity,
  attestedTarget,
  type ProcessClaims,
  type Result,
} from '../response/evidence.ts';
import type { BrokerRefusal, RequestState } from '../response/protocol.ts';
import {
  eligibilityOf,
  type ProcessReader,
  type UnitEligibility,
  type UnitReader,
} from '../response/unit-state.ts';
import { type Proposal, proposalTarget } from '../tools/propose-response.ts';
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
// approves it or not. In the automatic mode it is sent the same, and the broker may approve it on
// its own automatic policy, when its policy is of the automatic mode as well; the rule never
// widens what the broker's policy allows. The stage then follows the request, asking the broker for its state, and
// records each state it reaches: carried out, not known, failed, lost, ended or reverted. It asks
// by the request's id alone, which the broker never takes as a request. With a follow file, the
// requests it follows are kept across restarts, each before it is sent, and a request the file
// cannot keep is not sent: a restart, or an answer lost, costs the records of the states a request
// went through meanwhile, never the last.
//
// A freeze recommended waits for the daemon to read the unit from systemd before it is recorded, and
// its record says whether a freeze of it could be undone. A freeze asked of the broker is read by
// the broker itself, when it takes the request and when an administrator approves it, and by its
// executor once more before it is carried out; it is never decided in the automatic mode.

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
  'repeated',
] as const;
export type ResponseRefusal = (typeof RESPONSE_REFUSALS)[number];

// How far ahead of the daemon's clock an observation may be dated, for clocks a little apart.
const MAX_AHEAD_MS = 60_000;
// Observations the stage remembers as consumed. Past it the oldest are forgotten, and the low-water
// mark refuses them and everything older, so that forgetting refuses more, never less.
export const MAX_CONSUMED = 100_000;

// The states of a request the broker may still change, which the stage follows.
export const FOLLOWED_STATES: readonly RequestState[] = [
  'pending',
  'approved',
  'applied',
  'unknown',
];
// The states of a response the broker ended by a decision, before it undoes it: the stage follows
// one until the broker read it back undone, its block removed or its unit thawed, which it records
// and notifies then.
export const REMOVED_STATES: readonly RequestState[] = ['reverted', 'cleared'];
// The other states a response ends in. Of a freeze, which no timer of the host thaws, the broker
// answers whether its unit was read back thawed: the stage follows one the broker answers with
// `removed` false until it was. Of a block, which the kernel removes, and of a broker of an earlier
// release, the answer holds no `removed`, and the stage lets it go.
export const ENDED_STATES: readonly RequestState[] = ['ended', 'lost', 'failed'];

// The states of a response the broker holds in force, once approved.
const IN_FORCE_STATES: readonly RequestState[] = ['approved', 'applied', 'unknown'];

// Whether `outcome` is the end of a response the broker has not read back undone.
const unremovedOf = (outcome: BrokerOutcome): boolean =>
  'state' in outcome &&
  ((REMOVED_STATES.includes(outcome.state) &&
    !('removed' in outcome && outcome.removed === true)) ||
    (ENDED_STATES.includes(outcome.state) && 'removed' in outcome && outcome.removed === false));

// Whether a request in `state`, past the time it is followed until, is told unremoved rather than
// let go: a response ended that the broker has not read back undone, or a freeze the broker still
// holds in force past its end, as while it cannot read the executor. No timer of the host thaws a
// unit; a block leaves the firewall at its end.
const unremovedPast = (request: AskedRequest, state: RequestState): boolean =>
  REMOVED_STATES.includes(state) ||
  ENDED_STATES.includes(state) ||
  (request.action === 'systemd.freeze_unit' && IN_FORCE_STATES.includes(state));

// Whether the stage goes on following a request the broker answered with `outcome`.
const followedOf = (outcome: BrokerOutcome): boolean =>
  'state' in outcome && (FOLLOWED_STATES.includes(outcome.state) || unremovedOf(outcome));
// How often the stage asks the broker for the state of the requests it follows.
export const FOLLOW_MS = 10_000;
// How long past a request's time the stage still follows it: the broker writes the end of a
// response at its next reading of the firewall, and the dry run, which has none, never writes it.
const FOLLOW_GRACE_MS = 120_000;
// Requests followed at once. Past it, a new request is not sent: one the stage could not follow
// would be carried out with no record of what became of it.
export const MAX_FOLLOWED = 1024;
// How often a removal the broker has not read back is told again while it stays so. It is first
// told FOLLOW_GRACE_MS after it was recorded, and never let go by its time.
const UNREMOVED_REPEAT_MS = 3_600_000;

// The observation a decision rests on, as a record names it.
type RecordedEvidence = {
  issuer: string;
  sensor: string;
  rule: string;
  source: string;
  severity: AttestationClaims['severity'];
  observedAt: string;
  keyId?: string;
};

export type InboundSourceEvidence = RecordedEvidence & { flow: string };

// The process the sensor observed, and the invocation of the unit it ran in.
export type ProcessEvidence = RecordedEvidence & {
  process: Pick<
    ProcessClaims,
    | 'bootId'
    | 'pid'
    | 'starttime'
    | 'startedAt'
    | 'uid'
    | 'exe'
    | 'exeIno'
    | 'exeCtime'
    | 'invocationId'
    | 'cgroupId'
  >;
};

export interface ResponseRecord extends OutputRecord {
  v: 1;
  type: 'response';
  id: string;
  session: string;
  rule: string;
  action: ResponseAction;
  // The target, as the action names it: the address of a block, the unit of a freeze.
  address?: string;
  unit?: string;
  seconds: number;
  // The number of the session's finding the proposal rests on, from 1.
  finding: number;
  // Pending, taken, failed, outcome and unremoved are of the approval mode: the broker took the
  // request and it waits for an administrator; the broker took it, and it no longer waited when
  // its answer reached the daemon, as when an answer was lost and the request sent again; the
  // request did not reach the broker or the broker refused it; a later state of a request the
  // broker took, as the stage followed it; or a response that may still be in force on the host
  // past its time: the broker has not read it back undone, or could not be asked.
  decision: 'recommended' | 'refused' | 'pending' | 'taken' | 'failed' | 'outcome' | 'unremoved';
  refusal?: ResponseRefusal;
  // What the broker answered, or why it did not: of the approval mode.
  broker?: {
    state?: RequestState;
    refusal?: BrokerRefusal;
    // Until when an administrator may approve it.
    expiresAt?: string;
    // Until when the response is in force, once approved.
    endsAt?: string;
    // Of a response ended, as the broker answers it: whether it read the response back undone, its
    // block removed or its unit thawed.
    removed?: boolean;
    // Of a response the broker approved on its automatic policy, with no administrator.
    authorization?: 'automatic';
    // Why the broker gave no answer. Of an unremoved record, `state` is then the last it gave.
    error?: string;
  };
  // The observation the decision rests on: the one consumed, or for a refusal the latest the task
  // was given of the target. Absent when none attests it.
  evidence?: InboundSourceEvidence | ProcessEvidence;
  // Of a freeze recommended: the unit as the daemon read it from systemd.
  eligibility?: UnitEligibility;
  // Text of the model, which read events anyone may have written: kept in the record, never sent
  // to a channel.
  rationale: string;
  at: string;
}

// What the stage keeps of a request it asked the broker for: the fields of its records.
export type AskedRequest = Pick<
  ResponseRecord,
  'id' | 'session' | 'rule' | 'seconds' | 'finding' | 'rationale'
> &
  (
    | { action: 'firewall.block_ip'; address: string; evidence?: InboundSourceEvidence }
    | { action: 'systemd.freeze_unit'; unit: string; evidence?: ProcessEvidence }
  );

// A request the stage follows, as the follow file keeps it.
export interface FollowedRequest {
  request: AskedRequest;
  // The state of the broker's last recorded, or null before one is: the request is being sent, or
  // its answer was lost. A state of REMOVED_STATES or ENDED_STATES is recorded with the response
  // not read back undone yet.
  state: RequestState | null;
  // Whether a record of the request was written: a request whose answer was lost has the record of
  // its failure, and one sent as the daemon stopped has none.
  recorded: boolean;
  // The time past which the request is no longer followed, once the broker was asked it.
  until: number;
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
  // The broker the rules of the approval and automatic modes ask.
  broker?: Pick<BrokerClient, 'submit' | 'check'>;
  // The follow file: the requests a previous run followed, and how to keep those followed now,
  // which resolves once they are written, null, or why they could not be. Without it, a restart
  // follows none of the requests asked before.
  follow?: {
    restored: readonly FollowedRequest[];
    keep: (requests: readonly FollowedRequest[]) => Promise<string | null>;
  };
  // Whether the records written so far are kept, on the disk of the records file when there is
  // one: the follow file moves past a state only once its record is. Without it, a record is
  // taken as kept once written.
  recordsKept?: () => boolean;
  // How a unit a freeze is recommended for is read. Without it, its eligibility is unknown.
  readUnit?: UnitReader;
  // How the process its attestation names is read. Without it, a unit nothing else is found against
  // is of unknown eligibility.
  readProcess?: ProcessReader;
  now?: () => number;
  // For tests: a smaller limit than MAX_CONSUMED.
  maxConsumed?: number;
}

// What `read` gives, or why there was nothing of the `what` to read.
const readOrSay = <T>(
  read: (() => Promise<Result<T>>) | undefined,
  what: string,
): Promise<Result<T>> =>
  read === undefined
    ? Promise.resolve({ ok: false, error: `the daemon reads no ${what}` })
    : read().catch((error: unknown) => ({ ok: false, error: errorMessage(error) }));

// What names a unit's invocation within a session.
const unitKey = (session: string, claims: ProcessClaims): string =>
  JSON.stringify([session, claims.unit, claims.invocationId]);

// The time past which a request in `outcome`'s state is no longer followed: its evidence's age while
// it waits, its response's end once approved, and the grace after either. Of a response ended that
// the broker has not read back undone, the time it is told at.
const untilOf = (outcome: BrokerOutcome, record: AskedRequest, now: number): number => {
  if (unremovedOf(outcome)) return now + FOLLOW_GRACE_MS;
  const end =
    'state' in outcome && outcome.state !== 'pending' && outcome.state !== 'refused'
      ? outcome.endsAt
      : 'expiresAt' in outcome
        ? outcome.expiresAt
        : undefined;
  const at = end === undefined ? Number.NaN : Date.parse(end);
  return (Number.isNaN(at) ? now + record.seconds * 1000 : at) + FOLLOW_GRACE_MS;
};

// The evidence a record names of `claims`.
const evidenceOf = (
  claims: AttestationClaims,
  keyId: string | undefined,
): InboundSourceEvidence | ProcessEvidence => {
  const observedAt = new Date(claims.observedAt).toISOString();
  const key = keyId === undefined ? {} : { keyId };
  const { issuer, sensor, rule, source, severity } = claims;
  if (claims.role === 'inbound-source') {
    return { issuer, sensor, flow: claims.flow, rule, source, severity, observedAt, ...key };
  }
  const { bootId, pid, starttime, startedAt, uid, exe, exeIno, exeCtime, invocationId, cgroupId } =
    claims;
  return {
    issuer,
    sensor,
    rule,
    source,
    severity,
    observedAt,
    process: {
      bootId,
      pid,
      starttime,
      startedAt,
      uid,
      exe,
      exeIno,
      exeCtime,
      invocationId,
      cgroupId,
    },
    ...key,
  };
};

// The action of a record and its target, in the field the action names it by, as a request to the
// broker writes them.
const targetOfRecord = (
  record: ResponseRecord,
):
  | { action: 'firewall.block_ip'; address: string }
  | { action: 'systemd.freeze_unit'; unit: string } => {
  if (record.action === 'systemd.freeze_unit' && record.unit !== undefined) {
    return { action: record.action, unit: record.unit };
  }
  if (record.action === 'firewall.block_ip' && record.address !== undefined) {
    return { action: record.action, address: record.address };
  }
  throw new Error(`the record ${record.id} names no target of ${record.action}`);
};

// The record of a request the broker was asked, as `decision` and `broker` tell what became of it.
const recordOf = (
  request: AskedRequest,
  decision: ResponseRecord['decision'],
  broker: BrokerOutcome | NonNullable<ResponseRecord['broker']>,
  at: number,
): ResponseRecord => ({
  v: 1,
  type: 'response',
  id: request.id,
  session: request.session,
  rule: request.rule,
  action: request.action,
  ...(request.action === 'systemd.freeze_unit'
    ? { unit: request.unit }
    : { address: request.address }),
  seconds: request.seconds,
  finding: request.finding,
  decision,
  ...(request.evidence === undefined ? {} : { evidence: request.evidence }),
  rationale: request.rationale,
  at: new Date(at).toISOString(),
  broker,
});

export class ResponseStage {
  // Observations a response rested on, by identity, with their time.
  private readonly consumed = new Map<string, number>();
  // The units' invocations a session had a freeze recommended for, with the time of the
  // observation consumed: a session that proposes the same unit again, on another alert of it,
  // repeats the recommendation it made.
  private readonly recommendedUnits = new Map<string, number>();
  // The recommendations waiting for their unit to be read before they are recorded.
  private readonly reading = new Set<Promise<void>>();
  // The latest time of an observation forgotten: one no later than it is refused as consumed,
  // whatever the clock says now, which may have gone back.
  private lowWater = Number.NEGATIVE_INFINITY;
  // The requests whose state the broker may still change, by id. One being sent is answered by its
  // own exchange, and not asked.
  private readonly followed = new Map<string, FollowedRequest & { sending: boolean }>();
  // The requests waiting for the follow file to be written before they are sent.
  private readonly keeping = new Set<Promise<void>>();
  private round: Promise<void> | null = null;
  private readonly counts = {
    recommended: 0,
    pending: 0,
    taken: 0,
    // Taken and approved by the broker on its automatic policy.
    automatic: 0,
    failed: 0,
    outcomes: 0,
    unremoved: 0,
    // Requests no longer followed once their time ran out.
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
  ) {
    for (const followed of deps.follow?.restored.slice(0, MAX_FOLLOWED) ?? []) {
      this.followed.set(followed.request.id, { ...followed, sending: false });
    }
  }

  // Writes the requests followed to the follow file, when there is one: null, or why it could not.
  private keep(): Promise<string | null> {
    const follow = this.deps.follow;
    if (follow === undefined) return Promise.resolve(null);
    return follow.keep([...this.followed.values()].map(({ sending, ...followed }) => followed));
  }

  private recordsKept(): boolean {
    return this.deps.recordsKept?.() ?? true;
  }

  // Records a request the stage did not send, and why: the observation it rests on stays
  // consumed, as for a request the broker could not be reached for.
  private unsent(asked: AskedRequest, why: string): void {
    this.counts.failed += 1;
    this.deps.write(
      recordOf(
        asked,
        'failed',
        { error: `the request was not sent: ${why}` },
        (this.deps.now ?? Date.now)(),
      ),
    );
  }

  // Why `claims` cannot support `proposal` of `session` now, or null.
  private refusalOf(
    claims: AttestationClaims,
    proposal: Proposal,
    limits: RuleResponseAction,
    now: number,
    session: string,
  ): ResponseRefusal | null {
    if (claims.role !== ACTION_TARGETS[proposal.action].role) return 'role';
    if (claims.asset !== this.deps.asset) return 'asset';
    // The severity of the event that attested the address, as its producer gave it: the floor of
    // the batch would let a minor event of the same batch name any address.
    if (severityRank(claims.severity) < severityRank(limits.minSourceSeverity)) return 'severity';
    if (claims.observedAt > now + MAX_AHEAD_MS) return 'ahead';
    if (now - claims.observedAt > limits.maxEventAgeSeconds * 1000) return 'stale';
    // Before consumed: a second proposal of a run finds the latest observation consumed by the
    // session's first, and the refusal told is the latest's: repeated says why.
    if (claims.role === 'process' && this.recommendedUnits.has(unitKey(session, claims))) {
      return 'repeated';
    }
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
    if (this.consumed.size > limit) {
      const oldest = [...this.consumed].sort((a, b) => a[1] - b[1]);
      for (const [identity, observedAt] of oldest.slice(0, this.consumed.size - limit)) {
        forget(identity, observedAt);
      }
    }
    // A unit's invocation is forgotten with the observation it was recommended on: the session's
    // other observations of it are as old or older, as the latest is the one taken, and the
    // low-water mark refuses them.
    for (const [key, observedAt] of this.recommendedUnits) {
      if (observedAt <= this.lowWater) this.recommendedUnits.delete(key);
    }
  }

  // Decides on a proposal of a session of `context.rule`, which the session checked against the
  // rule's actions, and records the decision: at once, or, when it returns null, once the broker
  // answered a request of the approval or automatic mode, or once the unit of a freeze was read.
  // Of the observations of the target the task was given, the latest that supports the proposal
  // is consumed, and of those observed at the same time the first the task was given: each
  // observation supports one response at most, whichever rule or proposal names it again.
  propose(proposal: Proposal, context: ProposalContext): ResponseRecord | null {
    const now = (this.deps.now ?? Date.now)();
    this.prune(now);
    const limits = context.rule.response?.actions[proposal.action];
    if (limits === undefined) {
      throw new Error(`the rule ${context.rule.id} has no limits of ${proposal.action}`);
    }
    const target = proposalTarget(proposal);
    const candidates = context.attested
      .filter((attestation) => attestedTarget(attestation.claims) === target)
      .sort((a, b) => b.claims.observedAt - a.claims.observedAt);
    const judged = candidates.map((attestation) => ({
      attestation,
      refusal: this.refusalOf(attestation.claims, proposal, limits, now, context.session),
    }));
    const chosen = judged.find((candidate) => candidate.refusal === null) ?? judged[0];
    const refusal: ResponseRefusal | null = chosen === undefined ? 'not-attested' : chosen.refusal;
    const claims = chosen?.attestation.claims;
    if (refusal === null && claims !== undefined) {
      this.consumed.set(attestationIdentity(claims), claims.observedAt);
      if (claims.role === 'process') {
        this.recommendedUnits.set(unitKey(context.session, claims), claims.observedAt);
      }
      // Held to its limit at once: an observation forgotten now is refused by the low-water mark.
      this.prune(now);
    }
    const keyId = chosen?.attestation.keyId;
    const record: ResponseRecord = {
      v: 1,
      type: 'response',
      id: randomUUID(),
      session: context.session,
      rule: context.rule.id,
      action: proposal.action,
      ...(proposal.action === 'systemd.freeze_unit'
        ? { unit: proposal.unit }
        : { address: proposal.address }),
      seconds: proposal.seconds,
      finding: proposal.finding,
      decision: refusal === null ? 'recommended' : 'refused',
      ...(refusal === null ? {} : { refusal }),
      ...(claims === undefined ? {} : { evidence: evidenceOf(claims, keyId) }),
      rationale: proposal.reason,
      at: new Date(now).toISOString(),
    };
    const mode = context.rule.response?.mode;
    if (refusal === null && chosen !== undefined && (mode === 'approval' || mode === 'automatic')) {
      this.ask(record, chosen.attestation, mode);
      return null;
    }
    if (refusal === null) this.counts.recommended += 1;
    else this.counts.refused[refusal] += 1;
    if (refusal === null && claims?.role === 'process') {
      this.recommendFreeze(record, claims);
      return null;
    }
    this.deps.write(record);
    return record;
  }

  // Records the recommendation of a freeze once its unit and its process were read: whatever the
  // reading finds, the recommendation stands, and says whether the unit could be frozen and thawed
  // again.
  private recommendFreeze(record: ResponseRecord, claims: ProcessClaims): void {
    const { readUnit, readProcess } = this.deps;
    const reading = Promise.all([
      readOrSay(readUnit === undefined ? undefined : () => readUnit(claims.unit), 'unit'),
      readOrSay(readProcess === undefined ? undefined : () => readProcess(claims), 'process'),
    ])
      .then(([unit, process]) => {
        this.deps.write({ ...record, eligibility: eligibilityOf(claims, unit, process) });
      })
      .finally(() => {
        this.reading.delete(reading);
      });
    this.reading.add(reading);
  }

  // Asks the broker for the response of `record`, on the attestation as its producer wrote it, and
  // records its answer. With a follow file, the request is kept there before it is sent, whether
  // the file could be written or not: a file that cannot be written is told, and costs a restart
  // the request's later states, never the request.
  private ask(
    record: ResponseRecord,
    attestation: Attestation,
    mode: 'approval' | 'automatic',
  ): void {
    const broker = this.deps.broker;
    if (broker === undefined) throw new Error(`the rule ${record.rule} asks a broker none names`);
    const target = targetOfRecord(record);
    const request = {
      v: 1,
      type: 'request',
      id: record.id,
      ...target,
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
      // The most the rule lets the broker decide on its own.
      ...(mode === 'automatic' ? { mode } : {}),
    };
    const asked = {
      id: record.id,
      session: record.session,
      rule: record.rule,
      ...target,
      seconds: record.seconds,
      finding: record.finding,
      ...(record.evidence === undefined ? {} : { evidence: record.evidence }),
      rationale: record.rationale,
    } as AskedRequest;
    if (this.followed.size >= MAX_FOLLOWED) {
      this.unsent(asked, `the daemon follows ${MAX_FOLLOWED} requests already`);
      return;
    }
    this.followed.set(record.id, {
      request: asked,
      state: null,
      recorded: false,
      until: (this.deps.now ?? Date.now)() + FOLLOW_GRACE_MS,
      sending: true,
    });
    const send = (): void =>
      broker.submit(record.id, request, (outcome) => this.answered(asked, outcome));
    if (this.deps.follow === undefined) {
      send();
      return;
    }
    const kept = this.keep()
      .then((problem) => {
        if (problem === null) {
          send();
          return;
        }
        this.followed.delete(record.id);
        void this.keep();
        this.unsent(asked, `the follow file could not keep it: ${problem}`);
      })
      .finally(() => {
        this.keeping.delete(kept);
      });
    this.keeping.add(kept);
  }

  // Records the broker's answer to a request this run sent. One not answered is followed all the
  // same: the broker may have taken it, and its answer been lost.
  private answered(asked: AskedRequest, outcome: BrokerOutcome): void {
    const decision =
      !('state' in outcome) || outcome.state === 'refused'
        ? 'failed'
        : outcome.state === 'pending'
          ? 'pending'
          : 'taken';
    this.counts[decision] += 1;
    if ('authorization' in outcome && outcome.authorization === 'automatic') {
      this.counts.automatic += 1;
    }
    const now = (this.deps.now ?? Date.now)();
    this.deps.write(recordOf(asked, decision, outcome, now));
    const followed = this.followed.get(asked.id);
    if (followed === undefined) return;
    followed.sending = false;
    // A record not kept leaves the request as the follow file holds it, which the next round, or
    // a restart, asks about again.
    if (!this.recordsKept()) return;
    followed.recorded = true;
    if (!('state' in outcome)) {
      followed.until = now + FOLLOW_GRACE_MS;
    } else if (followedOf(outcome)) {
      followed.state = outcome.state;
      followed.until = untilOf(outcome, asked, now);
    } else {
      this.followed.delete(asked.id);
    }
    void this.keep();
  }

  // Resolves once the requests waiting for the follow file to be written were handed to the
  // broker's client, and the recommendations waiting for their unit to be read were recorded.
  async sent(): Promise<void> {
    await Promise.all([...this.keeping, ...this.reading]);
  }

  // Resolves once the round under way, if one is, ended.
  async settled(): Promise<void> {
    await this.round;
  }

  // Asks the broker for the state of each request it follows, one at a time, and records each
  // state reached since the last. Called while a round runs, it gives that round.
  follow(): Promise<void> {
    this.round ??= this.followRound().finally(() => {
      this.round = null;
    });
    return this.round;
  }

  // A request is let go once the broker answered for it past its time: one the broker cannot be
  // asked about is asked again, whatever its time, so that a restart, or a broker down a while,
  // does not lose its last state. The records of a round are kept before the requests move on.
  private async followRound(): Promise<void> {
    const broker = this.deps.broker;
    if (broker === undefined) return;
    const moves: (() => void)[] = [];
    for (const [id, followed] of [...this.followed]) {
      if (followed.sending) continue;
      const outcome = await broker.check(id);
      const now = (this.deps.now ?? Date.now)();
      // A broker that does not answer, or refuses for now, as one whose operations wait too many,
      // is asked again at the next round. A response that may still be in force on the host past
      // its time is told all the same, by the state last recorded: a broker that cannot be asked
      // shows nothing undone.
      if (
        !('state' in outcome) ||
        (outcome.state === 'refused' && outcome.refusal !== 'not-known')
      ) {
        const { state, until } = followed;
        if (state === null || now <= until || !unremovedPast(followed.request, state)) continue;
        const error =
          'error' in outcome
            ? outcome.error
            : `the broker refused the question for now: ${outcome.refusal}`;
        this.counts.unremoved += 1;
        this.deps.write(recordOf(followed.request, 'unremoved', { state, error }, now));
        moves.push(() => Object.assign(followed, { until: now + UNREMOVED_REPEAT_MS }));
        continue;
      }
      let { state, recorded, until } = followed;
      let held = true;
      // A request the broker took and no longer knows: it forgot it long since, or it runs on a new
      // journal. One it never recorded a state of may still be taken from the broker's queue, and
      // is asked again until its time.
      let moved =
        outcome.state === 'refused'
          ? state !== null
          : outcome.state !== state || !followedOf(outcome);
      if (moved) {
        // The first state recorded of a request whose answer was lost: one that waits is told as
        // its answer would have told it.
        const decision = state === null && outcome.state === 'pending' ? 'pending' : 'outcome';
        if (decision === 'pending') this.counts.pending += 1;
        else this.counts.outcomes += 1;
        // An approval of the broker's automatic policy is counted once, by its first state recorded:
        // the answer's, or, when it was lost, the first the broker was asked for.
        if (state === null && 'authorization' in outcome && outcome.authorization === 'automatic') {
          this.counts.automatic += 1;
        }
        this.deps.write(recordOf(followed.request, decision, outcome, now));
        recorded = true;
        held = followedOf(outcome);
        if (held) {
          state = outcome.state;
          until = untilOf(outcome, followed.request, now);
        }
      }
      if (held && now > until && state !== null && unremovedPast(followed.request, state)) {
        // A response that may still be in force on the host is never let go: it is told, and told
        // again while it stays so. A state of ENDED_STATES is followed only then.
        this.counts.unremoved += 1;
        this.deps.write(recordOf(followed.request, 'unremoved', outcome, now));
        until = now + UNREMOVED_REPEAT_MS;
        moved = true;
      } else if (held && now > until) {
        held = false;
        this.counts.unfollowed += 1;
        // Sent as the daemon stopped, and never taken: the request has no record otherwise.
        if (!recorded) {
          this.counts.failed += 1;
          this.deps.write(
            recordOf(
              followed.request,
              'failed',
              {
                error:
                  'the daemon stopped before the broker answered, and the broker does not hold the request',
              },
              now,
            ),
          );
        }
      }
      if (held && !moved) continue;
      moves.push(() => {
        if (held) Object.assign(followed, { state, recorded, until });
        else this.followed.delete(id);
      });
    }
    if (moves.length === 0 || !this.recordsKept()) return;
    for (const move of moves) move();
    await this.keep();
  }

  stats(): Record<string, unknown> {
    return {
      recommended: this.counts.recommended,
      pending: this.counts.pending,
      taken: this.counts.taken,
      automatic: this.counts.automatic,
      failed: this.counts.failed,
      outcomes: this.counts.outcomes,
      unremoved: this.counts.unremoved,
      following: this.followed.size,
      unfollowed: this.counts.unfollowed,
      refused: { ...this.counts.refused },
      consumed: this.consumed.size,
    };
  }
}
