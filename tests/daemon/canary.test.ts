import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Canaries, canaryTime } from '../../src/daemon/canary.ts';
import type { DaemonCanary } from '../../src/daemon/config.ts';
import { parseEnvelope } from '../../src/daemon/events.ts';
import type { OutputRecord } from '../../src/daemon/supervisor.ts';

const KEY = 'k'.repeat(32);
// A ping URL: the path is the check's credential.
const CHECK_URL = 'https://checks.example/ping/5a4b3c2d-id-of-the-check';
const OTHER_URL = 'https://checks.example/ping/other-check';
const MINUTE = 60_000;
const START = Date.parse('2026-01-31T12:00:00Z');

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

const canary = (extra: Partial<DaemonCanary> = {}): DaemonCanary => ({
  source: 'canary.tetragon',
  key: 'vm-prod-01',
  url: CHECK_URL,
  maxAgeMs: 10 * MINUTE,
  ...extra,
});

const harness = (
  options: {
    canaries?: DaemonCanary[];
    answer?: (index: number, signal: AbortSignal) => Promise<Response>;
    attemptMs?: number;
  } = {},
) => {
  let clock = START;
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
  const canaries = new Canaries({
    canaries: options.canaries ?? [canary()],
    write: (record) => written.push(record),
    secrets: [{ value: CHECK_URL, what: 'URL of the check' }],
    now: () => clock,
    fetch,
    attemptMs: options.attemptMs ?? 1_000,
  });
  // A canary as the shim writes it, made `ageMs` before now.
  const receive = (fields: Record<string, unknown> = {}, ageMs = 5_000) => {
    const parsed = parseEnvelope(
      JSON.stringify({
        source: 'canary.tetragon',
        key: 'vm-prod-01',
        data: { at: new Date(clock - ageMs).toISOString() },
        ...fields,
      }),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    canaries.receive(parsed.value, parsed.data);
  };
  return {
    canaries,
    written,
    calls,
    receive,
    advance: (ms: number) => {
      clock += ms;
    },
    // The signal under way settles within the answer's own promises.
    settle: () => Bun.sleep(5),
  };
};

describe('Canaries', () => {
  test('passes a canary in time on to its check, with its source, key and age', async () => {
    const h = harness();
    h.receive({}, 12_000);
    await h.settle();
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0] as Call;
    expect(call.url).toBe(CHECK_URL);
    expect(call.body).toEqual({
      v: 1,
      type: 'canary',
      id: expect.stringMatching(/^[0-9a-f]{24}$/),
      at: new Date(START).toISOString(),
      source: 'canary.tetragon',
      key: 'vm-prod-01',
      generatedAt: new Date(START - 12_000).toISOString(),
      ageSeconds: 12,
    });
    expect(call.headers).toEqual({ 'content-type': 'application/json' });
    expect(h.written).toEqual([]);
    expect(h.canaries.stats()).toEqual({
      received: 1,
      sent: 1,
      failed: 0,
      limited: 0,
      refused: 0,
      unknown: 0,
      checks: [
        {
          source: 'canary.tetragon',
          key: 'vm-prod-01',
          received: 1,
          sent: 1,
          failed: 0,
          limited: 0,
          refused: 0,
        },
      ],
    });
  });

  test("signs the signal with its check's key, as a webhook's notifications are", async () => {
    const h = harness({ canaries: [canary({ secret: KEY })] });
    h.receive();
    await h.settle();
    const call = h.calls[0] as Call;
    const timestamp = String(Math.floor(START / 1000));
    expect(call.headers).toEqual({
      'content-type': 'application/json',
      'x-nullrivet-delivery': call.body.id,
      'x-nullrivet-timestamp': timestamp,
      'x-nullrivet-signature': `sha256=${createHmac('sha256', KEY).update(`${timestamp}.${call.raw}`).digest('hex')}`,
    });
  });

  test('renews each check with its own canaries only, and counts those no check names', async () => {
    const h = harness({
      canaries: [canary(), canary({ key: 'vm-prod-02', url: OTHER_URL })],
    });
    h.receive({ key: 'vm-prod-02' });
    h.receive({ key: 'vm-prod-03' });
    h.receive({ key: undefined });
    h.receive({ source: 'canary.suricata' });
    await h.settle();
    expect(h.calls.map((call) => call.url)).toEqual([OTHER_URL]);
    expect(h.canaries.stats()).toMatchObject({ received: 1, sent: 1, unknown: 3 });
  });

  test('refuses a canary too old, ahead of the clock or without a time, telling each cause and the return', async () => {
    const h = harness();
    h.receive({}, 11 * MINUTE);
    h.receive({}, -2 * MINUTE);
    h.receive({ data: {} });
    await h.settle();
    expect(h.calls).toEqual([]);
    const refused = (reason: string) => ({
      type: 'canary.refused',
      source: 'canary.tetragon',
      key: 'vm-prod-01',
      reason,
    });
    expect(h.written).toEqual([
      refused('it is 660 seconds old, past the 600 its check allows'),
      refused("its data.at is 120 seconds ahead of the daemon's clock"),
      refused('its data.at is not a UTC time such as 2026-01-31T12:00:00Z'),
    ]);
    h.receive();
    await h.settle();
    expect(h.calls).toHaveLength(1);
    expect(h.written.at(-1)).toEqual({
      type: 'canary.restored',
      source: 'canary.tetragon',
      key: 'vm-prod-01',
    });
    expect(h.canaries.stats()).toMatchObject({ received: 4, refused: 3, sent: 1 });
  });

  test('tells a refusal again when its cause changes, not when its seconds do', async () => {
    const h = harness();
    h.receive({}, 11 * MINUTE);
    h.receive({}, 12 * MINUTE);
    h.receive({ data: { at: null } });
    h.receive({ data: {} });
    h.receive({}, 13 * MINUTE);
    expect(h.written.map((record) => record.reason)).toEqual([
      'it is 660 seconds old, past the 600 its check allows',
      'its data.at is not a UTC time such as 2026-01-31T12:00:00Z',
      'it is 780 seconds old, past the 600 its check allows',
    ]);
    expect(h.canaries.stats()).toMatchObject({ received: 5, refused: 5 });
  });

  test('tells no return while a later canary is refused, though the post under way is taken', async () => {
    let release: (response: Response) => void = () => {};
    const h = harness({
      answer: async (index) =>
        index === 0
          ? new Promise<Response>((resolve) => {
              release = resolve;
            })
          : new Response('OK'),
    });
    h.receive();
    h.receive({}, 11 * MINUTE);
    release(new Response('OK'));
    await h.settle();
    expect(h.written.map((record) => record.type)).toEqual(['canary.refused']);
    expect(h.canaries.stats()).toMatchObject({ sent: 1, refused: 1 });
    // The next canary in time, once its post is taken, ends the refusal.
    h.advance(MINUTE);
    h.receive();
    await h.settle();
    expect(h.written.map((record) => record.type)).toEqual(['canary.refused', 'canary.restored']);
  });

  test('passes over a canary while a signal is under way or within a minute of the last', async () => {
    let release: (response: Response) => void = () => {};
    const h = harness({
      answer: async (index) =>
        index === 0
          ? new Promise<Response>((resolve) => {
              release = resolve;
            })
          : new Response('OK'),
    });
    h.receive();
    h.advance(10_000);
    h.receive();
    release(new Response('OK'));
    await h.settle();
    h.advance(30_000);
    h.receive();
    await h.settle();
    expect(h.calls).toHaveLength(1);
    // A minute after the last attempt began, the next canary is passed on.
    h.advance(20_000);
    h.receive();
    await h.settle();
    expect(h.calls).toHaveLength(2);
    expect(h.canaries.stats()).toMatchObject({ received: 4, sent: 2, limited: 2 });
  });

  test('tells a failed signal once, without its URL, and tells when the check takes them again', async () => {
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
    for (let canaryIndex = 0; canaryIndex < 3; canaryIndex++) {
      h.receive();
      await h.settle();
      h.advance(MINUTE);
    }
    expect(h.calls).toHaveLength(3);
    expect(h.written).toEqual([
      {
        type: 'canary.failed',
        source: 'canary.tetragon',
        key: 'vm-prod-01',
        error: 'the request failed: ConnectionRefused: Unable to connect to <url>',
      },
      { type: 'canary.restored', source: 'canary.tetragon', key: 'vm-prod-01' },
    ]);
    expect(JSON.stringify(h.written)).not.toContain('5a4b3c2d-id-of-the-check');
    expect(h.canaries.stats()).toMatchObject({ sent: 1, failed: 2 });
  });

  test('ends a signal that does not answer in its time', async () => {
    const h = harness({ attemptMs: 50, answer: async (_, signal) => never(signal) });
    h.receive();
    await Bun.sleep(100);
    expect(h.written).toEqual([
      {
        type: 'canary.failed',
        source: 'canary.tetragon',
        key: 'vm-prod-01',
        error: 'the server did not answer in time',
      },
    ]);
  });

  test('refuses a canary no later than the last in time, as a replay is, until a newer one comes', async () => {
    const h = harness();
    const first = new Date(START - 5_000).toISOString();
    h.receive({ data: { at: first } });
    await h.settle();
    h.advance(2 * MINUTE);
    h.receive({ data: { at: first } });
    h.receive({ data: { at: new Date(START - 6_000).toISOString() } });
    await h.settle();
    expect(h.calls).toHaveLength(1);
    expect(h.written).toEqual([
      {
        type: 'canary.refused',
        source: 'canary.tetragon',
        key: 'vm-prod-01',
        reason: `its data.at is no later than the last canary's in time, ${first}`,
      },
    ]);
    h.receive();
    await h.settle();
    expect(h.calls).toHaveLength(2);
    expect(h.written.at(-1)?.type).toBe('canary.restored');
    expect(h.canaries.stats()).toMatchObject({ received: 4, refused: 2, sent: 2 });
  });

  test('a drain passes no canary on, and waits for the post under way within its time', async () => {
    let release: (response: Response) => void = () => {};
    const h = harness({
      answer: async () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    h.receive();
    let drained = false;
    const drain = h.canaries.drain(1_000).then(() => {
      drained = true;
    });
    h.advance(2 * MINUTE);
    h.receive();
    await h.settle();
    expect(drained).toBe(false);
    release(new Response('OK'));
    await drain;
    expect(h.calls).toHaveLength(1);
    expect(h.written).toEqual([]);
    expect(h.canaries.stats()).toMatchObject({ received: 1, sent: 1 });
  });

  test('a drain ends the post still under way at its time, without telling it as failed', async () => {
    const h = harness({ answer: async (_, signal) => never(signal) });
    h.receive();
    await h.canaries.drain(50);
    await h.settle();
    expect(h.written).toEqual([]);
    expect(h.canaries.stats()).toMatchObject({ received: 1, sent: 0, failed: 0 });
  });

  test('once stopped, ends the signal under way without telling it as failed, and passes nothing more', async () => {
    const h = harness({ answer: async (_, signal) => never(signal) });
    h.receive();
    h.canaries.stop();
    await h.settle();
    h.advance(2 * MINUTE);
    h.receive();
    await h.settle();
    expect(h.calls).toHaveLength(1);
    expect(h.written).toEqual([]);
    expect(h.canaries.stats()).toMatchObject({ received: 1, sent: 0, failed: 0 });
  });

  test('a clock set back does not hold the next signal off', async () => {
    const h = harness();
    h.receive();
    await h.settle();
    h.advance(-60 * MINUTE);
    h.receive();
    await h.settle();
    expect(h.calls).toHaveLength(2);
  });
});

describe('canaryTime', () => {
  const now = START;
  const maxAge = 10 * MINUTE;

  test('takes a UTC time to the second or finer, up to a minute ahead of the clock', () => {
    expect(canaryTime({ at: '2026-01-31T11:59:00Z' }, now, maxAge)).toEqual({ at: now - MINUTE });
    expect(canaryTime({ at: '2026-01-31T11:59:00.250000000Z' }, now, maxAge)).toEqual({
      at: now - MINUTE + 250,
    });
    expect(canaryTime({ at: '2026-01-31T12:01:00Z' }, now, maxAge)).toEqual({ at: now + MINUTE });
  });

  test('refuses a time it cannot read, naming the form it takes', () => {
    for (const at of [
      undefined,
      1_769_860_800,
      '2026-01-31 12:00:00Z',
      '2026-01-31T12:00:00+00:00',
      '2026-02-30T12:00:00Z',
      '2026-01-31T25:00:00Z',
    ]) {
      expect(canaryTime({ at }, now, maxAge)).toEqual({
        refused: 'its data.at is not a UTC time such as 2026-01-31T12:00:00Z',
        cause: 'unreadable',
      });
    }
    expect(canaryTime('not an object', now, maxAge)).toMatchObject({ refused: expect.any(String) });
  });

  test('refuses a canary too old for its check, or further ahead than a minute', () => {
    expect(canaryTime({ at: '2026-01-31T11:49:59Z' }, now, maxAge)).toEqual({
      refused: 'it is 601 seconds old, past the 600 its check allows',
      cause: 'late',
    });
    expect(canaryTime({ at: '2026-01-31T12:01:01Z' }, now, maxAge)).toEqual({
      refused: "its data.at is 61 seconds ahead of the daemon's clock",
      cause: 'ahead',
    });
  });

  test('tells the seconds past a limit rounded up, never as the limit itself', () => {
    expect(canaryTime({ at: '2026-01-31T11:49:59.600Z' }, now, maxAge)).toMatchObject({
      refused: 'it is 601 seconds old, past the 600 its check allows',
    });
    expect(canaryTime({ at: '2026-01-31T12:01:00.400Z' }, now, maxAge)).toMatchObject({
      refused: "its data.at is 61 seconds ahead of the daemon's clock",
    });
  });
});
