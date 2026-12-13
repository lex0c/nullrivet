import { dlopen, FFIType, read } from 'bun:ffi';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { errorMessage } from '../errors.ts';

const LOCK_EX = 2;
const LOCK_NB = 4;
// EWOULDBLOCK, which flock sets when another descriptor holds the lock.
const HELD = process.platform === 'darwin' ? 35 : 11;

interface Flock {
  flock(fd: number, operation: number): number;
  errno(): number;
  close(): void;
}

const loadFlock = (): Flock => {
  if (process.platform === 'darwin') {
    const lib = dlopen('/usr/lib/libSystem.B.dylib', {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      __error: { args: [], returns: FFIType.ptr },
    });
    return {
      flock: (fd, operation) => lib.symbols.flock(fd, operation),
      errno: () => {
        const at = lib.symbols.__error();
        return at === null ? -1 : read.i32(at);
      },
      close: () => lib.close(),
    };
  }
  const lib = dlopen('libc.so.6', {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  });
  return {
    flock: (fd, operation) => lib.symbols.flock(fd, operation),
    errno: () => {
      const at = lib.symbols.__errno_location();
      return at === null ? -1 : read.i32(at);
    },
    close: () => lib.close(),
  };
};

export type LockAttempt = { release(): void } | { held: true } | { problem: string };

// An exclusive lock on the file `path`, created if missing, held until released or until the
// process ends, by whatever means: the kernel releases a lock of flock with the last descriptor
// of its file. The file stays, since removing it would let another updater lock a new file while
// one holds the old.
export const takeLock = (path: string): LockAttempt => {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
  } catch (error) {
    return { problem: `the lock ${path} cannot be opened: ${errorMessage(error)}` };
  }
  let flock: Flock;
  try {
    if (!fstatSync(fd).isFile()) {
      closeSync(fd);
      return { problem: `the lock ${path} is not a regular file` };
    }
    flock = loadFlock();
  } catch (error) {
    closeSync(fd);
    return { problem: `the lock ${path} cannot be taken: ${errorMessage(error)}` };
  }
  try {
    if (flock.flock(fd, LOCK_EX | LOCK_NB) === 0) return { release: () => closeSync(fd) };
    const errno = flock.errno();
    closeSync(fd);
    return errno === HELD
      ? { held: true }
      : { problem: `the lock ${path} cannot be taken: flock failed with errno ${errno}` };
  } finally {
    flock.close();
  }
};
