import { z } from "zod";
import type { UnifiedTool } from "../types.js";
import { defineTool, jsonHttpRequest } from "./helpers.js";

const categorySchema = z.enum(["timing", "attention", "risk", "prediction"]);
const slugSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const clientRequestIdSchema = z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]{8,64}$/);

export interface AlgomindAdapter {
  tools: UnifiedTool[];
  checkHealth(): Promise<{ ok: boolean; toolCount: number; error?: string }>;
}

export function createAlgomindAdapter(opts: {
  baseUrl: string;
  token: string;
}): AlgomindAdapter {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");

  function headers(): Record<string, string> {
    if (!opts.token) {
      throw new Error("ALGOMIND_MCP_TOKEN is not configured");
    }
    return { Authorization: `Bearer ${opts.token}` };
  }

  const tools: UnifiedTool[] = [
    defineTool({
      name: "algomind_get_context",
      site: "algomind",
      title: "获取 AlgoMind 上下文",
      description:
        "[AlgoMind] 返回当前令牌权限、分类枚举、已发布/草稿模型数、使用记录总数以及推荐调用流程。每次对话首次查模型或提议新模型前先调用。",
      schema: z.object({}),
      inputSchema: { type: "object", additionalProperties: false, properties: {}, required: [] },
      handler: async () =>
        jsonHttpRequest({
          url: `${baseUrl}/api/mcp/v1/context`,
          method: "GET",
          headers: headers(),
        }),
    }),

    defineTool({
      name: "algomind_get_catalog",
      site: "algomind",
      title: "获取决策模型轻量目录",
      description:
        "[AlgoMind] 返回全量轻量决策模型目录（slug、名称、别名、分类、一句话口诀、触发信号）。请由你（调用方 Agent）自行完成语义匹配，选中 1~3 个最贴切的 slug 后再调用 algomind_lookup_models。",
      schema: z.object({
        includeDrafts: z.boolean().default(true),
      }),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          includeDrafts: { type: "boolean", default: true, description: "是否包含草稿箱里的模型，默认 true" },
        },
        required: [],
      },
      handler: async (args) =>
        jsonHttpRequest({
          url: `${baseUrl}/api/mcp/v1/catalog?includeDrafts=${args.includeDrafts ? "true" : "false"}`,
          method: "GET",
          headers: headers(),
        }),
    }),

    defineTool({
      name: "algomind_lookup_models",
      site: "algomind",
      title: "按 slug 拉取模型详情并记录问题",
      description:
        "[AlgoMind] 按 slug 或 id 拉取决策模型完整规则、触发信号与失效边界。当是为了回答用户的现实困惑而检索时，务必传入 question（用户原话）和可选 resolutionSummary，系统会自动把这次问题挂到对应模型的「使用记录」下（默认私密仅所有者可见）。",
      schema: z.object({
        slugs: z.array(z.string().trim().min(1)).max(10).optional(),
        ids: z.array(z.string().trim().min(1)).max(10).optional(),
        question: z.string().trim().min(1).max(4000).optional(),
        resolutionSummary: z.string().trim().max(4000).optional(),
        relevanceNotes: z.record(z.string(), z.string().max(500)).optional(),
        includeDrafts: z.boolean().default(true),
        clientRequestId: clientRequestIdSchema.optional(),
      }),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          slugs: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 10, description: "模型 slug 列表（来自 algomind_get_catalog）" },
          ids: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 10, description: "模型 ID 列表（可选）" },
          question: { type: "string", minLength: 1, maxLength: 4000, description: "用户当前遇到的具体困惑；传入后自动记入对应模型的使用记录" },
          resolutionSummary: { type: "string", maxLength: 4000, description: "可选：你给出的核心结论或建议摘要" },
          relevanceNotes: { type: "object", additionalProperties: { type: "string" }, description: "可选：按 slug 键入每个模型命中该问题的简短原因" },
          includeDrafts: { type: "boolean", default: true },
          clientRequestId: { type: "string", minLength: 8, maxLength: 64, pattern: "^[A-Za-z0-9_-]{8,64}$", description: "可选幂等请求编号（建议 UUID）" },
        },
        required: [],
      },
      handler: async (args) =>
        jsonHttpRequest({
          url: `${baseUrl}/api/mcp/v1/lookup`,
          method: "POST",
          headers: headers(),
          json: args,
        }),
    }),

    defineTool({
      name: "algomind_search_models",
      site: "algomind",
      title: "关键词检索决策模型",
      description:
        "[AlgoMind] 按关键词和分类检索决策模型。如果提供了 question（或 recordQuery=true），会把检索记录自动存入使用记录（未命中也会标记 unmatched 供站长补库）。",
      schema: z.object({
        q: z.string().max(200).optional(),
        category: categorySchema.optional(),
        question: z.string().trim().min(1).max(4000).optional(),
        recordQuery: z.boolean().default(false),
        resolutionSummary: z.string().max(4000).optional(),
        includeDrafts: z.boolean().default(true),
        clientRequestId: clientRequestIdSchema.optional(),
      }),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          q: { type: "string", maxLength: 200, description: "关键词，空格分隔表示同时包含" },
          category: { type: "string", enum: ["timing", "attention", "risk", "prediction"], description: "timing=择机与止损，attention=空间与调度，risk=风控与博弈，prediction=预测与沟通" },
          question: { type: "string", minLength: 1, maxLength: 4000, description: "可选：用户的原始困惑；传入即自动记录到命中模型的使用记录下" },
          recordQuery: { type: "boolean", default: false },
          resolutionSummary: { type: "string", maxLength: 4000 },
          includeDrafts: { type: "boolean", default: true },
          clientRequestId: { type: "string", minLength: 8, maxLength: 64, pattern: "^[A-Za-z0-9_-]{8,64}$" },
        },
        required: [],
      },
      handler: async (args) =>
        jsonHttpRequest({
          url: `${baseUrl}/api/mcp/v1/search`,
          method: "POST",
          headers: headers(),
          json: args,
        }),
    }),

    defineTool({
      name: "algomind_create_model_draft",
      site: "algomind",
      title: "提交新决策模型草稿",
      description:
        "[AlgoMind] 向模型库提交一个新决策模型。Agent 新建的模型默认进入「草稿箱」，需管理员在网页确认后公开展示。需提供唯一 clientRequestId 保证幂等。",
      write: true,
      idempotent: true,
      schema: z.object({
        clientRequestId: clientRequestIdSchema,
        title: z.string().trim().min(1).max(100),
        slug: slugSchema.optional(),
        aliases: z.array(z.string()).max(10).optional(),
        category: categorySchema,
        oneLiner: z.string().trim().min(1).max(200),
        ruleMarkdown: z.string().trim().min(1).max(10000),
        applicableScenarios: z.string().trim().min(1).max(3000),
        triggerSignals: z.array(z.string()).max(12).optional(),
        failureBoundaries: z.string().max(3000).optional(),
        relatedSlugs: z.array(z.string()).max(12).optional(),
      }),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          clientRequestId: { type: "string", minLength: 8, maxLength: 64, pattern: "^[A-Za-z0-9_-]{8,64}$" },
          title: { type: "string", minLength: 1, maxLength: 100 },
          slug: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" },
          aliases: { type: "array", items: { type: "string" }, maxItems: 10 },
          category: { type: "string", enum: ["timing", "attention", "risk", "prediction"] },
          oneLiner: { type: "string", minLength: 1, maxLength: 200 },
          ruleMarkdown: { type: "string", minLength: 1, maxLength: 10000 },
          applicableScenarios: { type: "string", minLength: 1, maxLength: 3000 },
          triggerSignals: { type: "array", items: { type: "string" }, maxItems: 12 },
          failureBoundaries: { type: "string", maxLength: 3000 },
          relatedSlugs: { type: "array", items: { type: "string" }, maxItems: 12 },
        },
        required: ["clientRequestId", "title", "category", "oneLiner", "ruleMarkdown", "applicableScenarios"],
      },
      handler: async (args) =>
        jsonHttpRequest({
          url: `${baseUrl}/api/mcp/v1/drafts`,
          method: "POST",
          headers: headers(),
          json: args,
        }),
    }),

    defineTool({
      name: "algomind_update_model_draft",
      site: "algomind",
      title: "更新草稿模型",
      description:
        "[AlgoMind] 更新草稿箱（status=draft）里的模型内容。已公开（published）的模型无法通过 MCP 修改，会返回 CANNOT_EDIT_PUBLISHED。",
      write: true,
      idempotent: true,
      schema: z.object({
        id: z.string().trim().min(1),
        title: z.string().trim().min(1).max(100).optional(),
        slug: slugSchema.optional(),
        aliases: z.array(z.string()).max(10).optional(),
        category: categorySchema.optional(),
        oneLiner: z.string().trim().min(1).max(200).optional(),
        ruleMarkdown: z.string().trim().min(1).max(10000).optional(),
        applicableScenarios: z.string().trim().min(1).max(3000).optional(),
        triggerSignals: z.array(z.string()).max(12).optional(),
        failureBoundaries: z.string().max(3000).optional(),
        relatedSlugs: z.array(z.string()).max(12).optional(),
      }),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1 },
          title: { type: "string", minLength: 1, maxLength: 100 },
          slug: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" },
          aliases: { type: "array", items: { type: "string" }, maxItems: 10 },
          category: { type: "string", enum: ["timing", "attention", "risk", "prediction"] },
          oneLiner: { type: "string", minLength: 1, maxLength: 200 },
          ruleMarkdown: { type: "string", minLength: 1, maxLength: 10000 },
          applicableScenarios: { type: "string", minLength: 1, maxLength: 3000 },
          triggerSignals: { type: "array", items: { type: "string" }, maxItems: 12 },
          failureBoundaries: { type: "string", maxLength: 3000 },
          relatedSlugs: { type: "array", items: { type: "string" }, maxItems: 12 },
        },
        required: ["id"],
      },
      handler: async (args) => {
        const { id, ...rest } = args;
        return jsonHttpRequest({
          url: `${baseUrl}/api/mcp/v1/drafts/${encodeURIComponent(id)}`,
          method: "PATCH",
          headers: headers(),
          json: rest,
        });
      },
    }),

    defineTool({
      name: "algomind_list_usage_logs",
      site: "algomind",
      title: "回看历史查询记录",
      description:
        "[AlgoMind] 回看通过站内 AI 或 MCP 触发的历史查询问题记录，支持按模型 slug、来源或「未命中缺口」过滤。",
      schema: z.object({
        modelSlug: z.string().optional(),
        source: z.enum(["web_ai", "mcp"]).optional(),
        unmatchedOnly: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          modelSlug: { type: "string" },
          source: { type: "string", enum: ["web_ai", "mcp"] },
          unmatchedOnly: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        },
        required: [],
      },
      handler: async (args) => {
        const qs = new URLSearchParams();
        if (args.modelSlug) qs.set("modelSlug", args.modelSlug);
        if (args.source) qs.set("source", args.source);
        if (args.unmatchedOnly) qs.set("unmatchedOnly", "true");
        if (args.limit) qs.set("limit", String(args.limit));
        const query = qs.toString();
        return jsonHttpRequest({
          url: `${baseUrl}/api/mcp/v1/usage-logs${query ? `?${query}` : ""}`,
          method: "GET",
          headers: headers(),
        });
      },
    }),
  ];

  async function checkHealth(): Promise<{ ok: boolean; toolCount: number; error?: string }> {
    try {
      await jsonHttpRequest({
        url: `${baseUrl}/api/mcp/v1/context`,
        method: "GET",
        headers: headers(),
        timeoutMs: 6000,
      });
      return { ok: true, toolCount: tools.length };
    } catch (err) {
      return {
        ok: false,
        toolCount: tools.length,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return { tools, checkHealth };
}
