import { createConnection } from 'node:net';
import { errorMessage } from '../../errors.ts';
import { utcTime } from '../../utc-time.ts';
import { OutcomeUnknown } from '../adapters/adapter.ts';
import { MAX_UNIT_NAME, UNIT_NAME } from '../evidence.ts';
import { REQUEST_ID } from '../protocol.ts';
import type {
  ExecutorReading,
  ExecutorRefusal,
  FreezeAnswer,
  FreezeOrder,
  FreezeView,
  ThawAnswer,
} from './executor.ts';

// The broker's side of the executor's socket: one request a connection, answered with one line,
// which is read as any input of another program is. A request whose connection could not be made
// never reached the executor. One whose connection was made may have been carried out, whatever
// became of its answer: when the answer is not read, in time or at all, its outcome is not known.

// Where the executor serves, in a directory the broker's group alone enters.
export const EXECUTOR_SOCKET = '/run/nullrivet-response/executor/executor.sock';

// The request did not reach the executor.
export class ExecutorUnreached extends Error {}

// What the executor answers a freeze, or a request it could not read.
export type FreezeOutcome =
  | FreezeAnswer
  | { state: 'refused'; refusal: 'malformed'; reasons: string[] };

export type ThawOutcome =
  | ThawAnswer
  | { state: 'refused'; refusal: 'malformed'; reasons: string[] };

export interface ExecutorClient {
  freeze(order: FreezeOrder): Promise<FreezeOutcome>;
  thaw(ids: readonly string[]): Promise<ThawOutcome>;
  clear(): Promise<ThawOutcome>;
  read(): Promise<ExecutorReading>;
}

// How long the executor has to answer. A freeze waits for the operations queued before it, then
// reads the unit and the process, asks systemd, reads them again, and thaws the unit when the
// freeze failed, each call of systemd bounded by the executor at 35 seconds. A thaw and a stop
// thaw each unit they name, and a reading reads each unit held.
export const EXECUTOR_ANSWER_MS = { freeze: 90_000, thaw: 90_000, clear: 90_000, read: 30_000 };

// A reading of 4,096 freezes, each of a unit name of 255 characters, fits.
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
// The executor's texts are bounded by the line alone: a problem or an error may list every unit of
// its policy, and a refusal every reason a unit and a process are not as a freeze needs them. Each
// text is cut to what the broker logs and shows, and the reasons past the first are counted.
const MAX_TEXT_CHARS = 1000;
const MAX_REASONS = 16;
const MAX_FREEZES = 4096;
const STATE = /^[a-z-]{1,32}$/;

const REFUSALS: Record<ExecutorRefusal | 'malformed', true> = {
  unit: true,
  seconds: true,
  ended: true,
  boot: true,
  active: true,
  limit: true,
  busy: true,
  ineligible: true,
  record: true,
  stopping: true,
  cleared: true,
  overloaded: true,
  malformed: true,
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fieldsAre = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).sort().join(',') === [...keys].sort().join(',');

// A text of the executor, cut without the half of a surrogate pair, or null when `value` is none.
const textOf = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  return value.length <= MAX_TEXT_CHARS
    ? value
    : `${value.slice(0, MAX_TEXT_CHARS - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
};

const reasonsOf = (value: unknown): string[] | null => {
  if (!Array.isArray(value)) return null;
  const reasons = value.map(textOf);
  if (reasons.some((reason) => reason === null)) return null;
  return reasons.length <= MAX_REASONS
    ? (reasons as string[])
    : [
        ...(reasons.slice(0, MAX_REASONS - 1) as string[]),
        `and ${reasons.length - MAX_REASONS + 1} reasons more`,
      ];
};

// A refusal of the executor, or null when `value` is none.
const refusalOf = (
  value: Record<string, unknown>,
): { state: 'refused'; refusal: ExecutorRefusal | 'malformed'; reasons: string[] } | null => {
  const { refusal } = value;
  if (!fieldsAre(value, ['v', 'state', 'refusal', 'reasons'])) return null;
  if (typeof refusal !== 'string' || !Object.hasOwn(REFUSALS, refusal)) return null;
  const reasons = reasonsOf(value.reasons);
  if (reasons === null) return null;
  return { state: 'refused', refusal: refusal as ExecutorRefusal | 'malformed', reasons };
};

// The executor's answer to a freeze, or null when the line is not one.
export const readFreezeAnswer = (value: unknown): FreezeOutcome | null => {
  if (!isObject(value) || value.v !== 1) return null;
  switch (value.state) {
    case 'frozen': {
      const { tasks } = value;
      const counted = tasks === null || (Number.isSafeInteger(tasks) && (tasks as number) >= 0);
      return fieldsAre(value, ['v', 'state', 'tasks']) && counted
        ? { state: 'frozen', tasks: tasks as number | null }
        : null;
    }
    case 'failed':
    case 'unknown': {
      const error = textOf(value.error);
      return fieldsAre(value, ['v', 'state', 'error']) && error !== null
        ? { state: value.state, error }
        : null;
    }
    case 'refused':
      return refusalOf(value);
    default:
      return null;
  }
};

// The executor's answer to a thaw or a stop, or null when the line is not one.
export const readThawAnswer = (value: unknown): ThawOutcome | null => {
  if (!isObject(value) || value.v !== 1) return null;
  switch (value.state) {
    case 'thawed':
      return fieldsAre(value, ['v', 'state']) ? { state: 'thawed' } : null;
    case 'failed': {
      const error = textOf(value.error);
      return fieldsAre(value, ['v', 'state', 'error']) && error !== null
        ? { state: 'failed', error }
        : null;
    }
    case 'refused': {
      const refused = refusalOf(value);
      return refused?.refusal === 'overloaded' || refused?.refusal === 'malformed'
        ? (refused as ThawOutcome)
        : null;
    }
    default:
      return null;
  }
};

const readFreezeView = (value: unknown): FreezeView | null => {
  if (!isObject(value) || !fieldsAre(value, ['id', 'unit', 'endsAt', 'state', 'freezer'])) {
    return null;
  }
  const { id, unit, state, freezer } = value;
  const endsAt = utcTime(value.endsAt);
  return typeof id === 'string' &&
    REQUEST_ID.test(id) &&
    typeof unit === 'string' &&
    unit.length <= MAX_UNIT_NAME &&
    UNIT_NAME.test(unit) &&
    endsAt !== null &&
    (state === 'frozen' || state === 'thawing') &&
    (freezer === null || (typeof freezer === 'string' && STATE.test(freezer)))
    ? { id, unit, endsAt, state, freezer }
    : null;
};

// The executor's reading of the freezes it holds, or null when the line is not one.
export const readReading = (value: unknown): ExecutorReading | null => {
  if (!isObject(value) || value.v !== 1 || value.state !== 'read') return null;
  if (!fieldsAre(value, ['v', 'state', 'freezes', 'busy', 'problem'])) return null;
  const { freezes, busy } = value;
  const problem = value.problem === null ? null : textOf(value.problem);
  if (!Array.isArray(freezes) || freezes.length > MAX_FREEZES) return null;
  if (typeof busy !== 'boolean' || (value.problem !== null && problem === null)) return null;
  const views = freezes.map(readFreezeView);
  if (views.some((view) => view === null)) return null;
  const ids = new Set(views.map((view) => (view as FreezeView).id));
  if (ids.size !== views.length) return null;
  return { freezes: views as FreezeView[], busy, problem };
};

// Sends `request` and reads the one line of its answer. Throws ExecutorUnreached when no
// connection was made, and OutcomeUnknown when one was made and no answer was read.
const exchange = (socket: string, request: object, answerMs: number): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const connection = createConnection(socket);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let connected = false;
    let settled = false;
    const done = (error: Error | null, value?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection.destroy();
      if (error === null) resolve(value);
      else reject(error);
    };
    const unknown = (why: string): void =>
      done(
        connected
          ? new OutcomeUnknown(`the executor ${why}`)
          : new ExecutorUnreached(`the executor cannot be reached: ${why}`),
      );
    const timer = setTimeout(
      () => unknown(`did not answer in ${answerMs / 1000} seconds`),
      answerMs,
    );
    connection.on('connect', () => {
      connected = true;
      connection.end(`${JSON.stringify({ v: 1, ...request })}\n`);
    });
    connection.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_ANSWER_BYTES) {
        unknown(`answered with more than ${MAX_ANSWER_BYTES} bytes`);
        return;
      }
      chunks.push(chunk);
    });
    connection.on('error', (error) => unknown(`failed: ${errorMessage(error)}`));
    connection.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.endsWith('\n') || text.indexOf('\n') !== text.length - 1) {
        unknown('closed the connection without an answer of one line');
        return;
      }
      try {
        done(null, JSON.parse(text));
      } catch {
        unknown('answered with a line that is not JSON');
      }
    });
  });

// A client of the executor at `socket`. An answer that is not one the executor writes counts as no
// answer: the request may have been carried out.
export const executorClient = (
  socket: string,
  answerMs: typeof EXECUTOR_ANSWER_MS = EXECUTOR_ANSWER_MS,
): ExecutorClient => {
  const ask = async <T>(
    request: object,
    ms: number,
    read: (value: unknown) => T | null,
  ): Promise<T> => {
    const answer = read(await exchange(socket, request, ms));
    if (answer === null)
      throw new OutcomeUnknown('the executor answered with a line it never writes');
    return answer;
  };
  return {
    freeze: (order) =>
      ask(
        {
          type: 'freeze',
          id: order.id,
          unit: order.unit,
          endsAt: new Date(order.endsAt).toISOString(),
          process: order.process,
        },
        answerMs.freeze,
        readFreezeAnswer,
      ),
    thaw: (ids) => ask({ type: 'thaw', ids }, answerMs.thaw, readThawAnswer),
    clear: () => ask({ type: 'clear' }, answerMs.clear, readThawAnswer),
    read: () => ask({ type: 'read' }, answerMs.read, readReading),
  };
};
