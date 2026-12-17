// Runs the daemon for a while against a local stand-in for a model, with events written to its
// socket at a steady rate, and samples what the daemon holds: its memory, its descriptors, its
// threads and the processes under it. At the end it stops the daemon as a unit's stop does and
// checks that nothing of it is left: its processes, its socket. It reaches no provider: what it
// measures is the daemon's, its sandboxes' and its sessions' bookkeeping over hours or days, not a
// model's. Exits 1 when the daemon did not end cleanly or left something behind.
//
//   bun scripts/daemon-soak.ts --minutes 1440 --rate 0.5 --sample 60 --preset monitor
//
// Sessions run in the preset's sandbox, so Bubblewrap is needed. Each line of the output is a
// sample; the last lines sum up how memory and descriptors went from the first tenth of the run
// to the last.
//
// With --telemetry URL, the daemon exports its metrics every 10 seconds and the trace of every
// session to that OTLP receiver, over --protocol (http/protobuf by default); the last lines then
// hold the telemetry's counts from the daemon's last stats. A receiver that is down, or one that
// never answers, shows what the telemetry holds in memory meanwhile.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type SessionRecord, sessionFailed } from '../src/daemon/session.ts';

const option = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
};
const minutes = Number(option('minutes', '10'));
const rate = Number(option('rate', '1'));
const sampleSeconds = Number(option('sample', '10'));
const preset = option('preset', 'monitor');
const telemetry = option('telemetry', '');
const protocol = option('protocol', 'http/protobuf');
if (![minutes, rate, sampleSeconds].every((value) => Number.isFinite(value) && value > 0)) {
  process.stderr.write(
    'usage: bun scripts/daemon-soak.ts [--minutes N] [--rate N] [--sample N] [--preset P] [--telemetry URL] [--protocol P]\n',
  );
  process.exit(2);
}
const runtime = process.env.XDG_RUNTIME_DIR;
if (runtime === undefined) {
  process.stderr.write('XDG_RUNTIME_DIR is not set: the socket is made under it\n');
  process.exit(2);
}

// A stand-in for Ollama's chat endpoint: the first request of a session records a finding, the
// next ends it. It keeps no request.
let requests = 0;
const model = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request) {
    if (new URL(request.url).pathname !== '/api/chat') return new Response('', { status: 404 });
    const body = (await request.json()) as { messages: { role: string }[] };
    requests += 1;
    const answered = body.messages.some((message) => message.role === 'tool');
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
    ...(telemetry === ''
      ? {}
      : {
          telemetry: {
            endpointEnv: 'NULLRIVET_SOAK_OTLP_ENDPOINT',
            protocol,
            metrics: { intervalSeconds: 10 },
            traces: { sampleRate: 1 },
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
      ...(telemetry === '' ? {} : { NULLRIVET_SOAK_OTLP_ENDPOINT: telemetry }),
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

// Why sessions failed, by cause, with the first message and stderr of each cause.
const failures = new Map<string, { count: number; example: string }>();

const DROPPED = ['invalid', 'unrouted', 'queue', 'window', 'stopped', 'memory'];

const counts = (): Record<string, number> => {
  failures.clear();
  const found: Record<string, number> = {
    session: 0,
    failed: 0,
    cancelled: 0,
    findings: 0,
    dropped: 0,
  };
  let text = '';
  try {
    text = readFileSync(records, 'utf8');
  } catch {
    return found;
  }
  for (const line of text.split('\n')) {
    if (line === '') continue;
    // A line the daemon is writing as the file is read, or one a failed write cut short.
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (record.type === 'session') {
      found.session = (found.session ?? 0) + 1;
      if (record.failure === 'cancelled' && !sessionFailed(record as Partial<SessionRecord>)) {
        found.cancelled = (found.cancelled ?? 0) + 1;
      }
      if (sessionFailed(record as Partial<SessionRecord>)) {
        found.failed = (found.failed ?? 0) + 1;
        const cause = String(record.failure ?? `reason ${record.reason}`);
        const known = failures.get(cause);
        failures.set(cause, {
          count: (known?.count ?? 0) + 1,
          example:
            known?.example ??
            `exit ${record.exit} ${record.signal ?? ''} codes [${record.codes}] ${record.message ?? ''} ${record.problem ?? ''} ${record.stderr ?? ''}`.trim(),
        });
      }
      found.findings = (found.findings ?? 0) + (record.findings as unknown[]).length;
    }
    if (record.type === 'events.dropped') {
      for (const name of DROPPED) {
        const value = record[name];
        if (typeof value === 'number') found.dropped = (found.dropped ?? 0) + value;
      }
    }
  }
  return found;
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

const samples: { rss: number; fds: number }[] = [];
const started = Date.now();
process.stdout.write(
  'elapsed_s,rss_kib,fds,threads,descendants,outside,events_sent,sessions,failed,findings,dropped\n',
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
  const rss = field(status, 'VmRSS');
  samples.push({ rss, fds });
  const seen = counts();
  const processes = scan(pid);
  // `outside`: processes of the daemon no longer under it, which a leak would make grow.
  process.stdout.write(
    `${Math.round((Date.now() - started) / 1000)},${rss},${fds},${field(status, 'Threads')},${processes.under},${processes.outside},${sent},${seen.session},${seen.failed},${seen.findings},${seen.dropped}\n`,
  );
};
sample();
const sampler = setInterval(sample, sampleSeconds * 1000);
await Promise.race([Bun.sleep(minutes * 60_000), daemon.exited]);
clearInterval(writer);
clearInterval(sampler);
producer.end();

const problems: string[] = [];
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
// Its sessions end with it; a process of it still alive a few seconds later was left behind,
// whoever its parent is by then. A last scan finds those started during the drain.
await Bun.sleep(5_000);
scan(daemon.pid);
const left = alive();
if (left.length > 0) problems.push(`processes of the daemon left: ${left.join(', ')}`);
if (readdirSync(socketDirectory).includes('daemon.sock')) problems.push('the socket was left');

// The telemetry's counts in the daemon's last stats; a fault of it is a problem of the run.
const exported = ((): Record<string, unknown> | undefined => {
  if (telemetry === '') return undefined;
  const stats = readFileSync(records, 'utf8')
    .split('\n')
    .filter((line) => line.includes('"type":"stats"'))
    .at(-1);
  const counted = stats === undefined ? undefined : JSON.parse(stats).telemetry;
  const faults = Object.values((counted?.faults ?? {}) as Record<string, number>);
  if (counted === undefined) problems.push('no stats of the telemetry');
  else if (faults.some((count) => count > 0)) problems.push('faults of the telemetry');
  return counted;
})();

const tenth = Math.max(1, Math.floor(samples.length / 10));
const mean = (values: number[]): number =>
  Math.round(values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length));
const first = samples.slice(0, tenth);
const last = samples.slice(-tenth);
const seen = counts();
process.stdout.write(
  [
    `# ${minutes} min, ${sent} events, ${seen.session} sessions (${seen.failed} failed, ${seen.cancelled} cancelled at the end), ${seen.findings} findings, ${seen.dropped} events dropped`,
    `# rss KiB: first tenth ${mean(first.map((s) => s.rss))}, last tenth ${mean(last.map((s) => s.rss))}, max ${Math.max(...samples.map((s) => s.rss))}`,
    `# fds: first tenth ${mean(first.map((s) => s.fds))}, last tenth ${mean(last.map((s) => s.fds))}, max ${Math.max(...samples.map((s) => s.fds))}`,
    ...[...failures].map(
      ([cause, { count, example }]) => `# failed: ${cause} x${count}: ${example.slice(0, 300)}`,
    ),
    ...(exported === undefined ? [] : [`# telemetry: ${JSON.stringify(exported)}`]),
    `# end: ${problems.length === 0 ? 'clean' : problems.join('; ')}`,
    '',
  ].join('\n'),
);
if (problems.length > 0) process.stderr.write(`${await stderr}\n`);
cleanUp();
process.exit(problems.length === 0 ? 0 : 1);
