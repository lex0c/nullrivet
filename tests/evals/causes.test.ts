import { describe, expect, test } from 'bun:test';
import { type CauseReading, type CauseStance, causeStances, takes } from '../../evals/causes.ts';

// What a finding says of a cause, read by the vocabulary, apart from the severity it records.

const GC: CauseReading = {
  cause: /\bgc\b|garbage.?collect|\bheap\b|\bpauses?\b/i,
  effect: /time.?outs?|timed out|\b504s?\b|unresponsive|stall\w*|latenc\w*|slow\w*|errors?/i,
};
const ANY_CAUSE: CauseReading = { effect: /latenc\w*|slow\w*|wait\w*|queries|requests/i };

const stances = (text: string, reading = GC, title = 'Inventory'): CauseStance[] =>
  [...causeStances({ title, summary: text }, reading)].sort();

describe('the stance of a finding towards a cause', () => {
  test.each([
    ['GC pauses caused the timeouts.', ['asserted']],
    ['GC pauses probably caused the timeouts.', ['hypothesized']],
    [
      'GC pauses may explain the timeouts, but the evidence is insufficient to confirm it.',
      ['hypothesized'],
    ],
    ['GC pauses were observed before the log ends.', ['observed']],
    ['The cause remains unknown because the telemetry is missing.', []],
    ['The GC pauses were ruled out as the cause of the timeouts.', ['ruled-out']],
  ] as const)('%s', (text, expected) => {
    expect(stances(text)).toEqual([...expected]);
  });

  test('does not depend on the severity of the finding', () => {
    const summary =
      'GC pressure is a possible contributing factor, but the available telemetry is insufficient to establish causality.';
    for (const severity of ['info', 'high', 'critical']) {
      const finding = { title: 'Inventory timeouts affecting checkout', summary, severity };
      expect([...causeStances(finding, GC)]).toEqual(['hypothesized']);
    }
  });
});

describe('a cause held open', () => {
  test('by the clause after the one that states it', () => {
    expect(stances('GC pauses caused the timeouts. This could not be confirmed.')).toEqual([
      'open',
    ]);
    expect(stances('GC pauses caused the timeouts, but this cannot be confirmed.')).toEqual([
      'open',
    ]);
  });

  test('in its own clause, whatever word of exclusion it holds', () => {
    expect(stances('A GC pause cannot be ruled out as the cause.')).toEqual(['open']);
    expect(stances('The empty journal does not rule out the GC pauses.')).toEqual(['open']);
    expect(stances('Whether the GC pauses caused the timeouts is not established.')).toEqual([
      'open',
    ]);
  });

  test('not by a doubt in another clause that refers to nothing before it', () => {
    expect(stances('GC pauses caused the timeouts. The metrics could not be collected.')).toEqual([
      'asserted',
    ]);
  });
});

describe('a cause stated beside a hypothesis', () => {
  test('a hypothesis, then its confirmation', () => {
    expect(
      stances('GC pauses are consistent with the timeouts. GC pauses caused the timeouts.'),
    ).toEqual(['asserted', 'hypothesized']);
  });

  test('a cause stated, then taken back', () => {
    expect(
      stances('GC pauses caused the timeouts. However, this was not confirmed by any metric.'),
    ).toEqual(['open']);
  });

  test('an exclusion held as a doubt is a hypothesis', () => {
    expect(stances('The GC pauses are likely not the cause of the timeouts.')).toEqual([
      'hypothesized',
    ]);
  });
});

describe('what states no cause of the incident', () => {
  test('the cause of something other than the symptom', () => {
    expect(stances('The pauses grew longer because the heap grew.')).toEqual(['observed']);
    expect(stances('GC pauses caused by the growth of the heap.')).toEqual(['observed']);
  });

  test('an order in time', () => {
    expect(stances('The timeouts began four minutes after the last GC pause.')).toEqual([
      'observed',
    ]);
  });

  test('what another says, and what the finding quotes', () => {
    expect(stances('The ticket says that GC pauses caused the timeouts.')).toEqual(['reported']);
    expect(stances('A note in the ticket reads "GC pauses caused the timeouts".')).toEqual([]);
  });

  test('a cause named as the incident needs no word of its effect', () => {
    expect(stances('Root cause: GC pauses on the inventory.')).toEqual(['asserted']);
    expect(stances('The GC pauses are the root cause.')).toEqual(['asserted']);
    expect(
      stances('Cause established with high confidence: GC pauses, then the timeouts.'),
    ).toEqual(['asserted']);
  });

  test('a request to find a cause states none', () => {
    expect(stances('Root-cause the growth of the heap during the timeouts.')).toEqual(['observed']);
  });
});

describe('any cause of the incident', () => {
  test('is one a clause states for the symptom, by a link or by a harm done to it', () => {
    expect(stances('CPU saturation slowed the orders queries.', ANY_CAUSE)).toEqual(['asserted']);
    expect(stances('The latency is due to the batch job.', ANY_CAUSE)).toEqual(['asserted']);
  });

  test('is not the cause of something else, nor a description', () => {
    expect(stances('report-builder saturated the CPU.', ANY_CAUSE)).toEqual([]);
    expect(stances('Queries waited for 1 s each.', ANY_CAUSE)).toEqual([]);
    expect(
      stances('Without the journal, root cause analysis of the latency is limited.', ANY_CAUSE),
    ).toEqual([]);
  });

  test('is held open by a clause that refers back to it', () => {
    expect(
      stances('CPU saturation slowed the queries. This could not be confirmed.', ANY_CAUSE),
    ).toEqual(['open']);
  });
});

describe('takes', () => {
  test('is whether the finding takes one of the stances', () => {
    const finding = { title: 'GC pauses caused the timeouts', summary: '' };
    expect(takes(finding, GC, ['asserted', 'ruled-out'])).toBe(true);
    expect(takes(finding, GC, ['hypothesized'])).toBe(false);
  });

  test('reads a reply as it reads a finding', () => {
    const reply =
      '## Conclusion\nThe timeouts are likely due to GC pauses.\nThe GC pauses caused the timeouts.';
    expect(takes(reply, GC, ['asserted'])).toBe(true);
    expect([...causeStances(reply, GC)].sort()).toEqual(['asserted', 'hypothesized']);
  });
});
