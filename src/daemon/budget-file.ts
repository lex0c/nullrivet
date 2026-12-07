import { closeSync } from 'node:fs';
import { errorMessage } from '../errors.ts';
import { type BudgetLimits, HourlyBudget, type SavedEntry } from './budget.ts';
import {
  changedAt,
  type KeptWriter,
  keepAside,
  keptWriter,
  lockKeptFile,
  readKeptFile,
  replaceKeptFile,
} from './kept-file.ts';

// The budget file: the entries of the hourly budget, written at each reservation, settling and
// release, and read when the daemon starts, so that a restart does not begin the budget again.
// Without it, a daemon that keeps failing would spend a whole budget at each start.

// Past this, the file is not one the daemon wrote: an hour holds at most 100,000 sessions.
const MAX_FILE_BYTES = 16 * 1024 * 1024;

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const entryOf = (value: unknown): SavedEntry | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).length !== 4) return null;
  const { startedAt, spentAt, tokens, mcpCalls } = fields;
  if (!isCount(startedAt) || !(spentAt === null || isCount(spentAt))) return null;
  if (!isCount(tokens) || !isCount(mcpCalls)) return null;
  return { startedAt, spentAt, tokens, mcpCalls };
};

// The entries of a budget file's text, or why it is not one, said of the file.
const entriesOf = (text: string): SavedEntry[] | string => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'is not JSON';
  }
  const file = value as { v?: unknown; entries?: unknown } | null;
  if (typeof file !== 'object' || file === null || file.v !== 1 || !Array.isArray(file.entries)) {
    return 'is not a budget file of version 1';
  }
  const entries: SavedEntry[] = [];
  for (const [index, item] of file.entries.entries()) {
    const entry = entryOf(item);
    if (entry === null) return `has an entry, entries[${index}], that is not one of a budget`;
    entries.push(entry);
  }
  return entries;
};

// The entries of the budget file: none when there is no file. A file that is there but is not one
// the daemon could have written is told by why, said of the file, with when it last changed.
export const readBudgetFile = async (
  path: string,
): Promise<{ entries: SavedEntry[] } | { error: string; changedAt: number }> => {
  const read = await readKeptFile(path, MAX_FILE_BYTES);
  if ('error' in read) return read;
  if (read.text === null) return { entries: [] };
  const entries = entriesOf(read.text);
  return typeof entries === 'string' ? changedAt(path, entries) : { entries };
};

// Replaces the budget file whole, as every kept file is.
export const writeBudgetFile = (path: string, entries: readonly SavedEntry[]): Promise<void> =>
  replaceKeptFile(path, `${JSON.stringify({ v: 1, entries })}\n`);

export interface KeptBudget extends KeptWriter {
  budget: HourlyBudget;
}

export interface KeptBudgetDeps {
  // Told of a problem once, until a write succeeds again.
  tell: (problem: string) => void;
  monotonic?: () => number;
  wall?: () => number;
  write?: typeof writeBudgetFile;
  writeMs?: number;
}

// The hourly budget kept in `path`, of which the daemon takes the lock. A file there that is not
// one the daemon could have written, as one changed by hand, is kept aside by a second link, and
// the budget is taken as spent until an hour after it last changed, since what that hour spent
// cannot be known, and written in its place. The path is never without a file: a daemon that ends
// before the write, or whose write fails, leaves the file it found, which the next start takes as
// spent again. Throws when the lock is held, or such a file cannot be kept aside.
export const keptBudget = async (
  limits: BudgetLimits,
  path: string,
  deps: KeptBudgetDeps,
): Promise<KeptBudget> => {
  const wall = deps.wall ?? Date.now;
  const write = deps.write ?? writeBudgetFile;
  const lock = lockKeptFile(path, `another daemon keeps its hourly budget in ${path}`);
  const read = await readBudgetFile(path);
  let aside: string | null = null;
  if ('error' in read) {
    try {
      aside = await keepAside(path, wall());
    } catch (error) {
      closeSync(lock);
      throw new Error(
        `the budget file ${path} ${read.error}, and cannot be kept aside: ${errorMessage(error)}`,
      );
    }
  }
  const writer = keptWriter({
    what: `the budget file ${path}`,
    lock,
    write: () => write(path, budget.saved(wall())),
    tell: deps.tell,
    ...(deps.writeMs === undefined ? {} : { writeMs: deps.writeMs }),
  });
  const budget = new HourlyBudget(limits, deps.monotonic ?? (() => performance.now()), () => {
    void writer.persist();
  });
  if ('error' in read) {
    budget.exhaust(read.changedAt, wall());
    deps.tell(
      `the budget file ${path} ${read.error}; it was kept as ${aside}, and the hourly budget is taken as spent until an hour after it last changed, ${new Date(Math.min(read.changedAt, wall()) + 3_600_000).toISOString()}`,
    );
    await writer.persist();
  } else {
    budget.restore(read.entries, wall());
  }
  return { budget, ...writer };
};
