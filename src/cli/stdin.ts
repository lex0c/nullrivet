import type { Readable } from 'node:stream';
import { BoundedCapture } from '../context/bounded-capture.ts';
import { headTailSummary, type WholeSize } from '../context/output-reduction.ts';

// Piped input as read: the whole text, or only its start and end when it outgrew the capture. In
// that case `whole` holds the size of the input, which the text no longer gives.
export interface PipedInput {
  text: string;
  whole?: WholeSize;
}

// Piped input can be arbitrarily large; it is reduced like tool output before entering the prompt.
export const STDIN_MAX_BYTES = 128 * 1024;

// The piped text as the task reads it: its start and end, when it is over STDIN_MAX_BYTES.
export const reducePiped = (piped: PipedInput): string =>
  headTailSummary(piped.text, {
    maxBytes: STDIN_MAX_BYTES,
    headLines: 400,
    tailLines: 400,
    whole: piped.whole,
  }).text;

// Reads a stream to its end in bounded memory. An abort stops waiting for an input that never
// ends, such as a parent process that leaves stdin open, and resolves with what was read.
export const readPiped = (
  stream: Readable,
  limit: number,
  signal: AbortSignal,
): Promise<PipedInput> =>
  new Promise((resolve, reject) => {
    const capture = new BoundedCapture(limit, { countLines: true });
    const onAbort = (): void => {
      stream.destroy();
      finish();
    };
    const finish = (): void => {
      signal.removeEventListener('abort', onAbort);
      const whole = capture.whole();
      resolve(whole === undefined ? { text: capture.text() } : { text: capture.text(), whole });
    };
    // A stdin not open for reading, as nohup leaves it when started from a terminal, fails before
    // it gives any byte, and holds no input, as a closed one does. Any other read error, and this
    // one after some input, rejects: a task never runs on part of its input without saying so.
    const stop = (error: unknown): void => {
      if ((error as NodeJS.ErrnoException).code === 'EBADF' && capture.totalBytes === 0) {
        finish();
        return;
      }
      signal.removeEventListener('abort', onAbort);
      reject(error);
    };
    stream.once('end', finish);
    stream.once('error', stop);
    // Attaching the listener starts the read, which can fail at once, as for a directory given as
    // stdin.
    try {
      stream.on('data', (chunk: Buffer) => capture.push(chunk));
    } catch (error) {
      stop(error);
      return;
    }
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
