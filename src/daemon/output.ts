import { closeSync, constants, fstatSync, openSync, writeSync } from 'node:fs';
import { errorMessage } from '../errors.ts';
import type { OutputRecord } from './supervisor.ts';

// Bytes written to stdout and not yet taken by its reader. A reader that takes none would let them
// grow without end: past this the records are taken as unwritable, and the daemon stops.
export const MAX_UNREAD_BYTES = 16 * 1024 * 1024;

// Where the records go besides the file: stdout, or a stand-in in tests.
export interface RecordStream {
  write(line: string, written: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

// The daemon's records, one NDJSON line each with a schema version, on stdout and, when the
// configuration names one, appended to a file. The file is opened once, at the start, without
// following a link; a path changed after that does not redirect the records.
export class RecordOutput {
  private failed: string | null = null;
  private closed = false;
  private unread = 0;

  private constructor(
    private readonly fd: number | null,
    private readonly onFailure: (why: string) => void,
    private readonly out: RecordStream,
  ) {
    out.on('error', (error) => this.fail(`stdout: ${errorMessage(error)}`));
  }

  // Opens the file of `path`, creating it with mode 0600. It must be a regular file of this user,
  // which neither the group nor others can read, with one link: records hold findings.
  static open(
    path: string | undefined,
    onFailure: (why: string) => void,
    out: RecordStream = process.stdout,
  ): RecordOutput {
    if (path === undefined) return new RecordOutput(null, onFailure, out);
    // Without blocking: a FIFO with no reader would hold the open, before it could be refused.
    const fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    try {
      const info = fstatSync(fd);
      const refused = !info.isFile()
        ? 'is not a regular file'
        : info.uid !== process.getuid?.()
          ? 'belongs to another user'
          : (info.mode & 0o077) !== 0
            ? 'can be read or written by its group or by others'
            : info.nlink !== 1
              ? 'has more than one link'
              : null;
      if (refused !== null) throw new Error(`the output file ${path} ${refused}`);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    return new RecordOutput(fd, onFailure, out);
  }

  private fail(why: string): void {
    if (this.failed !== null) return;
    this.failed = why;
    this.onFailure(why);
  }

  // Writes one record. A failure is told once, and nothing more is written: the daemon does not
  // go on without its records.
  write(record: OutputRecord): void {
    if (this.failed !== null || this.closed) return;
    const line = `${JSON.stringify({ v: 1, ...record })}\n`;
    try {
      if (this.fd !== null) {
        const bytes = Buffer.from(line);
        let written = 0;
        while (written < bytes.length) written += writeSync(this.fd, bytes, written);
      }
      const bytes = Buffer.byteLength(line);
      this.unread += bytes;
      this.out.write(line, () => {
        this.unread -= bytes;
      });
      if (this.unread > MAX_UNREAD_BYTES) {
        this.fail(`stdout is not read: ${this.unread} bytes of records wait for its reader`);
      }
    } catch (error) {
      this.fail(errorMessage(error));
    }
  }

  // Closes the file; a record written after is dropped, never written to a descriptor the number
  // of which another file may have taken.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.fd !== null) closeSync(this.fd);
  }
}
