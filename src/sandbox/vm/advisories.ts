// Flaws that let a guest leave its exports or reach QEMU's memory, of QEMU and of the libslirp its
// user networking runs, by the releases that fixed them. The guest runs untrusted code, and its
// exports are the host's files: a release before such a fix is refused. Distributions often carry a
// fix in a release whose number predates it, which the version cannot show: the operator who
// checked says so, by the flaw's identifier, and the session records it.

export type Program = 'QEMU' | 'libslirp';

export interface Advisory {
  id: string;
  program: Program;
  what: string;
  // The first fixed release of each line that has one, and the first line made after the fix,
  // which holds it from the start.
  fixedIn: readonly (readonly [number, number, number])[];
  fixedFromLine: readonly [number, number];
}

export const ADVISORIES: readonly Advisory[] = [
  {
    id: 'CVE-2026-93834',
    program: 'QEMU',
    what: 'a race of Tlcreate with Twalk or Txattrwalk on one fid, which lets a guest leave its exports',
    fixedIn: [
      [10, 0, 14],
      [11, 1, 2],
    ],
    fixedFromLine: [11, 2],
  },
  {
    id: 'CVE-2026-135813',
    program: 'QEMU',
    what: "a guest with root makes QEMU copy parts of its memory into the guest's",
    fixedIn: [[11, 1, 0]],
    fixedFromLine: [11, 2],
  },
  {
    id: 'CVE-2026-9539',
    program: 'libslirp',
    what: "TCP urgent data, which lets a guest with root read QEMU's memory",
    fixedIn: [[4, 9, 2]],
    fixedFromLine: [4, 10],
  },
  {
    id: 'CVE-2026-120830',
    program: 'libslirp',
    what: "an ICMP error built past the end of the packet it quotes, which returns QEMU's memory to the guest",
    fixedIn: [[4, 9, 7]],
    fixedFromLine: [4, 10],
  },
  {
    id: 'CVE-2026-120831',
    program: 'libslirp',
    what: "a burst of the guest's traffic, which corrupts its queues and ends QEMU",
    fixedIn: [[4, 9, 7]],
    fixedFromLine: [4, 10],
  },
];

export type Version = readonly [number, number, number];

const threeNumbers = (match: RegExpExecArray | null): Version | null =>
  match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];

// The version `qemu --version` prints first, whatever a distribution adds after it.
export const qemuVersion = (output: string): Version | null =>
  threeNumbers(/QEMU emulator version (\d+)\.(\d+)\.(\d+)/.exec(output));

// The version libslirp's slirp_version_string() gives.
export const slirpVersion = (text: string): Version | null =>
  threeNumbers(/^(\d+)\.(\d+)\.(\d+)/.exec(text));

const atLeast = (version: Version, floor: readonly number[]): boolean => {
  for (const [index, part] of floor.entries()) {
    const own = version[index] ?? 0;
    if (own !== part) return own > part;
  }
  return true;
};

export const holdsFix = (version: Version, advisory: Advisory): boolean =>
  atLeast(version, advisory.fixedFromLine) ||
  advisory.fixedIn.some(
    ([major, minor, patch]) => version[0] === major && version[1] === minor && version[2] >= patch,
  );

const shown = (version: Version): string => version.join('.');

// A release of `program`, or why its release cannot be read: then it shows no fix.
export type Release = { version: Version } | { unknown: string };

const missing = (program: Program, release: Release, fixedByOperator: readonly string[]) =>
  ADVISORIES.filter(
    (advisory) =>
      advisory.program === program &&
      !('version' in release && holdsFix(release.version, advisory)) &&
      !fixedByOperator.includes(advisory.id),
  );

// Why `program` cannot run a guest, or null: the flaws its release does not hold the fix of, but
// for those the operator says its build does.
export const advisoryProblem = (
  program: Program,
  release: Release,
  fixedByOperator: readonly string[],
): string | null => {
  const flaws = missing(program, release, fixedByOperator);
  if (flaws.length === 0) return null;
  return flaws
    .map((advisory) => {
      const fixed = advisory.fixedIn.map((version) => version.join('.')).join(' and ');
      const what = `${advisory.id}, ${advisory.what}, released in ${fixed}`;
      const told =
        'version' in release
          ? `${program} ${shown(release.version)} predates the fix of ${what}`
          : `the release of ${program} cannot be read, ${release.unknown}, so it shows no fix of ${what}`;
      return `${told}: update ${program}, or, when the distribution's build holds the fix, say so with --vm-qemu-fixed ${advisory.id}`;
    })
    .join('; ');
};

// The identifiers the operator says are fixed that this release of `program` does not show fixed:
// the operator's word, which the session states and the evidence records.
export const operatorFixes = (
  program: Program,
  release: Release,
  fixedByOperator: readonly string[],
): string[] =>
  ADVISORIES.filter(
    (advisory) =>
      advisory.program === program &&
      fixedByOperator.includes(advisory.id) &&
      !('version' in release && holdsFix(release.version, advisory)),
  ).map((advisory) => advisory.id);

export const ADVISORY_ID = /^CVE-\d{4}-\d{4,}$/;
