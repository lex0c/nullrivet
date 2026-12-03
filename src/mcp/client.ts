import packageJson from '../../package.json' with { type: 'json' };
import { errorMessage } from '../errors.ts';
import { redactExact, type Secret } from '../sandbox/redaction.ts';

// The MCP client of one server: JSON-RPC 2.0 over a transport, limited to what nullrivet uses. It
// speaks the protocol revisions that open with an `initialize` handshake, asks for the latest of
// them and accepts the previous one, whose handshake and tool calls are the same. It declares no
// capabilities, so the server has nothing to ask of it: every request a server sends but `ping`
// is answered as an unknown method. It never repeats a tool call: a result that does not arrive is
// an error for the caller, since the server may have acted on the call.

export const REQUESTED_PROTOCOL_VERSION = '2025-11-25';
export const ACCEPTED_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18'];

// The largest message accepted from a server, before it is parsed.
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_LIST_PAGES = 16;
const MAX_LISTED_TOOLS = 1024;
// What the pages of one listing may bring in all: each page is bounded as any message is, and
// sixteen of them, from several servers at once, would add up in this process.
const MAX_LISTING_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_NAME_CHARS = 128;
// New sessions that may fail in a row before the server is given up for the session: each is tried
// by a call, and a server that keeps failing would otherwise get a handshake from every call.
const MAX_FAILED_SESSIONS = 3;
// Values of a server named in an error are cut: a message can be megabytes long.
const SHOWN_CHARS = 2048;

export type JsonRpcId = number | string;

export interface McpResponse {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
  // The bytes it came in, as the transport read them.
  bytes?: number;
}

export type McpMessage =
  | { kind: 'response'; id: JsonRpcId; response: McpResponse }
  | { kind: 'request'; id: JsonRpcId; method: string }
  | { kind: 'notification'; method: string }
  | { kind: 'invalid'; problem: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is JsonRpcId =>
  (typeof value === 'number' && Number.isSafeInteger(value)) || typeof value === 'string';

// A value of a server, for an error. The credentials of the file are taken out before it is cut:
// a value cut in two is no longer found whole by the redaction of the message.
export const shown = (text: string, secrets: readonly Secret[]): string => {
  const redacted = redactExact(text, secrets);
  return redacted.length <= SHOWN_CHARS ? redacted : `${redacted.slice(0, SHOWN_CHARS)}...`;
};

// One message of a server, checked against JSON-RPC 2.0. A batch (an array) is refused: the
// revisions this client speaks have none.
export const parseMessage = (text: string): McpMessage => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { kind: 'invalid', problem: `not JSON: ${errorMessage(error)}` };
  }
  if (!isObject(value)) return { kind: 'invalid', problem: 'not a JSON object' };
  if (value.jsonrpc !== '2.0') return { kind: 'invalid', problem: 'jsonrpc is not "2.0"' };
  if (value.method !== undefined) {
    if (typeof value.method !== 'string')
      return { kind: 'invalid', problem: 'method is not a text' };
    if (value.id === undefined) return { kind: 'notification', method: value.method };
    if (!isId(value.id))
      return { kind: 'invalid', problem: 'a request id is not a number or a text' };
    return { kind: 'request', id: value.id, method: value.method };
  }
  if (!isId(value.id))
    return { kind: 'invalid', problem: 'a response id is not a number or a text' };
  const hasResult = value.result !== undefined;
  const hasError = value.error !== undefined;
  if (hasResult === hasError) {
    return { kind: 'invalid', problem: 'a response must hold exactly one of result and error' };
  }
  if (hasResult) {
    if (!isObject(value.result)) return { kind: 'invalid', problem: 'a result is not an object' };
    return { kind: 'response', id: value.id, response: { result: value.result } };
  }
  const error = value.error;
  if (!isObject(error) || !Number.isInteger(error.code) || typeof error.message !== 'string') {
    return { kind: 'invalid', problem: 'an error has no integer code and text message' };
  }
  return {
    kind: 'response',
    id: value.id,
    response: { error: { code: error.code as number, message: error.message } },
  };
};

// The answer to a request of the server: `ping` is answered, and every other request, such as
// sampling, elicitation or roots, is an unknown method, since the client declared none of them.
export const replyTo = (id: JsonRpcId, method: string): Record<string, unknown> =>
  method === 'ping'
    ? { jsonrpc: '2.0', id, result: {} }
    : { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };

// Why a request got no response. `unavailable`, `session_lost` and `not_sent` (cancelled before it
// was sent) mean the server never processed it; `result_lost`, `timeout`, `cancelled`, `http` and
// `too_large` leave that unknown.
export type McpFailure =
  | 'unavailable'
  | 'session_lost'
  | 'not_sent'
  | 'result_lost'
  | 'timeout'
  | 'cancelled'
  | 'http'
  | 'protocol'
  | 'too_large';

export class McpRequestError extends Error {
  override name = 'McpRequestError';
  constructor(
    readonly failure: McpFailure,
    message: string,
  ) {
    super(message);
  }
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs: number;
  // Whether an abort or a timeout sends notifications/cancelled; `initialize` must not be.
  cancellable: boolean;
}

// What carries the messages of one server.
export interface McpTransport {
  // Sends a request and resolves with its response, or rejects with an McpRequestError.
  request(method: string, params: unknown, options: RequestOptions): Promise<McpResponse>;
  notify(method: string, params: unknown): Promise<void>;
  // The revision the handshake agreed on, which later HTTP requests name in a header.
  setProtocolVersion(version: string): void;
  // Why the transport can carry no more requests, once it cannot; null while it can.
  failure(): string | null;
  // What the server wrote for its operator, such as a stdio server's stderr; empty when nothing.
  diagnostics(): string;
  // Ends the server; rejects when its end could not be confirmed, as a process that outlived
  // SIGKILL or a session the server did not end.
  close(): Promise<void>;
  // Ends the session the transport holds, if it has sessions, without ending the server.
  endSession?(): Promise<void>;
}

// The signal of one request: aborted by the caller's signal or at the request's time limit.
export const requestSignal = (
  options: RequestOptions,
): { signal: AbortSignal; timedOut: () => boolean; dispose: () => void } => {
  const timer = new AbortController();
  let expired = false;
  const timeout = setTimeout(() => {
    expired = true;
    timer.abort();
  }, options.timeoutMs);
  return {
    signal:
      options.signal === undefined ? timer.signal : AbortSignal.any([options.signal, timer.signal]),
    timedOut: () => expired,
    dispose: () => clearTimeout(timeout),
  };
};

export const abortFailure = (timedOut: boolean, timeoutMs: number): McpRequestError =>
  timedOut
    ? new McpRequestError('timeout', `no response within ${Math.round(timeoutMs / 1000)} s`)
    : new McpRequestError('cancelled', 'the request was cancelled');

// The failure of a request whose caller gave up before it was sent, or null.
export const unsent = (options: RequestOptions): McpRequestError | null =>
  options.signal?.aborted === true
    ? new McpRequestError('not_sent', 'the request was cancelled before it was sent')
    : null;

// Waits for `promise`, or rejects once `signal` is aborted: what the caller would have sent after
// it was not sent. `promise` is observed even when the signal was aborted already, so its failure
// is never left unhandled.
const unlessAborted = <T>(promise: Promise<T>, signal: AbortSignal, what: string): Promise<T> =>
  new Promise((resolve, reject) => {
    const onAbort = (): void =>
      reject(new McpRequestError('not_sent', `the call was cancelled while ${what}`));
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });

// A tool as the server lists it. Only what reaches the model or decides something is kept.
export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface Connection {
  protocolVersion: string;
  tools: McpToolDefinition[];
}

const HANDSHAKE_REQUEST = {
  protocolVersion: REQUESTED_PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: 'nullrivet', version: packageJson.version },
};

const resultOf = (
  response: McpResponse,
  method: string,
  secrets: readonly Secret[],
): Record<string, unknown> => {
  if (response.error !== undefined) {
    throw new McpRequestError(
      'protocol',
      `${method} failed with error ${response.error.code}: ${shown(response.error.message, secrets)}`,
    );
  }
  return response.result ?? {};
};

const toolsOf = (
  result: Record<string, unknown>,
  secrets: readonly Secret[],
): McpToolDefinition[] => {
  if (!Array.isArray(result.tools))
    throw new McpRequestError('protocol', 'tools/list returned no tools list');
  return result.tools.map((entry, index) => {
    if (!isObject(entry) || typeof entry.name !== 'string' || entry.name.length === 0) {
      throw new McpRequestError('protocol', `tools/list entry ${index} has no name`);
    }
    if (entry.name.length > MAX_TOOL_NAME_CHARS) {
      throw new McpRequestError(
        'protocol',
        `tools/list entry ${index} has a name longer than ${MAX_TOOL_NAME_CHARS} characters`,
      );
    }
    if (entry.description !== undefined && typeof entry.description !== 'string') {
      throw new McpRequestError(
        'protocol',
        `the description of tool ${shown(entry.name, secrets)} is not a text`,
      );
    }
    return {
      name: entry.name,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      ...(entry.inputSchema === undefined ? {} : { inputSchema: entry.inputSchema }),
    };
  });
};

export interface McpClientOptions {
  // How long the handshake and the listing of the tools may take.
  connectTimeoutMs: number;
  // Checks the tools a new session lists, after the server ended the previous one: the reason
  // they are refused, or null. A refused listing leaves the server unavailable for good.
  verify?: (tools: readonly McpToolDefinition[]) => string | null;
  // Which listed tools to keep; the others are dropped as each page arrives, so that only those
  // the caller uses are held. Every one by default.
  keep?: (name: string) => boolean;
  // The credentials of the file, taken out of what of the server an error shows.
  secrets?: readonly Secret[];
}

export class McpClient {
  // Set when the server ended its session: the next call opens a new one first.
  private reconnect = false;
  // Counts the sessions opened again. A call that finds its session ended asks for a new one only
  // if none was opened since it was sent: an answer for the old session can arrive after.
  private session = 0;
  private failedSessions = 0;
  // Why the server can no longer be called, once a new session was refused.
  private disabled: string | null = null;
  private reconnecting: Promise<void> | null = null;
  // A new session serves every call waiting for it, so no single call's signal may cancel it;
  // closing the client does.
  private readonly closing = new AbortController();

  constructor(
    readonly server: string,
    private readonly transport: McpTransport,
    private readonly options: McpClientOptions,
  ) {}

  private get secrets(): readonly Secret[] {
    return this.options.secrets ?? [];
  }

  // The handshake, then the whole list of the server's tools, within connectTimeoutMs in all: each
  // request has that limit too, and a listing of many pages would add them up.
  async connect(signal?: AbortSignal): Promise<Connection> {
    const limit = AbortSignal.timeout(this.options.connectTimeoutMs);
    try {
      return await this.open(signal === undefined ? limit : AbortSignal.any([signal, limit]));
    } catch (error) {
      if (limit.aborted && signal?.aborted !== true) {
        throw new McpRequestError(
          'timeout',
          `the handshake and the listing of the tools took more than ${Math.round(this.options.connectTimeoutMs / 1000)} s`,
        );
      }
      throw error;
    }
  }

  private async open(signal: AbortSignal): Promise<Connection> {
    const base = { timeoutMs: this.options.connectTimeoutMs, signal };
    const initialized = resultOf(
      await this.transport.request('initialize', HANDSHAKE_REQUEST, {
        ...base,
        cancellable: false,
      }),
      'initialize',
      this.secrets,
    );
    const version = initialized.protocolVersion;
    if (typeof version !== 'string' || !ACCEPTED_PROTOCOL_VERSIONS.includes(version)) {
      throw new McpRequestError(
        'protocol',
        `the server speaks protocol ${typeof version === 'string' ? shown(version, this.secrets) : 'of no version'}; nullrivet speaks ${ACCEPTED_PROTOCOL_VERSIONS.join(' and ')}`,
      );
    }
    const capabilities = initialized.capabilities;
    if (!isObject(capabilities) || !isObject(capabilities.tools)) {
      throw new McpRequestError('protocol', 'the server offers no tools');
    }
    this.transport.setProtocolVersion(version);
    await this.transport.notify('notifications/initialized', undefined);
    const tools: McpToolDefinition[] = [];
    // The name of every tool listed, kept or not, so that one listed twice is found.
    const names = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let bytes = 0;
    for (let page = 0; ; page += 1) {
      if (page === MAX_LIST_PAGES) {
        throw new McpRequestError('protocol', `tools/list has more than ${MAX_LIST_PAGES} pages`);
      }
      const response = await this.transport.request(
        'tools/list',
        cursor === undefined ? {} : { cursor },
        { ...base, cancellable: true },
      );
      bytes += response.bytes ?? 0;
      if (bytes > MAX_LISTING_BYTES) {
        throw new McpRequestError(
          'too_large',
          `the listing of the tools is larger than ${MAX_LISTING_BYTES / 1024 / 1024} MiB`,
        );
      }
      const listed = resultOf(response, 'tools/list', this.secrets);
      for (const tool of toolsOf(listed, this.secrets)) {
        if (names.has(tool.name)) {
          throw new McpRequestError(
            'protocol',
            `the server lists the tool ${shown(tool.name, this.secrets)} twice`,
          );
        }
        names.add(tool.name);
        if (this.options.keep?.(tool.name) ?? true) tools.push(tool);
      }
      if (names.size > MAX_LISTED_TOOLS) {
        throw new McpRequestError(
          'protocol',
          `the server lists more than ${MAX_LISTED_TOOLS} tools`,
        );
      }
      const next = listed.nextCursor;
      // Some servers end a listing with an empty cursor rather than none.
      if (next === undefined || next === null || next === '') break;
      if (typeof next !== 'string')
        throw new McpRequestError('protocol', 'tools/list returned a cursor that is not a text');
      if (cursors.has(next))
        throw new McpRequestError('protocol', 'tools/list returned a cursor it returned before');
      cursors.add(next);
      cursor = next;
    }
    return { protocolVersion: version, tools };
  }

  // Calls a tool and resolves with the server's response; rejects with an McpRequestError when
  // none came. A session the server ended is opened again first, and its tools checked.
  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { signal: AbortSignal; timeoutMs: number },
  ): Promise<McpResponse> {
    if (this.disabled !== null) throw new McpRequestError('unavailable', this.disabled);
    const lost = this.transport.failure();
    if (lost !== null) throw new McpRequestError('unavailable', lost);
    if (this.reconnect) await this.openAgain(options.signal);
    const session = this.session;
    try {
      return await this.transport.request(
        'tools/call',
        { name, arguments: args },
        { signal: options.signal, timeoutMs: options.timeoutMs, cancellable: true },
      );
    } catch (error) {
      if (
        error instanceof McpRequestError &&
        error.failure === 'session_lost' &&
        session === this.session
      )
        this.reconnect = true;
      throw error;
    }
  }

  // One new session for every call that found the previous one ended. A call that gives up while
  // it is opened leaves the others waiting.
  private async openAgain(signal: AbortSignal): Promise<void> {
    this.reconnecting ??= (async () => {
      try {
        const connection = await this.connect(this.closing.signal);
        const refused = this.options.verify?.(connection.tools) ?? null;
        if (refused !== null) this.disabled = `its tools changed in a new session: ${refused}`;
        this.session += 1;
        this.failedSessions = 0;
        this.reconnect = false;
      } catch (error) {
        // A handshake that succeeded before the listing failed opened a session the next attempt
        // would not use.
        await this.transport.endSession?.();
        this.failedSessions += 1;
        if (this.failedSessions >= MAX_FAILED_SESSIONS) {
          this.disabled = `${MAX_FAILED_SESSIONS} new sessions in a row could not be opened, the last: ${errorMessage(error)}`;
        }
        throw new McpRequestError(
          'unavailable',
          `a new session could not be opened: ${errorMessage(error)}`,
        );
      } finally {
        this.reconnecting = null;
      }
    })();
    await unlessAborted(this.reconnecting, signal, 'a new session was opened');
    if (this.disabled !== null) throw new McpRequestError('unavailable', this.disabled);
  }

  failure(): string | null {
    return this.disabled ?? this.transport.failure();
  }

  diagnostics(): string {
    return this.transport.diagnostics();
  }

  close(): Promise<void> {
    this.closing.abort();
    return this.transport.close();
  }
}
