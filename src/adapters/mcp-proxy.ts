import type { McpCallResult, SiteId, UnifiedPrompt, UnifiedResource, UnifiedTool } from '../types.js';
import { errResult, rawHttpRequest } from './helpers.js';

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

interface UpstreamTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

interface UpstreamPrompt {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

interface UpstreamResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpProxyAdapter {
  site: SiteId;
  prefix: string;
  configured(): boolean;
  getTools(forceRefresh?: boolean): Promise<UnifiedTool[]>;
  getPrompts(forceRefresh?: boolean): Promise<UnifiedPrompt[]>;
  getResources(forceRefresh?: boolean): Promise<UnifiedResource[]>;
  checkHealth(): Promise<{ ok: boolean; toolCount: number; error?: string }>;
}

const MCP_PROTOCOL_VERSION = '2025-03-26';

function parseRpcPayload(contentType: string, raw: string): JsonRpcResponse {
  const trimmed = raw.trim();
  if (contentType.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      try {
        const obj = JSON.parse(dataLines[i]) as JsonRpcResponse;
        if (obj && (obj.result !== undefined || obj.error !== undefined)) return obj;
      } catch {
        // continue
      }
    }
    throw new Error('Invalid SSE response from upstream MCP');
  }
  return JSON.parse(trimmed) as JsonRpcResponse;
}

export function createMcpProxyAdapter(opts: {
  site: SiteId;
  prefix: string;
  url: string;
  hostHeader: string;
  token: string;
  cacheTtlMs?: number;
}): McpProxyAdapter {
  const cacheTtlMs = opts.cacheTtlMs ?? 60_000;
  let reqId = 0;

  let cachedTools: UnifiedTool[] | null = null;
  let cachedPrompts: UnifiedPrompt[] | null = null;
  let cachedResources: UnifiedResource[] | null = null;
  let cacheExpiresAt = 0;

  async function rpc(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!opts.token) {
      throw new Error(`${opts.site} upstream MCP token is not configured`);
    }
    const id = ++reqId;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${opts.token}`,
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
    };
    if (opts.hostHeader) {
      headers.Host = opts.hostHeader;
    }

    const res = await rawHttpRequest({
      url: opts.url,
      method: 'POST',
      headers,
      body: payload,
      timeoutMs: 120_000,
    });

    const rawText = res.body.toString('utf8');
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Upstream ${opts.site} MCP HTTP ${res.status}: ${rawText.slice(0, 200)}`);
    }

    const parsed = parseRpcPayload(String(res.headers['content-type'] || ''), rawText);
    if (parsed.error) {
      throw new Error(parsed.error.message || `Upstream ${opts.site} RPC error (${parsed.error.code})`);
    }
    return parsed.result || {};
  }

  function isWriteTool(t: UpstreamTool): boolean {
    if (t.annotations?.readOnlyHint === true) return false;
    if (t.annotations?.readOnlyHint === false) return true;
    // Fallback heuristic if upstream omits readOnlyHint
    return !/^(get_|list_|search_|read_|verify_)/i.test(t.name);
  }

  async function refreshCache(): Promise<void> {
    if (!opts.token) {
      cachedTools = [];
      cachedPrompts = [];
      cachedResources = [];
      cacheExpiresAt = Date.now() + 10_000;
      return;
    }

    const [toolsRes, promptsRes, resourcesRes] = await Promise.allSettled([
      rpc('tools/list', {}),
      rpc('prompts/list', {}),
      rpc('resources/list', {}),
    ]);

    if (toolsRes.status === 'fulfilled') {
      const list = Array.isArray(toolsRes.value.tools) ? (toolsRes.value.tools as UpstreamTool[]) : [];
      cachedTools = list.map((t) => {
        const prefixedName = `${opts.prefix}${t.name}`;
        const write = isWriteTool(t);
        return {
          name: prefixedName,
          site: opts.site,
          description: `[${opts.site.toUpperCase()}] ${t.description || t.title || t.name}`,
          inputSchema: t.inputSchema || { type: 'object', properties: {} },
          annotations: {
            ...(t.annotations || {}),
            title: t.annotations?.title || t.title || prefixedName,
            readOnlyHint: !write,
          },
          requiresWrite: write,
          execute: async (args): Promise<McpCallResult> => {
            try {
              const res = await rpc('tools/call', { name: t.name, arguments: args || {} });
              const content = Array.isArray(res.content)
                ? (res.content as Array<{ type: 'text'; text: string }>)
                : [{ type: 'text' as const, text: JSON.stringify(res) }];
              return {
                content,
                ...(res.structuredContent && typeof res.structuredContent === 'object'
                  ? { structuredContent: res.structuredContent as Record<string, unknown> }
                  : {}),
                ...(res.isError ? { isError: true } : {}),
              };
            } catch (err) {
              return errResult(err instanceof Error ? err.message : `Failed calling ${opts.site}.${t.name}`);
            }
          },
        };
      });
    } else if (cachedTools === null) {
      cachedTools = [];
    }

    if (promptsRes.status === 'fulfilled') {
      const list = Array.isArray(promptsRes.value.prompts) ? (promptsRes.value.prompts as UpstreamPrompt[]) : [];
      cachedPrompts = list.map((p) => ({
        name: `${opts.prefix}${p.name}`,
        site: opts.site,
        description: `[${opts.site.toUpperCase()}] ${p.description || p.name}`,
        arguments: p.arguments,
        get: async (args) => {
          const res = await rpc('prompts/get', { name: p.name, arguments: args });
          return {
            description: typeof res.description === 'string' ? res.description : p.description,
            messages: Array.isArray(res.messages)
              ? (res.messages as Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>)
              : [],
          };
        },
      }));
    } else if (cachedPrompts === null) {
      cachedPrompts = [];
    }

    if (resourcesRes.status === 'fulfilled') {
      const list = Array.isArray(resourcesRes.value.resources) ? (resourcesRes.value.resources as UpstreamResource[]) : [];
      cachedResources = list.map((r) => ({
        uri: r.uri,
        site: opts.site,
        name: `[${opts.site.toUpperCase()}] ${r.name}`,
        description: r.description,
        mimeType: r.mimeType,
        read: async () => {
          const res = await rpc('resources/read', { uri: r.uri });
          return {
            contents: Array.isArray(res.contents)
              ? (res.contents as Array<{ uri: string; mimeType?: string; text: string }>)
              : [],
          };
        },
      }));
    } else if (cachedResources === null) {
      cachedResources = [];
    }

    cacheExpiresAt = Date.now() + cacheTtlMs;
  }

  async function ensureFresh(forceRefresh = false): Promise<void> {
    if (forceRefresh || !cachedTools || Date.now() >= cacheExpiresAt) {
      await refreshCache();
    }
  }

  return {
    site: opts.site,
    prefix: opts.prefix,
    configured: () => Boolean(opts.token),
    async getTools(forceRefresh = false) {
      await ensureFresh(forceRefresh);
      return cachedTools || [];
    },
    async getPrompts(forceRefresh = false) {
      await ensureFresh(forceRefresh);
      return cachedPrompts || [];
    },
    async getResources(forceRefresh = false) {
      await ensureFresh(forceRefresh);
      return cachedResources || [];
    },
    async checkHealth() {
      if (!opts.token) {
        return { ok: false, toolCount: 0, error: 'Upstream token not configured' };
      }
      try {
        await refreshCache();
        const count = cachedTools?.length || 0;
        return { ok: count > 0, toolCount: count, ...(count === 0 ? { error: 'No tools discovered' } : {}) };
      } catch (err) {
        return { ok: false, toolCount: 0, error: err instanceof Error ? err.message : 'Health check failed' };
      }
    },
  };
}
