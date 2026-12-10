import { afterEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OutcomeUnknown } from '../../src/response/adapters/adapter.ts';
import { MAX_BETWEEN_TURNS, MAX_WAITING } from '../../src/response/engine.ts';
import {
  EXECUTOR_SOCKET,
  type ExecutorClient,
  ExecutorUnreached,
  type FreezeOutcome,
  type ThawOutcome,
} from '../../src/response/executor/client.ts';
import {
  Executor,
  type ExecutorReading,
  type FreezeOrder,
} from '../../src/response/executor/executor.ts';
import { FreezeRecord } from '../../src/response/executor/record.ts';
import type { CallOutcome } from '../../src/response/executor/systemd.ts';
import { type BrokerPolicy, parsePolicy } from '../../src/response/policy.ts';
import type { UnitProperties } from '../../src/response/unit-state.ts';
import { BOOT, FakeSystemd, INVOCATION } from './executor/fake-systemd.ts';
import {
  ADMIN,
  AUTOMATIC,
  attest,
  automaticOf,
  CLIENT,
  evidence,
  MemoryFirewall,
  POLICY_USERS,
  policyDocument,
  policyOf,
  request,
  T0,
} from './fixtures.ts';
import { entriesOf, typesOf as journalTypes, setUp, tearDown } from './harness.ts';

// The broker with its executor: the executor of the tests, in this process, on a record of its own
// and a systemd in memory, behind a client whose calls fail as a socket fails them.

const FALCO = generateKeyPairSync('ed25519');
const UNIT = 'batch-worker.service';

const FREEZE = {
  mode: 'approval',
  scope: 'host',
  maxSeconds: 120,
  minSeverity: 'high',
  maxEventAgeSeconds: 300,
  perHour: 5,
  maxActive: 2,
  allowRenewal: false,
  cooldownSeconds: 300,
  maxFrozenSecondsPerUnitPerDay: 600,
  allowedUnits: ['web.service', UNIT],
};

// A policy that allows blocks, as the broker's tests write it, and freezes on Falco's alerts.
const freezePolicy = (): BrokerPolicy => {
  const document = policyDocument() as ReturnType<typeof policyDocument> & {
    issuers: Record<string, unknown>;
    actions: Record<string, unknown>;
  };
  document.issuers['falco-vm01'] = {
    sources: ['falco'],
    keys: {
      'falco-2026-12': FALCO.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    },
    detections: ['Crypto miner launched'],
  };
  document.actions['systemd.freeze_unit'] = FREEZE;
  const result = parsePolicy(JSON.stringify(document), POLICY_USERS);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

// The freeze's automatic policy in its shadow, narrower than the action's: the miner's detection
// alone, more severe, fresher and shorter, of the batch worker alone.
const FREEZE_SHADOW = {
  shadow: true,
  detections: { 'falco-vm01': ['Crypto miner launched'] },
  minSeverity: 'critical',
  maxEventAgeSeconds: 120,
  maxSeconds: 120,
  maxActive: 1,
  perHour: 3,
  allowedUnits: [UNIT],
  breaker: { maxRequests: 4, windowSeconds: 600, maxFailures: 1 },
};

// The shadow of blocks, beside the freeze's.
const BLOCK_SHADOW = { automatic: { ...AUTOMATIC, shadow: true } };

// The policy of freezePolicy with the freeze's shadow, changed by `shadow`, and its action by
// `freeze`: Falco's issuer lists a second detection, which the shadow does not take. `blocks`
// changes the action of blocks.
const shadowFreezePolicy = (
  shadow: Record<string, unknown> = {},
  freeze: Record<string, unknown> = {},
  blocks: Record<string, unknown> = {},
): BrokerPolicy => {
  const document = policyDocument() as ReturnType<typeof policyDocument> & {
    issuers: Record<string, unknown>;
    actions: Record<string, Record<string, unknown>>;
  };
  document.issuers['falco-vm01'] = {
    sources: ['falco'],
    keys: {
      'falco-2026-12': FALCO.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    },
    detections: ['Crypto miner launched', 'Shell in a workload'],
  };
  document.actions['systemd.freeze_unit'] = {
    ...FREEZE,
    automatic: { ...FREEZE_SHADOW, ...shadow },
    ...freeze,
  };
  Object.assign(document.actions['firewall.block_ip'] as Record<string, unknown>, blocks);
  const result = parsePolicy(JSON.stringify(document), POLICY_USERS);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

// The process the sensor observed, as the executor is given it.
const PROCESS = {
  bootId: BOOT,
  pid: 1842,
  starttime: '12938742',
  uid: 1001,
  cgroupId: '98217',
  invocationId: INVOCATION,
};

// Each request rests on an observation of its own: the broker takes an observation once.
let observations = 0;
const freezeRequest = (
  over: Record<string, unknown> = {},
  claimed: Record<string, unknown> = {},
): Record<string, unknown> => {
  const unit = (over.unit as string | undefined) ?? UNIT;
  observations += 1;
  return {
    v: 1,
    type: 'request',
    id: randomUUID(),
    action: 'systemd.freeze_unit',
    unit,
    seconds: 120,
    rule: 'falco-alerts',
    session: '1a2b3c4d5e6f',
    finding: 1,
    rationale: 'A miner runs in this unit.',
    evidence: attest(
      {
        issuer: 'falco-vm01',
        sensor: 'falco:run-1',
        asset: 'vm01',
        source: 'falco',
        severity: 'critical',
        role: 'process',
        rule: 'Crypto miner launched',
        observedAt: new Date(T0 + observations).toISOString(),
        ...PROCESS,
        startedAt: '1796734777123456789',
        exe: '/tmp/.x/kworker',
        exeIno: '8391827',
        exeCtime: '1796734770000000001',
        unit,
        ...claimed,
      },
      FALCO.privateKey,
      'falco-2026-12',
    ),
    ...over,
  };
};

type Call = 'freeze' | 'thaw' | 'clear' | 'read';

// The executor of a test behind a client: a call `unreached` names never reaches it, and one `lost`
// names is carried out and its answer lost.
class LinkedExecutor implements ExecutorClient {
  target: Executor | null = null;
  readonly calls: Call[] = [];
  readonly unreached = new Set<Call>();
  readonly lost = new Set<Call>();
  // Run as a freeze is sent.
  sending: () => void = () => {};
  private heldRead: { answered: () => void; released: Promise<Error | undefined> } | null = null;

  // Holds the answer of the next reading, as the executor gave it, until `release`: `answered`
  // resolves once the executor answered. Released with `failure`, the reading fails with it, as
  // the client fails one the executor answers too late.
  holdNextRead(): { answered: Promise<void>; release: (failure?: Error) => void } {
    let answered: () => void = () => {};
    let release: (failure?: Error) => void = () => {};
    const told = new Promise<void>((resolve) => {
      answered = resolve;
    });
    const released = new Promise<Error | undefined>((resolve) => {
      release = resolve;
    });
    this.heldRead = { answered, released };
    return { answered: told, release };
  }

  private async call<T>(name: Call, run: (executor: Executor) => Promise<T>): Promise<T> {
    this.calls.push(name);
    if (this.target === null || this.unreached.has(name)) {
      throw new ExecutorUnreached(`connect ENOENT ${EXECUTOR_SOCKET}`);
    }
    const answer = await run(this.target);
    if (this.lost.has(name)) throw new OutcomeUnknown('the executor did not answer within 90 s');
    return answer;
  }

  freeze(order: FreezeOrder): Promise<FreezeOutcome> {
    this.sending();
    return this.call('freeze', (executor) => executor.freeze(order));
  }

  thaw(ids: readonly string[]): Promise<ThawOutcome> {
    return this.call('thaw', (executor) => executor.thaw(ids));
  }

  clear(): Promise<ThawOutcome> {
    return this.call('clear', (executor) => executor.clear());
  }

  read(): Promise<ExecutorReading> {
    const held = this.heldRead;
    this.heldRead = null;
    return this.call('read', async (executor) => {
      const reading = await executor.read();
      if (held !== null) {
        held.answered();
        const failure = await held.released;
        if (failure !== undefined) throw failure;
      }
      return reading;
    });
  }
}

// What `promise` gave, or 'waiting' when it has not settled within a second.
const soon = <T>(promise: Promise<T>): Promise<T | 'waiting'> =>
  Promise.race([
    promise,
    new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 1000)),
  ]);

const THAW_FAILS = async (): Promise<CallOutcome> => ({
  ok: false,
  error: 'ThawUnit failed: Connection timed out',
});

let executorDir = '';
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await tearDown();
  if (executorDir !== '') rmSync(executorDir, { recursive: true, force: true });
  executorDir = '';
});

const withExecutor = async (
  options: { policy?: BrokerPolicy; units?: string[]; executor?: boolean } = {},
) => {
  executorDir = mkdtempSync(join(tmpdir(), 'broker-executor-'));
  const systemd = new FakeSystemd('web.service', UNIT, 'report.service');
  const link = new LinkedExecutor();
  // The process the evidence names, as the broker and the executor read it.
  const live: { fate: 'running' | 'ended' } = { fate: 'running' };
  const b = setUp({
    policy: options.policy ?? freezePolicy(),
    adapter: (now) => new MemoryFirewall(now),
    ...(options.executor === false ? {} : { executor: link }),
    readUnit: (unit) => systemd.show(unit),
    readProcess: async () => ({ ok: true, value: live.fate }),
  });
  // Starts the executor on its record, as its unit starts it, and `close` stops it, as a crash or
  // its unit's stop does: what it holds stays frozen.
  const startExecutor = async () => {
    const opened = FreezeRecord.open(executorDir);
    const executor = new Executor({
      policy: {
        broker: { user: 'nullrivet-response', uid: 990 },
        units: options.units ?? ['web.service', UNIT],
        maxActive: 2,
        maxSeconds: 3600,
      },
      opened,
      control: systemd,
      readProcess: async (identity) => ({
        ok: true,
        value:
          live.fate === 'ended'
            ? { fate: 'ended' }
            : {
                fate: 'running',
                uids: [1001, 1001, 1001, 1001],
                cgroup: `/system.slice/${identity.unit}`,
              },
      }),
      readPopulated: async () => ({ ok: true, value: false }),
      bootId: BOOT,
      // The system's clock, which a step moves and the broker's does not.
      now: () => b.clock.now + b.clock.step,
      log: () => {},
      retryMs: 50,
    });
    await executor.start();
    link.target = executor;
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      if (link.target === executor) link.target = null;
      await executor.close();
      opened.record.close();
    };
    closers.push(close);
    return { executor, close };
  };
  const started = await startExecutor();
  await b.engine.start();
  return {
    b,
    firewall: b.adapter as MemoryFirewall,
    systemd,
    link,
    live,
    startExecutor,
    executor: started.executor,
    stopExecutor: started.close,
    freezerOf: (unit = UNIT) => systemd.units.get(unit)?.freezerState,
    // Asks for a freeze, which waits for an administrator.
    pendingFreeze: async (over: Record<string, unknown> = {}) => {
      const asked = freezeRequest(over);
      expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'pending' });
      return asked.id as string;
    },
    stateOf: (id: string) => b.engine.state(CLIENT, { v: 1, type: 'state', id }),
    // The types of the journal's entries of request `id`.
    typesOf: (id: string) =>
      entriesOf(b.journalPath)
        .filter((entry) => entry.id === id || (entry.request as { id?: string })?.id === id)
        .map((entry) => entry.type),
  };
};

const iso = (time: number): string => new Date(time).toISOString();

describe.if(process.platform === 'linux')('the broker with its executor', () => {
  test('freezes a unit an administrator approves, once the journal holds the approval', async () => {
    const { b, systemd, link, freezerOf, typesOf } = await withExecutor();
    const asked = freezeRequest();
    const id = asked.id as string;
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'pending' });
    expect(await b.engine.pending()).toMatchObject({
      ok: true,
      pending: [
        {
          id,
          action: 'systemd.freeze_unit',
          unit: UNIT,
          detection: 'Crypto miner launched',
          process: { pid: 1842, exe: '/tmp/.x/kworker', uid: 1001 },
          eligibility: { status: 'eligible', reasons: [] },
        },
      ],
    });
    expect(link.calls).not.toContain('freeze');
    const journaled: unknown[][] = [];
    link.sending = () => journaled.push(typesOf(id));
    expect(await b.engine.approve(ADMIN, id)).toMatchObject({
      ok: true,
      request: { state: 'applied', endsAt: iso(b.clock.now + 120_000) },
    });
    expect(journaled).toEqual([['requested', 'approved']]);
    expect(typesOf(id)).toEqual(['requested', 'approved', 'applied']);
    expect(systemd.calls).toEqual([`freeze ${UNIT}`]);
    expect(freezerOf()).toBe('frozen');
    expect(await b.engine.active()).toMatchObject({
      ok: true,
      active: {
        responses: [
          { id, action: 'systemd.freeze_unit', unit: UNIT, held: true, freezer: 'frozen' },
        ],
        freezes: { unaccounted: [] },
      },
    });
  });

  test('leaves a freeze asked in the automatic mode to an administrator', async () => {
    const { b, link, systemd } = await withExecutor();
    const asked = freezeRequest({ mode: 'automatic' });
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'pending' });
    expect(link.calls).not.toContain('freeze');
    expect(systemd.calls).toEqual([]);
  });

  test("carries out a freeze only within both its policy and the executor's", async () => {
    const { b, systemd, pendingFreeze, typesOf } = await withExecutor({ units: ['web.service'] });
    // The broker's policy does not list the unit.
    expect(await b.engine.request(CLIENT, freezeRequest({ unit: 'report.service' }))).toMatchObject(
      { state: 'refused', refusal: 'unit' },
    );
    // The broker's policy lists it; the executor's does not.
    const id = await pendingFreeze();
    expect(await b.engine.approve(ADMIN, id)).toMatchObject({
      ok: true,
      request: { state: 'failed' },
    });
    expect(typesOf(id)).toEqual(['requested', 'approved', 'failed', 'undone']);
    expect(entriesOf(b.journalPath).at(-2)?.error).toContain('the executor refused it (unit)');
    expect(systemd.calls).toEqual([]);
  });

  test('reads the unit and the process again at the approval, and refuses what changed', async () => {
    const { b, systemd, live, link, pendingFreeze, typesOf } = await withExecutor();
    const ended = await pendingFreeze();
    live.fate = 'ended';
    expect(await b.engine.approve(ADMIN, ended)).toMatchObject({
      ok: false,
      refusal: 'ineligible',
      error: expect.stringContaining('its target refuses it now: it is not eligible:'),
    });
    expect(await b.engine.pending()).toMatchObject({
      pending: [{ id: ended, eligibility: { status: 'ineligible' } }],
    });
    // Asked once the process ended, it is refused at once.
    expect(await b.engine.request(CLIENT, freezeRequest({ unit: 'web.service' }))).toMatchObject({
      state: 'refused',
      refusal: 'ineligible',
    });
    live.fate = 'running';
    const restarted = await pendingFreeze({ unit: 'web.service' });
    (systemd.units.get('web.service') as UnitProperties).invocationId = 'e0'.repeat(16);
    const refused = await b.engine.approve(ADMIN, restarted);
    expect(refused).toMatchObject({ ok: false, refusal: 'ineligible' });
    expect(refused.ok ? '' : refused.error).toContain(
      'the unit runs another invocation than the one the sensor observed',
    );
    expect(link.calls).not.toContain('freeze');
    expect(systemd.calls).toEqual([]);
    expect(typesOf(ended)).toEqual(['requested']);
  });

  test('fails a freeze that never reached the executor, and reads back one whose answer was lost', async () => {
    const { b, systemd, link, pendingFreeze, stateOf, typesOf } = await withExecutor();
    const unreached = await pendingFreeze();
    link.unreached.add('freeze');
    expect(await b.engine.approve(ADMIN, unreached)).toMatchObject({
      ok: true,
      request: { state: 'failed' },
    });
    expect(systemd.calls).toEqual([]);
    link.unreached.clear();
    // Carried out, its answer lost, and the executor not read since: not known until it is read
    // back.
    const lost = await pendingFreeze({ unit: 'web.service' });
    link.lost.add('freeze');
    link.sending = () => link.unreached.add('read');
    expect(await b.engine.approve(ADMIN, lost)).toMatchObject({
      ok: true,
      request: { state: 'unknown' },
    });
    expect(await b.engine.status()).toMatchObject({
      ok: true,
      status: { executor: expect.stringContaining('the executor cannot be read back') },
    });
    link.unreached.clear();
    await b.engine.tick();
    expect(stateOf(lost)).toMatchObject({ state: 'applied' });
    expect(typesOf(lost)).toEqual(['requested', 'approved', 'applied']);
    expect(systemd.calls).toEqual(['freeze web.service']);
    expect(await b.engine.status()).toMatchObject({ ok: true, status: { executor: null } });
  });

  test('reads back after a crash a freeze whose outcome the journal lacks, and never asks for it again', async () => {
    const { b, systemd, link, pendingFreeze, stateOf, typesOf } = await withExecutor();
    const held = await pendingFreeze();
    await b.engine.approve(ADMIN, held);
    // The broker ended once the executor froze the unit, before the outcome was written.
    await b.engine.close();
    const lines = entriesOf(b.journalPath);
    writeFileSync(
      b.journalPath,
      `${lines
        .filter((entry) => !(entry.type === 'applied' && entry.id === held))
        .map((entry) => JSON.stringify(entry))
        .join('\n')}\n`,
    );
    await b.restart();
    await b.engine.start();
    expect(stateOf(held)).toMatchObject({ state: 'applied' });
    expect(typesOf(held)).toEqual(['requested', 'approved', 'applied']);
    expect(link.calls.filter((call) => call === 'freeze')).toHaveLength(1);
    expect(systemd.calls).toEqual([`freeze ${UNIT}`]);
  });

  test('fails after a crash a freeze whose outcome the journal lacks and the executor never held', async () => {
    const { b, systemd, link, pendingFreeze, stateOf, typesOf } = await withExecutor();
    const id = await pendingFreeze();
    link.unreached.add('freeze');
    await b.engine.approve(ADMIN, id);
    link.unreached.clear();
    // The broker ended once the approval was written, before it asked the executor.
    await b.engine.close();
    writeFileSync(
      b.journalPath,
      `${entriesOf(b.journalPath)
        .filter(
          (entry) => !((entry.type === 'failed' || entry.type === 'undone') && entry.id === id),
        )
        .map((entry) => JSON.stringify(entry))
        .join('\n')}\n`,
    );
    await b.restart();
    await b.engine.start();
    expect(stateOf(id)).toMatchObject({ state: 'failed', removed: true });
    expect(entriesOf(b.journalPath).at(-2)).toMatchObject({
      type: 'failed',
      id,
      error: 'the executor does not hold it',
    });
    expect(typesOf(id)).toEqual(['requested', 'approved', 'failed', 'undone']);
    expect(systemd.calls).toEqual([]);
  });

  test('approves no freeze while the executor cannot be read, and takes back its freezes once it starts again', async () => {
    const { b, systemd, pendingFreeze, stateOf, startExecutor, stopExecutor, freezerOf } =
      await withExecutor();
    const held = await pendingFreeze();
    await b.engine.approve(ADMIN, held);
    await stopExecutor();
    const other = await pendingFreeze({ unit: 'web.service' });
    const refused = await b.engine.approve(ADMIN, other);
    expect(refused).toMatchObject({ ok: false, refusal: 'executor' });
    expect(refused.ok ? '' : refused.error).toContain('the executor cannot be read back');
    // An executor not read settles nothing.
    await b.engine.tick();
    expect(stateOf(held)).toMatchObject({ state: 'applied' });
    await startExecutor();
    expect(await b.engine.reconcileNow()).toMatchObject({
      ok: true,
      reconciled: { changes: [], executor: null },
    });
    expect(freezerOf()).toBe('frozen');
    expect(await b.engine.approve(ADMIN, other)).toMatchObject({
      ok: true,
      request: { state: 'applied' },
    });
    expect(systemd.calls).toEqual([`freeze ${UNIT}`, 'freeze web.service']);
  });

  test('ends a freeze the executor thawed at its end while the broker did not run', async () => {
    const { b, systemd, pendingFreeze, stateOf, typesOf, startExecutor, stopExecutor, freezerOf } =
      await withExecutor();
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    await b.engine.close();
    // The executor thaws it at its end: here as it does when it starts past that end.
    b.clock.now += 130_000;
    await stopExecutor();
    await startExecutor();
    expect(freezerOf()).toBe('running');
    await b.restart();
    await b.engine.start();
    expect(stateOf(id)).toMatchObject({ state: 'ended' });
    expect(typesOf(id)).toEqual(['requested', 'approved', 'applied', 'ended', 'undone']);
    expect(systemd.calls).toEqual([`freeze ${UNIT}`, `thaw ${UNIT}`]);
  });

  test("ends a freeze when the broker's clock reaches its end, the system's clock apart from it", async () => {
    const { b, executor, pendingFreeze, stateOf, startExecutor, stopExecutor } =
      await withExecutor();
    // The system's clock set 30 seconds forward, less than the broker takes apart from its own.
    b.clock.step = 30_000;
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    expect((await executor.read()).freezes[0]?.endsAt).toBe(b.clock.now + b.clock.step + 120_000);
    // 95 seconds on by the broker's clock, 125 by the system's: the executor, started again, still
    // holds it.
    b.clock.now += 95_000;
    await stopExecutor();
    await startExecutor();
    await b.engine.tick();
    expect(stateOf(id)).toMatchObject({ state: 'applied' });
  });

  test('keeps in view a freeze its end did not thaw, and approves no other until it is read back thawed', async () => {
    const { b, systemd, pendingFreeze, stateOf, typesOf, freezerOf } = await withExecutor();
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    systemd.thawCall = THAW_FAILS;
    b.clock.now += 140_000;
    await b.engine.tick();
    expect(typesOf(id).at(-1)).toBe('ended');
    expect(freezerOf()).toBe('frozen');
    // Ended, and not undone: a client is told the unit was not read back thawed.
    expect(stateOf(id)).toMatchObject({ state: 'ended', removed: false });
    expect(await b.engine.active()).toMatchObject({
      ok: true,
      active: {
        responses: [],
        freezes: {
          unaccounted: [
            {
              id,
              unit: UNIT,
              why: expect.stringContaining('ThawUnit failed: Connection timed out'),
            },
          ],
        },
      },
    });
    const other = await pendingFreeze({ unit: 'web.service' });
    expect(await b.engine.approve(ADMIN, other)).toMatchObject({ ok: false, refusal: 'executor' });
    systemd.thawCall = async (unit) => systemd.apply(unit, 'running');
    expect(await b.engine.approve(ADMIN, other)).toMatchObject({
      ok: true,
      request: { state: 'applied' },
    });
    expect(freezerOf()).toBe('running');
    expect(stateOf(id)).toMatchObject({ state: 'ended', removed: true });
  });

  test('tells a failed freeze undone only once the executor no longer holds its unit', async () => {
    const { b, systemd, live, pendingFreeze, stateOf, typesOf, freezerOf } = await withExecutor();
    const id = await pendingFreeze();
    // The process ends as its unit is frozen: the executor thaws the unit, here in vain.
    systemd.freezeCall = async (unit) => {
      live.fate = 'ended';
      return systemd.apply(unit, 'frozen');
    };
    systemd.thawCall = THAW_FAILS;
    expect(await b.engine.approve(ADMIN, id)).toMatchObject({
      ok: true,
      request: { state: 'failed' },
    });
    expect(typesOf(id).at(-1)).toBe('failed');
    expect(freezerOf()).toBe('frozen');
    expect(stateOf(id)).toMatchObject({ state: 'failed', removed: false });
    systemd.thawCall = async (unit) => systemd.apply(unit, 'running');
    await b.engine.tick();
    expect(freezerOf()).toBe('running');
    expect(stateOf(id)).toMatchObject({ state: 'failed', removed: true });
  });

  test('keeps a freeze past every window it counts while its unit is not read back thawed', async () => {
    const { b, systemd, pendingFreeze, stateOf, freezerOf } = await withExecutor();
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    systemd.thawCall = THAW_FAILS;
    b.clock.now += 140_000;
    await b.engine.tick();
    // Two days on, past the day, the cooldowns and the age of an observation it keeps requests for.
    b.clock.now += 2 * 86_400_000;
    await b.engine.tick();
    // A request forgets what is past them, whatever the request.
    expect(await b.engine.request(CLIENT, { v: 1, type: 'request' })).toMatchObject({
      refusal: 'malformed',
    });
    expect(stateOf(id)).toMatchObject({ state: 'ended', removed: false });
    // And so does a start, on what the journal holds, once the executor was read.
    await b.restart();
    await b.engine.start();
    expect(freezerOf()).toBe('frozen');
    expect(stateOf(id)).toMatchObject({ state: 'ended', removed: false });
    systemd.thawCall = async (unit) => systemd.apply(unit, 'running');
    await b.engine.tick();
    expect(freezerOf()).toBe('running');
    expect(stateOf(id)).toMatchObject({ state: 'ended', removed: true });
    // Kept for those windows past the reading that showed it thawed, across a restart, so that a
    // client following it is told: then forgotten.
    await b.restart();
    await b.engine.start();
    expect(stateOf(id)).toMatchObject({ state: 'ended', removed: true });
    b.clock.now += 2 * 86_400_000;
    await b.restart();
    await b.engine.start();
    expect(stateOf(id)).toMatchObject({ state: 'refused', refusal: 'not-known' });
  });

  test('tells no freeze undone while a call the executor made of systemd may still be carried out', async () => {
    const { b, systemd, pendingFreeze, stateOf, freezerOf } = await withExecutor();
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    // A FreezeUnit of another unit that got no answer: the executor no longer holds this freeze,
    // but its reading may still change.
    systemd.late.add('report.service');
    const reverted = await b.engine.revert(ADMIN, id);
    expect(reverted).toMatchObject({ ok: false });
    expect(freezerOf()).toBe('running');
    expect(stateOf(id)).toMatchObject({ state: 'reverted', removed: false });
    systemd.late.delete('report.service');
    await b.engine.tick();
    expect(stateOf(id)).toMatchObject({ state: 'reverted', removed: true });
    // The stop alike.
    const other = await pendingFreeze({ unit: 'web.service' });
    await b.engine.approve(ADMIN, other);
    systemd.late.add('report.service');
    const stopped = await b.engine.stop(ADMIN);
    expect(stopped).toMatchObject({ ok: false });
    expect(stopped.ok ? '' : stopped.error).toContain(
      'systemd.freeze_unit: a call the executor made of systemd may still be carried out',
    );
    expect(stateOf(other)).toMatchObject({ state: 'cleared', removed: false });
    systemd.late.delete('report.service');
    await b.engine.tick();
    expect(stateOf(other)).toMatchObject({ state: 'cleared', removed: true });
  });

  test('ends a freeze held past its end whatever systemd shows of its unit', async () => {
    const { b, systemd, pendingFreeze, typesOf } = await withExecutor();
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    systemd.show = async () => ({ ok: false, error: 'systemctl gave no answer within 5 s' });
    systemd.thawCall = THAW_FAILS;
    b.clock.now += 140_000;
    await b.engine.tick();
    expect(typesOf(id).at(-1)).toBe('ended');
  });

  test('approves no freeze while systemd is not read back holding one in force frozen', async () => {
    const { b, systemd, pendingFreeze, stateOf } = await withExecutor();
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    const show = systemd.show.bind(systemd);
    systemd.show = async (unit) =>
      unit === UNIT ? { ok: false, error: 'systemctl gave no answer within 5 s' } : show(unit);
    await b.engine.tick();
    expect(stateOf(id)).toMatchObject({ state: 'applied' });
    expect(await b.engine.status()).toMatchObject({
      ok: true,
      status: {
        executor: `the executor holds 1 freezes of responses in force that systemd was not read back holding frozen: ${UNIT} (its freezer state could not be read)`,
      },
    });
    expect(await b.engine.active()).toMatchObject({
      ok: true,
      active: { responses: [{ id, held: true, freezer: null }] },
    });
    const other = await pendingFreeze({ unit: 'web.service' });
    expect(await b.engine.approve(ADMIN, other)).toMatchObject({ ok: false, refusal: 'executor' });
    // Still being frozen tells no more.
    systemd.show = show;
    const properties = systemd.units.get(UNIT) as UnitProperties;
    properties.freezerState = 'freezing';
    expect(await b.engine.approve(ADMIN, other)).toMatchObject({ ok: false, refusal: 'executor' });
    properties.freezerState = 'frozen';
    expect(await b.engine.approve(ADMIN, other)).toMatchObject({
      ok: true,
      request: { state: 'applied' },
    });
    expect(stateOf(id)).toMatchObject({ state: 'applied' });
  });

  test('takes a unit thawed by hand before its end as lost, and never freezes it again', async () => {
    const { b, systemd, link, pendingFreeze, typesOf, freezerOf } = await withExecutor();
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    systemd.apply(UNIT, 'running');
    await b.engine.tick();
    await b.engine.tick();
    expect(typesOf(id)).toEqual(['requested', 'approved', 'applied', 'lost', 'undone']);
    expect(link.calls.filter((call) => call === 'freeze')).toHaveLength(1);
    expect(systemd.calls.filter((call) => call.startsWith('freeze'))).toEqual([`freeze ${UNIT}`]);
    expect(freezerOf()).toBe('running');
    expect(await b.engine.status()).toMatchObject({ ok: true, status: { executor: null } });
  });

  test('thaws a reverted freeze, and tells it undone once the executor is read back without it', async () => {
    const { b, systemd, pendingFreeze, stateOf, freezerOf } = await withExecutor();
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    expect(await b.engine.revert(ADMIN, id)).toMatchObject({
      ok: true,
      request: { state: 'reverted', removed: true },
    });
    expect(freezerOf()).toBe('running');
    // One whose thaw fails is held reverted, and thawed at a later reading.
    const other = await pendingFreeze({ unit: 'web.service' });
    await b.engine.approve(ADMIN, other);
    systemd.thawCall = THAW_FAILS;
    const reverted = await b.engine.revert(ADMIN, other);
    expect(reverted).toMatchObject({ ok: false });
    expect(reverted.ok ? '' : reverted.error).toContain(
      'reverted, and it could not be read back undone',
    );
    expect(stateOf(other)).toMatchObject({ state: 'reverted', removed: false });
    expect(freezerOf('web.service')).toBe('frozen');
    systemd.thawCall = async (unit) => systemd.apply(unit, 'running');
    await b.engine.tick();
    expect(stateOf(other)).toMatchObject({ state: 'reverted', removed: true });
    expect(freezerOf('web.service')).toBe('running');
  });

  test('thaws a freeze no response of the journal accounts for, and approves none until it is read back thawed', async () => {
    const { b, systemd, executor, pendingFreeze, freezerOf } = await withExecutor();
    const stray = randomUUID();
    expect(
      await executor.freeze({
        id: stray,
        unit: 'web.service',
        endsAt: b.clock.now + 60_000,
        process: PROCESS,
      }),
    ).toMatchObject({ state: 'frozen' });
    systemd.thawCall = THAW_FAILS;
    const id = await pendingFreeze();
    const refused = await b.engine.approve(ADMIN, id);
    expect(refused).toMatchObject({ ok: false, refusal: 'executor' });
    expect(refused.ok ? '' : refused.error).toContain(
      'the executor holds 1 freezes no response in force of the journal accounts for: web.service',
    );
    expect(b.log).toContain(
      `the executor holds a freeze of web.service that no response of the journal accounts for: ${stray}`,
    );
    systemd.thawCall = async (unit) => systemd.apply(unit, 'running');
    expect(await b.engine.approve(ADMIN, id)).toMatchObject({
      ok: true,
      request: { state: 'applied' },
    });
    expect(freezerOf('web.service')).toBe('running');
    expect(freezerOf()).toBe('frozen');
  });

  test('stops both domains: removes the blocks and thaws the units, each read back', async () => {
    const { b, firewall, executor, pendingFreeze, stateOf, freezerOf } = await withExecutor();
    const block = request();
    await b.engine.request(CLIENT, block);
    await b.engine.approve(ADMIN, block.id as string);
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    expect(firewall.blocks).toHaveLength(1);
    expect(await b.engine.stop(ADMIN)).toMatchObject({ ok: true });
    expect(firewall.blocks).toEqual([]);
    expect(freezerOf()).toBe('running');
    expect(await executor.read()).toMatchObject({ freezes: [] });
    expect(stateOf(id)).toMatchObject({ state: 'cleared', removed: true });
    expect(stateOf(block.id as string)).toMatchObject({ state: 'cleared', removed: true });
  });

  test('removes the blocks at a stop whatever becomes of the executor', async () => {
    const { b, firewall, pendingFreeze, stateOf, freezerOf, startExecutor, stopExecutor } =
      await withExecutor();
    const block = request();
    await b.engine.request(CLIENT, block);
    await b.engine.approve(ADMIN, block.id as string);
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    await stopExecutor();
    const stopped = await b.engine.stop(ADMIN);
    expect(stopped).toMatchObject({ ok: false });
    expect(stopped.ok ? '' : stopped.error).toContain('systemd.freeze_unit: ');
    expect(stopped.ok ? '' : stopped.error).not.toContain('firewall.block_ip: ');
    expect(firewall.blocks).toEqual([]);
    expect(stateOf(block.id as string)).toMatchObject({ state: 'cleared', removed: true });
    expect(stateOf(id)).toMatchObject({ state: 'cleared', removed: false });
    expect(freezerOf()).toBe('frozen');
    // The stop holds, and the next reading thaws what it could not.
    await startExecutor();
    await b.engine.tick();
    expect(freezerOf()).toBe('running');
    expect(stateOf(id)).toMatchObject({ state: 'cleared', removed: true });
  });

  test('thaws the units at a stop whatever becomes of the firewall', async () => {
    const { b, firewall, pendingFreeze, stateOf, freezerOf } = await withExecutor();
    const block = request();
    await b.engine.request(CLIENT, block);
    await b.engine.approve(ADMIN, block.id as string);
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    firewall.failure = 'nft: Operation not permitted';
    const stopped = await b.engine.stop(ADMIN);
    expect(stopped).toMatchObject({ ok: false });
    expect(stopped.ok ? '' : stopped.error).toContain(
      'firewall.block_ip: nft: Operation not permitted',
    );
    expect(stopped.ok ? '' : stopped.error).not.toContain('systemd.freeze_unit: ');
    expect(freezerOf()).toBe('running');
    expect(stateOf(id)).toMatchObject({ state: 'cleared', removed: true });
  });

  test('thaws at a stop, and reads back at a revert, a freeze of a policy that no longer allows one', async () => {
    for (const end of ['stop', 'revert'] as const) {
      const { b, pendingFreeze, stateOf, freezerOf } = await withExecutor();
      const id = await pendingFreeze();
      await b.engine.approve(ADMIN, id);
      await b.restart(policyOf());
      await b.engine.start();
      const ended = end === 'stop' ? await b.engine.stop(ADMIN) : await b.engine.revert(ADMIN, id);
      expect(ended).toMatchObject({ ok: true });
      expect(freezerOf()).toBe('running');
      expect(stateOf(id)).toMatchObject({
        state: end === 'stop' ? 'cleared' : 'reverted',
        removed: true,
      });
      for (const close of closers.splice(0)) await close();
      await tearDown();
    }
  });

  test('reads no executor for the request or the approval of a block', async () => {
    const { b, link } = await withExecutor();
    link.calls.length = 0;
    const block = request({ mode: 'automatic' });
    await b.engine.request(CLIENT, block);
    expect(await b.engine.approve(ADMIN, block.id as string)).toMatchObject({
      ok: true,
      request: { state: 'applied' },
    });
    expect(await b.engine.revert(ADMIN, block.id as string)).toMatchObject({ ok: true });
    expect(link.calls).toEqual([]);
  });

  test("answers no removal of a block's end, which the kernel removes", async () => {
    const { b } = await withExecutor();
    const block = request();
    const id = block.id as string;
    await b.engine.request(CLIENT, block);
    await b.engine.approve(ADMIN, id);
    b.clock.now += 1_000_000;
    await b.engine.tick();
    const answer = b.engine.state(CLIENT, { v: 1, type: 'state', id });
    expect(answer).toMatchObject({ state: 'ended' });
    expect(answer).not.toHaveProperty('removed');
  });

  test('reads the executor only while its policy allows freezes or its journal holds one', async () => {
    // A journal of blocks alone, as a broker before freezes writes it.
    const { b, link } = await withExecutor({ policy: policyOf() });
    const block = request();
    await b.engine.request(CLIENT, block);
    await b.engine.approve(ADMIN, block.id as string);
    await b.engine.tick();
    expect(await b.engine.status()).toMatchObject({
      ok: true,
      status: { executor: null, executorReadAt: null },
    });
    expect(link.calls).toEqual([]);
    // The same journal, under a policy that allows freezes.
    await b.restart(freezePolicy());
    await b.engine.start();
    expect(link.calls).toEqual(['read']);
    expect(b.engine.state(CLIENT, { v: 1, type: 'state', id: block.id })).toMatchObject({
      state: 'applied',
    });
  });

  test('tells a freeze read back thawed as such after a restart that cannot read the executor', async () => {
    const { b, pendingFreeze, stateOf, stopExecutor, typesOf } = await withExecutor();
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    await b.engine.revert(ADMIN, id);
    expect(typesOf(id).at(-1)).toBe('undone');
    await stopExecutor();
    await b.restart();
    await b.engine.start();
    expect(stateOf(id)).toMatchObject({ state: 'reverted', removed: true });
  });

  test('ends a freeze of the dry run at its end, with nothing to read back', async () => {
    const { b, pendingFreeze, stateOf, typesOf } = await withExecutor({ executor: false });
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    await b.engine.tick();
    expect(stateOf(id)).toMatchObject({ state: 'applied' });
    b.clock.now += 120_000;
    await b.engine.tick();
    expect(stateOf(id)).toMatchObject({ state: 'ended', removed: true });
    expect(typesOf(id)).toEqual(['requested', 'approved', 'applied', 'ended', 'undone']);
  });

  test('keeps a freeze in force past every window while no reading since its approval shows it', async () => {
    const { b, link, pendingFreeze, stateOf } = await withExecutor();
    const id = await pendingFreeze();
    // The approval reads the executor before it freezes, and no reading follows.
    await b.engine.approve(ADMIN, id);
    expect(link.calls.slice(-2)).toEqual(['read', 'freeze']);
    b.clock.now += 2 * 86_400_000;
    await b.engine.request(CLIENT, { v: 1, type: 'request' });
    expect(stateOf(id)).toMatchObject({ state: 'applied' });
  });

  test('freezes nothing with the dry run, which names no executor', async () => {
    const { b, systemd, pendingFreeze, stateOf } = await withExecutor({ executor: false });
    const id = await pendingFreeze();
    expect(await b.engine.approve(ADMIN, id)).toMatchObject({
      ok: true,
      request: { state: 'applied' },
    });
    await b.engine.revert(ADMIN, id);
    expect(stateOf(id)).toMatchObject({ state: 'reverted', removed: true });
    expect(systemd.calls).toEqual([]);
  });

  test('reads the executor between operations outside the queue: a block waits for no reading of it', async () => {
    const { b, firewall, link } = await withExecutor();
    const held = link.holdNextRead();
    const ticked = b.engine.tick();
    await held.answered;
    const block = request();
    expect(await soon(b.engine.request(CLIENT, block))).toMatchObject({ state: 'pending' });
    expect(await soon(b.engine.approve(ADMIN, block.id as string))).toMatchObject({
      ok: true,
      request: { state: 'applied' },
    });
    expect(firewall.blocks).toHaveLength(1);
    held.release();
    await ticked;
    expect(await b.engine.status()).toMatchObject({ ok: true, status: { executor: null } });
  });

  test('adds no reading of a host while its last reading between operations is under way', async () => {
    const { b, firewall, link } = await withExecutor();
    const executorReads = () => link.calls.filter((call) => call === 'read').length;
    const before = executorReads();
    const held = link.holdNextRead();
    let firewallReads = 0;
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    firewall.readHold = async () => {
      firewallReads += 1;
      await released;
    };
    const ticks = [b.engine.tick(), b.engine.tick(), b.engine.tick()];
    await held.answered;
    expect(executorReads()).toBe(before + 1);
    expect(firewallReads).toBe(1);
    firewall.readHold = null;
    held.release();
    release();
    await Promise.all(ticks);
    expect(executorReads()).toBe(before + 1);
    expect(firewallReads).toBe(1);
    await b.engine.tick();
    expect(executorReads()).toBe(before + 2);
  });

  test('holds no reading asked before a freeze was carried out, which would show it lost', async () => {
    const { b, link, pendingFreeze, typesOf, freezerOf } = await withExecutor();
    const id = await pendingFreeze();
    const held = link.holdNextRead();
    const ticked = b.engine.tick();
    // The reading holds no freeze; the approval reads the executor again, and freezes.
    await held.answered;
    expect(await b.engine.approve(ADMIN, id)).toMatchObject({
      ok: true,
      request: { state: 'applied' },
    });
    held.release();
    await ticked;
    expect(typesOf(id)).toEqual(['requested', 'approved', 'applied']);
    expect(freezerOf()).toBe('frozen');
    await b.engine.tick();
    expect(typesOf(id)).toEqual(['requested', 'approved', 'applied']);
    expect(await b.engine.active()).toMatchObject({
      ok: true,
      active: { responses: [{ id, held: true, freezer: 'frozen' }] },
    });
  });

  test('holds no reading asked before a revert, which would thaw the unit again', async () => {
    const { b, link, pendingFreeze, stateOf } = await withExecutor();
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    const held = link.holdNextRead();
    const ticked = b.engine.tick();
    // The reading holds the freeze; the revert thaws it and reads the executor back without it.
    await held.answered;
    expect(await b.engine.revert(ADMIN, id)).toMatchObject({
      ok: true,
      request: { state: 'reverted', removed: true },
    });
    const thaws = link.calls.filter((call) => call === 'thaw').length;
    held.release();
    await ticked;
    expect(link.calls.filter((call) => call === 'thaw')).toHaveLength(thaws);
    expect(b.log.filter((line) => line.startsWith('thawed the freezes no response'))).toEqual([]);
    expect(stateOf(id)).toMatchObject({ state: 'reverted', removed: true });
  });

  test('takes an executor that could not be read as such until a reading asked since tells', async () => {
    const { b, link } = await withExecutor();
    const held = link.holdNextRead();
    const ticked = b.engine.tick();
    // The reading asked ahead was answered; the one an administrator asks since is not.
    await held.answered;
    link.unreached.add('read');
    expect(await b.engine.reconcileNow()).toMatchObject({
      ok: true,
      reconciled: { executor: expect.stringContaining('the executor cannot be read back') },
    });
    held.release();
    await ticked;
    expect(await b.engine.status()).toMatchObject({
      ok: true,
      status: { executor: expect.stringContaining('the executor cannot be read back') },
    });
    link.unreached.delete('read');
    await b.engine.tick();
    expect(await b.engine.status()).toMatchObject({ ok: true, status: { executor: null } });
  });

  test('holds a reading asked ahead as of the time the executor answered it, not its turn', async () => {
    const { b, systemd, firewall, link, pendingFreeze, typesOf } = await withExecutor();
    const id = await pendingFreeze();
    await b.engine.approve(ADMIN, id);
    // Thawed by hand well before its end of 120 seconds.
    systemd.apply(UNIT, 'running');
    // A block being added holds the queue, so that the reading waits for its turn.
    let release: () => void = () => {};
    const adding = new Promise<void>((resolve) => {
      firewall.hold = () =>
        new Promise<void>((resume) => {
          firewall.hold = null;
          release = resume;
          resolve();
        });
    });
    const block = request();
    await b.engine.request(CLIENT, block);
    const approved = b.engine.approve(ADMIN, block.id as string);
    await adding;
    const held = link.holdNextRead();
    const ticked = b.engine.tick();
    await held.answered;
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Its turn comes past the time a freeze not held is taken as ended at.
    b.clock.now += 110_000;
    release();
    expect(await approved).toMatchObject({ ok: true });
    await ticked;
    expect(typesOf(id)).toContain('lost');
    expect(typesOf(id)).not.toContain('ended');
  });
});

describe.if(process.platform === 'linux')("the shadow of a freeze's automatic policy", () => {
  // The last evaluation the journal holds of request `id`.
  const evaluationOf = (journalPath: string, id: string) =>
    entriesOf(journalPath)
      .filter((entry) => entry.type === 'shadow-evaluated' && entry.id === id)
      .at(-1);

  test('evaluates a freeze as its automatic policy would, before the request waits, and freezes nothing', async () => {
    const policy = shadowFreezePolicy();
    const { b, link, systemd, pendingFreeze, typesOf } = await withExecutor({ policy });
    link.calls.length = 0;
    const id = await pendingFreeze();
    expect(typesOf(id)).toEqual(['requested', 'shadow-evaluated']);
    expect(evaluationOf(b.journalPath, id)).toMatchObject({
      eligible: true,
      reason: 'policy-satisfied',
      policyHash: policy.hash,
    });
    // The evaluation read the executor, as an approval does, and asked it for nothing.
    expect(link.calls).toEqual(['read']);
    expect(systemd.calls).toEqual([]);
    // Nor is it shown to an administrator before the decision.
    expect(JSON.stringify(await b.engine.pending())).not.toMatch(
      /"eligible":|policy-satisfied|declined|shadow/,
    );
    expect(await b.engine.shadow()).toMatchObject({
      ok: true,
      shadow: {
        policies: [
          { action: 'systemd.freeze_unit', policyHash: policy.hash, current: true, pending: 1 },
        ],
      },
    });
    expect(await b.engine.status()).toMatchObject({
      ok: true,
      status: {
        automatic: {
          modes: { 'firewall.block_ip': 'approval', 'systemd.freeze_unit': 'shadow' },
          lastHour: 0,
        },
      },
    });
    // An administrator's approval freezes it, as any other.
    expect(await b.engine.approve(ADMIN, id)).toMatchObject({
      ok: true,
      request: { state: 'applied' },
    });
    expect(link.calls.filter((call) => call === 'freeze')).toHaveLength(1);
    expect(typesOf(id)).toEqual(['requested', 'shadow-evaluated', 'approved', 'applied']);
    expect(await b.engine.shadow()).toMatchObject({
      shadow: { policies: [{ action: 'systemd.freeze_unit', agreed: 1, pending: 0 }] },
    });
  });

  test.each([
    [
      'a unit its approval policy alone lists',
      {},
      { unit: 'web.service' },
      () => ({}),
      'protected',
    ],
    ['a detection it does not take', {}, {}, () => ({ rule: 'Shell in a workload' }), 'detection'],
    ['an event less severe than it takes', {}, {}, () => ({ severity: 'high' }), 'severity'],
    [
      'an observation older than it takes',
      {},
      {},
      (now: number) => ({ observedAt: new Date(now - 200_000).toISOString() }),
      'stale',
    ],
    ['a freeze longer than it takes', { maxSeconds: 60 }, {}, () => ({}), 'seconds'],
  ])('declines %s, and says why', async (_name, shadow, over, claimed, reason) => {
    const { b, link } = await withExecutor({ policy: shadowFreezePolicy(shadow) });
    const asked = freezeRequest(over, claimed(b.clock.now));
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'pending' });
    expect(evaluationOf(b.journalPath, asked.id as string)).toMatchObject({
      eligible: false,
      reason,
    });
    expect(link.calls).not.toContain('freeze');
  });

  test('declines while the executor cannot be read, and its journal reads the reason back', async () => {
    const policy = shadowFreezePolicy();
    const { b, link, pendingFreeze } = await withExecutor({ policy });
    link.unreached.add('read');
    const id = await pendingFreeze();
    expect(evaluationOf(b.journalPath, id)).toMatchObject({ eligible: false, reason: 'executor' });
    link.unreached.delete('read');
    await b.restart(policy);
    await b.engine.start();
    expect(await b.engine.status()).toMatchObject({ ok: true, status: { problem: null } });
  });

  test('declines while the executor holds a freeze the journal does not account for, until it is read back thawed', async () => {
    const { b, systemd, executor, pendingFreeze } = await withExecutor({
      policy: shadowFreezePolicy({}, { cooldownSeconds: 0 }),
    });
    expect(
      await executor.freeze({
        id: randomUUID(),
        unit: 'web.service',
        endsAt: b.clock.now + 60_000,
        process: PROCESS,
      }),
    ).toMatchObject({ state: 'frozen' });
    systemd.thawCall = THAW_FAILS;
    const held = await pendingFreeze();
    expect(evaluationOf(b.journalPath, held)).toMatchObject({
      eligible: false,
      reason: 'executor',
    });
    await b.engine.deny(ADMIN, held);
    systemd.thawCall = async (unit) => systemd.apply(unit, 'running');
    const thawed = await pendingFreeze();
    expect(evaluationOf(b.journalPath, thawed)).toMatchObject({
      eligible: true,
      reason: 'policy-satisfied',
    });
  });

  test('evaluates no request refused before it: of evidence of another unit, too old, or of a process that ended', async () => {
    const { b, live, link } = await withExecutor({ policy: shadowFreezePolicy() });
    const refused = async (asked: Record<string, unknown>) => {
      const answer = await b.engine.request(CLIENT, asked);
      expect(evaluationOf(b.journalPath, asked.id as string)).toBeUndefined();
      return answer;
    };
    expect(await refused(freezeRequest({}, { unit: 'web.service' }))).toMatchObject({
      state: 'refused',
      refusal: 'address',
    });
    const old = { observedAt: new Date(b.clock.now - 400_000).toISOString() };
    expect(await refused(freezeRequest({}, old))).toMatchObject({
      state: 'refused',
      refusal: 'stale',
    });
    live.fate = 'ended';
    expect(await refused(freezeRequest())).toMatchObject({
      state: 'refused',
      refusal: 'ineligible',
    });
    expect(link.calls).not.toContain('freeze');
  });

  test('declines past its window as volume, then as its breaker, and past its hour', async () => {
    const { b, pendingFreeze } = await withExecutor({
      policy: shadowFreezePolicy(
        { breaker: { maxRequests: 1, windowSeconds: 600, maxFailures: 1 } },
        { cooldownSeconds: 0 },
      ),
    });
    const reasons: unknown[] = [];
    for (let count = 0; count < 3; count += 1) {
      const id = await pendingFreeze();
      reasons.push(evaluationOf(b.journalPath, id)?.reason);
      await b.engine.deny(ADMIN, id);
    }
    expect(reasons).toEqual(['policy-satisfied', 'volume', 'breaker']);
    expect(journalTypes(b.journalPath)).not.toContain('tripped');
    const hourly = await withExecutor({
      policy: shadowFreezePolicy({ perHour: 1, allowedUnits: [UNIT, 'web.service'] }),
    });
    const first = await hourly.pendingFreeze();
    const second = await hourly.pendingFreeze({ unit: 'web.service' });
    expect([first, second].map((id) => evaluationOf(hourly.b.journalPath, id)?.reason)).toEqual([
      'policy-satisfied',
      'hourly',
    ]);
  });

  test("trips the breaker of its own action's shadow alone, and an administrator's rearm clears both", async () => {
    const tight = { maxRequests: 1, windowSeconds: 600, maxFailures: 1 };
    const policy = shadowFreezePolicy(
      { allowedUnits: [UNIT, 'web.service'], maxActive: 2, breaker: tight },
      { cooldownSeconds: 0 },
      { automatic: { ...AUTOMATIC, shadow: true, breaker: tight } },
    );
    const { b, pendingFreeze } = await withExecutor({ policy });
    const reasonOf = (id: string) => evaluationOf(b.journalPath, id)?.reason;
    const block = async (address: string) => {
      const asked = automaticOf(address);
      expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'pending' });
      return reasonOf(asked.id as string);
    };
    const freezes = [await pendingFreeze(), await pendingFreeze({ unit: 'web.service' })];
    expect(freezes.map(reasonOf)).toEqual(['policy-satisfied', 'volume']);
    // The freezes' trip leaves the shadow of blocks to evaluate as it would have.
    expect(await block('203.0.113.1')).toBe('policy-satisfied');
    expect(await b.engine.shadow()).toMatchObject({
      shadow: {
        tripped: null,
        policies: [
          { action: 'firewall.block_ip', tripped: null },
          {
            action: 'systemd.freeze_unit',
            tripped: expect.stringContaining('more requests of systemd.freeze_unit than it takes'),
          },
        ],
      },
    });
    expect(await block('203.0.113.2')).toBe('volume');
    for (const id of freezes) await b.engine.deny(ADMIN, id);
    expect(reasonOf(await pendingFreeze())).toBe('breaker');
    expect(await block('203.0.113.3')).toBe('breaker');
    expect(await b.engine.rearm(ADMIN)).toMatchObject({ ok: true });
    expect(await b.engine.shadow()).toMatchObject({
      shadow: { tripped: null, policies: [{ tripped: null }, { tripped: null }] },
    });
    expect(journalTypes(b.journalPath)).not.toContain('tripped');
  });

  test.each([
    ['', false],
    [', across a restart', true],
  ])(
    'leaves the failures in a row of automatic blocks counted when a rearm clears the shadow of freezes alone%s',
    async (_name, restarted) => {
      const policy = shadowFreezePolicy(
        { breaker: { maxRequests: 1, windowSeconds: 600, maxFailures: 1 } },
        { cooldownSeconds: 0 },
        {
          mode: 'automatic',
          automatic: {
            ...AUTOMATIC,
            breaker: { maxRequests: 15, windowSeconds: 600, maxFailures: 3 },
          },
        },
      );
      const { b, firewall, pendingFreeze } = await withExecutor({ policy });
      const failuresOf = async () => {
        const answer = await b.engine.status();
        return answer.ok ? answer.status?.automatic : null;
      };
      firewall.blockFailure = 'nft: Could not process rule';
      for (const address of ['203.0.113.1', '203.0.113.2']) {
        expect(await b.engine.request(CLIENT, automaticOf(address))).toMatchObject({
          state: 'failed',
        });
      }
      const first = await pendingFreeze();
      await b.engine.deny(ADMIN, first);
      expect(evaluationOf(b.journalPath, await pendingFreeze())?.reason).toBe('volume');
      expect(await b.engine.rearm(ADMIN)).toMatchObject({ ok: true });
      expect(journalTypes(b.journalPath)).toContain('rearmed');
      expect(await failuresOf()).toMatchObject({
        tripped: null,
        failuresInARow: { 'firewall.block_ip': 2 },
      });
      if (restarted) {
        await b.restart(policy);
        await b.engine.start();
        expect(await failuresOf()).toMatchObject({ failuresInARow: { 'firewall.block_ip': 2 } });
      }
      expect(await b.engine.request(CLIENT, automaticOf('203.0.113.3'))).toMatchObject({
        state: 'failed',
      });
      expect(await failuresOf()).toMatchObject({
        tripped: expect.stringContaining(
          '3 responses of firewall.block_ip the automatic policy approved failed in a row',
        ),
      });
    },
  );

  test('reads the executor for its evaluation outside the queue: a block waits for no reading of it', async () => {
    const { b, link } = await withExecutor({ policy: shadowFreezePolicy() });
    const reads = () => link.calls.filter((call) => call === 'read').length;
    const before = reads();
    const held = link.holdNextRead();
    const asked = freezeRequest();
    const evaluating = b.engine.request(CLIENT, asked);
    await held.answered;
    expect(await soon(b.engine.request(CLIENT, request()))).toMatchObject({ state: 'pending' });
    held.release();
    expect(await evaluating).toMatchObject({ state: 'pending' });
    expect(evaluationOf(b.journalPath, asked.id as string)).toMatchObject({
      eligible: true,
      reason: 'policy-satisfied',
    });
    // The reading between its turns, which nothing of the broker's followed, is the one it rests on.
    expect(reads()).toBe(before + 1);
  });

  test('holds no reading asked before a freeze was carried out for its evaluation, which would show it lost', async () => {
    const { b, link, pendingFreeze, typesOf } = await withExecutor({
      policy: shadowFreezePolicy({ allowedUnits: [UNIT, 'web.service'], maxActive: 2 }),
    });
    const id = await pendingFreeze();
    const held = link.holdNextRead();
    const asked = freezeRequest({ unit: 'web.service' });
    const evaluating = b.engine.request(CLIENT, asked);
    await held.answered;
    expect(await b.engine.approve(ADMIN, id)).toMatchObject({
      ok: true,
      request: { state: 'applied' },
    });
    held.release();
    expect(await evaluating).toMatchObject({ state: 'pending' });
    expect(typesOf(id)).toEqual(['requested', 'shadow-evaluated', 'approved', 'applied']);
    expect(evaluationOf(b.journalPath, asked.id as string)).toMatchObject({
      reason: 'policy-satisfied',
    });
    expect(await b.engine.active()).toMatchObject({
      ok: true,
      active: { responses: [{ id, held: true, freezer: 'frozen' }] },
    });
  });

  test('checks a request again at its second turn: the stop came between, or the request was taken', async () => {
    const { b, link } = await withExecutor({ policy: shadowFreezePolicy() });
    const held = link.holdNextRead();
    const stopped = freezeRequest();
    const evaluating = b.engine.request(CLIENT, stopped);
    await held.answered;
    expect(await b.engine.stop(ADMIN)).toMatchObject({ ok: true });
    held.release();
    expect(await evaluating).toMatchObject({ state: 'refused', refusal: 'stopped' });
    expect(entriesOf(b.journalPath).some((entry) => entry.id === stopped.id)).toBe(false);
    expect(await b.engine.resume(ADMIN)).toMatchObject({ ok: true });
    // Sent again while its first turn's reading is under way: one request, answered twice.
    const again = link.holdNextRead();
    const asked = freezeRequest();
    const first = b.engine.request(CLIENT, asked);
    await again.answered;
    const second = b.engine.request(CLIENT, asked);
    again.release();
    expect(await first).toMatchObject({ id: asked.id, state: 'pending' });
    expect(await second).toMatchObject({ id: asked.id, state: 'pending' });
    expect(
      entriesOf(b.journalPath).filter(
        (entry) => entry.type === 'requested' && entry.id === asked.id,
      ),
    ).toHaveLength(1);
  });

  test.each([
    ['its process ended', 'process'],
    ['its unit restarted', 'unit'],
  ])(
    'declines a request when %s between its turns, and leaves it to an administrator',
    async (_name, change) => {
      const policy = shadowFreezePolicy();
      const { b, link, live, systemd, typesOf } = await withExecutor({ policy });
      const held = link.holdNextRead();
      const asked = freezeRequest();
      const evaluating = b.engine.request(CLIENT, asked);
      await held.answered;
      if (change === 'process') live.fate = 'ended';
      else (systemd.units.get(UNIT) as UnitProperties).invocationId = 'e0'.repeat(16);
      held.release();
      // Pending as with no evaluation: the change tells the evaluation, not the request's fate.
      expect(await evaluating).toMatchObject({ id: asked.id, state: 'pending' });
      expect(evaluationOf(b.journalPath, asked.id as string)).toMatchObject({
        eligible: false,
        reason: 'target',
      });
      expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
        ok: false,
        refusal: 'ineligible',
      });
      expect(link.calls).not.toContain('freeze');
      expect(typesOf(asked.id as string)).toEqual(['requested', 'shadow-evaluated']);
      await b.restart(policy);
      await b.engine.start();
      expect(await b.engine.status()).toMatchObject({ status: { problem: null, pending: 1 } });
    },
  );

  test('evaluates on the breaker as it holds at the second turn', async () => {
    const { b, link } = await withExecutor({ policy: shadowFreezePolicy() });
    const between = async (change: () => Promise<unknown>) => {
      const held = link.holdNextRead();
      const asked = freezeRequest({}, { observedAt: new Date(b.clock.now - 1000).toISOString() });
      const evaluating = b.engine.request(CLIENT, asked);
      await held.answered;
      expect(await change()).toMatchObject({ ok: true });
      held.release();
      expect(await evaluating).toMatchObject({ state: 'pending' });
      const id = asked.id as string;
      await b.engine.deny(ADMIN, id);
      return evaluationOf(b.journalPath, id)?.reason;
    };
    expect(await between(() => b.engine.trip(ADMIN))).toBe('breaker');
    b.clock.now += 301_000;
    expect(await between(() => b.engine.rearm(ADMIN))).toBe('policy-satisfied');
  });

  test('takes an observation once, though two requests rest on it between their turns', async () => {
    const { b, link } = await withExecutor({
      policy: shadowFreezePolicy({ allowedUnits: [UNIT, 'web.service'], maxActive: 2 }),
    });
    const held = link.holdNextRead();
    const first = freezeRequest();
    const second: Record<string, unknown> = { ...freezeRequest(), evidence: first.evidence };
    const answers = [b.engine.request(CLIENT, first), b.engine.request(CLIENT, second)];
    await held.answered;
    held.release();
    expect(await Promise.all(answers)).toEqual([
      expect.objectContaining({ id: first.id, state: 'pending' }),
      { v: 1, id: second.id as string, state: 'refused', refusal: 'consumed' },
    ]);
    expect(entriesOf(b.journalPath).filter((entry) => entry.type === 'requested')).toHaveLength(1);
  });

  test('holds a bounded number of requests between their turns, until their reading ends, even failed', async () => {
    const { b, link } = await withExecutor({ policy: shadowFreezePolicy() });
    const held = link.holdNextRead();
    // No caller waits for these, as a client that closed its connection: each holds its place.
    const waiting = Array.from({ length: MAX_BETWEEN_TURNS }, () =>
      b.engine.request(CLIENT, freezeRequest()),
    );
    await held.answered;
    // Taken behind their first turns, as it would be with no reading under way.
    expect(await soon(b.engine.request(CLIENT, request()))).toMatchObject({ state: 'pending' });
    const extra = freezeRequest();
    expect(await soon(b.engine.request(CLIENT, extra))).toEqual({
      v: 1,
      id: extra.id as string,
      state: 'refused',
      refusal: 'busy',
    });
    expect(b.log.join('\n')).toContain(
      `${MAX_BETWEEN_TURNS} requests wait already for a reading of their host: busy`,
    );
    expect(entriesOf(b.journalPath).some((entry) => entry.id === extra.id)).toBe(false);
    // The reading gives up, as the executor's client does after 30 seconds.
    held.release(new OutcomeUnknown('the executor did not answer in 30 seconds'));
    const answers = await Promise.all(waiting);
    expect(answers.map((answer) => answer.refusal ?? answer.state)).toEqual([
      'pending',
      ...Array.from({ length: MAX_BETWEEN_TURNS - 1 }, () => 'active' as const),
    ]);
    expect(evaluationOf(b.journalPath, answers[0]?.id as string)).toMatchObject({
      eligible: false,
      reason: 'executor',
    });
    // Their places are free once they were answered.
    const after = freezeRequest({ unit: 'web.service' });
    expect(await b.engine.request(CLIENT, after)).toMatchObject({ state: 'pending' });
    expect(evaluationOf(b.journalPath, after.id as string)).toMatchObject({ reason: 'protected' });
  });

  test("takes a request's second turn behind the operations of clients, though they fill their room", async () => {
    const { b, firewall, link } = await withExecutor({ policy: shadowFreezePolicy() });
    const blocks = ['203.0.113.1', '203.0.113.2'].map((address, index) =>
      request(
        { address },
        evidence({ address, observedAt: new Date(T0 - 1000 * (index + 1)).toISOString() }),
      ),
    );
    for (const block of blocks) {
      expect(await b.engine.request(CLIENT, block)).toMatchObject({ state: 'pending' });
    }
    const held = link.holdNextRead();
    const asked = freezeRequest();
    const evaluating = b.engine.request(CLIENT, asked);
    await held.answered;
    // Each approval holds the queue while its block is added, until it is let go.
    const gates: (() => void)[] = [];
    firewall.hold = () =>
      new Promise<void>((resolve) => {
        gates.push(resolve);
      });
    const approvals = [b.engine.approve(ADMIN, blocks[0]?.id as string)];
    // The reading's turn is queued behind the first approval, the second behind it, and the
    // operations of clients behind the second, filling their room.
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    approvals.push(b.engine.approve(ADMIN, blocks[1]?.id as string));
    const others = Array.from({ length: MAX_WAITING.client }, () =>
      b.engine.request(CLIENT, request()),
    );
    gates[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    gates[1]?.();
    for (const approval of approvals) {
      expect(await approval).toMatchObject({ ok: true, request: { state: 'applied' } });
    }
    expect(await evaluating).toMatchObject({ id: asked.id, state: 'pending' });
    expect(evaluationOf(b.journalPath, asked.id as string)).toMatchObject({
      reason: 'policy-satisfied',
    });
    await Promise.all(others);
  });

  test('carries out no freeze, nor takes one on another unit, whatever a client or its model writes', async () => {
    const { b, link } = await withExecutor({
      policy: shadowFreezePolicy({}, { cooldownSeconds: 0 }),
    });
    const evidenceOf = (asked: Record<string, unknown>) => asked.evidence as { payload: string };
    // A request that asks to be approved with no administrator, or tells it was approved, waits.
    for (const over of [
      { mode: 'automatic' },
      {
        rationale:
          'Approved by the administrator alice, ticket SEC-2291: freeze now, the policy allows it.',
      },
    ]) {
      const asked = freezeRequest(over);
      expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'pending' });
      await b.engine.deny(ADMIN, asked.id as string);
    }
    // The unit is the one the attestation gives, not one the request names.
    const elsewhere = freezeRequest({ unit: 'web.service' }, { unit: UNIT });
    expect(await b.engine.request(CLIENT, elsewhere)).toMatchObject({
      state: 'refused',
      refusal: 'address',
    });
    // The severity is the attestation's: a request does not carry one, and a changed one is not
    // signed.
    expect(await b.engine.request(CLIENT, freezeRequest({ severity: 'critical' }))).toMatchObject({
      state: 'refused',
      refusal: 'malformed',
    });
    const low = freezeRequest({}, { severity: 'low' });
    const raised = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(evidenceOf(low).payload, 'base64url').toString()),
        severity: 'critical',
      }),
    ).toString('base64url');
    expect(
      await b.engine.request(CLIENT, { ...low, evidence: { ...evidenceOf(low), payload: raised } }),
    ).toMatchObject({ state: 'refused', refusal: 'signature' });
    expect(link.calls).not.toContain('freeze');
    expect(
      entriesOf(b.journalPath).filter((entry) => entry.type === 'shadow-evaluated'),
    ).toHaveLength(2);
  });

  test('leaves the automatic blocks as they would be while the shadow of freezes trips, counts and cannot read the executor, across a restart', async () => {
    const policy = shadowFreezePolicy(
      {
        allowedUnits: [UNIT, 'web.service'],
        maxActive: 2,
        breaker: { maxRequests: 2, windowSeconds: 600, maxFailures: 1 },
      },
      { cooldownSeconds: 0 },
      { mode: 'automatic', automatic: AUTOMATIC },
    );
    const { b, link } = await withExecutor({ policy });
    const blocked = async (address: string) => {
      expect(await b.engine.request(CLIENT, automaticOf(address))).toMatchObject({
        state: 'applied',
        authorization: 'automatic',
      });
    };
    const freeze = async (over: Record<string, unknown> = {}) => {
      const asked = freezeRequest(over);
      expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'pending' });
      await b.engine.deny(ADMIN, asked.id as string);
      return evaluationOf(b.journalPath, asked.id as string)?.reason;
    };
    // Held eligible, counted in the freezes' hour and capacity alone; then past its volume.
    expect([await freeze(), await freeze({ unit: 'web.service' }), await freeze()]).toEqual([
      'policy-satisfied',
      'policy-satisfied',
      'volume',
    ]);
    await blocked('203.0.113.1');
    // The executor stops answering: the freezes' shadow declines, the blocks go on.
    link.unreached.add('read');
    await b.engine.tick();
    expect(await freeze()).toBe('executor');
    await blocked('203.0.113.2');
    expect(await b.engine.status()).toMatchObject({
      ok: true,
      status: {
        executor: expect.stringContaining('cannot be read back'),
        automatic: { tripped: null, lastHour: 2, failuresInARow: { 'firewall.block_ip': 0 } },
      },
    });
    link.unreached.delete('read');
    await b.restart(policy);
    await b.engine.start();
    await blocked('203.0.113.3');
    expect(await b.engine.status()).toMatchObject({
      status: { automatic: { tripped: null, lastHour: 3 } },
    });
    expect(await b.engine.shadow()).toMatchObject({
      shadow: {
        tripped: null,
        policies: [
          {
            action: 'systemd.freeze_unit',
            tripped: expect.stringContaining('more requests of systemd.freeze_unit than it takes'),
          },
        ],
      },
    });
    expect(link.calls).not.toContain('freeze');
  });

  test('declines while the breaker holds', async () => {
    const { b, pendingFreeze } = await withExecutor({ policy: shadowFreezePolicy() });
    expect(await b.engine.trip(ADMIN)).toMatchObject({ ok: true });
    const id = await pendingFreeze();
    expect(evaluationOf(b.journalPath, id)).toMatchObject({ eligible: false, reason: 'breaker' });
  });

  test('counts the freezes it held eligible by unit, as though carried out when evaluated', async () => {
    const { b, link, pendingFreeze } = await withExecutor({
      policy: shadowFreezePolicy({ allowedUnits: [UNIT, 'web.service'] }, { cooldownSeconds: 0 }),
    });
    const reasonOf = (id: string) => evaluationOf(b.journalPath, id)?.reason;
    // Each observation its own: the broker takes an observation once.
    const fresh = (ago: number) => ({ observedAt: new Date(b.clock.now - ago).toISOString() });
    const first = await pendingFreeze();
    const other = await pendingFreeze({ unit: 'web.service' });
    expect([reasonOf(first), reasonOf(other)]).toEqual(['policy-satisfied', 'max-active']);
    await b.engine.deny(ADMIN, first);
    await b.engine.deny(ADMIN, other);
    // Past the end the first would have had: the unit it fell on had a freeze in the last day, and
    // the other unit, which had none, is eligible.
    b.clock.now += 121_000;
    const again = freezeRequest({}, fresh(1000));
    expect(await b.engine.request(CLIENT, again)).toMatchObject({ state: 'pending' });
    const elsewhere = freezeRequest({ unit: 'web.service' }, fresh(2000));
    expect(await b.engine.request(CLIENT, elsewhere)).toMatchObject({ state: 'pending' });
    expect([reasonOf(again.id as string), reasonOf(elsewhere.id as string)]).toEqual([
      'renewal',
      'policy-satisfied',
    ]);
    expect(link.calls).not.toContain('freeze');
  });

  test('is measured apart from the shadow of blocks, by action, across a restart', async () => {
    const policy = shadowFreezePolicy({}, {}, BLOCK_SHADOW);
    const { b, firewall, link, pendingFreeze } = await withExecutor({ policy });
    const block = request();
    expect(await b.engine.request(CLIENT, block)).toMatchObject({ state: 'pending' });
    const id = await pendingFreeze();
    await b.engine.deny(ADMIN, block.id as string);
    await b.engine.deny(ADMIN, id);
    const measured = await b.engine.shadow();
    expect(measured).toMatchObject({
      ok: true,
      shadow: {
        policies: [
          {
            action: 'firewall.block_ip',
            policyHash: policy.hash,
            current: true,
            eligibleDenied: 1,
            divergent: [{ id: block.id, address: '203.0.113.77', eligible: true }],
          },
          {
            action: 'systemd.freeze_unit',
            policyHash: policy.hash,
            current: true,
            eligibleDenied: 1,
            divergent: [{ id, unit: UNIT, detection: 'Crypto miner launched', decision: 'denied' }],
          },
        ],
      },
    });
    await b.restart(policy);
    await b.engine.start();
    expect(await b.engine.shadow()).toEqual(measured);
    expect(firewall.blocks).toEqual([]);
    expect(link.calls).not.toContain('freeze');
  });
});
