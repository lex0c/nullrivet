import { describe, expect, test } from 'bun:test';
import { collectStep } from '../../src/agent/collect.ts';
import { INVALID_TOOL_CALL } from '../../src/providers/errors.ts';
import type { StreamEvent } from '../../src/providers/types.ts';

const fromEvents = (events: StreamEvent[]): AsyncIterable<StreamEvent> =>
  (async function* () {
    for (const e of events) yield e;
  })();

describe('collectStep', () => {
  test('text-only stream', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm1' },
        { kind: 'text_delta', text: 'hello ' },
        { kind: 'text_delta', text: 'world' },
        { kind: 'stop', reason: 'end_turn' },
      ]),
    );
    expect(out.message_id).toBe('m1');
    expect(out.text).toBe('hello world');
    expect(out.tool_uses).toEqual([]);
    expect(out.stop_reason).toBe('end_turn');
    expect(out.errors).toEqual([]);
  });

  test('reasoning events are collected verbatim into reasoning[]', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm_r' },
        { kind: 'thinking_delta', text: 'think live' },
        {
          kind: 'reasoning',
          provider: 'anthropic',
          data: { thinking: 'think live', signature: 'SIG1' },
        },
        { kind: 'text_delta', text: 'answer' },
        { kind: 'stop', reason: 'end_turn' },
      ]),
    );
    expect(out.reasoning).toEqual([
      {
        type: 'reasoning',
        provider: 'anthropic',
        data: { thinking: 'think live', signature: 'SIG1' },
      },
    ]);
    // thinking-delta still feeds the live-display text channel, orthogonally.
    expect(out.thinking).toBe('think live');
    expect(out.text).toBe('answer');
  });

  test('order preserves interleaved reasoning/tool_use/text (not bucketed grouping)', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm_i' },
        { kind: 'reasoning', provider: 'anthropic', data: { thinking: 't1', signature: 'S1' } },
        { kind: 'text_delta', text: 'let me look' },
        { kind: 'tool_use_start', id: 'c1', name: 'read' },
        { kind: 'tool_use_stop', id: 'c1', final_args: { p: '/a' } },
        { kind: 'reasoning', provider: 'anthropic', data: { thinking: 't2', signature: 'S2' } },
        { kind: 'tool_use_start', id: 'c2', name: 'read' },
        { kind: 'tool_use_stop', id: 'c2', final_args: { p: '/b' } },
        { kind: 'stop', reason: 'tool_use' },
      ]),
    );
    // Buckets still populated for order-agnostic consumers.
    expect(out.reasoning).toHaveLength(2);
    expect(out.tool_uses).toHaveLength(2);
    // order captures the exact emission sequence.
    expect(out.order.map((b) => b.kind)).toEqual([
      'reasoning',
      'text',
      'tool_use',
      'reasoning',
      'tool_use',
    ]);
    const textBlock = out.order.find((b) => b.kind === 'text');
    expect(textBlock).toEqual({ kind: 'text', text: 'let me look' });
  });

  test('single tool_use accumulates name from start, args from stop', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm2' },
        { kind: 'tool_use_start', id: 't1', name: 'read_file' },
        { kind: 'tool_use_delta', id: 't1', partial_args: '{"path":' },
        { kind: 'tool_use_delta', id: 't1', partial_args: '"/x"}' },
        { kind: 'tool_use_stop', id: 't1', final_args: { path: '/x' } },
        { kind: 'stop', reason: 'tool_use' },
      ]),
    );
    expect(out.tool_uses).toEqual([{ id: 't1', name: 'read_file', input: { path: '/x' } }]);
    expect(out.stop_reason).toBe('tool_use');
  });

  test('refuses arguments nested deeper than the bound as an invalid call, however deep', async () => {
    // The arguments object, then `levels` arrays inside it.
    const nested = (levels: number): Record<string, unknown> => {
      let value: unknown = 1;
      for (let i = 0; i < levels; i++) value = [value];
      return { x: value };
    };
    const step = (args: Record<string, unknown>) =>
      collectStep(
        fromEvents([
          { kind: 'start', message_id: 'm' },
          { kind: 'tool_use_start', id: 't1', name: 'read_file' },
          { kind: 'tool_use_stop', id: 't1', final_args: args },
          { kind: 'stop', reason: 'tool_use' },
        ]),
      );
    const within = await step(nested(63));
    expect(within.tool_uses).toHaveLength(1);
    expect(within.errors).toEqual([]);
    for (const levels of [64, 1_000_000]) {
      const past = await step(nested(levels));
      expect(past.tool_uses).toEqual([]);
      expect(past.errors).toEqual([
        {
          code: INVALID_TOOL_CALL,
          message: 'the arguments of tool call read_file (t1) nest deeper than 64 levels',
          retryable: false,
        },
      ]);
    }
  });

  // The size estimate and the session snapshot walk stored reasoning data by recursion.
  test('reasoning data nested past the limit is not kept, and the step fails', async () => {
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        { kind: 'reasoning', provider: 'openrouter', data: { reasoning_details: deep } },
        {
          kind: 'reasoning',
          provider: 'openrouter',
          data: { reasoning_details: [{ text: 'ok' }] },
        },
        { kind: 'text_delta', text: 'answer' },
        { kind: 'stop', reason: 'end_turn' },
      ]),
    );
    expect(out.reasoning).toEqual([
      { type: 'reasoning', provider: 'openrouter', data: { reasoning_details: [{ text: 'ok' }] } },
    ]);
    expect(out.order.filter((b) => b.kind === 'reasoning')).toHaveLength(1);
    expect(out.errors).toEqual([
      {
        code: 'agent.reasoning_too_deep',
        message: 'the reasoning data of the response nests deeper than 64 levels',
        retryable: false,
      },
    ]);
  });

  describe('with an output limit', () => {
    const endless = (text: string): AsyncIterable<StreamEvent> =>
      (async function* () {
        yield { kind: 'start', message_id: 'm' } as const;
        for (;;) yield { kind: 'text_delta', text } as const;
      })();

    test('a stream past what the limit can hold is stopped, and what it streamed is not kept', async () => {
      const shown: StreamEvent[] = [];
      const out = await collectStep(endless('x'.repeat(1_000)), (e) => shown.push(e), 100_000);
      expect(out.text).toBe('');
      expect(out.order).toEqual([]);
      expect(out.errors).toEqual([
        {
          code: 'stream.too_long',
          message:
            'the response went past 6400000 characters, more than its limit of 100000 output tokens can hold',
          retryable: false,
        },
      ]);
      expect(shown.length).toBeLessThan(6_400 + 2);
    });

    // An empty delta keeps the stall timer from firing without adding to the response.
    test('a stream of empty deltas is stopped too', async () => {
      const out = await collectStep(endless(''), undefined, 100);
      expect(out.errors.map((e) => e.code)).toEqual(['stream.too_long']);
    });

    // A tokenizer has tokens of many characters, such as a run of spaces or dashes, and a small
    // limit still leaves room for reasoning data, which has no relation to the token count.
    test('a response within the limit is kept whole, also with a small limit', async () => {
      const text = 'y'.repeat(200_000);
      const out = await collectStep(
        fromEvents([
          { kind: 'start', message_id: 'm' },
          { kind: 'text_delta', text },
          { kind: 'stop', reason: 'end_turn' },
        ]),
        undefined,
        100,
      );
      expect(out.errors).toEqual([]);
      expect(out.text).toBe(text);
    });
  });

  test('parallel tool_uses are tracked independently by id', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        { kind: 'tool_use_start', id: 'a', name: 'read_file' },
        { kind: 'tool_use_start', id: 'b', name: 'glob' },
        { kind: 'tool_use_stop', id: 'b', final_args: { pattern: '*' } },
        { kind: 'tool_use_stop', id: 'a', final_args: { path: '/x' } },
        { kind: 'stop', reason: 'tool_use' },
      ]),
    );
    expect(out.tool_uses).toHaveLength(2);
    expect(out.tool_uses.find((t) => t.id === 'a')?.name).toBe('read_file');
    expect(out.tool_uses.find((t) => t.id === 'b')?.name).toBe('glob');
  });

  test('text and tool_use coexist', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        { kind: 'text_delta', text: 'using read_file' },
        { kind: 'tool_use_start', id: 't', name: 'read_file' },
        { kind: 'tool_use_stop', id: 't', final_args: {} },
        { kind: 'stop', reason: 'tool_use' },
      ]),
    );
    expect(out.text).toBe('using read_file');
    expect(out.tool_uses).toHaveLength(1);
  });

  test('thinking_delta accumulates separately from text', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        { kind: 'thinking_delta', text: 'pondering...' },
        { kind: 'text_delta', text: 'reply' },
        { kind: 'stop', reason: 'end_turn' },
      ]),
    );
    expect(out.thinking).toBe('pondering...');
    expect(out.text).toBe('reply');
  });

  test('error events are captured', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        {
          kind: 'error',
          code: 'tool_args_parse_error',
          message: 'bad json',
          retryable: false,
        },
        { kind: 'stop', reason: 'end_turn' },
      ]),
    );
    expect(out.errors).toEqual([
      { code: 'tool_args_parse_error', message: 'bad json', retryable: false },
    ]);
  });

  test('orphan tool_use_stop becomes a collect error (defensive)', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        { kind: 'tool_use_stop', id: 'never-started', final_args: {} },
        { kind: 'stop', reason: 'end_turn' },
      ]),
    );
    expect(out.tool_uses).toEqual([]);
    expect(out.errors[0]?.code).toBe('agent.orphan_tool_use_stop');
  });

  test('defaults stop_reason to end_turn when no stop event', async () => {
    const out = await collectStep(fromEvents([{ kind: 'text_delta', text: 'x' }]));
    expect(out.stop_reason).toBe('end_turn');
  });

  test('captures usage event and flips usageSeen', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        { kind: 'usage', usage: { input: 50, output: 10, cache_read: 5, cache_creation: 0 } },
        { kind: 'stop', reason: 'end_turn' },
      ]),
    );
    expect(out.usageSeen).toBe(true);
    expect(out.usage).toEqual({ input: 50, output: 10, cache_read: 5, cache_creation: 0 });
  });

  test('absent usage event leaves usageSeen=false and usage at zero', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        { kind: 'text_delta', text: 'hi' },
        { kind: 'stop', reason: 'end_turn' },
      ]),
    );
    expect(out.usageSeen).toBe(false);
    expect(out.usage).toEqual({ input: 0, output: 0, cache_read: 0, cache_creation: 0 });
  });

  test('usage emitted mid-stream is honored; later usage events overwrite', async () => {
    // The canonical contract is "usage right before stop", but the
    // collector's `last usage wins` rule lets adapters that report
    // partial counts mid-stream still produce sensible numbers.
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        { kind: 'usage', usage: { input: 50, output: 5, cache_read: 0, cache_creation: 0 } },
        { kind: 'text_delta', text: 'more' },
        { kind: 'usage', usage: { input: 50, output: 12, cache_read: 0, cache_creation: 0 } },
        { kind: 'stop', reason: 'end_turn' },
      ]),
    );
    expect(out.usage.output).toBe(12);
    expect(out.usageSeen).toBe(true);
  });

  test('a stream that ends without a stop is incomplete and can be retried', async () => {
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        { kind: 'text_delta', text: 'half an ans' },
      ]),
    );
    expect(out.errors).toEqual([
      {
        code: 'stream.incomplete',
        message: 'the response stream ended before the model finished',
        retryable: true,
      },
    ]);
    const failed = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        { kind: 'error', code: 'x', message: 'boom', retryable: false },
      ]),
    );
    expect(failed.errors.map((e) => e.code)).toEqual(['x']);
  });
});

describe('text blocks of one response', () => {
  const reasoning: StreamEvent = { kind: 'reasoning', provider: 'openai', data: { id: 'r' } };
  const collect = async (events: StreamEvent[]) => {
    const shown: string[] = [];
    const out = await collectStep(
      fromEvents([
        { kind: 'start', message_id: 'm' },
        ...events,
        { kind: 'stop', reason: 'end_turn' },
      ]),
      (event) => {
        if (event.kind === 'text_delta') shown.push(event.text);
      },
    );
    return { out, shown: shown.join('') };
  };

  test('a block after reasoning is shown as a new paragraph and stored unchanged', async () => {
    const { out, shown } = await collect([
      { kind: 'text_delta', text: '```text\nhello\n```' },
      reasoning,
      { kind: 'text_delta', text: "I'm in " },
      { kind: 'text_delta', text: 'readonly mode.' },
      reasoning,
    ]);
    expect(shown).toBe("```text\nhello\n```\n\nI'm in readonly mode.");
    expect(out.text).toBe(shown);
    expect(out.order.filter((b) => b.kind === 'text')).toEqual([
      { kind: 'text', text: '```text\nhello\n```' },
      { kind: 'text', text: "I'm in readonly mode." },
    ]);
  });

  test('the separator only adds the line breaks the first block lacks', async () => {
    const oneBreak = await collect([
      { kind: 'text_delta', text: 'a\n' },
      reasoning,
      { kind: 'text_delta', text: 'b' },
    ]);
    expect(oneBreak.shown).toBe('a\n\nb');
    const twoBreaks = await collect([
      { kind: 'text_delta', text: 'a\n\n' },
      reasoning,
      { kind: 'text_delta', text: 'b' },
    ]);
    expect(twoBreaks.shown).toBe('a\n\nb');
  });

  test('the first block of a response gets no separator, even after reasoning', async () => {
    const { shown } = await collect([reasoning, { kind: 'text_delta', text: 'answer' }]);
    expect(shown).toBe('answer');
  });
});
