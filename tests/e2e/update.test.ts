import { describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { takeLock } from '../../src/update/lock.ts';
import { cliCommand } from './harness.ts';

const EXECUTABLE = process.env.NULLRIVET_EXECUTABLE;

describe('--update', () => {
  test.if(EXECUTABLE === undefined)('from source, refuses to replace anything', () => {
    const run = Bun.spawnSync(cliCommand(['--update']), { stdout: 'pipe', stderr: 'pipe' });
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain('nullrivet runs from source');
  });

  // The compiled executable takes the lock before it reaches the network, so this runs offline,
  // on each platform a release is built for: flock is called through each one's C library.
  test.if(EXECUTABLE !== undefined)(
    'of the compiled executable, refuses while another update holds the lock',
    () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-e2e-update-')));
      try {
        const copy = join(dir, 'nullrivet');
        copyFileSync(resolve(EXECUTABLE as string), copy);
        chmodSync(copy, 0o755);
        const lock = takeLock(join(dir, '.nullrivet-update.lock'));
        if (!('release' in lock))
          throw new Error(`the test could not take the lock: ${JSON.stringify(lock)}`);
        try {
          const run = Bun.spawnSync([copy, '--update'], { stdout: 'pipe', stderr: 'pipe' });
          expect(run.stderr.toString()).toContain(
            `another update of ${copy} is running; nothing was installed`,
          );
          expect(run.exitCode).toBe(1);
        } finally {
          lock.release();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
