// Runs the daemon for a while against a local stand-in for a model, with events written to its
// socket at a steady rate, and samples what the daemon holds: its memory, its descriptors, its
// threads and the processes under it. At the end it lets the daemon finish the events written,
// stops it as a unit's stop does and checks that nothing of it is left: its processes, its socket.
// It reaches no provider: what it measures is the daemon's, its sandboxes' and its sessions'
// bookkeeping over hours or days, not a model's.
//
//   bun scripts/daemon-soak.ts --minutes 1440 --rate 0.5 --sample 60 --preset monitor
//
// Sessions run in the preset's sandbox, so Bubblewrap is needed. Each line of the output is a
// sample; the last lines sum up the run. scripts/soak-criteria.ts judges the samples: the memory,
// the descriptors and the threads.
//
// Exits 1 when the daemon did not end cleanly or left something behind, or when an event was lost:
// each event written was received, none was dropped, each session ended without a failure and with
// one finding, and the events received are those deduplicated, those of the sessions and those
// dropped. The records are read from the daemon's last stats, written at its stop, and from its
// session records.
//
// With telemetry, the daemon exports its metrics every 10 seconds and the trace of every session,
// over --protocol (http/protobuf by default), with --namespace as its service.namespace, so that
// runs side by side are told apart in the receiver:
//
//   --telemetry URL                 to a receiver that takes every export: no export fails, and
//                                   every span is exported
//   --telemetry URL --outages LIST  through a proxy of this process that refuses connections in
//                                   the minutes LIST names, as 240-300,660-720: each signal's
//                                   export fails once and is restored once in each
//   --unanswered                    to a receiver of this process that takes connections and never
//                                   answers: nothing is exported, and each signal fails once
//
// In each case the telemetry has no fault, drops no event of a task, and each span created was
// exported, rejected, lost or dropped by the end. With --prometheus URL after --telemetry, the
// counts Prometheus holds for the namespace over the run, read as the dashboards read them, are
// compared with the daemon's records and the stand-in's answers; and, with a receiver that takes
// every export, no alert of the namespace fired.

import {
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { type AddressInfo, createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type SessionRecord, sessionFailed } from '../src/daemon/session.ts';
import { INSTRUMENTS } from '../src/daemon/telemetry.ts';
import { gain, seriesOf } from './grafana-dashboards.ts';

const option = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
};
const usage = (problem: string): never => {
  process.stderr.write(
    `${problem}\nusage: bun scripts/daemon-soak.ts [--minutes N] [--rate N] [--sample N] [--preset P] [--telemetry URL [--outages LIST] | --unanswered] [--protocol P] [--namespace NAME] [--prometheus URL]\n`,
  );
  process.exit(2);
};
const minutes = Number(option('minutes', '10'));
const rate = Number(option('rate', '1'));
const sampleSeconds = Number(option('sample', '10'));
const preset = option('preset', 'monitor');
const telemetry = option('telemetry', '');
const unanswered = process.argv.includes('--unanswered');
const protocol = option('protocol', 'http/protobuf');
const namespace = option('namespace', '');
const prometheus = option('prometheus', '');
if (![minutes, rate, sampleSeconds].every((value) => Number.isFinite(value) && value > 0)) {
  usage('--minutes, --rate and --sample take a number above 0');
}
if (telemetry !== '' && unanswered) usage('--telemetry and --unanswered exclude each other');
// It goes into the queries to Prometheus as written.
if (namespace !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(namespace)) {
  usage('--namespace takes letters, digits, dots, dashes and underscores');
}
if (prometheus !== '' && (telemetry === '' || namespace === '')) {
  usage('--prometheus needs --telemetry and --namespace');
}

// The outages, in minutes from the start, each from its first minute to the one it ends at.
const outages = ((): [number, number][] => {
  const list = option('outages', '');
  if (list === '') return [];
  if (telemetry === '') usage('--outages needs --telemetry');
  const parsed = list.split(',').map((range) => {
    const match = /^(\d+)-(\d+)$/.exec(range);
    if (match === null) return usage(`--outages: ${range} is not a range of minutes, as 240-300`);
    return [Number(match[1]), Number(match[2])] as [number, number];
  });
  parsed.forEach(([from, to], index) => {
    const previous = parsed[index - 1];
    if (from >= to || to > minutes || (previous !== undefined && from <= previous[1])) {
      usage(
        `--outages: ${from}-${to} must end after it begins, within the run, after the outage before it`,
      );
    }
  });
  return parsed;
})();
const receiver: 'none' | 'taking' | 'intermittent' | 'unanswered' = unanswered
  ? 'unanswered'
  : telemetry === ''
    ? 'none'
    : outages.length > 0
      ? 'intermittent'
      : 'taking';

const runtime = process.env.XDG_RUNTIME_DIR;
if (runtime === undefined) {
  process.stderr.write('XDG_RUNTIME_DIR is not set: the socket is made under it\n');
  process.exit(2);
}

// A stand-in for Ollama's chat endpoint: the first request of a session records a finding, the
// next ends it. It keeps no request, and counts the requests and the tool calls it answered.
let requests = 0;
let toolCalls = 0;
const model = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request) {
    if (new URL(request.url).pathname !== '/api/chat') return new Response('', { status: 404 });
    const body = (await request.json()) as { messages: { role: string }[] };
    requests += 1;
    const answered = body.messages.some((message) => message.role === 'tool');
    if (!answered) toolCalls += 1;
    const message = answered
      ? { role: 'assistant', content: 'Recorded.' }
      : {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              function: {
                name: 'report_finding',
                arguments: {
                  title: `Repeated authentication failures ${requests % 7}`,
                  severity: ['low', 'medium', 'high'][requests % 3],
                  category: 'authentication',
                  summary: 'A stand-in finding of the soak test.',
                },
              },
            },
          ],
        };
    const lines = [
      { message },
      { done: true, done_reason: 'stop', prompt_eval_count: 2_000, eval_count: 20 },
    ];
    return new Response(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, {
      headers: { 'content-type': 'application/x-ndjson' },
    });
  },
});

// A receiver that takes connections and never answers: each export ends at its timeout.
const silent = unanswered ? createServer((peer) => peer.on('error', () => {})) : undefined;
if (silent !== undefined) {
  await new Promise<void>((ready) => silent.listen(0, '127.0.0.1', ready));
}

// The proxy of an intermittent receiver. Between its outages it passes each request to the
// receiver and its answer back; during one it does not listen, so that a connection is refused,
// as by a receiver that is down. The Host the receiver gets is its own.
const target = telemetry === '' ? undefined : new URL(telemetry);
let proxy: ReturnType<typeof Bun.serve> | undefined;
let proxyPort = 0;
const forward = async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const name of ['host', 'connection', 'content-length']) headers.delete(name);
  try {
    const answer = await fetch(new URL(`${url.pathname}${url.search}`, target), {
      method: request.method,
      headers,
      body: await request.arrayBuffer(),
      signal: AbortSignal.timeout(30_000),
    });
    const type = answer.headers.get('content-type');
    return new Response(await answer.arrayBuffer(), {
      status: answer.status,
      headers: type === null ? {} : { 'content-type': type },
    });
  } catch {
    return new Response('', { status: 502 });
  }
};
const listen = (): void => {
  proxy = Bun.serve({ hostname: '127.0.0.1', port: proxyPort, fetch: forward });
  proxyPort = proxy.port ?? 0;
};
if (receiver === 'intermittent') listen();

const endpoint =
  silent !== undefined
    ? `http://127.0.0.1:${(silent.address() as AddressInfo).port}`
    : receiver === 'intermittent'
      ? `http://127.0.0.1:${proxyPort}`
      : telemetry;

const base = mkdtempSync(join(tmpdir(), 'nullrivet-soak-'));
const project = join(base, 'project');
const home = join(base, 'home');
mkdirSync(project);
mkdirSync(home);
writeFileSync(join(project, 'auth.log'), 'Failed password for root from 203.0.113.7\n');
const socketDirectory = join(runtime, `nullrivet-soak-${process.pid}`);
const socket = join(socketDirectory, 'daemon.sock');
const records = join(base, 'records.jsonl');
const config = join(base, 'daemon.json');
writeFileSync(
  config,
  JSON.stringify({
    concurrency: 2,
    budget: { sessionsPerHour: 100_000, tokensPerHour: 1_000_000_000 },
    output: records,
    socket,
    ...(receiver === 'none'
      ? {}
      : {
          telemetry: {
            endpointEnv: 'NULLRIVET_SOAK_OTLP_ENDPOINT',
            protocol,
            metrics: { intervalSeconds: 10 },
            traces: { sampleRate: 1 },
            ...(namespace === '' ? {} : { resource: { 'service.namespace': namespace } }),
          },
        }),
    rules: [
      {
        id: 'soak',
        source: 'soak',
        preset,
        cwd: project,
        // A model the catalog knows, so that no request but the chat's reaches the stand-in.
        model: 'ollama/qwen2.5-coder:7b',
        objective:
          'Classify the authentication events in the input and record what needs attention.',
        batch: { events: 5, seconds: 10 },
        dedupSeconds: 30,
        maxTokens: 100_000,
      },
    ],
  }),
  { mode: 0o600 },
);

const main = resolve(import.meta.dir, '../src/main.ts');
const executable = process.env.NULLRIVET_EXECUTABLE;
const daemon = Bun.spawn(
  [executable === undefined ? main : resolve(executable), '--daemon', config],
  {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      XDG_RUNTIME_DIR: runtime,
      ...(process.env.DBUS_SESSION_BUS_ADDRESS === undefined
        ? {}
        : { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS }),
      NULLRIVET_OLLAMA_BASE_URL: `http://127.0.0.1:${model.port}`,
      ...(receiver === 'none' ? {} : { NULLRIVET_SOAK_OTLP_ENDPOINT: endpoint }),
    },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
  },
);
const stderr = new Response(daemon.stderr).text();

// The daemon's processes: those under it by their parents, and those whose command line names the
// soak's directory, as every session's does, which a process that outlived its parent keeps when
// it is given another. Each is known by its pid and its start time, so that a pid used again by
// another process is not taken for it.
const tracked = new Map<number, string>();

const scan = (root: number): { under: number; outside: number } => {
  const children = new Map<number, number[]>();
  const started = new Map<number, string>();
  const marked: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const fields = readFileSync(`/proc/${name}/stat`, 'utf8');
      const after = fields.slice(fields.lastIndexOf(')') + 2).split(' ');
      const parent = Number(after[1]);
      children.set(parent, [...(children.get(parent) ?? []), pid]);
      started.set(pid, after[19] ?? '');
      if (readFileSync(`/proc/${name}/cmdline`, 'utf8').includes(base)) marked.push(pid);
    } catch {
      // Ended while it was read.
    }
  }
  const under = new Set<number>();
  const pending = [root];
  while (pending.length > 0) {
    for (const child of children.get(pending.pop() as number) ?? []) {
      under.add(child);
      pending.push(child);
    }
  }
  for (const pid of [...under, ...marked]) {
    if (pid !== root) tracked.set(pid, started.get(pid) ?? '');
  }
  return {
    under: under.size,
    outside: marked.filter((pid) => pid !== root && !under.has(pid)).length,
  };
};

// The tracked processes still alive, each the same process as was seen.
const alive = (): number[] =>
  [...tracked].flatMap(([pid, start]) => {
    try {
      const fields = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return fields.slice(fields.lastIndexOf(')') + 2).split(' ')[19] === start ? [pid] : [];
    } catch {
      return [];
    }
  });

const field = (status: string, name: string): number =>
  Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(status)?.[1] ?? Number.NaN);

const sum = (values: Iterable<number>): number => {
  let total = 0;
  for (const value of values) total += value;
  return total;
};

interface Stats {
  events: { received: number; deduplicated: number; dropped: Record<string, number> };
  sessions: { started: number; failed: number; cancelled: number; running: number; queued: number };
  telemetry?: {
    metrics?: { exported: number; failed: number; invalid: number; rejected: number };
    traces?: {
      exported: number;
      failed: number;
      invalid: number;
      spans: Record<
        'created' | 'exported' | 'rejected' | 'lost' | 'dropped' | 'droppedRoots' | 'limited',
        number
      >;
    };
    events: Record<string, number>;
    faults: Record<string, number>;
  };
}

// What the daemon's records hold, read as they are written: each read takes the lines written
// whole since the last.
const tally = {
  sessions: 0,
  failed: 0,
  cancelled: 0,
  findings: 0,
  // Sessions that did not record exactly one finding.
  notOneFinding: 0,
  // The events of the sessions.
  events: 0,
  // The events the periodic events.dropped records counted, every reason's.
  dropped: 0,
  unreadable: 0,
  severities: new Map<string, number>(),
  tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  telemetryFailed: new Map<string, number>(),
  telemetryRestored: new Map<string, number>(),
  // Each failure and restore of a signal's export, with the time its record was read.
  transitions: [] as { signal: string; kind: 'failed' | 'restored'; seen: number }[],
  stats: undefined as Stats | undefined,
};
// Why sessions failed, by cause, with the first message and stderr of each cause.
const failures = new Map<string, { count: number; example: string }>();
const add = (counts: Map<string, number>, key: string, value = 1): void => {
  counts.set(key, (counts.get(key) ?? 0) + value);
};

const take = (record: Record<string, unknown>): void => {
  switch (record.type) {
    case 'session': {
      const session = record as unknown as SessionRecord;
      tally.sessions += 1;
      tally.events += session.events;
      if (session.failure === 'cancelled' && !sessionFailed(session)) tally.cancelled += 1;
      if (sessionFailed(session)) {
        tally.failed += 1;
        const cause = String(session.failure ?? `reason ${session.reason}`);
        failures.set(cause, {
          count: (failures.get(cause)?.count ?? 0) + 1,
          example:
            failures.get(cause)?.example ??
            `exit ${session.exit} ${session.signal ?? ''} codes [${session.codes}] ${session.message ?? ''} ${session.problem ?? ''} ${(record.stderr as string | undefined) ?? ''}`.trim(),
        });
      }
      tally.findings += session.findings.length;
      if (session.findings.length !== 1) tally.notOneFinding += 1;
      for (const finding of session.findings) add(tally.severities, finding.severity);
      tally.tokens.input += session.tokens.input;
      tally.tokens.output += session.tokens.output;
      tally.tokens.cache_read += session.tokens.cacheRead;
      tally.tokens.cache_write += session.tokens.cacheWrite;
      break;
    }
    case 'events.dropped':
      tally.dropped += sum(
        Object.values(record).filter((value): value is number => typeof value === 'number'),
      );
      break;
    case 'stats':
      tally.stats = record as unknown as Stats;
      break;
    case 'telemetry.failed':
      add(tally.telemetryFailed, String(record.signal));
      tally.transitions.push({ signal: String(record.signal), kind: 'failed', seen: Date.now() });
      break;
    case 'telemetry.restored':
      add(tally.telemetryRestored, String(record.signal));
      tally.transitions.push({ signal: String(record.signal), kind: 'restored', seen: Date.now() });
      break;
  }
};

let offset = 0;
const readRecords = (): void => {
  let data: Buffer;
  try {
    const fd = openSync(records, 'r');
    try {
      const size = fstatSync(fd).size;
      if (size <= offset) return;
      data = Buffer.alloc(size - offset);
      readSync(fd, data, 0, data.length, offset);
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }
  // A line still being written is read with the next.
  const end = data.lastIndexOf(10);
  if (end === -1) return;
  offset += end + 1;
  for (const line of data.subarray(0, end).toString('utf8').split('\n')) {
    if (line === '') continue;
    try {
      take(JSON.parse(line) as Record<string, unknown>);
    } catch {
      tally.unreadable += 1;
    }
  }
};

const waitFor = async (done: () => boolean, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) return false;
    await Bun.sleep(100);
  }
  return true;
};

const socketReady = await waitFor(() => {
  try {
    return readdirSync(socketDirectory).includes('daemon.sock');
  } catch {
    return false;
  }
}, 30_000);
const cleanUp = (): void => {
  model.stop(true);
  proxy?.stop(true);
  silent?.close();
  rmSync(socketDirectory, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
};

if (!socketReady) {
  daemon.kill('SIGKILL');
  process.stderr.write(`the daemon did not open its socket:\n${await stderr}\n`);
  cleanUp();
  process.exit(1);
}

// One connection, kept open as a shim's is, writing `rate` events a second.
let producer: Socket = createConnection(socket);
producer.on('error', () => {});
let sent = 0;
const writer = setInterval(() => {
  if (producer.destroyed) {
    producer = createConnection(socket);
    producer.on('error', () => {});
  }
  sent += 1;
  producer.write(
    `${JSON.stringify({ source: 'soak', key: `203.0.113.${sent % 50}`, severity: 'medium', data: `Failed password for root, attempt ${sent}` })}\n`,
  );
}, 1_000 / rate);

const problems: string[] = [];
const started = Date.now();

// The times the proxy stopped and listened again, one entry an outage.
const stops: { down: number; up: number }[] = [];
const reopen = (): void => {
  try {
    listen();
  } catch (error) {
    problems.push(`the proxy did not listen again: ${(error as Error).message}`);
    return;
  }
  const last = stops.at(-1);
  if (last !== undefined) last.up = Date.now();
};

// The receiver's state, at each second: down within an outage, up otherwise. The records are read
// at each second too, so that a failure or a restore is dated within a second of its record.
const scheduler =
  receiver === 'intermittent'
    ? setInterval(() => {
        const minute = (Date.now() - started) / 60_000;
        const down = outages.some(([from, to]) => minute >= from && minute < to);
        if (down && proxy !== undefined) {
          proxy.stop(true);
          proxy = undefined;
          stops.push({ down: Date.now(), up: Number.POSITIVE_INFINITY });
        } else if (!down && proxy === undefined) {
          reopen();
        }
        readRecords();
      }, 1_000)
    : undefined;

process.stdout.write(
  'elapsed_s,rss_kib,fds,threads,descendants,outside,events_sent,sessions,failed,findings,dropped,receiver\n',
);
const sample = (): void => {
  const pid = daemon.pid;
  let status = '';
  let fds = Number.NaN;
  try {
    status = readFileSync(`/proc/${pid}/status`, 'utf8');
    fds = readdirSync(`/proc/${pid}/fd`).length;
  } catch {
    return;
  }
  readRecords();
  const processes = scan(pid);
  const state = receiver === 'intermittent' ? (proxy === undefined ? 'down' : 'up') : '';
  // `outside`: processes of the daemon no longer under it, which a leak would make grow.
  process.stdout.write(
    `${Math.round((Date.now() - started) / 1000)},${field(status, 'VmRSS')},${fds},${field(status, 'Threads')},${processes.under},${processes.outside},${sent},${tally.sessions},${tally.failed},${tally.findings},${tally.dropped},${state}\n`,
  );
};
sample();
const sampler = setInterval(sample, sampleSeconds * 1000);
await Promise.race([Bun.sleep(minutes * 60_000), daemon.exited]);
clearInterval(writer);
clearInterval(sampler);
clearInterval(scheduler);
if (receiver === 'intermittent' && proxy === undefined) reopen();
producer.end();

// The daemon finishes what was written: the batches open close, and their sessions run. The run
// waits until no session has ended for 30 seconds, 5 minutes at most, so that the stop drops no
// event and cancels no session.
if (daemon.exitCode === null) {
  const until = Date.now() + 300_000;
  let seen = -1;
  let since = Date.now();
  while (Date.now() < until) {
    readRecords();
    if (tally.sessions !== seen) {
      seen = tally.sessions;
      since = Date.now();
    } else if (Date.now() - since >= 30_000) {
      break;
    }
    await Bun.sleep(1_000);
  }
}

if (daemon.exitCode !== null) problems.push(`the daemon ended by itself, with ${daemon.exitCode}`);
scan(daemon.pid);
daemon.kill('SIGTERM');
const code = await Promise.race([daemon.exited, Bun.sleep(150_000).then(() => null)]);
if (code === null) {
  daemon.kill('SIGKILL');
  problems.push('the daemon did not end within 150 seconds of SIGTERM');
} else if (code !== 0) {
  problems.push(`the daemon exited with ${code}`);
}
const ended = Date.now();
// Its sessions end with it; a process of it still alive a few seconds later was left behind,
// whoever its parent is by then. A last scan finds those started during the drain.
await Bun.sleep(5_000);
scan(daemon.pid);
const left = alive();
if (left.length > 0) problems.push(`processes of the daemon left: ${left.join(', ')}`);
if (readdirSync(socketDirectory).includes('daemon.sock')) problems.push('the socket was left');

// What became of the events, from the stats the daemon wrote at its stop.
readRecords();
const stats = tally.stats;
if (tally.unreadable > 0) problems.push(`${tally.unreadable} lines of the records not JSON`);
if (stats === undefined) {
  problems.push('no stats in the records');
} else {
  const { events, sessions } = stats;
  const dropped = sum(Object.values(events.dropped));
  if (events.received !== sent)
    problems.push(`${sent} events written, ${events.received} received`);
  if (dropped > 0) problems.push(`events dropped: ${JSON.stringify(events.dropped)}`);
  if (events.received !== events.deduplicated + tally.events + dropped) {
    problems.push(
      `the events do not add up: ${events.received} received, ${events.deduplicated} deduplicated, ${tally.events} in sessions, ${dropped} dropped`,
    );
  }
  if (sessions.started !== tally.sessions) {
    problems.push(`${sessions.started} sessions started, ${tally.sessions} recorded`);
  }
  if (sessions.failed > 0 || tally.failed > 0) problems.push(`${sessions.failed} sessions failed`);
  if (sessions.cancelled > 0) problems.push(`${sessions.cancelled} sessions cancelled`);
  if (tally.notOneFinding > 0) {
    problems.push(`${tally.notOneFinding} sessions without exactly one finding`);
  }
}

// What became of the telemetry, by the receiver it had.
const counted = stats?.telemetry;
const signals = ['metrics', 'traces'] as const;
if (receiver !== 'none') {
  const spans = counted?.traces?.spans;
  if (counted === undefined || counted.metrics === undefined || spans === undefined) {
    problems.push('no stats of the telemetry');
  } else {
    if (sum(Object.values(counted.faults)) > 0) {
      problems.push(`faults of the telemetry: ${JSON.stringify(counted.faults)}`);
    }
    if (sum(Object.values(counted.events)) > 0) {
      problems.push(`events of the tasks the telemetry dropped: ${JSON.stringify(counted.events)}`);
    }
    const settled =
      spans.exported + spans.rejected + spans.lost + spans.dropped + spans.droppedRoots;
    if (spans.created !== settled) {
      problems.push(
        `${spans.created} spans created, ${settled} exported, rejected, lost or dropped`,
      );
    }
    if (spans.limited > 0) problems.push(`${spans.limited} spans past their trace's limit`);
    const failedOf = (signal: string): number => tally.telemetryFailed.get(signal) ?? 0;
    const restoredOf = (signal: string): number => tally.telemetryRestored.get(signal) ?? 0;
    // Each outage runs from the proxy's stop to its next stop. In it, a signal's export fails once,
    // while the proxy is down, and is restored once, after it listens again; before the first
    // outage it neither fails nor is restored.
    const outageProblems = (signal: string): string[] => {
      const seen = tally.transitions.filter((transition) => transition.signal === signal);
      const found: string[] = [];
      const early = seen.filter(
        (transition) => transition.seen < (stops[0]?.down ?? Number.POSITIVE_INFINITY),
      );
      if (early.length > 0)
        found.push(`${signal}: ${early.length} changes before the first outage`);
      stops.forEach(({ down, up }, index) => {
        const next = stops[index + 1]?.down ?? Number.POSITIVE_INFINITY;
        const within = seen.filter(
          (transition) => transition.seen >= down && transition.seen < next,
        );
        const failed = within.filter((transition) => transition.kind === 'failed');
        const restored = within.filter((transition) => transition.kind === 'restored');
        if (failed.length !== 1 || restored.length !== 1) {
          found.push(
            `${signal}: in outage ${index + 1}, failed ${failed.length} times and restored ${restored.length}`,
          );
        } else if ((failed[0]?.seen ?? 0) > up || (restored[0]?.seen ?? 0) < up) {
          found.push(
            `${signal}: in outage ${index + 1}, failed after the proxy listened again, or restored before`,
          );
        }
      });
      return found;
    };
    if (receiver === 'intermittent' && stops.length !== outages.length) {
      problems.push(`the proxy stopped ${stops.length} times for ${outages.length} outages`);
    }
    for (const signal of signals) {
      const exports = counted[signal];
      if (exports === undefined) continue;
      if (receiver === 'taking' && (exports.failed > 0 || exports.invalid > 0)) {
        problems.push(`${signal}: ${exports.failed} exports failed, ${exports.invalid} invalid`);
      }
      if (receiver === 'intermittent') {
        if (exports.invalid > 0) problems.push(`${signal}: ${exports.invalid} exports invalid`);
        problems.push(...outageProblems(signal));
      }
      if (receiver === 'unanswered') {
        if (exports.exported > 0) problems.push(`${signal}: ${exports.exported} exports taken`);
        if (failedOf(signal) !== 1 || restoredOf(signal) > 0) {
          problems.push(
            `${signal}: failed ${failedOf(signal)} times and restored ${restoredOf(signal)}, for a receiver that never answers`,
          );
        }
      }
    }
    if (receiver === 'taking') {
      if (counted.metrics.rejected > 0) {
        problems.push(`${counted.metrics.rejected} data points rejected`);
      }
      if (spans.exported !== spans.created) {
        problems.push(`${spans.created} spans created, ${spans.exported} exported`);
      }
    }
    if (receiver === 'intermittent' && (spans.rejected > 0 || spans.exported === 0)) {
      problems.push(`${spans.exported} spans exported, ${spans.rejected} rejected`);
    }
  }
}

// The counts Prometheus holds for the namespace over the run, as the dashboards count them, against
// the daemon's records and the stand-in's answers. Each count is read again for 90 seconds, while
// the receiver passes the last export on.
const fired: string[] = [];
const compared: string[] = [];
if (prometheus !== '' && stats !== undefined) {
  const window = `${Math.ceil((Date.now() - started) / 1000) + 300}s`;
  const query = async (
    expr: string,
  ): Promise<{ metric: Record<string, string>; value: [number, string] }[]> => {
    const url = new URL('/api/v1/query', prometheus);
    url.searchParams.set('query', expr);
    url.searchParams.set('time', String(Date.now() / 1000));
    const answer = (await (await fetch(url, { signal: AbortSignal.timeout(30_000) })).json()) as {
      status: string;
      error?: string;
      data?: { result: { metric: Record<string, string>; value: [number, string] }[] };
    };
    if (answer.status !== 'success' || answer.data === undefined) {
      throw new Error(`Prometheus refused ${expr}: ${answer.error ?? answer.status}`);
    }
    return answer.data.result;
  };
  const series = (name: string): string => {
    const spec = INSTRUMENTS.find((candidate) => candidate.name === name);
    if (spec === undefined) throw new Error(`no instrument is named ${name}`);
    return `${seriesOf(spec).at(-1)}{service_namespace="${namespace}"}`;
  };
  const checks: { what: string; name: string; by?: string; want: Map<string, number> }[] = [
    {
      what: 'events received',
      name: 'nullrivet.daemon.events.received',
      want: new Map([['', stats.events.received]]),
    },
    {
      what: 'events deduplicated',
      name: 'nullrivet.daemon.events.deduplicated',
      want: new Map([['', stats.events.deduplicated]]),
    },
    {
      what: 'sessions started',
      name: 'nullrivet.daemon.sessions.started',
      want: new Map([['', stats.sessions.started]]),
    },
    {
      what: 'sessions concluded',
      name: 'nullrivet.daemon.session.duration',
      want: new Map([['', tally.sessions]]),
    },
    {
      what: 'findings by severity',
      name: 'nullrivet.daemon.findings',
      by: 'nullrivet_severity',
      want: tally.severities,
    },
    {
      what: 'tokens by type',
      name: 'nullrivet.daemon.tokens',
      by: 'nullrivet_token_type',
      want: new Map(Object.entries(tally.tokens)),
    },
    {
      what: 'attempts of requests to the model',
      name: 'nullrivet.daemon.model.duration',
      want: new Map([['', requests]]),
    },
    {
      what: 'tool calls',
      name: 'nullrivet.daemon.tool.calls',
      want: new Map([['', toolCalls]]),
    },
  ];
  // A value of 0 has no series: a counter has none before its first count.
  const differences = async (): Promise<string[]> => {
    const found: string[] = [];
    for (const check of checks) {
      const expr = `sum${check.by === undefined ? '' : ` by (${check.by})`} (${gain(series(check.name), window)})`;
      const got = new Map<string, number>();
      for (const { metric, value } of await query(expr)) {
        got.set(check.by === undefined ? '' : (metric[check.by] ?? ''), Number(value[1]));
      }
      for (const key of new Set([...check.want.keys(), ...got.keys()])) {
        const want = check.want.get(key) ?? 0;
        const have = got.get(key) ?? 0;
        if (want !== have)
          found.push(
            `${check.what}${key === '' ? '' : ` ${key}`}: ${have} in Prometheus, ${want} in the run`,
          );
      }
    }
    return found;
  };
  try {
    let found = await differences();
    const until = Date.now() + 90_000;
    while (found.length > 0 && Date.now() < until) {
      await Bun.sleep(5_000);
      found = await differences();
    }
    problems.push(...found);
    compared.push(...checks.map((check) => check.what));
    for (const { metric } of await query(
      `count by (alertname) (max_over_time(ALERTS{alertstate="firing", service_namespace="${namespace}"}[${window}]))`,
    )) {
      fired.push(metric.alertname ?? '');
    }
    if (receiver === 'taking' && fired.length > 0)
      problems.push(`alerts fired: ${fired.join(', ')}`);
  } catch (error) {
    problems.push(`Prometheus was not read: ${(error as Error).message}`);
  }
}

process.stdout.write(
  [
    `# ${minutes} min at ${rate} events a second, ${sent} events written; receiver ${receiver}${namespace === '' ? '' : `, namespace ${namespace}`}${outages.length === 0 ? '' : `, outages ${outages.map(([from, to]) => `${from}-${to}`).join(',')} min`}`,
    ...(stats === undefined ? [] : [`# events: ${JSON.stringify(stats.events)}`]),
    `# ${tally.sessions} sessions (${tally.failed} failed, ${tally.cancelled} cancelled), ${tally.findings} findings, ${tally.events} events in them; the stand-in answered ${requests} requests, ${toolCalls} with a tool call`,
    ...[...failures].map(
      ([cause, { count, example }]) => `# failed: ${cause} x${count}: ${example.slice(0, 300)}`,
    ),
    ...(counted === undefined
      ? []
      : [
          `# telemetry: ${JSON.stringify(counted)}`,
          `# telemetry.failed ${JSON.stringify(Object.fromEntries(tally.telemetryFailed))}, telemetry.restored ${JSON.stringify(Object.fromEntries(tally.telemetryRestored))}`,
        ]),
    ...(compared.length === 0 ? [] : [`# Prometheus compared: ${compared.join(', ')}`]),
    ...(prometheus === ''
      ? []
      : [`# alerts fired: ${fired.length === 0 ? 'none' : fired.join(', ')}`]),
    `# stopped ${new Date(ended).toISOString()}`,
    `# end: ${problems.length === 0 ? 'clean' : problems.join('; ')}`,
    '',
  ].join('\n'),
);
if (problems.length > 0) process.stderr.write(`${await stderr}\n`);
cleanUp();
process.exit(problems.length === 0 ? 0 : 1);
