import { z } from 'zod';
import type { OwnerJwtSigner } from '../signer.js';
import type { UnifiedTool } from '../types.js';
import { defineTool, jsonHttpRequest, UpstreamHttpError } from './helpers.js';

export interface PlosAdapter {
  tools: UnifiedTool[];
  checkHealth(): Promise<{ ok: boolean; toolCount: number; error?: string }>;
}

const monthIdSchema = z.string().regex(/^\d{4}-\d{2}$/, 'Month ID must be YYYY-MM');

export function createPlosAdapter(opts: {
  baseUrl: string;
  origin: string;
  signer: OwnerJwtSigner | null;
}): PlosAdapter {
  function bearerHeader(): Record<string, string> {
    if (!opts.signer) {
      throw new UpstreamHttpError(500, 'dkz-auth private signing key is not configured for PLOS adapter');
    }
    return { Authorization: `Bearer ${opts.signer.mint(opts.origin)}` };
  }

  async function apiJson(
    apiPath: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
    json?: unknown,
    auth = true,
  ): Promise<unknown> {
    return jsonHttpRequest({
      url: `${opts.baseUrl}${apiPath}`,
      method,
      headers: auth ? bearerHeader() : {},
      json,
      timeoutMs: 60_000,
    });
  }

  const tools: UnifiedTool[] = [
    defineTool({
      name: 'plos_get_today',
      site: 'plos',
      title: 'PLOS 查看今日状态与计划',
      description: '[PLOS] 获取今日日期、学习日/休息日类型、剩余灵活休息日、连续打卡天数以及已生成的今日学习计划。',
      schema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      handler: () => apiJson('/api/today'),
    }),
    defineTool({
      name: 'plos_generate_plan',
      site: 'plos',
      title: 'PLOS 生成今日学习计划',
      description: '[PLOS] 根据当前精力状态（high 高能 150 分钟 / normal 普通 100 分钟 / low 低谷 45 分钟）生成并保存今日学习计划。',
      schema: z.object({
        energy: z.enum(['high', 'normal', 'low']).default('normal'),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          energy: { type: 'string', enum: ['high', 'normal', 'low'], default: 'normal', description: '今日精力状态' },
        },
      },
      write: true,
      handler: ({ energy }) => apiJson('/api/today/generate', 'POST', { energy }),
    }),
    defineTool({
      name: 'plos_use_flex_rest',
      site: 'plos',
      title: 'PLOS 使用今日灵活休息日',
      description: '[PLOS] 将今天设为灵活休息日（不安排学习任务并扣减 1 天剩余额度）；须用户明确要求。',
      schema: z.object({ confirm: z.literal(true) }),
      inputSchema: {
        type: 'object',
        properties: { confirm: { type: 'boolean', const: true } },
        required: ['confirm'],
      },
      write: true,
      handler: () => apiJson('/api/today/flex-rest', 'POST', {}),
    }),
    defineTool({
      name: 'plos_submit_report',
      site: 'plos',
      title: 'PLOS 提交晚间学习汇报',
      description: '[PLOS] 提交今日各科目的完成百分比（0–100）及可选文字复盘，自动累加本月目标进度。',
      schema: z.object({
        items: z.array(z.object({
          goalId: z.string().min(1),
          completionPct: z.number().min(0).max(100),
        })).min(1),
        note: z.string().max(4000).default(''),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                goalId: { type: 'string', description: '目标 ID 或科目名称' },
                completionPct: { type: 'number', minimum: 0, maximum: 100, description: '完成百分比 0-100' },
              },
              required: ['goalId', 'completionPct'],
            },
          },
          note: { type: 'string', maxLength: 4000, description: '今日复盘备注' },
        },
        required: ['items'],
      },
      write: true,
      handler: ({ items, note }) => apiJson('/api/today/report', 'POST', { items, note }),
    }),
    defineTool({
      name: 'plos_get_progress',
      site: 'plos',
      title: 'PLOS 查看本月进度总览',
      description: '[PLOS] 获取当月每个目标的已完成量、总量、达标阈值、是否已达标与连续打卡天数。',
      schema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      handler: () => apiJson('/api/progress'),
    }),
    defineTool({
      name: 'plos_list_months',
      site: 'plos',
      title: 'PLOS 列出全部月份计划',
      description: '[PLOS] 列出 PLOS 中已创建的所有月份列表。',
      schema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ months: await apiJson('/api/months') }),
    }),
    defineTool({
      name: 'plos_get_month',
      site: 'plos',
      title: 'PLOS 读取指定月份详情',
      description: '[PLOS] 获取指定月份（YYYY-MM）的休息策略、所有目标设置与每日执行记录。',
      schema: z.object({ monthId: monthIdSchema }),
      inputSchema: {
        type: 'object',
        properties: { monthId: { type: 'string', pattern: '^\\d{4}-\\d{2}$', description: '月份 ID，例如 2026-12' } },
        required: ['monthId'],
      },
      handler: ({ monthId }) => apiJson(`/api/month/${encodeURIComponent(monthId)}`),
    }),
    defineTool({
      name: 'plos_save_month',
      site: 'plos',
      title: 'PLOS 保存/更新月份计划',
      description: '[PLOS] 创建或更新指定月份（YYYY-MM）的休息策略与学习目标清单。',
      schema: z.object({
        monthId: monthIdSchema,
        restStrategy: z.object({
          cycleStudy: z.number().int().min(1).max(31).default(5),
          cycleRest: z.number().int().min(0).max(14).default(2),
          flexRestTotal: z.number().int().min(0).max(15).default(2),
          flexUsed: z.number().int().min(0).max(15).optional(),
        }).default({ cycleStudy: 5, cycleRest: 2, flexRestTotal: 2 }),
        goals: z.array(z.record(z.unknown())).min(1),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          monthId: { type: 'string', pattern: '^\\d{4}-\\d{2}$' },
          restStrategy: {
            type: 'object',
            properties: {
              cycleStudy: { type: 'integer', default: 5 },
              cycleRest: { type: 'integer', default: 2 },
              flexRestTotal: { type: 'integer', default: 2 },
            },
          },
          goals: {
            type: 'array',
            minItems: 1,
            items: { type: 'object' },
            description: '目标数组，每项至少包含 subject（以及 type/total/done/deadline/successThreshold 等）',
          },
        },
        required: ['monthId', 'goals'],
      },
      write: true,
      handler: ({ monthId, restStrategy, goals }) => apiJson(
        `/api/month/${encodeURIComponent(monthId)}`,
        'POST',
        { restStrategy, goals },
      ),
    }),
    defineTool({
      name: 'plos_export_data',
      site: 'plos',
      title: 'PLOS 导出数据',
      description: '[PLOS] 导出指定月份或全部 PLOS 数据（JSON）。',
      schema: z.object({ monthId: monthIdSchema.optional() }),
      inputSchema: {
        type: 'object',
        properties: {
          monthId: { type: 'string', pattern: '^\\d{4}-\\d{2}$', description: '可选；不传则导出全部月份' },
        },
      },
      handler: ({ monthId }) => apiJson(monthId ? `/api/export/${encodeURIComponent(monthId)}` : '/api/export/all'),
    }),
  ];

  return {
    tools,
    async checkHealth() {
      try {
        await apiJson('/api/ping', 'GET', undefined, false);
        return { ok: true, toolCount: tools.length };
      } catch (err) {
        return { ok: false, toolCount: tools.length, error: err instanceof Error ? err.message : 'Health failed' };
      }
    },
  };
}
