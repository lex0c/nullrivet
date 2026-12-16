export type AgentEndReason = 'done' | 'aborted' | 'error' | 'budget';

// Which limit ended a turn with `budget`.
export type TurnLimit = 'steps' | 'time' | 'context' | 'output' | 'tokens';

// The cause of an error, for a consumer that acts on it without reading the message.
export type AgentErrorCode = 'sandbox.lost';

export type CompactReason = 'auto' | 'manual' | 'overflow';

export type CompactStrategy = 'llm' | 'fallback';

export type SubagentStatus = 'completed' | 'failed' | 'cancelled' | 'budget';

// How a request to the model ended: `success` when the provider ended its response without an
// error, `cancelled` when it was stopped before its end, by an interrupt or a limit.
export const MODEL_CALL_OUTCOMES = ['success', 'error', 'cancelled'] as const;
export type ModelCallOutcome = (typeof MODEL_CALL_OUTCOMES)[number];

// The class of a failed request to the model: an HTTP status of 429, 5xx or another 4xx; a
// connection that failed; a response that stopped arriving; a prompt the context window could not
// hold; reasoning sent back that the provider refused; an error the provider reported inside the
// response; or another.
export const MODEL_ERROR_TYPES = [
  'rate_limit',
  'server',
  'client',
  'network',
  'stall',
  'context_overflow',
  'stale_reasoning',
  'stream',
  'other',
] as const;
export type ModelErrorType = (typeof MODEL_ERROR_TYPES)[number];

// Public event contract of the agent core. The TUI, the NDJSON output and library consumers
// all observe the agent exclusively through these events.
export type AgentEvent =
  | { type: 'agent:start' }
  | { type: 'agent:end'; reason: AgentEndReason; message?: string; limit?: TurnLimit }
  | { type: 'text:delta'; text: string }
  | { type: 'thinking:delta'; text: string }
  // `step` counts the model requests of the turn that produced a response, retries excluded.
  | { type: 'tool:start'; id: string; name: string; args: Record<string, unknown>; step: number }
  | {
      type: 'tool:end';
      id: string;
      name: string;
      content: string;
      isError: boolean;
      meta?: Record<string, unknown>;
    }
  // A request to the model began: one event for each attempt, so that a request sent again after a
  // failure has one for each. `attempt` counts the attempts of one request from 1; a retry has
  // `backoffMs`, the time waited after the attempt it repeats. The requests that summarize the
  // conversation are among them.
  | { type: 'model:start'; id: string; attempt: number; backoffMs?: number }
  // The attempt ended. `durationMs` from its start, and `firstTokenMs` to the first text, reasoning
  // or tool call of its response, by the agent's monotonic clock; `error` is set for an `error`.
  | {
      type: 'model:end';
      id: string;
      outcome: ModelCallOutcome;
      durationMs: number;
      firstTokenMs?: number;
      error?: ModelErrorType;
    }
  | { type: 'context:compact:start'; reason: CompactReason }
  | {
      type: 'context:compact';
      reason: CompactReason;
      strategy: CompactStrategy;
      before: number;
      after: number;
    }
  | {
      type: 'usage';
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      reportedCostUsd?: number;
      // Set for the requests that summarize the conversation, which do not reflect its size.
      compaction?: true;
      // Set under a token limit for a request the provider reported no usage of, although it
      // answered: counted at its estimated prompt and its whole output limit. An upper estimate,
      // not a measurement.
      estimated?: true;
      // Set for requests made by a subagent: its id, as in the subagent events.
      subagent?: string;
      // The request whose tokens these are, as its model:start named it. A request cut before its
      // end may have two usage events: what the provider reported, and an estimate of the rest.
      id?: string;
    }
  // A background subagent began to run. `id` is given by the subagent registry and named in the
  // delegate result; it is not the id of the delegate call.
  | { type: 'subagent:start'; id: string; title: string }
  | {
      type: 'subagent:progress';
      id: string;
      step: number;
      tool: { name: string; args: Record<string, unknown> };
    }
  | { type: 'subagent:end'; id: string; status: SubagentStatus; steps: number }
  // A runtime notice added to the conversation for the model, such as a background job that ended.
  | { type: 'notice'; text: string }
  | { type: 'warning'; message: string }
  | { type: 'error'; message: string; code?: AgentErrorCode };

export type AgentEventListener = (event: AgentEvent) => void;

// Background work in progress, as the interface shows it: jobs running, and subagents running or
// waiting for a slot.
export interface BackgroundWork {
  jobs: number;
  subagents: number;
  queuedSubagents: number;
}

// A source of background events, such as finished jobs or subagents, that waits for the agent to
// show them to the model. The agent picks a batch from every source and confirms only the events it
// picked, so an event left out of a batch stays pending.
export interface PendingEventSource<T> {
  // Oldest first; reading them does not deliver them.
  pendingEvents(): readonly T[];
  markDelivered(events: readonly T[]): void;
}
