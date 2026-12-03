import { describe, expect, test } from 'bun:test';
import {
  ADVISORIES,
  advisoryProblem,
  holdsFix,
  operatorFixes,
  qemuVersion,
  slirpVersion,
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

  test('take a development build or a release candidate as the release it follows', () => {
    const fixed = (version: [number, number, number]) => holdsFix(version, cve);
    // 11.1.50 is the development tree after 11.1.0, 11.1.90 the first candidate of 11.2.0: neither
    // holds the fix released in 11.1.2. The tree after 11.2.0 holds what 11.2.0 does.
    expect([
      fixed([11, 1, 50]),
      fixed([11, 1, 90]),
      fixed([11, 2, 50]),
      fixed([10, 0, 90]),
    ]).toEqual([false, false, true, false]);
    const inRelease = ADVISORIES.find((advisory) => advisory.id === 'CVE-2026-63318');
    if (inRelease === undefined) throw new Error('no advisory for CVE-2026-63318');
    // A fix released in 11.1.0 itself is in what follows it.
    expect(holdsFix([11, 1, 50], inRelease)).toBe(true);
    expect(holdsFix([11, 0, 90], inRelease)).toBe(false);
    const others = ADVISORIES.filter(
      (advisory) => advisory.program === 'QEMU' && advisory.id !== 'CVE-2026-93834',
    ).map((advisory) => advisory.id);
    expect(advisoryProblem('QEMU', { version: [11, 1, 50] }, others)).toStartWith(
      'QEMU 11.1.50, a development build or a release candidate taken as 11.1.0, predates the fix of CVE-2026-93834,',
    );
  });

  test('refuse a QEMU released before a fix, unless the operator says its build holds it', () => {
    // Every other flaw of QEMU said fixed, the message names the one left.
    const others = ADVISORIES.filter(
      (advisory) => advisory.program === 'QEMU' && advisory.id !== 'CVE-2026-93834',
    ).map((advisory) => advisory.id);
    expect(advisoryProblem('QEMU', { version: [10, 0, 13] }, others)).toBe(
      "QEMU 10.0.13 predates the fix of CVE-2026-93834, a race of Tlcreate with Twalk or Txattrwalk on one fid, which lets a guest leave its exports, released in 10.0.14 and 11.1.2: update QEMU, or, when the distribution's build holds the fix, say so with --vm-qemu-fixed CVE-2026-93834",
    );
    expect(advisoryProblem('QEMU', { version: [11, 1, 2] }, [])).toBeNull();
    expect(
      advisoryProblem('QEMU', { version: [10, 0, 13] }, [...others, 'CVE-2026-93834']),
    ).toBeNull();
    // Several at once, named together, with what to say for all of them.
    const several = advisoryProblem('QEMU', { version: [10, 0, 14] }, []) ?? '';
    expect(several).toStartWith('QEMU 10.0.14 predates the fixes of 8 flaws: CVE-2026-63318');
    expect(several).toEndWith(
      '--vm-qemu-fixed CVE-2026-63318,CVE-2026-48004,CVE-2026-63320,CVE-2026-63321,CVE-2026-66022,CVE-2026-16457,CVE-2026-50626,CVE-2026-135813',
    );
    // The operator's word is recorded only where the release does not show the fix.
    expect(operatorFixes('QEMU', { version: [10, 0, 13] }, ['CVE-2026-93834'])).toEqual([
      'CVE-2026-93834',
    ]);
    expect(operatorFixes('QEMU', { version: [11, 1, 2] }, ['CVE-2026-93834'])).toEqual([]);
  });
});

describe("libslirp's advisories", () => {
  test('read the release libslirp gives', () => {
    expect(slirpVersion('4.9.5')).toEqual([4, 9, 5]);
    expect(slirpVersion('4.10.0-rc1')).toEqual([4, 10, 0]);
    expect(slirpVersion('libslirp')).toBeNull();
  });

  test('refuse a libslirp released before a fix the guest reaches, unless the operator says its build holds it', () => {
    const slirp = ADVISORIES.filter((advisory) => advisory.program === 'libslirp').map(
      (advisory) => advisory.id,
    );
    expect(slirp).toEqual(['CVE-2026-9539', 'CVE-2026-120830', 'CVE-2026-120831']);
    const problem = advisoryProblem('libslirp', { version: [4, 9, 5] }, []) ?? '';
    expect(problem).toContain('libslirp 4.9.5 predates the fixes of 2 flaws: CVE-2026-120830');
    expect(problem).toContain('CVE-2026-120831');
    expect(problem).not.toContain('CVE-2026-9539');
    expect(advisoryProblem('libslirp', { version: [4, 9, 7] }, [])).toBeNull();
    expect(advisoryProblem('libslirp', { version: [4, 10, 0] }, [])).toBeNull();
    expect(advisoryProblem('libslirp', { version: [4, 8, 0] }, [])).toContain('CVE-2026-9539');
    expect(
      advisoryProblem('libslirp', { version: [4, 9, 5] }, ['CVE-2026-120830', 'CVE-2026-120831']),
    ).toBeNull();
    expect(
      operatorFixes('libslirp', { version: [4, 9, 5] }, ['CVE-2026-120830', 'CVE-2026-93834']),
    ).toEqual(['CVE-2026-120830']);
    // The flaws of one program are not the other's to refuse.
    expect(advisoryProblem('QEMU', { version: [11, 1, 2] }, [])).toBeNull();
  });

  test('take a release that cannot be read as one that shows no fix, saying why', () => {
    const problem = advisoryProblem(
      'libslirp',
      { unknown: 'QEMU loads no libslirp as a library' },
      [],
    );
    expect(problem).toContain(
      'the release of libslirp cannot be read, QEMU loads no libslirp as a library, so it shows no fix of 3 flaws: CVE-2026-9539',
    );
    expect(
      advisoryProblem('libslirp', { unknown: 'none' }, [
        'CVE-2026-9539',
        'CVE-2026-120830',
        'CVE-2026-120831',
      ]),
    ).toBeNull();
    expect(operatorFixes('libslirp', { unknown: 'none' }, ['CVE-2026-9539'])).toEqual([
      'CVE-2026-9539',
    ]);
  });
});

describe("QEMU's advisories of its memory", () => {
  test('refuse the 10.0 line for CVE-2026-135813, whose fix only 11.1 holds, unless the operator says otherwise', () => {
    const others = ADVISORIES.filter(
      (advisory) => advisory.program === 'QEMU' && advisory.id !== 'CVE-2026-135813',
    ).map((advisory) => advisory.id);
    expect(advisoryProblem('QEMU', { version: [10, 0, 14] }, others)).toContain(
      'QEMU 10.0.14 predates the fix of CVE-2026-135813',
    );
    expect(
      advisoryProblem('QEMU', { version: [10, 0, 14] }, [...others, 'CVE-2026-135813']),
    ).toBeNull();
    expect(advisoryProblem('QEMU', { version: [11, 0, 5] }, ['CVE-2026-93834'])).toContain(
      'CVE-2026-135813',
    );
    expect(advisoryProblem('QEMU', { version: [11, 1, 2] }, [])).toBeNull();
    expect(advisoryProblem('QEMU', { version: [12, 0, 0] }, [])).toBeNull();
  });
});
