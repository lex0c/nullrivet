import { createConnection } from 'node:net';
import { errorMessage } from '../errors.ts';
import {
  BROKER_REFUSALS,
  type BrokerRefusal,
  REQUEST_STATES,
  type RequestState,
} from '../response/protocol.ts';

// The daemon's side of the response broker: the requests of the rules of the approval mode, sent
// one at a time, in the order the proposals were accepted. A broker that is down, slow or full
// costs a request its answer, never the daemon its sessions: the requests wait in a queue of their
// own, each with a time to be answered in, and one the queue cannot hold is failed at once.

export interface BrokerClientLimits {
  // Requests waiting to be sent, besides the one being sent.
  maxQueued: number;
  // How long the broker has to answer a request.
  answerMs: number;
  // How long the broker has to answer a request of the automatic mode, which it answers once it
  // read the firewall, carried the response out and read it back: three calls of its adapter at
  // most, each given 30 seconds.
  automaticAnswerMs: number;
  // The wait before a request is sent again, once, after it was not answered: the broker answers a
  // request it took already with its state, so that a lost answer costs no second request.
  retryMs: number;
}

export const BROKER_CLIENT_LIMITS: BrokerClientLimits = {
  maxQueued: 64,
  answerMs: 10_000,
  automaticAnswerMs: 100_000,
  retryMs: 1_000,
};

const MAX_ANSWER_BYTES = 4096;

// What became of a request: the broker's answer, or why there is none.
export type BrokerOutcome =
  | {
      state: Exclude<RequestState, 'refused'>;
      expiresAt?: string;
      endsAt?: string;
      // Of a response ended in a state that may leave it in force: whether the broker read it back
      // undone, its block removed or its unit thawed.
      removed?: boolean;
      // Of a response the broker approved on its automatic policy, with no administrator.
      authorization?: 'automatic';
    }
  | { state: 'refused'; refusal: BrokerRefusal }
  | { error: string };

interface Queued {
  id: string;
  line: string;
  answerMs: number;
  settle: (outcome: BrokerOutcome) => void;
  settled: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The broker's answer to the request `id`, as read from its line.
export const readAnswer = (text: string, id: string): BrokerOutcome => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: 'the broker answered with a line that is not JSON' };
  }
  if (!isObject(value) || value.v !== 1 || value.id !== id) {
    return { error: 'the broker answered with a line that is not the answer to the request' };
  }
  const { state, refusal, expiresAt, endsAt, removed, authorization } = value;
  if (state === 'refused') {
    return BROKER_REFUSALS.includes(refusal as BrokerRefusal)
      ? { state, refusal: refusal as BrokerRefusal }
      : { error: 'the broker refused the request without a reason it names' };
  }
  if (!REQUEST_STATES.includes(state as RequestState)) {
    return { error: 'the broker answered with a state it does not name' };
  }
  return {
    state: state as Exclude<RequestState, 'refused'>,
    ...(typeof expiresAt === 'string' ? { expiresAt } : {}),
    ...(typeof endsAt === 'string' ? { endsAt } : {}),
    ...(typeof removed === 'boolean' ? { removed } : {}),
    ...(authorization === 'automatic' ? { authorization } : {}),
  };
};

// Sends `line` to the socket and reads the one line of its answer.
const exchange = (socket: string, line: string, answerMs: number): Promise<string> =>
  new Promise((resolve, reject) => {
    const connection = createConnection(socket);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const done = (error: Error | null, text?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection.destroy();
      if (error === null) resolve(text as string);
      else reject(error);
    };
    const timer = setTimeout(
      () => done(new Error(`the broker did not answer in ${answerMs / 1000} seconds`)),
      answerMs,
    );
    connection.on('connect', () => connection.end(`${line}\n`));
    connection.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_ANSWER_BYTES) {
        done(new Error(`the broker answered with more than ${MAX_ANSWER_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const end = text.indexOf('\n');
      if (end !== -1) done(null, text.slice(0, end));
    });
    connection.on('error', (error) => done(error));
    connection.on('close', () =>
      done(new Error('the broker closed the connection without an answer')),
    );
  });

export class BrokerClient {
  private readonly queue: Queued[] = [];
  private sending: Promise<void> | null = null;
  private inFlight: Queued | null = null;
  private stopping = false;
  private readonly limits: BrokerClientLimits;
  private readonly counts = { sent: 0, answered: 0, failed: 0 };

  constructor(
    private readonly socket: string,
    limits: Partial<BrokerClientLimits> = {},
  ) {
    this.limits = { ...BROKER_CLIENT_LIMITS, ...limits };
  }

  // Queues the request `request`, whose id is `id`; `settle` is called once with its outcome.
  submit(
    id: string,
    request: Record<string, unknown>,
    settle: (outcome: BrokerOutcome) => void,
  ): void {
    const queued: Queued = {
      id,
      line: JSON.stringify(request),
      answerMs: request.mode === 'automatic' ? this.limits.automaticAnswerMs : this.limits.answerMs,
      settle,
      settled: false,
    };
    if (this.stopping) {
      this.finish(queued, { error: 'the daemon is stopping' });
      return;
    }
    if (this.queue.length >= this.limits.maxQueued) {
      this.finish(queued, {
        error: `${this.limits.maxQueued} requests wait for the broker already`,
      });
      return;
    }
    this.queue.push(queued);
    this.sending ??= this.sendAll();
  }

  // Settles a request once: one the daemon gave up on while it stopped is not settled again by an
  // answer that comes later.
  private finish(queued: Queued, outcome: BrokerOutcome): void {
    if (queued.settled) return;
    queued.settled = true;
    if ('error' in outcome) this.counts.failed += 1;
    else this.counts.answered += 1;
    queued.settle(outcome);
  }

  private async sendAll(): Promise<void> {
    for (let next = this.queue.shift(); next !== undefined; next = this.queue.shift()) {
      this.inFlight = next;
      this.finish(next, await this.send(next));
      this.inFlight = null;
    }
    this.sending = null;
  }

  private async send(queued: Queued): Promise<BrokerOutcome> {
    this.counts.sent += 1;
    let last = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) {
        if (this.stopping) break;
        await new Promise((resolve) => setTimeout(resolve, this.limits.retryMs));
      }
      try {
        return readAnswer(await exchange(this.socket, queued.line, queued.answerMs), queued.id);
      } catch (error) {
        last = errorMessage(error);
      }
    }
    return { error: `the broker at ${this.socket} cannot be reached: ${last}` };
  }

  // Asks the broker for the state of a request it took, by its id alone: a question the broker
  // never takes as a request. Not queued: the daemon follows the requests it asked one at a time,
  // and a broker that does not answer costs one of them a round.
  async check(id: string): Promise<BrokerOutcome> {
    if (this.stopping) return { error: 'the daemon is stopping' };
    try {
      return readAnswer(
        await exchange(
          this.socket,
          JSON.stringify({ v: 1, type: 'state', id }),
          this.limits.answerMs,
        ),
        id,
      );
    } catch (error) {
      return { error: `the broker at ${this.socket} cannot be reached: ${errorMessage(error)}` };
    }
  }

  // Takes no more requests, and waits for those queued for `ms` at most: the ones still waiting
  // then are failed, so that each has its record before the daemon's records end.
  async drain(ms: number): Promise<void> {
    this.stopping = true;
    if (this.sending !== null) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.sending,
        new Promise((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
      clearTimeout(timer);
    }
    if (this.inFlight !== null) {
      this.finish(this.inFlight, { error: 'the daemon stopped before the broker answered' });
    }
    for (const queued of this.queue.splice(0)) {
      this.finish(queued, { error: 'the daemon stopped before the request was sent' });
    }
  }

  stats(): { queued: number; sent: number; answered: number; failed: number } {
    return { queued: this.queue.length, ...this.counts };
  }
}
