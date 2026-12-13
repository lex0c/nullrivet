// Where the releases come from, and what the updater checks of them. install.sh holds the same
// repository and workflow, and a test holds the two to each other.
export const REPOSITORY = 'lex0c/nullrivet';
export const SIGNER_WORKFLOW = `${REPOSITORY}/.github/workflows/release.yml`;
export const RELEASES_URL = `https://github.com/${REPOSITORY}/releases`;
// Releases before it have no attestation, so none of them can be installed with its provenance.
export const FIRST_ATTESTED = '1.7.0';

export type Version = readonly [number, number, number];

// A release's version: three whole numbers, digits and dots only.
export const parseVersion = (text: string): Version | null => {
  if (!/^\d+\.\d+\.\d+$/.test(text)) return null;
  const parts = text.split('.').map(Number);
  return parts.every(Number.isSafeInteger) ? (parts as unknown as Version) : null;
};

export const compareVersions = (a: Version, b: Version): number =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// The executable a release publishes for this platform, or null for one it publishes none for.
export const assetName = (platform: string, arch: string): string | null => {
  const os = platform === 'linux' || platform === 'darwin' ? platform : null;
  const cpu = arch === 'x64' || arch === 'arm64' ? arch : null;
  return os === null || cpu === null ? null : `nullrivet-${os}-${cpu}`;
};

// The SHA-256 that a release's SHA256SUMS lists for `file`, when it lists it exactly once.
export const listedDigest = (sums: string, file: string): string | null => {
  const listed = sums
    .split('\n')
    .map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line.replace(/\r$/, '')))
    .filter((match) => match !== null && match[2] === file);
  return listed.length === 1 ? (listed[0]?.[1] ?? null) : null;
};

const VERSION_TIMEOUT_MS = 30_000;

// What an executable of nullrivet prints for --version. It is run without the environment: one just
// downloaded is not given the API keys the environment holds. Rejects when it does not run.
export const reportedVersion = async (file: string, signal?: AbortSignal): Promise<string> => {
  const child = Bun.spawn([file, '--version'], {
    env: {},
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: VERSION_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  const printed = stdout.trim().replace(/\s+/g, ' ').slice(0, 200);
  if (code !== 0 || child.signalCode !== null) {
    const why = (stderr.trim() || printed).replace(/\s+/g, ' ').slice(0, 200);
    throw new Error(
      `${file} does not run on this system${why === '' ? '' : `: ${why}`}${process.platform === 'linux' ? '; the Linux executables need glibc' : ''}`,
    );
  }
  return printed;
};

// The version the executable at `file` reports, or null when it does not run or reports none.
export const executableVersion = async (
  file: string,
  signal?: AbortSignal,
): Promise<string | null> => {
  try {
    const version = /^nullrivet (\S+)$/.exec(await reportedVersion(file, signal))?.[1];
    return version !== undefined && parseVersion(version) !== null ? version : null;
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return null;
  }
};
