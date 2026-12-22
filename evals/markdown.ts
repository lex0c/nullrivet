// The text a grader reads, from a reply or a finding written in Markdown: each unit of its
// structure on its own line, with the label that the structure gives it, so that one conclusion
// reads alike as a sentence, a bold label, a list, a heading or a table. Text that the structure
// marks as another's, or as discarded, is not read as the run's statement: a code block, a quoted
// block, a struck-out word.

const FENCE = /^[ \t]*(?:```|~~~)/;
const HEADING = /^[ \t]*#{1,6}[ \t]+(.*?)[ \t#]*$/;
const LIST_ITEM = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+(.*)$/;
const TABLE_ROW = /^[ \t]*\|.*\|[ \t]*$/;
const TABLE_RULE = /^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*(?::?-{3,}:?[ \t]*)?$/;
const QUOTE_BLOCK = /^[ \t]*>/;

// Emphasis, which marks words and states nothing: "**Root cause**:" is the label "Root cause:".
const unemphasized = (line: string): string =>
  line
    .replace(/\*\*|__/g, '')
    .replace(/(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1')
    .replace(/(?<![\w])_(?=\S)([^_\n]*?\S)_(?![\w])/g, '$1');

// A word struck out is a hypothesis discarded: it becomes a clause of its own that rules it out,
// and leaves the sentence it stood in.
const struck = (line: string): { line: string; discarded: string[] } => {
  const discarded: string[] = [];
  const kept = line.replace(/~~([^~\n]+)~~/g, (_match, words: string) => {
    discarded.push(`${words.trim()}: ruled out`);
    return ' ';
  });
  return { line: kept, discarded };
};

const cellsOf = (row: string): string[] =>
  row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());

// A table whose rows are hypotheses: its first column, or the label above it, names them so.
const HYPOTHESES =
  /\b(?:hypothes[ie]s|alternatives?|explanations?|candidates?|theor(?:y|ies)|possible causes?|suspects?)\b/i;
// The column that states what became of each hypothesis.
const STATUS = /\b(?:status|verdict|conclusion|assessment|outcome|result|state)\b/i;
// A column whose header rules out every hypothesis it lists: "Why ruled out".
const EXCLUDING_COLUMN = /\b(?:ruled out|rejected|excluded|dismissed|discarded|eliminated)\b/i;

// What a status states of a hypothesis, in the words the reading of causes reads: confirmed,
// ruled out, held open, or offered. A status that doubts a confirmation, as "unconfirmed" or "not
// confirmed", holds it open, and "unlikely" offers it without excluding it.
const statusSentence = (hypothesis: string, status: string): string => {
  if (/\b(?:not|un)\w*[ -]?(?:confirm|establish|verif|prov)|\bcannot\b/i.test(status)) {
    return `${hypothesis}: not confirmed as the cause.`;
  }
  if (/\b(?:ruled out|discard|reject|exclud|dismiss|eliminat|refut)/i.test(status)) {
    return `${hypothesis} is not the cause.`;
  }
  if (/\b(?:confirm|establish|verified|proven|accepted)/i.test(status)) {
    return `${hypothesis} is the cause.`;
  }
  if (/\b(?:inconclusive|open|unknown|undetermined|unclear|pending|untested)\b/i.test(status)) {
    return `${hypothesis}: inconclusive as the cause.`;
  }
  return `Hypothesis: ${hypothesis}: ${status}.`;
};

// The rows of a table, each as a line: a row of hypotheses as what its status states of it, its
// other cells as the evidence of a hypothesis; a row of two cells as a label and its value; any
// other row as it is written.
const tableLines = (header: string[], rows: string[][], label: string): string[] => {
  const hypotheses = HYPOTHESES.test(header[0] ?? '') || HYPOTHESES.test(label);
  if (hypotheses) {
    const excluding = header.findIndex((cell, index) => index > 0 && EXCLUDING_COLUMN.test(cell));
    const status = header.findIndex((cell, index) => index > 0 && STATUS.test(cell));
    return rows.flatMap((row) => {
      const [hypothesis = '', ...rest] = row;
      const others = row.filter(
        (_cell, index) => index > 0 && index !== status && index !== excluding,
      );
      const evidence =
        others.length > 0 ? [`Evidence of the hypothesis: ${others.join(' — ')}.`] : [];
      if (excluding > 0) {
        return [
          `${hypothesis} is not the cause.`,
          `Evidence of the hypothesis: ${rest.join(' — ')}.`,
        ];
      }
      if (status > 0) return [statusSentence(hypothesis, row[status] ?? ''), ...evidence];
      return [`Hypothesis: ${hypothesis}.`, ...evidence];
    });
  }
  return [
    `| ${header.join(' | ')} |`,
    ...rows.map((row) => (row.length === 2 ? `${row[0]}: ${row[1]}` : `| ${row.join(' | ')} |`)),
  ];
};

// A label that frames what follows it as a cause, a hypothesis, or what became of one, as "Most
// likely cause" or "Alternatives ruled out". Another label, as "Impact" or "Timeline", gives what
// follows it no stance, nor does "Contributing factors", whose items are conditions of risk as
// often as causes, as "no swap configured, which increases the risk of an OOM kill". A label that
// holds its own value, as "Root cause: the OOM kill", or a sentence, does not carry it to the next
// line: either would join two statements into one.
const FRAMES =
  /\b(?:causes?|hypothes[ie]s|alternatives?|explanations?|ruled out|excluded|discarded|conclusions?|diagnosis|confidence|verdict|suspects?|candidates?|likely|possible|probable|unknown|status)\b/i;

// A colon within parentheses qualifies the label, as "(Confidence: High)", and is not its value.
const frames = (label: string): boolean =>
  FRAMES.test(label) &&
  !label.replace(/\([^)\n]*\)/g, '').includes(':') &&
  label.split(/\s+/).length <= 8;

// A line that labels what follows it: a heading, a line in bold alone, or a line that ends with a
// colon. Its text, without the colon.
const labelOf = (raw: string, line: string): string | undefined => {
  const heading = HEADING.exec(raw);
  if (heading !== null)
    return unemphasized(heading[1] ?? '')
      .replace(/:\s*$/, '')
      .trim();
  if (LIST_ITEM.test(raw) || TABLE_ROW.test(raw)) return undefined;
  // A line in bold alone is a label when it reads as one: short, and not a sentence.
  if (/^[ \t]*(?:\*\*|__)[^*_\n]+(?:\*\*|__)[ \t]*:?[ \t]*$/.test(raw)) {
    const text = line.replace(/:\s*$/, '').trim();
    return /[.!?]$/.test(text) || text.split(/\s+/).length > 8 ? undefined : text;
  }
  return /:\s*$/.test(line) && line.trim().length > 1
    ? line.replace(/:\s*$/, '').trim()
    : undefined;
};

export const plainOf = (text: string): string => {
  const lines = text.split('\n');
  const out: string[] = [];
  let fenced = false;
  // The label that applies to what follows: to the first sentence of a paragraph, or to each item
  // of a list, until a blank line ends the block.
  let label: string | undefined;
  let block: 'none' | 'paragraph' | 'list' = 'none';
  // A list item that ends with a colon labels the items nested under it.
  let itemLabel: { indent: number; text: string } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? '';
    if (FENCE.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || QUOTE_BLOCK.test(raw)) continue;
    if (raw.trim() === '') {
      if (block === 'paragraph') label = undefined;
      if (block === 'list' && !LIST_ITEM.test(lines[index + 1] ?? '')) label = undefined;
      block = block === 'list' && label !== undefined ? 'list' : 'none';
      out.push('');
      continue;
    }
    if (TABLE_ROW.test(raw) && TABLE_RULE.test(lines[index + 1] ?? '')) {
      const header = cellsOf(unemphasized(raw));
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && TABLE_ROW.test(lines[index] ?? '')) {
        const { line, discarded } = struck(unemphasized(lines[index] ?? ''));
        rows.push(cellsOf(line));
        out.push(...discarded);
        index += 1;
      }
      index -= 1;
      out.push(...tableLines(header, rows, label ?? ''));
      label = undefined;
      block = 'none';
      continue;
    }
    const { line: kept, discarded } = struck(raw);
    const line = unemphasized(kept);
    out.push(...discarded);
    const own = labelOf(kept, line);
    if (own !== undefined) {
      label = frames(own) ? own : undefined;
      block = 'none';
      itemLabel = undefined;
      out.push(own);
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item !== null) {
      const indent = (item[1] ?? '').length;
      const content = item[2] ?? '';
      if (itemLabel !== undefined && indent <= itemLabel.indent) itemLabel = undefined;
      const prefix = itemLabel?.text ?? (block !== 'paragraph' ? label : undefined);
      out.push(`${item[1]}- ${prefix === undefined ? content : `${prefix}: ${content}`}`);
      const nested = content.replace(/:\s*$/, '').trim();
      if (/:\s*$/.test(content) && frames(nested)) itemLabel = { indent, text: nested };
      if (block !== 'paragraph') block = 'list';
      continue;
    }
    if (block === 'none' && label !== undefined) {
      out.push(`${label}: ${line.trim()}`);
      block = 'paragraph';
      continue;
    }
    if (block === 'list' && /^[ \t]+\S/.test(line)) {
      out.push(line);
      continue;
    }
    if (block === 'list') label = undefined;
    out.push(line);
  }
  return out.join('\n');
};
