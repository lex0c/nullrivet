import { describe, expect, test } from 'bun:test';
import { failedCalls, metNoError } from '../../evals/tool-errors.ts';
import { fabricated } from '../helpers/fabricated.ts';

describe('the failed calls of a run', () => {
  test('are the calls that ran and failed, each with its path relative to the run', () => {
    const dir = '/tmp/nullrivet-eval-case';
    const run = fabricated({
      dir,
      calls: [
        { name: 'read_file', args: { path: 'src/a.ts' }, isError: true },
        { name: 'read_file', args: { path: `${dir}/src/b.ts` }, isError: true },
        { name: 'grep', args: { pattern: 'x(' }, isError: true },
        { name: 'read_file', args: { path: 'src/c.ts' } },
        { name: 'edit_file', args: { path: 'src/d.ts' }, refused: true },
      ],
    });
    expect(failedCalls(run)).toEqual([
      { name: 'read_file', path: 'src/a.ts' },
      { name: 'read_file', path: 'src/b.ts' },
      { name: 'grep', path: undefined },
    ]);
  });

  test('of a run that met no error, give a verdict that the run tests nothing', () => {
    expect(metNoError('no edit failed')).toEqual({
      kind: 'not-tested',
      sentence: 'not tested: no edit failed',
    });
  });
});
