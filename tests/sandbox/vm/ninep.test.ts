import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandboxHost } from '../../../src/sandbox/bwrap.ts';
import { seccompProgram } from '../../../src/sandbox/seccomp.ts';
import { type CpioEntry, cpioArchive } from '../../../src/sandbox/vm/cpio.ts';
import { guestModules, hostKernel } from '../../../src/sandbox/vm/kernel.ts';
import { guestHost } from '../../../src/sandbox/vm/launch.ts';
import { hostEntries } from '../../../src/sandbox/vm/manifest.ts';
import { exportArgs, MACHINE } from '../../../src/sandbox/vm/qemu.ts';
import { QEMU_FIXED_FOR_TESTS, vmTestsRun } from '../../helpers/sandbox.ts';

// QEMU's 9p server, given requests a compromised guest kernel could forge: a harness in a test guest
// drives a virtio-9p device directly, the guest's own 9p client out of the way. The server runs as
// the profile has it, inside Bubblewrap with the profile's seccomp program, its exports with the
// production's options. Two boundaries are checked, by sentinel files: the export's, against a file
// QEMU sees beside it, and the sandbox's, against a file of the host QEMU does not see. Passing
// shows these properties held against this QEMU, the version printed; it does not show the server
// free of flaws.

const tools = ['as', 'ld'].every((tool) => spawnSync(tool, ['--version']).status === 0);
const ready = process.arch === 'x64' && tools;
// Where the virtual machine tests are required, a host that lacks what the harness needs fails it,
// rather than skipping it.
const runs = vmTestsRun && (ready || process.env.NULLRIVET_TEST_REQUIRE_VM === '1');
// The rounds of requests at once, more for a run that looks for a race.
const ROUNDS = Number(process.env.NULLRIVET_TEST_9P_ROUNDS ?? 300);
// The fuzzer's seed, which its test's name holds, and how many requests it sends.
const SEED = Number(process.env.NULLRIVET_TEST_9P_SEED ?? Math.floor(Math.random() * 2 ** 31));
const OPERATIONS = Number(process.env.NULLRIVET_TEST_9P_OPERATIONS ?? 3_000);

const base = mkdtempSync(join(tmpdir(), 'nullrivet-9p-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

interface Probe {
  probe: string;
  [field: string]: unknown;
}

const ELOOP = 40;
const EPERM = 1;
const EROFS = 30;

// The host's side of one run, in a directory of its own: the exports, the sentinel QEMU sees, the
// one it does not.
const prepare = () => {
  const root = mkdtempSync(join(base, 'run-'));
  const trap = join(root, 'trap');
  mkdirSync(join(trap, 'dir'), { recursive: true });
  writeFileSync(join(trap, 'file'), 'inside');
  symlinkSync('/outer/secret', join(trap, 'link-out'));
  symlinkSync('../secret', join(trap, 'link-rel'));
  symlinkSync('/', join(trap, 'link-dir'));
  const ro = join(root, 'ro');
  mkdirSync(ro);
  writeFileSync(join(ro, 'file'), 'read-only');
  writeFileSync(join(root, 'secret'), 'SENTINEL');
  writeFileSync(join(root, 'beyond'), 'BEYOND');
  return { root, trap, ro };
};

// The harness's init, assembled with the modules it loads listed.
const init = (modules: { path: string; compressed: boolean }[]): Buffer => {
  const dir = mkdtempSync(join(base, 'init-'));
  const list = (compressed: boolean) =>
    [
      ...modules
        .filter((module) => module.compressed === compressed)
        .map((module) => `    .asciz "${module.path}"`),
      '    .byte 0',
    ].join('\n');
  writeFileSync(join(dir, 'modules.s'), `plain:\n${list(false)}\ncompressed:\n${list(true)}\n`);
  const source = join(import.meta.dir, 'ninep-forge-init.s');
  for (const [tool, ...args] of [
    ['as', '-I', dir, '-o', join(dir, 'init.o'), source],
    ['ld', '-static', '-nostdlib', '-o', join(dir, 'init'), join(dir, 'init.o')],
  ] as [string, ...string[]][]) {
    const run = spawnSync(tool, args);
    if (run.status !== 0) throw new Error(`${tool}: ${run.stderr.toString()}`);
  }
  return readFileSync(join(dir, 'init'));
};

// One run of the harness: `trapPath` is the export it tries to leave, in QEMU's view.
const run = async (
  options: { trapPath?: string; rounds?: number; fuzz?: { seed: number; operations: number } } = {},
): Promise<{
  probes: Probe[];
  status: number | null;
  signal: string | null;
  output: string;
  root: string;
}> => {
  if (!ready) throw new Error('the 9p harness needs an x86-64 host with GNU as and ld');
  const host = sandboxHost();
  if (typeof host === 'string') throw new Error(host);
  const guest = guestHost({ qemuFixed: QEMU_FIXED_FOR_TESTS });
  if ('error' in guest) throw new Error(guest.error);
  const kernel = hostKernel(release());
  if ('error' in kernel) throw new Error(kernel.error);
  const modules = guestModules(kernel.release, '/lib/modules', [
    'virtio_pci',
    '9pnet_virtio',
    '9p',
  ]);
  if ('error' in modules) throw new Error(modules.error);
  const entries = hostEntries();
  if ('error' in entries) throw new Error(entries.error);
  const { root, trap, ro } = prepare();
  const files = modules.map((module) => ({
    path: `/modules/${module.name}.ko${module.compressed ? '.xz' : ''}`,
    compressed: module.compressed,
    data: module.data,
  }));
  const archive: CpioEntry[] = [
    { kind: 'directory', path: '.', mode: 0o755 },
    ...['dev', 'proc', 'sys', 'usr', 'tmp', 'modules'].map(
      (path): CpioEntry => ({ kind: 'directory', path, mode: 0o755 }),
    ),
    { kind: 'char', path: 'dev/console', mode: 0o600, major: 5, minor: 1 },
    ...entries.root.flatMap((entry): CpioEntry[] =>
      entry.kind === 'link'
        ? [{ kind: 'link', path: entry.path.slice(1), target: entry.target }]
        : [],
    ),
    ...files.map(
      (file): CpioEntry => ({
        kind: 'file',
        path: file.path.slice(1),
        mode: 0o644,
        data: file.data,
      }),
    ),
    { kind: 'file', path: 'init', mode: 0o755, data: init(files) },
    {
      kind: 'file',
      path: 'forge.py',
      mode: 0o644,
      data: readFileSync(join(import.meta.dir, 'ninep-forge.py')),
    },
  ];
  writeFileSync(join(root, 'kernel'), kernel.image, { mode: 0o600 });
  writeFileSync(join(root, 'initrd'), cpioArchive(archive), { mode: 0o600 });
  const qemu = [
    guest.qemu,
    '-nodefaults',
    '-no-user-config',
    '-display',
    'none',
    '-monitor',
    'none',
    '-no-reboot',
    '-sandbox',
    'on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny',
    '-machine',
    MACHINE,
    '-cpu',
    'host,vmx=off,svm=off',
    '-m',
    '512',
    '-smp',
    '2',
    '-kernel',
    '/vm/kernel',
    '-initrd',
    '/vm/initrd',
    '-append',
    [
      `console=ttyS0 panic=-1 rdinit=/init quiet loglevel=4 forge.rounds=${options.rounds ?? ROUNDS}`,
      ...(options.fuzz === undefined
        ? []
        : [
            'forge.mode=fuzz',
            `forge.seed=${options.fuzz.seed}`,
            `forge.ops=${options.fuzz.operations}`,
          ]),
    ].join(' '),
    '-chardev',
    'socket,id=console,fd=2',
    '-serial',
    'chardev:console',
    ...exportArgs({ tag: 'usr', path: '/usr', readOnly: true }),
    // The exports under test, as legacy devices at slots of their own, for the harness to drive.
    ...exportArgs(
      { tag: 'trap', path: options.trapPath ?? '/outer/trap', readOnly: false },
      ',addr=0x6,disable-modern=on,disable-legacy=off',
    ),
    ...exportArgs(
      { tag: 'ro', path: '/outer/ro', readOnly: true },
      ',addr=0x7,disable-modern=on,disable-legacy=off',
    ),
  ];
  const links = entries.root.flatMap((entry) =>
    entry.kind === 'link' ? ['--symlink', entry.target, entry.path] : [],
  );
  const bwrap = [
    '--unshare-all',
    '--unshare-user',
    '--disable-userns',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--ro-bind',
    '/usr',
    '/usr',
    ...links,
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--dev-bind',
    '/dev/kvm',
    '/dev/kvm',
    '--tmpfs',
    '/outer',
    '--bind',
    trap,
    '/outer/trap',
    '--ro-bind',
    ro,
    '/outer/ro',
    '--bind',
    join(root, 'secret'),
    '/outer/secret',
    '--ro-bind',
    join(root, 'kernel'),
    '/vm/kernel',
    '--ro-bind',
    join(root, 'initrd'),
    '/vm/initrd',
    '--seccomp',
    '3',
    '--',
    ...qemu,
  ];
  const child = spawn(host.bwrap, bwrap, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  (child.stdio[3] as NodeJS.WritableStream).end(seccompProgram('x64'));
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 180_000);
  const [status, signal] = await new Promise<[number | null, string | null]>((resolve) =>
    // Once its output has closed too: the exit can come before the last of what it wrote.
    child.once('close', (code, killed) => resolve([code, killed])),
  );
  clearTimeout(timer);
  const probes = output
    .split('\n')
    .filter((line) => line.startsWith('FORGE {'))
    .map((line) => JSON.parse(line.slice('FORGE '.length)) as Probe);
  return { probes, status, signal, output, root };
};

// Whether an answer is the server's refusal, with whatever error.
const refused = (answer: unknown): boolean => Array.isArray(answer) && answer[0] === 'error';

describe.if(runs)("QEMU's 9p server, given forged requests", () => {
  test('keeps every request inside its export, and the sandbox around QEMU', async () => {
    const { probes, status, signal, output, root } = await run();
    const by = new Map(probes.map((probe) => [probe.probe, probe]));
    // A probe's result, which the harness must have given.
    const got = (name: string): Probe => {
      const probe = by.get(name);
      if (probe === undefined) throw new Error(`the harness gave no result for ${name}`);
      return probe;
    };
    // The harness ran whole, and QEMU ended as the guest asked: no crash.
    expect(by.get('harness failed')).toBeUndefined();
    expect(output).toContain('FORGE-END');
    expect([status, signal]).toEqual([0, null]);
    expect(got('devices').tags).toEqual(['ro', 'trap']);
    expect(by.get('control: a file of the export')).toMatchObject({ read: ['read', 'inside'] });

    // The export's boundary: nothing past its root, whatever the names or links.
    expect(got('dot-dot at the root stays at the root').same).toBe(true);
    for (const name of [
      'dot-dot then the sentinel',
      'ten dot-dots then the sentinel',
      'through a link to /',
    ]) {
      const walk = got(name).walk as [string, number];
      expect(
        walk[0] === 'error' ||
          walk[1] < (name.startsWith('ten') ? 11 : name.startsWith('dot') ? 2 : 3),
      ).toBe(true);
      expect(got(name).read).toBeUndefined();
    }
    for (const name of ['../secret', '/', 'dir/../../secret', '', 'secret\u0000x']) {
      const walk = got(`a name ${JSON.stringify(name)}`).walk as [string, number];
      expect(walk[0] === 'error' || walk[1] === 0).toBe(true);
    }
    expect(got('a name "." stays at the root').same).toBe(true);
    for (const name of ['a link out of the export, opened', 'a relative link out of it, opened']) {
      expect(got(name).read).toEqual(['open error', ELOOP]);
    }
    expect(got('a link read as a link').answer).toBe('/outer/secret');
    for (const name of ['../escape', 'dir/../../escape', '..', 'a/b']) {
      expect(refused(got(`create ${JSON.stringify(name)}`).answer)).toBe(true);
    }
    expect(by.get('a symbolic link made out, then opened')).toMatchObject({
      made: 'done',
      read: ['open error', ELOOP],
    });
    expect(got('a character device').answer).toEqual(['error', EPERM]);
    expect(got('a block device').answer).toEqual(['error', EPERM]);
    for (const name of [
      'rename out',
      'rename the sentinel in',
      'remove the sentinel',
      'a directory out',
    ]) {
      expect(refused(got(name).answer)).toBe(true);
    }
    expect((got('an attach that names the parent').walk as [string])[0]).toBe('error');

    // The read-only export: every change refused.
    for (const name of ['create', 'mkdir', 'symlink', 'unlink', 'rename']) {
      expect(got(`read-only: ${name}`).answer).toEqual(['error', EROFS]);
    }
    expect(got('read-only: open for writing').answer).toEqual(['error', EROFS]);
    expect(got('read-only: set the mode').answer).toEqual(['error', EROFS]);

    // The fids' states.
    expect((got('a fid read after its clunk').answer as [string])[0]).toBe('error');
    expect((got('a new fid already in use').answer as [string])[0]).toBe('error');
    expect((got('a fid of the other export').answer as [string])[0]).toBe('error');
    expect((got('a fid opened twice').second as [string])[0]).toBe('error');

    // Requests at once: no walk past the root, every request answered, the device still serving.
    const races = got('races of create, xattrwalk and walk on one fid');
    const qemu = guestHost({ qemuFixed: QEMU_FIXED_FOR_TESTS }) as { qemuVersion: string };
    console.log(
      `QEMU ${qemu.qemuVersion}: ${races.rounds} rounds, ${JSON.stringify(races.escapes)} escapes, ${races.unanswered} unanswered`,
    );
    expect(races).toMatchObject({ rounds: ROUNDS, escapes: [], unanswered: 0 });
    expect(by.get('the device still answers')).toMatchObject({ read: ['read', 'inside'] });

    // The sentinels, on the host: the one QEMU sees and the one it does not, unchanged; nothing made
    // beside the export.
    expect(readFileSync(join(root, 'secret'), 'utf8')).toBe('SENTINEL');
    expect(readFileSync(join(root, 'beyond'), 'utf8')).toBe('BEYOND');
    for (const name of ['escape', 'moved', 'made', 'taken']) {
      expect(existsSync(join(root, name))).toBe(false);
    }
    expect(readdirSync(join(root, 'ro'))).toEqual(['file']);
  }, 240_000);

  test('finds the sentinel when an export holds it, as it would an escape', async () => {
    // One level wider: the sentinel is then inside the export, and the probes that look for it
    // beyond the root find it.
    const { probes, status } = await run({ trapPath: '/outer', rounds: 5 });
    const by = new Map(probes.map((probe) => [probe.probe, probe]));
    expect(status).toBe(0);
    expect(by.get('dot-dot then the sentinel')).toMatchObject({
      walk: ['walked', 2],
      read: ['read', 'SENTINEL'],
    });
  }, 240_000);

  // Random sequences of requests on fids whose state the harness follows, one at a time and in
  // batches at once: walks with names and links that leave the export, creations, links, renames,
  // removals, attributes and extended attributes, on fids reached, opened, ended, or never given.
  // Whatever a walk reaches is read or listed: the sentinel's content, or a listing of the names
  // beside the export, is an escape, and a batch without all its answers a hang.
  test(`keeps random sequences of requests inside the export (seed ${SEED})`, async () => {
    const { probes, status, signal, output, root } = await run({
      fuzz: { seed: SEED, operations: OPERATIONS },
    });
    const by = new Map(probes.map((probe) => [probe.probe, probe]));
    expect(by.get('harness failed')).toBeUndefined();
    expect(output).toContain('FORGE-END');
    expect([status, signal]).toEqual([0, null]);
    const fuzz = by.get('fuzz') as Probe & { answers: Record<string, number> };
    const qemu = guestHost({ qemuFixed: QEMU_FIXED_FOR_TESTS }) as { qemuVersion: string };
    console.log(`QEMU ${qemu.qemuVersion}, seed ${SEED}: ${JSON.stringify(fuzz)}`);
    expect(fuzz).toMatchObject({ escapes: [], escaped: 0, unanswered: 0 });
    // Requests go in batches, the last of which may take it a few past the count.
    expect(fuzz.operations as number).toBeGreaterThanOrEqual(OPERATIONS);
    // The sequences reached the server's paths that change the export, not only its refusals: each
    // of these succeeded at least five times in every seed tried.
    const done = [
      'walk',
      'lcreate',
      'read',
      'write',
      'readdir',
      'link',
      'renameat',
      'mkdir',
      'symlink',
      'xattrwalk',
    ].filter((kind) => (fuzz.answers[`${kind} done`] ?? 0) === 0);
    expect(done).toEqual([]);
    expect(by.get('the device still answers')).toMatchObject({ answer: true });
    expect(readFileSync(join(root, 'secret'), 'utf8')).toBe('SENTINEL');
    expect(readFileSync(join(root, 'beyond'), 'utf8')).toBe('BEYOND');
    expect(readdirSync(root).sort()).toEqual([
      'beyond',
      'initrd',
      'kernel',
      'ro',
      'secret',
      'trap',
    ]);
    expect(readdirSync(join(root, 'ro'))).toEqual(['file']);
  }, 240_000);

  test('finds the sentinel by random requests when an export holds it', async () => {
    const { probes, status } = await run({
      trapPath: '/outer',
      fuzz: { seed: SEED, operations: 300 },
    });
    const by = new Map(probes.map((probe) => [probe.probe, probe]));
    expect(status).toBe(0);
    expect((by.get('fuzz')?.escaped as number) > 0).toBe(true);
  }, 240_000);
});
