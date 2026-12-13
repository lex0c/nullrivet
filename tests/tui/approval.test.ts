import { describe, expect, test } from 'bun:test';
import { type ApprovalRequest, approvalScopes } from '../../src/agent/approvals.ts';
import type { ToolCall } from '../../src/agent/tool-broker.ts';
import { createJobTools } from '../../src/tools/jobs.ts';
import type { SandboxProfile } from '../../src/tools/policy.ts';
import type { Tool } from '../../src/tools/types.ts';
import {
  type ApprovalPanel,
  ARM_QUIET_MS,
  approvalKey,
  approvalOptions,
  CONTENT_PREVIEW_LINES,
  describeAnswer,
  openApproval,
} from '../../src/tui/approval.ts';
import type { KeyEvent } from '../../src/tui/keys.ts';

const ROOT = '/work/project';

const tool = (
  name: string,
  effect: Tool['effect'],
  extra: Partial<Pick<Tool, 'targetPaths' | 'approvableByTool'>> = {},
): Pick<Tool, 'name' | 'effect' | 'targetPaths' | 'approvableByTool'> => ({
  name,
  effect,
  ...extra,
});

const files = (): string[] => [];

// A request as the broker builds it, with the scopes the subject offers.
const request = (
  subject: Pick<Tool, 'name' | 'effect' | 'targetPaths' | 'approvableByTool'>,
  input: Record<string, unknown>,
  targets: string[] = [],
): ApprovalRequest => {
  const call: ToolCall = { id: 'c1', name: subject.name, input };
  return {
    call,
    tool: { name: subject.name, effect: subject.effect, runsOnHost: false },
    targets,
    root: ROOT,
    scopes: approvalScopes({ tool: subject, input, targets, root: ROOT }),
  };
};

const bash = (command = 'npm test'): ApprovalRequest => request(tool('bash', 'exec'), { command });

const edit = (): ApprovalRequest =>
  request(
    tool('edit_file', 'write', { targetPaths: files }),
    { path: 'src/a.ts', edits: [{ old_string: 'a', new_string: 'b' }] },
    [`${ROOT}/src/a.ts`],
  );

const char = (c: string, mods: Partial<{ ctrl: boolean; alt: boolean }> = {}): KeyEvent => ({
  kind: 'char',
  char: c,
  ctrl: mods.ctrl ?? false,
  alt: mods.alt ?? false,
  raw: c,
});

const named = (
  name: Extract<KeyEvent, { kind: 'key' }>['name'],
  mods: Partial<{ shift: boolean }> = {},
): KeyEvent => ({
  kind: 'key',
  name,
  ctrl: false,
  alt: false,
  shift: mods.shift ?? false,
  raw: '',
});

// A panel opened at 0 and already armed.
const armed = (req: ApprovalRequest, sandbox: SandboxProfile | null = null): ApprovalPanel =>
  openApproval(req, sandbox, -ARM_QUIET_MS);

const labels = (req: ApprovalRequest, sandbox: SandboxProfile | null = null): string[] =>
  approvalOptions(req, sandbox).map((option) => option.label);

describe('approvalOptions', () => {
  test('a command is offered once, as this exact command, or denied', () => {
    expect(labels(bash())).toEqual([
      'Allow once',
      'Allow this exact command for this session',
      'Deny and give a reason',
      'Deny',
    ]);
    const exact = approvalOptions(bash(), null)[1];
    expect(exact?.note).toContain("with the project's code as it is then");
  });

  test('a file change offers the file and the project, with the file label as decided', () => {
    expect(labels(edit())).toEqual([
      'Allow once',
      'Allow calls with these exact arguments for this session',
      'Allow edits and overwrites of this file for this session',
      'Allow all file changes in this project for this session',
      'Deny and give a reason',
      'Deny',
    ]);
  });

  test('the project option says where the changes go in each sandbox', () => {
    const note = (sandbox: SandboxProfile | null): string =>
      approvalOptions(edit(), sandbox).find(
        (option) => option.choice.kind === 'keep' && option.choice.scope === 'project',
      )?.note ?? '';
    expect(note(null)).toContain(
      `Changes will be written directly to the host filesystem. Scope: ${ROOT}. This permission lasts until the session ends.`,
    );
    expect(note(null)).toContain('run code it wrote without asking');
    expect(note('workspace')).toBe(
      'Changes remain isolated in the workspace overlay. Applying them to the host requires separate confirmation.',
    );
    expect(note('security')).toContain('discarded when the session ends');
    expect(note('inspect')).toContain('read-only');
  });

  test('bash_jobs may be allowed for every call, bash_kill for this exact call only', () => {
    const tools = createJobTools(null, 'interactive');
    const jobs = tools.find((t) => t.name === 'bash_jobs');
    const kill = tools.find((t) => t.name === 'bash_kill');
    if (jobs === undefined || kill === undefined) throw new Error('job tools missing');
    expect(labels(request(jobs, {}))).toContain('Allow every bash_jobs call for this session');
    const killLabels = labels(request(kill, { id: 'j1' }));
    expect(killLabels).toEqual([
      'Allow once',
      'Allow calls with these exact arguments for this session',
      'Deny and give a reason',
      'Deny',
    ]);
  });

  test('an MCP call is allowed as this exact call', () => {
    expect(labels(request(tool('mcp__records__update', 'write'), { id: 1 }))).toContain(
      'Allow this exact call for this session',
    );
  });
});

describe('approvalKey', () => {
  test('the selection starts on Deny, so Enter alone denies', () => {
    const panel = armed(bash());
    expect(panel.options[panel.selected]?.label).toBe('Deny');
    expect(approvalKey(panel, named('enter'), 0).decision).toEqual({ allow: false });
  });

  test('keys before the keyboard is idle answer nothing and keep it unarmed', () => {
    let panel = openApproval(bash(), null, 1_000);
    for (const at of [1_000, 1_100, 1_300, 1_600]) {
      const step = approvalKey(panel, char('1'), at);
      expect(step.decision).toBeUndefined();
      expect(step.panel.armedAt).toBe(at + ARM_QUIET_MS);
      panel = step.panel;
    }
    const held = approvalKey(panel, named('enter'), 1_600 + ARM_QUIET_MS - 1);
    expect(held.decision).toBeUndefined();
    expect(approvalKey(held.panel, char('1'), 1_600 + 2 * ARM_QUIET_MS).decision).toEqual({
      allow: true,
    });
  });

  test('pasted text never answers', () => {
    const panel = armed(bash());
    const step = approvalKey(panel, { kind: 'paste', text: '1\n' }, 0);
    expect(step.decision).toBeUndefined();
    expect(step.panel).toBe(panel);
  });

  test('arrows move the selection and Enter confirms it', () => {
    let panel = armed(edit());
    for (let i = 0; i < 10; i++) panel = approvalKey(panel, named('up'), 0).panel;
    expect(panel.selected).toBe(0);
    panel = approvalKey(panel, named('down'), 0).panel;
    panel = approvalKey(panel, named('down'), 0).panel;
    expect(approvalKey(panel, named('enter'), 0).decision).toEqual({
      allow: true,
      remember: 'file',
    });
    for (let i = 0; i < 10; i++) panel = approvalKey(panel, named('down'), 0).panel;
    expect(panel.selected).toBe(panel.options.length - 1);
  });

  test('a digit chooses its option; Esc denies; other keys do nothing', () => {
    const panel = armed(bash());
    expect(approvalKey(panel, char('2'), 0).decision).toEqual({ allow: true, remember: 'call' });
    expect(approvalKey(panel, char('9'), 0).decision).toBeUndefined();
    expect(approvalKey(panel, named('escape'), 0).decision).toEqual({ allow: false });
    for (const key of [char('y'), char('1', { ctrl: true }), char('1', { alt: true })]) {
      expect(approvalKey(panel, key, 0)).toEqual({ panel });
    }
    expect(approvalKey(panel, named('enter', { shift: true }), 0).decision).toBeUndefined();
  });

  test('a denial with a reason sends the reason, and Esc goes back to the options', () => {
    let panel = approvalKey(armed(bash()), char('3'), 0).panel;
    expect(panel.reason).not.toBeNull();
    for (const c of ' run test 1 ') {
      const step = approvalKey(panel, char(c), 0);
      expect(step.decision).toBeUndefined();
      panel = step.panel;
    }
    expect(approvalKey(panel, named('enter'), 0).decision).toEqual({
      allow: false,
      feedback: 'run test 1',
    });
    const back = approvalKey(panel, named('escape'), 0);
    expect(back.decision).toBeUndefined();
    expect(back.panel.reason).toBeNull();
    const empty = approvalKey(armed(bash()), char('3'), 0).panel;
    expect(approvalKey(empty, named('enter'), 0).decision).toEqual({ allow: false });
  });

  test('a reason is typed even before the keyboard is idle', () => {
    let panel = approvalKey(armed(bash()), char('3'), 0).panel;
    panel = { ...panel, armedAt: 10_000 };
    panel = approvalKey(panel, char('x'), 0).panel;
    expect(panel.reason?.value).toBe('x');
  });

  test('v shows the rest of a long write_file content once', () => {
    const lines = CONTENT_PREVIEW_LINES + 5;
    const content = Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join('\n');
    const panel = armed(
      request(tool('write_file', 'write', { targetPaths: files }), { path: 'a', content }, [
        `${ROOT}/a`,
      ]),
    );
    expect(panel.hiddenLines).toBe(5);
    const step = approvalKey(panel, char('v'), 0);
    expect(step.showContent).toBe(true);
    expect(step.panel.hiddenLines).toBe(0);
    expect(approvalKey(step.panel, char('v'), 0).showContent).toBeUndefined();
    expect(approvalKey(armed(bash()), char('v'), 0).showContent).toBeUndefined();
  });
});

describe('describeAnswer', () => {
  test('names what was allowed and for how long', () => {
    const req = edit();
    expect(describeAnswer(req, { allow: true })).toBe('Allowed once.');
    expect(describeAnswer(req, { allow: true, remember: 'file' })).toContain(
      `edits and overwrites of ${ROOT}/src/a.ts are allowed for the rest of the session`,
    );
    expect(describeAnswer(req, { allow: true, remember: 'project' })).toContain(
      `file changes in ${ROOT} are allowed`,
    );
    expect(describeAnswer(bash(), { allow: true, remember: 'call' })).toContain(
      'this exact command is allowed',
    );
    expect(describeAnswer(req, { allow: false })).toBe('Denied.');
    expect(describeAnswer(req, { allow: false, feedback: 'no' })).toBe('Denied: no');
  });
});
