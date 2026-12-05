import { defineRouteMiddleware } from '@astrojs/starlight/route-data';
import { base, repository, site } from '../site.ts';

const home = `${site}${base}/`;

// What the home page tells search engines the site and the program are.
const structuredData = (description: string) => ({
  '@context': 'https://schema.org',
  '@graph': [
    { '@type': 'WebSite', '@id': `${home}#website`, name: 'nullrivet', url: home },
    {
      '@type': 'SoftwareApplication',
      '@id': `${home}#software`,
      name: 'nullrivet',
      url: home,
      description,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Linux, macOS',
      license: 'https://www.apache.org/licenses/LICENSE-2.0',
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      sameAs: [repository],
    },
  ],
});

export const onRequest = defineRouteMiddleware((context) => {
  const route = context.locals.starlightRoute;
  const { searchTitle, description } = route.entry.data;
  const isHome = route.id === '';
  for (const tag of route.head) {
    if (searchTitle !== undefined && tag.tag === 'title') {
      tag.content = `${searchTitle} | ${route.siteTitle}`;
    } else if (searchTitle !== undefined && tag.attrs?.property === 'og:title') {
      tag.attrs.content = searchTitle;
    } else if (isHome && tag.attrs?.property === 'og:type') {
      tag.attrs.content = 'website';
    }
  }
  if (isHome) {
    route.head.push({
      tag: 'script',
      attrs: { type: 'application/ld+json' },
      content: JSON.stringify(structuredData(description)),
    });
  }
});
