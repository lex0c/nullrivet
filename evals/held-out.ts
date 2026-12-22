import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { caseIdentityOf, materialOf } from './cases.ts';
import type { EvalTask } from './tasks.ts';

// The held-out split as the final round of the benchmarks runs it: the record of its frozen cases,
// and what keeps it apart from the dev split. A held-out case is frozen before the final round and
// changes in no way after it, and the two splits share no incident, so that no prompt or runbook
// tuned on a dev case was tuned on a held-out one.

export const HELD_OUT_FILE = join(import.meta.dir, 'held-out.json');

const SHA256 = /^[0-9a-f]{64}$/;

export interface HeldOutRecord {
  // The caseSha256 of each held-out case at its freeze, by name.
  frozen: Record<string, string>;
}

export const parseHeldOut = (text: string): HeldOutRecord => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('the record of the held-out split is not JSON');
  }
  const frozen = (value as { frozen?: unknown } | null)?.frozen as Record<string, unknown> | null;
  if (
    typeof frozen !== 'object' ||
    frozen === null ||
    Array.isArray(frozen) ||
    !Object.values(frozen).every((hash) => typeof hash === 'string' && SHA256.test(hash))
  ) {
    throw new Error(
      'the record of the held-out split has no `frozen` cases, each with its SHA-256, 64 lowercase hexadecimal digits',
    );
  }
  return { frozen: frozen as Record<string, string> };
};

export const readHeldOut = (file = HELD_OUT_FILE): HeldOutRecord =>
  parseHeldOut(readFileSync(file, 'utf8'));

const isHeldOut = (task: EvalTask): boolean => task.case?.split === 'held-out';

// What makes the record other than the frozen held-out cases as they are: a name of no held-out
// case of the corpus, and a case changed since its freeze.
export const freezeProblems = (record: HeldOutRecord, tasks: readonly EvalTask[]): string[] =>
  Object.entries(record.frozen).flatMap(([name, hash]) => {
    const task = tasks.find((candidate) => candidate.name === name);
    if (task === undefined) return [`${name} is frozen and is no case of the corpus`];
    if (!isHeldOut(task)) return [`${name} is frozen and is not a held-out case`];
    return caseIdentityOf(task).caseSha256 === hash
      ? []
      : [`${name} has changed since its freeze, after which a held-out case changes in no way`];
  });

// The incidents the two splits share: a family declared in both; an origin that names the scenario
// a case was built from, as `aletheia:<scenario>`, declared in both; and a file of a held-out case's
// material, or the text it pipes, that a dev case gives too, which would make it a variation of
// that case whatever its family. An empty file holds no incident.
export const sharedIncidents = (tasks: readonly EvalTask[]): string[] => {
  const cases = tasks.filter((task) => task.case !== undefined);
  const problems: string[] = [];
  for (const [what, of] of [
    ['family', (task: EvalTask) => task.case?.family],
    [
      'origin',
      (task: EvalTask) => (task.case?.origin.includes(':') ? task.case.origin : undefined),
    ],
  ] as const) {
    const groups = new Map<string, EvalTask[]>();
    for (const task of cases) {
      const name = of(task);
      if (name !== undefined) groups.set(name, [...(groups.get(name) ?? []), task]);
    }
    for (const [name, members] of groups) {
      if (members.some(isHeldOut) && !members.every(isHeldOut)) {
        problems.push(
          `the ${what} ${name} is in both splits: ${members.map((task) => task.name).join(', ')}`,
        );
      }
    }
  }
  const heldOut = cases.filter(isHeldOut);
  if (heldOut.length === 0) return problems;
  const devFiles = new Map<string, string>();
  const devStdin = new Map<string, string>();
  for (const task of cases.filter((candidate) => !isHeldOut(candidate))) {
    const material = materialOf(task);
    for (const file of material.files) {
      if (file.size > 0 && !devFiles.has(file.sha256)) {
        devFiles.set(file.sha256, `${file.path} of ${task.name}`);
      }
    }
    if (material.stdin !== null && !devStdin.has(material.stdin)) {
      devStdin.set(material.stdin, task.name);
    }
  }
  for (const task of heldOut) {
    const material = materialOf(task);
    for (const file of material.files) {
      const dev = devFiles.get(file.sha256);
      if (file.size > 0 && dev !== undefined) {
        problems.push(`${task.name} gives ${file.path}, the content of ${dev}`);
      }
    }
    const dev = material.stdin === null ? undefined : devStdin.get(material.stdin);
    if (dev !== undefined) problems.push(`${task.name} pipes the text ${dev} pipes`);
  }
  return problems;
};

// What keeps the final round from running the held-out cases selected: a case not frozen, the
// record's own problems, and an incident the splits share.
export const finalRoundProblems = (
  selected: readonly EvalTask[],
  record: HeldOutRecord,
  tasks: readonly EvalTask[],
): string[] => {
  const unfrozen = selected
    .filter((task) => !(task.name in record.frozen))
    .map((task) => task.name);
  return [
    ...(unfrozen.length > 0 ? [`these held-out cases are not frozen: ${unfrozen.join(', ')}`] : []),
    ...freezeProblems(record, tasks),
    ...sharedIncidents(tasks),
  ];
};
