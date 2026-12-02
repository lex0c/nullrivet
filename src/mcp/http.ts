import { errorMessage } from '../errors.ts';
import { redactCutEnd, type Secret } from '../sandbox/redaction.ts';
import { MAX_TIMER_DELAY_MS } from '../tools/process.ts';
import {
  abortFailure,
  type JsonRpcId,
  MAX_MESSAGE_BYTES,
  McpRequestError,
  type McpResponse,
  type McpTransport,
  parseMessage,
  type RequestOptions,
  replyTo,
  requestSignal,
  shown,
  unsent,
} from './client.ts';
import { EventLines } from './sse.ts';

// A Streamable HTTP server: each message is POSTed to the server's URL, and a request's response
// comes back as one JSON object or in a stream of server-sent events. A stream the server closes
// before the response is resumed with GET and Last-Event-ID, which reads the same stream and sends
// nothing again. Redirects are refused, so the token never follows a request to another origin.

// What one response may bring in all, the events of a resumed stream included.
const MAX_RESPONSE_BYTES = MAX_MESSAGE_BYTES;
// The text of an HTTP error kept for the message.
const ERROR_BODY_BYTES = 2048;
// The wait between two resumptions of a stream when the server gives none, and the least one. A
// longer wait than a timer holds would fire at once; the call's time limit ends it sooner anyway.
const DEFAULT_RETRY_MS = 1000;
const MIN_RETRY_MS = 250;
const MAX_RETRY_MS = MAX_TIMER_DELAY_MS;
// How long a notification, the cancellation of a call or the end of the session may take.
const SIDE_REQUEST_MS = 2000;
// The requests a server may send in the stream of one call. Each is answered by a POST of its own,
// and the bytes of a response bound how many fit, not how many POSTs they cause; the client
// declares no capability, so only a ping is ever expected.
const MAX_SERVER_REQUESTS = 16;
// What the session id may hold: visible ASCII.
const SESSION_ID = /^[\x21-\x7e]+$/;

export interface HttpOptions {
  url: URL;
  token?: string;
  // The credentials of the file, taken out of what of the server an error shows.
  secrets?: readonly Secret[];
}

// Errors of a connection that never reached the server.
const NOT_CONNECTED = new Set([
  'ConnectionRefused',
  'FailedToOpenSocket',
  'ECONNREFUSED',
  'ENOTFOUND',
]);

const isAbort = (error: unknown): boolean =>
  error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

// The runtime's error, which can name the URL whole: its path or query can hold a credential, as
// the key some hosted servers take there, so only the origin is shown, as the system prompt
// shows it.
const failed = (error: unknown, url: URL): string =>
  errorMessage(error).replace(
    new RegExp(`${url.origin.replace(REGEX_SPECIAL, '\\$&')}(?:[/?#][^\\s"'<>]*)?`, 'g'),
    url.origin,
  );

// Releases a body that is not read further. Its failure is not reported: the connection is
// dropped either way, and nothing that was read depends on it.
const discard = async (body: { cancel(): Promise<void> } | null): Promise<void> => {
  await body?.cancel().catch(() => undefined);
};

// What a stream of events has given so far: the cursor to resume it from, the wait the server
// asked for, the bytes read and the requests of the server answered.
interface StreamState {
  lastEventId: string | undefined;
  retryMs?: number;
  bytes: number;
  serverRequests: number;
}

// One request: its id, the signal that ends it, and the session it was sent in, which its stream,
// its cancellation and the answers to the server's requests in it belong to. A handshake is sent
// without one, and its stream belongs to the session it opens.
interface Exchange {
  id: JsonRpcId;
  signal: AbortSignal;
  session: string | undefined;
}

// Waits `ms`, or rejects with the signal's reason once it is aborted.
const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

// Reads a body in bounded memory. A connection that breaks while it is read loses the response:
// the server may have acted on the request.
const readBody = async (
  response: Response,
  limit: number,
  state: StreamState,
  url: URL,
): Promise<string> => {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (isAbort(error)) throw error;
        throw new McpRequestError('result_lost', `the response was cut off: ${failed(error, url)}`);
      }
      const { done, value } = chunk;
      if (done) break;
      length += value.length;
      state.bytes += value.length;
      if (state.bytes > limit) {
        throw new McpRequestError(
          'too_large',
          `the response is larger than ${limit / 1024 / 1024} MiB`,
        );
      }
      chunks.push(value);
    }
  } finally {
    await discard(reader);
  }
  return Buffer.concat(chunks, length).toString('utf8');
};

// The start of an error's body, for its message: a body that cannot be read leaves only the
// status, which the message has anyway. The start is taken out of the credentials of the file,
// one it cuts in two included.
const errorBody = async (response: Response, secrets: readonly Secret[]): Promise<string> => {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  try {
    const { value } = await reader.read();
    const text =
      value === undefined ? '' : Buffer.from(value.subarray(0, ERROR_BODY_BYTES)).toString('utf8');
    return redactCutEnd(text, secrets).trim();
  } catch {
    return '';
  } finally {
    await discard(reader);
  }
};

export class HttpTransport implements McpTransport {
  private lastId = 0;
  private sessionId: string | undefined;
  // Set when the server ended the session, until a handshake opens another: a request sent
  // meanwhile would go without a session, and is refused unsent instead.
  private sessionEnded = false;
  private protocolVersion: string | undefined;
  private closed: string | null = null;

  constructor(private readonly options: HttpOptions) {}

  private get secrets(): readonly Secret[] {
    return this.options.secrets ?? [];
  }

  async request(method: string, params: unknown, options: RequestOptions): Promise<McpResponse> {
    if (this.closed !== null) throw new McpRequestError('unavailable', this.closed);
    const gaveUp = unsent(options);
    if (gaveUp !== null) throw gaveUp;
    const handshake = method === 'initialize';
    if (this.sessionEnded && !handshake) {
      throw new McpRequestError('session_lost', 'the server ended its session');
    }
    this.lastId += 1;
    const deadline = requestSignal(options);
    const exchange: Exchange = {
      id: this.lastId,
      signal: deadline.signal,
      // A handshake opens a session of its own, even when one is held: a reopening that failed
      // after its handshake leaves the session that handshake opened.
      session: handshake ? undefined : this.sessionId,
    };
    try {
      return await this.exchange(exchange, method, params);
    } catch (error) {
      if (!deadline.signal.aborted) throw error;
      // A closed connection is not a cancellation for the server: it is told so. A failure to
      // tell it is not reported: the call has already failed with its own error.
      if (options.cancellable) {
        void this.post(
          {
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: {
              requestId: exchange.id,
              reason: deadline.timedOut() ? 'timeout' : 'cancelled by the user',
            },
          },
          AbortSignal.timeout(SIDE_REQUEST_MS),
          exchange.session,
        )
          .then((response) => discard(response.body))
          .catch(() => undefined);
      }
      throw abortFailure(deadline.timedOut(), options.timeoutMs);
    } finally {
      deadline.dispose();
    }
  }

  async notify(method: string, params: unknown): Promise<void> {
    if (this.closed !== null) throw new McpRequestError('unavailable', this.closed);
    const response = await this.post(
      { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) },
      AbortSignal.timeout(SIDE_REQUEST_MS),
      this.sessionId,
    ).catch((error: unknown) => {
      throw new McpRequestError(
        'unavailable',
        `${method} could not be sent: ${failed(error, this.options.url)}`,
      );
    });
    await discard(response.body);
    if (!response.ok) {
      throw new McpRequestError('http', `${method} was answered with HTTP ${response.status}`);
    }
  }

  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  failure(): string | null {
    return this.closed;
  }

  diagnostics(): string {
    return '';
  }

  // Ends the server's session, without waiting long or trying again.
  async close(): Promise<void> {
    if (this.closed !== null) return;
    this.closed = 'the server was closed';
    const session = this.sessionId;
    if (session === undefined) return;
    const problem = await this.deleteSession(session);
    if (problem !== null) throw new Error(problem);
  }

  // Ends the session held, which a new session that failed after its handshake leaves: the next
  // handshake opens another, and this one would stay open on the server. Requests wait for that
  // handshake. A failure to end it is not reported: the call that needed the new session has
  // failed with its own error, and the server ends a session it no longer hears from.
  async endSession(): Promise<void> {
    const session = this.sessionId;
    if (session === undefined || this.closed !== null) return;
    this.sessionId = undefined;
    this.sessionEnded = true;
    await this.deleteSession(session);
  }

  // Sends DELETE for `session`; what went wrong, or null.
  private async deleteSession(session: string): Promise<string | null> {
    let response: Response;
    try {
      response = await fetch(this.options.url, {
        method: 'DELETE',
        headers: this.headers({}, session),
        redirect: 'error',
        signal: AbortSignal.timeout(SIDE_REQUEST_MS),
      });
    } catch (error) {
      return `its session may still be open: ${failed(error, this.options.url)}`;
    }
    await discard(response.body);
    // 405: the server does not let clients end sessions; 404: it has ended this one already.
    if (!response.ok && response.status !== 404 && response.status !== 405) {
      return `its session may still be open: the server answered HTTP ${response.status}`;
    }
    return null;
  }

  private headers(
    extra: Record<string, string>,
    session: string | undefined,
  ): Record<string, string> {
    return {
      ...extra,
      ...(this.options.token === undefined
        ? {}
        : { authorization: `Bearer ${this.options.token}` }),
      ...(this.protocolVersion === undefined
        ? {}
        : { 'mcp-protocol-version': this.protocolVersion }),
      ...(session === undefined ? {} : { 'mcp-session-id': session }),
    };
  }

  private post(
    message: Record<string, unknown>,
    signal: AbortSignal,
    session: string | undefined,
  ): Promise<Response> {
    return fetch(this.options.url, {
      method: 'POST',
      headers: this.headers(
        {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        session,
      ),
      body: JSON.stringify(message),
      redirect: 'error',
      signal,
    });
  }

  private async exchange(
    exchange: Exchange,
    method: string,
    params: unknown,
  ): Promise<McpResponse> {
    const { id, signal, session } = exchange;
    let response: Response;
    try {
      response = await this.post(
        { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) },
        signal,
        session,
      );
    } catch (error) {
      if (isAbort(error)) throw error;
      const code = (error as { code?: unknown }).code;
      const failure =
        typeof code === 'string' && NOT_CONNECTED.has(code) ? 'unavailable' : 'result_lost';
      throw new McpRequestError(failure, `the request failed: ${failed(error, this.options.url)}`);
    }
    // The server ended the session and did not process the request. Another call may have opened
    // a new session meanwhile, which this answer does not end.
    if (response.status === 404 && session !== undefined) {
      await discard(response.body);
      if (this.sessionId === session) {
        this.sessionId = undefined;
        this.sessionEnded = true;
      }
      throw new McpRequestError('session_lost', 'the server ended its session');
    }
    if (!response.ok) {
      const body = await errorBody(response, this.secrets);
      throw new McpRequestError(
        'http',
        `the server answered HTTP ${response.status}${body === '' ? '' : `: ${shown(body, this.secrets)}`}`,
      );
    }
    // A session is given in answer to the handshake, and replaces any held.
    if (method === 'initialize') {
      const given = response.headers.get('mcp-session-id');
      if (given !== null && !SESSION_ID.test(given)) {
        await discard(response.body);
        throw new McpRequestError(
          'protocol',
          'the server gave a session id that is not visible ASCII',
        );
      }
      this.sessionId = given ?? undefined;
      this.sessionEnded = false;
      exchange.session = this.sessionId;
    }
    const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    const state: StreamState = { lastEventId: undefined, bytes: 0, serverRequests: 0 };
    if (type === 'application/json') {
      const message = parseMessage(
        await readBody(response, MAX_RESPONSE_BYTES, state, this.options.url),
      );
      if (message.kind === 'invalid') throw new McpRequestError('protocol', message.problem);
      if (message.kind !== 'response' || message.id !== id) {
        throw new McpRequestError(
          'protocol',
          'the server answered with something other than the response',
        );
      }
      return { ...message.response, bytes: state.bytes };
    }
    if (type !== 'text/event-stream') {
      await discard(response.body);
      throw new McpRequestError(
        'protocol',
        `the server answered with content type ${shown(type ?? '', this.secrets)}`,
      );
    }
    let stream: Response = response;
    for (;;) {
      const found = await this.readEvents(stream, exchange, state);
      if (found !== null) return found;
      if (state.lastEventId === undefined) {
        throw new McpRequestError(
          'result_lost',
          'the server closed the stream before the response',
        );
      }
      await pause(Math.max(MIN_RETRY_MS, state.retryMs ?? DEFAULT_RETRY_MS), signal);
      stream = await this.resume(state.lastEventId, exchange);
    }
  }

  // Opens the stream again from the last event received.
  private async resume(lastEventId: string, exchange: Exchange): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(this.options.url, {
        method: 'GET',
        headers: this.headers(
          { accept: 'text/event-stream', 'last-event-id': lastEventId },
          exchange.session,
        ),
        redirect: 'error',
        signal: exchange.signal,
      });
    } catch (error) {
      if (isAbort(error)) throw error;
      throw new McpRequestError(
        'result_lost',
        `the stream could not be resumed: ${failed(error, this.options.url)}`,
      );
    }
    const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    if (!response.ok || type !== 'text/event-stream') {
      await discard(response.body);
      throw new McpRequestError(
        'result_lost',
        `the stream could not be resumed: the server answered HTTP ${response.status}`,
      );
    }
    return response;
  }

  // Reads events until the response to the exchange's request, or the end of the stream, which
  // gives null. Requests of the server are answered; its notifications are dropped.
  private async readEvents(
    response: Response,
    exchange: Exchange,
    state: StreamState,
  ): Promise<McpResponse | null> {
    if (response.body === null) return null;
    const reader = response.body.getReader();
    const splitter = new EventLines(MAX_MESSAGE_BYTES);
    // A stream may start with a byte order mark, which is not part of its first line.
    let first = true;
    let data: string[] = [];
    // The id of the event being read. It becomes the cursor of the stream only once the event is
    // complete: a stream resumed after an event cut short would never send that event again.
    let eventId = state.lastEventId;
    try {
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch {
          if (exchange.signal.aborted) throw exchange.signal.reason;
          // A broken connection is resumed like a stream the server closed.
          return null;
        }
        if (chunk.done) return null;
        state.bytes += chunk.value.length;
        if (state.bytes > MAX_RESPONSE_BYTES) {
          throw new McpRequestError(
            'too_large',
            `the response is larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MiB`,
          );
        }
        const lines = splitter.push(chunk.value);
        if (lines === null)
          throw new McpRequestError(
            'too_large',
            'the server sent an event line over the size limit',
          );
        if (first && lines.length > 0) {
          first = false;
          lines[0] = (lines[0] ?? '').replace(/^\uFEFF/, '');
        }
        for (const line of lines) {
          if (line === '') {
            state.lastEventId = eventId;
            const text = data.join('\n');
            data = [];
            if (text === '') continue;
            const message = parseMessage(text);
            if (message.kind === 'invalid') throw new McpRequestError('protocol', message.problem);
            if (message.kind === 'request') {
              state.serverRequests += 1;
              if (state.serverRequests > MAX_SERVER_REQUESTS) {
                throw new McpRequestError(
                  'protocol',
                  `the server sent more than ${MAX_SERVER_REQUESTS} requests during one call`,
                );
              }
              // Not awaited, and a failure is not reported: the server decides what an
              // unanswered request of its own means, and the call goes on either way.
              void this.post(
                replyTo(message.id, message.method),
                AbortSignal.timeout(SIDE_REQUEST_MS),
                exchange.session,
              )
                .then((reply) => discard(reply.body))
                .catch(() => undefined);
              continue;
            }
            if (message.kind === 'notification') continue;
            if (message.id !== exchange.id) {
              throw new McpRequestError(
                'protocol',
                'the server answered another request in this stream',
              );
            }
            return { ...message.response, bytes: state.bytes };
          }
          if (line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          const field = colon === -1 ? line : line.slice(0, colon);
          const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'data') data.push(value);
          // An empty id resets the cursor: a stream resumed from it would not be this one.
          else if (field === 'id' && !value.includes('\0'))
            eventId = value === '' ? undefined : value;
          else if (field === 'retry' && /^\d+$/.test(value)) {
            state.retryMs = Math.min(Number(value), MAX_RETRY_MS);
          }
        }
      }
    } finally {
      await discard(reader);
    }
  }
}
