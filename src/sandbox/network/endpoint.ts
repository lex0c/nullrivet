import { dlopen, FFIType, ptr } from 'bun:ffi';
import { errorMessage } from '../../errors.ts';
import { ENDPOINT_ARGUMENT } from '../protocol.ts';
import { nullrivetCommand } from '../worker-command.ts';
import { type Namespaces, type NetworkTools, runInNamespaces } from './namespace.ts';

// The proxy's listening socket, made in the sandbox's network namespace and held by the host until
// the proxy is stopped: freed by the proxy's end, the port could be taken by a command of the
// sandbox, which would receive the credential the others send. The proxy's process listens on a
// copy of it. That process runs in the host's network, to reach the targets, and a socket is made
// in a namespace only from inside it. On the namespace's loopback, the port is out of reach of the
// host's processes, which a port of the host's loopback is not: any of them could connect, and hold
// the proxy's connections. Made close-on-exec, so that no other program the host starts, the
// sandbox's launcher included, holds it.
export interface ProxyEndpoint {
  fd: number;
  port: number;
  close(): void;
}

const AF_UNIX = 1;
const AF_INET = 2;
const SOCK_STREAM = 1;
const SOCK_CLOEXEC = 0x80000;
const SOL_SOCKET = 1;
const SCM_RIGHTS = 1;
const MSG_CTRUNC = 0x8;
const MSG_DONTWAIT = 0x40;
const MSG_CMSG_CLOEXEC = 0x40000000;
const SOCKADDR_IN_BYTES = 16;
const BACKLOG = 512;
// struct msghdr, struct iovec and a struct cmsghdr that holds one descriptor, as 64-bit Linux lays
// them out on x86-64 and arm64 alike.
const MSGHDR_BYTES = 56;
const IOVEC_BYTES = 16;
const CMSG_LEN_ONE = 20;
const CMSG_SPACE_ONE = 24;
// Where the helper finds its end of the socket pair, after the namespaces' descriptors.
const PAIR_FD = 5;

let libc: ReturnType<typeof load> | null = null;
const load = () =>
  dlopen('libc.so.6', {
    socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    socketpair: {
      args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr],
      returns: FFIType.i32,
    },
    bind: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    listen: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    getsockname: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    sendmsg: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i64 },
    recvmsg: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i64 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
  });
const symbols = () => {
  libc ??= load();
  return libc.symbols;
};

const endpointOf = (fd: number, port: number): ProxyEndpoint => {
  let open = true;
  return {
    fd,
    port,
    close: () => {
      if (open) {
        open = false;
        symbols().close(fd);
      }
    },
  };
};

// The port `fd` is bound to on 127.0.0.1, or null when it is not bound there.
const loopbackPort = (fd: number): number | null => {
  const address = new Uint8Array(SOCKADDR_IN_BYTES);
  const view = new DataView(address.buffer);
  const length = new Uint32Array([SOCKADDR_IN_BYTES]);
  if (symbols().getsockname(fd, ptr(address), ptr(length)) !== 0) return null;
  if (length[0] !== SOCKADDR_IN_BYTES || view.getUint16(0, true) !== AF_INET) return null;
  if (address.subarray(4, 8).join('.') !== '127.0.0.1') return null;
  return view.getUint16(2, false);
};

// A socket listening on 127.0.0.1 of this process's network namespace, at `port`, or at a port
// the system chooses.
export const proxyEndpoint = (port = 0): ProxyEndpoint => {
  const { socket, bind, listen, close } = symbols();
  const fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) throw new Error("the proxy's socket could not be made");
  // struct sockaddr_in: the family in the host's order, the port and the address in the network's.
  const address = new Uint8Array(SOCKADDR_IN_BYTES);
  const view = new DataView(address.buffer);
  view.setUint16(0, AF_INET, true);
  view.setUint16(2, port, false);
  address.set([127, 0, 0, 1], 4);
  const bound =
    bind(fd, ptr(address), SOCKADDR_IN_BYTES) === 0 && listen(fd, BACKLOG) === 0
      ? loopbackPort(fd)
      : null;
  if (bound === null) {
    close(fd);
    throw new Error(`the proxy's socket could not listen on port ${port} of the loopback`);
  }
  return endpointOf(fd, bound);
};

// A message of one byte, with `control` as its control data. The iovec is returned with it, since
// the message points to it and it must outlive the call.
const message = (byte: Uint8Array, control: Uint8Array) => {
  const iov = new Uint8Array(IOVEC_BYTES);
  const iovView = new DataView(iov.buffer);
  iovView.setBigUint64(0, BigInt(ptr(byte)), true);
  iovView.setBigUint64(8, BigInt(byte.length), true);
  const header = new Uint8Array(MSGHDR_BYTES);
  const view = new DataView(header.buffer);
  view.setBigUint64(16, BigInt(ptr(iov)), true);
  view.setBigUint64(24, 1n, true);
  view.setBigUint64(32, BigInt(ptr(control)), true);
  view.setBigUint64(40, BigInt(control.length), true);
  return { header, view, iov };
};

// Sends `fd` over the Unix socket `socket`, as SCM_RIGHTS, with one byte of data.
const sendDescriptor = (socket: number, fd: number): void => {
  const byte = new Uint8Array(1);
  const control = new Uint8Array(CMSG_SPACE_ONE);
  const view = new DataView(control.buffer);
  view.setBigUint64(0, BigInt(CMSG_LEN_ONE), true);
  view.setInt32(8, SOL_SOCKET, true);
  view.setInt32(12, SCM_RIGHTS, true);
  view.setInt32(16, fd, true);
  const sent = message(byte, control);
  if (Number(symbols().sendmsg(socket, ptr(sent.header), 0)) !== 1) {
    throw new Error("the proxy's socket could not be sent to the host");
  }
};

// The one descriptor a message waiting on `socket` carries, close-on-exec. A message that carries
// anything else is refused, and a descriptor it carried closed.
const receiveDescriptor = (socket: number): number => {
  const byte = new Uint8Array(1);
  const control = new Uint8Array(CMSG_SPACE_ONE);
  const received = message(byte, control);
  const got = Number(
    symbols().recvmsg(socket, ptr(received.header), MSG_DONTWAIT | MSG_CMSG_CLOEXEC),
  );
  const cmsg = new DataView(control.buffer);
  const carried =
    got === 1 &&
    Number(received.view.getBigUint64(40, true)) >= CMSG_LEN_ONE &&
    cmsg.getBigUint64(0, true) === BigInt(CMSG_LEN_ONE) &&
    cmsg.getInt32(8, true) === SOL_SOCKET &&
    cmsg.getInt32(12, true) === SCM_RIGHTS
      ? cmsg.getInt32(16, true)
      : null;
  if (carried !== null && (received.view.getInt32(48, true) & MSG_CTRUNC) === 0) return carried;
  if (carried !== null) symbols().close(carried);
  throw new Error("the host did not receive the proxy's socket");
};

// A socket listening on 127.0.0.1:`port` of the network namespace of `namespaces`. A process can
// make a socket in a namespace only from inside it, and the host's has more than one thread, which
// may not enter a user namespace: a helper, this same program, enters both, makes the socket there
// and sends it back over a socket pair.
export const namespaceEndpoint = async (
  tools: NetworkTools,
  namespaces: Namespaces,
  port: number,
  signal?: AbortSignal,
): Promise<ProxyEndpoint> => {
  const pair = new Int32Array(2);
  if (symbols().socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, ptr(pair)) !== 0) {
    throw new Error("the socket pair that takes the proxy's socket could not be made");
  }
  const mine = pair[0] as number;
  const theirs = pair[1] as number;
  try {
    try {
      await runInNamespaces(
        tools,
        namespaces,
        nullrivetCommand([ENDPOINT_ARGUMENT, String(port)]),
        '',
        signal,
        [theirs],
      );
    } catch (error) {
      // A start given up keeps its own message, which the session leaves out of what failed.
      if (signal?.aborted === true) throw error;
      throw new Error(
        `the proxy's socket could not be made in the sandbox's network: ${errorMessage(error)}`,
      );
    } finally {
      symbols().close(theirs);
    }
    const fd = receiveDescriptor(mine);
    if (loopbackPort(fd) !== port) {
      symbols().close(fd);
      throw new Error(`the socket the host received does not listen on port ${port}`);
    }
    return endpointOf(fd, port);
  } finally {
    symbols().close(mine);
  }
};

// The helper's side: run by this program's entry point inside the namespaces, it makes the socket
// and sends it to the host, and exits.
export const runEndpointHelper = (args: readonly string[]): void => {
  try {
    const port = Number(args[0]);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`${JSON.stringify(args[0])} is not a port`);
    }
    const endpoint = proxyEndpoint(port);
    sendDescriptor(PAIR_FD, endpoint.fd);
    endpoint.close();
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exit(1);
  }
  process.exit(0);
};
