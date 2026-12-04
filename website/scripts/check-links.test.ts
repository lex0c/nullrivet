import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type CheckOptions, checkLinks, extractLinks, githubSlugs } from './check-links.ts';

const address = {
  origin: 'https://example.github.io',
  base: '/project',
  repository: 'https://github.com/owner/project',
};

const blob = (path: string): string => `${address.repository}/blob/main/${path}`;

let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

const write = (path: string, content: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

// A built site with the given pages, and a repository with the given tracked files.
const fixture = (
  pages: Record<string, string>,
  files: Record<string, string> = {},
): CheckOptions => {
  root = mkdtempSync(join(tmpdir(), 'check-links-'));
  const distDir = join(root, 'dist');
  const repoDir = join(root, 'repo');
  for (const [path, html] of Object.entries(pages)) write(join(distDir, path), html);
  for (const [path, content] of Object.entries(files)) write(join(repoDir, path), content);
  return { distDir, repoDir, tracked: new Set(Object.keys(files)), address };
};

const reasons = (options: CheckOptions): string[] =>
  checkLinks(options).problems.map((problem) => `${problem.link}: ${problem.reason}`);

describe('githubSlugs', () => {
  test('gives the anchors GitHub gives the headings', () => {
    const slugs = githubSlugs(
      [
        '# Sandbox and engagement scope',
        '## The workspace ChangeSet',
        '## read_file',
        '### `--vm` and QEMU (9p)',
        '## Names reached through the proxy ##',
        '## [Linked](https://example.com) heading',
      ].join('\n'),
    );
    expect([...slugs]).toEqual([
      'sandbox-and-engagement-scope',
      'the-workspace-changeset',
      'read_file',
      '--vm-and-qemu-9p',
      'names-reached-through-the-proxy',
      'linked-heading',
    ]);
  });

  test('numbers repeated headings', () => {
    expect([...githubSlugs('## Usage\n## Usage\n## Usage')]).toEqual([
      'usage',
      'usage-1',
      'usage-2',
    ]);
  });

  test('skips a counter another heading already holds', () => {
    expect([...githubSlugs('## Foo\n## Foo 1\n## Foo\n## Foo 1')]).toEqual([
      'foo',
      'foo-1',
      'foo-2',
      'foo-1-1',
    ]);
  });

  test('ignores lines inside fenced code blocks', () => {
    const slugs = githubSlugs('## Before\n```sh\n# a comment\n````\n~~~\n# another\n~~~\n## After');
    expect([...slugs]).toEqual(['before', 'after']);
  });
});

describe('extractLinks', () => {
  test('reads href, src and preview images, and leaves out the canonical URL', () => {
    const html = [
      '<link rel="canonical" href="https://example.github.io/project/404/"/>',
      '<link rel="icon" href="/project/favicon.svg">',
      '<a class="x" href="/project/a/?q=1&amp;r=2">A</a>',
      "<img alt='' src='/project/logo.svg'>",
      '<meta property="og:image" content="https://example.github.io/project/og.png"/>',
      '<meta property="og:url" content="https://example.github.io/project/404/"/>',
    ].join('');
    expect(extractLinks(html)).toEqual([
      '/project/favicon.svg',
      '/project/a/?q=1&r=2',
      '/project/logo.svg',
      'https://example.github.io/project/og.png',
    ]);
  });

  test('reads every candidate of an srcset, with or without descriptors', () => {
    const html = [
      '<source srcset="/project/still.png" media="(prefers-reduced-motion: reduce)"/>',
      '<img src="/project/a.png" srcset="/project/a.png 1x, /project/a@2x.png 2x">',
      "<img srcset='/project/b-480.png 480w,/project/b-960.png 960w'>",
      '<img srcset="/project/c.png?x=1&amp;y=2,">',
      '<img srcset="data:image/png;base64,AAAA 1x">',
    ].join('');
    expect(extractLinks(html)).toEqual([
      '/project/still.png',
      '/project/a.png',
      '/project/a.png',
      '/project/a@2x.png',
      '/project/b-480.png',
      '/project/b-960.png',
      '/project/c.png?x=1&y=2',
      'data:image/png;base64,AAAA',
    ]);
  });
});

describe('checkLinks', () => {
  test('accepts links to built pages, their headings and repository files', () => {
    const options = fixture(
      {
        'index.html': [
          '<a href="/project/guide/">Guide</a>',
          '<a href="guide/#setup">Setup</a>',
          '<a href="#top">Top</a><h1 id="top">Home</h1>',
          `<a href="${blob('docs/GUIDE.md#the-file')}">Deep</a>`,
          `<a href="${address.repository}/tree/main/docs">Docs</a>`,
          `<a href="${address.repository}/releases">Releases</a>`,
          '<a href="https://elsewhere.example/">Elsewhere</a>',
        ].join(''),
        'guide/index.html': '<h2 id="setup">Setup</h2>',
      },
      { 'docs/GUIDE.md': '# Guide\n\n## The file\n' },
    );
    expect(reasons(options)).toEqual([]);
    expect(checkLinks(options).checked).toBe(5);
  });

  test('reports a missing page, a missing heading and a page link without a slash', () => {
    const options = fixture({
      'index.html': [
        '<a href="/project/missing/">x</a>',
        '<a href="/project/guide/#nowhere">x</a>',
        '<a href="/project/guide">x</a>',
        '<a href="/elsewhere/">x</a>',
      ].join(''),
      'guide/index.html': '<h2 id="setup">Setup</h2>',
    });
    expect(reasons(options)).toEqual([
      '/project/missing/: no such page or file in the build',
      '/project/guide/#nowhere: no element with id "nowhere" on that page',
      '/project/guide: a page link must end with a slash',
      '/elsewhere/: not under the base path /project/',
    ]);
  });

  test('checks the links of a site served at the root of its domain', () => {
    const options = {
      ...fixture({
        'index.html': [
          '<a href="/guide/#setup">x</a>',
          '<img src="/logo.svg">',
          '<a href="/project/guide/">x</a>',
          '<a href="/missing/">x</a>',
        ].join(''),
        'guide/index.html': '<h2 id="setup">Setup</h2>',
        'logo.svg': '<svg/>',
      }),
      address: { ...address, origin: 'https://example.com', base: '' },
    };
    expect(reasons(options)).toEqual([
      '/project/guide/: no such page or file in the build',
      '/missing/: no such page or file in the build',
    ]);
  });

  test('reports a missing image that only an srcset names', () => {
    const options = fixture({
      'index.html': [
        '<picture>',
        '<source srcset="/project/demo/still.png" media="(prefers-reduced-motion: reduce)"/>',
        '<img src="/project/demo/anim.gif" alt="">',
        '</picture>',
      ].join(''),
      'demo/anim.gif': 'GIF89a',
    });
    expect(reasons(options)).toEqual([
      '/project/demo/still.png: no such page or file in the build',
    ]);
  });

  test('reports repository links to untracked files, other branches and missing headings', () => {
    const options = fixture(
      {
        'index.html': [
          `<a href="${blob('docs/PRIVATE.md')}">x</a>`,
          `<a href="${address.repository}/blob/develop/docs/GUIDE.md">x</a>`,
          `<a href="${blob('docs/GUIDE.md#renamed')}">x</a>`,
          `<a href="${address.repository}/tree/main/missing">x</a>`,
        ].join(''),
      },
      { 'docs/GUIDE.md': '# Guide\n\n## The file\n' },
    );
    expect(reasons(options)).toEqual([
      `${blob('docs/PRIVATE.md')}: docs/PRIVATE.md is not a file tracked in this revision`,
      `${address.repository}/blob/develop/docs/GUIDE.md: links to the repository must name main`,
      `${blob('docs/GUIDE.md#renamed')}: no heading "renamed" in docs/GUIDE.md`,
      `${address.repository}/tree/main/missing: missing is not a directory tracked in this revision`,
    ]);
  });

  test('reports a malformed escape instead of failing', () => {
    const options = fixture(
      {
        'index.html': [
          '<a href="/project/%E0%A4%A/">x</a>',
          '<a href="/project/#%E0%A4%A">x</a>',
          `<a href="${blob('docs/%E0%A4%A.md')}">x</a>`,
        ].join(''),
      },
      { 'docs/GUIDE.md': '# Guide\n' },
    );
    expect(reasons(options)).toEqual([
      '/project/%E0%A4%A/: malformed percent-encoding',
      '/project/#%E0%A4%A: malformed percent-encoding',
      `${blob('docs/%E0%A4%A.md')}: malformed percent-encoding`,
    ]);
  });

  test('reports a tracked file that is missing from the checkout', () => {
    const options = fixture({ 'index.html': `<a href="${blob('docs/GONE.md')}">x</a>` });
    expect(reasons({ ...options, tracked: new Set(['docs/GONE.md']) })).toEqual([
      `${blob('docs/GONE.md')}: docs/GONE.md is not a file tracked in this revision`,
    ]);
  });

  test('does not resolve a path outside the built site', () => {
    const options = fixture({
      'index.html':
        '<a href="/project/../secret.txt">x</a><a href="/project/..%2fsecret.txt">x</a>',
    });
    expect(reasons(options)).toEqual([
      '/project/../secret.txt: not under the base path /project/',
      '/project/..%2fsecret.txt: outside the built site',
    ]);
  });
});
