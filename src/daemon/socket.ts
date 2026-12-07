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
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { errorMessage } from '../errors.ts';
import { type PeerCredentials, peerCredentials } from '../peer-credentials.ts';
import { tryLock } from '../sandbox/changeset/dirfd.ts';
import { LineSplitter } from '../sandbox/lines.ts';
import { socketDirectoryProblem } from './config.ts';
import { MAX_EVENT_LINE_BYTES } from './events.ts';

// The Unix socket the daemon reads events on, one NDJSON line each, as on stdin. It is the input
// of a daemon run as a unit, whose stdin is /dev/null. Only this user reaches it, its directory
// having mode 0700 and the socket 0600, unless it is shared with the users SharedAccess authorizes.

// Connections taken at once. A shim may keep its connection open for hours between events, so an
// idle connection is not closed for its idleness alone: past the limit, a new connection takes the
// place of the one idle longest, idle for `evictIdleMs` at least, and is closed at once when none
// is. A line begun must end within `lineMs`, so that a connection cannot keep a place by sending a
// line a byte at a time.
export interface SocketLimits {
  maxConnections: number;
  evictIdleMs: number;
  lineMs: number;
  now: () => number;
}

export const SOCKET_LIMITS: SocketLimits = {
  maxConnections: 64,
  evictIdleMs: 60_000,
  lineMs: 30_000,
  now: () => performance.now(),
};

// How long a socket found at the path is given to answer a connection: one that answers is
// another program's, alive.
const PROBE_MS = 1_000;

export interface SocketHandlers {
  // `peer` is the process that wrote the line, on a shared socket; null on this user's own.
  line(line: string, peer: PeerCredentials | null): void;
  // A line longer than an event may be, or not ended in time: its connection is closed, and the
  // others go on.
  invalidLine(): void;
  // The socket stopped taking connections, which only a failure does.
  failed(why: string): void;
}

// A socket other users write to, as the producers of the attestation socket do. Its directory is
// not made by the daemon but checked with `directoryProblem`, the socket takes the directory's group
// with mode 0660, and a connection is taken only from a process whose credentials `authorize`
// accepts, before it takes a place among the connections.
export interface SharedAccess {
  directoryProblem: (directory: string) => string | null;
  authorize: (peer: PeerCredentials) => boolean;
}

const isErrno = (error: unknown, code: string): boolean =>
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

// Removes a socket left at `path`, as by a daemon that was killed. The lock keeps other daemons
// apart, not another program that listens at the same path by mistake: a socket that takes a
// connection, or of which that cannot be told, is not removed. A file that is not a socket never is.
const removeLeftSocket = async (path: string): Promise<void> => {
  let left: ReturnType<typeof lstatSync>;
  try {
    left = lstatSync(path);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return;
    throw error;
  }
  if (!left.isSocket()) {
    throw new Error(`${path} is not a socket; the daemon removes only a socket it left`);
  }
  const alive = await listening(path);
  if (alive !== false) {
    throw new Error(
      alive
        ? `a program listens on the socket ${path}; the daemon does not take its path`
        : `the socket ${path} does not tell whether a program listens on it; the daemon does not remove it`,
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

export class EventSocket {
  private closed = false;

  private constructor(
    private readonly path: string,
    private readonly server: Server,
    private readonly connections: Map<Socket, { lastData: number }>,
    private readonly lockFd: number,
    private readonly inode: number,
    private readonly counts: { refused: number; evicted: number; unauthorized?: number },
  ) {}

  // Opens the socket at `path`. Its directory is made with mode 0700 when it does not exist. A lock
  // on the file beside the socket, `<path>.lock`, tells whether another daemon reads on it: the lock
  // ends with its process however it ends, so a socket left by a daemon that was killed is
  // removed, and one of a daemon alive is not. A file at `path` that is not a socket is never
  // removed.
  static async open(
    path: string,
    handlers: SocketHandlers,
    limits: Partial<SocketLimits> = {},
    shared?: SharedAccess,
  ): Promise<EventSocket> {
    const { maxConnections, evictIdleMs, lineMs, now } = { ...SOCKET_LIMITS, ...limits };
    const directory = dirname(path);
    if (shared === undefined) {
      try {
        mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) throw error;
      }
    }
    const problem = (shared?.directoryProblem ?? socketDirectoryProblem)(directory);
    if (problem !== null) throw new Error(problem);
    const lock = `${path}.lock`;
    const lockFd = openSync(
      lock,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
    const temporary = temporaryName(directory);
    let server: Server | null = null;
    try {
      const refused = lockProblem(lockFd, lock);
      if (refused !== null) throw new Error(refused);
      if (!tryLock(lockFd)) throw new Error(`another daemon reads events on the socket ${path}`);
      await removeLeftSocket(path);
      await removeLeftSocket(temporary);
      const connections = new Map<Socket, { lastData: number }>();
      const counts = {
        refused: 0,
        evicted: 0,
        ...(shared === undefined ? {} : { unauthorized: 0 }),
      };
      // Past the limit, the connection idle longest, if idle long enough.
      const idlest = (): Socket | null => {
        let found: [Socket, { lastData: number }] | null = null;
        for (const entry of connections) {
          if (found === null || entry[1].lastData < found[1].lastData) found = entry;
        }
        return found !== null && now() - found[1].lastData >= evictIdleMs ? found[0] : null;
      };
      server = createServer((connection) => {
        // A peer that cannot be named is refused as one that is not authorized is.
        let peer: PeerCredentials | null = null;
        if (shared !== undefined) {
          try {
            peer = peerCredentials(connection);
          } catch {
            peer = null;
          }
          if (peer === null || !shared.authorize(peer)) {
            counts.unauthorized = (counts.unauthorized ?? 0) + 1;
            connection.destroy();
            return;
          }
        }
        if (connections.size >= maxConnections) {
          const evicted = idlest();
          if (evicted === null) {
            counts.refused += 1;
            connection.destroy();
            return;
          }
          counts.evicted += 1;
          connections.delete(evicted);
          evicted.destroy();
        }
        const state = { lastData: now() };
        connections.set(connection, state);
        let lineTimer: ReturnType<typeof setTimeout> | undefined;
        let ended = false;
        // A line cut off by its time is dropped, not passed on as the connection ends.
        let dropped = false;
        const splitter = new LineSplitter(
          MAX_EVENT_LINE_BYTES,
          (line) => {
            ended = true;
            handlers.line(line, peer);
          },
          () => {
            handlers.invalidLine();
            connection.destroy();
          },
        );
        connection.on('data', (chunk: Buffer) => {
          state.lastData = now();
          splitter.push(chunk);
          // The time runs from the first byte of the line still waiting for its end.
          if (ended || !splitter.holding()) {
            clearTimeout(lineTimer);
            lineTimer = undefined;
            ended = false;
          }
          if (splitter.holding() && lineTimer === undefined) {
            lineTimer = setTimeout(() => {
              dropped = true;
              handlers.invalidLine();
              connection.destroy();
            }, lineMs);
          }
        });
        // A last event without its line break is still an event.
        connection.on('end', () => {
          clearTimeout(lineTimer);
          if (!dropped) splitter.end();
          connection.end();
        });
        connection.on('error', () => connection.destroy());
        connection.on('close', () => {
          clearTimeout(lineTimer);
          connections.delete(connection);
        });
      });
      await listen(server, temporary);
      server.on('error', (error) => handlers.failed(errorMessage(error)));
      chmodSync(temporary, shared === undefined ? 0o600 : 0o660);
      // The group of a shared socket is what lets the producers reach it, and it comes from the
      // directory's set-group-id bit, which a filesystem may not honour.
      if (shared !== undefined && lstatSync(temporary).gid !== lstatSync(directory).gid) {
        throw new Error(`the socket ${path} did not take the group of its directory`);
      }
      // A link fails on a file at the path, where a rename would replace it.
      linkSync(temporary, path);
      unlinkSync(temporary);
      return new EventSocket(
        path,
        server,
        connections,
        lockFd,
        Number(lstatSync(path).ino),
        counts,
      );
    } catch (error) {
      // A server listening already is closed with the lock: it would serve a path no lock keeps.
      if (server?.listening) server.close();
      closeSync(lockFd);
      throw error;
    }
  }

  stats(): { connections: number; refused: number; evicted: number; unauthorized?: number } {
    return { connections: this.connections.size, ...this.counts };
  }

  // Takes no more connections, closes those open, and removes the socket while the lock still
  // keeps another daemon from making one at its path.
  close(): void {
    // Once only: a second close would close a descriptor the lock's number may now name.
    if (this.closed) return;
    this.closed = true;
    this.server.close();
    for (const connection of this.connections.keys()) connection.destroy();
    // Their close events come later: the statistics written at the end count none open.
    this.connections.clear();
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
