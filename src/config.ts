import fs from 'node:fs';
import path from 'node:path';
import { parseToolLayout, type ToolLayout } from './consolidate.js';

export interface HubConfig {
  host: string;
  port: number;
  publicBaseUrl: string;
  databasePath: string;
  authIssuer: string;
  authPublicKeyPem: string;
  authPrivateKeyPem: string;
  ownerUserId: string;
  ownerUsername: string;
  oauthAllowedClientHosts: string[];
  oauthAllowedRedirectHosts: string[];
  oauthAllowLoopbackRedirect: boolean;
  /** `compact` (default): grouped action tools; `legacy`: original flat tool list. */
  toolLayout?: ToolLayout;
  upstreams: {
    nbd: { url: string; hostHeader: string; token: string };
    games: { url: string; hostHeader: string; token: string };
    uf: { baseUrl: string; origin: string; adminKey: string };
    clawdrop: { baseUrl: string; origin: string };
    plos: { baseUrl: string; origin: string };
    algomind: { baseUrl: string; token: string };
  };
}

function readOptionalFile(filePath: string | undefined): string {
  if (!filePath?.trim()) return '';
  try {
    return fs.readFileSync(filePath.trim(), 'utf8').trim();
  } catch {
    return '';
  }
}

function splitHosts(value: string | undefined, fallback: string[]): string[] {
  if (!value?.trim()) return fallback;
  return value
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): HubConfig {
  const publicBaseUrl = (env.PUBLIC_BASE_URL?.trim() || 'https://mcp.dkz12345.com').replace(/\/+$/, '');
  const authIssuer = (env.DKZ_AUTH_ISSUER?.trim() || 'https://accounts.dkz12345.com').replace(/\/+$/, '');

  const authPublicKeyPem = readOptionalFile(env.DKZ_AUTH_JWT_KEY_FILE)
    || (env.DKZ_AUTH_JWT_KEY || '').replace(/\\n/g, '\n').trim();
  const authPrivateKeyPem = readOptionalFile(env.DKZ_AUTH_PRIVATE_KEY_FILE)
    || (env.DKZ_AUTH_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();

  const nbdToken = env.NBD_MCP_TOKEN?.trim() || readOptionalFile(env.NBD_MCP_TOKEN_FILE);
  const gamesToken = env.GAME_HUB_MCP_TOKEN?.trim() || readOptionalFile(env.GAME_HUB_MCP_TOKEN_FILE);
  const ufAdminKey = env.UNFORTUNATELY_ADMIN_KEY?.trim() || readOptionalFile(env.UNFORTUNATELY_ADMIN_KEY_FILE);
  const algomindToken = env.ALGOMIND_MCP_TOKEN?.trim() || readOptionalFile(env.ALGOMIND_MCP_TOKEN_FILE);

  return {
    host: env.HOST?.trim() || '127.0.0.1',
    port: Number.parseInt(env.PORT || '4200', 10) || 4200,
    publicBaseUrl,
    databasePath: env.DATABASE_PATH?.trim() || path.resolve(process.cwd(), 'data', 'mcp.db'),
    authIssuer,
    authPublicKeyPem,
    authPrivateKeyPem,
    ownerUserId: env.OWNER_USER_ID?.trim() || '',
    ownerUsername: env.OWNER_USERNAME?.trim() || 'Leo',
    oauthAllowedClientHosts: splitHosts(env.OAUTH_CLIENT_ID_HOSTS, [
      'claude.ai',
      'claude.com',
      'chatgpt.com',
      'openai.com',
    ]),
    oauthAllowedRedirectHosts: splitHosts(env.OAUTH_REDIRECT_HOSTS, [
      'claude.ai',
      'claude.com',
      'chatgpt.com',
      'openai.com',
      'agent.meta.ai',
    ]),
    oauthAllowLoopbackRedirect: env.OAUTH_ALLOW_LOOPBACK_REDIRECT !== 'false',
    toolLayout: parseToolLayout(env.MCP_TOOL_LAYOUT),
    upstreams: {
      nbd: {
        url: (env.NBD_MCP_URL?.trim() || 'http://127.0.0.1:3230/mcp'),
        hostHeader: env.NBD_MCP_HOST?.trim() || 'nbd.dkz12345.com',
        token: nbdToken,
      },
      games: {
        url: (env.GAME_HUB_MCP_URL?.trim() || 'http://127.0.0.1:3221/mcp'),
        hostHeader: env.GAME_HUB_MCP_HOST?.trim() || 'games.dkz12345.com',
        token: gamesToken,
      },
      uf: {
        baseUrl: (env.UNFORTUNATELY_BASE_URL?.trim() || 'http://127.0.0.1:3210').replace(/\/+$/, ''),
        origin: (env.UNFORTUNATELY_ORIGIN?.trim() || 'https://unfortunately.dkz12345.com').replace(/\/+$/, ''),
        adminKey: ufAdminKey,
      },
      clawdrop: {
        baseUrl: (env.CLAWDROP_BASE_URL?.trim() || 'http://127.0.0.1:3010').replace(/\/+$/, ''),
        origin: (env.CLAWDROP_ORIGIN?.trim() || 'https://clawdrop.dkz12345.com').replace(/\/+$/, ''),
      },
      plos: {
        baseUrl: (env.PLOS_BASE_URL?.trim() || 'http://127.0.0.1:5100').replace(/\/+$/, ''),
        origin: (env.PLOS_ORIGIN?.trim() || 'https://plos.dkz12345.com').replace(/\/+$/, ''),
      },
      algomind: {
        baseUrl: (env.ALGOMIND_BASE_URL?.trim() || 'http://127.0.0.1:3240').replace(/\/+$/, ''),
        token: algomindToken,
      },
    },
  };
}
