import type { BackgroundWork } from '../agent/events.ts';
import { formatTokens } from '../format.ts';
import { stripAnsi } from '../sanitize/ansi.ts';
import { approvalPanelRows } from './render/approval.ts';
import { shortenCwd } from './render/cwd.ts';
import { formatChipDuration } from './render/duration.ts';
import { padFrame } from './render/frame.ts';
import { subContentConnector } from './render/glyphs.ts';
import { inputCursor, renderInput } from './render/input.ts';
import { renderMarkdown } from './render/markdown.ts';
import { renderShimmer } from './render/shimmer.ts';
import { renderSlashPopover } from './render/slash-popover.ts';
import { truncateToWidth, visualWidth } from './render/width.ts';
import type { ScreenFrame } from './screen.ts';
import type { TuiState, TurnState } from './state.ts';
import { type Capabilities, paint } from './term.ts';
import { oneLine, subjectWidth, toolSubject, toolVerb } from './tool-labels.ts';

const FOOTER_MARGIN = 2;
const MIN_FOOTER_GAP = 2;
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const ASCII_SPINNER_FRAMES = ['|', '/', '-', '\\'];
const SPINNER_FRAME_MS = 80;

export const spinner = (caps: Capabilities, now: number): string => {
  const frames = caps.unicode ? SPINNER_FRAMES : ASCII_SPINNER_FRAMES;
  return frames[Math.floor(now / SPINNER_FRAME_MS) % frames.length] ?? '*';
};

const rule = (caps: Capabilities): string =>
  paint(caps, 'secondary', (caps.unicode ? '─' : '-').repeat(Math.max(0, caps.cols)));

// The pending block is redrawn on every animation frame while its text changes far less often,
// so the last rendering is reused until the text or the terminal changes.
let pendingCache: { text: string; cols: number; color: string; lines: string[] } | null = null;

const renderPending = (text: string, caps: Capabilities): string[] => {
  const cached = pendingCache;
  if (
    cached !== null &&
    cached.text === text &&
    cached.cols === caps.cols &&
    cached.color === caps.color
  ) {
    return cached.lines;
  }
  const lines = renderMarkdown(text, caps).map(padFrame);
  pendingCache = { text, cols: caps.cols, color: caps.color, lines };
  return lines;
};

const compactingChip = (since: number, caps: Capabilities, now: number): string =>
  `${paint(caps, 'accent', spinner(caps, now))} ${renderShimmer('Compacting context…', caps, now, 'secondary')} ${paint(caps, 'secondary', `(${formatChipDuration(now - since)})`)}`;

const phaseChip = (state: TuiState, turn: TurnState, caps: Capabilities, now: number): string => {
  if (state.compacting !== null) return compactingChip(state.compacting.since, caps, now);
  const elapsed = formatChipDuration(now - turn.startedAt);
  let label: string;
  if (turn.interrupting) label = 'Interrupting…';
  else if (state.approval !== null) label = 'Waiting for approval…';
  else if (turn.tools.length > 0) label = 'Working…';
  else if (turn.thinkingSince !== null) label = 'Thinking…';
  else if (turn.pendingText.length > 0 || turn.outputChars > 0) label = 'Writing…';
  else label = 'Waiting for the model…';
  const details = [elapsed];
  if (turn.interrupting) details.push('ctrl+c to exit');
  if (turn.outputChars > 0)
    details.push(`↓ ~${formatTokens(Math.ceil(turn.outputChars / 4))} tokens`);
  return `${paint(caps, 'accent', spinner(caps, now))} ${renderShimmer(label, caps, now, 'secondary')} ${paint(caps, 'secondary', `(${details.join(' · ')})`)}`;
};

const turnRows = (state: TuiState, turn: TurnState, caps: Capabilities, now: number): string[] => {
  const rows: string[] = [];
  if (turn.pendingText.trim().length > 0) {
    rows.push('', ...renderPending(turn.pendingText, caps));
  }
  for (const tool of turn.tools) {
    const subject = toolSubject(tool.name, tool.args, subjectWidth(caps));
    // A call waiting for approval has not started: it shows as waiting, with no time running.
    if (state.approval?.request.call.id === tool.id) {
      rows.push(
        '',
        `${paint(caps, 'warn', '?')} ${oneLine(tool.name, 64)} ${subject}${paint(caps, 'secondary', '  [waiting for approval]')}`,
      );
      continue;
    }
    const elapsed = paint(caps, 'secondary', `  [${formatChipDuration(now - tool.startedAt)}]`);
    rows.push(
      '',
      `${paint(caps, 'accent', spinner(caps, now))} ${toolVerb(tool.name, 'running')} ${subject}${elapsed}`,
    );
  }
  rows.push('', padFrame(phaseChip(state, turn, caps, now)));
  return rows;
};

// One entry per subagent running in the background, with a turn or without one.
const subagentRows = (state: TuiState, caps: Capabilities, now: number): string[] => {
  const rows: string[] = [];
  for (const subagent of state.subagents) {
    const elapsed = paint(caps, 'secondary', `  [${formatChipDuration(now - subagent.startedAt)}]`);
    rows.push(
      '',
      `${paint(caps, 'accent', spinner(caps, now))} Subagent ${oneLine(subagent.title, subjectWidth(caps))}${elapsed}`,
    );
    if (subagent.progress !== undefined) {
      const inner = subagent.progress.tool;
      const doing = `${toolVerb(inner.name, 'running')} ${toolSubject(inner.name, inner.args, subjectWidth(caps))}`;
      rows.push(
        padFrame(
          paint(
            caps,
            'secondary',
            `${subContentConnector(caps)}step ${subagent.progress.step} · ${doing}`,
          ),
        ),
      );
    }
  }
  return rows;
};

const contextLabel = (state: TuiState, caps: Capabilities): string | null => {
  const { contextTokens, contextWindow } = state.status;
  if (contextTokens === null || contextWindow <= 0) return null;
  const percent = Math.min(100, Math.round((contextTokens / contextWindow) * 100));
  const tone = percent >= 95 ? 'error' : percent >= 80 ? 'warn' : 'secondary';
  return paint(caps, tone, `ctx ${percent}%`);
};

// Background work running now: jobs, then subagents, with those waiting for a slot after a `+`.
const backgroundParts = (work: BackgroundWork): string[] => {
  const parts: string[] = [];
  if (work.jobs > 0) parts.push(`${work.jobs} ${work.jobs === 1 ? 'job' : 'jobs'}`);
  if (work.queuedSubagents > 0) {
    parts.push(`${work.subagents}+${work.queuedSubagents} subagents`);
  } else if (work.subagents > 0) {
    parts.push(`${work.subagents} ${work.subagents === 1 ? 'subagent' : 'subagents'}`);
  }
  return parts;
};

const footerRow = (state: TuiState, caps: Capabilities): string => {
  const sep = paint(caps, 'secondary', ' · ');
  const work = state.status.background;
  let left: string;
  if (state.exitArmedAt !== null) {
    const discards = state.exitDiscards;
    left = paint(
      caps,
      'warn',
      discards === 0
        ? 'Press Ctrl+C again to exit'
        : discards < 0
          ? "Press Ctrl+C again to exit and discard the sandbox's changes"
          : `Press Ctrl+C again to exit and discard ${discards} ${discards === 1 ? 'change' : 'changes'}`,
    );
  } else {
    const { mode: current, approvals } = state.status;
    const execution =
      current === 'auto'
        ? paint(caps, 'warn', 'auto mode on')
        : current === 'readonly'
          ? paint(caps, 'accent', 'readonly mode on')
          : approvals === 0
            ? paint(caps, 'accentDark', 'ask mode on')
            : `${paint(caps, 'accentDark', 'ask mode on')}${sep}${paint(caps, 'secondary', `${approvals} ${approvals === 1 ? 'approval' : 'approvals'}`)}`;
    const mode =
      state.status.sandbox === undefined
        ? execution
        : `${execution}${sep}${paint(caps, 'success', `${state.status.sandbox} sandbox`)}`;
    // While a task runs, the interrupt hint takes the place of the mode hint so it stays visible
    // in narrow terminals. With no task running, Esc cancels the subagents, if any.
    left =
      state.turn !== null
        ? `${mode}${sep}${paint(caps, 'secondary', 'esc to interrupt')}`
        : work.subagents + work.queuedSubagents > 0
          ? `${mode}${sep}${paint(caps, 'secondary', 'esc to cancel subagents')}`
          : `${mode}${paint(caps, 'secondary', ' (shift+tab to change)')}`;
  }
  // Right-side parts in order of importance; the least important are dropped first when the
  // row is too narrow, and the first part left is shortened last. Background work comes first:
  // it is what runs now, while no row of the live region shows a job.
  const totals = state.status.totals;
  const parts = [
    ...backgroundParts(work).map((text) => paint(caps, 'success', text)),
    ...[
      stripAnsi(state.status.model),
      ...(state.status.effort === undefined ? [] : [`effort ${state.status.effort}`]),
    ].map((text) => paint(caps, 'secondary', text)),
  ];
  const context = contextLabel(state, caps);
  if (context !== null) parts.push(context);
  if (totals.requests > 0) {
    const inputTokens = totals.input + totals.cacheRead + totals.cacheWrite;
    parts.push(
      paint(caps, 'secondary', `↑${formatTokens(inputTokens)} ↓${formatTokens(totals.output)}`),
    );
  }
  const available = caps.cols - FOOTER_MARGIN - visualWidth(left) - MIN_FOOTER_GAP;
  while (parts.length > 1 && visualWidth(parts.join(sep)) > available) parts.pop();
  let right = parts.join(sep);
  if (visualWidth(right) > available) {
    right = available > 1 ? `${truncateToWidth(right, available - 1)}…` : '';
  }
  const gap = caps.cols - FOOTER_MARGIN - visualWidth(left) - visualWidth(right);
  if (right.length === 0 || gap < MIN_FOOTER_GAP) {
    return padFrame(truncateToWidth(left, caps.cols - FOOTER_MARGIN));
  }
  return padFrame(`${left}${' '.repeat(gap)}${right}`);
};

// The live region: the turn in progress, the input box and the status rows. It is redrawn on
// every change, while finished content is written to the scrollback by the caller.
export const composeLive = (state: TuiState, caps: Capabilities, now: number): ScreenFrame => {
  const rows: string[] = subagentRows(state, caps, now);
  if (state.turn !== null) rows.push(...turnRows(state, state.turn, caps, now));
  else if (state.compacting !== null) {
    rows.push('', padFrame(compactingChip(state.compacting.since, caps, now)));
  }
  // A call waiting for approval takes the place of the input box and the footer, as it takes the
  // keys: the draft in the input box is kept for after.
  if (state.approval !== null) {
    rows.push('');
    const top = rows.length;
    const panel = approvalPanelRows(state.approval, caps, now);
    rows.push(...panel.rows);
    return { rows, cursor: { row: top + panel.cursor.row, col: panel.cursor.col } };
  }
  rows.push('', rule(caps));
  const inputTop = rows.length;
  rows.push(
    ...renderInput(
      state.input,
      caps,
      state.slash?.hint === undefined ? {} : { commandGhost: state.slash.hint },
    ),
  );
  rows.push(rule(caps));
  if (state.slash !== null && state.slash.items.length > 0) {
    rows.push(...renderSlashPopover(state.slash, caps).map(padFrame));
  }
  rows.push(footerRow(state, caps));
  const cwd = stripAnsi(shortenCwd(state.status.cwd, state.status.home, caps));
  rows.push(padFrame(paint(caps, 'secondary', cwd)));
  const cursor = inputCursor(state.input, caps);
  return { rows, cursor: { row: inputTop + cursor.row, col: cursor.col } };
};
