import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import packageJson from '../../package.json' with { type: 'json' };
import {
  BackendLostError,
  type CallRecorder,
  type EngagementWindow,
} from '../agent/tool-broker.ts';
import { errorMessage } from '../errors.ts';
import { processStart } from '../processes.ts';
import { outputFiles } from '../tools/output-files.ts';
import {
  atLeast,
  type LaunchOptions,
  OVERLAY_BWRAP_VERSION,
  projectWritesBytes,
  type SandboxHost,
  securityLaunch,
} from './bwrap.ts';
import { coreSchedulingProblem, separateCores } from './core-scheduling.ts';
import {
  authorizedAmong,
  describeScope,
  type Engagement,
  hostAddresses,
  hostsFile,
  type LookupAll,
  lookupAll,
  type ResolvedEngagement,
  readEngagement,
  resolveEngagement,
  windowState,
} from './engagement.ts';
import { sha256 } from './evidence.ts';
import { COPIES_LIMIT_BYTES, preserveOutput, type ReportedOutput } from './evidence-copy.ts';
import {
  callRecorder,
  EvidenceRecorder,
  type EvidenceSummary,
  scopeRecord,
} from './evidence-recorder.ts';
import { openEvidenceStore } from './evidence-store.ts';
import { hostInventory } from './host-inventory.ts';
import {
  defaultLimits,
  type LimitedStart,
  limitedLaunch,
  prepareLimits,
  systemdRunPath,
} from './limits.ts';
import { NetworkControl } from './network/control.ts';
import { namespaceEndpoint } from './network/endpoint.ts';
import {
  GIVEN_UP,
  type NetworkTools,
  networkTools,
  pinNamespaces,
  releaseNamespaces,
} from './network/namespace.ts';
import { PASTA_LIMITS, type PastaAddress } from './network/pasta.ts';
import { PROXY_PORT, PROXY_USER, type ProxyEvent, type ProxyPolicy } from './network/proxy.ts';
import {
  PROXY_PROCESS_LIMITS,
  type ProxyFactory,
  proxyProcess,
  type RunningProxy,
} from './network/proxy-process.ts';
import type { Scope } from './network/ruleset.ts';
import { describeHidden, type HiddenPaths, projectSecrets } from './project-secrets.ts';
import type { JobMessage } from './protocol.ts';
import { hostSecrets } from './redaction.ts';
import { ADVISORIES } from './vm/advisories.ts';
import {
  firmwareWarnings,
  type GuestLaunch,
  guestHost,
  guestLaunch,
  processorWarnings,
} from './vm/launch.ts';
import { type GuestNetwork, guestOverlap } from './vm/qemu.ts';
import { type Launched, WorkerBackend } from './worker-backend.ts';
import { sandboxedWorker } from './worker-command.ts';
import {
  createSandboxDirectory,
  removeWorkspaceDirectory,
  type SandboxDirectory,
} from './workspace.ts';

// A sandbox of the `security` profile: the network of the engagement's scope, within its window,
// and nothing else. One owner for all it holds, the worker, the network with pasta's scope, the
// proxy of the names reached through it, the directory of the hosts file and the watch over the
// window, so that one close ends them in order.
//
// The window is held by the kernel, which compares each packet's time with it, whatever this
// process is doing. The watch here does the rest, as soon as it can: at the end it closes the
// network for good, cancels the commands running and stops the jobs, and from then on the broker
// refuses commands, even if the clock goes back.

const TICK_MS = 1_000;

// The cause of a notice, for a consumer that acts on it without reading the text.
export type SecurityNoticeCode = 'network.stopped' | 'window.ended' | 'evidence.failed';

export type SecurityNotice = (
  level: 'info' | 'warning',
  text: string,
  code?: SecurityNoticeCode,
) => void;

// The evidence log as a consumer of the session follows it: its path once it is opened, before the
// sandbox starts, since a session killed later never reports its end; and its end, with the final
// hash to check it against, whether the session started or not.
export type EvidenceFact =
  | { state: 'opened'; path: string }
  | { state: 'closed'; path: string; entries: number; hash: string; failure?: string };

const closedFact = (summary: EvidenceSummary, failure: string | null): EvidenceFact => ({
  state: 'closed',
  path: summary.path,
  entries: summary.entries,
  hash: summary.finalHash,
  ...(failure === null ? {} : { failure }),
});

// A process of the sandbox, by its id and its start, which tells it from a later one of the id.
interface SandboxProcess {
  pid: number;
  start: string;
}

export interface SecurityOptions {
  host: SandboxHost;
  launch: LaunchOptions;
  env: Record<string, string | undefined>;
  engagementPath: string;
  // The SHA-256 the engagement file must have, checked on the bytes read: a caller that validated
  // the file, as the daemon does, gives it, and a file changed since is refused.
  engagementSha256?: string;
  // The engagement must have a window: a task nobody watches is authorized only within one.
  requireWindow?: boolean;
  // Told what happens to the window and the network, for the operator and the model.
  notice: SecurityNotice;
  // Told where the evidence log is once it is opened, before anything runs, and its end. It must
  // not throw: it is called between the steps that open and close the log.
  onEvidence?: (fact: EvidenceFact) => void;
  // For tests: what the network is made with, the namespace's address to reach the host's own,
  // the resolver, and the clock.
  tools?: NetworkTools;
  address?: PastaAddress;
  resolve?: LookupAll;
  now?: () => Date;
  // Gives up a start still under way, as an interrupt does.
  signal?: AbortSignal;
  // For tests: how long the network's preparation may take, thirty seconds otherwise.
  prepareTimeoutMs?: number;
  // For tests: how the proxy of the names reached through it is started, a process of its own in
  // a sandbox and a scope of its own otherwise.
  proxy?: ProxyFactory;
  // For tests: a smaller limit for the evidence log, which fails as a full disk would.
  evidenceMaxBytes?: number;
  // For tests: the sandbox's memory limit, three quarters of the host's otherwise.
  memoryBytes?: number;
  // The commands run in a virtual machine with a kernel of its own, QEMU in the worker's place:
  // the host's kernel, or the one named; `qemuFixed`, the flaws of QEMU the operator says its
  // build holds the fix of, which its release does not show.
  vm?: { kernel?: string; qemuFixed?: readonly string[] };
}

export interface RefreshReport {
  // Per name whose addresses changed.
  changes: { host: string; added: string[]; removed: string[] }[];
}

let units = 0;

// How long a guest may take from QEMU's start to its worker's readiness: its boot takes about a
// second and a half on a host with KVM.
const GUEST_READY_TIMEOUT_MS = 30_000;

// Checks that `pid` is the launcher that made the namespaces of the sandbox's process it reported:
// its parent, in the same network namespace, in a user namespace of its own, the host's ones
// excepted. Throws otherwise.
export const verifyLauncher = (pid: number, status: string): number => {
  let child: unknown;
  try {
    child = (JSON.parse(status) as Record<string, unknown>)['child-pid'];
  } catch {
    child = undefined;
  }
  if (typeof child !== 'number' || !Number.isInteger(child) || child <= 0) {
    throw new Error('the launcher reported no process');
  }
  const wrong = (why: string): never => {
    throw new Error(`the sandbox's namespaces are not those its launcher made: ${why}`);
  };
  try {
    const parent = /^PPid:\s+(\d+)$/m.exec(readFileSync(`/proc/${child}/status`, 'utf8'))?.[1];
    if (parent !== String(pid)) wrong(`process ${child} is not a child of ${pid}`);
    const ns = (who: number | 'self', kind: string) => readlinkSync(`/proc/${who}/ns/${kind}`);
    if (ns(child, 'net') !== ns(pid, 'net')) wrong('the network namespace differs');
    const user = ns(pid, 'user');
    if (user === ns('self', 'user') || user === ns(child, 'user')) {
      wrong("the launcher's user namespace is not its own");
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("the sandbox's namespaces")) throw error;
    wrong(errorMessage(error));
  }
  return child;
};

const iso = (date: Date): string => date.toISOString();

// What the sandbox's HTTP clients are given to reach the names of the proxy: its address, with the
// session's credential, and what they reach without it. These reach the worker on the protocol's
// descriptors, never on a command line.
// NO_PROXY is held to what an environment takes at ease: a scope of twenty thousand destinations
// would not fit in one variable of a command's environment.
const MAX_NO_PROXY_CHARS = 16 * 1024;

// `address` is where the commands reach the proxy's port: the namespace's loopback, or, from a
// virtual machine, its host's address on the guest's network, which QEMU takes to that loopback.
const proxyEnvironment = (
  token: string,
  resolved: ResolvedEngagement,
  address: string,
): { variables: Record<string, string>; warnings: string[] } => {
  const proxy = `http://${PROXY_USER}:${token}@${address}:${PROXY_PORT}`;
  // Clients match a NO_PROXY name against every name that ends with it, Python's requests with no
  // dot between: a name reached directly that ends a name of the proxy would take that one away
  // from the proxy, its only way. It is left out, and reached directly by its addresses.
  const proxiedHosts = resolved.proxied.map(({ host }) => host);
  const shadowing = resolved.names
    .map(({ host }) => host)
    .filter((host) => proxiedHosts.some((proxied) => proxied.endsWith(host)));
  const destinations = [
    ...resolved.names.flatMap(({ host, addresses }) =>
      shadowing.includes(host) ? addresses : [host, ...addresses],
    ),
    ...resolved.engagement.allow.flatMap((entry) =>
      entry.kind === 'network' ? [`${entry.network.address}/${entry.network.prefix}`] : [],
    ),
  ];
  const listed = ['localhost', '127.0.0.1', '::1'];
  let length = listed.join(',').length;
  let left = 0;
  for (const destination of destinations) {
    if (length + 1 + destination.length > MAX_NO_PROXY_CHARS) {
      left += 1;
      continue;
    }
    listed.push(destination);
    length += 1 + destination.length;
  }
  const direct = listed.join(',');
  return {
    variables: {
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      NO_PROXY: direct,
      no_proxy: direct,
    },
    warnings: [
      ...(shadowing.length === 0
        ? []
        : [
            `NO_PROXY leaves out ${shadowing.join(', ')}, which names reached through the proxy end with: an HTTP client sends it to the proxy, which refuses it, unless told not to use the proxy, as curl is with --noproxy`,
          ]),
      ...(left === 0
        ? []
        : [
            `NO_PROXY leaves out ${left} of the ${destinations.length} names, addresses and networks reached directly, past ${MAX_NO_PROXY_CHARS} characters: an HTTP client sends those to the proxy, which refuses them, unless told not to use it, as curl is with --noproxy`,
          ]),
    ],
  };
};

const proxyPolicy = (token: string, resolved: ResolvedEngagement): ProxyPolicy => {
  const { scope, engagement } = resolved;
  return {
    token,
    names: resolved.proxied.map(({ host, ports }) =>
      ports === undefined ? { host } : { host, ports },
    ),
    direct: { allow: scope.allow, deny: scope.deny },
    ...(engagement.window === undefined ? {} : { window: engagement.window }),
    ...(engagement.newConnectionsPerSecond === undefined
      ? {}
      : { newConnectionsPerSecond: engagement.newConnectionsPerSecond }),
  };
};

// pasta reaches an address of this host as the host itself, its services listening there
// included: a scope that authorizes one, as a laboratory on this machine does, is told.
const ownAddressesWarning = (scope: Scope): string[] => {
  const own = authorizedAmong(scope, hostAddresses());
  return own.length === 0
    ? []
    : [
        `the scope authorizes addresses of this host, ${own.join(', ')}: the sandbox reaches the services of this host listening there`,
      ];
};

export class SecuritySession implements EngagementWindow {
  readonly ended: AbortSignal;
  private readonly ending = new AbortController();
  private closing: Promise<void> | null = null;
  private refreshing: Promise<unknown> = Promise.resolve();
  private reportedFailure = false;
  // What the broker records each call by, with an evidence log.
  readonly recorder: CallRecorder | undefined;
  // What the session's copies may still take.
  private readonly copiesBudget = { left: COPIES_LIMIT_BYTES };
  // Why the evidence log cannot be written, once it cannot: the session goes on unrecorded no more.
  private evidenceFailure: string | null = null;
  private evidenceEnd: { level: 'info' | 'warning'; text: string } | null = null;
  // Aborted once the evidence log cannot be written: the commands running are cancelled.
  private readonly unrecorded = new AbortController();
  private readonly ticker: ReturnType<typeof setInterval>;

  private constructor(
    readonly backend: WorkerBackend,
    // The process whose namespaces the network is configured in.
    readonly pid: number,
    private readonly control: NetworkControl,
    private readonly directory: SandboxDirectory,
    private readonly engagement: Engagement,
    private resolved: ResolvedEngagement,
    private readonly options: SecurityOptions,
    // What the operator is told at the start: what the limits or the directory could not do.
    readonly warnings: string[],
    private readonly proxy: RunningProxy | null,
    // The proxy's credential, which the variables of the worker's commands carry.
    private readonly token: string | null,
    // The evidence log, when the engagement asks for one.
    readonly evidence: EvidenceRecorder | null,
    evidenceFailure: { handle: (reason: string) => void },
    // The sandbox's first process, through whose root the copies read its /tmp.
    private readonly sandboxProcess: SandboxProcess | null,
    jobFacts: { handle: (fact: JobMessage) => void },
    // Told when the worker is lost.
    sandboxLoss: { handle: (reason: string) => void },
    // The networks of the guest, when the commands run in a virtual machine.
    private readonly guestNetwork: GuestNetwork | null,
    // What of the project is hidden from the tools, relative to it.
    private readonly hidden: HiddenPaths,
  ) {
    // The commands running end with the window, or with the evidence log once it cannot be written.
    this.ended = AbortSignal.any([this.ending.signal, this.unrecorded.signal]);
    evidenceFailure.handle = (reason) => this.evidenceFailed(reason);
    if (evidence !== null && sandboxProcess !== null) {
      const secrets = [
        ...hostSecrets(options.env),
        ...(token === null ? [] : [{ value: token, what: 'proxy credential' }]),
      ];
      this.recorder = callRecorder(
        evidence,
        secrets,
        (output, owner, kind) => this.preserve(output, owner, kind),
        (why) => this.options.notice('warning', `evidence: ${why}`),
      );
      jobFacts.handle = (fact) => this.jobFact(fact);
    }
    const early = evidence?.failed() ?? null;
    if (early !== null) this.evidenceFailed(early);
    sandboxLoss.handle = (reason) => this.sandboxLost(reason);
    const lost = backend.failure();
    if (lost !== null) this.sandboxLost(lost);
    // However the network stops for a failure, as when pasta ends by itself, the operator is told
    // and the proxy stops with it at once rather than at the next tick: it is a way out of its own,
    // which the table that closes the network refuses too.
    void control.stopped.then((reason) => {
      if (this.closing === null) this.reportNetworkFailure();
      void this.closeNetwork(reason);
    });
    // A proxy that ends by itself leaves the names reached through it without a way: the network
    // closes, as when pasta ends, and the watch tells it. Its socket stays held by the host until
    // the proxy is stopped, so no command of the sandbox takes its port meanwhile.
    void proxy?.ended.then((reason) => {
      if (this.closing === null && reason !== 'the proxy was stopped') {
        void this.closeNetwork(`the proxy stopped: ${reason}`);
      }
    });
    this.ticker = setInterval(() => this.tick(), TICK_MS);
    // The watch never keeps the process alive by itself.
    this.ticker.unref?.();
  }

  // Starts the sandbox, or says why it cannot start. Nothing is left of one that did not.
  static async start(options: SecurityOptions): Promise<SecuritySession | { error: string }> {
    const now = options.now ?? (() => new Date());
    const tools = options.tools ?? networkTools();
    if (typeof tools === 'string') return { error: `the security sandbox needs ${tools}` };
    if (!atLeast(options.host.version, OVERLAY_BWRAP_VERSION)) {
      return {
        error: `the security sandbox needs Bubblewrap ${OVERLAY_BWRAP_VERSION.join('.')} or later; ${options.host.bwrap} is version ${options.host.version.join('.')}`,
      };
    }
    const read = await readEngagement(options.engagementPath);
    if (!read.ok) return { error: read.error };
    const engagement = read.value;
    if (options.engagementSha256 !== undefined) {
      const actual = sha256(engagement.source?.bytes ?? Buffer.alloc(0));
      if (actual !== options.engagementSha256) {
        return {
          error: `the engagement file ${options.engagementPath} has sha256 ${actual}, not the expected ${options.engagementSha256}`,
        };
      }
    }
    if (options.requireWindow === true && engagement.window === undefined) {
      return {
        error:
          'an unattended task needs an engagement with a window, which bounds when it may reach its targets',
      };
    }
    const ended = (): string | null =>
      windowState(engagement, now()) === 'after' && engagement.window !== undefined
        ? `the engagement window ended at ${iso(engagement.window.until)}`
        : null;
    if (ended() !== null) return { error: ended() as string };
    const resolved = await resolveEngagement(engagement, options.resolve ?? lookupAll);
    if (!resolved.ok) return { error: resolved.error };
    const proxied = resolved.value.proxied.length > 0;
    const guestFor =
      options.vm === undefined
        ? null
        : guestHost({
            ...(options.vm.kernel === undefined ? {} : { kernel: options.vm.kernel }),
            ...(options.vm.qemuFixed === undefined ? {} : { qemuFixed: options.vm.qemuFixed }),
          });
    if (guestFor !== null && 'error' in guestFor) {
      return { error: `the virtual machine cannot start: ${guestFor.error}` };
    }
    // Null when the sandbox's processes get a core scheduling cookie of their own, or why not.
    const cores = coreSchedulingProblem();
    const secrets = await projectSecrets(options.launch.root, engagement.reveal ?? []);
    if ('error' in secrets) return secrets;
    // pasta's memory, and the proxy's, come out of the sandbox's, whatever limits it: the
    // session's budget stays three quarters.
    const limits = await prepareLimits(
      options.env,
      {
        ...defaultLimits(),
        ...(options.memoryBytes === undefined ? {} : { memoryBytes: options.memoryBytes }),
      },
      PASTA_LIMITS.memoryBytes + (proxied ? PROXY_PROCESS_LIMITS.memoryBytes : 0),
    );
    if (
      limits.how !== 'cgroup' ||
      limits.scope === undefined ||
      limits.clean === undefined ||
      limits.memoryBytes === undefined
    ) {
      return {
        error: `the security sandbox needs the limits of a cgroup: ${limits.warnings.join('; ')}`,
      };
    }
    if (options.signal?.aborted === true) return { error: 'the start of the sandbox was given up' };
    // The evidence log, which the sandbox must not see, is opened before anything runs. A failure
    // to write it is the session's to handle once it exists, and the start's until then.
    const evidenceFailure: { handle: (reason: string) => void } = { handle: () => undefined };
    let evidence: EvidenceRecorder | null = null;
    if (engagement.evidence !== undefined) {
      const store = openEvidenceStore({
        dir: engagement.evidence.dir,
        // What the sandbox sees: the project, the directories bound read-only, and the worker's
        // own files, the source tree included when it runs from source.
        forbidden: [
          options.launch.root,
          ...options.launch.readOnlyDirs,
          ...sandboxedWorker(options.launch.tools).mounts.map(({ source }) => source),
        ],
        engagementBytes: engagement.source?.bytes ?? Buffer.alloc(0),
        onFailure: (reason) => evidenceFailure.handle(reason),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.evidenceMaxBytes === undefined ? {} : { maxBytes: options.evidenceMaxBytes }),
      });
      if ('error' in store) return store;
      evidence = new EvidenceRecorder(store, now);
      options.onEvidence?.({ state: 'opened', path: evidence.path });
    }
    // Ends the log of a session that did not start, and tells its end.
    const closeUnstarted = async (reason: string): Promise<void> => {
      if (evidence === null) return;
      const summary = await evidence.close({ outcome: 'not started', reason });
      options.onEvidence?.(closedFact(summary, evidence.failed()));
    };
    const created = createSandboxDirectory(options.env);
    if ('error' in created) {
      await closeUnstarted(created.error);
      return created;
    }
    const { directory } = created;
    const etc = join(directory.path, 'etc');
    let control: NetworkControl | null = null;
    let proxy: RunningProxy | null = null;
    let preparing: Promise<void> = Promise.resolve();
    // Given up with the start: the preparation's helpers are killed, so the undoing that waits for
    // it does not outlast the start's time by theirs.
    const abandon = new AbortController();
    // Undoes what the start made, and says what could not be undone, with why it did not start.
    const undo = async (why: string): Promise<{ error: string }> => {
      abandon.abort();
      const left: string[] = [];
      // What the preparation made is ended once it has stopped. Its failure is told unless it is
      // the reason already, or only that it was given up: it can hold one of undoing what it made.
      await preparing.catch((error: unknown) => {
        const failure = errorMessage(error);
        if (failure !== GIVEN_UP && !why.includes(failure)) left.push(failure);
      });
      // The network first: the proxy, once stopped, frees its port in the sandbox's network, which
      // a process of the sandbox could take while the network still lets requests out.
      const network = control?.dispose().catch((error: unknown) => {
        left.push(`the network did not end: ${errorMessage(error)}`);
      });
      await control?.close().catch(() => undefined);
      await proxy?.stop().catch((error: unknown) => {
        left.push(`the proxy did not end: ${errorMessage(error)}`);
      });
      await network;
      try {
        removeWorkspaceDirectory(directory);
      } catch (error) {
        // Still listed as live: the exit handler and the next session try again.
        left.push(`the sandbox directory was not removed: ${errorMessage(error)}`);
      }
      const error = [why, ...left].join('; ');
      await closeUnstarted(error);
      return { error };
    };
    try {
      mkdirSync(etc, { mode: 0o700 });
      writeFileSync(join(etc, 'hosts'), hostsFile(resolved.value), { mode: 0o644 });
    } catch (error) {
      return undo(`the hosts file of the sandbox cannot be written: ${errorMessage(error)}`);
    }
    const writes = join(directory.path, 'writes');
    try {
      mkdirSync(writes, { mode: 0o700 });
    } catch (error) {
      return undo(`the directory of the project's writes cannot be made: ${errorMessage(error)}`);
    }
    const hiddenFile = join(directory.path, 'hidden');
    const hiddenDirectory = join(directory.path, 'covered');
    const hides = secrets.hidden.length + secrets.covered.length > 0;
    if (hides) {
      try {
        writeFileSync(hiddenFile, '', { mode: 0o444, flag: 'wx' });
        mkdirSync(hiddenDirectory, { mode: 0o555 });
      } catch (error) {
        return undo(
          `what covers the project's hidden files cannot be made: ${errorMessage(error)}`,
        );
      }
    }
    let guest: GuestLaunch | null = null;
    const guestWarnings: string[] = [];
    if (guestFor !== null) {
      const { scope } = resolved.value;
      const made = guestLaunch(guestFor, options.launch, {
        directory: directory.path,
        networks: [...scope.allow.map(({ network }) => network), ...scope.deny],
        memoryBytes: limits.memoryBytes ?? 0,
        hashOutputs: evidence !== null,
      });
      if ('error' in made) return undo(`the virtual machine cannot start: ${made.error}`);
      guest = made;
      for (const id of guestFor.fixedByOperator) {
        const program = ADVISORIES.find((advisory) => advisory.id === id)?.program ?? 'QEMU';
        const release =
          program === 'QEMU'
            ? `QEMU ${guestFor.qemuVersion}`
            : guestFor.slirpVersion === null
              ? 'the libslirp QEMU runs, whose release cannot be read,'
              : `libslirp ${guestFor.slirpVersion}`;
        guestWarnings.push(
          `the operator says ${release} holds the fix of ${id}, which its release does not show`,
        );
      }
      guestWarnings.push(...firmwareWarnings(guestFor.firmware));
      guestWarnings.push(...processorWarnings(guestFor.processor, cores));
      for (const network of made.shadowed) {
        guestWarnings.push(
          `the scope's ${network.address}/${network.prefix} holds the virtual machine's own network, ${network.family === 4 ? made.network.network : made.network.network6}, whose addresses the guest cannot reach`,
        );
      }
    }
    // With an evidence log, the sandbox's first process, by its id and its start: the outputs the
    // worker saves in the sandbox's /tmp are read through its root.
    const root: { process: SandboxProcess | null } = { process: null };
    const jobFacts: { handle: (fact: JobMessage) => void } = { handle: () => undefined };
    const sandboxLoss: { handle: (reason: string) => void } = { handle: () => undefined };
    units += 1;
    const sandboxUnit = `nullrivet-sandbox-${process.pid}-${units}.scope`;
    const unit = `nullrivet-pasta-${process.pid}-${units}.scope`;
    const proxyUnit = `nullrivet-proxy-${process.pid}-${units}.scope`;
    const scope = limits.scope;
    const clean = limits.clean;
    const token = proxied ? randomBytes(32).toString('hex') : null;
    const environment =
      token === null
        ? null
        : proxyEnvironment(token, resolved.value, guest?.network.gateway ?? '127.0.0.1');
    // Told once per name and address: the proxy refuses a name that came to resolve to an address
    // the scope authorizes directly, where the sandbox reaches it without the proxy.
    const told = new Set<string>();
    const report = (event: ProxyEvent): void => {
      evidence?.proxy(event);
      if (event.type !== 'refused' || event.direct !== true || told.has(event.reason)) return;
      told.add(event.reason);
      options.notice(
        'warning',
        `${event.reason}: the sandbox reaches that address without the proxy, as the scope authorizes`,
      );
    };
    const startProxy =
      options.proxy ??
      proxyProcess({
        bwrap: options.host.bwrap,
        arch: options.host.arch,
        clean,
        scope: {
          prefix: scope(proxyUnit, PROXY_PROCESS_LIMITS),
          env: limits.env,
          unit: proxyUnit,
          limits: PROXY_PROCESS_LIMITS,
        },
      });
    let pid = 0;
    const prepare = (launched: Launched): Promise<void> => {
      preparing = (async () => {
        const child = verifyLauncher(launched.pid, launched.status);
        pid = launched.pid;
        // Everything the sandbox runs descends from its first process, held at the gate until
        // released: given a cookie now, no command, and no thread of QEMU's, shares a core with
        // the host's processes while it runs.
        if (cores === null) separateCores(child);
        if (evidence !== null) {
          const started = processStart(child);
          if (started === null) throw new Error("the sandbox's first process cannot be found");
          root.process = { pid: child, start: started };
        }
        // The network's control owns the namespaces once it is prepared; until then, a failure
        // releases them here.
        const namespaces = pinNamespaces(launched.pid);
        if (token !== null) {
          try {
            // In the sandbox's network, before pasta gives it a way out: no process of the host
            // reaches the proxy, and nothing of the sandbox runs yet to take its port.
            const endpoint = await namespaceEndpoint(tools, namespaces, PROXY_PORT, abandon.signal);
            proxy = await startProxy({
              policy: proxyPolicy(token, resolved.value),
              report,
              endpoint,
              signal: abandon.signal,
            });
          } catch (error) {
            releaseNamespaces(namespaces);
            throw error;
          }
        }
        let proxyEnd: string | null = null;
        void proxy?.ended.then((reason) => {
          proxyEnd = reason;
        });
        control = await NetworkControl.prepare(tools, namespaces, resolved.value.scope, {
          ...(options.address === undefined ? {} : { address: options.address }),
          pasta: {
            // pasta holds the namespace by a file of its own, and does not end by itself with the
            // sandbox: the manager stops it once the sandbox's scope ends, a host killed with
            // SIGKILL included.
            prefix: scope(unit, PASTA_LIMITS, sandboxUnit),
            env: limits.env,
            unit,
            limits: PASTA_LIMITS,
          },
          ...(proxy === null ? {} : { proxyPort: PROXY_PORT }),
          ...(guest === null ? {} : { loopback: 'proxy-only' as const }),
          signal: abandon.signal,
        });
        // Checked again right before the release: the start can take longer than the window, and
        // the proxy can end while the network is prepared.
        const gone = ended();
        if (gone !== null) throw new Error(gone);
        if (proxyEnd !== null) throw new Error(`the proxy stopped: ${proxyEnd}`);
      })();
      return preparing;
    };
    const warnings = [
      ...limits.warnings,
      ...guestWarnings,
      ...created.warnings,
      ...ownAddressesWarning(resolved.value.scope),
      ...secrets.warnings,
      ...(environment?.warnings ?? []),
    ];
    // Written and synced before the worker exists: it runs nothing the log has not seen start.
    if (evidence !== null) {
      const applied = scopeRecord(resolved.value.scope);
      const source = engagement.source;
      const started = evidence.sessionStarted({
        nullrivet: packageJson.version,
        profile: 'security',
        engagement: {
          path: source?.path ?? options.engagementPath,
          sha256: sha256(source?.bytes ?? Buffer.alloc(0)),
          ...(engagement.name === undefined ? {} : { name: engagement.name }),
        },
        scope: applied.record,
        scopeSha256: applied.sha256,
        names: resolved.value.names,
        proxied: resolved.value.proxied,
        // What the tools do not see of the project; the engagement's copy holds what it revealed.
        project: { hidden: secrets.hidden, covered: secrets.covered },
        coreScheduling: cores === null ? { applied: true } : { applied: false, reason: cores },
        host: hostInventory(options.host, tools, systemdRunPath()),
        ...(guest === null ? {} : { vm: guest.record }),
        warnings,
      });
      if (!started) return undo(evidence.failed() ?? 'the evidence log cannot be written');
    }
    let backend: WorkerBackend;
    try {
      backend = await WorkerBackend.start({
        launch: limitedLaunch(
          securityLaunch(options.launch, {
            tools,
            hostsDirectory: etc,
            writes: { directory: writes, bytes: projectWritesBytes(limits.memoryBytes) },
            ...(evidence === null ? {} : { hashOutputs: true }),
            ...(hides
              ? {
                  hidden: {
                    file: hiddenFile,
                    files: secrets.hidden.map((path) => join(options.launch.root, path)),
                    directory: hiddenDirectory,
                    directories: secrets.covered.map((path) => join(options.launch.root, path)),
                  },
                }
              : {}),
            ...(guest === null
              ? {}
              : { vm: { command: guest.command, binds: guest.binds, devices: guest.devices } }),
          }),
          limits as LimitedStart,
          sandboxUnit,
        ),
        tools: options.launch.tools,
        jobs: true,
        prepare,
        // A guest boots before its worker is ready.
        ...(guest === null ? {} : { readyTimeoutMs: GUEST_READY_TIMEOUT_MS }),
        ...(evidence === null ? {} : { onJobFact: (fact: JobMessage) => jobFacts.handle(fact) }),
        onLost: (reason: string) => sandboxLoss.handle(reason),
        ...(environment === null ? {} : { environment: environment.variables }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.prepareTimeoutMs === undefined
          ? {}
          : { prepareTimeoutMs: options.prepareTimeoutMs }),
      });
    } catch (error) {
      return undo(`the security sandbox did not start: ${errorMessage(error)}`);
    }
    return new SecuritySession(
      backend,
      pid,
      control as unknown as NetworkControl,
      directory,
      engagement,
      resolved.value,
      options,
      warnings,
      proxy,
      token,
      evidence,
      evidenceFailure,
      root.process,
      jobFacts,
      sandboxLoss,
      guest?.network ?? null,
      { hidden: secrets.hidden, covered: secrets.covered },
    );
  }

  // The scope as lines of facts, for the operator and the system prompts, and what is in force of
  // it: nothing, once the window ended or the network stopped. Then what is hidden from the tools,
  // which stays hidden either way.
  scope(): string[] {
    const failure = this.control.failure();
    const stopped = this.ending.signal.aborted
      ? this.closed()
      : failure === null
        ? null
        : `the sandbox's network stopped: ${failure}`;
    return [
      ...describeScope(this.resolved),
      ...(stopped === null ? [] : [`None of it is in force: ${stopped}.`]),
      ...describeHidden(this.hidden),
    ];
  }

  // Why commands cannot run now; null while the window is open.
  closed(): string | null {
    if (this.evidenceFailure !== null) return 'the evidence log cannot be written';
    const window = this.engagement.window;
    if (this.ending.signal.aborted && window !== undefined) {
      return `the engagement window ended at ${iso(window.until)}`;
    }
    if (this.closing !== null) return 'the sandbox was closed';
    switch (windowState(this.engagement, this.now())) {
      case 'before':
        return `the engagement window opens at ${iso((window as { from: Date }).from)}`;
      case 'after':
        this.endOnce();
        return `the engagement window ended at ${iso((window as { until: Date }).until)}`;
      default:
        return null;
    }
  }

  // Ends the window the first time it is seen past its end, by a call or by the watch: an end told
  // is one for good, which a clock that goes back after, as a clock set ahead and then corrected,
  // does not open again. The watch alone would see it within a second, when the clock may be back.
  private endOnce(): void {
    if (this.closing !== null || this.ending.signal.aborted) return;
    void this.end().catch((error: unknown) =>
      this.options.notice(
        'warning',
        `the end of the engagement window failed: ${errorMessage(error)}`,
        'window.ended',
      ),
    );
  }

  // Resolves the names again and puts the new scope in force, then its hosts file. Refreshes run
  // one after another; a close goes ahead of them, and none puts anything in force after it.
  refresh(): Promise<RefreshReport | { error: string }> {
    const run = this.refreshing
      .then(() => this.refreshNow())
      .then((report) => {
        if ('error' in report) this.evidence?.scopeRefreshFailed(report.error);
        return report;
      });
    this.refreshing = run.catch(() => undefined);
    return run;
  }

  private async refreshNow(): Promise<RefreshReport | { error: string }> {
    const stopped = (): { error: string } | null =>
      this.closing !== null || this.ending.signal.aborted
        ? { error: this.closed() ?? 'the sandbox was closed' }
        : null;
    let stop = stopped();
    if (stop !== null) return stop;
    const resolved = await resolveEngagement(this.engagement, this.options.resolve ?? lookupAll);
    stop = stopped();
    if (stop !== null) return stop;
    if (!resolved.ok) return { error: `nothing changed: ${resolved.error}` };
    // The guest's addresses cannot change while it runs: a scope that reached into them would
    // hold destinations the guest cannot reach, on its own link. A name cannot lead there today,
    // since a private address needs a cidr of the file, there from the start, which the guest's
    // networks were chosen to avoid; this holds should a scope come to change otherwise.
    if (this.guestNetwork !== null) {
      const { scope } = resolved.value;
      const overlap = guestOverlap(this.guestNetwork, [
        ...scope.allow.map(({ network }) => network),
        ...scope.deny,
      ]);
      if (overlap !== null) {
        const reason = `the refreshed scope holds ${overlap.address}/${overlap.prefix}, inside the virtual machine's own network`;
        void this.closeNetwork(reason);
        return { error: `the network was closed: ${reason}` };
      }
    }
    const etc = join(this.directory.path, 'etc');
    try {
      writeFileSync(join(etc, 'hosts.new'), hostsFile(resolved.value), { mode: 0o644 });
    } catch (error) {
      return { error: `nothing changed: the hosts file cannot be written: ${errorMessage(error)}` };
    }
    // While the kernel takes the new scope, the proxy holds both, and refuses an address either
    // authorizes directly.
    const { scope } = resolved.value;
    try {
      await this.proxy?.setDirect({
        allow: [...this.resolved.scope.allow, ...scope.allow],
        deny: scope.deny,
      });
    } catch (error) {
      const reason = `the proxy did not take the new scope: ${errorMessage(error)}`;
      void this.closeNetwork(reason);
      return { error: `the network was closed: ${reason}` };
    }
    stop = stopped();
    if (stop !== null) return stop;
    try {
      await this.control.replace(scope);
    } catch (error) {
      // A replacement that fails closes the network itself.
      return { error: `the network was closed: ${errorMessage(error)}` };
    }
    stop = stopped();
    if (stop !== null) return stop;
    try {
      await this.proxy?.setDirect(resolved.value.scope);
    } catch (error) {
      // The proxy would hold a name to the scope before it: the network closes.
      const reason = `the proxy did not take the new scope: ${errorMessage(error)}`;
      void this.closeNetwork(reason);
      return { error: `the network was closed: ${reason}` };
    }
    stop = stopped();
    if (stop !== null) return stop;
    try {
      renameSync(join(etc, 'hosts.new'), join(etc, 'hosts'));
    } catch (error) {
      // The scope in force and the names the sandbox reads would disagree: the network closes.
      const reason = `the hosts file cannot be replaced: ${errorMessage(error)}`;
      void this.closeNetwork(reason);
      return { error: `the network was closed: ${reason}` };
    }
    stop = stopped();
    if (stop !== null) return stop;
    // NO_PROXY follows what is reached directly now, for the commands started from here on.
    if (this.token !== null) {
      const address = this.guestNetwork?.gateway ?? '127.0.0.1';
      const previous = proxyEnvironment(this.token, this.resolved, address).warnings;
      const next = proxyEnvironment(this.token, resolved.value, address);
      this.backend.setEnvironment(next.variables);
      for (const warning of next.warnings) {
        if (!previous.includes(warning)) this.options.notice('warning', warning);
      }
    }
    // The names of the proxy too, whose addresses it resolves again for each connection anyway.
    const named = (value: ResolvedEngagement) => [
      ...value.names,
      ...value.proxied.filter(
        (entry, index) => value.proxied.findIndex(({ host }) => host === entry.host) === index,
      ),
    ];
    const before = new Map(named(this.resolved).map(({ host, addresses }) => [host, addresses]));
    const changes = named(resolved.value).flatMap(({ host, addresses }) => {
      const old = before.get(host) ?? [];
      const added = addresses.filter((address) => !old.includes(address));
      const removed = old.filter((address) => !addresses.includes(address));
      return added.length + removed.length === 0 ? [] : [{ host, added, removed }];
    });
    this.evidence?.scopeRefreshed(this.resolved.scope, resolved.value.scope, changes);
    this.resolved = resolved.value;
    return { changes };
  }

  // Ends everything the sandbox holds, in order: the watch, the network with pasta's scope, the
  // proxy, the worker, the directory. Idempotent; the network closes at once, whatever a refresh is doing.
  close(): Promise<void> {
    if (this.closing === null) {
      clearInterval(this.ticker);
      const network = this.control.dispose();
      const proxy = this.afterNetwork(this.control.close());
      this.closing = (async () => {
        const failures: string[] = [];
        await network.catch((error: unknown) => failures.push(errorMessage(error)));
        await proxy?.catch((error: unknown) =>
          failures.push(`the proxy did not end: ${errorMessage(error)}`),
        );
        // With an evidence log, the jobs are stopped and the copies under way waited for while the
        // sandbox, whose /tmp they read, still runs: a job's end brings its log.
        if (this.evidence !== null) {
          await this.backend.stopJobs().catch((error: unknown) => {
            // A lost worker takes its jobs with it: its sandbox's processes are killed with it,
            // which closing the worker below waits for.
            if (!(error instanceof BackendLostError)) {
              failures.push(`the jobs could not be stopped: ${errorMessage(error)}`);
            }
          });
          await this.evidence.drain();
        }
        const workerEnded = await this.backend.close().then(
          () => true,
          (error: unknown) => {
            failures.push(errorMessage(error));
            return false;
          },
        );
        // The calls the worker's end failed come back first: their outcome goes in before the end.
        await new Promise((resolve) => setImmediate(resolve));
        // The worker's close confirmed Bubblewrap's first process ended. A job's processes all
        // run in the sandbox's PID namespace, or in the guest, which end with it: a job whose end
        // the worker never reported, as when the sandbox was lost while it ran, ended with them.
        // Without that confirmation the job is left without an end, which the verification
        // reports.
        if (workerEnded) {
          this.evidence?.jobsLost(this.backend.failure() ?? 'the sandbox was closed');
        }
        await this.closeEvidence();
        try {
          removeWorkspaceDirectory(this.directory);
        } catch (error) {
          failures.push(errorMessage(error));
        }
        if (failures.length > 0) {
          throw new Error(`the security sandbox did not end cleanly: ${failures.join('; ')}`);
        }
      })();
    }
    return this.closing;
  }

  // Stops the proxy once the network is closed: stopped before, it would free its port in the
  // sandbox's network while requests could still leave, and a command of the sandbox could take the
  // port to receive what the others send to the proxy, their credential included.
  private afterNetwork(closed: Promise<void>): Promise<void> | undefined {
    const { proxy } = this;
    if (proxy === null) return undefined;
    return closed.then(
      () => proxy.stop(),
      () => proxy.stop(),
    );
  }

  // Closes the network for a failure, then the proxy, and tells what of them did not end.
  private async closeNetwork(reason: string): Promise<void> {
    await this.afterNetwork(this.control.close(reason))?.catch((error: unknown) =>
      this.options.notice('warning', `the proxy did not end: ${errorMessage(error)}`),
    );
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  // The evidence log cannot be written: the session stops by ways that do not depend on it, the
  // network closed, the commands running cancelled, every call refused and the jobs stopped, and
  // the operator is told.
  private evidenceFailed(reason: string): void {
    if (this.evidenceFailure !== null) return;
    this.evidenceFailure = reason;
    this.unrecorded.abort();
    void this.closeNetwork('the evidence log cannot be written');
    void this.backend
      .stopJobs()
      .catch((error: unknown) =>
        this.options.notice('warning', `the jobs could not be stopped: ${errorMessage(error)}`),
      );
    this.options.notice(
      'warning',
      `The evidence log cannot be written, so the network is closed and commands are refused: ${reason}`,
      'evidence.failed',
    );
  }

  // The worker was lost, and its sandbox with it: the network closes now rather than at the close,
  // so that what is in force is what the session says, and the watch tells it. After the window's
  // end or the session's close the network is closed already.
  private sandboxLost(reason: string): void {
    if (this.closing !== null || this.ending.signal.aborted) return;
    void this.closeNetwork(`the tool sandbox stopped (${reason})`);
  }

  // Copies an output the worker saved into the evidence directory, and tells the operator when the
  // copy is not what the worker saved, or could not be made.
  private async preserve(
    output: ReportedOutput,
    owner: string,
    kind: 'calls' | 'jobs',
  ): Promise<Record<string, unknown>> {
    const evidence = this.evidence as EvidenceRecorder;
    // Opened for each copy, once the sandbox stands: before its release, its first process is still
    // in the host's root. Its id is checked to be the same process still, by its start.
    const sandbox = this.sandboxProcess as SandboxProcess;
    let rootFd: number;
    try {
      if (processStart(sandbox.pid) !== sandbox.start) throw new Error('the sandbox has ended');
      rootFd = openSync(`/proc/${sandbox.pid}/root`, constants.O_RDONLY | constants.O_DIRECTORY);
    } catch (error) {
      const why = `the sandbox's files cannot be reached: ${errorMessage(error)}`;
      return { stream: output.stream, preservation: 'omitted', omitted: why, matchesSaved: null };
    }
    try {
      const { record, problem, fatal } = await preserveOutput(
        output,
        owner,
        { kind, rootFd },
        { store: evidence.store, partBytes: outputFiles.partBytes, budget: this.copiesBudget },
      );
      if (problem !== null) this.options.notice('warning', `evidence: ${problem}`);
      // The evidence directory could not take a copy: the evidence log fails, and with it the
      // session, as for a write of the log itself.
      if (fatal !== null) evidence.fail(`an output could not be preserved: ${fatal}`);
      return record;
    } finally {
      closeSync(rootFd);
    }
  }

  // A fact of a background job, as the worker sent it: its start, and its end with its log.
  private jobFact(fact: JobMessage): void {
    const evidence = this.evidence as EvidenceRecorder;
    if (fact.type === 'job.started') {
      evidence.jobStarted(fact.jobId, fact.callId);
      return;
    }
    if (fact.type !== 'job.event' || fact.event.type !== 'job.finished') return;
    const { jobId, status, exitCode, signal, durationMs, log } = fact.event;
    evidence.jobEnding(jobId);
    const owner = `job-${jobId}`;
    const finished = (record: Record<string, unknown>): void =>
      evidence.jobFinished(jobId, { status, exitCode, signal, durationMs, log: record });
    if (log === null) {
      finished({ stream: 'log', preservation: 'omitted', omitted: 'the job kept no log' });
      return;
    }
    void evidence.track(
      this.preserve({ ...log, stream: 'log' }, owner, 'jobs').then(finished, (error: unknown) => {
        const why = `the log could not be preserved: ${errorMessage(error)}`;
        finished({ stream: 'log', preservation: 'omitted', omitted: why, matchesSaved: null });
        this.options.notice('warning', `evidence: ${why}`);
      }),
    );
  }

  // Ends the evidence log, and keeps what the operator is told of it, its final hash the anchor to
  // check it with: shown once the session is closed, where an interactive one has restored the
  // terminal.
  private async closeEvidence(): Promise<void> {
    if (this.evidence === null) return;
    const summary = await this.evidence.close({ reason: 'the session ended' });
    const failure = this.evidence.failed();
    const anchor = `the SHA-256 of the last is ${summary.finalHash}. Keep it apart from the log, to check it with --verify-evidence --expected-hash`;
    this.evidenceEnd =
      failure === null
        ? {
            level: 'info',
            text: `The evidence log ${summary.path} holds ${summary.entries} entries; ${anchor}.`,
          }
        : {
            level: 'warning',
            text: `The evidence log ${summary.path} stopped at ${summary.entries} entries, ${failure}; ${anchor}.`,
          };
    this.options.onEvidence?.(closedFact(summary, failure));
  }

  // What the operator is told of the evidence log once the session is closed; null without one.
  evidenceOutcome(): { level: 'info' | 'warning'; text: string } | null {
    return this.evidenceEnd;
  }

  private tick(): void {
    if (this.closing !== null) return;
    if (windowState(this.engagement, this.now()) === 'after') this.endOnce();
    this.reportNetworkFailure();
  }

  // Tells once that the network stopped for a failure, unless the window ended first.
  private reportNetworkFailure(): void {
    const failure = this.control.failure();
    if (failure === null || this.reportedFailure || this.ending.signal.aborted) return;
    this.reportedFailure = true;
    this.evidence?.networkStopped(failure);
    this.options.notice('warning', `the sandbox's network stopped: ${failure}`, 'network.stopped');
  }

  // The end of the window, once: the network closes for good, the commands running are cancelled
  // and the jobs stopped. The kernel already refuses packets past it.
  private async end(): Promise<void> {
    if (this.ending.signal.aborted) return;
    this.ending.abort();
    this.evidence?.windowEnded((this.engagement.window as { until: Date }).until);
    const until = iso((this.engagement.window as { until: Date }).until);
    // Each step is taken whatever the others did, and every failure is told.
    const problems: string[] = [];
    const closed = this.control.close();
    const network = closed.catch((error: unknown) => {
      problems.push(errorMessage(error));
    });
    const proxy = this.afterNetwork(closed)?.catch((error: unknown) => {
      problems.push(`the proxy did not end: ${errorMessage(error)}`);
    });
    try {
      await this.backend.stopJobs();
    } catch (error) {
      problems.push(errorMessage(error));
      // Jobs that could not be confirmed ended go with the worker.
      await this.backend.close().catch((closing: unknown) => {
        problems.push(`the worker could not be closed: ${errorMessage(closing)}`);
      });
    }
    await network;
    await proxy;
    this.options.notice(
      problems.length === 0 ? 'info' : 'warning',
      `The engagement window ended at ${until}: the network is closed, commands are refused, and the running ones were stopped.${problems.length === 0 ? '' : ` ${problems.join('; ')}`}`,
      'window.ended',
    );
  }
}
