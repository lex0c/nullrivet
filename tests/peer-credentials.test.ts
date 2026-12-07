import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { peerCredentials, peerCredentialsProblem } from '../src/peer-credentials.ts';

const linux = process.platform === 'linux';
const base = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-peer-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));

// The server side of one connection to `listen`, which `connect` makes, with what reading its
// credentials gave.
const acceptOne = async (
  listen: (server: Server, ready: () => void) => void,
  connect: () => Socket,
): Promise<{ read: ReturnType<typeof peerCredentials> } | { error: string }> => {
  let client: Socket | undefined;
  const server = createServer();
  try {
    return await new Promise((resolve) => {
      server.on('connection', (connection) => {
        try {
          resolve({ read: peerCredentials(connection) });
        } catch (error) {
          resolve({ error: (error as Error).message });
        } finally {
          connection.destroy();
        }
      });
      listen(server, () => {
        client = connect();
        client.on('error', () => {});
      });
    });
  } finally {
    client?.destroy();
    server.close();
  }
};

describe.if(linux)('peerCredentials', () => {
  test('reads the pid, uid and gid of the process that connected', async () => {
    const path = join(base, 'unix.sock');
    const result = await acceptOne(
      (server, ready) => server.listen(path, ready),
      () => createConnection(path),
    );
    expect(result).toEqual({
      read: { pid: process.pid, uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1 },
    });
  });

  test('refuses a connection that is not a Unix socket', async () => {
    let port = 0;
    const result = await acceptOne(
      (server, ready) =>
        server.listen(0, '127.0.0.1', () => {
          port = (server.address() as { port: number }).port;
          ready();
        }),
      () => createConnection(port, '127.0.0.1'),
    );
    expect(result).toEqual({ error: 'the kernel recorded no credentials for the connection' });
  });

  test('refuses a socket whose descriptor the runtime does not expose', () => {
    expect(() => peerCredentials({} as Socket)).toThrow(
      'the runtime exposes no descriptor for the connection',
    );
    expect(() => peerCredentials({ _handle: { fd: -1 } } as unknown as Socket)).toThrow(
      'the runtime exposes no descriptor for the connection',
    );
  });
});

describe.if(linux)('peerCredentialsProblem', () => {
  test('finds none on a connection to itself, and leaves no socket behind', async () => {
    const directory = mkdtempSync(join(base, 'probe-'));
    expect(await peerCredentialsProblem(directory)).toBeNull();
    expect(readdirSync(directory)).toEqual([]);
  });

  test('tells why when the probe socket cannot be made', async () => {
    const problem = await peerCredentialsProblem(join(base, 'missing'));
    expect(problem).toStartWith('peer credentials cannot be read: ');
  });
});
