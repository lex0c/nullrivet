import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InvalidArgumentError } from '../../src/tools/args.ts';
import { compileGlob, listFiles } from '../../src/tools/file-walk.ts';
import { globTool } from '../../src/tools/glob.ts';
import { grepTool } from '../../src/tools/grep.ts';
import { searchFiles } from '../../src/tools/grep-search.ts';
import { abortedContext, errorCode, TempDirs, toolContext } from './fixtures.ts';

const temp = new TempDirs();
afterEach(() => temp.cleanup());

const write = (root: string, path: string, content: string | Uint8Array): void => {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
};

const sh = (command: string, cwd: string): void => {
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
};

// A repository with a tracked file, an untracked file, an ignored file, a dependency directory and
// a tracked file deleted from the working tree.
const repo = (): string => {
  const root = temp.create('search-repo');
  write(root, '.gitignore', 'dist/\nnode_modules/\n');
  write(root, 'src/app.ts', 'export const answer = 42;\n');
  write(root, 'src/gone.ts', 'removed\n');
  sh('git init -q -b main && git add . && git commit -qm init && rm src/gone.ts', root);
  write(root, 'src/new.ts', 'const fresh = "Answer";\n');
  write(root, 'dist/app.js', 'const answer = 42;\n');
  write(root, 'node_modules/lib/index.js', 'module.exports = 42;\n');
  return root;
};

const run = (tool: typeof globTool, input: Record<string, unknown>, cwd: string) =>
  tool.execute(input, toolContext(cwd));

describe('listFiles', () => {
  test('inside a repository, files ignored by git are left out', async () => {
    const root = repo();
    const { files } = await listFiles(root, new AbortController().signal);
    expect(files).toContain('src/app.ts');
    expect(files).toContain('src/new.ts');
    expect(files.some((f) => f.startsWith('dist/') || f.startsWith('node_modules/'))).toBe(false);
  });

  test('a directory ignored by git is walked instead', async () => {
    const root = repo();
    const { files } = await listFiles(join(root, 'dist'), new AbortController().signal);
    expect(files).toEqual(['app.js']);
  });

  test('submodules and nested repositories are listed too', async () => {
    const root = temp.create('search-nested');
    const lib = join(root, 'lib');
    const main = join(root, 'main');
    write(lib, 'l.txt', 'library');
    sh('git init -q -b main && git add . && git commit -qm lib', lib);
    write(main, 't.txt', 'top');
    sh(
      `git init -q -b main && git add . && git commit -qm top && git -c protocol.file.allow=always submodule add -q ${lib} vendor/lib && git commit -qm sub`,
      main,
    );
    write(main, 'tools/x/n.txt', 'nested');
    sh('git init -q -b main', join(main, 'tools/x'));
    const { files } = await listFiles(main, new AbortController().signal);
    expect(files.sort()).toEqual(['.gitmodules', 't.txt', 'tools/x/n.txt', 'vendor/lib/l.txt']);
  });

  test("a directory that git does not ignore keeps git's list, even when it is empty", async () => {
    const root = temp.create('search-only-ignored');
    write(root, '.gitignore', '*.key\n');
    write(root, 'config/prod.key', 'API_KEY=secret');
    write(root, 'src/a.ts', 'code');
    sh('git init -q -b main && git add .gitignore src && git commit -qm init', root);
    const { files } = await listFiles(join(root, 'config'), new AbortController().signal);
    expect(files).toEqual([]);
    const found = await run(grepTool, { pattern: 'API_KEY', path: 'config' }, root);
    expect(found.content).toBe('[grep: no matches in 0 files]');
  });

  test('outside a repository, hidden entries are skipped unless asked for by name', async () => {
    const root = temp.create('search-hidden');
    write(root, 'notes.txt', 'x');
    write(root, '.env', 'KEY=1');
    write(root, '.ssh/id_rsa', 'key');
    write(root, '.config/tool/settings.json', '{}');
    expect((await listFiles(root, new AbortController().signal)).files).toEqual(['notes.txt']);
    const hidden = await listFiles(join(root, '.config'), new AbortController().signal);
    expect(hidden.files).toEqual(['tool/settings.json']);
  });

  test('outside a repository, .git and node_modules are skipped', async () => {
    const root = temp.create('search-plain');
    write(root, 'a/b/c.txt', 'x');
    write(root, 'node_modules/x/index.js', 'x');
    write(root, '.git/config', 'x');
    const { files } = await listFiles(root, new AbortController().signal);
    expect(files).toEqual(['a/b/c.txt']);
  });
});

describe('compileGlob', () => {
  test('a pattern without a slash matches names at any depth', () => {
    const match = compileGlob('*.ts', 'pattern');
    expect(match('a.ts')).toBe(true);
    expect(match('src/deep/b.ts')).toBe(true);
    expect(match('src/b.js')).toBe(false);
  });

  test('a pattern with a slash matches the whole relative path', () => {
    const match = compileGlob('src/*.ts', 'pattern');
    expect(match('src/a.ts')).toBe(true);
    expect(match('src/deep/a.ts')).toBe(false);
  });

  test('a leading ./ is ignored', () => {
    expect(compileGlob('./src/*.ts', 'pattern')('src/a.ts')).toBe(true);
    expect(() => compileGlob('./', 'pattern')).toThrow(InvalidArgumentError);
  });

  test('patterns that leave the search root are refused', () => {
    expect(() => compileGlob('../*.ts', 'pattern')).toThrow(InvalidArgumentError);
    expect(() => compileGlob('/etc/*', 'pattern')).toThrow(InvalidArgumentError);
  });
});

describe('glob', () => {
  test('lists matching files relative to the working directory', async () => {
    const root = repo();
    const result = await run(globTool, { pattern: '*.ts' }, root);
    expect(result.isError).toBe(false);
    expect(result.content).toBe('src/app.ts\nsrc/new.ts');
  });

  test('searches another directory and reports when nothing matches', async () => {
    const root = repo();
    const cwd = temp.create('search-cwd');
    const result = await run(globTool, { pattern: '*.py', path: root }, cwd);
    expect(result.content).toContain('[glob: no files match "*.py"');
    const found = await run(globTool, { pattern: 'app.ts', path: root }, cwd);
    expect(found.content).toBe(join(root, 'src/app.ts'));
  });

  test('caps the result and says how many matched', async () => {
    const root = temp.create('search-many');
    for (let i = 0; i < 520; i++) write(root, `f${String(i).padStart(3, '0')}.txt`, '');
    const result = await run(globTool, { pattern: '*.txt' }, root);
    const lines = result.content.split('\n');
    expect(lines[0]).toBe('f000.txt');
    expect(result.content).toContain('showing the first 500 of 520 matching files');
  });

  test('a file as path is an error', async () => {
    const root = repo();
    const result = await run(globTool, { pattern: '*', path: 'src/app.ts' }, root);
    expect(errorCode(result)).toBe('fs.not_directory');
  });

  test('an aborted call does not list', async () => {
    const root = repo();
    const result = await globTool.execute({ pattern: '*' }, abortedContext(root));
    expect(errorCode(result)).toBe('tool.aborted');
  });
});

describe('grep', () => {
  test('returns matching lines with paths and line numbers, skipping ignored files', async () => {
    const root = repo();
    const result = await run(grepTool, { pattern: 'answer' }, root);
    expect(result.content).toBe('src/app.ts:1: export const answer = 42;');
  });

  test('ignore_case, glob and a single file', async () => {
    const root = repo();
    const both = await run(grepTool, { pattern: 'answer', ignore_case: true }, root);
    expect(both.content.split('\n')).toEqual([
      'src/app.ts:1: export const answer = 42;',
      'src/new.ts:1: const fresh = "Answer";',
    ]);
    const filtered = await run(grepTool, { pattern: 'const', glob: 'new.*' }, root);
    expect(filtered.content).toBe('src/new.ts:1: const fresh = "Answer";');
    const single = await run(grepTool, { pattern: '42', path: 'dist/app.js' }, root);
    expect(single.content).toBe('dist/app.js:1: const answer = 42;');
  });

  // A file of /proc states its size as 0: pagemap holds gigabytes.
  test.skipIf(!existsSync('/proc/self/pagemap'))(
    'skips a file that holds more than it states, without reading all of it',
    async () => {
      const single = await run(grepTool, { pattern: 'x', path: '/proc/self/pagemap' }, repo());
      expect(errorCode(single)).toBe('fs.too_large');
      const listed = await searchFiles({
        files: [{ abs: '/proc/self/pagemap', display: 'pagemap' }],
        source: 'x',
        flags: '',
      });
      expect(listed).toMatchObject({ filesSearched: 0, skipped: 1 });
    },
  );

  test('literal searches for the text as is; an invalid expression explains how', async () => {
    const root = temp.create('search-literal');
    write(root, 'a.txt', 'call(foo\nother\n');
    expect(() => grepTool.execute({ pattern: 'call(' }, toolContext(root))).toThrow(/literal/);
    const result = await run(grepTool, { pattern: 'call(', literal: true }, root);
    expect(result.content).toBe('a.txt:1: call(foo');
  });

  test('skips binary files and cuts long lines', async () => {
    const root = temp.create('search-binary');
    write(root, 'image.bin', new Uint8Array([104, 105, 0, 104, 105]));
    write(root, 'long.txt', `hi ${'z'.repeat(1_000)}\n`);
    const result = await run(grepTool, { pattern: 'hi' }, root);
    expect(result.content.startsWith('long.txt:1: hi zzz')).toBe(true);
    expect(result.content.endsWith('…')).toBe(true);
    expect(result.content).not.toContain('image.bin');
  });

  test('stops at the match limit and says so', async () => {
    const root = temp.create('search-limit');
    write(root, 'a.txt', 'hit\n'.repeat(300));
    const result = await run(grepTool, { pattern: 'hit' }, root);
    expect(result.content.split('\n').filter((l) => l.startsWith('a.txt:'))).toHaveLength(200);
    expect(result.content).toContain('more than 200 matches');
  });

  test('exactly as many matches as the limit is not reported as cut', async () => {
    const root = temp.create('search-exact');
    write(root, 'a.txt', 'hit\n'.repeat(200));
    const result = await run(grepTool, { pattern: 'hit' }, root);
    expect(result.content.split('\n')).toHaveLength(200);
    expect(result.content).not.toContain('[grep:');
  });

  test('a pattern with catastrophic backtracking can be interrupted', async () => {
    const root = temp.create('search-redos');
    write(root, 'a.txt', `${'a'.repeat(64)}b\n`);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = performance.now();
    const result = await grepTool.execute(
      { pattern: '(a+)+$' },
      { cwd: root, signal: controller.signal },
    );
    expect(errorCode(result)).toBe('tool.aborted');
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test('reports no matches and missing paths', async () => {
    const root = repo();
    const none = await run(grepTool, { pattern: 'nothing-here' }, root);
    expect(none.isError).toBe(false);
    expect(none.content).toBe('[grep: no matches in 3 files]');
    const missing = await run(grepTool, { pattern: 'x', path: 'nope' }, root);
    expect(errorCode(missing)).toBe('fs.not_found');
  });

  test('leaves out the files it is told to withhold, and names them', async () => {
    const root = temp.create('search-withheld');
    write(root, 'notes.txt', 'token=public\n');
    write(root, 'keys/server.key', 'token=secret\n');
    write(root, 'keys/deploy.key', 'token=secret\n');
    const result = await grepTool.execute(
      { pattern: 'token' },
      { ...toolContext(root), withhold: { homes: ['/nonexistent-home'] } },
    );
    expect(result.content).toBe(
      'notes.txt:1: token=public\n\n[grep: 2 file(s) holding credentials were not searched: keys/deploy.key, keys/server.key; read_file reads one once the user allows it]',
    );
    const named = await run(grepTool, { pattern: 'token' }, root);
    expect(named.content).toContain('keys/server.key:1: token=secret');
  });

  test('counts the files it withholds past the ten it names', async () => {
    const root = temp.create('search-withheld-many');
    write(root, 'notes.txt', 'token=public\n');
    for (let n = 10; n < 22; n++) write(root, `keys/k${n}.key`, 'token=secret\n');
    const result = await grepTool.execute(
      { pattern: 'token' },
      { ...toolContext(root), withhold: { homes: ['/nonexistent-home'] } },
    );
    const names = Array.from({ length: 10 }, (_, n) => `keys/k${n + 10}.key`).join(', ');
    expect(result.content).toBe(
      `notes.txt:1: token=public\n\n[grep: 12 file(s) holding credentials were not searched: ${names} and 2 more; read_file reads one once the user allows it]`,
    );
    expect(result.meta?.filesSearched).toBe(1);
  });

  test('a deleted tracked file is not an error', async () => {
    const root = repo();
    rmSync(join(root, 'src/new.ts'));
    const result = await run(grepTool, { pattern: 'removed' }, root);
    expect(result.content).toContain('no matches');
    expect(result.content).not.toContain('unreadable');
  });
});
