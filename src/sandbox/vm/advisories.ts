// Flaws a guest reaches, of QEMU's devices the guest has and of the libslirp its user networking
// runs, by the releases that fixed them: any of them gives a guest at least what leaving its exports
// would, QEMU's view of the host's files. The guest runs untrusted code: a release before such a
// fix is refused. The weekly review of advisories, by the files each fix touches, finds them. Distributions often carry a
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
    id: 'CVE-2026-63318',
    program: 'QEMU',
    what: 'a 9p open that truncates a file of a read-only export',
    fixedIn: [[11, 1, 0]],
    fixedFromLine: [11, 2],
  },
  {
    id: 'CVE-2026-48004',
    program: 'QEMU',
    what: 'a 9p read of a directory racing a rename, without its lock',
    fixedIn: [[11, 0, 2]],
    fixedFromLine: [11, 1],
  },
  {
    id: 'CVE-2026-8348',
    program: 'QEMU',
    what: "9p fids of extended attributes without a limit, which exhaust QEMU's memory",
    fixedIn: [
      [10, 0, 12],
      [11, 0, 3],
    ],
    fixedFromLine: [11, 1],
  },
  {
    id: 'CVE-2026-9238',
    program: 'QEMU',
    what: 'a 9p read of a directory of a size without a limit',
    fixedIn: [
      [10, 0, 12],
      [11, 0, 3],
    ],
    fixedFromLine: [11, 1],
  },
  {
    id: 'CVE-2026-63320',
    program: 'QEMU',
    what: 'virtio-net reading past the end of a short frame',
    fixedIn: [
      [11, 0, 4],
      [11, 1, 0],
    ],
    fixedFromLine: [11, 2],
  },
  {
    id: 'CVE-2026-63321',
    program: 'QEMU',
    what: "virtio-net's coalescing of received segments reading past its buffer",
    fixedIn: [
      [11, 0, 4],
      [11, 1, 0],
    ],
    fixedFromLine: [11, 2],
  },
  {
    id: 'CVE-2026-66022',
    program: 'QEMU',
    what: "virtio-net's DMA entering it again",
    fixedIn: [
      [11, 0, 4],
      [11, 1, 0],
    ],
    fixedFromLine: [11, 2],
  },
  {
    id: 'CVE-2026-66900',
    program: 'QEMU',
    what: "virtio-net's coalesced segment kept with its padding",
    fixedIn: [
      [10, 0, 14],
      [11, 1, 2],
    ],
    fixedFromLine: [11, 2],
  },
  {
    id: 'CVE-2026-16457',
    program: 'QEMU',
    what: 'a packed virtqueue that makes QEMU loop for ever',
    fixedIn: [[11, 1, 0]],
    fixedFromLine: [11, 2],
  },
  {
    id: 'CVE-2026-50626',
    program: 'QEMU',
    what: "a virtqueue's size past what QEMU allocated for it",
    fixedIn: [[11, 1, 0]],
    fixedFromLine: [11, 2],
  },
  {
    id: 'CVE-2026-84788',
    program: 'QEMU',
    what: "a write of nothing that ends a socket channel, as the guest's serial ports'",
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

// QEMU numbers its development tree after the release X.Y.0 as X.Y.50, and the candidates of its
// next release as X.Y.90 and above. Such a build holds what X.Y.0 holds, but not a fix released
// later on the line X.Y, which reaches the line as a backport: it is taken as X.Y.0.
const QEMU_DEVELOPMENT_PATCH = 50;

const isDevelopmentBuild = (program: Program, version: Version): boolean =>
  program === 'QEMU' && version[2] >= QEMU_DEVELOPMENT_PATCH;

const releaseOf = (program: Program, version: Version): Version =>
  isDevelopmentBuild(program, version) ? [version[0], version[1], 0] : version;

export const holdsFix = (version: Version, advisory: Advisory): boolean => {
  const [major, minor, patch] = releaseOf(advisory.program, version);
  return (
    atLeast(version, advisory.fixedFromLine) ||
    advisory.fixedIn.some(
      ([fixedMajor, fixedMinor, fixedPatch]) =>
        major === fixedMajor && minor === fixedMinor && patch >= fixedPatch,
    )
  );
};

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
  const each = flaws.map((advisory) => {
    const fixed = advisory.fixedIn.map((version) => version.join('.')).join(' and ');
    return `${advisory.id}, ${advisory.what}, released in ${fixed}`;
  });
  const ids = flaws.map((advisory) => advisory.id).join(',');
  const of =
    flaws.length === 1
      ? `the fix of ${each[0]}`
      : `the fixes of ${flaws.length} flaws: ${each.join('; ')}`;
  const development =
    'version' in release && isDevelopmentBuild(program, release.version)
      ? `, a development build or a release candidate taken as ${shown(releaseOf(program, release.version))},`
      : '';
  const told =
    'version' in release
      ? `${program} ${shown(release.version)}${development} predates ${of}`
      : `the release of ${program} cannot be read, ${release.unknown}, so it shows no fix of ${flaws.length === 1 ? each[0] : `${flaws.length} flaws: ${each.join('; ')}`}`;
  const them = flaws.length === 1 ? 'the fix' : 'their fixes';
  return `${told}: update ${program}, or, when the distribution's build holds ${them}, say so with --vm-qemu-fixed ${ids}`;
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
