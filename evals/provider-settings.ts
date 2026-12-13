import { createHash } from 'node:crypto';
import { FAMILY_ADAPTERS, findCatalogEntry } from '../src/providers/catalog.ts';
import type { Env } from '../src/providers/env.ts';
import { isProviderFamily, modelBaseUrl } from '../src/providers/resolve.ts';
import type { ProviderFamily } from '../src/providers/types.ts';

// The settings of each family that change what its model is asked, or how its answer is counted,
// recorded with each run by name and value. These alone: a variable of a family's prefix that
// nullrivet does not read can hold anything, a credential included. The base URLs are recorded as
// the endpoint.
export const RECORDED_SETTINGS: Readonly<Record<ProviderFamily, readonly string[]>> = {
  anthropic: [
    'NULLRIVET_ANTHROPIC_CACHE_TTL',
    'NULLRIVET_ANTHROPIC_REASONING_REPLAY',
    'NULLRIVET_ANTHROPIC_THINKING',
  ],
  openai: [
    'NULLRIVET_OPENAI_INCLUDE_USAGE',
    'NULLRIVET_OPENAI_PROMPT_CACHE_RETENTION',
    'NULLRIVET_OPENAI_REASONING_REPLAY',
  ],
  ollama: [
    'NULLRIVET_OLLAMA_KEEP_ALIVE',
    'NULLRIVET_OLLAMA_NUM_CTX',
    'NULLRIVET_OLLAMA_REASONING_REPLAY',
  ],
  openrouter: ['NULLRIVET_OPENROUTER_REASONING_REPLAY'],
  google: [],
  xai: [],
};

// Read by nullrivet and not recorded: OpenRouter's attribution of the requests to an application,
// which changes nothing of the answer.
export const UNRECORDED_SETTINGS: readonly string[] = [
  'NULLRIVET_OPENROUTER_REFERER',
  'NULLRIVET_OPENROUTER_TITLE',
];

export interface ProviderRecord {
  // The origin the model's requests go to, resolved as the CLI resolves it, and the SHA-256 of
  // its path: a gateway's path can hold a credential, and two paths on one origin still differ.
  endpoint: string | null;
  endpointPathSha256: string | null;
  settings: Record<string, string>;
}

export const providerRecord = (id: string, env: Env): ProviderRecord => {
  const family = id.slice(0, Math.max(id.indexOf('/'), 0));
  if (!isProviderFamily(family)) return { endpoint: null, endpointPathSha256: null, settings: {} };
  const adapter = FAMILY_ADAPTERS[family];
  const settings: Record<string, string> = {};
  for (const name of RECORDED_SETTINGS[family]) {
    const value = env[name];
    if (value !== undefined && value !== '') settings[name] = value;
  }
  const base = modelBaseUrl(adapter, findCatalogEntry(id), env);
  if (base === undefined) {
    return { endpoint: `invalid ${adapter.baseUrlEnv}`, endpointPathSha256: null, settings };
  }
  const url = new URL(base);
  return {
    endpoint: url.origin,
    endpointPathSha256: createHash('sha256').update(url.pathname).digest('hex'),
    settings,
  };
};
