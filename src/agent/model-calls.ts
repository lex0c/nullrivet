import {
  CONTEXT_OVERFLOW,
  ContextOverflowError,
  INVALID_TOOL_CALL,
  ProviderRequestError,
  StaleReasoningError,
} from '../providers/errors.ts';
import type { StreamEvent } from '../providers/types.ts';
import { AbortError, StepStallError } from './abortable.ts';
import type { AgentEventListener, ModelCallOutcome, ModelErrorType } from './events.ts';
import { NETWORK_ERROR_CODES } from './retry.ts';

// A request sent again after a failure: its attempt, and the time waited after the one it repeats.
export interface Retry {
  attempt: number;
  backoffMs: number;
}

// The class of an error a request was refused or ended with. Only the error's type, HTTP status or
// system code is read, never its message: a provider's message can hold the request or its URL.
export const modelErrorType = (error: unknown): ModelErrorType => {
  if (error instanceof StepStallError) return 'stall';
  if (error instanceof ContextOverflowError) return 'context_overflow';
  if (error instanceof StaleReasoningError) return 'stale_reasoning';
  if (error instanceof ProviderRequestError) return 'network';
  if (!(error instanceof Error)) return 'other';
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number') {
    if (status === 429) return 'rate_limit';
    if (status >= 500 && status < 600) return 'server';
    if (status >= 400 && status < 500) return 'client';
    return 'other';
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && NETWORK_ERROR_CODES.includes(code) ? 'network' : 'other';
};

// The first event of a response that holds what the model produced, not metadata such as its id.
const producedByModel = (event: StreamEvent): boolean =>
  event.kind === 'text_delta' || event.kind === 'thinking_delta' || event.kind === 'tool_use_start';

// Ids are unique within the process: every turn and subagent numbers its requests from one count.
let issued = 0;

// One attempt of a request to the model, from its model:start to its model:end.
export class ModelCall {
  private firstTokenAt: number | undefined;
  private streamError: ModelErrorType | undefined;
  private stopSeen = false;
  private ended = false;
  private readonly onAbort: () => void;

  constructor(
    readonly id: string,
    readonly attempt: number,
    private readonly startedAt: number,
    private readonly emit: AgentEventListener,
    private readonly clock: () => number,
    private readonly signal: AbortSignal | undefined,
  ) {
    // Ended as soon as its request is aborted, before the error reaches the turn: the turn's own
    // events, as its end, follow the model:end.
    this.onAbort = () => {
      const reason: unknown = signal?.reason;
      if (reason instanceof StepStallError) this.end('error', 'stall');
      else this.end('cancelled');
    };
    signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  // An event of the response, as the provider streamed it.
  saw(event: StreamEvent): void {
    if (this.firstTokenAt === undefined && producedByModel(event)) this.firstTokenAt = this.clock();
    // A malformed tool call is the model's mistake, which the turn reports back to it: the
    // request itself succeeded.
    if (event.kind === 'error' && event.code !== INVALID_TOOL_CALL) {
      this.streamError ??= event.code === CONTEXT_OVERFLOW ? 'context_overflow' : 'stream';
    }
    if (event.kind === 'stop') this.stopSeen = true;
  }

  // The provider's stream ended. One that ended before its stop event, as a connection closed
  // part-way, is a response cut short, which the turn retries: an error, not a success.
  completed(): void {
    if (this.streamError !== undefined) this.end('error', this.streamError);
    else if (!this.stopSeen) this.end('error', 'stream');
    else this.end('success');
  }

  failed(error: unknown): void {
    if (this.signal?.aborted === true) this.onAbort();
    else if (error instanceof AbortError) this.end('cancelled');
    else this.end('error', modelErrorType(error));
  }

  // The reader of the response stopped before its end.
  stopped(): void {
    this.end('cancelled');
  }

  private end(outcome: ModelCallOutcome, error?: ModelErrorType): void {
    if (this.ended) return;
    this.ended = true;
    this.signal?.removeEventListener('abort', this.onAbort);
    const at = this.clock();
    this.emit({
      type: 'model:end',
      id: this.id,
      outcome,
      durationMs: Math.round(at - this.startedAt),
      ...(this.firstTokenAt === undefined
        ? {}
        : { firstTokenMs: Math.round(this.firstTokenAt - this.startedAt) }),
      ...(error === undefined ? {} : { error }),
    });
  }
}

// The requests of one turn to the model, each attempt announced and ended as an event.
export class ModelCalls {
  private latest: ModelCall | undefined;

  constructor(
    private readonly emit: AgentEventListener,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  start(signal: AbortSignal | undefined, retry?: Retry): ModelCall {
    issued += 1;
    const id = `m${issued}`;
    const attempt = retry?.attempt ?? 1;
    this.emit({
      type: 'model:start',
      id,
      attempt,
      ...(retry === undefined ? {} : { backoffMs: Math.round(retry.backoffMs) }),
    });
    this.latest = new ModelCall(id, attempt, this.clock(), this.emit, this.clock, signal);
    return this.latest;
  }

  // The attempt started last: the one whose response the turn reads, and whose usage it reports.
  get last(): ModelCall | undefined {
    return this.latest;
  }

  now(): number {
    return this.clock();
  }
}
