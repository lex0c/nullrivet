// A synthetic load for the dashboards of the observability stack. Daemons of the compiled executable
// export to the stack, with a local stand-in for the model and local receivers for the channels,
// the heartbeat and the canaries, made to give the panels data. Three instances run: one restarted
// once, and one beside it, without a host name, held back by its hourly budget and stopped with a
// session running. A round takes about three minutes; --rounds repeats it with new instances, so
// that a graph's intervals hold more than one. Each run declares a namespace of its own, which the
// dashboards' filter selects. It prints the namespace, the period and what the daemons' records
// counted, all instances together: what the dashboards must show for that namespace and period.
//
//   bun scripts/dashboard-load.ts [--rounds 1] [--namespace load-<uuid>]
//     [--environment validation] [--host validation-a] [--executable dist/nullrivet]
//     [--collector http://127.0.0.1:4318]

import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const option = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (process.argv[at + 1] ?? fallback);
};
const executable = resolve(option('executable', 'dist/nullrivet'));
const COLLECTOR = option('collector', 'http://127.0.0.1:4318');
const ROUNDS = Number(option('rounds', '1'));
const NAMESPACE = option('namespace', `load-${randomUUID()}`);
const ENVIRONMENT = option('environment', 'validation');
const HOST = option('host', 'validation-a');
if (!Number.isInteger(ROUNDS) || ROUNDS < 1 || ROUNDS > 100) {
  throw new Error('--rounds must be a whole number from 1 to 100');
}

type Json = Record<string, unknown>;

interface ChatMessage {
  role: string;
  content?: string;
  tool_calls?: { function: { name: string } }[];
}

// The stand-in for Ollama's chat endpoint. A session's plan is in its event's data, as words:
// `id=N` names it, `steps=N` the tool calls before its finding (a file read, a read of a file that
// does not exist, a search, in turn), `severity=S` its finding's (`none` for no finding),
// `title=T` the finding's title, `delay=MS` the wait before each answer, `big` reads of a large
// file, which fill the context, `throttle` and `overload` a first attempt of each request answered
// with 429 or 503, `cut` a first attempt of each request answered with an empty stream, and
// `refuse` every attempt answered with 400.
// The summary request of a compaction is answered with a summary, after which the session ends.
const COMPACTED = 'LOAD-compacted';
const SUMMARY_SECTIONS = [
  'GOAL',
  'CONSTRAINTS',
  'NEXT',
  'PROGRESS',
  'ERRORS',
  'DECISIONS',
  'ANCHORS',
  'REJECTED',
];
const failedOnce = new Set<string>();
const model = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  idleTimeout: 0,
  async fetch(request) {
    if (new URL(request.url).pathname !== '/api/chat') return new Response('', { status: 404 });
    const body = (await request.json()) as { messages: ChatMessage[] };
    const text = (role: string): string =>
      body.messages
        .filter((message) => message.role === role)
        .map((message) => message.content ?? '')
        .join('\n');
    const plan = text('user');
    const word = (name: string): string | undefined =>
      new RegExp(`\\b${name}=([\\w-]+)`).exec(plan)?.[1];
    const flag = (name: string): boolean => new RegExp(`\\b${name}\\b`).test(plan);
    const id = word('id') ?? 'periodic';
    await Bun.sleep(Number(word('delay') ?? 0) + Math.floor(Math.random() * 300));
    const fingerprint = `${id}:${body.messages.length}`;
    if (flag('refuse')) return Response.json({ error: 'refused by the load' }, { status: 400 });
    if (flag('cut') && !failedOnce.has(`cut:${fingerprint}`)) {
      failedOnce.add(`cut:${fingerprint}`);
      return new Response('', { headers: { 'content-type': 'application/x-ndjson' } });
    }
    for (const [name, status] of [
      ['throttle', 429],
      ['overload', 503],
    ] as const) {
      if (flag(name) && !failedOnce.has(`${name}:${fingerprint}`)) {
        failedOnce.add(`${name}:${fingerprint}`);
        return Response.json({ error: `${name} by the load` }, { status });
      }
    }
    const summary = text('system').includes('You maintain the working summary');
    const compacted = body.messages.some((message) => message.content?.includes(COMPACTED));
    const reported = body.messages.some((message) =>
      message.tool_calls?.some((call) => call.function.name === 'report_finding'),
    );
    const done = body.messages.filter((message) => message.role === 'tool').length;
    const steps = Number(word('steps') ?? '1');
    const severity = word('severity') ?? 'medium';
    const call = (name: string, args: Json) => ({
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name, arguments: args } }],
    });
    const tool = (): Json => {
      if (flag('big') || done % 3 === 0) {
        return call('read_file', { path: flag('big') ? 'big.txt' : 'notes.txt' });
      }
      return done % 3 === 1
        ? call('read_file', { path: 'missing.txt' })
        : call('grep', { pattern: 'Failed password', path: '.' });
    };
    const message = summary
      ? {
          role: 'assistant',
          content: SUMMARY_SECTIONS.map((section) => `${section}:\n${COMPACTED} ${section}.`).join(
            '\n',
          ),
        }
      : !compacted && done < steps
        ? tool()
        : !reported && severity !== 'none'
          ? call('report_finding', {
              title: `Load finding ${word('title') ?? id}`,
              severity,
              category: 'authentication',
              summary: 'A finding of the synthetic load.',
            })
          : { role: 'assistant', content: 'Load report.' };
    const lines = [
      { message },
      {
        done: true,
        done_reason: 'stop',
        prompt_eval_count: Math.ceil(JSON.stringify(body.messages).length / 4),
        eval_count: 24,
      },
    ];
    return new Response(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, {
      headers: { 'content-type': 'application/x-ndjson' },
    });
  },
});

// A receiver whose nth request, from 1, is answered with the status `answer` gives.
const receiver = (answer: (nth: number) => number) => {
  let count = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      await request.arrayBuffer();
      count += 1;
      return new Response('', { status: answer(count) });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/`, stop: () => server.stop(true) };
};

// Every third request answered 503, retried; the first two answered 400, given up; every request
// taken, past a limit of two a minute; the second beat and the second canary's post refused.
const siem = receiver((nth) => (nth % 3 === 0 ? 503 : 200));
const pager = receiver((nth) => (nth <= 2 ? 400 : 200));
const chat = receiver(() => 200);
const heartbeat = receiver((nth) => (nth === 2 ? 500 : 200));
const canary = receiver((nth) => (nth === 2 ? 500 : 200));

const SECRET = 'load-channel-secret-0123';

// Each daemon started, stopped and its folder removed when the load ends, whatever ended it: a
// periodic rule keeps a daemon whose input ended running, exporting to the stack.
const ends: (() => Promise<void>)[] = [];

interface Instance {
  write: (event: Json | string) => void;
  // Sessions of events ended, periodic ones left out.
  sessions: () => number;
  // Waits for `sessions` sessions of events to end, then drains as a stop of its service does: a
  // periodic rule keeps a daemon whose input ended running, and its session under way is cancelled.
  stop: (sessions?: number) => Promise<Json[]>;
}

const start = (name: string, config: Json, hostName?: string): Instance => {
  const base = mkdtempSync(join(tmpdir(), `nullrivet-load-${name}-`));
  const project = join(base, 'project');
  const home = join(base, 'home');
  mkdirSync(project);
  mkdirSync(home);
  writeFileSync(
    join(project, 'notes.txt'),
    'Dec 17 12:00:00 host sshd[100]: Failed password for root from 192.0.2.10 port 2222\n',
  );
  writeFileSync(
    join(project, 'big.txt'),
    Array.from(
      { length: 400 },
      (_, index) =>
        `Dec 17 12:00:${String(index % 60).padStart(2, '0')} host sshd[${1000 + index}]: Failed password for invalid user load from 192.0.2.${index % 250} port ${20_000 + index}`,
    ).join('\n'),
  );
  const output = join(base, 'records.jsonl');
  const file = join(base, 'daemon.json');
  writeFileSync(
    file,
    JSON.stringify({
      output,
      ...config,
      rules: (config.rules as Json[]).map((rule) => ({ cwd: project, preset: 'monitor', ...rule })),
      telemetry: {
        endpointEnv: 'OTLP_ENDPOINT',
        timeoutSeconds: 10,
        metrics: { intervalSeconds: 10 },
        traces: { sampleRate: 1 },
        resource: {
          'deployment.environment.name': ENVIRONMENT,
          'service.namespace': NAMESPACE,
          ...(hostName === undefined ? {} : { 'host.name': hostName }),
        },
      },
    }),
    { mode: 0o600 },
  );
  const daemon = Bun.spawn([executable, '--daemon', file], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      ...(process.env.XDG_RUNTIME_DIR === undefined
        ? {}
        : { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
      NULLRIVET_OLLAMA_BASE_URL: `http://127.0.0.1:${model.port}`,
      // A window small enough that reading the large file twice calls for a compaction.
      NULLRIVET_OLLAMA_NUM_CTX: '16384',
      OTLP_ENDPOINT: COLLECTOR,
      SIEM_HMAC: SECRET,
      PAGER_HMAC: SECRET,
      CHAT_HMAC: SECRET,
      HEARTBEAT_URL: heartbeat.url,
      CANARY_URL: canary.url,
    },
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'pipe',
  });
  ends.push(async () => {
    daemon.kill('SIGTERM');
    await daemon.exited;
    rmSync(base, { recursive: true, force: true });
  });
  const stderr = new Response(daemon.stderr).text();
  const records = (): Json[] => {
    try {
      return readFileSync(output, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Json);
    } catch {
      return [];
    }
  };
  const eventSessions = (): number =>
    records().filter((record) => record.type === 'session' && (record.events as number) > 0).length;
  return {
    write: (event) => {
      daemon.stdin.write(`${typeof event === 'string' ? event : JSON.stringify(event)}\n`);
      daemon.stdin.flush();
    },
    sessions: eventSessions,
    stop: async (sessions) => {
      if (sessions !== undefined) {
        await until(() => eventSessions() >= sessions, 180_000);
        if (eventSessions() < sessions) {
          throw new Error(`the daemon ${name} ended ${eventSessions()} of ${sessions} sessions`);
        }
      }
      daemon.kill('SIGTERM');
      const code = await daemon.exited;
      const all = records();
      rmSync(base, { recursive: true, force: true });
      if (code !== 0) throw new Error(`the daemon ${name} exited with ${code}: ${await stderr}`);
      return all;
    },
  };
};

let sent = 0;
const event = (source: string, data: string, severity = 'medium', key?: string): Json => {
  sent += 1;
  return { source, key: key ?? `load-key-${sent}`, severity, data: `id=${sent} ${data}` };
};
const canaryAt = (key: string, ageSeconds: number): Json => ({
  source: 'canary.load',
  key,
  data: { at: new Date(Date.now() - ageSeconds * 1000).toISOString().replace(/\.\d+Z$/, 'Z') },
});
const until = async (check: () => boolean, ms: number): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await Bun.sleep(500);
};

// The instance restarted once: rules of two models, a periodic rule, deduplication, channels that
// fail, limit and suppress, a heartbeat and a canary check.
const MAIN = {
  concurrency: 3,
  budget: { sessionsPerHour: 1000, tokensPerHour: 100_000_000 },
  rules: [
    {
      id: 'ssh',
      source: 'sshd',
      model: 'ollama/qwen2.5-coder:7b',
      objective: 'Classify the authentication events in the input.',
      batch: { events: 1, seconds: 1 },
      dedupSeconds: 300,
      maxTokens: 10_000_000,
    },
    {
      id: 'web',
      source: 'nginx',
      model: 'ollama/llama3.1:8b',
      objective: 'Classify the web server events in the input.',
      batch: { events: 1, seconds: 1 },
      maxTokens: 10_000_000,
    },
    {
      id: 'app',
      source: 'app',
      model: 'ollama/qwen2.5-coder:7b',
      objective: 'Classify the application events in the input.',
      batch: { events: 1, seconds: 1 },
      maxTokens: 10_000_000,
    },
    {
      id: 'quota',
      source: 'quota',
      model: 'ollama/llama3.1:8b',
      objective: 'Classify the events in the input.',
      batch: { events: 1, seconds: 1 },
      maxTokens: 500,
    },
    {
      id: 'audit',
      every: '1m',
      model: 'ollama/qwen2.5-coder:7b',
      objective: 'Read notes.txt and record what needs attention.',
      maxTokens: 10_000_000,
    },
  ],
  notifications: {
    channels: [
      { id: 'siem', type: 'webhook', url: siem.url, secretEnv: 'SIEM_HMAC', perMinute: 30 },
      { id: 'pager', type: 'webhook', url: pager.url, secretEnv: 'PAGER_HMAC', perMinute: 30 },
      { id: 'chat', type: 'webhook', url: chat.url, secretEnv: 'CHAT_HMAC', perMinute: 2 },
    ],
    routes: [
      { events: ['finding'], minSeverity: 'high', channels: ['siem', 'pager'] },
      { events: ['finding'], channels: ['chat'] },
      { events: ['session.failed', 'alert.unconfirmed'], channels: ['siem'] },
    ],
  },
  heartbeat: { urlEnv: 'HEARTBEAT_URL', intervalSeconds: 30 },
  canaries: [{ source: 'canary.load', key: HOST, urlEnv: 'CANARY_URL', maxAgeSeconds: 120 }],
};

// The instance held back by its hourly budget: three sessions an hour.
const HELD = {
  concurrency: 4,
  budget: { sessionsPerHour: 3, tokensPerHour: 100_000_000 },
  rules: [
    {
      id: 'ssh',
      source: 'sshd',
      model: 'ollama/qwen2.5-coder:7b',
      objective: 'Classify the authentication events in the input.',
      batch: { events: 1, seconds: 1 },
      maxTokens: 10_000_000,
    },
  ],
};

const from = Date.now();
const records: Json[] = [];
const round = async (): Promise<void> => {
  const held = start('held', HELD);
  held.write(event('sshd', 'steps=1 severity=low', 'low'));
  held.write(event('sshd', 'steps=2 severity=medium'));
  held.write(event('sshd', 'steps=1 severity=high delay=120000'));
  await until(() => held.sessions() >= 2, 60_000);
  for (let index = 0; index < 3; index++) held.write(event('sshd', 'steps=1'));

  const first = start('main-1', MAIN, HOST);
  first.write(event('sshd', 'steps=2 severity=critical', 'high', 'load-repeat-key'));
  first.write(event('sshd', 'steps=1 severity=high throttle'));
  first.write(event('sshd', 'steps=3 severity=medium'));
  first.write(event('sshd', 'steps=1 severity=low', 'low'));
  first.write(event('sshd', 'steps=1 severity=info', 'info'));
  first.write(event('nginx', 'steps=2 severity=high overload delay=600'));
  first.write(event('nginx', 'steps=1 severity=none', 'high'));
  first.write(event('quota', 'steps=4 severity=medium'));
  first.write(event('app', 'steps=3 severity=medium big'));
  first.write(event('unclaimed', 'steps=1'));
  first.write('not an event');
  first.write(canaryAt(HOST, 0));
  await Bun.sleep(25_000);
  first.write(event('sshd', 'steps=2 severity=critical', 'high', 'load-repeat-key'));
  first.write(event('nginx', 'steps=1 refuse'));
  first.write(event('nginx', 'steps=1 severity=high title=repeat', 'medium', 'load-same-key'));
  first.write(canaryAt(HOST, 0));
  first.write(canaryAt(HOST, 600));
  first.write(canaryAt('validation-z', 0));
  await Bun.sleep(25_000);
  first.write(event('nginx', 'steps=1 severity=high title=repeat', 'medium', 'load-same-key'));
  first.write(event('sshd', 'steps=1 severity=critical delay=1500'));
  await Bun.sleep(20_000);
  first.write(canaryAt(HOST, 0));
  records.push(...(await held.stop()));
  await Bun.sleep(15_000);
  records.push(...(await first.stop(13)));

  const second = start('main-2', MAIN, HOST);
  second.write(event('sshd', 'steps=1 severity=critical'));
  second.write(event('sshd', 'steps=2 severity=high throttle'));
  second.write(event('nginx', 'steps=3 severity=medium overload'));
  second.write(event('app', 'steps=3 severity=low big', 'low'));
  second.write(event('quota', 'steps=4 severity=medium'));
  second.write(canaryAt(HOST, 0));
  await Bun.sleep(30_000);
  second.write(event('nginx', 'steps=1 severity=critical delay=2500'));
  second.write(event('sshd', 'steps=1 severity=medium cut'));
  await Bun.sleep(40_000);
  records.push(...(await second.stop(7)));
};
try {
  for (let index = 0; index < ROUNDS; index++) await round();
} finally {
  await Promise.all(ends.map((end) => end()));
  model.stop(true);
  for (const server of [siem, pager, chat, heartbeat, canary]) server.stop();
}
const to = Date.now();

// What the records counted, all instances together.
const add = (into: Record<string, number>, key: string, value = 1): void => {
  into[key] = (into[key] ?? 0) + value;
};
const counted = {
  sessions: {} as Record<string, number>,
  findings: {} as Record<string, number>,
  tokens: 0,
  events: { received: 0, deduplicated: 0, dropped: {} as Record<string, number> },
  started: 0,
  skipped: 0,
  notifications: {} as Record<string, number>,
  heartbeat: {} as Record<string, number>,
  canaries: {} as Record<string, number>,
  evidence: {} as Record<string, number>,
};
for (const record of records) {
  if (record.type === 'session') {
    add(counted.sessions, String(record.failure ?? record.reason ?? 'unknown'));
    for (const finding of record.findings as { severity: string }[]) {
      add(counted.findings, finding.severity);
    }
    const tokens = record.tokens as {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    };
    counted.tokens += tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    const evidence = record.evidence as { verified: string | null } | null;
    if (evidence !== null) add(counted.evidence, evidence.verified ?? 'unverified');
  }
}
for (const stats of records.filter((record) => record.type === 'stats')) {
  const events = stats.events as { received: number; deduplicated: number; dropped: Json };
  counted.events.received += events.received;
  counted.events.deduplicated += events.deduplicated;
  for (const [reason, value] of Object.entries(events.dropped)) {
    if (typeof value === 'number') add(counted.events.dropped, reason, value);
  }
  const sessions = stats.sessions as { started: number; skipped: number };
  counted.started += sessions.started;
  counted.skipped += sessions.skipped;
  const channels = (stats.notifications as { channels?: Record<string, Json> } | undefined)
    ?.channels;
  for (const [channel, outcomes] of Object.entries(channels ?? {})) {
    for (const [outcome, value] of Object.entries(outcomes)) {
      add(counted.notifications, `${channel} ${outcome}`, value as number);
    }
  }
  for (const [outcome, value] of Object.entries((stats.heartbeat as Json | undefined) ?? {})) {
    add(counted.heartbeat, outcome, value as number);
  }
  const canaries = stats.canaries as Json | undefined;
  for (const outcome of ['received', 'sent', 'failed', 'limited', 'refused', 'unknown']) {
    if (canaries !== undefined) add(counted.canaries, outcome, canaries[outcome] as number);
  }
}
console.log(JSON.stringify({ namespace: NAMESPACE, from, to, counted }));
