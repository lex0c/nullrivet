import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FetchLike } from '../../src/providers/discovery.ts';
import { downloadText } from '../../src/update/download.ts';
import { takeLock } from '../../src/update/lock.ts';
import { replaceableBy } from '../../src/update/provenance.ts';
import { assetName, RELEASES_URL, SIGNER_WORKFLOW } from '../../src/update/release.ts';
import {
  managedInstall,
  releaseNews,
  runUpdate,
  type UpdateIO,
  type UpdateRequest,
} from '../../src/update/update.ts';

const ASSET = assetName(process.platform, process.arch) as string;
const UID = process.getuid?.() ?? -1;
const STORAGE = 'https://release-assets.githubusercontent.com/github-production-release-asset';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    Bun.spawnSync(['chmod', '-R', 'u+rwx', root]);
    rmSync(root, { recursive: true, force: true });
  }
});

const executable = (path: string, body: string): string => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return `#!/bin/sh\n${body}\n`;
};
// The text an update writes in its download directory, which marks it as an update's.
const MARKER = 'The download of a nullrivet update. The next update removes it.\n';
const reports = (version: string): string => `echo "nullrivet ${version}"`;
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

interface Route {
  status?: number;
  location?: string;
  body?: string | ReadableStream<Uint8Array>;
  // Called when the route is fetched, before it answers.
  onFetch?: () => Promise<void> | void;
}

// A release's files as GitHub serves them: github.com redirects each one to its storage.
const publish = (
  routes: Map<string, Route>,
  version: string,
  files: { executable?: string; sums?: string } = {},
): string => {
  const body = files.executable ?? `#!/bin/sh\n${reports(version)}\n`;
  const download = `${RELEASES_URL}/download/v${version}`;
  const stored = `${STORAGE}/${version}/${ASSET}?X-Amz-Signature=secret`;
  routes.set(`${download}/${ASSET}`, { status: 302, location: stored });
  routes.set(stored, { body });
  routes.set(`${download}/SHA256SUMS`, {
    body: files.sums ?? `${sha256(body)}  ${ASSET}\n${'0'.repeat(64)}  nullrivet-other-x64\n`,
  });
  return body;
};

// The route of the release's executable in its storage, to act when it is fetched.
const storedExecutable = (routes: Map<string, Route>, version: string): Route => {
  const route = routes.get(`${STORAGE}/${version}/${ASSET}?X-Amz-Signature=secret`);
  if (route === undefined) throw new Error(`no executable of ${version} is published`);
  return route;
};

const latestIs = (routes: Map<string, Route>, version: string): void => {
  routes.set(`${RELEASES_URL}/latest`, {
    status: 302,
    location: `https://github.com/lex0c/nullrivet/releases/tag/v${version}`,
  });
};

// A gh that answers as it is told, and logs what it was asked and the path it was run by. It
// refuses to answer when given a provider's key or a GitHub Enterprise token, which nullrivet keeps
// from it, or when it would ask another host than github.com.
const fakeGh = (dir: string): void => {
  mkdirSync(dir, { recursive: true });
  // Whatever the umask: a directory its group can write to is refused.
  chmodSync(dir, 0o755);
  executable(
    join(dir, 'gh'),
    `[ -z "$ANTHROPIC_API_KEY" ] || { echo "gh was given ANTHROPIC_API_KEY" >&2; exit 97; }
[ "$GH_HOST" = github.com ] || { echo "gh would ask $GH_HOST" >&2; exit 98; }
[ -z "$GH_ENTERPRISE_TOKEN$GITHUB_ENTERPRISE_TOKEN" ] || { echo "gh was given an Enterprise token" >&2; exit 96; }
printf '%s\\n' "$*" >> "$GH_LOG"
printf '%s\\n' "$0" >> "$GH_LOG.paths"
case $* in
  --version) echo "gh version $FAKE_GH_VERSION (2026-11-01)" ;;
  'attestation verify --help')
    echo "  --signer-workflow string   Workflow that signed the attestation"
    [ "$FAKE_GH_SOURCE_REF" = 1 ] && echo "  --source-ref string        Git ref of the source repository"
    ;;
  'auth status --hostname github.com') exit "$FAKE_GH_AUTH" ;;
  attestation*) [ "$FAKE_GH_VERIFY" = 0 ] || echo "no attestation matched the policy" >&2; exit "$FAKE_GH_VERIFY" ;;
esac`,
  );
};

interface Setup {
  installed?: string | null;
  latest?: string;
  gh?: { version?: string; sourceRef?: boolean; signedIn?: boolean; verifies?: boolean } | null;
}

const setup = (options: Setup = {}) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-update-')));
  roots.push(root);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const target = join(bin, 'nullrivet');
  const before =
    options.installed === null
      ? executable(target, 'echo "segmentation fault" >&2; exit 139')
      : executable(target, reports(options.installed ?? '1.7.0'));
  const routes = new Map<string, Route>();
  latestIs(routes, options.latest ?? '1.8.0');
  const fetched: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    fetched.push(url);
    const route = routes.get(url);
    await route?.onFetch?.();
    if (init?.signal?.aborted === true) throw init.signal.reason;
    if (route === undefined) return new Response('Not Found', { status: 404 });
    return new Response(route.body ?? null, {
      status: route.status ?? 200,
      ...(route.location === undefined ? {} : { headers: { location: route.location } }),
    });
  };
  const ghDir = join(root, 'gh');
  if (options.gh !== null) fakeGh(ghDir);
  const ghLog = join(root, 'gh.log');
  const out: string[] = [];
  const err: string[] = [];
  const controller = new AbortController();
  const io: UpdateIO = {
    executable: target,
    compiled: true,
    platform: process.platform,
    arch: process.arch,
    uid: UID,
    env: {
      // The fake gh's directory alone: a gh installed on the host is never found, with no fake gh
      // either.
      PATH: ghDir,
      ANTHROPIC_API_KEY: 'sk-ant-not-for-gh',
      // A gh set up for a GitHub Enterprise server.
      GH_HOST: 'ghe.example.com',
      GH_ENTERPRISE_TOKEN: 'ghe-token',
      GITHUB_ENTERPRISE_TOKEN: 'ghe-token',
      GH_LOG: ghLog,
      FAKE_GH_VERSION: options.gh?.version ?? '2.63.2',
      FAKE_GH_SOURCE_REF: options.gh?.sourceRef === false ? '0' : '1',
      FAKE_GH_AUTH: options.gh?.signedIn === false ? '1' : '0',
      FAKE_GH_VERIFY: options.gh?.verifies === false ? '1' : '0',
    },
    fetch,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    signal: controller.signal,
  };
  const update = async (request: UpdateRequest = { kind: 'latest', allowUnverified: false }) => {
    const outcome = await runUpdate(request, io);
    return {
      outcome,
      stdout: out.join(''),
      stderr: err.join(''),
      installed: readFileSync(target, 'utf8'),
      mode: statSync(target).mode & 0o777,
      left: readdirSync(bin).filter(
        (name) => name !== 'nullrivet' && name !== '.nullrivet-update.lock',
      ),
      gh: existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim().split('\n') : [],
    };
  };
  return { root, bin, target, before, routes, fetched, io, controller, update };
};

describe('an update', () => {
  test('installs the latest release once its checksum, provenance and version are checked', async () => {
    const at = setup();
    const body = publish(at.routes, '1.8.0');
    const run = await at.update();
    expect(run).toMatchObject({ outcome: 'updated', installed: body, mode: 0o755, left: [] });
    expect(at.fetched).toEqual([
      `${RELEASES_URL}/latest`,
      `${RELEASES_URL}/download/v1.8.0/SHA256SUMS`,
      `${RELEASES_URL}/download/v1.8.0/${ASSET}`,
      `${STORAGE}/1.8.0/${ASSET}?X-Amz-Signature=secret`,
    ]);
    expect(run.gh).toEqual([
      '--version',
      'attestation verify --help',
      'auth status --hostname github.com',
      expect.stringMatching(
        new RegExp(
          `^attestation verify ${at.bin}/\\.nullrivet-update\\.\\w{6}/nullrivet --repo lex0c/nullrivet --signer-workflow ${SIGNER_WORKFLOW} --source-ref refs/tags/v1\\.8\\.0$`,
        ),
      ),
    ]);
    expect(run.stdout).toBe(`updated ${at.target} from 1.7.0 to nullrivet 1.8.0\n`);
    expect(run.stderr).toContain('sessions and a daemon started before keep running 1.7.0');
  });

  test('replaces the file a link leads to, and keeps the link', async () => {
    const at = setup();
    const body = publish(at.routes, '1.8.0');
    const link = join(at.root, 'link');
    symlinkSync(at.target, link);
    at.io.executable = link;
    expect((await at.update()).outcome).toBe('updated');
    expect(readFileSync(link, 'utf8')).toBe(body);
    expect(readFileSync(at.target, 'utf8')).toBe(body);
  });

  test('changes nothing when the latest release is installed, or older than the installed one', async () => {
    const same = setup({ installed: '1.8.0', latest: '1.8.0' });
    const current = await same.update();
    expect(current).toMatchObject({ outcome: 'current', installed: same.before, left: [] });
    expect(current.stdout).toBe('nullrivet 1.8.0 is the latest release\n');
    expect(same.fetched).toEqual([`${RELEASES_URL}/latest`]);

    const newer = setup({ installed: '1.9.0', latest: '1.8.0' });
    const refused = await newer.update();
    expect(refused).toMatchObject({ outcome: 'failed', installed: newer.before });
    expect(refused.stderr).toContain(
      'the latest release, 1.8.0, is older than the installed 1.9.0; --update-to 1.8.0 installs it; nothing was installed',
    );
  });

  test('installs a given release, an earlier one included, but none before the first attested', async () => {
    const at = setup({ installed: '1.8.0' });
    const body = publish(at.routes, '1.7.0');
    const run = await at.update({ kind: 'version', version: '1.7.0', allowUnverified: false });
    expect(run).toMatchObject({ outcome: 'updated', installed: body });
    expect(at.fetched).not.toContain(`${RELEASES_URL}/latest`);

    const old = setup({ installed: '1.8.0' });
    publish(old.routes, '1.6.0');
    const refused = await old.update({ kind: 'version', version: '1.6.0', allowUnverified: true });
    expect(refused).toMatchObject({ outcome: 'failed', installed: old.before, left: [] });
    expect(refused.stderr).toContain(
      'nullrivet 1.6.0 has no attestation, as no release before 1.7.0 has',
    );
    expect(old.fetched).toEqual([]);

    const same = setup({ installed: '1.8.0' });
    const current = await same.update({
      kind: 'version',
      version: '1.8.0',
      allowUnverified: false,
    });
    expect(current).toMatchObject({ outcome: 'current', installed: same.before });
  });

  test('installs a given release in place of an executable that reports no version, and only that', async () => {
    const at = setup({ installed: null });
    const body = publish(at.routes, '1.8.0');
    const refused = await at.update();
    expect(refused).toMatchObject({ outcome: 'failed', installed: at.before });
    expect(refused.stderr).toContain('--update-to installs a given release');
    const run = await at.update({ kind: 'version', version: '1.8.0', allowUnverified: false });
    expect(run).toMatchObject({ outcome: 'updated', installed: body });
  });

  test('refuses to install unless gh verifies the provenance, and says why it cannot', async () => {
    for (const [gh, reason] of [
      [null, 'the GitHub CLI (gh) is not installed'],
      [{ version: '2.45.0' }, 'gh 2.45 is older than 2.49, which verifies attestations'],
      [{ sourceRef: false }, 'gh 2.63 has no --source-ref, which holds an attestation to a tag'],
      [{ signedIn: false }, 'gh is not signed in to github.com'],
    ] as const) {
      const at = setup({ gh });
      publish(at.routes, '1.8.0');
      const run = await at.update();
      expect(run).toMatchObject({ outcome: 'failed', installed: at.before, left: [] });
      expect(run.stderr).toContain(
        `the provenance of ${ASSET} 1.8.0 cannot be verified, as ${reason}; --allow-unverified installs it on its checksum alone; nothing was installed`,
      );
    }
  });

  test('with --allow-unverified, installs on the checksum where gh cannot verify, and says so', async () => {
    const at = setup({ gh: null });
    const body = publish(at.routes, '1.8.0');
    const run = await at.update({ kind: 'latest', allowUnverified: true });
    expect(run).toMatchObject({ outcome: 'updated', installed: body, left: [] });
    expect(run.stderr).toContain(
      `warning: the provenance of ${ASSET} 1.8.0 was not verified, as the GitHub CLI (gh) is not installed; it is installed on its checksum alone, as --allow-unverified asks`,
    );
  });

  test('never installs what gh refuses, --allow-unverified or not', async () => {
    for (const allowUnverified of [false, true]) {
      const at = setup({ gh: { verifies: false } });
      publish(at.routes, '1.8.0');
      const run = await at.update({ kind: 'latest', allowUnverified });
      expect(run).toMatchObject({ outcome: 'failed', installed: at.before, left: [] });
      expect(run.stderr).toContain(
        `the provenance of ${ASSET} 1.8.0 was not verified: no attestation matched the policy; nothing was installed`,
      );
    }
  });

  test('does not ask a gh that another user can replace', async () => {
    for (const mode of [0o777, 0o775]) {
      const at = setup();
      publish(at.routes, '1.8.0');
      const dir = join(at.root, 'gh');
      chmodSync(dir, mode);
      const by = mode === 0o777 ? 'any user' : `the members of group ${statSync(dir).gid}`;
      const run = await at.update();
      expect(run).toMatchObject({ outcome: 'failed', installed: at.before, gh: [] });
      expect(run.stderr).toContain(
        `the gh at ${dir}/gh can be replaced by others: ${dir} can be written by ${by}`,
      );
    }
  });

  // A link where any user can write could be repointed after it was checked: the file it resolves
  // to is run, so the link is never followed again.
  test('runs the gh that a link on PATH resolves to, which is the one it checked', async () => {
    const at = setup();
    const body = publish(at.routes, '1.8.0');
    const links = join(at.root, 'links');
    mkdirSync(links);
    symlinkSync(join(at.root, 'gh', 'gh'), join(links, 'gh'));
    chmodSync(links, 0o777);
    at.io.env.PATH = links;
    const run = await at.update();
    expect(run).toMatchObject({ outcome: 'updated', installed: body });
    expect(new Set(readFileSync(join(at.root, 'gh.log.paths'), 'utf8').trim().split('\n'))).toEqual(
      new Set([join(at.root, 'gh', 'gh')]),
    );
  });

  test('leaves the installed executable as it was when a check fails, and nothing of the download', async () => {
    const wrong = `#!/bin/sh\n${reports('1.8.0')}\n`;
    for (const [files, message] of [
      [
        { sums: `${'0'.repeat(64)}  ${ASSET}\n` },
        `${ASSET} is not the file the release's SHA256SUMS lists`,
      ],
      [
        { sums: `${sha256(wrong)}  ${ASSET}\n`.repeat(2) },
        `the release's SHA256SUMS does not list ${ASSET} once`,
      ],
      [
        { sums: `${sha256(wrong)}  nullrivet-other\n` },
        `the release's SHA256SUMS does not list ${ASSET} once`,
      ],
      [
        { executable: '#!/bin/sh\necho "Exec format error" >&2\nexit 126\n' },
        'does not run on this system: Exec format error',
      ],
      // An authentic executable of an earlier release, with its own checksum, served for this one.
      [
        { executable: `#!/bin/sh\n${reports('1.7.0')}\n` },
        `${ASSET} reports 'nullrivet 1.7.0', not nullrivet 1.8.0`,
      ],
    ] as const) {
      const at = setup();
      publish(at.routes, '1.8.0', files);
      const run = await at.update();
      expect(run).toMatchObject({ outcome: 'failed', installed: at.before, mode: 0o755, left: [] });
      expect(run.stderr).toContain(message);
      expect(run.stderr).toEndWith('; nothing was installed\n');
    }
  });

  test('downloads only from GitHub over HTTPS, and follows a bounded number of redirects', async () => {
    const asset = `${RELEASES_URL}/download/v1.8.0/${ASSET}`;
    for (const [location, message] of [
      [`http://release-assets.githubusercontent.com/${ASSET}`, 'is not an address of GitHub'],
      [`https://example.com/${ASSET}`, `https://example.com/${ASSET} is not an address of GitHub`],
      [`https://github.com:8443/${ASSET}`, 'is not an address of GitHub'],
      [asset, 'redirects more than 5 times'],
    ] as const) {
      const at = setup();
      publish(at.routes, '1.8.0');
      at.routes.set(asset, { status: 302, location });
      // Served where the redirect leads, so that only the check of the address refuses it.
      if (location !== asset) at.routes.set(location, { body: `#!/bin/sh\n${reports('1.8.0')}\n` });
      const run = await at.update();
      expect(run).toMatchObject({ outcome: 'failed', installed: at.before, left: [] });
      expect(run.stderr).toContain(message);
      expect(run.stderr).not.toContain('X-Amz-Signature');
    }
    const missing = setup();
    const run = await missing.update();
    expect(run.stderr).toContain(`${RELEASES_URL}/download/v1.8.0/SHA256SUMS answered 404`);
  });

  test('says so when the latest release cannot be found', async () => {
    for (const [route, message] of [
      [{ status: 404 }, `${RELEASES_URL}/latest answered 404`],
      [
        { status: 302, location: 'https://github.com/lex0c/nullrivet/releases/tag/vnext' },
        `${RELEASES_URL}/latest answered 302, leading to https://github.com/lex0c/nullrivet/releases/tag/vnext`,
      ],
      [
        { status: 302, location: 'https://example.com/lex0c/nullrivet/releases/tag/v9.0.0' },
        `${RELEASES_URL}/latest answered 302, leading to https://example.com/`,
      ],
    ] as const) {
      const at = setup();
      at.routes.set(`${RELEASES_URL}/latest`, route);
      for (const request of [
        { kind: 'check' },
        { kind: 'latest', allowUnverified: false },
      ] as const) {
        const run = await at.update(request);
        expect(run).toMatchObject({ outcome: 'failed', installed: at.before });
        expect(run.stderr).toContain(`the latest release could not be found: ${message}`);
      }
    }
  });

  test('removes what earlier updates left when they were killed, and nothing else', async () => {
    const at = setup();
    publish(at.routes, '1.8.0');
    const left = (name: string, files: Record<string, string>): string => {
      const dir = join(at.bin, `.nullrivet-update.${name}`);
      mkdirSync(dir);
      for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
      return dir;
    };
    // As an update leaves its directory: marked, with a partial download, or not yet marked.
    left('AbC123', { 'nullrivet-update': MARKER, nullrivet: 'partial' });
    left('DeF456', { 'nullrivet-update': MARKER });
    left('GhI789', {});
    // A name an update does not make, and directories an update did not fill, or not alone.
    left('kept', { 'nullrivet-update': MARKER });
    const unmarked = left('JkL012', { nullrivet: 'not a download' });
    const forged = left('MnO345', { 'nullrivet-update': 'another text\n', nullrivet: 'x' });
    const added = left('PqR678', { 'nullrivet-update': MARKER, notes: 'keep me' });
    const linked = left('StU901', { 'nullrivet-update': MARKER });
    symlinkSync('/etc/passwd', join(linked, 'nullrivet'));
    writeFileSync(join(at.bin, 'other-tool'), '');
    const run = await at.update();
    expect(run.outcome).toBe('updated');
    expect(run.left.sort()).toEqual(
      [
        '.nullrivet-update.JkL012',
        '.nullrivet-update.MnO345',
        '.nullrivet-update.PqR678',
        '.nullrivet-update.StU901',
        '.nullrivet-update.kept',
        'other-tool',
      ].sort(),
    );
    for (const [dir, why] of [
      [unmarked, 'it does not hold the marker an update writes in its directory'],
      [forged, 'it does not hold the marker an update writes in its directory'],
      [added, 'it holds notes, which an update does not write'],
      [linked, 'it holds nullrivet, which an update does not write'],
    ] as const) {
      expect(run.stderr).toContain(`warning: the directory ${dir} was left in place: ${why}\n`);
    }
    expect(readFileSync(join(added, 'notes'), 'utf8')).toBe('keep me');
    expect(readFileSync(join(unmarked, 'nullrivet'), 'utf8')).toBe('not a download');
  });

  // The rename is the update: a failure after it is a warning, and the lock is released.
  test('once installed, says so when its own directory cannot be removed, and releases the lock', async () => {
    const at = setup();
    const body = publish(at.routes, '1.8.0');
    let work = '';
    // The lock beside it shares its prefix, and directories list their entries in no set order.
    storedExecutable(at.routes, '1.8.0').onFetch = () => {
      const name = readdirSync(at.bin).find(
        (entry) => entry.startsWith('.nullrivet-update.') && entry !== '.nullrivet-update.lock',
      );
      if (name === undefined) throw new Error(`the update made no directory in ${at.bin}`);
      work = join(at.bin, name);
      writeFileSync(join(work, 'notes'), 'not the download');
    };
    const run = await at.update();
    expect(run).toMatchObject({ outcome: 'updated', installed: body });
    expect(run.stdout).toBe(`updated ${at.target} from 1.7.0 to nullrivet 1.8.0\n`);
    expect(run.stderr).toContain(
      `warning: the update's directory ${work} was left in place: it holds notes, which an update does not write\n`,
    );
    expect(run.stderr).not.toContain('nothing was installed');
    const lock = takeLock(join(at.bin, '.nullrivet-update.lock'));
    expect('release' in lock).toBe(true);
    if ('release' in lock) lock.release();
  });

  test('runs the executables it checks without the environment, which holds the API keys', async () => {
    const at = setup();
    const body = publish(at.routes, '1.8.0', {
      executable:
        '#!/bin/sh\n[ -z "$HOME" ] && echo "nullrivet 1.8.0" || echo "with an environment"\n',
    });
    at.io.env.HOME = '/home/someone';
    const run = await at.update();
    expect(run).toMatchObject({ outcome: 'updated', installed: body });
  });

  test('ends on an interrupt, with nothing installed and nothing left', async () => {
    const at = setup();
    publish(at.routes, '1.8.0');
    storedExecutable(at.routes, '1.8.0').onFetch = () => {
      at.controller.abort();
    };
    const run = await at.update();
    expect(run).toMatchObject({ outcome: 'interrupted', installed: at.before, left: [] });
    expect(run.stderr).toBe(
      `${at.target}: installing 1.8.0 in place of 1.7.0\ninterrupted; nothing was installed\n`,
    );
  });
});

describe('updates at the same time', () => {
  test('one waits for none: an update refuses while another holds the lock', async () => {
    const at = setup();
    publish(at.routes, '1.8.0');
    const lock = takeLock(join(at.bin, '.nullrivet-update.lock'));
    if (!('release' in lock)) throw new Error('the lock could not be taken');
    try {
      const run = await at.update();
      expect(run).toMatchObject({ outcome: 'failed', installed: at.before });
      expect(run.stderr).toContain(
        `another update of ${at.target} is running; nothing was installed`,
      );
      expect(at.fetched).toEqual([]);
    } finally {
      lock.release();
    }
    expect((await at.update()).outcome).toBe('updated');
  });

  test('a second update started during the first is refused, and the first completes', async () => {
    const at = setup();
    const body = publish(at.routes, '1.8.0');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => undefined;
    const downloading = new Promise<void>((resolve) => {
      reached = resolve;
    });
    storedExecutable(at.routes, '1.8.0').onFetch = async () => {
      reached();
      await held;
    };
    const first = runUpdate({ kind: 'latest', allowUnverified: false }, at.io);
    await downloading;
    const errors: string[] = [];
    const second = await runUpdate(
      { kind: 'version', version: '1.9.0', allowUnverified: false },
      { ...at.io, stderr: (text) => errors.push(text) },
    );
    expect(second).toBe('failed');
    expect(errors.join('')).toContain(`another update of ${at.target} is running`);
    release();
    expect(await first).toBe('updated');
    expect(readFileSync(at.target, 'utf8')).toBe(body);
  });

  // An installation that takes no lock, as install.sh, puts 1.9.0 in place while an update that
  // found 1.8.0 downloads it: the update must not put the earlier release back.
  test('an update does not replace an executable installed during it by another means', async () => {
    const at = setup();
    publish(at.routes, '1.8.0');
    const later = `#!/bin/sh\n${reports('1.9.0')}\n`;
    storedExecutable(at.routes, '1.8.0').onFetch = () => {
      writeFileSync(join(at.bin, 'staged'), later, { mode: 0o755 });
      renameSync(join(at.bin, 'staged'), at.target);
    };
    const run = await at.update();
    expect(run).toMatchObject({ outcome: 'failed', installed: later, left: [] });
    expect(run.stderr).toContain(
      `${at.target} was replaced during the update, by another installation`,
    );
  });
});

describe('an update refuses before it downloads anything', () => {
  test('from source, where there is no release executable to replace', async () => {
    const at = setup();
    at.io.compiled = false;
    const run = await at.update();
    expect(run).toMatchObject({ outcome: 'failed', installed: at.before });
    expect(run.stderr).toContain('nullrivet runs from source');
    expect(at.fetched).toEqual([]);
  });

  test('an executable with the setuid bit, or in a directory the user cannot write to', async () => {
    const setuid = setup();
    chmodSync(setuid.target, 0o4755);
    const run = await setuid.update();
    expect(run).toMatchObject({ outcome: 'failed' });
    expect(run.stderr).toContain('has the setuid, setgid or sticky bit');

    const locked = setup();
    chmodSync(locked.bin, 0o555);
    const refused = await locked.update();
    expect(refused).toMatchObject({ outcome: 'failed', installed: locked.before });
    expect(refused.stderr).toContain(`cannot write to ${locked.bin}`);
    expect(setuid.fetched.concat(locked.fetched)).toEqual([]);
  });

  test('an executable a package manager installed', () => {
    expect(managedInstall('/nix/store/abc-nullrivet-1.7.0/bin/nullrivet')).toBe('Nix');
    expect(managedInstall('/opt/homebrew/Cellar/nullrivet/1.7.0/bin/nullrivet')).toBe('Homebrew');
    expect(managedInstall('/usr/bin/nullrivet')).toBe("the system's package manager");
    expect(managedInstall('/usr/local/bin/nullrivet')).toBeNull();
    expect(managedInstall('/home/user/.local/bin/nullrivet')).toBeNull();
  });
});

describe('a check for a later release', () => {
  test('says whether one exists, and changes nothing', async () => {
    for (const [installed, latest, outcome, said] of [
      ['1.7.0', '1.8.0', 'available', 'nullrivet 1.7.0 is installed; 1.8.0 is the latest release'],
      ['1.8.0', '1.8.0', 'current', 'nullrivet 1.8.0 is the latest release'],
      ['1.9.0', '1.8.0', 'current', 'nullrivet 1.9.0 is newer than the latest release, 1.8.0'],
    ] as const) {
      const at = setup({ installed, latest });
      const run = await at.update({ kind: 'check' });
      expect(run).toMatchObject({ outcome, stdout: `${said}\n`, installed: at.before });
      expect(readdirSync(at.bin)).toEqual(['nullrivet']);
      // The same answer, for a report that keeps the versions apart from the sentence.
      expect(await releaseNews(at.io.executable, at.io)).toEqual({
        installed,
        latest,
        available: outcome === 'available',
        message: said,
      });
    }
  });
});

describe('the pieces of an update', () => {
  test('a download that exceeds its size, takes too long or stalls is stopped', async () => {
    const at = setup();
    const url = `${RELEASES_URL}/download/v1.8.0/SHA256SUMS`;
    const signal = new AbortController().signal;
    at.routes.set(url, { body: 'x'.repeat(2048) });
    await expect(
      downloadText(url, at.io.fetch, signal, { maxBytes: 1024, timeoutMs: 5_000, stallMs: 5_000 }),
    ).rejects.toThrow('more than the 1024 bytes accepted');
    // A body that sends one piece, then nothing until its request is aborted.
    const silent = (): ReadableStream<Uint8Array> =>
      new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(1)) });
    at.routes.set(url, { body: silent() });
    await expect(
      downloadText(url, at.io.fetch, signal, { maxBytes: 1024, timeoutMs: 5_000, stallMs: 100 }),
    ).rejects.toThrow('received nothing for 0.1 s');
    at.routes.set(url, { body: silent() });
    await expect(
      downloadText(url, at.io.fetch, signal, { maxBytes: 1024, timeoutMs: 100, stallMs: 5_000 }),
    ).rejects.toThrow('did not finish within 0.1 s');
  });

  test('a gh that another user can replace is told apart from one only root or the user can', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-gh-')));
    roots.push(root);
    const gh = join(root, 'gh');
    writeFileSync(gh, '');
    // Whatever the umask: a file its group can write to is refused.
    chmodSync(gh, 0o755);
    expect(replaceableBy(gh, UID)).toBeNull();
    chmodSync(root, 0o777);
    expect(replaceableBy(gh, UID)).toBe(`${root} can be written by any user`);
    chmodSync(root, 0o1777);
    expect(replaceableBy(gh, UID)).toBeNull();
    // A group can write to it: refused, unless its members are administrators.
    const group = statSync(root).gid;
    chmodSync(root, 0o775);
    expect(replaceableBy(gh, UID, [])).toBe(
      `${root} can be written by the members of group ${group}`,
    );
    expect(replaceableBy(gh, UID, [group])).toBeNull();
    chmodSync(root, 0o1775);
    expect(replaceableBy(gh, UID, [])).toBeNull();
    chmodSync(root, 0o755);
    chmodSync(gh, 0o664);
    expect(replaceableBy(gh, UID, [])).toBe(
      `${gh} can be written by the members of group ${group}`,
    );
    expect(replaceableBy(gh, UID + 1)).toBe(`${gh} belongs to uid ${UID}`);
  });

  test('install.sh takes releases from the same repository and workflow', () => {
    const script = readFileSync(join(import.meta.dir, '..', '..', 'scripts', 'install.sh'), 'utf8');
    expect(script).toContain('\nrepo=lex0c/nullrivet\n');
    expect(script).toContain(`\nsigner=${SIGNER_WORKFLOW}\n`);
  });
});
