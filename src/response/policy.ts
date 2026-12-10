import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { fail, Invalid, integer, isObject, matching, object } from '../config-fields.ts';
import { errorMessage } from '../errors.ts';
import { repeatedKey } from '../json-keys.ts';
import type { Network } from '../sandbox/network/ruleset.ts';
import { FINDING_SEVERITIES, type FindingSeverity } from '../tools/report-finding.ts';
import { overflowUid, USER_NAME, uidOf } from '../users.ts';
import {
  type BrokerAction,
  isBrokerAction,
  isResponseAction,
  MAX_RESPONSE_SECONDS,
  MIN_RESPONSE_SECONDS,
} from './actions.ts';
import type { AdapterName } from './adapters/adapter.ts';
import { inRange, PRIVATE_RANGES, parseRange } from './address.ts';
import { severityRank } from './authorization.ts';
import { ATTESTED_NAME, MAX_UNIT_NAME, type Result, RULE_NAME, SOURCE, TOKEN } from './evidence.ts';
import { readPublicKey, type TrustedKey } from './signatures.ts';
import { neverFrozen, SERVICE_NAME } from './unit-state.ts';

// The response broker's policy: who may ask it for a response and who may decide one, the
// producers and keys whose attestations it trusts, and what each action may do. Root writes it;
// the broker reads it when it starts, and the daemon, whose user it limits, can neither write nor
// read it. Whatever the daemon asks, a response is carried out only as this policy allows it.

export interface PolicyUser {
  user: string;
  uid: number;
}

export interface IssuerPolicy {
  // The sources its attestations may be of.
  sources: readonly string[];
  // The sensor's rules an attestation of it may rest a response on, as the claims name them: of
  // the signatures a sensor matches, those the operator reviewed as evidence enough for one.
  detections: readonly string[];
}

// What the broker may approve on its own policy, with no administrator: a narrower authority than
// an administrator's, under which every limit of the action still holds. A request outside it
// waits for an administrator, or is refused, as `fallback` says.
export interface AutomaticPolicy {
  // Of the approval mode: each request is evaluated as the automatic mode would, and the result
  // written to the journal, while it waits for an administrator as any other. Nothing is approved
  // by it.
  shadow: boolean;
  // The detections of each issuer a response may rest on with no administrator: of those the
  // issuer's own list names, the operator reviewed these as specific enough.
  detections: ReadonlyMap<string, readonly string[]>;
  minSeverity: FindingSeverity;
  maxEventAgeSeconds: number;
  maxSeconds: number;
  // Responses approved on the policy in force at once, and in the last hour.
  maxActive: number;
  perHour: number;
  // What becomes of a request the policy does not approve: it waits for an administrator, or it is
  // refused.
  fallback: 'approval' | 'refuse';
  // When the broker suspends its automatic approvals until an administrator rearms them: more
  // requests of the action than `maxRequests` in `windowSeconds`, or `maxFailures` responses it
  // approved that failed in a row.
  breaker: { maxRequests: number; windowSeconds: number; maxFailures: number };
}

export interface BlockAutomaticPolicy extends AutomaticPolicy {
  // Ranges only an administrator may block, such as the proxies, balancers, resolvers and gateways
  // a block of which would cut the host off.
  protected: readonly Network[];
}

// What the policy of every action holds.
export interface ActionPolicy {
  // Whether each response waits for an administrator's approval, or the broker approves those its
  // automatic policy allows, when the client asks it to.
  mode: 'approval' | 'automatic';
  // Of the automatic mode, or of the approval mode in its shadow.
  automatic?: AutomaticPolicy;
  // The host the broker runs on, whose own firewall or units a response changes.
  scope: 'host';
  maxSeconds: number;
  // The least severity the attesting event must have, as its producer signed it.
  minSeverity: FindingSeverity;
  // The longest age of the observation a response rests on, when it is asked and when it is
  // approved: a request waits for its approval no longer than its evidence stays fresh.
  maxEventAgeSeconds: number;
  // Requests taken in the last hour, all targets together.
  perHour: number;
  // Responses in force at once.
  maxActive: number;
  // How long after a response of a target ends, or its request is denied or lapses, a new request
  // of the target is refused.
  cooldownSeconds: number;
  // The seconds of responses of one target the last 24 hours may hold, the new one with them.
  maxSecondsPerTargetPerDay: number;
}

// Of firewall.block_ip, besides: its daily limit is named maxBlockedSecondsPerAddressPerDay.
export interface BlockPolicy extends ActionPolicy {
  automatic?: BlockAutomaticPolicy;
  // Ranges no response may fall on, besides those the broker always protects.
  protected: readonly Network[];
  // Ranges of private addresses a response may fall on, which it otherwise may not.
  allowedPrivate: readonly Network[];
}

// Of systemd.freeze_unit, evaluated in the shadow alone: a freeze is approved by an administrator
// alone, and the shadow measures what an automatic policy would have approved.
export interface FreezeAutomaticPolicy extends AutomaticPolicy {
  // The services of the action's a freeze may fall on with no administrator: only an administrator
  // may freeze the others.
  allowedUnits: readonly string[];
}

// Of systemd.freeze_unit, besides: its daily limit is named maxFrozenSecondsPerUnitPerDay. The
// executor holds a policy of its own, which root writes apart: a freeze is carried out only when
// both allow it.
export interface FreezePolicy extends ActionPolicy {
  mode: 'approval';
  // Of the approval mode's shadow alone.
  automatic?: FreezeAutomaticPolicy;
  // The services a freeze may fall on, by their exact names.
  allowedUnits: readonly string[];
}

// The policy of each action the broker carries out.
export interface ActionPolicies {
  'firewall.block_ip': BlockPolicy;
  'systemd.freeze_unit': FreezePolicy;
}

export type PolicyOf<A extends BrokerAction> = ActionPolicies[A];

export interface BrokerPolicy {
  // How the responses are carried out: in the host's nftables, or by the dry run, which changes
  // nothing. Named in the policy, never left to a default, since it decides whether the broker
  // changes the host.
  adapter: AdapterName;
  // The host, as the attestations name it: an observation of another host supports nothing here.
  asset: string;
  // Users that may ask for responses, as the daemon's user does.
  clients: readonly PolicyUser[];
  // Users that may approve, deny, stop and resume.
  admins: readonly PolicyUser[];
  issuers: ReadonlyMap<string, IssuerPolicy>;
  // The keys of all issuers by key id, which no two issuers share.
  keys: ReadonlyMap<string, TrustedKey>;
  actions: Partial<ActionPolicies>;
  // The SHA-256 of the policy's text, as `sha256:<hex>`: written with each decision of its
  // automatic policy, to tell which policy made it.
  hash: string;
}

const MAX_POLICY_BYTES = 1024 * 1024;
const MAX_USERS = 16;
const MAX_ISSUERS = 16;
const MAX_KEYS = 16;
const MAX_SOURCES = 64;
const MAX_DETECTIONS = 1024;
const MAX_PROTECTED = 256;
// The set a block falls in holds 4,096 addresses of each family.
const MAX_ACTIVE = 4096;
const MAX_UNITS = 256;

// How users are resolved and which uids no list may name: root may administer but never be a
// client, and the broker's own user is neither.
export interface PolicyUsers {
  uidOf: (name: string) => number | null;
  ownUid: number;
  overflowUid: number;
}

export const systemUsers = (): PolicyUsers => ({
  uidOf,
  ownUid: process.getuid?.() ?? -1,
  overflowUid: overflowUid(),
});

const list = (value: unknown, at: string, max: number): unknown[] =>
  Array.isArray(value) && value.length >= 1 && value.length <= max
    ? value
    : fail(at, `must list 1 to ${max} entries`);

// An object whose keys are names the operator gives, as the issuers and their keys.
const named = (value: unknown, at: string): Record<string, unknown> =>
  isObject(value) ? value : fail(at, 'must be an object');

const distinct = (values: readonly string[], at: string): void => {
  const repeated = values.find((value, index) => values.indexOf(value) !== index);
  if (repeated !== undefined) fail(at, `repeats ${repeated}`);
};

const usersOf = (
  value: unknown,
  at: string,
  users: PolicyUsers,
  role: 'client' | 'admin',
): PolicyUser[] => {
  const read = list(value, at, MAX_USERS).map((entry, index) => {
    const user = matching(
      object(entry, `${at}[${index}]`, ['user']).user,
      `${at}[${index}].user`,
      USER_NAME,
      'a user name',
    );
    let uid: number | null;
    try {
      uid = users.uidOf(user);
    } catch (error) {
      return fail(`${at}[${index}].user`, `cannot be resolved: ${errorMessage(error)}`);
    }
    if (uid === null) fail(`${at}[${index}].user`, `names no user: ${user}`);
    if (uid === users.ownUid) fail(`${at}[${index}].user`, "is the broker's own user");
    if (uid === users.overflowUid) {
      fail(
        `${at}[${index}].user`,
        'is the overflow user, which the kernel gives the processes of other user namespaces',
      );
    }
    // A client reads what an attacker may have written, as the daemon does.
    if (role === 'client' && uid === 0) {
      fail(`${at}[${index}].user`, 'is root; a client runs as a user without privileges');
    }
    return { user, uid: uid as number };
  });
  distinct(
    read.map((entry) => String(entry.uid)),
    at,
  );
  return read;
};

const issuersOf = (
  value: unknown,
): { issuers: Map<string, IssuerPolicy>; keys: Map<string, TrustedKey> } => {
  const given = named(value ?? fail('issuers', 'is required'), 'issuers');
  const names = Object.keys(given);
  if (names.length === 0 || names.length > MAX_ISSUERS) {
    fail('issuers', `must name 1 to ${MAX_ISSUERS} issuers`);
  }
  const issuers = new Map<string, IssuerPolicy>();
  const keys = new Map<string, TrustedKey>();
  for (const name of names) {
    const at = `issuers.${name}`;
    if (!ATTESTED_NAME.test(name)) {
      fail(
        at,
        'must be named by 1 to 128 lower-case letters, digits, dots, underscores or hyphens',
      );
    }
    const issuer = object(given[name], at, ['sources', 'keys', 'detections']);
    const sources = list(issuer.sources, `${at}.sources`, MAX_SOURCES).map((source, index) =>
      matching(
        source,
        `${at}.sources[${index}]`,
        SOURCE,
        '1 to 64 lower-case letters, digits, dots, underscores or hyphens',
      ),
    );
    distinct(sources, `${at}.sources`);
    // As the claims name a rule: a signature's id and revision, or a detection rule's name, which
    // may hold spaces.
    const detections = list(issuer.detections, `${at}.detections`, MAX_DETECTIONS).map(
      (detection, index) =>
        matching(
          detection,
          `${at}.detections[${index}]`,
          RULE_NAME,
          '1 to 128 printable ASCII characters, with no space at either end, as the claims name a rule',
        ),
    );
    distinct(detections, `${at}.detections`);
    const issuerKeys = named(issuer.keys ?? fail(`${at}.keys`, 'is required'), `${at}.keys`);
    const ids = Object.keys(issuerKeys);
    if (ids.length === 0 || ids.length > MAX_KEYS) {
      fail(`${at}.keys`, `must name 1 to ${MAX_KEYS} keys`);
    }
    for (const id of ids) {
      if (!TOKEN.test(id)) {
        fail(
          `${at}.keys`,
          `the key id ${JSON.stringify(id)} must be 1 to 128 letters, digits, dots, underscores, colons or hyphens`,
        );
      }
      // A key id names one key: the attestation names its key, and the key its issuer.
      const other = keys.get(id);
      if (other !== undefined) {
        fail(`${at}.keys.${id}`, `is a key id of the issuer ${other.issuer} too`);
      }
      const key = readPublicKey(issuerKeys[id]);
      if (!key.ok) fail(`${at}.keys.${id}`, key.error);
      keys.set(id, { issuer: name, key: (key as { ok: true; value: TrustedKey['key'] }).value });
    }
    issuers.set(name, { sources, detections });
  }
  return { issuers, keys };
};

// A list of ranges, as `protected` and `allowedPrivate` write them; none when it is left out.
const rangesOf = (value: unknown, at: string): Network[] => {
  const ranges = value ?? [];
  if (!Array.isArray(ranges) || ranges.length > MAX_PROTECTED) {
    fail(at, `must list at most ${MAX_PROTECTED} ranges`);
  }
  return (ranges as unknown[]).map(
    (range, index) =>
      parseRange(range) ??
      fail(
        `${at}[${index}]`,
        'must be an address, or a range as address/prefix whose address is its first',
      ),
  );
};

const AUTOMATIC_FIELDS = [
  'shadow',
  'detections',
  'minSeverity',
  'maxEventAgeSeconds',
  'maxSeconds',
  'maxActive',
  'perHour',
  'fallback',
  'breaker',
];

// The automatic policy of an action, which may only narrow what the action allows, with the fields
// of the action's own, `own`, left for its reader.
const automaticOf = (
  value: unknown,
  at: string,
  mode: ActionPolicy['mode'],
  action: Omit<ActionPolicy, 'automatic'>,
  issuers: ReadonlyMap<string, IssuerPolicy>,
  own: readonly string[],
): { policy: AutomaticPolicy; fields: Record<string, unknown> } => {
  const automatic = object(value, at, [...AUTOMATIC_FIELDS, ...own]);
  if (automatic.shadow !== undefined && typeof automatic.shadow !== 'boolean') {
    fail(`${at}.shadow`, 'must be true or false');
  }
  const shadow = automatic.shadow === true;
  if (mode === 'approval' && !shadow) {
    fail(
      at,
      'is of the automatic mode, or of the approval mode with "shadow": true, which evaluates it and approves nothing',
    );
  }
  if (mode === 'automatic' && shadow) {
    fail(`${at}.shadow`, 'is of the approval mode: the automatic mode approves what it evaluates');
  }
  const given = named(
    automatic.detections ?? fail(`${at}.detections`, 'is required'),
    `${at}.detections`,
  );
  if (Object.keys(given).length === 0) fail(`${at}.detections`, 'must name one or more issuers');
  const detections = new Map<string, readonly string[]>();
  for (const [name, listed] of Object.entries(given)) {
    const where = `${at}.detections.${name}`;
    const issuer = issuers.get(name) ?? fail(where, 'names no issuer of the policy');
    const rules = list(listed, where, MAX_DETECTIONS).map((rule, index) => {
      if (typeof rule !== 'string' || !issuer.detections.includes(rule)) {
        fail(`${where}[${index}]`, `must be one of the detections of the issuer ${name}`);
      }
      return rule as string;
    });
    distinct(rules, where);
    detections.set(name, rules);
  }
  if (!(FINDING_SEVERITIES as readonly unknown[]).includes(automatic.minSeverity)) {
    fail(`${at}.minSeverity`, `must be one of ${FINDING_SEVERITIES.join(', ')}`);
  }
  const minSeverity = automatic.minSeverity as FindingSeverity;
  if (severityRank(minSeverity) < severityRank(action.minSeverity)) {
    fail(`${at}.minSeverity`, `must be ${action.minSeverity} or graver, as the action's`);
  }
  // Each is at most the action's: the automatic policy narrows what an administrator may approve.
  const narrower = (field: string, min: number, max: number): number =>
    integer(automatic[field], `${at}.${field}`, min, max);
  const fallback = automatic.fallback ?? 'approval';
  if (fallback !== 'approval' && fallback !== 'refuse') {
    fail(`${at}.fallback`, 'must be "approval" or "refuse"');
  }
  const breaker = object(
    automatic.breaker ?? fail(`${at}.breaker`, 'is required'),
    `${at}.breaker`,
    ['maxRequests', 'windowSeconds', 'maxFailures'],
  );
  // The requests past the action's perHour are refused before they are evaluated, and are not
  // counted: a breaker that takes as many as the action never trips on volume.
  const maxRequests = integer(breaker.maxRequests, `${at}.breaker.maxRequests`, 1, 1000);
  if (maxRequests >= action.perHour) {
    fail(
      `${at}.breaker.maxRequests`,
      `must be less than the action's perHour, ${action.perHour}, which refuses the requests past it before the breaker counts them`,
    );
  }
  return {
    policy: {
      shadow,
      detections,
      minSeverity,
      maxEventAgeSeconds: narrower('maxEventAgeSeconds', 10, action.maxEventAgeSeconds),
      maxSeconds: narrower('maxSeconds', MIN_RESPONSE_SECONDS, action.maxSeconds),
      maxActive: narrower('maxActive', 1, action.maxActive),
      perHour: narrower('perHour', 1, action.perHour),
      fallback: fallback as AutomaticPolicy['fallback'],
      breaker: {
        maxRequests,
        windowSeconds: integer(breaker.windowSeconds, `${at}.breaker.windowSeconds`, 60, 86_400),
        maxFailures: integer(breaker.maxFailures, `${at}.breaker.maxFailures`, 1, 100),
      },
    },
    fields: automatic,
  };
};

const ACTION_FIELDS = [
  'mode',
  'scope',
  'maxSeconds',
  'minSeverity',
  'maxEventAgeSeconds',
  'perHour',
  'maxActive',
  'allowRenewal',
  'cooldownSeconds',
  'automatic',
];

// The fields of every action's policy, with the action's own, `own`, left for its reader, and its
// daily limit read from the field `daily`.
const actionOf = (
  value: unknown,
  at: string,
  own: readonly string[],
  daily: string,
): { policy: Omit<ActionPolicy, 'automatic'>; fields: Record<string, unknown> } => {
  const action = object(value, at, [...ACTION_FIELDS, daily, ...own]);
  if (action.mode !== 'approval' && action.mode !== 'automatic') {
    fail(`${at}.mode`, 'must be "approval" or "automatic"');
  }
  const mode = action.mode as ActionPolicy['mode'];
  if (mode === 'automatic' && action.automatic === undefined) {
    fail(`${at}.automatic`, 'is required in the automatic mode');
  }
  if (action.scope !== 'host') fail(`${at}.scope`, 'must be "host"');
  // A response in force is never extended: a new request of its target is refused until it ends.
  if (action.allowRenewal !== undefined && action.allowRenewal !== false) {
    fail(`${at}.allowRenewal`, 'must be false: a response in force is never extended');
  }
  if (!(FINDING_SEVERITIES as readonly unknown[]).includes(action.minSeverity)) {
    fail(`${at}.minSeverity`, `must be one of ${FINDING_SEVERITIES.join(', ')}`);
  }
  const maxSeconds = integer(
    action.maxSeconds,
    `${at}.maxSeconds`,
    MIN_RESPONSE_SECONDS,
    MAX_RESPONSE_SECONDS,
  );
  const maxSecondsPerTargetPerDay = integer(
    action[daily],
    `${at}.${daily}`,
    MIN_RESPONSE_SECONDS,
    86_400,
  );
  // A response longer than a target may have in a day would be refused every time, as over the
  // daily limit, which would not name this setting.
  if (maxSeconds > maxSecondsPerTargetPerDay) {
    fail(
      `${at}.maxSeconds`,
      `is ${maxSeconds}, more than ${daily}, ${maxSecondsPerTargetPerDay}: every request that long would be refused`,
    );
  }
  return {
    policy: {
      mode,
      scope: 'host',
      maxSeconds,
      minSeverity: action.minSeverity as FindingSeverity,
      maxEventAgeSeconds: integer(
        action.maxEventAgeSeconds,
        `${at}.maxEventAgeSeconds`,
        60,
        86_400,
      ),
      perHour: integer(action.perHour, `${at}.perHour`, 1, 1000),
      maxActive: integer(action.maxActive, `${at}.maxActive`, 1, MAX_ACTIVE),
      cooldownSeconds: integer(action.cooldownSeconds, `${at}.cooldownSeconds`, 0, 7 * 86_400),
      maxSecondsPerTargetPerDay,
    },
    fields: action,
  };
};

// The policy of firewall.block_ip.
const blockOf = (
  value: unknown,
  at: string,
  issuers: ReadonlyMap<string, IssuerPolicy>,
): BlockPolicy => {
  const { policy, fields: action } = actionOf(
    value,
    at,
    ['protected', 'allowedPrivate'],
    'maxBlockedSecondsPerAddressPerDay',
  );
  const protectedRanges = rangesOf(action.protected, `${at}.protected`);
  const allowedPrivate = rangesOf(action.allowedPrivate, `${at}.allowedPrivate`);
  for (const [index, range] of allowedPrivate.entries()) {
    const within = PRIVATE_RANGES.some(
      (network) =>
        network.family === range.family &&
        network.prefix <= range.prefix &&
        inRange(range.address, network),
    );
    if (!within) {
      fail(
        `${at}.allowedPrivate[${index}]`,
        'must lie in a private range: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 or fc00::/7',
      );
    }
  }
  const read = { ...policy, protected: protectedRanges, allowedPrivate };
  if (action.automatic === undefined) return read;
  const automatic = automaticOf(action.automatic, `${at}.automatic`, policy.mode, policy, issuers, [
    'protected',
  ]);
  return {
    ...read,
    automatic: {
      ...automatic.policy,
      protected: rangesOf(automatic.fields.protected, `${at}.automatic.protected`),
    },
  };
};

// The policy of systemd.freeze_unit: approved by an administrator alone, of the units it lists,
// with an automatic policy in the shadow alone.
const freezeOf = (
  value: unknown,
  at: string,
  issuers: ReadonlyMap<string, IssuerPolicy>,
): FreezePolicy => {
  const { policy, fields } = actionOf(value, at, ['allowedUnits'], 'maxFrozenSecondsPerUnitPerDay');
  if (policy.mode !== 'approval') {
    fail(`${at}.mode`, 'must be "approval": a freeze is approved by an administrator alone');
  }
  const units = list(fields.allowedUnits, `${at}.allowedUnits`, MAX_UNITS).map((unit, index) => {
    const where = `${at}.allowedUnits[${index}]`;
    if (typeof unit !== 'string' || unit.length > MAX_UNIT_NAME || !SERVICE_NAME.test(unit)) {
      fail(where, 'must be the exact name of a service, as web.service or worker@1.service');
    }
    if (neverFrozen(unit as string)) fail(where, `is ${unit}, which is never frozen`);
    return unit as string;
  });
  distinct(units, `${at}.allowedUnits`);
  // A unit holds one freeze at a time.
  if (policy.maxActive > units.length) {
    fail(
      `${at}.maxActive`,
      `is ${policy.maxActive}, more than the ${units.length} units of allowedUnits`,
    );
  }
  const read: FreezePolicy = { ...policy, mode: 'approval', allowedUnits: units };
  if (fields.automatic === undefined) return read;
  if (isObject(fields.automatic) && fields.automatic.shadow !== true) {
    fail(
      `${at}.automatic.shadow`,
      'must be true: a freeze takes an automatic policy in the shadow alone, which approves nothing',
    );
  }
  const automatic = automaticOf(fields.automatic, `${at}.automatic`, policy.mode, policy, issuers, [
    'allowedUnits',
  ]);
  if (automatic.policy.fallback !== 'approval') {
    fail(
      `${at}.automatic.fallback`,
      'must be "approval": a freeze the policy declines waits for an administrator',
    );
  }
  const where = `${at}.automatic.allowedUnits`;
  const own = list(
    automatic.fields.allowedUnits ?? fail(where, 'is required'),
    where,
    MAX_UNITS,
  ).map((unit, index) => {
    if (typeof unit !== 'string' || !units.includes(unit)) {
      fail(`${where}[${index}]`, "must be one of the action's allowedUnits");
    }
    return unit as string;
  });
  distinct(own, where);
  if (automatic.policy.maxActive > own.length) {
    fail(
      `${at}.automatic.maxActive`,
      `is ${automatic.policy.maxActive}, more than the ${own.length} units of its allowedUnits`,
    );
  }
  return { ...read, automatic: { ...automatic.policy, allowedUnits: own } };
};

// The reader of each action's policy.
const ACTION_READERS: {
  [A in BrokerAction]: (
    value: unknown,
    at: string,
    issuers: ReadonlyMap<string, IssuerPolicy>,
  ) => PolicyOf<A>;
} = { 'firewall.block_ip': blockOf, 'systemd.freeze_unit': freezeOf };

// Reads the policy's text, or says which field fails.
export const parsePolicy = (
  text: string,
  users: PolicyUsers = systemUsers(),
): Result<BrokerPolicy> => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not JSON: ${errorMessage(error)}` };
  }
  const repeated = repeatedKey(text);
  if (repeated !== null) {
    return { ok: false, error: `the field "${repeated}" appears twice in one object` };
  }
  try {
    const root = object(value, 'the policy', [
      'v',
      'adapter',
      'asset',
      'clients',
      'admins',
      'issuers',
      'actions',
    ]);
    if (root.v !== 1) fail('v', 'must be 1');
    if (root.adapter !== 'nftables' && root.adapter !== 'dry-run') {
      fail('adapter', 'must be "nftables", which blocks, or "dry-run", which changes nothing');
    }
    const adapter = root.adapter as AdapterName;
    const asset = matching(
      root.asset ?? fail('asset', 'is required'),
      'asset',
      ATTESTED_NAME,
      '1 to 128 lower-case letters, digits, dots, underscores or hyphens, as the attestations name the host',
    );
    const clients = usersOf(root.clients, 'clients', users, 'client');
    const admins = usersOf(root.admins, 'admins', users, 'admin');
    // An administrator decides what a client asks: one user may not be both.
    const both = admins.find((admin) => clients.some((client) => client.uid === admin.uid));
    if (both !== undefined) {
      fail('admins', `names ${both.user}, a client too: a client may not approve its own requests`);
    }
    const { issuers, keys } = issuersOf(root.issuers);
    const given = named(root.actions ?? fail('actions', 'is required'), 'actions');
    const actions: Partial<ActionPolicies> = {};
    for (const name of Object.keys(given)) {
      if (isResponseAction(name) && !isBrokerAction(name)) {
        fail(
          'actions',
          `"${name}" is recommended to a person only: the broker does not carry it out`,
        );
      }
      if (!isBrokerAction(name)) fail('actions', `unknown action "${name}"`);
      const action = name as BrokerAction;
      Object.assign(actions, {
        [action]: ACTION_READERS[action](given[name], `actions.${name}`, issuers),
      });
    }
    if (Object.keys(actions).length === 0) fail('actions', 'must allow at least one action');
    const hash = `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
    return { ok: true, value: { adapter, asset, clients, admins, issuers, keys, actions, hash } };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, error: error.message };
    throw error;
  }
};

// The text of a policy file, opened without following a link: a regular file of `owner`, root when
// it is read by a unit, which neither its group nor others can write, with one link.
export const readPolicyFile = async (path: string, owner: number): Promise<Result<string>> => {
  let text: string;
  try {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      const refused = !info.isFile()
        ? 'is not a regular file'
        : info.uid !== owner
          ? `must belong to ${owner === 0 ? 'root' : `the user ${owner}`}`
          : (info.mode & 0o022) !== 0
            ? 'can be written by its group or by others'
            : info.nlink !== 1
              ? 'has more than one link'
              : info.size > MAX_POLICY_BYTES
                ? 'is larger than 1 MiB'
                : null;
      if (refused !== null) return { ok: false, error: `the policy ${path} ${refused}` };
      text = (await handle.readFile()).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { ok: false, error: `cannot read the policy ${path}: ${errorMessage(error)}` };
  }
  return { ok: true, value: text };
};

export const loadPolicy = async (
  path: string,
  owner = 0,
  users: PolicyUsers = systemUsers(),
): Promise<Result<BrokerPolicy>> => {
  const text = await readPolicyFile(path, owner);
  if (!text.ok) return text;
  const policy = parsePolicy(text.value, users);
  return policy.ok ? policy : { ok: false, error: `the policy ${path}: ${policy.error}` };
};
