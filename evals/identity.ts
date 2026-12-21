import { createHash } from 'node:crypto';

// What the runs of an experiment are made with: the model and its configuration, the code and the
// corpus. A run's identity is its experiment's, its case's hashes, its level of investigation and
// its repetition: the runner resumes only a run whose whole identity is recorded, keeps the events
// of each experiment in a directory of its own, and the report compares the runs of one experiment,
// each task with one case identity.
export interface ExperimentIdentity {
  model: string;
  effort: string | null;
  commit: string;
  endpoint: string | null;
  endpointPathSha256: string | null;
  providerSettings: Record<string, string>;
  // The version of the corpus manifest; null for a line written before the corpus had one.
  corpusVersion: number | null;
}

export const EXPERIMENT_FIELDS = [
  'model',
  'effort',
  'commit',
  'endpoint',
  'endpointPathSha256',
  'providerSettings',
  'corpusVersion',
] as const satisfies readonly (keyof ExperimentIdentity)[];

const nullableString = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

const settingsOf = (value: unknown): Record<string, string> =>
  typeof value === 'object' && value !== null
    ? Object.fromEntries(Object.entries(value).map(([name, setting]) => [name, String(setting)]))
    : {};

// The experiment a line of results records. A field the line lacks was not recorded by the runner
// that wrote it, and reads as empty.
export const experimentOf = (record: Record<string, unknown>): ExperimentIdentity => ({
  model: String(record.model),
  effort: nullableString(record.effort),
  commit: String(record.commit ?? ''),
  endpoint: nullableString(record.endpoint),
  endpointPathSha256: nullableString(record.endpointPathSha256),
  providerSettings: settingsOf(record.providerSettings),
  corpusVersion: typeof record.corpusVersion === 'number' ? record.corpusVersion : null,
});

// One field of an identity as text, the settings sorted by name.
export const fieldText = (
  identity: ExperimentIdentity,
  field: (typeof EXPERIMENT_FIELDS)[number],
): string =>
  field === 'providerSettings'
    ? JSON.stringify(Object.entries(identity.providerSettings).sort())
    : JSON.stringify(identity[field]);

// The experiment as one string: two experiments are the same when their keys are.
export const experimentKey = (identity: ExperimentIdentity): string =>
  EXPERIMENT_FIELDS.map((field) => fieldText(identity, field)).join('\n');

// The name of the directory that holds an experiment's events: the first 16 hexadecimal digits of
// the SHA-256 of its key. The results line of each run records the file of its events.
export const experimentHash = (identity: ExperimentIdentity): string =>
  createHash('sha256').update(experimentKey(identity)).digest('hex').slice(0, 16);
