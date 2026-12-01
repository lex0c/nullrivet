import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordOutput } from '../../src/daemon/output.ts';

const dir = mkdtempSync(join(tmpdir(), 'nullrivet-daemon-output-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('RecordOutput', () => {
  test('refuses a FIFO at once, without waiting for a reader', () => {
    const fifo = join(dir, 'records.jsonl');
    expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
    expect(() => RecordOutput.open(fifo, () => {})).toThrow();
  });
});
