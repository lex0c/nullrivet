import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  judgeAgainst,
  judgeRun,
  parseSamples,
  type Sample,
  SOAK_CRITERIA,
} from '../../scripts/soak-criteria.ts';

const SCRIPT = resolve(import.meta.dir, '../../scripts/soak-criteria.ts');
const root = mkdtempSync(join(tmpdir(), 'nullrivet-soak-criteria-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// A run of `hours` hours, a sample a minute, its RSS given by the minute.
const run = (
  hours: number,
  rss: (minute: number) => number,
  extra: Partial<Omit<Sample, 'elapsed' | 'rss'>> = {},
  receiver: (minute: number) => string = () => '',
): Sample[] =>
  Array.from({ length: hours * 60 + 1 }, (_, minute) => ({
    elapsed: minute * 60,
    rss: rss(minute),
    fds: extra.fds ?? 13,
    threads: extra.threads ?? 15,
    receiver: receiver(minute),
  }));

describe('the criteria of the soak', () => {
  test('pass a run whose memory settles after its first hour', () => {
    const verdict = judgeRun(run(24, (minute) => (minute < 60 ? 40_000 + minute * 200 : 52_000)));
    expect(verdict.problems).toEqual([]);
    expect(verdict.measures.growthKiB).toBe(0);
  });

  test('take an hour by its median, not by a sample of it', () => {
    // One sample of each hour far above the rest, as a burst of allocations before a collection.
    const verdict = judgeRun(run(24, (minute) => (minute % 60 === 30 ? 90_000 : 52_000)));
    expect(verdict.measures.growthKiB).toBe(0);
    expect(verdict.problems.filter((problem) => problem.includes('grew'))).toEqual([]);
  });

  test('fail a memory that grows from the second hour to the last', () => {
    const verdict = judgeRun(run(24, (minute) => 50_000 + minute * 10));
    expect(verdict.measures.growthKiB).toBeGreaterThan(SOAK_CRITERIA.growthKiB);
    expect(verdict.problems.some((problem) => problem.includes('grew'))).toBe(true);
    expect(verdict.problems.some((problem) => problem.includes('an hour at the end'))).toBe(true);
  });

  test('fail a memory that rises over the last 12 hours, though it ends where it began', () => {
    const verdict = judgeRun(
      run(24, (minute) => (minute < 12 * 60 ? 60_000 - minute * 10 : 52_800 + (minute - 720) * 10)),
    );
    expect(verdict.measures.slopeKiBPerHour).toBeCloseTo(600, 0);
    expect(verdict.problems.some((problem) => problem.includes('an hour at the end'))).toBe(true);
  });

  test('fail descriptors or threads that grow past those of the second hour', () => {
    const fds = judgeRun(run(24, () => 52_000, { fds: 13 }));
    expect(fds.measures.descriptors).toBe(0);
    const grown = run(24, () => 52_000).map((sample) =>
      sample.elapsed > 20 * 3600 ? { ...sample, fds: 16, threads: 18 } : sample,
    );
    const verdict = judgeRun(grown);
    expect(verdict.measures.descriptors).toBe(3);
    expect(verdict.measures.threads).toBe(3);
    expect(verdict.problems).toHaveLength(2);
  });

  test('compare the memory after each outage with the memory before it', () => {
    const down = (minute: number): string =>
      (minute >= 240 && minute < 300) || (minute >= 660 && minute < 720) ? 'down' : 'up';
    const settled = judgeRun(run(24, () => 52_000, {}, down));
    expect(settled.measures.outage1KiB).toBe(0);
    expect(settled.measures.outage2KiB).toBe(0);
    expect(settled.problems).toEqual([]);
    // Held after the second outage: 8 MiB more from then on.
    const held = judgeRun(run(24, (minute) => (minute < 720 ? 52_000 : 60_192), {}, down));
    expect(held.measures.outage2KiB).toBe(8_192);
    expect(held.problems.some((problem) => problem.includes('after outage 2'))).toBe(true);
  });

  test('refuse to judge a run shorter than three hours', () => {
    expect(judgeRun(run(2, () => 52_000)).problems).toEqual(['2 hours: 3 at least are needed']);
  });

  test("compare a run's memory with the run's without telemetry from the second hour on", () => {
    const off = run(24, (minute) => (minute < 60 ? 30_000 : 52_000));
    expect(
      judgeAgainst(
        off,
        run(24, () => 64_000),
      ).measures.telemetryKiB,
    ).toBe(12_000);
    expect(
      judgeAgainst(
        off,
        run(24, () => 64_000),
      ).problems,
    ).toEqual([]);
    expect(
      judgeAgainst(
        off,
        run(24, () => 80_000),
      ).problems,
    ).toHaveLength(1);
  });

  test("read the samples daemon-soak.ts writes, its summary's lines left out", () => {
    const samples = parseSamples(
      [
        'elapsed_s,rss_kib,fds,threads,descendants,outside,events_sent,sessions,failed,findings,dropped,receiver',
        '0,40000,13,15,0,0,1,0,0,0,0,up',
        '60,41000,14,15,1,0,120,2,0,2,0,down',
        '# end: clean',
        '',
      ].join('\n'),
    );
    expect(samples).toEqual([
      { elapsed: 0, rss: 40_000, fds: 13, threads: 15, receiver: 'up' },
      { elapsed: 60, rss: 41_000, fds: 14, threads: 15, receiver: 'down' },
    ]);
  });

  describe('the command', () => {
    // The samples as daemon-soak.ts writes them.
    const csv = (samples: Sample[]): string =>
      [
        'elapsed_s,rss_kib,fds,threads,descendants,outside,events_sent,sessions,failed,findings,dropped,receiver',
        ...samples.map(
          (sample) =>
            `${sample.elapsed},${sample.rss},${sample.fds},${sample.threads},0,0,0,0,0,0,0,${sample.receiver}`,
        ),
        '# end: clean',
        '',
      ].join('\n');
    const judge = (args: string[]) => {
      const done = Bun.spawnSync([process.execPath, SCRIPT, ...args], { stderr: 'pipe' });
      return {
        exit: done.exitCode,
        verdicts: done.stdout
          .toString()
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      };
    };
    const off = join(root, 'off.csv');
    const healthy = join(root, 'healthy.csv');
    writeFileSync(off, csv(run(24, () => 52_000)));
    // 25,000 KiB above the run without telemetry, past its limit of 20 MiB.
    writeFileSync(healthy, csv(run(24, () => 77_000)));

    test('takes the first file as the run without telemetry when no --hour is given', () => {
      const { exit, verdicts } = judge([off, healthy]);
      expect(exit).toBe(1);
      expect(verdicts.map((verdict) => verdict.file)).toEqual([off, healthy]);
      expect(verdicts[0]?.telemetryKiB).toBeUndefined();
      expect(verdicts[1]?.telemetryKiB).toBe(25_000);
      expect(verdicts[1]?.pass).toBe(false);
    });

    test('reads --hour wherever it is given', () => {
      for (const args of [
        ['--hour', '3600', off, healthy],
        [off, healthy, '--hour', '3600'],
      ]) {
        const { exit, verdicts } = judge(args);
        expect(exit).toBe(1);
        expect(verdicts.map((verdict) => verdict.file)).toEqual([off, healthy]);
        expect(verdicts[1]?.telemetryKiB).toBe(25_000);
      }
    });
  });
});
