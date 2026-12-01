// Lists the advisories of the programs the sandbox trusts that no one has reviewed yet: QEMU,
// libslirp, Bubblewrap and passt, as OSV.dev has them for Debian, which tracks each upstream CVE.
// Those reviewed, with the verdict, are in advisories.json beside this script. Exits 1 when one is
// left to review, 2 when the advisories cannot be read or fewer come than a package is known to
// have, which a query that no longer lists them would give.
//
// An advisory is a candidate when it was published since the date the list was reviewed from, or
// when the newest Debian release still holds no fix of it, whatever its age. Debian's own
// bulletins (DSA, DLA, DTSA) gather the CVEs that have records of their own, and are left out. A
// reviewed one is examined again when what its verdict rested on changed: the record's content
// (its text, names, severity and the releases affected and fixed), or, for QEMU, the commits the
// tracker names as its fixes, read again every run. The record's `modified` time is not used:
// OSV.dev regenerates Debian's records in batches, a hundred of QEMU's on one day, with nothing
// new in them. A candidate of a package whose fixes are read, QEMU's, is sorted by the files the
// commits that fixed it touch, both paths of a file renamed: one whose every file is of what the
// guest's machine does not have is told and passes, with what to record for it; one that touches
// what it has, a file the rules do not place, or whose fix names no commit, is left to review.
// Text is not read to sort: most records come without one.
//
// Reviewing one means reading it against how the sandbox uses the program, writing the verdict in
// advisories.json with the record and fixes the run printed for it, and acting on it: a flaw the
// guest reaches goes in the advisories the start checks QEMU's and libslirp's releases against.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Vulnerability {
  id: string;
  published?: string;
  modified?: string;
  summary?: string;
  details?: string;
  upstream?: string[];
  aliases?: string[];
  severity?: unknown;
  affected?: {
    package?: { ecosystem?: string };
    ranges?: { events?: { introduced?: string; fixed?: string }[] }[];
    versions?: string[];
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

// A verdict, with what it rested on: the record's content as `recordOf` sums it, and, for a
// package whose fixes are read, the commits the tracker named as its fixes.
export interface Review {
  verdict: string;
  record: string;
  fixes?: string[];
}

export interface Reviews {
  since: string;
  packages: Record<string, Watched>;
  reviewed: Record<string, Review>;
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

// The SHA-256 of what a verdict rests on of the record: its text, names, severity, and the
// releases each ecosystem says are affected and fixed. Not its times, its references or the list
// of every version affected, which grow and change with no new fact of the flaw.
export const recordOf = (vulnerability: Vulnerability): string => {
  const sorted = (values: readonly string[] | undefined) => [...(values ?? [])].sort();
  const affected = (vulnerability.affected ?? [])
    .map((entry) => ({
      ecosystem: entry.package?.ecosystem ?? '',
      events: (entry.ranges ?? []).map((range) =>
        (range.events ?? []).map((event) => [event.introduced ?? null, event.fixed ?? null]),
      ),
    }))
    .sort((a, b) => (a.ecosystem < b.ecosystem ? -1 : a.ecosystem > b.ecosystem ? 1 : 0));
  const content = JSON.stringify([
    vulnerability.summary ?? '',
    vulnerability.details ?? '',
    sorted(vulnerability.upstream),
    sorted(vulnerability.aliases),
    vulnerability.severity ?? null,
    affected,
  ]);
  return createHash('sha256').update(content).digest('hex');
};

export const reviewOf = (vulnerability: Vulnerability, reviews: Reviews): Review | undefined => {
  const name = namesOf(vulnerability).find((each) => Object.hasOwn(reviews.reviewed, each));
  return name === undefined ? undefined : reviews.reviewed[name];
};

// What a run examines: an advisory not reviewed, new or still unfixed; one reviewed whose record
// changed since; and one reviewed whose record did not, whose fixes are read again where they are.
export type Selected =
  | { kind: 'new'; vulnerability: Vulnerability }
  | { kind: 'changed' | 'kept'; vulnerability: Vulnerability; review: Review };

export const select = (vulnerabilities: readonly Vulnerability[], reviews: Reviews): Selected[] =>
  vulnerabilities.flatMap((vulnerability): Selected[] => {
    if (BULLETIN.test(vulnerability.id)) return [];
    const review = reviewOf(vulnerability, reviews);
    if (review === undefined) {
      return (vulnerability.published ?? '') >= reviews.since || stillOpen(vulnerability)
        ? [{ kind: 'new', vulnerability }]
        : [];
    }
    return [
      {
        kind: review.record === recordOf(vulnerability) ? 'kept' : 'changed',
        vulnerability,
        review,
      },
    ];
  });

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

// Every path a diff names: a file renamed counts by its name before and after.
export const diffPaths = (
  entries: readonly { old_path?: string; new_path?: string }[],
): string[] => [
  ...new Set(
    entries.flatMap((entry) =>
      [entry.old_path, entry.new_path].filter((path): path is string => typeof path === 'string'),
    ),
  ),
];

export const sameCommits = (a: readonly string[], b: readonly string[]): boolean => {
  const [left, right] = [[...a].sort(), [...b].sort()];
  return left.length === right.length && left.every((commit, index) => commit === right[index]);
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

// The commits of `repository` Debian's tracker names as the advisory's fixes.
const trackerCommits = async (
  vulnerability: Vulnerability,
  repository: string,
): Promise<string[]> => {
  const cve = namesOf(vulnerability).find((name) => name.startsWith('CVE-'));
  if (cve === undefined) return [];
  const page = await (await fetched(`https://security-tracker.debian.org/tracker/${cve}`)).text();
  return fixingCommits(trackerNotes(page), repository);
};

// The files the commits touch, as gitlab.com lists them, page after page.
const filesOf = async (commits: readonly string[], repository: string): Promise<string[]> => {
  const files: string[] = [];
  for (const commit of commits) {
    for (let number = 1; ; number += 1) {
      const url = `https://gitlab.com/api/v4/projects/${encodeURIComponent(repository)}/repository/commits/${commit}/diff?per_page=100&page=${number}`;
      const listed = (await (await fetched(url)).json()) as {
        old_path?: string;
        new_path?: string;
      }[];
      files.push(...diffPaths(listed));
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
    let toReview = 0;
    for (const selected of select(vulnerabilities, reviews)) {
      const { vulnerability } = selected;
      const names = namesOf(vulnerability).slice(1).join(', ') || vulnerability.id;
      const record = recordOf(vulnerability);
      let commits: string[] | null = null;
      let unread: string | null = null;
      if (watched.fixes !== undefined) {
        try {
          commits = await trackerCommits(vulnerability, watched.fixes);
        } catch (error) {
          unread = (error as Error).message;
        }
      }
      let why = 'not reviewed';
      if (selected.kind !== 'new') {
        const fixesChanged = commits !== null && !sameCommits(commits, selected.review.fixes ?? []);
        if (selected.kind === 'kept' && !fixesChanged && unread === null) continue;
        why =
          selected.kind === 'changed'
            ? 'its record changed since its review'
            : unread === null
              ? 'the commits named as its fixes changed since its review'
              : 'its review rests on fixes that could not be read again';
      }
      let sorted: Sorted = { kind: 'unknown', files: [] };
      if (commits !== null && watched.fixes !== undefined) {
        try {
          sorted = sortByFiles(await filesOf(commits, watched.fixes), watched);
        } catch (error) {
          unread = (error as Error).message;
        }
      }
      if (unread === null && sorted.kind === 'away') {
        console.log(
          `  not reachable, by its fix's files (${why}): ${names}: ${sorted.files.join(', ')}; record it with ${JSON.stringify({ record, fixes: commits })}`,
        );
        continue;
      }
      toReview += 1;
      const how =
        unread !== null
          ? `its fix could not be read: ${unread}`
          : sorted.files.length === 0
            ? 'no fix names its files'
            : `its fix touches ${sorted.files.join(', ')} (${sorted.kind})`;
      console.log(
        `  to review (${why}): ${names} (${vulnerability.published?.slice(0, 10)}), ${how}: ${described(vulnerability).slice(0, 300)}; its record is ${JSON.stringify({ record, ...(commits === null ? {} : { fixes: commits }) })}`,
      );
    }
    console.log(`${name}: ${vulnerabilities.length} advisories, ${toReview} to review`);
    left += toReview;
  }
  return left === 0 ? 0 : 1;
};

if (import.meta.main) process.exit(await main());
