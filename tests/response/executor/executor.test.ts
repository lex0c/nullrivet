import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Executor, type FreezeOrder } from '../../../src/response/executor/executor.ts';
import type { ExecutorPolicy } from '../../../src/response/executor/policy.ts';
import { FreezeRecord } from '../../../src/response/executor/record.ts';
import type { ProcessFate, UnitProperties } from '../../../src/response/unit-state.ts';
import { BOOT, FakeSystemd, INVOCATION } from './fake-systemd.ts';

const OTHER_BOOT = '00000000-1111-4222-8333-444444444444';
const ID = '8f14e45f-ceea-4e67-a2b1-3c4d5e6f7a8b';
const ID2 = '9a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const ID3 = 'c1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

const POLICY: ExecutorPolicy = {
  broker: { user: 'nullrivet-response', uid: 990 },
  units: ['web.service', 'batch-worker.service', 'report.service'],
  maxSeconds: 3600,
};

let dir = '';
afterEach(() => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

const recordPath = (): string => join(dir, 'record.jsonl');
const recordLines = (): Record<string, unknown>[] =>
  readFileSync(recordPath(), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));

const setUp = async (
  options: {
    fate?: ProcessFate;
    record?: string;
    now?: () => number;
    policy?: ExecutorPolicy;
    // Changes systemd before the executor starts.
    prepare?: (systemd: FakeSystemd) => void;
  } = {},
) => {
  if (dir === '') dir = mkdtempSync(join(tmpdir(), 'executor-'));
  if (options.record !== undefined) writeFileSync(recordPath(), options.record, { mode: 0o600 });
  const systemd = new FakeSystemd('web.service', 'batch-worker.service', 'report.service');
  options.prepare?.(systemd);
  const log: string[] = [];
  const process = { fate: options.fate ?? ('running' as ProcessFate) };
  const opened = FreezeRecord.open(dir);
  const executor = new Executor({
    policy: options.policy ?? POLICY,
    opened,
    control: systemd,
    readProcess: async () => ({ ok: true, value: process.fate }),
    bootId: BOOT,
    now: options.now ?? Date.now,
    log: (line) => log.push(line),
    retryMs: 50,
  });
  await executor.start();
  const close = async () => {
    await executor.close();
    opened.record.close();
  };
  return { executor, systemd, log, process, opened, close };
};

const order = (overrides: Partial<FreezeOrder> = {}): FreezeOrder => ({
  id: ID,
  unit: 'web.service',
  endsAt: Date.now() + 600_000,
  process: {
    bootId: BOOT,
    pid: 1842,
    starttime: '1203384',
    uid: 1001,
    cgroupId: '7421',
    invocationId: INVOCATION,
  },
  ...overrides,
});

const until = async (condition: () => boolean | Promise<boolean>, ms = 2000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error('the condition did not hold in time');
    await Bun.sleep(10);
  }
};

describe('a freeze', () => {
  test('is written to the record before systemd is asked, read back frozen, and held until its end', async () => {
    const { executor, systemd, close } = await setUp();
    const written: string[] = [];
    systemd.freezeCall = async (unit) => {
      written.push(readFileSync(recordPath(), 'utf8'));
      return systemd.apply(unit, 'frozen');
    };
    const endsAt = Date.now() + 600_000;
    expect(await executor.freeze(order({ endsAt }))).toEqual({ state: 'frozen', tasks: 3 });
    expect(written[0]).toContain('"type":"freezing"');
    expect(recordLines().map((line) => [line.type, line.id])).toEqual([
      ['freezing', ID],
      ['frozen', ID],
    ]);
    expect(recordLines()[0]).toMatchObject({
      unit: 'web.service',
      endsAt: new Date(endsAt).toISOString(),
      bootId: BOOT,
    });
    expect(await executor.read()).toEqual({
      freezes: [{ id: ID, unit: 'web.service', endsAt, state: 'frozen', freezer: 'frozen' }],
      busy: false,
      problem: null,
    });
    await close();
  });

  test.each([
    ['unit', { unit: 'sshd.service' }, "sshd.service is not a unit the executor's policy lists"],
    ['ended', { endsAt: Date.now() - 1000 }, 'the freeze would have ended already'],
    [
      'seconds',
      { endsAt: Date.now() + 3_700_000 },
      "the freeze would end in 3700 seconds, past the 3600 the executor's policy allows",
    ],
  ] as const)(
    'is refused, %s, with no call and nothing written',
    async (refusal, overrides, reason) => {
      const { executor, systemd, close } = await setUp();
      expect(await executor.freeze(order(overrides))).toEqual({
        state: 'refused',
        refusal,
        reasons: [reason],
      });
      expect(systemd.calls).toEqual([]);
      expect(readFileSync(recordPath(), 'utf8')).toBe('');
      await close();
    },
  );

  test('is refused for a process of another boot', async () => {
    const { executor, systemd, close } = await setUp();
    const other = order();
    other.process.bootId = OTHER_BOOT;
    expect(await executor.freeze(other)).toMatchObject({ state: 'refused', refusal: 'boot' });
    expect(systemd.calls).toEqual([]);
    await close();
  });

  test('is never extended: a unit frozen, or a request that holds one, is refused', async () => {
    const { executor, systemd, close } = await setUp();
    await executor.freeze(order());
    expect(await executor.freeze(order({ id: ID2 }))).toEqual({
      state: 'refused',
      refusal: 'active',
      reasons: [`web.service is frozen for the request ${ID}`],
    });
    expect(await executor.freeze(order({ unit: 'batch-worker.service' }))).toEqual({
      state: 'refused',
      refusal: 'active',
      reasons: [`the request ${ID} holds a freeze`],
    });
    expect(systemd.calls).toEqual(['freeze web.service']);
    await close();
  });

  test('is refused while a call of the unit that did not end may still reach systemd', async () => {
    const { executor, systemd, close } = await setUp();
    systemd.hung.add('web.service');
    expect(await executor.freeze(order())).toMatchObject({ state: 'refused', refusal: 'busy' });
    expect(systemd.calls).toEqual([]);
    await close();
  });

  test('is refused, with every reason, for a unit or a process not as a freeze needs them', async () => {
    const { executor, systemd, process, close } = await setUp();
    const web = systemd.units.get('web.service') as UnitProperties;
    web.restart = 'on-failure';
    web.invocationId = '0'.repeat(32);
    process.fate = 'ended';
    const asRoot = order();
    asRoot.process.uid = 0;
    expect(await executor.freeze(asRoot)).toEqual({
      state: 'refused',
      refusal: 'ineligible',
      reasons: [
        'the process observed ended',
        'the unit runs another invocation than the one the sensor observed',
        'Restart=on-failure: a frozen unit whose processes die stays frozen until the host reboots',
        'the process observed runs as root',
      ],
    });
    expect(systemd.calls).toEqual([]);
    expect(readFileSync(recordPath(), 'utf8')).toBe('');
    await close();
  });

  test('is refused when the unit cannot be read', async () => {
    const { executor, systemd, close } = await setUp();
    systemd.units.delete('web.service');
    expect(await executor.freeze(order())).toEqual({
      state: 'refused',
      refusal: 'ineligible',
      reasons: ['systemctl gave no answer within 5 s'],
    });
    await close();
  });

  test('that systemd refuses is thawed and read back thawed before it is told failed', async () => {
    const { executor, systemd, close } = await setUp();
    systemd.freezeCall = async () => ({ ok: false, error: 'FreezeUnit failed: Access denied' });
    expect(await executor.freeze(order())).toEqual({
      state: 'failed',
      error: 'FreezeUnit failed: Access denied',
    });
    expect(systemd.calls).toEqual(['freeze web.service', 'thaw web.service']);
    expect(recordLines().map((line) => line.type)).toEqual(['freezing', 'thawing', 'thawed']);
    expect(recordLines()[1]?.why).toBe('its freeze failed: FreezeUnit failed: Access denied');
    expect((await executor.read()).freezes).toEqual([]);
    await close();
  });

  test('whose unit changed while it was carried out is thawed, and told failed', async () => {
    const { executor, systemd, close } = await setUp();
    systemd.freezeCall = async (unit) => {
      const web = systemd.units.get(unit) as UnitProperties;
      web.invocationId = '1'.repeat(32);
      return systemd.apply(unit, 'frozen');
    };
    expect(await executor.freeze(order())).toEqual({
      state: 'failed',
      error:
        'web.service was not read back as a freeze needs it: the unit runs another invocation than the one the sensor observed',
    });
    expect(systemd.units.get('web.service')?.freezerState).toBe('running');
    expect(recordLines().map((line) => line.type)).toEqual(['freezing', 'thawing', 'thawed']);
    await close();
  });

  test('whose call did not end is told unknown, held as thawing, and thawed once the call ended', async () => {
    const { executor, systemd, log, close } = await setUp();
    systemd.freezeCall = async (unit) => {
      systemd.hung.add(unit);
      systemd.apply(unit, 'freezing');
      return {
        ok: false,
        error: 'FreezeUnit got no answer in 30 seconds, and busctl was not seen to end once killed',
      };
    };
    const answer = await executor.freeze(order());
    expect(answer).toMatchObject({ state: 'unknown' });
    expect(answer.state === 'unknown' && answer.error).toContain(
      'a call of web.service that did not end in time may still reach systemd',
    );
    // No thaw is sent while the freeze may still reach systemd after it.
    expect(systemd.calls).toEqual(['freeze web.service']);
    expect(await executor.read()).toMatchObject({
      freezes: [{ id: ID, state: 'thawing', freezer: 'freezing' }],
      busy: true,
    });
    systemd.hung.delete('web.service');
    await until(async () => (await executor.read()).freezes.length === 0);
    expect(systemd.calls).toEqual(['freeze web.service', 'thaw web.service']);
    expect(systemd.units.get('web.service')?.freezerState).toBe('running');
    expect(recordLines().map((line) => line.type)).toEqual(['freezing', 'thawing', 'thawed']);
    expect(log.some((line) => line.startsWith('thawed web.service'))).toBe(true);
    await close();
  });
});

describe('a thaw', () => {
  test('of a freeze already ended does not reach a unit another freeze holds since', async () => {
    const { executor, systemd, close } = await setUp();
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const freezeCall = systemd.freezeCall;
    await executor.freeze(order({ endsAt: Date.now() + 150 }));
    systemd.freezeCall = async (unit) => {
      if (unit === 'batch-worker.service') await slow;
      return freezeCall(unit);
    };
    // The queue is held by a freeze of another unit while the revert of the first freeze, a freeze
    // of its unit for another request, and the first freeze's end are queued behind it.
    const blocking = executor.freeze(order({ id: ID3, unit: 'batch-worker.service' }));
    const reverted = executor.thaw([ID]);
    const again = executor.freeze(order({ id: ID2 }));
    await Bun.sleep(250);
    release();
    await blocking;
    expect(await reverted).toEqual({ state: 'thawed' });
    expect(await again).toMatchObject({ state: 'frozen' });
    expect(await executor.read()).toMatchObject({
      freezes: [{ id: ID3 }, { id: ID2, unit: 'web.service', state: 'frozen' }],
    });
    expect(systemd.units.get('web.service')?.freezerState).toBe('frozen');
    expect(systemd.calls.filter((call) => call === 'thaw web.service')).toHaveLength(1);
    await close();
    const reopened = FreezeRecord.open(dir);
    expect(reopened.problem).toBeNull();
    reopened.record.close();
  });

  test('asked and not read back done is carried out by the next executor', async () => {
    const first = await setUp();
    await first.executor.freeze(order());
    first.systemd.thawCall = async () => ({
      ok: false,
      error: 'ThawUnit failed: Connection timed out',
    });
    expect(await first.executor.thaw([ID])).toMatchObject({ state: 'failed' });
    await first.close();
    const next = await setUp({
      prepare: (systemd) => {
        (systemd.units.get('web.service') as UnitProperties).freezerState = 'frozen';
      },
    });
    expect(next.systemd.calls).toEqual(['thaw web.service']);
    expect(next.systemd.units.get('web.service')?.freezerState).toBe('running');
    expect((await next.executor.read()).freezes).toEqual([]);
    expect(next.log).toContain(`thawed web.service of ${ID}: the broker reverted it`);
    await next.close();
  });

  test('comes at the freeze’s end, the broker running or not', async () => {
    const { executor, systemd, close } = await setUp();
    await executor.freeze(order({ endsAt: Date.now() + 100 }));
    await until(async () => (await executor.read()).freezes.length === 0);
    expect(systemd.units.get('web.service')?.freezerState).toBe('running');
    expect(recordLines().at(-1)).toMatchObject({ type: 'thawed', id: ID, why: 'it ended' });
    await close();
  });

  test('of a revert ends the freezes it names, and takes ids it does not hold as done', async () => {
    const { executor, systemd, close } = await setUp();
    await executor.freeze(order());
    expect(await executor.thaw([ID, ID2])).toEqual({ state: 'thawed' });
    expect(systemd.units.get('web.service')?.freezerState).toBe('running');
    expect(recordLines().at(-1)).toMatchObject({ type: 'thawed', why: 'the broker reverted it' });
    await close();
  });

  test('not read back done is told failed, and tried again until it is', async () => {
    const { executor, systemd, close } = await setUp();
    await executor.freeze(order());
    let refusals = 2;
    systemd.thawCall = async (unit) =>
      refusals-- > 0
        ? { ok: false, error: 'ThawUnit failed: Connection timed out' }
        : systemd.apply(unit, 'running');
    expect(await executor.thaw([ID])).toEqual({
      state: 'failed',
      error: `web.service of ${ID}: ThawUnit failed: Connection timed out`,
    });
    expect((await executor.read()).freezes).toMatchObject([{ id: ID, state: 'thawing' }]);
    await until(async () => (await executor.read()).freezes.length === 0);
    expect(systemd.units.get('web.service')?.freezerState).toBe('running');
    expect(recordLines().at(-1)).toMatchObject({ type: 'thawed', why: 'the broker reverted it' });
    await close();
  });

  test('of a unit whose processes ended while frozen is done, with what root must do', async () => {
    const { executor, systemd, log, close } = await setUp();
    await executor.freeze(order());
    const web = systemd.units.get('web.service') as UnitProperties;
    web.activeState = 'failed';
    web.subState = 'failed';
    expect(await executor.thaw([ID])).toEqual({ state: 'thawed' });
    expect(log.at(-1)).toBe(
      `thawed web.service of ${ID}: the broker reverted it; web.service runs no process, and keeps the freezer state frozen until root runs systemctl reset-failed web.service`,
    );
    await close();
  });

  test('of the emergency stop tells a unit left from a record it could not read', async () => {
    const { executor, systemd, close } = await setUp({
      record: 'not an entry\n',
      prepare: (systemd) => {
        (systemd.units.get('report.service') as UnitProperties).freezerState = 'frozen';
        const thaw = systemd.thawCall;
        systemd.thawCall = async (unit) =>
          unit === 'report.service'
            ? { ok: false, error: 'ThawUnit failed: Connection timed out' }
            : thaw(unit);
      },
    });
    expect(await executor.clear()).toEqual({
      state: 'failed',
      error: 'report.service: ThawUnit failed: Connection timed out',
    });
    systemd.thawCall = async (unit) => systemd.apply(unit, 'running');
    expect(await executor.clear()).toEqual({ state: 'thawed' });
    expect(systemd.units.get('report.service')?.freezerState).toBe('running');
    await close();
  });

  test('of the emergency stop ends every freeze', async () => {
    const { executor, systemd, close } = await setUp();
    await executor.freeze(order());
    await executor.freeze(order({ id: ID2, unit: 'batch-worker.service' }));
    expect(await executor.clear()).toEqual({ state: 'thawed' });
    expect([...systemd.units.values()].map((unit) => unit.freezerState)).toEqual([
      'running',
      'running',
      'running',
    ]);
    expect((await executor.read()).freezes).toEqual([]);
    await close();
  });
});

describe('the stop', () => {
  test('begins no freeze queued behind the operation under way', async () => {
    const { executor, systemd, opened } = await setUp();
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const freezeCall = systemd.freezeCall;
    systemd.freezeCall = async (unit) => {
      if (unit === 'batch-worker.service') await slow;
      return freezeCall(unit);
    };
    const under = executor.freeze(order({ id: ID3, unit: 'batch-worker.service' }));
    const queued = executor.freeze(order());
    await Bun.sleep(20);
    const closed = executor.close();
    release();
    expect(await under).toMatchObject({ state: 'frozen' });
    expect(await queued).toEqual({
      state: 'refused',
      refusal: 'stopping',
      reasons: ['the executor is stopping'],
    });
    await closed;
    expect(systemd.calls).toEqual(['freeze batch-worker.service']);
    opened.record.close();
  });
});

describe('the start', () => {
  const line = (fields: Record<string, unknown>): string =>
    `${JSON.stringify({ v: 1, at: '2026-12-08T12:00:00.000Z', ...fields })}\n`;
  const freezing = (id: string, unit: string, endsAt: number, bootId = BOOT): string =>
    line({ type: 'freezing', id, unit, endsAt: new Date(endsAt).toISOString(), bootId });

  test('keeps a freeze until its end, and thaws what may no longer hold', async () => {
    const now = Date.now();
    const ids = [
      ID,
      ID2,
      'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
      'b1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
    ];
    const record = [
      freezing(ids[0] as string, 'web.service', now + 600_000),
      line({ type: 'frozen', id: ids[0] }),
      // Of another boot: ended with it, and nothing to thaw.
      freezing(ids[1] as string, 'batch-worker.service', now + 600_000, OTHER_BOOT),
      line({ type: 'frozen', id: ids[1] }),
      // Its outcome was never written.
      freezing(ids[2] as string, 'batch-worker.service', now + 600_000),
      // It ended while the executor did not run.
      freezing(ids[3] as string, 'report.service', now - 1000),
      line({ type: 'frozen', id: ids[3] }),
    ].join('');
    const { executor, systemd, close } = await setUp({ record });
    expect(systemd.calls).toEqual(['thaw batch-worker.service', 'thaw report.service']);
    expect((await executor.read()).freezes).toMatchObject([{ id: ids[0], state: 'frozen' }]);
    // The record holds what is held alone.
    expect(recordLines().map((entry) => [entry.type, entry.id])).toEqual([
      ['freezing', ids[0]],
      ['frozen', ids[0]],
    ]);
    await close();
  });

  test('thaws a freeze that ends later than the policy allows from now', async () => {
    const record = `${freezing(ID, 'web.service', Date.now() + 4_000_000)}${line({ type: 'frozen', id: ID })}`;
    const { executor, systemd, log, close } = await setUp({ record });
    expect(systemd.calls).toEqual(['thaw web.service']);
    expect((await executor.read()).freezes).toEqual([]);
    expect(log).toContain(
      `thawed web.service of ${ID}: it ends later than the policy allows from now: the clock was set back, or the policy changed`,
    );
    await close();
  });

  test('keeps a record it cannot read aside, and thaws every unit of the policy', async () => {
    const record = `${freezing(ID, 'web.service', Date.now() + 600_000)}not an entry\n${line({ type: 'frozen', id: ID })}`;
    const { executor, systemd, log, close } = await setUp({ record });
    expect(systemd.calls).toEqual([
      'thaw web.service',
      'thaw batch-worker.service',
      'thaw report.service',
    ]);
    expect((await executor.read()).freezes).toEqual([]);
    expect(readFileSync(recordPath(), 'utf8')).toBe('');
    const kept = readdirSync(dir).find((name) => name.startsWith('record.jsonl.unreadable-'));
    expect(kept).toBeDefined();
    expect(readFileSync(join(dir, kept as string), 'utf8')).toBe(record);
    expect(log[0]).toBe(
      `the record cannot be read: ${recordPath()} line 2 is not an entry the executor writes in its place; every unit of the policy is thawed`,
    );
    await close();
  });

  test('does not thaw, once it is frozen again, a unit it was left to thaw', async () => {
    const record = 'not an entry\n';
    let failures = 1;
    const { executor, systemd, close } = await setUp({
      record,
      prepare: (systemd) => {
        (systemd.units.get('web.service') as UnitProperties).freezerState = 'frozen';
        const thaw = systemd.thawCall;
        systemd.thawCall = async (unit) =>
          unit === 'web.service' && failures-- > 0
            ? { ok: false, error: 'ThawUnit failed: Connection timed out' }
            : thaw(unit);
      },
    });
    expect((await executor.read()).problem).toBe(
      'web.service could not be read back thawed after the record could not be read',
    );
    // Thawed by another hand before the executor tried again, and then frozen for the broker.
    (systemd.units.get('web.service') as UnitProperties).freezerState = 'running';
    expect(await executor.freeze(order())).toMatchObject({ state: 'frozen' });
    await Bun.sleep(150);
    expect(systemd.units.get('web.service')?.freezerState).toBe('frozen');
    expect((await executor.read()).problem).toBeNull();
    await close();
  });

  test('thaws a freeze of a unit the policy no longer lists', async () => {
    const record = `${freezing(ID, 'report.service', Date.now() + 600_000)}${line({ type: 'frozen', id: ID })}`;
    const { executor, systemd, log, close } = await setUp({
      record,
      policy: { ...POLICY, units: ['web.service'] },
      prepare: (systemd) => {
        (systemd.units.get('report.service') as UnitProperties).freezerState = 'frozen';
      },
    });
    expect(systemd.calls).toEqual(['thaw report.service']);
    expect(systemd.units.get('report.service')?.freezerState).toBe('running');
    expect((await executor.read()).freezes).toEqual([]);
    expect(log).toContain(
      `thawed report.service of ${ID}: its unit is no longer one the policy lists`,
    );
    await close();
  });

  test('leaves out a last line a crash cut off', async () => {
    const record = `${freezing(ID, 'web.service', Date.now() + 600_000)}${line({ type: 'frozen', id: ID })}{"v":1,"at":"2026`;
    const { executor, systemd, log, close } = await setUp({ record });
    expect(systemd.calls).toEqual([]);
    expect((await executor.read()).freezes).toMatchObject([{ id: ID, state: 'frozen' }]);
    expect(log[0]).toBe(
      'the last line of the record, which a crash cut off before it was synced, was left out',
    );
    await close();
  });

  test('carries out no freeze once the record cannot be written', async () => {
    const { executor, systemd, close } = await setUp();
    // A record whose file was closed under it fails every write, as a full disk would.
    (executor as unknown as { record: FreezeRecord }).record.close();
    const answer = await executor.freeze(order());
    expect(answer).toMatchObject({ state: 'refused', refusal: 'record' });
    expect(systemd.calls).toEqual([]);
    expect((await executor.read()).problem).toStartWith('the record cannot be written:');
    expect(existsSync(recordPath())).toBe(true);
    await close();
  });
});
