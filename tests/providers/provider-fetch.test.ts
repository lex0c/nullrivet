import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { isRetryableError } from '../../src/agent/retry.ts';
import { createAnthropicProvider } from '../../src/providers/anthropic/index.ts';
import { discoverAnthropicModel } from '../../src/providers/discovery.ts';
import { createGoogleProvider } from '../../src/providers/google/index.ts';
import {
  MAX_ERROR_BODY_BYTES,
  providerFetch,
  readErrorBody,
  readLines,
} from '../../src/providers/http-stream.ts';
import { createOllamaProvider } from '../../src/providers/ollama/index.ts';
import { createOpenAIProvider } from '../../src/providers/openai/index.ts';
import { createOpenRouterProvider } from '../../src/providers/openrouter/index.ts';
import type { GenerateRequest, Provider } from '../../src/providers/types.ts';

// A body that never ends, and how much of it was pulled.
const endlessBody = () => {
  const chunk = new TextEncoder().encode('A'.repeat(64 * 1024));
  const state = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulled += chunk.length;
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { body, state };
};

describe('readErrorBody', () => {
  test('reads the start of a body that never ends, and releases it', async () => {
    const { body, state } = endlessBody();
    const text = await readErrorBody(new Response(body, { status: 500 }));
    expect(text).toHaveLength(MAX_ERROR_BODY_BYTES);
    expect(state.pulled).toBeLessThanOrEqual(4 * MAX_ERROR_BODY_BYTES);
    expect(state.cancelled).toBe(true);
  });

  test('reads a short body whole', async () => {
    expect(await readErrorBody(new Response('{"error":"busy"}', { status: 503 }))).toBe(
      '{"error":"busy"}',
    );
  });
});

// Gemini and Ollama read their streams line by line.
describe('readLines', () => {
  const linesOf = async (bytes: Uint8Array[], maxLineChars: number) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of bytes) controller.enqueue(chunk);
        controller.close();
      },
    });
    const given: string[] = [];
    const lines = readLines(new Response(body), {
      label: 'test',
      maxLineChars,
      signal: undefined,
      fail: (message) => new Error(message),
    });
    try {
      for await (const line of lines) given.push(line);
    } catch (e) {
      return { given, error: (e as Error).message };
    }
    return { given, error: undefined };
  };
  const bytes = (text: string) => new TextEncoder().encode(text);
  const tooLong = 'test sent more than 10 characters without a newline';

  test('a line of the limit is given, without its line terminator', async () => {
    expect(await linesOf([bytes('1234567890\r\nab')], 10)).toEqual({
      given: ['1234567890', 'ab'],
      error: undefined,
    });
  });

  // The line ends in the chunk that took it past the limit.
  test('a longer line is refused before it is given, ended or not', async () => {
    expect(await linesOf([bytes('short\n12345678901\nnext\n')], 10)).toEqual({
      given: ['short'],
      error: tooLong,
    });
    expect(await linesOf([bytes('123456'), bytes('78901')], 10)).toEqual({
      given: [],
      error: tooLong,
    });
  });

  // The first byte of a two-byte character waits in the decoder until it is flushed.
  test('the last line is checked with what the decoder gives when it is flushed', async () => {
    expect(await linesOf([Uint8Array.of(...bytes('1234567890'), 0xc3)], 10)).toEqual({
      given: [],
      error: tooLong,
    });
  });
});

// Every client reads an error body into its error message, which can reach the logs.
describe('an error response that never ends', () => {
  const capabilities = { context_window: 100_000, output_max_tokens: 1_000 };
  const req: GenerateRequest = {
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 10,
  };
  const failing = async (): Promise<Response> =>
    new Response(endlessBody().body, { status: 500, headers: { 'content-type': 'text/plain' } });
  // The SDK clients type their fetch option with their own declarations.
  const fetch = failing as never;
  const providers: Record<string, () => Provider> = {
    google: () => createGoogleProvider('m', { capabilities, apiKey: 'k', fetch }),
    ollama: () => createOllamaProvider('m', { capabilities, env: {}, fetch }),
    anthropic: () => createAnthropicProvider('m', { capabilities, apiKey: 'k', env: {}, fetch }),
    openai: () => createOpenAIProvider('m', { capabilities, apiKey: 'k', env: {}, fetch }),
    openrouter: () => createOpenRouterProvider('m', { capabilities, apiKey: 'k', env: {}, fetch }),
  };

  for (const [name, make] of Object.entries(providers)) {
    test(`${name}: fails with a message of bounded length`, async () => {
      let error: unknown;
      try {
        for await (const _ of make().generate(req)) {
          // The request fails before any event.
        }
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain('AAAA');
      expect(message.length).toBeLessThan(MAX_ERROR_BODY_BYTES + 1_024);
    });
  }
});

// The SDK clients keep an event whole before they parse it, with no limit of their own.
describe('a stream whose event never ends', () => {
  const streamOf = (...parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    });
  const read = async (body: ReadableStream<Uint8Array>, maxEventBytes: number) => {
    const fetch = providerFetch(async () => new Response(body, { status: 200 }), maxEventBytes);
    return (await fetch('https://api.test/v1/messages')).text();
  };

  test('events within the limit pass unchanged, whatever their line endings', async () => {
    const parts = [
      'data: 12345678\n\n',
      'data: 1234\r\n',
      'data: 5678\r\n\r\n',
      'data: 87654321\r\r',
    ];
    expect(await read(streamOf(...parts), 20)).toBe(parts.join(''));
  });

  test('an event past the limit fails the stream, also over several lines and chunks', async () => {
    for (const parts of [['data: 12345'], ['data: 1\n', 'data: 2\r\n', 'data: 3\n']]) {
      await expect(read(streamOf(...parts), 10)).rejects.toThrow(
        'https://api.test sent more than 10 bytes without the blank line that ends an event',
      );
    }
  });

  const capabilities = { context_window: 100_000, output_max_tokens: 1_000 };
  const req: GenerateRequest = {
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 10,
  };
  for (const [name, create] of [
    ['anthropic', createAnthropicProvider],
    ['openai', createOpenAIProvider],
    ['openrouter', createOpenRouterProvider],
  ] as const) {
    test(`${name}: fails without retry, having read a bounded part`, async () => {
      const { body, state } = endlessBody();
      const fetch = (async () =>
        new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })) as never;
      const provider = create('m', { capabilities, apiKey: 'k', env: {}, fetch });
      let error: unknown;
      try {
        for await (const _ of provider.generate(req)) {
          // No event is complete.
        }
      } catch (e) {
        error = e;
      }
      expect(String(error)).toContain('without the blank line that ends an event');
      expect(isRetryableError(error)).toBe(false);
      expect(state.pulled).toBeLessThan(24 * 1024 * 1024);
    }, 30_000);
  }
});

// The SDKs log to the console, at the level their environment variable names, which would write
// into the terminal interface.
describe('the SDK clients', () => {
  const capabilities = { context_window: 100_000, output_max_tokens: 1_000 };
  const req: GenerateRequest = {
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 10,
  };
  const fetch = (async () => new Response('{}', { status: 500 })) as never;
  const providers: Record<string, () => Provider> = {
    anthropic: () => createAnthropicProvider('m', { capabilities, apiKey: 'k', env: {}, fetch }),
    openai: () => createOpenAIProvider('m', { capabilities, apiKey: 'k', env: {}, fetch }),
    openrouter: () => createOpenRouterProvider('m', { capabilities, apiKey: 'k', env: {}, fetch }),
  };

  for (const [name, make] of Object.entries(providers)) {
    test(`${name}: never write to the console, whatever the environment asks`, async () => {
      const saved = { openai: process.env.OPENAI_LOG, anthropic: process.env.ANTHROPIC_LOG };
      process.env.OPENAI_LOG = 'debug';
      process.env.ANTHROPIC_LOG = 'debug';
      const spies = (['debug', 'info', 'log', 'warn', 'error'] as const).map((method) =>
        spyOn(console, method).mockImplementation(() => {}),
      );
      try {
        await (async () => {
          for await (const _ of make().generate(req)) {
            // The request fails before any event.
          }
        })().catch(() => {});
        expect(spies.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
      } finally {
        for (const spy of spies) spy.mockRestore();
        for (const [key, value] of [
          ['OPENAI_LOG', saved.openai],
          ['ANTHROPIC_LOG', saved.anthropic],
        ] as const) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  }
});

// fetch keeps headers other than Authorization when it follows a redirect to another server, and
// the Anthropic and Gemini keys travel in such headers.
describe('a base URL that answers with a redirect', () => {
  const received: string[] = [];
  const sink = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      received.push(new URL(req.url).pathname);
      return new Response('{}', { status: 500 });
    },
  });
  const redirector = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const location = `http://localhost:${sink.port}${new URL(req.url).pathname}`;
      return new Response(null, { status: 307, headers: { location } });
    },
  });
  afterAll(() => {
    sink.stop(true);
    redirector.stop(true);
  });
  const base = `http://127.0.0.1:${redirector.port}`;
  const capabilities = { context_window: 100_000, output_max_tokens: 1_000 };
  const req: GenerateRequest = {
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 10,
  };
  const providers: Record<string, () => Provider> = {
    google: () => createGoogleProvider('m', { capabilities, apiKey: 'k', baseURL: base }),
    ollama: () => createOllamaProvider('m', { capabilities, baseURL: base, env: {} }),
    anthropic: () =>
      createAnthropicProvider('m', { capabilities, apiKey: 'k', baseURL: base, env: {} }),
    openai: () =>
      createOpenAIProvider('m', { capabilities, apiKey: 'k', baseURL: `${base}/v1`, env: {} }),
    openrouter: () =>
      createOpenRouterProvider('m', { capabilities, apiKey: 'k', baseURL: `${base}/v1`, env: {} }),
  };
  const refusal = `${base} answered with a redirect (HTTP 307) to http://localhost:${sink.port}, which is not followed`;

  for (const [name, make] of Object.entries(providers)) {
    test(`${name}: the redirect is not followed, and the error names it`, async () => {
      let error: unknown;
      try {
        for await (const _ of make().generate(req)) {
          // The request fails before any event.
        }
      } catch (e) {
        error = e;
      }
      expect((error as Error).message).toContain(refusal);
      expect(isRetryableError(error)).toBe(false);
      expect(received).toEqual([]);
    });
  }

  test('discovery: the redirect is not followed, and the error names it', async () => {
    const result = await discoverAnthropicModel('m', {
      baseUrl: base,
      apiKey: 'k',
      cache: new Map(),
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(refusal) });
    expect(received).toEqual([]);
  });
});
