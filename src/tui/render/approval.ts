// A call that waits for approval: the request in full, written once to the scrollback, and the
// choice in the live region. The request shows every argument as it will run: text comes from the
// model, and each character a terminal would hide or show as something else is written as its
// code point, never removed, so what the operator reads is what runs. Nothing is cut short; long
// lines wrap. A wrapped row must never pass for a line of its own, since a line break separates two
// commands: each line of a body starts with a marker, and only the rows that continue it have none.
// A field's value keeps to its rows, its line feeds written as code points.

import wrapAnsi from 'wrap-ansi';
import type { ApprovalRequest } from '../../agent/approvals.ts';
import { mcpServerOf } from '../../mcp/config.ts';
import { reviewText } from '../../sanitize/display.ts';
import { resolvePath } from '../../tools/paths.ts';
import type { SandboxProfile } from '../../tools/policy.ts';
import {
  type ApprovalPanel,
  type ChangeLine,
  CONTENT_PREVIEW_LINES,
  isCommandTool,
  writtenChange,
  writtenContent,
} from '../approval.ts';
import { type Capabilities, paint, paintMulti, SGR, type SgrToken } from '../term.ts';
import { frameWidth, padFrame } from './frame.ts';
import { inputCursor, renderInput } from './input.ts';
import { truncateToWidth, visualWidth } from './width.ts';

const LABEL_WIDTH = 11;
const BODY_INDENT = '    ';

// The code points of hidden characters stand out in yellow. Inside a line painted in another tone,
// that tone starts again after each of them.
const shown = (text: string, caps: Capabilities, tone?: SgrToken): string =>
  reviewText(
    text,
    (code) =>
      `${paint(caps, 'warn', code)}${tone === undefined || caps.color === 'none' ? '' : SGR[tone]}`,
  );

// Whitespace of the request is kept as it is: it is part of what runs.
const wrap = (text: string, width: number, trim = false): string[] =>
  wrapAnsi(text, Math.max(1, width), { hard: true, trim }).split('\n');

// Text of the interface, wrapped to the frame behind an indent.
const paragraph = (text: string, caps: Capabilities, indent = 0, tone?: SgrToken): string[] =>
  wrap(text, frameWidth(caps) - indent, true).map((line) =>
    padFrame(`${' '.repeat(indent)}${tone === undefined ? line : paint(caps, tone, line)}`),
  );

// A field of the request: its label, then its value, wrapped under itself. The label may be an
// argument's name, which comes from the model: one too wide for the column gets a row of its own.
const fieldRows = (label: string, value: string, caps: Capabilities): string[] => {
  const width = frameWidth(caps) - LABEL_WIDTH;
  const name = reviewText(label).replace(/\n/g, '<U+000A>');
  const fits = visualWidth(name) < LABEL_WIDTH;
  const head = fits
    ? []
    : wrap(name, frameWidth(caps)).map((line) => padFrame(paint(caps, 'secondary', line)));
  const rows = wrap(shown(value, caps).replace(/\n/g, paint(caps, 'warn', '<U+000A>')), width).map(
    (line, i) =>
      padFrame(
        `${i === 0 && fits ? paint(caps, 'secondary', name.padEnd(LABEL_WIDTH)) : ' '.repeat(LABEL_WIDTH)}${line}`,
      ),
  );
  return [...head, ...rows];
};

// Lines of the body, each behind its marker, which must not be blank; the rows that continue a
// wrapped line are indented under it, without one.
const bodyRows = (
  text: string,
  caps: Capabilities,
  marker: (index: number) => string,
  tone?: SgrToken,
): string[] => {
  const width = frameWidth(caps) - BODY_INDENT.length - 2;
  return shown(text, caps, tone)
    .split('\n')
    .flatMap((line, index) =>
      wrap(line, width).map((part, i) => {
        const lead = i === 0 ? marker(index) : '  ';
        const row = `${BODY_INDENT}${lead}${part}`;
        return padFrame(tone === undefined ? row : paint(caps, tone, row));
      }),
    );
};

const display = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value);

const otherFields = (
  input: Record<string, unknown>,
  except: readonly string[],
  caps: Capabilities,
): string[] =>
  Object.entries(input)
    .filter(([key]) => !except.includes(key))
    .flatMap(([key, value]) => fieldRows(key, display(value), caps));

const sandboxFact = (request: ApprovalRequest, sandbox: SandboxProfile | null): string =>
  sandbox === null
    ? 'none: the call runs on this machine with your access'
    : request.tool.runsOnHost
      ? `${sandbox}, but this tool runs outside it`
      : sandbox;

// The file a change goes to, when the write reaches another one than the path names.
const writesTo = (request: ApprovalRequest, cwd: string, caps: Capabilities): string[] => {
  const path = request.call.input.path;
  const target = request.targets[0];
  if (typeof path !== 'string' || target === undefined) return [];
  return target === resolvePath(path, cwd) ? [] : fieldRows('Writes to', target, caps);
};

const editRows = (edits: unknown, caps: Capabilities): string[] => {
  if (!Array.isArray(edits)) return fieldRows('edits', display(edits), caps);
  return edits.flatMap((edit: unknown, index) => {
    const head = `Edit ${index + 1} of ${edits.length}`;
    if (edit === null || typeof edit !== 'object') {
      return [
        '',
        padFrame(paint(caps, 'secondary', head)),
        ...fieldRows('edit', display(edit), caps),
      ];
    }
    const {
      old_string: before,
      new_string: after,
      replace_all: all,
    } = edit as Record<string, unknown>;
    const rows = [
      '',
      padFrame(paint(caps, 'secondary', all === true ? `${head}, every occurrence` : head)),
    ];
    rows.push(...bodyRows(display(before ?? ''), caps, () => '- ', 'error'));
    rows.push(...bodyRows(display(after ?? ''), caps, () => '+ ', 'success'));
    return rows;
  });
};

// The lines of a write_file change. Unchanged lines carry a marker too, so that a wrapped row
// never passes for a line of the file.
const changeRows = (lines: readonly ChangeLine[], caps: Capabilities): string[] => {
  const rows: string[] = [];
  // Lines added one after another are wrapped together, as one body: the content of a new file is
  // all of them.
  let added: string[] = [];
  const flush = (): void => {
    if (added.length > 0) rows.push(...bodyRows(added.join('\n'), caps, () => '+ ', 'success'));
    added = [];
  };
  for (const line of lines) {
    if (line.type === 'add') {
      added.push(line.text);
      continue;
    }
    flush();
    if (line.type === 'hunk') {
      rows.push(padFrame(paint(caps, 'secondary', `${BODY_INDENT}${line.text}`)));
    } else if (line.type === 'del') {
      rows.push(...bodyRows(line.text, caps, () => '- ', 'error'));
    } else {
      rows.push(...bodyRows(line.text, caps, () => (caps.unicode ? '│ ' : '| ')));
    }
  }
  flush();
  return rows;
};

const requestBody = (request: ApprovalRequest, cwd: string, caps: Capabilities): string[] => {
  const input = request.call.input;
  const name = request.tool.name;
  if (isCommandTool(name)) {
    const dir = typeof input.cwd === 'string' ? resolvePath(input.cwd, cwd) : cwd;
    return [
      ...fieldRows('Directory', dir, caps),
      ...otherFields(input, ['command', 'cwd'], caps),
      '',
      // As a shell prompts for the lines that follow the first.
      ...bodyRows(display(input.command ?? ''), caps, (i) => (i === 0 ? '$ ' : '> ')),
    ];
  }
  if (name === 'edit_file') {
    return [
      ...fieldRows('File', display(input.path ?? ''), caps),
      ...writesTo(request, cwd, caps),
      ...otherFields(input, ['path', 'edits'], caps),
      ...editRows(input.edits, caps),
    ];
  }
  const content = writtenContent(request);
  const change = writtenChange(request);
  if (content !== null && change !== null) {
    const lines = content.split('\n').length;
    const rows = [
      ...fieldRows('File', display(input.path ?? ''), caps),
      ...writesTo(request, cwd, caps),
      ...fieldRows(
        'Size',
        `${Buffer.byteLength(content, 'utf8')} bytes, ${lines} ${lines === 1 ? 'line' : 'lines'}`,
        caps,
      ),
      ...(change.summary === null ? [] : fieldRows('Change', change.summary, caps)),
      ...otherFields(input, ['path', 'content'], caps),
      ...(change.lines.length === 0 ? [] : ['']),
      ...changeRows(change.lines.slice(0, CONTENT_PREVIEW_LINES), caps),
    ];
    if (change.lines.length > CONTENT_PREVIEW_LINES) {
      const more = change.lines.length - CONTENT_PREVIEW_LINES;
      rows.push(
        padFrame(
          paint(
            caps,
            'secondary',
            `${BODY_INDENT}${more} more ${more === 1 ? 'line' : 'lines'}${change.diff ? ' of the diff' : ''}: press v to show them`,
          ),
        ),
      );
    }
    return rows;
  }
  const server = mcpServerOf(name);
  if (server !== null) {
    return [
      ...fieldRows('Server', server, caps),
      ...fieldRows('Effect', request.tool.effect, caps),
      '',
      ...bodyRows(JSON.stringify(input, null, 2), caps, () => (caps.unicode ? '│ ' : '| ')),
    ];
  }
  const fields = otherFields(input, [], caps);
  return fields.length === 0 ? fieldRows('Arguments', 'none', caps) : fields;
};

// What the files of the call that deserve a look are: a write to one is left out of an approval of
// the whole project, and what a read of credentials reaches goes to the model.
const ATTENTION_NOTES: Readonly<Record<ApprovalRequest['tool']['effect'], string>> = {
  write: '. An approval of every file change in the project does not cover it.',
  read: '. What the call reads goes to the model and its provider.',
  exec: '',
};

const attentionRows = (request: ApprovalRequest, caps: Capabilities): string[] =>
  request.attention.flatMap(({ path, what }) =>
    fieldRows('Attention', `${path}: ${what}${ATTENTION_NOTES[request.tool.effect]}`, caps),
  );

export const approvalRequestLines = (
  request: ApprovalRequest,
  cwd: string,
  sandbox: SandboxProfile | null,
  caps: Capabilities,
): string[] => [
  '',
  padFrame(
    `${paintMulti(caps, ['warn', 'bold'], 'Permission required')}${paint(caps, 'secondary', ` · ${shown(request.tool.name, caps)}`)}`,
  ),
  ...fieldRows('Sandbox', sandboxFact(request, sandbox), caps),
  ...attentionRows(request, caps),
  ...requestBody(request, cwd, caps),
];

// The lines of the write_file change the request left out.
export const approvalContentLines = (request: ApprovalRequest, caps: Capabilities): string[] => {
  const change = writtenChange(request);
  if (change === null) return [];
  return [
    '',
    padFrame(
      paint(
        caps,
        'secondary',
        change.diff
          ? 'The rest of the diff:'
          : `The rest of the content, from line ${CONTENT_PREVIEW_LINES + 1}:`,
      ),
    ),
    ...changeRows(change.lines.slice(CONTENT_PREVIEW_LINES), caps),
  ];
};

// One row naming what the call does, cut to the frame: the request above has it in full.
const summary = (request: ApprovalRequest, caps: Capabilities): string => {
  const input = request.call.input;
  const text = isCommandTool(request.tool.name)
    ? `$ ${display(input.command ?? '')}`
    : typeof input.path === 'string'
      ? `${request.tool.name} ${input.path}`
      : request.tool.name;
  const flat = reviewText(text).replace(/\n/g, ' ');
  const width = frameWidth(caps) - BODY_INDENT.length;
  const cut = visualWidth(flat) > width ? `${truncateToWidth(flat, width - 1)}…` : flat;
  return padFrame(`${BODY_INDENT}${cut}`);
};

const question = (request: ApprovalRequest): string =>
  isCommandTool(request.tool.name)
    ? 'Run this command?'
    : request.tool.effect === 'write'
      ? 'Make this change?'
      : request.tool.effect === 'read'
        ? 'Allow this read?'
        : 'Make this call?';

export interface PanelRows {
  rows: string[];
  // Where the cursor goes, as an index of `rows` and a column.
  cursor: { row: number; col: number };
}

// The live region while a call waits: it takes the place of the input box and the footer. Its
// rule and title are yellow when the call runs on the host, blue in a sandbox.
export const approvalPanelRows = (
  panel: ApprovalPanel,
  caps: Capabilities,
  now: number,
): PanelRows => {
  const anchor: SgrToken = panel.sandbox === null ? 'warn' : 'accent';
  const rows = [
    paint(caps, anchor, (caps.unicode ? '─' : '-').repeat(Math.max(8, caps.cols))),
    ...wrap('Permission required', frameWidth(caps)).map((line) =>
      padFrame(paintMulti(caps, [anchor, 'bold'], line)),
    ),
    ...paragraph('The agent asks to make the call shown in full above.', caps, 0, 'secondary'),
    '',
    summary(panel.request, caps),
    '',
  ];
  if (panel.reason !== null) {
    rows.push(...paragraph('Why do you deny it? The agent reads your reason.', caps));
    const top = rows.length;
    rows.push(
      ...renderInput(panel.reason, caps),
      '',
      ...paragraph('Enter to deny · Esc to go back', caps, 0, 'secondary'),
    );
    const cursor = inputCursor(panel.reason, caps);
    return { rows, cursor: { row: top + cursor.row, col: cursor.col } };
  }
  rows.push(...paragraph(question(panel.request), caps));
  let cursorRow = rows.length;
  // An option's label and note wrap under the label, past the cursor and the key.
  const indent = 5;
  panel.options.forEach((option, index) => {
    const selected = index === panel.selected;
    if (selected) cursorRow = rows.length;
    const lead = `${selected ? paint(caps, anchor, '>') : ' '} ${paint(caps, 'secondary', `${index + 1}.`)} `;
    wrap(option.label, frameWidth(caps) - indent, true).forEach((line, i) => {
      const label = selected ? paint(caps, anchor, line) : line;
      rows.push(padFrame(`${i === 0 ? lead : ' '.repeat(indent)}${label}`));
    });
    if (option.note !== undefined) rows.push(...paragraph(option.note, caps, indent, 'secondary'));
  });
  const hints =
    now < panel.armedAt
      ? ['Keys are ignored until the keyboard is idle']
      : [
          `↑↓ or 1-${panel.options.length} to select`,
          'Enter to confirm',
          ...(panel.hiddenLines > 0
            ? [
                `v to show the whole ${writtenChange(panel.request)?.diff === true ? 'diff' : 'content'}`,
              ]
            : []),
          'Esc to deny',
          'Ctrl+C to interrupt',
        ];
  rows.push('', ...paragraph(hints.join(' · '), caps, 0, 'secondary'));
  return { rows, cursor: { row: cursorRow, col: 2 } };
};
