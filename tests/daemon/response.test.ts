import { describe, expect, test } from 'bun:test';
import type { Attestation, AttestationClaims } from '../../src/daemon/attestation.ts';
import type { DaemonRule } from '../../src/daemon/config.ts';
import { type ResponseRecord, ResponseStage } from '../../src/daemon/response.ts';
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

const attestation = (claims: Partial<AttestationClaims> = {}, keyId?: string): Attestation => ({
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
  const decide = (attested: Attestation[], given: Partial<Proposal> = {}, of = rule()) =>
    stage.propose({ ...proposal, ...given }, { session: 's1', rule: of, attested });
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
    const cases: [Partial<AttestationClaims>, string][] = [
      [{ asset: 'vm-prod-02' }, 'asset'],
      // An attestation of another role, which a later version may give.
      [{ role: 'outbound-destination' as AttestationClaims['role'] }, 'role'],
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
