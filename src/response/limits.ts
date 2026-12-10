import type { BrokerAction } from './actions.ts';
import { MAX_AHEAD_MS } from './authorization.ts';
import type { AutomaticLedger, AutomaticReason } from './automatic.ts';
import { type AttestationClaims, attestationIdentity, readClaims } from './evidence.ts';
import type { Authorization, JournalRecord, Party } from './journal.ts';
import type { ActionPolicy, AutomaticPolicy } from './policy.ts';
import {
  type BrokerRefusal,
  type BrokerRequest,
  type RequestOf,
  type RequestState,
  targetOf,
} from './protocol.ts';

// The requests the broker took, rebuilt from its journal when it starts and kept as it writes:
// what each became, the observations they consumed, and what counts against the policy's limits.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface Tracked<R extends BrokerRequest = BrokerRequest> {
  request: R;
  client: Party;
  claims: AttestationClaims;
  requestedAt: number;
  // Until when it may be approved: when its evidence grows too old.
  expiresAt: number;
  // As the journal holds it: approved with no outcome after it, once the broker restarted or the
  // outcome was not known in time, is unknown.
  state:
    | 'pending'
    | 'approved'
    | 'applied'
    | 'failed'
    | 'unknown'
    | 'denied'
    | 'expired'
    | 'ended'
    | 'reverted'
    | 'cleared'
    | 'lost';
  decidedAt?: number;
  // The administrator who approved or denied it. A response the automatic policy approved has its
  // `authorization` instead.
  by?: Party;
  authorization?: Authorization;
  // What the automatic policy held of it in its shadow, which approved nothing.
  shadow?: { eligible: boolean; reason: AutomaticReason; policyHash: string };
  // Why the automatic policy did not approve it, as it waited for an administrator.
  declined?: AutomaticReason;
  // When the response carried out ends.
  endsAt?: number;
  // When a response stopped being in force before its end: reverted, cleared by a stop, or lost.
  endedAt?: number;
  // When a response ended was first read back undone, as the journal holds it.
  undoneAt?: number;
}

// A request of `action`.
export type TrackedOf<A extends BrokerAction> = Tracked<RequestOf<A>>;

export const isTrackedOf = <A extends BrokerAction>(
  tracked: Tracked,
  action: A,
): tracked is TrackedOf<A> => tracked.request.action === action;

// Whether a response was approved and has not ended in the journal: carried out, of an outcome
// not known, or being carried out.
export const isResponse = (tracked: Tracked): boolean =>
  tracked.state === 'approved' || tracked.state === 'applied' || tracked.state === 'unknown';

// Whether two requests of one action fall on one target.
const sameTarget = (a: BrokerRequest, b: BrokerRequest): boolean => targetOf(a) === targetOf(b);

// A response that may be in force: approved, carried out, or of an outcome not known.
const inForce = (tracked: Tracked, now: number): boolean =>
  isResponse(tracked) && now < (tracked.endsAt ?? 0);

// When a request stopped holding its target: its response's end, its denial or failure, or its
// lapse. Null while it still holds it.
const endOf = (tracked: Tracked, now: number): number | null => {
  switch (tracked.state) {
    case 'pending':
      return now <= tracked.expiresAt ? null : tracked.expiresAt;
    case 'expired':
      return tracked.expiresAt;
    case 'approved':
    case 'applied':
    case 'unknown':
      return now < (tracked.endsAt ?? 0) ? null : (tracked.endsAt ?? 0);
    case 'ended':
      return tracked.endsAt ?? 0;
    case 'reverted':
    case 'cleared':
    case 'lost':
      return tracked.endedAt ?? tracked.endsAt ?? 0;
    default:
      return tracked.decidedAt ?? tracked.requestedAt;
  }
};

export class RequestBook {
  private readonly byId = new Map<string, Tracked>();
  // Every id the journal holds, kept after its request is forgotten: an id names one request for
  // the journal's life, so that a replay meets each once. They grow with the journal, as the
  // replay does.
  private readonly ids = new Set<string>();
  // The observations a request consumed, by identity.
  private readonly identities = new Set<string>();
  // The latest time of an observation forgotten: one no later than it is refused as consumed,
  // whatever the clock says now, which may have gone back.
  private lowWater = Number.NEGATIVE_INFINITY;
  // Whether the journal's last stop or resumption is a stop: the journal holds the stop as well as
  // its file, so that one of the two that could not be written leaves it held.
  private journalStopped = false;
  // Why the automatic approvals are suspended, or null: the journal holds the trip until a rearm.
  private trip: { why: string; at: number; by?: Party } | null = null;
  // By action, the trip the shadow's evaluations would have made, which suspends nothing: its
  // later evaluations are of a breaker that holds, as the automatic mode's would be. Each action's
  // shadow measures an automatic mode of its own, which the requests of another do not trip.
  private readonly shadowTrips = new Map<BrokerAction, { why: string; at: number }>();
  // The responses approved on the automatic policy that failed since the last that was carried
  // out, or the last rearm of a breaker that held.
  private readonly automaticFailures = new Map<string, number>();

  // `horizonMs`: how long after it stopped holding its target a request is kept, past every
  // window the policy counts: a day, the longest cooldown, and the longest age of an observation.
  constructor(private readonly horizonMs: number) {}

  // Takes an entry of the journal, or says why it does not follow the ones before: a journal
  // that does not tell a request's story in order is not one the broker can count from.
  take(record: JournalRecord): string | null {
    const { entry, at } = record;
    switch (entry.type) {
      case 'opened':
        return record.seq === 1 ? null : 'the journal names its adapter again';
      case 'requested': {
        if (this.ids.has(entry.request.id)) {
          return `the request ${entry.request.id} is taken twice`;
        }
        const claims = readClaims(Buffer.from(entry.request.evidence.payload, 'base64url'));
        if (!claims.ok) return `the request ${entry.request.id} holds evidence it cannot read`;
        this.byId.set(entry.request.id, {
          request: entry.request,
          client: entry.client,
          claims: claims.value,
          requestedAt: at,
          expiresAt: entry.expiresAt,
          state: 'pending',
        });
        this.ids.add(entry.request.id);
        this.identities.add(attestationIdentity(claims.value));
        return null;
      }
      case 'approved':
      case 'denied': {
        const tracked = this.byId.get(entry.id);
        if (tracked?.state !== 'pending')
          return `${entry.type} the request ${entry.id}, not pending`;
        tracked.state = entry.type;
        tracked.decidedAt = at;
        if ('by' in entry) tracked.by = entry.by;
        else tracked.authorization = entry.authorization;
        if (entry.type === 'approved') tracked.endsAt = entry.endsAt;
        return null;
      }
      case 'shadow-evaluated':
      case 'automatic-declined': {
        const tracked = this.byId.get(entry.id);
        if (tracked?.state !== 'pending' || tracked.shadow !== undefined || tracked.declined) {
          return `${entry.type} the request ${entry.id}, not pending or evaluated already`;
        }
        if (entry.type === 'shadow-evaluated') {
          const { eligible, reason, policyHash } = entry;
          tracked.shadow = { eligible, reason, policyHash };
          const { action } = tracked.request;
          if (reason === 'volume' && !this.shadowTrips.has(action)) {
            this.shadowTrips.set(action, { why: `more requests of ${action} than it takes`, at });
          }
        } else {
          tracked.declined = entry.reason;
        }
        return null;
      }
      case 'tripped':
        this.trip = { why: entry.why, at, ...(entry.by === undefined ? {} : { by: entry.by }) };
        return null;
      case 'rearmed':
        // A rearm of the shadow's breakers alone leaves the failures of the automatic approvals
        // counted: what a shadow evaluated never brings the automatic mode's trip further off.
        if (this.trip !== null) this.automaticFailures.clear();
        this.trip = null;
        this.shadowTrips.clear();
        return null;
      case 'expired': {
        const tracked = this.byId.get(entry.id);
        if (tracked?.state !== 'pending') return `expired the request ${entry.id}, not pending`;
        tracked.state = 'expired';
        tracked.decidedAt = at;
        return null;
      }
      case 'applied':
      case 'failed': {
        const tracked = this.byId.get(entry.id);
        if (tracked?.state !== 'approved' && tracked?.state !== 'unknown') {
          return `${entry.type} the request ${entry.id}, not approved`;
        }
        tracked.state = entry.type;
        if (tracked.authorization !== undefined) {
          const { action } = tracked.request;
          this.automaticFailures.set(
            action,
            entry.type === 'failed' ? this.failuresInARow(action) + 1 : 0,
          );
        }
        return null;
      }
      case 'reverted':
      case 'ended':
      case 'lost': {
        const tracked = this.byId.get(entry.id);
        // Lost is of a block read back once: a response of an outcome not known that the firewall
        // does not hold failed.
        if (
          tracked === undefined ||
          !isResponse(tracked) ||
          (entry.type === 'lost' && tracked.state !== 'applied')
        ) {
          return `${entry.type} the request ${entry.id}, not in force`;
        }
        tracked.state = entry.type;
        if (entry.type !== 'ended') tracked.endedAt = at;
        return null;
      }
      case 'undone': {
        const tracked = this.byId.get(entry.id);
        if (
          tracked === undefined ||
          tracked.endsAt === undefined ||
          isResponse(tracked) ||
          tracked.undoneAt !== undefined
        ) {
          return `undone the request ${entry.id}, not ended or undone already`;
        }
        tracked.undoneAt = at;
        return null;
      }
      case 'stopped':
        this.journalStopped = true;
        this.clear(at);
        // A resume does not rearm the automatic approvals: an administrator does, once the
        // emergency is understood.
        this.trip ??= { why: 'the emergency stop', at };
        return null;
      case 'resumed':
        this.journalStopped = false;
        return null;
      default:
        return null;
    }
  }

  // Ends every response in force at `at`, as the emergency stop removes their blocks.
  clear(at: number): void {
    for (const tracked of this.byId.values()) {
      if (inForce(tracked, at)) {
        tracked.state = 'cleared';
        tracked.endedAt = at;
      }
    }
  }

  // Whether the journal holds a stop no resumption followed.
  get stopped(): boolean {
    return this.journalStopped;
  }

  // Why the automatic approvals are suspended, or null.
  get tripped(): string | null {
    if (this.trip === null) return null;
    const { why, at, by } = this.trip;
    return `${why}, at ${new Date(at).toISOString()}${by === undefined ? '' : `, by ${by.user}`}`;
  }

  // Why the shadow of `action` tripped a breaker of its own, or null: the breaker's trip, which
  // holds every shadow as well, is `tripped`.
  shadowTripOf(action: BrokerAction): string | null {
    const trip = this.shadowTrips.get(action);
    return trip === undefined ? null : `${trip.why}, at ${new Date(trip.at).toISOString()}`;
  }

  // The responses of `action` the automatic policy approved that failed in a row, since the last
  // that was carried out or the last rearm of a breaker that held.
  failuresInARow(action: string): number {
    return this.automaticFailures.get(action) ?? 0;
  }

  // What the requests before `request` hold against the automatic policy: the approvals it made,
  // or in a shadow the evaluations it held eligible, which approved nothing.
  automaticLedger(request: BrokerRequest, policy: AutomaticPolicy, now: number): AutomaticLedger {
    const ofAction = this.ofAction(request);
    const counted = ofAction.filter((tracked) =>
      policy.shadow ? tracked.shadow?.eligible === true : tracked.authorization !== undefined,
    );
    // When each was approved, or would have been: in a shadow, as it was evaluated.
    const decided = (tracked: Tracked): number =>
      policy.shadow ? tracked.requestedAt : (tracked.decidedAt ?? tracked.requestedAt);
    const ofTarget = ofAction.filter((tracked) => sameTarget(tracked.request, request));
    return {
      lastHour: counted.filter((tracked) => decided(tracked) > now - HOUR_MS).length,
      active: counted.filter((tracked) =>
        policy.shadow
          ? now < tracked.requestedAt + tracked.request.seconds * 1000
          : inForce(tracked, now),
      ).length,
      inWindow:
        ofAction.filter(
          (tracked) => tracked.requestedAt > now - policy.breaker.windowSeconds * 1000,
        ).length + 1,
      // By when each response ended, or would have: a long one approved more than a day ago may
      // have ended only a moment ago.
      renewal: ofTarget.some(
        (tracked) =>
          (tracked.endsAt !== undefined && (endOf(tracked, now) ?? now) > now - DAY_MS) ||
          (policy.shadow &&
            tracked.shadow?.eligible === true &&
            tracked.requestedAt + tracked.request.seconds * 1000 > now - DAY_MS),
      ),
    };
  }

  // The requests evaluated in the shadow, decided or not.
  shadowed(): Tracked[] {
    return [...this.byId.values()].filter((tracked) => tracked.shadow !== undefined);
  }

  // The responses the automatic policy approved in the last hour, and those in force.
  automaticCounts(now: number): { lastHour: number; active: number } {
    const automatic = [...this.byId.values()].filter(
      (tracked) => tracked.authorization !== undefined,
    );
    return {
      lastHour: automatic.filter((tracked) => (tracked.decidedAt ?? 0) > now - HOUR_MS).length,
      active: automatic.filter((tracked) => inForce(tracked, now)).length,
    };
  }

  // The responses approved that have not ended in the journal, in force or past their end.
  responses(): Tracked[] {
    return [...this.byId.values()].filter(isResponse);
  }

  // The requests approved, in force or ended.
  approved(): Tracked[] {
    return [...this.byId.values()].filter((tracked) => tracked.endsAt !== undefined);
  }

  // The responses in force at `now`.
  inForce(now: number): Tracked[] {
    return [...this.byId.values()].filter((tracked) => inForce(tracked, now));
  }

  // The approvals whose outcome the journal does not hold: the broker stopped while it carried
  // them out, or did not learn the outcome in time.
  settleUnknown(): void {
    for (const tracked of this.byId.values()) {
      if (tracked.state === 'approved') tracked.state = 'unknown';
    }
  }

  get(id: string): Tracked | undefined {
    return this.byId.get(id);
  }

  // Whether a request was ever taken under `id`, forgotten since or not.
  wasTaken(id: string): boolean {
    return this.ids.has(id);
  }

  stateOf(tracked: Tracked, now: number): RequestState {
    return tracked.state === 'pending' && now > tracked.expiresAt ? 'expired' : tracked.state;
  }

  isConsumed(claims: AttestationClaims): boolean {
    return claims.observedAt <= this.lowWater || this.identities.has(attestationIdentity(claims));
  }

  private ofAction(request: BrokerRequest): Tracked[] {
    return [...this.byId.values()].filter((tracked) => tracked.request.action === request.action);
  }

  // Why a new request of the target of `request` is refused now, by what the requests before it
  // hold.
  requestRefusal(request: BrokerRequest, limits: ActionPolicy, now: number): BrokerRefusal | null {
    const ofAction = this.ofAction(request);
    const ofTarget = ofAction.filter((tracked) => sameTarget(tracked.request, request));
    // A request of the target waits, or its response is in force: a response is never extended.
    if (ofTarget.some((tracked) => endOf(tracked, now) === null)) return 'active';
    const lastEnd = Math.max(
      Number.NEGATIVE_INFINITY,
      ...ofTarget.map((tracked) => endOf(tracked, now) as number),
    );
    if (now < lastEnd + limits.cooldownSeconds * 1000) return 'cooldown';
    if (this.dailySeconds(ofTarget, now) + request.seconds > limits.maxSecondsPerTargetPerDay) {
      return 'daily';
    }
    const lastHour = ofAction.filter((tracked) => tracked.requestedAt > now - HOUR_MS).length;
    if (lastHour >= limits.perHour) return 'hourly';
    return null;
  }

  // Why the approval of `tracked` is refused now by the responses in force.
  approvalRefusal(tracked: Tracked, limits: ActionPolicy, now: number): BrokerRefusal | null {
    const others = this.ofAction(tracked.request).filter((other) => other !== tracked);
    const ofTarget = others.filter((other) => sameTarget(other.request, tracked.request));
    if (
      this.dailySeconds(ofTarget, now) + tracked.request.seconds >
      limits.maxSecondsPerTargetPerDay
    ) {
      return 'daily';
    }
    if (others.filter((other) => inForce(other, now)).length >= limits.maxActive) {
      return 'max-active';
    }
    return null;
  }

  // The seconds of the responses of `tracked` approved in the last day.
  private dailySeconds(tracked: readonly Tracked[], now: number): number {
    return tracked
      .filter((other) => other.endsAt !== undefined && (other.decidedAt ?? 0) > now - DAY_MS)
      .reduce((sum, other) => sum + other.request.seconds, 0);
  }

  // The requests pending whose evidence grew too old, which the journal does not say yet.
  lapsed(now: number): Tracked[] {
    return [...this.byId.values()].filter(
      (tracked) => tracked.state === 'pending' && now > tracked.expiresAt,
    );
  }

  pending(now: number): Tracked[] {
    return [...this.byId.values()].filter((tracked) => this.stateOf(tracked, now) === 'pending');
  }

  counts(now: number): { pending: number; active: number; lastHour: number; held: number } {
    const all = [...this.byId.values()];
    return {
      pending: this.pending(now).length,
      active: all.filter((tracked) => inForce(tracked, now)).length,
      lastHour: all.filter((tracked) => tracked.requestedAt > now - HOUR_MS).length,
      held: all.length,
    };
  }

  // Forgets the requests past the horizon: none of them counts against a limit any more, and the
  // observations they consumed are too old for any action to take. One whose response the host
  // may still hold, by `held`, is kept whatever its age, and one read back undone for the horizon
  // past that: a client following it is told it undone, and never that the broker no longer knows
  // it while its effect may stand.
  prune(now: number, held: (tracked: Tracked) => boolean = () => false): void {
    for (const [id, tracked] of this.byId) {
      const end = endOf(tracked, now);
      // One the shadow held eligible counts against a renewal a day past the end its response
      // would have had, which may come after the request ended.
      const simulated =
        tracked.shadow?.eligible === true
          ? tracked.requestedAt + tracked.request.seconds * 1000
          : Number.NEGATIVE_INFINITY;
      const undone = tracked.undoneAt ?? Number.NEGATIVE_INFINITY;
      if (end === null || now - Math.max(end, simulated, undone) <= this.horizonMs) continue;
      if (held(tracked)) continue;
      this.byId.delete(id);
      this.identities.delete(attestationIdentity(tracked.claims));
      this.lowWater = Math.max(this.lowWater, tracked.claims.observedAt);
    }
  }
}

// The horizon of a policy's actions: a day, the longest cooldown, and the margin for clocks ahead.
// The longest age of an observation an action takes is at most a day.
export const horizonOf = (actions: readonly ActionPolicy[]): number =>
  DAY_MS + Math.max(0, ...actions.map((action) => action.cooldownSeconds * 1000)) + MAX_AHEAD_MS;
