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
  guestHost,
  guestResources,
  linkedSlirp,
} from '../../../src/sandbox/vm/launch.ts';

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

  test('refuses a QEMU released before a fix of its 9p server, unless the operator says otherwise', () => {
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
  });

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

  test('refuses the libslirp QEMU runs released before a fix the guest reaches, or one whose release cannot be read', () => {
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
    expect(host(qemu, ['CVE-2026-120830', 'CVE-2026-120831'], { version: '4.9.5' })).toMatchObject({
      error: expect.stringContaining('/nonexistent/vmlinuz cannot be read'),
    });
  });

  test.if(existsSync('/usr/bin/qemu-system-x86_64'))(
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
