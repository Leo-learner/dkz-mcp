import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Request, Response } from 'express';
import type { UnifiedRegistry } from './registry.js';
import type { Principal } from './types.js';

export function createScopedMcpServer(registry: UnifiedRegistry, principal: Principal): Server {
  const server = new Server(
    {
      name: 'dkz-mcp',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
        prompts: {},
        resources: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await registry.listToolsFor(principal);
    return {
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(t.annotations ? { annotations: t.annotations } : {}),
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments && typeof req.params.arguments === 'object')
      ? (req.params.arguments as Record<string, unknown>)
      : {};
    const result = await registry.callToolFor(principal, name, args);
    if (!result) {
      throw new McpError(ErrorCode.MethodNotFound, `Tool not found or not permitted: ${name}`);
    }
    return result;
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    const prompts = await registry.listPromptsFor(principal);
    return {
      prompts: prompts.map((p) => ({
        name: p.name,
        description: p.description,
        ...(p.arguments ? { arguments: p.arguments } : {}),
      })),
    };
  });

  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    const prompts = await registry.listPromptsFor(principal);
    const found = prompts.find((p) => p.name === req.params.name);
    if (!found) {
      throw new McpError(ErrorCode.InvalidParams, `Prompt not found: ${req.params.name}`);
    }
    const rawArgs = (req.params.arguments && typeof req.params.arguments === 'object')
      ? Object.fromEntries(Object.entries(req.params.arguments).map(([k, v]) => [k, String(v)]))
      : {};
    return found.get(rawArgs);
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const resources = await registry.listResourcesFor(principal);
    return {
      resources: resources.map((r) => ({
        uri: r.uri,
        name: r.name,
        description: r.description,
        mimeType: r.mimeType,
      })),
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const resources = await registry.listResourcesFor(principal);
    const found = resources.find((r) => r.uri === req.params.uri);
    if (!found) {
      throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${req.params.uri}`);
    }
    return found.read();
  });

  return server;
}

export async function handleStatelessMcpHttp(
  registry: UnifiedRegistry,
  principal: Principal,
  req: Request,
  res: Response,
): Promise<void> {
  const server = createScopedMcpServer(registry, principal);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on('close', () => {
    void transport.close().catch(() => {});
    void server.close().catch(() => {});
  });

  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
