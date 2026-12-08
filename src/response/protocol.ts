import { NOT_ONE_LINE } from '../tools/report-finding.ts';
import {
  isResponseAction,
  MAX_RESPONSE_SECONDS,
  MIN_RESPONSE_SECONDS,
  type ResponseAction,
} from './actions.ts';
import { parseAddress } from './address.ts';
import { type Result, readSignedAttestation, type SignedAttestation, TOKEN } from './evidence.ts';

// The protocol of the response broker's two sockets: a connection writes one JSON line, a request
// on the clients' socket or a command on the administrators', reads the one line of its answer,
// and ends. Every field is checked, and one the protocol does not name is refused.

export const MAX_MESSAGE_BYTES = 16 * 1024;

// A request's id, which the client makes: a random UUID, which the broker takes once. A request
// sent again with the same id is answered with its state; one with the same id and anything else
// is refused.
export const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RULE_ID = /^[a-z0-9-]{1,64}$/;
export const MAX_RATIONALE_CHARS = 200;

// A response a client asks for: the proposal of one of its sessions, and the attestation, as its
// producer wrote it, of the observation the proposal rests on.
export interface BrokerRequest {
  id: string;
  action: ResponseAction;
  // As parseAddress writes it.
  address: string;
  seconds: number;
  // The rule and the session of the client that made the proposal, and the session's finding it
  // rests on: for an administrator to find them in the client's records.
  rule: string;
  session: string;
  finding: number;
  // The model's reason, text of a model that read material anyone may have written: shown to the
  // administrator as such, and never a reason to approve on its own.
  rationale: string;
  evidence: SignedAttestation;
  // The most the client lets the broker decide on its own: `automatic` when the client's rule
  // allows a response approved on the broker's automatic policy. Absent, as `approval`, every
  // response waits for an administrator. It never widens what the broker's policy allows.
  mode?: 'automatic';
}

const REQUEST_FIELDS = [
  'v',
  'type',
  'id',
  'action',
  'address',
  'seconds',
  'rule',
  'session',
  'finding',
  'rationale',
  'evidence',
  'mode',
];

const refused = (error: string): { ok: false; error: string } => ({ ok: false, error });

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The fields of a request but its evidence, or which one fails: the address as parseAddress writes
// it.
export const readRequestFields = (
  value: Record<string, unknown>,
): Result<Omit<BrokerRequest, 'evidence'>> => {
  const { id, action, address, seconds, rule, session, finding, rationale } = value;
  if (typeof id !== 'string' || !REQUEST_ID.test(id)) return refused('id must be a random UUID');
  if (!isResponseAction(action)) return refused('action is not one the broker knows');
  const parsed = parseAddress(address);
  if (!parsed.ok) return refused(`address ${parsed.error}`);
  if (
    typeof seconds !== 'number' ||
    !Number.isInteger(seconds) ||
    seconds < MIN_RESPONSE_SECONDS ||
    seconds > MAX_RESPONSE_SECONDS
  ) {
    return refused(
      `seconds must be an integer from ${MIN_RESPONSE_SECONDS} to ${MAX_RESPONSE_SECONDS}`,
    );
  }
  if (typeof rule !== 'string' || !RULE_ID.test(rule)) return refused('rule must be a rule id');
  if (typeof session !== 'string' || !TOKEN.test(session)) {
    return refused('session must be a session id');
  }
  if (typeof finding !== 'number' || !Number.isInteger(finding) || finding < 1 || finding > 1000) {
    return refused('finding must be the number of a finding of the session');
  }
  if (
    typeof rationale !== 'string' ||
    rationale.trim() === '' ||
    rationale.length > MAX_RATIONALE_CHARS ||
    NOT_ONE_LINE.test(rationale)
  ) {
    return refused(`rationale must be one line of 1 to ${MAX_RATIONALE_CHARS} characters`);
  }
  return {
    ok: true,
    value: { id, action, address: parsed.value, seconds, rule, session, finding, rationale },
  };
};

// Reads a request, or says which field fails. The address is written as parseAddress writes it,
// so that two writings of one address are one request.
export const readRequest = (value: unknown): Result<BrokerRequest> => {
  if (!isObject(value)) return refused('a request must be an object');
  const unknown = Object.keys(value).find((key) => !REQUEST_FIELDS.includes(key));
  if (unknown !== undefined) return refused(`unknown field ${JSON.stringify(unknown)}`);
  if (value.v !== 1) return refused('v must be 1');
  if (value.type !== 'request') return refused('type must be "request"');
  const fields = readRequestFields(value);
  if (!fields.ok) return fields;
  const evidence = readSignedAttestation(value.evidence);
  if (!evidence.ok) return refused(`evidence: ${evidence.error}`);
  if (value.mode !== undefined && value.mode !== 'approval' && value.mode !== 'automatic') {
    return refused('mode must be "approval" or "automatic"');
  }
  return {
    ok: true,
    value: {
      ...fields.value,
      evidence: evidence.value.signed,
      ...(value.mode === 'automatic' ? { mode: 'automatic' as const } : {}),
    },
  };
};

// A client's question of what became of a request it made, by its id: the broker answers it with
// the request's state, and never takes it as a request, so that a broker on a new journal does not
// take a request asked again in its place.
export const readStateQuery = (value: unknown): Result<{ id: string }> => {
  if (!isObject(value)) return refused('a question must be an object');
  const unknown = Object.keys(value).find((key) => !['v', 'type', 'id'].includes(key));
  if (unknown !== undefined) return refused(`unknown field ${JSON.stringify(unknown)}`);
  if (value.v !== 1) return refused('v must be 1');
  if (value.type !== 'state') return refused('type must be "state"');
  if (typeof value.id !== 'string' || !REQUEST_ID.test(value.id)) {
    return refused('id must be the id of a request');
  }
  return { ok: true, value: { id: value.id } };
};

// Whether two requests ask for the same response on the same evidence.
export const sameRequest = (a: BrokerRequest, b: BrokerRequest): boolean =>
  JSON.stringify(requestFields(a)) === JSON.stringify(requestFields(b));

const requestFields = (request: BrokerRequest): unknown[] => [
  request.id,
  request.action,
  request.address,
  request.seconds,
  request.rule,
  request.session,
  request.finding,
  request.rationale,
  request.evidence.payload,
  request.evidence.keyId ?? null,
  request.evidence.signature ?? null,
  request.mode ?? 'approval',
];

// Why the broker refused a request or an approval. The first are of the request's form and the
// broker's own state, then of the evidence, then of the policy's limits.
export const BROKER_REFUSALS = [
  'malformed',
  'busy',
  'id-reused',
  'stopped',
  'journal',
  'clock',
  'firewall',
  'action',
  'seconds',
  'unsigned',
  'key',
  'signature',
  'evidence',
  'issuer',
  'source',
  'detection',
  'asset',
  'role',
  'address',
  'severity',
  'stale',
  'ahead',
  'consumed',
  'protected',
  'private',
  'active',
  'cooldown',
  'daily',
  'hourly',
  'max-active',
  'client',
  'automatic',
  'not-pending',
  'not-active',
  'not-known',
] as const;
export type BrokerRefusal = (typeof BROKER_REFUSALS)[number];

// What became of a request: waiting for an administrator, approved and being carried out, carried
// out, failed, approved without a known outcome, denied, lapsed before an administrator decided,
// or refused when it was asked. A response carried out then ends: at its end, as the firewall
// removed it; before it, ended by an administrator, `reverted`, or by the emergency stop,
// `cleared`; or before it with no decision of the broker's, `lost`, as when the firewall was
// reloaded without it.
export const REQUEST_STATES = [
  'pending',
  'approved',
  'applied',
  'failed',
  'unknown',
  'denied',
  'expired',
  'refused',
  'ended',
  'reverted',
  'cleared',
  'lost',
] as const;
export type RequestState = (typeof REQUEST_STATES)[number];

export interface RequestAnswer {
  v: 1;
  // Absent when the request named no id the broker could read.
  id?: string;
  state: RequestState;
  refusal?: BrokerRefusal;
  // Until when a pending request may be approved.
  expiresAt?: string;
  // When a response carried out ends.
  endsAt?: string;
  // Of a response reverted or cleared: whether its block was read back removed since. Its state is
  // the decision, which the broker writes before it removes the block.
  removed?: boolean;
  // Of a response the broker approved on its automatic policy, with no administrator.
  authorization?: 'automatic';
}

export const ADMIN_COMMANDS = [
  'status',
  'pending',
  'active',
  'approve',
  'deny',
  'revert',
  'reconcile',
  'stop',
  'resume',
  'trip',
  'rearm',
  'shadow',
] as const;
export type AdminCommand = (typeof ADMIN_COMMANDS)[number];

// The commands that name a request.
export const NAMING_COMMANDS: readonly AdminCommand[] = ['approve', 'deny', 'revert'];

// Reads an administrator's command: approve, deny and revert name a request.
export const readAdminCommand = (
  value: unknown,
): Result<{ command: AdminCommand; id?: string }> => {
  if (!isObject(value)) return refused('a command must be an object');
  const unknown = Object.keys(value).find((key) => !['v', 'command', 'id'].includes(key));
  if (unknown !== undefined) return refused(`unknown field ${JSON.stringify(unknown)}`);
  if (value.v !== 1) return refused('v must be 1');
  const command = value.command;
  if (!(ADMIN_COMMANDS as readonly unknown[]).includes(command)) {
    return refused(`command must be one of ${ADMIN_COMMANDS.join(', ')}`);
  }
  const named = NAMING_COMMANDS.includes(command as AdminCommand);
  if (named !== (value.id !== undefined)) {
    return refused(named ? `${command} names a request by its id` : `${command} names no request`);
  }
  if (named && (typeof value.id !== 'string' || !REQUEST_ID.test(value.id))) {
    return refused('id must be the id of a request');
  }
  return {
    ok: true,
    value: { command: command as AdminCommand, ...(named ? { id: value.id as string } : {}) },
  };
};
