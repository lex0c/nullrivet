// Deterministic reduction of large tool output before it enters the context. An LLM summary
// would add latency and cost to every large result; head and tail keep most of what matters.

export const HEAD_TAIL_DEFAULT_LINES = 80;

// The size of an input of which a text holds only the start and the end.
export interface WholeSize {
  bytes: number;
  lines: number;
}

export interface HeadTailOptions {
  // Inputs at or below this many UTF-8 bytes pass through unchanged.
  maxBytes: number;
  headLines: number;
  tailLines: number;
  // When the text holds only the start and the end of a larger input, as a bounded capture keeps
  // them: the size of that input, which the elision marker states in place of the text's.
  whole?: WholeSize | undefined;
}

export interface TextSummary {
  text: string;
  reduced: boolean;
  originalBytes: number;
  // When reduced: the bytes of the input the text keeps from its start, and the offset in the
  // input where the end it keeps begins. What lies between is the marker's.
  kept?: { head: number; tailFrom: number };
}

const splitLines = (s: string): string[] => {
  if (s.length === 0) return [];
  const lines = s.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
};

const isUtf8Continuation = (b: number | undefined): boolean =>
  b !== undefined && (b & 0xc0) === 0x80;

// Largest position at or before `pos` that does not split a UTF-8 character.
export const utf8BoundaryAtOrBefore = (buf: Buffer, pos: number): number => {
  let p = Math.min(pos, buf.length);
  while (p > 0 && isUtf8Continuation(buf[p])) p--;
  return p;
};

// Length of the buffer without a UTF-8 character it ends in the middle of, such as one split
// between two chunks of a stream.
export const utf8CompleteLength = (buf: Buffer): number => {
  let start = buf.length - 1;
  while (start > 0 && start > buf.length - 4 && isUtf8Continuation(buf[start])) start--;
  const lead = buf[start];
  if (lead === undefined) return buf.length;
  const size = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return start + size > buf.length ? start : buf.length;
};

const utf8BoundaryAtOrAfter = (buf: Buffer, pos: number): number => {
  let p = Math.max(0, pos);
  while (p < buf.length && isUtf8Continuation(buf[p])) p++;
  return p;
};

export const formatBytes = (n: number): string => {
  const format = (value: number, unit: string): string => {
    const rounded = Math.round(value * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}${unit}`;
  };
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return format(n / 1024, 'KB');
  return format(n / (1024 * 1024), 'MB');
};

// Keeps the first and last `maxBytes / 2` bytes, cut on UTF-8 boundaries.
const byteWindow = (
  text: string,
  originalBytes: number,
  maxBytes: number,
  wholeBytes: number = originalBytes,
): TextSummary => {
  const buf = Buffer.from(text, 'utf8');
  const halfBudget = Math.floor(maxBytes / 2);
  const headEnd = utf8BoundaryAtOrBefore(buf, halfBudget);
  const tailStart = utf8BoundaryAtOrAfter(buf, buf.length - halfBudget);
  // Boundary rounding on multi-byte input can make the windows meet; reducing then would
  // produce output no smaller than the input.
  if (tailStart <= headEnd) {
    return { text, reduced: false, originalBytes };
  }
  const head = buf.subarray(0, headEnd).toString('utf8');
  const tail = buf.subarray(tailStart).toString('utf8');
  const keptBytes = headEnd + (buf.length - tailStart);
  return {
    text: `${head}\n[... ${formatBytes(wholeBytes - keptBytes)} dropped ...]\n${tail}`,
    reduced: true,
    originalBytes,
    kept: { head: headEnd, tailFrom: tailStart },
  };
};

// Keeps the first `headLines` and last `tailLines` with an elision marker between them. When
// that still exceeds `maxBytes` (few lines, or very long ones such as minified files and
// base64 blobs), it falls back to a byte window, so the byte budget always holds.
export const headTailSummary = (text: string, opts: HeadTailOptions): TextSummary => {
  const originalBytes = Buffer.byteLength(text, 'utf8');
  if (originalBytes <= opts.maxBytes) {
    return { text, reduced: false, originalBytes };
  }
  const lines = splitLines(text);
  if (lines.length > opts.headLines + opts.tailLines) {
    const head = lines.slice(0, opts.headLines).join('\n');
    const tail = lines.slice(lines.length - opts.tailLines).join('\n');
    const headBytes = Buffer.byteLength(head, 'utf8');
    const tailBytes = Buffer.byteLength(tail, 'utf8');
    const keptBytes = headBytes + tailBytes;
    if (keptBytes <= opts.maxBytes) {
      const elidedLines = (opts.whole?.lines ?? lines.length) - opts.headLines - opts.tailLines;
      const droppedBytes = (opts.whole?.bytes ?? originalBytes) - keptBytes;
      // A final line break of the input is not among the lines, nor in the text.
      const tailFrom = originalBytes - tailBytes - (text.endsWith('\n') ? 1 : 0);
      return {
        text: `${head}\n[... ${elidedLines} lines elided (${formatBytes(droppedBytes)} dropped) ...]\n${tail}`,
        reduced: true,
        originalBytes,
        kept: { head: headBytes, tailFrom },
      };
    }
  }
  return byteWindow(text, originalBytes, opts.maxBytes, opts.whole?.bytes);
};
