import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import {
  coreCookie,
  coreSchedulingProblem,
  separateCores,
} from '../../src/sandbox/core-scheduling.ts';

const available = process.platform === 'linux' && coreSchedulingProblem() === null;

// Two threads of one core, as the kernel lists them, or null.
const siblings = (): [number, number] | null => {
  for (let cpu = 0; existsSync(`/sys/devices/system/cpu/cpu${cpu}`); cpu += 1) {
    const path = `/sys/devices/system/cpu/cpu${cpu}/topology/thread_siblings_list`;
    if (!existsSync(path)) continue;
    const listed = readFileSync(path, 'utf8').trim().split(/[,-]/).map(Number);
    if (listed.length >= 2) return [listed[0] as number, listed[1] as number];
  }
  return null;
};

// The time `pid` has run on a processor, in seconds.
const ranFor = (pid: number): number =>
  Number(readFileSync(`/proc/${pid}/schedstat`, 'utf8').split(' ')[0]) / 1e9;

const childrenOf = (pid: number): number[] =>
  readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').split(' ').filter(Boolean).map(Number);

describe.if(available)('a core scheduling cookie', () => {
  test('is given to the process named and what it starts afterwards, not to its caller', async () => {
    const shell = Bun.spawn(['sh', '-c', 'read line; sleep 30 & wait'], { stdin: 'pipe' });
    try {
      separateCores(shell.pid);
      const cookie = coreCookie(shell.pid);
      expect(cookie).not.toBe(0n);
      expect(coreCookie(0)).toBe(0n);
      shell.stdin.write('go\n');
      await shell.stdin.flush();
      const deadline = Date.now() + 5_000;
      while (childrenOf(shell.pid).length === 0 && Date.now() < deadline) await Bun.sleep(20);
      const [sleeper] = childrenOf(shell.pid);
      expect(coreCookie(sleeper as number)).toBe(cookie);
      expect(() => separateCores(2 ** 22 + 1)).toThrow(
        `process ${2 ** 22 + 1} cannot be given a core scheduling cookie: ESRCH`,
      );
    } finally {
      shell.kill('SIGKILL');
    }
  });

  // Two busy loops pinned to the two threads of one core: without a cookie they run at once, each
  // nearly all the time; with one, never at once, so their times add up to no more than the time
  // that passed.
  test.if(siblings() !== null)(
    "keeps the process from running on a core while another runs on the core's other thread",
    async () => {
      const [a, b] = siblings() as [number, number];
      const busy = (cpu: number) =>
        Bun.spawn(['taskset', '-c', String(cpu), 'sh', '-c', 'while :; do :; done']);
      const together = async (separate: boolean): Promise<number> => {
        const loops = [busy(a), busy(b)];
        try {
          if (separate) separateCores((loops[0] as Bun.Subprocess).pid);
          await Bun.sleep(200);
          const before = loops.map(({ pid }) => ranFor(pid));
          const started = performance.now();
          await Bun.sleep(1_500);
          const passed = (performance.now() - started) / 1000;
          const ran = loops.map(({ pid }, index) => ranFor(pid) - (before[index] as number));
          return ((ran[0] as number) + (ran[1] as number)) / passed;
        } finally {
          for (const loop of loops) loop.kill('SIGKILL');
        }
      };
      expect(await together(false)).toBeGreaterThan(1.4);
      expect(await together(true)).toBeLessThan(1.15);
    },
    15_000,
  );
});
