import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type MarkingContext, markedTargets } from '../../src/agent/marked-targets.ts';
import { writtenPath } from '../../src/tools/atomic-write.ts';
import { GitRefusedError, hooksDirectory } from '../../src/tools/git.ts';

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-marked-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const signal = new AbortController().signal;

const host = (hooks: string | null = null): MarkingContext => ({
  root,
  writeTarget: writtenPath,
  hooksDirectory: async () => hooks,
});

// The marks of single-file calls, one per path, each named relative to the project.
const marks = (
  paths: string[],
  context: MarkingContext = host(),
): Promise<(string | undefined)[]> =>
  Promise.all(
    paths.map(async (path) => {
      const named = join(root, path);
      const target = context.writeTarget(named);
      return (await markedTargets([named], [target], context, signal)).get(target);
    }),
  );

describe('markedTargets', () => {
  test('marks the files of the list by their names in the project, and no other', async () => {
    expect(
      await marks(['.husky/pre-commit', 'lefthook.yml', 'src/AGENTS.md', 'src/a.ts', 'README.md']),
    ).toEqual([
      'a git hook',
      'the configuration of git hooks, which run what it names at each commit',
      'instructions for coding agents',
      undefined,
      undefined,
    ]);
  });

  test('compares names as a case-insensitive filesystem would', async () => {
    const [claude, husky] = await marks(['.Claude/settings.json', '.HUSKY/pre-commit']);
    expect(claude).toContain('can run commands');
    expect(husky).toBe('a git hook');
  });

  test('marks a file reached through a link at a marked place, named either way', async () => {
    mkdirSync(join(root, 'tools', 'hooks'), { recursive: true });
    symlinkSync('tools/hooks', join(root, '.husky'));
    mkdirSync(join(root, 'config'));
    writeFileSync(join(root, 'config', 'env.sh'), 'export A=1\n');
    symlinkSync('config/env.sh', join(root, '.envrc'));
    const [throughLink, direct, envrc, other] = await marks([
      '.husky/pre-commit',
      'tools/hooks/pre-commit',
      'config/env.sh',
      'tools/build.sh',
    ]);
    expect(throughLink).toBe('a git hook');
    expect(direct).toBe(`a git hook, reached through ${join(root, '.husky')}`);
    expect(envrc).toBe(
      `runs when a shell enters its directory, reached through ${join(root, '.envrc')}`,
    );
    expect(other).toBeUndefined();
  });

  test('marks the files of the directory git runs the hooks from', async () => {
    const hooks = join(root, 'scripts', 'hooks');
    expect(await marks(['scripts/hooks/pre-commit', 'scripts/build.sh'], host(hooks))).toEqual([
      `a git hook, in ${hooks}, where git runs them from`,
      undefined,
    ]);
    // A hooks path at the project's root makes every file of the project one.
    expect((await marks(['src/a.ts'], host(root)))[0]).toContain('a git hook');
  });

  test('marks the hooks husky 9 runs from beside its hooks path, wherever .husky is', async () => {
    const stubs = join(root, 'packages', 'web', '.husky', '_');
    expect(
      await marks(
        ['packages/web/.husky/pre-commit', 'packages/web/.husky/_/h', 'packages/web/src/a.ts'],
        host(stubs),
      ),
    ).toEqual([
      `a git hook, in ${join(root, 'packages', 'web', '.husky')}, which husky runs from ${stubs}`,
      `a git hook, in ${stubs}, where git runs them from`,
      undefined,
    ]);
    // Only a directory named _ inside .husky.
    expect(
      (await marks(['packages/web/hooks/a'], host(join(root, 'packages', 'web', 'hooks', '_'))))[0],
    ).toBeUndefined();
  });

  test('marks every target when git refuses the repository, and lets other failures through', async () => {
    const refused: MarkingContext = {
      root,
      writeTarget: writtenPath,
      hooksDirectory: async () => {
        throw new GitRefusedError("fatal: detected dubious ownership in repository at '/x'");
      },
    };
    expect(await marks(['src/a.ts'], refused)).toEqual([
      "possibly a git hook: git did not read the project's repository (fatal: detected dubious ownership in repository at '/x'), so where it runs the hooks from is not known",
    ]);
    const late: MarkingContext = {
      ...refused,
      hooksDirectory: async () => {
        throw new Error('git did not answer in time');
      },
    };
    await expect(marks(['src/a.ts'], late)).rejects.toThrow('git did not answer in time');
  });

  test('marks the files a repository nested in the project runs, as its own root does', async () => {
    mkdirSync(join(root, 'vendor', 'lib', '.git'), { recursive: true });
    // A submodule's checkout holds a .git file.
    mkdirSync(join(root, 'modules', 'ui'), { recursive: true });
    writeFileSync(join(root, 'modules', 'ui', '.git'), 'gitdir: ../../.git/modules/ui\n');
    mkdirSync(join(root, 'plain', 'lib'), { recursive: true });
    expect(
      await marks([
        'vendor/lib/.husky/pre-commit',
        'vendor/lib/.github/workflows/ci.yml',
        'vendor/lib/lefthook.yml',
        'vendor/lib/src/.claude/settings.json',
        'modules/ui/.vscode/tasks.json',
        'plain/lib/.husky/pre-commit',
        'vendor/.husky/pre-commit',
      ]),
    ).toEqual([
      'a git hook',
      'a CI workflow',
      'the configuration of git hooks, which run what it names at each commit',
      undefined,
      expect.stringContaining('when the folder opens'),
      undefined,
      undefined,
    ]);
  });

  test('asks git for the hooks of a nested repository, and marks every file below one it refuses', async () => {
    const nested = join(root, 'vendor', 'lib');
    mkdirSync(join(nested, '.git'), { recursive: true });
    const asked: string[] = [];
    const hooksOf = (refused: boolean): MarkingContext => ({
      root,
      writeTarget: writtenPath,
      hooksDirectory: async (directory) => {
        asked.push(directory);
        if (directory !== nested) return null;
        if (refused) throw new GitRefusedError('fatal: bad config line 1');
        return join(nested, 'scripts', 'hooks');
      },
    });
    expect(
      await marks(['vendor/lib/scripts/hooks/pre-push', 'vendor/lib/src/a.ts'], hooksOf(false)),
    ).toEqual([
      `a git hook, in ${join(nested, 'scripts', 'hooks')}, where git runs them from`,
      undefined,
    ]);
    // Once for each call: the project's repository, then the nested one.
    expect(asked.sort()).toEqual([root, root, nested, nested]);
    expect(await marks(['vendor/lib/src/a.ts', 'src/a.ts'], hooksOf(true))).toEqual([
      `possibly a git hook: git did not read the repository at ${nested} (fatal: bad config line 1), so where it runs the hooks from is not known`,
      undefined,
    ]);
  });

  test("marks the hooks directory a nested repository's configuration names, read by git", async () => {
    const git = (cwd: string, ...args: string[]) => {
      const run = Bun.spawnSync(['git', ...args], {
        cwd,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
      });
      if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    };
    const nested = join(root, 'vendor', 'lib');
    mkdirSync(nested, { recursive: true });
    git(root, 'init', '-q');
    git(nested, 'init', '-q');
    git(nested, 'config', 'core.hooksPath', 'tools/hooks');
    const context: MarkingContext = { root, writeTarget: writtenPath, hooksDirectory };
    expect(await marks(['vendor/lib/tools/hooks/pre-commit', 'tools/hooks/x'], context)).toEqual([
      `a git hook, in ${join(nested, 'tools', 'hooks')}, where git runs them from`,
      undefined,
    ]);
  });

  test('in a sandbox, where links are not followed, marks by the names as given', async () => {
    mkdirSync(join(root, 'tools', 'hooks'), { recursive: true });
    symlinkSync('tools/hooks', join(root, '.husky'));
    const sandbox: MarkingContext = { root, writeTarget: (path) => path };
    expect(
      await marks(['.github/workflows/ci.yml', '.husky/pre-commit', 'src/a.ts'], sandbox),
    ).toEqual(['a CI workflow', 'a git hook', undefined]);
  });
});
