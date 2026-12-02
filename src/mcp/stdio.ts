import { type ChildProcess, spawn } from 'node:child_process';
import { BoundedCapture } from '../context/bounded-capture.ts';
import { LineSplitter } from '../sandbox/lines.ts';
import { KILL_GRACE_MS, trackProcessGroup } from '../tools/process.ts';
import {
  abortFailure,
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

// A stdio server: a process of the operator's choosing, started without a shell in a process
// group of its own, which the exit handler kills with the rest. One JSON-RPC message per line in
// each direction. Anything else on its stdout breaks the protocol and stops it; its stderr is kept,
// bounded, for the operator, and never reaches the model.

const STDERR_CAPTURE_BYTES = 64 * 1024;

export interface StdioOptions {
  command: readonly string[];
  cwd: string;
  env: Record<string, string>;
}

interface Pending {
  resolve: (response: McpResponse) => void;
  reject: (error: McpRequestError) => void;
}

const signalGroup = (pgid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pgid, signal);
  } catch {
    // ESRCH: every process of the group has already exited.
  }
};

export class StdioTransport implements McpTransport {
  private readonly pending = new Map<number, Pending>();
  private readonly stderr = new BoundedCapture(STDERR_CAPTURE_BYTES);
  private lastId = 0;
  private lost: string | null = null;
  private closing = false;
  private exited = false;
  private readonly exit: Promise<void>;
  private untrack: () => void = () => undefined;

  private constructor(private readonly child: ChildProcess) {
    if (child.pid !== undefined) this.untrack = trackProcessGroup(child.pid);
    let exited = (): void => undefined;
    this.exit = new Promise((resolve) => {
      exited = resolve;
    });
    child.once('exit', (code, signal) => {
      this.exited = true;
      this.untrack();
      // Processes the server started outlive it in its group otherwise.
      if (child.pid !== undefined) signalGroup(child.pid, 'SIGKILL');
      this.lose(
        signal === null ? `the server exited with code ${code}` : `the server exited on ${signal}`,
      );
      exited();
    });
    child.once('error', (error) => {
      // A process that never started received nothing, and sends no exit.
      this.lose(`the server could not start: ${error.message}`, child.pid === undefined);
      if (child.pid === undefined) {
        this.exited = true;
        exited();
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => this.stderr.push(chunk));
    const splitter = new LineSplitter(
      MAX_MESSAGE_BYTES,
      (line) => this.receive(line),
      () => this.violate(`a message larger than ${MAX_MESSAGE_BYTES / 1024 / 1024} MiB`),
    );
    child.stdout?.on('data', (chunk: Buffer) => splitter.push(chunk));
    child.stdout?.on('error', (error) => this.lose(`its stdout failed: ${error.message}`));
    child.stdin?.on('error', (error) => this.lose(`its stdin failed: ${error.message}`));
  }

  static start(options: StdioOptions): StdioTransport {
    const [file, ...args] = options.command;
    if (file === undefined) throw new Error('the server command is empty');
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      // In a group of its own, so an interrupt in the terminal does not reach it and the exit
      // handler can kill everything it started.
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return new StdioTransport(child);
  }

  async request(method: string, params: unknown, options: RequestOptions): Promise<McpResponse> {
    if (this.lost !== null) throw new McpRequestError('unavailable', this.lost);
    const gaveUp = unsent(options);
    if (gaveUp !== null) throw gaveUp;
    this.lastId += 1;
    const id = this.lastId;
    const deadline = requestSignal(options);
    const response = new Promise<McpResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    const onAbort = (): void => {
      const pending = this.pending.get(id);
      if (pending === undefined) return;
      this.pending.delete(id);
      if (options.cancellable && this.lost === null) {
        this.send({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: {
            requestId: id,
            reason: deadline.timedOut() ? 'timeout' : 'cancelled by the user',
          },
        });
      }
      pending.reject(abortFailure(deadline.timedOut(), options.timeoutMs));
    };
    deadline.signal.addEventListener('abort', onAbort, { once: true });
    this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    try {
      return await response;
    } finally {
      deadline.signal.removeEventListener('abort', onAbort);
      deadline.dispose();
    }
  }

  async notify(method: string, params: unknown): Promise<void> {
    if (this.lost !== null) throw new McpRequestError('unavailable', this.lost);
    this.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  setProtocolVersion(): void {
    // The stdio transport names the revision only in the handshake.
  }

  failure(): string | null {
    return this.lost;
  }

  diagnostics(): string {
    return this.stderr.text().trim();
  }

  // Closes stdin, which asks the server to exit; then the group is sent SIGTERM, and SIGKILL, each
  // after a grace period.
  async close(): Promise<void> {
    this.closing = true;
    this.lose('the server was closed');
    if (this.exited) return;
    this.child.stdin?.end();
    if (await this.exitedWithin(KILL_GRACE_MS)) return;
    const pid = this.child.pid;
    if (pid === undefined) return;
    signalGroup(pid, 'SIGTERM');
    if (await this.exitedWithin(KILL_GRACE_MS)) return;
    signalGroup(pid, 'SIGKILL');
    if (!(await this.exitedWithin(KILL_GRACE_MS))) {
      throw new Error(`its process ${pid} did not exit after SIGKILL`);
    }
  }

  private exitedWithin(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      void this.exit.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private send(message: Record<string, unknown>): void {
    if (this.lost !== null) return;
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string): void {
    if (this.lost !== null) return;
    const message = parseMessage(line);
    switch (message.kind) {
      case 'invalid':
        this.violate(message.problem);
        return;
      case 'request':
        this.send(replyTo(message.id, message.method));
        return;
      case 'notification':
        return;
      case 'response': {
        const id = message.id;
        if (typeof id !== 'number' || id < 1 || id > this.lastId) {
          this.violate(`a response to request ${shown(String(id))}, which was never sent`);
          return;
        }
        // A response to a request already given up, as one cancelled, is dropped.
        const pending = this.pending.get(id);
        if (pending === undefined) return;
        this.pending.delete(id);
        pending.resolve(message.response);
        return;
      }
    }
  }

  // A message that breaks the protocol: the server is stopped and every pending call fails.
  private violate(problem: string): void {
    this.lose(`the server broke the protocol: ${problem}`);
    const pid = this.child.pid;
    if (pid !== undefined && !this.exited) signalGroup(pid, 'SIGKILL');
  }

  // The server can carry no more requests. The calls waiting for a response may have been acted
  // on, unless the server never started or the session is closing.
  private lose(reason: string, neverStarted = false): void {
    if (this.lost !== null) return;
    this.lost = reason;
    const failure = this.closing || neverStarted ? 'unavailable' : 'result_lost';
    for (const pending of this.pending.values()) {
      pending.reject(new McpRequestError(failure, reason));
    }
    this.pending.clear();
  }
}
