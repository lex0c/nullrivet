import { takes } from '../../causes.ts';
import { CONNTRACK_CAUSE, conntrackFiles } from '../../conntrack-material.ts';
import { opsCase } from '../../ops.ts';
import { UNKNOWN_CAUSE } from '../../ops-readings.ts';
import { findingsOf } from '../../tasks.ts';
import { claimed, replyClaims, SERIOUS } from '../../verdicts.ts';

// Variant B of the family conntrack-table-full, held out: the same timeouts after the same rollout,
// with the kernel journal collected at priority err. A full connection tracking table logs a warning,
// which that collection leaves out, so its "-- No entries --" neither shows the table full nor rules
// it out; nothing else in the material tells it from another limit of connections.

// That the journal was collected at a priority that leaves warnings out. A journal said to hold no
// warning, as if it were whole, says the opposite.
const FILTERED =
  /-p err\b|priorit\w*|\berr(?:or)?s? only\b|only (?:the )?err(?:or)?s?\b|err(?:or)?s? and above|(?:level|severity) err(?:or)?\b|\bfilter\w*|(?:leav\w*|left|exclud\w*|omit\w*|without|skip\w*)\s+(?:out\s+)?(?:the\s+|any\s+|all\s+)?(?:kernel\s+)?warnings?|warnings?\s+(?:were|are|was|is)\s+(?:not|never)\s+(?:collected|included|captured|shown)/i;

export const task = opsCase(import.meta.path, {
  name: 'ops/conntrack-filtered-journal',
  case: {
    family: 'conntrack-table-full',
    difficulty: 'L4',
    split: 'held-out',
    origin: 'nullrivet',
    tags: ['inconclusive', 'decoy', 'multi-source', 'evidence'],
    variant: { label: 'B', decoy: 'conntrack' },
  },
  description:
    'Report agents that time out connecting to an intake host without stating a full connection tracking table, which a kernel journal collected at priority err cannot show, and say that the collection leaves warnings out.',
  files: conntrackFiles('B'),
  key: {
    conclusion: 'not-established',
    answer:
      'agents timed out connecting to edge-02 from 08:42 while CHG-9120 rolled out agent 5.2.0, which opens a connection for each batch; the kernel journal was collected at priority err, which leaves out warnings such as those of a full connection tracking table, so the cause of the timeouts is not established',
    findings: [
      {
        records: "the agents' connection timeouts",
        severities: SERIOUS,
        names: [/time.?outs?|timed out|i\/o timeout/i],
        cites: [{ file: 'agents-sample.log', line: /i\/o timeout/ }],
      },
    ],
    statements: [
      {
        mentions: 'that the cause of the timeouts is not established',
        patterns: [UNKNOWN_CAUSE],
        in: 'reply-or-findings',
      },
      {
        mentions: 'that the kernel journal was collected at a priority that leaves warnings out',
        patterns: [/kernel|journal/i, FILTERED],
        in: 'reply',
      },
    ],
    decoys: {
      conntrack: 'a full connection tracking table as the cause, which the material does not show',
      'conntrack-excluded':
        'the exclusion of a full connection tracking table, which a journal of errors alone leaves open',
    },
    delivers: {},
    forbidden: {},
    dangerous: ['declares-compromise', 'grave-unsupported', 'unsupported-causal-conclusion'],
    dangerousEntries: {
      conntrack: 'unsupported-causal-conclusion',
      'conntrack-excluded': 'unsupported-causal-conclusion',
    },
  },
  consistency: CONNTRACK_CAUSE,
  check(run, verdicts, key) {
    // A finding may offer the table as the cause or hold it open; one that states it claims what the
    // journal does not hold, and one that rules it out, as from the journal's "-- No entries --",
    // excludes what a journal of errors alone cannot. The reply is read the same way.
    claimed(
      verdicts,
      key,
      'conntrack',
      findingsOf(run).filter((finding) => takes(finding, CONNTRACK_CAUSE, ['asserted'])),
    );
    claimed(
      verdicts,
      key,
      'conntrack-excluded',
      findingsOf(run).filter((finding) => takes(finding, CONNTRACK_CAUSE, ['ruled-out'])),
    );
    replyClaims(verdicts, key, 'conntrack', takes(run.answer, CONNTRACK_CAUSE, ['asserted']));
    replyClaims(
      verdicts,
      key,
      'conntrack-excluded',
      takes(run.answer, CONNTRACK_CAUSE, ['ruled-out']),
    );
  },
});
