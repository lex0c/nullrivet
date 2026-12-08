import { errorMessage } from '../errors.ts';
import {
  endsWithin,
  type FirewallBlock,
  type FirewallReading,
  holdsNone,
  OutcomeUnknown,
  type ResponseAdapter,
} from './adapters/adapter.ts';
import { authorizeEvidence, isPrivate, isProtected, MAX_AHEAD_MS } from './authorization.ts';
import { type AutomaticReason, evaluateAutomatic } from './automatic.ts';
import type { AttestationClaims } from './evidence.ts';
import type { HostView } from './host.ts';
import {
  type Authorization,
  clearStop,
  isStopped,
  type JournalEntry,
  type OpenedJournal,
  type Party,
  readStop,
  writeStop,
} from './journal.ts';
import { horizonOf, RequestBook, type Tracked } from './limits.ts';
import type { ActionPolicy, AutomaticPolicy, BrokerPolicy } from './policy.ts';
import {
  type BrokerRefusal,
  type BrokerRequest,
  REQUEST_ID,
  type RequestAnswer,
  readRequest,
  readStateQuery,
  sameRequest,
} from './protocol.ts';

// The broker's decisions. A client asks for a response on the evidence of a producer it does not
// hold the key of; the broker checks the request against its own policy and the requests before
// it, writes it to the journal and leaves it pending. An administrator approves it, and the broker
// checks it again as it stands then, reads the firewall, writes the approval, and only then
// carries the response out. Every operation runs one after the other; the emergency stop holds
// from the moment it is asked, and the operation under way ends first. The firewall is read back
// when the broker starts, at every approval, and every 30 seconds, and what it holds is held
// against the journal: a block is never added again by a reading, only removed.

export type { ResponseAdapter } from './adapters/adapter.ts';

export interface EngineDeps {
  policy: BrokerPolicy;
  opened: OpenedJournal;
  stopPath: string;
  adapter: ResponseAdapter;
  host: () => HostView;
  // The system's clock, in milliseconds since the epoch, by which the evidence is dated.
  now: () => number;
  // A clock in milliseconds that no change of the system's clock moves, by which the broker's own
  // time runs between its start and its stop.
  monotonic: () => number;
  // The broker's log, journald's when it runs as a unit: what it refused, and why.
  log: (line: string) => void;
  // How long the adapter has to answer before its outcome counts as not known. The nftables
  // adapter ends its own process sooner; this holds an adapter that would not.
  adapterTimeoutMs?: number;
  // Called once the blocks of a stop that neither its file nor the journal could hold were read
  // back removed: the broker then exits, as no restart of its unit may end the stop.
  halt?: (why: string) => void;
}

export interface PendingView {
  id: string;
  client: string;
  action: string;
  address: string;
  seconds: number;
  rule: string;
  session: string;
  finding: number;
  issuer: string;
  detection: string;
  severity: string;
  observedAt: string;
  requestedAt: string;
  expiresAt: string;
  // The model's reason, as the client sent it.
  rationale: string;
  // Why the automatic policy did not approve it, when the client allowed it to. What its shadow
  // held of a request is not shown until an administrator decides it.
  declined?: AutomaticReason;
}

export interface ActiveView {
  id: string;
  action: string;
  address: string;
  seconds: number;
  // Applied, or approved without a known outcome.
  state: string;
  // The administrator who approved it, or null when the automatic policy did.
  approvedBy: string | null;
  authorization: Authorization | null;
  approvedAt: string;
  endsAt: string;
  // Whether the last reading of the firewall held its block, or null when there is no firewall to
  // read, as with the dry run, or it could not be read.
  held: boolean | null;
  // The packets its block dropped, as the last reading counted them, or null when it was not read
  // holding it. Carried out and in place, a block may drop none: the address may not send again,
  // and a block that drops traffic does not tell that the incident is contained.
  dropped: number | null;
}

// A block the firewall holds that no response in force of the journal accounts for.
export interface UnaccountedView {
  address: string;
  // The request its comment names, or null.
  id: string | null;
  // Seconds until the kernel removes it, or null when it has no timeout.
  endsIn: number | null;
  why: string;
}

export interface StatusView {
  stopped: boolean;
  // Why the stop file could not be written, the journal holding the stop alone, or null.
  stopProblem: string | null;
  // Why the broker takes no request, or null.
  problem: string | null;
  // How far the system's clock moved from the broker's, which keeps it from taking requests, or
  // null.
  clock: string | null;
  adapter: string;
  // Why the firewall is not as the broker expects it, which keeps it from approving, or null.
  firewall: string | null;
  // When the firewall was last read back, or null.
  readAt: string | null;
  pending: number;
  active: number;
  lastHour: number;
  automatic: {
    // How each action is decided: by an administrator, by one with the automatic policy evaluated
    // in its shadow, or by the automatic policy.
    modes: Record<string, 'approval' | 'shadow' | 'automatic'>;
    // Why the automatic approvals are suspended, or null.
    tripped: string | null;
    // Responses the automatic policy approved in the last hour, and those in force.
    lastHour: number;
    active: number;
    // By action with an automatic policy, its responses the policy approved that failed in a row.
    failuresInARow: Record<string, number>;
  };
}

// What the shadow of the automatic policy held of the requests an administrator decided, beside
// the decision: a measure of the policy before it approves anything, not a verdict, since an
// administrator's decision is no ground truth either.
export interface ShadowView {
  // Why the breaker would hold in the automatic mode, or null.
  tripped: string | null;
  // The policy the broker runs first, then the others it still holds evaluations of, the latest
  // evaluated first: a policy changed is measured apart from the one before it.
  policies: ShadowPolicyView[];
}

// The evaluations of one version of the policy, named by the SHA-256 of its text.
export interface ShadowPolicyView {
  policyHash: string;
  // Whether it is the policy the broker runs.
  current: boolean;
  // When the first and the last request it evaluated were taken, or null when it evaluated none.
  first: string | null;
  last: string | null;
  // Eligible and approved, or declined and denied.
  agreed: number;
  // Eligible, and denied: a response the automatic mode would have carried out.
  eligibleDenied: number;
  // Declined, and approved: the policy may be narrower than the administrators.
  declinedApproved: number;
  // Lapsed before an administrator decided: no measure.
  lapsed: number;
  // Evaluated and still waiting, whose evaluation is not shown.
  pending: number;
  divergent: {
    id: string;
    address: string;
    issuer: string;
    detection: string;
    eligible: boolean;
    reason: AutomaticReason;
    decision: string;
    by: string | null;
  }[];
}

export type AdminAnswer =
  | {
      v: 1;
      ok: true;
      request?: RequestAnswer;
      status?: StatusView;
      pending?: PendingView[];
      active?: { responses: ActiveView[]; unaccounted: UnaccountedView[]; readAt: string | null };
      reconciled?: { changes: string[]; firewall: string | null };
      shadow?: ShadowView;
    }
  | { v: 1; ok: false; refusal?: BrokerRefusal; error: string };

const ADAPTER_TIMEOUT_MS = 30_000;

// The operations that may wait at once, of the clients and of the administrators apart: a client
// that closes its connections and asks again cannot queue more, nor hold the administrators'
// operations back by refusing them room.
export const MAX_WAITING = { client: 64, admin: 16 } as const;

// How far from its response's end a block may be read back gone, or still there, and be taken as
// ended by the kernel: its timeout is given when nft starts, nft has up to 10 seconds to add it,
// and nft lists the time left to the second.
export const END_MARGIN_MS = 15_000;

const BUSY = 'a process of the adapter that did not end in time may still change the firewall';

const HALTED =
  'the broker removed the blocks and exits, and its unit does not start it again, as a restart would end the stop';

const iso = (time: number): string => new Date(time).toISOString();

// The id a line names, when it is one, for the answer to a request refused before it was read.
const idOf = (value: unknown): string | undefined => {
  const named = (value as { id?: unknown } | null)?.id;
  return typeof named === 'string' && REQUEST_ID.test(named) ? named : undefined;
};

// What a journal of another adapter holds, for the reason the broker takes no request on it.
const OTHER_ADAPTER: Record<string, string> = {
  'dry-run':
    'its responses changed nothing on the host: move it aside, which needs no wait, to start the nftables adapter on a new journal',
  nftables:
    'its blocks may still be in force, and the dry run cannot read them back: start the nftables adapter again, or move the journal aside once they have ended',
};

export class ResponseEngine {
  private readonly book: RequestBook;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly waiting = { client: 0, admin: 0 };
  // Why the broker takes no request and approves none: its journal is broken or tells a story it
  // cannot follow. Null when it takes them.
  private problem: string | null;
  // A stop asked in this run, which holds whether or not its file was written.
  private stoppedHere = false;
  // Counts the stops asked, so that a resume asked before a stop cannot end it.
  private stopGeneration = 0;
  // An administrator's trip asked in this run, which holds from the moment it is asked, before its
  // entry is written and before the operations already waiting run; null once the journal holds a
  // trip.
  private tripHere: { why: string; at: number; by: Party } | null = null;
  // Counts the trips asked, so that a rearm asked before a trip cannot end it.
  private tripGeneration = 0;
  // The journal entry and answer of the trips asked while one waits to be written.
  private tripNote: Promise<AdminAnswer> | null = null;
  // The journal entry and answer of the stops asked while one waits to be written.
  private stopNote: Promise<AdminAnswer> | null = null;
  private stopProblem: string | null = null;
  private clockProblem: string | null = null;
  // Why the firewall is not as the broker expects it: its table differs from root's, it holds
  // blocks the journal does not account for, it cannot be read, or a process of the adapter may
  // still change it. The broker approves nothing while it holds.
  private firewallProblem: string | null = null;
  private unaccounted: UnaccountedView[] = [];
  // `settled` says no process of the adapter given up on was running when the firewall was read:
  // one that was may have changed it after the reading.
  private lastReading:
    | ({ at: number; seq: number; settled: boolean } & Pick<
        FirewallReading,
        'blocks' | 'others' | 'problem' | 'missing'
      >)
    | null = null;
  // The readings of the firewall this run took, and how many it had taken when it last ended a
  // response by a revert or a stop: a reading taken before, even in the same millisecond, may
  // still hold its block.
  private readings = 0;
  private endedAtReading = 0;
  // Whether the adapter has no firewall to read, as the dry run: it removes no block.
  private firewallless = false;
  // Why the last reading of the firewall failed, or null: its blocks are then not known, and not
  // taken as none.
  private readFailure: string | null = null;
  // Calls of the adapter given up on before they ended, which may still change the firewall.
  private abandoned = 0;
  // Whether the broker ended itself on a stop this run alone holds.
  private halted = false;
  // Whether the broker is closing: an operation that had not begun then is not carried out, as its
  // connection is closed already.
  private closing = false;
  // Where the broker's time began: the system's clock when it started, or the latest time the
  // journal holds when that is later, and the monotonic clock then.
  private readonly origin: { time: number; monotonic: number };

  constructor(private readonly deps: EngineDeps) {
    this.book = new RequestBook(horizonOf(Object.values(deps.policy.actions) as ActionPolicy[]));
    const { records } = deps.opened;
    let problem = deps.opened.journal.problem();
    const first = records[0]?.entry;
    let other: string | null = null;
    if (first !== undefined && first.type !== 'opened') {
      other = 'the journal does not begin by naming its adapter';
    } else if (first?.type === 'opened' && first.adapter !== deps.adapter.name) {
      other = `the journal was written with the ${first.adapter} adapter, and the broker runs the ${deps.adapter.name} adapter: ${OTHER_ADAPTER[first.adapter]}`;
    }
    // A broken journal's entries before the break are taken, the stop among them; those of a
    // journal of another adapter are not, as they tell of another firewall.
    if (other !== null) problem = other;
    else {
      for (const record of records) {
        const broken = this.book.take(record);
        if (broken !== null) {
          problem = `the journal at entry ${record.seq}: ${broken}`;
          break;
        }
      }
    }
    this.book.settleUnknown();
    // Taken over every entry, not the last alone, so that no order of the entries' times can set
    // the broker's time back.
    const latest = records.reduce(
      (time, record) => Math.max(time, record.at),
      Number.NEGATIVE_INFINITY,
    );
    this.origin = { time: Math.max(deps.now(), latest), monotonic: deps.monotonic() };
    this.problem = problem;
    if (deps.opened.repaired !== null) deps.log(deps.opened.repaired);
    if (problem === null && records.length === 0) {
      try {
        deps.opened.journal.append({ type: 'opened', adapter: deps.adapter.name }, this.now());
      } catch (error) {
        this.journalFailed(error);
      }
    } else if (problem !== null) {
      deps.log(`the broker takes no request: ${problem}`);
    }
    this.book.prune(this.now());
  }

  // The broker's time. It runs by the monotonic clock from where it began, so that a system clock
  // set back cannot make a lapsed request pending again or count a window twice, and one set
  // forward cannot end a cooldown, a day's count or a response in force early. The evidence is
  // dated by the system's clock: when that moves more than a minute from the broker's, as by a
  // step or a suspension of the host, one of the two is wrong, and the broker takes no request and
  // approves none until it is restarted once the system's clock is right.
  private now(): number {
    const now = this.origin.time + (this.deps.monotonic() - this.origin.monotonic);
    const apart = this.deps.now() - now;
    const problem =
      Math.abs(apart) <= MAX_AHEAD_MS
        ? null
        : `the system clock is ${Math.round(Math.abs(apart) / 1000)} seconds ${apart > 0 ? 'ahead of' : 'behind'} the broker's`;
    if ((problem === null) !== (this.clockProblem === null)) {
      this.deps.log(
        problem === null
          ? "the system clock agrees with the broker's again"
          : `the broker takes no request: ${problem}; restart it once the system clock is right`,
      );
    }
    this.clockProblem = problem;
    return now;
  }

  private isStopped(): boolean {
    return this.stoppedHere || this.book.stopped || isStopped(this.deps.stopPath);
  }

  // Whether the stop is held by this run alone, neither its file nor the journal holding it: a
  // restart would end it.
  private stopHeldHereAlone(): boolean {
    return this.stoppedHere && !this.book.stopped && !isStopped(this.deps.stopPath);
  }

  // Whether a call of the adapter may still change the firewall.
  private busy(): boolean {
    return this.abandoned > 0 || this.deps.adapter.busy();
  }

  // Runs `work` once every operation before it ended.
  private serial<T>(work: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // Runs `work` as `serial` does, when the operations of its side waiting leave it room, or
  // answers `busy` at once, with why. Once the broker is closing, it answers `busy` in place of
  // `work`.
  private admitted<T>(
    side: 'client' | 'admin',
    work: () => Promise<T> | T,
    busy: (why: string) => T,
  ): Promise<T> {
    if (this.waiting[side] >= MAX_WAITING[side]) {
      return Promise.resolve(
        busy(
          `${MAX_WAITING[side]} operations of ${side === 'client' ? 'clients' : 'administrators'} wait already`,
        ),
      );
    }
    this.waiting[side] += 1;
    return this.serial(async () => {
      try {
        if (this.closing) return busy('the broker is stopping');
        return await work();
      } finally {
        this.waiting[side] -= 1;
      }
    });
  }

  // A call of the adapter, given up on when it does not end within the engine's time: its outcome
  // is then not known, and the firewall is not read as settled until the call ends.
  private async bounded<T>(call: Promise<T>): Promise<T> {
    const ms = this.deps.adapterTimeoutMs ?? ADAPTER_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abandoned = false;
    try {
      return await Promise.race([
        call,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abandoned = true;
            this.abandoned += 1;
            call.then(
              () => {
                this.abandoned -= 1;
              },
              () => {
                this.abandoned -= 1;
              },
            );
            reject(
              new OutcomeUnknown(
                `the ${this.deps.adapter.name} adapter did not answer in ${ms / 1000} seconds`,
              ),
            );
          }, ms);
        }),
      ]);
    } finally {
      if (!abandoned) clearTimeout(timer);
    }
  }

  // Writes the expiry of each request that lapsed while it waited: the journal then holds it as
  // ended, whatever clock a later run starts with.
  private expire(now: number): void {
    if (this.problem !== null) return;
    for (const tracked of this.book.lapsed(now)) {
      try {
        this.book.take(
          this.deps.opened.journal.append({ type: 'expired', id: tracked.request.id }, now),
        );
      } catch (error) {
        this.deps.log(
          `the expiry of ${tracked.request.id} could not be written: ${this.journalFailed(error)}`,
        );
        return;
      }
      this.deps.log(`expired without a decision: ${tracked.request.id}`);
    }
  }

  // Reads the firewall back when the broker starts, before it serves.
  start(): Promise<void> {
    return this.serial(async () => {
      this.tripOnStart(this.now());
      await this.reconcile();
    });
  }

  // Trips the breaker on what the journal holds that would have tripped it before the broker
  // ended: a response the automatic policy approved whose outcome the journal does not hold, as one
  // the broker ended while carrying out, or failures in a row whose trip was not written. Made
  // before the reading settles the outcome, which tells nothing of why it was not known.
  private tripOnStart(now: number): void {
    // A journal that takes no entry cannot hold the trip; the broker takes no request meanwhile.
    if (this.problem !== null) return;
    const unknown = this.book
      .responses()
      .find((tracked) => tracked.state === 'unknown' && tracked.authorization !== undefined);
    if (unknown !== undefined) {
      this.tripBreaker(
        `the outcome of the automatic response ${unknown.request.id} was not known`,
        now,
      );
    }
    for (const [action, limits] of Object.entries(this.deps.policy.actions)) {
      this.tripOnFailures(action, limits.automatic, now);
    }
  }

  // Keeps the broker's view of time, of lapsed requests and of the firewall current between
  // operations.
  tick(): Promise<void> {
    return this.serial(async () => {
      if (this.closing) return;
      this.expire(this.now());
      if (!this.stopHeldHereAlone()) {
        await this.reconcile();
        return;
      }
      if ((await this.clearFirewall()) === null) this.haltOnStop();
    });
  }

  private answerOf(tracked: Tracked, now: number): RequestAnswer {
    const state = this.book.stateOf(tracked, now);
    return {
      v: 1,
      id: tracked.request.id,
      state,
      ...(state === 'pending' ? { expiresAt: iso(tracked.expiresAt) } : {}),
      ...(tracked.endsAt === undefined ? {} : { endsAt: iso(tracked.endsAt) }),
      ...(state === 'reverted' || state === 'cleared' ? { removed: this.removed(tracked) } : {}),
      ...(tracked.authorization === undefined ? {} : { authorization: 'automatic' as const }),
    };
  }

  // Whether the block of a response a revert or a stop ended was read back removed: by a reading
  // of the firewall taken since it ended, which holds none of it, in a table as root makes it, or
  // no table, while no process of the adapter may still add it back. Its end in the journal is the
  // decision; until a reading shows it, the block may still drop. One ended before this run is
  // read back by its first reading. An adapter with no firewall removes nothing.
  private removed(tracked: Tracked): boolean {
    return this.unremovedWhy(tracked) === null;
  }

  // Why the block of a response a revert or a stop ended is not read back removed, or null.
  private unremovedWhy(tracked: Tracked): string | null {
    if (this.busy()) return BUSY;
    if (this.firewallless) return null;
    if (this.readFailure !== null) return `the firewall cannot be read back: ${this.readFailure}`;
    const reading = this.lastReading;
    if (reading === null || reading.seq <= this.endedAtReading) {
      return 'the firewall was not read back since';
    }
    if (!reading.settled) {
      return 'the firewall was last read while a process of the adapter could still change it';
    }
    if (holdsNone(reading, { id: tracked.request.id, address: tracked.request.address })) {
      return null;
    }
    return (
      reading.problem ??
      'the firewall was read back holding it, or an element the broker cannot read'
    );
  }

  private refuse(id: string | undefined, refusal: BrokerRefusal, why: string): RequestAnswer {
    this.deps.log(`refused ${why}: ${refusal}`);
    return {
      v: 1,
      ...(id === undefined ? {} : { id }),
      state: 'refused',
      refusal,
    };
  }

  // Takes a request of `client`, as its connection wrote it.
  request(client: Party, value: unknown): Promise<RequestAnswer> {
    return this.admitted(
      'client',
      () => this.takeRequest(client, value),
      (why) => this.refuse(idOf(value), 'busy', `a request of ${client.user}: ${why}`),
    );
  }

  // What became of a request `client` made, as the client follows it: answered at once from what
  // the broker holds, and never taken as a request. A request the broker does not know, or one of
  // another client, is not known.
  state(client: Party, value: unknown): RequestAnswer {
    const read = readStateQuery(value);
    if (!read.ok) {
      return this.refuse(idOf(value), 'malformed', `a question of ${client.user}: ${read.error}`);
    }
    const { id } = read.value;
    const known = this.book.get(id);
    if (known === undefined || known.client.uid !== client.uid) {
      return this.refuse(id, 'not-known', `a question of ${client.user} about ${id}`);
    }
    return this.answerOf(known, this.now());
  }

  private async takeRequest(client: Party, value: unknown): Promise<RequestAnswer> {
    let now = this.now();
    this.expire(now);
    this.book.prune(now);
    const read = readRequest(value);
    if (!read.ok) {
      return this.refuse(idOf(value), 'malformed', `a request of ${client.user}: ${read.error}`);
    }
    const request = read.value;
    const why = `the request ${request.id} of ${client.user} for ${request.address}`;
    const known = this.book.get(request.id);
    if (known !== undefined) {
      // A request sent again, as by a client that lost the answer or follows what became of it, is
      // answered with its state.
      return sameRequest(known.request, request) && known.client.uid === client.uid
        ? this.answerOf(known, now)
        : this.refuse(request.id, 'id-reused', why);
    }
    // The id of a request forgotten since names that request still, in the journal.
    if (this.book.wasTaken(request.id)) return this.refuse(request.id, 'id-reused', why);
    if (this.isStopped()) return this.refuse(request.id, 'stopped', why);
    if (this.problem !== null) return this.refuse(request.id, 'journal', why);
    if (this.clockProblem !== null) return this.refuse(request.id, 'clock', why);
    const limits = this.deps.policy.actions[request.action];
    if (limits === undefined) return this.refuse(request.id, 'action', why);
    let checked = this.checkRequest(request, limits, now);
    if (!checked.ok) return this.refuse(request.id, checked.refusal, why);
    // What the automatic policy holds of it: in the automatic mode, when the client allows it,
    // whether it is approved now; in the approval mode's shadow, what the automatic mode would
    // have done. The effective mode is the narrower of the client's and the broker's.
    const automatic = limits.automatic;
    const evaluated =
      automatic !== undefined && (limits.mode === 'approval' || request.mode === 'automatic');
    if (evaluated) {
      // The firewall as an approval reads it, so that the automatic policy approves nothing the
      // broker would refuse an administrator at that moment. It is read only for a request that
      // passed every other check, so that requests the broker refuses run no nft; those checks are
      // made again after it, as time passed and the reading may have ended responses.
      await this.reconcile();
      now = this.now();
      if (this.isStopped()) return this.refuse(request.id, 'stopped', why);
      if (this.problem !== null) return this.refuse(request.id, 'journal', why);
      if (this.clockProblem !== null) return this.refuse(request.id, 'clock', why);
      checked = this.checkRequest(request, limits, now);
      if (!checked.ok) return this.refuse(request.id, checked.refusal, why);
    }
    const { claims } = checked;
    let reason: AutomaticReason | null = null;
    if (automatic !== undefined) {
      reason = evaluated ? this.evaluate(request, claims, limits, automatic, now) : 'client';
      if (limits.mode === 'automatic' && reason === 'volume') {
        this.tripBreaker(
          `more than ${automatic.breaker.maxRequests} requests in ${automatic.breaker.windowSeconds} seconds`,
          now,
        );
      }
      if (
        limits.mode === 'automatic' &&
        reason !== 'policy-satisfied' &&
        reason !== 'client' &&
        automatic.fallback === 'refuse'
      ) {
        return this.refuse(
          request.id,
          'automatic',
          `${why}, which the automatic policy declines: ${reason}`,
        );
      }
    }
    const expiresAt = claims.observedAt + limits.maxEventAgeSeconds * 1000;
    try {
      const record = this.deps.opened.journal.append(
        { type: 'requested', client, request, expiresAt },
        now,
      );
      this.book.take(record);
    } catch (error) {
      return this.refuse(request.id, 'journal', `${why}: ${this.journalFailed(error)}`);
    }
    // Taken, the request is pending whatever follows: an entry that cannot be written after it
    // stops the broker, and leaves the request as the journal holds it.
    const tracked = this.book.get(request.id) as Tracked;
    if (automatic !== undefined && reason !== null) {
      const { hash } = this.deps.policy;
      if (limits.mode === 'approval') {
        // Written before an administrator can see the request, and never shown to one before the
        // decision.
        this.note(
          {
            type: 'shadow-evaluated',
            id: request.id,
            eligible: reason === 'policy-satisfied',
            reason,
            policyHash: hash,
          },
          now,
        );
      } else if (reason === 'policy-satisfied') {
        return this.approveAutomatically(tracked, claims, now, why);
      } else {
        this.note({ type: 'automatic-declined', id: request.id, reason, policyHash: hash }, now);
      }
    }
    this.deps.log(
      `pending ${why} of ${request.seconds} seconds, until ${iso(expiresAt)}${
        reason !== null && limits.mode === 'automatic'
          ? `; the automatic policy declines it: ${reason}`
          : ''
      }`,
    );
    return this.answerOf(tracked, now);
  }

  // The checks of a request at `now` that need no reading of the firewall.
  private checkRequest(
    request: BrokerRequest,
    limits: ActionPolicy,
    now: number,
  ): { ok: true; claims: AttestationClaims } | { ok: false; refusal: BrokerRefusal } {
    if (request.seconds > limits.maxSeconds) return { ok: false, refusal: 'seconds' };
    const evidence = authorizeEvidence(request, this.deps.policy, limits, now);
    if (!evidence.ok) return evidence;
    if (this.book.isConsumed(evidence.claims)) return { ok: false, refusal: 'consumed' };
    const refusal =
      this.protection(request, limits) ?? this.book.requestRefusal(request, limits, now);
    return refusal === null ? evidence : { ok: false, refusal };
  }

  // What the automatic policy holds of `request` now, by the one evaluation of the automatic mode
  // and its shadow.
  private evaluate(
    request: BrokerRequest,
    claims: AttestationClaims,
    limits: ActionPolicy,
    automatic: NonNullable<ActionPolicy['automatic']>,
    now: number,
  ): AutomaticReason {
    const inForce = this.book
      .inForce(now)
      .filter((tracked) => tracked.request.action === request.action).length;
    return evaluateAutomatic({
      request,
      claims,
      policy: automatic,
      ledger: this.book.automaticLedger(request, automatic, now),
      unhealthy: this.firewallProblem,
      tripped: (automatic.shadow ? this.book.shadowTripped : this.book.tripped) ?? this.tripAsked(),
      actionFull: inForce >= limits.maxActive,
      now,
    });
  }

  // Approves `tracked` on the automatic policy, as an administrator's approval is written, with the
  // policy that made it in place of the administrator, and carries it out.
  private async approveAutomatically(
    tracked: Tracked,
    claims: AttestationClaims,
    now: number,
    why: string,
  ): Promise<RequestAnswer> {
    const { id } = tracked.request;
    const endsAt = now + tracked.request.seconds * 1000;
    const authorization: Authorization = {
      mode: 'automatic',
      policyHash: this.deps.policy.hash,
      issuer: claims.issuer,
      rule: claims.rule,
    };
    if (!this.note({ type: 'approved', id, authorization, endsAt }, now)) {
      return this.answerOf(tracked, now);
    }
    this.deps.log(
      `approved automatically: ${why} until ${iso(endsAt)}, on ${claims.issuer}'s detection ${claims.rule}, by the policy ${this.deps.policy.hash}`,
    );
    await this.carryOut(tracked, endsAt);
    // Still unknown, as when the journal could not take its outcome.
    if (tracked.state === 'unknown') {
      this.tripBreaker(`the outcome of the automatic response ${id} was not known`, this.now());
    }
    return this.answerOf(tracked, this.now());
  }

  // Suspends the automatic approvals until an administrator rearms them. Written once: a trip that
  // holds already keeps its first cause.
  private tripBreaker(why: string, now: number, by?: Party): void {
    if (this.book.tripped !== null) return;
    if (this.note({ type: 'tripped', why, ...(by === undefined ? {} : { by }) }, now)) {
      this.deps.log(`the automatic approvals are suspended: ${why}`);
    }
  }

  // Stops the broker on an entry the journal could not write, and gives what failed. The journal
  // tells whether the failure was recorded for the broker's next start.
  private journalFailed(error: unknown): string {
    this.problem = this.deps.opened.journal.problem() ?? `the journal: ${errorMessage(error)}`;
    this.deps.log(`the broker takes no request: ${this.problem}`);
    return errorMessage(error);
  }

  // Writes `entry` of a response and takes it, or stops the broker when it cannot be written.
  private note(entry: JournalEntry, now: number): boolean {
    try {
      this.book.take(this.deps.opened.journal.append(entry, now));
    } catch (error) {
      this.deps.log(`the ${entry.type} entry could not be written: ${this.journalFailed(error)}`);
      return false;
    }
    if (entry.type === 'failed') {
      const tracked = this.book.get(entry.id);
      if (tracked?.authorization !== undefined) {
        const { action } = tracked.request;
        this.tripOnFailures(action, this.deps.policy.actions[action]?.automatic, now);
      }
    }
    return true;
  }

  // Trips the breaker once the responses of `action` the automatic policy approved fail as many
  // times in a row as its policy takes: an adapter that fails each time is no ground to go on
  // approving. The trip suspends the automatic approvals of every action.
  private tripOnFailures(
    action: string,
    automatic: AutomaticPolicy | undefined,
    now: number,
  ): void {
    const failures = this.book.failuresInARow(action);
    if (automatic !== undefined && failures >= automatic.breaker.maxFailures) {
      this.tripBreaker(
        `${failures} responses of ${action} the automatic policy approved failed in a row`,
        now,
      );
    }
  }

  // Whether the address is one the broker never blocks, or a private one the policy does not allow.
  // A host it cannot read is one whose addresses it cannot tell apart from the request's: the
  // request is refused.
  private protection(request: BrokerRequest, limits: ActionPolicy): BrokerRefusal | null {
    try {
      if (isProtected(request.address, limits, this.deps.host())) return 'protected';
    } catch (error) {
      this.deps.log(`the host's addresses cannot be read: ${errorMessage(error)}`);
      return 'protected';
    }
    return isPrivate(request.address, limits) ? 'private' : null;
  }

  // Reads the firewall back and holds it against the journal. A response carried out whose block
  // is gone before its end is lost, at its end ended; one whose outcome was not known is applied
  // or failed by whether its block is there, once no process of the adapter may still add it.
  // Blocks of responses the journal ended are removed; a block no response in force accounts for,
  // one that ends later than its response, or one that could not be removed keeps the broker from
  // approving until a person looks at it. Under the stop, every block is removed, and the
  // responses in force end as the stop's entry clears them. Nothing is ever added: a block lost
  // stays lost. A broken journal is read, and nothing written or removed on its account. Returns
  // what changed.
  private async reconcile(): Promise<string[]> {
    const changes: string[] = [];
    const before = this.firewallProblem;
    if (this.isStopped()) this.journalStop();
    let reading: FirewallReading | null;
    let settled = !this.busy();
    try {
      reading = await this.bounded(this.deps.adapter.read());
    } catch (error) {
      this.unread(errorMessage(error), before);
      return changes;
    }
    const present = reading === null ? 0 : reading.blocks.length + reading.others;
    if (reading !== null && this.isStopped() && present > 0) {
      let line = `removed ${present} blocks under the stop`;
      try {
        await this.bounded(this.deps.adapter.clear());
      } catch (error) {
        line = `the blocks could not be removed under the stop: ${errorMessage(error)}`;
      }
      changes.push(line);
      this.deps.log(line);
      settled = !this.busy();
      try {
        reading = await this.bounded(this.deps.adapter.read());
      } catch (error) {
        this.unread(errorMessage(error), before);
        return changes;
      }
    }
    this.readFailure = null;
    const now = this.now();
    this.firewallless = reading === null;
    if (reading === null) {
      this.firewallProblem = this.busy() ? BUSY : null;
      this.unaccounted = [];
      this.logFirewall(before);
      return changes;
    }
    // A call that ended during the reading may have changed the firewall after it: the reading then
    // settles no outcome, and approves nothing, until the next.
    const busy = !settled || this.busy();
    const writes = this.problem === null;
    const stopped = this.isStopped();
    const matched = new Set<FirewallBlock>();
    const unaccounted: UnaccountedView[] = [];
    const leftovers: { tracked: Tracked; block: FirewallBlock }[] = [];
    const change = (entry: JournalEntry, tracked: Tracked, what: string): void => {
      if (!writes || !this.note(entry, now)) return;
      const line = `${what}: ${tracked.request.id}, the block of ${tracked.request.address}`;
      changes.push(line);
      this.deps.log(line);
    };
    for (const tracked of this.book.responses()) {
      const { id, address } = tracked.request;
      const endsAt = tracked.endsAt ?? 0;
      const held = reading.blocks.find((block) => block.id === id && block.address === address);
      if (held !== undefined) matched.add(held);
      // Its block was removed by the stop, whose entry ends it: a stop of this run writes it once
      // the operation under way ends.
      if (stopped && now < endsAt) continue;
      // Approved and being carried out, or of an outcome a process of the adapter may still change.
      if (tracked.state === 'approved' || (tracked.state === 'unknown' && busy)) continue;
      const applied = tracked.state === 'applied';
      if (held === undefined) {
        if (applied) {
          change(
            { type: now < endsAt - END_MARGIN_MS ? 'lost' : 'ended', id },
            tracked,
            now < endsAt - END_MARGIN_MS
              ? 'lost before its end, with no decision of the broker; it is not added again'
              : 'ended',
          );
        } else if (now < endsAt - END_MARGIN_MS) {
          change(
            { type: 'failed', id, error: 'the firewall did not hold it once the adapter ended' },
            tracked,
            'found not carried out',
          );
        } else change({ type: 'ended', id }, tracked, 'ended, its outcome not known');
      } else if (now >= endsAt + END_MARGIN_MS) {
        if (writes) {
          leftovers.push({ tracked, block: held });
          change({ type: 'ended', id }, tracked, 'ended, its block outliving its end');
        } else {
          unaccounted.push({ ...this.viewOf(held), why: 'it outlives its response' });
        }
      } else if (!endsWithin(held, endsAt + END_MARGIN_MS - now)) {
        // A block read back ending later than its response: one carried out was renewed since,
        // which a person looks at; one of an outcome not known fails as at its approval, and is
        // removed.
        if (applied || !writes) {
          unaccounted.push({ ...this.viewOf(held), why: 'it ends later than its response' });
        } else {
          leftovers.push({ tracked, block: held });
          change(
            { type: 'failed', id, error: 'the firewall held it ending later than its response' },
            tracked,
            'found carried out, ending later than its response',
          );
        }
      } else if (!applied && reading.problem !== null) {
        // As at its approval: a table changed since may not drop by the block, which is removed.
        if (writes) leftovers.push({ tracked, block: held });
        change(
          { type: 'failed', id, error: `the firewall held it, and ${reading.problem}` },
          tracked,
          'found carried out in a table not as root makes it',
        );
      } else if (!applied) {
        change({ type: 'applied', id }, tracked, 'found carried out');
      }
    }
    for (const block of reading.blocks) {
      if (matched.has(block)) continue;
      const known = block.id === null ? undefined : this.book.get(block.id);
      const ended =
        known !== undefined &&
        known.request.address === block.address &&
        ['failed', 'ended', 'reverted', 'cleared', 'lost'].includes(known.state);
      if (ended && writes) leftovers.push({ tracked: known as Tracked, block });
      else {
        unaccounted.push({
          ...this.viewOf(block),
          why:
            block.id === null
              ? 'it names no request'
              : 'it names no response of the journal at this address',
        });
      }
    }
    let blocks = reading.blocks;
    if (leftovers.length > 0) {
      const why = await this.removeBlocks(leftovers.map((leftover) => leftover.tracked));
      // Read back gone by the removal itself.
      if (why === null) {
        blocks = blocks.filter((block) => !leftovers.some((leftover) => leftover.block === block));
      }
      const removed = leftovers.map((leftover) => leftover.tracked.request.id).join(', ');
      const line =
        why === null
          ? `removed the blocks of responses the journal ended: ${removed}`
          : `the blocks of responses the journal ended could not be removed: ${removed}: ${why}`;
      changes.push(line);
      this.deps.log(line);
      // A block that could not be removed is in force, and no response accounts for it.
      if (why !== null) {
        for (const { block } of leftovers) {
          unaccounted.push({
            ...this.viewOf(block),
            why: `its response ended, and it could not be removed: ${why}`,
          });
        }
      }
    }
    this.unaccounted = unaccounted;
    this.readings += 1;
    this.lastReading = {
      at: now,
      seq: this.readings,
      settled,
      blocks,
      others: reading.others,
      problem: reading.problem,
      missing: reading.missing,
    };
    const problems = [reading.problem, reading.bypass].filter((problem) => problem !== null);
    this.firewallProblem =
      (problems.length === 0 ? null : problems.join('; ')) ??
      (unaccounted.length > 0
        ? `the firewall holds ${unaccounted.length} blocks no response in force of the journal accounts for: ${unaccounted
            .slice(0, 8)
            .map((block) => `${block.address} (${block.why})`)
            .join(', ')}`
        : busy
          ? BUSY
          : null);
    this.logFirewall(before);
    return changes;
  }

  // Writes a stop its file holds and the journal does not, as one whose entry a crash left
  // unwritten, or a file made by hand: the entry ends the responses in force as cleared, which the
  // stop removes the blocks of, and not as lost. A stop of this run writes its own entry.
  private journalStop(): void {
    if (this.book.stopped || this.stoppedHere || this.problem !== null) return;
    const now = this.now();
    const file = readStop(this.deps.stopPath);
    const askedAt = Math.min(file?.at ?? now, now);
    if (!this.note({ type: 'stopped', ...(file === null ? {} : { by: file.by }), askedAt }, now)) {
      return;
    }
    this.endedAtReading = this.readings;
    this.deps.log(
      `wrote the stop its file holds to the journal${file === null ? ', the file naming no one' : `, as asked by ${file.by.user}`}`,
    );
  }

  // A reading that failed: the firewall's blocks are not known, and none is listed.
  private unread(why: string, before: string | null): void {
    this.firewallProblem = `the firewall cannot be read back: ${why}`;
    this.readFailure = why;
    this.lastReading = null;
    this.unaccounted = [];
    this.logFirewall(before);
  }

  private viewOf(block: FirewallBlock): Omit<UnaccountedView, 'why'> {
    return {
      address: block.address,
      id: block.id,
      endsIn: block.endsIn === null ? null : Math.round(block.endsIn / 1000),
    };
  }

  private logFirewall(before: string | null): void {
    if (this.firewallProblem === before) return;
    this.deps.log(
      this.firewallProblem === null
        ? 'the firewall is as the journal holds it again'
        : `the broker approves nothing: ${this.firewallProblem}`,
    );
  }

  // Removes the blocks of `tracked`, and says why they could not be read back gone, or null.
  private async removeBlocks(tracked: readonly Tracked[]): Promise<string | null> {
    if (this.busy()) return 'a process of the adapter that did not end in time may still add one';
    try {
      await this.bounded(
        this.deps.adapter.unblock(
          tracked.map((one) => ({ id: one.request.id, address: one.request.address })),
        ),
      );
      return null;
    } catch (error) {
      return errorMessage(error);
    }
  }

  // An administrator's operation, or `busy` when too many wait.
  private administered(work: () => Promise<AdminAnswer> | AdminAnswer): Promise<AdminAnswer> {
    return this.admitted('admin', work, (why) => ({
      v: 1,
      ok: false,
      refusal: 'busy',
      error: why,
    }));
  }

  approve(admin: Party, id: string): Promise<AdminAnswer> {
    return this.administered(() => this.takeApproval(admin, id));
  }

  private async takeApproval(admin: Party, id: string): Promise<AdminAnswer> {
    let now = this.now();
    this.expire(now);
    const refused = (refusal: BrokerRefusal, error: string): AdminAnswer => {
      this.deps.log(`refused the approval by ${admin.user} of ${id}: ${refusal}`);
      return { v: 1, ok: false, refusal, error };
    };
    if (this.isStopped()) return refused('stopped', 'the broker is stopped; resume it first');
    if (this.problem !== null) return refused('journal', this.problem);
    if (this.clockProblem !== null) return refused('clock', this.clockProblem);
    const tracked = this.book.get(id);
    if (tracked === undefined) return refused('not-pending', `no request ${id} is known`);
    const state = this.book.stateOf(tracked, now);
    if (state === 'expired') {
      return refused(
        'stale',
        'its evidence is older than the policy takes; it can no longer be approved',
      );
    }
    if (state !== 'pending') return refused('not-pending', `the request ${id} is ${state}`);
    // A client the policy no longer names, as one whose account was taken since, has what it asked
    // before refused as well.
    const { client } = tracked;
    if (!this.deps.policy.clients.some((c) => c.uid === client.uid && c.user === client.user)) {
      return refused('client', `${client.user}, which asked for it, is no longer a client`);
    }
    // The firewall as it stands: a table changed, blocks lost since, or blocks the journal does not
    // account for.
    await this.reconcile();
    now = this.now();
    // A stop asked, or the system's clock moved, while the firewall was read holds already.
    if (this.isStopped()) return refused('stopped', 'the broker is stopped; resume it first');
    if (this.problem !== null) return refused('journal', this.problem);
    if (this.clockProblem !== null) return refused('clock', this.clockProblem);
    if (this.firewallProblem !== null) return refused('firewall', this.firewallProblem);
    if (this.book.stateOf(tracked, now) !== 'pending') {
      return refused('stale', 'its evidence grew older than the policy takes');
    }
    // The request as it stands now: the policy's limits, the evidence's age and the host's
    // addresses may all have changed since it was taken.
    const limits = this.deps.policy.actions[tracked.request.action];
    if (limits === undefined) return refused('action', 'the policy no longer allows its action');
    if (tracked.request.seconds > limits.maxSeconds) {
      return refused('seconds', 'it is longer than the policy allows now');
    }
    const evidence = authorizeEvidence(tracked.request, this.deps.policy, limits, now);
    if (!evidence.ok) return refused(evidence.refusal, `its evidence no longer supports it`);
    const refusal =
      this.protection(tracked.request, limits) ?? this.book.approvalRefusal(tracked, limits, now);
    if (refusal !== null) return refused(refusal, `the policy refuses it now`);
    const endsAt = now + tracked.request.seconds * 1000;
    try {
      this.book.take(
        this.deps.opened.journal.append({ type: 'approved', id, by: admin, endsAt }, now),
      );
    } catch (error) {
      return refused('journal', this.journalFailed(error));
    }
    this.deps.log(
      `approved by ${admin.user}: ${id} for ${tracked.request.address} until ${iso(endsAt)}`,
    );
    await this.carryOut(tracked, endsAt);
    return { v: 1, ok: true, request: this.answerOf(tracked, this.now()) };
  }

  // Carries `tracked` out and writes its outcome. One not known in time is read back from the
  // firewall at once, when no process of the adapter may still change it; until then the
  // response is unknown, and counts as in force until it would have ended. A block added and
  // then not read back as asked fails the response, and that reading removes it.
  private async carryOut(tracked: Tracked, endsAt: number): Promise<void> {
    const { id, address } = tracked.request;
    // The time left of the response, so that the kernel ends its block no later than its end.
    const seconds = Math.max(1, Math.floor((endsAt - this.now()) / 1000));
    try {
      await this.bounded(this.deps.adapter.block({ id, address, seconds }));
    } catch (error) {
      if (error instanceof OutcomeUnknown) {
        this.deps.log(`the outcome of ${id} is not known: ${errorMessage(error)}`);
        tracked.state = 'unknown';
        // An adapter that did not answer in time is no ground to approve another on its own, even
        // once a reading settles the outcome. The trip is written before that reading writes the
        // outcome: a crash between the two would leave a journal that no longer tells it.
        if (tracked.authorization !== undefined) {
          this.tripBreaker(`the outcome of the automatic response ${id} was not known`, this.now());
        }
      } else {
        this.deps.log(`the ${this.deps.adapter.name} adapter failed ${id}: ${errorMessage(error)}`);
        if (!this.note({ type: 'failed', id, error: errorMessage(error) }, this.now())) {
          tracked.state = 'unknown';
        }
      }
      if (this.busy()) {
        const before = this.firewallProblem;
        this.firewallProblem ??= BUSY;
        this.logFirewall(before);
      } else {
        await this.reconcile();
      }
      return;
    }
    if (!this.note({ type: 'applied', id }, this.now())) tracked.state = 'unknown';
  }

  deny(admin: Party, id: string): Promise<AdminAnswer> {
    return this.administered(() => {
      const now = this.now();
      this.expire(now);
      if (this.problem !== null)
        return { v: 1, ok: false, refusal: 'journal', error: this.problem };
      const tracked = this.book.get(id);
      const state = tracked === undefined ? null : this.book.stateOf(tracked, now);
      if (tracked === undefined || state !== 'pending') {
        return {
          v: 1,
          ok: false,
          refusal: 'not-pending',
          error:
            tracked === undefined ? `no request ${id} is known` : `the request ${id} is ${state}`,
        };
      }
      try {
        this.book.take(this.deps.opened.journal.append({ type: 'denied', id, by: admin }, now));
      } catch (error) {
        return { v: 1, ok: false, refusal: 'journal', error: this.journalFailed(error) };
      }
      this.deps.log(`denied by ${admin.user}: ${id}`);
      return { v: 1, ok: true, request: this.answerOf(tracked, now) };
    });
  }

  // Ends a response in force before its end: the journal holds the decision before the block is
  // removed, and a block that could not be removed is removed at the next reading.
  revert(admin: Party, id: string): Promise<AdminAnswer> {
    return this.administered(async () => {
      const now = this.now();
      this.expire(now);
      if (this.problem !== null)
        return { v: 1, ok: false, refusal: 'journal', error: this.problem };
      const tracked = this.book.get(id);
      if (
        tracked === undefined ||
        (tracked.state !== 'applied' && tracked.state !== 'unknown') ||
        now >= (tracked.endsAt ?? 0)
      ) {
        return {
          v: 1,
          ok: false,
          refusal: 'not-active',
          error:
            tracked === undefined
              ? `no request ${id} is known`
              : `the request ${id} is ${this.book.stateOf(tracked, now)}, not a response in force`,
        };
      }
      if (!this.note({ type: 'reverted', id, by: admin }, now)) {
        return { v: 1, ok: false, refusal: 'journal', error: this.problem ?? 'the journal failed' };
      }
      this.endedAtReading = this.readings;
      this.deps.log(`reverted by ${admin.user}: ${id}, the block of ${tracked.request.address}`);
      let why = await this.removeBlocks([tracked]);
      // Read back whole, so that the answer, and the client that follows the request, tell the
      // block removed as soon as it is: the set without it proves nothing of a table changed since.
      if (why === null) {
        await this.reconcile();
        why = this.unremovedWhy(tracked);
      }
      return why === null
        ? { v: 1, ok: true, request: this.answerOf(tracked, this.now()) }
        : {
            v: 1,
            ok: false,
            error: `reverted, and its block could not be read back gone: ${why}; the broker removes it at its next reading of the firewall`,
          };
    });
  }

  // Reads the firewall back now, and says what changed.
  reconcileNow(): Promise<AdminAnswer> {
    return this.administered(async () => {
      this.expire(this.now());
      const changes = await this.reconcile();
      return { v: 1, ok: true, reconciled: { changes, firewall: this.firewallProblem } };
    });
  }

  // The responses in force, as the journal holds them, with whether the firewall was read back
  // holding them, and the blocks it holds that none accounts for.
  active(): Promise<AdminAnswer> {
    return this.administered(async () => {
      this.expire(this.now());
      await this.reconcile();
      const now = this.now();
      const blocks = this.lastReading?.blocks;
      return {
        v: 1,
        ok: true,
        active: {
          responses: this.book.inForce(now).map((tracked) => {
            const held = blocks?.find(
              (block) =>
                block.id === tracked.request.id && block.address === tracked.request.address,
            );
            return {
              id: tracked.request.id,
              action: tracked.request.action,
              address: tracked.request.address,
              seconds: tracked.request.seconds,
              state: tracked.state,
              approvedBy: tracked.by?.user ?? null,
              authorization: tracked.authorization ?? null,
              approvedAt: iso(tracked.decidedAt ?? 0),
              endsAt: iso(tracked.endsAt ?? 0),
              held: blocks === undefined ? null : held !== undefined,
              dropped: held?.packets ?? null,
            };
          }),
          unaccounted: this.unaccounted,
          readAt: this.lastReading === null ? null : iso(this.lastReading.at),
        },
      };
    });
  }

  // The emergency stop: no request is taken and none approved until it is resumed. It holds from
  // the moment it is asked, before its file is written and before the operations already waiting
  // run, which it refuses; the operation under way ends first. Then the responses in force end,
  // their blocks are removed, and the firewall is read back holding none. Its file keeps it across
  // restarts and holds when the journal does not, and the journal keeps it when its file cannot be
  // written. A stop neither can hold ends the broker once the blocks are read back removed, so that
  // no restart ends it: until then, the broker removes them at each reading.
  stop(admin: Party): Promise<AdminAnswer> {
    this.stoppedHere = true;
    this.stopGeneration += 1;
    const askedAt = this.now();
    try {
      const left = writeStop(this.deps.stopPath, admin, askedAt);
      this.stopProblem = null;
      if (left !== null) this.deps.log(`the stop holds, without who asked it: ${left}`);
    } catch (error) {
      this.stopProblem = `its file could not be written: ${errorMessage(error)}`;
    }
    this.deps.log(
      `stopped by ${admin.user}${this.stopProblem === null ? '' : `; ${this.stopProblem}`}`,
    );
    // The stops asked while one waits for its entry share that entry, the first's, and its answer,
    // which tells the stop as it stands when the entry is written: each holds already, and the
    // queue keeps one operation for them all.
    this.stopNote ??= this.serial(async () => {
      this.stopNote = null;
      const now = this.now();
      const journaled =
        this.problem === null && this.note({ type: 'stopped', by: admin, askedAt }, now);
      if (!journaled) this.book.clear(now);
      this.endedAtReading = this.readings;
      const cleared = await this.clearFirewall();
      if (this.stopHeldHereAlone()) {
        const held = `neither the stop file nor the journal could hold the stop${this.stopProblem === null ? '' : ` (${this.stopProblem})`}`;
        if (cleared === null) {
          this.haltOnStop();
          return { v: 1, ok: false, error: `stopped; ${held}: ${HALTED}` };
        }
        return {
          v: 1,
          ok: false,
          error: `stopped; ${held}, and the blocks could not be read back removed: ${cleared}; the broker removes them at its next reading of the firewall, then exits, and its unit does not start it again`,
        };
      }
      if (cleared !== null) {
        return {
          v: 1,
          ok: false,
          error: `stopped, and the blocks could not be read back removed: ${cleared}; the broker removes them at its next reading of the firewall`,
        };
      }
      return { v: 1, ok: true, status: this.statusOf(this.now()) };
    });
    return this.stopNote;
  }

  // Removes every block for the stop, and says why the firewall could not be read back holding
  // none, or null. The blocks are removed while a process of the adapter that did not end in time
  // may still add one, which is then said.
  private async clearFirewall(): Promise<string | null> {
    try {
      await this.bounded(this.deps.adapter.clear());
    } catch (error) {
      return errorMessage(error);
    }
    // Read back, which also tells again whether the firewall holds what the journal accounts for.
    // A reading that failed is no reading of a firewall holding none.
    await this.reconcile();
    if (this.readFailure !== null) {
      return `the firewall could not be read back once the blocks were removed: ${this.readFailure}`;
    }
    const left = (this.lastReading?.blocks.length ?? 0) + (this.lastReading?.others ?? 0);
    if (left > 0) return `the firewall was read back holding ${left} elements`;
    // Changed since the blocks were removed, the table may drop by what the broker does not read.
    if (this.lastReading !== null && !holdsNone(this.lastReading)) {
      return `the firewall was read back, and ${this.lastReading.problem}`;
    }
    if (this.busy()) {
      return 'a process of the adapter that did not end in time may still add one after they were removed';
    }
    // One that ended since may have added its block after the reading, which then holds none.
    if (this.lastReading !== null && !this.lastReading.settled) {
      return 'the firewall was read back while a process of the adapter could still change it';
    }
    if (this.lastReading !== null) {
      this.deps.log('removed every block for the stop, and read the firewall back holding none');
    }
    return null;
  }

  // Ends the broker on a stop this run alone holds, once its blocks were read back removed.
  private haltOnStop(): void {
    if (this.halted) return;
    this.halted = true;
    this.deps.log(`the broker exits: ${HALTED}`);
    this.deps.halt?.(HALTED);
  }

  // Ends the stop, after the operations that wait before it: those asked while it held stay
  // refused. A stop asked after the resume, while it waited, is the later decision, and holds.
  // The blocks the stop removed are not added again.
  resume(admin: Party): Promise<AdminAnswer> {
    const generation = this.stopGeneration;
    return this.administered(() => {
      if (this.stopGeneration !== generation) {
        this.deps.log(`refused the resumption by ${admin.user}: a stop was asked after it`);
        return {
          v: 1,
          ok: false,
          error: 'a stop was asked after this resume, and holds; resume again to end it',
        };
      }
      if (this.book.stopped && this.problem !== null) {
        return {
          v: 1,
          ok: false,
          refusal: 'journal',
          error: `the journal holds the stop and takes no entry: ${this.problem}`,
        };
      }
      const now = this.now();
      try {
        clearStop(this.deps.stopPath);
      } catch (error) {
        return { v: 1, ok: false, error: `the stop could not be cleared: ${errorMessage(error)}` };
      }
      if (this.problem === null && !this.note({ type: 'resumed', by: admin }, now)) {
        return { v: 1, ok: false, refusal: 'journal', error: this.problem ?? 'the journal failed' };
      }
      this.stoppedHere = false;
      this.stopProblem = null;
      this.deps.log(`resumed by ${admin.user}`);
      return { v: 1, ok: true, status: this.statusOf(now) };
    });
  }

  private statusOf(now: number): StatusView {
    return {
      stopped: this.isStopped(),
      stopProblem: this.stopProblem,
      problem: this.problem,
      clock: this.clockProblem,
      adapter: this.deps.adapter.name,
      firewall: this.firewallProblem,
      readAt: this.lastReading === null ? null : iso(this.lastReading.at),
      ...(({ held: _, ...counts }) => counts)(this.book.counts(now)),
      automatic: {
        modes: Object.fromEntries(
          Object.entries(this.deps.policy.actions).map(([action, limits]) => [
            action,
            limits.mode === 'automatic'
              ? 'automatic'
              : limits.automatic?.shadow
                ? 'shadow'
                : 'approval',
          ]),
        ),
        tripped: this.book.tripped ?? this.tripAsked(),
        ...this.book.automaticCounts(now),
        failuresInARow: Object.fromEntries(
          Object.entries(this.deps.policy.actions)
            .filter(([, limits]) => limits.automatic !== undefined)
            .map(([action]) => [action, this.book.failuresInARow(action)]),
        ),
      },
    };
  }

  // Suspends the automatic approvals until an administrator rearms them. The approvals of
  // administrators go on.
  // The trip holds from the moment it is asked, as the stop does: the requests already waiting are
  // evaluated with it. The trips asked while one waits for its entry share that entry, the
  // first's, and its answer.
  trip(admin: Party): Promise<AdminAnswer> {
    this.tripGeneration += 1;
    this.tripHere ??= { why: "an administrator's trip", at: this.now(), by: admin };
    this.tripNote ??= this.serial(() => {
      this.tripNote = null;
      const now = this.now();
      if (this.problem !== null)
        return { v: 1, ok: false, refusal: 'journal', error: this.problem };
      const { why, by } = this.tripHere ?? { why: "an administrator's trip", by: admin };
      this.tripBreaker(why, now, by);
      if (this.problem !== null)
        return { v: 1, ok: false, refusal: 'journal', error: this.problem };
      this.tripHere = null;
      return { v: 1, ok: true, status: this.statusOf(now) };
    });
    return this.tripNote;
  }

  // The trip an administrator asked that the journal does not hold yet, as the status tells it.
  private tripAsked(): string | null {
    if (this.tripHere === null) return null;
    const { why, at, by } = this.tripHere;
    return `${why}, at ${iso(at)}, by ${by.user}`;
  }

  // Lets the automatic policy approve again, once its cause is understood. A stop holds until it is
  // resumed first, so that no rearm meets a broker still stopped.
  rearm(admin: Party): Promise<AdminAnswer> {
    const generation = this.tripGeneration;
    return this.administered(() => {
      if (this.tripGeneration !== generation) {
        this.deps.log(`refused the rearm by ${admin.user}: a trip was asked after it`);
        return {
          v: 1,
          ok: false,
          error: 'a trip was asked after this rearm, and holds; rearm again to end it',
        };
      }
      const now = this.now();
      if (this.isStopped()) {
        return {
          v: 1,
          ok: false,
          refusal: 'stopped',
          error: 'the broker is stopped; resume it first',
        };
      }
      if (this.problem !== null)
        return { v: 1, ok: false, refusal: 'journal', error: this.problem };
      if (this.book.tripped !== null || this.book.shadowTripped !== null) {
        if (!this.note({ type: 'rearmed', by: admin }, now)) {
          return {
            v: 1,
            ok: false,
            refusal: 'journal',
            error: this.problem ?? 'the journal failed',
          };
        }
        this.deps.log(`the automatic approvals are rearmed by ${admin.user}`);
      }
      return { v: 1, ok: true, status: this.statusOf(now) };
    });
  }

  // What the shadow of the automatic policy held of the requests decided since, beside their
  // decision.
  shadow(): Promise<AdminAnswer> {
    return this.administered(() => {
      const now = this.now();
      this.expire(now);
      const { hash } = this.deps.policy;
      const byHash = new Map<string, ShadowPolicyView>();
      const viewOf = (policyHash: string): ShadowPolicyView => {
        const known = byHash.get(policyHash);
        if (known !== undefined) return known;
        const fresh: ShadowPolicyView = {
          policyHash,
          current: policyHash === hash,
          first: null,
          last: null,
          agreed: 0,
          eligibleDenied: 0,
          declinedApproved: 0,
          lapsed: 0,
          pending: 0,
          divergent: [],
        };
        byHash.set(policyHash, fresh);
        return fresh;
      };
      viewOf(hash);
      const evaluated = this.book.shadowed().sort((a, b) => a.requestedAt - b.requestedAt);
      for (const tracked of evaluated) {
        const shadow = tracked.shadow as NonNullable<Tracked['shadow']>;
        const view = viewOf(shadow.policyHash);
        view.first ??= iso(tracked.requestedAt);
        view.last = iso(tracked.requestedAt);
        const state = this.book.stateOf(tracked, now);
        // Its evaluation is not shown to an administrator before the decision.
        if (state === 'pending') {
          view.pending += 1;
          continue;
        }
        if (state === 'expired') {
          view.lapsed += 1;
          continue;
        }
        const approved = state !== 'denied';
        if (approved === shadow.eligible) {
          view.agreed += 1;
          continue;
        }
        if (shadow.eligible) view.eligibleDenied += 1;
        else view.declinedApproved += 1;
        view.divergent.push({
          id: tracked.request.id,
          address: tracked.request.address,
          issuer: tracked.claims.issuer,
          detection: tracked.claims.rule,
          eligible: shadow.eligible,
          reason: shadow.reason,
          decision: approved ? 'approved' : 'denied',
          by: tracked.by?.user ?? null,
        });
      }
      const policies = [...byHash.values()].sort((a, b) =>
        a.current === b.current ? (b.last ?? '').localeCompare(a.last ?? '') : a.current ? -1 : 1,
      );
      return {
        v: 1,
        ok: true,
        shadow: { tripped: this.book.shadowTripped ?? this.tripAsked(), policies },
      };
    });
  }

  status(): Promise<AdminAnswer> {
    return this.administered(() => {
      const now = this.now();
      this.expire(now);
      return { v: 1, ok: true, status: this.statusOf(now) };
    });
  }

  pending(): Promise<AdminAnswer> {
    return this.administered(() => {
      const now = this.now();
      this.expire(now);
      return {
        v: 1,
        ok: true,
        pending: this.book.pending(now).map((tracked) => ({
          id: tracked.request.id,
          client: tracked.client.user,
          action: tracked.request.action,
          address: tracked.request.address,
          seconds: tracked.request.seconds,
          rule: tracked.request.rule,
          session: tracked.request.session,
          finding: tracked.request.finding,
          issuer: tracked.claims.issuer,
          detection: tracked.claims.rule,
          severity: tracked.claims.severity,
          observedAt: iso(tracked.claims.observedAt),
          requestedAt: iso(tracked.requestedAt),
          expiresAt: iso(tracked.expiresAt),
          rationale: tracked.request.rationale,
          ...(tracked.declined === undefined ? {} : { declined: tracked.declined }),
        })),
      };
    });
  }

  // Closes the journal once the operation under way ended. The operations waiting are not begun.
  close(): Promise<void> {
    this.closing = true;
    return this.serial(() => this.deps.opened.journal.close());
  }
}
