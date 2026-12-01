import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { AgentEndReason, TurnLimit } from '../agent/events.ts';
import { FAMILY_ADAPTERS } from '../providers/catalog.ts';
import type { ProviderFamily } from '../providers/types.ts';
import { verifyEvidence } from '../sandbox/evidence-verify.ts';
import { LineSplitter } from '../sandbox/lines.ts';
import {
  FINDING_SEVERITIES,
  type Finding,
  type FindingSeverity,
  MAX_FINDINGS,
} from '../tools/report-finding.ts';
import type { DaemonRule } from './config.ts';
import { type Batch, batchInput, severityRank } from './events.ts';

// A finding as the session record gives it: the model's severity and the floor the events' shims
// gave are kept as they came, and the severity is the higher of the two.
export interface RecordedFinding extends Omit<Finding, 'severity'> {
  modelSeverity: FindingSeverity;
  sourceSeverity?: FindingSeverity;
  severity: FindingSeverity;
}

export interface SessionRecord {
  v: 1;
  type: 'session';
  id: string;
  rule: string;
  preset: string;
  startedAt: string;
  endedAt: string;
  events: number;
  // The events' lines were reduced to the rule's bytes before the task was given them.
  reduced: boolean;
  exit: number | null;
  signal?: string;
  reason?: AgentEndReason;
  limit?: TurnLimit;
  message?: string;
  // The codes of the task's errors and notices, in the order they came.
  codes: string[];
  // What the supervisor saw go wrong with the process itself.
  failure?: 'spawn' | 'protocol' | 'deadline' | 'cancelled' | 'no end';
  // What the task's usage events added up to; `estimated` of it was counted at estimates.
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    estimated: number;
  };
  findings: RecordedFinding[];
  // The task's final reply: text of the model, not a fact of the runtime.
  report: string;
  reportTruncated?: true;
  evidence: {
    path: string;
    hash?: string;
    entries?: number;
    failure?: string;
    // For a log the task never closed, as the verifier found it.
    verified?: 'complete' | 'incomplete' | 'corrupted';
  } | null;
  // The end of what the task wrote on stderr, for an operator who looks into a failure.
  stderr?: string;
}

export const sessionTokens = (record: Pick<SessionRecord, 'tokens'>): number =>
  record.tokens.input + record.tokens.output + record.tokens.cacheRead + record.tokens.cacheWrite;

// A line of the task's NDJSON may hold a whole tool result; past this the task is not followed.
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const MAX_REPORT_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 4 * 1024;

export interface SessionTiming {
  // The task's time limit is its turn's; its sandbox's start and close come before and after.
  marginMs: number;
  // After SIGINT, which ends the task cleanly, closing its sandbox and evidence log.
  interruptMs: number;
  // After SIGTERM, which ends the process without its close.
  terminateMs: number;
}

export const DEFAULT_TIMING: SessionTiming = {
  marginMs: 120_000,
  interruptMs: 30_000,
  terminateMs: 5_000,
};

// The task's arguments. The objective comes after `--`, so it is never read as an option, and it
// is never empty: without it, the task's stdin would become the task.
export const sessionArgs = (rule: DaemonRule): string[] => [
  '--json',
  '--unattended',
  rule.preset,
  '--cwd',
  rule.cwd,
  '--model',
  rule.model,
  ...(rule.effort === undefined ? [] : ['--effort', rule.effort]),
  ...(rule.maxSteps === undefined ? [] : ['--max-steps', String(rule.maxSteps)]),
  '--timeout',
  `${Math.ceil(rule.timeoutMs / 1000)}s`,
  '--max-tokens',
  String(rule.maxTokens),
  ...(rule.engagement === undefined ? [] : ['--engagement', rule.engagement.path]),
  ...(rule.vm ? ['--vm'] : []),
  '--',
  rule.objective,
];

// What the task's environment holds, named one by one: the daemon's environment may hold the keys
// of every provider and the credentials of its channels, and the task gets none of them but the
// key of its own model's family, with that family's settings.
const PASSED = [
  'HOME',
  'PATH',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
];

export const sessionEnv = (
  rule: DaemonRule,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  const family = rule.model.slice(0, rule.model.indexOf('/')) as ProviderFamily;
  const prefix = `NULLRIVET_${family.toUpperCase()}_`;
  const passed: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (
      PASSED.includes(name) ||
      name === FAMILY_ADAPTERS[family].apiKeyEnv ||
      name.startsWith(prefix)
    ) {
      passed[name] = value;
    }
  }
  return passed;
};

const isFinding = (value: unknown): value is Finding => {
  if (typeof value !== 'object' || value === null) return false;
  const f = value as Record<string, unknown>;
  return (
    typeof f.title === 'string' &&
    (FINDING_SEVERITIES as readonly unknown[]).includes(f.severity) &&
    typeof f.category === 'string' &&
    typeof f.summary === 'string' &&
    Array.isArray(f.evidence) &&
    f.evidence.every((item) => typeof item === 'string') &&
    typeof f.actionRequired === 'boolean' &&
    (f.action === undefined || typeof f.action === 'string')
  );
};

const recorded = (finding: Finding, floor: FindingSeverity | undefined): RecordedFinding => {
  const { severity: modelSeverity, ...rest } = finding;
  const severity =
    floor !== undefined && severityRank(floor) > severityRank(modelSeverity)
      ? floor
      : modelSeverity;
  return {
    ...rest,
    modelSeverity,
    ...(floor === undefined ? {} : { sourceSeverity: floor }),
    severity,
  };
};

export interface RunningSession {
  id: string;
  batch: Batch;
  // Ends the task: SIGINT, then SIGTERM, then SIGKILL, each after its grace time.
  cancel(): void;
  // Sends SIGKILL now, when the daemon cannot wait.
  kill(): void;
  record: Promise<SessionRecord>;
}

export interface SessionDeps {
  command: (args: readonly string[]) => string[];
  env: Readonly<Record<string, string | undefined>>;
  timing?: SessionTiming;
  now?: () => number;
}

export const startSession = (batch: Batch, deps: SessionDeps): RunningSession => {
  const timing = deps.timing ?? DEFAULT_TIMING;
  const now = deps.now ?? Date.now;
  const id = randomBytes(6).toString('hex');
  const { rule } = batch;
  const startedAt = new Date(now()).toISOString();
  const input = batchInput(batch);
  const record: SessionRecord = {
    v: 1,
    type: 'session',
    id,
    rule: rule.id,
    preset: rule.preset,
    startedAt,
    endedAt: startedAt,
    events: batch.events.length,
    reduced: input.reduced,
    exit: null,
    codes: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, estimated: 0 },
    findings: [],
    report: '',
    evidence: null,
  };
  let child: ChildProcess;
  try {
    const [file, ...args] = deps.command(sessionArgs(rule));
    // A process group of its own: an interrupt typed at the daemon's terminal reaches the daemon,
    // which ends each task by its own steps, not the tasks at once.
    child = spawn(file as string, args, {
      env: sessionEnv(rule, deps.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
  } catch {
    record.failure = 'spawn';
    record.endedAt = new Date(now()).toISOString();
    return { id, batch, cancel: () => {}, kill: () => {}, record: Promise.resolve(record) };
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  let exited = false;
  let cancelling = false;
  const signal = (name: NodeJS.Signals): void => {
    if (exited) return;
    try {
      child.kill(name);
    } catch {
      // Gone already.
    }
  };
  const cancel = (failure: NonNullable<SessionRecord['failure']>): void => {
    if (cancelling || exited) return;
    cancelling = true;
    record.failure ??= failure;
    signal('SIGINT');
    timers.push(setTimeout(() => signal('SIGTERM'), timing.interruptMs));
    timers.push(setTimeout(() => signal('SIGKILL'), timing.interruptMs + timing.terminateMs));
  };
  timers.push(setTimeout(() => cancel('deadline'), rule.timeoutMs + timing.marginMs));

  // The task's NDJSON, of which only what the record needs is kept: tool arguments and results,
  // text before the last tool call and reasoning, which may hold sensitive data, are dropped as
  // they are read.
  let reportBytes = 0;
  const onLine = (line: string): void => {
    if (line.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      cancel('protocol');
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      cancel('protocol');
      return;
    }
    const event = parsed as Record<string, unknown>;
    if (event.v !== 1) {
      cancel('protocol');
      return;
    }
    switch (event.type) {
      case 'usage': {
        const counted =
          Number(event.input) +
          Number(event.output) +
          Number(event.cacheRead) +
          Number(event.cacheWrite);
        if (!Number.isFinite(counted)) {
          cancel('protocol');
          return;
        }
        record.tokens.input += Number(event.input);
        record.tokens.output += Number(event.output);
        record.tokens.cacheRead += Number(event.cacheRead);
        record.tokens.cacheWrite += Number(event.cacheWrite);
        if (event.estimated === true) record.tokens.estimated += counted;
        return;
      }
      case 'tool:start':
        record.report = '';
        reportBytes = 0;
        delete record.reportTruncated;
        return;
      case 'text:delta': {
        if (typeof event.text !== 'string' || record.reportTruncated === true) return;
        const bytes = Buffer.byteLength(event.text);
        if (reportBytes + bytes > MAX_REPORT_BYTES) {
          record.reportTruncated = true;
          return;
        }
        record.report += event.text;
        reportBytes += bytes;
        return;
      }
      case 'tool:end': {
        const finding = (event.meta as Record<string, unknown> | undefined)?.finding;
        if (event.name === 'report_finding' && event.isError === false && isFinding(finding)) {
          if (record.findings.length < MAX_FINDINGS)
            record.findings.push(recorded(finding, batch.floor));
        }
        return;
      }
      case 'agent:end':
        record.reason = event.reason as AgentEndReason;
        if (typeof event.limit === 'string') record.limit = event.limit as TurnLimit;
        if (typeof event.message === 'string') record.message = event.message;
        return;
      case 'error':
      case 'warning':
      case 'info':
        if (typeof event.code === 'string') record.codes.push(event.code);
        return;
      case 'evidence':
        if (typeof event.path !== 'string') return;
        record.evidence = { ...(record.evidence ?? {}), path: event.path };
        if (event.state === 'closed') {
          if (typeof event.hash === 'string') record.evidence.hash = event.hash;
          if (typeof event.entries === 'number') record.evidence.entries = event.entries;
          if (typeof event.failure === 'string') record.evidence.failure = event.failure;
        }
        return;
      default:
        return;
    }
  };
  const splitter = new LineSplitter(MAX_LINE_BYTES, onLine, () => cancel('protocol'));
  child.stdout?.on('data', (chunk: Buffer) => splitter.push(chunk));
  let stderr = Buffer.alloc(0);
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = Buffer.concat([stderr, chunk]).subarray(-MAX_STDERR_BYTES);
  });
  // A task that ends before it read its input closes the pipe: the write fails, and its exit says
  // why.
  child.stdin?.on('error', () => {});
  child.stdin?.end(input.text);

  const done = new Promise<SessionRecord>((resolveRecord) => {
    // Every error is handled: one after the process started, as a signal it could not be sent,
    // changes nothing of its record.
    child.on('error', () => {
      if (child.pid === undefined) record.failure ??= 'spawn';
    });
    child.once('close', (code, killedBy) => {
      exited = true;
      for (const timer of timers) clearTimeout(timer);
      record.exit = code;
      if (killedBy !== null) record.signal = killedBy;
      if (record.reason === undefined) record.failure ??= 'no end';
      // A log the task opened and never closed, as when it was killed: what the verifier finds of
      // it is all that can be said.
      if (record.evidence !== null && record.evidence.hash === undefined) {
        try {
          record.evidence.verified = verifyEvidence(record.evidence.path).status;
        } catch {
          record.evidence.verified = 'corrupted';
        }
      }
      const tail = stderr.toString('utf8').trim();
      if (tail !== '') record.stderr = tail;
      record.endedAt = new Date(now()).toISOString();
      resolveRecord(record);
    });
  });

  return {
    id,
    batch,
    cancel: () => cancel('cancelled'),
    kill: () => signal('SIGKILL'),
    record: done,
  };
};
