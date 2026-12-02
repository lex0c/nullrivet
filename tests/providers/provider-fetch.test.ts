import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { isRetryableError } from '../../src/agent/retry.ts';
import { createAnthropicProvider } from '../../src/providers/anthropic/index.ts';
import { discoverAnthropicModel } from '../../src/providers/discovery.ts';
import { createGoogleProvider } from '../../src/providers/google/index.ts';
import { MAX_ERROR_BODY_BYTES, readErrorBody } from '../../src/providers/http-stream.ts';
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
