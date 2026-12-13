import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADVISORIES } from '../../../src/sandbox/vm/advisories.ts';
import {
  firmwareOf,
  firmwareWarnings,
  guestHost,
  guestResources,
  hostProcessor,
  linkedSlirp,
  processorWarnings,
} from '../../../src/sandbox/vm/launch.ts';
import { systemFilesTestsRun } from '../../helpers/sandbox.ts';

const MiB = 1024 * 1024;

describe("the guest's resources", () => {
  // The sandbox's /tmp of 1024 MiB, home of 256 MiB and project's writes of a quarter of the limit
  // are memory of the same limit.
  test("take the sandbox's memory less QEMU's and its storage, up to 4 GiB, and up to four processors", () => {
    expect(guestResources(3072 * MiB, 2)).toEqual({ memoryMiB: 512, cpus: 2 });
    expect(guestResources(64 * 1024 * MiB, 32)).toEqual({ memoryMiB: 4096, cpus: 4 });
    expect(guestResources(2730 * MiB, 1)).toEqual({ memoryMiB: 256, cpus: 1 });
    expect(guestResources(7850 * MiB, 1)).toEqual({ memoryMiB: 4096, cpus: 1 });
    expect(guestResources(7849 * MiB, 1)).toEqual({ memoryMiB: 4095, cpus: 1 });
  });

  test("refuse a sandbox whose memory holds less than QEMU's, its storage, and the smallest guest", () => {
    expect(guestResources(2729 * MiB, 2)).toEqual({
      error:
        "the sandbox's memory, 2729 MiB, holds less than QEMU's 512 MiB, the 1962 MiB of the sandbox's /tmp, home and project's writes, and the guest's 256 MiB",
    });
  });
});

describe("the host's processor", () => {
  // A copy of the kernel's sysfs for processors, of the files given.
  const sysfs = (files: Record<string, string>): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-cpu-')));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    return dir;
  };
  const L1TF = 'Mitigation: PTE Inversion; VMX: conditional cache flushes, SMT vulnerable';

  test('is read as its kernel reports it, and warned of by the flaws open between the threads of a core', () => {
    const dir = sysfs({
      'smt/control': 'on\n',
      'vulnerabilities/mds': 'Mitigation: Clear CPU buffers; SMT vulnerable\n',
      'vulnerabilities/l1tf': `${L1TF}\n`,
      'vulnerabilities/meltdown': 'Mitigation: PTI\n',
    });
    try {
      const processor = hostProcessor(dir);
      expect(processor).toEqual({
        smt: 'on',
        vulnerabilities: {
          l1tf: L1TF,
          mds: 'Mitigation: Clear CPU buffers; SMT vulnerable',
          meltdown: 'Mitigation: PTI',
        },
      });
      // With core scheduling, what stays open is the host kernel's work on the core's other
      // threads; without it, every process that runs there.
      const shared =
        "the host's processor runs more than one thread per core, and its kernel reports l1tf, mds open between them";
      const turnOff =
        "turning SMT off, by the kernel's nosmt option or by writing off to /sys/devices/system/cpu/smt/control, closes what is open between the threads, not the need for the kernel's other mitigations of these flaws";
      expect(processorWarnings(processor, null)).toEqual([
        `${shared}: core scheduling keeps every other process off a core while the guest runs on it, but the host kernel's own work on the core's other threads, such as its interrupts, stays open to the guest's code; ${turnOff}`,
      ]);
      expect(processorWarnings(processor, 'the kernel was built without core scheduling')).toEqual([
        `${shared}: the guest's code may read what another process holds on the same core, which core scheduling would prevent, but the kernel was built without core scheduling; ${turnOff}`,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is warned of as unchecked where the kernel cannot see the physical cores, as a virtual machine's", () => {
    const guest = sysfs({
      'smt/control': 'notsupported\n',
      'vulnerabilities/mds': 'Mitigation: Clear CPU buffers; SMT Host state unknown\n',
      'vulnerabilities/mmio_stale_data': 'Mitigation: Clear CPU buffers; SMT Host state unknown\n',
      'vulnerabilities/meltdown': 'Not affected\n',
    });
    try {
      const unchecked =
        'the kernel cannot see the processor of the host it runs on, as under another hypervisor: whether mds, mmio_stale_data are open between the threads of a physical core cannot be checked';
      expect(processorWarnings(hostProcessor(guest), null)).toEqual([
        `${unchecked}, and core scheduling separates the virtual processors, not the physical ones`,
      ]);
      expect(
        processorWarnings(hostProcessor(guest), 'the processor runs one thread per core'),
      ).toEqual([unchecked]);
    } finally {
      rmSync(guest, { recursive: true, force: true });
    }
  });

  test('is warned of for nothing with SMT off, and recorded as unknown where its kernel gives nothing', () => {
    const off = sysfs({
      'smt/control': 'off\n',
      'vulnerabilities/mds': 'Mitigation: Clear CPU buffers; SMT disabled\n',
      'vulnerabilities/l1tf': 'Mitigation: PTE Inversion; VMX: cache flushes, SMT disabled\n',
      'vulnerabilities/sealed': 'Not affected\n',
    });
    try {
      chmodSync(join(off, 'vulnerabilities/sealed'), 0o000);
      const processor = hostProcessor(off);
      expect(processor.smt).toBe('off');
      // Root reads a file whatever its mode.
      if (process.getuid?.() !== 0) expect(processor.vulnerabilities?.sealed).toBeNull();
      expect(processorWarnings(processor, null)).toEqual([]);
      const none = hostProcessor(join(off, 'none'));
      expect(none).toEqual({ smt: null, vulnerabilities: null });
      expect(processorWarnings(none, 'core scheduling is a feature of Linux')).toEqual([]);
    } finally {
      rmSync(off, { recursive: true, force: true });
    }
  });
});

describe.if(process.platform === 'linux')("the guest's firmware", () => {
  test('is each file found in the first data directory QEMU lists, or why it was not', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-firmware-')));
    try {
      const data = join(dir, 'share');
      const other = join(dir, 'other');
      for (const directory of [data, other]) mkdirSync(directory);
      writeFileSync(join(data, 'bios-256k.bin'), 'bios');
      writeFileSync(join(other, 'bios-256k.bin'), 'another bios');
      writeFileSync(join(other, 'linuxboot_dma.bin'), 'rom');
      chmodSync(join(other, 'linuxboot_dma.bin'), 0o000);
      const qemu = join(dir, 'qemu');
      writeFileSync(qemu, `#!/bin/sh\necho ${data}\necho ${other}\n`, { mode: 0o755 });
      expect(firmwareOf(qemu)).toEqual({
        directories: [data, other],
        files: [
          {
            name: 'bios-256k.bin',
            path: join(data, 'bios-256k.bin'),
            sha256: new Bun.CryptoHasher('sha256').update('bios').digest('hex'),
          },
          {
            name: 'linuxboot_dma.bin',
            path: join(other, 'linuxboot_dma.bin'),
            missing: expect.stringContaining('it cannot be read'),
          },
        ],
      });
      // A QEMU that lists no directory, and one whose listing fails, are told apart.
      expect(firmwareOf('/usr/bin/true').files).toEqual([
        { name: 'bios-256k.bin', missing: "in none of QEMU's data directories" },
        { name: 'linuxboot_dma.bin', missing: "in none of QEMU's data directories" },
      ]);
      expect(firmwareOf('/usr/bin/false')).toEqual({
        directories: [],
        files: [
          {
            name: 'bios-256k.bin',
            missing:
              "/usr/bin/false -L help could not list QEMU's data directories: it exited with 1",
          },
          {
            name: 'linuxboot_dma.bin',
            missing:
              "/usr/bin/false -L help could not list QEMU's data directories: it exited with 1",
          },
        ],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('warns of each file the start could not identify, with why, and of none it identified', () => {
    expect(
      firmwareWarnings({
        directories: ['/usr/share/qemu'],
        files: [
          { name: 'bios-256k.bin', path: '/usr/share/qemu/bios-256k.bin', sha256: 'a'.repeat(64) },
          { name: 'linuxboot_dma.bin', missing: "in none of QEMU's data directories" },
        ],
      }),
    ).toEqual([
      "QEMU's firmware linuxboot_dma.bin was not identified, in none of QEMU's data directories: the evidence does not say which file runs in the guest before its kernel, which QEMU may still find and load",
    ]);
    expect(
      firmwareWarnings({
        directories: [],
        files: [{ name: 'bios-256k.bin', path: '/x', sha256: 'b'.repeat(64) }],
      }),
    ).toEqual([]);
  });
});

describe.if(process.platform === 'linux' && process.arch === 'x64')("the guest's host", () => {
  // Any executable only root can replace stands for QEMU, and /dev/null for KVM: what is under
  // test is the version's check.
  const host = (
    printed: string,
    qemuFixed: string[] = [],
    slirp: { version: string } | { unknown: string } = { version: '4.9.7' },
  ) =>
    guestHost({
      kvm: '/dev/null',
      qemuLocations: ['/usr/bin/true'],
      qemuFixed,
      versionOf: () => printed,
      slirpOf: () => slirp,
      kernel: '/nonexistent/vmlinuz',
    });

  test.if(systemFilesTestsRun)(
    'refuses a QEMU released before a fix of its 9p server, unless the operator says otherwise',
    () => {
      expect(host('QEMU emulator version 10.0.13 (Debian 1:10.0.13+ds-0+deb13u1)')).toMatchObject({
        error: expect.stringContaining('QEMU 10.0.13 predates the fixes of 11 flaws:'),
      });
      // Past the version's check, the next requirement speaks: the kernel.
      expect(host('QEMU emulator version 11.1.2')).toMatchObject({
        error: expect.stringContaining('/nonexistent/vmlinuz cannot be read'),
      });
      const qemuFlaws = ADVISORIES.filter((advisory) => advisory.program === 'QEMU').map(
        (advisory) => advisory.id,
      );
      expect(host('QEMU emulator version 10.0.13', qemuFlaws)).toMatchObject({
        error: expect.stringContaining('/nonexistent/vmlinuz cannot be read'),
      });
      expect(host('no version here')).toMatchObject({
        error: expect.stringContaining('does not tell its version'),
      });
    },
  );

  test('refuses to run the guest as root, whose ids would own its kernel settings', () => {
    for (const user of [
      { uid: 0, gid: 1000 },
      { uid: 1000, gid: 0 },
    ]) {
      expect(
        guestHost({
          kvm: '/dev/null',
          qemuLocations: ['/usr/bin/true'],
          versionOf: () => 'QEMU emulator version 11.1.2',
          slirpOf: () => ({ version: '4.9.7' }),
          user,
        }),
      ).toMatchObject({
        error: expect.stringContaining('the virtual machine does not run as root'),
      });
    }
  });

  test.if(systemFilesTestsRun)(
    'refuses the libslirp QEMU runs released before a fix the guest reaches, or one whose release cannot be read',
    () => {
      const qemu = 'QEMU emulator version 11.1.2';
      expect(host(qemu, [], { version: '4.9.5' })).toMatchObject({
        error: expect.stringContaining(
          'libslirp 4.9.5 predates the fixes of 2 flaws: CVE-2026-120830',
        ),
      });
      expect(host(qemu, [], { unknown: 'QEMU loads no libslirp as a library' })).toMatchObject({
        error: expect.stringContaining(
          'the release of libslirp cannot be read, QEMU loads no libslirp',
        ),
      });
      expect(host(qemu, [], { version: 'not a release' })).toMatchObject({
        error: expect.stringContaining('the release of libslirp cannot be read, libslirp gives'),
      });
      expect(
        host(qemu, ['CVE-2026-120830', 'CVE-2026-120831'], { version: '4.9.5' }),
      ).toMatchObject({
        error: expect.stringContaining('/nonexistent/vmlinuz cannot be read'),
      });
    },
  );

  test.if(systemFilesTestsRun && existsSync('/usr/bin/qemu-system-x86_64'))(
    "reads the release of the libslirp this host's QEMU loads",
    () => {
      const slirp = linkedSlirp('/usr/bin/qemu-system-x86_64');
      console.log(`libslirp of this host's QEMU: ${JSON.stringify(slirp)}`);
      if ('version' in slirp) {
        expect(slirp.version).toMatch(/^\d+\.\d+\.\d+/);
        expect(slirp.path).toMatch(/^\/(usr|lib|lib64)\//);
      } else expect(slirp.unknown).toBe('QEMU loads no libslirp as a library');
    },
  );
});
