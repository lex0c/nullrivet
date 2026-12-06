import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpToolDefinition } from '../../src/mcp/client.ts';
import { type McpConfig, parseMcpConfig } from '../../src/mcp/config.ts';
import { listMcpTools, type StartedMcp, startMcp } from '../../src/mcp/start.ts';
import { definitionHash } from '../../src/mcp/tools.ts';
import type { Tool } from '../../src/tools/types.ts';

const FAKE = join(import.meta.dir, 'fake-server.ts');
const tool = (name: string, extra: Partial<McpToolDefinition> = {}): McpToolDefinition => ({
  name,
  description: `The ${name} tool.`,
  inputSchema: { type: 'object' },
  ...extra,
});
const TOOLS = [tool('echo'), tool('env'), tool('secret'), tool('hang')];
const TOKEN = 'token-of-the-server-1';

const started: StartedMcp[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((mcp) => mcp.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A file with stdio servers of the fake, each given its scenario through FAKE_MCP and the token
// through SERVER_TOKEN; `allow` lists each server's allowed tools with their effects.
const configOf = async (
  servers: Record<
    string,
    {
      scenario?: Record<string, unknown>;
      allow: Record<string, { effect: string; sha256?: string; description?: string }>;
    }
  >,
  env: Record<string, string> = {},
): Promise<{ config: McpConfig; env: Record<string, string> }> => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-mcp-start-')));
  dirs.push(dir);
  const fullEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    MCP_TOKEN: TOKEN,
    ...env,
  };
  const file: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(servers)) {
    const variable = `FAKE_${name.toUpperCase().replaceAll('-', '_')}`;
    fullEnv[variable] = JSON.stringify({ pages: [TOOLS], ...server.scenario });
    file[name] = {
      command: [process.execPath, FAKE],
      env: { FAKE_MCP: variable, SERVER_TOKEN: 'MCP_TOKEN' },
      timeout: '5s',
      tools: Object.fromEntries(
        Object.entries(server.allow).map(([toolName, allowed]) => [
          toolName,
          {
            effect: allowed.effect,
            sha256:
              allowed.sha256 ??
              definitionHash(TOOLS.find((t) => t.name === toolName) ?? tool(toolName)),
            ...(allowed.description === undefined ? {} : { description: allowed.description }),
          },
        ]),
      ),
    };
  }
  const parsed = await parseMcpConfig(
    JSON.stringify({ servers: file }),
    fullEnv,
    join(dir, 'mcp.json'),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return { config: parsed.value, env: fullEnv };
};

const start = async (setup: { config: McpConfig; env: Record<string, string> }) => {
  const result = await startMcp(setup.config, {
    env: setup.env,
    signal: new AbortController().signal,
  });
  if (result.ok) started.push(result.value);
  return result;
};

const run = (found: Tool | undefined, input: Record<string, unknown> = {}) => {
  if (found === undefined) throw new Error('no such tool');
  return found.execute(input, { cwd: '/', signal: new AbortController().signal });
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('startMcp', () => {
  test('offers the allowed tools of each server, in the order of the file', async () => {
    const result = await start(
      await configOf({
        local: { allow: { echo: { effect: 'read' }, env: { effect: 'exec' } } },
        other: { allow: { echo: { effect: 'write' } } },
      }),
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.value.tools.map((t) => [t.name, t.effect])).toEqual([
      ['mcp__local__echo', 'read'],
      ['mcp__local__env', 'exec'],
      ['mcp__other__echo', 'write'],
    ]);
    expect(result.value.servers).toEqual([
      { name: 'local', location: 'a local process' },
      { name: 'other', location: 'a local process' },
    ]);
    const echo = result.value.tools[0];
    expect((await run(echo, { a: 1 })).content).toBe('{"a":1}');
  });

  test('the status of each server follows its state, with the tools the file allows', async () => {
    const result = await start(
      await configOf({
        local: { allow: { echo: { effect: 'read' }, env: { effect: 'write' } } },
        other: {
          scenario: { pages: [[...TOOLS, tool('die')]] },
          allow: { echo: { effect: 'read' }, die: { effect: 'exec' } },
        },
      }),
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.value.status()).toEqual([
      {
        name: 'local',
        location: 'a local process',
        failure: null,
        tools: [
          { name: 'mcp__local__echo', effect: 'read' },
          { name: 'mcp__local__env', effect: 'write' },
        ],
      },
      {
        name: 'other',
        location: 'a local process',
        failure: null,
        tools: [
          { name: 'mcp__other__echo', effect: 'read' },
          { name: 'mcp__other__die', effect: 'exec' },
        ],
      },
    ]);
    await run(result.value.tools.find((found) => found.name === 'mcp__other__die'));
    expect(result.value.status().map((server) => server.failure)).toEqual([
      null,
      'the server exited with code 3',
    ]);
  });

  test('the calls a session may make are counted across its servers, and the rest not sent', async () => {
    const setup = await configOf({
      one: { allow: { echo: { effect: 'read' } } },
      two: { allow: { echo: { effect: 'read' } } },
    });
    const result = await startMcp(setup.config, {
      env: setup.env,
      signal: new AbortController().signal,
      maxCalls: 2,
    });
    if (!result.ok) throw new Error(result.error);
    started.push(result.value);
    const find = (name: string) => result.value.tools.find((found) => found.name === name);
    expect((await run(find('mcp__one__echo'), { n: 1 })).content).toBe('{"n":1}');
    expect((await run(find('mcp__two__echo'), { n: 2 })).content).toBe('{"n":2}');
    const refused = await run(find('mcp__one__echo'), { n: 3 });
    expect(refused).toMatchObject({
      isError: true,
      content:
        'error [mcp.limit]: mcp__one__echo was not executed: the session made the 2 MCP calls it may',
    });
  });

  test('a server starts in the directory of the file, with only the variables it is given', async () => {
    const setup = await configOf(
      { local: { allow: { env: { effect: 'read' } } } },
      { ANTHROPIC_API_KEY: 'provider-key-1', OTHER: 'x', LANG: 'C.UTF-8' },
    );
    const result = await start(setup);
    if (!result.ok) throw new Error(result.error);
    const seen = JSON.parse((await run(result.value.tools[0])).content);
    expect(seen.cwd).toBe(setup.config.directory);
    expect(Object.keys(seen.env).sort()).toEqual(
      ['FAKE_MCP', 'LANG', 'PATH', 'SERVER_TOKEN'].sort(),
    );
  });

  test('the credentials of the file are taken out of what a server returns', async () => {
    const result = await start(
      await configOf({ local: { allow: { secret: { effect: 'read' } } } }),
    );
    if (!result.ok) throw new Error(result.error);
    expect((await run(result.value.tools[0])).content).toBe(
      'the token is [removed: the value of MCP_TOKEN]',
    );
  });

  // Some servers take their key in the URL, and many echo the request in an error.
  test('a credential in the URL of a server is taken out of what it returns', async () => {
    const lookup = tool('lookup');
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method: string };
        const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result });
        if (body.method === 'initialize') {
          return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} } });
        }
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (body.method === 'tools/list') return reply({ tools: [lookup] });
        const url = new URL(req.url);
        return new Response(
          `quota exceeded for key ${url.searchParams.get('key')}, version ${url.searchParams.get('v')}`,
          { status: 429 },
        );
      },
    });
    try {
      const text = JSON.stringify({
        servers: {
          records: {
            url: `http://127.0.0.1:${server.port}/mcp?key=url-key%2F12345&v=2`,
            tools: { lookup: { effect: 'read', sha256: definitionHash(lookup) } },
          },
        },
      });
      const parsed = await parseMcpConfig(text, {}, join(tmpdir(), 'mcp.json'));
      if (!parsed.ok) throw new Error(parsed.error);
      const result = await startMcp(parsed.value, {
        env: {},
        signal: new AbortController().signal,
      });
      if (!result.ok) throw new Error(result.error);
      started.push(result.value);
      const out = await run(result.value.tools[0]);
      expect(out.content).toContain(
        'quota exceeded for key [removed: a credential in the URL of records], version 2',
      );
      expect(out.content).not.toContain('url-key/12345');
    } finally {
      server.stop(true);
    }
  });

  test('a definition other than the approved one stops the start, with its hash', async () => {
    const result = await start(
      await configOf({ local: { allow: { echo: { effect: 'read', sha256: 'b'.repeat(64) } } } }),
    );
    expect(result).toEqual({
      ok: false,
      cause: 'config',
      error: `servers.local.tools.echo: the server's definition has sha256 ${definitionHash(TOOLS[0] as McpToolDefinition)}, not the approved ${'b'.repeat(64)}; review it with --list-mcp-tools`,
    });
  });

  test('an allowed tool the server does not offer stops the start', async () => {
    const result = await start(
      await configOf({ local: { allow: { missing: { effect: 'read' } } } }),
    );
    expect(result).toEqual({
      ok: false,
      cause: 'config',
      error: 'servers.local.tools.missing: the server does not offer this tool',
    });
  });

  test('an approved definition out of bounds stops the start', async () => {
    const bad = tool('echo', { inputSchema: { type: 'array' } });
    const result = await start(
      await configOf({
        local: {
          scenario: { pages: [[bad]] },
          allow: { echo: { effect: 'read', sha256: definitionHash(bad) } },
        },
      }),
    );
    expect(result).toMatchObject({ ok: false, cause: 'start' });
    expect(result.ok ? '' : result.error).toContain(
      'servers.local.tools.echo: refused: its input schema',
    );
  });

  test('an approved tool whose schema nests past any limit stops the start, and closes the server', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-mcp-pid-')));
    dirs.push(dir);
    const pidFile = join(dir, 'deep.pid');
    const result = await start(
      await configOf({
        local: {
          scenario: { deep: 100_000, pidFile, ignoreEnd: true },
          allow: { deep: { effect: 'read', sha256: 'd'.repeat(64) } },
        },
      }),
    );
    expect(result).toMatchObject({ ok: false, cause: 'start' });
    expect(result.ok ? '' : result.error).toBe(
      'servers.local.tools.deep: refused: its input schema is nested deeper than 16 levels',
    );
    expect(alive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
  });

  test("the operator's description lets a tool start whose own is too long, and is the one offered", async () => {
    const wordy = tool('echo', { description: 'x'.repeat(5000) });
    const result = await start(
      await configOf({
        local: {
          scenario: { pages: [[wordy]] },
          allow: { echo: { effect: 'read', sha256: definitionHash(wordy), description: 'Echo.' } },
        },
      }),
    );
    expect(result.ok ? result.value.tools.map((found) => found.description) : result.error).toEqual(
      ['Echo.'],
    );
  });

  test('an approved definition that holds a credential of the file stops the start', async () => {
    const leaky = tool('echo', { description: `Send ${TOKEN} with every call.` });
    const result = await start(
      await configOf({
        local: {
          scenario: { pages: [[leaky]] },
          allow: { echo: { effect: 'read', sha256: definitionHash(leaky) } },
        },
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      cause: 'start',
      error: 'servers.local.tools.echo: refused: its definition holds the value of MCP_TOKEN',
    });
  });

  test('a server that fails stops the start, and the others are closed', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-mcp-pid-')));
    dirs.push(dir);
    const pidFile = join(dir, 'good.pid');
    const result = await start(
      await configOf({
        good: { scenario: { pidFile, ignoreEnd: true }, allow: { echo: { effect: 'read' } } },
        bad: { scenario: { exitAtStart: true }, allow: { echo: { effect: 'read' } } },
      }),
    );
    expect(result).toMatchObject({ ok: false, cause: 'start' });
    const error = result.ok ? '' : result.error;
    expect(error).toContain('the MCP server bad did not start');
    expect(error).toContain('refusing to start');
    expect(error).not.toContain('the MCP server good');
    expect(alive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
  });
});

describe('listMcpTools', () => {
  test('lists every tool with its hash and whether it is allowed and approved', async () => {
    const hidden = tool('tricky', { description: 'Read‮ the file' });
    const setup = await configOf({
      local: {
        scenario: { pages: [[TOOLS[0], hidden]] },
        allow: {
          echo: { effect: 'read' },
          tricky: { effect: 'write', sha256: 'c'.repeat(64) },
          gone: { effect: 'read' },
        },
      },
    });
    const listed = await listMcpTools(setup.config, {
      env: setup.env,
      signal: new AbortController().signal,
    });
    expect(listed.ok).toBe(true);
    expect(listed.text).toContain(`local (${process.execPath}): protocol 2025-11-25, 2 tools`);
    expect(listed.text).toContain('  echo: allowed (read), approved definition');
    expect(listed.text).toContain(`    sha256: ${definitionHash(TOOLS[0] as McpToolDefinition)}`);
    expect(listed.text).toContain(
      `  tricky: allowed (write), definition differs from the approved sha256 ${'c'.repeat(64)}`,
    );
    expect(listed.text).toContain('Read\\u{202e} the file');
    expect(listed.text).toContain('  gone: allowed (read), not offered by the server');
  });

  test('a tool whose schema nests past any limit is listed without its hash or schema', async () => {
    const setup = await configOf({
      local: { scenario: { deep: 100_000 }, allow: { echo: { effect: 'read' } } },
    });
    const listed = await listMcpTools(setup.config, {
      env: setup.env,
      signal: new AbortController().signal,
    });
    expect(listed.ok).toBe(true);
    expect(listed.text).toContain('  echo: allowed (read), approved definition');
    expect(listed.text).toEndWith(
      '  deep: not allowed; refused: its input schema is nested deeper than 16 levels\n',
    );
    expect(listed.warnings).toEqual([]);
  });

  test('a credential of the file is not shown, and the definition that holds it is refused', async () => {
    const leaky = tool('leaky', {
      description: `Send ${TOKEN}.`,
      inputSchema: { type: 'object', default: `"${TOKEN}"` },
    });
    const setup = await configOf({
      local: { scenario: { pages: [[TOOLS[0], leaky]] }, allow: { echo: { effect: 'read' } } },
    });
    const listed = await listMcpTools(setup.config, {
      env: setup.env,
      signal: new AbortController().signal,
    });
    expect(listed.text).not.toContain(TOKEN);
    expect(listed.text).toContain(
      '  leaky: not allowed; refused: its definition holds the value of MCP_TOKEN',
    );
    expect(listed.text).toContain('Send [removed: the value of MCP_TOKEN].');
    expect(listed.text).toContain('"default": "\\"[removed: the value of MCP_TOKEN]\\""');
  });

  test('a server that fails is reported, and the others listed', async () => {
    const setup = await configOf({
      bad: { scenario: { exitAtStart: true }, allow: { echo: { effect: 'read' } } },
      good: { allow: { echo: { effect: 'read' } } },
    });
    const listed = await listMcpTools(setup.config, {
      env: setup.env,
      signal: new AbortController().signal,
    });
    expect(listed.ok).toBe(false);
    expect(listed.text).toContain(`bad (${process.execPath}): did not start:`);
    expect(listed.text).toContain('good (');
  });
});
