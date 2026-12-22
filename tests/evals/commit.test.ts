import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitOf } from '../../evals/commit.ts';

const git = (dir: string, ...args: string[]): string => {
  const done = Bun.spawnSync(
    ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { cwd: dir },
  );
  if (!done.success) throw new Error(`git ${args.join(' ')}: ${done.stderr.toString()}`);
  return done.stdout.toString().trim();
};

describe('the commit of an evaluation', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const repository = (): string => {
    // The real path, as git gives the top of the tree by it.
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-commit-')));
    writeFileSync(join(dir, 'code.ts'), 'export {};\n');
    git(dir, 'init', '-q');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'first');
    return git(dir, 'rev-parse', 'HEAD');
  };

  test('is that of a tree holding its plan, its results and its events', () => {
    const head = repository();
    writeFileSync(join(dir, 'eval.plan.json'), '{}\n');
    writeFileSync(join(dir, 'eval.jsonl'), '{}\n');
    mkdirSync(join(dir, 'eval-events', 'identity'), { recursive: true });
    writeFileSync(join(dir, 'eval-events', 'identity', 'ops_a.lines.1.jsonl'), '{}\n');
    // As the runner reads it, and as a grading again, which is given no plan, reads it.
    expect(commitOf([join(dir, 'eval.jsonl'), join(dir, 'eval.plan.json')], dir)).toBe(head);
    expect(commitOf([], dir)).toBe(head);
  });

  test('leaves out a results file given whatever its name, and nothing else', () => {
    const head = repository();
    const results = join(dir, 'results.txt');
    writeFileSync(results, '{}\n');
    expect(commitOf([results], dir)).toBe(head);
    expect(commitOf([], dir)).toBe(`${head}-dirty`);
  });

  test('is marked when the code changed, or another file was added', () => {
    const head = repository();
    writeFileSync(join(dir, 'eval.plan.json'), '{}\n');
    writeFileSync(join(dir, 'plan.json'), '{}\n');
    expect(commitOf([], dir)).toBe(`${head}-dirty`);
    rmSync(join(dir, 'plan.json'));
    expect(commitOf([], dir)).toBe(head);
    writeFileSync(join(dir, 'code.ts'), 'export const changed = 1;\n');
    expect(commitOf([], dir)).toBe(`${head}-dirty`);
  });

  test('of a file given that is outside the tree, or of no tree, is read as usual', () => {
    const head = repository();
    expect(commitOf([join(tmpdir(), 'elsewhere.json')], dir)).toBe(head);
    const outside = mkdtempSync(join(tmpdir(), 'nullrivet-no-tree-'));
    try {
      expect(commitOf([], outside)).toBe('unknown');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
