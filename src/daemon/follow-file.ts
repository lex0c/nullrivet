import { closeSync } from 'node:fs';
import { errorMessage } from '../errors.ts';
import {
  ATTESTED_NAME,
  BOOT_ID,
  INVOCATION_ID,
  isU64,
  MAX_PID,
  RULE_NAME,
  SOURCE,
  TOKEN,
} from '../response/evidence.ts';
import { type RequestState, readRequestFields } from '../response/protocol.ts';
import { FINDING_SEVERITIES } from '../tools/report-finding.ts';
import { utcTime } from '../utc-time.ts';
import {
  changedAt,
  type KeptWriter,
  keepAside,
  keptWriter,
  lockKeptFile,
  readKeptFile,
  replaceKeptFile,
} from './kept-file.ts';
import {
  type AskedRequest,
  ENDED_STATES,
  FOLLOWED_STATES,
  type FollowedRequest,
  MAX_FOLLOWED,
  REMOVED_STATES,
} from './response.ts';

// The follow file: the requests the daemon asked the response broker for whose later states it may
// still record, written before each is sent and at each state it records, and read when the daemon
// starts, so that a restart goes on following them. It holds the fields their records repeat, never
// an attestation or its signature.

// Past this, the file is not one the daemon wrote: it follows MAX_FOLLOWED requests at most.
const MAX_FILE_BYTES = 4 * 1024 * 1024;

const FIELDS = [
  'id',
  'session',
  'rule',
  'action',
  'address',
  'unit',
  'seconds',
  'finding',
  'evidence',
  'rationale',
  'lastState',
  'recorded',
  'until',
];
const EVIDENCE_FIELDS = ['issuer', 'sensor', 'rule', 'source', 'severity', 'observedAt', 'keyId'];
// Of each action, the fields its evidence names besides: the flow of a block, the process of a
// freeze.
const TARGET_EVIDENCE = { 'firewall.block_ip': 'flow', 'systemd.freeze_unit': 'process' } as const;
const PROCESS_FIELDS = [
  'bootId',
  'pid',
  'starttime',
  'startedAt',
  'uid',
  'exe',
  'exeIno',
  'exeCtime',
  'invocationId',
  'cgroupId',
];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The process of a freeze's evidence, as the stage writes it from the attestation.
const isProcess = (value: unknown): boolean => {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== PROCESS_FIELDS.length || keys.some((key) => !PROCESS_FIELDS.includes(key))) {
    return false;
  }
  const { bootId, pid, uid, exe, invocationId } = value;
  return (
    typeof bootId === 'string' &&
    BOOT_ID.test(bootId) &&
    Number.isInteger(pid) &&
    (pid as number) >= 1 &&
    (pid as number) <= MAX_PID &&
    Number.isInteger(uid) &&
    (uid as number) >= 0 &&
    (uid as number) <= 4_294_967_294 &&
    typeof exe === 'string' &&
    exe.startsWith('/') &&
    exe.length <= 1024 &&
    !/\p{Cc}/u.test(exe) &&
    typeof invocationId === 'string' &&
    INVOCATION_ID.test(invocationId) &&
    ['starttime', 'startedAt', 'exeIno', 'exeCtime', 'cgroupId'].every((key) => isU64(value[key]))
  );
};

// The evidence a record of `action` names, as the stage writes it, or null.
const evidenceOf = (
  value: unknown,
  action: keyof typeof TARGET_EVIDENCE,
): AskedRequest['evidence'] | null => {
  const own = TARGET_EVIDENCE[action];
  if (
    !isObject(value) ||
    Object.keys(value).some((key) => key !== own && !EVIDENCE_FIELDS.includes(key))
  ) {
    return null;
  }
  const { issuer, sensor, rule, source, severity, observedAt, keyId } = value;
  const valid =
    typeof issuer === 'string' &&
    ATTESTED_NAME.test(issuer) &&
    typeof source === 'string' &&
    SOURCE.test(source) &&
    typeof sensor === 'string' &&
    TOKEN.test(sensor) &&
    typeof rule === 'string' &&
    (own === 'flow' ? TOKEN : RULE_NAME).test(rule) &&
    (own === 'flow'
      ? typeof value.flow === 'string' && TOKEN.test(value.flow)
      : isProcess(value.process)) &&
    (FINDING_SEVERITIES as readonly unknown[]).includes(severity) &&
    utcTime(observedAt) !== null &&
    (keyId === undefined || (typeof keyId === 'string' && TOKEN.test(keyId)));
  return valid ? (value as AskedRequest['evidence']) : null;
};

// A request of the file, or why it is not one.
const entryOf = (value: unknown): FollowedRequest | string => {
  if (!isObject(value)) return 'is not an object';
  const unknown = Object.keys(value).find((key) => !FIELDS.includes(key));
  if (unknown !== undefined) return `has a field ${JSON.stringify(unknown)} the file never holds`;
  const fields = readRequestFields(value);
  if (!fields.ok) return `is not a request as the daemon sends one: ${fields.error}`;
  if (fields.value.action === 'firewall.block_ip' && fields.value.address !== value.address) {
    return 'has an address not written as the daemon writes one';
  }
  const evidence =
    value.evidence === undefined ? undefined : evidenceOf(value.evidence, fields.value.action);
  if (evidence === null) return 'has evidence not as a record names it';
  const { lastState, recorded } = value;
  const states = [...FOLLOWED_STATES, ...REMOVED_STATES, ...ENDED_STATES];
  if (lastState !== null && !states.includes(lastState as RequestState)) {
    return `has a lastState that is not one of ${states.join(', ')}, or null`;
  }
  if (typeof recorded !== 'boolean') return 'has a recorded that is not true or false';
  const until = utcTime(value.until);
  if (until === null) return 'has an until that is not a UTC time';
  const { id, session, rule, seconds, finding, rationale } = fields.value;
  return {
    request: {
      id,
      session,
      rule,
      ...(fields.value.action === 'systemd.freeze_unit'
        ? { action: fields.value.action, unit: fields.value.unit }
        : { action: fields.value.action, address: fields.value.address }),
      seconds,
      finding,
      ...(evidence === undefined ? {} : { evidence }),
      rationale,
    } as AskedRequest,
    state: lastState as RequestState | null,
    recorded,
    until,
  };
};

// The requests of a follow file's text, or why it is not one, said of the file.
const requestsOf = (text: string): FollowedRequest[] | string => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'is not JSON';
  }
  if (!isObject(value) || Object.keys(value).length !== 2 || value.v !== 1) {
    return 'is not a follow file of version 1';
  }
  if (!Array.isArray(value.requests) || value.requests.length > MAX_FOLLOWED) {
    return `does not list ${MAX_FOLLOWED} requests at most`;
  }
  const requests: FollowedRequest[] = [];
  const ids = new Set<string>();
  for (const [index, item] of value.requests.entries()) {
    const entry = entryOf(item);
    if (typeof entry === 'string') return `has a request, requests[${index}], that ${entry}`;
    if (ids.has(entry.request.id)) {
      return `has a request, requests[${index}], whose id another request has`;
    }
    ids.add(entry.request.id);
    requests.push(entry);
  }
  return requests;
};

// The requests of the follow file: none when there is no file. A file that is there but is not one
// the daemon could have written is told by why, said of the file.
export const readFollowFile = async (
  path: string,
): Promise<{ requests: FollowedRequest[] } | { error: string; changedAt: number }> => {
  const read = await readKeptFile(path, MAX_FILE_BYTES);
  if ('error' in read) return read;
  if (read.text === null) return { requests: [] };
  const requests = requestsOf(read.text);
  return typeof requests === 'string' ? changedAt(path, requests) : { requests };
};

// Replaces the follow file whole, as every kept file is.
export const writeFollowFile = (
  path: string,
  requests: readonly FollowedRequest[],
): Promise<void> =>
  replaceKeptFile(
    path,
    `${JSON.stringify({
      v: 1,
      requests: requests.map(({ request, state, recorded, until }) => ({
        ...request,
        lastState: state,
        recorded,
        until: new Date(until).toISOString(),
      })),
    })}\n`,
  );

export interface KeptFollow extends KeptWriter {
  // The requests a previous run followed.
  restored: readonly FollowedRequest[];
  // Writes these requests in place of those the file holds, and resolves once they are written:
  // null, or why they could not be.
  keep: (requests: readonly FollowedRequest[]) => Promise<string | null>;
}

export interface KeptFollowDeps {
  // Told of a problem once, until a write succeeds again.
  tell: (problem: string) => void;
  wall?: () => number;
  write?: typeof writeFollowFile;
  writeMs?: number;
}

// The follow file at `path`, of which the daemon takes the lock. A file there that is not one the
// daemon could have written, as one changed by hand, is kept aside by a second link, told, and an
// empty one written in its place: the requests it held are not followed, and their later states
// are not recorded. Throws when the lock is held, or such a file cannot be kept aside.
export const keptFollow = async (path: string, deps: KeptFollowDeps): Promise<KeptFollow> => {
  const wall = deps.wall ?? Date.now;
  const write = deps.write ?? writeFollowFile;
  const lock = lockKeptFile(path, `another daemon keeps the requests it follows in ${path}`);
  const read = await readFollowFile(path);
  let aside: string | null = null;
  if ('error' in read) {
    try {
      aside = await keepAside(path, wall());
    } catch (error) {
      closeSync(lock);
      throw new Error(
        `the follow file ${path} ${read.error}, and cannot be kept aside: ${errorMessage(error)}`,
      );
    }
  }
  const restored = 'error' in read ? [] : read.requests;
  let latest: readonly FollowedRequest[] = restored;
  const writer = keptWriter({
    what: `the follow file ${path}`,
    lock,
    write: () => write(path, latest),
    tell: deps.tell,
    ...(deps.writeMs === undefined ? {} : { writeMs: deps.writeMs }),
  });
  if ('error' in read) {
    deps.tell(
      `the follow file ${path} ${read.error}; it was kept as ${aside}, and the requests it held are not followed: their later states are not recorded`,
    );
    await writer.persist();
  }
  return {
    restored,
    keep: (requests) => {
      latest = requests;
      return writer.persist();
    },
    ...writer,
  };
};
