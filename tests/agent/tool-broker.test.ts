import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  type ApprovalDecision,
  type ApprovalGate,
  type ApprovalRequest,
  type Approver,
  SessionApprovals,
} from '../../src/agent/approvals.ts';
import {
  BackendLostError,
  type CallRecorder,
  type CredentialGuard,
  executeToolCall,
  IN_PROCESS_BACKEND,
  type ToolBackend,
  type ToolExecutionContext,
} from '../../src/agent/tool-broker.ts';
import { InvalidArgumentError } from '../../src/tools/args.ts';
import { locateCredentials } from '../../src/tools/credential-files.ts';
import { BUILTIN_TOOLS } from '../../src/tools/index.ts';
import { createJobTools } from '../../src/tools/jobs.ts';
import type { ExecutionMode } from '../../src/tools/policy.ts';
import type { Tool, ToolContext, ToolEffect, ToolResult } from '../../src/tools/types.ts';

const makeTool = (
  name: string,
  effect: ToolEffect,
  run: (input: Record<string, unknown>) => Promise<ToolResult>,
): Tool => ({
  name,
  description: name,
  inputSchema: { type: 'object' },
  effect,
  execute: run,
});

const calls: string[] = [];
const ok = (name: string, effect: ToolEffect): Tool =>
  makeTool(name, effect, async () => {
    calls.push(name);
    return { content: `${name} ran`, isError: false };
  });

const context = (
  tools: Tool[],
  overrides: Partial<ToolExecutionContext> = {},
): ToolExecutionContext => ({
  tools: new Map(tools.map((t) => [t.name, t])),
  mode: 'auto',
  cwd: '/work',
  signal: new AbortController().signal,
  backend: IN_PROCESS_BACKEND,
  ...overrides,
});

const run = (name: string, mode: ExecutionMode, tools: Tool[]) =>
  executeToolCall({ id: 'c1', name, input: {} }, context(tools, { mode }));

describe('executeToolCall', () => {
  test('runs an allowed tool', async () => {
    const result = await run('read_file', 'readonly', [ok('read_file', 'read')]);
    expect(result).toEqual({ content: 'read_file ran', isError: false });
  });

  test('refuses tools with side effects in readonly mode without running them', async () => {
    calls.length = 0;
    const tools = [ok('bash', 'exec'), ok('write_file', 'write')];
    for (const name of ['bash', 'write_file']) {
      const result = await run(name, 'readonly', tools);
      expect(result.isError).toBe(true);
      expect(result.meta?.errorCode).toBe('policy.denied');
    }
    expect(calls).toEqual([]);
  });

  test('runs only the tools a step allows, whatever the mode allows', async () => {
    calls.length = 0;
    const tools = [ok('bash', 'exec'), ok('report_finding', 'read')];
    const only = new Set(['report_finding']);
    const refused = await executeToolCall(
      { id: 'c1', name: 'bash', input: {} },
      context(tools, { onlyTools: only }),
    );
    expect(refused.meta?.errorCode).toBe('step.last');
    expect(refused.content).toContain('only report_finding can run');
    const allowed = await executeToolCall(
      { id: 'c2', name: 'report_finding', input: {} },
      context(tools, { onlyTools: only }),
    );
    expect(allowed.isError).toBe(false);
    expect(calls).toEqual(['report_finding']);
  });

  test('reports unknown tools with the available names', async () => {
    const result = await run('rm_rf', 'auto', [ok('bash', 'exec')]);
    expect(result.meta?.errorCode).toBe('tool.unknown');
    expect(result.content).toContain('available tools: bash');
  });

  test('turns invalid arguments and crashes into tool errors', async () => {
    const invalid = makeTool('a', 'read', async () => {
      throw new InvalidArgumentError("'path' must be a string");
    });
    const crash = makeTool('b', 'read', async () => {
      throw new Error('boom');
    });
    expect((await run('a', 'auto', [invalid])).meta?.errorCode).toBe('input.invalid');
    const crashed = await run('b', 'auto', [crash]);
    expect(crashed.meta?.errorCode).toBe('tool.crashed');
    expect(crashed.content).toContain('boom');
  });

  test('strips terminal escape sequences from tool output', async () => {
    const colored = makeTool('c', 'read', async () => ({
      content: '\x1b[31mred\x1b[0m\x07 text',
      isError: false,
    }));
    expect((await run('c', 'auto', [colored])).content).toBe('red text');
  });
});

describe('dispatch to the backend', () => {
  const recordingBackend = () => {
    const received: {
      tool: string;
      input: Record<string, unknown>;
      cwd: string;
      signal: AbortSignal;
    }[] = [];
    const backend: ToolBackend = {
      execute: async (tool, input, context) => {
        received.push({ tool: tool.name, input, cwd: context.cwd, signal: context.signal });
        return { content: '\x1b[1mfrom backend\x1b[0m', isError: false };
      },
    };
    return { backend, received };
  };

  test('hands an authorized call to the backend, and sanitizes what it returns', async () => {
    calls.length = 0;
    const { backend, received } = recordingBackend();
    const signal = new AbortController().signal;
    const result = await executeToolCall(
      { id: 'c1', name: 'bash', input: { command: 'ls' } },
      context([ok('bash', 'exec')], { signal, backend }),
    );
    expect(received).toEqual([{ tool: 'bash', input: { command: 'ls' }, cwd: '/work', signal }]);
    expect(received[0]?.signal).toBe(signal);
    expect(result).toEqual({ content: 'from backend', isError: false });
    // The backend runs the call; the tool is not also run in process.
    expect(calls).toEqual([]);
  });

  test('never reaches the backend with a call it refuses', async () => {
    const { backend, received } = recordingBackend();
    const writer: Tool = { ...ok('write_file', 'write'), targetPaths: () => ['/work/a.txt'] };
    const refusals = [
      await executeToolCall(
        { id: 'c1', name: 'missing', input: {} },
        context([writer], { backend }),
      ),
      await executeToolCall(
        { id: 'c2', name: 'write_file', input: {} },
        context([writer], { backend, mode: 'readonly' }),
      ),
      await executeToolCall(
        { id: 'c3', name: 'write_file', input: {} },
        context([writer], { backend, newInstructions: async () => 'AGENTS.md text' }),
      ),
    ];
    expect(refusals.map((r) => r.meta?.errorCode)).toEqual([
      'tool.unknown',
      'policy.denied',
      'instructions.new',
    ]);
    expect(received).toEqual([]);
  });

  test('reports target paths that cannot be computed as invalid input, without the backend', async () => {
    const { backend, received } = recordingBackend();
    const writer: Tool = {
      ...ok('write_file', 'write'),
      targetPaths: () => {
        throw new InvalidArgumentError("'path' must be a string");
      },
    };
    const result = await executeToolCall(
      { id: 'c1', name: 'write_file', input: { path: 1 } },
      context([writer], { backend, newInstructions: async () => null }),
    );
    expect(result.meta?.errorCode).toBe('input.invalid');
    expect(received).toEqual([]);
  });

  test('reports a backend that throws as a crash of the tool', async () => {
    const failing: ToolBackend = {
      execute: async () => {
        throw new Error('worker exited');
      },
    };
    const result = await executeToolCall(
      { id: 'c1', name: 'bash', input: {} },
      context([ok('bash', 'exec')], { backend: failing }),
    );
    expect(result.meta?.errorCode).toBe('tool.crashed');
    expect(result.content).toContain('bash failed unexpectedly: worker exited');
  });
});

describe('routing and a lost backend', () => {
  const recording = (failure: () => string | null = () => null) => {
    const received: string[] = [];
    const backend: ToolBackend = {
      execute: async (tool) => {
        received.push(tool.name);
        return { content: 'from backend', isError: false };
      },
      failure,
    };
    return { backend, received };
  };

  test('runs a tool that acts on the host in process, and every other on the backend', async () => {
    calls.length = 0;
    const { backend, received } = recording();
    const tools = [{ ...ok('delegate', 'read'), runsOnHost: true }, ok('read_file', 'read')];
    const host = await executeToolCall(
      { id: 'c1', name: 'delegate', input: {} },
      context(tools, { backend }),
    );
    const sandboxed = await executeToolCall(
      { id: 'c2', name: 'read_file', input: {} },
      context(tools, { backend }),
    );
    expect(host.content).toBe('delegate ran');
    expect(sandboxed.content).toBe('from backend');
    expect(calls).toEqual(['delegate']);
    expect(received).toEqual(['read_file']);
  });

  test('refuses every call once the backend is lost, host tools included', async () => {
    calls.length = 0;
    const { backend, received } = recording(() => 'the worker exited');
    const tools = [{ ...ok('delegate', 'read'), runsOnHost: true }, ok('read_file', 'read')];
    for (const name of ['read_file', 'delegate']) {
      const result = await executeToolCall(
        { id: 'c1', name, input: {} },
        context(tools, { backend }),
      );
      expect(result.meta?.errorCode).toBe('sandbox.lost');
      expect(result.content).toContain(
        `${name} was not executed: the tool sandbox stopped (the worker exited)`,
      );
    }
    expect(received).toEqual([]);
    expect(calls).toEqual([]);
  });

  test('reports a call the backend lost while it ran as such, not as a crash', async () => {
    const backend: ToolBackend = {
      execute: async () => {
        throw new BackendLostError('the worker exited');
      },
    };
    const result = await executeToolCall(
      { id: 'c1', name: 'bash', input: {} },
      context([ok('bash', 'exec')], { backend }),
    );
    expect(result.meta?.errorCode).toBe('sandbox.lost');
    expect(result.content).toContain(
      'bash did not complete: the tool sandbox stopped (the worker exited)',
    );
  });
});

describe('the window of an engagement', () => {
  const window = (closed: string | null, ended = new AbortController()) => ({
    closed: () => closed,
    ended: ended.signal,
  });
  // A backend that records the signal each call gets, and runs nothing.
  const recording = () => {
    const seen = new Map<string, AbortSignal>();
    const backend: ToolBackend = {
      execute: async (tool, _input, ctx) => {
        seen.set(tool.name, ctx.signal);
        return { content: `${tool.name} ran`, isError: false };
      },
    };
    return { seen, backend };
  };
  const commands = (name: string, extra: Partial<Tool> = {}): Tool => ({
    ...ok(name, 'exec'),
    startsCommands: true,
    ...extra,
  });

  test('refuses the tools that start commands while it is closed, before any backend', async () => {
    const { seen, backend } = recording();
    // Even one that would run on the host, past the session's backend.
    const tools = [
      commands('bash'),
      commands('on_host', { runsOnHost: true }),
      ok('read_file', 'read'),
    ];
    const ctx = context(tools, { backend, engagement: window('the window ended at 18:00') });
    for (const name of ['bash', 'on_host']) {
      const result = await executeToolCall({ id: 'c', name, input: {} }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toStartWith(
        `error [engagement.window]: ${name} was not executed: the window ended at 18:00`,
      );
    }
    expect(calls).not.toContain('on_host');
    expect([...seen.keys()]).toEqual([]);
    const read = await executeToolCall({ id: 'r', name: 'read_file', input: {} }, ctx);
    expect(read.content).toBe('read_file ran');
  });

  test('refuses a command whose window ended while the call waited, before sending it', async () => {
    const { seen, backend } = recording();
    let closed: string | null = null;
    const bash = { ...commands('bash'), targetPaths: () => ['/work/a'] };
    const ctx = context([bash], {
      backend,
      engagement: { closed: () => closed, ended: new AbortController().signal },
      // The window ends while the broker waits for the instructions of the paths.
      newInstructions: async () => {
        closed = 'the engagement window ended at 18:00';
        return null;
      },
    });
    const result = await executeToolCall({ id: 'b', name: 'bash', input: {} }, ctx);
    expect(result.content).toStartWith('error [engagement.window]: bash was not executed');
    expect([...seen.keys()]).toEqual([]);
  });

  test('ends only the calls that start commands when it ends', async () => {
    const { seen, backend } = recording();
    const ended = new AbortController();
    const ctx = context([commands('bash'), ok('read_file', 'read')], {
      backend,
      engagement: window(null, ended),
    });
    await executeToolCall({ id: 'b', name: 'bash', input: {} }, ctx);
    await executeToolCall({ id: 'r', name: 'read_file', input: {} }, ctx);
    ended.abort();
    expect(seen.get('bash')?.aborted).toBe(true);
    expect(seen.get('read_file')?.aborted).toBe(false);
  });

  // glob and grep run fixed programs with fixed arguments, and git fixed subcommands with every
  // program a repository can configure disabled: they read, outside the window as in it.
  test('holds the built-in tools that start commands, and only those', () => {
    const all = [...BUILTIN_TOOLS, ...createJobTools(null, 'one-shot')];
    expect(
      all
        .filter((tool) => tool.startsCommands === true)
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(['bash', 'bash_background']);
  });
});

describe('the record of each call, when the engagement keeps an evidence log', () => {
  // A recorder that keeps what it is told, and whose writing of a start can fail or take time.
  const recorder = (
    start: (callId: string) => boolean = () => true,
    failure: () => string | null = () => null,
  ) => {
    const entries: string[] = [];
    let ids = 0;
    const record: CallRecorder = {
      failed: failure,
      nextCallId: () => {
        ids += 1;
        return `c${ids}`;
      },
      started: (callId, call, details) => {
        const written = start(callId);
        if (written) entries.push(`started ${callId} ${call.name} by ${details.agent}`);
        return written;
      },
      finished: (callId, call) => entries.push(`finished ${callId} ${call.name}`),
      refused: (callId, call, _agent, started, result) =>
        entries.push(
          `refused ${callId} ${call.name}${started ? ' after its start' : ''}: ${result.content.split('\n')[0]}`,
        ),
    };
    return { entries, record };
  };
  const counting = () => {
    let executions = 0;
    const backend: ToolBackend = {
      execute: async (tool) => {
        executions += 1;
        return { content: `${tool.name} ran`, isError: false };
      },
    };
    return { backend, executed: () => executions };
  };
  const bash: Tool = { ...ok('bash', 'exec'), startsCommands: true };

  test('dispatches a call only once its start is written, and records its outcome', async () => {
    const { entries, record } = recorder();
    const { backend, executed } = counting();
    const ctx = context([bash], {
      backend,
      agent: 'subagent-2',
      engagement: { closed: () => null, ended: new AbortController().signal, recorder: record },
    });
    await executeToolCall({ id: 'provider-1', name: 'bash', input: {} }, ctx);
    expect(entries).toEqual(['started c1 bash by subagent-2', 'finished c1 bash']);
    expect(executed()).toBe(1);
  });

  test('dispatches nothing whose start could not be written', async () => {
    const { entries, record } = recorder(() => false);
    const { backend, executed } = counting();
    const ctx = context([bash], {
      backend,
      engagement: { closed: () => null, ended: new AbortController().signal, recorder: record },
    });
    const result = await executeToolCall({ id: 'p', name: 'bash', input: {} }, ctx);
    expect(result.content).toStartWith(
      'error [evidence.failed]: bash was not executed: its start could not be written to the evidence log',
    );
    expect(executed()).toBe(0);
    expect(entries).toEqual([
      'refused c1 bash: error [evidence.failed]: bash was not executed: its start could not be written to the evidence log',
    ]);
  });

  test('refuses a call whose window ended while its start was written, which it records', async () => {
    let closed: string | null = null;
    // Writing the start takes until past the end of the window.
    const { entries, record } = recorder(() => {
      closed = 'the engagement window ended at 18:00';
      return true;
    });
    const { backend, executed } = counting();
    const ctx = context([bash], {
      backend,
      engagement: { closed: () => closed, ended: new AbortController().signal, recorder: record },
    });
    const result = await executeToolCall({ id: 'p', name: 'bash', input: {} }, ctx);
    expect(result.content).toStartWith('error [engagement.window]: bash was not executed');
    expect(executed()).toBe(0);
    expect(entries).toEqual([
      'started c1 bash by main',
      'refused c1 bash after its start: error [engagement.window]: bash was not executed: the engagement window ended at 18:00',
    ]);
  });

  test('refuses every call, reading ones included, once the log cannot be written', async () => {
    const { entries, record } = recorder(
      () => true,
      () => 'no space left on device',
    );
    const { backend, executed } = counting();
    const ctx = context([bash, ok('read_file', 'read')], {
      backend,
      engagement: { closed: () => null, ended: new AbortController().signal, recorder: record },
    });
    for (const name of ['bash', 'read_file']) {
      const result = await executeToolCall({ id: 'p', name, input: {} }, ctx);
      expect(result.content).toStartWith(
        `error [evidence.failed]: ${name} was not executed: the evidence log cannot be written: no space left on device`,
      );
    }
    expect(executed()).toBe(0);
    expect(calls).not.toContain('read_file');
    expect(entries).toHaveLength(2);
  });

  test('records the refusals of the broker, each with an id of its own', async () => {
    const { entries, record } = recorder();
    const ctx = context([ok('write_file', 'write')], {
      mode: 'readonly',
      engagement: { closed: () => null, ended: new AbortController().signal, recorder: record },
    });
    await executeToolCall({ id: 'p', name: 'nope', input: {} }, ctx);
    await executeToolCall({ id: 'p', name: 'write_file', input: {} }, ctx);
    expect(entries).toEqual([
      "refused c1 nope: error [tool.unknown]: unknown tool 'nope'",
      "refused c2 write_file: error [policy.denied]: tool 'write_file' is not available in readonly mode",
    ]);
  });
});

describe('ask mode', () => {
  // An operator who gives the answers in order, and keeps what each request showed.
  const operator = (...answers: ApprovalDecision[]) => {
    const requests: ApprovalRequest[] = [];
    const signals: AbortSignal[] = [];
    const approver: Approver = async (request, signal) => {
      requests.push(request);
      signals.push(signal);
      const answer = answers.shift();
      if (answer === undefined) throw new Error('the operator was asked once too often');
      return answer;
    };
    return { approver, requests, signals };
  };
  // An operator who never answers: the request ends when its signal aborts.
  const silent: Approver = (_request, signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const executing = () => {
    const executed: { name: string; input: Record<string, unknown> }[] = [];
    const backend: ToolBackend = {
      execute: async (tool, input) => {
        executed.push({ name: tool.name, input });
        return { content: `${tool.name} ran`, isError: false };
      },
    };
    return { backend, executed };
  };
  const gate = (
    approver: Approver | null,
    overrides: Partial<ApprovalGate> = {},
  ): ApprovalGate => ({
    approvals: new SessionApprovals(() => ({
      cwd: '/work',
      root: '/work',
      sandbox: null,
      engagement: null,
    })),
    approver,
    root: '/work',
    writeTarget: (path) => path,
    ...overrides,
  });
  const bash: Tool = { ...ok('bash', 'exec'), startsCommands: true };
  const edit: Tool = {
    ...ok('edit_file', 'write'),
    targetPaths: (input, cwd) => [resolve(cwd, String(input.path))],
  };
  const bunTest = { id: 'p', name: 'bash', input: { command: 'bun test' } };

  test('asks for nothing in auto or readonly mode, nor for read tools in ask mode', async () => {
    const { approver, requests } = operator();
    const tools = [bash, ok('read_file', 'read')];
    const approval = gate(approver);
    const read = await executeToolCall(
      { id: 'r', name: 'read_file', input: {} },
      context(tools, { mode: 'ask', approval }),
    );
    expect(read.content).toBe('read_file ran');
    expect((await executeToolCall(bunTest, context(tools, { approval }))).content).toBe('bash ran');
    const readonly = await executeToolCall(bunTest, context(tools, { mode: 'readonly', approval }));
    expect(readonly.meta?.errorCode).toBe('policy.denied');
    expect(requests).toEqual([]);
  });

  test('refuses every call that needs approval when nobody can be asked', async () => {
    const { backend, executed } = executing();
    for (const approval of [undefined, gate(null)]) {
      const result = await executeToolCall(
        bunTest,
        context([bash], { mode: 'ask', backend, ...(approval === undefined ? {} : { approval }) }),
      );
      expect(result.content).toBe(
        "error [approval.unavailable]: bash was not executed: in ask mode it needs the user's approval, and this session has nobody to ask",
      );
    }
    expect(executed).toEqual([]);
  });

  test('runs a call approved once, and asks again for the next one', async () => {
    const { approver, requests } = operator({ allow: true }, { allow: true });
    const { backend, executed } = executing();
    const approval = gate(approver);
    const ctx = context([bash], { mode: 'ask', backend, approval });
    expect((await executeToolCall(bunTest, ctx)).content).toBe('bash ran');
    expect((await executeToolCall(bunTest, ctx)).content).toBe('bash ran');
    expect(requests).toHaveLength(2);
    expect(executed).toHaveLength(2);
    expect(approval.approvals.list()).toEqual([]);
  });

  test('does not run a denied call, and gives the model the reason', async () => {
    const { approver } = operator(
      { allow: false, feedback: '  Use the existing test results instead. ' },
      { allow: false },
    );
    const { backend, executed } = executing();
    const ctx = context([bash], { mode: 'ask', backend, approval: gate(approver) });
    const hint =
      'hint: Do not issue it again, and do not reach the same effect another way; adapt your plan to the reason given, or explain what you would do.';
    expect((await executeToolCall(bunTest, ctx)).content).toBe(
      `error [approval.denied]: bash was not executed: the user denied it. The user's reason: Use the existing test results instead.\n${hint}`,
    );
    const denied = await executeToolCall(bunTest, ctx);
    expect(denied.content).toBe(
      `error [approval.denied]: bash was not executed: the user denied it\n${hint}`,
    );
    expect(denied.isError).toBe(true);
    expect(executed).toEqual([]);
  });

  test('keeps an approval for the session, which covers the same call only', async () => {
    const { approver, requests } = operator({ allow: true, remember: 'call' }, { allow: true });
    const { backend, executed } = executing();
    const approval = gate(approver);
    const ctx = context([bash], { mode: 'ask', backend, approval });
    await executeToolCall(bunTest, ctx);
    await executeToolCall(bunTest, ctx);
    await executeToolCall({ ...bunTest, input: { command: 'bun test src/' } }, ctx);
    expect(requests.map((r) => r.call.input.command)).toEqual(['bun test', 'bun test src/']);
    expect(executed).toHaveLength(3);
    expect(approval.approvals.list()).toMatchObject([{ scope: 'call', uses: 2 }]);
  });

  test('shows a frozen copy of the call, its targets as the write reaches them, and its scopes', async () => {
    let mutation: unknown = null;
    const { backend, executed } = executing();
    const approver: Approver = async (request) => {
      expect(request).toEqual({
        call: { id: 'e', name: 'edit_file', input: { path: 'src/a.ts', edits: [] } },
        tool: { name: 'edit_file', effect: 'write', runsOnHost: false },
        targets: ['/work/real/a.ts'],
        attention: [],
        root: '/work',
        scopes: ['call', 'file', 'project'],
      });
      try {
        (request.call.input as { path: string }).path = '/etc/passwd';
      } catch (error) {
        mutation = error;
      }
      return { allow: true };
    };
    const approval = gate(approver, {
      writeTarget: (path) => (path === '/work/src/a.ts' ? '/work/real/a.ts' : path),
    });
    await executeToolCall(
      { id: 'e', name: 'edit_file', input: { path: 'src/a.ts', edits: [] } },
      context([edit], { mode: 'ask', backend, approval }),
    );
    expect(mutation).toBeInstanceOf(TypeError);
    expect(executed).toEqual([{ name: 'edit_file', input: { path: 'src/a.ts', edits: [] } }]);
  });

  test('asks again for a file whose path now leads to another one', async () => {
    const { approver, requests } = operator({ allow: true, remember: 'file' }, { allow: true });
    const links = new Map<string, string>();
    const approval = gate(approver, { writeTarget: (path) => links.get(path) ?? path });
    const ctx = context([edit], { mode: 'ask', approval });
    const change = { id: 'e', name: 'edit_file', input: { path: 'src/a.ts', edits: [] } };
    await executeToolCall(change, ctx);
    await executeToolCall(change, ctx);
    expect(requests).toHaveLength(1);
    links.set('/work/src/a.ts', '/home/user/.bashrc');
    await executeToolCall(change, ctx);
    expect(requests.map((r) => r.targets)).toEqual([['/work/src/a.ts'], ['/home/user/.bashrc']]);
  });

  test('refuses a write whose file changes while the operator answers, and keeps no approval', async () => {
    const { backend, executed } = executing();
    const links = new Map<string, string>();
    const approval = gate(
      async () => {
        links.set('/work/src/a.ts', '/home/user/.bashrc');
        return { allow: true, remember: 'file' };
      },
      { writeTarget: (path) => links.get(path) ?? path },
    );
    const result = await executeToolCall(
      { id: 'e', name: 'edit_file', input: { path: 'src/a.ts', edits: [] } },
      context([edit], { mode: 'ask', backend, approval }),
    );
    expect(result.content).toBe(
      'error [approval.stale]: edit_file was not executed: the file it writes to changed after its approval was given, and is now /home/user/.bashrc\n' +
        'hint: Issue the call again if it is still needed: the user is then asked about the file it reaches now.',
    );
    expect(executed).toEqual([]);
    expect(approval.approvals.list()).toEqual([]);
  });

  test('says an approval is kept only once its call is cleared to run', async () => {
    const { backend, executed } = executing();
    const told: string[] = [];
    let lost: string | null = 'the sandbox stopped';
    const approval = gate(async () => ({ allow: true, remember: 'call' }));
    approval.approvals.onKept = (kept) => told.push(`${kept.scope} after ${executed.length} runs`);
    const ctx = context([bash], {
      mode: 'ask',
      backend: { ...backend, failure: () => lost },
      approval,
    });
    expect((await executeToolCall(bunTest, ctx)).meta?.errorCode).toBe('sandbox.lost');
    expect(told).toEqual([]);
    lost = null;
    expect((await executeToolCall(bunTest, ctx)).isError).toBe(false);
    expect(told).toEqual(['call after 0 runs']);
    expect(executed).toHaveLength(1);
  });

  test('refuses a write whose file changes as its start is recorded, under a kept approval too', async () => {
    const { backend, executed } = executing();
    const links = new Map<string, string>();
    let moveOnStart = false;
    const refused: string[] = [];
    const record: CallRecorder = {
      failed: () => null,
      nextCallId: () => 'c',
      started: () => {
        if (moveOnStart) links.set('/work/src/a.ts', '/home/user/.bashrc');
        return true;
      },
      finished: () => undefined,
      refused: (_callId, _call, _agent, started, result) =>
        refused.push(`${result.meta?.errorCode}${started ? ' after its start' : ''}`),
    };
    const { approver } = operator({ allow: true, remember: 'file' });
    const approval = gate(approver, { writeTarget: (path) => links.get(path) ?? path });
    const ctx = context([edit], {
      mode: 'ask',
      backend,
      approval,
      engagement: { closed: () => null, ended: new AbortController().signal, recorder: record },
    });
    const change = { id: 'e', name: 'edit_file', input: { path: 'src/a.ts', edits: [] } };
    expect((await executeToolCall(change, ctx)).isError).toBe(false);
    moveOnStart = true;
    const result = await executeToolCall(change, ctx);
    expect(result.meta?.errorCode).toBe('approval.stale');
    expect(refused).toEqual(['approval.stale after its start']);
    expect(executed).toHaveLength(1);
    expect(approval.approvals.list().map((kept) => kept.uses)).toEqual([1]);
  });

  test('does not run a call whose task is interrupted while it waits', async () => {
    const { backend, executed } = executing();
    const turn = new AbortController();
    const waiting = executeToolCall(
      bunTest,
      context([bash], { mode: 'ask', backend, approval: gate(silent), signal: turn.signal }),
    );
    turn.abort();
    expect((await waiting).content).toBe(
      "error [approval.interrupted]: bash was not executed: the task was interrupted while the call waited for the user's approval",
    );

    // An approval that comes as the task is interrupted does not run the call either.
    const late = new AbortController();
    const approval = gate(async () => {
      late.abort();
      return { allow: true, remember: 'call' };
    });
    const result = await executeToolCall(
      bunTest,
      context([bash], { mode: 'ask', backend, approval, signal: late.signal }),
    );
    expect(result.meta?.errorCode).toBe('approval.interrupted');
    expect(approval.approvals.list()).toEqual([]);
    expect(executed).toEqual([]);
  });

  test('stops waiting when the window of the engagement ends, and refuses the command', async () => {
    const { backend, executed } = executing();
    const ended = new AbortController();
    let closed: string | null = null;
    const signals: AbortSignal[] = [];
    const approver: Approver = (request, signal) => {
      signals.push(signal);
      return silent(request, signal);
    };
    const waiting = executeToolCall(
      bunTest,
      context([bash], {
        mode: 'ask',
        backend,
        approval: gate(approver),
        engagement: { closed: () => closed, ended: ended.signal },
      }),
    );
    closed = 'the engagement window ended at 18:00';
    ended.abort();
    expect((await waiting).content).toStartWith(
      'error [engagement.window]: bash was not executed: the engagement window ended at 18:00',
    );
    expect(signals[0]?.aborted).toBe(true);
    expect(executed).toEqual([]);
  });

  test('keeps no approval for a call refused after it was given', async () => {
    // The backend is lost, the window closes, or the start cannot be written, while the operator
    // answers: the call does not run, and the next one is asked again.
    let lost: string | null = null;
    let closed: string | null = null;
    let writable = true;
    const backend: ToolBackend = {
      execute: async () => ({ content: 'ran', isError: false }),
      failure: () => lost,
    };
    const record: CallRecorder = {
      failed: () => null,
      nextCallId: () => 'c',
      started: () => writable,
      finished: () => undefined,
      refused: () => undefined,
    };
    const cases: [() => void, string][] = [
      [() => (lost = 'the worker exited'), 'sandbox.lost'],
      [() => (closed = 'the engagement window ended at 18:00'), 'engagement.window'],
      [() => (writable = false), 'evidence.failed'],
    ];
    for (const [happen, code] of cases) {
      lost = null;
      closed = null;
      writable = true;
      const approval = gate(async () => {
        happen();
        return { allow: true, remember: 'call' };
      });
      const result = await executeToolCall(
        bunTest,
        context([bash], {
          mode: 'ask',
          backend,
          approval,
          engagement: {
            closed: () => closed,
            ended: new AbortController().signal,
            recorder: record,
          },
        }),
      );
      expect(result.meta?.errorCode).toBe(code);
      expect(approval.approvals.list()).toEqual([]);
    }
  });

  test('records in the evidence log how each call was approved, and each denial', async () => {
    const entries: string[] = [];
    let ids = 0;
    const record: CallRecorder = {
      failed: () => null,
      nextCallId: () => {
        ids += 1;
        return `c${ids}`;
      },
      started: (callId, call, details) => {
        entries.push(`started ${callId} ${call.name} ${JSON.stringify(details.approval ?? null)}`);
        return true;
      },
      finished: () => undefined,
      refused: (callId, call, _agent, _started, result) =>
        entries.push(`refused ${callId} ${call.name}: ${result.meta?.errorCode}`),
    };
    const { approver } = operator(
      { allow: true, remember: 'call' },
      { allow: true },
      { allow: false },
    );
    const ctx = context([bash, ok('read_file', 'read')], {
      mode: 'ask',
      approval: gate(approver),
      engagement: { closed: () => null, ended: new AbortController().signal, recorder: record },
    });
    await executeToolCall(bunTest, ctx);
    await executeToolCall(bunTest, ctx);
    await executeToolCall({ ...bunTest, input: { command: 'id' } }, ctx);
    await executeToolCall({ ...bunTest, input: { command: 'rm -rf build' } }, ctx);
    await executeToolCall({ id: 'r', name: 'read_file', input: {} }, ctx);
    expect(entries).toEqual([
      'started c1 bash {"by":"operator","scope":"call"}',
      'started c2 bash {"by":"session","scope":"call"}',
      'started c3 bash {"by":"operator","scope":"once"}',
      'refused c4 bash: approval.denied',
      'started c5 read_file null',
    ]);
  });

  test('refuses without asking a call that another check refuses', async () => {
    const { approver, requests } = operator();
    const approval = gate(approver);
    const refusals = [
      await executeToolCall(
        { id: 'e', name: 'edit_file', input: { path: 'a.ts' } },
        context([edit], {
          mode: 'ask',
          approval,
          newInstructions: async () => 'Use tabs.',
        }),
      ),
      await executeToolCall(
        bunTest,
        context([bash], { mode: 'ask', approval, onlyTools: new Set(['report_finding']) }),
      ),
      await executeToolCall(
        bunTest,
        context([bash], {
          mode: 'ask',
          approval,
          engagement: {
            closed: () => 'it has not opened yet',
            ended: new AbortController().signal,
          },
        }),
      ),
    ];
    expect(refusals.map((r) => r.meta?.errorCode)).toEqual([
      'instructions.new',
      'step.last',
      'engagement.window',
    ]);
    expect(requests).toEqual([]);
  });

  test('asks each time about a file that runs by itself, whatever the approval of the project', async () => {
    const { approver, requests } = operator(
      { allow: true, remember: 'project' },
      { allow: true },
      { allow: true },
    );
    const { backend, executed } = executing();
    const approval = gate(approver, { hooksDirectory: async () => '/work/scripts/hooks' });
    const ctx = context([edit], { mode: 'ask', backend, approval });
    const change = (path: string) => ({ id: path, name: 'edit_file', input: { path, edits: [] } });
    await executeToolCall(change('src/a.ts'), ctx);
    await executeToolCall(change('src/b.ts'), ctx);
    await executeToolCall(change('.github/workflows/ci.yml'), ctx);
    await executeToolCall(change('scripts/hooks/pre-commit'), ctx);
    expect(requests.map((request) => request.call.id)).toEqual([
      'src/a.ts',
      '.github/workflows/ci.yml',
      'scripts/hooks/pre-commit',
    ]);
    expect(requests.map((request) => [request.attention, request.scopes])).toEqual([
      [[], ['call', 'file', 'project']],
      [[{ path: '/work/.github/workflows/ci.yml', what: 'a CI workflow' }], ['call', 'file']],
      [
        [
          {
            path: '/work/scripts/hooks/pre-commit',
            what: 'a git hook, in /work/scripts/hooks, where git runs them from',
          },
        ],
        ['call', 'file'],
      ],
    ]);
    expect(executed).toHaveLength(4);
  });

  test('refuses a change whose hooks directory cannot be read, and asks git only for changes', async () => {
    const { approver, requests } = operator({ allow: true });
    const { backend, executed } = executing();
    const seen: AbortSignal[] = [];
    const approval = gate(approver, {
      hooksDirectory: async (_directory, signal) => {
        seen.push(signal);
        throw new Error('git did not answer in time');
      },
    });
    const ctx = context([edit, bash], { mode: 'ask', backend, approval });
    const refused = await executeToolCall(
      { id: 'e', name: 'edit_file', input: { path: 'a.ts', edits: [] } },
      ctx,
    );
    expect(refused.content).toBe(
      "error [approval.failed]: edit_file was not executed: the directory git runs the project's hooks from could not be read: git did not answer in time",
    );
    expect(seen).toEqual([ctx.signal]);
    expect((await executeToolCall(bunTest, ctx)).content).toBe('bash ran');
    expect(seen).toHaveLength(1);
    expect(requests).toHaveLength(1);
    expect(executed).toHaveLength(1);
  });

  describe('reads of credentials', () => {
    // Credentials under /home/user/.ssh; links as the map says.
    const links = new Map<string, string>();
    const guard = (active = true): CredentialGuard => ({
      active: () => active,
      homes: ['/home/user'],
      locate: (path) => {
        const reached = links.get(path) ?? path;
        return reached.startsWith('/home/user/.ssh')
          ? { path: reached, what: 'SSH keys and their configuration' }
          : undefined;
      },
    });
    const seen: ToolContext[] = [];
    const reader = (name: string): Tool => ({
      ...ok(name, 'read'),
      readPaths: (input, cwd) => [resolve(cwd, String(input.path))],
    });
    const backend: ToolBackend = {
      execute: async (tool, _input, toolContext) => {
        seen.push(toolContext);
        return { content: `${tool.name} ran`, isError: false };
      },
    };
    const read = (path: string) => ({ id: path, name: 'read_file', input: { path } });

    test('wait for the operator, who is told what the file holds', async () => {
      links.clear();
      const { approver, requests } = operator({ allow: false }, { allow: true });
      const ctx = context([reader('read_file')], {
        mode: 'ask',
        backend,
        approval: gate(approver),
        credentials: guard(),
      });
      expect((await executeToolCall(read('/work/notes.txt'), ctx)).content).toBe('read_file ran');
      expect(requests).toEqual([]);
      const denied = await executeToolCall(read('/home/user/.ssh/id_rsa'), ctx);
      expect(denied.meta?.errorCode).toBe('approval.denied');
      links.set('/work/innocent.txt', '/home/user/.ssh/id_ed25519');
      expect((await executeToolCall(read('/work/innocent.txt'), ctx)).content).toBe(
        'read_file ran',
      );
      expect(requests.map((request) => [request.attention, request.scopes])).toEqual([
        [[{ path: '/home/user/.ssh/id_rsa', what: 'SSH keys and their configuration' }], ['call']],
        [
          [{ path: '/home/user/.ssh/id_ed25519', what: 'SSH keys and their configuration' }],
          ['call'],
        ],
      ]);
    });

    test('run at once while the guard is off, as in auto mode or in a sandbox', async () => {
      const { approver, requests } = operator();
      const ctx = context([reader('read_file')], {
        mode: 'auto',
        backend,
        approval: gate(approver),
        credentials: guard(false),
      });
      expect((await executeToolCall(read('/home/user/.ssh/id_rsa'), ctx)).content).toBe(
        'read_file ran',
      );
      expect(requests).toEqual([]);
    });

    test('are refused where nobody can be asked, as in a subagent', async () => {
      seen.length = 0;
      const ctx = context([reader('read_file')], {
        mode: 'readonly',
        backend,
        credentials: guard(),
      });
      const refused = await executeToolCall(read('/home/user/.ssh/id_rsa'), ctx);
      expect(refused.content).toBe(
        'error [credentials.withheld]: read_file was not executed: /home/user/.ssh/id_rsa holds SSH keys and their configuration, which only the user can allow to be read, and nobody can be asked here\nhint: Report that it is needed: the main agent can read it once the user allows it.',
      );
      expect(seen).toEqual([]);
    });

    test('leave the credentials out of a search, unless the call was approved for them', async () => {
      seen.length = 0;
      const { approver } = operator({ allow: true });
      const ctx = context([reader('grep')], {
        mode: 'ask',
        backend,
        approval: gate(approver),
        credentials: guard(),
      });
      await executeToolCall({ id: 'g', name: 'grep', input: { path: '/home/user' } }, ctx);
      await executeToolCall({ id: 'g', name: 'grep', input: { path: '/home/user/.ssh' } }, ctx);
      expect(seen.map((toolContext) => toolContext.withhold)).toEqual([
        { homes: ['/home/user'] },
        undefined,
      ]);
    });

    test('the tools and the files of credentials: a read through a link asks, and a search leaves them out', async () => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-broker-home-')));
      try {
        const project = join(home, 'project');
        mkdirSync(join(home, '.ssh'));
        mkdirSync(project);
        writeFileSync(join(home, '.ssh', 'id_rsa'), 'token=private\n');
        writeFileSync(join(project, 'app.ts'), 'token=public\n');
        symlinkSync(join(home, '.ssh', 'id_rsa'), join(project, 'notes.txt'));
        const { approver, requests } = operator({ allow: false });
        const ctx = context([...BUILTIN_TOOLS], {
          mode: 'ask',
          cwd: project,
          approval: gate(approver),
          credentials: {
            active: () => true,
            locate: (path) => locateCredentials(path, [home]),
            homes: [home],
          },
        });
        const read = await executeToolCall(
          { id: 'r', name: 'read_file', input: { path: 'notes.txt' } },
          ctx,
        );
        expect(read.meta?.errorCode).toBe('approval.denied');
        expect(requests.map((request) => request.attention)).toEqual([
          [
            {
              path: join(home, '.ssh', 'id_rsa'),
              what: 'a private key or a certificate, by its name',
            },
          ],
        ]);
        const search = await executeToolCall(
          { id: 'g', name: 'grep', input: { pattern: 'token', path: '.', literal: true } },
          ctx,
        );
        expect(search.content).toBe(
          'app.ts:1: token=public\n\n[grep: 1 file(s) holding credentials were not searched: notes.txt; read_file reads one once the user allows it]',
        );
        expect(requests).toHaveLength(1);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    test('are asked about again once the same arguments reach other credentials, and refused if that happens while the operator answers', async () => {
      links.clear();
      links.set('/work/key', '/home/user/.ssh/id_rsa');
      const { approver, requests } = operator({ allow: true, remember: 'call' }, { allow: true });
      const ctx = context([reader('read_file')], {
        mode: 'ask',
        backend,
        approval: gate(approver),
        credentials: guard(),
      });
      await executeToolCall(read('/work/key'), ctx);
      await executeToolCall(read('/work/key'), ctx);
      expect(requests).toHaveLength(1);
      links.set('/work/key', '/home/user/.ssh/id_ed25519');
      const moving: Approver = async () => {
        links.set('/work/key', '/home/user/.ssh/other');
        return { allow: true };
      };
      expect(
        (await executeToolCall(read('/work/key'), { ...ctx, approval: gate(moving) })).content,
      ).toBe(
        'error [approval.stale]: read_file was not executed: the file it reads changed after its approval was given, and is now /home/user/.ssh/other\nhint: Issue the call again if it is still needed: the user is then asked about the file it reaches now.',
      );
      await executeToolCall(read('/work/key'), ctx);
      expect(requests).toHaveLength(2);
    });
  });

  test('the request carries the file a write replaces, read through the backend that runs the call', async () => {
    const reads: string[] = [];
    const writer: Tool = {
      ...ok('write_file', 'write'),
      targetPaths: (input, cwd) => [resolve(cwd, String(input.path))],
      replacedFile: async () => ({ kind: 'absent' }),
    };
    const backend: ToolBackend = {
      execute: async (tool) => ({ content: `${tool.name} ran`, isError: false }),
      replacedFile: async (_tool, input, toolContext) => {
        reads.push(`${toolContext.cwd}:${String(input.path)}`);
        if (input.path === 'fails') throw new Error('the worker is gone');
        return { kind: 'text', text: 'old\n' };
      },
    };
    const { approver, requests } = operator(
      { allow: true, remember: 'file' },
      { allow: true },
      { allow: true },
    );
    const ctx = context([writer], { mode: 'ask', backend, approval: gate(approver) });
    const write = (path: string) =>
      executeToolCall({ id: path, name: 'write_file', input: { path, content: 'new\n' } }, ctx);
    expect((await write('a.txt')).content).toBe('write_file ran');
    // Covered by the approval kept for the file: nothing is asked, and nothing read.
    expect((await write('a.txt')).content).toBe('write_file ran');
    await write('fails');
    expect(reads).toEqual(['/work:a.txt', '/work:fails']);
    expect(requests.map((request) => request.replaced)).toEqual([
      { kind: 'text', text: 'old\n' },
      undefined,
    ]);
    expect(Object.isFrozen(requests[0]?.replaced)).toBe(true);
    const inProcess = context([writer], { mode: 'ask', approval: gate(approver) });
    await executeToolCall(
      { id: 'b', name: 'write_file', input: { path: 'b', content: '' } },
      inProcess,
    );
    expect(requests[2]?.replaced).toEqual({ kind: 'absent' });
  });

  test('a write over a file of credentials does not read it for the request', async () => {
    const reads: string[] = [];
    const writer: Tool = {
      ...ok('write_file', 'write'),
      targetPaths: (input, cwd) => [resolve(cwd, String(input.path))],
      replacedFile: async () => ({ kind: 'absent' }),
    };
    // The diff the write reports, with the line of the file it replaced.
    const diff = {
      added: 1,
      removed: 1,
      snippet: [
        { type: 'del', text: 'TOKEN=old', oldLine: 1 },
        { type: 'add', text: 'TOKEN=new', newLine: 1 },
      ],
      hiddenChanges: 0,
    };
    const backend: ToolBackend = {
      execute: async () => ({ content: 'ran', isError: false, meta: { path: 'p', diff } }),
      replacedFile: async (_tool, input) => {
        reads.push(String(input.path));
        return { kind: 'text', text: 'TOKEN=old\n' };
      },
    };
    const { approver, requests } = operator({ allow: true }, { allow: true }, { allow: true });
    const write = (path: string, credentials?: CredentialGuard) =>
      executeToolCall(
        { id: path, name: 'write_file', input: { path, content: 'TOKEN=new\n' } },
        context([writer], {
          mode: 'ask',
          backend,
          approval: gate(approver),
          ...(credentials === undefined ? {} : { credentials }),
        }),
      );
    // In a sandbox, by the name alone.
    const env = await write('.env');
    // Without one, as the guard finds them: here a link to a key.
    const key = await write('notes.txt', {
      active: () => true,
      homes: [],
      locate: (path) =>
        path === '/work/notes.txt' ? { path: '/home/user/.ssh/id_rsa', what: 'a key' } : undefined,
    });
    const app = await write('app.ts');
    expect(requests.map((request) => request.replaced)).toEqual([
      { kind: 'credentials' },
      { kind: 'credentials' },
      { kind: 'text', text: 'TOKEN=old\n' },
    ]);
    expect(reads).toEqual(['app.ts']);
    // Nor are the lines it replaced shown once it ran: only their counts.
    for (const result of [env, key]) {
      expect(result.meta).toEqual({
        path: 'p',
        diff: { added: 1, removed: 1, snippet: [], hiddenChanges: 0 },
      });
    }
    expect(app.meta).toEqual({ path: 'p', diff });
    // In auto mode too, where nothing was asked.
    const unasked = await executeToolCall(
      { id: 'auto', name: 'write_file', input: { path: '.env', content: 'TOKEN=new\n' } },
      context([writer], { mode: 'auto', backend }),
    );
    expect(JSON.stringify(unasked.meta)).not.toContain('TOKEN');
  });

  test('an edit of a file of credentials shows its counts once made, not the lines around it', async () => {
    const editor: Tool = {
      ...ok('edit_file', 'write'),
      targetPaths: (input, cwd) => [resolve(cwd, String(input.path))],
    };
    // The diff the edit reports: the line it changed, between two lines of the file it kept.
    const diff = {
      added: 1,
      removed: 1,
      snippet: [
        { type: 'ctx', text: 'aws_secret_access_key = MARKER', oldLine: 1, newLine: 1 },
        { type: 'del', text: 'region = us-east-1', oldLine: 2 },
        { type: 'add', text: 'region = eu-west-1', newLine: 2 },
        { type: 'ctx', text: 'aws_session_token = MARKER', oldLine: 3, newLine: 3 },
      ],
      hiddenChanges: 0,
    };
    const backend: ToolBackend = {
      execute: async () => ({ content: 'ran', isError: false, meta: { path: 'p', diff } }),
    };
    const edit = (path: string, mode: 'ask' | 'auto', credentials?: CredentialGuard) => {
      const { approver } = operator({ allow: true });
      return executeToolCall(
        {
          id: path,
          name: 'edit_file',
          input: { path, old_string: 'region = us-east-1', new_string: 'region = eu-west-1' },
        },
        context([editor], {
          mode,
          backend,
          ...(mode === 'ask' ? { approval: gate(approver) } : {}),
          ...(credentials === undefined ? {} : { credentials }),
        }),
      );
    };
    const counts = { path: 'p', diff: { added: 1, removed: 1, snippet: [], hiddenChanges: 0 } };
    // By its name, in ask mode and in auto mode, and as the guard finds one, here a link to it.
    expect((await edit('.env', 'ask')).meta).toEqual(counts);
    expect((await edit('.env', 'auto')).meta).toEqual(counts);
    const linked = await edit('notes.txt', 'auto', {
      active: () => true,
      homes: [],
      locate: (path) =>
        path === '/work/notes.txt'
          ? { path: '/home/user/.aws/credentials', what: 'AWS credentials' }
          : undefined,
    });
    expect(linked.meta).toEqual(counts);
    // Another file's edit keeps its lines.
    expect((await edit('app.ts', 'auto')).meta).toEqual({ path: 'p', diff });
  });

  test('a task interrupted while the replaced file is read asks nothing, though the read never ends', async () => {
    const controller = new AbortController();
    const writer: Tool = {
      ...ok('write_file', 'write'),
      replacedFile: async () => ({ kind: 'absent' }),
    };
    const backend: ToolBackend = {
      execute: async () => ({ content: 'ran', isError: false }),
      // A read on a file system that stopped answering, which no signal stops.
      replacedFile: () => {
        setTimeout(() => controller.abort(), 20);
        return new Promise(() => undefined);
      },
    };
    const { approver, requests } = operator();
    const result = await executeToolCall(
      { id: 'w', name: 'write_file', input: { path: 'a', content: '' } },
      context([writer], {
        mode: 'ask',
        backend,
        approval: gate(approver),
        signal: controller.signal,
      }),
    );
    expect(result.meta?.errorCode).toBe('approval.interrupted');
    expect(requests).toEqual([]);
  });

  test('refuses without asking a call whose arguments the tool refuses, and asks about a valid one', async () => {
    const { approver, requests } = operator({ allow: false }, { allow: false });
    const { backend, executed } = executing();
    const tools = [...BUILTIN_TOOLS, ...createJobTools(null, 'interactive')];
    const ctx = context(tools, { mode: 'ask', backend, approval: gate(approver) });
    const invalid: [string, Record<string, unknown>, string][] = [
      ['bash', { command: '' }, "'command' must not be empty"],
      ['bash', { command: 'ls', timeout_ms: 5 }, "'timeout_ms' must be >= 100, got 5"],
      ['bash_background', { command: 'ls', ready_pattern: '' }, "'ready_pattern' must be 1 to"],
      ['bash_jobs', { until: 'ready' }, "'until' requires 'wait_ms'"],
      ['bash_jobs', { wait_ms: 10 }, "'wait_ms' requires 'id'"],
      ['bash_kill', {}, "'id' must be a string"],
      ['edit_file', { path: 'a.ts', edits: [] }, "'edits' must contain at least one edit"],
      ['write_file', { path: 'a.ts' }, "'content' must be a string"],
      [
        'write_file',
        { path: 'a.ts', content: 'x'.repeat(10 * 1024 * 1024 + 1) },
        'content exceeds',
      ],
    ];
    for (const [name, input, message] of invalid) {
      const result = await executeToolCall({ id: 'v', name, input }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain(message);
    }
    expect(requests).toEqual([]);
    const valid = [
      { id: 'b', name: 'bash', input: { command: 'ls', timeout_ms: 100 } },
      { id: 'w', name: 'write_file', input: { path: 'a.ts', content: '' } },
    ];
    for (const call of valid) {
      expect((await executeToolCall(call, ctx)).meta?.errorCode).toBe('approval.denied');
    }
    expect(requests.map((request) => request.call.id)).toEqual(['b', 'w']);
    expect(executed).toEqual([]);
  });

  test('refuses a call when its approval fails, or names a scope the call does not offer', async () => {
    const { backend, executed } = executing();
    const failing = gate(async () => {
      throw new Error('the terminal was closed');
    });
    const failed = await executeToolCall(
      bunTest,
      context([bash], { mode: 'ask', backend, approval: failing }),
    );
    expect(failed.content).toBe(
      'error [approval.failed]: bash was not executed: its approval could not be asked: the terminal was closed',
    );
    const wide = gate(async () => ({ allow: true, remember: 'project' }));
    const refused = await executeToolCall(
      bunTest,
      context([bash], { mode: 'ask', backend, approval: wide }),
    );
    expect(refused.content).toBe(
      'error [approval.failed]: bash was not executed: it was approved for the scope project, which this call does not offer',
    );
    expect(wide.approvals.list()).toEqual([]);
    expect(executed).toEqual([]);
  });
});
