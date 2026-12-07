import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DryRunAdapter } from '../../src/response/adapters/dry-run.ts';
import { MAX_WAITING, type ResponseAdapter, ResponseEngine } from '../../src/response/engine.ts';
import type { HostView } from '../../src/response/host.ts';
import { Journal } from '../../src/response/journal.ts';
import type { BrokerPolicy } from '../../src/response/policy.ts';
import {
  ADMIN,
  CLIENT,
  claims,
  evidence,
  failWrites,
  policyOf,
  producer,
  request,
  stranger,
  T0,
} from './fixtures.ts';

let directory = '';
let opened: ResponseEngine | null = null;
afterEach(async () => {
  await opened?.close();
  opened = null;
  if (directory !== '') rmSync(directory, { recursive: true, force: true });
  directory = '';
});

// An adapter that holds the queue until `release`: `called` resolves once the broker calls it.
const heldAdapter = () => {
  const held = { release: () => {} };
  let called: () => void = () => {};
  const blocking = new Promise<void>((resolve) => {
    called = resolve;
  });
  const adapter: ResponseAdapter = {
    name: 'held',
    block: () =>
      new Promise<void>((resolve) => {
        held.release = resolve;
        called();
      }),
  };
  return { adapter, called: blocking, release: () => held.release() };
};

const entriesOf = (path: string): Record<string, unknown>[] =>
  readFileSync(path, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));

// A broker on a journal of its own, which `restart` closes and opens again as a new start does.
// `clock.now` runs both clocks; `clock.step` moves the system's alone, as a clock set by hand does.
const setUp = (
  options: {
    policy?: BrokerPolicy;
    adapter?: ResponseAdapter;
    host?: HostView;
    stop?: string;
  } = {},
) => {
  directory = mkdtempSync(join(tmpdir(), 'broker-'));
  const journalPath = join(directory, 'journal.jsonl');
  const stopPath = join(directory, options.stop ?? 'stopped');
  const log: string[] = [];
  const clock = { now: T0 + 60_000, step: 0 };
  const adapter = options.adapter ?? new DryRunAdapter((line) => log.push(line));
  const host: { view: HostView } = {
    view: options.host ?? { addresses: ['10.0.0.5'], gateways: ['10.0.0.1'] },
  };
  const open = (policy = options.policy ?? policyOf()) => {
    opened = new ResponseEngine({
      policy,
      opened: Journal.open(journalPath),
      stopPath,
      adapter,
      host: () => host.view,
      now: () => clock.now + clock.step,
      monotonic: () => clock.now,
      log: (line) => log.push(line),
      adapterTimeoutMs: 200,
    });
    return opened;
  };
  const state = { engine: open() };
  return {
    get engine() {
      return state.engine;
    },
    async restart(policy?: BrokerPolicy) {
      await state.engine.close();
      state.engine = open(policy);
    },
    clock,
    log,
    host,
    adapter,
    journalPath,
  };
};

describe.if(process.platform === 'linux')('a request', () => {
  test('is taken pending on evidence a trusted producer signed, with the evidence kept as signed', async () => {
    const b = setUp();
    const asked = request();
    expect(await b.engine.request(CLIENT, asked)).toEqual({
      v: 1,
      id: asked.id as string,
      state: 'pending',
      // Until its evidence is older than the policy takes.
      expiresAt: new Date(T0 + 900_000).toISOString(),
    });
    const [line] = readFileSync(b.journalPath, 'utf8').trimEnd().split('\n');
    const entry = JSON.parse(line as string);
    expect(entry).toMatchObject({ type: 'requested', id: asked.id, client: CLIENT });
    expect(entry.request.evidence).toEqual(asked.evidence);
  });

  test("is refused when a client forges or changes the evidence, holding no producer's key", async () => {
    const b = setUp();
    const valid = evidence();
    const changed = {
      ...valid,
      payload: Buffer.from(JSON.stringify(claims({ address: '203.0.113.78' }))).toString(
        'base64url',
      ),
    };
    const cases: [Record<string, unknown>, string][] = [
      [{ v: 1, payload: valid.payload }, 'unsigned'],
      [evidence({}, producer.privateKey, 'another-key'), 'key'],
      // A key of the client's own, under the trusted key's id.
      [evidence({}, stranger.privateKey), 'signature'],
      // The producer's signature, over other claims than these.
      [changed, 'signature'],
    ];
    for (const [given, refusal] of cases) {
      const address = given === changed ? '203.0.113.78' : '203.0.113.77';
      expect(await b.engine.request(CLIENT, request({ address }, given))).toMatchObject({
        state: 'refused',
        refusal,
      });
    }
    expect(readFileSync(b.journalPath, 'utf8')).toBe('');
  });

  test('is refused when the signed claims do not support it', async () => {
    const b = setUp();
    const cases: [Record<string, unknown>, Record<string, unknown>, string][] = [
      [{ issuer: 'wazuh-vm01' }, {}, 'issuer'],
      [{ source: 'wazuh' }, {}, 'source'],
      [{ rule: '2024897:3' }, {}, 'detection'],
      [{ asset: 'vm02' }, {}, 'asset'],
      [{ address: '203.0.113.78' }, {}, 'address'],
      [{ severity: 'medium' }, {}, 'severity'],
      [{ observedAt: new Date(T0 - 841_000).toISOString() }, {}, 'stale'],
      [{ observedAt: new Date(T0 + 121_000).toISOString() }, {}, 'ahead'],
      [{}, { seconds: 1801 }, 'seconds'],
    ];
    for (const [over, fields, refusal] of cases) {
      expect(await b.engine.request(CLIENT, request(fields, evidence(over)))).toMatchObject({
        state: 'refused',
        refusal,
      });
    }
  });

  test('is refused for a private address, unless the policy allows its range', async () => {
    const of = (address: string) => request({ address }, evidence({ address, flow: address }));
    const b = setUp();
    for (const address of ['10.1.2.3', '172.20.0.9', '192.168.1.20', '100.64.0.7', 'fd00::7']) {
      expect(await b.engine.request(CLIENT, of(address))).toMatchObject({ refusal: 'private' });
    }
    await b.restart(policyOf({ allowedPrivate: ['10.1.0.0/16'] }));
    expect((await b.engine.request(CLIENT, of('10.1.2.3'))).state).toBe('pending');
    expect(await b.engine.request(CLIENT, of('10.2.0.1'))).toMatchObject({ refusal: 'private' });
  });

  test('is refused for an address the broker or the policy protects', async () => {
    const b = setUp();
    for (const address of ['10.0.0.5', '10.0.0.1', '169.254.169.254', '198.51.100.10']) {
      expect(
        await b.engine.request(CLIENT, request({ address }, evidence({ address }))),
      ).toMatchObject({ refusal: 'protected' });
    }
    // A host whose addresses cannot be read protects every address.
    b.host.view = {
      get addresses(): string[] {
        throw new Error('no interfaces');
      },
      gateways: [],
    };
    expect(await b.engine.request(CLIENT, request())).toMatchObject({ refusal: 'protected' });
  });

  test('is refused as malformed, with its id only when it names one', async () => {
    const b = setUp();
    const id = randomUUID();
    expect(await b.engine.request(CLIENT, request({ id, extra: 1 }))).toEqual({
      v: 1,
      id,
      state: 'refused',
      refusal: 'malformed',
    });
    expect(await b.engine.request(CLIENT, request({ id: 'not-a-uuid' }))).toEqual({
      v: 1,
      state: 'refused',
      refusal: 'malformed',
    });
  });

  test('sent again is answered with its state, and with other fields under its id is refused', async () => {
    const b = setUp();
    const asked = request();
    const first = await b.engine.request(CLIENT, asked);
    expect(await b.engine.request(CLIENT, asked)).toEqual(first);
    expect(await b.engine.request(CLIENT, { ...asked, seconds: 600 })).toMatchObject({
      id: asked.id,
      state: 'refused',
      refusal: 'id-reused',
    });
    // Nor may another client ask under it.
    expect(await b.engine.request({ uid: 1003, user: 'other' }, asked)).toMatchObject({
      refusal: 'id-reused',
    });
    expect(readFileSync(b.journalPath, 'utf8').trimEnd().split('\n')).toHaveLength(1);
  });

  test('under the id of a request forgotten long since is refused, and the journal still reads', async () => {
    const b = setUp();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.deny(ADMIN, asked.id as string);
    // Days later, past every window the broker counts, the request is forgotten; its id is not.
    b.clock.now = T0 + 3 * 86_400_000;
    const again = request(
      { id: asked.id, address: '203.0.113.90' },
      evidence({ address: '203.0.113.90', observedAt: new Date(b.clock.now).toISOString() }),
    );
    expect(await b.engine.request(CLIENT, again)).toMatchObject({
      state: 'refused',
      refusal: 'id-reused',
    });
    await b.restart();
    expect(await b.engine.status()).toMatchObject({ status: { problem: null } });
    expect(await b.engine.request(CLIENT, again)).toMatchObject({ refusal: 'id-reused' });
  });
});

describe.if(process.platform === 'linux')('an observation', () => {
  test('supports one request, before and after a restart', async () => {
    const b = setUp();
    const given = evidence();
    expect((await b.engine.request(CLIENT, request({}, given))).state).toBe('pending');
    expect(await b.engine.request(CLIENT, request({}, given))).toMatchObject({
      refusal: 'consumed',
    });
    await b.restart();
    expect(await b.engine.request(CLIENT, request({}, given))).toMatchObject({
      refusal: 'consumed',
    });
    // Another alert of the same connection is another observation, held back by the first's
    // request while it waits.
    expect(
      await b.engine.request(
        CLIENT,
        request({}, evidence({ observedAt: new Date(T0 + 5_000).toISOString() })),
      ),
    ).toMatchObject({ refusal: 'active' });
  });
});

describe.if(process.platform === 'linux')('the limits', () => {
  test('count the requests of the last hour, across restarts', async () => {
    const b = setUp({ policy: policyOf({ perHour: 2 }) });
    const of = (address: string) => request({ address }, evidence({ address, flow: address }));
    expect((await b.engine.request(CLIENT, of('203.0.113.1'))).state).toBe('pending');
    expect((await b.engine.request(CLIENT, of('203.0.113.2'))).state).toBe('pending');
    await b.restart(policyOf({ perHour: 2 }));
    expect(await b.engine.request(CLIENT, of('203.0.113.3'))).toMatchObject({
      refusal: 'hourly',
    });
  });

  test('never extend a response in force, and hold its address back for the cooldown and the day', async () => {
    const b = setUp();
    const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
    const first = request();
    await b.engine.request(CLIENT, first);
    expect(await b.engine.approve(ADMIN, first.id as string)).toMatchObject({
      ok: true,
      request: { state: 'applied', endsAt: new Date(T0 + 60_000 + 900_000).toISOString() },
    });
    await b.restart();
    b.clock.now = T0 + 120_000;
    expect(
      await b.engine.request(CLIENT, request({}, evidence({ observedAt: at(110) }))),
    ).toMatchObject({
      refusal: 'active',
    });
    // Ended, it is still in its cooldown.
    b.clock.now = T0 + 60_000 + 900_000 + 1_000;
    expect(
      await b.engine.request(CLIENT, request({}, evidence({ observedAt: at(950) }))),
    ).toMatchObject({
      refusal: 'cooldown',
    });
    // Past its cooldown, the day holds 1,800 seconds of it, 900 of which it took.
    b.clock.now = T0 + 60_000 + 900_000 + 3_601_000;
    const later = at(4_500);
    expect(
      await b.engine.request(CLIENT, request({ seconds: 901 }, evidence({ observedAt: later }))),
    ).toMatchObject({ refusal: 'daily' });
    expect(
      (await b.engine.request(CLIENT, request({ seconds: 900 }, evidence({ observedAt: later }))))
        .state,
    ).toBe('pending');
  });

  test('count the responses in force against the most at once, when one is approved', async () => {
    const b = setUp({ policy: policyOf({ maxActive: 1 }) });
    const of = (address: string) => request({ address }, evidence({ address, flow: address }));
    const first = of('203.0.113.1');
    const second = of('203.0.113.2');
    await b.engine.request(CLIENT, first);
    await b.engine.request(CLIENT, second);
    expect((await b.engine.approve(ADMIN, first.id as string)).ok).toBe(true);
    await b.restart(policyOf({ maxActive: 1 }));
    expect(await b.engine.approve(ADMIN, second.id as string)).toMatchObject({
      ok: false,
      refusal: 'max-active',
    });
  });
});

describe.if(process.platform === 'linux')('an approval', () => {
  test('is written before the dry run carries the response out, and the outcome after', async () => {
    const b = setUp();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toEqual({
      v: 1,
      ok: true,
      request: {
        v: 1,
        id: asked.id as string,
        state: 'applied',
        endsAt: new Date(T0 + 60_000 + 900_000).toISOString(),
      },
    });
    const types = readFileSync(b.journalPath, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line).type);
    expect(types).toEqual(['requested', 'approved', 'applied']);
    // Nothing was changed: the dry run logs what it would have done.
    expect(b.log).toContain(
      `dry run: 203.0.113.77 would be blocked until ${new Date(T0 + 60_000 + 900_000).toISOString()}, for the request ${asked.id}`,
    );
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      ok: false,
      refusal: 'not-pending',
    });
  });

  test('of evidence grown too old is refused, however long it waited', async () => {
    const b = setUp();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    b.clock.now = T0 + 900_001;
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      ok: false,
      refusal: 'stale',
    });
    expect(await b.engine.pending()).toEqual({ v: 1, ok: true, pending: [] });
  });

  test('checks the request again as it stands, and an address the host took since is refused', async () => {
    const b = setUp();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    b.host.view = { addresses: ['10.0.0.5', '203.0.113.77'], gateways: [] };
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      ok: false,
      refusal: 'protected',
    });
  });

  test('of a client the policy no longer names is refused', async () => {
    const b = setUp();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.restart(policyOf({}, undefined, { clients: ['other'], admins: ['root'] }));
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      ok: false,
      refusal: 'client',
      error: 'secops, which asked for it, is no longer a client',
    });
    // It may still be denied.
    expect((await b.engine.deny(ADMIN, asked.id as string)).ok).toBe(true);
  });

  test('is checked under the policy the broker runs with now, not the one it was asked under', async () => {
    const b = setUp();
    const longer = request();
    const other = request(
      { address: '203.0.113.9' },
      evidence({ address: '203.0.113.9', flow: '9' }),
    );
    await b.engine.request(CLIENT, longer);
    await b.engine.request(CLIENT, other);
    await b.restart(policyOf({ maxSeconds: 600 }));
    expect(await b.engine.approve(ADMIN, longer.id as string)).toMatchObject({
      refusal: 'seconds',
    });
    // A detection the operator no longer allows.
    await b.restart(policyOf({}, ['1000002:1']));
    expect(await b.engine.approve(ADMIN, other.id as string)).toMatchObject({
      refusal: 'detection',
    });
  });

  test('whose outcome is not known in time leaves the response in force until it would end', async () => {
    const silent: ResponseAdapter = { name: 'silent', block: () => new Promise(() => {}) };
    const b = setUp({ adapter: silent });
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      ok: true,
      request: { state: 'unknown' },
    });
    expect(await b.engine.status()).toMatchObject({ status: { active: 1 } });
  });

  test('without its outcome in the journal, as a crash leaves it, is unknown after the restart', async () => {
    const b = setUp();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    await b.engine.close();
    const lines = readFileSync(b.journalPath, 'utf8').trimEnd().split('\n');
    writeFileSync(b.journalPath, `${lines.slice(0, 2).join('\n')}\n`);
    await b.restart();
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'unknown' });
    expect(await b.engine.status()).toMatchObject({ status: { active: 1 } });
  });

  test('that the adapter fails is recorded as failed', async () => {
    const failing: ResponseAdapter = {
      name: 'failing',
      block: async () => {
        throw new Error('no such set');
      },
    };
    const b = setUp({ adapter: failing });
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      ok: true,
      request: { state: 'failed' },
    });
  });

  test('a denial ends a pending request, which can no longer be approved', async () => {
    const b = setUp();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.deny(ADMIN, asked.id as string)).toMatchObject({
      ok: true,
      request: { state: 'denied' },
    });
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      refusal: 'not-pending',
    });
  });
});

describe.if(process.platform === 'linux')('the emergency stop', () => {
  test('refuses every request and approval until it is resumed, across restarts', async () => {
    const b = setUp();
    const waiting = request();
    await b.engine.request(CLIENT, waiting);
    expect((await b.engine.stop(ADMIN)).ok).toBe(true);
    expect(await b.engine.request(CLIENT, request({}, evidence({ flow: '2' })))).toMatchObject({
      refusal: 'stopped',
    });
    expect(await b.engine.approve(ADMIN, waiting.id as string)).toMatchObject({
      refusal: 'stopped',
    });
    await b.restart();
    expect(await b.engine.status()).toMatchObject({ status: { stopped: true } });
    expect(await b.engine.approve(ADMIN, waiting.id as string)).toMatchObject({
      refusal: 'stopped',
    });
    expect((await b.engine.resume(ADMIN)).ok).toBe(true);
    expect((await b.engine.approve(ADMIN, waiting.id as string)).ok).toBe(true);
  });

  test('refuses at once the operations waiting behind the one under way', async () => {
    const held = heldAdapter();
    const b = setUp({ adapter: held.adapter });
    const of = (address: string) => request({ address }, evidence({ address, flow: address }));
    const first = of('203.0.113.8');
    const second = of('203.0.113.9');
    await b.engine.request(CLIENT, first);
    await b.engine.request(CLIENT, second);
    const underWay = b.engine.approve(ADMIN, first.id as string);
    await held.called;
    const queued = b.engine.approve(ADMIN, second.id as string);
    const asked = b.engine.request(CLIENT, of('203.0.113.10'));
    const stopped = b.engine.stop(ADMIN);
    held.release();
    // The approval under way ends; what waited behind it is refused.
    expect(await underWay).toMatchObject({ ok: true, request: { state: 'applied' } });
    expect(await queued).toMatchObject({ ok: false, refusal: 'stopped' });
    expect(await asked).toMatchObject({ refusal: 'stopped' });
    expect((await stopped).ok).toBe(true);
  });

  test('is not ended by a resume asked before it, which waited behind the operation under way', async () => {
    const held = heldAdapter();
    const b = setUp({ adapter: held.adapter });
    const asked = request();
    await b.engine.request(CLIENT, asked);
    const underWay = b.engine.approve(ADMIN, asked.id as string);
    await held.called;
    const resumed = b.engine.resume(ADMIN);
    const stopped = b.engine.stop(ADMIN);
    held.release();
    await underWay;
    expect(await resumed).toMatchObject({
      ok: false,
      error: expect.stringContaining('a stop was asked after this resume'),
    });
    expect(await stopped).toMatchObject({ ok: true, status: { stopped: true } });
    expect(await b.engine.request(CLIENT, request())).toMatchObject({ refusal: 'stopped' });
    expect(entriesOf(b.journalPath).map((entry) => entry.type)).toEqual([
      'requested',
      'approved',
      'applied',
      'stopped',
    ]);
    // A resume asked after it ends it.
    expect(await b.engine.resume(ADMIN)).toMatchObject({ ok: true, status: { stopped: false } });
  });

  test('is written in the journal after the outcome under way, at its time, with when it was asked', async () => {
    const held = heldAdapter();
    const b = setUp({ adapter: held.adapter });
    const asked = request();
    await b.engine.request(CLIENT, asked);
    const underWay = b.engine.approve(ADMIN, asked.id as string);
    await held.called;
    b.clock.now += 2_000;
    const askedAt = b.clock.now;
    const stopped = b.engine.stop(ADMIN);
    b.clock.now += 3_000;
    held.release();
    await underWay;
    await stopped;
    const entries = entriesOf(b.journalPath);
    const times = entries.map((entry) => Date.parse(entry.at as string));
    expect(times).toEqual([...times].sort((x, y) => x - y));
    expect(entries.at(-2)).toMatchObject({
      type: 'applied',
      at: new Date(b.clock.now).toISOString(),
    });
    expect(entries.at(-1)).toMatchObject({
      type: 'stopped',
      at: new Date(b.clock.now).toISOString(),
      askedAt: new Date(askedAt).toISOString(),
    });
  });

  test('asked again while its entry waits shares that entry, beyond the room of the administrators', async () => {
    const held = heldAdapter();
    const b = setUp({ adapter: held.adapter });
    const asked = request();
    await b.engine.request(CLIENT, asked);
    const underWay = b.engine.approve(ADMIN, asked.id as string);
    await held.called;
    const stops = Array.from({ length: MAX_WAITING.admin + 4 }, () => b.engine.stop(ADMIN));
    expect((await b.engine.pending()).ok).toBe(true);
    held.release();
    await underWay;
    expect((await Promise.all(stops)).every((answer) => answer.ok)).toBe(true);
    expect(entriesOf(b.journalPath).filter((entry) => entry.type === 'stopped')).toHaveLength(1);
  });

  test('holds in this run when its file cannot be written, and says a restart would end it', async () => {
    const b = setUp({ stop: join('missing', 'stopped') });
    expect(await b.engine.stop(ADMIN)).toMatchObject({
      ok: false,
      error: expect.stringContaining('stopped in this run only'),
    });
    expect(await b.engine.request(CLIENT, request())).toMatchObject({ refusal: 'stopped' });
    expect(await b.engine.status()).toMatchObject({
      status: {
        stopped: true,
        stopProblem: expect.stringContaining('a restart would end it'),
      },
    });
    await b.restart();
    expect(await b.engine.status()).toMatchObject({
      status: { stopped: false, stopProblem: null },
    });
  });
});

describe.if(process.platform === 'linux')('the waiting operations', () => {
  test('of clients are bounded, and leave the administrators theirs', async () => {
    const silent: ResponseAdapter = { name: 'silent', block: () => new Promise(() => {}) };
    const b = setUp({ adapter: silent });
    const asked = request();
    await b.engine.request(CLIENT, asked);
    // An approval holds the queue until its adapter times out.
    const underWay = b.engine.approve(ADMIN, asked.id as string);
    const waiting = Array.from({ length: MAX_WAITING.client }, (_, index) =>
      b.engine.request(CLIENT, { v: 1, type: 'request', index }),
    );
    const extra = request();
    expect(await b.engine.request(CLIENT, extra)).toEqual({
      v: 1,
      id: extra.id as string,
      state: 'refused',
      refusal: 'busy',
    });
    // The administrators' operations are let in, and the stop holds at once.
    const status = b.engine.status();
    const stopped = b.engine.stop(ADMIN);
    expect((await stopped).ok).toBe(true);
    expect((await status).ok).toBe(true);
    await underWay;
    expect((await Promise.all(waiting)).every((answer) => answer.state === 'refused')).toBe(true);
    // Room again, once they ran.
    expect(await b.engine.request(CLIENT, request())).toMatchObject({ refusal: 'stopped' });
  });
});

describe.if(process.platform === 'linux')('the clock', () => {
  test('of the system set back makes no lapsed request pending again, in this run or the next', async () => {
    const b = setUp();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    // Past the evidence's age, the lapse is written.
    b.clock.now = T0 + 1_000_000;
    expect(await b.engine.status()).toMatchObject({ status: { pending: 0 } });
    expect(b.log).toContain(`expired without a decision: ${asked.id}`);
    b.clock.step = -600_000;
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'expired' });
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({ refusal: 'clock' });
    expect(await b.engine.status()).toMatchObject({
      status: { clock: "the system clock is 600 seconds behind the broker's" },
    });
    await b.restart();
    // The journal's last entry is later than the system's clock: the broker's time starts there.
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'expired' });
    expect(await b.engine.status()).toMatchObject({
      status: { pending: 0, clock: expect.stringContaining('behind') },
    });
    expect(entriesOf(b.journalPath).map((entry) => entry.type)).toEqual(['requested', 'expired']);
  });

  test("starts at the latest time the journal holds, which its last entry's may not be", async () => {
    const b = setUp();
    await b.engine.close();
    const journal = Journal.open(b.journalPath).journal;
    const later = b.clock.now + 300_000;
    journal.append({ type: 'stopped', by: ADMIN, askedAt: later }, later);
    journal.append({ type: 'resumed', by: ADMIN }, b.clock.now + 1_000);
    journal.close();
    await b.restart();
    expect(await b.engine.status()).toMatchObject({
      status: { clock: "the system clock is 300 seconds behind the broker's" },
    });
  });

  test('of the system set forward ends no cooldown, until a restart takes the new time', async () => {
    const b = setUp();
    const of = (flow: string, observedAt: number) =>
      request({}, evidence({ flow, observedAt: new Date(observedAt).toISOString() }));
    const asked = of('1', T0);
    await b.engine.request(CLIENT, asked);
    await b.engine.deny(ADMIN, asked.id as string);
    // Two hours ahead, past the hour of cooldown by the system's clock alone.
    b.clock.step = 7_200_000;
    expect(await b.engine.request(CLIENT, of('2', b.clock.now + b.clock.step))).toMatchObject({
      refusal: 'clock',
    });
    b.clock.step = 30_000;
    expect(await b.engine.request(CLIENT, of('3', b.clock.now))).toMatchObject({
      refusal: 'cooldown',
    });
    expect(b.log).toContain("the system clock agrees with the broker's again");
    b.clock.step = 7_200_000;
    await b.restart();
    expect((await b.engine.request(CLIENT, of('4', b.clock.now + b.clock.step))).state).toBe(
      'pending',
    );
  });
});

describe.if(process.platform === 'linux')('a broken journal', () => {
  test('stops the requests and the approvals, while the stop and the status still answer', async () => {
    const b = setUp();
    const of = (address: string) => request({ address }, evidence({ address, flow: address }));
    const first = of('203.0.113.1');
    const second = of('203.0.113.2');
    await b.engine.request(CLIENT, first);
    await b.engine.request(CLIENT, second);
    await b.engine.close();
    // The first line changed: the second no longer names its hash.
    writeFileSync(
      b.journalPath,
      readFileSync(b.journalPath, 'utf8').replace('"seconds":900', '"seconds":60'),
    );
    await b.restart();
    expect(await b.engine.request(CLIENT, of('203.0.113.3'))).toMatchObject({
      refusal: 'journal',
    });
    expect(await b.engine.approve(ADMIN, second.id as string)).toMatchObject({
      refusal: 'journal',
    });
    expect((await b.engine.deny(ADMIN, second.id as string)).ok).toBe(false);
    expect((await b.engine.stop(ADMIN)).ok).toBe(true);
    expect(await b.engine.status()).toMatchObject({
      status: { stopped: true, problem: expect.stringContaining('line 2') },
    });
  });

  test('by a write that failed stays broken across restarts, until its record is removed', async () => {
    const b = setUp();
    const of = (address: string) => request({ address }, evidence({ address, flow: address }));
    await b.engine.request(CLIENT, of('203.0.113.1'));
    failWrites(b.journalPath);
    expect(await b.engine.request(CLIENT, of('203.0.113.2'))).toMatchObject({
      refusal: 'journal',
    });
    expect(b.log.join('\n')).toContain(
      `the broker takes no request: the write of entry 2 failed: ENOSPC`,
    );
    await b.restart();
    expect(await b.engine.status()).toMatchObject({
      status: {
        problem: expect.stringMatching(
          /^the write of entry 2 failed at .+: ENOSPC.*; .+journal\.jsonl\.failed holds the broker until it is removed$/,
        ),
      },
    });
    expect(await b.engine.request(CLIENT, of('203.0.113.3'))).toMatchObject({
      refusal: 'journal',
    });
    // A person read the journal's end, and removes the record.
    rmSync(`${b.journalPath}.failed`);
    await b.restart();
    expect((await b.engine.request(CLIENT, of('203.0.113.3'))).state).toBe('pending');
    expect(existsSync(`${b.journalPath}.failed`)).toBe(false);
  });

  test('that tells an approval of a request it never took is broken as well', async () => {
    const b = setUp();
    await b.engine.close();
    const journal = Journal.open(b.journalPath).journal;
    journal.append({ type: 'approved', id: randomUUID(), by: ADMIN, endsAt: T0 }, T0);
    journal.close();
    await b.restart();
    expect(await b.engine.status()).toMatchObject({
      status: { problem: expect.stringContaining('not pending') },
    });
  });
});
