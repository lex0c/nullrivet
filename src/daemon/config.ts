import { constants, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import {
  EFFORT_LEVELS,
  parseDuration,
  UNATTENDED_DEFAULT_TIME_LIMIT_MS,
  UsageError,
} from '../cli/args.ts';
import { errorMessage } from '../errors.ts';
import { isProviderFamily } from '../providers/resolve.ts';
import type { ProviderEffort } from '../providers/types.ts';
import { sandboxProject } from '../sandbox/bwrap.ts';
import { readEngagement, repeatedKey } from '../sandbox/engagement.ts';
import { sha256 } from '../sandbox/evidence.ts';
import { isWithinDirectory } from '../tools/paths.ts';
import { isUnattendedPreset, type UnattendedPreset } from '../tools/policy.ts';

// The daemon's configuration, validated whole before anything starts. A field it does not know,
// a key repeated in one object, a wrong type or a value out of its range is refused, and the error
// names the item, as `rules[2].batch.seconds: must be an integer from 1 to 3600`.

export interface DaemonRule {
  id: string;
  // The source of the events the rule takes.
  source: string;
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
}

export interface DaemonConfig {
  // The file read, with symbolic links resolved.
  path: string;
  concurrency: number;
  // Sessions waiting to start.
  queue: number;
  budget: { sessionsPerHour: number; tokensPerHour: number };
  // Where each session's record is appended, besides stdout.
  output?: string;
  rules: DaemonRule[];
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_RULES = 100;
const MAX_OBJECTIVE_CHARS = 16 * 1024;
const ID = /^[a-z0-9-]{1,64}$/;
export const SOURCE = /^[a-z0-9._-]{1,64}$/;
// Words of the operator: tabs and line breaks, and no other control or format character.
const NOT_TEXT = /[^\P{Cc}\t\n]|[\p{Cf}\p{Zl}\p{Zp}]/u;
// What every sandbox exposes, which the configuration and the records must stay out of.
const SYSTEM_DIRECTORY = '/usr';

class Invalid extends Error {}

const fail = (at: string, problem: string): never => {
  throw new Invalid(`${at}: ${problem}`);
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const object = (value: unknown, at: string, known: readonly string[]): Record<string, unknown> => {
  if (!isObject(value)) return fail(at, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) fail(at, `unknown field "${key}"`);
  }
  return value;
};

const integer = (value: unknown, at: string, min: number, max: number): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fail(at, `must be an integer from ${min} to ${max}`);

const optionalInteger = (
  value: unknown,
  at: string,
  min: number,
  max: number,
  fallback: number,
): number => (value === undefined ? fallback : integer(value, at, min, max));

const text = (value: unknown, at: string, max: number): string => {
  if (typeof value !== 'string' || value.trim() === '') return fail(at, 'must be a non-empty text');
  if (value.length > max) fail(at, `must be at most ${max} characters`);
  if (NOT_TEXT.test(value)) {
    fail(at, 'must not hold control or format characters other than tabs and line breaks');
  }
  return value;
};

const matching = (value: unknown, at: string, pattern: RegExp, what: string): string =>
  typeof value === 'string' && pattern.test(value) ? value : fail(at, `must be ${what}`);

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

// The real path of a file, or of its directory and its name when it does not exist yet.
const realOrPlanned = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    try {
      return resolve(realpathSync(dirname(path)), path.slice(dirname(path).length + 1));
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
  const read = await readEngagement(rule.engagement.path);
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
// path of the host, and it must not hold the configuration, the records or an evidence directory.
// Checked when the configuration is read and again before each session, since a .git created
// later in an ancestor moves the directory up.
export const exposureProblem = async (
  rule: DaemonRule,
  config: Pick<DaemonConfig, 'path' | 'output' | 'rules'>,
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
    ...config.rules.map((other): [string, string | undefined] => [
      `the evidence directory of the rule ${other.id}`,
      other.engagement?.evidence,
    ]),
  ];
  for (const [what, path] of kept) {
    if (path === undefined) continue;
    const real = realOrPlanned(path);
    if (real === null) return `the directory of ${what}, ${path}, cannot be resolved`;
    if (isWithinDirectory(exposed, real)) {
      return `the directory its sandbox exposes, ${exposed}, holds ${what}, ${path}`;
    }
  }
  return null;
};

const ruleOf = async (value: unknown, at: string, base: string): Promise<DaemonRule> => {
  const rule = object(value, at, [
    'id',
    'source',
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
  ]);
  const preset =
    typeof rule.preset === 'string' && isUnattendedPreset(rule.preset)
      ? rule.preset
      : fail(`${at}.preset`, 'must be monitor, defensive or offensive');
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
  let timeoutMs = UNATTENDED_DEFAULT_TIME_LIMIT_MS;
  if (rule.timeout !== undefined) {
    if (typeof rule.timeout !== 'string')
      fail(`${at}.timeout`, 'must be a duration such as 90s, 30m or 2h');
    try {
      timeoutMs = parseDuration(rule.timeout as string, `${at}.timeout`) ?? timeoutMs;
    } catch (error) {
      if (error instanceof UsageError) fail(`${at}.timeout`, error.message.replace(/^\S+ /, ''));
      throw error;
    }
  }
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
    const read = await readEngagement(path);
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
  return {
    id: matching(rule.id, `${at}.id`, ID, '1 to 64 lower-case letters, digits or hyphens'),
    source: matching(
      rule.source,
      `${at}.source`,
      SOURCE,
      '1 to 64 lower-case letters, digits, dots, underscores or hyphens',
    ),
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
  };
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
const outsideSystem = (path: string, at: string): void => {
  const real = realOrPlanned(path);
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
const existingOutput = (path: string): void => {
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
  if (refused !== null) fail('output', `${path} ${refused}`);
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
      'rules',
    ]);
    const budget = object(root.budget ?? fail('budget', 'is required'), 'budget', [
      'sessionsPerHour',
      'tokensPerHour',
    ]);
    if (!Array.isArray(root.rules) || root.rules.length === 0 || root.rules.length > MAX_RULES) {
      fail('rules', `must list 1 to ${MAX_RULES} rules`);
    }
    const rules: DaemonRule[] = [];
    for (const [index, rule] of (root.rules as unknown[]).entries()) {
      const parsed = await ruleOf(rule, `rules[${index}]`, base);
      if (rules.some((other) => other.id === parsed.id))
        fail(`rules[${index}].id`, `repeats ${parsed.id}`);
      rules.push(parsed);
    }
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
      },
      rules,
      ...(root.output === undefined ? {} : { output: pathIn(base, root.output, 'output') }),
    };
    // A rule whose sessions the hourly budget could never hold would wait without end.
    for (const [index, rule] of rules.entries()) {
      if (rule.maxTokens > config.budget.tokensPerHour) {
        fail(
          `rules[${index}].maxTokens`,
          'is more than budget.tokensPerHour, which could never hold a session',
        );
      }
    }
    outsideSystem(config.path, 'the configuration');
    if (config.output !== undefined) {
      outsideSystem(config.output, 'output');
      existingOutput(config.output);
    }
    for (const [index, rule] of rules.entries()) {
      const evidence = rule.engagement?.evidence;
      if (evidence !== undefined)
        outsideSystem(evidence, `rules[${index}].engagement: its evidence directory`);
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
