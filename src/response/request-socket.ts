import { createServer, type Socket } from 'node:net';
import { errorMessage } from '../errors.ts';
import { type PeerCredentials, peerCredentials } from '../peer-credentials.ts';
import { LineSplitter } from '../sandbox/lines.ts';
import { BoundSocket } from '../unix-socket.ts';
import { MAX_MESSAGE_BYTES } from './protocol.ts';

// A socket of the broker: a connection of a user it authorizes writes one line, is answered with
// one line, and ends. A client may close its side once its line is written, and is answered still.

export interface RequestLimits {
  maxConnections: number;
  // How long a connection has, from the moment it is made, to write its line.
  requestMs: number;
}

export const REQUEST_LIMITS: RequestLimits = { maxConnections: 32, requestMs: 5_000 };

export interface RequestHandlers<Party> {
  // The party a connection's process is, or null when it is not one the socket serves. Called
  // before the connection takes a place among the connections.
  authorize(peer: PeerCredentials): Party | null;
  // The line to answer `line` with. It does not throw: a failure is answered as one.
  answer(line: string, party: Party): Promise<string>;
  // A connection refused or dropped, and why, for the broker's log.
  dropped(why: string): void;
  // The socket stopped taking connections, which only a failure does.
  failed(why: string): void;
}

// The connections open, and those of them whose line was taken and whose answer is not written
// yet, with what waits for the last answer to end.
interface Connections {
  open: Set<Socket>;
  answering: Set<Socket>;
  idle: (() => void) | null;
}

export class RequestSocket {
  private constructor(
    private readonly bound: BoundSocket,
    private readonly connections: Connections,
  ) {}

  // Serves at `path`, in a directory a unit made for the socket's group: `directoryProblem` checks
  // it. The socket takes the directory's group with mode 0660.
  static async open<Party>(
    path: string,
    handlers: RequestHandlers<Party>,
    directoryProblem: (directory: string) => string | null,
    limits: Partial<RequestLimits> = {},
    // The program that serves, as its errors name it.
    owner = 'broker',
  ): Promise<RequestSocket> {
    const { maxConnections, requestMs } = { ...REQUEST_LIMITS, ...limits };
    const connections: Connections = { open: new Set(), answering: new Set(), idle: null };
    const server = createServer({ allowHalfOpen: true }, (connection) => {
      let peer: PeerCredentials | null = null;
      try {
        peer = peerCredentials(connection);
      } catch (error) {
        handlers.dropped(`a connection whose process cannot be named: ${errorMessage(error)}`);
        connection.destroy();
        return;
      }
      const party = handlers.authorize(peer);
      if (party === null) {
        handlers.dropped(`a connection of uid ${peer.uid}, which the policy does not name here`);
        connection.destroy();
        return;
      }
      if (connections.open.size >= maxConnections) {
        handlers.dropped(`a connection of uid ${peer.uid}: ${maxConnections} are open already`);
        connection.destroy();
        return;
      }
      connections.open.add(connection);
      let taken = false;
      const timer = setTimeout(() => {
        handlers.dropped(`a connection of uid ${peer.uid} wrote no line in ${requestMs} ms`);
        connection.destroy();
      }, requestMs);
      const splitter = new LineSplitter(
        MAX_MESSAGE_BYTES,
        (line) => {
          // One line a connection: what follows it is not read.
          if (taken) return;
          taken = true;
          connections.answering.add(connection);
          clearTimeout(timer);
          void handlers.answer(line, party).then(
            (text) => {
              if (!connection.destroyed) connection.end(`${text}\n`);
            },
            (error) => {
              handlers.dropped(`the answer to uid ${peer.uid} failed: ${errorMessage(error)}`);
              connection.destroy();
            },
          );
        },
        () => {
          handlers.dropped(
            `a connection of uid ${peer.uid} wrote a line longer than ${MAX_MESSAGE_BYTES} bytes`,
          );
          connection.destroy();
        },
      );
      connection.on('data', (chunk: Buffer) => {
        if (!taken) splitter.push(chunk);
      });
      // A line without its line break, from a client that closed its side, is still its line.
      connection.on('end', () => {
        if (!taken) splitter.end();
        if (!taken) connection.end();
      });
      connection.on('error', () => connection.destroy());
      connection.on('close', () => {
        clearTimeout(timer);
        connections.open.delete(connection);
        connections.answering.delete(connection);
        if (connections.answering.size === 0) connections.idle?.();
      });
    });
    const bound = await BoundSocket.bind(path, server, {
      owner,
      activity: 'serves on',
      makeDirectory: false,
      directoryProblem,
      shared: true,
      failed: handlers.failed,
    });
    return new RequestSocket(bound, connections);
  }

  // Takes no more connections, and drops those whose answer is not written yet.
  close(): void {
    for (const connection of this.connections.open) connection.destroy();
    this.connections.open.clear();
    this.connections.answering.clear();
    this.bound.close();
  }

  // Takes no more connections, drops those that have not written their line, and gives the answers
  // being written `ms` to end before it drops the rest.
  async closeAnswered(ms: number): Promise<void> {
    let failure: unknown = null;
    try {
      this.bound.close();
    } catch (error) {
      failure = error;
    }
    const { open, answering } = this.connections;
    for (const connection of open) {
      if (!answering.has(connection)) connection.destroy();
    }
    if (answering.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        this.connections.idle = resolve;
        timer = setTimeout(resolve, ms);
      });
      clearTimeout(timer);
      this.connections.idle = null;
    }
    this.close();
    if (failure !== null) throw failure;
  }
}
