import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Attestation } from '../../src/daemon/attestation.ts';
import type { DaemonRule } from '../../src/daemon/config.ts';
import {
  type FollowedRequest,
  MAX_FOLLOWED,
  type ResponseRecord,
  ResponseStage,
  type ResponseStageDeps,
} from '../../src/daemon/response.ts';
import type { BrokerOutcome } from '../../src/daemon/response-client.ts';
import type { InboundSourceClaims, ProcessClaims } from '../../src/response/evidence.ts';
import type { ProcessReader, UnitProperties, UnitReader } from '../../src/response/unit-state.ts';
import type { Proposal } from '../../src/tools/propose-response.ts';

const T0 = Date.parse('2026-12-07T13:00:00Z');

const rule = (id = 'suricata-alerts'): DaemonRule => ({
  id,
  source: 'suricata',
  preset: 'monitor',
  cwd: '/work',
  model: 'ollama/m',
  objective: 'o',
  batch: { events: 10, seconds: 60, bytes: 65_536 },
  dedupSeconds: 0,
  timeoutMs: 60_000,
  maxTokens: 10_000,
  vm: false,
  response: {
    mode: 'recommend',
    actions: {
      'firewall.block_ip': { maxSeconds: 1800, minSourceSeverity: 'high', maxEventAgeSeconds: 300 },
    },
  },
});

const attestation = (claims: Partial<InboundSourceClaims> = {}, keyId?: string): Attestation => ({
  payload: 'e30',
  ...(keyId === undefined ? {} : { keyId }),
  claims: {
    issuer: 'suricata-vm-prod-01',
    sensor: 'run-1',
    asset: 'vm-prod-01',
    source: 'suricata',
    severity: 'high',
    role: 'inbound-source',
    address: '203.0.113.77',
    rule: '2024897:3',
    flow: '1',
    observedAt: T0,
    ...claims,
  },
});

const proposal: Proposal = {
  action: 'firewall.block_ip',
  finding: 1,
  address: '203.0.113.77',
  seconds: 900,
  reason: 'SQL injection from this address.',
};

const setUp = (options: { maxConsumed?: number } = {}) => {
  let now = T0 + 60_000;
  const written: ResponseRecord[] = [];
  const stage = new ResponseStage(
    { asset: 'vm-prod-01', write: (record) => written.push(record), now: () => now, ...options },
    300_000,
  );
  // A rule of the recommend mode, whose decisions are recorded at once.
  const decide = (attested: Attestation[], given: Partial<Proposal> = {}, of = rule()) =>
    stage.propose({ ...proposal, ...given } as Proposal, {
      session: 's1',
      rule: of,
      attested,
    }) as ResponseRecord;
  return {
    stage,
    written,
    decide,
    setNow: (at: number) => {
      now = at;
    },
  };
};

describe('ResponseStage', () => {
  test('recommends a proposal an attestation supports, and records its evidence and the rationale', () => {
    const { decide, written, stage } = setUp();
    const record = decide([attestation({}, 'suricata-2026-12')]);
    expect(record).toEqual({
      v: 1,
      type: 'response',
      id: expect.any(String),
      session: 's1',
      rule: 'suricata-alerts',
      action: 'firewall.block_ip',
      address: '203.0.113.77',
      seconds: 900,
      finding: 1,
      decision: 'recommended',
      evidence: {
        issuer: 'suricata-vm-prod-01',
        sensor: 'run-1',
        flow: '1',
        rule: '2024897:3',
        source: 'suricata',
        severity: 'high',
        observedAt: '2026-12-07T13:00:00.000Z',
        keyId: 'suricata-2026-12',
      },
      rationale: 'SQL injection from this address.',
      at: '2026-12-07T13:01:00.000Z',
    });
    expect(written).toEqual([record]);
    expect(stage.stats()).toMatchObject({ recommended: 1, consumed: 1 });
  });

  test('refuses an address no attestation of the input gives, as a periodic task proposes', () => {
    const { decide } = setUp();
    expect(decide([attestation()], { address: '198.51.100.9' })).toMatchObject({
      decision: 'refused',
      refusal: 'not-attested',
    });
    const periodic = decide([]);
    expect(periodic).toMatchObject({ refusal: 'not-attested' });
    expect(periodic.evidence).toBeUndefined();
  });

  test('refuses an observation of another host, role, lesser severity, or out of its time', () => {
    const { decide, stage } = setUp();
    const cases: [Partial<InboundSourceClaims>, string][] = [
      [{ asset: 'vm-prod-02' }, 'asset'],
      // An attestation of another role, which a later version may give.
      [{ role: 'outbound-destination' as InboundSourceClaims['role'] }, 'role'],
      // The event's own severity: a batch whose floor is critical does not lift it.
      [{ severity: 'medium' }, 'severity'],
      [{ observedAt: T0 + 60_000 - 300_001 }, 'stale'],
      [{ observedAt: T0 + 60_000 + 60_001 }, 'ahead'],
    ];
    for (const [claims, refusal] of cases) {
      expect(decide([attestation(claims)])).toMatchObject({ decision: 'refused', refusal });
    }
    // Within the minute a clock may be ahead, and at the age the rule takes, it is supported.
    expect(decide([attestation({ observedAt: T0 + 60_000 + 60_000, flow: '2' })]).decision).toBe(
      'recommended',
    );
    expect(decide([attestation({ observedAt: T0 + 60_000 - 300_000, flow: '3' })]).decision).toBe(
      'recommended',
    );
    expect(stage.stats()).toMatchObject({
      recommended: 2,
      refused: { asset: 1, role: 1, severity: 1, stale: 1, ahead: 1, consumed: 0 },
    });
  });

  test('rests each response on one observation, whichever rule or session names it again', () => {
    const { decide } = setUp();
    expect(decide([attestation()]).decision).toBe('recommended');
    // The same flow of the same sensor run, in another rule's batch, under another sensor rule.
    expect(decide([attestation({ rule: '2024898:1' })], {}, rule('other'))).toMatchObject({
      decision: 'refused',
      refusal: 'consumed',
    });
    // Another flow, or the same flow id of another run of the sensor, is another observation.
    expect(decide([attestation({ flow: '2' })]).decision).toBe('recommended');
    expect(decide([attestation({ sensor: 'run-2' })]).decision).toBe('recommended');
  });

  test('takes a later alert of a flow as another observation, and never the one consumed again', () => {
    const { decide, setNow } = setUp();
    const first = attestation({ flow: '123', observedAt: T0 });
    expect(decide([first]).decision).toBe('recommended');
    expect(decide([first]).refusal).toBe('consumed');
    // The flow goes on: each of its later alerts is an observation of its own.
    expect(decide([attestation({ flow: '123', observedAt: T0 + 10_000 })]).decision).toBe(
      'recommended',
    );
    // Past the rule's window and the margin for clocks ahead, the first is forgotten; it is too
    // old to support anything, while the flow's alert of now supports a response.
    setNow(T0 + 420_000);
    expect(decide([first]).refusal).toBe('stale');
    const later = attestation({ flow: '123', observedAt: T0 + 400_000 });
    expect(decide([later]).decision).toBe('recommended');
    expect(decide([later]).refusal).toBe('consumed');
  });

  test('takes the latest observation that supports the proposal, and tells why the latest does not', () => {
    const { decide } = setUp();
    const older = attestation({ flow: 'older', observedAt: T0 - 10_000 });
    const latest = attestation({ flow: 'latest', observedAt: T0, severity: 'low' });
    expect(decide([latest, older])).toMatchObject({
      decision: 'recommended',
      evidence: { flow: 'older' },
    });
    // Neither supports it now: the refusal is the latest's.
    expect(decide([latest, older])).toMatchObject({
      decision: 'refused',
      refusal: 'severity',
      evidence: { flow: 'latest' },
    });
  });

  test('refuses an observation it has forgotten, and every older one, even when the clock goes back', () => {
    const { decide, setNow, stage } = setUp({ maxConsumed: 2 });
    for (const flow of ['1', '2', '3']) {
      expect(decide([attestation({ flow, observedAt: T0 + Number(flow) })]).decision).toBe(
        'recommended',
      );
    }
    // The first was forgotten past the limit of two: it and anything no later are refused.
    expect(stage.stats()).toMatchObject({ consumed: 2 });
    expect(decide([attestation({ flow: '1', observedAt: T0 + 1 })]).refusal).toBe('consumed');
    expect(decide([attestation({ flow: 'new', observedAt: T0 })]).refusal).toBe('consumed');
    // Past the window of every rule, the rest are forgotten too; a clock set back to when they
    // were fresh does not make them so.
    setNow(T0 + 3_600_000);
    expect(decide([attestation({ flow: '9', observedAt: T0 + 3_600_000 })]).decision).toBe(
      'recommended',
    );
    expect(stage.stats()).toMatchObject({ consumed: 1 });
    setNow(T0 + 60_000);
    expect(decide([attestation({ flow: '3', observedAt: T0 + 3 })]).refusal).toBe('consumed');
  });
});

describe('ResponseStage in the approval mode', () => {
  const approval = (): DaemonRule => {
    const of = rule();
    return {
      ...of,
      response: { ...(of.response as NonNullable<DaemonRule['response']>), mode: 'approval' },
    };
  };

  const setUpBroker = (
    follow?: ResponseStageDeps['follow'],
    recordsKept?: ResponseStageDeps['recordsKept'],
    mode: 'approval' | 'automatic' = 'approval',
  ) => {
    const written: ResponseRecord[] = [];
    const sent: {
      id: string;
      request: Record<string, unknown>;
      settle: (o: BrokerOutcome) => void;
    }[] = [];
    // What the broker answers a question of a request's state, by id, and the ids it was asked.
    const states = new Map<string, BrokerOutcome>();
    const checked: string[] = [];
    const clock = { now: T0 + 60_000 };
    const stage = new ResponseStage(
      {
        asset: 'vm-prod-01',
        write: (record) => written.push(record),
        now: () => clock.now,
        broker: {
          submit: (id, request, settle) => sent.push({ id, request, settle }),
          check: async (id) => {
            checked.push(id);
            return states.get(id) ?? { error: 'the broker at /run/b.sock cannot be reached' };
          },
        },
        ...(follow === undefined ? {} : { follow }),
        ...(recordsKept === undefined ? {} : { recordsKept }),
      },
      300_000,
    );
    const signed = { ...attestation({}, 'suricata-2026-12'), signature: 'c2lnbmF0dXJl' };
    const propose = (attested: Attestation[] = [signed]) =>
      stage.propose(proposal, {
        session: '1a2b3c4d5e6f',
        rule: {
          ...approval(),
          response: { ...(approval().response as NonNullable<DaemonRule['response']>), mode },
        },
        attested,
      });
    return { stage, written, sent, propose, states, checked, clock };
  };

  test('in the automatic mode lets the broker approve on its own policy, and records that it did', () => {
    const { written, sent, propose, stage } = setUpBroker(undefined, undefined, 'automatic');
    expect(propose()).toBeNull();
    const [asked] = sent;
    expect(asked?.request).toMatchObject({ type: 'request', mode: 'automatic' });
    asked?.settle({
      state: 'applied',
      endsAt: '2026-12-07T13:16:00.000Z',
      authorization: 'automatic',
    });
    expect(written).toEqual([
      expect.objectContaining({
        decision: 'taken',
        broker: {
          state: 'applied',
          endsAt: '2026-12-07T13:16:00.000Z',
          authorization: 'automatic',
        },
      }),
    ]);
    expect(stage.stats()).toMatchObject({ taken: 1, automatic: 1 });
  });

  test('counts an automatic approval whose answer was lost once, by the first state it follows', async () => {
    const { sent, propose, stage, states } = setUpBroker(undefined, undefined, 'automatic');
    propose();
    const [asked] = sent;
    asked?.settle({ error: 'the broker did not answer in 100 seconds' });
    const approved = { endsAt: '2026-12-07T13:16:00.000Z', authorization: 'automatic' as const };
    states.set(asked?.id as string, { state: 'applied', ...approved });
    await stage.follow();
    expect(stage.stats()).toMatchObject({ failed: 1, outcomes: 1, automatic: 1 });
    states.set(asked?.id as string, { state: 'reverted', removed: true, ...approved });
    await stage.follow();
    expect(stage.stats()).toMatchObject({ outcomes: 2, automatic: 1 });
  });

  test('in the approval mode asks for an administrator, by naming no mode', () => {
    const { sent, propose } = setUpBroker();
    propose();
    expect(sent[0]?.request).not.toHaveProperty('mode');
  });

  test('asks the broker on the attestation as its producer signed it, and records its answer', () => {
    const { written, sent, propose, stage } = setUpBroker();
    expect(propose()).toBeNull();
    expect(written).toEqual([]);
    expect(sent).toHaveLength(1);
    const [asked] = sent;
    expect(asked?.request).toEqual({
      v: 1,
      type: 'request',
      id: asked?.id,
      action: 'firewall.block_ip',
      address: '203.0.113.77',
      seconds: 900,
      rule: 'suricata-alerts',
      session: '1a2b3c4d5e6f',
      finding: 1,
      rationale: 'SQL injection from this address.',
      evidence: { v: 1, payload: 'e30', keyId: 'suricata-2026-12', signature: 'c2lnbmF0dXJl' },
    });
    asked?.settle({ state: 'pending', expiresAt: '2026-12-07T13:05:00.000Z' });
    expect(written).toEqual([
      expect.objectContaining({
        id: asked?.id,
        decision: 'pending',
        broker: { state: 'pending', expiresAt: '2026-12-07T13:05:00.000Z' },
        evidence: expect.objectContaining({ keyId: 'suricata-2026-12' }),
      }),
    ]);
    expect(stage.stats()).toMatchObject({ pending: 1, recommended: 0, consumed: 1 });
  });

  test('records a request the broker refused, or that did not reach it, as failed', () => {
    const { written, sent, propose, stage } = setUpBroker();
    propose([attestation({ flow: '1' }, 'k')]);
    propose([attestation({ flow: '2' }, 'k')]);
    sent[0]?.settle({ state: 'refused', refusal: 'protected' });
    sent[1]?.settle({ error: 'the broker at /run/broker.sock cannot be reached: ENOENT' });
    expect(written.map((record) => [record.decision, record.broker])).toEqual([
      ['failed', { state: 'refused', refusal: 'protected' }],
      ['failed', { error: 'the broker at /run/broker.sock cannot be reached: ENOENT' }],
    ]);
    expect(stage.stats()).toMatchObject({ failed: 2 });
  });

  test('records a request no longer pending when its answer came, as one sent again, as taken', () => {
    const { written, sent, propose, stage } = setUpBroker();
    propose([attestation({ flow: '1' }, 'k')]);
    propose([attestation({ flow: '2' }, 'k')]);
    sent[0]?.settle({ state: 'denied' });
    sent[1]?.settle({ state: 'expired' });
    expect(written.map((record) => [record.decision, record.broker])).toEqual([
      ['taken', { state: 'denied' }],
      ['taken', { state: 'expired' }],
    ]);
    expect(stage.stats()).toMatchObject({ pending: 0, taken: 2, failed: 0 });
  });

  test('follows a request the broker took, and records each state it reaches until it ends', async () => {
    const { written, sent, propose, stage, states, checked } = setUpBroker();
    propose();
    const [asked] = sent;
    const id = asked?.id as string;
    asked?.settle({ state: 'pending', expiresAt: '2026-12-07T13:05:00.000Z' });
    const endsAt = '2026-12-07T13:17:00.000Z';
    // No state changed, or the broker does not answer: nothing is recorded.
    await stage.follow();
    states.set(id, { state: 'pending', expiresAt: '2026-12-07T13:05:00.000Z' });
    await stage.follow();
    for (const state of ['approved', 'unknown', 'applied', 'applied', 'lost'] as const) {
      states.set(id, { state, endsAt });
      await stage.follow();
    }
    expect(checked.every((checkedId) => checkedId === id)).toBe(true);
    expect(written.map((record) => [record.id, record.decision, record.broker?.state])).toEqual([
      [id, 'pending', 'pending'],
      [id, 'outcome', 'approved'],
      [id, 'outcome', 'unknown'],
      [id, 'outcome', 'applied'],
      [id, 'outcome', 'lost'],
    ]);
    expect(written.at(-1)).toMatchObject({ broker: { state: 'lost', endsAt } });
    // Lost is an end: the request is no longer followed.
    states.set(id, { state: 'ended', endsAt });
    await stage.follow();
    expect(written).toHaveLength(5);
    expect(stage.stats()).toMatchObject({ pending: 1, outcomes: 4, following: 0 });
  });

  test('stops following a request past its time, as one of the dry run the broker never ends', async () => {
    const { written, sent, propose, stage, states, clock } = setUpBroker();
    propose();
    const [asked] = sent;
    const endsAt = '2026-12-07T13:16:00.000Z';
    asked?.settle({ state: 'applied', endsAt });
    expect(written.map((record) => record.decision)).toEqual(['taken']);
    states.set(asked?.id as string, { state: 'applied', endsAt });
    clock.now = Date.parse(endsAt) + 60_000;
    await stage.follow();
    expect(stage.stats()).toMatchObject({ following: 1 });
    clock.now = Date.parse(endsAt) + 180_000;
    await stage.follow();
    expect(stage.stats()).toMatchObject({ following: 0, unfollowed: 1, outcomes: 0 });
  });

  test('follows nothing the broker refused or ended in its first answer', async () => {
    const { sent, propose, stage } = setUpBroker();
    propose([attestation({ flow: '1' }, 'k')]);
    propose([attestation({ flow: '2' }, 'k')]);
    sent[0]?.settle({ state: 'refused', refusal: 'protected' });
    sent[1]?.settle({ state: 'denied' });
    expect(stage.stats()).toMatchObject({ following: 0, unfollowed: 0 });
  });

  test('follows a request whose answer was lost, which the broker may have taken', async () => {
    const { written, sent, propose, stage, states, clock } = setUpBroker();
    propose([attestation({ flow: '1' }, 'k')]);
    propose([attestation({ flow: '2' }, 'k')]);
    const [taken, never] = sent;
    taken?.settle({ error: 'the broker did not answer in 10 seconds' });
    never?.settle({ error: 'the daemon stopped before the broker answered' });
    expect(stage.stats()).toMatchObject({ failed: 2, following: 2 });
    // It waits: told as its answer would have told it.
    states.set(taken?.id as string, { state: 'pending', expiresAt: '2026-12-07T13:05:00.000Z' });
    states.set(never?.id as string, { state: 'refused', refusal: 'not-known' });
    await stage.follow();
    expect(written.map((record) => [record.id, record.decision, record.broker?.state])).toEqual([
      [taken?.id, 'failed', undefined],
      [never?.id, 'failed', undefined],
      [taken?.id, 'pending', 'pending'],
    ]);
    // The broker does not know the other: it is asked again until its time, and let go then.
    expect(stage.stats()).toMatchObject({ following: 2 });
    clock.now += 180_000;
    await stage.follow();
    expect(written).toHaveLength(3);
    expect(stage.stats()).toMatchObject({ following: 1, unfollowed: 1 });
  });

  test('keeps a request in the follow file before it sends it, and each state it records', async () => {
    const kept: FollowedRequest[][] = [];
    let written: () => void = () => {};
    const { sent, propose, stage, states } = setUpBroker({
      restored: [],
      keep: (requests) => {
        kept.push(structuredClone([...requests]));
        return new Promise((resolve) => {
          written = () => resolve(null);
        });
      },
    });
    propose();
    expect(sent).toHaveLength(0);
    expect(kept).toEqual([
      [
        {
          request: expect.objectContaining({ address: '203.0.113.77', finding: 1 }),
          state: null,
          recorded: false,
          until: expect.any(Number),
        },
      ],
    ]);
    // Kept, it is sent.
    written();
    await stage.sent();
    expect(sent).toHaveLength(1);
    const id = sent[0]?.id as string;
    expect(kept[0]?.[0]?.request.id).toBe(id);
    sent[0]?.settle({ state: 'pending', expiresAt: '2026-12-07T13:05:00.000Z' });
    expect(kept.at(-1)).toEqual([
      expect.objectContaining({ state: 'pending', recorded: true, until: T0 + 420_000 }),
    ]);
    written();
    states.set(id, { state: 'denied' });
    const round = stage.follow();
    await Bun.sleep(0);
    written();
    await round;
    expect(kept.at(-1)).toEqual([]);
  });

  test('does not send a request the follow file cannot keep, and records it as not sent', async () => {
    const kept: FollowedRequest[][] = [];
    let problem: string | null =
      'the follow file /var/lib/nullrivet/follow.json cannot be written: EACCES';
    const { written, sent, propose, stage } = setUpBroker({
      restored: [],
      keep: async (requests) => {
        kept.push(structuredClone([...requests]));
        return problem;
      },
    });
    expect(propose()).toBeNull();
    await stage.sent();
    expect(sent).toHaveLength(0);
    expect(written.map((record) => [record.decision, record.broker])).toEqual([
      [
        'failed',
        {
          error:
            'the request was not sent: the follow file could not keep it: the follow file /var/lib/nullrivet/follow.json cannot be written: EACCES',
        },
      ],
    ]);
    expect(kept.at(-1)).toEqual([]);
    expect(stage.stats()).toMatchObject({ following: 0, failed: 1, consumed: 1 });
    // The investigations go on, and a request is sent again once the file is written.
    problem = null;
    propose([attestation({ flow: '2' }, 'k')]);
    await stage.sent();
    expect(sent).toHaveLength(1);
  });

  test('does not send a request past the requests it follows', async () => {
    const restored = Array.from({ length: MAX_FOLLOWED }, () => ({
      request: {
        id: randomUUID(),
        session: '1a2b3c4d5e6f',
        rule: 'suricata-alerts',
        action: 'firewall.block_ip' as const,
        address: '203.0.113.77',
        seconds: 900,
        finding: 1,
        rationale: 'SQL injection from this address.',
      },
      state: 'pending' as const,
      recorded: true,
      until: T0 + 900_000,
    }));
    const { written, sent, propose, stage } = setUpBroker({ restored, keep: async () => null });
    expect(propose()).toBeNull();
    await stage.sent();
    expect(sent).toHaveLength(0);
    expect(written.map((record) => [record.decision, record.broker])).toEqual([
      [
        'failed',
        { error: `the request was not sent: the daemon follows ${MAX_FOLLOWED} requests already` },
      ],
    ]);
    expect(stage.stats()).toMatchObject({ following: MAX_FOLLOWED, failed: 1 });
  });

  test('moves the follow file past a state only once its record is kept, and records it again until then', async () => {
    const kept: FollowedRequest[][] = [];
    let synced = false;
    const { written, sent, propose, stage, states } = setUpBroker(
      {
        restored: [],
        keep: async (requests) => {
          kept.push(structuredClone([...requests]));
          return null;
        },
      },
      () => synced,
    );
    propose();
    await stage.sent();
    const id = sent[0]?.id as string;
    sent[0]?.settle({ state: 'pending', expiresAt: '2026-12-07T13:05:00.000Z' });
    const endsAt = '2026-12-07T13:17:00.000Z';
    states.set(id, { state: 'applied', endsAt });
    await stage.follow();
    // The file holds the request as it was sent, which a restart asks about again.
    expect(kept).toHaveLength(1);
    expect(kept[0]).toEqual([expect.objectContaining({ state: null, recorded: false })]);
    synced = true;
    await stage.follow();
    expect(written.map((record) => [record.decision, record.broker?.state])).toEqual([
      ['pending', 'pending'],
      ['outcome', 'applied'],
      ['outcome', 'applied'],
    ]);
    expect(kept.at(-1)).toEqual([expect.objectContaining({ state: 'applied', recorded: true })]);
  });

  test('follows a response reverted or cleared until the broker read its block back removed', async () => {
    const { written, sent, propose, stage, states } = setUpBroker();
    propose();
    const id = sent[0]?.id as string;
    const endsAt = '2026-12-07T13:17:00.000Z';
    sent[0]?.settle({ state: 'applied', endsAt });
    states.set(id, { state: 'reverted', endsAt, removed: false });
    await stage.follow();
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      decision: 'outcome',
      broker: { state: 'reverted', removed: false },
    });
    expect(stage.stats()).toMatchObject({ following: 1, outcomes: 1 });
    states.set(id, { state: 'reverted', endsAt, removed: true });
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      decision: 'outcome',
      broker: { state: 'reverted', removed: true },
    });
    expect(stage.stats()).toMatchObject({ following: 0, outcomes: 2 });
  });

  test('never lets go of a removal the broker has not read back, and records it in time, then each hour', async () => {
    const { written, sent, propose, stage, states, clock } = setUpBroker();
    propose();
    const id = sent[0]?.id as string;
    const endsAt = '2026-12-07T13:17:00.000Z';
    sent[0]?.settle({ state: 'applied', endsAt });
    states.set(id, { state: 'cleared', endsAt, removed: false });
    await stage.follow();
    const decisions = () => written.map((record) => record.decision);
    clock.now += 60_000;
    await stage.follow();
    expect(decisions()).toEqual(['taken', 'outcome']);
    // Two minutes after it was recorded, and far past the response's end.
    clock.now = Date.parse(endsAt) + 600_000;
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      decision: 'unremoved',
      broker: { state: 'cleared', removed: false },
    });
    await stage.follow();
    clock.now += 3_000_000;
    await stage.follow();
    expect(decisions()).toEqual(['taken', 'outcome', 'unremoved']);
    clock.now += 700_000;
    await stage.follow();
    expect(decisions()).toEqual(['taken', 'outcome', 'unremoved', 'unremoved']);
    expect(stage.stats()).toMatchObject({ following: 1, unremoved: 2, unfollowed: 0 });
    states.set(id, { state: 'cleared', endsAt, removed: true });
    await stage.follow();
    expect(decisions().at(-1)).toBe('outcome');
    expect(stage.stats()).toMatchObject({ following: 0, unfollowed: 0 });
  });

  test('tells a removal past its time while the broker cannot be asked, by the state last recorded', async () => {
    const { written, sent, propose, stage, states, clock } = setUpBroker();
    propose();
    const id = sent[0]?.id as string;
    const endsAt = '2026-12-07T13:17:00.000Z';
    sent[0]?.settle({ state: 'applied', endsAt });
    states.set(id, { state: 'reverted', endsAt, removed: false });
    await stage.follow();
    states.delete(id);
    clock.now += 130_000;
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      decision: 'unremoved',
      broker: { state: 'reverted', error: 'the broker at /run/b.sock cannot be reached' },
    });
    // Refused for now, as a broker whose operations wait too many.
    states.set(id, { state: 'refused', refusal: 'busy' });
    clock.now += 3_610_000;
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      decision: 'unremoved',
      broker: { state: 'reverted', error: 'the broker refused the question for now: busy' },
    });
    expect(stage.stats()).toMatchObject({ following: 1, unremoved: 2, unfollowed: 0 });
  });

  test('neither tells nor lets go of a block in force past its time while the broker cannot be asked', async () => {
    // The kernel removes a block at its end.
    const { written, sent, propose, stage, clock } = setUpBroker();
    propose();
    const endsAt = '2026-12-07T13:17:00.000Z';
    sent[0]?.settle({ state: 'applied', endsAt });
    clock.now = Date.parse(endsAt) + 3_600_000;
    await stage.follow();
    expect(written.map((record) => record.decision)).toEqual(['taken']);
    expect(stage.stats()).toMatchObject({ following: 1, unremoved: 0, unfollowed: 0 });
  });

  test('follows a response ended, lost or failed while the broker answers it not read back undone', async () => {
    // As a freeze is answered, which no timer of the host thaws.
    const { written, sent, propose, stage, states, clock } = setUpBroker();
    propose();
    const id = sent[0]?.id as string;
    const endsAt = '2026-12-07T13:17:00.000Z';
    sent[0]?.settle({ state: 'applied', endsAt });
    states.set(id, { state: 'ended', endsAt, removed: false });
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      decision: 'outcome',
      broker: { state: 'ended', removed: false },
    });
    expect(stage.stats()).toMatchObject({ following: 1 });
    clock.now += 130_000;
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      decision: 'unremoved',
      broker: { state: 'ended', removed: false },
    });
    states.set(id, { state: 'ended', endsAt, removed: true });
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      decision: 'outcome',
      broker: { state: 'ended', removed: true },
    });
    expect(stage.stats()).toMatchObject({ following: 0, unremoved: 1, unfollowed: 0 });
  });

  test('lets go of a response ended, lost or failed that the broker answers with no removal to read back', async () => {
    // As a block's end is answered, which the kernel removes, and every end by a broker of an
    // earlier release.
    for (const state of ['ended', 'lost', 'failed'] as const) {
      const { sent, propose, stage, states } = setUpBroker();
      propose();
      const id = sent[0]?.id as string;
      const endsAt = '2026-12-07T13:17:00.000Z';
      sent[0]?.settle({ state: 'applied', endsAt });
      states.set(id, { state, endsAt });
      await stage.follow();
      expect(stage.stats()).toMatchObject({ following: 0 });
    }
  });

  test('asks the broker about the requests a previous run followed, and records what became of each', async () => {
    const request = (id: string) => ({
      id,
      session: '1a2b3c4d5e6f',
      rule: 'suricata-alerts',
      action: 'firewall.block_ip' as const,
      address: '203.0.113.77',
      seconds: 900,
      finding: 1,
      rationale: 'SQL injection from this address.',
    });
    const ids = [
      '0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11',
      '0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c12',
      '0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c13',
      '0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c14',
      '0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c15',
    ];
    const kept: (readonly FollowedRequest[])[] = [];
    const late = T0 - 1;
    const { written, stage, states, checked } = setUpBroker({
      restored: [
        // Pending when the daemon stopped, carried out since.
        {
          request: request(ids[0] as string),
          state: 'pending',
          recorded: true,
          until: T0 + 900_000,
        },
        // Sent as the daemon stopped: its answer was never recorded.
        { request: request(ids[1] as string), state: null, recorded: false, until: T0 + 900_000 },
        { request: request(ids[2] as string), state: null, recorded: false, until: late },
        // Past its time while the daemon was down, and ended since.
        { request: request(ids[3] as string), state: 'applied', recorded: true, until: late },
        // Past its time, of a broker that cannot be reached.
        { request: request(ids[4] as string), state: 'applied', recorded: true, until: late },
      ],
      keep: async (requests) => {
        kept.push(requests);
        return null;
      },
    });
    const endsAt = '2026-12-07T13:17:00.000Z';
    states.set(ids[0] as string, { state: 'applied', endsAt });
    states.set(ids[1] as string, { state: 'pending', expiresAt: '2026-12-07T13:05:00.000Z' });
    states.set(ids[2] as string, { state: 'refused', refusal: 'not-known' });
    states.set(ids[3] as string, { state: 'ended', endsAt });
    await stage.follow();
    expect(checked).toEqual(ids);
    expect(written.map((record) => [record.id, record.decision, record.broker])).toEqual([
      [ids[0], 'outcome', { state: 'applied', endsAt }],
      [ids[1], 'pending', { state: 'pending', expiresAt: '2026-12-07T13:05:00.000Z' }],
      [
        ids[2],
        'failed',
        {
          error:
            'the daemon stopped before the broker answered, and the broker does not hold the request',
        },
      ],
      [ids[3], 'outcome', { state: 'ended', endsAt }],
    ]);
    expect(written[0]).toMatchObject({ ...request(ids[0] as string), type: 'response' });
    expect(kept.at(-1)?.map((followed) => `${followed.request.id} ${followed.state}`)).toEqual([
      `${ids[0]} applied`,
      `${ids[1]} pending`,
      `${ids[4]} applied`,
    ]);
  });

  test('records a broker that no longer knows a request it took, and stops following it', async () => {
    const { written, sent, propose, stage, states } = setUpBroker();
    propose();
    sent[0]?.settle({ state: 'pending' });
    states.set(sent[0]?.id as string, { state: 'refused', refusal: 'not-known' });
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      decision: 'outcome',
      broker: { state: 'refused', refusal: 'not-known' },
    });
    expect(stage.stats()).toMatchObject({ following: 0 });
  });

  test('asks again, and records nothing, when the broker refuses for now', async () => {
    const { written, sent, propose, stage, states } = setUpBroker();
    propose();
    const id = sent[0]?.id as string;
    sent[0]?.settle({ state: 'pending' });
    states.set(id, { state: 'refused', refusal: 'busy' });
    await stage.follow();
    expect(written.map((record) => record.decision)).toEqual(['pending']);
    expect(stage.stats()).toMatchObject({ following: 1, outcomes: 0 });
    states.set(id, { state: 'applied', endsAt: '2026-12-07T13:17:00.000Z' });
    await stage.follow();
    expect(written.at(-1)).toMatchObject({ decision: 'outcome', broker: { state: 'applied' } });
  });

  test('refuses what it refuses in the recommend mode, without asking the broker', () => {
    const { written, sent, propose } = setUpBroker();
    expect(propose([attestation({ severity: 'low' })])).toMatchObject({
      decision: 'refused',
      refusal: 'severity',
    });
    expect(sent).toEqual([]);
    expect(written).toHaveLength(1);
  });
});

describe('ResponseStage of a freeze', () => {
  const freezeRule = (id = 'falco-alerts'): DaemonRule => ({
    ...rule(id),
    source: 'falco',
    response: {
      mode: 'recommend',
      actions: {
        'systemd.freeze_unit': {
          maxSeconds: 3600,
          minSourceSeverity: 'high',
          maxEventAgeSeconds: 300,
        },
      },
    },
  });

  const process = (claims: Partial<ProcessClaims> = {}): Attestation => ({
    payload: 'e30',
    keyId: 'falco-2026-12',
    claims: {
      issuer: 'falco-vm-prod-01',
      sensor: 'falco:run-1',
      asset: 'vm-prod-01',
      source: 'falco',
      severity: 'critical',
      role: 'process',
      rule: 'Outbound connection to a mining pool',
      observedAt: T0,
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
      ...claims,
    },
  });

  const freeze: Proposal = {
    action: 'systemd.freeze_unit',
    finding: 1,
    unit: 'batch-worker.service',
    seconds: 600,
    reason: 'A miner runs in this unit.',
  };

  const RUNNING: UnitProperties = {
    id: 'batch-worker.service',
    loadState: 'loaded',
    activeState: 'active',
    subState: 'running',
    freezerState: 'running',
    restart: 'no',
    delegate: 'no',
    tasks: 3,
    invocationId: 'd130ee06d6054a7ab209d417989ae883',
    controlGroup: '/system.slice/batch-worker.service',
  };

  const setUpFreeze = (readUnit?: UnitReader, readProcess?: ProcessReader) => {
    const written: ResponseRecord[] = [];
    const read: string[] = [];
    const stage = new ResponseStage(
      {
        asset: 'vm-prod-01',
        write: (record) => written.push(record),
        now: () => T0 + 60_000,
        readUnit:
          readUnit ??
          (async (unit) => {
            read.push(unit);
            return { ok: true, value: RUNNING };
          }),
        readProcess: readProcess ?? (async () => ({ ok: true, value: 'running' })),
      },
      300_000,
    );
    const decide = async (
      attested: Attestation[],
      given: Record<string, unknown> = {},
      session = 's1',
      of = freezeRule(),
    ): Promise<ResponseRecord> => {
      const before = written.length;
      const now = stage.propose({ ...freeze, ...given } as Proposal, {
        session,
        rule: of,
        attested,
      });
      await stage.sent();
      const recorded = written[before];
      if (written.length !== before + 1 || recorded === undefined) {
        throw new Error(`the stage wrote ${written.length - before} records`);
      }
      // A refusal is returned at once; a recommendation once its unit was read.
      expect(now).toBe(recorded.decision === 'refused' ? recorded : null);
      return recorded;
    };
    return { stage, written, read, decide };
  };

  test('recommends a freeze of the unit a process attestation gives, with the unit as systemd shows it', async () => {
    const { decide, read, stage } = setUpFreeze();
    expect(await decide([process()])).toEqual({
      v: 1,
      type: 'response',
      id: expect.any(String),
      session: 's1',
      rule: 'falco-alerts',
      action: 'systemd.freeze_unit',
      unit: 'batch-worker.service',
      seconds: 600,
      finding: 1,
      decision: 'recommended',
      evidence: {
        issuer: 'falco-vm-prod-01',
        sensor: 'falco:run-1',
        rule: 'Outbound connection to a mining pool',
        source: 'falco',
        severity: 'critical',
        observedAt: '2026-12-07T13:00:00.000Z',
        process: {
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
        },
        keyId: 'falco-2026-12',
      },
      eligibility: { status: 'eligible', reasons: [], properties: RUNNING },
      rationale: 'A miner runs in this unit.',
      at: '2026-12-07T13:01:00.000Z',
    });
    // The unit the attestation names, read once the proposal was accepted.
    expect(read).toEqual(['batch-worker.service']);
    expect(stage.stats()).toMatchObject({ recommended: 1, consumed: 1 });
  });

  test('refuses a unit no attestation gives, as one the model made up, without reading it', async () => {
    const { decide, read } = setUpFreeze();
    expect(await decide([process()], { unit: 'sshd.service' })).toMatchObject({
      decision: 'refused',
      refusal: 'not-attested',
      unit: 'sshd.service',
    });
    expect(read).toEqual([]);
  });

  test('takes no attestation of an address for a freeze, nor of a process for a block', async () => {
    const { decide, stage } = setUpFreeze();
    // An address attestation names no unit, whatever its address.
    expect(await decide([attestation()])).toMatchObject({ refusal: 'not-attested' });
    // A block of the process's address, had the model taken its pid or unit for one: no process
    // attestation names an address.
    const block = rule();
    const both: DaemonRule = {
      ...block,
      response: {
        mode: 'recommend',
        actions: {
          ...(block.response as NonNullable<DaemonRule['response']>).actions,
          ...(freezeRule().response as NonNullable<DaemonRule['response']>).actions,
        },
      },
    };
    expect(
      stage.propose(proposal, { session: 's1', rule: both, attested: [process()] }),
    ).toMatchObject({ refusal: 'not-attested', address: '203.0.113.77' });
  });

  test('refuses an observation of another host, lesser severity, or out of its time', async () => {
    const { decide } = setUpFreeze();
    const cases: [Partial<ProcessClaims>, string][] = [
      [{ asset: 'vm-prod-02' }, 'asset'],
      [{ severity: 'medium' }, 'severity'],
      [{ observedAt: T0 + 60_000 - 300_001 }, 'stale'],
      [{ observedAt: T0 + 60_000 + 60_001 }, 'ahead'],
    ];
    for (const [claims, refusal] of cases) {
      expect(await decide([process(claims)])).toMatchObject({ decision: 'refused', refusal });
    }
  });

  test('rests a freeze on one observation, and recommends a unit run once per session', async () => {
    const { decide } = setUpFreeze();
    // A session given two alerts of one run of the unit, as a miner that connects again.
    const first = process({ observedAt: T0 });
    const another = process({ pid: 1900, starttime: '12940000', observedAt: T0 + 1_000 });
    expect(await decide([first, another])).toMatchObject({
      decision: 'recommended',
      evidence: { process: { pid: 1900 } },
    });
    // Proposed again, the run is a repeat, although the first alert was not consumed.
    expect(await decide([first, another])).toMatchObject({
      refusal: 'repeated',
      evidence: { process: { pid: 1900 } },
    });
    // The alert consumed, replayed to another session: consumed.
    expect(await decide([another], {}, 's2')).toMatchObject({ refusal: 'consumed' });
    // The alert not consumed, in another session, or another run of the unit: recommended.
    expect((await decide([first], {}, 's2')).decision).toBe('recommended');
    const restarted = process({
      invocationId: 'e130ee06d6054a7ab209d417989ae883',
      observedAt: T0 + 2_000,
    });
    expect((await decide([restarted])).decision).toBe('recommended');
  });

  test('takes, of the alerts of a session, the latest the unit was not recommended on', async () => {
    const { decide } = setUpFreeze();
    const first = process({ observedAt: T0 });
    const second = process({ pid: 1900, starttime: '12940000', observedAt: T0 + 1_000 });
    // The same time: the first the task was given.
    const tie = process({ pid: 1901, starttime: '12940001', observedAt: T0 + 1_000 });
    const record = await decide([first, second, tie]);
    expect(record.evidence).toMatchObject({ process: { pid: 1900 } });
    // None supports it again: the latest is told, whose run the session recommended.
    expect(await decide([first, second, tie])).toMatchObject({
      refusal: 'repeated',
      evidence: { process: { pid: 1900 } },
    });
  });

  test('records the unit as ineligible once the process observed is gone from it', async () => {
    const seen: number[] = [];
    const { decide } = setUpFreeze(undefined, async (claims) => {
      seen.push(claims.pid);
      return { ok: true, value: 'ended' };
    });
    const record = await decide([process()]);
    expect(record).toMatchObject({
      decision: 'recommended',
      eligibility: { status: 'ineligible', reasons: ['the process observed ended'] },
    });
    // The process the attestation names, read with its unit.
    expect(seen).toEqual([1842]);
    const unread = setUpFreeze(undefined, async () => {
      throw new Error('EACCES: permission denied');
    });
    expect((await unread.decide([process()])).eligibility).toMatchObject({
      status: 'unknown',
      reasons: ['EACCES: permission denied'],
    });
  });

  test('records the unit as eligible only when systemd shows it may be frozen and thawed again', async () => {
    const cases: [Partial<UnitProperties>, string][] = [
      [{ restart: 'on-failure' }, 'Restart=on-failure'],
      [{ restart: 'always' }, 'Restart=always'],
      [{ delegate: 'yes' }, 'the unit delegates its control group'],
      [{ freezerState: 'frozen' }, "the unit's freezer state is frozen"],
      [{ activeState: 'activating', subState: 'auto-restart' }, 'the unit is activating'],
      [{ loadState: 'not-found' }, 'the unit is not-found'],
      // Restarted since the alert: the process observed is gone, and the unit runs another.
      [{ invocationId: 'e130ee06d6054a7ab209d417989ae883' }, 'another invocation'],
    ];
    for (const [changed, reason] of cases) {
      const { decide } = setUpFreeze(async () => ({ ok: true, value: { ...RUNNING, ...changed } }));
      const record = await decide([process()]);
      expect(record.decision).toBe('recommended');
      expect(record.eligibility?.status).toBe('ineligible');
      expect(record.eligibility?.reasons.join('; ')).toContain(reason);
    }
    const { decide } = setUpFreeze();
    const root = await decide([process({ uid: 0 })]);
    expect(root.eligibility).toMatchObject({
      status: 'ineligible',
      reasons: ['the process observed runs as root'],
    });
  });

  test('records the eligibility as unknown when the unit cannot be read, never as eligible', async () => {
    const failed = setUpFreeze(async () => ({ ok: false, error: 'systemctl exited with 1: x' }));
    expect((await failed.decide([process()])).eligibility).toEqual({
      status: 'unknown',
      reasons: ['systemctl exited with 1: x'],
    });
    const thrown = setUpFreeze(async () => {
      throw new Error('spawn EACCES');
    });
    expect((await thrown.decide([process()])).eligibility).toEqual({
      status: 'unknown',
      reasons: ['spawn EACCES'],
    });
    const written: ResponseRecord[] = [];
    const none = new ResponseStage(
      { asset: 'vm-prod-01', write: (record) => written.push(record), now: () => T0 + 60_000 },
      300_000,
    );
    none.propose(freeze, { session: 's1', rule: freezeRule(), attested: [process()] });
    await none.sent();
    expect(written[0]?.eligibility).toEqual({
      status: 'unknown',
      reasons: ['the daemon reads no unit'],
    });
  });

  test('asks the broker for a freeze in the approval mode, on the attestation as signed, and follows it', async () => {
    const written: ResponseRecord[] = [];
    const sent: { request: Record<string, unknown>; settle: (o: BrokerOutcome) => void }[] = [];
    const states = new Map<string, BrokerOutcome>();
    const read: string[] = [];
    const stage = new ResponseStage(
      {
        asset: 'vm-prod-01',
        write: (record) => written.push(record),
        now: () => T0 + 60_000,
        broker: {
          submit: (_id, request, settle) => sent.push({ request, settle }),
          check: async (id) => states.get(id) ?? { error: 'the broker cannot be reached' },
        },
        // The broker reads the unit of a freeze it is asked itself.
        readUnit: async (unit) => {
          read.push(unit);
          return { ok: true, value: RUNNING };
        },
      },
      300_000,
    );
    const approval = freezeRule();
    const asked: DaemonRule = {
      ...approval,
      response: {
        ...(approval.response as NonNullable<DaemonRule['response']>),
        mode: 'approval',
      },
    };
    const signed = { ...process(), signature: 'c2lnbmF0dXJl' };
    expect(stage.propose(freeze, { session: 's1', rule: asked, attested: [signed] })).toBeNull();
    const [request] = sent;
    expect(request?.request).toEqual({
      v: 1,
      type: 'request',
      id: expect.any(String),
      action: 'systemd.freeze_unit',
      unit: 'batch-worker.service',
      seconds: 600,
      rule: 'falco-alerts',
      session: 's1',
      finding: 1,
      rationale: 'A miner runs in this unit.',
      evidence: { v: 1, payload: 'e30', keyId: 'falco-2026-12', signature: 'c2lnbmF0dXJl' },
    });
    request?.settle({ state: 'pending', expiresAt: '2026-12-07T13:05:00.000Z' });
    expect(written).toEqual([
      expect.objectContaining({
        action: 'systemd.freeze_unit',
        unit: 'batch-worker.service',
        decision: 'pending',
        evidence: expect.objectContaining({
          rule: 'Outbound connection to a mining pool',
          process: expect.objectContaining({ pid: 1842, exe: '/tmp/.x/kworker' }),
        }),
        broker: { state: 'pending', expiresAt: '2026-12-07T13:05:00.000Z' },
      }),
    ]);
    expect(written[0]).not.toHaveProperty('address');
    const id = request?.request.id as string;
    states.set(id, { state: 'applied', endsAt: '2026-12-07T13:15:00.000Z' });
    await stage.follow();
    expect(written[1]).toMatchObject({
      id,
      unit: 'batch-worker.service',
      decision: 'outcome',
      broker: { state: 'applied' },
    });
    expect(read).toEqual([]);
  });

  test('never lets go of a freeze the broker still holds in force past its end', async () => {
    // As while the broker cannot read the executor: no timer of the host thaws the unit.
    const written: ResponseRecord[] = [];
    const sent: { request: Record<string, unknown>; settle: (o: BrokerOutcome) => void }[] = [];
    const states = new Map<string, BrokerOutcome>();
    const clock = { now: T0 + 60_000 };
    const stage = new ResponseStage(
      {
        asset: 'vm-prod-01',
        write: (record) => written.push(record),
        now: () => clock.now,
        broker: {
          submit: (_id, request, settle) => sent.push({ request, settle }),
          check: async (id) => states.get(id) ?? { error: 'the broker cannot be reached' },
        },
        readUnit: async () => ({ ok: true, value: RUNNING }),
      },
      300_000,
    );
    const rule = freezeRule();
    const asked: DaemonRule = {
      ...rule,
      response: { ...(rule.response as NonNullable<DaemonRule['response']>), mode: 'approval' },
    };
    stage.propose(freeze, {
      session: 's1',
      rule: asked,
      attested: [{ ...process(), signature: 'c2lnbmF0dXJl' }],
    });
    const [request] = sent;
    const id = request?.request.id as string;
    const endsAt = '2026-12-07T13:15:00.000Z';
    request?.settle({ state: 'applied', endsAt });
    states.set(id, { state: 'applied', endsAt });
    clock.now = Date.parse(endsAt) + 60_000;
    await stage.follow();
    expect(written.map((record) => record.decision)).toEqual(['taken']);
    clock.now = Date.parse(endsAt) + 180_000;
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      id,
      decision: 'unremoved',
      broker: { state: 'applied', endsAt },
    });
    clock.now += 3_000_000;
    await stage.follow();
    expect(written).toHaveLength(2);
    clock.now += 700_000;
    await stage.follow();
    expect(written.map((record) => record.decision)).toEqual(['taken', 'unremoved', 'unremoved']);
    expect(stage.stats()).toMatchObject({ following: 1, unremoved: 2, unfollowed: 0 });
    states.set(id, { state: 'ended', endsAt, removed: true });
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      decision: 'outcome',
      broker: { state: 'ended', removed: true },
    });
    expect(stage.stats()).toMatchObject({ following: 0, unfollowed: 0 });
  });

  test('tells a freeze past its end while the broker cannot be asked, by the state last recorded', async () => {
    const written: ResponseRecord[] = [];
    const sent: { request: Record<string, unknown>; settle: (o: BrokerOutcome) => void }[] = [];
    const clock = { now: T0 + 60_000 };
    const stage = new ResponseStage(
      {
        asset: 'vm-prod-01',
        write: (record) => written.push(record),
        now: () => clock.now,
        broker: {
          submit: (_id, request, settle) => sent.push({ request, settle }),
          check: async () => ({ error: 'the broker cannot be reached' }),
        },
        readUnit: async () => ({ ok: true, value: RUNNING }),
      },
      300_000,
    );
    const rule = freezeRule();
    stage.propose(freeze, {
      session: 's1',
      rule: {
        ...rule,
        response: { ...(rule.response as NonNullable<DaemonRule['response']>), mode: 'approval' },
      },
      attested: [{ ...process(), signature: 'c2lnbmF0dXJl' }],
    });
    const endsAt = '2026-12-07T13:15:00.000Z';
    sent[0]?.settle({ state: 'applied', endsAt });
    clock.now = Date.parse(endsAt) + 60_000;
    await stage.follow();
    expect(written.map((record) => record.decision)).toEqual(['taken']);
    clock.now = Date.parse(endsAt) + 180_000;
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      decision: 'unremoved',
      unit: 'batch-worker.service',
      broker: { state: 'applied', error: 'the broker cannot be reached' },
    });
    clock.now += 3_000_000;
    await stage.follow();
    expect(written).toHaveLength(2);
    clock.now += 700_000;
    await stage.follow();
    expect(written.map((record) => record.decision)).toEqual(['taken', 'unremoved', 'unremoved']);
    expect(stage.stats()).toMatchObject({ following: 1, unremoved: 2, unfollowed: 0 });
  });
});
