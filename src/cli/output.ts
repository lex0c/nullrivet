import type { AgentEvent } from '../agent/events.ts';
import type { Conclusion, Hypothesis } from '../agent/investigation.ts';
import {
  displayText,
  formatApplyReport,
  formatChanges,
  type Paint,
} from '../sandbox/changeset/summary.ts';
import type { EvidenceFact, SecurityNoticeCode } from '../sandbox/security.ts';
import { terminalText } from '../sanitize/display.ts';
import { readFileDiff } from '../tools/line-diff.ts';
import type { Finding } from '../tools/report-finding.ts';
import { exitLabel, failureSummary, oneLine, toolSubject } from '../tui/tool-labels.ts';
import type { ChangesEvent } from './workspace-changes.ts';

// The cause of a notice, for a consumer that acts on it without reading the message: why the task
// did not start, and what became of a security sandbox's network, window and evidence log.
export type NoticeCode =
  | 'usage'
  | 'model'
  | 'session'
  | 'sandbox.start'
  | 'mcp.config'
  | 'mcp.start'
  | 'stdin'
  | 'aborted'
  | SecurityNoticeCode;

export interface OutputSink {
  event(event: AgentEvent): void;
  // Diagnostics produced outside a turn, such as model resolution warnings, and facts the
  // operator is told, such as the scope of an engagement.
  notice(level: 'info' | 'warning' | 'error', message: string, code?: NoticeCode): void;
  // What a workspace sandbox changed, and what became of it.
  changes(event: ChangesEvent): void;
  // The evidence log of a security sandbox: its path once it is opened, and its end.
  evidence(fact: EvidenceFact): void;
  finish(): void;
}

export const NDJSON_VERSION = 1;

// The finding in the meta of a report_finding result, as the tool validated it; null for any other
// result.
const recordedFinding = (meta: Record<string, unknown> | undefined): Finding | null => {
  const finding = meta?.finding;
  return typeof finding === 'object' && finding !== null ? (finding as Finding) : null;
};

// The hypothesis or conclusion an evidence-driven investigation recorded, from the meta of the
// result of its tool; the investigation's mark is set only by tools on the host.
const recordedInvestigation = (
  meta: Record<string, unknown> | undefined,
): { hypothesis?: Hypothesis; conclusion?: Conclusion } | null => {
  const record = meta?.investigation;
  return typeof record === 'object' && record !== null
    ? (record as { hypothesis?: Hypothesis; conclusion?: Conclusion })
    : null;
};

// stdout carries only NDJSON so it can be piped into another program; every line is one event.
// The diff of an edit or write holds lines of the file, among them lines the model never read,
// such as the content a write replaced. NDJSON often ends up in build logs, so it carries only
// the counts.
const withoutDiffLines = (event: AgentEvent): AgentEvent => {
  if (event.type !== 'tool:end' || event.meta?.diff === undefined) return event;
  const { diff: _, ...meta } = event.meta;
  const diff = readFileDiff(event.meta);
  return {
    ...event,
    meta: diff === null ? meta : { ...meta, diff: { added: diff.added, removed: diff.removed } },
  };
};

export const createJsonSink = (write: (line: string) => void): OutputSink => ({
  event(event) {
    write(`${JSON.stringify({ v: NDJSON_VERSION, ...withoutDiffLines(event) })}\n`);
  },
  notice(level, message, code) {
    const line = {
      v: NDJSON_VERSION,
      type: level,
      message,
      ...(code === undefined ? {} : { code }),
    };
    write(`${JSON.stringify(line)}\n`);
  },
  evidence(fact) {
    write(`${JSON.stringify({ v: NDJSON_VERSION, type: 'evidence', ...fact })}\n`);
  },
  changes(event) {
    // Counts only, as for tool diffs.
    const shown =
      event.type === 'changes:preview'
        ? { ...event, changes: event.changes.map(({ snippet: _, ...entry }) => entry) }
        : event;
    write(`${JSON.stringify({ v: NDJSON_VERSION, ...shown })}\n`);
  },
  finish() {},
});

export interface PlainSinkOptions {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  color: boolean;
}

// The answer goes to stdout and everything else (tool activity, warnings, errors) to stderr, so
// `nullrivet "..." > answer.md` captures only the answer. Both carry text from the model, tools
// and providers, such as an error message taken from the body of a provider's response, so it
// is cleaned for the terminal before it is written.
export const createPlainSink = (options: PlainSinkOptions): OutputSink => {
  // Grey rather than faint, which many xterm configurations draw as plain text.
  const grey = (s: string): string => (options.color ? `\x1b[90m${s}\x1b[39m` : s);
  const red = (s: string): string => (options.color ? `\x1b[31m${s}\x1b[39m` : s);
  const green = (s: string): string => (options.color ? `\x1b[32m${s}\x1b[39m` : s);
  const yellow = (s: string): string => (options.color ? `\x1b[33m${s}\x1b[39m` : s);
  let lineOpen = false;
  const closeLine = (): void => {
    if (lineOpen) {
      options.stdout('\n');
      lineOpen = false;
    }
  };
  const diagnostic = (text: string): void => {
    closeLine();
    options.stderr(`${text}\n`);
  };
  const paint: Paint = { added: green, removed: red, attention: yellow, dim: grey };

  return {
    event(event) {
      switch (event.type) {
        case 'text:delta': {
          const text = terminalText(event.text);
          if (text.length === 0) return;
          options.stdout(text);
          lineOpen = !text.endsWith('\n');
          return;
        }
        case 'tool:start':
          // An unknown tool's name is the model's or the provider's text.
          diagnostic(grey(`› ${oneLine(event.name, 64)} ${toolSubject(event.name, event.args)}`));
          return;
        case 'tool:end': {
          if (event.isError) {
            diagnostic(red(`  ✗ ${failureSummary(event.content, event.meta, 200)}`));
            return;
          }
          // A recorded finding is the task's output, which the reply does not repeat.
          const finding = recordedFinding(event.meta);
          if (finding !== null) {
            diagnostic(yellow(`  finding (${finding.severity}): ${terminalText(finding.title)}`));
            for (const line of terminalText(finding.summary).split('\n')) diagnostic(`    ${line}`);
            if (finding.action !== undefined) {
              const [first = '', ...rest] = terminalText(finding.action).split('\n');
              diagnostic(yellow(`    action: ${first}`));
              for (const line of rest) diagnostic(yellow(`            ${line}`));
            }
            for (const reference of finding.evidence) {
              diagnostic(grey(`    evidence: ${terminalText(reference)}`));
            }
            if (finding.evidenceIds !== undefined) {
              diagnostic(grey(`    evidence ids: ${terminalText(finding.evidenceIds.join(', '))}`));
            }
            if (finding.confidence !== undefined) {
              diagnostic(grey(`    confidence: ${terminalText(finding.confidence)}`));
            }
            return;
          }
          const recorded = recordedInvestigation(event.meta);
          if (recorded?.hypothesis !== undefined) {
            const { id, status, statement } = recorded.hypothesis;
            diagnostic(grey(`  hypothesis ${terminalText(`${id} ${status}: ${statement}`)}`));
            return;
          }
          if (recorded?.conclusion !== undefined) {
            const { assessment, confidence, limitations } = recorded.conclusion;
            diagnostic(
              yellow(`  conclusion: ${terminalText(`${assessment} (confidence ${confidence})`)}`),
            );
            for (const limitation of limitations) {
              diagnostic(grey(`    limitation: ${terminalText(limitation)}`));
            }
            return;
          }
          const ended = exitLabel(event.meta);
          if (ended !== null) diagnostic(yellow(`  ${ended}`));
          const diff = readFileDiff(event.meta);
          if (diff !== null && diff.added + diff.removed > 0) {
            diagnostic(`  ${green(`+${diff.added}`)} ${red(`-${diff.removed}`)}`);
          }
          return;
        }
        case 'context:compact':
          diagnostic(
            grey(
              `› context compacted (${event.strategy}): ${event.before} → ${event.after} estimated tokens`,
            ),
          );
          return;
        case 'notice':
          diagnostic(grey(`› note: ${terminalText(event.text)}`));
          return;
        case 'warning':
          diagnostic(yellow(`warning: ${terminalText(event.message)}`));
          return;
        case 'error':
          diagnostic(red(`error: ${terminalText(event.message)}`));
          return;
        case 'agent:end':
          if (event.reason === 'budget' && event.message !== undefined) {
            diagnostic(yellow(`stopped: ${terminalText(event.message)}`));
          } else if (event.reason === 'aborted') {
            diagnostic(yellow('aborted'));
          }
          return;
        default:
          return;
      }
    },
    notice(level, message) {
      const text = terminalText(message);
      diagnostic(
        level === 'error'
          ? red(`error: ${text}`)
          : level === 'warning'
            ? yellow(`warning: ${text}`)
            : text,
      );
    },
    changes(event) {
      switch (event.type) {
        case 'changes:preview':
          closeLine();
          options.stderr(formatChanges(event.changes, paint));
          return;
        case 'changes:discarded':
          if (event.count === 0) return;
          diagnostic(
            yellow(
              event.reason === 'task-not-done'
                ? 'The task did not finish: its changes are discarded.'
                : event.reason === 'interrupted'
                  ? 'Interrupted before the changes were applied: they are discarded.'
                  : event.reason === 'output-lost'
                    ? 'stdout could no longer be written before the changes were applied: they are discarded.'
                    : 'The changes are discarded: run the task with --apply to apply them.',
            ),
          );
          return;
        case 'changes:applied':
          closeLine();
          options.stderr(formatApplyReport(event, paint));
          return;
        case 'changes:failed':
          diagnostic(red(`error: ${displayText(event.message)}`));
          return;
      }
    },
    // The end of the log reaches the operator as a notice, with its final hash.
    evidence() {},
    finish() {
      closeLine();
    },
  };
};
