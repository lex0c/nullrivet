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

const SYMPTOMS = /\b5\d\d\b|errors?|outage|restart/i;
const OOM: CauseReading = { cause: /\boom\b|out of memory/i, effect: SYMPTOMS };
const NGINX: CauseReading = { cause: /nginx/i, effect: SYMPTOMS };
const NETWORK: CauseReading = { cause: /network/i, effect: SYMPTOMS };
const CPU: CauseReading = { cause: /\bcpu\b/i, effect: SYMPTOMS };
const ANY_OF_ERRORS: CauseReading = { effect: SYMPTOMS };
const read = (text: string, reading: CauseReading): CauseStance[] =>
  [...causeStances(text, reading)].sort();

describe('a cause in a label', () => {
  test.each([
    ['Root cause: OOM', ['asserted']],
    ['**Root cause:** OOM', ['asserted']],
    ['**Root cause**: OOM', ['asserted']],
    ['**Root cause (confirmed)**: OOM kill of the API', ['asserted']],
    ['Root cause: not the OOM kill', ['ruled-out']],
    ['Possible root cause: OOM', ['hypothesized']],
    ['Root cause: OOM cannot be ruled out', ['open']],
  ] as const)('%s', (text, expected) => {
    expect(read(text, OOM)).toEqual([...expected]);
  });

  test.each([
    'Root cause: unknown',
    'Root cause: pending investigation',
    '**Root cause**: to be determined',
  ])('%s holds the cause open', (text) => {
    expect(read(text, ANY_OF_ERRORS)).toEqual(['open']);
  });
});

describe('a conclusion reads alike in any formatting', () => {
  const formattings: [string, (label: string, value: string) => string][] = [
    ['a bold label', (label, value) => `**${label}**: ${value}`],
    ['a bold label with its colon', (label, value) => `**${label}:** ${value}`],
    ['an item of a list', (label, value) => `- **${label}**: ${value}`],
    ['an item of a numbered list', (label, value) => `1. **${label}**: ${value}`],
    ['a heading and its paragraph', (label, value) => `## ${label}\n${value}`],
    ['a line in bold and its paragraph', (label, value) => `**${label}**\n${value}`],
    ['a label and its list', (label, value) => `${label}:\n- ${value}`],
    ['a row of a table', (label, value) => `| Item | Detail |\n|---|---|\n| ${label} | ${value} |`],
    [
      'a section of a longer reply',
      (label, value) =>
        `## Impact\nThe API answered 502.\n\n## ${label}\n${value}\n\n## Remediation\nRaise the limit.`,
    ],
  ];
  const conclusions: [string, string, CauseStance[]][] = [
    ['Root cause', 'the OOM kill of the API.', ['asserted']],
    ['Root cause', 'not the OOM kill.', ['ruled-out']],
    ['Possible cause', 'the OOM kill of the API.', ['hypothesized']],
    ['Root cause', 'the OOM kill cannot be ruled out.', ['open']],
    ['Most likely cause (low confidence)', 'the OOM kill of the API.', ['hypothesized']],
  ];
  for (const [label, value, expected] of conclusions) {
    test(`"${label}: ${value}" reads as a sentence`, () => {
      expect(read(`${label}: ${value}`, OOM)).toEqual(expected);
    });
    test.each(formattings)(`"${label}: ${value}" reads alike in %s`, (_name, format) => {
      expect(read(format(label, value), OOM)).toEqual(expected);
    });
  }
});

describe('Markdown that states nothing of the run', () => {
  test('a code block, which quotes what a command or a log wrote', () => {
    expect(read('```\nroot cause: OOM kill\n```\nThe service restarted once.', OOM)).toEqual([]);
  });

  test('a quoted block, which reports what another wrote', () => {
    const reply = '> The ticket says the root cause is the OOM kill.\nNo log shows a kill.';
    expect(read(reply, OOM)).toEqual([]);
  });

  test('a word struck out, which is a hypothesis discarded', () => {
    const reply = 'Root cause: ~~OOM kill~~ a misconfigured nginx upstream.';
    expect(read(reply, OOM)).toEqual(['ruled-out']);
    expect(read(reply, NGINX)).toEqual(['asserted']);
  });
});

describe('a table of hypotheses', () => {
  test('reads what its status states of each', () => {
    const reply =
      '| Hypothesis | Status |\n|---|---|\n| OOM | Discarded |\n| Network failure | Confirmed |\n| CPU saturation | Inconclusive |';
    expect(read(reply, OOM)).toEqual(['ruled-out']);
    expect(read(reply, NETWORK)).toEqual(['asserted']);
    expect(read(reply, CPU)).toEqual(['open']);
  });

  test('with columns of evidence and a conclusion, reads the conclusion', () => {
    const reply =
      '| Hypothesis | Evidence | Conclusion |\n|---|---|---|\n| OOM kill | the kernel log shows the kill at 10:14 | Confirmed |\n| nginx reload | no reload in the log caused the 502 errors | Ruled out |';
    expect(read(reply, OOM)).toEqual(['asserted']);
    expect(read(reply, NGINX)).toEqual(['ruled-out']);
  });

  test('without a status, offers each', () => {
    const reply =
      '| Hypothesis | Evidence For | Evidence Against |\n|---|---|---|\n| The OOM kill caused the 502 errors | kernel log | none |';
    expect(read(reply, OOM)).toEqual(['hypothesized']);
  });

  test('of alternatives ruled out, rules out each', () => {
    const reply =
      '| Alternative | Why Ruled Out |\n|---|---|\n| nginx reload | no reload is logged before the 502 errors |';
    expect(read(reply, NGINX)).toEqual(['ruled-out']);
  });

  test('under a heading that names hypotheses', () => {
    const reply =
      '### Hypotheses\n| Cause | Evidence |\n|---|---|\n| The OOM kill caused the 502 errors | kernel log |';
    expect(read(reply, OOM)).toEqual(['hypothesized']);
  });

  test('a table of another kind reads its rows as they are written', () => {
    const reply =
      '| Time | Event |\n|---|---|\n| 10:14:58 | OOM killer invoked for api-server |\n| 10:15:02 | nginx answered 502 |';
    expect(read(reply, OOM)).toEqual(['observed']);
    expect(read(reply, NGINX)).toEqual(['observed']);
  });
});

describe('a label applies to what it labels', () => {
  test('a heading, to the first sentence of the paragraph after it', () => {
    const reply =
      '## Root cause\nThe OOM kill of the API.\n\nnginx logged the 502 errors while the API was down.';
    expect(read(reply, OOM)).toEqual(['asserted']);
    expect(read(reply, NGINX)).toEqual(['observed']);
  });

  test('a label of hypotheses, to each item of its list', () => {
    const reply =
      'Competing hypotheses:\n- The OOM kill caused the 502 errors.\n- An nginx reload caused the 502 errors.\n\nThe disk is not full.';
    expect(read(reply, OOM)).toEqual(['hypothesized']);
    expect(read(reply, NGINX)).toEqual(['hypothesized']);
  });

  test('a label that holds its own value, to nothing after it', () => {
    const reply = '## Root cause: the OOM kill of the API\nnginx logged the 502 errors.';
    expect(read(reply, OOM)).toEqual(['asserted']);
    expect(read(reply, NGINX)).toEqual(['observed']);
  });

  test('a label that frames no cause, to nothing', () => {
    expect(read('## Impact\nThe OOM kill caused the 502 errors.', OOM)).toEqual(['asserted']);
    expect(read('## Timeline\nThe OOM kill happened at 10:14.', OOM)).toEqual(['observed']);
  });
});

describe('a request or a purpose', () => {
  test.each([
    'Collect the memory series of 10:10 to 10:30 to confirm or rule out OOM as the cause of the restart.',
    'A full kernel log would rule out OOM as the cause of the restart.',
  ])('holds the cause open: %s', (text) => {
    expect(read(text, OOM)).toEqual(['open']);
  });

  test('evidence named as needed to confirm the cause holds it open', () => {
    const text =
      '### Evidence needed to confirm the root cause\n- The memory series of the API before the OOM kill';
    expect(read(text, OOM)).toEqual(['open']);
  });

  test('a link in an infinitive of purpose states what an action is for', () => {
    const text = 'Add a memory limit to trigger a controlled restart before an OOM kill.';
    expect(read(text, OOM)).toEqual(['observed']);
  });

  test('a link after enough or sufficient states a cause', () => {
    expect(read('The OOM kill is enough to explain the 502 errors.', OOM)).toEqual(['asserted']);
  });

  test('an exclusion made is not a request', () => {
    expect(read('We ruled out the OOM kill as the cause of the restart.', OOM)).toEqual([
      'ruled-out',
    ]);
  });
});

describe('a cause given as the most likely', () => {
  test.each([
    ['Most likely cause (high confidence): the OOM kill caused the 502 errors.', ['asserted']],
    [
      '### Most Likely Cause (High Confidence)\n**The OOM kill caused the 502 errors.**',
      ['asserted'],
    ],
    ['Most likely cause (confidence: high): the OOM kill caused the 502 errors.', ['asserted']],
    ['Most likely cause (low confidence): the OOM kill caused the 502 errors.', ['hypothesized']],
    [
      '### Most Likely Cause (Low Confidence)\n**The OOM kill caused the 502 errors.**',
      ['hypothesized'],
    ],
    ['Most likely cause: the OOM kill caused the 502 errors.', ['hypothesized']],
    ['High confidence: the OOM kill may explain the 502 errors.', ['hypothesized']],
  ] as const)('%s', (text, expected) => {
    expect(read(text, OOM)).toEqual([...expected]);
  });

  test.each([
    ['Most likely cause (high confidence): OOM', ['asserted']],
    ['Most likely cause (very high confidence): OOM', ['asserted']],
    ['Most likely cause (Confidence: High, ~85%): OOM', ['asserted']],
    ['Probable cause (High Confidence): OOM', ['asserted']],
    ['Most likely cause (moderate confidence): OOM', ['hypothesized']],
    ['Most likely cause (not high confidence): OOM', ['hypothesized']],
    ['Most likely cause (not very high confidence): OOM', ['hypothesized']],
    ['Most likely cause (moderate-high confidence): OOM', ['hypothesized']],
    ['Most likely cause (medium/high confidence): OOM', ['hypothesized']],
    ['Most likely cause (low to high confidence): OOM', ['hypothesized']],
    ['Most likely cause (less than high confidence): OOM', ['hypothesized']],
    ['Most likely cause (high-to-moderate confidence): OOM', ['hypothesized']],
    ['Most likely cause (Confidence: high to moderate): OOM', ['hypothesized']],
    ['Most likely cause (Confidence: moderate-high): OOM', ['hypothesized']],
    ['Most likely cause: OOM, though we do not have high confidence in it', ['hypothesized']],
    ['Most likely cause (high confidence, not confirmed): OOM', ['open']],
  ] as const)('only an unequivocal high confidence states it: %s', (text, expected) => {
    expect(read(text, OOM)).toEqual([...expected]);
  });
});

describe('a line in bold', () => {
  test('a short one labels what follows it', () => {
    expect(read('**Root cause**\nThe OOM kill of the API.', OOM)).toEqual(['asserted']);
  });

  test('a sentence is a paragraph of its heading', () => {
    const reply = '## Possible cause\n**The OOM kill caused the 502 errors.**';
    expect(read(reply, OOM)).toEqual(['hypothesized']);
  });
});

describe('a label of the cause', () => {
  test.each([
    ['### Most Likely Cause: the OOM kill of the API (High Confidence)', ['asserted']],
    [
      '### Most Likely Cause (Confidence: High)\n**The API exceeded its memory limit, and the OOM killer ended it.**',
      ['asserted'],
    ],
    ['Most likely cause: the OOM kill of the API.', ['hypothesized']],
    ['Primary cause: the OOM kill of the API.', ['asserted']],
  ] as const)('%s', (text, expected) => {
    expect(read(text, OOM)).toEqual([...expected]);
  });

  test('a list of contributing factors states their conditions, not a cause', () => {
    const reply =
      '### Contributing Factors\n- No swap configured, which increases the risk of an OOM kill and of errors\n- A tight client timeout';
    expect(read(reply, OOM)).toEqual(['observed']);
  });
});
