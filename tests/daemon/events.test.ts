import { describe, expect, test } from 'bun:test';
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

  test('gives a batch the time of its first event, by the clock it was given', () => {
    let clock = 250;
    const batcher = new RuleBatcher(rule(), undefined, () => clock);
    batcher.add(event({}), 1_000);
    clock = 900;
    batcher.add(event({}), 2_000);
    expect(batcher.flush()).toMatchObject({ receivedAt: 250 });
    batcher.add(event({}), 3_000);
    expect(batcher.flush()).toMatchObject({ receivedAt: 900 });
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
    });
    const events = Array.from({ length: 2_000 }, (_, i) => event({ data: i }));
    const large = batchInput({
      rule: rule({ batch: { events: 2_000, seconds: 60, bytes: 4_096 } }),
      events,
    });
    expect(large.reduced).toBe(true);
    expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(4_096 + 256);
    expect(large.text.startsWith('{"source":"wazuh","data":0}')).toBe(true);
  });
});
