import { readFileSync } from 'node:fs';
import { errorMessage } from '../../errors.ts';
import { peerCredentialsProblem } from '../../peer-credentials.ts';
import { groupDirectoryProblem } from '../../unix-socket.ts';
import { EXIT, logLine, parseLine, stateDirectoryProblem } from '../broker.ts';
import type { Result } from '../evidence.ts';
import type { PolicyUsers } from '../policy.ts';
import { type RequestLimits, RequestSocket } from '../request-socket.ts';
import { EXECUTOR_SOCKET } from './client.ts';
import { Executor } from './executor.ts';
import { EXECUTOR_POLICY_PATH, loadExecutorPolicy } from './policy.ts';
import { type LiveProcessReader, liveProcessReader, populatedReader } from './process.ts';
import { answerLine, readExecutorRequest } from './protocol.ts';
import { FreezeRecord, type OpenedRecord } from './record.ts';
import { findSystemd, SystemdControl, type UnitControl } from './systemd.ts';

// The executor as a service: it reads its policy, thaws from its record what may no longer hold,
// and serves one socket, in a directory whose group is the broker's, to the broker's user alone,
// by the uid the kernel gives each connection.

export interface ExecutorPaths {
  policy: string;
  // The directory of the record.
  state: string;
  socket: string;
}

export const EXECUTOR_PATHS: ExecutorPaths = {
  policy: EXECUTOR_POLICY_PATH,
  state: '/var/lib/nullrivet-response-executor',
  socket: EXECUTOR_SOCKET,
};

export interface ExecutorServeOptions {
  paths: ExecutorPaths;
  // The owner the policy file must have: root, but for the tests.
  policyOwner?: number;
  users?: PolicyUsers;
  limits?: Partial<RequestLimits>;
  // systemd, the processes and the boot: the host's, but for the tests.
  control?: UnitControl;
  readProcess?: LiveProcessReader;
  readPopulated?: (controlGroup: string) => Promise<Result<boolean>>;
  bootId?: string;
  retryMs?: number;
  log?: (line: string) => void;
  // Resolves when the executor is to stop: on SIGTERM or SIGINT when it runs as a unit.
  stop: Promise<string>;
  // Called once the socket serves.
  ready?: () => void;
}

const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';

const answer = async (executor: Executor, line: string): Promise<string> => {
  const value = parseLine(line);
  const read = value.ok ? readExecutorRequest(value.value) : value;
  if (!read.ok)
    return answerLine({ state: 'refused', refusal: 'malformed', reasons: [read.error] });
  const request = read.value;
  switch (request.type) {
    case 'freeze':
      return answerLine(await executor.freeze(request.order));
    case 'thaw':
      return answerLine(await executor.thaw(request.ids));
    case 'clear':
      return answerLine(await executor.clear());
    case 'read':
      return answerLine(await executor.read());
  }
};

export const serveExecutor = async (options: ExecutorServeOptions): Promise<number> => {
  const sink = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const log = (line: string): void => sink(logLine(line));
  if (process.platform !== 'linux') {
    log('error: the executor runs on Linux only');
    return EXIT.configuration;
  }
  // Its D-Bus policy and polkit rule are what confine it, and the order of its calls and reads
  // that it relies on is the bus's: as root, systemctl reads through systemd's own socket.
  if (options.control === undefined && process.getuid?.() === 0) {
    log('error: the executor runs as a user of its own, not as root');
    return EXIT.configuration;
  }
  const { paths } = options;
  const policy = await loadExecutorPolicy(paths.policy, options.policyOwner ?? 0, options.users);
  if (!policy.ok) {
    log(`error: ${policy.error}`);
    return EXIT.configuration;
  }
  const stateProblem = stateDirectoryProblem(paths.state);
  if (stateProblem !== null) {
    log(`error: ${stateProblem}`);
    return EXIT.configuration;
  }
  const peerProblem = await peerCredentialsProblem(paths.state);
  if (peerProblem !== null) {
    log(`error: the executor cannot tell who connects: ${peerProblem}`);
    return EXIT.configuration;
  }
  let control = options.control;
  if (control === undefined) {
    const found = findSystemd();
    if (!found.ok) {
      log(`error: ${found.error}`);
      return EXIT.configuration;
    }
    control = new SystemdControl(found.value.busctl, found.value.systemctl);
  }
  let bootId: string;
  try {
    bootId = options.bootId ?? readFileSync(BOOT_ID_PATH, 'utf8').trim();
  } catch (error) {
    log(`error: the boot id cannot be read: ${errorMessage(error)}`);
    return EXIT.failure;
  }
  let opened: OpenedRecord;
  try {
    opened = FreezeRecord.open(paths.state);
  } catch (error) {
    log(`error: the record cannot be opened: ${errorMessage(error)}`);
    return EXIT.failure;
  }
  const executor = new Executor({
    policy: policy.value,
    opened,
    control,
    readProcess: options.readProcess ?? liveProcessReader(),
    readPopulated: options.readPopulated ?? populatedReader(),
    bootId,
    now: Date.now,
    log,
    ...(options.retryMs === undefined ? {} : { retryMs: options.retryMs }),
  });
  await executor.start();
  let failed: string | null = null;
  let socketFailed: (why: string) => void = () => {};
  const failure = new Promise<string>((resolve) => {
    socketFailed = (why) => {
      failed = why;
      resolve(`the socket failed: ${why}`);
    };
  });
  let socket: RequestSocket;
  try {
    socket = await RequestSocket.open(
      paths.socket,
      {
        authorize: (peer) => (peer.uid === policy.value.broker.uid ? policy.value.broker : null),
        answer: (line) => answer(executor, line),
        dropped: (why) => log(`the socket dropped ${why}`),
        failed: socketFailed,
      },
      (directory) =>
        groupDirectoryProblem(directory, "the executor's socket directory", "the broker's group"),
      options.limits,
      'executor',
    );
  } catch (error) {
    log(`error: ${errorMessage(error)}`);
    await executor.close();
    opened.record.close();
    return EXIT.failure;
  }
  log(
    `serving ${paths.socket} to ${policy.value.broker.user}, freezing ${policy.value.units.join(', ')}, ${policy.value.maxActive} at most at once, for at most ${policy.value.maxSeconds} seconds`,
  );
  options.ready?.();
  const reason = await Promise.race([options.stop, failure]);
  log(`stopping: ${reason}`);
  socket.close();
  // The operation under way ends, and its outcome is written, before the record closes.
  await executor.close();
  opened.record.close();
  return failed === null ? EXIT.stopped : EXIT.failure;
};
