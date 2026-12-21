import { isAbsolute, relative, resolve } from 'node:path';

// The commit of the tree the CLI and the graders come from, marked when the tree differs from it: a
// result is reproduced from that tree, not from the commit alone. The runner reads it before each
// run, as the tree may change between two of them. Results files are data, not code: the one given,
// if any, and any other *.jsonl do not count. 'unknown' when git cannot tell.
export const commitOf = (results: string | undefined): string => {
  const git = (...args: string[]): string | null => {
    try {
      const done = Bun.spawnSync(['git', ...args], { cwd: import.meta.dir });
      return done.success ? done.stdout.toString().trim() : null;
    } catch {
      return null;
    }
  };
  const head = git('rev-parse', '--verify', 'HEAD');
  const top = git('rev-parse', '--show-toplevel');
  if (head === null || top === null) return 'unknown';
  const inTree = results === undefined ? undefined : relative(top, resolve(results));
  const excluded =
    inTree === undefined || inTree.startsWith('..') || isAbsolute(inTree)
      ? []
      : [`:(top,literal,exclude)${inTree}`];
  const status = git(
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '--',
    ':/',
    ':(top,glob,exclude)**/*.jsonl',
    ...excluded,
  );
  if (status === null) return 'unknown';
  return status === '' ? head : `${head}-dirty`;
};
