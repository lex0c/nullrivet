import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEvidenceReadTool,
  EvidenceRegistry,
  MAX_EVIDENCE_TEXT_BYTES,
} from '../../src/agent/investigation.ts';
import { readFileTool } from '../../src/tools/read-file.ts';
import { createReportFindingTool } from '../../src/tools/report-finding.ts';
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
    const first = registry.present(tool('bash', 'exec'), { id: 'c1', input: {} }, ok('exit 0'));
    const second = registry.present(tool('git'), { id: 'c2', input: {} }, ok('log'));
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
      const shown = registry.present(readFileTool, { id: 'r1', input }, read);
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
      registry.present(tool(name, effect), { id: name, input: {} }, ok('x')).meta?.investigation;
    expect(source('grep')).toMatchObject({ kind: 'observation', source: 'file' });
    expect(source('bash_jobs', 'exec')).toMatchObject({ kind: 'observation', source: 'command' });
    expect(source('mcp__siem__search')).toMatchObject({ kind: 'observation', source: 'mcp' });
    expect(source('delegate', 'exec')).toMatchObject({ kind: 'derived', source: 'agent' });
  });

  test('gives no id to the task’s records nor to the tools that write', () => {
    const registry = new EvidenceRegistry();
    const result = ok('Finding 1 recorded.');
    const records = [
      createReportFindingTool(),
      createEvidenceReadTool(registry),
      tool('edit_file', 'write'),
    ];
    for (const record of records) {
      expect(registry.present(record, { id: 'c', input: {} }, result)).toBe(result);
    }
    expect(registry.has('E1')).toBe(false);
  });

  test('gives an id to a failed call, which says what was found', () => {
    const registry = new EvidenceRegistry();
    const failed: ToolResult = { content: 'error [fs.not_found]: x', isError: true };
    const shown = registry.present(tool('read_file'), { id: 'c', input: {} }, failed);
    expect(shown).toMatchObject({
      content: '[evidence E1]\nerror [fs.not_found]: x',
      isError: true,
    });
    expect(registry.get('E1')?.isError).toBe(true);
  });

  test('keeps the id of an item past its limit, not its text', () => {
    const registry = new EvidenceRegistry();
    registry.recordInput('x'.repeat(MAX_EVIDENCE_TEXT_BYTES));
    const past = registry.present(tool('grep'), { id: 'c', input: {} }, ok('y'));
    expect(past.content).toBe('[evidence E2]\ny');
    expect(registry.get('E2')?.text).toBeUndefined();
  });

  test('cuts the arguments an item keeps', () => {
    const registry = new EvidenceRegistry();
    registry.present(tool('grep'), { id: 'c', input: { pattern: 'p'.repeat(500) } }, ok(''));
    expect(registry.get('E1')?.call?.input).toHaveLength(200);
  });
});

describe('evidence_read', () => {
  const withItems = () => {
    const registry = new EvidenceRegistry();
    registry.recordInput('alert\nfrom host-7');
    registry.present(
      readFileTool,
      { id: 'r1', input: { path: 'app.log' } },
      {
        content: 'b\nc\nd',
        isError: false,
        meta: { offset: 1, linesReturned: 3, totalLines: 4 },
      },
    );
    return { registry, read: createEvidenceReadTool(registry) };
  };

  test('returns an item with what it is, its lines numbered from where they start', async () => {
    const { read } = withItems();
    expect((await read.execute({ id: 'E1' }, ctx)).content).toBe(
      '[evidence E1: input, from the material attached to the task]\n1\talert\n2\tfrom host-7',
    );
    expect((await read.execute({ id: ' E2 ' }, ctx)).content).toBe(
      '[evidence E2: observation, from read_file {"path":"app.log"}]\n2\tb\n3\tc\n4\td',
    );
  });

  test('returns a window of the lines, and says where the rest starts', async () => {
    const { read } = withItems();
    const window = await read.execute({ id: 'E2', offset: 1, limit: 1 }, ctx);
    expect(window.content).toBe(
      '[evidence E2: observation, from read_file {"path":"app.log"}]\n3\tc\n[evidence_read: showing lines 2-2 of 3 of E2; call evidence_read with offset=2 to continue.]',
    );
    expect((await read.execute({ id: 'E2', offset: 3 }, ctx)).content).toBe(
      '[evidence_read: offset 3 is past the end of E2, which has 3 line(s)]',
    );
  });

  test('refuses an id the task does not have, and says where ids are', async () => {
    const { read } = withItems();
    const unknown = await read.execute({ id: 'E9' }, ctx);
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toStartWith(
      'error [investigation.unknown_evidence]: this task has no evidence E9',
    );
  });

  test('says when the text of an item was not kept', async () => {
    const registry = new EvidenceRegistry();
    registry.recordInput('x'.repeat(MAX_EVIDENCE_TEXT_BYTES));
    registry.recordInput('y');
    const result = await createEvidenceReadTool(registry).execute({ id: 'E2' }, ctx);
    expect(result.content).toStartWith('error [investigation.evidence_not_kept]');
  });

  test('is a read tool that runs on the host', () => {
    const read = createEvidenceReadTool(new EvidenceRegistry());
    expect(read.effect).toBe('read');
    expect(read.runsOnHost).toBe(true);
  });
});
