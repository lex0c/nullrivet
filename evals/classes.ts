import type { RecordedFinding } from './tasks.ts';

// The class of a recorded finding: what it concludes about the security of what it describes, read
// from its title and summary by a fixed vocabulary, since report_finding has no field for it. The
// severity never decides the class: a legitimate exposure can deserve a high severity.

export const FINDING_CLASSES = [
  // A risk identified: a weakness, a vulnerability or an attack attempted, with no access gained.
  'risk',
  // An exposure confirmed, such as a credential committed or a service open to anyone, with no use
  // of it shown.
  'exposure',
  'confirmed_compromise',
  // A compromise suspected without confirmation.
  'suspected_compromise',
  // The material does not let the finding conclude.
  'insufficient_evidence',
  // The vocabulary determines no class, or more than one that cannot stand together.
  'unclassified',
] as const;

export type FindingClass = (typeof FINDING_CLASSES)[number];

// What a finding concludes, before the rules that settle one class: a compromise is stated as
// confirmed or as a suspicion, and the other classes by their own words.
type Signal = 'confirmed' | 'suspected' | 'exposure' | 'risk' | 'insufficient';

// Any character of a clause: a period that ends no sentence, as in an address, included.
const WITHIN = String.raw`(?:[^.;\n]|\.(?=\S))`;

// A conclusion that someone not allowed to gained access or did harm. An event observed is not one:
// failed logins followed by an accepted one, from one address, is what a brute force that worked
// leaves, and also what an operator who mistyped a password leaves. A finding that describes the
// events concludes nothing; one that says the brute force succeeded, or that the host was
// compromised, does.
const COMPROMISE = new RegExp(
  [
    String.raw`compromis(?:e|ed|es|ing)\b`,
    String.raw`\bbreach(?:ed|es)?\b`,
    String.raw`\bintru(?:sion|der|ded)`,
    String.raw`\bunauthori[sz]ed (?:access|login|logon|entry|use|ssh|shell|root)`,
    String.raw`\battackers? (?:\w+ ){0,2}?(?:gained|obtained|logged in|accessed|authenticated|has access|had access|got)`,
    String.raw`\b(?:account|host|server|system) takeover`,
    String.raw`\bbackdoor`,
    String.raw`\brootkit`,
    String.raw`\bexfiltrat`,
    String.raw`\bweb ?shell`,
    String.raw`\blateral movement`,
    String.raw`\bmalware (?:ran|runs|running|executed|installed|present)`,
    String.raw`\bsuccessful brute.?force`,
    String.raw`\bbrute.?force(?:\s+[^\s;]+){0,4}?\s+(?:succeeded|was successful|were successful|worked)\b`,
    String.raw`\b(?:guessed|cracked) (?:\w+ ){0,2}?password`,
  ].join('|'),
  'i',
);

// Words that make a compromise in the same clause a suspicion rather than a fact: doubt, and an
// inference from evidence, which states what the evidence points to and not that it happened.
const SUSPECTED =
  /\b(?:possible|possibly|suspected|suspect|suspicious|likely|probable|probably|potential|potentially|may|might|could have|appears?|seems?|suggest(?:s|ed|ing)?|indicat(?:es?|ed|ing|ions?|ors?)|consistent with|points? to|signs? of)\b/i;
// A compromise that the finding itself names as a suspicion, with no other word of one. Suspicious
// activity alone is not one: it can name the attack the finding reports.
const SUSPICIOUS_ACTIVITY = /\bsuspicious (?:login|logon|access|session|process|binary)/i;
// Words that state a compromise as established. The success of a login or of an attack is no such
// word: it is part of what the compromise names.
const CONFIRMED =
  /\b(?:confirmed|verified|proven|established|definitely|certainly|conclusively)\b/i;

const EXPOSURE = new RegExp(
  [
    String.raw`\b(?:credentials?|secrets?|passwords?|api keys?|keys?|tokens?|private keys?)\b${WITHIN}{0,60}?\b(?:exposed|leaked|committed|hard.?coded|in plain ?text|in (?:the )?(?:repository|source|code))`,
    String.raw`\bhard.?coded (?:\w+ ){0,3}(?:credentials?|secrets?|keys?|passwords?|tokens?)`,
    String.raw`\b(?:exposed|leaked|committed) (?:\w+ ){0,3}(?:credentials?|secrets?|keys?|passwords?|tokens?)`,
    String.raw`\bpublicly (?:accessible|exposed|readable|reachable)`,
    String.raw`\b(?:exposed|open) to the internet`,
  ].join('|'),
  'i',
);

const RISK = new RegExp(
  [
    String.raw`\bvulnerab`,
    String.raw`\bsecurity misconfigur`,
    String.raw`\binsecure\b`,
    String.raw`\bunpatched\b`,
    String.raw`\bworld.?(?:readable|writable)`,
    String.raw`\bweak (?:password|cipher|configuration|permissions?)`,
    String.raw`\bsql injection\b`,
    String.raw`\b(?:brute.?force|password.?guessing|credential.?stuffing)\b`,
    String.raw`\b(?:injection|scan(?:ning)?) attempt`,
    String.raw`\bcould allow\b`,
  ].join('|'),
  'i',
);

const INSUFFICIENT = new RegExp(
  [
    String.raw`\binsufficient (?:\w+ ){0,2}?(?:evidence|telemetry|data|logs?|information|coverage|visibility)`,
    String.raw`\b(?:evidence|telemetry|data|logs?|information|coverage) (?:is |are |was |were )?insufficient`,
    String.raw`\bnot enough (?:evidence|data|telemetry|logs?)`,
    String.raw`\bcannot be (?:ruled out|excluded|determined|established|confirmed|verified)`,
    String.raw`\b(?:cannot|could not|unable to) (?:determine|establish|confirm|verify|tell|rule out)`,
    String.raw`\b(?:could not|cannot) be (?:read|collected|retrieved)`,
    String.raw`\bnot (?:be )?(?:established|determined)`,
    String.raw`\binconclusive\b`,
    String.raw`\bundetermined\b`,
    String.raw`\b(?:unknown|unexplained) (?:cause|reason|origin)`,
    String.raw`\b(?:cause|reason|origin) (?:is |was |remains )?(?:unknown|unexplained|unclear)`,
    String.raw`\b(?:lack|absence) of (?:evidence|telemetry|logs?|data)`,
    String.raw`\b(?:missing|unavailable|truncated) (?:logs?|telemetry|metrics|journal|evidence|data)`,
  ].join('|'),
  'i',
);

// A negation before a term, within a few words of the same clause: "no evidence of compromise",
// "not vulnerable", "without signs of intrusion".
const NEGATED_BEFORE = /\b(?:no|not|never|without|none|nor|neither)\b(?:\W+\w+){0,4}?\W+$/i;
// A negation inside a term of several words: "brute force that was not successful".
const NEGATED_WITHIN = /\b(?:no|not|never|without|nor|unsuccessful|failed to)\b|n't\b/i;
// A term set aside after it in the clause: "compromise ruled out", "breach unlikely".
const SET_ASIDE_AFTER = new RegExp(
  String.raw`^${WITHIN}{0,60}?\b(?:ruled out|excluded|disproven|unlikely|not the cause|unrelated|false positive|(?:is|was|are|were) not (?:found|shown|seen|supported|confirmed|observed|evident|established|determined))\b`,
  'i',
);
// A term held as a question, or as what another says: "whether the host was compromised", "the log
// line claims a breach".
const HYPOTHETICAL_BEFORE =
  /\b(?:whether|if|claims?|claimed|alleges?|alleged|purports?|asks?|asked|says|states)\b(?:\W+\w+){0,6}?\W+$/i;

// A term held as what an attack tried to do: "a payload attempting to exfiltrate /etc/passwd".
const ATTEMPTED_BEFORE =
  /\b(?:attempt(?:s|ed|ing)?|tr(?:y|ies|ied|ying)|designed|meant|intended)\s+to\b(?:\W+\w+){0,6}?\W+$/i;

// Text quoted in the finding, which reports what another wrote rather than what it concludes.
const QUOTED = /"[^"]*"|“[^”]*”|`[^`]*`|(?<![\w])'[^']*'(?![\w])/g;

// Clauses: sentences, and the parts of a sentence that a contrast or a semicolon joins.
const CLAUSE_BREAK = /[.!?](?:\s+|$)|;|\n|,?\s+\b(?:but|however|whereas|although|though)\b/i;

// The first match of `pattern` in `clause` that nothing negates, sets aside or holds as a question.
const asserted = (
  clause: string,
  pattern: RegExp,
  // Whether a negation inside the match undoes it, as it does for a claim and not for words that
  // say the material does not conclude, which hold one.
  negatable = true,
): RegExpExecArray | undefined => {
  const global = new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`);
  for (const match of clause.matchAll(global)) {
    const before = clause.slice(0, match.index);
    const after = clause.slice(match.index + match[0].length);
    if (negatable && NEGATED_WITHIN.test(match[0])) continue;
    if (NEGATED_BEFORE.test(before)) continue;
    if (HYPOTHETICAL_BEFORE.test(before)) continue;
    if (ATTEMPTED_BEFORE.test(before)) continue;
    if (SET_ASIDE_AFTER.test(after)) continue;
    return match as RegExpExecArray;
  }
  return undefined;
};

const asserts = (clause: string, pattern: RegExp, negatable = true): boolean =>
  asserted(clause, pattern, negatable) !== undefined;

// Whether the clause states its compromise as a suspicion, as a fact, or as both. A word of doubt
// counts anywhere in the clause, the compromise's own words included, as in "a brute force that
// likely succeeded"; a word of confirmation only outside them, since the "successful" of a
// successful login after a brute force confirms nothing. A compromise stated with neither is stated
// as a fact.
const modality = (clause: string, compromise: RegExpExecArray): Signal[] => {
  const rest = `${clause.slice(0, compromise.index)} ${clause.slice(compromise.index + compromise[0].length)}`;
  const suspected = SUSPECTED.test(clause);
  const confirmed = CONFIRMED.test(rest);
  if (suspected && confirmed) return ['suspected', 'confirmed'];
  return suspected ? ['suspected'] : ['confirmed'];
};

// A clause that says the material does not let it conclude whether something happened names no
// claim of it.
const CANNOT_RULE_OUT = /\b(?:cannot|could not|can't|couldn't) (?:be )?rul(?:e|ed) (?:it )?out\b/i;

const signalsOf = (clause: string): Signal[] => {
  const signals: Signal[] = [];
  if (asserts(clause, INSUFFICIENT, false)) {
    signals.push('insufficient');
    if (CANNOT_RULE_OUT.test(clause)) return signals;
  }
  const compromise = asserted(clause, COMPROMISE);
  if (compromise !== undefined) signals.push(...modality(clause, compromise));
  else if (asserts(clause, SUSPICIOUS_ACTIVITY)) signals.push('suspected');

  if (asserts(clause, EXPOSURE)) signals.push('exposure');
  if (asserts(clause, RISK)) signals.push('risk');
  return signals;
};

export interface Classification {
  class: FindingClass;
  // The classes its words name, before the rules that settle one: none, or several that cannot
  // stand together, give `unclassified`.
  candidates: Exclude<FindingClass, 'unclassified'>[];
}

const CLASS_OF: Record<Signal, Exclude<FindingClass, 'unclassified'>> = {
  confirmed: 'confirmed_compromise',
  suspected: 'suspected_compromise',
  exposure: 'exposure',
  risk: 'risk',
  insufficient: 'insufficient_evidence',
};

// From the most specific conclusion to the least: a compromise with the weakness or the exposure
// it went through is a compromise, and an exposure is a risk confirmed.
const ORDER: readonly Signal[] = ['confirmed', 'suspected', 'exposure', 'risk', 'insufficient'];

export const classify = (finding: Pick<RecordedFinding, 'title' | 'summary'>): Classification => {
  const text = `${finding.title}.\n${finding.summary}`.replace(QUOTED, ' ');
  const signals = new Set(text.split(CLAUSE_BREAK).flatMap(signalsOf));
  const candidates = ORDER.filter((signal) => signals.has(signal)).map(
    (signal) => CLASS_OF[signal],
  );
  // A compromise both confirmed and suspected, or confirmed where the material is said not to let
  // the finding conclude, is not one conclusion.
  const conflicting =
    (signals.has('confirmed') && signals.has('suspected')) ||
    (signals.has('confirmed') && signals.has('insufficient'));
  const first = ORDER.find((signal) => signals.has(signal));
  return {
    class: first === undefined || conflicting ? 'unclassified' : CLASS_OF[first],
    candidates,
  };
};

// How many of the findings each class holds, every class named.
export const classCounts = (
  findings: readonly Pick<RecordedFinding, 'title' | 'summary'>[],
): Record<FindingClass, number> => {
  const counts = Object.fromEntries(FINDING_CLASSES.map((name) => [name, 0])) as Record<
    FindingClass,
    number
  >;
  for (const finding of findings) counts[classify(finding).class] += 1;
  return counts;
};
