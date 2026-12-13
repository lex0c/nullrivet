import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  providerRecord,
  RECORDED_SETTINGS,
  UNRECORDED_SETTINGS,
} from '../../evals/provider-settings.ts';
import { DEFAULT_ANTHROPIC_BASE_URL } from '../../src/providers/anthropic/index.ts';
import { FAMILY_ADAPTERS } from '../../src/providers/catalog.ts';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('the provider of an evaluation run', () => {
  test("records the origin, the path by its SHA-256, and the family's known settings alone", () => {
    const record = providerRecord('openai/gpt-x', {
      NULLRIVET_OPENAI_BASE_URL: 'https://user:pw@gateway.example/v1/sk-path-token/?key=q#f',
      NULLRIVET_OPENAI_REASONING_REPLAY: 'off',
      NULLRIVET_OPENAI_PROMPT_CACHE_RETENTION: '',
      NULLRIVET_OPENAI_GATEWAY_TOKEN: 'unknown-setting-value',
      NULLRIVET_ANTHROPIC_THINKING: 'adaptive',
      OPENAI_API_KEY: 'api-key-value',
    });
    expect(record).toEqual({
      endpoint: 'https://gateway.example',
      endpointPathSha256: sha256('/v1/sk-path-token/'),
      settings: { NULLRIVET_OPENAI_REASONING_REPLAY: 'off' },
    });
    for (const secret of [
      'pw',
      'sk-path-token',
      'key=q',
      'unknown-setting-value',
      'api-key-value',
    ]) {
      expect(JSON.stringify(record)).not.toContain(secret);
    }
  });

  test("records the family's endpoint where none is set, and says when the one set is invalid", () => {
    const url = new URL(DEFAULT_ANTHROPIC_BASE_URL);
    expect(providerRecord('anthropic/claude-x', {})).toEqual({
      endpoint: url.origin,
      endpointPathSha256: sha256(url.pathname),
      settings: {},
    });
    expect(providerRecord('ollama/qwen3:8b', { NULLRIVET_OLLAMA_BASE_URL: 'ftp://host' })).toEqual({
      endpoint: 'invalid NULLRIVET_OLLAMA_BASE_URL',
      endpointPathSha256: null,
      settings: {},
    });
    expect(providerRecord('nofamily/model', {})).toEqual({
      endpoint: null,
      endpointPathSha256: null,
      settings: {},
    });
  });

  // A setting nullrivet comes to read is recorded or left out by a decision taken here, never by
  // its prefix.
  test('names each setting the providers read, recorded or not, and no other', () => {
    const root = join(import.meta.dir, '..', '..');
    const read = new Set<string>();
    for (const file of new Bun.Glob('src/providers/**/*.ts').scanSync(root)) {
      for (const name of readFileSync(join(root, file), 'utf8').match(/NULLRIVET_[A-Z0-9_]+/g) ??
        []) {
        read.add(name);
      }
    }
    const baseUrls = Object.values(FAMILY_ADAPTERS).map((adapter) => adapter.baseUrlEnv);
    const named = [...Object.values(RECORDED_SETTINGS).flat(), ...UNRECORDED_SETTINGS, ...baseUrls];
    expect([...read].sort()).toEqual([...named].sort());
  });
});
