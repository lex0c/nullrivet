import { isAbsolute, relative, resolve } from 'node:path';

// The commit of the tree the CLI and the graders come from, marked when the tree differs from it: a
// result is reproduced from that tree, not from the commit alone. The runner reads it before each
// run, as the tree may change between two of them. The files of an evaluation are data, not code:
// those given, such as its results, any *.jsonl, as its events, and any *.plan.json, as its plan,
// do not count, so that an evaluation that writes them inside the tree still runs from its commit,
// and a grading again, which is given no plan, reads that tree as its commit too. 'unknown' when
// git cannot tell. `dir` is where git is asked, by default the tree of the evaluation tooling.
export const commitOf = (
  data: readonly (string | undefined)[],
  dir: string = import.meta.dir,
): string => {
  const git = (...args: string[]): string | null => {
    try {
      const done = Bun.spawnSync(['git', ...args], { cwd: dir });
      return done.success ? done.stdout.toString().trim() : null;
    } catch {
      return null;
    }
  };
  const head = git('rev-parse', '--verify', 'HEAD');
  const top = git('rev-parse', '--show-toplevel');
  if (head === null || top === null) return 'unknown';
  const excluded = data.flatMap((file) => {
    if (file === undefined) return [];
    const inTree = relative(top, resolve(file));
    return inTree.startsWith('..') || isAbsolute(inTree) ? [] : [`:(top,literal,exclude)${inTree}`];
  });
  const status = git(
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '--',
    ':/',
    ':(top,glob,exclude)**/*.jsonl',
    ':(top,glob,exclude)**/*.plan.json',
    ...excluded,
  );
  if (status === null) return 'unknown';
  return status === '' ? head : `${head}-dirty`;
};
