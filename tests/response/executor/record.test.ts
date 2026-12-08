import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FreezeRecord } from '../../../src/response/executor/record.ts';

const BOOT = '3f1c9d2e-8a4b-4c6d-9e0f-1a2b3c4d5e6f';
const INVOCATION = 'd130ee06d6054a7ab209d417989ae883';
const ID = '8f14e45f-ceea-4e67-a2b1-3c4d5e6f7a8b';
const ID2 = '9a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const ENDS = Date.parse('2026-12-08T13:00:00.000Z');
const NOW = Date.parse('2026-12-08T12:00:00.000Z');

let dir = '';
afterEach(() => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

const directory = (record?: string): string => {
  dir = mkdtempSync(join(tmpdir(), 'record-'));
  if (record !== undefined) writeFileSync(join(dir, 'record.jsonl'), record, { mode: 0o600 });
  return dir;
};

const line = (fields: Record<string, unknown>): string =>
  `${JSON.stringify({ v: 1, at: '2026-12-08T12:00:00.000Z', ...fields })}\n`;
const freezing = (id = ID): string =>
  line({
    type: 'freezing',
    id,
    unit: 'web.service',
    endsAt: new Date(ENDS).toISOString(),
    bootId: BOOT,
    invocationId: INVOCATION,
  });

describe('FreezeRecord', () => {
  test('holds the freezes written and not thawed, read back as they were written', () => {
    const opened = FreezeRecord.open(directory());
    opened.record.append(
      {
        type: 'freezing',
        id: ID,
        unit: 'web.service',
        endsAt: ENDS,
        bootId: BOOT,
        invocationId: INVOCATION,
      },
      NOW,
    );
    opened.record.append({ type: 'frozen', id: ID }, NOW);
    opened.record.append(
      {
        type: 'freezing',
        id: ID2,
        unit: 'report.service',
        endsAt: ENDS,
        bootId: BOOT,
        invocationId: INVOCATION,
      },
      NOW,
    );
    opened.record.append({ type: 'thawed', id: ID2, why: 'its freeze failed' }, NOW);
    opened.record.close();
    expect(readFileSync(join(dir, 'record.jsonl'), 'utf8').split('\n')[0]).toBe(
      `{"v":1,"at":"2026-12-08T12:00:00.000Z","type":"freezing","id":"${ID}","unit":"web.service","endsAt":"2026-12-08T13:00:00.000Z","bootId":"${BOOT}","invocationId":"${INVOCATION}"}`,
    );
    const again = FreezeRecord.open(dir);
    expect(again).toMatchObject({
      held: [
        {
          id: ID,
          unit: 'web.service',
          endsAt: ENDS,
          bootId: BOOT,
          invocationId: INVOCATION,
          frozen: true,
          ending: null,
        },
      ],
      unaccounted: [],
      problem: null,
      torn: false,
    });
    again.record.close();
  });

  test.each([
    ['a freeze read back before it was written', line({ type: 'frozen', id: ID })],
    ['a thaw of a freeze never written', line({ type: 'thawed', id: ID, why: 'it ended' })],
    ['a freeze written twice', `${freezing()}${freezing()}`],
    ['a field it never writes', freezing().replace('"v":1,', '"v":1,"pid":1842,')],
    ['another version', freezing().replace('"v":1', '"v":2')],
    ['an end that is no time', freezing().replace('2026-12-08T13:00:00.000Z', 'soon')],
    ['an id that is no UUID', freezing('8f14e45f')],
    ['a line that is not JSON', 'not JSON\n'],
  ])('takes no record holding %s', (_, text) => {
    const opened = FreezeRecord.open(directory(`${text}${freezing(ID2)}`));
    expect(opened.problem).toBe(
      `${join(dir, 'record.jsonl')} line ${text.split('\n').length - 1} is not an entry the executor writes in its place`,
    );
    opened.record.close();
  });

  test('leaves out a last line a crash cut off, and tells it', () => {
    const opened = FreezeRecord.open(
      directory(`${freezing()}{"v":1,"at":"2026-12-08T12:00:00.000Z","type":"frozen"`),
    );
    expect(opened).toMatchObject({ held: [{ id: ID, frozen: false }], problem: null, torn: true });
    opened.record.close();
  });

  test('takes no file its group or others may open, nor a second executor on the directory', () => {
    directory(freezing());
    chmodSync(join(dir, 'record.jsonl'), 0o640);
    expect(() => FreezeRecord.open(dir)).toThrow(
      `${join(dir, 'record.jsonl')} can be opened by its group or by others`,
    );
    chmodSync(join(dir, 'record.jsonl'), 0o600);
    const opened = FreezeRecord.open(dir);
    expect(() => FreezeRecord.open(dir)).toThrow(`${dir} is held by another executor`);
    opened.record.close();
  });

  test('is rewritten with what it holds alone, and the old one is replaced whole', () => {
    const opened = FreezeRecord.open(
      directory(
        `${freezing()}${line({ type: 'frozen', id: ID })}${freezing(ID2)}${line({ type: 'thawed', id: ID2, why: 'it ended' })}`,
      ),
    );
    opened.record.rewrite(opened.held, [], NOW);
    opened.record.append({ type: 'thawed', id: ID, why: 'the broker reverted it' }, NOW);
    opened.record.close();
    expect(readFileSync(join(dir, 'record.jsonl'), 'utf8')).toBe(
      `${freezing()}${line({ type: 'frozen', id: ID })}${line({ type: 'thawed', id: ID, why: 'the broker reverted it' })}`,
    );
  });

  test('that cannot be read is copied aside, and one holding its units unaccounted takes its place', () => {
    const opened = FreezeRecord.open(directory('not JSON\n'));
    const kept = opened.record.recover(['web.service'], NOW);
    expect(kept).toBe(join(dir, `record.jsonl.unreadable-${NOW}`));
    expect(readFileSync(kept, 'utf8')).toBe('not JSON\n');
    expect(readFileSync(join(dir, 'record.jsonl'), 'utf8')).toBe(
      line({ type: 'unaccounted', unit: 'web.service' }),
    );
    opened.record.append({ type: 'accounted', unit: 'web.service' }, NOW);
    opened.record.append(
      {
        type: 'freezing',
        id: ID,
        unit: 'web.service',
        endsAt: ENDS,
        bootId: BOOT,
        invocationId: INVOCATION,
      },
      NOW,
    );
    opened.record.close();
    expect(readFileSync(join(dir, 'record.jsonl'), 'utf8')).toBe(
      `${line({ type: 'unaccounted', unit: 'web.service' })}${line({ type: 'accounted', unit: 'web.service' })}${freezing()}`,
    );
    const again = FreezeRecord.open(dir);
    expect(again).toMatchObject({ unaccounted: [], problem: null, held: [{ id: ID }] });
    again.record.close();
  });

  test('holds a thaw asked and not done, and writes it again when it is rewritten', () => {
    const opened = FreezeRecord.open(directory());
    opened.record.append(
      {
        type: 'freezing',
        id: ID,
        unit: 'web.service',
        endsAt: ENDS,
        bootId: BOOT,
        invocationId: INVOCATION,
      },
      NOW,
    );
    opened.record.append({ type: 'frozen', id: ID }, NOW);
    opened.record.append({ type: 'thawing', id: ID, why: 'the broker reverted it' }, NOW);
    opened.record.close();
    const again = FreezeRecord.open(dir);
    expect(again.held).toEqual([
      {
        id: ID,
        unit: 'web.service',
        endsAt: ENDS,
        bootId: BOOT,
        invocationId: INVOCATION,
        frozen: true,
        ending: 'the broker reverted it',
      },
    ]);
    again.record.rewrite(again.held, [], NOW);
    again.record.close();
    expect(readFileSync(join(dir, 'record.jsonl'), 'utf8')).toBe(
      `${freezing()}${line({ type: 'frozen', id: ID })}${line({ type: 'thawing', id: ID, why: 'the broker reverted it' })}`,
    );
    const third = FreezeRecord.open(dir);
    expect(third.held).toHaveLength(1);
    third.record.close();
  });

  test.each([
    ['a freeze read back after its thaw was asked', 'frozen', { type: 'frozen', id: ID }],
    ['a thaw asked twice', 'thawing', { type: 'thawing', id: ID, why: 'it ended' }],
  ])('takes no record holding %s', (_, __, last) => {
    const opened = FreezeRecord.open(
      directory(`${freezing()}${line({ type: 'thawing', id: ID, why: 'it ended' })}${line(last)}`),
    );
    expect(opened.problem).toBe(
      `${join(dir, 'record.jsonl')} line 3 is not an entry the executor writes in its place`,
    );
    opened.record.close();
  });

  test('cuts a reason to the length it reads back', () => {
    const opened = FreezeRecord.open(directory());
    opened.record.append(
      {
        type: 'freezing',
        id: ID,
        unit: 'web.service',
        endsAt: ENDS,
        bootId: BOOT,
        invocationId: INVOCATION,
      },
      NOW,
    );
    opened.record.append({ type: 'thawing', id: ID, why: `${'x'.repeat(498)}😀😀` }, NOW);
    opened.record.append({ type: 'thawed', id: ID, why: 'y'.repeat(600) }, NOW);
    opened.record.close();
    const lines = readFileSync(join(dir, 'record.jsonl'), 'utf8').trim().split('\n');
    expect(JSON.parse(lines[1] as string).why).toBe(`${'x'.repeat(498)}…`);
    expect(JSON.parse(lines[2] as string).why).toBe(`${'y'.repeat(499)}…`);
    const again = FreezeRecord.open(dir);
    expect(again).toMatchObject({ held: [], problem: null });
    again.record.close();
  });

  test('keeps no descriptor of a record it could not open again', () => {
    const opened = FreezeRecord.open(directory());
    // A second link of the file the rewrite writes: the record it becomes has two.
    writeFileSync(join(dir, 'other'), '', { mode: 0o600 });
    linkSync(join(dir, 'other'), join(dir, 'record.jsonl.next'));
    expect(() => opened.record.rewrite([], [], NOW)).toThrow(
      `${join(dir, 'record.jsonl')} has more than one link`,
    );
    expect(() => opened.record.append({ type: 'frozen', id: ID }, NOW)).toThrow(
      `${join(dir, 'record.jsonl')} could not be opened again`,
    );
    expect(() => opened.record.close()).not.toThrow();
  });

  test.each([
    [
      'a unit accounted for that was never unaccounted',
      [{ type: 'accounted', unit: 'web.service' }],
    ],
    [
      'a unit unaccounted twice',
      [
        { type: 'unaccounted', unit: 'web.service' },
        { type: 'unaccounted', unit: 'web.service' },
      ],
    ],
    [
      'a freeze with no invocation',
      [
        {
          type: 'freezing',
          id: ID,
          unit: 'web.service',
          endsAt: '2026-12-08T13:00:00.000Z',
          bootId: BOOT,
        },
      ],
    ],
  ])('takes no record holding %s', (_, entries) => {
    const opened = FreezeRecord.open(directory(entries.map((entry) => line(entry)).join('')));
    expect(opened.problem).toBe(
      `${join(dir, 'record.jsonl')} line ${entries.length} is not an entry the executor writes in its place`,
    );
    opened.record.close();
  });

  test('holds the units unaccounted until each is accounted for, and keeps them when rewritten', () => {
    const opened = FreezeRecord.open(
      directory(
        `${line({ type: 'unaccounted', unit: 'web.service' })}${line({ type: 'unaccounted', unit: 'report.service' })}${line({ type: 'accounted', unit: 'web.service' })}`,
      ),
    );
    expect(opened).toMatchObject({ unaccounted: ['report.service'], problem: null });
    opened.record.rewrite([], opened.unaccounted, NOW);
    opened.record.close();
    expect(readFileSync(join(dir, 'record.jsonl'), 'utf8')).toBe(
      line({ type: 'unaccounted', unit: 'report.service' }),
    );
  });

  test('keeps a record that could not be read under a name no earlier copy took', () => {
    const opened = FreezeRecord.open(directory('not JSON\n'));
    writeFileSync(join(dir, `record.jsonl.unreadable-${NOW}`), 'an earlier copy', { mode: 0o600 });
    expect(opened.record.recover([], NOW)).toBe(join(dir, `record.jsonl.unreadable-${NOW}-1`));
    expect(readFileSync(join(dir, `record.jsonl.unreadable-${NOW}`), 'utf8')).toBe(
      'an earlier copy',
    );
    opened.record.close();
  });

  test('takes no entry once closed', () => {
    const opened = FreezeRecord.open(directory());
    opened.record.close();
    expect(() => opened.record.append({ type: 'frozen', id: ID }, NOW)).toThrow(
      'the record is closed',
    );
  });
});
