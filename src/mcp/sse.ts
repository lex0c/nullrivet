// The lines of a stream of server-sent events. A line ends with CRLF, LF or CR, as the format
// allows, a CRLF cut between two chunks included; the bytes are decoded once a line is whole, so a
// character cut between two chunks is decoded whole. A line of more than `maxBytes` is refused
// rather than held.

const LF = 0x0a;
const CR = 0x0d;

export class EventLines {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  // The last chunk ended with a CR, whose LF, if one follows, ends no line of its own.
  private afterCr = false;

  constructor(private readonly maxBytes: number) {}

  // The lines `chunk` completes, or null once a line is longer than the limit.
  push(chunk: Uint8Array): string[] | null {
    // An empty chunk ends nothing, and leaves a CR before it waiting for its LF.
    if (chunk.length === 0) return [];
    const lines: string[] = [];
    let start = this.afterCr && chunk[0] === LF ? 1 : 0;
    this.afterCr = false;
    for (let index = start; index < chunk.length; index += 1) {
      const byte = chunk[index];
      if (byte !== LF && byte !== CR) continue;
      const line = this.take(chunk.subarray(start, index));
      if (line === null) return null;
      lines.push(line);
      if (byte === CR) {
        if (index + 1 === chunk.length) this.afterCr = true;
        else if (chunk[index + 1] === LF) index += 1;
      }
      start = index + 1;
    }
    const rest = chunk.subarray(start);
    if (this.pendingBytes + rest.length > this.maxBytes) return null;
    if (rest.length > 0) {
      this.pending.push(Buffer.from(rest));
      this.pendingBytes += rest.length;
    }
    return lines;
  }

  private take(piece: Uint8Array): string | null {
    if (this.pendingBytes + piece.length > this.maxBytes) return null;
    const line = Buffer.concat([...this.pending, piece]).toString('utf8');
    this.pending = [];
    this.pendingBytes = 0;
    return line;
  }
}
