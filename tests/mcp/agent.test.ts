import { afterAll, describe, expect, test } from 'bun:test';
import { createAgent } from '../../src/agent/agent.ts';
import { IN_PROCESS_BACKEND } from '../../src/agent/tool-broker.ts';
import { McpClient, type McpToolDefinition, type McpTransport } from '../../src/mcp/client.ts';
import type { McpServerConfig } from '../../src/mcp/config.ts';
import { createMcpTools, definitionHash } from '../../src/mcp/tools.ts';
import type { GenerateRequest, StreamEvent } from '../../src/providers/types.ts';
import { removeOutputFiles } from '../../src/tools/output-files.ts';
import { createMockProvider, textTurn, toolTurn } from '../helpers/mock-provider.ts';

// The MCP tools of a session with the agent around them: the broker, the execution mode, the
// subagents and the system prompts, each with real tools whose server is held in memory.

afterAll(() => removeOutputFiles());

const DEFINITIONS: McpToolDefinition[] = [
  { name: 'lookup', description: 'Look up a record.', inputSchema: { type: 'object' } },
  { name: 'update', description: 'Change a record.', inputSchema: { type: 'object' } },
];

const serverTools = (calls: string[]) => {
  const transport: McpTransport = {
    request: async (_method, params) => {
      const { name } = params as { name: string };
      calls.push(name);
      return { result: { content: [{ type: 'text', text: `${name} done` }] } };
    },
    notify: async () => undefined,
    setProtocolVersion: () => undefined,
    failure: () => null,
    diagnostics: () => '',
    close: async () => undefined,
  };
  const server: McpServerConfig = {
    name: 'records',
    transport: { kind: 'http', url: new URL('https://records.example.com/mcp') },
    sandboxes: [],
    timeoutMs: 5_000,
    tools: [
      {
        name: 'lookup',
        effect: 'read',
        sha256: definitionHash(DEFINITIONS[0] as McpToolDefinition),
      },
      {
        name: 'update',
        effect: 'write',
        sha256: definitionHash(DEFINITIONS[1] as McpToolDefinition),
      },
    ],
  };
  return createMcpTools({
    server,
    client: new McpClient('records', transport, { connectTimeoutMs: 1_000 }),
    definitions: new Map(DEFINITIONS.map((definition) => [definition.name, definition])),
    secrets: [],
  });
};

const MCP_FACTS = [{ name: 'records', location: 'https://records.example.com' }];
const isChild = (req: GenerateRequest): boolean => req.system?.includes('# Subagent') === true;
const names = (req: GenerateRequest | undefined): string[] =>
  (req?.tools ?? []).map((tool) => tool.name);
const resultText = (req: GenerateRequest | undefined): string =>
  JSON.stringify(req?.messages.at(-1)?.content ?? '');

const routed = (route: (req: GenerateRequest) => StreamEvent[]) => {
  const provider = createMockProvider([]);
  provider.generate = async function* (req, signal) {
    provider.calls.push({ req, signal });
    for (const event of route(req)) yield event;
  };
  return provider;
};

describe('MCP tools in a session', () => {
  test('readonly offers and runs only the read tools, and refuses a call to the others', async () => {
    const calls: string[] = [];
    const provider = createMockProvider([
      toolTurn([
        { id: 'c1', name: 'mcp__records__lookup', args: {} },
        { id: 'c2', name: 'mcp__records__update', args: {} },
      ]),
      textTurn('done'),
    ]);
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: serverTools(calls),
      mode: 'readonly',
      cwd: '/tmp',
      instructions: null,
      mcp: MCP_FACTS,
    });
    await agent.run('go');
    expect(names(provider.calls[0]?.req)).toEqual(['mcp__records__lookup']);
    expect(provider.calls[0]?.req.system).toContain('- records: https://records.example.com');
    expect(calls).toEqual(['lookup']);
    const results = resultText(provider.calls[1]?.req);
    expect(results).toContain('lookup done');
    expect(results).toContain("tool 'mcp__records__update' is not available in readonly mode");
  });

  test('auto offers both, and the tools follow the built-in ones', async () => {
    const calls: string[] = [];
    const provider = createMockProvider([
      toolTurn([{ id: 'c1', name: 'mcp__records__update', args: { id: 7 } }]),
      textTurn('done'),
    ]);
    const builtin = {
      name: 'read_file',
      description: 'r',
      inputSchema: { type: 'object' as const },
      effect: 'read' as const,
      execute: async () => ({ content: '', isError: false }),
    };
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: [builtin, ...serverTools(calls)],
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      mcp: MCP_FACTS,
    });
    await agent.run('go');
    expect(names(provider.calls[0]?.req)).toEqual([
      'read_file',
      'mcp__records__lookup',
      'mcp__records__update',
    ]);
    expect(calls).toEqual(['update']);
  });

  test('a subagent is offered the read tools of the server, with the servers in its prompt', async () => {
    const calls: string[] = [];
    let parentSteps = 0;
    let childSteps = 0;
    const provider = routed((req) => {
      if (isChild(req)) {
        childSteps += 1;
        return childSteps === 1
          ? toolTurn([
              { id: 's1', name: 'mcp__records__lookup', args: {} },
              { id: 's2', name: 'mcp__records__update', args: {} },
            ])
          : textTurn('report');
      }
      parentSteps += 1;
      return parentSteps === 1
        ? toolTurn([{ id: 'd1', name: 'delegate', args: { title: 't', objective: 'look' } }])
        : textTurn('done');
    });
    const agent = await createAgent({
      toolBackend: IN_PROCESS_BACKEND,
      provider,
      tools: serverTools(calls),
      mode: 'auto',
      cwd: '/tmp',
      instructions: null,
      delegation: true,
      mcp: MCP_FACTS,
    });
    await agent.run('go');
    const deadline = Date.now() + 5_000;
    while (!agent.hasBackgroundEvents() && Date.now() < deadline) await Bun.sleep(10);
    const child = provider.calls.filter((call) => isChild(call.req));
    expect(names(child[0]?.req)).toEqual(['mcp__records__lookup']);
    expect(child[0]?.req.system).toContain('# MCP servers');
    expect(calls).toEqual(['lookup']);
    expect(resultText(child[1]?.req)).toContain("tool 'mcp__records__update' is not available");
  });
});
