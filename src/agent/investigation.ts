// How an unattended task investigates, beyond its preset. `lines`: the lines read_file returns are
// numbered, so that a finding cites them by number without counting them.
export type InvestigationLevel = 'lines';

export const INVESTIGATION_LEVELS: readonly InvestigationLevel[] = ['lines'];

export const isInvestigationLevel = (value: string): value is InvestigationLevel =>
  (INVESTIGATION_LEVELS as readonly string[]).includes(value);
