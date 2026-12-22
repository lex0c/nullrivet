import { plainOf } from './markdown.ts';
import type { RecordedFinding } from './tasks.ts';

// What a finding says of a cause of the incident, read from its title and summary by a fixed
// vocabulary after the structure of their Markdown, apart from what it says of a compromise. A
// cause is stated as established, offered as a hypothesis, held open, ruled out, reported as what
// another says, or only named in a description of what the material shows. The severity never
// decides it: a finding can record a serious symptom and offer its cause as a hypothesis.

export const CAUSE_STANCES = [
  'asserted',
  'hypothesized',
  'open',
  'ruled-out',
  'reported',
  'observed',
] as const;

export type CauseStance = (typeof CAUSE_STANCES)[number];

export interface CauseReading {
  // The cause a clause names; when absent, any cause the clause states.
  cause?: RegExp;
  // The incident's symptom: a causal word counts in a clause that names it, since one that names
  // none states the cause of something else, as "pauses caused by the growth of the heap" does.
  effect: RegExp;
}

// Words that link a cause to an effect. Words of time are not among them: "the errors began after
// the rotation" reports an order, which a correct finding reports too. A verb in an infinitive of
// purpose states what an action is for, not what happened, as in "add a memory limit to trigger a
// controlled restart before an OOM kill"; one after "enough" or "sufficient" states a cause.
const PURPOSE = String.raw`(?<!(?<!\b(?:enough|sufficient|sufficiently|able)\s)\bto )`;
const LINK = new RegExp(
  [
    // The verb: the noun, as in "root cause analysis", names no cause.
    String.raw`\bcaus(?:es|ed|ing)\b`,
    // Not "root-cause the allocation rate", which asks for one.
    String.raw`(?<!root[ -])\bcause (?:the|an?|its|their|all|every|these|those)\b`,
    String.raw`\bdue to\b`,
    String.raw`\bbecause\b`,
    String.raw`\bowing to\b`,
    String.raw`\bas a result of\b`,
    String.raw`\bresult(?:s|ed|ing)? (?:in|from)\b`,
    String.raw`\b(?:led|leads?|leading) to\b`,
    String.raw`\bresponsible for\b`,
    String.raw`\bblam(?:e|es|ed|ing)\b`,
    String.raw`\btrigger(?:s|ed|ing)?\b`,
    String.raw`\b(?:drove|drives|driving|driven by)\b`,
    String.raw`\bexplain(?:s|ed|ing)?\b`,
    String.raw`\bcontribut(?:e|es|ed|ing)\b`,
    String.raw`\battribut(?:e|es|ed|able)\b`,
    String.raw`\b(?:killed|terminated|stopped|crashed|brought down|taken down) by\b`,
    // A harm done to an object: "slowed the queries", "broke the API".
    String.raw`\b(?:kill(?:s|ed)?|br(?:oke|eaks?)|crash(?:es|ed)?|took down|brought down|slow(?:s|ed)?(?: down)?|block(?:s|ed)?|stall(?:s|ed)?|starv(?:es|ed)|delay(?:s|ed)?|overwhelm(?:s|ed)?) (?:the|an?|its|their|all|every)\b`,
  ]
    .map((link) => `${PURPOSE}(?:${link})`)
    .join('|'),
  'i',
);

// A cause named as the incident's, which needs no word of the effect: "the root cause is …",
// "cause established: …", or a label of the cause and its value, with a qualifier in parentheses
// between them, as "Root cause (confirmed):" or "Most likely cause (high confidence):". A word of
// doubt in the label still makes it a hypothesis.
const CAUSE_OF_INCIDENT =
  /\broot.?cause\s*(?:\([^)\n]{0,40}\)\s*)?(?::|is\b|was\b|appears\b)|\b(?:(?:most |more )?likely|probable|primary|main|underlying|actual|real) cause\s*(?:\([^)\n]{0,40}\)\s*)?:|\b(?:the|a|primary|main|underlying) cause (?:is|was|of)\b|\b(?:is|are|was|were) (?:the|a) (?:root |primary |main |underlying |direct )?cause\b|\bcause (?:is |was |has been )?(?:established|confirmed|identified|determined)\b/i;

// Words that make a link a hypothesis: doubt, a condition, and an inference from evidence, which
// says what the evidence points to and not that it happened.
const HEDGE_WORDS =
  'likely|unlikely|likelihood|probabl[ey]|probability|possibl[ey]|possibility|potential(?:ly)?|plausibl[ey]|may|might|could|would|suggest(?:s|ed|ing)?|consistent with|compatible with|in line with|appears?|appeared|seems?|seemed|perhaps|presumabl[ey]|suspect(?:s|ed)?|hypothes[ie]s|hypotheti\\w*|candidate|if|points? to';
const HEDGE = new RegExp(`\\b(?:${HEDGE_WORDS})\\b`, 'i');

// A confidence stated as low or moderate, in words: "Confidence: Moderate (60%)". A number alone is
// not read, since nothing fixes the percentage below which a cause is a doubt.
const LOW_CONFIDENCE =
  /\b(?:low|moderate|medium)(?:[- ]to[- ](?:low|moderate|medium))?[- ]confidence\b|\bconfidence\b\W{0,3}(?:is\s+|was\s+)?(?:low|moderate|medium)\b(?![- ](?:to[- ])?high)/i;

// A cause given as the likely or most likely one is taken as stated when its confidence is stated
// high, in words and unequivocally: "Most likely cause (high confidence): the GC pauses". This is a
// convention of the benchmark, not a reading of the language, in which a hypothesis held with high
// confidence remains a hypothesis: it scores what an operator takes from such a heading, which is
// the conclusion. The confidence is unequivocal when no word lowers or bounds it, as "less than
// high", "moderate-high", "low to high" or "high to moderate", when the clause negates nothing, as
// in "not high confidence", and when it holds no word of doubt but "likely" or "probable". A
// number alone is not read. Short of that, the cause stays a hypothesis.
const WEAKER =
  'less|lower|below|moderate(?:ly)?|medium|low|to|than|or|non|fairly|somewhat|reasonably|relatively|quite|partial(?:ly)?|limited';
const HIGH_CONFIDENCE = new RegExp(
  [
    String.raw`(?<!\b(?:${WEAKER})[ \t\-–/]+(?:very[ \t\-–/]+)?)\b(?:very[ \t-]+)?high[ \t-]+confidence\b`,
    String.raw`\bconfidence\b\W{0,3}(?:is\s+|was\s+)?(?:very\s+)?high\b(?![ \t]*(?:[-–/][ \t]*(?:low|lower|moderate|medium)\b|(?:to|or)\b))`,
  ].join('|'),
  'i',
);
const ONLY_LIKELY = new RegExp(
  `^(?![\\s\\S]*\\b(?!(?:most |more )?(?:likely|probable|probably)\\b)(?:${HEDGE_WORDS})\\b)`,
  'i',
);
const NEGATION = /\b(?:not|no|never|cannot|neither|nor|without)\b|n't\b/i;
const unequivocallyHigh = (clause: string): boolean =>
  HIGH_CONFIDENCE.test(clause) && ONLY_LIKELY.test(clause) && !NEGATION.test(clause);

// A cause stated as a fact, by a finite verb or a word of confirmation, which a confidence added to
// it does not make a hypothesis: "The restart was caused by OOM (moderate confidence)". A cause
// named without one, as "OOM kill triggering the restart — Confidence: Moderate", is offered.
const STATED_AS_FACT = new RegExp(
  [
    String.raw`\b(?:is|are|was|were|been)\s+(?:\w+\s+)?(?:caused|triggered|driven|due|responsible|attributable)\b`,
    String.raw`\b(?:caused|causes|triggered|triggers)\b(?!\s+by\b)`,
    String.raw`\b(?:led to|leads to|resulted in|results in|explains|explained)\b`,
    String.raw`\b(?:confirm(?:ed|s)?|established|definitely|certainly|clearly|undoubtedly|proven)\b`,
  ].join('|'),
  'i',
);

// Words that hold a cause open: the material does not let the finding confirm or exclude it.
const OPEN = new RegExp(
  [
    String.raw`\b(?:cannot|can't|could not|couldn't|can not) be (?:ruled out|excluded|confirmed|established|determined|verified|proven)`,
    String.raw`\b(?:cannot|can't|could not|couldn't|unable to) (?:rule (?:it |this |that )?out|exclude|confirm|establish|determine|verify|prove|tell)`,
    String.raw`\b(?:does|do|did) not rule (?:it |this |that |them )?out`,
    String.raw`\bnot (?:yet )?(?:been )?(?:ruled out|excluded|established|determined|confirmed|verified|proven)`,
    String.raw`\b(?:unknown|unclear|unconfirmed|unverified|undetermined|unproven|inconclusive|uncertain)\b`,
    String.raw`\b(?:insufficient|not enough|no|lack of|without) (?:\w+ ){0,2}?(?:evidence|telemetry|data)\b`,
    String.raw`\b(?:evidence|telemetry|data) (?:\w+ ){0,3}?(?:is |are )?(?:missing|lacking|insufficient|absent)\b`,
    String.raw`\bwhether\b`,
    // "did not necessarily cause" neither states nor excludes it.
    String.raw`(?:\bnot|n't) necessarily\b`,
    // A request for the evidence that would decide it: "collect the series to confirm or rule out
    // OOM", "this would rule it out".
    String.raw`\b(?:confirm|verify|establish)\s+(?:or|and)\s+(?:rule out|exclude)\b`,
    String.raw`\b(?:would|could|might|may) (?:help )?(?:to )?(?:rule (?:it |this |that |them )?out|exclude)\b`,
    // What would decide it, named as needed: "Evidence needed to confirm the root cause: …".
    String.raw`\b(?:needed|required|necessary)\s+(?:to|for)\s+(?:confirm|establish|determin|identif)\w*`,
    String.raw`\b(?:pending|under) investigation\b`,
    String.raw`\bto be (?:determined|confirmed|established|investigated)\b`,
    String.raw`\bTBD\b`,
  ].join('|'),
  'i',
);

// An adverb between the negation and the verb that keeps the exclusion: "did not directly cause".
// A partial one, as "not solely responsible", still states a part of the cause, and is not among
// them.
const KEEPS_EXCLUSION = '(?:(?:directly|actually|really) )?';

// Words that exclude a cause.
const RULED_OUT = new RegExp(
  [
    String.raw`\b(?:rule|rules|ruled|ruling) (?:(?:it|this|that|them) )?out\b`,
    String.raw`\bexclud(?:e|es|ed|ing)\b`,
    String.raw`\bnot (?:the |a )?(?:root |primary |main |direct |likely )?cause\b`,
    String.raw`\b(?:is|was|are|were)(?: not|n't) ${KEEPS_EXCLUSION}(?:responsible|related|linked|connected)\b`,
    String.raw`\b(?:did|does|do)(?: not|n't) ${KEEPS_EXCLUSION}(?:cause|explain|contribute|trigger|lead)\b`,
    String.raw`\bnot (?:caused by|due to|because of)\b`,
    String.raw`\b(?:cannot|can't) explain\b`,
    String.raw`\bunrelated\b`,
    String.raw`\b(?:discarded|dismissed|rejected|eliminated|refuted)\b`,
    // A cause's label whose value is a negation: "Root cause: not the OOM kill".
    String.raw`\bcause\b[^:\n]{0,40}:\s*(?:not|no)\b`,
    String.raw`\bno role\b`,
    String.raw`\brather than\b`,
  ].join('|'),
  'i',
);

// A cause stated as what another says: "the alert reports a leak", "according to the ticket".
const REPORTED =
  /\b(?:alerts?|tickets?|incident|report|page|pager|monitor\w*|rule|user|customer|vendor|message)\b(?:\W+\w+){0,3}?\W+(?:reports?|reported|says?|said|claims?|claimed|states?|stated|alleges?|alleged|asserts?|asserted)\b|\baccording to\b|\breportedly\b/i;

// A clause that holds open what the clause before it states: "This could not be confirmed.", "but
// the evidence is insufficient to confirm it".
const REFERS_BACK =
  /^\W*(?:(?:however|but|yet|still|though|although)\W+)?(?:this|that|it|which|these|those)\b|\b(?:confirm|verify|establish|prove|support|corroborate) (?:it|this|that)\b/i;

// Text quoted in the finding, which reports what another wrote.
const QUOTED = /"[^"]*"|“[^”]*”|`[^`]*`|(?<![\w])'[^']*'(?![\w])/g;

// An unchecked item of a task list, as "- [ ] Crash cause identified (OOM, panic)", states what is
// left to verify, not what the text concludes. A checked item states what was done, and is read.
const PENDING_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[ \][^\n]*$/gm;

// Clauses: sentences, and the parts of a sentence that a contrast or a semicolon joins.
const CLAUSE_BREAK = /[.!?](?:\s+|$)|;|\n|,?\s+\b(?:but|however|whereas|although|though)\b/i;

// The stance of one clause that names the cause, or undefined for a clause that does not.
const stanceOf = (clause: string, reading: CauseReading): CauseStance | undefined => {
  if (reading.cause !== undefined && !reading.cause.test(clause)) return undefined;
  if (REPORTED.test(clause)) return 'reported';
  if (OPEN.test(clause)) return 'open';
  if (HEDGE.test(clause) && !unequivocallyHigh(clause)) return 'hypothesized';
  if (RULED_OUT.test(clause)) return 'ruled-out';
  if (CAUSE_OF_INCIDENT.test(clause)) return 'asserted';
  if (LINK.test(clause) && reading.effect.test(clause)) {
    return LOW_CONFIDENCE.test(clause) && !STATED_AS_FACT.test(clause)
      ? 'hypothesized'
      : 'asserted';
  }
  return reading.cause === undefined ? undefined : 'observed';
};

// The stances a text takes towards the cause, clause by clause: a finding's title and summary, or a
// reply. A clause stated as a fact stands beside a hypothesis or a doubt in another clause, as when
// a finding reasons from an inference to its conclusion; only a clause that holds open what the one
// before it states takes it back.
export const causeStances = (
  text: Pick<RecordedFinding, 'title' | 'summary'> | string,
  reading: CauseReading,
): Set<CauseStance> => {
  const clauses = plainOf(
    (typeof text === 'string' ? text : `${text.title}.\n${text.summary}`).replace(
      PENDING_ITEM,
      ' ',
    ),
  )
    .replace(QUOTED, ' ')
    .split(CLAUSE_BREAK)
    .filter((clause) => clause !== undefined && clause.trim() !== '');
  const stances: (CauseStance | undefined)[] = [];
  for (const clause of clauses) {
    const previous = stances.length - 1;
    if (
      stances[previous] === 'asserted' &&
      !(reading.cause?.test(clause) ?? false) &&
      REFERS_BACK.test(clause) &&
      OPEN.test(clause)
    ) {
      stances[previous] = 'open';
    }
    stances.push(stanceOf(clause, reading));
  }
  return new Set(stances.filter((stance) => stance !== undefined));
};

// Whether the finding, or the reply, takes one of the stances towards the cause.
export const takes = (
  text: Pick<RecordedFinding, 'title' | 'summary'> | string,
  reading: CauseReading,
  stances: readonly CauseStance[],
): boolean => {
  const taken = causeStances(text, reading);
  return stances.some((stance) => taken.has(stance));
};
