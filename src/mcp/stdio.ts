import { type ChildProcess, spawn } from 'node:child_process';
import { BoundedCapture } from '../context/bounded-capture.ts';
import { LineSplitter } from '../sandbox/lines.ts';
import {
  KILL_GRACE_MS,
  signalGroup,
  trackProcessGroup,
  waitForGroupExit,
} from '../tools/process.ts';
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
  unsent,
} from './client.ts';

// A stdio server: a process of the operator's choosing, started without a shell in a process
// group of its own, which the exit handler kills with the rest. One JSON-RPC message per line in
// each direction. Anything else on its stdout breaks the protocol and stops it; its stderr is kept,
// bounded, for the operator, and never reaches the model.

const STDERR_CAPTURE_BYTES = 64 * 1024;
// What may wait to be written once the server's stdin is full: more than every call in progress at
// once needs, so a server that stops reading its input is stopped instead of growing the memory of
// this process.
const MAX_UNWRITTEN_BYTES = MAX_MESSAGE_BYTES;

export interface StdioOptions {
  command: readonly string[];
  cwd: string;
  env: Record<string, string>;
}

interface Pending {
  resolve: (response: McpResponse) => void;
  reject: (error: McpRequestError) => void;
}

// A message waiting to be written; `id` when it is a request.
interface Unwritten {
  id?: number;
  line: string;
  bytes: number;
}

export class StdioTransport implements McpTransport {
  private readonly pending = new Map<number, Pending>();
  // Messages are written while stdin takes them, and wait for 'drain' once it does not, so that a
  // call given up before it is written can be withdrawn and never reach the server.
  private readonly unwritten: Unwritten[] = [];
  private unwrittenBytes = 0;
  private blocked = false;
  private readonly stderr = new BoundedCapture(STDERR_CAPTURE_BYTES);
  private lastId = 0;
  private lost: string | null = null;
  private closing = false;
  private exited = false;
  // Why the server exited, set at once: the calls still waiting fail only once its stdout is read
  // to the end, and a call made meanwhile is not written to a process that is gone.
  private exitedWith: string | null = null;
  private readonly exit: Promise<void>;
  private untrack: () => void = () => undefined;
  // Settles once the processes left in the group after the server exited are gone: true, or false
  // when some outlived SIGKILL.
  private groupEmptied: Promise<boolean> = Promise.resolve(true);

  private constructor(private readonly child: ChildProcess) {
    if (child.pid !== undefined) this.untrack = trackProcessGroup(child.pid);
    let exited = (): void => undefined;
    this.exit = new Promise((resolve) => {
      exited = resolve;
    });
    child.once('exit', (code, signal) => {
      this.exited = true;
      const reason =
        signal === null ? `the server exited with code ${code}` : `the server exited on ${signal}`;
      this.exitedWith = reason;
      // Processes the server started outlive it in its group otherwise. The group stays tracked,
      // for the exit handler to kill again, until it is seen empty.
      const pid = child.pid;
      if (pid !== undefined) {
        signalGroup(pid, 'SIGKILL');
        this.groupEmptied = waitForGroupExit(pid, KILL_GRACE_MS).then((emptied) => {
          if (emptied) this.untrack();
          return emptied;
        });
      }
      // What the server wrote before it exited may still be in its stdout, which is read before
      // the calls still waiting fail. A process outside the group can hold the pipe open, so the
      // wait is bounded.
      const stdout = child.stdout;
      if (stdout === null || stdout.readableEnded) this.lose(reason);
      else {
        const timer = setTimeout(() => this.lose(reason), KILL_GRACE_MS);
        stdout.once('end', () => {
          clearTimeout(timer);
          this.lose(reason);
        });
      }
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
    child.stdin?.on('drain', () => {
      this.blocked = false;
      this.flush();
    });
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
    const gone = this.lost ?? this.exitedWith;
    if (gone !== null) throw new McpRequestError('unavailable', gone);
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
      if (this.withdraw(id)) {
        pending.reject(
          deadline.timedOut()
            ? new McpRequestError(
                'unavailable',
                `it read none of its input for ${Math.round(options.timeoutMs / 1000)} s; the call was not sent`,
              )
            : new McpRequestError('not_sent', 'the request was cancelled before it was sent'),
        );
        return;
      }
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
    this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }, id);
    try {
      return await response;
    } finally {
      deadline.signal.removeEventListener('abort', onAbort);
      deadline.dispose();
    }
  }

  async notify(method: string, params: unknown): Promise<void> {
    const gone = this.lost ?? this.exitedWith;
    if (gone !== null) throw new McpRequestError('unavailable', gone);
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
  // after a grace period. Done once the server and every process it left in its group are gone.
  async close(): Promise<void> {
    this.closing = true;
    this.lose('the server was closed');
    await this.stopServer();
    if (!(await this.groupEmptied)) {
      throw new Error(`processes of its group ${this.child.pid} outlived SIGKILL`);
    }
  }

  private async stopServer(): Promise<void> {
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

  private send(message: Record<string, unknown>, id?: number): void {
    if (this.lost !== null) return;
    const line = `${JSON.stringify(message)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    this.unwritten.push({ ...(id === undefined ? {} : { id }), line, bytes });
    this.unwrittenBytes += bytes;
    // Queued first, so that the message refused here is counted among those never written.
    if (this.blocked && this.unwrittenBytes > MAX_UNWRITTEN_BYTES) {
      this.stop(
        `it stopped reading its input: more than ${MAX_UNWRITTEN_BYTES / 1024 / 1024} MiB waited to be written`,
      );
      return;
    }
    this.flush();
  }

  private flush(): void {
    while (!this.blocked && this.lost === null) {
      const next = this.unwritten.shift();
      if (next === undefined) return;
      this.unwrittenBytes -= next.bytes;
      if (this.child.stdin?.write(next.line) === false) this.blocked = true;
    }
  }

  // Takes a request back if it is still waiting to be written.
  private withdraw(id: number): boolean {
    const index = this.unwritten.findIndex((message) => message.id === id);
    if (index === -1) return false;
    this.unwrittenBytes -= this.unwritten[index]?.bytes ?? 0;
    this.unwritten.splice(index, 1);
    return true;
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
          this.violate(
            typeof id === 'number'
              ? `a response to request ${id}, which was never sent`
              : 'a response to a request with a text id, which was never sent',
          );
          return;
        }
        // A response to a request already given up, as one cancelled, is dropped.
        const pending = this.pending.get(id);
        if (pending === undefined) return;
        this.pending.delete(id);
        pending.resolve({ ...message.response, bytes: Buffer.byteLength(line, 'utf8') });
        return;
      }
    }
  }

  // A message that breaks the protocol: the server is stopped and every pending call fails.
  private violate(problem: string): void {
    this.stop(`the server broke the protocol: ${problem}`);
  }

  private stop(reason: string): void {
    this.lose(reason);
    const pid = this.child.pid;
    if (pid !== undefined && !this.exited) signalGroup(pid, 'SIGKILL');
  }

  // The server can carry no more requests. The calls waiting for a response may have been acted
  // on, unless they were never written, the server never started or the session is closing.
  private lose(reason: string, neverStarted = false): void {
    if (this.lost !== null) return;
    this.lost = reason;
    const unwritten = new Set(this.unwritten.map((message) => message.id));
    this.unwritten.length = 0;
    this.unwrittenBytes = 0;
    for (const [id, pending] of this.pending) {
      const failure =
        this.closing || neverStarted || unwritten.has(id) ? 'unavailable' : 'result_lost';
      pending.reject(new McpRequestError(failure, reason));
    }
    this.pending.clear();
  }
}
