import { dlopen, FFIType } from 'bun:ffi';
import { errorMessage } from './errors.ts';

const PR_SET_DUMPABLE = 4;

// The commands a process starts run as the same user. While the process is dumpable they can open
// its /proc entries: read its environment, which holds the API keys removed from theirs, and its
// descriptors. A process that is not dumpable has those entries owned by root, out of their reach.
// A child is dumpable again once it runs a program, so the commands themselves are not affected.
// Returns why that could not be done, or null.
export const makeNotDumpable = (): string | null => {
  if (process.platform !== 'linux') return 'prctl(PR_SET_DUMPABLE) is available on Linux only';
  try {
    const libc = dlopen('libc.so.6', {
      prctl: {
        args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
        returns: FFIType.i32,
      },
    });
    try {
      return libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) === 0
        ? null
        : 'prctl(PR_SET_DUMPABLE, 0) failed';
    } finally {
      libc.close();
    }
  } catch (error) {
    return `prctl could not be called: ${errorMessage(error)}`;
  }
};
