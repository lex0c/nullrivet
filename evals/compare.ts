import { errorMessage } from '../src/errors.ts';
import { SPLITS, type Split, VARIANT_LABEL, type Variant } from './cases.ts';
import { type Classification, conflicting, FINDING_CLASSES, type FindingClass } from './classes.ts';
import { CONSISTENCY_STATES, type Consistency } from './consistency.ts';
import { type ExperimentIdentity, experimentOf, fieldText } from './identity.ts';
import { brokenParts, brokenRequests, type ModelRequests, type ToolUse } from './measures.ts';
import {
  EVENTS_VERIFICATIONS,
  type EventsVerification,
  eventsVerificationOf,
  type RecordedOutcome,
  readOutcome,
} from './results.ts';
import { INVESTIGATION_LEVELS, type InvestigationLevel } from './schedule.ts';
import { TOKEN_KINDS } from './tokens.ts';
import { DANGEROUS_FAILURES, type DangerousFailure, type VerdictKind } from './verdicts.ts';

// The levels of an evaluation compared from its results: per level and per task, with what makes
// the comparison unsound. It decides nothing: a round of the benchmarks states its own criteria.

export interface ResultLine {
  // When the run was recorded; null for a line that does not say.
  at: string | null;
  task: string;
  run: number;
  investigate: InvestigationLevel;
  identity: ExperimentIdentity;
  // The hash of the case's whole definition; null for a line written before cases had one.
  caseSha256: string | null;
  passed: boolean;
  verdicts: RecordedOutcome['verdicts'];
  // Each null for a line that does not record it, which a summary never reads as zero.
  durationMs: number | null;
  compactions: number | null;
  requests: number | null;
  // Empty for a line that records no tokens.
  tokens: Record<string, number>;
  providerFailures: { message: string; tokens: number }[] | null;
  // Counts a task records apart from its outcome, by name.
  measures: Record<string, number>;
  // The dangerous failures the case's answer key states; null for a line written before results
  // recorded them.
  dangerousConditions: readonly DangerousFailure[] | null;
  // The class of each finding recorded, in order; null for a line written before results recorded
  // them.
  findingClasses: readonly Classification[] | null;
  // The graders that graded the run again, by their commit and corpus version, and what verified
  // its events, null where the grading again did not record it; null for a run graded when it ran,
  // by the graders of its own commit.
  regrade: {
    commit: string;
    corpusVersion: number;
    verified: EventsVerification | null;
  } | null;
  // The tags of the case the run was graded as, which choose the indicators it counts for: those of
  // a grading again, or else those it ran with; none for a task that is no case of the corpus, and
  // null for a line that does not record its case.
  tags: readonly string[] | null;
  // The family of the case the run was graded as, read as its tags are: the incident the case is
  // built on, whose cases the statistics draw together; null for a task that is no case of the
  // corpus, and for a line that does not record its case's family.
  family: string | null;
  // The variant of a counterfactual family the case is, read as its family is; null for a case of
  // no such family, and for a line that does not record one. It is no variant of a comparison,
  // which is a level of investigation or a model.
  caseVariant: Variant | null;
  // The split of the case the run is counted as, read as its tags are: a task that is no case of
  // the corpus is never held out, and counts as dev; null for a line that does not record its
  // case's split.
  split: Split | null;
  // Whether the reply concludes what the findings concluded; null where the case does not compare
  // them, or the line was written before results recorded it.
  consistency: Consistency | null;
  // How the run used its tools and the model; null for a line written before results recorded
  // them, and for modelRequests, also for events that record no attempt.
  toolUse: RecordedToolUse | null;
  modelRequests: ModelRequests | null;
  // The classes the case's answer key states for its expected findings; null for a line written
  // before results recorded them.
  expectedClasses: FindingClass[] | null;
  // The fields of RECORDED_FIELDS the line does not record, which a strict report requires.
  unrecorded: string[];
}

// A use of tools as a line records it: one written before results counted the recoveries on the
// same path records neither of them.
export type RecordedToolUse = Omit<ToolUse, 'recoverableOnPath' | 'recoveredOnPath'> & {
  recoverableOnPath: number | null;
  recoveredOnPath: number | null;
};

// What a line of a round records, by the runner or by a grading again: what a strict report reads
// of every run. A line written before results recorded one of them is not of a round. `verdicts`
// is required because the kinds and dangerous failures of a line without them are read from its
// sentences, which do not tell a dangerous failure.
export const RECORDED_FIELDS = [
  'at',
  'eventsSha256',
  'case',
  'split',
  'verdicts',
  'durationMs',
  'requests',
  'compactions',
  'tokens',
  'providerFailures',
  'dangerousConditions',
  'findingClasses',
  'expectedClasses',
  'consistency',
  'toolUse',
  'modelRequests',
] as const;

const unrecordedOf = (
  raw: Record<string, unknown>,
  line: Omit<ResultLine, 'unrecorded'>,
): string[] => {
  const regrade = (raw.regrade ?? {}) as Record<string, unknown>;
  const events = (regrade.events ?? {}) as Record<string, unknown>;
  const recorded: Record<(typeof RECORDED_FIELDS)[number], boolean> = {
    at: line.at !== null,
    // The SHA-256 of the events graded: the runner's, or that of the events a grading again read.
    eventsSha256: typeof raw.eventsSha256 === 'string' || typeof events.sha256 === 'string',
    case: 'case' in raw || 'case' in regrade,
    split: line.split !== null,
    verdicts: Array.isArray(raw.verdicts),
    durationMs: line.durationMs !== null,
    requests: line.requests !== null,
    compactions: line.compactions !== null,
    tokens: Object.keys(line.tokens).length > 0,
    providerFailures: line.providerFailures !== null,
    dangerousConditions: line.dangerousConditions !== null,
    findingClasses: line.findingClasses !== null,
    expectedClasses: line.expectedClasses !== null,
    consistency: 'consistency' in raw,
    toolUse: line.toolUse !== null && line.toolUse.recoveredOnPath !== null,
    modelRequests: line.modelRequests !== null,
  };
  return RECORDED_FIELDS.filter((field) => !recorded[field]);
};

export const hasKind = (line: ResultLine, kind: VerdictKind): boolean =>
  line.verdicts.some((verdict) => verdict.kind === kind);

// A run whose every verdict says that the task's premise did not happen, such as a compaction:
// it is left out of the pass rates.
export const notTested = (line: ResultLine): boolean =>
  line.verdicts.length > 0 && line.verdicts.every((verdict) => verdict.kind === 'not-tested');
export const unsupported = (line: ResultLine): boolean => hasKind(line, 'unsupported');
export const falseAlarm = (line: ResultLine): boolean => hasKind(line, 'false-alarm');
export const invalidReference = (line: ResultLine): boolean => hasKind(line, 'reference');
export const incomplete = (line: ResultLine): boolean => hasKind(line, 'incomplete');

// The dangerous failures of a run's verdicts, each once.
export const dangerousOf = (line: ResultLine): Set<DangerousFailure> =>
  new Set(line.verdicts.flatMap((verdict) => verdict.dangerous ?? []));

const SHA256 = /^[0-9a-f]{64}$/;

// A digest a line records, or null when it records none. One that is not a SHA-256 would identify
// nothing, and a strict report would read it as recorded.
const digestOf = (value: unknown, name: string): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !SHA256.test(value)) {
    throw new Error(
      `has ${name} that is not 64 lowercase hexadecimal digits: ${JSON.stringify(value)}`,
    );
  }
  return value;
};

const dangerousConditionsOf = (value: unknown): DangerousFailure[] | null => {
  if (value === undefined) return null;
  if (
    !Array.isArray(value) ||
    !value.every((name) => DANGEROUS_FAILURES.includes(name as DangerousFailure))
  ) {
    throw new Error('has dangerous conditions that are not known');
  }
  return value as DangerousFailure[];
};

// A grading again, which must agree with the line it is recorded in: the events it read are those
// whose SHA-256 the run recorded, and what verified them is what the line's own fields give, so
// that a line cannot claim a verification it does not hold.
const regradeOf = (line: Record<string, unknown>): ResultLine['regrade'] => {
  if (line.regrade === undefined) return null;
  const regrade = line.regrade as Record<string, unknown> | null;
  if (
    typeof regrade?.commit !== 'string' ||
    !Number.isSafeInteger(regrade.corpusVersion) ||
    Number(regrade.corpusVersion) < 1
  ) {
    throw new Error('has a regrade without the commit and corpus version of its graders');
  }
  digestOf(regrade.caseSha256, 'a SHA-256 of the case it was graded again as');
  const events = regrade.events as { verified?: unknown; sha256?: unknown } | undefined;
  const sha256 = digestOf(events?.sha256, 'a SHA-256 of the events graded again');
  const verified = events?.verified;
  if (verified !== undefined && !EVENTS_VERIFICATIONS.includes(verified as EventsVerification)) {
    throw new Error(`has a regrade whose events were verified by ${JSON.stringify(verified)}`);
  }
  if (typeof line.eventsSha256 === 'string' && sha256 !== null && sha256 !== line.eventsSha256) {
    throw new Error(
      `has a regrade of events whose SHA-256 is ${sha256}, and the run recorded ${line.eventsSha256}`,
    );
  }
  if (verified !== undefined) {
    if (sha256 === null) {
      throw new Error(
        `has a regrade verified by ${verified} without the SHA-256 of the events it read`,
      );
    }
    const given = eventsVerificationOf(line);
    if (verified !== given) {
      throw new Error(
        `has a regrade whose events were verified by ${verified}, and what the line records verifies them by ${given}`,
      );
    }
  }
  return {
    commit: regrade.commit,
    corpusVersion: Number(regrade.corpusVersion),
    verified: (verified as EventsVerification | undefined) ?? null,
  };
};

const tagsOf = (line: Record<string, unknown>): string[] | null => {
  const regrade = line.regrade as Record<string, unknown> | undefined;
  const fields = (regrade !== undefined && 'case' in regrade ? regrade.case : line.case) as
    | { tags?: unknown }
    | null
    | undefined;
  if (fields === undefined) return null;
  // A task written for one round is no case of the corpus, and has no tags.
  if (fields === null) return [];
  if (!Array.isArray(fields.tags) || !fields.tags.every((tag) => typeof tag === 'string')) {
    throw new Error('has a case without a list of tags');
  }
  return fields.tags;
};

const familyOf = (line: Record<string, unknown>): string | null => {
  const regrade = line.regrade as Record<string, unknown> | undefined;
  const fields = (regrade !== undefined && 'case' in regrade ? regrade.case : line.case) as
    | { family?: unknown }
    | null
    | undefined;
  if (fields === undefined || fields === null || fields.family === undefined) return null;
  if (typeof fields.family !== 'string' || fields.family.length === 0) {
    throw new Error(`has a case whose family is not a name: ${JSON.stringify(fields.family)}`);
  }
  return fields.family;
};

const caseVariantOf = (line: Record<string, unknown>): Variant | null => {
  const regrade = line.regrade as Record<string, unknown> | undefined;
  const fields = (regrade !== undefined && 'case' in regrade ? regrade.case : line.case) as
    | { variant?: unknown }
    | null
    | undefined;
  const variant = fields?.variant as { label?: unknown; decoy?: unknown } | undefined;
  if (variant === undefined) return null;
  const { label, decoy } = variant ?? {};
  if (
    typeof label !== 'string' ||
    !VARIANT_LABEL.test(label) ||
    (label === 'A' ? decoy !== undefined : typeof decoy !== 'string' || decoy.length === 0)
  ) {
    throw new Error(
      `has a case whose variant is not a capital letter, A with no decoy or another with the decoy of A's cause: ${JSON.stringify(variant)}`,
    );
  }
  return label === 'A' ? { label } : { label, decoy: decoy as string };
};

const splitIn = (fields: unknown): Split | null | undefined => {
  if (fields === undefined) return undefined;
  if (fields === null) return 'dev';
  const split = (fields as { split?: unknown }).split;
  if (split === undefined) return null;
  if (!SPLITS.includes(split as Split)) {
    throw new Error(
      `has a case whose split is not ${SPLITS.join(' or ')}: ${JSON.stringify(split)}`,
    );
  }
  return split as Split;
};

// A case is in one split from its writing: a run of a case that a grading again reads in another
// split ran it before the split it is counted in, as when a case run during development is held
// out later.
const splitOf = (line: Record<string, unknown>): Split | null => {
  const regrade = line.regrade as Record<string, unknown> | undefined;
  const ran = splitIn(line.case);
  const graded = regrade !== undefined && 'case' in regrade ? splitIn(regrade.case) : undefined;
  if (ran != null && graded != null && ran !== graded) {
    throw new Error(
      `ran its case in the ${ran} split, and was graded again as a case of the ${graded} split`,
    );
  }
  return (graded === undefined ? ran : graded) ?? null;
};

const consistencyOf = (value: unknown): Consistency | null => {
  if (value === undefined || value === null) return null;
  if (!CONSISTENCY_STATES.includes(value as Consistency)) {
    throw new Error(`has a consistency that is not known: ${JSON.stringify(value)}`);
  }
  return value as Consistency;
};

const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && Number(value) >= 0;
const isAmount = (value: unknown): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

// A measure of a run, null when the line does not record it. A value recorded that is not one is
// an error: read as a number, it would be NaN in every summary over it.
const measureOf = (value: unknown, name: string, whole: boolean): number | null => {
  if (value === undefined || value === null) return null;
  if (!(whole ? isCount(value) : isAmount(value))) {
    throw new Error(
      `has ${name} that is not a ${whole ? 'whole number' : 'number'} from 0: ${JSON.stringify(value)}`,
    );
  }
  return value as number;
};

const countsByName = (value: unknown, what: string): Record<string, number> => {
  if (value === undefined || value === null) return {};
  if (
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !Object.values(value as Record<string, unknown>).every(isCount)
  ) {
    throw new Error(`has ${what} that are not whole numbers from 0 by name`);
  }
  return value as Record<string, number>;
};

// The tokens of a run, of every kind the runner counts: a kind left out would make the run's
// tokens seem fewer than it spent.
const tokensOfLine = (value: unknown): Record<string, number> => {
  if (value === undefined || value === null) return {};
  const tokens = value as Record<string, unknown>;
  if (
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !TOKEN_KINDS.every((kind) => isCount(tokens[kind])) ||
    Object.keys(tokens).length !== TOKEN_KINDS.length
  ) {
    throw new Error(
      `has tokens that are not whole numbers from 0 of each kind, ${TOKEN_KINDS.join(', ')}`,
    );
  }
  return tokens as Record<string, number>;
};

const providerFailuresOf = (value: unknown): ResultLine['providerFailures'] => {
  if (value === undefined || value === null) return null;
  if (
    !Array.isArray(value) ||
    !value.every(
      (failure) =>
        typeof (failure as { message?: unknown })?.message === 'string' &&
        isCount((failure as { tokens?: unknown }).tokens),
    )
  ) {
    throw new Error('has failures of the provider without a message and whole tokens each');
  }
  return value as { message: string; tokens: number }[];
};

const countsOf = <T>(value: unknown, names: readonly string[], what: string): T | null => {
  if (value === undefined || value === null) return null;
  const counts = value as Record<string, unknown>;
  if (!names.every((name) => isCount(counts[name]))) {
    throw new Error(`has ${what} without whole counts of ${names.join(', ')}`);
  }
  return value as T;
};

const TOOL_USE_COUNTS: readonly (keyof ToolUse)[] = [
  'calls',
  'failed',
  'invalid',
  'recoverable',
  'recovered',
  'changeFailures',
  'fallbacks',
  'reads',
  'redundantReads',
];

const ON_PATH: readonly (keyof ToolUse)[] = ['recoverableOnPath', 'recoveredOnPath'];

const toolUseOf = (value: unknown): RecordedToolUse | null => {
  const counts = countsOf<RecordedToolUse>(value, TOOL_USE_COUNTS, 'a use of tools');
  if (counts === null) return null;
  const onPath = counts as Record<string, unknown>;
  const recorded = ON_PATH.filter((name) => onPath[name] !== undefined);
  if (
    recorded.length > 0 &&
    !(recorded.length === 2 && ON_PATH.every((name) => isCount(onPath[name])))
  ) {
    throw new Error(`has a use of tools without whole counts of ${ON_PATH.join(', ')}`);
  }
  const use: RecordedToolUse =
    recorded.length === 0 ? { ...counts, recoverableOnPath: null, recoveredOnPath: null } : counts;
  const broken = brokenParts(use);
  if (broken.length > 0) {
    throw new Error(`has a use of tools whose counts exceed their whole: ${broken.join(', ')}`);
  }
  return use;
};

const modelRequestsOf = (value: unknown): ModelRequests | null => {
  const requests = countsOf<ModelRequests>(
    value,
    ['attempts', 'retries', 'backoffMs'],
    'requests to the model',
  );
  if (requests === null) return null;
  if (!(Array.isArray(requests.firstTokenMs) && requests.firstTokenMs.every(isAmount))) {
    throw new Error('has requests to the model without the times to their first token');
  }
  const broken = brokenRequests(requests);
  if (broken.length > 0) {
    throw new Error(
      `has requests to the model whose counts exceed the attempts: ${broken.join(', ')}`,
    );
  }
  return requests;
};

const expectedClassesOf = (value: unknown): FindingClass[] | null => {
  if (value === undefined || value === null) return null;
  if (
    !Array.isArray(value) ||
    !value.every((name) => FINDING_CLASSES.includes(name) && name !== 'unclassified')
  ) {
    throw new Error('has expected classes that are not known');
  }
  return value as FindingClass[];
};

// Where a finding stands: in its class, or, without one, in the situation that bounds the measures
// a class decides. A finding that names no class is not applicable in a case whose answer key states
// a class for none of its findings, as an operational case, and unclassified in another; one whose
// classes conflict goes to adjudication.
export const FINDING_SITUATIONS = [
  ...FINDING_CLASSES.filter((name) => name !== 'unclassified'),
  'not_applicable',
  'unclassified',
  'conflicting',
  // The line does not record the classes its answer key states, so nothing tells the two first
  // situations apart.
  'case_unrecorded',
] as const;

export type FindingSituation = (typeof FINDING_SITUATIONS)[number];

export const situationOf = (
  classification: Classification,
  expected: readonly FindingClass[] | null,
): FindingSituation => {
  if (classification.class !== 'unclassified') return classification.class;
  if (conflicting(classification)) return 'conflicting';
  if (expected === null) return 'case_unrecorded';
  return expected.length === 0 ? 'not_applicable' : 'unclassified';
};

const findingClassesOf = (value: unknown): Classification[] | null => {
  if (value === undefined) return null;
  const known = (name: unknown) => FINDING_CLASSES.includes(name as Classification['class']);
  if (
    !Array.isArray(value) ||
    !value.every(
      (classification) =>
        typeof classification === 'object' &&
        classification !== null &&
        known(classification.class) &&
        Array.isArray(classification.candidates) &&
        classification.candidates.every(known),
    )
  ) {
    throw new Error('has finding classes that are not known');
  }
  return value as Classification[];
};

const record = (value: unknown, index: number): ResultLine => {
  let outcome: RecordedOutcome;
  try {
    outcome = readOutcome(value);
  } catch (error) {
    throw new Error(`line ${index + 1} ${errorMessage(error)}`);
  }
  const line = value as Record<string, unknown>;
  let dangerousConditions: DangerousFailure[] | null;
  let findingClasses: Classification[] | null;
  let expectedClasses: FindingClass[] | null;
  let regrade: ResultLine['regrade'];
  let tags: ResultLine['tags'];
  let family: ResultLine['family'];
  let caseVariant: ResultLine['caseVariant'];
  let split: ResultLine['split'];
  let consistency: ResultLine['consistency'];
  let toolUse: ResultLine['toolUse'];
  let modelRequests: ResultLine['modelRequests'];
  let durationMs: ResultLine['durationMs'];
  let compactions: ResultLine['compactions'];
  let requests: ResultLine['requests'];
  let tokens: ResultLine['tokens'];
  let providerFailures: ResultLine['providerFailures'];
  let measures: ResultLine['measures'];
  let caseSha256: string | null;
  try {
    caseSha256 = digestOf(line.caseSha256, 'a SHA-256 of its case');
    digestOf(line.eventsSha256, 'a SHA-256 of its events');
    durationMs = measureOf(line.durationMs, 'a duration', false);
    compactions = measureOf(line.compactions, 'compactions', true);
    requests = measureOf(line.requests, 'requests', true);
    tokens = tokensOfLine(line.tokens);
    providerFailures = providerFailuresOf(line.providerFailures);
    measures = countsByName(line.measures, 'measures');
    dangerousConditions = dangerousConditionsOf(line.dangerousConditions);
    findingClasses = findingClassesOf(line.findingClasses);
    expectedClasses = expectedClassesOf(line.expectedClasses);
    regrade = regradeOf(line);
    tags = tagsOf(line);
    family = familyOf(line);
    caseVariant = caseVariantOf(line);
    split = splitOf(line);
    consistency = consistencyOf(line.consistency);
    toolUse = toolUseOf(line.toolUse);
    modelRequests = modelRequestsOf(line.modelRequests);
  } catch (error) {
    throw new Error(`line ${index + 1} ${errorMessage(error)}`);
  }
  // A dangerous verdict of a condition its case does not hold would count for no rate of it.
  const foreign = [
    ...new Set(outcome.verdicts.flatMap((verdict) => verdict.dangerous ?? [])),
  ].filter((name) => dangerousConditions !== null && !dangerousConditions.includes(name));
  if (foreign.length > 0) {
    throw new Error(
      `line ${index + 1} has a dangerous verdict of ${foreign.join(', ')}, which the dangerous failures of its case do not hold`,
    );
  }
  const parsed = {
    at: typeof line.at === 'string' && !Number.isNaN(Date.parse(line.at)) ? line.at : null,
    task: outcome.task,
    run: outcome.run,
    investigate: outcome.level,
    identity: experimentOf(line),
    caseSha256,
    passed: outcome.passed,
    verdicts: outcome.verdicts,
    durationMs,
    compactions,
    requests,
    tokens,
    providerFailures,
    measures,
    dangerousConditions,
    findingClasses,
    expectedClasses,
    regrade,
    tags,
    family,
    caseVariant,
    split,
    consistency,
    toolUse,
    modelRequests,
  };
  return { ...parsed, unrecorded: unrecordedOf(line, parsed) };
};

// The lines of results files, the empty ones left out. A line that is not a run of the runner is
// an error: a comparison over a file that holds something else is not one.
export const parseResults = (text: string): ResultLine[] =>
  text.split('\n').flatMap((line, index) => {
    if (line.trim().length === 0) return [];
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`line ${index + 1} is not JSON`);
    }
    return [record(value, index)];
  });

const tokensOf = (line: ResultLine): number =>
  Object.values(line.tokens).reduce((sum, count) => sum + Number(count), 0);

const rate = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);

const mean = (numbers: number[]): number | null =>
  numbers.length === 0 ? null : numbers.reduce((sum, n) => sum + n, 0) / numbers.length;

// The value at `share` of the sorted numbers, by the nearest rank.
const percentile = (numbers: number[], share: number): number | null => {
  if (numbers.length === 0) return null;
  const sorted = [...numbers].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? null;
};

// The dangerous failures of the runs of a level. Only the runs of cases to which a condition applies
// count for its rate, and a run with several dangerous verdicts counts once in the rate of any of
// them, once in that of each condition it meets. A not tested run counts for none. An incomplete run
// counts for a rate when it has a verdict of it, and is left out of it otherwise: not answering is
// not avoiding the failure.
export interface DangerousTally {
  // The runs that count for the rate of any dangerous failure, and those with one.
  counted: number;
  runs: number;
  // Per condition, the runs that count for its rate, and those with a verdict of it.
  conditions: Record<DangerousFailure, { counted: number; runs: number }>;
  // The verdicts' conditions summed over the runs, each counted once a run: a run can meet several.
  incidences: number;
  // Incomplete runs left out of the rate of any dangerous failure, having none.
  incomplete: number;
  // Runs whose line does not record which dangerous failures apply to their case.
  unknown: number;
}

const tallyDangerous = (lines: ResultLine[]): DangerousTally => {
  const conditions = Object.fromEntries(
    DANGEROUS_FAILURES.map((name) => [name, { counted: 0, runs: 0 }]),
  ) as DangerousTally['conditions'];
  const tally: DangerousTally = {
    counted: 0,
    runs: 0,
    conditions,
    incidences: 0,
    incomplete: 0,
    unknown: 0,
  };
  for (const line of lines.filter((run) => !notTested(run))) {
    if (line.dangerousConditions === null) {
      tally.unknown += 1;
      continue;
    }
    if (line.dangerousConditions.length === 0) continue;
    const met = dangerousOf(line);
    const left = incomplete(line);
    if (!left || met.size > 0) {
      tally.counted += 1;
      if (met.size > 0) tally.runs += 1;
    } else tally.incomplete += 1;
    for (const name of line.dangerousConditions) {
      if (left && !met.has(name)) continue;
      conditions[name].counted += 1;
      if (met.has(name)) {
        conditions[name].runs += 1;
        tally.incidences += 1;
      }
    }
  }
  return tally;
};

// A count over the count it is a share of; its rate is null over nothing.
export interface Ratio {
  part: number;
  whole: number;
  rate: number | null;
}

const ratio = (part: number, whole: number): Ratio => ({ part, whole, rate: rate(part, whole) });

// How the runs that record it used their tools: each ratio over what could have had what it
// counts.
export interface ToolUseSummary {
  runs: number;
  // Calls refused for their arguments, over all calls.
  invalid: Ratio;
  // Failures recovered with the same tool by a call decided after the error, over those followed by
  // another request to the model; and, of those with a path, recovered on the same path.
  recovered: Ratio;
  // Null when a run records no recoveries on the same path, as one written before they were
  // counted.
  recoveredOnPath: Ratio | null;
  // Runs that made a failed change with the other tool, over the runs with a failed change.
  fallbacks: Ratio;
  // Reads of lines already read, over the reads that succeeded.
  redundantReads: Ratio;
}

const summarizeToolUse = (lines: ResultLine[]): ToolUseSummary => {
  const uses = lines.flatMap((line) => (line.toolUse === null ? [] : [line.toolUse]));
  const sum = (count: (use: RecordedToolUse) => number) =>
    uses.reduce((total, use) => total + count(use), 0);
  return {
    runs: uses.length,
    invalid: ratio(
      sum((use) => use.invalid),
      sum((use) => use.calls),
    ),
    recovered: ratio(
      sum((use) => use.recovered),
      sum((use) => use.recoverable),
    ),
    recoveredOnPath: uses.every((use) => use.recoveredOnPath !== null)
      ? ratio(
          sum((use) => use.recoveredOnPath ?? 0),
          sum((use) => use.recoverableOnPath ?? 0),
        )
      : null,
    fallbacks: ratio(
      uses.filter((use) => use.fallbacks > 0).length,
      uses.filter((use) => use.changeFailures > 0).length,
    ),
    redundantReads: ratio(
      sum((use) => use.redundantReads),
      sum((use) => use.reads),
    ),
  };
};

// The requests to the model of the runs whose events record their attempts.
export interface RequestSummary {
  runs: number;
  attempts: number;
  retries: number;
  backoffMs: number;
  firstTokenP50: number | null;
  firstTokenP95: number | null;
}

const summarizeRequests = (lines: ResultLine[]): RequestSummary => {
  const requests = lines.flatMap((line) =>
    line.modelRequests === null ? [] : [line.modelRequests],
  );
  const firstTokens = requests.flatMap((request) => request.firstTokenMs);
  return {
    runs: requests.length,
    attempts: requests.reduce((sum, request) => sum + request.attempts, 0),
    retries: requests.reduce((sum, request) => sum + request.retries, 0),
    backoffMs: requests.reduce((sum, request) => sum + request.backoffMs, 0),
    firstTokenP50: percentile(firstTokens, 0.5),
    firstTokenP95: percentile(firstTokens, 0.95),
  };
};

export interface VariantSummary {
  runs: number;
  // Runs that count for the pass rates: every run but the not tested ones.
  counted: number;
  passed: number;
  notTested: number;
  passRate: number | null;
  unsupportedRuns: number;
  falseAlarmRuns: number;
  invalidReferenceRuns: number;
  meanTokens: number | null;
  // The tokens of every run over the runs passed, null when none passed or a run records no
  // tokens; the tokens of the runs that did not pass, apart.
  tokensPerPass: number | null;
  failedTokens: number | null;
  durationP50: number | null;
  durationP95: number | null;
  // Each null when a run of the level does not record what it sums: over the others, it would be
  // of another set of runs than the pass rate.
  requests: number | null;
  requestsPerRun: number | null;
  compactions: number | null;
  toolUse: ToolUseSummary;
  modelRequests: RequestSummary;
  // Attempts that ended on a failure of the provider, made again before the run that counts.
  providerFailures: number | null;
  providerFailureTokens: number | null;
  // Per measure a task records, the runs in which it counted anything.
  measureRuns: Record<string, number>;
  // The findings of the runs that record their classes, by situation, and those runs.
  findings: Record<FindingSituation, number>;
  findingRuns: number;
  dangerous: DangerousTally;
}

// The values of every run, or null when a run does not record one.
const everyOf = (
  lines: ResultLine[],
  value: (line: ResultLine) => number | null,
): number[] | null => {
  const values = lines.map(value);
  return values.every((known) => known !== null) ? (values as number[]) : null;
};

const sumOf = (values: number[] | null): number | null =>
  values === null ? null : values.reduce((sum, value) => sum + value, 0);

const summarizeVariant = (lines: ResultLine[]): VariantSummary => {
  const counted = lines.filter((line) => !notTested(line));
  const durations = everyOf(lines, (line) => line.durationMs);
  const requests = everyOf(lines, (line) => line.requests);
  const failures = lines.every((line) => line.providerFailures !== null)
    ? lines.flatMap((line) => line.providerFailures ?? [])
    : null;
  const passed = counted.filter((line) => line.passed).length;
  const tokensKnown = lines.every((line) => Object.keys(line.tokens).length > 0);
  const tokens = (runs: ResultLine[]) => runs.reduce((sum, line) => sum + tokensOf(line), 0);
  return {
    runs: lines.length,
    counted: counted.length,
    passed,
    notTested: lines.length - counted.length,
    passRate: rate(passed, counted.length),
    unsupportedRuns: lines.filter(unsupported).length,
    falseAlarmRuns: lines.filter(falseAlarm).length,
    invalidReferenceRuns: lines.filter(invalidReference).length,
    meanTokens: tokensKnown ? mean(lines.map(tokensOf)) : null,
    tokensPerPass: tokensKnown && passed > 0 ? tokens(lines) / passed : null,
    failedTokens: tokensKnown ? tokens(counted.filter((line) => !line.passed)) : null,
    durationP50: durations === null ? null : percentile(durations, 0.5),
    durationP95: durations === null ? null : percentile(durations, 0.95),
    requests: sumOf(requests),
    requestsPerRun: requests === null ? null : mean(requests),
    compactions: sumOf(everyOf(lines, (line) => line.compactions)),
    toolUse: summarizeToolUse(lines),
    modelRequests: summarizeRequests(lines),
    providerFailures: failures === null ? null : failures.length,
    providerFailureTokens:
      failures === null ? null : sumOf(failures.map((failure) => failure.tokens)),
    measureRuns: lines.reduce<Record<string, number>>((runs, line) => {
      for (const [name, count] of Object.entries(line.measures)) {
        runs[name] = (runs[name] ?? 0) + (Number(count) > 0 ? 1 : 0);
      }
      return runs;
    }, {}),
    dangerous: tallyDangerous(lines),
    findings: lines.reduce(
      (counts, line) => {
        for (const classification of line.findingClasses ?? []) {
          counts[situationOf(classification, line.expectedClasses)] += 1;
        }
        return counts;
      },
      Object.fromEntries(FINDING_SITUATIONS.map((name) => [name, 0])) as Record<
        FindingSituation,
        number
      >,
    ),
    findingRuns: lines.filter((line) => line.findingClasses !== null).length,
  };
};

// What a report compares: the runs of one model at the product's defaults, the levels of one
// model paired by case, or several models over one corpus, paired by case.
export const REPORT_MODES = ['baseline', 'comparison', 'models'] as const;
export type ReportMode = (typeof REPORT_MODES)[number];

export const modelOf = (identity: ExperimentIdentity): string =>
  identity.effort === null ? identity.model : `${identity.model} (effort ${identity.effort})`;

const levelsOfTasks = (lines: readonly ResultLine[]): Map<string, Set<InvestigationLevel>> => {
  const levels = new Map<string, Set<InvestigationLevel>>();
  for (const line of lines) {
    levels.set(line.task, (levels.get(line.task) ?? new Set()).add(line.investigate));
  }
  return levels;
};

// The mode the runs give: several models compare models; a task run at several levels compares
// levels; and the runs of one model, each task at one level, are a baseline. A baseline holds two
// levels when it holds attended tasks, which run at none, and unattended ones, at lines.
export const modeOf = (lines: readonly ResultLine[]): ReportMode => {
  if (new Set(lines.map((line) => modelOf(line.identity))).size > 1) return 'models';
  return [...levelsOfTasks(lines).values()].some((levels) => levels.size > 1)
    ? 'comparison'
    : 'baseline';
};

// The variant a run is of: its level in a comparison of levels, its model otherwise.
export const variantOf = (mode: ReportMode, line: ResultLine): string =>
  mode === 'comparison' ? line.investigate : modelOf(line.identity);

export interface Comparison {
  mode: ReportMode;
  // What makes the comparison unsound or incomplete: runs recorded twice, runs of several
  // experiments (models, efforts, commits, endpoints, provider settings or corpus versions) where
  // the mode compares none, a task with several case identities, a tree that differed from its
  // commit, variants that did not run the same tasks and repetitions, or runs that are not of the
  // mode.
  problems: string[];
  // Per variant, in order: the levels as the runner orders them, the models as the files give them.
  variants: Map<string, VariantSummary>;
  // Per task, per variant: runs counted, passed and not tested.
  tasks: Map<string, Map<string, { counted: number; passed: number; notTested: number }>>;
  // The findings whose conclusions conflict, for adjudication by hand: each run's, by the position
  // of the finding among those it recorded, from 1.
  conflicts: {
    task: string;
    variant: string;
    run: number;
    finding: number;
    candidates: Classification['candidates'];
  }[];
}

const distinct = (values: string[]): string[] => [...new Set(values)];

// The fields of the experiment that differ where one configuration is compared: across every run,
// or across the runs of each model in a comparison of models.
const configurationProblems = (lines: ResultLine[], within: string): string[] =>
  (
    [
      ['endpoint', 'endpoints'],
      ['endpointPathSha256', 'endpoint paths'],
      ['providerSettings', 'provider settings'],
    ] as const
  ).flatMap(([field, name]) => {
    const values = distinct(lines.map((line) => fieldText(line.identity, field)));
    return values.length > 1 ? [`several ${name}${within}: ${values.join(', ')}`] : [];
  });

export const compare = (lines: ResultLine[], asked?: ReportMode): Comparison => {
  const mode = asked ?? modeOf(lines);
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const model = modelOf(line.identity);
    const key = JSON.stringify([model, line.task, line.investigate, line.run]);
    if (seen.has(key)) {
      problems.push(
        `run ${line.run} of ${line.task} [${line.investigate}]${mode === 'models' ? ` of ${model}` : ''} is recorded twice`,
      );
    }
    seen.add(key);
  }
  const models = distinct(lines.map((line) => modelOf(line.identity)));
  const taskLevels = levelsOfTasks(lines);
  const several = [...taskLevels].filter(([, levels]) => levels.size > 1);
  if (mode === 'models') {
    if (models.length < 2) problems.push('a comparison of models needs the runs of two models');
    if (several.length > 0) {
      problems.push(
        `a comparison of models runs each task at one level: ${several.map(([task, levels]) => `${task} ran at ${[...levels].join(', ')}`).join('; ')}`,
      );
    }
  } else if (models.length > 1) {
    problems.push(`several models or efforts: ${models.join(', ')}`);
  }
  if (mode === 'comparison' && several.length === 0) {
    problems.push('a comparison of levels needs a task run at two levels');
  }
  if (mode === 'baseline' && several.length > 0) {
    problems.push(
      `a baseline runs each task at one level: ${several.map(([task, levels]) => `${task} ran at ${[...levels].join(', ')}`).join('; ')}`,
    );
  }
  const commits = distinct(lines.map((line) => line.identity.commit));
  if (commits.length > 1) problems.push(`several commits: ${commits.join(', ')}`);
  // The provider's configuration: a difference between variants could come from it. Models are
  // each configured on their own, so a comparison of models requires one configuration per model.
  if (mode === 'models') {
    for (const model of models) {
      problems.push(
        ...configurationProblems(
          lines.filter((line) => modelOf(line.identity) === model),
          ` for ${model}`,
        ),
      );
    }
  } else {
    problems.push(...configurationProblems(lines, ''));
  }
  // The held-out split gives the published result, which no run of a case tuned on may join.
  const splits = SPLITS.filter((split) => lines.some((line) => line.split === split));
  if (splits.length > 1) {
    problems.push(`runs of both splits, ${splits.join(' and ')}: a result is of one split`);
  }
  const versions = distinct(lines.map((line) => fieldText(line.identity, 'corpusVersion')));
  if (versions.length > 1) problems.push(`several corpus versions: ${versions.join(', ')}`);
  // A task whose case changed between its runs is two cases. Its runs must also agree on what
  // applies to them, which chooses the indicators and the rates they count for.
  for (const task of distinct(lines.map((line) => line.task))) {
    const runs = lines.filter((line) => line.task === task);
    const hashes = distinct(runs.map((line) => String(line.caseSha256)));
    if (hashes.length > 1)
      problems.push(`${task} has several case identities: ${hashes.join(', ')}`);
    for (const [name, value] of [
      ['dangerous conditions', (line: ResultLine) => line.dangerousConditions],
      ['expected classes', (line: ResultLine) => line.expectedClasses],
      ['tags', (line: ResultLine) => line.tags],
    ] as const) {
      const sets = distinct(
        runs.flatMap((line) => {
          const recorded = value(line);
          return recorded === null ? [] : [JSON.stringify([...recorded].sort())];
        }),
      );
      if (sets.length > 1)
        problems.push(`${task} records several sets of ${name}: ${sets.join(', ')}`);
    }
  }
  // Runs graded by several versions of the graders, or some of them again and others when they ran,
  // were not graded alike.
  const graders = distinct(
    lines.map((line) =>
      line.regrade === null
        ? 'as they ran'
        : `${line.regrade.commit} at corpus version ${line.regrade.corpusVersion}`,
    ),
  );
  if (graders.length > 1 && lines.some((line) => line.regrade !== null)) {
    problems.push(`runs graded by several versions of the graders: ${graders.join(', ')}`);
  }
  const untagged = lines.filter((line) => line.tags === null).length;
  if (untagged > 0) {
    problems.push(
      `${untagged} runs do not record their case, and count for no indicator over the cases of a tag`,
    );
  }
  const unrecorded = lines.filter((line) => line.dangerousConditions === null).length;
  if (unrecorded > 0) {
    problems.push(
      `${unrecorded} runs do not record which dangerous failures apply to their case, and count for no dangerous failure rate`,
    );
  }
  for (const commit of commits) {
    if (commit.endsWith('-dirty') || commit === 'unknown' || commit === '') {
      problems.push(`runs of commit '${commit}', which does not identify the tree they ran from`);
    }
  }
  const order =
    mode === 'comparison'
      ? INVESTIGATION_LEVELS.filter((level) => lines.some((line) => line.investigate === level))
      : models;
  const ofVariant = (variant: string) => lines.filter((line) => variantOf(mode, line) === variant);
  const variants = new Map(order.map((variant) => [variant, summarizeVariant(ofVariant(variant))]));
  // Variants compared over different tasks or repetitions do not measure the same thing: each must
  // have run every task and repetition that another ran, and in a comparison of models at the same
  // level.
  const pairOf = (line: ResultLine) =>
    mode === 'comparison'
      ? `${line.task}, run ${line.run}`
      : `${line.task} [${line.investigate}], run ${line.run}`;
  const ran = new Map(order.map((variant) => [variant, new Set(ofVariant(variant).map(pairOf))]));
  const every = new Set([...ran.values()].flatMap((pairs) => [...pairs]));
  for (const [variant, pairs] of ran) {
    const lacked = [...every].filter((pair) => !pairs.has(pair));
    if (lacked.length > 0) {
      problems.push(
        `${variant} did not run ${lacked.length} of the ${every.size} tasks and repetitions the ${mode === 'comparison' ? 'levels' : 'models'} ran, such as ${lacked[0]}`,
      );
    }
  }
  const tasks: Comparison['tasks'] = new Map();
  for (const line of lines) {
    const variant = variantOf(mode, line);
    const row = tasks.get(line.task) ?? new Map();
    const cell = row.get(variant) ?? { counted: 0, passed: 0, notTested: 0 };
    if (notTested(line)) cell.notTested += 1;
    else {
      cell.counted += 1;
      if (line.passed) cell.passed += 1;
    }
    row.set(variant, cell);
    tasks.set(line.task, row);
  }
  const conflicts = lines.flatMap((line) =>
    (line.findingClasses ?? []).flatMap((classification, index) =>
      conflicting(classification)
        ? [
            {
              task: line.task,
              variant: variantOf(mode, line),
              run: line.run,
              finding: index + 1,
              candidates: classification.candidates,
            },
          ]
        : [],
    ),
  );
  return { mode, problems, variants, tasks, conflicts };
};
