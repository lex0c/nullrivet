import { afterEach, describe, expect, test } from 'bun:test';
import { linkSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExecutableWatch, verifiedWhileUsable } from '../../src/daemon/executable.ts';
import type { OutputRecord } from '../../src/daemon/supervisor.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// An executable that an installation replaces by a rename, as an update does, and a watch of it
// that reads the version the test says the file in place reports. A second link to the first file
// stands for /proc/self/exe: it names the file the daemon runs after the path names another.
const watched = (running = '1.7.0', replacedBefore?: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-executable-')));
  dirs.push(dir);
  const path = join(dir, 'nullrivet');
  const image = join(dir, 'image');
  writeFileSync(path, 'first');
  linkSync(path, image);
  let reports: string | null = running;
  let asked = 0;
  let duringLook: (() => void) | null = null;
  const records: OutputRecord[] = [];
  let installs = 0;
  const install = (version: string | null): void => {
    installs += 1;
    reports = version;
    writeFileSync(join(dir, 'staged'), `install ${installs}`);
    renameSync(join(dir, 'staged'), path);
  };
  if (replacedBefore !== undefined) install(replacedBefore);
  const watch = new ExecutableWatch(
    path,
    image,
    running,
    async () => {
      asked += 1;
      const version = reports;
      const then = duringLook;
      duringLook = null;
      then?.();
      return version;
    },
    (record) => records.push(record),
  );
  return {
    path,
    watch,
    records,
    install,
    asked: () => asked,
    // Runs once, while the next version is read: as an installation that ends during a look.
    whileReading: (run: () => void) => {
      duringLook = run;
    },
  };
};

describe("the daemon's executable", () => {
  test('lets tasks start while it is the one the daemon started from, without running it', async () => {
    const at = watched();
    expect(await at.watch.problem()).toBeNull();
    expect(at.records).toEqual([]);
    expect(at.asked()).toBe(0);
  });

  test('replaced by a later release of the same major version, is recorded once and lets tasks start', async () => {
    const at = watched();
    at.install('1.8.0');
    expect(await at.watch.problem()).toBeNull();
    expect(await at.watch.problem()).toBeNull();
    expect(at.records).toEqual([
      {
        type: 'daemon.restart_required',
        executable: at.path,
        runningVersion: '1.7.0',
        installedVersion: '1.8.0',
      },
    ]);
    expect(at.asked()).toBe(1);
    at.install('1.9.0');
    expect(await at.watch.problem()).toBeNull();
    expect(at.records.map((record) => record.installedVersion)).toEqual(['1.8.0', '1.9.0']);
  });

  test('replaced by another major version, or by one that reports none, holds the tasks back', async () => {
    const at = watched();
    at.install('2.0.0');
    expect(await at.watch.problem()).toBe(
      `the executable ${at.path} was replaced by nullrivet 2.0.0, of another major version than the daemon's 1.7.0: restart the daemon`,
    );
    at.install(null);
    expect(await at.watch.problem()).toBe(
      `the executable ${at.path} was replaced by one that reports no version: restart the daemon`,
    );
    expect(at.records.map((record) => record.installedVersion)).toEqual(['2.0.0', null]);
  });

  // An earlier release may not know an option the daemon passes to its tasks.
  test('replaced by an earlier release of the same major version, holds the tasks back', async () => {
    const at = watched('1.8.0');
    at.install('1.7.0');
    expect(await at.watch.problem()).toBe(
      `the executable ${at.path} was replaced by nullrivet 1.7.0, older than the daemon's 1.8.0: restart the daemon`,
    );
    at.install('1.8.0');
    expect(await at.watch.problem()).toBeNull();
  });

  test('replaced before the watch began, is told from the file the daemon runs', async () => {
    const at = watched('1.7.0', '2.0.0');
    expect(await at.watch.problem()).toBe(
      `the executable ${at.path} was replaced by nullrivet 2.0.0, of another major version than the daemon's 1.7.0: restart the daemon`,
    );
    expect(at.records).toHaveLength(1);
  });

  // A task is started from the file the answer is about: one replaced while its version was read
  // is looked at anew.
  test('replaced again while it is looked at, is judged as it is when the answer is given', async () => {
    const at = watched();
    at.install('1.8.0');
    at.whileReading(() => at.install('2.0.0'));
    expect(await at.watch.problem()).toBe(
      `the executable ${at.path} was replaced by nullrivet 2.0.0, of another major version than the daemon's 1.7.0: restart the daemon`,
    );
    expect(at.records.map((record) => record.installedVersion)).toEqual(['1.8.0', '2.0.0']);
  });

  test('is looked at once for the sessions that start together', async () => {
    const at = watched();
    at.install('1.8.0');
    const problems = await Promise.all([
      at.watch.problem(),
      at.watch.problem(),
      at.watch.problem(),
    ]);
    expect(problems).toEqual([null, null, null]);
    expect(at.asked()).toBe(1);
    expect(at.records).toHaveLength(1);
  });

  test('removed, holds the tasks back', async () => {
    const at = watched();
    rmSync(at.path);
    expect(await at.watch.problem()).toStartWith(`the executable ${at.path} cannot be read: `);
  });

  test('verifies evidence only while it would start a task', async () => {
    const at = watched();
    const signal = new AbortController().signal;
    let verified = 0;
    const verify = verifiedWhileUsable(at.watch, async () => {
      verified += 1;
      return 'complete';
    });
    expect(await verify('/log', undefined, signal)).toBe('complete');
    at.install('2.0.0');
    expect(await verify('/log', undefined, signal)).toBeNull();
    expect(verified).toBe(1);
    expect(await verifiedWhileUsable(null, async () => 'complete')('/log', undefined, signal)).toBe(
      'complete',
    );
  });
});
