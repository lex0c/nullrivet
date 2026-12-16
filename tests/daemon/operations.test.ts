import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type DropReason,
  ERROR_FAMILIES,
  errorFamily,
  KNOWN_TOOLS,
  MAX_OPEN,
  type Operation,
  SessionOperations,
  toolKind,
} from '../../src/daemon/operations.ts';
import { BUILTIN_TOOLS } from '../../src/tools/index.ts';
import { createJobTools } from '../../src/tools/jobs.ts';
import { createReportFindingTool } from '../../src/tools/report-finding.ts';

const followed = () => {
  const ended: Operation[] = [];
  const dropped: DropReason[] = [];
  const operations = new SessionOperations({
    ended: (operation) => ended.push(operation),
    dropped: (reason) => dropped.push(reason),
  });
  return { operations, ended, dropped };
};

const start = (id: unknown, name: unknown = 'read_file') => ({
  type: 'tool:start',
  id,
  name,
  args: { path: '/MARKER' },
  step: 1,
});
const end = (id: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'tool:end',
  id,
  name: 'read_file',
  content: 'MARKER',
  isError: false,
  ...extra,
});

describe('SessionOperations', () => {
  test("follows a tool call from its start to its end, by the runtime's names and error families", () => {
    const { operations, ended, dropped } = followed();
    operations.take(start('a', 'read_file'), 10);
    operations.take(start('b', 'mcp__intel__lookup'), 11);
    operations.take(start('c', 'MARKER-tool'), 12);
    operations.take(end('a'), 20);
    operations.take(end('b', { isError: true, meta: { errorCode: 'mcp.timeout' } }), 21);
    operations.take(end('c', { isError: true, meta: { errorCode: 'MARKER.code' } }), 22);
    expect(ended).toEqual([
      { kind: 'tool', tool: 'read_file', outcome: 'ok', startedAt: 10, endedAt: 20 },
      {
        kind: 'tool',
        tool: 'mcp',
        outcome: 'error',
        errorType: 'mcp',
        startedAt: 11,
        endedAt: 21,
      },
      {
        kind: 'tool',
        tool: 'unknown',
        outcome: 'error',
        errorType: 'other',
        startedAt: 12,
        endedAt: 22,
      },
    ]);
    expect(dropped).toEqual([]);
    expect(operations.size).toBe(0);
  });

  test('follows a compaction, its reason and strategy taken from their vocabularies only', () => {
    const { operations, ended } = followed();
    operations.take({ type: 'context:compact:start', reason: 'overflow' }, 5);
    operations.take({ type: 'context:compact', reason: 'overflow', strategy: 'fallback' }, 9);
    operations.take({ type: 'context:compact:start', reason: 'MARKER' }, 10);
    operations.take({ type: 'context:compact', strategy: { MARKER: 1 } }, 12);
    expect(ended).toEqual([
      {
        kind: 'compaction',
        reason: 'overflow',
        strategy: 'fallback',
        outcome: 'ok',
        startedAt: 5,
        endedAt: 9,
      },
      {
        kind: 'compaction',
        reason: 'unknown',
        strategy: 'unknown',
        outcome: 'ok',
        startedAt: 10,
        endedAt: 12,
      },
    ]);
  });

  test('drops and counts what it cannot use, and holds no id past its limit', () => {
    const { operations, ended, dropped } = followed();
    operations.take(start(42), 1);
    operations.take(start(''), 1);
    operations.take(start('x'.repeat(257)), 1);
    // 256 characters of two bytes each.
    operations.take(start('é'.repeat(256)), 1);
    operations.take(start('n', 7), 1);
    operations.take(start('n', 'r'.repeat(257)), 1);
    operations.take(end('never-started'), 2);
    operations.take(start('twice'), 3);
    operations.take(start('twice'), 4);
    operations.take({ type: 'context:compact' }, 5);
    operations.take({ type: 'context:compact:start', reason: 'auto' }, 6);
    operations.take({ type: 'context:compact:start', reason: 'auto' }, 7);
    expect(dropped).toEqual([
      'id',
      'id',
      'id',
      'id',
      'name',
      'name',
      'unmatched',
      'duplicate',
      'unmatched',
      'duplicate',
    ]);
    expect(operations.size).toBe(2);
    // Once ended, an id is not remembered: the same id may start again.
    operations.take(end('twice'), 8);
    operations.take(start('twice'), 9);
    expect(ended).toHaveLength(1);
    expect(dropped).toHaveLength(10);
  });

  test('holds at most its open operations, and ends them as cancelled with the task', () => {
    const { operations, ended, dropped } = followed();
    for (let index = 0; index < MAX_OPEN + 10; index++) operations.take(start(`t${index}`), index);
    expect(operations.size).toBe(MAX_OPEN);
    expect(dropped).toEqual(Array(10).fill('open_limit'));
    operations.close(500);
    expect(operations.size).toBe(0);
    expect(ended).toHaveLength(MAX_OPEN);
    expect(
      new Set(ended.map((operation) => [operation.outcome, operation.endedAt].join())),
    ).toEqual(new Set(['cancelled,500']));
  });

  test('keeps its counts and its bounds over random sequences of events', () => {
    // A small generator with a seed, so that a failure can be run again.
    let seed = 20261216;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (let run = 0; run < 20; run++) {
      const { operations, ended, dropped } = followed();
      const taken = { toolStarts: 0, toolEnds: 0, compactionStarts: 0, compactionEnds: 0 };
      const droppedBy = { toolStarts: 0, toolEnds: 0, compactionStarts: 0, compactionEnds: 0 };
      let at = 0;
      for (let step = 0; step < 2_000; step++) {
        at += Math.floor(random() * 5);
        const id = `t${Math.floor(random() * 80)}`;
        const pick = random();
        const [kind, event] =
          pick < 0.45
            ? (['toolStarts', start(id, random() < 0.5 ? 'bash' : `mcp__s__${step}`)] as const)
            : pick < 0.9
              ? (['toolEnds', end(id, { isError: random() < 0.3 })] as const)
              : pick < 0.95
                ? (['compactionStarts', { type: 'context:compact:start', reason: 'auto' }] as const)
                : ([
                    'compactionEnds',
                    { type: 'context:compact', reason: 'auto', strategy: 'llm' },
                  ] as const);
        const before = dropped.length;
        operations.take(event, at);
        taken[kind] += 1;
        droppedBy[kind] += dropped.length - before;
        expect(operations.size).toBeLessThanOrEqual(MAX_OPEN);
      }
      const open = operations.size;
      operations.close(at);
      const tools = ended.filter((operation) => operation.kind === 'tool');
      const compactions = ended.filter((operation) => operation.kind === 'compaction');
      // Each start ended once, as its end came or with the task, or was dropped.
      expect(tools.length + compactions.length).toBe(
        taken.toolStarts -
          droppedBy.toolStarts +
          taken.compactionStarts -
          droppedBy.compactionStarts,
      );
      // Each end ended what it matched, or was dropped.
      const cancelled = ended.filter((operation) => operation.outcome === 'cancelled').length;
      expect(cancelled).toBe(open);
      expect(ended.length - cancelled).toBe(
        taken.toolEnds - droppedBy.toolEnds + taken.compactionEnds - droppedBy.compactionEnds,
      );
      for (const operation of ended) {
        expect(operation.endedAt).toBeGreaterThanOrEqual(operation.startedAt);
        if (operation.kind === 'tool') expect(['bash', 'mcp']).toContain(operation.tool);
      }
    }
  });

  test('names any number of tools it does not know as one: the series stay as they are', () => {
    const { operations, ended } = followed();
    for (let index = 0; index < 100_000; index++) {
      operations.take(start(`id-${index}`, `tool-${index}`), index);
      operations.take(end(`id-${index}`), index + 1);
    }
    expect(ended).toHaveLength(100_000);
    expect(new Set(ended.map((operation) => operation.kind === 'tool' && operation.tool))).toEqual(
      new Set(['unknown']),
    );
    expect(operations.size).toBe(0);
  });
});

describe('the vocabularies of the operations', () => {
  test("hold every tool of the runtime's, by name", () => {
    const runtime = [
      ...BUILTIN_TOOLS.map((tool) => tool.name),
      ...createJobTools(null, {} as never).map((tool) => tool.name),
      createReportFindingTool().name,
    ];
    expect(readFileSync(join(import.meta.dir, '../../src/agent/subagent.ts'), 'utf8')).toContain(
      "name: 'delegate'",
    );
    expect([...KNOWN_TOOLS].sort()).toEqual([...runtime, 'delegate'].sort());
    expect(toolKind('mcp__a__b')).toBe('mcp');
  });

  test("hold the family of every tool error code the runtime's sources give", () => {
    const root = join(import.meta.dir, '../../src');
    const codes = new Set<string>();
    const sources = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? sources(join(dir, entry.name))
          : entry.name.endsWith('.ts')
            ? [join(dir, entry.name)]
            : [],
      );
    const CODE = "'([a-z][a-z0-9_]*\\.[a-z0-9_.]+)'";
    for (const file of sources(root)) {
      const text = readFileSync(file, 'utf8');
      const patterns = [`toolError\\(\\s*${CODE}`, `errorCode:\\s*${CODE}`];
      // The edits' failures carry their code until edit_file makes the error of it.
      if (file.endsWith('edit-file.ts')) patterns.push(`code:\\s*${CODE}`);
      for (const pattern of patterns) {
        for (const match of text.matchAll(new RegExp(pattern, 'g'))) codes.add(match[1] ?? '');
      }
    }
    expect(codes.size).toBeGreaterThan(40);
    const families = new Set([...codes].map((code) => code.slice(0, code.indexOf('.'))));
    expect([...families].filter((family) => !ERROR_FAMILIES.has(family))).toEqual([]);
    expect(errorFamily({ errorCode: 'fs.invalid_utf8' })).toBe('fs');
    expect(errorFamily(undefined)).toBe('other');
  });
});
