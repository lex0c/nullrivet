import { describe, expect, test } from 'bun:test';
import { AbortError, StepStallError } from '../../src/agent/abortable.ts';
import type { AgentEvent } from '../../src/agent/events.ts';
import { ModelCalls, modelErrorType } from '../../src/agent/model-calls.ts';
import { generateWithRetry } from '../../src/agent/retry.ts';
import {
  CONTEXT_OVERFLOW,
  ContextOverflowError,
  INVALID_TOOL_CALL,
  ProviderRequestError,
  StaleReasoningError,
} from '../../src/providers/errors.ts';
import type { Provider, StreamEvent } from '../../src/providers/types.ts';

const withStatus = (status: number) => Object.assign(new Error('MARKER message'), { status });
const withCode = (code: string) => Object.assign(new Error('MARKER message'), { code });

// A clock that moves only when told.
const ticking = () => {
  let now = 1_000;
  return { clock: () => now, advance: (ms: number) => (now += ms) };
};

const followed = () => {
  const events: AgentEvent[] = [];
  const time = ticking();
  const calls = new ModelCalls((event) => events.push(event), time.clock);
  return { events, calls, ...time };
};

describe('modelErrorType', () => {
  test('names the class of a failure by its type, status or code, never its message', () => {
    expect(modelErrorType(withStatus(429))).toBe('rate_limit');
    expect(modelErrorType(withStatus(503))).toBe('server');
    expect(modelErrorType(withStatus(529))).toBe('server');
    expect(modelErrorType(withStatus(401))).toBe('client');
    expect(modelErrorType(withStatus(302))).toBe('other');
    expect(modelErrorType(withCode('ECONNRESET'))).toBe('network');
    expect(modelErrorType(withCode('MARKER'))).toBe('other');
    expect(modelErrorType(new ProviderRequestError('MARKER', { retryable: true }))).toBe('network');
    expect(modelErrorType(new StepStallError(10))).toBe('stall');
    expect(modelErrorType(new ContextOverflowError('MARKER'))).toBe('context_overflow');
    expect(modelErrorType(new StaleReasoningError('MARKER'))).toBe('stale_reasoning');
    expect(modelErrorType('MARKER')).toBe('other');
  });
});

describe('ModelCalls', () => {
  test('announces an attempt, and ends it with its duration and its first token', () => {
    const { events, calls, advance } = followed();
    const call = calls.start(undefined);
    call.saw({ kind: 'start', message_id: 'm' });
    advance(40);
    call.saw({ kind: 'thinking_delta', text: 'MARKER' });
    advance(60);
    call.saw({ kind: 'text_delta', text: 'MARKER' });
    call.saw({ kind: 'stop', reason: 'end_turn' });
    call.completed();
    call.stopped();
    expect(events).toEqual([
      { type: 'model:start', id: call.id, attempt: 1 },
      { type: 'model:end', id: call.id, outcome: 'success', durationMs: 100, firstTokenMs: 40 },
    ]);
    expect(calls.last).toBe(call);
  });

  test('takes the first error in the response as its class, but not a malformed tool call', () => {
    const { events, calls } = followed();
    const malformed = calls.start(undefined);
    malformed.saw({ kind: 'error', code: INVALID_TOOL_CALL, message: 'MARKER', retryable: false });
    malformed.saw({ kind: 'stop', reason: 'tool_use' });
    malformed.completed();
    const overflow = calls.start(undefined);
    overflow.saw({ kind: 'error', code: CONTEXT_OVERFLOW, message: 'MARKER', retryable: false });
    overflow.saw({ kind: 'error', code: 'x.stream_error', message: 'MARKER', retryable: true });
    overflow.completed();
    // A response whose stream ended before its stop event, as a connection closed part-way, was
    // cut short: the turn sends it again.
    const cut = calls.start(undefined);
    cut.saw({ kind: 'text_delta', text: 'MARKER' });
    cut.completed();
    const ended = events.filter((event) => event.type === 'model:end');
    expect(
      ended.map((event) => event.type === 'model:end' && [event.outcome, event.error]),
    ).toEqual([
      ['success', undefined],
      ['error', 'context_overflow'],
      ['error', 'stream'],
    ]);
    expect(JSON.stringify(events)).not.toContain('MARKER');
  });

  test('ends an attempt once, as soon as its request is aborted, by the abort reason', () => {
    const { events, calls } = followed();
    const stalled = new AbortController();
    const call = calls.start(stalled.signal);
    stalled.abort(new StepStallError(10));
    call.failed(new AbortError());
    call.stopped();
    const cancelled = new AbortController();
    const other = calls.start(cancelled.signal);
    cancelled.abort();
    other.completed();
    expect(
      events.flatMap((event) => (event.type === 'model:end' ? [[event.outcome, event.error]] : [])),
    ).toEqual([
      ['error', 'stall'],
      ['cancelled', undefined],
    ]);
  });

  test('numbers a retry, with its wait, and gives each attempt an id of its own', () => {
    const { events, calls } = followed();
    const first = calls.start(undefined);
    first.failed(withStatus(503));
    const retried = calls.start(undefined, { attempt: 2, backoffMs: 812.4 });
    retried.stopped();
    expect(events.filter((event) => event.type === 'model:start')).toEqual([
      { type: 'model:start', id: first.id, attempt: 1 },
      { type: 'model:start', id: retried.id, attempt: 2, backoffMs: 812 },
    ]);
    expect(first.id).not.toBe(retried.id);
    expect(events.at(-1)).toMatchObject({ outcome: 'cancelled' });
  });
});

describe('generateWithRetry with model events', () => {
  const provider = (script: (Error | StreamEvent[])[]): Provider => ({
    id: 'mock/m',
    family: 'anthropic',
    capabilities: { context_window: 1000, output_max_tokens: 100 },
    async *generate() {
      const next = script.shift();
      if (next instanceof Error) throw next;
      for (const event of next ?? []) yield event;
    },
  });

  test('announces each attempt, a retry with the attempt before it and its wait', async () => {
    const { events, calls } = followed();
    const out: StreamEvent[] = [];
    const stream = generateWithRetry(
      provider([
        withStatus(429),
        withStatus(502),
        [
          { kind: 'text_delta', text: 'ok' },
          { kind: 'stop', reason: 'end_turn' },
        ],
      ]),
      { model: 'm', messages: [], max_tokens: 10 },
      undefined,
      { maxAttempts: 3, baseDelayMs: 1, sleep: async () => undefined },
      calls,
      { attempt: 4, backoffMs: 7 },
    );
    for await (const event of stream) out.push(event);
    expect(out).toHaveLength(2);
    expect(
      events.map((event) =>
        event.type === 'model:start'
          ? ['start', event.attempt, event.backoffMs]
          : event.type === 'model:end'
            ? ['end', event.outcome, event.error]
            : [],
      ),
    ).toEqual([
      ['start', 4, 7],
      ['end', 'error', 'rate_limit'],
      ['start', 5, 0],
      ['end', 'error', 'server'],
      ['start', 6, 0],
      ['end', 'success', undefined],
    ]);
  });

  test('ends an attempt its reader stopped reading as cancelled', async () => {
    const { events, calls } = followed();
    const stream = generateWithRetry(
      provider([
        [
          { kind: 'text_delta', text: 'a' },
          { kind: 'text_delta', text: 'b' },
        ],
      ]),
      { model: 'm', messages: [], max_tokens: 10 },
      undefined,
      undefined,
      calls,
    );
    for await (const _event of stream) break;
    expect(events.at(-1)).toMatchObject({ type: 'model:end', outcome: 'cancelled' });
  });
});
