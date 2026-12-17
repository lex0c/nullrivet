// The daemon's path of a task's NDJSON under load, run by scripts/telemetry-validation.ts in a
// process of its own, so that its CPU time is the daemon's code alone. Each session's task is
// `cat` of a stream written for it, which the daemon's session reads as fast as it comes: the
// reading is then all the work. With telemetry, its metrics and the traces of every session go to
// the endpoint given.
//
//   bun scripts/telemetry-load.ts '{"telemetry":true,"endpoint":"http://127.0.0.1:4318",
//     "sessions":300,"rate":100,"steps":100,"deltas":1,"concurrency":8}'
//
// `rate` is the sessions started a second, 0 for as fast as they end. One JSON line on stdout: the
// CPU time, the events read, the sessions, the telemetry's counts and the resident memory sampled.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonConfig, DaemonRule } from '../src/daemon/config.ts';
import type { Batch } from '../src/daemon/events.ts';
import { sessionFailed, startSession } from '../src/daemon/session.ts';
import { Telemetry } from '../src/daemon/telemetry.ts';

interface Plan {
  telemetry: boolean;
  endpoint: string;
  sessions: number;
  rate: number;
  steps: number;
  deltas: number;
  concurrency: number;
}

const plan = JSON.parse(process.argv[2] ?? '{}') as Plan;
const base = mkdtempSync(join(tmpdir(), 'nullrivet-load-'));

// One step of the agent: a request, its text, its usage and a tool call, half of which fail.
const lines: string[] = [JSON.stringify({ v: 1, at: '@', type: 'agent:start' })];
for (let step = 1; step <= plan.steps; step++) {
  const id = `m${step}`;
  lines.push(JSON.stringify({ v: 1, at: '@', type: 'model:start', id, attempt: 1 }));
  for (let delta = 0; delta < plan.deltas; delta++) {
    lines.push(JSON.stringify({ v: 1, at: '@', type: 'text:delta', text: 'Reading the file. ' }));
  }
  lines.push(
    JSON.stringify({
      v: 1,
      at: '@',
      type: 'model:end',
      id,
      outcome: 'success',
      durationMs: 5,
      firstTokenMs: 2,
    }),
  );
  lines.push(
    JSON.stringify({
      v: 1,
      at: '@',
      type: 'usage',
      id,
      input: 120,
      output: 12,
      cacheRead: 0,
      cacheWrite: 0,
    }),
  );
  lines.push(
    JSON.stringify({
      v: 1,
      at: '@',
      type: 'tool:start',
      id: `t${step}`,
      name: 'read_file',
      args: { path: 'notes.txt' },
      step,
    }),
  );
  lines.push(
    JSON.stringify({
      v: 1,
      at: '@',
      type: 'tool:end',
      id: `t${step}`,
      name: 'read_file',
      content: 'Failed password for root from 198.51.100.23',
      isError: step % 2 === 0,
      ...(step % 2 === 0 ? { meta: { errorCode: 'fs.not_found' } } : {}),
    }),
  );
}
lines.push(JSON.stringify({ v: 1, at: '@', type: 'agent:end', reason: 'done' }));
const stream = `${lines.join('\n')}\n`;
const EVENTS = lines.length;

const rule = {
  id: 'load',
  source: 'load',
  preset: 'monitor',
  cwd: base,
  model: 'ollama/qwen2.5-coder:7b',
  objective: 'Classify the events.',
  batch: { events: 1, seconds: 60, bytes: 65_536 },
  dedupSeconds: 0,
  timeoutMs: 600_000,
  maxTokens: 1_000_000_000,
  vm: false,
} as DaemonRule;
const telemetry = plan.telemetry
  ? await Telemetry.start({
      config: {
        budget: { sessionsPerHour: 1_000_000, tokensPerHour: 1_000_000_000_000 },
        rules: [rule],
        telemetry: {
          endpoint: plan.endpoint,
          metricsUrl: `${plan.endpoint}/v1/metrics`,
          tracesUrl: `${plan.endpoint}/v1/traces`,
          protocol: 'http/protobuf',
          timeoutMs: 10_000,
          headers: {},
          resource: {},
          metrics: { intervalMs: 10_000 },
          traces: { sampleRate: 1 },
        },
      } as unknown as DaemonConfig & { telemetry: NonNullable<DaemonConfig['telemetry']> },
      version: '0.0.0',
      snapshot: () => ({}) as never,
      write: () => undefined,
      secrets: [],
    })
  : null;

const rss: number[] = [];
const sampler = setInterval(() => rss.push(process.memoryUsage().rss), 250);
const cpu = process.cpuUsage();
const started = performance.now();
let next = 0;
let done = 0;
// Each slot writes its session's stream with the time it starts, as the task would date its events.
const slot = async (index: number): Promise<void> => {
  const file = join(base, `stream-${index}.ndjson`);
  while (next < plan.sessions) {
    next += 1;
    if (plan.rate > 0) {
      await Bun.sleep(Math.max(0, started + (next * 1000) / plan.rate - performance.now()));
    }
    writeFileSync(file, stream.replaceAll('"@"', JSON.stringify(new Date().toISOString())));
    const now = performance.now();
    const batch = {
      rule,
      events: [{ source: 'load', line: 'event' }],
      receivedAt: now,
      queuedAt: now,
      startedAt: now,
    } as unknown as Batch;
    const steps = telemetry?.sessionStarted(batch) ?? null;
    const session = startSession(batch, {
      command: () => ['cat', file],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      ...(steps === null ? {} : { steps }),
    });
    const record = await session.record;
    if (record.reason === 'done' && !sessionFailed(record)) done += 1;
    telemetry?.sessionEnded(record, batch);
  }
};
await Promise.all(Array.from({ length: plan.concurrency }, (_, index) => slot(index)));
const wallMs = performance.now() - started;
await telemetry?.shutdown(10_000);
const cpuUsage = process.cpuUsage(cpu);
clearInterval(sampler);
rmSync(base, { recursive: true, force: true });
process.stdout.write(
  `${JSON.stringify({
    cpuMs: (cpuUsage.user + cpuUsage.system) / 1000,
    wallMs,
    events: EVENTS * plan.sessions,
    eventsPerSession: EVENTS,
    sessions: plan.sessions,
    done,
    traces: telemetry?.stats.traces ?? null,
    metrics: telemetry?.stats.metrics ?? null,
    eventsDropped: telemetry?.stats.events ?? null,
    rss,
  })}\n`,
);
