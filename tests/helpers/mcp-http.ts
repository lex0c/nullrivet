import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpToolDefinition } from '../../src/mcp/client.ts';
import { definitionHash } from '../../src/mcp/tools.ts';

// A Streamable HTTP MCP server on this machine, for sessions run end to end: it lists `tools`,
// answers each call with its arguments, and records the name of every tool called and the
// Authorization header it came with.
export interface RemoteMcp {
  port: number;
  called: string[];
  authorizations: (string | null)[];
  stop(): void;
}

export const startRemoteMcp = (tools: McpToolDefinition[]): RemoteMcp => {
  const called: string[] = [];
  const authorizations: (string | null)[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      if (req.method === 'DELETE') return new Response(null, { status: 204 });
      const body = (await req.json()) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: unknown };
      };
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (body.method === 'tools/call') {
        called.push(String(body.params?.name));
        authorizations.push(req.headers.get('authorization'));
      }
      const result =
        body.method === 'initialize'
          ? { protocolVersion: '2025-11-25', capabilities: { tools: {} } }
          : body.method === 'tools/list'
            ? { tools }
            : { content: [{ type: 'text', text: JSON.stringify(body.params?.arguments) }] };
      return Response.json(
        { jsonrpc: '2.0', id: body.id, result },
        { headers: { 'mcp-session-id': 'session-1' } },
      );
    },
  });
  return { port: server.port ?? 0, called, authorizations, stop: () => server.stop(true) };
};

// An MCP file in `dir` allowing `tools` of the server, those named in `reads` as read and the
// others as write, with the token in MCP_TOKEN.
export const remoteMcpFile = (
  dir: string,
  remote: RemoteMcp,
  tools: McpToolDefinition[],
  sandboxes?: string[],
  reads: readonly string[] = ['echo'],
): string => {
  const path = join(dir, 'mcp.json');
  writeFileSync(
    path,
    JSON.stringify({
      servers: {
        remote: {
          url: `http://127.0.0.1:${remote.port}/mcp`,
          tokenEnv: 'MCP_TOKEN',
          ...(sandboxes === undefined ? {} : { sandboxes }),
          tools: Object.fromEntries(
            tools.map((tool) => [
              tool.name,
              {
                effect: reads.includes(tool.name) ? 'read' : 'write',
                sha256: definitionHash(tool),
              },
            ]),
          ),
        },
      },
    }),
  );
  chmodSync(path, 0o600);
  return path;
};
