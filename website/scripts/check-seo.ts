// Checks what the built site tells search engines. Every page but the one served for a missing
// address has one title, one description and one canonical link, to its own address; no two pages
// share a title or a description; a page's title and og:title are the search title its source
// gives, or else its title, the site's name following in the first; its description and
// og:description are the description its source gives; its Open Graph image is a file of the site;
// every source has its page; the home page alone holds structured data, which parses and names the
// site and the program; and robots.txt names the sitemap, which lists every page and nothing else.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { base, name, site } from '../site.ts';
import { decodeEntities } from './check-links.ts';

export interface SeoOptions {
  distDir: string;
  // Where the pages' sources are, whose frontmatter gives their titles.
  contentDir: string;
  origin: string;
  base: string;
  name: string;
}

export interface SeoProblem {
  page: string;
  reason: string;
}

// The page served for an address the site does not have, which search engines get with status 404,
// and the address path of its source.
const NOT_FOUND = '404.html';
const NOT_FOUND_SOURCE = '404/';

type Attributes = Record<string, string>;

const tagsOf = (html: string, tag: string): Attributes[] =>
  [...html.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, 'gi'))].map((match) =>
    Object.fromEntries(
      [...(match[1] ?? '').matchAll(/([\w:-]+)="([^"]*)"/g)].map((attribute) => [
        (attribute[1] ?? '').toLowerCase(),
        decodeEntities(attribute[2] ?? ''),
      ]),
    ),
  );

const titlesOf = (html: string): string[] =>
  [...html.matchAll(/<title>([^<]*)<\/title>/gi)].map((match) => decodeEntities(match[1] ?? ''));

const structuredDataOf = (html: string): string[] =>
  [...html.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/gi)].map(
    (match) => match[1] ?? '',
  );

const htmlFiles = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((entry) => entry.endsWith('.html'))
    .map((entry) => join(dir, entry));

// The address path of a built page: dist/a/b/index.html is a/b/, dist/index.html is ''.
const pagePathOf = (distDir: string, file: string): string =>
  relative(distDir, file)
    .split(sep)
    .join('/')
    .replace(/index\.html$/, '');

interface Source {
  title: string;
  search?: string;
  description?: string;
}

// What a page's source gives, by its address path: docs/a/b.mdx is a/b/, docs/index.mdx ''.
const sourcePages = (contentDir: string): Map<string, Source> => {
  const sources = new Map<string, Source>();
  for (const entry of readdirSync(contentDir, { recursive: true, encoding: 'utf8' })) {
    if (!/\.mdx?$/.test(entry)) continue;
    const source = readFileSync(join(contentDir, entry), 'utf8');
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(source)?.[1];
    if (frontmatter === undefined) continue;
    const data = Bun.YAML.parse(frontmatter) as {
      title?: string;
      searchTitle?: string;
      description?: string;
    };
    if (typeof data.title !== 'string') continue;
    const slug = entry
      .split(sep)
      .join('/')
      .replace(/\.mdx?$/, '');
    sources.set(slug === 'index' ? '' : `${slug}/`, {
      title: data.title,
      ...(data.searchTitle === undefined ? {} : { search: data.searchTitle }),
      ...(typeof data.description === 'string' ? { description: data.description } : {}),
    });
  }
  return sources;
};

interface GraphNode {
  '@type'?: string;
  name?: string;
  url?: string;
  applicationCategory?: string;
}

const one = <T>(values: T[], what: string, problems: string[]): T | undefined => {
  if (values.length !== 1) {
    problems.push(`${values.length} ${what} instead of one`);
    return undefined;
  }
  return values[0];
};

export const checkSeo = (options: SeoOptions): { checked: number; problems: SeoProblem[] } => {
  const problems: SeoProblem[] = [];
  const home = `${options.origin}${options.base}/`;
  const sources = sourcePages(options.contentDir);
  const byTitle = new Map<string, string>();
  const byDescription = new Map<string, string>();
  const pages = new Set<string>();
  for (const file of htmlFiles(options.distDir)) {
    if (relative(options.distDir, file) === NOT_FOUND) continue;
    const page = pagePathOf(options.distDir, file);
    pages.add(page);
    const html = readFileSync(file, 'utf8');
    const found: string[] = [];
    const metas = tagsOf(html, 'meta');
    const property = (key: string) =>
      metas.filter((meta) => meta.property === key).map((meta) => meta.content ?? '');
    const title = one(titlesOf(html), 'titles', found);
    const description = one(
      metas.filter((meta) => meta.name === 'description').map((meta) => meta.content ?? ''),
      'descriptions',
      found,
    );
    const canonical = one(
      tagsOf(html, 'link')
        .filter((link) => link.rel === 'canonical')
        .map((link) => link.href ?? ''),
      'canonical links',
      found,
    );
    if (canonical !== undefined && canonical !== `${home}${page}`) {
      found.push(`its canonical link is ${canonical}, not its own address`);
    }
    const source = sources.get(page);
    if (source === undefined) {
      found.push('no source gives its title');
    } else {
      const expected = source.search ?? source.title;
      if (title !== undefined && title !== `${expected} | ${options.name}`) {
        found.push(`its title is "${title}" instead of "${expected} | ${options.name}"`);
      }
      const ogTitle = one(property('og:title'), 'og:title', found);
      if (ogTitle !== undefined && ogTitle !== expected) {
        found.push(`its og:title is "${ogTitle}" instead of "${expected}"`);
      }
      const ogDescription = one(property('og:description'), 'og:description', found);
      if (source.description === undefined) {
        found.push('its source gives no description');
      } else {
        for (const [value, what] of [
          [description, 'description'],
          [ogDescription, 'og:description'],
        ] as const) {
          if (value !== undefined && value !== source.description) {
            found.push(`its ${what} is "${value}" instead of "${source.description}"`);
          }
        }
      }
    }
    const image = one(property('og:image'), 'og:image', found);
    if (image !== undefined) {
      const path = image.startsWith(home) ? image.slice(home.length) : null;
      if (path === null || !existsSync(join(options.distDir, path))) {
        found.push(`its og:image ${image} is not a file of the site`);
      }
    }
    for (const [value, seen, what] of [
      [title, byTitle, 'title'],
      [description, byDescription, 'description'],
    ] as const) {
      if (value === undefined) continue;
      const other = seen.get(value);
      if (other === undefined) seen.set(value, page);
      else found.push(`its ${what} is also the one of ${other || '/'}`);
    }
    const structured = structuredDataOf(html);
    if (page !== '' && structured.length > 0)
      found.push('holds structured data, which only the home page holds');
    if (page === '') {
      const data = one(structured, 'structured data blocks', found);
      if (data !== undefined) {
        try {
          const graph = (JSON.parse(data) as { '@graph'?: GraphNode[] })['@graph'] ?? [];
          if (!graph.some((node) => node['@type'] === 'WebSite' && node.url === home)) {
            found.push(`its structured data names no WebSite at ${home}`);
          }
          if (
            !graph.some(
              (node) =>
                node['@type'] === 'SoftwareApplication' &&
                node.name === options.name &&
                node.url === home &&
                typeof node.applicationCategory === 'string' &&
                node.applicationCategory !== '',
            )
          ) {
            found.push(
              `its structured data names no SoftwareApplication ${options.name} at ${home}, with its category`,
            );
          }
        } catch (error) {
          found.push(`its structured data does not parse: ${(error as Error).message}`);
        }
      }
    }
    for (const reason of found) problems.push({ page, reason });
  }
  // A page whose source was not built is in no sitemap either, and no other check sees it missing.
  for (const page of sources.keys()) {
    if (page !== NOT_FOUND_SOURCE && !pages.has(page)) {
      problems.push({ page, reason: 'its source gives it, and the build made no page of it' });
    }
  }
  problems.push(...checkSitemap(options, home, pages));
  return { checked: pages.size, problems };
};

const locations = (xml: string): string[] =>
  [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((match) => decodeEntities(match[1] ?? ''));

// robots.txt names the sitemap's index, whose sitemaps are files of the site, which list every
// page that was checked and nothing else.
const checkSitemap = (options: SeoOptions, home: string, pages: Set<string>): SeoProblem[] => {
  const problem = (reason: string): SeoProblem[] => [{ page: 'robots.txt', reason }];
  const robots = join(options.distDir, 'robots.txt');
  if (!existsSync(robots)) return problem('there is no robots.txt');
  const named = /^Sitemap: (\S+)$/m.exec(readFileSync(robots, 'utf8'))?.[1];
  if (named === undefined) return problem('robots.txt names no sitemap');
  const fileOf = (url: string): string | null => {
    if (!url.startsWith(home)) return null;
    const path = join(options.distDir, url.slice(home.length));
    return existsSync(path) && statSync(path).isFile() ? path : null;
  };
  const index = fileOf(named);
  if (index === null) return problem(`robots.txt names ${named}, which is not a file of the site`);
  const listed = new Set<string>();
  for (const sitemap of locations(readFileSync(index, 'utf8'))) {
    const file = fileOf(sitemap);
    if (file === null)
      return problem(`the sitemap's index names ${sitemap}, which is not a file of the site`);
    for (const url of locations(readFileSync(file, 'utf8'))) {
      listed.add(url.startsWith(home) ? url.slice(home.length) : url);
    }
  }
  const problems: SeoProblem[] = [];
  for (const page of pages) {
    if (!listed.has(page))
      problems.push({ page: page || '/', reason: 'the sitemap does not list it' });
  }
  for (const entry of listed) {
    if (!pages.has(entry))
      problems.push({ page: 'sitemap', reason: `it lists ${entry}, which is no page of the site` });
  }
  return problems;
};

if (import.meta.main) {
  const websiteDir = resolve(import.meta.dir, '..');
  const distDir = join(websiteDir, 'dist');
  if (!existsSync(distDir)) {
    console.error(`no built site in ${distDir}; run astro build first`);
    process.exit(1);
  }
  const { checked, problems } = checkSeo({
    distDir,
    contentDir: join(websiteDir, 'src', 'content', 'docs'),
    origin: site,
    base,
    name,
  });
  for (const problem of problems) console.error(`${problem.page || '/'}: ${problem.reason}`);
  if (problems.length > 0) {
    console.error(`${problems.length} problem(s) in what ${checked} pages tell search engines`);
    process.exit(1);
  }
  console.log(`what ${checked} pages tell search engines checked`);
}
