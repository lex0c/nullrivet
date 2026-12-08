import { fstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import packageJson from '../../package.json' with { type: 'json' };
import { errorMessage } from '../errors.ts';
import { peerCredentialsProblem } from '../peer-credentials.ts';
import { processReader, systemctlReader } from '../response/unit-state.ts';
import { LineSplitter } from '../sandbox/lines.ts';
import { nullrivetCommand } from '../sandbox/worker-command.ts';
import { type KeptBudget, keptBudget } from './budget-file.ts';
import { Canaries } from './canary.ts';
import {
  attestationDirectoryProblem,
  type DaemonConfig,
  daemonSecrets,
  engagementChanged,
  exposureProblem,
  loadConfig,
  mcpChanged,
} from './config.ts';
import { type Batch, type EventOrigin, MAX_EVENT_LINE_BYTES } from './events.ts';
import { type KeptFollow, keptFollow } from './follow-file.ts';
import { BEAT_ATTEMPT_MS, Heartbeat, heartbeatStatus, sendSignal } from './heartbeat.ts';
import { WRITE_MS } from './kept-file.ts';
import { Notifier, testChannels } from './notifier.ts';
import { RecordOutput } from './output.ts';
import { FOLLOW_MS, ResponseStage } from './response.ts';
import { BrokerClient } from './response-client.ts';
import { DEFAULT_TIMING, evidenceVerifier, StalledChecks, startSession } from './session.ts';
import { EventSocket } from './socket.ts';
import { type OutputRecord, Supervisor } from './supervisor.ts';
import { DAEMON_USAGE } from './usage.ts';

// `nullrivet --daemon <config.json> [--check | --test-notifications]`: runs a session for the
// events read on stdin and on the configuration's socket, one NDJSON line each, and for its
// periodic rules, as the configuration says, notifies its channels, sends its heartbeat, and
// passes its canaries on to their checks.
// It is a separate entry point because the CLI's handlers end the process at once on SIGTERM,
// while the daemon drains: it stops taking events and ends its sessions by their own steps, so
// each closes its sandbox and its evidence log.

const EXIT = { drained: 0, failure: 1, usage: 2 } as const;
// How long a drain waits for the sessions it cancelled: longer than the time a cancelled session is
// given to end.
const DRAIN_MS = DEFAULT_TIMING.cancelMs + 5_000;
// How long, after a late drain sent SIGKILL, the records of those sessions are waited for.
const KILL_WAIT_MS = 10_000;
// How long the notifications still waiting at the end, and the canaries' posts under way, are given
// to be sent.
const NOTIFY_DRAIN_MS = 10_000;
// How long the requests to the response broker still waiting at the end are given to be answered.
const BROKER_DRAIN_MS = 10_000;
// How long the last writes of the budget and follow files are given at the end: as long as one
// write is.
const KEPT_CLOSE_MS = WRITE_MS;

const USAGE = `usage: ${DAEMON_USAGE}`;

const outcomeOf = (error: string | null): string =>
  error === null ? 'delivered' : `not delivered: ${error}`;

// Sends a test notification to every channel and a test beat to the heartbeat's check, and exits
// with 1 when one was not delivered.
const testNotifications = async (config: DaemonConfig): Promise<number> => {
  const { notifications, heartbeat } = config;
  if (notifications === undefined && heartbeat === undefined) {
    process.stderr.write(
      'error: the configuration has no notification channels and no heartbeat\n',
    );
    return EXIT.usage;
  }
  const secrets = daemonSecrets(config, process.env);
  const beat =
    heartbeat === undefined
      ? Promise.resolve(undefined)
      : sendSignal(
          heartbeat,
          'heartbeat',
          { test: true, version: packageJson.version },
          AbortSignal.timeout(BEAT_ATTEMPT_MS),
          { secrets },
        );
  const results =
    notifications === undefined ? [] : await testChannels({ ...config, notifications }, secrets);
  for (const { channel, error } of results) {
    process.stdout.write(`channel ${channel.id} (${channel.type}): ${outcomeOf(error)}\n`);
  }
  const beatError = (await beat) ?? null;
  if (heartbeat !== undefined) process.stdout.write(`heartbeat: ${outcomeOf(beatError)}\n`);
  return results.every((result) => result.error === null) && beatError === null
    ? EXIT.drained
    : EXIT.failure;
};

const tellFault = (error: unknown): void => {
  const told = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`error: an internal error of the daemon: ${told}\n`);
};

const run = async (args: readonly string[]): Promise<number> => {
  const [path, ...options] = args;
  if (
    path === undefined ||
    path.startsWith('-') ||
    options.length > 1 ||
    options.some((option) => option !== '--check' && option !== '--test-notifications')
  ) {
    process.stderr.write(`${USAGE}\n`);
    return EXIT.usage;
  }
  // Every rule runs in a preset, and every preset in a sandbox, which needs Linux; so does the check
  // of what a sandbox would expose, which reads the mount table.
  if (process.platform !== 'linux') {
    process.stderr.write(
      'error: the daemon runs on Linux only: its tasks run in sandboxes, which need Linux, where they use Bubblewrap\n',
    );
    return EXIT.usage;
  }
  // The sandboxes need an unprivileged user, and a daemon of root would hold every file of the host.
  if (process.getuid?.() === 0) {
    process.stderr.write(
      'error: the daemon does not run as root; run it as a user without privileges\n',
    );
    return EXIT.usage;
  }
  const loaded = await loadConfig(resolve(path));
  if (!loaded.ok) {
    process.stderr.write(`error: ${loaded.error}\n`);
    return EXIT.usage;
  }
  const config = loaded.value;
  // A service manager starts the daemon again after each failure, seventeen times an hour with the
  // unit's delays, and each start would begin an hourly budget kept in memory again. systemd sets
  // INVOCATION_ID for every process of a service. Exit code 2 is one the unit does not restart.
  if (
    (process.env.INVOCATION_ID ?? '') !== '' &&
    config.budget.file === undefined &&
    !options.includes('--test-notifications')
  ) {
    process.stderr.write(
      `error: the daemon configuration ${config.path}: budget.file: is required when systemd runs the daemon, which INVOCATION_ID says: each restart would otherwise begin the hourly budget again\n`,
    );
    return EXIT.usage;
  }
  // The producers of the attestation socket are told apart by their peer credentials alone: a
  // runtime that cannot read them stops the daemon here, and --check, not at the first producer.
  if (config.response !== undefined) {
    const problem = await peerCredentialsProblem(dirname(config.response.attestations.socket));
    if (problem !== null) {
      process.stderr.write(
        `error: the attestation socket cannot tell its producers apart: ${problem}\n`,
      );
      return EXIT.usage;
    }
  }
  if (options.includes('--check')) {
    process.stdout.write(
      `the configuration ${config.path} is valid: ${config.rules.length} rule(s), ${config.notifications?.channels.length ?? 0} notification channel(s)\n`,
    );
    return EXIT.drained;
  }
  if (options.includes('--test-notifications')) return testNotifications(config);

  // stdin is an input unless it is a terminal, or the /dev/null a unit gives: a character device.
  let stdinIsInput = false;
  try {
    stdinIsInput = !fstatSync(0).isCharacterDevice();
  } catch {
    stdinIsInput = false;
  }
  if (
    !stdinIsInput &&
    config.socket === undefined &&
    config.response === undefined &&
    config.rules.every((rule) => rule.everyMs === undefined)
  ) {
    process.stderr.write(
      'error: the daemon has no input: stdin is a terminal or /dev/null, and the configuration has no socket, no attestation socket and no rule with every\n',
    );
    return EXIT.usage;
  }

  // What stops the daemon: a signal, or records it cannot write, which may fail at the first one.
  let stopping: (why: string) => void = () => {};
  const stopped = new Promise<string>((resolveStop) => {
    stopping = resolveStop;
  });
  let outputFailed: string | null = null;
  let socketFailed: string | null = null;
  // The first signal drains; a second one ends the sessions at once.
  let signals = 0;
  // A fault of the daemon, an exception nothing else handled: the daemon stops as the first signal
  // stops it, ending its sessions by their steps and writing its last records, and exits with 1.
  // Ending at once, as the runtime does by default, would leave neither. The next signal is the
  // second.
  let faulted = false;
  const fault = (error: unknown): void => {
    tellFault(error);
    faulted = true;
    signals = Math.max(signals, 1);
    stopping('internal error');
  };
  process.on('uncaughtException', fault);
  process.on('unhandledRejection', fault);
  let output: RecordOutput;
  try {
    output = RecordOutput.open(config.output, (why) => {
      outputFailed = why;
      process.stderr.write(`error: the daemon's records cannot be written: ${why}\n`);
      stopping('output failed');
    });
  } catch (error) {
    process.stderr.write(`error: ${errorMessage(error)}\n`);
    return EXIT.failure;
  }

  const secrets = daemonSecrets(config, process.env);
  const notifications = config.notifications;
  const notifier =
    notifications === undefined
      ? null
      : new Notifier({
          config: { ...config, notifications },
          // A failed notification goes to the records only, never to a channel.
          write: (record) => output.write(record),
          secrets,
        });
  const record = (written: OutputRecord, batch?: Batch): void => {
    output.write(written);
    notifier?.observe(written, batch);
  };

  let kept: KeptBudget | null = null;
  if (config.budget.file !== undefined) {
    try {
      kept = await keptBudget(config.budget, config.budget.file, {
        tell: (problem) => process.stderr.write(`error: ${problem}\n`),
      });
    } catch (error) {
      process.stderr.write(`error: ${errorMessage(error)}\n`);
      output.close();
      return EXIT.failure;
    }
  }
  let follow: KeptFollow | null = null;
  const followFile = config.response?.broker?.followFile;
  if (followFile !== undefined) {
    try {
      follow = await keptFollow(followFile, {
        tell: (problem) => process.stderr.write(`error: ${problem}\n`),
      });
    } catch (error) {
      process.stderr.write(`error: ${errorMessage(error)}\n`);
      output.close();
      return EXIT.failure;
    }
  }
  let socket: EventSocket | null = null;
  let attestationSocket: EventSocket | null = null;
  // The inputs that closed while the daemon ran: the events they brought reach it no more.
  const closedInputs: string[] = [];
  const heartbeat =
    config.heartbeat === undefined
      ? null
      : new Heartbeat({
          heartbeat: config.heartbeat,
          status: () =>
            heartbeatStatus(packageJson.version, supervisor, notifier, closedInputs, [
              kept?.unsaved() ?? null,
              follow?.unsaved() ?? null,
            ]),
          // A beat withheld or failed goes to the records only, never to a channel.
          write: (record) => output.write(record),
          secrets,
        });
  const canaries =
    config.canaries === undefined
      ? null
      : new Canaries({
          canaries: config.canaries,
          // Records of the canaries go to the records only, never to a channel.
          write: (record) => output.write(record),
          secrets,
        });
  // The response broker the rules of the approval mode ask; the daemon itself carries nothing out.
  const broker =
    config.response?.broker === undefined ? null : new BrokerClient(config.response.broker.socket);
  // The proposals of the rules with responses, checked and recorded, and in the approval mode sent
  // to the broker.
  const stage =
    config.response === undefined
      ? null
      : new ResponseStage(
          {
            asset: config.response.asset,
            write: (written) => record(written),
            ...(broker === null ? {} : { broker }),
            readUnit: systemctlReader(),
            readProcess: processReader(),
            ...(follow === null
              ? {}
              : {
                  follow: { restored: follow.restored, keep: follow.keep },
                  recordsKept: () => output.sync() === null,
                }),
          },
          Math.max(
            0,
            ...config.rules.flatMap((rule) =>
              Object.values(rule.response?.actions ?? {}).map(
                (limits) => limits.maxEventAgeSeconds * 1000,
              ),
            ),
          ),
        );
  const stalled = new StalledChecks();
  const supervisor = new Supervisor({
    config,
    ...(kept === null ? {} : { budget: kept.budget, persist: kept.persist }),
    start: (batch) =>
      startSession(batch, {
        command: nullrivetCommand,
        env: process.env,
        check: async (rule) =>
          (await engagementChanged(rule)) ??
          (await mcpChanged(rule, process.env)) ??
          (await exposureProblem(rule, config, process.env)),
        stalled,
        verify: evidenceVerifier(nullrivetCommand, process.env),
        ...(stage === null
          ? {}
          : { respond: (proposal, context) => stage.propose(proposal, context) }),
      }),
    write: record,
    fault,
    stalledChecks: () => stalled.rules(),
    ...(notifier === null ? {} : { notificationStats: () => notifier.stats() }),
    ...(config.socket === undefined && config.response === undefined
      ? {}
      : {
          inputStats: () => ({
            ...(config.socket === undefined ? {} : { socket: socket?.stats() ?? null }),
            ...(config.response === undefined
              ? {}
              : { attestations: attestationSocket?.stats() ?? null }),
          }),
        }),
    ...(heartbeat === null ? {} : { heartbeatStats: () => ({ ...heartbeat.stats }) }),
    ...(stage === null
      ? {}
      : {
          responseStats: () => ({
            ...stage.stats(),
            ...(broker === null ? {} : { broker: broker.stats() }),
          }),
        }),
    ...(canaries === null
      ? {}
      : {
          canary: (event, data) => canaries.receive(event, data),
          canaryStats: () => ({ ...canaries.stats() }),
        }),
  });

  // An event that throws must not take the rest of its chunk with it.
  const onLine = (line: string, origin: EventOrigin = null): void => {
    try {
      supervisor.event(line, origin);
    } catch (error) {
      process.stderr.write(`error: an event could not be handled: ${errorMessage(error)}\n`);
    }
  };
  if (config.socket !== undefined) {
    try {
      socket = await EventSocket.open(config.socket, {
        line: (line) => onLine(line),
        invalidLine: () => supervisor.invalidLine(),
        failed: (why) => {
          socketFailed = why;
          process.stderr.write(`error: the socket ${config.socket} failed: ${why}\n`);
          stopping('socket failed');
        },
      });
    } catch (error) {
      process.stderr.write(
        `error: the socket ${config.socket} cannot be opened: ${errorMessage(error)}\n`,
      );
      output.close();
      return EXIT.failure;
    }
  }
  const attestations = config.response?.attestations;
  if (attestations !== undefined) {
    const producers = new Map(
      attestations.producers.map((producer) => [producer.uid, new Set(producer.sources)]),
    );
    try {
      attestationSocket = await EventSocket.open(
        attestations.socket,
        {
          line: (line, peer) => {
            // The socket took the connection from an authorized producer only.
            const sources = peer === null ? undefined : producers.get(peer.uid);
            if (peer === null || sources === undefined) {
              supervisor.invalidLine();
              return;
            }
            onLine(line, { producer: { uid: peer.uid, sources } });
          },
          invalidLine: () => supervisor.invalidLine(),
          failed: (why) => {
            socketFailed = why;
            process.stderr.write(`error: the socket ${attestations.socket} failed: ${why}\n`);
            stopping('socket failed');
          },
        },
        {},
        {
          directoryProblem: attestationDirectoryProblem,
          authorize: (peer) => producers.has(peer.uid),
        },
      );
    } catch (error) {
      process.stderr.write(
        `error: the socket ${attestations.socket} cannot be opened: ${errorMessage(error)}\n`,
      );
      socket?.close();
      output.close();
      return EXIT.failure;
    }
  }
  // The inputs still open; once none is, the batches still open run, and the daemon ends once
  // they did, unless a rule runs every so often.
  const inputs = new Set<string>([
    ...(stdinIsInput ? ['stdin'] : []),
    ...(socket === null ? [] : ['socket']),
    ...(attestationSocket === null ? [] : ['attestations']),
  ]);
  const closeInput = (name: string): void => {
    if (!inputs.delete(name)) return;
    closedInputs.push(name);
    record({ type: 'input.closed', input: name });
    if (inputs.size === 0) supervisor.closeInput();
  };
  record({
    type: 'daemon.started',
    version: packageJson.version,
    pid: process.pid,
    config: config.path,
    rules: config.rules.map((rule) => rule.id),
    inputs: [...inputs],
  });
  if (inputs.size === 0) supervisor.closeInput();
  const ticker = setInterval(() => {
    supervisor.tick();
    notifier?.tick();
    heartbeat?.tick();
  }, 1000);
  // What became of the requests the broker took: carried out, not known, failed, lost or reverted.
  const following =
    stage === null || broker === null
      ? null
      : setInterval(() => {
          stage.follow().catch(fault);
        }, FOLLOW_MS);
  // The requests a previous run followed are asked at once: what became of them while the daemon
  // was down is recorded, the last state of each, not every one it went through.
  if (following !== null && follow !== null && follow.restored.length > 0) {
    stage?.follow().catch(fault);
  }

  const onSignal = (name: NodeJS.Signals): void => {
    signals += 1;
    if (signals === 1) {
      stopping(`signal ${name}`);
      return;
    }
    supervisor.kill();
    process.exit(EXIT.failure);
  };
  for (const name of ['SIGINT', 'SIGTERM'] as const) process.on(name, () => onSignal(name));
  // SIGHUP, which a log rotation sends once it has moved the records file, opens the file again:
  // the next records go to a new one at its path.
  process.on('SIGHUP', () => output.reopen());

  if (stdinIsInput) {
    const splitter = new LineSplitter(
      MAX_EVENT_LINE_BYTES,
      onLine,
      () => supervisor.invalidLine(),
      true,
    );
    const endStdin = (): void => {
      // A last event without its line break is still an event.
      splitter.end();
      closeInput('stdin');
    };
    process.stdin.on('data', (chunk: Buffer) => splitter.push(chunk));
    process.stdin.once('end', endStdin);
    process.stdin.once('error', endStdin);
  }

  const outcome = await Promise.race([supervisor.idle.then(() => 'input closed'), stopped]);
  process.stdin.destroy();
  // The sessions are drained whatever became of the sockets.
  for (const [open, path] of [
    [socket, config.socket],
    [attestationSocket, attestations?.socket],
  ] as const) {
    try {
      open?.close();
    } catch (error) {
      socketFailed = errorMessage(error);
      process.stderr.write(`error: the socket ${path} could not be closed: ${socketFailed}\n`);
    }
  }
  record({ type: 'daemon.stopping', reason: outcome });
  heartbeat?.stop();
  // No canary is passed on from here; the posts under way are answered, or ended, while the
  // sessions drain.
  const canariesDrained = canaries?.drain(NOTIFY_DRAIN_MS);
  let drainedInTime = true;
  if (outcome !== 'input closed') {
    const drained = supervisor.stop();
    drainedInTime = await Promise.race([
      drained.then(() => true),
      new Promise<boolean>((resolveLate) => setTimeout(() => resolveLate(false), DRAIN_MS)),
    ]);
    if (!drainedInTime) {
      // Their records still come once the processes are gone, which SIGKILL makes prompt.
      supervisor.kill();
      await Promise.race([
        drained,
        new Promise((resolveKilled) => setTimeout(resolveKilled, KILL_WAIT_MS)),
      ]);
    }
  }
  // The requests of the proposals the sessions made, answered or failed, each recorded before the
  // notifications still waiting are sent.
  clearInterval(following ?? undefined);
  await stage?.sent();
  await broker?.drain(BROKER_DRAIN_MS);
  await stage?.settled();
  clearInterval(ticker);
  const dropped = supervisor.pendingDropped();
  if (dropped !== null) record(dropped);
  // The last writes of the budget and follow files end, or are given up, while the notifications
  // are sent: a lock is let go only once no write runs, so a daemon started meanwhile cannot take
  // the file before.
  await Promise.all([
    notifier?.drain(NOTIFY_DRAIN_MS),
    canariesDrained,
    kept?.close(KEPT_CLOSE_MS),
    follow?.close(KEPT_CLOSE_MS),
  ]);
  output.write(supervisor.stats());
  output.close();
  return outputFailed === null && socketFailed === null && drainedInTime && !faulted
    ? EXIT.drained
    : EXIT.failure;
};

// How long the last records may wait for stdout's reader before the daemon exits without it.
const STDOUT_END_MS = 10_000;

// A failure of run itself, past the handlers it installs, is a fault too: it reaches them as an
// exception nothing handled, after the stop they would start, and the daemon would end with 0, or
// not end. Its sessions are left to end by their own limits, as when the daemon is killed.
const code = await run(process.argv.slice(3)).catch((error: unknown) => {
  tellFault(error);
  return EXIT.failure;
});
// Ends stdout before exiting, so the last records reach a slow reader, within a time: a reader
// that takes nothing must not hold the daemon open. Records that did not reach it are records
// lost, which the exit code says.
const delivered = await Promise.race([
  new Promise<boolean>((resolveEnd) => {
    process.stdout.once('error', () => resolveEnd(false));
    process.stdout.end((error?: Error | null) => resolveEnd(error == null));
  }),
  new Promise<boolean>((resolveLate) => setTimeout(() => resolveLate(false), STDOUT_END_MS)),
]);
process.exit(delivered ? code : 1);
