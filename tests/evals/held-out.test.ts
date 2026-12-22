import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { caseIdentityOf, type Split } from '../../evals/cases.ts';
import { ALL_TASKS } from '../../evals/corpus.ts';
import {
  finalRoundProblems,
  freezeProblems,
  parseHeldOut,
  readHeldOut,
  sharedIncidents,
} from '../../evals/held-out.ts';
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
    expect(freezeProblems(readHeldOut(), ALL_TASKS)).toEqual([]);
  });

  test('is read with the SHA-256 of each frozen case', () => {
    const hash = 'a'.repeat(64);
    expect(parseHeldOut(JSON.stringify({ frozen: { 'ops/x': hash } }))).toEqual({
      frozen: { 'ops/x': hash },
    });
    expect(() => parseHeldOut('{')).toThrow('the record of the held-out split is not JSON');
    for (const record of [{}, { frozen: [] }, { frozen: { 'ops/x': '' } }]) {
      expect(() => parseHeldOut(JSON.stringify(record))).toThrow(
        'the record of the held-out split has no `frozen` cases, each with its SHA-256, 64 lowercase hexadecimal digits',
      );
    }
  });

  test('names a frozen case that is no held-out case, and one changed since its freeze', () => {
    const held = task('ops/held', 'held-out', { 'a.log': 'held' });
    const dev = task('ops/dev', 'dev');
    const frozen = caseIdentityOf(held).caseSha256;
    const tasks = [held, dev];
    expect(freezeProblems({ frozen: { 'ops/held': frozen } }, tasks)).toEqual([]);
    expect(
      freezeProblems(
        {
          frozen: {
            'ops/held': 'b'.repeat(64),
            'ops/dev': caseIdentityOf(dev).caseSha256,
            'ops/gone': 'c'.repeat(64),
          },
        },
        tasks,
      ),
    ).toEqual([
      'ops/held has changed since its freeze, after which a held-out case changes in no way',
      'ops/dev is frozen and is not a held-out case',
      'ops/gone is frozen and is no case of the corpus',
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
    expect(finalRoundProblems([held], { frozen }, tasks)).toEqual([]);
    expect(finalRoundProblems([held, other], { frozen }, tasks)).toEqual([
      'these held-out cases are not frozen: ops/other',
    ]);
    const copied = task('ops/copied', 'held-out', { 'c.log': 'dev\n' });
    expect(
      finalRoundProblems(
        [held],
        { frozen: { ...frozen, 'ops/copied': caseIdentityOf(copied).caseSha256 } },
        [...tasks, copied],
      ),
    ).toEqual(['ops/copied gives c.log, the content of c.log of ops/dev']);
  });
});
