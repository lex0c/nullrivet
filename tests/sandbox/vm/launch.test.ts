import { describe, expect, test } from 'bun:test';
import { guestHost, guestResources } from '../../../src/sandbox/vm/launch.ts';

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

describe.if(process.platform === 'linux' && process.arch === 'x64')("the guest's host", () => {
  // Any executable only root can replace stands for QEMU, and /dev/null for KVM: what is under
  // test is the version's check.
  const host = (printed: string, qemuFixed: string[] = []) =>
    guestHost({
      kvm: '/dev/null',
      qemuLocations: ['/usr/bin/true'],
      qemuFixed,
      versionOf: () => printed,
      kernel: '/nonexistent/vmlinuz',
    });

  test('refuses a QEMU released before a fix of its 9p server, unless the operator says otherwise', () => {
    expect(host('QEMU emulator version 10.0.13 (Debian 1:10.0.13+ds-0+deb13u1)')).toMatchObject({
      error: expect.stringContaining('QEMU 10.0.13 predates the fix of CVE-2026-93834'),
    });
    // Past the version's check, the next requirement speaks: the kernel.
    expect(host('QEMU emulator version 11.1.2')).toMatchObject({
      error: expect.stringContaining('/nonexistent/vmlinuz cannot be read'),
    });
    expect(host('QEMU emulator version 10.0.13', ['CVE-2026-93834'])).toMatchObject({
      error: expect.stringContaining('/nonexistent/vmlinuz cannot be read'),
    });
    expect(host('no version here')).toMatchObject({
      error: expect.stringContaining('does not tell its version'),
    });
  });
});
