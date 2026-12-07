import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { AgentEndReason, TurnLimit } from '../agent/events.ts';
import { EVIDENCE_EXIT_CODES, EXIT_CODES } from '../cli/exit-codes.ts';
import { errorMessage } from '../errors.ts';
import { MAX_SERVERS, SERVER_NAME } from '../mcp/config.ts';
import type { ProviderFamily } from '../providers/types.ts';
import type { VerdictStatus } from '../sandbox/evidence-verify.ts';
import { LineSplitter } from '../sandbox/lines.ts';
import { MAX_PROPOSALS, type Proposal, parseProposal } from '../tools/propose-response.ts';
import {
  type Finding,
  type FindingSeverity,
  MAX_FINDINGS,
  parseFinding,
} from '../tools/report-finding.ts';
import type { Attestation } from './attestation.ts';
import type { DaemonRule } from './config.ts';
import { type Batch, batchInput, severityRank } from './events.ts';
import type { ProposalContext } from './response.ts';
import { passedToTask } from './task-env.ts';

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
  // The highest severity the events' shims gave, the floor of the findings' severity.
  sourceSeverity?: FindingSeverity;
  // The events' lines were reduced to the rule's bytes before the task was given them.
  reduced: boolean;
  exit: number | null;
  signal?: string;
  reason?: AgentEndReason;
  limit?: TurnLimit;
  message?: string;
  // The codes of the task's errors and notices, in the order they came.
  codes: string[];
  // What the supervisor saw go wrong: the task was not started (`unsafe`, `spawn`), its output
  // broke the protocol, it was stopped (`deadline`, `cancelled`), it ended without its end, or its
  // exit code says otherwise than its end (`inconsistent`).
  failure?: 'unsafe' | 'spawn' | 'protocol' | 'deadline' | 'cancelled' | 'no end' | 'inconsistent';
  // Why the task was not started, for `unsafe`.
  problem?: string;
  // What the task's usage events added up to; `estimated` of it was counted at estimates.
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    estimated: number;
  };
  // Whether those events account for the whole task: only when it ended with its end and an exit
  // code that agrees with it. Otherwise a request may have been spent without its event.
  accounting: 'complete' | 'incomplete';
  findings: RecordedFinding[];
  // For a rule with an MCP file, the MCP tools its task called, as the runtime marked their results:
  // every call, those the server may have acted on (`charged`, which the hourly budget counts),
  // those refused by the rule's limit of calls (`limited`), the other errors (`failed`), and the
  // servers called. Their arguments are left out: they can hold what the task read.
  mcp?: { calls: number; charged: number; failed: number; limited: number; servers: string[] };
  // The text of the model's last response that had text: text of the model, not a fact of the
  // runtime.
  report: string;
  reportTruncated?: true;
  evidence: {
    path: string;
    // What the task said of the log when it closed it; null for a log it never closed.
    declared: { hash: string; entries: number; failure?: string } | null;
    // What the verifier found of the log, run by the daemon, against the declared hash when there
    // is one; null when it could not be run.
    verified: VerdictStatus | null;
  } | null;
  // The end of what the task wrote on stderr, for an operator who looks into a failure.
  stderr?: string;
}

// Whether a session failed: its task ended with an error, or the daemon saw it fail. A session
// the daemon cancelled, which it does at a drain only, did not, unless its task had ended with an
// error already. The statistics and the notifications count by this alone.
export const sessionFailed = (record: Pick<SessionRecord, 'reason' | 'failure'>): boolean =>
  record.reason === 'error' || (record.failure !== undefined && record.failure !== 'cancelled');

export const sessionTokens = (record: Pick<SessionRecord, 'tokens'>): number =>
  record.tokens.input + record.tokens.output + record.tokens.cacheRead + record.tokens.cacheWrite;

// A line of the task's NDJSON may hold a whole tool result; past this the task is not followed.
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const MAX_REPORT_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 4 * 1024;
const MAX_MESSAGE_CHARS = 4 * 1024;
const MAX_CODES = 32;
const MAX_PATH_CHARS = 4096;
const CODE = /^[a-z][a-z.]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
const REASONS: readonly AgentEndReason[] = ['done', 'aborted', 'error', 'budget'];
const LIMITS: readonly TurnLimit[] = ['steps', 'time', 'context', 'output', 'tokens'];

export interface SessionTiming {
  // The checks before the task starts. They read the filesystem, which can stop answering, as a
  // network or FUSE mount does: past this the task is not started.
  checkMs: number;
  // The task's time limit is its turn's; its sandbox's start and close come before and after.
  marginMs: number;
  // After SIGINT, which ends the task cleanly, closing its sandbox and evidence log.
  interruptMs: number;
  // After SIGTERM, which ends the process without its close.
  terminateMs: number;
  // The evidence verifier, after the task ended: past this it is killed and the log left unverified.
  verifyMs: number;
  // After a cancel, which a drain makes, how long the session is given to end, its verifier
  // included, which is then killed and the log left unverified: the drain waits no longer.
  cancelMs: number;
}

export const DEFAULT_TIMING: SessionTiming = {
  checkMs: 30_000,
  marginMs: 120_000,
  interruptMs: 30_000,
  terminateMs: 5_000,
  verifyMs: 60_000,
  // The task's steps of ending, and 20 seconds for its verifier.
  cancelMs: 55_000,
};

// Past every limit a session holds, the time its task and verifier are given to be reaped and to
// close their pipes once killed.
const OVERDUE_GRACE_MS = 60_000;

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
  ...(rule.engagement === undefined
    ? []
    : [
        '--engagement',
        rule.engagement.path,
        // The task refuses a file other than the one the daemon checked, changed since.
        '--engagement-sha256',
        rule.engagement.sha256,
      ]),
  ...(rule.mcp === undefined
    ? []
    : [
        '--mcp',
        rule.mcp.path,
        // The task refuses a file other than the one the daemon checked, changed since.
        '--mcp-sha256',
        rule.mcp.sha256,
        '--max-mcp-calls',
        String(rule.mcp.maxCalls),
      ]),
  ...(rule.vm ? ['--vm'] : []),
  // The task is told each action's longest duration and nothing else of the rule's limits, which
  // the daemon checks: a model its input manipulated learns no more of the policy than it needs.
  ...(rule.response === undefined
    ? []
    : [
        '--response',
        Object.entries(rule.response.actions)
          .map(([action, limits]) => `${action}=${limits.maxSeconds}`)
          .join(','),
      ]),
  // The project's AGENTS.md comes first in the task's conversation, worded as the project's
  // conventions: in a repository others write to, an instruction there reaches the model more
  // readily than one in an event. A rule reads them only when told the project is trusted.
  ...(rule.agentsMd === true ? [] : ['--no-agents']),
  '--',
  rule.objective,
];

// The task's environment: what every task is given, its model's family's key and settings, and
// the credentials its rule's MCP file names, which no other rule's task gets.
export const sessionEnv = (
  rule: DaemonRule,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  const family = rule.model.slice(0, rule.model.indexOf('/')) as ProviderFamily;
  const mcp = rule.mcp?.variables ?? [];
  const passed: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (passedToTask(name, family) || mcp.includes(name))) {
      passed[name] = value;
    }
  }
  return passed;
};

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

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

class ProtocolError extends Error {}

const violated = (what: string): never => {
  throw new ProtocolError(what);
};

// The evidence verifier run as nullrivet's own `--verify-evidence`, in a process apart: a log can
// be large, and reading it here would hold the daemon's events back meanwhile.
export const evidenceVerifier =
  (
    command: (args: readonly string[]) => string[],
    env: Readonly<Record<string, string | undefined>>,
  ) =>
  (path: string, hash: string | undefined, signal: AbortSignal): Promise<VerdictStatus | null> =>
    new Promise((resolveStatus) => {
      if (signal.aborted) {
        resolveStatus(null);
        return;
      }
      const [file, ...args] = command([
        '--verify-evidence',
        path,
        ...(hash === undefined ? [] : ['--expected-hash', hash]),
      ]);
      let verifier: ChildProcess;
      try {
        verifier = spawn(file as string, args, {
          env: {
            ...(env.PATH === undefined ? {} : { PATH: env.PATH }),
            ...(env.HOME === undefined ? {} : { HOME: env.HOME }),
          },
          stdio: 'ignore',
        });
      } catch {
        resolveStatus(null);
        return;
      }
      // Ended with the session, or past its time: the log is left unverified.
      const stop = (): void => {
        try {
          verifier.kill('SIGKILL');
        } catch {
          // Gone already.
        }
      };
      signal.addEventListener('abort', stop, { once: true });
      verifier.on('error', () => resolveStatus(null));
      verifier.once('close', (code) => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) {
          resolveStatus(null);
          return;
        }
        const status = (Object.entries(EVIDENCE_EXIT_CODES) as [VerdictStatus, number][]).find(
          ([, exit]) => exit === code,
        );
        resolveStatus(status === undefined ? null : status[0]);
      });
    });

export interface RunningSession {
  id: string;
  batch: Batch;
  // Ends the task: SIGINT, then SIGTERM, then SIGKILL, each after its grace time.
  cancel(): void;
  // Sends SIGKILL now, when the daemon cannot wait.
  kill(): void;
  // When the session has passed every limit it holds, one after the other: its checks, its
  // deadline, the steps of ending and the verifier. One still running then was kept from ending.
  // By the monotonic clock its timers keep, which a change of the date does not move.
  overdueAt: number;
  record: Promise<SessionRecord>;
}

// The checks before a session that did not end in time, by rule: the filesystem still holds their
// reads, each one a thread of the few the runtime reads files with. A rule with one starts no other
// check until it ends, so that a mount that stopped answering does not take them all, one session
// after another, from every rule.
export class StalledChecks {
  private readonly byRule = new Map<string, number>();

  holds(rule: string): boolean {
    return this.byRule.has(rule);
  }

  // `check` never rejects.
  add(rule: string, check: Promise<unknown>): void {
    this.byRule.set(rule, (this.byRule.get(rule) ?? 0) + 1);
    void check.then(() => {
      const left = (this.byRule.get(rule) ?? 1) - 1;
      if (left === 0) this.byRule.delete(rule);
      else this.byRule.set(rule, left);
    });
  }

  // The rules that have one.
  rules(): number {
    return this.byRule.size;
  }
}

export interface SessionDeps {
  command: (args: readonly string[]) => string[];
  env: Readonly<Record<string, string | undefined>>;
  // Why the rule's sandbox may not run now, checked before the task starts; see exposureProblem.
  check?: (rule: DaemonRule) => Promise<string | null>;
  // The checks that did not end in time, shared by the daemon's sessions.
  stalled?: StalledChecks;
  // Runs the evidence verifier on a log, against the hash the task gave; null when it cannot.
  verify?: (
    path: string,
    hash: string | undefined,
    signal: AbortSignal,
  ) => Promise<VerdictStatus | null>;
  timing?: SessionTiming;
  now?: () => number;
  // The monotonic clock of overdueAt.
  monotonic?: () => number;
  // Takes a proposal the task recorded, once the session checked it against the rule: the
  // response stage, for a rule with responses.
  respond?: (proposal: Proposal, context: ProposalContext) => void;
}

export const startSession = (batch: Batch, deps: SessionDeps): RunningSession => {
  const timing = deps.timing ?? DEFAULT_TIMING;
  const now = deps.now ?? Date.now;
  const id = randomBytes(6).toString('hex');
  const { rule } = batch;
  const startedAt = new Date(now()).toISOString();
  const record: SessionRecord = {
    v: 1,
    type: 'session',
    id,
    rule: rule.id,
    preset: rule.preset,
    startedAt,
    endedAt: startedAt,
    events: batch.events.length,
    ...(batch.floor === undefined ? {} : { sourceSeverity: batch.floor }),
    reduced: false,
    exit: null,
    codes: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, estimated: 0 },
    accounting: 'complete',
    findings: [],
    ...(rule.mcp === undefined
      ? {}
      : { mcp: { calls: 0, charged: 0, failed: 0, limited: 0, servers: [] } }),
    report: '',
    evidence: null,
  };

  let child: ChildProcess | null = null;
  let exited = false;
  let cancelling = false;
  let cancelledBeforeStart = false;
  // Ends the wait for the checks once the session is cancelled before its task started.
  let stopChecking: () => void = () => {};
  // Ends the verification of the evidence log, the last part of a session.
  const verifying = new AbortController();
  // Ends it once a cancelled session has had its time to end.
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const signal = (name: NodeJS.Signals): void => {
    if (exited || child === null) return;
    try {
      child.kill(name);
    } catch {
      // Gone already.
    }
  };
  const cancel = (failure: NonNullable<SessionRecord['failure']>): void => {
    if (child === null) {
      cancelledBeforeStart = true;
      stopChecking();
      return;
    }
    if (cancelling || exited) return;
    cancelling = true;
    record.failure ??= failure;
    signal('SIGINT');
    timers.push(setTimeout(() => signal('SIGTERM'), timing.interruptMs));
    timers.push(setTimeout(() => signal('SIGKILL'), timing.interruptMs + timing.terminateMs));
  };

  // The attestations of the events the task was given whole, which its proposals may rest on.
  let attested: readonly Attestation[] = [];
  let proposals = 0;
  // A proposal, checked as the task's tool checks it, against what the session saw of the task: a
  // proposal of a rule without responses, past the tool's limit or for a finding the task did not
  // record was not made by the tool.
  const takeProposal = (meta: Record<string, unknown> | undefined): void => {
    const actions = rule.response?.actions ?? violated('a proposal of a rule without responses');
    const given = meta?.proposal;
    if (typeof given !== 'object' || given === null) violated('a proposal that is not one');
    let proposal: Proposal | null = null;
    try {
      proposal = parseProposal(given as Record<string, unknown>, actions);
    } catch {
      violated('a proposal the tool would refuse');
    }
    const checked = proposal as Proposal;
    if (proposals >= MAX_PROPOSALS) violated('more proposals than a task records');
    if (checked.finding > record.findings.length) {
      violated('a proposal for a finding the task did not record');
    }
    proposals += 1;
    const respond = deps.respond;
    if (respond === undefined) return;
    const context = { session: id, rule, attested };
    // Apart from the reading of the task's output, which takes what throws as a broken protocol:
    // a fault of the stage is the daemon's, not the task's.
    queueMicrotask(() => respond(checked, context));
  };

  // The task's NDJSON, of which only what the record needs is kept, and checked as the record
  // takes it: tool arguments and results and reasoning, which may hold sensitive data, are
  // dropped as they are read.
  let reportBytes = 0;
  // Set by a tool's result: the next text is of a new response, which starts the report again.
  let afterTools = false;
  // From the marks the runtime put on the result, never from its text, which the server wrote.
  const countMcpCall = (meta: Record<string, unknown>, isError: unknown): void => {
    const calls = record.mcp ?? violated('an MCP call of a rule without an MCP file');
    const mcp = meta.mcp as { server?: unknown; charged?: unknown } | null;
    const server = mcp?.server;
    if (typeof server !== 'string' || !SERVER_NAME.test(server)) {
      violated('an MCP call without its server');
    }
    if (typeof mcp?.charged !== 'boolean') violated('an MCP call without its charge');
    calls.calls += 1;
    if (mcp?.charged === true) calls.charged += 1;
    if (isError === true) {
      if (meta.errorCode === 'mcp.limit') calls.limited += 1;
      else calls.failed += 1;
    }
    if (!calls.servers.includes(server as string)) {
      if (calls.servers.length >= MAX_SERVERS)
        violated('calls to more MCP servers than a file has');
      calls.servers.push(server as string);
    }
  };

  const take = (event: Record<string, unknown>): void => {
    if (event.v !== 1) violated('a line of another schema');
    switch (event.type) {
      case 'usage': {
        const { input, output, cacheRead, cacheWrite } = event;
        if (![input, output, cacheRead, cacheWrite].every(isCount))
          violated('usage that is not counts');
        const counted =
          (input as number) + (output as number) + (cacheRead as number) + (cacheWrite as number);
        record.tokens.input += input as number;
        record.tokens.output += output as number;
        record.tokens.cacheRead += cacheRead as number;
        record.tokens.cacheWrite += cacheWrite as number;
        if (event.estimated === true) record.tokens.estimated += counted;
        return;
      }
      case 'text:delta': {
        if (typeof event.text !== 'string') violated('text that is not text');
        if (afterTools) {
          afterTools = false;
          record.report = '';
          reportBytes = 0;
          delete record.reportTruncated;
        }
        if (record.reportTruncated === true) return;
        const bytes = Buffer.byteLength(event.text as string);
        if (reportBytes + bytes > MAX_REPORT_BYTES) {
          record.reportTruncated = true;
          return;
        }
        record.report += event.text as string;
        reportBytes += bytes;
        return;
      }
      case 'tool:end': {
        afterTools = true;
        const meta = event.meta as Record<string, unknown> | undefined;
        if (meta?.mcp !== undefined) countMcpCall(meta, event.isError);
        if (event.isError !== false) return;
        if (event.name === 'propose_response') {
          takeProposal(meta);
          return;
        }
        if (event.name !== 'report_finding') return;
        const finding = (event.meta as Record<string, unknown> | undefined)?.finding;
        if (typeof finding !== 'object' || finding === null) violated('a finding that is not one');
        let checked: Finding | null = null;
        try {
          checked = parseFinding(finding as Record<string, unknown>);
        } catch {
          violated('a finding the tool would refuse');
        }
        if (record.findings.length >= MAX_FINDINGS) violated('more findings than a task records');
        record.findings.push(recorded(checked as Finding, batch.floor));
        return;
      }
      case 'agent:end': {
        if (!REASONS.includes(event.reason as AgentEndReason))
          violated('an end of an unknown reason');
        record.reason = event.reason as AgentEndReason;
        if (event.limit !== undefined) {
          if (!LIMITS.includes(event.limit as TurnLimit)) violated('an end at an unknown limit');
          record.limit = event.limit as TurnLimit;
        }
        if (typeof event.message === 'string')
          record.message = event.message.slice(0, MAX_MESSAGE_CHARS);
        return;
      }
      case 'error':
      case 'warning':
      case 'info':
        if (event.code === undefined) return;
        if (typeof event.code !== 'string' || !CODE.test(event.code))
          violated('a code that is not one');
        if (record.codes.length < MAX_CODES) record.codes.push(event.code as string);
        return;
      case 'evidence': {
        const { path } = event;
        if (
          typeof path !== 'string' ||
          !path.startsWith('/') ||
          path.length > MAX_PATH_CHARS ||
          path.includes('\0')
        ) {
          violated('an evidence log that is not an absolute path');
        }
        if (record.evidence !== null && record.evidence.path !== path)
          violated('a second evidence log');
        record.evidence = record.evidence ?? {
          path: path as string,
          declared: null,
          verified: null,
        };
        if (event.state === 'closed') {
          if (typeof event.hash !== 'string' || !HASH.test(event.hash) || !isCount(event.entries)) {
            violated('an evidence log closed without its hash');
          }
          record.evidence.declared = {
            hash: event.hash as string,
            entries: event.entries as number,
            ...(typeof event.failure === 'string'
              ? { failure: event.failure.slice(0, MAX_MESSAGE_CHARS) }
              : {}),
          };
        } else if (event.state !== 'opened') {
          violated('an evidence log in an unknown state');
        }
        return;
      }
      default:
        if (typeof event.type !== 'string') violated('a line without a type');
    }
  };
  const onLine = (line: string): void => {
    if (line.trim() === '' || record.failure === 'protocol') return;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        violated('a line that is not an event');
      }
      take(parsed as Record<string, unknown>);
    } catch {
      // Not JSON, or JSON the protocol does not allow: the task is not followed further.
      cancel('protocol');
    }
  };

  const finish = (): SessionRecord => {
    clearTimeout(cancelTimer);
    record.endedAt = new Date(now()).toISOString();
    return record;
  };

  // Why the task may not start, or null. The directory the rule's sandbox would expose is checked
  // again: it may have changed since the configuration was read. A check that fails, or that does
  // not end in time, keeps the task from starting: the daemon cannot interrupt a read the
  // filesystem holds, but the session does not wait for it. A cancel ends the wait too.
  const checked = async (): Promise<string | null> => {
    if (deps.check === undefined) return null;
    if (deps.stalled?.holds(rule.id) === true) {
      return 'the checks before an earlier task of the rule did not end in time and still run';
    }
    const check = deps
      .check(rule)
      .catch(
        (error: unknown) => `the checks before the task starts failed: ${errorMessage(error)}`,
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        check,
        new Promise<string>((resolveLate) => {
          timer = setTimeout(() => {
            deps.stalled?.add(rule.id, check);
            resolveLate(
              `the checks before the task starts did not end within ${timing.checkMs / 1000} seconds`,
            );
          }, timing.checkMs);
        }),
        new Promise<null>((resolveCancelled) => {
          stopChecking = () => resolveCancelled(null);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const run = async (): Promise<SessionRecord> => {
    const problem = await checked();
    if (problem !== null) {
      record.failure = 'unsafe';
      record.problem = problem;
      return finish();
    }
    if (cancelledBeforeStart) {
      record.failure = 'cancelled';
      return finish();
    }
    const input = batchInput(batch);
    record.reduced = input.reduced;
    attested = input.attested;
    try {
      const [file, ...args] = deps.command(sessionArgs(rule));
      // A process group of its own: an interrupt typed at the daemon's terminal reaches the
      // daemon, which ends each task by its own steps, not the tasks at once.
      child = spawn(file as string, args, {
        env: sessionEnv(rule, deps.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
    } catch {
      record.failure = 'spawn';
      return finish();
    }
    const started = child;
    timers.push(setTimeout(() => cancel('deadline'), rule.timeoutMs + timing.marginMs));
    const splitter = new LineSplitter(MAX_LINE_BYTES, onLine, () => cancel('protocol'));
    started.stdout?.on('data', (chunk: Buffer) => splitter.push(chunk));
    let stderr = Buffer.alloc(0);
    started.stderr?.on('data', (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk]).subarray(-MAX_STDERR_BYTES);
    });
    // A task that ends before it read its input closes the pipe: the write fails, and its exit
    // says why.
    started.stdin?.on('error', () => {});
    started.stdin?.end(input.text);
    const closed = await new Promise<{ code: number | null; killedBy: NodeJS.Signals | null }>(
      (resolveClose) => {
        // Every error is handled: one after the process started, as a signal it could not be
        // sent, changes nothing of its record.
        started.on('error', () => {
          if (started.pid === undefined) record.failure ??= 'spawn';
        });
        started.once('close', (code, killedBy) => resolveClose({ code, killedBy }));
      },
    );
    exited = true;
    for (const timer of timers) clearTimeout(timer);
    record.exit = closed.code;
    if (closed.killedBy !== null) record.signal = closed.killedBy;
    if (cancelledBeforeStart) record.failure ??= 'cancelled';
    if (record.reason === undefined) record.failure ??= 'no end';
    else if (record.exit !== EXIT_CODES[record.reason]) record.failure ??= 'inconsistent';
    // A clean end, with an exit code that agrees, is the only one whose usage events are known to
    // count every request.
    const clean =
      record.reason !== undefined &&
      record.exit === EXIT_CODES[record.reason] &&
      record.failure !== 'protocol';
    record.accounting = clean ? 'complete' : 'incomplete';
    const tail = stderr.toString('utf8').trim();
    if (tail !== '') record.stderr = tail;
    if (record.evidence !== null && deps.verify !== undefined) {
      record.evidence.verified = await deps.verify(
        record.evidence.path,
        record.evidence.declared?.hash,
        AbortSignal.any([verifying.signal, AbortSignal.timeout(timing.verifyMs)]),
      );
    }
    return finish();
  };

  return {
    id,
    batch,
    overdueAt:
      (deps.monotonic ?? (() => performance.now()))() +
      timing.checkMs +
      rule.timeoutMs +
      timing.marginMs +
      timing.interruptMs +
      timing.terminateMs +
      timing.verifyMs +
      OVERDUE_GRACE_MS,
    cancel: () => {
      cancel('cancelled');
      cancelTimer ??= setTimeout(() => verifying.abort(), timing.cancelMs);
    },
    kill: () => {
      signal('SIGKILL');
      verifying.abort();
    },
    record: run(),
  };
};
