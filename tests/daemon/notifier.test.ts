import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { sendNotification } from '../../src/daemon/channels.ts';
import type { DaemonChannel, DaemonRoute, DaemonRule } from '../../src/daemon/config.ts';
import type { Batch } from '../../src/daemon/events.ts';
import type { Notification } from '../../src/daemon/notifications.ts';
import {
  type DeliveryOutcome,
  type DeliveryWatch,
  MAX_HELD_SESSIONS,
  MAX_QUEUED,
  Notifier,
  testChannels,
} from '../../src/daemon/notifier.ts';
import type { OutputRecord } from '../../src/daemon/supervisor.ts';

interface Received {
  path: string;
  headers: Headers;
  body: string;
}

const servers: { stop: (force?: boolean) => unknown }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

// A receiver on this host that answers each request as `answer` says.
const receiver = (
  answer: (index: number) => Response | Promise<Response> = () => new Response('ok'),
) => {
  const received: Received[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      const body = await request.text();
      received.push({ path: new URL(request.url).pathname, headers: request.headers, body });
      return answer(received.length - 1);
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/`, received };
};

// A port nothing listens on.
const closedUrl = (): string => {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const url = `http://127.0.0.1:${server.port}/`;
  server.stop(true);
  return url;
};

const until = async (done: () => boolean, ms = 5_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(5);
  }
};

const KEY = 'k'.repeat(32);
const TOKEN = '123456:telegram-bot-token';

const webhook = (url: string, extra: Partial<DaemonChannel> = {}): DaemonChannel => ({
  id: 'siem',
  type: 'webhook',
  url,
  secret: KEY,
  perMinute: 600,
  ...extra,
});

const notification = (extra: Partial<Notification> = {}): Notification => ({
  id: 'd'.repeat(24),
  type: 'finding',
  severity: 'high',
  routeSeverity: 'high',
  rule: 'ssh',
  preset: 'defensive',
  source: 'wazuh',
  session: 'a1b2c3d4e5f6',
  reason: 'done',
  title: 'Repeated SSH failures',
  at: '2026-12-01T12:00:00.000Z',
  ...extra,
});

const signal = () => AbortSignal.timeout(2_000);

describe('sendNotification', () => {
  test('signs a webhook body with the time it was made, and names the delivery', async () => {
    const { url, received } = receiver();
    const sent = await sendNotification(webhook(url), notification(), '/r.jsonl', signal(), {
      now: () => 1_765_000_000_000,
    });
    expect(sent).toEqual({ ok: true });
    const [request] = received;
    const body = JSON.parse(request?.body ?? '{}');
    expect(body).toMatchObject({ v: 1, id: 'd'.repeat(24), type: 'finding', record: '/r.jsonl' });
    expect(request?.headers.get('x-nullrivet-delivery')).toBe('d'.repeat(24));
    expect(request?.headers.get('x-nullrivet-timestamp')).toBe('1765000000');
    const expected = createHmac('sha256', KEY).update(`1765000000.${request?.body}`).digest('hex');
    expect(request?.headers.get('x-nullrivet-signature')).toBe(`sha256=${expected}`);
  });

  test('publishes to ntfy as JSON, with no text of the model in a header', async () => {
    const { url, received } = receiver();
    const channel: DaemonChannel = {
      id: 'phone',
      type: 'ntfy',
      url,
      topic: 'sec',
      secret: 'tk_token',
      perMinute: 10,
    };
    const title = 'Header-Injection: yes';
    await sendNotification(
      channel,
      notification({ title, routeSeverity: 'critical' }),
      'stdout',
      signal(),
    );
    const [request] = received;
    expect(request?.path).toBe('/');
    expect(request?.headers.get('authorization')).toBe('Bearer tk_token');
    expect(
      [...(request?.headers.values() ?? [])].some((value) => value.includes('Injection')),
    ).toBe(false);
    expect(JSON.parse(request?.body ?? '{}')).toMatchObject({
      topic: 'sec',
      title: 'HIGH finding · ssh',
      priority: 5,
      message: expect.stringContaining(title),
    });
  });

  test('sends to Telegram as plain text, without a link preview', async () => {
    const { url, received } = receiver();
    const channel: DaemonChannel = {
      id: 'tg',
      type: 'telegram',
      url,
      secret: TOKEN,
      chat: '-100123',
      perMinute: 10,
    };
    await sendNotification(channel, notification(), 'stdout', signal());
    const [request] = received;
    expect(request?.path).toBe(`/bot${TOKEN}/sendMessage`);
    const body = JSON.parse(request?.body ?? '{}');
    expect(body).toEqual({
      chat_id: '-100123',
      text: expect.stringContaining('Repeated SSH failures'),
      link_preview_options: { is_disabled: true },
    });
    expect(body.parse_mode).toBeUndefined();
  });

  test('tells what may be tried again, and when the server asks for it', async () => {
    const answers = [
      new Response('', { status: 500 }),
      new Response('', { status: 429, headers: { 'retry-after': '2' } }),
      new Response(JSON.stringify({ ok: false, parameters: { retry_after: 3 } }), { status: 429 }),
      new Response('', { status: 401 }),
    ];
    const { url } = receiver((index) => answers[index] as Response);
    const tg: DaemonChannel = {
      id: 'tg',
      type: 'telegram',
      url,
      secret: TOKEN,
      chat: '1',
      perMinute: 10,
    };
    expect(await sendNotification(webhook(url), notification(), 'stdout', signal())).toEqual({
      ok: false,
      retry: true,
      error: 'the server answered HTTP 500',
    });
    expect(await sendNotification(webhook(url), notification(), 'stdout', signal())).toMatchObject({
      retry: true,
      retryAfterMs: 2_000,
    });
    expect(await sendNotification(tg, notification(), 'stdout', signal())).toMatchObject({
      retry: true,
      retryAfterMs: 3_000,
    });
    expect(await sendNotification(webhook(url), notification(), 'stdout', signal())).toEqual({
      ok: false,
      retry: false,
      error: 'the server answered HTTP 401',
    });
  });

  test('says why a request failed without its URL, which holds the bot token', async () => {
    const tg: DaemonChannel = {
      id: 'tg',
      type: 'telegram',
      url: closedUrl(),
      secret: TOKEN,
      chat: '1',
      perMinute: 10,
    };
    const sent = await sendNotification(tg, notification(), 'stdout', signal(), {
      secrets: [{ value: TOKEN, what: 'credential of the channel tg' }],
    });
    expect(sent).toMatchObject({ ok: false, retry: true });
    expect(JSON.stringify(sent)).not.toContain('telegram-bot-token');
    expect(JSON.stringify(sent)).not.toContain('127.0.0.1');
  });
});

const rule = (extra: Partial<DaemonRule> = {}): DaemonRule => ({
  id: 'ssh',
  source: 'wazuh',
  preset: 'defensive',
  cwd: '/srv/app',
  model: 'ollama/qwen3-coder',
  objective: 'Investigate.',
  batch: { events: 10, seconds: 60, bytes: 65_536 },
  dedupSeconds: 0,
  timeoutMs: 60_000,
  maxTokens: 100_000,
  vm: false,
  ...extra,
});

const findingRecord = (
  severity: string,
  category = 'authentication',
  title = 'A finding',
): OutputRecord =>
  ({
    v: 1,
    type: 'session',
    id: 'a1b2c3d4e5f6',
    rule: 'ssh',
    preset: 'defensive',
    exit: 0,
    reason: 'done',
    codes: [],
    findings: [{ title, category, severity, modelSeverity: severity }],
    evidence: null,
  }) as unknown as OutputRecord;

const keyed = (key: string): Batch => ({
  rule: rule(),
  events: [{ source: 'wazuh', key, line: '{}' }],
});

const titleOf = (request: Received | undefined): string =>
  (JSON.parse(request?.body ?? '{}') as { title?: string }).title ?? '';

const TIMING = { attemptMs: 1_000, backoffMs: [10, 10, 10], maxRetryAfterMs: 50 };

// A watch that keeps what it is told: each delivery with the ends it was given, so that a second
// end shows.
const watching = () => {
  const made: [string, Batch | undefined][] = [];
  const taken: {
    channel: string;
    type: string;
    title: string;
    held: string[];
    ends: [DeliveryOutcome, number][];
  }[] = [];
  const watch: DeliveryWatch = {
    made: (notification, batch) => made.push([notification.title, batch]),
    taken: (channel, notification, held) => {
      const delivery = {
        channel,
        type: notification.type,
        title: notification.title,
        held: held.map((other) => other.session ?? ''),
        ends: [] as [DeliveryOutcome, number][],
      };
      taken.push(delivery);
      return { ended: (outcome, attempts) => delivery.ends.push([outcome, attempts]) };
    },
  };
  return { watch, made, taken };
};

const notifierOf = (
  channels: DaemonChannel[],
  routes: DaemonRoute[],
  extra: { now?: () => number; rules?: DaemonRule[]; watch?: DeliveryWatch } = {},
) => {
  const failed: OutputRecord[] = [];
  const notifier = new Notifier({
    config: { rules: extra.rules ?? [rule()], notifications: { channels, routes } },
    write: (record) => failed.push(record),
    secrets: [{ value: TOKEN, what: 'credential of the channel tg' }],
    timing: TIMING,
    ...(extra.now === undefined ? {} : { now: extra.now }),
    ...(extra.watch === undefined ? {} : { watch: extra.watch }),
  });
  return { notifier, failed };
};

describe('Notifier', () => {
  test('sends a notification to the channels its routes name, each once, from its severity', async () => {
    const a = receiver();
    const b = receiver();
    const { notifier } = notifierOf(
      [webhook(a.url, { id: 'a' }), webhook(b.url, { id: 'b' })],
      [
        { events: ['finding'], minSeverity: 'high', channels: ['a', 'b'] },
        { events: ['finding', 'session.failed'], channels: ['a'] },
      ],
    );
    notifier.observe(findingRecord('high'));
    notifier.observe(findingRecord('medium', 'other'));
    notifier.observe({ type: 'input.closed' });
    await notifier.drain(5_000);
    expect(a.received.map((request) => JSON.parse(request.body).severity)).toEqual([
      'high',
      'medium',
    ]);
    expect(b.received.map((request) => JSON.parse(request.body).severity)).toEqual(['high']);
    expect(notifier.stats().channels).toEqual({
      a: { sent: 2, failed: 0, dropped: 0, limited: 0, suppressed: 0 },
      b: { sent: 1, failed: 0, dropped: 0, limited: 0, suppressed: 0 },
    });
  });

  test('tells the watch of each notification made, with its batch, and of each delivery to its end', async () => {
    const up = receiver();
    const down = closedUrl();
    const { watch, made, taken } = watching();
    const { notifier } = notifierOf(
      [webhook(up.url, { id: 'up' }), webhook(down, { id: 'down' })],
      [{ events: ['finding', 'input.closed'], channels: ['up', 'down'] }],
      { watch },
    );
    const batch = { ...keyed('k'), receivedAt: 123_456.5 };
    notifier.observe(findingRecord('high'), batch);
    notifier.observe({ type: 'input.closed', input: 'stdin' });
    // A repeat a channel holds back, of one delivered or still to be sent, is not taken.
    notifier.observe(findingRecord('high'), batch);
    await notifier.drain(5_000);
    expect(made).toEqual([
      ['A finding', batch],
      ["the daemon's input stdin closed", undefined],
      ['A finding', batch],
    ]);
    // Each delivery ends once: delivered, or given up after its attempts.
    expect(taken.map(({ channel, type, ends }) => [channel, type, ends])).toEqual([
      ['up', 'finding', [['sent', 1]]],
      ['down', 'finding', [['failed', 4]]],
      ['up', 'input.closed', [['sent', 1]]],
      ['down', 'input.closed', [['failed', 4]]],
    ]);
    expect(notifier.stats().channels.up?.suppressed).toBe(1);
    expect(notifier.stats().channels.down?.suppressed).toBe(1);
  });

  test('gives the watch, with the summary of a minute, a notification of each session it held back', async () => {
    let now = 0;
    const { url, received } = receiver();
    const { watch, taken } = watching();
    const { notifier } = notifierOf(
      [webhook(url, { perMinute: 2 })],
      [{ events: ['finding', 'input.closed'], channels: ['siem'] }],
      { now: () => now, watch },
    );
    const of = (session: string) =>
      ({ ...findingRecord('low'), id: session }) as unknown as OutputRecord;
    notifier.observe(of('s-sent-1'));
    notifier.observe(of('s-sent-2'));
    // Past the limit: a session held back twice is named once, the daemon's own not at all.
    notifier.observe(of('s0'));
    notifier.observe(of('s0'));
    notifier.observe({ type: 'input.closed', input: 'stdin' });
    for (let index = 1; index <= MAX_HELD_SESSIONS + 5; index += 1)
      notifier.observe(of(`s${index}`));
    await until(() => received.length === 2);
    now = 60_000;
    notifier.tick();
    await until(() => received.length === 3);
    // The next minute's summary names only the sessions that minute held back.
    notifier.observe(of('s-next-1'));
    notifier.observe(of('s-next-2'));
    await until(() => received.length === 4);
    now = 120_000;
    notifier.tick();
    await until(() => received.length === 5);
    await notifier.drain(5_000);
    expect(taken.map(({ type }) => type)).toEqual([
      'finding',
      'finding',
      'notifications.limited',
      'finding',
      'notifications.limited',
    ]);
    const summary = taken[2];
    expect(summary?.held).toEqual(
      Array.from({ length: MAX_HELD_SESSIONS }, (_, index) => `s${index}`),
    );
    expect(summary?.ends).toEqual([['sent', 1]]);
    expect(taken[4]?.held).toEqual(['s-next-2']);
  });

  test('sends dropped events to a route of grave notifications when a grave one was dropped', async () => {
    const { url, received } = receiver();
    const { notifier } = notifierOf(
      [webhook(url)],
      [{ events: ['events.dropped'], minSeverity: 'high', channels: ['siem'] }],
    );
    notifier.observe({ type: 'events.dropped', stopped: 4 });
    notifier.observe({ type: 'events.dropped', stopped: 2, severity: 'critical' });
    await notifier.drain(5_000);
    expect(received.map((request) => JSON.parse(request.body))).toEqual([
      expect.objectContaining({ type: 'events.dropped', routeSeverity: 'critical' }),
    ]);
  });

  test("routes a finding by its rule's maxSeverity", async () => {
    const { url, received } = receiver();
    const { notifier } = notifierOf(
      [webhook(url)],
      [{ events: ['finding'], minSeverity: 'high', channels: ['siem'] }],
      { rules: [rule({ maxSeverity: 'medium' })] },
    );
    notifier.observe(findingRecord('critical'));
    await notifier.drain(5_000);
    expect(received).toEqual([]);
  });

  test('sends a repeat within ten minutes only when it routes higher', async () => {
    let now = 0;
    const { url, received } = receiver();
    const { notifier } = notifierOf([webhook(url)], [{ events: ['finding'], channels: ['siem'] }], {
      now: () => now,
    });
    notifier.observe(findingRecord('medium'), keyed('10.0.0.7'));
    notifier.observe(findingRecord('medium'), keyed('10.0.0.7'));
    notifier.observe(findingRecord('high'), keyed('10.0.0.7'));
    notifier.observe(findingRecord('high'), keyed('10.0.0.7'));
    // The hold runs from the delivery.
    await until(() => received.length === 2);
    now = 10 * 60_000;
    notifier.tick();
    notifier.observe(findingRecord('medium'), keyed('10.0.0.7'));
    // Without keys, nothing tells a repeat.
    notifier.observe(findingRecord('low'));
    notifier.observe(findingRecord('low'));
    await notifier.drain(5_000);
    expect(received.map((request) => JSON.parse(request.body).severity)).toEqual([
      'medium',
      'high',
      'medium',
      'low',
      'low',
    ]);
    expect(notifier.stats().channels.siem?.suppressed).toBe(2);
  });

  test('tries again after a failure, with the same delivery id, and tells one given up', async () => {
    const flaky = receiver((index) => new Response('', { status: index < 2 ? 503 : 200 }));
    const down = receiver(() => new Response('', { status: 500 }));
    const refusing = receiver(() => new Response('', { status: 403 }));
    const { notifier, failed } = notifierOf(
      [
        webhook(flaky.url, { id: 'flaky' }),
        webhook(down.url, { id: 'down' }),
        webhook(refusing.url, { id: 'refusing' }),
      ],
      [{ events: ['finding'], channels: ['flaky', 'down', 'refusing'] }],
    );
    notifier.observe(findingRecord('high'));
    await notifier.drain(5_000);
    expect(flaky.received).toHaveLength(3);
    expect(
      new Set(flaky.received.map((request) => request.headers.get('x-nullrivet-delivery'))).size,
    ).toBe(1);
    expect(down.received).toHaveLength(4);
    expect(refusing.received).toHaveLength(1);
    expect(failed).toEqual([
      expect.objectContaining({
        type: 'notification.failed',
        channel: 'refusing',
        attempts: 1,
        error: 'the server answered HTTP 403',
        kind: 'finding',
        rule: 'ssh',
      }),
      expect.objectContaining({
        type: 'notification.failed',
        channel: 'down',
        attempts: 4,
        error: 'the server answered HTTP 500',
      }),
    ]);
    expect(notifier.stats().channels.flaky).toMatchObject({ sent: 1, failed: 0 });
  });

  test('counts a channel as failing from a notification given up until one is delivered', async () => {
    let up = false;
    const flaky = receiver(() => new Response('', { status: up ? 200 : 403 }));
    const { notifier } = notifierOf(
      [webhook(flaky.url)],
      [{ events: ['finding'], channels: ['siem'] }],
    );
    expect(notifier.failing()).toEqual([]);
    notifier.observe(findingRecord('high'));
    await until(() => notifier.stats().channels.siem?.failed === 1);
    expect(notifier.failing()).toEqual(['siem']);
    up = true;
    notifier.observe(findingRecord('high', 'other'));
    await until(() => notifier.stats().channels.siem?.sent === 1);
    expect(notifier.failing()).toEqual([]);
    await notifier.drain(1_000);
  });

  test("tells what a minute held back past a channel's limit as one message at its end", async () => {
    let now = 0;
    const { url, received } = receiver();
    const { notifier } = notifierOf(
      [webhook(url, { perMinute: 2 })],
      [{ events: ['finding'], channels: ['siem'] }],
      {
        now: () => now,
      },
    );
    for (const severity of ['low', 'low', 'medium', 'high', 'low'])
      notifier.observe(findingRecord(severity));
    await until(() => received.length === 2);
    now = 60_000;
    notifier.tick();
    await until(() => received.length === 3);
    expect(JSON.parse(received[2]?.body ?? '{}')).toMatchObject({
      type: 'notifications.limited',
      severity: 'high',
      title: '+3 notifications from the rule ssh',
    });
    expect(notifier.stats().channels.siem?.limited).toBe(3);
    await notifier.drain(5_000);
  });

  test('drops the least severe of a full queue, never a critical one for less', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { url, received } = receiver(async () => {
      await held;
      return new Response('ok');
    });
    const { watch, taken } = watching();
    const { notifier } = notifierOf([webhook(url)], [{ events: ['finding'], channels: ['siem'] }], {
      watch,
    });
    // The first is under way; the queue fills behind it.
    notifier.observe(findingRecord('critical', 'c', 'first'));
    await until(() => received.length === 1);
    for (let index = 0; index < MAX_QUEUED - 1; index += 1)
      notifier.observe(findingRecord('low', 'c', `low ${index}`));
    notifier.observe(findingRecord('critical', 'c', 'kept'));
    // Full of low ones and a critical one: a medium one takes a low one's place.
    notifier.observe(findingRecord('medium', 'c', 'medium'));
    // Nothing is less severe than a low one or a critical one.
    notifier.observe(findingRecord('low', 'c', 'too late'));
    expect(notifier.stats().channels.siem?.dropped).toBe(2);
    release();
    await notifier.drain(10_000);
    const titles = received.map((request) => JSON.parse(request.body).title);
    expect(titles).toContain('kept');
    expect(titles).toContain('medium');
    expect(titles).not.toContain('low 0');
    expect(titles).not.toContain('too late');
    // The one a graver one took the place of, and the one no place was found for, ended dropped.
    expect(
      taken
        .filter(({ ends }) => ends.some(([outcome]) => outcome === 'dropped'))
        .map(({ title, ends }) => [title, ends]),
    ).toEqual([
      ['low 0', [['dropped', 0]]],
      ['too late', [['dropped', 0]]],
    ]);
    expect(taken.every(({ ends }) => ends.length === 1)).toBe(true);
  }, 20_000);

  test('sends the gravest notification waiting first, and equal ones in the order they came', async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    // The first notification never goes through; its first attempt is answered once the others
    // wait.
    const channel = receiver((index) => {
      const down = titleOf(channel.received[index]) === 'under way';
      const response = down ? new Response('down', { status: 503 }) : new Response('ok');
      return index === 0 ? gate.then(() => response) : response;
    });
    const { notifier, failed } = notifierOf(
      [webhook(channel.url)],
      [{ events: ['finding'], channels: ['siem'] }],
    );
    notifier.observe(findingRecord('low', 'c', 'under way'));
    await until(() => channel.received.length === 1);
    notifier.observe(findingRecord('medium', 'c', 'medium first'));
    notifier.observe(findingRecord('low', 'c', 'low'));
    notifier.observe(findingRecord('critical', 'c', 'critical'));
    notifier.observe(findingRecord('medium', 'c', 'medium second'));
    open();
    await notifier.drain(10_000);
    // The one under way gives its turn to the graver ones between its attempts, not to one as
    // grave as itself, and takes it back with the attempts it made.
    expect(channel.received.map(titleOf)).toEqual([
      'under way',
      'critical',
      'medium first',
      'medium second',
      'under way',
      'under way',
      'under way',
      'low',
    ]);
    expect(failed).toEqual([
      expect.objectContaining({ attempts: 4, error: 'the server answered HTTP 503' }),
    ]);
  });

  test('a notification waiting for its next attempt gives its turn to a graver one at once', async () => {
    const channel = receiver((index) =>
      titleOf(channel.received[index]) === 'medium'
        ? new Response('down', { status: 503 })
        : new Response('ok'),
    );
    const failed: OutputRecord[] = [];
    const notifier = new Notifier({
      config: {
        rules: [rule()],
        notifications: {
          channels: [webhook(channel.url)],
          routes: [{ events: ['finding'], channels: ['siem'] }],
        },
      },
      write: (record) => failed.push(record),
      secrets: [],
      timing: { attemptMs: 1_000, backoffMs: [60_000, 60_000, 60_000], maxRetryAfterMs: 60_000 },
    });
    notifier.observe(findingRecord('medium', 'c', 'medium'));
    await until(() => channel.received.length === 1);
    // Its attempt failed, and it waits a minute for the next.
    await Bun.sleep(100);
    notifier.observe(findingRecord('critical', 'c', 'critical'));
    await until(() => channel.received.length === 2, 2_000);
    expect(channel.received.map(titleOf)).toEqual(['medium', 'critical']);
    // At the end, the one that gave its turn is told with the attempt it made.
    await notifier.drain(100);
    expect(failed).toEqual([
      expect.objectContaining({
        attempts: 1,
        error:
          'the daemon stopped before it was sent; its last attempt: the server answered HTTP 503',
      }),
    ]);
    expect(notifier.stats().channels.siem).toMatchObject({ sent: 1, failed: 1 });
  });

  test('holds the whole channel for the time a server asked it to wait, graver notifications included', async () => {
    const at: number[] = [];
    const channel = receiver((index) => {
      at.push(performance.now());
      return titleOf(channel.received[index]) === 'medium'
        ? new Response('', { status: 429, headers: { 'Retry-After': '1' } })
        : new Response('ok');
    });
    const notifier = new Notifier({
      config: {
        rules: [rule()],
        notifications: {
          channels: [webhook(channel.url)],
          routes: [{ events: ['finding'], channels: ['siem'] }],
        },
      },
      write: () => {},
      secrets: [],
      timing: { attemptMs: 1_000, backoffMs: [60_000, 60_000, 60_000], maxRetryAfterMs: 60_000 },
    });
    notifier.observe(findingRecord('medium', 'c', 'medium'));
    await until(() => channel.received.length === 1);
    await Bun.sleep(100);
    notifier.observe(findingRecord('critical', 'c', 'critical'));
    await until(() => channel.received.length === 2, 3_000);
    expect(channel.received.map(titleOf)).toEqual(['medium', 'critical']);
    // The critical one went first, but not before the second the server asked for.
    expect((at[1] as number) - (at[0] as number)).toBeGreaterThanOrEqual(900);
    await notifier.drain(100);
  });

  test('a channel that does not answer holds back neither another nor the end past its time', async () => {
    const stuck = receiver(() => new Promise<Response>(() => {}));
    const quick = receiver();
    const { notifier, failed } = notifierOf(
      [webhook(stuck.url, { id: 'stuck' }), webhook(quick.url, { id: 'quick' })],
      [{ events: ['finding'], channels: ['stuck', 'quick'] }],
    );
    notifier.observe(findingRecord('high', 'a'));
    notifier.observe(findingRecord('high', 'b'));
    await until(() => quick.received.length === 2);
    const started = Date.now();
    await notifier.drain(200);
    expect(Date.now() - started).toBeLessThan(2_000);
    // The one under way and the one waiting, each told as not sent.
    expect(notifier.stats().channels.stuck).toMatchObject({ sent: 0, failed: 2, dropped: 0 });
    expect(failed.map((record) => [record.channel, record.attempts, record.error])).toEqual([
      ['stuck', 0, 'the daemon stopped before it was sent'],
      ['stuck', 0, 'the daemon stopped before it was sent'],
    ]);
    notifier.observe(findingRecord('high', 'c'));
    expect(quick.received).toHaveLength(2);
  });
});

describe('testChannels', () => {
  test('sends one test notification to each channel and says what became of it', async () => {
    const { url, received } = receiver();
    const results = await testChannels(
      {
        rules: [rule()],
        notifications: {
          channels: [webhook(url, { id: 'up' }), webhook(closedUrl(), { id: 'gone' })],
          routes: [],
        },
      },
      [],
    );
    expect(results.map(({ channel, error }) => [channel.id, error === null])).toEqual([
      ['up', true],
      ['gone', false],
    ]);
    expect(JSON.parse(received[0]?.body ?? '{}')).toMatchObject({ type: 'test', severity: 'info' });
  });
});

describe('Notifier at its end', () => {
  test('tells a notification still being tried when the daemon stops, with its last error', async () => {
    const down = receiver(() => new Response('', { status: 502 }));
    const failed: OutputRecord[] = [];
    const { watch, taken } = watching();
    const notifier = new Notifier({
      watch,
      config: {
        rules: [rule()],
        notifications: {
          channels: [webhook(down.url)],
          routes: [{ events: ['finding'], channels: ['siem'] }],
        },
      },
      write: (record) => failed.push(record),
      secrets: [],
      timing: { attemptMs: 1_000, backoffMs: [60_000], maxRetryAfterMs: 60_000 },
    });
    notifier.observe(findingRecord('high'));
    await until(() => down.received.length === 1);
    await notifier.drain(100);
    expect(failed).toEqual([
      expect.objectContaining({
        channel: 'siem',
        attempts: 1,
        error:
          'the daemon stopped before it was sent; its last attempt: the server answered HTTP 502',
      }),
    ]);
    // A notification the stop kept from being sent says nothing of the channel.
    expect(notifier.failing()).toEqual([]);
    expect(taken.map(({ ends }) => ends)).toEqual([[['failed', 1]]]);
  });
});

describe('Notifier, at the edges', () => {
  test('takes a redirect as a final answer, and does not follow it', async () => {
    const { url, received } = receiver(
      () => new Response('', { status: 301, headers: { location: '/elsewhere' } }),
    );
    expect(await sendNotification(webhook(url), notification(), 'stdout', signal())).toEqual({
      ok: false,
      retry: false,
      error: 'the server answered HTTP 301',
    });
    expect(received.map((request) => request.path)).toEqual(['/']);
  });

  test("tells a minute held back past the limit in one message, whatever the rules' count", async () => {
    let now = 0;
    const { url, received } = receiver();
    const { notifier } = notifierOf(
      [webhook(url, { perMinute: 1 })],
      [{ events: ['finding', 'input.closed'], channels: ['siem'] }],
      { now: () => now, rules: [rule(), rule({ id: 'web' })] },
    );
    notifier.observe(findingRecord('low'));
    notifier.observe(findingRecord('low'));
    notifier.observe(findingRecord('low'));
    notifier.observe({ ...findingRecord('high'), rule: 'web' } as OutputRecord);
    notifier.observe({ type: 'input.closed' });
    now = 60_000;
    notifier.tick();
    await notifier.drain(5_000);
    expect(received).toHaveLength(2);
    expect(JSON.parse(received[1]?.body ?? '{}')).toMatchObject({
      type: 'notifications.limited',
      severity: 'high',
      title: '+4 notifications: 2 from the rule ssh, 1 from the rule web, 1 from the daemon',
    });
  });

  test('holds back no repeat of a notification no channel was given', async () => {
    let now = 0;
    const { url, received } = receiver();
    const { notifier } = notifierOf(
      [webhook(url, { perMinute: 2 })],
      [{ events: ['finding'], channels: ['siem'] }],
      { now: () => now },
    );
    notifier.observe(findingRecord('low', 'first'), keyed('a'));
    notifier.observe(findingRecord('low', 'unkeyed'));
    // Past the limit: only counted.
    notifier.observe(findingRecord('low', 'second'), keyed('a'));
    now = 2 * 60_000;
    // The summary takes the new minute's first place, the finding its second.
    notifier.observe(findingRecord('low', 'second'), keyed('a'));
    await notifier.drain(5_000);
    expect(received.map((request) => JSON.parse(request.body).type)).toEqual([
      'finding',
      'finding',
      'notifications.limited',
      'finding',
    ]);
    expect(notifier.stats().channels.siem?.suppressed).toBe(0);
  });

  test('ends a minute and a hold that a clock set back would keep', async () => {
    let now = 3_600_000;
    const { url, received } = receiver();
    const { notifier } = notifierOf(
      [webhook(url, { perMinute: 2 })],
      [{ events: ['finding'], channels: ['siem'] }],
      { now: () => now },
    );
    notifier.observe(findingRecord('low'), keyed('a'));
    notifier.observe(findingRecord('low', 'unkeyed'));
    notifier.observe(findingRecord('low', 'limited'));
    // Delivered an hour ahead of the clock as it is set back.
    await until(() => received.length === 2);
    now = 0;
    notifier.tick();
    // The hold made an hour ahead is over, and so is the minute.
    notifier.observe(findingRecord('low'), keyed('a'));
    await notifier.drain(5_000);
    expect(received.map((request) => JSON.parse(request.body).type)).toEqual([
      'finding',
      'finding',
      'notifications.limited',
      'finding',
    ]);
  });

  test('ends past its time even when an attempt does not return on its signal', async () => {
    const failed: OutputRecord[] = [];
    const notifier = new Notifier({
      config: {
        rules: [rule()],
        notifications: {
          channels: [webhook('http://127.0.0.1:9/')],
          routes: [{ events: ['finding'], channels: ['siem'] }],
        },
      },
      write: (record) => failed.push(record),
      secrets: [],
      fetch: (() => new Promise<Response>(() => {})) as unknown as typeof fetch,
      timing: TIMING,
    });
    notifier.observe(findingRecord('high'));
    const started = Date.now();
    await notifier.drain(50);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe('Notifier, repeats by channel', () => {
  test('gives a channel that failed a notification its repeat, and holds it back from one that delivered it', async () => {
    const ok = receiver();
    const refusing = receiver(() => new Response('', { status: 403 }));
    const { notifier } = notifierOf(
      [webhook(ok.url, { id: 'ok' }), webhook(refusing.url, { id: 'refusing' })],
      [{ events: ['finding'], channels: ['ok', 'refusing'] }],
    );
    notifier.observe(findingRecord('high'), keyed('a'));
    await until(() => ok.received.length === 1 && refusing.received.length === 1);
    await until(() => notifier.stats().channels.refusing?.failed === 1);
    notifier.observe(findingRecord('high'), keyed('a'));
    await notifier.drain(5_000);
    expect(ok.received).toHaveLength(1);
    expect(refusing.received).toHaveLength(2);
    expect(notifier.stats().channels).toMatchObject({
      ok: { sent: 1, suppressed: 1 },
      refusing: { failed: 2, suppressed: 0 },
    });
  });

  test('holds a repeat back while the first is still to be sent, and no longer once it is dropped', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { url, received } = receiver(async () => {
      await held;
      return new Response('ok');
    });
    const { notifier } = notifierOf([webhook(url)], [{ events: ['finding'], channels: ['siem'] }]);
    notifier.observe(findingRecord('high', 'c', 'under way'));
    await until(() => received.length === 1);
    // The first of the queue, and the first a fuller queue drops.
    notifier.observe(findingRecord('low', 'c', 'keyed'), keyed('k'));
    notifier.observe(findingRecord('low', 'c', 'keyed'), keyed('k'));
    expect(notifier.stats().channels.siem?.suppressed).toBe(1);
    for (let index = 0; index < MAX_QUEUED - 1; index += 1) {
      notifier.observe(findingRecord('low', 'c', `low ${index}`));
    }
    notifier.observe(findingRecord('medium', 'c', 'medium'));
    // The dropped one holds nothing back: its repeat is weighed again, and dropped as a low one.
    notifier.observe(findingRecord('low', 'c', 'keyed'), keyed('k'));
    expect(notifier.stats().channels.siem).toMatchObject({ suppressed: 1, dropped: 2 });
    release();
    await notifier.drain(10_000);
  }, 20_000);

  test("keeps a share of each minute's places for critical notifications", async () => {
    const { url, received } = receiver();
    const { notifier } = notifierOf(
      [webhook(url, { perMinute: 5 })],
      [{ events: ['finding'], channels: ['siem'] }],
      { now: () => 0 },
    );
    for (let index = 0; index < 6; index += 1)
      notifier.observe(findingRecord('high', 'c', `high ${index}`));
    notifier.observe(findingRecord('critical', 'c', 'critical'));
    notifier.observe(findingRecord('critical', 'c', 'too many'));
    await until(() => received.length === 5);
    const titles = received.map((request) => JSON.parse(request.body).title);
    // Four of five places for the others; the last for the critical one, within the limit. The
    // critical one is sent as soon as the first is, before the others that waited.
    expect(titles).toEqual(['high 0', 'critical', 'high 1', 'high 2', 'high 3']);
    expect(notifier.stats().channels.siem?.limited).toBe(3);
    await notifier.drain(5_000);
  });
});

describe("a channel kept from the model's text", () => {
  test("gets a finding without its title, and the runtime's own notifications whole", async () => {
    const hook = receiver();
    const phone = receiver();
    const { notifier } = notifierOf(
      [
        webhook(hook.url, { id: 'hook', modelText: false }),
        {
          id: 'phone',
          type: 'ntfy',
          url: phone.url,
          topic: 'sec',
          perMinute: 10,
          modelText: false,
        },
      ],
      [{ events: ['finding', 'input.closed'], channels: ['hook', 'phone'] }],
    );
    notifier.observe(findingRecord('high', 'c', 'Token sk-project-secret found in config.py'));
    notifier.observe({ type: 'input.closed', input: 'stdin' });
    await notifier.drain(5_000);
    const bodies = [...hook.received, ...phone.received].map((request) => request.body);
    expect(bodies.join('\n')).not.toContain('sk-project-secret');
    expect(JSON.parse(hook.received[0]?.body ?? '{}')).toMatchObject({
      type: 'finding',
      title: 'a high finding; its title, written by the model, is in the record and not sent here',
    });
    expect(JSON.parse(hook.received[0]?.body ?? '{}').titleFromModel).toBeUndefined();
    expect(JSON.parse(hook.received[1]?.body ?? '{}').title).toBe(
      "the daemon's input stdin closed",
    );
  });
});
