import { describe, expect, test } from 'bun:test';
import {
  EXECUTION_MODE_NAMES,
  EXECUTION_MODES,
  type ExecutionMode,
  isExecutionMode,
  isLooserMode,
  isToolAllowed,
  nextExecutionMode,
  permissionDecision,
  toolsForMode,
} from '../../src/tools/policy.ts';
import type { Tool, ToolEffect } from '../../src/tools/types.ts';

const tool = (name: string, effect: ToolEffect): Pick<Tool, 'name' | 'effect'> => ({
  name,
  effect,
});

const read = tool('read_file', 'read');
const git = tool('git', 'read');
const write = tool('write_file', 'write');
const bash = tool('bash', 'exec');

describe('isToolAllowed', () => {
  test('auto allows every effect', () => {
    for (const t of [read, git, write, bash]) expect(isToolAllowed('auto', t)).toBe(true);
  });

  test('readonly allows only read tools', () => {
    expect(isToolAllowed('readonly', read)).toBe(true);
    expect(isToolAllowed('readonly', git)).toBe(true);
    expect(isToolAllowed('readonly', write)).toBe(false);
    expect(isToolAllowed('readonly', bash)).toBe(false);
  });
});

describe('permissionDecision', () => {
  test('runs read tools in every mode, and asks for the others in ask mode', () => {
    const decisions = (mode: ExecutionMode) =>
      [read, git, write, bash].map((t) => permissionDecision(mode, t));
    expect(decisions('auto')).toEqual(['allow', 'allow', 'allow', 'allow']);
    expect(decisions('ask')).toEqual(['allow', 'allow', 'ask', 'ask']);
    expect(decisions('readonly')).toEqual(['allow', 'allow', 'deny', 'deny']);
  });

  test('refuses an effect or a mode it does not know, in every mode', () => {
    const unknown = { effect: 'network' } as unknown as Pick<Tool, 'effect'>;
    for (const mode of ['auto', 'ask', 'readonly'] as const) {
      expect(permissionDecision(mode, unknown)).toBe('deny');
      expect(isToolAllowed(mode, unknown)).toBe(false);
    }
    expect(permissionDecision('supervised' as ExecutionMode, bash)).toBe('deny');
  });
});

describe('toolsForMode', () => {
  test('offers in ask mode what auto mode offers', () => {
    const tools = [bash, read, write, git];
    expect(toolsForMode('ask', tools)).toEqual(toolsForMode('auto', tools));
  });

  test('keeps the original order and drops tools with side effects in readonly', () => {
    const tools = [bash, read, write, git];
    expect(toolsForMode('auto', tools).map((t) => t.name)).toEqual([
      'bash',
      'read_file',
      'write_file',
      'git',
    ]);
    expect(toolsForMode('readonly', tools).map((t) => t.name)).toEqual(['read_file', 'git']);
  });
});

describe('isExecutionMode', () => {
  test('accepts only the three modes', () => {
    expect(isExecutionMode('auto')).toBe(true);
    expect(isExecutionMode('readonly')).toBe(true);
    expect(isExecutionMode('ask')).toBe(true);
    expect(isExecutionMode('supervised')).toBe(false);
    expect(isExecutionMode('')).toBe(false);
  });
});

describe('nextExecutionMode', () => {
  test('tightens the mode at each press, from auto to ask to readonly, then back to auto', () => {
    expect(nextExecutionMode('auto')).toBe('ask');
    expect(nextExecutionMode('ask')).toBe('readonly');
    expect(nextExecutionMode('readonly')).toBe('auto');
  });

  test('never goes from ask to auto, the one mode that runs changes without asking', () => {
    for (const mode of EXECUTION_MODES) {
      const next = nextExecutionMode(mode);
      if (mode !== 'readonly') expect(isLooserMode(next, mode)).toBe(false);
    }
  });
});

describe('isLooserMode', () => {
  test('orders the modes from readonly to ask to auto', () => {
    expect(isLooserMode('auto', 'readonly')).toBe(true);
    expect(isLooserMode('auto', 'ask')).toBe(true);
    expect(isLooserMode('ask', 'readonly')).toBe(true);
    expect(isLooserMode('ask', 'auto')).toBe(false);
    expect(isLooserMode('readonly', 'ask')).toBe(false);
    for (const mode of ['auto', 'readonly', 'ask'] as const) {
      expect(isLooserMode(mode, mode)).toBe(false);
    }
  });

  test('the names of the modes read as a list', () => {
    expect(EXECUTION_MODE_NAMES).toBe('auto, readonly or ask');
  });
});
