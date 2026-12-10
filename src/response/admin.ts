import { createConnection } from 'node:net';
import { errorMessage } from '../errors.ts';
import { logLine } from './broker.ts';
import type {
  ActiveView,
  AdminAnswer,
  PendingView,
  ShadowPolicyView,
  ShadowView,
  StatusView,
  UnaccountedFreezeView,
  UnaccountedView,
} from './engine.ts';
import {
  ADMIN_COMMANDS,
  type AdminCommand,
  NAMING_COMMANDS,
  REQUEST_ID,
  type RequestAnswer,
} from './protocol.ts';

// The administrators' side of the broker: one command a connection to the administration socket,
// whose answer is printed for a person, or as the broker wrote it with --json.

// An approval waits for the operations before it, then reads the host of its action back, reads
// its target, carries the response out, and reads the host again on a failure: a freeze takes at
// most 155 seconds once it begins, its reading of the executor bounded at 30 seconds, the unit's
// at 5, the freeze at 90 and the reading after at 30; a block 90, each call of nft bounded at 30.
const ANSWER_MS = 180_000;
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
  const by = request.authorization === 'automatic' ? ' on the automatic policy' : '';
  switch (request.state) {
    case 'applied':
      return `${request.id}: carried out${by}, until ${request.endsAt}`;
    case 'unknown':
      return `${request.id}: approved, its outcome not known; it counts as in force until ${request.endsAt}`;
    case 'failed':
      return `${request.id}: approved, and it could not be carried out`;
    case 'reverted':
      return `${request.id}: reverted, and read back undone`;
    default:
      return `${request.id}: ${request.state}`;
  }
};

const describeStatus = (status: StatusView): string =>
  [
    `stopped: ${status.stopped ? 'yes; resume to take requests again' : 'no'}`,
    ...(status.stopProblem === null
      ? []
      : [`the stop is held by the journal alone: ${status.stopProblem}`]),
    ...(status.clock === null
      ? []
      : [`takes no request: ${status.clock}; restart the broker once the system clock is right`]),
    ...(status.problem === null
      ? []
      : [
          `takes no request: ${status.problem}; read the journal before anything else`,
          'the counts below are of the entries before the break, which may not be what happened',
        ]),
    ...(status.firewall === null ? [] : [`approves no block: ${status.firewall}`]),
    // A broker of a release before the freeze answers with no executor.
    ...(status.executor === null || status.executor === undefined
      ? []
      : [`approves no freeze: ${status.executor}`]),
    `adapter: ${status.adapter}${status.adapter === 'dry-run' ? ' (no response changes the host)' : ''}`,
    ...(status.readAt === null ? [] : [`firewall read back at ${status.readAt}`]),
    ...(status.executorReadAt === null || status.executorReadAt === undefined
      ? []
      : [`executor read back at ${status.executorReadAt}`]),
    `pending: ${status.pending}`,
    `in force: ${status.active}`,
    `requests in the last hour: ${status.lastHour}`,
    ...describeAutomatic(status.automatic),
  ].join('\n');

// A broker of a release before the automatic mode, still running after an upgrade until its
// restart, answers with none of its fields.
const describeAutomatic = (automatic: StatusView['automatic'] | undefined): string[] => {
  if (automatic === undefined) return [];
  const modes = Object.entries(automatic.modes);
  if (!modes.some(([, mode]) => mode !== 'approval')) return [];
  return [
    `modes: ${modes.map(([action, mode]) => `${action} ${mode}`).join(', ')}`,
    automatic.tripped === null
      ? 'automatic approvals: armed'
      : `automatic approvals: suspended (${automatic.tripped}); rearm once the cause is understood`,
    `approved automatically in the last hour: ${automatic.lastHour}, in force: ${automatic.active}`,
    ...Object.entries(automatic.failuresInARow)
      .filter(([, failures]) => failures > 0)
      .map(([action, failures]) => `automatic responses of ${action} failed in a row: ${failures}`),
  ];
};

// A broker of a release before the shadow of freezes names no action, its shadow being of blocks,
// and holds the shadow's trip in the view's `tripped` alone.
const describeShadowPolicy = (
  policy: Omit<ShadowPolicyView, 'action' | 'tripped'> & Partial<ShadowPolicyView>,
): string[] => [
  `policy ${policy.policyHash} of ${policy.action ?? 'firewall.block_ip'}${policy.current ? ', in force' : ''}: ${policy.first === null ? 'no request evaluated' : `requests evaluated from ${policy.first} to ${policy.last}`}`,
  ...(policy.tripped === null || policy.tripped === undefined
    ? []
    : [`  its breaker would hold: ${policy.tripped}`]),
  `  agreed with the administrators: ${policy.agreed}`,
  `  eligible, and denied: ${policy.eligibleDenied}`,
  `  declined, and approved: ${policy.declinedApproved}`,
  `  lapsed undecided: ${policy.lapsed}`,
  `  still pending, not shown: ${policy.pending}`,
  ...policy.divergent.map(
    (request) =>
      `    ${request.id}  ${'unit' in request ? request.unit : request.address}, ${request.issuer} ${request.detection}: ${request.eligible ? 'eligible' : `declined (${request.reason})`}, ${request.decision}${request.by === null ? '' : ` by ${request.by}`}`,
  ),
];

const describeShadow = (shadow: ShadowView): string =>
  [
    ...(shadow.tripped === null ? [] : [`the breaker holds every shadow: ${shadow.tripped}`]),
    ...(shadow.policies.length === 0
      ? ['no action has a shadow in the policy in force, and none was evaluated in one']
      : shadow.policies.flatMap(describeShadowPolicy)),
  ].join('\n');

const describePending = (pending: PendingView[]): string =>
  pending.length === 0
    ? 'no request waits for a decision'
    : pending
        .map((request) =>
          [
            `${request.id}  ${request.action} ${request.action === 'systemd.freeze_unit' ? request.unit : request.address} for ${request.seconds} seconds`,
            `  asked by ${request.client} at ${request.requestedAt}: rule ${request.rule}, session ${request.session}, finding ${request.finding}`,
            `  evidence: ${request.issuer}, detection ${request.detection}, ${request.severity}, observed at ${request.observedAt}`,
            ...(request.action === 'systemd.freeze_unit' ? describeFreeze(request) : []),
            `  may be approved until ${request.expiresAt}`,
            ...(request.declined === undefined
              ? []
              : [`  the automatic policy declined it: ${request.declined}`]),
            // The model read material anyone may have written: its reason is its own claim.
            `  the model's reason, not checked: ${request.rationale}`,
          ].join('\n'),
        )
        .join('\n\n');

// The process a freeze rests on and its unit as systemd shows it now. The executable's path is the
// process's, which whoever started it chose: it is written as the broker's log writes what a
// client sent.
const describeFreeze = (request: PendingView & { action: 'systemd.freeze_unit' }): string[] => {
  const { process, eligibility } = request;
  const unit = eligibility.properties;
  return [
    `  process: pid ${process.pid}, uid ${process.uid}, executable ${logLine(process.exe)}`,
    `  unit: ${unit === undefined ? 'not read' : `${unit.tasks ?? 'uncounted'} tasks, Restart=${unit.restart ?? 'none, a scope'}, ${unit.activeState} (${unit.subState}), freezer ${unit.freezerState}`}`,
    eligibility.status === 'eligible'
      ? '  eligible: the unit runs the process the sensor observed, and could be thawed again'
      : `  ${eligibility.status === 'ineligible' ? 'not eligible' : 'eligibility unknown'}, an approval is refused: ${eligibility.reasons.join('; ')}`,
    '  freezes every process of the unit: the service may be unavailable until it is thawed',
  ];
};

const describeUnaccounted = (block: UnaccountedView): string =>
  `  ${block.address}${block.id === null ? '' : ` (${block.id})`}, ${block.endsIn === null ? 'with no timeout' : `${block.endsIn} seconds left`}: ${block.why}`;

// By whom a response was approved. A broker of a release before the automatic mode answers with no
// `authorization`.
const describeApproval = (response: ActiveView): string =>
  response.authorization === null || response.authorization === undefined
    ? `by ${response.approvedBy}`
    : `on the automatic policy (${response.authorization.issuer} ${response.authorization.rule})`;

const describeUnaccountedFreeze = (freeze: UnaccountedFreezeView): string =>
  `  ${freeze.unit} (${freeze.id}), until ${freeze.endsAt}: ${freeze.why}`;

// What the last reading held of a response in force.
const describeHeld = (response: ActiveView): string[] => {
  if (response.action === 'systemd.freeze_unit') {
    return [
      ...(response.held === false
        ? ['  not held frozen when the executor was last read back']
        : []),
      ...(response.held === true && response.freezer === null
        ? ["  its unit's freezer state could not be read when the executor was last read back"]
        : []),
      ...(response.freezer === null || response.freezer === 'frozen'
        ? []
        : [`  its unit was read ${response.freezer}`]),
    ];
  }
  return [
    ...(response.held === false ? ['  not in the firewall when it was last read back'] : []),
    ...(response.dropped === null
      ? []
      : [`  dropped ${response.dropped} packets when the firewall was last read back`]),
  ];
};

// A broker of a release before the freeze answers with no `freezes`, and its responses are blocks.
const describeActive = (active: {
  responses: ActiveView[];
  unaccounted: UnaccountedView[];
  readAt: string | null;
  freezes?: { unaccounted: UnaccountedFreezeView[]; readAt: string | null };
}): string =>
  [
    ...(active.responses.length === 0
      ? ['no response is in force']
      : active.responses.map((response) =>
          [
            `${response.id}  ${response.action} ${response.action === 'systemd.freeze_unit' ? response.unit : response.address} until ${response.endsAt}`,
            `  approved ${describeApproval(response)} at ${response.approvedAt}${response.state === 'unknown' ? ', its outcome not known' : ''}`,
            ...describeHeld(response),
          ].join('\n'),
        )),
    ...(active.unaccounted.length === 0
      ? []
      : [
          'blocks of the firewall no response in force accounts for:',
          ...active.unaccounted.map(describeUnaccounted),
        ]),
    ...(active.freezes === undefined || active.freezes.unaccounted.length === 0
      ? []
      : [
          'freezes of the executor no response in force accounts for:',
          ...active.freezes.unaccounted.map(describeUnaccountedFreeze),
        ]),
    active.readAt === null
      ? 'the firewall was not read back'
      : `the firewall was read back at ${active.readAt}`,
    ...(active.freezes === undefined || active.freezes.readAt === null
      ? []
      : [`the executor was read back at ${active.freezes.readAt}`]),
  ].join('\n');

const describeReconciled = (reconciled: {
  changes: string[];
  firewall: string | null;
  executor?: string | null;
}): string =>
  [
    ...(reconciled.changes.length === 0 ? ['nothing changed'] : reconciled.changes),
    ...(reconciled.firewall === null ? [] : [`approves no block: ${reconciled.firewall}`]),
    ...(reconciled.executor === null || reconciled.executor === undefined
      ? []
      : [`approves no freeze: ${reconciled.executor}`]),
  ].join('\n');

const USAGE = [
  'usage: nullrivet-response serve [--policy <path>] [--state <dir>] [--client-socket <path>] [--admin-socket <path>] [--executor-socket <path>]',
  '       nullrivet-response firewall',
  '       nullrivet-response executor [--policy <path>] [--state <dir>] [--socket <path>]',
  '       nullrivet-response <status|pending|active|approve <id>|deny <id>|revert <id>|reconcile|stop|resume|trip|rearm|shadow> [--socket <path>] [--json]',
].join('\n');

// Runs an administrator's command and returns the exit code: 0 when the broker did it, 1 when it
// refused it, could not be reached, approved a response it did not carry out, or read back a
// firewall that is not as it expects, 2 when the command is not one.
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
  const known = (ADMIN_COMMANDS as readonly string[]).includes(command ?? '');
  const named = NAMING_COMMANDS.includes(command as AdminCommand);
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
  const done =
    answer.ok &&
    (command !== 'approve' || answer.request?.state === 'applied') &&
    (command !== 'reconcile' ||
      (answer.reconciled?.firewall === null && (answer.reconciled.executor ?? null) === null));
  if (json) {
    io.out(`${line}\n`);
    return done ? 0 : 1;
  }
  if (!answer.ok) {
    io.err(
      answer.refusal === undefined
        ? `error: ${answer.error}\n`
        : `refused (${answer.refusal}): ${answer.error}\n`,
    );
    return 1;
  }
  const text =
    answer.request !== undefined
      ? describeRequest(answer.request)
      : answer.pending !== undefined
        ? describePending(answer.pending)
        : answer.active !== undefined
          ? describeActive(answer.active)
          : answer.reconciled !== undefined
            ? describeReconciled(answer.reconciled)
            : answer.shadow !== undefined
              ? describeShadow(answer.shadow)
              : answer.status !== undefined
                ? describeStatus(answer.status)
                : 'done';
  io.out(`${text}\n`);
  return done ? 0 : 1;
};
