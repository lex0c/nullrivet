import {
  InvalidArgumentError,
  optionalBoolean,
  optionalString,
  optionalStringArray,
  requireNonEmptyString,
} from './args.ts';
import { type Tool, type ToolResult, toolError } from './types.ts';

export const FINDING_SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'] as const;

export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

// A finding as the tool validated it. It reaches the program that started the task in the
// result's meta, which the model never reads back.
export interface Finding {
  title: string;
  severity: FindingSeverity;
  category: string;
  summary: string;
  evidence: string[];
  actionRequired: boolean;
  action?: string;
  // In an evidence-driven investigation: the ids of the evidence it rests on, each one the task has.
  evidenceIds?: string[];
}

// The evidence of an investigation, as report_finding checks the ids a finding cites against it.
export interface EvidenceIds {
  has(id: string): boolean;
}

const EVIDENCE_ID = /^E[1-9][0-9]*$/;

// Findings of one task. Past it the call is refused: a task that records more is repeating itself,
// or is being made to by its input.
export const MAX_FINDINGS = 20;
const TITLE_MAX_CHARS = 200;
const CATEGORY_MAX_CHARS = 64;
const SUMMARY_MAX_CHARS = 4096;
const EVIDENCE_MAX_ITEMS = 20;
const EVIDENCE_ITEM_MAX_CHARS = 512;
const ACTION_MAX_CHARS = 1024;

// A finding is read by programs that print it in terminals and chats, and its text was written by
// a model that read material an attacker may have written. Control characters, invisible format
// characters (bidirectional overrides among them) and line separators are refused, so that no
// field can rewrite a display or add a line; a field of several lines keeps only tabs and \n.
const NOT_ONE_LINE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const NOT_TEXT = /[^\P{Cc}\t\n]|[\p{Cf}\p{Zl}\p{Zp}]/u;

// The field as given, trimmed, required not blank, within `max` characters and free of the
// characters `refused` matches.
const text = (
  input: Record<string, unknown>,
  key: string,
  max: number,
  refused: RegExp,
): string => {
  const trimmed = requireNonEmptyString(input, key).trim();
  if (trimmed.length === 0) throw new InvalidArgumentError(`'${key}' must not be blank`);
  // Lines ended by \r\n, as models write them at times, are kept as lines.
  const value = refused === NOT_TEXT ? trimmed.replaceAll('\r\n', '\n') : trimmed;
  return checked(value, key, max, refused);
};

const checked = (value: string, key: string, max: number, refused: RegExp): string => {
  if (value.length > max) {
    throw new InvalidArgumentError(
      `'${key}' must be at most ${max} characters, got ${value.length}`,
    );
  }
  if (refused.test(value)) {
    throw new InvalidArgumentError(
      refused === NOT_ONE_LINE
        ? `'${key}' must be a single line of text, without control or format characters`
        : `'${key}' must be text, without control or format characters other than tabs and line breaks`,
    );
  }
  return value;
};

// Reads a finding as the tool validates it, throwing InvalidArgumentError on the first field that
// fails: also what a program reading the output checks a recorded finding with.
export const parseFinding = (input: Record<string, unknown>): Finding => {
  const title = text(input, 'title', TITLE_MAX_CHARS, NOT_ONE_LINE);
  const severity = requireNonEmptyString(input, 'severity').trim();
  if (!(FINDING_SEVERITIES as readonly string[]).includes(severity)) {
    throw new InvalidArgumentError(
      `'severity' must be one of ${FINDING_SEVERITIES.join(', ')}, got '${severity}'`,
    );
  }
  const category = text(input, 'category', CATEGORY_MAX_CHARS, NOT_ONE_LINE);
  const summary = text(input, 'summary', SUMMARY_MAX_CHARS, NOT_TEXT);
  const evidence = (optionalStringArray(input, 'evidence') ?? []).map((item) => item.trim());
  if (evidence.length > EVIDENCE_MAX_ITEMS) {
    throw new InvalidArgumentError(
      `'evidence' must hold at most ${EVIDENCE_MAX_ITEMS} references, got ${evidence.length}`,
    );
  }
  evidence.forEach((item, index) => {
    if (item.length === 0) throw new InvalidArgumentError(`'evidence[${index}]' is empty`);
    checked(item, `evidence[${index}]`, EVIDENCE_ITEM_MAX_CHARS, NOT_ONE_LINE);
  });
  // Models often fill an optional field they have nothing for with an empty string.
  const given = optionalString(input, 'action');
  const blank = given === undefined || given.trim().length === 0;
  // Models often give an action and leave actionRequired out: the action says that a person needs
  // to act, and only an explicit false contradicts it.
  const actionRequired = optionalBoolean(input, 'actionRequired') ?? !blank;
  if (actionRequired && blank) {
    throw new InvalidArgumentError("'action' must say what to do when 'actionRequired' is true");
  }
  if (!actionRequired && !blank) {
    throw new InvalidArgumentError(
      "'action' is given with 'actionRequired': false; set it to true, or leave it out",
    );
  }
  return {
    title,
    severity: severity as FindingSeverity,
    category,
    summary,
    evidence,
    actionRequired,
    ...(actionRequired ? { action: text(input, 'action', ACTION_MAX_CHARS, NOT_TEXT) } : {}),
  };
};

// The evidence ids a finding cites: at least one, each an id as the runtime gives them, without
// repeats. Whether the task has each is the tool's to check.
const evidenceIdsOf = (input: Record<string, unknown>): string[] => {
  const ids = optionalStringArray(input, 'evidenceIds')?.map((id) => id.trim()) ?? [];
  if (ids.length === 0) {
    throw new InvalidArgumentError(
      '\'evidenceIds\' must name the evidence the finding rests on, such as ["E3"]',
    );
  }
  if (ids.length > EVIDENCE_MAX_ITEMS) {
    throw new InvalidArgumentError(
      `'evidenceIds' must hold at most ${EVIDENCE_MAX_ITEMS} ids, got ${ids.length}`,
    );
  }
  const malformed = ids.find((id) => !EVIDENCE_ID.test(id));
  if (malformed !== undefined) {
    throw new InvalidArgumentError(
      `'evidenceIds' holds ${JSON.stringify(malformed.slice(0, 40))}, which is not an evidence id such as E3`,
    );
  }
  return [...new Set(ids)];
};

// One tool per task, which counts the findings it recorded. With `evidence`, the tool of an
// evidence-driven investigation: each finding cites the ids of the evidence it rests on, and one
// that cites an id the task does not have is refused.
export const createReportFindingTool = (evidence?: EvidenceIds): Tool => {
  let recorded = 0;
  return {
    name: 'report_finding',
    description: [
      'Record a finding of this task: a fact you confirmed that the people who started the task need to know, such as a vulnerability, an anomaly or a sign of compromise.',
      'Record each finding once, when it is confirmed, with the references that support it; your final reply does not record findings.',
      ...(evidence === undefined
        ? []
        : [
            'Cite in evidenceIds the evidence it rests on, by the ids the tool results begin with.',
          ]),
      `At most ${MAX_FINDINGS} findings per task.`,
    ].join(' '),
    // The schema states the limits and which field holds what, since the model reads nothing else of
    // the tool: a refused call is repeated in a new step, which sends the whole context again, and a
    // model that writes the change in the summary leaves action out.
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          maxLength: TITLE_MAX_CHARS,
          description: 'One line that states the finding.',
        },
        severity: {
          type: 'string',
          enum: [...FINDING_SEVERITIES],
          description: 'Your assessment of how serious it is.',
        },
        category: {
          type: 'string',
          maxLength: CATEGORY_MAX_CHARS,
          description: 'A short kind, such as authentication, injection or misconfiguration.',
        },
        summary: {
          type: 'string',
          maxLength: SUMMARY_MAX_CHARS,
          description:
            'What was found, where, and why it matters. What a person needs to do goes in action.',
        },
        evidence: {
          type: 'array',
          maxItems: EVIDENCE_MAX_ITEMS,
          items: { type: 'string', maxLength: EVIDENCE_ITEM_MAX_CHARS },
          description:
            'References that support it, one line each: file:line, commands and what they showed, events of the input.',
        },
        actionRequired: {
          type: 'boolean',
          description:
            'Whether a person needs to act on it, such as to apply a change. When true, action is required; when false, action is refused. Left out, it is true when action is given.',
        },
        action: {
          type: 'string',
          maxLength: ACTION_MAX_CHARS,
          description: `What a person needs to do, such as the change and how to verify it, at most ${ACTION_MAX_CHARS} characters. Required when actionRequired is true, and refused when it is false; an empty one counts as none.`,
        },
        ...(evidence === undefined
          ? {}
          : {
              evidenceIds: {
                type: 'array',
                minItems: 1,
                maxItems: EVIDENCE_MAX_ITEMS,
                items: { type: 'string', pattern: EVIDENCE_ID.source },
                description:
                  'The ids of the evidence the finding rests on, as the tool results begin with them, such as ["E3", "E7"]. An id this task does not have is refused.',
              },
            }),
      },
      required: [
        'title',
        'severity',
        'category',
        'summary',
        ...(evidence === undefined ? [] : ['evidenceIds']),
      ],
    },
    // The effect is on the task's output, as the final reply is, and on no file, command or
    // network, which is what the execution mode limits: the tool is offered in readonly too.
    effect: 'read',
    // The finding is the agent's output: it is recorded in this process, never in a sandbox.
    runsOnHost: true,
    async execute(input): Promise<ToolResult> {
      if (recorded >= MAX_FINDINGS) {
        return toolError(
          'finding.limit',
          `this task has recorded its ${MAX_FINDINGS} findings`,
          'Put what remains in your final reply.',
        );
      }
      const parsed = parseFinding(input);
      let finding: Finding = parsed;
      if (evidence !== undefined) {
        const evidenceIds = evidenceIdsOf(input);
        const unknown = evidenceIds.filter((id) => !evidence.has(id));
        if (unknown.length > 0) {
          return toolError(
            'investigation.unknown_evidence',
            `this task has no evidence ${unknown.join(', ')}`,
            'Cite the ids the tool results begin with, such as [evidence E3]; evidence_read shows what an id holds.',
          );
        }
        finding = { ...parsed, evidenceIds };
      }
      recorded += 1;
      return {
        content: `Finding ${recorded} recorded.`,
        isError: false,
        meta: { finding },
      };
    },
  };
};
