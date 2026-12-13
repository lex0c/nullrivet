import { readdirSync, readlinkSync } from 'node:fs';
import { errorMessage } from '../../src/errors.ts';
import { namespaceEndpoint } from '../../src/sandbox/network/endpoint.ts';
import {
  networkTools,
  pinNamespaces,
  releaseNamespaces,
} from '../../src/sandbox/network/namespace.ts';

// Makes the proxy's socket on the port given, in the namespaces of the process given; makes it
// again, on the port the first one holds and with a start given up; then closes the first one
// twice. Prints as JSON the port it got, the message of each failure, the identity of the socket
// the first call returned, and the sockets this process holds beyond its own after the first call
// and at the end. Run in a process of its own: the test runner's also holds the sockets of other
// tests, which open and close while they are counted.
//
// The standard streams of the helper each call starts are sockets, which Bun closes some
// milliseconds after the helper's close event, the later under load. The sockets after the first
// call and at the end are read once those streams have closed, or once SETTLE_MS have passed; the
// sockets read right after each step are printed as well, for a failure to show them.

const SETTLE_MS = 5_000;

// The sockets this process holds, by identity: `socket:[inode]`.
const sockets = (): Set<string> => {
  const held = new Set<string>();
  for (const fd of readdirSync('/proc/self/fd')) {
    try {
      const link = readlinkSync(`/proc/self/fd/${fd}`);
      if (link.startsWith('socket:')) held.add(link);
    } catch {
      // A descriptor closed while the directory was read.
    }
  }
  return held;
};

const failure = async (made: Promise<unknown>): Promise<string | null> => {
  try {
    await made;
    return null;
  } catch (error) {
    return errorMessage(error);
  }
};

const tools = networkTools();
if (typeof tools === 'string') throw new Error(tools);
const port = Number(process.argv[3]);
const namespaces = pinNamespaces(Number(process.argv[2]));
try {
  const before = sockets();
  const beyond = (): string[] => [...sockets()].filter((socket) => !before.has(socket)).sort();
  // The sockets beyond `before` once they are `most` or fewer, or when SETTLE_MS have passed, and
  // how long that took.
  const settled = async (most: number): Promise<{ sockets: string[]; waitedMs: number }> => {
    const started = performance.now();
    for (;;) {
      const now = beyond();
      const waitedMs = Math.round(performance.now() - started);
      if (now.length <= most || waitedMs >= SETTLE_MS) return { sockets: now, waitedMs };
      await Bun.sleep(5);
    }
  };
  const endpoint = await namespaceEndpoint(tools, namespaces, port);
  const endpointSocket = readlinkSync(`/proc/self/fd/${endpoint.fd}`);
  const opened = beyond();
  const held = await settled(1);
  const taken = await failure(namespaceEndpoint(tools, namespaces, port));
  const afterTaken = beyond();
  const givenUp = await failure(namespaceEndpoint(tools, namespaces, port, AbortSignal.abort()));
  const afterGivenUp = beyond();
  endpoint.close();
  endpoint.close();
  const closed = beyond();
  const left = await settled(0);
  console.log(
    JSON.stringify({
      port: endpoint.port,
      endpoint: endpointSocket,
      held,
      taken,
      givenUp,
      left,
      steps: { opened, afterTaken, afterGivenUp, closed },
    }),
  );
} finally {
  releaseNamespaces(namespaces);
}
