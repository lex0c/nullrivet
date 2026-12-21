import { describe, expect, test } from 'bun:test';
import { modelRequestsOf, toolUseOf } from '../../evals/measures.ts';
import type { EvalRun } from '../../evals/tasks.ts';

type Events = EvalRun['events'];

let next = 0;
// A call of a tool and its end, with the meta of its result.
const call = (
  name: string,
  args: Record<string, unknown>,
  end: { isError?: boolean; meta?: Record<string, unknown> } = {},
): Events => {
  next += 1;
  const id = `c${next}`;
  return [
    { type: 'tool:start', id, name, args, step: 1 },
    { type: 'tool:end', id, name, content: '', isError: end.isError ?? false, meta: end.meta },
  ];
};
const request: Events = [{ type: 'usage', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }];
const invalid = { isError: true, meta: { errorCode: 'input.invalid' } };
const read = (path: string, offset: number, linesReturned: number) =>
  call('read_file', { path }, { meta: { offset, linesReturned, totalLines: 100 } });

describe('the use of tools', () => {
  test('counts the calls, the failed ones and those refused for their arguments', () => {
    const use = toolUseOf([
      ...request,
      ...call('grep', { pattern: '(' }, invalid),
      ...call('bash', { command: 'false' }, { isError: true, meta: { errorCode: 'exit' } }),
      ...call('glob', { pattern: '*' }),
    ]);
    expect([use.calls, use.failed, use.invalid]).toEqual([3, 2, 1]);
  });

  test('counts as recoverable a failed call after which the model made a request', () => {
    // The last failure ends the run: the model never saw it.
    const use = toolUseOf([
      ...request,
      ...call('grep', { pattern: '(' }, invalid),
      ...request,
      ...call('grep', { pattern: 'x' }),
      ...call('edit_file', { path: '/a' }, invalid),
    ]);
    expect([use.failed, use.recoverable, use.recovered]).toEqual([2, 1, 1]);
  });

  test('counts no request of a subagent or of a summary as a chance to recover', () => {
    const use = toolUseOf([
      ...call('grep', { pattern: '(' }, invalid),
      { type: 'usage', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, subagent: 's1' },
      { type: 'usage', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, compaction: true },
    ]);
    expect(use.recoverable).toBe(0);
  });

  test('a recovery is a later call of the same tool that succeeded', () => {
    const use = toolUseOf([
      ...call('grep', { pattern: '(' }, invalid),
      ...request,
      ...call('glob', { pattern: '*' }),
    ]);
    expect([use.recoverable, use.recovered]).toEqual([1, 0]);
  });

  test('a fallback is the other tool that changes a file, on the same path, after a failure', () => {
    const use = toolUseOf([
      ...call('edit_file', { path: '/a' }, invalid),
      ...request,
      ...call('write_file', { path: '/a' }),
      ...call('edit_file', { path: '/b' }, invalid),
      ...request,
      ...call('write_file', { path: '/c' }),
    ]);
    expect([use.changeFailures, use.fallbacks, use.recovered]).toEqual([2, 1, 0]);
  });

  test('a read is redundant when an earlier read returned each of its lines', () => {
    const use = toolUseOf([
      ...read('/a', 0, 50),
      ...read('/a', 10, 20),
      ...read('/a', 40, 20),
      ...read('/b', 10, 20),
      ...read('/a', 0, 0),
    ]);
    expect([use.reads, use.redundantReads]).toEqual([5, 1]);
  });

  test('a read after a compaction, or after a change of its file, is not redundant', () => {
    const use = toolUseOf([
      ...read('/a', 0, 50),
      { type: 'context:compact', reason: 'auto', strategy: 'llm', before: 9, after: 1 },
      ...read('/a', 0, 50),
      ...call('edit_file', { path: '/a' }),
      ...read('/a', 0, 50),
      ...call('edit_file', { path: '/a' }, invalid),
      ...read('/a', 0, 50),
    ]);
    expect([use.reads, use.redundantReads]).toEqual([4, 1]);
  });
});

describe('the requests to the model', () => {
  test('are null for events that record no attempt', () => {
    expect(modelRequestsOf(request)).toBeNull();
  });

  test('count the attempts, the retries, their waits and the times to the first token', () => {
    expect(
      modelRequestsOf([
        { type: 'model:start', id: 'm1', attempt: 1 },
        { type: 'model:end', id: 'm1', outcome: 'error', durationMs: 5, error: 'server' },
        { type: 'model:start', id: 'm1', attempt: 2, backoffMs: 2000 },
        { type: 'model:end', id: 'm1', outcome: 'success', durationMs: 900, firstTokenMs: 300 },
        { type: 'model:start', id: 'm2', attempt: 1 },
        { type: 'model:end', id: 'm2', outcome: 'success', durationMs: 50 },
      ]),
    ).toEqual({ attempts: 3, retries: 1, backoffMs: 2000, firstTokenMs: [300] });
  });
});
