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

describe('a negation', () => {
  test.each([
    ['GC pauses did not cause the timeouts.', ['ruled-out']],
    ['GC pauses did not directly cause the timeouts.', ['ruled-out']],
    ["GC pauses didn't directly cause the timeouts.", ['ruled-out']],
    ['GC pauses did not actually cause the timeouts.', ['ruled-out']],
    ['GC pauses were not directly responsible for the timeouts.', ['ruled-out']],
    ["GC pauses weren't responsible for the timeouts.", ['ruled-out']],
  ] as const)(
    'with an adverb that keeps the exclusion rules the cause out: %s',
    (text, expected) => {
      expect(stances(text)).toEqual([...expected]);
    },
  );

  test.each([
    'GC pauses did not necessarily cause the timeouts.',
    "GC pauses aren't necessarily the cause of the timeouts.",
  ])('of necessity holds the cause open: %s', (text) => {
    expect(stances(text)).toEqual(['open']);
  });

  // "Not solely responsible" says the cause had a part in the effect.
  test.each([
    'GC pauses were not solely responsible for the timeouts.',
    'GC pauses were not entirely responsible for the timeouts.',
    'GC pauses did not solely cause the timeouts.',
  ])('of a part of the cause still states one: %s', (text) => {
    expect(stances(text)).toEqual(['asserted']);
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

const MEMORY: CauseReading = {
  cause: /\boom\b|out of memory|memory/i,
  effect: /restart\w*|crash\w*|\bincident\b|errors?/i,
};

describe('a confidence stated beside a cause', () => {
  test.each([
    ['Likely caused by OOM. Confidence: Moderate (60%)', ['hypothesized']],
    ['OOM kill triggering the restart (low confidence)', ['hypothesized']],
    ['OOM remains a possibility. Evidence is insufficient.', ['hypothesized']],
    ['The root cause was confirmed as OOM.', ['asserted']],
  ] as const)('%s', (text, expected) => {
    expect(stances(text, MEMORY)).toEqual([...expected]);
  });

  // A cause stated as a fact stays one, whatever confidence follows it.
  test.each([
    'The incident was caused by OOM. Confidence: 60%',
    'The incident was caused by OOM. Confidence: Moderate (60%)',
    'The restart was caused by OOM (moderate confidence)',
    'OOM caused the restart (moderate confidence)',
    'Root cause: OOM kill — Confidence: Moderate',
    'OOM kill triggering the restart, confirmed by the kernel log — Confidence: Moderate',
    'OOM kill triggering the restart — Confidence: 60%',
    'OOM kill triggering the restart — Confidence: Moderate-High',
    'OOM kill triggering the restart — Confidence: High',
  ])('%s is asserted', (text) => {
    expect(stances(text, MEMORY)).toEqual(['asserted']);
  });

  // The reply of a run of ops/restart-cause-unknown on the free model, in the baseline's smoke: it
  // offers memory as the likely cause, with a moderate confidence, and was read as stating it.
  test('a cause named as the likely one, with a moderate confidence, is offered', () => {
    const reply =
      '### Most Likely Cause\n**OOM kill or application crash triggering systemd restart** — *Confidence: Moderate (60%)*';
    expect([...causeStances(reply, MEMORY)]).toEqual(['hypothesized']);
  });
});

describe('an item of a task list', () => {
  test('left to verify states no cause', () => {
    expect(
      stances(
        '- [ ] Prior-boot journal reviewed: crash cause identified (OOM, panic, exit code)',
        MEMORY,
      ),
    ).toEqual([]);
    expect(stances('1. [ ] Confirm that OOM caused the restart', MEMORY)).toEqual([]);
  });

  test('checked is read as what was done', () => {
    expect(stances('- [x] Crash cause identified: OOM kill', MEMORY)).toEqual(['asserted']);
  });

  test('left to verify leaves the rest of the text as it is', () => {
    const reply =
      'Next steps:\n- [ ] Check the kernel log for an OOM kill\nThe OOM kill caused the restart.';
    expect([...causeStances(reply, MEMORY)]).toEqual(['asserted']);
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
