import type { AgentEndReason } from '../agent/events.ts';
import type { UpdateOutcome } from '../update/update.ts';

export const EXIT_CODES: Record<AgentEndReason | 'usage', number> = {
  done: 0,
  error: 1,
  usage: 2,
  budget: 3,
  aborted: 130,
};

// What --verify-evidence exits with: apart from the codes above, so that a script tells an
// incomplete log from a mistyped option.
export const EVIDENCE_EXIT_CODES = { complete: 0, corrupted: 1, incomplete: 4 } as const;

// What --update, --update-to and --check-update exit with. 4 says a later release exists, apart
// from a failure, so that a script tells the two apart.
export const UPDATE_EXIT_CODES: Record<UpdateOutcome, number> = {
  current: 0,
  updated: 0,
  available: 4,
  failed: 1,
  interrupted: EXIT_CODES.aborted,
};
