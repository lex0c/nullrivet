import { describe, expect, test } from 'bun:test';
import {
  createJsonSink,
  createPlainSink,
  eventClock,
  NDJSON_VERSION,
} from '../../src/cli/output.ts';
import { lineDiff } from '../../src/tools/line-diff.ts';

const AT = '2026-12-17T12:00:00.000Z';

describe('runtime notices in one-shot output', () => {
  test('the plain output shows a notice on stderr, without escape sequences', () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const sink = createPlainSink({
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      color: false,
    });
    sink.event({ type: 'notice', text: 'Background job x \x1b[31mfailed\x1b[0m' });
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(['› note: Background job x failed\n']);
  });

  test('the plain output cleans the answer and the messages from providers for the terminal', () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const sink = createPlainSink({
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      color: false,
    });
    const override = String.fromCharCode(0x202e);
    sink.event({ type: 'text:delta', text: `a${override}b\x1b]0;title\x07c\r\n` });
    sink.event({ type: 'error', message: 'provider request failed: 500: \x1b]52;c;eA==\x07boom' });
    sink.event({ type: 'warning', message: `slow\x1b[2J${override}` });
    sink.event({ type: 'agent:end', reason: 'budget', message: 'limit\x1b[31m reached' });
    sink.notice('error', 'bad\x1b[0m model');
    sink.event({
      type: 'tool:start',
      id: 'c1',
      name: 'x\x1b]52;c;eA==\x07\x1b]0;owned\x07',
      args: {},
      step: 1,
    });
    expect(stdout).toEqual(['abc\n']);
    expect(stderr).toEqual([
      'error: provider request failed: 500: boom\n',
      'warning: slow\n',
      'stopped: limit reached\n',
      'error: bad model\n',
      '› x \n',
    ]);
  });

  test('the plain output shows the lines an edit or write changed', () => {
    const stderr: string[] = [];
    const sink = createPlainSink({
      stdout: () => {},
      stderr: (text) => stderr.push(text),
      color: false,
    });
    const end = (meta: Record<string, unknown> | undefined, isError = false) =>
      sink.event({
        type: 'tool:end',
        id: 't',
        name: 'edit_file',
        content: 'x',
        isError,
        ...(meta === undefined ? {} : { meta }),
      });
    end({ diff: lineDiff('a\nb', 'a\nB\nC') });
    end({ diff: lineDiff('a', 'a') });
    end(undefined);
    end({ diff: lineDiff('a', 'b') }, true);
    expect(stderr).toEqual(['  +2 -1\n', '  ✗ x\n']);
  });

  test('the plain output shows how a command that failed ended, and why one was stopped', () => {
    const stderr: string[] = [];
    const sink = createPlainSink({
      stdout: () => {},
      stderr: (text) => stderr.push(text),
      color: false,
    });
    const end = (content: string, isError: boolean, meta: Record<string, unknown>) =>
      sink.event({ type: 'tool:end', id: 't', name: 'bash', content, isError, meta });
    end('ok\n[exit code 0]', false, { exitCode: 0, termination: 'exited' });
    end('[stderr]\nboom\n[exit code 2]', false, { exitCode: 2, termination: 'exited' });
    end('total 4\n[aborted; terminated]', true, { exitCode: null, termination: 'aborted' });
    end('building\n[timed out after 100ms; terminated]', true, {
      exitCode: null,
      termination: 'timeout',
    });
    end('[no output]\n[terminated by SIGKILL]', false, {
      exitCode: null,
      signal: 'SIGKILL',
      termination: 'exited',
    });
    end('x', false, { exitCode: null, signal: '\x1b]0;owned\x07', termination: 'exited' });
    expect(stderr).toEqual([
      '  exit 2\n',
      '  ✗ stopped\n',
      '  ✗ timed out\n',
      '  terminated by SIGKILL\n',
    ]);
  });

  test('the NDJSON output carries the counts of a diff, without the lines of the file', () => {
    const lines: string[] = [];
    const sink = createJsonSink(
      (line) => lines.push(line),
      () => AT,
    );
    const end = (meta: Record<string, unknown>) =>
      sink.event({
        type: 'tool:end',
        id: 't',
        name: 'write_file',
        content: 'x',
        isError: false,
        meta,
      });
    end({ path: '/w/.env', diff: lineDiff('API_KEY=old\n', 'API_KEY=new\n') });
    end({ path: '/w/a', diff: { snippet: 'not a diff' } });
    end({ path: '/w/b' });
    expect(lines.join('')).not.toContain('API_KEY');
    expect(lines.map((line) => JSON.parse(line).meta)).toEqual([
      { path: '/w/.env', diff: { added: 1, removed: 1 } },
      { path: '/w/a' },
      { path: '/w/b' },
    ]);
  });

  test('the NDJSON output carries a notice as an event', () => {
    const lines: string[] = [];
    createJsonSink(
      (line) => lines.push(line),
      () => AT,
    ).event({ type: 'notice', text: 'n' });
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { v: NDJSON_VERSION, at: AT, type: 'notice', text: 'n' },
    ]);
  });
});

describe('findings in one-shot output', () => {
  test('the plain output shows each recorded finding, cleaned for the terminal', () => {
    const stderr: string[] = [];
    const sink = createPlainSink({
      stdout: () => {},
      stderr: (text) => stderr.push(text),
      color: false,
    });
    sink.event({
      type: 'tool:end',
      id: 'f1',
      name: 'report_finding',
      content: 'Finding 1 recorded.',
      isError: false,
      meta: {
        finding: {
          title: 'Brute force from 10.0.0.7\u001b[31m',
          severity: 'high',
          category: 'authentication',
          summary: 'Forty failures.\nThen a login.',
          evidence: ['auth.log:12', 'batch:3'],
          actionRequired: true,
          action: 'Block the address.\nRotate the password.',
        },
      },
    });
    expect(stderr).toEqual([
      '  finding (high): Brute force from 10.0.0.7\n',
      '    Forty failures.\n',
      '    Then a login.\n',
      '    action: Block the address.\n',
      '            Rotate the password.\n',
      '    evidence: auth.log:12\n',
      '    evidence: batch:3\n',
    ]);
  });
});

describe('structured facts in one-shot output', () => {
  test('the NDJSON output gives the cause of a notice when it has one, and no field otherwise', () => {
    const lines: string[] = [];
    const sink = createJsonSink(
      (line) => lines.push(line),
      () => AT,
    );
    sink.notice('error', 'no model selected', 'model');
    sink.notice('warning', "the sandbox's network stopped: pasta exited", 'network.stopped');
    sink.notice('info', 'the scope');
    sink.event({ type: 'error', message: 'the tool sandbox stopped: gone', code: 'sandbox.lost' });
    sink.event({ type: 'agent:end', reason: 'budget', message: 'out of steps', limit: 'steps' });
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { v: NDJSON_VERSION, at: AT, type: 'error', message: 'no model selected', code: 'model' },
      {
        v: NDJSON_VERSION,
        at: AT,
        type: 'warning',
        message: "the sandbox's network stopped: pasta exited",
        code: 'network.stopped',
      },
      { v: NDJSON_VERSION, at: AT, type: 'info', message: 'the scope' },
      {
        v: NDJSON_VERSION,
        at: AT,
        type: 'error',
        message: 'the tool sandbox stopped: gone',
        code: 'sandbox.lost',
      },
      {
        v: NDJSON_VERSION,
        at: AT,
        type: 'agent:end',
        reason: 'budget',
        message: 'out of steps',
        limit: 'steps',
      },
    ]);
  });

  test('the NDJSON output gives the evidence log at its opening and at its end', () => {
    const lines: string[] = [];
    const sink = createJsonSink(
      (line) => lines.push(line),
      () => AT,
    );
    sink.evidence({ state: 'opened', path: '/e/log.jsonl' });
    sink.evidence({ state: 'closed', path: '/e/log.jsonl', entries: 7, hash: 'a'.repeat(64) });
    sink.evidence({
      state: 'closed',
      path: '/e/log.jsonl',
      entries: 3,
      hash: 'b'.repeat(64),
      failure: 'the evidence log reached its limit of 12000 bytes',
    });
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { v: NDJSON_VERSION, at: AT, type: 'evidence', state: 'opened', path: '/e/log.jsonl' },
      {
        v: NDJSON_VERSION,
        at: AT,
        type: 'evidence',
        state: 'closed',
        path: '/e/log.jsonl',
        entries: 7,
        hash: 'a'.repeat(64),
      },
      {
        v: NDJSON_VERSION,
        at: AT,
        type: 'evidence',
        state: 'closed',
        path: '/e/log.jsonl',
        entries: 3,
        hash: 'b'.repeat(64),
        failure: 'the evidence log reached its limit of 12000 bytes',
      },
    ]);
  });

  test('the plain output reads as before: no cause, and the evidence only in the closing notice', () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const sink = createPlainSink({
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      color: false,
    });
    sink.notice('error', 'no model selected', 'model');
    sink.event({ type: 'error', message: 'the tool sandbox stopped: gone', code: 'sandbox.lost' });
    sink.event({ type: 'agent:end', reason: 'budget', message: 'out of steps', limit: 'steps' });
    sink.evidence({ state: 'opened', path: '/e/log.jsonl' });
    sink.evidence({ state: 'closed', path: '/e/log.jsonl', entries: 7, hash: 'a'.repeat(64) });
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([
      'error: no model selected\n',
      'error: the tool sandbox stopped: gone\n',
      'stopped: out of steps\n',
    ]);
  });
});

describe('the time of each NDJSON line', () => {
  test('each line carries the time its event was emitted, read before the line is made', () => {
    const lines: string[] = [];
    let reads = 0;
    const sink = createJsonSink(
      (line) => lines.push(line),
      () => `2026-12-17T12:00:0${reads++}.000Z`,
    );
    sink.event({ type: 'model:start', id: 'm1', attempt: 1 });
    sink.notice('info', 'n');
    sink.evidence({ state: 'opened', path: '/e/log.jsonl' });
    sink.changes({ type: 'changes:failed', message: 'm' });
    expect(lines.map((line) => JSON.parse(line).at)).toEqual([
      '2026-12-17T12:00:00.000Z',
      '2026-12-17T12:00:01.000Z',
      '2026-12-17T12:00:02.000Z',
      '2026-12-17T12:00:03.000Z',
    ]);
    expect(lines[0]).toBe(
      `{"v":1,"at":"2026-12-17T12:00:00.000Z","type":"model:start","id":"m1","attempt":1}\n`,
    );
  });

  test('the clock reads the date once, at its start, and the monotonic clock after it', () => {
    let date = Date.parse('2026-12-17T12:00:00.000Z');
    let monotonic = 5_000;
    const clock = eventClock(
      () => date,
      () => monotonic,
    );
    expect(clock()).toBe('2026-12-17T12:00:00.000Z');
    monotonic += 600.4;
    expect(clock()).toBe('2026-12-17T12:00:00.600Z');
    // The date moved back an hour, then forward a day: the events keep their order and spacing.
    date -= 3_600_000;
    monotonic += 300;
    expect(clock()).toBe('2026-12-17T12:00:00.900Z');
    date += 86_400_000;
    monotonic += 900;
    expect(clock()).toBe('2026-12-17T12:00:01.800Z');
  });

  test('the real clock is UTC with milliseconds and never goes back', () => {
    const clock = eventClock();
    const times = Array.from({ length: 1_000 }, () => clock());
    for (const time of times) expect(time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect([...times].sort()).toEqual(times);
    expect(Math.abs(Date.parse(times[0] as string) - Date.now())).toBeLessThan(1_000);
  });
});
