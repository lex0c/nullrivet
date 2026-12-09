import { afterAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type KeptFollow,
  keptFollow,
  readFollowFile,
  writeFollowFile,
} from '../../src/daemon/follow-file.ts';
import { type FollowedRequest, MAX_FOLLOWED } from '../../src/daemon/response.ts';

const root = mkdtempSync(join(tmpdir(), 'nullrivet-daemon-follow-'));
const opened: KeptFollow[] = [];
afterAll(async () => {
  for (const kept of opened) await kept.close(0);
  rmSync(root, { recursive: true, force: true });
});

let count = 0;
// A directory of its own for each test, and the follow file's path in it.
const fileIn = (): string => {
  count += 1;
  const directory = join(root, `t${count}`);
  mkdirSync(directory, { mode: 0o700 });
  return join(directory, 'follow.json');
};

const UNTIL = Date.parse('2026-12-07T13:17:00.000Z');

const followed = (id: string, over: Partial<FollowedRequest> = {}): FollowedRequest => ({
  request: {
    id,
    session: '1a2b3c4d5e6f',
    rule: 'suricata-alerts',
    action: 'firewall.block_ip',
    address: '203.0.113.77',
    seconds: 900,
    finding: 1,
    evidence: {
      issuer: 'suricata-vm01',
      sensor: 'run-1',
      flow: '1',
      rule: '1000001:1',
      source: 'suricata',
      severity: 'high',
      observedAt: '2026-12-07T13:00:00.000Z',
      keyId: 'suricata-2026-12',
    },
    rationale: 'SQL injection from this address.',
  },
  state: 'pending',
  recorded: true,
  until: UNTIL,
  ...over,
});

const ID = '0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11';

// The text of a follow file of one request, written as the daemon writes it, with `over` in it.
const fileOf = (over: Record<string, unknown>): string =>
  JSON.stringify({
    v: 1,
    requests: [
      {
        ...followed(ID).request,
        lastState: 'pending',
        recorded: true,
        until: '2026-12-07T13:17:00.000Z',
        ...over,
      },
    ],
  });

const keep = async (path: string): Promise<KeptFollow & { told: string[] }> => {
  const told: string[] = [];
  const kept = await keptFollow(path, {
    tell: (problem) => told.push(problem),
    wall: () => UNTIL,
  });
  opened.push(kept);
  return { ...kept, told };
};

describe('readFollowFile', () => {
  test('reads what writeFollowFile wrote, none without a file, and leaves nothing beside it', async () => {
    const path = fileIn();
    expect(await readFollowFile(path)).toEqual({ requests: [] });
    const requests = [
      followed(ID),
      followed('0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c12', { state: null, recorded: false }),
    ];
    const { evidence, ...unattested } = followed(ID).request;
    requests.push({
      ...followed('0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c13'),
      request: { ...unattested, id: '0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c13' },
    });
    await writeFollowFile(path, requests);
    expect(await readFollowFile(path)).toEqual({ requests });
    expect(JSON.parse(readFileSync(path, 'utf8')).requests[0]).toEqual({
      ...followed(ID).request,
      lastState: 'pending',
      recorded: true,
      until: '2026-12-07T13:17:00.000Z',
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(path, '..'))).toEqual(['follow.json']);
  });

  test('keeps a freeze with the process its evidence names, and refuses one of a block', async () => {
    const path = fileIn();
    const { id, session, seconds, finding, rationale } = followed(ID).request;
    const process = {
      bootId: 'd915e035-1f2a-4c3b-9d4e-5f6a7b8c9d0e',
      pid: 1842,
      starttime: '12938742',
      startedAt: '1796734777123456789',
      uid: 1001,
      exe: '/tmp/.x/kworker',
      exeIno: '8391827',
      exeCtime: '1796734770000000001',
      invocationId: 'd130ee06d6054a7ab209d417989ae883',
      cgroupId: '98217',
    };
    const freeze = {
      ...followed(ID),
      request: {
        id,
        session,
        rule: 'falco-alerts',
        action: 'systemd.freeze_unit',
        unit: 'batch-worker.service',
        seconds,
        finding,
        rationale,
        evidence: {
          issuer: 'falco-vm01',
          sensor: 'falco:run-1',
          // A detection rule's name, which may hold spaces.
          rule: 'Crypto miner launched',
          source: 'falco',
          severity: 'critical',
          observedAt: '2026-12-07T13:00:00.000Z',
          keyId: 'falco-2026-12',
          process,
        },
      },
    } as FollowedRequest;
    await writeFollowFile(path, [freeze]);
    expect(await readFollowFile(path)).toEqual({ requests: [freeze] });
    const written = JSON.parse(readFileSync(path, 'utf8')).requests[0];
    const refused: [Record<string, unknown>, string][] = [
      // The flow of a block in place of the process.
      [
        { evidence: { ...written.evidence, process: undefined, flow: '1' } },
        'has evidence not as a record names it',
      ],
      [{ evidence: { ...written.evidence, process: { ...process, pid: 0 } } }, 'has evidence not'],
      [
        { evidence: { ...written.evidence, process: { ...process, exe: 'kworker' } } },
        'has evidence not',
      ],
      [
        { evidence: { ...written.evidence, process: { ...process, extra: 1 } } },
        'has evidence not',
      ],
      [{ address: '203.0.113.77' }, 'is not a request as the daemon sends one'],
    ];
    for (const [over, error] of refused) {
      writeFileSync(path, JSON.stringify({ v: 1, requests: [{ ...written, ...over }] }), {
        mode: 0o600,
      });
      const read = await readFollowFile(path);
      expect('error' in read ? read.error : null).toStartWith(
        `has a request, requests[0], that ${error}`,
      );
    }
  });

  test('tells a file that is not a follow file by why', async () => {
    const path = fileIn();
    const cases: [string, string][] = [
      ['{"v":2,"requests":[]}', 'is not a follow file of version 1'],
      ['{"v":1,"requests":[],"more":1}', 'is not a follow file of version 1'],
      [
        JSON.stringify({ v: 1, requests: Array.from({ length: MAX_FOLLOWED + 1 }, () => ({})) }),
        `does not list ${MAX_FOLLOWED} requests at most`,
      ],
      [
        fileOf({ evidence: { payload: 'e30' } }),
        'has a request, requests[0], that has evidence not as a record names it',
      ],
      [
        fileOf({ signature: 'c2ln' }),
        'has a request, requests[0], that has a field "signature" the file never holds',
      ],
      [
        fileOf({ lastState: 'denied' }),
        'has a request, requests[0], that has a lastState that is not one of pending, approved, applied, unknown, reverted, cleared, ended, lost, failed, or null',
      ],
      [
        fileOf({ address: '203.000.113.77' }),
        'has a request, requests[0], that is not a request as the daemon sends one: address',
      ],
      [
        fileOf({ address: '2001:DB8::77' }),
        'has a request, requests[0], that has an address not written as the daemon writes one',
      ],
      [
        fileOf({ id: 'x' }),
        'has a request, requests[0], that is not a request as the daemon sends one: id must be a random UUID',
      ],
      [fileOf({ recorded: 1 }), 'has a request, requests[0], that has a recorded that is not'],
      [fileOf({ until: '2026-12-07' }), 'has a request, requests[0], that has an until that is'],
      [
        JSON.stringify({
          v: 1,
          requests: [JSON.parse(fileOf({})).requests[0], JSON.parse(fileOf({})).requests[0]],
        }),
        'has a request, requests[1], whose id another request has',
      ],
    ];
    for (const [text, error] of cases) {
      writeFileSync(path, text, { mode: 0o600 });
      const read = await readFollowFile(path);
      expect('error' in read ? read.error : null).toStartWith(error);
    }
    chmodSync(path, 0o644);
    expect(await readFollowFile(path)).toMatchObject({
      error: 'can be read or written by its group or by others',
    });
  });
});

describe.if(process.platform === 'linux')('keptFollow', () => {
  test('gives the requests of the file, and writes those it is given in their place', async () => {
    const path = fileIn();
    await writeFollowFile(path, [followed(ID)]);
    const kept = await keep(path);
    expect(kept.restored).toEqual([followed(ID)]);
    expect(await kept.keep([followed(ID, { state: 'applied' })])).toBeNull();
    expect(await readFollowFile(path)).toEqual({
      requests: [followed(ID, { state: 'applied' })],
    });
    await kept.close(1_000);
    expect(await kept.keep([])).toBe(
      `the follow file ${path} is no longer written: the daemon is stopping`,
    );
  });

  test('is kept by one daemon at a time', async () => {
    const path = fileIn();
    const first = await keep(path);
    await expect(keep(path)).rejects.toThrow(
      `another daemon keeps the requests it follows in ${path}`,
    );
    await first.close(1_000);
    expect((await keep(path)).restored).toEqual([]);
  });

  test('keeps a file it cannot read aside, tells it, and follows none of its requests', async () => {
    const path = fileIn();
    writeFileSync(path, fileOf({ lastState: 'denied' }), { mode: 0o600 });
    const kept = await keep(path);
    expect(kept.restored).toEqual([]);
    expect(kept.told).toEqual([
      `the follow file ${path} has a request, requests[0], that has a lastState that is not one of pending, approved, applied, unknown, reverted, cleared, ended, lost, failed, or null; it was kept as ${path}.invalid-${UNTIL}, and the requests it held are not followed: their later states are not recorded`,
    ]);
    expect(readFileSync(`${path}.invalid-${UNTIL}`, 'utf8')).toBe(fileOf({ lastState: 'denied' }));
    expect(await readFollowFile(path)).toEqual({ requests: [] });
  });

  test('tells a write that failed, and keeps the requests for the next', async () => {
    const path = fileIn();
    const kept = await keep(path);
    chmodSync(join(path, '..'), 0o500);
    try {
      expect(await kept.keep([followed(ID)])).toStartWith(
        `the follow file ${path} cannot be written: EACCES`,
      );
      expect(kept.unsaved()).toStartWith(`the follow file ${path} cannot be written`);
    } finally {
      chmodSync(join(path, '..'), 0o700);
    }
    expect(await kept.keep([followed(ID)])).toBeNull();
    expect(kept.unsaved()).toBeNull();
    expect(kept.told).toHaveLength(1);
  });
});
