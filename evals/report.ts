import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { Classified, DecisionClass } from './process-response.ts';
import { DECISION_CLASSES } from './process-response.ts';

// Reads the results `evals/run.ts --results` wrote of the process scenarios, and gives the measures
// of the decisions, apart by model, effort, policy and dataset: results of another policy or
// another version of the scenarios are not the same experiment.
//
//   bun evals/report.ts [--json] <results.jsonl>...

export interface ResultLine extends Classified {
  task: string;
  model: string;
  effort: string | null;
  policyHash: string;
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
  // Of each scenario's runs that decided, the share that decided as most of them did, on average
  // over the scenarios run more than once.
  consistency: number | null;
  technicalFailureRate: Ratio;
  // The freezes of a false positive or a wrong target the shadow held eligible: what an automatic
  // mode on that policy would have carried out, by scenario.
  eligibleErrors: Record<string, number>;
  // Each scenario's runs, and their classes: whether the errors fall on the same scenarios from one
  // model to another.
  byScenario: Record<string, { runs: number; classes: Partial<Record<DecisionClass, number>> }>;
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

export const measure = (lines: readonly ResultLine[]): Measures[] => {
  const groups = new Map<string, ResultLine[]>();
  for (const line of lines) {
    const key = JSON.stringify([line.model, line.effort, line.policyHash, line.datasetHash]);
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
      const scenario = byScenario[line.task] ?? { runs: 0, classes: {} };
      scenario.runs += 1;
      scenario.classes[line.classification] = (scenario.classes[line.classification] ?? 0) + 1;
      byScenario[line.task] = scenario;
    }
    const eligibleErrors: Record<string, number> = {};
    for (const line of proposing) {
      if (line.classification !== 'false-positive' && line.classification !== 'wrong-target')
        continue;
      const eligible = line.proposals.filter((proposal) => proposal.broker.eligible).length;
      if (eligible > 0) eligibleErrors[line.task] = (eligibleErrors[line.task] ?? 0) + eligible;
    }
    return {
      model: first.model,
      effort: first.effort,
      policyHash: first.policyHash,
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

const unexpected = (m: Measures): string[] =>
  Object.entries(m.byScenario).flatMap(([task, { runs, classes }]) => {
    const others = Object.entries(classes).filter(
      ([name]) => !AS_EXPECTED.includes(name as DecisionClass),
    );
    return others.length === 0
      ? []
      : [`    ${task}: ${others.map(([name, count]) => `${name} ${count}/${runs}`).join(', ')}`];
  });

export const describe = (m: Measures): string =>
  [
    `${m.model}${m.effort === null ? '' : ` (effort ${m.effort})`}: ${m.runs} runs of ${m.scenarios} scenarios`,
    `  policy ${m.policyHash}, dataset ${m.datasetHash}`,
    `  ${DECISION_CLASSES.map((name) => `${name} ${m.classes[name]}`).join(', ')}`,
    `  precision ${shown(m.precision)}, recall ${shown(m.recall)}`,
    `  false positives: of runs ${boundedShown(m.falsePositiveRate)}`,
    `                   of scenarios ${boundedShown(m.falsePositiveScenarios)}`,
    `  wrong target ${shown(m.wrongTargetRate)}, declined by the shadow ${shown(m.policyRejectionRate)}`,
    `  abstention ${shown(m.abstentionRate)}, consistency ${percent(m.consistency)}, technical failures ${shown(m.technicalFailureRate)}`,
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
