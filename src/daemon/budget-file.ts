import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { link, lstat, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { errorMessage } from '../errors.ts';
import { tryLock } from '../sandbox/changeset/dirfd.ts';
import { type BudgetLimits, HourlyBudget, type SavedEntry } from './budget.ts';

// The budget file: the entries of the hourly budget, written at each reservation, settling and
// release, and read when the daemon starts, so that a restart does not begin the budget again.
// Without it, a daemon that keeps failing would spend a whole budget at each start.

// Past this, the file is not one the daemon wrote: an hour holds at most 100,000 sessions.
const MAX_FILE_BYTES = 16 * 1024 * 1024;
// How long a write of the file is given. One past it is told as failed, and no other starts until
// it ends: a write that ended late would otherwise put an older budget in place of a newer one.
export const WRITE_MS = 10_000;

// Why the file at the descriptor is not one the daemon could have written, or null: the daemon
// writes a regular file of its user, which its group and others cannot read, with one link.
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
  const bad = async (error: string): Promise<{ error: string; changedAt: number }> => {
    try {
      return { error, changedAt: (await lstat(path)).ctimeMs };
    } catch {
      return { error, changedAt: Date.now() };
    }
  };
  let text: string;
  try {
    // Without blocking: a FIFO in its place would hold the open.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const refused = refusal(file.fd);
      if (refused !== null) return await bad(refused);
      text = await file.readFile('utf8');
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [] };
    return bad(`cannot be read: ${errorMessage(error)}`);
  }
  const entries = entriesOf(text);
  return typeof entries === 'string' ? bad(entries) : { entries };
};

// Replaces the budget file whole: a new file beside it, synced, renamed over it, and the directory
// synced, so that a failure at any point leaves the last one whole, and a power loss does not bring
// it back once the write has ended.
export const writeBudgetFile = async (
  path: string,
  entries: readonly SavedEntry[],
): Promise<void> => {
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${randomBytes(6).toString('hex')}`);
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      await file.writeFile(`${JSON.stringify({ v: 1, entries })}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
};

// Takes the lock of the budget file, `<path>.lock`, until its descriptor is closed, or the process
// ends: two daemons keeping the same budget would each write over the other's entries.
const lockBudget = (path: string): number => {
  const lock = `${path}.lock`;
  const fd = openSync(
    lock,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  let held = false;
  try {
    const refused = refusal(fd);
    if (refused !== null) throw new Error(`the lock ${lock} ${refused}`);
    if (!tryLock(fd)) throw new Error(`another daemon keeps its hourly budget in ${path}`);
    held = true;
  } finally {
    if (!held) closeSync(fd);
  }
  return fd;
};

export interface KeptBudget {
  budget: HourlyBudget;
  // Resolves once the budget as it is now is written: null, or why it could not be.
  persist: () => Promise<string | null>;
  // Why the last write failed, or did not end in time, or null.
  unsaved: () => string | null;
  // Waits up to `ms` for the writes under way and asked for to end, then writes no more, and lets
  // the lock go once no write runs. A write past that time keeps the lock until it ends, or the
  // process does: another daemon must not take the file while this one may still replace it.
  close: (ms: number) => Promise<void>;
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
  const writeMs = deps.writeMs ?? WRITE_MS;
  const lock = lockBudget(path);
  let closed = false;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    closeSync(lock);
  };

  let problem: string | null = null;
  const told = (outcome: string | null): void => {
    if (outcome !== null && problem === null) deps.tell(outcome);
    problem = outcome;
  };
  // One write at a time, of the budget as it is when it starts; the changes made meanwhile go in
  // the next.
  let writing = false;
  let late = false;
  let dirty = false;
  let waiting: ((outcome: string | null) => void)[] = [];
  let current: Promise<void> = Promise.resolve();
  const stopped = `the budget file ${path} is no longer written: the daemon is stopping`;
  const writeAll = async (): Promise<void> => {
    writing = true;
    // The changes of the same turn go in one write.
    await Promise.resolve();
    while (dirty && !closed) {
      dirty = false;
      const waiters = waiting;
      waiting = [];
      const written = write(path, budget.saved(wall())).then(
        () => null,
        (error: unknown) => `the budget file ${path} cannot be written: ${errorMessage(error)}`,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        written,
        new Promise<'late'>((resolve) => {
          timer = setTimeout(() => resolve('late'), writeMs);
        }),
      ]);
      clearTimeout(timer);
      if (outcome === 'late') {
        late = true;
        told(`the budget file ${path} was not written within ${writeMs / 1000} seconds`);
        for (const resolve of [...waiters, ...waiting.splice(0)]) resolve(problem);
        told(await written);
        late = false;
        // What changed while it ran is written next.
        dirty = true;
        continue;
      }
      told(outcome);
      for (const resolve of waiters) resolve(outcome);
    }
    for (const resolve of waiting.splice(0)) resolve(stopped);
    writing = false;
    if (closed) release();
  };
  const persist = (): Promise<string | null> => {
    if (closed) return Promise.resolve(stopped);
    dirty = true;
    if (late) return Promise.resolve(problem);
    const done = new Promise<string | null>((resolve) => waiting.push(resolve));
    if (!writing) current = writeAll();
    return done;
  };
  const close = async (ms: number): Promise<void> => {
    if (closed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), ms);
    });
    // A change told as the last write ended starts another, which is waited for too.
    let expired = false;
    while (writing && !expired) expired = (await Promise.race([current, deadline])) === 'late';
    clearTimeout(timer);
    closed = true;
    if (!writing) release();
  };

  const budget = new HourlyBudget(limits, deps.monotonic ?? (() => performance.now()), () => {
    void persist();
  });
  const read = await readBudgetFile(path);
  if ('error' in read) {
    const aside = `${path}.invalid-${wall()}`;
    try {
      await link(path, aside);
    } catch (error) {
      release();
      throw new Error(
        `the budget file ${path} ${read.error}, and cannot be kept aside: ${errorMessage(error)}`,
      );
    }
    budget.exhaust(read.changedAt, wall());
    deps.tell(
      `the budget file ${path} ${read.error}; it was kept as ${aside}, and the hourly budget is taken as spent until an hour after it last changed, ${new Date(Math.min(read.changedAt, wall()) + 3_600_000).toISOString()}`,
    );
    await persist();
  } else {
    budget.restore(read.entries, wall());
  }
  return { budget, persist, unsaved: () => problem, close };
};
