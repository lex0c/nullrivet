import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { stableStringify } from '../providers/canonical-json.ts';
import { foldName, isWithinDirectory } from '../tools/paths.ts';
import type { SandboxProfile } from '../tools/policy.ts';
import type { ReplacedFile, Tool } from '../tools/types.ts';
import type { MarkingContext } from './marked-targets.ts';
import type { ToolCall } from './tool-broker.ts';

// In ask mode, every call of a tool that is not a read tool waits for the operator's approval, and,
// without a sandbox, every read of credentials. The
// operator approves it once, or keeps the approval for the rest of the session, for a scope:
// - call: calls of the same tool with the same arguments;
// - file: changes to the same file by the tools that change files, edits and overwrites alike;
// - project: changes by those tools to any file in the project directory, except those inside its
//   .git directories and those that run, or steer the next coding agent, without anyone invoking
//   them, such as git hooks and CI workflows;
// - tool: every call of a tool that allows it (approvableByTool).
// Approvals are kept in memory only: a new session, or a cleared conversation, starts without any.
export type ApprovalScope = 'call' | 'file' | 'project' | 'tool';

// Where the session's calls run. An approval covers calls made where it was given only, and is
// dropped once these change, as an engagement's scope does when it is refreshed.
export interface ApprovalContext {
  cwd: string;
  // The project directory: the sandbox's, or the working directory without one.
  root: string;
  sandbox: SandboxProfile | null;
  // The engagement's scope, as the system prompt states it, in a sandbox of the security profile.
  engagement: readonly string[] | null;
}

// A call as the approvals see it.
export interface ApprovalSubject {
  // An MCP tool's name holds its server's, and the server's location and the definitions the
  // operator approved are fixed for the session: the name identifies the tool for as long as the
  // approvals last.
  tool: Pick<Tool, 'name' | 'effect' | 'targetPaths' | 'approvableByTool'>;
  input: Record<string, unknown>;
  // The files the call changes, as its writes reach them; empty for a tool that changes none.
  targets: readonly string[];
  // The targets that run, or steer the next coding agent, without anyone invoking them, with what
  // each is: an approval of the project does not cover them.
  marked: ReadonlyMap<string, string>;
  // The files of credentials the call reads, as its reads reach them, when it reads any.
  reads?: readonly string[];
  // The project directory, resolved as the targets are.
  root: string;
}

// An approval kept for the session.
export interface SessionApproval {
  id: number;
  scope: ApprovalScope;
  // The tool of the call it was given for.
  tool: string;
  // What it covers: the arguments, as canonical JSON, the file, the project directory or the tool.
  subject: string;
  // The calls that ran under it.
  uses: number;
}

// How a call ran in ask mode, for the evidence log.
export interface CallApproval {
  by: 'operator' | 'session';
  scope: 'once' | ApprovalScope;
}

// A file of the call the operator should know about, with what it is.
export interface Attention {
  path: string;
  what: string;
}

export interface ApprovalRequest {
  // A frozen copy of the call: nothing the interface does to it reaches the call that runs.
  call: Readonly<ToolCall>;
  tool: Pick<Tool, 'name' | 'effect' | 'runsOnHost'>;
  targets: readonly string[];
  // Files of the call that run, or steer the next agent, without anyone invoking them, and the
  // credentials it reads.
  attention: readonly Attention[];
  root: string;
  // The scopes the operator may keep the approval for, besides this call alone.
  scopes: readonly ApprovalScope[];
  // The file the call would replace, read where it runs when the request was made, for a tool that
  // reads it: in a sandbox, as the sandbox sees it. A file of credentials is not read, so that the
  // request does not show them.
  replaced?: ReplacedFile | { kind: 'credentials' };
}

export type ApprovalDecision =
  | { allow: true; remember?: ApprovalScope }
  | { allow: false; feedback?: string };

// Asks the operator about one call. Rejects, leaving the call unanswered, once the signal aborts.
export type Approver = (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalDecision>;

// What the broker needs to get the operator's approval of a call, and to find the files of a call
// that an approval of the project does not cover.
export interface ApprovalGate extends MarkingContext {
  approvals: SessionApprovals;
  // Null when nobody can be asked: every call that needs approval is then refused.
  approver: Approver | null;
  // The project directory, as given.
  root: string;
  // The file a write to a path changes. On the host, with links followed as the write follows them;
  // in a sandbox, the path itself: the host does not see the sandbox's files, and the sandbox keeps
  // writes in its own directories whatever a link names.
  writeTarget: (path: string) => string;
}

const changesFiles = (tool: ApprovalSubject['tool']): boolean =>
  tool.effect === 'write' && tool.targetPaths !== undefined;

// The files a call changes, and the credentials it reads, are part of it: the same arguments that
// reached one file reach another once a link on the path leads elsewhere, and that call is asked
// about again.
const callSubject = (subject: ApprovalSubject): string =>
  stableStringify({
    tool: subject.tool.name,
    input: subject.input,
    ...(changesFiles(subject.tool) ? { targets: subject.targets } : {}),
    ...(subject.reads === undefined || subject.reads.length === 0 ? {} : { reads: subject.reads }),
  });

// Git runs the hooks and reads the configuration of a .git directory, and neither git status nor
// git diff shows a change to them: a change there is asked about each time, whatever the project's
// approval. The name is compared as a case-insensitive filesystem would, without the characters a
// renderer leaves out.
const inGitDirectory = (root: string, target: string): boolean =>
  relative(root, target)
    .split(sep)
    .some((part) => foldName(part) === '.git');

const projectCovers = (subject: ApprovalSubject, target: string): boolean =>
  isWithinDirectory(subject.root, target) &&
  !inGitDirectory(subject.root, target) &&
  !subject.marked.has(target);

const entryKey = (scope: ApprovalScope, subject: string): string => `${scope}\0${subject}`;

export const approvalScopes = (subject: ApprovalSubject): ApprovalScope[] => {
  const scopes: ApprovalScope[] = ['call'];
  if (changesFiles(subject.tool) && subject.targets.length === 1) scopes.push('file');
  if (
    changesFiles(subject.tool) &&
    subject.targets.length > 0 &&
    subject.targets.every((target) => projectCovers(subject, target))
  ) {
    scopes.push('project');
  }
  if (subject.tool.approvableByTool === true) scopes.push('tool');
  return scopes;
};

interface Entry extends SessionApproval {
  context: string;
}

export class SessionApprovals {
  private readonly entries = new Map<string, Entry>();
  private lastId = 0;
  // Told of each approval as it is kept: the interface says so then, and not when the operator
  // answers, since the call may still be refused before it runs and its approval not kept.
  onKept: ((approval: SessionApproval) => void) | null = null;

  constructor(private readonly context: () => ApprovalContext) {}

  // The approval that covers the call, if one does.
  covering(subject: ApprovalSubject): SessionApproval | null {
    this.dropStale();
    const found =
      this.entries.get(entryKey('call', callSubject(subject))) ??
      (subject.tool.approvableByTool === true
        ? this.entries.get(entryKey('tool', subject.tool.name))
        : undefined) ??
      this.coveringFiles(subject);
    return found === undefined ? null : this.copy(found);
  }

  // Keeps the approval of the call for the session. The broker calls it once the call is cleared
  // to run, so that the approval of a call refused after it was given is not kept.
  grant(scope: ApprovalScope, subject: ApprovalSubject): SessionApproval {
    if (!approvalScopes(subject).includes(scope)) {
      throw new Error(`${subject.tool.name} cannot be approved for the scope ${scope}`);
    }
    this.dropStale();
    const covered =
      scope === 'call'
        ? callSubject(subject)
        : scope === 'tool'
          ? subject.tool.name
          : scope === 'project'
            ? subject.root
            : (subject.targets[0] as string);
    const key = entryKey(scope, covered);
    let entry = this.entries.get(key);
    if (entry === undefined) {
      this.lastId += 1;
      entry = {
        id: this.lastId,
        scope,
        tool: subject.tool.name,
        subject: covered,
        uses: 0,
        context: this.contextDigest(),
      };
      this.entries.set(key, entry);
    }
    const kept = this.copy(entry);
    this.onKept?.(kept);
    return kept;
  }

  // Counts a call that ran under the approval.
  use(approval: SessionApproval): void {
    for (const entry of this.entries.values()) {
      if (entry.id === approval.id) entry.uses += 1;
    }
  }

  list(): SessionApproval[] {
    this.dropStale();
    return [...this.entries.values()].map((entry) => this.copy(entry));
  }

  revoke(id: number): boolean {
    for (const [key, entry] of this.entries) {
      if (entry.id === id) return this.entries.delete(key);
    }
    return false;
  }

  // Revokes every approval, and returns how many there were.
  clear(): number {
    const count = this.entries.size;
    this.entries.clear();
    return count;
  }

  // Every file the call changes must be covered, by an approval of that file or of the project.
  private coveringFiles(subject: ApprovalSubject): Entry | undefined {
    if (!changesFiles(subject.tool) || subject.targets.length === 0) return undefined;
    const project = this.entries.get(entryKey('project', subject.root));
    let first: Entry | undefined;
    for (const target of subject.targets) {
      const entry =
        this.entries.get(entryKey('file', target)) ??
        (project !== undefined && projectCovers(subject, target) ? project : undefined);
      if (entry === undefined) return undefined;
      first ??= entry;
    }
    return first;
  }

  private dropStale(): void {
    const current = this.contextDigest();
    for (const [key, entry] of this.entries) {
      if (entry.context !== current) this.entries.delete(key);
    }
  }

  private contextDigest(): string {
    return createHash('sha256').update(stableStringify(this.context())).digest('hex');
  }

  private copy(entry: Entry): SessionApproval {
    return {
      id: entry.id,
      scope: entry.scope,
      tool: entry.tool,
      subject: entry.subject,
      uses: entry.uses,
    };
  }
}
