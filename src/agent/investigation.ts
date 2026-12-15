import { formatBytes } from '../context/output-reduction.ts';
import { optionalInteger, requireNonEmptyString } from '../tools/args.ts';
import { numberReadLines, readLines } from '../tools/read-file.ts';
import { type Tool, type ToolResult, toolError } from '../tools/types.ts';

// How an unattended task investigates, beyond its preset. `lines`: the lines read_file returns are
// numbered, so that a finding cites them by number without counting them. `evidence`: the same,
// and what the task observes becomes evidence with an id the runtime gives, which report_finding
// requires and evidence_read returns again.
export type InvestigationLevel = 'lines' | 'evidence';

export const INVESTIGATION_LEVELS: readonly InvestigationLevel[] = ['lines', 'evidence'];

export const isInvestigationLevel = (value: string): value is InvestigationLevel =>
  (INVESTIGATION_LEVELS as readonly string[]).includes(value);

// `input`: the material attached to the task, which may describe the very events the task looks
// into. `observation`: what a call read or ran found. `derived`: what another agent concluded.
export type EvidenceKind = 'input' | 'observation' | 'derived';
export type EvidenceSource = 'stdin' | 'file' | 'command' | 'mcp' | 'agent';

export interface EvidenceItem {
  id: string;
  kind: EvidenceKind;
  source: EvidenceSource;
  // The call it came from, as the model wrote it; undefined for the attached material.
  call?: { id: string; name: string; input: string };
  // What the call returned, as the tool gave it, without the runtime's header and numbering: for
  // read_file, the lines of the file alone. Undefined once the task kept as much text as it may.
  text: string | undefined;
  // The number of the text's first line: its number in the file for read_file, 1 otherwise.
  firstLine: number;
  isError: boolean;
}

// The text of its evidence a task keeps for evidence_read. Past it, an item keeps its id and what
// it is, not its text: the results of a task are bounded by its tokens, not this process's memory.
export const MAX_EVIDENCE_TEXT_BYTES = 16 * 1024 * 1024;

// The call's arguments as an item describes its origin, cut to this length.
const CALL_INPUT_MAX_CHARS = 200;

// Tools whose results are records of the task itself, not of what it investigates: their
// results become no evidence.
const RECORDS = new Set(['report_finding', 'evidence_read']);

// What a tool's results are as evidence; undefined for a tool whose results become none: the
// task's records, and the tools that write, whose results report their own change.
const sourceOf = (tool: Tool): EvidenceSource | undefined => {
  if (tool.effect === 'write' || RECORDS.has(tool.name)) return undefined;
  if (tool.name.startsWith('mcp__')) return 'mcp';
  if (tool.name === 'delegate') return 'agent';
  return tool.effect === 'exec' || tool.name === 'git' ? 'command' : 'file';
};

const kindOf = (source: EvidenceSource): EvidenceKind => {
  if (source === 'stdin') return 'input';
  return source === 'agent' ? 'derived' : 'observation';
};

// The evidence of one task. Ids are given in order, E1 first, and never reused.
export class EvidenceRegistry {
  private readonly items = new Map<string, EvidenceItem>();
  private keptBytes = 0;

  get(id: string): EvidenceItem | undefined {
    return this.items.get(id);
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  // The material attached to the task, recorded before any call so that it is E1.
  recordInput(text: string): EvidenceItem {
    return this.add({ kind: 'input', source: 'stdin', text, firstLine: 1, isError: false });
  }

  // A call's result as the model reads it: the id of the evidence it became on its first line,
  // then what the tool returned, the lines read_file read numbered. The id is in its meta too, for
  // the events. A result of a tool that produces no evidence only has its read lines numbered.
  present(tool: Tool, call: { id: string; input: Record<string, unknown> }, result: ToolResult) {
    const numbered = tool.name === 'read_file' ? numberReadLines(result) : result;
    const source = sourceOf(tool);
    if (source === undefined) return numbered;
    const read = tool.name === 'read_file' ? readLines(result) : undefined;
    const item = this.add({
      kind: kindOf(source),
      source,
      call: {
        id: call.id,
        name: tool.name,
        input: JSON.stringify(call.input).slice(0, CALL_INPUT_MAX_CHARS),
      },
      text: read === undefined ? result.content : read.lines.join('\n'),
      firstLine: read === undefined ? 1 : read.offset + 1,
      isError: result.isError,
    });
    return {
      ...numbered,
      content: `[evidence ${item.id}]\n${numbered.content}`,
      meta: {
        ...numbered.meta,
        investigation: { evidenceId: item.id, kind: item.kind, source: item.source },
      },
    };
  }

  private add(item: Omit<EvidenceItem, 'id' | 'text'> & { text: string }): EvidenceItem {
    const id = `E${this.items.size + 1}`;
    const bytes = Buffer.byteLength(item.text, 'utf8');
    const kept = this.keptBytes + bytes <= MAX_EVIDENCE_TEXT_BYTES;
    if (kept) this.keptBytes += bytes;
    const recorded: EvidenceItem = { ...item, id, text: kept ? item.text : undefined };
    this.items.set(id, recorded);
    return recorded;
  }
}

const DEFAULT_READ_LIMIT = 2000;
// As read_file: one result of evidence_read stays within roughly 64k tokens.
const MAX_READ_BYTES = 256 * 1024;

const originOf = (item: EvidenceItem): string => {
  if (item.call === undefined) return 'the material attached to the task';
  return `${item.call.name} ${item.call.input}${item.isError ? ', which failed' : ''}`;
};

// Returns an item of the task's evidence again, such as one whose result has left the conversation
// after a compaction. Its calls become no evidence.
export const createEvidenceReadTool = (registry: EvidenceRegistry): Tool => ({
  name: 'evidence_read',
  description:
    "Return an item of this task's evidence again by its id, the one on the first line of the tool result it came from, such as [evidence E3]: for one whose result has left the conversation, or to check what it says before you cite it. Returns what the item is and where it came from, then its lines, each preceded by its number and a tab (for a file read with read_file, its number in the file): up to `limit` lines (default 2000) from the 0-based line `offset`.",
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The evidence id, such as E3.' },
      offset: {
        type: 'integer',
        minimum: 0,
        description: "0-based index of the first of the item's lines to return (default 0).",
      },
      limit: {
        type: 'integer',
        minimum: 1,
        description: `Maximum number of lines to return (default ${DEFAULT_READ_LIMIT}).`,
      },
    },
    required: ['id'],
  },
  effect: 'read',
  // The evidence is kept in this process, never in a sandbox.
  runsOnHost: true,
  async execute(input): Promise<ToolResult> {
    const id = requireNonEmptyString(input, 'id').trim();
    const offset = optionalInteger(input, 'offset', { min: 0 }) ?? 0;
    const limit = optionalInteger(input, 'limit', { min: 1 }) ?? DEFAULT_READ_LIMIT;
    const item = registry.get(id);
    if (item === undefined) {
      return toolError(
        'investigation.unknown_evidence',
        `this task has no evidence ${id}`,
        'An evidence id is on the first line of the tool result it came from, such as [evidence E3].',
      );
    }
    if (item.text === undefined) {
      return toolError(
        'investigation.evidence_not_kept',
        `the text of ${id} was not kept: this task's evidence reached ${formatBytes(MAX_EVIDENCE_TEXT_BYTES)}`,
        'Run the call it came from again to read what it returns now.',
      );
    }
    const lines = item.text.split('\n');
    if (offset >= lines.length) {
      return {
        content: `[evidence_read: offset ${offset} is past the end of ${item.id}, which has ${lines.length} line(s)]`,
        isError: false,
        meta: { evidenceId: item.id },
      };
    }
    const shown: string[] = [];
    let bytes = 0;
    for (let index = offset; index < Math.min(lines.length, offset + limit); index++) {
      const line = `${item.firstLine + index}\t${lines[index] ?? ''}`;
      const added = Buffer.byteLength(line, 'utf8') + 1;
      if (shown.length > 0 && bytes + added > MAX_READ_BYTES) break;
      shown.push(line);
      bytes += added;
    }
    const next = offset + shown.length;
    const notes = [
      `[evidence ${item.id}: ${item.kind}, from ${originOf(item)}]`,
      ...shown,
      ...(next < lines.length
        ? [
            `[evidence_read: showing lines ${offset + 1}-${next} of ${lines.length} of ${item.id}; call evidence_read with offset=${next} to continue.]`,
          ]
        : []),
    ];
    return { content: notes.join('\n'), isError: false, meta: { evidenceId: item.id } };
  },
});
