// Files of a project that run, or steer the next coding agent, without anyone invoking them: git
// hooks and the configuration that hook managers read at each commit, CI workflows, editor tasks,
// development containers, and the settings and instructions of coding agents. The review of a
// workspace sandbox's changes marks them, and an approval of every file change in the project, in
// ask mode, does not cover them.

// Compares two names of a path.
export type SameName = (a: string, b: string) => boolean;

export const exactName: SameName = (a, b) => a === b;

// A name as a case-insensitive filesystem compares it, without the characters a renderer leaves
// out and that some filesystems ignore in names, such as a zero-width joiner.
export const foldName = (name: string): string =>
  name.replace(/\p{Default_Ignorable_Code_Point}/gu, '').toLowerCase();

export const foldedName: SameName = (a, b) => foldName(a) === foldName(b);

const AGENT_SETTINGS = "a coding agent's settings, which can run commands";
const AGENT_INSTRUCTIONS = 'instructions for coding agents';
const HOOK_CONFIGURATION = 'the configuration of git hooks, which run what it names at each commit';
const CI_WORKFLOW = 'a CI workflow';

// lefthook reads its configuration from any of these names at the project's root, a leading dot
// allowed, and from .config without one.
const LEFTHOOK_NAMES: readonly string[] = ['lefthook', 'lefthook-local'].flatMap((base) =>
  ['yml', 'yaml', 'json', 'jsonc', 'toml'].map((extension) => `${base}.${extension}`),
);

export interface MarkedDirectory {
  dir: readonly string[];
  what: string;
  // Which paths below `dir`, given as their names, are marked; all of them without it.
  holds?: (below: readonly string[], same: SameName) => boolean;
}

// Directories of the project's root whose files are marked: those below `dir` that `holds` admits,
// or all of them.
export const MARKED_DIRECTORIES: readonly MarkedDirectory[] = [
  { dir: ['.claude'], what: AGENT_SETTINGS, holds: (below) => below.length > 0 },
  { dir: ['.cursor'], what: AGENT_SETTINGS, holds: (below) => below.length > 0 },
  {
    dir: ['.vscode'],
    what: 'editor tasks, which can run when the folder opens',
    holds: (below, same) => same(below.at(-1) ?? '', 'tasks.json'),
  },
  { dir: ['.devcontainer'], what: 'runs when a development container is built' },
  { dir: ['.github', 'workflows'], what: CI_WORKFLOW },
  { dir: ['.husky'], what: 'a git hook' },
  { dir: ['.githooks'], what: 'a git hook' },
  {
    dir: ['.config'],
    what: HOOK_CONFIGURATION,
    holds: (below, same) =>
      below.length === 1 && LEFTHOOK_NAMES.some((name) => same(below[0] ?? '', name)),
  },
];

// Files whose name alone marks them, wherever they are.
export const MARKED_NAMES: ReadonlyMap<string, string> = new Map([
  ['AGENTS.md', AGENT_INSTRUCTIONS],
  ['CLAUDE.md', AGENT_INSTRUCTIONS],
  ['.cursorrules', AGENT_INSTRUCTIONS],
  ['.envrc', 'runs when a shell enters its directory'],
]);

// Files marked at the project's root only.
export const MARKED_ROOT_NAMES: ReadonlyMap<string, string> = new Map([
  ['.gitlab-ci.yml', CI_WORKFLOW],
  ['.pre-commit-config.yaml', HOOK_CONFIGURATION],
  ['.pre-commit-config.yml', HOOK_CONFIGURATION],
  ...LEFTHOOK_NAMES.flatMap((name): [string, string][] => [
    [name, HOOK_CONFIGURATION],
    [`.${name}`, HOOK_CONFIGURATION],
  ]),
]);

export const startsWithNames = (
  parts: readonly string[],
  prefix: readonly string[],
  same: SameName = exactName,
): boolean =>
  prefix.length <= parts.length && prefix.every((part, index) => same(parts[index] ?? '', part));

const lookUp = (names: ReadonlyMap<string, string>, name: string, same: SameName) => {
  if (same === exactName) return names.get(name);
  for (const [marked, what] of names) if (same(marked, name)) return what;
  return undefined;
};

// What the file at `parts`, a path relative to the project's root given as its names, is when it is
// marked; undefined for any other.
export const markedAs = (
  parts: readonly string[],
  same: SameName = exactName,
): string | undefined => {
  const name = parts.at(-1);
  if (name === undefined) return undefined;
  const named =
    lookUp(MARKED_NAMES, name, same) ??
    (parts.length === 1 ? lookUp(MARKED_ROOT_NAMES, name, same) : undefined);
  if (named !== undefined) return named;
  return MARKED_DIRECTORIES.find(
    ({ dir, holds }) =>
      startsWithNames(parts, dir, same) && (holds?.(parts.slice(dir.length), same) ?? true),
  )?.what;
};
