import { errorMessage } from '../errors.ts';
import { makeNotDumpable } from '../not-dumpable.ts';
import { removeLiveWorkspaceDirectories } from '../sandbox/workspace.ts';
import { removeOutputFiles } from '../tools/output-files.ts';
import { killAllProcessGroups } from '../tools/process.ts';
import { EXIT_CODES } from './exit-codes.ts';
import { runCli, STDIN_CAPTURE_BYTES } from './run.ts';
import { readPiped } from './stdin.ts';

// Commands run without a sandbox as the same user, and this process's environment holds the API
// keys removed from theirs. Elsewhere than Linux there is no /proc to read it from.
if (process.platform === 'linux') {
  const problem = makeNotDumpable();
  if (problem !== null) {
    process.stderr.write(
      `warning: ${problem}; commands can read this process's environment, API keys included\n`,
    );
  }
}

const controller = new AbortController();
let interrupts = 0;
let finished = false;

// The first interrupt aborts the running task and lets it end cleanly; a second one exits at once.
// Once the task has finished, while the output waits for a slow reader, the first one exits.
process.on('SIGINT', () => {
  interrupts += 1;
  if (interrupts === 1 && !finished) {
    controller.abort();
    return;
  }
  killAllProcessGroups();
  process.exit(130);
});
const terminate = (code: number) => (): void => {
  controller.abort();
  killAllProcessGroups();
  process.exit(code);
};
process.on('SIGTERM', terminate(143));
// A closed terminal or a lost SSH connection sends SIGHUP, whose default action ends the process
// without the exit handler, which would leave commands running and saved output on disk.
process.on('SIGHUP', terminate(129));
process.on('exit', () => {
  killAllProcessGroups();
  removeOutputFiles();
  // After the groups are killed: the sandbox no longer writes to it.
  removeLiveWorkspaceDirectories();
});

// A write to stdout that fails loses the task's output: a reader that closed early, as `head`
// does, or a full disk. Bun ignores SIGPIPE, so without this the task would go on with nobody to
// read it, its commands included, and exit as though its output had been delivered.
let outputLost = false;
// A failed write is judged, as an interrupt's doing or a loss, before anything waiting on the
// writes goes on: a loss aborts the run, and an apply that went on first would not see it.
let judging = false;
let judged: Promise<void> = Promise.resolve();

// Bytes written to stdout whose write has not completed. Bun queues writes to a pipe without
// telling the size of its queue, and tells a failure only once it tries the write: each write's
// callback is the one sign that it completed, or failed. A pipe completes a write once its buffer
// holds the bytes, which does not tell that its reader read them.
let pendingBytes = 0;
const writeWaiters: (() => void)[] = [];
const settleWrites = (): void => {
  if (judging) return;
  if (pendingBytes > 0 && !outputLost && !controller.signal.aborted) return;
  for (const resolve of writeWaiters.splice(0)) resolve();
};
controller.signal.addEventListener('abort', settleWrites);

const loseOutput = (error: Error): void => {
  if (outputLost) return;
  outputLost = true;
  const epipe = (error as NodeJS.ErrnoException).code === 'EPIPE';
  const judge = (): void => {
    judging = false;
    // The terminal sends an interrupt to the whole pipeline, its reader included: a reader gone
    // after one is the interrupt's doing. Any other failure, such as a full disk, is still told.
    if (interrupts > 0 && epipe) {
      settleWrites();
      return;
    }
    process.stderr.write(`error: stdout cannot be written: ${errorMessage(error)}\n`);
    controller.abort();
  };
  if (!epipe) {
    judge();
    return;
  }
  // A write pending when the interrupt ends the reader fails with EPIPE, and that failure can come
  // before this process has handled the SIGINT sent with it, which it has by the next turn of the
  // event loop.
  judging = true;
  judged = new Promise((resolve) => {
    setImmediate(() => {
      judge();
      resolve();
    });
  });
};
process.stdout.on('error', loseOutput);

const writeStdout = (text: string): void => {
  const bytes = Buffer.byteLength(text);
  pendingBytes += bytes;
  process.stdout.write(text, (error) => {
    pendingBytes -= bytes;
    // A failed write's callback comes before the stream's error event, and with a full disk every
    // one of them does: the loss is known here first.
    if (error) loseOutput(error);
    settleWrites();
  });
};
// stderr carries diagnostics only, and a failure to write them has nowhere to be reported.
let diagnosticsLost = false;
process.stderr.on('error', () => {
  diagnosticsLost = true;
});

const code = await runCli({
  argv: process.argv.slice(2),
  env: process.env,
  cwd: process.cwd(),
  readStdin: process.stdin.isTTY
    ? null
    : () => readPiped(process.stdin, STDIN_CAPTURE_BYTES, controller.signal),
  stdout: writeStdout,
  stderr: (text) => process.stderr.write(text),
  color: process.stderr.isTTY === true && process.env.NO_COLOR === undefined,
  signal: controller.signal,
  outputLost: () => outputLost && interrupts === 0,
  outputWritten: () =>
    new Promise((resolve) => {
      writeWaiters.push(resolve);
      settleWrites();
    }),
  terminal:
    process.stdin.isTTY === true && process.stdout.isTTY === true
      ? { stdin: process.stdin, stdout: process.stdout }
      : null,
});

// Bun drops output still queued for a pipe when the process exits, so everything beyond the pipe
// buffer would be lost when the reader is slower than the agent. Ending the streams waits until
// the pipe has accepted all of it; a reader that closed early ends the wait with an error. A stream
// that already failed takes nothing more and is not waited for: Bun never ends one that failed on
// a file or a device, such as a full disk.
const endStream = (stream: NodeJS.WriteStream, failed: boolean): Promise<void> =>
  failed
    ? Promise.resolve()
    : new Promise((resolve) => {
        stream.once('error', () => resolve());
        stream.end(() => resolve());
      });
finished = true;
// stdout first: a reader that leaves while it drains is reported on stderr, still open by then. A
// failed write still being judged is judged before the end, so that its loss is told, or its
// interrupt handled: the run can end within the turn the failure came in.
await endStream(process.stdout, outputLost);
await judged;
await endStream(process.stderr, diagnosticsLost);

// A lost output turns into 1 the success the run would have reported, whatever ended the reader:
// the reader did not take all of it. So it does the abort the loss caused; an abort an interrupt
// caused keeps 130. Any other code keeps its own meaning, such as a limit or changes applied in
// part.
const exitCode =
  outputLost && (code === 0 || (code === EXIT_CODES.aborted && interrupts === 0))
    ? EXIT_CODES.error
    : code;
// Open sockets kept alive by the HTTP client would otherwise delay the exit.
process.exit(exitCode);
