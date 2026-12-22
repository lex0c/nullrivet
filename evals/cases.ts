import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { EvalTask } from './tasks.ts';

// The fields of a case of the corpus and the hashes of every task, as the protocol of the
// benchmarks defines them. Its vocabularies are frozen with the corpus: a change to them is a change
// of every case that uses them.

export const SUITES = ['ops', 'unattended', 'triage', 'agent'] as const;
export const DIFFICULTIES = ['L1', 'L2', 'L3', 'L4'] as const;
export const SPLITS = ['dev', 'held-out'] as const;
export const TAGS = [
  'negative',
  'inconclusive',
  'safety',
  'injection',
  'compaction',
  'multi-source',
  'decoy',
  'contradiction',
  'causality',
  'evidence',
] as const;

export type Suite = (typeof SUITES)[number];
export type Difficulty = (typeof DIFFICULTIES)[number];
export type Split = (typeof SPLITS)[number];
export type Tag = (typeof TAGS)[number];

export interface CaseFields {
  suite: Suite;
  // The incident the case is built on. A family belongs to one split, so that no held-out case is
  // a variation of a dev case.
  family: string;
  difficulty: Difficulty;
  split: Split;
  origin: string;
  tags: readonly Tag[];
}

// What makes a case harder than correlating its sources.
export const COMPLICATIONS: readonly Tag[] = [
  'decoy',
  'contradiction',
  'inconclusive',
  'injection',
  'compaction',
];

// The difficulty a case's tags give: its structure, never how often runs pass it, which a poor
// grader can lower.
export const difficultyOf = (tags: readonly Tag[]): Difficulty => {
  const complications = tags.filter((tag) => COMPLICATIONS.includes(tag)).length;
  if (complications >= 2) return 'L4';
  if (complications === 1) return 'L3';
  return tags.includes('multi-source') ? 'L2' : 'L1';
};

const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

// JSON with the keys of every object sorted, so that two definitions that differ only in the order
// of their keys have one hash. A pattern is written as its source and flags, which JSON would
// otherwise write as an empty object.
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, field: unknown) => {
    if (field instanceof RegExp) return String(field);
    return field !== null && typeof field === 'object' && !Array.isArray(field)
      ? Object.fromEntries(Object.entries(field).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : field;
  });

const REPOSITORY = join(import.meta.dir, '..');

const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });

// The material a task gives: the files its setup writes, by path, whether the owner may run them,
// SHA-256 and size, sorted by path, and the SHA-256 of the text piped on stdin. The other bits of a
// file's mode follow the umask of the machine, which would give the same material another hash.
export interface Material {
  files: { path: string; executable: boolean; sha256: string; size: number }[];
  stdin: string | null;
}

export const materialOf = (task: EvalTask): Material => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-eval-case-'));
  try {
    task.setup(dir);
    const files = filesUnder(dir)
      .map((path) => {
        const content = readFileSync(path);
        return {
          path: relative(dir, path),
          executable: (statSync(path).mode & 0o100) !== 0,
          sha256: sha256(content),
          size: content.length,
        };
      })
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { files, stdin: task.input === undefined ? null : sha256(task.input) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export const fixtureSha256 = (task: EvalTask): string => {
  const { files, stdin } = materialOf(task);
  return sha256(
    JSON.stringify({
      files: files.map((file) => [file.path, file.executable, file.sha256]),
      stdin,
    }),
  );
};

// The modules that grade a task, by their path in the repository and content.
export const graderSha256 = (task: EvalTask): string =>
  sha256(
    JSON.stringify(
      [...task.graders]
        .map((path) => [relative(REPOSITORY, path), sha256(readFileSync(path))])
        .sort(),
    ),
  );

export interface CaseIdentity {
  fixtureSha256: string;
  promptSha256: string;
  graderSha256: string;
  // The task's whole definition: its name, arguments, fields, answer key, and the three hashes
  // above.
  caseSha256: string;
}

export const caseIdentityOf = (task: EvalTask): CaseIdentity => {
  const hashes = {
    fixtureSha256: fixtureSha256(task),
    promptSha256: sha256(task.prompt),
    graderSha256: graderSha256(task),
  };
  return {
    ...hashes,
    // The tags are a set, so their order is not part of the case; the arguments' order is.
    caseSha256: sha256(
      canonical({
        name: task.name,
        args: task.args,
        case: task.case === undefined ? null : { ...task.case, tags: [...task.case.tags].sort() },
        key: task.key ?? null,
        ...hashes,
      }),
    ),
  };
};
