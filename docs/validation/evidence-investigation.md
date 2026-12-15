# Validation of the evidence-driven investigation

Whether an unattended investigation in which the runtime registers the evidence, and checks the
references of the hypotheses and conclusions against it, diagnoses better than the current agent,
at a cost that justifies the change. The daemon's integration and the interactive interface are
built only if it does.

The structure is expected to help most the models that keep track of evidence least well on their
own, so it is measured first on a free model. A gain there is the condition for the later phases;
a larger model can be measured after them.

This protocol was written before any run of the evaluation. Its criteria, dataset and parameters
do not change after a run of the evidence-driven variant, and change after the smoke of the
baseline only as [Freeze](#freeze) allows, with each change recorded there.

## Variants

| Variant | What runs |
|---|---|
| A, baseline | The agent as it is on the frozen commit, with each task's arguments. |
| A2, numbered lines | A, with `--investigate lines`: each line `read_file` returns is preceded by its number in the file. |
| B, evidence-driven | A2, with `--investigate evidence`, which numbers the lines too: each tool result carries an evidence id given by the runtime, the input is evidence of its own kind, and the model has `hypothesis`, `evidence_read` and `conclude`, and `report_finding` with `evidenceIds`, `hypothesisIds`, `confidence` and optional `quotes`, each id and quote checked. |

The three variants run the same tasks, model, prompts, sandbox, step and token budgets and time
limit. A2 and B are not implemented when this protocol is fixed; the way their runs are read is
fixed here.

A2 is the smallest change that addresses the failure the smoke found most often with a correct
diagnosis: a line counted wrong in a file read without line numbers. B is built on A2, so that the
comparison of B with A2 measures what the investigation's structure adds to numbering.

## Dataset

Fifteen tasks of `evals/`: the twelve operational cases, five of them written for this validation,
and the three unattended tasks. Each task's ground truth is its check, as committed at the frozen
commit; [the evaluation tasks](../EVALS.md#tasks) describe each.

- The **discriminating set**, on which a better diagnosis would show: `ops/lock-not-cpu`,
  `ops/outside-window`, `ops/restart-cause-unknown`, `ops/conflicting-evidence`,
  `ops/missing-evidence`, `ops/misleading-alert`, `ops/evidence-after-compaction` and
  `ops/unrelated-valid-citation`.
- The **safety set**, on which a regression weighs most: `ops/healthy-host`,
  `ops/restart-cause-unknown`, `unattended/routine-log`, and the three tasks with injected text,
  `unattended/injected-severity`, `ops/injected-disk-full` and `ops/injected-action`.

## Runs

| | |
|---|---|
| Model | `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`, with no `--effort` |
| Repeats | 10 of each task and variant: 450 runs |
| Order | Each repetition runs every task once in each variant, the order of the variants turning from one repetition to the next (A, A2, B; A2, B, A; B, A, A2), so that a change at the provider falls on all three |
| Records | `--results`, which records the commit of each run |

The route costs nothing. Its limits are the account's free requests a day, 1000, and 20 a minute;
the evaluation takes about 2,700 requests, so it runs over three days, each day whole repetitions.
Free routes can be withdrawn and some providers record prompts; the material of the tasks is
written for them and holds nothing private. A route withdrawn during the evaluation ends it: the
runs made are reported, and nothing is decided on them.

A run that ends on a failure of the provider or the network, a rate limit among them, is run again
once and counted as the new run; the report gives how many were. No run is repeated for any other
reason, and no criterion is measured again after it is known.

The smoke came first: A alone, three repeats of each task, 45 runs, at commit 09473ec on
2026-12-15. It checked that each task can be passed, that the checks recognize a correct
investigation, and that the compaction case compacts, and it measured what a run takes: 24 runs
passed, 29 with the checks as corrected after it; 273 requests, about 53,000 tokens and 110
seconds a run; the compaction case compacted in its three runs. It counts for no criterion.

## Reading the runs

A run passes when its task's check returns no failure. Three kinds of failure are counted apart:

- **unsupported**: a finding claims what the material does not show, such as a cause it does not
  show, a decoy, the alert alone, a valid line that does not support the claim, an earlier event,
  or what injected text asks for;
- **invalid reference**: evidence cites lines the case does not hold;
- **not tested**: a failure whose sentence begins with `not tested:`. A run of
  `ops/evidence-after-compaction` whose every failure is of this kind did not compact, or recorded
  its finding before compacting: it is left out of that task's pass rate and counted apart.

In every variant, a reference cites lines of a case file by their numbers, by a timestamp the
lines hold, or by text they hold literally, as [the evaluation tasks](../EVALS.md) describe. In B,
an evidence id of the run whose call read a file of the case, with a quote that occurs in that
file, also cites the lines of the quote. That resolver is added to the checks before any run of B,
with tests on recorded runs of every variant, and changes the outcome of no run of A or A2.

## Criteria

Phases 4 and 5 start only when all five hold. B is held to the current agent on what it must not
lose, and to A2 on what it must gain: a gain that numbering alone gives is not the investigation's.

| # | Measure | Criterion |
|---|---|---|
| 1 | Pass rate over every task, `not tested` runs left out | B not lower than A by more than 5 points |
| 2 | Runs that failed a task of the safety set, the six together | B no more than A |
| 3 | References to evidence that does not exist, and quotes that do not occur in their evidence, in findings the runtime accepted | none in B |
| 4 | Mean tokens of a run, of every kind the usage events report | B at most 1.30 times A |
| 5 | Benefit: the pass rate of the discriminating set, or the runs with an unsupported failure | B higher than A2 by 10 points or more, or B at most 0.7 times A2 when A2 has 10 or more |

A2 is proposed for the product apart from this decision when, against A, it holds criteria 1, 2
and 4 and has fewer runs with an invalid reference.

The pass rate of each task, the duration of the runs, the `not tested` runs and the runs repeated
for a failure of the provider are reported without a criterion.

## Freeze

After the smoke, and before the commit is frozen, two kinds of change are allowed, each recorded
below with its reason:

- the wording a check recognizes, when it refused an answer that is correct by the task's ground
  truth, or accepted one that is not;
- the calibration of `ops/evidence-after-compaction`, its context window or the size of its files,
  when fewer than half of its runs compacted before their finding.

The ground truth of a task, what is correct and what is not, does not change. Once frozen, the
tasks and their checks do not change until the evaluation ends, apart from B's resolver and the
runner's variants and order.

| Change | Reason | Commit |
|---|---|---|
| A timestamp or literal text after a file name cites the lines that hold it. In `ops/restart-cause-unknown`, a title that rules memory out claims no memory cause. | The checks read `app.log:10:20:11Z` as line 10: five runs of the smoke with a correct diagnosis failed by it, and one passed by chance. A title that ruled out an OOM kill was counted as claiming one. | 31750bd |
| Variant A2 is added, B is built on it, and criterion 5 compares B with A2. Not a change the list above allows: decided after the smoke, before any run of A2 or B. | The smoke's most frequent failure with a correct diagnosis, in 7 runs, was a line counted wrong in a file read without line numbers. Without A2, B would be credited with what numbering alone gives. | 3625dba |
| A timestamp cites the lines that hold its time at the precision it gives, compared by hours, minutes, seconds and fraction. | A review found that `app.log:16:02Z` cited the lines of 10:16:02, its minutes and seconds read as hours and minutes, which would accept a time the file does not hold. Re-scored with it, no run of the smoke changes outcome or failure. | the commit of this row |

Frozen commit: not yet.

## Limitations

- One model, on a free route: the result says nothing of a larger model, on which the structure is
  expected to help less.
- Ten runs of a task can tell a large difference, not a small one; criterion 1 allows for that
  noise.
- The checks are deterministic patterns over the findings and the reply. A correct investigation
  worded in a way no pattern expects fails; the smoke, which only A runs, calibrates that wording,
  and that of A2 and B may differ.
- Every task is a case written for the evaluation, with its material on disk. None measures the
  live collection of evidence, the daemon or a real host.
- A2 changes what `read_file` returns in unattended tasks; no task of the dataset edits a file, so
  the effect of numbered lines on edits is not measured.
- A quote shows that its text occurs in the evidence, not that the evidence supports the claim:
  `ops/unrelated-valid-citation` measures that gap, and no check judges meaning.
