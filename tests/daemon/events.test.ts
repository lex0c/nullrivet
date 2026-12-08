import { describe, expect, test } from 'bun:test';
import { reducePiped, STDIN_MAX_BYTES } from '../../src/cli/stdin.ts';
import type { Attestation } from '../../src/daemon/attestation.ts';
import type { DaemonRule } from '../../src/daemon/config.ts';
import { batchInput, type Envelope, parseEnvelope, RuleBatcher } from '../../src/daemon/events.ts';

const rule = (extra: Partial<DaemonRule> = {}): DaemonRule => ({
  id: 'r',
  source: 'wazuh',
  preset: 'monitor',
  cwd: '/work',
  model: 'ollama/m',
  objective: 'o',
  batch: { events: 3, seconds: 60, bytes: 65_536 },
  dedupSeconds: 0,
  timeoutMs: 60_000,
  maxTokens: 10_000,
  vm: false,
  ...extra,
});

const event = (fields: Record<string, unknown>) => {
  const parsed = parseEnvelope(JSON.stringify({ source: 'wazuh', data: 'x', ...fields }));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

describe('parseEnvelope', () => {
  test('reads an event and writes its line again from the fields it read', () => {
    const parsed = parseEnvelope(
      '{"data":{"ip":"10.0.0.7"},"severity":"high","source":"wazuh","key":"5710"}',
    );
    expect(parsed).toEqual({
      ok: true,
      value: {
        source: 'wazuh',
        key: '5710',
        severity: 'high',
        line: '{"source":"wazuh","key":"5710","severity":"high","data":{"ip":"10.0.0.7"}}',
      },
      data: { ip: '10.0.0.7' },
    });
  });

  test('refuses a line that is not an event, naming why', () => {
    const cases: [string, string][] = [
      ['not json', 'not JSON'],
      ['[1]', 'not an object'],
      ['{"source":"wazuh","data":1,"prompt":"x"}', 'unknown field "prompt"'],
      ['{"source":"Wazuh!","data":1}', 'source must be'],
      ['{"source":"wazuh","key":"","data":1}', 'key must be'],
      ['{"source":"wazuh","severity":"urgent","data":1}', 'severity must be one of'],
      ['{"source":"wazuh"}', 'data is required'],
      // JSON.parse takes it; JSON.stringify cannot write it back.
      [`{"source":"wazuh","data":${'['.repeat(50_000)}${']'.repeat(50_000)}}`, 'nested too deeply'],
    ];
    for (const [line, why] of cases) {
      const parsed = parseEnvelope(line);
      expect(parsed.ok ? 'accepted' : parsed.error).toContain(why);
    }
  });
});

describe('parseEnvelope, attested', () => {
  const claims = {
    issuer: 'suricata-vm-prod-01',
    sensor: 'run-1',
    asset: 'vm-prod-01',
    source: 'suricata',
    severity: 'high' as const,
    role: 'inbound-source',
    address: '203.0.113.77',
    rule: '2024897:3',
    flow: '1234567890123456',
    observedAt: '2026-12-07T13:00:00Z',
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = Buffer.alloc(64, 7).toString('base64url');
  const attested = (extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      source: 'suricata',
      severity: 'high',
      attestation: { v: 1, payload, keyId: 'k1', signature },
      data: { alert: 'x' },
      ...extra,
    });
  const producer = { producer: { uid: 990, sources: new Set(['suricata']) } };

  test('reads the attestation of an authorized producer, and gives the session its claims only', () => {
    const parsed = parseEnvelope(attested(), producer);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.attestation).toEqual({
      payload,
      keyId: 'k1',
      signature,
      claims: { ...claims, role: 'inbound-source', observedAt: Date.parse(claims.observedAt) },
    });
    expect(JSON.parse(parsed.value.line)).toEqual({
      source: 'suricata',
      severity: 'high',
      attestation: {
        role: 'inbound-source',
        address: '203.0.113.77',
        asset: 'vm-prod-01',
        rule: '2024897:3',
        observedAt: '2026-12-07T13:00:00.000Z',
      },
      data: { alert: 'x' },
    });
  });

  test('gives the session the unit and process of a process attestation, not what names them to the daemon', () => {
    const process = Buffer.from(
      JSON.stringify({
        issuer: 'falco-vm-prod-01',
        sensor: 'falco:run-1',
        asset: 'vm-prod-01',
        source: 'suricata',
        severity: 'high',
        role: 'process',
        rule: 'Outbound connection to a mining pool',
        observedAt: '2026-12-07T13:00:00.123456789Z',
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
      }),
    ).toString('base64url');
    const parsed = parseEnvelope(
      attested({ attestation: { v: 1, payload: process, keyId: 'k1', signature } }),
      producer,
    );
    if (!parsed.ok) throw new Error(parsed.error);
    expect(JSON.parse(parsed.value.line).attestation).toEqual({
      role: 'process',
      unit: 'batch-worker.service',
      pid: 1842,
      exe: '/tmp/.x/kworker',
      uid: 1001,
      asset: 'vm-prod-01',
      rule: 'Outbound connection to a mining pool',
      observedAt: '2026-12-07T13:00:00.123Z',
    });
  });

  test('reads an event of a producer without an attestation as any event', () => {
    const parsed = parseEnvelope(attested({ attestation: undefined }), producer);
    expect(parsed.ok && parsed.value).toEqual({
      source: 'suricata',
      severity: 'high',
      line: '{"source":"suricata","severity":"high","data":{"alert":"x"}}',
    });
  });

  test('refuses an attestation from an input every program of this user writes to', () => {
    const parsed = parseEnvelope(attested());
    expect(parsed.ok ? 'accepted' : parsed.error).toBe(
      'attestation is taken on the attestation socket only',
    );
  });

  test('refuses an event of a source its producer is not authorized for, attested or not', () => {
    for (const line of [
      attested({ source: 'wazuh' }),
      JSON.stringify({ source: 'wazuh', data: 1 }),
    ]) {
      const parsed = parseEnvelope(line, producer);
      expect(parsed.ok ? 'accepted' : parsed.error).toBe(
        'the producer is not authorized for the source wazuh',
      );
    }
  });

  test('refuses an attestation that does not repeat its event, naming why', () => {
    const cases: [string, string][] = [
      [attested({ severity: 'low' }), 'attestation severity differs from the event severity'],
      [attested({ severity: undefined }), 'an attested event must have a severity'],
      [attested({ attestation: { v: 2, payload } }), 'attestation v must be 1'],
    ];
    for (const [line, why] of cases) {
      const parsed = parseEnvelope(line, producer);
      expect(parsed.ok ? 'accepted' : parsed.error).toBe(why);
    }
  });
});

// What the supervisor does with an event it takes: asks whether it repeats one, and remembers it.
const admit = (batcher: RuleBatcher, envelope: Envelope, now: number): boolean => {
  if (batcher.isRepeat(envelope, now)) return false;
  batcher.remember(envelope, now);
  return true;
};

describe('RuleBatcher', () => {
  test('closes a batch at its count of events, or at its bytes', () => {
    const counted = new RuleBatcher(rule());
    expect(counted.add(event({}), 0)).toBeNull();
    expect(counted.add(event({}), 0)).toBeNull();
    expect(counted.add(event({}), 0)?.events).toHaveLength(3);
    expect(counted.pending()).toBe(0);
    const sized = new RuleBatcher(rule({ batch: { events: 100, seconds: 60, bytes: 1024 } }));
    expect(sized.add(event({ data: 'a'.repeat(600) }), 0)).toBeNull();
    expect(sized.add(event({ data: 'b'.repeat(600) }), 0)?.events).toHaveLength(2);
  });

  test('is due its seconds after its first event, and its floor is the highest severity given', () => {
    const batcher = new RuleBatcher(rule({ batch: { events: 10, seconds: 30, bytes: 65_536 } }));
    expect(batcher.dueAt()).toBeNull();
    batcher.add(event({ severity: 'low' }), 1_000);
    batcher.add(event({ severity: 'high' }), 20_000);
    batcher.add(event({}), 25_000);
    expect(batcher.dueAt()).toBe(31_000);
    expect(batcher.flush()).toMatchObject({ floor: 'high' });
    expect(batcher.flush()).toBeNull();
  });

  test('takes a repeat of a source and key once, unless it is more severe', () => {
    const batcher = new RuleBatcher(rule({ dedupSeconds: 60 }));
    expect(admit(batcher, event({ key: 'k', severity: 'low' }), 0)).toBe(true);
    expect(admit(batcher, event({ key: 'k', severity: 'low' }), 10_000)).toBe(false);
    // More severe: taken, and held again from it.
    expect(admit(batcher, event({ key: 'k', severity: 'critical' }), 20_000)).toBe(true);
    expect(admit(batcher, event({ key: 'k', severity: 'high' }), 30_000)).toBe(false);
    // Another key, an event without one, and the time past: each is taken.
    expect(admit(batcher, event({ key: 'other', severity: 'low' }), 30_000)).toBe(true);
    expect(admit(batcher, event({ severity: 'low' }), 30_000)).toBe(true);
    expect(admit(batcher, event({ key: 'k', severity: 'low' }), 81_000)).toBe(true);
    expect(admit(new RuleBatcher(rule()), event({ key: 'k' }), 0)).toBe(true);
  });

  test('holds an attested event back only by an attested one', () => {
    // The batcher reads only whether an event carries an attestation, not its claims.
    const withAttestation = (envelope: Envelope): Envelope => ({
      ...envelope,
      attestation: {} as NonNullable<Envelope['attestation']>,
    });
    const batcher = new RuleBatcher(rule({ dedupSeconds: 60 }));
    // Any program of the daemon's user can write the event without one, of the producer's key.
    expect(admit(batcher, event({ key: 'k', severity: 'high' }), 0)).toBe(true);
    expect(admit(batcher, withAttestation(event({ key: 'k', severity: 'high' })), 1_000)).toBe(
      true,
    );
    expect(admit(batcher, withAttestation(event({ key: 'k', severity: 'high' })), 2_000)).toBe(
      false,
    );
    // An event without an attestation is held back by either.
    const other = new RuleBatcher(rule({ dedupSeconds: 60 }));
    expect(admit(other, withAttestation(event({ key: 'k', severity: 'high' })), 0)).toBe(true);
    expect(admit(other, event({ key: 'k', severity: 'high' }), 1_000)).toBe(false);
  });

  test('forgets the keys of events that never ran, and of past ones when swept', () => {
    const batcher = new RuleBatcher(rule({ dedupSeconds: 60 }));
    const dropped = event({ key: 'k', severity: 'low' });
    expect(admit(batcher, dropped, 0)).toBe(true);
    batcher.forget([dropped]);
    expect(admit(batcher, event({ key: 'k', severity: 'low' }), 1_000)).toBe(true);
    batcher.sweep(61_001);
    expect(admit(batcher, event({ key: 'k', severity: 'low' }), 61_002)).toBe(true);
  });

  test('forgets a key for an event only while the key is held from that event', () => {
    const batcher = new RuleBatcher(rule({ dedupSeconds: 60 }));
    const low = event({ key: 'k', severity: 'low' });
    const critical = event({ key: 'k', severity: 'critical' });
    expect(admit(batcher, low, 0)).toBe(true);
    expect(admit(batcher, critical, 1_000)).toBe(true);
    // The low event's session failed: the key is held from the critical one, which still holds.
    batcher.forget([low]);
    expect(admit(batcher, event({ key: 'k', severity: 'critical' }), 2_000)).toBe(false);
    batcher.forget([critical]);
    expect(admit(batcher, event({ key: 'k', severity: 'critical' }), 3_000)).toBe(true);
    // A repeat taken once the time had passed holds the key from itself.
    const first = event({ key: 'later', severity: 'low' });
    expect(admit(batcher, first, 0)).toBe(true);
    expect(admit(batcher, event({ key: 'later', severity: 'low' }), 61_000)).toBe(true);
    batcher.forget([first]);
    expect(admit(batcher, event({ key: 'later', severity: 'low' }), 62_000)).toBe(false);
  });

  test('holds a bounded number of keys, the oldest leaving first', () => {
    const batcher = new RuleBatcher(rule({ dedupSeconds: 3_600 }), 3);
    for (let i = 0; i < 4; i += 1) admit(batcher, event({ key: `k${i}` }), 0);
    // The first key left to make room; the latest are still held.
    expect(admit(batcher, event({ key: 'k0' }), 1)).toBe(true);
    expect(admit(batcher, event({ key: 'k3' }), 1)).toBe(false);
  });

  test('remembers an event only when told, and sweeps the keys past their time only', () => {
    const batcher = new RuleBatcher(rule({ dedupSeconds: 60 }));
    // Asked about, not taken: it holds nothing back.
    expect(batcher.isRepeat(event({ key: 'asked' }), 0)).toBe(false);
    expect(batcher.isRepeat(event({ key: 'asked' }), 1)).toBe(false);
    admit(batcher, event({ key: 'k1' }), 0);
    admit(batcher, event({ key: 'k2' }), 30_000);
    batcher.sweep(60_500);
    expect(batcher.isRepeat(event({ key: 'k1' }), 60_500)).toBe(false);
    expect(batcher.isRepeat(event({ key: 'k2' }), 60_500)).toBe(true);
  });
});

describe('batchInput', () => {
  test('gives the events one line each, reduced to the bytes of the rule with a marker', () => {
    const small = batchInput({ rule: rule(), events: [event({ data: 1 }), event({ data: 2 })] });
    expect(small).toEqual({
      text: '{"source":"wazuh","data":1}\n{"source":"wazuh","data":2}',
      reduced: false,
      attested: [],
    });
    const events = Array.from({ length: 2_000 }, (_, i) => event({ data: i }));
    const large = batchInput({
      rule: rule({ batch: { events: 2_000, seconds: 60, bytes: 4_096 } }),
      events,
    });
    expect(large.reduced).toBe(true);
    expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(4_096);
    expect(large.text.startsWith('{"source":"wazuh","data":0}')).toBe(true);
  });

  // An event of a producer, attested for the flow `flow`; every flow given has as many digits, so
  // that the events' lines are as long.
  const attestedEvent = (flow: string, data: unknown = flow): Envelope => {
    const payload = Buffer.from(
      JSON.stringify({
        issuer: 'suricata-vm-prod-01',
        sensor: 'run-1',
        asset: 'vm-prod-01',
        source: 'wazuh',
        severity: 'high',
        role: 'inbound-source',
        address: '203.0.113.77',
        rule: '2024897:3',
        flow,
        observedAt: '2026-12-07T13:00:00Z',
      }),
    ).toString('base64url');
    const parsed = parseEnvelope(
      JSON.stringify({
        source: 'wazuh',
        severity: 'high',
        attestation: { v: 1, payload },
        data,
      }),
      { producer: { uid: 990, sources: new Set(['wazuh']) } },
    );
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  };
  const flows = (attested: readonly Attestation[]): string[] =>
    attested.map((attestation) =>
      attestation.claims.role === 'inbound-source' ? attestation.claims.flow : '',
    );

  test('names the attestations of every attested event of a batch given whole', () => {
    const input = batchInput({
      rule: rule(),
      events: [attestedEvent('1'), event({ data: 2 }), attestedEvent('3')],
    });
    expect(input.reduced).toBe(false);
    expect(flows(input.attested)).toEqual(['1', '3']);
  });

  test('names only the attestations of the events whose lines the reduction kept', () => {
    // 500 lines: the first and last 200 are kept, and the event in the middle is left out.
    const events = Array.from({ length: 500 }, (_, index) =>
      [0, 250, 499].includes(index)
        ? attestedEvent(String(index).padStart(3, '0'))
        : event({ data: index }),
    );
    const whole = Buffer.byteLength(events.map((one) => one.line).join('\n'));
    const input = batchInput({
      rule: rule({ batch: { events: 500, seconds: 60, bytes: whole - 1 } }),
      events,
    });
    expect(input.reduced).toBe(true);
    expect(input.text).toContain('lines elided');
    expect(flows(input.attested)).toEqual(['000', '499']);
  });

  test('tells two events of the same line by their place, and names only the one given', () => {
    // The task reads neither the flow nor the sensor's run, so two attestations can make one line.
    const events = Array.from({ length: 500 }, (_, index) =>
      index === 0
        ? attestedEvent('A', 'same')
        : index === 250
          ? attestedEvent('B', 'same')
          : event({ data: index }),
    );
    expect(events[0]?.line).toBe(events[250]?.line);
    const whole = Buffer.byteLength(events.map((one) => one.line).join('\n'));
    const input = batchInput({
      rule: rule({ batch: { events: 500, seconds: 60, bytes: whole - 1 } }),
      events,
    });
    expect(input.text).toContain('lines elided');
    expect(flows(input.attested)).toEqual(['A']);
  });

  test('names no attestation of an event whose line the reduction cut by its bytes', () => {
    // Each half of the bytes kept holds one line whole and a part of the long one between them.
    const events = [attestedEvent('1'), attestedEvent('2', 'x'.repeat(4_000)), attestedEvent('3')];
    const input = batchInput({
      rule: rule({ batch: { events: 3, seconds: 60, bytes: 2_048 } }),
      events,
    });
    expect(input.reduced).toBe(true);
    expect(input.text).toContain('dropped ...]');
    expect(input.text).not.toContain(events[1]?.line ?? '');
    expect(flows(input.attested)).toEqual(['1', '3']);
  });

  test('keeps a batch of the most bytes within what the task reads, which it does not cut again', () => {
    // The rule keeps the task's limit in bytes, and the first 200 and last 200 lines fill it: with
    // the marker, the text would be over the limit, and the task would cut its middle, in the long
    // attested lines of the start.
    const head = Array.from({ length: 200 }, (_, index) =>
      attestedEvent(String(index).padStart(3, '0'), `${index}`.padEnd(300, 'x')),
    );
    const middle = Array.from({ length: 100 }, (_, index) => event({ data: index }));
    const tail = Array.from({ length: 199 }, (_, index) => event({ data: index }));
    const joined = (events: Envelope[]): number =>
      Buffer.byteLength(events.map((one) => one.line).join('\n'));
    // The last event fills what the rule keeps, to its last byte.
    const room = STDIN_MAX_BYTES - joined(head) - joined(tail) - 1;
    const filler = event({ data: 'y'.repeat(room - Buffer.byteLength(event({ data: '' }).line)) });
    expect(Buffer.byteLength(filler.line)).toBe(room);
    const input = batchInput({
      rule: rule({ batch: { events: 1_000, seconds: 60, bytes: STDIN_MAX_BYTES } }),
      events: [...head, ...middle, ...tail, filler],
    });
    expect(input.reduced).toBe(true);
    expect(Buffer.byteLength(input.text)).toBeLessThanOrEqual(STDIN_MAX_BYTES);
    expect(reducePiped({ text: input.text })).toBe(input.text);
    // Every line of the head is distinct: those the text holds are the ones given whole.
    const read = input.text.split('\n');
    expect(flows(input.attested)).toEqual(
      head
        .filter((one) => read.includes(one.line))
        .map((one) => (one.attestation === undefined ? '' : (flows([one.attestation])[0] ?? ''))),
    );
  });
});
