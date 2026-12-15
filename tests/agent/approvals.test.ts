import { describe, expect, test } from 'bun:test';
import {
  type ApprovalContext,
  type ApprovalSubject,
  approvalScopes,
  SessionApprovals,
} from '../../src/agent/approvals.ts';
import { bashTool } from '../../src/tools/bash.ts';
import { editFileTool } from '../../src/tools/edit-file.ts';
import { createJobTools } from '../../src/tools/jobs.ts';
import { writeFileTool } from '../../src/tools/write-file.ts';

const [background, jobs, kill] = createJobTools(null, 'interactive');
if (background === undefined || jobs === undefined || kill === undefined) {
  throw new Error('the job tools are missing');
}

const ROOT = '/work';

const context = (overrides: Partial<ApprovalContext> = {}): ApprovalContext => ({
  cwd: ROOT,
  root: ROOT,
  sandbox: null,
  engagement: null,
  ...overrides,
});

const command = (input: Record<string, unknown>, tool = bashTool): ApprovalSubject => ({
  tool,
  input,
  targets: [],
  marked: new Map(),
  root: ROOT,
});

const change = (target: string, tool = editFileTool): ApprovalSubject => ({
  tool,
  input: { path: target, edits: [] },
  targets: [target],
  marked: new Map(),
  root: ROOT,
});

describe('an approval of a call', () => {
  test('covers the same tool with the same arguments only', () => {
    const approvals = new SessionApprovals(() => context());
    approvals.grant('call', command({ command: 'bun test' }));
    const covered = (subject: ApprovalSubject): boolean => approvals.covering(subject) !== null;

    expect(covered(command({ command: 'bun test' }))).toBe(true);
    expect(covered(command({ command: 'bun test src/' }))).toBe(false);
    expect(covered(command({ command: 'bun test && bun run build' }))).toBe(false);
    expect(covered(command({ command: 'bun test', cwd: 'packages/core' }))).toBe(false);
    expect(covered(command({ command: 'bun test', timeout_ms: 60_000 }))).toBe(false);
    expect(covered(command({ command: 'bun test' }, background))).toBe(false);
  });

  test('of a change to a file, does not cover the same arguments once they lead to another file', () => {
    const approvals = new SessionApprovals(() => context());
    const write = (target: string): ApprovalSubject => ({
      tool: writeFileTool,
      input: { path: 'notes.txt', content: 'x' },
      targets: [target],
      marked: new Map(),
      root: ROOT,
    });
    approvals.grant('call', write('/work/notes.txt'));
    expect(approvals.covering(write('/work/notes.txt'))).not.toBeNull();
    expect(approvals.covering(write('/home/user/.bashrc'))).toBeNull();
  });

  test('matches arguments whatever the order of their keys', () => {
    const approvals = new SessionApprovals(() => context());
    approvals.grant('call', command({ command: 'ls', cwd: 'src' }));
    expect(approvals.covering(command({ cwd: 'src', command: 'ls' }))).not.toBeNull();
  });
});

describe('the scopes a call offers', () => {
  test('a command: the call alone', () => {
    expect(approvalScopes(command({ command: 'ls' }))).toEqual(['call']);
    expect(approvalScopes(command({ command: 'ls' }, background))).toEqual(['call']);
  });

  test('the list of jobs, every call of the tool; stopping a job, the call alone', () => {
    expect(approvalScopes(command({}, jobs))).toEqual(['call', 'tool']);
    expect(approvalScopes(command({ id: 'job-1' }, kill))).toEqual(['call']);
  });

  test('a change to a file: the file, and the project when the file is in it', () => {
    expect(approvalScopes(change('/work/src/a.ts'))).toEqual(['call', 'file', 'project']);
    expect(approvalScopes(change('/etc/hosts', writeFileTool))).toEqual(['call', 'file']);
  });

  test('refuses to keep an approval for a scope the call does not offer', () => {
    const approvals = new SessionApprovals(() => context());
    expect(() => approvals.grant('tool', command({ id: 'job-1' }, kill))).toThrow(
      'cannot be approved for the scope tool',
    );
    expect(() => approvals.grant('project', change('/etc/hosts'))).toThrow();
    expect(approvals.list()).toEqual([]);
  });
});

describe('an approval of a file', () => {
  test('covers edits and overwrites of that file, and no other file or tool', () => {
    const approvals = new SessionApprovals(() => context());
    approvals.grant('file', change('/work/src/a.ts'));

    expect(approvals.covering(change('/work/src/a.ts'))).not.toBeNull();
    expect(approvals.covering(change('/work/src/a.ts', writeFileTool))).not.toBeNull();
    expect(approvals.covering(change('/work/src/b.ts'))).toBeNull();
    expect(approvals.covering(command({ command: 'rm /work/src/a.ts' }))).toBeNull();
  });

  test('does not cover the same path once it leads to another file', () => {
    const approvals = new SessionApprovals(() => context());
    approvals.grant('file', change('/work/src/a.ts'));
    // The broker resolves the targets as the write reaches them: a link put in place of the file
    // makes the call change another one.
    const throughLink = { ...change('/work/src/a.ts'), targets: ['/home/user/.bashrc'] };
    expect(approvals.covering(throughLink)).toBeNull();
  });
});

describe('an approval of the project', () => {
  test('covers changes to files in the project, and none outside it', () => {
    const approvals = new SessionApprovals(() => context());
    approvals.grant('project', change('/work/src/a.ts'));

    expect(approvals.covering(change('/work/README.md', writeFileTool))).not.toBeNull();
    expect(approvals.covering(change('/work/deep/new/file.ts'))).not.toBeNull();
    expect(approvals.covering(change('/workspace/other.ts'))).toBeNull();
    expect(approvals.covering(change('/etc/hosts'))).toBeNull();
    expect(approvals.covering(command({ command: 'touch /work/x' }))).toBeNull();
  });

  test('never covers a change in a .git directory, which is asked about each time', () => {
    const approvals = new SessionApprovals(() => context());
    approvals.grant('project', change('/work/src/a.ts'));
    for (const target of [
      '/work/.git/hooks/pre-commit',
      '/work/.git/config',
      '/work/vendor/lib/.git/config',
      '/work/.GIT/config',
      '/work/.g\u200Bit/config',
    ]) {
      expect(approvals.covering(change(target, writeFileTool))).toBeNull();
      expect(approvalScopes(change(target))).toEqual(['call', 'file']);
    }
    expect(approvals.covering(change('/work/.github/workflows/ci.yml'))).not.toBeNull();
    expect(approvals.covering(change('/work/.gitignore'))).not.toBeNull();
    expect(approvals.covering(change('/work/src/git/x.ts'))).not.toBeNull();
  });

  test('never covers a file that runs by itself, which the file scope still can', () => {
    const approvals = new SessionApprovals(() => context());
    approvals.grant('project', change('/work/src/a.ts'));
    const hook = (): ApprovalSubject => ({
      ...change('/work/.husky/pre-commit', writeFileTool),
      marked: new Map([['/work/.husky/pre-commit', 'a git hook']]),
    });
    expect(approvals.covering(hook())).toBeNull();
    expect(approvalScopes(hook())).toEqual(['call', 'file']);
    approvals.grant('file', hook());
    expect(approvals.covering(hook())?.scope).toBe('file');
  });

  test('does not cover a project that resolves to another directory', () => {
    const approvals = new SessionApprovals(() => context());
    approvals.grant('project', change('/work/src/a.ts'));
    const moved = { ...change('/elsewhere/src/a.ts'), root: '/elsewhere' };
    expect(approvals.covering(moved)).toBeNull();
  });
});

describe('an approval of a tool', () => {
  test('covers every call of that tool, and no other', () => {
    const approvals = new SessionApprovals(() => context());
    approvals.grant('tool', command({}, jobs));
    expect(approvals.covering(command({ id: 'job-3', wait_ms: 1000 }, jobs))).not.toBeNull();
    expect(approvals.covering(command({ id: 'job-3' }, kill))).toBeNull();
  });
});

describe('the approvals of a session', () => {
  test('tell their listener of each approval as it is kept, and of nothing else', () => {
    const approvals = new SessionApprovals(() => context());
    const told: string[] = [];
    approvals.onKept = (kept) => told.push(`${kept.id} ${kept.scope}`);
    approvals.covering(command({ command: 'bun test' }));
    const kept = approvals.grant('call', command({ command: 'bun test' }));
    approvals.use(kept);
    approvals.grant('file', change('/work/src/a.ts'));
    approvals.revoke(1);
    approvals.clear();
    expect(told).toEqual(['1 call', '2 file']);
  });

  test('are listed with what they cover and how many calls ran under them', () => {
    const approvals = new SessionApprovals(() => context());
    const kept = approvals.grant('call', command({ command: 'bun test' }));
    approvals.use(kept);
    approvals.use(kept);
    approvals.grant('file', change('/work/src/a.ts'));
    expect(approvals.list()).toEqual([
      {
        id: 1,
        scope: 'call',
        tool: 'bash',
        subject: '{"input":{"command":"bun test"},"tool":"bash"}',
        uses: 2,
      },
      { id: 2, scope: 'file', tool: 'edit_file', subject: '/work/src/a.ts', uses: 0 },
    ]);
  });

  test('keep one approval for one subject, however often it is given', () => {
    const approvals = new SessionApprovals(() => context());
    const first = approvals.grant('call', command({ command: 'ls' }));
    const again = approvals.grant('call', command({ command: 'ls' }));
    expect(again.id).toBe(first.id);
    expect(approvals.list()).toHaveLength(1);
  });

  test('can be revoked one by one, or all at once', () => {
    const approvals = new SessionApprovals(() => context());
    const one = approvals.grant('call', command({ command: 'ls' }));
    approvals.grant('call', command({ command: 'pwd' }));
    approvals.grant('call', command({ command: 'id' }));
    expect(approvals.revoke(one.id)).toBe(true);
    expect(approvals.revoke(one.id)).toBe(false);
    expect(approvals.covering(command({ command: 'ls' }))).toBeNull();
    expect(approvals.clear()).toBe(2);
    expect(approvals.list()).toEqual([]);
    expect(approvals.covering(command({ command: 'pwd' }))).toBeNull();
  });

  test('are dropped once the context they were given in changes', () => {
    let scope = ['- 198.51.100.7, ports 80 and 443'];
    const approvals = new SessionApprovals(() =>
      context({ sandbox: 'security', engagement: scope }),
    );
    approvals.grant('call', command({ command: 'curl http://198.51.100.7/' }));
    expect(approvals.covering(command({ command: 'curl http://198.51.100.7/' }))).not.toBeNull();

    scope = ['- 198.51.100.8, ports 80 and 443'];
    expect(approvals.covering(command({ command: 'curl http://198.51.100.7/' }))).toBeNull();
    expect(approvals.list()).toEqual([]);
  });

  test('of one context do not cover calls made in another', () => {
    for (const other of [
      { cwd: '/work/sub' },
      { root: '/other' },
      { sandbox: 'workspace' as const },
    ]) {
      let current = context();
      const approvals = new SessionApprovals(() => current);
      approvals.grant('call', command({ command: 'bun test' }));
      current = context(other);
      expect(approvals.covering(command({ command: 'bun test' }))).toBeNull();
    }
  });
});
