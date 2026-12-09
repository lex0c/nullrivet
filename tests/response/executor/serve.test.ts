import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { EXIT } from '../../../src/response/broker.ts';
import { executorClient } from '../../../src/response/executor/client.ts';
import { answerLine } from '../../../src/response/executor/protocol.ts';
import { type ExecutorPaths, serveExecutor } from '../../../src/response/executor/serve.ts';
import type { PolicyUsers } from '../../../src/response/policy.ts';
import { BOOT, FakeSystemd, INVOCATION } from './fake-systemd.ts';

const OWN = process.getuid?.() as number;
const ME = userInfo().username;
const ID = '8f14e45f-ceea-4e67-a2b1-3c4d5e6f7a8b';

// The test's user as the broker; the executor runs here as a user of its own would.
const USERS: PolicyUsers = {
  uidOf: (name) => ({ [ME]: OWN, secops: 1001 })[name] ?? null,
  ownUid: 4_000_000,
  overflowUid: 65_534,
};

let base = '';
afterEach(() => {
  if (base !== '') rmSync(base, { recursive: true, force: true });
  base = '';
});

// The directories the unit's tmpfiles and StateDirectory make, here of this user.
const layout = (broker = ME): ExecutorPaths => {
  base = mkdtempSync(join(tmpdir(), 'executor-serve-'));
  mkdirSync(join(base, 'executor'));
  chmodSync(join(base, 'executor'), 0o2750);
  mkdirSync(join(base, 'state'), { mode: 0o700 });
  const policy = join(base, 'policy.json');
  writeFileSync(
    policy,
    JSON.stringify({ v: 1, broker, units: ['web.service'], maxActive: 1, maxSeconds: 3600 }),
    { mode: 0o600 },
  );
  return { policy, state: join(base, 'state'), socket: join(base, 'executor', 'executor.sock') };
};

const start = async (paths: ExecutorPaths) => {
  const log: string[] = [];
  const systemd = new FakeSystemd('web.service');
  let stop: (reason: string) => void = () => {};
  let ready: () => void = () => {};
  const serving = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const exited = serveExecutor({
    paths,
    policyOwner: OWN,
    users: USERS,
    control: systemd,
    readProcess: async (identity) => ({
      ok: true,
      value: {
        fate: 'running',
        uids: [1001, 1001, 1001, 1001],
        cgroup: `/system.slice/${identity.unit}`,
      },
    }),
    bootId: BOOT,
    log: (line) => log.push(line),
    stop: new Promise((resolve) => {
      stop = resolve;
    }),
    ready,
  });
  await Promise.race([serving, exited]);
  return { log, systemd, exited, stop: () => stop('the test ended') };
};

const ask = (socket: string, line: string): Promise<string> =>
  new Promise((resolve) => {
    const connection = createConnection(socket);
    let out = '';
    connection.on('data', (chunk) => {
      out += chunk;
    });
    connection.on('close', () => resolve(out));
    connection.on('error', () => {});
    connection.end(`${line}\n`);
  });

const freezeLine = (endsAt: string): string =>
  JSON.stringify({
    v: 1,
    type: 'freeze',
    id: ID,
    unit: 'web.service',
    endsAt,
    process: {
      bootId: BOOT,
      pid: 1842,
      starttime: '1203384',
      uid: 1001,
      cgroupId: '7421',
      invocationId: INVOCATION,
    },
  });

describe('serveExecutor', () => {
  test('freezes, tells and thaws for the broker’s user, one line a request', async () => {
    const paths = layout();
    const { systemd, exited, stop, log } = await start(paths);
    const endsAt = new Date(Date.now() + 600_000).toISOString();
    expect(await ask(paths.socket, freezeLine(endsAt))).toBe(
      '{"v":1,"state":"frozen","tasks":3}\n',
    );
    expect(systemd.units.get('web.service')?.freezerState).toBe('frozen');
    expect(JSON.parse(await ask(paths.socket, '{"v":1,"type":"read"}'))).toEqual({
      v: 1,
      state: 'read',
      freezes: [{ id: ID, unit: 'web.service', endsAt, state: 'frozen', freezer: 'frozen' }],
      busy: false,
      problem: null,
    });
    expect(await ask(paths.socket, JSON.stringify({ v: 1, type: 'thaw', ids: [ID] }))).toBe(
      '{"v":1,"state":"thawed"}\n',
    );
    expect(await ask(paths.socket, '{"v":1,"type":"clear"}')).toBe('{"v":1,"state":"thawed"}\n');
    expect(systemd.units.get('web.service')?.freezerState).toBe('running');
    expect(log).toContain(
      `serving ${paths.socket} to ${ME}, freezing web.service, 1 at most at once, for at most 3600 seconds`,
    );
    stop();
    expect(await exited).toBe(EXIT.stopped);
  });

  test('answers the broker’s client with the lines it reads', async () => {
    const paths = layout();
    const { systemd, exited, stop } = await start(paths);
    const client = executorClient(paths.socket);
    const endsAt = Date.parse(new Date(Date.now() + 600_000).toISOString());
    const order = JSON.parse(freezeLine(new Date(endsAt).toISOString()));
    expect(await client.freeze({ ...order, endsAt })).toEqual({ state: 'frozen', tasks: 3 });
    expect(await client.read()).toEqual({
      freezes: [{ id: ID, unit: 'web.service', endsAt, state: 'frozen', freezer: 'frozen' }],
      busy: false,
      problem: null,
    });
    // A freeze refused, with the executor's reasons.
    expect(await client.freeze({ ...order, endsAt })).toMatchObject({
      state: 'refused',
      refusal: 'active',
    });
    expect(await client.thaw([ID])).toEqual({ state: 'thawed' });
    expect(await client.clear()).toEqual({ state: 'thawed' });
    expect(await client.read()).toEqual({ freezes: [], busy: false, problem: null });
    expect(systemd.units.get('web.service')?.freezerState).toBe('running');
    stop();
    expect(await exited).toBe(EXIT.stopped);
  });

  test.each([
    ['not JSON', 'not JSON'],
    ['{"v":1,"type":"stop"}', 'type must be freeze, thaw, clear or read'],
    ['{"v":1,"type":"read","extra":1}', 'a read holds v and type alone'],
    ['{"v":1,"type":"thaw","ids":[]}', 'ids must list 1 to 4096 UUIDs'],
    [`{"v":1,"type":"thaw","ids":["${ID}","8f14e45f"]}`, 'ids[1] must be a UUID'],
    [
      freezeLine('2026-12-08T13:00:00.000Z').replace('"uid":1001', '"uid":-1'),
      'process.uid must be an integer from 0 to 4294967294',
    ],
    [freezeLine('soon'), 'endsAt must be a UTC time'],
  ])('answers a request it cannot read, %s', async (line, reason) => {
    const paths = layout();
    const { systemd, exited, stop } = await start(paths);
    expect(JSON.parse(await ask(paths.socket, line))).toEqual({
      v: 1,
      state: 'refused',
      refusal: 'malformed',
      reasons: [reason],
    });
    expect(systemd.calls).toEqual([]);
    stop();
    await exited;
  });

  test('writes a request refused as overloaded as it writes any refusal', () => {
    const reasons = ["16 of the broker's requests wait, as many as the executor takes"];
    expect(JSON.parse(answerLine({ state: 'refused', refusal: 'overloaded', reasons }))).toEqual({
      v: 1,
      state: 'refused',
      refusal: 'overloaded',
      reasons,
    });
  });

  test('answers no user but the broker’s', async () => {
    const paths = layout('secops');
    const { systemd, exited, stop, log } = await start(paths);
    expect(await ask(paths.socket, freezeLine(new Date(Date.now() + 600_000).toISOString()))).toBe(
      '',
    );
    expect(systemd.calls).toEqual([]);
    expect(log.some((line) => line.startsWith('the socket dropped'))).toBe(true);
    stop();
    await exited;
  });

  test('takes only the flags it names, each with an absolute path', async () => {
    for (const args of [
      ['toString', '/x'],
      ['--constructor', '/x'],
      ['--socket', 'executor.sock'],
    ]) {
      const child = Bun.spawn(
        [
          process.execPath,
          '--no-env-file',
          join(import.meta.dir, '../../../src/response/main.ts'),
          'executor',
          ...args,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      expect(await child.exited).toBe(EXIT.configuration);
      expect(await new Response(child.stderr).text()).toBe(
        'usage: nullrivet-response executor [--policy <path>] [--state <dir>] [--socket <path>]\nEvery path is absolute.\n',
      );
    }
  });

  test('does not serve on a socket another executor serves on', async () => {
    const paths = layout();
    const first = await start(paths);
    mkdirSync(join(base, 'state2'), { mode: 0o700 });
    const second = await start({ ...paths, state: join(base, 'state2') });
    expect(await second.exited).toBe(EXIT.failure);
    expect(second.log.at(-1)).toBe(`error: another executor serves on the socket ${paths.socket}`);
    first.stop();
    expect(await first.exited).toBe(EXIT.stopped);
  });

  test('does not start on a policy it cannot read', async () => {
    const paths = layout('nobody-here');
    const { exited, log } = await start(paths);
    expect(await exited).toBe(EXIT.configuration);
    expect(log).toEqual([`error: the policy ${paths.policy}: broker: names no user: nobody-here`]);
  });
});
