import { dlopen, FFIType } from 'bun:ffi';
import { generateKeyPairSync, type KeyObject, randomUUID, sign } from 'node:crypto';
import { closeSync, openSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import type { FirewallReading, ResponseAdapter } from '../../src/response/adapters/adapter.ts';
import { ATTESTATION_SIGNING_PREFIX } from '../../src/response/evidence.ts';
import { type BrokerPolicy, type PolicyUsers, parsePolicy } from '../../src/response/policy.ts';

// A policy, a producer's key, and the requests and evidence of the broker's tests.

// Makes every later write of the file this process holds open at `path` fail, as a full disk
// does: its descriptor is pointed at /dev/full, whose writes fail with ENOSPC.
export const failWrites = (path: string): void => {
  const target = realpathSync(path);
  const fd = readdirSync('/proc/self/fd')
    .map(Number)
    .find((candidate) => {
      try {
        return readlinkSync(`/proc/self/fd/${candidate}`) === target;
      } catch {
        return false;
      }
    });
  if (fd === undefined) throw new Error(`${path} is not open`);
  const full = openSync('/dev/full', 'w');
  const libc = dlopen('libc.so.6', {
    dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  try {
    if (libc.symbols.dup2(full, fd) !== fd) throw new Error(`dup2 failed for ${path}`);
  } finally {
    closeSync(full);
    libc.close();
  }
};

// A firewall in memory, which the engine reads back as it reads the nftables sets: its blocks end
// by the time `now` gives, as the kernel's timers do, which no change of the system's clock moves.
export class MemoryFirewall implements ResponseAdapter {
  readonly name = 'nftables';
  blocks: { address: string; id: string | null; endsAt: number | null; packets?: number }[] = [];
  // Elements no block, as of a set the broker does not make, which no clear removes.
  others = 0;
  // How the next readings find the table different from root's, or null.
  problem: string | null = null;
  // Whether the next readings find no table.
  missing = false;
  // Why the next readings find traffic that passes the blocks, as of a flowtable, or null.
  bypass: string | null = null;
  // Why the next blocks fail, as nft would refuse them, or null.
  blockFailure: string | null = null;
  // Why the next readings and removals fail, as an nft that cannot run, or null.
  failure: string | null = null;
  // Why the next removals of named blocks fail, the readings still answering, or null.
  unblockFailure: string | null = null;
  // Awaited before a block is added, which waits for it.
  hold: (() => Promise<void>) | null = null;
  // Awaited before the firewall is read.
  readHold: (() => Promise<void>) | null = null;
  // Whether a process of the adapter may still change the firewall.
  running = false;

  constructor(private readonly now: () => number) {}

  private current() {
    const now = this.now();
    this.blocks = this.blocks.filter((block) => block.endsAt === null || block.endsAt > now);
    return this.blocks;
  }

  async block(block: { id: string; address: string; seconds: number }): Promise<void> {
    if (this.hold !== null) await this.hold();
    if (this.blockFailure !== null) throw new Error(this.blockFailure);
    if (this.current().some((held) => held.address === block.address)) {
      throw new Error(`the block of ${block.address} exists`);
    }
    this.blocks.push({
      address: block.address,
      id: block.id,
      endsAt: this.now() + block.seconds * 1000,
    });
  }

  async unblock(blocks: readonly { id: string; address: string }[]): Promise<void> {
    if (this.failure !== null) throw new Error(this.failure);
    if (this.unblockFailure !== null) throw new Error(this.unblockFailure);
    this.blocks = this.current().filter(
      (held) => !blocks.some((block) => block.id === held.id && block.address === held.address),
    );
  }

  async clear(): Promise<void> {
    if (this.failure !== null) throw new Error(this.failure);
    this.blocks = [];
    if (this.others > 0) throw new Error(`the table still holds ${this.others} elements`);
  }

  async read(): Promise<FirewallReading> {
    if (this.readHold !== null) await this.readHold();
    if (this.failure !== null) throw new Error(this.failure);
    return {
      blocks: this.current().map((block) => ({
        address: block.address,
        id: block.id,
        endsIn: block.endsAt === null ? null : block.endsAt - this.now(),
        packets: block.packets ?? null,
      })),
      others: this.others,
      problem: this.problem,
      missing: this.missing,
      bypass: this.bypass,
    };
  }

  busy(): boolean {
    return this.running;
  }
}

export const T0 = Date.parse('2026-12-07T13:00:00Z');
export const producer = generateKeyPairSync('ed25519');
export const stranger = generateKeyPairSync('ed25519');
export const CLIENT = { uid: 1001, user: 'secops' };
export const ADMIN = { uid: 0, user: 'root' };

export const ACTION = {
  mode: 'approval',
  scope: 'host',
  maxSeconds: 1800,
  minSeverity: 'high',
  maxEventAgeSeconds: 900,
  perHour: 20,
  maxActive: 100,
  cooldownSeconds: 3600,
  maxBlockedSecondsPerAddressPerDay: 1800,
  protected: ['198.51.100.0/24'],
};

export const POLICY_USERS: PolicyUsers = {
  uidOf: (name) => ({ secops: 1001, other: 1003, root: 0 })[name] ?? null,
  ownUid: 990,
  overflowUid: 65_534,
};

// The policy's document, as an operator writes it.
export const policyDocument = (
  action: Record<string, unknown> = {},
  detections = ['1000001:1'],
  users: { clients: string[]; admins: string[] } = { clients: ['secops'], admins: ['root'] },
  adapter = 'dry-run',
) => ({
  v: 1,
  adapter,
  asset: 'vm01',
  clients: users.clients.map((user) => ({ user })),
  admins: users.admins.map((user) => ({ user })),
  issuers: {
    'suricata-vm01': {
      sources: ['suricata'],
      keys: {
        'suricata-2026-12': producer.publicKey
          .export({ format: 'der', type: 'spki' })
          .toString('base64'),
      },
      detections,
    },
  },
  actions: { 'firewall.block_ip': { ...ACTION, ...action } },
});

export const policyOf = (
  action: Record<string, unknown> = {},
  detections = ['1000001:1'],
  users?: { clients: string[]; admins: string[] },
): BrokerPolicy => {
  const result = parsePolicy(
    JSON.stringify(policyDocument(action, detections, users)),
    POLICY_USERS,
  );
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

export const claims = (over: Record<string, unknown> = {}) => ({
  issuer: 'suricata-vm01',
  sensor: 'run-1',
  asset: 'vm01',
  source: 'suricata',
  severity: 'high',
  role: 'inbound-source',
  address: '203.0.113.77',
  rule: '1000001:1',
  flow: '1',
  observedAt: new Date(T0).toISOString(),
  ...over,
});

export const evidence = (
  over: Record<string, unknown> = {},
  key: KeyObject = producer.privateKey,
  keyId = 'suricata-2026-12',
) => attest(claims(over), key, keyId);

// An attestation of `claimed`, signed with `key` as a producer signs one.
export const attest = (claimed: Record<string, unknown>, key: KeyObject, keyId: string) => {
  const payload = JSON.stringify(claimed);
  return {
    v: 1,
    payload: Buffer.from(payload).toString('base64url'),
    keyId,
    signature: sign(
      null,
      Buffer.concat([Buffer.from(ATTESTATION_SIGNING_PREFIX), Buffer.from(payload)]),
      key,
    ).toString('base64url'),
  };
};

export const request = (
  over: Record<string, unknown> = {},
  given: Record<string, unknown> = evidence(),
): Record<string, unknown> => ({
  v: 1,
  type: 'request',
  id: randomUUID(),
  action: 'firewall.block_ip',
  address: '203.0.113.77',
  seconds: 900,
  rule: 'inbound',
  session: '1a2b3c4d5e6f',
  finding: 1,
  rationale: 'Path traversal from this address.',
  evidence: given,
  ...over,
});

// The automatic policy of the broker's tests, narrower than ACTION.
export const AUTOMATIC = {
  detections: { 'suricata-vm01': ['1000001:1'] },
  minSeverity: 'high',
  maxEventAgeSeconds: 300,
  maxSeconds: 900,
  maxActive: 5,
  perHour: 10,
  protected: ['203.0.113.128/25'],
  breaker: { maxRequests: 15, windowSeconds: 600, maxFailures: 2 },
};

// The issuer lists two detections, of which the automatic policy takes the first alone.
const DETECTIONS = ['1000001:1', '1000002:1'];

export const automaticPolicy = (
  automatic: Record<string, unknown> = {},
  action: Record<string, unknown> = {},
) =>
  policyOf({ mode: 'automatic', automatic: { ...AUTOMATIC, ...automatic }, ...action }, DETECTIONS);

export const shadowPolicy = (
  automatic: Record<string, unknown> = {},
  action: Record<string, unknown> = {},
) =>
  policyOf(
    { mode: 'approval', automatic: { ...AUTOMATIC, shadow: true, ...automatic }, ...action },
    DETECTIONS,
  );

// A request of a client whose rule allows the automatic mode, for `address`, on evidence of it
// with the claims `observed`.
export const automaticOf = (
  address = '203.0.113.77',
  observed: Record<string, unknown> = {},
  over: Record<string, unknown> = {},
) =>
  request(
    { address, mode: 'automatic', ...over },
    evidence({ address, flow: address, ...observed }),
  );
