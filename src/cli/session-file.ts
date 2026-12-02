import { constants, type Stats } from 'node:fs';
import { lstat, open, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Agent } from '../agent/agent.ts';
import { type ConversationSnapshot, parseConversationSnapshot } from '../agent/snapshot.ts';
import { errorMessage } from '../errors.ts';
import { mcpServerOf, SERVER_NAME } from '../mcp/config.ts';
import type { ProviderEffort, ProviderMessage } from '../providers/types.ts';
import { atomicWrite } from '../tools/atomic-write.ts';
import { isNotFoundError, readUpTo } from '../tools/file-io.ts';
import {
  type ExecutionMode,
  isExecutionMode,
  isSandboxProfile,
  SANDBOX_PROFILE_NAMES,
  type SandboxProfile,
} from '../tools/policy.ts';
import { EFFORT_LEVELS } from './args.ts';
import { PROMPT_HISTORY_LIMIT, type PromptHistory } from './prompt-history.ts';

// A session file holds a conversation so it can be continued after nullrivet exits. Nothing is
// written unless the user names a file. The file holds prompts and tool output, which can include
// secrets read from files, so it is created readable by its owner only. Loading it gives its
// history the authority of the user's own messages, so only files the user wrote are meant to be
// loaded, and anything that is not exactly a session file is refused.

export const SESSION_FORMAT = 'nullrivet-session';
export const SESSION_VERSION = 1;
// Well above what a compacted conversation reaches, and small enough to read into memory.
const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const SESSION_FILE_MODE = 0o600;
// The MCP server names kept of a session file; the rest are dropped when it is read.
const MAX_MCP_SERVERS = 64;

export interface SessionData {
  createdAt: string;
  updatedAt: string;
  // Where the session was last run, for continuing with the same model.
  model: string;
  effort?: ProviderEffort;
  // Recorded to warn about a change, never applied: permissions come from the invocation only.
  mode: ExecutionMode;
  // The sandbox the tools last ran in, absent for none. Recorded, like the mode, to warn when a
  // conversation built in a sandbox, possibly on untrusted data, continues without one.
  sandbox?: SandboxProfile;
  // The MCP servers the session last ran with and those whose tools its conversation called, by
  // name, absent for none. Recorded, like the sandbox, to warn when the conversation continues
  // without them; a server stays recorded while a call to it is in the conversation.
  mcp?: string[];
  cwd: string;
  conversation: ConversationSnapshot;
  // Texts submitted in the interactive session, oldest first, for recalling them.
  history: string[];
}

type Parsed = { ok: true; data: SessionData } | { ok: false; error: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseSessionFile = (text: string): Parsed => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'it is not JSON' };
  }
  if (!isRecord(value) || value.format !== SESSION_FORMAT) {
    return { ok: false, error: 'it is not a nullrivet session file' };
  }
  if (value.version !== SESSION_VERSION) {
    return {
      ok: false,
      error: `its format version ${String(value.version)} is not supported by this nullrivet`,
    };
  }
  const { createdAt, updatedAt, model, effort, mode, sandbox, mcp, cwd } = value;
  if (
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string' ||
    typeof model !== 'string' ||
    typeof cwd !== 'string'
  ) {
    return { ok: false, error: 'createdAt, updatedAt, model and cwd must be strings' };
  }
  if (typeof mode !== 'string' || !isExecutionMode(mode)) {
    return { ok: false, error: 'mode must be auto or readonly' };
  }
  if (sandbox !== undefined && (typeof sandbox !== 'string' || !isSandboxProfile(sandbox))) {
    return { ok: false, error: `sandbox must be ${SANDBOX_PROFILE_NAMES}` };
  }
  if (
    mcp !== undefined &&
    (!Array.isArray(mcp) ||
      !mcp.every((name) => typeof name === 'string' && SERVER_NAME.test(name)))
  ) {
    return { ok: false, error: 'mcp must be an array of MCP server names' };
  }
  if (effort !== undefined && !EFFORT_LEVELS.includes(effort as ProviderEffort)) {
    return { ok: false, error: `effort must be one of ${EFFORT_LEVELS.join(', ')}` };
  }
  const history = value.history ?? [];
  if (!Array.isArray(history) || !history.every((item) => typeof item === 'string')) {
    return { ok: false, error: 'history must be an array of strings' };
  }
  const conversation = parseConversationSnapshot(value.conversation);
  if (!conversation.ok) return { ok: false, error: conversation.error };
  return {
    ok: true,
    data: {
      createdAt,
      updatedAt,
      model,
      ...(effort === undefined ? {} : { effort: effort as ProviderEffort }),
      mode,
      ...(sandbox === undefined ? {} : { sandbox }),
      ...(mcp === undefined
        ? {}
        : { mcp: [...new Set(mcp as string[])].slice(0, MAX_MCP_SERVERS) }),
      cwd,
      conversation: conversation.snapshot,
      history: history.slice(-PROMPT_HISTORY_LIMIT),
    },
  };
};

interface FileStamp {
  ino: number;
  size: number;
  mtimeMs: number;
}

const stampOf = (info: Stats): FileStamp => ({
  ino: info.ino,
  size: info.size,
  mtimeMs: info.mtimeMs,
});

export type OpenResult =
  | { ok: true; file: SessionFile; data: SessionData | null }
  | { ok: false; error: string };

export interface SessionState {
  model: string;
  effort: ProviderEffort | undefined;
  mode: ExecutionMode;
  sandbox: SandboxProfile | undefined;
  mcp: readonly string[];
  cwd: string;
  // Read while the state is serialized, before the save waits for anything, so the conversation
  // written is the one at the time of the call.
  conversation: Readonly<ConversationSnapshot>;
  history: readonly string[];
}

export interface SessionLimits {
  maxBytes?: number;
}

export class SessionFile {
  private constructor(
    readonly path: string,
    // What the file looked like after this process last read or wrote it; null before it exists.
    private stamp: FileStamp | null,
    private readonly createdAt: string,
    private readonly maxBytes: number,
  ) {}

  // Reads an existing session, or prepares a new one that the first save creates.
  static async open(path: string, limits: SessionLimits = {}): Promise<OpenResult> {
    const maxBytes = limits.maxBytes ?? MAX_SESSION_BYTES;
    let info: Stats;
    try {
      info = await lstat(path);
    } catch (error) {
      if (!isNotFoundError(error)) {
        return { ok: false, error: `cannot read the session file ${path}: ${errorMessage(error)}` };
      }
      try {
        if (!(await stat(dirname(path))).isDirectory()) throw new Error('not a directory');
      } catch {
        return {
          ok: false,
          error: `the directory of the session file does not exist: ${dirname(path)}`,
        };
      }
      return {
        ok: true,
        file: new SessionFile(path, null, new Date().toISOString(), maxBytes),
        data: null,
      };
    }
    // A link would let the session be written somewhere other than the path the user named.
    if (info.isSymbolicLink()) {
      return { ok: false, error: `the session file is a symbolic link: ${path}` };
    }
    if (!info.isFile()) {
      return { ok: false, error: `the session file is not a regular file: ${path}` };
    }
    const tooLarge = `the session file is larger than ${sizeLabel(maxBytes)}: ${path}`;
    if (info.size > maxBytes) return { ok: false, error: tooLarge };
    // A session is continued as the user's own conversation: a file another user could have
    // written would put words in the user's mouth. The checks are made on the descriptor that is
    // read, opened without following a link, so the file cannot be swapped between them.
    let text: string;
    try {
      const handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const opened = await handle.stat();
        const refused =
          !opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev
            ? 'was replaced while it was opened'
            : opened.uid !== process.getuid?.()
              ? 'belongs to another user'
              : (opened.mode & 0o022) !== 0
                ? 'can be written by its group or by others'
                : null;
        if (refused !== null) return { ok: false, error: `the session file ${refused}: ${path}` };
        const bytes = await readUpTo(handle, maxBytes);
        if (bytes === null) return { ok: false, error: tooLarge };
        text = bytes.toString('utf8');
      } finally {
        await handle.close();
      }
    } catch (error) {
      return { ok: false, error: `cannot read the session file ${path}: ${errorMessage(error)}` };
    }
    const parsed = parseSessionFile(text);
    if (!parsed.ok) {
      return { ok: false, error: `${path} cannot be loaded as a session: ${parsed.error}` };
    }
    return {
      ok: true,
      file: new SessionFile(path, stampOf(info), parsed.data.createdAt, maxBytes),
      data: parsed.data,
    };
  }

  // Writes the whole state atomically, so a crash leaves either the previous state or the new one.
  // Throws when the file was changed by something else since this process last touched it
  // (overwriting it would discard that change), and when the state has grown past what loading
  // accepts (the file keeps the last state that can be continued).
  async save(state: SessionState): Promise<void> {
    const text = `${JSON.stringify({
      format: SESSION_FORMAT,
      version: SESSION_VERSION,
      createdAt: this.createdAt,
      updatedAt: new Date().toISOString(),
      model: state.model,
      ...(state.effort === undefined ? {} : { effort: state.effort }),
      mode: state.mode,
      ...(state.sandbox === undefined ? {} : { sandbox: state.sandbox }),
      ...(state.mcp.length === 0 ? {} : { mcp: state.mcp }),
      cwd: state.cwd,
      conversation: state.conversation,
      history: state.history,
    })}\n`;
    if (Buffer.byteLength(text, 'utf8') > this.maxBytes) {
      throw new Error(
        `the session has grown past ${sizeLabel(this.maxBytes)}, the most a session file can hold`,
      );
    }
    let current: Stats | null;
    try {
      current = await lstat(this.path);
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
      current = null;
    }
    if (current === null && this.stamp !== null) {
      throw new Error('the file was removed by something else');
    }
    if (current !== null) {
      if (current.isSymbolicLink()) throw new Error('the file was replaced by a symbolic link');
      const before = this.stamp;
      if (
        before === null ||
        before.ino !== current.ino ||
        before.size !== current.size ||
        before.mtimeMs !== current.mtimeMs
      ) {
        throw new Error('the file was changed by something else');
      }
    }
    atomicWrite(this.path, text, { mode: SESSION_FILE_MODE });
    this.stamp = stampOf(await lstat(this.path));
  }
}

const sizeLabel = (bytes: number): string =>
  bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} bytes`;

// The MCP tools the conversation called and that answered without an error: a name the model
// made up, refused as unknown, was never a tool of the session.
export const mcpToolsCalled = (messages: readonly ProviderMessage[]): string[] => {
  const called = new Map<string, string>();
  const failed = new Set<string>();
  for (const message of messages) {
    if (typeof message.content === 'string') continue;
    for (const block of message.content) {
      if (block.type === 'tool_use' && mcpServerOf(block.name) !== null) {
        called.set(block.id, block.name);
      } else if (block.type === 'tool_result' && block.is_error === true) {
        failed.add(block.tool_use_id);
      }
    }
  }
  return [...new Set([...called].filter(([id]) => !failed.has(id)).map(([, name]) => name))];
};

// The MCP servers of the session and those whose tools the conversation called.
const mcpServersOf = (agent: Agent, messages: readonly ProviderMessage[]): string[] => {
  const names = new Set(agent.mcp.map((server) => server.name));
  for (const tool of mcpToolsCalled(messages)) {
    const server = mcpServerOf(tool);
    if (server !== null) names.add(server);
  }
  return [...names];
};

// Keeps a session file up to date with an agent's conversation, through the agent's checkpoint.
// A file that cannot be written is detached with one warning; the task itself goes on.
export class SessionLink {
  private file: SessionFile | null = null;
  private savedAt: Date | null = null;
  // What the file holds, to skip writing it again when nothing changed.
  private savedKey: string | null = null;
  // Saves run one after another: two overlapping saves would each see the other's write as a
  // change made by something else.
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly agent: Agent,
    private readonly cwd: string,
    private readonly warn: (message: string) => void,
    private readonly history: PromptHistory,
  ) {}

  get path(): string | null {
    return this.file?.path ?? null;
  }

  attach(file: SessionFile): void {
    this.file = file;
    this.savedAt = null;
    this.savedKey = null;
    this.agent.checkpoint = () => this.save();
  }

  detach(): void {
    this.file = null;
    this.agent.checkpoint = null;
  }

  // Starts saving to a new file, which takes over only once it holds the current state: when the
  // first write fails, the file already in use stays attached. Returns the reason on failure.
  switchTo(file: SessionFile): Promise<string | null> {
    const run = this.queue.then(async () => {
      try {
        await file.save(this.state());
      } catch (error) {
        return `cannot save the session to ${file.path}: ${errorMessage(error)}`;
      }
      this.attach(file);
      this.savedAt = new Date();
      this.savedKey = this.key();
      return null;
    });
    this.queue = run.then(() => undefined);
    return run;
  }

  save(): Promise<void> {
    this.queue = this.queue.then(() => this.saveNow());
    return this.queue;
  }

  private key(): string {
    const a = this.agent;
    return `${a.conversation.revision}\0${this.history.revision}\0${a.provider.id}\0${a.effort ?? ''}\0${a.mode}`;
  }

  private state(): SessionState {
    const messages = [...this.agent.conversation.messages()];
    return {
      model: this.agent.provider.id,
      effort: this.agent.effort,
      mode: this.agent.mode,
      sandbox: this.agent.sandbox?.profile,
      mcp: mcpServersOf(this.agent, messages),
      cwd: this.cwd,
      conversation: {
        messages,
        summary: this.agent.conversation.summary(),
        requestMode: this.agent.conversation.requestMode,
      },
      history: [...this.history.entries()],
    };
  }

  private async saveNow(): Promise<void> {
    const file = this.file;
    if (file === null) return;
    const key = this.key();
    if (key === this.savedKey) return;
    try {
      await file.save(this.state());
      this.savedAt = new Date();
      this.savedKey = key;
    } catch (error) {
      if (this.file === file) this.detach();
      this.warn(`the session is no longer saved to ${file.path}: ${errorMessage(error)}`);
    }
  }

  status(): string {
    if (this.file === null) return 'No session file is attached. /session <file> saves to one.';
    const messages = this.agent.conversation.messages().length;
    const saved =
      this.savedAt === null
        ? 'not saved yet'
        : `last saved at ${this.savedAt.toLocaleTimeString()}`;
    return `Session file: ${this.file.path} (${messages} messages, ${saved}).`;
  }
}
