import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  chownSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attestationDirectoryProblem } from '../../src/daemon/config.ts';
import { MAX_EVENT_LINE_BYTES } from '../../src/daemon/events.ts';
import { EventSocket, type SharedAccess, type SocketLimits } from '../../src/daemon/socket.ts';
import type { PeerCredentials } from '../../src/peer-credentials.ts';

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

const open = async (path: string, limits: Partial<SocketLimits> = {}, shared?: SharedAccess) => {
  const lines: string[] = [];
  const peers: (PeerCredentials | null)[] = [];
  const invalid = { count: 0 };
  const socket = await EventSocket.open(
    path,
    {
      line: (line, peer) => {
        lines.push(line);
        peers.push(peer);
      },
      invalidLine: () => {
        invalid.count += 1;
      },
      failed: () => {},
    },
    limits,
    shared,
  );
  opened.push(socket);
  return { socket, lines, peers, invalid };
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

// The daemon runs on Linux only; its socket takes a lock by Linux's C library, and macOS holds a
// socket's path to 104 bytes, which its temporary directory passes.
describe.if(process.platform === 'linux')('EventSocket', () => {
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
    const { socket } = await open(path, { maxConnections: 1 });
    const first = await connect(path);
    const second = await connect(path);
    await closed(second);
    // The one open is not idle long enough to give its place.
    expect(socket.stats()).toEqual({ connections: 1, refused: 1, evicted: 0 });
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
    await connect(path);
    await until(() => socket.stats().connections === 1);
    socket.close();
    // The statistics written at the end count no connection open.
    expect(socket.stats().connections).toBe(0);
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

describe.if(process.platform === 'linux')(
  'EventSocket, against connections that hold a place',
  () => {
    test('closes a connection whose line does not end in time, not one whose lines come slowly', async () => {
      const path = socketPath();
      const { lines, invalid } = await open(path, { lineMs: 150 });
      const dripping = await connect(path);
      dripping.write('{"source":"a",');
      const steady = await connect(path);
      for (let index = 0; index < 4; index += 1) {
        steady.write(`{"source":"b","data":${index}}\n`);
        await Bun.sleep(80);
      }
      await closed(dripping);
      expect(invalid.count).toBe(1);
      expect(lines).toHaveLength(4);
      expect(steady.destroyed).toBe(false);
      steady.end();
    });

    test('gives the place of the connection idle longest to a new one, when the limit is reached', async () => {
      const path = socketPath();
      const { socket, lines } = await open(path, { maxConnections: 1, evictIdleMs: 50 });
      const idle = await connect(path);
      await Bun.sleep(100);
      const fresh = await connect(path);
      await closed(idle);
      fresh.end('{"source":"a","data":1}\n');
      await until(() => lines.length === 1);
      expect(socket.stats()).toMatchObject({ refused: 0, evicted: 1 });
    });

    test("never takes the path of another program's socket, alive", async () => {
      const path = socketPath();
      mkdirSync(join(path, '..'), { mode: 0o700 });
      const other = createServer();
      await new Promise<void>((resolve) => other.listen(path, () => resolve()));
      try {
        await expect(open(path)).rejects.toThrow(
          `a program listens on the socket ${path}; the daemon does not take its path`,
        );
        expect(lstatSync(path).isSocket()).toBe(true);
      } finally {
        other.close();
      }
    });

    test('refuses a lock its group can open, or that has another name', async () => {
      const shared = socketPath();
      mkdirSync(join(shared, '..'), { mode: 0o700 });
      writeFileSync(`${shared}.lock`, '');
      chmodSync(`${shared}.lock`, 0o640);
      await expect(open(shared)).rejects.toThrow('can be opened by its group or by others');
      const linked = socketPath();
      mkdirSync(join(linked, '..'), { mode: 0o700 });
      writeFileSync(`${linked}.lock`, '', { mode: 0o600 });
      linkSync(`${linked}.lock`, join(linked, '..', 'elsewhere'));
      await expect(open(linked)).rejects.toThrow('has more than one link');
    });
  },
);

// The directory root makes for a shared socket: of this user, with the set-group-id bit, entered
// by its group alone.
const sharedPath = (mode = 0o2750): string => {
  const path = socketPath();
  mkdirSync(join(path, '..'));
  chmodSync(join(path, '..'), mode);
  return path;
};

const sharedWith = (authorize: SharedAccess['authorize']): SharedAccess => ({
  directoryProblem: attestationDirectoryProblem,
  authorize,
});

const uid = process.getuid?.() ?? -1;

describe.if(process.platform === 'linux')('EventSocket, shared with other users', () => {
  test("takes a connection from a peer it authorizes, with the directory's group, and names the peer of each line", async () => {
    const path = sharedPath();
    const { socket, lines, peers } = await open(
      path,
      {},
      sharedWith((peer) => peer.uid === uid),
    );
    expect(lstatSync(path).mode & 0o777).toBe(0o660);
    expect(lstatSync(path).gid).toBe(lstatSync(join(path, '..')).gid);
    const client = await connect(path);
    client.end('{"source":"suricata","data":1}\n');
    await until(() => lines.length === 1);
    expect(peers).toEqual([{ pid: process.pid, uid, gid: process.getgid?.() ?? -1 }]);
    expect(socket.stats()).toMatchObject({ connections: 0, unauthorized: 0 });
  });

  test('closes the connection of a peer it does not authorize before reading it, and counts it', async () => {
    const path = sharedPath();
    const seen: PeerCredentials[] = [];
    const { socket, lines } = await open(
      path,
      { maxConnections: 1 },
      sharedWith((peer) => {
        seen.push(peer);
        return false;
      }),
    );
    // Refused before it takes a place: the limit of one connection is not reached by them.
    for (let index = 0; index < 2; index += 1) {
      const client = await connect(path);
      client.on('error', () => {});
      client.write('{"source":"suricata","data":1}\n');
      await closed(client);
    }
    expect(lines).toEqual([]);
    expect(seen.map((peer) => peer.uid)).toEqual([uid, uid]);
    expect(socket.stats()).toMatchObject({ connections: 0, refused: 0, unauthorized: 2 });
  });

  test('does not make the directory of a shared socket, and refuses one its producers could write to', async () => {
    const missing = socketPath();
    const authorize = (): boolean => true;
    await expect(open(missing, {}, sharedWith(authorize))).rejects.toThrow(
      "the attestation socket's directory",
    );
    expect(existsSync(join(missing, '..'))).toBe(false);
    await expect(open(sharedPath(0o2770), {}, sharedWith(authorize))).rejects.toThrow(
      'must be entered by its group alone',
    );
    await expect(open(sharedPath(0o0750), {}, sharedWith(authorize))).rejects.toThrow(
      'does not have the set-group-id bit',
    );
  });

  // Needs a group of this user besides its primary one, which a directory can be given.
  const otherGroup = process.getgroups?.().find((group) => group !== process.getgid?.());
  test.if(otherGroup !== undefined)(
    "refuses to listen when the socket did not take its directory's group",
    async () => {
      const path = sharedPath(0o750);
      chownSync(join(path, '..'), uid, otherGroup as number);
      // Without the set-group-id bit the socket takes this process's group.
      await expect(
        open(path, {}, { directoryProblem: () => null, authorize: () => true }),
      ).rejects.toThrow(`the socket ${path} did not take the group of its directory`);
      expect(readdirSync(join(path, '..')).filter((name) => !name.endsWith('.lock'))).toEqual([]);
    },
  );
});
