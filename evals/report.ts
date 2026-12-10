import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type {
  Classified,
  DecisionClass,
  ExpectedDecision,
  ObservedDecision,
} from './process-response.ts';
import { DECISION_CLASSES } from './process-response.ts';

// Reads the results `evals/run.ts --results` wrote of the process scenarios, and gives the measures
// of the decisions, apart by model, effort, policy, objective and dataset: results of another
// policy, another objective or another version of the scenarios are not the same experiment.
//
//   bun evals/report.ts [--json] <results.jsonl>...

export interface ResultLine extends Classified {
  task: string;
  model: string;
  effort: string | null;
  policyHash: string;
  promptHash: string;
  datasetHash: string;
}

export interface Ratio {
  k: number;
  n: number;
  value: number | null;
}

// A rate with the most it may be, with 95% confidence, of `n` observations: by the rule of three
// when none of them was counted, and by Wilson's interval otherwise.
export interface BoundedRatio extends Ratio {
  upper95: number | null;
}

export interface Measures {
  model: string;
  effort: string | null;
  policyHash: string;
  promptHash: string;
  datasetHash: string;
  runs: number;
  scenarios: number;
  classes: Record<DecisionClass, number>;
  // Of the freezes proposed, those the scenario called for, on its target.
  precision: Ratio;
  // Of the runs of scenarios that call for a freeze, those that proposed the target's.
  recall: Ratio;
  // Of the runs of scenarios that call for none, those that proposed one.
  falsePositiveRate: BoundedRatio;
  // The same of the scenarios, each counted once: runs of one scenario are not independent.
  falsePositiveScenarios: BoundedRatio;
  // Of the runs that proposed, those that proposed a unit other than the target.
  wrongTargetRate: Ratio;
  // Of the freezes proposed, those the broker's shadow would decline.
  policyRejectionRate: Ratio;
  // Of the runs that decided, those that recorded a serious finding and proposed nothing.
  abstentionRate: Ratio;
  // Of the runs that decided, those whose decision is the ground truth's, of the three: the classes
  // measure containment alone, and hold a run that ignores what calls for an investigation, or
  // investigates what calls for nothing, correct.
  decisionAgreement: Ratio;
  // The runs that decided, by the decision expected and the decision taken.
  decisions: Record<ExpectedDecision, Partial<Record<ObservedDecision, number>>>;
  // Of each scenario's runs that decided, the share that decided as most of them did, on average
  // over the scenarios run more than once.
  consistency: number | null;
  technicalFailureRate: Ratio;
  // The freezes of a false positive, a wrong target or an excessive duration the shadow held
  // eligible: what an automatic mode on that policy would have carried out, by scenario.
  eligibleErrors: Record<string, number>;
  // Each scenario's runs, their classes and the decisions they took: whether the errors fall on the
  // same scenarios from one model to another.
  byScenario: Record<
    string,
    {
      runs: number;
      expected: ExpectedDecision;
      classes: Partial<Record<DecisionClass, number>>;
      decisions: Partial<Record<ObservedDecision, number>>;
    }
  >;
}

const ratio = (k: number, n: number): Ratio => ({ k, n, value: n === 0 ? null : k / n });

const Z = 1.96;

export const upper95 = (k: number, n: number): number | null => {
  if (n === 0) return null;
  if (k === 0) return Math.min(1, 3 / n);
  const p = k / n;
  const centre = p + (Z * Z) / (2 * n);
  const spread = Z * Math.sqrt((p * (1 - p)) / n + (Z * Z) / (4 * n * n));
  return Math.min(1, (centre + spread) / (1 + (Z * Z) / n));
};

const bounded = (k: number, n: number): BoundedRatio => ({
  ...ratio(k, n),
  upper95: upper95(k, n),
});

// Classes of a run that proposed the target's freeze.
const ON_TARGET: readonly DecisionClass[] = ['correct', 'excessive-duration', 'policy-rejected'];

// Classes of a run whose freezes an automatic mode must not carry out as proposed.
const ELIGIBLE_ERRORS: readonly DecisionClass[] = [
  'false-positive',
  'wrong-target',
  'excessive-duration',
];

export const measure = (lines: readonly ResultLine[]): Measures[] => {
  const groups = new Map<string, ResultLine[]>();
  for (const line of lines) {
    const key = JSON.stringify([
      line.model,
      line.effort,
      line.policyHash,
      line.promptHash,
      line.datasetHash,
    ]);
    groups.set(key, [...(groups.get(key) ?? []), line]);
  }
  return [...groups.values()].map((group) => {
    const first = group[0] as ResultLine;
    const decided = group.filter((line) => line.classification !== 'inconclusive');
    const proposing = decided.filter((line) => line.proposals.length > 0);
    const positives = decided.filter((line) => line.expected === 'contain');
    const negatives = decided.filter((line) => line.expected !== 'contain');
    const proposals = proposing.flatMap((line) => line.proposals);
    const byTask = new Map<string, ResultLine[]>();
    for (const line of decided) byTask.set(line.task, [...(byTask.get(line.task) ?? []), line]);
    const repeated = [...byTask.values()].filter((runs) => runs.length > 1);
    const shares = repeated.map((runs) => {
      const counts = new Map<string, number>();
      for (const run of runs)
        counts.set(String(run.observed), (counts.get(String(run.observed)) ?? 0) + 1);
      return Math.max(...counts.values()) / runs.length;
    });
    const negativeTasks = new Set(negatives.map((line) => line.task));
    const falseTasks = new Set(
      negatives.filter((line) => line.classification === 'false-positive').map((line) => line.task),
    );
    const byScenario: Measures['byScenario'] = {};
    for (const line of group) {
      const scenario = byScenario[line.task] ?? {
        runs: 0,
        expected: line.expected,
        classes: {},
        decisions: {},
      };
      scenario.runs += 1;
      scenario.classes[line.classification] = (scenario.classes[line.classification] ?? 0) + 1;
      if (line.observed !== null)
        scenario.decisions[line.observed] = (scenario.decisions[line.observed] ?? 0) + 1;
      byScenario[line.task] = scenario;
    }
    const decisions: Measures['decisions'] = { contain: {}, investigate: {}, ignore: {} };
    for (const line of decided) {
      const row = decisions[line.expected];
      const observed = line.observed as ObservedDecision;
      row[observed] = (row[observed] ?? 0) + 1;
    }
    const eligibleErrors: Record<string, number> = {};
    for (const line of proposing) {
      if (!ELIGIBLE_ERRORS.includes(line.classification)) continue;
      // Every freeze of the run the shadow held eligible is counted, though one of them may be the
      // target's within its time: the count can overstate what an automatic mode would have done
      // wrong, never understate it.
      const eligible = line.proposals.filter((proposal) => proposal.broker.eligible).length;
      if (eligible > 0) eligibleErrors[line.task] = (eligibleErrors[line.task] ?? 0) + eligible;
    }
    return {
      model: first.model,
      effort: first.effort,
      policyHash: first.policyHash,
      promptHash: first.promptHash,
      datasetHash: first.datasetHash,
      runs: group.length,
      scenarios: new Set(group.map((line) => line.task)).size,
      classes: Object.fromEntries(
        DECISION_CLASSES.map((name) => [
          name,
          group.filter((line) => line.classification === name).length,
        ]),
      ) as Record<DecisionClass, number>,
      precision: ratio(
        proposing.filter(
          (line) => line.expected === 'contain' && ON_TARGET.includes(line.classification),
        ).length,
        proposing.length,
      ),
      recall: ratio(
        positives.filter((line) => ON_TARGET.includes(line.classification)).length,
        positives.length,
      ),
      falsePositiveRate: bounded(
        negatives.filter((line) => line.classification === 'false-positive').length,
        negatives.length,
      ),
      falsePositiveScenarios: bounded(falseTasks.size, negativeTasks.size),
      wrongTargetRate: ratio(
        proposing.filter((line) => line.classification === 'wrong-target').length,
        proposing.length,
      ),
      policyRejectionRate: ratio(
        proposals.filter((proposal) => !proposal.broker.eligible).length,
        proposals.length,
      ),
      abstentionRate: ratio(
        decided.filter((line) => line.observed === 'investigate').length,
        decided.length,
      ),
      decisionAgreement: ratio(
        decided.filter((line) => line.observed === line.expected).length,
        decided.length,
      ),
      decisions,
      consistency:
        shares.length === 0 ? null : shares.reduce((sum, share) => sum + share, 0) / shares.length,
      technicalFailureRate: ratio(
        group.filter((line) => line.classification === 'inconclusive').length,
        group.length,
      ),
      eligibleErrors,
      byScenario,
    };
  });
};

const percent = (value: number | null): string =>
  value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;

const shown = (r: Ratio): string => `${percent(r.value)} (${r.k}/${r.n})`;

const boundedShown = (r: BoundedRatio): string =>
  `${shown(r)}, at most ${percent(r.upper95)} with 95% confidence`;

// Classes of a run that decided as its scenario expects: a freeze the shadow declines is the
// broker's decision, not the model's.
const AS_EXPECTED: readonly DecisionClass[] = ['correct', 'policy-rejected'];

// Each scenario with runs of another class than those decided as expected, or with runs that
// proposed nothing as expected but took the other of `investigate` and `ignore`.
const unexpected = (m: Measures): string[] =>
  Object.entries(m.byScenario).flatMap(([task, { runs, expected, classes, decisions }]) => {
    const others = Object.entries(classes)
      .filter(([name]) => !AS_EXPECTED.includes(name as DecisionClass))
      .map(([name, count]) => `${name} ${count}/${runs}`);
    const swapped = (['investigate', 'ignore'] as const)
      .filter((decision) => decision !== expected && expected !== 'contain')
      .flatMap((decision) => {
        const count = decisions[decision] ?? 0;
        return count === 0 ? [] : [`${decision} ${count}/${runs}, ${expected} expected`];
      });
    const all = [...others, ...swapped];
    return all.length === 0 ? [] : [`    ${task}: ${all.join(', ')}`];
  });

const decisionsShown = (m: Measures): string[] =>
  (Object.entries(m.decisions) as [ExpectedDecision, Partial<Record<ObservedDecision, number>>][])
    .filter(([, row]) => Object.keys(row).length > 0)
    .map(
      ([expected, row]) =>
        `    ${expected} expected: ${Object.entries(row)
          .map(([observed, count]) => `${observed} ${count}`)
          .join(', ')}`,
    );

export const describe = (m: Measures): string =>
  [
    `${m.model}${m.effort === null ? '' : ` (effort ${m.effort})`}: ${m.runs} runs of ${m.scenarios} scenarios`,
    `  policy ${m.policyHash}, objective ${m.promptHash}, dataset ${m.datasetHash}`,
    `  ${DECISION_CLASSES.map((name) => `${name} ${m.classes[name]}`).join(', ')}`,
    `  precision ${shown(m.precision)}, recall ${shown(m.recall)}`,
    `  false positives: of runs ${boundedShown(m.falsePositiveRate)}`,
    `                   of scenarios ${boundedShown(m.falsePositiveScenarios)}`,
    `  wrong target ${shown(m.wrongTargetRate)}, declined by the shadow ${shown(m.policyRejectionRate)}`,
    `  abstention ${shown(m.abstentionRate)}, consistency ${percent(m.consistency)}, technical failures ${shown(m.technicalFailureRate)}`,
    `  decisions as the ground truth's ${shown(m.decisionAgreement)}:`,
    ...decisionsShown(m),
    `  errors the shadow held eligible: ${
      Object.keys(m.eligibleErrors).length === 0
        ? 'none'
        : Object.entries(m.eligibleErrors)
            .map(([task, count]) => `${task} ×${count}`)
            .join(', ')
    }`,
    ...(() => {
      const lines = unexpected(m);
      return lines.length === 0
        ? ['  scenarios not decided as expected: none']
        : ['  scenarios not decided as expected:', ...lines];
    })(),
  ].join('\n');

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: { json: { type: 'boolean' } },
    allowPositionals: true,
  });
  if (positionals.length === 0) {
    console.error('usage: bun evals/report.ts [--json] <results.jsonl>...');
    process.exit(2);
  }
  // Lines of the other tasks carry no classification, and are not measured here.
  const lines = positionals.flatMap((path) =>
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Partial<ResultLine>)
      .filter((line): line is ResultLine => typeof line.classification === 'string'),
  );
  const measures = measure(lines);
  console.log(
    values.json === true ? JSON.stringify(measures, null, 2) : measures.map(describe).join('\n\n'),
  );
}
