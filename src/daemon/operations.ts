import { MODEL_CALL_OUTCOMES, MODEL_ERROR_TYPES } from '../agent/events.ts';

// The tool calls, compactions and requests to the model of a session, followed from its task's
// events for the telemetry. Only what the telemetry exports is read: a tool's id, its name as a
// known one, whether it failed and the family of its error code; a compaction's reason and
// strategy; a request's id, attempt, wait, end, first token and usage. A tool's arguments and
// result are never read. These fields are checked here and not by the session: an event the
// telemetry cannot use is dropped and counted, and the session goes on as if it had none. What is
// held is bounded: the operations open, and the last request ended, whose usage follows its end;
// no record of the others ended.

// The tools of the runtime, as their events name them.
export const KNOWN_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'glob',
  'grep',
  'git',
  'edit_file',
  'write_file',
  'bash',
  'bash_background',
  'bash_jobs',
  'bash_kill',
  'report_finding',
  'delegate',
]);

// The families of the runtime's tool error codes: the part of a code before its first dot.
export const ERROR_FAMILIES: ReadonlySet<string> = new Set([
  'approval',
  'bash',
  'credentials',
  'edit',
  'engagement',
  'evidence',
  'finding',
  'fs',
  'git',
  'grep',
  'input',
  'instructions',
  'job',
  'mcp',
  'policy',
  'sandbox',
  'step',
  'subagent',
  'tool',
]);

export const COMPACT_REASONS: ReadonlySet<string> = new Set(['auto', 'manual', 'overflow']);
export const COMPACT_STRATEGIES: ReadonlySet<string> = new Set(['llm', 'fallback']);
const MODEL_OUTCOMES: ReadonlySet<string> = new Set(MODEL_CALL_OUTCOMES);
export const MODEL_ERRORS: ReadonlySet<string> = new Set(MODEL_ERROR_TYPES);
// Past this an attempt's number is no retry layer's.
const MAX_ATTEMPT = 1_000;

// An id or a name longer than this is no runtime's: the event is dropped.
export const MAX_FIELD_BYTES = 256;
// Operations open at once; past this a start is dropped.
export const MAX_OPEN = 64;

// `field`: a field of a request's events the telemetry cannot read. An optional one is ignored and
// the event used; an end whose outcome is not one is dropped.
export type DropReason = 'id' | 'name' | 'field' | 'unmatched' | 'duplicate' | 'open_limit';

export const DROP_REASONS: readonly DropReason[] = [
  'id',
  'name',
  'field',
  'unmatched',
  'duplicate',
  'open_limit',
];

export type OperationOutcome = 'ok' | 'error' | 'cancelled';

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// A request's tokens, those the provider reported apart from those the agent estimated.
export interface RequestUsage {
  reported?: Tokens;
  estimated?: Tokens;
}

export type Operation =
  | {
      kind: 'tool';
      // A known tool's name, `mcp` for an MCP server's, or `unknown`.
      tool: string;
      outcome: OperationOutcome;
      // The family of the error's code, or `other`; set for an error.
      errorType?: string;
      startedAt: number;
      endedAt: number;
    }
  | {
      kind: 'compaction';
      reason: string;
      strategy?: string;
      outcome: Exclude<OperationOutcome, 'error'>;
      startedAt: number;
      endedAt: number;
    }
  | ({ kind: 'model' } & ModelRequest & { outcome: OperationOutcome; endedAt: number });

// An attempt of a request to the model, as its events tell it.
interface ModelRequest {
  // Its number among the attempts of one request; a retry's is above 1.
  attempt?: number;
  // The wait after the attempt it repeats, by the agent's clock.
  backoffMs?: number;
  // From its start to its end, by the agent's clock.
  durationMs?: number;
  // From its start to the first text, reasoning or tool call of its response, by the agent's clock.
  firstTokenMs?: number;
  // A class of MODEL_ERRORS; set for an error.
  errorType?: string;
  usage: RequestUsage;
  startedAt: number;
}

export interface OperationSink {
  ended(operation: Operation): void;
  dropped(reason: DropReason): void;
}

type Open =
  | { kind: 'tool' | 'compaction'; name: string; startedAt: number }
  | { kind: 'model'; request: ModelRequest };

// The keys of the operations open: a tool's id and a request's are the task's, and each is kept
// apart from the other's and from the compaction under way.
const COMPACTION = Symbol('compaction');
const toolKey = (id: string): string => `tool ${id}`;
const modelKey = (id: string): string => `model ${id}`;

const fits = (value: unknown): value is string =>
  typeof value === 'string' &&
  value !== '' &&
  value.length <= MAX_FIELD_BYTES &&
  Buffer.byteLength(value) <= MAX_FIELD_BYTES;

export const toolKind = (name: string): string =>
  KNOWN_TOOLS.has(name) ? name : name.startsWith('mcp__') ? 'mcp' : 'unknown';

export const errorFamily = (meta: unknown): string => {
  const code =
    typeof meta === 'object' && meta !== null
      ? (meta as Record<string, unknown>).errorCode
      : undefined;
  if (typeof code !== 'string') return 'other';
  const family = code.slice(0, code.indexOf('.'));
  return ERROR_FAMILIES.has(family) ? family : 'other';
};

const known = (value: unknown, vocabulary: ReadonlySet<string>, other = 'unknown'): string =>
  typeof value === 'string' && vocabulary.has(value) ? value : other;

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isDuration = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const added = (to: Tokens | undefined, event: Record<string, unknown>): Tokens => {
  const count = (value: unknown): number => (isCount(value) ? value : 0);
  return {
    input: (to?.input ?? 0) + count(event.input),
    output: (to?.output ?? 0) + count(event.output),
    cacheRead: (to?.cacheRead ?? 0) + count(event.cacheRead),
    cacheWrite: (to?.cacheWrite ?? 0) + count(event.cacheWrite),
  };
};

export class SessionOperations {
  private readonly open = new Map<string | typeof COMPACTION, Open>();
  // The request ended last, until its usage has come: the next request's start, or the task's end.
  private lastEnded: { id: string; request: Operation & { kind: 'model' } } | undefined;

  constructor(private readonly sink: OperationSink) {}

  // An event of the task's, at the monotonic time the daemon read it.
  take(event: Record<string, unknown>, at: number): void {
    const dropped = this.follow(event, at);
    if (dropped !== undefined) this.sink.dropped(dropped);
  }

  // The task ended: what is still open ended with it, unfinished.
  close(at: number): void {
    this.flush();
    for (const open of this.open.values()) {
      if (open.kind === 'model') {
        this.sink.ended({ kind: 'model', ...open.request, outcome: 'cancelled', endedAt: at });
      } else if (open.kind === 'tool') {
        this.sink.ended({
          kind: 'tool',
          tool: open.name,
          outcome: 'cancelled',
          startedAt: open.startedAt,
          endedAt: at,
        });
      } else {
        this.sink.ended({
          kind: 'compaction',
          reason: open.name,
          outcome: 'cancelled',
          startedAt: open.startedAt,
          endedAt: at,
        });
      }
    }
    this.open.clear();
  }

  get size(): number {
    return this.open.size;
  }

  // Opens or ends an operation of the event; the reason the event was dropped, if it was.
  private follow(event: Record<string, unknown>, at: number): DropReason | undefined {
    switch (event.type) {
      case 'tool:start':
        if (!fits(event.id)) return 'id';
        if (!fits(event.name)) return 'name';
        return this.start(toolKey(event.id), {
          kind: 'tool',
          name: toolKind(event.name),
          startedAt: at,
        });
      case 'tool:end': {
        if (!fits(event.id)) return 'id';
        const open = this.open.get(toolKey(event.id));
        if (open?.kind !== 'tool') return 'unmatched';
        this.open.delete(toolKey(event.id));
        const failed = event.isError === true;
        this.sink.ended({
          kind: 'tool',
          tool: open.name,
          outcome: failed ? 'error' : 'ok',
          ...(failed ? { errorType: errorFamily(event.meta) } : {}),
          startedAt: open.startedAt,
          endedAt: at,
        });
        return undefined;
      }
      case 'context:compact:start':
        return this.start(COMPACTION, {
          kind: 'compaction',
          name: known(event.reason, COMPACT_REASONS),
          startedAt: at,
        });
      case 'context:compact': {
        const open = this.open.get(COMPACTION);
        if (open?.kind !== 'compaction') return 'unmatched';
        this.open.delete(COMPACTION);
        this.sink.ended({
          kind: 'compaction',
          reason: open.name,
          strategy: known(event.strategy, COMPACT_STRATEGIES),
          outcome: 'ok',
          startedAt: open.startedAt,
          endedAt: at,
        });
        return undefined;
      }
      case 'model:start':
        return this.modelStarted(event, at);
      case 'model:end':
        return this.modelEnded(event, at);
      case 'usage':
        return this.usage(event);
      default:
        return undefined;
    }
  }

  private modelStarted(event: Record<string, unknown>, at: number): DropReason | undefined {
    // A request starts once the one before it has had its usage: that one is complete.
    this.flush();
    if (!fits(event.id)) return 'id';
    const request: ModelRequest = { usage: {}, startedAt: at };
    const { attempt, backoffMs } = event;
    if (isCount(attempt) && attempt >= 1 && attempt <= MAX_ATTEMPT) request.attempt = attempt;
    else this.sink.dropped('field');
    if (backoffMs !== undefined) {
      if (isDuration(backoffMs)) request.backoffMs = backoffMs;
      else this.sink.dropped('field');
    }
    return this.start(modelKey(event.id), { kind: 'model', request });
  }

  private modelEnded(event: Record<string, unknown>, at: number): DropReason | undefined {
    if (!fits(event.id)) return 'id';
    if (typeof event.outcome !== 'string' || !MODEL_OUTCOMES.has(event.outcome)) return 'field';
    const open = this.open.get(modelKey(event.id));
    if (open?.kind !== 'model') return 'unmatched';
    this.open.delete(modelKey(event.id));
    const { request } = open;
    const { durationMs, firstTokenMs } = event;
    if (durationMs !== undefined) {
      if (isDuration(durationMs)) request.durationMs = durationMs;
      else this.sink.dropped('field');
    }
    if (firstTokenMs !== undefined) {
      if (isDuration(firstTokenMs)) request.firstTokenMs = firstTokenMs;
      else this.sink.dropped('field');
    }
    const outcome =
      event.outcome === 'success' ? 'ok' : event.outcome === 'error' ? 'error' : 'cancelled';
    if (outcome === 'error') request.errorType = known(event.error, MODEL_ERRORS, 'other');
    this.flush();
    this.lastEnded = { id: event.id, request: { kind: 'model', ...request, outcome, endedAt: at } };
    return undefined;
  }

  // A usage event counts toward the request it names, open or ended last. One without an id is of
  // a request the events did not announce.
  private usage(event: Record<string, unknown>): DropReason | undefined {
    if (event.id === undefined) return undefined;
    if (!fits(event.id)) return 'id';
    const open = this.open.get(modelKey(event.id));
    const request =
      open?.kind === 'model'
        ? open.request
        : this.lastEnded?.id === event.id
          ? this.lastEnded.request
          : undefined;
    if (request === undefined) return 'unmatched';
    if (event.estimated === true) request.usage.estimated = added(request.usage.estimated, event);
    else request.usage.reported = added(request.usage.reported, event);
    return undefined;
  }

  private flush(): void {
    if (this.lastEnded === undefined) return;
    const { request } = this.lastEnded;
    this.lastEnded = undefined;
    this.sink.ended(request);
  }

  private start(key: string | typeof COMPACTION, open: Open): DropReason | undefined {
    if (this.open.has(key)) return 'duplicate';
    if (this.open.size >= MAX_OPEN) return 'open_limit';
    this.open.set(key, open);
    return undefined;
  }
}
