import { closeSync, constants, fstatSync, readFileSync } from 'node:fs';
import { formatBytes } from '../../context/output-reduction.ts';
import { type DiffBudget, type DiffLine, lineDiff } from '../../tools/line-diff.ts';
import type { ApplyOutcome } from './apply.ts';
import type { Before, Change } from './classify.ts';
import {
  close,
  lstatAtOrNull,
  openDirectoryPath,
  openPath,
  readlinkAt,
  SysError,
} from './dirfd.ts';
import { childKey, KEPT_FILE_BYTES, pathKey } from './snapshot.ts';
import { split } from './validate.ts';

const DOT = Buffer.from('.');
const DOTDOT = Buffer.from('..');

// What the sandbox changed in the project, entry by entry, for the operator to review before or
// after it is applied: every path is listed, except the content of a directory the sandbox
// created, which is counted under it. Paths are shown with their control characters escaped, so a
// name cannot rewrite the lines around it.

export type EntryKind = 'file' | 'directory' | 'link' | 'other';

export interface ChangeEntry {
  path: string;
  change: 'added' | 'modified' | 'removed' | 'replaced' | 'mode' | 'refused';
  // What the change leaves at the path; for a removal, what it removes.
  kind: EntryKind;
  // For a replacement, the kind of entry it replaces, and what a directory it replaces holds.
  replaces?: EntryKind;
  held?: { entries: number; bytes: number };
  // Lines added and removed, for a text file small enough to compare, from the bytes the reading of
  // the upper layer hashed: those the application checks.
  lines?: { added: number; removed: number };
  binary?: true;
  // A file whose lines were not counted: comparing it took more than the summary allows for one
  // file, or for all of them together. Counts that would only be an upper bound are not shown.
  uncompared?: true;
  // A file's size, or what a directory removed or created holds.
  bytes?: number;
  entries?: number;
  // The mode, in octal, when it changes, or when an added entry is executable, writable by others
  // than its owner, or sticky.
  mode?: string;
  // Set-user-ID and set-group-ID bits the sandbox set, which are not applied.
  dropped?: string;
  target?: string;
  reason?: string;
  // Why the entry deserves a look: it runs or instructs without being invoked.
  attention?: string;
  // Not carried by events: diff lines are file content.
  snippet?: DiffLine[];
}

const BACKSLASH = 0x5c;
// Characters that change how a row reads without showing: every default-ignorable code point
// (bidirectional controls, marks and isolates, zero-width characters, variation selectors, tag
// characters, fillers, the byte order mark, the soft hyphen), and the line and paragraph
// separators. Wider than the set the terminal output strips, since here two names must never look
// the same. Built from joined strings: the linter's fixes turn a single string into a literal, and
// the escapes of a literal into the characters themselves.
const INVISIBLE = new RegExp(
  [
    '[',
    '\\p{Default_Ignorable_Code_Point}',
    '\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2028\\u2029\\u2060-\\u2064\\u2066-\\u2069\\ufeff',
    ']',
  ].join(''),
  'gu',
);
const CONTROLS = new RegExp(['[', '\\x00-\\x1f\\x7f-\\x9f', ']'].join(''), 'g');

// Control and invisible characters as escapes; backslashes doubled when `exact`, so an escape
// cannot be confused with a name that holds the same characters.
const escapeControls = (text: string, exact = true): string =>
  (exact ? text.replace(/\\/g, '\\\\') : text)
    .replace(CONTROLS, (c) => {
      if (c === '\n') return '\\n';
      if (c === '\t') return '\\t';
      const code = c.charCodeAt(0);
      // The C1 controls as code points: \xNN stands for a byte of a name that is not UTF-8.
      if (code >= 0x80) return `\\u{${code.toString(16)}}`;
      return `\\x${code.toString(16).padStart(2, '0')}`;
    })
    .replace(INVISIBLE, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`);

// A leading byte order mark is kept, not dropped: it tells two names, or two contents, apart.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// The content as text, or null for one that is not: it holds a NUL byte or is not UTF-8.
const textOf = (data: Buffer): string | null => {
  if (data.includes(0)) return null;
  try {
    return decoder.decode(data);
  } catch {
    return null;
  }
};

// A name as text, with a byte that is not UTF-8 shown as \xNN.
const nameText = (name: Buffer): string => {
  try {
    return escapeControls(decoder.decode(name));
  } catch {
    let text = '';
    for (const byte of name) {
      text +=
        byte >= 0x20 && byte < 0x7f && byte !== BACKSLASH
          ? String.fromCharCode(byte)
          : byte === BACKSLASH
            ? '\\\\'
            : `\\x${byte.toString(16).padStart(2, '0')}`;
    }
    return text;
  }
};

export const displayPath = (path: readonly Buffer[]): string => path.map(nameText).join('/');

// A message for the terminal on one row. A reason can carry an error of the system, which can
// quote a name or a link target the sandbox chose.
export const displayText = (text: string): string => escapeControls(text, false);

const AGENT_SETTINGS = "a coding agent's settings, which can run commands";

// Directories of the project's root whose files run, or steer the next agent, without anyone
// invoking them: those below `dir` that `holds` admits, or all of them.
const MARKED_DIRECTORIES: readonly {
  dir: readonly string[];
  what: string;
  holds?: (below: readonly string[]) => boolean;
}[] = [
  { dir: ['.claude'], what: AGENT_SETTINGS, holds: (below) => below.length > 0 },
  { dir: ['.cursor'], what: AGENT_SETTINGS, holds: (below) => below.length > 0 },
  {
    dir: ['.vscode'],
    what: 'editor tasks, which can run when the folder opens',
    holds: (below) => below.at(-1) === 'tasks.json',
  },
  { dir: ['.devcontainer'], what: 'runs when a development container is built' },
  { dir: ['.github', 'workflows'], what: 'a CI workflow' },
  { dir: ['.husky'], what: 'a git hook' },
  { dir: ['.githooks'], what: 'a git hook' },
];

// Files whose name alone marks them, wherever they are, and those marked at the project's root.
const MARKED_NAMES: ReadonlyMap<string, string> = new Map([
  ['AGENTS.md', 'instructions for coding agents'],
  ['CLAUDE.md', 'instructions for coding agents'],
  ['.cursorrules', 'instructions for coding agents'],
  ['.envrc', 'runs when a shell enters its directory'],
]);
const MARKED_ROOT_NAMES: ReadonlyMap<string, string> = new Map([
  ['.gitlab-ci.yml', 'a CI workflow'],
]);

const startsWith = (parts: readonly string[], prefix: readonly string[]): boolean =>
  prefix.length <= parts.length && prefix.every((part, index) => parts[index] === part);

const textParts = (path: readonly Buffer[]): string[] =>
  path.map((part) => part.toString('latin1'));

// Files that run, or steer the next agent, without anyone invoking them.
const attentionFor = (path: readonly Buffer[]): string | undefined => {
  const parts = textParts(path);
  const name = parts.at(-1) ?? '';
  const named =
    MARKED_NAMES.get(name) ?? (parts.length === 1 ? MARKED_ROOT_NAMES.get(name) : undefined);
  if (named !== undefined) return named;
  return MARKED_DIRECTORIES.find(
    ({ dir, holds }) => startsWith(parts, dir) && (holds?.(parts.slice(dir.length)) ?? true),
  )?.what;
};

// What a link at `path` is read as: what its name marks, or what lies below a marked directory it
// is, or holds, as `.claude` or `.github`. The files it leads to are read as those.
const linkAttention = (path: readonly Buffer[]): string | undefined => {
  const parts = textParts(path);
  return attentionFor(path) ?? MARKED_DIRECTORIES.find(({ dir }) => startsWith(dir, parts))?.what;
};

// The marked places of the project's root: a link at one makes what it leads to read as what the
// place marks, as `.claude -> tools/agent` makes `tools/agent/settings.json` a coding agent's
// settings. A link at any other marked place, as `.claude/agents`, is marked itself, with its
// target.
const MARKED_PLACES: readonly (readonly string[])[] = [
  ...MARKED_DIRECTORIES.flatMap(({ dir }) => dir.map((_, index) => dir.slice(0, index + 1))),
  ...[...MARKED_NAMES.keys(), ...MARKED_ROOT_NAMES.keys()].map((name) => [name]),
];

// A link at a marked place, and the path in the project it leads to.
interface Alias {
  link: Buffer[];
  leadsTo: Buffer[];
}

// Where a link at `link` with `target` leads in the project, taken by its text: its `.` and `..`
// applied, without following the links on the way. Null when it leads out of the project.
const linkedPath = (
  link: readonly Buffer[],
  target: Buffer,
  projectPath: string,
): Buffer[] | null => {
  const root = Buffer.from(projectPath.endsWith('/') ? projectPath : `${projectPath}/`);
  const path: Buffer[] = [];
  let rest = target;
  if (target[0] === 0x2f) {
    // The root itself, written without its last slash, leads inside as well.
    const absolute = target.at(-1) === 0x2f ? target : Buffer.concat([target, Buffer.from('/')]);
    if (!absolute.subarray(0, root.length).equals(root)) return null;
    rest = absolute.subarray(root.length);
  } else {
    path.push(...link.slice(0, -1));
  }
  for (const part of split(rest)) {
    if (part.equals(DOT)) continue;
    if (part.equals(DOTDOT)) {
      if (path.pop() === undefined) return null;
      continue;
    }
    path.push(part);
  }
  return path;
};

// The links at the marked places once the changes are applied, the sandbox's or the project's,
// with where they lead. A link of the project that cannot be read is left out.
const markedAliases = (
  changes: readonly Change[],
  projectRoot: number,
  projectPath: string,
): Alias[] => {
  const byPath = new Map(changes.map((change) => [pathKey(change.path), change]));
  const aliases: Alias[] = [];
  for (const place of MARKED_PLACES) {
    const link = place.map((part) => Buffer.from(part, 'latin1'));
    const change = byPath.get(pathKey(link));
    const target =
      change === undefined
        ? projectLink(projectRoot, link)
        : change.op === 'symlink'
          ? change.target
          : null;
    const leadsTo = target === null ? null : linkedPath(link, target, projectPath);
    if (leadsTo !== null) aliases.push({ link, leadsTo });
  }
  return aliases;
};

// The target of the link the project has at `path`, or null when it has none there or the entry
// cannot be read.
const projectLink = (projectRoot: number, path: readonly Buffer[]): Buffer | null => {
  const name = path.at(-1);
  if (name === undefined) return null;
  let dir: number;
  try {
    dir = openDirectoryPath(projectRoot, path.slice(0, -1));
  } catch {
    return null;
  }
  try {
    return lstatAtOrNull(dir, name)?.isSymbolicLink() === true ? readlinkAt(dir, name) : null;
  } catch {
    return null;
  } finally {
    close(dir);
  }
};

// What a change reached through one of the aliases is read as, with the link that makes it so.
const aliasAttention = (aliases: readonly Alias[], path: readonly Buffer[]): string | undefined => {
  for (const { link, leadsTo } of aliases) {
    if (
      leadsTo.length > path.length ||
      !leadsTo.every((part, index) => path[index]?.equals(part))
    ) {
      continue;
    }
    const what = attentionFor([...link, ...path.slice(leadsTo.length)]);
    if (what !== undefined) return `${what}, through the link ${displayPath(link)}`;
  }
  return undefined;
};

const OBJECTS = Buffer.from('objects');
const REFS = Buffer.from('refs');
const ABSENT = new Set(['ENOENT', 'ENOTDIR']);

// The configuration and the hooks of a git repository, which run commands. Only `.git` is
// refused, but git takes any directory for a repository when it holds a HEAD, objects and refs,
// or when the `commondir` of one names it, and then reads the configuration and the hooks beside
// the objects and refs. A file named so is marked when its directory holds both once the changes
// are applied.
const repositoryAttention = (
  changes: readonly Change[],
  projectRoot: number,
): ((path: readonly Buffer[]) => string | undefined) => {
  const after = new Map<string, boolean>();
  for (const change of changes) {
    if (change.op !== 'refuse') after.set(pathKey(change.path), change.op !== 'remove');
  }
  // An entry that cannot be looked at counts as there: the mark is the safer error.
  const inProject = (dir: readonly Buffer[], name: Buffer): boolean => {
    let fd: number;
    try {
      fd = openDirectoryPath(projectRoot, dir);
    } catch (error) {
      return !(error instanceof SysError && ABSENT.has(error.code));
    }
    try {
      return lstatAtOrNull(fd, name) !== null;
    } catch (error) {
      return !ABSENT.has((error as NodeJS.ErrnoException).code ?? '');
    } finally {
      close(fd);
    }
  };
  const holds = (dir: readonly Buffer[], name: Buffer): boolean =>
    after.get(pathKey([...dir, name])) ?? inProject(dir, name);
  const repositories = new Map<string, boolean>();
  const repository = (dir: readonly Buffer[]): boolean => {
    const key = pathKey(dir);
    let found = repositories.get(key);
    if (found === undefined) {
      found = holds(dir, OBJECTS) && holds(dir, REFS);
      repositories.set(key, found);
    }
    return found;
  };
  return (path) => {
    const parts = path.map((part) => part.toString('latin1'));
    if (parts.at(-1) === 'config' && repository(path.slice(0, -1))) {
      return 'the configuration of a git repository, which can run commands';
    }
    for (let index = 0; index < parts.length - 1; index++) {
      if (parts[index] === 'hooks' && repository(path.slice(0, index))) return 'a git hook';
    }
    return undefined;
  };
};

const kindOf = (before: Exclude<Before, 'absent'>): EntryKind => {
  if (before === 'dir') return 'directory';
  if (before === 'symlink') return 'link';
  return before;
};

// Write permission for the group or others, or the sticky bit, which the project's own entries
// rarely have.
const notableMode = (mode: number): boolean => (mode & 0o1022) !== 0;

const octal = (mode: number): string => (mode & 0o7777).toString(8).padStart(3, '0');

// Whether an addition shows its mode.
const modeShown = (change: Change): boolean =>
  (change.op === 'write' && ((change.mode & 0o111) !== 0 || notableMode(change.mode))) ||
  (change.op === 'mkdir' && notableMode(change.mode));

const droppedText = (bits: number): string | undefined => {
  const names = [
    ...((bits & 0o4000) !== 0 ? ['set-user-ID'] : []),
    ...((bits & 0o2000) !== 0 ? ['set-group-ID'] : []),
  ];
  return names.length === 0 ? undefined : names.join(' and ');
};

// Files larger than this are not compared line by line.
const MAX_DIFF_BYTES = KEPT_FILE_BYTES;

// What the summary compares in all: it runs on the host, after the sandbox, over files the
// sandbox wrote, as many as its storage holds. Past either limit, the files left are listed with
// their size only.
export interface CompareBudget extends DiffBudget {
  bytes: number;
}

const COMPARE_BUDGET: CompareBudget = { bytes: 32 * 1024 * 1024, steps: 20_000_000 };

// The content of the regular file at `path` beneath `root`, when it is small enough to compare;
// null when it is not, or cannot be read.
const readSmall = (root: number, path: readonly Buffer[]): Buffer | null => {
  let fd: number;
  try {
    fd = openPath(root, path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof SysError || (error as NodeJS.ErrnoException).code !== undefined) {
      return null;
    }
    throw error;
  }
  try {
    const info = fstatSync(fd);
    return info.isFile() && info.size <= MAX_DIFF_BYTES ? readFileSync(fd) : null;
  } finally {
    closeSync(fd);
  }
};

const modeAt = (root: number, path: readonly Buffer[]): number | null => {
  const name = path.at(-1);
  if (name === undefined) return null;
  let dir: number;
  try {
    dir = openDirectoryPath(root, path.slice(0, -1));
  } catch {
    return null;
  }
  try {
    const info = lstatAtOrNull(dir, name);
    return info === null ? null : Number(info.mode) & 0o7777;
  } catch {
    return null;
  } finally {
    close(dir);
  }
};

type WriteChange = Extract<Change, { op: 'write' }>;

export const describeChanges = (
  changes: readonly Change[],
  projectRoot: number,
  projectPath: string,
  limits: CompareBudget = COMPARE_BUDGET,
): ChangeEntry[] => {
  const budget = { ...limits };
  const content = (change: WriteChange, entry: ChangeEntry): void => {
    if (change.node.size > MAX_DIFF_BYTES) return;
    // The new side is the content the reading kept, never a second reading of the upper layer;
    // a reading that kept no more is past its own limit.
    const after = change.node.content;
    if (budget.bytes <= 0 || budget.steps <= 0 || after === undefined) {
      entry.uncompared = true;
      return;
    }
    const before = change.before === 'file' ? readSmall(projectRoot, change.path) : Buffer.alloc(0);
    if (before === null) return;
    budget.bytes -= after.length + before.length;
    const afterText = textOf(after);
    const beforeText = textOf(before);
    if (afterText === null || beforeText === null) {
      entry.binary = true;
      return;
    }
    const diff = lineDiff(beforeText, afterText, budget);
    if (diff.approximate === true) {
      entry.uncompared = true;
      return;
    }
    entry.lines = { added: diff.added, removed: diff.removed };
    if (diff.snippet.length > 0) entry.snippet = diff.snippet;
  };

  const entries: ChangeEntry[] = [];
  const inRepository = repositoryAttention(changes, projectRoot);
  const aliases = markedAliases(changes, projectRoot, projectPath);
  // New directories, by path key: what is created inside one is counted under it.
  const created = new Map<string, ChangeEntry>();
  const createdAbove = (path: readonly Buffer[]): ChangeEntry | undefined => {
    let key = '';
    for (const [index, part] of path.slice(0, -1).entries()) {
      key = index === 0 ? childKey(part) : `${key}/${childKey(part)}`;
      const entry = created.get(key);
      if (entry !== undefined) return entry;
    }
    return undefined;
  };

  for (let index = 0; index < changes.length; index++) {
    const first = changes[index] as Change;
    const next = changes[index + 1];
    // A removal followed by an entry at the same path is one replacement.
    const replacing =
      first.op === 'remove' &&
      next !== undefined &&
      next.op !== 'remove' &&
      next.op !== 'refuse' &&
      pathKey(next.path) === pathKey(first.path)
        ? first
        : null;
    const change = replacing === null ? first : (next as Change);
    if (replacing !== null) index += 1;
    const attention =
      (change.op === 'symlink' ? linkAttention(change.path) : attentionFor(change.path)) ??
      inRepository(change.path) ??
      (change.op === 'refuse' ? undefined : aliasAttention(aliases, change.path));
    const above = createdAbove(change.path);
    if (above !== undefined && change.op !== 'refuse') {
      above.entries = (above.entries ?? 0) + 1;
      if (change.op === 'write') above.bytes = (above.bytes ?? 0) + change.node.size;
      // Counted under it, and listed as well when it deserves a look: by its name, or by a mode an
      // addition shows, as executable, writable by others or sticky.
      if (attention === undefined && !modeShown(change)) continue;
    }
    const entry: ChangeEntry = (() => {
      const path = displayPath(change.path);
      switch (change.op) {
        case 'refuse':
          return { path, change: 'refused', kind: 'other', reason: change.reason };
        case 'remove':
          return {
            path,
            change: 'removed',
            kind: kindOf(change.before),
            ...(change.before === 'dir'
              ? { entries: change.entries - 1, bytes: change.bytes }
              : {}),
          };
        case 'chmod': {
          const before = modeAt(projectRoot, change.path);
          return {
            path,
            change: 'mode',
            kind: 'directory',
            mode: before === null ? octal(change.mode) : `${octal(before)} → ${octal(change.mode)}`,
          };
        }
        case 'mkdir':
          return {
            path,
            change: 'added',
            kind: 'directory',
            ...(notableMode(change.mode) ? { mode: octal(change.mode) } : {}),
          };
        case 'symlink':
          return { path, change: 'added', kind: 'link', target: nameText(change.target) };
        case 'write': {
          const entry: ChangeEntry = {
            path,
            change: change.before === 'file' ? 'modified' : 'added',
            kind: 'file',
            bytes: change.node.size,
          };
          if (change.before === 'file') {
            const before = modeAt(projectRoot, change.path);
            if (before !== null && before !== change.mode) {
              entry.mode = `${octal(before)} → ${octal(change.mode)}`;
            }
            if (change.modeOnly === true) entry.change = 'mode';
          } else if ((change.mode & 0o111) !== 0 || notableMode(change.mode)) {
            entry.mode = octal(change.mode);
          }
          if (change.modeOnly !== true) content(change, entry);
          return entry;
        }
      }
    })();
    if (replacing !== null) {
      entry.change = 'replaced';
      entry.replaces = kindOf(replacing.before);
      if (replacing.before === 'dir') {
        entry.held = { entries: replacing.entries - 1, bytes: replacing.bytes };
      }
    }
    if (change.op === 'mkdir') created.set(pathKey(change.path), entry);
    const dropped = 'droppedBits' in change ? droppedText(change.droppedBits) : undefined;
    if (dropped !== undefined) entry.dropped = dropped;
    if (attention !== undefined) entry.attention = attention;
    entries.push(entry);
  }
  return entries;
};

export interface Paint {
  added: (text: string) => string;
  removed: (text: string) => string;
  attention: (text: string) => string;
  dim: (text: string) => string;
}

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

// Diffs shown, at most; a long list of changes shows the first ones only.
const SNIPPET_ENTRIES = 10;

export const formatChanges = (entries: readonly ChangeEntry[], paint: Paint): string => {
  if (entries.length === 0) return 'The sandbox made no changes to the project.\n';
  const lines = ['Changes in the sandbox:'];
  let snippets = 0;
  let hiddenSnippets = 0;
  let uncompared = 0;
  for (const entry of entries) {
    if (entry.uncompared === true) uncompared += 1;
    const details: string[] = [];
    if (entry.replaces !== undefined) {
      details.push(
        entry.held === undefined || entry.held.entries === 0
          ? `replaces a ${entry.replaces}`
          : `replaces a ${entry.replaces} of ${plural(entry.held.entries, 'entry', 'entries')}, ${formatBytes(entry.held.bytes)}`,
      );
    }
    if (entry.lines !== undefined) {
      details.push(
        [
          entry.lines.added > 0 ? paint.added(`+${entry.lines.added}`) : '',
          entry.lines.removed > 0 ? paint.removed(`-${entry.lines.removed}`) : '',
        ]
          .filter((part) => part.length > 0)
          .join(' '),
      );
    } else if (entry.binary === true) {
      details.push(`binary, ${formatBytes(entry.bytes ?? 0)}`);
    } else if (entry.kind === 'file' && entry.bytes !== undefined && entry.change !== 'mode') {
      details.push(formatBytes(entry.bytes));
    }
    if (entry.kind === 'directory' && entry.entries !== undefined && entry.entries > 0) {
      details.push(
        `${plural(entry.entries, 'entry', 'entries')}, ${formatBytes(entry.bytes ?? 0)}`,
      );
    }
    if (entry.mode !== undefined) {
      details.push(entry.change === 'mode' ? entry.mode : `mode ${entry.mode}`);
    }
    if (entry.dropped !== undefined) details.push(`${entry.dropped} not applied`);
    if (entry.reason !== undefined) details.push(displayText(entry.reason));
    const path =
      entry.kind === 'directory'
        ? `${entry.path}/`
        : entry.target === undefined
          ? entry.path
          : `${entry.path} → ${entry.target}`;
    const shown = details.filter((part) => part.length > 0).join(', ');
    const status = entry.change.padEnd(8);
    lines.push(
      `  ${entry.change === 'refused' ? paint.attention(status) : status} ${path}${shown.length > 0 ? `  ${paint.dim(shown)}` : ''}${entry.attention === undefined ? '' : `  ${paint.attention(`! ${entry.attention}`)}`}`,
    );
    if (entry.snippet === undefined) continue;
    if (snippets === SNIPPET_ENTRIES) {
      hiddenSnippets += 1;
      continue;
    }
    snippets += 1;
    for (const line of entry.snippet) {
      const text = terminalLine(line.text);
      if (line.type === 'add') lines.push(`      ${paint.added(`+ ${text}`)}`);
      else if (line.type === 'del') lines.push(`      ${paint.removed(`- ${text}`)}`);
      else lines.push(`      ${paint.dim(`  ${text}`)}`);
    }
  }
  if (hiddenSnippets > 0) {
    lines.push(
      paint.dim(
        `  The diffs of ${plural(hiddenSnippets, 'more file', 'more files')} are not shown.`,
      ),
    );
  }
  if (uncompared > 0) {
    lines.push(
      paint.dim(
        `  The lines of ${plural(uncompared, 'file', 'files')} were not counted: the summary limits how much it compares.`,
      ),
    );
  }
  return `${lines.join('\n')}\n`;
};

// A line of a file, for one terminal row, with its tabs spaced.
const terminalLine = (text: string): string => escapeControls(text.replace(/\t/g, '  '), false);

export interface NotAppliedEntry {
  path: string;
  status: 'conflict' | 'refused' | 'stopped' | 'not reached';
  reason?: string;
}

export interface ApplyReport {
  applied: string[];
  notApplied: NotAppliedEntry[];
  stopped: { path: string; reason: string } | null;
}

export const applyReport = (outcome: ApplyOutcome): ApplyReport => ({
  applied: outcome.applied.map((change) => displayPath(change.path)),
  notApplied: [
    ...outcome.conflicts.map(({ change, reason }) => ({
      path: displayPath(change.path),
      status: 'conflict' as const,
      reason,
    })),
    ...outcome.refused.map(({ change, reason }) => ({
      path: displayPath(change.path),
      status: 'refused' as const,
      reason,
    })),
    // A change whose old entry could not be deleted is applied, and only reported as the stop.
    ...(outcome.stopped === null || outcome.applied.includes(outcome.stopped.change)
      ? []
      : [
          {
            path: displayPath(outcome.stopped.change.path),
            status: 'stopped' as const,
            reason: outcome.stopped.reason,
          },
        ]),
    ...outcome.notReached.map((change) => ({
      path: displayPath(change.path),
      status: 'not reached' as const,
    })),
  ],
  stopped:
    outcome.stopped === null
      ? null
      : { path: displayPath(outcome.stopped.change.path), reason: outcome.stopped.reason },
});

export const formatApplyReport = (report: ApplyReport, paint: Paint): string => {
  const lines: string[] = [];
  const total = report.applied.length + report.notApplied.length;
  lines.push(
    report.notApplied.length === 0 && report.stopped === null
      ? 'Applied the changes to the project.'
      : `Applied ${report.applied.length} of ${plural(total, 'change', 'changes')} to the project.`,
  );
  if (report.stopped !== null) {
    // What was applied before the stop is listed: the project is now partly changed.
    lines.push(
      paint.attention(
        `The application stopped at ${report.stopped.path}: ${displayText(report.stopped.reason)}`,
      ),
    );
    lines.push('Applied:');
    for (const path of report.applied) lines.push(`  ${path}`);
  }
  if (report.notApplied.length > 0) {
    lines.push('Not applied:');
    for (const entry of report.notApplied) {
      const status = entry.status.padEnd(11);
      lines.push(
        `  ${paint.attention(status)} ${entry.path}${entry.reason === undefined ? '' : `  ${paint.dim(displayText(entry.reason))}`}`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
};
