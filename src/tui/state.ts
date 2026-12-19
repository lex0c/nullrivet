import type { ApprovalRequest } from '../agent/approvals.ts';
import type { AgentEndReason, AgentEvent, BackgroundWork, CompactReason } from '../agent/events.ts';
import type { ApplyReport, ChangeEntry } from '../sandbox/changeset/summary.ts';
import type { ExecutionMode, SandboxProfile } from '../tools/policy.ts';
import type { ApprovalPanel } from './approval.ts';
import type { InputState } from './input-editor.ts';
import { splitSettledMarkdown } from './markdown-stream.ts';

export type NoticeLevel = 'info' | 'warning' | 'error';

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  requests: number;
}

export interface StatusState {
  model: string;
  mode: ExecutionMode;
  // Fixed for the session, shown next to the mode.
  sandbox?: SandboxProfile;
  effort: string | undefined;
  cwd: string;
  home: string;
  contextWindow: number;
  // Tokens of the last request (prompt plus answer) as reported by the provider; null until a
  // request reports usage, and again after the conversation is cleared.
  contextTokens: number | null;
  totals: UsageTotals;
  // Kept current by the session controller, since jobs and subagents change outside any turn.
  background: BackgroundWork;
  // The approvals kept for the session, which apply in ask mode.
  approvals: number;
}

export interface ActiveTool {
  id: string;
  name: string;
  args: Record<string, unknown>;
  startedAt: number;
}

// A subagent running in the background, shown in the live region whether a turn runs or not.
export interface BackgroundSubagent {
  id: string;
  title: string;
  startedAt: number;
  // What it is doing now; absent until its first tool call.
  progress?: { step: number; tool: { name: string; args: Record<string, unknown> } };
}

export interface TurnState {
  startedAt: number;
  // Assistant markdown received but not settled yet; it is drawn in the live region.
  pendingText: string;
  // Set while the model streams reasoning before producing text or tool calls.
  thinkingSince: number | null;
  // Characters of text received in this turn, shown as a progress hint.
  outputChars: number;
  tools: ActiveTool[];
  interrupting: boolean;
}

export interface SlashMenu {
  items: { name: string; description: string }[];
  selected: number;
  // Argument hint of the command typed so far, e.g. "[auto|readonly]".
  hint?: string;
}

export interface TuiState {
  input: InputState;
  slash: SlashMenu | null;
  status: StatusState;
  turn: TurnState | null;
  // When Ctrl+C was pressed on an empty, idle prompt; a second press before it expires exits.
  exitArmedAt: number | null;
  // The changes in the sandbox that exiting then discards; -1 when they could not be counted.
  exitDiscards: number;
  compacting: { reason: CompactReason; since: number } | null;
  subagents: BackgroundSubagent[];
  // A call waiting for the operator's approval: it takes the keys while it waits.
  approval: ApprovalPanel | null;
}

// Items written once to the scrollback, above the live region.
export type PermanentItem =
  | {
      kind: 'banner';
      version: string;
      model: string;
      mode: ExecutionMode;
      sandbox?: SandboxProfile;
      effort: string | undefined;
      cwd: string;
      home: string;
      instructions: number;
    }
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; markdown: string }
  | {
      kind: 'tool';
      name: string;
      args: Record<string, unknown>;
      isError: boolean;
      content: string;
      meta: Record<string, unknown> | undefined;
      durationMs: number;
    }
  | { kind: 'turn-end'; reason: AgentEndReason; message: string | undefined; durationMs: number }
  | { kind: 'notice'; level: NoticeLevel; text: string }
  // What the sandbox of a workspace session changed, and what applying it did.
  | { kind: 'changes'; entries: ChangeEntry[] }
  | { kind: 'applied'; report: ApplyReport }
  // A call that waits for approval, in full; `cwd` resolves its relative paths.
  | { kind: 'approval'; request: ApprovalRequest; cwd: string; sandbox: SandboxProfile | null }
  // The lines of a write_file call's content that the request left out.
  | { kind: 'approval-content'; request: ApprovalRequest };

export type Action =
  | { type: 'input'; input: InputState }
  | { type: 'slash'; menu: SlashMenu | null }
  | { type: 'submit'; text: string }
  | { type: 'agent'; event: AgentEvent; now: number }
  | { type: 'status'; patch: Partial<Omit<StatusState, 'totals'>> }
  | { type: 'notice'; level: NoticeLevel; text: string }
  | { type: 'interrupting' }
  | { type: 'exit-arm'; now: number; discards: number }
  | { type: 'exit-disarm' }
  | { type: 'compact-cancelled' }
  | { type: 'approval-open'; panel: ApprovalPanel; cwd: string }
  | { type: 'approval-update'; panel: ApprovalPanel }
  | { type: 'approval-content' }
  // The request ended: answered, or withdrawn with its call. The call's time counts from here.
  | { type: 'approval-close'; level: NoticeLevel; text: string; now: number };

export interface Reduction {
  state: TuiState;
  permanent: PermanentItem[];
}

export const emptyTotals = (): UsageTotals => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  requests: 0,
});

export const createInitialState = (
  status: Omit<StatusState, 'totals' | 'contextTokens' | 'background' | 'approvals'>,
): TuiState => ({
  input: { value: '', cursor: 0 },
  slash: null,
  status: {
    ...status,
    contextTokens: null,
    totals: emptyTotals(),
    background: { jobs: 0, subagents: 0, queuedSubagents: 0 },
    approvals: 0,
  },
  turn: null,
  exitArmedAt: null,
  exitDiscards: 0,
  compacting: null,
  subagents: [],
  approval: null,
});

const formatTokenCount = (n: number): string =>
  n < 1_000 ? String(n) : `${(n / 1_000).toFixed(n < 10_000 ? 1 : 0)}k`;

const assistantItem = (markdown: string): PermanentItem[] =>
  markdown.trim().length === 0 ? [] : [{ kind: 'assistant', markdown: markdown.trimEnd() }];

const reduceAgentEvent = (state: TuiState, event: AgentEvent, now: number): Reduction => {
  const turn = state.turn;
  switch (event.type) {
    case 'agent:start':
      return {
        state: {
          ...state,
          turn: {
            startedAt: now,
            pendingText: '',
            thinkingSince: null,
            outputChars: 0,
            tools: [],
            interrupting: false,
          },
        },
        permanent: [],
      };
    case 'thinking:delta': {
      if (turn === null || turn.thinkingSince !== null || turn.pendingText.length > 0) {
        return { state, permanent: [] };
      }
      return { state: { ...state, turn: { ...turn, thinkingSince: now } }, permanent: [] };
    }
    case 'text:delta': {
      if (turn === null) return { state, permanent: [] };
      const text = turn.pendingText + event.text;
      // A block boundary needs a newline, so most deltas skip the scan of the pending block.
      const { settled, pending } = event.text.includes('\n')
        ? splitSettledMarkdown(text)
        : { settled: '', pending: text };
      return {
        state: {
          ...state,
          turn: {
            ...turn,
            pendingText: pending,
            thinkingSince: null,
            outputChars: turn.outputChars + event.text.length,
          },
        },
        permanent: assistantItem(settled),
      };
    }
    case 'tool:start': {
      if (turn === null) return { state, permanent: [] };
      // Text written before a tool call is complete, so it is settled before the tool appears.
      return {
        state: {
          ...state,
          turn: {
            ...turn,
            pendingText: '',
            thinkingSince: null,
            tools: [
              ...turn.tools,
              { id: event.id, name: event.name, args: event.args, startedAt: now },
            ],
          },
        },
        permanent: assistantItem(turn.pendingText),
      };
    }
    case 'tool:end': {
      if (turn === null) return { state, permanent: [] };
      const tool = turn.tools.find((t) => t.id === event.id);
      return {
        state: { ...state, turn: { ...turn, tools: turn.tools.filter((t) => t.id !== event.id) } },
        permanent: [
          {
            kind: 'tool',
            name: event.name,
            args: tool?.args ?? {},
            isError: event.isError,
            content: event.content,
            meta: event.meta,
            durationMs: tool === undefined ? 0 : now - tool.startedAt,
          },
        ],
      };
    }
    case 'usage': {
      // An estimate of a request the provider did not report on is neither the size of the
      // conversation nor what the provider counted: the status shows reported usage only.
      if (event.estimated === true) return { state, permanent: [] };
      const totals = state.status.totals;
      return {
        state: {
          ...state,
          status: {
            ...state.status,
            // A summary request or a subagent's request says nothing about the size of this
            // conversation.
            contextTokens:
              event.compaction === true || event.subagent !== undefined
                ? state.status.contextTokens
                : event.input + event.cacheRead + event.cacheWrite + event.output,
            totals: {
              input: totals.input + event.input,
              output: totals.output + event.output,
              cacheRead: totals.cacheRead + event.cacheRead,
              cacheWrite: totals.cacheWrite + event.cacheWrite,
              requests: totals.requests + 1,
            },
          },
        },
        permanent: [],
      };
    }
    // Subagents run in the background, so they are tracked apart from any turn.
    case 'subagent:start':
      return {
        state: {
          ...state,
          subagents: [...state.subagents, { id: event.id, title: event.title, startedAt: now }],
        },
        permanent: [],
      };
    case 'subagent:progress': {
      const progress = { step: event.step, tool: event.tool };
      return {
        state: {
          ...state,
          subagents: state.subagents.map((s) => (s.id === event.id ? { ...s, progress } : s)),
        },
        permanent: [],
      };
    }
    case 'subagent:end':
      return {
        state: { ...state, subagents: state.subagents.filter((s) => s.id !== event.id) },
        permanent: [],
      };
    // A request shows as its stream; its start and end are for programs that read the events.
    case 'model:start':
    case 'model:end':
      return { state, permanent: [] };
    case 'notice':
      return { state, permanent: [{ kind: 'notice', level: 'info', text: event.text }] };
    case 'warning':
      return { state, permanent: [{ kind: 'notice', level: 'warning', text: event.message }] };
    case 'error':
      return { state, permanent: [{ kind: 'notice', level: 'error', text: event.message }] };
    case 'context:compact:start':
      return {
        state: { ...state, compacting: { reason: event.reason, since: now } },
        permanent: [],
      };
    case 'context:compact': {
      const sizes = `${formatTokenCount(event.before)} → ${formatTokenCount(event.after)} tokens (estimated)`;
      return {
        state: {
          ...state,
          compacting: null,
          status: { ...state.status, contextTokens: event.after },
        },
        permanent: [
          event.strategy === 'llm'
            ? { kind: 'notice', level: 'info', text: `Context compacted: ${sizes}.` }
            : {
                kind: 'notice',
                level: 'warning',
                text: `Context compacted without a summary, which could not be produced: ${sizes}. Your requests and the files touched were kept.`,
              },
        ],
      };
    }
    case 'agent:end': {
      if (turn === null) return { state, permanent: [] };
      // A compaction aborted with the turn emits no end event of its own.
      return {
        state: { ...state, turn: null, compacting: null },
        permanent: [
          ...assistantItem(turn.pendingText),
          {
            kind: 'turn-end',
            reason: event.reason,
            message: event.message,
            durationMs: now - turn.startedAt,
          },
        ],
      };
    }
  }
};

export const reduce = (state: TuiState, action: Action): Reduction => {
  switch (action.type) {
    case 'input':
      return { state: { ...state, input: action.input, exitArmedAt: null }, permanent: [] };
    case 'slash':
      return { state: { ...state, slash: action.menu }, permanent: [] };
    case 'submit':
      return {
        state: { ...state, input: { value: '', cursor: 0 }, slash: null, exitArmedAt: null },
        permanent: [{ kind: 'user', text: action.text }],
      };
    case 'agent':
      return reduceAgentEvent(state, action.event, action.now);
    case 'status':
      return { state: { ...state, status: { ...state.status, ...action.patch } }, permanent: [] };
    case 'notice':
      return { state, permanent: [{ kind: 'notice', level: action.level, text: action.text }] };
    case 'interrupting':
      return state.turn === null
        ? { state, permanent: [] }
        : { state: { ...state, turn: { ...state.turn, interrupting: true } }, permanent: [] };
    case 'exit-arm':
      return {
        state: { ...state, exitArmedAt: action.now, exitDiscards: action.discards },
        permanent: [],
      };
    case 'exit-disarm':
      return { state: { ...state, exitArmedAt: null, exitDiscards: 0 }, permanent: [] };
    case 'compact-cancelled':
      return { state: { ...state, compacting: null }, permanent: [] };
    case 'approval-open':
      return {
        state: { ...state, approval: action.panel },
        permanent: [
          {
            kind: 'approval',
            request: action.panel.request,
            cwd: action.cwd,
            sandbox: action.panel.sandbox,
          },
        ],
      };
    case 'approval-update':
      return state.approval === null
        ? { state, permanent: [] }
        : { state: { ...state, approval: action.panel }, permanent: [] };
    case 'approval-content':
      return state.approval === null
        ? { state, permanent: [] }
        : { state, permanent: [{ kind: 'approval-content', request: state.approval.request }] };
    case 'approval-close': {
      const waited = state.approval?.request.call.id;
      const turn = state.turn;
      return {
        state: {
          ...state,
          approval: null,
          turn:
            turn === null
              ? null
              : {
                  ...turn,
                  tools: turn.tools.map((tool) =>
                    tool.id === waited ? { ...tool, startedAt: action.now } : tool,
                  ),
                },
        },
        permanent: [{ kind: 'notice', level: action.level, text: action.text }],
      };
    }
  }
};
