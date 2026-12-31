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
import { createAlgomindAdapter } from './adapters/algomind.js';
import { createClawDropAdapter } from './adapters/clawdrop.js';
import { defineTool } from './adapters/helpers.js';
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
  toolCount: number;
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

  constructor(config: HubConfig, store: HubStore) {
    this.store = store;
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
        return {
          gateway: 'dkz-mcp',
          time: new Date().toISOString(),
          totalTools: statuses.reduce((acc, s) => acc + s.toolCount, 0) + 1,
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

  async listToolsFor(principal: Principal): Promise<UnifiedTool[]> {
    const all = await this.getAllTools(false);
    return all.filter((t) => this.canUseTool(principal, t));
  }

  async callToolFor(
    principal: Principal,
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpCallResult | null> {
    let visible = await this.listToolsFor(principal);
    let tool = visible.find((t) => t.name === name);
    if (!tool && (name.startsWith('nbd_') || name.startsWith('games_'))) {
      // Refresh proxy cache once on miss
      await this.getAllTools(true);
      visible = await this.listToolsFor(principal);
      tool = visible.find((t) => t.name === name);
    }
    if (!tool) return null;

    const started = Date.now();
    try {
      const result = await tool.execute(args, principal);
      this.store.recordAudit({
        principalKind: principal.kind,
        principalLabel: principal.label,
        toolName: tool.name,
        site: tool.site,
        ok: !result.isError,
        durationMs: Date.now() - started,
        errorCode: result.isError ? 'TOOL_ERROR' : null,
      });
      return result;
    } catch (err) {
      this.store.recordAudit({
        principalKind: principal.kind,
        principalLabel: principal.label,
        toolName: tool.name,
        site: tool.site,
        ok: false,
        durationMs: Date.now() - started,
        errorCode: 'EXCEPTION',
      });
      throw err;
    }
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
    }));
  }
}
