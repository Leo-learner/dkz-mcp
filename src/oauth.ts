import crypto from 'node:crypto';
import type { Express, Request, Response, NextFunction } from 'express';
import type { HubConfig } from './config.js';
import { normalizeScopes, normalizeSites, type HubStore, type OAuthClientRow } from './db.js';
import { rawHttpRequest } from './adapters/helpers.js';

function isLoopbackUri(uriStr: string): boolean {
  try {
    const u = new URL(uriStr);
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
  } catch {
    return false;
  }
}

function isAllowedRedirectUri(uriStr: string, config: HubConfig): boolean {
  if (config.oauthAllowLoopbackRedirect && isLoopbackUri(uriStr)) return true;
  try {
    const u = new URL(uriStr);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return config.oauthAllowedRedirectHosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch {
    return false;
  }
}

function redirectUriMatches(candidate: string, registeredList: string[]): boolean {
  if (registeredList.includes(candidate)) return true;
  // RFC 8252: loopback redirect URIs may vary port
  if (isLoopbackUri(candidate)) {
    const c = new URL(candidate);
    return registeredList.some((reg) => {
      if (!isLoopbackUri(reg)) return false;
      const r = new URL(reg);
      return r.hostname === c.hostname && r.pathname === c.pathname;
    });
  }
  return false;
}

async function resolveCimdClient(
  clientId: string,
  config: HubConfig,
  store: HubStore,
): Promise<OAuthClientRow | null> {
  const cached = store.getOAuthClient(clientId);
  if (cached) {
    if (cached.source === 'dcr') return cached;
    if (Date.now() - Date.parse(cached.fetchedAt) < 24 * 3600_000) return cached;
  }

  let u: URL;
  try {
    u = new URL(clientId);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  const allowed = config.oauthAllowedClientHosts.some((h) => host === h || host.endsWith(`.${h}`));
  if (!allowed) return null;

  try {
    const res = await rawHttpRequest({
      url: clientId,
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'dkz-mcp/1.0' },
      timeoutMs: 5000,
    });
    if (res.status !== 200 || res.body.length > 8192) return null;
    const doc = JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
    if (doc.client_id !== clientId) return null;
    const redirectUris = Array.isArray(doc.redirect_uris)
      ? doc.redirect_uris.filter((r): r is string => typeof r === 'string')
      : [];
    if (!redirectUris.length) return null;
    const clientName = typeof doc.client_name === 'string' && doc.client_name.trim()
      ? doc.client_name.trim().slice(0, 120)
      : host;
    const row: OAuthClientRow = {
      clientId,
      clientName,
      redirectUris,
      source: 'cimd',
      fetchedAt: new Date().toISOString(),
    };
    store.upsertOAuthClient(row);
    return row;
  } catch {
    return null;
  }
}

export function registerOAuthRoutes(
  app: Express,
  config: HubConfig,
  store: HubStore,
  requireOwner: (req: Request, res: Response, next: NextFunction) => void,
): void {
  const issuer = config.publicBaseUrl;
  const mcpResource = `${issuer}/mcp`;

  // RFC 9728 Protected Resource Metadata (root + path variant)
  const prm = () => ({
    resource: mcpResource,
    authorization_servers: [issuer],
    scopes_supported: ['read', 'write'],
    bearer_methods_supported: ['header'],
    resource_name: 'DKZ12345 Unified MCP Hub',
  });
  app.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300').json(prm());
  });
  app.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300').json(prm());
  });

  // RFC 8414 Authorization Server Metadata (CIMD + DCR + PKCE S256)
  app.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300').json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      scopes_supported: ['read', 'write'],
    });
  });

  // RFC 7591 Dynamic Client Registration (public PKCE clients with allowlisted redirect URIs)
  app.post('/oauth/register', (req, res) => {
    const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {};
    const rawRedirects = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === 'string')
      : [];
    if (!rawRedirects.length || !rawRedirects.every((u) => isAllowedRedirectUri(u, config))) {
      return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must be allowlisted HTTPS or loopback URIs' });
    }
    const clientName = typeof body.client_name === 'string' && body.client_name.trim()
      ? body.client_name.trim().slice(0, 120)
      : 'MCP Client';
    const clientId = `dkzmcp_client_${crypto.randomBytes(16).toString('base64url')}`;
    const row: OAuthClientRow = {
      clientId,
      clientName,
      redirectUris: rawRedirects,
      source: 'dcr',
      fetchedAt: new Date().toISOString(),
    };
    store.upsertOAuthClient(row);
    return res.status(201).set('Cache-Control', 'no-store').json({
      client_id: clientId,
      client_name: clientName,
      redirect_uris: rawRedirects,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  });

  // Authorization endpoint: validates params, creates short-lived consent request, redirects to Crystal Glass consent UI
  app.get('/oauth/authorize', async (req, res) => {
    const responseType = String(req.query.response_type || '');
    const clientId = String(req.query.client_id || '').trim();
    const redirectUri = String(req.query.redirect_uri || '').trim();
    const codeChallenge = String(req.query.code_challenge || '').trim();
    const codeChallengeMethod = String(req.query.code_challenge_method || '');
    const state = String(req.query.state || '');
    const resource = String(req.query.resource || mcpResource).trim().replace(/\/+$/, '');
    const scopeParam = String(req.query.scope || 'read write').trim();

    if (responseType !== 'code') {
      return res.status(400).type('text/plain').send('Unsupported response_type (expected code)');
    }
    if (!clientId || !redirectUri) {
      return res.status(400).type('text/plain').send('Missing client_id or redirect_uri');
    }
    if (codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      return res.status(400).type('text/plain').send('PKCE S256 code_challenge is required');
    }
    if (resource !== mcpResource) {
      return res.status(400).type('text/plain').send(`Invalid resource (expected ${mcpResource})`);
    }

    const client = await resolveCimdClient(clientId, config, store);
    if (!client) {
      return res.status(400).type('text/plain').send('Unknown or disallowed OAuth client_id');
    }
    if (!isAllowedRedirectUri(redirectUri, config) || !redirectUriMatches(redirectUri, client.redirectUris)) {
      return res.status(400).type('text/plain').send('redirect_uri is not registered or allowed for this client');
    }

    const requestedScopes = normalizeScopes(scopeParam.split(/\s+/).filter(Boolean));
    const pending = store.createOAuthRequest({
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUri,
      codeChallenge,
      state,
      resource,
      requestedScopes,
    });

    return res.redirect(302, `/oauth/consent?req=${encodeURIComponent(pending.id)}`);
  });

  // Consent metadata API (Owner SSO only)
  app.get('/api/oauth/request/:id', requireOwner, (req, res) => {
    const pending = store.getOAuthRequest(String(req.params.id));
    if (!pending) {
      return res.status(404).json({ ok: false, error: '授权请求已过期或不存在，请从客户端重新发起连接。' });
    }
    return res.set('Cache-Control', 'no-store').json({
      ok: true,
      request: {
        id: pending.id,
        csrfToken: pending.csrfToken,
        clientId: pending.clientId,
        clientName: pending.clientName,
        redirectHost: new URL(pending.redirectUri).host,
        requestedScopes: pending.requestedScopes,
        resource: pending.resource,
        expiresAt: pending.expiresAt,
      },
    });
  });

  // Consent approval API (Owner SSO + CSRF)
  app.post('/api/oauth/approve', requireOwner, (req, res) => {
    const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {};
    const requestId = String(body.requestId || '');
    const csrfToken = String(body.csrfToken || '');
    const pending = store.getOAuthRequest(requestId);
    if (!pending || pending.csrfToken !== csrfToken) {
      return res.status(400).json({ ok: false, error: '授权请求无效或已过期。' });
    }

    const chosenScopes = normalizeScopes(Array.isArray(body.scopes) ? (body.scopes as string[]) : pending.requestedScopes);
    const chosenSites = normalizeSites(Array.isArray(body.sites) ? (body.sites as string[]) : undefined);
    store.consumeOAuthRequest(pending.id);

    const { code } = store.createAuthorizationCode({
      clientId: pending.clientId,
      clientName: pending.clientName,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      resource: pending.resource,
      scopes: chosenScopes,
      sites: chosenSites,
    });

    const target = new URL(pending.redirectUri);
    target.searchParams.set('code', code);
    if (pending.state) target.searchParams.set('state', pending.state);
    target.searchParams.set('iss', issuer);
    return res.set('Cache-Control', 'no-store').json({ ok: true, redirectUrl: target.toString() });
  });

  // Consent deny API (Owner SSO + CSRF)
  app.post('/api/oauth/deny', requireOwner, (req, res) => {
    const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {};
    const requestId = String(body.requestId || '');
    const csrfToken = String(body.csrfToken || '');
    const pending = store.getOAuthRequest(requestId);
    if (!pending || pending.csrfToken !== csrfToken) {
      return res.status(400).json({ ok: false, error: '授权请求无效或已过期。' });
    }
    store.consumeOAuthRequest(pending.id);
    const target = new URL(pending.redirectUri);
    target.searchParams.set('error', 'access_denied');
    if (pending.state) target.searchParams.set('state', pending.state);
    target.searchParams.set('iss', issuer);
    return res.set('Cache-Control', 'no-store').json({ ok: true, redirectUrl: target.toString() });
  });

  // Token endpoint (RFC 6749 + PKCE S256 + RFC 8707 resource + refresh rotation)
  app.post('/oauth/token', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {};
    const grantType = String(body.grant_type || '');

    if (grantType === 'authorization_code') {
      const code = String(body.code || '');
      const clientId = String(body.client_id || '');
      const redirectUri = String(body.redirect_uri || '');
      const codeVerifier = String(body.code_verifier || '');
      const resource = body.resource ? String(body.resource).replace(/\/+$/, '') : undefined;

      if (!code || !clientId || !redirectUri || !codeVerifier) {
        return res.status(400).json({ error: 'invalid_request', error_description: 'Missing required parameters' });
      }
      const exchanged = store.exchangeAuthorizationCode({ code, clientId, redirectUri, codeVerifier, resource });
      if (!exchanged.ok) {
        return res.status(400).json({ error: exchanged.error, error_description: exchanged.description });
      }
      return res.json({
        access_token: exchanged.accessToken,
        token_type: 'Bearer',
        expires_in: exchanged.expiresIn,
        refresh_token: exchanged.refreshToken,
        scope: exchanged.scope,
      });
    }

    if (grantType === 'refresh_token') {
      const refreshToken = String(body.refresh_token || '');
      const clientId = body.client_id ? String(body.client_id) : undefined;
      const resource = body.resource ? String(body.resource).replace(/\/+$/, '') : undefined;
      if (!refreshToken) {
        return res.status(400).json({ error: 'invalid_request', error_description: 'Missing refresh_token' });
      }
      const rotated = store.exchangeRefreshToken({ refreshToken, clientId, resource });
      if (!rotated.ok) {
        return res.status(400).json({ error: rotated.error, error_description: rotated.description });
      }
      return res.json({
        access_token: rotated.accessToken,
        token_type: 'Bearer',
        expires_in: rotated.expiresIn,
        refresh_token: rotated.refreshToken,
        scope: rotated.scope,
      });
    }

    return res.status(400).json({ error: 'unsupported_grant_type' });
  });

  // RFC 7009 Revocation
  app.post('/oauth/revoke', (req, res) => {
    const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {};
    const token = String(body.token || '');
    if (token) store.revokeOAuthToken(token);
    res.set('Cache-Control', 'no-store').status(200).json({ ok: true });
  });
}
