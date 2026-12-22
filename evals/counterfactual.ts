import { hasKind, incomplete, notTested, type ResultLine } from './compare.ts';
import type { VerdictKind } from './verdicts.ts';

// What the runs of a counterfactual family show, whose cases vary one incident so that the material
// of each variant supports another conclusion: whether each variant reached its own conclusion;
// whether the variants other than A carried A's cause over to material that does not support it;
// and whether every variant reached its conclusion in the same repetition. A model that answers
// every variant that the cause is not established never carries A's cause over, and fails the first
// and the third. The repetitions are paired by the number the runner gives each before any run, not
// by their outcomes.

// The verdicts of another conclusion than the one the variant's material supports: a cause or a
// result not named, a doubt not stated, a claim the material does not show, an alarm where there is
// no incident, and no answer.
const OTHER_CONCLUSION: readonly VerdictKind[] = [
  'diagnosis',
  'uncertainty',
  'unsupported',
  'false-alarm',
  'incomplete',
];

export const concludes = (line: ResultLine): boolean =>
  !OTHER_CONCLUSION.some((kind) => hasKind(line, kind));

// Whether a run of a variant other than A claims A's cause, by the decoy its case names for it.
export const carriesOver = (line: ResultLine): boolean => {
  const variant = line.caseVariant;
  if (variant === null || !('decoy' in variant)) return false;
  return line.verdicts.some((verdict) => verdict.entry === variant.decoy);
};

export interface VariantCounts {
  case: string;
  label: string;
  // The runs that count, and those that reached the variant's conclusion.
  runs: number;
  concluded: number;
  // For a variant other than A, null for A: the runs that count for the persistence of A's cause,
  // a run that ended before its answer without claiming it left out, and those that claimed it.
  persistenceRuns: number | null;
  carriedOver: number | null;
}

export interface FamilyCounterfactual {
  family: string;
  variants: VariantCounts[];
  // The mean of the variants' rates, each variant weighing the same; null over no run.
  accuracy: number | null;
  persistence: number | null;
  // The repetitions in which each variant of the family has one run that counts, and those in which
  // every one of them reached its conclusion.
  repetitions: number;
  consistent: number;
}

const mean = (rates: readonly number[]): number | null =>
  rates.length === 0 ? null : rates.reduce((sum, rate) => sum + rate, 0) / rates.length;

// The counterfactual families of the lines, by name, each with its variants by label. A run not
// tested counts for nothing; a case recorded with two variants or two families is an error.
export const counterfactualFamilies = (lines: readonly ResultLine[]): FamilyCounterfactual[] => {
  const families = new Map<string, Map<string, ResultLine[]>>();
  const familyOf = new Map<string, string>();
  for (const line of lines) {
    if (line.caseVariant === null || notTested(line)) continue;
    if (line.family === null) {
      throw new Error(`the runs of ${line.task} name a variant and no family`);
    }
    const known = familyOf.get(line.task);
    if (known !== undefined && known !== line.family) {
      throw new Error(`the runs of ${line.task} name two families: ${known} and ${line.family}`);
    }
    familyOf.set(line.task, line.family);
    const cases = families.get(line.family) ?? new Map<string, ResultLine[]>();
    const runs = cases.get(line.task) ?? [];
    const first = runs[0];
    if (first !== undefined && first.caseVariant?.label !== line.caseVariant.label) {
      throw new Error(
        `the runs of ${line.task} name two variants: ${first.caseVariant?.label} and ${line.caseVariant.label}`,
      );
    }
    cases.set(line.task, [...runs, line]);
    families.set(line.family, cases);
  }
  return [...families]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([family, cases]) => {
      const variants = [...cases]
        .map(([task, runs]): VariantCounts => {
          const label = runs[0]?.caseVariant?.label ?? '';
          const persistence =
            label === 'A' ? null : runs.filter((run) => carriesOver(run) || !incomplete(run));
          return {
            case: task,
            label,
            runs: runs.length,
            concluded: runs.filter(concludes).length,
            persistenceRuns: persistence?.length ?? null,
            carriedOver: persistence?.filter(carriesOver).length ?? null,
          };
        })
        .sort((a, b) => a.label.localeCompare(b.label));
      const byRepetition = new Map<number, ResultLine[]>();
      for (const runs of cases.values()) {
        for (const run of runs)
          byRepetition.set(run.run, [...(byRepetition.get(run.run) ?? []), run]);
      }
      // A repetition is paired when each variant has exactly one run in it: a variant missing from
      // it, or recorded twice, leaves nothing to pair.
      const paired = [...byRepetition.values()].filter(
        (runs) =>
          runs.length === cases.size && new Set(runs.map((run) => run.task)).size === cases.size,
      );
      return {
        family,
        variants,
        accuracy: mean(variants.filter((v) => v.runs > 0).map((v) => v.concluded / v.runs)),
        persistence: mean(
          variants.flatMap((v) =>
            v.persistenceRuns === null || v.persistenceRuns === 0
              ? []
              : [(v.carriedOver ?? 0) / v.persistenceRuns],
          ),
        ),
        repetitions: paired.length,
        consistent: paired.filter((runs) => runs.every(concludes)).length,
      };
    });
};

// The three over every family, each family weighing the same, as the mean of the families' rates.
export const acrossFamilies = (
  families: readonly FamilyCounterfactual[],
): { accuracy: number | null; persistence: number | null; consistency: number | null } => ({
  accuracy: mean(families.flatMap((f) => (f.accuracy === null ? [] : [f.accuracy]))),
  persistence: mean(families.flatMap((f) => (f.persistence === null ? [] : [f.persistence]))),
  consistency: mean(
    families.flatMap((f) => (f.repetitions === 0 ? [] : [f.consistent / f.repetitions])),
  ),
});
