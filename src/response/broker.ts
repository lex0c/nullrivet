import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '../errors.ts';
import { repeatedKey } from '../json-keys.ts';
import { peerCredentialsProblem } from '../peer-credentials.ts';
import { NOT_ONE_LINE } from '../tools/report-finding.ts';
import { groupDirectoryProblem } from '../unix-socket.ts';
import { DryRunAdapter } from './adapters/dry-run.ts';
import { type AdminAnswer, ResponseEngine } from './engine.ts';
import { readHost } from './host.ts';
import { Journal, type Party } from './journal.ts';
import { loadPolicy, type PolicyUser, type PolicyUsers } from './policy.ts';
import { readAdminCommand } from './protocol.ts';
import { type RequestLimits, RequestSocket } from './request-socket.ts';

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
}

export const BROKER_PATHS: BrokerPaths = {
  policy: '/etc/nullrivet-response/policy.json',
  state: '/var/lib/nullrivet-response',
  clientSocket: '/run/nullrivet-response/client/broker.sock',
  adminSocket: '/run/nullrivet-response/admin/admin.sock',
};

export const EXIT = { stopped: 0, failure: 1, configuration: 2 } as const;

const TICK_MS = 30_000;

export interface ServeOptions {
  paths: BrokerPaths;
  // The owner the policy file must have: root, but for the tests.
  policyOwner?: number;
  users?: PolicyUsers;
  limits?: Partial<RequestLimits>;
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
const parsed = (line: string): { ok: true; value: unknown } | { ok: false; error: string } => {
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
  const value = parsed(line);
  if (!value.ok) return { v: 1, ok: false, refusal: 'malformed', error: value.error };
  const read = readAdminCommand(value.value);
  if (!read.ok) return { v: 1, ok: false, refusal: 'malformed', error: read.error };
  const { command, id } = read.value;
  switch (command) {
    case 'status':
      return engine.status();
    case 'pending':
      return engine.pending();
    case 'approve':
      return engine.approve(admin, id as string);
    case 'deny':
      return engine.deny(admin, id as string);
    case 'stop':
      return engine.stop(admin);
    case 'resume':
      return engine.resume(admin);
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
  let engine: ResponseEngine;
  try {
    engine = new ResponseEngine({
      policy: policy.value,
      opened: Journal.open(join(paths.state, 'journal.jsonl')),
      stopPath: join(paths.state, 'stopped'),
      adapter: new DryRunAdapter(log),
      host: readHost,
      now: Date.now,
      monotonic: () => performance.now(),
      log,
    });
  } catch (error) {
    log(`error: the journal cannot be opened: ${errorMessage(error)}`);
    return EXIT.failure;
  }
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
            const value = parsed(line);
            if (!value.ok) {
              log(`refused a request of ${client.user}: ${value.error}: malformed`);
              return JSON.stringify({ v: 1, state: 'refused', refusal: 'malformed' });
            }
            return JSON.stringify(await engine.request(client, value.value));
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
    `serving ${paths.clientSocket} and ${paths.adminSocket} with the dry-run adapter: no response changes the host`,
  );
  options.ready?.();
  // Requests that lapse are written as expired, and a moved system clock is told, between the
  // operations as well.
  const ticker = setInterval(() => {
    engine.tick().catch((error) => log(`error: ${errorMessage(error)}`));
  }, TICK_MS);
  const reason = await Promise.race([options.stop, socketFailed]);
  clearInterval(ticker);
  log(`stopping: ${reason}`);
  for (const socket of sockets) {
    try {
      socket.close();
    } catch (error) {
      failed ??= errorMessage(error);
      log(`error: a socket could not be closed: ${errorMessage(error)}`);
    }
  }
  // The operation under way ends, and its outcome is written, before the journal closes.
  await engine.close();
  return failed === null ? EXIT.stopped : EXIT.failure;
};
