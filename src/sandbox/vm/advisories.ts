// Flaws of QEMU's 9p server that let a guest leave its exports, by the releases that fixed them.
// The guest runs untrusted code, and its exports are the host's files: a QEMU released before such
// a fix is refused. Distributions often carry a fix in a release whose number predates it, which
// the version cannot show: the operator who checked says so, by the flaw's identifier, and the
// session records it.

export interface Advisory {
  id: string;
  what: string;
  // The first fixed release of each line that has one, and the first line made after the fix,
  // which holds it from the start.
  fixedIn: readonly (readonly [number, number, number])[];
  fixedFromLine: readonly [number, number];
}

export const ADVISORIES: readonly Advisory[] = [
  {
    id: 'CVE-2026-93834',
    what: 'a race of Tlcreate with Twalk or Txattrwalk on one fid, which lets a guest leave its exports',
    fixedIn: [
      [10, 0, 14],
      [11, 1, 2],
    ],
    fixedFromLine: [11, 2],
  },
];

export type QemuVersion = readonly [number, number, number];

// The version `qemu --version` prints first, whatever a distribution adds after it.
export const qemuVersion = (output: string): QemuVersion | null => {
  const match = /QEMU emulator version (\d+)\.(\d+)\.(\d+)/.exec(output);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
};

const atLeast = (version: QemuVersion, floor: readonly number[]): boolean => {
  for (const [index, part] of floor.entries()) {
    const own = version[index] ?? 0;
    if (own !== part) return own > part;
  }
  return true;
};

export const holdsFix = (version: QemuVersion, advisory: Advisory): boolean =>
  atLeast(version, advisory.fixedFromLine) ||
  advisory.fixedIn.some(
    ([major, minor, patch]) => version[0] === major && version[1] === minor && version[2] >= patch,
  );

const shown = (version: QemuVersion): string => version.join('.');

// Why a QEMU of `version` cannot run a guest, or null: the flaws its release does not hold the fix
// of, but for those the operator says its build does.
export const qemuProblem = (
  version: QemuVersion,
  fixedByOperator: readonly string[],
): string | null => {
  const missing = ADVISORIES.filter(
    (advisory) => !holdsFix(version, advisory) && !fixedByOperator.includes(advisory.id),
  );
  if (missing.length === 0) return null;
  return missing
    .map(
      (advisory) =>
        `QEMU ${shown(version)} predates the fix of ${advisory.id}, ${advisory.what}, released in ${advisory.fixedIn.map((fixed) => fixed.join('.')).join(' and ')}: update QEMU, or, when the distribution's build holds the fix, say so with --vm-qemu-fixed ${advisory.id}`,
    )
    .join('; ');
};

// The identifiers the operator says are fixed that this QEMU's release does not show fixed: the
// operator's word, which the session states and the evidence records.
export const operatorFixes = (version: QemuVersion, fixedByOperator: readonly string[]): string[] =>
  ADVISORIES.filter(
    (advisory) => fixedByOperator.includes(advisory.id) && !holdsFix(version, advisory),
  ).map((advisory) => advisory.id);

export const ADVISORY_ID = /^CVE-\d{4}-\d{4,}$/;
