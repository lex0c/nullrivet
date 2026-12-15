import { formatBytes } from '../context/output-reduction.ts';
import {
  InvalidArgumentError,
  optionalInteger,
  optionalString,
  optionalStringArray,
  requireNonEmptyString,
} from '../tools/args.ts';
import {
  CONFIDENCES,
  checkedLine,
  EVIDENCE_MAX_ITEMS,
  type Finding,
} from '../tools/report-finding.ts';
import { type Tool, type ToolResult, toolError } from '../tools/types.ts';
import {
  ASSESSMENTS,
  type Conclusion,
  HYPOTHESIS_STATUSES,
  type Hypothesis,
  type Investigation,
  lineHolding,
  MAX_EVIDENCE_TEXT_BYTES,
  originOf,
} from './investigation.ts';

const EVIDENCE_ID = /^E[1-9][0-9]*$/;
const HYPOTHESIS_ID = /^H[1-9][0-9]*$/;

// Hypotheses of one task. Past it the call is refused: a task that records more is repeating
// itself, or is being made to by its input.
export const MAX_HYPOTHESES = 20;
const STATEMENT_MAX_CHARS = 300;
const QUESTIONS_MAX_ITEMS = 5;
const QUESTION_MAX_CHARS = 200;
const LIMITATIONS_MAX_ITEMS = 10;
const LIMITATION_MAX_CHARS = 300;
const QUOTES_MAX_ITEMS = 10;
const QUOTE_MAX_CHARS = 512;

const WHERE_IDS_ARE =
  'An evidence id is on the first line of the tool result it came from, such as [evidence E3].';

// The ids given under `key`, trimmed and once each, each matching `pattern`.
const idsOf = (
  input: Record<string, unknown>,
  key: string,
  pattern: RegExp,
  example: string,
): string[] => {
  const ids = optionalStringArray(input, key)?.map((id) => id.trim()) ?? [];
  if (ids.length > EVIDENCE_MAX_ITEMS) {
    throw new InvalidArgumentError(
      `'${key}' must hold at most ${EVIDENCE_MAX_ITEMS} ids, got ${ids.length}`,
    );
  }
  const malformed = ids.find((id) => !pattern.test(id));
  if (malformed !== undefined) {
    throw new InvalidArgumentError(
      `'${key}' holds ${JSON.stringify(malformed.slice(0, 40))}, which is not an id such as ${example}`,
    );
  }
  return [...new Set(ids)];
};

const oneOf = <T extends string>(
  input: Record<string, unknown>,
  key: string,
  values: readonly T[],
): T | undefined => {
  const given = optionalString(input, key)?.trim();
  // Models often fill an optional field they have nothing for with an empty string.
  if (given === undefined || given.length === 0) return undefined;
  if (!(values as readonly string[]).includes(given)) {
    throw new InvalidArgumentError(`'${key}' must be one of ${values.join(', ')}, got '${given}'`);
  }
  return given as T;
};

const required = <T>(value: T | undefined, key: string): T => {
  if (value === undefined) throw new InvalidArgumentError(`'${key}' is required`);
  return value;
};

// Lines of text under `key`, trimmed, blank ones dropped, each one line within `max` characters.
const linesOf = (
  input: Record<string, unknown>,
  key: string,
  maxItems: number,
  max: number,
): string[] | undefined => {
  const given = optionalStringArray(input, key);
  if (given === undefined) return undefined;
  const lines = given.map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length > maxItems) {
    throw new InvalidArgumentError(
      `'${key}' must hold at most ${maxItems} items, got ${lines.length}`,
    );
  }
  return lines.map((line, index) => checkedLine(line, `${key}[${index}]`, max));
};

const unknownEvidence = (investigation: Investigation, ids: readonly string[]) => {
  const unknown = ids.filter((id) => !investigation.evidence.has(id));
  return unknown.length === 0
    ? undefined
    : toolError(
        'investigation.unknown_evidence',
        `this task has no evidence ${unknown.join(', ')}`,
        WHERE_IDS_ARE,
      );
};

const unknownHypotheses = (investigation: Investigation, ids: readonly string[]) => {
  const unknown = ids.filter((id) => !investigation.hypotheses.has(id));
  return unknown.length === 0
    ? undefined
    : toolError(
        'investigation.unknown_hypothesis',
        `this task has no hypothesis ${unknown.join(', ')}`,
        'A hypothesis id is in the result of the hypothesis call that recorded it, such as H2.',
      );
};

// The attached material may have been written by whoever caused the events it describes: what
// confirms a hypothesis or a conclusion is evidence a call observed.
const ONLY_OBSERVED =
  'Cite the results of the calls that show it; the material attached to the task does not confirm what it reports.';

const idsSchema = (description: string, pattern: RegExp) => ({
  type: 'array',
  maxItems: EVIDENCE_MAX_ITEMS,
  items: { type: 'string', pattern: pattern.source },
  description,
});

const linesSchema = (description: string, maxItems: number, max: number) => ({
  type: 'array',
  maxItems,
  items: { type: 'string', maxLength: max },
  description,
});

const DEFAULT_READ_LIMIT = 2000;
// As read_file: one result of evidence_read stays within roughly 64k tokens.
const MAX_READ_BYTES = 256 * 1024;

// Returns an item of the task's evidence again, such as one whose result has left the conversation
// after a compaction.
export const createEvidenceReadTool = (investigation: Investigation): Tool => ({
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
  // The investigation is kept in this process, never in a sandbox.
  runsOnHost: true,
  async execute(input): Promise<ToolResult> {
    const id = requireNonEmptyString(input, 'id').trim();
    const offset = optionalInteger(input, 'offset', { min: 0 }) ?? 0;
    const limit = optionalInteger(input, 'limit', { min: 1 }) ?? DEFAULT_READ_LIMIT;
    const item = investigation.evidence.get(id);
    if (item === undefined) {
      return toolError(
        'investigation.unknown_evidence',
        `this task has no evidence ${id}`,
        WHERE_IDS_ARE,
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
    return { content: notes.join('\n'), isError: false };
  },
});

// Records a hypothesis of the task, or updates one. Evidence ids add to those recorded; the open
// questions given replace them.
export const createHypothesisTool = (investigation: Investigation): Tool => ({
  name: 'hypothesis',
  description: [
    'Record a hypothesis of this investigation, an explanation of what the task looks into, or update one you recorded: its status and the evidence for and against it.',
    'Leave id out to record a new one, whose id, such as H2, the result gives. The evidence ids you give add to those recorded.',
    `A supported hypothesis cites evidence a call observed in supportingEvidenceIds; a contradicted one, evidence against it in contradictingEvidenceIds. At most ${MAX_HYPOTHESES} hypotheses per task.`,
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        pattern: HYPOTHESIS_ID.source,
        description: 'The hypothesis to update, such as H2. Leave it out to record a new one.',
      },
      statement: {
        type: 'string',
        maxLength: STATEMENT_MAX_CHARS,
        description: 'One line that states the explanation. Required for a new hypothesis.',
      },
      status: {
        type: 'string',
        enum: [...HYPOTHESIS_STATUSES],
        description:
          'pending until the evidence settles it; supported, contradicted, or inconclusive when the evidence you could gather does not settle it. A new hypothesis is pending unless given.',
      },
      supportingEvidenceIds: idsSchema('Evidence that supports it, such as ["E3"].', EVIDENCE_ID),
      contradictingEvidenceIds: idsSchema('Evidence against it, such as ["E5"].', EVIDENCE_ID),
      openQuestions: linesSchema(
        'What would settle it and was not checked yet, one line each; replaces those recorded.',
        QUESTIONS_MAX_ITEMS,
        QUESTION_MAX_CHARS,
      ),
    },
  },
  effect: 'read',
  runsOnHost: true,
  async execute(input): Promise<ToolResult> {
    const givenId = optionalString(input, 'id')?.trim();
    const id = givenId === undefined || givenId.length === 0 ? undefined : givenId;
    if (id !== undefined && !HYPOTHESIS_ID.test(id)) {
      throw new InvalidArgumentError(
        `'id' is ${JSON.stringify(id.slice(0, 40))}, which is not a hypothesis id such as H2`,
      );
    }
    const givenStatement = optionalString(input, 'statement')?.trim();
    const statement =
      givenStatement === undefined || givenStatement.length === 0
        ? undefined
        : checkedLine(givenStatement, 'statement', STATEMENT_MAX_CHARS);
    const status = oneOf(input, 'status', HYPOTHESIS_STATUSES);
    const supporting = idsOf(input, 'supportingEvidenceIds', EVIDENCE_ID, 'E3');
    const contradicting = idsOf(input, 'contradictingEvidenceIds', EVIDENCE_ID, 'E3');
    const questions = linesOf(input, 'openQuestions', QUESTIONS_MAX_ITEMS, QUESTION_MAX_CHARS);
    const existing = id === undefined ? undefined : investigation.hypotheses.get(id);
    if (id !== undefined && existing === undefined) {
      return toolError(
        'investigation.unknown_hypothesis',
        `this task has no hypothesis ${id}`,
        'Leave id out to record a new hypothesis.',
      );
    }
    if (existing === undefined && statement === undefined) {
      throw new InvalidArgumentError("'statement' is required to record a new hypothesis");
    }
    if (existing === undefined && investigation.hypotheses.size >= MAX_HYPOTHESES) {
      return toolError(
        'investigation.hypothesis_limit',
        `this task has recorded its ${MAX_HYPOTHESES} hypotheses`,
        'Update the ones recorded, by their id.',
      );
    }
    const unknown = unknownEvidence(investigation, [...supporting, ...contradicting]);
    if (unknown !== undefined) return unknown;
    const hypothesis: Hypothesis = {
      id: existing?.id ?? `H${investigation.hypotheses.size + 1}`,
      statement: statement ?? existing?.statement ?? '',
      status: status ?? existing?.status ?? 'pending',
      supportingEvidenceIds: [
        ...new Set([...(existing?.supportingEvidenceIds ?? []), ...supporting]),
      ],
      contradictingEvidenceIds: [
        ...new Set([...(existing?.contradictingEvidenceIds ?? []), ...contradicting]),
      ],
      openQuestions: questions ?? existing?.openQuestions ?? [],
    };
    // The ids an update adds accumulate: their total is bounded, not only each call's.
    for (const [key, ids] of [
      ['supportingEvidenceIds', hypothesis.supportingEvidenceIds],
      ['contradictingEvidenceIds', hypothesis.contradictingEvidenceIds],
    ] as const) {
      if (ids.length > EVIDENCE_MAX_ITEMS) {
        return toolError(
          'investigation.evidence_limit',
          `${existing === undefined ? 'a new hypothesis' : hypothesis.id} would cite ${ids.length} items in ${key}, past ${EVIDENCE_MAX_ITEMS}`,
          'Cite the items that settle it; a hypothesis keeps the ids recorded.',
        );
      }
    }
    if (
      hypothesis.status === 'supported' &&
      !hypothesis.supportingEvidenceIds.some((evidence) => investigation.isObservation(evidence))
    ) {
      return toolError(
        'investigation.unsupported',
        `${existing === undefined ? 'a new hypothesis' : hypothesis.id} cannot be supported without evidence a call observed`,
        ONLY_OBSERVED,
      );
    }
    if (hypothesis.status === 'contradicted' && hypothesis.contradictingEvidenceIds.length === 0) {
      return toolError(
        'investigation.unsupported',
        `${existing === undefined ? 'a new hypothesis' : hypothesis.id} cannot be contradicted without evidence against it`,
        'Cite it in contradictingEvidenceIds.',
      );
    }
    investigation.hypotheses.set(hypothesis.id, hypothesis);
    const list = (ids: readonly string[]) => (ids.length === 0 ? 'none' : ids.join(', '));
    return {
      content: `${hypothesis.id} ${existing === undefined ? 'recorded' : 'updated'}: ${hypothesis.status}; supporting ${list(hypothesis.supportingEvidenceIds)}; contradicting ${list(hypothesis.contradictingEvidenceIds)}.`,
      isError: false,
      meta: { investigation: { hypothesis } },
    };
  },
});

// Records the model's assessment of the task. A later call replaces it.
export const createConcludeTool = (investigation: Investigation): Tool => ({
  name: 'conclude',
  description: [
    'Record your assessment of what the task looks into, once the evidence you could gather settles it or cannot: incident_supported when the evidence shows the problem or incident happened, likely_benign when it shows it did not or is harmless, inconclusive when it does not settle it.',
    'A supported or benign assessment cites evidence a call observed in evidenceIds. Record it before your final reply; a later call replaces it.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      assessment: { type: 'string', enum: [...ASSESSMENTS], description: 'Your assessment.' },
      confidence: {
        type: 'string',
        enum: [...CONFIDENCES],
        description: 'How firmly the evidence supports the assessment.',
      },
      hypothesisIds: idsSchema('The hypotheses it rests on, such as ["H2"].', HYPOTHESIS_ID),
      evidenceIds: idsSchema('The evidence it rests on, such as ["E3", "E7"].', EVIDENCE_ID),
      limitations: linesSchema(
        'What the evidence could not show, one line each.',
        LIMITATIONS_MAX_ITEMS,
        LIMITATION_MAX_CHARS,
      ),
    },
    required: ['assessment', 'confidence'],
  },
  effect: 'read',
  runsOnHost: true,
  async execute(input): Promise<ToolResult> {
    const conclusion: Conclusion = {
      assessment: required(oneOf(input, 'assessment', ASSESSMENTS), 'assessment'),
      confidence: required(oneOf(input, 'confidence', CONFIDENCES), 'confidence'),
      hypothesisIds: idsOf(input, 'hypothesisIds', HYPOTHESIS_ID, 'H2'),
      evidenceIds: idsOf(input, 'evidenceIds', EVIDENCE_ID, 'E3'),
      limitations: linesOf(input, 'limitations', LIMITATIONS_MAX_ITEMS, LIMITATION_MAX_CHARS) ?? [],
    };
    const refused =
      unknownHypotheses(investigation, conclusion.hypothesisIds) ??
      unknownEvidence(investigation, conclusion.evidenceIds);
    if (refused !== undefined) return refused;
    if (
      conclusion.assessment !== 'inconclusive' &&
      !conclusion.evidenceIds.some((id) => investigation.isObservation(id))
    ) {
      return toolError(
        'investigation.unsupported',
        `an assessment of ${conclusion.assessment} needs evidence a call observed`,
        ONLY_OBSERVED,
      );
    }
    const replaced = investigation.conclusion !== undefined;
    investigation.conclusion = conclusion;
    return {
      content: `Conclusion ${replaced ? 'replaced' : 'recorded'}: ${conclusion.assessment}, confidence ${conclusion.confidence}.`,
      isError: false,
      meta: { investigation: { conclusion } },
    };
  },
});

// report_finding as an evidence-driven investigation offers it: each finding cites the evidence it
// rests on, which the task must have, the model's confidence, and optionally its hypotheses and
// quotes of its evidence, each of which must occur in the evidence it names. The finding records
// the line each quote occurs in, not its text, so that what it shows stays the runtime's.
export const withEvidence = (reportFinding: Tool, investigation: Investigation): Tool => {
  const schema = reportFinding.inputSchema;
  return {
    ...reportFinding,
    description: `${reportFinding.description} Cite in evidenceIds the evidence it rests on, by the ids the tool results begin with, and in quotes the text of it the finding relies on, copied exactly.`,
    inputSchema: {
      ...schema,
      properties: {
        ...schema.properties,
        evidenceIds: {
          ...idsSchema(
            'The evidence the finding rests on, such as ["E3", "E7"]. An id this task does not have is refused.',
            EVIDENCE_ID,
          ),
          minItems: 1,
        },
        hypothesisIds: idsSchema('The hypotheses it confirms, such as ["H2"].', HYPOTHESIS_ID),
        confidence: {
          type: 'string',
          enum: [...CONFIDENCES],
          description: 'How firmly the evidence supports the finding.',
        },
        quotes: {
          type: 'array',
          maxItems: QUOTES_MAX_ITEMS,
          items: {
            type: 'object',
            properties: {
              evidenceId: { type: 'string', pattern: EVIDENCE_ID.source },
              text: { type: 'string', maxLength: QUOTE_MAX_CHARS },
            },
            required: ['evidenceId', 'text'],
          },
          description:
            'Text of the evidence the finding relies on, each copied exactly from one line of the item evidenceId names. A quote that does not occur in it is refused.',
        },
      },
      required: [...(schema.required ?? []), 'evidenceIds', 'confidence'],
    },
    async execute(input, context): Promise<ToolResult> {
      const evidenceIds = idsOf(input, 'evidenceIds', EVIDENCE_ID, 'E3');
      const hypothesisIds = idsOf(input, 'hypothesisIds', HYPOTHESIS_ID, 'H2');
      const confidence = required(oneOf(input, 'confidence', CONFIDENCES), 'confidence');
      const quotes = quotesOf(input);
      // The evidence a quote comes from is evidence the finding rests on.
      const cited = [...new Set([...evidenceIds, ...quotes.map((quote) => quote.evidenceId)])];
      if (cited.length === 0) {
        throw new InvalidArgumentError(
          '\'evidenceIds\' must name the evidence the finding rests on, such as ["E3"]',
        );
      }
      const refused =
        unknownEvidence(investigation, cited) ?? unknownHypotheses(investigation, hypothesisIds);
      if (refused !== undefined) return refused;
      const located: { evidenceId: string; line: number }[] = [];
      for (const [index, quote] of quotes.entries()) {
        const item = investigation.evidence.get(quote.evidenceId);
        if (item?.text === undefined) {
          return toolError(
            'investigation.evidence_not_kept',
            `quotes[${index}] cannot be checked: the text of ${quote.evidenceId} was not kept`,
            'Leave the quote out, or quote evidence of this task that was kept.',
          );
        }
        const line = lineHolding(item, quote.text);
        if (line === undefined) {
          return toolError(
            'investigation.quote_mismatch',
            `quotes[${index}] does not occur in ${quote.evidenceId}`,
            'Copy the text exactly from one line of that evidence; evidence_read shows it.',
          );
        }
        located.push({ evidenceId: quote.evidenceId, line });
      }
      const result = await reportFinding.execute(input, context);
      const finding = result.meta?.finding as Finding | undefined;
      if (result.isError || finding === undefined) return result;
      const investigated: Finding = {
        ...finding,
        evidenceIds: cited,
        ...(hypothesisIds.length === 0 ? {} : { hypothesisIds }),
        confidence,
        ...(located.length === 0 ? {} : { quotes: located }),
      };
      return { ...result, meta: { ...result.meta, finding: investigated } };
    },
  };
};

const quotesOf = (input: Record<string, unknown>): { evidenceId: string; text: string }[] => {
  const given = input.quotes;
  if (given === undefined || given === null) return [];
  if (!Array.isArray(given)) throw new InvalidArgumentError("'quotes' must be an array");
  if (given.length > QUOTES_MAX_ITEMS) {
    throw new InvalidArgumentError(
      `'quotes' must hold at most ${QUOTES_MAX_ITEMS} quotes, got ${given.length}`,
    );
  }
  return given.map((quote: unknown, index) => {
    const { evidenceId, text } =
      typeof quote === 'object' && quote !== null ? (quote as Record<string, unknown>) : {};
    if (typeof evidenceId !== 'string' || !EVIDENCE_ID.test(evidenceId.trim())) {
      throw new InvalidArgumentError(
        `'quotes[${index}].evidenceId' must be an evidence id such as E3`,
      );
    }
    const quoted = typeof text === 'string' ? text.trim() : '';
    if (quoted.length === 0) {
      throw new InvalidArgumentError(`'quotes[${index}].text' must be the text quoted`);
    }
    // The text is checked against the evidence and left out of the finding, so only its length
    // and its being one line are checked here: a log line can hold tabs and other characters.
    if (quoted.length > QUOTE_MAX_CHARS) {
      throw new InvalidArgumentError(
        `'quotes[${index}].text' must be at most ${QUOTE_MAX_CHARS} characters, got ${quoted.length}`,
      );
    }
    if (/[\n\r]/.test(quoted)) {
      throw new InvalidArgumentError(
        `'quotes[${index}].text' must be one line; quote each line apart`,
      );
    }
    return { evidenceId: evidenceId.trim(), text: quoted };
  });
};
