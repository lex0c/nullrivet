import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { errorMessage } from '../errors.ts';
import { type BudgetLimits, HourlyBudget, type SavedEntry } from './budget.ts';

// The budget file: the entries of the hourly budget, written at each reservation and each
// settling, and read when the daemon starts, so that a restart does not begin the budget again.
// Without it, a daemon that keeps failing would spend a whole budget at each start.

// Past this, the file is not one the daemon wrote: an hour holds at most 100,000 sessions.
const MAX_FILE_BYTES = 16 * 1024 * 1024;

// Why the file at the descriptor cannot be the budget file, or null: a regular file of this user,
// unreadable by its group and others, with one link, as the configuration's check requires.
const refusal = (fd: number): string | null => {
  const info = fstatSync(fd);
  return !info.isFile()
    ? 'is not a regular file'
    : info.uid !== process.getuid?.()
      ? 'belongs to another user'
      : (info.mode & 0o077) !== 0
        ? 'can be read or written by its group or by others'
        : info.nlink !== 1
          ? 'has more than one link'
          : info.size > MAX_FILE_BYTES
            ? `is larger than ${MAX_FILE_BYTES} bytes`
            : null;
};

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

// The entries of the budget file: none when there is no file, or why it cannot be taken, said of
// the file.
export const readBudgetFile = (path: string): { entries: SavedEntry[] } | { error: string } => {
  let fd: number;
  try {
    // Without blocking: a FIFO in its place would hold the open.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [] };
    return { error: `cannot be opened: ${errorMessage(error)}` };
  }
  let text: string;
  try {
    const refused = refusal(fd);
    if (refused !== null) return { error: refused };
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      if (total > MAX_FILE_BYTES) return { error: `is larger than ${MAX_FILE_BYTES} bytes` };
      chunks.push(chunk.subarray(0, read));
    }
    text = Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    return { error: `cannot be read: ${errorMessage(error)}` };
  } finally {
    closeSync(fd);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: 'is not JSON' };
  }
  const file = value as { v?: unknown; entries?: unknown } | null;
  if (typeof file !== 'object' || file === null || file.v !== 1 || !Array.isArray(file.entries)) {
    return { error: 'is not a budget file of version 1' };
  }
  const entries: SavedEntry[] = [];
  for (const [index, item] of file.entries.entries()) {
    const entry = entryOf(item);
    if (entry === null)
      return { error: `has an entry, entries[${index}], that is not one of a budget` };
    entries.push(entry);
  }
  return { entries };
};

// Replaces the budget file whole: a new file beside it, synced, then renamed over it, so that a
// failure at any point leaves the last one whole.
export const writeBudgetFile = (path: string, entries: readonly SavedEntry[]): void => {
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}`);
  const bytes = Buffer.from(`${JSON.stringify({ v: 1, entries })}\n`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      let written = 0;
      while (written < bytes.length) written += writeSync(fd, bytes, written);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Not made, or renamed already.
    }
    throw error;
  }
};

export interface KeptBudget {
  budget: HourlyBudget;
  // Why the budget's last change could not be written, or null.
  unsaved: () => string | null;
}

// The hourly budget kept in `path`. A file that cannot be read leaves what the last hour spent
// unknown: the budget is taken as spent for the hour to come, which errs towards spending nothing,
// and the file is written again. A change that cannot be written is told once, until one is
// written, and the budget goes on in memory: only a restart would lose it.
export const keptBudget = (
  limits: BudgetLimits,
  path: string,
  tell: (problem: string) => void,
  clocks: { monotonic: () => number; wall: () => number } = {
    monotonic: () => performance.now(),
    wall: Date.now,
  },
): KeptBudget => {
  let unsaved: string | null = null;
  const save = (): void => {
    try {
      writeBudgetFile(path, budget.saved(clocks.wall()));
      unsaved = null;
    } catch (error) {
      const why = `the budget file ${path} cannot be written: ${errorMessage(error)}`;
      if (unsaved === null) tell(why);
      unsaved = why;
    }
  };
  const budget = new HourlyBudget(limits, clocks.monotonic, save);
  const read = readBudgetFile(path);
  if ('error' in read) {
    tell(
      `the budget file ${path} ${read.error}; the hourly budget is taken as spent for the hour to come`,
    );
    budget.exhaust();
    save();
  } else {
    budget.restore(read.entries, clocks.wall());
  }
  return { budget, unsaved: () => unsaved };
};
