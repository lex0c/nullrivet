import { MAX_AHEAD_MS } from './authorization.ts';
import { type AttestationClaims, attestationIdentity, readClaims } from './evidence.ts';
import type { JournalRecord, Party } from './journal.ts';
import type { ActionPolicy } from './policy.ts';
import type { BrokerRefusal, BrokerRequest, RequestState } from './protocol.ts';

// The requests the broker took, rebuilt from its journal when it starts and kept as it writes:
// what each became, the observations they consumed, and what counts against the policy's limits.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface Tracked {
  request: BrokerRequest;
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
  by?: Party;
  // When the response carried out ends.
  endsAt?: number;
  // When a response stopped being in force before its end: reverted, cleared by a stop, or lost.
  endedAt?: number;
}

// Whether a response was approved and has not ended in the journal: carried out, of an outcome
// not known, or being carried out.
export const isResponse = (tracked: Tracked): boolean =>
  tracked.state === 'approved' || tracked.state === 'applied' || tracked.state === 'unknown';

// A response that may be in force: approved, carried out, or of an outcome not known.
const inForce = (tracked: Tracked, now: number): boolean =>
  isResponse(tracked) && now < (tracked.endsAt ?? 0);

// When a request stopped holding its address: its response's end, its denial or failure, or its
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

  // `horizonMs`: how long after it stopped holding its address a request is kept, past every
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
        tracked.by = entry.by;
        if (entry.type === 'approved') tracked.endsAt = entry.endsAt;
        return null;
      }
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
        if (entry.type === 'reverted') tracked.by = entry.by;
        return null;
      }
      case 'stopped':
        this.journalStopped = true;
        this.clear(at);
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

  // The responses approved that have not ended in the journal, in force or past their end.
  responses(): Tracked[] {
    return [...this.byId.values()].filter(isResponse);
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

  // Why a new request of `request.address` is refused now, by what the requests before it hold.
  requestRefusal(request: BrokerRequest, limits: ActionPolicy, now: number): BrokerRefusal | null {
    const ofAction = this.ofAction(request);
    const ofAddress = ofAction.filter((tracked) => tracked.request.address === request.address);
    // A request of the address waits, or its response is in force: a response is never extended.
    if (ofAddress.some((tracked) => endOf(tracked, now) === null)) return 'active';
    const lastEnd = Math.max(
      Number.NEGATIVE_INFINITY,
      ...ofAddress.map((tracked) => endOf(tracked, now) as number),
    );
    if (now < lastEnd + limits.cooldownSeconds * 1000) return 'cooldown';
    if (
      this.dailySeconds(ofAddress, now) + request.seconds >
      limits.maxBlockedSecondsPerAddressPerDay
    ) {
      return 'daily';
    }
    const lastHour = ofAction.filter((tracked) => tracked.requestedAt > now - HOUR_MS).length;
    if (lastHour >= limits.perHour) return 'hourly';
    return null;
  }

  // Why the approval of `tracked` is refused now by the responses in force.
  approvalRefusal(tracked: Tracked, limits: ActionPolicy, now: number): BrokerRefusal | null {
    const others = this.ofAction(tracked.request).filter((other) => other !== tracked);
    const ofAddress = others.filter((other) => other.request.address === tracked.request.address);
    if (
      this.dailySeconds(ofAddress, now) + tracked.request.seconds >
      limits.maxBlockedSecondsPerAddressPerDay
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
  // observations they consumed are too old for any action to take.
  prune(now: number): void {
    for (const [id, tracked] of this.byId) {
      const end = endOf(tracked, now);
      if (end === null || now - end <= this.horizonMs) continue;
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
