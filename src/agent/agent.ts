import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { contextBudget } from '../context/budget.ts';
import type { InstructionFile, InstructionsLoader } from '../instructions/agents-loader.ts';
import type { Provider, ProviderEffort } from '../providers/types.ts';
import { writtenPath } from '../tools/atomic-write.ts';
import { homeDirectories, locateCredentials } from '../tools/credential-files.ts';
import { hooksDirectory } from '../tools/git.ts';
import {
  type BackgroundJobs,
  createJobTools,
  describeJobEvent,
  type JobEvent,
  JobRegistry,
  type JobSession,
} from '../tools/jobs.ts';
import type { ExecutionMode, SandboxScope, UnattendedPreset } from '../tools/policy.ts';
import { MAX_TIMER_DELAY_MS } from '../tools/process.ts';
import { numberedReadFileTool, numberReadLines } from '../tools/read-file.ts';
import { createReportFindingTool } from '../tools/report-finding.ts';
import type { Tool, ToolResult } from '../tools/types.ts';
import { type Approver, SessionApprovals } from './approvals.ts';
import type { CollectedToolUse } from './collect.ts';
import { type CompactionOutcome, compactConversation } from './compactor.ts';
import { Conversation } from './conversation.ts';
import type { AgentEventListener, BackgroundWork, PendingEventSource } from './events.ts';
import { Investigation, type InvestigationLevel, renderInvestigation } from './investigation.ts';
import {
  createConcludeTool,
  createEvidenceReadTool,
  createHypothesisTool,
  withEvidence,
} from './investigation-tools.ts';
import {
  type LoopLimits,
  promptShape,
  type RuntimeNotice,
  runTurn,
  TimeLimitReached,
  type TurnResult,
} from './loop.ts';
import {
  createDelegateTool,
  describeSubagentEvent,
  FINAL_STEP_TIME_SHARE,
  REPORT_MAX_BYTES,
  type SubagentEvent,
  SubagentRegistry,
  subagentDataBytes,
} from './subagent.ts';
import {
  buildSystemPrompt,
  localDate,
  type McpServerFacts,
  renderProjectContext,
} from './system-prompt.ts';
import {
  type AgentEngagement,
  type CredentialGuard,
  IN_PROCESS_BACKEND,
  type ToolBackend,
} from './tool-broker.ts';

export const DEFAULT_MAX_STEPS = 200;
export const DEFAULT_STALL_MS = 120_000;
export const MAX_TIME_LIMIT_MS = MAX_TIMER_DELAY_MS;

// The last step of an unattended task. Findings are recorded only through report_finding, so the
// note lets the model call it, in the same response as the report, since no step follows.
export const UNATTENDED_FINAL_STEP_NOTE =
  'This is your last step. Do not run commands or read anything more. In this response, record with report_finding each confirmed finding you have not recorded yet, and write your report from what you have found, listing what remains undone.';

// An evidence-driven investigation's last step also records where its hypotheses stand and its
// assessment, which a task cut short by a limit would otherwise end without. Reading evidence
// again is not offered: the budget is spent.
export const INVESTIGATION_FINAL_STEP_NOTE =
  'This is your last step. Do not run commands or read anything more. In this response, record with report_finding each confirmed finding you have not recorded yet, update your hypotheses with hypothesis, record your assessment with conclude, and write your report from what you have found, listing what remains undone.';
const INVESTIGATION_LAST_STEP_TOOLS = ['report_finding', 'conclude', 'hypothesis'];

export interface AgentOptions {
  provider: Provider;
  tools: readonly Tool[];
  // Where the tool calls of this agent and of its subagents run. Required, so that a session with
  // a sandbox profile cannot run its tools in this process by omission.
  toolBackend: ToolBackend;
  // Set when toolBackend is a sandbox: the system prompts state its limits, and delegate refuses
  // to start a subagent outside its project.
  sandbox?: SandboxScope;
  // Set in a sandbox of the security profile: the engagement's scope, stated in the system
  // prompts, and its window, which the broker holds the tools that start commands to.
  engagement?: AgentEngagement;
  mode: ExecutionMode;
  cwd: string;
  // Null disables AGENTS.md loading.
  instructions: InstructionsLoader | null;
  effort?: ProviderEffort;
  maxSteps?: number;
  // Tokens each task may spend, and each subagent apart; no limit when unset. See
  // LoopLimits.maxTokens.
  maxTokens?: number;
  // Offers the delegate tool, which starts subagents in the background. Off unless set to true:
  // their reports reach the model only through runOnBackgroundEvents or a later turn, so only a
  // caller that keeps the agent for more turns, such as the interactive session, should set it.
  delegation?: boolean;
  // Offers the background job tools (bash_background, bash_jobs, bash_kill) to this agent only,
  // never to its subagents, described for the kind of session: an interactive one starts turns on
  // job events (runOnBackgroundEvents), a one-shot run exits when the task ends. Off when omitted.
  backgroundJobs?: JobSession;
  // Wall-clock limit of each task; when it passes, the task is stopped like an interrupt and ends
  // at a limit.
  timeLimitMs?: number;
  // The task runs without a user, with this preset's conduct. The system prompt says so, the
  // report_finding tool is offered, and the last step, at the step limit or near the time limit,
  // asks for the report, since nobody can ask for it after; a task that reaches it ends at that
  // limit, so the caller tells a task cut short from a finished one.
  unattended?: UnattendedPreset;
  // How the unattended task investigates; only with `unattended`.
  investigation?: InvestigationLevel;
  // The MCP servers whose tools are among `tools`, which the system prompts name.
  mcp?: readonly McpServerFacts[];
  stallMs?: number;
}

export interface RunOptions {
  signal?: AbortSignal;
  onEvent?: AgentEventListener;
  // Material the prompt refers to, such as text piped on stdin. It is sent after the prompt as
  // data, not as further requests.
  input?: string;
}

export interface CompactOptions extends RunOptions {
  // What the summary should focus on.
  instructions?: string;
}

export interface Agent {
  run(prompt: string, options?: RunOptions): Promise<TurnResult>;
  // Runs a turn without a prompt, on the pending background events alone (jobs and subagents that
  // ended), which reach the model as runtime notes. Resolves with null, without starting a turn,
  // when none are pending.
  runOnBackgroundEvents(options?: Omit<RunOptions, 'input'>): Promise<TurnResult | null>;
  // Whether background events are waiting to be shown to the model.
  hasBackgroundEvents(): boolean;
  // Calls `listener` when a background event becomes pending; returns the unsubscribe.
  onBackgroundEvent(listener: () => void): () => void;
  // What the background subagents do (start, progress, usage, warnings, end), whichever turn
  // started them; returns the unsubscribe.
  onSubagentActivity(listener: AgentEventListener): () => void;
  // Subagents running or waiting for a slot.
  runningSubagents(): number;
  // Stops every running and queued subagent not stopped yet, and returns how many it stopped; each
  // reports that it was cancelled.
  cancelSubagents(): number;
  // How many background jobs and subagents this agent has started. A turn that leaves it unchanged
  // started no background work, so it cannot cause more background events.
  backgroundStarts(): number;
  // What runs in the background now: jobs, and subagents running or waiting for a slot.
  backgroundWork(): BackgroundWork;
  // Queues a note from the runtime for the model, such as a change the user made to the session
  // between turns. It goes with the next request and starts no turn of its own; clearing the
  // conversation drops it.
  notify(notice: RuntimeNotice): void;
  readonly conversation: Conversation;
  // The approvals the operator kept for the session in ask mode. Clearing the conversation revokes
  // them.
  readonly approvals: SessionApprovals;
  // Asks the operator to approve a call in ask mode. Set by the interface that can ask; null, the
  // default, refuses every call that needs approval.
  approver: Approver | null;
  readonly bootWarnings: readonly string[];
  // The sandbox the tools run in, fixed for the agent's life; undefined when they run in process.
  readonly sandbox: SandboxScope | undefined;
  // The MCP servers whose tools the agent has, fixed for its life.
  readonly mcp: readonly McpServerFacts[];
  mode: ExecutionMode;
  effort: ProviderEffort | undefined;
  provider: Provider;
  readonly running: boolean;
  // Called whenever the conversation is in a consistent state worth keeping: after each step of a
  // turn, after a compaction and when a turn ends. Set by whoever persists the conversation; it
  // must not throw. Null, the default, keeps nothing.
  checkpoint: (() => Promise<void>) | null;
  clear(): void;
  // Compacts the conversation now. Resolves with null when there is nothing to compact.
  compact(options?: CompactOptions): Promise<CompactionOutcome | null>;
  // AGENTS.md files currently known: the ones of the starting directory, sent with every request,
  // plus the ones attached to tool results of the current conversation.
  instructions(): readonly InstructionFile[];
  // Reads the AGENTS.md files of the starting directory again. Files attached to earlier tool
  // results are forgotten, so they are attached again when their paths are touched.
  reloadInstructions(): Promise<{ files: readonly InstructionFile[]; warnings: readonly string[] }>;
}

export const isInsideGitRepo = async (cwd: string): Promise<boolean> => {
  let current = cwd;
  while (true) {
    try {
      await stat(join(current, '.git'));
      return true;
    } catch {
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
};

// New report data in one batch of notices, about two full reports. Each report is already reduced
// to 16 KiB, but many finishing together could pass the context window, and compaction cannot
// shorten them: the batch is the latest message, which a compaction keeps as it is.
export const REPORT_DATA_PER_BATCH_BYTES = 32 * 1024;
// A batch also takes at most a quarter of the context window, counted with few bytes per token so
// the estimate errs on the small side, and leaves the rest to the conversation and the answer.
const REPORT_WINDOW_SHARE = 0.25;
const REPORT_BYTES_PER_TOKEN = 3;
// Below this, the lines around a report (its title, stop message and the name of its saved file)
// would not fit. A context window that small cannot hold a conversation anyway.
const REPORT_DATA_MIN_BYTES = 2 * 1024;

export const reportDataBudget = (contextWindow: number): number =>
  Math.max(
    REPORT_DATA_MIN_BYTES,
    Math.min(
      REPORT_DATA_PER_BATCH_BYTES,
      Math.floor(contextWindow * REPORT_WINDOW_SHARE) * REPORT_BYTES_PER_TOKEN,
    ),
  );

interface Pending {
  at: number;
  notice: RuntimeNotice;
}

// Picks the next batch of notices from both sources and marks only those as delivered. Job notices
// carry no data and are always taken, so reports waiting for room never hold back the end of a
// job. Reports are taken oldest first while their data fits in `budget` bytes, and at least one, so
// each batch makes progress; the rest stay pending for the next request. The data of one report,
// its title and stop message included, never exceeds the budget, so neither does the batch: a
// longer report is reduced to fit, and saved whole.
export const nextNotices = (
  jobs: PendingEventSource<JobEvent> | null,
  subagents: PendingEventSource<SubagentEvent> | null,
  budget: number,
): RuntimeNotice[] => {
  const jobEvents = jobs?.pendingEvents() ?? [];
  const maxDataBytes = Math.min(REPORT_MAX_BYTES, budget);
  const reports: SubagentEvent[] = [];
  let bytes = 0;
  for (const event of subagents?.pendingEvents() ?? []) {
    const size = subagentDataBytes(event, maxDataBytes);
    if (reports.length > 0 && bytes + size > budget) break;
    reports.push(event);
    bytes += size;
  }
  jobs?.markDelivered(jobEvents);
  subagents?.markDelivered(reports);
  const picked: Pending[] = [
    ...jobEvents.map((event) => ({ at: event.at, notice: { text: describeJobEvent(event) } })),
    ...reports.map((event) => ({
      at: event.at,
      notice: describeSubagentEvent(event, maxDataBytes),
    })),
  ];
  return picked.sort((a, b) => a.at - b.at).map((item) => item.notice);
};

export const createAgent = async (options: AgentOptions): Promise<Agent> => {
  if (options.investigation !== undefined && options.unattended === undefined) {
    throw new Error('an investigation needs an unattended task');
  }
  const conversation = new Conversation();
  // The limits of each task, which apply to each subagent too.
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const timeLimitMs =
    options.timeLimitMs === undefined
      ? undefined
      : Math.min(options.timeLimitMs, MAX_TIME_LIMIT_MS);
  const toolBackend = options.toolBackend;
  // Jobs run where the tools do: in a registry of this process with the in-process backend, or in
  // the backend itself, which reports them. Any other backend would leave their commands outside it.
  if (
    options.backgroundJobs !== undefined &&
    toolBackend !== IN_PROCESS_BACKEND &&
    toolBackend.jobs === undefined
  ) {
    throw new Error('background jobs need a tool backend that runs them');
  }
  // Without a sandbox, the tools read the user's files: in ask mode, a read of credentials waits
  // for the operator. In a sandbox, the profile decides what the tools see.
  const homes = homeDirectories(homedir());
  const credentials: CredentialGuard | undefined =
    options.sandbox === undefined
      ? {
          active: () => agent.mode === 'ask',
          locate: (path) => locateCredentials(path, homes),
          homes,
        }
      : undefined;
  const subagents =
    options.delegation !== true
      ? null
      : new SubagentRegistry({
          provider: () => agent.provider,
          effort: () => agent.effort,
          cwd: options.cwd,
          tools: options.tools,
          toolBackend,
          ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
          ...(options.engagement === undefined ? {} : { engagement: options.engagement }),
          ...(credentials === undefined ? {} : { credentials }),
          instructions: options.instructions,
          stallMs: options.stallMs ?? DEFAULT_STALL_MS,
          maxSteps,
          timeLimitMs,
          ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
          ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
          isGitRepo: isInsideGitRepo,
        });
  const delegate = subagents === null ? [] : [createDelegateTool(subagents)];
  let jobs: BackgroundJobs | null = null;
  const jobTools: Tool[] = [];
  if (options.backgroundJobs !== undefined) {
    if (toolBackend.jobs !== undefined) {
      jobs = toolBackend.jobs;
      jobTools.push(...createJobTools(null, options.backgroundJobs));
    } else {
      const registry = new JobRegistry();
      jobs = registry;
      jobTools.push(...createJobTools(registry, options.backgroundJobs));
    }
  }
  // An investigation offers read_file with its lines numbered, under the same name.
  const builtin =
    options.investigation === undefined
      ? options.tools
      : options.tools.map((tool) =>
          tool.name === numberedReadFileTool.name ? numberedReadFileTool : tool,
        );
  // Last, after the tools every session offers, so the request prefix of the others stays the same.
  // An evidence-driven investigation gives each task an investigation of its own, read by tools of
  // its own; the ones made here, on an empty one, set their definitions and place in the request.
  const taskTools = (investigation: Investigation | undefined): Tool[] => {
    if (options.unattended === undefined) return [];
    if (investigation === undefined) return [createReportFindingTool()];
    return [
      createEvidenceReadTool(investigation),
      createHypothesisTool(investigation),
      createConcludeTool(investigation),
      withEvidence(createReportFindingTool(), investigation),
    ];
  };
  const evidenceDriven = options.investigation === 'evidence';
  const tools = new Map(
    [
      ...builtin,
      ...delegate,
      ...jobTools,
      ...taskTools(evidenceDriven ? new Investigation() : undefined),
    ].map((tool) => [tool.name, tool]),
  );
  const bootWarnings: string[] = [];
  let bootInstructions: InstructionFile[] = [];
  if (options.instructions !== null) {
    const discovered = await options.instructions.discover([options.cwd]);
    bootInstructions = discovered.files;
    bootWarnings.push(...discovered.warnings);
  }
  const isGitRepo = await isInsideGitRepo(options.cwd);
  let running = false;
  const notes: RuntimeNotice[] = [];
  const projectRoot = options.sandbox?.root ?? options.cwd;
  const approvals = new SessionApprovals(() => ({
    cwd: options.cwd,
    root: projectRoot,
    sandbox: options.sandbox?.profile ?? null,
    engagement: options.engagement?.scope() ?? null,
  }));

  const systemPrompt = (): string =>
    buildSystemPrompt({
      cwd: options.cwd,
      mode: agent.mode,
      platform: process.platform,
      date: localDate(),
      isGitRepo,
      ...(subagents === null ? {} : { delegation: { maxRunning: subagents.maxRunning } }),
      ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
      ...(options.engagement === undefined ? {} : { engagement: options.engagement.scope() }),
      ...(options.unattended === undefined ? {} : { unattended: options.unattended }),
      ...(options.investigation === undefined ? {} : { investigation: options.investigation }),
      ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
    });
  // Rendered when the instructions are loaded, not for every request.
  let projectContextText = renderProjectContext(bootInstructions);
  const projectContext = (): string => projectContextText;

  // One turn at a time, with or without a prompt.
  const runOneTurn = async (prompt: string | null, runOptions: RunOptions): Promise<TurnResult> => {
    if (running) throw new Error('the agent is already running a turn');
    running = true;
    const external = runOptions.signal ?? new AbortController().signal;
    const deadline = timeLimitMs === undefined ? null : new AbortController();
    const timer =
      deadline === null
        ? undefined
        : setTimeout(() => deadline.abort(new TimeLimitReached(timeLimitMs ?? 0)), timeLimitMs);
    const signal = deadline === null ? external : AbortSignal.any([external, deadline.signal]);
    // Each task records its own findings, up to the tool's limit, and has its own investigation.
    // The new tools' definitions are the same, and so is the request prefix.
    const investigation = evidenceDriven ? new Investigation() : undefined;
    // Recorded before any call, so that the attached material is E1, as the system prompt says.
    if (investigation !== undefined && prompt !== null && (runOptions.input ?? '').length > 0) {
      investigation.evidence.recordInput(runOptions.input ?? '');
    }
    for (const tool of taskTools(investigation)) tools.set(tool.name, tool);
    try {
      const limits: LoopLimits = {
        maxSteps,
        maxOutputTokens: contextBudget(agent.provider.capabilities).maxOutput,
        stallMs: options.stallMs ?? DEFAULT_STALL_MS,
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        ...(options.unattended === undefined
          ? {}
          : {
              finalStepNote: evidenceDriven
                ? INVESTIGATION_FINAL_STEP_NOTE
                : UNATTENDED_FINAL_STEP_NOTE,
              lastStepEndsAtLimit: true,
              lastStepTools: evidenceDriven ? INVESTIGATION_LAST_STEP_TOOLS : ['report_finding'],
              ...(timeLimitMs === undefined
                ? {}
                : { finalStepAt: Date.now() + timeLimitMs * FINAL_STEP_TIME_SHARE }),
            }),
      };
      return await runTurn(
        prompt,
        {
          provider: agent.provider,
          conversation,
          tools,
          toolBackend,
          mode: () => agent.mode,
          approval: {
            approvals,
            approver: agent.approver,
            root: projectRoot,
            // On the host, a write follows links wherever they lead; a sandbox keeps writes in its
            // own directories, which the host does not see.
            writeTarget: options.sandbox === undefined ? writtenPath : (path) => path,
            // Only without a sandbox: in one, writes go to the sandbox's view of the project, and
            // reach the host's files only once the operator applies them.
            ...(options.sandbox === undefined ? { hooksDirectory } : {}),
          },
          ...(options.engagement === undefined ? {} : { engagement: options.engagement.window }),
          ...(credentials === undefined ? {} : { credentials }),
          cwd: options.cwd,
          systemPrompt,
          projectContext,
          checkpoint: async () => {
            await agent.checkpoint?.();
          },
          instructions: options.instructions,
          limits,
          ...(agent.effort === undefined ? {} : { effort: agent.effort }),
          notices: () => [
            ...notes.splice(0),
            ...(jobs === null && subagents === null
              ? []
              : nextNotices(
                  jobs,
                  subagents,
                  reportDataBudget(agent.provider.capabilities.context_window),
                )),
          ],
          ...(options.investigation === undefined
            ? {}
            : {
                presentResult: (call: CollectedToolUse, result: ToolResult, ran: boolean) => {
                  const tool = tools.get(call.name);
                  if (tool === undefined) return result;
                  if (investigation !== undefined) {
                    return investigation.evidence.present(tool, call, result, ran);
                  }
                  return tool.name === numberedReadFileTool.name ? numberReadLines(result) : result;
                },
              }),
          ...(investigation === undefined
            ? {}
            : { investigationSummary: () => renderInvestigation(investigation) }),
          emit: runOptions.onEvent ?? (() => undefined),
          signal,
        },
        runOptions.input,
      );
    } finally {
      clearTimeout(timer);
      running = false;
      // Also after an interrupted or failed turn: the conversation is consistent, and calls
      // left unanswered are answered before the next prompt.
      await agent.checkpoint?.();
    }
  };

  const agent: Agent = {
    conversation,
    approvals,
    approver: null,
    bootWarnings,
    sandbox: options.sandbox,
    mcp: options.mcp ?? [],
    mode: options.mode,
    effort: options.effort,
    provider: options.provider,
    checkpoint: null,

    get running(): boolean {
      return running;
    },

    instructions(): readonly InstructionFile[] {
      return options.instructions?.list() ?? [];
    },

    async reloadInstructions() {
      if (options.instructions === null) return { files: [], warnings: [] };
      if (running) throw new Error('instructions cannot be reloaded while a turn is running');
      const discovered = await options.instructions.reload([options.cwd]);
      bootInstructions = discovered.files;
      projectContextText = renderProjectContext(bootInstructions);
      return discovered;
    },

    clear(): void {
      conversation.clear();
      notes.length = 0;
      approvals.clear();
      // Boot instructions are sent with every request; the ones attached to tool results of the
      // discarded conversation must be attached again when needed.
      options.instructions?.retainOnly(new Set(bootInstructions.map((file) => file.path)));
      // Jobs started by the discarded conversation keep running, but their events must not reach
      // the new one, where nothing explains them, nor start turns in it.
      jobs?.dropEvents();
      // Subagents of the discarded conversation are stopped, and their reports forgotten.
      subagents?.discardAll();
    },

    async compact(compactOptions: CompactOptions = {}): Promise<CompactionOutcome | null> {
      if (running) throw new Error('the conversation cannot be compacted while a turn is running');
      running = true;
      try {
        return await compactConversation({
          provider: agent.provider,
          conversation,
          shape: promptShape({
            provider: agent.provider,
            mode: () => agent.mode,
            tools,
            systemPrompt,
            projectContext,
          }),
          reason: 'manual',
          ...(compactOptions.instructions === undefined
            ? {}
            : { instructions: compactOptions.instructions }),
          emit: compactOptions.onEvent ?? (() => undefined),
          signal: compactOptions.signal ?? new AbortController().signal,
        });
      } finally {
        running = false;
        await agent.checkpoint?.();
      }
    },

    run(prompt: string, runOptions: RunOptions = {}): Promise<TurnResult> {
      return runOneTurn(prompt, runOptions);
    },

    // The check runs before any await, so a caller that found events pending starts on them.
    async runOnBackgroundEvents(
      runOptions: Omit<RunOptions, 'input'> = {},
    ): Promise<TurnResult | null> {
      if (!agent.hasBackgroundEvents()) return null;
      return runOneTurn(null, runOptions);
    },

    hasBackgroundEvents(): boolean {
      return (jobs?.hasPendingEvents() ?? false) || (subagents?.hasPendingEvents() ?? false);
    },

    onBackgroundEvent(listener: () => void): () => void {
      const stopJobs = jobs?.onEvent(listener);
      const stopSubagents = subagents?.onEvent(listener);
      return () => {
        stopJobs?.();
        stopSubagents?.();
      };
    },

    onSubagentActivity(listener: AgentEventListener): () => void {
      return subagents?.onActivity(listener) ?? (() => undefined);
    },

    runningSubagents(): number {
      return subagents?.active() ?? 0;
    },

    cancelSubagents(): number {
      return subagents?.cancelAll() ?? 0;
    },

    backgroundStarts(): number {
      return (jobs?.startedCount ?? 0) + (subagents?.startedCount ?? 0);
    },

    notify(notice: RuntimeNotice): void {
      notes.push(notice);
    },

    backgroundWork(): BackgroundWork {
      const queued = subagents?.queued() ?? 0;
      return {
        jobs: jobs?.running() ?? 0,
        subagents: (subagents?.active() ?? 0) - queued,
        queuedSubagents: queued,
      };
    },
  };
  return agent;
};
