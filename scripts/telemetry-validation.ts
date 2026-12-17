// Validates the daemon's OpenTelemetry export end to end: a compiled executable, a local stand-in
// for the model, and a real Collector, Tempo and Prometheus, as observability/compose.yaml starts
// them. Each scenario prints what it measured as JSON lines, and exits 1 when a criterion failed.
//
//   docker compose -f observability/compose.yaml up -d
//   bun run build
//   bun scripts/telemetry-validation.ts <scenario> [--executable dist/nullrivet]
//
// Scenarios:
//   off         telemetry off, with OTEL_* variables naming a receiver that listens: no request
//   leak        sessions whose events, files, objective, model and channel hold markers, exported
//               over http/json and http/protobuf through a relay that keeps each body: no marker
//               in any body, and every export taken by the Collector
//   traces      bursts of concurrent sessions of known steps, with idle time between them: no
//               span dropped, and each session's trace read back from Tempo, whole and its own
//   shutdown    the stop with a receiver that never answers, against the stop without telemetry
//   overhead    the CPU time of the same sessions, the daemon's with its tasks' and sandboxes',
//               without telemetry and with metrics and traces of every session, the runs
//               alternated: under 5% more, with a receiver of this process that takes every
//               export (--receiver collector: the Collector, whose work and Tempo's then run beside
//               the sessions on this machine)
//   prometheus  a configuration of metrics alone, sent to Prometheus's own OTLP receiver
//   model       a few sessions with a real model, --model (an OpenRouter model by default, with
//               OPENROUTER_API_KEY): each trace's requests against the session's record
//
// Sessions run in the monitor preset's sandbox, so Bubblewrap is needed. No provider is reached
// but in the model scenario.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type SessionRecord, sessionFailed } from '../src/daemon/session.ts';

const option = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
};
const scenario = process.argv[2] ?? '';
const executable = resolve(option('executable', 'dist/nullrivet'));
const COLLECTOR = option('collector', 'http://127.0.0.1:4318');
const TEMPO = option('tempo', 'http://127.0.0.1:3200');
const PROMETHEUS = option('prometheus', 'http://127.0.0.1:9090');
const SCENARIOS = ['off', 'leak', 'traces', 'shutdown', 'overhead', 'prometheus', 'model'];
if (!SCENARIOS.includes(scenario) || !existsSync(executable)) {
  process.stderr.write(
    `usage: bun scripts/telemetry-validation.ts <${SCENARIOS.join('|')}> [--executable PATH]\n`,
  );
  process.exit(2);
}

const problems: string[] = [];
const expect = (ok: boolean, what: string): void => {
  if (!ok) problems.push(what);
};
const report = (line: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

type Json = Record<string, unknown>;

// The stand-in for Ollama's chat endpoint. A session's plan is in its event, `steps=N`: the model
// reads a file N times, one read in two of a file that does not exist, records a finding whose
// title holds N, and ends with a report. Every text it writes holds a marker.
const model = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request) {
    if (new URL(request.url).pathname !== '/api/chat') return new Response('', { status: 404 });
    const body = (await request.json()) as { messages: { role: string; content?: string }[] };
    const prompt = body.messages
      .filter((message) => message.role === 'user')
      .map((message) => message.content ?? '')
      .join('\n');
    const steps = Number(/steps=(\d+)/.exec(prompt)?.[1] ?? '1');
    const done = body.messages.filter((message) => message.role === 'tool').length;
    const call = (name: string, args: Json) => ({
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name, arguments: args } }],
    });
    const message =
      done < steps
        ? call('read_file', { path: done % 2 === 0 ? 'notes.txt' : 'MARKER-missing.txt' })
        : done === steps
          ? call('report_finding', {
              title: `MARKER-title steps=${steps}`,
              severity: 'medium',
              category: 'authentication',
              summary: 'MARKER-summary of the model.',
            })
          : { role: 'assistant', content: 'MARKER-report of the model.' };
    const lines = [
      { message },
      { done: true, done_reason: 'stop', prompt_eval_count: 120, eval_count: 12 },
    ];
    return new Response(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, {
      headers: { 'content-type': 'application/x-ndjson' },
    });
  },
});

// A receiver that keeps each request, answered as `answer` says.
const listen = (answer: (request: Request, body: Uint8Array) => Promise<Response> | Response) => {
  const received: { path: string; body: Uint8Array; status: number }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const body = new Uint8Array(await request.arrayBuffer());
      const response = await answer(request, body);
      received.push({ path: new URL(request.url).pathname, body, status: response.status });
      return response;
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, received, stop: () => server.stop(true) };
};

// Passes each request on to the Collector, and its answer back as it is.
const relay = () =>
  listen(async (request, body) => {
    const upstream = await fetch(`${COLLECTOR}${new URL(request.url).pathname}`, {
      method: 'POST',
      headers: { 'content-type': request.headers.get('content-type') ?? '' },
      body,
    });
    return new Response(await upstream.arrayBuffer(), {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') ?? '' },
    });
  });

// Takes connections and never answers.
const blackhole = async () => {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
};

const TICKS = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim());

// The CPU time of the daemon's own process, all its threads, and with it of the tasks and the
// sandboxes it waited for.
const cpuOf = (pid: number): { own: number; all: number } => {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat
    .slice(stat.lastIndexOf(')') + 2)
    .split(' ')
    .map(Number);
  const ms = (ticks: number): number => (ticks * 1000) / TICKS;
  const own = ms((fields[11] ?? 0) + (fields[12] ?? 0));
  return { own, all: own + ms((fields[13] ?? 0) + (fields[14] ?? 0)) };
};

interface Plan {
  // The rule's model; the stand-in by default.
  model?: string;
  telemetry?: Json;
  notifications?: Json;
  concurrency?: number;
  env?: Record<string, string>;
  // Each burst's events, the plan of a session each, written at once.
  bursts: string[][];
  // The time between two bursts, once the sessions of the one before have ended.
  gapMs?: number;
  // The time the daemon is left idle after the last session, before its stdin is closed.
  holdMs?: number;
}

interface Run {
  code: number | null;
  records: Json[];
  stderr: string;
  // The CPU time until the daemon's stdin was closed: its own, and with its tasks'.
  cpu: { own: number; all: number };
  // From the close of its stdin to its exit.
  stopMs: number;
}

const OBJECTIVE = 'MARKER-objective Classify the authentication events in the input.';

const runDaemon = async (plan: Plan): Promise<Run> => {
  const base = mkdtempSync(join(tmpdir(), 'nullrivet-telemetry-'));
  const project = join(base, 'project');
  const home = join(base, 'home');
  mkdirSync(project);
  mkdirSync(home);
  writeFileSync(
    join(project, 'notes.txt'),
    'MARKER-file Failed password for root from 198.51.100.23\naws_secret_access_key = MARKER-secret\n',
  );
  const output = join(base, 'records.jsonl');
  const config = join(base, 'daemon.json');
  writeFileSync(
    config,
    JSON.stringify({
      concurrency: plan.concurrency ?? 4,
      budget: { sessionsPerHour: 100_000, tokensPerHour: 1_000_000_000 },
      output,
      ...(plan.telemetry === undefined ? {} : { telemetry: plan.telemetry }),
      ...(plan.notifications === undefined ? {} : { notifications: plan.notifications }),
      rules: [
        {
          id: 'ssh',
          source: 'sshd',
          preset: 'monitor',
          cwd: project,
          model: plan.model ?? 'ollama/qwen2.5-coder:7b',
          objective: OBJECTIVE,
          batch: { events: 1, seconds: 1 },
          maxSteps: 500,
          maxTokens: 10_000_000,
        },
      ],
    }),
    { mode: 0o600 },
  );
  const daemon = Bun.spawn([executable, '--daemon', config], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      ...(process.env.XDG_RUNTIME_DIR === undefined
        ? {}
        : { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
      NULLRIVET_OLLAMA_BASE_URL: `http://127.0.0.1:${model.port}`,
      ...plan.env,
    },
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const stderr = new Response(daemon.stderr).text();
  const sessions = (): number => {
    try {
      return readFileSync(output, 'utf8')
        .split('\n')
        .filter((line) => line.includes('"type":"session"')).length;
    } catch {
      return 0;
    }
  };
  let written = 0;
  let sent = 0;
  for (const [index, burst] of plan.bursts.entries()) {
    if (index > 0) await Bun.sleep(plan.gapMs ?? 0);
    for (const data of burst) {
      sent += 1;
      daemon.stdin.write(
        `${JSON.stringify({ source: 'sshd', key: `MARKER-key-${sent}`, severity: 'medium', data })}\n`,
      );
    }
    daemon.stdin.flush();
    written += burst.length;
    const deadline = Date.now() + 600_000;
    while (sessions() < written && Date.now() < deadline && daemon.exitCode === null) {
      await Bun.sleep(100);
    }
  }
  await Bun.sleep(plan.holdMs ?? 0);
  const cpu = daemon.exitCode === null ? cpuOf(daemon.pid) : { own: Number.NaN, all: Number.NaN };
  const closed = performance.now();
  daemon.stdin.end();
  const code = await daemon.exited;
  const stopMs = performance.now() - closed;
  const records = readFileSync(output, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Json);
  rmSync(base, { recursive: true, force: true });
  return { code, records, stderr: await stderr, cpu, stopMs };
};

const sessionsOf = (run: Run): Json[] => run.records.filter((record) => record.type === 'session');
const statsOf = (run: Run): Json | undefined =>
  run.records.findLast((record) => record.type === 'stats');
// The counts of the last stats record, of one signal.
const countsOf = (run: Run, signal: 'metrics' | 'traces'): Record<string, number> =>
  ((statsOf(run)?.telemetry as Json | undefined)?.[signal] ?? {}) as Record<string, number>;

// What every run must show: a clean exit, a session for each event, none failed, no event dropped,
// and no fault of the telemetry.
const expectClean = (name: string, run: Run, events: number): void => {
  const sessions = sessionsOf(run);
  expect(
    run.code === 0,
    `${name}: the daemon exited with ${run.code}: ${run.stderr.slice(0, 500)}`,
  );
  expect(sessions.length === events, `${name}: ${sessions.length} sessions of ${events} events`);
  const failed = sessions.filter(
    (record) => record.reason !== 'done' || sessionFailed(record as unknown as SessionRecord),
  );
  expect(
    failed.length === 0,
    `${name}: sessions that did not end done: ${JSON.stringify(failed[0])}`,
  );
  const dropped = run.records.filter((record) => record.type === 'events.dropped');
  expect(dropped.length === 0, `${name}: events dropped: ${JSON.stringify(dropped)}`);
  const telemetry = statsOf(run)?.telemetry as Json | undefined;
  if (telemetry !== undefined) {
    const faults = Object.values(telemetry.faults as Record<string, number>).reduce(
      (sum, value) => sum + value,
      0,
    );
    expect(faults === 0, `${name}: faults of the telemetry: ${JSON.stringify(telemetry.faults)}`);
  }
};

const telemetryOf = (protocol: string, extra: Json = {}): Json => ({
  endpointEnv: 'OTLP_ENDPOINT',
  protocol,
  timeoutSeconds: 10,
  headers: { Authorization: { scheme: 'Bearer', valueEnv: 'OTLP_TOKEN' } },
  metrics: { intervalSeconds: 10 },
  traces: { sampleRate: 1 },
  resource: { 'deployment.environment.name': 'validation' },
  ...extra,
});
const TOKEN = 'MARKER-otlp-token';

const plans = (count: number, steps: (index: number) => number): string[] =>
  Array.from(
    { length: count },
    (_, index) =>
      `MARKER-event steps=${steps(index)} Failed password for root from 198.51.100.23 port ${40_000 + index}`,
  );

interface TempoSpan {
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes?: {
    key: string;
    value: { stringValue?: string; intValue?: string; doubleValue?: number };
  }[];
}

const tempoTrace = async (traceId: string): Promise<TempoSpan[]> => {
  const response = await fetch(`${TEMPO}/api/v2/traces/${traceId}`);
  if (!response.ok) return [];
  const { trace } = (await response.json()) as {
    trace?: { resourceSpans?: { scopeSpans?: { spans?: TempoSpan[] }[] }[] };
  };
  return (trace?.resourceSpans ?? []).flatMap((resource) =>
    (resource.scopeSpans ?? []).flatMap((scope) => scope.spans ?? []),
  );
};

const attribute = (span: TempoSpan | undefined, key: string): string | undefined => {
  const value = span?.attributes?.find((entry) => entry.key === key)?.value;
  return value?.stringValue ?? value?.intValue ?? value?.doubleValue?.toString();
};

const lengthMs = (span: TempoSpan): number =>
  Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e6;

// Reads each session's trace back from Tempo, waiting for it to be whole, and checks that it holds
// that session's steps and record, and nothing of another session's.
const expectTraces = async (sessions: Json[]): Promise<void> => {
  let whole = 0;
  for (const session of sessions) {
    const traceId = String(session.traceId);
    const findings = session.findings as { title: string }[];
    const steps = Number(/steps=(\d+)/.exec(findings[0]?.title ?? '')?.[1]);
    const verified = session.evidence !== undefined && session.evidence !== null;
    const expected = 2 * steps + 3 + 6 + (verified ? 1 : 0);
    let spans: TempoSpan[] = [];
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      spans = await tempoTrace(traceId);
      if (spans.length >= expected) break;
      await Bun.sleep(1_000);
    }
    const count = (name: string) => spans.filter((span) => span.name === name).length;
    const root = spans.find((span) => span.name === 'nullrivet.session');
    const tokens = session.tokens as Record<string, number>;
    const own =
      spans.length === expected &&
      count('chat qwen2.5-coder:7b') === steps + 2 &&
      count('execute_tool read_file') === steps &&
      count('execute_tool report_finding') === 1 &&
      count('nullrivet.session') === 1 &&
      attribute(root, 'nullrivet.findings.count') === String(findings.length) &&
      attribute(root, 'nullrivet.tools.count') === String(steps + 1) &&
      attribute(root, 'nullrivet.tokens.input') === String(tokens.input) &&
      attribute(root, 'nullrivet.tokens.output') === String(tokens.output);
    if (own) whole += 1;
    else {
      expect(
        false,
        `trace ${traceId}: ${spans.length} spans of ${expected}, steps ${steps}, root ${JSON.stringify(root?.attributes)}`,
      );
    }
  }
  report({ check: 'tempo', sessions: sessions.length, whole });
};

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
};

const MARKERS = ['MARKER', '198.51.100.23', TOKEN, 'channel-secret-0123'];

const scenarios: Record<string, () => Promise<void>> = {
  async off() {
    const listener = listen(() => new Response(''));
    const run = await runDaemon({
      bursts: [plans(2, () => 1)],
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: listener.url,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${listener.url}/v1/traces`,
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${listener.url}/v1/metrics`,
        OTEL_TRACES_EXPORTER: 'otlp',
        OTEL_METRICS_EXPORTER: 'otlp',
        OTEL_SDK_DISABLED: 'false',
      },
    });
    listener.stop();
    expectClean('off', run, 2);
    expect(listener.received.length === 0, `off: ${listener.received.length} requests`);
    expect(statsOf(run)?.telemetry === undefined, 'off: the stats hold telemetry');
    report({
      scenario: 'off',
      sessions: sessionsOf(run).length,
      requests: listener.received.length,
    });
  },

  async leak() {
    const channel = listen(() => new Response(''));
    for (const protocol of ['http/json', 'http/protobuf']) {
      const through = relay();
      const run = await runDaemon({
        telemetry: telemetryOf(protocol),
        notifications: {
          channels: [
            {
              id: 'siem',
              type: 'webhook',
              url: `${channel.url}/MARKER-path`,
              secretEnv: 'SIEM_HMAC',
            },
          ],
          routes: [{ events: ['finding'], channels: ['siem'] }],
        },
        bursts: [plans(4, (index) => index + 1)],
        holdMs: 11_000,
        env: { OTLP_ENDPOINT: through.url, OTLP_TOKEN: TOKEN, SIEM_HMAC: 'channel-secret-0123' },
      });
      through.stop();
      expectClean(`leak ${protocol}`, run, 4);
      const sessions = sessionsOf(run);
      const kept = [...MARKERS, ...sessions.map((session) => String(session.id))];
      const bodies = through.received.map((request) =>
        Buffer.from(request.body).toString('latin1'),
      );
      const found = kept.filter((marker) => bodies.some((body) => body.includes(marker)));
      const refused = through.received.filter((request) => request.status !== 200);
      const telemetry = statsOf(run)?.telemetry as Json;
      const traces = telemetry.traces as Json & { spans: Json };
      const metrics = telemetry.metrics as Json;
      expect(found.length === 0, `leak ${protocol}: found in the payloads: ${found.join(', ')}`);
      expect(refused.length === 0, `leak ${protocol}: ${refused.length} exports not taken`);
      expect(
        bodies.some((body) => body.includes('nullrivet.session')),
        `leak ${protocol}: no trace was sent`,
      );
      expect(
        traces.failed === 0 &&
          traces.invalid === 0 &&
          metrics.failed === 0 &&
          metrics.invalid === 0,
        `leak ${protocol}: exports failed: ${JSON.stringify(telemetry)}`,
      );
      expect(
        traces.spans.created === traces.spans.exported,
        `leak ${protocol}: spans not exported: ${JSON.stringify(traces.spans)}`,
      );
      report({
        scenario: 'leak',
        protocol,
        requests: through.received.length,
        bytes: bodies.reduce((sum, body) => sum + body.length, 0),
        found,
        spans: traces.spans,
        metrics,
        channel: channel.received.length,
      });
    }
    // The markers reached the daemon: the channel was given the model's title, as it is to be.
    expect(
      channel.received.some((request) =>
        Buffer.from(request.body).toString().includes('MARKER-title'),
      ),
      'leak: the channel was not given the finding',
    );
    channel.stop();
  },

  async traces() {
    const bursts = Number(option('bursts', '3'));
    const size = Number(option('sessions', '16'));
    const gapMs = Number(option('gap', '2')) * 1000;
    const run = await runDaemon({
      telemetry: telemetryOf('http/protobuf'),
      concurrency: 8,
      bursts: Array.from({ length: bursts }, (_, burst) =>
        plans(size, (index) => 1 + (((burst * size + index) * 7) % 60)),
      ),
      gapMs,
      env: { OTLP_ENDPOINT: COLLECTOR, OTLP_TOKEN: TOKEN },
    });
    expectClean('traces', run, bursts * size);
    const spans = (countsOf(run, 'traces').spans ?? {}) as unknown as Record<string, number>;
    expect(
      spans.dropped === 0 && spans.droppedRoots === 0 && spans.lost === 0 && spans.limited === 0,
      `traces: spans not exported: ${JSON.stringify(spans)}`,
    );
    expect(spans.created === spans.exported, `traces: ${JSON.stringify(spans)}`);
    report({ scenario: 'traces', sessions: sessionsOf(run).length, spans });
    await expectTraces(sessionsOf(run));
    // The Collector's own counts, since its start: the spans it refused, failed to take or could
    // not pass on to Tempo. A count of no event has no series.
    const query = async (expression: string): Promise<string | undefined> => {
      const answer = (await fetch(
        `${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(expression)}`,
      ).then((response) => response.json())) as { data: { result: { value: [number, string] }[] } };
      return answer.data.result[0]?.value[1];
    };
    await Bun.sleep(16_000);
    const lostByCollector = await query(
      [
        'otelcol_receiver_refused_spans',
        'otelcol_receiver_failed_spans',
        'otelcol_exporter_send_failed_spans',
      ]
        .map((name) => `(sum(${name}) or vector(0))`)
        .join(' + '),
    );
    expect(
      lostByCollector === '0',
      `traces: the Collector refused or lost ${lostByCollector} spans`,
    );
    report({
      check: 'collector',
      acceptedSpans: await query('sum(otelcol_receiver_accepted_spans)'),
      sentSpans: await query('sum(otelcol_exporter_sent_spans)'),
      refusedOrFailedSpans: lostByCollector,
    });
  },

  async shutdown() {
    const repeat = Number(option('repeat', '3'));
    const off: number[] = [];
    const down: number[] = [];
    for (let index = 0; index < repeat; index++) {
      const quiet = await runDaemon({ bursts: [plans(1, () => 1)] });
      expectClean('shutdown off', quiet, 1);
      off.push(quiet.stopMs);
      const hole = await blackhole();
      const run = await runDaemon({
        telemetry: telemetryOf('http/protobuf'),
        bursts: [plans(1, () => 1)],
        env: { OTLP_ENDPOINT: hole.url, OTLP_TOKEN: TOKEN },
      });
      hole.stop();
      expectClean('shutdown down', run, 1);
      down.push(run.stopMs);
    }
    const added = median(down) - median(off);
    expect(added <= 2_000, `shutdown: ${Math.round(added)} ms added`);
    report({
      scenario: 'shutdown',
      offMs: off.map(Math.round),
      downMs: down.map(Math.round),
      addedMs: Math.round(added),
    });
  },

  async overhead() {
    const repeat = Number(option('repeat', '5'));
    const count = Number(option('sessions', '60'));
    const steps = Number(option('steps', '20'));
    const local =
      option('receiver', 'local') === 'local'
        ? listen(
            () =>
              new Response(new Uint8Array(), {
                headers: { 'content-type': 'application/x-protobuf' },
              }),
          )
        : undefined;
    const endpoint = local?.url ?? COLLECTOR;
    const runs = {
      off: { own: [] as number[], all: [] as number[] },
      on: { own: [] as number[], all: [] as number[] },
    };
    for (let index = 0; index < repeat; index++) {
      // The order turns at each repetition, so that a drift of the machine falls on both.
      const order = index % 2 === 0 ? (['off', 'on'] as const) : (['on', 'off'] as const);
      for (const kind of order) {
        const run = await runDaemon({
          ...(kind === 'on' ? { telemetry: telemetryOf('http/protobuf') } : {}),
          bursts: [plans(count, () => steps)],
          holdMs: 11_000,
          env: { OTLP_ENDPOINT: endpoint, OTLP_TOKEN: TOKEN },
        });
        expectClean(`overhead ${kind}`, run, count);
        runs[kind].own.push(run.cpu.own);
        runs[kind].all.push(run.cpu.all);
      }
    }
    local?.stop();
    const added = (of: 'own' | 'all'): number => median(runs.on[of]) / median(runs.off[of]) - 1;
    const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
    expect(added('all') < 0.05, `overhead: ${percent(added('all'))} more CPU for the sessions`);
    report({
      scenario: 'overhead',
      sessions: count,
      steps,
      receiver: local === undefined ? 'collector' : 'local',
      daemonCpuMs: { off: runs.off.own, on: runs.on.own },
      sessionsCpuMs: { off: runs.off.all, on: runs.on.all },
      addedToDaemon: percent(added('own')),
      addedToSessions: percent(added('all')),
    });
  },

  async prometheus() {
    // The shape of a configuration of the first release of the telemetry: metrics alone.
    const run = await runDaemon({
      telemetry: { endpointEnv: 'OTLP_ENDPOINT', metrics: { intervalSeconds: 10 } },
      bursts: [plans(2, () => 1)],
      holdMs: 11_000,
      env: { OTLP_ENDPOINT: `${PROMETHEUS}/api/v1/otlp` },
    });
    expectClean('prometheus', run, 2);
    const metrics = countsOf(run, 'metrics');
    expect(
      (metrics.exported ?? 0) >= 1 && metrics.failed === 0 && metrics.invalid === 0,
      `prometheus: ${JSON.stringify(metrics)}`,
    );
    await Bun.sleep(1_000);
    const query = await fetch(
      `${PROMETHEUS}/api/v1/query?query=${encodeURIComponent('nullrivet_daemon_sessions_started_total')}`,
    ).then((response) => response.json() as Promise<{ data: { result: unknown[] } }>);
    expect(query.data.result.length > 0, 'prometheus: no series of the sessions');
    report({ scenario: 'prometheus', metrics, series: query.data.result.length });
  },

  async model() {
    const name = option('model', 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free');
    const key = process.env.OPENROUTER_API_KEY;
    if (name.startsWith('openrouter/') && (key === undefined || key === '')) {
      expect(false, 'model: OPENROUTER_API_KEY is not set');
      return;
    }
    const count = Number(option('sessions', '3'));
    const run = await runDaemon({
      model: name,
      concurrency: 1,
      telemetry: telemetryOf('http/protobuf'),
      bursts: [
        Array.from(
          { length: count },
          (_, index) =>
            `sshd[${2_000 + index}]: Failed password for invalid user admin from 203.0.113.${10 + index} port ${51_000 + index} ssh2, attempt ${index + 1} of 30 within 60 seconds`,
        ),
      ],
      holdMs: 11_000,
      env: {
        OTLP_ENDPOINT: COLLECTOR,
        OTLP_TOKEN: TOKEN,
        ...(key === undefined ? {} : { OPENROUTER_API_KEY: key }),
      },
    });
    expect(
      run.code === 0,
      `model: the daemon exited with ${run.code}: ${run.stderr.slice(0, 500)}`,
    );
    const requested = name.slice(name.indexOf('/') + 1);
    for (const session of sessionsOf(run)) {
      const traceId = String(session.traceId);
      let spans: TempoSpan[] = [];
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        spans = await tempoTrace(traceId);
        if (spans.some((span) => span.name === 'nullrivet.session')) break;
        await Bun.sleep(1_000);
      }
      const chats = spans.filter((span) => span.name === `chat ${requested}`);
      const agent = spans.find((span) => span.name.startsWith('invoke_agent '));
      const tokens = session.tokens as Record<string, number>;
      const sum = (key: string): number =>
        chats.reduce((total, span) => total + Number(attribute(span, key) ?? 0), 0);
      const attempts = chats.map((span) => ({
        ms: Math.round(lengthMs(span)),
        firstTokenMs:
          attribute(span, 'nullrivet.model.time_to_first_token') === undefined
            ? undefined
            : Math.round(Number(attribute(span, 'nullrivet.model.time_to_first_token')) * 1000),
        input: Number(attribute(span, 'gen_ai.usage.input_tokens') ?? 0),
        output: Number(attribute(span, 'gen_ai.usage.output_tokens') ?? 0),
        outcome: attribute(span, 'nullrivet.outcome'),
        error: attribute(span, 'error.type'),
      }));
      const reported = {
        input: (tokens.input ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0),
        output: tokens.output ?? 0,
      };
      expect(
        agent !== undefined && chats.length > 0,
        `model: trace ${traceId} without its requests`,
      );
      if (tokens.estimated === 0) {
        expect(
          sum('gen_ai.usage.input_tokens') === reported.input &&
            sum('gen_ai.usage.output_tokens') === reported.output,
          `model: trace ${traceId}: tokens ${sum('gen_ai.usage.input_tokens')}/${sum('gen_ai.usage.output_tokens')} against the record's ${reported.input}/${reported.output}`,
        );
      }
      expect(
        attempts.every(
          (attempt) => attempt.firstTokenMs === undefined || attempt.firstTokenMs <= attempt.ms,
        ),
        `model: trace ${traceId}: a first token after its attempt's end`,
      );
      expect(
        agent === undefined ||
          attempts.reduce((total, attempt) => total + attempt.ms, 0) <= lengthMs(agent) + 1,
        `model: trace ${traceId}: attempts longer than the task`,
      );
      report({
        session: String(session.id).slice(0, 8),
        reason: session.reason,
        failure: session.failure,
        findings: (session.findings as unknown[]).length,
        agentMs: agent === undefined ? undefined : Math.round(lengthMs(agent)),
        tokens: { record: reported, estimated: tokens.estimated },
        attempts,
      });
    }
    report({
      scenario: 'model',
      model: name,
      sessions: sessionsOf(run).length,
      stats: countsOf(run, 'traces'),
    });
  },
};

try {
  await scenarios[scenario]?.();
} finally {
  model.stop(true);
}
for (const problem of problems) process.stderr.write(`${problem}\n`);
report({ scenario, result: problems.length === 0 ? 'pass' : 'fail', problems: problems.length });
process.exit(problems.length === 0 ? 0 : 1);
