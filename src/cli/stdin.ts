import type { Readable } from 'node:stream';
import { BoundedCapture } from '../context/bounded-capture.ts';

// Piped input as read: the whole text, or only its start and end when it outgrew the capture. In
// that case `whole` holds the size of the input, which the text no longer gives.
export interface PipedInput {
  text: string;
  whole?: { bytes: number; lines: number };
}

const NEWLINE = 0x0a;

// Reads a stream to its end in bounded memory. An abort stops waiting for an input that never
// ends, such as a parent process that leaves stdin open, and resolves with what was read. A read
// error rejects: a task never runs on part of its input without saying so.
export const readPiped = (
  stream: Readable,
  limit: number,
  signal: AbortSignal,
): Promise<PipedInput> =>
  new Promise((resolve, reject) => {
    const capture = new BoundedCapture(limit);
    let newlines = 0;
    let endsWithNewline = false;
    const onAbort = (): void => {
      stream.destroy();
      finish();
    };
    const finish = (): void => {
      signal.removeEventListener('abort', onAbort);
      const text = capture.text();
      if (capture.droppedBytes === 0) {
        resolve({ text });
        return;
      }
      const lines = newlines + (endsWithNewline ? 0 : 1);
      resolve({ text, whole: { bytes: capture.totalBytes, lines } });
    };
    stream.once('end', finish);
    stream.once('error', (error) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
    // Attaching the listener starts the read, which can throw at once, as for a directory given
    // as stdin: the promise is then rejected with that error.
    stream.on('data', (chunk: Buffer) => {
      capture.push(chunk);
      for (let at = chunk.indexOf(NEWLINE); at !== -1; at = chunk.indexOf(NEWLINE, at + 1)) {
        newlines += 1;
      }
      if (chunk.length > 0) endsWithNewline = chunk[chunk.length - 1] === NEWLINE;
    });
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
