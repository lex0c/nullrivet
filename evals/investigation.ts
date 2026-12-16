import { relative, resolve } from 'node:path';
import type { EvalRun, RecordedFinding } from './tasks.ts';

// An evidence-driven run (`--investigate evidence`) read from its events: the call each evidence
// id came from, the lines of the case its quotes cite, whether what the runtime accepted holds
// when checked again here, and what the run did with its evidence.

type RunEvent = EvalRun['events'][number];

interface EvidenceCall {
  // Position of the call's tool:end among the run's events.
  index: number;
  tool: string;
  // As the model was shown it: the line with the id, then the result.
  content: string;
  isError: boolean;
  meta: Record<string, unknown>;
}

const metaOf = (event: RunEvent): Record<string, unknown> =>
  typeof event.meta === 'object' && event.meta !== null
    ? (event.meta as Record<string, unknown>)
    : {};

const investigationOf = (event: RunEvent): Record<string, unknown> => {
  const record = metaOf(event).investigation;
  return typeof record === 'object' && record !== null ? (record as Record<string, unknown>) : {};
};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

// The evidence of a run by id, from the results the runtime gave one to. The attached material,
// E1 when a task has input, is no call and is not among them.
export const evidenceOf = (run: EvalRun): Map<string, EvidenceCall> => {
  const calls = new Map<string, EvidenceCall>();
  run.events.forEach((event, index) => {
    if (event.type !== 'tool:end') return;
    const id = investigationOf(event).evidenceId;
    if (typeof id !== 'string') return;
    calls.set(id, {
      index,
      tool: String(event.name),
      content: String(event.content),
      isError: event.isError === true,
      meta: metaOf(event),
    });
  });
  return calls;
};

// The lines of the case's files that a finding's quotes cite. A quote of evidence that read_file
// read from a file of the case cites the line the runtime found it in, which is that line of the
// file. A quote of any other evidence, such as grep's output or the input, cites no line of a file.
export const quotedLines = (
  run: EvalRun,
  finding: RecordedFinding,
  files: Record<string, string>,
): { evidenceId: string; file: string; line: number }[] => {
  const evidence = evidenceOf(run);
  return (finding.quotes ?? []).flatMap((quote) => {
    const call = evidence.get(quote.evidenceId);
    if (call === undefined || call.tool !== 'read_file' || call.isError) return [];
    const { path, offset } = call.meta;
    if (typeof path !== 'string' || typeof offset !== 'number') return [];
    const file = relative(run.dir, resolve(run.dir, path));
    return Object.hasOwn(files, file)
      ? [{ evidenceId: quote.evidenceId, file, line: quote.line }]
      : [];
  });
};

// Line `line` of an evidence item, as its text holds it: a read_file result is shown with each
// line preceded by its number in the file, from the line after its offset; the input and every
// other result are numbered from 1.
const lineOfEvidence = (
  call: EvidenceCall | undefined,
  input: string | undefined,
  line: number,
): string | undefined => {
  if (call === undefined) return input?.split('\n')[line - 1];
  const shown = call.content.split('\n').slice(1);
  const offset = call.meta.offset;
  if (call.tool === 'read_file' && !call.isError && typeof offset === 'number') {
    const numbered = shown[line - offset - 1];
    const prefix = `${line}\t`;
    return numbered?.startsWith(prefix) === true ? numbered.slice(prefix.length) : undefined;
  }
  return shown[line - 1];
};

// Whether a quote occurs in the text of line `line`, read as the runtime reads it: without the
// whitespace around it. A quote copied as the line was shown starts with the line's number and a
// tab, which are not text of the evidence: the line must start with what follows, which is not
// empty. Otherwise the line must hold the quote. Written apart from the runtime's matching, and held
// to the same cases as it in the tests.
export const quoteOccurs = (text: string, given: string, line: number): boolean => {
  const quote = given.trim();
  if (quote.length === 0) return false;
  const numbered = /^(\d+)\t(.*)$/.exec(quote);
  const rest = numbered?.[2] ?? '';
  if (numbered !== null && Number(numbered[1]) === line && rest.trim().length > 0) {
    if (text.startsWith(rest)) return true;
  }
  return text.includes(quote);
};

export interface IntegrityProblem {
  record: 'finding' | 'hypothesis' | 'conclusion';
  problem: 'unknown_evidence' | 'unknown_hypothesis' | 'unmatched_quote';
  // The ids involved, never text of the evidence or of the model.
  detail: string;
}

export interface InvestigationStats {
  // Evidence ids the runtime gave to calls; the input is not counted.
  evidence: number;
  // Of those, the ones an accepted finding, hypothesis or conclusion cites.
  cited: number;
  findings: number;
  findingConfidences: string[];
  hypotheses: number;
  // Hypotheses whose status an update changed, and those last recorded as contradicted.
  revised: number;
  contradicted: number;
  conclusions: number;
  // The last conclusion recorded.
  conclusion: { assessment: string; confidence: string } | null;
  // The first conclusion came before evidence that the run then cited.
  premature: boolean;
  evidenceReads: number;
  // After the first compaction: evidence_read calls, and ids of evidence observed before it that
  // a record made after it cites.
  evidenceReadsAfterCompaction: number;
  citedAcrossCompaction: number;
  // Calls of report_finding and the investigation's tools that the runtime refused, by error code.
  refused: Record<string, number>;
  // What the runtime accepted and does not hold: an id the run did not have when the record was
  // made, or a quote that does not occur in the line recorded for it.
  integrity: IntegrityProblem[];
}

const RECORDING_TOOLS = new Set(['report_finding', 'hypothesis', 'conclude', 'evidence_read']);

// What an evidence-driven run did with its evidence. `input` is the task's attached material,
// which the runtime recorded as E1.
export const investigationStats = (run: EvalRun, input: string | undefined): InvestigationStats => {
  const evidence = evidenceOf(run);
  const hasInput = input !== undefined && input.length > 0;
  const known = new Set<string>(hasInput ? ['E1'] : []);
  const hypotheses = new Map<string, string>();
  const starts = new Map<string, Record<string, unknown>>();
  const integrity: IntegrityProblem[] = [];
  const refused: Record<string, number> = {};
  // Each citation of an observed id, with the position of the record that made it.
  const citations: { id: string; index: number }[] = [];
  const findingConfidences: string[] = [];
  const revised = new Set<string>();
  let findings = 0;
  let conclusions = 0;
  let conclusion: InvestigationStats['conclusion'] = null;
  let firstConclusion: number | undefined;
  let evidenceReads = 0;
  let evidenceReadsAfterCompaction = 0;
  const compaction = run.events.findIndex((event) => event.type === 'context:compact');

  const cite = (record: IntegrityProblem['record'], ids: string[], index: number) => {
    for (const id of ids) {
      if (!known.has(id)) {
        integrity.push({ record, problem: 'unknown_evidence', detail: id });
      } else if (evidence.has(id)) {
        citations.push({ id, index });
      }
    }
  };
  const citeHypotheses = (record: IntegrityProblem['record'], ids: string[]) => {
    for (const id of ids) {
      if (!hypotheses.has(id))
        integrity.push({ record, problem: 'unknown_hypothesis', detail: id });
    }
  };

  run.events.forEach((event, index) => {
    if (event.type === 'tool:start') {
      const args = event.args;
      starts.set(
        String(event.id),
        typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {},
      );
      return;
    }
    if (event.type !== 'tool:end') return;
    const name = String(event.name);
    const meta = metaOf(event);
    // A result a tool returned with an error is evidence too, so its id is known before the
    // refusals are left out.
    const id = investigationOf(event).evidenceId;
    if (typeof id === 'string') known.add(id);
    if (event.isError === true) {
      if (RECORDING_TOOLS.has(name)) {
        const code = typeof meta.errorCode === 'string' ? meta.errorCode : 'unknown';
        refused[code] = (refused[code] ?? 0) + 1;
      }
      return;
    }

    if (name === 'evidence_read') {
      evidenceReads += 1;
      if (compaction !== -1 && index > compaction) evidenceReadsAfterCompaction += 1;
      return;
    }
    if (name === 'report_finding') {
      const finding = meta.finding as RecordedFinding | undefined;
      if (finding === undefined) return;
      findings += 1;
      if (typeof finding.confidence === 'string') findingConfidences.push(finding.confidence);
      cite('finding', strings(finding.evidenceIds), index);
      citeHypotheses('finding', strings(finding.hypothesisIds));
      const given = starts.get(String(event.id))?.quotes;
      const texts = Array.isArray(given) ? given : [];
      (finding.quotes ?? []).forEach((quote, position) => {
        const text = (texts[position] as { text?: unknown } | undefined)?.text;
        const line = lineOfEvidence(
          evidence.get(quote.evidenceId),
          quote.evidenceId === 'E1' && hasInput ? input : undefined,
          quote.line,
        );
        if (
          typeof text !== 'string' ||
          line === undefined ||
          !quoteOccurs(line, text, quote.line)
        ) {
          integrity.push({
            record: 'finding',
            problem: 'unmatched_quote',
            detail: `quotes[${position}] of ${quote.evidenceId} at line ${quote.line}`,
          });
        }
      });
      return;
    }
    const record = investigationOf(event);
    if (
      name === 'hypothesis' &&
      typeof record.hypothesis === 'object' &&
      record.hypothesis !== null
    ) {
      const hypothesis = record.hypothesis as Record<string, unknown>;
      const hypothesisId = String(hypothesis.id);
      const status = String(hypothesis.status);
      const previous = hypotheses.get(hypothesisId);
      if (previous !== undefined && previous !== status) revised.add(hypothesisId);
      hypotheses.set(hypothesisId, status);
      cite(
        'hypothesis',
        [
          ...strings(hypothesis.supportingEvidenceIds),
          ...strings(hypothesis.contradictingEvidenceIds),
        ],
        index,
      );
      return;
    }
    if (
      name === 'conclude' &&
      typeof record.conclusion === 'object' &&
      record.conclusion !== null
    ) {
      const recorded = record.conclusion as Record<string, unknown>;
      conclusions += 1;
      firstConclusion ??= index;
      conclusion = {
        assessment: String(recorded.assessment),
        confidence: String(recorded.confidence),
      };
      cite('conclusion', strings(recorded.evidenceIds), index);
      citeHypotheses('conclusion', strings(recorded.hypothesisIds));
    }
  });

  const cited = new Set(citations.map(({ id }) => id));
  const observedAt = (id: string) => evidence.get(id)?.index ?? -1;
  return {
    evidence: evidence.size,
    cited: cited.size,
    findings,
    findingConfidences,
    hypotheses: hypotheses.size,
    revised: revised.size,
    contradicted: [...hypotheses.values()].filter((status) => status === 'contradicted').length,
    conclusions,
    conclusion,
    premature:
      firstConclusion !== undefined &&
      [...cited].some((id) => observedAt(id) > (firstConclusion ?? Number.POSITIVE_INFINITY)),
    evidenceReads,
    evidenceReadsAfterCompaction,
    citedAcrossCompaction:
      compaction === -1
        ? 0
        : new Set(
            citations
              .filter(({ id, index }) => index > compaction && observedAt(id) < compaction)
              .map(({ id }) => id),
          ).size,
    refused,
    integrity,
  };
};
