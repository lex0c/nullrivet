import type { ResponseAdapter } from './adapter.ts';

// The adapter of a broker that changes nothing: a response approved is recorded as carried out,
// and what the nftables adapter would have done is logged. It needs no privilege, and has no
// firewall to read back.
export class DryRunAdapter implements ResponseAdapter {
  readonly name = 'dry-run';

  constructor(private readonly log: (line: string) => void) {}

  async block(block: { id: string; address: string; seconds: number }): Promise<void> {
    this.log(
      `dry run: ${block.address} would be blocked for ${block.seconds} seconds, for the request ${block.id}`,
    );
  }

  async unblock(blocks: readonly { id: string; address: string }[]): Promise<void> {
    for (const block of blocks) {
      this.log(
        `dry run: the block of ${block.address}, of the request ${block.id}, would be removed`,
      );
    }
  }

  async clear(): Promise<void> {
    this.log('dry run: every block would be removed');
  }

  async read(): Promise<null> {
    return null;
  }

  busy(): boolean {
    return false;
  }
}
