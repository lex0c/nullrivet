import { resolve } from 'node:path';
import packageJson from '../../package.json' with { type: 'json' };
import { errorMessage } from '../errors.ts';
import { LineSplitter } from '../sandbox/lines.ts';
import { nullrivetCommand } from '../sandbox/worker-command.ts';
import { engagementChanged, exposureProblem, loadConfig } from './config.ts';
import { MAX_EVENT_LINE_BYTES } from './events.ts';
import { RecordOutput } from './output.ts';
import { evidenceVerifier, startSession } from './session.ts';
import { Supervisor } from './supervisor.ts';

// `nullrivet --daemon <config.json> [--check]`: runs a session for the events read on stdin, one
// NDJSON line each, as the configuration says. It is a separate entry point because the CLI's
// handlers end the process at once on SIGTERM, while the daemon drains: it stops taking events and
// ends its sessions by their own steps, so each closes its sandbox and its evidence log.

const EXIT = { drained: 0, failure: 1, usage: 2 } as const;
// How long a drain waits for the sessions it cancelled: longer than their steps of ending.
const DRAIN_MS = 60_000;
// How long, after a late drain sent SIGKILL, the records of those sessions are waited for.
const KILL_WAIT_MS = 10_000;

const USAGE = 'usage: nullrivet --daemon <config.json> [--check]';

const run = async (args: readonly string[]): Promise<number> => {
  const [path, ...options] = args;
  if (
    path === undefined ||
    path.startsWith('-') ||
    options.some((option) => option !== '--check')
  ) {
    process.stderr.write(`${USAGE}\n`);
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
  if (options.includes('--check')) {
    process.stdout.write(
      `the configuration ${config.path} is valid: ${config.rules.length} rule(s)\n`,
    );
    return EXIT.drained;
  }

  // What stops the daemon: a signal, or records it cannot write, which may fail at the first one.
  let stopping: (why: string) => void = () => {};
  const stopped = new Promise<string>((resolveStop) => {
    stopping = resolveStop;
  });
  let outputFailed: string | null = null;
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

  const supervisor = new Supervisor({
    config,
    start: (batch) =>
      startSession(batch, {
        command: nullrivetCommand,
        env: process.env,
        check: async (rule) =>
          (await engagementChanged(rule)) ?? (await exposureProblem(rule, config, process.env)),
        verify: evidenceVerifier(nullrivetCommand, process.env),
      }),
    write: (record) => output.write(record),
  });
  output.write({
    type: 'daemon.started',
    version: packageJson.version,
    pid: process.pid,
    config: config.path,
    rules: config.rules.map((rule) => rule.id),
  });
  const ticker = setInterval(() => supervisor.tick(), 1000);

  // The first signal drains; a second one ends the sessions at once.
  let signals = 0;
  const onSignal = (name: NodeJS.Signals): void => {
    signals += 1;
    if (signals === 1) {
      stopping(`signal ${name}`);
      return;
    }
    supervisor.kill();
    process.exit(EXIT.failure);
  };
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.on(name, () => onSignal(name));

  // An event that throws must not take the rest of its chunk with it.
  const onLine = (line: string): void => {
    try {
      supervisor.event(line);
    } catch (error) {
      process.stderr.write(`error: an event could not be handled: ${errorMessage(error)}\n`);
    }
  };
  const splitter = new LineSplitter(
    MAX_EVENT_LINE_BYTES,
    onLine,
    () => supervisor.invalidLine(),
    true,
  );
  const endInput = (): void => {
    // A last event without its line break is still an event.
    splitter.end();
    supervisor.closeInput();
  };
  process.stdin.on('data', (chunk: Buffer) => splitter.push(chunk));
  process.stdin.once('end', endInput);
  process.stdin.once('error', endInput);

  const outcome = await Promise.race([supervisor.idle.then(() => 'input closed'), stopped]);
  process.stdin.destroy();
  output.write({ type: 'daemon.stopping', reason: outcome });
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
  if (dropped !== null) output.write(dropped);
  output.write(supervisor.stats());
  output.close();
  return outputFailed === null && drainedInTime ? EXIT.drained : EXIT.failure;
};

// How long the last records may wait for stdout's reader before the daemon exits without it.
const STDOUT_END_MS = 10_000;

const code = await run(process.argv.slice(3));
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
