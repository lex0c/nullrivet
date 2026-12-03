import type { McpServerFacts } from '../agent/system-prompt.ts';
import { errorMessage } from '../errors.ts';
import { displayOrigin } from '../providers/http-stream.ts';
import { redactExact, redactValue, type Secret } from '../sandbox/redaction.ts';
import type { Tool, ToolEffect } from '../tools/types.ts';
import {
  type Connection,
  McpClient,
  McpRequestError,
  type McpToolDefinition,
  type McpTransport,
} from './client.ts';
import {
  type McpConfig,
  type McpServerConfig,
  mcpSecrets,
  mcpToolName,
  STDIO_BASE_VARIABLES,
} from './config.ts';
import { HttpTransport } from './http.ts';
import { StdioTransport } from './stdio.ts';
import { createMcpTools, definitionHash, definitionProblem, withinDepth } from './tools.ts';

// Starts the servers of an MCP file for a session: every one, or none. Each is connected, its
// tools listed, and each tool the operator allowed checked against the definition the operator
// approved; anything missing, changed or out of bounds stops the session before it starts, and
// the servers already started are closed.

// How long starting every server may take.
const START_TIMEOUT_MS = 30_000;
// The stderr of a stdio server shown with its failure.
const DIAGNOSTICS_CHARS = 2048;

// A server of the session as /mcp shows it.
export interface McpServerStatus {
  name: string;
  location: string;
  // Why its tools can no longer be called, or null while they can.
  failure: string | null;
  tools: { name: string; effect: ToolEffect }[];
}

export interface StartedMcp {
  tools: Tool[];
  servers: McpServerFacts[];
  status(): McpServerStatus[];
  // Closes every server, and names those whose end could not be confirmed.
  close(): Promise<string[]>;
}

// `config` problems are the operator's to fix in the file; `start` ones are of a server.
export type McpStartResult =
  | { ok: true; value: StartedMcp }
  | { ok: false; error: string; cause: 'config' | 'start' };

// Some servers take their key in the query of their URL; the file refuses one as a user or a
// password. A server can echo the request in an error, which reaches the model as the result, so
// the values of the query are credentials too. Short values are not taken out of results.
const urlCredentials = (server: McpServerConfig): Secret[] =>
  server.transport.kind === 'http'
    ? [...new Set(server.transport.url.searchParams.values())].map((value) => ({
        value,
        what: `a credential in the URL of ${server.name}`,
      }))
    : [];

const secretsOf = (config: McpConfig): Secret[] => [
  ...mcpSecrets(config).map(({ variable, value }) => ({ value, what: `the value of ${variable}` })),
  ...config.servers.flatMap(urlCredentials),
];

export const serverLocation = (server: McpServerConfig): string =>
  server.transport.kind === 'http' ? displayOrigin(server.transport.url.href) : 'a local process';

const transportOf = (
  server: McpServerConfig,
  config: McpConfig,
  env: Readonly<Record<string, string | undefined>>,
  secrets: readonly Secret[],
): McpTransport => {
  if (server.transport.kind === 'http') {
    return new HttpTransport({
      url: server.transport.url,
      secrets,
      ...(server.transport.token === undefined ? {} : { token: server.transport.token.value }),
    });
  }
  // Built from nothing: no key of a provider and no credential of another server reaches it.
  const base: Record<string, string> = {};
  for (const name of STDIO_BASE_VARIABLES) {
    const value = env[name];
    if (value !== undefined) base[name] = value;
  }
  for (const variable of server.transport.env) base[variable.name] = variable.source.value;
  return StdioTransport.start({
    command: server.transport.command,
    cwd: config.directory,
    env: base,
  });
};

// The approved tools a server lists, or the first problem with them.
const approvedProblem = (
  server: McpServerConfig,
  tools: readonly McpToolDefinition[],
  secrets: readonly Secret[],
): { problem: string; cause: 'config' | 'start' } | null => {
  const listed = new Map(tools.map((tool) => [tool.name, tool]));
  for (const allowed of server.tools) {
    const at = `servers.${server.name}.tools.${allowed.name}`;
    const definition = listed.get(allowed.name);
    if (definition === undefined) {
      return { problem: `${at}: the server does not offer this tool`, cause: 'config' };
    }
    const problem = definitionProblem(definition, {
      descriptionReplaced: allowed.description !== undefined,
      secrets,
    });
    if (problem !== null) return { problem: `${at}: refused: ${problem}`, cause: 'start' };
    const hash = definitionHash(definition);
    if (hash !== allowed.sha256) {
      return {
        problem: `${at}: the server's definition has sha256 ${hash}, not the approved ${allowed.sha256}; review it with --list-mcp-tools`,
        cause: 'config',
      };
    }
  }
  return null;
};

interface Connected {
  server: McpServerConfig;
  // Null when its transport could not even be made.
  client: McpClient | null;
  connection: Connection | null;
  error: string | null;
}

// Connects each server, all at once, within START_TIMEOUT_MS and the signal. A session keeps only
// the definitions of the tools the file allows; `listing` keeps every one, to show them.
const connectAll = async (
  config: McpConfig,
  env: Readonly<Record<string, string | undefined>>,
  signal: AbortSignal,
  secrets: readonly Secret[],
  listing: boolean,
): Promise<Connected[]> => {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(START_TIMEOUT_MS)]);
  return Promise.all(
    config.servers.map(async (server): Promise<Connected> => {
      let client: McpClient;
      try {
        const allowed = new Set(server.tools.map((tool) => tool.name));
        client = new McpClient(server.name, transportOf(server, config, env, secrets), {
          connectTimeoutMs: START_TIMEOUT_MS,
          secrets,
          verify: (tools) => approvedProblem(server, tools, secrets)?.problem ?? null,
          ...(listing ? {} : { keep: (name: string) => allowed.has(name) }),
        });
      } catch (error) {
        const text = redactExact(errorMessage(error), secrets);
        return { server, client: null, connection: null, error: text };
      }
      try {
        return { server, client, connection: await client.connect(deadline), error: null };
      } catch (error) {
        const reason =
          error instanceof McpRequestError &&
          (error.failure === 'cancelled' || error.failure === 'not_sent') &&
          !signal.aborted
            ? `no answer within ${START_TIMEOUT_MS / 1000} s`
            : errorMessage(error);
        const lost = client.failure();
        const diagnostics = client.diagnostics();
        const detail = [
          lost !== null && lost !== reason ? lost : null,
          // Taken out of the credentials before it is cut, which would leave a value in two.
          diagnostics === ''
            ? null
            : `its stderr: ${redactExact(diagnostics, secrets).slice(-DIAGNOSTICS_CHARS)}`,
        ].filter((part) => part !== null);
        const text = redactExact([reason, ...detail].join('; '), secrets);
        return { server, client, connection: null, error: text };
      }
    }),
  );
};

// Closes every server; what is returned names those whose end could not be confirmed.
const closeAll = async (
  connected: readonly Connected[],
  secrets: readonly Secret[],
): Promise<string[]> => {
  const closed = await Promise.allSettled(connected.map(({ client }) => client?.close()));
  return closed.flatMap((outcome, index) =>
    outcome.status === 'fulfilled'
      ? []
      : [
          redactExact(
            `the MCP server ${connected[index]?.server.name}: ${errorMessage(outcome.reason)}`,
            secrets,
          ),
        ],
  );
};

// The session's tools once every server is connected, or why it cannot start.
const startedOf = (
  config: McpConfig,
  connected: readonly Connected[],
  secrets: readonly Secret[],
  signal: AbortSignal,
  maxCalls: number | undefined,
): McpStartResult => {
  const problems: { problem: string; cause: 'config' | 'start' }[] = [];
  for (const { server, connection, error } of connected) {
    if (connection === null) {
      problems.push({
        problem: `the MCP server ${server.name} did not start: ${error}`,
        cause: 'start',
      });
      continue;
    }
    const refused = approvedProblem(server, connection.tools, secrets);
    if (refused !== null) problems.push(refused);
  }
  if (problems.length > 0 || signal.aborted) {
    return {
      ok: false,
      error: signal.aborted
        ? 'aborted while the MCP servers started'
        : problems.map(({ problem }) => problem).join('\n'),
      cause: problems.some(({ cause }) => cause === 'start') ? 'start' : 'config',
    };
  }
  if (maxCalls !== undefined && (!Number.isSafeInteger(maxCalls) || maxCalls < 1)) {
    throw new Error(`maxCalls must be a positive integer, got ${maxCalls}`);
  }
  const calls = maxCalls === undefined ? undefined : { max: maxCalls, remaining: maxCalls };
  const tools = connected.flatMap(({ server, client, connection }) =>
    client === null
      ? []
      : createMcpTools({
          server,
          client,
          definitions: new Map((connection?.tools ?? []).map((tool) => [tool.name, tool])),
          secrets,
          ...(calls === undefined ? {} : { calls }),
        }),
  );
  return {
    ok: true,
    value: {
      tools,
      servers: config.servers.map((server) => ({
        name: server.name,
        location: serverLocation(server),
      })),
      status: () =>
        connected.map(({ server, client }) => {
          const failure = client?.failure() ?? null;
          return {
            name: server.name,
            location: serverLocation(server),
            failure: failure === null ? null : redactExact(failure, secrets),
            tools: server.tools.map((tool) => ({
              name: mcpToolName(server.name, tool.name),
              effect: tool.effect,
            })),
          };
        }),
      close: () => closeAll(connected, secrets),
    },
  };
};

// `maxCalls`: the MCP calls the session may make, every server's together.
export const startMcp = async (
  config: McpConfig,
  options: {
    env: Readonly<Record<string, string | undefined>>;
    signal: AbortSignal;
    maxCalls?: number;
  },
): Promise<McpStartResult> => {
  const secrets = secretsOf(config);
  const connected = await connectAll(config, options.env, options.signal, secrets, false);
  let started: McpStartResult;
  try {
    started = startedOf(config, connected, secrets, options.signal, options.maxCalls);
  } catch (error) {
    // Whatever fails, no server outlives a session that did not start.
    await closeAll(connected, secrets);
    throw error;
  }
  if (started.ok) return started;
  const unclosed = await closeAll(connected, secrets);
  return unclosed.length === 0
    ? started
    : { ...started, error: [started.error, ...unclosed].join('\n') };
};

// Every character a terminal would not show as itself, written as an escape, so that a definition
// reviewed here reads as the model will read it.
const visible = (text: string): string =>
  text.replace(
    /[^\P{Cc}\t\n]|[\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
  );

const indent = (text: string, prefix: string): string =>
  text
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');

// The tools of each server of the file, allowed or not, with the hash of each definition, for the
// operator to review and approve (--list-mcp-tools). Every server is listed even when another
// fails; `ok` is false when one did. `warnings` name the servers whose end could not be confirmed.
// What a server sent is shown with the credentials of the file taken out, as everything else of
// a server the operator is shown; a definition that holds one is marked refused.
export const listMcpTools = async (
  config: McpConfig,
  options: { env: Readonly<Record<string, string | undefined>>; signal: AbortSignal },
): Promise<{ ok: boolean; text: string; warnings: string[] }> => {
  const secrets = secretsOf(config);
  const connected = await connectAll(config, options.env, options.signal, secrets, true);
  const warnings = await closeAll(connected, secrets);
  const shown = (text: string): string => visible(redactExact(text, secrets));
  const sections: string[] = [];
  let ok = true;
  for (const { server, connection, error } of connected) {
    const where =
      server.transport.kind === 'http' ? serverLocation(server) : server.transport.command[0];
    if (connection === null) {
      ok = false;
      sections.push(`${server.name} (${where}): did not start: ${visible(error ?? '')}`);
      continue;
    }
    const lines = [
      `${server.name} (${where}): protocol ${connection.protocolVersion}, ${connection.tools.length} ${connection.tools.length === 1 ? 'tool' : 'tools'}`,
    ];
    const allowed = new Map(server.tools.map((tool) => [tool.name, tool]));
    for (const definition of connection.tools) {
      const approval = allowed.get(definition.name);
      const problem = definitionProblem(definition, {
        descriptionReplaced: approval?.description !== undefined,
        secrets,
      });
      const refused = problem === null ? '' : `; refused: ${problem}`;
      // A schema nested past the limit cannot be approved, and walking it to hash or show it
      // could overflow the stack.
      if (!withinDepth(definition)) {
        const status = approval === undefined ? 'not allowed' : `allowed (${approval.effect})`;
        lines.push(`  ${shown(definition.name)}: ${status}${refused}`);
        continue;
      }
      const hash = definitionHash(definition);
      const status =
        approval === undefined
          ? 'not allowed'
          : approval.sha256 === hash
            ? `allowed (${approval.effect}), approved definition`
            : `allowed (${approval.effect}), definition differs from the approved sha256 ${approval.sha256}`;
      lines.push(`  ${shown(definition.name)}: ${status}${refused}`);
      lines.push(`    sha256: ${hash}`);
      if (definition.description !== undefined) {
        lines.push(`    description:\n${indent(shown(definition.description), '      ')}`);
      }
      const schema = JSON.stringify(redactValue(definition.inputSchema ?? null, secrets), null, 2);
      lines.push(`    inputSchema:\n${indent(visible(schema), '      ')}`);
    }
    const listed = new Set(connection.tools.map((tool) => tool.name));
    for (const tool of server.tools) {
      if (!listed.has(tool.name))
        lines.push(`  ${tool.name}: allowed (${tool.effect}), not offered by the server`);
    }
    sections.push(lines.join('\n'));
  }
  return { ok, text: `${sections.join('\n\n')}\n`, warnings };
};
