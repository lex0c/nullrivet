import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import packageJson from '../../package.json' with { type: 'json' };
import { createAgent } from '../agent/agent.ts';
import { IN_PROCESS_BACKEND } from '../agent/tool-broker.ts';
import { headTailSummary } from '../context/output-reduction.ts';
import { errorMessage } from '../errors.ts';
import { InstructionsLoader } from '../instructions/agents-loader.ts';
import {
  type McpConfig,
  mcpSandboxProblem,
  mcpSecrets,
  mcpServerOf,
  type Result,
  readMcpConfig,
} from '../mcp/config.ts';
import { listMcpTools, type StartedMcp, startMcp } from '../mcp/start.ts';
import { MODEL_CATALOG } from '../providers/catalog.ts';
import type { FetchLike } from '../providers/discovery.ts';
import { type ModelOverrides, resolveModel } from '../providers/resolve.ts';
import { sandboxProject } from '../sandbox/bwrap.ts';
import { formatVerdict, verifyEvidence } from '../sandbox/evidence-verify.ts';
import type { SecurityNotice } from '../sandbox/security.ts';
import { SandboxSession } from '../sandbox/session.ts';
import { type StartedSandbox, type StartedWorkspace, startSandbox } from '../sandbox/start.ts';
import { COMPILED } from '../sandbox/worker-command.ts';
import { isLiveWorkspaceDirectory, removeWorkspaceDirectory } from '../sandbox/workspace.ts';
import { terminalText } from '../sanitize/display.ts';
import { excludeFromChildEnv } from '../tools/env.ts';
import { BUILTIN_TOOLS } from '../tools/index.ts';
import type { JobSession } from '../tools/jobs.ts';
import { outputFiles } from '../tools/output-files.ts';
import { isLooserMode } from '../tools/policy.ts';
import type { ToolEffect } from '../tools/types.ts';
import { parseCli, USAGE, USAGE_HINT, UsageError } from './args.ts';
import { EVIDENCE_EXIT_CODES, EXIT_CODES, UPDATE_EXIT_CODES } from './exit-codes.ts';
import { formatModelList } from './list-models.ts';
import { createJsonSink, createPlainSink, type NoticeCode } from './output.ts';
import { PromptHistory } from './prompt-history.ts';
import { runRepl } from './repl.ts';
import { mcpToolsCalled, type SessionData, SessionFile, SessionLink } from './session-file.ts';
import type { PipedInput } from './stdin.ts';
import { finishWorkspace } from './workspace-changes.ts';
import { sessionFileError, WorkspaceSession } from './workspace-session.ts';

// Piped input can be arbitrarily large; it is reduced like tool output before entering the prompt.
const STDIN_MAX_BYTES = 128 * 1024;
// Piped input is read in bounded memory, which keeps the first and the last half of this. The
// reduction keeps at most STDIN_MAX_BYTES from their start and end, so the marker the capture puts
// between its halves is always among what the reduction drops, and is never counted twice.
export const STDIN_CAPTURE_BYTES = 8 * STDIN_MAX_BYTES;

export interface CliIO {
  argv: readonly string[];
  env: Record<string, string | undefined>;
  cwd: string;
  // Null when stdin is a terminal, so nothing is read from it. Rejects when stdin cannot be read.
  readStdin: (() => Promise<PipedInput>) | null;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  color: boolean;
  signal: AbortSignal;
  // True when the signal was aborted because stdout could no longer be written, rather than by an
  // interrupt.
  outputLost: () => boolean;
  // Resolves once every write to stdout so far has completed or failed, or the signal was
  // aborted. A pipe completes a write once its buffer holds the bytes, before its reader reads
  // them: a reader that lets the buffer fill keeps this waiting.
  outputWritten: () => Promise<void>;
  // Present when both stdin and stdout are terminals, which enables the interactive mode.
  terminal: { stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream } | null;
  fetch?: FetchLike;
}

// Without a prompt, piped text is the task itself. With a prompt, it is the material the prompt
// is about (a diff, a log), sent as data rather than as further requests.
export const composePrompt = (
  prompt: string,
  piped: PipedInput,
): { prompt: string; input?: string } => {
  const reduced = headTailSummary(piped.text, {
    maxBytes: STDIN_MAX_BYTES,
    headLines: 400,
    tailLines: 400,
    whole: piped.whole,
  }).text;
  if (reduced.trim().length === 0) return { prompt };
  if (prompt.length === 0) return { prompt: reduced };
  return { prompt, input: reduced };
};

export const runCli = async (io: CliIO): Promise<number> => {
  let config: ReturnType<typeof parseCli>;
  try {
    config = parseCli(io.argv, io.env, io.cwd);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.stderr(`error: ${error.message}\n${USAGE_HINT}\n`);
    // A program that asked for --json reads stdout: the error reaches it there too, with its cause.
    // The options end at `--`, after which --json is a word of the task.
    const end = io.argv.indexOf('--');
    if ((end === -1 ? io.argv : io.argv.slice(0, end)).includes('--json')) {
      createJsonSink(io.stdout).notice('error', error.message, 'usage');
    }
    return EXIT_CODES.usage;
  }
  if (config.help) {
    io.stdout(`${USAGE}\n`);
    return 0;
  }
  if (config.version) {
    io.stdout(`nullrivet ${packageJson.version}\n`);
    return 0;
  }
  if (config.listModels) {
    io.stdout(formatModelList(MODEL_CATALOG, io.env));
    return 0;
  }
  if (config.verifyEvidence !== undefined) {
    // Against where nullrivet was started, as the other paths of the command line.
    const verdict = verifyEvidence(resolve(io.cwd, config.verifyEvidence), config.expectedHash);
    // The verdict quotes the log, which the sandbox's commands wrote in part.
    io.stdout(`${terminalText(formatVerdict(verdict))}\n`);
    return EVIDENCE_EXIT_CODES[verdict.status];
  }
  if (config.update !== undefined) {
    // Loaded only here: nothing else of the CLI needs it.
    const { runUpdate } = await import('../update/update.ts');
    const outcome = await runUpdate(config.update, {
      executable: process.execPath,
      compiled: COMPILED,
      platform: process.platform,
      arch: process.arch,
      uid: process.getuid?.() ?? -1,
      env: io.env,
      fetch: io.fetch ?? fetch,
      stdout: io.stdout,
      stderr: io.stderr,
      signal: io.signal,
    });
    return UPDATE_EXIT_CODES[outcome];
  }
  if (config.doctor) {
    // Loaded only here, as the update.
    const { runDoctor } = await import('../doctor/doctor.ts');
    const { hostProbes } = await import('../doctor/probes.ts');
    return runDoctor(
      {
        model: config.model,
        overrides: {
          ...(config.contextWindow === undefined ? {} : { contextWindow: config.contextWindow }),
          ...(config.maxOutput === undefined ? {} : { maxOutput: config.maxOutput }),
        },
        sandbox: config.sandbox,
        unattended: config.unattended,
        mode: config.mode,
        // As a run decides it: the doctor itself takes no prompt.
        interactive: io.terminal !== null && !config.json,
        vm: config.vm,
        // Relative to where nullrivet was started, like any other path given on the command line.
        vmKernel: config.vmKernel === undefined ? undefined : resolve(io.cwd, config.vmKernel),
        vmQemuFixed: config.vmQemuFixed,
        checkUpdate: config.doctorChecksUpdate,
        cwd: resolve(io.cwd, config.cwd),
        settingProblems: config.settingProblems,
        env: io.env,
      },
      hostProbes(io.env, io.fetch ?? fetch),
      { stdout: io.stdout, stderr: io.stderr, json: config.json, signal: io.signal },
    );
  }
  // The MCP file as read, refused when its hash is not the one a caller that checked it gave: it
  // could have changed since.
  const readMcpFile = async (path: string): Promise<Result<McpConfig>> => {
    const read = await readMcpConfig(resolve(io.cwd, path), io.env);
    if (!read.ok || config.mcpSha256 === undefined || read.value.sha256 === config.mcpSha256) {
      return read;
    }
    return {
      ok: false,
      error: `the MCP file ${path} has sha256 ${read.value.sha256}, not the expected ${config.mcpSha256}`,
    };
  };
  if (config.listMcpTools && config.mcp !== undefined) {
    const read = await readMcpFile(config.mcp);
    if (!read.ok) {
      io.stderr(`error: ${read.error}\n`);
      return EXIT_CODES.usage;
    }
    const listed = await listMcpTools(read.value, { env: io.env, signal: io.signal });
    for (const warning of listed.warnings) io.stderr(`warning: ${warning}\n`);
    if (io.signal.aborted) {
      io.stderr('error: aborted while the MCP servers were listed\n');
      return EXIT_CODES.aborted;
    }
    io.stdout(listed.text);
    return listed.ok ? 0 : EXIT_CODES.error;
  }

  const sink = config.json
    ? createJsonSink(io.stdout)
    : createPlainSink({ stdout: io.stdout, stderr: io.stderr, color: io.color });
  const fail = (message: string, cause: NoticeCode, code: number = EXIT_CODES.usage): number => {
    sink.notice('error', message, cause);
    sink.finish();
    return code;
  };

  let piped: PipedInput | null = null;
  if (io.readStdin !== null) {
    try {
      piped = await io.readStdin();
    } catch (error) {
      return fail(`stdin cannot be read: ${errorMessage(error)}`, 'stdin', EXIT_CODES.error);
    }
  }
  if (io.signal.aborted) return fail('aborted while reading stdin', 'aborted', EXIT_CODES.aborted);
  const { prompt, input } =
    piped === null
      ? { prompt: config.prompt, input: undefined }
      : composePrompt(config.prompt, piped);
  const interactive = prompt.length === 0 && io.terminal !== null && !config.json;
  const jobSession: JobSession = interactive ? 'interactive' : 'one-shot';
  if (prompt.length === 0 && !interactive) {
    return fail('no prompt given; pass the task as an argument or on stdin', 'usage');
  }
  // Nobody answers the requests of a task that runs on its own. It is refused rather than run in
  // another mode: in auto it would change what the operator meant to approve, and in readonly it
  // would fail at its first change.
  if (config.mode === 'ask' && !interactive) {
    return fail(
      'ask mode needs the interactive session, where the operator approves each change and command: start nullrivet in a terminal without a prompt, piped input or --json, or choose auto or readonly for this task',
      'usage',
    );
  }
  if (interactive && config.apply) {
    return fail(
      '--apply applies the changes of a task given on the command line; in the interactive session, /apply applies them',
      'usage',
    );
  }

  const cwd = resolve(io.cwd, config.cwd);
  try {
    if (!(await stat(cwd)).isDirectory()) return fail(`--cwd is not a directory: ${cwd}`, 'usage');
  } catch {
    return fail(`--cwd does not exist: ${cwd}`, 'usage');
  }

  // Relative to where nullrivet was started, like any other path given on the command line.
  let session: { file: SessionFile; data: SessionData | null } | null = null;
  if (config.session !== undefined) {
    const opened = await SessionFile.open(resolve(io.cwd, config.session));
    if (!opened.ok) return fail(opened.error, 'session');
    session = { file: opened.file, data: opened.data };
  }
  const resumed = session?.data ?? null;

  // A resumed session keeps its model unless one is chosen; the execution mode always comes from
  // this invocation, never from the file.
  const model = config.model ?? resumed?.model;
  if (model === undefined) {
    return fail('no model selected; pass --model <family>/<model> or set NULLRIVET_MODEL', 'model');
  }
  const effort = config.effort ?? resumed?.effort;
  // The MCP file is checked whole before anything starts. The credentials it names are taken out
  // of what commands inherit from here on.
  let mcpConfig: McpConfig | null = null;
  if (config.mcp !== undefined) {
    const read = await readMcpFile(config.mcp);
    if (!read.ok) return fail(read.error, 'mcp.config');
    // Security is refused with the arguments. Checked before the sandbox starts.
    if (config.sandbox !== undefined && config.sandbox !== 'security') {
      const refused = mcpSandboxProblem(read.value, config.sandbox);
      if (refused !== null) return fail(`the MCP file ${config.mcp}: ${refused}`, 'mcp.config');
    }
    mcpConfig = read.value;
    excludeFromChildEnv(mcpSecrets(mcpConfig).map(({ variable }) => variable));
  }
  // The sandbox starts before the model is resolved, so a session that cannot have one stops
  // before any request leaves the machine. Subagent reports are written by this process and read
  // by the tools, so their directory is exposed read-only.
  let sandbox: StartedSandbox | null = null;
  // What the security sandbox says of its window and its network: to the operator, and to the
  // model once the agent runs.
  let tellSecurity: SecurityNotice = (level, text, code) => sink.notice(level, text, code);
  if ((config.sandbox === 'workspace' || config.sandbox === 'security') && session !== null) {
    // Checked before anything starts.
    const project = await sandboxProject(cwd, io.env);
    const refused =
      'error' in project
        ? null
        : await sessionFileError(session.file.path, {
            root: project.root,
            profile: config.sandbox,
          });
    if (refused !== null) return fail(refused, 'session');
  }
  if (config.sandbox !== undefined) {
    let reports: string;
    try {
      reports = outputFiles.directory();
    } catch (error) {
      return fail(
        `cannot create the directory for saved output: ${errorMessage(error)}`,
        'sandbox.start',
        EXIT_CODES.error,
      );
    }
    const started = await startSandbox(
      config.sandbox,
      cwd,
      io.env,
      [reports],
      jobSession,
      config.engagement === undefined
        ? undefined
        : {
            // Relative to where nullrivet was started, like any other path given on the command
            // line.
            path: resolve(io.cwd, config.engagement),
            ...(config.engagementSha256 === undefined ? {} : { sha256: config.engagementSha256 }),
            ...(config.unattended === undefined ? {} : { requireWindow: true }),
            notice: (level, text, code) => tellSecurity(level, text, code),
            onEvidence: (fact) => sink.evidence(fact),
            ...(config.vm
              ? {
                  vm: {
                    ...(config.vmKernel === undefined
                      ? {}
                      : { kernel: resolve(io.cwd, config.vmKernel) }),
                    ...(config.vmQemuFixed.length === 0 ? {} : { qemuFixed: config.vmQemuFixed }),
                  },
                }
              : {}),
            signal: io.signal,
          },
    );
    if ('error' in started) {
      return io.signal.aborted
        ? fail(started.error, 'aborted', EXIT_CODES.aborted)
        : fail(started.error, 'sandbox.start', EXIT_CODES.error);
    }
    sandbox = started;
  }
  // An interactive session applies or discards the workspace's changes as it goes, and starts a
  // new sandbox each time.
  const restartable =
    interactive && sandbox?.workspace !== undefined && sandbox.relaunch !== undefined
      ? new SandboxSession(
          { backend: sandbox.backend, workspace: sandbox.workspace },
          sandbox.relaunch,
        )
      : null;
  const workCwd = sandbox?.cwd ?? cwd;
  let mcp: StartedMcp | null = null;
  // In a sandbox, only the read tools of the servers: inspect promises that nothing the session
  // runs acts beyond it, and workspace that its changes wait for review, which a tool of another
  // effect would break from outside.
  const offeredMcpTools = <T extends { effect: ToolEffect }>(tools: readonly T[]): T[] =>
    config.sandbox === undefined ? [...tools] : tools.filter((tool) => tool.effect === 'read');
  try {
    // Before the model is resolved, as the sandbox: a session whose servers cannot start stops
    // before any request leaves the machine.
    if (mcpConfig !== null) {
      const started = await startMcp(mcpConfig, {
        env: io.env,
        signal: io.signal,
        ...(config.maxMcpCalls === undefined ? {} : { maxCalls: config.maxMcpCalls }),
      });
      if (!started.ok) {
        if (io.signal.aborted) return fail(started.error, 'aborted', EXIT_CODES.aborted);
        return started.cause === 'config'
          ? fail(started.error, 'mcp.config')
          : fail(started.error, 'mcp.start', EXIT_CODES.error);
      }
      mcp = started.value;
    }
    // Overrides from the command line describe the model chosen there, not models switched to
    // later.
    const resolveWith = (id: string, overrides: ModelOverrides) =>
      resolveModel(id, {
        env: io.env,
        overrides,
        signal: io.signal,
        ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
      });
    const resolved = await resolveWith(model, {
      ...(config.contextWindow === undefined ? {} : { contextWindow: config.contextWindow }),
      ...(config.maxOutput === undefined ? {} : { maxOutput: config.maxOutput }),
    }).catch((error: unknown) => {
      if (io.signal.aborted) return null;
      throw error;
    });
    if (resolved === null) return fail('aborted', 'aborted', EXIT_CODES.aborted);
    if (!resolved.ok) return fail(resolved.error, 'model');

    const security = sandbox?.security;
    const agent = await createAgent({
      provider: resolved.provider,
      tools: mcp === null ? BUILTIN_TOOLS : [...BUILTIN_TOOLS, ...offeredMcpTools(mcp.tools)],
      toolBackend: restartable ?? sandbox?.backend ?? IN_PROCESS_BACKEND,
      // In a sandboxed session, the jobs run in the sandbox, which reports them to the agent.
      backgroundJobs: jobSession,
      ...(sandbox === null ? {} : { sandbox: sandbox.scope }),
      ...(security === undefined
        ? {}
        : { engagement: { scope: () => security.scope(), window: security } }),
      // Subagents run in the background and report when the session is free to listen; a one-shot
      // run ends with its task, so its main agent does the work itself.
      delegation: interactive,
      mode: config.mode,
      cwd: workCwd,
      instructions: config.agentsMd
        ? new InstructionsLoader(sandbox === null ? {} : { root: sandbox.scope.root })
        : null,
      ...(effort === undefined ? {} : { effort }),
      ...(config.maxSteps === undefined ? {} : { maxSteps: config.maxSteps }),
      ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
      ...(config.timeLimitMs === undefined ? {} : { timeLimitMs: config.timeLimitMs }),
      ...(config.unattended === undefined ? {} : { unattended: config.unattended }),
      ...(config.investigate === undefined ? {} : { investigation: config.investigate }),
      ...(mcp === null ? {} : { mcp: mcp.servers }),
    });
    const warnings = [...resolved.warnings, ...agent.bootWarnings, ...(sandbox?.warnings ?? [])];
    // The scope the engagement authorizes, as the operator is to check it.
    const notes = sandbox?.security === undefined ? [] : [sandbox.security.scope().join('\n')];
    if (mcp !== null && mcpConfig !== null) {
      const described = mcpConfig.servers.map((server, index) => {
        const total = server.tools.length;
        const offered = offeredMcpTools(server.tools).length;
        const count = offered === total ? `${total}` : `${offered} of ${total}`;
        return `${server.name} (${mcp?.servers[index]?.location}, ${count} ${total === 1 ? 'tool' : 'tools'})`;
      });
      const outside =
        config.sandbox === undefined
          ? ''
          : '. They are reached from this process, outside the sandbox, which offers only their read tools';
      const limit =
        config.maxMcpCalls === undefined
          ? ''
          : `. The session may make ${config.maxMcpCalls} MCP ${config.maxMcpCalls === 1 ? 'call' : 'calls'}`;
      notes.push(`MCP servers: ${described.join(', ')}${outside}${limit}`);
    }
    // Shown when it happens, by the interactive session once it runs; the model reads it with its
    // next request.
    let show: SecurityNotice = (level, text, code) => sink.notice(level, text, code);
    if (sandbox?.security !== undefined) {
      tellSecurity = (level, text, code) => {
        show(level, text, code);
        agent.notify({ text, shown: true });
      };
    }
    if (resumed !== null) {
      agent.conversation.restore(resumed.conversation);
      if (isLooserMode(config.mode, resumed.mode)) {
        const keep =
          resumed.mode === 'readonly'
            ? 'keep it read-only'
            : 'keep approving its changes and commands';
        warnings.push(
          `this session was last run in ${resumed.mode} mode and continues in ${config.mode} mode; pass --permission ${resumed.mode} to ${keep}`,
        );
      }
      if (resumed.sandbox !== undefined && config.sandbox === undefined) {
        warnings.push(
          `this session last ran its tools in the ${resumed.sandbox} sandbox and continues without one; pass --sandbox ${resumed.sandbox} to keep them in a sandbox`,
        );
      }
      if (resumed.cwd !== workCwd) {
        warnings.push(`this session was last run in ${resumed.cwd}; it continues in ${workCwd}`);
      }
      // The conversation may count on tools that are no longer offered.
      const connected = new Set(mcpConfig?.servers.map((server) => server.name) ?? []);
      const missing = (resumed.mcp ?? []).filter((name) => !connected.has(name));
      if (missing.length > 0) {
        const one = missing.length === 1;
        warnings.push(
          `this session last ran with the MCP ${one ? 'server' : 'servers'} ${missing.join(', ')} and continues without ${one ? 'it' : 'them'}; pass --mcp with a file that names ${one ? 'it to offer its' : 'them to offer their'} tools again`,
        );
      }
      // Tools of servers that are connected, which this run does not offer, each for its reason:
      // the file no longer allows them, or the sandbox offers only read tools.
      const allowed = new Set((mcp?.tools ?? []).map((tool) => tool.name));
      const offered = new Set(offeredMcpTools(mcp?.tools ?? []).map((tool) => tool.name));
      const hidden = mcpToolsCalled(resumed.conversation.messages).filter((name) => {
        const server = mcpServerOf(name);
        return server !== null && connected.has(server) && !offered.has(name);
      });
      const dropped = hidden.filter((name) => !allowed.has(name));
      const filtered = hidden.filter((name) => allowed.has(name));
      if (dropped.length > 0) {
        warnings.push(
          `this session called MCP tools the MCP file no longer allows: ${dropped.join(', ')}`,
        );
      }
      if (filtered.length > 0) {
        warnings.push(
          `this session called MCP tools the sandbox does not offer, which offers only read tools: ${filtered.join(', ')}`,
        );
      }
    }

    const history = new PromptHistory(resumed?.history ?? []);
    if (interactive && io.terminal !== null) {
      // Awaited inside the try, so the sandbox is closed when the session ends, not when it starts.
      return await runRepl({
        agent,
        version: packageJson.version,
        cwd: workCwd,
        ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
        ...(restartable === null || sandbox === null
          ? {}
          : {
              workspace: new WorkspaceSession(
                sandbox.scope.root,
                restartable,
                (notice) => agent.notify(notice),
                () => agent.instructions().map((file) => file.path),
              ),
            }),
        ...(sandbox?.security === undefined ? {} : { security: sandbox.security }),
        ...(sandbox !== null && (config.sandbox === 'workspace' || config.sandbox === 'security')
          ? { overlay: { root: sandbox.scope.root, profile: config.sandbox } }
          : {}),
        ...(mcp === null ? {} : { mcp: mcp.status }),
        resolveModel: (id) => resolveWith(id, {}),
        warnings,
        notes,
        showNotices: (notice) => {
          show = notice;
        },
        sessionFile: session?.file ?? null,
        resumedMessages: resumed === null ? null : resumed.conversation.messages.length,
        history,
        signal: io.signal,
        stdin: io.terminal.stdin,
        stdout: io.terminal.stdout,
        env: io.env,
      });
    }

    for (const warning of warnings) sink.notice('warning', warning);
    for (const note of notes) sink.notice('info', note);
    // The model reads the conversation of the file as what was said before this prompt.
    if (session !== null && resumed !== null) {
      sink.notice(
        'info',
        `continuing the session in ${session.file.path}: ${resumed.conversation.messages.length} earlier messages`,
      );
    }
    if (session !== null) {
      // The prompt of a one-shot run joins the history, so it can be recalled when the session is
      // continued interactively.
      history.add(config.prompt);
      new SessionLink(agent, workCwd, (message) => sink.notice('warning', message), history).attach(
        session.file,
      );
    }
    const result = await agent.run(prompt, {
      signal: io.signal,
      onEvent: (e) => sink.event(e),
      ...(input === undefined ? {} : { input }),
    });
    let code = EXIT_CODES[result.reason];
    if (sandbox?.workspace !== undefined) {
      // The worker and its jobs stop first: the changes are read once nothing writes them.
      await sandbox.backend.close();
      code = await finishWorkspace(sandbox.workspace, {
        apply: config.apply,
        done: result.reason === 'done',
        // Nothing is applied before every write to stdout has completed, the summary of the
        // changes included with --json: a stdout lost by then keeps them out of the project, as
        // an interrupt since the task finished does. A completed write to a pipe is in its buffer,
        // which does not tell that the reader read it.
        stopped: async () => {
          await io.outputWritten();
          if (!io.signal.aborted) return null;
          return io.outputLost() ? 'output-lost' : 'interrupted';
        },
        code,
        report: (event) => sink.changes(event),
      });
      // The application runs to its end, and an interrupt sent during it is handled only after
      // it. Handled here, before the run ends, it only aborts what is already done: the exit code
      // and the report are the application's, and nothing cuts the output short.
      await new Promise((resolveTurn) => setImmediate(resolveTurn));
    }
    sink.finish();
    return code;
  } finally {
    for (const problem of (await mcp?.close()) ?? []) sink.notice('warning', problem);
    // The changes of an interactive session not applied by now are discarded with its sandbox.
    await restartable?.close();
    if (sandbox?.security !== undefined) {
      await sandbox.security
        .close()
        .catch((error: unknown) => sink.notice('warning', errorMessage(error)));
      // The evidence log's final hash, once the session is closed: an interactive one has restored
      // the terminal by now, and shows nothing more.
      const outcome = sandbox.security.evidenceOutcome();
      if (outcome !== null) {
        if (interactive) io.stderr(`nullrivet: ${outcome.text}\n`);
        else sink.notice(outcome.level, outcome.text);
      }
    } else {
      await sandbox?.backend.close();
    }
    const warn = (message: string) => sink.notice('warning', message);
    for (const workspace of [restartable?.workspace, sandbox?.workspace]) {
      if (workspace !== undefined && workspace !== null) removeDirectory(workspace.directory, warn);
    }
  }
};

// Removes the directory of a workspace session once its worker has stopped. The agent's writes
// are in it, so a failure is reported; the exit handler tries again, and the next workspace
// session after it.
const removeDirectory = (
  directory: StartedWorkspace['directory'],
  warn: (message: string) => void,
): void => {
  if (!isLiveWorkspaceDirectory(directory)) return;
  try {
    removeWorkspaceDirectory(directory);
  } catch (error) {
    warn(`the sandbox's changes in ${directory.path} could not be removed: ${errorMessage(error)}`);
  }
};
