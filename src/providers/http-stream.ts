import { errorMessage } from '../errors.ts';
import { AbortError, ProviderRequestError } from './errors.ts';

// Messages may reach logs, so they never carry credentials or query parameters from the URL.
export const displayOrigin = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return '<invalid url>';
  }
};

// An error body is read for its message, and a server can send one of any size, which would end
// up whole in the error message and in the logs.
export const MAX_ERROR_BODY_BYTES = 64 * 1024;

// The start of a response body, up to maxBytes; the rest is not read. A body that fails part-way
// gives what came before the failure.
export const readErrorBody = async (
  res: Response,
  maxBytes = MAX_ERROR_BODY_BYTES,
): Promise<string> => {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value.subarray(0, maxBytes - length));
      length += Math.min(value.length, maxBytes - length);
    }
  } catch {
    // What was read is the most the body can tell.
  } finally {
    reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks, length));
};

// The whole body, or null once it holds more than maxBytes; the rest is not read.
export const readBodyUpTo = async (res: Response, maxBytes: number): Promise<Buffer | null> => {
  if (res.body === null) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.length;
      if (length > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
};

// The SDK clients keep a server-sent event, or a body that is not a stream, whole before they parse
// it, with no limit, and copy what they hold at each chunk received. A server that never sends the
// blank line that ends an event would keep that buffer growing until the stall timer stops the
// request, at a quadratic cost.
export const MAX_EVENT_BYTES = 16 * 1024 * 1024;

const LF = 0x0a;
const CR = 0x0d;

// The body, which fails once more than maxBytes come without a blank line. Lines end as in
// server-sent events: with CRLF, LF or CR.
const boundedEvents = (
  body: ReadableStream<Uint8Array>,
  origin: string,
  maxBytes: number,
): ReadableStream<Uint8Array> => {
  let eventBytes = 0;
  let lineBytes = 0;
  let afterCR = false;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        for (let i = 0; i < chunk.length; i++) {
          const byte = chunk[i];
          if (byte === LF && afterCR) {
            afterCR = false;
            continue;
          }
          afterCR = byte === CR;
          if (byte === LF || byte === CR) {
            if (lineBytes === 0) eventBytes = 0;
            lineBytes = 0;
            continue;
          }
          lineBytes += 1;
          eventBytes += 1;
          if (eventBytes > maxBytes) {
            controller.error(
              new ProviderRequestError(
                `${origin} sent more than ${maxBytes} bytes without the blank line that ends an event`,
                { retryable: false },
              ),
            );
            return;
          }
        }
        controller.enqueue(chunk);
      },
    }),
  );
};

// Requests to a provider carry its API key in a header, and fetch keeps headers other than
// Authorization when it follows a redirect to another server. Redirects are not followed: a
// request that meets one fails with this message.
export const PROVIDER_REDIRECT = 'manual' as const;

export const redirectRefusal = (res: Response, url: string): string | null => {
  if (res.status < 300 || res.status > 399) return null;
  const location = res.headers.get('location');
  let target = 'another address';
  if (location !== null) {
    try {
      target = new URL(location, url).origin;
    } catch {
      // A location that is not a URL is not named.
    }
  }
  return `${displayOrigin(url)} answered with a redirect (HTTP ${res.status}) to ${target}, which is not followed: the request carries the API key. Set the base URL to the address that answers`;
};

const urlOf = (input: string | URL | Request): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

export type SdkFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

// The fetch an SDK client is given. A redirect is not followed, and is answered with its refusal
// as the body. The SDK reads an error response whole into its error message, so the body of one is
// replaced with its first MAX_ERROR_BODY_BYTES. A body that succeeds fails once an event of it
// holds more than maxEventBytes.
export const providerFetch =
  (inner: SdkFetch = globalThis.fetch, maxEventBytes = MAX_EVENT_BYTES): SdkFetch =>
  async (input, init) => {
    const res = await inner(input, { ...init, redirect: PROVIDER_REDIRECT });
    const headers = new Headers(res.headers);
    // The body was decoded by fetch, and its length can differ from the one sent.
    headers.delete('content-length');
    headers.delete('content-encoding');
    const meta = { status: res.status, statusText: res.statusText, headers };
    if (res.ok) {
      return res.body === null
        ? res
        : new Response(boundedEvents(res.body, displayOrigin(urlOf(input)), maxEventBytes), meta);
    }
    const body = redirectRefusal(res, urlOf(input)) ?? (await readErrorBody(res));
    return new Response(body, meta);
  };

export interface ReadLinesOptions {
  // Names the source in error messages, such as "Ollama /api/chat".
  label: string;
  // A line this long without a newline means a runaway or hostile stream.
  maxLineChars: number;
  signal: AbortSignal | undefined;
  // Builds the error for a malformed stream; the provider's own error type keeps its handling.
  fail: (message: string) => Error;
}

// The lines of a streamed response body, without their line terminators. A read that fails is
// transient unless the request was aborted; the body is released when the caller stops reading,
// and a body cancelled by an abort ends with AbortError rather than looking complete.
export async function* readLines(res: Response, options: ReadLinesOptions): AsyncIterable<string> {
  const aborted = (): boolean => options.signal?.aborted === true;
  if (res.body === null) throw options.fail(`${options.label} returned no response body`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // Each line is checked before it is given: a line can end in the chunk that took it past the
  // limit, and the decoder's last characters come only when it is flushed.
  const checked = (line: string): string => {
    if (line.length > options.maxLineChars) {
      throw options.fail(
        `${options.label} sent more than ${options.maxLineChars} characters without a newline`,
      );
    }
    return line;
  };
  try {
    while (true) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (e) {
        if (aborted()) throw new AbortError();
        throw new ProviderRequestError(`${options.label} stream failed: ${errorMessage(e)}`, {
          retryable: true,
          cause: e,
        });
      }
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        yield checked(buffer.slice(0, newline).replace(/\r$/, ''));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
      checked(buffer);
    }
    buffer += decoder.decode();
    if (buffer.length > 0) yield checked(buffer.replace(/\r$/, ''));
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (aborted()) throw new AbortError();
}
