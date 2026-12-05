// Checks the links of the built site: every link to a page or file of the site must name one that
// was built, with the heading its fragment names; every link to a file of the repository must name
// a file tracked in the checkout being built, on main, with the heading its fragment names. The
// repository's documents are checked as they are in this revision, not as they are on GitHub,
// so a pull request that renames a heading the site links to fails here.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { base, repository, site } from '../site.ts';

export interface SiteAddress {
  origin: string;
  base: string;
  repository: string;
}

export interface Problem {
  page: string;
  link: string;
  reason: string;
}

export interface CheckOptions {
  distDir: string;
  repoDir: string;
  tracked: ReadonlySet<string>;
  address: SiteAddress;
}

// The branch the site is deployed from: a link to another branch could name a file that main
// does not have.
const DEPLOYED_BRANCH = 'main';

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&quot;': '"',
  '&#39;': "'",
  '&#x27;': "'",
  '&lt;': '<',
  '&gt;': '>',
};

export const decodeEntities = (value: string): string =>
  value.replace(/&(?:amp|quot|#39|#x27|lt|gt);/g, (entity) => ENTITIES[entity] ?? entity);

// The URLs of an srcset attribute: candidates separated by commas, each a URL without spaces and an
// optional descriptor such as 2x or 480w. A URL keeps the commas inside it, as a data: URL has, and
// loses those that end it.
const srcsetUrls = (srcset: string): string[] => {
  const urls: string[] = [];
  let rest = srcset;
  for (;;) {
    rest = rest.replace(/^[\s,]+/, '');
    const url = /^\S+/.exec(rest)?.[0];
    if (url === undefined) return urls;
    rest = rest.slice(url.length);
    const trimmed = url.replace(/,+$/, '');
    urls.push(trimmed);
    if (trimmed !== url) continue;
    const comma = rest.indexOf(',');
    if (comma === -1) return urls;
    rest = rest.slice(comma + 1);
  }
};

// The targets of the links and resources of a page: href and src of the elements that load or
// navigate, every candidate of their srcset, and the images meta tags name for previews. A page's canonical URL and og:url name
// the page itself, so they are left out: the 404 page names a /404/ that does not exist, since
// the server answers every missing path with it.
export const extractLinks = (html: string): string[] => {
  const links: string[] = [];
  for (const [tag] of html.matchAll(/<(?:a|link|img|script|source|iframe)\b[^>]*>/gi)) {
    if (/\srel\s*=\s*["']?canonical\b/i.test(tag)) continue;
    const target = /\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    if (target !== null) links.push(decodeEntities(target[1] ?? target[2] ?? target[3] ?? ''));
    const srcset = /\ssrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    if (srcset !== null) {
      links.push(...srcsetUrls(decodeEntities(srcset[1] ?? srcset[2] ?? srcset[3] ?? '')));
    }
  }
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/\s(?:property|name)\s*=\s*["']?(?:og:image|twitter:image)["'\s/>]/i.test(tag)) continue;
    const content = /\scontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    if (content !== null) links.push(decodeEntities(content[1] ?? content[2] ?? ''));
  }
  return links;
};

export const extractIds = (html: string): Set<string> => {
  const ids = new Set<string>();
  const id = /\sid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
  for (const match of html.matchAll(id)) {
    ids.add(decodeEntities(match[1] ?? match[2] ?? match[3] ?? ''));
  }
  return ids;
};

// The anchors GitHub gives the headings of a Markdown file: the heading's text in lower case,
// without punctuation other than hyphens and underscores, spaces turned into hyphens. A repeated
// anchor gets the next counter that no other heading holds, so a third "Foo" after "Foo" and
// "Foo 1" is foo-2. Headings inside fenced code blocks are not headings. Markup GitHub renders
// before taking the text, such as emoji shortcodes and HTML entities, is not rendered here: a link
// to such a heading can be reported as missing although GitHub has it.
export const githubSlugs = (markdown: string): Set<string> => {
  const slugs = new Set<string>();
  const seen = new Map<string, number>();
  let fence: string | null = null;
  for (const line of markdown.split('\n')) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch?.[1] !== undefined) {
      const marker = fenceMatch[1];
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (heading?.[1] === undefined) continue;
    const text = heading[1]
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, '')
      .replace(/[`*]/g, '');
    const base = text
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
      .replace(/ /g, '-');
    let slug = base;
    while (slugs.has(slug)) {
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      slug = `${base}-${count}`;
    }
    slugs.add(slug);
  }
  return slugs;
};

// A malformed escape in a link is reported with the page that holds it, not thrown.
const decodeComponent = (value: string): string | null => {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
};

const MALFORMED = 'malformed percent-encoding';

const htmlFiles = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.html'))
    .map((path) => join(dir, path));

const pagePathOf = (distDir: string, file: string): string => {
  const path = relative(distDir, file).split(sep).join('/');
  return path.endsWith('index.html') ? path.slice(0, -'index.html'.length) : path;
};

const readIds = (cache: Map<string, Set<string>>, file: string): Set<string> => {
  let ids = cache.get(file);
  if (ids === undefined) {
    ids = extractIds(readFileSync(file, 'utf8'));
    cache.set(file, ids);
  }
  return ids;
};

const checkSiteLink = (
  url: URL,
  options: CheckOptions,
  idCache: Map<string, Set<string>>,
): string | null => {
  const basePath = `${options.address.base}/`;
  if (!url.pathname.startsWith(basePath)) return `not under the base path ${basePath}`;
  let path = decodeComponent(url.pathname.slice(basePath.length));
  const fragment = decodeComponent(url.hash.slice(1));
  if (path === null || fragment === null) return MALFORMED;
  if (path === '' || path.endsWith('/')) path += 'index.html';
  else if (!/\.[a-z0-9]+$/i.test(path)) return 'a page link must end with a slash';
  const file = resolve(options.distDir, path);
  if (!file.startsWith(resolve(options.distDir) + sep)) return 'outside the built site';
  if (!existsSync(file) || !statSync(file).isFile()) return 'no such page or file in the build';
  if (fragment !== '' && file.endsWith('.html') && !readIds(idCache, file).has(fragment)) {
    return `no element with id "${fragment}" on that page`;
  }
  return null;
};

// A link to a file or directory of the repository: /blob/<branch>/<path> or /tree/<branch>/<path>.
const repositoryFile = (url: URL, repository: string): RegExpExecArray | null => {
  if (!url.href.startsWith(`${repository}/`)) return null;
  const rest = url.pathname.slice(new URL(repository).pathname.length);
  return /^\/(blob|tree)\/([^/]+)\/(.+?)\/?$/.exec(rest);
};

const checkRepositoryLink = (
  url: URL,
  match: RegExpExecArray,
  options: CheckOptions,
  slugCache: Map<string, Set<string>>,
): string | null => {
  const [, kind, branch, encodedPath] = match;
  if (branch !== DEPLOYED_BRANCH) return `links to the repository must name ${DEPLOYED_BRANCH}`;
  const path = decodeComponent(encodedPath ?? '');
  const fragment = decodeComponent(url.hash.slice(1));
  if (path === null || fragment === null) return MALFORMED;
  if (kind === 'blob') {
    if (!options.tracked.has(path) || !existsSync(join(options.repoDir, path))) {
      return `${path} is not a file tracked in this revision`;
    }
  } else {
    const prefix = `${path}/`;
    if (![...options.tracked].some((file) => file.startsWith(prefix))) {
      return `${path} is not a directory tracked in this revision`;
    }
    return fragment === '' ? null : 'a directory link cannot name a heading';
  }
  if (fragment === '') return null;
  if (!path.endsWith('.md')) {
    return /^L\d+(?:-L\d+)?$/.test(fragment) ? null : `no heading "${fragment}" in ${path}`;
  }
  let slugs = slugCache.get(path);
  if (slugs === undefined) {
    slugs = githubSlugs(readFileSync(join(options.repoDir, path), 'utf8'));
    slugCache.set(path, slugs);
  }
  return slugs.has(fragment) ? null : `no heading "${fragment}" in ${path}`;
};

export const checkLinks = (options: CheckOptions): { checked: number; problems: Problem[] } => {
  const problems: Problem[] = [];
  const idCache = new Map<string, Set<string>>();
  const slugCache = new Map<string, Set<string>>();
  let checked = 0;
  for (const file of htmlFiles(options.distDir)) {
    const page = pagePathOf(options.distDir, file);
    const pageUrl = new URL(`${options.address.base}/${page}`, options.address.origin);
    for (const link of extractLinks(readFileSync(file, 'utf8'))) {
      let url: URL;
      try {
        url = new URL(link, pageUrl);
      } catch {
        problems.push({ page, link, reason: 'not a valid URL' });
        continue;
      }
      let reason: string | null;
      const fileMatch = repositoryFile(url, options.address.repository);
      if (url.origin === options.address.origin) {
        reason = checkSiteLink(url, options, idCache);
      } else if (fileMatch !== null) {
        reason = checkRepositoryLink(url, fileMatch, options, slugCache);
      } else {
        continue;
      }
      checked += 1;
      if (reason !== null) problems.push({ page, link, reason });
    }
  }
  return { checked, problems };
};

const trackedFiles = (repoDir: string): Set<string> => {
  const result = Bun.spawnSync(['git', 'ls-files', '-z'], { cwd: repoDir });
  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed in ${repoDir}: ${result.stderr.toString().trim()}`);
  }
  return new Set(result.stdout.toString().split('\0').filter(Boolean));
};

if (import.meta.main) {
  const websiteDir = resolve(import.meta.dir, '..');
  const distDir = join(websiteDir, 'dist');
  const repoDir = resolve(websiteDir, '..');
  if (!existsSync(distDir)) {
    console.error(`no built site in ${distDir}; run astro build first`);
    process.exit(1);
  }
  const { checked, problems } = checkLinks({
    distDir,
    repoDir,
    tracked: trackedFiles(repoDir),
    address: { origin: site, base, repository },
  });
  for (const problem of problems) {
    console.error(`${problem.page || '/'}: ${problem.link}: ${problem.reason}`);
  }
  if (problems.length > 0) {
    console.error(`${problems.length} broken link(s) of ${checked} checked`);
    process.exit(1);
  }
  console.log(`${checked} links checked`);
}
