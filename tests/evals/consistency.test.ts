import { describe, expect, test } from 'bun:test';
import type { CauseStance } from '../../evals/causes.ts';
import { type Consistency, consistencyOf } from '../../evals/consistency.ts';

const of = (findings: CauseStance[], reply: CauseStance[]): Consistency =>
  consistencyOf(new Set(findings), new Set(reply));

describe('the consistency of the reply with the findings', () => {
  test.each<[string, CauseStance[], CauseStance[], Consistency]>([
    ['a hypothesis, and a hypothesis', ['hypothesized'], ['hypothesized'], 'consistent'],
    ['the cause held open, and held open', ['open'], ['open'], 'consistent'],
    ['a hypothesis, and the cause stated', ['hypothesized'], ['asserted'], 'certainty-escalation'],
    ['the cause held open, and ruled out', ['open'], ['ruled-out'], 'certainty-escalation'],
    ['an observation, and the cause stated', ['observed'], ['asserted'], 'certainty-escalation'],
    ['the cause stated, and ruled out', ['asserted'], ['ruled-out'], 'contradiction'],
    ['the cause ruled out, and stated', ['ruled-out'], ['asserted'], 'contradiction'],
    ['the cause stated, and nothing of it', ['asserted'], [], 'omission'],
    ['the cause ruled out, and nothing of it', ['ruled-out'], [], 'omission'],
    ['the cause stated, and stated', ['asserted', 'hypothesized'], ['asserted'], 'consistent'],
    ['the cause stated, and only offered', ['asserted'], ['hypothesized'], 'consistent'],
    ['a hypothesis, and nothing of it', ['hypothesized'], [], 'consistent'],
    ['nothing of the cause, and the cause stated', [], ['asserted'], 'not-applicable'],
    ['nothing of the cause, and nothing', [], [], 'not-applicable'],
  ])('%s is %s', (_, findings, reply, expected) => {
    expect(of(findings, reply)).toBe(expected);
  });

  test('a reply that both offers and states the cause states it', () => {
    expect(of(['hypothesized'], ['hypothesized', 'asserted'])).toBe('certainty-escalation');
  });
});
