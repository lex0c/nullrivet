import { numberReadLines, readLines } from '../tools/read-file.ts';
import type { Confidence } from '../tools/report-finding.ts';
import type { Tool, ToolResult } from '../tools/types.ts';

// How an unattended task investigates, beyond its preset. `lines`: the lines read_file returns are
// numbered, so that a finding cites them by number without counting them. `evidence`: the same,
// and what the task observes becomes evidence with an id the runtime gives, which the task's
// hypotheses, findings and conclusion cite.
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

// The investigation's own tools and report_finding: their results are records of the task, not of
// what it investigates, and citing them would make the task its own evidence.
const RECORDS = new Set(['report_finding', 'evidence_read', 'hypothesis', 'conclude']);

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

  all(): EvidenceItem[] {
    return [...this.items.values()];
  }

  // The material attached to the task, recorded before any call so that it is E1.
  recordInput(text: string): EvidenceItem {
    return this.add({ kind: 'input', source: 'stdin', text, firstLine: 1, isError: false });
  }

  // A call's result as the model reads it: the id of the evidence it became on its first line,
  // then what the tool returned, the lines read_file read numbered. The id is in its meta too, for
  // the events. A call whose tool did not run (`ran` false), refused by the policy, its arguments
  // or the last step, or whose tool threw, observed nothing and becomes no evidence, as the
  // results of a tool that produces none; their read lines are only numbered.
  present(
    tool: Tool,
    call: { id: string; input: Record<string, unknown> },
    result: ToolResult,
    ran: boolean,
  ) {
    const numbered = tool.name === 'read_file' ? numberReadLines(result) : result;
    const source = sourceOf(tool);
    if (source === undefined || !ran) return numbered;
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

// Where an item describes its origin, for evidence_read and the summary of a compaction.
export const originOf = (item: EvidenceItem): string => {
  if (item.call === undefined) return 'the material attached to the task';
  return `${item.call.name} ${item.call.input}${item.isError ? ', which failed' : ''}`;
};

// The number of the first line of the item that holds `quote`, undefined when none does. A quote
// is one line, so the item's lines are searched one by one. A quote copied from the line as it was
// shown starts with the line's number and a tab: then the rest, which must not be empty, must
// start that line. The number alone, which the runtime added, is no text of the evidence.
export const lineHolding = (item: EvidenceItem, quote: string): number | undefined => {
  const lines = item.text?.split('\n') ?? [];
  const numbered = /^(\d+)\t(.*)$/.exec(quote);
  if (numbered !== null) {
    const [, number = '', rest = ''] = numbered;
    const line = lines[Number(number) - item.firstLine];
    if (rest.trim().length > 0 && line?.startsWith(rest) === true) return Number(number);
  }
  const index = lines.findIndex((line) => line.includes(quote));
  return index === -1 ? undefined : item.firstLine + index;
};

export const HYPOTHESIS_STATUSES = [
  'pending',
  'supported',
  'contradicted',
  'inconclusive',
] as const;

export type HypothesisStatus = (typeof HYPOTHESIS_STATUSES)[number];

// A hypothesis as the model recorded it: the runtime gives its id and checks that the evidence it
// cites exists, and that a supported one cites an observation.
export interface Hypothesis {
  id: string;
  statement: string;
  status: HypothesisStatus;
  supportingEvidenceIds: string[];
  contradictingEvidenceIds: string[];
  openQuestions: string[];
}

export const ASSESSMENTS = ['incident_supported', 'likely_benign', 'inconclusive'] as const;

export type Assessment = (typeof ASSESSMENTS)[number];

// The model's assessment of the task, which conclude records. The runtime's own status of the task,
// whether it ended, at a limit or on an error, is its exit and its stop reason, never this.
export interface Conclusion {
  assessment: Assessment;
  confidence: Confidence;
  hypothesisIds: string[];
  evidenceIds: string[];
  limitations: string[];
}

// The state of one task's investigation.
export class Investigation {
  readonly evidence = new EvidenceRegistry();
  readonly hypotheses = new Map<string, Hypothesis>();
  conclusion: Conclusion | undefined;

  // Whether the item is evidence a call observed, which alone can confirm what the task concludes.
  isObservation(id: string): boolean {
    return this.evidence.get(id)?.kind === 'observation';
  }
}

// The investigation's part of a compaction's summary: its hypotheses, in the order they were
// recorded, an index of its evidence, newest kept first, and its conclusion, at most this long, of
// which the hypotheses take at most HYPOTHESES_MAX_CHARS. Results are left out: evidence_read
// returns them.
export const INVESTIGATION_SUMMARY_MAX_CHARS = 4_000;
const HYPOTHESES_MAX_CHARS = 2_000;
const INDEX_ORIGIN_MAX_CHARS = 120;
// Room kept for the line that says what a list left out.
const OMITTED_NOTE_CHARS = 40;

const idList = (ids: readonly string[]): string => (ids.length === 0 ? 'none' : ids.join(', '));

// The entries that fit in `room` characters, one per line, taken from the start or, with `newest`,
// from the end, with a line that names the first and last left out.
const fitting = (
  entries: readonly { id: string; text: string }[],
  room: number,
  newest: boolean,
): string[] => {
  const ordered = newest ? [...entries].reverse() : [...entries];
  const kept: string[] = [];
  let left = room - OMITTED_NOTE_CHARS;
  for (const [index, entry] of ordered.entries()) {
    if (entry.text.length + 1 > left) {
      const omitted = ordered.slice(index).map((e) => e.id);
      const range = newest ? [...omitted].reverse() : omitted;
      const note = `(${range[0]}${range.length > 1 ? ` to ${range.at(-1)}` : ''} not listed)`;
      return newest ? [note, ...kept.reverse()] : [...kept, note];
    }
    kept.push(entry.text);
    left -= entry.text.length + 1;
  }
  return newest ? kept.reverse() : kept;
};

export const renderInvestigation = (investigation: Investigation): string => {
  const hypotheses = [...investigation.hypotheses.values()].map((h) => ({
    id: h.id,
    text: [
      `${h.id} ${h.status}: ${h.statement}`,
      `  supporting: ${idList(h.supportingEvidenceIds)}; contradicting: ${idList(h.contradictingEvidenceIds)}`,
      ...h.openQuestions.map((question) => `  open: ${question}`),
    ].join('\n'),
  }));
  const conclusion = investigation.conclusion;
  const conclusionLine = `CONCLUSION: ${
    conclusion === undefined
      ? 'none recorded'
      : `${conclusion.assessment}, confidence ${conclusion.confidence}; hypotheses ${idList(conclusion.hypothesisIds)}; evidence ${idList(conclusion.evidenceIds)}`
  }`;
  const head = [
    'HYPOTHESES:',
    ...(hypotheses.length === 0 ? ['none'] : fitting(hypotheses, HYPOTHESES_MAX_CHARS, false)),
    'EVIDENCE (evidence_read returns an item by its id):',
  ];
  const evidence = investigation.evidence.all().map((item) => ({
    id: item.id,
    text: `${item.id} ${item.kind}, from ${originOf(item).slice(0, INDEX_ORIGIN_MAX_CHARS)}`,
  }));
  const room = INVESTIGATION_SUMMARY_MAX_CHARS - [...head, conclusionLine].join('\n').length - 2;
  return [
    ...head,
    ...(evidence.length === 0 ? ['none'] : fitting(evidence, room, true)),
    conclusionLine,
  ].join('\n');
};
