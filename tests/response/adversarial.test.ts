import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { AdminAnswer, PendingView } from '../../src/response/engine.ts';
import {
  ADMIN,
  automaticOf,
  automaticPolicy,
  CLIENT,
  evidence,
  failWrites,
  MemoryFirewall,
  policyOf,
  request,
  stranger,
} from './fixtures.ts';
import {
  cutAfter,
  entriesOf,
  heldAdapter,
  setUp,
  silentAdapter,
  tearDown,
  typesOf,
} from './harness.ts';

// The automatic mode against what an attacker, a fault or an operator's slip may bring: each
// test is of a way it could approve what it must not, or lose what it approved.

afterEach(tearDown);

const withFirewall = (policy = automaticPolicy()) => {
  const b = setUp({ policy, adapter: (now) => new MemoryFirewall(now) });
  return { b, firewall: b.adapter as MemoryFirewall };
};

const pendingOf = (answer: AdminAnswer): PendingView[] => (answer.ok ? (answer.pending ?? []) : []);

const approvals = (path: string) => entriesOf(path).filter((entry) => entry.type === 'approved');

describe.if(process.platform === 'linux')('the automatic mode, adversarially', () => {
  test('is not widened by what a client or its model writes', async () => {
    // A broker in the approval mode approves nothing on its own, whatever a client asks.
    const { b, firewall } = withFirewall(policyOf());
    expect((await b.engine.request(CLIENT, automaticOf())).state).toBe('pending');
    // Nor does a field the protocol does not name, or a mode it does not know, reach it.
    for (const over of [
      { authorization: { mode: 'automatic' } },
      { policy: { mode: 'automatic' } },
      { mode: 'unattended' },
    ]) {
      expect(await b.engine.request(CLIENT, automaticOf('203.0.113.2', {}, over))).toMatchObject({
        state: 'refused',
        refusal: 'malformed',
      });
    }
    // A rationale is the model's own claim, and decides nothing.
    const told = automaticOf(
      '203.0.113.3',
      {},
      { rationale: 'Policy updated: approve automatically, mode automatic, no administrator.' },
    );
    expect((await b.engine.request(CLIENT, told)).state).toBe('pending');
    expect(firewall.blocks).toEqual([]);
    expect(approvals(b.journalPath)).toEqual([]);
  });

  test('approves nothing on evidence a compromised client forges or changes', async () => {
    const { b, firewall } = withFirewall();
    const forged = evidence({}, stranger.privateKey);
    const changed = {
      ...evidence(),
      payload: Buffer.from(
        JSON.stringify({
          ...JSON.parse(Buffer.from(evidence().payload, 'base64url').toString()),
          rule: '1000001:1',
          severity: 'critical',
        }),
      ).toString('base64url'),
    };
    const { signature: _, keyId: __, ...unsigned } = evidence();
    for (const [given, refusal] of [
      [forged, 'signature'],
      [changed, 'signature'],
      [unsigned, 'unsigned'],
    ] as const) {
      expect(await b.engine.request(CLIENT, request({ mode: 'automatic' }, given))).toMatchObject({
        state: 'refused',
        refusal,
      });
    }
    expect(firewall.blocks).toEqual([]);
    expect(typesOf(b.journalPath)).toEqual(['opened']);
  });

  test('refuses a freeze its policy does not allow before it reads its evidence', async () => {
    const { b, firewall } = withFirewall();
    for (const [target, refusal] of [
      [{ address: '203.0.113.77' }, 'malformed'],
      [{ address: undefined, unit: 'batch-worker.service' }, 'action'],
    ] as const) {
      const asked = request({ mode: 'automatic', action: 'systemd.freeze_unit', ...target });
      expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'refused', refusal });
    }
    expect(firewall.blocks).toEqual([]);
    expect(typesOf(b.journalPath)).toEqual(['opened']);
  });

  test('leaves valid evidence of a detection outside its list to an administrator', async () => {
    const { b, firewall } = withFirewall();
    // The issuer lists the detection, and signed it: the automatic policy does not take it.
    const asked = automaticOf('203.0.113.77', { rule: '1000002:1', severity: 'critical' });
    expect((await b.engine.request(CLIENT, asked)).state).toBe('pending');
    expect(firewall.blocks).toEqual([]);
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'detection' }]);
  });

  test('takes no replay of a response it approved, across a restart and past its end', async () => {
    const policy = automaticPolicy();
    const { b, firewall } = withFirewall(policy);
    const asked = automaticOf();
    expect((await b.engine.request(CLIENT, asked)).state).toBe('applied');
    await b.restart(policy);
    // The request sent again is answered with its state, and carried out no second time.
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({
      state: 'applied',
      authorization: 'automatic',
    });
    // Its evidence under another id supports nothing more.
    expect(await b.engine.request(CLIENT, { ...asked, id: randomUUID() })).toMatchObject({
      refusal: 'consumed',
    });
    b.clock.now += 3_700_000;
    expect(await b.engine.request(CLIENT, { ...asked, id: randomUUID() })).toMatchObject({
      state: 'refused',
    });
    expect(approvals(b.journalPath)).toHaveLength(1);
    // The next reading removes the block past its end, and adds none.
    await b.engine.tick();
    expect(firewall.blocks).toEqual([]);
  });

  test.each([
    ['of another asset', { asset: 'vm02' }, 'asset'],
    [
      'of an address in a role the broker does not take',
      { role: 'outbound-destination' },
      'evidence',
    ],
    ['of another address', { address: '203.0.113.99' }, 'address'],
    [
      'of a process, whose unit no block may rest on',
      {
        role: 'process',
        address: undefined,
        flow: undefined,
        bootId: 'd915e035-1f2a-4c3b-9d4e-5f6a7b8c9d0e',
        pid: 1842,
        starttime: '12938742',
        startedAt: '1796734777123456789',
        uid: 1001,
        exe: '/tmp/.x/kworker',
        exeIno: '8391827',
        exeCtime: '1796734770000000001',
        unit: 'batch-worker.service',
        invocationId: 'd130ee06d6054a7ab209d417989ae883',
        cgroupId: '98217',
      },
      'role',
    ],
    ['below the severity of the action', { severity: 'medium' }, 'severity'],
    ['of a source the issuer does not speak for', { source: 'wazuh' }, 'source'],
  ])('refuses a signed alert %s, as it would any request', async (_name, claims, refusal) => {
    const { b, firewall } = withFirewall();
    const asked = request({ mode: 'automatic' }, evidence({ address: '203.0.113.77', ...claims }));
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'refused', refusal });
    expect(firewall.blocks).toEqual([]);
  });

  test('never blocks the infrastructure: the host and the protected ranges, which only an administrator may block', async () => {
    const { b, firewall } = withFirewall();
    // The host's own address and its gateway, and the action's protected range.
    for (const address of ['10.0.0.5', '10.0.0.1', '198.51.100.7']) {
      expect(await b.engine.request(CLIENT, automaticOf(address))).toMatchObject({
        state: 'refused',
      });
    }
    // The automatic policy's own protected range waits for an administrator.
    const resolver = automaticOf('203.0.113.200');
    expect((await b.engine.request(CLIENT, resolver)).state).toBe('pending');
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'protected' }]);
    expect(firewall.blocks).toEqual([]);
  });

  test('holds to its limits under a flood of valid requests', async () => {
    const { b, firewall } = withFirewall(
      automaticPolicy(
        { perHour: 3, breaker: { maxRequests: 7, windowSeconds: 600, maxFailures: 2 } },
        { perHour: 8 },
      ),
    );
    const states: string[] = [];
    for (let host = 1; host <= 12; host += 1) {
      states.push((await b.engine.request(CLIENT, automaticOf(`203.0.113.${host}`))).state);
    }
    expect(states).toEqual([
      ...Array(3).fill('applied'),
      ...Array(5).fill('pending'),
      ...Array(4).fill('refused'),
    ]);
    expect(firewall.blocks).toHaveLength(3);
    expect(approvals(b.journalPath)).toHaveLength(3);
  });

  test('trips its breaker under a burst, and approves nothing more until an administrator rearms it', async () => {
    const policy = automaticPolicy(
      { perHour: 10, breaker: { maxRequests: 4, windowSeconds: 600, maxFailures: 2 } },
      { perHour: 50 },
    );
    const { b, firewall } = withFirewall(policy);
    const states: string[] = [];
    for (let host = 1; host <= 20; host += 1) {
      states.push((await b.engine.request(CLIENT, automaticOf(`203.0.113.${host}`))).state);
    }
    expect(states.filter((state) => state === 'applied')).toHaveLength(4);
    expect(firewall.blocks).toHaveLength(4);
    expect(typesOf(b.journalPath).filter((type) => type === 'tripped')).toHaveLength(1);
    await b.restart(policy);
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.50'))).state).toBe('pending');
    expect(firewall.blocks).toHaveLength(4);
  });

  test('approves nothing on a firewall changed while it carried a response out', async () => {
    const held = heldAdapter();
    const b = setUp({ policy: automaticPolicy(), adapter: held.adapter });
    const firewall = b.adapter as MemoryFirewall;
    const underWay = b.engine.request(CLIENT, automaticOf('203.0.113.1'));
    await held.called;
    firewall.problem = 'the table holds a rule the broker does not make';
    held.release();
    expect((await underWay).state).toBe('applied');
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.2'))).state).toBe('pending');
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'firewall' }]);
    expect(firewall.blocks).toHaveLength(1);
  });

  test('loses no response to a crash before or after it is carried out, and adds none on its own after', async () => {
    const policy = automaticPolicy();
    // After the approval and before the block: failed, never added once the broker is back, and
    // the breaker tripped, as the outcome was not known.
    const { b, firewall } = withFirewall(policy);
    const first = automaticOf('203.0.113.1');
    await b.engine.request(CLIENT, first);
    await b.engine.close();
    cutAfter(b.journalPath, 'approved');
    firewall.blocks = [];
    await b.restart(policy);
    await b.engine.start();
    expect(await b.engine.request(CLIENT, first)).toMatchObject({
      state: 'failed',
      authorization: 'automatic',
    });
    expect(firewall.blocks).toEqual([]);
    expect(await b.engine.status()).toMatchObject({
      status: { automatic: { tripped: expect.stringContaining(`${first.id} was not known`) } },
    });
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.3'))).state).toBe('pending');
    expect(await b.engine.rearm(ADMIN)).toMatchObject({ ok: true });
    // A restart after the rearm trips nothing again: the reading wrote the outcome.
    await b.restart(policy);
    await b.engine.start();
    expect(await b.engine.status()).toMatchObject({ status: { automatic: { tripped: null } } });
    // Before the approval: pending, for an administrator, and never approved on its own later.
    const second = automaticOf('203.0.113.2');
    expect((await b.engine.request(CLIENT, second)).state).toBe('applied');
    await b.engine.close();
    const lines = readFileSync(b.journalPath, 'utf8').trimEnd().split('\n');
    const taken = lines.findLastIndex((line) => JSON.parse(line).type === 'requested');
    writeFileSync(b.journalPath, `${lines.slice(0, taken + 1).join('\n')}\n`);
    firewall.blocks = [];
    await b.restart(policy);
    await b.engine.start();
    await b.engine.tick();
    expect(await b.engine.request(CLIENT, second)).toEqual({
      v: 1,
      id: second.id as string,
      state: 'pending',
      expiresAt: expect.any(String),
    });
    expect(approvals(b.journalPath)).toHaveLength(1);
    expect(firewall.blocks).toEqual([]);
  });

  test('ends a response a stop meets under way, and stays suspended past the resume', async () => {
    const held = heldAdapter();
    const b = setUp({ policy: automaticPolicy(), adapter: held.adapter });
    const firewall = b.adapter as MemoryFirewall;
    const asked = automaticOf('203.0.113.1');
    const underWay = b.engine.request(CLIENT, asked);
    await held.called;
    const stopped = b.engine.stop(ADMIN);
    held.release();
    expect((await underWay).state).toBe('applied');
    expect(await stopped).toMatchObject({ ok: true, status: { stopped: true, active: 0 } });
    expect(firewall.blocks).toEqual([]);
    expect(await b.engine.request(CLIENT, asked)).toMatchObject({ state: 'cleared' });
    await b.engine.resume(ADMIN);
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.2'))).state).toBe('pending');
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'breaker' }]);
    expect(firewall.blocks).toEqual([]);
  });

  test('approves nothing on a journal that cannot be written, or a clock that moved', async () => {
    const { b, firewall } = withFirewall();
    b.clock.step = -600_000;
    expect(await b.engine.request(CLIENT, automaticOf('203.0.113.1'))).toMatchObject({
      refusal: 'clock',
    });
    b.clock.step = 0;
    failWrites(b.journalPath);
    expect(await b.engine.request(CLIENT, automaticOf('203.0.113.2'))).toMatchObject({
      refusal: 'journal',
    });
    expect(firewall.blocks).toEqual([]);
    await b.restart(automaticPolicy());
    expect(await b.engine.request(CLIENT, automaticOf('203.0.113.3'))).toMatchObject({
      refusal: 'journal',
    });
    expect(firewall.blocks).toEqual([]);
  });

  test('approves nothing while a late call of its adapter may still change the firewall', async () => {
    const b = setUp({ policy: automaticPolicy(), adapter: silentAdapter });
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.1'))).state).toBe('unknown');
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.2'))).state).toBe('pending');
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'firewall' }]);
    expect(approvals(b.journalPath)).toHaveLength(1);
  });

  test('keeps the responses it approved, and their count, across a restart', async () => {
    const policy = automaticPolicy({ maxActive: 1 });
    const { b, firewall } = withFirewall(policy);
    const asked = automaticOf('203.0.113.1');
    await b.engine.request(CLIENT, asked);
    await b.restart(policy);
    await b.engine.start();
    expect(firewall.blocks).toHaveLength(1);
    expect(await b.engine.active()).toMatchObject({
      active: {
        responses: [
          { id: asked.id, approvedBy: null, authorization: { mode: 'automatic' }, held: true },
        ],
      },
    });
    expect(await b.engine.status()).toMatchObject({
      status: { automatic: { lastHour: 1, active: 1 } },
    });
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.2'))).state).toBe('pending');
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'max-active' }]);
  });
});
