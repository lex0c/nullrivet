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
}

export interface FirewallReading {
  blocks: FirewallBlock[];
  // Why the firewall is not as the broker expects it, or null.
  problem: string | null;
}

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
  // Removes every block, and resolves once the firewall was read back holding none.
  clear(): Promise<void>;
  // What the firewall holds now, or null for an adapter that has no firewall to read.
  read(): Promise<FirewallReading | null>;
  // Whether a process the adapter started may still change the firewall: one that did not end in
  // time, and could not be ended since.
  busy(): boolean;
}

// The adapter cannot tell whether the firewall changed: its process did not end in time.
export class OutcomeUnknown extends Error {}
