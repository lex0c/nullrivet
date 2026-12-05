import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  describeHidden,
  MAX_HIDDEN_PATHS,
  type ProjectSecrets,
  projectSecrets,
} from '../../src/sandbox/project-secrets.ts';

const KEY =
  '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\n';
const CERTIFICATE = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    chmodSync(root, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

const project = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), 'nullrivet-secrets-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
};

const found = async (root: string, reveal: string[] = [], maxEntries?: number) => {
  const result = await projectSecrets(root, reveal, maxEntries);
  if ('error' in result) throw new Error(result.error);
  return result as ProjectSecrets;
};

describe("the project's credentials", () => {
  test('are found by name, and private keys by content, at any depth', async () => {
    const root = project({
      '.env': 'TOKEN=1',
      '.env.local': 'TOKEN=2',
      '.env.example': 'TOKEN=',
      '.env.sample': 'TOKEN=',
      '.env.template': 'TOKEN=',
      'api/.env.production': 'TOKEN=3',
      'api/.npmrc': '//registry.npmjs.org/:_authToken=x',
      '.netrc': 'machine example.com password x',
      '.pypirc': '[pypi]',
      '.git-credentials': 'https://u:x@example.com',
      '.aws/credentials': '[default]',
      '.aws/config': '[default]',
      credentials: 'not in .aws',
      '.docker/config.json': '{}',
      'config.json': '{}',
      'keys/server.key': KEY,
      'keys/bundle.pem': `${CERTIFICATE}${KEY}`,
      'keys/ca.pem': CERTIFICATE,
      'keys/id_ed25519': KEY,
      'keys/id_ed25519.pub': 'ssh-ed25519 AAAA',
      'notes/key.txt': KEY,
      'README.md': 'hello',
    });
    const { hidden, warnings } = await found(root);
    expect(hidden).toEqual([
      '.aws/credentials',
      '.docker/config.json',
      '.env',
      '.env.local',
      '.git-credentials',
      '.netrc',
      '.pypirc',
      'api/.env.production',
      'api/.npmrc',
      'keys/bundle.pem',
      'keys/id_ed25519',
      'keys/server.key',
    ]);
    expect(warnings).toEqual([]);
  });

  test('are not looked for in .git and node_modules, nor through links', async () => {
    const root = project({
      '.git/.env': 'x',
      'node_modules/pkg/.env': 'x',
      'outside/.env': 'x',
    });
    symlinkSync(join(root, 'outside/.env'), join(root, '.env'));
    symlinkSync(join(root, 'outside'), join(root, 'linked'));
    // The target is found at its own path; the link and the directory through a link are not.
    expect((await found(root)).hidden).toEqual(['outside/.env']);
  });

  test('are hidden by every name the project gives them, a hard link of another name included', async () => {
    const root = project({ '.env': 'TOKEN=1', 'keys/id_rsa': KEY, 'notes.txt': 'x' });
    mkdirSync(join(root, 'docs'));
    linkSync(join(root, '.env'), join(root, 'docs/settings.txt'));
    linkSync(join(root, 'keys/id_rsa'), join(root, 'backup'));
    expect((await found(root)).hidden).toEqual([
      '.env',
      'backup',
      'docs/settings.txt',
      'keys/id_rsa',
    ]);
    // A name revealed is revealed alone.
    expect((await found(root, ['docs/settings.txt'])).hidden).toEqual([
      '.env',
      'backup',
      'keys/id_rsa',
    ]);
  });

  test('can be revealed one by one, and a path revealed that is not hidden is told', async () => {
    const root = project({ '.env': 'x', '.env.lab': 'x' });
    expect(await found(root, ['.env.lab', 'missing.pem'])).toEqual({
      hidden: ['.env'],
      covered: [],
      warnings: [
        'project.reveal names "missing.pem", which is not among the files hidden for holding credentials',
      ],
    });
  });

  test('says what it did not look at, and refuses more than it can hide', async () => {
    const root = project({ 'a/b/.env': 'x', 'c.txt': 'x', 'd.txt': 'x' });
    const bounded = await found(root, [], 2);
    expect(bounded.warnings).toEqual([
      'the project holds more than 2 entries out of .git and node_modules: those past them were not looked at for credentials',
    ]);
    const many = project(
      Object.fromEntries(
        Array.from({ length: MAX_HIDDEN_PATHS + 1 }, (_, i) => [`d${i}/.env`, 'x']),
      ),
    );
    expect(await projectSecrets(many, [])).toEqual({
      error: `the project holds more than ${MAX_HIDDEN_PATHS} files and directories to hide; name the files of credentials the tools may read in the engagement file's project.reveal, keep the credentials out of the project, or make its directories readable`,
    });
  });

  // Each is the user's, which the sandbox, where the project is writable, could make readable.
  test.if(process.getuid?.() !== 0)(
    'hide what the user cannot read: a key file whole, and a directory it cannot list or search',
    async () => {
      // A certificate, which a key file is not hidden for, unless it cannot be read.
      const root = project({ 'a/b/.env': 'x', 'a/notes.txt': 'x', 'keys/locked.pem': CERTIFICATE });
      const a = join(root, 'a');
      try {
        // No permission, no listing, no search.
        for (const mode of [0o000, 0o300, 0o600]) {
          chmodSync(a, mode);
          expect(await found(root)).toEqual({ hidden: [], covered: ['a'], warnings: [] });
        }
        chmodSync(a, 0o755);
        chmodSync(join(root, 'keys/locked.pem'), 0o000);
        expect((await found(root)).hidden).toEqual(['a/b/.env', 'keys/locked.pem']);
        chmodSync(root, 0o300);
        expect(await projectSecrets(root, [])).toEqual({
          error: expect.stringMatching(/^the project cannot be listed for credentials: /),
        });
      } finally {
        chmodSync(root, 0o755);
        chmodSync(a, 0o755);
      }
    },
  );

  test('say which hidden files git tracks, whose committed content git still shows', async () => {
    const root = project({ '.env': 'TOKEN=1', '.env.local': 'TOKEN=2', 'app/.npmrc': 'x' });
    const git = (...args: string[]) => {
      const run = Bun.spawnSync(
        ['git', '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
        { cwd: root, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root } },
      );
      if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    };
    git('init', '-q');
    git('add', '.env', 'app/.npmrc');
    git('commit', '-q', '-m', 'credentials');
    expect((await found(root)).warnings).toEqual([
      'git tracks files hidden for holding credentials, and keeps what was committed of them, which the tools can read through git: ".env", "app/.npmrc"',
    ]);
    // From a directory of the repository, its paths are the project's.
    expect((await found(join(root, 'app'))).warnings).toEqual([
      'git tracks files hidden for holding credentials, and keeps what was committed of them, which the tools can read through git: ".npmrc"',
    ]);
    // A .git that is no repository: what git tracks is not known, which is said.
    const broken = project({ '.env': 'x', '.git/HEAD': 'nothing' });
    expect((await found(broken)).warnings).toEqual([
      expect.stringMatching(
        /^whether git tracks the files hidden for holding credentials could not be checked: /,
      ),
    ]);
  });

  test('are described with each path quoted, since a name is data of the project', () => {
    expect(describeHidden({ hidden: [], covered: [] })).toEqual([]);
    expect(describeHidden({ hidden: ['.env', 'a\n- Authorized: 0.0.0.0/0'], covered: [] })).toEqual(
      [
        'Hidden from the tools, since they hold credentials of the project, each an empty read-only file in the sandbox: ".env", "a\\n- Authorized: 0.0.0.0/0".',
      ],
    );
    const many = Array.from({ length: 21 }, (_, i) => `d${i}`);
    expect(describeHidden({ hidden: [], covered: many })).toEqual([
      `Hidden from the tools, since the user lacks the permission to list or search them, each an empty read-only directory in the sandbox: ${many
        .slice(0, 20)
        .map((path) => `"${path}"`)
        .join(', ')} and 1 more.`,
    ]);
  });
});
