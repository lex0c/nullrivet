import { describe, expect, test } from 'bun:test';
import { guestResources } from '../../../src/sandbox/vm/launch.ts';

const MiB = 1024 * 1024;

describe("the guest's resources", () => {
  test("take the sandbox's memory less QEMU's, up to 4 GiB, and up to four processors", () => {
    expect(guestResources(1024 * MiB, 2)).toEqual({ memoryMiB: 512, cpus: 2 });
    expect(guestResources(64 * 1024 * MiB, 32)).toEqual({ memoryMiB: 4096, cpus: 4 });
    expect(guestResources(768 * MiB, 1)).toEqual({ memoryMiB: 256, cpus: 1 });
  });

  test("refuse a sandbox whose memory holds less than QEMU's and the smallest guest", () => {
    expect(guestResources(640 * MiB, 2)).toEqual({
      error:
        "the sandbox's memory, 640 MiB, holds less than QEMU's 512 MiB and the guest's 256 MiB",
    });
  });
});
