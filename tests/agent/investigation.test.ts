import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EvidenceRegistry,
  INVESTIGATION_SUMMARY_MAX_CHARS,
  Investigation,
  lineHolding,
  MAX_EVIDENCE_TEXT_BYTES,
  renderInvestigation,
} from '../../src/agent/investigation.ts';
import { readFileTool } from '../../src/tools/read-file.ts';
import type { Tool, ToolResult } from '../../src/tools/types.ts';

const ctx = { cwd: '/tmp', signal: new AbortController().signal };

const tool = (name: string, effect: Tool['effect'] = 'read'): Tool => ({
  name,
  description: name,
  inputSchema: { type: 'object' },
  effect,
  execute: async () => ({ content: '', isError: false }),
});

const ok = (content: string): ToolResult => ({ content, isError: false });

describe('the evidence registry', () => {
  test('records the attached material as E1, of kind input', () => {
    const registry = new EvidenceRegistry();
    expect(registry.recordInput('alert: disk full')).toMatchObject({
      id: 'E1',
      kind: 'input',
      source: 'stdin',
      text: 'alert: disk full',
    });
  });

  test('puts the id on the first line of the result and in its meta, in order', () => {
    const registry = new EvidenceRegistry();
    const first = registry.present(
      tool('bash', 'exec'),
      { id: 'c1', input: {} },
      ok('exit 0'),
      true,
    );
    const second = registry.present(tool('git'), { id: 'c2', input: {} }, ok('log'), true);
    expect(first.content).toBe('[evidence E1]\nexit 0');
    expect(first.meta).toEqual({
      investigation: { evidenceId: 'E1', kind: 'observation', source: 'command' },
    });
    expect(second.content).toStartWith('[evidence E2]\n');
    expect(registry.get('E2')).toMatchObject({ source: 'command', text: 'log', firstLine: 1 });
  });

  test('keeps the lines a read_file call read, without their numbers, from where they start', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nullrivet-evidence-'));
    try {
      await writeFile(join(dir, 'app.log'), 'a\nb\nc\nd\n');
      const input = { path: 'app.log', offset: 1, limit: 2 };
      const read = await readFileTool.execute(input, { ...ctx, cwd: dir });
      const registry = new EvidenceRegistry();
      const shown = registry.present(readFileTool, { id: 'r1', input }, read, true);
      expect(shown.content).toStartWith('[evidence E1]\n2\tb\n3\tc\n');
      expect(shown.meta).toMatchObject({ offset: 1, linesReturned: 2 });
      expect(registry.get('E1')).toMatchObject({
        source: 'file',
        text: 'b\nc',
        firstLine: 2,
        call: { id: 'r1', name: 'read_file', input: JSON.stringify(input) },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('tells the kind and source of each tool', () => {
    const registry = new EvidenceRegistry();
    const source = (name: string, effect: Tool['effect'] = 'read') =>
      registry.present(tool(name, effect), { id: name, input: {} }, ok('x'), true).meta
        ?.investigation;
    expect(source('grep')).toMatchObject({ kind: 'observation', source: 'file' });
    expect(source('bash_jobs', 'exec')).toMatchObject({ kind: 'observation', source: 'command' });
    expect(source('mcp__siem__search')).toMatchObject({ kind: 'observation', source: 'mcp' });
    expect(source('delegate', 'exec')).toMatchObject({ kind: 'derived', source: 'agent' });
  });

  test('gives no id to the task’s records nor to the tools that write', () => {
    const registry = new EvidenceRegistry();
    const result = ok('Finding 1 recorded.');
    const records = [
      tool('report_finding'),
      tool('evidence_read'),
      tool('hypothesis'),
      tool('conclude'),
      tool('edit_file', 'write'),
    ];
    for (const record of records) {
      expect(registry.present(record, { id: 'c', input: {} }, result, true)).toBe(result);
    }
    expect(registry.has('E1')).toBe(false);
  });

  test('gives an id to a failed call, which says what was found', () => {
    const registry = new EvidenceRegistry();
    const failed: ToolResult = { content: 'error [fs.not_found]: x', isError: true };
    const shown = registry.present(tool('read_file'), { id: 'c', input: {} }, failed, true);
    expect(shown).toMatchObject({
      content: '[evidence E1]\nerror [fs.not_found]: x',
      isError: true,
    });
    expect(registry.get('E1')?.isError).toBe(true);
  });

  test('gives no id to a call whose tool did not run, which observed nothing', () => {
    const registry = new EvidenceRegistry();
    const refused: ToolResult = {
      content: "error [policy.denied]: tool 'bash' is not available in readonly mode",
      isError: true,
    };
    expect(registry.present(tool('bash', 'exec'), { id: 'c', input: {} }, refused, false)).toBe(
      refused,
    );
    expect(registry.has('E1')).toBe(false);
  });

  test('keeps the id of an item past its limit, not its text', () => {
    const registry = new EvidenceRegistry();
    registry.recordInput('x'.repeat(MAX_EVIDENCE_TEXT_BYTES));
    const past = registry.present(tool('grep'), { id: 'c', input: {} }, ok('y'), true);
    expect(past.content).toBe('[evidence E2]\ny');
    expect(registry.get('E2')?.text).toBeUndefined();
  });

  test('cuts the arguments an item keeps', () => {
    const registry = new EvidenceRegistry();
    registry.present(tool('grep'), { id: 'c', input: { pattern: 'p'.repeat(500) } }, ok(''), true);
    expect(registry.get('E1')?.call?.input).toHaveLength(200);
  });
});

describe('the line a quote occurs in', () => {
  const registry = new EvidenceRegistry();
  registry.present(
    readFileTool,
    { id: 'r1', input: { path: 'app.log' } },
    {
      content: 'b\tx\nworker active\nworker idle',
      isError: false,
      meta: { offset: 4, linesReturned: 3, totalLines: 7 },
    },
    true,
  );
  const item = registry.get('E1');
  const line = (quote: string) => {
    if (item === undefined) throw new Error('no item');
    return lineHolding(item, quote);
  };

  test('is its number in the file, the quote copied as the tool returned it or as it was shown', () => {
    expect(line('b\tx')).toBe(5);
    expect(line('idle')).toBe(7);
    expect(line('6\tworker act')).toBe(6);
    expect(line('7\tworker idle')).toBe(7);
  });

  test('is undefined for text in no line, or across lines', () => {
    expect(line('busy')).toBeUndefined();
    expect(line('active\nworker')).toBeUndefined();
  });

  test('is undefined for the line number alone, or one that is not the line of the text', () => {
    // The numbers are the runtime's: "6" and "7" occur in no line of the evidence.
    expect(line('6')).toBeUndefined();
    expect(line('7\t')).toBeUndefined();
    expect(line('7\t ')).toBeUndefined();
    expect(line('6\tworker idle')).toBeUndefined();
    expect(line('9\tworker idle')).toBeUndefined();
  });

  test('takes a number and a tab in the text itself as text', () => {
    const tabbed = new EvidenceRegistry();
    tabbed.recordInput('id\tstate\n12\tdown');
    const input = tabbed.get('E1');
    if (input === undefined) throw new Error('no item');
    expect(lineHolding(input, '12\tdown')).toBe(2);
  });
});

describe("the investigation's part of a summary", () => {
  const investigation = () => {
    const state = new Investigation();
    state.evidence.recordInput('alert');
    state.evidence.present(tool('grep'), { id: 'g', input: { pattern: 'OOM' } }, ok('x'), true);
    return state;
  };

  test('lists the hypotheses, the evidence index and the conclusion, without results', () => {
    const state = investigation();
    state.hypotheses.set('H1', {
      id: 'H1',
      statement: 'The kernel killed the worker',
      status: 'supported',
      supportingEvidenceIds: ['E2'],
      contradictingEvidenceIds: [],
      openQuestions: ['Was the limit lowered?'],
    });
    state.conclusion = {
      assessment: 'incident_supported',
      confidence: 'high',
      hypothesisIds: ['H1'],
      evidenceIds: ['E2'],
      limitations: [],
    };
    expect(renderInvestigation(state)).toBe(
      [
        'HYPOTHESES:',
        'H1 supported: The kernel killed the worker',
        '  supporting: E2; contradicting: none',
        '  open: Was the limit lowered?',
        'EVIDENCE (evidence_read returns an item by its id):',
        'E1 input, from the material attached to the task',
        'E2 observation, from grep {"pattern":"OOM"}',
        'CONCLUSION: incident_supported, confidence high; hypotheses H1; evidence E2',
      ].join('\n'),
    );
  });

  test('says when nothing was recorded', () => {
    expect(renderInvestigation(new Investigation())).toBe(
      [
        'HYPOTHESES:',
        'none',
        'EVIDENCE (evidence_read returns an item by its id):',
        'none',
        'CONCLUSION: none recorded',
      ].join('\n'),
    );
  });

  test('stays within its length, keeping the newest evidence and the first hypotheses', () => {
    const state = investigation();
    for (let n = 1; n <= 20; n++) {
      state.hypotheses.set(`H${n}`, {
        id: `H${n}`,
        statement: 's'.repeat(300),
        status: 'pending',
        supportingEvidenceIds: [],
        contradictingEvidenceIds: [],
        openQuestions: [],
      });
    }
    for (let n = 0; n < 500; n++) {
      state.evidence.present(
        tool('grep'),
        { id: 'g', input: { pattern: 'p'.repeat(150) } },
        ok(''),
        true,
      );
    }
    const text = renderInvestigation(state);
    expect(text.length).toBeLessThanOrEqual(INVESTIGATION_SUMMARY_MAX_CHARS);
    expect(text).toContain('H1 pending');
    expect(text).toMatch(/\(H\d+ to H20 not listed\)/);
    expect(text).toMatch(/\(E1 to E\d+ not listed\)\nE\d+ observation/);
    expect(text).toContain('E502 observation');
    expect(text.endsWith('CONCLUSION: none recorded')).toBe(true);
  });
});
