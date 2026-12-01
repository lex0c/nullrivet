import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { seccompProgram } from '../../../src/sandbox/seccomp.ts';
import { type CpioEntry, cpioArchive } from '../../../src/sandbox/vm/cpio.ts';
import {
  type InitPlan,
  initProgram,
  MS_NOSUID,
  PLAN_ADDRESS,
} from '../../../src/sandbox/vm/init.ts';
import { INIT_CODE } from '../../../src/sandbox/vm/init-code.ts';
import { hostKernel } from '../../../src/sandbox/vm/kernel.ts';
import { guestHost } from '../../../src/sandbox/vm/launch.ts';
import { addAddress, addDefaultRoute, linkUp } from '../../../src/sandbox/vm/netlink.ts';
import { MACHINE } from '../../../src/sandbox/vm/qemu.ts';
import { QEMU_FIXED_FOR_TESTS, vmTestsRun } from '../../helpers/sandbox.ts';
import { elfSegments, initPlanOf } from './readers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PLAN: InitPlan = {
  early: [{ source: 'proc', target: '/proc', type: 'proc', flags: MS_NOSUID, data: '' }],
  directories: [{ path: '/dev/pts', mode: 0o755 }],
  devices: [
    { source: 'devpts', target: '/dev/pts', type: 'devpts', flags: MS_NOSUID, data: 'mode=620' },
  ],
  links: [{ target: '/proc/self/fd', path: '/dev/fd' }],
  modules: [
    { path: '/modules/netfs.ko', flags: 0 },
    { path: '/modules/9p.ko.xz', flags: 4 },
  ],
  mounts: [
    { source: 'usr', target: '/usr', type: '9p', flags: 7, data: 'trans=virtio,version=9p2000.L' },
  ],
  checks: [
    { path: '/sys/class/virtio-ports/vport0p1/name', content: Buffer.from('nullrivet.in\n') },
  ],
  writes: [{ path: '/proc/sys/kernel/modules_disabled', content: Buffer.from('1\n') }],
  netlink: [linkUp(1, 1)],
  ports: { in: '/dev/vport0p1', out: '/dev/vport0p2' },
  worker: {
    path: '/.nullrivet-worker/nullrivet',
    argv: ['/.nullrivet-worker/nullrivet', '--nullrivet-sandbox-worker', '--tools', 'bash'],
    env: { PATH: '/usr/bin', HOME: '/home/ana' },
    cwd: '/home/ana/app',
    uid: 1000,
    gid: 1001,
    seccomp: Buffer.from('0600000000000000060000000000ff7f', 'hex'),
  },
};

describe("the guest's init", () => {
  test('is a static x86-64 program: its code executable, its plan read-only, its stack not executable', () => {
    const elf = initProgram(PLAN);
    const [code, plan, stack] = elfSegments(elf);
    expect(code).toMatchObject({ type: 1, flags: 5, offset: 0, address: 0x400000 });
    expect(elf.readBigUInt64LE(24)).toBe(BigInt(0x400000 + 64 + 3 * 56));
    expect(elf.subarray(64 + 3 * 56, 64 + 3 * 56 + INIT_CODE.length)).toEqual(INIT_CODE);
    expect(plan).toMatchObject({ type: 1, flags: 4, address: PLAN_ADDRESS });
    expect((plan?.offset ?? 1) % 0x1000).toBe(0);
    expect(plan?.size).toBe(plan?.memory);
    expect(stack).toMatchObject({ type: 0x6474e551, flags: 6 });
  });

  test('holds the plan it was given, every pointer inside it', () => {
    expect(initPlanOf(initProgram(PLAN))).toEqual(PLAN);
  });

  test('refuses what the init could not be given', () => {
    expect(() => initProgram({ ...PLAN, ports: { in: '/dev/a\0b', out: '/dev/c' } })).toThrow(
      "the guest's init cannot be given",
    );
    expect(() => initProgram({ ...PLAN, worker: { ...PLAN.worker, uid: -1 } })).toThrow(
      "the guest's worker cannot run as -1",
    );
    expect(() => initProgram({ ...PLAN, worker: { ...PLAN.worker, gid: 0 } })).toThrow(
      "the guest's worker cannot run as 0",
    );
    for (const seccomp of [Buffer.alloc(0), Buffer.alloc(12), Buffer.alloc(8 * 4097)]) {
      expect(() => initProgram({ ...PLAN, worker: { ...PLAN.worker, seccomp } })).toThrow(
        "the guest's worker cannot run under a filter of",
      );
    }
  });

  const tools = ['as', 'ld', 'objcopy'].every(
    (tool) => spawnSync(tool, ['--version']).status === 0,
  );
  test.if(process.arch === 'x64' && tools)('is the code of its source, assembled again', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nullrivet-init-'));
    dirs.push(dir);
    const source = join(import.meta.dir, '../../../src/sandbox/vm/init.s');
    for (const [tool, ...args] of [
      ['as', '-o', join(dir, 'init.o'), source],
      ['ld', '-static', '-nostdlib', '-o', join(dir, 'init'), join(dir, 'init.o')],
      ['objcopy', '-O', 'binary', '-j', '.text', join(dir, 'init'), join(dir, 'code')],
    ] as [string, ...string[]][]) {
      const run = spawnSync(tool, args);
      expect(run.stderr.toString()).toBe('');
      expect(run.status).toBe(0);
    }
    const assembled = readFileSync(join(dir, 'code'));
    // On a change to the source, the new bytes to embed.
    if (!assembled.equals(INIT_CODE)) console.error(assembled.toString('base64'));
    expect(assembled.equals(INIT_CODE)).toBe(true);
  });
});

describe("the guest's network requests", () => {
  test('bring a link up, with an acknowledgement asked for', () => {
    expect(linkUp(2, 7).toString('hex')).toBe(
      // nlmsghdr: length 32, RTM_NEWLINK, REQUEST|ACK, sequence 7, port 0;
      // ifinfomsg: AF_UNSPEC, index 2, flags and change IFF_UP.
      '20000000100005000700000000000000' + '00000000020000000100000001000000',
    );
  });

  test('add an address and a default route, for IPv4 and IPv6', () => {
    expect(addAddress(2, '10.0.3.15', 24, 3).toString('hex')).toBe(
      // nlmsghdr: length 40, RTM_NEWADDR, REQUEST|ACK|EXCL|CREATE, sequence 3;
      // ifaddrmsg: AF_INET, /24, no flags, universe, index 2; IFA_LOCAL and IFA_ADDRESS.
      '28000000140005060300000000000000' +
        '0218000002000000' +
        '080002000a00030f' +
        '080001000a00030f',
    );
    const six = addAddress(2, 'fd00:3::15', 64, 4);
    expect(six.readUInt8(16)).toBe(10);
    expect(six.readUInt8(18)).toBe(0x02);
    expect(six.subarray(28, 44).toString('hex')).toBe('fd000003000000000000000000000015');
    const route = addDefaultRoute(2, '10.0.3.2', 5);
    expect(route.readUInt16LE(4)).toBe(24);
    expect(route.subarray(16, 28).toString('hex')).toBe('020000' + '00' + 'fe030001' + '00000000');
    expect(route.subarray(28).toString('hex')).toBe('080005000a000302' + '0800040002000000');
    expect(() => addDefaultRoute(2, 'gateway', 6)).toThrow('gateway is not an IP address');
    // An IPv6 address written with an IPv4 tail.
    expect(addAddress(2, '::ffff:10.0.3.2', 96, 7).subarray(28, 44).toString('hex')).toBe(
      '00000000000000000000ffff0a000302',
    );
  });
});

// A worker that says whether it leads a session of its own, then exits with the status a child
// that cannot run the worker exits with.
const WORKER_SOURCE = `
    .globl _start
    .text
_start:
    mov $124, %eax
    xor %edi, %edi
    syscall
    mov %rax, %rbx
    mov $39, %eax
    syscall
    lea own(%rip), %rsi
    mov $shared - own, %edx
    cmp %rax, %rbx
    je say
    lea shared(%rip), %rsi
    mov $end - shared, %edx
say:
    mov $1, %eax
    mov $2, %edi
    syscall
    mov $231, %eax
    mov $127, %edi
    syscall
own:    .ascii "WORKER leads its session\\n"
shared: .ascii "WORKER shares a session\\n"
end:
`;

const linkable = ['as', 'ld'].every((tool) => spawnSync(tool, ['--version']).status === 0);
// Where the virtual machine tests are required, a host that lacks what this needs fails them.
const boots =
  vmTestsRun &&
  ((process.arch === 'x64' && linkable) || process.env.NULLRIVET_TEST_REQUIRE_VM === '1');

describe.if(boots)("the guest's init, booted", () => {
  const worker = (): Buffer => {
    const dir = mkdtempSync(join(tmpdir(), 'nullrivet-init-worker-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'worker.s'), WORKER_SOURCE);
    for (const [tool, ...args] of [
      ['as', '-o', join(dir, 'worker.o'), join(dir, 'worker.s')],
      ['ld', '-static', '-nostdlib', '-o', join(dir, 'worker'), join(dir, 'worker.o')],
    ] as [string, ...string[]][]) {
      const run = spawnSync(tool, args);
      if (run.status !== 0) throw new Error(`${tool}: ${run.stderr.toString()}`);
    }
    return readFileSync(join(dir, 'worker'));
  };

  // Boots the init with nothing to prepare, the ports on /dev/null, and the worker at `path`:
  // QEMU's status and what the guest wrote to its console.
  const boot = async (path: string): Promise<{ status: number | null; console: string }> => {
    const guest = guestHost({ qemuFixed: QEMU_FIXED_FOR_TESTS });
    if ('error' in guest) throw new Error(guest.error);
    const kernel = hostKernel(release());
    if ('error' in kernel) throw new Error(kernel.error);
    const dir = mkdtempSync(join(tmpdir(), 'nullrivet-init-boot-'));
    dirs.push(dir);
    const plan: InitPlan = {
      early: [],
      directories: [],
      devices: [],
      links: [],
      modules: [],
      mounts: [],
      checks: [],
      writes: [],
      netlink: [],
      ports: { in: '/dev/null', out: '/dev/null' },
      worker: {
        path,
        argv: [path],
        env: {},
        cwd: '/',
        uid: 1000,
        gid: 1000,
        seccomp: seccompProgram('x64'),
      },
    };
    const archive: CpioEntry[] = [
      { kind: 'directory', path: '.', mode: 0o755 },
      { kind: 'directory', path: 'dev', mode: 0o755 },
      { kind: 'char', path: 'dev/console', mode: 0o600, major: 5, minor: 1 },
      { kind: 'char', path: 'dev/null', mode: 0o666, major: 1, minor: 3 },
      { kind: 'file', path: 'init', mode: 0o755, data: initProgram(plan) },
      { kind: 'file', path: 'worker', mode: 0o755, data: worker() },
    ];
    writeFileSync(join(dir, 'kernel'), kernel.image, { mode: 0o600 });
    writeFileSync(join(dir, 'initrd'), cpioArchive(archive), { mode: 0o600 });
    const child = spawn(
      guest.qemu,
      [
        '-nodefaults',
        '-no-user-config',
        '-display',
        'none',
        '-monitor',
        'none',
        '-no-reboot',
        '-machine',
        MACHINE,
        '-cpu',
        'host,vmx=off,svm=off',
        '-m',
        '256',
        '-kernel',
        join(dir, 'kernel'),
        '-initrd',
        join(dir, 'initrd'),
        '-append',
        'console=ttyS0 panic=-1 rdinit=/init quiet loglevel=4',
        '-device',
        'isa-debug-exit,iobase=0x501,iosize=0x01',
        '-chardev',
        'socket,id=console,fd=2',
        '-serial',
        'chardev:console',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    const status = await new Promise<number | null>((resolve) =>
      child.once('close', (code) => resolve(code)),
    );
    clearTimeout(timer);
    return { status, console: output };
  };

  test('powers the guest off when the worker exits, whatever its status, the start not failed', async () => {
    const { status, console } = await boot('/worker');
    expect(console).toContain('WORKER leads its session');
    expect(console).not.toContain('nullrivet init:');
    expect(status).toBe(0);
  }, 90_000);

  test('fails the start when its child cannot run the worker, and says why', async () => {
    const { status, console } = await boot('/missing');
    expect(console).toContain('nullrivet init: cannot run the worker: /missing (error 2)');
    // QEMU's debug-exit device, written 1: (1 << 1) | 1.
    expect(status).toBe(3);
  }, 90_000);
});
