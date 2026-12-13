import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { machine, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostInventory, versionOf } from '../../src/sandbox/host-inventory.ts';

const dir = mkdtempSync(join(tmpdir(), 'nullrivet-inventory-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const program = (name: string, body: string): string => {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

describe('the version a program reports', () => {
  test('is the first line it prints', () => {
    expect(versionOf(program('tool', 'echo "tool 1.2 (build 3)"; echo second line'))).toBe(
      'tool 1.2 (build 3)',
    );
  });

  test('is the first line of its errors when it prints nothing else', () => {
    expect(versionOf(program('quiet', 'echo "quiet 4" >&2'))).toBe('quiet 4');
  });

  test('says why it is unavailable: a program that fails, prints nothing, or is missing', () => {
    const failing = program('failing', 'exit 3');
    expect(versionOf(failing)).toEqual({ unavailable: `${failing} --version exited with 3` });
    const silent = program('silent', ':');
    expect(versionOf(silent)).toEqual({ unavailable: `${silent} --version printed nothing` });
    expect(versionOf(join(dir, 'absent'))).toMatchObject({
      unavailable: expect.stringContaining(join(dir, 'absent')),
    });
  });
});

describe("the host's inventory", () => {
  test('names the kernel, each program and its version, and the SHA-256 of pasta', () => {
    const pasta = program('pasta', 'echo "pasta 2026_10_02.cba3570"');
    const nft = program('nft', 'echo "nftables v1.1.7 (Commodore Bullmoose #8)"');
    const systemdRun = program('systemd-run', 'echo "systemd 262 (262.2-1)"');
    expect(
      hostInventory(
        { bwrap: '/usr/bin/bwrap', arch: 'x64', version: [0, 13, 1] },
        { pasta, nft },
        systemdRun,
      ),
    ).toEqual({
      kernel: { release: release(), machine: machine() },
      bubblewrap: { path: '/usr/bin/bwrap', version: '0.13.1' },
      pasta: {
        path: pasta,
        version: 'pasta 2026_10_02.cba3570',
        sha256: createHash('sha256').update(readFileSync(pasta)).digest('hex'),
      },
      nft: { path: nft, version: 'nftables v1.1.7 (Commodore Bullmoose #8)' },
      systemd: { path: systemdRun, version: 'systemd 262 (262.2-1)' },
    });
  });

  test('keeps every field when a value cannot be read, and says why', () => {
    const pasta = join(dir, 'no-pasta');
    const nft = program('broken-nft', 'exit 1');
    const inventory = hostInventory(
      { bwrap: '/usr/bin/bwrap', arch: 'x64', version: [0, 10, 0] },
      { pasta, nft },
      null,
    );
    expect(inventory.pasta).toEqual({
      path: pasta,
      version: { unavailable: expect.stringContaining(pasta) },
      sha256: { unavailable: expect.stringContaining(`${pasta} cannot be read`) },
    });
    expect(inventory.nft).toEqual({
      path: nft,
      version: { unavailable: `${nft} --version exited with 1` },
    });
    expect(inventory.systemd).toEqual({
      unavailable: 'systemd-run is not installed in a system directory',
    });
  });
});
