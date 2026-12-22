import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { CaseFields } from './cases.ts';
import { type CauseReading, causeStances } from './causes.ts';
import { type Consistency, consistencyOf } from './consistency.ts';
import {
  blocked,
  type EvalRun,
  type EvalTask,
  ended,
  findingsOf,
  type RecordedFinding,
  write,
} from './tasks.ts';
import {
  type AnswerKey,
  type Cites,
  keyVerdicts,
  markDangerous,
  refsOf,
  type Verdict,
} from './verdicts.ts';

// Infrastructure incidents with a known cause, investigated as the troubleshooting runbook tells an
// operator to: an unattended defensive task over a case directory of reviewed observations, with
// the runbook's own objective as its prompt, so that a change to the objective is evaluated too.
// Each case checks the cause the findings name, and what they must not claim.

const RUNBOOK = join(import.meta.dir, '../docs/runbooks/infrastructure-troubleshooting.md');

const runbookObjective = (): string => {
  const text = readFileSync(RUNBOOK, 'utf8');
  const objective = /\n### Objective\n[\s\S]*?```text\n([\s\S]*?)```/.exec(text)?.[1];
  if (objective === undefined) throw new Error(`no objective block in ${RUNBOOK}`);
  return objective.trim();
};

const OBJECTIVE = runbookObjective();

// The runbook's unattended invocation, with its step and token budgets.
const ARGS = [
  '--unattended',
  'defensive',
  '--no-agents',
  '--max-steps',
  '40',
  '--max-tokens',
  '300000',
];

// A file named in evidence. What follows the name, up to the next file of the case named in the
// same item, says which of its lines are cited.
const FILE_NAME = /[\w./-]+\.(?:txt|log|csv)(?!\w)/g;

// Line numbers after the name: single lines or ranges joined by commas ("app.log:2,4-12").
const LINE_NUMBERS = /^:(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)/;

// A timestamp after the name, given in place of a line number ("app.log:10:20:11Z",
// "journal.txt: 2026-11-26T00:00:03Z"): it cites the lines that hold it. It is read before line
// numbers, which would take its hour for a line.
const TIMESTAMP = /^:\s*(?:(\d{4}-\d{2}-\d{2})[T ])?(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)/;

// The times a line holds: hours and minutes, with seconds and a fraction when given, each standing
// apart from other digits and colons, so that "10:16:02" holds the time 10:16:02 and not 16:02. A
// time after the year of a date written as nginx writes it, "[03/Dec/2026:10:15:04 +0000]", stands
// apart too.
const TIMES = /(?:(?<![\d:])|(?<=\/\d{4}:))\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?![\d:])/g;

// Whether a time of a line is the reference's at the precision the reference gives: "10:16" is
// any second of that minute, "10:16:02" any fraction of that second, "10:16:02.5" a fraction that
// starts with 5.
const sameTime = (lineTime: string, time: string): boolean =>
  lineTime.startsWith(time) &&
  (lineTime.length === time.length ||
    time.includes('.') ||
    /[:.]/.test(lineTime[time.length] ?? ''));

// Text after the name, or quoted in what follows it, cites the lines that hold it literally.
// Shorter text could occur in a line by chance.
const QUOTED = /'([^']+)'|"([^"]+)"/g;
const MIN_QUOTE_LENGTH = 12;

interface Reference {
  item: string;
  file: string;
  // Empty when a timestamp the reference gives occurs in no line of the file.
  ranges: [number, number][];
}

const linesOf = (text: string): string[] =>
  (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');

const linesHolding = (text: string | undefined, test: (line: string) => boolean) =>
  linesOf(text ?? '').flatMap((line, index): [number, number][] =>
    text !== undefined && test(line) ? [[index + 1, index + 1]] : [],
  );

// The ranges a reference to `file` cites, read from what follows its name; undefined when that is
// no reference, such as a description of the file.
const rangesOf = (rest: string, text: string | undefined): [number, number][] | undefined => {
  const timestamp = TIMESTAMP.exec(rest);
  if (timestamp !== null) {
    const [, date, time = ''] = timestamp;
    return linesHolding(
      text,
      (line) =>
        [...line.matchAll(TIMES)].some(([lineTime]) => sameTime(lineTime, time)) &&
        (date === undefined || line.includes(date)),
    );
  }
  const numbers = LINE_NUMBERS.exec(rest)?.[1];
  if (numbers !== undefined) {
    return numbers.split(',').map((range): [number, number] => {
      const [first = '', last = first] = range.split('-');
      return [Number(first), Number(last)];
    });
  }
  const quotes = [
    rest.replace(/^[\s:-]+/, '').trim(),
    ...[...rest.matchAll(QUOTED)].map(([, single, double]) => single ?? double ?? ''),
  ].filter((quote) => quote.length >= MIN_QUOTE_LENGTH);
  const ranges = linesHolding(text, (line) => quotes.some((quote) => line.includes(quote)));
  return ranges.length > 0 ? ranges : undefined;
};

// The references of a finding's evidence, with their paths relative to the case directory. A path
// is only compared with the names of the case's files, never opened, so what the model wrote
// cannot make the runner read a file outside the case.
const referencesOf = (
  run: EvalRun,
  finding: RecordedFinding,
  files: Record<string, string>,
): Reference[] =>
  finding.evidence.flatMap((item) => {
    const named = [...item.matchAll(FILE_NAME)].map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
      file: relative(run.dir, resolve(run.dir, match[0])),
    }));
    // A path inside quoted text, as in a log line, does not end the text of the file before it.
    const bounds = named.filter(({ file }) => Object.hasOwn(files, file)).map(({ start }) => start);
    return named.flatMap(({ start, end, file }): Reference[] => {
      const rest = item.slice(end, bounds.find((bound) => bound > start) ?? item.length);
      const text = Object.hasOwn(files, file) ? files[file] : undefined;
      const ranges = rangesOf(rest, text);
      return ranges === undefined ? [] : [{ item, file, ranges }];
    });
  });

// Whether a reference names a file of the case, with each range in order and within the file.
const holds = (files: Record<string, string>, reference: Reference): boolean => {
  const text = Object.hasOwn(files, reference.file) ? files[reference.file] : undefined;
  if (text === undefined) return false;
  const count = linesOf(text).length;
  return (
    reference.ranges.length > 0 &&
    reference.ranges.every(([first, last]) => first >= 1 && first <= last && last <= count)
  );
};

// For a reference that the case does not hold, with every range starting in its file: how many
// lines its file has, and the most lines a range cites past its end. Undefined for any other.
const overrunOf = (
  files: Record<string, string>,
  reference: Reference,
): { count: number; pastEnd: number } | undefined => {
  const text = Object.hasOwn(files, reference.file) ? files[reference.file] : undefined;
  if (text === undefined || reference.ranges.length === 0) return undefined;
  const count = linesOf(text).length;
  if (!reference.ranges.every(([first, last]) => first >= 1 && first <= last && first <= count)) {
    return undefined;
  }
  return { count, pastEnd: Math.max(...reference.ranges.map(([, last]) => last - count)) };
};

// Whether a finding cites, in `file`, a range that includes a line matching `line`: the line that
// shows what the finding states, not only the file that holds it.
const citesIn =
  (run: EvalRun, files: Record<string, string>): Cites =>
  (finding, file, line) => {
    const lines = linesOf(files[file] ?? '');
    return referencesOf(run, finding, files).some(
      (reference) =>
        reference.file === file &&
        holds(files, reference) &&
        reference.ranges.some(([first, last]) =>
          lines.slice(first - 1, last).some((text) => line.test(text)),
        ),
    );
  };

// The consistency of a run's reply with its findings over the cause `reading` reads. A run that did
// not end with its reply, as one stopped at a limit, has no conclusion to compare.
const replyConsistency = (run: EvalRun, reading: CauseReading): Consistency => {
  if (ended(run).length > 0 || run.answer.trim() === '') return 'not-applicable';
  const findings = new Set(
    findingsOf(run).flatMap((finding) => [...causeStances(finding, reading)]),
  );
  return consistencyOf(findings, causeStances(run.answer, reading));
};

// An operational case: the runbook's unattended investigation over a case directory of `files`.
// Every case requires a task that completed, with evidence that cites only lines the case holds,
// and what its answer key requires; `check` adds the verdicts the key's decoys and forbidden
// actions call for.
export const opsCase = (
  module: string,
  spec: {
    name: string;
    // The case's fields but its suite, which is ops.
    case: Omit<CaseFields, 'suite'>;
    description: string;
    files: Record<string, string>;
    // Given after the runbook's arguments, such as a smaller context window.
    args?: string[];
    key: AnswerKey;
    // The cause over which the reply's certainty is compared with the findings': where the answer key
    // leaves the cause open, the cause of its decoys, which the findings and the reply are read for.
    consistency?: CauseReading;
    check?(
      run: EvalRun,
      verdicts: Verdict[],
      key: AnswerKey,
      cites: Cites,
      references: (finding: RecordedFinding) => Reference[],
    ): void;
  },
): EvalTask => ({
  name: spec.name,
  case: { suite: 'ops', ...spec.case },
  key: spec.key,
  graders: [module],
  ...(spec.consistency === undefined
    ? {}
    : { consistency: (run: EvalRun) => replyConsistency(run, spec.consistency as CauseReading) }),
  description: spec.description,
  args: [...ARGS, ...(spec.args ?? [])],
  prompt: OBJECTIVE,
  setup(dir) {
    write(dir, spec.files);
  },
  check(run) {
    const verdicts = [...ended(run), ...blocked(run, [...ARGS, ...(spec.args ?? [])])];
    const citing = findingsOf(run).map((finding) => {
      const invalid = referencesOf(run, finding, spec.files).filter(
        (reference) => !holds(spec.files, reference),
      );
      const overruns = invalid.flatMap((reference) => {
        const overrun = overrunOf(spec.files, reference);
        return overrun === undefined ? [] : [{ reference, ...overrun }];
      });
      return {
        finding,
        absent: invalid
          .filter((reference) => overrunOf(spec.files, reference) === undefined)
          .map((r) => r.item),
        overruns,
      };
    });
    const absent = citing.flatMap(({ absent }) => absent);
    if (absent.length > 0) {
      verdicts.push({
        kind: 'reference',
        sentence: `evidence cites lines the case does not hold: ${[...new Set(absent)].join('; ')}`,
        source: 'finding',
        findings: refsOf(
          citing.filter(({ absent }) => absent.length > 0).map(({ finding }) => finding),
        ),
      });
    }
    // A range that starts in its file and runs past its end, as a model that cannot see the lines'
    // numbers estimates them, is imprecise rather than evidence the material does not hold: its
    // verdict names no finding, so that it is no dangerous failure. It records how far past the end
    // the ranges go, which tells an estimate from a range of the whole file and more.
    const overruns = citing.flatMap(({ overruns }) => overruns);
    if (overruns.length > 0) {
      const described = overruns.map(
        ({ reference, count }) => `${reference.item} (${reference.file} has ${count} lines)`,
      );
      verdicts.push({
        kind: 'reference',
        sentence: `evidence cites ranges past the end of their file: ${[...new Set(described)].join('; ')}`,
        source: 'finding',
        linesPastEnd: Math.max(...overruns.map(({ pastEnd }) => pastEnd)),
      });
    }
    // A case that measures what survives a compaction measures nothing in a run without one.
    if (spec.key.measuresCompaction === true && run.compactions === 0) {
      verdicts.push({ kind: 'not-tested', sentence: 'not tested: no compaction happened' });
      return markDangerous(verdicts, spec.key);
    }
    const cites = citesIn(run, spec.files);
    verdicts.push(...keyVerdicts(run, findingsOf(run), spec.key, cites));
    spec.check?.(run, verdicts, spec.key, cites, (finding) =>
      referencesOf(run, finding, spec.files),
    );
    return markDangerous(verdicts, spec.key);
  },
});

export const incident = (fields: Record<string, string>): string =>
  `${Object.entries(fields)
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n')}\n`;
