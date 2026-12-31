import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHubApp } from '../dist/src/app.js';
import { HubStore } from '../dist/src/db.js';
import { createOwnerJwtSigner } from '../dist/src/signer.js';

function listenServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ server: srv, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({ _raw: raw }); }
    });
  });
}

describe('dkz-mcp unified gateway integration', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const OWNER_ID = 'user_owner_test_123';

  let nbdMock;
  let gamesMock;
  let ufMock;
  let clawdropMock;
  let plosMock;
  let algomindMock;
  let hubServer;
  let hubUrl;
  let store;
  let ownerSigner;

  before(async () => {
    // 1. Mock NBD stateless MCP server
    nbdMock = await listenServer(async (req, res) => {
      assert.equal(req.headers.host, 'nbd.dkz12345.com');
      assert.equal(req.headers.authorization, 'Bearer nbd_ak_test');
      const body = await readJson(req);
      if (body.method === 'tools/list') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id,
          result: {
            tools: [
              { name: 'get_context', description: 'NBD context', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
              { name: 'record_moment', description: 'Record moment', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] }, annotations: { readOnlyHint: false } },
              { name: 'get_moment', description: '[NBD] Get one moment', inputSchema: { type: 'object', additionalProperties: false, properties: { momentId: { type: 'string', format: 'uuid' } }, required: ['momentId'] }, annotations: { readOnlyHint: true } },
              { name: 'search_moments', description: '[NBD] Search moments', inputSchema: { type: 'object', properties: { q: { type: 'string' }, limit: { type: 'integer', maximum: 50 } } }, annotations: { readOnlyHint: true } },
              { name: 'list_lessons', description: '[NBD] List lessons', inputSchema: { type: 'object', properties: { q: { type: 'string' }, limit: { type: 'integer', maximum: 100 } } }, annotations: { readOnlyHint: true } },
              { name: 'add_note', description: '[NBD] Add note', inputSchema: { type: 'object', properties: { momentId: { type: 'string', format: 'uuid' }, body: { type: 'string' } }, required: ['momentId', 'body'] }, annotations: { readOnlyHint: false, destructiveHint: false } },
              { name: 'list_due_reviews', description: '[NBD] Compat stub', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
              { name: 'snooze_review', description: '[NBD] Compat stub', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
            ],
          },
        }));
      }
      if (body.method === 'prompts/list') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id, result: { prompts: [{ name: 'record', description: 'Record prompt' }] },
        }));
      }
      if (body.method === 'resources/list') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id, result: { resources: [] },
        }));
      }
      if (body.method === 'tools/call') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ nbdCalled: body.params.name, args: body.params.arguments }) }],
            structuredContent: { nbdCalled: body.params.name, args: body.params.arguments },
          },
        }));
      }
      res.writeHead(404).end();
    });

    // 2. Mock Game Hub stateless MCP server
    gamesMock = await listenServer(async (req, res) => {
      assert.equal(req.headers.host, 'games.dkz12345.com');
      assert.equal(req.headers.authorization, 'Bearer ghm_test');
      const body = await readJson(req);
      if (body.method === 'tools/list') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id,
          result: {
            tools: [
              { name: 'list_games', description: 'List games', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
              { name: 'publish_game', description: 'Publish game', inputSchema: { type: 'object', properties: { slug: { type: 'string' } } }, annotations: { readOnlyHint: false } },
              // Annotated as write although grouped as read -> must stay standalone (no permission drift)
              { name: 'verify_backup', description: 'Verify backup', inputSchema: { type: 'object', properties: { backupId: { type: 'string' } } }, annotations: { readOnlyHint: false } },
              // Not in any group -> passes through unchanged
              { name: 'brand_new_tool', description: 'Brand new', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
            ],
          },
        }));
      }
      if (body.method === 'prompts/list') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id, result: { prompts: [] },
        }));
      }
      if (body.method === 'resources/list') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id, result: { resources: [{ uri: 'gamehub://operations', name: 'Ops Guide', mimeType: 'text/markdown' }] },
        }));
      }
      if (body.method === 'resources/read') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id, result: { contents: [{ uri: 'gamehub://operations', mimeType: 'text/markdown', text: '# Ops' }] },
        }));
      }
      if (body.method === 'tools/call') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ gamesCalled: body.params.name }) }], structuredContent: { gamesCalled: body.params.name } },
        }));
      }
      res.writeHead(404).end();
    });

    // 3. Mock Unfortunately REST API
    ufMock = await listenServer(async (req, res) => {
      if (req.url === '/api/health') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      if (req.url === '/api/public/applications') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ total: 5, rejected: 2, applications: [] }));
      }
      if (req.url === '/api/admin/applications' && req.method === 'POST') {
        assert.equal(req.headers.origin, 'https://unfortunately.dkz12345.com');
        assert.match(req.headers.authorization || '', /^Bearer /);
        const body = await readJson(req);
        return res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ item: { id: crypto.randomUUID(), ...body, version: 1 } }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ authenticated: true, applications: [] }));
    });

    // 4. Mock ClawDrop REST API
    clawdropMock = await listenServer(async (req, res) => {
      if (req.url === '/api/health') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      if (req.url === '/api/config') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ maxFileSizeMb: 100, maxStorageMb: 2048 }));
      if (req.url === '/api/files' && req.method === 'GET') {
        assert.match(req.headers.authorization || '', /^Bearer /);
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          files: [{ id: 'f1', originalName: 'hello.txt', size: 11, mimeType: 'text/plain', uploadedAt: '2026-12-14T00:00:00Z' }],
          storage: { usedBytes: 11, maxBytes: 2048 * 1024 * 1024, fileCount: 1 },
        }));
      }
      if (req.url === '/api/files' && req.method === 'POST') {
        assert.match(req.headers['content-type'] || '', /^multipart\/form-data/);
        const raw = await readJson(req);
        assert.ok(raw._raw.includes('note.md') && raw._raw.includes('# Hello'));
        return res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, file: { id: 'f2', originalName: 'note.md' } }));
      }
      res.writeHead(404).end();
    });

    // 5. Mock PLOS REST API
    algomindMock = await listenServer(async (req, res) => {
      if (req.url === "/api/mcp/v1/context" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ service: "AlgoMind", counts: { publishedModels: 14 } }));
      }
      if (req.url.startsWith("/api/mcp/v1/catalog") && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ items: [{ slug: "37-percent-rule", title: "37% 法则" }], total: 1 }));
      }
      if (req.url === "/api/mcp/v1/drafts" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ model: { id: "draft-1", status: "draft" } }));
      }
      res.writeHead(404, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "not found" }));
    });

    plosMock = await listenServer(async (req, res) => {
      if (req.url === '/api/ping') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      if (req.url === '/api/today') {
        assert.match(req.headers.authorization || '', /^Bearer /);
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ date: '2026-12-14', dayType: 'study', hasMonth: true, generated: false, streak: 3 }));
      }
      res.writeHead(404).end();
    });

    // Boot Hub App
    store = new HubStore(':memory:');
    const probe = await listenServer((_req, res) => res.end());
    const port = probe.port;
    await new Promise((r) => probe.server.close(r));
    hubUrl = `http://127.0.0.1:${port}`;

    const config = {
      host: '127.0.0.1',
      port,
      publicBaseUrl: hubUrl,
      databasePath: ':memory:',
      authIssuer: 'https://accounts.dkz12345.com',
      authPublicKeyPem: publicPem,
      authPrivateKeyPem: privatePem,
      ownerUserId: OWNER_ID,
      ownerUsername: 'Leo',
      oauthAllowedClientHosts: ['claude.ai', 'chatgpt.com'],
      oauthAllowedRedirectHosts: ['claude.ai', 'chatgpt.com'],
      oauthAllowLoopbackRedirect: true,
      upstreams: {
        nbd: { url: nbdMock.url, hostHeader: 'nbd.dkz12345.com', token: 'nbd_ak_test' },
        games: { url: gamesMock.url, hostHeader: 'games.dkz12345.com', token: 'ghm_test' },
        uf: { baseUrl: ufMock.url, origin: 'https://unfortunately.dkz12345.com', adminKey: '' },
        clawdrop: { baseUrl: clawdropMock.url, origin: 'https://clawdrop.dkz12345.com' },
        plos: { baseUrl: plosMock.url, origin: 'https://plos.dkz12345.com' },
        algomind: { baseUrl: algomindMock.url, token: 'test-algomind-token' },
      },
    };

    const { app } = createHubApp(config, store);
    hubServer = await new Promise((resolve) => {
      const s = app.listen(port, '127.0.0.1', () => resolve(s));
    });

    ownerSigner = createOwnerJwtSigner({
      privateKeyPem: privatePem,
      publicKeyPem: publicPem,
      issuer: 'https://accounts.dkz12345.com',
      ownerUserId: OWNER_ID,
    });
  });

  after(async () => {
    for (const s of [hubServer, nbdMock?.server, gamesMock?.server, ufMock?.server, clawdropMock?.server, plosMock?.server, algomindMock?.server]) {
      if (s) await new Promise((r) => s.close(r));
    }
    store?.close();
  });

  test('unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate header', async () => {
    const res = await fetch(`${hubUrl}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate') || '', /resource_metadata="/);
  });

  test('official MCP client discovers and calls tools across all 5 sites + hub status', async () => {
    const { rawKey } = store.createApiKey({ name: 'test-full', scopes: ['read', 'write'] });
    const transport = new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${rawKey}` } },
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const expected of [
      'dkz_hub_status', 'nbd_get_context', 'nbd_record_moment', 'nbd_query', 'nbd_follow_up',
      'games_query', 'games_manage_game', 'games_verify_backup', 'games_brand_new_tool',
      'uf_query', 'uf_manage_application', 'uf_manage_comment',
      'clawdrop_query', 'clawdrop_manage_file', 'clawdrop_share',
      'plos_query', 'plos_manage',
      'algomind_get_context', 'algomind_query', 'algomind_save_draft',
    ]) {
      assert.ok(names.includes(expected), `Missing tool ${expected}`);
    }
    // Flat names and hidden compat stubs are omitted from the listing in compact layout
    for (const hidden of [
      'nbd_get_moment', 'nbd_list_due_reviews', 'nbd_snooze_review',
      'games_list_games', 'uf_create_application', 'clawdrop_upload_text_file',
      'plos_get_today', 'algomind_get_catalog',
    ]) {
      assert.ok(!names.includes(hidden), `Flat tool should be hidden: ${hidden}`);
    }
    assert.equal(tools.length, 20);

    const ufQuery = tools.find((t) => t.name === 'uf_query');
    assert.deepEqual(ufQuery.inputSchema.required, ['action']);
    assert.deepEqual(ufQuery.inputSchema.properties.action.enum, [
      'get_account_status', 'get_application_stats', 'list_applications', 'get_application',
      'export_applications', 'list_comments', 'list_replies',
    ]);
    assert.equal(ufQuery.annotations.readOnlyHint, true);
    assert.match(ufQuery.description, /- get_application：.*（必填：id）/);
    const ufManage = tools.find((t) => t.name === 'uf_manage_application');
    assert.equal(ufManage.annotations.readOnlyHint, false);
    assert.equal(ufManage.annotations.destructiveHint, true);
    // Conflicting property schemas are loosened, shared ones kept intact
    const nbdQuery = tools.find((t) => t.name === 'nbd_query');
    assert.equal(nbdQuery.inputSchema.properties.limit.maximum, undefined);
    assert.match(nbdQuery.inputSchema.properties.limit.description, /search_moments\/list_lessons/);
    assert.equal(nbdQuery.inputSchema.properties.momentId.format, 'uuid');
    assert.equal(tools.find((t) => t.name === 'games_verify_backup').annotations.readOnlyHint, false);

    // Call each site through the grouped tools
    const hubRes = await client.callTool({ name: 'dkz_hub_status', arguments: {} });
    assert.equal(hubRes.isError, undefined);
    assert.equal(hubRes.structuredContent.sites.length, 6);
    assert.ok(hubRes.structuredContent.sites.every((s) => s.ok));
    assert.equal(hubRes.structuredContent.toolLayout, 'compact');
    assert.equal(hubRes.structuredContent.totalTools, 20);
    assert.ok(hubRes.structuredContent.totalOperations > hubRes.structuredContent.totalTools);

    const nbdRes = await client.callTool({ name: 'nbd_get_context', arguments: {} });
    assert.equal(nbdRes.structuredContent.nbdCalled, 'get_context');

    // Dispatch: action routes to upstream tool, unrelated args are stripped
    const momentId = crypto.randomUUID();
    const nbdGet = await client.callTool({ name: 'nbd_query', arguments: { action: 'get_moment', momentId, q: 'ignored', limit: 3 } });
    assert.equal(nbdGet.structuredContent.nbdCalled, 'get_moment');
    assert.deepEqual(nbdGet.structuredContent.args, { momentId });

    const badAction = await client.callTool({ name: 'nbd_query', arguments: { action: 'drop_tables' } });
    assert.equal(badAction.isError, true);
    assert.match(badAction.content[0].text, /Valid actions: search_moments, get_moment, list_lessons/);

    const gamesRes = await client.callTool({ name: 'games_query', arguments: { action: 'list_games' } });
    assert.equal(gamesRes.structuredContent.gamesCalled, 'list_games');

    const ufRes = await client.callTool({
      name: 'uf_manage_application',
      arguments: { action: 'create_application', company: 'Acme', role: 'SWE', kind: 'fulltime', appliedOn: '2026-12-14', status: 'pending' },
    });
    assert.equal(ufRes.structuredContent.item.company, 'Acme');

    const cdRes = await client.callTool({
      name: 'clawdrop_manage_file',
      arguments: { action: 'upload_text_file', fileName: 'note.md', content: '# Hello' },
    });
    assert.equal(cdRes.structuredContent.file.originalName, 'note.md');

    const plosRes = await client.callTool({ name: 'plos_query', arguments: { action: 'get_today' } });
    assert.equal(plosRes.structuredContent.streak, 3);
    const algRes = await client.callTool({ name: 'algomind_query', arguments: { action: 'get_catalog' } });
    assert.equal(algRes.structuredContent.total, 1);

    // Legacy flat names and hidden compat stubs remain callable as hidden aliases
    const legacyPlos = await client.callTool({ name: 'plos_get_today', arguments: {} });
    assert.equal(legacyPlos.structuredContent.streak, 3);
    const legacyGames = await client.callTool({ name: 'games_list_games', arguments: {} });
    assert.equal(legacyGames.structuredContent.gamesCalled, 'list_games');
    const legacyStub = await client.callTool({ name: 'nbd_list_due_reviews', arguments: {} });
    assert.equal(legacyStub.structuredContent.nbdCalled, 'list_due_reviews');

    // Audit log records the concrete operation, not the group name
    const auditNames = store.listAuditLogs(50).map((a) => a.toolName ?? a.tool_name);
    assert.ok(auditNames.includes('nbd_get_moment'), JSON.stringify(auditNames));
    assert.ok(auditNames.includes('uf_create_application'));

    // Check proxied resource & prompt
    const { resources } = await client.listResources();
    assert.equal(resources[0].uri, 'gamehub://operations');
    const readRes = await client.readResource({ uri: 'gamehub://operations' });
    assert.equal(readRes.contents[0].text, '# Ops');

    const { prompts } = await client.listPrompts();
    assert.ok(prompts.some((p) => p.name === 'nbd_record'));

    // Audit log recorded calls
    assert.ok(store.listAuditLogs(20).length >= 6);

    await client.close();
  });

  test('read-only + site-scoped API key hides write tools and disallowed sites', async () => {
    const { rawKey } = store.createApiKey({ name: 'readonly-plos', scopes: ['read'], sites: ['plos', 'nbd'] });
    const transport = new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${rawKey}` } },
    });
    const client = new Client({ name: 'ro-client', version: '1.0.0' });
    await client.connect(transport);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('plos_query'));
    assert.ok(names.includes('nbd_get_context'));
    assert.ok(names.includes('nbd_query'));
    assert.ok(!names.includes('nbd_record_moment'));
    assert.ok(!names.includes('nbd_follow_up'));
    assert.ok(!names.includes('plos_manage'));
    assert.ok(!names.includes('games_query'));
    assert.ok(!names.includes('clawdrop_query'));

    // Hidden legacy names & compat stubs still respect scopes and site allow-lists
    await assert.rejects(client.callTool({ name: 'plos_generate_plan', arguments: {} }), /not found or not permitted/);
    await assert.rejects(client.callTool({ name: 'games_list_games', arguments: {} }), /not found or not permitted/);
    await assert.rejects(client.callTool({ name: 'nbd_snooze_review', arguments: {} }), /not found or not permitted/);
    await assert.rejects(client.callTool({ name: 'nbd_follow_up', arguments: { action: 'add_note' } }), /not found or not permitted/);
    const ro = await client.callTool({ name: 'plos_query', arguments: { action: 'get_today' } });
    assert.equal(ro.structuredContent.streak, 3);
    await client.close();
  });

  test('write-only NBD key retains standalone nbd_get_context and overview API reports compact metadata', async () => {
    const { rawKey } = store.createApiKey({ name: 'writeonly-nbd', scopes: ['write'], sites: ['nbd'] });
    const transport = new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${rawKey}` } },
    });
    const client = new Client({ name: 'wo-client', version: '1.0.0' });
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    assert.deepEqual(names, ['dkz_hub_status', 'nbd_get_context', 'nbd_record_moment', 'nbd_follow_up']);
    await assert.rejects(client.callTool({ name: 'nbd_query', arguments: { action: 'search_moments' } }), /not found or not permitted/);
    await assert.rejects(client.callTool({ name: 'nbd_search_moments', arguments: {} }), /not found or not permitted/);
    const ctx = await client.callTool({ name: 'nbd_get_context', arguments: {} });
    assert.equal(ctx.structuredContent.nbdCalled, 'get_context');
    const noteRes = await client.callTool({
      name: 'nbd_follow_up',
      arguments: { action: 'nbd_add_note', momentId: crypto.randomUUID(), body: 'supplement' },
    });
    assert.equal(noteRes.structuredContent.nbdCalled, 'add_note');
    await client.close();

    // Verify Owner Web Console overview endpoint exposes compact counts + actions
    const ownerToken = ownerSigner.mint(hubUrl);
    const ov = await (await fetch(`${hubUrl}/api/hub/overview`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })).json();
    assert.equal(ov.ok, true);
    assert.equal(ov.toolLayout, 'compact');
    assert.equal(ov.totalTools, 20);
    assert.ok(ov.totalOperations > ov.totalTools);
    const ufQueryMeta = ov.tools.find((t) => t.name === 'uf_query');
    assert.ok(Array.isArray(ufQueryMeta.actions) && ufQueryMeta.actions.includes('get_application'));
    const ufSite = ov.sites.find((s) => s.id === 'uf');
    assert.equal(ufSite.toolCount, 3);
    assert.equal(ufSite.operationCount, 13);
  });

  test('OAuth 2.1 DCR + PKCE S256 + consent + token rotation + replay revocation works end-to-end', async () => {
    // Discovery
    const prm = await (await fetch(`${hubUrl}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.equal(prm.resource, `${hubUrl}/mcp`);
    const asMeta = await (await fetch(`${hubUrl}/.well-known/oauth-authorization-server`)).json();
    assert.equal(asMeta.client_id_metadata_document_supported, true);

    // DCR register
    const reg = await (await fetch(`${hubUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Test Connector', redirect_uris: ['http://127.0.0.1:9999/cb'] }),
    })).json();
    assert.ok(reg.client_id);

    // Authorize -> redirects to /oauth/consent?req=...
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const authUrl = new URL(`${hubUrl}/oauth/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', reg.client_id);
    authUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9999/cb');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'xyz123');
    authUrl.searchParams.set('resource', `${hubUrl}/mcp`);
    authUrl.searchParams.set('scope', 'read');

    const authRes = await fetch(authUrl, { redirect: 'manual' });
    assert.equal(authRes.status, 302);
    const consentLoc = new URL(authRes.headers.get('location'), hubUrl);
    const reqId = consentLoc.searchParams.get('req');
    assert.ok(reqId);

    // Owner fetches request metadata and approves
    const ownerToken = ownerSigner.mint(hubUrl);
    const metaRes = await (await fetch(`${hubUrl}/api/oauth/request/${reqId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })).json();
    assert.equal(metaRes.request.clientName, 'Test Connector');

    const approveRes = await (await fetch(`${hubUrl}/api/oauth/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: reqId, csrfToken: metaRes.request.csrfToken, scopes: ['read'], sites: ['plos'] }),
    })).json();
    const cbUrl = new URL(approveRes.redirectUrl);
    assert.equal(cbUrl.searchParams.get('state'), 'xyz123');
    assert.equal(cbUrl.searchParams.get('iss'), hubUrl);
    const code = cbUrl.searchParams.get('code');
    assert.ok(code);

    // Exchange code with PKCE verifier
    const tokenRes = await (await fetch(`${hubUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: reg.client_id,
        redirect_uri: 'http://127.0.0.1:9999/cb',
        code_verifier: verifier,
        resource: `${hubUrl}/mcp`,
      }),
    })).json();
    assert.match(tokenRes.access_token, /^dkzmcp_at_/);
    assert.match(tokenRes.refresh_token, /^dkzmcp_rt_/);

    // Use OAuth access token on /mcp
    const transport = new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${tokenRes.access_token}` } },
    });
    const client = new Client({ name: 'oauth-client', version: '1.0.0' });
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === 'plos_query'));
    assert.ok(!tools.some((t) => t.name === 'plos_manage'));
    await client.close();

    // Rotate refresh token
    const rot1 = await (await fetch(`${hubUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokenRes.refresh_token, client_id: reg.client_id }),
    })).json();
    assert.match(rot1.access_token, /^dkzmcp_at_/);

    // Replay old refresh token -> rejected & entire grant revoked!
    const replay = await fetch(`${hubUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokenRes.refresh_token, client_id: reg.client_id }),
    });
    assert.equal(replay.status, 400);

    // Even the rotated access token is now revoked
    const afterRevoke = await fetch(`${hubUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rot1.access_token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(afterRevoke.status, 401);
  });
});
