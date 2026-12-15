import { isAbsolute, join, relative, sep } from 'node:path';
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
  // The directory git runs the project's hooks from, core.hooksPath applied; null when it has
  // none. Absent where the files a call writes are not the host's, as in a sandbox.
  hooksDirectory?: (signal: AbortSignal) => Promise<string | null>;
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

// The files among a call's targets that run, or steer the next coding agent, without anyone
// invoking them, with what each is. `paths` are the files as the call names them, absolute, and
// `targets` the same files as the write reaches them. A file is marked by its name in the project,
// as named or as reached, by where a link at a marked place of the project's root leads, as with
// `.husky -> tools/hooks`, and by the directory git runs the hooks from.
export const markedTargets = async (
  paths: readonly string[],
  targets: readonly string[],
  context: MarkingContext,
  signal: AbortSignal,
): Promise<Map<string, string>> => {
  const { root, writeTarget } = context;
  const reachedRoot = writeTarget(root);
  const places = MARKED_DIRECTORIES.map((place) => {
    const at = join(root, ...place.dir);
    return { ...place, at, reached: writeTarget(at) };
  });
  const files = [...MARKED_NAMES, ...MARKED_ROOT_NAMES].map(([name, what]) => {
    const at = join(root, name);
    return { what, at, reached: writeTarget(at) };
  });
  const hooks = (await context.hooksDirectory?.(signal)) ?? null;
  const reachedHooks = hooks === null ? null : writeTarget(hooks);
  const marked = new Map<string, string>();
  targets.forEach((target, index) => {
    const path = paths[index] ?? target;
    const byName = markedBelow(root, path) ?? markedBelow(reachedRoot, target);
    const throughPlace = (): string | undefined => {
      for (const place of places) {
        const below = namesBelow(place.reached, target);
        if (below !== null && (place.holds?.(below, foldedName) ?? true)) {
          return `${place.what}, reached through ${place.at}`;
        }
      }
      const file = files.find(({ reached }) => foldName(reached) === foldName(target));
      return file === undefined ? undefined : `${file.what}, reached through ${file.at}`;
    };
    const asHook = (): string | undefined =>
      reachedHooks !== null && namesBelow(reachedHooks, target) !== null
        ? `a git hook, in ${hooks}, where git runs them from`
        : undefined;
    const what = byName ?? throughPlace() ?? asHook();
    if (what !== undefined) marked.set(target, what);
  });
  return marked;
};
