import { formatBytes, type WholeSize } from './output-reduction.ts';

const NEWLINE = 0x0a;

// Accumulates a byte stream in bounded memory. Once the limit is reached it keeps the first and
// the last half of the limit and counts what was dropped in between.
export class BoundedCapture {
  private readonly head: Buffer[] = [];
  private readonly tail: Buffer[] = [];
  private headBytes = 0;
  private tailBytes = 0;
  private droppedBytes = 0;
  private newlines = 0;
  private endsWithNewline = false;
  private readonly countLines: boolean;
  totalBytes = 0;

  // `countLines` for a capture whose text is reduced: whole() needs the lines, which cost a scan
  // of every byte.
  constructor(
    private readonly limit: number,
    options: { countLines?: boolean } = {},
  ) {
    this.countLines = options.countLines ?? false;
  }

  push(input: Buffer): void {
    this.totalBytes += input.length;
    if (this.countLines) {
      // A plain loop rather than indexOf, whose cost per call would slow output of short lines,
      // such as `yes` gives, tenfold.
      for (let i = 0; i < input.length; i++) {
        if (input[i] === NEWLINE) this.newlines += 1;
      }
      if (input.length > 0) this.endsWithNewline = input[input.length - 1] === NEWLINE;
    }
    const half = Math.floor(this.limit / 2);
    let chunk = input;
    if (this.headBytes < half) {
      const take = Math.min(chunk.length, half - this.headBytes);
      this.head.push(chunk.subarray(0, take));
      this.headBytes += take;
      chunk = chunk.subarray(take);
      if (chunk.length === 0) return;
    }
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > half) {
      const first = this.tail[0];
      if (first === undefined) break;
      const excess = this.tailBytes - half;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.length;
        this.droppedBytes += first.length;
      } else {
        this.tail[0] = first.subarray(excess);
        this.tailBytes -= excess;
        this.droppedBytes += excess;
      }
    }
  }

  // The size of the whole stream when the text holds only its start and end, for a reduction to
  // state; undefined when the text holds all of it, or when the capture does not count lines.
  // Lines are counted as the reduction counts them: a last line without a line break is one, and
  // a final line break starts none.
  whole(): WholeSize | undefined {
    if (this.droppedBytes === 0 || !this.countLines) return undefined;
    return { bytes: this.totalBytes, lines: this.newlines + (this.endsWithNewline ? 0 : 1) };
  }

  text(): string {
    if (this.droppedBytes === 0)
      return Buffer.concat([...this.head, ...this.tail]).toString('utf8');
    const head = Buffer.concat(this.head).toString('utf8');
    const tail = Buffer.concat(this.tail).toString('utf8');
    return `${head}\n[... ${formatBytes(this.droppedBytes)} dropped ...]\n${tail}`;
  }
}
