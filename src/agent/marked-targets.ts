import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { GitRefusedError } from '../tools/git.ts';
import {
  foldedName,
  MARKED_DIRECTORIES,
  MARKED_NAMES,
  MARKED_ROOT_NAMES,
  markedAs,
} from '../tools/marked-files.ts';
import { foldName } from '../tools/paths.ts';

// Where the files a call writes are found, for the marks of its targets.
export interface MarkingContext {
  // The project directory, as given.
  root: string;
  // The file a write to a path changes, as the approval gate resolves it.
  writeTarget: (path: string) => string;
  // The directory git runs the hooks from for the repository at `directory`, core.hooksPath
  // applied; null when it has none, and rejected with GitRefusedError when git refuses the
  // repository. Absent where the files a call writes are not the host's, as in a sandbox.
  hooksDirectory?: (directory: string, signal: AbortSignal) => Promise<string | null>;
}

// The names of `path` below `dir`, compared as a case-insensitive filesystem compares names, since
// the project may be on one; null when `path` is not `dir` or below it.
const namesBelow = (dir: string, path: string): string[] | null => {
  const rel = relative(foldName(dir), foldName(path));
  if (rel === '') return [];
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep);
};

const markedBelow = (dir: string, path: string): string | undefined => {
  const names = namesBelow(dir, path);
  return names === null || names.length === 0 ? undefined : markedAs(names, foldedName);
};

// The marks a repository's root gives the files below it: by their names and places, by where a
// link at a marked place of its root leads, and by the directory git runs its hooks from.
interface RepositoryMarks {
  byName(path: string, target: string): string | undefined;
  throughPlace(target: string): string | undefined;
  asHook(target: string): string | undefined;
}

const repositoryMarks = async (
  root: string,
  // How the repository is named in a mark: the project's own, or another below it.
  named: string,
  context: MarkingContext,
  signal: AbortSignal,
): Promise<RepositoryMarks> => {
  const { writeTarget } = context;
  const reachedRoot = writeTarget(root);
  const places = MARKED_DIRECTORIES.map((place) => {
    const at = join(root, ...place.dir);
    return { ...place, at, reached: writeTarget(at) };
  });
  const files = [...MARKED_NAMES, ...MARKED_ROOT_NAMES].map(([name, what]) => {
    const at = join(root, name);
    return { what, at, reached: writeTarget(at) };
  });
  let hooks: string | null = null;
  // Why git did not say where it runs the hooks from: every target may then be a hook, and asks.
  let hooksUnknown: string | null = null;
  try {
    hooks = (await context.hooksDirectory?.(root, signal)) ?? null;
  } catch (error) {
    if (!(error instanceof GitRefusedError)) throw error;
    hooksUnknown = error.message;
  }
  const reachedHooks = hooks === null ? null : writeTarget(hooks);
  // Husky 9 sets the hooks path to .husky/_, whose scripts run the hooks written one level up, in
  // .husky itself, wherever in the project it is.
  const huskyHooks =
    hooks !== null && basename(hooks) === '_' && foldName(basename(dirname(hooks))) === '.husky'
      ? dirname(hooks)
      : null;
  const reachedHusky = huskyHooks === null ? null : writeTarget(huskyHooks);
  return {
    byName: (path, target) => markedBelow(root, path) ?? markedBelow(reachedRoot, target),
    throughPlace: (target) => {
      for (const place of places) {
        const below = namesBelow(place.reached, target);
        if (below !== null && (place.holds?.(below, foldedName) ?? true)) {
          return `${place.what}, reached through ${place.at}`;
        }
      }
      const file = files.find(({ reached }) => foldName(reached) === foldName(target));
      return file === undefined ? undefined : `${file.what}, reached through ${file.at}`;
    },
    asHook: (target) => {
      if (hooksUnknown !== null) {
        return `possibly a git hook: git did not read ${named} (${hooksUnknown}), so where it runs the hooks from is not known`;
      }
      if (reachedHooks !== null && namesBelow(reachedHooks, target) !== null) {
        return `a git hook, in ${hooks}, where git runs them from`;
      }
      return reachedHusky !== null && namesBelow(reachedHusky, target) !== null
        ? `a git hook, in ${huskyHooks}, which husky runs from ${hooks}`
        : undefined;
    },
  };
};

// The directories between `root` and `path`, both excluded, that git takes for the root of a
// repository of their own: those holding a .git, a directory or, for a submodule or a worktree, a
// file. The nearest comes first.
const repositoriesAbove = (root: string, path: string): string[] => {
  const found: string[] = [];
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    const below = namesBelow(root, dir);
    if (below === null || below.length === 0) break;
    if (existsSync(join(dir, '.git'))) found.push(dir);
  }
  return found;
};

// The files among a call's targets that run, or steer the next coding agent, without anyone
// invoking them, with what each is. `paths` are the files as the call names them, absolute, and
// `targets` the same files as the write reaches them. A file is marked by its name in the project,
// as named or as reached, by where a link at a marked place of the project's root leads, as with
// `.husky -> tools/hooks`, and by the directory git runs the hooks from. A repository of its own
// inside the project, as a submodule or a clone, marks the files below it the same way: its own
// hooks, workflows and agent settings run when it is worked on.
export const markedTargets = async (
  paths: readonly string[],
  targets: readonly string[],
  context: MarkingContext,
  signal: AbortSignal,
): Promise<Map<string, string>> => {
  const { root, writeTarget } = context;
  const reachedRoot = writeTarget(root);
  const project = await repositoryMarks(root, "the project's repository", context, signal);
  const nested = new Map<string, RepositoryMarks>();
  const repositoriesOf = targets.map((target, index) => [
    ...new Set([
      ...repositoriesAbove(root, paths[index] ?? target),
      ...repositoriesAbove(reachedRoot, target),
    ]),
  ]);
  for (const dir of new Set(repositoriesOf.flat())) {
    nested.set(dir, await repositoryMarks(dir, `the repository at ${dir}`, context, signal));
  }
  const marked = new Map<string, string>();
  targets.forEach((target, index) => {
    const path = paths[index] ?? target;
    const repositories = [
      project,
      ...(repositoriesOf[index] ?? []).flatMap((dir) => nested.get(dir) ?? []),
    ];
    const first = (mark: (repository: RepositoryMarks) => string | undefined) => {
      for (const repository of repositories) {
        const what = mark(repository);
        if (what !== undefined) return what;
      }
      return undefined;
    };
    const what =
      first((repository) => repository.byName(path, target)) ??
      first((repository) => repository.throughPlace(target)) ??
      first((repository) => repository.asHook(target));
    if (what !== undefined) marked.set(target, what);
  });
  return marked;
};
