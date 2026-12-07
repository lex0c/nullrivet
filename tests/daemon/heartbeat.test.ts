import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Heartbeat, type HeartbeatStatus, heartbeatStatus } from '../../src/daemon/heartbeat.ts';
import type { ChannelStats } from '../../src/daemon/notifier.ts';
import type { OutputRecord, SupervisorHealth } from '../../src/daemon/supervisor.ts';

const KEY = 'k'.repeat(32);
// A ping URL: the path is the check's credential.
const CHECK_URL = 'https://checks.example/ping/0f8e7d6c-id-of-the-check';
const MINUTE = 60_000;

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> & { id: string };
  raw: string;
}

// Rejects when `signal` aborts, as fetch does.
const never = (signal: AbortSignal): Promise<Response> =>
  new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

const harness = (
  options: {
    secret?: string;
    answer?: (index: number, signal: AbortSignal) => Promise<Response>;
    attemptMs?: number;
  } = {},
) => {
  let clock = 1_000_000;
  let status: HeartbeatStatus = { problem: null, facts: { version: '1.2.3' } };
  const written: OutputRecord[] = [];
  const calls: Call[] = [];
  const answer = options.answer ?? (async () => new Response('OK'));
  const fetch = (async (url: string, init: RequestInit) => {
    const raw = init.body as string;
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(raw),
      raw,
    });
    return answer(calls.length - 1, init.signal as AbortSignal);
  }) as unknown as typeof globalThis.fetch;
  const heartbeat = new Heartbeat({
    heartbeat: {
      url: CHECK_URL,
      intervalMs: MINUTE,
      ...(options.secret === undefined ? {} : { secret: options.secret }),
    },
    status: () => status,
    write: (record) => written.push(record),
    secrets: [{ value: CHECK_URL, what: 'URL of the heartbeat' }],
    now: () => clock,
    fetch,
    attemptMs: options.attemptMs ?? 1_000,
  });
  return {
    heartbeat,
    written,
    calls,
    advance: (ms: number) => {
      clock += ms;
    },
    setStatus: (next: HeartbeatStatus) => {
      status = next;
    },
    // The beat under way settles within the answer's own promises.
    settle: () => Bun.sleep(5),
  };
};

describe('Heartbeat', () => {
  test("sends a beat at its first tick, then once an interval, with the runtime's facts", async () => {
    const h = harness();
    h.heartbeat.tick();
    await h.settle();
    h.advance(MINUTE / 2);
    h.heartbeat.tick();
    await h.settle();
    expect(h.calls).toHaveLength(1);
    h.advance(MINUTE / 2);
    h.heartbeat.tick();
    await h.settle();
    expect(h.calls.map((call) => call.url)).toEqual([CHECK_URL, CHECK_URL]);
    expect(h.calls[0]?.body).toEqual({
      v: 1,
      type: 'heartbeat',
      id: expect.stringMatching(/^[0-9a-f]{24}$/),
      at: new Date(1_000_000).toISOString(),
      uptimeSeconds: 0,
      version: '1.2.3',
    });
    expect(h.calls[1]?.body).toMatchObject({ uptimeSeconds: 60 });
    expect(h.calls[0]?.body.id).not.toBe(h.calls[1]?.body.id);
    expect(h.written).toEqual([]);
    expect(h.heartbeat.stats).toEqual({ sent: 2, failed: 0, withheld: 0 });
  });

  test("signs a beat with the heartbeat's key, as a webhook's notifications are", async () => {
    const signed = harness({ secret: KEY });
    signed.heartbeat.tick();
    await signed.settle();
    const call = signed.calls[0] as Call;
    const timestamp = String(Math.floor(1_000_000 / 1000));
    expect(call.headers).toEqual({
      'content-type': 'application/json',
      'x-nullrivet-delivery': call.body.id,
      'x-nullrivet-timestamp': timestamp,
      'x-nullrivet-signature': `sha256=${createHmac('sha256', KEY).update(`${timestamp}.${call.raw}`).digest('hex')}`,
    });
    const plain = harness();
    plain.heartbeat.tick();
    await plain.settle();
    expect(plain.calls[0]?.headers).toEqual({ 'content-type': 'application/json' });
  });

  test('withholds the beat while the pipeline has a problem, telling each reason once, and tells its return', async () => {
    const h = harness();
    h.setStatus({ problem: 'the input stdin closed', facts: {} });
    h.heartbeat.tick();
    h.advance(MINUTE);
    h.heartbeat.tick();
    h.setStatus({
      problem: 'the input stdin closed; the channel tg failed its last notification',
      facts: {},
    });
    h.advance(MINUTE);
    h.heartbeat.tick();
    await h.settle();
    expect(h.calls).toEqual([]);
    expect(h.written).toEqual([
      { type: 'heartbeat.withheld', reason: 'the input stdin closed' },
      {
        type: 'heartbeat.withheld',
        reason: 'the input stdin closed; the channel tg failed its last notification',
      },
    ]);
    h.setStatus({ problem: null, facts: {} });
    h.advance(MINUTE);
    h.heartbeat.tick();
    await h.settle();
    expect(h.calls).toHaveLength(1);
    expect(h.written.at(-1)).toEqual({ type: 'heartbeat.restored' });
    expect(h.heartbeat.stats).toEqual({ sent: 1, failed: 0, withheld: 3 });
  });

  test('tells a failed beat once, without its URL, and tells when the check takes them again', async () => {
    const h = harness({
      answer: async (index) => {
        if (index === 0) {
          throw Object.assign(new Error(`Unable to connect to ${CHECK_URL}`), {
            code: 'ConnectionRefused',
          });
        }
        return new Response('', { status: index === 1 ? 503 : 200 });
      },
    });
    for (let beat = 0; beat < 3; beat++) {
      h.heartbeat.tick();
      await h.settle();
      h.advance(MINUTE);
    }
    expect(h.calls).toHaveLength(3);
    expect(h.written).toEqual([
      {
        type: 'heartbeat.failed',
        error: 'the request failed: ConnectionRefused: Unable to connect to <url>',
      },
      { type: 'heartbeat.restored' },
    ]);
    expect(JSON.stringify(h.written)).not.toContain('0f8e7d6c-id-of-the-check');
    expect(h.heartbeat.stats).toEqual({ sent: 1, failed: 2, withheld: 0 });
  });

  test('sends no beat while the last is under way, and ends one that does not answer in its time', async () => {
    const h = harness({
      attemptMs: 50,
      answer: async (index, signal) => (index === 0 ? never(signal) : new Response('OK')),
    });
    h.heartbeat.tick();
    h.advance(MINUTE);
    h.heartbeat.tick();
    expect(h.calls).toHaveLength(1);
    await Bun.sleep(100);
    expect(h.written).toEqual([
      { type: 'heartbeat.failed', error: 'the server did not answer in time' },
    ]);
    // The beat that was due while the last was under way is sent once that one ended.
    h.heartbeat.tick();
    await h.settle();
    expect(h.calls).toHaveLength(2);
    expect(h.heartbeat.stats).toEqual({ sent: 1, failed: 1, withheld: 0 });
  });

  test('once stopped, ends the beat under way without telling it as failed, and sends no more', async () => {
    const h = harness({ answer: async (_, signal) => never(signal) });
    h.heartbeat.tick();
    h.heartbeat.stop();
    await h.settle();
    h.advance(MINUTE);
    h.heartbeat.tick();
    await h.settle();
    expect(h.calls).toHaveLength(1);
    expect(h.written).toEqual([]);
    expect(h.heartbeat.stats).toEqual({ sent: 0, failed: 0, withheld: 0 });
  });

  test('a clock set back does not hold the next beat off', async () => {
    const h = harness();
    h.heartbeat.tick();
    await h.settle();
    h.advance(-60 * MINUTE);
    h.heartbeat.tick();
    await h.settle();
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]?.body).toMatchObject({ uptimeSeconds: 0 });
  });
});

describe('heartbeatStatus', () => {
  const health = (extra: Partial<SupervisorHealth> = {}): SupervisorHealth => ({
    running: 1,
    queued: 2,
    started: 7,
    failed: 1,
    dropped: 3,
    budgetHeld: false,
    overdue: 0,
    stalledChecks: 0,
    ...extra,
  });
  const channel = (failed: number): ChannelStats => ({
    sent: 4,
    failed,
    dropped: 0,
    limited: 0,
    suppressed: 0,
  });

  test("tells the runtime's facts, and no problem when the pipeline has none", () => {
    expect(heartbeatStatus('1.2.3', { health: () => health() }, null, [])).toEqual({
      problem: null,
      facts: {
        version: '1.2.3',
        sessions: { running: 1, queued: 2, started: 7, failed: 1 },
        events: { dropped: 3 },
      },
    });
  });

  test('names every reason the daemon cannot vouch for its pipeline, and counts failed notifications', () => {
    const status = heartbeatStatus(
      '1.2.3',
      { health: () => health({ budgetHeld: true }) },
      {
        failing: () => ['tg', 'siem'],
        stats: () => ({ channels: { tg: channel(2), siem: channel(1), phone: channel(0) } }),
      },
      ['stdin'],
    );
    expect(status.problem).toBe(
      'the input stdin closed; the channel tg failed its last notification; the channel siem failed its last notification; the hourly budget holds sessions back',
    );
    expect(status.facts.notifications).toEqual({ failed: 3 });
  });

  test('withholds while a session runs past every limit it holds', () => {
    const one = heartbeatStatus('1.2.3', { health: () => health({ overdue: 1 }) }, null, []);
    expect(one.problem).toBe('a session runs past every limit it holds');
    const two = heartbeatStatus('1.2.3', { health: () => health({ overdue: 2 }) }, null, []);
    expect(two.problem).toBe('2 sessions run past every limit they hold');
  });

  test('withholds while a file the daemon keeps cannot be written', () => {
    const budget = 'the budget file /b.json cannot be written: EACCES: permission denied';
    const follow = 'the follow file /f.json was not written within 10 seconds';
    expect(
      heartbeatStatus('1.2.3', { health: () => health() }, null, [], [budget, null]).problem,
    ).toBe(budget);
    expect(
      heartbeatStatus('1.2.3', { health: () => health() }, null, [], [budget, follow]).problem,
    ).toBe(`${budget}; ${follow}`);
  });

  test('withholds while the checks of a rule are held by its filesystem', () => {
    const one = heartbeatStatus('1.2.3', { health: () => health({ stalledChecks: 1 }) }, null, []);
    expect(one.problem).toBe(
      'the checks before a session of a rule did not end in time and still run',
    );
    const two = heartbeatStatus('1.2.3', { health: () => health({ stalledChecks: 2 }) }, null, []);
    expect(two.problem).toBe(
      'the checks before a session of 2 rules did not end in time and still run',
    );
  });
});
