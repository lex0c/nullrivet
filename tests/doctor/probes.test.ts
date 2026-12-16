import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostProbes } from '../../src/doctor/probes.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const unreachable = async (): Promise<Response> => {
  throw new Error('no request is expected');
};

describe("the host's probes", () => {
  test('answer with why rather than throw, as for a gh that cannot be run', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-doctor-gh-')));
    dirs.push(dir);
    // A file, which findGh accepts, without the execute bit, which spawning it refuses.
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho gh version 2.62.0\n');
    chmodSync(join(dir, 'gh'), 0o644);
    const answer = await hostProbes({ PATH: dir }, unreachable).gh(new AbortController().signal);
    expect(answer).toEqual({ reason: expect.stringContaining('gh cannot be run') });
  });

  test('do not ask for the latest release of nullrivet run from source', async () => {
    let asked = false;
    const fetch = async (): Promise<Response> => {
      asked = true;
      return new Response(null, { status: 404 });
    };
    const answer = await hostProbes({}, fetch).latestRelease(new AbortController().signal);
    expect(answer).toEqual({ untried: expect.stringContaining('nullrivet runs from source') });
    expect(asked).toBe(false);
  });
});
