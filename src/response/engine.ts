import { errorMessage } from '../errors.ts';
import { authorizeEvidence, isProtected } from './authorization.ts';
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
// Every operation, the emergency stop among them, runs one after the other.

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
  now: () => number;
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
  // Why the broker takes no request, or null.
  problem: string | null;
  adapter: string;
  pending: number;
  active: number;
  lastHour: number;
}

export type AdminAnswer =
  | { v: 1; ok: true; request?: RequestAnswer; status?: StatusView; pending?: PendingView[] }
  | { v: 1; ok: false; refusal?: BrokerRefusal; error: string };

const ADAPTER_TIMEOUT_MS = 10_000;

const iso = (time: number): string => new Date(time).toISOString();

class AdapterTimeout extends Error {}

export class ResponseEngine {
  private readonly book: RequestBook;
  private queue: Promise<unknown> = Promise.resolve();
  // Why the broker takes no request and approves none: its journal is broken or tells a story it
  // cannot follow. Null when it takes them.
  private problem: string | null;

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
    this.book.prune(deps.now());
    this.problem = problem;
    if (deps.opened.repaired !== null) deps.log(deps.opened.repaired);
    if (problem !== null) deps.log(`the broker takes no request: ${problem}`);
  }

  // Runs `work` once every operation before it ended.
  private serial<T>(work: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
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
    return this.serial(() => this.takeRequest(client, value));
  }

  private takeRequest(client: Party, value: unknown): RequestAnswer {
    const now = this.deps.now();
    this.book.prune(now);
    const read = readRequest(value);
    if (!read.ok) {
      const named = (value as { id?: unknown } | null)?.id;
      return this.refuse(
        typeof named === 'string' && REQUEST_ID.test(named) ? named : undefined,
        'malformed',
        `a request of ${client.user}: ${read.error}`,
      );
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
    if (isStopped(this.deps.stopPath)) return this.refuse(request.id, 'stopped', why);
    if (this.problem !== null) return this.refuse(request.id, 'journal', why);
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

  // Whether the address is one the broker never blocks. A host it cannot read is one whose
  // addresses it cannot tell apart from the request's: the request is refused.
  private protection(request: BrokerRequest, limits: ActionPolicy): BrokerRefusal | null {
    try {
      return isProtected(request.address, limits, this.deps.host()) ? 'protected' : null;
    } catch (error) {
      this.deps.log(`the host's addresses cannot be read: ${errorMessage(error)}`);
      return 'protected';
    }
  }

  approve(admin: Party, id: string): Promise<AdminAnswer> {
    return this.serial(() => this.takeApproval(admin, id));
  }

  private async takeApproval(admin: Party, id: string): Promise<AdminAnswer> {
    const now = this.deps.now();
    const refused = (refusal: BrokerRefusal, error: string): AdminAnswer => {
      this.deps.log(`refused the approval by ${admin.user} of ${id}: ${refusal}`);
      return { v: 1, ok: false, refusal, error };
    };
    if (isStopped(this.deps.stopPath)) {
      return refused('stopped', 'the broker is stopped; resume it first');
    }
    if (this.problem !== null) return refused('journal', this.problem);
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
    if (outcome !== null) {
      try {
        this.book.take(this.deps.opened.journal.append(outcome, this.deps.now()));
      } catch (error) {
        this.journalFailed(error);
        tracked.state = 'unknown';
      }
    }
    return { v: 1, ok: true, request: this.answerOf(tracked, this.deps.now()) };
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
    return this.serial(() => {
      const now = this.deps.now();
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

  // The emergency stop: no request is taken and none approved until it is resumed. It is kept in a
  // file of its own, which holds when the journal does not.
  stop(admin: Party): Promise<AdminAnswer> {
    return this.serial(() => {
      const now = this.deps.now();
      try {
        writeStop(this.deps.stopPath, admin, now);
      } catch (error) {
        return { v: 1, ok: false, error: `the stop could not be written: ${errorMessage(error)}` };
      }
      this.deps.log(`stopped by ${admin.user}`);
      this.journalNote({ type: 'stopped', by: admin }, now);
      return { v: 1, ok: true, status: this.statusOf(now) };
    });
  }

  resume(admin: Party): Promise<AdminAnswer> {
    return this.serial(() => {
      const now = this.deps.now();
      try {
        clearStop(this.deps.stopPath);
      } catch (error) {
        return { v: 1, ok: false, error: `the stop could not be cleared: ${errorMessage(error)}` };
      }
      this.deps.log(`resumed by ${admin.user}`);
      this.journalNote({ type: 'resumed', by: admin }, now);
      return { v: 1, ok: true, status: this.statusOf(now) };
    });
  }

  // A stop or a resumption, in the journal when it takes entries: the stop file is what holds it.
  private journalNote(entry: { type: 'stopped' | 'resumed'; by: Party }, now: number): void {
    if (this.problem !== null) return;
    try {
      this.deps.opened.journal.append(entry, now);
    } catch (error) {
      this.deps.log(`the ${entry.type} entry could not be written: ${this.journalFailed(error)}`);
    }
  }

  private statusOf(now: number): StatusView {
    return {
      stopped: isStopped(this.deps.stopPath),
      problem: this.problem,
      adapter: this.deps.adapter.name,
      ...(({ held: _, ...counts }) => counts)(this.book.counts(now)),
    };
  }

  status(): Promise<AdminAnswer> {
    return this.serial(() => ({ v: 1, ok: true, status: this.statusOf(this.deps.now()) }));
  }

  pending(): Promise<AdminAnswer> {
    return this.serial(() => {
      const now = this.deps.now();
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
