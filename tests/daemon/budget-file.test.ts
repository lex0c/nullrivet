import { afterAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keptBudget, readBudgetFile, writeBudgetFile } from '../../src/daemon/budget-file.ts';

const root = mkdtempSync(join(tmpdir(), 'nullrivet-daemon-budget-'));
afterAll(() => {
  chmodSync(root, 0o700);
  rmSync(root, { recursive: true, force: true });
});

let count = 0;
// A directory of its own for each test, and the budget file's path in it.
const fileIn = (): string => {
  count += 1;
  const directory = join(root, `t${count}`);
  mkdirSync(directory, { mode: 0o700 });
  return join(directory, 'budget.json');
};

const HOUR_MS = 3_600_000;
const LIMITS = { sessionsPerHour: 2, tokensPerHour: 1_000 };

// A daemon's clocks: its monotonic clock starts near zero, the wall clock at a date.
const clocks = (wall: number) => {
  const clock = { monotonic: 5, wall };
  return {
    clock,
    reading: { monotonic: () => clock.monotonic, wall: () => clock.wall },
    advance: (ms: number) => {
      clock.monotonic += ms;
      clock.wall += ms;
    },
  };
};

const START = Date.parse('2026-12-06T10:00:00Z');

describe('keptBudget', () => {
  test('keeps what the hour spent across a restart', () => {
    const path = fileIn();
    const told: string[] = [];
    const first = clocks(START);
    const before = keptBudget(LIMITS, path, (problem) => told.push(problem), first.reading);
    before.budget.reserve(300)?.(200);
    first.advance(60_000);
    before.budget.reserve(300)?.(100);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // A new daemon, ten minutes later, with a monotonic clock of its own.
    const second = clocks(first.clock.wall + 600_000);
    const after = keptBudget(LIMITS, path, (problem) => told.push(problem), second.reading);
    expect(after.budget.usage()).toEqual({ sessions: 2, tokens: 300 });
    expect(after.budget.reserve(1)).toBeNull();
    // The first session leaves the hour an hour after it started, by the wall clock it was saved
    // with.
    second.advance(HOUR_MS - 600_000 - 60_000 + 1);
    expect(after.budget.usage()).toEqual({ sessions: 1, tokens: 100 });
    expect(after.budget.reserve(1)).not.toBeNull();
    expect(told).toEqual([]);
    expect(after.unsaved()).toBeNull();
  });

  test('counts a session that ran when the daemon ended at its reservation, from the restart', () => {
    const path = fileIn();
    const first = clocks(START);
    keptBudget(LIMITS, path, () => {}, first.reading).budget.reserve(700);
    // The daemon ends without the session's end; two hours later it starts again.
    const second = clocks(START + 2 * HOUR_MS);
    const after = keptBudget(LIMITS, path, () => {}, second.reading);
    expect(after.budget.usage()).toEqual({ sessions: 0, tokens: 700 });
    expect(after.budget.reserve(400)).toBeNull();
    second.advance(HOUR_MS + 1);
    expect(after.budget.usage()).toEqual({ sessions: 0, tokens: 0 });
  });

  test('counts an entry dated ahead of now, written before the date was set back, for an hour from now', () => {
    const path = fileIn();
    keptBudget(LIMITS, path, () => {}, clocks(START + 24 * HOUR_MS).reading).budget.reserve(500)?.(
      500,
    );
    const later = clocks(START);
    const after = keptBudget(LIMITS, path, () => {}, later.reading);
    expect(after.budget.usage()).toEqual({ sessions: 1, tokens: 500 });
    later.advance(HOUR_MS + 1);
    expect(after.budget.usage()).toEqual({ sessions: 0, tokens: 0 });
  });

  test('begins with an empty budget when there is no file yet', () => {
    const path = fileIn();
    const kept = keptBudget(LIMITS, path, () => {}, clocks(START).reading);
    expect(kept.budget.usage()).toEqual({ sessions: 0, tokens: 0 });
  });

  test('takes the hour to come as spent when the file cannot be read, says so, and writes it again', () => {
    const path = fileIn();
    writeFileSync(path, '{"v":1,"entries":[{"startedAt":', { mode: 0o600 });
    const told: string[] = [];
    const first = clocks(START);
    const kept = keptBudget(LIMITS, path, (problem) => told.push(problem), first.reading);
    expect(told).toEqual([
      `the budget file ${path} is not JSON; the hourly budget is taken as spent for the hour to come`,
    ]);
    expect(kept.budget.reserve(1)).toBeNull();
    // Written again: a restart within the hour finds it spent too.
    const again = keptBudget(LIMITS, path, (problem) => told.push(problem), clocks(START).reading);
    expect(told).toHaveLength(1);
    expect(again.budget.reserve(1)).toBeNull();
    first.advance(HOUR_MS + 1);
    expect(kept.budget.reserve(1)).not.toBeNull();
  });

  test('tells a change it cannot write once, goes on in memory, and writes again when it can', () => {
    const path = fileIn();
    const directory = join(path, '..');
    const told: string[] = [];
    const kept = keptBudget(LIMITS, path, (problem) => told.push(problem), clocks(START).reading);
    chmodSync(directory, 0o500);
    try {
      const settle = kept.budget.reserve(100);
      settle?.(50);
      expect(told).toHaveLength(1);
      expect(told[0]).toStartWith(`the budget file ${path} cannot be written: `);
      expect(kept.unsaved()).toStartWith(`the budget file ${path} cannot be written: `);
      expect(kept.budget.usage()).toEqual({ sessions: 1, tokens: 50 });
    } finally {
      chmodSync(directory, 0o700);
    }
    kept.budget.reserve(100);
    expect(kept.unsaved()).toBeNull();
    expect(readBudgetFile(path)).toMatchObject({ entries: [{ tokens: 50 }, { tokens: 100 }] });
    // No file of a failed write is left beside it.
    expect(readdirSync(directory)).toEqual(['budget.json']);
  });
});

describe('readBudgetFile', () => {
  test('reads what writeBudgetFile wrote', () => {
    const path = fileIn();
    const entries = [
      { startedAt: START, spentAt: START + 1_000, tokens: 10, mcpCalls: 2 },
      { startedAt: START + 2_000, spentAt: null, tokens: 20, mcpCalls: 0 },
    ];
    writeBudgetFile(path, entries);
    expect(readBudgetFile(path)).toEqual({ entries });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ v: 1, entries });
  });

  test('refuses a file that is not one the daemon writes', () => {
    const path = fileIn();
    writeFileSync(path, '{"v":1,"entries":[]}', { mode: 0o644 });
    expect(readBudgetFile(path)).toEqual({
      error: 'can be read or written by its group or by others',
    });
    const link = `${path}.link`;
    chmodSync(path, 0o600);
    symlinkSync(path, link);
    expect(readBudgetFile(link)).toMatchObject({ error: expect.stringContaining('ELOOP') });
    writeFileSync(path, '{"v":2,"entries":[]}');
    expect(readBudgetFile(path)).toEqual({ error: 'is not a budget file of version 1' });
    writeFileSync(
      path,
      '{"v":1,"entries":[{"startedAt":1,"spentAt":null,"tokens":-5,"mcpCalls":0}]}',
    );
    expect(readBudgetFile(path)).toEqual({
      error: 'has an entry, entries[0], that is not one of a budget',
    });
  });
});
