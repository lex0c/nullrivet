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

export const CONFIDENCES = ['low', 'medium', 'high'] as const;

export type Confidence = (typeof CONFIDENCES)[number];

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
  // In an evidence-driven investigation: the evidence and hypotheses it rests on, the model's
  // confidence, and the line of the evidence each quote occurs in, without the quote's text.
  evidenceIds?: string[];
  hypothesisIds?: string[];
  confidence?: Confidence;
  quotes?: { evidenceId: string; line: number }[];
}

// Findings of one task. Past it the call is refused: a task that records more is repeating itself,
// or is being made to by its input.
export const MAX_FINDINGS = 20;
const TITLE_MAX_CHARS = 200;
const CATEGORY_MAX_CHARS = 64;
const SUMMARY_MAX_CHARS = 4096;
export const EVIDENCE_MAX_ITEMS = 20;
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

// A value of one line, as the one-line fields of a finding are checked: within `max` characters and
// free of control, format and line separator characters. Throws InvalidArgumentError naming `key`.
export const checkedLine = (value: string, key: string, max: number): string =>
  checked(value, key, max, NOT_ONE_LINE);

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

// One tool per task, which counts the findings it recorded.
export const createReportFindingTool = (): Tool => {
  let recorded = 0;
  return {
    name: 'report_finding',
    description: [
      'Record a finding of this task: a fact you confirmed that the people who started the task need to know, such as a vulnerability, an anomaly or a sign of compromise.',
      'Record each finding once, when it is confirmed, with the references that support it; your final reply does not record findings.',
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
      },
      required: ['title', 'severity', 'category', 'summary'],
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
      const finding = parseFinding(input);
      recorded += 1;
      return {
        content: `Finding ${recorded} recorded.`,
        isError: false,
        meta: { finding },
      };
    },
  };
};
