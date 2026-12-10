import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { Attestation } from '../../src/daemon/attestation.ts';
import type { DaemonRule } from '../../src/daemon/config.ts';
import { keptFollow, writeFollowFile } from '../../src/daemon/follow-file.ts';
import { type ResponseRecord, ResponseStage } from '../../src/daemon/response.ts';
import { BrokerClient } from '../../src/daemon/response-client.ts';
import { NftablesAdapter } from '../../src/response/adapters/nftables.ts';
import { runAdmin } from '../../src/response/admin.ts';
import { type BrokerPaths, EXIT, serve } from '../../src/response/broker.ts';
import { readClaims } from '../../src/response/evidence.ts';
import { Journal } from '../../src/response/journal.ts';
import type { PolicyUsers } from '../../src/response/policy.ts';
import { readRequest } from '../../src/response/protocol.ts';
import { namespaceTestsRun, PEER_ADDRESSES, startNamespaces } from '../helpers/netns.ts';
import { AUTOMATIC, evidence, policyDocument, request, stranger } from './fixtures.ts';

const OWN = process.getuid?.() as number;
const ME = userInfo().username;

let base = '';
afterEach(() => {
  if (base !== '') rmSync(base, { recursive: true, force: true });
  base = '';
});

// The directories a unit's tmpfiles and StateDirectory make, here of this user.
const layout = (): BrokerPaths => {
  base = mkdtempSync(join(tmpdir(), 'broker-'));
  for (const name of ['client', 'admin']) {
    mkdirSync(join(base, name));
    chmodSync(join(base, name), 0o2750);
  }
  mkdirSync(join(base, 'state'), { mode: 0o700 });
  return {
    policy: join(base, 'policy.json'),
    state: join(base, 'state'),
    clientSocket: join(base, 'client', 'broker.sock'),
    adminSocket: join(base, 'admin', 'admin.sock'),
    executorSocket: join(base, 'executor', 'executor.sock'),
  };
};

// This user as a client or as an administrator: the broker runs here as another user would.
const usersWith = (
  role: 'client' | 'admin',
): { users: PolicyUsers; names: { clients: string[]; admins: string[] } } => ({
  users: {
    uidOf: (name) => ({ [ME]: OWN, secops: 1001, root: 0 })[name] ?? null,
    ownUid: 4_000_000,
    overflowUid: 65_534,
  },
  names:
    role === 'client' ? { clients: [ME], admins: ['root'] } : { clients: ['secops'], admins: [ME] },
});

const start = async (
  paths: BrokerPaths,
  role: 'client' | 'admin',
  firewall?: { nft: string[] },
  action: Record<string, unknown> = {},
) => {
  const { users, names } = usersWith(role);
  writeFileSync(
    paths.policy,
    JSON.stringify(
      policyDocument(action, ['1000001:1'], names, firewall === undefined ? 'dry-run' : 'nftables'),
    ),
    { mode: 0o600 },
  );
  const log: string[] = [];
  let stop: (reason: string) => void = () => {};
  let ready: () => void = () => {};
  const serving = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const exited = serve({
    paths,
    policyOwner: OWN,
    users,
    ...(firewall === undefined ? {} : { nft: firewall.nft }),
    log: (line) => log.push(line),
    stop: new Promise((resolve) => {
      stop = resolve;
    }),
    ready,
  });
  await Promise.race([serving, exited]);
  return { log, exited, stop: () => stop('the test ended') };
};

// Writes `line` from another process and reads its answer.
const askFromChild = async (socket: string, line: string): Promise<string> => {
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      '-e',
      `const c = require('node:net').createConnection(process.env.SOCKET);
       let out = '';
       c.on('data', (d) => { out += d; });
       c.on('close', () => process.stdout.write(out));
       c.on('error', () => {});
       c.end(process.env.LINE + '\\n');`,
    ],
    { env: { SOCKET: socket, LINE: line }, stdout: 'pipe' },
  );
  const out = await new Response(child.stdout).text();
  await child.exited;
  return out;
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

const admin = async (paths: BrokerPaths, ...args: string[]) => {
  const io = { out: '', err: '' };
  const code = await runAdmin(args, paths.adminSocket, {
    out: (text) => {
      io.out += text;
    },
    err: (text) => {
      io.err += text;
    },
  });
  return { code, ...io };
};

const fresh = (over: Record<string, unknown> = {}) =>
  request({}, evidence({ observedAt: new Date().toISOString(), ...over }));

// The broker runs on Linux only: it names its peers by SO_PEERCRED and reads the routes in /proc.
describe.if(process.platform === 'linux')('the broker', () => {
  test('takes a request of a client process, and approves after a restart only a client of the policy then', async () => {
    const paths = layout();
    const asClient = await start(paths, 'client');
    const asked = fresh();
    const answer = JSON.parse(await askFromChild(paths.clientSocket, JSON.stringify(asked)));
    expect(answer).toMatchObject({ v: 1, id: asked.id, state: 'pending' });
    // The client is no administrator: its connection is closed unanswered.
    expect(await admin(paths, 'status')).toMatchObject({
      code: 1,
      err: expect.stringContaining('cannot be reached'),
    });
    expect(asClient.log.join('\n')).toContain(
      `the administration socket dropped a connection of uid ${OWN}, which the policy does not name here`,
    );
    asClient.stop();
    expect(await asClient.exited).toBe(EXIT.stopped);
    // A request of secops, who stays a client, written as the broker would have taken it.
    const address = '203.0.113.78';
    const theirs = readRequest(
      request({ address }, evidence({ address, flow: '3', observedAt: new Date().toISOString() })),
    );
    if (!theirs.ok) throw new Error(theirs.error);
    const journal = Journal.open(join(paths.state, 'journal.jsonl')).journal;
    journal.append(
      {
        type: 'requested',
        client: { uid: 1001, user: 'secops' },
        request: theirs.value,
        expiresAt: Date.now() + 600_000,
      },
      Date.now(),
    );
    journal.close();

    // This user is now an administrator, and no longer a client.
    const asAdmin = await start(paths, 'admin');
    const pending = await admin(paths, 'pending');
    expect(pending.code).toBe(0);
    expect(pending.out).toContain(`${asked.id}  firewall.block_ip 203.0.113.77 for 900 seconds`);
    expect(pending.out).toContain(
      "the model's reason, not checked: Path traversal from this address.",
    );
    expect(await admin(paths, 'approve', asked.id as string)).toMatchObject({
      code: 1,
      err: `refused (client): ${ME}, which asked for it, is no longer a client\n`,
    });
    const approved = await admin(paths, 'approve', theirs.value.id);
    expect(approved).toMatchObject({ code: 0, out: expect.stringContaining('carried out, until') });
    expect(asAdmin.log.join('\n')).toContain(`dry run: ${address} would be blocked for`);
    // The administrator is no client.
    expect(await ask(paths.clientSocket, JSON.stringify(fresh({ flow: '2' })))).toBe('');
    asAdmin.stop();
    expect(await asAdmin.exited).toBe(EXIT.stopped);
  });

  test('refuses a line that is not JSON, or that writes a field twice', async () => {
    const paths = layout();
    const broker = await start(paths, 'client');
    for (const line of ['not json', '{"v":1,"v":1}']) {
      expect(JSON.parse(await ask(paths.clientSocket, line))).toEqual({
        v: 1,
        state: 'refused',
        refusal: 'malformed',
      });
    }
    broker.stop();
    await broker.exited;
  });

  test('stops at the command of an administrator, until one resumes it', async () => {
    const paths = layout();
    const broker = await start(paths, 'admin');
    expect((await admin(paths, 'stop')).out).toContain('stopped: yes');
    expect((await admin(paths, 'status')).out).toContain('stopped: yes');
    expect(await admin(paths, 'approve', crypto.randomUUID())).toMatchObject({
      code: 1,
      err: expect.stringContaining('refused (stopped)'),
    });
    expect((await admin(paths, 'resume')).out).toContain('stopped: no');
    expect((await admin(paths, 'status', '--json')).out).toContain('"stopped":false');
    broker.stop();
    await broker.exited;
  });

  test('approves on its automatic policy the request of a client that allows it, and says so', async () => {
    const paths = layout();
    const broker = await start(paths, 'client', undefined, {
      mode: 'automatic',
      automatic: AUTOMATIC,
    });
    const asked = request(
      { mode: 'automatic' },
      evidence({ observedAt: new Date().toISOString() }),
    );
    expect(JSON.parse(await ask(paths.clientSocket, JSON.stringify(asked)))).toMatchObject({
      id: asked.id,
      state: 'applied',
      authorization: 'automatic',
    });
    expect(broker.log.join('\n')).toContain('approved automatically: the request');
    broker.stop();
    await broker.exited;
  });

  test('suspends and rearms the automatic approvals, and measures the shadow, at the command of an administrator', async () => {
    const paths = layout();
    const broker = await start(paths, 'admin', undefined, {
      automatic: { ...AUTOMATIC, shadow: true },
    });
    const status = (await admin(paths, 'status')).out;
    expect(status).toContain('modes: firewall.block_ip shadow');
    expect(status).toContain('automatic approvals: armed');
    expect(await admin(paths, 'trip')).toMatchObject({
      code: 0,
      out: expect.stringContaining(`automatic approvals: suspended (an administrator's trip, at `),
    });
    expect((await admin(paths, 'rearm')).out).toContain('automatic approvals: armed');
    const shadow = await admin(paths, 'shadow');
    expect(shadow.code).toBe(0);
    expect(shadow.out).toMatch(
      /^policy sha256:[0-9a-f]{64} of firewall\.block_ip, in force: no request evaluated$/m,
    );
    expect(shadow.out).toContain('  agreed with the administrators: 0');
    expect(shadow.out).toContain('  still pending, not shown: 0');
    expect(JSON.parse((await admin(paths, 'shadow', '--json')).out)).toMatchObject({
      shadow: {
        tripped: null,
        policies: [{ action: 'firewall.block_ip', current: true, first: null, agreed: 0 }],
      },
    });
    expect(await admin(paths, 'rearm', crypto.randomUUID())).toMatchObject({ code: 2 });
    broker.stop();
    await broker.exited;
  });

  // Root writes in any directory: the stop file could not be kept from being written.
  test.if(OWN !== 0)(
    'ends itself on a stop neither its file nor the journal holds, once its answer is written',
    async () => {
      const paths = layout();
      writeFileSync(join(paths.state, 'journal.jsonl'), '{"seq":1}\n', { mode: 0o600 });
      const broker = await start(paths, 'admin');
      chmodSync(paths.state, 0o500);
      try {
        expect(await admin(paths, 'stop')).toMatchObject({
          code: 1,
          err: expect.stringContaining(
            'neither the stop file nor the journal could hold the stop (its file could not be written: EACCES',
          ),
        });
        expect(await broker.exited).toBe(EXIT.held);
        expect(broker.log).toContain(
          'stopping: the broker undid the responses and exits, and its unit does not start it again, as a restart would end the stop',
        );
      } finally {
        chmodSync(paths.state, 0o700);
      }
    },
  );

  test('logs what a client wrote as one line', async () => {
    const paths = layout();
    const broker = await start(paths, 'client');
    const forged = `approved by root: ${crypto.randomUUID()} for 203.0.113.9 until 2026-12-07T13:20:10.000Z`;
    for (const line of [
      JSON.stringify({ v: 1, [`x\n${forged}`]: 1 }),
      `{"a\u2028${forged}":1,"a\u2028${forged}":1}`,
    ]) {
      expect(JSON.parse(await ask(paths.clientSocket, line))).toMatchObject({
        state: 'refused',
        refusal: 'malformed',
      });
    }
    broker.stop();
    await broker.exited;
    const refusals = broker.log.filter((line) => line.startsWith('refused a request'));
    expect(refusals).toHaveLength(2);
    expect(refusals[0]).toContain(`unknown field "x\\n${forged}"`);
    expect(refusals[1]).toContain(`the field "a\\u{2028}${forged}" appears twice`);
    expect(broker.log.filter((line) => /[\n\u2028]/.test(line))).toEqual([]);
  });

  test('does not start on a policy it refuses, nor beside a broker that serves', async () => {
    const paths = layout();
    const broker = await start(paths, 'client');
    // On the same journal, it stops before it reads it, or cuts a line the first is writing.
    const second = await start(paths, 'client');
    expect(await second.exited).toBe(EXIT.failure);
    expect(second.log.join('\n')).toContain(
      `the journal cannot be opened: ${join(paths.state, 'journal.jsonl')} is held by another broker`,
    );
    mkdirSync(join(base, 'other-state'), { mode: 0o700 });
    const third = await start({ ...paths, state: join(base, 'other-state') }, 'client');
    expect(await third.exited).toBe(EXIT.failure);
    expect(third.log.join('\n')).toContain(
      `another broker serves on the socket ${paths.clientSocket}`,
    );
    broker.stop();
    await broker.exited;
    writeFileSync(paths.policy, '{"v":2}');
    const log: string[] = [];
    expect(
      await serve({
        paths,
        policyOwner: OWN,
        users: usersWith('client').users,
        log: (line) => log.push(line),
        stop: new Promise(() => {}),
      }),
    ).toBe(EXIT.configuration);
    expect(log.join('\n')).toContain(`the policy ${paths.policy}`);
  });

  test('refuses an administrator command it does not know, before it reaches the broker', async () => {
    const paths = layout();
    expect(await admin(paths, 'approve')).toMatchObject({ code: 2 });
    expect(await admin(paths, 'approve', 'all')).toMatchObject({
      code: 2,
      err: expect.stringContaining('is not the id of a request'),
    });
    expect(await admin(paths, 'flush')).toMatchObject({ code: 2 });
  });

  test('exits with 1 on an approval whose response was not carried out', async () => {
    const paths = layout();
    const id = crypto.randomUUID();
    for (const [state, code] of [
      ['applied', 0],
      ['failed', 1],
      ['unknown', 1],
    ] as const) {
      const socket = join(base, 'admin', `${state}.sock`);
      const answer = {
        v: 1,
        ok: true,
        request: { v: 1, id, state, endsAt: '2026-12-07T13:20:10.000Z' },
      };
      const server = createServer({ allowHalfOpen: true }, (connection) => {
        connection.on('data', () => connection.end(`${JSON.stringify(answer)}\n`));
        connection.on('error', () => {});
      });
      await new Promise<void>((resolve) => server.listen(socket, resolve));
      expect((await admin(paths, 'approve', id, '--socket', socket)).code).toBe(code);
      expect((await admin(paths, 'approve', id, '--socket', socket, '--json')).code).toBe(code);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('reads the answers of a broker of a release before the automatic mode, which runs until its restart', async () => {
    const paths = layout();
    const socket = join(base, 'admin', 'older.sock');
    const at = '2026-12-07T13:00:00.000Z';
    const answers: Record<string, unknown> = {
      stop: {
        stopped: true,
        stopProblem: null,
        clock: null,
        problem: null,
        firewall: null,
        adapter: 'nftables',
        readAt: at,
        pending: 0,
        active: 0,
        lastHour: 1,
      },
      active: {
        responses: [
          {
            id: crypto.randomUUID(),
            action: 'firewall.block_ip',
            address: '203.0.113.77',
            seconds: 900,
            state: 'applied',
            approvedBy: 'root',
            approvedAt: at,
            endsAt: at,
            held: true,
            dropped: 0,
          },
        ],
        unaccounted: [],
        readAt: at,
      },
    };
    const server = createServer({ allowHalfOpen: true }, (connection) => {
      connection.on('data', (line) => {
        const { command } = JSON.parse(line.toString());
        const key = command === 'stop' ? 'status' : command;
        connection.end(`${JSON.stringify({ v: 1, ok: true, [key]: answers[command] })}\n`);
      });
      connection.on('error', () => {});
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    expect(await admin(paths, 'stop', '--socket', socket)).toEqual({
      code: 0,
      out: expect.stringContaining('stopped: yes'),
      err: '',
    });
    expect(await admin(paths, 'active', '--socket', socket)).toEqual({
      code: 0,
      out: expect.stringContaining(`approved by root at ${at}`),
      err: '',
    });
    await new Promise((resolve) => server.close(resolve));
  });

  test("prints the shadow by action, a freeze's unit, and the shadow of a broker of a release before it", async () => {
    const paths = layout();
    const socket = join(base, 'admin', 'shadow.sock');
    const at = '2026-12-07T13:00:00.000Z';
    const hash = `sha256:${'ab'.repeat(32)}`;
    const id = crypto.randomUUID();
    const measured = (over: Record<string, unknown>, divergent: Record<string, unknown>) => ({
      policyHash: hash,
      current: true,
      first: at,
      last: at,
      agreed: 0,
      eligibleDenied: 1,
      declinedApproved: 0,
      lapsed: 0,
      pending: 0,
      divergent: [
        {
          id,
          issuer: 'falco-vm01',
          detection: 'Crypto miner launched',
          eligible: true,
          reason: 'policy-satisfied',
          decision: 'denied',
          by: 'root',
          ...divergent,
        },
      ],
      ...over,
    });
    let shadow: Record<string, unknown> = {};
    const server = createServer({ allowHalfOpen: true }, (connection) => {
      connection.on('data', () => {
        connection.end(`${JSON.stringify({ v: 1, ok: true, shadow })}\n`);
      });
      connection.on('error', () => {});
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    const volume = `more requests of systemd.freeze_unit than it takes, at ${at}`;
    shadow = {
      tripped: `an administrator's trip, at ${at}, by root`,
      policies: [
        measured(
          { action: 'systemd.freeze_unit', tripped: volume },
          { unit: 'batch-worker.service' },
        ),
      ],
    };
    const printed = (await admin(paths, 'shadow', '--socket', socket)).out;
    expect(printed).toStartWith(
      `the breaker holds every shadow: an administrator's trip, at ${at}, by root\n`,
    );
    expect(printed).toContain(
      `policy ${hash} of systemd.freeze_unit, in force: requests evaluated from ${at} to ${at}\n  its breaker would hold: ${volume}\n`,
    );
    expect(printed).toContain(
      `    ${id}  batch-worker.service, falco-vm01 Crypto miner launched: eligible, denied by root`,
    );
    // An earlier broker, still running after an upgrade until its restart, measured blocks alone.
    shadow = { tripped: null, policies: [measured({}, { address: '203.0.113.77' })] };
    const earlier = (await admin(paths, 'shadow', '--socket', socket)).out;
    expect(earlier).toContain(`policy ${hash} of firewall.block_ip, in force:`);
    expect(earlier).not.toContain('breaker');
    expect(earlier).toContain(`    ${id}  203.0.113.77, falco-vm01`);
    shadow = { tripped: null, policies: [] };
    expect(await admin(paths, 'shadow', '--socket', socket)).toEqual({
      code: 0,
      out: 'no action has a shadow in the policy in force, and none was evaluated in one\n',
      err: '',
    });
    await new Promise((resolve) => server.close(resolve));
  });

  test('tells an administrator the process and the unit of a freeze, and what it stops', async () => {
    const paths = layout();
    const socket = join(base, 'admin', 'answers.sock');
    const at = '2026-12-07T13:00:00.000Z';
    const id = crypto.randomUUID();
    const other = crypto.randomUUID();
    const answers: Record<string, unknown> = {
      pending: [
        {
          id,
          client: 'secops',
          seconds: 120,
          rule: 'falco-alerts',
          session: '1a2b3c4d5e6f',
          finding: 1,
          issuer: 'falco-vm01',
          detection: 'Crypto miner launched',
          severity: 'critical',
          observedAt: at,
          requestedAt: at,
          expiresAt: at,
          rationale: 'A miner runs in this unit.',
          action: 'systemd.freeze_unit',
          unit: 'batch-worker.service',
          // A path its process chose, with a line break in it.
          process: { pid: 1842, exe: '/tmp/.x/kworker\nforged', uid: 1001 },
          eligibility: {
            status: 'eligible',
            reasons: [],
            properties: {
              loadState: 'loaded',
              activeState: 'active',
              subState: 'running',
              freezerState: 'running',
              restart: 'no',
              delegate: 'no',
              tasks: 3,
              invocationId: 'd130ee06d6054a7ab209d417989ae883',
              controlGroup: '/system.slice/batch-worker.service',
            },
          },
        },
      ],
      active: {
        responses: [
          {
            id,
            action: 'systemd.freeze_unit',
            unit: 'batch-worker.service',
            seconds: 120,
            state: 'applied',
            approvedBy: 'root',
            authorization: null,
            approvedAt: at,
            endsAt: at,
            held: false,
            freezer: 'running',
          },
          {
            id: other,
            action: 'systemd.freeze_unit',
            unit: 'web.service',
            seconds: 120,
            state: 'applied',
            approvedBy: 'root',
            authorization: null,
            approvedAt: at,
            endsAt: at,
            held: true,
            freezer: null,
          },
        ],
        unaccounted: [],
        readAt: null,
        freezes: {
          unaccounted: [
            {
              id: crypto.randomUUID(),
              unit: 'web.service',
              endsAt: at,
              why: 'it names no response of the journal',
            },
          ],
          readAt: at,
        },
      },
      reconcile: {
        changes: [],
        firewall: null,
        executor: 'the executor cannot be read back: connect ENOENT',
      },
    };
    const keys: Record<string, string> = { reconcile: 'reconciled' };
    const server = createServer({ allowHalfOpen: true }, (connection) => {
      connection.on('data', (line) => {
        const { command } = JSON.parse(line.toString());
        connection.end(
          `${JSON.stringify({ v: 1, ok: true, [keys[command] ?? command]: answers[command] })}\n`,
        );
      });
      connection.on('error', () => {});
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    const pending = await admin(paths, 'pending', '--socket', socket);
    expect(pending.out.split('\n').slice(0, 8)).toEqual([
      `${id}  systemd.freeze_unit batch-worker.service for 120 seconds`,
      `  asked by secops at ${at}: rule falco-alerts, session 1a2b3c4d5e6f, finding 1`,
      `  evidence: falco-vm01, detection Crypto miner launched, critical, observed at ${at}`,
      '  process: pid 1842, uid 1001, executable /tmp/.x/kworker\\u{a}forged',
      '  unit: 3 tasks, Restart=no, active (running), freezer running',
      '  eligible: the unit runs the process the sensor observed, and could be thawed again',
      '  freezes every process of the unit: the service may be unavailable until it is thawed',
      `  may be approved until ${at}`,
    ]);
    expect(await admin(paths, 'active', '--socket', socket)).toEqual({
      code: 0,
      out: [
        `${id}  systemd.freeze_unit batch-worker.service until ${at}`,
        `  approved by root at ${at}`,
        '  not held frozen when the executor was last read back',
        '  its unit was read running',
        `${other}  systemd.freeze_unit web.service until ${at}`,
        `  approved by root at ${at}`,
        "  its unit's freezer state could not be read when the executor was last read back",
        'freezes of the executor no response in force accounts for:',
        `  web.service (${(answers.active as { freezes: { unaccounted: { id: string }[] } }).freezes.unaccounted[0]?.id}), until ${at}: it names no response of the journal`,
        'the firewall was not read back',
        `the executor was read back at ${at}`,
        '',
      ].join('\n'),
      err: '',
    });
    expect(await admin(paths, 'reconcile', '--socket', socket)).toMatchObject({
      code: 1,
      out: 'nothing changed\napproves no freeze: the executor cannot be read back: connect ENOENT\n',
    });
    await new Promise((resolve) => server.close(resolve));
  });

  test('makes its table with no argument but the command', async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        join(import.meta.dir, '../../src/response/main.ts'),
        'firewall',
        '--table',
        'filter',
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    expect(await child.exited).toBe(EXIT.configuration);
    expect(await new Response(child.stderr).text()).toBe('usage: nullrivet-response firewall\n');
  });

  test('takes only the flags of serve it names', async () => {
    for (const flag of ['toString', '--constructor']) {
      const child = Bun.spawn(
        [
          process.execPath,
          '--no-env-file',
          join(import.meta.dir, '../../src/response/main.ts'),
          'serve',
          flag,
          '/x',
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      expect(await child.exited).toBe(EXIT.configuration);
      expect(await new Response(child.stderr).text()).toStartWith(
        'usage: nullrivet-response serve',
      );
    }
  });
});

describe.if(process.platform === 'linux' && namespaceTestsRun)(
  'the broker with the nftables adapter, in network namespaces of its own',
  () => {
    test('reads the firewall before it serves, approves nothing until root makes its table, and reverts', async () => {
      const spaces = await startNamespaces();
      try {
        const paths = layout();
        // A request of secops, written as the broker would have taken it.
        const theirs = readRequest(request({}, evidence({ observedAt: new Date().toISOString() })));
        if (!theirs.ok) throw new Error(theirs.error);
        const journal = Journal.open(join(paths.state, 'journal.jsonl')).journal;
        journal.append({ type: 'opened', adapter: 'nftables' }, Date.now());
        journal.append(
          {
            type: 'requested',
            client: { uid: 1001, user: 'secops' },
            request: theirs.value,
            expiresAt: Date.now() + 600_000,
          },
          Date.now(),
        );
        journal.close();
        const broker = await start(paths, 'admin', { nft: spaces.nft });
        const missing = 'the table inet nullrivet_response does not exist';
        expect(broker.log.slice(0, 2)).toEqual([
          `the broker approves no block: ${missing}`,
          expect.stringContaining('with the nftables adapter'),
        ]);
        expect(await admin(paths, 'approve', theirs.value.id)).toMatchObject({
          code: 1,
          err: `refused (firewall): ${missing}\n`,
        });
        expect(await admin(paths, 'reconcile')).toMatchObject({
          code: 1,
          out: `nothing changed\napproves no block: ${missing}\n`,
        });
        expect(await new NftablesAdapter(spaces.nft).provision()).toBeNull();
        expect(await admin(paths, 'approve', theirs.value.id)).toMatchObject({
          code: 0,
          out: expect.stringContaining('carried out, until'),
        });
        expect(spaces.reaches(4)).toBe(false);
        const active = await admin(paths, 'active');
        expect(active.out).toContain(
          `${theirs.value.id}  firewall.block_ip ${PEER_ADDRESSES[4]} until`,
        );
        expect(active.out).toContain(`approved by ${ME} at`);
        expect(active.out).toMatch(
          /\n {2}dropped [1-9]\d* packets when the firewall was last read back\n/,
        );
        expect(await admin(paths, 'revert', theirs.value.id)).toMatchObject({
          code: 0,
          out: `${theirs.value.id}: reverted, and read back undone\n`,
        });
        expect(spaces.reaches(4)).toBe(true);
        expect((await admin(paths, 'active')).out).toStartWith('no response is in force\n');
        broker.stop();
        expect(await broker.exited).toBe(EXIT.stopped);
      } finally {
        spaces.close();
      }
    }, 30_000);
  },
);

describe.if(process.platform === 'linux')("the daemon's approval mode, with the broker", () => {
  const rule: DaemonRule = {
    id: 'inbound',
    source: 'suricata',
    preset: 'monitor',
    cwd: '/work',
    model: 'ollama/m',
    objective: 'o',
    batch: { events: 10, seconds: 60, bytes: 65_536 },
    dedupSeconds: 0,
    timeoutMs: 60_000,
    maxTokens: 10_000,
    vm: false,
    response: {
      mode: 'approval',
      actions: {
        'firewall.block_ip': {
          maxSeconds: 1800,
          minSourceSeverity: 'high',
          maxEventAgeSeconds: 300,
        },
      },
    },
  };

  const attested = (signed: { payload: string; keyId: string; signature: string }): Attestation => {
    const claims = readClaims(Buffer.from(signed.payload, 'base64url'));
    if (!claims.ok) throw new Error(claims.error);
    return {
      payload: signed.payload,
      keyId: signed.keyId,
      signature: signed.signature,
      claims: claims.value,
    };
  };

  test('takes the request of an attestation its producer signed, refuses a forged one, and fails without the broker', async () => {
    const paths = layout();
    const broker = await start(paths, 'client');
    const written: ResponseRecord[] = [];
    let wrote: () => void = () => {};
    const stage = new ResponseStage(
      {
        asset: 'vm01',
        write: (record) => {
          written.push(record);
          wrote();
        },
        broker: new BrokerClient(paths.clientSocket, { retryMs: 10 }),
      },
      300_000,
    );
    const decide = async (attestation: Attestation): Promise<ResponseRecord> => {
      const next = new Promise<void>((resolve) => {
        wrote = resolve;
      });
      const proposal = {
        action: 'firewall.block_ip' as const,
        finding: 1,
        address: '203.0.113.77',
        seconds: 900,
        reason: 'Path traversal from this address.',
      };
      expect(
        stage.propose(proposal, { session: '1a2b3c4d5e6f', rule, attested: [attestation] }),
      ).toBeNull();
      await next;
      return written.at(-1) as ResponseRecord;
    };
    const now = () => new Date().toISOString();
    expect(await decide(attested(evidence({ observedAt: now() })))).toMatchObject({
      decision: 'pending',
      broker: { state: 'pending' },
    });
    // The daemon holds no producer's key: a forgery it cannot tell is the broker's to refuse.
    const forged = evidence({ observedAt: now(), flow: '2' }, stranger.privateKey);
    expect(await decide(attested(forged))).toMatchObject({
      decision: 'failed',
      broker: { state: 'refused', refusal: 'signature' },
    });
    broker.stop();
    await broker.exited;
    expect(await decide(attested(evidence({ observedAt: now(), flow: '3' })))).toMatchObject({
      decision: 'failed',
      broker: { error: expect.stringContaining('cannot be reached') },
    });
  });

  // A run of the daemon's stage, keeping the requests it follows in `followFile`.
  const daemonRun = async (paths: BrokerPaths, followFile: string) => {
    const written: ResponseRecord[] = [];
    const told: string[] = [];
    const follow = await keptFollow(followFile, { tell: (problem) => told.push(problem) });
    const stage = new ResponseStage(
      {
        asset: 'vm01',
        write: (record) => written.push(record),
        broker: new BrokerClient(paths.clientSocket, { retryMs: 10 }),
        follow: { restored: follow.restored, keep: follow.keep },
      },
      300_000,
    );
    return { written, told, follow, stage };
  };
  const proposal = {
    action: 'firewall.block_ip' as const,
    finding: 1,
    address: '203.0.113.77',
    seconds: 900,
    reason: 'Path traversal from this address.',
  };

  test('follows a request across a restart of the daemon, by the follow file it keeps', async () => {
    const paths = layout();
    let broker = await start(paths, 'client');
    const followFile = join(paths.state, '..', 'follow.json');
    const first = await daemonRun(paths, followFile);
    first.stage.propose(proposal, {
      session: '1a2b3c4d5e6f',
      rule,
      attested: [attested(evidence({ observedAt: new Date().toISOString() }))],
    });
    for (let tries = 0; first.written.length === 0 && tries < 100; tries += 1) await Bun.sleep(20);
    const id = first.written[0]?.id as string;
    expect(first.written[0]).toMatchObject({ decision: 'pending' });
    await first.follow.close(1_000);
    expect(JSON.parse(readFileSync(followFile, 'utf8')).requests).toEqual([
      expect.objectContaining({ id, lastState: 'pending', recorded: true }),
    ]);
    // While the daemon is down, an administrator approved it, as root, whom this user cannot be:
    // written as the broker would.
    broker.stop();
    await broker.exited;
    const journal = Journal.open(join(paths.state, 'journal.jsonl')).journal;
    const endsAt = Date.now() + 900_000;
    journal.append({ type: 'approved', id, by: { uid: 0, user: 'root' }, endsAt }, Date.now());
    journal.append({ type: 'applied', id }, Date.now());
    journal.close();
    broker = await start(paths, 'client');
    const second = await daemonRun(paths, followFile);
    await second.stage.follow();
    expect(second.written).toEqual([
      expect.objectContaining({
        id,
        decision: 'outcome',
        broker: { state: 'applied', endsAt: new Date(endsAt).toISOString() },
        rationale: proposal.reason,
        evidence: expect.objectContaining({ issuer: 'suricata-vm01', keyId: 'suricata-2026-12' }),
      }),
    ]);
    await second.follow.close(1_000);
    expect(JSON.parse(readFileSync(followFile, 'utf8')).requests).toEqual([
      expect.objectContaining({ id, lastState: 'applied' }),
    ]);
    expect([...first.told, ...second.told]).toEqual([]);
    broker.stop();
    await broker.exited;
  });

  test('records a request the broker took whose answer the daemon stopped before', async () => {
    const paths = layout();
    const broker = await start(paths, 'client');
    const followFile = join(paths.state, '..', 'follow.json');
    // Kept, and sent: the daemon stopped before the answer came.
    const asked = request({}, evidence({ observedAt: new Date().toISOString() }));
    const taken = await new Promise((resolve) =>
      new BrokerClient(paths.clientSocket).submit(asked.id as string, asked, resolve),
    );
    expect(taken).toMatchObject({ state: 'pending' });
    const fields = {
      id: asked.id as string,
      session: asked.session as string,
      rule: asked.rule as string,
      action: 'firewall.block_ip' as const,
      address: asked.address as string,
      seconds: asked.seconds as number,
      finding: asked.finding as number,
      rationale: asked.rationale as string,
    };
    const never = { ...fields, id: '0b0e3c1e-8f6a-4c1e-9a43-2a9b1f6f0c11' };
    await writeFollowFile(followFile, [
      { request: fields, state: null, recorded: false, until: Date.now() + 60_000 },
      { request: never, state: null, recorded: false, until: Date.now() - 1 },
    ]);
    const run = await daemonRun(paths, followFile);
    await run.stage.follow();
    expect(run.written).toEqual([
      expect.objectContaining({
        ...fields,
        decision: 'pending',
        broker: expect.objectContaining({ state: 'pending' }),
      }),
      expect.objectContaining({
        ...never,
        decision: 'failed',
        broker: {
          error:
            'the daemon stopped before the broker answered, and the broker does not hold the request',
        },
      }),
    ]);
    await run.follow.close(1_000);
    expect(JSON.parse(readFileSync(followFile, 'utf8')).requests).toEqual([
      expect.objectContaining({ id: fields.id, lastState: 'pending', recorded: true }),
    ]);
    broker.stop();
    await broker.exited;
  });

  test('follows a request the broker took to what an administrator decided, across a restart of the broker', async () => {
    const paths = layout();
    let broker = await start(paths, 'client');
    const written: ResponseRecord[] = [];
    const stage = new ResponseStage(
      {
        asset: 'vm01',
        write: (record) => written.push(record),
        broker: new BrokerClient(paths.clientSocket, { retryMs: 10 }),
      },
      300_000,
    );
    const proposal = {
      action: 'firewall.block_ip' as const,
      finding: 1,
      address: '203.0.113.77',
      seconds: 900,
      reason: 'Path traversal from this address.',
    };
    stage.propose(proposal, {
      session: '1a2b3c4d5e6f',
      rule,
      attested: [attested(evidence({ observedAt: new Date().toISOString() }))],
    });
    for (let tries = 0; written.length === 0 && tries < 100; tries += 1) await Bun.sleep(20);
    const id = written[0]?.id as string;
    expect(written[0]).toMatchObject({ decision: 'pending' });
    // Nothing changed: nothing is recorded.
    await stage.follow();
    expect(written).toHaveLength(1);
    // An administrator approved it, as root, whom this user cannot be: written as the broker would.
    broker.stop();
    await broker.exited;
    const journal = Journal.open(join(paths.state, 'journal.jsonl')).journal;
    const endsAt = Date.now() + 900_000;
    journal.append({ type: 'approved', id, by: { uid: 0, user: 'root' }, endsAt }, Date.now());
    journal.append({ type: 'applied', id }, Date.now());
    journal.close();
    broker = await start(paths, 'client');
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      id,
      decision: 'outcome',
      broker: { state: 'applied', endsAt: new Date(endsAt).toISOString() },
    });
    expect(stage.stats()).toMatchObject({ outcomes: 1, following: 1 });
    broker.stop();
    await broker.exited;
    // The journal moved aside, a broker on a new one does not know the request, and takes no
    // request in its place.
    renameSync(join(paths.state, 'journal.jsonl'), join(paths.state, 'journal.old'));
    broker = await start(paths, 'client');
    await stage.follow();
    expect(written.at(-1)).toMatchObject({
      id,
      decision: 'outcome',
      broker: { state: 'refused', refusal: 'not-known' },
    });
    expect(stage.stats()).toMatchObject({ outcomes: 2, following: 0 });
    expect(
      readFileSync(join(paths.state, 'journal.jsonl'), 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line).type),
    ).toEqual(['opened']);
    broker.stop();
    await broker.exited;
  });
});
