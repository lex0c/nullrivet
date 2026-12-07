import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
} from 'node:fs';
import { createConnection, type Server } from 'node:net';
import { dirname, join } from 'node:path';
import { errorMessage } from './errors.ts';
import { tryLock } from './sandbox/changeset/dirfd.ts';

// The path of a Unix socket a process serves on: held by a lock while it serves, made under a
// temporary name and linked into place, and removed when it closes only if it is still the socket
// it made. A socket a process left when it was killed is removed; one a process alive serves on,
// and a file that is not a socket, never are.

// How long a socket found at the path is given to answer a connection: one that answers is
// another program's, alive.
const PROBE_MS = 1_000;

export interface SocketBinding {
  // Who serves on the socket, as its messages name it: "daemon" or "broker".
  owner: string;
  // What another process that holds the lock does, as in "another daemon reads events on".
  activity: string;
  // Made with mode 0700 when it does not exist: the directory of a socket of this user's alone.
  makeDirectory: boolean;
  directoryProblem: (directory: string) => string | null;
  // A socket other users reach through its directory's group, with mode 0660, rather than one of
  // this user's alone, with mode 0600.
  shared: boolean;
  // The server stopped taking connections, which only a failure does.
  failed: (why: string) => void;
}

export const isErrno = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === code;

// The name the socket is made at before it takes its path. Closing a server makes the runtime
// remove whatever file is at the path it listened on, without asking whether it is still its
// socket: listening on this name, which no longer exists once the socket has its path, leaves the
// path to the check of close(). Its length is that of the directory, a slash and at most 12 bytes.
export const temporaryName = (directory: string): string => join(directory, `.${process.pid}.tmp`);

// Whether a program listens on the socket at `path`: true when it takes a connection, false when
// none is there to refuse it, and null when it cannot be told, as when it does not answer in time.
const listening = (path: string): Promise<boolean | null> =>
  new Promise((resolve) => {
    const probe = createConnection(path);
    const done = (answer: boolean | null): void => {
      clearTimeout(timer);
      probe.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => done(null), PROBE_MS);
    probe.once('connect', () => done(true));
    probe.once('error', (error) => done(isErrno(error, 'ECONNREFUSED') ? false : null));
  });

// Removes a socket left at `path`, as by a process that was killed. The lock keeps other processes
// of the same program apart, not another program that listens at the same path by mistake: a
// socket that takes a connection, or of which that cannot be told, is not removed. A file that is
// not a socket never is.
const removeLeftSocket = async (path: string, owner: string): Promise<void> => {
  let left: ReturnType<typeof lstatSync>;
  try {
    left = lstatSync(path);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return;
    throw error;
  }
  if (!left.isSocket()) {
    throw new Error(`${path} is not a socket; the ${owner} removes only a socket it left`);
  }
  const alive = await listening(path);
  if (alive !== false) {
    throw new Error(
      alive
        ? `a program listens on the socket ${path}; the ${owner} does not take its path`
        : `the socket ${path} does not tell whether a program listens on it; the ${owner} does not remove it`,
    );
  }
  unlinkSync(path);
};

// The lock file, as opened: a regular file of this user, which neither its group nor others can
// open, with one link. Another name for it would let another process hold the lock elsewhere.
const lockProblem = (fd: number, path: string): string | null => {
  const info = fstatSync(fd);
  return !info.isFile()
    ? `the lock ${path} is not a regular file`
    : info.uid !== process.getuid?.()
      ? `the lock ${path} belongs to another user`
      : (info.mode & 0o077) !== 0
        ? `the lock ${path} can be opened by its group or by others`
        : info.nlink !== 1
          ? `the lock ${path} has more than one link`
          : null;
};

// Listens with a umask that leaves the socket to this user from the moment it exists.
const listen = (server: Server, path: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const previous = process.umask(0o177);
    const done = (error?: Error): void => {
      process.umask(previous);
      server.off('error', done);
      if (error === undefined) resolve();
      else reject(error);
    };
    server.once('error', done);
    server.listen(path, () => done());
  });

// The directory of a socket shared with a group, as a unit's tmpfiles make it: of this user, with
// the set-group-id bit, so that the socket takes the group, entered by the group and by no other
// user, and written by none of them. `name` says which socket's directory it is.
export const groupDirectoryProblem = (
  directory: string,
  name: string,
  group: string,
): string | null => {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(directory);
  } catch {
    return `${name} ${directory} does not exist; make it with mode 2750, of this user and ${group}`;
  }
  const refused = !info.isDirectory()
    ? 'is not a directory'
    : info.uid !== process.getuid?.()
      ? 'belongs to another user'
      : (info.mode & 0o2000) === 0
        ? 'does not have the set-group-id bit; give it mode 2750'
        : (info.mode & 0o027) !== 0 || (info.mode & 0o010) === 0
          ? 'must be entered by its group alone, written by neither its group nor others; give it mode 2750'
          : null;
  return refused === null ? null : `${name} ${directory} ${refused}`;
};

export class BoundSocket {
  private closed = false;

  private constructor(
    private readonly path: string,
    private readonly server: Server,
    private readonly lockFd: number,
    private readonly inode: number,
  ) {}

  // Serves `server` at `path`. A lock on the file beside the socket, `<path>.lock`, tells whether
  // another process serves on it: the lock ends with its process however it ends, so a socket left
  // by a process that was killed is removed, and one of a process alive is not.
  static async bind(path: string, server: Server, binding: SocketBinding): Promise<BoundSocket> {
    const directory = dirname(path);
    if (binding.makeDirectory) {
      try {
        mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) throw error;
      }
    }
    const problem = binding.directoryProblem(directory);
    if (problem !== null) throw new Error(problem);
    const lock = `${path}.lock`;
    const lockFd = openSync(
      lock,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
    const temporary = temporaryName(directory);
    try {
      const refused = lockProblem(lockFd, lock);
      if (refused !== null) throw new Error(refused);
      if (!tryLock(lockFd)) {
        throw new Error(`another ${binding.owner} ${binding.activity} the socket ${path}`);
      }
      await removeLeftSocket(path, binding.owner);
      await removeLeftSocket(temporary, binding.owner);
      await listen(server, temporary);
      server.on('error', (error) => binding.failed(errorMessage(error)));
      chmodSync(temporary, binding.shared ? 0o660 : 0o600);
      // The group of a shared socket is what lets the other users reach it, and it comes from the
      // directory's set-group-id bit, which a filesystem may not honour.
      if (binding.shared && lstatSync(temporary).gid !== lstatSync(directory).gid) {
        throw new Error(`the socket ${path} did not take the group of its directory`);
      }
      // A link fails on a file at the path, where a rename would replace it.
      linkSync(temporary, path);
      unlinkSync(temporary);
      return new BoundSocket(path, server, lockFd, Number(lstatSync(path).ino));
    } catch (error) {
      // A server listening already is closed with the lock: it would serve a path no lock keeps.
      if (server.listening) server.close();
      closeSync(lockFd);
      throw error;
    }
  }

  // Takes no more connections, and removes the socket while the lock still keeps another process
  // from making one at its path.
  close(): void {
    // Once only: a second close would close a descriptor the lock's number may now name.
    if (this.closed) return;
    this.closed = true;
    this.server.close();
    try {
      const info = lstatSync(this.path);
      if (info.isSocket() && Number(info.ino) === this.inode) unlinkSync(this.path);
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
    } finally {
      closeSync(this.lockFd);
    }
  }
}
