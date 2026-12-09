import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '../errors.ts';
import { repeatedKey } from '../json-keys.ts';
import { peerCredentialsProblem } from '../peer-credentials.ts';
import { NOT_ONE_LINE } from '../tools/report-finding.ts';
import { groupDirectoryProblem } from '../unix-socket.ts';
import type { ResponseAdapter } from './adapters/adapter.ts';
import { DryRunAdapter } from './adapters/dry-run.ts';
import { findNft, NFT_NEEDED, NftablesAdapter } from './adapters/nftables.ts';
import { type AdminAnswer, ResponseEngine } from './engine.ts';
import { EXECUTOR_SOCKET, type ExecutorClient, executorClient } from './executor/client.ts';
import { readHost } from './host.ts';
import { Journal, type Party } from './journal.ts';
import { loadPolicy, type PolicyUser, type PolicyUsers } from './policy.ts';
import { readAdminCommand } from './protocol.ts';
import { type RequestLimits, RequestSocket } from './request-socket.ts';
import {
  type ProcessReader,
  processReader,
  systemctlReader,
  type UnitReader,
} from './unit-state.ts';

// The response broker as a service: it reads its policy, rebuilds its state from its journal, and
// serves two sockets, the clients' and the administrators', each in a directory of its own whose
// group is the users that may reach it. Every connection is checked again by the uid the kernel
// gives it, against the users the policy names for that socket.

export interface BrokerPaths {
  policy: string;
  // The directory of the journal and of the emergency stop.
  state: string;
  clientSocket: string;
  adminSocket: string;
  // The executor's, which the broker connects to.
  executorSocket: string;
}

export const BROKER_PATHS: BrokerPaths = {
  policy: '/etc/nullrivet-response/policy.json',
  state: '/var/lib/nullrivet-response',
  clientSocket: '/run/nullrivet-response/client/broker.sock',
  adminSocket: '/run/nullrivet-response/admin/admin.sock',
  executorSocket: EXECUTOR_SOCKET,
};

// `held`: the broker ended itself on a stop that neither its file nor the journal could hold, which
// its unit does not restart, so that no restart ends the stop.
export const EXIT = { stopped: 0, failure: 1, configuration: 2, held: 3 } as const;

const TICK_MS = 30_000;
// How long the answers being written have to reach their connections when the broker ends itself
// on a stop, the stop's own answer among them.
const HALT_ANSWER_MS = 5_000;

export interface ServeOptions {
  paths: BrokerPaths;
  // The owner the policy file must have: root, but for the tests.
  policyOwner?: number;
  users?: PolicyUsers;
  limits?: Partial<RequestLimits>;
  // The command that runs nft, for the nftables adapter: the host's nft by default. The tests give
  // one that enters namespaces of their own.
  nft?: readonly string[];
  // The executor, the units and the processes: the host's, but for the tests.
  executor?: ExecutorClient;
  readUnit?: UnitReader;
  readProcess?: ProcessReader;
  log?: (line: string) => void;
  // Resolves when the broker is to stop: on SIGTERM or SIGINT when it runs as a unit.
  stop: Promise<string>;
  // Called once both sockets serve.
  ready?: () => void;
}

// The directory of the journal: of this user, and written by no other, so that no other user can
// put another file in the journal's place.
export const stateDirectoryProblem = (directory: string): string | null => {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(directory);
  } catch {
    return `the state directory ${directory} does not exist; make it with mode 0700, of this user`;
  }
  return !info.isDirectory()
    ? `the state directory ${directory} is not a directory`
    : info.uid !== process.getuid?.()
      ? `the state directory ${directory} belongs to another user`
      : (info.mode & 0o022) !== 0
        ? `the state directory ${directory} can be written by its group or by others; give it mode 0700`
        : null;
};

const NOT_ONE_LINE_EVERYWHERE = new RegExp(NOT_ONE_LINE.source, 'gu');

// A line of the log as one line: a refusal names what a client wrote, and a line break, a control
// or a direction override in it would show a line of the client's as one of the broker's.
export const logLine = (line: string): string =>
  line.replace(
    NOT_ONE_LINE_EVERYWHERE,
    (char) => `\\u{${(char.codePointAt(0) as number).toString(16)}}`,
  );

const partyOf = (users: readonly PolicyUser[], uid: number): Party | null => {
  const user = users.find((candidate) => candidate.uid === uid);
  return user === undefined ? null : { uid: user.uid, user: user.user };
};

// The JSON of a line, or why it is none: a field written twice is refused, since JSON.parse would
// keep one of the two without a word.
export const parseLine = (
  line: string,
): { ok: true; value: unknown } | { ok: false; error: string } => {
  try {
    const value: unknown = JSON.parse(line);
    const repeated = repeatedKey(line);
    return repeated === null
      ? { ok: true, value }
      : { ok: false, error: `the field ${JSON.stringify(repeated)} appears twice in one object` };
  } catch {
    return { ok: false, error: 'not JSON' };
  }
};

const answerAdmin = async (
  engine: ResponseEngine,
  admin: Party,
  line: string,
): Promise<AdminAnswer> => {
  const value = parseLine(line);
  if (!value.ok) return { v: 1, ok: false, refusal: 'malformed', error: value.error };
  const read = readAdminCommand(value.value);
  if (!read.ok) return { v: 1, ok: false, refusal: 'malformed', error: read.error };
  const { command, id } = read.value;
  switch (command) {
    case 'status':
      return engine.status();
    case 'pending':
      return engine.pending();
    case 'active':
      return engine.active();
    case 'approve':
      return engine.approve(admin, id as string);
    case 'deny':
      return engine.deny(admin, id as string);
    case 'revert':
      return engine.revert(admin, id as string);
    case 'reconcile':
      return engine.reconcileNow();
    case 'stop':
      return engine.stop(admin);
    case 'resume':
      return engine.resume(admin);
    case 'trip':
      return engine.trip(admin);
    case 'rearm':
      return engine.rearm(admin);
    case 'shadow':
      return engine.shadow();
  }
};

// Serves until `options.stop` resolves, and returns the exit code.
export const serve = async (options: ServeOptions): Promise<number> => {
  const sink = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const log = (line: string): void => sink(logLine(line));
  // It names the processes that connect by SO_PEERCRED, and reads the host's routes in /proc.
  if (process.platform !== 'linux') {
    log('error: the response broker runs on Linux only');
    return EXIT.configuration;
  }
  const { paths } = options;
  const policy = await loadPolicy(paths.policy, options.policyOwner ?? 0, options.users);
  if (!policy.ok) {
    log(`error: ${policy.error}`);
    return EXIT.configuration;
  }
  const stateProblem = stateDirectoryProblem(paths.state);
  if (stateProblem !== null) {
    log(`error: ${stateProblem}`);
    return EXIT.configuration;
  }
  // Every connection is authorized by its peer credentials: a runtime that cannot read them stops
  // the broker here, not at each connection it would drop. The probe's socket goes in the state
  // directory, the one directory the broker knows is its own.
  const peerProblem = await peerCredentialsProblem(paths.state);
  if (peerProblem !== null) {
    log(`error: the broker cannot tell who connects: ${peerProblem}`);
    return EXIT.configuration;
  }
  let adapter: ResponseAdapter;
  if (policy.value.adapter === 'nftables') {
    const nft = options.nft ?? findNft();
    if (nft === null) {
      log(`error: ${NFT_NEEDED}`);
      return EXIT.configuration;
    }
    adapter = new NftablesAdapter(typeof nft === 'string' ? [nft] : nft);
  } else {
    adapter = new DryRunAdapter(log);
  }
  let halt: (why: string) => void = () => {};
  const halted = new Promise<string>((resolve) => {
    halt = resolve;
  });
  let engine: ResponseEngine;
  try {
    engine = new ResponseEngine({
      policy: policy.value,
      opened: Journal.open(join(paths.state, 'journal.jsonl')),
      stopPath: join(paths.state, 'stopped'),
      adapter,
      host: readHost,
      // The dry run freezes nothing, as it blocks nothing.
      executor:
        adapter.name === 'dry-run'
          ? null
          : (options.executor ?? executorClient(paths.executorSocket)),
      readUnit: options.readUnit ?? systemctlReader(),
      readProcess: options.readProcess ?? processReader(),
      now: Date.now,
      monotonic: () => performance.now(),
      log,
      halt,
    });
  } catch (error) {
    log(`error: the journal cannot be opened: ${errorMessage(error)}`);
    return EXIT.failure;
  }
  // The firewall as the broker finds it, before it serves: what was lost or ended while it was
  // down, and what the journal does not account for.
  await engine.start();
  let failed: string | null = null;
  let failSocket: (why: string) => void = () => {};
  const socketFailed = new Promise<string>((resolve) => {
    failSocket = (why) => {
      failed = why;
      resolve(`a socket failed: ${why}`);
    };
  });
  const sockets: RequestSocket[] = [];
  try {
    sockets.push(
      await RequestSocket.open(
        paths.clientSocket,
        {
          authorize: (peer) => partyOf(policy.value.clients, peer.uid),
          answer: async (line, client) => {
            const value = parseLine(line);
            if (!value.ok) {
              log(`refused a request of ${client.user}: ${value.error}: malformed`);
              return JSON.stringify({ v: 1, state: 'refused', refusal: 'malformed' });
            }
            const asked = value.value as { type?: unknown } | null;
            return JSON.stringify(
              asked?.type === 'state'
                ? engine.state(client, value.value)
                : await engine.request(client, value.value),
            );
          },
          dropped: (why) => log(`the client socket dropped ${why}`),
          failed: failSocket,
        },
        (directory) =>
          groupDirectoryProblem(directory, "the client socket's directory", "the clients' group"),
        options.limits,
      ),
    );
    sockets.push(
      await RequestSocket.open(
        paths.adminSocket,
        {
          authorize: (peer) => partyOf(policy.value.admins, peer.uid),
          answer: async (line, admin) => JSON.stringify(await answerAdmin(engine, admin, line)),
          dropped: (why) => log(`the administration socket dropped ${why}`),
          failed: failSocket,
        },
        (directory) =>
          groupDirectoryProblem(
            directory,
            "the administration socket's directory",
            "the administrators' group",
          ),
        options.limits,
      ),
    );
  } catch (error) {
    log(`error: ${errorMessage(error)}`);
    for (const socket of sockets) socket.close();
    await engine.close();
    return EXIT.failure;
  }
  log(
    `serving ${paths.clientSocket} and ${paths.adminSocket} with the ${adapter.name} adapter${adapter.name === 'dry-run' ? ': no response changes the host' : ''}`,
  );
  options.ready?.();
  // Requests that lapse are written as expired, and a moved system clock is told, between the
  // operations as well.
  const ticker = setInterval(() => {
    engine.tick().catch((error) => log(`error: ${errorMessage(error)}`));
  }, TICK_MS);
  let held = false;
  const reason = await Promise.race([
    options.stop,
    socketFailed,
    halted.then((why) => {
      held = true;
      return why;
    }),
  ]);
  clearInterval(ticker);
  log(`stopping: ${reason}`);
  await Promise.all(
    sockets.map(async (socket) => {
      try {
        if (held) await socket.closeAnswered(HALT_ANSWER_MS);
        else socket.close();
      } catch (error) {
        failed ??= errorMessage(error);
        log(`error: a socket could not be closed: ${errorMessage(error)}`);
      }
    }),
  );
  // The operation under way ends, and its outcome is written, before the journal closes.
  await engine.close();
  return held ? EXIT.held : failed === null ? EXIT.stopped : EXIT.failure;
};
