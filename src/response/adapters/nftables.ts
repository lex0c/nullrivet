import { type ChildProcess, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { errorMessage } from '../../errors.ts';
import { stableStringify } from '../../providers/canonical-json.ts';
import { parseNetwork } from '../../sandbox/network/ruleset.ts';
import { MAX_RESPONSE_SECONDS } from '../actions.ts';
import { parseAddress } from '../address.ts';
import { REQUEST_ID } from '../protocol.ts';
import {
  endsWithin,
  type FirewallBlock,
  type FirewallReading,
  holdsNone,
  OutcomeUnknown,
  type ResponseAdapter,
} from './adapter.ts';

// The nftables adapter: a block is an element of one of two sets of a table of the broker's own,
// with a timeout the kernel ends it at, whether or not the broker still runs, and a comment that
// names its request. Root makes the table before the broker starts; the broker only adds elements
// to its sets and removes them, and names no other table in any command; it lists the flowtables
// of every table, which it only reads. Its capability, CAP_NET_ADMIN, would allow more: what it
// does is held by this code alone.

export const TABLE = 'nullrivet_response';
const SET4 = 'block4';
const SET6 = 'block6';
const SET_SIZE = 4096;
const PRIORITY = -10;

// The table as root makes it. A drop in any base chain is final, whatever another table accepts:
// the table blocks alongside a firewall the host has already. The forward chain holds the traffic
// to the containers whose ports the host publishes, which reaches them by DNAT. Each element counts
// the packets it dropped, which tells a block that dropped traffic from one in place alone.
export const FIREWALL_TABLE = `table inet ${TABLE} {
  set ${SET4} { type ipv4_addr; flags timeout; size ${SET_SIZE}; counter; }
  set ${SET6} { type ipv6_addr; flags timeout; size ${SET_SIZE}; counter; }
  chain input { type filter hook input priority ${PRIORITY}; policy accept; ip saddr @${SET4} drop; ip6 saddr @${SET6} drop; }
  chain forward { type filter hook forward priority ${PRIORITY}; policy accept; ip saddr @${SET4} drop; ip6 saddr @${SET6} drop; }
}`;

const MISSING = `the table inet ${TABLE} does not exist`;

export interface NftLimits {
  // How long nft has to end before it is killed: its outcome is then not known.
  timeoutMs: number;
  // How long a killed nft has to be seen ended, before the adapter reports it may still run.
  graceMs: number;
}

const NFT_LIMITS: NftLimits = { timeoutMs: 10_000, graceMs: 5_000 };
// A listing of two sets of 4,096 addresses each, with their comments.
const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
const SHOWN_ERROR_CHARS = 500;

const NFT_LOCATIONS = ['/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft', '/bin/nft'];

export const NFT_NEEDED = `the nftables adapter needs nft: a file of root's, at one of ${NFT_LOCATIONS.join(', ')}, that neither its group nor others can write`;

// The nft of the host: a file of root's that no one else can change, since the broker runs it with
// its capability. Null when there is none.
export const findNft = (): string | null =>
  NFT_LOCATIONS.find((path) => {
    try {
      const info = statSync(path);
      return info.isFile() && info.uid === 0 && (info.mode & 0o022) === 0;
    } catch {
      return false;
    }
  }) ?? null;

interface NftResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const shown = (stderr: string): string =>
  stderr.trim().split('\n')[0]?.slice(0, SHOWN_ERROR_CHARS) ?? '';

// Runs nft, one process at a time from the engine's queue. A process that does not end in time is
// killed with its group; until it is seen to end, `busy` holds, since it could still change the
// firewall after the broker read it.
class NftRunner {
  private alive = 0;

  constructor(
    private readonly command: readonly string[],
    private readonly limits: NftLimits,
  ) {}

  busy(): boolean {
    return this.alive > 0;
  }

  run(args: readonly string[]): Promise<NftResult> {
    return new Promise((resolve, reject) => {
      const [file, ...prefix] = this.command;
      let child: ChildProcess;
      try {
        child = spawn(file as string, [...prefix, ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { LC_ALL: 'C' },
          detached: true,
        });
      } catch (error) {
        reject(error);
        return;
      }
      this.alive += 1;
      let ended = false;
      let settled = false;
      let timedOut = false;
      let stdout = '';
      let stderr = '';
      let grace: ReturnType<typeof setTimeout> | undefined;
      const settle = (done: () => void): void => {
        if (settled) return;
        settled = true;
        done();
      };
      const end = (): void => {
        if (ended) return;
        ended = true;
        this.alive -= 1;
        clearTimeout(timer);
        clearTimeout(grace);
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < SHOWN_ERROR_CHARS * 4) stderr += chunk.toString();
      });
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        } catch {
          // ESRCH: the group ended as it was killed.
        }
        grace = setTimeout(
          () =>
            settle(() =>
              reject(
                new OutcomeUnknown(
                  `nft did not end in ${this.limits.timeoutMs / 1000} seconds, and was not seen to end once killed`,
                ),
              ),
            ),
          this.limits.graceMs,
        );
      }, this.limits.timeoutMs);
      child.once('error', (error) => {
        end();
        settle(() => reject(error));
      });
      // After its output streams closed: the exit can come before their last data.
      child.once('close', (code) => {
        end();
        settle(() =>
          timedOut
            ? reject(
                new OutcomeUnknown(
                  `nft did not end in ${this.limits.timeoutMs / 1000} seconds, and was killed`,
                ),
              )
            : resolve({ code, stdout, stderr }),
        );
      });
    });
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The set of an address, as parseAddress writes it.
const setOf = (address: string): string => {
  const parsed = parseAddress(address);
  if (!parsed.ok || parsed.value !== address) {
    throw new Error(`${address} is not an address as the broker writes one`);
  }
  return address.includes(':') ? SET6 : SET4;
};

const rule = (protocol: 'ip' | 'ip6', set: string): string =>
  stableStringify([
    { match: { op: '==', left: { payload: { protocol, field: 'saddr' } }, right: `@${set}` } },
    { drop: null },
  ]);

const RULES = [rule('ip', SET4), rule('ip6', SET6)].sort();

const SETS: Record<string, string> = { [SET4]: 'ipv4_addr', [SET6]: 'ipv6_addr' };
const CHAINS = ['input', 'forward'];
const SET_STATEMENTS = stableStringify([{ counter: null }]);

// An element as nft lists it: an address alone, or one with its timeout, the time left, its
// comment and its counter. Null for any other, which the broker never adds.
const blockOf = (element: unknown): FirewallBlock | null => {
  const fields = isObject(element) && isObject(element.elem) ? element.elem : { val: element };
  const address = typeof fields.val === 'string' ? parseNetwork(fields.val) : null;
  if (address === null || address.prefix !== (address.family === 4 ? 32 : 128)) return null;
  const left =
    typeof fields.expires === 'number'
      ? fields.expires
      : typeof fields.timeout === 'number'
        ? fields.timeout
        : null;
  const packets = isObject(fields.counter) ? fields.counter.packets : undefined;
  return {
    address: address.address,
    id:
      typeof fields.comment === 'string' && REQUEST_ID.test(fields.comment) ? fields.comment : null,
    endsIn: left === null ? null : left * 1000,
    packets: typeof packets === 'number' ? packets : null,
  };
};

// Whether an object nft lists is of the broker's table.
const ofTable = (body: Record<string, unknown>): boolean =>
  body.family === 'inet' && body.table === TABLE;

const UNREADABLE = `nft listed the table inet ${TABLE} in a form the broker cannot read`;

// The blocks of the table `nft -j list table` lists, and how the table differs from the one root
// makes, if it does: a chain, a rule or a set of another kind, priority or size could let a block
// through, block what the journal does not hold, or count nothing, and a flag, as dormant, could
// keep the table from dropping. The handles nft gives are not compared. A listing the broker
// cannot read throws: its blocks are not known, and are not taken as none.
export const readTable = (text: string): FirewallReading => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(UNREADABLE);
  }
  const items = isObject(parsed) && Array.isArray(parsed.nftables) ? parsed.nftables : null;
  if (items === null) throw new Error(UNREADABLE);
  const problems: string[] = [];
  const blocks: FirewallBlock[] = [];
  let others = 0;
  const sets = new Set<string>();
  const chains = new Set<string>();
  const rules = new Map<string, string[]>(CHAINS.map((chain) => [chain, []]));
  let tables = 0;
  for (const item of items) {
    const kind = isObject(item) ? Object.keys(item)[0] : undefined;
    const body = kind === undefined ? undefined : (item as Record<string, unknown>)[kind];
    if (kind === 'metainfo') continue;
    if (kind === undefined || !isObject(body)) {
      problems.push('it lists an object nft does not name');
      continue;
    }
    if (kind === 'table') {
      tables += 1;
      if (body.family !== 'inet' || body.name !== TABLE) throw new Error(UNREADABLE);
      const flags = Array.isArray(body.flags)
        ? body.flags
        : body.flags === undefined
          ? []
          : [body.flags];
      if (flags.length > 0) problems.push(`it has the flags ${flags.join(', ')}`);
      continue;
    }
    if (!ofTable(body)) throw new Error(UNREADABLE);
    const name = String(body.name ?? body.chain ?? '');
    if (kind === 'set') {
      if (sets.has(name)) problems.push(`it lists its set ${name} twice`);
      sets.add(name);
      const flags = Array.isArray(body.flags) ? body.flags : [];
      const ours = SETS[name] !== undefined;
      if (!ours) problems.push(`it holds a set ${name} it should not`);
      else if (
        body.type !== SETS[name] ||
        flags.length !== 1 ||
        flags[0] !== 'timeout' ||
        body.size !== SET_SIZE ||
        stableStringify(body.stmt ?? null) !== SET_STATEMENTS
      ) {
        problems.push(
          `its set ${name} is not of ${SETS[name]} with timeouts alone, of ${SET_SIZE} elements, and a counter for each`,
        );
      }
      if (body.elem !== undefined && !Array.isArray(body.elem)) throw new Error(UNREADABLE);
      let unread = 0;
      for (const element of body.elem ?? []) {
        const block = ours ? blockOf(element) : null;
        if (block === null) unread += 1;
        else blocks.push(block);
      }
      if (unread > 0 && ours)
        problems.push(`its set ${name} holds an element the broker never adds`);
      others += unread;
    } else if (kind === 'chain') {
      if (chains.has(name)) problems.push(`it lists its chain ${name} twice`);
      chains.add(name);
      if (!CHAINS.includes(name)) problems.push(`it holds a chain ${name} it should not`);
      else if (
        body.type !== 'filter' ||
        body.hook !== name ||
        body.prio !== PRIORITY ||
        body.policy !== 'accept' ||
        body.dev !== undefined
      ) {
        problems.push(
          `its chain ${name} is not a filter of the ${name} hook, of priority ${PRIORITY}, that accepts`,
        );
      }
    } else if (kind === 'rule') {
      rules.get(String(body.chain))?.push(stableStringify(body.expr));
    } else {
      problems.push(`it holds a ${kind} it should not`);
    }
  }
  if (tables !== 1) throw new Error(UNREADABLE);
  for (const set of Object.keys(SETS)) {
    if (!sets.has(set)) problems.push(`it has no set ${set}`);
  }
  for (const chain of CHAINS) {
    if (!chains.has(chain)) problems.push(`it has no chain ${chain}`);
    else if (stableStringify([...(rules.get(chain) ?? [])].sort()) !== stableStringify(RULES)) {
      problems.push(`its chain ${chain} does not hold the two drops of its sets alone`);
    }
  }
  return {
    blocks,
    others,
    problem:
      problems.length === 0
        ? null
        : `the table inet ${TABLE} is not as root makes it: ${problems.join('; ')}`,
    missing: false,
    bypass: null,
  };
};

// The flowtables of the ruleset, as `nft -j list flowtables` lists them: the family, table and
// name of each. A listing the broker cannot read throws.
export const readFlowtables = (text: string): string[] => {
  const unreadable = 'nft listed the flowtables in a form the broker cannot read';
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(unreadable);
  }
  if (!isObject(parsed) || !Array.isArray(parsed.nftables)) throw new Error(unreadable);
  return parsed.nftables
    .map((item: unknown) => (isObject(item) ? item.flowtable : undefined))
    .filter(isObject)
    .map((flowtable) => `${flowtable.family} ${flowtable.table} ${flowtable.name}`);
};

export class NftablesAdapter implements ResponseAdapter {
  readonly name = 'nftables';
  private readonly nft: NftRunner;

  // `command`: nft, by its path; the tests give one that enters a namespace of their own first.
  constructor(command: readonly string[], limits: Partial<NftLimits> = {}) {
    this.nft = new NftRunner(command, { ...NFT_LIMITS, ...limits });
  }

  busy(): boolean {
    return this.nft.busy();
  }

  // The broker's table, and the flowtables of the ruleset: a flow a flowtable offloads leaves the
  // forward hook, and a block of its source no longer drops it. Their tables are not the broker's
  // to change, and while one is there the broker approves nothing.
  async read(): Promise<FirewallReading> {
    const reading = await this.readTable();
    const listed = await this.nft.run(['-j', 'list', 'flowtables']);
    if (listed.code !== 0) {
      throw new Error(`nft could not list the flowtables: ${shown(listed.stderr)}`);
    }
    const flowtables = readFlowtables(listed.stdout);
    return flowtables.length === 0
      ? reading
      : {
          ...reading,
          bypass: `the ruleset holds flowtables, whose flows leave the forward hook a block drops at: ${flowtables.join(', ')}`,
        };
  }

  private async readTable(): Promise<FirewallReading> {
    const result = await this.nft.run(['-j', 'list', 'table', 'inet', TABLE]);
    if (result.code === 0) return readTable(result.stdout);
    if (/No such file or directory/.test(result.stderr)) {
      return { blocks: [], others: 0, problem: MISSING, missing: true, bypass: null };
    }
    throw new Error(`nft could not list the table inet ${TABLE}: ${shown(result.stderr)}`);
  }

  async block(block: { id: string; address: string; seconds: number }): Promise<void> {
    const { id, address, seconds } = block;
    if (!REQUEST_ID.test(id)) throw new Error(`${id} is not the id of a request`);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_RESPONSE_SECONDS) {
      throw new Error(`a block cannot last ${seconds} seconds`);
    }
    const set = setOf(address);
    // create, not add: add would renew the timeout of an element already there, and keep its
    // comment, without a word.
    const result = await this.nft.run([
      'create',
      'element',
      'inet',
      TABLE,
      set,
      `{ ${address} timeout ${seconds}s comment "${id}" }`,
    ]);
    if (result.code !== 0) {
      throw new Error(`nft did not add the block of ${address}: ${shown(result.stderr)}`);
    }
    // Added, and not yet seen: until the sets are read back, the outcome is not known.
    let reading: FirewallReading;
    try {
      reading = await this.readTable();
    } catch (error) {
      throw error instanceof OutcomeUnknown
        ? error
        : new OutcomeUnknown(
            `the block of ${address} was added, and could not be read back: ${errorMessage(error)}`,
          );
    }
    const found = reading.blocks.find((candidate) => candidate.address === address);
    if (found?.id !== id) {
      throw new Error(`the block of ${address} was added, then not read back as the request's`);
    }
    if (!endsWithin(found, seconds * 1000)) {
      throw new Error(`the block of ${address} was read back ending later than it was added for`);
    }
    // Changed since the approval read it, the table may not drop by the block: it is not carried
    // out, and the broker removes it as of a response that failed.
    if (reading.problem !== null) {
      throw new Error(`the block of ${address} was added, and ${reading.problem}`);
    }
  }

  async unblock(blocks: readonly { id: string; address: string }[]): Promise<void> {
    let failure = '';
    // An element that ends between the reading and the deletion fails the whole deletion, which
    // removes none: the sets are read again, and what is left removed, three times at most. The
    // last deletion is read back as well.
    for (let attempt = 0; ; attempt += 1) {
      const present = (await this.readTable()).blocks.filter((held) =>
        blocks.some((block) => block.id === held.id && block.address === held.address),
      );
      if (present.length === 0) return;
      if (attempt === 3) throw new Error(`nft did not remove the blocks: ${failure}`);
      const script = [SET4, SET6]
        .map((set) => [set, present.filter((held) => setOf(held.address) === set)] as const)
        .filter(([, held]) => held.length > 0)
        .map(
          ([set, held]) =>
            `delete element inet ${TABLE} ${set} { ${held.map((one) => one.address).join(', ')} }`,
        )
        .join('; ');
      const result = await this.nft.run([script]);
      failure =
        result.code === 0 ? 'they were read back still there once deleted' : shown(result.stderr);
    }
  }

  // Done once the table is read back as root makes it holding no element, or does not exist: a
  // listing it cannot read fails it, as does an element it cannot read as a block, and a table
  // changed since, which may drop by a rule or a set the broker does not read.
  async clear(): Promise<void> {
    const result = await this.nft.run([
      `flush set inet ${TABLE} ${SET4}; flush set inet ${TABLE} ${SET6}`,
    ]);
    const reading = await this.readTable();
    const left = reading.blocks.length + reading.others;
    if (left > 0) {
      throw new Error(
        `the table still holds ${left} elements${result.code === 0 ? '' : `: ${shown(result.stderr)}`}`,
      );
    }
    if (!holdsNone(reading)) throw new Error(`the sets hold no element, and ${reading.problem}`);
  }

  // Makes the table when it does not exist, as root does before the broker starts, and says why
  // one that exists is not the table root makes, or null. A table that exists keeps its blocks.
  async provision(): Promise<string | null> {
    const reading = await this.readTable();
    if (!reading.missing) return reading.problem;
    const result = await this.nft.run([FIREWALL_TABLE]);
    if (result.code !== 0) {
      throw new Error(`nft did not make the table inet ${TABLE}: ${shown(result.stderr)}`);
    }
    return (await this.readTable()).problem;
  }
}
