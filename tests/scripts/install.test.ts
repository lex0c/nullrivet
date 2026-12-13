import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The install script, run as it is published, against a curl that serves a fake release from
// disk and a gh that reports what it is told to: no download, no GitHub account.

const SCRIPT = join(import.meta.dir, '../../scripts/install.sh');
const RELEASES = 'https://github.com/lex0c/nullrivet/releases';
const SIGNER = 'lex0c/nullrivet/.github/workflows/release.yml';
const TARGET = `nullrivet-${process.platform}-${process.arch}`;

const root = mkdtempSync(join(tmpdir(), 'nullrivet-install-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const executable = (path: string, body: string): void => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};

// The programs the script runs, each linked from where this host has it, and nothing else: a gh
// installed on the host is not on the script's PATH.
const tools = join(root, 'tools');
mkdirSync(tools);
const hashTool = Bun.which('sha256sum') === null ? 'shasum' : 'sha256sum';
for (const name of [
  'uname',
  'mkdir',
  'mktemp',
  'rm',
  'awk',
  'cut',
  'grep',
  'sed',
  'chmod',
  'mv',
  'cp',
]) {
  const path = Bun.which(name);
  if (path === null) throw new Error(`the install script's tests need ${name}`);
  symlinkSync(path, join(tools, name));
}
const hashPath = Bun.which(hashTool);
if (hashPath === null) throw new Error('the install script needs sha256sum or shasum');
symlinkSync(hashPath, join(tools, hashTool));
const sysctl = Bun.which('sysctl');
if (sysctl !== null) symlinkSync(sysctl, join(tools, 'sysctl'));
const shell = Bun.which('sh');
if (shell === null) throw new Error('the install script needs sh');

const fakes = join(root, 'fakes');
mkdirSync(fakes);
executable(
  join(fakes, 'curl'),
  `printf '%s\\n' "$*" >> "$CURL_LOG"
for arg do
  [ "$previous" = --output ] && output=$arg
  previous=$arg
done
path=\${previous#${RELEASES}/}
if [ "$path" = "$previous" ] || [ ! -f "$FAKE_RELEASES/$path" ]; then
  echo "curl: (22) The requested URL returned error: 404" >&2
  exit 22
fi
cp "$FAKE_RELEASES/$path" "$output"`,
);
const ghDir = join(root, 'gh');
mkdirSync(ghDir);
executable(
  join(ghDir, 'gh'),
  `printf '%s\\n' "$*" >> "$GH_LOG"
case $1 in
  --version) echo "gh version $FAKE_GH_VERSION (2026-11-01)" ;;
  auth) exit "$FAKE_GH_AUTH" ;;
  attestation) exit "$FAKE_GH_VERIFY" ;;
esac`,
);

const sha256 = (content: string): string => createHash('sha256').update(content).digest('hex');
const runs = (printed: string): string => `echo "${printed}"`;

// A release in the fake's tree: its files, and a SHA256SUMS of them unless one is given.
const releases = join(root, 'releases');
const release = (path: string, files: Record<string, string>, sums?: string): void => {
  const dir = join(releases, path);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) executable(join(dir, name), body);
  const listed = Object.entries(files)
    .map(([name, body]) => `${sha256(`#!/bin/sh\n${body}\n`)}  ${name}\n`)
    .join('');
  writeFileSync(join(dir, 'SHA256SUMS'), sums ?? listed);
};
const good = { [TARGET]: runs('nullrivet 1.7.0'), 'nullrivet-other-x64': runs('other') };
release('latest/download', good);
release('download/v1.7.0', good);
release('download/v1.7.1', good, `${'0'.repeat(64)}  ${TARGET}\n`);
release(
  'download/v1.7.2',
  good,
  `${sha256(`#!/bin/sh\n${good[TARGET]}\n`)}  ${TARGET}\n`.repeat(2),
);
release('download/v1.7.3', good, `${'0'.repeat(64)}  nullrivet-other-x64\n`);
release('download/v1.7.4', {
  [TARGET]: 'echo "cannot execute binary file: Exec format error" >&2\nexit 126',
});

interface Options {
  args?: readonly string[];
  gh?: { version?: string; signedIn?: boolean; verifies?: boolean };
  previous?: boolean;
  onPath?: boolean;
}

let count = 0;
const install = (options: Options = {}) => {
  const home = join(root, `home-${++count}`);
  const bin = join(home, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  if (options.previous === true) executable(join(bin, 'nullrivet'), runs('nullrivet 1.6.0'));
  const curlLog = join(home, 'curl.log');
  const ghLog = join(home, 'gh.log');
  const path = [
    fakes,
    ...(options.gh === undefined ? [] : [ghDir]),
    tools,
    ...(options.onPath === true ? [bin] : []),
  ].join(':');
  const done = Bun.spawnSync([shell, SCRIPT, ...(options.args ?? [])], {
    env: {
      HOME: home,
      PATH: path,
      CURL_LOG: curlLog,
      GH_LOG: ghLog,
      FAKE_RELEASES: releases,
      FAKE_GH_VERSION: options.gh?.version ?? '2.63.2',
      FAKE_GH_AUTH: options.gh?.signedIn === false ? '1' : '0',
      FAKE_GH_VERIFY: options.gh?.verifies === false ? '1' : '0',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const installed = join(bin, 'nullrivet');
  const lines = (file: string): string[] =>
    existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  return {
    bin,
    code: done.exitCode,
    stderr: done.stderr.toString(),
    curl: lines(curlLog),
    gh: lines(ghLog),
    installed: existsSync(installed) ? readFileSync(installed, 'utf8') : null,
    mode: existsSync(installed) ? statSync(installed).mode & 0o777 : null,
    leftovers: readdirSync(bin).filter((name) => name !== 'nullrivet'),
  };
};

const NEW = `#!/bin/sh\n${runs('nullrivet 1.7.0')}\n`;
const PREVIOUS = `#!/bin/sh\n${runs('nullrivet 1.6.0')}\n`;

describe.if(process.platform === 'linux' || process.platform === 'darwin')(
  'the install script',
  () => {
    test('installs the latest release on its checksum, and says why its provenance was not verified', () => {
      const run = install();
      expect(run).toMatchObject({ code: 0, installed: NEW, mode: 0o755, leftovers: [] });
      expect(run.curl).toEqual([
        expect.stringMatching(
          new RegExp(`--proto =https --tlsv1\\.2 .*${RELEASES}/latest/download/${TARGET}$`),
        ),
        expect.stringMatching(/--proto =https --tlsv1\.2 .*\/latest\/download\/SHA256SUMS$/),
      ]);
      expect(run.stderr).toContain(`installed nullrivet 1.7.0 in ${run.bin}/nullrivet`);
      expect(run.stderr).toContain(
        'its provenance was not verified: the GitHub CLI (gh) is not installed.',
      );
      expect(run.stderr).toContain(
        `gh attestation verify ${run.bin}/nullrivet --repo lex0c/nullrivet --signer-workflow ${SIGNER}`,
      );
      expect(run.stderr).toContain(`${run.bin} is not on your PATH`);
    });

    test('verifies the provenance with gh, limited to the repository and its release workflow', () => {
      const run = install({ args: ['v1.7.0'], gh: {}, previous: true, onPath: true });
      expect(run).toMatchObject({ code: 0, installed: NEW, mode: 0o755, leftovers: [] });
      expect(run.curl[0]).toEndWith(`${RELEASES}/download/v1.7.0/${TARGET}`);
      expect(run.gh).toEqual([
        '--version',
        'auth status',
        expect.stringMatching(
          new RegExp(
            `^attestation verify ${run.bin}/\\.nullrivet-install\\.\\w+/${TARGET} --repo lex0c/nullrivet --signer-workflow ${SIGNER}$`,
          ),
        ),
      ]);
      expect(run.stderr).not.toContain('not verified');
      expect(run.stderr).not.toContain('PATH');
    });

    test('installs on the checksum alone where gh cannot verify, and says why', () => {
      for (const [gh, reason, calls] of [
        [{ signedIn: false }, 'gh is not signed in', ['--version', 'auth status']],
        [{ version: '2.45.0' }, 'gh 2.45 is older than 2.49', ['--version']],
        [{ version: '1.14.0' }, 'gh 1.14 is older than 2.49', ['--version']],
        [{ version: 'unknown' }, 'the version of gh cannot be read', ['--version']],
      ] as const) {
        const run = install({ gh, previous: true });
        expect(run).toMatchObject({ code: 0, installed: NEW, leftovers: [], gh: calls });
        expect(run.stderr).toContain(`its provenance was not verified: ${reason}`);
      }
    });

    test('leaves the installed executable as it was when a check fails, and nothing of the download', () => {
      for (const [options, message] of [
        [
          { gh: { verifies: false } },
          `the provenance of ${TARGET} could not be verified; nothing was installed`,
        ],
        [
          { args: ['1.7.1'] },
          `${TARGET} is not the file the release's SHA256SUMS lists; nothing was installed`,
        ],
        [
          { args: ['1.7.2'] },
          `the release's SHA256SUMS does not list ${TARGET} once; nothing was installed`,
        ],
        [
          { args: ['1.7.3'] },
          `the release's SHA256SUMS does not list ${TARGET} once; nothing was installed`,
        ],
        [{ args: ['1.7.4'] }, `${TARGET} does not run on this system: cannot execute binary file`],
        [
          { args: ['1.8.0'] },
          `${RELEASES}/download/v1.8.0/${TARGET} could not be downloaded; nothing was installed`,
        ],
      ] as const) {
        const run = install({ ...options, previous: true });
        expect(run).toMatchObject({ code: 1, installed: PREVIOUS, mode: 0o755, leftovers: [] });
        expect(run.stderr).toContain(message);
      }
    });

    test('refuses an argument that is not a release before it downloads anything', () => {
      for (const version of ['1.7', '1.7.0.1', '../1.7.0', '1.7.0\n1.8.0', '1.7.0;id', 'v', 'x']) {
        const run = install({ args: [version], previous: true });
        expect(run).toMatchObject({ code: 1, installed: PREVIOUS, curl: [] });
        expect(run.stderr).toContain('the version must be a release such as 1.7.0');
      }
      const run = install({ args: ['1.7.0', '1.8.0'] });
      expect(run).toMatchObject({ code: 1, curl: [] });
      expect(run.stderr).toContain('usage: install.sh [version]');
    });
  },
);
