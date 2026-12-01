import { describe, expect, test } from 'bun:test';
import type { DaemonRule } from '../../src/daemon/config.ts';
import { batchInput, parseEnvelope, RuleBatcher } from '../../src/daemon/events.ts';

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
        data: { ip: '10.0.0.7' },
        line: '{"source":"wazuh","key":"5710","severity":"high","data":{"ip":"10.0.0.7"}}',
      },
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
    expect(batcher.admit(event({ key: 'k', severity: 'low' }), 0)).toBe(true);
    expect(batcher.admit(event({ key: 'k', severity: 'low' }), 10_000)).toBe(false);
    // More severe: taken, and held again from it.
    expect(batcher.admit(event({ key: 'k', severity: 'critical' }), 20_000)).toBe(true);
    expect(batcher.admit(event({ key: 'k', severity: 'high' }), 30_000)).toBe(false);
    // Another key, an event without one, and the time past: each is taken.
    expect(batcher.admit(event({ key: 'other', severity: 'low' }), 30_000)).toBe(true);
    expect(batcher.admit(event({ severity: 'low' }), 30_000)).toBe(true);
    expect(batcher.admit(event({ key: 'k', severity: 'low' }), 81_000)).toBe(true);
    expect(new RuleBatcher(rule()).admit(event({ key: 'k' }), 0)).toBe(true);
  });

  test('forgets the keys of events that never ran, and of past ones when swept', () => {
    const batcher = new RuleBatcher(rule({ dedupSeconds: 60 }));
    const dropped = event({ key: 'k', severity: 'low' });
    expect(batcher.admit(dropped, 0)).toBe(true);
    batcher.forget([dropped]);
    expect(batcher.admit(event({ key: 'k', severity: 'low' }), 1_000)).toBe(true);
    batcher.sweep(61_001);
    expect(batcher.admit(event({ key: 'k', severity: 'low' }), 61_002)).toBe(true);
  });

  test('holds a bounded number of keys, the oldest leaving first', () => {
    const batcher = new RuleBatcher(rule({ dedupSeconds: 3_600 }));
    for (let i = 0; i <= 100_000; i += 1) batcher.admit(event({ key: `k${i}` }), 0);
    // The first key left to make room; the latest are still held.
    expect(batcher.admit(event({ key: 'k0' }), 1)).toBe(true);
    expect(batcher.admit(event({ key: 'k100000' }), 1)).toBe(false);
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
