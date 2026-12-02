import { errorMessage } from '../errors.ts';
import { BUILTIN_TOOLS } from '../tools/index.ts';
import { createJobTools, type JobSession } from '../tools/jobs.ts';
import type { SandboxProfile, SandboxScope } from '../tools/policy.ts';
import {
  atLeast,
  inspectLaunch,
  type LaunchOptions,
  OVERLAY_BWRAP_VERSION,
  sandboxHost,
  sandboxProject,
  workspaceLaunch,
} from './bwrap.ts';
import { limitedLaunch, prepareLimits } from './limits.ts';
import { type EvidenceFact, type SecurityNotice, SecuritySession } from './security.ts';
import { WorkerBackend } from './worker-backend.ts';
import {
  createWorkspaceDirectory,
  projectFilesystemError,
  referenceTime,
  removeWorkspaceDirectory,
  type WorkspaceDirectory,
} from './workspace.ts';

// What a workspace session needs to read and apply the sandbox's changes once its worker stops.
export interface StartedWorkspace {
  directory: WorkspaceDirectory;
  // The project's real path, the lower layer of the overlay.
  root: string;
  // Changes to the project at or after this time, in nanoseconds, are the host's.
  since: bigint;
}

// A sandbox of the workspace profile, started on a directory of its own.
export interface WorkspaceSandbox {
  backend: WorkerBackend;
  workspace: StartedWorkspace;
}

export type WorkspaceLaunch = () => Promise<
  (WorkspaceSandbox & { warnings: string[] }) | { error: string }
>;

export interface StartedSandbox {
  backend: WorkerBackend;
  scope: SandboxScope;
  // The working directory with its symbolic links resolved: the sandbox exposes the project at
  // its real path only.
  cwd: string;
  workspace?: StartedWorkspace;
  // Starts another sandbox of the workspace profile on a new directory, with the project as it is
  // then, for a session that applies or discards the changes and goes on.
  relaunch?: WorkspaceLaunch;
  // Set for the security profile: it owns the worker, the network and their end.
  security?: SecuritySession;
  warnings: string[];
}

// The engagement of a security sandbox, and where it says what happens to its window and network.
export interface StartEngagement {
  path: string;
  // The SHA-256 the file must have: a file changed since the caller checked it is refused.
  sha256?: string;
  // The engagement must have a window, as an unattended task's must.
  requireWindow?: boolean;
  notice: SecurityNotice;
  // Told where the evidence log is once it is opened, and its end, when the engagement asks for
  // one.
  onEvidence?: (fact: EvidenceFact) => void;
  // The commands run in a virtual machine, with the host's kernel or the one named, and the flaws
  // of QEMU the operator says its build holds the fix of.
  vm?: { kernel?: string; qemuFixed?: readonly string[] };
  // Gives up the start, as an interrupt does.
  signal?: AbortSignal;
}

// Removes the directory of a workspace that did not start. The sandbox can still be ending, with
// the overlay mounted, so a failure leaves it to the exit handler, after the sandbox's processes
// are killed, and to the next session; the reason the sandbox did not start is what is reported.
const discardDirectory = (directory: WorkspaceDirectory): void => {
  try {
    removeWorkspaceDirectory(directory);
  } catch {
    // Still listed as live.
  }
};

// Starts the sandbox of a session, or says why it cannot start. There is no fallback: a session
// that asked for a sandbox does not run its tools without one.
export const startSandbox = async (
  profile: SandboxProfile,
  cwd: string,
  env: Record<string, string | undefined>,
  readOnlyDirs: readonly string[],
  jobs: JobSession,
  engagement?: StartEngagement,
): Promise<StartedSandbox | { error: string }> => {
  const host = sandboxHost();
  if (typeof host === 'string') return { error: host };
  const project = await sandboxProject(cwd, env);
  if ('error' in project) return project;
  // The job tools run in the worker too, with the registry their jobs live in.
  const tools = [...BUILTIN_TOOLS, ...createJobTools(null, jobs)].map((tool) => tool.name);
  const options: LaunchOptions = {
    host,
    root: project.root,
    cwd: project.cwd,
    home: project.home,
    hostEnv: env,
    tools,
    readOnlyDirs,
    jobs,
  };
  const scope = { profile, root: project.root };
  if (profile === 'security') {
    if (engagement === undefined) return { error: 'the security sandbox needs an engagement file' };
    const started = await SecuritySession.start({
      host,
      launch: options,
      env,
      engagementPath: engagement.path,
      ...(engagement.sha256 === undefined ? {} : { engagementSha256: engagement.sha256 }),
      ...(engagement.requireWindow === true ? { requireWindow: true } : {}),
      notice: engagement.notice,
      ...(engagement.onEvidence === undefined ? {} : { onEvidence: engagement.onEvidence }),
      ...(engagement.vm === undefined ? {} : { vm: engagement.vm }),
      ...(engagement.signal === undefined ? {} : { signal: engagement.signal }),
    });
    if ('error' in started) return started;
    return {
      backend: started.backend,
      scope,
      cwd: project.cwd,
      security: started,
      warnings: started.warnings,
    };
  }
  if (profile === 'inspect') {
    const limits = await prepareLimits(env);
    try {
      const backend = await WorkerBackend.start({
        launch: limitedLaunch(inspectLaunch(options), limits),
        tools,
        jobs: true,
      });
      return { backend, scope, cwd: project.cwd, warnings: limits.warnings };
    } catch (error) {
      return { error: `the inspect sandbox did not start: ${errorMessage(error)}` };
    }
  }
  if (!atLeast(host.version, OVERLAY_BWRAP_VERSION)) {
    return {
      error: `the workspace sandbox needs Bubblewrap ${OVERLAY_BWRAP_VERSION.join('.')} or later; ${host.bwrap} is version ${host.version.join('.')}`,
    };
  }
  try {
    const filesystem = projectFilesystemError(project.root);
    if (filesystem !== null) return { error: filesystem };
  } catch (error) {
    return { error: `the workspace sandbox cannot be prepared: ${errorMessage(error)}` };
  }
  // Decided once: every sandbox of the session starts under the same limits.
  const limits = await prepareLimits(env);
  const launch: WorkspaceLaunch = async () => {
    let created: ReturnType<typeof createWorkspaceDirectory>;
    try {
      created = createWorkspaceDirectory(env);
    } catch (error) {
      return { error: `the workspace sandbox cannot be prepared: ${errorMessage(error)}` };
    }
    if ('error' in created) return created;
    let workspace: StartedWorkspace;
    try {
      // Taken before the overlay is mounted: nothing the sandbox does can come before it.
      const since = referenceTime(created.directory, project.root);
      workspace = { directory: created.directory, root: project.root, since };
    } catch (error) {
      discardDirectory(created.directory);
      return { error: `the workspace sandbox cannot be prepared: ${errorMessage(error)}` };
    }
    try {
      const backend = await WorkerBackend.start({
        launch: limitedLaunch(workspaceLaunch(options, workspace.directory), limits),
        tools,
        jobs: true,
      });
      return { backend, workspace, warnings: created.warnings };
    } catch (error) {
      discardDirectory(workspace.directory);
      return { error: `the workspace sandbox did not start: ${errorMessage(error)}` };
    }
  };
  const started = await launch();
  if ('error' in started) return started;
  return {
    backend: started.backend,
    scope,
    cwd: project.cwd,
    workspace: started.workspace,
    relaunch: launch,
    warnings: [...limits.warnings, ...started.warnings],
  };
};
