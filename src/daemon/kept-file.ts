import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { link, lstat, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { errorMessage } from '../errors.ts';
import { tryLock } from '../sandbox/changeset/dirfd.ts';

// A file the daemon keeps across restarts, as the budget file and the follow file: a regular file
// of its user, which its group and others cannot read, with one link, replaced whole at each write,
// and locked while a daemon keeps it.

// How long a write of a kept file is given. One past it is told as failed, and no other starts until
// it ends: a write that ended late would otherwise put an older state in place of a newer one.
export const WRITE_MS = 10_000;

// Why the file at the descriptor is not one the daemon could have written, or null.
const refusal = (fd: number, maxBytes: number): string | null => {
  const info = fstatSync(fd);
  return !info.isFile()
    ? 'is not a regular file'
    : info.uid !== process.getuid?.()
      ? 'belongs to another user'
      : (info.mode & 0o077) !== 0
        ? 'can be read or written by its group or by others'
        : info.nlink !== 1
          ? 'has more than one link'
          : info.size > maxBytes
            ? `is larger than ${maxBytes} bytes`
            : null;
};

// The text of the kept file, or null when there is no file. A file that is there but is not one
// the daemon could have written is told by why, said of the file, with when it last changed.
export const readKeptFile = async (
  path: string,
  maxBytes: number,
): Promise<{ text: string | null } | { error: string; changedAt: number }> => {
  let text: string;
  try {
    // Without blocking: a FIFO in its place would hold the open.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const refused = refusal(file.fd, maxBytes);
      if (refused !== null) return await changedAt(path, refused);
      text = await file.readFile('utf8');
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: null };
    return changedAt(path, `cannot be read: ${errorMessage(error)}`);
  }
  return { text };
};

// `error`, with when the file at `path` last changed, or now when that cannot be read.
export const changedAt = async (
  path: string,
  error: string,
): Promise<{ error: string; changedAt: number }> => {
  try {
    return { error, changedAt: (await lstat(path)).ctimeMs };
  } catch {
    return { error, changedAt: Date.now() };
  }
};

// Replaces the kept file whole: a new file beside it, synced, renamed over it, and the directory
// synced, so that a failure at any point leaves the last one whole, and a power loss does not bring
// it back once the write has ended.
export const replaceKeptFile = async (path: string, text: string): Promise<void> => {
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${randomBytes(6).toString('hex')}`);
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      await file.writeFile(text);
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

// Takes the lock of the kept file, `<path>.lock`, until its descriptor is closed, or the process
// ends: two daemons keeping the same file would each write over the other's state. `held` is the
// error when another daemon holds it.
export const lockKeptFile = (path: string, held: string): number => {
  const lock = `${path}.lock`;
  const fd = openSync(
    lock,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  let locked = false;
  try {
    const refused = refusal(fd, Number.POSITIVE_INFINITY);
    if (refused !== null) throw new Error(`the lock ${lock} ${refused}`);
    if (!tryLock(fd)) throw new Error(held);
    locked = true;
  } finally {
    if (!locked) closeSync(fd);
  }
  return fd;
};

// Keeps a file the daemon cannot read aside, by a second link, and says where: it is not removed,
// for a person to read it, and its path takes a new file.
export const keepAside = async (path: string, now: number): Promise<string> => {
  const aside = `${path}.invalid-${now}`;
  await link(path, aside);
  return aside;
};

export interface KeptWriter {
  // Resolves once the state as it is now is written: null, or why it could not be.
  persist: () => Promise<string | null>;
  // Why the last write failed, or did not end in time, or null.
  unsaved: () => string | null;
  // Waits up to `ms` for the writes under way and asked for to end, then writes no more, and lets
  // the lock go once no write runs. A write past that time keeps the lock until it ends, or the
  // process does: another daemon must not take the file while this one may still replace it.
  close: (ms: number) => Promise<void>;
}

export interface KeptWriterDeps {
  // The file, as its problems name it, such as `the budget file /path`.
  what: string;
  // The descriptor of the lock, closed once the writer is closed and no write runs.
  lock: number;
  // Writes the state as it is when called.
  write: () => Promise<void>;
  // Told of a problem once, until a write succeeds again.
  tell: (problem: string) => void;
  writeMs?: number;
}

// The writes of a kept file: one at a time, of the state as it is when the write starts; the
// changes made meanwhile go in the next.
export const keptWriter = (deps: KeptWriterDeps): KeptWriter => {
  const writeMs = deps.writeMs ?? WRITE_MS;
  let closed = false;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    closeSync(deps.lock);
  };
  let problem: string | null = null;
  const told = (outcome: string | null): void => {
    if (outcome !== null && problem === null) deps.tell(outcome);
    problem = outcome;
  };
  let writing = false;
  let late = false;
  let dirty = false;
  let waiting: ((outcome: string | null) => void)[] = [];
  let current: Promise<void> = Promise.resolve();
  const stopped = `${deps.what} is no longer written: the daemon is stopping`;
  const writeAll = async (): Promise<void> => {
    writing = true;
    // The changes of the same turn go in one write.
    await Promise.resolve();
    while (dirty && !closed) {
      dirty = false;
      const waiters = waiting;
      waiting = [];
      const written = deps.write().then(
        () => null,
        (error: unknown) => `${deps.what} cannot be written: ${errorMessage(error)}`,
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
        told(`${deps.what} was not written within ${writeMs / 1000} seconds`);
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
  return { persist, unsaved: () => problem, close };
};
