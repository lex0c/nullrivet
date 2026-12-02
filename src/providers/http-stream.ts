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
// replaced with its first MAX_ERROR_BODY_BYTES.
export const providerFetch =
  (inner: SdkFetch = globalThis.fetch): SdkFetch =>
  async (input, init) => {
    const res = await inner(input, { ...init, redirect: PROVIDER_REDIRECT });
    if (res.ok) return res;
    const body = redirectRefusal(res, urlOf(input)) ?? (await readErrorBody(res));
    const headers = new Headers(res.headers);
    // The body was decoded by fetch and is shorter now.
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(body, { status: res.status, statusText: res.statusText, headers });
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
        yield buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
      if (buffer.length > options.maxLineChars) {
        throw options.fail(
          `${options.label} sent more than ${options.maxLineChars} characters without a newline`,
        );
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) yield buffer.replace(/\r$/, '');
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (aborted()) throw new AbortError();
}
