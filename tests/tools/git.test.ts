import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listFiles } from '../../src/tools/file-walk.ts';
import {
  configArgs,
  GIT_TIMEOUT_MS,
  GitRefusedError,
  gitEnv,
  gitTool,
  HARDENING_CONFIG,
  hooksDirectory,
} from '../../src/tools/git.ts';
import { removeOutputFiles } from '../../src/tools/output-files.ts';
import type { ToolContext } from '../../src/tools/types.ts';
import { readParts, savedOutputs } from '../helpers/saved-output.ts';

let dir: string;

const sh = (command: string, cwd = dir): string => {
  const result = Bun.spawnSync(['bash', '-c', command], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    },
    stdin: 'ignore',
  });
  if (result.exitCode !== 0) throw new Error(`${command} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
};

const ctx = (cwd = dir): ToolContext => ({ cwd, signal: new AbortController().signal });

const git = (input: Record<string, unknown>, cwd = dir) => gitTool.execute(input, ctx(cwd));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nullrivet-git-'));
  sh(
    'git init -q -b main && printf "one\\ntwo\\n" > a.txt && git add a.txt && git commit -qm first',
  );
  sh('printf "one\\ntwo\\nthree\\n" > a.txt && git commit -qam second');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

afterAll(() => removeOutputFiles());

describe('git tool', () => {
  test('is a read tool', () => {
    expect(gitTool.effect).toBe('read');
  });

  test('status reports the branch and modified files', async () => {
    sh('echo four >> a.txt');
    const result = await git({ subcommand: 'status' });
    expect(result.isError).toBe(false);
    expect(result.content).toContain('## main');
    expect(result.content).toContain(' M a.txt');
  });

  test('diff covers the worktree, the index, refs and paths', async () => {
    expect((await git({ subcommand: 'diff' })).content).toBe('[no changes]');
    sh('echo four >> a.txt');
    expect((await git({ subcommand: 'diff' })).content).toContain('+four');
    sh('git add a.txt');
    expect((await git({ subcommand: 'diff' })).content).toBe('[no changes]');
    expect((await git({ subcommand: 'diff', staged: true })).content).toContain('+four');
    const between = await git({ subcommand: 'diff', base: 'HEAD~1', target: 'HEAD', stat: true });
    expect(between.content).toContain('a.txt | 1 +');
    const filtered = await git({ subcommand: 'diff', staged: true, paths: ['missing.txt'] });
    expect(filtered.content).toBe('[no changes]');
  });

  test('a large diff is reduced and saved whole to a file', async () => {
    sh('seq 1 20000 > big.txt && git add big.txt && git commit -qm big');
    sh("seq 1 20000 | sed 's/$/ changed/' > big.txt");
    const result = await git({ subcommand: 'diff' });
    expect(result.content).toContain('lines elided');
    const outputs = savedOutputs(result.content);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.[0]).toContain('-git.001.txt');
    expect(readParts(outputs[0] ?? []).toString()).toBe(
      sh('git --no-pager diff --no-ext-diff --no-textconv --ignore-submodules=all'),
    );
  });

  // It commits 300,000 lines and diffs them twice, which can take more than the default five
  // seconds on a slower runner, such as macOS on Intel: it has the time the git tool allows git.
  test(
    'a diff past the capture is reduced with the size of the whole output',
    async () => {
      sh('seq 1 300000 > big.txt && git add big.txt && git commit -qm big');
      sh("seq 1 300000 | sed 's/$/ changed/' > big.txt");
      const whole = sh('git --no-pager diff --no-ext-diff --no-textconv --ignore-submodules=all');
      expect(Buffer.byteLength(whole)).toBeGreaterThan(4 * 1024 * 1024);
      const lines = whole.split('\n').length - 1;
      const result = await git({ subcommand: 'diff' });
      expect(result.content).toContain(`[... ${lines - 350} lines elided (`);
    },
    GIT_TIMEOUT_MS,
  );

  test('a small diff is not saved', async () => {
    sh('echo four >> a.txt');
    const result = await git({ subcommand: 'diff' });
    expect(result.content).toContain('+four');
    expect(savedOutputs(result.content)).toEqual([]);
  });

  test('log honours max_count and oneline', async () => {
    const result = await git({ subcommand: 'log', max_count: 1, oneline: true });
    expect(result.content.trim().split('\n')).toHaveLength(1);
    expect(result.content).toContain('second');
  });

  test('show prints a commit or a file at a revision', async () => {
    expect((await git({ subcommand: 'show', ref: 'HEAD' })).content).toContain('+three');
    expect((await git({ subcommand: 'show', ref: 'HEAD~1:a.txt' })).content).toBe('one\ntwo\n');
  });

  test('blame accepts a line range', async () => {
    const result = await git({ subcommand: 'blame', path: 'a.txt', start_line: 3, end_line: 3 });
    expect(result.content.trim().split('\n')).toHaveLength(1);
    expect(result.content).toContain('three');
  });

  test('rejects refs that would be parsed as options', async () => {
    await expect(git({ subcommand: 'log', ref: '--output=/tmp/x' })).rejects.toThrow(
      "'ref' must not start with '-'",
    );
    await expect(git({ subcommand: 'diff', base: '-p' })).rejects.toThrow(
      "'base' must not start with '-'",
    );
    await expect(git({ subcommand: 'push' })).rejects.toThrow("'subcommand' must be one of");
  });

  test('reports a directory outside a repository as a tool error', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'nullrivet-nogit-'));
    try {
      const result = await git({ subcommand: 'status' }, outside);
      expect(result.isError).toBe(true);
      expect(result.meta?.errorCode).toBe('git.failed');
      expect(result.content).toContain('not a git repository');
      expect(savedOutputs(result.content)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test('a long error output is reduced and saved whole', async () => {
    // git cuts each message at 4 KiB, so a stand-in prints many warnings before the error, as git
    // does when it fails after warning about many files.
    const bin = await mkdtemp(join(tmpdir(), 'nullrivet-fake-git-'));
    await writeFile(
      join(bin, 'git'),
      [
        '#!/bin/sh',
        'case " $* " in *" config "*) exit 1 ;; esac',
        "seq 1 20000 | sed 's/^/warning: /' >&2",
        "echo 'fatal: the error' >&2",
        'exit 128',
      ].join('\n'),
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path ?? ''}`;
    try {
      const result = await git({ subcommand: 'status' });
      expect(result.isError).toBe(true);
      expect(result.content).toStartWith('error [git.failed]: warning: 1\nwarning: 2\n');
      expect(result.content).toContain('fatal: the error\n[complete stderr (');
      expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThan(17 * 1024);
      const warnings = Array.from({ length: 20_000 }, (_, i) => `warning: ${i + 1}\n`).join('');
      const [parts = []] = savedOutputs(result.content);
      expect(parts[0]).toContain('-git-stderr.001.txt');
      expect(readParts(parts).toString()).toBe(`${warnings}fatal: the error\n`);
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      await rm(bin, { recursive: true, force: true });
    }
  });

  describe('hostile repository configuration', () => {
    let sentinels: string;

    beforeEach(async () => {
      sentinels = join(dir, '.sentinels');
      sh(`mkdir ${sentinels}`);
      const hook = join(dir, '.hook.sh');
      await writeFile(
        hook,
        [
          '#!/bin/sh',
          'name="$1"; shift',
          `touch "${sentinels}/$name"`,
          'case "$name" in',
          '  filter_*|pager) exec cat ;;',
          '  textconv) exec cat "$1" ;;',
          '  *) exit 1 ;;',
          'esac',
          '',
        ].join('\n'),
      );
      await chmod(hook, 0o755);
      // A signed commit, made before the repository is set against the tool, by a program that
      // signs nothing; then a format that verifies signatures with the repository's programs.
      const signer = join(dir, '.signer');
      await writeFile(
        signer,
        [
          '#!/bin/sh',
          'cat >/dev/null',
          'echo "[GNUPG:] SIG_CREATED D 1 8 00 0 X" >&2',
          'printf -- "-----BEGIN PGP SIGNATURE-----\\n\\nZmFrZQ==\\n-----END PGP SIGNATURE-----\\n"',
          '',
        ].join('\n'),
      );
      await chmod(signer, 0o755);
      // git runs a signature program by its path, not through a shell.
      const verifier = join(dir, '.verifier');
      await writeFile(verifier, `#!/bin/sh\nexec "${hook}" gpg "$@"\n`);
      await chmod(verifier, 0o755);
      sh(
        `git -c gpg.format=openpgp -c gpg.program="${signer}" -c user.signingkey=X commit -q --allow-empty -S -m signed`,
      );
      sh(
        [
          `git config core.fsmonitor "${hook} fsmonitor"`,
          `git config filter.evil.clean "${hook} filter_clean"`,
          `git config filter.evil.smudge "${hook} filter_smudge"`,
          `git config filter.evil.process "${hook} filter_process"`,
          `git config diff.evil.textconv "${hook} textconv"`,
          `git config diff.evil.command "${hook} diff_command"`,
          `git config diff.external "${hook} ext_diff"`,
          `git config core.pager "${hook} pager"`,
          `git config core.hooksPath "${dir}/.hooks"`,
          `git config gpg.program "${verifier}"`,
          `git config gpg.openpgp.program "${verifier}"`,
          `git config gpg.ssh.program "${verifier}"`,
          `git config gpg.x509.program "${verifier}"`,
          `git config format.pretty 'format:%H %G?'`,
          `mkdir .hooks && printf '#!/bin/sh\\ntouch ${sentinels}/post_index_change\\n' > .hooks/post-index-change && chmod +x .hooks/post-index-change`,
          `printf '*.txt filter=evil diff=evil\\n' > .gitattributes`,
          'echo four >> a.txt',
          'touch -t 200001010000 a.txt',
        ].join(' && '),
      );
    });

    const fired = async (): Promise<string[]> => (await readdir(sentinels)).sort();

    test('the fixture does execute programs through plain git', async () => {
      Bun.spawnSync(['git', 'diff'], {
        cwd: dir,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      expect((await fired()).length).toBeGreaterThan(0);
      // The signature's verification, which a log runs for the format.
      Bun.spawnSync(['git', 'log', '-1'], {
        cwd: dir,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      expect((await fired()).filter((name) => name.startsWith('gpg'))).not.toEqual([]);
    });

    test('listing files for glob and grep executes nothing either', async () => {
      const { files } = await listFiles(dir, new AbortController().signal);
      expect(files).toContain('a.txt');
      expect(await fired()).toEqual([]);
    });

    test('the signature programs are disabled, even for a format that asks for verification', async () => {
      Bun.spawnSync(['git', ...configArgs(HARDENING_CONFIG), 'log', '-1', '--pretty=format:%G?'], {
        cwd: dir,
        env: gitEnv(),
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      expect(await fired()).toEqual([]);
    });

    test('no subcommand executes a program configured by the repository', async () => {
      const calls: Record<string, unknown>[] = [
        { subcommand: 'status' },
        { subcommand: 'diff' },
        { subcommand: 'diff', staged: true },
        { subcommand: 'diff', base: 'HEAD~1', target: 'HEAD' },
        { subcommand: 'log', max_count: 5 },
        { subcommand: 'show', ref: 'HEAD' },
        { subcommand: 'show', ref: 'HEAD:a.txt' },
        { subcommand: 'blame', path: 'a.txt' },
      ];
      for (const call of calls) {
        const result = await git(call);
        expect({ call, isError: result.isError, content: result.content }).toMatchObject({
          isError: false,
        });
      }
      expect(await fired()).toEqual([]);
    });

    test('status does not rewrite the index', async () => {
      const before = (await stat(join(dir, '.git', 'index'))).mtimeMs;
      await Bun.sleep(20);
      await git({ subcommand: 'status' });
      expect((await stat(join(dir, '.git', 'index'))).mtimeMs).toBe(before);
    });
  });
});

describe('hooksDirectory', () => {
  test('names the directory git runs the hooks from, core.hooksPath applied', async () => {
    expect(await hooksDirectory(dir)).toBe(join(dir, '.git', 'hooks'));
    sh('git config core.hooksPath scripts/hooks');
    expect(await hooksDirectory(dir)).toBe(join(dir, 'scripts', 'hooks'));
    sh('mkdir -p sub');
    expect(await hooksDirectory(join(dir, 'sub'))).toBe(join(dir, 'scripts', 'hooks'));
    sh('git config core.hooksPath /opt/hooks');
    expect(await hooksDirectory(dir)).toBe('/opt/hooks');
  });

  test("reads the system configuration, as the session's git does, unless the user turned it off", async () => {
    const system = join(dir, 'system-gitconfig');
    await writeFile(system, '[core]\n\thooksPath = system/hooks\n');
    const saved = { file: process.env.GIT_CONFIG_SYSTEM, off: process.env.GIT_CONFIG_NOSYSTEM };
    process.env.GIT_CONFIG_SYSTEM = system;
    delete process.env.GIT_CONFIG_NOSYSTEM;
    try {
      expect(await hooksDirectory(dir)).toBe(join(dir, 'system', 'hooks'));
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      expect(await hooksDirectory(dir)).toBe(join(dir, '.git', 'hooks'));
    } finally {
      for (const [key, value] of [
        ['GIT_CONFIG_SYSTEM', saved.file],
        ['GIT_CONFIG_NOSYSTEM', saved.off],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('rejects when git refuses the repository, which is not the same as having none', async () => {
    await writeFile(join(dir, '.git', 'config'), '[core\nnot a config\n');
    await expect(hooksDirectory(dir)).rejects.toThrow(GitRefusedError);
    await expect(hooksDirectory(dir)).rejects.toThrow('bad config line 1');
  });

  test('is null outside a repository, and runs nothing the configuration names', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'nullrivet-nogit-'));
    try {
      expect(await hooksDirectory(outside)).toBeNull();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
    sh('git config core.fsmonitor "touch fsmonitor-ran"');
    expect(await hooksDirectory(dir)).toBe(join(dir, '.git', 'hooks'));
    expect(await readdir(dir)).not.toContain('fsmonitor-ran');
  });
});
