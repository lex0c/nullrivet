import { afterAll, describe, expect, test } from 'bun:test';
import { McpClient, McpRequestError, parseMessage } from '../../src/mcp/client.ts';
import { HttpTransport } from '../../src/mcp/http.ts';
import { EventLines } from '../../src/mcp/sse.ts';

// Random inputs for the parsers of what a server sends: JSON-RPC messages, the lines of a stream
// of events, and whole streams over HTTP. The seed is fixed so that a failure repeats; FUZZ_SEED
// explores others.

const SEED = Number(process.env.FUZZ_SEED ?? 20261202);

// mulberry32: a small generator whose sequence is fixed by its seed.
const generator = (seed: number) => {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number): number => Math.floor(next() * max);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)] as T;
  return { next, int, pick };
};
type Random = ReturnType<typeof generator>;

const CHARS = ['a', 'Z', '0', ' ', '"', '\\', ':', ',', '{', '}', '[', ']', 'é', '€', '😀', '\t'];
const text = (random: Random, max = 12): string =>
  Array.from({ length: random.int(max) }, () => random.pick(CHARS)).join('');

const KEYS = ['jsonrpc', 'id', 'method', 'params', 'result', 'error', 'code', 'message', 'data'];
const value = (random: Random, depth = 0): unknown => {
  switch (random.int(depth > 2 ? 5 : 7)) {
    case 0:
      return null;
    case 1:
      return random.next() < 0.5;
    case 2:
      return random.pick([0, 1, -1, 2.5, 2 ** 53, -(2 ** 60), 1e308]);
    case 3:
      return random.pick(['2.0', 'tools/call', 'ping', '', text(random)]);
    case 4:
      return text(random);
    case 5:
      return Array.from({ length: random.int(4) }, () => value(random, depth + 1));
    default: {
      const object: Record<string, unknown> = {};
      for (let i = random.int(6); i > 0; i -= 1) {
        object[random.next() < 0.8 ? random.pick(KEYS) : text(random, 6)] = value(
          random,
          depth + 1,
        );
      }
      return object;
    }
  }
};

const VALID = [
  { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'ok' }] } },
  { jsonrpc: '2.0', id: 'a', error: { code: -32602, message: 'bad' } },
  { jsonrpc: '2.0', id: 7, method: 'ping' },
  { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } },
].map((message) => JSON.stringify(message));

const mutated = (random: Random, source: string): string => {
  let out = source;
  for (let i = 1 + random.int(3); i > 0; i -= 1) {
    const at = random.int(out.length + 1);
    switch (random.int(4)) {
      case 0:
        out = out.slice(0, at) + out.slice(at + 1);
        break;
      case 1:
        out = out.slice(0, at) + random.pick(CHARS) + out.slice(at);
        break;
      case 2:
        out = out.slice(0, at);
        break;
      default:
        out = out.slice(0, at) + random.pick(CHARS) + out.slice(at + 1);
    }
  }
  return out;
};

describe('parseMessage', () => {
  test('never throws, and what it accepts holds what its kind promises', () => {
    const random = generator(SEED);
    for (let round = 0; round < 5_000; round += 1) {
      const input =
        round % 2 === 0 ? JSON.stringify(value(random)) : mutated(random, random.pick(VALID));
      const message = parseMessage(input);
      if (message.kind === 'invalid') {
        expect(typeof message.problem).toBe('string');
        continue;
      }
      const parsed = JSON.parse(input) as Record<string, unknown>;
      expect(parsed.jsonrpc).toBe('2.0');
      if (message.kind === 'notification') {
        expect(typeof message.method).toBe('string');
        expect(parsed.id).toBeUndefined();
      } else if (message.kind === 'request') {
        expect(typeof message.method).toBe('string');
        expect(['number', 'string']).toContain(typeof message.id);
      } else {
        expect(['number', 'string']).toContain(typeof message.id);
        const { result, error } = message.response;
        expect((result === undefined) !== (error === undefined)).toBe(true);
        if (result !== undefined) expect(typeof result).toBe('object');
        if (error !== undefined) {
          expect(Number.isInteger(error.code)).toBe(true);
          expect(typeof error.message).toBe('string');
        }
      }
    }
  });
});

const TERMINATORS = ['\n', '\r\n', '\r'];

// Lines and their terminators. An empty line ended by LF right after a CR reads as one CRLF, so
// that sequence is not generated: it is the format's, not a choice of the splitter.
const terminated = (random: Random, lines: readonly string[]): string => {
  let joined = '';
  let previous = '';
  for (const line of lines) {
    let end = random.pick(TERMINATORS);
    if (previous === '\r' && line === '' && end === '\n') end = '\r\n';
    joined += line + end;
    previous = end;
  }
  return joined;
};

const terminatedLines = (random: Random, count: number): { lines: string[]; bytes: Buffer } => {
  const lines = Array.from({ length: count }, () => (random.next() < 0.2 ? '' : text(random, 20)));
  return { lines, bytes: Buffer.from(terminated(random, lines), 'utf8') };
};

// `bytes` cut at random offsets, inside characters and CRLFs included, with empty chunks between.
const chunked = (random: Random, bytes: Buffer): Buffer[] => {
  const chunks: Buffer[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (random.next() < 0.1) chunks.push(Buffer.alloc(0));
    const size = 1 + random.int(Math.min(16, bytes.length - at));
    chunks.push(bytes.subarray(at, at + size));
    at += size;
  }
  return chunks;
};

describe('EventLines', () => {
  test('gives the same lines however the stream is cut, with any terminator', () => {
    const random = generator(SEED + 1);
    for (let round = 0; round < 2_000; round += 1) {
      const { lines, bytes } = terminatedLines(random, 1 + random.int(12));
      const splitter = new EventLines(1024);
      const got = chunked(random, bytes).flatMap((chunk) => splitter.push(chunk) ?? ['<null>']);
      expect(got).toEqual(lines);
    }
  });

  test('an empty chunk between a CR and its LF ends one line, not two', () => {
    const splitter = new EventLines(64);
    expect(splitter.push(Buffer.from('id: 5\r'))).toEqual(['id: 5']);
    expect(splitter.push(Buffer.alloc(0))).toEqual([]);
    expect(splitter.push(Buffer.from('\ndata: x\r\n\r\n'))).toEqual(['data: x', '']);
  });

  test('refuses a line longer than its limit, cut or whole', () => {
    expect(new EventLines(8).push(Buffer.from('123456789\n'))).toBeNull();
    const splitter = new EventLines(8);
    expect(splitter.push(Buffer.from('12345'))).toEqual([]);
    expect(splitter.push(Buffer.from('6789'))).toBeNull();
    expect(new EventLines(8).push(Buffer.from('12345678\n'))).toEqual(['12345678']);
  });
});

// A server whose every tools/call is answered by the next stream of `streams`, made for the id of
// the call and sent in its chunks.
const streams: ((id: number) => Buffer[])[] = [];
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 });
    const body = (await req.json()) as { id?: number; method?: string };
    if (body.id === undefined || body.method === undefined) {
      return new Response(null, { status: 202 });
    }
    if (body.method === 'initialize') {
      return Response.json(
        {
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } },
        },
        { headers: { 'mcp-session-id': 'fuzz' } },
      );
    }
    if (body.method === 'tools/list') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [] } });
    }
    const chunks = streams.shift()?.(body.id) ?? [];
    return new Response(
      new ReadableStream({
        async pull(controller) {
          const next = chunks.shift();
          if (next === undefined) controller.close();
          else controller.enqueue(next);
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  },
});

afterAll(() => {
  server.stop(true);
});

const connected = async (): Promise<McpClient> => {
  const client = new McpClient(
    'fuzz',
    new HttpTransport({ url: new URL(`http://127.0.0.1:${server.port}/mcp`) }),
    { connectTimeoutMs: 5_000 },
  );
  await client.connect();
  return client;
};

const NOISE = [
  (random: Random) => `: ${text(random)}`,
  () => `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}`,
  () => 'event: message',
  (random: Random) => `retry: ${1 + random.int(5)}`,
  (random: Random) => `x-unknown: ${text(random)}`,
  () => 'data:',
];

// A text without the characters responseLines cuts after, so that every cut is outside a string.
const answerText = (random: Random): string => text(random, 30).replace(/[,{]/g, '');

// The response to the call, as data lines cut where JSON allows a line break.
const responseLines = (random: Random, id: number, answer: string): string[] => {
  const json = JSON.stringify({
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: answer }] },
  });
  const pieces = json.split(/(?<=[,{])/);
  const lines: string[] = [];
  let current = '';
  for (const piece of pieces) {
    current += piece;
    if (random.next() < 0.3) {
      lines.push(`data: ${current}`);
      current = '';
    }
  }
  if (current !== '') lines.push(`data: ${current}`);
  return lines;
};

const streamOf = (random: Random, lines: string[]): Buffer =>
  Buffer.from((random.next() < 0.2 ? '\uFEFF' : '') + terminated(random, lines), 'utf8');

describe('a stream of events over HTTP', () => {
  test('the response is found among noise, whatever the terminators and the cuts', async () => {
    const random = generator(SEED + 2);
    const client = await connected();
    for (let round = 0; round < 40; round += 1) {
      const answer = answerText(random);
      streams.push((id) => {
        const lines: string[] = [];
        for (let i = random.int(6); i > 0; i -= 1) lines.push(random.pick(NOISE)(random), '');
        lines.push(...responseLines(random, id, answer), '');
        return chunked(random, streamOf(random, lines));
      });
      const response = await client.callTool(
        't',
        {},
        { signal: new AbortController().signal, timeoutMs: 5_000 },
      );
      expect(response.result?.content).toEqual([{ type: 'text', text: answer }]);
    }
  });

  test('a corrupted stream ends the call with an error of the client, never another', async () => {
    const random = generator(SEED + 3);
    const client = await connected();
    for (let round = 0; round < 40; round += 1) {
      streams.push((id) => {
        const lines = [...responseLines(random, id, answerText(random)), ''];
        const stream = streamOf(random, lines).toString('latin1');
        return chunked(random, Buffer.from(mutated(random, stream), 'latin1'));
      });
      try {
        await client.callTool('t', {}, { signal: new AbortController().signal, timeoutMs: 3_000 });
      } catch (error) {
        expect(error).toBeInstanceOf(McpRequestError);
      }
    }
  }, 60_000);
});
