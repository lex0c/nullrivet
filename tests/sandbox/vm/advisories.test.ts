import { describe, expect, test } from 'bun:test';
import {
  ADVISORIES,
  holdsFix,
  operatorFixes,
  qemuProblem,
  qemuVersion,
} from '../../../src/sandbox/vm/advisories.ts';

const cve = ADVISORIES.find((advisory) => advisory.id === 'CVE-2026-93834');
if (cve === undefined) throw new Error('no advisory for CVE-2026-93834');

describe("QEMU's advisories", () => {
  test('read the version QEMU prints, whatever a distribution adds', () => {
    expect(qemuVersion('QEMU emulator version 11.1.2\nCopyright')).toEqual([11, 1, 2]);
    expect(qemuVersion('QEMU emulator version 10.0.13 (Debian 1:10.0.13+ds-0+deb13u1)')).toEqual([
      10, 0, 13,
    ]);
    expect(qemuVersion('something else')).toBeNull();
  });

  test('hold a fix from its release on each line, and on every line made after it', () => {
    const fixed = (version: [number, number, number]) => holdsFix(version, cve);
    expect([fixed([10, 0, 13]), fixed([10, 0, 14]), fixed([10, 2, 3]), fixed([11, 0, 9])]).toEqual([
      false,
      true,
      false,
      false,
    ]);
    expect([
      fixed([11, 1, 1]),
      fixed([11, 1, 2]),
      fixed([11, 1, 3]),
      fixed([11, 2, 0]),
      fixed([12, 0, 0]),
    ]).toEqual([false, true, true, true, true]);
    expect(fixed([7, 2, 22])).toBe(false);
  });

  test('refuse a QEMU released before a fix, unless the operator says its build holds it', () => {
    expect(qemuProblem([10, 0, 13], [])).toBe(
      "QEMU 10.0.13 predates the fix of CVE-2026-93834, a race of Tlcreate with Twalk or Txattrwalk on one fid, which lets a guest leave its exports, released in 10.0.14 and 11.1.2: update QEMU, or, when the distribution's build holds the fix, say so with --vm-qemu-fixed CVE-2026-93834",
    );
    expect(qemuProblem([11, 1, 2], [])).toBeNull();
    expect(qemuProblem([10, 0, 13], ['CVE-2026-93834'])).toBeNull();
    // The operator's word is recorded only where the release does not show the fix.
    expect(operatorFixes([10, 0, 13], ['CVE-2026-93834'])).toEqual(['CVE-2026-93834']);
    expect(operatorFixes([11, 1, 2], ['CVE-2026-93834'])).toEqual([]);
  });
});
