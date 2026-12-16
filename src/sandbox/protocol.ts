import { constants } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { JobEvent } from '../tools/jobs.ts';
import { MAX_OUTPUT_PARTS, type SavedOutput } from '../tools/output-files.ts';
import type { CapturedOutput, ReplacedFile, ToolResult } from '../tools/types.ts';
import { MAX_REPLACED_BYTES } from '../tools/write-file.ts';

// The entry point runs the sandbox worker instead of the CLI when its first argument is this. It
// is not an option of the CLI, so no prompt or flag can collide with it.
export const WORKER_ARGUMENT = '--nullrivet-sandbox-worker';
// Likewise for the proxy of the security profile.
export const PROXY_ARGUMENT = '--nullrivet-network-proxy';
// Likewise for the helper that makes the proxy's listening socket in the sandbox's network.
export const ENDPOINT_ARGUMENT = '--nullrivet-proxy-endpoint';

export const PROTOCOL_VERSION = 5;

// One JSON object per line in each direction. A longer line is a protocol violation.
export const MAX_LINE_BYTES = 8 * 1024 * 1024;

// The protocol runs on these descriptors of the worker, not on its standard streams: bubblewrap's
// init process keeps the sandbox's standard streams open, and a command could write to them
// through /proc/1/fd.
export const HOST_TO_WORKER_FD = 3;
export const WORKER_TO_HOST_FD = 4;

// Bounds on what a worker result may carry. The host passes meta to the interface and the
// touched paths to the AGENTS.md discovery, so neither may be larger than the tools produce. The
// worker holds its results to them before sending, since a tool can exceed them, as git does with
// a long list of paths.
export const MAX_META_BYTES = 64 * 1024;
export const MAX_TOUCHED_PATHS = 64;
const MAX_PATH_CHARS = 4096;
const MAX_ERROR_CHARS = 4096;
// Marks that only tools running on the host put in a result's meta, and that later layers count
// and show as the runtime's: the server and charge of an MCP call, a finding report_finding
// recorded, the evidence id an investigation gave a result. No tool of the sandbox sets them.
const HOST_MARKS = ['mcp', 'finding', 'investigation'];

export type HostToWorker =
  | {
      type: 'tool.execute';
      id: string;
      name: string;
      input: Record<string, unknown>;
      cwd: string;
    }
  | { type: 'tool.cancel'; id: string }
  // Reads the file a call would replace, for the operator's review in ask mode; nothing runs.
  | {
      type: 'tool.preview';
      id: string;
      name: string;
      input: Record<string, unknown>;
      cwd: string;
    }
  // Ends every background job; the worker answers jobs.stopped once they have ended, or could not.
  | { type: 'jobs.stop' }
  | { type: 'worker.shutdown' }
  // Variables the worker's commands inherit, sent before any call. They reach the worker this way,
  // not by the launcher's arguments, where every user of the host can read them.
  | { type: 'worker.environment'; variables: Record<string, string> };

// The variables a host may set in the worker this way: those of the proxy of the security
// profile, whose credential must not appear in a command line.
export const WORKER_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
]);
const MAX_VARIABLE_CHARS = 64 * 1024;

// Why the worker would refuse these variables, or null: the host checks before it starts one.
export const environmentProblem = (variables: Record<string, unknown>): string | null => {
  for (const [name, text] of Object.entries(variables)) {
    if (!WORKER_ENVIRONMENT_NAMES.has(name)) return `${name} is not a variable the worker takes`;
    if (typeof text !== 'string' || text.includes('\0')) return `${name} is not a text`;
    if (text.length > MAX_VARIABLE_CHARS) {
      return `${name} is longer than ${MAX_VARIABLE_CHARS} characters`;
    }
  }
  return null;
};

// Background jobs run in the worker, which sends each fact as it happens: a job started, with the
// id of the call that started it, became ready or ended (with a sequence number), or was shown to
// the model by a tool.
export type WorkerToHost =
  | { type: 'worker.ready'; protocol: number; tools: string[] }
  // `ran` is false when the result is not the tool's: the tool threw, the worker does not run it, or
  // its result was too large to send.
  | { type: 'tool.result'; id: string; result: ToolResult; ran?: false }
  // The file a tool.preview reads; null when the tool reads none, or reading it failed.
  | { type: 'tool.previewed'; id: string; replaced: ReplacedFile | null }
  | { type: 'worker.error'; message: string }
  | { type: 'job.started'; jobId: string; callId: string }
  | { type: 'job.event'; seq: number; event: JobEvent }
  | { type: 'job.shown'; jobId: string }
  // How many jobs still run after a jobs.stop: none, unless one did not end in the time allowed.
  | { type: 'jobs.stopped'; running: number };

export type JobMessage = Extract<WorkerToHost, { type: 'job.started' | 'job.event' | 'job.shown' }>;

type Parsed<T> = { ok: true; message: T } | { ok: false; reason: string };

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

// Every field must be known and every required one present: a message from the sandbox with
// anything else is not one this host sent the worker to produce.
const hasExactKeys = (
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean => {
  const keys = Object.keys(value);
  return (
    required.every((key) => keys.includes(key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
};

const parseObject = (line: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(line);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
};

export const isTouchedPath = (path: unknown): path is string =>
  typeof path === 'string' &&
  path.length > 0 &&
  path.length <= MAX_PATH_CHARS &&
  !path.includes('\0') &&
  isAbsolute(path) &&
  resolve(path) === path;

// The deepest a result's meta may nest, the meta itself being the first level; the tools' own go
// four deep. A line can nest a value millions of levels deep, which exhausts the stack of whatever
// walks it by recursion, JSON.stringify first.
export const MAX_META_DEPTH = 32;

// Why `value` cannot be a result's meta by its shape, or null: nested deeper than MAX_META_DEPTH,
// or holding a number JSON cannot write back. JSON reads a number too large, such as 1e309, as
// Infinity, which it writes back as null: the worker's own JSON never holds one, and what the host
// took would not be what it records. Walked without recursion, before anything walks it by
// recursion.
const shapeProblem = (value: unknown): string | null => {
  const pending: [unknown, number][] = [[value, 1]];
  while (pending.length > 0) {
    const [item, depth] = pending.pop() as [unknown, number];
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) return 'the result meta holds a number too large for JSON';
    } else if (typeof item === 'object' && item !== null) {
      if (depth > MAX_META_DEPTH) {
        return `the result meta nests deeper than ${MAX_META_DEPTH} levels`;
      }
      for (const inner of Array.isArray(item) ? item : Object.values(item)) {
        pending.push([inner, depth + 1]);
      }
    }
  }
  return null;
};

// Why `meta` cannot be a result's meta, or null. The worker holds the results of its tools to the
// same rule, so that a legitimate result never stops the sandbox.
export const metaProblem = (meta: unknown): string | null => {
  if (!isPlainObject(meta)) return 'the result meta is not an object';
  const shape = shapeProblem(meta);
  if (shape !== null) return shape;
  if (Buffer.byteLength(JSON.stringify(meta), 'utf8') > MAX_META_BYTES) {
    return 'the result meta is too large';
  }
  const mark = HOST_MARKS.find((key) => Object.hasOwn(meta, key));
  return mark === undefined ? null : `the result meta holds ${mark}, which only the host sets`;
};

const readResult = (value: unknown): ToolResult | string => {
  if (!isPlainObject(value)) return 'the result is not an object';
  if (!hasExactKeys(value, ['content', 'isError'], ['meta', 'touchedPaths', 'outputs'])) {
    return 'the result has unknown or missing fields';
  }
  const { content, isError, meta, touchedPaths, outputs } = value;
  if (typeof content !== 'string') return 'the result content is not a string';
  if (typeof isError !== 'boolean') return 'the result isError is not a boolean';
  if (meta !== undefined) {
    const problem = metaProblem(meta);
    if (problem !== null) return problem;
  }
  if (touchedPaths !== undefined) {
    if (!Array.isArray(touchedPaths) || touchedPaths.length > MAX_TOUCHED_PATHS) {
      return 'the result touchedPaths is not a list of at most 64 paths';
    }
    if (!touchedPaths.every(isTouchedPath)) {
      return 'the result touchedPaths holds a path that is not absolute and normalized';
    }
  }
  let captured: CapturedOutput[] | undefined;
  if (outputs !== undefined) {
    if (!Array.isArray(outputs) || outputs.length > MAX_OUTPUTS) {
      return `the result outputs is not a list of at most ${MAX_OUTPUTS}`;
    }
    captured = [];
    for (const output of outputs) {
      const read = readCapturedOutput(output);
      if (typeof read === 'string') return read;
      captured.push(read);
    }
  }
  return {
    content,
    isError,
    ...(meta === undefined ? {} : { meta: meta as Record<string, unknown> }),
    ...(touchedPaths === undefined ? {} : { touchedPaths: touchedPaths as string[] }),
    ...(captured === undefined ? {} : { outputs: captured }),
  };
};

const MAX_OUTPUTS = 4;
const SHA256 = /^[0-9a-f]{64}$/;

// The directory of the worker's outputs in the sandbox's /tmp, as the output code names it: by
// the worker's process id and start time, and six random characters.
const OUTPUT_DIRECTORY = String.raw`\/tmp\/nullrivet-[0-9]{1,10}-[0-9]{1,20}-[A-Za-z0-9]{6}`;

// The parts of a call's output, in the sandbox's /tmp, as the output code names them.
export const OUTPUT_PART = new RegExp(
  String.raw`^${OUTPUT_DIRECTORY}\/[0-9]{1,15}-(?:bash-stdout|bash-stderr|git|git-stderr)\.[0-9]{3}\.txt$`,
);

const readCapturedOutput = (value: unknown): CapturedOutput | string => {
  if (!isPlainObject(value)) return 'an output that is not an object';
  if (
    !hasExactKeys(
      value,
      ['stream', 'receivedBytes', 'receivedSha256', 'savedBytes', 'savedSha256', 'parts'],
      ['stopReason', 'interrupted'],
    )
  ) {
    return 'an output with unknown or missing fields';
  }
  const { stream, receivedBytes, receivedSha256, savedBytes, savedSha256, parts } = value;
  if (stream !== 'stdout' && stream !== 'stderr') return 'an output of an unknown stream';
  if (!isCount(receivedBytes) || !isCount(savedBytes) || savedBytes > receivedBytes) {
    return 'an output with invalid sizes';
  }
  if (
    typeof receivedSha256 !== 'string' ||
    !SHA256.test(receivedSha256) ||
    typeof savedSha256 !== 'string' ||
    !SHA256.test(savedSha256)
  ) {
    return 'an output with invalid hashes';
  }
  if (
    !Array.isArray(parts) ||
    parts.length > MAX_OUTPUT_PARTS ||
    !parts.every((part) => typeof part === 'string' && OUTPUT_PART.test(part))
  ) {
    return 'an output whose parts are not output files of the sandbox';
  }
  const { stopReason, interrupted } = value;
  if (
    stopReason !== undefined &&
    (typeof stopReason !== 'string' || stopReason.length > MAX_ERROR_CHARS)
  ) {
    return 'an output with an invalid stop reason';
  }
  if (
    interrupted !== undefined &&
    (typeof interrupted !== 'string' || interrupted.length > MAX_ERROR_CHARS)
  ) {
    return 'an output with an invalid interruption';
  }
  return {
    stream,
    receivedBytes,
    receivedSha256,
    savedBytes,
    savedSha256,
    parts: parts as string[],
    ...(stopReason === undefined ? {} : { stopReason: reduceStopReason(stopReason) }),
    ...(interrupted === undefined ? {} : { interrupted: interrupted as string }),
  };
};

// A job id: the registry's random prefix and a positive sequence number a JavaScript number holds
// exactly.
export const JOB_ID_PATTERN = /^([0-9a-f]{16})-([1-9][0-9]{0,14})$/;
// The id of a call, as the host gives it: a number of its own, or the evidence log's call id.
const CALL_ID_PATTERN = /^c?[0-9]{1,15}$/;

// The parts of a job log, in the sandbox's /tmp. The directory can change during a job, when
// something removed it and the output code made a new one, so each part is checked on its own.
export const JOB_LOG_PART = new RegExp(
  String.raw`^${OUTPUT_DIRECTORY}\/[0-9]{1,15}-job\.[0-9]{3}\.txt$`,
);
// The most parts the output code makes within its limit per output; a line that does not fit at
// the end of a part starts the next, so parts can hold less than their size.
const MAX_JOB_LOG_PARTS = MAX_OUTPUT_PARTS;

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// The reasons the output code writes end with an error message from the system; the note gets
// only the kind of failure. Any other text is replaced, since the note is trusted by the model.
const STOP_CATEGORIES = [
  'saving failed',
  'write failed',
  'could not create an output file',
  'closing an output file failed',
];
const LIMIT_REASON =
  /^the [0-9]+(\.[0-9])?(B|KB|MB) limit (per output|for the output files of this process) was reached$/;
const JOB_INTERRUPTIONS = [
  'the job reached its max_runtime_ms',
  'the job was stopped with bash_kill',
  'the processes the job left running were killed',
];

const reduceStopReason = (text: string): string => {
  if (LIMIT_REASON.test(text)) return text;
  const category = STOP_CATEGORIES.find(
    (prefix) => text === prefix || text.startsWith(`${prefix}:`),
  );
  return category ?? 'saving failed';
};

const reduceInterruption = (text: string): string =>
  JOB_INTERRUPTIONS.includes(text) ? text : 'following the process failed';

const readSavedOutput = (value: unknown): SavedOutput | string => {
  if (!isPlainObject(value)) return 'a job log that is not an object';
  if (
    !hasExactKeys(
      value,
      ['parts', 'savedBytes', 'receivedBytes'],
      ['stopReason', 'interrupted', 'binary', 'receivedSha256', 'savedSha256'],
    )
  ) {
    return 'a job log with unknown or missing fields';
  }
  const { parts, savedBytes, receivedBytes, stopReason, interrupted, binary } = value;
  if (
    !Array.isArray(parts) ||
    parts.length > MAX_JOB_LOG_PARTS ||
    !parts.every((part) => typeof part === 'string' && JOB_LOG_PART.test(part))
  ) {
    return 'a job log whose parts are not log files of the sandbox';
  }
  if (!isCount(savedBytes) || !isCount(receivedBytes) || savedBytes > receivedBytes) {
    return 'a job log with invalid sizes';
  }
  if (
    stopReason !== undefined &&
    (typeof stopReason !== 'string' || stopReason.length > MAX_ERROR_CHARS)
  ) {
    return 'a job log with an invalid stop reason';
  }
  if (
    interrupted !== undefined &&
    (typeof interrupted !== 'string' || interrupted.length > MAX_ERROR_CHARS)
  ) {
    return 'a job log with an invalid interruption';
  }
  if (binary !== undefined && typeof binary !== 'boolean') return 'a job log with an invalid flag';
  const { receivedSha256, savedSha256 } = value;
  for (const hash of [receivedSha256, savedSha256]) {
    if (hash !== undefined && (typeof hash !== 'string' || !SHA256.test(hash))) {
      return 'a job log with an invalid hash';
    }
  }
  return {
    parts: parts as string[],
    savedBytes,
    receivedBytes,
    ...(stopReason === undefined ? {} : { stopReason: reduceStopReason(stopReason) }),
    ...(interrupted === undefined ? {} : { interrupted: reduceInterruption(interrupted) }),
    ...(binary === undefined ? {} : { binary }),
    ...(receivedSha256 === undefined ? {} : { receivedSha256: receivedSha256 as string }),
    ...(savedSha256 === undefined ? {} : { savedSha256: savedSha256 as string }),
  };
};

const FINISHED_STATUSES = ['completed', 'failed', 'stopped', 'timed_out'];

const readJobEvent = (value: unknown): JobEvent | string => {
  if (!isPlainObject(value)) return 'a job event that is not an object';
  const { type, jobId, at } = value;
  if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId))
    return 'a job event with an invalid job id';
  if (!isCount(at)) return 'a job event with an invalid time';
  if (type === 'job.ready') {
    if (
      !hasExactKeys(value, ['type', 'jobId', 'at', 'afterMs', 'log']) ||
      !isCount(value.afterMs)
    ) {
      return 'a malformed job.ready event';
    }
    const log = readSavedOutput(value.log);
    if (typeof log === 'string') return log;
    return { type, jobId, at, afterMs: value.afterMs, log };
  }
  if (type === 'job.finished') {
    const { durationMs, status, exitCode, signal } = value;
    if (
      !hasExactKeys(value, [
        'type',
        'jobId',
        'at',
        'durationMs',
        'status',
        'exitCode',
        'signal',
        'log',
      ]) ||
      !isCount(durationMs) ||
      typeof status !== 'string' ||
      !FINISHED_STATUSES.includes(status) ||
      !(exitCode === null || (isCount(exitCode) && exitCode <= 255)) ||
      !(signal === null || (typeof signal === 'string' && Object.hasOwn(constants.signals, signal)))
    ) {
      return 'a malformed job.finished event';
    }
    const log = value.log === null ? null : readSavedOutput(value.log);
    if (typeof log === 'string') return log;
    return {
      type,
      jobId,
      at,
      durationMs,
      status: status as Extract<JobEvent, { type: 'job.finished' }>['status'],
      exitCode,
      signal: signal as NodeJS.Signals | null,
      log,
    };
  }
  return 'a job event of an unknown type';
};

const UNREADABLE_REASONS: ReadonlySet<string> = new Set([
  'binary',
  'not_text',
  'too_large',
  'not_a_file',
  'unreadable',
]);

// The text a worker sends is compared on the host with what the call writes: the host shows the
// lines the call adds from its own copy of the call, so a worker can misstate only the file as it
// is in the sandbox, which the sandbox's commands can change anyway.
const readReplacedFile = (value: unknown): ReplacedFile | null | string => {
  if (value === null) return null;
  if (!isPlainObject(value)) return 'a replaced file that is not an object';
  switch (value.kind) {
    case 'text':
      return hasExactKeys(value, ['kind', 'text']) &&
        typeof value.text === 'string' &&
        value.text.length <= MAX_REPLACED_BYTES
        ? { kind: 'text', text: value.text }
        : 'a malformed replaced file';
    case 'absent':
      return hasExactKeys(value, ['kind']) ? { kind: 'absent' } : 'a malformed replaced file';
    case 'unreadable':
      return hasExactKeys(value, ['kind', 'reason']) &&
        typeof value.reason === 'string' &&
        UNREADABLE_REASONS.has(value.reason)
        ? {
            kind: 'unreadable',
            reason: value.reason as Extract<ReplacedFile, { kind: 'unreadable' }>['reason'],
          }
        : 'a malformed replaced file';
    default:
      return 'a replaced file of an unknown kind';
  }
};

// Reads a line from the worker. The worker runs commands the model chose, so the line is
// untrusted: anything that is not exactly one of the messages above is refused with the reason.
export const parseWorkerMessage = (line: string): Parsed<WorkerToHost> => {
  const value = parseObject(line);
  if (value === null) return { ok: false, reason: 'a line that is not a JSON object' };
  switch (value.type) {
    case 'worker.ready': {
      const { protocol, tools } = value;
      if (
        !hasExactKeys(value, ['type', 'protocol', 'tools']) ||
        // A version is a whole number: JSON reads 1e309 as Infinity, a number of no version.
        !isCount(protocol) ||
        !Array.isArray(tools) ||
        !tools.every((name) => typeof name === 'string')
      ) {
        return { ok: false, reason: 'a malformed worker.ready message' };
      }
      return { ok: true, message: { type: 'worker.ready', protocol, tools: tools as string[] } };
    }
    case 'tool.result': {
      if (
        !hasExactKeys(value, ['type', 'id', 'result'], ['ran']) ||
        typeof value.id !== 'string' ||
        ('ran' in value && value.ran !== false)
      ) {
        return { ok: false, reason: 'a malformed tool.result message' };
      }
      const result = readResult(value.result);
      if (typeof result === 'string') return { ok: false, reason: result };
      return {
        ok: true,
        message: {
          type: 'tool.result',
          id: value.id,
          result,
          ...(value.ran === false ? { ran: false as const } : {}),
        },
      };
    }
    case 'tool.previewed': {
      if (!hasExactKeys(value, ['type', 'id', 'replaced']) || typeof value.id !== 'string') {
        return { ok: false, reason: 'a malformed tool.previewed message' };
      }
      const replaced = readReplacedFile(value.replaced);
      if (typeof replaced === 'string') return { ok: false, reason: replaced };
      return { ok: true, message: { type: 'tool.previewed', id: value.id, replaced } };
    }
    case 'worker.error': {
      const { message } = value;
      if (
        !hasExactKeys(value, ['type', 'message']) ||
        typeof message !== 'string' ||
        message.length > MAX_ERROR_CHARS
      ) {
        return { ok: false, reason: 'a malformed worker.error message' };
      }
      return { ok: true, message: { type: 'worker.error', message } };
    }
    case 'job.started':
    case 'job.shown': {
      const { jobId, callId } = value;
      const started = value.type === 'job.started';
      if (
        !hasExactKeys(value, started ? ['type', 'jobId', 'callId'] : ['type', 'jobId']) ||
        typeof jobId !== 'string' ||
        !JOB_ID_PATTERN.test(jobId) ||
        (started && (typeof callId !== 'string' || !CALL_ID_PATTERN.test(callId)))
      ) {
        return { ok: false, reason: `a malformed ${value.type} message` };
      }
      return started
        ? { ok: true, message: { type: 'job.started', jobId, callId: callId as string } }
        : { ok: true, message: { type: 'job.shown', jobId } };
    }
    case 'jobs.stopped': {
      const { running } = value;
      if (!hasExactKeys(value, ['type', 'running']) || !isCount(running)) {
        return { ok: false, reason: 'a malformed jobs.stopped message' };
      }
      return { ok: true, message: { type: 'jobs.stopped', running } };
    }
    case 'job.event': {
      const { seq } = value;
      if (!hasExactKeys(value, ['type', 'seq', 'event']) || !isCount(seq) || seq < 1) {
        return { ok: false, reason: 'a malformed job.event message' };
      }
      const event = readJobEvent(value.event);
      if (typeof event === 'string') return { ok: false, reason: event };
      return { ok: true, message: { type: 'job.event', seq, event } };
    }
    default:
      return { ok: false, reason: 'a message of an unknown type' };
  }
};

// Reads a line from the host. The host is trusted, but a line it did not mean to send, such as
// one cut short, is still refused rather than guessed at.
export const parseHostMessage = (line: string): HostToWorker | null => {
  const value = parseObject(line);
  if (value === null) return null;
  switch (value.type) {
    case 'tool.execute':
    case 'tool.preview': {
      const { id, name, input, cwd } = value;
      if (
        !hasExactKeys(value, ['type', 'id', 'name', 'input', 'cwd']) ||
        typeof id !== 'string' ||
        typeof name !== 'string' ||
        !isPlainObject(input) ||
        typeof cwd !== 'string'
      ) {
        return null;
      }
      return { type: value.type, id, name, input, cwd };
    }
    case 'tool.cancel':
      return hasExactKeys(value, ['type', 'id']) && typeof value.id === 'string'
        ? { type: 'tool.cancel', id: value.id }
        : null;
    case 'jobs.stop':
      return hasExactKeys(value, ['type']) ? { type: 'jobs.stop' } : null;
    case 'worker.shutdown':
      return hasExactKeys(value, ['type']) ? { type: 'worker.shutdown' } : null;
    case 'worker.environment': {
      const { variables } = value;
      if (
        !hasExactKeys(value, ['type', 'variables']) ||
        !isPlainObject(variables) ||
        environmentProblem(variables) !== null
      ) {
        return null;
      }
      return { type: 'worker.environment', variables: variables as Record<string, string> };
    }
    default:
      return null;
  }
};

export const encodeMessage = (message: HostToWorker | WorkerToHost): string =>
  `${JSON.stringify(message)}\n`;
