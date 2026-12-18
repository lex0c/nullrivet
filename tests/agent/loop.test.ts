import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Conversation } from '../../src/agent/conversation.ts';
import type { AgentEvent } from '../../src/agent/events.ts';
import { promptShape, runTurn, type TurnDependencies } from '../../src/agent/loop.ts';
import { IN_PROCESS_BACKEND } from '../../src/agent/tool-broker.ts';
import { assembleHistory, emptySummary, SUMMARY_OPEN } from '../../src/context/compaction.ts';
import { InstructionsLoader } from '../../src/instructions/agents-loader.ts';
import { ContextOverflowError, StaleReasoningError } from '../../src/providers/errors.ts';
import type { ProviderMessage, StreamEvent } from '../../src/providers/types.ts';
import { fenced } from '../../src/sanitize/fence.ts';
import type { ExecutionMode } from '../../src/tools/policy.ts';
import type { Tool, ToolEffect, ToolResult } from '../../src/tools/types.ts';
import {
  createMockProvider,
  type ScriptedTurn,
  textTurn,
  toolTurn,
} from '../helpers/mock-provider.ts';

const fakeTool = (
  name: string,
  effect: ToolEffect,
  run: (input: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult> = async () => ({
    content: `${name} ok`,
    isError: false,
  }),
): Tool => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: 'object' },
  effect,
  execute: (input, ctx) => run(input, ctx.signal),
});

interface Harness {
  deps: TurnDependencies;
  events: AgentEvent[];
  provider: ReturnType<typeof createMockProvider>;
  setMode: (mode: ExecutionMode) => void;
}

const harness = (
  turns: ScriptedTurn[],
  options: {
    tools?: Tool[];
    mode?: ExecutionMode;
    maxSteps?: number;
    signal?: AbortSignal;
    instructions?: InstructionsLoader;
    cwd?: string;
    projectContext?: string;
  } = {},
): Harness => {
  const provider = createMockProvider(turns);
  const events: AgentEvent[] = [];
  let mode = options.mode ?? 'auto';
  const tools = options.tools ?? [fakeTool('read_file', 'read'), fakeTool('bash', 'exec')];
  return {
    provider,
    events,
    setMode: (m) => {
      mode = m;
    },
    deps: {
      provider,
      conversation: new Conversation(),
      tools: new Map(tools.map((t) => [t.name, t])),
      toolBackend: IN_PROCESS_BACKEND,
      mode: () => mode,
      cwd: options.cwd ?? '/tmp',
      systemPrompt: () => `system for ${mode}`,
      projectContext: () => options.projectContext ?? '',
      instructions: options.instructions ?? null,
      limits: {
        maxSteps: options.maxSteps ?? 10,
        maxOutputTokens: 1_000,
        stallMs: 5_000,
        streamRetryDelayMs: 1,
      },
      emit: (e) => events.push(e),
      signal: options.signal ?? new AbortController().signal,
    },
  };
};

const types = (events: AgentEvent[]): string[] => events.map((e) => e.type);

const toolResults = (message: ProviderMessage | undefined) =>
  Array.isArray(message?.content) ? message.content.filter((b) => b.type === 'tool_result') : [];

// A scripted response that starts with a reasoning block.
const withReasoning = (id: string, turn: StreamEvent[]): StreamEvent[] => [
  ...turn.slice(0, 1),
  { kind: 'reasoning', provider: 'anthropic', data: { thinking: id, signature: `sig-${id}` } },
  ...turn.slice(1),
];

const reasoningIn = (messages: readonly ProviderMessage[] | undefined): number =>
  (messages ?? [])
    .flatMap((m) => (typeof m.content === 'string' ? [] : m.content))
    .filter((b) => b.type === 'reasoning').length;

describe('the requests of a turn, as model events', () => {
  type ModelStart = Extract<AgentEvent, { type: 'model:start' }>;
  type ModelEnd = Extract<AgentEvent, { type: 'model:end' }>;
  type Usage = Extract<AgentEvent, { type: 'usage' }>;
  const starts = (events: AgentEvent[]) =>
    events.filter((event): event is ModelStart => event.type === 'model:start');
  const ends = (events: AgentEvent[]) =>
    events.filter((event): event is ModelEnd => event.type === 'model:end');
  const usages = (events: AgentEvent[]) =>
    events.filter((event): event is Usage => event.type === 'usage');

  test('announces each request and ends it, its usage named by its id, its first token timed', async () => {
    const h = harness([
      toolTurn([{ id: 't1', name: 'read_file', args: { path: 'a' } }]),
      textTurn('done'),
    ]);
    await runTurn('go', h.deps);
    const [first, second] = starts(h.events);
    expect(starts(h.events)).toHaveLength(2);
    expect(first).toMatchObject({ attempt: 1 });
    expect(first).not.toHaveProperty('backoffMs');
    expect(ends(h.events).map((end) => [end.id, end.outcome])).toEqual([
      [String(first?.id), 'success'],
      [String(second?.id), 'success'],
    ]);
    expect(usages(h.events).map((usage) => usage.id)).toEqual([first?.id, second?.id]);
    expect(first?.id).not.toBe(second?.id);
    const [ended] = ends(h.events);
    expect(ended?.durationMs).toBeGreaterThanOrEqual(0);
    expect(ended?.firstTokenMs).toBeGreaterThanOrEqual(0);
    expect(ended?.firstTokenMs).toBeLessThanOrEqual(ended?.durationMs ?? 0);
    // Each request ends before the next starts.
    const order = h.events
      .filter((event) => event.type === 'model:start' || event.type === 'model:end')
      .map((event) => event.type);
    expect(order).toEqual(['model:start', 'model:end', 'model:start', 'model:end']);
  });

  test('a request refused before its response is retried: each attempt has its events, the wait its own', async () => {
    const limited = Object.assign(new Error('slow down'), { status: 429 });
    const h = harness([limited, textTurn('done')]);
    await runTurn('go', h.deps);
    const [first, retried] = starts(h.events);
    expect(first).toMatchObject({ attempt: 1 });
    expect(retried).toMatchObject({ attempt: 2 });
    // The default backoff waits 200 ms before the second attempt.
    expect(retried?.backoffMs).toBeGreaterThanOrEqual(150);
    expect(ends(h.events).map((end) => [end.outcome, end.error])).toEqual([
      ['error', 'rate_limit'],
      ['success', undefined],
    ]);
    // Only the attempt that answered has usage.
    expect(usages(h.events).map((usage) => usage.id)).toEqual([retried?.id]);
  });

  test('a step repeated after an error in its stream is the next attempt of the same request', async () => {
    const failed: StreamEvent[] = [
      { kind: 'start', message_id: 'm' },
      {
        kind: 'usage',
        usage: { input: 50, output: 0, cache_read: 0, cache_creation: 0 },
      },
      {
        kind: 'error',
        code: 'openrouter.stream_error',
        message: 'MARKER upstream',
        retryable: true,
      },
    ];
    const h = harness([failed, textTurn('recovered')]);
    await runTurn('go', h.deps);
    const [first, retried] = starts(h.events);
    expect(retried).toMatchObject({ attempt: 2, backoffMs: expect.any(Number) });
    expect(ends(h.events).map((end) => [end.outcome, end.error])).toEqual([
      ['error', 'stream'],
      ['success', undefined],
    ]);
    expect(usages(h.events).map((usage) => usage.id)).toEqual([first?.id, retried?.id]);
    expect(
      JSON.stringify(h.events.filter((event) => event.type.startsWith('model:'))),
    ).not.toContain('MARKER');
  });

  test('a response whose stream ends before its stop is an error, and its repeat the next attempt', async () => {
    // Cut before any output: the turn sends it again.
    const empty = harness([[{ kind: 'start', message_id: 'm' }], textTurn('recovered')]);
    await runTurn('go', empty.deps);
    const [, retried] = starts(empty.events);
    expect(retried).toMatchObject({ attempt: 2, backoffMs: expect.any(Number) });
    expect(ends(empty.events).map((end) => [end.outcome, end.error])).toEqual([
      ['error', 'stream'],
      ['success', undefined],
    ]);
    // Cut after part of the answer, which the turn does not send again: an error all the same.
    const partial = harness([
      [
        { kind: 'start', message_id: 'm' },
        { kind: 'text_delta', text: 'half an answer' },
      ],
    ]);
    await runTurn('go', partial.deps);
    expect(ends(partial.events).map((end) => [end.outcome, end.error])).toEqual([
      ['error', 'stream'],
    ]);
  });

  test('a request cut part-way under a token limit has its two usage events under one id', async () => {
    const h = harness([
      [
        { kind: 'start', message_id: 'm' },
        { kind: 'text_delta', text: 'half' },
        { kind: 'usage', usage: { input: 100, output: 10, cache_read: 0, cache_creation: 0 } },
        { kind: 'error', code: 'anthropic.stream_error', message: 'overloaded', retryable: true },
      ],
    ]);
    h.deps.limits = { ...h.deps.limits, maxTokens: 50_000 };
    await runTurn('go', h.deps);
    const [request] = starts(h.events);
    const counted = usages(h.events);
    expect(counted.map((usage) => [usage.id, usage.estimated === true])).toEqual([
      [request?.id, false],
      [request?.id, true],
    ]);
  });

  test('an abort ends the request as cancelled before the turn ends', async () => {
    const controller = new AbortController();
    const stream: StreamEvent[] = [
      { kind: 'start', message_id: 'm' },
      { kind: 'text_delta', text: 'partial' },
      { kind: 'text_delta', text: ' answer' },
      { kind: 'stop', reason: 'end_turn' },
    ];
    const h = harness([stream], { signal: controller.signal });
    const emit = h.deps.emit;
    h.deps.emit = (event) => {
      emit(event);
      if (event.type === 'text:delta') controller.abort();
    };
    await runTurn('go', h.deps);
    expect(ends(h.events).map((end) => end.outcome)).toEqual(['cancelled']);
    const order = types(h.events);
    expect(order.indexOf('model:end')).toBeLessThan(order.indexOf('agent:end'));
  });

  test('a stalled request ends in error as a stall, before the turn reports it', async () => {
    const h = harness([]);
    h.deps.limits.stallMs = 30;
    h.deps.provider = {
      ...h.deps.provider,
      async *generate(_req, signal) {
        yield { kind: 'start', message_id: 'm' };
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
      },
    };
    await runTurn('go', h.deps);
    expect(ends(h.events).map((end) => [end.outcome, end.error])).toEqual([['error', 'stall']]);
    const order = types(h.events);
    expect(order.indexOf('model:end')).toBeLessThan(order.indexOf('error'));
    expect(ends(h.events)[0]).not.toHaveProperty('firstTokenMs');
  });

  test('a summary request of a compaction is announced, its usage under its id', async () => {
    const h = harness([textTurn('the summary of the work so far'), textTurn('done')]);
    for (let index = 0; index < 6; index++) {
      h.deps.conversation.appendUser(`request ${index} ${'x'.repeat(4_000)}`);
      h.deps.conversation.appendAssistant([{ type: 'text', text: `answer ${index}` }]);
    }
    h.deps.provider = {
      ...h.deps.provider,
      capabilities: { ...h.deps.provider.capabilities, context_window: 8_000 },
    };
    await runTurn('go on', h.deps);
    expect(h.events.some((event) => event.type === 'context:compact')).toBe(true);
    const summary = usages(h.events).find((usage) => usage.compaction === true);
    expect(starts(h.events).map((start) => start.id)).toContain(String(summary?.id));
  });
});

describe('runTurn', () => {
  test('a text answer ends the turn', async () => {
    const h = harness([textTurn('hello')]);
    const result = await runTurn('hi', h.deps);
    expect(result.reason).toBe('done');
    expect(types(h.events)).toEqual([
      'agent:start',
      'model:start',
      'text:delta',
      'model:end',
      'usage',
      'agent:end',
    ]);
    expect(h.deps.conversation.messages()).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    ]);
    expect(h.provider.calls[0]?.req.system).toBe('system for auto');
    expect(h.provider.calls[0]?.req.max_tokens).toBe(1_000);
  });

  test('tool results are fed back and the loop continues until a text answer', async () => {
    const h = harness([
      toolTurn([{ id: 't1', name: 'read_file', args: { path: 'a.ts' } }]),
      textTurn('done reading'),
    ]);
    const result = await runTurn('read it', h.deps);
    expect(result.reason).toBe('done');
    expect(result.steps).toBe(2);
    expect(result.usage.input).toBe(20);
    const second = h.provider.calls[1]?.req.messages ?? [];
    expect(toolResults(second.at(-1))).toEqual([
      { type: 'tool_result', tool_use_id: 't1', name: 'read_file', content: 'read_file ok' },
    ]);
    const toolEnd = h.events.find((e) => e.type === 'tool:end');
    expect(toolEnd).toMatchObject({ id: 't1', name: 'read_file', isError: false });
  });

  // The stall timer does not fire while deltas keep arriving.
  test('a response that streams without end is stopped at its output limit and not kept', async () => {
    const h = harness([]);
    h.provider.generate = async function* () {
      yield { kind: 'start', message_id: 'm' };
      for (;;) yield { kind: 'text_delta', text: 'z'.repeat(4_096) };
    };
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('error');
    expect(result.message).toStartWith(
      'stream.too_long: the response went past 1048576 characters',
    );
    expect(h.deps.conversation.messages().map((m) => m.role)).toEqual(['user']);
  });

  test('readonly offers only read tools and refuses other calls without running them', async () => {
    let bashRuns = 0;
    const h = harness(
      [toolTurn([{ id: 't1', name: 'bash', args: { command: 'rm -rf /' } }]), textTurn('ok')],
      {
        mode: 'readonly',
        tools: [
          fakeTool('read_file', 'read'),
          fakeTool('bash', 'exec', async () => {
            bashRuns += 1;
            return { content: 'ran', isError: false };
          }),
        ],
      },
    );
    await runTurn('clean up', h.deps);
    expect(h.provider.calls[0]?.req.tools?.map((t) => t.name)).toEqual(['read_file']);
    expect(bashRuns).toBe(0);
    const results = toolResults(h.provider.calls[1]?.req.messages.at(-1));
    expect(results[0]).toMatchObject({ is_error: true });
    expect((results[0] as { content: string }).content).toContain('policy.denied');
  });

  test('ends the turn with an error once the tool backend is lost, without another request', async () => {
    const h = harness([
      toolTurn([{ id: 't1', name: 'read_file', args: {} }]),
      textTurn('not requested'),
    ]);
    let lost: string | null = null;
    h.deps.toolBackend = {
      execute: async () => {
        lost = 'the worker exited';
        return { content: 'partial', isError: false };
      },
      failure: () => lost,
    };
    const result = await runTurn('read', h.deps);
    expect(result).toMatchObject({
      reason: 'error',
      message: 'the tool sandbox stopped: the worker exited',
      backendLost: true,
    });
    expect(h.provider.calls).toHaveLength(1);
    expect(h.events).toContainEqual({
      type: 'error',
      message: 'the tool sandbox stopped: the worker exited',
      code: 'sandbox.lost',
    });
  });

  test('a mode change during the turn applies to the next tool call', async () => {
    let h: Harness;
    const tools = [
      fakeTool('read_file', 'read', async () => {
        h.setMode('readonly');
        return { content: 'read', isError: false };
      }),
      fakeTool('bash', 'exec'),
    ];
    h = harness(
      [
        toolTurn([
          { id: 't1', name: 'read_file', args: {} },
          { id: 't2', name: 'bash', args: {} },
        ]),
        textTurn('ok'),
      ],
      { tools },
    );
    await runTurn('go', h.deps);
    const results = toolResults(h.provider.calls[1]?.req.messages.at(-1));
    expect(results.map((r) => (r as { is_error?: boolean }).is_error === true)).toEqual([
      false,
      true,
    ]);
    expect(h.provider.calls[1]?.req.system).toBe('system for readonly');
  });

  describe('replayed reasoning', () => {
    test('is sent back while the system prompt and the tools stay the same', async () => {
      const h = harness([
        withReasoning('r1', toolTurn([{ id: 't1', name: 'read_file', args: {} }])),
        withReasoning('r2', textTurn('done')),
        textTurn('again'),
      ]);
      h.deps.provider.capabilities.reasoning_bound_to_history = true;
      await runTurn('go', h.deps);
      await runTurn('more', h.deps);
      expect(reasoningIn(h.provider.calls[1]?.req.messages)).toBe(1);
      expect(reasoningIn(h.provider.calls[2]?.req.messages)).toBe(2);
    });

    test('is removed for a last step that offers fewer tools, when bound to the history', async () => {
      const turns = () => [
        withReasoning('r1', toolTurn([{ id: 't1', name: 'read_file', args: {} }])),
        textTurn('report'),
      ];
      const narrowed = harness(turns(), {
        maxSteps: 2,
        tools: [fakeTool('read_file', 'read'), fakeTool('report_finding', 'read')],
      });
      narrowed.deps.provider.capabilities.reasoning_bound_to_history = true;
      narrowed.deps.limits = { ...narrowed.deps.limits, lastStepTools: ['report_finding'] };
      await runTurn('go', narrowed.deps);
      // Sent as it was, the reasoning would be rejected: the tools before it changed.
      expect(narrowed.provider.calls).toHaveLength(2);
      expect(reasoningIn(narrowed.provider.calls[1]?.req.messages)).toBe(0);
      const same = harness(turns(), { maxSteps: 2 });
      same.deps.provider.capabilities.reasoning_bound_to_history = true;
      await runTurn('go', same.deps);
      expect(reasoningIn(same.provider.calls[1]?.req.messages)).toBe(1);
    });

    test('is removed after a mode switch when the provider binds it to the history', async () => {
      const h = harness([withReasoning('r1', textTurn('done')), textTurn('ok')]);
      h.deps.provider.capabilities.reasoning_bound_to_history = true;
      await runTurn('go', h.deps);
      h.setMode('readonly');
      await runTurn('more', h.deps);
      expect(h.provider.calls[1]?.req.system).toBe('system for readonly');
      expect(reasoningIn(h.provider.calls[1]?.req.messages)).toBe(0);
    });

    test('a rejection of the reasoning sent back removes it and sends the request again', async () => {
      const h = harness([
        withReasoning('r1', textTurn('done')),
        new StaleReasoningError('messages.1.content.0: Invalid `signature` in `thinking` block'),
        textTurn('ok'),
      ]);
      await runTurn('go', h.deps);
      const result = await runTurn('more', h.deps);
      expect(result).toMatchObject({ reason: 'done', steps: 1 });
      expect(reasoningIn(h.provider.calls[1]?.req.messages)).toBe(1);
      expect(reasoningIn(h.provider.calls[2]?.req.messages)).toBe(0);
      expect(
        h.events.some((e) => e.type === 'warning' && e.message.includes('rejected the reasoning')),
      ).toBe(true);
    });

    test('the rejection ends the turn when there is no reasoning to remove', async () => {
      const h = harness([new StaleReasoningError('Invalid `signature` in `thinking` block')]);
      const result = await runTurn('go', h.deps);
      expect(result.reason).toBe('error');
      expect(h.provider.calls).toHaveLength(1);
    });

    test('is kept across a model switch, which leaves the system prompt and tools as they were', async () => {
      const h = harness([withReasoning('r1', textTurn('done'))]);
      h.deps.provider.capabilities.reasoning_bound_to_history = true;
      await runTurn('go', h.deps);
      const next = createMockProvider([textTurn('ok')], { reasoning_bound_to_history: true });
      h.deps.provider = { ...next, id: 'mock/other' };
      await runTurn('more', h.deps);
      expect(reasoningIn(next.calls[0]?.req.messages)).toBe(1);
    });

    test('is kept after a mode switch when the provider does not bind it', async () => {
      const h = harness([withReasoning('r1', textTurn('done')), textTurn('ok')]);
      await runTurn('go', h.deps);
      h.setMode('readonly');
      await runTurn('more', h.deps);
      expect(reasoningIn(h.provider.calls[1]?.req.messages)).toBe(1);
    });
  });

  test('stops at the step limit', async () => {
    const turns = Array.from({ length: 3 }, (_, i) =>
      toolTurn([{ id: `t${i}`, name: 'read_file', args: {} }]),
    );
    const h = harness(turns, { maxSteps: 3 });
    const result = await runTurn('loop forever', h.deps);
    expect(result.reason).toBe('budget');
    expect(result.limit).toBe('steps');
    expect(result.message).toContain('3 steps');
    expect(h.events.at(-1)).toEqual({
      type: 'agent:end',
      reason: 'budget',
      message: 'stopped after reaching the limit of 3 steps',
      limit: 'steps',
    });
  });

  test('from finalStepAt on, the step in progress is the last, with the final step note', async () => {
    const turns = Array.from({ length: 5 }, (_, i) =>
      toolTurn([{ id: `t${i}`, name: 'read_file', args: {} }]),
    );
    const h = harness(turns);
    let now = 0;
    h.deps.limits = { ...h.deps.limits, finalStepNote: 'write your report now', finalStepAt: 2 };
    const realNow = Date.now;
    Date.now = () => now;
    try {
      h.deps.emit = (e) => {
        if (e.type === 'tool:end') now += 1;
      };
      const result = await runTurn('work', h.deps);
      expect(result).toMatchObject({ reason: 'budget', limit: 'time', steps: 3 });
    } finally {
      Date.now = realNow;
    }
    expect(h.provider.calls).toHaveLength(3);
    expect(JSON.stringify(h.provider.calls[2]?.req.messages.at(-1))).toContain(
      'write your report now',
    );
    expect(JSON.stringify(h.provider.calls[1]?.req.messages)).not.toContain(
      'write your report now',
    );
  });

  test('with a limit of one step, the first request is the last and gets the final step note', async () => {
    const h = harness([textTurn('report')], { maxSteps: 1 });
    h.deps.limits = { ...h.deps.limits, finalStepNote: 'write your report now' };
    const result = await runTurn('work', h.deps);
    expect(result.reason).toBe('done');
    expect(JSON.stringify(h.provider.calls[0]?.req.messages.at(-1))).toContain(
      'write your report now',
    );
  });

  test('with lastStepEndsAtLimit, an answer in the last step ends the turn at that limit', async () => {
    const bySteps = harness([textTurn('report')], { maxSteps: 1 });
    bySteps.deps.limits = { ...bySteps.deps.limits, lastStepEndsAtLimit: true };
    expect(await runTurn('work', bySteps.deps)).toMatchObject({ reason: 'budget', limit: 'steps' });
    const byTime = harness([textTurn('report')]);
    byTime.deps.limits = { ...byTime.deps.limits, finalStepAt: 0, lastStepEndsAtLimit: true };
    expect(await runTurn('work', byTime.deps)).toMatchObject({ reason: 'budget', limit: 'time' });
    // An answer before the last step is a task done.
    const early = harness([textTurn('done early')], { maxSteps: 5 });
    early.deps.limits = { ...early.deps.limits, lastStepEndsAtLimit: true };
    expect((await runTurn('work', early.deps)).reason).toBe('done');
  });

  describe('token limit', () => {
    test('makes no request that the limit cannot hold, and ends at it', async () => {
      const h = harness([textTurn('never sent')]);
      h.deps.limits = { ...h.deps.limits, maxTokens: 500 };
      const result = await runTurn('go', h.deps);
      expect(h.provider.calls).toHaveLength(0);
      expect(result).toMatchObject({ reason: 'budget', limit: 'tokens' });
      expect(result.message).toBe('the token limit of 500 leaves no room for another request');
    });

    test('makes the last step of one that would leave no room for a report after it', async () => {
      const h = harness([textTurn('report')]);
      h.deps.limits = {
        ...h.deps.limits,
        maxTokens: 2_500,
        finalStepNote: 'write your report now',
        lastStepEndsAtLimit: true,
      };
      const result = await runTurn('go', h.deps);
      expect(h.provider.calls).toHaveLength(1);
      expect(h.provider.calls[0]?.req.max_tokens).toBe(1_000);
      expect(JSON.stringify(h.provider.calls[0]?.req.messages.at(-1))).toContain(
        'write your report now',
      );
      expect(result).toMatchObject({ reason: 'budget', limit: 'tokens' });
      expect(result.message).toBe('stopped at the last step its token limit of 2500 left room for');
    });

    test('counts what each request spent, and stops before the one that would pass it', async () => {
      const h = harness([
        toolTurn([{ id: 't1', name: 'read_file', args: {} }], { input: 7_000, output: 100 }),
        toolTurn([{ id: 't2', name: 'read_file', args: {} }]),
        textTurn('never sent'),
      ]);
      // The next prompt is at least the 7,000 tokens the provider reported for the first: 9,000
      // remain after it, enough for one more request and not for one with a last after it.
      h.deps.limits = { ...h.deps.limits, maxTokens: 16_100, finalStepNote: 'last step' };
      const result = await runTurn('go', h.deps);
      // The first step fits with room for a last one; the second is that last one.
      expect(JSON.stringify(h.provider.calls[0]?.req.messages)).not.toContain('last step');
      expect(JSON.stringify(h.provider.calls[1]?.req.messages.at(-1))).toContain('last step');
      expect(h.provider.calls).toHaveLength(2);
      expect(result).toMatchObject({ reason: 'budget', limit: 'tokens' });
    });

    test('gives the last step it sets what remains, and an answer cut there ends at it', async () => {
      const cut: StreamEvent[] = [
        { kind: 'start', message_id: 'm' },
        { kind: 'text_delta', text: 'partial report' },
        { kind: 'stop', reason: 'max_tokens' },
      ];
      const h = harness([cut]);
      h.deps.limits = { ...h.deps.limits, maxOutputTokens: 8_000, maxTokens: 12_000 };
      const result = await runTurn('go', h.deps);
      // More than a report of 4,096 tokens: the room left, for a model that reasons first.
      const sent = h.provider.calls[0]?.req.max_tokens ?? 0;
      expect(sent).toBeGreaterThan(4_096);
      expect(sent).toBeLessThanOrEqual(8_000);
      expect(result).toMatchObject({ reason: 'budget', limit: 'tokens' });
    });

    test('counts a request the provider reports no usage of at its estimate and output limit', async () => {
      const silent = (turn: StreamEvent[]): StreamEvent[] =>
        turn.filter((event) => event.kind !== 'usage');
      // A model that keeps calling tools: only the limit can end the turn before the script does.
      const h = harness(
        Array.from({ length: 10 }, (_, i) =>
          silent(toolTurn([{ id: `t${i}`, name: 'read_file', args: {} }])),
        ),
      );
      h.deps.limits = { ...h.deps.limits, maxTokens: 6_000 };
      const result = await runTurn('go', h.deps);
      // Each request counts at least its output limit of 1,000, so a few fill the 6,000.
      expect(h.provider.calls.length).toBeLessThanOrEqual(5);
      expect(result).toMatchObject({ reason: 'budget', limit: 'tokens' });
      const warnings = h.events.filter(
        (event) => event.type === 'warning' && event.message.includes('reported no token usage'),
      );
      expect(warnings).toHaveLength(1);
    });

    test('reports what it counts for a request without usage, as an estimate, and only under a limit', async () => {
      const silent = textTurn('done').filter((event) => event.kind !== 'usage');
      const limited = harness([silent]);
      limited.deps.limits = { ...limited.deps.limits, maxTokens: 50_000 };
      await runTurn('go', limited.deps);
      const usage = limited.events.filter((event) => event.type === 'usage');
      expect(usage).toEqual([expect.objectContaining({ estimated: true, output: 1_000 })]);
      // Without a limit, nothing is counted, and nothing that is not reported is shown.
      const free = harness([textTurn('done').filter((event) => event.kind !== 'usage')]);
      await runTurn('go', free.deps);
      expect(free.events.some((event) => event.type === 'usage')).toBe(false);
    });

    test('counts a request that failed after the provider began to answer, not one before', async () => {
      const failing = (began: boolean) => {
        const h = harness([]);
        h.deps.limits = { ...h.deps.limits, maxTokens: 50_000 };
        h.deps.provider = {
          ...h.deps.provider,
          async *generate() {
            if (began) yield { kind: 'start', message_id: 'm' };
            throw new Error('connection reset');
          },
        };
        return h;
      };
      const after = failing(true);
      await runTurn('go', after.deps);
      expect(after.events.filter((event) => event.type === 'usage')).toEqual([
        expect.objectContaining({ estimated: true }),
      ]);
      const before = failing(false);
      await runTurn('go', before.deps);
      expect(before.events.some((event) => event.type === 'usage')).toBe(false);
    });

    test('counts the rest of the output room of a response cut after its usage began', async () => {
      // Usage as Anthropic gives it first: the prompt, and one token of output so far.
      const begun: StreamEvent[] = [
        { kind: 'start', message_id: 'm' },
        { kind: 'usage', usage: { input: 1_000, output: 1, cache_read: 0, cache_creation: 0 } },
        { kind: 'text_delta', text: 'a long answer' },
      ];
      const cut = (limit: number | undefined, how: 'thrown' | 'ended') => {
        const h = harness([]);
        if (limit !== undefined) h.deps.limits = { ...h.deps.limits, maxTokens: limit };
        h.deps.provider = {
          ...h.deps.provider,
          async *generate() {
            yield* begun;
            if (how === 'thrown') throw new Error('connection reset');
            yield {
              kind: 'error',
              code: 'anthropic.overloaded_error',
              message: 'overloaded',
              retryable: false,
            };
          },
        };
        return h;
      };
      for (const how of ['thrown', 'ended'] as const) {
        const limited = cut(50_000, how);
        await runTurn('go', limited.deps);
        expect(limited.events.filter((event) => event.type === 'usage')).toEqual([
          expect.objectContaining({ input: 1_000, output: 1 }),
          expect.objectContaining({ input: 0, output: 999, estimated: true }),
        ]);
        // Without a limit, what the provider reported alone is shown.
        const free = cut(undefined, how);
        await runTurn('go', free.deps);
        expect(free.events.filter((event) => event.type === 'usage')).toEqual([
          expect.objectContaining({ input: 1_000, output: 1 }),
        ]);
      }
    });

    test('measures a last step by the prompt it sends, whose tools are fewer', async () => {
      // A tool whose schema alone would not leave the last step room to answer.
      const large: Tool = {
        ...fakeTool('bash', 'exec'),
        description: 'x'.repeat(40_000),
      };
      const h = harness([textTurn('report')], {
        maxSteps: 1,
        tools: [large, fakeTool('report_finding', 'read')],
      });
      h.deps.limits = { ...h.deps.limits, maxTokens: 4_000, lastStepTools: ['report_finding'] };
      await runTurn('go', h.deps);
      expect(h.provider.calls).toHaveLength(1);
      expect(h.provider.calls[0]?.req.tools?.map((tool) => tool.name)).toEqual(['report_finding']);
    });

    test('a prompt with fewer tools is measured apart from the one with every tool', () => {
      const h = harness([]);
      const all = promptShape(h.deps);
      const fewer = promptShape(h.deps, new Set(['read_file']));
      expect(fewer.tools.map((tool) => tool.name)).toEqual(['read_file']);
      expect(fewer.key).not.toBe(all.key);
    });

    test('gives a step the room that leaves a last request after it, not the whole output limit', async () => {
      const h = harness([toolTurn([{ id: 't1', name: 'read_file', args: {} }]), textTurn('done')]);
      h.deps.limits = {
        ...h.deps.limits,
        maxOutputTokens: 16_000,
        maxTokens: 30_000,
        finalStepNote: 'last step',
      };
      const result = await runTurn('go', h.deps);
      // Twice the output limit and a report would not fit in 30,000; half of what remains does.
      const first = h.provider.calls[0]?.req.max_tokens ?? 0;
      expect(first).toBeGreaterThanOrEqual(8_192);
      expect(first).toBeLessThan(16_000);
      expect(JSON.stringify(h.provider.calls[0]?.req.messages)).not.toContain('last step');
      expect(h.provider.calls).toHaveLength(2);
      expect(result.reason).toBe('done');
    });

    test('makes the step the last when that room falls below the floor', async () => {
      const h = harness([textTurn('report')]);
      h.deps.limits = {
        ...h.deps.limits,
        maxOutputTokens: 16_000,
        maxTokens: 20_000,
        finalStepNote: 'last step',
        lastStepEndsAtLimit: true,
      };
      const result = await runTurn('go', h.deps);
      expect(JSON.stringify(h.provider.calls[0]?.req.messages.at(-1))).toContain('last step');
      // The last step takes what remains, which the output limit bounds here.
      expect(h.provider.calls[0]?.req.max_tokens).toBe(16_000);
      expect(result).toMatchObject({ reason: 'budget', limit: 'tokens' });
    });

    test('ends at the token limit an answer cut by the room that limit gave it', async () => {
      const cut: StreamEvent[] = [
        { kind: 'start', message_id: 'm' },
        { kind: 'text_delta', text: 'a long answer' },
        { kind: 'stop', reason: 'max_tokens' },
      ];
      const h = harness([cut]);
      h.deps.limits = { ...h.deps.limits, maxOutputTokens: 16_000, maxTokens: 30_000 };
      const result = await runTurn('go', h.deps);
      expect(result).toMatchObject({ reason: 'budget', limit: 'tokens' });
      expect(result.message).toBe('the response reached the room the token limit of 30000 left it');
      // An answer cut at the output limit itself is the output limit's.
      const plain = harness([cut]);
      plain.deps.limits = { ...plain.deps.limits, maxOutputTokens: 16_000, maxTokens: 500_000 };
      expect(await runTurn('go', plain.deps)).toMatchObject({ reason: 'budget', limit: 'output' });
    });

    test('holds the answer of a last step set by the step limit to what remains', async () => {
      const h = harness([textTurn('report')], { maxSteps: 1 });
      h.deps.limits = { ...h.deps.limits, maxOutputTokens: 4_000, maxTokens: 3_000 };
      await runTurn('go', h.deps);
      // Below the output limit of 4,000: the prompt and the answer fit in the 3,000 of the turn.
      const sent = h.provider.calls[0]?.req.max_tokens ?? 0;
      expect(sent).toBeLessThan(3_000);
      expect(sent).toBeGreaterThan(2_500);
    });
  });

  test('with lastStepTools, the last step offers and runs only those tools', async () => {
    let bashRuns = 0;
    const h = harness(
      [
        toolTurn([
          { id: 't1', name: 'bash', args: {} },
          { id: 't2', name: 'report_finding', args: {} },
        ]),
      ],
      {
        maxSteps: 1,
        tools: [
          fakeTool('bash', 'exec', async () => {
            bashRuns += 1;
            return { content: 'ran', isError: false };
          }),
          fakeTool('report_finding', 'read'),
        ],
      },
    );
    h.deps.limits = { ...h.deps.limits, lastStepTools: ['report_finding'] };
    await runTurn('work', h.deps);
    expect(h.provider.calls[0]?.req.tools?.map((tool) => tool.name)).toEqual(['report_finding']);
    expect(bashRuns).toBe(0);
    const ends = h.events.filter((event) => event.type === 'tool:end');
    expect(ends.map((event) => [event.name, event.isError])).toEqual([
      ['bash', true],
      ['report_finding', false],
    ]);
  });

  test('counts and reports the usage of a request that failed part-way', async () => {
    const h = harness([]);
    h.deps.provider = {
      ...h.deps.provider,
      async *generate() {
        yield { kind: 'start', message_id: 'm' };
        yield {
          kind: 'usage',
          usage: { input: 900, output: 12, cache_read: 300, cache_creation: 0 },
        };
        throw new Error('connection reset');
      },
    };
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('error');
    expect(result.usage).toMatchObject({ input: 900, output: 12, cache_read: 300 });
    expect(h.events).toContainEqual({
      type: 'usage',
      input: 900,
      output: 12,
      cacheRead: 300,
      cacheWrite: 0,
      id: expect.any(String),
    });
  });

  test('a last step set by the time ends the turn normally when the model answers', async () => {
    const h = harness([textTurn('report')]);
    h.deps.limits = { ...h.deps.limits, finalStepAt: 0 };
    const result = await runTurn('work', h.deps);
    expect(result.reason).toBe('done');
    expect(result.limit).toBeUndefined();
    expect(h.events.at(-1)).toEqual({ type: 'agent:end', reason: 'done' });
  });

  test('a provider error ends the turn and leaves a valid history', async () => {
    const badRequest = Object.assign(new Error('invalid request'), { status: 400 });
    const h = harness([badRequest, textTurn('recovered')]);
    const first = await runTurn('one', h.deps);
    expect(first.reason).toBe('error');
    expect(first.message).toContain('invalid request');
    expect(h.events.some((e) => e.type === 'error')).toBe(true);
    const second = await runTurn('two', h.deps);
    expect(second.reason).toBe('done');
    expect(h.provider.calls[1]?.req.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'one' },
        { type: 'text', text: 'two' },
      ],
    });
  });

  test('an abort during tool execution answers every pending tool call', async () => {
    const controller = new AbortController();
    const h = harness(
      [
        toolTurn([
          { id: 't1', name: 'bash', args: {} },
          { id: 't2', name: 'read_file', args: {} },
        ]),
      ],
      {
        signal: controller.signal,
        tools: [
          fakeTool('bash', 'exec', async () => {
            controller.abort();
            return { content: '[aborted]', isError: true };
          }),
          fakeTool('read_file', 'read'),
        ],
      },
    );
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('aborted');
    const results = toolResults(h.deps.conversation.messages().at(-1));
    expect(results.map((r) => (r as { tool_use_id: string }).tool_use_id)).toEqual(['t1', 't2']);
    expect((results[1] as { content: string }).content).toContain('interrupted');
  });

  test('an abort during the stream keeps the text already shown', async () => {
    const controller = new AbortController();
    const stream: StreamEvent[] = [
      { kind: 'start', message_id: 'm' },
      { kind: 'text_delta', text: 'partial' },
      { kind: 'text_delta', text: ' answer' },
      { kind: 'stop', reason: 'end_turn' },
    ];
    const h = harness([stream], { signal: controller.signal });
    const emit = h.deps.emit;
    h.deps.emit = (event) => {
      emit(event);
      if (event.type === 'text:delta') controller.abort();
    };
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('aborted');
    expect(h.deps.conversation.messages().at(-1)).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'partial' }],
    });
  });

  test('a repeated last step carries its note once', async () => {
    const failed: StreamEvent[] = [
      { kind: 'start', message_id: 'm' },
      { kind: 'error', code: 'openrouter.stream_error', message: 'upstream', retryable: true },
    ];
    const h = harness([failed, textTurn('report')], { maxSteps: 1 });
    h.deps.limits = { ...h.deps.limits, finalStepNote: 'write your report now' };
    await runTurn('go', h.deps);
    const sent = JSON.stringify(h.provider.calls[1]?.req.messages);
    expect(sent.split('write your report now')).toHaveLength(2);
  });

  test('a last step reached by the step limit as its time passes ends at the step limit', async () => {
    const h = harness([textTurn('report')], { maxSteps: 1 });
    h.deps.limits = { ...h.deps.limits, finalStepAt: 0, lastStepEndsAtLimit: true };
    expect(await runTurn('go', h.deps)).toMatchObject({ reason: 'budget', limit: 'steps' });
  });

  test('a transient stream error before any output repeats the step', async () => {
    const failed: StreamEvent[] = [
      { kind: 'start', message_id: 'm' },
      { kind: 'thinking_delta', text: 'hmm' },
      { kind: 'error', code: 'openrouter.stream_error', message: 'upstream', retryable: true },
    ];
    const h = harness([failed, textTurn('recovered')]);
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('done');
    expect(result.steps).toBe(1);
    expect(h.provider.calls).toHaveLength(2);
    expect(h.events.some((e) => e.type === 'warning')).toBe(true);
    expect(h.deps.conversation.messages()).toHaveLength(2);
  });

  test('a stream error after visible text ends the turn instead of repeating it', async () => {
    const failed: StreamEvent[] = [
      { kind: 'start', message_id: 'm' },
      { kind: 'text_delta', text: 'half an answer' },
      { kind: 'error', code: 'openrouter.stream_error', message: 'upstream', retryable: true },
    ];
    const h = harness([failed, textTurn('never requested')]);
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('error');
    expect(h.provider.calls).toHaveLength(1);
  });

  test('repeated transient errors stop after the retry limit', async () => {
    const failed: StreamEvent[] = [
      { kind: 'start', message_id: 'm' },
      { kind: 'error', code: 'openrouter.stream_error', message: 'upstream', retryable: true },
    ];
    const h = harness([failed, failed, failed]);
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('error');
    expect(h.provider.calls).toHaveLength(3);
  });

  test('a turn without a prompt opens on the pending notices, shown as notice events', async () => {
    const h = harness([textTurn('done')]);
    h.deps.conversation.appendUser('earlier task');
    h.deps.conversation.appendAssistant([{ type: 'text', text: 'earlier answer' }]);
    const pending = [[{ text: 'job x ended' }]];
    h.deps.notices = () => pending.shift() ?? [];
    expect((await runTurn(null, h.deps)).reason).toBe('done');
    expect(h.provider.calls[0]?.req.messages.at(-1)).toEqual({
      role: 'user',
      content: '<agent-note>job x ended</agent-note>',
    });
    expect(h.events.filter((e) => e.type === 'notice')).toEqual([
      { type: 'notice', text: 'job x ended' },
    ]);
  });

  test('a notice the user was told already reaches the model alone', async () => {
    const h = harness([textTurn('done')]);
    const pending = [[{ text: 'the window ended', shown: true }]];
    h.deps.notices = () => pending.shift() ?? [];
    await runTurn('go', h.deps);
    expect(JSON.stringify(h.provider.calls[0]?.req.messages)).toContain(
      '<agent-note>the window ended</agent-note>',
    );
    expect(h.events.filter((e) => e.type === 'notice')).toEqual([]);
  });

  test('a notice with data adds the data fenced right after the note', async () => {
    const h = harness([textTurn('done')]);
    const pending = [[{ text: 'subagent s1 completed', data: 'Report:\nfound it' }]];
    h.deps.notices = () => pending.shift() ?? [];
    await runTurn('go', h.deps);
    const content = h.provider.calls[0]?.req.messages.at(-1)?.content;
    const texts = Array.isArray(content)
      ? content.flatMap((b) => (b.type === 'text' ? [b.text] : []))
      : [];
    const note = texts.indexOf('<agent-note>subagent s1 completed</agent-note>');
    expect(note).toBeGreaterThan(-1);
    expect(texts[note + 1]).toBe(fenced('input', 'Report:\nfound it'));
  });

  test('runtime notices reach the next request once, as agent notes', async () => {
    const h = harness([toolTurn([{ id: 't1', name: 'read_file', args: {} }]), textTurn('done')]);
    const pending = [[{ text: 'first notice' }], [{ text: 'second notice' }]];
    h.deps.notices = () => pending.shift() ?? [];
    await runTurn('go', h.deps);
    const [first, second] = h.provider.calls.map((c) => JSON.stringify(c.req.messages));
    expect(first).toContain('<agent-note>first notice</agent-note>');
    expect(first).not.toContain('second notice');
    expect(second).toContain('<agent-note>second notice</agent-note>');
    expect(second?.match(/first notice/g)).toHaveLength(1);
  });

  test('an invalid tool call is reported back to the model instead of ending the turn', async () => {
    const broken: StreamEvent[] = [
      { kind: 'start', message_id: 'm' },
      { kind: 'tool_use_start', id: 't1', name: 'read_file' },
      { kind: 'tool_use_stop', id: 't1', final_args: { path: 'a.ts' } },
      {
        kind: 'error',
        code: 'tool_call.invalid',
        message: 'failed to parse arguments of call t2',
        retryable: false,
      },
      { kind: 'stop', reason: 'tool_use' },
    ];
    const h = harness([broken, textTurn('fixed')]);
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('done');
    const sent = h.provider.calls[1]?.req.messages.at(-1);
    expect(toolResults(sent)).toHaveLength(1);
    const text = Array.isArray(sent?.content)
      ? sent.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text)
      : [];
    expect(text.join('')).toContain('failed to parse arguments of call t2');
    expect(h.events.some((e) => e.type === 'warning')).toBe(true);
  });

  test('a tool call whose arguments nest too deep is reported back, without ending the process', async () => {
    // Built without recursion: a million arrays, one inside the other.
    let deep: unknown = [];
    for (let i = 0; i < 1_000_000; i++) deep = [deep];
    const h = harness([
      [
        { kind: 'start', message_id: 'm' },
        { kind: 'tool_use_start', id: 't1', name: 'read_file' },
        { kind: 'tool_use_stop', id: 't1', final_args: { path: 'a.ts', x: deep } },
        { kind: 'stop', reason: 'tool_use' },
      ],
      textTurn('fixed'),
    ]);
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('done');
    const sent = h.provider.calls[1]?.req.messages.at(-1);
    const text = Array.isArray(sent?.content)
      ? sent.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text)
      : [];
    expect(text.join('')).toContain(
      'the arguments of tool call read_file (t1) nest deeper than 64 levels',
    );
  });

  test('transient failures in different steps each get their own retries', async () => {
    const failed: StreamEvent[] = [
      { kind: 'start', message_id: 'm' },
      { kind: 'error', code: 'openrouter.stream_error', message: 'upstream', retryable: true },
    ];
    const h = harness([
      failed,
      toolTurn([{ id: 't1', name: 'read_file', args: {} }]),
      failed,
      failed,
      textTurn('done'),
    ]);
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('done');
    expect(h.provider.calls).toHaveLength(5);
  });

  test('the output limit shrinks to fit the remaining context window', async () => {
    const h = harness([textTurn('ok')]);
    h.deps.provider.capabilities.context_window = 6_000;
    h.deps.limits.maxOutputTokens = 4_000;
    const prompt = 'x'.repeat(4 * 2_000);
    await runTurn(prompt, h.deps);
    const sent = h.provider.calls[0]?.req.max_tokens ?? 0;
    expect(sent).toBeLessThan(4_000);
    expect(sent).toBeGreaterThanOrEqual(1_024);
  });

  test('a conversation that no longer fits the window ends with a budget reason', async () => {
    const h = harness([textTurn('never sent')]);
    h.deps.provider.capabilities.context_window = 4_000;
    const result = await runTurn('x'.repeat(4 * 4_000), h.deps);
    expect(result.reason).toBe('budget');
    expect(result.message).toContain('context window');
    expect(h.provider.calls).toHaveLength(0);
    expect(h.events.at(-1)).toMatchObject({ type: 'agent:end', limit: 'context' });
  });

  test('a stalled stream cancels the provider request', async () => {
    let received: AbortSignal | undefined;
    const h = harness([]);
    h.deps.limits.stallMs = 30;
    h.deps.provider = {
      ...h.deps.provider,
      async *generate(_req, signal) {
        received = signal;
        yield { kind: 'start', message_id: 'm' };
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
      },
    };
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('error');
    expect(result.message).toContain('stopped responding');
    expect(received?.aborted).toBe(true);
  });

  test('a truncated answer ends with a budget reason', async () => {
    const h = harness([
      [
        { kind: 'start', message_id: 'm' },
        { kind: 'text_delta', text: 'cut' },
        { kind: 'stop', reason: 'max_tokens' },
      ],
    ]);
    const result = await runTurn('write a lot', h.deps);
    expect(result.reason).toBe('budget');
    expect(result.limit).toBe('output');
    expect(result.message).toContain('output token limit');
    expect(h.events.at(-1)).toMatchObject({ type: 'agent:end', limit: 'output' });
  });

  test('a response cut short before any output is requested again', async () => {
    const h = harness([[{ kind: 'start', message_id: 'cut' }], textTurn('complete')]);
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('done');
    expect(h.provider.calls).toHaveLength(2);
  });

  test('a response cut short after some output ends the turn with an error', async () => {
    const h = harness([
      [
        { kind: 'start', message_id: 'cut' },
        { kind: 'text_delta', text: 'The answer is' },
      ],
    ]);
    const result = await runTurn('go', h.deps);
    expect(result.reason).toBe('error');
    expect(result.message).toContain('stream.incomplete');
  });

  describe('context limits', () => {
    const SUMMARY = 'GOAL:\ncontinue\nNEXT:\nreply\nERRORS:\n(none)';

    // Answers summary requests with a summary and every other request with the next scripted
    // response, so tests do not depend on how many summary requests a compaction makes.
    const responder = (normal: (() => StreamEvent[])[]): ScriptedTurn[] => {
      let next = 0;
      const turn = (req: { system?: string }): StreamEvent[] => {
        if (req.system?.includes('GOAL:') === true) return textTurn(SUMMARY);
        const respond = normal[next] ?? (() => textTurn('done'));
        next += 1;
        return respond();
      };
      return Array.from({ length: 30 }, () => turn);
    };

    const prefill = (h: Harness, exchanges: number): void => {
      for (let i = 0; i < exchanges; i++) {
        h.deps.conversation.appendUser(`earlier request ${i}`);
        h.deps.conversation.appendAssistant([{ type: 'text', text: `${i} ${'a'.repeat(4_000)}` }]);
      }
      h.deps.provider.capabilities.context_window = 16_000;
      h.deps.provider.capabilities.output_max_tokens = 4_096;
    };

    const overflow = (): StreamEvent[] => {
      throw new ContextOverflowError('prompt is too long');
    };

    test('under a token limit, a summary it cannot hold falls back without a request', async () => {
      const h = harness(responder([() => textTurn('ok')]));
      prefill(h, 10);
      h.deps.limits = { ...h.deps.limits, maxTokens: 8_000 };
      await runTurn('next task', h.deps);
      expect(h.provider.calls.some((call) => call.req.system?.includes('GOAL:'))).toBe(false);
      expect(h.events).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          message: 'the conversation was not summarized: the token limit leaves no room for it',
        }),
      );
      expect(h.events).toContainEqual(
        expect.objectContaining({ type: 'context:compact', strategy: 'fallback' }),
      );
    });

    test("a summary's tokens count against the turn's limit", async () => {
      let summaries = 0;
      const turn = (req: { system?: string }): StreamEvent[] => {
        if (req.system?.includes('GOAL:') !== true) return textTurn('ok');
        summaries += 1;
        return textTurn(SUMMARY, { input: 39_000, output: 100 });
      };
      const h = harness(Array.from({ length: 10 }, () => turn));
      prefill(h, 10);
      h.deps.limits = { ...h.deps.limits, maxTokens: 40_000 };
      const result = await runTurn('next task', h.deps);
      // The summary spent nearly all of it: no request of the task follows.
      expect(summaries).toBeGreaterThan(0);
      expect(h.provider.calls).toHaveLength(summaries);
      expect(result).toMatchObject({ reason: 'budget', limit: 'tokens' });
    });

    test('a conversation above the trigger is compacted before the request', async () => {
      const h = harness(responder([() => textTurn('ok')]));
      prefill(h, 10);
      const result = await runTurn('next task', h.deps);
      expect(result.reason).toBe('done');
      expect(h.events.some((e) => e.type === 'context:compact' && e.reason === 'auto')).toBe(true);
      const last = h.provider.calls.at(-1)?.req;
      expect(last?.system).toBe('system for auto');
      const head = last?.messages[0]?.content;
      expect(Array.isArray(head) && head[0]?.type === 'text' ? head[0].text : '').toContain(
        '[compacted_history]',
      );
    });

    test('reasoning bound to the history is removed from the part a compaction keeps', async () => {
      const h = harness(
        responder([() => withReasoning('r1', textTurn('first answer')), () => textTurn('ok')]),
      );
      prefill(h, 12);
      h.deps.provider.capabilities.reasoning_bound_to_history = true;
      // Below the trigger for the first turn, above it for the second.
      h.deps.provider.capabilities.context_window = 100_000;
      await runTurn('first', h.deps);
      expect(reasoningIn(h.deps.conversation.messages())).toBe(1);
      h.deps.provider.capabilities.context_window = 16_000;
      expect((await runTurn('second', h.deps)).reason).toBe('done');
      expect(h.events.some((e) => e.type === 'context:compact' && e.reason === 'auto')).toBe(true);
      const last = h.provider.calls.at(-1)?.req.messages;
      expect(JSON.stringify(last)).toContain('first answer');
      expect(reasoningIn(last)).toBe(0);
    });

    test('reasoning removed after a mode switch no longer counts toward compacting', async () => {
      const large = 'x'.repeat(60_000);
      const h = harness(
        responder([
          () => [
            { kind: 'start', message_id: 'msg' },
            { kind: 'reasoning', provider: 'anthropic', data: { thinking: large, signature: 's' } },
            ...textTurn('done').slice(1),
          ],
          () => textTurn('ok'),
        ]),
      );
      h.deps.provider.capabilities.reasoning_bound_to_history = true;
      h.deps.provider.replaysReasoning = true;
      await runTurn('go', h.deps);
      // With the reasoning, the conversation would be above the trigger of this window.
      h.deps.provider.capabilities.context_window = 16_000;
      h.setMode('readonly');
      expect((await runTurn('more', h.deps)).reason).toBe('done');
      expect(h.events.some((e) => e.type === 'context:compact')).toBe(false);
      expect(reasoningIn(h.provider.calls.at(-1)?.req.messages)).toBe(0);
    });

    test('runtime notices reach the request intact when the step compacts first', async () => {
      const h = harness(responder([() => textTurn('ok')]));
      prefill(h, 10);
      const pending = [[{ text: 'job x ended' }]];
      h.deps.notices = () => pending.shift() ?? [];
      const result = await runTurn('next task', h.deps);
      expect(result.reason).toBe('done');
      expect(h.events.some((e) => e.type === 'context:compact' && e.reason === 'auto')).toBe(true);
      const summaries = h.provider.calls.filter((c) => c.req.system?.includes('GOAL:') === true);
      expect(summaries.length).toBeGreaterThan(0);
      expect(JSON.stringify(summaries.map((c) => c.req.messages))).not.toContain('job x ended');
      expect(JSON.stringify(h.provider.calls.at(-1)?.req.messages)).toContain(
        '<agent-note>job x ended</agent-note>',
      );
    });

    test('a compaction that cannot get below the trigger is not repeated every step', async () => {
      const h = harness(
        responder([
          () => toolTurn([{ id: 't1', name: 'read_file', args: {} }]),
          () => toolTurn([{ id: 't2', name: 'read_file', args: {} }]),
          () => textTurn('done'),
        ]),
      );
      prefill(h, 4);
      // A prompt that alone exceeds the trigger stays verbatim in the kept tail.
      await runTurn(`huge ${'z'.repeat(36_000)}`, h.deps);
      const compactions = h.events.filter((e) => e.type === 'context:compact');
      expect(compactions).toHaveLength(1);
    });

    test('a rejected request is compacted and retried once', async () => {
      const h = harness(responder([overflow, () => textTurn('ok')]));
      prefill(h, 4);
      const result = await runTurn('next task', h.deps);
      expect(result.reason).toBe('done');
      expect(h.events.some((e) => e.type === 'context:compact' && e.reason === 'overflow')).toBe(
        true,
      );
    });

    test('a notice in the latest message survives the compaction for a rejected request', async () => {
      const h = harness(responder([overflow, () => textTurn('ok')]));
      prefill(h, 4);
      const pending = [[{ text: 'job x ended' }], [{ text: 'second batch' }]];
      h.deps.notices = () => pending.shift() ?? [];
      expect((await runTurn('next task', h.deps)).reason).toBe('done');
      expect(h.events.some((e) => e.type === 'context:compact' && e.reason === 'overflow')).toBe(
        true,
      );
      const answered = JSON.stringify(h.provider.calls.at(-1)?.req.messages);
      expect(answered.match(/<agent-note>job x ended<\/agent-note>/g)).toHaveLength(1);
      // The retried request takes no second batch: one batch per request.
      expect(answered).not.toContain('second batch');
    });

    test('a turn without a prompt or notices makes no request, even above the trigger', async () => {
      const h = harness(responder([() => textTurn('never')]));
      prefill(h, 10);
      h.deps.notices = () => [];
      expect((await runTurn(null, h.deps)).reason).toBe('done');
      expect(h.provider.calls).toHaveLength(0);
    });

    test('a second overflow in the same step ends the turn instead of looping', async () => {
      const h = harness(responder([overflow, overflow, () => textTurn('never')]));
      prefill(h, 4);
      const result = await runTurn('next task', h.deps);
      expect(result.reason).toBe('budget');
      expect(result.limit).toBe('context');
      expect(result.message).toContain('does not fit');
    });

    test('an overflow reported inside the stream is recovered the same way', async () => {
      const inStream = (): StreamEvent[] => [
        { kind: 'start', message_id: 'm' },
        { kind: 'error', code: 'context_overflow', message: 'too long', retryable: false },
      ];
      const h = harness(responder([inStream, () => textTurn('ok')]));
      prefill(h, 4);
      expect((await runTurn('next task', h.deps)).reason).toBe('done');
    });

    test('an answer cut off by the window keeps its text and continues after compacting', async () => {
      const cut = (): StreamEvent[] => [
        { kind: 'start', message_id: 'm' },
        { kind: 'text_delta', text: 'partial answer' },
        { kind: 'stop', reason: 'model_context_window_exceeded' },
      ];
      const h = harness(responder([cut, () => textTurn('rest of the answer')]));
      prefill(h, 4);
      const result = await runTurn('next task', h.deps);
      expect(result.reason).toBe('done');
      const sent = JSON.stringify(h.provider.calls.at(-1)?.req.messages);
      expect(sent).toContain('partial answer');
      expect(sent).toContain('cut off by the context window');
    });
  });

  describe('project context', () => {
    const firstBlocks = (messages: ProviderMessage[] | undefined): string[] => {
      const content = messages?.[0]?.content;
      return Array.isArray(content) ? content.map((b) => (b.type === 'text' ? b.text : '')) : [];
    };

    test('opens the first user message of every request, also after a compaction', async () => {
      const h = harness([textTurn('one'), textTurn('two')], { projectContext: 'CONTEXT' });
      await runTurn('first', h.deps);
      const state = { ...emptySummary(), llmSummary: 'GOAL:\nx' };
      h.deps.conversation.replaceAfterCompaction(assembleHistory(state, []), state);
      await runTurn('second', h.deps);
      for (const call of h.provider.calls) {
        expect(call.req.system).not.toContain('CONTEXT');
        expect(firstBlocks(call.req.messages)[0]).toBe('CONTEXT');
      }
      expect(firstBlocks(h.provider.calls[1]?.req.messages)[1]).toStartWith(SUMMARY_OPEN);
      expect(JSON.stringify(h.deps.conversation.messages())).not.toContain('CONTEXT');
    });
  });

  describe('project instructions', () => {
    let root: string;

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'nullrivet-loop-')));
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    test('AGENTS.md files of a touched path are attached once to the tool result', async () => {
      const other = join(root, 'other');
      await mkdir(join(other, '.git'), { recursive: true });
      await writeFile(join(other, 'AGENTS.md'), 'use tabs');
      const reader = fakeTool('read_file', 'read', async (input) => ({
        content: 'file text',
        isError: false,
        touchedPaths: [join(other, String(input.path))],
      }));
      const h = harness(
        [
          toolTurn([{ id: 't1', name: 'read_file', args: { path: 'a.ts' } }]),
          toolTurn([{ id: 't2', name: 'read_file', args: { path: 'b.ts' } }]),
          textTurn('ok'),
        ],
        { tools: [reader], instructions: new InstructionsLoader({ home: root }) },
      );
      await runTurn('go', h.deps);
      const first = toolResults(h.provider.calls[1]?.req.messages.at(-1))[0] as { content: string };
      const second = toolResults(h.provider.calls[2]?.req.messages.at(-1))[0] as {
        content: string;
      };
      expect(first.content).toContain('file text');
      expect(first.content).toContain('use tabs');
      expect(first.content).toContain(`source="${join(other, 'AGENTS.md')}"`);
      expect(second.content).toBe('file text');
    });

    test('a write is held back until the AGENTS.md files governing its path were shown', async () => {
      const other = join(root, 'other');
      await mkdir(join(other, '.git'), { recursive: true });
      await writeFile(join(other, 'AGENTS.md'), 'use tabs');
      let writes = 0;
      const writer: Tool = {
        ...fakeTool('write_file', 'write', async () => {
          writes++;
          return { content: 'written', isError: false };
        }),
        targetPaths: (input) => [join(other, String(input.path))],
      };
      const h = harness(
        [
          toolTurn([{ id: 't1', name: 'write_file', args: { path: 'new/a.ts' } }]),
          toolTurn([{ id: 't2', name: 'write_file', args: { path: 'new/a.ts' } }]),
          textTurn('ok'),
        ],
        { tools: [writer], instructions: new InstructionsLoader({ home: root }) },
      );
      await runTurn('go', h.deps);
      const first = toolResults(h.provider.calls[1]?.req.messages.at(-1))[0] as {
        content: string;
        is_error?: boolean;
      };
      const second = toolResults(h.provider.calls[2]?.req.messages.at(-1))[0] as {
        content: string;
      };
      expect(first.is_error).toBe(true);
      expect(first.content).toContain('[instructions.new]');
      expect(first.content).toContain('use tabs');
      expect(second.content).toBe('written');
      expect(writes).toBe(1);
    });

    test('a write later in the same response is held back too', async () => {
      const other = join(root, 'other');
      await mkdir(join(other, '.git'), { recursive: true });
      await writeFile(join(other, 'AGENTS.md'), 'use tabs');
      let writes = 0;
      const writer: Tool = {
        ...fakeTool('write_file', 'write', async () => {
          writes++;
          return { content: 'written', isError: false };
        }),
        targetPaths: (input) => [join(other, String(input.path))],
      };
      const reader = fakeTool('read_file', 'read', async (input) => ({
        content: 'file text',
        isError: false,
        touchedPaths: [join(other, String(input.path))],
      }));
      const h = harness(
        [
          toolTurn([
            { id: 't1', name: 'read_file', args: { path: 'a.ts' } },
            { id: 't2', name: 'write_file', args: { path: 'a.ts' } },
            { id: 't3', name: 'write_file', args: { path: 'b.ts' } },
          ]),
          toolTurn([{ id: 't4', name: 'write_file', args: { path: 'a.ts' } }]),
          textTurn('ok'),
        ],
        { tools: [reader, writer], instructions: new InstructionsLoader({ home: root }) },
      );
      await runTurn('go', h.deps);
      const batch = toolResults(h.provider.calls[1]?.req.messages.at(-1)) as {
        content: string;
        is_error?: boolean;
      }[];
      expect(batch[0]?.content).toContain('use tabs');
      for (const held of [batch[1], batch[2]]) {
        expect(held?.is_error).toBe(true);
        expect(held?.content).toContain('attached to an earlier tool result of this response');
      }
      expect(writes).toBe(1);
    });
  });
});
