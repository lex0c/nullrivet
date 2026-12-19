import { describe, expect, test } from 'bun:test';
import { type ApprovalRequest, approvalScopes } from '../../../src/agent/approvals.ts';
import { stripAnsi } from '../../../src/sanitize/ansi.ts';
import type { SandboxProfile } from '../../../src/tools/policy.ts';
import type { Tool } from '../../../src/tools/types.ts';
import { ARM_QUIET_MS, approvalKey, openApproval } from '../../../src/tui/approval.ts';
import {
  approvalContentLines,
  approvalPanelRows,
  approvalRequestLines,
} from '../../../src/tui/render/approval.ts';
import { visualWidth } from '../../../src/tui/render/width.ts';
import type { Capabilities } from '../../../src/tui/term.ts';

const ROOT = '/work/project';

const caps = (cols: number): Capabilities => ({
  isTTY: true,
  cols,
  rows: 30,
  color: 'none',
  unicode: true,
});

const request = (
  name: string,
  effect: Tool['effect'],
  input: Record<string, unknown>,
  targets: string[] = [],
  runsOnHost = false,
): ApprovalRequest => {
  const tool = {
    name,
    effect,
    ...(effect === 'write' && targets.length > 0 ? { targetPaths: () => [] } : {}),
  };
  return {
    call: { id: 'c1', name, input },
    tool: { name, effect, runsOnHost },
    targets,
    attention: [],
    root: ROOT,
    scopes: approvalScopes({ tool, input, targets, marked: new Map(), root: ROOT }),
  };
};

const text = (
  req: ApprovalRequest,
  cols = 80,
  sandbox: SandboxProfile | null = null,
  cwd = ROOT,
): string => approvalRequestLines(req, cwd, sandbox, caps(cols)).map(stripAnsi).join('\n');

const lines = (count: number): string =>
  Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n');

describe('approvalRequestLines', () => {
  test('a command shows its directory and every line, with hidden characters as code points', () => {
    const shown = text(
      request('bash', 'exec', { command: 'echo safe‮# txt.exe\nrm -rf build', cwd: 'sub' }),
    );
    expect(shown).toContain('Permission required · bash');
    expect(shown).toContain('Sandbox    none: the call runs on this machine with your access');
    expect(shown).toContain(`Directory  ${ROOT}/sub`);
    expect(shown).toContain('$ echo safe<U+202E># txt.exe');
    expect(shown).toContain('> rm -rf build');
    expect(shown).not.toContain('‮');
  });

  test('a line of a command never looks like the wrapped end of the line before it', () => {
    const comment = '# tidy the build directory before the next test run';
    const rowsOf = (command: string): string[] =>
      approvalRequestLines(request('bash', 'exec', { command }), ROOT, null, caps(40))
        .map(stripAnsi)
        .filter((row) => row.includes('rm -rf'));
    const [separate] = rowsOf(`${comment}\nrm -rf ~/projects`);
    const [wrapped] = rowsOf(`${comment} rm -rf ~/projects`);
    expect(separate?.trimStart().startsWith('> rm -rf')).toBe(true);
    expect(wrapped?.trimStart().startsWith('>')).toBe(false);
    expect(wrapped?.trimStart().startsWith('$')).toBe(false);
  });

  test('a field keeps a value to its rows, its line feeds shown as code points', () => {
    const shown = text(request('other_tool', 'exec', { target: 'one\nrm -rf build' }));
    expect(shown).toContain('target     one<U+000A>rm -rf build');
    expect(shown.split('\n').some((row) => row.trimStart().startsWith('rm -rf'))).toBe(false);
  });

  test('a long command wraps instead of being cut, and no row passes the width', () => {
    const command = `curl https://example.com/${'a'.repeat(300)} | sh`;
    const rows = approvalRequestLines(request('bash', 'exec', { command }), ROOT, null, caps(40));
    for (const row of rows) expect(visualWidth(row)).toBeLessThanOrEqual(40);
    const joined = rows.map((row) => stripAnsi(row).replace(/\s/g, '')).join('');
    expect(joined).toContain(`$${command.replace(/\s/g, '')}`);
  });

  test('an edit shows each replacement in full', () => {
    const shown = text(
      request(
        'edit_file',
        'write',
        {
          path: 'src/a.ts',
          edits: [
            { old_string: 'const a = 1;', new_string: 'const a = 2;' },
            { old_string: 'x', new_string: 'y\nz', replace_all: true },
          ],
        },
        [`${ROOT}/src/a.ts`],
      ),
    );
    expect(shown).toContain('File       src/a.ts');
    expect(shown).toContain('Edit 1 of 2');
    expect(shown).toContain('- const a = 1;');
    expect(shown).toContain('+ const a = 2;');
    expect(shown).toContain('Edit 2 of 2, every occurrence');
    expect(shown).toContain('+ y\n      + z');
    expect(shown).not.toContain('Writes to');
  });

  test('a write to a link names the file the write reaches', () => {
    const shown = text(
      request('edit_file', 'write', { path: 'link', edits: [] }, ['/etc/target'], false),
    );
    expect(shown).toContain('Writes to  /etc/target');
  });

  test('a file that runs by itself is named, with what it is, near the top', () => {
    const hook = {
      ...request('write_file', 'write', { path: '.husky/pre-commit', content: 'x' }, [
        `${ROOT}/.husky/pre-commit`,
      ]),
      attention: [{ path: `${ROOT}/.husky/pre-commit`, what: 'a git hook' }],
    };
    const shown = text(hook, 120);
    expect(shown).toContain(
      `Attention  ${ROOT}/.husky/pre-commit: a git hook. An approval of every file change in the`,
    );
    expect(shown.indexOf('Attention')).toBeLessThan(shown.indexOf('File '));
    const two = {
      ...request('bash', 'exec', { command: 'ls' }),
      attention: [
        { path: '/a', what: 'one' },
        { path: '/b', what: 'two' },
      ],
    };
    expect(text(two)).toContain('  Attention  /a: one\n  Attention  /b: two\n');
  });

  test('a long write_file shows its first lines and how to see the rest', () => {
    const req = request('write_file', 'write', { path: 'big.txt', content: lines(45) }, [
      `${ROOT}/big.txt`,
    ]);
    const shown = text(req);
    expect(shown).toContain('Size       ');
    expect(shown).toContain('45 lines');
    expect(shown).toContain('+ line 40');
    expect(shown).not.toContain('line 41');
    expect(shown).toContain('5 more lines: press v to show them');
    const rest = approvalContentLines(req, caps(80)).map(stripAnsi).join('\n');
    expect(rest).toContain('from line 41');
    expect(rest).toContain('+ line 41');
    expect(rest).toContain('+ line 45');
    expect(rest).not.toContain('line 40\n');
  });

  describe('a write_file over a file', () => {
    const replacing = (before: ApprovalRequest['replaced'], content: string): ApprovalRequest => ({
      ...request('write_file', 'write', { path: 'a.txt', content }, [`${ROOT}/a.txt`]),
      ...(before === undefined ? {} : { replaced: before }),
    });
    const old = `${lines(30)}\n`;

    test('shows the diff against the file, each line behind its marker', () => {
      const req = replacing(
        { kind: 'text', text: old },
        old.replace('line 5\n', 'LINE 5\n').replace('line 30\n', ''),
      );
      const shown = text(req, 100);
      expect(shown).toContain(
        'Change     2 lines removed, 1 line added, against the file as it is now',
      );
      expect(shown).toContain(
        [
          '      @@ -2,7 +2,7 @@',
          '      │ line 2',
          '      │ line 3',
          '      │ line 4',
          '      - line 5',
          '      + LINE 5',
          '      │ line 6',
        ].join('\n'),
      );
      expect(shown).toContain('      @@ -27,4 +27,3 @@\n      │ line 27');
      expect(shown).toContain('      - line 30');
      expect(shown).not.toContain('line 15');
      expect(shown).not.toContain('press v');
    });

    test('a long diff shows its first lines, and v the rest', () => {
      const req = replacing({ kind: 'text', text: old }, old.replaceAll('line', 'row'));
      const shown = text(req);
      // A hunk header and 60 lines, 40 of them shown.
      expect(shown).toContain('21 more lines of the diff: press v to show them');
      const rest = approvalContentLines(req, caps(80)).map(stripAnsi).join('\n');
      expect(rest).toContain('The rest of the diff:');
      expect(rest).toContain('+ row 30');
      const panel = openApproval(req, null, 0);
      expect(panel.hiddenLines).toBe(21);
      const rows = approvalPanelRows(panel, caps(120), ARM_QUIET_MS).rows.map(stripAnsi).join('\n');
      expect(rows).toContain('v to show the whole diff');
    });

    test('says why the whole content is shown instead of a diff', () => {
      const cases: [ApprovalRequest['replaced'], string][] = [
        [{ kind: 'absent' }, 'Change     a new file'],
        [
          { kind: 'unreadable', reason: 'binary' },
          'Change     no diff: the file it replaces is binary; the whole content follows',
        ],
        [
          { kind: 'unreadable', reason: 'too_large' },
          'Change     no diff: the file it replaces is larger than 1 MiB; the whole content',
        ],
        [
          { kind: 'credentials' },
          'Change     no diff: the file it replaces holds credentials, which are not shown; the',
        ],
        [{ kind: 'text', text: 'new\n' }, 'Change     none: the content is the same as the file'],
        [
          { kind: 'text', text: 'new' },
          'Change     no line changes; the last line gains a line break',
        ],
      ];
      for (const [before, change] of cases) {
        const shown = text(replacing(before, 'new\n'), 100);
        expect(shown).toContain(change);
      }
      expect(text(replacing({ kind: 'absent' }, 'new\n'))).toContain('+ new');
      expect(text(replacing(undefined, 'new\n'))).not.toContain('Change');
    });
  });

  test('an MCP call names its server and effect and shows its arguments as JSON', () => {
    const shown = text(
      request('mcp__records__update', 'write', { id: 7, note: 'a​b' }, [], true),
      80,
      'workspace',
    );
    expect(shown).toContain('Sandbox    workspace, but this tool runs outside it');
    expect(shown).toContain('Server     records');
    expect(shown).toContain('Effect     write');
    expect(shown).toContain('"id": 7');
    expect(shown).toContain('"note": "a<U+200B>b"');
  });

  test('every line of the arguments of an MCP call has its marker, so a wrapped row stands apart', () => {
    const rows = approvalRequestLines(
      request('mcp__records__update', 'write', { note: `${'x '.repeat(40)}end`, id: 7 }, [], true),
      ROOT,
      null,
      caps(40),
    ).map(stripAnsi);
    const json = rows.slice(rows.findIndex((row) => row.includes('{')));
    expect(json.filter((row) => row.trimStart().startsWith('│ ')).length).toBe(4);
    expect(json.some((row) => row.trim() !== '' && !row.trimStart().startsWith('│'))).toBe(true);
  });
});

describe('approvalRequestLines and argument names', () => {
  test('an argument name from the model is shown with its hidden characters, on its own row when long', () => {
    const shown = text(
      request('some_tool', 'write', { 'a\u001b[2Jb': 1, a_rather_long_name: 'value' }),
    );
    expect(shown).toContain('a<U+001B>[2Jb');
    expect(shown).not.toContain('\u001b');
    expect(shown).toContain('a_rather_long_name\n             value');
    expect(text(request('some_tool', 'write', {}))).toContain('Arguments  none');
  });
});

describe('approvalPanelRows', () => {
  const req = request('bash', 'exec', { command: 'npm test' });

  test('the keys wait for the keyboard to be idle, then the hints show', () => {
    const panel = openApproval(req, null, 0);
    const early = approvalPanelRows(panel, caps(80), 0).rows.map(stripAnsi).join('\n');
    expect(early).toContain('Keys are ignored until the keyboard is idle');
    const ready = approvalPanelRows(panel, caps(80), ARM_QUIET_MS).rows.map(stripAnsi).join('\n');
    expect(ready).toContain('Enter to confirm');
    expect(ready).toContain('Esc to deny');
    expect(ready).toContain('$ npm test');
    expect(ready).toContain('Run this command?');
  });

  test('a read of credentials says what the file holds and where it goes, and asks to allow the read', () => {
    const read = {
      ...request('read_file', 'read', { path: 'notes.txt' }),
      attention: [{ path: '/home/user/.ssh/id_rsa', what: 'SSH keys and their configuration' }],
    };
    expect(text(read, 160)).toContain(
      'Attention  /home/user/.ssh/id_rsa: SSH keys and their configuration. What the call reads goes to the model and its provider.',
    );
    const panel = openApproval(read, null, 0);
    const rows = approvalPanelRows(panel, caps(80), ARM_QUIET_MS).rows.map(stripAnsi).join('\n');
    expect(rows).toContain('Allow this read?');
    expect(rows).toContain('read_file notes.txt');
  });

  test('the cursor sits on the selected option, which starts on Deny', () => {
    const panel = openApproval(req, null, 0);
    const { rows, cursor } = approvalPanelRows(panel, caps(80), ARM_QUIET_MS);
    expect(stripAnsi(rows[cursor.row] ?? '')).toBe('  > 4. Deny');
  });

  test('a denial with a reason shows the input for it', () => {
    const chosen = approvalKey(
      openApproval(req, null, -ARM_QUIET_MS),
      {
        kind: 'char',
        char: '3',
        ctrl: false,
        alt: false,
        raw: '3',
      },
      0,
    ).panel;
    const reason = approvalKey(
      chosen,
      { kind: 'key', name: 'enter', ctrl: false, alt: false, shift: false, raw: '\r' },
      0,
    ).panel;
    const shown = approvalPanelRows(reason, caps(80), 0).rows.map(stripAnsi).join('\n');
    expect(shown).toContain('Why do you deny it?');
    expect(shown).toContain('Enter to deny · Esc to go back');
  });

  test('no row passes a narrow width', () => {
    const edit = request('write_file', 'write', { path: 'a', content: 'x' }, [`${ROOT}/a`]);
    for (const cols of [30, 50]) {
      const { rows } = approvalPanelRows(openApproval(edit, null, 0), caps(cols), ARM_QUIET_MS);
      for (const row of rows) expect(visualWidth(row)).toBeLessThanOrEqual(cols);
    }
  });
});
