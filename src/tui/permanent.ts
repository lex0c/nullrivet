import wrapAnsi from 'wrap-ansi';
import { formatApplyReport, formatChanges, type Paint } from '../sandbox/changeset/summary.ts';
import { stripAnsi } from '../sanitize/ansi.ts';
import { terminalText } from '../sanitize/display.ts';
import { readFileDiff } from '../tools/line-diff.ts';
import { approvalContentLines, approvalRequestLines } from './render/approval.ts';
import { shortenCwd } from './render/cwd.ts';
import { diffCounts, diffRows } from './render/diff.ts';
import { formatChipDuration, formatCoarseDuration } from './render/duration.ts';
import { frameWidth, padFrame } from './render/frame.ts';
import { subContentConnector } from './render/glyphs.ts';
import { displayText } from './render/input.ts';
import { renderMarkdown } from './render/markdown.ts';
import { visualWidth } from './render/width.ts';
import { wrapInputLine } from './render/wrap.ts';
import type { PermanentItem } from './state.ts';
import { type Capabilities, paint, reverse } from './term.ts';
import { exitLabel, failureSummary, subjectWidth, toolSubject, toolVerb } from './tool-labels.ts';

const TOOL_DONE_GLYPH = '●';

const PROMPT_WIDTH = 2;

const turnEndLine = (
  item: Extract<PermanentItem, { kind: 'turn-end' }>,
  caps: Capabilities,
): string => {
  const elapsed = formatCoarseDuration(item.durationMs);
  const detail = item.message === undefined ? '' : `: ${terminalText(item.message)}`;
  switch (item.reason) {
    case 'done':
      return paint(caps, 'secondary', `Worked for ${elapsed}`);
    case 'aborted':
      return paint(caps, 'warn', `Interrupted after ${elapsed}`);
    case 'budget':
      return paint(caps, 'warn', `Stopped after ${elapsed}${detail}`);
    // The failure itself was already shown by the error event that precedes the end of the turn.
    case 'error':
      return paint(caps, 'error', `Failed after ${elapsed}`);
  }
};

const toolLines = (
  item: Extract<PermanentItem, { kind: 'tool' }>,
  caps: Capabilities,
): string[] => {
  const diff = item.isError ? null : readFileDiff(item.meta);
  const counts = diff === null ? '' : diffCounts(diff, caps);
  // A failed call says why under its head.
  const ended = item.isError ? null : exitLabel(item.meta);
  const exit = ended === null ? '' : paint(caps, 'warn', `  ${ended}`);
  // The counts and the exit take their room from the subject, down to its minimum width.
  const subject = toolSubject(
    item.name,
    item.args,
    Math.max(10, subjectWidth(caps) - stripAnsi(counts).length - stripAnsi(exit).length),
  );
  const head = `${TOOL_DONE_GLYPH} ${toolVerb(item.name, 'done')}${subject === '' ? '' : ` ${subject}`}`;
  const metric = paint(caps, 'secondary', `  [${formatChipDuration(item.durationMs)}]`);
  const lines = [
    '',
    `${paint(caps, item.isError ? 'error' : 'secondary', head)}${counts}${exit}${metric}`,
  ];
  if (diff !== null) lines.push(...diffRows(diff, caps));
  if (item.isError) {
    lines.push(
      padFrame(
        paint(
          caps,
          'error',
          `${subContentConnector(caps)}${failureSummary(item.content, item.meta, frameWidth(caps) - 3)}`,
        ),
      ),
    );
  }
  return lines;
};

const noticeLines = (
  item: Extract<PermanentItem, { kind: 'notice' }>,
  caps: Capabilities,
): string[] => {
  const label = item.level === 'info' ? '' : item.level === 'warning' ? 'warning: ' : 'error: ';
  const tone = item.level === 'info' ? 'secondary' : item.level === 'warning' ? 'warn' : 'error';
  // Wrapped here so continuation rows keep the margin instead of starting at column 0.
  const width = Math.max(10, frameWidth(caps) - label.length);
  const lines = terminalText(item.text)
    .split('\n')
    .flatMap((line) => wrapAnsi(line, width, { hard: true, trim: false }).split('\n'));
  return [
    '',
    ...lines.map((line, i) =>
      padFrame(paint(caps, tone, `${i === 0 ? label : ' '.repeat(label.length)}${line}`)),
    ),
  ];
};

// The summary of the changes, whose paths and lines are escaped already, wrapped to the frame.
const changesLines = (text: string, caps: Capabilities): string[] => {
  const width = Math.max(10, frameWidth(caps));
  return [
    '',
    ...text
      .trimEnd()
      .split('\n')
      .flatMap((line) => wrapAnsi(line, width, { hard: true, trim: false }).split('\n'))
      .map(padFrame),
  ];
};

const changesPaint = (caps: Capabilities): Paint => ({
  added: (text) => paint(caps, 'success', text),
  removed: (text) => paint(caps, 'error', text),
  attention: (text) => paint(caps, 'warn', text),
  dim: (text) => paint(caps, 'secondary', text),
});

// Lines written to the scrollback for an item. Content rows carry the frame margin; tool heads
// start at the margin column so their glyph hangs in the gutter.
export const formatPermanent = (item: PermanentItem, caps: Capabilities): string[] => {
  switch (item.kind) {
    case 'banner': {
      const identity = [
        terminalText(item.model),
        item.mode,
        ...(item.sandbox === undefined ? [] : [`${item.sandbox} sandbox`]),
        ...(item.effort === undefined ? [] : [`effort ${item.effort}`]),
      ].join(' · ');
      const lines = [
        `${paint(caps, 'bold', 'nullrivet')} ${paint(caps, 'secondary', `v${item.version}`)}`,
        paint(caps, 'secondary', identity),
        paint(caps, 'secondary', terminalText(shortenCwd(item.cwd, item.home, caps))),
      ];
      if (item.instructions > 0) {
        const files = item.instructions === 1 ? 'file' : 'files';
        lines.push(paint(caps, 'secondary', `AGENTS.md: ${item.instructions} ${files} loaded`));
      }
      lines.push(paint(caps, 'secondary', 'Type /help for commands.'));
      return lines.map(padFrame);
    }
    case 'user': {
      // Wrapped like the input box, so every physical row carries the highlighted bar.
      const innerWidth = Math.max(1, caps.cols - PROMPT_WIDTH);
      const rows = displayText(item.text)
        .split('\n')
        .flatMap((line, i) => {
          const chunks =
            line.length === 0 ? [{ start: 0, end: 0 }] : wrapInputLine(line, innerWidth);
          return chunks.map(
            (chunk, c) =>
              `${i === 0 && c === 0 ? '> ' : '  '}${line.slice(chunk.start, chunk.end)}`,
          );
        });
      return [
        '',
        ...rows.map((row) => reverse(row + ' '.repeat(Math.max(0, caps.cols - visualWidth(row))))),
      ];
    }
    case 'assistant':
      return ['', ...renderMarkdown(item.markdown, caps).map(padFrame)];
    case 'tool':
      return toolLines(item, caps);
    case 'turn-end':
      return ['', padFrame(turnEndLine(item, caps))];
    case 'notice':
      return noticeLines(item, caps);
    case 'changes':
      return changesLines(formatChanges(item.entries, changesPaint(caps)), caps);
    case 'applied':
      return changesLines(formatApplyReport(item.report, changesPaint(caps)), caps);
    case 'approval':
      return approvalRequestLines(item.request, item.cwd, item.sandbox, caps);
    case 'approval-content':
      return approvalContentLines(item.request, caps);
  }
};
