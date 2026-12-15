import { describe, expect, test } from 'bun:test';
import { createJsonSink, createPlainSink, NDJSON_VERSION } from '../../src/cli/output.ts';
import { lineDiff } from '../../src/tools/line-diff.ts';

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
    const sink = createJsonSink((line) => lines.push(line));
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
    createJsonSink((line) => lines.push(line)).event({ type: 'notice', text: 'n' });
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { v: NDJSON_VERSION, type: 'notice', text: 'n' },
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
          evidenceIds: ['E1', 'E4'],
          confidence: 'high',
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
      '    evidence ids: E1, E4\n',
      '    confidence: high\n',
    ]);
  });

  test("the plain output shows an investigation's hypotheses and conclusion", () => {
    const stderr: string[] = [];
    const sink = createPlainSink({
      stdout: () => {},
      stderr: (text) => stderr.push(text),
      color: false,
    });
    const end = (meta: Record<string, unknown>) =>
      sink.event({ type: 'tool:end', id: 'c', name: 'x', content: '', isError: false, meta });
    end({
      investigation: {
        hypothesis: {
          id: 'H1',
          statement: 'The worker ran out\u001b[2J of memory',
          status: 'supported',
          supportingEvidenceIds: ['E2'],
          contradictingEvidenceIds: [],
          openQuestions: [],
        },
      },
    });
    end({
      investigation: {
        conclusion: {
          assessment: 'incident_supported',
          confidence: 'medium',
          hypothesisIds: ['H1'],
          evidenceIds: ['E2'],
          limitations: ['No history of the limit'],
        },
      },
    });
    // The evidence id of a call's result is not shown.
    end({ investigation: { evidenceId: 'E3', kind: 'observation', source: 'file' } });
    expect(stderr).toEqual([
      '  hypothesis H1 supported: The worker ran out of memory\n',
      '  conclusion: incident_supported (confidence medium)\n',
      '    limitation: No history of the limit\n',
    ]);
  });
});

describe('structured facts in one-shot output', () => {
  test('the NDJSON output gives the cause of a notice when it has one, and no field otherwise', () => {
    const lines: string[] = [];
    const sink = createJsonSink((line) => lines.push(line));
    sink.notice('error', 'no model selected', 'model');
    sink.notice('warning', "the sandbox's network stopped: pasta exited", 'network.stopped');
    sink.notice('info', 'the scope');
    sink.event({ type: 'error', message: 'the tool sandbox stopped: gone', code: 'sandbox.lost' });
    sink.event({ type: 'agent:end', reason: 'budget', message: 'out of steps', limit: 'steps' });
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { v: NDJSON_VERSION, type: 'error', message: 'no model selected', code: 'model' },
      {
        v: NDJSON_VERSION,
        type: 'warning',
        message: "the sandbox's network stopped: pasta exited",
        code: 'network.stopped',
      },
      { v: NDJSON_VERSION, type: 'info', message: 'the scope' },
      {
        v: NDJSON_VERSION,
        type: 'error',
        message: 'the tool sandbox stopped: gone',
        code: 'sandbox.lost',
      },
      {
        v: NDJSON_VERSION,
        type: 'agent:end',
        reason: 'budget',
        message: 'out of steps',
        limit: 'steps',
      },
    ]);
  });

  test('the NDJSON output gives the evidence log at its opening and at its end', () => {
    const lines: string[] = [];
    const sink = createJsonSink((line) => lines.push(line));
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
      { v: NDJSON_VERSION, type: 'evidence', state: 'opened', path: '/e/log.jsonl' },
      {
        v: NDJSON_VERSION,
        type: 'evidence',
        state: 'closed',
        path: '/e/log.jsonl',
        entries: 7,
        hash: 'a'.repeat(64),
      },
      {
        v: NDJSON_VERSION,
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
