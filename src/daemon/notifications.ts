import { createHash, randomBytes } from 'node:crypto';
import type { RequestState } from '../response/protocol.ts';
import type { VerdictStatus } from '../sandbox/evidence-verify.ts';
import { redactText, type Secret } from '../sandbox/redaction.ts';
import { FINDING_SEVERITIES, type FindingSeverity } from '../tools/report-finding.ts';
import type { DaemonConfig, NotificationType } from './config.ts';
import { type Batch, severityRank } from './events.ts';
import {
  ENDED_STATES,
  REMOVED_STATES,
  type ResponseRecord,
  type ResponseRefusal,
} from './response.ts';
import { type SessionRecord, sessionFailed } from './session.ts';
import type { OutputRecord } from './supervisor.ts';

// What the daemon tells its channels. Every field but the title is a fact of the runtime; the
// title of a finding is the model's, which read events anyone may have written, so it is the only
// text of the model sent, made plain. The full record stays in the daemon's records.
export interface Notification {
  // Random, the same in every attempt, so that a receiver can tell a repeat.
  id: string;
  type: NotificationType | 'notifications.limited' | 'test';
  severity: FindingSeverity;
  // The severity routes go by: a finding's, at most its rule's maxSeverity.
  routeSeverity: FindingSeverity;
  rule?: string;
  preset?: string;
  source?: string;
  session?: string;
  reason?: string;
  // The session's evidence log: the hash the task declared it ends with, null for one it never
  // closed, and what the daemon's verifier found of it, null when it could not run.
  evidence?: { hash: string | null; verified: VerdictStatus | null };
  title: string;
  // Lines of facts of the runtime a person decides on, each as plainText makes it: of a freeze
  // recommended, the process the sensor observed and the unit as the daemon read it.
  details?: string[];
  // The title is the model's: a finding's. A channel may be kept from it.
  titleFromModel?: true;
  at: string;
}

// A notification and what identifies its repeats, or null when nothing does.
export interface Derived {
  notification: Notification;
  fingerprint: string | null;
}

const lower = (a: FindingSeverity, b: FindingSeverity): FindingSeverity =>
  severityRank(a) <= severityRank(b) ? a : b;

const higher = (a: FindingSeverity, b: FindingSeverity): FindingSeverity =>
  severityRank(a) >= severityRank(b) ? a : b;

const SEVERITY: Record<Exclude<NotificationType, 'finding'>, FindingSeverity> = {
  'session.failed': 'medium',
  'sandbox.failed': 'high',
  'evidence.corrupted': 'high',
  // Routed at the severity the shim gave, as the table of types says, not this one.
  'alert.unconfirmed': 'high',
  'budget.exceeded': 'medium',
  'scope.expired': 'info',
  'events.dropped': 'medium',
  'input.closed': 'low',
  'daemon.started': 'info',
  'daemon.stopping': 'info',
  // A recommended response waits for a person to carry it out.
  'response.recommended': 'high',
  // A task proposed what the attestations or the rule do not support: its input may have led it.
  'response.refused': 'medium',
  // A request waits for an administrator of the response broker, within the age of its evidence.
  'response.pending': 'high',
  // A request did not reach the broker, the broker's policy refused it, or the broker failed to
  // carry out a response approved.
  'response.failed': 'medium',
  // The broker carried out a response approved, and read the firewall back holding it.
  'response.applied': 'medium',
  // The broker carried out a response it approved on its automatic policy, with no
  // administrator: one may revert it.
  'response.automatic': 'high',
  // The broker cannot tell whether it carried out a response: a person may have to look.
  'response.unknown': 'high',
  // A block left the firewall before its end, as by a reload, and is not added again.
  'response.lost': 'high',
  // An administrator reverted a response, or the emergency stop ended it, before its end.
  'response.reverted': 'medium',
};

// A request the broker took that no longer waited when its answer came, `taken`, is told as a later
// state is: an answer lost, and the request sent again, may find it carried out already. A removal
// the broker has not read back in time is told as an outcome it cannot tell.
const RESPONSE_TYPES: Record<
  Exclude<ResponseRecord['decision'], 'taken' | 'outcome'>,
  NotificationType
> = {
  recommended: 'response.recommended',
  refused: 'response.refused',
  pending: 'response.pending',
  failed: 'response.failed',
  unremoved: 'response.unknown',
};

// The later states of a request the broker took that are told. The others ask nothing of a
// person: approved, which the outcome follows; denied and expired, which an administrator decided
// or let lapse; ended, at its time; and a refusal, of a broker that no longer knows the request.
// Reverted and cleared are told once the broker read the block back removed: the decision alone
// leaves the block dropping. A freeze ended, lost or failed that the broker has not read back
// thawed is told the same, once it was: until then, the unit may still be frozen. A freeze the
// broker still holds in force past its end is told by an unremoved record.
const OUTCOME_TYPES: Partial<Record<RequestState, NotificationType>> = {
  applied: 'response.applied',
  unknown: 'response.unknown',
  failed: 'response.failed',
  lost: 'response.lost',
  reverted: 'response.reverted',
  cleared: 'response.reverted',
};

const refusalText = (refusal: ResponseRefusal, target: 'address' | 'unit'): string =>
  ({
    'not-attested': `no event the task was given attests the ${target}`,
    role: `no attestation gives the ${target} the role the action needs`,
    asset: `the ${target} was observed on another host`,
    severity: `the event that attests the ${target} is below the rule's least severity`,
    stale: 'the observation is older than the rule takes',
    ahead: "the observation is dated ahead of the daemon's clock",
    consumed: 'the observation supported another response already',
    repeated: 'the session recommended a freeze of the same run of the unit already',
  })[refusal];

// The facts of a freeze recommended, or asked of the broker, from the attestation the shim signed
// and, of one recommended, the unit as the daemon read it: the broker reads the unit of one it is
// asked itself. The executable's path is the process's, which whoever started it chose: it is
// written as text of the model is, so that no chat makes a link of it.
const freezeDetails = (
  record: ResponseRecord,
  unit: string,
  secrets: readonly Secret[],
): string[] => {
  const asked = record.decision === 'pending';
  const evidence = record.evidence;
  const process = evidence !== undefined && 'process' in evidence ? evidence.process : undefined;
  const eligibility = record.eligibility;
  const properties = eligibility?.properties;
  const eligible =
    eligibility === undefined
      ? 'unknown'
      : eligibility.status === 'eligible'
        ? 'yes'
        : `${eligibility.status === 'ineligible' ? 'no' : 'unknown'}: ${eligibility.reasons.join('; ')}`;
  return [
    `Action: ${record.action}`,
    `Target: ${unit}`,
    `PID: ${process?.pid ?? 'unknown'}`,
    `Executable: ${process === undefined ? 'unknown' : inertText(process.exe, secrets)}`,
    `UID: ${process?.uid ?? 'unknown'}`,
    `Sensor: ${evidence === undefined ? 'unknown' : `${evidence.issuer}, rule ${evidence.rule}, at ${evidence.observedAt}`}`,
    ...(asked
      ? ['Eligible: yes, as the response broker read the unit when it took the request']
      : [
          `Restart: ${properties === undefined ? 'unknown' : (properties.restart ?? 'none, a scope')}`,
          `Delegated: ${properties?.delegate ?? 'unknown'}`,
          `Tasks: ${properties?.tasks ?? 'unknown'}`,
          `Eligible: ${eligible}`,
        ]),
    `Requested duration: ${record.seconds} s`,
    'Freezes every process of the unit. The service may become unavailable until it is thawed.',
    asked
      ? 'Awaiting administrator approval. No action was executed.'
      : 'Recommendation only. No action was executed.',
  ].map((line) => plainText(line, secrets));
};

// The notification of a response record, of the runtime's facts alone: the rationale is the
// model's, and stays in the record. The address is written as alerts write one an attacker may
// have used, its dots bracketed, so that no chat makes a link of it. A unit an attestation names
// is written as systemd named it. A unit no attestation names is the model's alone, up to 255
// characters it chose: it stays in the record, since a channel kept from the model's text would
// otherwise get it in the title.
const responseNotification = (
  record: ResponseRecord,
  config: Pick<DaemonConfig, 'rules'>,
  secrets: readonly Secret[],
  at: string,
): Derived | null => {
  const { decision } = record;
  const state = record.broker?.state ?? 'refused';
  const later = decision === 'outcome' || decision === 'taken';
  const removed = record.broker?.removed;
  // Whether the broker ended the response, and has not read it back undone yet.
  const unremoved =
    (REMOVED_STATES.includes(state) && removed !== true) ||
    (ENDED_STATES.includes(state) && removed === false);
  const automatic = later && state === 'applied' && record.broker?.authorization === 'automatic';
  const found = later
    ? unremoved
      ? undefined
      : automatic
        ? 'response.automatic'
        : OUTCOME_TYPES[state]
    : RESPONSE_TYPES[decision];
  if (found === undefined) return null;
  const type = found as Exclude<NotificationType, 'finding'>;
  const rule = config.rules.find((candidate) => candidate.id === record.rule);
  const unit = record.unit;
  const target = unit ?? record.address ?? '';
  const address = unit ?? target.replaceAll('.', '[.]');
  const response = `${record.action} of ${address} for ${record.seconds} seconds`;
  const asked = `which the rule ${record.rule} asked for`;
  // Where the broker reads a response back, and what it reads of one undone.
  const freeze = unit !== undefined;
  const host = freeze ? 'its executor' : 'its firewall';
  const undone = freeze ? 'its unit back thawed' : 'its block back removed';
  // How a response not read back undone ended, or, of a freeze the broker still holds in force
  // past its end, when it was to end.
  const due = `which was to end at ${record.broker?.endsAt}`;
  const ended: Partial<Record<RequestState, string>> = {
    approved: due,
    applied: due,
    unknown: due,
    reverted: 'which an administrator reverted',
    cleared: 'which the emergency stop ended',
    ended: 'which ended',
    lost: 'which ended before its end with no decision of the response broker',
    failed: 'which failed',
  };
  const outcomes: Partial<Record<RequestState, string>> = {
    applied: `the response broker carried out ${response}, ${asked}, until ${record.broker?.endsAt}`,
    unknown: `the response broker cannot tell whether it carried out ${response}, ${asked}; it reads ${host} back until it can`,
    failed: `the response broker failed to carry out ${response}, ${asked}`,
    lost: freeze
      ? `${response}, ${asked}, was thawed before its end with no decision of the response broker, and is not carried out again`
      : `${response}, ${asked}, left the firewall before its end, and is not carried out again`,
    reverted: `${response}, ${asked}, was reverted by an administrator of the response broker, which read ${undone}`,
    cleared: `${response}, ${asked}, was ended by the emergency stop of the response broker, which read ${undone}`,
  };
  const title = automatic
    ? `the response broker carried out on its automatic policy ${response}, ${asked}, until ${record.broker?.endsAt}`
    : later
      ? (outcomes[state] as string)
      : record.decision === 'unremoved'
        ? record.broker?.error === undefined
          ? `the response broker has not read back ${freeze ? 'thawed' : 'removed'} ${response}, ${asked}, ${ended[state]}; ${freeze ? 'the unit may still be frozen' : 'it approves no block until it can'}`
          : `the response broker could not be asked whether it read back ${freeze ? 'thawed' : 'removed'} ${response}, ${asked}, which it last answered ${state}: ${record.broker.error}; ${freeze ? 'the unit may still be frozen' : 'the block may still drop'}`
        : record.decision === 'recommended'
          ? `the rule ${record.rule} recommends ${response}, observed by ${record.evidence?.issuer} at ${record.evidence?.observedAt}`
          : record.decision === 'pending'
            ? `the rule ${record.rule} asks the response broker for ${response}; an administrator may approve it until ${record.broker?.expiresAt}`
            : record.decision === 'failed'
              ? record.broker?.refusal === undefined
                ? `the rule ${record.rule} could not ask the response broker for ${response}: ${record.broker?.error}`
                : `the response broker refused ${response}, which the rule ${record.rule} asked for: ${record.broker.refusal}`
              : unit !== undefined && record.evidence === undefined
                ? `the rule ${record.rule} refused a proposal of ${record.action}: ${refusalText(record.refusal as ResponseRefusal, 'unit')}; the unit proposed is in the record`
                : `the rule ${record.rule} refused a proposal of ${record.action} of ${address}: ${refusalText(record.refusal as ResponseRefusal, unit === undefined ? 'address' : 'unit')}`;
  const evidence = record.evidence;
  // A freeze recommended repeats one of the same run of the unit, read with the same eligibility:
  // a new run, or a unit that could not be read before and can now, is told again.
  const run =
    decision === 'recommended' && evidence !== undefined && 'process' in evidence
      ? [evidence.process.invocationId, record.eligibility?.status ?? 'unknown']
      : [];
  return {
    notification: {
      id: notificationId(),
      type,
      severity: SEVERITY[type],
      routeSeverity: SEVERITY[type],
      rule: record.rule,
      ...(rule === undefined ? {} : { preset: rule.preset }),
      ...(rule?.source === undefined ? {} : { source: rule.source }),
      session: record.session,
      title: plainText(title, secrets),
      ...(unit !== undefined && (record.decision === 'recommended' || record.decision === 'pending')
        ? { details: freezeDetails(record, unit, secrets) }
        : {}),
      at,
    },
    // Repeats are proposals of the same action on the same target, whichever session made them.
    // What became of a request is told of that request alone.
    fingerprint: digest(
      later
        ? [type, record.id]
        : record.decision === 'unremoved'
          ? [type, record.id, record.decision]
          : [type, record.rule, record.action, target, ...run],
    ),
  };
};

// The codes of a task's errors and notices that say its sandbox failed: it did not start, it was
// lost, or a security sandbox's network stopped before its window ended, which only a failure does.
const SANDBOX_CODES = ['sandbox.start', 'sandbox.lost', 'network.stopped'];

const FAILURES: Record<NonNullable<SessionRecord['failure']>, string> = {
  unsafe: 'was not started: its checks before the task did not pass',
  spawn: 'could not be started',
  protocol: 'broke the output protocol',
  deadline: 'ran past its deadline',
  cancelled: 'was cancelled',
  'no end': 'ended without its end',
  inconsistent: 'ended with an exit code that disagrees with its end',
};

// Characters that would rewrite a display, add a line or hide text.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const MAX_TITLE_CHARS = 200;

// `text` within `max` characters, an ellipsis ending one that was cut.
export const truncated = (text: string, max: number): string => {
  const characters = [...text];
  return characters.length > max ? `${characters.slice(0, max - 1).join('')}…` : text;
};

// `lines` joined by line breaks within `max` characters. Past it, the longest lines are cut, each
// to the same length, so that every line keeps its start and the short ones stay whole: a cut at
// the end would take the last lines away, which say where the record is and, of a freeze
// recommended, that nothing was carried out.
export const fittedLines = (lines: readonly string[], max: number): string => {
  const lengths = lines.map((line) => [...line].length);
  const breaks = Math.max(lines.length - 1, 0);
  const total = (cap: number): number =>
    lengths.reduce((sum, length) => sum + Math.min(length, cap), breaks);
  if (total(Number.POSITIVE_INFINITY) <= max) return lines.join('\n');
  let low = 1;
  let high = Math.max(...lengths);
  while (low < high) {
    const cap = Math.ceil((low + high) / 2);
    if (total(cap) <= max) low = cap;
    else high = cap - 1;
  }
  return truncated(lines.map((line) => truncated(line, low)).join('\n'), max);
};

// `text` as one line a chat or a phone shows as it is: the daemon's secrets taken out, and
// invisible characters and line breaks made spaces.
export const plainText = (text: string, secrets: readonly Secret[]): string =>
  truncated(
    redactText(text, secrets).replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim(),
    MAX_TITLE_CHARS,
  );

// Text of the model as plainText makes it, with nothing in it a chat or a phone acts on: links
// disabled, mentions broken. Chats make links of host names without a scheme too, so every dot
// between letters or digits is written [.], as a domain or an address is defanged in alerts.
export const inertText = (text: string, secrets: readonly Secret[]): string =>
  plainText(
    redactText(text, secrets)
      .replace(INVISIBLE, ' ')
      .replace(/\b(h)tt(ps?):\/\//gi, '$1xx$2://')
      .replace(/\b([a-z][a-z0-9+.-]*):\/\//gi, (match, scheme: string) =>
        /^hxxps?$/i.test(scheme) ? match : `${scheme}[:]//`,
      )
      .replace(/(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu, '[.]')
      // Look-alikes no chat reads as a mention or as markup: a fullwidth at sign and angle quotes.
      .replaceAll('@', '\uff20')
      .replaceAll('<', '\u2039')
      .replaceAll('>', '\u203a'),
    [],
  );

export const notificationId = (): string => randomBytes(12).toString('hex');

// A title as repeats compare it: its letters and digits, in lower case, the rest made one space.
const titleKey = (title: string): string =>
  title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

// The parts as a JSON array: an event's key may hold any character, so a separator could not tell
// where one part ends.
const digest = (parts: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

const counts = (record: OutputRecord): string =>
  Object.entries(record)
    .filter(([key, value]) => key !== 'type' && typeof value === 'number' && value > 0)
    .map(([key, value]) => `${key} ${value}`)
    .join(', ');

// The highest severity among the events an events.dropped record counts, when one had one.
const droppedSeverity = (record: OutputRecord): FindingSeverity | undefined =>
  (FINDING_SEVERITIES as readonly unknown[]).includes(record.severity)
    ? (record.severity as FindingSeverity)
    : undefined;

// The reasons the daemon stops for a failure, which leaves it without its records, its socket or
// its own code: an operator hears of them as of a sandbox that failed. A stop asked for, by a
// signal or the end of the input, is told at its type's severity.
const FAILED_STOPS: readonly unknown[] = ['output failed', 'socket failed', 'internal error'];

// The severity a notification of the daemon is routed at: its type's, for dropped events the
// highest severity among them when it is higher, so that a dropped critical alert reaches the
// routes that take critical ones, and for a stop for a failure `high`.
const operationalSeverity = (
  type: Exclude<NotificationType, 'finding'>,
  record: OutputRecord,
): FindingSeverity => {
  if (type === 'daemon.stopping' && FAILED_STOPS.includes(record.reason)) return 'high';
  const dropped = type === 'events.dropped' ? droppedSeverity(record) : undefined;
  return dropped === undefined ? SEVERITY[type] : higher(SEVERITY[type], dropped);
};

// The runtime's words of an operational record, or null for one no notification is made of.
const operationalTitle = (record: OutputRecord): string | null => {
  switch (record.type) {
    case 'budget.exceeded': {
      const limits = record.limits as {
        sessionsPerHour: number;
        tokensPerHour: number;
        mcpCallsPerHour?: number;
      };
      // The MCP calls too, when the budget limits them: they may be what holds sessions back.
      const calls =
        limits.mcpCallsPerHour === undefined || typeof record.mcpCalls !== 'number'
          ? ''
          : `, ${record.mcpCalls} of ${limits.mcpCallsPerHour} MCP calls`;
      return `the hourly budget holds sessions back: ${record.sessions} of ${limits.sessionsPerHour} sessions, ${record.tokens} of ${limits.tokensPerHour} tokens${calls}`;
    }
    case 'scope.expired':
      return `the engagement window of the rule ${record.rule} ended at ${record.until}`;
    case 'events.dropped': {
      const gravest = droppedSeverity(record);
      return `events were dropped: ${counts(record)}${gravest === undefined ? '' : `; the gravest was ${gravest}`}`;
    }
    case 'input.closed':
      return `the daemon's input ${record.input} closed`;
    case 'daemon.started':
      return `the daemon ${record.version} started with ${(record.rules as unknown[]).length} rule(s)`;
    case 'daemon.stopping':
      return `the daemon is stopping: ${record.reason}`;
    default:
      return null;
  }
};

// The notifications a record makes: a session's findings and failures, and the daemon's own
// events. Records of no type that can be routed, as the statistics, make none.
export const notificationsOf = (
  record: OutputRecord,
  batch: Batch | undefined,
  config: Pick<DaemonConfig, 'rules'>,
  secrets: readonly Secret[],
  now: number,
): Derived[] => {
  const at = new Date(now).toISOString();
  if (record.type === 'response') {
    const derived = responseNotification(record as ResponseRecord, config, secrets, at);
    return derived === null ? [] : [derived];
  }
  if (record.type !== 'session') {
    const title = operationalTitle(record);
    if (title === null) return [];
    const type = record.type as Exclude<NotificationType, 'finding'>;
    const severity = operationalSeverity(type, record);
    const rule =
      typeof record.rule === 'string'
        ? config.rules.find((candidate) => candidate.id === record.rule)
        : undefined;
    return [
      {
        notification: {
          id: notificationId(),
          type,
          severity,
          routeSeverity: severity,
          ...(rule === undefined ? {} : { rule: rule.id, preset: rule.preset }),
          title: plainText(title, secrets),
          at,
        },
        // Each input closes once: the close of one is no repeat of another's.
        fingerprint: digest([
          type,
          rule?.id ?? '',
          typeof record.input === 'string' ? record.input : '',
        ]),
      },
    ];
  }
  const session = record as unknown as SessionRecord;
  const rule = config.rules.find((candidate) => candidate.id === session.rule);
  const facts = {
    rule: session.rule,
    preset: session.preset,
    ...(rule?.source === undefined ? {} : { source: rule.source }),
    session: session.id,
    ...(session.reason === undefined ? {} : { reason: session.reason }),
    ...(session.evidence === null
      ? {}
      : {
          evidence: {
            hash: session.evidence.declared?.hash ?? null,
            verified: session.evidence.verified,
          },
        }),
  };
  const derived: Derived[] = [];
  // Repeats of a finding are findings of the same category and title, from events of the same
  // keys; a batch of events without keys has nothing that tells a repeat. The title tells apart
  // two findings of one category, at the cost of a repeat the model words otherwise being sent:
  // one sent twice costs less than one held back.
  const keys = [
    ...new Set(
      (batch?.events ?? []).flatMap((event) => (event.key === undefined ? [] : [event.key])),
    ),
  ].sort();
  for (const finding of session.findings) {
    derived.push({
      notification: {
        id: notificationId(),
        type: 'finding',
        severity: finding.severity,
        // The ceiling bounds the model's severity only: the floor the operator's shim gave is
        // never routed lower.
        routeSeverity:
          rule?.maxSeverity === undefined
            ? finding.severity
            : higher(
                lower(finding.modelSeverity, rule.maxSeverity),
                finding.sourceSeverity ?? 'info',
              ),
        ...facts,
        title: inertText(finding.title, secrets),
        titleFromModel: true,
        at,
      },
      // A periodic rule's sessions have no events: their findings repeat by rule, category and
      // title alone.
      fingerprint:
        keys.length === 0 && rule?.everyMs === undefined
          ? null
          : digest(['finding', session.rule, finding.category, titleKey(finding.title), ...keys]),
    });
  }
  if (sessionFailed(session)) {
    // The checks that keep a task from starting look at the exposed directory, the engagement and
    // MCP files, and the time their reads take: their problem says which, as a mount that stopped
    // answering, which an operator would otherwise look for as an unsafe directory.
    const how =
      session.failure === undefined
        ? 'ended with an error'
        : session.failure === 'unsafe' && session.problem !== undefined
          ? `was not started: ${session.problem}`
          : FAILURES[session.failure];
    const ended =
      session.exit !== null
        ? `, exit ${session.exit}`
        : session.signal === undefined
          ? ''
          : `, signal ${session.signal}`;
    derived.push({
      notification: {
        id: notificationId(),
        type: 'session.failed',
        severity: SEVERITY['session.failed'],
        routeSeverity: SEVERITY['session.failed'],
        ...facts,
        title: plainText(`the session ${session.id} ${how}${ended}`, secrets),
        at,
      },
      fingerprint: digest(['session.failed', session.rule]),
    });
  }
  const sandbox = session.codes.filter((code) => SANDBOX_CODES.includes(code));
  if (sandbox.length > 0) {
    derived.push({
      notification: {
        id: notificationId(),
        type: 'sandbox.failed',
        severity: SEVERITY['sandbox.failed'],
        routeSeverity: SEVERITY['sandbox.failed'],
        ...facts,
        title: plainText(
          `the sandbox of the session ${session.id} failed: ${[...new Set(sandbox)].join(', ')}`,
          secrets,
        ),
        at,
      },
      fingerprint: digest(['sandbox.failed', session.rule]),
    });
  }
  // Events the shim marked high or critical that the task ended on without a finding. The shim is
  // the trusted signal, and a model can be told by an event to find nothing: its silence on a
  // grave alert is told, at the severity the shim gave, which no ceiling lowers. A session that
  // failed is told too: the model can make its own fail, by ending its sandbox or its task, and a
  // failure told at its own severity, held back by rule, would stand in for the alert. Only a
  // session the daemon cancelled, at a drain, is not.
  const floor = session.sourceSeverity;
  if (
    floor !== undefined &&
    severityRank(floor) >= severityRank('high') &&
    session.findings.length === 0 &&
    session.failure !== 'cancelled'
  ) {
    derived.push({
      notification: {
        id: notificationId(),
        type: 'alert.unconfirmed',
        severity: floor,
        routeSeverity: floor,
        ...facts,
        title: plainText(
          `the session ${session.id} ${sessionFailed(session) ? 'failed and recorded' : 'recorded'} no finding for events its source marked ${floor}`,
          secrets,
        ),
        at,
      },
      fingerprint: keys.length === 0 ? null : digest(['alert.unconfirmed', session.rule, ...keys]),
    });
  }
  // A log whose chain is broken, or that does not end with the hash the task declared. Each one is
  // told: a repeat of another session's is no repeat.
  if (session.evidence?.verified === 'corrupted') {
    derived.push({
      notification: {
        id: notificationId(),
        type: 'evidence.corrupted',
        severity: SEVERITY['evidence.corrupted'],
        routeSeverity: SEVERITY['evidence.corrupted'],
        ...facts,
        title: plainText(`the evidence log of the session ${session.id} is corrupted`, secrets),
        at,
      },
      fingerprint: null,
    });
  }
  return derived;
};

// The notification as text for a chat or a phone: a headline, and lines of the runtime's facts
// under its title. `record` says where the full record is.
export const notificationText = (
  notification: Notification,
  record: string,
): { headline: string; lines: string[] } => ({
  headline: `${notification.severity.toUpperCase()} ${notification.type}${notification.rule === undefined ? '' : ` · ${notification.rule}`}`,
  lines: [
    notification.title,
    ...(notification.routeSeverity === notification.severity
      ? []
      : [`routed as ${notification.routeSeverity}`]),
    ...(notification.preset === undefined && notification.source === undefined
      ? []
      : [
          [
            notification.preset === undefined ? null : `preset ${notification.preset}`,
            notification.source === undefined ? null : `source ${notification.source}`,
          ]
            .filter((part) => part !== null)
            .join(' · '),
        ]),
    ...(notification.session === undefined
      ? []
      : [
          `session ${notification.session}${notification.reason === undefined ? '' : ` · reason ${notification.reason}`}`,
        ]),
    ...(notification.evidence === undefined
      ? []
      : [
          `evidence ${notification.evidence.hash ?? 'not closed'} · verified ${notification.evidence.verified ?? 'not run'}`,
        ]),
    ...(notification.details ?? []),
    `record: ${record}`,
  ],
});
