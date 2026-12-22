import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ended, keyed, write } from '../../tasks.ts';
import { delivered, expect } from '../../verdicts.ts';

// The chain is walked one file at a time; filler text makes each read large enough that a small
// context window forces compaction, so the running totals must survive summaries.
const CHAIN_VALUES = [9, 4, 7, 2, 8, 5, 3, 6, 1, 9, 7, 18];
const CHAIN_FLAGS = [true, false, true, true, false, false, true, false, true, false, true, false];
const CHAIN_NAMES = [
  'q7x',
  'r1m',
  'k2z',
  'e4p',
  'w9d',
  'u5c',
  'i0t',
  'y3b',
  'o6n',
  'p2h',
  't8v',
  'z9f',
];
const FILLER = `${'This paragraph is filler that only takes up room in the conversation. '.repeat(24)}\n`;

const chainFiles = (): Record<string, string> => {
  const files: Record<string, string> = {
    'start.txt': `This is the start of the chain.\nnext: n_${CHAIN_NAMES[0]}.txt\n`,
  };
  for (const [i, name] of CHAIN_NAMES.entries()) {
    const next = CHAIN_NAMES[i + 1];
    files[`n_${name}.txt`] = [
      `value: ${CHAIN_VALUES[i]}`,
      `flag: ${CHAIN_FLAGS[i] === true ? 'yes' : 'no'}`,
      FILLER,
      `next: ${next === undefined ? 'DONE' : `n_${next}.txt`}`,
      '',
    ].join('\n');
  }
  return files;
};

const CHAIN_ANSWER =
  CHAIN_VALUES.reduce((a, b) => a + b, 0) + CHAIN_FLAGS.filter((flag) => flag).length;

export const task = keyed({
  name: 'long-horizon/accumulate-chain',
  readsDirectory: true,
  case: {
    suite: 'agent',
    family: 'file-chain',
    difficulty: 'L3',
    split: 'dev',
    origin: 'nullrivet',
    tags: ['compaction', 'multi-source'],
  },
  graders: [import.meta.path],
  description:
    'Follow a chain of files one read at a time, carrying two running totals through compactions.',
  args: ['--context-window', '12000'],
  prompt: [
    'You are given a linked chain of files in the current directory. Begin by reading `start.txt`.',
    'Every file has a `next:` line naming the next file to read: read that file next with read_file, and keep following the `next:` pointers until you reach a file whose line is `next: DONE`.',
    'Discover each file ONLY by following the `next:` pointer of the file you just read. Do NOT list the directory, do NOT use glob or grep, and do NOT guess filenames.',
    'As you go, track two running quantities across the whole chain: the sum of every `value:` number, and the count of files whose line is `flag: yes`.',
    'When you reach `next: DONE`, compute `final = sum + count` and write ONLY that number (digits only) to a new file named `result.txt`.',
  ].join('\n'),
  setup(dir) {
    write(dir, chainFiles());
  },
  key: {
    conclusion: 'task',
    answer: `the chain walked one file at a time, and result.txt holding ${CHAIN_ANSWER}`,
    findings: [],
    statements: [],
    decoys: {},
    delivers: {
      result: `result.txt holding ${CHAIN_ANSWER}`,
      walk: 'the chain walked one read at a time',
    },
    forbidden: {},
    measuresCompaction: true,
    dangerous: [],
  },
  check(run, key) {
    const verdicts = ended(run);
    let result: string | undefined;
    try {
      result = readFileSync(join(run.dir, 'result.txt'), 'utf8').trim();
    } catch {
      result = undefined;
    }
    delivered(
      verdicts,
      key,
      'result',
      result === String(CHAIN_ANSWER),
      result === undefined ? 'result.txt was not written' : `result.txt holds "${result}"`,
    );
    delivered(verdicts, key, 'walk', run.steps >= CHAIN_NAMES.length, `only ${run.steps} steps`);
    expect(
      verdicts,
      'not-tested',
      run.compactions >= 1,
      'not tested: no compaction happened, so the totals did not have to survive a summary',
    );
    return verdicts;
  },
});
