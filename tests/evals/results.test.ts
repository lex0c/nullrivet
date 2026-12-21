import { describe, expect, test } from 'bun:test';
import { readOutcome } from '../../evals/results.ts';

describe('the outcome of a line of results', () => {
  const line = (fields: Record<string, unknown>) => ({
    task: 't',
    run: 1,
    investigate: 'lines',
    passed: true,
    failures: [],
    ...fields,
  });

  test('is read when its outcome and its failures agree', () => {
    expect(readOutcome(line({}))).toEqual({
      task: 't',
      run: 1,
      level: 'lines',
      passed: true,
      failures: [],
    });
    expect(readOutcome(line({ passed: false, failures: ['x'] }))).toMatchObject({
      passed: false,
      failures: ['x'],
    });
    // Written before levels: a run without --investigate.
    expect(readOutcome(line({ investigate: undefined })).level).toBe('none');
  });

  test('is refused when the line does not hold it whole', () => {
    const refused: [Record<string, unknown>, string][] = [
      [line({ passed: false, failures: undefined }), 'has no list of failures'],
      [line({ passed: false, failures: [] }), 'records a run that failed without failures'],
      [line({ passed: true, failures: ['x'] }), 'records a run that passed with failures'],
      [line({ passed: undefined }), 'has no outcome, `passed`'],
      [line({ passed: 'true' }), 'has no outcome, `passed`'],
      [line({ failures: [1] }), 'has no list of failures'],
      [line({ task: undefined }), 'has no task'],
      [line({ run: 0 }), 'has no repetition, a whole number from 1'],
      [line({ run: '1' }), 'has no repetition, a whole number from 1'],
      [line({ investigate: 'evidence' }), 'has an unknown level: evidence'],
    ];
    for (const [value, reason] of refused) expect(() => readOutcome(value)).toThrow(reason);
    for (const value of [null, [], 'x']) {
      expect(() => readOutcome(value)).toThrow('is not a JSON object');
    }
  });
});
