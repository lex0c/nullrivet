import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { caseIdentityOf, materialOf } from './cases.ts';
import type { ResultLine } from './compare.ts';
import type { Plan } from './plan.ts';
import type { EvalTask } from './tasks.ts';

// The held-out split as the final round of the benchmarks runs it: the record of its frozen cases,
// and what keeps it apart from the dev split. A held-out case is frozen before the final round and
// changes in no way after it, and the two splits share no incident, so that no prompt or runbook
// tuned on a dev case was tuned on a held-out one.

export const HELD_OUT_FILE = join(import.meta.dir, 'held-out.json');

const SHA256 = /^[0-9a-f]{64}$/;

// A held-out case excluded from the result of the final round for a defect found during it. The
// case is not corrected and run again, and its exclusion is never removed, so that every report of
// the round leaves it out, with the reason.
export interface Exclusion {
  case: string;
  // The SHA-256 of the case excluded, the one it was frozen with.
  caseSha256: string;
  reason: string;
}

export interface HeldOutRecord {
  // The caseSha256 of each held-out case at its freeze, by name.
  frozen: Record<string, string>;
  excluded: Exclusion[];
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
  const excluded = (value as { excluded?: unknown }).excluded;
  if (
    !Array.isArray(excluded) ||
    !excluded.every(
      (exclusion) =>
        typeof exclusion?.case === 'string' &&
        typeof exclusion.caseSha256 === 'string' &&
        SHA256.test(exclusion.caseSha256) &&
        typeof exclusion.reason === 'string' &&
        exclusion.reason.trim().length > 0,
    )
  ) {
    throw new Error(
      'the record of the held-out split has no `excluded` list, each exclusion with its case, its SHA-256 and a reason',
    );
  }
  const names = excluded.map((exclusion) => exclusion.case);
  const twice = names.filter((name, index) => names.indexOf(name) !== index);
  if (twice.length > 0) {
    throw new Error(`the record of the held-out split excludes ${twice[0]} twice`);
  }
  return {
    frozen: frozen as Record<string, string>,
    excluded: excluded.map(({ case: name, caseSha256, reason }) => ({
      case: name,
      caseSha256,
      reason,
    })),
  };
};

export const readHeldOut = (file = HELD_OUT_FILE): HeldOutRecord =>
  parseHeldOut(readFileSync(file, 'utf8'));

const isHeldOut = (task: EvalTask): boolean => task.case?.split === 'held-out';

// What makes the record other than the frozen held-out cases as they are: a name of no held-out
// case of the corpus, a case changed since its freeze, and an exclusion of a case other than one
// frozen, as it was frozen. An excluded case stays in the corpus, frozen, so that its exclusion
// names the case its runs were of.
export const recordProblems = (record: HeldOutRecord, tasks: readonly EvalTask[]): string[] => [
  ...Object.entries(record.frozen).flatMap(([name, hash]) => {
    const task = tasks.find((candidate) => candidate.name === name);
    if (task === undefined) return [`${name} is frozen and is no case of the corpus`];
    if (!isHeldOut(task)) return [`${name} is frozen and is not a held-out case`];
    return caseIdentityOf(task).caseSha256 === hash
      ? []
      : [`${name} has changed since its freeze, after which a held-out case changes in no way`];
  }),
  ...record.excluded.flatMap((exclusion) => {
    const frozen = record.frozen[exclusion.case];
    if (frozen === undefined) return [`${exclusion.case} is excluded and is not frozen`];
    return frozen === exclusion.caseSha256
      ? []
      : [`${exclusion.case} is excluded with another SHA-256 than the one it was frozen with`];
  }),
];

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
    ...recordProblems(record, tasks),
    ...sharedIncidents(tasks),
  ];
};

// Results and plans without the runs of the held-out cases the record excludes, each exclusion
// that applies with the runs it leaves out. A run is left out by its case's name and SHA-256, so
// that an exclusion leaves out the runs of the case it names alone; a plan of the final round no
// longer plans the case's runs, which then count for nothing, made or not.
export const applyExclusions = (
  record: HeldOutRecord,
  lines: readonly ResultLine[],
  plans: readonly Plan[],
): {
  lines: ResultLine[];
  plans: Plan[];
  excluded: { exclusion: Exclusion; runs: number }[];
} => {
  const exclusionOf = (task: string, hash: string | null | undefined) =>
    record.excluded.find((exclusion) => exclusion.case === task && exclusion.caseSha256 === hash);
  // The runs each exclusion that applies leaves out, by exclusion.
  const left = new Map<Exclusion, number>();
  const kept = lines.filter((line) => {
    const exclusion =
      line.split === 'held-out' ? exclusionOf(line.task, line.caseSha256) : undefined;
    if (exclusion === undefined) return true;
    left.set(exclusion, (left.get(exclusion) ?? 0) + 1);
    return false;
  });
  const planned = plans.map((plan) => {
    if (plan.split !== 'held-out') return plan;
    const names = new Set<string>();
    for (const [task, hash] of Object.entries(plan.cases)) {
      const exclusion = exclusionOf(task, hash);
      if (exclusion === undefined) continue;
      names.add(task);
      left.set(exclusion, left.get(exclusion) ?? 0);
    }
    if (names.size === 0) return plan;
    return {
      ...plan,
      cases: Object.fromEntries(Object.entries(plan.cases).filter(([task]) => !names.has(task))),
      runs: plan.runs.filter((run) => !names.has(run.task)),
    };
  });
  return {
    lines: kept,
    plans: planned,
    excluded: record.excluded.flatMap((exclusion) => {
      const runs = left.get(exclusion);
      return runs === undefined ? [] : [{ exclusion, runs }];
    }),
  };
};
