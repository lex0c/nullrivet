import { describe, expect, test } from 'bun:test';
import { reviewText, terminalText } from '../../src/sanitize/display.ts';

describe('terminalText', () => {
  test('removes escape sequences, control bytes and carriage returns, and keeps tabs and newlines', () => {
    expect(terminalText('a\x1b[31mb\x1b[0m\r\x07c\td\ne')).toBe('abc\td\ne');
  });

  test('removes bidirectional embeddings, overrides and isolates', () => {
    const controls = [
      '\u202a',
      '\u202b',
      '\u202c',
      '\u202d',
      '\u202e',
      '\u2066',
      '\u2067',
      '\u2068',
      '\u2069',
    ];
    expect(terminalText(`if (a${controls.join('')}b)`)).toBe('if (ab)');
  });

  test('keeps right-to-left text, which is not a control', () => {
    expect(terminalText('שלום مرحبا')).toBe('שלום مرحبا');
  });
});

describe('reviewText', () => {
  const mark = (code: string): string => `[${code}]`;

  test('shows each hidden character as its code point and keeps the rest', () => {
    expect(reviewText('a\u202Eb\u200Bc\td\ne f', mark)).toBe(
      'a[<U+202E>]b[<U+200B>]c[<U+0009>]d\ne f',
    );
  });

  test('shows the characters a renderer may leave out, and the blank Braille pattern', () => {
    for (const [hidden, code] of [
      ['\u3164', 'U+3164'],
      ['\uFFA0', 'U+FFA0'],
      ['\u115F', 'U+115F'],
      ['\u1160', 'U+1160'],
      ['\u034F', 'U+034F'],
      ['\uFE00', 'U+FE00'],
      ['\uFE0F', 'U+FE0F'],
      ['\u{E0100}', 'U+E0100'],
      ['\u17B4', 'U+17B4'],
      ['\u180B', 'U+180B'],
      ['\u2800', 'U+2800'],
    ] as const) {
      expect(reviewText(`exec${hidden}(c)`, mark)).toBe(`exec[<${code}>](c)`);
    }
  });

  test('leaves visible text outside ASCII as it is', () => {
    expect(reviewText('ação · 日本語 · ⠁', mark)).toBe('ação · 日本語 · ⠁');
  });
});
