import {
  chmodSync,
  closeSync,
  constants,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
} from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { errorMessage } from '../errors.ts';
import { tryLock } from '../sandbox/changeset/dirfd.ts';
import { LineSplitter } from '../sandbox/lines.ts';
import { socketDirectoryProblem } from './config.ts';
import { MAX_EVENT_LINE_BYTES } from './events.ts';

// The Unix socket the daemon reads events on, one NDJSON line each, as on stdin. It is the input
// of a daemon run as a unit, whose stdin is /dev/null. Only this user reaches it: its directory
// has mode 0700, and the socket 0600.

// Connections taken at once; past it a new one is closed at once.
export const MAX_CONNECTIONS = 64;

export interface SocketHandlers {
  line(line: string): void;
  // A line longer than an event may be: its connection is closed, and the others go on.
  invalidLine(): void;
  // The socket stopped taking connections, which only a failure does.
  failed(why: string): void;
}

const isErrno = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === code;

// The name the socket is made at before it takes its path. Closing a server makes the runtime
// remove whatever file is at the path it listened on, without asking whether it is still its
// socket: listening on this name, which no longer exists once the socket has its path, leaves the
// path to the check of close(). Its length is that of the directory, a slash and at most 12 bytes.
export const temporaryName = (directory: string): string => join(directory, `.${process.pid}.tmp`);

// Removes a socket left at `path`, as by a daemon that was killed; a file that is not a socket is
// never removed.
const removeLeftSocket = (path: string): void => {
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
  unlinkSync(path);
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
    private readonly connections: Set<Socket>,
    private readonly lockFd: number,
    private readonly inode: number,
    private readonly counts: { refused: number },
  ) {}

  // Opens the socket at `path`. Its directory is made with mode 0700 when it does not exist. A lock
  // on the file beside the socket, `<path>.lock`, tells whether another daemon reads on it: the lock
  // ends with its process however it ends, so a socket left by a daemon that was killed is
  // removed, and one of a daemon alive is not. A file at `path` that is not a socket is never
  // removed.
  static async open(
    path: string,
    handlers: SocketHandlers,
    maxConnections = MAX_CONNECTIONS,
  ): Promise<EventSocket> {
    const directory = dirname(path);
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error;
    }
    const problem = socketDirectoryProblem(directory);
    if (problem !== null) throw new Error(problem);
    const lockFd = openSync(
      `${path}.lock`,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    const temporary = temporaryName(directory);
    let server: Server | null = null;
    try {
      if (!tryLock(lockFd)) throw new Error(`another daemon reads events on the socket ${path}`);
      removeLeftSocket(path);
      removeLeftSocket(temporary);
      const connections = new Set<Socket>();
      const counts = { refused: 0 };
      server = createServer((connection) => {
        if (connections.size >= maxConnections) {
          counts.refused += 1;
          connection.destroy();
          return;
        }
        connections.add(connection);
        const splitter = new LineSplitter(
          MAX_EVENT_LINE_BYTES,
          (line) => handlers.line(line),
          () => {
            handlers.invalidLine();
            connection.destroy();
          },
        );
        connection.on('data', (chunk: Buffer) => splitter.push(chunk));
        // A last event without its line break is still an event.
        connection.on('end', () => {
          splitter.end();
          connection.end();
        });
        connection.on('error', () => connection.destroy());
        connection.on('close', () => connections.delete(connection));
      });
      await listen(server, temporary);
      server.on('error', (error) => handlers.failed(errorMessage(error)));
      chmodSync(temporary, 0o600);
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

  stats(): { connections: number; refused: number } {
    return { connections: this.connections.size, refused: this.counts.refused };
  }

  // Takes no more connections, closes those open, and removes the socket while the lock still
  // keeps another daemon from making one at its path.
  close(): void {
    // Once only: a second close would close a descriptor the lock's number may now name.
    if (this.closed) return;
    this.closed = true;
    this.server.close();
    for (const connection of this.connections) connection.destroy();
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
