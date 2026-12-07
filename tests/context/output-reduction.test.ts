import { describe, expect, test } from 'bun:test';
import {
  HEAD_TAIL_DEFAULT_LINES,
  headTailSummary,
  utf8CompleteLength,
} from '../../src/context/output-reduction.ts';

describe('headTailSummary', () => {
  test('passes through when input is at or below maxBytes', () => {
    const out = headTailSummary('one\ntwo\nthree', {
      maxBytes: 1024,
      headLines: 5,
      tailLines: 5,
    });
    expect(out.reduced).toBe(false);
    expect(out.text).toBe('one\ntwo\nthree');
    expect(out.originalBytes).toBe(13);
  });

  test('passes through empty input (no false-positive reduction)', () => {
    const out = headTailSummary('', { maxBytes: 1024, headLines: 5, tailLines: 5 });
    expect(out.reduced).toBe(false);
    expect(out.text).toBe('');
    expect(out.originalBytes).toBe(0);
  });

  test('elides middle when input exceeds maxBytes (many-lines path)', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line${i}`);
    const text = lines.join('\n');
    const out = headTailSummary(text, { maxBytes: 200, headLines: 10, tailLines: 10 });
    expect(out.reduced).toBe(true);
    // First 10 + elision marker + last 10
    expect(out.text).toContain('line0');
    expect(out.text).toContain('line9');
    expect(out.text).toContain('line190');
    expect(out.text).toContain('line199');
    expect(out.text).not.toContain('line50');
    expect(out.text).toContain('lines elided');
    expect(out.originalBytes).toBe(Buffer.byteLength(text, 'utf8'));
  });

  test('byte-window fallback when input is one giant line', () => {
    // A single 64KB line — line-based head/tail wouldn't reduce
    // anything, so the helper falls back to a byte-window cut.
    const giant = 'x'.repeat(64 * 1024);
    const out = headTailSummary(giant, { maxBytes: 4 * 1024, headLines: 50, tailLines: 50 });
    expect(out.reduced).toBe(true);
    expect(out.text).toContain('dropped');
    // Should be much smaller than the input.
    expect(Buffer.byteLength(out.text, 'utf8')).toBeLessThan(giant.length);
  });

  test('byte-window fallback handles multi-byte UTF-8 (no duplication, no negative dropped)', () => {
    // `你` = 3 bytes in UTF-8 but 1 UTF-16 code unit. Pre-fix the
    // byte-window used String.prototype.slice which counts code
    // units — for a 6000-char (18 KB) input crossing a 16 KB
    // threshold, `slice(0, 8192)` returned the entire string and
    // the tail slice duplicated part of it, producing a "summary"
    // larger than the input with a negative `dropped` marker.
    const giant = '你'.repeat(6000);
    const originalBytes = Buffer.byteLength(giant, 'utf8');
    expect(originalBytes).toBe(18000);
    const out = headTailSummary(giant, {
      maxBytes: 16 * 1024,
      headLines: 80,
      tailLines: 80,
    });
    expect(out.reduced).toBe(true);
    expect(out.originalBytes).toBe(originalBytes);
    // Result must be smaller than the input — actual reduction, not
    // a degenerate "summary" that's bigger than what it summarizes.
    expect(Buffer.byteLength(out.text, 'utf8')).toBeLessThan(originalBytes);
    // Dropped marker reports a positive byte count (never negative).
    const droppedMatch = out.text.match(/\[\.\.\. (\d+(?:\.\d+)?)(B|KB|MB) dropped \.\.\.\]/);
    expect(droppedMatch).not.toBeNull();
  });

  test('byte-window slices land on UTF-8 codepoint boundaries (no truncation mid-codepoint)', () => {
    // Mix of ASCII + 3-byte CJK + 4-byte emoji. Slicing without
    // boundary awareness would split a codepoint and emit
    // U+FFFD replacement chars. The boundary helper ensures both
    // head and tail decode back to valid UTF-8.
    const mixed = `${'a'.repeat(8000)}${'你'.repeat(3000)}${'🦊'.repeat(2000)}${'z'.repeat(8000)}`;
    const out = headTailSummary(mixed, {
      maxBytes: 4 * 1024,
      headLines: 50,
      tailLines: 50,
    });
    expect(out.reduced).toBe(true);
    // No U+FFFD (replacement char) in the output — boundary-aware
    // slicing preserved all kept codepoints intact.
    expect(out.text).not.toContain('�');
  });

  test('exposes default head/tail line count for tools to consume', () => {
    expect(HEAD_TAIL_DEFAULT_LINES).toBeGreaterThan(0);
  });

  test('reduced flag false when threshold not crossed even with many lines', () => {
    // Few short lines: bytes well under threshold, line count
    // exceeds head+tail but the byte check fires first and we
    // skip reduction.
    const text = Array.from({ length: 50 }, (_, i) => `${i}`).join('\n');
    const out = headTailSummary(text, { maxBytes: 1024, headLines: 5, tailLines: 5 });
    expect(out.reduced).toBe(false);
  });
  test('many long lines still respect the byte budget', () => {
    const text = Array.from({ length: 1000 }, (_, i) => `${i}:${'x'.repeat(5000)}`).join('\n');
    const out = headTailSummary(text, { maxBytes: 16 * 1024, headLines: 80, tailLines: 80 });
    expect(out.reduced).toBe(true);
    expect(Buffer.byteLength(out.text, 'utf8')).toBeLessThan(16 * 1024 + 100);
    expect(out.text.startsWith('0:x')).toBe(true);
    expect(out.text.endsWith('x'.repeat(100))).toBe(true);
  });

  test('the marker states the size of the whole input the text was cut from', () => {
    const text = Array.from({ length: 200 }, (_, i) => `line${i}`).join('\n');
    const out = headTailSummary(text, {
      maxBytes: 200,
      headLines: 10,
      tailLines: 10,
      whole: { bytes: 10 * 1024 * 1024, lines: 1_000_000 },
    });
    expect(out.text).toContain('[... 999980 lines elided (10MB dropped) ...]');
  });

  test('the byte window states the size of the whole input the text was cut from', () => {
    const out = headTailSummary('x'.repeat(64 * 1024), {
      maxBytes: 4 * 1024,
      headLines: 50,
      tailLines: 50,
      whole: { bytes: 5 * 1024 * 1024 + 4 * 1024, lines: 1 },
    });
    expect(out.text).toContain('[... 5MB dropped ...]');
  });

  test('tells which bytes of the input the text keeps on each side of the marker', () => {
    const lines = Array.from({ length: 300 }, (_, i) => `line ${i} é`);
    const cases = [
      // Lines, with and without a final line break, and a byte window through multi-byte text.
      { input: lines.join('\n'), maxBytes: 2_000 },
      { input: `${lines.join('\n')}\n`, maxBytes: 2_000 },
      { input: 'é'.repeat(5_000), maxBytes: 1_001 },
    ];
    for (const { input, maxBytes } of cases) {
      const out = headTailSummary(input, { maxBytes, headLines: 50, tailLines: 50 });
      const bytes = Buffer.from(input);
      const { head, tailFrom } = out.kept ?? { head: -1, tailFrom: -1 };
      const start = bytes.subarray(0, head).toString();
      const end = bytes.subarray(tailFrom).toString().replace(/\n$/, '');
      expect(out.text.startsWith(start)).toBe(true);
      expect(out.text.endsWith(end)).toBe(true);
      expect(out.text.slice(start.length, out.text.length - end.length)).toMatch(
        /^\n\[\.\.\. [^\n]* \.\.\.\]\n$/,
      );
    }
  });
});

describe('utf8CompleteLength', () => {
  test('leaves out only a character the buffer ends in the middle of', () => {
    const emoji = Buffer.from('😀');
    const accent = Buffer.from('é');
    expect(utf8CompleteLength(Buffer.from('abc'))).toBe(3);
    expect(utf8CompleteLength(Buffer.concat([Buffer.from('a'), accent]))).toBe(3);
    expect(utf8CompleteLength(Buffer.concat([Buffer.from('a'), accent.subarray(0, 1)]))).toBe(1);
    expect(utf8CompleteLength(Buffer.concat([Buffer.from('ab'), emoji]))).toBe(6);
    for (const cut of [1, 2, 3]) {
      expect(utf8CompleteLength(Buffer.concat([Buffer.from('ab'), emoji.subarray(0, cut)]))).toBe(
        2,
      );
    }
    expect(utf8CompleteLength(Buffer.alloc(0))).toBe(0);
    expect(utf8CompleteLength(Buffer.from([0x80, 0x80, 0x80, 0x80]))).toBe(4);
  });
});
