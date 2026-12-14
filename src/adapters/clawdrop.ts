import crypto from 'node:crypto';
import { z } from 'zod';
import type { OwnerJwtSigner } from '../signer.js';
import type { UnifiedTool } from '../types.js';
import { defineTool, jsonHttpRequest, rawHttpRequest, UpstreamHttpError } from './helpers.js';

export interface ClawDropAdapter {
  tools: UnifiedTool[];
  checkHealth(): Promise<{ ok: boolean; toolCount: number; error?: string }>;
}

const MAX_TEXT_READ_BYTES = 128 * 1024;

export function createClawDropAdapter(opts: {
  baseUrl: string;
  origin: string;
  signer: OwnerJwtSigner | null;
}): ClawDropAdapter {
  function bearerHeader(): Record<string, string> {
    if (!opts.signer) {
      throw new UpstreamHttpError(500, 'dkz-auth private signing key is not configured for ClawDrop adapter');
    }
    return { Authorization: `Bearer ${opts.signer.mint(opts.origin)}` };
  }

  async function apiJson(
    apiPath: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
    json?: unknown,
    auth = true,
  ): Promise<Record<string, unknown>> {
    const data = await jsonHttpRequest({
      url: `${opts.baseUrl}${apiPath}`,
      method,
      headers: auth ? bearerHeader() : {},
      json,
    });
    return (data && typeof data === 'object' ? data : { data }) as Record<string, unknown>;
  }

  const tools: UnifiedTool[] = [
    defineTool({
      name: 'clawdrop_get_status',
      site: 'clawdrop',
      title: 'ClawDrop 服务与空间状态',
      description: '[ClawDrop] 查看 ClawDrop 健康状态、配额限速配置以及当前已用存储空间与文件数。',
      schema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const [health, config, list] = await Promise.all([
          apiJson('/api/health', 'GET', undefined, false),
          apiJson('/api/config', 'GET', undefined, false),
          apiJson('/api/files', 'GET', undefined, true),
        ]);
        return {
          health,
          limits: {
            maxFileSizeMb: config.maxFileSizeMb,
            maxStorageMb: config.maxStorageMb,
            globalRateLimitKb: config.globalRateLimitKb,
            shareRateLimitKb: config.shareRateLimitKb,
          },
          storage: list.storage,
        };
      },
    }),
    defineTool({
      name: 'clawdrop_list_files',
      site: 'clawdrop',
      title: 'ClawDrop 文件列表',
      description: '[ClawDrop] 列出私有文件空间中的文件，支持关键词筛选、排序与分页，并返回存储用量与分享计数。',
      schema: z.object({
        query: z.string().max(120).default(''),
        sort: z.enum(['newest', 'oldest', 'largest', 'smallest', 'name']).default('newest'),
        page: z.number().int().min(1).max(10_000).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', maxLength: 120, description: '按文件名或 MIME 类型过滤' },
          sort: { type: 'string', enum: ['newest', 'oldest', 'largest', 'smallest', 'name'], default: 'newest' },
          page: { type: 'integer', minimum: 1, default: 1 },
          pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        },
      },
      handler: async (args) => {
        const res = await apiJson('/api/files');
        const files = Array.isArray(res.files) ? (res.files as Array<Record<string, unknown>>) : [];
        const q = args.query.trim().toLowerCase();
        const filtered = files.filter((f) => !q || `${f.originalName || ''} ${f.mimeType || ''}`.toLowerCase().includes(q));
        filtered.sort((a, b) => {
          if (args.sort === 'oldest') return Date.parse(String(a.uploadedAt)) - Date.parse(String(b.uploadedAt));
          if (args.sort === 'largest') return Number(b.size || 0) - Number(a.size || 0);
          if (args.sort === 'smallest') return Number(a.size || 0) - Number(b.size || 0);
          if (args.sort === 'name') return String(a.originalName || '').localeCompare(String(b.originalName || ''), 'zh-CN');
          return Date.parse(String(b.uploadedAt)) - Date.parse(String(a.uploadedAt));
        });
        return {
          items: filtered.slice((args.page - 1) * args.pageSize, args.page * args.pageSize),
          total: filtered.length,
          page: args.page,
          pageSize: args.pageSize,
          storage: res.storage,
        };
      },
    }),
    defineTool({
      name: 'clawdrop_get_file',
      site: 'clawdrop',
      title: 'ClawDrop 文件详情',
      description: '[ClawDrop] 获取单个文件的完整元数据与分享状态。',
      schema: z.object({ id: z.string().min(1).max(64) }),
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: '文件 ID' } },
        required: ['id'],
      },
      handler: ({ id }) => apiJson(`/api/files/${encodeURIComponent(id)}`),
    }),
    defineTool({
      name: 'clawdrop_read_text_file',
      site: 'clawdrop',
      title: 'ClawDrop 读取文本文件内容',
      description: '[ClawDrop] 读取文本/Markdown/JSON/代码类文件的内容（最大返回 128 KB）。',
      schema: z.object({ id: z.string().min(1).max(64) }),
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: '文件 ID' } },
        required: ['id'],
      },
      handler: async ({ id }) => {
        const meta = await apiJson(`/api/files/${encodeURIComponent(id)}`);
        const file = meta.file as Record<string, unknown>;
        const res = await rawHttpRequest({
          url: `${opts.baseUrl}/api/files/${encodeURIComponent(id)}/preview`,
          method: 'GET',
          headers: bearerHeader(),
        });
        if (res.status < 200 || res.status >= 300) {
          throw new UpstreamHttpError(res.status, `无法预览该文件 (HTTP ${res.status})`);
        }
        const ctype = String(res.headers['content-type'] || '');
        if (!/^(text\/|application\/json)/i.test(ctype)) {
          throw new UpstreamHttpError(415, `该文件不是纯文本类型（${ctype}），请生成分享链接或在网页下载。`);
        }
        const truncated = res.body.length > MAX_TEXT_READ_BYTES;
        const text = res.body.subarray(0, MAX_TEXT_READ_BYTES).toString('utf8');
        return {
          id: file.id,
          originalName: file.originalName,
          size: file.size,
          mimeType: file.mimeType,
          truncated,
          text,
        };
      },
    }),
    defineTool({
      name: 'clawdrop_upload_text_file',
      site: 'clawdrop',
      title: 'ClawDrop 上传文本文件',
      description: '[ClawDrop] 将一段文本、Markdown、JSON 或代码直接保存为 ClawDrop 文件，便于跨设备传输或分享。',
      schema: z.object({
        fileName: z.string().trim().min(1).max(200),
        content: z.string().max(2 * 1024 * 1024),
        mimeType: z.string().max(100).default('text/plain; charset=utf-8'),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          fileName: { type: 'string', minLength: 1, maxLength: 200, description: '文件名，例如 note.md 或 data.json' },
          content: { type: 'string', description: 'UTF-8 文本正文' },
          mimeType: { type: 'string', default: 'text/plain; charset=utf-8' },
        },
        required: ['fileName', 'content'],
      },
      write: true,
      idempotent: false,
      handler: async ({ fileName, content, mimeType }) => {
        const safeName = fileName.replace(/["\\\r\n/]/g, '_');
        const boundary = `----dkzmcp${crypto.randomBytes(12).toString('hex')}`;
        const headerPart = Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
          'utf8',
        );
        const contentPart = Buffer.from(content, 'utf8');
        const tailPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
        const body = Buffer.concat([headerPart, contentPart, tailPart]);

        const res = await rawHttpRequest({
          url: `${opts.baseUrl}/api/files`,
          method: 'POST',
          headers: {
            ...bearerHeader(),
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
          },
          body,
        });
        const text = res.body.toString('utf8');
        const parsed = text ? JSON.parse(text) : {};
        if (res.status < 200 || res.status >= 300) {
          throw new UpstreamHttpError(res.status, parsed.error || `Upload failed (${res.status})`, parsed);
        }
        return parsed;
      },
    }),
    defineTool({
      name: 'clawdrop_rename_file',
      site: 'clawdrop',
      title: 'ClawDrop 重命名文件',
      description: '[ClawDrop] 重命名空间中的指定文件。',
      schema: z.object({
        id: z.string().min(1).max(64),
        originalName: z.string().trim().min(1).max(255),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          originalName: { type: 'string', minLength: 1, maxLength: 255 },
        },
        required: ['id', 'originalName'],
      },
      write: true,
      handler: ({ id, originalName }) => apiJson(`/api/files/${encodeURIComponent(id)}`, 'PATCH', { originalName }),
    }),
    defineTool({
      name: 'clawdrop_delete_file',
      site: 'clawdrop',
      title: 'ClawDrop 删除文件',
      description: '[ClawDrop] 删除文件并自动失效其全部分享链接；须用户确认后设置 confirm=true。',
      schema: z.object({ id: z.string().min(1).max(64), confirm: z.literal(true) }),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          confirm: { type: 'boolean', const: true },
        },
        required: ['id', 'confirm'],
      },
      write: true,
      destructive: true,
      handler: ({ id }) => apiJson(`/api/files/${encodeURIComponent(id)}`, 'DELETE'),
    }),
    defineTool({
      name: 'clawdrop_quick_share',
      site: 'clawdrop',
      title: 'ClawDrop 一键快传分享',
      description: '[ClawDrop] 创建或复用一个 24 小时不限次数的临时公开分享链接（https://clawdrop.dkz12345.com/s/...）。',
      schema: z.object({ id: z.string().min(1).max(64) }),
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: '文件 ID' } },
        required: ['id'],
      },
      write: true,
      handler: ({ id }) => apiJson(`/api/files/${encodeURIComponent(id)}/quick-share`, 'POST'),
    }),
    defineTool({
      name: 'clawdrop_create_share',
      site: 'clawdrop',
      title: 'ClawDrop 创建自定义分享链接',
      description: '[ClawDrop] 创建带自定义有效期（1–168 小时）与最大下载次数限制的分享链接。',
      schema: z.object({
        id: z.string().min(1).max(64),
        expiresInHours: z.number().int().min(1).max(168).default(24),
        maxDownloads: z.number().int().min(1).max(100).nullable().default(null),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          expiresInHours: { type: 'integer', minimum: 1, maximum: 168, default: 24 },
          maxDownloads: { type: ['integer', 'null'], minimum: 1, maximum: 100, default: null },
        },
        required: ['id'],
      },
      write: true,
      idempotent: false,
      handler: ({ id, expiresInHours, maxDownloads }) => apiJson(
        `/api/files/${encodeURIComponent(id)}/share`,
        'POST',
        { expiresInHours, maxDownloads },
      ),
    }),
    defineTool({
      name: 'clawdrop_list_shares',
      site: 'clawdrop',
      title: 'ClawDrop 查看文件分享链接',
      description: '[ClawDrop] 查看指定文件当前已生成的全部分享链接与下载次数。',
      schema: z.object({ id: z.string().min(1).max(64) }),
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      handler: ({ id }) => apiJson(`/api/files/${encodeURIComponent(id)}/shares`),
    }),
    defineTool({
      name: 'clawdrop_revoke_share',
      site: 'clawdrop',
      title: 'ClawDrop 撤销分享链接',
      description: '[ClawDrop] 撤销指定分享链接（不删除原文件）。',
      schema: z.object({ shareId: z.string().min(1).max(64) }),
      inputSchema: {
        type: 'object',
        properties: { shareId: { type: 'string', description: '分享链接 ID' } },
        required: ['shareId'],
      },
      write: true,
      destructive: true,
      handler: ({ shareId }) => apiJson(`/api/shares/${encodeURIComponent(shareId)}`, 'DELETE'),
    }),
    defineTool({
      name: 'clawdrop_cleanup_old_files',
      site: 'clawdrop',
      title: 'ClawDrop 清理旧文件',
      description: '[ClawDrop] 检查或清理早于指定天数的旧文件；默认 dryRun=true 只检查不删除，真正删除需设 dryRun=false 且 confirm=true。',
      schema: z.object({
        olderThanDays: z.number().min(1).max(3650).default(7),
        dryRun: z.boolean().default(true),
        confirm: z.boolean().optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          olderThanDays: { type: 'number', minimum: 1, maximum: 3650, default: 7 },
          dryRun: { type: 'boolean', default: true },
          confirm: { type: 'boolean', description: 'dryRun=false 时必须为 true' },
        },
      },
      write: true,
      destructive: true,
      handler: ({ olderThanDays, dryRun, confirm }) => {
        if (!dryRun && confirm !== true) {
          throw new UpstreamHttpError(400, '真正清理旧文件必须显式传入 confirm=true。');
        }
        return apiJson('/api/admin/cleanup', 'POST', { olderThanDays, dryRun });
      },
    }),
  ];

  return {
    tools,
    async checkHealth() {
      try {
        const res = await apiJson('/api/health', 'GET', undefined, false);
        return { ok: Boolean(res.ok), toolCount: tools.length };
      } catch (err) {
        return { ok: false, toolCount: tools.length, error: err instanceof Error ? err.message : 'Health failed' };
      }
    },
  };
}
