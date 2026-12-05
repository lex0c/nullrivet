import { dlopen, FFIType, type Pointer, ptr, read } from 'bun:ffi';
import { constants as osConstants } from 'node:os';
import { errorMessage } from '../errors.ts';

// With SMT, the two threads of a core share its caches and buffers, and some of the processor's
// flaws let code on one read what the other holds. A core scheduling cookie keeps the tasks that
// hold it from running on a core at the same time as tasks that do not: while one of them runs on
// a thread, the core's other thread runs another of them, or nothing.
const PR_SCHED_CORE = 62;
const PR_SCHED_CORE_GET = 0;
const PR_SCHED_CORE_CREATE = 1;
// The kernel's scopes: one thread, or every thread of a process.
const SCOPE_THREAD = 0;
const SCOPE_THREAD_GROUP = 1;

let libc: ReturnType<typeof load> | null = null;
let errnoAddress: Pointer | null = null;
const load = () =>
  dlopen('libc.so.6', {
    prctl: {
      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
    __errno_location: { args: [], returns: FFIType.ptr },
  });
const lib = () => {
  if (libc === null) {
    libc = load();
    errnoAddress = libc.symbols.__errno_location() as Pointer;
  }
  return libc.symbols;
};

const ERRNO_NAMES = new Map(
  Object.entries(osConstants.errno).map(([name, value]) => [value, name] as const),
);

// errno is read with no other call between the failed one and the read.
const errno = (): string => {
  const code = read.i32(errnoAddress as Pointer, 0);
  return ERRNO_NAMES.get(code) ?? `errno ${code}`;
};

const cookieOf = (pid: number): { cookie: bigint } | { errno: string } => {
  const cookie = new BigUint64Array(1);
  if (lib().prctl(PR_SCHED_CORE, PR_SCHED_CORE_GET, pid, SCOPE_THREAD, ptr(cookie)) !== 0) {
    return { errno: errno() };
  }
  return { cookie: cookie[0] as bigint };
};

// The cookie of the thread `pid`, 0 for the process itself; 0n for one that holds none.
export const coreCookie = (pid: number): bigint => {
  const got = cookieOf(pid);
  if ('errno' in got) {
    throw new Error(`the core scheduling cookie of process ${pid} cannot be read: ${got.errno}`);
  }
  return got.cookie;
};

// Null when the kernel can give a process a cookie, or why it cannot.
export const coreSchedulingProblem = (): string | null => {
  if (process.platform !== 'linux') return 'core scheduling is a feature of Linux';
  let got: ReturnType<typeof cookieOf>;
  try {
    got = cookieOf(0);
  } catch (error) {
    return `prctl cannot be called: ${errorMessage(error)}`;
  }
  if ('cookie' in got) return null;
  // The kernel refuses every command where no core runs two threads, and does not know the option
  // when it was built without the feature.
  if (got.errno === 'ENODEV') return 'the processor runs one thread per core';
  if (got.errno === 'EINVAL') {
    return 'the kernel was built without core scheduling (CONFIG_SCHED_CORE, from Linux 5.14)';
  }
  return `prctl(PR_SCHED_CORE) failed: ${got.errno}`;
};

// Gives the process `pid`, each of its threads, a cookie no other process holds, which every
// process it starts inherits, through exec and namespaces alike.
export const separateCores = (pid: number): void => {
  if (lib().prctl(PR_SCHED_CORE, PR_SCHED_CORE_CREATE, pid, SCOPE_THREAD_GROUP, null) !== 0) {
    throw new Error(`process ${pid} cannot be given a core scheduling cookie: ${errno()}`);
  }
  if (coreCookie(pid) === 0n) {
    throw new Error(`process ${pid} holds no core scheduling cookie once given one`);
  }
};
