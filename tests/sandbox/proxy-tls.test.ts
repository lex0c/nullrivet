import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { readServerHello } from '../../src/sandbox/network/client-hello.ts';
import { PROXY_LIMITS, type ProxyEvent, ScopeProxy } from '../../src/sandbox/network/proxy.ts';
import { captureClientHello } from '../helpers/client-hello.ts';

// The proxy between real TLS implementations: OpenSSL's server and client, and Bun's client. The
// other tests build the records the proxy reads; these check that it reads them as the
// implementations write them, a HelloRetryRequest and the ChangeCipherSpec records of middlebox
// compatibility included, that it lets through what a handshake needs, and that it still refuses a
// second ClientHello for another name after a server's real HelloRetryRequest.

const version = spawnSync('openssl', ['version']);
const openssl = version.status === 0 && /^OpenSSL [3-9]\./.test(version.stdout.toString());
// Where these tests are required, a host without OpenSSL 3 fails them rather than skipping them.
const runs = openssl || process.env.NULLRIVET_TEST_REQUIRE_OPENSSL === '1';

const TOKEN = 'b'.repeat(64);
const AUTH = `Proxy-Authorization: Basic ${Buffer.from(`nullrivet:${TOKEN}`).toString('base64')}`;
const REQUEST = 'GET / HTTP/1.0\r\n\r\n';
// What OpenSSL's server answers a request with, given -www.
const ANSWER = 'HTTP/1.0 200 ok';
const CHANGE_CIPHER_SPEC = Buffer.from([20, 3, 3, 0, 1, 1]);
// unrecognized_name and user_canceled as warnings, after which OpenSSL's client and Bun's go on.
const WARNINGS = Buffer.from([21, 3, 3, 0, 2, 1, 112, 21, 3, 3, 0, 2, 1, 90]);

const dir = mkdtempSync(join(tmpdir(), 'nullrivet-proxy-tls-'));
const key = join(dir, 'key.pem');
const cert = join(dir, 'cert.pem');
afterAll(() => rmSync(dir, { recursive: true, force: true }));
if (runs) {
  const made = spawnSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:P-256',
    '-nodes',
    '-keyout',
    key,
    '-out',
    cert,
    '-days',
    '1',
    '-subj',
    '/CN=app.test',
    '-addext',
    'subjectAltName=DNS:app.test',
  ]);
  if (made.status !== 0) throw new Error(`the test certificate: ${made.stderr.toString()}`);
}

const children: ChildProcess[] = [];
const servers: Server[] = [];
const proxies: ScopeProxy[] = [];
afterEach(async () => {
  for (const proxy of proxies.splice(0)) await proxy.close();
  for (const server of servers.splice(0)) server.close();
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

const listening = (server: Server): Promise<number> =>
  new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)),
  );

// OpenSSL's server, reached through a relay that records what each side of each connection sent.
// `before` is written to the client ahead of the server's first bytes: what OpenSSL's server does
// not send in TLS 1.3, as a warning alert, for clients to answer as they would.
interface Target {
  port: number;
  fromServer: Buffer[];
  fromClient: Buffer[];
}
const startTarget = async (options: string[], before?: Buffer): Promise<Target> => {
  const server = spawn(
    'openssl',
    ['s_server', '-accept', '127.0.0.1:0', '-key', key, '-cert', cert, '-www', ...options],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  children.push(server);
  const port = await new Promise<number>((resolve, reject) => {
    let text = '';
    server.stdout?.on('data', (chunk: Buffer) => {
      text += chunk.toString();
      const match = /ACCEPT 127\.0\.0\.1:(\d+)/.exec(text);
      if (match !== null) resolve(Number(match[1]));
    });
    server.once('exit', (code) => reject(new Error(`s_server exited with ${code}: ${text}`)));
  });
  const fromServer: Buffer[] = [];
  const fromClient: Buffer[] = [];
  const relay = createServer((socket) => {
    const index = fromServer.push(Buffer.alloc(0)) - 1;
    fromClient.push(Buffer.alloc(0));
    const upstream = netConnect({ host: '127.0.0.1', port });
    socket.on('data', (chunk: Buffer) => {
      fromClient[index] = Buffer.concat([fromClient[index] as Buffer, chunk]);
      upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      const sent = (fromServer[index] as Buffer).length === 0 && before !== undefined;
      fromServer[index] = Buffer.concat([fromServer[index] as Buffer, chunk]);
      socket.write(sent ? Buffer.concat([before, chunk]) : chunk);
    });
    socket.on('end', () => upstream.end());
    upstream.on('end', () => socket.end());
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    socket.on('error', () => {});
    upstream.on('error', () => {});
  });
  servers.push(relay);
  return { port: await listening(relay), fromServer, fromClient };
};

const startProxy = async (target: Target): Promise<{ port: number; events: ProxyEvent[] }> => {
  const events: ProxyEvent[] = [];
  const proxy = await ScopeProxy.listen(
    {
      token: TOKEN,
      names: [{ host: 'app.test', ports: [443] }],
      direct: { allow: [], deny: [] },
    },
    {
      resolve: async (host) => (host === 'app.test' ? ['198.51.100.7'] : []),
      connect: () => netConnect({ host: '127.0.0.1', port: target.port, allowHalfOpen: true }),
      now: () => Date.now(),
      ownAddresses: () => [],
      report: (event) => events.push(event),
    },
    PROXY_LIMITS,
  );
  proxies.push(proxy);
  return { port: proxy.port, events };
};

// OpenSSL's client through the proxy, given the request: everything it printed.
const opensslClient = (port: number, options: string[] = []): Promise<string> =>
  new Promise((resolve) => {
    const client = spawn(
      'openssl',
      [
        's_client',
        '-proxy',
        `127.0.0.1:${port}`,
        '-proxy_user',
        'nullrivet',
        '-proxy_pass',
        `pass:${TOKEN}`,
        '-connect',
        'app.test:443',
        '-CAfile',
        cert,
        '-verify_return_error',
        '-verify_hostname',
        'app.test',
        '-quiet',
        ...options,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    children.push(client);
    let output = '';
    client.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    client.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    client.stdin?.end(REQUEST);
    client.once('close', () => resolve(output));
  });

// A tunnel opened by hand: the socket once the proxy answered its CONNECT.
const tunnel = (port: number): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port }, () =>
      socket.write(`CONNECT app.test:443 HTTP/1.1\r\nHost: app.test:443\r\n${AUTH}\r\n\r\n`),
    );
    let head = '';
    const onData = (chunk: Buffer): void => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      socket.pause();
      if (head.startsWith('HTTP/1.1 200')) resolve(socket);
      else reject(new Error(head));
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });

// Bun's client through the proxy, given the request: what the server answered, or the error.
const bunClient = async (
  port: number,
  options: { ecdhCurve?: string; maxVersion?: 'TLSv1.2' } = {},
): Promise<string> => {
  const socket = await tunnel(port);
  return new Promise((resolve) => {
    const secure = tlsConnect({
      socket,
      servername: 'app.test',
      ca: readFileSync(cert),
      ...options,
    });
    let output = '';
    secure.on('secureConnect', () => secure.write(REQUEST));
    secure.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    secure.on('error', (error) => resolve(`${output}error: ${error.message}`));
    secure.on('close', () => resolve(output));
  });
};

const refusals = (events: ProxyEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'refused' ? [event.reason] : []));

describe.if(runs)('the proxy between real TLS implementations', () => {
  test('completes a handshake whose server asks for another key share', async () => {
    // The server holds P-256 alone, and each client offers a key share of X25519 first.
    const target = await startTarget(['-groups', 'P-256']);
    const { port, events } = await startProxy(target);
    expect(await opensslClient(port, ['-groups', 'X25519:P-256'])).toContain(ANSWER);
    expect(await bunClient(port, { ecdhCurve: 'X25519:P-256' })).toContain(ANSWER);
    expect(target.fromServer).toHaveLength(2);
    for (const answer of target.fromServer) {
      expect(readServerHello(answer)).toEqual({ kind: 'retry' });
    }
    expect(refusals(events)).toEqual([]);
  }, 30_000);

  test('completes a handshake whose server warns before it asks for another key share', async () => {
    const target = await startTarget(['-groups', 'P-256'], WARNINGS);
    const { port, events } = await startProxy(target);
    expect(await opensslClient(port, ['-groups', 'X25519:P-256'])).toContain(ANSWER);
    expect(await bunClient(port, { ecdhCurve: 'X25519:P-256' })).toContain(ANSWER);
    expect(refusals(events)).toEqual([]);
  }, 30_000);

  test('relays a handshake of TLS 1.2', async () => {
    const target = await startTarget(['-tls1_2']);
    const { port, events } = await startProxy(target);
    expect(await opensslClient(port)).toContain(ANSWER);
    expect(await bunClient(port, { maxVersion: 'TLSv1.2' })).toContain(ANSWER);
    expect(refusals(events)).toEqual([]);
  }, 30_000);

  test("relays the alert of a server that refuses the client's groups", async () => {
    const target = await startTarget(['-groups', 'P-384']);
    const { port, events } = await startProxy(target);
    const output = await opensslClient(port, ['-groups', 'X25519']);
    expect(output).not.toContain(ANSWER);
    expect(output).toContain('handshake failure');
    expect(refusals(events)).toEqual([]);
  }, 30_000);

  test('closes a tunnel whose ClientHello names another server, before the server reads it', async () => {
    const target = await startTarget([]);
    const { port, events } = await startProxy(target);
    expect(await opensslClient(port, ['-servername', 'other.test'])).not.toContain(ANSWER);
    expect(target.fromClient.every((bytes) => bytes.length === 0)).toBe(true);
    expect(refusals(events)).toEqual([
      'the tunnel to app.test names another server in its ClientHello',
    ]);
  }, 30_000);

  test.each([
    ['', undefined],
    [', behind warnings', WARNINGS],
  ] as const)(
    "refuses a second ClientHello for another name after the server's HelloRetryRequest%s",
    async (_, before) => {
      const target = await startTarget(['-groups', 'P-256'], before);
      const { port, events } = await startProxy(target);
      const first = Buffer.from(await captureClientHello('app.test'));
      const second = Buffer.from(await captureClientHello('other.test'));
      const socket = await tunnel(port);
      const received = new Promise<Buffer>((resolve) => {
        let bytes = Buffer.alloc(0);
        socket.on('data', (chunk: Buffer) => {
          bytes = Buffer.concat([bytes, chunk]);
          if (readServerHello(bytes).kind !== 'incomplete') resolve(bytes);
        });
        socket.resume();
      });
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
      socket.write(first);
      expect(readServerHello(await received)).toEqual({ kind: 'retry' });
      socket.write(Buffer.concat([CHANGE_CIPHER_SPEC, second]));
      await closed;
      expect(target.fromClient).toEqual([first]);
      expect(refusals(events)).toEqual([
        'the tunnel to app.test names another server in its second ClientHello',
      ]);
    },
    30_000,
  );
});
