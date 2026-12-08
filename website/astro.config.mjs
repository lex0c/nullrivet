import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';
import { base, name, repository, site } from './site.ts';

const description =
  'Open-source, ephemeral AI agent for infrastructure and security in the terminal, with runtime-enforced permissions, sandboxed commands and the model you choose.';

export default defineConfig({
  site,
  base,
  trailingSlash: 'always',
  integrations: [
    starlight({
      title: name,
      description,
      logo: {
        dark: './src/assets/mark-dark.svg',
        light: './src/assets/mark-light.svg',
      },
      favicon: '/favicon.svg',
      social: [{ icon: 'github', label: 'GitHub', href: repository }],
      // Changes to the site go through pull requests on develop, like the rest of the project.
      editLink: { baseUrl: `${repository}/edit/develop/website/` },
      customCss: ['./src/styles/theme.css'],
      components: {
        PageTitle: './src/components/PageTitle.astro',
      },
      routeMiddleware: './src/route-data.ts',
      head: [
        { tag: 'meta', attrs: { property: 'og:image', content: `${site}${base}/og.png` } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        {
          tag: 'meta',
          attrs: {
            property: 'og:image:alt',
            content:
              'The nullrivet logo: the NR monogram, with a crosshair around a terminal prompt, beside the name nullrivet',
          },
        },
        { tag: 'meta', attrs: { name: 'twitter:card', content: 'summary_large_image' } },
      ],
      sidebar: [
        {
          label: 'Getting started',
          items: [
            { label: 'Overview', slug: 'index' },
            'getting-started/installation',
            'getting-started/quickstart',
          ],
        },
        {
          label: 'Using nullrivet',
          items: [
            'using/interactive-mode',
            'using/one-shot-tasks',
            'using/models-and-providers',
            'using/tools',
            'using/cli-reference',
          ],
        },
        {
          label: 'Automation',
          items: [
            'automation/unattended-tasks',
            'automation/daemon',
            'automation/response-broker',
            'automation/events',
            'automation/notifications',
            'automation/mcp-servers',
            'automation/integrations',
          ],
        },
        {
          label: 'Architecture',
          items: [
            'architecture/design-principles',
            'architecture/runtime',
            'architecture/agent-lifecycle',
            'architecture/context-management',
            'architecture/tool-execution',
            'architecture/subagents',
            'architecture/state-and-persistence',
          ],
        },
        {
          label: 'Security',
          items: [
            'security/threat-model',
            'security/execution-modes',
            'security/sandbox-profiles',
            'security/network-isolation',
            'security/proxies',
            'security/engagement-scope',
            'security/virtual-machine',
            'security/evidence-log',
          ],
        },
        {
          label: 'Use cases',
          items: [
            'use-cases/alert-triage',
            'use-cases/host-monitoring',
            'use-cases/active-response',
            'use-cases/process-response',
            'use-cases/host-hardening',
            'use-cases/infrastructure-troubleshooting',
            'use-cases/incident-response',
            'use-cases/security-assessment',
          ],
        },
        {
          label: 'Resources',
          // Repository links name main, the branch the site is deployed from.
          items: [
            { label: 'Technical documentation', link: `${repository}/tree/main/docs` },
            { label: 'Evaluations', link: `${repository}/blob/main/docs/EVALS.md` },
            { label: 'GitHub releases', link: `${repository}/releases` },
            { label: 'Contributing', link: `${repository}/blob/main/CONTRIBUTING.md` },
          ],
        },
      ],
    }),
  ],
});
