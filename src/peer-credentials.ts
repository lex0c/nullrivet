import { dlopen, FFIType, ptr } from 'bun:ffi';
import { rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { errorMessage } from './errors.ts';

const SOL_SOCKET = 1;
const SO_PEERCRED = 17;
// struct ucred: pid_t pid, uid_t uid and gid_t gid, 32 bits each on Linux.
const UCRED_BYTES = 12;
const PROBE_MS = 5_000;
// The id the kernel gives a connection it recorded no credentials for.
const NO_ID = 0xffff_ffff;

// The process at the other end of a Unix socket connection, as the kernel recorded it when the
// connection was made.
export interface PeerCredentials {
  pid: number;
  uid: number;
  gid: number;
}

const openLibc = () =>
  dlopen('libc.so.6', {
    getsockopt: {
      args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
  });

// Kept open for the life of the process: it is called once per connection.
let libc: ReturnType<typeof openLibc> | undefined;

// The credentials of the process that connected to `socket` (SO_PEERCRED): who made the connection,
// which nothing it sends can change. node:net offers no getsockopt, so the descriptor is read from
// the runtime's internal handle. A runtime that no longer exposes it, a socket that is not a Unix
// socket, or a call that fails throws: a peer that cannot be named is refused, never taken as an
// unauthenticated one.
export const peerCredentials = (socket: Socket): PeerCredentials => {
  if (process.platform !== 'linux') throw new Error('peer credentials are read on Linux only');
  const fd = (socket as unknown as { _handle?: { fd?: unknown } })._handle?.fd;
  if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 0) {
    throw new Error('the runtime exposes no descriptor for the connection');
  }
  const value = new ArrayBuffer(UCRED_BYTES);
  const length = new Uint32Array([UCRED_BYTES]);
  libc ??= openLibc();
  const result = libc.symbols.getsockopt(
    fd,
    SOL_SOCKET,
    SO_PEERCRED,
    ptr(new Uint8Array(value)),
    ptr(length),
  );
  if (result !== 0 || length[0] !== UCRED_BYTES) {
    throw new Error('getsockopt(SO_PEERCRED) failed');
  }
  const words = new Uint32Array(value);
  const uid = words[1] as number;
  const gid = words[2] as number;
  // A socket the kernel recorded no credentials for, as a TCP one, answers the call with success and
  // the invalid ids, (uid_t)-1 and (gid_t)-1. A pid of 0 is kept: it is what a peer of another pid
  // namespace is given, and nothing is authorized by the pid.
  if (uid === NO_ID || gid === NO_ID) {
    throw new Error('the kernel recorded no credentials for the connection');
  }
  return { pid: new Int32Array(value)[0] as number, uid, gid };
};

// Why this process cannot read peer credentials, or null: checked on a connection it makes to
// itself, at a socket in `directory`, whose uid and pid must be its own. A program whose
// authorization rests on them runs it before it takes connections, so that a runtime that stopped
// exposing the descriptor stops it when it starts, not at the first producer that connects.
export const peerCredentialsProblem = async (directory: string): Promise<string | null> => {
  const path = join(directory, `.${process.pid}.peer`);
  let server: Server | undefined;
  let client: Socket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = await new Promise<PeerCredentials>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the probe connection did not arrive')), PROBE_MS);
      server = createServer((connection) => {
        try {
          resolve(peerCredentials(connection));
        } catch (error) {
          reject(error);
        } finally {
          connection.destroy();
        }
      });
      // The probe socket is left to this user, so that another user's process, which the
      // directory may let in, cannot be the connection it reads. The socket may be made after
      // listen() returns, so the umask is restored once it listens or failed.
      const previous = process.umask(0o177);
      server.once('error', (error) => {
        process.umask(previous);
        reject(error);
      });
      server.listen(path, () => {
        process.umask(previous);
        client = createConnection(path);
        // The server ends the connection once it has read it.
        client.on('error', () => {});
      });
    });
    const uid = process.getuid?.();
    if (read.uid !== uid || read.pid !== process.pid) {
      return `peer credentials read uid ${read.uid} and pid ${read.pid}, not this process's ${uid} and ${process.pid}`;
    }
    return null;
  } catch (error) {
    return `peer credentials cannot be read: ${errorMessage(error)}`;
  } finally {
    clearTimeout(timer);
    client?.destroy();
    server?.close();
    rmSync(path, { force: true });
  }
};
