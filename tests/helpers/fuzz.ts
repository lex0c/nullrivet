// What the fuzzing tests share: a generator of their own, so that a seed gives the same inputs
// everywhere, and the random edits they make to valid inputs.

export const generator = (seed: number) => {
  let state = seed >>> 0;
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n: number): number => Math.floor(random() * n);
  const pick = <T>(items: readonly T[]): T => items[below(items.length)] as T;
  return { random, below, pick };
};

export type Generator = ReturnType<typeof generator>;

// Text a mutation may insert: what parsers have been known to mistake.
const TOKENS = [
  '"__proto__"',
  '"constructor"',
  '"prototype"',
  '{}',
  '[]',
  'null',
  'true',
  '-0',
  '1e309',
  '9007199254740993',
  '"\\ud800"',
  '"\\u0000"',
  '\r\n',
  '\n',
  '\r',
  '\0',
  ' ',
  ':',
  ',',
  '"',
  '\\',
  '..',
  '/',
  '%00',
  'Content-Length: 0',
  'Transfer-Encoding: chunked',
];

// `bytes` with one to four random edits.
export const mutate = (bytes: Uint8Array, g: Generator): Uint8Array => {
  let out = Buffer.from(bytes);
  for (let edits = 1 + g.below(4); edits > 0; edits -= 1) {
    const at = g.below(out.length + 1);
    switch (g.below(7)) {
      case 0:
        if (at < out.length) out[at] = (out[at] as number) ^ (1 << g.below(8));
        break;
      case 1:
        if (at < out.length) out[at] = g.below(256);
        break;
      case 2:
        out = Buffer.concat([
          out.subarray(0, at),
          out.subarray(Math.min(out.length, at + 1 + g.below(8))),
        ]);
        break;
      case 3:
        out = Buffer.concat([out.subarray(0, at), Buffer.from(g.pick(TOKENS)), out.subarray(at)]);
        break;
      case 4: {
        const end = Math.min(out.length, at + 1 + g.below(16));
        out = Buffer.concat([out.subarray(0, end), out.subarray(at, end), out.subarray(end)]);
        break;
      }
      case 5:
        out = out.subarray(0, at);
        break;
      default:
        out = Buffer.concat([
          out.subarray(0, at),
          Buffer.from(Array.from({ length: 1 + g.below(4) }, () => g.below(256))),
          out.subarray(at),
        ]);
    }
  }
  return new Uint8Array(out);
};
