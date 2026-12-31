import { z } from 'zod';
import type { HubConfig } from './config.js';
import type { HubStore } from './db.js';
import { createOwnerJwtSigner } from './signer.js';
import {
  ALL_SITES,
  SITE_META,
  type McpCallResult,
  type Principal,
  type SiteId,
  type UnifiedPrompt,
  type UnifiedResource,
  type UnifiedTool,
} from './types.js';
import { consolidateTools, type ToolLayout } from './consolidate.js';
import { createAlgomindAdapter } from './adapters/algomind.js';
import { createClawDropAdapter } from './adapters/clawdrop.js';
import { defineTool, errResult } from './adapters/helpers.js';
import { createMcpProxyAdapter } from './adapters/mcp-proxy.js';
import { createPlosAdapter } from './adapters/plos.js';
import { createUnfortunatelyAdapter } from './adapters/unfortunately.js';

export interface SiteStatus {
  id: SiteId;
  name: string;
  label: string;
  domain: string;
  prefix: string;
  ok: boolean;
  /** Tools exposed to MCP clients for this site (after consolidation). */
  toolCount: number;
  /** Underlying fine-grained operations (original flat tools). */
  operationCount: number;
  error?: string;
}

export class UnifiedRegistry {
  private readonly store: HubStore;
  private readonly nbdProxy;
  private readonly gamesProxy;
  private readonly ufAdapter;
  private readonly clawdropAdapter;
  private readonly plosAdapter;
  private readonly algomindAdapter;
  private readonly hubTool: UnifiedTool;
  readonly toolLayout: ToolLayout;
  private exposedCache: { flat: UnifiedTool[]; exposed: UnifiedTool[] } | null = null;

  constructor(config: HubConfig, store: HubStore) {
    this.store = store;
    this.toolLayout = config.toolLayout ?? 'compact';
    const signer = createOwnerJwtSigner({
      privateKeyPem: config.authPrivateKeyPem,
      publicKeyPem: config.authPublicKeyPem,
      issuer: config.authIssuer,
      ownerUserId: config.ownerUserId,
      ownerUsername: config.ownerUsername,
    });

    this.nbdProxy = createMcpProxyAdapter({
      site: 'nbd',
      prefix: 'nbd_',
      url: config.upstreams.nbd.url,
      hostHeader: config.upstreams.nbd.hostHeader,
      token: config.upstreams.nbd.token,
    });

    this.gamesProxy = createMcpProxyAdapter({
      site: 'games',
      prefix: 'games_',
      url: config.upstreams.games.url,
      hostHeader: config.upstreams.games.hostHeader,
      token: config.upstreams.games.token,
    });

    this.ufAdapter = createUnfortunatelyAdapter({
      baseUrl: config.upstreams.uf.baseUrl,
      origin: config.upstreams.uf.origin,
      adminKey: config.upstreams.uf.adminKey,
      signer,
    });

    this.clawdropAdapter = createClawDropAdapter({
      baseUrl: config.upstreams.clawdrop.baseUrl,
      origin: config.upstreams.clawdrop.origin,
      signer,
    });

    this.plosAdapter = createPlosAdapter({
      baseUrl: config.upstreams.plos.baseUrl,
      origin: config.upstreams.plos.origin,
      signer,
    });

    this.algomindAdapter = createAlgomindAdapter({
      baseUrl: config.upstreams.algomind.baseUrl,
      token: config.upstreams.algomind.token,
    });

    this.hubTool = defineTool({
      name: 'dkz_hub_status',
      site: 'hub',
      title: 'DKZ 统一 MCP 网关总览',
      description: '检查 dkz12345.com 全部 6 个子站（NBD、Game Hub、Unfortunately、ClawDrop、PLOS、AlgoMind）的实时连通状态与可用工具数量。',
      schema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const statuses = await this.getSiteStatuses();
        const flat = await this.getAllTools(false);
        return {
          gateway: 'dkz-mcp',
          time: new Date().toISOString(),
          toolLayout: this.toolLayout,
          totalTools: this.exposeTools(flat).length,
          totalOperations: flat.length,
          sites: statuses,
        };
      },
    });
  }

  private canAccessSite(principal: Principal, site: SiteId | 'hub'): boolean {
    if (site === 'hub') return true;
    return principal.sites.includes(site);
  }

  private canUseTool(principal: Principal, tool: UnifiedTool): boolean {
    if (!this.canAccessSite(principal, tool.site)) return false;
    if (tool.requiresWrite && !principal.scopes.includes('write')) return false;
    if (!tool.requiresWrite && tool.site !== 'hub' && !principal.scopes.includes('read')) {
      // Allow nbd_get_context for write-only tokens just like upstream NBD
      if (tool.name === 'nbd_get_context' && principal.scopes.includes('write')) return true;
      return false;
    }
    return true;
  }

  /** Original fine-grained tools from all adapters (execution backend). */
  async getAllTools(forceRefresh = false): Promise<UnifiedTool[]> {
    const [nbdTools, gamesTools] = await Promise.all([
      this.nbdProxy.getTools(forceRefresh),
      this.gamesProxy.getTools(forceRefresh),
    ]);
    return [
      this.hubTool,
      ...nbdTools,
      ...gamesTools,
      ...this.ufAdapter.tools,
      ...this.clawdropAdapter.tools,
      ...this.plosAdapter.tools,
      ...this.algomindAdapter.tools,
    ];
  }

  /** Apply the configured layout; memoized on the identity of the flat tools. */
  private exposeTools(flat: UnifiedTool[]): UnifiedTool[] {
    if (this.toolLayout === 'legacy') return flat;
    const cached = this.exposedCache;
    if (cached && cached.flat.length === flat.length && cached.flat.every((t, i) => t === flat[i])) {
      return cached.exposed;
    }
    const exposed = consolidateTools(flat);
    this.exposedCache = { flat, exposed };
    return exposed;
  }

  /** Tools listed to MCP clients (compact groups by default). */
  async getExposedTools(forceRefresh = false): Promise<UnifiedTool[]> {
    return this.exposeTools(await this.getAllTools(forceRefresh));
  }

  async listToolsFor(principal: Principal): Promise<UnifiedTool[]> {
    const exposed = await this.getExposedTools(false);
    return exposed.filter((t) => this.canUseTool(principal, t));
  }

  /**
   * Find a callable tool by name: exposed tools first, then the original flat
   * names (hidden legacy aliases, still permission-checked).
   */
  private async findCallable(principal: Principal, name: string, forceRefresh: boolean): Promise<UnifiedTool | undefined> {
    const flat = await this.getAllTools(forceRefresh);
    const permitted = (t: UnifiedTool) => t.name === name && this.canUseTool(principal, t);
    return this.exposeTools(flat).find(permitted) ?? flat.find(permitted);
  }

  async callToolFor(
    principal: Principal,
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpCallResult | null> {
    const isProxied = name.startsWith('nbd_') || name.startsWith('games_');
    let tool = await this.findCallable(principal, name, false);
    if (!tool && isProxied) {
      // Refresh proxy cache once on miss
      tool = await this.findCallable(principal, name, true);
    }
    if (!tool) return null;

    let target = tool;
    let targetArgs = args;
    if (tool.dispatch) {
      let resolved = tool.dispatch(args);
      if (!resolved.ok && isProxied && typeof args?.action === 'string' && args.action.length > 0) {
        // Upstream may have added a new operation since the cache was built
        const refreshed = await this.findCallable(principal, name, true);
        if (refreshed?.dispatch) resolved = refreshed.dispatch(args);
      }
      if (!resolved.ok) {
        this.audit(principal, tool, false, 0, 'BAD_ACTION');
        return errResult(resolved.error);
      }
      if (!this.canUseTool(principal, resolved.target)) {
        this.audit(principal, resolved.target, false, 0, 'FORBIDDEN');
        return errResult(`Action not permitted for this credential: ${resolved.target.name}`);
      }
      target = resolved.target;
      targetArgs = resolved.args;
    }

    const started = Date.now();
    try {
      const result = await target.execute(targetArgs, principal);
      this.audit(principal, target, !result.isError, Date.now() - started, result.isError ? 'TOOL_ERROR' : null);
      return result;
    } catch (err) {
      this.audit(principal, target, false, Date.now() - started, 'EXCEPTION');
      throw err;
    }
  }

  private audit(principal: Principal, tool: UnifiedTool, ok: boolean, durationMs: number, errorCode: string | null): void {
    this.store.recordAudit({
      principalKind: principal.kind,
      principalLabel: principal.label,
      toolName: tool.name,
      site: tool.site,
      ok,
      durationMs,
      errorCode,
    });
  }

  async listPromptsFor(principal: Principal): Promise<UnifiedPrompt[]> {
    const [nbdPrompts, gamesPrompts] = await Promise.all([
      this.canAccessSite(principal, 'nbd') ? this.nbdProxy.getPrompts(false) : Promise.resolve([]),
      this.canAccessSite(principal, 'games') ? this.gamesProxy.getPrompts(false) : Promise.resolve([]),
    ]);
    return [...nbdPrompts, ...gamesPrompts];
  }

  async listResourcesFor(principal: Principal): Promise<UnifiedResource[]> {
    const [nbdRes, gamesRes] = await Promise.all([
      this.canAccessSite(principal, 'nbd') ? this.nbdProxy.getResources(false) : Promise.resolve([]),
      this.canAccessSite(principal, 'games') ? this.gamesProxy.getResources(false) : Promise.resolve([]),
    ]);
    return [...nbdRes, ...gamesRes];
  }

  async getSiteStatuses(): Promise<SiteStatus[]> {
    const [nbd, games, uf, clawdrop, plos, algomind] = await Promise.all([
      this.nbdProxy.checkHealth(),
      this.gamesProxy.checkHealth(),
      this.ufAdapter.checkHealth(),
      this.clawdropAdapter.checkHealth(),
      this.plosAdapter.checkHealth(),
      this.algomindAdapter.checkHealth(),
    ]);
    const flat = await this.getAllTools(false);
    const exposed = this.exposeTools(flat);
    const map: Record<SiteId, { ok: boolean; toolCount: number; error?: string }> = {
      nbd,
      games,
      uf,
      clawdrop,
      plos,
      algomind,
    };
    return ALL_SITES.map((id) => ({
      id,
      ...SITE_META[id],
      ...map[id],
      toolCount: exposed.filter((t) => t.site === id).length,
      operationCount: flat.filter((t) => t.site === id).length,
    }));
  }
}
