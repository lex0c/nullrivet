// Lists the advisories of the programs the sandbox trusts that no one has reviewed yet: QEMU, for
// the devices the guest reaches, libslirp, Bubblewrap and passt, as OSV.dev has them for Debian,
// which tracks each upstream CVE. Those reviewed, with the verdict, are in advisories.json beside
// this script. Exits 1 when one is left to review, 2 when the advisories cannot be read.
//
// Reviewing one means reading it against how the sandbox uses the program, writing the verdict in
// advisories.json, and acting on it: a flaw of QEMU's 9p server that lets a guest leave its
// exports goes in the advisories QEMU's release is checked against at the start.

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
  // A pattern of the components the sandbox uses, when it uses only some of the program's; an
  // advisory that names none of them is not listed.
  only?: string;
  why: string;
}

export interface Reviews {
  // Advisories published before it were reviewed by the releases the start requires, not one by one.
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

export const toReview = (
  watched: Watched,
  vulnerabilities: readonly Vulnerability[],
  reviews: Reviews,
): Vulnerability[] => {
  const only = watched.only === undefined ? null : new RegExp(watched.only, 'i');
  return vulnerabilities.filter(
    (vulnerability) =>
      (vulnerability.published ?? '') >= reviews.since &&
      (only === null ||
        only.test(`${vulnerability.summary ?? ''} ${vulnerability.details ?? ''}`)) &&
      !namesOf(vulnerability).some((name) => Object.hasOwn(reviews.reviewed, name)),
  );
};

// The releases that hold the fix, as each Debian release has them.
export const fixedIn = (vulnerability: Vulnerability): string[] =>
  (vulnerability.affected ?? []).flatMap((affected) =>
    (affected.ranges ?? []).flatMap((range) =>
      (range.events ?? []).flatMap((event) =>
        event.fixed === undefined ? [] : [`${affected.package?.ecosystem}: ${event.fixed}`],
      ),
    ),
  );

const QUERY = 'https://api.osv.dev/v1/query';

// Every advisory OSV.dev has of `name` in `ecosystem`, page after page.
const advisoriesOf = async (name: string, ecosystem: string): Promise<Vulnerability[]> => {
  const found: Vulnerability[] = [];
  let page: string | undefined;
  do {
    const response = await fetch(QUERY, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        package: { name, ecosystem },
        ...(page === undefined ? {} : { page_token: page }),
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`OSV.dev answered ${response.status} for ${name}`);
    const body = (await response.json()) as { vulns?: Vulnerability[]; next_page_token?: string };
    found.push(...(body.vulns ?? []));
    page = body.next_page_token;
  } while (page !== undefined);
  return found;
};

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
      console.error(
        `cannot read the advisories of ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 2;
    }
    const pending = toReview(watched, vulnerabilities, reviews);
    console.log(`${name}: ${vulnerabilities.length} advisories, ${pending.length} to review`);
    for (const vulnerability of pending) {
      const text = (vulnerability.summary || vulnerability.details || 'no description').replace(
        /\s+/g,
        ' ',
      );
      console.log(
        `  ${namesOf(vulnerability).slice(1).join(', ')} (${vulnerability.published?.slice(0, 10)}): ${text.slice(0, 300)}`,
      );
      const fixes = fixedIn(vulnerability);
      console.log(`    fixed in: ${fixes.length === 0 ? 'no release yet' : fixes.join('; ')}`);
    }
    left += pending.length;
  }
  return left === 0 ? 0 : 1;
};

if (import.meta.main) process.exit(await main());
