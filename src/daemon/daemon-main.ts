import { fstatSync } from 'node:fs';
import { resolve } from 'node:path';
import packageJson from '../../package.json' with { type: 'json' };
import { errorMessage } from '../errors.ts';
import { LineSplitter } from '../sandbox/lines.ts';
import { COMPILED, nullrivetCommand } from '../sandbox/worker-command.ts';
import { executableVersion } from '../update/release.ts';
import { type KeptBudget, keptBudget, WRITE_MS } from './budget-file.ts';
import { Canaries } from './canary.ts';
import {
  type DaemonConfig,
  type DaemonTelemetry,
  daemonSecrets,
  engagementChanged,
  exposureProblem,
  loadConfig,
  mcpChanged,
} from './config.ts';
import { type Batch, MAX_EVENT_LINE_BYTES } from './events.ts';
import { ExecutableWatch, verifiedWhileUsable } from './executable.ts';
import { BEAT_ATTEMPT_MS, Heartbeat, heartbeatStatus, sendSignal } from './heartbeat.ts';
import { Notifier, testChannels } from './notifier.ts';
import { RecordOutput } from './output.ts';
import {
  DEFAULT_TIMING,
  evidenceVerifier,
  type SessionRecord,
  StalledChecks,
  startSession,
} from './session.ts';
import { EventSocket } from './socket.ts';
import { type OutputRecord, Supervisor } from './supervisor.ts';
import { Telemetry } from './telemetry.ts';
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
// How long the budget file's last writes are given at the end: as long as one write is.
const BUDGET_CLOSE_MS = WRITE_MS;
// How long the last exports of the metrics and the traces are given at the end, together, once the
// notifications are sent: a receiver that does not answer holds the stop back no longer.
const TELEMETRY_CLOSE_MS = 2_000;

const USAGE = `usage: ${DAEMON_USAGE}`;

const telemetryText = (telemetry: DaemonTelemetry): string => {
  const signals = [
    ...(telemetry.metrics === undefined
      ? []
      : [`metrics exported every ${telemetry.metrics.intervalMs / 1000} s`]),
    ...(telemetry.traces === undefined
      ? []
      : [`traces of ${Math.round(telemetry.traces.sampleRate * 1000) / 10}% of the sessions`]),
  ];
  return `${signals.join(' and ')} over ${telemetry.protocol}`;
};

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
  if (options.includes('--check')) {
    const telemetry = config.telemetry === undefined ? '' : `, ${telemetryText(config.telemetry)}`;
    process.stdout.write(
      `the configuration ${config.path} is valid: ${config.rules.length} rule(s), ${config.notifications?.channels.length ?? 0} notification channel(s)${telemetry}\n`,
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
    config.rules.every((rule) => rule.everyMs === undefined)
  ) {
    process.stderr.write(
      'error: the daemon has no input: stdin is a terminal or /dev/null, and the configuration has no socket and no rule with every\n',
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
  // Taken before any input opens: without a handler, a signal ends the process at once, so one sent
  // as the daemon starts, as by a service manager stopping it then, would leave neither its last
  // records nor its socket cleaned up. A first signal stops the daemon once it has started.
  let endSessions = (): void => {};
  const onSignal = (name: NodeJS.Signals): void => {
    signals += 1;
    if (signals === 1) {
      stopping(`signal ${name}`);
      return;
    }
    endSessions();
    process.exit(EXIT.failure);
  };
  for (const name of ['SIGINT', 'SIGTERM'] as const) process.on(name, () => onSignal(name));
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
  // SIGHUP, which a log rotation sends once it has moved the records file, opens the file again:
  // the next records go to a new one at its path.
  process.on('SIGHUP', () => output.reopen());

  const secrets = daemonSecrets(config, process.env);
  // Started once the daemon has started; null without telemetry.
  let telemetry: Telemetry | null = null;
  const notifications = config.notifications;
  const notifier =
    notifications === undefined
      ? null
      : new Notifier({
          config: { ...config, notifications },
          // A failed notification goes to the records only, never to a channel.
          write: (record) => output.write(record),
          secrets,
          watch: {
            made: (notification, batch) => telemetry?.made(notification, batch),
            taken: (channel, notification, held) => telemetry?.taken(channel, notification, held),
          },
        });
  const record = (written: OutputRecord, batch?: Batch): void => {
    output.write(written);
    // Before the telemetry ends the session's trace: its notifications are spans of the trace.
    notifier?.observe(written, batch);
    if (written.type === 'session') {
      telemetry?.sessionEnded(written as unknown as SessionRecord, batch);
    }
  };
  // From source, the tasks run the sources, which an update does not replace.
  const executable = COMPILED
    ? new ExecutableWatch(
        process.execPath,
        '/proc/self/exe',
        packageJson.version,
        executableVersion,
        record,
      )
    : null;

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
  let socket: EventSocket | null = null;
  // The inputs that closed while the daemon ran: the events they brought reach it no more.
  const closedInputs: string[] = [];
  const heartbeat =
    config.heartbeat === undefined
      ? null
      : new Heartbeat({
          heartbeat: config.heartbeat,
          status: () =>
            heartbeatStatus(
              packageJson.version,
              supervisor,
              notifier,
              closedInputs,
              kept?.unsaved() ?? null,
            ),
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
  const stalled = new StalledChecks();
  const supervisor = new Supervisor({
    config,
    ...(kept === null ? {} : { budget: kept.budget, persist: kept.persist }),
    start: (batch) => {
      const steps = telemetry?.sessionStarted(batch) ?? null;
      return startSession(batch, {
        command: nullrivetCommand,
        env: process.env,
        // The executable is looked at last: the task is started from it next, with nothing
        // awaited in between.
        check: async (rule) =>
          (await engagementChanged(rule)) ??
          (await mcpChanged(rule, process.env)) ??
          (await exposureProblem(rule, config, process.env)) ??
          (await executable?.problem()) ??
          null,
        stalled,
        verify: verifiedWhileUsable(executable, evidenceVerifier(nullrivetCommand, process.env)),
        ...(steps === null ? {} : { steps }),
      });
    },
    write: record,
    fault,
    stalledChecks: () => stalled.rules(),
    ...(notifier === null ? {} : { notificationStats: () => notifier.stats() }),
    ...(config.socket === undefined
      ? {}
      : { inputStats: () => ({ socket: socket?.stats() ?? null }) }),
    ...(heartbeat === null ? {} : { heartbeatStats: () => ({ ...heartbeat.stats }) }),
    ...(canaries === null
      ? {}
      : {
          canary: (event, data) => canaries.receive(event, data),
          canaryStats: () => ({ ...canaries.stats() }),
        }),
    ...(config.telemetry === undefined
      ? {}
      : {
          telemetryStats: () => (telemetry === null ? {} : { ...telemetry.stats }),
        }),
  });
  endSessions = () => supervisor.kill();

  // An event that throws must not take the rest of its chunk with it.
  const onLine = (line: string): void => {
    try {
      supervisor.event(line);
    } catch (error) {
      process.stderr.write(`error: an event could not be handled: ${errorMessage(error)}\n`);
    }
  };
  if (config.socket !== undefined) {
    try {
      socket = await EventSocket.open(config.socket, {
        line: onLine,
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
  // The inputs still open; once none is, the batches still open run, and the daemon ends once
  // they did, unless a rule runs every so often.
  const inputs = new Set<string>([
    ...(stdinIsInput ? ['stdin'] : []),
    ...(socket === null ? [] : ['socket']),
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
  if (config.telemetry !== undefined) {
    telemetry = await Telemetry.start({
      config: { ...config, telemetry: config.telemetry },
      version: packageJson.version,
      snapshot: () => ({
        counts: supervisor.counts(),
        health: supervisor.health(),
        ...(notifier === null ? {} : { notifications: notifier.stats().channels }),
        ...(heartbeat === null ? {} : { heartbeat: { ...heartbeat.stats } }),
        ...(canaries === null ? {} : { canaries: canaries.stats() }),
        ...(socket === null ? {} : { socket: socket.stats() }),
      }),
      // The telemetry's failures go to the records only: never to a channel, nor to the telemetry.
      write: (written) => output.write(written),
      secrets,
    });
  }
  if (inputs.size === 0) supervisor.closeInput();
  let ticks = 0;
  const ticker = setInterval(() => {
    // A replaced executable is told within a minute, without waiting for a task to start.
    ticks += 1;
    if (ticks % 60 === 0) void executable?.problem();
    supervisor.tick();
    notifier?.tick();
    heartbeat?.tick();
  }, 1000);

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
  // The sessions are drained whatever became of the socket.
  try {
    socket?.close();
  } catch (error) {
    socketFailed = errorMessage(error);
    process.stderr.write(
      `error: the socket ${config.socket} could not be closed: ${socketFailed}\n`,
    );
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
  clearInterval(ticker);
  const dropped = supervisor.pendingDropped();
  if (dropped !== null) record(dropped);
  // The budget's last writes end, or are given up, while the notifications are sent: the lock is
  // let go only once no write runs, so a daemon started meanwhile cannot take the file before.
  await Promise.all([
    notifier?.drain(NOTIFY_DRAIN_MS),
    canariesDrained,
    kept?.close(BUDGET_CLOSE_MS),
  ]);
  // After the notifications, so that the last export counts them, and before the statistics, so
  // that they count it.
  await telemetry?.shutdown(TELEMETRY_CLOSE_MS);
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
