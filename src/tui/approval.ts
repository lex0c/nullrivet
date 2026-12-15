import type {
  ApprovalDecision,
  ApprovalRequest,
  ApprovalScope,
  SessionApproval,
} from '../agent/approvals.ts';
import { mcpServerOf } from '../mcp/config.ts';
import { reviewText } from '../sanitize/display.ts';
import { textDiff } from '../tools/line-diff.ts';
import type { SandboxProfile } from '../tools/policy.ts';
import type { UnreadableReason } from '../tools/types.ts';
import { MAX_REPLACED_BYTES } from '../tools/write-file.ts';
import { applyKey, emptyInput, type InputState } from './input-editor.ts';
import type { KeyEvent } from './keys.ts';

// The operator's answer to a call that waits for approval in ask mode. The request is written in
// full to the scrollback; this is the choice under it, in the live region. Keys answer only once
// the keyboard has been idle for a moment since the request opened, or since a key the request does
// not use: keys typed before it, held down as it opened, or typed among other text answer nothing.
// The selection starts on Deny, so Enter alone never approves.

export const ARM_QUIET_MS = 400;

// Lines of a write_file change shown with the request; `v` shows the others.
export const CONTENT_PREVIEW_LINES = 40;

export type ApprovalChoice =
  | { kind: 'once' }
  | { kind: 'keep'; scope: ApprovalScope }
  | { kind: 'deny' }
  | { kind: 'deny-with-reason' };

export interface ApprovalOption {
  choice: ApprovalChoice;
  label: string;
  // What the choice allows beyond what its label says.
  note?: string;
}

export interface ApprovalPanel {
  request: ApprovalRequest;
  // The sandbox the call runs in; null without one.
  sandbox: SandboxProfile | null;
  options: readonly ApprovalOption[];
  selected: number;
  // Keys count from this time. Every key before it, pasted text included, moves it further.
  armedAt: number;
  // The reason being written, once the operator chose to deny with one.
  reason: InputState | null;
  // Lines of the write_file change not shown yet.
  hiddenLines: number;
}

export interface PanelStep {
  panel: ApprovalPanel;
  decision?: ApprovalDecision;
  // The operator asked for the rest of the content.
  showContent?: true;
}

const COMMAND_TOOLS: ReadonlySet<string> = new Set(['bash', 'bash_background']);

export const isCommandTool = (name: string): boolean => COMMAND_TOOLS.has(name);

// The content of a write_file call, when its argument is a string.
export const writtenContent = (request: ApprovalRequest): string | null => {
  const content = request.call.input.content;
  return request.tool.name === 'write_file' && typeof content === 'string' ? content : null;
};

export interface ChangeLine {
  type: 'add' | 'del' | 'ctx' | 'hunk';
  text: string;
}

// What a write_file request shows of the change: the diff against the file it replaces, or the
// whole content, with why there is no diff.
export interface WrittenChange {
  // For the request's Change field; null when the file was not read.
  summary: string | null;
  diff: boolean;
  lines: readonly ChangeLine[];
}

const UNREADABLE: Readonly<Record<UnreadableReason, string>> = {
  binary: 'the file it replaces is binary',
  not_text: 'the file it replaces is not UTF-8 text',
  too_large: `the file it replaces is larger than ${MAX_REPLACED_BYTES / 1024 / 1024} MiB`,
  not_a_file: 'the path is not a regular file',
  unreadable: 'the file it replaces could not be read',
};

const plural = (count: number, word: string): string =>
  `${count} ${count === 1 ? word : `${word}s`}`;

const contentChange = (content: string, summary: string | null): WrittenChange => ({
  summary,
  diff: false,
  lines: content.split('\n').map((text) => ({ type: 'add', text })),
});

const changeOf = (request: ApprovalRequest, content: string): WrittenChange => {
  const replaced = request.replaced;
  if (replaced === undefined) return contentChange(content, null);
  if (replaced.kind === 'absent') return contentChange(content, 'a new file');
  if (replaced.kind === 'credentials') {
    return contentChange(
      content,
      'no diff: the file it replaces holds credentials, which are not shown; the whole content follows',
    );
  }
  if (replaced.kind === 'unreadable') {
    return contentChange(
      content,
      `no diff: ${UNREADABLE[replaced.reason]}; the whole content follows`,
    );
  }
  const diff = textDiff(replaced.text, content);
  if (diff === null) {
    return contentChange(
      content,
      'no diff: the change is too large to compare; the whole content follows',
    );
  }
  const ending =
    diff.finalNewline === 'added'
      ? '; the last line gains a line break'
      : diff.finalNewline === 'removed'
        ? '; the last line loses its line break'
        : '';
  if (diff.hunks.length === 0) {
    return {
      summary:
        ending === '' ? 'none: the content is the same as the file' : `no line changes${ending}`,
      diff: true,
      lines: [],
    };
  }
  return {
    summary: `${plural(diff.removed, 'line')} removed, ${plural(diff.added, 'line')} added, against the file as it is now${ending}`,
    diff: true,
    lines: diff.hunks.flatMap((hunk) => [
      {
        type: 'hunk' as const,
        text: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      },
      ...hunk.lines,
    ]),
  };
};

// Computed once per request: the request is written to the scrollback and the panel shows it.
const changes = new WeakMap<ApprovalRequest, WrittenChange>();

// The change of a write_file call; null for any other call.
export const writtenChange = (request: ApprovalRequest): WrittenChange | null => {
  const content = writtenContent(request);
  if (content === null) return null;
  let change = changes.get(request);
  if (change === undefined) {
    change = changeOf(request, content);
    changes.set(request, change);
  }
  return change;
};

const STILL_ASKED =
  "Changes inside .git, and to files that run by themselves, such as git hooks, CI workflows and coding agents' settings and instructions, still ask.";

const projectNote = (sandbox: SandboxProfile | null, root: string): string => {
  switch (sandbox) {
    case null:
      return `Changes will be written directly to the host filesystem. Scope: ${root}. This permission lasts until the session ends. With a command allowed for the session, the agent can then run code it wrote without asking. ${STILL_ASKED}`;
    case 'workspace':
      return `Changes remain isolated in the workspace overlay. Applying them to the host requires separate confirmation. ${STILL_ASKED}`;
    case 'security':
      return `Changes remain in the sandbox's memory and are discarded when the session ends. ${STILL_ASKED}`;
    case 'inspect':
      return 'The inspect sandbox keeps the project read-only: changes to it fail.';
  }
};

const keepOption = (
  scope: ApprovalScope,
  request: ApprovalRequest,
  sandbox: SandboxProfile | null,
): ApprovalOption => {
  const name = request.tool.name;
  const choice: ApprovalChoice = { kind: 'keep', scope };
  switch (scope) {
    case 'call':
      if (isCommandTool(name)) {
        return {
          choice,
          label: 'Allow this exact command for this session',
          note: "It runs again without asking, with the project's code as it is then.",
        };
      }
      return {
        choice,
        label:
          mcpServerOf(name) === null
            ? 'Allow calls with these exact arguments for this session'
            : 'Allow this exact call for this session',
      };
    case 'file':
      return { choice, label: 'Allow edits and overwrites of this file for this session' };
    case 'project':
      return {
        choice,
        label: 'Allow all file changes in this project for this session',
        note: projectNote(sandbox, request.root),
      };
    case 'tool':
      return { choice, label: `Allow every ${name} call for this session` };
  }
};

export const approvalOptions = (
  request: ApprovalRequest,
  sandbox: SandboxProfile | null,
): ApprovalOption[] => [
  { choice: { kind: 'once' }, label: 'Allow once' },
  ...request.scopes.map((scope) => keepOption(scope, request, sandbox)),
  { choice: { kind: 'deny-with-reason' }, label: 'Deny and give a reason' },
  { choice: { kind: 'deny' }, label: 'Deny' },
];

export const openApproval = (
  request: ApprovalRequest,
  sandbox: SandboxProfile | null,
  now: number,
): ApprovalPanel => {
  const options = approvalOptions(request, sandbox);
  const lines = writtenChange(request)?.lines.length ?? 0;
  return {
    request,
    sandbox,
    options,
    selected: options.length - 1,
    armedAt: now + ARM_QUIET_MS,
    reason: null,
    hiddenLines: Math.max(0, lines - CONTENT_PREVIEW_LINES),
  };
};

const choose = (panel: ApprovalPanel, index: number): PanelStep => {
  const option = panel.options[index];
  if (option === undefined) return { panel };
  switch (option.choice.kind) {
    case 'once':
      return { panel, decision: { allow: true } };
    case 'keep':
      return { panel, decision: { allow: true, remember: option.choice.scope } };
    case 'deny':
      return { panel, decision: { allow: false } };
    case 'deny-with-reason':
      return { panel: { ...panel, selected: index, reason: emptyInput() } };
  }
};

const reasonKey = (panel: ApprovalPanel, reason: InputState, key: KeyEvent): PanelStep => {
  if (key.kind === 'key' && key.name === 'escape') return { panel: { ...panel, reason: null } };
  if (key.kind === 'key' && key.name === 'enter' && !key.shift && !key.alt) {
    const text = reason.value.trim();
    return {
      panel,
      decision: text.length === 0 ? { allow: false } : { allow: false, feedback: text },
    };
  }
  const next = applyKey(reason, key).next;
  return next === reason ? { panel } : { panel: { ...panel, reason: next } };
};

// A key the request does not use means the keys are meant for something else, as when the operator
// goes on typing the next prompt: the selection goes back to Deny and the wait for an idle keyboard
// starts again, so a digit or an Enter typed among other keys answers nothing.
const disarm = (panel: ApprovalPanel, now: number): PanelStep => ({
  panel: { ...panel, selected: panel.options.length - 1, armedAt: now + ARM_QUIET_MS },
});

// Only Enter and Esc answer: a digit selects its option, as the arrows do, and Enter confirms the
// selection. Ctrl+C never reaches here: it interrupts the task, which withdraws the request.
export const approvalKey = (panel: ApprovalPanel, key: KeyEvent, now: number): PanelStep => {
  if (panel.reason !== null) return reasonKey(panel, panel.reason, key);
  if (now < panel.armedAt) return { panel: { ...panel, armedAt: now + ARM_QUIET_MS } };
  if (key.kind === 'paste' || key.ctrl || key.alt) return disarm(panel, now);
  if (key.kind === 'char') {
    const index = /^[1-9]$/.test(key.char) ? Number(key.char) - 1 : -1;
    if (index >= 0 && index < panel.options.length) {
      return { panel: { ...panel, selected: index } };
    }
    if (key.char === 'v' && panel.hiddenLines > 0) {
      return { panel: { ...panel, hiddenLines: 0 }, showContent: true };
    }
    return disarm(panel, now);
  }
  const last = panel.options.length - 1;
  switch (key.name) {
    case 'up':
      return { panel: { ...panel, selected: Math.max(0, panel.selected - 1) } };
    case 'down':
      return { panel: { ...panel, selected: Math.min(last, panel.selected + 1) } };
    case 'enter':
      return key.shift ? disarm(panel, now) : choose(panel, panel.selected);
    case 'escape':
      return { panel, decision: { allow: false } };
    default:
      return disarm(panel, now);
  }
};

// What the operator answered, for the scrollback.
export const describeAnswer = (decision: ApprovalDecision): string => {
  if (!decision.allow) {
    return decision.feedback === undefined ? 'Denied.' : `Denied: ${decision.feedback}`;
  }
  return decision.remember === undefined
    ? 'Allowed once.'
    : 'Allowed. The approval is kept for the session if the call is cleared to run.';
};

// An approval kept for the session, once its call is cleared to run. A path is kept to one line.
export const describeKept = (approval: SessionApproval): string => {
  const path = reviewText(approval.subject).replace(/\n/g, '<U+000A>');
  switch (approval.scope) {
    case 'call':
      return isCommandTool(approval.tool)
        ? `This exact ${approval.tool} command is allowed for the rest of the session.`
        : `${approval.tool} calls with these exact arguments are allowed for the rest of the session.`;
    case 'file':
      return `Edits and overwrites of ${path} are allowed for the rest of the session.`;
    case 'project':
      return `File changes in ${path} are allowed for the rest of the session, except inside .git directories and to files that run by themselves, such as git hooks.`;
    case 'tool':
      return `Every ${approval.tool} call is allowed for the rest of the session.`;
  }
};
