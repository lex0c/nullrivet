import { describe, expect, test } from 'bun:test';
import {
  type ExperimentIdentity,
  experimentHash,
  experimentKey,
  experimentOf,
} from '../../evals/identity.ts';

const IDENTITY: ExperimentIdentity = {
  model: 'openrouter/m',
  effort: null,
  commit: 'c1',
  endpoint: 'https://openrouter.ai',
  endpointPathSha256: 'p1',
  providerSettings: { A: '1', B: '2' },
  corpusVersion: 1,
};

describe('the identity of an experiment', () => {
  test('is the same for the same fields, the settings in any order', () => {
    const reordered = { ...IDENTITY, providerSettings: { B: '2', A: '1' } };
    expect(experimentKey(reordered)).toBe(experimentKey(IDENTITY));
    expect(experimentHash(reordered)).toBe(experimentHash(IDENTITY));
    expect(experimentHash(IDENTITY)).toMatch(/^[0-9a-f]{16}$/);
  });

  test('differs when any field differs', () => {
    const changes: Partial<ExperimentIdentity>[] = [
      { model: 'openrouter/other' },
      { effort: 'high' },
      { commit: 'c2' },
      { endpoint: 'https://gateway.example' },
      { endpointPathSha256: 'p2' },
      { providerSettings: { A: '1' } },
      { corpusVersion: 2 },
    ];
    const hashes = changes.map((change) => experimentHash({ ...IDENTITY, ...change }));
    expect(new Set([experimentHash(IDENTITY), ...hashes]).size).toBe(changes.length + 1);
  });

  test('is read from a line of results, a field it lacks as empty', () => {
    expect(experimentOf({ ...IDENTITY, task: 't', passed: true })).toEqual(IDENTITY);
    expect(experimentOf({ model: 'openrouter/m' })).toEqual({
      model: 'openrouter/m',
      effort: null,
      commit: '',
      endpoint: null,
      endpointPathSha256: null,
      providerSettings: {},
      corpusVersion: null,
    });
  });
});
