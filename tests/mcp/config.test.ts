import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  mcpSandboxProblem,
  mcpSecrets,
  mcpServerOf,
  mcpToolName,
  parseMcpConfig,
  readMcpConfig,
} from '../../src/mcp/config.ts';

const HASH = 'a'.repeat(64);
const PROGRAM = process.execPath;
const ENV = { SERVER_TOKEN: 'token-value-1', DB_URL: 'postgres://ro@db/app' };
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const http = (extra: Record<string, unknown> = {}) => ({
  url: 'https://mcp.example.com/mcp',
  tools: { get_issue: { effect: 'read', sha256: HASH } },
  ...extra,
});

const parse = (value: unknown, env: Record<string, string | undefined> = ENV) =>
  parseMcpConfig(
    typeof value === 'string' ? value : JSON.stringify(value),
    env,
    '/etc/mcp/file.json',
  );

const errorOf = async (
  value: unknown,
  env?: Record<string, string | undefined>,
): Promise<string> => {
  const result = await parse(value, env);
  if (result.ok) throw new Error('the file was accepted');
  return result.error;
};

describe('parseMcpConfig', () => {
  test('reads servers of both transports in the order of the file', async () => {
    const result = await parse({
      servers: {
        github: http({ tokenEnv: 'SERVER_TOKEN', timeout: '30s' }),
        pg: {
          command: [PROGRAM, '--readonly'],
          env: { DATABASE_URL: 'DB_URL' },
          tools: {
            query: { effect: 'read', sha256: HASH },
            drop: { effect: 'write', sha256: HASH, description: 'Drop a table.' },
          },
        },
      },
    });
    if (!result.ok) throw new Error(result.error);
    const [github, pg] = result.value.servers;
    expect(result.value.directory).toBe('/etc/mcp');
    expect(github).toMatchObject({
      name: 'github',
      timeoutMs: 30_000,
      transport: { kind: 'http', token: { variable: 'SERVER_TOKEN', value: 'token-value-1' } },
    });
    expect(pg?.timeoutMs).toBe(60_000);
    expect(pg?.transport).toEqual({
      kind: 'stdio',
      command: [PROGRAM, '--readonly'],
      env: [
        { name: 'DATABASE_URL', source: { variable: 'DB_URL', value: 'postgres://ro@db/app' } },
      ],
    });
    expect(pg?.tools.map((tool) => tool.name)).toEqual(['query', 'drop']);
    expect(pg?.tools[1]).toEqual({
      name: 'drop',
      effect: 'write',
      sha256: HASH,
      description: 'Drop a table.',
    });
    expect(mcpSecrets(result.value).map((secret) => secret.variable)).toEqual([
      'SERVER_TOKEN',
      'DB_URL',
    ]);
  });

  test.each([
    [{}, 'servers: is missing'],
    [{ servers: {}, extra: 1 }, 'the file: unknown field "extra"'],
    [{ servers: {} }, 'servers: must hold 1 to 8 entries'],
    [{ servers: { Bad_Name: http() } }, 'servers.Bad_Name: a server name must be'],
    [{ servers: { a: { tools: {} } } }, 'servers.a: must have either "url"'],
    [{ servers: { a: http({ command: [PROGRAM] }) } }, 'servers.a: must have either "url"'],
    [
      { servers: { a: http({ url: 'http://mcp.example.com/' }) } },
      'servers.a.url: must be an https:// URL',
    ],
    [
      { servers: { a: http({ url: 'https://u:p@mcp.example.com/' }) } },
      'must not hold a user or a password',
    ],
    [{ servers: { a: http({ url: 'https://mcp.example.com/#x' }) } }, 'must not hold a fragment'],
    [{ servers: { a: http({ env: {} }) } }, 'servers.a.env: is given only with "command"'],
    [
      { servers: { a: http({ tokenEnv: 'MISSING' }) } },
      'servers.a.tokenEnv: the variable MISSING is not set',
    ],
    [{ servers: { a: http({ tokenEnv: 'ANTHROPIC_API_KEY' }) } }, 'a variable of nullrivet itself'],
    [{ servers: { a: http({ tokenEnv: 'NULLRIVET_MODEL' }) } }, 'a variable of nullrivet itself'],
    [
      { servers: { a: http({ timeout: '500ms' }) } },
      'servers.a.timeout: must be a duration from 1s to 30m',
    ],
    [
      { servers: { a: http({ timeout: '31m' }) } },
      'servers.a.timeout: must be a duration from 1s to 30m',
    ],
    [{ servers: { a: http({ tools: {} }) } }, 'servers.a.tools: must hold 1 to 32 entries'],
    [
      { servers: { a: http({ tools: { 'get.issue': { effect: 'read', sha256: HASH } } }) } },
      'only letters, digits',
    ],
    [
      { servers: { a: http({ tools: { x: { effect: 'delete', sha256: HASH } } }) } },
      'servers.a.tools.x.effect: must be read, write or exec',
    ],
    [
      { servers: { a: http({ tools: { x: { effect: 'read' } } }) } },
      'servers.a.tools.x.sha256: must be the SHA-256',
    ],
    [
      { servers: { a: http({ tools: { x: { effect: 'read', sha256: HASH.toUpperCase() } } }) } },
      'servers.a.tools.x.sha256',
    ],
    [
      {
        servers: { a: http({ tools: { x: { effect: 'read', sha256: HASH, description: 'a‮b' } } }) },
      },
      'must not hold control or format characters',
    ],
    [
      { servers: { a: { command: ['relative/server'], tools: http().tools } } },
      'servers.a.command[0]: must be an absolute path',
    ],
    [
      { servers: { a: { command: ['/nonexistent/server'], tools: http().tools } } },
      'servers.a.command[0]: cannot be resolved',
    ],
    // This file: a regular file without an execute bit on every platform the tests run on.
    [{ servers: { a: { command: [import.meta.path], tools: http().tools } } }, 'is not executable'],
    [
      { servers: { a: { command: [PROGRAM], tokenEnv: 'SERVER_TOKEN', tools: http().tools } } },
      'servers.a.tokenEnv: is given only with "url"',
    ],
    [
      { servers: { a: { command: [PROGRAM], env: { X: 'PATH' }, tools: http().tools } } },
      'servers.a.env.X: names PATH, which commands must keep and every stdio server is given',
    ],
    [
      { servers: { a: { command: [PROGRAM], sandboxes: ['inspect'], tools: http().tools } } },
      'servers.a.sandboxes: is given only with "url": a stdio server runs on this machine, outside any sandbox',
    ],
    [
      { servers: { a: http({ sandboxes: ['inspect', 'security'] }) } },
      "servers.a.sandboxes[1]: security is refused: the engagement limits the sandbox's network",
    ],
    [
      { servers: { a: http({ sandboxes: ['vm'] }) } },
      'servers.a.sandboxes[0]: must be inspect or workspace',
    ],
    [
      { servers: { a: http({ sandboxes: ['inspect', 'inspect'] }) } },
      'servers.a.sandboxes[1]: inspect is listed twice',
    ],
    [
      { servers: { a: http({ sandboxes: [] }) } },
      'servers.a.sandboxes: must list inspect, workspace or both',
    ],
    // Names every object has: only the environment's own variables are read.
    [
      { servers: { a: { command: [PROGRAM], env: { X: 'toString' }, tools: http().tools } } },
      'servers.a.env.X: the variable toString is not set',
    ],
    [
      { servers: { a: http({ tokenEnv: 'constructor' }) } },
      'servers.a.tokenEnv: the variable constructor is not set',
    ],
    [
      { servers: { a: http({ tokenEnv: 'HOME' }) } },
      'servers.a.tokenEnv: names HOME, which commands must keep and every stdio server is given',
    ],
  ])('refuses %j', async (value, message) => {
    expect(await errorOf(value)).toContain(message);
  });

  test('refuses a tool whose full name providers would not accept', async () => {
    const long = 'x'.repeat(50);
    expect(
      await errorOf({
        servers: {
          'server-name-16ch': http({ tools: { [long]: { effect: 'read', sha256: HASH } } }),
        },
      }),
    ).toContain(`mcp__server-name-16ch__${long} is longer than the 64 characters`);
  });

  test('refuses more than 64 tools in all', async () => {
    const tools = Object.fromEntries(
      Array.from({ length: 32 }, (_, i) => [`t${i}`, { effect: 'read', sha256: HASH }]),
    );
    const servers = Object.fromEntries(['a', 'b', 'c'].map((name) => [name, http({ tools })]));
    expect(await errorOf({ servers })).toBe('servers: allow 96 tools, more than 64 in all');
  });

  test('refuses a key given twice and text that is not JSON', async () => {
    expect(await errorOf('{"servers": {}, "servers": {}}')).toBe(
      'the field "servers" appears twice in one object',
    );
    expect(await errorOf('{servers')).toContain('not JSON');
  });

  test('a credential is never part of an error', async () => {
    const error = await errorOf(
      { servers: { a: http({ tokenEnv: 'SPACED' }) } },
      { SPACED: 'secret with spaces' },
    );
    expect(error).toBe(
      'servers.a.tokenEnv: the variable SPACED must hold printable characters only, without spaces',
    );
  });

  test('a local server over http needs NO_PROXY when a proxy would take it', async () => {
    const local = { servers: { a: http({ url: 'http://127.0.0.1:8080/mcp' }) } };
    expect((await parse(local)).ok).toBe(true);
    expect(await errorOf(local, { HTTP_PROXY: 'http://proxy:3128' })).toBe(
      'servers.a.url: goes through the proxy of HTTP_PROXY in clear; add 127.0.0.1 to NO_PROXY',
    );
    expect(await errorOf(local, { all_proxy: 'http://proxy:3128' })).toContain(
      'of all_proxy in clear',
    );
    expect(
      (await parse(local, { HTTP_PROXY: 'http://proxy:3128', NO_PROXY: '127.0.0.1' })).ok,
    ).toBe(true);
  });
});

describe('readMcpConfig', () => {
  const write = (text: string, mode = 0o600): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nullrivet-mcp-config-')));
    dirs.push(dir);
    const path = join(dir, 'mcp.json');
    writeFileSync(path, text);
    chmodSync(path, mode);
    return path;
  };
  const valid = JSON.stringify({ servers: { a: http() } });

  test('reads a file of the user and names its directory', async () => {
    const path = write(valid);
    const result = await readMcpConfig(path, ENV);
    if (!result.ok) throw new Error(result.error);
    expect(result.value.path).toBe(path);
    expect(result.value.directory).toBe(join(path, '..'));
  });

  test('refuses a file others can write, a link and a directory', async () => {
    const path = write(valid, 0o622);
    expect(await readMcpConfig(path, ENV)).toEqual({
      ok: false,
      error: `the MCP file ${path} can be written by its group or by others`,
    });
    const link = join(path, '..', 'link.json');
    chmodSync(path, 0o600);
    symlinkSync(path, link);
    const linked = await readMcpConfig(link, ENV);
    expect(linked.ok ? '' : linked.error).toContain(`cannot read the MCP file ${link}`);
    const directory = await readMcpConfig(join(path, '..'), ENV);
    expect(directory.ok ? '' : directory.error).toContain('is not a regular file');
  });

  test('refuses stdio servers in a directory others can write, where they would start', async () => {
    const stdio = JSON.stringify({ servers: { a: { command: [PROGRAM], tools: http().tools } } });
    const path = write(stdio);
    const directory = join(path, '..');
    expect((await readMcpConfig(path, ENV)).ok).toBe(true);
    chmodSync(directory, 0o777);
    expect(await readMcpConfig(path, ENV)).toEqual({
      ok: false,
      error: `the MCP file ${path}: its directory ${directory}, where its stdio servers start, can be written by its group or by others`,
    });
    // HTTP servers alone start no program there.
    writeFileSync(path, valid);
    expect((await readMcpConfig(path, ENV)).ok).toBe(true);
  });

  test('names the file in the error of its content', async () => {
    const path = write('{"servers": 1}');
    expect(await readMcpConfig(path, ENV)).toEqual({
      ok: false,
      error: `the MCP file ${path}: servers: must be an object`,
    });
  });
});

describe('mcpServerOf', () => {
  test('reads the server of a name mcpToolName made, and nothing of another name', () => {
    expect(mcpServerOf(mcpToolName('records', 'get_issue'))).toBe('records');
    expect(mcpServerOf(mcpToolName('a-1', 'x__y'))).toBe('a-1');
    for (const name of ['read_file', 'mcp__Records__x', 'mcp__records__', 'mcp_records__x']) {
      expect(mcpServerOf(name)).toBeNull();
    }
  });
});

describe('mcpSandboxProblem', () => {
  const parsed = async (servers: Record<string, unknown>) => {
    const result = await parseMcpConfig(JSON.stringify({ servers }), ENV, '/etc/mcp/file.json');
    if (!result.ok) throw new Error(result.error);
    return result.value;
  };

  test('takes the servers opted in to the profile, and nothing else', async () => {
    const both = await parsed({ a: http({ sandboxes: ['inspect', 'workspace'] }) });
    expect(both.servers[0]?.sandboxes).toEqual(['inspect', 'workspace']);
    expect(mcpSandboxProblem(both, 'inspect')).toBeNull();
    expect(mcpSandboxProblem(both, 'workspace')).toBeNull();
    const inspectOnly = await parsed({ a: http({ sandboxes: ['inspect'] }), b: http() });
    expect(mcpSandboxProblem(inspectOnly, 'workspace')).toBe(
      'servers.a: is not opted in to the workspace sandbox; add "workspace" to its "sandboxes" for its tools to be called from a session of that sandbox',
    );
    expect(mcpSandboxProblem(inspectOnly, 'inspect')).toStartWith(
      'servers.b: is not opted in to the inspect sandbox',
    );
    expect((await parsed({ a: http() })).servers[0]?.sandboxes).toEqual([]);
  });

  test('refuses a server with no read tool, which a sandbox would start for nothing', async () => {
    const writing = await parsed({
      a: http({
        sandboxes: ['workspace'],
        tools: { create_issue: { effect: 'write', sha256: HASH } },
      }),
    });
    expect(mcpSandboxProblem(writing, 'workspace')).toBe(
      'servers.a: allows no read tool, and the workspace sandbox offers only read tools',
    );
  });

  test('refuses a stdio server with any sandbox', async () => {
    const local = await parsed({ a: { command: [PROGRAM], tools: http().tools } });
    expect(mcpSandboxProblem(local, 'inspect')).toBe(
      'servers.a: a stdio server runs on this machine, outside the sandbox: it is refused in the inspect sandbox',
    );
  });
});
