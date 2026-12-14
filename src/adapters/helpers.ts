import http from 'node:http';
import https from 'node:https';
import type { z } from 'zod';
import type { McpCallResult, SiteId, ToolAnnotation, UnifiedTool } from '../types.js';

export class UpstreamHttpError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function okResult(data: unknown): McpCallResult {
  const structured = (data && typeof data === 'object' && !Array.isArray(data))
    ? (data as Record<string, unknown>)
    : { data };
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: structured,
  };
}

export function errResult(message: string, extra?: Record<string, unknown>): McpCallResult {
  const payload = { error: message, ...(extra || {}) };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

export function rawHttpRequest(opts: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  timeoutMs?: number;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(opts.url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const reqHeaders: Record<string, string> = { ...(opts.headers || {}) };
    const bodyBuf = opts.body === undefined
      ? undefined
      : (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8'));
    if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(bodyBuf.length);
    }

    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: opts.method || 'GET',
        headers: reqHeaders,
        timeout: opts.timeoutMs ?? 25_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Upstream request timed out (${opts.url})`));
    });
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export async function jsonHttpRequest(opts: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
  timeoutMs?: number;
}): Promise<unknown> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(opts.headers || {}),
  };
  let body: string | undefined;
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.json);
  }
  const res = await rawHttpRequest({
    url: opts.url,
    method: opts.method || 'GET',
    headers,
    body,
    timeoutMs: opts.timeoutMs,
  });

  const text = res.body.toString('utf8');
  let parsed: unknown = null;
  if (text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (res.status < 200 || res.status >= 300) {
    const msg = (parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error: unknown }).error === 'string')
      ? (parsed as { error: string }).error
      : `Upstream HTTP ${res.status}`;
    throw new UpstreamHttpError(res.status, msg, parsed);
  }
  return parsed;
}

export function defineTool<T extends z.ZodTypeAny>(spec: {
  name: string;
  site: SiteId | 'hub';
  title: string;
  description: string;
  schema: T;
  inputSchema: Record<string, unknown>;
  write?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  handler: (args: z.infer<T>) => Promise<unknown>;
}): UnifiedTool {
  const annotations: ToolAnnotation = {
    title: spec.title,
    readOnlyHint: !spec.write,
    destructiveHint: Boolean(spec.destructive),
    idempotentHint: spec.idempotent ?? !spec.write,
    openWorldHint: false,
  };
  return {
    name: spec.name,
    site: spec.site,
    description: spec.description,
    inputSchema: spec.inputSchema,
    annotations,
    requiresWrite: Boolean(spec.write),
    execute: async (rawArgs) => {
      const parsed = spec.schema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
        return errResult(`Invalid arguments: ${issues}`);
      }
      try {
        const data = await spec.handler(parsed.data);
        return okResult(data);
      } catch (err) {
        if (err instanceof UpstreamHttpError) {
          return errResult(err.message, { status: err.status });
        }
        return errResult(err instanceof Error ? err.message : 'Upstream call failed');
      }
    },
  };
}
