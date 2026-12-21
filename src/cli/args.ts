import { type ParseArgsOptionsConfig, parseArgs } from 'node:util';
import { MAX_TIME_LIMIT_MS } from '../agent/agent.ts';
import {
  DEFAULT_INVESTIGATION,
  INVESTIGATION_LEVELS,
  type InvestigationLevel,
  isInvestigationLevel,
} from '../agent/investigation.ts';
import { DAEMON_USAGE } from '../daemon/usage.ts';
import { errorMessage } from '../errors.ts';
import type { ProviderEffort } from '../providers/types.ts';
import { ADVISORY_ID } from '../sandbox/vm/advisories.ts';
import {
  EXECUTION_MODE_NAMES,
  type ExecutionMode,
  isExecutionMode,
  isSandboxProfile,
  isUnattendedPreset,
  SANDBOX_PROFILE_NAMES,
  type SandboxProfile,
  UNATTENDED_PRESETS,
  type UnattendedPreset,
} from '../tools/policy.ts';
import { parseVersion } from '../update/release.ts';
import type { UpdateRequest } from '../update/update.ts';

export const EFFORT_LEVELS: readonly ProviderEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface CliConfig {
  model: string | undefined;
  effort: ProviderEffort | undefined;
  mode: ExecutionMode;
  sandbox: SandboxProfile | undefined;
  // The engagement file of the security profile, as given.
  engagement: string | undefined;
  // The SHA-256 the engagement file must have, given by a caller that checked it.
  engagementSha256: string | undefined;
  // The security profile's commands run in a virtual machine, with the host's kernel or this one.
  vm: boolean;
  vmKernel: string | undefined;
  // Flaws of QEMU the operator says its build holds the fix of, which its release does not show.
  vmQemuFixed: string[];
  apply: boolean;
  // The task runs without a user, with the mode and the profile of this preset.
  unattended: UnattendedPreset | undefined;
  // How the unattended task investigates: the level given, or the default; undefined for a task
  // that is not unattended.
  investigate: InvestigationLevel | undefined;
  // The MCP file, as given: the servers the session reaches and the tools it may call.
  mcp: string | undefined;
  // The MCP calls a session may make, every server's together; no limit when undefined.
  maxMcpCalls: number | undefined;
  // The SHA-256 the MCP file must have as it is read, as a caller that checked it gives it.
  mcpSha256: string | undefined;
  // List the tools of the MCP file's servers instead of running.
  listMcpTools: boolean;
  cwd: string;
  json: boolean;
  agentsMd: boolean;
  maxSteps: number | undefined;
  maxTokens: number | undefined;
  timeLimitMs: number | undefined;
  session: string | undefined;
  contextWindow: number | undefined;
  maxOutput: number | undefined;
  prompt: string;
  help: boolean;
  version: boolean;
  listModels: boolean;
  // An evidence log to check instead of running, with the final hash kept elsewhere when given.
  verifyEvidence: string | undefined;
  expectedHash: string | undefined;
  update: UpdateRequest | undefined;
  // Check the host and the environment for this configuration instead of running.
  doctor: boolean;
  // With --doctor: --check-update, one of its checks rather than a command of its own.
  doctorChecksUpdate: boolean;
  // With --doctor: the settings of the environment that a run would refuse, read as unset.
  settingProblems: SettingProblem[];
}

export interface SettingProblem {
  variable: string;
  message: string;
  // A flag of this invocation takes the variable's place, so a run with it does not read it.
  overridden: boolean;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

// A value refused, with what was expected kept apart from what was given: a report that must not
// repeat a value, since one given by mistake can hold a credential, still says what it needed.
class InvalidValue extends UsageError {
  readonly withoutValue: string;

  constructor(setting: string, expected: string, value: string) {
    super(`${setting} must be ${expected}, got '${value}'`);
    this.withoutValue = `${setting} must be ${expected}`;
  }
}

// Printed after a usage error instead of the whole help, which would push the error off screen.
export const USAGE_HINT = "Run 'nullrivet --help' for the options.";

const OPTIONS = {
  model: { type: 'string', short: 'm' },
  effort: { type: 'string', short: 'e' },
  permission: { type: 'string', short: 'p' },
  sandbox: { type: 'string' },
  engagement: { type: 'string' },
  'engagement-sha256': { type: 'string' },
  vm: { type: 'boolean' },
  'vm-kernel': { type: 'string' },
  'vm-qemu-fixed': { type: 'string' },
  apply: { type: 'boolean' },
  unattended: { type: 'string' },
  investigate: { type: 'string' },
  mcp: { type: 'string' },
  'list-mcp-tools': { type: 'boolean' },
  'max-mcp-calls': { type: 'string' },
  'mcp-sha256': { type: 'string' },
  cwd: { type: 'string', short: 'C' },
  json: { type: 'boolean' },
  'no-agents': { type: 'boolean' },
  'max-steps': { type: 'string' },
  'max-tokens': { type: 'string' },
  timeout: { type: 'string' },
  session: { type: 'string' },
  'context-window': { type: 'string' },
  'max-output': { type: 'string' },
  'list-models': { type: 'boolean' },
  'verify-evidence': { type: 'string' },
  'expected-hash': { type: 'string' },
  update: { type: 'boolean' },
  'update-to': { type: 'string' },
  'check-update': { type: 'boolean' },
  'allow-unverified': { type: 'boolean' },
  doctor: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const satisfies ParseArgsOptionsConfig;

// The long name of a known option, given by its short one. Its value can always be given as
// --name=<value>; a short one followed by `=` would take the `=` as part of its value.
const longName = (option: string): string => {
  const short = /^-(\w)$/.exec(option)?.[1];
  const name = Object.entries(OPTIONS).find(
    ([, config]) => 'short' in config && config.short === short,
  )?.[0];
  return name === undefined ? option : `--${name}`;
};

// parseArgs gives a code but not the option, so the option is read from its message. An unknown
// option is quoted whole, up to the sentence after it, since it can hold any character; Bun names
// a short option of a group without its dash.
const unknownOption = (message: string): string | null => {
  const quoted = /'([\s\S]*?)'\. To specify/.exec(message)?.[1];
  if (quoted === undefined || quoted === '') return null;
  return quoted.startsWith('-') ? quoted : `-${quoted}`;
};

// A known option, which an invalid value names by its long name, its short one, or both.
const knownOption = (message: string): string | null => {
  const quoted = /'([^']+)'/.exec(message)?.[1];
  if (quoted === undefined) return null;
  return /--[\w-]+/.exec(quoted)?.[0] ?? longName(quoted);
};

// The errors of parseArgs in the wording of the other usage errors. An error it words in a way
// not recognized here keeps its own message, on one line.
const parseArgsMessage = (error: unknown, argv: readonly string[]): string => {
  const message = errorMessage(error);
  const code = (error as { code?: unknown }).code;
  if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const unknown = unknownOption(message);
    // The entry point starts the daemon only when its first argument is exactly --daemon.
    if (unknown === '--daemon') {
      return argv[0]?.startsWith('--daemon=')
        ? `--daemon takes its file as the next argument: ${DAEMON_USAGE}`
        : `--daemon must be the first argument: ${DAEMON_USAGE}`;
    }
    if (unknown !== null) {
      return `unknown option ${unknown}; a prompt that starts with '-' goes after --`;
    }
  }
  const option = knownOption(message);
  if (option !== null && code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
    if (message.includes('does not take an argument')) return `${option} takes no value`;
    if (message.includes('argument missing')) return `${option} needs a value`;
    if (message.includes('ambiguous')) {
      return `${option} needs a value; one that starts with '-' is given as ${option}=<value>`;
    }
  }
  return message.replace(/\s+/g, ' ').trim();
};

// --update, --update-to or --check-update, one of them at most, and what goes with it. None runs a
// task, so a prompt is refused rather than dropped.
const parseUpdate = (
  values: Record<string, string | boolean | undefined>,
  updateTo: string | undefined,
  positionals: readonly string[],
): UpdateRequest | undefined => {
  const given = [
    values.update === true ? '--update' : null,
    updateTo === undefined ? null : '--update-to',
    values['check-update'] === true ? '--check-update' : null,
  ].filter((flag) => flag !== null);
  const allowUnverified = values['allow-unverified'] === true;
  if (allowUnverified && !given.some((flag) => flag === '--update' || flag === '--update-to')) {
    throw new UsageError(
      '--allow-unverified needs --update or --update-to, whose download it lets install unverified',
    );
  }
  if (given.length === 0) return undefined;
  if (given.length > 1) throw new UsageError(`${given.join(' and ')} cannot be given together`);
  if (positionals.length > 0) throw new UsageError(`${given[0]} runs no task, and takes no prompt`);
  if (updateTo !== undefined) {
    const version = updateTo.replace(/^v/, '');
    if (parseVersion(version) === null) {
      throw new UsageError(
        `--update-to needs a release's version, such as 1.7.0, not '${updateTo}'`,
      );
    }
    return { kind: 'version', version, allowUnverified };
  }
  return values.update === true ? { kind: 'latest', allowUnverified } : { kind: 'check' };
};

export const USAGE = `Usage: nullrivet [options] [prompt...]
       ${DAEMON_USAGE}

With a prompt, runs the task and exits. Without one, in a terminal and without --json, starts
an interactive session. Text piped on stdin is appended to the prompt, or is the prompt when
none is given. --daemon runs unattended tasks for the events it reads on stdin or on a socket,
and for rules that run at an interval.

Options:
  -m, --model <id>            Model as <family>/<model>, e.g. anthropic/claude-sonnet-5-5
  -e, --effort <level>        Reasoning effort: ${EFFORT_LEVELS.join(', ')}
  -p, --permission <mode>     auto (default), readonly, or ask, where each change and command
                              waits for the operator's approval (interactive session only)
      --sandbox <profile>     Run the tools in a sandbox (Linux, Bubblewrap): inspect;
                              workspace, where changes to the project stay in the sandbox;
                              or security, with the network of an engagement's scope
      --engagement <file>     With --sandbox security: the engagement file, which sets the
                              destinations the sandbox may reach, and when
      --engagement-sha256 <hash>
                              With --engagement: the SHA-256 the file must have, checked on
                              what is read; a file with another is refused
      --vm                    With --sandbox security: run the commands in a virtual machine
                              with a kernel of its own (Linux x86-64, KVM and QEMU)
      --vm-kernel <file>      With --vm: the guest's kernel, the host's own otherwise
      --vm-qemu-fixed <ids>   With --vm: flaws of QEMU or of the libslirp it runs, as CVE
                              identifiers separated by commas, whose fix the distribution's
                              build holds though its version predates it
      --apply                 With --sandbox workspace: apply the task's changes to the
                              project if it finishes; without it they are shown and discarded
      --unattended <preset>   Run the task without a user, with the mode and sandbox of the
                              preset: monitor (readonly, inspect), defensive (auto, inspect)
                              or offensive (auto, security, with an engagement that has a
                              window); findings are recorded with report_finding
      --investigate <level>   With --unattended: how the task investigates. lines (the
                              default): the lines read_file returns are numbered; none:
                              they are not
      --mcp <file>            Offer the tools of the MCP servers this file allows, each with
                              the definition it approves; in the inspect or workspace sandbox,
                              --unattended monitor and defensive included, only the read tools
                              of HTTP servers the file opts in to it (not with --sandbox
                              security or --unattended offensive)
      --mcp-sha256 <hash>     With --mcp: the SHA-256 the file must have, checked on what is
                              read; a file with another is refused
      --max-mcp-calls <n>     With --mcp: the calls a session may make to its servers, all of
                              them together; 50 with --unattended
      --list-mcp-tools        With --mcp: list every tool of its servers with the hash of its
                              definition, for review, and exit
  -C, --cwd <dir>             Starting directory (does not restrict file access)
      --json                  Emit agent events as NDJSON on stdout
      --no-agents             Do not load AGENTS.md project instructions
      --max-steps <n>         Maximum model requests per task and per subagent
      --max-tokens <n>        Tokens a task may spend, and each subagent apart: prompt, cache
                              and answer of every request, summaries included
      --timeout <time>        Time limit per task and per subagent: 90s, 30m, 2h (seconds
                              without a unit)
      --session <file>        Save the conversation to this file, continuing it if it exists
      --context-window <n>    Override the model context window
      --max-output <n>        Override the model output token limit
      --list-models           List the models of the built-in catalog
      --verify-evidence <file>
                              Check an evidence log and the copies beside it, and print its
                              final hash: exit 0 when complete, 4 when consistent but
                              incomplete, 1 when corrupted
      --expected-hash <sha256>
                              With --verify-evidence: the final hash kept apart from the log,
                              which the log's must be
      --update                Replace this executable with the latest release, once its
                              checksum, its provenance (verified with gh) and its version
                              are checked
      --update-to <version>   The same with a given release, an earlier one included
      --check-update          Say whether a later release exists: exit 0 when none, 4 when one.
                              With --doctor, one of its checks, with the doctor's exit codes
      --allow-unverified      With --update or --update-to: where gh cannot verify the
                              provenance, install on the checksum alone; a provenance gh
                              refuses is never installed
      --doctor                Check the host and the environment, without a request to the
                              network: for the configuration the other options and variables
                              give, such as --sandbox, --vm, --model or --unattended, or for
                              each feature without them. Exit 0 when the configuration can
                              start, 1 when something it needs is missing. With
                              --check-update, it also asks GitHub for the latest release
  -h, --help                  Show this help
  -v, --version               Show the version

Environment:
  NULLRIVET_MODEL, NULLRIVET_EFFORT, NULLRIVET_PERMISSION, NULLRIVET_SANDBOX,
  NULLRIVET_MAX_STEPS, NULLRIVET_MAX_TOKENS, NULLRIVET_TIMEOUT
  ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, OLLAMA_API_KEY,
  GEMINI_API_KEY, XAI_API_KEY
                              Credentials of each provider family`;

// The time limit of an unattended task without --timeout: nobody watches it, and a task without a
// limit could hold what started it without end.
export const UNATTENDED_DEFAULT_TIME_LIMIT_MS = 30 * 60_000;

// The MCP calls of an unattended task without --max-mcp-calls: each sends its arguments to a
// server, and nobody watches a task an injected instruction could keep calling.
export const UNATTENDED_DEFAULT_MCP_CALLS = 50;

const DURATION_UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000 };

// A positive whole number of seconds, minutes or hours, returned in milliseconds.
export const parseDuration = (value: string | undefined, name: string): number | undefined => {
  if (value === undefined || value === '') return undefined;
  const match = /^(\d+)([smh]?)$/.exec(value.trim());
  const amount = match === null ? Number.NaN : Number(match[1]);
  const ms = amount * (DURATION_UNITS[match?.[2] || 's'] ?? Number.NaN);
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new InvalidValue(name, 'a duration such as 90s, 30m or 2h', value);
  }
  if (ms > MAX_TIME_LIMIT_MS) {
    throw new InvalidValue(name, 'at most 596h', value);
  }
  return ms;
};

const positiveInteger = (value: string | undefined, name: string): number | undefined => {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new InvalidValue(name, 'a positive integer', value);
  }
  return n;
};

const parseEffort = (value: string | undefined, name: string): ProviderEffort | undefined => {
  if (value === undefined || value === '') return undefined;
  if (!(EFFORT_LEVELS as readonly string[]).includes(value)) {
    throw new InvalidValue(name, `one of ${EFFORT_LEVELS.join(', ')}`, value);
  }
  return value as ProviderEffort;
};

// An empty variable counts as unset, as shells leave them. An empty flag does not: a script that
// passes `--sandbox "$PROFILE"` with the variable unset would otherwise run without a sandbox, or
// in auto mode, without a word.
const refuseEmptyFlag = (value: string | undefined, name: string): void => {
  if (value === '' && name.startsWith('--')) throw new UsageError(`${name} needs a value`);
};

const parseSandbox = (value: string | undefined, name: string): SandboxProfile | undefined => {
  refuseEmptyFlag(value, name);
  if (value === undefined || value === '') return undefined;
  if (!isSandboxProfile(value)) {
    throw new InvalidValue(name, SANDBOX_PROFILE_NAMES, value);
  }
  return value;
};

const parseMode = (value: string | undefined, name: string): ExecutionMode | undefined => {
  refuseEmptyFlag(value, name);
  if (value === undefined || value === '') return undefined;
  if (!isExecutionMode(value)) throw new InvalidValue(name, EXECUTION_MODE_NAMES, value);
  return value;
};

const parseInvestigate = (value: string | undefined): InvestigationLevel | undefined => {
  if (value === undefined) return undefined;
  if (!isInvestigationLevel(value)) {
    throw new InvalidValue('--investigate', INVESTIGATION_LEVELS.join(' or '), value);
  }
  return value;
};

const parseUnattended = (value: string | undefined): UnattendedPreset | undefined => {
  if (value === undefined) return undefined;
  if (!isUnattendedPreset(value)) {
    throw new InvalidValue('--unattended', 'monitor, defensive or offensive', value);
  }
  return value;
};

// A setting the preset of an unattended task fixes. A flag or an environment variable that names
// another value is refused rather than overridden, so nothing given elsewhere changes what the
// preset allows, and the operator learns that it was not applied.
const fixedByPreset = <T extends string>(
  preset: UnattendedPreset,
  what: string,
  fixed: T,
  given: readonly { label: string; value: T | undefined }[],
): T => {
  for (const { label, value } of given) {
    if (value !== undefined && value !== fixed) {
      throw new UsageError(
        `--unattended ${preset} runs with the ${what} ${fixed}; ${label}${value} is refused`,
      );
    }
  }
  return fixed;
};

// The settings the environment gives, each with the option that takes its place.
const ENV_SETTINGS: readonly {
  variable: string;
  option: string;
  // An unattended preset fixes the setting: a run reads the variable even when the option is
  // given, to refuse a value other than the preset's.
  presetReads?: true;
  parse: (value: string) => unknown;
}[] = [
  {
    variable: 'NULLRIVET_SANDBOX',
    option: 'sandbox',
    presetReads: true,
    parse: (value) => parseSandbox(value, 'NULLRIVET_SANDBOX'),
  },
  {
    variable: 'NULLRIVET_PERMISSION',
    option: 'permission',
    presetReads: true,
    parse: (value) => parseMode(value, 'NULLRIVET_PERMISSION'),
  },
  {
    variable: 'NULLRIVET_EFFORT',
    option: 'effort',
    parse: (value) => parseEffort(value, 'NULLRIVET_EFFORT'),
  },
  {
    variable: 'NULLRIVET_MAX_STEPS',
    option: 'max-steps',
    parse: (value) => positiveInteger(value, 'NULLRIVET_MAX_STEPS'),
  },
  {
    variable: 'NULLRIVET_MAX_TOKENS',
    option: 'max-tokens',
    parse: (value) => positiveInteger(value, 'NULLRIVET_MAX_TOKENS'),
  },
  {
    variable: 'NULLRIVET_TIMEOUT',
    option: 'timeout',
    parse: (value) => parseDuration(value, 'NULLRIVET_TIMEOUT'),
  },
];

// Every setting of the environment a run would refuse, where a run stops at the first. Its value is
// not repeated.
const settingProblems = (
  env: Record<string, string | undefined>,
  given: (option: string) => boolean,
  unattended: boolean,
): SettingProblem[] => {
  const problems: SettingProblem[] = [];
  for (const setting of ENV_SETTINGS) {
    const value = env[setting.variable];
    if (value === undefined || value === '') continue;
    try {
      setting.parse(value);
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      problems.push({
        variable: setting.variable,
        message:
          error instanceof InvalidValue ? error.withoutValue : `${setting.variable} is refused`,
        overridden: given(setting.option) && !(setting.presetReads === true && unattended),
      });
    }
  }
  return problems;
};

// --doctor checks the configuration a run would start with, and runs nothing: another action, a
// task, and what only a task reads are refused rather than ignored. --check-update is taken as one
// of its checks.
const refuseWithDoctor = (
  values: Record<string, string | boolean | undefined>,
  positionals: readonly string[],
): void => {
  const actions = [
    'version',
    'update',
    'update-to',
    'verify-evidence',
    'list-models',
    'list-mcp-tools',
  ];
  for (const action of actions) {
    if (values[action] !== undefined) {
      throw new UsageError(`--doctor and --${action} cannot be given together`);
    }
  }
  if (positionals.length > 0) throw new UsageError('--doctor runs no task, and takes no prompt');
  const taskOnly = [
    'apply',
    'session',
    'engagement',
    'engagement-sha256',
    'mcp',
    'mcp-sha256',
    'max-mcp-calls',
  ];
  for (const option of taskOnly) {
    if (values[option] !== undefined) {
      throw new UsageError(`--doctor runs no task, and takes no --${option}`);
    }
  }
};

// --doctor's output repeats no value it refuses, an option's as a variable's, since one given by
// mistake can hold a credential: its usage error says what was expected. A --doctor that is another
// option's value, or follows --, only leaves the value out of a run's message.
export const parseCli = (
  argv: readonly string[],
  givenEnv: Record<string, string | undefined>,
  defaultCwd: string,
): CliConfig => {
  try {
    return readCli(argv, givenEnv, defaultCwd);
  } catch (error) {
    if (error instanceof InvalidValue && argv.includes('--doctor')) {
      throw new UsageError(error.withoutValue);
    }
    throw error;
  }
};

// Precedence: command-line flag, then environment variable, then built-in default.
const readCli = (
  argv: readonly string[],
  givenEnv: Record<string, string | undefined>,
  defaultCwd: string,
): CliConfig => {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: OPTIONS,
    });
  } catch (error) {
    throw new UsageError(parseArgsMessage(error, argv));
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  const str = (key: string): string | undefined => {
    const value = values[key];
    return typeof value === 'string' ? value : undefined;
  };

  const doctor = values.doctor === true;
  if (doctor) refuseWithDoctor(values, parsed.positionals);
  const unattended = parseUnattended(str('unattended'));
  // --doctor reports each setting a run would refuse, and reads the others as though those were
  // unset. An option given empty does not replace its variable: a run reads it as unset, and takes
  // the variable.
  const problems = doctor
    ? settingProblems(
        givenEnv,
        (option) => values[option] !== undefined && values[option] !== '',
        unattended !== undefined,
      )
    : [];
  const env =
    problems.length === 0
      ? givenEnv
      : Object.fromEntries(
          Object.entries(givenEnv).filter(([name]) =>
            problems.every((problem) => problem.variable !== name),
          ),
        );
  const investigate = parseInvestigate(str('investigate'));
  if (investigate !== undefined && unattended === undefined) {
    throw new UsageError('--investigate needs --unattended, whose task it investigates');
  }
  const verifyEvidence = str('verify-evidence');
  const requested = parseUpdate(values, str('update-to'), parsed.positionals);
  // --doctor refuses --update and --update-to: with it, --check-update is one of its checks.
  const update = doctor ? undefined : requested;
  // The configuration of a task, which a run starts and --doctor checks: not an invocation that
  // only prints help, the version or the models, checks an evidence log, or updates.
  // NULLRIVET_SANDBOX can name the profile for every run, and the engagement file comes with each,
  // so their checks apply to a configuration only, as the preset's do.
  const listMcpTools = values['list-mcp-tools'] === true;
  const configures =
    values.help !== true &&
    values.version !== true &&
    values['list-models'] !== true &&
    !listMcpTools &&
    verifyEvidence === undefined &&
    update === undefined;
  // What --doctor checks the host for, a run needs as well; a run alone needs the task and what
  // only a task reads, such as the engagement file.
  const runs = configures && !doctor;
  const sandbox =
    unattended === undefined
      ? (parseSandbox(str('sandbox'), '--sandbox') ??
        parseSandbox(env.NULLRIVET_SANDBOX, 'NULLRIVET_SANDBOX'))
      : fixedByPreset(
          unattended,
          'sandbox',
          UNATTENDED_PRESETS[unattended].sandbox,
          configures
            ? [
                { label: '--sandbox ', value: parseSandbox(str('sandbox'), '--sandbox') },
                {
                  label: 'NULLRIVET_SANDBOX=',
                  value: parseSandbox(env.NULLRIVET_SANDBOX, 'NULLRIVET_SANDBOX'),
                },
              ]
            : [],
        );
  const mode =
    unattended === undefined
      ? (parseMode(str('permission'), '--permission') ??
        parseMode(env.NULLRIVET_PERMISSION, 'NULLRIVET_PERMISSION') ??
        'auto')
      : fixedByPreset(
          unattended,
          'permission',
          UNATTENDED_PRESETS[unattended].mode,
          configures
            ? [
                { label: '--permission ', value: parseMode(str('permission'), '--permission') },
                {
                  label: 'NULLRIVET_PERMISSION=',
                  value: parseMode(env.NULLRIVET_PERMISSION, 'NULLRIVET_PERMISSION'),
                },
              ]
            : [],
        );
  // An unattended task keeps nothing and changes nothing outside its sandbox.
  if (runs && unattended !== undefined && values.apply === true) {
    throw new UsageError('--apply is refused with --unattended: its changes are never applied');
  }
  if (runs && unattended !== undefined && str('session') !== undefined) {
    throw new UsageError('--session is refused with --unattended, which keeps no conversation');
  }
  // Applying is the operator's decision for each run, so it has no environment variable.
  const apply = values.apply === true;
  if (apply && sandbox !== 'workspace') {
    throw new UsageError('--apply needs --sandbox workspace, whose changes it applies');
  }
  // The scope of a network is the operator's decision for each run, so it has no environment
  // variable either.
  const engagement = str('engagement');
  const expectedHash = str('expected-hash');
  if (expectedHash !== undefined && verifyEvidence === undefined) {
    throw new UsageError('--expected-hash needs --verify-evidence, whose log it anchors');
  }
  if (expectedHash !== undefined && !/^[0-9a-f]{64}$/.test(expectedHash)) {
    throw new UsageError('--expected-hash must be a SHA-256 in lower-case hex, 64 characters');
  }
  // Without a prompt, text piped on stdin would become the task, with the authority of the operator,
  // while an unattended task is given material that anyone may have written.
  if (runs && unattended !== undefined && parsed.positionals.join(' ').trim().length === 0) {
    throw new UsageError(
      '--unattended needs the task as an argument; text piped on stdin is sent as data',
    );
  }
  if (runs && sandbox === 'security' && engagement === undefined) {
    throw new UsageError('--sandbox security needs --engagement <file>, which sets its scope');
  }
  if (engagement !== undefined && sandbox !== 'security') {
    throw new UsageError('--engagement needs --sandbox security, whose network it scopes');
  }
  const engagementSha256 = str('engagement-sha256');
  if (engagementSha256 !== undefined && engagement === undefined) {
    throw new UsageError('--engagement-sha256 needs --engagement <file>, whose hash it gives');
  }
  if (engagementSha256 !== undefined && !/^[0-9a-f]{64}$/.test(engagementSha256)) {
    throw new UsageError('--engagement-sha256 must be 64 lower-case hexadecimal characters');
  }
  // Like the scope, the operator's decision for each run.
  const vm = values.vm === true;
  const vmKernel = str('vm-kernel');
  if (vm && sandbox !== 'security') {
    throw new UsageError(
      '--vm needs --sandbox security, whose commands it runs in a virtual machine',
    );
  }
  // The servers a session reaches are the operator's decision for each run, so the file has no
  // environment variable either. Their tools run in this process, outside any sandbox: the file
  // opts a server in to the inspect and workspace profiles, which run checks once it is read, and
  // an unattended task takes them in its preset's sandbox. The security profile limits the
  // sandbox's network to an engagement, which a server is outside of.
  const mcp = str('mcp');
  if (listMcpTools && mcp === undefined) {
    throw new UsageError('--list-mcp-tools needs --mcp <file>, whose servers it lists');
  }
  if (runs && mcp !== undefined && sandbox === 'security') {
    const given =
      unattended !== undefined
        ? `--unattended ${unattended}, whose sandbox is security`
        : str('sandbox') === undefined
          ? `NULLRIVET_SANDBOX=${sandbox}`
          : `--sandbox ${sandbox}`;
    throw new UsageError(
      `--mcp is refused with ${given}: the engagement limits the sandbox's network, not what a server does on the agent's behalf`,
    );
  }
  const givenMcpCalls = positiveInteger(str('max-mcp-calls'), '--max-mcp-calls');
  if (givenMcpCalls !== undefined && mcp === undefined) {
    throw new UsageError('--max-mcp-calls needs --mcp <file>, whose calls it limits');
  }
  if (givenMcpCalls !== undefined && listMcpTools) {
    throw new UsageError(
      '--max-mcp-calls limits the calls of a session; --list-mcp-tools makes none',
    );
  }
  const mcpSha256 = str('mcp-sha256');
  if (mcpSha256 !== undefined && mcp === undefined) {
    throw new UsageError('--mcp-sha256 needs --mcp <file>, whose hash it gives');
  }
  if (mcpSha256 !== undefined && !/^[0-9a-f]{64}$/.test(mcpSha256)) {
    throw new UsageError('--mcp-sha256 must be 64 lower-case hexadecimal characters');
  }
  const maxMcpCalls =
    givenMcpCalls ??
    (mcp !== undefined && unattended !== undefined ? UNATTENDED_DEFAULT_MCP_CALLS : undefined);
  if (vmKernel !== undefined && !vm) {
    throw new UsageError('--vm-kernel needs --vm, whose guest it boots');
  }
  const vmQemuFixed = (str('vm-qemu-fixed') ?? '').split(',').filter((id) => id !== '');
  if (str('vm-qemu-fixed') !== undefined && !vm) {
    throw new UsageError('--vm-qemu-fixed needs --vm, whose QEMU it speaks of');
  }
  for (const id of vmQemuFixed) {
    if (!ADVISORY_ID.test(id)) {
      throw new InvalidValue('--vm-qemu-fixed', 'CVE identifiers, such as CVE-2026-93834', id);
    }
  }

  return {
    model: str('model') ?? (env.NULLRIVET_MODEL || undefined),
    effort:
      parseEffort(str('effort'), '--effort') ??
      parseEffort(env.NULLRIVET_EFFORT, 'NULLRIVET_EFFORT'),
    mode,
    sandbox,
    engagement,
    engagementSha256,
    vm,
    vmKernel,
    vmQemuFixed,
    apply,
    unattended,
    investigate: unattended === undefined ? undefined : (investigate ?? DEFAULT_INVESTIGATION),
    mcp,
    maxMcpCalls,
    mcpSha256,
    listMcpTools,
    cwd: str('cwd') ?? defaultCwd,
    json: values.json === true,
    agentsMd: values['no-agents'] !== true,
    maxSteps:
      positiveInteger(str('max-steps'), '--max-steps') ??
      positiveInteger(env.NULLRIVET_MAX_STEPS, 'NULLRIVET_MAX_STEPS'),
    maxTokens:
      positiveInteger(str('max-tokens'), '--max-tokens') ??
      positiveInteger(env.NULLRIVET_MAX_TOKENS, 'NULLRIVET_MAX_TOKENS'),
    session: str('session'),
    timeLimitMs:
      parseDuration(str('timeout'), '--timeout') ??
      parseDuration(env.NULLRIVET_TIMEOUT, 'NULLRIVET_TIMEOUT') ??
      (unattended === undefined ? undefined : UNATTENDED_DEFAULT_TIME_LIMIT_MS),
    contextWindow: positiveInteger(str('context-window'), '--context-window'),
    maxOutput: positiveInteger(str('max-output'), '--max-output'),
    prompt: parsed.positionals.join(' ').trim(),
    help: values.help === true,
    version: values.version === true,
    listModels: values['list-models'] === true,
    verifyEvidence,
    expectedHash,
    update,
    doctor,
    doctorChecksUpdate: doctor && requested?.kind === 'check',
    settingProblems: problems,
  };
};
