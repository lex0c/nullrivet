import { createConnection } from 'node:net';
import { errorMessage } from '../errors.ts';
import type { AdminAnswer, PendingView, StatusView } from './engine.ts';
import { type AdminCommand, REQUEST_ID, type RequestAnswer } from './protocol.ts';

// The administrators' side of the broker: one command a connection to the administration socket,
// whose answer is printed for a person, or as the broker wrote it with --json.

// An approval waits for the operations before it and for its adapter.
const ANSWER_MS = 60_000;
// The longest answer read: the pending requests of a day at the most the policy allows.
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;

export interface AdminIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

// Sends `command` and reads the one line of its answer.
export const sendCommand = (
  socket: string,
  command: { v: 1; command: AdminCommand; id?: string },
): Promise<string> =>
  new Promise((resolve, reject) => {
    const connection = createConnection(socket);
    const chunks: Buffer[] = [];
    let bytes = 0;
    const timer = setTimeout(() => {
      connection.destroy();
      reject(new Error(`the broker did not answer in ${ANSWER_MS / 1000} seconds`));
    }, ANSWER_MS);
    connection.on('connect', () => connection.end(`${JSON.stringify(command)}\n`));
    connection.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_ANSWER_BYTES) {
        connection.destroy();
        reject(new Error(`the answer is longer than ${MAX_ANSWER_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    connection.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    connection.on('close', () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.endsWith('\n')) {
        reject(new Error('the broker closed the connection without an answer'));
        return;
      }
      resolve(text.slice(0, -1));
    });
  });

const describeRequest = (request: RequestAnswer): string => {
  switch (request.state) {
    case 'applied':
      return `${request.id}: carried out, until ${request.endsAt}`;
    case 'unknown':
      return `${request.id}: approved, its outcome not known; it counts as in force until ${request.endsAt}`;
    case 'failed':
      return `${request.id}: approved, and the adapter failed to carry it out`;
    default:
      return `${request.id}: ${request.state}`;
  }
};

const describeStatus = (status: StatusView): string =>
  [
    `stopped: ${status.stopped ? 'yes; resume to take requests again' : 'no'}`,
    ...(status.stopProblem === null
      ? []
      : [`the stop holds in this run only: ${status.stopProblem}`]),
    ...(status.clock === null
      ? []
      : [`takes no request: ${status.clock}; restart the broker once the system clock is right`]),
    ...(status.problem === null
      ? []
      : [
          `takes no request: ${status.problem}; read the journal before anything else`,
          'the counts below are of the entries before the break, which may not be what happened',
        ]),
    `adapter: ${status.adapter}${status.adapter === 'dry-run' ? ' (no response changes the host)' : ''}`,
    `pending: ${status.pending}`,
    `in force: ${status.active}`,
    `requests in the last hour: ${status.lastHour}`,
  ].join('\n');

const describePending = (pending: PendingView[]): string =>
  pending.length === 0
    ? 'no request waits for a decision'
    : pending
        .map((request) =>
          [
            `${request.id}  ${request.action} ${request.address} for ${request.seconds} seconds`,
            `  asked by ${request.client} at ${request.requestedAt}: rule ${request.rule}, session ${request.session}, finding ${request.finding}`,
            `  evidence: ${request.issuer}, detection ${request.detection}, ${request.severity}, observed at ${request.observedAt}`,
            `  may be approved until ${request.expiresAt}`,
            // The model read material anyone may have written: its reason is its own claim.
            `  the model's reason, not checked: ${request.rationale}`,
          ].join('\n'),
        )
        .join('\n\n');

const USAGE = [
  'usage: nullrivet-response serve [--policy <path>] [--state <dir>] [--client-socket <path>] [--admin-socket <path>]',
  '       nullrivet-response <status|pending|approve <id>|deny <id>|stop|resume> [--socket <path>] [--json]',
].join('\n');

// Runs an administrator's command and returns the exit code: 0 when the broker did it, 1 when it
// refused it, could not be reached, or approved a response it did not carry out, 2 when the
// command is not one.
export const runAdmin = async (
  args: string[],
  defaultSocket: string,
  io: AdminIo,
): Promise<number> => {
  let socket = defaultSocket;
  let json = false;
  const words: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === '--json') json = true;
    else if (arg === '--socket' && args[index + 1] !== undefined) {
      socket = args[index + 1] as string;
      index += 1;
    } else words.push(arg);
  }
  const [command, id, extra] = words;
  const named = command === 'approve' || command === 'deny';
  const known = ['status', 'pending', 'approve', 'deny', 'stop', 'resume'].includes(command ?? '');
  if (!known || extra !== undefined || named !== (id !== undefined)) {
    io.err(`${USAGE}\n`);
    return 2;
  }
  if (named && !REQUEST_ID.test(id as string)) {
    io.err(`error: ${id} is not the id of a request, a UUID as \`pending\` lists it\n`);
    return 2;
  }
  let line: string;
  try {
    line = await sendCommand(socket, {
      v: 1,
      command: command as AdminCommand,
      ...(named ? { id: id as string } : {}),
    });
  } catch (error) {
    io.err(`error: the broker at ${socket} cannot be reached: ${errorMessage(error)}\n`);
    return 1;
  }
  let answer: AdminAnswer;
  try {
    answer = JSON.parse(line) as AdminAnswer;
  } catch {
    io.err('error: the broker answered with a line that is not JSON\n');
    return 1;
  }
  // An approval the broker took whose response was not carried out, as one the adapter failed or
  // whose outcome is not known, is not done: a script must not read it as a block in force.
  const done = answer.ok && (command !== 'approve' || answer.request?.state === 'applied');
  if (json) {
    io.out(`${line}\n`);
    return done ? 0 : 1;
  }
  if (!answer.ok) {
    io.err(
      `refused${answer.refusal === undefined ? '' : ` (${answer.refusal})`}: ${answer.error}\n`,
    );
    return 1;
  }
  const text =
    answer.request !== undefined
      ? describeRequest(answer.request)
      : answer.pending !== undefined
        ? describePending(answer.pending)
        : answer.status !== undefined
          ? describeStatus(answer.status)
          : 'done';
  io.out(`${text}\n`);
  return done ? 0 : 1;
};
