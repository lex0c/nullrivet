import { errorMessage } from '../errors.ts';
import { stripAnsi } from '../sanitize/ansi.ts';
import { InvalidArgumentError } from '../tools/args.ts';
import { type CredentialsFound, credentialsAt } from '../tools/credential-files.ts';
import type { BackgroundJobs } from '../tools/jobs.ts';
import { type ExecutionMode, permissionDecision } from '../tools/policy.ts';
import {
  type ReplacedFile,
  type Tool,
  type ToolContext,
  type ToolResult,
  toolError,
} from '../tools/types.ts';
import {
  type ApprovalDecision,
  type ApprovalGate,
  type ApprovalRequest,
  type ApprovalSubject,
  approvalScopes,
  type CallApproval,
} from './approvals.ts';
import { markedTargets } from './marked-targets.ts';

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

// Where an authorized call runs. A backend only carries out what the broker hands it and decides
// nothing about what is allowed. A failure of the tool is a result. A thrown InvalidArgumentError
// is reported as invalid input and any other thrown error as a crash of the tool; the broker
// recognizes InvalidArgumentError by its class, so a backend that runs tools in another process
// returns invalid input as an `input.invalid` result itself.
export interface ToolBackend {
  execute(tool: Tool, input: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
  // The file a call would replace, as the tool would find it here, for the operator's review in
  // ask mode; null when the tool reads none or it could not be read.
  replacedFile?(
    tool: Tool,
    input: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ReplacedFile | null>;
  // Why the backend can no longer run calls, once it cannot, such as a sandbox whose worker
  // exited; null while it can. A lost backend stays lost: the session does not continue its tool
  // calls anywhere else.
  failure?(): string | null;
  // The background jobs of a backend that runs them itself, as a sandboxed worker does; the agent
  // reads them from here instead of keeping a registry of its own.
  readonly jobs?: BackgroundJobs | undefined;
}

// Thrown by a backend for a call it lost, such as one pending when its worker exited.
export class BackendLostError extends Error {
  override name = 'BackendLostError';
}

// Thrown by a backend with the result of a call whose tool did not return one of its own: the tool
// threw in another process, the backend does not run it, or the call never reached it. The broker
// returns that result as for a tool that threw here, so that the call is not taken for one that ran.
export class ToolNotRunError extends Error {
  override name = 'ToolNotRunError';
  constructor(readonly result: ToolResult) {
    super(result.content);
  }
}

// Runs the tool in the nullrivet process, with the user's access to files and network. Async, so
// a tool that throws before returning its promise still yields a rejected promise.
export const IN_PROCESS_BACKEND: ToolBackend = {
  execute: async (tool, input, context) => tool.execute(input, context),
  replacedFile: async (tool, input, context) => (await tool.replacedFile?.(input, context)) ?? null,
};

// The result for an error a tool threw. Shared with backends that run tools in another process.
export const thrownToolError = (name: string, error: unknown): ToolResult =>
  error instanceof InvalidArgumentError
    ? toolError('input.invalid', error.message)
    : toolError('tool.crashed', `${name} failed unexpectedly: ${errorMessage(error)}`);

const windowRefusal = (name: string, closed: string): ToolResult =>
  toolError(
    'engagement.window',
    `${name} was not executed: ${closed}`,
    'Commands run only while the engagement window is open; files can still be read and written.',
  );

const lostBackend = (name: string, reason: string, started: boolean): ToolResult =>
  toolError(
    'sandbox.lost',
    `${name} ${started ? 'did not complete' : 'was not executed'}: the tool sandbox stopped (${reason})`,
    'No tool can run for the rest of this session.',
  );

const deniedByUser = (name: string, feedback: string | undefined): ToolResult => {
  const reason = feedback?.trim() ?? '';
  return toolError(
    'approval.denied',
    `${name} was not executed: the user denied it${reason.length === 0 ? '' : `. The user's reason: ${reason}`}`,
    'Do not issue it again, and do not reach the same effect another way; adapt your plan to the reason given, or explain what you would do.',
  );
};

const interruptedWaiting = (name: string): ToolResult =>
  toolError(
    'approval.interrupted',
    `${name} was not executed: the task was interrupted while the call waited for the user's approval`,
  );

const fileMoved = (name: string, verb: 'writes to' | 'reads', now: string): ToolResult =>
  toolError(
    'approval.stale',
    `${name} was not executed: the file it ${verb} changed after its approval was given, and is now ${now}`,
    'Issue the call again if it is still needed: the user is then asked about the file it reaches now.',
  );

const credentialsWithheld = (name: string, read: CredentialRead): ToolResult =>
  toolError(
    'credentials.withheld',
    `${name} was not executed: ${read.path} holds ${read.what}, which only the user can allow to be read, and nobody can be asked here`,
    'Report that it is needed: the main agent can read it once the user allows it.',
  );

const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
};

// A read of credentials a call makes: the path as named, absolute, and what it reaches.
export interface CredentialRead extends CredentialsFound {
  requested: string;
}

// Holds the reads of credentials in ask mode, where the tools read the host's files.
export interface CredentialGuard {
  // Whether reads of credentials wait for the operator now.
  active(): boolean;
  // The credentials a read of the path, absolute, reaches; undefined when it reaches none.
  locate(path: string): CredentialsFound | undefined;
  // The user's home, as named and as reached, for the searches that leave credentials out.
  homes: readonly string[];
}

// The reads of credentials a call makes, by the paths its tool declares.
const credentialReads = (
  tool: Tool,
  input: Record<string, unknown>,
  cwd: string,
  guard: CredentialGuard,
): CredentialRead[] =>
  (tool.readPaths?.(input, cwd) ?? []).flatMap((requested) => {
    const found = guard.locate(requested);
    return found === undefined ? [] : [{ requested, ...found }];
  });

// How long the request waits for the file a call replaces. A read in this process does not stop
// on the signal, and one on a file system that stopped answering would otherwise hold the request.
const REPLACED_FILE_TIMEOUT_MS = 10_000;

// The file a call would replace, read where the call runs, for the request. Only a view for the
// operator: a read that fails, throws, takes too long or is interrupted leaves the request without
// it, and refuses nothing.
const replacedFile = async (
  backend: ToolBackend,
  tool: Tool,
  input: Record<string, unknown>,
  cwd: string,
  signal: AbortSignal,
): Promise<ReplacedFile | null> => {
  if (backend.replacedFile === undefined || signal.aborted) return null;
  let stop = (): void => undefined;
  const given = new Promise<null>((resolve) => {
    const timer = setTimeout(() => resolve(null), REPLACED_FILE_TIMEOUT_MS);
    const onAbort = (): void => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    stop = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
  });
  try {
    const read = backend.replacedFile(tool, input, { cwd, signal }).catch(() => null);
    return await Promise.race([read, given]);
  } catch {
    return null;
  } finally {
    stop();
  }
};

// Whether a call writes over a file of credentials: without a sandbox, as the guard finds them,
// links followed; in a sandbox, whose files are not the host's, by the name alone.
const writesOverCredentials = (
  targets: readonly string[],
  guard: CredentialGuard | undefined,
): boolean =>
  targets.some((target) =>
    guard === undefined
      ? credentialsAt(target, []) !== undefined
      : guard.locate(target) !== undefined,
  );

interface Approved {
  approval: CallApproval;
  // The refusal of a call whose files are no longer the ones the approval was given for: a write
  // that reaches another file, or a read that reaches other credentials or none.
  stale(): ToolResult | null;
  // Keeps or counts the session's approval, once the call is cleared to run.
  confirm(): void;
}

// The operator's approval of a call in ask mode: one the session kept, or the operator's answer.
// A refusal is returned as the call's result.
const seekApproval = async (
  call: ToolCall,
  tool: Tool,
  targets: readonly string[],
  reads: readonly CredentialRead[],
  context: ToolExecutionContext,
  backend: ToolBackend,
  window: EngagementWindow | undefined,
): Promise<Approved | ToolResult> => {
  const gate = context.approval;
  if (gate === undefined || gate.approver === null) {
    return toolError(
      'approval.unavailable',
      `${call.name} was not executed: in ask mode it needs the user's approval, and this session has nobody to ask`,
    );
  }
  const written = targets.map(gate.writeTarget);
  let marked: ReadonlyMap<string, string>;
  try {
    marked =
      targets.length === 0
        ? new Map()
        : await markedTargets(targets, written, gate, context.signal);
  } catch (error) {
    if (context.signal.aborted) return interruptedWaiting(call.name);
    return toolError(
      'approval.failed',
      `${call.name} was not executed: the directory git runs the project's hooks from could not be read: ${errorMessage(error)}`,
    );
  }
  const subject: ApprovalSubject = {
    tool,
    input: call.input,
    targets: written,
    marked,
    ...(reads.length === 0 ? {} : { reads: reads.map((read) => read.path) }),
    root: gate.writeTarget(gate.root),
  };
  // A link on a path can change while the operator reads the request, or while the start of the
  // call is written: the files are resolved again right before the dispatch, and a call that would
  // reach another file than the one approved does not run.
  const stale = (): ToolResult | null => {
    const written = targets
      .map(gate.writeTarget)
      .find((target, i) => target !== subject.targets[i]);
    if (written !== undefined) return fileMoved(call.name, 'writes to', written);
    for (const read of reads) {
      const now = context.credentials?.locate(read.requested)?.path;
      if (now !== read.path)
        return fileMoved(call.name, 'reads', now ?? 'a file of no credentials');
    }
    return null;
  };
  const kept = gate.approvals.covering(subject);
  if (kept !== null) {
    return {
      approval: { by: 'session', scope: kept.scope },
      stale,
      confirm: () => gate.approvals.use(kept),
    };
  }
  const scopes = approvalScopes(subject);
  // A command's approval is not waited for past the end of the window that allows it.
  const waiting =
    window === undefined ? context.signal : AbortSignal.any([context.signal, window.ended]);
  // Awaited only for a tool that reads one, so that the operator is asked about any other call at
  // once. A wait that ended during the read is not handed to the approver, which would not see it.
  const replaced: ApprovalRequest['replaced'] | null =
    tool.replacedFile === undefined
      ? null
      : writesOverCredentials(targets, context.credentials)
        ? { kind: 'credentials' }
        : await replacedFile(backend, tool, call.input, context.cwd, waiting);
  if (waiting.aborted) {
    const closed = window?.closed() ?? null;
    return context.signal.aborted || closed === null
      ? interruptedWaiting(call.name)
      : windowRefusal(call.name, closed);
  }
  let decision: ApprovalDecision;
  try {
    decision = await gate.approver(
      {
        call: deepFreeze(structuredClone(call)),
        tool: { name: tool.name, effect: tool.effect, runsOnHost: tool.runsOnHost === true },
        targets: subject.targets,
        attention: [
          ...[...marked].map(([path, what]) => ({ path, what })),
          ...reads.map(({ path, what }) => ({ path, what })),
        ],
        root: subject.root,
        scopes,
        ...(replaced === null ? {} : { replaced: deepFreeze(replaced) }),
      },
      waiting,
    );
  } catch (error) {
    if (context.signal.aborted) return interruptedWaiting(call.name);
    const closed = window?.closed() ?? null;
    if (closed !== null) return windowRefusal(call.name, closed);
    return toolError(
      'approval.failed',
      `${call.name} was not executed: its approval could not be asked: ${errorMessage(error)}`,
    );
  }
  // An answer that came as the task was interrupted does not run the call.
  if (context.signal.aborted) return interruptedWaiting(call.name);
  if (!decision.allow) return deniedByUser(call.name, decision.feedback);
  const remember = decision.remember;
  if (remember !== undefined && !scopes.includes(remember)) {
    return toolError(
      'approval.failed',
      `${call.name} was not executed: it was approved for the scope ${remember}, which this call does not offer`,
    );
  }
  return {
    approval: { by: 'operator', scope: remember ?? 'once' },
    stale,
    confirm: () => {
      if (remember !== undefined) gate.approvals.use(gate.approvals.grant(remember, subject));
    },
  };
};

// An authorized engagement, in a sandbox of the security profile: its scope as lines of facts for
// the system prompts, and its window.
export interface AgentEngagement {
  // Read for each request: a refresh of the names changes it.
  scope: () => readonly string[];
  window: EngagementWindow;
}

// The window of an authorized engagement.
export interface EngagementWindow {
  // Why commands cannot run now; null while the window is open.
  closed(): string | null;
  // Aborted when the window ends, for good.
  ended: AbortSignal;
  // Records every call, when the engagement keeps an evidence log.
  recorder?: CallRecorder | undefined;
}

// What an engagement's evidence log records of each call the broker handles. A call is dispatched
// only once its start is written and synced; every refusal is recorded too, and every outcome.
export interface CallRecorder {
  // Why the log cannot be written, once it cannot: every call is then refused.
  failed(): string | null;
  // An id unique in the session, which every entry of the call holds.
  nextCallId(): string;
  // Writes and syncs the start of a call about to be dispatched; false when it could not be, and
  // the call must then not run.
  started(callId: string, call: ToolCall, details: CallDetails): boolean;
  finished(callId: string, call: ToolCall, agent: string, result: ToolResult): void;
  // A call not dispatched; `started` when its start was written already.
  refused(
    callId: string,
    call: ToolCall,
    agent: string,
    started: boolean,
    result: ToolResult,
  ): void;
}

export interface CallDetails {
  agent: string;
  cwd: string;
  runsOnHost: boolean;
  // Set in ask mode for a call that needed approval: who gave it.
  approval?: CallApproval;
}

export interface ToolExecutionContext {
  tools: ReadonlyMap<string, Tool>;
  mode: ExecutionMode;
  cwd: string;
  signal: AbortSignal;
  backend: ToolBackend;
  // Returns what the model must read before a write to the paths: AGENTS.md files that govern
  // them and that it has not seen yet, or where in the current response they were attached. Null
  // when there are none.
  newInstructions?: (paths: readonly string[]) => Promise<string | null>;
  engagement?: EngagementWindow;
  // Which agent makes the call: main, or a subagent's id.
  agent?: string;
  // When set, only these tools may run, whatever the mode allows: a step that only finishes the
  // task. Any other call is refused before its backend.
  onlyTools?: ReadonlySet<string>;
  // How a call gets the operator's approval in ask mode. Without it, every call that needs
  // approval is refused.
  approval?: ApprovalGate;
  // Holds the reads of credentials, for the main agent and for its subagents, which cannot ask
  // and are refused them.
  credentials?: CredentialGuard;
}

// Every tool call passes here: it is authorized in this process, then dispatched to the backend,
// which may run it elsewhere, or run here when the tool declares that it acts on the host. Every
// failure becomes a structured result for the model; nothing a tool or a backend does can throw
// past this point. The policy is checked here as well as when building the request, so a call to
// a tool that was not offered (or a mode change mid-turn) is still refused. In ask mode, a call
// that needs approval waits for it after every check that could refuse it without the operator,
// and the checks that a wait can change are made again after it.
export const executeToolCall = async (
  call: ToolCall,
  context: ToolExecutionContext,
): Promise<ToolResult> => (await dispatchToolCall(call, context)).result;

// A call's result, and whether the tool ran and returned it. False for a call refused before it
// ran, by the policy, its arguments, the last step or an approval, for one whose tool threw, here
// or in a backend, and for one its backend did not run or lost: such a result says nothing of what
// the call would have found.
export interface CallOutcome {
  result: ToolResult;
  ran: boolean;
}

export const dispatchToolCall = async (
  call: ToolCall,
  context: ToolExecutionContext,
): Promise<CallOutcome> => {
  let ran = false;
  const result = await brokerCall(call, context, () => {
    ran = true;
  });
  return { result, ran };
};

const brokerCall = async (
  call: ToolCall,
  context: ToolExecutionContext,
  onRan: () => void,
): Promise<ToolResult> => {
  const recorder = context.engagement?.recorder;
  const agent = context.agent ?? 'main';
  const callId = recorder?.nextCallId();
  // A call not dispatched, recorded as such; `started` once its start was written.
  const refuse = (result: ToolResult, started = false): ToolResult => {
    if (recorder !== undefined && callId !== undefined) {
      recorder.refused(callId, call, agent, started, result);
    }
    return result;
  };
  // A session whose evidence log cannot be written runs nothing more, whatever the tool.
  const unrecorded = recorder?.failed() ?? null;
  if (unrecorded !== null) {
    return refuse(
      toolError(
        'evidence.failed',
        `${call.name} was not executed: the evidence log cannot be written: ${unrecorded}`,
      ),
    );
  }
  const tool = context.tools.get(call.name);
  if (tool === undefined) {
    const available = [...context.tools.keys()].join(', ');
    return refuse(
      toolError('tool.unknown', `unknown tool '${call.name}'`, `available tools: ${available}`),
    );
  }
  const decision = permissionDecision(context.mode, tool);
  if (decision === 'deny') {
    return refuse(
      toolError(
        'policy.denied',
        `tool '${call.name}' is not available in ${context.mode} mode`,
        context.mode === 'readonly' ? 'only read tools can be used in readonly mode' : undefined,
      ),
    );
  }
  if (context.onlyTools !== undefined && !context.onlyTools.has(call.name)) {
    return refuse(
      toolError(
        'step.last',
        `${call.name} was not executed: this is the last step, where only ${[...context.onlyTools].join(', ')} can run`,
      ),
    );
  }
  // Before the backend is chosen, so that a tool that runs on the host is held to it too.
  const window = tool.startsCommands === true ? context.engagement : undefined;
  const closed = window?.closed() ?? null;
  if (closed !== null) return refuse(windowRefusal(call.name, closed));
  const backend = tool.runsOnHost === true ? IN_PROCESS_BACKEND : context.backend;
  let started = false;
  try {
    // Inside the try, as validate and targetPaths below: all are tool code and may reject the
    // arguments. A read tool waits for the operator when it reads credentials; where nobody can be
    // asked, as in a subagent, it is refused.
    const guard = context.credentials?.active() === true ? context.credentials : undefined;
    const reads = guard === undefined ? [] : credentialReads(tool, call.input, context.cwd, guard);
    const asks = decision === 'ask' || reads.length > 0;
    const first = reads[0];
    if (first !== undefined && (context.approval?.approver ?? null) === null) {
      return refuse(credentialsWithheld(call.name, first));
    }
    // A call the tool would refuse at once is refused before the operator is asked about it.
    if (asks) {
      const invalid = tool.validate?.(call.input) ?? null;
      if (invalid !== null) return refuse(invalid);
    }
    const targets = tool.targetPaths?.(call.input, context.cwd) ?? [];
    // Before the approval, so that a call refused for the instructions, which the model then issues
    // again adjusted to them, is not shown to the operator twice.
    if (tool.targetPaths !== undefined && context.newInstructions !== undefined) {
      const instructions = await context.newInstructions(targets);
      if (instructions !== null) {
        const refusal = toolError(
          'instructions.new',
          `${call.name} was not executed: AGENTS.md instructions that you had not seen apply to this path`,
          'Read them and issue the call again, adjusted to follow them.',
        );
        return refuse({ ...refusal, content: `${refusal.content}\n\n${instructions}` });
      }
    }
    let approved: Approved | undefined;
    if (asks) {
      const answer = await seekApproval(call, tool, targets, reads, context, backend, window);
      if (!('approval' in answer)) return refuse(answer);
      approved = answer;
    }
    // Checked last before the dispatch, after any wait above, so a call the backend never received
    // is reported as not executed rather than as interrupted.
    const lost = context.backend.failure?.() ?? null;
    if (lost !== null) return refuse(lostBackend(call.name, lost, false));
    // Again, after the waits above: a window that ended meanwhile refuses the command before it is
    // sent, and the end of the window, which stops the jobs, cannot fall between this and the send.
    const ended = window?.closed() ?? null;
    if (ended !== null) return refuse(windowRefusal(call.name, ended));
    if (recorder !== undefined && callId !== undefined) {
      const details = {
        agent,
        cwd: context.cwd,
        runsOnHost: tool.runsOnHost === true,
        ...(approved === undefined ? {} : { approval: approved.approval }),
      };
      if (!recorder.started(callId, call, details)) {
        return refuse(
          toolError(
            'evidence.failed',
            `${call.name} was not executed: its start could not be written to the evidence log`,
          ),
        );
      }
      started = true;
      // Checked again once the start is written and synced, which takes time: with nothing awaited
      // between these checks and the send, a window that ended or a backend lost meanwhile refuses
      // the call, whose start then has this outcome.
      const lostSince = context.backend.failure?.() ?? null;
      if (lostSince !== null) return refuse(lostBackend(call.name, lostSince, false), true);
      const endedSince = window?.closed() ?? null;
      if (endedSince !== null) return refuse(windowRefusal(call.name, endedSince), true);
    }
    // With nothing awaited between this and the dispatch. A write that reaches another file than the
    // one approved, or a read other credentials, is refused, and its approval is not kept.
    const stale = approved?.stale() ?? null;
    if (stale !== null) return refuse(stale, started);
    // The call is cleared to run: only now is an approval kept for the session, so that one given
    // for a call refused after it, as by a lost backend or a closed window, is not.
    approved?.confirm();
    // Only the calls that start commands end with the window: the others, such as reading a file
    // or listing jobs, go on after it. A search of a directory leaves out the files of credentials
    // in it, unless the operator approved the call for reading the credentials it names.
    const result = await backend.execute(tool, call.input, {
      cwd: context.cwd,
      signal:
        window === undefined ? context.signal : AbortSignal.any([context.signal, window.ended]),
      ...(callId === undefined ? {} : { callId }),
      ...(guard === undefined || reads.length > 0 ? {} : { withhold: { homes: guard.homes } }),
    });
    onRan();
    return finish({ ...result, content: stripAnsi(result.content) });
  } catch (error) {
    const result =
      error instanceof BackendLostError
        ? lostBackend(call.name, error.message, true)
        : error instanceof ToolNotRunError
          ? { ...error.result, content: stripAnsi(error.result.content) }
          : thrownToolError(call.name, error);
    return started ? finish(result) : refuse(result);
  }

  function finish(result: ToolResult): ToolResult {
    if (recorder !== undefined && callId !== undefined) {
      recorder.finished(callId, call, agent, result);
    }
    return result;
  }
};
