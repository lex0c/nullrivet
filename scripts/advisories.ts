// Lists the advisories of the programs the sandbox trusts that no one has reviewed yet: QEMU,
// libslirp, Bubblewrap and passt, as OSV.dev has them for Debian, which tracks each upstream CVE.
// Those reviewed, with the verdict, are in advisories.json beside this script. Exits 1 when one is
// left to review, 2 when the advisories cannot be read or fewer come than a package is known to
// have, which a query that no longer lists them would give.
//
// An advisory is a candidate when it was published since the date the list was reviewed from, or
// when the newest Debian release still holds no fix of it, whatever its age. Debian's own
// bulletins (DSA, DLA, DTSA) gather the CVEs that have records of their own, and are left out. A
// candidate of a package whose fixes are read, QEMU's, is sorted by the files the commits that
// fixed it touch, as Debian's tracker names them: one whose every file is of what the guest's
// machine does not have is told and passes; one that touches what it has, or whose fix names no
// commit, is left to review. Text is not read to sort: most records come without one.
//
// Reviewing one means reading it against how the sandbox uses the program, writing the verdict in
// advisories.json, and acting on it: a flaw the guest reaches goes in the advisories the start
// checks QEMU's and libslirp's releases against.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Vulnerability {
  id: string;
  published?: string;
  summary?: string;
  details?: string;
  upstream?: string[];
  aliases?: string[];
  affected?: {
    package?: { ecosystem?: string };
    ranges?: { events?: { introduced?: string; fixed?: string }[] }[];
  }[];
}

export interface Watched {
  ecosystem: string;
  // The fewest advisories the source has given of the package: fewer means it no longer lists them.
  atLeast: number;
  why: string;
  // The repository, on gitlab.com, of the commits the tracker names as fixes, when they are read.
  fixes?: string;
  // Patterns of the paths of what the guest reaches, of what it does not, and of files that tell
  // neither, as headers and build files.
  reachable?: string[];
  away?: string[];
  quiet?: string[];
}

export interface Reviews {
  since: string;
  packages: Record<string, Watched>;
  reviewed: Record<string, string>;
}

// Every name an advisory goes by: its own, the upstream CVE it tracks, and its aliases.
export const namesOf = (vulnerability: Vulnerability): string[] => [
  ...new Set([
    vulnerability.id,
    vulnerability.id.replace(/^DEBIAN-/, ''),
    ...(vulnerability.upstream ?? []),
    ...(vulnerability.aliases ?? []),
  ]),
];

const BULLETIN = /^(DSA|DLA|DTSA)-/;

// Whether the newest Debian release the advisory speaks of holds no fix of it.
export const stillOpen = (vulnerability: Vulnerability): boolean => {
  const releases = (vulnerability.affected ?? [])
    .map((affected) => affected.package?.ecosystem ?? '')
    .filter((ecosystem) => /^Debian:\d+$/.test(ecosystem));
  if (releases.length === 0) return true;
  const newest = releases.reduce((a, b) => (Number(b.slice(7)) > Number(a.slice(7)) ? b : a));
  return !(vulnerability.affected ?? []).some(
    (affected) =>
      affected.package?.ecosystem === newest &&
      (affected.ranges ?? []).some((range) =>
        (range.events ?? []).some((event) => event.fixed !== undefined),
      ),
  );
};

export const candidates = (
  vulnerabilities: readonly Vulnerability[],
  reviews: Reviews,
): Vulnerability[] =>
  vulnerabilities.filter(
    (vulnerability) =>
      !BULLETIN.test(vulnerability.id) &&
      ((vulnerability.published ?? '') >= reviews.since || stillOpen(vulnerability)) &&
      !namesOf(vulnerability).some((name) => Object.hasOwn(reviews.reviewed, name)),
  );

// The commits of `repository` the tracker's notes name as having fixed the flaw.
export const fixingCommits = (notes: string, repository: string): string[] => {
  const escaped = repository.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const pattern = new RegExp(
    `Fixed by:\\s*https://gitlab\\.com/${escaped}/-/commit/([0-9a-f]{7,40})`,
    'g',
  );
  return [...new Set([...notes.matchAll(pattern)].map((match) => match[1] as string))];
};

export type Sorted = { kind: 'away' | 'reachable' | 'unknown'; files: string[] };

// What the files a fix touches say of whether the guest reaches the flaw: any of what it has makes
// it reachable; all of what it has not, away; anything else, or nothing to tell by, unknown.
export const sortByFiles = (files: readonly string[], watched: Watched): Sorted => {
  const matches = (patterns: readonly string[] | undefined, file: string) =>
    (patterns ?? []).some((pattern) => new RegExp(pattern).test(file));
  const telling = files.filter((file) => !matches(watched.quiet, file));
  if (telling.length === 0) return { kind: 'unknown', files: telling };
  if (telling.some((file) => matches(watched.reachable, file))) {
    return { kind: 'reachable', files: telling };
  }
  return {
    kind: telling.every((file) => matches(watched.away, file)) ? 'away' : 'unknown',
    files: telling,
  };
};

// The text of a <pre> of the tracker's page, its tags removed.
export const trackerNotes = (page: string): string =>
  [...page.matchAll(/<pre>([\s\S]*?)<\/pre>/g)]
    .map((match) =>
      (match[1] as string)
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"'),
    )
    .join('\n');

const QUERY = 'https://api.osv.dev/v1/query';

const fetched = async (url: string, init?: RequestInit): Promise<Response> => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response;
};

// Every advisory OSV.dev has of `name` in `ecosystem`, page after page.
const advisoriesOf = async (name: string, ecosystem: string): Promise<Vulnerability[]> => {
  const found: Vulnerability[] = [];
  let page: string | undefined;
  do {
    const response = await fetched(QUERY, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        package: { name, ecosystem },
        ...(page === undefined ? {} : { page_token: page }),
      }),
    });
    const body = (await response.json()) as { vulns?: Vulnerability[]; next_page_token?: string };
    found.push(...(body.vulns ?? []));
    page = body.next_page_token;
  } while (page !== undefined);
  return found;
};

// The files the commits that fixed an advisory touch, as gitlab.com lists them, page after page.
const fixedFiles = async (vulnerability: Vulnerability, repository: string): Promise<string[]> => {
  const cve = namesOf(vulnerability).find((name) => name.startsWith('CVE-'));
  if (cve === undefined) return [];
  const page = await (await fetched(`https://security-tracker.debian.org/tracker/${cve}`)).text();
  const files: string[] = [];
  for (const commit of fixingCommits(trackerNotes(page), repository)) {
    for (let number = 1; ; number += 1) {
      const url = `https://gitlab.com/api/v4/projects/${encodeURIComponent(repository)}/repository/commits/${commit}/diff?per_page=100&page=${number}`;
      const listed = (await (await fetched(url)).json()) as { new_path: string }[];
      files.push(...listed.map((entry) => entry.new_path));
      if (listed.length < 100) break;
    }
  }
  return [...new Set(files)];
};

const described = (vulnerability: Vulnerability): string =>
  (vulnerability.summary || vulnerability.details || 'no description').replace(/\s+/g, ' ');

const main = async (): Promise<number> => {
  const reviews = JSON.parse(
    readFileSync(join(import.meta.dir, 'advisories.json'), 'utf8'),
  ) as Reviews;
  let left = 0;
  for (const [name, watched] of Object.entries(reviews.packages)) {
    let vulnerabilities: Vulnerability[];
    try {
      vulnerabilities = await advisoriesOf(name, watched.ecosystem);
    } catch (error) {
      console.error(`cannot read the advisories of ${name}: ${(error as Error).message}`);
      return 2;
    }
    if (vulnerabilities.length < watched.atLeast) {
      console.error(
        `${name}: ${vulnerabilities.length} advisories, fewer than the ${watched.atLeast} it is known to have: the query may no longer list them`,
      );
      return 2;
    }
    const pending = candidates(vulnerabilities, reviews);
    let toReview = 0;
    for (const vulnerability of pending) {
      const names = namesOf(vulnerability).slice(1).join(', ') || vulnerability.id;
      let sorted: Sorted | { kind: 'unread'; why: string } = { kind: 'unknown', files: [] };
      if (watched.fixes !== undefined) {
        try {
          sorted = sortByFiles(await fixedFiles(vulnerability, watched.fixes), watched);
        } catch (error) {
          sorted = { kind: 'unread', why: (error as Error).message };
        }
      }
      if (sorted.kind === 'away') {
        console.log(`  not reachable, by its fix's files: ${names}: ${sorted.files.join(', ')}`);
        continue;
      }
      toReview += 1;
      const how =
        sorted.kind === 'unread'
          ? `its fix could not be read: ${sorted.why}`
          : sorted.files.length === 0
            ? 'no fix names its files'
            : `its fix touches ${sorted.files.join(', ')}`;
      console.log(
        `  to review: ${names} (${vulnerability.published?.slice(0, 10)}), ${how}: ${described(vulnerability).slice(0, 300)}`,
      );
    }
    console.log(`${name}: ${vulnerabilities.length} advisories, ${toReview} to review`);
    left += toReview;
  }
  return left === 0 ? 0 : 1;
};

if (import.meta.main) process.exit(await main());
