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
// twice. Prints as JSON the port it got, the message of each failure, and how many sockets this
// process holds beyond its own after the first call and at the end. Run in a process of its own:
// the test runner's also holds the sockets of other tests, which open and close while they are
// counted.

const sockets = (): number =>
  readdirSync('/proc/self/fd').filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`).startsWith('socket:');
    } catch {
      return false;
    }
  }).length;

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
  const endpoint = await namespaceEndpoint(tools, namespaces, port);
  const held = sockets() - before;
  const taken = await failure(namespaceEndpoint(tools, namespaces, port));
  const givenUp = await failure(namespaceEndpoint(tools, namespaces, port, AbortSignal.abort()));
  endpoint.close();
  endpoint.close();
  console.log(
    JSON.stringify({ port: endpoint.port, held, taken, givenUp, left: sockets() - before }),
  );
} finally {
  releaseNamespaces(namespaces);
}
