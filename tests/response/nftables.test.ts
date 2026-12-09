import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OutcomeUnknown } from '../../src/response/adapters/adapter.ts';
import {
  FIREWALL_TABLE,
  NftablesAdapter,
  readFlowtables,
  readTable,
  TABLE,
} from '../../src/response/adapters/nftables.ts';
import { ResponseEngine } from '../../src/response/engine.ts';
import { Journal } from '../../src/response/journal.ts';
import { networkTools } from '../../src/sandbox/network/namespace.ts';
import {
  namespaceTestsRun,
  PEER_ADDRESSES,
  startNamespaces,
  type TestNamespaces,
} from '../helpers/netns.ts';
import { ADMIN, CLIENT, evidence, policyOf, request, T0 } from './fixtures.ts';

// The table as `nft -j list table` gives it.
const listing = (...items: unknown[]): string =>
  JSON.stringify({
    nftables: [{ metainfo: {} }, { table: { family: 'inet', name: TABLE } }, ...items],
  });

const set = (
  name: string,
  type: string,
  elem?: unknown[],
  flags = ['timeout'],
  over: Record<string, unknown> = {},
) => ({
  set: {
    family: 'inet',
    table: TABLE,
    name,
    type,
    handle: 3,
    size: 4096,
    flags,
    ...(elem === undefined ? {} : { elem }),
    stmt: [{ counter: null }],
    ...over,
  },
});
const chain = (name: string, over: Record<string, unknown> = {}) => ({
  chain: {
    family: 'inet',
    table: TABLE,
    name,
    handle: 1,
    type: 'filter',
    hook: name,
    prio: -10,
    policy: 'accept',
    ...over,
  },
});
const rule = (chainName: string, expr: unknown[]) => ({
  rule: { family: 'inet', table: TABLE, chain: chainName, expr },
});
const drop = (chainName: string, protocol: 'ip' | 'ip6') =>
  rule(chainName, [
    {
      match: {
        op: '==',
        left: { payload: { protocol, field: 'saddr' } },
        right: protocol === 'ip' ? '@block4' : '@block6',
      },
    },
    { drop: null },
  ]);
const SETS = [set('block4', 'ipv4_addr'), set('block6', 'ipv6_addr')];
const CHAINS = [
  chain('input'),
  chain('forward'),
  drop('input', 'ip'),
  drop('input', 'ip6'),
  drop('forward', 'ip'),
  drop('forward', 'ip6'),
];

describe('readTable', () => {
  test('reads the blocks with their requests and the time they have left', () => {
    const id = randomUUID();
    expect(
      readTable(
        listing(
          set('block4', 'ipv4_addr', [
            {
              elem: {
                val: '203.0.113.77',
                timeout: 900,
                expires: 899,
                comment: id,
                counter: { packets: 3, bytes: 252 },
              },
            },
            '203.0.113.9',
          ]),
          set('block6', 'ipv6_addr', [
            { elem: { val: '2001:db8::77', timeout: 60, comment: 'by hand' } },
          ]),
          ...CHAINS,
        ),
      ),
    ).toEqual({
      blocks: [
        { address: '203.0.113.77', id, endsIn: 899_000, packets: 3 },
        { address: '203.0.113.9', id: null, endsIn: null, packets: null },
        { address: '2001:db8:0:0:0:0:0:77', id: null, endsIn: 60_000, packets: null },
      ],
      others: 0,
      problem: null,
      missing: false,
      bypass: null,
    });
  });

  test('says how a table differs from the one root makes', () => {
    const cases: [unknown[], string][] = [
      [[SETS[0], ...CHAINS], 'it has no set block6'],
      [
        [
          set('block4', 'ipv4_addr', [{ prefix: { addr: '203.0.113.0', len: 24 } }]),
          SETS[1],
          ...CHAINS,
        ],
        'its set block4 holds an element the broker never adds',
      ],
      [[...SETS, ...CHAINS.slice(0, -1)], 'its chain forward does not hold the two drops'],
      [
        [...SETS, ...CHAINS, rule('input', [{ accept: null }])],
        'its chain input does not hold the two drops',
      ],
      [[...SETS, ...CHAINS, chain('output')], 'it holds a chain output it should not'],
      [
        [set('block4', 'ipv4_addr', undefined, ['timeout', 'interval']), SETS[1], ...CHAINS],
        'its set block4 is not of ipv4_addr with timeouts alone',
      ],
      [
        [set('block4', 'ipv4_addr', undefined, ['timeout'], { size: 65_535 }), SETS[1], ...CHAINS],
        'its set block4 is not of ipv4_addr with timeouts alone, of 4096 elements',
      ],
      [
        [
          set('block4', 'ipv4_addr', undefined, ['timeout'], { stmt: undefined }),
          SETS[1],
          ...CHAINS,
        ],
        'and a counter for each',
      ],
      [
        [...SETS, chain('input', { prio: 0 }), ...CHAINS.slice(1)],
        'its chain input is not a filter of the input hook, of priority -10, that accepts',
      ],
      [
        [...SETS, chain('forward', { policy: 'drop' }), ...CHAINS.slice(0, 1), ...CHAINS.slice(2)],
        'its chain forward is not a filter of the forward hook, of priority -10, that accepts',
      ],
    ];
    for (const [items, problem] of cases) {
      expect(readTable(listing(...items)).problem).toContain(problem);
    }
    const dormant = JSON.stringify({
      nftables: [
        { table: { family: 'inet', name: TABLE, flags: ['dormant'] } },
        ...SETS,
        ...CHAINS,
      ],
    });
    expect(readTable(dormant).problem).toContain('it has the flags dormant');
  });

  test('counts the elements it cannot read as blocks, which no stop may leave', () => {
    const reading = readTable(
      listing(
        set('block4', 'ipv4_addr', [{ prefix: { addr: '203.0.113.0', len: 24 } }, '203.0.113.9']),
        SETS[1],
        set('extra', 'ipv4_addr', ['198.51.100.1', '198.51.100.2']),
        ...CHAINS,
      ),
    );
    expect(reading.blocks.map((block) => block.address)).toEqual(['203.0.113.9']);
    expect(reading.others).toBe(3);
    expect(reading.problem).toContain('its set block4 holds an element the broker never adds');
    expect(reading.problem).toContain('it holds a set extra it should not');
  });

  test('throws on a listing it cannot read, whose blocks are not known', () => {
    const unreadable = `nft listed the table inet ${TABLE} in a form the broker cannot read`;
    for (const text of [
      'not json',
      '{"nftables": {}}',
      JSON.stringify({ nftables: [...SETS, ...CHAINS] }),
      listing(set('block4', 'ipv4_addr', undefined, ['timeout'], { elem: {} })),
      listing(set('block4', 'ipv4_addr', undefined, ['timeout'], { table: 'other' })),
      JSON.stringify({ nftables: [{ table: { family: 'ip', name: TABLE } }, ...SETS, ...CHAINS] }),
    ]) {
      expect(() => readTable(text)).toThrow(unreadable);
    }
  });
});

describe('readFlowtables', () => {
  test('names each flowtable of the ruleset, and throws on a listing it cannot read', () => {
    expect(readFlowtables(JSON.stringify({ nftables: [{ metainfo: {} }] }))).toEqual([]);
    expect(
      readFlowtables(
        JSON.stringify({
          nftables: [
            { metainfo: {} },
            { flowtable: { family: 'inet', table: 'filter', name: 'f', hook: 'ingress', prio: 0 } },
          ],
        }),
      ),
    ).toEqual(['inet filter f']);
    expect(() => readFlowtables('{}')).toThrow('nft listed the flowtables in a form');
  });
});

describe('the nftables adapter', () => {
  test('gives an outcome not known when nft does not end in time, and is busy until it ends', async () => {
    const tools = networkTools();
    if (typeof tools === 'string') return;
    const adapter = new NftablesAdapter([tools.sh, '-c', 'exec sleep 10', 'nft'], {
      timeoutMs: 200,
      graceMs: 2_000,
    });
    const blocking = adapter.block({ id: randomUUID(), address: '203.0.113.77', seconds: 60 });
    expect(adapter.busy()).toBe(true);
    const error = await blocking.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OutcomeUnknown);
    expect((error as Error).message).toBe('nft did not end in 0.2 seconds, and was killed');
    expect(adapter.busy()).toBe(false);
  });

  test('reads the sets back after its last deletion, before it says the blocks are left', async () => {
    const tools = networkTools();
    if (typeof tools === 'string') return;
    const dir = mkdtempSync(join(tmpdir(), 'nft-'));
    try {
      const id = randomUUID();
      writeFileSync(
        join(dir, 'held.json'),
        listing(
          set('block4', 'ipv4_addr', [{ elem: { val: '203.0.113.77', comment: id } }]),
          SETS[1],
          ...CHAINS,
        ),
      );
      writeFileSync(join(dir, 'empty.json'), listing(...SETS, ...CHAINS));
      // An nft whose first two deletions fail, as on elements that end in between, and whose third
      // removes the block.
      writeFileSync(
        join(dir, 'nft'),
        [
          'dir=$1; shift',
          'if [ "$1" = -j ]; then',
          '  if [ -e "$dir/deleted" ]; then cat "$dir/empty.json"; else cat "$dir/held.json"; fi',
          '  exit 0',
          'fi',
          'echo x >> "$dir/deletions"',
          'if [ "$(wc -l < "$dir/deletions")" -lt 3 ]; then echo "Error: No such file or directory" >&2; exit 1; fi',
          'touch "$dir/deleted"',
        ].join('\n'),
      );
      const adapter = new NftablesAdapter([tools.sh, join(dir, 'nft'), dir]);
      await adapter.unblock([{ id, address: '203.0.113.77' }]);
      expect(readFileSync(join(dir, 'deletions'), 'utf8')).toBe('x\nx\nx\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fails a clear whose flush failed and whose table it cannot read back', async () => {
    const tools = networkTools();
    if (typeof tools === 'string') return;
    const adapter = new NftablesAdapter([
      tools.sh,
      '-c',
      'if [ "$1" = -j ]; then echo "not json"; exit 0; fi; echo "Error: Could not process rule" >&2; exit 1',
      'nft',
    ]);
    await expect(adapter.clear()).rejects.toThrow('in a form the broker cannot read');
  });

  test('fails a block read back in a table changed since, which may not drop by it', async () => {
    const tools = networkTools();
    if (typeof tools === 'string') return;
    const id = randomUUID();
    const listed = join(mkdtempSync(join(tmpdir(), 'nft-listing-')), 'table.json');
    writeFileSync(
      listed,
      listing(
        set('block4', 'ipv4_addr', [
          { elem: { val: '203.0.113.77', timeout: 60, expires: 60, comment: id } },
        ]),
        SETS[1],
        ...CHAINS,
        chain('extra', { hook: 'input' }),
      ),
    );
    const adapter = new NftablesAdapter([
      tools.sh,
      '-c',
      `if [ "$1" = -j ]; then cat '${listed}'; fi; exit 0`,
      'nft',
    ]);
    await expect(adapter.block({ id, address: '203.0.113.77', seconds: 60 })).rejects.toThrow(
      `the block of 203.0.113.77 was added, and the table inet ${TABLE} is not as root makes it: it holds a chain extra it should not`,
    );
  });

  test('refuses an address or an id it would not write as the broker does, before nft runs', async () => {
    const adapter = new NftablesAdapter(['/nonexistent']);
    for (const address of ['203.0.113.077', '2001:DB8::1', '203.0.113.0/24', '203.0.113.1 }']) {
      await expect(adapter.block({ id: randomUUID(), address, seconds: 60 })).rejects.toThrow(
        'is not an address as the broker writes one',
      );
    }
    await expect(
      adapter.block({ id: 'x" }; flush ruleset; #', address: '203.0.113.1', seconds: 60 }),
    ).rejects.toThrow('is not the id of a request');
    await expect(
      adapter.block({ id: randomUUID(), address: '203.0.113.1', seconds: 0 }),
    ).rejects.toThrow('a block cannot last 0 seconds');
  });
});

describe.if(namespaceTestsRun)('the nftables adapter, in network namespaces of its own', () => {
  let spaces: TestNamespaces;
  let adapter: NftablesAdapter;
  const nft = (...args: string[]): string => {
    const result = spaces.host([spaces.nft.at(-1) as string, ...args]);
    if (result.status !== 0) throw new Error(`nft ${args.join(' ')}: ${result.stderr}`);
    return result.stdout;
  };
  beforeAll(async () => {
    spaces = await startNamespaces();
    adapter = new NftablesAdapter(spaces.nft);
  });
  afterAll(() => spaces?.close());
  beforeEach(async () => {
    nft('flush', 'ruleset');
    expect(await adapter.provision()).toBeNull();
  });

  test('blocks an IPv4 and an IPv6 address, which the kernel drops, and removes the blocks', async () => {
    expect(spaces.reaches(4)).toBe(true);
    expect(spaces.reaches(6)).toBe(true);
    const four = { id: randomUUID(), address: PEER_ADDRESSES[4] };
    const six = { id: randomUUID(), address: PEER_ADDRESSES[6] };
    await adapter.block({ ...four, seconds: 60 });
    await adapter.block({ ...six, seconds: 60 });
    expect(spaces.reaches(4)).toBe(false);
    expect(spaces.reaches(6)).toBe(false);
    const reading = await adapter.read();
    expect(reading.problem).toBeNull();
    expect(reading.blocks.map(({ address, id }) => ({ address, id }))).toEqual([four, six]);
    for (const block of reading.blocks) {
      expect(block.endsIn).toBeLessThanOrEqual(60_000);
      expect(block.endsIn).toBeGreaterThan(50_000);
    }
    await adapter.unblock([four, six]);
    expect((await adapter.read()).blocks).toEqual([]);
    expect(spaces.reaches(4)).toBe(true);
    expect(spaces.reaches(6)).toBe(true);
  });

  test('never renews a block: one already there for the address fails a second', async () => {
    const first = { id: randomUUID(), address: PEER_ADDRESSES[4] };
    await adapter.block({ ...first, seconds: 60 });
    await expect(
      adapter.block({ id: randomUUID(), address: PEER_ADDRESSES[4], seconds: 600 }),
    ).rejects.toThrow(`nft did not add the block of ${PEER_ADDRESSES[4]}`);
    const [held] = (await adapter.read()).blocks;
    expect(held?.id).toBe(first.id);
    expect(held?.endsIn).toBeLessThanOrEqual(60_000);
  });

  test('leaves the end of a block to the kernel, with no process of the broker running', async () => {
    await adapter.block({ id: randomUUID(), address: PEER_ADDRESSES[4], seconds: 1 });
    expect(spaces.reaches(4)).toBe(false);
    await Bun.sleep(2_000);
    expect((await adapter.read()).blocks).toEqual([]);
    expect(spaces.reaches(4)).toBe(true);
  });

  test('removes the blocks named that are still there, and no other', async () => {
    const kept = { id: randomUUID(), address: '203.0.113.5' };
    const removed = { id: randomUUID(), address: '2001:db8:0:0:0:0:0:6' };
    await adapter.block({ ...kept, seconds: 60 });
    await adapter.block({ ...removed, seconds: 60 });
    await adapter.unblock([removed, { id: randomUUID(), address: '203.0.113.7' }]);
    // The block of an address under another request's id is not the one named.
    await adapter.unblock([{ id: randomUUID(), address: kept.address }]);
    expect((await adapter.read()).blocks.map((block) => block.id)).toEqual([kept.id]);
  });

  test('clears both sets, and changes no other table', async () => {
    nft(`table inet host_firewall {
      set allowed { type ipv4_addr; elements = { 198.51.100.1, 198.51.100.2 } }
      chain input { type filter hook input priority 0; policy accept; ip saddr 198.51.100.3 drop; }
    }`);
    nft(`table ip host_nat {
      chain postrouting { type nat hook postrouting priority 100; policy accept; oifname "v0" counter; }
    }`);
    const others = () => [
      nft('list', 'table', 'inet', 'host_firewall'),
      nft('list', 'table', 'ip', 'host_nat'),
    ];
    const before = others();
    await adapter.block({ id: randomUUID(), address: PEER_ADDRESSES[4], seconds: 60 });
    await adapter.block({ id: randomUUID(), address: PEER_ADDRESSES[6], seconds: 60 });
    await adapter.unblock([{ id: randomUUID(), address: '203.0.113.5' }]);
    await adapter.clear();
    expect(await adapter.provision()).toBeNull();
    expect((await adapter.read()).blocks).toEqual([]);
    expect(spaces.reaches(4)).toBe(true);
    expect(spaces.reaches(6)).toBe(true);
    expect(others()).toEqual(before);
  });

  test('reads its table gone once the firewall is reloaded, and makes it again empty', async () => {
    await adapter.block({ id: randomUUID(), address: PEER_ADDRESSES[4], seconds: 60 });
    nft('flush', 'ruleset');
    expect(await adapter.read()).toEqual({
      blocks: [],
      others: 0,
      problem: `the table inet ${TABLE} does not exist`,
      missing: true,
      bypass: null,
    });
    expect(spaces.reaches(4)).toBe(true);
    expect(await adapter.provision()).toBeNull();
    expect((await adapter.read()).blocks).toEqual([]);
    expect(spaces.reaches(4)).toBe(true);
  });

  test('reads a table changed from the one root makes as not its own, and does not repair it', async () => {
    nft('insert', 'rule', 'inet', TABLE, 'input', 'accept');
    const problem = 'its chain input does not hold the two drops of its sets alone';
    expect((await adapter.read()).problem).toContain(problem);
    expect(await adapter.provision()).toContain(problem);
    expect((await adapter.read()).problem).toContain(problem);
  });

  test('reads a dormant table, which drops nothing, as not its own', async () => {
    nft('add', 'element', 'inet', TABLE, 'block4', `{ ${PEER_ADDRESSES[4]} }`);
    nft('add', 'table', 'inet', TABLE, '{ flags dormant; }');
    expect(spaces.reaches(4)).toBe(true);
    expect((await adapter.read()).problem).toContain('it has the flags dormant');
  });

  test('reads a block added by hand as naming no request', async () => {
    nft('add', 'element', 'inet', TABLE, 'block4', `{ ${PEER_ADDRESSES[4]} }`);
    expect((await adapter.read()).blocks).toEqual([
      { address: PEER_ADDRESSES[4], id: null, endsIn: null, packets: 0 },
    ]);
  });

  test('counts the packets each block drops', async () => {
    await adapter.block({ id: randomUUID(), address: PEER_ADDRESSES[4], seconds: 60 });
    expect((await adapter.read()).blocks[0]?.packets).toBe(0);
    expect(spaces.reaches(4)).toBe(false);
    expect((await adapter.read()).blocks[0]?.packets).toBeGreaterThan(0);
  });

  test('reads a flowtable of any table as a firewall to approve nothing on, and changes it not', async () => {
    nft('add', 'table', 'inet', 'router');
    nft(
      'add',
      'flowtable',
      'inet',
      'router',
      'ft',
      '{ hook ingress priority 0; devices = { lo }; }',
    );
    const listed = nft('list', 'table', 'inet', 'router');
    expect(await adapter.read()).toMatchObject({
      problem: null,
      bypass:
        'the ruleset holds flowtables, whose flows leave the forward hook a block drops at: inet router ft',
    });
    expect(await adapter.provision()).toBeNull();
    expect(nft('list', 'table', 'inet', 'router')).toBe(listed);
  });

  test('reads a chain of another priority as not its own', async () => {
    nft('flush', 'ruleset');
    nft(FIREWALL_TABLE.replace('hook forward priority -10', 'hook forward priority 0'));
    expect((await adapter.read()).problem).toContain(
      'its chain forward is not a filter of the forward hook, of priority -10, that accepts',
    );
  });

  test('fails a clear that leaves an element in its table, as of a set it does not make', async () => {
    await adapter.block({ id: randomUUID(), address: PEER_ADDRESSES[4], seconds: 60 });
    nft('add', 'set', 'inet', TABLE, 'extra', '{ type ipv4_addr; }');
    nft('add', 'element', 'inet', TABLE, 'extra', '{ 198.51.100.1 }');
    await expect(adapter.clear()).rejects.toThrow('the table still holds 1 elements');
    expect((await adapter.read()).blocks).toEqual([]);
  });

  test('fails a clear of a table changed to drop by a rule of its own', async () => {
    await adapter.block({ id: randomUUID(), address: PEER_ADDRESSES[4], seconds: 60 });
    nft('add', 'chain', 'inet', TABLE, 'extra', '{ type filter hook input priority -10; }');
    nft('add', 'rule', 'inet', TABLE, 'extra', 'ip', 'saddr', PEER_ADDRESSES[4], 'drop');
    await expect(adapter.clear()).rejects.toThrow(
      `the sets hold no element, and the table inet ${TABLE} is not as root makes it: it holds a chain extra it should not`,
    );
    expect(spaces.reaches(4)).toBe(false);
    nft('delete', 'table', 'inet', TABLE);
    await adapter.clear();
  });
});

describe.if(namespaceTestsRun)('the broker on nftables, in network namespaces of its own', () => {
  let spaces: TestNamespaces;
  let directory = '';
  let engine: ResponseEngine | null = null;
  beforeAll(async () => {
    spaces = await startNamespaces();
  });
  afterAll(() => spaces?.close());
  beforeEach(async () => {
    await engine?.close();
    engine = null;
    if (directory !== '') rmSync(directory, { recursive: true, force: true });
    directory = mkdtempSync(join(tmpdir(), 'broker-'));
    spaces.host([spaces.nft.at(-1) as string, 'flush', 'ruleset']);
    expect(await new NftablesAdapter(spaces.nft).provision()).toBeNull();
  });

  // A broker whose time runs from the evidence's, at the pace of the kernel's.
  const open = () => {
    const started = performance.now();
    const now = () => T0 + 60_000 + (performance.now() - started);
    const log: string[] = [];
    engine = new ResponseEngine({
      policy: policyOf(),
      opened: Journal.open(join(directory, 'journal.jsonl')),
      stopPath: join(directory, 'stopped'),
      adapter: new NftablesAdapter(spaces.nft),
      host: () => ({ addresses: ['203.0.113.1'], gateways: [] }),
      executor: null,
      readUnit: async () => ({ ok: false, error: 'no unit is read here' }),
      readProcess: async () => ({ ok: false, error: 'no process is read here' }),
      now,
      monotonic: () => performance.now(),
      log: (line) => log.push(line),
    });
    return { engine, log };
  };
  const approved = async (broker: ResponseEngine, address: string, flow: string) => {
    const asked = request({ address }, evidence({ address, flow }));
    await broker.request(CLIENT, asked);
    expect(await broker.approve(ADMIN, asked.id as string)).toMatchObject({
      request: { state: 'applied' },
    });
    return asked.id as string;
  };
  const types = (): string[] =>
    readFileSync(join(directory, 'journal.jsonl'), 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line).type);

  test('stops: removes every block, and reads the sets back empty', async () => {
    const { engine: broker, log } = open();
    await broker.start();
    await approved(broker, PEER_ADDRESSES[4], '1');
    await approved(broker, PEER_ADDRESSES[6], '2');
    expect(spaces.reaches(4)).toBe(false);
    expect(spaces.reaches(6)).toBe(false);
    expect(await broker.stop(ADMIN)).toMatchObject({ ok: true, status: { active: 0 } });
    expect(log).toContain(
      'removed every block for the stop, and read the firewall back holding none',
    );
    expect(spaces.reaches(4)).toBe(true);
    expect(spaces.reaches(6)).toBe(true);
  });

  test('restarted after a crash before the outcome was written finds the block, and keeps it', async () => {
    const first = open().engine;
    await first.start();
    const id = await approved(first, PEER_ADDRESSES[4], '1');
    await first.close();
    const path = join(directory, 'journal.jsonl');
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    writeFileSync(path, `${lines.slice(0, -1).join('\n')}\n`);
    const { engine: second } = open();
    await second.start();
    expect(types().at(-1)).toBe('applied');
    // The same request, sent again, is answered with its state.
    expect(await second.request(CLIENT, { ...request(), id })).toMatchObject({
      id,
      state: 'applied',
    });
    expect(spaces.reaches(4)).toBe(false);
  });

  test('approves nothing while the ruleset holds a flowtable, there at its start or added since', async () => {
    const nft = (...args: string[]) => spaces.host([spaces.nft.at(-1) as string, ...args]);
    const offload = () => {
      nft('add', 'table', 'inet', 'router');
      nft(
        'add',
        'flowtable',
        'inet',
        'router',
        'ft',
        '{ hook ingress priority 0; devices = { lo }; }',
      );
    };
    offload();
    const { engine: broker } = open();
    await broker.start();
    expect(await broker.status()).toMatchObject({
      status: { firewall: expect.stringContaining('the ruleset holds flowtables') },
    });
    const of = (flow: string) =>
      request({ address: PEER_ADDRESSES[4] }, evidence({ address: PEER_ADDRESSES[4], flow }));
    const asked = of('1');
    await broker.request(CLIENT, asked);
    expect(await broker.approve(ADMIN, asked.id as string)).toMatchObject({ refusal: 'firewall' });
    nft('delete', 'table', 'inet', 'router');
    expect(await broker.approve(ADMIN, asked.id as string)).toMatchObject({
      request: { state: 'applied' },
    });
    offload();
    const second = request(
      { address: PEER_ADDRESSES[6] },
      evidence({ address: PEER_ADDRESSES[6], flow: '2' }),
    );
    await broker.request(CLIENT, second);
    expect(await broker.approve(ADMIN, second.id as string)).toMatchObject({
      refusal: 'firewall',
      error: expect.stringContaining('inet router ft'),
    });
    // The block in force stays: the broker does not undo what it carried out.
    expect(spaces.reaches(4)).toBe(false);
  });

  test('stopped with an element it cannot read as a block in its table, says the stop is not done', async () => {
    const { engine: broker } = open();
    await broker.start();
    await approved(broker, PEER_ADDRESSES[4], '1');
    const nft = spaces.nft.at(-1) as string;
    spaces.host([nft, 'add', 'set', 'inet', TABLE, 'extra', '{ type ipv4_addr; }']);
    spaces.host([nft, 'add', 'element', 'inet', TABLE, 'extra', '{ 198.51.100.1 }']);
    expect(await broker.stop(ADMIN)).toMatchObject({
      ok: false,
      error: expect.stringContaining('the table still holds 1 elements'),
    });
    expect(spaces.reaches(4)).toBe(true);
  });

  test('lists the packets a block dropped', async () => {
    const { engine: broker } = open();
    await broker.start();
    const id = await approved(broker, PEER_ADDRESSES[4], '1');
    expect(spaces.reaches(4)).toBe(false);
    const listed = await broker.active();
    expect(listed).toMatchObject({ active: { responses: [{ id, held: true }] } });
    const [response] = (listed as { active: { responses: { dropped: number | null }[] } }).active
      .responses;
    expect(response?.dropped).toBeGreaterThan(0);
  });

  test('records a block lost to a reload of the firewall, and does not add it again', async () => {
    const { engine: broker } = open();
    await broker.start();
    await approved(broker, PEER_ADDRESSES[4], '1');
    spaces.host([spaces.nft.at(-1) as string, 'flush', 'ruleset']);
    expect(await new NftablesAdapter(spaces.nft).provision()).toBeNull();
    expect(await broker.reconcileNow()).toMatchObject({
      reconciled: {
        changes: [expect.stringContaining('lost before its end')],
        firewall: null,
      },
    });
    expect(types().at(-1)).toBe('lost');
    expect(spaces.reaches(4)).toBe(true);
  });
});
