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
const ID4 = 'd1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

const POLICY: ExecutorPolicy = {
  broker: { user: 'nullrivet-response', uid: 990 },
  units: ['web.service', 'batch-worker.service', 'report.service'],
  maxActive: 3,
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
    maxWaiting?: number;
    // Changes systemd before the executor starts.
    prepare?: (systemd: FakeSystemd) => void;
  } = {},
) => {
  if (dir === '') dir = mkdtempSync(join(tmpdir(), 'executor-'));
  if (options.record !== undefined) writeFileSync(recordPath(), options.record, { mode: 0o600 });
  const systemd = new FakeSystemd('web.service', 'batch-worker.service', 'report.service');
  options.prepare?.(systemd);
  const log: string[] = [];
  // The process as the executor reads it: by default the one the order names, running in its unit.
  const process: { fate: ProcessFate; uids: number[]; cgroup: string | null } = {
    fate: options.fate ?? 'running',
    uids: [1001, 1001, 1001, 1001],
    cgroup: null,
  };
  // Whether the control group of a unit that ended still holds a process.
  const cgroup = { populated: false };
  const opened = FreezeRecord.open(dir);
  const executor = new Executor({
    policy: options.policy ?? POLICY,
    opened,
    control: systemd,
    readProcess: async (identity) => ({
      ok: true,
      value:
        process.fate === 'ended'
          ? { fate: 'ended' }
          : {
              fate: process.fate,
              uids: process.uids,
              cgroup: process.cgroup ?? `/system.slice/${identity.unit}`,
            },
    }),
    readPopulated: async () => ({ ok: true, value: cgroup.populated }),
    bootId: BOOT,
    now: options.now ?? Date.now,
    log: (line) => log.push(line),
    retryMs: 50,
    ...(options.maxWaiting === undefined ? {} : { maxWaiting: options.maxWaiting }),
  });
  await executor.start();
  const close = async () => {
    await executor.close();
    opened.record.close();
  };
  return { executor, systemd, log, process, cgroup, opened, close };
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
      'a call of web.service that got no answer may still be carried out by systemd',
    );
    // The thaw is sent at once, and not taken as done while the freeze may still be carried out.
    expect(systemd.calls).toEqual(['freeze web.service', 'thaw web.service']);
    expect(systemd.units.get('web.service')?.freezerState).toBe('running');
    expect(await executor.read()).toMatchObject({
      freezes: [{ id: ID, state: 'thawing', freezer: 'running' }],
      busy: true,
    });
    systemd.hung.delete('web.service');
    await until(async () => (await executor.read()).freezes.length === 0);
    expect(systemd.calls).toEqual(['freeze web.service', 'thaw web.service', 'thaw web.service']);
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

  test('of a unit that ended with processes left in its control group is not done until none is', async () => {
    const { executor, systemd, cgroup, close } = await setUp();
    await executor.freeze(order());
    const web = systemd.units.get('web.service') as UnitProperties;
    web.activeState = 'failed';
    web.subState = 'failed';
    systemd.thawCall = async () => ({ ok: false, error: 'ThawUnit failed: Unit is not active' });
    cgroup.populated = true;
    expect(await executor.thaw([ID])).toEqual({
      state: 'failed',
      error: `web.service of ${ID}: web.service is failed and frozen, and its control group still holds processes`,
    });
    await Bun.sleep(80);
    expect((await executor.read()).freezes).toMatchObject([{ id: ID, state: 'thawing' }]);
    cgroup.populated = false;
    await until(async () => (await executor.read()).freezes.length === 0);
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

// The lines of a record, as the executor writes them.
const line = (fields: Record<string, unknown>): string =>
  `${JSON.stringify({ v: 1, at: '2026-12-08T12:00:00.000Z', ...fields })}\n`;
const freezing = (
  id: string,
  unit: string,
  endsAt: number,
  bootId = BOOT,
  invocationId = INVOCATION,
): string =>
  line({
    type: 'freezing',
    id,
    unit,
    endsAt: new Date(endsAt).toISOString(),
    bootId,
    invocationId,
  });

describe('the start', () => {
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
    expect(systemd.assumed).toEqual(['batch-worker.service']);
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
    // The record that takes its place held the units until each was read back thawed.
    expect(recordLines().map((entry) => [entry.type, entry.unit])).toEqual([
      ['unaccounted', 'web.service'],
      ['unaccounted', 'batch-worker.service'],
      ['unaccounted', 'report.service'],
      ['accounted', 'web.service'],
      ['accounted', 'batch-worker.service'],
      ['accounted', 'report.service'],
    ]);
    const kept = readdirSync(dir).find((name) => name.startsWith('record.jsonl.unreadable-'));
    expect(kept).toBeDefined();
    expect(readFileSync(join(dir, kept as string), 'utf8')).toBe(record);
    expect(log[0]).toBe(
      `the record cannot be read: ${recordPath()} line 2 is not an entry the executor writes in its place; web.service, batch-worker.service, report.service are thawed`,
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

// A freeze of `unit` that holds the queue until `release` is called.
const blockingFreeze = (systemd: FakeSystemd, unit: string) => {
  let release: () => void = () => {};
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const freezeCall = systemd.freezeCall;
  systemd.freezeCall = async (name) => {
    if (name === unit) await slow;
    return freezeCall(name);
  };
  return () => release();
};

describe('the process an order names', () => {
  test('is refused when it runs as another uid than the order says, or with the uid of root', async () => {
    const { executor, systemd, process, close } = await setUp();
    process.uids = [1002, 1002, 1002, 1002];
    expect(await executor.freeze(order())).toEqual({
      state: 'refused',
      refusal: 'ineligible',
      reasons: ['the process observed runs as uid 1002, not the uid 1001 observed'],
    });
    process.uids = [1001, 1001, 0, 1001];
    expect(await executor.freeze(order())).toEqual({
      state: 'refused',
      refusal: 'ineligible',
      reasons: ['the process observed runs with the uid of root'],
    });
    expect(systemd.calls).toEqual([]);
    await close();
  });

  test('is refused when it runs in another unit than the one the order freezes', async () => {
    const { executor, systemd, process, close } = await setUp();
    process.cgroup = '/system.slice/batch-worker.service';
    expect(await executor.freeze(order())).toEqual({
      state: 'refused',
      refusal: 'ineligible',
      reasons: ['the process observed is not in the control group of web.service'],
    });
    expect(systemd.calls).toEqual([]);
    process.cgroup = '/system.slice/web.service/worker';
    expect(await executor.freeze(order())).toMatchObject({ state: 'frozen' });
    await close();
  });

  test('that turns to root while it is frozen undoes the freeze', async () => {
    const { executor, systemd, process, close } = await setUp();
    const freezeCall = systemd.freezeCall;
    systemd.freezeCall = async (unit) => {
      process.uids = [0, 0, 0, 0];
      return freezeCall(unit);
    };
    expect(await executor.freeze(order())).toMatchObject({ state: 'failed' });
    expect(systemd.units.get('web.service')?.freezerState).toBe('running');
    await close();
  });
});

describe('the time of a freeze', () => {
  test('that ends while the unit and the process are read is not begun', async () => {
    let clock = Date.now();
    const { executor, systemd, close } = await setUp({ now: () => clock });
    const show = systemd.show.bind(systemd);
    systemd.show = async (unit) => {
      clock += 2000;
      return show(unit);
    };
    expect(await executor.freeze(order({ endsAt: clock + 1000 }))).toEqual({
      state: 'refused',
      refusal: 'ended',
      reasons: ['the freeze ended while the unit and the process were read'],
    });
    expect(systemd.calls).toEqual([]);
    expect(readFileSync(recordPath(), 'utf8')).toBe('');
    await close();
  });

  test('that ends before the freeze is read back is thawed, and not told frozen', async () => {
    let clock = Date.now();
    const { executor, systemd, close } = await setUp({ now: () => clock });
    const freezeCall = systemd.freezeCall;
    systemd.freezeCall = async (unit) => {
      clock += 2000;
      return freezeCall(unit);
    };
    expect(await executor.freeze(order({ endsAt: clock + 1000 }))).toEqual({
      state: 'failed',
      error: 'the freeze of web.service ended before it was read back frozen',
    });
    expect(systemd.units.get('web.service')?.freezerState).toBe('running');
    expect(recordLines().map((line) => line.type)).toEqual(['freezing', 'thawing', 'thawed']);
    await close();
  });
});

describe('a freeze that got no answer', () => {
  const unanswered = (systemd: FakeSystemd, freezer: string) => {
    systemd.freezeCall = async (unit) => {
      systemd.late.add(unit);
      (systemd.units.get(unit) as UnitProperties).freezerState = freezer;
      return { ok: false, error: 'FreezeUnit failed: Call failed: Connection timed out' };
    };
  };

  test.each(['freezing', 'running'])(
    'whose unit reads %s is held thawing until systemd can no longer carry it out',
    async (freezer) => {
      const { executor, systemd, close } = await setUp();
      unanswered(systemd, freezer);
      const answer = await executor.freeze(order());
      expect(answer).toMatchObject({ state: 'unknown' });
      expect(answer.state === 'unknown' && answer.error).toContain(
        'a call of web.service that got no answer may still be carried out by systemd',
      );
      expect(systemd.units.get('web.service')?.freezerState).toBe('running');
      // The freezer state does not tell which call made it: the freeze may still come.
      (systemd.units.get('web.service') as UnitProperties).freezerState = 'frozen';
      await Bun.sleep(120);
      expect((await executor.read()).freezes).toMatchObject([
        { id: ID, state: 'thawing', freezer: 'running' },
      ]);
      // The time systemd gives polkit passed after a later call was answered.
      systemd.late.delete('web.service');
      await until(async () => (await executor.read()).freezes.length === 0);
      expect(systemd.units.get('web.service')?.freezerState).toBe('running');
      expect(recordLines().map((line) => line.type)).toEqual(['freezing', 'thawing', 'thawed']);
      await close();
    },
  );
});

describe('a thaw that got no answer', () => {
  const unanswered = (systemd: FakeSystemd) => {
    const thawCall = systemd.thawCall;
    systemd.thawCall = async (unit) => {
      systemd.late.add(unit);
      return { ok: false, error: 'ThawUnit failed: Call failed: Connection timed out' };
    };
    return () => {
      systemd.thawCall = thawCall;
    };
  };

  test('keeps its freeze, and the unit from another, until systemd can no longer carry it out', async () => {
    const { executor, systemd, close } = await setUp();
    await executor.freeze(order());
    const answered = unanswered(systemd);
    expect(await executor.thaw([ID])).toMatchObject({ state: 'failed' });
    // A later try thaws the unit, but the first ThawUnit may still be carried out, and undo a
    // freeze carried out after it.
    answered();
    await until(async () => systemd.units.get('web.service')?.freezerState === 'running');
    await Bun.sleep(80);
    expect((await executor.read()).freezes).toMatchObject([{ id: ID, state: 'thawing' }]);
    expect(await executor.freeze(order({ id: ID2 }))).toMatchObject({
      state: 'refused',
      refusal: 'active',
    });
    systemd.late.delete('web.service');
    await until(async () => (await executor.read()).freezes.length === 0);
    expect(await executor.freeze(order({ id: ID2 }))).toMatchObject({ state: 'frozen' });
    await close();
  });

  test('of a unit left from a record that could not be read keeps it from being frozen', async () => {
    const { executor, systemd, close } = await setUp({
      record: 'not an entry\n',
      prepare: (systemd) => {
        unanswered(systemd);
      },
    });
    expect(systemd.busy()).toBe(true);
    expect(await executor.freeze(order())).toEqual({
      state: 'refused',
      refusal: 'busy',
      reasons: ['a call of web.service that got no answer may still be carried out by systemd'],
    });
    await close();
  });
});

describe('a unit started again', () => {
  test('is not thawed for a freeze of the run that ended', async () => {
    const { executor, systemd, log, close } = await setUp();
    await executor.freeze(order());
    // Thawed and started again, then frozen by an administrator.
    const web = systemd.units.get('web.service') as UnitProperties;
    web.invocationId = 'e'.repeat(32);
    web.freezerState = 'frozen';
    expect(await executor.thaw([ID])).toEqual({ state: 'thawed' });
    expect(systemd.calls).toEqual(['freeze web.service']);
    expect(web.freezerState).toBe('frozen');
    expect(log.at(-1)).toBe(
      `thawed web.service of ${ID}: the broker reverted it; web.service runs another invocation, which was not thawed`,
    );
    await close();
  });

  test('ends at the start a freeze of the run that ended', async () => {
    const record = `${freezing(ID, 'web.service', Date.now() + 600_000)}${line({ type: 'frozen', id: ID })}`;
    const { executor, systemd, log, close } = await setUp({
      record,
      prepare: (systemd) => {
        (systemd.units.get('web.service') as UnitProperties).invocationId = 'e'.repeat(32);
      },
    });
    expect(systemd.calls).toEqual([]);
    expect((await executor.read()).freezes).toEqual([]);
    expect(log).toContain(
      `thawed web.service of ${ID}: its unit was started again, which ended it; web.service runs another invocation, which was not thawed`,
    );
    await close();
  });
});

describe('the queue', () => {
  test('takes a freeze that ends before the freezes and reads waiting', async () => {
    const { executor, systemd, close } = await setUp();
    await executor.freeze(order({ endsAt: Date.now() + 100 }));
    const release = blockingFreeze(systemd, 'batch-worker.service');
    const blocking = executor.freeze(order({ id: ID3, unit: 'batch-worker.service' }));
    const waiting = executor.freeze(order({ id: ID2, unit: 'report.service' }));
    const reading = executor.read();
    await Bun.sleep(200);
    release();
    await Promise.all([blocking, waiting, reading]);
    expect(systemd.calls).toEqual([
      'freeze web.service',
      'freeze batch-worker.service',
      'thaw web.service',
      'freeze report.service',
    ]);
    await close();
  });

  test('refuses the broker past its bound, but for the emergency stop, which waiting freezes do not outlive', async () => {
    const { executor, systemd, close } = await setUp({ maxWaiting: 2 });
    const release = blockingFreeze(systemd, 'batch-worker.service');
    const blocking = executor.freeze(order({ id: ID3, unit: 'batch-worker.service' }));
    await Bun.sleep(10);
    const first = executor.freeze(order());
    const second = executor.freeze(order({ id: ID2, unit: 'report.service' }));
    const reasons = ["2 of the broker's requests wait, as many as the executor takes"];
    expect(await executor.freeze(order({ id: ID4 }))).toEqual({
      state: 'refused',
      refusal: 'overloaded',
      reasons,
    });
    expect(await executor.thaw([ID3])).toEqual({
      state: 'refused',
      refusal: 'overloaded',
      reasons,
    });
    const stop = executor.clear();
    expect(executor.clear()).toBe(stop);
    release();
    expect(await blocking).toMatchObject({ state: 'frozen' });
    expect(await stop).toEqual({ state: 'thawed' });
    for (const waiting of [first, second]) {
      expect(await waiting).toEqual({
        state: 'refused',
        refusal: 'cleared',
        reasons: ['the emergency stop was asked after the freeze'],
      });
    }
    expect(systemd.calls).toEqual(['freeze batch-worker.service', 'thaw batch-worker.service']);
    expect(await executor.freeze(order())).toMatchObject({ state: 'frozen' });
    await close();
  });
});

describe('crashes', () => {
  test('after a FreezeUnit whose answer was not written hold its thaw until systemd can no longer carry it out', async () => {
    const record = freezing(ID, 'web.service', Date.now() + 600_000);
    const { executor, systemd, close } = await setUp({
      record,
      prepare: (systemd) => {
        systemd.assumeUnanswered = (unit) => systemd.late.add(unit);
      },
    });
    expect(systemd.calls).toEqual(['thaw web.service']);
    expect(systemd.units.get('web.service')?.freezerState).toBe('running');
    expect((await executor.read()).freezes).toMatchObject([
      { id: ID, state: 'thawing', freezer: 'running' },
    ]);
    systemd.late.delete('web.service');
    await until(async () => (await executor.read()).freezes.length === 0);
    await close();
  });

  test('take every unit a record that cannot be read may hold as having a FreezeUnit with no answer', async () => {
    const record = `${freezing(ID, 'retired.service', Date.now() + 600_000)}not an entry\n`;
    const { systemd, close } = await setUp({ record });
    expect(systemd.assumed).toEqual([
      'web.service',
      'batch-worker.service',
      'report.service',
      'retired.service',
    ]);
    await close();
  });

  test('during the recovery of a record that could not be read leave the units still to thaw', async () => {
    const failing = (systemd: FakeSystemd) => {
      (systemd.units.get('report.service') as UnitProperties).freezerState = 'frozen';
      const thaw = systemd.thawCall;
      systemd.thawCall = async (unit) =>
        unit === 'report.service'
          ? { ok: false, error: 'ThawUnit failed: Connection timed out' }
          : thaw(unit);
    };
    const first = await setUp({ record: 'not an entry\n', prepare: failing });
    expect((await first.executor.read()).problem).toBe(
      'report.service could not be read back thawed after the record could not be read',
    );
    // The executor ends with no step of its own: what it held in memory is lost.
    await first.close();
    const second = await setUp({ prepare: failing });
    expect(second.systemd.assumed).toEqual(['report.service']);
    expect(second.systemd.calls).toEqual(['thaw report.service']);
    expect((await second.executor.read()).problem).toBe(
      'report.service could not be read back thawed after the record could not be read',
    );
    await second.close();
    const third = await setUp({
      prepare: (systemd) => {
        (systemd.units.get('report.service') as UnitProperties).freezerState = 'frozen';
      },
    });
    expect(third.systemd.calls).toEqual(['thaw report.service']);
    expect(third.systemd.units.get('report.service')?.freezerState).toBe('running');
    expect((await third.executor.read()).problem).toBeNull();
    await third.close();
    const fourth = await setUp();
    expect(fourth.systemd.calls).toEqual([]);
    await fourth.close();
  });

  test('one after another while a revert is not done end in the revert', async () => {
    const frozenAndStuck = (systemd: FakeSystemd) => {
      (systemd.units.get('web.service') as UnitProperties).freezerState = 'frozen';
      systemd.thawCall = async () => ({ ok: false, error: 'ThawUnit failed: Access denied' });
    };
    const first = await setUp();
    await first.executor.freeze(order());
    frozenAndStuck(first.systemd);
    expect(await first.executor.thaw([ID])).toMatchObject({ state: 'failed' });
    await first.close();
    for (let index = 0; index < 2; index += 1) {
      const again = await setUp({ prepare: frozenAndStuck });
      // Its thaw was begun: the last executor may have left a ThawUnit with no answer.
      expect(again.systemd.assumed).toEqual(['web.service']);
      expect(again.systemd.calls).toEqual(['thaw web.service']);
      expect((await again.executor.read()).freezes).toMatchObject([{ id: ID, state: 'thawing' }]);
      await again.close();
    }
    const last = await setUp({
      prepare: (systemd) => {
        (systemd.units.get('web.service') as UnitProperties).freezerState = 'frozen';
      },
    });
    expect(last.systemd.units.get('web.service')?.freezerState).toBe('running');
    expect((await last.executor.read()).freezes).toEqual([]);
    expect(last.log).toContain(`thawed web.service of ${ID}: the broker reverted it`);
    await last.close();
  });
});

describe('the policy', () => {
  test('bounds how many units are frozen at once, a unit left from an unreadable record counted', async () => {
    const { executor, close } = await setUp({
      policy: { ...POLICY, maxActive: 1 },
      record: 'not an entry\n',
      prepare: (systemd) => {
        (systemd.units.get('report.service') as UnitProperties).freezerState = 'frozen';
        const thaw = systemd.thawCall;
        systemd.thawCall = async (unit) =>
          unit === 'report.service'
            ? { ok: false, error: 'ThawUnit failed: Access denied' }
            : thaw(unit);
      },
    });
    const reasons = ['as many units are held frozen as the policy allows at once, 1'];
    expect(await executor.freeze(order())).toEqual({ state: 'refused', refusal: 'limit', reasons });
    await close();
    const again = await setUp({ policy: { ...POLICY, maxActive: 1 } });
    expect(await again.executor.freeze(order())).toMatchObject({ state: 'frozen' });
    expect(await again.executor.freeze(order({ id: ID2, unit: 'report.service' }))).toEqual({
      state: 'refused',
      refusal: 'limit',
      reasons,
    });
    await again.close();
  });
});

describe('a freeze whose record took its time', () => {
  test('is not begun, and its record ends it', async () => {
    let clock = Date.now();
    const { executor, systemd, close } = await setUp({ now: () => clock });
    const append = FreezeRecord.prototype.append;
    FreezeRecord.prototype.append = function (entry, at) {
      append.call(this, entry, at);
      if (entry.type === 'freezing') clock += 2000;
    };
    try {
      expect(await executor.freeze(order({ endsAt: clock + 1000 }))).toEqual({
        state: 'refused',
        refusal: 'ended',
        reasons: ['the freeze ended while its record was written'],
      });
    } finally {
      FreezeRecord.prototype.append = append;
    }
    expect(systemd.calls).toEqual([]);
    expect(recordLines().map((line) => [line.type, line.why])).toEqual([
      ['freezing', undefined],
      ['thawed', 'it ended before it was carried out'],
    ]);
    expect((await executor.read()).freezes).toEqual([]);
    await close();
  });
});

describe('an operation over many units', () => {
  test('lets a thaw owed run between two of them', async () => {
    const { executor, systemd, close } = await setUp();
    await executor.freeze(order({ endsAt: Date.now() + 300 }));
    await executor.freeze(order({ id: ID2, unit: 'batch-worker.service' }));
    await executor.freeze(order({ id: ID3, unit: 'report.service' }));
    const seen: string[] = [];
    const show = systemd.show.bind(systemd);
    // The read's first unit takes until web.service's freeze ended.
    systemd.show = async (unit) => {
      seen.push(`show ${unit}`);
      if (seen.length === 1) await Bun.sleep(500);
      return show(unit);
    };
    const thawCall = systemd.thawCall;
    systemd.thawCall = async (unit) => {
      seen.push(`thaw ${unit}`);
      return thawCall(unit);
    };
    const reading = await executor.read();
    // The read began before web.service's freeze ended, which was thawed before the read went on.
    expect(seen[0]).toBe('show web.service');
    expect(seen.indexOf('thaw web.service')).toBeLessThan(
      seen.indexOf('show batch-worker.service'),
    );
    expect(reading.freezes.map((freeze) => freeze.id)).toEqual([ID2, ID3]);
    await close();
  });

  test('lets a thaw owed run between two units of a revert', async () => {
    const { executor, systemd, close } = await setUp();
    await executor.freeze(order({ endsAt: Date.now() + 300 }));
    await executor.freeze(order({ id: ID2, unit: 'batch-worker.service' }));
    await executor.freeze(order({ id: ID3, unit: 'report.service' }));
    const thawed: string[] = [];
    const thawCall = systemd.thawCall;
    // The revert's first unit takes until web.service's freeze ended.
    systemd.thawCall = async (unit) => {
      thawed.push(unit);
      if (thawed.length === 1) await Bun.sleep(500);
      return thawCall(unit);
    };
    expect(await executor.thaw([ID2, ID3])).toEqual({ state: 'thawed' });
    expect(thawed).toEqual(['batch-worker.service', 'web.service', 'report.service']);
    await close();
  });
});
