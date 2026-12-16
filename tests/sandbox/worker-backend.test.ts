import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BackendLostError,
  dispatchToolCall,
  executeToolCall,
  ToolNotRunError,
} from '../../src/agent/tool-broker.ts';
import { parseHostMessage, parseWorkerMessage } from '../../src/sandbox/protocol.ts';
import { WorkerBackend, type WorkerBackendOptions } from '../../src/sandbox/worker-backend.ts';
import { workerCommand } from '../../src/sandbox/worker-command.ts';
import { BUILTIN_TOOLS } from '../../src/tools/index.ts';
import { createJobTools } from '../../src/tools/jobs.ts';
import type { Tool } from '../../src/tools/types.ts';
import { MAX_REPLACED_BYTES } from '../../src/tools/write-file.ts';

// The worker makes itself non-dumpable through prctl, which exists on Linux only.
const linux = process.platform === 'linux';
const FAKE_WORKER = join(import.meta.dir, 'fake-worker.ts');

const tool = (name: string): Tool => {
  const found = BUILTIN_TOOLS.find((t) => t.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
};

const env = (extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: tmpdir(),
  ...extra,
});

const realWorker = (tools: string[], expected = tools): WorkerBackendOptions => ({
  launch: { command: workerCommand(tools), env: env() },
  tools: expected,
});

const fakeWorker = (scenario: string, options: Partial<WorkerBackendOptions> = {}) =>
  WorkerBackend.start({
    launch: {
      command: [process.execPath, '--no-env-file', '--config=/dev/null', FAKE_WORKER],
      env: env({ FAKE_SCENARIO: scenario }),
    },
    tools: ['read_file'],
    ...options,
  });

const context = (signal = new AbortController().signal) => ({ cwd: '/', signal });

const started: WorkerBackend[] = [];
const track = (backend: WorkerBackend): WorkerBackend => {
  started.push(backend);
  return backend;
};
afterAll(async () => {
  await Promise.all(started.map((backend) => backend.close()));
});

const previewWorker = (scenario: string, previewTimeoutMs?: number) =>
  WorkerBackend.start({
    launch: {
      command: [process.execPath, '--no-env-file', '--config=/dev/null', FAKE_WORKER],
      env: env({ FAKE_SCENARIO: scenario, FAKE_TOOLS: 'write_file' }),
    },
    tools: ['write_file'],
    ...(previewTimeoutMs === undefined ? {} : { previewTimeoutMs }),
  }).then(track);

const replacing = { path: '/project/a.txt', content: 'new line\n' };

const waitFor = async (check: () => boolean, ms = 5_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await Bun.sleep(10);
};

describe("the worker's results", () => {
  test("mark a result that is not the tool's own with ran false, and take no other value", () => {
    const result = { content: 'error [input.invalid]: x', isError: true };
    const line = (extra: Record<string, unknown>) =>
      parseWorkerMessage(JSON.stringify({ type: 'tool.result', id: 'c1', result, ...extra }));
    expect(line({})).toEqual({ ok: true, message: { type: 'tool.result', id: 'c1', result } });
    expect(line({ ran: false })).toEqual({
      ok: true,
      message: { type: 'tool.result', id: 'c1', result, ran: false },
    });
    expect(line({ ran: true }).ok).toBe(false);
    expect(line({ ran: 'false' }).ok).toBe(false);
  });
});

describe('WorkerBackend previews', () => {
  test('takes from the worker only a replaced file of a known shape, within the limit', () => {
    const line = (replaced: unknown, extra: Record<string, unknown> = {}) =>
      parseWorkerMessage(JSON.stringify({ type: 'tool.previewed', id: 'p1', replaced, ...extra }));
    expect(line({ kind: 'text', text: 'a\n' })).toEqual({
      ok: true,
      message: { type: 'tool.previewed', id: 'p1', replaced: { kind: 'text', text: 'a\n' } },
    });
    expect(line(null).ok).toBe(true);
    expect(line({ kind: 'absent' }).ok).toBe(true);
    expect(line({ kind: 'unreadable', reason: 'binary' }).ok).toBe(true);
    expect(line({ kind: 'text', text: 'x'.repeat(MAX_REPLACED_BYTES + 1) })).toEqual({
      ok: false,
      reason: 'a malformed replaced file',
    });
    expect(line({ kind: 'absent', text: 'x' }).ok).toBe(false);
    expect(line({ kind: 'diff', hunks: [] }).ok).toBe(false);
    expect(line({ kind: 'absent' }, { more: 1 }).ok).toBe(false);
    expect(
      parseHostMessage(
        JSON.stringify({ type: 'tool.preview', id: 'p1', name: 'write_file', input: {}, cwd: '/' }),
      ),
    ).toEqual({ type: 'tool.preview', id: 'p1', name: 'write_file', input: {}, cwd: '/' });
  });

  test('returns the file the worker read, and nothing for a tool that reads none', async () => {
    const backend = await previewWorker('preview-text');
    expect(await backend.replacedFile(tool('write_file'), replacing, context())).toEqual({
      kind: 'text',
      text: 'old line\n',
    });
    expect(await backend.replacedFile(tool('read_file'), { path: '/a' }, context())).toBeNull();
    expect(backend.failure()).toBeNull();
  });

  test('gives up a read the worker does not answer in time, or that is interrupted, and drops its late answer', async () => {
    const backend = await previewWorker('preview-late', 100);
    expect(await backend.replacedFile(tool('write_file'), replacing, context())).toBeNull();
    const controller = new AbortController();
    const waiting = backend.replacedFile(tool('write_file'), replacing, context(controller.signal));
    controller.abort();
    expect(await waiting).toBeNull();
    // The call makes the worker send both answers, before the call's result.
    expect((await backend.execute(tool('write_file'), replacing, context())).content).toBe(
      'ran write_file',
    );
    expect(backend.failure()).toBeNull();
  });

  for (const [scenario, reason] of [
    ['preview-unknown-id', 'the worker sent a preview for an unknown id p999'],
    ['preview-malformed', 'the worker broke the protocol: a malformed replaced file'],
    ['preview-unknown-reason', 'the worker broke the protocol: a malformed replaced file'],
  ] as const) {
    test(`${scenario}: the backend is lost`, async () => {
      const backend = await previewWorker(scenario, 2_000);
      const read = backend.replacedFile(tool('write_file'), replacing, context());
      await waitFor(() => backend.failure() !== null);
      expect(backend.failure()).toBe(reason);
      expect(await read).toBeNull();
    });
  }
});

describe.if(linux)('WorkerBackend with the real worker', () => {
  test('reads the file a write would replace, as the worker sees it', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'nullrivet-worker-')));
    try {
      await writeFile(join(dir, 'a.txt'), 'old\n');
      await writeFile(join(dir, 'b.bin'), new Uint8Array([1, 0, 2]));
      const backend = track(await WorkerBackend.start(realWorker(['write_file'])));
      const read = (path: string) =>
        backend.replacedFile(
          tool('write_file'),
          { path, content: 'x' },
          { ...context(), cwd: dir },
        );
      expect(await read('a.txt')).toEqual({ kind: 'text', text: 'old\n' });
      expect(await read('b.bin')).toEqual({ kind: 'unreadable', reason: 'binary' });
      expect(await read('new.txt')).toEqual({ kind: 'absent' });
      expect(await read('.')).toEqual({ kind: 'unreadable', reason: 'not_a_file' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('runs tools in the worker and refuses calls once closed', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'nullrivet-worker-')));
    try {
      await writeFile(join(dir, 'a.txt'), 'hello from a file\n');
      const backend = await WorkerBackend.start(realWorker(['read_file', 'bash']));
      const read = await backend.execute(
        tool('read_file'),
        { path: join(dir, 'a.txt') },
        context(),
      );
      expect(read.content).toContain('hello from a file');
      expect(read.isError).toBe(false);
      const ran = await backend.execute(tool('bash'), { command: 'echo "pid $$"' }, context());
      expect(ran.content).toMatch(/pid \d+/);
      expect(backend.failure()).toBeNull();
      await backend.close();
      expect(backend.failure()).toBe('the sandbox was closed');
      await expect(backend.execute(tool('read_file'), { path: '/' }, context())).rejects.toThrow(
        BackendLostError,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('gives its commands the variables the host sends on the protocol', async () => {
    const proxy = 'http://nullrivet:0123abcd@127.0.0.1:3128';
    const backend = track(
      await WorkerBackend.start({
        ...realWorker(['bash']),
        environment: { HTTPS_PROXY: proxy, NO_PROXY: 'direct.example' },
      }),
    );
    const ran = await backend.execute(
      tool('bash'),
      { command: 'echo "$HTTPS_PROXY $NO_PROXY"' },
      context(),
    );
    expect(ran.content).toContain(`${proxy} direct.example`);
  });

  test('starts no worker whose environment the worker would refuse', async () => {
    await expect(
      WorkerBackend.start({
        ...realWorker(['bash']),
        environment: { NO_PROXY: 'a'.repeat(64 * 1024 + 1) },
      }),
    ).rejects.toThrow(
      'the worker would refuse its environment: NO_PROXY is longer than 65536 characters',
    );
    await expect(
      WorkerBackend.start({ ...realWorker(['bash']), environment: { PATH: '/tmp' } }),
    ).rejects.toThrow(
      'the worker would refuse its environment: PATH is not a variable the worker takes',
    );
  });

  test('takes from the host only the variables of the proxy', () => {
    const line = (variables: unknown) =>
      parseHostMessage(JSON.stringify({ type: 'worker.environment', variables }));
    expect(line({ HTTP_PROXY: 'a', https_proxy: 'b', no_proxy: 'c' })).toEqual({
      type: 'worker.environment',
      variables: { HTTP_PROXY: 'a', https_proxy: 'b', no_proxy: 'c' },
    });
    expect(line({ LD_PRELOAD: '/tmp/x.so' })).toBeNull();
    expect(line({ PATH: '/tmp' })).toBeNull();
    expect(line({ HTTP_PROXY: 1 })).toBeNull();
    expect(line({ HTTP_PROXY: 'a\0b' })).toBeNull();
    expect(line(['HTTP_PROXY'])).toBeNull();
    expect(
      parseHostMessage(JSON.stringify({ type: 'worker.environment', variables: {}, more: 1 })),
    ).toBeNull();
  });

  test('refuses to start when the worker offers other tools than expected', async () => {
    await expect(
      WorkerBackend.start(realWorker(['read_file'], ['read_file', 'bash'])),
    ).rejects.toThrow('the worker offered read_file instead of read_file, bash');
  });

  test('refuses to start when the worker reports an error, with its message', async () => {
    await expect(WorkerBackend.start(realWorker(['nope']))).rejects.toThrow(
      'the worker reported: the worker has no tool named nope',
    );
  });

  test('returns the real result of a cancelled command', async () => {
    const backend = track(await WorkerBackend.start(realWorker(['bash'])));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const result = await backend.execute(
      tool('bash'),
      { command: 'sleep 30' },
      context(controller.signal),
    );
    expect(result.content).toContain('aborted');
    expect(backend.failure()).toBeNull();
  });

  test('a cancelled command that leaves a process holding its output still returns in time', async () => {
    const backend = track(await WorkerBackend.start(realWorker(['bash'])));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const startedAt = Date.now();
    const result = await backend.execute(
      tool('bash'),
      { command: 'setsid sh -c \'trap "" TERM; sleep 8\' & sleep 30' },
      context(controller.signal),
    );
    expect(result.isError).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(7_000);
    expect(backend.failure()).toBeNull();
  }, 15_000);

  test('a call to a tool the worker does not run is refused without losing the backend', async () => {
    const backend = track(await WorkerBackend.start(realWorker(['read_file'])));
    const refused = backend.execute(tool('bash'), { command: 'true' }, context());
    await expect(refused).rejects.toThrow(ToolNotRunError);
    const outcome = await dispatchToolCall(
      { id: 'c', name: 'bash', input: { command: 'true' } },
      {
        tools: new Map([['bash', tool('bash')]]),
        mode: 'auto',
        cwd: '/',
        signal: new AbortController().signal,
        backend,
      },
    );
    expect(outcome.ran).toBe(false);
    expect(outcome.result.meta?.errorCode).toBe('sandbox.unsupported');
    expect(backend.failure()).toBeNull();
  });

  test('a call whose tool threw in the worker did not run, and one the tool answered did', async () => {
    const backend = track(await WorkerBackend.start(realWorker(['read_file'])));
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'nullrivet-worker-')));
    try {
      await writeFile(join(dir, 'app.log'), 'worker idle\n');
      const read = (input: Record<string, unknown>) =>
        dispatchToolCall(
          { id: 'c', name: 'read_file', input },
          {
            tools: new Map([['read_file', tool('read_file')]]),
            mode: 'auto',
            cwd: dir,
            signal: new AbortController().signal,
            backend,
          },
        );
      const threw = await read({ path: 'app.log', limit: 0 });
      expect(threw.ran).toBe(false);
      expect(threw.result.meta?.errorCode).toBe('input.invalid');
      const missing = await read({ path: 'absent.log' });
      expect(missing.ran).toBe(true);
      expect(missing.result.isError).toBe(true);
      const answered = await read({ path: 'app.log' });
      expect(answered.ran).toBe(true);
      expect(answered.result.content).toContain('worker idle');
      expect(backend.failure()).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a result over the protocol bounds is held to them instead of losing the backend', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'nullrivet-worker-')));
    try {
      const backend = track(await WorkerBackend.start(realWorker(['git'])));
      // git reports every path it was given as touched, here more than the protocol carries.
      const paths = Array.from({ length: 70 }, (_, i) => `file-${i}.txt`);
      const result = await backend.execute(
        tool('git'),
        { subcommand: 'diff', paths },
        { cwd: dir, signal: new AbortController().signal },
      );
      expect(backend.failure()).toBeNull();
      expect(result.touchedPaths?.length).toBe(64);
      expect(result.touchedPaths?.[0]).toBe(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a worker killed during a call fails it as lost, and the broker refuses the next', async () => {
    const backend = track(await WorkerBackend.start(realWorker(['bash'])));
    const pending = backend.execute(tool('bash'), { command: 'kill -9 $PPID; sleep 5' }, context());
    await expect(pending).rejects.toThrow(BackendLostError);
    expect(backend.failure()).toMatch(/^the worker (exited|closed)/);
    const next = await executeToolCall(
      { id: 'c', name: 'bash', input: { command: 'true' } },
      {
        tools: new Map([['bash', tool('bash')]]),
        mode: 'auto',
        cwd: '/',
        signal: new AbortController().signal,
        backend,
      },
    );
    expect(next.meta?.errorCode).toBe('sandbox.lost');
  });
});

describe.if(linux)("WorkerBackend's loss, as it tells its owner", () => {
  test('is told once, with why, for a worker killed or breaking the protocol, and never for its close', async () => {
    const told: string[] = [];
    const killed = track(
      await WorkerBackend.start({
        ...realWorker(['bash']),
        onLost: (reason) => told.push(reason),
      }),
    );
    await expect(
      killed.execute(tool('bash'), { command: 'kill -9 $PPID; sleep 5' }, context()),
    ).rejects.toThrow(BackendLostError);
    await expect(killed.execute(tool('bash'), { command: 'true' }, context())).rejects.toThrow(
      BackendLostError,
    );
    await killed.close();
    expect(told).toEqual([killed.failure() ?? '']);
    expect(told[0]).toMatch(/^the worker|^the protocol descriptor failed/);

    const broken: string[] = [];
    const violating = track(
      await fakeWorker('malformed', { onLost: (reason) => broken.push(reason) }),
    );
    await expect(violating.execute(tool('read_file'), { path: '/' }, context())).rejects.toThrow(
      BackendLostError,
    );
    expect(broken).toEqual([expect.stringContaining('the worker broke the protocol')]);

    const closed: string[] = [];
    const ending = await WorkerBackend.start({
      ...realWorker(['bash']),
      onLost: (reason) => closed.push(reason),
    });
    await ending.close();
    expect(closed).toEqual([]);
    expect(ending.failure()).toBe('the sandbox was closed');
  });

  test('is not told for a start that fails, which the caller undoes', async () => {
    const told: string[] = [];
    await expect(
      fakeWorker('stderr-then-exit', { onLost: (reason) => told.push(reason) }),
    ).rejects.toThrow(/the worker/);
    expect(told).toEqual([]);
  });
});

describe.if(linux)('WorkerBackend with a worker that breaks the protocol', () => {
  const violations: [string, string][] = [
    ['malformed', 'the worker broke the protocol: a line that is not a JSON object'],
    ['oversized', 'the worker sent a line over the size limit'],
    ['unknown-id', 'the worker sent a result for an unknown call id other'],
    ['job-event', 'the worker broke the protocol: a malformed job.event message'],
    ['job-started', 'the worker sent job.started, but it runs no background jobs'],
    ['unknown-type', 'the worker broke the protocol: a message of an unknown type'],
    ['relative-path', 'touchedPaths holds a path that is not absolute and normalized'],
    ['large-meta', 'the result meta is too large'],
    ['deep-meta', 'the worker broke the protocol: the result meta nests deeper than 32 levels'],
    ['extra-field', 'the worker broke the protocol: the result has unknown or missing fields'],
    [
      'host-mark',
      'the worker broke the protocol: the result meta holds mcp, which only the host sets',
    ],
  ];
  for (const [scenario, reason] of violations) {
    test(`${scenario}: the backend is lost and the call fails`, async () => {
      const backend = track(await fakeWorker(scenario));
      await expect(backend.execute(tool('read_file'), { path: '/' }, context())).rejects.toThrow(
        BackendLostError,
      );
      expect(backend.failure()).toContain(reason);
    });
  }

  test('a job message from a worker without jobs is reported once, as it was sent', async () => {
    const backend = track(await fakeWorker('job-started'));
    await expect(backend.execute(tool('read_file'), { path: '/' }, context())).rejects.toThrow(
      BackendLostError,
    );
    expect(backend.failure()).toBe('the worker sent job.started, but it runs no background jobs');
  });

  test('a second result for the same call is a violation', async () => {
    const backend = track(await fakeWorker('duplicate'));
    const first = await backend.execute(tool('read_file'), { path: '/' }, context());
    expect(first.content).toBe('first');
    // The second result arrives right after the first.
    await Bun.sleep(100);
    expect(backend.failure()).toContain('a result for an unknown call id');
  });

  // The worker of a session with jobs, offering bash_background beside read_file.
  const jobWorker = (scenario: string) =>
    fakeWorker(scenario, {
      launch: {
        command: [process.execPath, '--no-env-file', '--config=/dev/null', FAKE_WORKER],
        env: env({ FAKE_SCENARIO: scenario, FAKE_TOOLS: 'read_file,bash_background' }),
      },
      tools: ['read_file', 'bash_background'],
      jobs: true,
    });
  const background = createJobTools(null, 'one-shot').find(
    (t) => t.name === 'bash_background',
  ) as Tool;

  const forgedStarts: [string, string, string][] = [
    ['job-started-without-call', 'read_file', 'a malformed job.started message'],
    [
      'job-started-by-no-call',
      'read_file',
      'job 0123456789abcdef-1 was started by call c999, which is not under way',
    ],
    [
      'job-started',
      'read_file',
      'job 0123456789abcdef-1 was started by call 1, of read_file, which starts no job',
    ],
    ['job-started-twice', 'bash_background', 'call 1 started a second job, 0123456789abcdef-2'],
  ];
  for (const [scenario, name, reason] of forgedStarts) {
    test(`${scenario}: a job not started by a call of bash_background under way loses the backend`, async () => {
      const backend = track(await jobWorker(scenario));
      const called = name === 'bash_background' ? background : tool(name);
      await expect(backend.execute(called, { command: 'true' }, context())).rejects.toThrow(
        BackendLostError,
      );
      expect(backend.failure()).toContain(reason);
      expect(backend.jobs?.startedCount ?? 0).toBeLessThanOrEqual(1);
    });
  }

  test('worker.ready twice is a violation', async () => {
    const backend = track(await fakeWorker('ready-twice'));
    await Bun.sleep(100);
    expect(backend.failure()).toContain('worker.ready twice');
  });

  test('jobs.stopped unasked is a violation', async () => {
    const backend = track(await fakeWorker('unasked-jobs-stopped'));
    await Bun.sleep(100);
    expect(backend.failure()).toContain('jobs.stopped without being asked');
  });

  test('a stop of the jobs the worker does not confirm loses it, in the time it was given', async () => {
    // The fake worker answers nothing but tool calls.
    const backend = track(await fakeWorker('echo'));
    await expect(backend.stopJobs(300)).rejects.toThrow(
      'the worker did not confirm the jobs ended within 300 ms',
    );
    expect(backend.failure()).toContain('the worker did not confirm the jobs ended');
  });

  test('a stop of the jobs under way ends with the worker', async () => {
    const backend = track(await fakeWorker('echo'));
    const stopping = backend.stopJobs(10_000).then(
      () => 'stopped',
      (error: Error) => error.message,
    );
    const started = Date.now();
    await backend.close();
    expect(await stopping).toBe('the sandbox was closed');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test('a worker that never gets ready is stopped, with the time it was given', async () => {
    await expect(fakeWorker('no-ready', { readyTimeoutMs: 300 })).rejects.toThrow(
      'the worker was not ready within 300 ms',
    );
  });

  test('a worker that exits before ready reports its diagnostics', async () => {
    await expect(fakeWorker('stderr-then-exit')).rejects.toThrow(
      /the worker (exited with code 3|closed its protocol descriptor).*setting up the namespace failed/,
    );
  });

  test('a call that runs past its time limit is cancelled, and loses the backend when that goes unanswered', async () => {
    const backend = track(
      await WorkerBackend.start({
        launch: {
          command: [process.execPath, '--no-env-file', '--config=/dev/null', FAKE_WORKER],
          env: env({ FAKE_SCENARIO: 'ignore-cancel', FAKE_TOOLS: 'bash' }),
        },
        tools: ['bash'],
        cancelGraceMs: 200,
      }),
    );
    const started = Date.now();
    await expect(
      backend.execute(tool('bash'), { command: 'sleep 1', timeout_ms: 100 }, context()),
    ).rejects.toThrow(
      'bash did not return within 200 ms of its cancellation, past its time limit of 100 ms',
    );
    // Its limit, the grace a command killed at it takes, then the grace of its cancellation.
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test('a call whose cancellation goes unanswered loses the backend after the grace', async () => {
    const backend = track(await fakeWorker('ignore-cancel', { cancelGraceMs: 200 }));
    const controller = new AbortController();
    const pending = backend.execute(tool('read_file'), { path: '/' }, context(controller.signal));
    controller.abort();
    await expect(pending).rejects.toThrow(
      'read_file did not return within 200 ms of its cancellation',
    );
  });
});

describe.if(linux)('background jobs in the worker', () => {
  const jobTools = createJobTools(null, 'one-shot');
  const jobTool = (name: string): Tool => {
    const found = jobTools.find((t) => t.name === name);
    if (found === undefined) throw new Error(`no tool ${name}`);
    return found;
  };
  const startWithJobs = async () => {
    const tools = ['bash', ...jobTools.map((t) => t.name)];
    const backend = track(
      await WorkerBackend.start({
        launch: { command: workerCommand(tools, 'one-shot'), env: env() },
        tools,
        jobs: true,
      }),
    );
    const jobs = backend.jobs;
    if (jobs === undefined) throw new Error('no job projection');
    return { backend, jobs };
  };
  const waitUntil = async (check: () => boolean, ms = 10_000): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (!check() && Date.now() < deadline) await Bun.sleep(20);
    return check();
  };
  const jobIdOf = (content: string): string => {
    const match = /Started background job (\S+) /.exec(content);
    if (match?.[1] === undefined) throw new Error(`no job id in: ${content}`);
    return match[1];
  };

  test('a job is known before its start returns, and its end arrives as it happens', async () => {
    const { backend, jobs } = await startWithJobs();
    const result = await backend.execute(
      jobTool('bash_background'),
      { command: 'echo hi; sleep 0.2' },
      context(),
    );
    const id = jobIdOf(result.content);
    expect(jobs.startedCount).toBe(1);
    expect(jobs.running()).toBe(1);
    expect(await waitUntil(() => jobs.pendingEvents().length === 1)).toBe(true);
    expect(jobs.pendingEvents()[0]).toMatchObject({
      type: 'job.finished',
      jobId: id,
      status: 'completed',
    });
    expect(jobs.running()).toBe(0);
  });

  test('stops every job on request, confirmed, and the worker goes on', async () => {
    const { backend, jobs } = await startWithJobs();
    for (const command of ['sleep 30', "trap '' TERM; sleep 30"]) {
      await backend.execute(jobTool('bash_background'), { command }, context());
    }
    expect(jobs.running()).toBe(2);
    await backend.stopJobs();
    expect(await waitUntil(() => jobs.running() === 0, 2_000)).toBe(true);
    // With nothing to stop, at once; and the worker still runs tools.
    await backend.stopJobs();
    const echoed = await backend.execute(tool('bash'), { command: 'echo after' }, context());
    expect(echoed.content).toContain('after');
    expect(backend.failure()).toBeNull();
  }, 30_000);

  test('stops a job whose start the worker received before the stop', async () => {
    const { backend, jobs } = await startWithJobs();
    const starting = backend.execute(
      jobTool('bash_background'),
      { command: 'sleep 30' },
      context(),
    );
    await backend.stopJobs();
    await starting;
    expect(await waitUntil(() => jobs.running() === 0, 2_000)).toBe(true);
    expect(backend.failure()).toBeNull();
  }, 30_000);

  test('stops a job still starting when the stop arrives in the same read', async () => {
    // The protocol spoken directly: both lines in one write, so the worker reads them together.
    const tools = ['bash', ...jobTools.map((t) => t.name)];
    const [file, ...args] = workerCommand(tools, 'one-shot');
    const child = spawn(file as string, args, {
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
      env: env(),
    });
    const lines: Record<string, unknown>[] = [];
    let buffer = '';
    (child.stdio[4] as NodeJS.ReadableStream).on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
        lines.push(JSON.parse(buffer.slice(0, end)));
        buffer = buffer.slice(end + 1);
      }
    });
    const seen = async (type: string): Promise<void> => {
      const deadline = Date.now() + 15_000;
      while (!lines.some((line) => line.type === type) && Date.now() < deadline)
        await Bun.sleep(20);
    };
    const toWorker = child.stdio[3] as NodeJS.WritableStream;
    try {
      await seen('worker.ready');
      toWorker.write(
        `${JSON.stringify({ type: 'tool.execute', id: '1', name: 'bash_background', input: { command: 'sleep 30' }, cwd: '/' })}\n${JSON.stringify({ type: 'jobs.stop' })}\n`,
      );
      await seen('jobs.stopped');
      const stopped = lines.findIndex((line) => line.type === 'jobs.stopped');
      expect(lines[stopped]).toEqual({ type: 'jobs.stopped', running: 0 });
      // The job the call started ended before the stop was confirmed.
      const finished = lines
        .slice(0, stopped)
        .some(
          (line) =>
            line.type === 'job.event' &&
            (line.event as { type?: string } | undefined)?.type === 'job.finished',
        );
      expect(finished).toBe(true);
    } finally {
      // The worker ends what it started on shutdown; killed, it would leave its jobs behind.
      const exited = new Promise((resolve) => child.once('exit', resolve));
      toWorker.write(`${JSON.stringify({ type: 'worker.shutdown' })}\n`);
      await Promise.race([exited, Bun.sleep(5_000)]);
      child.kill('SIGKILL');
    }
  }, 30_000);

  test('a job ready and ended in one chunk gives a single note', async () => {
    const { backend, jobs } = await startWithJobs();
    await backend.execute(
      jobTool('bash_background'),
      { command: 'echo READY', ready_pattern: 'READY' },
      context(),
    );
    expect(await waitUntil(() => jobs.running() === 0)).toBe(true);
    expect(jobs.pendingEvents().map((event) => event.type)).toEqual(['job.finished']);
  });

  test('a job shown by bash_jobs or bash_kill leaves no note to repeat it', async () => {
    const { backend, jobs } = await startWithJobs();
    const quick = jobIdOf(
      (await backend.execute(jobTool('bash_background'), { command: 'sleep 0.3' }, context()))
        .content,
    );
    const waited = await backend.execute(
      jobTool('bash_jobs'),
      { id: quick, wait_ms: 5_000 },
      context(),
    );
    expect(waited.content).toContain('completed with exit code 0');
    const slow = jobIdOf(
      (await backend.execute(jobTool('bash_background'), { command: 'sleep 30' }, context()))
        .content,
    );
    const killed = await backend.execute(jobTool('bash_kill'), { id: slow }, context());
    expect(killed.content).toContain('was stopped with bash_kill');
    expect(jobs.running()).toBe(0);
    expect(jobs.pendingEvents()).toEqual([]);
  });

  test('an end arriving during another call, and a read during a wait, are handled in order', async () => {
    const { backend, jobs } = await startWithJobs();
    const quick = jobIdOf(
      (await backend.execute(jobTool('bash_background'), { command: 'sleep 0.2' }, context()))
        .content,
    );
    // The job ends while this command runs; its event is received before the command's result.
    const ran = await backend.execute(
      tool('bash'),
      { command: 'sleep 0.6; echo after' },
      context(),
    );
    expect(ran.content).toContain('after');
    expect(jobs.pendingEvents()).toMatchObject([{ type: 'job.finished', jobId: quick }]);
    const slow = jobIdOf(
      (await backend.execute(jobTool('bash_background'), { command: 'sleep 0.5' }, context()))
        .content,
    );
    const waiting = backend.execute(jobTool('bash_jobs'), { id: slow, wait_ms: 5_000 }, context());
    const echoed = await backend.execute(tool('bash'), { command: 'echo meanwhile' }, context());
    expect(echoed.content).toContain('meanwhile');
    expect(jobs.running()).toBe(1);
    expect((await waiting).content).toContain('completed with exit code 0');
    expect(jobs.running()).toBe(0);
  });

  test('a job the worker forgets as soon as it ends is still counted as ended here', async () => {
    const { backend, jobs } = await startWithJobs();
    const long = jobIdOf(
      (await backend.execute(jobTool('bash_background'), { command: 'sleep 60' }, context()))
        .content,
    );
    for (let i = 0; i < 50; i++) {
      await backend.execute(jobTool('bash_background'), { command: 'true' }, context());
    }
    expect(await waitUntil(() => jobs.running() === 1, 20_000)).toBe(true);
    jobs.markDelivered(jobs.pendingEvents());
    // Ending the long job makes it the oldest of 51 finished jobs, which the worker then forgets.
    await backend.execute(jobTool('bash_kill'), { id: long }, context());
    expect(jobs.running()).toBe(0);
    expect(backend.failure()).toBeNull();
  }, 60_000);
});
