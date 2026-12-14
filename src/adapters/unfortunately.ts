import { z } from 'zod';
import type { OwnerJwtSigner } from '../signer.js';
import type { UnifiedTool } from '../types.js';
import { defineTool, jsonHttpRequest, UpstreamHttpError } from './helpers.js';

const KIND_VALUES = ['internship', 'parttime', 'fulltime'] as const;
const STATUS_VALUES = ['pending', 'no_reply', 'interview', 'rejected', 'accepted', 'withdrawn'] as const;
const kindSchema = z.enum(KIND_VALUES);
const statusSchema = z.enum(STATUS_VALUES);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const uuidSchema = z.string().uuid();
const commentIdSchema = z.number().int().positive();
const commentTextSchema = z.string().trim().min(1).refine((s) => [...s].length <= 2000, 'Text max 2000 chars');

const appFields = {
  company: z.string().trim().min(1).max(120),
  role: z.string().trim().min(1).max(120),
  kind: kindSchema,
  appliedOn: dateSchema,
  status: statusSchema,
  rejectedOn: dateSchema.nullable().optional(),
  notes: z.string().max(5000).default(''),
};

const appFieldJsonProps = {
  company: { type: 'string', minLength: 1, maxLength: 120, description: '公司名（仅站长可见）' },
  role: { type: 'string', minLength: 1, maxLength: 120, description: '岗位名称' },
  kind: { type: 'string', enum: [...KIND_VALUES], description: '投递类型' },
  appliedOn: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: '投递日期 YYYY-MM-DD' },
  status: { type: 'string', enum: [...STATUS_VALUES], description: '当前状态' },
  rejectedOn: { type: ['string', 'null'], description: '被拒日期 YYYY-MM-DD 或 null' },
  notes: { type: 'string', maxLength: 5000, description: '私人备注（仅站长可见）' },
};

export interface UnfortunatelyAdapter {
  tools: UnifiedTool[];
  checkHealth(): Promise<{ ok: boolean; toolCount: number; error?: string }>;
}

export function createUnfortunatelyAdapter(opts: {
  baseUrl: string;
  origin: string;
  adminKey?: string;
  signer: OwnerJwtSigner | null;
}): UnfortunatelyAdapter {
  function authHeaders(authenticated: boolean, isWrite: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (isWrite) {
      headers.Origin = opts.origin;
    }
    if (authenticated) {
      if (opts.adminKey) {
        headers.Authorization = `Bearer ${opts.adminKey}`;
      } else if (opts.signer) {
        headers.Authorization = `Bearer ${opts.signer.mint(opts.origin)}`;
      }
    }
    return headers;
  }

  async function apiReq(
    apiPath: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
    body?: unknown,
    authenticated = true,
  ): Promise<Record<string, unknown>> {
    const isWrite = method !== 'GET';
    const data = await jsonHttpRequest({
      url: `${opts.baseUrl}/api${apiPath}`,
      method,
      headers: authHeaders(authenticated, isWrite),
      json: isWrite ? (body ?? {}) : undefined,
    });
    return (data && typeof data === 'object' ? data : { data }) as Record<string, unknown>;
  }

  const tools: UnifiedTool[] = [
    defineTool({
      name: 'uf_get_account_status',
      site: 'uf',
      title: 'Unfortunately 账号权限',
      description: '[Unfortunately] 查询统一网关对 unfortunately.dkz12345.com 的站长权限与留言状态。',
      schema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const [admin, comments] = await Promise.all([apiReq('/session'), apiReq('/comments/session')]);
        return {
          administrator: Boolean(admin.authenticated),
          comments: Boolean(comments.authenticated),
          nickname: (comments.profile as { nickname?: string } | undefined)?.nickname || null,
        };
      },
    }),
    defineTool({
      name: 'uf_get_application_stats',
      site: 'uf',
      title: 'Unfortunately 投递统计',
      description: '[Unfortunately] 获取求职投递总统计、各状态计数与最后更新时间。',
      schema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const result = await apiReq('/public/applications', 'GET', undefined, false);
        const { applications: _apps, ...stats } = result;
        return stats;
      },
    }),
    defineTool({
      name: 'uf_list_applications',
      site: 'uf',
      title: 'Unfortunately 查询投递记录',
      description: '[Unfortunately] 按关键词、类型、状态筛选并分页查询求职投递记录；privateFields=true 返回公司名、私人备注和版本号。',
      schema: z.object({
        privateFields: z.boolean().default(true),
        query: z.string().max(120).default(''),
        kind: kindSchema.optional(),
        status: statusSchema.optional(),
        page: z.number().int().min(1).max(1_000_000).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          privateFields: { type: 'boolean', default: true, description: '是否返回公司名、私人备注与版本号' },
          query: { type: 'string', maxLength: 120, description: '按岗位或公司搜索' },
          kind: { type: 'string', enum: [...KIND_VALUES] },
          status: { type: 'string', enum: [...STATUS_VALUES] },
          page: { type: 'integer', minimum: 1, default: 1 },
          pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        },
      },
      handler: async (args) => {
        const result = await apiReq(
          args.privateFields ? '/admin/applications' : '/public/applications',
          'GET',
          undefined,
          args.privateFields,
        );
        const all = Array.isArray(result.applications) ? (result.applications as Array<Record<string, unknown>>) : [];
        const q = args.query.toLowerCase();
        const rows = all.filter((r) => (
          (!args.kind || r.kind === args.kind)
          && (!args.status || r.status === args.status)
          && `${r.role || ''} ${r.company || ''}`.toLowerCase().includes(q)
        ));
        return {
          items: rows.slice((args.page - 1) * args.pageSize, args.page * args.pageSize),
          total: rows.length,
          page: args.page,
          pageSize: args.pageSize,
        };
      },
    }),
    defineTool({
      name: 'uf_get_application',
      site: 'uf',
      title: 'Unfortunately 读取单条投递',
      description: '[Unfortunately] 读取一条完整投递记录及当前版本号（修改或删除前使用）。',
      schema: z.object({ id: uuidSchema }),
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', format: 'uuid' } },
        required: ['id'],
      },
      handler: async (args) => {
        const result = await apiReq('/admin/applications');
        const all = Array.isArray(result.applications) ? (result.applications as Array<Record<string, unknown>>) : [];
        const item = all.find((r) => r.id === args.id);
        if (!item) throw new UpstreamHttpError(404, '这条投递已不存在。');
        return { item };
      },
    }),
    defineTool({
      name: 'uf_create_application',
      site: 'uf',
      title: 'Unfortunately 新增投递',
      description: '[Unfortunately] 新增一条求职投递记录（岗位公开，公司名和备注仅站长可见）。',
      schema: z.object(appFields),
      inputSchema: {
        type: 'object',
        properties: appFieldJsonProps,
        required: ['company', 'role', 'kind', 'appliedOn', 'status'],
      },
      write: true,
      idempotent: false,
      handler: (args) => apiReq('/admin/applications', 'POST', args),
    }),
    defineTool({
      name: 'uf_update_application',
      site: 'uf',
      title: 'Unfortunately 修改投递',
      description: '[Unfortunately] 修改一条投递记录，须提交完整字段与最新读取的 version（乐观锁防覆盖）。',
      schema: z.object({ id: uuidSchema, version: z.number().int().positive(), ...appFields }),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          version: { type: 'integer', minimum: 1 },
          ...appFieldJsonProps,
        },
        required: ['id', 'version', 'company', 'role', 'kind', 'appliedOn', 'status'],
      },
      write: true,
      destructive: true,
      handler: ({ id, ...rest }) => apiReq(`/admin/applications/${id}`, 'PUT', rest),
    }),
    defineTool({
      name: 'uf_delete_application',
      site: 'uf',
      title: 'Unfortunately 删除投递',
      description: '[Unfortunately] 永久删除一条投递记录并更新统计；须确认后设置 confirm=true 并提供当前 version。',
      schema: z.object({ id: uuidSchema, version: z.number().int().positive(), confirm: z.literal(true) }),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          version: { type: 'integer', minimum: 1 },
          confirm: { type: 'boolean', const: true },
        },
        required: ['id', 'version', 'confirm'],
      },
      write: true,
      destructive: true,
      handler: ({ id, version }) => apiReq(`/admin/applications/${id}`, 'DELETE', { version }),
    }),
    defineTool({
      name: 'uf_export_applications',
      site: 'uf',
      title: 'Unfortunately 导出全部投递',
      description: '[Unfortunately] 导出全部投递记录为结构化 JSON（含公司名和私人备注）。',
      schema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      handler: () => apiReq('/admin/applications'),
    }),
    defineTool({
      name: 'uf_list_comments',
      site: 'uf',
      title: 'Unfortunately 查看留言',
      description: '[Unfortunately] 分页读取公开留言及首批回复。',
      schema: z.object({ page: z.number().int().min(1).max(1_000_000).default(1) }),
      inputSchema: {
        type: 'object',
        properties: { page: { type: 'integer', minimum: 1, default: 1 } },
      },
      handler: ({ page }) => apiReq(`/comments?page=${page}`),
    }),
    defineTool({
      name: 'uf_list_replies',
      site: 'uf',
      title: 'Unfortunately 查看更多回复',
      description: '[Unfortunately] 读取指定主评论下的更多回复。',
      schema: z.object({ rootId: commentIdSchema, after: z.number().int().nonnegative().default(0) }),
      inputSchema: {
        type: 'object',
        properties: {
          rootId: { type: 'integer', minimum: 1 },
          after: { type: 'integer', minimum: 0, default: 0 },
        },
        required: ['rootId'],
      },
      handler: ({ rootId, after }) => apiReq(`/comments/${rootId}/replies?after=${after}`),
    }),
    defineTool({
      name: 'uf_post_comment',
      site: 'uf',
      title: 'Unfortunately 发表留言',
      description: '[Unfortunately] 发表公开留言；重试同内容请复用相同 requestId (UUID) 保持幂等。',
      schema: z.object({ body: commentTextSchema, requestId: uuidSchema }),
      inputSchema: {
        type: 'object',
        properties: {
          body: { type: 'string', minLength: 1, maxLength: 2000 },
          requestId: { type: 'string', format: 'uuid' },
        },
        required: ['body', 'requestId'],
      },
      write: true,
      handler: ({ body, requestId }) => apiReq('/comments', 'POST', { body, clientKey: requestId }),
    }),
    defineTool({
      name: 'uf_reply_to_comment',
      site: 'uf',
      title: 'Unfortunately 回复评论',
      description: '[Unfortunately] 回复指定评论或回复；重试同内容请复用相同 requestId (UUID)。',
      schema: z.object({ replyToId: commentIdSchema, body: commentTextSchema, requestId: uuidSchema }),
      inputSchema: {
        type: 'object',
        properties: {
          replyToId: { type: 'integer', minimum: 1 },
          body: { type: 'string', minLength: 1, maxLength: 2000 },
          requestId: { type: 'string', format: 'uuid' },
        },
        required: ['replyToId', 'body', 'requestId'],
      },
      write: true,
      handler: ({ replyToId, body, requestId }) => apiReq('/comments', 'POST', { replyToId, body, clientKey: requestId }),
    }),
    defineTool({
      name: 'uf_delete_comment',
      site: 'uf',
      title: 'Unfortunately 删除评论',
      description: '[Unfortunately] 站长删除任意评论或回复；须确认后设置 confirm=true。',
      schema: z.object({ id: commentIdSchema, confirm: z.literal(true) }),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', minimum: 1 },
          confirm: { type: 'boolean', const: true },
        },
        required: ['id', 'confirm'],
      },
      write: true,
      destructive: true,
      handler: ({ id }) => apiReq(`/comments/${id}`, 'DELETE', {}),
    }),
  ];

  return {
    tools,
    async checkHealth() {
      try {
        const res = await apiReq('/health', 'GET', undefined, false);
        return { ok: Boolean(res.ok), toolCount: tools.length };
      } catch (err) {
        return { ok: false, toolCount: tools.length, error: err instanceof Error ? err.message : 'Health failed' };
      }
    },
  };
}
