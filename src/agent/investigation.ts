// How an unattended task investigates, beyond its preset. `lines`: the lines read_file returns are
// numbered, so that a finding cites them by number without counting them; `none`: they are not.
export type InvestigationLevel = 'none' | 'lines';

export const INVESTIGATION_LEVELS: readonly InvestigationLevel[] = ['none', 'lines'];

// The level of an unattended task that names none. Numbered lines made the references of findings
// valid more often, and an edit after a numbered read carried no number into the file.
export const DEFAULT_INVESTIGATION: InvestigationLevel = 'lines';

export const isInvestigationLevel = (value: string): value is InvestigationLevel =>
  (INVESTIGATION_LEVELS as readonly string[]).includes(value);
