import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { access, open, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { errorMessage } from '../errors.ts';
import { isLoopback, plainProxyProblem } from '../http-proxy.ts';
import { repeatedKey } from '../sandbox/engagement.ts';
import { AGENT_SECRET_ENV_KEYS } from '../tools/env.ts';
import type { SandboxProfile } from '../tools/policy.ts';
import type { ToolEffect } from '../tools/types.ts';

// The MCP file of a session (--mcp): which servers the agent may reach, which of their tools it may
// call, with which effect, and the definition of each that the operator approved. JSON, validated
// whole before any server starts: an unknown field, a repeated key or a value out of its range is
// refused, with the item that failed named.

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export interface McpToolConfig {
  name: string;
  effect: ToolEffect;
  // The SHA-256 of the definition the operator approved, in lower-case hex.
  sha256: string;
  // The operator's description, sent to the model instead of the server's.
  description?: string;
}

// A credential read from the environment when the file is loaded.
export interface McpSecret {
  variable: string;
  value: string;
}

export type McpTransportConfig =
  | { kind: 'http'; url: URL; token?: McpSecret }
  // `env` maps each variable of the server to the variable of nullrivet its value is read from.
  | { kind: 'stdio'; command: string[]; env: { name: string; source: McpSecret }[] };

// The sandbox profiles an HTTP server may be called from, by the operator's choice. A sandbox
// keeps its commands from the network; its session reaches a server it opted in from this process,
// outside the sandbox.
export type McpSandbox = Exclude<SandboxProfile, 'security'>;

export interface McpServerConfig {
  name: string;
  transport: McpTransportConfig;
  timeoutMs: number;
  tools: McpToolConfig[];
  sandboxes: McpSandbox[];
}

export interface McpConfig {
  // The file's real path, and its directory, where stdio servers start.
  path: string;
  directory: string;
  servers: McpServerConfig[];
  // The SHA-256 of its text, which a file read again must still have to be the one validated.
  sha256: string;
}

const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_SERVERS = 8;
const MAX_TOOLS_PER_SERVER = 32;
export const MAX_TOOLS = 64;
const MAX_DESCRIPTION_CHARS = 4096;
const MAX_ARGUMENTS = 64;
const MAX_ARGUMENT_CHARS = 4096;
const MAX_URL_CHARS = 2048;
const MAX_ENV_VARIABLES = 64;
export const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 30 * 60_000;

// An underscore would make the parts of a tool's name ambiguous: `mcp__<server>__<tool>`.
export const SERVER_NAME = /^[a-z][a-z0-9-]{0,15}$/;
// The characters every provider accepts in a tool's name.
const TOOL_NAME = /^[A-Za-z0-9_-]+$/;
// The limit of a tool's name common to the providers.
export const MAX_TOOL_NAME_CHARS = 64;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
// A credential sent in an HTTP header: printable, without spaces.
const CREDENTIAL = /^[\x21-\x7e]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
// Words of the operator: tabs and line breaks, and no other control or format character.
const NOT_TEXT = /[^\P{Cc}\t\n]|[\p{Cf}\p{Zl}\p{Zp}]/u;
const EFFECTS: readonly ToolEffect[] = ['read', 'write', 'exec'];

// What every stdio server's environment holds from nullrivet's, before the variables of its `env`.
export const STDIO_BASE_VARIABLES: readonly string[] = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
];

export const mcpToolName = (server: string, tool: string): string => `mcp__${server}__${tool}`;

// The server of a tool named by mcpToolName, or null for any other name. A server name holds no
// "_", so the first "__" after the prefix ends it.
export const mcpServerOf = (toolName: string): string | null =>
  /^mcp__([a-z][a-z0-9-]{0,15})__./.exec(toolName)?.[1] ?? null;

class Invalid extends Error {}

const fail = (at: string, problem: string): never => {
  throw new Invalid(`${at}: ${problem}`);
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const object = (value: unknown, at: string, known: readonly string[]): Record<string, unknown> => {
  if (!isObject(value)) return fail(at, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) fail(at, `unknown field "${key}"`);
  }
  return value;
};

// An object whose keys are names chosen by the operator.
const entries = (value: unknown, at: string, min: number, max: number): [string, unknown][] => {
  if (!isObject(value)) return fail(at, 'must be an object');
  const list = Object.entries(value);
  if (list.length < min || list.length > max) fail(at, `must hold ${min} to ${max} entries`);
  return list;
};

const DURATION_UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000 };

const duration = (value: unknown, at: string): number => {
  const match = typeof value === 'string' ? /^(\d+)([smh]?)$/.exec(value) : null;
  const ms =
    match === null ? Number.NaN : Number(match[1]) * (DURATION_UNITS[match[2] || 's'] ?? 0);
  if (!Number.isSafeInteger(ms) || ms < MIN_TIMEOUT_MS || ms > MAX_TIMEOUT_MS) {
    return fail(at, 'must be a duration from 1s to 30m, such as "30s" or "2m"');
  }
  return ms;
};

// A server's URL. Its requests carry the tool calls and the server's token, so it is HTTPS, or HTTP
// to this host only. A user or a password in it would be a credential in the file: it belongs in
// the variable of tokenEnv.
const serverUrl = (
  value: unknown,
  at: string,
  env: Readonly<Record<string, string | undefined>>,
): URL => {
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS)
    return fail(at, `must be a URL of at most ${MAX_URL_CHARS} characters`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail(at, 'must be a URL');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    fail(at, 'must be an https:// URL, or an http:// one of this host');
  }
  if (url.username !== '' || url.password !== '') {
    fail(at, 'must not hold a user or a password: a token goes in the variable of tokenEnv');
  }
  // The proxy would take the request, its token with it, in clear.
  const proxy = plainProxyProblem(url, env);
  if (proxy !== null) fail(at, proxy);
  if (url.hash !== '') fail(at, 'must not hold a fragment');
  return url;
};

// The variable a credential is read from, read now: one not set is an error of the file, so that no
// server starts without what it was given. The keys of the model providers never go to a server.
// The value is never part of an error.
const secret = (
  name: unknown,
  at: string,
  env: Readonly<Record<string, string | undefined>>,
  pattern: RegExp | null,
): McpSecret => {
  const variable =
    typeof name === 'string' && VARIABLE.test(name)
      ? name
      : fail(at, 'must be the name of an environment variable');
  if (AGENT_SECRET_ENV_KEYS.has(variable) || variable.startsWith('NULLRIVET_')) {
    fail(
      at,
      `names ${variable}, a variable of nullrivet itself; name a variable of the server's own`,
    );
  }
  // A credential is removed from what commands inherit, which a variable such as PATH must not be;
  // every stdio server gets those anyway.
  if (STDIO_BASE_VARIABLES.includes(variable)) {
    fail(
      at,
      `names ${variable}, which commands must keep and every stdio server is given; name a variable of the server's own`,
    );
  }
  // Only a variable of the environment itself: a name such as toString would otherwise read what
  // every object inherits.
  const value = Object.hasOwn(env, variable) ? env[variable] : undefined;
  if (typeof value !== 'string' || value === '') {
    return fail(at, `the variable ${variable} is not set`);
  }
  if (pattern !== null && !pattern.test(value)) {
    fail(at, `the variable ${variable} must hold printable characters only, without spaces`);
  }
  if (value.includes('\0')) fail(at, `the variable ${variable} holds a NUL character`);
  return { variable, value };
};

// The program of a stdio server: an absolute path, run without a shell or a search of PATH, so what
// runs is what the operator named.
const program = (value: unknown, at: string): string[] => {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ARGUMENTS) {
    return fail(at, `must list 1 to ${MAX_ARGUMENTS} strings: the program, then its arguments`);
  }
  value.forEach((item, index) => {
    if (typeof item !== 'string' || item.length > MAX_ARGUMENT_CHARS || item.includes('\0')) {
      fail(`${at}[${index}]`, `must be a text of at most ${MAX_ARGUMENT_CHARS} characters`);
    }
  });
  const [file] = value as string[];
  if (file === undefined || !isAbsolute(file)) {
    return fail(`${at}[0]`, 'must be an absolute path: nullrivet does not search PATH');
  }
  return value as string[];
};

// Why the program of a stdio server cannot be run, or null. Read without holding the thread: the
// daemon reads the file again before each session, and a mount that stopped answering would
// otherwise stop the daemon with it.
const programProblem = async (file: string, at: string): Promise<string | null> => {
  let real: string;
  try {
    real = await realpath(file);
  } catch (error) {
    return `${at}: cannot be resolved: ${errorMessage(error)}`;
  }
  if (!(await stat(real)).isFile()) return `${at}: is not a regular file: ${real}`;
  try {
    await access(real, constants.X_OK);
  } catch {
    return `${at}: is not executable: ${real}`;
  }
  return null;
};

const toolOf = (value: unknown, name: string, at: string, server: string): McpToolConfig => {
  if (!TOOL_NAME.test(name)) {
    fail(
      at,
      'a tool name must hold only letters, digits, "_" and "-", which every provider accepts',
    );
  }
  if (mcpToolName(server, name).length > MAX_TOOL_NAME_CHARS) {
    fail(
      at,
      `${mcpToolName(server, name)} is longer than the ${MAX_TOOL_NAME_CHARS} characters providers accept`,
    );
  }
  const tool = object(value, at, ['effect', 'sha256', 'description']);
  const effect = EFFECTS.includes(tool.effect as ToolEffect)
    ? (tool.effect as ToolEffect)
    : fail(`${at}.effect`, 'must be read, write or exec');
  if (typeof tool.sha256 !== 'string' || !SHA256.test(tool.sha256)) {
    fail(
      `${at}.sha256`,
      'must be the SHA-256 of the approved definition, 64 lower-case hexadecimal characters; --list-mcp-tools shows it',
    );
  }
  const config: McpToolConfig = { name, effect, sha256: tool.sha256 as string };
  if (tool.description !== undefined) {
    const description = tool.description;
    if (typeof description !== 'string' || description.trim() === '') {
      fail(`${at}.description`, 'must be a non-empty text');
    }
    if ((description as string).length > MAX_DESCRIPTION_CHARS) {
      fail(`${at}.description`, `must be at most ${MAX_DESCRIPTION_CHARS} characters`);
    }
    if (NOT_TEXT.test(description as string)) {
      fail(
        `${at}.description`,
        'must not hold control or format characters other than tabs and line breaks',
      );
    }
    config.description = description as string;
  }
  return config;
};

const serverOf = (
  value: unknown,
  name: string,
  at: string,
  env: Readonly<Record<string, string | undefined>>,
): McpServerConfig => {
  if (!SERVER_NAME.test(name)) {
    fail(
      at,
      'a server name must be 1 to 16 lower-case letters, digits or "-", starting with a letter',
    );
  }
  const server = object(value, at, [
    'url',
    'tokenEnv',
    'command',
    'env',
    'timeout',
    'sandboxes',
    'tools',
  ]);
  if ((server.url === undefined) === (server.command === undefined)) {
    fail(at, 'must have either "url" (Streamable HTTP) or "command" (stdio)');
  }
  let transport: McpTransportConfig;
  if (server.url !== undefined) {
    if (server.env !== undefined) fail(`${at}.env`, 'is given only with "command"');
    const url = serverUrl(server.url, `${at}.url`, env);
    transport =
      server.tokenEnv === undefined
        ? { kind: 'http', url }
        : { kind: 'http', url, token: secret(server.tokenEnv, `${at}.tokenEnv`, env, CREDENTIAL) };
  } else {
    if (server.tokenEnv !== undefined) fail(`${at}.tokenEnv`, 'is given only with "url"');
    if (server.sandboxes !== undefined) {
      fail(
        `${at}.sandboxes`,
        'is given only with "url": a stdio server runs on this machine, outside any sandbox',
      );
    }
    const command = program(server.command, `${at}.command`);
    const variables =
      server.env === undefined
        ? []
        : entries(server.env, `${at}.env`, 0, MAX_ENV_VARIABLES).map(([variable, source]) => {
            if (!VARIABLE.test(variable)) {
              fail(`${at}.env.${variable}`, 'must be the name of an environment variable');
            }
            return { name: variable, source: secret(source, `${at}.env.${variable}`, env, null) };
          });
    transport = { kind: 'stdio', command, env: variables };
  }
  const tools = entries(
    server.tools ?? fail(`${at}.tools`, 'is missing'),
    `${at}.tools`,
    1,
    MAX_TOOLS_PER_SERVER,
  ).map(([tool, config]) => toolOf(config, tool, `${at}.tools.${tool}`, name));
  return {
    name,
    transport,
    timeoutMs:
      server.timeout === undefined ? DEFAULT_TIMEOUT_MS : duration(server.timeout, `${at}.timeout`),
    tools,
    sandboxes:
      server.sandboxes === undefined ? [] : sandboxesOf(server.sandboxes, `${at}.sandboxes`),
  };
};

const MCP_SANDBOXES: readonly McpSandbox[] = ['inspect', 'workspace'];

const sandboxesOf = (value: unknown, at: string): McpSandbox[] => {
  if (!Array.isArray(value) || value.length === 0) {
    return fail(at, 'must list inspect, workspace or both');
  }
  return value.map((item, index) => {
    if (item === 'security') {
      fail(
        `${at}[${index}]`,
        "security is refused: the engagement limits the sandbox's network, not what a server does on the agent's behalf",
      );
    }
    if (!MCP_SANDBOXES.includes(item as McpSandbox)) {
      fail(`${at}[${index}]`, 'must be inspect or workspace');
    }
    if (value.indexOf(item) !== index) fail(`${at}[${index}]`, `${item} is listed twice`);
    return item as McpSandbox;
  });
};

// Why the servers of the file cannot be reached from a session of the `profile` sandbox, or null:
// each must have opted in to it and allow a read tool, the only ones a sandbox offers, and a stdio
// server, a program on this machine, never can. A server with nothing to offer would still be
// started and given its token.
export const mcpSandboxProblem = (config: McpConfig, profile: McpSandbox): string | null => {
  for (const server of config.servers) {
    if (server.transport.kind === 'stdio') {
      return `servers.${server.name}: a stdio server runs on this machine, outside the sandbox: it is refused in the ${profile} sandbox`;
    }
    if (!server.sandboxes.includes(profile)) {
      return `servers.${server.name}: is not opted in to the ${profile} sandbox; add "${profile}" to its "sandboxes" for its tools to be called from a session of that sandbox`;
    }
    if (!server.tools.some((tool) => tool.effect === 'read')) {
      return `servers.${server.name}: allows no read tool, and the ${profile} sandbox offers only read tools`;
    }
  }
  return null;
};

// Validates the text of an MCP file; `directory` is where its stdio servers start.
export const parseMcpConfig = async (
  text: string,
  env: Readonly<Record<string, string | undefined>>,
  path: string,
): Promise<Result<McpConfig>> => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not JSON: ${errorMessage(error)}` };
  }
  const repeated = repeatedKey(text);
  if (repeated !== null) {
    return { ok: false, error: `the field "${repeated}" appears twice in one object` };
  }
  try {
    const root = object(value, 'the file', ['servers']);
    const servers = entries(
      root.servers ?? fail('servers', 'is missing'),
      'servers',
      1,
      MAX_SERVERS,
    ).map(([name, server]) => serverOf(server, name, `servers.${name}`, env));
    const total = servers.reduce((sum, server) => sum + server.tools.length, 0);
    if (total > MAX_TOOLS) fail('servers', `allow ${total} tools, more than ${MAX_TOOLS} in all`);
    for (const server of servers) {
      if (server.transport.kind !== 'stdio') continue;
      const problem = await programProblem(
        server.transport.command[0] as string,
        `servers.${server.name}.command[0]`,
      );
      if (problem !== null) return { ok: false, error: problem };
    }
    return {
      ok: true,
      value: {
        path,
        directory: dirname(path),
        servers,
        sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
      },
    };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, error: error.message };
    throw error;
  }
};

// Reads and validates the MCP file at `path`. It decides which programs run and with which
// credentials, so it is opened without following a link and must be a regular file of this user
// that neither its group nor others can write.
// `singleLink`: refuse a file with a second link, which could be inside a directory a sandbox
// shows, as the daemon does for the files it reads.
export const readMcpConfig = async (
  path: string,
  env: Readonly<Record<string, string | undefined>>,
  options: { singleLink?: boolean } = {},
): Promise<Result<McpConfig>> => {
  let text: string;
  let real: string;
  try {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      const refused = !info.isFile()
        ? 'is not a regular file'
        : info.uid !== process.getuid?.()
          ? 'belongs to another user'
          : (info.mode & 0o022) !== 0
            ? 'can be written by its group or by others'
            : options.singleLink === true && info.nlink !== 1
              ? 'has more than one link'
              : info.size > MAX_FILE_BYTES
                ? 'is larger than 1 MiB'
                : null;
      if (refused !== null) return { ok: false, error: `the MCP file ${path} ${refused}` };
      const bytes = await handle.readFile();
      if (bytes.length > MAX_FILE_BYTES) {
        return { ok: false, error: `the MCP file ${path} is larger than 1 MiB` };
      }
      text = bytes.toString('utf8');
      // The stdio servers start in the directory of the path, resolved after the file was opened:
      // it must still name the file read, not one put in its place since.
      real = await realpath(path);
      const named = await stat(real);
      if (named.dev !== info.dev || named.ino !== info.ino) {
        return { ok: false, error: `the MCP file ${path} was replaced while it was read` };
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { ok: false, error: `cannot read the MCP file ${path}: ${errorMessage(error)}` };
  }
  const parsed = await parseMcpConfig(text, env, real);
  if (!parsed.ok) return { ok: false, error: `the MCP file ${path}: ${parsed.error}` };
  if (parsed.value.servers.some((server) => server.transport.kind === 'stdio')) {
    const problem = await startDirectoryProblem(parsed.value.directory);
    if (problem !== null) return { ok: false, error: `the MCP file ${path}: ${problem}` };
  }
  return parsed;
};

// A stdio server starts in the file's directory, and interpreters load code from the directory
// they start in: one another user can write to would let that user run code as this one, with the
// server's credentials.
const startDirectoryProblem = async (directory: string): Promise<string | null> => {
  let info: Stats;
  try {
    info = await stat(directory);
  } catch (error) {
    return `its directory ${directory}, where its stdio servers start, cannot be read: ${errorMessage(error)}`;
  }
  const refused =
    info.uid !== process.getuid?.() && info.uid !== 0
      ? 'belongs to another user'
      : (info.mode & 0o022) !== 0
        ? 'can be written by its group or by others'
        : null;
  return refused === null
    ? null
    : `its directory ${directory}, where its stdio servers start, ${refused}`;
};

// The credentials the file gave, which commands must not inherit and results must not show.
export const mcpSecrets = (config: McpConfig): McpSecret[] =>
  config.servers.flatMap((server) =>
    server.transport.kind === 'http'
      ? server.transport.token === undefined
        ? []
        : [server.transport.token]
      : server.transport.env.map((variable) => variable.source),
  );
