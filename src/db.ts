import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { ALL_SCOPES, ALL_SITES, type Principal, type Scope, type SiteId } from './types.js';

export function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function randomToken(prefix: string, bytes = 32): string {
  return `${prefix}${crypto.randomBytes(bytes).toString('base64url')}`;
}

export function normalizeScopes(input?: readonly string[] | null): Scope[] {
  const valid = new Set<Scope>();
  for (const s of input || []) {
    if (s === 'read' || s === 'write') valid.add(s);
  }
  return valid.size > 0 ? [...valid] : [...ALL_SCOPES];
}

export function normalizeSites(input?: readonly string[] | null): SiteId[] {
  const valid = new Set<SiteId>();
  for (const s of input || []) {
    if ((ALL_SITES as readonly string[]).includes(s)) valid.add(s as SiteId);
  }
  return valid.size > 0 ? [...valid] : [...ALL_SITES];
}

export interface ApiKeyRow {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: Scope[];
  sites: SiteId[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface OAuthClientRow {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  source: 'cimd' | 'dcr';
  fetchedAt: string;
}

export interface OAuthRequestRow {
  id: string;
  csrfToken: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  resource: string;
  requestedScopes: Scope[];
  expiresAt: string;
}

export interface OAuthGrantRow {
  id: string;
  clientId: string;
  clientName: string;
  scopes: Scope[];
  sites: SiteId[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface AuditLogRow {
  id: number;
  createdAt: string;
  principalKind: string;
  principalLabel: string;
  toolName: string;
  site: string;
  ok: boolean;
  durationMs: number;
  errorCode: string | null;
}

export class HubStore {
  readonly db: Database.Database;

  constructor(databasePath: string) {
    if (databasePath !== ':memory:') {
      fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o750 });
    }
    this.db = new Database(databasePath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL,
        sites TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        last_used_at TEXT,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_name TEXT NOT NULL,
        redirect_uris TEXT NOT NULL,
        source TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oauth_requests (
        id TEXT PRIMARY KEY,
        csrf_token TEXT NOT NULL,
        client_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        state TEXT NOT NULL,
        resource TEXT NOT NULL,
        requested_scopes TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oauth_grants (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        scopes TEXT NOT NULL,
        sites TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS oauth_codes (
        code_hash TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        resource TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );

      CREATE TABLE IF NOT EXISTS oauth_tokens (
        token_hash TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
        token_type TEXT NOT NULL CHECK(token_type IN ('access', 'refresh')),
        resource TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        rotated_at TEXT,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        principal_kind TEXT NOT NULL,
        principal_label TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        site TEXT NOT NULL,
        ok INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        error_code TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_oauth_tokens_grant ON oauth_tokens(grant_id);
    `);
  }

  close(): void {
    this.db.close();
  }

  // ---- API Keys ----

  createApiKey(opts: {
    name: string;
    scopes?: readonly string[];
    sites?: readonly string[];
    expiresInDays?: number | null;
  }): { rawKey: string; record: ApiKeyRow } {
    const id = crypto.randomUUID();
    const rawKey = randomToken('dkzmcp_', 32);
    const keyPrefix = rawKey.slice(0, 15) + '…';
    const scopes = normalizeScopes(opts.scopes);
    const sites = normalizeSites(opts.sites);
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = opts.expiresInDays && opts.expiresInDays > 0
      ? new Date(now.getTime() + opts.expiresInDays * 86400_000).toISOString()
      : null;

    this.db.prepare(`
      INSERT INTO api_keys (id, name, key_prefix, key_hash, scopes, sites, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, opts.name.trim().slice(0, 80), keyPrefix, sha256Hex(rawKey), JSON.stringify(scopes), JSON.stringify(sites), createdAt, expiresAt);

    return {
      rawKey,
      record: { id, name: opts.name.trim().slice(0, 80), keyPrefix, scopes, sites, createdAt, expiresAt, lastUsedAt: null, revokedAt: null },
    };
  }

  listApiKeys(): ApiKeyRow[] {
    const rows = this.db.prepare(`
      SELECT id, name, key_prefix, scopes, sites, created_at, expires_at, last_used_at, revoked_at
      FROM api_keys
      ORDER BY created_at DESC
    `).all() as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      id: r.id!,
      name: r.name!,
      keyPrefix: r.key_prefix!,
      scopes: JSON.parse(r.scopes!),
      sites: JSON.parse(r.sites!),
      createdAt: r.created_at!,
      expiresAt: r.expires_at,
      lastUsedAt: r.last_used_at,
      revokedAt: r.revoked_at,
    }));
  }

  revokeApiKey(id: string): boolean {
    const res = this.db.prepare(`
      UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL
    `).run(new Date().toISOString(), id);
    return res.changes > 0;
  }

  authenticateBearer(rawToken: string, expectedResource?: string): Principal | null {
    const hash = sha256Hex(rawToken);
    const nowIso = new Date().toISOString();

    if (rawToken.startsWith('dkzmcp_at_')) {
      const row = this.db.prepare(`
        SELECT t.grant_id, t.resource, t.expires_at, t.revoked_at AS token_revoked,
               g.client_name, g.scopes, g.sites, g.revoked_at AS grant_revoked
        FROM oauth_tokens t
        JOIN oauth_grants g ON g.id = t.grant_id
        WHERE t.token_hash = ? AND t.token_type = 'access'
      `).get(hash) as Record<string, string | null> | undefined;

      if (!row || row.token_revoked || row.grant_revoked) return null;
      if (row.expires_at! <= nowIso) return null;
      if (expectedResource && row.resource && row.resource !== expectedResource) return null;

      this.db.prepare(`UPDATE oauth_grants SET last_used_at = ? WHERE id = ?`).run(nowIso, row.grant_id);
      return {
        kind: 'oauth',
        id: row.grant_id!,
        label: row.client_name!,
        scopes: JSON.parse(row.scopes!),
        sites: JSON.parse(row.sites!),
      };
    }

    if (rawToken.startsWith('dkzmcp_')) {
      const row = this.db.prepare(`
        SELECT id, name, scopes, sites, expires_at, revoked_at
        FROM api_keys
        WHERE key_hash = ?
      `).get(hash) as Record<string, string | null> | undefined;

      if (!row || row.revoked_at) return null;
      if (row.expires_at && row.expires_at <= nowIso) return null;

      this.db.prepare(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`).run(nowIso, row.id);
      return {
        kind: 'api_key',
        id: row.id!,
        label: row.name!,
        scopes: JSON.parse(row.scopes!),
        sites: JSON.parse(row.sites!),
      };
    }

    return null;
  }

  // ---- OAuth Clients & Requests ----

  upsertOAuthClient(client: OAuthClientRow): void {
    this.db.prepare(`
      INSERT INTO oauth_clients (client_id, client_name, redirect_uris, source, fetched_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET
        client_name = excluded.client_name,
        redirect_uris = excluded.redirect_uris,
        source = excluded.source,
        fetched_at = excluded.fetched_at
    `).run(client.clientId, client.clientName, JSON.stringify(client.redirectUris), client.source, client.fetchedAt);
  }

  getOAuthClient(clientId: string): OAuthClientRow | null {
    const r = this.db.prepare(`SELECT * FROM oauth_clients WHERE client_id = ?`).get(clientId) as Record<string, string> | undefined;
    if (!r) return null;
    return {
      clientId: r.client_id,
      clientName: r.client_name,
      redirectUris: JSON.parse(r.redirect_uris),
      source: r.source as 'cimd' | 'dcr',
      fetchedAt: r.fetched_at,
    };
  }

  createOAuthRequest(req: Omit<OAuthRequestRow, 'id' | 'csrfToken' | 'expiresAt'>): OAuthRequestRow {
    this.pruneExpiredOAuth();
    const id = crypto.randomUUID();
    const csrfToken = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    this.db.prepare(`
      INSERT INTO oauth_requests (id, csrf_token, client_id, client_name, redirect_uri, code_challenge, state, resource, requested_scopes, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      csrfToken,
      req.clientId,
      req.clientName,
      req.redirectUri,
      req.codeChallenge,
      req.state,
      req.resource,
      JSON.stringify(req.requestedScopes),
      expiresAt,
    );
    return { id, csrfToken, expiresAt, ...req };
  }

  getOAuthRequest(id: string): OAuthRequestRow | null {
    const r = this.db.prepare(`SELECT * FROM oauth_requests WHERE id = ?`).get(id) as Record<string, string> | undefined;
    if (!r || r.expires_at <= new Date().toISOString()) return null;
    return {
      id: r.id,
      csrfToken: r.csrf_token,
      clientId: r.client_id,
      clientName: r.client_name,
      redirectUri: r.redirect_uri,
      codeChallenge: r.code_challenge,
      state: r.state,
      resource: r.resource,
      requestedScopes: JSON.parse(r.requested_scopes),
      expiresAt: r.expires_at,
    };
  }

  consumeOAuthRequest(id: string): void {
    this.db.prepare(`DELETE FROM oauth_requests WHERE id = ?`).run(id);
  }

  createAuthorizationCode(opts: {
    clientId: string;
    clientName: string;
    redirectUri: string;
    codeChallenge: string;
    resource: string;
    scopes: Scope[];
    sites: SiteId[];
  }): { code: string; grantId: string } {
    const grantId = crypto.randomUUID();
    const code = randomToken('dkzmcp_code_', 32);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60_000).toISOString();

    const tx = this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO oauth_grants (id, client_id, client_name, scopes, sites, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(grantId, opts.clientId, opts.clientName, JSON.stringify(opts.scopes), JSON.stringify(opts.sites), now.toISOString());

      this.db.prepare(`
        INSERT INTO oauth_codes (code_hash, grant_id, client_id, redirect_uri, code_challenge, resource, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(sha256Hex(code), grantId, opts.clientId, opts.redirectUri, opts.codeChallenge, opts.resource, expiresAt);
    });
    tx();
    return { code, grantId };
  }

  exchangeAuthorizationCode(opts: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource?: string;
  }): { ok: true; accessToken: string; refreshToken: string; expiresIn: number; scope: string } | { ok: false; error: string; description: string } {
    const codeHash = sha256Hex(opts.code);
    const row = this.db.prepare(`
      SELECT c.*, g.scopes, g.revoked_at AS grant_revoked
      FROM oauth_codes c
      JOIN oauth_grants g ON g.id = c.grant_id
      WHERE c.code_hash = ?
    `).get(codeHash) as Record<string, string | null> | undefined;

    const nowIso = new Date().toISOString();
    if (!row || row.used_at || row.grant_revoked || row.expires_at! <= nowIso) {
      if (row && row.used_at) {
        // Replay attempt: revoke grant immediately.
        this.revokeOAuthGrant(row.grant_id!);
      }
      return { ok: false, error: 'invalid_grant', description: 'Authorization code is invalid or expired' };
    }
    if (row.client_id !== opts.clientId || row.redirect_uri !== opts.redirectUri) {
      return { ok: false, error: 'invalid_grant', description: 'Client or redirect_uri mismatch' };
    }
    if (opts.resource && row.resource && opts.resource !== row.resource) {
      return { ok: false, error: 'invalid_target', description: 'Resource mismatch' };
    }

    const expectedChallenge = crypto.createHash('sha256').update(opts.codeVerifier, 'utf8').digest('base64url');
    const a = Buffer.from(expectedChallenge, 'utf8');
    const b = Buffer.from(row.code_challenge!, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, error: 'invalid_grant', description: 'PKCE verification failed' };
    }

    const accessToken = randomToken('dkzmcp_at_', 32);
    const refreshToken = randomToken('dkzmcp_rt_', 32);
    const accessTtl = 3600;
    const refreshTtl = 60 * 86400;
    const nowMs = Date.now();

    const tx = this.db.transaction(() => {
      this.db.prepare(`UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?`).run(nowIso, codeHash);
      this.db.prepare(`
        INSERT INTO oauth_tokens (token_hash, grant_id, token_type, resource, created_at, expires_at)
        VALUES (?, ?, 'access', ?, ?, ?)
      `).run(sha256Hex(accessToken), row.grant_id, row.resource, nowIso, new Date(nowMs + accessTtl * 1000).toISOString());
      this.db.prepare(`
        INSERT INTO oauth_tokens (token_hash, grant_id, token_type, resource, created_at, expires_at)
        VALUES (?, ?, 'refresh', ?, ?, ?)
      `).run(sha256Hex(refreshToken), row.grant_id, row.resource, nowIso, new Date(nowMs + refreshTtl * 1000).toISOString());
    });
    tx();

    const scopes: string[] = JSON.parse(row.scopes!);
    return { ok: true, accessToken, refreshToken, expiresIn: accessTtl, scope: scopes.join(' ') };
  }

  exchangeRefreshToken(opts: {
    refreshToken: string;
    clientId?: string;
    resource?: string;
  }): { ok: true; accessToken: string; refreshToken: string; expiresIn: number; scope: string } | { ok: false; error: string; description: string } {
    const tokenHash = sha256Hex(opts.refreshToken);
    const row = this.db.prepare(`
      SELECT t.*, g.client_id, g.scopes, g.revoked_at AS grant_revoked
      FROM oauth_tokens t
      JOIN oauth_grants g ON g.id = t.grant_id
      WHERE t.token_hash = ? AND t.token_type = 'refresh'
    `).get(tokenHash) as Record<string, string | null> | undefined;

    const nowIso = new Date().toISOString();
    if (!row) {
      return { ok: false, error: 'invalid_grant', description: 'Unknown refresh token' };
    }
    if (row.rotated_at) {
      // Refresh token replay detected -> revoke entire grant!
      this.revokeOAuthGrant(row.grant_id!);
      return { ok: false, error: 'invalid_grant', description: 'Refresh token already rotated; grant revoked' };
    }
    if (row.revoked_at || row.grant_revoked || row.expires_at! <= nowIso) {
      return { ok: false, error: 'invalid_grant', description: 'Refresh token expired or revoked' };
    }
    if (opts.clientId && row.client_id !== opts.clientId) {
      return { ok: false, error: 'invalid_grant', description: 'Client mismatch' };
    }
    if (opts.resource && row.resource && opts.resource !== row.resource) {
      return { ok: false, error: 'invalid_target', description: 'Resource mismatch' };
    }

    const accessToken = randomToken('dkzmcp_at_', 32);
    const nextRefresh = randomToken('dkzmcp_rt_', 32);
    const accessTtl = 3600;
    const refreshTtl = 60 * 86400;
    const nowMs = Date.now();

    const tx = this.db.transaction(() => {
      this.db.prepare(`UPDATE oauth_tokens SET rotated_at = ? WHERE token_hash = ?`).run(nowIso, tokenHash);
      this.db.prepare(`
        INSERT INTO oauth_tokens (token_hash, grant_id, token_type, resource, created_at, expires_at)
        VALUES (?, ?, 'access', ?, ?, ?)
      `).run(sha256Hex(accessToken), row.grant_id, row.resource, nowIso, new Date(nowMs + accessTtl * 1000).toISOString());
      this.db.prepare(`
        INSERT INTO oauth_tokens (token_hash, grant_id, token_type, resource, created_at, expires_at)
        VALUES (?, ?, 'refresh', ?, ?, ?)
      `).run(sha256Hex(nextRefresh), row.grant_id, row.resource, nowIso, new Date(nowMs + refreshTtl * 1000).toISOString());
    });
    tx();

    const scopes: string[] = JSON.parse(row.scopes!);
    return { ok: true, accessToken, refreshToken: nextRefresh, expiresIn: accessTtl, scope: scopes.join(' ') };
  }

  revokeOAuthToken(rawToken: string): void {
    const hash = sha256Hex(rawToken);
    const row = this.db.prepare(`SELECT grant_id FROM oauth_tokens WHERE token_hash = ?`).get(hash) as { grant_id: string } | undefined;
    if (row) this.revokeOAuthGrant(row.grant_id);
  }

  revokeOAuthGrant(grantId: string): boolean {
    const nowIso = new Date().toISOString();
    let changed = false;
    const tx = this.db.transaction(() => {
      const res = this.db.prepare(`UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`).run(nowIso, grantId);
      changed = res.changes > 0;
      this.db.prepare(`UPDATE oauth_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`).run(nowIso, grantId);
    });
    tx();
    return changed;
  }

  listOAuthGrants(): OAuthGrantRow[] {
    const rows = this.db.prepare(`
      SELECT id, client_id, client_name, scopes, sites, created_at, last_used_at, revoked_at
      FROM oauth_grants
      WHERE EXISTS (SELECT 1 FROM oauth_tokens WHERE grant_id = oauth_grants.id)
      ORDER BY created_at DESC
    `).all() as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      id: r.id!,
      clientId: r.client_id!,
      clientName: r.client_name!,
      scopes: JSON.parse(r.scopes!),
      sites: JSON.parse(r.sites!),
      createdAt: r.created_at!,
      lastUsedAt: r.last_used_at,
      revokedAt: r.revoked_at,
    }));
  }

  pruneExpiredOAuth(): void {
    const nowIso = new Date().toISOString();
    this.db.prepare(`DELETE FROM oauth_requests WHERE expires_at <= ?`).run(nowIso);
    this.db.prepare(`DELETE FROM oauth_codes WHERE expires_at <= ?`).run(nowIso);
  }

  // ---- Audit Logs ----

  recordAudit(entry: {
    principalKind: string;
    principalLabel: string;
    toolName: string;
    site: string;
    ok: boolean;
    durationMs: number;
    errorCode?: string | null;
  }): void {
    this.db.prepare(`
      INSERT INTO audit_logs (created_at, principal_kind, principal_label, tool_name, site, ok, duration_ms, error_code)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      new Date().toISOString(),
      entry.principalKind,
      entry.principalLabel,
      entry.toolName,
      entry.site,
      entry.ok ? 1 : 0,
      Math.max(0, Math.round(entry.durationMs)),
      entry.errorCode || null,
    );
  }

  listAuditLogs(limit = 50): AuditLogRow[] {
    const rows = this.db.prepare(`
      SELECT id, created_at, principal_kind, principal_label, tool_name, site, ok, duration_ms, error_code
      FROM audit_logs
      ORDER BY id DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      createdAt: String(r.created_at),
      principalKind: String(r.principal_kind),
      principalLabel: String(r.principal_label),
      toolName: String(r.tool_name),
      site: String(r.site),
      ok: Number(r.ok) === 1,
      durationMs: Number(r.duration_ms),
      errorCode: r.error_code ? String(r.error_code) : null,
    }));
  }
}
