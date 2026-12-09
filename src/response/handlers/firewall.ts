import { errorMessage } from '../../errors.ts';
import {
  endsWithin,
  type FirewallBlock,
  type FirewallReading,
  holdsNone,
  OutcomeUnknown,
  type ResponseAdapter,
} from '../adapters/adapter.ts';
import { inRange, PRIVATE_RANGES } from '../address.ts';
import type { BlockActiveView, BlockPendingView, StatusView, UnaccountedView } from '../engine.ts';
import { type HostView, hostProtects } from '../host.ts';
import type { JournalEntry } from '../journal.ts';
import { isTrackedOf, type TrackedOf } from '../limits.ts';
import type { BlockAutomaticPolicy, BlockPolicy } from '../policy.ts';
import type { BlockRequest, BrokerRefusal, RequestState } from '../protocol.ts';
import type { ActionHandler, HandlerContext } from './handler.ts';

// The blocks of `firewall.block_ip`, in a table of the broker's own, by its adapter: nftables, or
// the dry run, which changes nothing. A block counts as carried out only once the firewall was
// read back holding it. The firewall is read back when the broker starts, at every approval, and
// every 30 seconds, and what it holds is held against the journal: a block is never added again by
// a reading, only removed.

export interface FirewallDeps {
  adapter: ResponseAdapter;
  host: () => HostView;
  // How long the adapter has to answer before its outcome counts as not known. The nftables
  // adapter ends its own process sooner; this holds an adapter that would not.
  adapterTimeoutMs?: number;
}

const ADAPTER_TIMEOUT_MS = 30_000;

// How far from its response's end a block may be read back gone, or still there, and be taken as
// ended by the kernel: its timeout is given when nft starts, nft has up to 10 seconds to add it,
// and nft lists the time left to the second.
const END_MARGIN_MS = 15_000;

const BUSY = 'a process of the adapter that did not end in time may still change the firewall';

const iso = (time: number): string => new Date(time).toISOString();

type Block = TrackedOf<'firewall.block_ip'>;

// Whether a response may never fall on `address`: one the host always protects, or one in a
// range the policy protects.
const isProtected = (address: string, limits: BlockPolicy, host: HostView): boolean =>
  hostProtects(host, address) || limits.protected.some((range) => inRange(address, range));

// Whether `address` is private, in no range the policy allows to be blocked. A host's neighbours,
// its clients behind a NAT and its own services are found in private networks, and a block of one
// cuts the host off from them: an operator allows the ranges where an internal threat may be
// contained.
const isPrivate = (address: string, limits: BlockPolicy): boolean =>
  PRIVATE_RANGES.some((range) => inRange(address, range)) &&
  !limits.allowedPrivate.some((range) => inRange(address, range));

export class FirewallHandler implements ActionHandler<'firewall.block_ip'> {
  readonly action = 'firewall.block_ip';
  readonly unhealthy = 'firewall';
  // A block ends by the kernel's timer, which no reading has to confirm, and one lost or failed was
  // read back without it, or is removed as the block of a response the journal ended, which keeps
  // the broker from approving while it stays. A revert or the stop ends a block before its timer:
  // it stays until the broker removes it.
  readonly undoneStates: readonly RequestState[] = ['reverted', 'cleared'];
  // Why the firewall is not as the broker expects it: its table differs from root's, it holds
  // blocks the journal does not account for, it cannot be read, or a process of the adapter may
  // still change it. The broker approves no block while it holds.
  private firewallProblem: string | null = null;
  private unaccountedBlocks: UnaccountedView[] = [];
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
  // The responses carried out since the last reading, which shows nothing of their blocks: the
  // approval reads the firewall before it blocks.
  private readonly carriedSinceReading = new Set<string>();
  // Whether the adapter has no firewall to read, as the dry run: it removes no block.
  private firewallless = false;
  // Why the last reading of the firewall failed, or null: its blocks are then not known, and not
  // taken as none.
  private readFailure: string | null = null;
  // Calls of the adapter given up on before they ended, which may still change the firewall.
  private abandoned = 0;

  constructor(
    private readonly deps: FirewallDeps,
    private readonly context: HandlerContext,
  ) {}

  // Whether the address is one the broker never blocks, or a private one the policy does not allow.
  // A host it cannot read is one whose addresses it cannot tell apart from the request's: the
  // request is refused.
  protection(request: BlockRequest, limits: BlockPolicy): BrokerRefusal | null {
    try {
      if (isProtected(request.address, limits, this.deps.host())) return 'protected';
    } catch (error) {
      this.context.log(`the host's addresses cannot be read: ${errorMessage(error)}`);
      return 'protected';
    }
    return isPrivate(request.address, limits) ? 'private' : null;
  }

  automaticallyProtected(request: BlockRequest, automatic: BlockAutomaticPolicy): boolean {
    return automatic.protected.some((range) => inRange(request.address, range));
  }

  // An address shows nothing more of itself on the host than `protection` reads.
  async targetRefusal(): Promise<null> {
    return null;
  }

  async pendingView(tracked: Block): Promise<BlockPendingView> {
    return { action: this.action, address: tracked.request.address };
  }

  problem(): string | null {
    return this.firewallProblem;
  }

  // The status's fields of the firewall: the adapter, why the firewall keeps the broker from
  // approving, and when it was last read back.
  status(): Pick<StatusView, 'adapter' | 'firewall' | 'readAt'> {
    return {
      adapter: this.deps.adapter.name,
      firewall: this.firewallProblem,
      readAt: this.lastReading === null ? null : iso(this.lastReading.at),
    };
  }

  activeView(tracked: Block): BlockActiveView {
    const blocks = this.lastReading?.blocks;
    const held = blocks?.find(
      (block) => block.id === tracked.request.id && block.address === tracked.request.address,
    );
    return {
      action: this.action,
      address: tracked.request.address,
      held: blocks === undefined ? null : held !== undefined,
      dropped: held?.packets ?? null,
    };
  }

  // The blocks the firewall holds that no response in force of the journal accounts for, and when
  // it was last read back.
  unaccounted(): { unaccounted: UnaccountedView[]; readAt: string | null } {
    return { unaccounted: this.unaccountedBlocks, readAt: this.status().readAt };
  }

  responsesEnded(): void {
    this.endedAtReading = this.readings;
  }

  // Whether a call of the adapter may still change the firewall.
  private busy(): boolean {
    return this.abandoned > 0 || this.deps.adapter.busy();
  }

  // A call of the adapter, given up on when it does not end within the handler's time: its outcome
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

  // Whether the block of a response a revert or a stop ended, or of one still in force in the
  // journal, was read back removed: by a reading of the firewall taken since the last revert or
  // stop, which holds none of it, in a table as root makes it, or no table, while no process of
  // the adapter may still add it back. Its end in the journal is the decision; until a reading
  // shows it, the block may still drop. One ended before this run is read back by its first
  // reading. An adapter with no firewall removes nothing.
  undoneWhy(tracked: Block): string | null {
    if (this.busy()) return BUSY;
    if (this.firewallless) return null;
    if (this.readFailure !== null) return `the firewall cannot be read back: ${this.readFailure}`;
    const reading = this.lastReading;
    if (reading === null || reading.seq <= this.endedAtReading) {
      return 'the firewall was not read back since';
    }
    if (this.carriedSinceReading.has(tracked.request.id)) {
      return 'the firewall was not read back since the block was carried out';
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

  // Reads the firewall back and holds it against the journal. A response carried out whose block
  // is gone before its end is lost, at its end ended; one whose outcome was not known is applied
  // or failed by whether its block is there, once no process of the adapter may still add it.
  // Blocks of responses the journal ended are removed; a block no response in force accounts for,
  // one that ends later than its response, or one that could not be removed keeps the broker from
  // approving until a person looks at it. Under the stop, every block is removed, and the
  // responses in force end as the stop's entry clears them. Nothing is ever added: a block lost
  // stays lost. A broken journal is read, and nothing written or removed on its account. Returns
  // what changed.
  async reconcile(): Promise<string[]> {
    const { context } = this;
    const changes: string[] = [];
    const before = this.firewallProblem;
    let reading: FirewallReading | null;
    let settled = !this.busy();
    try {
      reading = await this.bounded(this.deps.adapter.read());
    } catch (error) {
      this.unread(errorMessage(error), before);
      return changes;
    }
    const present = reading === null ? 0 : reading.blocks.length + reading.others;
    if (reading !== null && context.stopped() && present > 0) {
      let line = `removed ${present} blocks under the stop`;
      try {
        await this.bounded(this.deps.adapter.clear());
      } catch (error) {
        line = `the blocks could not be removed under the stop: ${errorMessage(error)}`;
      }
      changes.push(line);
      context.log(line);
      settled = !this.busy();
      try {
        reading = await this.bounded(this.deps.adapter.read());
      } catch (error) {
        this.unread(errorMessage(error), before);
        return changes;
      }
    }
    this.readFailure = null;
    const now = context.now();
    this.firewallless = reading === null;
    if (reading === null) {
      this.firewallProblem = this.busy() ? BUSY : null;
      this.unaccountedBlocks = [];
      this.logFirewall(before);
      return changes;
    }
    // A call that ended during the reading may have changed the firewall after it: the reading then
    // settles no outcome, and approves nothing, until the next.
    const busy = !settled || this.busy();
    const writes = context.writes();
    const stopped = context.stopped();
    const matched = new Set<FirewallBlock>();
    const unaccounted: UnaccountedView[] = [];
    const leftovers: { tracked: Block; block: FirewallBlock }[] = [];
    const change = (entry: JournalEntry, tracked: Block, what: string): void => {
      if (!writes || !context.note(entry, now)) return;
      const line = `${what}: ${tracked.request.id}, the block of ${tracked.request.address}`;
      changes.push(line);
      context.log(line);
    };
    for (const tracked of this.responses()) {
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
      const known = block.id === null ? undefined : context.get(block.id);
      const ended =
        known !== undefined &&
        isTrackedOf(known, this.action) &&
        known.request.address === block.address &&
        ['failed', 'ended', 'reverted', 'cleared', 'lost'].includes(known.state);
      if (ended && writes) leftovers.push({ tracked: known, block });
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
      const why = await this.undo(leftovers.map((leftover) => leftover.tracked));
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
      context.log(line);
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
    this.unaccountedBlocks = unaccounted;
    this.readings += 1;
    this.carriedSinceReading.clear();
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

  // The responses of the journal that are blocks.
  private responses(): Block[] {
    return this.context
      .responses()
      .filter((tracked): tracked is Block => isTrackedOf(tracked, this.action));
  }

  // A reading that failed: the firewall's blocks are not known, and none is listed.
  private unread(why: string, before: string | null): void {
    this.firewallProblem = `the firewall cannot be read back: ${why}`;
    this.readFailure = why;
    this.lastReading = null;
    this.unaccountedBlocks = [];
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
    this.context.log(
      this.firewallProblem === null
        ? 'the firewall is as the journal holds it again'
        : `the broker approves no block: ${this.firewallProblem}`,
    );
  }

  // Removes the blocks of `tracked`, and says why they could not be read back gone, or null.
  async undo(tracked: readonly Block[]): Promise<string | null> {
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

  // Carries `tracked` out and writes its outcome. One not known in time is read back from the
  // firewall at once, when no process of the adapter may still change it; until then the
  // response is unknown, and counts as in force until it would have ended. A block added and
  // then not read back as asked fails the response, and that reading removes it.
  async carryOut(tracked: Block, endsAt: number): Promise<void> {
    const { context } = this;
    const { id, address } = tracked.request;
    this.carriedSinceReading.add(id);
    // The time left of the response, so that the kernel ends its block no later than its end.
    const seconds = Math.max(1, Math.floor((endsAt - context.now()) / 1000));
    try {
      await this.bounded(this.deps.adapter.block({ id, address, seconds }));
    } catch (error) {
      if (error instanceof OutcomeUnknown) {
        context.log(`the outcome of ${id} is not known: ${errorMessage(error)}`);
        tracked.state = 'unknown';
        // An adapter that did not answer in time is no ground to approve another on its own, even
        // once a reading settles the outcome. The trip is written before that reading writes the
        // outcome: a crash between the two would leave a journal that no longer tells it.
        if (tracked.authorization !== undefined) {
          context.tripBreaker(
            `the outcome of the automatic response ${id} was not known`,
            context.now(),
          );
        }
      } else {
        context.log(`the ${this.deps.adapter.name} adapter failed ${id}: ${errorMessage(error)}`);
        if (!context.note({ type: 'failed', id, error: errorMessage(error) }, context.now())) {
          tracked.state = 'unknown';
        }
      }
      if (this.busy()) {
        const before = this.firewallProblem;
        this.firewallProblem ??= BUSY;
        this.logFirewall(before);
      } else {
        await context.reconcile(this.action);
      }
      return;
    }
    if (!context.note({ type: 'applied', id }, context.now())) tracked.state = 'unknown';
  }

  // Removes every block for the stop, and says why the firewall could not be read back holding
  // none, or null. The blocks are removed while a process of the adapter that did not end in time
  // may still add one, which is then said.
  async clear(): Promise<string | null> {
    try {
      await this.bounded(this.deps.adapter.clear());
    } catch (error) {
      return errorMessage(error);
    }
    // Read back, which also tells again whether the firewall holds what the journal accounts for.
    // A reading that failed is no reading of a firewall holding none.
    await this.context.reconcile(this.action);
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
      this.context.log('removed every block for the stop, and read the firewall back holding none');
    }
    return null;
  }
}
