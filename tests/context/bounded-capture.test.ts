import { describe, expect, test } from 'bun:test';
import { BoundedCapture } from '../../src/context/bounded-capture.ts';

const pushAll = (capture: BoundedCapture, chunks: string[]): void => {
  for (const chunk of chunks) capture.push(Buffer.from(chunk));
};

describe('BoundedCapture', () => {
  test('a stream within the limit is kept whole, with no size to state', () => {
    const capture = new BoundedCapture(64, { countLines: true });
    pushAll(capture, ['one\n', 'two\n']);
    expect(capture.text()).toBe('one\ntwo\n');
    expect(capture.whole()).toBeUndefined();
  });

  test('a stream past the limit keeps its start and end, and states the size of the whole', () => {
    const capture = new BoundedCapture(16, { countLines: true });
    pushAll(capture, ['line 1\nline 2\n', 'line 3\nline 4\n', 'line 5\nline 6']);
    expect(capture.text()).toBe('line 1\nl\n[... 25B dropped ...]\n5\nline 6');
    expect(capture.whole()).toEqual({ bytes: 41, lines: 6 });
  });

  test('lines are counted across chunks, and a final line break starts none', () => {
    const capture = new BoundedCapture(4, { countLines: true });
    pushAll(capture, ['a', '\nb\n', '', 'c\n']);
    expect(capture.whole()).toEqual({ bytes: 6, lines: 3 });
  });

  test('a capture that does not count lines states no size', () => {
    const capture = new BoundedCapture(4);
    pushAll(capture, ['a\nb\nc\n']);
    expect(capture.text()).toBe('a\n\n[... 2B dropped ...]\nc\n');
    expect(capture.whole()).toBeUndefined();
  });
});
