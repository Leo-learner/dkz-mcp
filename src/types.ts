export type SiteId = 'nbd' | 'games' | 'uf' | 'clawdrop' | 'plos' | 'algomind';
export type Scope = 'read' | 'write';

export const ALL_SITES: readonly SiteId[] = ['nbd', 'games', 'uf', 'clawdrop', 'plos', 'algomind'] as const;
export const ALL_SCOPES: readonly Scope[] = ['read', 'write'] as const;

export const SITE_META: Record<SiteId, { name: string; label: string; domain: string; prefix: string }> = {
  nbd: { name: 'NBD', label: 'NBD 没什么大不了', domain: 'https://nbd.dkz12345.com', prefix: 'nbd_' },
  games: { name: 'Game Hub', label: 'Game Hub 游戏大厅', domain: 'https://games.dkz12345.com', prefix: 'games_' },
  uf: { name: 'Unfortunately', label: 'Unfortunately 求职日志', domain: 'https://unfortunately.dkz12345.com', prefix: 'uf_' },
  clawdrop: { name: 'ClawDrop', label: 'ClawDrop 空间快传', domain: 'https://clawdrop.dkz12345.com', prefix: 'clawdrop_' },
  plos: { name: 'PLOS', label: 'PLOS 个人学习系统', domain: 'https://plos.dkz12345.com', prefix: 'plos_' },
  algomind: { name: 'AlgoMind', label: 'AlgoMind 决策算法库', domain: 'https://algomind.dkz12345.com', prefix: 'algomind_' },
};

export interface Principal {
  kind: 'api_key' | 'oauth';
  id: string;
  label: string;
  scopes: Scope[];
  sites: SiteId[];
}

export interface ToolAnnotation {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface UnifiedTool {
  name: string;
  site: SiteId | 'hub';
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotation;
  requiresWrite: boolean;
  execute: (args: Record<string, unknown>, principal: Principal) => Promise<McpCallResult>;
  /** Present on consolidated group tools: action -> underlying flat tool name. */
  actions?: Array<{ action: string; tool: string }>;
  /** Present on consolidated group tools: resolve `action` to the concrete flat tool. */
  dispatch?: (args: Record<string, unknown>) => DispatchResult;
}

/** Resolution of a grouped call to the concrete flat tool. */
export type DispatchResult =
  | { ok: true; target: UnifiedTool; args: Record<string, unknown> }
  | { ok: false; error: string };

export interface UnifiedPrompt {
  name: string;
  site: SiteId | 'hub';
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
  requiresWrite?: boolean;
  get: (args: Record<string, string>) => Promise<{
    description?: string;
    messages: Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>;
  }>;
}

export interface UnifiedResource {
  uri: string;
  site: SiteId | 'hub';
  name: string;
  description?: string;
  mimeType?: string;
  read: () => Promise<{ contents: Array<{ uri: string; mimeType?: string; text: string }> }>;
}

export interface McpCallResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}
