import { stat } from 'node:fs/promises';
import packageJson from '../../package.json' with { type: 'json' };
import { errorMessage } from '../errors.ts';
import { makeNotDumpable } from '../not-dumpable.ts';
import type { FetchLike } from '../providers/discovery.ts';
import type { Env } from '../providers/env.ts';
import { sandboxHost, sandboxProject } from '../sandbox/bwrap.ts';
import { coreSchedulingProblem } from '../sandbox/core-scheduling.ts';
import { prepareLimits } from '../sandbox/limits.ts';
import { networkTools } from '../sandbox/network/namespace.ts';
import { startSandbox } from '../sandbox/start.ts';
import { guestHost, guestResources } from '../sandbox/vm/launch.ts';
import { COMPILED } from '../sandbox/worker-command.ts';
import { projectFilesystemError, runtimeDirectory } from '../sandbox/workspace.ts';
import { outputFiles } from '../tools/output-files.ts';
import { usableGh } from '../update/provenance.ts';
import { releaseNews, updateTarget } from '../update/update.ts';
import type { DoctorProbes, ReleaseNews, TrialStart } from './checks.ts';

// A probe that throws, as a program that cannot be run does, answers with why instead.
const answer = <T>(probe: () => T, failed: (why: string) => T): T => {
  try {
    return probe();
  } catch (error) {
    return failed(errorMessage(error));
  }
};

const answerLater = async <T>(probe: () => Promise<T>, failed: (why: string) => T): Promise<T> => {
  try {
    return await probe();
  } catch (error) {
    return failed(errorMessage(error));
  }
};

// Starts an inspect sandbox and stops it, as a run starts one: in `cwd`, whose project it binds
// read-only, with the directory of saved output beside it. Without `cwd`, the project is that
// directory, empty; where it cannot be one, as under /dev, the start is not tried. The directory is
// removed at the exit of this process, however it exits, and by a later run when a kill left it.
// The worker's group is killed at the exit as well, so an interrupt leaves nothing running.
const trialStart = async (
  env: Env,
  cwd: string | null,
  signal: AbortSignal,
): Promise<TrialStart> => {
  let reports: string;
  try {
    reports = outputFiles.directory();
  } catch (error) {
    const why = `the directory for saved output cannot be created: ${errorMessage(error)}`;
    return cwd === null ? { untried: `no project to start it with: ${why}` } : { error: why };
  }
  if (cwd === null) {
    const project = await sandboxProject(reports, env);
    if ('error' in project) {
      return {
        untried: `no project to start it with: the working directory cannot be one, nor an empty directory in the temporary directory: ${project.error}`,
      };
    }
  }
  const starting = startSandbox(
    'inspect',
    cwd ?? reports,
    { ...env },
    cwd === null ? [] : [reports],
    'one-shot',
  );
  const interrupted = new Promise<null>((resolve) => {
    if (signal.aborted) resolve(null);
    signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  const started = await Promise.race([starting, interrupted]);
  if (started === null) {
    // The start goes on; what it started is stopped once it ends.
    void starting
      .then((late) => ('backend' in late ? late.backend.close() : undefined))
      .catch(() => undefined);
    return { error: 'interrupted' };
  }
  if ('error' in started) return { error: started.error };
  try {
    await started.backend.close();
  } catch (error) {
    return { error: `it started, and did not stop: ${errorMessage(error)}` };
  }
  return null;
};

// The host's answers, from the functions a run calls.
export const hostProbes = (env: Env, fetch: FetchLike): DoctorProbes => {
  const uid = process.getuid?.() ?? -1;
  const running = {
    executable: process.execPath,
    compiled: COMPILED,
    platform: process.platform,
    arch: process.arch,
    uid,
  };
  return {
    version: packageJson.version,
    platform: process.platform,
    arch: process.arch,
    uid,
    executable: process.execPath,
    compiled: COMPILED,
    onPath: (name) => Bun.which(name, { PATH: env.PATH ?? '' }),
    isDirectory: async (path) => {
      try {
        return (await stat(path)).isDirectory();
      } catch {
        return null;
      }
    },
    notDumpable: () => answer(makeNotDumpable, (why) => `prctl could not be called: ${why}`),
    sandboxHost: () => answer(sandboxHost, (why) => `Bubblewrap cannot be checked: ${why}`),
    limits: () =>
      answerLater(
        () => prepareLimits({ ...env }),
        (why) => ({
          how: 'none',
          prefix: () => [],
          env: {},
          warnings: [`the sandbox's limits cannot be checked: ${why}`],
        }),
      ),
    sandboxProject: (cwd) =>
      answerLater(
        () => sandboxProject(cwd, env),
        (why) => ({ error: `the project cannot be checked: ${why}` }),
      ),
    trialStart: (cwd, signal) =>
      answerLater(
        () => trialStart(env, cwd, signal),
        (why) => ({ error: why }),
      ),
    runtimeDirectory: () =>
      answer(
        () => runtimeDirectory(env),
        (why) => ({ error: `XDG_RUNTIME_DIR cannot be checked: ${why}` }),
      ),
    projectFilesystem: (root) =>
      answer(
        () => projectFilesystemError(root),
        (why) => `the filesystem of ${root} cannot be read: ${why}`,
      ),
    networkTools: () =>
      answer(networkTools, (why) => `the network programs, which cannot be checked: ${why}`),
    coreScheduling: () => answer(coreSchedulingProblem, (why) => `prctl cannot be called: ${why}`),
    guestHost: (options) =>
      answer(
        () => guestHost(options),
        (why) => ({ error: `the virtual machine's host cannot be checked: ${why}` }),
      ),
    guestResources: (memoryBytes) => guestResources(memoryBytes),
    updateTarget: () =>
      answer(
        () => updateTarget(running, true),
        (why) => ({ problem: why }),
      ),
    gh: (signal) =>
      answerLater(
        () => usableGh(env, uid, signal),
        (why) => ({ reason: `gh cannot be run: ${why}` }),
      ),
    // As --check-update asks it: of an executable it could not replace too.
    latestRelease: (signal) =>
      answerLater<ReleaseNews>(
        async () => {
          const target = updateTarget(running, false);
          return 'problem' in target
            ? { untried: target.problem }
            : await releaseNews(target.real, { fetch, signal });
        },
        (why) => ({ error: why }),
      ),
  };
};
