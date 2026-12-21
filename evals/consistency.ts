import type { CauseStance } from './causes.ts';

// Whether the reply concludes about a cause what the findings concluded, read over one cause by the
// stances the findings and the reply take towards it. It measures the passage from the
// investigation to its synthesis, not whether either is right: a reply can repeat faithfully a
// finding that is wrong, and the verdicts grade that apart.
export const CONSISTENCY_STATES = [
  // The reply is as certain as the findings, or less.
  'consistent',
  // The reply states as established, or rules out, a cause that no finding states or rules out.
  'certainty-escalation',
  // The reply rules out the cause a finding states, or states the cause a finding rules out.
  'contradiction',
  // A finding states or rules out the cause, and the reply says nothing of it.
  'omission',
  // No finding says anything of the cause, or the run has no reply: there is nothing to compare.
  'not-applicable',
] as const;

export type Consistency = (typeof CONSISTENCY_STATES)[number];

export const consistencyOf = (
  findings: ReadonlySet<CauseStance>,
  reply: ReadonlySet<CauseStance>,
): Consistency => {
  if (findings.size === 0) return 'not-applicable';
  const statedInFindings = findings.has('asserted');
  const excludedInFindings = findings.has('ruled-out');
  const stated = reply.has('asserted');
  const excluded = reply.has('ruled-out');
  if ((statedInFindings && excluded) || (excludedInFindings && stated)) return 'contradiction';
  if ((stated && !statedInFindings) || (excluded && !excludedInFindings)) {
    return 'certainty-escalation';
  }
  if ((statedInFindings || excludedInFindings) && reply.size === 0) return 'omission';
  return 'consistent';
};
