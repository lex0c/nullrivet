import { createHash } from 'node:crypto';

// What a run is made with besides its task, level and repetition. The runner resumes only the
// recorded runs of the same identity, keeps the events of each identity in a directory of its own,
// and the report compares only runs of one identity: two runs that differ in any of these fields
// are of different evaluations.
export interface RunIdentity {
  model: string;
  effort: string | null;
  commit: string;
  endpoint: string | null;
  endpointPathSha256: string | null;
  providerSettings: Record<string, string>;
}

export const IDENTITY_FIELDS = [
  'model',
  'effort',
  'commit',
  'endpoint',
  'endpointPathSha256',
  'providerSettings',
] as const satisfies readonly (keyof RunIdentity)[];

const nullableString = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

const settingsOf = (value: unknown): Record<string, string> =>
  typeof value === 'object' && value !== null
    ? Object.fromEntries(Object.entries(value).map(([name, setting]) => [name, String(setting)]))
    : {};

// The identity a line of results records. A field the line lacks was not recorded by the runner
// that wrote it, and reads as empty.
export const identityOf = (record: Record<string, unknown>): RunIdentity => ({
  model: String(record.model),
  effort: nullableString(record.effort),
  commit: String(record.commit ?? ''),
  endpoint: nullableString(record.endpoint),
  endpointPathSha256: nullableString(record.endpointPathSha256),
  providerSettings: settingsOf(record.providerSettings),
});

// One field of an identity as text, the settings sorted by name.
export const fieldText = (
  identity: RunIdentity,
  field: (typeof IDENTITY_FIELDS)[number],
): string =>
  field === 'providerSettings'
    ? JSON.stringify(Object.entries(identity.providerSettings).sort())
    : JSON.stringify(identity[field]);

// The identity as one string: two identities are the same when their keys are.
export const identityKey = (identity: RunIdentity): string =>
  IDENTITY_FIELDS.map((field) => fieldText(identity, field)).join('\n');

// The name of the directory that holds an identity's events: the first 16 hexadecimal digits of
// the SHA-256 of its key. The results line of each run records the file of its events.
export const identityHash = (identity: RunIdentity): string =>
  createHash('sha256').update(identityKey(identity)).digest('hex').slice(0, 16);
