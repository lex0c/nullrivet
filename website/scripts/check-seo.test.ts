import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkSeo, type SeoOptions } from './check-seo.ts';

const origin = 'https://example.org';
const home = `${origin}/docs/`;

let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

const write = (path: string, content: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

interface Page {
  title: string;
  search?: string;
  description?: string;
  // The head as built, when a test changes it.
  head?: string;
  // The source's frontmatter, when a test changes it.
  frontmatter?: string;
}

const descriptionOf = (page: Page): string => page.description ?? `About ${page.title}.`;

const SOFTWARE = `{"@type":"SoftwareApplication","name":"example","url":"${home}","applicationCategory":"DeveloperApplication"}`;

// The head the site builds for a page at `path`, from its source's titles and description.
const headOf = (path: string, page: Page): string => {
  const shown = page.search ?? page.title;
  return [
    `<title>${shown} | example</title>`,
    `<meta name="description" content="${descriptionOf(page)}"/>`,
    `<link rel="canonical" href="${home}${path}"/>`,
    `<meta property="og:title" content="${shown}"/>`,
    `<meta property="og:description" content="${descriptionOf(page)}"/>`,
    `<meta property="og:image" content="${home}og.png"/>`,
    path === ''
      ? `<script type="application/ld+json">{"@graph":[{"@type":"WebSite","url":"${home}"},${SOFTWARE}]}</script>`
      : '',
  ].join('');
};

// A built site of `pages`, by address path, with their sources, the page for a missing address and
// its source, a sitemap of them and robots.txt; `files` replaces or adds files of the built site.
const fixture = (pages: Record<string, Page>, files: Record<string, string> = {}): SeoOptions => {
  root = mkdtempSync(join(tmpdir(), 'check-seo-'));
  const distDir = join(root, 'dist');
  const contentDir = join(root, 'docs');
  for (const [path, page] of Object.entries(pages)) {
    write(
      join(distDir, path, 'index.html'),
      `<html><head>${page.head ?? headOf(path, page)}</head></html>`,
    );
    const search = page.search === undefined ? '' : `searchTitle: ${page.search}\n`;
    write(
      join(contentDir, `${path === '' ? 'index' : path.replace(/\/$/, '')}.mdx`),
      `---\n${page.frontmatter ?? `title: ${page.title}\n${search}description: ${descriptionOf(page)}\n`}---\n`,
    );
  }
  write(join(contentDir, '404.md'), '---\ntitle: Not found\ndescription: No such page.\n---\n');
  const urls = Object.keys(pages).map((path) => `<url><loc>${home}${path}</loc></url>`);
  const built: Record<string, string> = {
    'og.png': 'png',
    '404.html': '<html><head><title>Not found | example</title></head></html>',
    'robots.txt': `User-agent: *\nAllow: /\n\nSitemap: ${home}sitemap-index.xml\n`,
    'sitemap-index.xml': `<sitemapindex><sitemap><loc>${home}sitemap-0.xml</loc></sitemap></sitemapindex>`,
    'sitemap-0.xml': `<urlset>${urls.join('')}</urlset>`,
    ...files,
  };
  for (const [path, content] of Object.entries(built)) write(join(distDir, path), content);
  return { distDir, contentDir, origin, base: '/docs', name: 'example' };
};

const PAGES: Record<string, Page> = {
  '': { title: 'Overview', search: 'What example is' },
  'guide/': { title: 'Guide' },
  'guide/install/': { title: 'Installation', search: 'Install example' },
};

const problems = (options: SeoOptions): string[] =>
  checkSeo(options).problems.map((problem) => `${problem.page || '/'}: ${problem.reason}`);

describe('checkSeo', () => {
  test('passes a site whose pages say what their sources give, the page for a missing one aside', () => {
    const options = fixture(PAGES);
    expect(checkSeo(options)).toEqual({ checked: 3, problems: [] });
  });

  test('refuses a title or an og:title other than the search title, or the title', () => {
    const install = PAGES['guide/install/'] as Page;
    const guide = PAGES['guide/'] as Page;
    expect(
      problems(
        fixture({
          ...PAGES,
          'guide/install/': {
            ...install,
            head: headOf('guide/install/', { title: 'Installation' }),
          },
          'guide/': {
            ...guide,
            head: headOf('guide/', guide).replace('content="Guide"', 'content="Other"'),
          },
        }),
      ).sort(),
    ).toEqual([
      'guide/: its og:title is "Other" instead of "Guide"',
      'guide/install/: its og:title is "Installation" instead of "Install example"',
      'guide/install/: its title is "Installation | example" instead of "Install example | example"',
    ]);
  });

  test('refuses a page without a description, or with two canonical links', () => {
    const guide = PAGES['guide/'] as Page;
    const head = headOf('guide/', guide);
    expect(
      problems(
        fixture({
          ...PAGES,
          'guide/': {
            ...guide,
            head: head
              .replace(/<meta name="description"[^>]*>/, '')
              .replace(
                '<link rel="canonical"',
                `<link rel="canonical" href="${home}"/><link rel="canonical"`,
              ),
          },
        }),
      ),
    ).toEqual([
      'guide/: 0 descriptions instead of one',
      'guide/: 2 canonical links instead of one',
    ]);
  });

  test('refuses a description or an og:description other than the one its source gives', () => {
    const guide = PAGES['guide/'] as Page;
    const install = PAGES['guide/install/'] as Page;
    const head = headOf('guide/', guide);
    expect(
      problems(
        fixture({
          ...PAGES,
          'guide/': {
            ...guide,
            head: head.replace(
              '<meta name="description" content="About Guide."/>',
              '<meta name="description" content=""/>',
            ),
          },
          'guide/install/': {
            ...install,
            head: headOf('guide/install/', install).replace(
              '<meta property="og:description" content="About Installation."/>',
              '<meta property="og:description" content="Something else."/>',
            ),
          },
        }),
      ),
    ).toEqual([
      'guide/: its description is "" instead of "About Guide."',
      'guide/install/: its og:description is "Something else." instead of "About Installation."',
    ]);
  });

  test('refuses a page whose source gives no description, or without an og:description', () => {
    const guide = PAGES['guide/'] as Page;
    const install = PAGES['guide/install/'] as Page;
    expect(
      problems(
        fixture({
          ...PAGES,
          'guide/': { ...guide, frontmatter: 'title: Guide\n' },
          'guide/install/': {
            ...install,
            head: headOf('guide/install/', install).replace(
              /<meta property="og:description"[^>]*>/,
              '',
            ),
          },
        }),
      ),
    ).toEqual([
      'guide/: its source gives no description',
      'guide/install/: 0 og:description instead of one',
    ]);
  });

  test('refuses a source the build made no page of, the page for a missing address aside', () => {
    const options = fixture(PAGES);
    write(
      join(options.contentDir, 'guide', 'gone.mdx'),
      '---\ntitle: Gone\ndescription: About Gone.\n---\n',
    );
    expect(problems(options)).toEqual([
      'guide/gone/: its source gives it, and the build made no page of it',
    ]);
  });

  test('refuses a canonical link to another address', () => {
    const guide = PAGES['guide/'] as Page;
    expect(
      problems(
        fixture({
          ...PAGES,
          'guide/': { ...guide, head: headOf('guide/', guide).replace(`${home}guide/`, home) },
        }),
      ),
    ).toEqual([`guide/: its canonical link is ${home}, not its own address`]);
  });

  test('refuses two pages with the same title or the same description', () => {
    expect(
      problems(
        fixture({
          ...PAGES,
          'guide/': { title: 'Guide', description: 'The same.' },
          'guide/other/': { title: 'Guide', description: 'The same.' },
        }),
      ),
    ).toEqual([
      'guide/other/: its title is also the one of guide/',
      'guide/other/: its description is also the one of guide/',
    ]);
  });

  test('refuses an Open Graph image that is not a file of the site', () => {
    const options = fixture(PAGES);
    rmSync(join(options.distDir, 'og.png'));
    expect(problems(options)).toEqual([
      `/: its og:image ${home}og.png is not a file of the site`,
      `guide/: its og:image ${home}og.png is not a file of the site`,
      `guide/install/: its og:image ${home}og.png is not a file of the site`,
    ]);
  });

  test('refuses structured data out of the home page, or on it without the site or the program, or not parsing', () => {
    const guide = PAGES['guide/'] as Page;
    const overview = PAGES[''] as Page;
    const block = (json: string) => `<script type="application/ld+json">${json}</script>`;
    const withHome = (data: string) =>
      problems(
        fixture({
          ...PAGES,
          '': { ...overview, head: headOf('', overview).replace(/<script.*<\/script>/, data) },
        }),
      );
    expect(withHome(block('{"@graph":['))[0]).toStartWith(
      '/: its structured data does not parse: ',
    );
    expect(withHome(block('{"@graph":[]}'))).toEqual([
      `/: its structured data names no WebSite at ${home}`,
      `/: its structured data names no SoftwareApplication example at ${home}, with its category`,
    ]);
    const website = `{"@type":"WebSite","url":"${home}"}`;
    for (const software of [
      '',
      `,${SOFTWARE.replace('"name":"example"', '"name":"other"')}`,
      `,${SOFTWARE.replace(`"url":"${home}"`, `"url":"${home}guide/"`)}`,
      `,${SOFTWARE.replace('"applicationCategory":"DeveloperApplication"', '"applicationCategory":""')}`,
    ]) {
      expect(withHome(block(`{"@graph":[${website}${software}]}`))).toEqual([
        `/: its structured data names no SoftwareApplication example at ${home}, with its category`,
      ]);
    }
    expect(withHome('')).toEqual(['/: 0 structured data blocks instead of one']);
    expect(
      problems(
        fixture({ ...PAGES, 'guide/': { ...guide, head: headOf('guide/', guide) + block('{}') } }),
      ),
    ).toEqual(['guide/: holds structured data, which only the home page holds']);
  });

  test('refuses a robots.txt that names no sitemap, and a sitemap that is not the pages', () => {
    expect(problems(fixture(PAGES, { 'robots.txt': 'User-agent: *\n' }))).toEqual([
      'robots.txt: robots.txt names no sitemap',
    ]);
    expect(
      problems(
        fixture(PAGES, {
          'sitemap-0.xml': `<urlset><url><loc>${home}</loc></url><url><loc>${home}gone/</loc></url></urlset>`,
        }),
      ),
    ).toEqual([
      'guide/: the sitemap does not list it',
      'guide/install/: the sitemap does not list it',
      'sitemap: it lists gone/, which is no page of the site',
    ]);
  });
});
