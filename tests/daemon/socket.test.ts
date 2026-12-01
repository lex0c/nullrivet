import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_EVENT_LINE_BYTES } from '../../src/daemon/events.ts';
import { EventSocket } from '../../src/daemon/socket.ts';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-daemon-socket-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let made = 0;
const opened: EventSocket[] = [];
afterEach(() => {
  for (const socket of opened.splice(0)) socket.close();
});

// A socket path in a directory of its own, which does not exist yet.
const socketPath = (): string => {
  made += 1;
  return join(base, `case-${made}`, 'daemon.sock');
};

const open = async (path: string, maxConnections?: number) => {
  const lines: string[] = [];
  const invalid = { count: 0 };
  const socket = await EventSocket.open(
    path,
    {
      line: (line) => lines.push(line),
      invalidLine: () => {
        invalid.count += 1;
      },
      failed: () => {},
    },
    maxConnections,
  );
  opened.push(socket);
  return { socket, lines, invalid };
};

const connect = (path: string): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const client = createConnection(path, () => resolve(client));
    client.once('error', reject);
  });

const closed = (client: Socket): Promise<void> =>
  new Promise((resolve) => {
    if (client.destroyed) resolve();
    else client.once('close', () => resolve());
  });

const until = async (done: () => boolean, ms = 5_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(5);
  }
};

describe('EventSocket', () => {
  test('reads events on every connection, from a socket only this user reaches', async () => {
    const path = socketPath();
    const { lines } = await open(path);
    expect(lstatSync(join(path, '..')).mode & 0o777).toBe(0o700);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    const one = await connect(path);
    const two = await connect(path);
    one.write('{"source":"a","data":1}\n{"source":"a",');
    two.write('{"source":"b","data":2}\n');
    one.end('"data":3}');
    await until(() => lines.length === 3);
    expect(lines.sort()).toEqual([
      '{"source":"a","data":1}',
      '{"source":"a","data":3}',
      '{"source":"b","data":2}',
    ]);
    two.end();
  });

  test('closes only the connection of a line longer than an event', async () => {
    const path = socketPath();
    const { lines, invalid } = await open(path);
    const flooding = await connect(path);
    const other = await connect(path);
    flooding.write(Buffer.alloc(MAX_EVENT_LINE_BYTES + 1, 0x61));
    await closed(flooding);
    other.write('{"source":"b","data":2}\n');
    await until(() => lines.length === 1);
    expect(invalid.count).toBe(1);
    other.end();
  });

  test('refuses a connection past its limit, and counts it', async () => {
    const path = socketPath();
    const { socket } = await open(path, 1);
    const first = await connect(path);
    const second = await connect(path);
    await closed(second);
    expect(socket.stats()).toEqual({ connections: 1, refused: 1 });
    first.end();
  });

  test('removes a socket a killed daemon left, never one a daemon alive reads on', async () => {
    const path = socketPath();
    mkdirSync(join(path, '..'), { mode: 0o700 });
    // A process that listens and is killed leaves its socket behind.
    const killed = Bun.spawn([
      process.execPath,
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, 'SIGKILL'))`,
    ]);
    await killed.exited;
    expect(lstatSync(path).isSocket()).toBe(true);
    const { lines } = await open(path);
    const client = await connect(path);
    client.end('{"source":"a","data":1}\n');
    await until(() => lines.length === 1);
    await expect(
      EventSocket.open(path, { line: () => {}, invalidLine: () => {}, failed: () => {} }),
    ).rejects.toThrow(`another daemon reads events on the socket ${path}`);
  });

  test('removes its socket when it closes, and lets another daemon take the path', async () => {
    const path = socketPath();
    const { socket } = await open(path);
    opened.splice(opened.indexOf(socket), 1);
    socket.close();
    expect(existsSync(path)).toBe(false);
    await open(path);
    expect(lstatSync(path).isSocket()).toBe(true);
  });

  test('never removes, when it closes, a file that took the place of its socket', async () => {
    const path = socketPath();
    const { socket } = await open(path);
    opened.splice(opened.indexOf(socket), 1);
    rmSync(path);
    writeFileSync(path, "the user's file");
    socket.close();
    expect(existsSync(path)).toBe(true);
    // A second close does nothing, and closes no descriptor twice.
    socket.close();
    expect(readdirSync(join(path, '..')).sort()).toEqual(['daemon.sock', 'daemon.sock.lock']);
  });

  test('refuses a file that is not a socket, and a directory others can enter', async () => {
    const path = socketPath();
    mkdirSync(join(path, '..'), { mode: 0o700 });
    writeFileSync(path, 'not a socket');
    await expect(open(path)).rejects.toThrow(
      'is not a socket; the daemon removes only a socket it left',
    );
    expect(existsSync(path)).toBe(true);
    const shared = socketPath();
    mkdirSync(join(shared, '..'));
    // Whatever the umask of the process that runs the test.
    chmodSync(join(shared, '..'), 0o755);
    await expect(open(shared)).rejects.toThrow('can be entered by its group or by others');
  });
});
