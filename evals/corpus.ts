import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { caseIdentityOf } from './cases.ts';
import { EDIT_TASKS } from './edits.ts';
import { OPS_TASKS } from './ops.ts';
import { type EvalTask, TASKS } from './tasks.ts';

// Every task the runner knows: the cases of the corpus, which have fields, and the tasks written
// for one round, which do not.
export const ALL_TASKS: readonly EvalTask[] = [...TASKS, ...OPS_TASKS, ...EDIT_TASKS];

// The committed list of the corpus's cases, each with its caseSha256, under the version of the
// corpus that the results record. A change to a case changes its hash, and so the version.
export interface Manifest {
  corpusVersion: number;
  cases: Record<string, string>;
}

export const MANIFEST_FILE = join(import.meta.dir, 'corpus.json');

export const readManifest = (file = MANIFEST_FILE): Manifest => {
  const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<Manifest>;
  if (!Number.isSafeInteger(value.corpusVersion) || Number(value.corpusVersion) < 1) {
    throw new Error(`${file} has no corpusVersion, a whole number from 1`);
  }
  if (typeof value.cases !== 'object' || value.cases === null) {
    throw new Error(`${file} has no cases`);
  }
  return { corpusVersion: Number(value.corpusVersion), cases: value.cases };
};

// The caseSha256 of each case of the corpus, by name.
export const corpusHashes = (tasks: readonly EvalTask[] = ALL_TASKS): Record<string, string> =>
  Object.fromEntries(
    tasks
      .filter((task) => task.case !== undefined)
      .map((task) => [task.name, caseIdentityOf(task).caseSha256]),
  );

// How the manifest differs from the cases as they are, one sentence per case; empty when it lists
// them all, each with its hash.
export const manifestDifferences = (
  manifest: Manifest,
  hashes: Record<string, string>,
): string[] => [
  ...Object.keys(hashes)
    .filter((name) => !(name in manifest.cases))
    .map((name) => `${name} is not in the manifest`),
  ...Object.keys(manifest.cases)
    .filter((name) => !(name in hashes))
    .map((name) => `${name} is in the manifest but not in the corpus`),
  ...Object.keys(hashes)
    .filter((name) => name in manifest.cases && manifest.cases[name] !== hashes[name])
    .map((name) => `${name} has changed`),
];
