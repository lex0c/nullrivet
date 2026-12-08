import type { BrokerAction } from '../actions.ts';
import type { ActiveView } from '../engine.ts';
import type { JournalEntry } from '../journal.ts';
import type { Tracked } from '../limits.ts';
import type { PolicyOf } from '../policy.ts';
import type { BrokerRefusal, RequestOf } from '../protocol.ts';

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
  get(id: string): Tracked | undefined;
  // Suspends the automatic approvals.
  tripBreaker(why: string, now: number): void;
  // Reads back the host of every handler, as the engine does between operations.
  reconcile(): Promise<string[]>;
}

export interface ActionHandler<A extends BrokerAction = BrokerAction> {
  readonly action: A;
  // Why a response of `request` may never fall on its target, or null.
  protection(request: RequestOf<A>, limits: PolicyOf<A>): BrokerRefusal | null;
  // Whether the target of `request` is one only an administrator may respond on, by the action's
  // automatic policy.
  automaticallyProtected(
    request: RequestOf<A>,
    automatic: NonNullable<PolicyOf<A>['automatic']>,
  ): boolean;
  // Carries out a response the journal holds approved, until `endsAt`, and writes its outcome.
  carryOut(tracked: Tracked, endsAt: number): Promise<void>;
  // Undoes the responses the journal ended, and says why they could not be read back undone, or
  // null.
  undo(tracked: readonly Tracked[]): Promise<string | null>;
  // Undoes every response for the emergency stop, and says why the host could not be read back
  // holding none, or null.
  clear(): Promise<string | null>;
  // Reads the host back and holds it against the journal. Returns what changed.
  reconcile(): Promise<string[]>;
  // Called once the journal ended responses by a revert or a stop: a reading taken before may
  // still hold them.
  responsesEnded(): void;
  // Why the response a revert or a stop ended is not read back undone, or null.
  undoneWhy(tracked: Tracked): string | null;
  // Why the host is not as the journal holds it, which keeps the broker from approving, or null.
  problem(): string | null;
  // What the last reading held of a response in force.
  held(tracked: Tracked): Pick<ActiveView, 'held' | 'dropped'>;
}
