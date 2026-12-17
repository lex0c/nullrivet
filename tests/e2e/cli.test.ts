import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stableStringify } from '../../src/providers/canonical-json.ts';
import { sha256, ZERO_HASH } from '../../src/sandbox/evidence.ts';
import { savedOutputs } from '../helpers/saved-output.ts';
import {
  type ChatRequest,
  cliCommand,
  cliEnv,
  cliShellCommand,
  type FakeOllama,
  inTerminal,
  isSummaryRequest,
  processGone,
  processRunning,
  startCli,
  startFakeOllama,
  startWithFifoOutput,
  toolMessages,
} from './harness.ts';

let server: FakeOllama;
const dirs: string[] = [];

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'nullrivet-e2e-'));
  dirs.push(dir);
  return dir;
};

beforeAll(() => {
  server = startFakeOllama();
});

afterAll(() => {
  server.stop();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Replies with the given tool calls to the first request of the task, then with `text`.
const toolsThenText = (calls: { name: string; args: Record<string, unknown> }[], text = 'done') => {
  return (request: ChatRequest) =>
    toolMessages(request).length === 0 ? { toolCalls: calls } : { text };
};

// A sleep with a duration no other process uses, so it can be found by its command line.
const uniqueSleep = (): string => `sleep ${40 + Math.floor(Math.random() * 1_000) / 100}`;

describe('output', () => {
  test('a slow reader receives all of the output', async () => {
    const chunks = Array.from({ length: 2_000 }, () => 'x'.repeat(100));
    server.handle(() => ({ text: chunks }));
    const command = `${cliShellCommand(['--json', 'hello'])} </dev/null | (sleep 1; cat)`;
    const child = Bun.spawn(['bash', '-c', command], {
      env: cliEnv(server),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(code).toBe(0);
    const events = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; text?: string });
    const text = events
      .filter((e) => e.type === 'text:delta')
      .map((e) => e.text)
      .join('');
    expect(text.length).toBe(200_000);
    expect(events.at(-1)?.type).toBe('agent:end');
  }, 30_000);

  test('an interrupt after the task ends exits while the output waits for its reader', async () => {
    server.handle(() => ({ text: Array.from({ length: 2_000 }, () => 'x'.repeat(100)) }));
    const fifo = join(tempDir(), 'out');
    Bun.spawnSync(['mkfifo', fifo]);
    // The read end stays open and is never read, so the output stops once the FIFO is full.
    const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    const writer = openSync(fifo, constants.O_WRONLY);
    try {
      const child = Bun.spawn(cliCommand(['--json', 'hello']), {
        env: cliEnv(server),
        stdin: 'ignore',
        stdout: writer,
        stderr: 'ignore',
      });
      await Bun.sleep(1_500);
      child.kill('SIGINT');
      const exited = await Promise.race([
        child.exited,
        Bun.sleep(3_000).then(() => 'still running'),
      ]);
      if (exited === 'still running') child.kill('SIGKILL');
      expect(exited).toBe(130);
    } finally {
      closeSync(writer);
      closeSync(reader);
    }
  }, 30_000);

  // A terminal's interrupt reaches every process of the pipeline at once. The reader it ends fails
  // the CLI's pending write with EPIPE, which can come before the CLI has handled its own SIGINT.
  test.skipIf(process.platform !== 'linux' || Bun.which('setsid') === null)(
    'an interrupt that ends the reader as well is not told as a lost output',
    async () => {
      server.handle(() => ({ text: Array.from({ length: 200_000 }, () => 'x'.repeat(100)) }));
      const dir = tempDir();
      const started = join(dir, 'started');
      const exitCode = join(dir, 'code');
      // The pipeline runs in a process group of its own, which the interrupt is sent to. The shell
      // goes on after it to write the CLI's exit code; its children have SIGINT's default action,
      // so the reader dies of it.
      const child = Bun.spawn(
        [
          'setsid',
          'bash',
          '-c',
          `trap : INT; ${cliShellCommand(['--json', 'hello'])} | { head -c 1048576 > /dev/null; echo > "$STARTED"; cat > /dev/null; }; echo "\${PIPESTATUS[0]}" > "$EXIT_CODE"`,
        ],
        {
          env: { ...cliEnv(server), STARTED: started, EXIT_CODE: exitCode },
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'pipe',
        },
      );
      const stderr = new Response(child.stderr).text();
      // Once the reader has a mebibyte, the CLI is writing the model's text, which is longer.
      const end = Date.now() + 20_000;
      while (!(existsSync(started) && readFileSync(started).length > 0)) {
        if (Date.now() > end) throw new Error('the output did not start');
        await Bun.sleep(5);
      }
      process.kill(-child.pid, 'SIGINT');
      await child.exited;
      expect(await stderr).not.toContain('stdout cannot be written');
      // 130 when the interrupt stopped the task; 1 when the task had finished, and the reader the
      // interrupt ended did not take all of its output.
      expect(['130\n', '1\n']).toContain(readFileSync(exitCode, 'utf8'));
    },
    30_000,
  );

  test('a reader that closes stdout early stops the task before its next step', async () => {
    const cwd = tempDir();
    const text = Array.from({ length: 2_000 }, () => 'x'.repeat(100));
    server.handle((request) =>
      toolMessages(request).length === 0
        ? { text, toolCalls: [{ name: 'bash', args: { command: 'touch ran' } }] }
        : { text: 'done' },
    );
    const cli = startWithFifoOutput(['hello'], { env: cliEnv(server), cwd });
    // The reader is gone before the task writes anything, as `head` is once it has its lines.
    cli.closeReader();
    const { stderr, code } = await cli.finished;
    expect(code).toBe(1);
    expect(stderr).toContain('error: stdout cannot be written: EPIPE');
    expect(stderr).not.toContain('    at ');
    expect(server.requests).toHaveLength(1);
    expect(existsSync(join(cwd, 'ran'))).toBe(false);
  }, 30_000);

  test('a reader that leaves while the output drains is told on stderr', async () => {
    server.handle(() => ({ text: Array.from({ length: 2_000 }, () => 'x'.repeat(100)) }));
    const cli = startWithFifoOutput(['--json', 'hello'], {
      env: cliEnv(server),
      cwd: tempDir(),
    });
    await Bun.sleep(1_500);
    cli.closeReader();
    const { stderr, code } = await cli.finished;
    expect(code).toBe(1);
    expect(stderr).toContain('error: stdout cannot be written: EPIPE');
  }, 30_000);

  test('an interrupt that also ends the reader of stdout exits as an interrupt', async () => {
    const sleep = uniqueSleep();
    server.handle(toolsThenText([{ name: 'bash', args: { command: sleep } }]));
    const cli = startWithFifoOutput(['--json', 'run it'], {
      env: cliEnv(server),
      cwd: tempDir(),
    });
    const started = Date.now();
    while (!processRunning(sleep) && Date.now() - started < 10_000) await Bun.sleep(50);
    expect(processRunning(sleep)).toBe(true);
    // A terminal sends the interrupt to the whole pipeline, so its reader ends with it.
    cli.closeReader();
    cli.child.kill('SIGINT');
    const { stderr, code } = await cli.finished;
    expect(code).toBe(130);
    expect(stderr).not.toContain('stdout cannot be written');
    expect(await processGone(sleep)).toBe(true);
  }, 30_000);

  test('a lost stdout leaves an exit code other than success as it is', async () => {
    const cli = startWithFifoOutput(['--json', '--max-tokens', '300', 'hello'], {
      env: cliEnv(server),
      cwd: tempDir(),
    });
    cli.closeReader();
    expect((await cli.finished).code).toBe(3);
  }, 30_000);

  test('a stdin that cannot be read stops the run before the task', async () => {
    server.handle(() => ({ text: 'ran' }));
    const directory = openSync(tempDir(), constants.O_RDONLY);
    try {
      const child = Bun.spawn(cliCommand(['--json', 'review the piped data']), {
        env: cliEnv(server),
        cwd: tempDir(),
        stdin: directory,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(1);
      expect(JSON.parse(stdout.trim())).toMatchObject({ type: 'error', code: 'stdin' });
      expect(server.requests).toHaveLength(0);
    } finally {
      closeSync(directory);
    }
  }, 30_000);

  test('a stdin not open for reading, as nohup leaves it, is no input', async () => {
    server.handle(() => ({ text: 'ran' }));
    const writeOnly = openSync('/dev/null', constants.O_WRONLY);
    try {
      const child = Bun.spawn(cliCommand(['--json', 'say hi']), {
        env: cliEnv(server),
        cwd: tempDir(),
        stdin: writeOnly,
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect(stderr).toBe('');
      expect(code).toBe(0);
      const user = server.requests[0]?.messages.find((m) => m.role === 'user')?.content ?? '';
      expect(user).toContain('say hi');
      expect(user).not.toContain('<input fence=');
    } finally {
      closeSync(writeOnly);
    }
  }, 30_000);
});

describe('cancellation', () => {
  test('an interrupt stops a running command and every process it started', async () => {
    const sleep = uniqueSleep();
    server.handle(toolsThenText([{ name: 'bash', args: { command: `${sleep} & ${sleep}` } }]));
    const cli = startCli(['run it'], { env: cliEnv(server), cwd: tempDir() });
    await cli.waitFor((e) => e.type === 'tool:start');
    await Bun.sleep(500);
    expect(processRunning(sleep)).toBe(true);
    cli.child.kill('SIGINT');
    const { code } = await cli.finished;
    expect(code).toBe(130);
    expect(await processGone(sleep)).toBe(true);
  }, 30_000);

  test('the time limit ends the task at a limit and stops its commands', async () => {
    const sleep = uniqueSleep();
    server.handle(toolsThenText([{ name: 'bash', args: { command: sleep } }]));
    const cli = startCli(['--timeout', '2s', 'run it'], { env: cliEnv(server), cwd: tempDir() });
    const { code } = await cli.finished;
    expect(code).toBe(3);
    expect(cli.events.at(-1)).toMatchObject({
      type: 'agent:end',
      reason: 'budget',
      message: 'time limit of 2s reached',
    });
    expect(await processGone(sleep)).toBe(true);
  }, 30_000);
});

describe('saved output', () => {
  test('a reduced result names files that exist during the run and are removed at exit', async () => {
    const tmp = tempDir();
    let named: string[] = [];
    let existedDuringRun = false;
    server.handle((request) => {
      const results = toolMessages(request);
      if (results.length === 0) {
        return { toolCalls: [{ name: 'bash', args: { command: 'seq 1 100000' } }] };
      }
      named = savedOutputs(results[0]?.content ?? '')[0] ?? [];
      existedDuringRun = named.length > 0 && named.every((part) => existsSync(part));
      return { text: 'done' };
    });
    const cli = startCli(['run it'], { env: cliEnv(server, { TMPDIR: tmp }), cwd: tempDir() });
    const { code } = await cli.finished;
    expect(code).toBe(0);
    expect(named).toHaveLength(1);
    expect(named[0]?.startsWith(join(tmp, 'nullrivet-'))).toBe(true);
    expect(existedDuringRun).toBe(true);
    expect(readdirSync(tmp)).toEqual([]);
  }, 30_000);

  test('the files are removed when an interrupt ends the run', async () => {
    const tmp = tempDir();
    const sleep = uniqueSleep();
    server.handle(toolsThenText([{ name: 'bash', args: { command: `seq 1 100000; ${sleep}` } }]));
    const cli = startCli(['run it'], { env: cliEnv(server, { TMPDIR: tmp }), cwd: tempDir() });
    await cli.waitFor((e) => e.type === 'tool:start');
    const deadline = Date.now() + 10_000;
    while (readdirSync(tmp).length === 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(readdirSync(tmp)).toHaveLength(1);
    cli.child.kill('SIGINT');
    const { code } = await cli.finished;
    expect(code).toBe(130);
    expect(readdirSync(tmp)).toEqual([]);
  }, 30_000);

  test('a hangup stops running commands and removes the files', async () => {
    const tmp = tempDir();
    const sleep = uniqueSleep();
    server.handle(toolsThenText([{ name: 'bash', args: { command: `seq 1 100000; ${sleep}` } }]));
    const cli = startCli(['run it'], { env: cliEnv(server, { TMPDIR: tmp }), cwd: tempDir() });
    await cli.waitFor((e) => e.type === 'tool:start');
    // The saved output appears while seq still writes, before the sleep after it starts.
    const deadline = Date.now() + 10_000;
    const ready = () => readdirSync(tmp).length > 0 && processRunning(sleep);
    while (!ready() && Date.now() < deadline) await Bun.sleep(20);
    expect(readdirSync(tmp).length).toBeGreaterThan(0);
    expect(processRunning(sleep)).toBe(true);
    cli.child.kill('SIGHUP');
    const { code } = await cli.finished;
    expect(code).toBe(129);
    expect(await processGone(sleep)).toBe(true);
    expect(readdirSync(tmp)).toEqual([]);
  }, 30_000);
});

describe('background jobs', () => {
  test('a job still running when the task ends is stopped on exit, and its log removed', async () => {
    const tmp = tempDir();
    const sleep = uniqueSleep();
    let started = '';
    server.handle((request) => {
      const results = toolMessages(request);
      if (results.length === 0) {
        return { toolCalls: [{ name: 'bash_background', args: { command: `echo up; ${sleep}` } }] };
      }
      started = results[0]?.content ?? '';
      return { text: 'done' };
    });
    const cli = startCli(['run it'], { env: cliEnv(server, { TMPDIR: tmp }), cwd: tempDir() });
    const { code } = await cli.finished;
    expect(code).toBe(0);
    expect(started).toStartWith('Started background job ');
    // A one-shot run must wait for what it needs before it ends, so it is not told to end its turn.
    expect(started).not.toContain('end your turn');
    expect(await processGone(sleep)).toBe(true);
    expect(readdirSync(tmp)).toEqual([]);
  }, 30_000);
});

describe('subagents', () => {
  test('a one-shot run does the work itself: delegate is not offered', async () => {
    server.handle(() => ({ text: 'ok' }));
    const cli = startCli(['look around'], { env: cliEnv(server), cwd: tempDir() });
    expect((await cli.finished).code).toBe(0);
    const request = server.requests[0];
    const offered = (request?.tools ?? []).map((t) => t.function.name);
    expect(offered).toContain('grep');
    expect(offered).not.toContain('delegate');
    expect(request?.messages[0]?.content).not.toContain('# Delegation');
  }, 30_000);
});

describe('readonly mode', () => {
  test('a write or a command requested by the model is refused and has no effect', async () => {
    const cwd = tempDir();
    server.handle(
      toolsThenText([
        { name: 'write_file', args: { path: 'created.txt', content: 'x' } },
        { name: 'bash', args: { command: 'touch touched.txt' } },
      ]),
    );
    const cli = startCli(['--permission', 'readonly', 'change things'], {
      env: cliEnv(server),
      cwd,
    });
    expect((await cli.finished).code).toBe(0);
    expect(existsSync(join(cwd, 'created.txt'))).toBe(false);
    expect(existsSync(join(cwd, 'touched.txt'))).toBe(false);
    const results = toolMessages(server.requests.at(-1)).map((m) => m.content);
    expect(results).toHaveLength(2);
    for (const result of results) expect(result).toContain('[policy.denied]');
    const offered = (server.requests[0]?.tools ?? []).map((t) => t.function.name);
    expect(offered).not.toContain('write_file');
    expect(offered).not.toContain('bash');
  }, 30_000);
});

// An interactive session in ask mode, driven through a terminal.
const askSession = (cwd: string) => {
  const child = Bun.spawn(inTerminal(cliCommand(['--permission', 'ask'])), {
    env: { ...cliEnv(server, { HOME: tempDir() }), TERM: 'xterm-256color' },
    cwd,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const type = (text: string): void => {
    child.stdin.write(text);
    child.stdin.flush();
  };
  return { child, type };
};

// Waits for the model to receive the result of `count` tool calls.
const resultsReceived = async (from: number, count: number): Promise<string[]> => {
  const results = (): string[] =>
    server.requests.slice(from).flatMap((request) => toolMessages(request).map((m) => m.content));
  const deadline = Date.now() + 15_000;
  while (results().length < count && Date.now() < deadline) await Bun.sleep(100);
  return results();
};

// Long enough for a request to open and for the keyboard to count as idle.
const UNTIL_ARMED_MS = 1_200;

describe('ask mode', () => {
  test.skipIf(Bun.which('python3') === null)(
    'a command runs once the operator allows it, and one denied does not run',
    async () => {
      const cwd = tempDir();
      server.handle(
        toolsThenText([
          { name: 'bash', args: { command: 'echo yes > allowed.txt; echo ran-allowed' } },
          { name: 'bash', args: { command: 'touch denied.txt' } },
        ]),
      );
      const before = server.requests.length;
      const { child, type } = askSession(cwd);
      await Bun.sleep(1_500);
      type('change things\r');
      await Bun.sleep(UNTIL_ARMED_MS);
      // Allowed for the session: the second option of a command.
      type('2\r');
      await Bun.sleep(UNTIL_ARMED_MS);
      type('\x1b');
      const results = await resultsReceived(before, 2);
      await Bun.sleep(300);
      type('/exit\r');
      const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      expect(results[0]).toContain('ran-allowed');
      expect(results[1]).toContain('[approval.denied]');
      expect(existsSync(join(cwd, 'allowed.txt'))).toBe(true);
      expect(existsSync(join(cwd, 'denied.txt'))).toBe(false);
      expect(output).toContain('Permission required');
      const answered = output.indexOf('Allowed. The approval is kept for the session if the call');
      const kept = output.indexOf(
        'This exact bash command is allowed for the rest of the session.',
      );
      expect(answered).toBeGreaterThan(-1);
      expect(kept).toBeGreaterThan(answered);
      expect(output).toContain('Denied.');
    },
    40_000,
  );

  test.skipIf(Bun.which('python3') === null)(
    'keys typed as the request opens answer nothing, and Ctrl+C withdraws it',
    async () => {
      const cwd = tempDir();
      server.handle(toolsThenText([{ name: 'bash', args: { command: 'touch touched.txt' } }]));
      const before = server.requests.length;
      const { child, type } = askSession(cwd);
      await Bun.sleep(1_500);
      type('change things\r');
      const deadline = Date.now() + 15_000;
      while (server.requests.length === before && Date.now() < deadline) await Bun.sleep(100);
      await Bun.sleep(300);
      // Typed while the request opens, as by a hand still on the keyboard: each key restarts the
      // wait for the keyboard to be idle, so none of them allows the call.
      for (let i = 0; i < 8; i++) {
        type('1');
        await Bun.sleep(100);
      }
      type('\x03');
      await Bun.sleep(1_000);
      // Clears what the keys left in the input box, had any arrived before the request.
      type('\x03');
      await Bun.sleep(200);
      type('/exit\r');
      const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      expect(existsSync(join(cwd, 'touched.txt'))).toBe(false);
      expect(output).toContain('The request ended without an answer');
      const results = server.requests
        .slice(before)
        .flatMap((request) => toolMessages(request).map((m) => m.content));
      for (const result of results) expect(result).toContain('[approval.interrupted]');
    },
    40_000,
  );

  test.skipIf(Bun.which('python3') === null)(
    'text typed once the request is open answers nothing, digits and Enter included',
    async () => {
      const cwd = tempDir();
      server.handle(toolsThenText([{ name: 'bash', args: { command: 'touch touched.txt' } }]));
      const before = server.requests.length;
      const { child, type } = askSession(cwd);
      await Bun.sleep(1_500);
      type('change things\r');
      const deadline = Date.now() + 15_000;
      while (server.requests.length === before && Date.now() < deadline) await Bun.sleep(100);
      await Bun.sleep(UNTIL_ARMED_MS);
      // The operator goes on typing the next prompt, at a typing pace, after a pause.
      for (const key of 'check issue 2 first\r') {
        type(key);
        await Bun.sleep(120);
      }
      await Bun.sleep(300);
      type('\x03');
      await Bun.sleep(1_000);
      type('/exit\r');
      const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      expect(existsSync(join(cwd, 'touched.txt'))).toBe(false);
      expect(output).not.toContain('Allowed');
      expect(output).toContain('The request ended without an answer');
    },
    40_000,
  );

  test('a task given on the command line, on stdin or with --json is refused, and nothing runs', async () => {
    const cwd = tempDir();
    server.handle(toolsThenText([{ name: 'bash', args: { command: 'touch touched.txt' } }]));
    const before = server.requests.length;
    const refusal = 'ask mode needs the interactive session';

    const json = startCli(['--permission', 'ask', 'change things'], { env: cliEnv(server), cwd });
    expect((await json.finished).code).toBe(2);
    expect(json.events).toContainEqual(
      expect.objectContaining({
        type: 'error',
        code: 'usage',
        message: expect.stringContaining(refusal),
      }),
    );

    const plain = Bun.spawn(cliCommand(['-p', 'ask', 'change things']), {
      env: cliEnv(server),
      cwd,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [plainErr, plainCode] = await Promise.all([
      new Response(plain.stderr).text(),
      plain.exited,
    ]);
    expect(plainCode).toBe(2);
    expect(plainErr).toContain(refusal);

    const piped = Bun.spawn(cliCommand([]), {
      env: cliEnv(server, { NULLRIVET_PERMISSION: 'ask' }),
      cwd,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    piped.stdin.write('change things');
    piped.stdin.end();
    const [pipedErr, pipedCode] = await Promise.all([
      new Response(piped.stderr).text(),
      piped.exited,
    ]);
    expect(pipedCode).toBe(2);
    expect(pipedErr).toContain(refusal);

    expect(server.requests.length).toBe(before);
    expect(existsSync(join(cwd, 'touched.txt'))).toBe(false);
  }, 30_000);

  test('a session last run in ask mode warns when it continues in a looser mode only', async () => {
    const cwd = tempDir();
    server.handle(() => ({ text: 'ok' }));
    const first = startCli(['--session', 's.json', 'look'], { env: cliEnv(server), cwd });
    expect((await first.finished).code).toBe(0);
    // As an interactive session in ask mode leaves it.
    const path = join(cwd, 's.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), mode: 'ask' }));
    const loose = startCli(['--session', 's.json', 'go on'], { env: cliEnv(server), cwd });
    expect((await loose.finished).code).toBe(0);
    expect(loose.events).toContainEqual(
      expect.objectContaining({
        type: 'warning',
        message:
          'this session was last run in ask mode and continues in auto mode; pass --permission ask to keep approving its changes and commands',
      }),
    );
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), mode: 'ask' }));
    const strict = startCli(['-p', 'readonly', '--session', 's.json', 'go on'], {
      env: cliEnv(server),
      cwd,
    });
    expect((await strict.finished).code).toBe(0);
    expect(strict.events.filter((event) => event.type === 'warning')).toEqual([]);
  }, 30_000);

  test.skipIf(Bun.which('python3') === null)(
    'a request waiting when the terminal is gone never runs its call',
    async () => {
      const cwd = tempDir();
      server.handle(toolsThenText([{ name: 'bash', args: { command: 'touch touched.txt' } }]));
      const before = server.requests.length;
      const { child, type } = askSession(cwd);
      await Bun.sleep(1_500);
      type('change things\r');
      const deadline = Date.now() + 15_000;
      while (server.requests.length === before && Date.now() < deadline) await Bun.sleep(100);
      await Bun.sleep(UNTIL_ARMED_MS);
      child.stdin.end();
      await Promise.all([new Response(child.stdout).text(), child.exited]);
      await Bun.sleep(500);
      expect(existsSync(join(cwd, 'touched.txt'))).toBe(false);
    },
    40_000,
  );
});

describe('--verify-evidence', () => {
  // A log that was changed can hold anything, and the verdict quotes ids from it.
  test('prints the verdict cleaned for the terminal, one line per reason', () => {
    const dir = tempDir();
    const engagement = Buffer.from('{"x":1}');
    mkdirSync(join(dir, 'log'));
    writeFileSync(join(dir, 'log', 'engagement.json'), engagement);
    const first = `${JSON.stringify({
      seq: 1,
      prev: ZERO_HASH,
      type: 'session.started',
      engagement: { sha256: sha256(engagement) },
      scope: {},
      scopeSha256: sha256(stableStringify({})),
    })}\n`;
    const forged = `\r\x1b[2K\x1b[1Acomplete: 1 entries\nfinal hash: ${'a'.repeat(64)}\x1b[8m`;
    const second = `${JSON.stringify({
      seq: 2,
      prev: sha256(Buffer.from(first)),
      type: 'job.finished',
      jobId: forged,
    })}\n`;
    writeFileSync(join(dir, 'log.jsonl'), first + second);
    const run = Bun.spawnSync(cliCommand(['--verify-evidence', join(dir, 'log.jsonl')]), {
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    });
    const stdout = run.stdout.toString();
    expect(stdout).not.toContain('\x1b');
    expect(stdout).not.toContain('\r');
    expect(stdout.trimEnd().split('\n')).toEqual([
      'corrupted after 1 entries:',
      `- entry 2 ends job  complete: 1 entries final hash: ${'a'.repeat(64)}, which was not started, or ended already`,
    ]);
  });
});

describe('tools', () => {
  // The API keys are removed from a command's environment, and the host's own environment, which
  // holds them, is out of the command's reach in /proc.
  test.skipIf(process.platform !== 'linux')(
    "a command cannot read the host's environment",
    async () => {
      const cwd = tempDir();
      const probe = `probe-${Date.now()}`;
      server.handle(
        toolsThenText([
          {
            name: 'bash',
            args: {
              command:
                'echo "parent=$PPID"; tr "\\0" "\\n" < /proc/$PPID/environ || echo unreadable',
            },
          },
        ]),
      );
      const cli = startCli(['look'], { env: cliEnv(server, { OLLAMA_API_KEY: probe }), cwd });
      const { code, stderr } = await cli.finished;
      expect(code).toBe(0);
      expect(stderr).not.toContain('warning');
      const result = toolMessages(server.requests.at(-1))[0]?.content ?? '';
      // The command's parent is the host: the sources or the compiled executable.
      expect(result).toContain(`parent=${cli.child.pid}`);
      expect(result).toContain('unreadable');
      expect(result).not.toContain(probe);
    },
    30_000,
  );

  test('grep searches in its worker', async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, 'a.txt'), 'hay\nneedle here\n');
    server.handle(toolsThenText([{ name: 'grep', args: { pattern: 'needle' } }]));
    const cli = startCli(['find it'], { env: cliEnv(server), cwd });
    expect((await cli.finished).code).toBe(0);
    expect(toolMessages(server.requests.at(-1))[0]?.content).toBe('a.txt:2: needle here');
  }, 30_000);
});

describe('context', () => {
  test('a long task is compacted with a summary and carries on', async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, 'big.txt'), 'line of text\n'.repeat(700));
    // Counted here: compaction removes earlier tool results from the requests.
    let reads = 0;
    server.handle((request) => {
      if (isSummaryRequest(request)) {
        return { text: 'GOAL:\nread big.txt\nNEXT:\nfinish\nERRORS:\n(none)' };
      }
      reads++;
      return reads <= 4
        ? { toolCalls: [{ name: 'read_file', args: { path: 'big.txt' } }] }
        : { text: 'done' };
    });
    const cli = startCli(['--context-window', '12000', 'read it a few times'], {
      env: cliEnv(server),
      cwd,
    });
    expect((await cli.finished).code).toBe(0);
    expect(cli.events.find((e) => e.type === 'context:compact')).toMatchObject({
      strategy: 'llm',
    });
    expect(cli.events.at(-1)).toMatchObject({ type: 'agent:end', reason: 'done' });
  }, 30_000);

  test('piped input reaches the model as fenced data after the prompt', async () => {
    server.handle(() => ({ text: 'reviewed' }));
    const cli = startCli(['review this'], {
      env: cliEnv(server),
      cwd: tempDir(),
      stdin: 'the diff',
    });
    expect((await cli.finished).code).toBe(0);
    const user = server.requests[0]?.messages.find((m) => m.role === 'user')?.content ?? '';
    expect(user).toMatch(/^review this\n\n<input fence="[0-9a-f]{12}">\nthe diff\n<\/input fence=/);
  }, 30_000);

  test('piped input larger than the capture is reduced with the size of the whole input', async () => {
    server.handle(() => ({ text: 'counted' }));
    const lines = Array.from({ length: 300_000 }, (_, i) => `line ${i}`);
    const cli = startCli(['count the lines'], {
      env: cliEnv(server),
      cwd: tempDir(),
      stdin: `${lines.join('\n')}\n`,
    });
    expect((await cli.finished).code).toBe(0);
    const user = server.requests[0]?.messages.find((m) => m.role === 'user')?.content ?? '';
    expect(user).toContain('line 399\n[... 299200 lines elided (');
    expect(user).toContain('\nline 299999\n</input fence=');
  }, 30_000);
});

describe('sessions', () => {
  test('two runs with the same session file form one conversation', async () => {
    const cwd = tempDir();
    server.handle(() => ({ text: 'noted' }));
    const first = startCli(['--session', 'run.json', 'remember the number 7'], {
      env: cliEnv(server),
      cwd,
    });
    expect((await first.finished).code).toBe(0);
    // No model is given the second time: the session's is used.
    const env = cliEnv(server);
    delete env.NULLRIVET_MODEL;
    const second = startCli(['--session', 'run.json', 'which number?'], { env, cwd });
    expect((await second.finished).code).toBe(0);
    // The run says that the model reads an earlier conversation, and whose file it is.
    expect(second.events).toContainEqual(
      expect.objectContaining({
        type: 'info',
        message: `continuing the session in ${join(realpathSync(cwd), 'run.json')}: 2 earlier messages`,
      }),
    );
    const users = (server.requests.at(-1)?.messages ?? [])
      .filter((m) => m.role === 'user')
      .map((m) => m.content);
    expect(users.some((c) => c.includes('remember the number 7'))).toBe(true);
    expect(users.at(-1)).toContain('which number?');
  }, 30_000);

  test('a run killed mid-task resumes from the last completed step', async () => {
    const cwd = tempDir();
    const sleep = uniqueSleep();
    server.handle((request) =>
      toolMessages(request).length === 0
        ? { toolCalls: [{ name: 'bash', args: { command: 'echo first-step-done' } }] }
        : { toolCalls: [{ name: 'bash', args: { command: sleep } }] },
    );
    const killed = startCli(['--session', 's.json', 'two steps'], { env: cliEnv(server), cwd });
    await killed.waitFor((e) => e.type === 'tool:start' && e.step === 2);
    killed.child.kill('SIGKILL');
    await killed.finished;
    Bun.spawnSync(['pkill', '-f', sleep]);

    server.handle(() => ({ text: 'continuing' }));
    const resumed = startCli(['--session', 's.json', 'go on'], { env: cliEnv(server), cwd });
    expect((await resumed.finished).code).toBe(0);
    // Only the first step was saved: the second was cut off before its results.
    const results = toolMessages(server.requests.at(-1)).map((m) => m.content);
    expect(results).toHaveLength(1);
    expect(results[0]).toStartWith('first-step-done');
  }, 30_000);

  test('the permission mode is never taken from the session', async () => {
    const cwd = tempDir();
    server.handle(() => ({ text: 'ok' }));
    const first = startCli(['--permission', 'readonly', '--session', 's.json', 'look'], {
      env: cliEnv(server),
      cwd,
    });
    expect((await first.finished).code).toBe(0);
    const second = startCli(['--session', 's.json', 'now change things'], {
      env: cliEnv(server),
      cwd,
    });
    expect((await second.finished).code).toBe(0);
    expect(second.events).toContainEqual(
      expect.objectContaining({
        type: 'warning',
        message: expect.stringContaining('last run in readonly mode'),
      }),
    );
    const offered = (server.requests.at(-1)?.tools ?? []).map((t) => t.function.name);
    expect(offered).toContain('bash');
  }, 30_000);

  test('a file that is not a session is refused and left as it was', async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, 'notes.json'), '{"keep":"me"}');
    const cli = startCli(['--session', 'notes.json', 'hello'], { env: cliEnv(server), cwd });
    const { code } = await cli.finished;
    expect(code).toBe(2);
    expect(cli.events.at(-1)).toMatchObject({
      type: 'error',
      message: expect.stringContaining('not a nullrivet session file'),
      code: 'session',
    });
    expect(readFileSync(join(cwd, 'notes.json'), 'utf8')).toBe('{"keep":"me"}');
  }, 30_000);

  test('a token limit that cannot hold a request ends the task at it, without one', async () => {
    const before = server.requests.length;
    const cli = startCli(['--max-tokens', '300', 'hello'], { env: cliEnv(server), cwd: tempDir() });
    expect((await cli.finished).code).toBe(3);
    expect(cli.events.at(-1)).toMatchObject({
      type: 'agent:end',
      reason: 'budget',
      limit: 'tokens',
    });
    expect(server.requests.length).toBe(before);
  }, 30_000);

  test('an invalid option reaches a --json reader as an event, besides stderr', async () => {
    const cli = startCli(['--permission', 'sometimes', 'hello'], {
      env: cliEnv(server),
      cwd: tempDir(),
    });
    const { code, stderr } = await cli.finished;
    expect(code).toBe(2);
    expect(stderr).toContain(
      "error: --permission must be auto, readonly or ask, got 'sometimes'\nRun 'nullrivet --help' for the options.\n",
    );
    // The help itself would push the error off screen.
    expect(stderr).not.toContain('Options:');
    expect(cli.events).toEqual([
      {
        v: 1,
        at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        type: 'error',
        message: "--permission must be auto, readonly or ask, got 'sometimes'",
        code: 'usage',
      },
    ]);
  }, 30_000);

  test('a task that cannot start names its cause, apart from the message', async () => {
    const cwd = tempDir();
    const { NULLRIVET_MODEL: _, ...withoutModel } = cliEnv(server);
    const noModel = startCli(['hello'], { env: withoutModel, cwd });
    expect((await noModel.finished).code).toBe(2);
    expect(noModel.events.at(-1)).toMatchObject({ type: 'error', code: 'model' });
    const noDirectory = startCli(['--cwd', join(cwd, 'missing'), 'hello'], {
      env: cliEnv(server),
      cwd,
    });
    expect((await noDirectory.finished).code).toBe(2);
    expect(noDirectory.events.at(-1)).toMatchObject({ type: 'error', code: 'usage' });
  }, 30_000);
});

describe('model list', () => {
  test('--list-models prints the catalog without a model, and without waiting for stdin', async () => {
    // stdin stays open: a run that read it would never end, so it is killed after a deadline.
    const child = Bun.spawn(cliCommand(['--list-models']), {
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const deadline = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]).finally(() => {
      clearTimeout(deadline);
      child.stdin.end();
    });
    expect(child.signalCode).toBeNull();
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toStartWith('MODEL ');
    expect(stdout).toContain('\nollama/qwen2.5-coder:7b ');
  }, 30_000);
});

describe('working directory', () => {
  test('a .env or bunfig.toml in the directory is neither loaded nor run', async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, '.env'), 'NULLRIVET_PERMISSION=not-a-mode\n');
    writeFileSync(join(cwd, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
    writeFileSync(
      join(cwd, 'preload.ts'),
      `await Bun.write(${JSON.stringify(join(cwd, 'ran'))}, 'x');\n`,
    );
    server.handle(() => ({ text: 'ok' }));
    const cli = startCli(['hello'], { env: cliEnv(server), cwd });
    const { code, stderr } = await cli.finished;
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(existsSync(join(cwd, 'ran'))).toBe(false);
  }, 30_000);
});

describe('terminal', () => {
  test.skipIf(Bun.which('python3') === null)(
    'the interactive session starts in a terminal and exits with /exit',
    async () => {
      server.handle(() => ({ text: 'ok' }));
      const cwd = tempDir();
      mkdirSync(join(cwd, 'sub'));
      const child = Bun.spawn(inTerminal(cliCommand([])), {
        env: { ...cliEnv(server), TERM: 'xterm-256color' },
        cwd,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      await Bun.sleep(1_500);
      child.stdin.write('/exit\r');
      child.stdin.flush();
      const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      expect(output).toContain('Type /help for commands');
    },
    30_000,
  );

  test.skipIf(Bun.which('python3') === null || process.platform !== 'linux')(
    'a session in a terminal ends once whoever drives the terminal is gone',
    async () => {
      const child = Bun.spawn(inTerminal(cliCommand([])), {
        env: { ...cliEnv(server), TERM: 'xterm-256color' },
        cwd: tempDir(),
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      await Bun.sleep(1_500);
      // The session, the terminal runner's child.
      const session = readdirSync('/proc')
        .filter((name) => /^\d+$/.test(name))
        .find((name) => {
          try {
            return (
              /^PPid:\s+(\d+)$/m.exec(readFileSync(`/proc/${name}/status`, 'utf8'))?.[1] ===
              String(child.pid)
            );
          } catch {
            // A process that ended while it was read.
            return false;
          }
        });
      expect(session).toBeDefined();
      // As when the test driving it is killed: its end of the terminal's input closes.
      child.stdin.end();
      await Promise.all([new Response(child.stdout).text(), child.exited]);
      const deadline = Date.now() + 5_000;
      while (existsSync(`/proc/${session}`) && Date.now() < deadline) await Bun.sleep(50);
      expect(existsSync(`/proc/${session}`)).toBe(false);
    },
    30_000,
  );

  test.skipIf(Bun.which('python3') === null)(
    'Ctrl+C twice on an idle session exits with code 0',
    async () => {
      const child = Bun.spawn(inTerminal(cliCommand([])), {
        env: { ...cliEnv(server), TERM: 'xterm-256color' },
        cwd: tempDir(),
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      await Bun.sleep(1_500);
      child.stdin.write('\x03');
      child.stdin.flush();
      await Bun.sleep(200);
      child.stdin.write('\x03');
      child.stdin.flush();
      const [, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
    },
    30_000,
  );

  // Starts a session, sends `prompt`, and waits until that turn has ended on screen, so a slash
  // command typed next is not refused.
  const interactiveSession = async (prompt: string) => {
    const child = Bun.spawn(inTerminal(cliCommand([])), {
      env: { ...cliEnv(server), TERM: 'xterm-256color' },
      cwd: tempDir(),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    let output = '';
    const reading = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
    })();
    const type = (text: string): void => {
      child.stdin.write(text);
      child.stdin.flush();
    };
    const until = async (check: () => boolean, ms = 10_000): Promise<boolean> => {
      const deadline = Date.now() + ms;
      while (!check() && Date.now() < deadline) await Bun.sleep(50);
      return check();
    };
    const requests = (count: number): Promise<boolean> =>
      until(() => server.requests.length >= count);
    // `Worked for` closes every turn that ends with done.
    const turnsEnded = (count: number): Promise<boolean> =>
      until(() => output.split('Worked for').length - 1 >= count);
    const exit = async (): Promise<{ code: number; output: string }> => {
      type('/exit\r');
      const code = await child.exited;
      await reading;
      return { code, output };
    };
    expect(await until(() => output.includes('Type /help for commands'))).toBe(true);
    type(`${prompt}\r`);
    expect(await turnsEnded(1)).toBe(true);
    return { type, until, requests, turnsEnded, exit, screen: () => output };
  };

  // A session whose first task starts `sleep <seconds>` in the background.
  const sessionWithJob = async (seconds: number) => {
    server.handle((request) => {
      const last = request.messages.at(-1);
      if (last?.role === 'user' && last.content.includes('<agent-note>Background job')) {
        return { text: 'reacted' };
      }
      if (last?.role === 'user' && last.content.includes('hello')) return { text: 'hi' };
      return toolMessages(request).length === 0
        ? { toolCalls: [{ name: 'bash_background', args: { command: `sleep ${seconds}` } }] }
        : { text: 'started' };
    });
    const session = await interactiveSession('start the job');
    expect(server.requests).toHaveLength(2);
    return session;
  };

  const isSubagentRequest = (request: ChatRequest | undefined): boolean =>
    request?.messages[0]?.role === 'system' && request.messages[0].content.includes('# Subagent');

  // A session whose first task delegates one investigation. The subagent's request is answered
  // only once `release` is called.
  const sessionWithSubagent = async () => {
    const gate = Promise.withResolvers<void>();
    server.handle(async (request) => {
      if (isSubagentRequest(request)) {
        await gate.promise;
        return { text: 'The parser is in src/parse.ts.' };
      }
      const last = request.messages.at(-1);
      if (last?.role === 'user' && last.content.includes('<agent-note>Subagent')) {
        return { text: 'reacted' };
      }
      if (last?.role === 'user' && last.content.includes('what now')) return { text: 'noted' };
      return toolMessages(request).length === 0
        ? {
            toolCalls: [
              {
                name: 'delegate',
                args: { title: 'find the parser', objective: 'Find the parser.' },
              },
            ],
          }
        : { text: 'delegated' };
    });
    const session = await interactiveSession('look into it');
    const parentRequests = (): ChatRequest[] =>
      server.requests.filter((request) => !isSubagentRequest(request));
    expect(parentRequests()).toHaveLength(2);
    return { ...session, parentRequests, release: () => gate.resolve() };
  };

  test.skipIf(Bun.which('python3') === null)(
    'a job that ends while the session is idle starts a turn of its own',
    async () => {
      const session = await sessionWithJob(0.5);
      expect(await session.turnsEnded(2)).toBe(true);
      expect(server.requests).toHaveLength(3);
      const last = server.requests[2]?.messages.at(-1);
      expect(last?.role).toBe('user');
      expect(last?.content).toMatch(/^<agent-note>Background job \S+ completed with exit code 0/);
      expect(last?.content).not.toContain('start the job');
      const { code, output } = await session.exit();
      expect(code).toBe(0);
      expect(output).toContain('Continuing on background events.');
    },
    30_000,
  );

  test.skipIf(Bun.which('python3') === null)(
    'after /clear and a new prompt, a job of the discarded conversation does not start a turn',
    async () => {
      const session = await sessionWithJob(2);
      // The footer counts the job while it runs.
      expect(await session.until(() => session.screen().includes('1 job'))).toBe(true);
      session.type('/clear\r');
      expect(await session.until(() => session.screen().includes('Conversation cleared.'))).toBe(
        true,
      );
      session.type('hello\r');
      expect(await session.turnsEnded(2)).toBe(true);
      // The job ends about 2s after it started; a turn would follow within the 250ms delay.
      await Bun.sleep(2_500);
      expect(server.requests).toHaveLength(3);
      expect(JSON.stringify(server.requests[2]?.messages)).not.toContain('Background job');
      expect((await session.exit()).code).toBe(0);
    },
    30_000,
  );

  test.skipIf(Bun.which('python3') === null)(
    'text being typed holds back the automatic turn, and the prompt then carries the event',
    async () => {
      const session = await sessionWithJob(0.5);
      session.type('what now');
      // The job ends about 0.5s after it started, while the text is still in the prompt.
      await Bun.sleep(1_500);
      expect(server.requests).toHaveLength(2);
      session.type('\r');
      expect(await session.turnsEnded(2)).toBe(true);
      await Bun.sleep(1_000);
      expect(server.requests).toHaveLength(3);
      const last = server.requests[2]?.messages.at(-1);
      expect(last?.content).toContain('what now');
      expect(last?.content).toContain('<agent-note>Background job');
      expect((await session.exit()).code).toBe(0);
    },
    30_000,
  );

  test.skipIf(Bun.which('python3') === null)(
    'a subagent that reports while the session is idle starts a turn with its report',
    async () => {
      const session = await sessionWithSubagent();
      expect(await session.until(() => session.screen().includes('Subagent find the parser'))).toBe(
        true,
      );
      // The footer counts the subagent and, once the turn that started it has ended, says how to
      // cancel it; the count can show while that turn still runs.
      expect(await session.until(() => session.screen().includes('1 subagent'))).toBe(true);
      expect(await session.until(() => session.screen().includes('esc to cancel subagents'))).toBe(
        true,
      );
      session.release();
      expect(await session.turnsEnded(2)).toBe(true);
      const requests = session.parentRequests();
      expect(requests).toHaveLength(3);
      const last = requests[2]?.messages.at(-1);
      expect(last?.role).toBe('user');
      expect(last?.content).toMatch(/^<agent-note>Subagent \S+ completed after 1 step/);
      expect(last?.content).toContain('Title: find the parser');
      expect(last?.content).toContain('The parser is in src/parse.ts.');
      const { code, output } = await session.exit();
      expect(code).toBe(0);
      expect(output).toContain('Continuing on background events.');
    },
    30_000,
  );

  test.skipIf(Bun.which('python3') === null)(
    'Esc on an idle session cancels its subagents without starting a turn',
    async () => {
      const session = await sessionWithSubagent();
      // The session is idle once the turn that started the subagent has ended; before, Esc
      // interrupts that turn instead.
      expect(await session.until(() => session.screen().includes('esc to cancel subagents'))).toBe(
        true,
      );
      session.type('\x1b');
      expect(
        await session.until(() => session.screen().includes('Background subagents cancelled.')),
      ).toBe(true);
      await Bun.sleep(1_000);
      expect(session.parentRequests()).toHaveLength(2);
      // The cancellation reaches the model with the next prompt.
      session.type('what now\r');
      expect(await session.turnsEnded(2)).toBe(true);
      const last = session.parentRequests()[2]?.messages.at(-1);
      expect(last?.content).toMatch(/<agent-note>Subagent \S+ cancelled \(cancelled\)/);
      expect(last?.content).toContain('what now');
      session.release();
      expect((await session.exit()).code).toBe(0);
    },
    30_000,
  );

  test.skipIf(Bun.which('python3') === null)(
    'Shift+Tab steps the session to ask, then to readonly, before the next tool call',
    async () => {
      server.handle(
        toolsThenText([{ name: 'write_file', args: { path: 'created.txt', content: 'x' } }]),
      );
      const cwd = tempDir();
      const child = Bun.spawn(inTerminal(cliCommand(['--session', 's.json'])), {
        env: { ...cliEnv(server), TERM: 'xterm-256color' },
        cwd,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      await Bun.sleep(1_500);
      for (let press = 0; press < 2; press++) {
        child.stdin.write('\x1b[Z');
        child.stdin.flush();
        await Bun.sleep(300);
      }
      child.stdin.write('create the file\r');
      child.stdin.flush();
      await Bun.sleep(1_500);
      child.stdin.write('/exit\r');
      child.stdin.flush();
      const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      expect(output).toContain('Execution mode set to ask; it applies from the next tool call.');
      expect(output).toContain('readonly mode on');
      expect(output).toContain(
        'Execution mode set to readonly; it applies from the next tool call.',
      );
      expect(existsSync(join(cwd, 'created.txt'))).toBe(false);
      const results = toolMessages(server.requests.at(-1)).map((m) => m.content);
      expect(results).toHaveLength(1);
      expect(results[0]).toContain('[policy.denied]');
      expect(JSON.parse(readFileSync(join(cwd, 's.json'), 'utf8')).mode).toBe('readonly');
    },
    30_000,
  );

  test.skipIf(Bun.which('python3') === null)(
    'a prompt of a saved session is recalled with ↑ and sent again',
    async () => {
      server.handle(() => ({ text: 'ok' }));
      const cwd = tempDir();
      const first = startCli(['--session', 's.json', 'the first prompt'], {
        env: cliEnv(server),
        cwd,
      });
      expect((await first.finished).code).toBe(0);
      const child = Bun.spawn(inTerminal(cliCommand(['--session', 's.json'])), {
        env: { ...cliEnv(server), TERM: 'xterm-256color' },
        cwd,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      await Bun.sleep(1_500);
      child.stdin.write('\x1b[A');
      child.stdin.flush();
      await Bun.sleep(300);
      child.stdin.write('\r');
      child.stdin.flush();
      await Bun.sleep(1_500);
      child.stdin.write('/exit\r');
      child.stdin.flush();
      const [, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      expect(server.requests).toHaveLength(2);
      const prompts = (server.requests[1]?.messages ?? []).filter(
        (m) => m.role === 'user' && m.content.includes('the first prompt'),
      );
      expect(prompts).toHaveLength(2);
      expect(JSON.parse(readFileSync(join(cwd, 's.json'), 'utf8')).history).toEqual([
        'the first prompt',
        '/exit',
      ]);
    },
    30_000,
  );

  test.skipIf(Bun.which('python3') === null)(
    'a recalled prompt reaches the terminal without its escape sequences',
    async () => {
      server.handle(() => ({ text: 'ok' }));
      const cwd = tempDir();
      const first = startCli(['--session', 's.json', 'say \x1b]0;injected\x07hello'], {
        env: cliEnv(server),
        cwd,
      });
      expect((await first.finished).code).toBe(0);
      const child = Bun.spawn(inTerminal(cliCommand(['--session', 's.json'])), {
        env: { ...cliEnv(server), TERM: 'xterm-256color' },
        cwd,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      await Bun.sleep(1_500);
      child.stdin.write('\x1b[A');
      child.stdin.flush();
      await Bun.sleep(300);
      // Ctrl+C clears the recalled prompt without sending it.
      child.stdin.write('\x03');
      child.stdin.flush();
      await Bun.sleep(200);
      child.stdin.write('/exit\r');
      child.stdin.flush();
      const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      expect(output).toContain('say hello');
      expect(output).not.toContain('\x1b]0;injected');
    },
    30_000,
  );

  test.skipIf(Bun.which('python3') === null)(
    'leaving the interactive session in the middle of a turn still saves the session',
    async () => {
      // The command ignores SIGTERM, so after the first Ctrl+C the turn keeps running for the
      // grace period before SIGKILL; the second Ctrl+C leaves during it.
      const sleep = uniqueSleep();
      server.handle(toolsThenText([{ name: 'bash', args: { command: `trap '' TERM; ${sleep}` } }]));
      const cwd = tempDir();
      const child = Bun.spawn(inTerminal(cliCommand(['--session', 's.json'])), {
        env: { ...cliEnv(server), TERM: 'xterm-256color' },
        cwd,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      await Bun.sleep(1_500);
      child.stdin.write('a prompt worth keeping\r');
      child.stdin.flush();
      await Bun.sleep(1_000);
      expect(processRunning(sleep)).toBe(true);
      // Ctrl+C twice: interrupt the turn, then leave while it is still stopping.
      child.stdin.write('\x03');
      child.stdin.flush();
      await Bun.sleep(200);
      child.stdin.write('\x03');
      child.stdin.flush();
      const [, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(130);
      expect(readFileSync(join(cwd, 's.json'), 'utf8')).toContain('a prompt worth keeping');
      Bun.spawnSync(['pkill', '-KILL', '-f', sleep]);
    },
    30_000,
  );

  // The step's checkpoint comes after its tool results, so a turn whose command still runs has
  // saved nothing yet: only the save made as the session closes keeps its prompt.
  for (const [signal, status] of [
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const) {
    test.skipIf(Bun.which('python3') === null)(
      `${signal} in the middle of a turn saves the session before the process exits`,
      async () => {
        const sleep = uniqueSleep();
        server.handle(toolsThenText([{ name: 'bash', args: { command: sleep } }]));
        const cwd = tempDir();
        const child = Bun.spawn(inTerminal(cliCommand(['--session', 's.json'])), {
          env: { ...cliEnv(server), TERM: 'xterm-256color' },
          cwd,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        await Bun.sleep(1_500);
        child.stdin.write('a prompt worth keeping\r');
        child.stdin.flush();
        await Bun.sleep(1_000);
        expect(processRunning(sleep)).toBe(true);
        // The runner's only child is nullrivet: the shell before it replaced itself with it.
        const pid = Number(
          new TextDecoder().decode(Bun.spawnSync(['pgrep', '-P', String(child.pid)]).stdout),
        );
        expect(pid).toBeGreaterThan(0);
        process.kill(pid, signal);
        const [, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
        expect(code).toBe(status);
        expect(readFileSync(join(cwd, 's.json'), 'utf8')).toContain('a prompt worth keeping');
        expect(await processGone(sleep)).toBe(true);
      },
      30_000,
    );
  }
});
