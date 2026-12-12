import { afterAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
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
import {
  type KeptBudget,
  type KeptBudgetDeps,
  keptBudget,
  readBudgetFile,
  writeBudgetFile,
} from '../../src/daemon/budget-file.ts';

const root = mkdtempSync(join(tmpdir(), 'nullrivet-daemon-budget-'));
const opened: KeptBudget[] = [];
afterAll(async () => {
  for (const kept of opened) await kept.close(0);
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

// A daemon's budget, whose lock a later one of the test takes once it is closed.
const keep = async (
  path: string,
  reading: { monotonic: () => number; wall: () => number },
  extra: Partial<KeptBudgetDeps> = {},
): Promise<KeptBudget & { told: string[] }> => {
  const told: string[] = [];
  const kept = await keptBudget(LIMITS, path, {
    tell: (problem) => told.push(problem),
    ...reading,
    ...extra,
  });
  opened.push(kept);
  return { ...kept, told };
};

const START = Date.parse('2026-12-06T10:00:00Z');

// The lock is taken by flock through Linux's C library, as the daemon runs on Linux only.
describe.if(process.platform === 'linux')('keptBudget', () => {
  test('keeps what the hour spent across a restart', async () => {
    const path = fileIn();
    const first = clocks(START);
    const before = await keep(path, first.reading);
    before.budget.reserve(300)?.settle(200);
    first.advance(60_000);
    before.budget.reserve(300)?.settle(100);
    expect(await before.persist()).toBeNull();
    await before.close(1_000);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // A new daemon, ten minutes later, with a monotonic clock of its own.
    const second = clocks(first.clock.wall + 600_000);
    const after = await keep(path, second.reading);
    expect(after.budget.usage()).toEqual({ sessions: 2, tokens: 300 });
    expect(after.budget.reserve(1)).toBeNull();
    // The first session leaves the hour an hour after it started, by the wall clock it was saved
    // with.
    second.advance(HOUR_MS - 600_000 - 60_000 + 1);
    expect(after.budget.usage()).toEqual({ sessions: 1, tokens: 100 });
    expect(after.budget.reserve(1)).not.toBeNull();
    expect([...before.told, ...after.told]).toEqual([]);
    expect(after.unsaved()).toBeNull();
  });

  test('counts a session that ran when the daemon ended at its reservation, from the restart', async () => {
    const path = fileIn();
    const before = await keep(path, clocks(START).reading);
    before.budget.reserve(700);
    await before.persist();
    await before.close(1_000);
    // The daemon ends without the session's end; two hours later it starts again.
    const second = clocks(START + 2 * HOUR_MS);
    const after = await keep(path, second.reading);
    expect(after.budget.usage()).toEqual({ sessions: 0, tokens: 700 });
    expect(after.budget.reserve(400)).toBeNull();
    second.advance(HOUR_MS + 1);
    expect(after.budget.usage()).toEqual({ sessions: 0, tokens: 0 });
  });

  test('counts an entry dated ahead of now, written before the date was set back, for an hour from now', async () => {
    const path = fileIn();
    const before = await keep(path, clocks(START + 24 * HOUR_MS).reading);
    before.budget.reserve(500)?.settle(500);
    await before.persist();
    await before.close(1_000);
    const later = clocks(START);
    const after = await keep(path, later.reading);
    expect(after.budget.usage()).toEqual({ sessions: 1, tokens: 500 });
    later.advance(HOUR_MS + 1);
    expect(after.budget.usage()).toEqual({ sessions: 0, tokens: 0 });
  });

  test('begins with an empty budget when there is no file yet', async () => {
    const kept = await keep(fileIn(), clocks(START).reading);
    expect(kept.budget.usage()).toEqual({ sessions: 0, tokens: 0 });
  });

  test('refuses a budget file another daemon keeps', async () => {
    const path = fileIn();
    await keep(path, clocks(START).reading);
    await expect(keep(path, clocks(START).reading)).rejects.toThrow(
      `another daemon keeps its hourly budget in ${path}`,
    );
  });

  test('keeps aside a file it cannot read, and writes in its place the budget spent until an hour after it changed', async () => {
    const path = fileIn();
    writeFileSync(path, '{"v":1,"entries":[{"startedAt":', { mode: 0o600 });
    const changedAt = statSync(path).ctimeMs;
    const now = clocks(Date.now());
    const kept = await keep(path, now.reading);
    const aside = `${path}.invalid-${now.clock.wall}`;
    expect(kept.told).toEqual([
      `the budget file ${path} is not JSON; it was kept as ${aside}, and the hourly budget is taken as spent until an hour after it last changed, ${new Date(changedAt + HOUR_MS).toISOString()}`,
    ]);
    // Kept, never written over.
    expect(readFileSync(aside, 'utf8')).toBe('{"v":1,"entries":[{"startedAt":');
    expect(kept.budget.reserve(1)).toBeNull();
    // Written spent before the daemon goes on: a restart within the hour finds it so.
    expect(await readBudgetFile(path)).toMatchObject({ entries: [{ tokens: 1_000 }] });
    now.advance(HOUR_MS + 1);
    expect(kept.budget.reserve(1)).not.toBeNull();
  });

  test('takes nothing as spent for a file that changed more than an hour ago', async () => {
    const path = fileIn();
    writeFileSync(path, 'not a budget', { mode: 0o600 });
    const kept = await keep(path, clocks(Date.now() + 2 * HOUR_MS).reading);
    expect(kept.told).toHaveLength(1);
    expect(kept.budget.reserve(1)).not.toBeNull();
  });

  test('keeps aside, without refusing to start, a file the daemon could not have written', async () => {
    const cases: [string, (path: string) => void][] = [
      [
        'can be read or written by its group or by others',
        (path) => {
          writeFileSync(path, '{"v":1,"entries":[]}', { mode: 0o644 });
          chmodSync(path, 0o644);
        },
      ],
      [
        'has more than one link',
        (path) => {
          writeFileSync(path, '{"v":1,"entries":[]}', { mode: 0o600 });
          linkSync(path, `${path}.backup`);
        },
      ],
      ['is not a regular file', (path) => Bun.spawnSync(['mkfifo', path])],
      ['cannot be read: ', (path) => symlinkSync('/etc/hostname', path)],
    ];
    for (const [why, make] of cases) {
      const path = fileIn();
      make(path);
      const now = clocks(Date.now());
      const kept = await keep(path, now.reading);
      expect(kept.told[0]).toStartWith(`the budget file ${path} ${why}`);
      expect(() => lstatSync(`${path}.invalid-${now.clock.wall}`)).not.toThrow();
      expect(await readBudgetFile(path)).toMatchObject({ entries: [{ tokens: 1_000 }] });
    }
  });

  test('leaves the file it found when the write in its place fails, so that a restart takes the budget as spent again', async () => {
    const path = fileIn();
    writeFileSync(path, 'not a budget', { mode: 0o600 });
    const failed = await keep(path, clocks(Date.now()).reading, {
      write: async () => {
        throw new Error('EIO: i/o error');
      },
    });
    expect(failed.told[1]).toBe(`the budget file ${path} cannot be written: EIO: i/o error`);
    expect(readFileSync(path, 'utf8')).toBe('not a budget');
    await failed.close(1_000);
    const restarted = await keep(path, clocks(Date.now() + 1_000).reading);
    expect(restarted.told[0]).toStartWith(`the budget file ${path} has more than one link`);
    expect(restarted.budget.reserve(1)).toBeNull();
  });

  test('refuses to start when a file it cannot read cannot be kept aside', async () => {
    const path = fileIn();
    await (await keep(path, clocks(START).reading)).close(1_000);
    writeFileSync(path, 'not a budget', { mode: 0o600 });
    chmodSync(join(path, '..'), 0o500);
    try {
      await expect(keep(path, clocks(START).reading)).rejects.toThrow(
        `the budget file ${path} is not JSON, and cannot be kept aside`,
      );
    } finally {
      chmodSync(join(path, '..'), 0o700);
    }
    expect(readFileSync(path, 'utf8')).toBe('not a budget');
    // A directory has no second link.
    const directory = fileIn();
    mkdirSync(directory);
    await expect(keep(directory, clocks(START).reading)).rejects.toThrow(
      `the budget file ${directory} is not a regular file, and cannot be kept aside`,
    );
  });

  test('ends the writes under way before letting the lock go', async () => {
    const path = fileIn();
    const kept = await keep(path, clocks(START).reading, {
      write: async (at, entries) => {
        await Bun.sleep(100);
        await writeBudgetFile(at, entries);
      },
    });
    kept.budget.reserve(100);
    await kept.close(5_000);
    expect(await readBudgetFile(path)).toMatchObject({ entries: [{ tokens: 100 }] });
    // Closed, it writes no more.
    kept.budget.reserve(200);
    expect(await kept.persist()).toBe(
      `the budget file ${path} is no longer written: the daemon is stopping`,
    );
    expect(await readBudgetFile(path)).toMatchObject({ entries: [{ tokens: 100 }] });
    expect((await keep(path, clocks(START).reading)).budget.usage()).toEqual({
      sessions: 1,
      tokens: 100,
    });
  });

  test('keeps the lock while a write runs past the time given at the end, until it ends', async () => {
    const path = fileIn();
    let release: () => void = () => {};
    const kept = await keep(path, clocks(START).reading, {
      write: async (at, entries) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        await writeBudgetFile(at, entries);
      },
    });
    kept.budget.reserve(100);
    await kept.close(50);
    await expect(keep(path, clocks(START).reading)).rejects.toThrow(
      `another daemon keeps its hourly budget in ${path}`,
    );
    release();
    const deadline = Date.now() + 5_000;
    while (!existsSync(path) && Date.now() < deadline) await Bun.sleep(10);
    await Bun.sleep(50);
    expect((await keep(path, clocks(START).reading)).budget.usage()).toEqual({
      sessions: 1,
      tokens: 100,
    });
  });

  test('tells a write that failed once, until one succeeds', async () => {
    const path = fileIn();
    let failing = true;
    const kept = await keep(path, clocks(START).reading, {
      write: async (at, entries) => {
        if (failing) throw new Error('ENOSPC: no space left on device');
        await writeBudgetFile(at, entries);
      },
    });
    kept.budget.reserve(100);
    expect(await kept.persist()).toBe(
      `the budget file ${path} cannot be written: ENOSPC: no space left on device`,
    );
    expect(await kept.persist()).not.toBeNull();
    expect(kept.told).toHaveLength(1);
    expect(kept.unsaved()).not.toBeNull();
    failing = false;
    expect(await kept.persist()).toBeNull();
    expect(kept.unsaved()).toBeNull();
    expect(await readBudgetFile(path)).toMatchObject({ entries: [{ tokens: 100 }] });
  });

  test('starts no other write while one past its time runs, then writes the budget as it is', async () => {
    const path = fileIn();
    const written: number[] = [];
    const ended: number[] = [];
    let release: () => void = () => {};
    let held = true;
    const kept = await keep(path, clocks(START).reading, {
      writeMs: 50,
      write: async (at, entries) => {
        written.push(entries.length);
        if (held) {
          held = false;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        await writeBudgetFile(at, entries);
        ended.push(entries.length);
      },
    });
    kept.budget.reserve(100);
    expect(await kept.persist()).toBe(
      `the budget file ${path} was not written within 0.05 seconds`,
    );
    // While it runs, a write is told as failed at once, and none starts.
    kept.budget.reserve(200);
    expect(await kept.persist()).not.toBeNull();
    expect(written).toEqual([1]);
    release();
    // The late write clears the problem when it ends, before the next one, of what changed
    // meanwhile, ends: the file is read once both have, since a read during the second may open
    // the file its rename then replaces.
    const deadline = Date.now() + 5_000;
    while ((ended.length < 2 || kept.unsaved() !== null) && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(ended).toEqual([1, 2]);
    expect(kept.unsaved()).toBeNull();
    expect(written).toEqual([1, 2]);
    expect(await readBudgetFile(path)).toMatchObject({
      entries: [{ tokens: 100 }, { tokens: 200 }],
    });
  });
});

describe('readBudgetFile', () => {
  test('reads what writeBudgetFile wrote, and leaves nothing beside it', async () => {
    const path = fileIn();
    const entries = [
      { startedAt: START, spentAt: START + 1_000, tokens: 10, mcpCalls: 2 },
      { startedAt: START + 2_000, spentAt: null, tokens: 20, mcpCalls: 0 },
    ];
    await writeBudgetFile(path, entries);
    expect(await readBudgetFile(path)).toEqual({ entries });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ v: 1, entries });
    expect(readdirSync(join(path, '..'))).toEqual(['budget.json']);
  });

  test('tells a file that is not a budget file by why', async () => {
    const path = fileIn();
    writeFileSync(path, '{"v":2,"entries":[]}', { mode: 0o600 });
    expect(await readBudgetFile(path)).toMatchObject({
      error: 'is not a budget file of version 1',
    });
    writeFileSync(
      path,
      '{"v":1,"entries":[{"startedAt":1,"spentAt":null,"tokens":-5,"mcpCalls":0}]}',
    );
    expect(await readBudgetFile(path)).toMatchObject({
      error: 'has an entry, entries[0], that is not one of a budget',
    });
  });
});
