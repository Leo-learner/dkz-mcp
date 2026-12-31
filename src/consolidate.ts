/**
 * Tool consolidation layer.
 *
 * The adapters (local REST adapters + upstream MCP proxies) still produce the
 * original fine-grained "flat" tools (e.g. `uf_get_application`). Exposing all
 * of them (71+) to MCP clients bloats the context window and hurts tool
 * selection, so by default the gateway groups them into a small set of
 * action-dispatch tools (e.g. `uf_query` with `action: "get_application"`).
 *
 * Design rules:
 * - Every group is homogeneous in permission (all read or all write) so scope
 *   filtering and `readOnlyHint` stay exact. A member whose write-ness does not
 *   match its group (e.g. an upstream annotation changed) is NOT merged and is
 *   exposed as a standalone tool instead.
 * - `action` values are the original tool names without the site prefix, so
 *   cross-references inside upstream descriptions ("先用 get_moment …") still
 *   make sense, and the legacy flat name maps 1:1 (`<prefix><action>`).
 * - Flat tools stay callable by their old names (hidden aliases) for scripts
 *   and clients that hard-coded them.
 * - Unknown / new upstream tools that are not listed in any group pass through
 *   unchanged. Pure compatibility stubs (HIDDEN_TOOLS) are not listed at all.
 */
import { errResult } from './adapters/helpers.js';
import { SITE_META, type DispatchResult, type SiteId, type ToolAnnotation, type UnifiedTool } from './types.js';

export type ToolLayout = 'compact' | 'legacy';

export interface ToolGroupSpec {
  name: string;
  site: SiteId;
  title: string;
  summary: string;
  write: boolean;
  /** Flat tool names (with site prefix), in the order they should be listed. */
  members: string[];
}

export const TOOL_GROUPS: readonly ToolGroupSpec[] = [
  // ---------------------------------------------------------------- NBD
  {
    name: 'nbd_query',
    site: 'nbd',
    title: 'NBD 查询与回看',
    summary: '[NBD] 只读查询：搜索/读取记下的事、规律洞察和经验库。新记一件事用 nbd_record_moment；首次使用先调 nbd_get_context。',
    write: false,
    members: ['nbd_search_moments', 'nbd_get_moment', 'nbd_get_insights', 'nbd_list_lessons'],
  },
  {
    name: 'nbd_follow_up',
    site: 'nbd',
    title: 'NBD 后续跟进',
    summary: '[NBD] 对已记下的事做后续处理：补记、「后来的我」回看反思、24 小时内更正，以及沉淀经验。',
    write: true,
    members: ['nbd_add_note', 'nbd_add_reflection', 'nbd_correct_moment', 'nbd_create_lesson'],
  },
  // ---------------------------------------------------------------- Game Hub
  {
    name: 'games_query',
    site: 'games',
    title: 'Game Hub 查询与诊断',
    summary: '[GAMES] 只读查询：站点状态、游戏/版本、玩家、备份校验、MCP 操作日志与网站服务日志。',
    write: false,
    members: [
      'games_get_site_status',
      'games_list_games',
      'games_get_game',
      'games_list_players',
      'games_list_backups',
      'games_verify_backup',
      'games_read_audit_log',
      'games_read_service_logs',
    ],
  },
  {
    name: 'games_manage_game',
    site: 'games',
    title: 'Game Hub 游戏管理',
    summary: '[GAMES] 游戏的创建、资料修改、上传准备、发布/回滚与下架。发布与下架会立即影响所有玩家。',
    write: true,
    members: ['games_create_game', 'games_update_game', 'games_prepare_game_upload', 'games_publish_game', 'games_unpublish_game'],
  },
  {
    name: 'games_admin',
    site: 'games',
    title: 'Game Hub 站点运维与玩家安全',
    summary: '[GAMES] 站点运维（创建备份、重启网站 API）与玩家账号安全（重置密码、撤销会话）。只在用户明确要求时调用。',
    write: true,
    members: ['games_create_backup', 'games_restart_website', 'games_reset_player_password', 'games_revoke_player_sessions'],
  },
  // ---------------------------------------------------------------- Unfortunately
  {
    name: 'uf_query',
    site: 'uf',
    title: 'Unfortunately 查询',
    summary: '[Unfortunately] 只读查询：账号权限、投递统计、投递列表/单条/全量导出，以及公开留言与回复。',
    write: false,
    members: [
      'uf_get_account_status',
      'uf_get_application_stats',
      'uf_list_applications',
      'uf_get_application',
      'uf_export_applications',
      'uf_list_comments',
      'uf_list_replies',
    ],
  },
  {
    name: 'uf_manage_application',
    site: 'uf',
    title: 'Unfortunately 投递记录增改删',
    summary: '[Unfortunately] 新增、修改（乐观锁 version）或删除求职投递记录。修改/删除前先用 uf_query 的 get_application 取最新 version。',
    write: true,
    members: ['uf_create_application', 'uf_update_application', 'uf_delete_application'],
  },
  {
    name: 'uf_manage_comment',
    site: 'uf',
    title: 'Unfortunately 留言管理',
    summary: '[Unfortunately] 发表公开留言、回复评论、站长删除评论。',
    write: true,
    members: ['uf_post_comment', 'uf_reply_to_comment', 'uf_delete_comment'],
  },
  // ---------------------------------------------------------------- ClawDrop
  {
    name: 'clawdrop_query',
    site: 'clawdrop',
    title: 'ClawDrop 查询',
    summary: '[ClawDrop] 只读查询：服务与空间状态、文件列表、文件详情、读取文本内容、查看文件的分享链接。',
    write: false,
    members: ['clawdrop_get_status', 'clawdrop_list_files', 'clawdrop_get_file', 'clawdrop_read_text_file', 'clawdrop_list_shares'],
  },
  {
    name: 'clawdrop_manage_file',
    site: 'clawdrop',
    title: 'ClawDrop 文件管理',
    summary: '[ClawDrop] 上传文本文件、重命名、删除文件、按天数清理旧文件（默认只预演）。',
    write: true,
    members: ['clawdrop_upload_text_file', 'clawdrop_rename_file', 'clawdrop_delete_file', 'clawdrop_cleanup_old_files'],
  },
  {
    name: 'clawdrop_share',
    site: 'clawdrop',
    title: 'ClawDrop 分享链接',
    summary: '[ClawDrop] 一键快传（24h 不限次）、创建自定义分享链接、撤销分享链接。',
    write: true,
    members: ['clawdrop_quick_share', 'clawdrop_create_share', 'clawdrop_revoke_share'],
  },
  // ---------------------------------------------------------------- PLOS
  {
    name: 'plos_query',
    site: 'plos',
    title: 'PLOS 查询',
    summary: '[PLOS] 只读查询：今日状态与计划、本月进度、月份列表、月份详情、数据导出。',
    write: false,
    members: ['plos_get_today', 'plos_get_progress', 'plos_list_months', 'plos_get_month', 'plos_export_data'],
  },
  {
    name: 'plos_manage',
    site: 'plos',
    title: 'PLOS 计划与汇报',
    summary: '[PLOS] 生成今日计划、使用灵活休息日、提交晚间汇报、保存月度计划。',
    write: true,
    members: ['plos_generate_plan', 'plos_use_flex_rest', 'plos_submit_report', 'plos_save_month'],
  },
  // ---------------------------------------------------------------- AlgoMind
  {
    name: 'algomind_query',
    site: 'algomind',
    title: 'AlgoMind 模型检索',
    summary: '[AlgoMind] 决策模型检索：轻量目录 → 按 slug 拉详情（可记录用户问题）、关键词检索、回看使用记录。首次使用先调 algomind_get_context。',
    write: false,
    members: ['algomind_get_catalog', 'algomind_lookup_models', 'algomind_search_models', 'algomind_list_usage_logs'],
  },
  {
    name: 'algomind_save_draft',
    site: 'algomind',
    title: 'AlgoMind 模型草稿',
    summary: '[AlgoMind] 新建或更新草稿箱里的决策模型（已公开的模型不能通过 MCP 修改）。',
    write: true,
    members: ['algomind_create_model_draft', 'algomind_update_model_draft'],
  },
];

/**
 * Operations not listed in the compact layout at all (still callable by their
 * flat name). Only for upstream compatibility stubs that do nothing useful.
 */
export const HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  'nbd_list_due_reviews', // NBD 自动回看排程已关闭，固定返回空列表
  'nbd_snooze_review', // NBD 自动回看排程已关闭，固定返回 NOT_SCHEDULED
]);

type JsonSchema = Record<string, unknown>;

function stripSiteTag(text: string): string {
  return text.replace(/^\[[^\]]+\]\s*/, '').trim();
}

function actionNameFor(toolName: string, site: SiteId): string {
  const prefix = SITE_META[site].prefix;
  return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
}

function schemaProps(schema: JsonSchema): Record<string, JsonSchema> | null {
  const props = schema.properties;
  return props && typeof props === 'object' && !Array.isArray(props) ? (props as Record<string, JsonSchema>) : null;
}

function schemaRequired(schema: JsonSchema): string[] {
  return Array.isArray(schema.required) ? (schema.required as unknown[]).filter((r): r is string => typeof r === 'string') : [];
}

/** Stable JSON for comparing two property schemas (description excluded). */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([k]) => k !== 'description' && k !== '$schema')
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function typesOf(schema: JsonSchema): string[] {
  if (typeof schema.type === 'string') return [schema.type];
  if (Array.isArray(schema.type)) return (schema.type as unknown[]).filter((t): t is string => typeof t === 'string');
  return [];
}

function buildGroupSchema(members: Array<{ action: string; tool: UnifiedTool }>): JsonSchema {
  const merged: Record<string, JsonSchema> = {};
  const usedBy: Record<string, string[]> = {};
  const descs: Record<string, Array<{ action: string; desc: string }>> = {};
  const conflicted = new Set<string>();

  for (const { action, tool } of members) {
    const props = schemaProps(tool.inputSchema) || {};
    for (const [key, raw] of Object.entries(props)) {
      if (key === 'action') continue; // reserved by the dispatcher
      const prop = { ...raw };
      delete prop.$schema;
      const rawDesc = typeof prop.description === 'string' ? prop.description.trim() : '';
      if (!merged[key]) {
        merged[key] = prop;
        usedBy[key] = [action];
        descs[key] = rawDesc ? [{ action, desc: rawDesc }] : [];
        continue;
      }
      usedBy[key].push(action);
      if (rawDesc) descs[key].push({ action, desc: rawDesc });
      if (canonical(merged[key]) !== canonical(prop)) {
        // Different constraints per action: keep only the common type (and
        // array `items`, required by strict JSON Schema clients) and let the
        // target tool validate.
        conflicted.add(key);
        const types = [...new Set([...typesOf(merged[key]), ...typesOf(prop)])];
        if (types.length === 1 && types[0] === 'array') {
          const prevItems = merged[key].items;
          const nextItems = prop.items;
          const items = prevItems && nextItems && canonical(prevItems) === canonical(nextItems) ? prevItems : {};
          merged[key] = { type: 'array', items };
        } else {
          merged[key] = types.length === 1 ? { type: types[0] } : types.length > 1 ? { type: types } : {};
        }
      }
    }
  }

  const allActions = members.map((m) => m.action);
  const properties: Record<string, JsonSchema> = {
    action: {
      type: 'string',
      enum: allActions,
      description: '要执行的操作（见工具说明）；其余参数按所选操作填写，与该操作无关的参数会被忽略。',
    },
  };
  for (const [key, prop] of Object.entries(merged)) {
    const scope = usedBy[key].length < allActions.length ? `[${usedBy[key].join('/')}] ` : '';
    const entries = descs[key] || [];
    const uniqueDescs = [...new Set(entries.map((d) => d.desc))];
    let desc = '';
    if (uniqueDescs.length === 1 && !(conflicted.has(key) && entries.length < usedBy[key].length)) {
      desc = uniqueDescs[0];
    } else if (uniqueDescs.length >= 1) {
      desc = entries.map((d) => `${d.action}: ${d.desc}`).join('；');
    }
    const note = conflicted.has(key) ? '（各操作约束不同，以对应操作说明为准）' : '';
    const fullDesc = `${scope}${desc}${note}`.trim();
    if (fullDesc) {
      properties[key] = { ...prop, description: fullDesc };
    } else {
      const { description: _drop, ...clean } = prop;
      properties[key] = clean;
    }
  }

  return { type: 'object', properties, required: ['action'] };
}

function buildGroupDescription(spec: ToolGroupSpec, members: Array<{ action: string; tool: UnifiedTool }>): string {
  const lines = members.map(({ action, tool }) => {
    const required = schemaRequired(tool.inputSchema).filter((r) => r !== 'action');
    const req = required.length ? `（必填：${required.join(', ')}）` : '';
    return `- ${action}：${stripSiteTag(tool.description)}${req}`;
  });
  return `${spec.summary}\n通过 action 选择操作：\n${lines.join('\n')}`;
}

function buildGroupAnnotations(spec: ToolGroupSpec, members: UnifiedTool[]): ToolAnnotation {
  return {
    title: spec.title,
    readOnlyHint: !spec.write,
    destructiveHint: members.some((t) => t.annotations?.destructiveHint === true),
    idempotentHint: members.every((t) => t.annotations?.idempotentHint === true),
    openWorldHint: members.some((t) => t.annotations?.openWorldHint === true),
  };
}

/** Keep only the arguments the target tool declares (when it declares any). */
function argsForTarget(target: UnifiedTool, args: Record<string, unknown>): Record<string, unknown> {
  const { action: _action, ...rest } = args;
  const props = schemaProps(target.inputSchema);
  if (!props) return rest;
  return Object.fromEntries(Object.entries(rest).filter(([k]) => Object.prototype.hasOwnProperty.call(props, k)));
}

export function createGroupTool(spec: ToolGroupSpec, memberTools: UnifiedTool[]): UnifiedTool {
  const members = memberTools.map((tool) => ({ action: actionNameFor(tool.name, spec.site), tool }));
  const byAction = new Map(members.map((m) => [m.action, m.tool]));
  const actionList = members.map((m) => m.action).join(', ');

  const dispatch = (args: Record<string, unknown>): DispatchResult => {
    const action = args?.action;
    if (typeof action !== 'string' || !action) {
      return { ok: false, error: `Missing "action". Valid actions for ${spec.name}: ${actionList}` };
    }
    // Accept the legacy prefixed form too (e.g. "uf_get_application").
    const target = byAction.get(action) || byAction.get(actionNameFor(action, spec.site));
    if (!target) {
      return { ok: false, error: `Unknown action "${action}" for ${spec.name}. Valid actions: ${actionList}` };
    }
    return { ok: true, target, args: argsForTarget(target, args) };
  };

  return {
    name: spec.name,
    site: spec.site,
    description: buildGroupDescription(spec, members),
    inputSchema: buildGroupSchema(members),
    annotations: buildGroupAnnotations(spec, memberTools),
    requiresWrite: spec.write,
    actions: members.map((m) => ({ action: m.action, tool: m.tool.name })),
    dispatch,
    execute: async (args, principal) => {
      const resolved = dispatch(args || {});
      if (!resolved.ok) return errResult(resolved.error);
      return resolved.target.execute(resolved.args, principal);
    },
  };
}

/**
 * Turn the flat tool list into the compact list exposed to MCP clients.
 * Order is preserved: a group appears where its first member appeared.
 */
export function consolidateTools(
  flat: UnifiedTool[],
  groups: readonly ToolGroupSpec[] = TOOL_GROUPS,
  hidden: ReadonlySet<string> = HIDDEN_TOOLS,
): UnifiedTool[] {
  const byName = new Map(flat.map((t) => [t.name, t]));
  const groupOf = new Map<string, UnifiedTool>();

  for (const spec of groups) {
    const members = spec.members
      .map((n) => byName.get(n))
      .filter((t): t is UnifiedTool => Boolean(t) && t!.site === spec.site && t!.requiresWrite === spec.write);
    if (!members.length) continue;
    const groupTool = createGroupTool(spec, members);
    for (const m of members) groupOf.set(m.name, groupTool);
  }

  const out: UnifiedTool[] = [];
  const emitted = new Set<string>();
  for (const tool of flat) {
    if (hidden.has(tool.name)) continue;
    const group = groupOf.get(tool.name);
    const next = group || tool;
    if (emitted.has(next.name)) continue;
    emitted.add(next.name);
    out.push(next);
  }
  return out;
}

export function parseToolLayout(value: string | undefined): ToolLayout {
  return value?.trim().toLowerCase() === 'legacy' ? 'legacy' : 'compact';
}
