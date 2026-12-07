import type { ResponseAdapter } from '../engine.ts';

// The adapter of a broker that changes nothing: a response approved is recorded as carried out,
// and what a real adapter would have done is logged. It needs no privilege, and is what the
// broker runs with until its nftables adapter is ready.
export class DryRunAdapter implements ResponseAdapter {
  readonly name = 'dry-run';

  constructor(private readonly log: (line: string) => void) {}

  async block(block: { id: string; address: string; endsAt: number }): Promise<void> {
    this.log(
      `dry run: ${block.address} would be blocked until ${new Date(block.endsAt).toISOString()}, for the request ${block.id}`,
    );
  }
}
