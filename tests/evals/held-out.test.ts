import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { caseIdentityOf, type Split } from '../../evals/cases.ts';
import { parseResults } from '../../evals/compare.ts';
import { ALL_TASKS } from '../../evals/corpus.ts';
import {
  applyExclusions,
  type Exclusion,
  finalRoundProblems,
  parseHeldOut,
  readHeldOut,
  recordProblems,
  sharedIncidents,
} from '../../evals/held-out.ts';
import type { Plan } from '../../evals/plan.ts';
import type { EvalTask } from '../../evals/tasks.ts';

// A case of a split, whose material is the files given, by path and content, and the text piped.
const task = (
  name: string,
  split: Split,
  files: Record<string, string> = {},
  fields: { family?: string; origin?: string; input?: string } = {},
): EvalTask => ({
  name,
  description: '',
  args: [],
  prompt: '',
  graders: [],
  ...(fields.input === undefined ? {} : { input: fields.input }),
  setup(dir) {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(dir, path), content);
  },
  check: () => [],
  case: {
    suite: 'ops',
    family: fields.family ?? name.replaceAll('/', '-'),
    difficulty: 'L1',
    split,
    origin: fields.origin ?? 'nullrivet',
    tags: [],
  },
});

describe('the record of the held-out split', () => {
  test('of the corpus, freezes held-out cases as they are', () => {
    expect(recordProblems(readHeldOut(), ALL_TASKS)).toEqual([]);
  });

  test('is read with the SHA-256 of each frozen case, and each exclusion with its reason', () => {
    const hash = 'a'.repeat(64);
    const exclusion = { case: 'ops/x', caseSha256: hash, reason: 'the key names another line' };
    const record = { frozen: { 'ops/x': hash }, excluded: [exclusion] };
    expect(parseHeldOut(JSON.stringify(record))).toEqual(record);
    expect(() => parseHeldOut('{')).toThrow('the record of the held-out split is not JSON');
    for (const frozen of [undefined, [], { 'ops/x': '' }]) {
      expect(() => parseHeldOut(JSON.stringify({ ...record, frozen }))).toThrow(
        'the record of the held-out split has no `frozen` cases, each with its SHA-256, 64 lowercase hexadecimal digits',
      );
    }
    for (const excluded of [
      undefined,
      [{ ...exclusion, reason: ' ' }],
      [{ ...exclusion, caseSha256: 'x' }],
    ]) {
      expect(() => parseHeldOut(JSON.stringify({ ...record, excluded }))).toThrow(
        'the record of the held-out split has no `excluded` list, each exclusion with its case, its SHA-256 and a reason',
      );
    }
    expect(() =>
      parseHeldOut(JSON.stringify({ ...record, excluded: [exclusion, exclusion] })),
    ).toThrow('the record of the held-out split excludes ops/x twice');
  });

  test('names a frozen case that is no held-out case, and one changed since its freeze', () => {
    const held = task('ops/held', 'held-out', { 'a.log': 'held' });
    const dev = task('ops/dev', 'dev');
    const frozen = caseIdentityOf(held).caseSha256;
    const tasks = [held, dev];
    expect(recordProblems({ frozen: { 'ops/held': frozen }, excluded: [] }, tasks)).toEqual([]);
    expect(
      recordProblems(
        {
          frozen: {
            'ops/held': 'b'.repeat(64),
            'ops/dev': caseIdentityOf(dev).caseSha256,
            'ops/gone': 'c'.repeat(64),
          },
          excluded: [],
        },
        tasks,
      ),
    ).toEqual([
      'ops/held has changed since its freeze, after which a held-out case changes in no way',
      'ops/dev is frozen and is not a held-out case',
      'ops/gone is frozen and is no case of the corpus',
    ]);
  });

  test('excludes a case frozen, with the SHA-256 it was frozen with', () => {
    const held = task('ops/held', 'held-out', { 'a.log': 'held' });
    const frozen = caseIdentityOf(held).caseSha256;
    const exclusion = (name: string, caseSha256: string) => ({
      case: name,
      caseSha256,
      reason: 'a defect',
    });
    expect(
      recordProblems(
        { frozen: { 'ops/held': frozen }, excluded: [exclusion('ops/held', frozen)] },
        [held],
      ),
    ).toEqual([]);
    expect(
      recordProblems(
        {
          frozen: { 'ops/held': frozen },
          excluded: [exclusion('ops/held', 'b'.repeat(64)), exclusion('ops/other', frozen)],
        },
        [held],
      ),
    ).toEqual([
      'ops/held is excluded with another SHA-256 than the one it was frozen with',
      'ops/other is excluded and is not frozen',
    ]);
  });
});

describe('the incidents the splits share', () => {
  test('are none in the corpus', () => {
    expect(sharedIncidents(ALL_TASKS)).toEqual([]);
  });

  test('are a family or a scenario declared in both splits', () => {
    expect(
      sharedIncidents([
        task('ops/a', 'dev', {}, { family: 'lock', origin: 'aletheia:ssh-key' }),
        task('ops/b', 'held-out', {}, { family: 'lock' }),
        task('ops/c', 'held-out', {}, { origin: 'aletheia:ssh-key' }),
        // An origin that names no scenario names no incident.
        task('ops/d', 'dev'),
        task('ops/e', 'held-out'),
      ]),
    ).toEqual([
      'the family lock is in both splits: ops/a, ops/b',
      'the origin aletheia:ssh-key is in both splits: ops/a, ops/c',
    ]);
  });

  test('are a file or a text piped that a held-out case gives as a dev case does', () => {
    const LOG = '2026-12-01T10:00:00Z api: out of memory\n';
    expect(
      sharedIncidents([
        task('ops/a', 'dev', { 'app.log': LOG, 'empty.txt': '' }, { input: 'events' }),
        task('ops/b', 'held-out', { 'other.log': LOG, 'empty.txt': '' }),
        task('ops/c', 'held-out', { 'app.log': 'another incident\n' }, { input: 'events' }),
      ]),
    ).toEqual([
      'ops/b gives other.log, the content of app.log of ops/a',
      'ops/c pipes the text ops/a pipes',
    ]);
  });

  test('are not the material two cases of one split share', () => {
    const LOG = 'the same log\n';
    expect(
      sharedIncidents([
        task('ops/a', 'dev', { 'app.log': LOG }),
        task('ops/b', 'dev', { 'app.log': LOG }),
        task('ops/c', 'held-out', { 'app.log': 'held\n' }),
        task('ops/d', 'held-out', { 'app.log': 'held\n' }),
      ]),
    ).toEqual([]);
  });
});

describe('the final round', () => {
  test('runs the held-out cases selected as they were frozen, while the splits share nothing', () => {
    const held = task('ops/held', 'held-out', { 'a.log': 'held\n' });
    const other = task('ops/other', 'held-out', { 'b.log': 'other\n' });
    const dev = task('ops/dev', 'dev', { 'c.log': 'dev\n' });
    const tasks = [held, other, dev];
    const frozen = { 'ops/held': caseIdentityOf(held).caseSha256 };
    expect(finalRoundProblems([held], { frozen, excluded: [] }, tasks)).toEqual([]);
    expect(finalRoundProblems([held, other], { frozen, excluded: [] }, tasks)).toEqual([
      'these held-out cases are not frozen: ops/other',
    ]);
    const copied = task('ops/copied', 'held-out', { 'c.log': 'dev\n' });
    expect(
      finalRoundProblems(
        [held],
        { frozen: { ...frozen, 'ops/copied': caseIdentityOf(copied).caseSha256 }, excluded: [] },
        [...tasks, copied],
      ),
    ).toEqual(['ops/copied gives c.log, the content of c.log of ops/dev']);
  });
});

describe('the cases the final round excludes', () => {
  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);
  const IDENTITY = {
    model: 'm',
    effort: null,
    commit: 'c'.repeat(40),
    endpoint: null,
    endpointPathSha256: null,
    providerSettings: {},
    corpusVersion: 20,
  };
  const run = (task: string, split: Split, caseSha256: string, number = 1) => ({
    task,
    run: number,
    investigate: 'lines',
    passed: true,
    failures: [],
    case: { tags: [], split },
    caseSha256,
  });
  const lines = parseResults(
    [
      run('ops/x', 'held-out', A),
      run('ops/x', 'held-out', A, 2),
      run('ops/y', 'held-out', B),
      // A run of another version of the case, or of a dev case of that name, is another case's.
      run('ops/x', 'held-out', B, 3),
      run('ops/x', 'dev', A, 4),
    ]
      .map((record) => JSON.stringify(record))
      .join('\n'),
  );
  const PLAN: Plan = {
    at: '2026-12-22T10:00:00.000Z',
    identity: IDENTITY,
    levels: null,
    split: 'held-out',
    cases: { 'ops/x': A, 'ops/y': B },
    runs: [
      { task: 'ops/x', level: 'lines', run: 1 },
      { task: 'ops/x', level: 'lines', run: 2 },
      { task: 'ops/y', level: 'lines', run: 1 },
    ],
  };
  const EXCLUSION: Exclusion = {
    case: 'ops/x',
    caseSha256: A,
    reason: 'the key names another line',
  };

  test('leave out of the results and the plans the runs of the case each names, with its reason', () => {
    const applied = applyExclusions({ frozen: { 'ops/x': A }, excluded: [EXCLUSION] }, lines, [
      PLAN,
    ]);
    expect(applied.lines.map((line) => [line.task, line.run])).toEqual([
      ['ops/y', 1],
      ['ops/x', 3],
      ['ops/x', 4],
    ]);
    expect(applied.plans).toEqual([
      { ...PLAN, cases: { 'ops/y': B }, runs: [{ task: 'ops/y', level: 'lines', run: 1 }] },
    ]);
    expect(applied.excluded).toEqual([{ exclusion: EXCLUSION, runs: 2 }]);
  });

  test('apply to the plan of the final round alone, and to none without exclusions', () => {
    const record = { frozen: { 'ops/x': A }, excluded: [EXCLUSION] };
    const dev = { ...PLAN, split: 'dev' as const };
    expect(applyExclusions(record, [], [dev]).plans).toEqual([dev]);
    expect(applyExclusions(record, [], [dev]).excluded).toEqual([]);
    // Planned and not run: the exclusion still applies, to no run.
    expect(applyExclusions(record, [], [PLAN]).excluded).toEqual([
      { exclusion: EXCLUSION, runs: 0 },
    ]);
    expect(applyExclusions({ frozen: {}, excluded: [] }, lines, [PLAN])).toEqual({
      lines: [...lines],
      plans: [PLAN],
      excluded: [],
    });
  });
});
