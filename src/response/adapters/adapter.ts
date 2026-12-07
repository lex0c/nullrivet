// What carries a response out: the dry run, which changes nothing, or nftables, which blocks in a
// table of the broker's own. A block counts as carried out only once the firewall was read back
// holding it, and as removed only once it was read back without it.

export interface FirewallBlock {
  // As parseAddress writes it.
  address: string;
  // The request its comment names, or null when it names none.
  id: string | null;
  // How long until the kernel removes it, in milliseconds, or null when it has no timeout.
  endsIn: number | null;
  // The packets it dropped since it was added, as the firewall counts them, or null when it keeps
  // no count. A block in place may never drop one: the address may not send again.
  packets: number | null;
}

export interface FirewallReading {
  blocks: FirewallBlock[];
  // Elements the firewall holds that are no block the broker reads, as one of a set it does not
  // make or of a form it never adds: none must be left for a stop to be read back done.
  others: number;
  // Why the broker's table is not as root makes it, or null: one that does not exist included.
  problem: string | null;
  // Whether the table does not exist, which holds no block.
  missing: boolean;
  // Why traffic may pass the hook a block drops at, as the flows a flowtable offloads, or null:
  // the blocks are not removed by it, and none may be added while it holds.
  bypass: string | null;
}

// Whether `reading` shows no block of the broker's, nor any element it cannot read: the table is
// missing, or it is as root makes it and holds none. A table changed since may drop by a chain, a
// rule or a set of its own, and proves nothing.
export const holdsNone = (
  reading: Pick<FirewallReading, 'blocks' | 'others' | 'problem' | 'missing'>,
  block?: { id: string; address: string },
): boolean =>
  reading.missing ||
  (reading.problem === null &&
    reading.others === 0 &&
    (block === undefined
      ? reading.blocks.length === 0
      : !reading.blocks.some((held) => held.id === block.id && held.address === block.address)));

// Whether `block` ends within `ms`, as the broker adds every block: with a timeout no longer than
// the time its response has left. A block with no timeout never ends.
export const endsWithin = (block: FirewallBlock, ms: number): boolean =>
  block.endsIn !== null && block.endsIn <= ms;

export type AdapterName = 'nftables' | 'dry-run';

export interface ResponseAdapter {
  readonly name: AdapterName;
  // Adds the block of `address` for `seconds`, named by the request's id, and resolves once it was
  // read back. It never extends a block: one already there for the address fails it. It throws
  // OutcomeUnknown when it cannot tell whether the block was added.
  block(block: { id: string; address: string; seconds: number }): Promise<void>;
  // Removes the blocks of these requests, those still there, and resolves once they were read back
  // gone.
  unblock(blocks: readonly { id: string; address: string }[]): Promise<void>;
  // Removes every block, and resolves once the firewall was read back as the broker expects it,
  // holding none, nor any other element: a table that does not exist holds none.
  clear(): Promise<void>;
  // What the firewall holds now, or null for an adapter that has no firewall to read.
  read(): Promise<FirewallReading | null>;
  // Whether a process the adapter started may still change the firewall: one that did not end in
  // time, and could not be ended since.
  busy(): boolean;
}

// The adapter cannot tell whether the firewall changed: its process did not end in time.
export class OutcomeUnknown extends Error {}
