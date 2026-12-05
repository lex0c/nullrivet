import { defineCollection } from 'astro:content';
import { docsLoader } from '@astrojs/starlight/loaders';
import { docsSchema } from '@astrojs/starlight/schema';
import { z } from 'astro/zod';

// Search engines show about 160 characters of a description and 60 of a title, and cut the rest:
// every page has a description within that, and may give search engines a title of its own, which
// the site's name follows, apart from the one its heading and the sidebar show.
export const collections = {
  docs: defineCollection({
    loader: docsLoader(),
    schema: docsSchema({
      extend: z.object({
        description: z.string().min(1).max(160),
        searchTitle: z.string().min(1).max(48).optional(),
      }),
    }),
  }),
};
