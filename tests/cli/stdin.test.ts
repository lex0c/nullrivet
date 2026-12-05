import { describe, expect, test } from 'bun:test';
import { PassThrough, Readable } from 'node:stream';
import { readPiped } from '../../src/cli/stdin.ts';

const never = new AbortController().signal;

describe('readPiped', () => {
  test('reads the stream to its end', async () => {
    const stream = new PassThrough();
    const read = readPiped(stream, 1024, never);
    stream.write('first\n');
    stream.end('second\n');
    expect(await read).toEqual({ text: 'first\nsecond\n' });
  });

  test('input larger than the limit keeps its start and end, and counts the whole of it', async () => {
    const stream = new PassThrough();
    const read = readPiped(stream, 64, never);
    for (let i = 0; i < 100; i++) stream.write(`line ${i}\n`);
    stream.end('no newline');
    const piped = await read;
    expect(piped.text).toStartWith('line 0\n');
    expect(piped.text).toEndWith('line 99\nno newline');
    expect(piped.text).toContain(' dropped ...]');
    const bytes = Array.from({ length: 100 }, (_, i) => `line ${i}\n`).join('').length + 10;
    expect(piped.whole).toEqual({ bytes, lines: 101 });
  });

  test('a last line break does not count as a line', async () => {
    const stream = new PassThrough();
    const read = readPiped(stream, 8, never);
    stream.end('a\nb\nc\nd\ne\nf\n');
    expect((await read).whole).toEqual({ bytes: 12, lines: 6 });
  });

  test('a read error rejects rather than resolving with part of the input', async () => {
    const stream = new PassThrough();
    const read = readPiped(stream, 1024, never);
    stream.write('part of it');
    stream.destroy(new Error('ECONNRESET'));
    await expect(read).rejects.toThrow('ECONNRESET');
  });

  test('a stream not open for reading holds no input', async () => {
    const stream = new PassThrough();
    const read = readPiped(stream, 1024, never);
    stream.destroy(
      Object.assign(new Error('EBADF: bad file descriptor, pread'), { code: 'EBADF' }),
    );
    expect(await read).toEqual({ text: '' });
  });

  test('a stream that fails as not open for reading after some input rejects', async () => {
    const stream = new PassThrough();
    const read = readPiped(stream, 1024, never);
    stream.write('part of it');
    await Bun.sleep(10);
    stream.destroy(Object.assign(new Error('EBADF: bad file descriptor, read'), { code: 'EBADF' }));
    await expect(read).rejects.toThrow('EBADF');
  });

  test('a stream that fails as its read starts rejects', async () => {
    const stream = new Readable({ read() {} });
    const on = stream.on.bind(stream);
    stream.on = ((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'data') throw new Error('EISDIR: illegal operation on a directory');
      return on(event, listener);
    }) as typeof stream.on;
    await expect(readPiped(stream, 1024, never)).rejects.toThrow('EISDIR');
  });

  test('an abort stops waiting for an input that never ends', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const read = readPiped(stream, 1024, controller.signal);
    stream.write('so far');
    await Bun.sleep(10);
    controller.abort();
    expect(await read).toEqual({ text: 'so far' });
    expect(stream.destroyed).toBe(true);
  });

  test('a signal aborted before the read resolves at once', async () => {
    const stream = new PassThrough();
    const read = readPiped(stream, 1024, AbortSignal.abort());
    expect(await read).toEqual({ text: '' });
    expect(stream.destroyed).toBe(true);
  });
});
