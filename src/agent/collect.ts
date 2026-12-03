import { INVALID_TOOL_CALL, STREAM_INCOMPLETE } from '../providers/errors.ts';
import {
  MAX_TOOL_ARGUMENT_DEPTH,
  nestsDeeperThan,
  type ProviderReasoningBlock,
  type StopReason,
  type StreamEvent,
  type UsageInfo,
} from '../providers/types.ts';
import { emptyUsage } from '../providers/usage.ts';
import type { AgentEvent } from './events.ts';

export interface CollectedToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

// Content blocks in emission order. Anthropic rejects replayed thinking blocks that were
// reordered relative to the tool_use blocks around them, so the assistant turn is rebuilt
// from this list rather than from the per-kind buckets.
export type CollectedBlock =
  | { kind: 'reasoning'; reasoning: ProviderReasoningBlock }
  | { kind: 'tool_use'; toolUse: CollectedToolUse }
  | { kind: 'text'; text: string };

export interface CollectedError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface CollectedStep {
  message_id: string;
  text: string;
  tool_uses: CollectedToolUse[];
  // Display text only; the replayable artifacts are in `reasoning`.
  thinking: string;
  reasoning: ProviderReasoningBlock[];
  order: CollectedBlock[];
  stop_reason: StopReason;
  errors: CollectedError[];
  usage: UsageInfo;
  // Distinguishes "the provider reported zero" from "the provider reported nothing", which
  // decides whether the usage can anchor the context measurement.
  usageSeen: boolean;
}

export type UsageEvent = Extract<AgentEvent, { type: 'usage' }>;

// The usage event of one model request. It is emitted for a request that failed part-way too:
// what the provider reported before the failure was billed, and a program that limits spending
// counts it from these events.
export const usageEvent = (
  usage: UsageInfo,
  flags: { compaction?: true; estimated?: true } = {},
): UsageEvent => ({
  type: 'usage',
  input: usage.input,
  output: usage.output,
  cacheRead: usage.cache_read,
  cacheWrite: usage.cache_creation,
  ...flags,
});

// Whether the provider began to answer a request, by the stream's first event: from then on it
// may bill the request, whether or not it reports how much. A request that failed before, on an
// HTTP error or a refused connection, is not counted.
export const answered = (step: Pick<CollectedStep, 'message_id'>): boolean =>
  step.message_id !== '';

// What a request is counted at when its provider reports nothing: its estimated prompt and the
// whole room of its answer.
export const estimatedUsage = (prompt: number, output: number): UsageInfo => ({
  input: prompt,
  output,
  cache_read: 0,
  cache_creation: 0,
});

// Carries what was collected before the stream threw, including usage that some adapters emit
// from a `finally` block for turns that were billed but failed.
export class CollectStepError extends Error {
  override readonly cause: unknown;
  readonly partial: CollectedStep;
  constructor(cause: unknown, partial: CollectedStep) {
    const message =
      cause instanceof Error ? cause.message || cause.name || String(cause) : String(cause);
    super(message);
    this.name = 'CollectStepError';
    this.cause = cause;
    this.partial = partial;
  }
}

// Shown between two text blocks of one response, so the second starts a new paragraph instead of
// continuing the last line of the first, which may be a code fence that would then stay open.
const blockSeparator = (shown: string): string =>
  shown.endsWith('\n\n') ? '' : shown.endsWith('\n') ? '\n' : '\n\n';

// The characters an event adds to the response. Tool arguments and reasoning data that arrive
// whole are measured once their depth is known to be bounded.
const streamedChars = (ev: StreamEvent): number => {
  switch (ev.kind) {
    case 'text_delta':
    case 'thinking_delta':
      return ev.text.length;
    case 'tool_use_start':
      return ev.name.length;
    case 'tool_use_delta':
      return ev.partial_args.length;
    case 'tool_use_stop':
      return nestsDeeperThan(ev.final_args, MAX_TOOL_ARGUMENT_DEPTH)
        ? 0
        : JSON.stringify(ev.final_args).length;
    case 'reasoning':
      return nestsDeeperThan(ev.data, MAX_TOOL_ARGUMENT_DEPTH)
        ? 0
        : (JSON.stringify(ev.data)?.length ?? 0);
    case 'error':
      return ev.message.length;
    default:
      return 0;
  }
};

const emptyStep = (): CollectedStep => ({
  message_id: '',
  text: '',
  tool_uses: [],
  thinking: '',
  reasoning: [],
  order: [],
  stop_reason: 'end_turn',
  errors: [],
  usage: emptyUsage(),
  usageSeen: false,
});

// A response holds at most its max_tokens, which bounds what it can stream. The bound stops only a
// stream that never ends, so it sits far above what a response holds: a tokenizer has tokens of
// many characters, such as a run of spaces or dashes, and opaque reasoning data, such as a
// signature, has no relation to the token count. Each event counts one character besides its
// content, so a stream of empty deltas, which keeps the stall timer from firing, reaches the bound
// as well.
const MAX_CHARS_PER_TOKEN = 64;
const MIN_STREAM_CHARS = 1_048_576;
const STREAM_TOO_LONG = 'stream.too_long';

// With `maxOutputTokens`, a stream that goes past what that many tokens can hold is stopped: the
// step fails, and what it streamed is not kept, as it would otherwise enter the conversation.
export const collectStep = async (
  events: AsyncIterable<StreamEvent>,
  onEvent?: (event: StreamEvent) => void,
  maxOutputTokens?: number,
): Promise<CollectedStep> => {
  const out = emptyStep();
  const maxChars =
    maxOutputTokens === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(MIN_STREAM_CHARS, maxOutputTokens * MAX_CHARS_PER_TOKEN);
  let received = 0;
  let stopSeen = false;
  const toolNamesById = new Map<string, string>();
  // Contiguous text deltas become one ordered block, flushed before the next non-text block.
  let pendingText = '';
  const flushText = (): void => {
    if (pendingText.length > 0) {
      out.order.push({ kind: 'text', text: pendingText });
      pendingText = '';
    }
  };

  try {
    for await (const ev of events) {
      // A text block that starts after an earlier one (they are separated by reasoning or a tool
      // call, as when OpenAI's Responses API returns several messages) is displayed as a new
      // paragraph. Only the displayed text gets the separator; the blocks in `order` are kept as
      // the provider sent them.
      const separator =
        ev.kind === 'text_delta' &&
        ev.text.length > 0 &&
        pendingText.length === 0 &&
        out.text.length > 0
          ? blockSeparator(out.text)
          : '';
      if (onEvent !== undefined) {
        try {
          onEvent(
            ev.kind === 'text_delta' && separator.length > 0
              ? { kind: 'text_delta', text: separator + ev.text }
              : ev,
          );
        } catch {
          // An observer failure must not abort the provider stream.
        }
      }
      received += 1 + streamedChars(ev);
      if (received > maxChars) {
        out.text = '';
        out.thinking = '';
        out.tool_uses = [];
        out.reasoning = [];
        out.order = [];
        pendingText = '';
        out.errors.push({
          code: STREAM_TOO_LONG,
          message: `the response went past ${maxChars} characters, more than its limit of ${maxOutputTokens} output tokens can hold`,
          retryable: false,
        });
        break;
      }
      switch (ev.kind) {
        case 'start':
          out.message_id = ev.message_id;
          break;
        case 'text_delta':
          out.text += separator + ev.text;
          pendingText += ev.text;
          break;
        case 'thinking_delta':
          out.thinking += ev.text;
          break;
        case 'reasoning': {
          // The data is stored and replayed as the provider sent it, and the size estimate and
          // the session snapshot walk it by recursion: data nested thousands of levels deep would
          // make every later request and save throw. It is not kept, and the step fails.
          if (nestsDeeperThan(ev.data, MAX_TOOL_ARGUMENT_DEPTH)) {
            out.errors.push({
              code: 'agent.reasoning_too_deep',
              message: `the reasoning data of the response nests deeper than ${MAX_TOOL_ARGUMENT_DEPTH} levels`,
              retryable: false,
            });
            break;
          }
          flushText();
          const block: ProviderReasoningBlock = {
            type: 'reasoning',
            provider: ev.provider,
            data: ev.data,
          };
          out.reasoning.push(block);
          out.order.push({ kind: 'reasoning', reasoning: block });
          break;
        }
        case 'tool_use_start':
          toolNamesById.set(ev.id, ev.name);
          break;
        case 'tool_use_delta':
          break;
        case 'tool_use_stop': {
          const name = toolNamesById.get(ev.id);
          if (name === undefined) {
            out.errors.push({
              code: 'agent.orphan_tool_use_stop',
              message: `tool_use_stop for unknown id ${ev.id}`,
              retryable: false,
            });
            break;
          }
          // Refused here, before anything walks the arguments by recursion, for every provider:
          // the model is told the call was invalid, as for arguments that do not parse.
          if (nestsDeeperThan(ev.final_args, MAX_TOOL_ARGUMENT_DEPTH)) {
            out.errors.push({
              code: INVALID_TOOL_CALL,
              message: `the arguments of tool call ${name} (${ev.id}) nest deeper than ${MAX_TOOL_ARGUMENT_DEPTH} levels`,
              retryable: false,
            });
            break;
          }
          flushText();
          const toolUse: CollectedToolUse = { id: ev.id, name, input: ev.final_args };
          out.tool_uses.push(toolUse);
          out.order.push({ kind: 'tool_use', toolUse });
          break;
        }
        case 'usage':
          // Usage reports final values, so the last event wins rather than being summed.
          out.usage = ev.usage;
          out.usageSeen = true;
          break;
        case 'stop':
          out.stop_reason = ev.reason;
          stopSeen = true;
          break;
        case 'error':
          out.errors.push({ code: ev.code, message: ev.message, retryable: ev.retryable });
          break;
      }
    }
  } catch (e) {
    flushText();
    throw new CollectStepError(e, out);
  }

  flushText();
  // Adapters emit a stop only when the provider reports how the response finished, so a stream
  // that ended without one was cut short (a dropped connection, a proxy closing it). Partial output
  // must not pass for a complete answer: the step fails, and is retried when nothing came through.
  if (!stopSeen && out.errors.length === 0) {
    out.errors.push({
      code: STREAM_INCOMPLETE,
      message: 'the response stream ended before the model finished',
      retryable: true,
    });
  }
  return out;
};
