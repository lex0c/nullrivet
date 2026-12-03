import { createHash } from 'node:crypto';
import { headTailSummary } from '../context/output-reduction.ts';
import { stableStringify } from '../providers/canonical-json.ts';
import type { ProviderToolInputSchema } from '../providers/types.ts';
import { redactExact, redactValue, type Secret, secretIn } from '../sandbox/redaction.ts';
import { InvalidArgumentError } from '../tools/args.ts';
import { finishOutput, outputFiles } from '../tools/output-files.ts';
import { type Tool, type ToolResult, toolError } from '../tools/types.ts';
import {
  MAX_MESSAGE_BYTES,
  type McpClient,
  type McpFailure,
  McpRequestError,
  type McpToolDefinition,
  shown,
} from './client.ts';
import { type McpServerConfig, mcpToolName } from './config.ts';

// The tools of MCP servers as nullrivet's own: each is called through its server's client, in this
// process, with the effect the operator gave it and the description the operator approved. What
// a server returns is data for the model, with the credentials of the MCP file taken out.

const MAX_DESCRIPTION_CHARS = 4096;
const MAX_SCHEMA_BYTES = 32 * 1024;
const MAX_SCHEMA_DEPTH = 16;
const MAX_ARGUMENT_BYTES = 256 * 1024;
// The result the model reads whole; a larger one is reduced, and saved whole to a file.
const MODEL_OUTPUT_BYTES = 32 * 1024;
// Calls of one server in progress at once; the others wait for a slot.
const CALLS_PER_SERVER = 4;
// Values of a server named in a marker of omitted content.
const MARKER_VALUE_CHARS = 200;
// The levels of structured content shown; one nested deeper is named instead, since walking it
// to redact and serialize it could overflow the stack.
const MAX_STRUCTURED_DEPTH = 64;

// The SHA-256 of what the model would receive of a tool from its server, which the operator
// approves: its name, its description and its whole input schema, keys sorted.
export const definitionHash = (definition: McpToolDefinition): string =>
  createHash('sha256')
    .update(
      stableStringify({
        name: definition.name,
        ...(definition.description === undefined ? {} : { description: definition.description }),
        ...(definition.inputSchema === undefined ? {} : { inputSchema: definition.inputSchema }),
      }),
    )
    .digest('hex');

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The depth of nested objects and arrays, and whether every $ref points into the schema itself.
// Nothing past the depth that refuses a schema is walked: a few hundred KiB of JSON can nest a
// hundred thousand levels, and walking them would overflow the stack.
const schemaShape = (value: unknown, depth = 0): { depth: number; externalRef: boolean } => {
  if (typeof value !== 'object' || value === null) return { depth, externalRef: false };
  if (depth >= MAX_SCHEMA_DEPTH) return { depth: depth + 1, externalRef: false };
  let deepest = depth + 1;
  let externalRef = false;
  for (const [key, item] of Object.entries(value)) {
    if (key === '$ref' && (typeof item !== 'string' || !item.startsWith('#'))) externalRef = true;
    const inner = schemaShape(item, depth + 1);
    deepest = Math.max(deepest, inner.depth);
    externalRef ||= inner.externalRef;
  }
  return { depth: deepest, externalRef };
};

// Whether a definition can be hashed and shown: both walk its schema, which overflows the stack
// when nested deep enough, and a schema nested past the limit is refused anyway.
export const withinDepth = (definition: McpToolDefinition): boolean =>
  schemaShape(definition.inputSchema).depth <= MAX_SCHEMA_DEPTH;

// Every text of a value, the keys of its objects included.
const textsOf = (value: unknown, texts: string[] = []): string[] => {
  if (typeof value === 'string') texts.push(value);
  else if (Array.isArray(value)) for (const item of value) textsOf(item, texts);
  else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      texts.push(key);
      textsOf(item, texts);
    }
  }
  return texts;
};

export interface DefinitionChecks {
  // The operator's description replaces the server's, which the model then never reads.
  descriptionReplaced?: boolean;
  // The credentials of the MCP file, which no part of a definition the model reads may hold.
  secrets?: readonly Secret[];
}

// Why a tool the operator allowed cannot be offered as the server defines it, or null. The
// depth is checked before anything else walks the schema. A definition that holds a credential is
// refused rather than redacted: what the model reads must be what the operator approved.
export const definitionProblem = (
  definition: McpToolDefinition,
  checks: DefinitionChecks = {},
): string | null => {
  const { descriptionReplaced = false, secrets = [] } = checks;
  if (
    !descriptionReplaced &&
    definition.description !== undefined &&
    definition.description.length > MAX_DESCRIPTION_CHARS
  ) {
    return `its description is longer than ${MAX_DESCRIPTION_CHARS} characters; give the tool a description in the file`;
  }
  const schema = definition.inputSchema;
  if (!isObject(schema) || schema.type !== 'object') {
    return 'its input schema is not an object schema ({"type": "object", ...})';
  }
  const shape = schemaShape(schema);
  if (shape.depth > MAX_SCHEMA_DEPTH)
    return `its input schema is nested deeper than ${MAX_SCHEMA_DEPTH} levels`;
  if (Buffer.byteLength(JSON.stringify(schema), 'utf8') > MAX_SCHEMA_BYTES) {
    return `its input schema is larger than ${MAX_SCHEMA_BYTES / 1024} KiB`;
  }
  if (shape.externalRef) return 'its input schema has a $ref outside the schema';
  const read = [
    definition.name,
    ...(descriptionReplaced || definition.description === undefined
      ? []
      : [definition.description]),
    ...textsOf(schema),
  ];
  for (const text of read) {
    const secret = secretIn(text, secrets);
    if (secret !== null) return `its definition holds ${secret.what}`;
  }
  return null;
};

// Slots for the calls of one server. A caller that gives up while waiting leaves the queue.
class Lane {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  async acquire(signal: AbortSignal): Promise<() => void> {
    if (this.running < CALLS_PER_SERVER) {
      this.running += 1;
      return () => this.release();
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.waiting.indexOf(go);
        if (index !== -1) this.waiting.splice(index, 1);
        reject(
          new McpRequestError('not_sent', 'the call was cancelled while it waited for a slot'),
        );
      };
      const go = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(go);
    });
    return () => this.release();
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next === undefined) this.running -= 1;
    else next();
  }
}

// Taken out of the credentials of the file before it is cut, which would leave a value in two.
const marker = (value: unknown, secrets: readonly Secret[]): string =>
  typeof value === 'string' ? redactExact(value, secrets).slice(0, MARKER_VALUE_CHARS) : 'unknown';

// The text of one content block. Text is kept; images, audio and binary resources are named, not
// sent, since a tool result is text.
const blockText = (block: unknown, secrets: readonly Secret[]): string => {
  if (!isObject(block)) return '[content block that is not an object]';
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? block.text : '[text block without text]';
    case 'image':
    case 'audio': {
      const size = typeof block.data === 'string' ? Math.floor((block.data.length * 3) / 4) : 0;
      return `[${block.type} omitted: ${marker(block.mimeType, secrets)}, about ${size} bytes]`;
    }
    case 'resource_link':
      return `[resource: ${marker(block.uri, secrets)}]`;
    case 'resource': {
      const resource = isObject(block.resource) ? block.resource : {};
      return typeof resource.text === 'string'
        ? `[resource ${marker(resource.uri, secrets)}]\n${resource.text}`
        : `[resource omitted: ${marker(resource.uri, secrets)}, ${marker(resource.mimeType, secrets)}]`;
    }
    default:
      return `[content of type ${marker(block.type, secrets)} omitted]`;
  }
};

// Whether a value nests objects and arrays deeper than `max` levels, walking no further.
const deeperThan = (value: unknown, max: number, depth = 0): boolean => {
  if (typeof value !== 'object' || value === null) return false;
  if (depth >= max) return true;
  return Object.values(value).some((item) => deeperThan(item, max, depth + 1));
};

// The text of a tools/call result: its content blocks, or its structured content when it has no
// text, with the credentials of the file taken out of it before it is serialized.
const resultText = (result: Record<string, unknown>, secrets: readonly Secret[]): string => {
  const blocks = Array.isArray(result.content) ? result.content : [];
  // A block's text can be far longer than the block: a bare number in the list becomes a note of
  // forty characters. The text stops at the size of the largest message a server can send.
  const parts: string[] = [];
  let length = 0;
  for (const block of blocks) {
    if (length >= MAX_MESSAGE_BYTES) break;
    const part = blockText(block, secrets);
    parts.push(part);
    length += part.length + 1;
  }
  if (parts.length < blocks.length) {
    parts.push(`[${blocks.length - parts.length} more content blocks omitted]`);
  }
  const text = parts.join('\n');
  if (text.trim() !== '') return text;
  const structured = result.structuredContent;
  if (structured === undefined) return '[no content]';
  if (deeperThan(structured, MAX_STRUCTURED_DEPTH)) {
    return `[structured content omitted: nested deeper than ${MAX_STRUCTURED_DEPTH} levels]`;
  }
  return JSON.stringify(redactValue(structured, secrets));
};

const seconds = (ms: number): string => `${Math.round(ms / 1000)} s`;

const failureResult = (
  error: McpRequestError,
  name: string,
  server: string,
  timeoutMs: number,
): ToolResult => {
  switch (error.failure) {
    case 'unavailable':
      return toolError(
        'mcp.unavailable',
        `${name} was not executed: the MCP server ${server} is unavailable: ${error.message}`,
      );
    case 'session_lost':
      return toolError(
        'mcp.session_lost',
        `${name} was not executed: the MCP server ${server} ended its session`,
        'The next call opens a new session; issue the call again if it is still needed.',
      );
    case 'timeout':
      return toolError(
        'mcp.timeout',
        `${name} got no result within ${seconds(timeoutMs)}; the server was asked to cancel it`,
        'The server may have acted on the call: cancelling it does not undo what it did. Check its effect before issuing it again.',
      );
    case 'cancelled':
      return toolError(
        'mcp.cancelled',
        `${name} was cancelled; the server was asked to stop, which does not undo what it did`,
      );
    case 'not_sent':
      return toolError(
        'mcp.cancelled',
        `${name} was cancelled before it was sent to the MCP server ${server}`,
      );
    case 'http':
      return toolError('mcp.http', `${name} failed: ${error.message}`);
    case 'protocol':
      return toolError(
        'mcp.protocol',
        `${name} failed: the MCP server ${server} broke the protocol: ${error.message}`,
      );
    case 'too_large':
      return toolError('mcp.too_large', `${name} failed: ${error.message}; the result was dropped`);
    case 'result_lost':
      return toolError(
        'mcp.result_lost',
        `the result of ${name} was lost: ${error.message}`,
        'The server may have executed the call. Check its effect before issuing it again.',
      );
  }
};

export interface McpToolsOptions {
  server: McpServerConfig;
  client: McpClient;
  // The definitions the server listed, by name.
  definitions: ReadonlyMap<string, McpToolDefinition>;
  // The credentials of the MCP file, taken out of every result.
  secrets: readonly Secret[];
  // The calls the session may still send, every server's together; no limit when absent.
  calls?: McpCallBudget;
}

export interface McpCallBudget {
  readonly max: number;
  remaining: number;
}

// The failures of a call the server never received.
const NOT_RECEIVED: ReadonlySet<McpFailure> = new Set(['not_sent', 'unavailable', 'session_lost']);

// The tools the operator allowed on one server, in the order of the file.
export const createMcpTools = (options: McpToolsOptions): Tool[] => {
  const { server, client, secrets } = options;
  const lane = new Lane();
  const redact = (text: string): string => redactExact(text, secrets);
  return server.tools.map((allowed): Tool => {
    const name = mcpToolName(server.name, allowed.name);
    const definition = options.definitions.get(allowed.name);
    if (definition === undefined)
      throw new Error(`the server ${server.name} does not list ${allowed.name}`);
    // `charged`: whether the server may have acted on the call, which counts it against the
    // session's calls and the daemon's hourly budget. Set here, by the runtime: a count drawn from
    // what a result says would be the server's to choose.
    const finish = (result: ToolResult, charged: boolean): ToolResult => ({
      ...result,
      content: redact(result.content),
      meta: { ...result.meta, mcp: { server: server.name, tool: allowed.name, charged } },
    });
    return {
      name,
      description:
        allowed.description ??
        definition.description ??
        `The tool ${allowed.name} of the MCP server ${server.name}.`,
      inputSchema: definition.inputSchema as ProviderToolInputSchema,
      effect: allowed.effect,
      // The client lives in this process, whatever backend runs the other tools.
      runsOnHost: true,
      execute: async (input, ctx) => {
        if (Buffer.byteLength(JSON.stringify(input), 'utf8') > MAX_ARGUMENT_BYTES) {
          throw new InvalidArgumentError(
            `the arguments are larger than ${MAX_ARGUMENT_BYTES / 1024} KiB`,
          );
        }
        let release: (() => void) | null = null;
        // Counted when a call is about to be sent, and given back when it turns out the server
        // never received it: a call given up before it is sent, or not sent, uses none.
        const calls = options.calls;
        let counted = false;
        try {
          release = await lane.acquire(ctx.signal);
          if (calls !== undefined) {
            if (calls.remaining <= 0) {
              return finish(
                toolError(
                  'mcp.limit',
                  `${name} was not executed: the session made the ${calls.max} MCP calls it may`,
                ),
                false,
              );
            }
            calls.remaining -= 1;
            counted = true;
          }
          const response = await client.callTool(allowed.name, input, {
            signal: ctx.signal,
            timeoutMs: server.timeoutMs,
          });
          if (response.error !== undefined) {
            return finish(
              toolError(
                'mcp.protocol',
                `${name} failed: the server returned error ${response.error.code}: ${shown(response.error.message, secrets)}`,
              ),
              true,
            );
          }
          const result = response.result ?? {};
          const text = redact(resultText(result, secrets));
          const spool = outputFiles.spool('mcp', MODEL_OUTPUT_BYTES);
          spool.push(Buffer.from(text, 'utf8'));
          const summary = headTailSummary(text, {
            maxBytes: MODEL_OUTPUT_BYTES,
            headLines: 300,
            tailLines: 50,
          });
          const note = finishOutput(spool, summary.reduced, 'result', undefined);
          const content = note === null ? summary.text : `${summary.text}\n${note}`;
          if (result.isError === true) {
            return finish({ ...toolError('mcp.tool', `${name} failed: ${content}`) }, true);
          }
          return finish({ content, isError: false }, true);
        } catch (error) {
          if (!(error instanceof McpRequestError)) throw error;
          const received = !NOT_RECEIVED.has(error.failure);
          if (counted && calls !== undefined && !received) calls.remaining += 1;
          return finish(failureResult(error, name, server.name, server.timeoutMs), received);
        } finally {
          release?.();
        }
      },
    };
  });
};
