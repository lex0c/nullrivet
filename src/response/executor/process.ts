import { dlopen, FFIType, type Pointer, ptr, read } from 'bun:ffi';
import { closeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { Result } from '../evidence.ts';
import {
  cgroupOf,
  errorText,
  exists,
  inodeOf,
  liveStart,
  missing,
  type ProcessIdentity,
  type UnitProperties,
} from '../unit-state.ts';

// The process a freeze order names, as the executor reads it itself before and after the freeze:
// what the broker says of it is checked against it, not taken. The process is held by a pidfd while
// it is read, so that every read is of the process the order names: its pid is given to no other
// while it has not ended, and the descriptor tells whether it ended by the end of the reads.

export type LiveProcess =
  | { fate: 'ended' }
  // Running in the control group observed, or moved to another.
  | {
      fate: 'running' | 'moved';
      // Real, effective, saved and file system uids.
      uids: readonly number[];
      // The process's control group, in the unified hierarchy.
      cgroup: string;
    };

export type LiveProcessReader = (identity: ProcessIdentity) => Promise<Result<LiveProcess>>;

export interface Pidfds {
  // A descriptor of process `pid`, or null when no process has that pid.
  open(pid: number): number | null;
  // Whether the process of `fd` ended: a zombie has.
  ended(fd: number): boolean;
  close(fd: number): void;
}

const ESRCH = 3;
const POLLIN = 0x001;
const POLLHUP = 0x010;
const POLLNVAL = 0x020;

const load = () =>
  dlopen('libc.so.6', {
    pidfd_open: { args: [FFIType.i32, FFIType.u32], returns: FFIType.i32 },
    poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  });

let libc: ReturnType<typeof load> | null = null;
let errnoAddress: Pointer | null = null;

const lib = () => {
  if (libc === null) {
    libc = load();
    errnoAddress = libc.symbols.__errno_location() as Pointer;
  }
  return libc.symbols;
};

// errno, read with no other call between the failed one and the read.
const errno = (): number => (errnoAddress === null ? -1 : read.i32(errnoAddress, 0));

// The kernel's pidfds: pidfd_open, and poll, which reports a pidfd readable once its process ended.
export const systemPidfds = (): Pidfds => ({
  open(pid) {
    const fd = lib().pidfd_open(pid, 0);
    if (fd >= 0) return fd;
    const code = errno();
    if (code === ESRCH) return null;
    throw new Error(`pidfd_open failed with errno ${code}`);
  },
  ended(fd) {
    // struct pollfd: int fd, short events, short revents.
    const entry = new Int32Array(2);
    entry[0] = fd;
    const halves = new Int16Array(entry.buffer);
    halves[2] = POLLIN;
    const result = lib().poll(ptr(entry), 1, 0);
    if (result < 0) throw new Error(`poll of a pidfd failed with errno ${errno()}`);
    const revents = halves[3] as number;
    if ((revents & POLLNVAL) !== 0) throw new Error('poll took the pidfd as invalid');
    return (revents & (POLLIN | POLLHUP)) !== 0;
  },
  close(fd) {
    closeSync(fd);
  },
});

const UIDS = /^Uid:\t(\d+)\t(\d+)\t(\d+)\t(\d+)$/m;

const readOrNull = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
};

const ENDED: Result<LiveProcess> = { ok: true, value: { fate: 'ended' } };

// A reader of processes through `/proc` and the cgroup file system, which it only reads, and the
// pidfds of `pidfds`. The process is the one observed when its pid has the start observed, in the
// boot observed; its control group, when the group it is in has the inode observed.
export const liveProcessReader =
  (
    proc = '/proc',
    cgroups = '/sys/fs/cgroup',
    pidfds: Pidfds = systemPidfds(),
  ): LiveProcessReader =>
  async (identity) => {
    try {
      const boot = (await readFile(`${proc}/sys/kernel/random/boot_id`, 'utf8')).trim();
      if (boot !== identity.bootId) return ENDED;
      // With hidepid, a process of another user is missing from /proc as one that ended is: the
      // first process, root's, tells the two apart.
      if (!(await exists(`${proc}/1/stat`))) {
        return { ok: false, error: `this user cannot see the processes of other users in ${proc}` };
      }
      const fd = pidfds.open(identity.pid);
      if (fd === null) return ENDED;
      try {
        const { pid } = identity;
        if ((await liveStart(proc, pid)) !== identity.starttime) return ENDED;
        const status = await readOrNull(`${proc}/${pid}/status`);
        const cgroup = await cgroupOf(proc, pid);
        const inode = cgroup === null ? null : await inodeOf(`${cgroups}${cgroup}`);
        // A process that ended during the reads may have left its pid to another, read in its place.
        if (pidfds.ended(fd) || status === null || cgroup === null) return ENDED;
        const uids = UIDS.exec(status);
        if (uids === null) return { ok: false, error: `${proc}/${pid}/status holds no Uid line` };
        return {
          ok: true,
          value: {
            fate: inode === identity.cgroupId ? 'running' : 'moved',
            uids: uids.slice(1, 5).map(Number),
            cgroup,
          },
        };
      } finally {
        pidfds.close(fd);
      }
    } catch (error) {
      return { ok: false, error: `the process could not be read: ${errorText(error)}` };
    }
  };

// What keeps the process, as it runs now, from being the evidence of a freeze of `unit`: a uid of
// root, which may undo what a freeze holds, an effective uid other than the one observed, or a
// control group outside the unit's, whose freeze would not hold it.
export const processProblems = (
  identity: ProcessIdentity,
  live: { uids: readonly number[]; cgroup: string },
  unit: UnitProperties,
): string[] => {
  const reasons: string[] = [];
  if (live.uids.includes(0)) reasons.push('the process observed runs with the uid of root');
  const effective = live.uids[1];
  if (effective !== identity.uid) {
    reasons.push(
      `the process observed runs as uid ${effective}, not the uid ${identity.uid} observed`,
    );
  }
  const group = unit.controlGroup;
  if (group === '' || (live.cgroup !== group && !live.cgroup.startsWith(`${group}/`))) {
    reasons.push(`the process observed is not in the control group of ${identity.unit}`);
  }
  return reasons;
};

// A reader of whether a control group, as systemd names it, holds a process, by the cgroup.events
// the kernel keeps under `cgroups`. A group that was removed holds none.
export const populatedReader =
  (cgroups = '/sys/fs/cgroup') =>
  async (group: string): Promise<Result<boolean>> => {
    if (group === '') return { ok: true, value: false };
    if (!group.startsWith('/') || group.split('/').some((part) => part === '.' || part === '..')) {
      return { ok: false, error: `the control group ${group} is not a path below ${cgroups}` };
    }
    const path = `${cgroups}${group}/cgroup.events`;
    try {
      const events = await readOrNull(path);
      if (events === null) return { ok: true, value: false };
      const populated = /^populated ([01])$/m.exec(events);
      if (populated === null) return { ok: false, error: `${path} holds no populated line` };
      return { ok: true, value: populated[1] === '1' };
    } catch (error) {
      return { ok: false, error: `the control group could not be read: ${errorText(error)}` };
    }
  };
