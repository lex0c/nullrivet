import { describe, expect, test } from 'bun:test';
import { identityHash, identityKey, identityOf, type RunIdentity } from '../../evals/identity.ts';

const IDENTITY: RunIdentity = {
  model: 'openrouter/m',
  effort: null,
  commit: 'c1',
  endpoint: 'https://openrouter.ai',
  endpointPathSha256: 'p1',
  providerSettings: { A: '1', B: '2' },
};

describe('the identity of a run', () => {
  test('is the same for the same fields, the settings in any order', () => {
    const reordered = { ...IDENTITY, providerSettings: { B: '2', A: '1' } };
    expect(identityKey(reordered)).toBe(identityKey(IDENTITY));
    expect(identityHash(reordered)).toBe(identityHash(IDENTITY));
    expect(identityHash(IDENTITY)).toMatch(/^[0-9a-f]{16}$/);
  });

  test('differs when any field differs', () => {
    const changes: Partial<RunIdentity>[] = [
      { model: 'openrouter/other' },
      { effort: 'high' },
      { commit: 'c2' },
      { endpoint: 'https://gateway.example' },
      { endpointPathSha256: 'p2' },
      { providerSettings: { A: '1' } },
    ];
    const hashes = changes.map((change) => identityHash({ ...IDENTITY, ...change }));
    expect(new Set([identityHash(IDENTITY), ...hashes]).size).toBe(changes.length + 1);
  });

  test('is read from a line of results, a field it lacks as empty', () => {
    expect(identityOf({ ...IDENTITY, task: 't', passed: true })).toEqual(IDENTITY);
    expect(identityOf({ model: 'openrouter/m' })).toEqual({
      model: 'openrouter/m',
      effort: null,
      commit: '',
      endpoint: null,
      endpointPathSha256: null,
      providerSettings: {},
    });
  });
});
