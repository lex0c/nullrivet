import { constants, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import {
  EFFORT_LEVELS,
  parseDuration,
  UNATTENDED_DEFAULT_MCP_CALLS,
  UNATTENDED_DEFAULT_TIME_LIMIT_MS,
  UsageError,
} from '../cli/args.ts';
import { fail, Invalid, integer, matching, object, optionalInteger } from '../config-fields.ts';
import { errorMessage } from '../errors.ts';
import { isLoopback, plainProxyProblem } from '../http-proxy.ts';
import { repeatedKey } from '../json-keys.ts';
import { type McpSandbox, mcpSandboxProblem, mcpSecrets, readMcpConfig } from '../mcp/config.ts';
import { isProviderFamily } from '../providers/resolve.ts';
import type { ProviderEffort } from '../providers/types.ts';
import {
  isAutomaticAction,
  isResponseAction,
  MAX_RESPONSE_SECONDS,
  MIN_RESPONSE_SECONDS,
  RESPONSE_ACTIONS,
  type ResponseAction,
} from '../response/actions.ts';
import { ATTESTED_NAME, SOURCE } from '../response/evidence.ts';
import { holdsPath, sandboxProject } from '../sandbox/bwrap.ts';
import { readEngagement } from '../sandbox/engagement.ts';
import { sha256 } from '../sandbox/evidence.ts';
import { hostSecrets, type Secret } from '../sandbox/redaction.ts';
import { isWithinDirectory } from '../tools/paths.ts';
import { isUnattendedPreset, UNATTENDED_PRESETS, type UnattendedPreset } from '../tools/policy.ts';
import { FINDING_SEVERITIES, type FindingSeverity } from '../tools/report-finding.ts';
import { groupDirectoryProblem } from '../unix-socket.ts';
import { overflowUid, USER_NAME, uidOf } from '../users.ts';
import { passedToSomeTask } from './task-env.ts';

// The daemon's configuration, validated whole before anything starts. A field it does not know,
// a key repeated in one object, a wrong type or a value out of its range is refused, and the error
// names the item, as `rules[2].batch.seconds: must be an integer from 1 to 3600`.

export interface DaemonRule {
  id: string;
  // A rule takes the events of its source, or runs a session every `everyMs` without events:
  // exactly one of the two.
  source?: string;
  everyMs?: number;
  preset: UnattendedPreset;
  // The working directory of its tasks, with symbolic links resolved.
  cwd: string;
  model: string;
  effort?: ProviderEffort;
  // The task of each session, the operator's words: the prompt of the task it starts.
  objective: string;
  // A session takes the events that came within `seconds` of the first, up to `events` of them
  // and `bytes` of their lines.
  batch: { events: number; seconds: number; bytes: number };
  // Events of the same source and key within this many seconds are taken once, unless one is
  // more severe.
  dedupSeconds: number;
  maxSteps?: number;
  timeoutMs: number;
  maxTokens: number;
  // The engagement of an offensive rule, which must have a window: the supervisor starts no task
  // outside it. `evidence` is its evidence directory, which no rule's sandbox may show, and
  // `sha256` the hash of the file's bytes as validated, which each session's file must still have.
  engagement?: { path: string; from: Date; until: Date; evidence?: string; sha256: string };
  vm: boolean;
  // The highest severity the rule's findings are routed as: the model read events anyone may have
  // written, and this bounds the channels such events can reach.
  maxSeverity?: FindingSeverity;
  // Whether its tasks read the project's AGENTS.md; they do not unless the project is trusted.
  agentsMd?: boolean;
  // The MCP file its tasks are given: `sha256` of its text as validated, which each session's file
  // must still have; `variables`, the credentials it names, which only this rule's tasks get; and
  // the calls a session may make.
  mcp?: { path: string; sha256: string; variables: string[]; maxCalls: number };
  // The responses its tasks may propose, each with its limits. In the recommend mode the daemon
  // checks, records and notifies each proposal, and carries none out; in the approval mode it asks
  // the response broker for the proposals it accepts, which an administrator of the broker
  // approves or not; in the automatic mode it asks the same, and lets the broker approve those its
  // own automatic policy allows. The broker decides in the narrower of its mode and the rule's.
  // An action the broker approves by an administrator alone, as a freeze, is not given in the
  // automatic mode.
  response?: {
    mode: 'recommend' | 'approval' | 'automatic';
    actions: Partial<Record<ResponseAction, RuleResponseAction>>;
  };
}

export interface RuleResponseAction {
  // The longest duration a proposal may ask.
  maxSeconds: number;
  // The least severity the event that attested the target must have, as its producer gave it: the
  // floor of the batch is not enough, since a minor event of the same batch could name any target.
  minSourceSeverity: FindingSeverity;
  // How old the observation may be when the proposal is checked.
  maxEventAgeSeconds: number;
}

// What the daemon can notify of. A failed notification is not among them: it goes to the records
// only, so that a failing channel does not notify of itself.
export const NOTIFICATION_TYPES = [
  'finding',
  'session.failed',
  'sandbox.failed',
  'evidence.corrupted',
  'alert.unconfirmed',
  'budget.exceeded',
  'scope.expired',
  'events.dropped',
  'input.closed',
  'daemon.started',
  'daemon.stopping',
  'response.recommended',
  'response.refused',
  'response.pending',
  'response.failed',
  'response.applied',
  'response.automatic',
  'response.unknown',
  'response.lost',
  'response.reverted',
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface DaemonChannel {
  id: string;
  type: 'webhook' | 'ntfy' | 'telegram';
  // Where its requests go: the webhook's URL, the ntfy server, or the Telegram Bot API server.
  url: string;
  // The ntfy topic, the last segment of the URL given.
  topic?: string;
  // The Telegram chat: its numeric id, or @ and a channel's name.
  chat?: string;
  // The value of the variable the channel names, read at the start: the webhook's HMAC key, the
  // ntfy token or the Telegram bot token. It is never written and never given to a task.
  secret?: string;
  // Notifications sent in a minute; past it they are told as one message at the minute's end.
  perMinute: number;
  // false: a finding's title, the one text of the model sent, is left out of what this channel
  // gets, which has the runtime's facts alone. A title can carry what the model read in the
  // project, which no redaction knows: a channel run by another party may be kept from it.
  modelText?: boolean;
}

// A signal sent to a check outside the host while the daemon can vouch for its pipeline: the check
// alerts when it stops.
export interface DaemonHeartbeat {
  // Where each beat is posted: the value of the variable `urlEnv` names. A check service takes the
  // URL as the credential of the check, so it is kept out of the configuration and held as one.
  url: string;
  // The HMAC key the beats are signed with, as a webhook's notifications are.
  secret?: string;
  intervalMs: number;
}

// A check outside the host that the canaries of one collector and one host renew. A canary is an
// event the operator's generator makes through the collector's real path; the check alerts when
// they stop arriving, whatever part of the path broke.
export interface DaemonCanary {
  // The canaries' `source`, in the namespace no rule may take, and their `key`, which names the
  // host or the account the canaries come from.
  source: string;
  key: string;
  // Where each signal is posted, and the key it is signed with, read as the heartbeat's are.
  url: string;
  secret?: string;
  // How old a canary may be when it arrives: an older one tells of a path that delivers late, and
  // renews nothing.
  maxAgeMs: number;
}

export interface DaemonRoute {
  events: NotificationType[];
  minSeverity?: FindingSeverity;
  channels: string[];
}

// A program allowed to write events on the attestation socket: the user it runs as, and the
// sources it may write events of, attested or not.
export interface AttestationProducer {
  user: string;
  uid: number;
  sources: string[];
}

// Active response: the host the daemon's responses are about, the socket on which the producers
// authorized to attest what their sensors observed write their events, and the socket of the
// response broker the rules of the approval mode ask, with the file where the daemon keeps the
// requests it follows across restarts; without it, a restart follows none of those asked before.
export interface DaemonResponse {
  asset: string;
  attestations: { socket: string; producers: AttestationProducer[] };
  broker?: { socket: string; followFile?: string };
}

export interface DaemonConfig {
  // The file read, with symbolic links resolved.
  path: string;
  concurrency: number;
  // Sessions waiting to start.
  queue: number;
  budget: {
    sessionsPerHour: number;
    tokensPerHour: number;
    mcpCallsPerHour?: number;
    // Where the budget is kept across restarts; without it, each start begins it again.
    file?: string;
  };
  // Where each session's record is appended, besides stdout.
  output?: string;
  // The Unix socket events are read on, besides stdin.
  socket?: string;
  rules: DaemonRule[];
  notifications?: { channels: DaemonChannel[]; routes: DaemonRoute[] };
  heartbeat?: DaemonHeartbeat;
  canaries?: DaemonCanary[];
  response?: DaemonResponse;
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_RULES = 100;
const MAX_CHANNELS = 16;
const MAX_ROUTES = 64;
const MAX_CANARIES = 256;
const MAX_URL_CHARS = 2048;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
// A credential goes in a header or in a URL's path: printable characters, without spaces.
const CREDENTIAL = /^[\x21-\x7e]+$/;
// Shorter keys can be guessed, and with one a receiver would take forged notifications.
const MIN_HMAC_KEY_CHARS = 16;
const TELEGRAM_API = 'https://api.telegram.org/';
const NTFY_TOPIC = /^[-_A-Za-z0-9]{1,64}$/;
const TELEGRAM_CHAT = /^(-?[0-9]{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;
// The bot token goes in the path of the request's URL, where a slash, a question mark or a hash
// would change where it goes.
const TELEGRAM_TOKEN = /^[0-9]{1,20}:[A-Za-z0-9_-]{1,128}$/;
const MAX_OBJECTIVE_CHARS = 16 * 1024;
// A Unix socket's path, in bytes, as the kernel's address holds it with its terminating NUL. The
// socket is made at a name of its directory of up to 13 bytes more, before it takes its path.
const MAX_SOCKET_PATH_BYTES = 107;
const MAX_SOCKET_DIRECTORY_BYTES = MAX_SOCKET_PATH_BYTES - 13;
const MIN_EVERY_MS = 60_000;
const ID = /^[a-z0-9-]{1,64}$/;
export const MAX_KEY_CHARS = 256;
// The sources of canaries: the daemon takes their events as canaries, and no rule may take them.
export const CANARY_PREFIX = 'canary.';
const CANARY_SOURCE = /^canary\.[a-z0-9._-]{1,57}$/;
// Words of the operator: tabs and line breaks, and no other control or format character.
const NOT_TEXT = /[^\P{Cc}\t\n]|[\p{Cf}\p{Zl}\p{Zp}]/u;
// What every sandbox exposes, which the configuration and the records must stay out of.
const SYSTEM_DIRECTORY = '/usr';

const text = (value: unknown, at: string, max: number): string => {
  if (typeof value !== 'string' || value.trim() === '') return fail(at, 'must be a non-empty text');
  if (value.length > max) fail(at, `must be at most ${max} characters`);
  if (NOT_TEXT.test(value)) {
    fail(at, 'must not hold control or format characters other than tabs and line breaks');
  }
  return value;
};

// A path of the configuration, relative to the directory of its file.
const pathIn = (base: string, value: unknown, at: string): string =>
  typeof value === 'string' && value !== '' && !value.includes('\0')
    ? isAbsolute(value)
      ? resolve(value)
      : resolve(base, value)
    : fail(at, 'must be a path');

// Mount points of this process's namespace, from /proc/self/mountinfo, whose fifth field is the
// mount point with spaces and a few other characters written as octal escapes.
const mountPoints = (): string[] | { error: string } => {
  let listing: string;
  try {
    listing = readFileSync('/proc/self/mountinfo', 'utf8');
  } catch (error) {
    return { error: `the mount table cannot be read: ${errorMessage(error)}` };
  }
  return listing
    .split('\n')
    .map((line) => line.split(' ')[4])
    .filter((field): field is string => field !== undefined)
    .map((field) =>
      field.replace(/\\([0-7]{3})/g, (_, code: string) =>
        String.fromCharCode(Number.parseInt(code, 8)),
      ),
    );
};

// The working directory of a rule, with symbolic links resolved.
const ruleDirectory = (path: string, at: string): string => {
  let real: string;
  try {
    real = realpathSync(path);
  } catch (error) {
    return fail(at, `cannot be resolved: ${errorMessage(error)}`);
  }
  if (!statSync(real).isDirectory()) fail(at, `is not a directory: ${real}`);
  return real;
};

// The real path of a file, or of its directory and its name when it does not exist yet. Read
// without holding the thread: it is checked before each session, and a mount that stopped
// answering would otherwise stop the daemon with it.
const realOrPlanned = async (path: string): Promise<string | null> => {
  try {
    return await realpath(path);
  } catch {
    try {
      return resolve(await realpath(dirname(path)), path.slice(dirname(path).length + 1));
    } catch {
      return null;
    }
  }
};

// Why an offensive rule's engagement is not the one validated, or null. The task reads the file
// itself; a file changed since the daemon read it would give the task a scope and a window the
// daemon never checked, and the daemon's own checks of its window and evidence would no longer
// hold of it. Checked before each session.
export const engagementChanged = async (rule: DaemonRule): Promise<string | null> => {
  if (rule.engagement === undefined) return null;
  const read = await readEngagement(rule.engagement.path, { guarded: true });
  if (!read.ok) return read.error;
  const bytes = read.value.source?.bytes;
  if (bytes === undefined) return `the engagement file ${rule.engagement.path} could not be read`;
  return sha256(bytes) === rule.engagement.sha256
    ? null
    : `the engagement file ${rule.engagement.path} changed since the daemon read it; restart the daemon to take the new one`;
};

// Why a rule's sandbox may not run now, or null. The directory a sandbox exposes is not the
// rule's working directory but the project around it, as the sandbox finds it: the nearest
// ancestor with a .git entry, or the directory itself. That directory must have no mount point
// below it, since Bubblewrap binds a directory with the mounts below it and their source can be any
// path of the host, and it must not hold the configuration, the records, the budget file, the
// follow file or an evidence directory.
// Checked when the configuration is read and again before each session, since a .git created
// later in an ancestor moves the directory up.
export const exposureProblem = async (
  rule: DaemonRule,
  config: Pick<DaemonConfig, 'path' | 'output' | 'socket' | 'rules' | 'budget' | 'response'>,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> => {
  const project = await sandboxProject(rule.cwd, env);
  if ('error' in project) return project.error;
  const exposed = project.root;
  const mounts = mountPoints();
  if (!Array.isArray(mounts)) return mounts.error;
  const below = mounts.find((mount) => mount !== exposed && isWithinDirectory(exposed, mount));
  if (below !== undefined) {
    return `the directory its sandbox exposes, ${exposed}, has a mount point below it, ${below}, whose source the sandbox would show`;
  }
  const kept: [string, string | undefined][] = [
    ['the configuration', config.path],
    ['the records file', config.output],
    // A task that could write it could begin the budget again.
    ['the budget file', config.budget.file],
    // A task that could write it could keep the daemon from recording what became of a request.
    ['the follow file', config.response?.broker?.followFile],
    // A task that could reach the socket could give the daemon events.
    ["the socket's directory", config.socket === undefined ? undefined : dirname(config.socket)],
    [
      "the attestation socket's directory",
      config.response === undefined ? undefined : dirname(config.response.attestations.socket),
    ],
    ...config.rules.map((other): [string, string | undefined] => [
      `the evidence directory of the rule ${other.id}`,
      other.engagement?.evidence,
    ]),
    // It decides which servers a task reaches and with which credentials.
    ...config.rules.map((other): [string, string | undefined] => [
      `the MCP file of the rule ${other.id}`,
      other.mcp?.path,
    ]),
  ];
  for (const [what, path] of kept) {
    if (path === undefined) continue;
    const real = await realOrPlanned(path);
    if (real === null) return `the directory of ${what}, ${path}, cannot be resolved`;
    if (await holdsPath(exposed, real)) {
      return `the directory its sandbox exposes, ${exposed}, holds ${what}, ${path}`;
    }
  }
  // A task that could reach the broker's socket could ask for responses its rule would refuse. The
  // directory is the broker's to make: while it does not exist, as before the broker is installed,
  // no sandbox can show it and the sessions go on, and the check before each session sees it once
  // it does.
  const broker =
    config.response?.broker === undefined ? undefined : dirname(config.response.broker.socket);
  const realBroker = broker === undefined ? null : await realOrPlanned(broker);
  if (realBroker !== null && (await holdsPath(exposed, realBroker))) {
    return `the directory its sandbox exposes, ${exposed}, holds the response broker's socket directory, ${broker}`;
  }
  return null;
};

// A duration as --timeout takes it: 90s, 30m, 2h.
const duration = (value: unknown, at: string): number => {
  if (typeof value !== 'string') return fail(at, 'must be a duration such as 90s, 30m or 2h');
  try {
    return parseDuration(value, at) ?? fail(at, 'must be a duration such as 90s, 30m or 2h');
  } catch (error) {
    if (error instanceof UsageError) return fail(at, error.message.replace(/^\S+ /, ''));
    throw error;
  }
};

// `mcpCallsPerHour`: the hourly budget of MCP calls, when the configuration sets one.
const ruleOf = async (
  value: unknown,
  at: string,
  base: string,
  env: Readonly<Record<string, string | undefined>>,
  mcpCallsPerHour: number | undefined,
): Promise<DaemonRule> => {
  const rule = object(value, at, [
    'id',
    'source',
    'every',
    'preset',
    'cwd',
    'model',
    'effort',
    'objective',
    'batch',
    'dedupSeconds',
    'maxSteps',
    'timeout',
    'maxTokens',
    'engagement',
    'environment',
    'vm',
    'maxSeverity',
    'agentsMd',
    'mcp',
    'response',
  ]);
  const preset =
    typeof rule.preset === 'string' && isUnattendedPreset(rule.preset)
      ? rule.preset
      : fail(`${at}.preset`, 'must be monitor, defensive or offensive');
  // Before what the preset requires: an offensive rule refuses it whatever else it has.
  const mcp =
    rule.mcp === undefined
      ? undefined
      : await ruleMcp(rule.mcp, `${at}.mcp`, base, preset, env, mcpCallsPerHour);
  const model =
    typeof rule.model === 'string' ? rule.model : fail(`${at}.model`, 'must be <family>/<model>');
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1 || !isProviderFamily(model.slice(0, slash))) {
    fail(`${at}.model`, 'must be <family>/<model>, of a known family');
  }
  const effort =
    rule.effort === undefined
      ? undefined
      : (EFFORT_LEVELS as readonly unknown[]).includes(rule.effort)
        ? (rule.effort as ProviderEffort)
        : fail(`${at}.effort`, `must be one of ${EFFORT_LEVELS.join(', ')}`);
  if ((rule.source === undefined) === (rule.every === undefined)) {
    fail(at, 'must have either a source, whose events it takes, or every, an interval to run at');
  }
  let everyMs: number | undefined;
  if (rule.every !== undefined) {
    for (const field of ['batch', 'dedupSeconds'] as const) {
      if (rule[field] !== undefined) fail(`${at}.${field}`, 'is given only with a source');
    }
    everyMs = duration(rule.every, `${at}.every`);
    if (everyMs < MIN_EVERY_MS) fail(`${at}.every`, 'must be at least 1m');
  }
  const batch =
    rule.batch === undefined
      ? { events: 1, seconds: 60, bytes: 65_536 }
      : (() => {
          const given = object(rule.batch, `${at}.batch`, ['events', 'seconds', 'bytes']);
          return {
            events: optionalInteger(given.events, `${at}.batch.events`, 1, 1000, 1),
            seconds: optionalInteger(given.seconds, `${at}.batch.seconds`, 1, 3600, 60),
            bytes: optionalInteger(given.bytes, `${at}.batch.bytes`, 1024, 131_072, 65_536),
          };
        })();
  const timeoutMs =
    rule.timeout === undefined
      ? UNATTENDED_DEFAULT_TIME_LIMIT_MS
      : duration(rule.timeout, `${at}.timeout`);
  const offensive = preset === 'offensive';
  for (const field of ['engagement', 'environment', 'vm'] as const) {
    if (!offensive && rule[field] !== undefined) {
      fail(`${at}.${field}`, 'is given only with the offensive preset');
    }
  }
  let engagement: DaemonRule['engagement'];
  if (offensive) {
    // A declaration of the operator the runtime cannot check: scope, rate and window limit where,
    // how fast and when its commands reach their targets, not what a command does to a target in
    // scope, so an offensive task nobody watches is run in laboratories only.
    if (rule.environment !== 'lab') {
      fail(
        `${at}.environment`,
        'must be "lab": an unattended offensive task runs in laboratories only',
      );
    }
    if (rule.engagement === undefined)
      fail(`${at}.engagement`, 'is required by the offensive preset');
    const path = pathIn(base, rule.engagement, `${at}.engagement`);
    const read = await readEngagement(path, { guarded: true });
    if (!read.ok) fail(`${at}.engagement`, read.error);
    const window = read.ok ? read.value.window : undefined;
    if (window === undefined) {
      fail(
        `${at}.engagement`,
        'must have a window: an unattended task is authorized only within one',
      );
    }
    const evidence = read.ok ? read.value.evidence?.dir : undefined;
    const bytes = read.ok ? read.value.source?.bytes : undefined;
    engagement = {
      path,
      from: (window as { from: Date }).from,
      until: (window as { until: Date }).until,
      ...(evidence === undefined ? {} : { evidence }),
      sha256: sha256(bytes ?? Buffer.alloc(0)),
    };
  }
  if (rule.vm !== undefined && typeof rule.vm !== 'boolean')
    fail(`${at}.vm`, 'must be true or false');
  const source =
    rule.source === undefined
      ? undefined
      : matching(
          rule.source,
          `${at}.source`,
          SOURCE,
          '1 to 64 lower-case letters, digits, dots, underscores or hyphens',
        );
  // A canary that a rule took would open a session for each, and an event that called itself a
  // canary could keep a rule from seeing it.
  if (source?.startsWith(CANARY_PREFIX)) {
    fail(
      `${at}.source`,
      `must not begin with ${CANARY_PREFIX}: the daemon takes those as canaries`,
    );
  }
  return {
    id: matching(rule.id, `${at}.id`, ID, '1 to 64 lower-case letters, digits or hyphens'),
    ...(source === undefined ? { everyMs: everyMs as number } : { source }),
    preset,
    cwd: ruleDirectory(pathIn(base, rule.cwd, `${at}.cwd`), `${at}.cwd`),
    model,
    ...(effort === undefined ? {} : { effort }),
    objective: text(rule.objective, `${at}.objective`, MAX_OBJECTIVE_CHARS),
    batch,
    dedupSeconds: optionalInteger(rule.dedupSeconds, `${at}.dedupSeconds`, 0, 86_400, 0),
    ...(rule.maxSteps === undefined
      ? {}
      : { maxSteps: integer(rule.maxSteps, `${at}.maxSteps`, 1, 10_000) }),
    timeoutMs,
    maxTokens: integer(rule.maxTokens, `${at}.maxTokens`, 1, Number.MAX_SAFE_INTEGER),
    ...(engagement === undefined ? {} : { engagement }),
    vm: rule.vm === true,
    ...(rule.maxSeverity === undefined
      ? {}
      : { maxSeverity: severity(rule.maxSeverity, `${at}.maxSeverity`) }),
    ...(rule.agentsMd === undefined
      ? {}
      : {
          agentsMd:
            typeof rule.agentsMd === 'boolean'
              ? rule.agentsMd
              : fail(`${at}.agentsMd`, 'must be true or false'),
        }),
    ...(mcp === undefined ? {} : { mcp }),
    ...(rule.response === undefined
      ? {}
      : { response: ruleResponse(rule.response, `${at}.response`, preset, source) }),
  };
};

// The responses a rule's tasks may propose. Only a rule of events may: a proposal rests on an
// address an event attested, which a periodic rule's tasks are never given.
const ruleResponse = (
  value: unknown,
  at: string,
  preset: UnattendedPreset,
  source: string | undefined,
): NonNullable<DaemonRule['response']> => {
  if (preset === 'offensive') {
    fail(at, 'is given only with the monitor or defensive preset, whose tasks watch this host');
  }
  if (source === undefined) {
    fail(at, 'is given only with a source, whose attested events a proposal rests on');
  }
  const response = object(value, at, ['mode', 'actions']);
  const mode = response.mode;
  if (mode !== 'recommend' && mode !== 'approval' && mode !== 'automatic') {
    fail(`${at}.mode`, 'must be "recommend", "approval" or "automatic"');
  }
  const given = object(response.actions ?? fail(`${at}.actions`, 'is required'), `${at}.actions`, [
    ...RESPONSE_ACTIONS,
  ]);
  const actions: Partial<Record<ResponseAction, RuleResponseAction>> = {};
  for (const [action, limits] of Object.entries(given)) {
    if (!isResponseAction(action)) continue;
    const where = `${at}.actions.${action}`;
    const fields = object(limits, where, ['maxSeconds', 'minSourceSeverity', 'maxEventAgeSeconds']);
    actions[action] = {
      maxSeconds: integer(
        fields.maxSeconds,
        `${where}.maxSeconds`,
        MIN_RESPONSE_SECONDS,
        MAX_RESPONSE_SECONDS,
      ),
      minSourceSeverity: severity(
        fields.minSourceSeverity ?? fail(`${where}.minSourceSeverity`, 'is required'),
        `${where}.minSourceSeverity`,
      ),
      maxEventAgeSeconds: integer(
        fields.maxEventAgeSeconds,
        `${where}.maxEventAgeSeconds`,
        1,
        86_400,
      ),
    };
  }
  if (Object.keys(actions).length === 0) {
    fail(`${at}.actions`, `must name one or more of ${RESPONSE_ACTIONS.join(', ')}`);
  }
  // Refused rather than asked in the approval mode in the rule's place: a rule that holds a block
  // in the automatic mode and a freeze besides would otherwise have one action decided in a mode
  // other than the one written.
  const approvedOnly = Object.keys(actions).find((action) => !isAutomaticAction(action));
  if (mode === 'automatic' && approvedOnly !== undefined) {
    fail(
      `${at}.mode`,
      `is "automatic", but ${approvedOnly} is approved by an administrator alone: the response broker never approves it on its own policy`,
    );
  }
  return { mode: mode as NonNullable<DaemonRule['response']>['mode'], actions };
};

// The MCP file of a rule, read as its tasks will read it, with the checks of the daemon's own files
// besides: one link only, since a second could be inside a directory a sandbox shows. Its servers
// must be opted in to the sandbox of the rule's preset, which offers only their read tools; the
// offensive preset refuses them, its engagement limiting the sandbox's network and not what a
// server does on the agent's behalf.
const ruleMcp = async (
  value: unknown,
  at: string,
  base: string,
  preset: UnattendedPreset,
  env: Readonly<Record<string, string | undefined>>,
  mcpCallsPerHour: number | undefined,
): Promise<NonNullable<DaemonRule['mcp']>> => {
  const sandbox = UNATTENDED_PRESETS[preset].sandbox;
  if (sandbox === 'security') {
    return fail(
      at,
      `is refused with the ${preset} preset: its engagement limits the sandbox's network, not what a server does on the agent's behalf`,
    );
  }
  const given = object(value, at, ['file', 'maxCalls']);
  const read = await readMcpConfig(pathIn(base, given.file, `${at}.file`), env, {
    singleLink: true,
  });
  if (!read.ok) return fail(`${at}.file`, read.error);
  const problem = mcpSandboxProblem(read.value, sandbox satisfies McpSandbox);
  if (problem !== null) fail(`${at}.file`, problem);
  return {
    path: read.value.path,
    sha256: read.value.sha256,
    variables: mcpSecrets(read.value).map(({ variable }) => variable),
    // By default no more than the hourly budget holds, so that a rule that leaves it out can run.
    maxCalls: optionalInteger(
      given.maxCalls,
      `${at}.maxCalls`,
      1,
      10_000,
      Math.min(UNATTENDED_DEFAULT_MCP_CALLS, mcpCallsPerHour ?? UNATTENDED_DEFAULT_MCP_CALLS),
    ),
  };
};

// The secrets the daemon holds, taken out of what it sends and of the errors it tells: the
// providers' keys, the proxy's password, the channels' credentials, the heartbeat's URL and key,
// and the credentials the rules' MCP files name, which a task can come across and put in a finding.
export const daemonSecrets = (
  config: Pick<DaemonConfig, 'rules' | 'notifications' | 'heartbeat' | 'canaries'>,
  env: Readonly<Record<string, string | undefined>>,
): Secret[] => [
  ...hostSecrets(env),
  ...(config.notifications?.channels ?? []).flatMap((channel) =>
    channel.secret === undefined
      ? []
      : [{ value: channel.secret, what: `credential of the channel ${channel.id}` }],
  ),
  ...(config.heartbeat === undefined
    ? []
    : [
        { value: config.heartbeat.url, what: 'URL of the heartbeat' },
        ...(config.heartbeat.secret === undefined
          ? []
          : [{ value: config.heartbeat.secret, what: 'key of the heartbeat' }]),
      ]),
  ...(config.canaries ?? []).flatMap((canary) => [
    { value: canary.url, what: `URL of the check of ${canary.source} ${canary.key}` },
    ...(canary.secret === undefined
      ? []
      : [{ value: canary.secret, what: `key of the check of ${canary.source} ${canary.key}` }]),
  ]),
  ...config.rules.flatMap((rule) =>
    (rule.mcp?.variables ?? []).flatMap((variable) => {
      const value = env[variable];
      return value === undefined
        ? []
        : [{ value, what: `credential of the MCP file of the rule ${rule.id}` }];
    }),
  ),
];

// Why a rule's MCP file is not the one validated, or null. The task reads the file itself; a file
// changed since the daemon read it would give the task servers, tools and credentials the daemon
// never checked. Checked before each session, as the engagement is.
export const mcpChanged = async (
  rule: DaemonRule,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> => {
  if (rule.mcp === undefined) return null;
  const read = await readMcpConfig(rule.mcp.path, env, { singleLink: true });
  if (!read.ok) return read.error;
  return read.value.sha256 === rule.mcp.sha256
    ? null
    : `the MCP file ${rule.mcp.path} changed since the daemon read it; restart the daemon to take the new one`;
};

const severity = (value: unknown, at: string): FindingSeverity =>
  (FINDING_SEVERITIES as readonly unknown[]).includes(value)
    ? (value as FindingSeverity)
    : fail(at, `must be one of ${FINDING_SEVERITIES.join(', ')}`);

// A channel's URL. Its requests carry the notifications and the channel's credential, so it is
// HTTPS, or HTTP to this host only. A user or password in it would be a credential in the
// configuration: it belongs in the channel's variable. `credentialHome` says where it goes instead.
const channelUrl = (
  value: unknown,
  at: string,
  env: Readonly<Record<string, string | undefined>>,
  credentialHome = "a credential goes in the channel's variable",
): URL => {
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS)
    return fail(at, `must be a URL of at most ${MAX_URL_CHARS} characters`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail(at, 'must be a URL');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    fail(at, 'must be an https:// URL, or an http:// one of this host');
  }
  if (url.username !== '' || url.password !== '') {
    fail(at, `must not hold a user or a password: ${credentialHome}`);
  }
  // The proxy would take the request, its credential with it, in clear, and the receiver beside
  // the daemon would never get it.
  const proxy = plainProxyProblem(url, env);
  if (proxy !== null) fail(at, proxy);
  if (url.hash !== '') fail(at, 'must not hold a fragment');
  return url;
};

// The value of the variable a channel names, read now: a variable not set is an error of the
// configuration, so that no channel sends without its credential. A variable the daemon gives its
// tasks is refused, since a channel's credential must never reach a task. The value is never
// part of an error.
const credential = (
  name: unknown,
  at: string,
  env: Readonly<Record<string, string | undefined>>,
  taskVariables: ReadonlySet<string>,
): string => {
  const variable = matching(name, at, VARIABLE, 'the name of an environment variable');
  if (passedToSomeTask(variable)) {
    fail(at, `names ${variable}, which the daemon gives its tasks; name a variable of its own`);
  }
  if (taskVariables.has(variable)) {
    fail(
      at,
      `names ${variable}, which the MCP file of a rule gives its tasks; name a variable of its own`,
    );
  }
  const value = env[variable];
  if (value === undefined || value === '') return fail(at, `the variable ${variable} is not set`);
  if (!CREDENTIAL.test(value)) {
    fail(at, `the variable ${variable} must hold printable characters only, without spaces`);
  }
  return value;
};

const CHANNEL_FIELDS = {
  webhook: ['url', 'secretEnv'],
  ntfy: ['url', 'tokenEnv'],
  telegram: ['url', 'tokenEnv', 'chat'],
} as const;

const modelTextOf = (value: unknown, at: string): { modelText?: boolean } =>
  value === undefined
    ? {}
    : { modelText: typeof value === 'boolean' ? value : fail(at, 'must be true or false') };

const channelOf = (
  value: unknown,
  at: string,
  env: Readonly<Record<string, string | undefined>>,
  taskVariables: ReadonlySet<string>,
): DaemonChannel => {
  const given = object(value, at, [
    'id',
    'type',
    'perMinute',
    'modelText',
    'url',
    'secretEnv',
    'tokenEnv',
    'chat',
  ]);
  const id = matching(given.id, `${at}.id`, ID, '1 to 64 lower-case letters, digits or hyphens');
  const type =
    given.type === 'webhook' || given.type === 'ntfy' || given.type === 'telegram'
      ? given.type
      : fail(`${at}.type`, 'must be webhook, ntfy or telegram');
  for (const field of ['url', 'secretEnv', 'tokenEnv', 'chat']) {
    if (
      given[field] !== undefined &&
      !(CHANNEL_FIELDS[type] as readonly string[]).includes(field)
    ) {
      fail(`${at}.${field}`, `is not a field of a ${type} channel`);
    }
  }
  const perMinute = optionalInteger(given.perMinute, `${at}.perMinute`, 1, 600, 10);
  const modelText = modelTextOf(given.modelText, `${at}.modelText`);
  if (type === 'webhook') {
    const url = channelUrl(given.url, `${at}.url`, env);
    if (given.secretEnv === undefined) {
      fail(
        `${at}.secretEnv`,
        'is required: the receiver checks each notification by its signature',
      );
    }
    const secret = credential(given.secretEnv, `${at}.secretEnv`, env, taskVariables);
    if (secret.length < MIN_HMAC_KEY_CHARS) {
      fail(`${at}.secretEnv`, `must name a key of at least ${MIN_HMAC_KEY_CHARS} characters`);
    }
    return { id, type, url: url.href, secret, perMinute, ...modelText };
  }
  if (type === 'ntfy') {
    const url = channelUrl(given.url, `${at}.url`, env);
    if (url.search !== '') fail(`${at}.url`, 'must not hold a query');
    const segments = url.pathname.split('/');
    const topic = segments.pop() ?? '';
    if (!NTFY_TOPIC.test(topic)) {
      fail(`${at}.url`, 'must end with its topic: 1 to 64 letters, digits, hyphens or underscores');
    }
    // A JSON message is posted to the server, the topic in its body.
    url.pathname = `${segments.join('/')}/`;
    return {
      id,
      type,
      url: url.href,
      topic,
      ...(given.tokenEnv === undefined
        ? {}
        : { secret: credential(given.tokenEnv, `${at}.tokenEnv`, env, taskVariables) }),
      perMinute,
      ...modelText,
    };
  }
  const url =
    given.url === undefined ? new URL(TELEGRAM_API) : channelUrl(given.url, `${at}.url`, env);
  if (url.search !== '') fail(`${at}.url`, 'must not hold a query');
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  if (given.tokenEnv === undefined) fail(`${at}.tokenEnv`, 'is required: it names the bot token');
  const token = credential(given.tokenEnv, `${at}.tokenEnv`, env, taskVariables);
  if (!TELEGRAM_TOKEN.test(token)) {
    fail(`${at}.tokenEnv`, 'must name a bot token, digits, a colon and letters, digits, - or _');
  }
  return {
    id,
    type,
    url: url.href,
    secret: token,
    chat: matching(
      given.chat,
      `${at}.chat`,
      TELEGRAM_CHAT,
      'a chat id such as "-100123", or a channel such as "@alerts", as a text',
    ),
    perMinute,
    ...modelText,
  };
};

const routeOf = (value: unknown, at: string, channels: readonly DaemonChannel[]): DaemonRoute => {
  const given = object(value, at, ['events', 'minSeverity', 'channels']);
  if (!Array.isArray(given.events) || given.events.length === 0)
    fail(`${at}.events`, 'must list at least one type of event');
  const events = (given.events as unknown[]).map((event, index) => {
    if (event === 'notification.failed') {
      fail(
        `${at}.events[${index}]`,
        'is never routed: a failed notification is told in the records only',
      );
    }
    return (NOTIFICATION_TYPES as readonly unknown[]).includes(event)
      ? (event as NotificationType)
      : fail(`${at}.events[${index}]`, `must be one of ${NOTIFICATION_TYPES.join(', ')}`);
  });
  if (!Array.isArray(given.channels) || given.channels.length === 0)
    fail(`${at}.channels`, 'must list at least one channel');
  const ids = (given.channels as unknown[]).map((id, index) =>
    typeof id === 'string' && channels.some((channel) => channel.id === id)
      ? id
      : fail(`${at}.channels[${index}]`, 'must be the id of a channel of notifications.channels'),
  );
  return {
    events,
    ...(given.minSeverity === undefined
      ? {}
      : { minSeverity: severity(given.minSeverity, `${at}.minSeverity`) }),
    channels: ids,
  };
};

// `taskVariables`: the credentials the MCP files of the rules give their tasks, which no channel
// may name.
const notificationsOf = (
  value: unknown,
  env: Readonly<Record<string, string | undefined>>,
  taskVariables: ReadonlySet<string>,
): NonNullable<DaemonConfig['notifications']> => {
  const given = object(value, 'notifications', ['channels', 'routes']);
  if (
    !Array.isArray(given.channels) ||
    given.channels.length === 0 ||
    given.channels.length > MAX_CHANNELS
  ) {
    fail('notifications.channels', `must list 1 to ${MAX_CHANNELS} channels`);
  }
  const channels: DaemonChannel[] = [];
  for (const [index, channel] of (given.channels as unknown[]).entries()) {
    const parsed = channelOf(channel, `notifications.channels[${index}]`, env, taskVariables);
    if (channels.some((other) => other.id === parsed.id))
      fail(`notifications.channels[${index}].id`, `repeats ${parsed.id}`);
    channels.push(parsed);
  }
  if (!Array.isArray(given.routes) || given.routes.length === 0 || given.routes.length > MAX_ROUTES)
    fail('notifications.routes', `must list 1 to ${MAX_ROUTES} routes`);
  return {
    channels,
    routes: (given.routes as unknown[]).map((route, index) =>
      routeOf(route, `notifications.routes[${index}]`, channels),
    ),
  };
};

// The URL and the key of a check outside the host, read from variables, as a channel's credential
// is: a check service such as a ping URL takes the URL itself as the credential of the check.
const checkOf = (
  given: Record<string, unknown>,
  at: string,
  env: Readonly<Record<string, string | undefined>>,
  taskVariables: ReadonlySet<string>,
): { url: string; secret?: string } => {
  if (given.urlEnv === undefined) {
    fail(`${at}.urlEnv`, 'is required: it names the variable that holds the URL of the check');
  }
  const url = channelUrl(
    credential(given.urlEnv, `${at}.urlEnv`, env, taskVariables),
    `${at}.urlEnv (${given.urlEnv})`,
    env,
    "the URL is the check's credential, and basic authentication is not supported",
  );
  const secret =
    given.secretEnv === undefined
      ? undefined
      : credential(given.secretEnv, `${at}.secretEnv`, env, taskVariables);
  if (secret !== undefined && secret.length < MIN_HMAC_KEY_CHARS) {
    fail(`${at}.secretEnv`, `must name a key of at least ${MIN_HMAC_KEY_CHARS} characters`);
  }
  return { url: url.href, ...(secret === undefined ? {} : { secret }) };
};

const heartbeatOf = (
  value: unknown,
  env: Readonly<Record<string, string | undefined>>,
  taskVariables: ReadonlySet<string>,
): DaemonHeartbeat => {
  const given = object(value, 'heartbeat', ['urlEnv', 'secretEnv', 'intervalSeconds']);
  return {
    ...checkOf(given, 'heartbeat', env, taskVariables),
    // At least three times an attempt's 10 seconds, so that one beat ends before the next is due.
    intervalMs:
      optionalInteger(given.intervalSeconds, 'heartbeat.intervalSeconds', 30, 3600, 60) * 1000,
  };
};

const canariesOf = (
  value: unknown,
  env: Readonly<Record<string, string | undefined>>,
  taskVariables: ReadonlySet<string>,
): DaemonCanary[] => {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CANARIES) {
    fail('canaries', `must list 1 to ${MAX_CANARIES} checks`);
  }
  const canaries: DaemonCanary[] = [];
  for (const [index, entry] of (value as unknown[]).entries()) {
    const at = `canaries[${index}]`;
    const given = object(entry, at, ['source', 'key', 'urlEnv', 'secretEnv', 'maxAgeSeconds']);
    const source = matching(
      given.source,
      `${at}.source`,
      CANARY_SOURCE,
      `${CANARY_PREFIX} followed by 1 to 57 lower-case letters, digits, dots, underscores or hyphens`,
    );
    const key = text(given.key, `${at}.key`, MAX_KEY_CHARS);
    const repeated = canaries.findIndex((other) => other.source === source && other.key === key);
    if (repeated !== -1) fail(at, `repeats the source and the key of canaries[${repeated}]`);
    canaries.push({
      source,
      key,
      ...checkOf(given, at, env, taskVariables),
      maxAgeMs: optionalInteger(given.maxAgeSeconds, `${at}.maxAgeSeconds`, 60, 86_400, 600) * 1000,
    });
  }
  return canaries;
};

// Each check has a URL of its own: through one URL, the signals of one would renew the other, and
// a path that broke would go unseen. Through a channel's URL, every notification would renew it.
// Only the same URL is told: two URLs the check's service takes as one, as with a slash at the end,
// the daemon cannot know of.
const distinctChecks = (
  config: Pick<DaemonConfig, 'heartbeat' | 'canaries' | 'notifications'>,
): void => {
  const checks = [
    ...(config.heartbeat === undefined ? [] : [{ at: 'heartbeat', url: config.heartbeat.url }]),
    ...(config.canaries ?? []).map((canary, index) => ({
      at: `canaries[${index}]`,
      url: canary.url,
    })),
  ];
  for (const [index, check] of checks.entries()) {
    const first = checks.findIndex((other) => other.url === check.url);
    if (first !== index) {
      fail(
        `${check.at}.urlEnv`,
        `holds the URL of ${checks[first]?.at}.urlEnv: each check needs a URL of its own`,
      );
    }
    const channel = config.notifications?.channels.find((other) => other.url === check.url);
    if (channel !== undefined) {
      fail(
        `${check.at}.urlEnv`,
        `holds the URL of the channel ${channel.id}: its notifications would renew the check`,
      );
    }
  }
};

// The file, opened without following a link: a regular file of this user, which neither the
// group nor others can write, since it decides what runs, where and with which credentials. A
// second link to it could be inside a project, where a sandbox would show it.
const readConfigFile = async (path: string): Promise<Result<{ text: string; real: string }>> => {
  try {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      const refused = !info.isFile()
        ? 'is not a regular file'
        : info.uid !== process.getuid?.()
          ? 'belongs to another user'
          : (info.mode & 0o022) !== 0
            ? 'can be written by its group or by others'
            : info.nlink !== 1
              ? 'has more than one link'
              : info.size > MAX_CONFIG_BYTES
                ? 'is larger than 1 MiB'
                : null;
      if (refused !== null)
        return { ok: false, error: `the daemon configuration ${path} ${refused}` };
      const text = (await handle.readFile()).toString('utf8');
      return { ok: true, value: { text, real: realpathSync(path) } };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return {
      ok: false,
      error: `cannot read the daemon configuration ${path}: ${errorMessage(error)}`,
    };
  }
};

// A path every sandbox would show: under the system directories they all expose read-only.
const outsideSystem = async (path: string, at: string): Promise<void> => {
  const real = await realOrPlanned(path);
  if (real === null) {
    fail(at, 'its directory cannot be resolved');
    return;
  }
  if (isWithinDirectory(SYSTEM_DIRECTORY, real)) {
    fail(at, `is under ${SYSTEM_DIRECTORY}, which every sandbox shows`);
  }
};

// A records file that exists already is checked as the daemon opens it, so that --check refuses
// what a run would: a regular file of this user, unreadable by its group and others, with one
// link. The daemon checks it again on the descriptor it opens.
const existingFile = (path: string, at: string): void => {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch {
    return;
  }
  const refused = !info.isFile()
    ? 'is not a regular file'
    : info.uid !== process.getuid?.()
      ? 'belongs to another user'
      : (info.mode & 0o077) !== 0
        ? 'can be read or written by its group or by others'
        : info.nlink !== 1
          ? 'has more than one link'
          : null;
  if (refused !== null) fail(at, `${path} ${refused}`);
};

// The directory of a file the daemon keeps, as the budget file, where the daemon replaces it: one
// of this user that neither its group nor others can write, who could otherwise put a file of
// their own in its place.
const keptDirectory = (path: string, at: string): void => {
  const directory = dirname(path);
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(realpathSync(directory));
  } catch (error) {
    fail(at, `its directory ${directory} cannot be resolved: ${errorMessage(error)}`);
    return;
  }
  const refused = !info.isDirectory()
    ? 'is not a directory'
    : info.uid !== process.getuid?.()
      ? 'belongs to another user'
      : (info.mode & 0o022) !== 0
        ? 'can be written by its group or by others'
        : null;
  if (refused !== null) fail(at, `its directory ${directory} ${refused}`);
};

// Why the directory of the socket cannot hold it, or null; one that does not exist yet is made by
// the daemon. Only this user may reach the socket, and its directory says so: a directory, not a
// link, of this user, that neither its group nor others can enter.
export const socketDirectoryProblem = (directory: string): string | null => {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(directory);
  } catch {
    return null;
  }
  return !info.isDirectory()
    ? `the socket's directory ${directory} is not a directory`
    : info.uid !== process.getuid?.()
      ? `the socket's directory ${directory} belongs to another user`
      : (info.mode & 0o077) !== 0
        ? `the socket's directory ${directory} can be entered by its group or by others; give it mode 0700`
        : null;
};

// Why the directory of the attestation socket cannot hold it, or null. The producers are other
// users, so it cannot be a directory only this user enters, and the daemon does not make it: root
// makes it, as systemd-tmpfiles does, of this user and the producers' group, with the set-group-id
// bit, so that the socket takes that group. The group enters it and others do not; neither may
// write to it, which would let them put a socket of their own at its path.
export const attestationDirectoryProblem = (directory: string): string | null =>
  groupDirectoryProblem(directory, "the attestation socket's directory", "the producers' group");

const MAX_PRODUCERS = 16;
const MAX_PRODUCER_SOURCES = 64;

const producerOf = (value: unknown, at: string): AttestationProducer => {
  const producer = object(value, at, ['user', 'sources']);
  const user = matching(producer.user, `${at}.user`, USER_NAME, 'a user name');
  let uid: number | null;
  try {
    uid = uidOf(user);
  } catch (error) {
    return fail(`${at}.user`, `cannot be resolved: ${errorMessage(error)}`);
  }
  if (uid === null) fail(`${at}.user`, `names no user: ${user}`);
  // A producer reads what an attacker may have written, as every shim does.
  if (uid === 0) fail(`${at}.user`, 'is root; run the producer as a user without privileges');
  if (uid === process.getuid?.()) {
    fail(
      `${at}.user`,
      "is the daemon's own user, which every other program of that user, the other shims among them, could attest as; run the producer as a user of its own",
    );
  }
  if (uid === overflowUid()) {
    fail(
      `${at}.user`,
      'is the overflow user, which the kernel gives the processes of other user namespaces',
    );
  }
  if (
    !Array.isArray(producer.sources) ||
    producer.sources.length === 0 ||
    producer.sources.length > MAX_PRODUCER_SOURCES
  ) {
    fail(`${at}.sources`, `must list 1 to ${MAX_PRODUCER_SOURCES} sources`);
  }
  const sources = (producer.sources as unknown[]).map((source, index) => {
    const name = matching(
      source,
      `${at}.sources[${index}]`,
      SOURCE,
      '1 to 64 lower-case letters, digits, dots, underscores or hyphens',
    );
    if (name.startsWith(CANARY_PREFIX)) {
      fail(`${at}.sources[${index}]`, `is a canary's source, which ${CANARY_PREFIX} begins`);
    }
    return name;
  });
  const repeated = sources.find((source, index) => sources.indexOf(source) !== index);
  if (repeated !== undefined) fail(`${at}.sources`, `repeats ${repeated}`);
  return { user, uid: uid as number, sources };
};

const responseOf = (value: unknown, base: string): DaemonResponse => {
  const response = object(value, 'response', ['asset', 'attestations', 'broker']);
  const asset = matching(
    response.asset ?? fail('response.asset', 'is required'),
    'response.asset',
    ATTESTED_NAME,
    '1 to 128 lower-case letters, digits, dots, underscores or hyphens, beginning with a letter or a digit',
  );
  const attestations = object(
    response.attestations ?? fail('response.attestations', 'is required'),
    'response.attestations',
    ['socket', 'producers'],
  );
  const socket = pathIn(
    base,
    attestations.socket ?? fail('response.attestations.socket', 'is required'),
    'response.attestations.socket',
  );
  if (
    !Array.isArray(attestations.producers) ||
    attestations.producers.length === 0 ||
    attestations.producers.length > MAX_PRODUCERS
  ) {
    fail('response.attestations.producers', `must list 1 to ${MAX_PRODUCERS} producers`);
  }
  const producers = (attestations.producers as unknown[]).map((producer, index) =>
    producerOf(producer, `response.attestations.producers[${index}]`),
  );
  const twice = producers.findIndex((producer, index) =>
    producers.slice(0, index).some((other) => other.uid === producer.uid),
  );
  if (twice !== -1) {
    fail(
      `response.attestations.producers[${twice}].user`,
      'names a user another producer names: list its sources once',
    );
  }
  if (response.broker === undefined) return { asset, attestations: { socket, producers } };
  const broker = object(response.broker, 'response.broker', ['socket', 'followFile']);
  return {
    asset,
    attestations: { socket, producers },
    broker: {
      socket: pathIn(
        base,
        broker.socket ?? fail('response.broker.socket', 'is required'),
        'response.broker.socket',
      ),
      ...(broker.followFile === undefined
        ? {}
        : { followFile: pathIn(base, broker.followFile, 'response.broker.followFile') }),
    },
  };
};

export const loadConfig = async (
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Result<DaemonConfig>> => {
  const file = await readConfigFile(path);
  if (!file.ok) return file;
  let value: unknown;
  try {
    value = JSON.parse(file.value.text);
  } catch (error) {
    return {
      ok: false,
      error: `the daemon configuration ${path} is not JSON: ${errorMessage(error)}`,
    };
  }
  const repeated = repeatedKey(file.value.text);
  if (repeated !== null) {
    return {
      ok: false,
      error: `the daemon configuration ${path}: the field "${repeated}" appears twice in one object`,
    };
  }
  const base = dirname(file.value.real);
  try {
    const root = object(value, 'the configuration', [
      'concurrency',
      'queue',
      'budget',
      'output',
      'socket',
      'rules',
      'notifications',
      'heartbeat',
      'canaries',
      'response',
    ]);
    const budget = object(root.budget ?? fail('budget', 'is required'), 'budget', [
      'sessionsPerHour',
      'tokensPerHour',
      'mcpCallsPerHour',
      'file',
    ]);
    if (!Array.isArray(root.rules) || root.rules.length === 0 || root.rules.length > MAX_RULES) {
      fail('rules', `must list 1 to ${MAX_RULES} rules`);
    }
    const mcpCallsPerHour =
      budget.mcpCallsPerHour === undefined
        ? undefined
        : integer(budget.mcpCallsPerHour, 'budget.mcpCallsPerHour', 1, 1_000_000);
    const rules: DaemonRule[] = [];
    for (const [index, rule] of (root.rules as unknown[]).entries()) {
      const parsed = await ruleOf(rule, `rules[${index}]`, base, env, mcpCallsPerHour);
      if (rules.some((other) => other.id === parsed.id))
        fail(`rules[${index}].id`, `repeats ${parsed.id}`);
      rules.push(parsed);
    }
    // The credentials the MCP files of the rules give their tasks, which neither a channel nor a
    // check may name.
    const taskVariables = new Set(rules.flatMap((rule) => rule.mcp?.variables ?? []));
    const config: DaemonConfig = {
      path: file.value.real,
      concurrency: optionalInteger(root.concurrency, 'concurrency', 1, 16, 1),
      queue: optionalInteger(root.queue, 'queue', 1, 10_000, 256),
      budget: {
        sessionsPerHour: integer(budget.sessionsPerHour, 'budget.sessionsPerHour', 1, 100_000),
        tokensPerHour: integer(
          budget.tokensPerHour,
          'budget.tokensPerHour',
          1,
          Number.MAX_SAFE_INTEGER,
        ),
        ...(mcpCallsPerHour === undefined ? {} : { mcpCallsPerHour }),
        ...(budget.file === undefined ? {} : { file: pathIn(base, budget.file, 'budget.file') }),
      },
      rules,
      ...(root.output === undefined ? {} : { output: pathIn(base, root.output, 'output') }),
      ...(root.socket === undefined ? {} : { socket: pathIn(base, root.socket, 'socket') }),
      ...(root.notifications === undefined
        ? {}
        : {
            notifications: notificationsOf(root.notifications, env, taskVariables),
          }),
      ...(root.heartbeat === undefined
        ? {}
        : { heartbeat: heartbeatOf(root.heartbeat, env, taskVariables) }),
      ...(root.canaries === undefined
        ? {}
        : { canaries: canariesOf(root.canaries, env, taskVariables) }),
      ...(root.response === undefined ? {} : { response: responseOf(root.response, base) }),
    };
    distinctChecks(config);
    for (const [index, rule] of rules.entries()) {
      if (rule.response === undefined) continue;
      const producers = config.response?.attestations.producers;
      if (producers === undefined) {
        fail(
          `rules[${index}].response`,
          'needs response.attestations, the producers whose attested events a proposal rests on',
        );
      }
      if (!producers?.some((producer) => producer.sources.includes(rule.source as string))) {
        fail(
          `rules[${index}].response`,
          `needs a producer of the source ${rule.source} in response.attestations.producers, since a proposal rests on an attested event`,
        );
      }
      if (rule.response.mode !== 'recommend' && config.response?.broker === undefined) {
        fail(
          `rules[${index}].response.mode`,
          `is "${rule.response.mode}", which needs response.broker, the response broker the daemon asks`,
        );
      }
    }
    // A rule whose sessions the hourly budget could never hold would wait without end.
    for (const [index, rule] of rules.entries()) {
      if (rule.maxTokens > config.budget.tokensPerHour) {
        fail(
          `rules[${index}].maxTokens`,
          'is more than budget.tokensPerHour, which could never hold a session',
        );
      }
      const calls = config.budget.mcpCallsPerHour;
      if (rule.mcp !== undefined && calls !== undefined && rule.mcp.maxCalls > calls) {
        fail(
          `rules[${index}].mcp.maxCalls`,
          'is more than budget.mcpCallsPerHour, which could never hold a session',
        );
      }
    }
    await outsideSystem(config.path, 'the configuration');
    if (config.output !== undefined) {
      await outsideSystem(config.output, 'output');
      existingFile(config.output, 'output');
    }
    // The daemon replaces the files it keeps whole, one it cannot read included: neither one nor
    // its lock may be a file of the configuration, or the other kept file or its lock.
    const keptFiles: [string, string, string | undefined][] = [
      ['budget.file', 'the budget file', config.budget.file],
      ['response.broker.followFile', 'the follow file', config.response?.broker?.followFile],
    ];
    for (const [at, , file] of keptFiles) {
      if (file === undefined) continue;
      await outsideSystem(file, at);
      keptDirectory(file, at);
      const others: [string, string | undefined][] = [
        ['the configuration', config.path],
        ['the records file', config.output],
        ['the socket', config.socket],
        ["the socket's lock", config.socket === undefined ? undefined : `${config.socket}.lock`],
        ['the attestation socket', config.response?.attestations.socket],
        [
          "the attestation socket's lock",
          config.response === undefined ? undefined : `${config.response.attestations.socket}.lock`,
        ],
        ...rules.map((rule, index): [string, string | undefined] => [
          `the engagement file of rules[${index}]`,
          rule.engagement?.path,
        ]),
        ...rules.map((rule, index): [string, string | undefined] => [
          `the MCP file of rules[${index}]`,
          rule.mcp?.path,
        ]),
        ...keptFiles
          .filter(([other]) => other !== at)
          .flatMap(([, what, path]): [string, string | undefined][] => [
            [what, path],
            [`the lock of ${what}`, path === undefined ? undefined : `${path}.lock`],
          ]),
      ];
      const lock = `${file}.lock`;
      const own: [string, string][] = [
        ['', file],
        [`its lock ${lock} `, lock],
      ];
      for (const [which, path] of own) {
        const real = await realOrPlanned(path);
        if (real === null) continue;
        for (const [what, other] of others) {
          if (other !== undefined && real === (await realOrPlanned(other)))
            fail(at, `${which}is ${what}`);
        }
      }
    }
    if (config.socket !== undefined) {
      if (
        Buffer.byteLength(config.socket) > MAX_SOCKET_PATH_BYTES ||
        Buffer.byteLength(dirname(config.socket)) > MAX_SOCKET_DIRECTORY_BYTES
      ) {
        fail(
          'socket',
          `must be at most ${MAX_SOCKET_PATH_BYTES} bytes, in a directory of at most ${MAX_SOCKET_DIRECTORY_BYTES}, as a Unix socket's path is`,
        );
      }
      // The daemon makes the socket's directory, which may not exist yet: its parent must.
      await outsideSystem(dirname(config.socket), 'socket');
      const problem = socketDirectoryProblem(dirname(config.socket));
      if (problem !== null) fail('socket', problem);
    }
    if (config.response !== undefined) {
      const { socket } = config.response.attestations;
      const at = 'response.attestations.socket';
      if (
        Buffer.byteLength(socket) > MAX_SOCKET_PATH_BYTES ||
        Buffer.byteLength(dirname(socket)) > MAX_SOCKET_DIRECTORY_BYTES
      ) {
        fail(
          at,
          `must be at most ${MAX_SOCKET_PATH_BYTES} bytes, in a directory of at most ${MAX_SOCKET_DIRECTORY_BYTES}, as a Unix socket's path is`,
        );
      }
      await outsideSystem(dirname(socket), at);
      const problem = attestationDirectoryProblem(dirname(socket));
      if (problem !== null) fail(at, problem);
      // The broker's socket is the broker's to make, and may not exist yet: only its path is checked.
      const broker = config.response.broker?.socket;
      if (broker !== undefined && Buffer.byteLength(broker) > MAX_SOCKET_PATH_BYTES) {
        fail(
          'response.broker.socket',
          `must be at most ${MAX_SOCKET_PATH_BYTES} bytes, as a Unix socket's path is`,
        );
      }
    }
    for (const [index, rule] of rules.entries()) {
      const evidence = rule.engagement?.evidence;
      if (evidence !== undefined)
        await outsideSystem(evidence, `rules[${index}].engagement: its evidence directory`);
      if (rule.mcp !== undefined) await outsideSystem(rule.mcp.path, `rules[${index}].mcp.file`);
    }
    // A rule's evidence logs hold the commands and outputs of its sessions, and the records hold
    // every session's findings: no rule's sandbox may show them, nor the configuration.
    for (const [index, rule] of rules.entries()) {
      const problem = await exposureProblem(rule, config, env);
      if (problem !== null) fail(`rules[${index}].cwd`, problem);
    }
    return { ok: true, value: config };
  } catch (error) {
    if (error instanceof Invalid)
      return { ok: false, error: `the daemon configuration ${path}: ${error.message}` };
    throw error;
  }
};
