import { createServer, type Socket } from 'node:net';
import { type PeerCredentials, peerCredentials } from '../peer-credentials.ts';
import { LineSplitter } from '../sandbox/lines.ts';
import { BoundSocket } from '../unix-socket.ts';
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

export class EventSocket {
  private constructor(
    private readonly bound: BoundSocket,
    private readonly connections: Map<Socket, { lastData: number }>,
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
    const server = createServer((connection) => {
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
    const bound = await BoundSocket.bind(path, server, {
      owner: 'daemon',
      activity: 'reads events on',
      makeDirectory: shared === undefined,
      directoryProblem: shared?.directoryProblem ?? socketDirectoryProblem,
      shared: shared !== undefined,
      failed: handlers.failed,
    });
    return new EventSocket(bound, connections, counts);
  }

  stats(): { connections: number; refused: number; evicted: number; unauthorized?: number } {
    return { connections: this.connections.size, ...this.counts };
  }

  // Takes no more connections, closes those open, and removes the socket while the lock still
  // keeps another daemon from making one at its path.
  close(): void {
    for (const connection of this.connections.keys()) connection.destroy();
    // Their close events come later: the statistics written at the end count none open.
    this.connections.clear();
    this.bound.close();
  }
}
