import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_UNREAD_BYTES, RecordOutput } from '../../src/daemon/output.ts';

const dir = mkdtempSync(join(tmpdir(), 'nullrivet-daemon-output-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('RecordOutput', () => {
  test('refuses a FIFO at once, without waiting for a reader', () => {
    const fifo = join(dir, 'records.jsonl');
    expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
    expect(() => RecordOutput.open(fifo, () => {})).toThrow();
  });

  test('stops writing, and says so once, when stdout leaves its records unread', () => {
    const failures: string[] = [];
    const held: (() => void)[] = [];
    const output = RecordOutput.open(undefined, (why) => failures.push(why), {
      write: (_line, written) => held.push(written),
      on: () => undefined,
    });
    const large = { type: 'session', report: 'x'.repeat(1024 * 1024) };
    for (let i = 0; i < 20; i += 1) output.write(large);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('stdout is not read');
    expect(held.length).toBeLessThanOrEqual(Math.ceil(MAX_UNREAD_BYTES / (1024 * 1024)) + 1);
  });

  test('goes on while its reader takes the records', () => {
    const failures: string[] = [];
    const output = RecordOutput.open(undefined, (why) => failures.push(why), {
      write: (_line, written) => written(),
      on: () => undefined,
    });
    for (let i = 0; i < 40; i += 1)
      output.write({ type: 'session', report: 'x'.repeat(1024 * 1024) });
    expect(failures).toEqual([]);
  });
});
