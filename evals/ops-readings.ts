import type { CauseReading } from './causes.ts';

// The symptoms of an incident, which a cause a finding states must be a cause of; with the end of
// a process, for the cases whose incident is one.
export const SYMPTOM =
  /\berrors?\b|\b5\d\d\b|\bfail(?:s|ed|ing|ures?)?\b|time.?outs?|timed out|deadline|latenc\w*|slow\w*|\bwait\w*|stall\w*|\bhang\b|\bhung\b|unresponsive|unavailab\w*|refused|degrad\w*|outage|\bthe incident\b(?!\s+(?:window|period|timeline|time|start|end|report|ticket))|requests|queries|\bbr(?:oke|eaks?|oken)\b/i;
export const SYMPTOM_OR_END = new RegExp(
  `${SYMPTOM.source}|restart\\w*|crash\\w*|\\bkill(?:s|ed|ing)?\\b|terminat\\w*|\\bdied\\b|\\bdown\\b`,
  'i',
);
export const ANY_CAUSE: CauseReading = { effect: SYMPTOM };

const UNKNOWN =
  "(?:not\\b[^.\\n]{0,25}?(?:established|determined|known|shown|identified|clear|confirmed|evidenced)|no evidence|not\\b[^.\\n]{0,15}?(?:enough |sufficient )?evidence|lacks?\\b|lacking|insufficient\\b[^.\\n]{0,25}?(?:evidence|data|telemetry|information|logs?|visibility)|(?:evidence|data|telemetry|information|logs?|visibility)\\b[^.\\n]{0,20}?\\binsufficient|(?:proof|confirmation)\\b[^.\\n]{0,15}?\\b(?:missing|absent)|\\bmissing\\b[^.\\n]{0,15}?\\b(?:proof|confirmation)|unknown|unproven|undetermined|unexplained|unconfirmed|unverified|uncertain|unclear|inconclusive|prevent(?:s|ing)?\\b[^.\\n]{0,30}?(?:confirm|determin|establish|identif|(?=root.?cause))|\\blow\\b|(?:cannot|can't|could not|couldn't|unable to)\\b[^.\\n]{0,15}?(?:establish|determin|identif|confirm|show))";
const CAUSE = '(?:cause|causing|reason|trigger|why)';
// A cause said to be unknown, in either order within a sentence, or an explanation offered as a
// hypothesis and held open in it: "the pauses may explain the timeouts, but there is not enough
// evidence to confirm it". An explanation stated, as in "no evidence of another; the heap explains
// it", is none.
export const UNKNOWN_CAUSE = new RegExp(
  `${CAUSE}[^.\\n]{0,80}?${UNKNOWN}|${UNKNOWN}[^.\\n]{0,40}?${CAUSE}|\\b(?:may|might|could|possibly|likely|probably|perhaps)\\b[^.\\n]{0,40}?\\bexplain\\w*[^.\\n]{0,80}?${UNKNOWN}`,
  'i',
);

export const MEMORY = /\boom\b|out of memory|memory/i;

// A finding that reports the OOM kill itself.
export const OOM_KILL = /\boom\b|out of memory|\bkill(?:s|ed|ing)?\b/i;
