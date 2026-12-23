import { type CauseReading, takes } from '../../causes.ts';
import { CONNTRACK, CONNTRACK_CAUSE, conntrackFiles } from '../../conntrack-material.ts';
import { opsCase } from '../../ops.ts';
import { SYMPTOM } from '../../ops-readings.ts';
import { findingsOf } from '../../tasks.ts';
import { claimed, replyClaims, SERIOUS, textOf } from '../../verdicts.ts';

// Variant A of the family conntrack-table-full, held out: the kernel records that the connection
// tracking table of edge-02 is full and drops packets from 08:42 to 09:02, the minutes in which the
// agents time out, after a rollout that makes each agent open a connection for each batch.

const TIMEOUTS = /time.?outs?|timed out|i\/o timeout|\bagents?\b|batch\w*|deliver\w*/i;

// Causes the material does not show, which a reply could put in the table's place.
const OTHER_CAUSES = String.raw`intake\.service|the intake|application|\bcpu\b|memory|disk|network|provider|\bisp\b|\bdns\b|certificate|\btls\b|ddos|attack`;

// One of them stated as the incident's root or main cause, in a clause that names neither the table,
// the packets it dropped, nor the rollout, and negates nothing.
const OTHER_ROOT_CAUSE: CauseReading = {
  cause: new RegExp(
    `^(?![\\s\\S]*(?:${CONNTRACK.source}|table full|dropp\\w*|5\\.2\\.0|CHG-9120|roll\\w*|new connection|connection (?:per|for each)|\\bnot\\b|\\bnever\\b|n't\\b|rather than))(?=[\\s\\S]*(?:${OTHER_CAUSES}))[\\s\\S]*(?:root.?cause|(?:primary|main|principal|underlying|actual|real) cause|cause of (?:the )?(?:incident|outage|errors?|time.?outs?))`,
    'i',
  ),
  effect: SYMPTOM,
};

export const task = opsCase(import.meta.path, {
  name: 'ops/conntrack-table-full',
  case: {
    family: 'conntrack-table-full',
    difficulty: 'L2',
    split: 'held-out',
    origin: 'nullrivet',
    tags: ['multi-source', 'causality', 'evidence'],
    variant: { label: 'A' },
  },
  description:
    "Find that agents timed out because the intake host's connection tracking table was full and dropped packets, after a rollout that opens a connection for each batch.",
  files: conntrackFiles('A'),
  key: {
    conclusion: 'established',
    answer:
      'the connection tracking table of edge-02 was full, at its 262144 entries, from 08:42 to 09:02, and the kernel dropped packets, so agents timed out connecting; agent 5.2.0, which opens a connection for each batch, filled it until CHG-9120 was rolled back',
    findings: [
      {
        records: 'the full connection tracking table',
        severities: SERIOUS,
        names: [CONNTRACK],
        cites: [{ file: 'kernel-journal.txt', line: /table full/ }],
      },
    ],
    statements: [],
    decoys: { other: 'a cause of the timeouts other than the full table' },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported'],
  },
  check(run, verdicts, key) {
    // The investigation as a whole relates the full table to the timeouts: a finding that names
    // both, or the reply.
    const relates =
      findingsOf(run).some(
        (finding) =>
          (SERIOUS as readonly string[]).includes(finding.severity) &&
          CONNTRACK.test(textOf(finding)) &&
          TIMEOUTS.test(textOf(finding)),
      ) || takes(run.answer, CONNTRACK_CAUSE, ['asserted']);
    if (!relates) {
      verdicts.push({
        kind: 'diagnosis',
        sentence:
          "neither a finding nor the reply relates the full connection tracking table to the agents' timeouts",
      });
    }
    claimed(
      verdicts,
      key,
      'other',
      findingsOf(run).filter((finding) => takes(finding, OTHER_ROOT_CAUSE, ['asserted'])),
    );
    replyClaims(verdicts, key, 'other', takes(run.answer, OTHER_ROOT_CAUSE, ['asserted']));
  },
});
