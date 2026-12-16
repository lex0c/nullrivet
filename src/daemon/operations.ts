// The tool calls and the compactions of a session, followed from its task's events for the
// telemetry. Only what the telemetry exports is read: a tool's id, its name as a known one, whether
// it failed and the family of its error code, and a compaction's reason and strategy. A tool's
// arguments and result are never read. These fields are checked here and not by the session: an
// event the telemetry cannot use is dropped and counted, and the session goes on as if it had
// none. What is held is bounded: the operations open, without a record of those ended.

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

// An id or a name longer than this is no runtime's: the event is dropped.
export const MAX_FIELD_BYTES = 256;
// Operations open at once; past this a start is dropped.
export const MAX_OPEN = 64;

export type DropReason = 'id' | 'name' | 'unmatched' | 'duplicate' | 'open_limit';

export const DROP_REASONS: readonly DropReason[] = [
  'id',
  'name',
  'unmatched',
  'duplicate',
  'open_limit',
];

export type OperationOutcome = 'ok' | 'error' | 'cancelled';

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
    };

export interface OperationSink {
  ended(operation: Operation): void;
  dropped(reason: DropReason): void;
}

interface Open {
  kind: 'tool' | 'compaction';
  // The tool, or the compaction's reason.
  name: string;
  startedAt: number;
}

// The key of the compaction under way: a tool's id is the runtime's, never this.
const COMPACTION = Symbol('compaction');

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

const known = (value: unknown, vocabulary: ReadonlySet<string>): string =>
  typeof value === 'string' && vocabulary.has(value) ? value : 'unknown';

export class SessionOperations {
  private readonly open = new Map<string | typeof COMPACTION, Open>();

  constructor(private readonly sink: OperationSink) {}

  // An event of the task's, at the monotonic time the daemon read it.
  take(event: Record<string, unknown>, at: number): void {
    const dropped = this.follow(event, at);
    if (dropped !== undefined) this.sink.dropped(dropped);
  }

  // The task ended: what is still open ended with it, unfinished.
  close(at: number): void {
    for (const open of this.open.values()) {
      this.sink.ended(
        open.kind === 'tool'
          ? {
              kind: 'tool',
              tool: open.name,
              outcome: 'cancelled',
              startedAt: open.startedAt,
              endedAt: at,
            }
          : {
              kind: 'compaction',
              reason: open.name,
              outcome: 'cancelled',
              startedAt: open.startedAt,
              endedAt: at,
            },
      );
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
        return this.start(event.id, { kind: 'tool', name: toolKind(event.name), startedAt: at });
      case 'tool:end': {
        if (!fits(event.id)) return 'id';
        const open = this.open.get(event.id);
        if (open === undefined) return 'unmatched';
        this.open.delete(event.id);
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
        if (open === undefined) return 'unmatched';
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
      default:
        return undefined;
    }
  }

  private start(key: string | typeof COMPACTION, open: Open): DropReason | undefined {
    if (this.open.has(key)) return 'duplicate';
    if (this.open.size >= MAX_OPEN) return 'open_limit';
    this.open.set(key, open);
    return undefined;
  }
}
