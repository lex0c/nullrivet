import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { Attestation } from '../../src/daemon/attestation.ts';
import type { DaemonRule } from '../../src/daemon/config.ts';
import { type ResponseRecord, ResponseStage } from '../../src/daemon/response.ts';
import { BrokerClient } from '../../src/daemon/response-client.ts';
import { runAdmin } from '../../src/response/admin.ts';
import { type BrokerPaths, EXIT, serve } from '../../src/response/broker.ts';
import { readClaims } from '../../src/response/evidence.ts';
import { Journal } from '../../src/response/journal.ts';
import type { PolicyUsers } from '../../src/response/policy.ts';
import { readRequest } from '../../src/response/protocol.ts';
import { evidence, policyDocument, request, stranger } from './fixtures.ts';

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

const start = async (paths: BrokerPaths, role: 'client' | 'admin') => {
  const { users, names } = usersWith(role);
  writeFileSync(paths.policy, JSON.stringify(policyDocument({}, ['1000001:1'], names)), {
    mode: 0o600,
  });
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
    expect(asAdmin.log.join('\n')).toContain(`dry run: ${address} would be blocked until`);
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
});
