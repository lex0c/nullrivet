import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

  test('writes to a new file at its path once asked to open it again, as after a rotation', () => {
    const path = join(dir, 'rotated.jsonl');
    const failures: string[] = [];
    const output = RecordOutput.open(path, (why) => failures.push(why), {
      write: (_line, written) => written(),
      on: () => undefined,
    });
    output.write({ type: 'daemon.started' });
    renameSync(path, `${path}.1`);
    output.reopen();
    output.write({ type: 'stats' });
    output.close();
    expect(failures).toEqual([]);
    const types = (file: string) =>
      readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(types(`${path}.1`)).toEqual(['daemon.started']);
    expect(types(path)).toEqual(['stats']);
  });

  test('stops its records when the file at its path cannot be opened again', () => {
    const path = join(dir, 'refused.jsonl');
    const failures: string[] = [];
    const output = RecordOutput.open(path, (why) => failures.push(why), {
      write: (_line, written) => written(),
      on: () => undefined,
    });
    renameSync(path, `${path}.1`);
    // A file others can read, made at its path by a rotation.
    writeFileSync(path, '', { mode: 0o644 });
    chmodSync(path, 0o644);
    output.reopen();
    output.write({ type: 'stats' });
    output.close();
    expect(failures).toEqual([
      `the output file cannot be opened again: the output file ${path} can be read or written by its group or by others`,
    ]);
    expect(readFileSync(path, 'utf8')).toBe('');
  });

  test('says its records are kept once synced, and why not once they failed or are closed', () => {
    const path = join(dir, 'synced.jsonl');
    const taken = { write: (_line: string, written: () => void) => written(), on: () => undefined };
    const output = RecordOutput.open(path, () => {}, taken);
    output.write({ type: 'stats' });
    expect(output.sync()).toBeNull();
    output.close();
    expect(output.sync()).toBe('the records are closed');
    // Records on stdout alone are its reader's to keep.
    expect(RecordOutput.open(undefined, () => {}, taken).sync()).toBeNull();
    const unread = RecordOutput.open(undefined, () => {}, { write: () => {}, on: () => undefined });
    unread.write({ type: 'session', report: 'x'.repeat(MAX_UNREAD_BYTES + 1) });
    expect(unread.sync()).toStartWith('stdout is not read');
  });
});
