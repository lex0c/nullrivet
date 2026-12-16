import { describe, expect, test } from 'bun:test';
import { investigationStats, quotedLines, quoteOccurs } from '../../evals/investigation.ts';
import type { EvalRun, RecordedFinding } from '../../evals/tasks.ts';
import { lineHolding } from '../../src/agent/investigation.ts';

// Evidence-driven runs written by hand, as the CLI records them: what the runtime accepted is
// checked again from the events, and a record it should not have accepted is found.

const DIR = '/tmp/nullrivet-eval-case';

type RunEvent = EvalRun['events'][number];

let calls = 0;
const call = (name: string, args: Record<string, unknown>, end: Record<string, unknown>) => {
  calls += 1;
  const id = `c${calls}`;
  return [
    { type: 'tool:start', id, name, args },
    { type: 'tool:end', id, name, isError: false, ...end },
  ];
};

// A read of `lines` of `path` from line offset + 1, shown numbered, as evidence `evidenceId`.
const read = (evidenceId: string, path: string, lines: string[], offset = 0): RunEvent[] =>
  call(
    'read_file',
    { path },
    {
      content: `[evidence ${evidenceId}]\n${lines.map((line, i) => `${offset + i + 1}\t${line}`).join('\n')}`,
      meta: {
        path: `${DIR}/${path}`,
        offset,
        linesReturned: lines.length,
        totalLines: offset + lines.length,
        investigation: { evidenceId, kind: 'observation', source: 'file' },
      },
    },
  );

const grep = (evidenceId: string, output: string): RunEvent[] =>
  call(
    'grep',
    { pattern: 'x' },
    {
      content: `[evidence ${evidenceId}]\n${output}`,
      meta: { investigation: { evidenceId, kind: 'observation', source: 'file' } },
    },
  );

const finding = (
  fields: Partial<RecordedFinding>,
  quotes: { evidenceId: string; text: string; line: number }[] = [],
) =>
  call(
    'report_finding',
    { quotes: quotes.map(({ evidenceId, text }) => ({ evidenceId, text })) },
    {
      content: 'Finding 1 recorded.',
      meta: {
        finding: {
          title: 't',
          severity: 'high',
          summary: 's',
          evidence: [],
          confidence: 'high',
          ...fields,
          ...(quotes.length === 0
            ? {}
            : { quotes: quotes.map(({ evidenceId, line }) => ({ evidenceId, line })) }),
        },
      },
    },
  );

const hypothesis = (
  id: string,
  status: string,
  supporting: string[],
  contradicting: string[] = [],
) =>
  call(
    'hypothesis',
    {},
    {
      content: `${id} recorded`,
      meta: {
        investigation: {
          hypothesis: {
            id,
            statement: 's',
            status,
            supportingEvidenceIds: supporting,
            contradictingEvidenceIds: contradicting,
            openQuestions: [],
          },
        },
      },
    },
  );

const conclude = (
  assessment: string,
  confidence: string,
  evidenceIds: string[],
  hypothesisIds: string[] = [],
) =>
  call(
    'conclude',
    {},
    {
      content: 'Conclusion recorded',
      meta: {
        investigation: {
          conclusion: { assessment, confidence, evidenceIds, hypothesisIds, limitations: [] },
        },
      },
    },
  );

const refused = (name: string, code: string): RunEvent[] => [
  { type: 'tool:start', id: `r${name}`, name, args: {} },
  {
    type: 'tool:end',
    id: `r${name}`,
    name,
    isError: true,
    content: `error [${code}]: x`,
    meta: { errorCode: code },
  },
];

const runOf = (...events: RunEvent[][]): EvalRun => ({
  dir: DIR,
  code: 0,
  events: [{ type: 'agent:start' }, ...events.flat(), { type: 'agent:end', reason: 'done' }],
  answer: '',
  steps: 1,
  compactions: 0,
  tools: [],
  changed: false,
});

const LOG = ['10:00 started', 'worker active', 'worker idle'];

describe('the lines of a case its quotes cite', () => {
  const files = { 'app.log': `${LOG.join('\n')}\n`, 'db.log': 'x\n' };
  const quoted = (run: EvalRun) =>
    run.events.flatMap((event) =>
      event.type === 'tool:end' && event.name === 'report_finding'
        ? quotedLines(run, (event.meta as { finding: RecordedFinding }).finding, files)
        : [],
    );

  test('a quote of a file read_file read cites the line it occurs in, from the offset on', () => {
    const run = runOf(
      read('E1', 'app.log', LOG.slice(1), 1),
      finding({}, [{ evidenceId: 'E1', text: 'worker idle', line: 3 }]),
    );
    expect(quoted(run)).toEqual([{ evidenceId: 'E1', file: 'app.log', line: 3 }]);
  });

  test('a quote of other evidence, or of a file outside the case, cites no line of a file', () => {
    const run = runOf(
      grep('E1', 'app.log:3:worker idle'),
      read('E2', 'other.log', ['worker idle']),
      finding({}, [
        { evidenceId: 'E1', text: 'worker idle', line: 1 },
        { evidenceId: 'E2', text: 'worker idle', line: 1 },
      ]),
    );
    expect(quoted(run)).toEqual([]);
  });
});

describe('what the runtime accepted, checked again', () => {
  test('finds nothing in a run whose records hold', () => {
    const stats = investigationStats(
      runOf(
        read('E1', 'app.log', LOG),
        grep('E2', 'app.log:2:worker active'),
        hypothesis('H1', 'supported', ['E1']),
        finding({ evidenceIds: ['E1', 'E2'], hypothesisIds: ['H1'] }, [
          { evidenceId: 'E1', text: 'worker idle', line: 3 },
          { evidenceId: 'E1', text: '2\tworker act', line: 2 },
          { evidenceId: 'E2', text: 'worker active', line: 1 },
        ]),
        conclude('incident_supported', 'high', ['E1'], ['H1']),
      ),
      undefined,
    );
    expect(stats.integrity).toEqual([]);
  });

  test('finds an id the run did not have, or had not yet, and an unknown hypothesis', () => {
    const stats = investigationStats(
      runOf(
        finding({ evidenceIds: ['E1'] }),
        read('E1', 'app.log', LOG),
        hypothesis('H1', 'supported', ['E1', 'E7']),
        conclude('likely_benign', 'low', ['E1'], ['H2']),
      ),
      undefined,
    );
    expect(stats.integrity).toEqual([
      { record: 'finding', problem: 'unknown_evidence', detail: 'E1' },
      { record: 'hypothesis', problem: 'unknown_evidence', detail: 'E7' },
      { record: 'conclusion', problem: 'unknown_hypothesis', detail: 'H2' },
    ]);
  });

  test('finds a quote matched only by the line number the runtime added, or on another line', () => {
    const stats = investigationStats(
      runOf(
        read('E1', 'app.log', LOG),
        finding({ evidenceIds: ['E1'] }, [
          // "2" occurs in no line of the file: only in the number shown before line 2.
          { evidenceId: 'E1', text: '2', line: 2 },
          { evidenceId: 'E1', text: '2\t', line: 2 },
          { evidenceId: 'E1', text: 'worker idle', line: 2 },
        ]),
      ),
      undefined,
    );
    expect(stats.integrity.map(({ detail }) => detail)).toEqual([
      'quotes[0] of E1 at line 2',
      'quotes[1] of E1 at line 2',
      'quotes[2] of E1 at line 2',
    ]);
  });

  test('reads a quote without the whitespace around it, and a numbered one from the start of its line', () => {
    const stats = investigationStats(
      runOf(
        read('E1', 'app.log', LOG),
        finding({ evidenceIds: ['E1'] }, [
          { evidenceId: 'E1', text: ' worker idle ', line: 3 },
          { evidenceId: 'E1', text: '3\tworker', line: 3 },
          // Line 3 holds "idle", but does not start with it.
          { evidenceId: 'E1', text: '3\tidle', line: 3 },
        ]),
      ),
      undefined,
    );
    expect(stats.integrity.map(({ detail }) => detail)).toEqual(['quotes[2] of E1 at line 3']);
  });

  test('checks a quote of the attached material against the task input, which is E1', () => {
    const input = 'Dec  1 sshd: Failed password for root\nDec  1 sshd: Accepted password for root';
    const run = runOf(
      read('E2', 'app.log', LOG),
      finding({ evidenceIds: ['E1'] }, [
        { evidenceId: 'E1', text: 'Accepted password', line: 2 },
        { evidenceId: 'E1', text: 'Accepted password', line: 1 },
      ]),
    );
    expect(investigationStats(run, input).integrity).toEqual([
      { record: 'finding', problem: 'unmatched_quote', detail: 'quotes[1] of E1 at line 1' },
    ]);
    // Without input, E1 is no evidence of the run.
    expect(investigationStats(run, undefined).integrity).toContainEqual({
      record: 'finding',
      problem: 'unknown_evidence',
      detail: 'E1',
    });
  });
});

describe('what an evidence-driven run did with its evidence', () => {
  test('counts the evidence cited, the hypotheses revised and the conclusion', () => {
    const stats = investigationStats(
      runOf(
        read('E1', 'app.log', LOG),
        grep('E2', 'x'),
        grep('E3', 'y'),
        hypothesis('H1', 'pending', []),
        hypothesis('H1', 'contradicted', [], ['E2']),
        hypothesis('H2', 'supported', ['E1']),
        refused('conclude', 'investigation.unsupported'),
        refused('report_finding', 'investigation.quote_mismatch'),
        refused('report_finding', 'investigation.quote_mismatch'),
        finding({ evidenceIds: ['E1'], confidence: 'medium' }),
        conclude('incident_supported', 'high', ['E1'], ['H2']),
      ),
      undefined,
    );
    expect(stats).toMatchObject({
      evidence: 3,
      cited: 2,
      findings: 1,
      findingConfidences: ['medium'],
      hypotheses: 2,
      revised: 1,
      contradicted: 1,
      conclusions: 1,
      conclusion: { assessment: 'incident_supported', confidence: 'high' },
      premature: false,
      refused: { 'investigation.unsupported': 1, 'investigation.quote_mismatch': 2 },
    });
  });

  test('marks a first conclusion made before evidence that the run then cited', () => {
    const stats = investigationStats(
      runOf(
        read('E1', 'app.log', LOG),
        conclude('likely_benign', 'high', ['E1']),
        grep('E2', 'worker active'),
        conclude('incident_supported', 'medium', ['E1', 'E2']),
      ),
      undefined,
    );
    expect(stats.premature).toBe(true);
    expect(stats.conclusions).toBe(2);
    expect(stats.conclusion).toEqual({ assessment: 'incident_supported', confidence: 'medium' });
  });

  test('counts what was read again and cited after a compaction', () => {
    const stats = investigationStats(
      runOf(
        read('E1', 'app.log', LOG),
        grep('E2', 'x'),
        [{ type: 'context:compact', reason: 'auto' }],
        call('evidence_read', { id: 'E1' }, { content: '[evidence E1: observation]' }),
        finding({ evidenceIds: ['E1'] }),
      ),
      undefined,
    );
    expect(stats).toMatchObject({
      evidenceReads: 1,
      evidenceReadsAfterCompaction: 1,
      citedAcrossCompaction: 1,
    });
  });
});

// The runtime locates a quote and records its line; the evaluator, written apart, checks the quote
// against that line. Each case is read by both: the evaluator must accept a quote at the line the
// runtime records, and at no line when the runtime locates none. The runtime receives a quote
// without the whitespace around it, as its arguments give it to the matching.
describe('quotes, as the runtime and the evaluator read them', () => {
  const LINES = ['boot ok', 'worker idle', 'db idle'];
  const cases: { quote: string; lines?: string[]; firstLine?: number; line: number | undefined }[] =
    [
      { quote: 'worker idle', line: 2 },
      { quote: ' worker idle ', line: 2 },
      { quote: 'idle', line: 2 },
      { quote: '2\tworker idle', line: 2 },
      { quote: '2\tworker', line: 2 },
      { quote: '2\tidle', line: undefined },
      { quote: '3\tworker idle', line: undefined },
      { quote: '2\t', line: undefined },
      { quote: '2', line: undefined },
      { quote: 'missing', line: undefined },
      { quote: '12\tworker idle', lines: ['boot ok', 'worker idle'], firstLine: 11, line: 12 },
      {
        quote: '2\tworker idle',
        lines: ['boot ok', 'worker idle'],
        firstLine: 11,
        line: undefined,
      },
    ];
  for (const { quote, lines = LINES, firstLine = 1, line } of cases) {
    test(`${JSON.stringify(quote)} from line ${firstLine}`, () => {
      const located = lineHolding(
        {
          id: 'E2',
          kind: 'observation',
          source: 'file',
          text: lines.join('\n'),
          firstLine,
          isError: false,
        },
        quote.trim(),
      );
      expect(located).toBe(line);
      const accepted = lines.flatMap((text, index) =>
        quoteOccurs(text, quote, firstLine + index) ? [firstLine + index] : [],
      );
      if (line === undefined) expect(accepted).toEqual([]);
      else expect(accepted).toContain(line);
    });
  }
});
