import { errorMessage } from '../errors.ts';
import { authorizeEvidence, isPrivate, isProtected, MAX_AHEAD_MS } from './authorization.ts';
import type { HostView } from './host.ts';
import { clearStop, isStopped, type OpenedJournal, type Party, writeStop } from './journal.ts';
import { horizonOf, RequestBook, type Tracked } from './limits.ts';
import type { ActionPolicy, BrokerPolicy } from './policy.ts';
import {
  type BrokerRefusal,
  type BrokerRequest,
  REQUEST_ID,
  type RequestAnswer,
  readRequest,
  sameRequest,
} from './protocol.ts';

// The broker's decisions. A client asks for a response on the evidence of a producer it does not
// hold the key of; the broker checks the request against its own policy and the requests before
// it, writes it to the journal and leaves it pending. An administrator approves it, and the broker
// checks it again as it stands then, writes the approval, and only then carries the response out.
// Every operation runs one after the other; the emergency stop holds from the moment it is asked,
// and the operation under way ends first.

export interface ResponseAdapter {
  readonly name: string;
  // Carries out a block of `address` until `endsAt`, named by the request's id. It throws when it
  // failed, and has the engine's `adapterTimeoutMs` to tell; past it the outcome is not known.
  block(block: { id: string; address: string; endsAt: number }): Promise<void>;
}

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
  adapterTimeoutMs?: number;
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
}

export interface StatusView {
  stopped: boolean;
  // Why a stop holds in this run only, as when its file could not be written, or null.
  stopProblem: string | null;
  // Why the broker takes no request, or null.
  problem: string | null;
  // How far the system's clock moved from the broker's, which keeps it from taking requests, or
  // null.
  clock: string | null;
  adapter: string;
  pending: number;
  active: number;
  lastHour: number;
}

export type AdminAnswer =
  | { v: 1; ok: true; request?: RequestAnswer; status?: StatusView; pending?: PendingView[] }
  | { v: 1; ok: false; refusal?: BrokerRefusal; error: string };

const ADAPTER_TIMEOUT_MS = 10_000;

// The operations that may wait at once, of the clients and of the administrators apart: a client
// that closes its connections and asks again cannot queue more, nor hold the administrators'
// operations back by refusing them room.
export const MAX_WAITING = { client: 64, admin: 16 } as const;

const iso = (time: number): string => new Date(time).toISOString();

// The id a line names, when it is one, for the answer to a request refused before it was read.
const idOf = (value: unknown): string | undefined => {
  const named = (value as { id?: unknown } | null)?.id;
  return typeof named === 'string' && REQUEST_ID.test(named) ? named : undefined;
};

class AdapterTimeout extends Error {}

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
  // The journal entry and answer of the stops asked while one waits to be written.
  private stopNote: Promise<AdminAnswer> | null = null;
  private stopProblem: string | null = null;
  private clockProblem: string | null = null;
  // Where the broker's time began: the system's clock when it started, or the latest time the
  // journal holds when that is later, and the monotonic clock then.
  private readonly origin: { time: number; monotonic: number };

  constructor(private readonly deps: EngineDeps) {
    this.book = new RequestBook(horizonOf(Object.values(deps.policy.actions) as ActionPolicy[]));
    let problem = deps.opened.journal.problem();
    for (const record of deps.opened.records) {
      const broken = this.book.take(record);
      if (broken !== null) {
        problem = `the journal at entry ${record.seq}: ${broken}`;
        break;
      }
    }
    this.book.settleUnknown();
    // Taken over every entry, not the last alone, so that no order of the entries' times can set
    // the broker's time back.
    const latest = deps.opened.records.reduce(
      (time, record) => Math.max(time, record.at),
      Number.NEGATIVE_INFINITY,
    );
    this.origin = { time: Math.max(deps.now(), latest), monotonic: deps.monotonic() };
    this.problem = problem;
    if (deps.opened.repaired !== null) deps.log(deps.opened.repaired);
    if (problem !== null) deps.log(`the broker takes no request: ${problem}`);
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
    return this.stoppedHere || isStopped(this.deps.stopPath);
  }

  // Runs `work` once every operation before it ended.
  private serial<T>(work: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // Runs `work` as `serial` does, when the operations of its side waiting leave it room, or
  // answers `busy` at once.
  private admitted<T>(
    side: 'client' | 'admin',
    work: () => Promise<T> | T,
    busy: () => T,
  ): Promise<T> {
    if (this.waiting[side] >= MAX_WAITING[side]) return Promise.resolve(busy());
    this.waiting[side] += 1;
    return this.serial(async () => {
      try {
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

  // Keeps the broker's view of time and of lapsed requests current between operations.
  tick(): Promise<void> {
    return this.serial(() => this.expire(this.now()));
  }

  private answerOf(tracked: Tracked, now: number): RequestAnswer {
    const state = this.book.stateOf(tracked, now);
    return {
      v: 1,
      id: tracked.request.id,
      state,
      ...(state === 'pending' ? { expiresAt: iso(tracked.expiresAt) } : {}),
      ...(tracked.endsAt === undefined ? {} : { endsAt: iso(tracked.endsAt) }),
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

  // Takes a request of `client`, as its connection wrote it.
  request(client: Party, value: unknown): Promise<RequestAnswer> {
    return this.admitted(
      'client',
      () => this.takeRequest(client, value),
      () =>
        this.refuse(
          idOf(value),
          'busy',
          `a request of ${client.user}: ${MAX_WAITING.client} operations of clients wait already`,
        ),
    );
  }

  private takeRequest(client: Party, value: unknown): RequestAnswer {
    const now = this.now();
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
      // A request sent again, as by a client that lost the answer, is answered with its state.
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
    if (request.seconds > limits.maxSeconds) return this.refuse(request.id, 'seconds', why);
    const evidence = authorizeEvidence(request, this.deps.policy, limits, now);
    if (!evidence.ok) return this.refuse(request.id, evidence.refusal, why);
    if (this.book.isConsumed(evidence.claims)) return this.refuse(request.id, 'consumed', why);
    const refusal =
      this.protection(request, limits) ?? this.book.requestRefusal(request, limits, now);
    if (refusal !== null) return this.refuse(request.id, refusal, why);
    const expiresAt = evidence.claims.observedAt + limits.maxEventAgeSeconds * 1000;
    try {
      const record = this.deps.opened.journal.append(
        { type: 'requested', client, request, expiresAt },
        now,
      );
      this.book.take(record);
    } catch (error) {
      return this.refuse(request.id, 'journal', `${why}: ${this.journalFailed(error)}`);
    }
    this.deps.log(`pending ${why} of ${request.seconds} seconds, until ${iso(expiresAt)}`);
    return this.answerOf(this.book.get(request.id) as Tracked, now);
  }

  // Stops the broker on an entry the journal could not write, and gives what failed. The journal
  // tells whether the failure was recorded for the broker's next start.
  private journalFailed(error: unknown): string {
    this.problem = this.deps.opened.journal.problem() ?? `the journal: ${errorMessage(error)}`;
    this.deps.log(`the broker takes no request: ${this.problem}`);
    return errorMessage(error);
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

  // An administrator's operation, or `busy` when too many wait.
  private administered(work: () => Promise<AdminAnswer> | AdminAnswer): Promise<AdminAnswer> {
    return this.admitted('admin', work, () => ({
      v: 1,
      ok: false,
      refusal: 'busy',
      error: `${MAX_WAITING.admin} operations of administrators wait already`,
    }));
  }

  approve(admin: Party, id: string): Promise<AdminAnswer> {
    return this.administered(() => this.takeApproval(admin, id));
  }

  private async takeApproval(admin: Party, id: string): Promise<AdminAnswer> {
    const now = this.now();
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
    const outcome = await this.carryOut(tracked, endsAt);
    const after = this.now();
    if (outcome !== null) {
      try {
        this.book.take(this.deps.opened.journal.append(outcome, after));
      } catch (error) {
        this.journalFailed(error);
        tracked.state = 'unknown';
      }
    }
    return { v: 1, ok: true, request: this.answerOf(tracked, after) };
  }

  // The outcome of carrying `tracked` out, for the journal, or null when it is not known in time:
  // the request is then unknown, and counts as in force until it would have ended.
  private async carryOut(
    tracked: Tracked,
    endsAt: number,
  ): Promise<
    { type: 'applied'; id: string } | { type: 'failed'; id: string; error: string } | null
  > {
    const { id, address } = tracked.request;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.deps.adapter.block({ id, address, endsAt }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new AdapterTimeout()),
            this.deps.adapterTimeoutMs ?? ADAPTER_TIMEOUT_MS,
          );
        }),
      ]);
      return { type: 'applied', id };
    } catch (error) {
      if (error instanceof AdapterTimeout) {
        this.deps.log(
          `the outcome of ${id} is not known: the ${this.deps.adapter.name} adapter did not answer in time`,
        );
        tracked.state = 'unknown';
        return null;
      }
      this.deps.log(`the ${this.deps.adapter.name} adapter failed ${id}: ${errorMessage(error)}`);
      return { type: 'failed', id, error: errorMessage(error) };
    } finally {
      clearTimeout(timer);
    }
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

  // The emergency stop: no request is taken and none approved until it is resumed. It holds from
  // the moment it is asked, before its file is written and before the operations already waiting
  // run, which it refuses; the operation under way ends first. Its file keeps it across restarts
  // and holds when the journal does not. A stop whose file cannot be written holds in this run all
  // the same, and the administrator is told that a restart would end it.
  stop(admin: Party): Promise<AdminAnswer> {
    this.stoppedHere = true;
    this.stopGeneration += 1;
    const askedAt = this.now();
    try {
      const left = writeStop(this.deps.stopPath, admin, askedAt);
      this.stopProblem = null;
      if (left !== null) this.deps.log(`the stop holds, without who asked it: ${left}`);
    } catch (error) {
      this.stopProblem = `its file could not be written, and a restart would end it: ${errorMessage(error)}`;
    }
    this.deps.log(
      `stopped by ${admin.user}${this.stopProblem === null ? '' : `, in this run only: ${this.stopProblem}`}`,
    );
    // The stops asked while one waits for its entry share that entry, the first's, and its answer,
    // which tells the stop as it stands when the entry is written: each holds already, and the
    // queue keeps one operation for them all.
    this.stopNote ??= this.serial(() => {
      this.stopNote = null;
      const now = this.now();
      this.journalNote({ type: 'stopped', by: admin, askedAt }, now);
      return this.stopProblem === null
        ? { v: 1, ok: true, status: this.statusOf(now) }
        : { v: 1, ok: false, error: `stopped in this run only: ${this.stopProblem}` };
    });
    return this.stopNote;
  }

  // Ends the stop, after the operations that wait before it: those asked while it held stay
  // refused. A stop asked after the resume, while it waited, is the later decision, and holds.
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
      const now = this.now();
      try {
        clearStop(this.deps.stopPath);
      } catch (error) {
        return { v: 1, ok: false, error: `the stop could not be cleared: ${errorMessage(error)}` };
      }
      this.stoppedHere = false;
      this.stopProblem = null;
      this.deps.log(`resumed by ${admin.user}`);
      this.journalNote({ type: 'resumed', by: admin }, now);
      return { v: 1, ok: true, status: this.statusOf(now) };
    });
  }

  // A stop or a resumption, in the journal when it takes entries: the stop file is what holds it.
  private journalNote(
    entry: { type: 'stopped'; by: Party; askedAt: number } | { type: 'resumed'; by: Party },
    now: number,
  ): void {
    if (this.problem !== null) return;
    try {
      this.deps.opened.journal.append(entry, now);
    } catch (error) {
      this.deps.log(`the ${entry.type} entry could not be written: ${this.journalFailed(error)}`);
    }
  }

  private statusOf(now: number): StatusView {
    return {
      stopped: this.isStopped(),
      stopProblem: this.stopProblem,
      problem: this.problem,
      clock: this.clockProblem,
      adapter: this.deps.adapter.name,
      ...(({ held: _, ...counts }) => counts)(this.book.counts(now)),
    };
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
        })),
      };
    });
  }

  close(): Promise<void> {
    return this.serial(() => this.deps.opened.journal.close());
  }
}
