import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { HubConfig } from './config.js';
import type { HubStore } from './db.js';
import { createAuthGate } from './dkz-gate/dkz-gate.js';
import { handleStatelessMcpHttp } from './mcp.js';
import { registerOAuthRoutes } from './oauth.js';
import { UnifiedRegistry } from './registry.js';
import { ALL_SITES, SITE_META } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', '..', 'public');

export interface HubAppBundle {
  app: Express;
  registry: UnifiedRegistry;
}

export function createHubApp(config: HubConfig, store: HubStore): HubAppBundle {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const registry = new UnifiedRegistry(config, store);
  const authGate = config.authPublicKeyPem && config.ownerUserId
    ? createAuthGate({
        jwtKey: config.authPublicKeyPem,
        siteOrigin: new URL(config.publicBaseUrl).origin,
        issuer: config.authIssuer,
      })
    : null;

  const csp = [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "style-src 'self'",
    "script-src 'self'",
    "img-src 'self' data:",
    `connect-src 'self' ${config.authIssuer}`,
  ].join('; ');

  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy': csp,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    next();
  });

  app.use(express.json({ limit: '512kb' }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));

  const requireOwner = (req: Request, res: Response, next: NextFunction): void => {
    if (!authGate) {
      res.status(503).json({ ok: false, error: 'Owner SSO is not configured' });
      return;
    }
    const result = authGate.requireOwner(
      { authorization: req.get('authorization') },
      { ownerUserId: config.ownerUserId, site: 'clawdrop', bearerOnly: true },
    );
    if (result.ok) {
      next();
      return;
    }
    if (result.status === 401) {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }
    res.status(403).json({
      ok: false,
      error: 'Forbidden',
      code: result.reason === 'not-owner' ? 'NOT_OWNER' : 'REAUTH_REQUIRED',
    });
  };

  // Health & public config
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, service: 'dkz-mcp', time: new Date().toISOString() });
  });

  app.get('/api/config', (_req, res) => {
    res.json({
      ok: true,
      publicBaseUrl: config.publicBaseUrl,
      mcpEndpoint: `${config.publicBaseUrl}/mcp`,
      authUrl: config.authIssuer,
      sites: ALL_SITES.map((id) => ({ id, ...SITE_META[id] })),
    });
  });

  // OAuth 2.1 + discovery + consent APIs
  registerOAuthRoutes(app, config, store, requireOwner);

  // Unified Streamable HTTP MCP Endpoint (Bearer API key OR OAuth access token)
  const mcpResource = `${config.publicBaseUrl}/mcp`;
  const wwwAuthChallenge = `Bearer resource_metadata="${config.publicBaseUrl}/.well-known/oauth-protected-resource/mcp", scope="read write"`;

  app.all('/mcp', async (req, res, next) => {
    const authHeader = req.get('authorization') || '';
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    const principal = match ? store.authenticateBearer(match[1].trim(), mcpResource) : null;

    if (!principal) {
      res.set('WWW-Authenticate', wwwAuthChallenge);
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }

    if (req.method !== 'POST') {
      res.set('Allow', 'POST');
      res.status(405).json({ ok: false, error: 'Method Not Allowed; use POST /mcp' });
      return;
    }

    try {
      await handleStatelessMcpHttp(registry, principal, req, res);
    } catch (err) {
      next(err);
    }
  });

  // Owner Web Console APIs
  app.get('/api/hub/overview', requireOwner, async (_req, res, next) => {
    try {
      const sites = await registry.getSiteStatuses();
      const allTools = await registry.getAllTools(false);
      const exposedTools = await registry.getExposedTools(false);
      res.set('Cache-Control', 'no-store').json({
        ok: true,
        mcpEndpoint: mcpResource,
        toolLayout: registry.toolLayout,
        totalTools: exposedTools.length,
        totalOperations: allTools.length,
        sites,
        tools: exposedTools.map((t) => ({
          name: t.name,
          site: t.site,
          description: t.description,
          requiresWrite: t.requiresWrite,
          ...(t.actions ? { actions: t.actions.map((a) => a.action) } : {}),
        })),
        apiKeys: store.listApiKeys(),
        oauthGrants: store.listOAuthGrants(),
        auditLogs: store.listAuditLogs(40),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/hub/keys', requireOwner, (req, res) => {
    const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80) {
      return res.status(400).json({ ok: false, error: '请填写 1–80 字符的密钥名称。' });
    }
    const scopes = Array.isArray(body.scopes) ? (body.scopes as string[]) : ['read', 'write'];
    const sites = Array.isArray(body.sites) ? (body.sites as string[]) : [...ALL_SITES];
    const expiresInDays = body.expiresInDays === null || body.expiresInDays === undefined || body.expiresInDays === ''
      ? null
      : Number(body.expiresInDays);
    if (expiresInDays !== null && (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 3650)) {
      return res.status(400).json({ ok: false, error: '有效期须为 1–3650 天或永久。' });
    }
    const created = store.createApiKey({ name, scopes, sites, expiresInDays });
    return res.status(201).set('Cache-Control', 'no-store').json({
      ok: true,
      rawKey: created.rawKey,
      key: created.record,
    });
  });

  app.delete('/api/hub/keys/:id', requireOwner, (req, res) => {
    const revoked = store.revokeApiKey(String(req.params.id));
    if (!revoked) return res.status(404).json({ ok: false, error: '密钥不存在或已撤销' });
    return res.json({ ok: true });
  });

  app.delete('/api/hub/grants/:id', requireOwner, (req, res) => {
    const revoked = store.revokeOAuthGrant(String(req.params.id));
    if (!revoked) return res.status(404).json({ ok: false, error: '授权不存在或已断开' });
    return res.json({ ok: true });
  });

  // Static Crystal Liquid Glass Console + OAuth Consent SPA
  app.use(express.static(PUBLIC_DIR, { maxAge: '5m' }));
  app.get('/oauth/consent', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[dkz-mcp] unhandled error:', err instanceof Error ? err.message : err);
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: 'Internal server error' });
    }
  });

  return { app, registry };
}
