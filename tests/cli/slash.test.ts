import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Agent, createAgent } from '../../src/agent/agent.ts';
import { IN_PROCESS_BACKEND } from '../../src/agent/tool-broker.ts';
import { PromptHistory } from '../../src/cli/prompt-history.ts';
import { SessionLink } from '../../src/cli/session-file.ts';
import {
  findCommand,
  parseSlash,
  runSlash,
  type SlashContext,
  suggestCommands,
} from '../../src/cli/slash.ts';
import type { WorkspaceSession } from '../../src/cli/workspace-session.ts';
import { InstructionsLoader } from '../../src/instructions/agents-loader.ts';
import type { ResolveResult } from '../../src/providers/resolve.ts';
import { createMockProvider } from '../helpers/mock-provider.ts';

interface Harness {
  agent: Agent;
  ctx: SlashContext;
  notices: { level: string; text: string }[];
  cleared: number;
  exited: number;
  compacted: number;
}

const harness = async (
  resolve?: (id: string) => ResolveResult,
  cwd = '/tmp',
  instructions: InstructionsLoader | null = null,
): Promise<Harness> => {
  const agent = await createAgent({
    toolBackend: IN_PROCESS_BACKEND,
    provider: createMockProvider([]),
    tools: [],
    mode: 'auto',
    cwd,
    instructions,
  });
  const h: Harness = {
    agent,
    notices: [],
    cleared: 0,
    exited: 0,
    compacted: 0,
    ctx: undefined as never,
  };
  h.ctx = {
    agent,
    resolveModel: async (id) => resolve?.(id) ?? { ok: false, error: `unknown ${id}` },
    notice: (level, text) => h.notices.push({ level, text }),
    clearScreen: () => {
      h.cleared += 1;
    },
    exit: () => {
      h.exited += 1;
    },
    stats: () => 'stats text',
    compact: async () => {
      h.compacted += 1;
    },
    session: new SessionLink(
      agent,
      cwd,
      (text) => h.notices.push({ level: 'warning', text }),
      new PromptHistory(),
    ),
    cwd,
    ask: async () => null,
    show: () => undefined,
    reloadInstructionsWhenIdle: () => undefined,
  };
  return h;
};

const run = async (h: Harness, text: string): Promise<void> => {
  const parsed = parseSlash(text);
  if (parsed === null) throw new Error(`not a command: ${text}`);
  await runSlash(parsed, h.ctx);
};

describe('parseSlash', () => {
  test('parses a command and its arguments', () => {
    expect(parseSlash('/model openrouter/a/b')).toEqual({ name: 'model', args: 'openrouter/a/b' });
    expect(parseSlash('/help  ')).toEqual({ name: 'help', args: '' });
  });

  test('a path or ordinary text is not a command', () => {
    expect(parseSlash('/etc/hosts is broken')).toBeNull();
    expect(parseSlash('fix /model')).toBeNull();
    expect(parseSlash('/')).toBeNull();
    expect(parseSlash(' /tmp is full')).toBeNull();
  });
});

describe('suggestCommands', () => {
  test('offers the commands of a sandbox in its sessions only', () => {
    expect(suggestCommands('/appl').map((c) => c.name)).toEqual([]);
    expect(suggestCommands('/appl', 'workspace').map((c) => c.name)).toEqual(['apply']);
    expect(suggestCommands('/ap').map((c) => c.name)).toEqual(['approvals']);
    expect(findCommand('discard')).toBeUndefined();
    expect(findCommand('changes', 'workspace')?.usage).toBe('[path]');
    expect(findCommand('scope')).toBeUndefined();
    expect(findCommand('scope', 'workspace')).toBeUndefined();
    expect(findCommand('scope', 'security')?.usage).toBe('[refresh]');
    expect(findCommand('apply', 'security')).toBeUndefined();
  });

  test('filters by the typed prefix while the name is incomplete', () => {
    expect(suggestCommands('/e').map((c) => c.name)).toEqual(['effort', 'exit']);
    expect(suggestCommands('/').length).toBeGreaterThan(5);
    expect(suggestCommands('/effort high')).toEqual([]);
    expect(suggestCommands('hello')).toEqual([]);
  });
});

describe('runSlash', () => {
  test('changes the execution mode and the effort', async () => {
    const h = await harness();
    await run(h, '/permission readonly');
    expect(h.agent.mode).toBe('readonly');
    await run(h, '/effort high');
    expect(h.agent.effort).toBe('high');
    await run(h, '/effort off');
    expect(h.agent.effort).toBeUndefined();
  });

  test('rejects invalid values without changing anything', async () => {
    const h = await harness();
    await run(h, '/permission yolo');
    await run(h, '/effort extreme');
    expect(h.agent.mode).toBe('auto');
    expect(h.agent.effort).toBeUndefined();
    expect(h.notices.map((n) => n.level)).toEqual(['error', 'error']);
    expect(h.notices[0]?.text).toBe("Unknown mode 'yolo'; use auto, readonly or ask.");
  });

  test('/help gives the order Shift+Tab steps through the modes in', async () => {
    const h = await harness();
    await run(h, '/help');
    const help = h.notices
      .map((n) => n.text)
      .join('\n')
      .replace(/\s+/g, ' ');
    expect(help).toContain('Shift+Tab steps from auto to ask to readonly');
  });

  test('ask mode can be chosen, and its usage lists it', async () => {
    const h = await harness();
    await run(h, '/permission ask');
    expect(h.agent.mode).toBe('ask');
    expect(findCommand('permission')?.usage).toBe('[auto|readonly|ask]');
  });

  test('switches the model only when it resolves', async () => {
    const replacement = createMockProvider([]);
    const h = await harness((id) =>
      id === 'openrouter/good'
        ? { ok: true, provider: replacement, source: 'discovery', warnings: ['note'] }
        : { ok: false, error: 'nope' },
    );
    await run(h, '/model openrouter/bad');
    expect(h.agent.provider).not.toBe(replacement);
    await run(h, '/model openrouter/good');
    expect(h.agent.provider).toBe(replacement);
    expect(h.notices.map((n) => n.level)).toEqual(['error', 'warning', 'info']);
  });

  test('clear discards the conversation and the screen', async () => {
    const h = await harness();
    h.agent.conversation.appendUser('hello');
    await run(h, '/clear');
    expect(h.agent.conversation.length).toBe(0);
    expect(h.cleared).toBe(1);
  });

  test('unknown commands are reported', async () => {
    const h = await harness();
    await run(h, '/frobnicate');
    expect(h.notices[0]?.text).toContain('Unknown command /frobnicate');
  });

  test('compact delegates to the caller', async () => {
    const h = await harness();
    await run(h, '/compact focus on the parser');
    expect(h.compacted).toBe(1);
  });

  test('exit and stats delegate to the caller', async () => {
    const h = await harness();
    await run(h, '/stats');
    await run(h, '/exit');
    expect(h.notices[0]?.text).toBe('stats text');
    expect(h.exited).toBe(1);
  });
});

describe('/mcp', () => {
  test('lists each server with its state and tools, as they are when it runs', async () => {
    const h = await harness();
    let failure: string | null = null;
    h.ctx.mcp = () => [
      {
        name: 'records',
        location: 'https://records.example.com',
        failure,
        tools: [
          { name: 'mcp__records__lookup', effect: 'read' },
          { name: 'mcp__records__update', effect: 'write' },
        ],
      },
    ];
    await run(h, '/mcp');
    failure = 'the server answered HTTP 500:\n  other (https://x): available\n';
    await run(h, '/permission readonly');
    await run(h, '/mcp');
    await run(h, '/permission ask');
    await run(h, '/mcp');
    expect(h.notices[4]?.text).toContain('    mcp__records__update (write, asks for approval)');
    expect(h.notices[4]?.text).toContain('    mcp__records__lookup (read)\n');
    expect(h.notices[0]?.text).toBe(
      [
        'MCP servers:',
        '  records (https://records.example.com): available',
        '    mcp__records__lookup (read)',
        '    mcp__records__update (write)',
      ].join('\n'),
    );
    expect(h.notices[2]?.text).toBe(
      [
        'MCP servers:',
        '  records (https://records.example.com): unavailable: the server answered HTTP 500: other (https://x): available',
        '    mcp__records__lookup (read)',
        '    mcp__records__update (write, not offered in readonly mode)',
      ].join('\n'),
    );
  });

  test('in a sandbox, marks the tools other than read ones as not offered', async () => {
    const h = await harness();
    // The agent of a sandboxed session, as /mcp reads it.
    h.ctx.agent = Object.create(h.agent, {
      sandbox: { value: { profile: 'inspect', root: '/tmp' } },
    }) as Agent;
    h.ctx.mcp = () => [
      {
        name: 'records',
        location: 'https://records.example.com',
        failure: null,
        tools: [
          { name: 'mcp__records__lookup', effect: 'read' },
          { name: 'mcp__records__update', effect: 'write' },
        ],
      },
    ];
    await run(h, '/mcp');
    expect(h.notices[0]?.text).toContain(
      '    mcp__records__lookup (read)\n    mcp__records__update (write, not offered in a sandbox)',
    );
  });

  test('says how to add servers to a session without them, and refuses an argument', async () => {
    const h = await harness();
    await run(h, '/mcp');
    await run(h, '/mcp reload');
    expect(h.notices).toEqual([
      {
        level: 'info',
        text: 'This session has no MCP servers; start nullrivet with --mcp <file>.',
      },
      { level: 'error', text: "Unknown argument 'reload'; use /mcp." },
    ]);
  });
});

describe('/apply', () => {
  test('reads the AGENTS.md files again once an application changed them', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-slash-apply-')));
    try {
      writeFileSync(join(dir, 'AGENTS.md'), 'old rules');
      const h = await harness(undefined, dir, new InstructionsLoader());
      expect(h.agent.instructions().map((file) => file.content)).toEqual(['old rules']);
      // A workspace whose application writes AGENTS.md, as the ChangeSet would.
      h.ctx.workspace = {
        root: dir,
        active: true,
        busy: false,
        runningJobs: () => 0,
        preview: () => ({
          entries: [{ path: 'AGENTS.md', change: 'modified', kind: 'file' }],
          shown: new Map(),
          pending: 1,
        }),
        apply: async () => {
          writeFileSync(join(dir, 'AGENTS.md'), 'new rules');
          return {
            report: { applied: ['AGENTS.md'], notApplied: [], stopped: null },
            failure: null,
            instructionsChanged: true,
            stopped: null,
            warnings: [],
          };
        },
      } as unknown as WorkspaceSession;
      h.ctx.ask = async (question) => `apply ${/apply ([0-9A-F]{4})/.exec(question)?.[1]}`;
      await run(h, '/apply');
      expect(h.agent.instructions().map((file) => file.content)).toEqual(['new rules']);
      expect(h.notices.map((notice) => notice.text)).toContain(
        'AGENTS.md files of the project may have changed: the instructions were read again.',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/apply and /discard in ask mode', () => {
  test('keep the approvals of the session, whose context they do not change', async () => {
    const h = await harness();
    await run(h, '/permission ask');
    h.agent.approvals.grant('project', {
      tool: { name: 'write_file', effect: 'write', targetPaths: () => [] },
      input: { path: 'a', content: '' },
      targets: ['/tmp/a'],
      marked: new Map(),
      root: '/tmp',
    });
    h.ctx.workspace = {
      root: '/tmp',
      active: true,
      busy: false,
      runningJobs: () => 0,
      failure: () => null,
      preview: () => ({
        entries: [{ path: 'a', change: 'added', kind: 'file' }],
        shown: new Map(),
        pending: 1,
      }),
      apply: async () => ({
        report: { applied: ['a'], notApplied: [], stopped: null },
        failure: null,
        instructionsChanged: false,
        stopped: null,
        warnings: [],
      }),
      discard: async () => ({ warnings: [], stopped: null }),
    } as unknown as WorkspaceSession;
    h.ctx.ask = async (question) => {
      const code = /(apply|discard) ([0-9A-F]{4})/.exec(question);
      return code === null ? null : `${code[1]} ${code[2]}`;
    };
    await run(h, '/apply');
    await run(h, '/discard');
    expect(h.notices.map((notice) => notice.text)).toEqual([
      'Execution mode set to ask; it applies from the next tool call.',
      'A new sandbox runs on the project as it is now.',
      'The changes were discarded. A new sandbox runs on the project as it is.',
    ]);
    expect(h.agent.approvals.list().map((approval) => approval.scope)).toEqual(['project']);
  });
});

describe('/apply during a task', () => {
  test('reads the AGENTS.md files again once the task ends, not while it runs', async () => {
    const h = await harness();
    let stale = 0;
    // The agent runs a task.
    h.ctx.agent = Object.defineProperty(Object.create(h.agent), 'running', { value: true });
    h.ctx.reloadInstructionsWhenIdle = () => {
      stale += 1;
    };
    h.ctx.workspace = {
      root: '/tmp',
      active: true,
      busy: false,
      runningJobs: () => 0,
      preview: () => ({
        entries: [{ path: 'AGENTS.md', change: 'modified', kind: 'file' }],
        shown: new Map(),
        pending: 1,
      }),
      apply: async () => ({
        report: { applied: ['AGENTS.md'], notApplied: [], stopped: null },
        failure: null,
        instructionsChanged: true,
        stopped: null,
        warnings: [],
      }),
    } as unknown as WorkspaceSession;
    h.ctx.ask = async (question) => `apply ${/apply ([0-9A-F]{4})/.exec(question)?.[1]}`;
    await run(h, '/apply');
    expect(stale).toBe(1);
    expect(h.notices.map((notice) => notice.text)).toContain(
      'AGENTS.md files of the project may have changed: the instructions are read again once the task ends.',
    );
  });
});

describe('/session', () => {
  const sessionDir = (): string => mkdtempSync(join(tmpdir(), 'nullrivet-slash-session-'));

  test('shows that nothing is attached, then saves to a new file relative to the session directory', async () => {
    const dir = sessionDir();
    try {
      const h = await harness(undefined, dir);
      await run(h, '/session');
      expect(h.notices.at(-1)?.text).toContain('No session file is attached');
      h.agent.conversation.appendUser('keep this');
      await run(h, '/session saved.json');
      expect(readFileSync(join(dir, 'saved.json'), 'utf8')).toContain('keep this');
      expect(h.notices.at(-1)?.text).toBe(`Saving this session to ${join(dir, 'saved.json')}.`);
      await run(h, '/session');
      expect(h.notices.at(-1)?.text).toContain(`Session file: ${join(dir, 'saved.json')}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Both profiles mount the project as the lower layer of an overlay.
  for (const profile of ['workspace', 'security'] as const) {
    test(`in the ${profile} sandbox, refuses a file in the project, under its overlay`, async () => {
      const dir = realpathSync(sessionDir());
      try {
        const h = await harness(undefined, dir);
        h.ctx.overlay = { root: dir, profile };
        await run(h, '/session saved.json');
        expect(existsSync(join(dir, 'saved.json'))).toBe(false);
        expect(h.notices.at(-1)).toEqual({
          level: 'error',
          text: `the session file ${join(dir, 'saved.json')} is in the project, which the ${profile} sandbox does not change while it runs; save it outside the project`,
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test('switching files forks the session, and an existing session is never overwritten', async () => {
    const dir = sessionDir();
    try {
      const h = await harness(undefined, dir);
      h.agent.conversation.appendUser('first part');
      await run(h, '/session a.json');
      await run(h, '/session b.json');
      expect(h.notices.at(-1)?.text).toContain('a.json keeps the conversation as it was until now');
      const before = readFileSync(join(dir, 'a.json'), 'utf8');
      await run(h, '/session a.json');
      expect(h.notices.at(-1)).toMatchObject({ level: 'error' });
      expect(h.notices.at(-1)?.text).toContain('already holds a session');
      expect(readFileSync(join(dir, 'a.json'), 'utf8')).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('off stops saving and keeps the file', async () => {
    const dir = sessionDir();
    try {
      const h = await harness(undefined, dir);
      await run(h, '/session s.json');
      await run(h, '/session off');
      expect(h.agent.checkpoint).toBeNull();
      expect(h.notices.at(-1)?.text).toContain('No longer saving to');
      expect(existsSync(join(dir, 's.json'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('/clear keeps the saved conversation in its file and stops saving', async () => {
    const dir = sessionDir();
    try {
      const h = await harness(undefined, dir);
      h.agent.conversation.appendUser('worth keeping');
      await run(h, '/session s.json');
      await run(h, '/clear');
      expect(h.agent.checkpoint).toBeNull();
      expect(h.notices.at(-1)?.text).toContain('keeps the previous conversation');
      expect(readFileSync(join(dir, 's.json'), 'utf8')).toContain('worth keeping');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a change of effort is saved to the session file', async () => {
    const dir = sessionDir();
    try {
      const h = await harness(undefined, dir);
      await run(h, '/session s.json');
      await run(h, '/effort high');
      expect(JSON.parse(readFileSync(join(dir, 's.json'), 'utf8')).effort).toBe('high');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/approvals', () => {
  const bash = { name: 'bash', effect: 'exec' as const };
  const edit = { name: 'edit_file', effect: 'write' as const, targetPaths: () => [] };

  const grantSome = (agent: Agent): void => {
    agent.approvals.grant('call', {
      tool: bash,
      input: { command: 'npm test\u202E\nnpm run lint' },
      targets: [],
      marked: new Map(),
      root: '/tmp',
    });
    agent.approvals.grant('file', {
      tool: edit,
      input: { path: 'a.ts', edits: [] },
      targets: ['/tmp/a.ts'],
      marked: new Map(),
      root: '/tmp',
    });
    agent.approvals.grant('project', {
      tool: edit,
      input: { path: 'b.ts', edits: [] },
      targets: ['/tmp/b.ts'],
      marked: new Map(),
      root: '/tmp',
    });
  };

  test('lists what each approval covers, with hidden characters and line feeds shown', async () => {
    const h = await harness();
    await run(h, '/approvals');
    grantSome(h.agent);
    await run(h, '/permission ask');
    await run(h, '/approvals');
    expect(h.notices[0]).toEqual({ level: 'info', text: 'No approval is kept for this session.' });
    expect(h.notices[2]?.text).toBe(
      [
        'Approvals kept for this session:',
        '  1. bash of the command npm test<U+202E><U+000A>npm run lint (0 uses)',
        '  2. Edits and overwrites of /tmp/a.ts (0 uses)',
        '  3. File changes in /tmp (0 uses)',
      ].join('\n'),
    );
  });

  test('says the approvals apply in ask mode only, outside it', async () => {
    const h = await harness();
    grantSome(h.agent);
    await run(h, '/approvals');
    expect(h.notices[0]?.text).toEndWith('They apply in ask mode only, not in auto mode.');
  });

  test('revokes one approval or all of them', async () => {
    const h = await harness();
    grantSome(h.agent);
    await run(h, '/approvals revoke 2');
    await run(h, '/approvals revoke 2');
    expect(h.agent.approvals.list().map((a) => a.id)).toEqual([1, 3]);
    await run(h, '/approvals clear');
    await run(h, '/approvals clear');
    await run(h, '/approvals forget');
    expect(h.agent.approvals.list()).toEqual([]);
    expect(h.notices).toEqual([
      { level: 'info', text: 'Revoked approval 2.' },
      { level: 'error', text: 'No approval 2 is kept; /approvals lists them.' },
      { level: 'info', text: 'Revoked 2 approvals.' },
      { level: 'info', text: 'No approval was kept.' },
      {
        level: 'error',
        text: "Unknown arguments 'forget'; use /approvals, /approvals revoke <n> or /approvals clear.",
      },
    ]);
  });
});
