import { errorMessage } from '../errors.ts';
import { BROKER_ACTIONS, type BrokerAction } from './actions.ts';
import type { ResponseAdapter } from './adapters/adapter.ts';
import { authorizeEvidence, MAX_AHEAD_MS } from './authorization.ts';
import { type AutomaticReason, evaluateAutomatic } from './automatic.ts';
import type { AttestationClaims } from './evidence.ts';
import type { ExecutorClient } from './executor/client.ts';
import type { ActionHandler } from './handlers/handler.ts';
import { type ActionHandlers, actionHandlers } from './handlers/registry.ts';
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
import { horizonOf, isResponse, RequestBook, type Tracked } from './limits.ts';
import type { ActionPolicy, AutomaticPolicy, BrokerPolicy, PolicyOf } from './policy.ts';
import {
  type BrokerRefusal,
  type BrokerRequest,
  REQUEST_ID,
  type RequestAnswer,
  readRequest,
  readStateQuery,
  sameRequest,
  targetOf,
} from './protocol.ts';
import type { ProcessReader, UnitEligibility, UnitReader } from './unit-state.ts';

// The broker's decisions. A client asks for a response on the evidence of a producer it does not
// hold the key of; the broker checks the request against its own policy, the requests before it
// and the target as the host shows it, writes it to the journal and leaves it pending. An
// administrator approves it, and the broker checks it again as it stands then, reads the host
// back, writes the approval, and only then carries the response out. Every operation runs one after the other; the emergency stop holds
// from the moment it is asked, and the operation under way ends first. What a response does on the
// host is its action's handler's: the engine has each read the host back, and hold it against the
// journal, when the broker starts, at every approval, and every 30 seconds.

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
  // The executor that carries out the freezes, or null with the dry run, which freezes nothing.
  executor: ExecutorClient | null;
  // How the unit and the process a freeze rests on are read, before it is taken and approved.
  readUnit: UnitReader;
  readProcess: ProcessReader;
  // Called once the blocks of a stop that neither its file nor the journal could hold were read
  // back removed: the broker then exits, as no restart of its unit may end the stop.
  halt?: (why: string) => void;
}

// What a view of a request shows of its target, by action: the address of a block; the unit of a
// freeze, the process its evidence names, and whether the unit could be frozen now, as systemd
// shows it when the view is made.
export interface BlockPendingView {
  action: 'firewall.block_ip';
  address: string;
}

export interface FreezePendingView {
  action: 'systemd.freeze_unit';
  unit: string;
  process: { pid: number; exe: string; uid: number };
  eligibility: UnitEligibility;
}

export type PendingViewOf<A extends BrokerAction> = Extract<
  BlockPendingView | FreezePendingView,
  { action: A }
>;

export type PendingView = PendingFields & (BlockPendingView | FreezePendingView);

interface PendingFields {
  id: string;
  client: string;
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

// What the last reading of the host held of a response in force, by action.
export interface BlockActiveView {
  action: 'firewall.block_ip';
  address: string;
  // Whether the last reading of the firewall held its block, or null when there is no firewall to
  // read, as with the dry run, or it could not be read.
  held: boolean | null;
  // The packets its block dropped, as the last reading counted them, or null when it was not read
  // holding it. Carried out and in place, a block may drop none: the address may not send again,
  // and a block that drops traffic does not tell that the incident is contained.
  dropped: number | null;
}

export interface FreezeActiveView {
  action: 'systemd.freeze_unit';
  unit: string;
  // Whether the last reading of the executor held it frozen, or null when there is no executor to
  // read, as with the dry run, or it could not be read.
  held: boolean | null;
  // The unit's freezer state as the executor last read it, or null when it was not read.
  freezer: string | null;
}

export type ActiveViewOf<A extends BrokerAction> = Extract<
  BlockActiveView | FreezeActiveView,
  { action: A }
>;

export type ActiveView = ActiveFields & (BlockActiveView | FreezeActiveView);

interface ActiveFields {
  id: string;
  seconds: number;
  // Applied, or approved without a known outcome.
  state: string;
  // The administrator who approved it, or null when the automatic policy did.
  approvedBy: string | null;
  authorization: Authorization | null;
  approvedAt: string;
  endsAt: string;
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

// A freeze the executor holds that no response in force of the journal accounts for.
export interface UnaccountedFreezeView {
  id: string;
  unit: string;
  endsAt: string;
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
  // Why the executor is not as the broker expects it, which keeps it from approving a freeze, or
  // null.
  executor: string | null;
  // When the executor was last read back, or null.
  executorReadAt: string | null;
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
  // Why the breaker holds every action's shadow, as it holds the automatic mode, or null.
  tripped: string | null;
  // By action, in the order of the broker's actions: the policy the broker runs first, when it
  // gives the action a shadow, then the others it still holds evaluations of, the latest evaluated
  // first. A policy changed is measured apart from the one before it, and an action apart from
  // the others.
  policies: ShadowPolicyView[];
}

// The evaluations of the requests of one action by one version of the policy, named by the SHA-256
// of its text.
export interface ShadowPolicyView {
  action: BrokerAction;
  policyHash: string;
  // Whether it is the policy the broker runs.
  current: boolean;
  // Of the policy the broker runs: why the shadow of its action tripped a breaker of its own, which
  // holds its evaluations besides the one every shadow shares, or null.
  tripped: string | null;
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
  divergent: ShadowDivergence[];
}

// A request that passed every check needing no reading of its action's host, which the automatic
// policy evaluates once that host is read outside the queue.
interface Evaluated {
  request: BrokerRequest;
  why: string;
  handler: ActionHandler;
  claims: AttestationClaims;
}

// Whether the automatic policy evaluates `request`: in the automatic mode, when the client allows
// it, whether it is approved now; in the approval mode's shadow, what the automatic mode would
// have done. The effective mode is the narrower of the client's and the broker's.
const evaluates = (request: BrokerRequest, limits: PolicyOf<BrokerAction>): boolean =>
  limits.automatic !== undefined && (limits.mode === 'approval' || request.mode === 'automatic');

// A request whose evaluation and decision differ, with its target as its action names it.
export type ShadowDivergence = ({ address: string } | { unit: string }) & {
  id: string;
  issuer: string;
  detection: string;
  eligible: boolean;
  reason: AutomaticReason;
  decision: string;
  by: string | null;
};

export type AdminAnswer =
  | {
      v: 1;
      ok: true;
      request?: RequestAnswer;
      status?: StatusView;
      pending?: PendingView[];
      active?: {
        responses: ActiveView[];
        unaccounted: UnaccountedView[];
        readAt: string | null;
        freezes: { unaccounted: UnaccountedFreezeView[]; readAt: string | null };
      };
      reconciled?: { changes: string[]; firewall: string | null; executor: string | null };
      shadow?: ShadowView;
    }
  | { v: 1; ok: false; refusal?: BrokerRefusal; error: string };

// The operations that may wait at once, of the clients and of the administrators apart: a client
// that closes its connections and asks again cannot queue more, nor hold the administrators'
// operations back by refusing them room.
export const MAX_WAITING = { client: 64, admin: 16 } as const;

// The requests that may wait at once for a reading of their host between their two turns: apart
// from the operations waiting, and fewer than the connections the clients' socket holds, each until
// its answer, so that the requests a host slow to answer holds leave the other actions room among
// both. A client that closes its connections and asks again holds no more.
export const MAX_BETWEEN_TURNS = 16;

const HALTED =
  'the broker undid the responses and exits, and its unit does not start it again, as a restart would end the stop';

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
  private betweenTurns = 0;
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
  // Whether the broker ended itself on a stop this run alone holds.
  private halted = false;
  // Whether the broker is closing: an operation that had not begun then is not carried out, as its
  // connection is closed already.
  private closing = false;
  // Where the broker's time began: the system's clock when it started, or the latest time the
  // journal holds when that is later, and the monotonic clock then.
  private readonly origin: { time: number; monotonic: number };
  private readonly handlers: ActionHandlers;
  // Why the last reading of a handler failed with an error it does not expect: until one of its
  // readings succeeds, that is its problem, and no response of its action is approved.
  private readonly readFailures = new Map<BrokerAction, string>();
  // The reading between operations under way of each host, and of a stop this run alone holds.
  private readonly periodic = new Map<BrokerAction | 'stop', Promise<void>>();

  constructor(private readonly deps: EngineDeps) {
    this.book = new RequestBook(horizonOf(Object.values(deps.policy.actions) as ActionPolicy[]));
    this.handlers = actionHandlers(
      {
        adapter: deps.adapter,
        host: deps.host,
        ...(deps.adapterTimeoutMs === undefined ? {} : { adapterTimeoutMs: deps.adapterTimeoutMs }),
      },
      {
        executor: deps.executor,
        readUnit: deps.readUnit,
        readProcess: deps.readProcess,
        systemNow: () => deps.now(),
        allowed: deps.policy.actions['systemd.freeze_unit'] !== undefined,
      },
      {
        now: () => this.now(),
        log: (line) => deps.log(line),
        writes: () => this.problem === null,
        note: (entry, now) => this.note(entry, now),
        stopped: () => this.isStopped(),
        responses: () => this.book.responses(),
        approved: () => this.book.approved(),
        get: (id) => this.book.get(id),
        tripBreaker: (why, now) => this.tripBreaker(why, now),
        reconcile: (action) => this.reconcile([this.handlerFor(action)]),
      },
    );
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
    this.prune(this.now());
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

  // Reads the host back when the broker starts, before it serves.
  start(): Promise<void> {
    return this.serial(async () => {
      this.tripOnStart(this.now());
      await this.reconcile();
      // What the reading showed undone, which the journal alone could not tell.
      this.prune(this.now());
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

  // Keeps the broker's view of time, of lapsed requests and of each host current between
  // operations. Each host is read by one such reading at a time: a tick while the last is read or
  // waits for its turn adds none, so that the readings of a host slow to answer do not pile up
  // ahead of the operations. A handler that reads its host ahead does so outside the queue, and
  // holds the reading against the journal in its turn. Under a stop this run alone holds, the
  // responses are undone at each tick until they are read back undone, then the broker exits.
  tick(): Promise<void> {
    if (this.stopHeldHereAlone()) {
      return this.once('stop', () =>
        this.serial(async () => {
          if (this.closing) return;
          this.expire(this.now());
          if (!this.stopHeldHereAlone()) {
            await this.reconcile();
            return;
          }
          if ((await this.clearAll()) === null) this.haltOnStop();
        }),
      );
    }
    return Promise.all(
      this.handlerList().map((handler) =>
        this.once(handler.action, () => this.readBetween(handler)),
      ),
    ).then(() => undefined);
  }

  // Runs `work`, or answers with the one of `key` while it is under way.
  private once(key: BrokerAction | 'stop', work: () => Promise<void>): Promise<void> {
    const under = this.periodic.get(key);
    if (under !== undefined) return under;
    const run = work().finally(() => this.periodic.delete(key));
    this.periodic.set(key, run);
    return run;
  }

  // Reads the host of `handler` back between operations.
  private async readBetween(handler: ActionHandler): Promise<void> {
    if (handler.readAhead !== undefined) await handler.readAhead();
    await this.serial(async () => {
      if (this.closing) return;
      this.expire(this.now());
      await this.reconcile([handler], true);
    });
  }

  private answerOf(tracked: Tracked, now: number): RequestAnswer {
    const state = this.book.stateOf(tracked, now);
    const handler = this.handlerOf(tracked);
    return {
      v: 1,
      id: tracked.request.id,
      state,
      ...(state === 'pending' ? { expiresAt: iso(tracked.expiresAt) } : {}),
      ...(tracked.endsAt === undefined ? {} : { endsAt: iso(tracked.endsAt) }),
      ...(handler.undoneStates.includes(state)
        ? { removed: tracked.undoneAt !== undefined || handler.undoneWhy(tracked) === null }
        : {}),
      ...(tracked.authorization === undefined ? {} : { authorization: 'automatic' as const }),
    };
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

  // Takes a request of `client`, as its connection wrote it. A request the automatic policy
  // evaluates on a host its handler reads ahead is taken in two turns of the queue, and the host
  // read between them, outside the queue, by the reading between operations, so that no operation
  // waits behind the request for a host slow to answer.
  async request(client: Party, value: unknown): Promise<RequestAnswer> {
    const busy = (why: string) =>
      this.refuse(idOf(value), 'busy', `a request of ${client.user}: ${why}`);
    const taken = await this.admitted('client', () => this.takeRequest(client, value), busy);
    if (!('handler' in taken)) return taken;
    if (this.betweenTurns >= MAX_BETWEEN_TURNS) {
      return busy(`${MAX_BETWEEN_TURNS} requests wait already for a reading of their host`);
    }
    // Its place is held until its second turn ended, which takes none among the operations of
    // clients: a request that waited for its reading is not refused for the room others took since.
    this.betweenTurns += 1;
    try {
      const { handler } = taken;
      // A reading that failed leaves the second turn to read the host within the queue.
      await this.once(handler.action, () => this.readBetween(handler)).catch((error: unknown) =>
        this.deps.log(
          `error: the reading of ${handler.action} between operations: ${errorMessage(error)}`,
        ),
      );
      return await this.serial(() =>
        this.closing ? busy('the broker is stopping') : this.takeRead(client, taken),
      );
    } finally {
      this.betweenTurns -= 1;
    }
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

  private async takeRequest(client: Party, value: unknown): Promise<RequestAnswer | Evaluated> {
    const now = this.now();
    this.expire(now);
    this.prune(now);
    const read = readRequest(value);
    if (!read.ok) {
      return this.refuse(idOf(value), 'malformed', `a request of ${client.user}: ${read.error}`);
    }
    const request = read.value;
    const why = `the request ${request.id} of ${client.user} for ${targetOf(request)}`;
    const taken = this.takenAlready(client, request, why, now);
    if (taken !== null) return taken;
    if (this.isStopped()) return this.refuse(request.id, 'stopped', why);
    if (this.problem !== null) return this.refuse(request.id, 'journal', why);
    if (this.clockProblem !== null) return this.refuse(request.id, 'clock', why);
    const limits = this.deps.policy.actions[request.action];
    if (limits === undefined) return this.refuse(request.id, 'action', why);
    const checked = this.checkRequest(request, limits, now);
    if (!checked.ok) return this.refuse(request.id, checked.refusal, why);
    // Read only for a request that passed every other check, so that the requests the broker
    // refuses read nothing: the target as the host shows it, and, for the automatic policy, the
    // host as an approval reads it, so that the policy approves nothing the broker would refuse an
    // administrator at that moment. The checks are made again after, as time passed and the
    // reading may have ended responses.
    const handler = this.handlerFor(request.action);
    const target = await handler.targetRefusal(request, checked.claims);
    if (target !== null) return this.refuse(request.id, target.refusal, `${why}: ${target.why}`);
    if (evaluates(request, limits)) {
      if (handler.readAhead !== undefined) return { request, why, handler, claims: checked.claims };
      await this.reconcile([handler]);
    }
    return this.decide(client, request, why);
  }

  // The second turn of a request whose host was read between its turns: on that reading, unless a
  // change of the host by the broker or a reading within the queue followed it, or on one of its
  // own. A request of its id taken meanwhile, as one sent again, answers it. The target is read
  // again for the evaluation alone: one that changed since the first turn is declined, and the
  // request waits for an administrator as it would with no evaluation, whose approval reads it
  // again.
  private async takeRead(
    client: Party,
    { request, why, handler, claims }: Evaluated,
  ): Promise<RequestAnswer> {
    const now = this.now();
    this.expire(now);
    const taken = this.takenAlready(client, request, why, now);
    if (taken !== null) return taken;
    if (handler.readCurrent?.() !== true) await this.reconcile([handler]);
    const target = await handler.targetRefusal(request, claims);
    return this.decide(client, request, why, target !== null);
  }

  // The answer to a request whose id the broker took already, or null: its state, when it is the
  // same request of the same client, as one sent by a client that lost the answer or follows what
  // became of it.
  private takenAlready(
    client: Party,
    request: BrokerRequest,
    why: string,
    now: number,
  ): RequestAnswer | null {
    const known = this.book.get(request.id);
    if (known !== undefined) {
      return sameRequest(known.request, request) && known.client.uid === client.uid
        ? this.answerOf(known, now)
        : this.refuse(request.id, 'id-reused', why);
    }
    // The id of a request forgotten since names that request still, in the journal.
    return this.book.wasTaken(request.id) ? this.refuse(request.id, 'id-reused', why) : null;
  }

  // Checks `request` again, once its host is read, and takes it: pending, evaluated by the
  // automatic policy, or approved on it.
  private async decide(
    client: Party,
    request: BrokerRequest,
    why: string,
    targetChanged = false,
  ): Promise<RequestAnswer> {
    const now = this.now();
    if (this.isStopped()) return this.refuse(request.id, 'stopped', why);
    if (this.problem !== null) return this.refuse(request.id, 'journal', why);
    if (this.clockProblem !== null) return this.refuse(request.id, 'clock', why);
    const limits = this.deps.policy.actions[request.action];
    if (limits === undefined) return this.refuse(request.id, 'action', why);
    const checked = this.checkRequest(request, limits, now);
    if (!checked.ok) return this.refuse(request.id, checked.refusal, why);
    const { claims } = checked;
    const automatic = limits.automatic;
    let reason: AutomaticReason | null = null;
    if (automatic !== undefined) {
      reason = evaluates(request, limits)
        ? this.evaluate(request, claims, limits, automatic, now, targetChanged)
        : 'client';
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

  // The checks of a request at `now` that need no reading of the host.
  private checkRequest(
    request: BrokerRequest,
    limits: PolicyOf<BrokerAction>,
    now: number,
  ): { ok: true; claims: AttestationClaims } | { ok: false; refusal: BrokerRefusal } {
    if (request.seconds > limits.maxSeconds) return { ok: false, refusal: 'seconds' };
    const evidence = authorizeEvidence(request, this.deps.policy, limits, now);
    if (!evidence.ok) return evidence;
    if (this.book.isConsumed(evidence.claims)) return { ok: false, refusal: 'consumed' };
    const refusal =
      this.handlerFor(request.action).protection(request, limits) ??
      this.book.requestRefusal(request, limits, now);
    return refusal === null ? evidence : { ok: false, refusal };
  }

  // What the automatic policy holds of `request` now, by the one evaluation of the automatic mode
  // and its shadow.
  private evaluate(
    request: BrokerRequest,
    claims: AttestationClaims,
    limits: PolicyOf<BrokerAction>,
    automatic: NonNullable<PolicyOf<BrokerAction>['automatic']>,
    now: number,
    targetChanged: boolean,
  ): AutomaticReason {
    const handler = this.handlerFor(request.action);
    const inForce = this.book
      .inForce(now)
      .filter((tracked) => tracked.request.action === request.action).length;
    return evaluateAutomatic({
      request,
      claims,
      policy: automatic,
      ledger: this.book.automaticLedger(request, automatic, now),
      unhealthy: this.problemOf(handler) === null ? null : handler.unhealthy,
      targetChanged,
      tripped:
        this.book.tripped ??
        (automatic.shadow ? this.book.shadowTripOf(request.action) : null) ??
        this.tripAsked(),
      actionFull: inForce >= limits.maxActive,
      protected: handler.automaticallyProtected(request, automatic),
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
    await this.handlerOf(tracked).carryOut(tracked, endsAt);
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

  // Has the handlers read the host back and hold it against the journal, once a stop its file
  // holds and the journal does not is written: all of them, or those of the actions an operation
  // is about, so that it waits on no other host. With `ahead`, the reading between operations, a
  // handler holds what it read ahead. Returns what changed.
  private async reconcile(handlers = this.handlerList(), ahead = false): Promise<string[]> {
    if (this.isStopped()) this.journalStop();
    const changes: string[] = [];
    // Each handler reads its host whatever became of the others' readings.
    for (const handler of handlers) {
      try {
        const changed = await handler.reconcile(ahead);
        // A reading ahead the handler did not hold tells nothing of its host.
        if (changed === null) continue;
        changes.push(...changed);
        this.readFailures.delete(handler.action);
      } catch (error) {
        const why = `the responses of ${handler.action} could not be read back: ${errorMessage(error)}`;
        this.readFailures.set(handler.action, why);
        changes.push(why);
        this.deps.log(`error: ${why}`);
      }
    }
    this.noteUndone();
    return changes;
  }

  // Why the host of `handler` is not as the journal holds it, or null.
  private problemOf(handler: ActionHandler): string | null {
    return this.readFailures.get(handler.action) ?? handler.problem();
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
    this.responsesEnded();
    this.deps.log(
      `wrote the stop its file holds to the journal${file === null ? ', the file naming no one' : `, as asked by ${file.by.user}`}`,
    );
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
    // The host of its action as it stands: a table changed, blocks lost since, or blocks the
    // journal does not account for; freezes the executor holds that it does not account for, or an
    // executor that cannot be read. Then the target, as the host shows it now.
    const handler = this.handlerOf(tracked);
    await this.reconcile([handler]);
    const target = await handler.targetRefusal(tracked.request, tracked.claims);
    now = this.now();
    // A stop asked, or the system's clock moved, while the host was read holds already.
    if (this.isStopped()) return refused('stopped', 'the broker is stopped; resume it first');
    if (this.problem !== null) return refused('journal', this.problem);
    if (this.clockProblem !== null) return refused('clock', this.clockProblem);
    const unhealthy = this.problemOf(handler);
    if (unhealthy !== null) return refused(handler.unhealthy, unhealthy);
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
      handler.protection(tracked.request, limits) ??
      this.book.approvalRefusal(tracked, limits, now);
    if (refusal !== null) return refused(refusal, `the policy refuses it now`);
    if (target !== null) return refused(target.refusal, `its target refuses it now: ${target.why}`);
    const endsAt = now + tracked.request.seconds * 1000;
    try {
      this.book.take(
        this.deps.opened.journal.append({ type: 'approved', id, by: admin, endsAt }, now),
      );
    } catch (error) {
      return refused('journal', this.journalFailed(error));
    }
    this.deps.log(
      `approved by ${admin.user}: ${id} for ${targetOf(tracked.request)} until ${iso(endsAt)}`,
    );
    await handler.carryOut(tracked, endsAt);
    return { v: 1, ok: true, request: this.answerOf(tracked, this.now()) };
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

  // Ends a response in force before its end: the journal holds the decision before the response is
  // undone, and one that could not be undone is undone at the next reading.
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
      this.responsesEnded();
      this.deps.log(
        `reverted by ${admin.user}: ${id}, ${tracked.request.action} of ${targetOf(tracked.request)}`,
      );
      const handler = this.handlerOf(tracked);
      let why = await handler.undo([tracked]);
      // Read back whole, so that the answer, and the client that follows the request, tell it undone
      // as soon as it is: the set without the block proves nothing of a table changed since, nor an
      // answer of the executor of a unit it no longer holds.
      if (why === null) {
        await this.reconcile([handler]);
        why = handler.undoneWhy(tracked);
      }
      return why === null
        ? { v: 1, ok: true, request: this.answerOf(tracked, this.now()) }
        : {
            v: 1,
            ok: false,
            error: `reverted, and it could not be read back undone: ${why}; the broker undoes it at its next reading of the host`,
          };
    });
  }

  // Reads the host back now, and says what changed.
  reconcileNow(): Promise<AdminAnswer> {
    return this.administered(async () => {
      this.expire(this.now());
      const changes = await this.reconcile();
      return {
        v: 1,
        ok: true,
        reconciled: {
          changes,
          firewall: this.problemOf(this.handlers['firewall.block_ip']),
          executor: this.problemOf(this.handlers['systemd.freeze_unit']),
        },
      };
    });
  }

  // The responses in force, as the journal holds them, with whether the host was read back
  // holding them, and the blocks and the freezes it holds that none accounts for.
  active(): Promise<AdminAnswer> {
    return this.administered(async () => {
      this.expire(this.now());
      await this.reconcile();
      const now = this.now();
      return {
        v: 1,
        ok: true,
        active: {
          responses: this.book.inForce(now).map(
            (tracked): ActiveView => ({
              id: tracked.request.id,
              seconds: tracked.request.seconds,
              state: tracked.state,
              approvedBy: tracked.by?.user ?? null,
              authorization: tracked.authorization ?? null,
              approvedAt: iso(tracked.decidedAt ?? 0),
              endsAt: iso(tracked.endsAt ?? 0),
              ...this.handlerOf(tracked).activeView(tracked),
            }),
          ),
          ...this.handlers['firewall.block_ip'].unaccounted(),
          freezes: this.handlers['systemd.freeze_unit'].unaccounted(),
        },
      };
    });
  }

  // The emergency stop: no request is taken and none approved until it is resumed. It holds from
  // the moment it is asked, before its file is written and before the operations already waiting
  // run, which it refuses; the operation under way ends first. Then the responses in force end,
  // their blocks are removed and their units thawed, and the firewall and the executor are read
  // back holding none, each whatever became of the other. Its file keeps it across restarts and
  // holds when the journal does not, and the journal keeps it when its file cannot be written. A
  // stop neither can hold ends the broker once the responses are read back undone, so that no
  // restart ends it: until then, the broker undoes them at each reading. The stop forbids new
  // responses; that those before it were undone is what its answer and the status tell.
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
      this.responsesEnded();
      const cleared = await this.clearAll();
      if (this.stopHeldHereAlone()) {
        const held = `neither the stop file nor the journal could hold the stop${this.stopProblem === null ? '' : ` (${this.stopProblem})`}`;
        if (cleared === null) {
          this.haltOnStop();
          return { v: 1, ok: false, error: `stopped; ${held}: ${HALTED}` };
        }
        return {
          v: 1,
          ok: false,
          error: `stopped; ${held}, and the responses could not be read back undone: ${cleared}; the broker undoes them at its next reading of the host, then exits, and its unit does not start it again`,
        };
      }
      if (cleared !== null) {
        return {
          v: 1,
          ok: false,
          error: `stopped, and the responses could not be read back undone: ${cleared}; the broker undoes them at its next reading of the host`,
        };
      }
      return { v: 1, ok: true, status: this.statusOf(this.now()) };
    });
    return this.stopNote;
  }

  // Has every handler undo its responses for the stop, and says why the host could not be read back
  // holding none, or null. Each is undone and read back whatever became of the others: a firewall
  // that cannot be changed keeps no unit frozen, nor the reverse.
  private async clearAll(): Promise<string | null> {
    const left: string[] = [];
    for (const handler of this.handlerList()) {
      let why: string | null;
      try {
        why = await handler.clear();
      } catch (error) {
        why = errorMessage(error);
      }
      if (why !== null) left.push(`${handler.action}: ${why}`);
    }
    return left.length === 0 ? null : left.join('; ');
  }

  private responsesEnded(): void {
    for (const handler of this.handlerList()) handler.responsesEnded();
  }

  // Forgets the requests past the horizon, but for those whose response the host may still hold:
  // one in force in the journal while no reading shows it undone, and one ended in a state its
  // handler reads back undone until the journal holds that it was.
  private prune(now: number): void {
    this.book.prune(now, (tracked) => {
      const handler = this.handlerOf(tracked);
      if (handler.undoneStates.includes(tracked.state)) return tracked.undoneAt === undefined;
      return isResponse(tracked) && handler.undoneWhy(tracked) !== null;
    });
  }

  // Writes when a reading first showed undone a response ended in a state its handler reads back
  // undone, so that the request is kept for the horizon past that time across restarts.
  private noteUndone(): void {
    if (this.problem !== null) return;
    const now = this.now();
    for (const tracked of this.book.approved()) {
      if (tracked.undoneAt !== undefined) continue;
      const handler = this.handlerOf(tracked);
      if (!handler.undoneStates.includes(tracked.state)) continue;
      if (handler.undoneWhy(tracked) !== null) continue;
      if (!this.note({ type: 'undone', id: tracked.request.id }, now)) return;
    }
  }

  private handlerOf(tracked: Tracked): ActionHandler {
    return this.handlerFor(tracked.request.action);
  }

  private handlerFor(action: BrokerAction): ActionHandler {
    return this.handlers[action];
  }

  private handlerList(): ActionHandler[] {
    return Object.values(this.handlers);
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
      ...this.handlers['firewall.block_ip'].status(),
      ...this.handlers['systemd.freeze_unit'].status(),
      firewall: this.problemOf(this.handlers['firewall.block_ip']),
      executor: this.problemOf(this.handlers['systemd.freeze_unit']),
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
      if (
        this.book.tripped !== null ||
        BROKER_ACTIONS.some((action) => this.book.shadowTripOf(action) !== null)
      ) {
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
      const views = new Map<string, ShadowPolicyView>();
      const viewOf = (action: BrokerAction, policyHash: string): ShadowPolicyView => {
        const key = `${action} ${policyHash}`;
        const known = views.get(key);
        if (known !== undefined) return known;
        const current = policyHash === hash;
        const fresh: ShadowPolicyView = {
          action,
          policyHash,
          current,
          tripped: current ? this.book.shadowTripOf(action) : null,
          first: null,
          last: null,
          agreed: 0,
          eligibleDenied: 0,
          declinedApproved: 0,
          lapsed: 0,
          pending: 0,
          divergent: [],
        };
        views.set(key, fresh);
        return fresh;
      };
      for (const action of BROKER_ACTIONS) {
        if (this.deps.policy.actions[action]?.automatic?.shadow === true) viewOf(action, hash);
      }
      const evaluated = this.book.shadowed().sort((a, b) => a.requestedAt - b.requestedAt);
      for (const tracked of evaluated) {
        const shadow = tracked.shadow as NonNullable<Tracked['shadow']>;
        const view = viewOf(tracked.request.action, shadow.policyHash);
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
          ...(tracked.request.action === 'systemd.freeze_unit'
            ? { unit: tracked.request.unit }
            : { address: tracked.request.address }),
          id: tracked.request.id,
          issuer: tracked.claims.issuer,
          detection: tracked.claims.rule,
          eligible: shadow.eligible,
          reason: shadow.reason,
          decision: approved ? 'approved' : 'denied',
          by: tracked.by?.user ?? null,
        });
      }
      const order = (view: ShadowPolicyView): number => BROKER_ACTIONS.indexOf(view.action);
      const policies = [...views.values()].sort((a, b) =>
        a.action !== b.action
          ? order(a) - order(b)
          : a.current === b.current
            ? (b.last ?? '').localeCompare(a.last ?? '')
            : a.current
              ? -1
              : 1,
      );
      return {
        v: 1,
        ok: true,
        shadow: { tripped: this.book.tripped ?? this.tripAsked(), policies },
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

  // The requests waiting for an administrator, each with what the host shows of its target now.
  pending(): Promise<AdminAnswer> {
    return this.administered(async () => {
      const now = this.now();
      this.expire(now);
      const pending: PendingView[] = [];
      for (const tracked of this.book.pending(now)) {
        pending.push({
          id: tracked.request.id,
          client: tracked.client.user,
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
          ...(await this.handlerOf(tracked).pendingView(tracked)),
        });
      }
      return { v: 1, ok: true, pending };
    });
  }

  // Closes the journal once the operation under way ended. The operations waiting are not begun.
  close(): Promise<void> {
    this.closing = true;
    return this.serial(() => this.deps.opened.journal.close());
  }
}
