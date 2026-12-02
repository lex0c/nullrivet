import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpToolDefinition } from '../../src/mcp/client.ts';
import { definitionHash } from '../../src/mcp/tools.ts';
import { remoteMcpFile, startRemoteMcp } from '../helpers/mcp-http.ts';
import { sandboxTestsRun } from '../helpers/sandbox.ts';
import {
  type ChatRequest,
  cliCommand,
  cliEnv,
  type FakeOllama,
  processGone,
  processRunning,
  startCli,
  startFakeOllama,
  toolMessages,
} from './harness.ts';

// The CLI with an MCP file whose server is the stdio fake: the servers start before the model is
// asked anything, their tools reach the model, a call reaches the server, and nothing of the
// server or its token outlives or leaks out of the session.

const FAKE = join(import.meta.dir, '../mcp/fake-server.ts');
const TOOLS: McpToolDefinition[] = [
  { name: 'echo', description: 'Echo the arguments.', inputSchema: { type: 'object' } },
  { name: 'hang', description: 'Never answer.', inputSchema: { type: 'object' } },
];
const TOKEN = 'mcp-token-of-the-e2e';

let server: FakeOllama;
const dirs: string[] = [];

beforeAll(() => {
  server = startFakeOllama();
});

afterAll(() => {
  server.stop();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-e2e-mcp-')));
  dirs.push(dir);
  return dir;
};

// An MCP file allowing the fake's tools, and a word on the server's command line that finds it.
const mcpFile = (
  hashes: Partial<Record<string, string>> = {},
): { path: string; marker: string } => {
  const dir = tempDir();
  const marker = `mcp-e2e-${Math.random().toString(36).slice(2)}`;
  const path = join(dir, 'mcp.json');
  writeFileSync(
    path,
    JSON.stringify({
      servers: {
        fake: {
          command: [process.execPath, FAKE, marker],
          env: { FAKE_MCP: 'MCP_SCENARIO', SERVER_TOKEN: 'MCP_TOKEN' },
          tools: Object.fromEntries(
            TOOLS.map((tool) => [
              tool.name,
              { effect: 'read', sha256: hashes[tool.name] ?? definitionHash(tool) },
            ]),
          ),
        },
      },
    }),
  );
  chmodSync(path, 0o600);
  return { path, marker };
};

const env = () =>
  cliEnv(server, { MCP_SCENARIO: JSON.stringify({ pages: [TOOLS] }), MCP_TOKEN: TOKEN });

const toolsThenText = (calls: { name: string; args: Record<string, unknown> }[]) => {
  return (request: ChatRequest) =>
    toolMessages(request).length === 0 ? { toolCalls: calls } : { text: 'done' };
};

describe('a session with MCP servers', () => {
  test('offers the tools, names the servers, and a call reaches the server', async () => {
    const file = mcpFile();
    server.handle(toolsThenText([{ name: 'mcp__fake__echo', args: { text: 'hi' } }]));
    const cli = startCli(['--mcp', file.path, 'use the server'], { env: env(), cwd: tempDir() });
    const { code, stderr } = await cli.finished;
    expect(stderr).toBe('');
    expect(code).toBe(0);
    const first = server.requests[0];
    expect(first?.tools?.map((tool) => tool.function.name)).toEqual(
      expect.arrayContaining(['read_file', 'bash', 'mcp__fake__echo', 'mcp__fake__hang']),
    );
    expect(first?.messages[0]?.content).toContain('- fake: a local process');
    expect(toolMessages(server.requests[1])[0]?.content).toBe('{"text":"hi"}');
    expect(cli.events.find((e) => e.type === 'info')).toMatchObject({
      message: 'MCP servers: fake (a local process, 2 tools)',
    });
    expect(cli.events.find((e) => e.type === 'tool:end')).toMatchObject({
      name: 'mcp__fake__echo',
      meta: { mcp: { server: 'fake', tool: 'echo' } },
    });
    expect(await processGone(file.marker)).toBe(true);
  }, 30_000);

  test('a command does not inherit the credential the file names', async () => {
    const file = mcpFile();
    server.handle(toolsThenText([{ name: 'bash', args: { command: 'echo "[$MCP_TOKEN]"' } }]));
    const cli = startCli(['--mcp', file.path, 'look'], { env: env(), cwd: tempDir() });
    expect((await cli.finished).code).toBe(0);
    expect(toolMessages(server.requests[1])[0]?.content).toStartWith('[]');
  }, 30_000);

  test('a definition other than the approved one stops the session before the model is asked', async () => {
    const file = mcpFile({ echo: 'f'.repeat(64) });
    server.handle(() => ({ text: 'never' }));
    const cli = startCli(['--mcp', file.path, 'go'], { env: env(), cwd: tempDir() });
    const { code } = await cli.finished;
    expect(code).toBe(2);
    expect(server.requests).toHaveLength(0);
    expect(cli.events.find((e) => e.type === 'error')).toMatchObject({
      code: 'mcp.config',
      message: expect.stringContaining(
        `servers.fake.tools.echo: the server's definition has sha256 ${definitionHash(TOOLS[0] as McpToolDefinition)}`,
      ),
    });
    expect(await processGone(file.marker)).toBe(true);
  }, 30_000);

  test('an MCP file whose hash is not the one given is refused before any server starts', async () => {
    const file = mcpFile();
    const actual = createHash('sha256').update(readFileSync(file.path, 'utf8')).digest('hex');
    server.handle(() => ({ text: 'done' }));
    const before = server.requests.length;
    const refused = startCli(['--mcp', file.path, '--mcp-sha256', 'f'.repeat(64), 'go'], {
      env: env(),
      cwd: tempDir(),
    });
    expect((await refused.finished).code).toBe(2);
    expect(refused.events.find((e) => e.type === 'error')).toMatchObject({
      code: 'mcp.config',
      message: `the MCP file ${file.path} has sha256 ${actual}, not the expected ${'f'.repeat(64)}`,
    });
    expect(server.requests.length).toBe(before);
    const taken = startCli(['--mcp', file.path, '--mcp-sha256', actual, 'go'], {
      env: env(),
      cwd: tempDir(),
    });
    expect((await taken.finished).code).toBe(0);
  }, 30_000);

  test('an interrupt during a call ends the session and the server', async () => {
    const file = mcpFile();
    server.handle(toolsThenText([{ name: 'mcp__fake__hang', args: {} }]));
    const cli = startCli(['--mcp', file.path, 'wait'], { env: env(), cwd: tempDir() });
    await cli.waitFor((e) => e.type === 'tool:start');
    expect(processRunning(file.marker)).toBe(true);
    cli.child.kill('SIGINT');
    expect((await cli.finished).code).toBe(130);
    expect(await processGone(file.marker)).toBe(true);
  }, 30_000);

  test('an interrupt while the servers are listed exits as aborted, and ends the servers', async () => {
    const file = mcpFile();
    const child = Bun.spawn(cliCommand(['--mcp', file.path, '--list-mcp-tools']), {
      env: {
        PATH: process.env.PATH ?? '',
        MCP_SCENARIO: JSON.stringify({ silent: true }),
        MCP_TOKEN: TOKEN,
      },
      cwd: tempDir(),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const deadline = Date.now() + 10_000;
    while (!processRunning(file.marker) && Date.now() < deadline) await Bun.sleep(20);
    child.kill('SIGINT');
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code).toBe(130);
    expect(stdout).toBe('');
    expect(stderr).toContain('error: aborted while the MCP servers were listed');
    expect(await processGone(file.marker)).toBe(true);
  }, 30_000);

  test('a session of an HTTP server that cannot be ended is reported as a warning', async () => {
    const tool: McpToolDefinition = { name: 'echo', inputSchema: { type: 'object' } };
    const remote = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        if (req.method === 'DELETE') return new Response(null, { status: 500 });
        const body = (await req.json()) as { id?: number; method?: string };
        if (body.id === undefined) return new Response(null, { status: 202 });
        const result =
          body.method === 'initialize'
            ? { protocolVersion: '2025-11-25', capabilities: { tools: {} } }
            : { tools: [tool] };
        return Response.json(
          { jsonrpc: '2.0', id: body.id, result },
          { headers: { 'mcp-session-id': 'session-1' } },
        );
      },
    });
    try {
      const path = join(tempDir(), 'mcp.json');
      writeFileSync(
        path,
        JSON.stringify({
          servers: {
            remote: {
              url: `http://127.0.0.1:${remote.port}/mcp`,
              tools: { echo: { effect: 'read', sha256: definitionHash(tool) } },
            },
          },
        }),
      );
      chmodSync(path, 0o600);
      server.handle(() => ({ text: 'done' }));
      const cli = startCli(['--mcp', path, 'hello'], { env: env(), cwd: tempDir() });
      expect((await cli.finished).code).toBe(0);
      expect(cli.events.find((e) => e.type === 'warning')).toMatchObject({
        message:
          'the MCP server remote: its session may still be open: the server answered HTTP 500',
      });
    } finally {
      remote.stop();
    }
  }, 30_000);

  test('a session continued without its MCP servers says so', async () => {
    const file = mcpFile();
    const work = tempDir();
    const session = join(tempDir(), 'session.json');
    const runs = async (args: string[]) => {
      const cli = startCli([...args, '--session', session, 'go on'], { env: env(), cwd: work });
      expect((await cli.finished).code).toBe(0);
      return cli.events.filter((e) => e.type === 'warning');
    };
    const missing = [
      expect.objectContaining({
        message:
          'this session last ran with the MCP server fake and continues without it; pass --mcp with a file that names it to offer its tools again',
      }),
    ];
    server.handle(toolsThenText([{ name: 'mcp__fake__echo', args: { text: 'hi' } }]));
    expect(await runs(['--mcp', file.path])).toEqual([]);
    server.handle(() => ({ text: 'done' }));
    expect(await runs(['--mcp', file.path])).toEqual([]);
    expect(await runs([])).toEqual(missing);
    // The conversation still holds the call to its tool.
    expect(await runs([])).toEqual(missing);
  }, 30_000);

  test('--list-mcp-tools lists the definitions and their hashes without a model', async () => {
    const file = mcpFile({ hang: 'e'.repeat(64) });
    const child = Bun.spawn(cliCommand(['--mcp', file.path, '--list-mcp-tools']), {
      env: {
        PATH: process.env.PATH ?? '',
        MCP_SCENARIO: JSON.stringify({ pages: [TOOLS] }),
        MCP_TOKEN: TOKEN,
      },
      cwd: tempDir(),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(code).toBe(0);
    expect(stdout).toContain('fake (');
    expect(stdout).toContain('  echo: allowed (read), approved definition');
    expect(stdout).toContain(`    sha256: ${definitionHash(TOOLS[0] as McpToolDefinition)}`);
    expect(stdout).toContain(
      `  hang: allowed (read), definition differs from the approved sha256 ${'e'.repeat(64)}`,
    );
    expect(await processGone(file.marker)).toBe(true);
  }, 30_000);
});

const project = (): { home: string; root: string } => {
  const base = tempDir();
  const home = join(base, 'home');
  const root = join(base, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, '.git'), { recursive: true });
  return { home, root };
};

describe.if(sandboxTestsRun)('an MCP server with --sandbox inspect', () => {
  const tools: McpToolDefinition[] = [
    { name: 'echo', inputSchema: { type: 'object' } },
    { name: 'update', inputSchema: { type: 'object' } },
  ];

  test('is called from outside the sandbox, whose commands neither read its token nor reach it', async () => {
    const remote = startRemoteMcp(tools);
    try {
      const { home, root } = project();
      // The token is decoded when the probe runs: the command itself is in the environment of the
      // shell that runs it, and would otherwise be what the probe finds.
      const probe = [
        `token=$(echo ${Buffer.from(TOKEN).toString('base64')} | base64 -d)`,
        'env | grep -c "$token"',
        'grep -l "$token" /proc/*/environ 2>/dev/null | wc -l',
        `(exec 3<>/dev/tcp/127.0.0.1/${String(remote.port)}) 2>&1 | head -n 1`,
      ].join('; ');
      server.handle(
        toolsThenText([
          { name: 'mcp__remote__echo', args: { text: 'hi' } },
          { name: 'bash', args: { command: probe } },
        ]),
      );
      const before = server.requests.length;
      const cli = startCli(
        [
          '--sandbox',
          'inspect',
          '--mcp',
          remoteMcpFile(tempDir(), remote, tools, ['inspect']),
          'probe',
        ],
        { env: { ...env(), HOME: home }, cwd: root },
      );
      expect((await cli.finished).code).toBe(0);
      const system = String(server.requests[before]?.messages[0]?.content);
      expect(system).toContain('# Sandbox: inspect');
      expect(system).toContain(
        'The MCP servers below are the exception, reached from outside the sandbox.',
      );
      expect(cli.events.find((e) => e.type === 'info')).toMatchObject({
        message: `MCP servers: remote (http://127.0.0.1:${remote.port}, 1 of 2 tools). They are reached from this process, outside the sandbox, which offers only their read tools`,
      });
      const offered = (server.requests[before]?.tools ?? []).map((t) => t.function.name);
      expect(offered).toContain('mcp__remote__echo');
      expect(offered).not.toContain('mcp__remote__update');
      const results = toolMessages(server.requests[before + 1]).map((m) => String(m.content));
      expect(results[0]).toBe('{"text":"hi"}');
      const [inEnv, inProc, connection] = (results[1] ?? '').split('\n');
      expect(inEnv).toBe('0');
      expect(inProc).toBe('0');
      expect(connection).toMatch(/refused|unreachable/i);
    } finally {
      remote.stop();
    }
  }, 60_000);

  test('a session continued in the sandbox says which MCP tools it called and why they are not offered', async () => {
    const search: McpToolDefinition = { name: 'search', inputSchema: { type: 'object' } };
    const remote = startRemoteMcp([...tools, search]);
    try {
      const { home, root } = project();
      const session = join(tempDir(), 'session.json');
      const options = { env: { ...env(), HOME: home }, cwd: root };
      // The first run calls echo, read, and update, write.
      server.handle(
        toolsThenText([
          { name: 'mcp__remote__echo', args: {} },
          { name: 'mcp__remote__update', args: {} },
        ]),
      );
      const first = startCli(
        ['--mcp', remoteMcpFile(tempDir(), remote, tools), '--session', session, 'do it'],
        options,
      );
      expect((await first.finished).code).toBe(0);
      // The second, in the sandbox, with a file that drops echo and keeps update.
      const file = remoteMcpFile(
        tempDir(),
        remote,
        [tools[1] as McpToolDefinition, search],
        ['inspect'],
        ['search'],
      );
      server.handle(() => ({ text: 'done' }));
      const again = startCli(
        ['--sandbox', 'inspect', '--mcp', file, '--session', session, 'go on'],
        options,
      );
      expect((await again.finished).code).toBe(0);
      const warnings = again.events
        .filter((e) => e.type === 'warning' && String(e.message).includes('MCP'))
        .map((e) => e.message);
      expect(warnings).toEqual([
        'this session called MCP tools the MCP file no longer allows: mcp__remote__echo',
        'this session called MCP tools the sandbox does not offer, which offers only read tools: mcp__remote__update',
      ]);
    } finally {
      remote.stop();
    }
  }, 60_000);

  test('a server not opted in to the profile, or a stdio one, stops the session before it starts', async () => {
    const remote = startRemoteMcp(tools);
    try {
      const { home, root } = project();
      server.handle(() => ({ text: 'never' }));
      const before = server.requests.length;
      for (const [path, message] of [
        [
          remoteMcpFile(tempDir(), remote, tools, ['workspace']),
          'servers.remote: is not opted in to the inspect sandbox',
        ],
        [
          mcpFile().path,
          'servers.fake: a stdio server runs on this machine, outside the sandbox: it is refused in the inspect sandbox',
        ],
      ] as const) {
        const cli = startCli(['--sandbox', 'inspect', '--mcp', path, 'go'], {
          env: { ...env(), HOME: home },
          cwd: root,
        });
        expect((await cli.finished).code).toBe(2);
        expect(cli.events.find((e) => e.type === 'error')).toMatchObject({
          code: 'mcp.config',
          message: expect.stringContaining(message),
        });
      }
      expect(server.requests.length).toBe(before);
    } finally {
      remote.stop();
    }
  }, 60_000);
});
