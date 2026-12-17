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
//               alternated: what the telemetry adds to the daemon's under 5% of the sessions',
//               with a receiver of this process that takes every export (--receiver collector:
//               the Collector, whose work and Tempo's then run beside the sessions on this
//               machine)
//   prometheus  a configuration of metrics alone, sent to Prometheus's own OTLP receiver
//   model       a few sessions with a real model, --model (an OpenRouter model by default, with
//               OPENROUTER_API_KEY): each trace's requests against the session's record
//   throughput  the daemon's path of a task's NDJSON, run from the sources by
//               scripts/telemetry-load.ts in a process of its own, against a receiver of this
//               process that counts the spans it takes: the CPU time each event of a task adds,
//               the spans a second taken for a minute without a drop, and an overload; and the time
//               a task takes to date each line it writes
//   grafana     the stack with compose.grafana.yaml: Compose refuses Grafana without its admin's
//               password; logins, settings and data sources; the sessions' metrics and traces read
//               through Grafana; no connection out of the host from the stack's networks, nor a
//               request outside 127.0.0.1 from its pages in a headless Chromium (--chromium); and
//               Grafana through a restart, a new container and Prometheus or Tempo stopped. It
//               restarts Grafana, Prometheus and Tempo. The password is GRAFANA_ADMIN_PASSWORD, or
//               the one observability/.env holds
//   alerts      the alert rules: promtool checks them and runs their tests, and the tests of the
//               dashboards' counts, in the stack's image of Prometheus, without a network; and the
//               stack's Prometheus evaluates each rule without an error. No executable is needed
//
// Sessions run in the monitor preset's sandbox, so Bubblewrap is needed. No provider is reached
// but in the model scenario. Each scenario first prints the machine, the runtime and the commit:
// the limits below are set for the reference machine the validation document names, and a result
// on another machine is compared with them but measures that machine.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { cpus, networkInterfaces, type as osType, release, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { createJsonSink, eventClock } from '../src/cli/output.ts';
import { type SessionRecord, sessionFailed } from '../src/daemon/session.ts';
import type { TelemetryStats } from '../src/daemon/telemetry.ts';
import { pageRequests, unseenByRecorder } from './browser-requests.ts';

const option = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
};
// A whole number of at least `min`: a run of no sessions, or of no repeat, measures nothing.
const wholeOption = (name: string, fallback: number, min = 1): number => {
  const value = Number(option(name, String(fallback)));
  if (!Number.isSafeInteger(value) || value < min) {
    process.stderr.write(`--${name} must be a whole number of at least ${min}\n`);
    process.exit(2);
  }
  return value;
};
const scenario = process.argv[2] ?? '';
const executable = resolve(option('executable', 'dist/nullrivet'));
const COLLECTOR = option('collector', 'http://127.0.0.1:4318');
const TEMPO = option('tempo', 'http://127.0.0.1:3200');
const PROMETHEUS = option('prometheus', 'http://127.0.0.1:9090');
const GRAFANA = option('grafana', 'http://127.0.0.1:3000');
const SCENARIOS = [
  'off',
  'leak',
  'traces',
  'shutdown',
  'overhead',
  'prometheus',
  'model',
  'throughput',
  'grafana',
  'alerts',
];

// The acceptance criteria, fixed before the runs they judge, and the version of them and of how
// each is measured. A change of a limit, of what is measured against it, of a scenario's load or of
// its number of runs is a new version, committed before the first run it judges; each run prints
// the version that judges it.
const CRITERIA_VERSION = 3;
const CRITERIA = {
  // What the telemetry may add to the stop, with a receiver that never answers.
  shutdownMs: 2_000,
  // What it may add to the daemon's CPU time, against the CPU time of the sessions without it: the
  // daemon's, its tasks' and sandboxes'. The telemetry runs in the daemon's process alone; the
  // tasks' CPU time, which differs between runs by more than the telemetry costs, is left out of
  // what it adds.
  sessionsCpu: 0.05,
  // What it may add to the daemon's CPU time for each event of a task it reads.
  eventMicros: 15,
  // The spans a second exported without a drop, for a minute, to a receiver that takes them all.
  spansPerSecond: 20_000,
  sustainedSeconds: 60,
};
if (!SCENARIOS.includes(scenario) || (scenario !== 'alerts' && !existsSync(executable))) {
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

// What a run with metrics and traces must show of them: each signal exported, no export failed or
// taken in part, every span made exported, and no fault inside the telemetry. A change that stopped
// an export, or a part of what is collected, would otherwise cost less and pass.
const expectExported = (name: string, stats: TelemetryStats | undefined): void => {
  const { metrics, traces, faults } = stats ?? {};
  expect(
    metrics !== undefined &&
      metrics.exported > 0 &&
      metrics.failed === 0 &&
      metrics.invalid === 0 &&
      metrics.rejected === 0,
    `${name}: exports of the metrics: ${JSON.stringify(metrics)}`,
  );
  expect(
    traces !== undefined &&
      traces.exported > 0 &&
      traces.failed === 0 &&
      traces.invalid === 0 &&
      traces.spans.created > 0 &&
      traces.spans.rejected === 0 &&
      traces.spans.lost === 0,
    `${name}: exports of the traces: ${JSON.stringify(traces)}`,
  );
  const faulted = Object.values(faults ?? {}).reduce((sum, value) => sum + value, 0);
  expect(faulted === 0, `${name}: faults of the telemetry: ${JSON.stringify(faults)}`);
};

// What every run must show: a clean exit, a session for each event, none failed, no event dropped,
// no fault of the telemetry, and no event of a task it refused.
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
    // The task's events, `at` among them, as the executable writes them: none the telemetry refuses.
    const refused = Object.values(telemetry.events as Record<string, number>).reduce(
      (sum, value) => sum + value,
      0,
    );
    expect(
      refused === 0,
      `${name}: events the telemetry refused: ${JSON.stringify(telemetry.events)}`,
    );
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
  let ordered = 0;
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
    const crossed = crossing(spans);
    if (crossed === null) ordered += 1;
    else expect(false, `trace ${traceId}: ${crossed}`);
  }
  report({ check: 'tempo', sessions: sessions.length, whole, ordered });
};

// What breaks the order of an agent's steps, or null: each lies within the agent's span, and none
// starts before one that started before it ended, but the tool calls of one step, which run
// together, and a compaction, which holds the request that summarizes the conversation.
const crossing = (spans: TempoSpan[]): string | null => {
  const at = (nanos: string): bigint => BigInt(nanos);
  const agent = spans.find((span) => span.name.startsWith('invoke_agent '));
  if (agent === undefined) return 'no span of the agent';
  const steps = spans
    .filter((span) =>
      ['chat ', 'execute_tool ', 'nullrivet.model.backoff', 'nullrivet.task.start'].some((name) =>
        span.name.startsWith(name),
      ),
    )
    // By their start, then their end: a request of less than a millisecond and the tool call after
    // it may start in the same millisecond.
    .sort((a, b) => {
      const start = at(a.startTimeUnixNano) - at(b.startTimeUnixNano);
      const end = at(a.endTimeUnixNano) - at(b.endTimeUnixNano);
      return start !== 0n ? (start < 0n ? -1 : 1) : end < 0n ? -1 : end > 0n ? 1 : 0;
    });
  for (const [index, step] of steps.entries()) {
    if (
      at(step.startTimeUnixNano) < at(agent.startTimeUnixNano) ||
      at(step.endTimeUnixNano) > at(agent.endTimeUnixNano)
    ) {
      return `${step.name} outside the agent's span`;
    }
    for (const earlier of steps.slice(0, index)) {
      const tools =
        earlier.name.startsWith('execute_tool ') && step.name.startsWith('execute_tool ');
      if (!tools && at(step.startTimeUnixNano) < at(earlier.endTimeUnixNano)) {
        return `${step.name} starts before ${earlier.name} ended`;
      }
    }
  }
  return null;
};

// The machine, the runtime and the commit a run measures.
const environment = (): Json => {
  const git = (...args: string[]): string => {
    try {
      return execFileSync('git', args, { encoding: 'utf8' }).trim();
    } catch {
      return 'unknown';
    }
  };
  const processors = cpus();
  return {
    commit: `${git('rev-parse', '--short', 'HEAD')}${git('status', '--porcelain') === '' ? '' : '+changes'}`,
    bun: Bun.version,
    os: `${osType()} ${release()}`,
    arch: process.arch,
    cpu: processors[0]?.model ?? 'unknown',
    cores: processors.length,
    memoryGiB: Math.round(totalmem() / 2 ** 30),
  };
};

// The spans of an OTLP/protobuf export: ExportTraceServiceRequest holds resource_spans (1), each
// scope_spans (2), each spans (2). Walks the message without decoding what it does not count.
const spansIn = (bytes: Uint8Array): number => {
  const varint = (at: number): [number, number] => {
    let value = 0;
    let shift = 0;
    let index = at;
    for (;;) {
      const byte = bytes[index++] as number;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return [value, index];
      shift += 7;
    }
  };
  const fields = (
    start: number,
    end: number,
    each: (field: number, from: number, to: number) => void,
  ) => {
    let index = start;
    while (index < end) {
      const [key, next] = varint(index);
      index = next;
      const wire = key & 7;
      if (wire === 0) index = varint(index)[1];
      else if (wire === 1) index += 8;
      else if (wire === 5) index += 4;
      else if (wire === 2) {
        const [length, from] = varint(index);
        each(Math.floor(key / 8), from, from + length);
        index = from + length;
      } else throw new Error(`a field of wire type ${wire}`);
    }
  };
  let spans = 0;
  fields(0, bytes.length, (resource, from, to) => {
    if (resource !== 1) return;
    fields(from, to, (scope, from2, to2) => {
      if (scope !== 2) return;
      fields(from2, to2, (span) => {
        if (span === 2) spans += 1;
      });
    });
  });
  return spans;
};

// A receiver that takes every export and counts the spans in them, keeping no body.
const counter = () => {
  const taken = { spans: 0, traces: 0, metrics: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const body = new Uint8Array(await request.arrayBuffer());
      if (new URL(request.url).pathname === '/v1/traces') {
        taken.traces += 1;
        taken.spans += spansIn(body);
      } else {
        taken.metrics += 1;
      }
      return new Response(new Uint8Array(), {
        headers: { 'content-type': 'application/x-protobuf' },
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, taken, stop: () => server.stop(true) };
};

interface Load {
  cpuMs: number;
  wallMs: number;
  events: number;
  eventsPerSession: number;
  sessions: number;
  done: number;
  traces: NonNullable<TelemetryStats['traces']> | null;
  metrics: NonNullable<TelemetryStats['metrics']> | null;
  eventsDropped: TelemetryStats['events'] | null;
  faults: TelemetryStats['faults'] | null;
  rss: number[];
}

// The telemetry's counts of a run of the load, as the daemon writes them in its stats record.
const statsOfLoad = (run: Load): TelemetryStats | undefined =>
  run.faults === null || run.eventsDropped === null
    ? undefined
    : {
        ...(run.metrics === null ? {} : { metrics: run.metrics }),
        ...(run.traces === null ? {} : { traces: run.traces }),
        events: run.eventsDropped,
        faults: run.faults,
      };

// What a run of the load with telemetry must show, beside each signal exported: every session
// done, and no event of a task the telemetry refused.
const expectLoadClean = (name: string, run: Load): void => {
  expect(run.done === run.sessions, `${name}: ${run.done} of ${run.sessions} sessions done`);
  const refused = Object.values(run.eventsDropped ?? {}).reduce((sum, value) => sum + value, 0);
  expect(
    refused === 0,
    `${name}: events the telemetry refused: ${JSON.stringify(run.eventsDropped)}`,
  );
  expectExported(name, statsOfLoad(run));
};

const load = async (plan: Json): Promise<Load> => {
  const worker = Bun.spawn(
    ['bun', '--no-env-file', resolve(import.meta.dir, 'telemetry-load.ts'), JSON.stringify(plan)],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const [out, err, code] = await Promise.all([
    new Response(worker.stdout).text(),
    new Response(worker.stderr).text(),
    worker.exited,
  ]);
  if (code !== 0) throw new Error(`the load exited with ${code}: ${err.slice(0, 500)}`);
  return JSON.parse(out) as Load;
};

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
};

const MARKERS = ['MARKER', '198.51.100.23', TOKEN, 'channel-secret-0123'];

const OBSERVABILITY = resolve(import.meta.dir, '../observability');
const COLLECTING = ['-f', join(OBSERVABILITY, 'compose.yaml')];
const WITH_GRAFANA = [...COLLECTING, '-f', join(OBSERVABILITY, 'compose.grafana.yaml')];

const compose = (
  files: string[],
  args: string[],
  env: Record<string, string | undefined> = process.env,
): { code: number; out: string; err: string } => {
  const result = Bun.spawnSync(['docker', 'compose', ...files, ...args], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
};

// Grafana's admin's password: the variable, or the line observability/.env holds, which Compose
// reads. It is never printed.
const grafanaPassword = (): string => {
  const given = process.env.GRAFANA_ADMIN_PASSWORD;
  if (given !== undefined && given !== '') return given;
  const file = join(OBSERVABILITY, '.env');
  const line = existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .find((entry) => entry.startsWith('GRAFANA_ADMIN_PASSWORD='))
    : undefined;
  const password = line?.slice('GRAFANA_ADMIN_PASSWORD='.length) ?? '';
  if (password === '') {
    process.stderr.write(
      'grafana needs GRAFANA_ADMIN_PASSWORD, or observability/.env holding it\n',
    );
    process.exit(2);
  }
  return password;
};

const until = async (
  check: () => Promise<boolean>,
  ms: number,
  everyMs = 1_000,
): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return true;
    await Bun.sleep(everyMs);
  }
  return false;
};

// How a request from inside a service's container ends: refused by the network, by no route, no
// name or no answer, or answered. Any other end, an HTTP error or a failed handshake among them,
// means a server was reached, and is given with its message.
const outcome = (service: string, url: string): string => {
  const { code, err } = compose(WITH_GRAFANA, [
    'exec',
    '-T',
    service,
    'wget',
    '-q',
    '-T',
    '5',
    '-O',
    '/dev/null',
    url,
  ]);
  if (code === 0) return 'answered';
  if (/Network (is )?unreachable/.test(err)) return 'no route';
  if (err.includes('bad address')) return 'no name';
  if (err.includes('timed out')) return 'no answer';
  return `answered: ${err.trim()}`;
};

const ipv4 = (address: string): number =>
  address.split('.').reduce((value, part) => value * 256 + Number(part), 0);
const inSubnet = (address: string, subnet: string): boolean => {
  const [base, bits] = subnet.split('/');
  const start = ipv4(base ?? '');
  return ipv4(address) >= start && ipv4(address) < start + 2 ** (32 - Number(bits));
};
// A line of /proc/net/route as its destination and prefix: the kernel writes the addresses as
// hexadecimal in the host's byte order, the lowest byte first.
const routeOf = (line: string): string => {
  const [, destination = '', , , , , , mask = ''] = line.trim().split(/\s+/);
  const address = (destination.match(/../g) ?? [])
    .reverse()
    .map((byte) => Number.parseInt(byte, 16));
  const bits = Number.parseInt(mask, 16).toString(2).replace(/0/g, '').length;
  return `${address.join('.')}/${bits}`;
};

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
    const bursts = wholeOption('bursts', 3);
    const size = wholeOption('sessions', 16);
    const gapMs = wholeOption('gap', 2, 0) * 1000;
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
    const repeat = wholeOption('repeat', 3);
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
    expect(added <= CRITERIA.shutdownMs, `shutdown: ${Math.round(added)} ms added`);
    report({
      scenario: 'shutdown',
      offMs: off.map(Math.round),
      downMs: down.map(Math.round),
      addedMs: Math.round(added),
    });
  },

  async overhead() {
    const repeat = wholeOption('repeat', 5);
    const sessions = wholeOption('sessions', 60);
    const steps = wholeOption('steps', 20);
    const receiver = option('receiver', 'local');
    if (receiver !== 'local' && receiver !== 'collector') {
      process.stderr.write('--receiver must be local or collector\n');
      process.exit(2);
    }
    const local =
      receiver === 'local'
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
          bursts: [plans(sessions, () => steps)],
          holdMs: 11_000,
          env: { OTLP_ENDPOINT: endpoint, OTLP_TOKEN: TOKEN },
        });
        expectClean(`overhead ${kind}`, run, sessions);
        if (kind === 'on') {
          const stats = statsOf(run)?.telemetry as TelemetryStats | undefined;
          expectExported(`overhead ${kind}`, stats);
          expect(
            stats?.traces?.spans.exported === stats?.traces?.spans.created,
            `overhead ${kind}: spans not exported: ${JSON.stringify(stats?.traces?.spans)}`,
          );
        }
        runs[kind].own.push(run.cpu.own);
        runs[kind].all.push(run.cpu.all);
      }
    }
    local?.stop();
    const added = (of: 'own' | 'all'): number => median(runs.on[of]) / median(runs.off[of]) - 1;
    const byTelemetry = (median(runs.on.own) - median(runs.off.own)) / median(runs.off.all);
    const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
    expect(
      byTelemetry <= CRITERIA.sessionsCpu,
      `overhead: the telemetry adds ${percent(byTelemetry)} of the sessions' CPU`,
    );
    report({
      scenario: 'overhead',
      sessions,
      steps,
      receiver: local === undefined ? 'collector' : 'local',
      daemonCpuMs: { off: runs.off.own, on: runs.on.own },
      sessionsCpuMs: { off: runs.off.all, on: runs.on.all },
      addedByTelemetry: percent(byTelemetry),
      addedToDaemon: percent(added('own')),
      addedToSessions: percent(added('all')),
    });
  },

  async prometheus() {
    // The shape of a configuration of the first release of the telemetry: metrics alone. The run is
    // given a namespace of its own, so that a series of an earlier run, which Prometheus's volume
    // keeps, cannot pass for it: the run's counter must read its two sessions.
    const namespace = `validation-${randomUUID()}`;
    const run = await runDaemon({
      telemetry: {
        endpointEnv: 'OTLP_ENDPOINT',
        resource: { 'service.namespace': namespace },
        metrics: { intervalSeconds: 10 },
      },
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
    const started = `sum(nullrivet_daemon_sessions_started_total{service_namespace="${namespace}"})`;
    let counted = 0;
    const series = await until(async () => {
      const answer = (await fetch(`${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(started)}`)
        .then((response) => response.json())
        .catch(() => ({}))) as { data?: { result?: { value?: [number, string] }[] } };
      counted = Number(answer.data?.result?.[0]?.value?.[1] ?? 0);
      return counted === 2;
    }, 30_000);
    expect(series, `prometheus: the run's series counted ${counted} sessions, not 2`);
    report({ scenario: 'prometheus', metrics, sessions: counted });
  },

  async throughput() {
    const repeat = wholeOption('repeat', 5);
    const receiver = counter();
    const percentile = (values: number[], share: number): number =>
      [...values].sort((a, b) => a - b)[
        Math.min(values.length - 1, Math.floor(values.length * share))
      ] ?? 0;
    // The CPU time an event of a task adds, the runs without and with telemetry alternated, at half
    // the pace of the criterion's spans, so that all are exported and their export is in the cost:
    // what the export takes is judged apart, for a minute. Two streams: one
    // step of a request and a tool call to a line of text, and one of 50 lines of text, as a model
    // that streams its answer writes them, which the telemetry does not follow.
    const perEvent: Json[] = [];
    let spansPerSession = 0;
    for (const stream of [
      { name: 'operations', sessions: 300, rate: 50, steps: 100, deltas: 1 },
      { name: 'streaming', sessions: 200, rate: 50, steps: 20, deltas: 50 },
    ]) {
      const micros: Record<'off' | 'on', number[]> = { off: [], on: [] };
      for (let index = 0; index < repeat; index++) {
        for (const kind of ['off', 'on'] as const) {
          const run = await load({
            telemetry: kind === 'on',
            endpoint: receiver.url,
            concurrency: 8,
            ...stream,
          });
          const name = `throughput ${stream.name} ${kind}`;
          if (kind === 'off') {
            expect(
              run.done === run.sessions,
              `${name}: ${run.done} of ${run.sessions} sessions done`,
            );
          } else {
            expectLoadClean(name, run);
            const spans = run.traces?.spans;
            expect(
              spans !== undefined && spans.dropped === 0 && spans.exported === spans.created,
              `${name}: spans not all exported: ${JSON.stringify(spans)}`,
            );
            if (stream.name === 'operations')
              spansPerSession = (spans?.created ?? 0) / run.sessions;
          }
          micros[kind].push((run.cpuMs * 1000) / run.events);
        }
      }
      const added = median(micros.on) - median(micros.off);
      if (stream.name === 'operations') {
        expect(
          added <= CRITERIA.eventMicros,
          `throughput: ${added.toFixed(2)} us added to each event`,
        );
      }
      perEvent.push({
        stream: stream.name,
        usPerEvent: {
          off: micros.off.map((value) => +value.toFixed(2)),
          on: micros.on.map((value) => +value.toFixed(2)),
        },
        addedUs: +added.toFixed(2),
      });
    }
    report({ scenario: 'throughput', check: 'event', perEvent });

    // The spans a second exported for a minute: the sessions a second that make the criterion's.
    const rate = Math.ceil(CRITERIA.spansPerSecond / spansPerSession);
    const before = { ...receiver.taken };
    const sustained = await load({
      telemetry: true,
      endpoint: receiver.url,
      concurrency: 8,
      sessions: rate * CRITERIA.sustainedSeconds,
      rate,
      steps: 100,
      deltas: 1,
    });
    expectLoadClean('throughput sustained', sustained);
    const spans = sustained.traces?.spans;
    const received = receiver.taken.spans - before.spans;
    const achieved = (spans?.created ?? 0) / (sustained.wallMs / 1000);
    expect(
      achieved >= CRITERIA.spansPerSecond,
      `throughput sustained: ${Math.round(achieved)} spans a second`,
    );
    expect(
      spans !== undefined &&
        spans.dropped === 0 &&
        spans.exported === spans.created &&
        received === spans.created,
      `throughput sustained: created ${spans?.created}, exported ${spans?.exported}, received ${received}, dropped ${spans?.dropped}`,
    );
    report({
      scenario: 'throughput',
      check: 'sustained',
      seconds: +(sustained.wallMs / 1000).toFixed(1),
      sessionsPerSecond: rate,
      spansPerSecond: Math.round(achieved),
      spans,
      received,
      rssMiB: Math.round(Math.max(...sustained.rss) / 2 ** 20),
    });

    // An overload: sessions as fast as they are read, past what the export takes. The sessions go
    // on, every span is counted once, the receiver has every one exported, and the memory does not
    // grow with what is dropped: its peak in the last half of the run against the first's.
    const overloadBefore = { ...receiver.taken };
    const overload = await load({
      telemetry: true,
      endpoint: receiver.url,
      concurrency: 8,
      sessions: 4_000,
      rate: 0,
      steps: 100,
      deltas: 1,
    });
    expectLoadClean('throughput overload', overload);
    const overloaded = overload.traces?.spans;
    const accounted =
      (overloaded?.exported ?? 0) +
      (overloaded?.rejected ?? 0) +
      (overloaded?.lost ?? 0) +
      (overloaded?.dropped ?? 0) +
      (overloaded?.droppedRoots ?? 0) +
      (overloaded?.limited ?? 0);
    const half = Math.floor(overload.rss.length / 2);
    const firstPeak = Math.max(...overload.rss.slice(0, half));
    const lastPeak = Math.max(...overload.rss.slice(half));
    expect(
      overloaded !== undefined && accounted === overloaded.created,
      `throughput overload: ${accounted} of ${overloaded?.created} spans counted`,
    );
    expect(
      receiver.taken.spans - overloadBefore.spans === overloaded?.exported,
      `throughput overload: ${receiver.taken.spans - overloadBefore.spans} spans received of ${overloaded?.exported} exported`,
    );
    expect(
      lastPeak <= firstPeak * 1.1,
      `throughput overload: memory grew from ${firstPeak} to ${lastPeak} bytes`,
    );
    report({
      scenario: 'throughput',
      check: 'overload',
      seconds: +(overload.wallMs / 1000).toFixed(1),
      spansPerSecond: Math.round((overloaded?.created ?? 0) / (overload.wallMs / 1000)),
      spans: overloaded,
      rssMiB: {
        firstHalfPeak: Math.round(firstPeak / 2 ** 20),
        lastHalfPeak: Math.round(lastPeak / 2 ** 20),
        p50: Math.round(percentile(overload.rss, 0.5) / 2 ** 20),
      },
    });
    receiver.stop();

    // What dating each line costs a task: lines of text written with the clock, against the same
    // lines with a time already read.
    const lines = 200_000;
    const write = (clock: () => string): number => {
      const sink = createJsonSink(() => undefined, clock);
      const begun = process.cpuUsage();
      for (let index = 0; index < lines; index++) {
        sink.event({ type: 'text:delta', text: 'Reading the file. ' });
      }
      const used = process.cpuUsage(begun);
      return (used.user + used.system) / lines;
    };
    const fixed = new Date().toISOString();
    const dated: number[] = [];
    const undated: number[] = [];
    for (let index = 0; index < repeat; index++) {
      undated.push(write(() => fixed));
      dated.push(write(eventClock()));
    }
    report({
      scenario: 'throughput',
      check: 'dating',
      usPerLine: {
        withTime: +median(dated).toFixed(3),
        timeAlreadyRead: +median(undated).toFixed(3),
      },
      addedUs: +(median(dated) - median(undated)).toFixed(3),
    });
  },

  async grafana() {
    const password = grafanaPassword();
    const chromium = option('chromium', 'chromium');
    const basic = (user: string, secret: string): Record<string, string> => ({
      authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}`,
    });
    const admin = basic('admin', password);
    const status = async (path: string, headers: Record<string, string> = {}): Promise<number> =>
      (await fetch(`${GRAFANA}${path}`, { headers }).catch(() => null))?.status ?? 0;
    const read = async (path: string): Promise<Json> =>
      (await fetch(`${GRAFANA}${path}`, { headers: admin }).then((response) =>
        response.json(),
      )) as Json;
    const sourceStatus = async (uid: string): Promise<string | undefined> =>
      ((await read(`/api/datasources/uid/${uid}/health`).catch(() => ({}))) as { status?: string })
        .status;
    const healthy = (): Promise<boolean> =>
      until(async () => (await status('/api/health')) === 200, 120_000);

    // Compose refuses Grafana without its admin's password, or with it empty, before it starts
    // anything; the collecting stack alone needs none.
    const { GRAFANA_ADMIN_PASSWORD: _, ...without } = process.env;
    const refusals: [string, Record<string, string | undefined>][] = [
      ['without a password', without],
      ['with an empty password', { ...without, GRAFANA_ADMIN_PASSWORD: '' }],
    ];
    for (const [name, env] of refusals) {
      const refused = compose(WITH_GRAFANA, ['--env-file', '/dev/null', 'config', '--quiet'], env);
      expect(
        refused.code !== 0 && refused.err.includes('GRAFANA_ADMIN_PASSWORD'),
        `grafana: Compose took the stack ${name}`,
      );
    }
    expect(
      compose(COLLECTING, ['--env-file', '/dev/null', 'config', '--quiet'], without).code === 0,
      'grafana: the collecting stack needs the password',
    );

    expect(await healthy(), 'grafana: Grafana did not answer as healthy');
    // Grafana refuses a user's sign-in for 5 minutes once 5 wrong ones were made in them; a
    // right one does not end it. Each run makes two wrong ones, last, after every check that signs
    // in, and waits at its start for those of the runs before it.
    expect(
      await until(async () => (await status('/api/user', admin)) === 200, 360_000, 15_000),
      'grafana: the admin cannot sign in',
    );
    const logins = {
      anonymous: await status('/api/user'),
      admin: await status('/api/user', admin),
    };
    expect(
      logins.anonymous === 401 && logins.admin === 200,
      `grafana: logins ${JSON.stringify(logins)}`,
    );
    const SETTINGS: [string, string, string][] = [
      ['auth.anonymous', 'enabled', 'false'],
      ['users', 'allow_sign_up', 'false'],
      ['users', 'allow_org_create', 'false'],
      ['security', 'disable_gravatar', 'true'],
      ['security', 'disable_brute_force_login_protection', 'false'],
      ['security', 'disable_username_login_protection', 'false'],
      ['analytics', 'reporting_enabled', 'false'],
      ['analytics', 'check_for_updates', 'false'],
      ['analytics', 'check_for_plugin_updates', 'false'],
      ['analytics', 'feedback_links_enabled', 'false'],
      ['plugins', 'preinstall_disabled', 'true'],
      ['plugins', 'plugin_admin_enabled', 'false'],
      ['news', 'news_feed_enabled', 'false'],
      ['snapshots', 'external_enabled', 'false'],
      ['public_dashboards', 'enabled', 'false'],
    ];
    const settings = (await read('/api/admin/settings')) as Record<string, Record<string, string>>;
    const unlike = SETTINGS.filter(([section, key, value]) => settings[section]?.[key] !== value);
    expect(
      unlike.length === 0,
      `grafana: settings ${unlike.map(([section, key]) => `${section}.${key}=${settings[section]?.[key]}`).join(', ')}`,
    );
    const sources = {
      prometheus: await sourceStatus('prometheus'),
      tempo: await sourceStatus('tempo'),
    };
    expect(
      sources.prometheus === 'OK' && sources.tempo === 'OK',
      `grafana: data sources ${JSON.stringify(sources)}`,
    );

    // The sessions' metrics and traces, read through Grafana's data sources. The run is given a
    // namespace of its own, so that a series of an earlier run, which Prometheus's volume keeps,
    // cannot pass for it: the run's counter must read its two sessions.
    const namespace = `validation-${randomUUID()}`;
    const run = await runDaemon({
      telemetry: telemetryOf('http/protobuf', {
        resource: { 'deployment.environment.name': 'validation', 'service.namespace': namespace },
      }),
      bursts: [plans(2, () => 2)],
      holdMs: 11_000,
      env: { OTLP_ENDPOINT: COLLECTOR, OTLP_TOKEN: TOKEN },
    });
    expectClean('grafana', run, 2);
    expectExported('grafana', statsOf(run)?.telemetry as TelemetryStats | undefined);
    const started = `sum(nullrivet_daemon_sessions_started_total{service_namespace="${namespace}"})`;
    let counted = 0;
    const series = await until(async () => {
      const answer = (await read(
        `/api/datasources/proxy/uid/prometheus/api/v1/query?query=${encodeURIComponent(started)}`,
      )) as { data?: { result?: { value?: [number, string] }[] } };
      counted = Number(answer.data?.result?.[0]?.value?.[1] ?? 0);
      return counted === 2;
    }, 60_000);
    expect(series, `grafana: the run's series counted ${counted} sessions through Grafana, not 2`);
    const traceIds = sessionsOf(run).map((record) => String(record.traceId));
    let traced = 0;
    for (const traceId of traceIds) {
      const found = await until(
        async () =>
          (await status(`/api/datasources/proxy/uid/tempo/api/v2/traces/${traceId}`, admin)) ===
          200,
        60_000,
      );
      if (found) traced += 1;
    }
    expect(traced === traceIds.length, `grafana: ${traced} of ${traceIds.length} traces read`);

    // The gateway takes a request only by a name of the host's loopback. Another name, as a page of
    // another site that points its own at 127.0.0.1 sends, is refused on each port.
    const byName = async (port: number, host: string): Promise<number> =>
      (
        await fetch(`http://127.0.0.1:${port}/`, {
          headers: { host },
          redirect: 'manual',
        }).catch(() => null)
      )?.status ?? 0;
    const names: Record<string, Record<string, number>> = {};
    for (const port of [4318, 3200, 9090, 3000]) {
      names[port] = {
        '127.0.0.1': await byName(port, `127.0.0.1:${port}`),
        localhost: await byName(port, `localhost:${port}`),
        other: await byName(port, `rebound.example:${port}`),
      };
      const { other, ...loopback } = names[port] ?? {};
      expect(
        other === 421 && Object.values(loopback).every((code) => code !== 0 && code !== 421),
        `grafana: the gateway's port ${port} by name: ${JSON.stringify(names[port])}`,
      );
    }

    // Nor from a page of another origin, which a browser names with a page's request: of another
    // site, of another port of the host, or opaque. A request without an origin, or from the
    // address it was sent to, passes. Prometheus allows no other origin to read its answers.
    const byOrigin = async (port: number, origin?: string): Promise<number> =>
      (
        await fetch(`http://127.0.0.1:${port}/`, {
          headers: origin === undefined ? {} : { origin },
          redirect: 'manual',
        }).catch(() => null)
      )?.status ?? 0;
    const origins: Record<string, Record<string, number>> = {};
    for (const port of [4318, 3200, 9090, 3000]) {
      const passed = {
        none: await byOrigin(port),
        same: await byOrigin(port, `http://127.0.0.1:${port}`),
      };
      const refused = {
        site: await byOrigin(port, 'https://rebound.example'),
        port: await byOrigin(port, 'http://127.0.0.1:1'),
        opaque: await byOrigin(port, 'null'),
      };
      origins[port] = { ...passed, ...refused };
      expect(
        Object.values(passed).every((code) => code !== 0 && code !== 403) &&
          Object.values(refused).every((code) => code === 403),
        `grafana: the gateway's port ${port} by origin: ${JSON.stringify(origins[port])}`,
      );
    }
    const allowed = (
      await fetch(`${PROMETHEUS}/api/v1/query?query=1`, {
        headers: { origin: 'http://127.0.0.1:9090' },
      })
    ).headers.get('access-control-allow-origin');
    expect(allowed === null, `grafana: Prometheus allows the origin ${allowed}`);

    // The host has no address on the services' network, so that its processes reach them through
    // the gateway alone, and they reach none of the host's: a request from the host to a service's
    // own address is not answered, and a service's only route is its network's. Grafana and
    // Prometheus are the services whose images can read their routes.
    const resolved = JSON.parse(compose(WITH_GRAFANA, ['config', '--format', 'json']).out) as {
      networks: {
        observability: { name: string; ipam: { config: { subnet: string }[] } };
        edge: { name: string };
      };
      services: Record<string, { networks?: Record<string, { ipv4_address?: string } | null> }>;
    };
    const subnet = resolved.networks.observability.ipam.config[0]?.subnet ?? '';
    const hostOnNetwork = Object.values(networkInterfaces())
      .flat()
      .filter((face) => face?.family === 'IPv4' && inSubnet(face.address, subnet))
      .map((face) => face?.address);
    const PORT_OF: Record<string, number> = {
      collector: 4318,
      tempo: 3200,
      prometheus: 9090,
      grafana: 3000,
    };
    const direct: Record<string, number> = {};
    for (const [service, port] of Object.entries(PORT_OF)) {
      const address = resolved.services[service]?.networks?.observability?.ipv4_address;
      direct[service] =
        address === undefined
          ? -1
          : ((
              await fetch(`http://${address}:${port}/`, {
                redirect: 'manual',
                signal: AbortSignal.timeout(3_000),
              }).catch(() => null)
            )?.status ?? 0);
    }
    const routes: Record<string, string[]> = {};
    for (const service of ['grafana', 'prometheus']) {
      routes[service] = compose(WITH_GRAFANA, ['exec', '-T', service, 'cat', '/proc/net/route'])
        .out.trim()
        .split('\n')
        .slice(1)
        .map(routeOf);
    }
    // Nor an IPv6 address on either network, which the host's Docker may give every network.
    const ipv6 = Object.fromEntries(
      Object.values(resolved.networks).map(({ name }) => [
        name,
        Bun.spawnSync(['docker', 'network', 'inspect', '-f', '{{.EnableIPv6}}', name], {
          stdout: 'pipe',
        })
          .stdout.toString()
          .trim(),
      ]),
    );
    const apart = { subnet, hostOnNetwork, ipv6, direct, routes };
    expect(
      subnet !== '' &&
        hostOnNetwork.length === 0 &&
        Object.values(ipv6).length === 2 &&
        Object.values(ipv6).every((enabled) => enabled === 'false') &&
        Object.values(direct).every((code) => code === 0) &&
        Object.values(routes).every((list) => list.length === 1 && list[0] === subnet),
      `grafana: the host and the services: ${JSON.stringify(apart)}`,
    );

    // No connection out of the host, by address or by name. The services, on the internal network,
    // have no route, and Docker's resolver passes no name of theirs out; the gateway has a route but
    // no outbound translation, so its connection is not answered. Each first reaches Tempo, so that
    // what ends a request is the network; and the host reaches the address and resolves the name,
    // so that the check means something.
    const hostOut = await fetch('http://1.1.1.1/', {
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    }).then(
      () => true,
      () => false,
    );
    const hostResolves = await lookup('grafana.com').then(
      () => true,
      () => false,
    );
    expect(
      hostOut && hostResolves,
      'grafana: this host reaches no address, or resolves no name, out of it: the check proves nothing',
    );
    const EXPECTED_OUT: Record<string, { address: string; name: string }> = {
      grafana: { address: 'no route', name: 'no name' },
      prometheus: { address: 'no route', name: 'no name' },
      gateway: { address: 'no answer', name: 'no answer' },
    };
    const out: Record<string, { address: string; name: string }> = {};
    for (const [service, expected] of Object.entries(EXPECTED_OUT)) {
      const tempo = outcome(service, 'http://tempo:3200/ready');
      expect(tempo === 'answered', `grafana: ${service} cannot reach Tempo: ${tempo}`);
      out[service] = {
        address: outcome(service, 'http://1.1.1.1/'),
        name: outcome(service, 'http://grafana.com/'),
      };
      expect(
        out[service]?.address === expected.address && out[service]?.name === expected.name,
        `grafana: out of the host from ${service}: ${JSON.stringify(out[service])}`,
      );
    }

    // Grafana's pages, opened in a browser outside the stack's networks, ask for nothing but
    // Grafana's own address: the network does not cover the operator's browser. The recorder is
    // first shown to see what each kind of target asks for.
    const unseen = await unseenByRecorder(chromium);
    expect(unseen.length === 0, `grafana: the browser's recorder missed: ${unseen.join(', ')}`);
    const login = await fetch(`${GRAFANA}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user: 'admin', password }),
    });
    const cookie = /grafana_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1];
    expect(cookie !== undefined, 'grafana: the login gave no session');
    // Each page must load as itself: a page that failed, or was sent to the sign-in, would ask for
    // nothing outside and pass the check of its requests. Its document answered 200, it is where
    // it was asked to be, it shows its heading, and it asks for a password only on the sign-in's
    // page. The home's heading greets by the time of day.
    const PAGES: Record<string, RegExp> = {
      '/login': /^Welcome to Grafana$/,
      '/': /^Good (morning|afternoon|evening)\.$/,
      '/dashboards': /^Dashboards$/,
      '/explore': /^Explore$/,
      '/connections/datasources': /^Data sources$/,
      '/alerting/list': /^Alert rules$/,
      '/admin/settings': /^Settings$/,
      '/plugins': /^Plugins$/,
      '/profile': /^Profile$/,
    };
    const pages = await pageRequests(chromium, GRAFANA, {
      before: ['/login'],
      ...(cookie === undefined ? {} : { cookie: { name: 'grafana_session', value: cookie } }),
      after: Object.keys(PAGES).filter((path) => path !== '/login'),
    });
    const unloaded = pages.pages.filter((load) => {
      const landed = URL.canParse(load.url) ? new URL(load.url).pathname : '';
      return (
        load.error !== undefined ||
        load.status !== 200 ||
        landed !== load.path ||
        !(PAGES[load.path]?.test(load.heading ?? '') ?? false) ||
        load.signIn !== (load.path === '/login')
      );
    });
    expect(
      pages.pages.length === Object.keys(PAGES).length && unloaded.length === 0,
      `grafana: pages not loaded as themselves: ${JSON.stringify(unloaded)}`,
    );
    const live = `${GRAFANA.replace(/^http/, 'ws')}/`;
    const own = [`${GRAFANA}/`, live, 'data:', 'blob:'];
    const outside = [...pages.urls, ...pages.hints].filter(
      (url) => !own.some((prefix) => url.startsWith(prefix)),
    );
    expect(outside.length === 0, `grafana: pages asked outside Grafana: ${outside.join(', ')}`);
    expect(
      pages.unwatched.length === 0,
      `grafana: targets not watched: ${pages.unwatched.join(', ')}`,
    );
    // The profile's page reads the user signed in; Grafana's live updates open a WebSocket.
    const signedIn = pages.answers.some(
      (answer) => answer.url === `${GRAFANA}/api/user` && answer.status === 200,
    );
    expect(signedIn, 'grafana: the pages were not opened signed in');
    const webSocket = pages.answers.some(
      (answer) => answer.url.startsWith(`${live}api/live/ws`) && answer.status === 101,
    );
    expect(webSocket, 'grafana: no WebSocket of Grafana was opened through the gateway');
    const targets: Record<string, number> = {};
    for (const type of pages.targets) targets[type] = (targets[type] ?? 0) + 1;

    // Each step on the stack is checked to have run: a failed one would leave the container as it
    // was, and the checks after it would pass on it.
    const step = (args: string[], env: Record<string, string | undefined> = process.env) => {
      const result = compose(WITH_GRAFANA, args, env);
      expect(result.code === 0, `grafana: ${args.join(' ')} failed: ${result.err.trim()}`);
    };
    const container = (): string => compose(WITH_GRAFANA, ['ps', '-q', 'grafana']).out.trim();
    const startedAt = (): string =>
      Bun.spawnSync(['docker', 'inspect', '-f', '{{.State.StartedAt}}', container()])
        .stdout.toString()
        .trim();

    // Through a restart Grafana keeps its admin.
    const firstStart = startedAt();
    step(['restart', 'grafana']);
    const restarted = {
      started: startedAt() !== firstStart,
      healthy: await healthy(),
      admin: await status('/api/user', admin),
    };
    expect(
      restarted.started && restarted.healthy && restarted.admin === 200,
      `grafana: through a restart: ${JSON.stringify(restarted)}`,
    );
    // With Prometheus or Tempo stopped, Grafana still answers and signs in, and tells the data
    // source down. The gateway answers for the service itself, with an error of its own: it asks no
    // resolver for the service's address, which could give it another host's.
    const READY: Record<string, string> = {
      prometheus: 'http://127.0.0.1:9090/-/ready',
      tempo: 'http://127.0.0.1:3200/ready',
    };
    const stopped: Record<string, Json> = {};
    for (const [service, ready] of Object.entries(READY)) {
      step(['stop', service]);
      stopped[service] = {
        health: await status('/api/health'),
        admin: await status('/api/user', admin),
        source: (await sourceStatus(service)) ?? 'none',
        gateway:
          (await fetch(ready, { signal: AbortSignal.timeout(15_000) }).catch(() => null))?.status ??
          0,
      };
      step(['start', service]);
      const back = await until(async () => (await sourceStatus(service)) === 'OK', 120_000);
      expect(
        stopped[service]?.health === 200 &&
          stopped[service]?.admin === 200 &&
          stopped[service]?.source !== 'OK' &&
          [502, 504].includes(stopped[service]?.gateway as number) &&
          back,
        `grafana: with ${service} stopped: ${JSON.stringify(stopped[service])}, back ${back}`,
      );
    }

    // A new container, made with another password, keeps the password of the first start, which
    // the database holds, and is given its data sources again.
    const other = `${password}-other`;
    const firstContainer = container();
    step(['up', '-d', '--no-deps', '--force-recreate', 'grafana'], {
      ...process.env,
      GRAFANA_ADMIN_PASSWORD: other,
    });
    const recreated = {
      newContainer: container() !== firstContainer,
      healthy: await healthy(),
      firstPassword: await status('/api/user', admin),
      otherPassword: await status('/api/user', basic('admin', other)),
      prometheus: await sourceStatus('prometheus'),
      tempo: await sourceStatus('tempo'),
    };
    step(['up', '-d', '--no-deps', '--force-recreate', 'grafana']);
    expect(await healthy(), 'grafana: Grafana did not come back with its own password');
    expect(
      recreated.newContainer &&
        recreated.healthy &&
        recreated.firstPassword === 200 &&
        recreated.otherPassword === 401 &&
        recreated.prometheus === 'OK' &&
        recreated.tempo === 'OK',
      `grafana: through a new container: ${JSON.stringify(recreated)}`,
    );
    const wrongPassword = await status('/api/user', basic('admin', `${password}-not`));
    expect(wrongPassword === 401, `grafana: a wrong password signed in: ${wrongPassword}`);
    report({
      scenario: 'grafana',
      logins: { ...logins, wrongPassword },
      sources,
      series: { sessions: counted },
      traces: { read: traced, of: traceIds.length },
      names,
      origins,
      apart,
      out,
      pages: {
        loaded: pages.pages.length - unloaded.length,
        of: pages.pages.length,
        requests: pages.urls.length,
        hints: pages.hints.length,
        targets,
        outside: outside.length,
        signedIn,
        webSocket,
      },
      restarted,
      recreated,
      stopped,
    });
  },

  async model() {
    const name = option('model', 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free');
    const key = process.env.OPENROUTER_API_KEY;
    if (name.startsWith('openrouter/') && (key === undefined || key === '')) {
      expect(false, 'model: OPENROUTER_API_KEY is not set');
      return;
    }
    const sessions = wholeOption('sessions', 3);
    const run = await runDaemon({
      model: name,
      concurrency: 1,
      telemetry: telemetryOf('http/protobuf'),
      bursts: [
        Array.from(
          { length: sessions },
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
    expectClean('model', run, sessions);
    const spans = countsOf(run, 'traces').spans as unknown as Record<string, number> | undefined;
    expect(
      (spans?.created ?? 0) > 0 && spans?.exported === spans?.created,
      `model: spans ${JSON.stringify(spans)}`,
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
      const crossed = crossing(spans);
      expect(crossed === null, `model: trace ${traceId}: ${crossed}`);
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

  // The alert rules: promtool checks them and runs their tests, and the tests of the dashboards'
  // counts, in the stack's image of Prometheus, without a network; and the stack's Prometheus has
  // loaded the rules, each evaluated without an error.
  async alerts() {
    const compose = Bun.YAML.parse(readFileSync(join(OBSERVABILITY, 'compose.yaml'), 'utf8')) as {
      services: { prometheus: { image: string } };
    };
    // The folder is mounted read-only, and so is the container's own file system, but for /tmp,
    // where promtool keeps the data of its tests.
    const promtool = (...args: string[]): { code: number; out: string } => {
      const result = Bun.spawnSync(
        [
          'docker',
          'run',
          '--rm',
          '--network',
          'none',
          '--read-only',
          '--tmpfs',
          '/tmp',
          '--cap-drop',
          'ALL',
          '--volume',
          `${OBSERVABILITY}:/rules:ro`,
          '--entrypoint',
          'promtool',
          compose.services.prometheus.image,
          ...args,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      return {
        code: result.exitCode,
        out: `${result.stdout.toString()}${result.stderr.toString()}`.trim(),
      };
    };
    const checked = promtool('check', 'rules', '/rules/alerts.yml');
    expect(checked.code === 0, `alerts: promtool refused the rules: ${checked.out}`);
    const tested = promtool('test', 'rules', '/rules/alerts.test.yml');
    expect(tested.code === 0, `alerts: the rules' tests failed: ${tested.out}`);
    const counted = promtool('test', 'rules', '/rules/counts.test.yml');
    expect(
      counted.code === 0,
      `alerts: the tests of the dashboards' counts failed: ${counted.out}`,
    );

    // The rules Prometheus holds, once it has evaluated each.
    const { groups } = Bun.YAML.parse(readFileSync(join(OBSERVABILITY, 'alerts.yml'), 'utf8')) as {
      groups: { rules: { alert: string }[] }[];
    };
    const expected = groups.flatMap((group) => group.rules.map((rule) => rule.alert));
    type Loaded = { name: string; health: string; lastError?: string };
    let loaded: Loaded[] = [];
    await until(async () => {
      const answer = (await fetch(`${PROMETHEUS}/api/v1/rules?type=alert`)
        .then((response) => response.json())
        .catch(() => ({}))) as { data?: { groups?: { rules: Loaded[] }[] } };
      loaded = answer.data?.groups?.flatMap((group) => group.rules) ?? [];
      return loaded.length > 0 && loaded.every((rule) => rule.health !== 'unknown');
    }, 180_000);
    const names = loaded.map((rule) => rule.name);
    const failing = loaded.filter((rule) => rule.health !== 'ok');
    expect(
      JSON.stringify(names) === JSON.stringify(expected),
      `alerts: Prometheus holds ${JSON.stringify(names)}, not ${JSON.stringify(expected)}`,
    );
    expect(
      failing.length === 0,
      `alerts: rules evaluated with an error: ${JSON.stringify(failing)}`,
    );
    report({
      scenario: 'alerts',
      checked: checked.code === 0,
      tested: tested.code === 0,
      counted: counted.code === 0,
      loaded: names.length,
      failing: failing.length,
    });
  },
};

report({ environment: environment(), criteriaVersion: CRITERIA_VERSION, criteria: CRITERIA });
try {
  await scenarios[scenario]?.();
} finally {
  model.stop(true);
}
for (const problem of problems) process.stderr.write(`${problem}\n`);
report({ scenario, result: problems.length === 0 ? 'pass' : 'fail', problems: problems.length });
process.exit(problems.length === 0 ? 0 : 1);
