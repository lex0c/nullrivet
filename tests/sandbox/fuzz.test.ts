import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendLostError } from '../../src/agent/tool-broker.ts';
import { stableStringify } from '../../src/providers/canonical-json.ts';
import { EvidenceLog, sha256 } from '../../src/sandbox/evidence.ts';
import { companionOf, verifyEvidence } from '../../src/sandbox/evidence-verify.ts';
import { LineSplitter } from '../../src/sandbox/lines.ts';
import { readClientHello } from '../../src/sandbox/network/client-hello.ts';
import {
  connectTarget,
  MAX_HEAD_BYTES,
  plainRequest,
  readRequestHead,
} from '../../src/sandbox/network/http-request.ts';
import { encodeLine, parseProxyLine } from '../../src/sandbox/network/proxy-wire.ts';
import { encodeMessage, parseWorkerMessage } from '../../src/sandbox/protocol.ts';
import { WorkerBackend } from '../../src/sandbox/worker-backend.ts';
import { BUILTIN_TOOLS } from '../../src/tools/index.ts';
import type { Tool } from '../../src/tools/types.ts';
import { captureClientHello } from '../helpers/client-hello.ts';
import { type Generator, generator, mutate } from '../helpers/fuzz.ts';
import { ACTIONS, type Action, contentFor, type Step } from '../helpers/hostile-plan.ts';

// Random inputs for the parsers that read what the sandbox sends, or what may have been altered
// since it was written: each is given valid inputs changed at random, and must never throw, must
// refuse what is not exactly what it reads, and must give for what it takes what it would give for
// that input written again. The seed is in each test's name; NULLRIVET_TEST_FUZZ_SEED replays one,
// NULLRIVET_TEST_FUZZ_CASES runs more.

const SEED = Number(process.env.NULLRIVET_TEST_FUZZ_SEED ?? Math.floor(Math.random() * 2 ** 31));
const CASES = Number(process.env.NULLRIVET_TEST_FUZZ_CASES ?? 3_000);
// Each session starts a worker of its own: fewer than the parsers' cases fit the same time.
const SESSIONS = Number(process.env.NULLRIVET_TEST_FUZZ_SESSIONS ?? 40);

describe("the worker's messages, as the host reads them", () => {
  const JOB = '0123456789abcdef-1';
  const SEEDS: unknown[] = [
    { type: 'worker.ready', protocol: 3, tools: ['bash', 'read_file'] },
    {
      type: 'tool.result',
      id: 'c1',
      result: {
        content: 'out',
        isError: false,
        meta: { exitCode: 0, nested: { list: [1, 'two'] } },
        touchedPaths: ['/home/ana/app/notes.txt'],
      },
    },
    { type: 'worker.error', message: 'it failed' },
    { type: 'job.started', jobId: JOB, callId: 'c2' },
    { type: 'job.shown', jobId: JOB },
    { type: 'jobs.stopped', running: 0 },
    {
      type: 'job.event',
      seq: 1,
      event: {
        type: 'job.finished',
        jobId: JOB,
        at: 1_000,
        durationMs: 5,
        status: 'completed',
        exitCode: 0,
        signal: null,
        log: null,
      },
    },
  ];

  test('takes each kind of message the worker sends', () => {
    for (const seed of SEEDS) {
      expect([seed, parseWorkerMessage(JSON.stringify(seed)).ok]).toEqual([seed, true]);
    }
  });

  test(`never throws, and takes a line changed at random only as it takes it written again (seed ${SEED})`, () => {
    const g = generator(SEED);
    let taken = 0;
    for (let index = 0; index < CASES; index += 1) {
      const line = Buffer.from(mutate(Buffer.from(JSON.stringify(g.pick(SEEDS))), g)).toString(
        'utf8',
      );
      const parsed = parseWorkerMessage(line);
      if (!parsed.ok) {
        expect(typeof parsed.reason).toBe('string');
        continue;
      }
      taken += 1;
      const again = parseWorkerMessage(encodeMessage(parsed.message).trimEnd());
      expect([line, again]).toEqual([line, { ok: true, message: parsed.message }]);
    }
    // Some changes leave a valid message, such as a different string: the test saw both.
    expect(taken).toBeGreaterThan(0);
    expect(taken).toBeLessThan(CASES);
  });

  test(`refuses a field of any name it does not know, at each level it checks (seed ${SEED})`, () => {
    const g = generator(SEED);
    const names = ['__proto__', 'constructor', 'prototype', 'extra', 'toString', 'hasOwnProperty'];
    for (const seed of SEEDS) {
      for (const name of names) {
        const top = JSON.parse(JSON.stringify(seed)) as Record<string, unknown>;
        Object.defineProperty(top, name, { value: g.below(10), enumerable: true });
        expect([name, parseWorkerMessage(JSON.stringify(top)).ok]).toEqual([name, false]);
      }
    }
    const result = SEEDS[1] as { result: Record<string, unknown> };
    for (const name of names) {
      const changed = { ...result, result: { ...result.result } };
      Object.defineProperty(changed.result, name, { value: 1, enumerable: true });
      expect([name, parseWorkerMessage(JSON.stringify(changed)).ok]).toEqual([name, false]);
    }
  });

  test('refuses a version that is no whole number, and a number JSON cannot write back', () => {
    for (const protocol of ['1e309', '-1e309', '3.5', '-3']) {
      const line = `{"type":"worker.ready","protocol":${protocol},"tools":[]}`;
      expect([protocol, parseWorkerMessage(line).ok]).toEqual([protocol, false]);
    }
    const result = (meta: string) =>
      parseWorkerMessage(
        `{"type":"tool.result","id":"c1","result":{"content":"","isError":false,"meta":${meta}}}`,
      );
    expect(result('{"a":[{"b":1e309}]}')).toEqual({
      ok: false,
      reason: 'the result meta holds a number too large for JSON',
    });
    expect(result('{"a":[{"b":1e308}]}').ok).toBe(true);
  });

  test('refuses meta nested deeper than its bound, however deep, without throwing', () => {
    const result = (meta: string) =>
      parseWorkerMessage(
        `{"type":"tool.result","id":"c1","result":{"content":"","isError":false,"meta":${meta}}}`,
      );
    // Each pair is an object and an array: 16 pairs reach the bound of 32 levels.
    const deep = (pairs: number, inner: string) =>
      `${'{"a":['.repeat(pairs)}${inner}${']}'.repeat(pairs)}`;
    expect(result(deep(16, '1e308')).ok).toBe(true);
    expect(result(deep(16, '1e309'))).toMatchObject({
      reason: 'the result meta holds a number too large for JSON',
    });
    const tooDeep = { ok: false as const, reason: 'the result meta nests deeper than 32 levels' };
    expect(result(deep(16, '{}'))).toEqual(tooDeep);
    // A million levels in 4 MB, under the line's limit: JSON.stringify would exhaust the stack.
    expect(result(deep(500_000, '1'))).toEqual(tooDeep);
  });

  test('refuses meta that holds a mark only tools on the host set', () => {
    for (const mark of ['mcp', 'finding', 'investigation']) {
      const line = `{"type":"tool.result","id":"c1","result":{"content":"","isError":false,"meta":{"${mark}":{}}}}`;
      expect(parseWorkerMessage(line)).toEqual({
        ok: false,
        reason: `the result meta holds ${mark}, which only the host sets`,
      });
    }
  });

  test('keeps a field named __proto__ in what it passes on as data, changing no prototype', () => {
    const parsed = parseWorkerMessage(
      '{"type":"tool.result","id":"c1","result":{"content":"","isError":false,"meta":{"__proto__":{"polluted":true}}}}',
    );
    expect(parsed.ok).toBe(true);
    const meta = (parsed as { message: { result: { meta: Record<string, unknown> } } }).message
      .result.meta;
    expect(Object.getPrototypeOf(meta)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect({ ...meta }.polluted).toBeUndefined();
  });
});

describe("the proxy process's messages, as the host reads them", () => {
  const SEEDS = [
    { type: 'listening', protocol: 1, port: 3128 },
    { type: 'scope.set' },
    { type: 'error', message: 'it failed' },
    { type: 'refused', reason: 'out of scope', direct: true },
    { type: 'authorized', host: 'svc.test', port: 443, address: '198.51.100.7' },
  ];

  test(`never throw, and are taken from a line changed at random only as written again (seed ${SEED})`, () => {
    const g = generator(SEED);
    for (const seed of SEEDS) expect(parseProxyLine(JSON.stringify(seed))).toEqual(seed as never);
    let taken = 0;
    for (let index = 0; index < CASES; index += 1) {
      const line = Buffer.from(mutate(Buffer.from(JSON.stringify(g.pick(SEEDS))), g)).toString(
        'utf8',
      );
      const parsed = parseProxyLine(line);
      if (parsed === null) continue;
      taken += 1;
      expect([line, parseProxyLine(encodeLine(parsed).trimEnd())]).toEqual([line, parsed]);
    }
    expect(taken).toBeGreaterThan(0);
  });
});

describe("the head of a request to the sandbox's proxy", () => {
  const SEEDS = [
    'CONNECT svc.test:443 HTTP/1.1\r\nHost: svc.test:443\r\n\r\n',
    'GET http://svc.test/path?q=1 HTTP/1.1\r\nHost: svc.test\r\nUser-Agent: probe\r\nAccept: */*\r\n\r\n',
    'POST http://svc.test:8080/form HTTP/1.1\r\nHost: svc.test:8080\r\nContent-Length: 4\r\n\r\nbody',
  ].map((text) => Buffer.from(text, 'latin1'));

  test('waits for the rest of a head given in part', () => {
    for (const seed of SEEDS) {
      const read = readRequestHead(seed);
      expect(read.kind).toBe('head');
      const length = (read as { head: { length: number } }).head.length;
      for (let end = 0; end < length; end += 1) {
        expect([end, readRequestHead(seed.subarray(0, end)).kind]).toEqual([end, 'incomplete']);
      }
    }
  });

  test(`never throws, and takes no head with a line break or NUL in a field (seed ${SEED})`, () => {
    const g = generator(SEED);
    const kinds = new Set<string>();
    for (let index = 0; index < CASES; index += 1) {
      const bytes = mutate(g.pick(SEEDS), g);
      const read = readRequestHead(bytes);
      kinds.add(read.kind);
      if (read.kind !== 'head') continue;
      const { head } = read;
      expect(head.length).toBeLessThanOrEqual(Math.min(bytes.length, MAX_HEAD_BYTES));
      for (const text of [head.method, head.target, head.version]) {
        expect(text).not.toMatch(/[\0\r\n ]/);
      }
      for (const field of head.fields) {
        expect(field.name).toMatch(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/);
        expect(field.value).not.toMatch(/[\0\r\n]/);
      }
      const plain = plainRequest(head);
      expect(typeof plain).toBe('object');
      if (head.method === 'CONNECT')
        expect(['object', 'string']).toContain(typeof connectTarget(head.target));
    }
    expect([...kinds].sort()).toEqual(['head', 'incomplete', 'refused']);
  });

  test('refuses a head that does not end within its limit, rather than waiting for more', () => {
    const long = Buffer.concat([
      Buffer.from('GET http://svc.test/ HTTP/1.1\r\nX: '),
      Buffer.alloc(MAX_HEAD_BYTES, 0x61),
    ]);
    expect(readRequestHead(long).kind).toBe('refused');
  });
});

describe("the first record of a tunnel through the sandbox's proxy", () => {
  let hello: Uint8Array;
  beforeAll(async () => {
    hello = await captureClientHello('svc.test');
  });

  test('reads the name of a real ClientHello, and waits for the rest of one given in part', () => {
    expect(readClientHello(hello)).toEqual({
      kind: 'hello',
      serverName: 'svc.test',
      length: hello.length,
    });
    for (let end = 0; end < hello.length; end += 1) {
      expect([end, readClientHello(hello.subarray(0, end)).kind]).toEqual([end, 'incomplete']);
    }
  });

  test(`never throws, and reads a name of printable characters within the record (seed ${SEED})`, () => {
    const g = generator(SEED);
    const kinds = new Set<string>();
    for (let index = 0; index < CASES; index += 1) {
      const bytes = mutate(hello, g);
      const read = readClientHello(bytes);
      kinds.add(read.kind);
      if (read.kind !== 'hello') continue;
      expect(read.length).toBeLessThanOrEqual(bytes.length);
      expect(read.serverName).toMatch(/^[\x21-\x7e]+$/);
    }
    expect(kinds.has('refused')).toBe(true);
  });
});

describe("the lines of the worker's and the proxy's streams", () => {
  test(`are the same however the stream is cut, characters of several bytes included (seed ${SEED})`, () => {
    const g = generator(SEED);
    const alphabet = ['a', 'é', '€', '𝄞', ' ', '{', '"'];
    for (let round = 0; round < 200; round += 1) {
      const sent = Array.from({ length: 1 + g.below(20) }, () =>
        Array.from({ length: g.below(40) }, () => g.pick(alphabet)).join(''),
      );
      const stream = Buffer.from(sent.map((line) => `${line}\n`).join(''));
      const got: string[] = [];
      let overflowed = false;
      const splitter = new LineSplitter(
        1_024,
        (line) => got.push(line),
        () => {
          overflowed = true;
        },
      );
      for (let at = 0; at < stream.length; ) {
        const size = 1 + g.below(12);
        splitter.push(stream.subarray(at, at + size));
        at += size;
      }
      expect(overflowed).toBe(false);
      expect(got).toEqual(sent);
    }
  });

  test('stop at a line past the limit, however it is cut, and pass nothing after it', () => {
    const g = generator(SEED);
    for (let round = 0; round < 100; round += 1) {
      const limit = 1 + g.below(64);
      const got: string[] = [];
      let overflows = 0;
      const splitter = new LineSplitter(
        limit,
        (line) => got.push(line),
        () => {
          overflows += 1;
        },
      );
      const stream = Buffer.from(`ok\n${'x'.repeat(limit + 1 + g.below(8))}\nafter\n`);
      for (let at = 0; at < stream.length; ) {
        const size = 1 + g.below(8);
        splitter.push(stream.subarray(at, at + size));
        at += size;
      }
      expect(got).toEqual(limit >= 2 ? ['ok'] : []);
      expect(overflows).toBe(1);
    }
  });
});

describe('an evidence log changed after it was written', () => {
  let dir: string;
  let original: Buffer;
  let finalHash: string;
  const ENGAGEMENT = '{"scope":{}}';
  const SCOPE = { allow: [{ network: '198.51.100.7/32' }], deny: [] };
  const NAME = '20261120T120000Z-1.jsonl';
  const write = (bytes: Uint8Array, at: string): string => {
    mkdirSync(companionOf(join(at, NAME)), { recursive: true });
    writeFileSync(join(companionOf(join(at, NAME)), 'engagement.json'), ENGAGEMENT);
    writeFileSync(join(at, NAME), bytes);
    return join(at, NAME);
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'nullrivet-fuzz-'));
    const path = join(dir, NAME);
    mkdirSync(companionOf(path));
    writeFileSync(join(companionOf(path), 'engagement.json'), ENGAGEMENT);
    const fd = openSync(path, 'wx', 0o600);
    const log = new EvidenceLog({ fd, onFailure: () => undefined });
    log.append({
      type: 'session.started',
      engagement: { sha256: sha256(ENGAGEMENT) },
      scope: SCOPE,
      scopeSha256: sha256(stableStringify(SCOPE)),
    });
    log.append({ type: 'tool.started', callId: 'c1', arguments: { command: 'id' } });
    log.append({ type: 'tool.finished', callId: 'c1' });
    log.append({ type: 'tool.started', callId: 'c2', arguments: { command: 'nmap 198.51.100.7' } });
    log.append({ type: 'tool.finished', callId: 'c2' });
    log.append({ type: 'session.ended', callsWithoutOutcome: [], jobsWithoutEnd: [] });
    closeSync(fd);
    finalHash = log.lastHash;
    original = readFileSync(path);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test('is complete as written, with its final hash', () => {
    expect(verifyEvidence(join(dir, NAME), finalHash).status).toBe('complete');
  });

  test(`is never complete against its final hash once changed, nor throws (seed ${SEED})`, () => {
    const g = generator(SEED);
    const lines = original
      .toString('utf8')
      .split('\n')
      .filter((line) => line !== '');
    // Edits of whole lines, as one who rewrites the log would make them, beside random bytes.
    const whole = (edited: string[]) => Buffer.from(`${edited.join('\n')}\n`);
    const changes = [
      () => mutate(original, g),
      () => whole(lines.filter((_, index) => index !== g.below(lines.length))),
      () => {
        const at = g.below(lines.length);
        return whole([...lines.slice(0, at + 1), lines[at] as string, ...lines.slice(at + 1)]);
      },
      () => {
        const at = g.below(lines.length - 1);
        return whole([
          ...lines.slice(0, at),
          lines[at + 1] as string,
          lines[at] as string,
          ...lines.slice(at + 2),
        ]);
      },
      () => {
        const at = g.below(lines.length);
        const entry = JSON.parse(lines[at] as string) as Record<string, unknown>;
        const reordered = Object.fromEntries(Object.entries(entry).reverse());
        return whole(lines.map((line, index) => (index === at ? JSON.stringify(reordered) : line)));
      },
      () => original.subarray(0, g.below(original.length)),
    ];
    const cases = Math.max(100, Math.floor(CASES / 10));
    const seen = new Set<string>();
    for (let index = 0; index < cases; index += 1) {
      const changed = Buffer.from(g.pick(changes)());
      if (changed.equals(original)) continue;
      const path = write(changed, mkdtempSync(join(dir, 'case-')));
      const anchored = verifyEvidence(path, finalHash);
      const alone = verifyEvidence(path);
      seen.add(alone.status);
      expect([changed.toString('latin1').slice(0, 200), anchored.status]).not.toEqual([
        changed.toString('latin1').slice(0, 200),
        'complete',
      ]);
    }
    // Without the final hash kept elsewhere, the chain alone tells a log cut short from one whose
    // lines were changed; an edit of the last line keeps it consistent, which only that hash shows.
    expect(seen.has('corrupted') && seen.has('incomplete')).toBe(true);
  });
});

// The host's side of the protocol, against a worker that answers the calls under way as a random
// plan says: in any order, in one write or in pieces, or with a message the host must refuse. The
// host must give each call its own answer, or the loss with the reason of the first message it
// refused, keep that reason, and refuse every call after it.
describe.if(process.platform === 'linux')(
  "the host's side of the worker's protocol, against a worker that answers as it likes",
  () => {
    const HOSTILE_WORKER = join(import.meta.dir, 'hostile-worker.ts');
    const READ_FILE = BUILTIN_TOOLS.find((tool) => tool.name === 'read_file') as Tool;
    const FAULTS = ACTIONS.filter((action) => action !== 'reply' && action !== 'pieces');
    // The reason the host gives for each message it must refuse. A worker that exits is seen to
    // end or to close its descriptor first, whichever the host reads first.
    const REFUSED: Partial<Record<Action, RegExp>> = {
      'unknown-id': /^the worker sent a result for an unknown call id /,
      duplicate: /^the worker sent a result for an unknown call id /,
      malformed: /^the worker broke the protocol: a line that is not a JSON object$/,
      'ready-again': /^the worker sent worker\.ready twice$/,
      'jobs-stopped': /^the worker sent jobs\.stopped without being asked$/,
      'job-started': /^the worker sent job\.started, but it runs no background jobs$/,
      error: /^the worker reported: failed$/,
      exit: /^the worker (exited with code 7|closed its protocol descriptor)$/,
      close: /^the worker closed its protocol descriptor$/,
    };

    const planOf = (g: Generator): Step[] =>
      Array.from({ length: 1 + g.below(6) }, () => {
        const calls = 1 + g.below(3);
        const order = Array.from({ length: calls }, (_, place) => place);
        for (let place = calls - 1; place > 0; place -= 1) {
          const other = g.below(place + 1);
          [order[place], order[other]] = [order[other] as number, order[place] as number];
        }
        const actions = Array.from({ length: calls }, (): Action => {
          const roll = g.random();
          if (roll < 0.6) return 'reply';
          if (roll < 0.8) return 'pieces';
          if (roll < 0.88) return 'mutated';
          return g.pick(FAULTS);
        });
        return { calls, order, actions, seed: g.below(2 ** 31) };
      });

    // What the plan says of each call, by step and place: its own answer, the loss with a reason,
    // or, once a mutated line was sent, which the host may take or refuse, nothing.
    type Outcome = { kind: 'answer' } | { kind: 'lost'; reason: RegExp } | { kind: 'unknown' };
    const outcomesOf = (plan: Step[]): Outcome[][] => {
      let lost: RegExp | null = null;
      let unknown = false;
      return plan.map((step) => {
        const outcomes: Outcome[] = [];
        for (const place of step.order) {
          const action = step.actions[place] as Action;
          if (unknown) outcomes[place] = { kind: 'unknown' };
          else if (lost !== null) outcomes[place] = { kind: 'lost', reason: lost };
          else if (action === 'mutated') {
            unknown = true;
            outcomes[place] = { kind: 'unknown' };
          } else if (action === 'reply' || action === 'pieces') {
            outcomes[place] = { kind: 'answer' };
          } else {
            lost = REFUSED[action] as RegExp;
            // A second answer is refused once the first has been taken.
            outcomes[place] =
              action === 'duplicate' ? { kind: 'answer' } : { kind: 'lost', reason: lost };
          }
        }
        return outcomes;
      });
    };

    // A call that never settles fails the session with its plan, not the test at its time limit.
    const STEP_MS = 10_000;
    const within = <T>(ms: number, promise: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`a call did not settle within ${ms} ms`)), ms);
        }),
      ]).finally(() => clearTimeout(timer));
    };

    const session = async (index: number, plan: Step[]): Promise<void> => {
      const backend = await WorkerBackend.start({
        launch: {
          command: [process.execPath, '--no-env-file', '--config=/dev/null', HOSTILE_WORKER],
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            HOME: tmpdir(),
            HOSTILE_PLAN: JSON.stringify(plan),
          },
        },
        tools: ['read_file'],
      });
      try {
        const outcomes = outcomesOf(plan);
        let kept: string | null = null;
        for (const [at, step] of plan.entries()) {
          const paths = Array.from(
            { length: step.calls },
            (_, place) => `/s${index}/${at}/${place}`,
          );
          // Every call of a step is under way before the worker answers any of them.
          const settled = await within(
            STEP_MS,
            Promise.all(
              paths.map((path) =>
                backend
                  .execute(READ_FILE, { path }, { cwd: '/', signal: new AbortController().signal })
                  .then(
                    (result) => ({ answered: true as const, content: result.content }),
                    (error: unknown) => ({ answered: false as const, error }),
                  ),
              ),
            ),
          );
          const failure = backend.failure();
          // Once lost, for the reason first given, which the backend keeps.
          if (kept !== null) expect(failure).toBe(kept);
          kept = failure;
          for (const [place, got] of settled.entries()) {
            const want = (outcomes[at] as Outcome[])[place] as Outcome;
            if (!got.answered) {
              expect(got.error).toBeInstanceOf(BackendLostError);
              expect(failure).not.toBeNull();
              expect((got.error as Error).message).toContain(failure as string);
            }
            if (want.kind === 'answer') {
              expect(got).toEqual({ answered: true, content: contentFor(paths[place] as string) });
            } else if (want.kind === 'lost') {
              expect(got.answered).toBe(false);
              expect(failure).toMatch(want.reason);
            }
          }
        }
      } finally {
        await backend.close();
      }
    };

    test(
      `gives each call its own answer, or the loss for the first message it refuses (seed ${SEED})`,
      async () => {
        const g = generator(SEED);
        for (let index = 0; index < SESSIONS; index += 1) {
          const plan = planOf(g);
          try {
            await session(index, plan);
          } catch (error) {
            throw new Error(
              `session ${index} of seed ${SEED}, plan ${JSON.stringify(plan)}: ${(error as Error).message}`,
            );
          }
        }
      },
      Math.max(60_000, SESSIONS * 3_000),
    );
  },
);
