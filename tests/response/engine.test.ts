import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DryRunAdapter } from '../../src/response/adapters/dry-run.ts';
import { MAX_WAITING } from '../../src/response/engine.ts';
import { Journal, writeStop } from '../../src/response/journal.ts';
import {
  ADMIN,
  CLIENT,
  claims,
  evidence,
  failWrites,
  MemoryFirewall,
  policyOf,
  producer,
  request,
  stranger,
  T0,
} from './fixtures.ts';
import {
  cutAfter,
  entriesOf,
  heldAdapter,
  setUp,
  silentAdapter,
  tearDown,
  typesOf,
  withFirewall,
} from './harness.ts';

afterEach(tearDown);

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
    const [first, line] = readFileSync(b.journalPath, 'utf8').trimEnd().split('\n');
    // A journal names the adapter it was written with first.
    expect(JSON.parse(first as string)).toMatchObject({ type: 'opened', adapter: 'dry-run' });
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
    expect(entriesOf(b.journalPath).map((entry) => entry.type)).toEqual(['opened']);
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
    expect(readFileSync(b.journalPath, 'utf8').trimEnd().split('\n')).toHaveLength(2);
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
    expect(types).toEqual(['opened', 'requested', 'approved', 'applied']);
    // Nothing was changed: the dry run logs what it would have done.
    expect(b.log).toContain(
      `dry run: 203.0.113.77 would be blocked for 900 seconds, for the request ${asked.id}`,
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
    const b = setUp({ adapter: silentAdapter });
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
    writeFileSync(b.journalPath, `${lines.slice(0, 3).join('\n')}\n`);
    await b.restart();
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'unknown' });
    expect(await b.engine.status()).toMatchObject({ status: { active: 1 } });
  });

  test('that the adapter fails is recorded as failed', async () => {
    const b = setUp({
      adapter: (now) => {
        const firewall = new MemoryFirewall(now);
        firewall.blockFailure = 'no such set';
        return firewall;
      },
    });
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
      'opened',
      'requested',
      'approved',
      'applied',
      'stopped',
      'undone',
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
    expect(entries.at(-3)).toMatchObject({
      type: 'applied',
      at: new Date(b.clock.now).toISOString(),
    });
    expect(entries.at(-2)).toMatchObject({
      type: 'stopped',
      at: new Date(b.clock.now).toISOString(),
      askedAt: new Date(askedAt).toISOString(),
    });
    // The block the stop cleared, read back removed.
    expect(entries.at(-1)).toMatchObject({ type: 'undone', id: asked.id });
  });

  test('asked again while its entry waits shares that entry, beyond the room of the administrators', async () => {
    const held = heldAdapter();
    const b = setUp({ adapter: held.adapter });
    const asked = request();
    await b.engine.request(CLIENT, asked);
    const underWay = b.engine.approve(ADMIN, asked.id as string);
    await held.called;
    const stops = Array.from({ length: MAX_WAITING.admin + 4 }, () => b.engine.stop(ADMIN));
    // The administrators' room is left whole.
    const listed = b.engine.pending();
    held.release();
    await underWay;
    expect((await listed).ok).toBe(true);
    expect((await Promise.all(stops)).every((answer) => answer.ok)).toBe(true);
    expect(entriesOf(b.journalPath).filter((entry) => entry.type === 'stopped')).toHaveLength(1);
  });

  test('is held by the journal when its file cannot be written, across restarts', async () => {
    const b = setUp({ stop: join('missing', 'stopped') });
    expect(await b.engine.stop(ADMIN)).toMatchObject({
      ok: true,
      status: { stopped: true, stopProblem: expect.stringContaining('could not be written') },
    });
    expect(await b.engine.request(CLIENT, request())).toMatchObject({ refusal: 'stopped' });
    await b.restart();
    expect(await b.engine.status()).toMatchObject({ status: { stopped: true } });
    expect(await b.engine.request(CLIENT, request())).toMatchObject({ refusal: 'stopped' });
    expect(await b.engine.resume(ADMIN)).toMatchObject({ ok: true, status: { stopped: false } });
    await b.restart();
    expect(await b.engine.status()).toMatchObject({ status: { stopped: false } });
  });

  test('that neither its file nor the journal can hold ends the broker, once the blocks are removed', async () => {
    const b = setUp({
      stop: join('missing', 'stopped'),
      adapter: (now) => new MemoryFirewall(now),
    });
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    failWrites(b.journalPath);
    expect(await b.engine.stop(ADMIN)).toMatchObject({
      ok: false,
      error: expect.stringContaining('neither the stop file nor the journal could hold the stop'),
    });
    expect((b.adapter as MemoryFirewall).blocks).toEqual([]);
    expect(b.halted).toHaveLength(1);
  });

  test('that neither its file nor the journal can hold, with blocks it cannot remove, ends the broker once they are', async () => {
    const b = setUp({
      stop: join('missing', 'stopped'),
      adapter: (now) => new MemoryFirewall(now),
    });
    const firewall = b.adapter as MemoryFirewall;
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    failWrites(b.journalPath);
    firewall.failure = 'nft: Operation not permitted';
    expect(await b.engine.stop(ADMIN)).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        'the responses could not be read back undone: firewall.block_ip: nft: Operation not permitted; the broker undoes them at its next reading of the host, then exits',
      ),
    });
    expect(b.halted).toEqual([]);
    await b.engine.tick();
    expect(b.halted).toEqual([]);
    expect(firewall.blocks).toHaveLength(1);
    firewall.failure = null;
    await b.engine.tick();
    expect(firewall.blocks).toEqual([]);
    expect(b.halted).toHaveLength(1);
    await b.engine.tick();
    expect(b.halted).toHaveLength(1);
  });
});

describe.if(process.platform === 'linux')('the waiting operations', () => {
  test('of clients are bounded, and leave the administrators theirs', async () => {
    const b = setUp({ adapter: silentAdapter });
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
    expect(entriesOf(b.journalPath).map((entry) => entry.type)).toEqual([
      'opened',
      'requested',
      'expired',
    ]);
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

  test('takes no undone entry of a response the journal does not hold ended', async () => {
    const b = setUp();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    await b.engine.close();
    const journal = Journal.open(b.journalPath).journal;
    journal.append({ type: 'undone', id: asked.id as string }, b.clock.now);
    journal.close();
    await b.restart();
    expect(await b.engine.status()).toMatchObject({
      status: {
        problem: expect.stringContaining(
          `undone the request ${asked.id as string}, not ended or undone already`,
        ),
      },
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
      status: { stopped: true, problem: expect.stringContaining('line 3') },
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
      `the broker takes no request: the write of entry 3 failed: ENOSPC`,
    );
    await b.restart();
    expect(await b.engine.status()).toMatchObject({
      status: {
        problem: expect.stringMatching(
          /^the write of entry 3 failed at .+: ENOSPC.*; .+journal\.jsonl\.failed holds the broker until it is removed$/,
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

  test('keeps the entries before its break, the stop the journal alone holds among them', async () => {
    const b = setUp({ stop: join('missing', 'stopped') });
    await b.engine.request(CLIENT, request());
    await b.engine.stop(ADMIN);
    await b.engine.close();
    writeFileSync(b.journalPath, `${readFileSync(b.journalPath, 'utf8')}{"seq":4}\n`);
    await b.restart();
    expect(await b.engine.status()).toMatchObject({
      status: { stopped: true, pending: 1, problem: expect.stringContaining('line 4') },
    });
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

// A broker whose adapter is a firewall in memory, which it reads back as it reads the kernel's sets.
describe.if(process.platform === 'linux')('the firewall', () => {
  test('holds a response approved once read back, until the kernel ends its block at its end', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    const endsAt = b.clock.now + 900_000;
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      ok: true,
      request: { state: 'applied', endsAt: new Date(endsAt).toISOString() },
    });
    expect(firewall.blocks).toEqual([{ address: '203.0.113.77', id: asked.id as string, endsAt }]);
    b.clock.now = endsAt + 1_000;
    await b.engine.tick();
    expect(firewall.blocks).toEqual([]);
    expect(typesOf(b.journalPath).at(-1)).toBe('ended');
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'ended' });
    expect(await b.engine.status()).toMatchObject({ status: { active: 0, firewall: null } });
  });

  test('keeps a block in force past every window while no reading since its approval shows it', async () => {
    const { b } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    // The approval reads the firewall before it blocks, and no reading follows.
    await b.engine.approve(ADMIN, asked.id as string);
    b.clock.now += 2 * 86_400_000;
    await b.engine.request(CLIENT, { v: 1, type: 'request' });
    expect(b.engine.state(CLIENT, { v: 1, type: 'state', id: asked.id })).toMatchObject({
      state: 'applied',
    });
  });

  test('that lost a block before its end, as a reload does, records it lost and never adds it again', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    // The host's firewall was reloaded: the table, and its blocks, are gone.
    firewall.blocks = [];
    firewall.problem = 'the table inet nullrivet_response does not exist';
    await b.engine.tick();
    expect(typesOf(b.journalPath).at(-1)).toBe('lost');
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'lost' });
    const other = request(
      { address: '203.0.113.80' },
      evidence({ address: '203.0.113.80', flow: '2' }),
    );
    await b.engine.request(CLIENT, other);
    expect(await b.engine.approve(ADMIN, other.id as string)).toMatchObject({
      refusal: 'firewall',
      error: expect.stringContaining('does not exist'),
    });
    // Root makes the table again: nothing is added back.
    firewall.problem = null;
    await b.engine.tick();
    expect(firewall.blocks).toEqual([]);
    expect(await b.engine.approve(ADMIN, other.id as string)).toMatchObject({
      request: { state: 'applied' },
    });
    expect(firewall.blocks.map((block) => block.address)).toEqual(['203.0.113.80']);
  });

  test('with a block no response accounts for approves nothing until it is gone', async () => {
    const { b, firewall } = withFirewall();
    firewall.blocks.push({ address: '203.0.113.9', id: null, endsAt: b.clock.now + 60_000 });
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      refusal: 'firewall',
      error: expect.stringContaining('203.0.113.9 (it names no request)'),
    });
    expect(await b.engine.active()).toMatchObject({
      active: {
        responses: [],
        unaccounted: [{ address: '203.0.113.9', id: null, endsIn: 60, why: 'it names no request' }],
      },
    });
    // Not the broker's to remove: a person does.
    expect(firewall.blocks).toHaveLength(1);
    firewall.blocks = [];
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      request: { state: 'applied' },
    });
  });

  test('whose block ends later than its response approves nothing', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    // Renewed by hand past the response's end.
    (firewall.blocks[0] as { endsAt: number }).endsAt += 3_600_000;
    expect(await b.engine.reconcileNow()).toMatchObject({
      reconciled: {
        changes: [],
        firewall: expect.stringContaining('it ends later than its response'),
      },
    });
  });

  test('whose table is not as root makes it approves nothing', async () => {
    const { b, firewall } = withFirewall();
    firewall.problem =
      'the table inet nullrivet_response is not as root makes it: it has no set block6';
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      refusal: 'firewall',
      error: expect.stringContaining('it has no set block6'),
    });
    expect(firewall.blocks).toEqual([]);
    expect(await b.engine.status()).toMatchObject({
      status: { firewall: expect.stringContaining('it has no set block6') },
    });
  });

  test('that cannot be read approves nothing', async () => {
    const { b, firewall } = withFirewall();
    firewall.failure = 'nft: Operation not permitted';
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      refusal: 'firewall',
      error: 'the firewall cannot be read back: nft: Operation not permitted',
    });
  });

  test('refuses an approval when the system clock moved while the firewall was read', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    firewall.readHold = async () => {
      firewall.readHold = null;
      b.clock.step = 120_000;
    };
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      refusal: 'clock',
      error: "the system clock is 120 seconds ahead of the broker's",
    });
    expect(firewall.blocks).toEqual([]);
    expect(typesOf(b.journalPath)).toEqual(['opened', 'requested']);
  });

  test('with a block of an ended response it cannot remove approves nothing, and lists it', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    firewall.unblockFailure = 'nft: Device or resource busy';
    expect((await b.engine.revert(ADMIN, asked.id as string)).ok).toBe(false);
    const why = 'its response ended, and it could not be removed: nft: Device or resource busy';
    expect(await b.engine.reconcileNow()).toMatchObject({
      reconciled: { firewall: expect.stringContaining(why) },
    });
    expect(await b.engine.active()).toMatchObject({
      active: { responses: [], unaccounted: [{ address: '203.0.113.77', id: asked.id, why }] },
    });
    firewall.unblockFailure = null;
    await b.engine.tick();
    expect(firewall.blocks).toEqual([]);
    expect(await b.engine.status()).toMatchObject({ status: { firewall: null } });
  });

  test('that cannot be read lists no block of an earlier reading', async () => {
    const { b, firewall } = withFirewall();
    firewall.blocks.push({ address: '203.0.113.9', id: null, endsAt: null });
    expect(await b.engine.active()).toMatchObject({
      active: { unaccounted: [{ address: '203.0.113.9' }] },
    });
    firewall.blocks = [];
    firewall.failure = 'nft: Operation not permitted';
    expect(await b.engine.active()).toMatchObject({ active: { unaccounted: [], readAt: null } });
  });

  test('of a broken journal keeps in place a block past its response, and lists it', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    // The kernel's timeout outlives the response by an hour.
    (firewall.blocks[0] as { endsAt: number }).endsAt += 3_600_000;
    await b.engine.close();
    writeFileSync(b.journalPath, `${readFileSync(b.journalPath, 'utf8')}{"seq":5}\n`);
    await b.restart();
    b.clock.now += 960_000;
    await b.engine.tick();
    expect(firewall.blocks).toHaveLength(1);
    expect(await b.engine.active()).toMatchObject({
      active: { unaccounted: [{ address: '203.0.113.77', why: 'it outlives its response' }] },
    });
    // Nothing written after the break.
    expect(typesOf(b.journalPath)).toEqual([
      'opened',
      'requested',
      'approved',
      'applied',
      undefined,
    ]);
  });

  test('lists the responses in force, with whether it holds their blocks and what they dropped', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    (firewall.blocks[0] as { packets?: number }).packets = 4;
    expect(await b.engine.active()).toMatchObject({
      ok: true,
      active: {
        responses: [
          {
            id: asked.id,
            action: 'firewall.block_ip',
            address: '203.0.113.77',
            seconds: 900,
            state: 'applied',
            approvedBy: 'root',
            endsAt: new Date(b.clock.now + 900_000).toISOString(),
            held: true,
            dropped: 4,
          },
        ],
        unaccounted: [],
        readAt: new Date(b.clock.now).toISOString(),
      },
    });
  });
});

describe.if(process.platform === 'linux')('a revert', () => {
  test('ends a response in force and removes its block, which the cooldown keeps from coming back', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    expect(await b.engine.revert(ADMIN, asked.id as string)).toMatchObject({
      ok: true,
      request: { state: 'reverted', removed: true },
    });
    expect(firewall.blocks).toEqual([]);
    expect(b.engine.state(CLIENT, { v: 1, type: 'state', id: asked.id })).toMatchObject({
      state: 'reverted',
      removed: true,
    });
    expect(entriesOf(b.journalPath).at(-2)).toMatchObject({ type: 'reverted', by: ADMIN });
    expect(entriesOf(b.journalPath).at(-1)).toMatchObject({ type: 'undone', id: asked.id });
    expect(await b.engine.revert(ADMIN, asked.id as string)).toMatchObject({
      refusal: 'not-active',
    });
    const again = request({}, evidence({ flow: '2' }));
    expect(await b.engine.request(CLIENT, again)).toMatchObject({ refusal: 'cooldown' });
    await b.restart();
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'reverted' });
  });

  test('whose block cannot be removed is held in the journal, and the block removed at the next reading', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    firewall.failure = 'nft: Resource temporarily unavailable';
    expect(await b.engine.revert(ADMIN, asked.id as string)).toMatchObject({
      ok: false,
      error: expect.stringContaining('reverted, and it could not be read back undone'),
    });
    expect(typesOf(b.journalPath).at(-1)).toBe('reverted');
    expect(firewall.blocks).toHaveLength(1);
    // Reverted is the decision: the block is not told removed until it is read back gone.
    const question = { v: 1, type: 'state', id: asked.id };
    expect(b.engine.state(CLIENT, question)).toMatchObject({ state: 'reverted', removed: false });
    firewall.failure = null;
    await b.engine.tick();
    expect(firewall.blocks).toEqual([]);
    expect(b.log).toContain(
      `removed the blocks of responses the journal ended: ${asked.id as string}`,
    );
    expect(b.engine.state(CLIENT, question)).toMatchObject({ state: 'reverted', removed: true });
  });

  test('tells its block removed only once read back in a table as root makes it', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    firewall.problem =
      'the table inet nullrivet_response is not as root makes it: it holds a chain extra it should not';
    expect(await b.engine.revert(ADMIN, asked.id as string)).toMatchObject({
      ok: false,
      error: `reverted, and it could not be read back undone: ${firewall.problem}; the broker undoes it at its next reading of the host`,
    });
    expect(b.engine.state(CLIENT, { v: 1, type: 'state', id: asked.id })).toMatchObject({
      state: 'reverted',
      removed: false,
    });
    firewall.problem = null;
    await b.engine.tick();
    expect(b.engine.state(CLIENT, { v: 1, type: 'state', id: asked.id })).toMatchObject({
      removed: true,
    });
  });

  test('of the dry run, and a stop, tell the response cleared and its block removed', async () => {
    const dry = setUp();
    const asked = request();
    await dry.engine.request(CLIENT, asked);
    await dry.engine.approve(ADMIN, asked.id as string);
    await dry.engine.stop(ADMIN);
    expect(dry.engine.state(CLIENT, { v: 1, type: 'state', id: asked.id })).toMatchObject({
      state: 'cleared',
      removed: true,
    });
    const { b } = withFirewall();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    expect(await b.engine.stop(ADMIN)).toMatchObject({ ok: true });
    expect(b.engine.state(CLIENT, { v: 1, type: 'state', id: asked.id })).toMatchObject({
      state: 'cleared',
      removed: true,
    });
  });

  test('of a request not in force is refused', async () => {
    const { b } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.revert(ADMIN, asked.id as string)).toMatchObject({
      refusal: 'not-active',
      error: `the request ${asked.id as string} is pending, not a response in force`,
    });
    expect(await b.engine.revert(ADMIN, randomUUID())).toMatchObject({ refusal: 'not-active' });
  });
});

describe.if(process.platform === 'linux')('a crash', () => {
  test('between the approval written and the block added leaves the response failed, never added after', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    await b.engine.close();
    cutAfter(b.journalPath, 'approved');
    firewall.blocks = [];
    await b.restart();
    await b.engine.start();
    expect(entriesOf(b.journalPath).at(-1)).toMatchObject({
      type: 'failed',
      error: 'the firewall did not hold it once the adapter ended',
    });
    expect(firewall.blocks).toEqual([]);
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'failed' });
  });

  test('between the block added and its outcome written finds the response applied', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    await b.engine.close();
    cutAfter(b.journalPath, 'approved');
    await b.restart();
    await b.engine.start();
    expect(typesOf(b.journalPath).at(-1)).toBe('applied');
    expect(firewall.blocks).toHaveLength(1);
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'applied' });
  });

  test('of a broker down past the end of its response finds the block ended by the kernel', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    await b.engine.close();
    b.clock.now += 3_600_000;
    await b.restart();
    await b.engine.start();
    expect(firewall.blocks).toEqual([]);
    expect(typesOf(b.journalPath).at(-1)).toBe('ended');
  });
});

describe.if(process.platform === 'linux')('an outcome not known in time', () => {
  test('is applied once the late block is read back', async () => {
    const { b, firewall } = withFirewall();
    firewall.hold = () => new Promise((resolve) => setTimeout(resolve, 400));
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      request: { state: 'unknown' },
    });
    // The adapter's call has not ended: the firewall is not read as settled.
    expect(await b.engine.status()).toMatchObject({
      status: { active: 1, firewall: expect.stringContaining('may still change the firewall') },
    });
    const other = request(
      { address: '203.0.113.80' },
      evidence({ address: '203.0.113.80', flow: '2' }),
    );
    await b.engine.request(CLIENT, other);
    expect(await b.engine.approve(ADMIN, other.id as string)).toMatchObject({
      refusal: 'firewall',
    });
    await Bun.sleep(400);
    await b.engine.tick();
    expect(typesOf(b.journalPath).at(-1)).toBe('applied');
    expect(await b.engine.status()).toMatchObject({ status: { firewall: null } });
  });

  test('is not settled by a reading made while the late call ran, though the call ended since', async () => {
    const { b, firewall } = withFirewall();
    // Given up on after 200 milliseconds, the call ends 100 later.
    firewall.hold = () => new Promise((resolve) => setTimeout(resolve, 300));
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      request: { state: 'unknown' },
    });
    // The reading is taken while the late call runs, and returns once the call added its block.
    const read = firewall.read.bind(firewall);
    firewall.read = async () => {
      const reading = await read();
      await Bun.sleep(180);
      return reading;
    };
    expect(await b.engine.reconcileNow()).toMatchObject({
      reconciled: {
        changes: [],
        firewall: expect.stringContaining('may still change the firewall'),
      },
    });
    expect(typesOf(b.journalPath).at(-1)).toBe('approved');
    expect(firewall.blocks).toHaveLength(1);
    firewall.read = read;
    await b.engine.tick();
    expect(typesOf(b.journalPath).at(-1)).toBe('applied');
    expect(firewall.blocks).toHaveLength(1);
    expect(await b.engine.status()).toMatchObject({ status: { firewall: null } });
  });

  test('is failed when the call ended without the block', async () => {
    const { b, firewall } = withFirewall();
    firewall.hold = () => new Promise((resolve) => setTimeout(resolve, 400));
    firewall.blockFailure = 'Interrupted system call';
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      request: { state: 'unknown' },
    });
    await Bun.sleep(400);
    await b.engine.tick();
    expect(typesOf(b.journalPath).at(-1)).toBe('failed');
    expect(firewall.blocks).toEqual([]);
  });

  test('is failed, and its block removed, when the late block is read back in a table changed since', async () => {
    const { b, firewall } = withFirewall();
    firewall.hold = () => new Promise((resolve) => setTimeout(resolve, 400));
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      request: { state: 'unknown' },
    });
    await Bun.sleep(400);
    firewall.problem =
      'the table inet nullrivet_response is not as root makes it: it holds a chain extra it should not';
    await b.engine.tick();
    expect(entriesOf(b.journalPath).at(-1)).toMatchObject({
      type: 'failed',
      error: `the firewall held it, and ${firewall.problem}`,
    });
    expect(firewall.blocks).toEqual([]);
  });

  // The late block as a process that renewed it, or added it with no timeout, left it.
  for (const [what, extend] of [
    ['with no timeout', () => null],
    ['ending later than its response', (endsAt: number) => endsAt + 3_600_000],
  ] as const) {
    test(`is failed, and its block removed, when the late block is read back ${what}`, async () => {
      const { b, firewall } = withFirewall();
      firewall.hold = () => new Promise((resolve) => setTimeout(resolve, 400));
      const asked = request();
      await b.engine.request(CLIENT, asked);
      expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
        request: { state: 'unknown' },
      });
      await Bun.sleep(400);
      const late = firewall.blocks[0] as { endsAt: number | null };
      late.endsAt = extend(late.endsAt as number);
      await b.engine.tick();
      expect(entriesOf(b.journalPath).at(-1)).toMatchObject({
        type: 'failed',
        error: 'the firewall held it ending later than its response',
      });
      expect(firewall.blocks).toEqual([]);
      expect(await b.engine.status()).toMatchObject({ status: { firewall: null } });
    });
  }
});

describe.if(process.platform === 'linux')('the emergency stop of the firewall', () => {
  test('asked during an approval removes its block once it is added, and reads the firewall back empty', async () => {
    const held = heldAdapter();
    const b = setUp({ adapter: held.adapter });
    const firewall = b.adapter as MemoryFirewall;
    const asked = request();
    await b.engine.request(CLIENT, asked);
    const underWay = b.engine.approve(ADMIN, asked.id as string);
    await held.called;
    const stopped = b.engine.stop(ADMIN);
    held.release();
    expect(await underWay).toMatchObject({ request: { state: 'applied' } });
    expect(await stopped).toMatchObject({ ok: true, status: { stopped: true, active: 0 } });
    expect(firewall.blocks).toEqual([]);
    expect(b.log).toContain(
      'removed every block for the stop, and read the firewall back holding none',
    );
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'cleared' });
    await b.restart();
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'cleared' });
    // A resume adds nothing back.
    await b.engine.resume(ADMIN);
    await b.engine.tick();
    expect(firewall.blocks).toEqual([]);
  });

  test('says when a late call may still add a block, and removes it at the next reading', async () => {
    const { b, firewall } = withFirewall();
    firewall.hold = () => new Promise((resolve) => setTimeout(resolve, 400));
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    expect(await b.engine.stop(ADMIN)).toMatchObject({
      ok: false,
      error: expect.stringContaining('may still add one after they were removed'),
    });
    // The sets were read back empty, and the late call may still add the block back.
    const question = { v: 1, type: 'state', id: asked.id };
    expect(b.engine.state(CLIENT, question)).toMatchObject({ state: 'cleared', removed: false });
    await Bun.sleep(400);
    expect(firewall.blocks).toHaveLength(1);
    expect(b.engine.state(CLIENT, question)).toMatchObject({ removed: false });
    await b.engine.tick();
    expect(firewall.blocks).toEqual([]);
    expect(b.log).toContain('removed 1 blocks under the stop');
    expect(b.engine.state(CLIENT, question)).toMatchObject({ state: 'cleared', removed: true });
  });

  test("takes no reading made while a late call ran as the stop's, though the call ended since", async () => {
    const { b, firewall } = withFirewall();
    // Given up on after 200 milliseconds, the call ends 100 later.
    firewall.hold = () => new Promise((resolve) => setTimeout(resolve, 300));
    const asked = request();
    await b.engine.request(CLIENT, asked);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      request: { state: 'unknown' },
    });
    // The stop's reading is taken while the late call runs, and returns, within the time the
    // broker gives it, once the call added its block.
    const read = firewall.read.bind(firewall);
    firewall.read = async () => {
      const reading = await read();
      await Bun.sleep(180);
      return reading;
    };
    expect(await b.engine.stop(ADMIN)).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        'the firewall was read back while a process of the adapter could still change it',
      ),
    });
    expect(firewall.blocks).toHaveLength(1);
    firewall.read = read;
    await b.engine.tick();
    expect(firewall.blocks).toEqual([]);
  });

  test('removes the blocks at once while a late call may still add one', async () => {
    const { b, firewall } = withFirewall();
    const first = request();
    await b.engine.request(CLIENT, first);
    await b.engine.approve(ADMIN, first.id as string);
    firewall.hold = () => new Promise((resolve) => setTimeout(resolve, 400));
    const second = request(
      { address: '203.0.113.80' },
      evidence({ address: '203.0.113.80', flow: '2' }),
    );
    await b.engine.request(CLIENT, second);
    expect(await b.engine.approve(ADMIN, second.id as string)).toMatchObject({
      request: { state: 'unknown' },
    });
    expect(await b.engine.stop(ADMIN)).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        'a process of the adapter that did not end in time may still add one after they were removed',
      ),
    });
    expect(firewall.blocks).toEqual([]);
    await Bun.sleep(400);
  });

  test('held by its file alone, as after a crash before its entry, is written to the journal, which clears the responses', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    await b.engine.close();
    const askedAt = b.clock.now;
    writeStop(b.stopPath, ADMIN, askedAt);
    b.clock.now += 5_000;
    await b.restart();
    await b.engine.start();
    expect(firewall.blocks).toEqual([]);
    expect(typesOf(b.journalPath)).toEqual([
      'opened',
      'requested',
      'approved',
      'applied',
      'stopped',
      'undone',
    ]);
    expect(entriesOf(b.journalPath).at(-2)).toMatchObject({
      by: ADMIN,
      askedAt: new Date(askedAt).toISOString(),
    });
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'cleared' });
    // Resumed and started again, the response is not taken as lost.
    await b.engine.resume(ADMIN);
    await b.restart();
    await b.engine.start();
    expect(typesOf(b.journalPath)).not.toContain('lost');
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'cleared' });
  });

  test('held by a file that names no one is written without who asked it', async () => {
    const { b } = withFirewall();
    writeFileSync(b.stopPath, '');
    await b.engine.start();
    const entry = entriesOf(b.journalPath).at(-1);
    expect(entry).toMatchObject({ type: 'stopped', askedAt: new Date(b.clock.now).toISOString() });
    expect(entry).not.toHaveProperty('by');
    expect(b.log).toContain('wrote the stop its file holds to the journal, the file naming no one');
    await b.restart();
    expect(await b.engine.status()).toMatchObject({ status: { stopped: true, problem: null } });
    expect((await b.engine.resume(ADMIN)).ok).toBe(true);
  });

  test('asked while the firewall is read clears the responses in force, and loses none', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    let release: () => void = () => {};
    let reading: () => void = () => {};
    const read = new Promise<void>((resolve) => {
      reading = resolve;
    });
    firewall.readHold = () =>
      new Promise<void>((resolve) => {
        firewall.readHold = null;
        release = resolve;
        reading();
      });
    const ticked = b.engine.tick();
    await read;
    const stopped = b.engine.stop(ADMIN);
    release();
    await ticked;
    expect(await stopped).toMatchObject({ ok: true });
    expect(firewall.blocks).toEqual([]);
    expect(typesOf(b.journalPath)).toEqual([
      'opened',
      'requested',
      'approved',
      'applied',
      'stopped',
      'undone',
    ]);
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'cleared' });
  });

  test('removes every block, those no response accounts for as well', async () => {
    const { b, firewall } = withFirewall();
    firewall.blocks.push({ address: '203.0.113.9', id: null, endsAt: null });
    expect(await b.engine.stop(ADMIN)).toMatchObject({ ok: true });
    expect(firewall.blocks).toEqual([]);
  });

  test('whose table is read back changed once its blocks are removed says the stop is not done', async () => {
    const { b, firewall } = withFirewall();
    const changed =
      'the table inet nullrivet_response is not as root makes it: it holds a chain extra it should not';
    firewall.problem = changed;
    expect(await b.engine.stop(ADMIN)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`the firewall was read back, and ${changed}`),
    });
    // A table that does not exist holds no block.
    firewall.problem = 'the table inet nullrivet_response does not exist';
    firewall.missing = true;
    expect(await b.engine.stop(ADMIN)).toMatchObject({ ok: true });
  });

  test('whose table holds an element it cannot remove says the stop is not done', async () => {
    const { b, firewall } = withFirewall();
    firewall.others = 1;
    expect(await b.engine.stop(ADMIN)).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        'stopped, and the responses could not be read back undone: firewall.block_ip: the table still holds 1 elements',
      ),
    });
  });

  test('whose firewall cannot be read once its blocks are removed says the stop is not done', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    firewall.readHold = async () => {
      firewall.readHold = null;
      firewall.failure = 'nft: Operation not permitted';
    };
    expect(await b.engine.stop(ADMIN)).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        'the firewall could not be read back once the blocks were removed: nft: Operation not permitted',
      ),
    });
    expect(b.log).not.toContain(
      'removed every block for the stop, and read the firewall back holding none',
    );
  });

  test('that cannot read the firewall back says so', async () => {
    const { b, firewall } = withFirewall();
    firewall.failure = 'nft: Operation not permitted';
    expect(await b.engine.stop(ADMIN)).toMatchObject({
      ok: false,
      error: expect.stringContaining('stopped, and the responses could not be read back undone'),
    });
    expect(await b.engine.status()).toMatchObject({ status: { stopped: true } });
  });
});

describe.if(process.platform === 'linux')('a block in force', () => {
  test('is not ended by the system clock set forward or back', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    for (const step of [7_200_000, -7_200_000]) {
      b.clock.step = step;
      b.clock.now += 60_000;
      await b.engine.tick();
      expect(firewall.blocks).toHaveLength(1);
      expect(await b.engine.status()).toMatchObject({
        status: { active: 1, clock: expect.stringContaining('the system clock is 7200 seconds') },
      });
    }
    expect(typesOf(b.journalPath).at(-1)).toBe('applied');
  });

  test('under a broken journal is read, and neither removed nor written', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.approve(ADMIN, asked.id as string);
    await b.engine.close();
    writeFileSync(
      b.journalPath,
      readFileSync(b.journalPath, 'utf8').replace('"seconds":900', '"seconds":60'),
    );
    const before = readFileSync(b.journalPath, 'utf8');
    await b.restart();
    await b.engine.start();
    expect(firewall.blocks).toHaveLength(1);
    expect(readFileSync(b.journalPath, 'utf8')).toBe(before);
    expect(await b.engine.status()).toMatchObject({
      status: {
        problem: expect.stringContaining('line 3'),
        firewall: expect.stringContaining('it names no response of the journal at this address'),
      },
    });
    // The stop still removes it.
    expect(await b.engine.stop(ADMIN)).toMatchObject({ ok: true });
    expect(firewall.blocks).toEqual([]);
  });
});

describe.if(process.platform === 'linux')('a journal of another adapter', () => {
  test('of the dry run is not taken by the nftables adapter, nor one of nftables by the dry run', async () => {
    const b = setUp();
    await b.engine.request(CLIENT, request());
    await b.restart(undefined, new MemoryFirewall(() => b.clock.now));
    expect(await b.engine.status()).toMatchObject({
      status: {
        problem: expect.stringContaining(
          'the journal was written with the dry-run adapter, and the broker runs the nftables adapter',
        ),
      },
    });
    expect(await b.engine.request(CLIENT, request({}, evidence({ flow: '2' })))).toMatchObject({
      refusal: 'journal',
    });
  });

  test('of nftables is not taken by the dry run, which cannot read its blocks back', async () => {
    const { b } = withFirewall();
    await b.restart(undefined, new DryRunAdapter(() => {}));
    expect(await b.engine.status()).toMatchObject({
      status: {
        problem: expect.stringContaining(
          'the journal was written with the nftables adapter, and the broker runs the dry-run adapter',
        ),
      },
    });
  });
});

describe.if(process.platform === 'linux')('a question of the state of a request', () => {
  test('is answered from what the broker holds, and never taken as a request', async () => {
    const b = setUp();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    const question = (id: unknown, extra = {}) => ({ v: 1, type: 'state', id, ...extra });
    expect(b.engine.state(CLIENT, question(asked.id))).toEqual({
      v: 1,
      id: asked.id as string,
      state: 'pending',
      expiresAt: expect.any(String),
    });
    const unknown = randomUUID();
    expect(b.engine.state(CLIENT, question(unknown))).toEqual({
      v: 1,
      id: unknown,
      state: 'refused',
      refusal: 'not-known',
    });
    // Another client's request is not told.
    expect(b.engine.state({ uid: 1002, user: 'other' }, question(asked.id))).toMatchObject({
      refusal: 'not-known',
    });
    expect(b.engine.state(CLIENT, question(asked.id, { address: '203.0.113.9' }))).toMatchObject({
      refusal: 'malformed',
    });
    expect(b.engine.state(CLIENT, question('a'))).toMatchObject({ refusal: 'malformed' });
    expect(typesOf(b.journalPath)).toEqual(['opened', 'requested']);
  });

  test('to a broker on a new journal is not known, and adds no request', async () => {
    const b = setUp();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    await b.engine.close();
    rmSync(b.journalPath);
    await b.restart();
    expect(b.engine.state(CLIENT, { v: 1, type: 'state', id: asked.id })).toMatchObject({
      refusal: 'not-known',
    });
    expect(typesOf(b.journalPath)).toEqual(['opened']);
  });
});

describe.if(process.platform === 'linux')('a broker closing', () => {
  test('ends the operation under way, and begins none of those waiting', async () => {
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
    const closed = b.engine.close();
    held.release();
    expect(await underWay).toMatchObject({ request: { state: 'applied' } });
    expect(await queued).toEqual({
      v: 1,
      ok: false,
      refusal: 'busy',
      error: 'the broker is stopping',
    });
    await closed;
    expect((b.adapter as MemoryFirewall).blocks.map((block) => block.address)).toEqual([
      '203.0.113.8',
    ]);
  });
});

describe.if(process.platform === 'linux')('a reading that throws', () => {
  test('keeps the broker from approving a response of its action until a reading succeeds', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    await b.engine.request(CLIENT, asked);
    const busy = firewall.busy.bind(firewall);
    firewall.busy = () => {
      throw new Error('the state of the adapter could not be read');
    };
    const why =
      'the responses of firewall.block_ip could not be read back: the state of the adapter could not be read';
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      ok: false,
      refusal: 'firewall',
      error: why,
    });
    expect(await b.engine.status()).toMatchObject({ ok: true, status: { firewall: why } });
    expect(firewall.blocks).toEqual([]);
    firewall.busy = busy;
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      ok: true,
      request: { state: 'applied' },
    });
    expect(await b.engine.status()).toMatchObject({ ok: true, status: { firewall: null } });
  });
});
