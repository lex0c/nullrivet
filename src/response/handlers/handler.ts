import type { BrokerAction } from '../actions.ts';
import type { ActiveViewOf, PendingViewOf } from '../engine.ts';
import type { AttestationClaims } from '../evidence.ts';
import type { JournalEntry } from '../journal.ts';
import type { Tracked, TrackedOf } from '../limits.ts';
import type { PolicyOf } from '../policy.ts';
import type { BrokerRefusal, RequestOf, RequestState } from '../protocol.ts';

// What carries out the responses of one action, and holds what it carried out against the
// journal. The engine owns a request's lifecycle, the same for every action: the checks of its
// evidence and of the policy's limits, the journal, the approvals, the automatic policy and its
// breaker, and the emergency stop. A handler owns what differs by action: what a response may
// never fall on, how it is carried out and undone, and how the host is read back to tell what it
// holds. A handler writes to the journal only through the engine.

// The engine's services to a handler, called while an operation of the engine runs.
export interface HandlerContext {
  // The broker's time.
  now(): number;
  log(line: string): void;
  // Whether the journal takes entries: of a broken one, nothing is written or removed on its
  // account.
  writes(): boolean;
  // Writes `entry` and takes it, or stops the broker when it cannot be written.
  note(entry: JournalEntry, now: number): boolean;
  // Whether the emergency stop holds.
  stopped(): boolean;
  // The requests of the journal that were approved and have not ended there, of every action.
  responses(): Tracked[];
  // The requests of the journal that were approved, in force or ended, of every action.
  approved(): Tracked[];
  get(id: string): Tracked | undefined;
  // Suspends the automatic approvals.
  tripBreaker(why: string, now: number): void;
  // Reads back the host of the handler of `action`, as the engine does between operations.
  reconcile(action: BrokerAction): Promise<string[]>;
}

export interface ActionHandler<A extends BrokerAction = BrokerAction> {
  readonly action: A;
  // The refusal of an approval while `problem` holds, and the reason the automatic policy declines
  // with: of the firewall, or of the executor.
  readonly unhealthy: 'firewall' | 'executor';
  // The states a response ends in that may leave it in force on the host until a reading shows it
  // undone: a client is told whether one was, by `undoneWhy`.
  readonly undoneStates: readonly RequestState[];
  // Why a response of `request` may never fall on its target, or null.
  protection(request: RequestOf<A>, limits: PolicyOf<A>): BrokerRefusal | null;
  // Why the target of `request`, as the host shows it now, cannot take its response, or null. Read
  // before a request is taken and again before it is approved, once every other check passed.
  targetRefusal(
    request: RequestOf<A>,
    claims: AttestationClaims,
  ): Promise<{ refusal: BrokerRefusal; why: string } | null>;
  // Whether the target of `request` is one only an administrator may respond on, by the action's
  // automatic policy.
  automaticallyProtected(
    request: RequestOf<A>,
    automatic: NonNullable<PolicyOf<A>['automatic']>,
  ): boolean;
  // Carries out a response the journal holds approved, until `endsAt`, and writes its outcome.
  carryOut(tracked: TrackedOf<A>, endsAt: number): Promise<void>;
  // Undoes the responses the journal ended, and says why they could not be read back undone, or
  // null.
  undo(tracked: readonly TrackedOf<A>[]): Promise<string | null>;
  // Undoes every response for the emergency stop, and says why the host could not be read back
  // holding none, or null.
  clear(): Promise<string | null>;
  // Reads the host back for the reading between operations, outside the broker's queue, so that no
  // operation waits for a host slow to answer. A handler without it reads its host within the
  // queue.
  readAhead?(): Promise<void>;
  // Of a handler that reads ahead: whether what the broker holds of its host rests on a reading,
  // answered or not, that no change of the host by the broker or reading within the queue
  // followed, so that an evaluation may rest on it in place of a reading of its own.
  readCurrent?(): boolean;
  // Reads the host back and holds it against the journal. Returns what changed. With `ahead`, the
  // reading between operations, it holds what `readAhead` read instead, unless the host was
  // changed or read within the queue since that reading was asked: it then holds nothing, and
  // returns null.
  reconcile(ahead?: boolean): Promise<string[] | null>;
  // Called once the journal ended responses by a revert or a stop: a reading taken before may
  // still hold them.
  responsesEnded(): void;
  // Why a response ended in one of `undoneStates`, or still in force in the journal, is not read
  // back undone, or null.
  undoneWhy(tracked: TrackedOf<A>): string | null;
  // Why the host is not as the journal holds it, which keeps the broker from approving a response
  // of the action, or null.
  problem(): string | null;
  // The target of a request waiting for an administrator, and what the host shows of it now.
  pendingView(tracked: TrackedOf<A>): Promise<PendingViewOf<A>>;
  // The target of a response in force, and what the last reading held of it.
  activeView(tracked: TrackedOf<A>): ActiveViewOf<A>;
}
