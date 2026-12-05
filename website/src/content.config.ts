import { defineCollection } from 'astro:content';
import { docsLoader } from '@astrojs/starlight/loaders';
import { docsSchema } from '@astrojs/starlight/schema';
import { z } from 'astro/zod';

// Every page has a description, and may give search engines a title of its own, which the site's
// name follows, apart from the one its heading and the sidebar show. Their lengths are the site's
// own limits, 160 characters and 60 with the name: search engines cut a title or a description to
// the width of the results they show, which depends on the device and the query, and these lengths
// usually fit.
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
