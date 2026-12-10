import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { OutcomeUnknown } from '../../src/response/adapters/adapter.ts';
import type { AdminAnswer, PendingView } from '../../src/response/engine.ts';
import {
  ADMIN,
  automaticOf,
  automaticPolicy,
  CLIENT,
  evidence,
  MemoryFirewall,
  request,
  shadowPolicy,
  stranger,
  T0,
} from './fixtures.ts';
import { cutAfter, entriesOf, setUp, silentAdapter, tearDown, typesOf } from './harness.ts';

afterEach(tearDown);

const withFirewall = (policy = automaticPolicy()) => {
  const b = setUp({ policy, adapter: (now) => new MemoryFirewall(now) });
  return { b, firewall: b.adapter as MemoryFirewall };
};

const pendingOf = (answer: AdminAnswer): PendingView[] => (answer.ok ? (answer.pending ?? []) : []);

describe.if(process.platform === 'linux')('the automatic mode', () => {
  test('approves and carries out what its policy allows, with the policy in place of an administrator', async () => {
    const { b, firewall } = withFirewall();
    const asked = automaticOf();
    expect(await b.engine.request(CLIENT, asked)).toEqual({
      v: 1,
      id: asked.id as string,
      state: 'applied',
      endsAt: new Date(b.clock.now + 900_000).toISOString(),
      authorization: 'automatic',
    });
    expect(firewall.blocks).toHaveLength(1);
    expect(typesOf(b.journalPath)).toEqual(['opened', 'requested', 'approved', 'applied']);
    const approved = entriesOf(b.journalPath)[2] as Record<string, unknown>;
    expect(approved.authorization).toEqual({
      mode: 'automatic',
      policyHash: automaticPolicy().hash,
      issuer: 'suricata-vm01',
      rule: '1000001:1',
    });
    // Never written as the approval of an administrator.
    expect(approved).not.toHaveProperty('by');
    expect(await b.engine.active()).toMatchObject({
      active: {
        responses: [
          {
            id: asked.id,
            approvedBy: null,
            authorization: { mode: 'automatic', issuer: 'suricata-vm01', rule: '1000001:1' },
          },
        ],
      },
    });
    expect(await b.engine.status()).toMatchObject({
      status: {
        automatic: {
          modes: { 'firewall.block_ip': 'automatic' },
          tripped: null,
          lastHour: 1,
          active: 1,
          failuresInARow: { 'firewall.block_ip': 0 },
        },
      },
    });
  });

  test('leaves the request of a client that asks for an administrator pending, as the narrower mode', async () => {
    const { b, firewall } = withFirewall();
    const asked = request();
    expect((await b.engine.request(CLIENT, asked)).state).toBe('pending');
    expect(firewall.blocks).toEqual([]);
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'client' }]);
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      request: { state: 'applied' },
    });
    expect(entriesOf(b.journalPath).find((entry) => entry.type === 'approved')).toMatchObject({
      by: ADMIN,
    });
  });

  test('leaves a request its policy declines pending for an administrator, with why', async () => {
    const { b, firewall } = withFirewall();
    // A detection the issuer lists, and the automatic policy does not.
    const asked = automaticOf('203.0.113.77', { rule: '1000002:1' });
    const answer = await b.engine.request(CLIENT, asked);
    expect(answer).toMatchObject({ state: 'pending' });
    expect(answer).not.toHaveProperty('authorization');
    expect(firewall.blocks).toEqual([]);
    expect(entriesOf(b.journalPath).at(-1)).toMatchObject({
      type: 'automatic-declined',
      id: asked.id,
      reason: 'detection',
      policyHash: automaticPolicy().hash,
    });
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'detection' }]);
    // An administrator may approve what the automatic policy may not.
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      request: { state: 'applied' },
    });
  });

  test('refuses a request its policy declines when its fallback is to refuse', async () => {
    const { b } = withFirewall(automaticPolicy({ fallback: 'refuse' }));
    expect(
      await b.engine.request(CLIENT, automaticOf('203.0.113.77', { rule: '1000002:1' })),
    ).toMatchObject({ state: 'refused', refusal: 'automatic' });
    expect(typesOf(b.journalPath)).toEqual(['opened']);
    // A client that asks for an administrator is not refused by the automatic fallback.
    expect((await b.engine.request(CLIENT, request())).state).toBe('pending');
  });

  test.each([
    ['a severity below its own', { minSeverity: 'critical' }, {}, {}, 'severity'],
    ['evidence older than it takes', { maxEventAgeSeconds: 30 }, {}, {}, 'stale'],
    ['a response longer than its own', { maxSeconds: 300 }, {}, {}, 'seconds'],
    ['a range only an administrator may block', {}, {}, { address: '203.0.113.200' }, 'protected'],
  ])('declines %s', async (_name, automatic, claims, over, reason) => {
    const { b, firewall } = withFirewall(automaticPolicy(automatic));
    const address = (over as { address?: string }).address ?? '203.0.113.77';
    expect((await b.engine.request(CLIENT, automaticOf(address, claims))).state).toBe('pending');
    expect(firewall.blocks).toEqual([]);
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: reason }]);
  });

  test('never renews a block: an address that had a response in the last day waits for an administrator', async () => {
    const policy = automaticPolicy(
      {},
      { cooldownSeconds: 0, maxBlockedSecondsPerAddressPerDay: 7200 },
    );
    const { b, firewall } = withFirewall(policy);
    const first = automaticOf('203.0.113.77', {}, { seconds: 300 });
    expect((await b.engine.request(CLIENT, first)).state).toBe('applied');
    // Ended, and observed again.
    b.clock.now += 400_000;
    const observedAt = new Date(b.clock.now - 10_000).toISOString();
    expect(
      (
        await b.engine.request(
          CLIENT,
          automaticOf('203.0.113.77', { observedAt }, { seconds: 300 }),
        )
      ).state,
    ).toBe('pending');
    expect(firewall.blocks).toEqual([]);
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'renewal' }]);
  });

  test('counts a long response against a renewal until a day after it ended, not after it was approved', async () => {
    const policy = automaticPolicy(
      {},
      { cooldownSeconds: 0, maxBlockedSecondsPerAddressPerDay: 7200 },
    );
    const { b } = withFirewall(policy);
    const long = request({ seconds: 1800 });
    await b.engine.request(CLIENT, long);
    expect(await b.engine.approve(ADMIN, long.id as string)).toMatchObject({
      request: { state: 'applied' },
    });
    const again = async (): Promise<string> => {
      const observedAt = new Date(b.clock.now - 10_000).toISOString();
      const asked = automaticOf('203.0.113.77', { observedAt }, { seconds: 300 });
      return (await b.engine.request(CLIENT, asked)).state;
    };
    // Ten minutes past a day after its approval: it ended 20 minutes later than that.
    b.clock.now += 86_400_000 + 600_000;
    expect(await again()).toBe('pending');
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'renewal' }]);
    // A day after it ended.
    b.clock.now += 1_260_000;
    expect(await again()).toBe('applied');
  });

  test('counts its own approvals against its hourly limit, apart from those of administrators', async () => {
    const { b, firewall } = withFirewall(automaticPolicy({ perHour: 2 }));
    // One an administrator approved spends none of the automatic policy's.
    const byAdmin = request(
      { address: '203.0.113.9' },
      evidence({ address: '203.0.113.9', flow: '9' }),
    );
    await b.engine.request(CLIENT, byAdmin);
    await b.engine.approve(ADMIN, byAdmin.id as string);
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.1'))).state).toBe('applied');
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.2'))).state).toBe('applied');
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.3'))).state).toBe('pending');
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'hourly' }]);
    expect(firewall.blocks).toHaveLength(3);
  });

  test('counts its own responses in force against its limit', async () => {
    const { b } = withFirewall(automaticPolicy({ maxActive: 1 }));
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.1'))).state).toBe('applied');
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.2'))).state).toBe('pending');
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'max-active' }]);
  });

  test("declines once the action's responses in force fill its own limit, whoever approved them", async () => {
    const { b } = withFirewall(automaticPolicy({ maxActive: 1 }, { maxActive: 1 }));
    const byAdmin = request(
      { address: '203.0.113.9' },
      evidence({ address: '203.0.113.9', flow: '9' }),
    );
    await b.engine.request(CLIENT, byAdmin);
    await b.engine.approve(ADMIN, byAdmin.id as string);
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.1'))).state).toBe('pending');
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'max-active' }]);
  });
});

describe.if(process.platform === 'linux')('the breaker', () => {
  test('trips on more requests than its window takes, and holds across restarts until an administrator rearms it', async () => {
    const policy = automaticPolicy({
      breaker: { maxRequests: 2, windowSeconds: 600, maxFailures: 2 },
    });
    const { b, firewall } = withFirewall(policy);
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.1'))).state).toBe('applied');
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.2'))).state).toBe('applied');
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.3'))).state).toBe('pending');
    expect(entriesOf(b.journalPath).find((entry) => entry.type === 'tripped')).toEqual(
      expect.objectContaining({ why: 'more than 2 requests in 600 seconds' }),
    );
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.4'))).state).toBe('pending');
    expect(pendingOf(await b.engine.pending()).map((pending) => pending.declined)).toEqual([
      'volume',
      'breaker',
    ]);
    await b.restart(policy);
    expect(await b.engine.status()).toMatchObject({
      status: { automatic: { tripped: expect.stringContaining('more than 2 requests') } },
    });
    // Past its window, the breaker still holds.
    b.clock.now += 700_000;
    const observedAt = new Date(b.clock.now - 10_000).toISOString();
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.5', { observedAt }))).state).toBe(
      'pending',
    );
    expect(await b.engine.rearm(ADMIN)).toMatchObject({
      ok: true,
      status: { automatic: { tripped: null } },
    });
    expect(entriesOf(b.journalPath).at(-1)).toMatchObject({ type: 'rearmed', by: ADMIN });
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.6', { observedAt }))).state).toBe(
      'applied',
    );
    expect(firewall.blocks).toHaveLength(3);
  });

  test('trips on responses it approved that fail in a row', async () => {
    const { b, firewall } = withFirewall();
    firewall.blockFailure = 'nft: Could not process rule';
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.1'))).state).toBe('failed');
    expect(await b.engine.status()).toMatchObject({
      status: { automatic: { tripped: null, failuresInARow: { 'firewall.block_ip': 1 } } },
    });
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.2'))).state).toBe('failed');
    expect(await b.engine.status()).toMatchObject({
      status: {
        automatic: {
          tripped: expect.stringContaining(
            '2 responses of firewall.block_ip the automatic policy approved failed in a row',
          ),
        },
      },
    });
    firewall.blockFailure = null;
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.3'))).state).toBe('pending');
    expect(pendingOf(await b.engine.pending())).toMatchObject([{ declined: 'breaker' }]);
  });

  test('trips on failures in a row whose trip the broker ended before writing', async () => {
    const policy = automaticPolicy();
    const { b, firewall } = withFirewall(policy);
    firewall.blockFailure = 'nft: Could not process rule';
    await b.engine.request(CLIENT, automaticOf('203.0.113.1'));
    await b.engine.request(CLIENT, automaticOf('203.0.113.2'));
    await b.engine.close();
    const lines = readFileSync(b.journalPath, 'utf8').trimEnd().split('\n');
    const trip = lines.findIndex((line) => JSON.parse(line).type === 'tripped');
    writeFileSync(b.journalPath, `${lines.slice(0, trip).join('\n')}\n`);
    firewall.blockFailure = null;
    await b.restart(policy);
    await b.engine.start();
    expect(await b.engine.status()).toMatchObject({
      status: { automatic: { tripped: expect.stringContaining('failed in a row') } },
    });
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.3'))).state).toBe('pending');
  });

  test('trips on a response whose outcome is not known', async () => {
    const b = setUp({ policy: automaticPolicy(), adapter: silentAdapter });
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.1'))).state).toBe('unknown');
    expect(await b.engine.status()).toMatchObject({
      status: { automatic: { tripped: expect.stringContaining('was not known') } },
    });
  });

  test('trips on an adapter that did not answer in time, once the reading settled the response failed', async () => {
    // The adapter killed its nft, which ended: the reading finds no block, and fails the response.
    const { b, firewall } = withFirewall();
    firewall.hold = async () => {
      throw new OutcomeUnknown('nft did not end in 10 seconds, and was killed');
    };
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.1'))).state).toBe('failed');
    expect(await b.engine.status()).toMatchObject({
      status: {
        automatic: {
          tripped: expect.stringContaining('the outcome of the automatic response'),
          failuresInARow: { 'firewall.block_ip': 1 },
        },
      },
    });
  });

  test('writes the trip of an outcome not known before the reading writes the outcome', async () => {
    const policy = automaticPolicy();
    const { b, firewall } = withFirewall(policy);
    firewall.hold = async () => {
      throw new OutcomeUnknown('nft did not end in 10 seconds, and was killed');
    };
    await b.engine.request(CLIENT, automaticOf('203.0.113.1'));
    expect(typesOf(b.journalPath).slice(-3)).toEqual(['approved', 'tripped', 'failed']);
    // A broker that ended once the outcome was written finds the trip when it starts again.
    await b.engine.close();
    cutAfter(b.journalPath, 'failed');
    firewall.hold = null;
    await b.restart(policy);
    await b.engine.start();
    expect(await b.engine.status()).toMatchObject({
      status: { automatic: { tripped: expect.stringContaining('was not known') } },
    });
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.2'))).state).toBe('pending');
  });

  test('tripped by an administrator holds at once, over the requests already waiting', async () => {
    const { b, firewall } = withFirewall();
    let release: () => void = () => {};
    const reading = new Promise<void>((started) => {
      firewall.readHold = () =>
        new Promise<void>((resolve) => {
          release = resolve;
          started();
        });
    });
    const asked = ['203.0.113.1', '203.0.113.2', '203.0.113.3'].map((address) =>
      b.engine.request(CLIENT, automaticOf(address)),
    );
    // The first request reads the firewall, the others wait behind it.
    await reading;
    const tripped = b.engine.trip(ADMIN);
    firewall.readHold = null;
    release();
    expect((await Promise.all(asked)).map((answer) => answer.state)).toEqual([
      'pending',
      'pending',
      'pending',
    ]);
    expect(await tripped).toMatchObject({ ok: true });
    expect(firewall.blocks).toEqual([]);
    expect(pendingOf(await b.engine.pending()).map((request) => request.declined)).toEqual([
      'breaker',
      'breaker',
      'breaker',
    ]);
    expect(typesOf(b.journalPath).filter((type) => type === 'tripped')).toHaveLength(1);
  });

  test('tripped after a rearm was asked holds over that rearm', async () => {
    const { b } = withFirewall();
    await b.engine.trip(ADMIN);
    const rearming = b.engine.rearm(ADMIN);
    const tripping = b.engine.trip(ADMIN);
    expect(await rearming).toMatchObject({
      ok: false,
      error: expect.stringContaining('a trip was asked after this rearm'),
    });
    expect(await tripping).toMatchObject({ ok: true });
    expect((await b.engine.request(CLIENT, automaticOf())).state).toBe('pending');
    expect(typesOf(b.journalPath)).not.toContain('rearmed');
    expect(await b.engine.rearm(ADMIN)).toMatchObject({
      ok: true,
      status: { automatic: { tripped: null } },
    });
  });

  test('tripped by an administrator suspends the automatic approvals, and leaves those of administrators', async () => {
    const { b } = withFirewall();
    expect(await b.engine.trip(ADMIN)).toMatchObject({
      ok: true,
      status: {
        automatic: { tripped: expect.stringMatching(/^an administrator's trip, at .+, by root$/) },
      },
    });
    expect(entriesOf(b.journalPath).at(-1)).toMatchObject({ type: 'tripped', by: ADMIN });
    const asked = automaticOf();
    expect((await b.engine.request(CLIENT, asked)).state).toBe('pending');
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      request: { state: 'applied' },
    });
  });

  test('is not tripped by a resume with no stop', async () => {
    const { b } = withFirewall();
    expect(await b.engine.resume(ADMIN)).toMatchObject({ ok: true });
    expect(await b.engine.status()).toMatchObject({ status: { automatic: { tripped: null } } });
    expect((await b.engine.request(CLIENT, automaticOf())).state).toBe('applied');
  });

  test('is tripped by the emergency stop, which a resume does not rearm', async () => {
    const { b } = withFirewall();
    await b.engine.stop(ADMIN);
    expect(await b.engine.rearm(ADMIN)).toMatchObject({ ok: false, refusal: 'stopped' });
    await b.engine.resume(ADMIN);
    expect(await b.engine.status()).toMatchObject({
      status: { automatic: { tripped: expect.stringContaining('the emergency stop') } },
    });
    expect((await b.engine.request(CLIENT, automaticOf())).state).toBe('pending');
    await b.engine.rearm(ADMIN);
    const observedAt = new Date(b.clock.now).toISOString();
    expect((await b.engine.request(CLIENT, automaticOf('203.0.113.2', { observedAt }))).state).toBe(
      'applied',
    );
  });
});

describe.if(process.platform === 'linux')('the shadow', () => {
  test('evaluates a request as the automatic mode would, writes it before the request waits, and approves nothing', async () => {
    const policy = shadowPolicy();
    const { b, firewall } = withFirewall(policy);
    const asked = automaticOf();
    // The client is answered as with no shadow: its evaluation is not the model's to read.
    expect(await b.engine.request(CLIENT, asked)).toEqual({
      v: 1,
      id: asked.id as string,
      state: 'pending',
      expiresAt: new Date(T0 + 900_000).toISOString(),
    });
    expect(firewall.blocks).toEqual([]);
    expect(typesOf(b.journalPath)).toEqual(['opened', 'requested', 'shadow-evaluated']);
    expect(entriesOf(b.journalPath).at(-1)).toMatchObject({
      id: asked.id,
      eligible: true,
      reason: 'policy-satisfied',
      policyHash: policy.hash,
    });
    // Nor is it shown to an administrator before the decision.
    const [pending] = pendingOf(await b.engine.pending());
    expect(JSON.stringify(pending)).not.toMatch(/eligible|policy-satisfied|declined|shadow/);
    expect(await b.engine.shadow()).toMatchObject({
      shadow: { policies: [{ policyHash: policy.hash, pending: 1, divergent: [] }] },
    });
    expect(await b.engine.status()).toMatchObject({
      status: { automatic: { modes: { 'firewall.block_ip': 'shadow' }, lastHour: 0 } },
    });
  });

  test('evaluates the requests of clients that ask for an administrator as well', async () => {
    const { b } = withFirewall(shadowPolicy());
    await b.engine.request(CLIENT, request());
    expect(entriesOf(b.journalPath).at(-1)).toMatchObject({
      type: 'shadow-evaluated',
      eligible: true,
    });
  });

  test('is measured against the decisions of administrators once they are made', async () => {
    const { b } = withFirewall(shadowPolicy());
    const startedAt = new Date(b.clock.now).toISOString();
    const eligibleDenied = automaticOf('203.0.113.1');
    const declinedApproved = automaticOf('203.0.113.2', { rule: '1000002:1' });
    const agreed = automaticOf('203.0.113.3');
    const lapsed = automaticOf('203.0.113.4');
    for (const asked of [eligibleDenied, declinedApproved, agreed, lapsed]) {
      await b.engine.request(CLIENT, asked);
    }
    await b.engine.deny(ADMIN, eligibleDenied.id as string);
    await b.engine.approve(ADMIN, declinedApproved.id as string);
    await b.engine.approve(ADMIN, agreed.id as string);
    // A revert by another administrator leaves who approved it.
    await b.engine.revert({ uid: 1002, user: 'alice' }, declinedApproved.id as string);
    b.clock.now = T0 + 901_000;
    expect(await b.engine.shadow()).toMatchObject({
      shadow: {
        tripped: null,
        policies: [
          {
            current: true,
            first: startedAt,
            last: startedAt,
            agreed: 1,
            eligibleDenied: 1,
            declinedApproved: 1,
            lapsed: 1,
            pending: 0,
            divergent: [
              {
                id: eligibleDenied.id,
                eligible: true,
                reason: 'policy-satisfied',
                decision: 'denied',
                by: 'root',
              },
              {
                id: declinedApproved.id,
                eligible: false,
                reason: 'detection',
                decision: 'approved',
                by: 'root',
              },
            ],
          },
        ],
      },
    });
  });

  test('measures each version of its policy apart, the one in force first', async () => {
    const before = shadowPolicy();
    const { b } = withFirewall(before);
    const startedAt = new Date(b.clock.now).toISOString();
    const first = automaticOf('203.0.113.1');
    await b.engine.request(CLIENT, first);
    await b.engine.deny(ADMIN, first.id as string);
    // Changed, and the broker restarted on it: another policy, of another hash.
    const after = shadowPolicy({ perHour: 9 });
    await b.restart(after);
    b.clock.now += 60_000;
    const second = automaticOf('203.0.113.2', {
      observedAt: new Date(b.clock.now - 10_000).toISOString(),
    });
    await b.engine.request(CLIENT, second);
    await b.engine.deny(ADMIN, second.id as string);
    expect(await b.engine.shadow()).toMatchObject({
      shadow: {
        policies: [
          {
            policyHash: after.hash,
            current: true,
            first: new Date(b.clock.now).toISOString(),
            eligibleDenied: 1,
            divergent: [{ id: second.id }],
          },
          {
            policyHash: before.hash,
            current: false,
            first: startedAt,
            last: startedAt,
            eligibleDenied: 1,
            divergent: [{ id: first.id }],
          },
        ],
      },
    });
  });

  test('reads the firewall for no request it refuses', async () => {
    const { b, firewall } = withFirewall(shadowPolicy());
    let reads = 0;
    firewall.readHold = async () => {
      reads += 1;
    };
    for (let one = 0; one < 3; one += 1) {
      const forged = request({ mode: 'automatic' }, evidence({}, stranger.privateKey));
      expect(await b.engine.request(CLIENT, forged)).toMatchObject({ refusal: 'signature' });
    }
    expect(reads).toBe(0);
    expect((await b.engine.request(CLIENT, automaticOf())).state).toBe('pending');
    expect(reads).toBe(1);
  });

  test('counts a request it held eligible against a renewal until a day after the end it would have had', async () => {
    const { b } = withFirewall(
      shadowPolicy({}, { cooldownSeconds: 0, maxBlockedSecondsPerAddressPerDay: 7200 }),
    );
    const first = automaticOf('203.0.113.77');
    await b.engine.request(CLIENT, first);
    await b.engine.deny(ADMIN, first.id as string);
    // Denied a day and five minutes ago, past the horizon of its denial: its response of 900
    // seconds would have ended ten minutes later than that.
    b.clock.now += 86_400_000 + 300_000;
    const observedAt = new Date(b.clock.now - 10_000).toISOString();
    await b.engine.request(CLIENT, automaticOf('203.0.113.77', { observedAt }));
    expect(
      entriesOf(b.journalPath)
        .filter((entry) => entry.type === 'shadow-evaluated')
        .map((entry) => entry.reason),
    ).toEqual(['policy-satisfied', 'renewal']);
  });

  test('counts its evaluations apart, and spends none of the capacity of approvals', async () => {
    const { b, firewall } = withFirewall(shadowPolicy({ perHour: 2, maxActive: 2 }));
    const asked = ['203.0.113.1', '203.0.113.2', '203.0.113.3'].map((address) =>
      automaticOf(address),
    );
    for (const one of asked) await b.engine.request(CLIENT, one);
    expect(
      entriesOf(b.journalPath)
        .filter((entry) => entry.type === 'shadow-evaluated')
        .map((entry) => entry.reason),
    ).toEqual(['policy-satisfied', 'policy-satisfied', 'hourly']);
    // Each is approved as the action allows, whatever the shadow held of it.
    for (const one of asked) {
      expect(await b.engine.approve(ADMIN, one.id as string)).toMatchObject({
        request: { state: 'applied' },
      });
    }
    expect(firewall.blocks).toHaveLength(3);
  });

  test('evaluates with the breaker it would have tripped, which trips nothing', async () => {
    const policy = shadowPolicy({
      breaker: { maxRequests: 1, windowSeconds: 600, maxFailures: 2 },
    });
    const { b } = withFirewall(policy);
    for (const address of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) {
      await b.engine.request(CLIENT, automaticOf(address));
    }
    expect(
      entriesOf(b.journalPath)
        .filter((entry) => entry.type === 'shadow-evaluated')
        .map((entry) => entry.reason),
    ).toEqual(['policy-satisfied', 'volume', 'breaker']);
    expect(typesOf(b.journalPath)).not.toContain('tripped');
    expect(await b.engine.status()).toMatchObject({ status: { automatic: { tripped: null } } });
    // The trip is of the shadow of blocks, apart from the breaker every shadow shares.
    const tripped = {
      shadow: {
        tripped: null,
        policies: [
          {
            action: 'firewall.block_ip',
            tripped: expect.stringContaining('more requests of firewall.block_ip than it takes'),
          },
        ],
      },
    };
    expect(await b.engine.shadow()).toMatchObject(tripped);
    await b.restart(policy);
    expect(await b.engine.shadow()).toMatchObject(tripped);
    await b.engine.rearm(ADMIN);
    expect(await b.engine.shadow()).toMatchObject({
      shadow: { tripped: null, policies: [{ tripped: null }] },
    });
  });

  test('measures no action the policy in force gives no shadow, and keeps those it evaluated before', async () => {
    const { b } = withFirewall(automaticPolicy());
    expect(await b.engine.shadow()).toMatchObject({
      ok: true,
      shadow: { tripped: null, policies: [] },
    });
    const shadowed = shadowPolicy();
    await b.restart(shadowed);
    await b.engine.request(CLIENT, automaticOf());
    await b.restart(automaticPolicy());
    expect(await b.engine.shadow()).toMatchObject({
      ok: true,
      shadow: {
        tripped: null,
        policies: [
          { action: 'firewall.block_ip', policyHash: shadowed.hash, current: false, pending: 1 },
        ],
      },
    });
  });

  test('of a request it held eligible leaves its approval checked again as any other', async () => {
    const { b } = withFirewall(shadowPolicy());
    const asked = automaticOf();
    await b.engine.request(CLIENT, asked);
    b.clock.now = T0 + 901_000;
    expect(await b.engine.approve(ADMIN, asked.id as string)).toMatchObject({
      ok: false,
      refusal: 'stale',
    });
  });
});
