import type { SettingProblem } from '../cli/args.ts';
import { FAMILY_ADAPTERS } from '../providers/catalog.ts';
import type { Env } from '../providers/env.ts';
import {
  type ModelOverrides,
  modelBaseUrl,
  modelEndpoint,
  splitModelId,
  supportedFamilies,
} from '../providers/resolve.ts';
import { atLeast, OVERLAY_BWRAP_VERSION, type SandboxHost } from '../sandbox/bwrap.ts';
import type { LimitedStart } from '../sandbox/limits.ts';
import type { NetworkTools } from '../sandbox/network/namespace.ts';
import { helperMemoryBytes } from '../sandbox/security.ts';
import { type GuestHost, guestHostWarnings } from '../sandbox/vm/launch.ts';
import type { ExecutionMode, SandboxProfile, UnattendedPreset } from '../tools/policy.ts';

export type CheckStatus = 'ok' | 'warning' | 'unavailable' | 'failed' | 'skipped';

export const CHECK_STATUSES: readonly CheckStatus[] = [
  'ok',
  'warning',
  'unavailable',
  'failed',
  'skipped',
];

// How far a check goes. `functional` starts what it checks; `prerequisites` finds what a start
// needs, without starting it; `configuration` reads the settings; `presence` finds a program or a
// directory.
export type Verification = 'functional' | 'prerequisites' | 'configuration' | 'presence';

export interface CheckResult {
  // Stable: a script acts on it rather than on the message.
  id: string;
  status: CheckStatus;
  verification: Verification;
  // The configuration checked needs it: a failure stops that configuration from starting.
  required: boolean;
  message: string;
  // What to do about it, where that is known.
  hint?: string;
  // update.latest, once GitHub answered: a script tells a later release from no answer by it, as
  // both are warnings.
  release?: ReleaseVersions;
}

export interface ReleaseVersions {
  installed: string;
  latest: string;
  available: boolean;
}

// The configuration checked: what the options and the environment give a run.
export interface DoctorIntent {
  model: string | undefined;
  overrides: ModelOverrides;
  sandbox: SandboxProfile | undefined;
  unattended: UnattendedPreset | undefined;
  mode: ExecutionMode;
  // Whether a run started as the doctor was, without a task, opens the interactive session: stdin
  // and stdout are terminals, and --json is not given.
  interactive: boolean;
  vm: boolean;
  vmKernel: string | undefined;
  vmQemuFixed: readonly string[];
  // --check-update: the latest release is asked of GitHub, the doctor's one request.
  checkUpdate: boolean;
  cwd: string;
  settingProblems: readonly SettingProblem[];
  env: Env;
}

// What --check-update finds: how the installed version stands to the latest release, or why it was
// not asked, as for an executable that is not a release's, or why no answer came.
export type ReleaseNews =
  | (ReleaseVersions & { message: string })
  | { untried: string }
  | { error: string };

// What a trial start of a sandbox came to: null when it started and stopped.
export type TrialStart = null | { error: string } | { untried: string };

// What the checks ask of the host, each answered by what a run itself calls. None throws: one that
// cannot answer gives its reason, so the checks after it still run and the counts are written.
export interface DoctorProbes {
  version: string;
  platform: NodeJS.Platform;
  arch: string;
  uid: number;
  executable: string;
  compiled: boolean;
  onPath(name: string): string | null;
  isDirectory(path: string): Promise<boolean | null>;
  notDumpable(): string | null;
  sandboxHost(): SandboxHost | string;
  limits(): Promise<LimitedStart>;
  sandboxProject(cwd: string): Promise<{ root: string } | { error: string }>;
  // Starts an inspect sandbox in `cwd`, or with a project of its own when null, and stops it.
  trialStart(cwd: string | null, signal: AbortSignal): Promise<TrialStart>;
  runtimeDirectory(): string | { error: string };
  projectFilesystem(root: string): string | null;
  networkTools(): NetworkTools | string;
  coreScheduling(): string | null;
  guestHost(options: {
    kernel?: string;
    qemuFixed: readonly string[];
  }): GuestHost | { error: string };
  guestResources(memoryBytes: number): { memoryMiB: number; cpus: number } | { error: string };
  updateTarget(): { real: string } | { problem: string };
  gh(signal: AbortSignal): Promise<{ gh: string; version: string } | { reason: string }>;
  latestRelease(signal: AbortSignal): Promise<ReleaseNews>;
}

// What a user without privileges is refused when the kernel does not let one create a user
// namespace, in the words of Bubblewrap and of the kernel.
const NAMESPACE_REFUSED = /namespace|uid map|uid_map/i;

const USER_NAMESPACES_HINT =
  'the kernel refused a user namespace to a user without privileges: check the sysctls kernel.unprivileged_userns_clone and user.max_user_namespaces, and on Ubuntu, kernel.apparmor_restrict_unprivileged_userns, which AppArmor uses to restrict them';

const origin = (url: string): string => new URL(url).origin;

// Runs the checks in order, each told to `report` as it ends. Stops between two checks once
// `signal` is aborted.
export const runChecks = async (
  intent: DoctorIntent,
  probes: DoctorProbes,
  report: (result: CheckResult) => void,
  signal: AbortSignal,
): Promise<CheckResult[]> => {
  const results: CheckResult[] = [];
  const add = (result: CheckResult): CheckResult => {
    results.push(result);
    report(result);
    return result;
  };
  // A missing part is a failure where the configuration needs it, and an unavailable feature where
  // it does not.
  const missing = (required: boolean) => (required ? 'failed' : 'unavailable');
  const linux = probes.platform === 'linux';

  // Runtime.
  add({
    id: 'runtime.executable',
    status: 'ok',
    verification: 'presence',
    required: false,
    message: `nullrivet ${probes.version}, ${probes.platform}-${probes.arch}, ${probes.compiled ? `compiled, at ${probes.executable}` : `from source, run by ${probes.executable}`}`,
  });
  add(
    probes.uid === 0
      ? {
          id: 'runtime.user',
          status: 'warning',
          verification: 'configuration',
          required: false,
          message: 'nullrivet runs as root: the daemon and the virtual machine refuse root',
          hint: 'run nullrivet as a user without privileges',
        }
      : {
          id: 'runtime.user',
          status: 'ok',
          verification: 'configuration',
          required: false,
          message: `uid ${probes.uid}`,
        },
  );
  const directory = await probes.isDirectory(intent.cwd);
  const cwd = add({
    id: 'runtime.cwd',
    status: directory === true ? 'ok' : 'failed',
    verification: 'presence',
    required: true,
    message:
      directory === true
        ? intent.cwd
        : directory === false
          ? `--cwd is not a directory: ${intent.cwd}`
          : `--cwd does not exist: ${intent.cwd}`,
  });
  const programs = [
    { name: 'bash', use: 'the bash tool runs each command with it' },
    {
      name: 'git',
      use: "the git tool runs it, and the file tools list a repository's files with it",
    },
  ];
  for (const { name, use } of programs) {
    const path = probes.onPath(name);
    add({
      id: `runtime.${name}`,
      status: path === null ? 'failed' : 'ok',
      verification: 'presence',
      required: true,
      message: path ?? `${name} is not on PATH: ${use}`,
    });
  }
  if (linux) {
    const problem = probes.notDumpable();
    add({
      id: 'runtime.not-dumpable',
      status: problem === null ? 'ok' : 'warning',
      verification: 'functional',
      required: false,
      message:
        problem === null
          ? "commands cannot read this process's environment, which holds the API keys"
          : `${problem}; commands can read this process's environment, API keys included`,
    });
  }

  // Environment.
  const refused = intent.settingProblems.filter((problem) => !problem.overridden);
  const overridden = intent.settingProblems.filter((problem) => problem.overridden);
  add({
    id: 'environment.settings',
    status: refused.length > 0 ? 'failed' : overridden.length > 0 ? 'warning' : 'ok',
    verification: 'configuration',
    required: refused.length > 0,
    message:
      intent.settingProblems.length === 0
        ? 'every NULLRIVET_ setting is valid'
        : [
            ...refused.map((problem) => problem.message),
            ...overridden.map(
              (problem) =>
                `${problem.message}, and the option given in its place is used; a run without it is refused`,
            ),
          ].join('; '),
    ...(intent.settingProblems.length === 0
      ? {}
      : { hint: 'correct or unset each variable named' }),
  });

  // Nobody answers the requests of ask mode outside the interactive session, and a run refuses it
  // there rather than run in another mode.
  if (intent.mode === 'ask') {
    add({
      id: 'environment.permission',
      status: intent.interactive ? 'ok' : 'warning',
      verification: 'configuration',
      required: true,
      message: intent.interactive
        ? 'ask, which the interactive session takes; a task given as a prompt, on stdin or with --json is refused in it'
        : 'ask needs the interactive session, where the operator approves each change and command: a run outside a terminal, with a prompt, piped input or --json is refused',
      ...(intent.interactive
        ? {}
        : {
            hint: 'start nullrivet in a terminal without a prompt, piped input or --json, or choose auto or readonly for a task that runs on its own',
          }),
    });
  }

  // Models.
  for (const [family, adapter] of Object.entries(FAMILY_ADAPTERS)) {
    const id = `models.${family}`;
    const baseURL = modelBaseUrl(adapter, undefined, intent.env);
    if (baseURL === undefined) {
      add({
        id,
        status: 'warning',
        verification: 'configuration',
        required: false,
        message: `${adapter.baseUrlEnv} must be an http or https URL`,
      });
      continue;
    }
    const keyed = adapter.usesApiKey?.(baseURL) ?? true;
    const key = intent.env[adapter.apiKeyEnv];
    const set = key !== undefined && key.length > 0;
    add({
      id,
      status: keyed && !set ? 'unavailable' : 'ok',
      verification: 'configuration',
      required: false,
      message: !keyed
        ? `${origin(baseURL)}, which needs no key`
        : set
          ? `${adapter.apiKeyEnv} is set, for ${origin(baseURL)}`
          : `${adapter.apiKeyEnv} is not set, for ${origin(baseURL)}`,
    });
  }
  if (intent.model === undefined) {
    // A session file can give a task its model; an unattended task keeps no session.
    const required = intent.unattended !== undefined;
    add({
      id: 'models.selected',
      status: missing(required),
      verification: 'configuration',
      required,
      message: required
        ? 'no model selected, which an unattended task cannot take from a session file'
        : 'no model selected',
      hint: 'pass --model <family>/<model> or set NULLRIVET_MODEL',
    });
  } else {
    const split = splitModelId(intent.model);
    // A refused id is not repeated: what was set as the model by mistake, such as an endpoint with
    // its user and password, can hold a credential.
    const found = split.ok
      ? modelEndpoint(intent.model, intent.env, intent.overrides)
      : {
          ok: false as const,
          error:
            split.problem === 'shape'
              ? 'the model id is not of the form <family>/<model>, such as openrouter/deepseek/deepseek-v4-flash'
              : `the family of the model id, before its first slash, is none of ${supportedFamilies()}`,
        };
    if (!found.ok) {
      add({
        id: 'models.selected',
        status: 'failed',
        verification: 'configuration',
        required: true,
        message: found.error,
      });
    } else {
      const { entry, baseURL, warnings } = found.value;
      const source =
        entry === undefined
          ? 'not in the catalog: its capabilities are asked of the provider when a task starts'
          : 'in the catalog';
      add({
        id: 'models.selected',
        status: warnings.length > 0 ? 'warning' : 'ok',
        verification: 'configuration',
        required: true,
        message: [`${intent.model}, ${source}, for ${origin(baseURL)}`, ...warnings].join('; '),
      });
    }
  }
  if (signal.aborted) return results;

  // Sandbox. A profile the configuration names needs Bubblewrap, the project, and what every
  // profile shares, which the start of an inspect sandbox proves.
  const profile = intent.sandbox;
  const sandboxed = profile !== undefined;
  const host = probes.sandboxHost();
  const bubblewrap = add(
    typeof host === 'string'
      ? {
          id: 'sandbox.bubblewrap',
          status: missing(sandboxed),
          verification: 'prerequisites',
          required: sandboxed,
          message: host,
        }
      : {
          id: 'sandbox.bubblewrap',
          status: 'ok',
          verification: 'prerequisites',
          required: sandboxed,
          message: `${host.bwrap}, version ${host.version.join('.')}`,
        },
  );
  const skip = (id: string, required: boolean, message: string): CheckResult =>
    add({ id, status: 'skipped', verification: 'prerequisites', required, message });
  const limits = linux ? await probes.limits() : null;
  if (limits === null) {
    skip('sandbox.limits', false, 'sandbox profiles need Linux');
  } else {
    const memory =
      limits.memoryBytes === undefined
        ? ''
        : `, memory ${(limits.memoryBytes / 1024 ** 3).toFixed(1)} GiB`;
    const how =
      limits.how === 'cgroup'
        ? `a cgroup of the user's service manager${memory}`
        : limits.how === 'rlimit'
          ? 'the processes only, by RLIMIT_NPROC'
          : 'none';
    add({
      id: 'sandbox.limits',
      status: limits.how === 'cgroup' && limits.warnings.length === 0 ? 'ok' : 'warning',
      verification: 'functional',
      required: false,
      message: [how, ...limits.warnings].join('; '),
    });
  }
  let project: { root: string } | null = null;
  if (!linux) {
    skip('sandbox.project', sandboxed, 'sandbox profiles need Linux');
  } else if (cwd.status !== 'ok') {
    skip('sandbox.project', sandboxed, 'it needs the working directory');
  } else {
    const found = await probes.sandboxProject(intent.cwd);
    if ('error' in found) {
      add({
        id: 'sandbox.project',
        status: missing(sandboxed),
        verification: 'configuration',
        required: sandboxed,
        message: found.error,
      });
    } else {
      project = found;
      add({
        id: 'sandbox.project',
        status: 'ok',
        verification: 'configuration',
        required: sandboxed,
        message: `the sandbox exposes ${found.root}`,
      });
    }
  }
  if (signal.aborted) return results;
  let inspect: CheckResult;
  if (bubblewrap.status !== 'ok') {
    inspect = skip('sandbox.inspect', sandboxed, 'it needs Bubblewrap');
  } else {
    // With the project a run would expose, which an inspect sandbox binds read-only, so that the
    // trial meets what the run meets.
    const tried = await probes.trialStart(project === null ? null : intent.cwd, signal);
    if (signal.aborted) return results;
    inspect = add(
      tried === null
        ? {
            id: 'sandbox.inspect',
            status: 'ok',
            verification: 'functional',
            required: sandboxed,
            message: 'an inspect sandbox started and stopped',
          }
        : 'untried' in tried
          ? {
              id: 'sandbox.inspect',
              status: 'skipped',
              verification: 'functional',
              required: sandboxed,
              message: tried.untried,
            }
          : {
              id: 'sandbox.inspect',
              status: missing(sandboxed),
              verification: 'functional',
              required: sandboxed,
              message: `an inspect sandbox did not start: ${tried.error}`,
              ...(NAMESPACE_REFUSED.test(tried.error) ? { hint: USER_NAMESPACES_HINT } : {}),
            },
    );
  }
  // The workspace and security profiles start as the inspect one does, with more.
  const started = inspect.status === 'ok';
  const overlay = (name: string, sandbox: SandboxHost): string | null =>
    atLeast(sandbox.version, OVERLAY_BWRAP_VERSION)
      ? null
      : `the ${name} sandbox needs Bubblewrap ${OVERLAY_BWRAP_VERSION.join('.')} or later; ${sandbox.bwrap} is version ${sandbox.version.join('.')}`;
  // Both keep the sandbox's files in the user's runtime directory.
  const runtime = started && linux ? probes.runtimeDirectory() : null;
  const runtimeProblem = runtime === null || typeof runtime === 'string' ? null : runtime.error;
  const workspaceRequired = profile === 'workspace';
  if (typeof host === 'string' || !started) {
    skip('sandbox.workspace', workspaceRequired, 'it needs an inspect sandbox to start');
  } else {
    const problem =
      overlay('workspace', host) ??
      runtimeProblem ??
      (project === null ? null : probes.projectFilesystem(project.root));
    add({
      id: 'sandbox.workspace',
      status: problem === null ? 'ok' : missing(workspaceRequired),
      verification: 'prerequisites',
      required: workspaceRequired,
      message: problem ?? `Bubblewrap mounts overlays, and the changes are kept in ${runtime}`,
    });
  }
  const securityRequired = profile === 'security';
  if (typeof host === 'string' || !started || limits === null) {
    skip('sandbox.security', securityRequired, 'it needs an inspect sandbox to start');
  } else {
    const tools = probes.networkTools();
    const problem =
      (typeof tools === 'string' ? `the security sandbox needs ${tools}` : null) ??
      overlay('security', host) ??
      (limits.how === 'cgroup'
        ? null
        : `the security sandbox needs the limits of a cgroup: ${limits.warnings.join('; ')}`) ??
      runtimeProblem;
    add({
      id: 'sandbox.security',
      status: problem === null ? 'ok' : missing(securityRequired),
      verification: 'prerequisites',
      required: securityRequired,
      message:
        problem ??
        `pasta, nft and the limits of a cgroup are present, and the sandbox's files are kept in ${runtime}; the engagement file is read when a task starts`,
    });
  }
  // Null when the security sandbox's processes get a core scheduling cookie, or why they do not.
  const cores = linux ? probes.coreScheduling() : null;
  if (!linux) {
    skip('sandbox.core-scheduling', false, 'sandbox profiles need Linux');
  } else {
    add({
      id: 'sandbox.core-scheduling',
      status: cores === null ? 'ok' : 'unavailable',
      verification: 'prerequisites',
      required: false,
      message:
        cores === null
          ? "the security sandbox's processes get a core scheduling cookie of their own"
          : cores,
    });
  }
  if (signal.aborted) return results;

  // Virtual machine.
  if (!linux) {
    add({
      id: 'vm.host',
      status: missing(intent.vm),
      verification: 'prerequisites',
      required: intent.vm,
      message: 'the virtual machine needs Linux on x86-64, with KVM',
    });
  } else {
    const guest = probes.guestHost({
      ...(intent.vmKernel === undefined ? {} : { kernel: intent.vmKernel }),
      qemuFixed: intent.vmQemuFixed,
    });
    let problem: string | null;
    let warnings: string[] = [];
    let message: string;
    if ('error' in guest) {
      problem = guest.error;
      message = guest.error;
    } else {
      // The guest takes its memory out of the sandbox's, which only a cgroup bounds, after pasta's,
      // and after the proxy's when the engagement names hosts reached through it.
      const room = (proxied: boolean) =>
        limits?.memoryBytes === undefined
          ? null
          : probes.guestResources(limits.memoryBytes - helperMemoryBytes(proxied));
      const direct = room(false);
      const proxied = room(true);
      problem = direct !== null && 'error' in direct ? direct.error : null;
      warnings = [
        ...(proxied !== null && 'error' in proxied
          ? [`with an engagement that names hosts reached through the proxy, ${proxied.error}`]
          : []),
        ...guestHostWarnings(guest, cores),
      ];
      const slirp =
        guest.slirpVersion === null
          ? 'libslirp of an unknown release'
          : `libslirp ${guest.slirpVersion}`;
      message =
        problem ??
        [
          `QEMU ${guest.qemuVersion} at ${guest.qemu}, ${slirp}, kernel ${guest.kernel.release} at ${guest.kernel.path}`,
          ...warnings,
        ].join('; ');
    }
    add({
      id: 'vm.host',
      status: problem !== null ? missing(intent.vm) : warnings.length > 0 ? 'warning' : 'ok',
      verification: 'prerequisites',
      required: intent.vm,
      message,
    });
  }
  if (signal.aborted) return results;

  // Update.
  const target = probes.updateTarget();
  const replaceable = add({
    id: 'update.executable',
    status: 'problem' in target ? 'unavailable' : 'ok',
    verification: 'configuration',
    required: false,
    message: 'problem' in target ? target.problem : `--update can replace ${target.real}`,
  });
  if (replaceable.status !== 'ok') {
    skip('update.gh', false, 'it needs an executable --update can replace');
  } else {
    const gh = await probes.gh(signal);
    if (signal.aborted) return results;
    add(
      'reason' in gh
        ? {
            id: 'update.gh',
            status: 'unavailable',
            verification: 'prerequisites',
            required: false,
            message: gh.reason,
            hint: '--update installs nothing without it; --allow-unverified installs on the checksum alone',
          }
        : {
            id: 'update.gh',
            status: 'ok',
            verification: 'prerequisites',
            required: false,
            message: `gh ${gh.version} at ${gh.gh}; whether it is signed in to github.com is asked when an update runs`,
          },
    );
  }
  // A later release, or no answer, leaves a run as it is: never required.
  if (intent.checkUpdate) {
    const news = await probes.latestRelease(signal);
    if (signal.aborted) return results;
    const later = 'available' in news && news.available;
    add({
      id: 'update.latest',
      status: 'untried' in news ? 'skipped' : 'error' in news || later ? 'warning' : 'ok',
      verification: 'functional',
      required: false,
      message:
        'untried' in news
          ? news.untried
          : 'error' in news
            ? `the latest release cannot be read: ${news.error}`
            : news.message,
      ...(later && replaceable.status === 'ok' ? { hint: 'nullrivet --update installs it' } : {}),
      ...('available' in news
        ? {
            release: {
              installed: news.installed,
              latest: news.latest,
              available: news.available,
            },
          }
        : {}),
    });
  }
  return results;
};

// Whether the configuration checked cannot start: something it needs failed, or was not checked.
export const configurationFails = (results: readonly CheckResult[]): boolean =>
  results.some(
    (result) => result.status === 'failed' || (result.required && result.status === 'skipped'),
  );
