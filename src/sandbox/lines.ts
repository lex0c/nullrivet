const NEWLINE = 0x0a;

// Splits a byte stream into newline-terminated lines without holding more than `maxBytes` of one
// line in memory. The text before a newline is passed to `onLine`. A line that grows past the
// limit calls `onOverflow`; then the splitter takes nothing more, or, with `resync`, drops the rest
// of that line and goes on at the next one, for a stream whose lines are independent.
export class LineSplitter {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private stopped = false;
  // Inside a line too long, with `resync`: what comes before its newline is dropped.
  private skipping = false;

  constructor(
    private readonly maxBytes: number,
    private readonly onLine: (line: string) => void,
    private readonly onOverflow: () => void,
    private readonly resync = false,
  ) {}

  push(chunk: Buffer): void {
    let rest = chunk;
    while (!this.stopped && rest.length > 0) {
      const end = rest.indexOf(NEWLINE);
      if (this.skipping) {
        if (end === -1) return;
        this.skipping = false;
        rest = rest.subarray(end + 1);
        continue;
      }
      const piece = end === -1 ? rest : rest.subarray(0, end);
      if (this.pendingBytes + piece.length > this.maxBytes) {
        this.pending = [];
        this.pendingBytes = 0;
        this.onOverflow();
        if (!this.resync) {
          this.stopped = true;
          return;
        }
        this.skipping = true;
        continue;
      }
      if (end === -1) {
        this.pending.push(piece);
        this.pendingBytes += piece.length;
        return;
      }
      const line = Buffer.concat([...this.pending, piece]).toString('utf8');
      this.pending = [];
      this.pendingBytes = 0;
      rest = rest.subarray(end + 1);
      this.onLine(line);
    }
  }

  // The stream ended: a last line without its newline is passed on as a line. A protocol whose
  // every line ends with one does not call it, and the bytes after the last newline are dropped.
  end(): void {
    if (this.stopped || this.skipping || this.pendingBytes === 0) return;
    const line = Buffer.concat(this.pending).toString('utf8');
    this.pending = [];
    this.pendingBytes = 0;
    this.onLine(line);
  }

  // Whether part of a line waits for its newline.
  holding(): boolean {
    return this.pendingBytes > 0;
  }
}
