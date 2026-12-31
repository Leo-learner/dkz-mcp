import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HIDDEN_TOOLS, TOOL_GROUPS, consolidateTools, parseToolLayout } from '../dist/src/consolidate.js';
import { createAlgomindAdapter } from '../dist/src/adapters/algomind.js';
import { createClawDropAdapter } from '../dist/src/adapters/clawdrop.js';
import { createPlosAdapter } from '../dist/src/adapters/plos.js';
import { createUnfortunatelyAdapter } from '../dist/src/adapters/unfortunately.js';
import { HubStore } from '../dist/src/db.js';
import { UnifiedRegistry } from '../dist/src/registry.js';

// Upstream MCP tools as currently published by NBD and Game Hub (name -> write?)
const NBD_UPSTREAM = {
  get_context: false, search_moments: false, get_moment: false, get_insights: false, list_due_reviews: false, list_lessons: false,
  record_moment: true, add_note: true, add_reflection: true, correct_moment: true, snooze_review: true, create_lesson: true,
};
const GAMES_UPSTREAM = {
  get_site_status: false, list_games: false, get_game: false, list_players: false, list_backups: false,
  verify_backup: false, read_audit_log: false, read_service_logs: false,
  create_game: true, update_game: true, prepare_game_upload: true, publish_game: true, unpublish_game: true,
  create_backup: true, restart_website: true, reset_player_password: true, revoke_player_sessions: true,
};

function fakeTool(name, site, write, props = {}) {
  return {
    name,
    site,
    description: `[${site.toUpperCase()}] ${name} desc`,
    inputSchema: { type: 'object', properties: props },
    annotations: { readOnlyHint: !write },
    requiresWrite: write,
    execute: async (args) => ({ content: [{ type: 'text', text: JSON.stringify({ name, args }) }], structuredContent: { name, args } }),
  };
}

function fullFlatCatalog() {
  const opts = { baseUrl: 'http://127.0.0.1:1', origin: 'https://example.invalid', signer: null };
  return [
    fakeTool('dkz_hub_status', 'hub', false),
    ...Object.entries(NBD_UPSTREAM).map(([n, w]) => fakeTool(`nbd_${n}`, 'nbd', w)),
    ...Object.entries(GAMES_UPSTREAM).map(([n, w]) => fakeTool(`games_${n}`, 'games', w)),
    ...createUnfortunatelyAdapter({ ...opts, adminKey: '' }).tools,
    ...createClawDropAdapter(opts).tools,
    ...createPlosAdapter(opts).tools,
    ...createAlgomindAdapter({ baseUrl: 'http://127.0.0.1:1', token: '' }).tools,
  ];
}

describe('tool consolidation', () => {
  test('parseToolLayout defaults to compact', () => {
    assert.equal(parseToolLayout(undefined), 'compact');
    assert.equal(parseToolLayout(''), 'compact');
    assert.equal(parseToolLayout(' Legacy '), 'legacy');
  });

  test('full 71-operation catalog collapses to 19 tools and every operation stays reachable', () => {
    const flat = fullFlatCatalog();
    assert.equal(flat.length, 71);
    const compact = consolidateTools(flat);
    assert.equal(compact.length, 19, compact.map((t) => t.name).join(', '));

    const reachable = new Map();
    for (const t of compact) {
      if (t.actions) for (const a of t.actions) reachable.set(a.tool, t.name);
      else reachable.set(t.name, t.name);
    }
    for (const t of flat) {
      if (HIDDEN_TOOLS.has(t.name)) assert.ok(!reachable.has(t.name), `hidden stub listed: ${t.name}`);
      else assert.ok(reachable.has(t.name), `unreachable operation ${t.name}`);
    }
    assert.equal(reachable.size, flat.length - HIDDEN_TOOLS.size);

    // Groups are permission-homogeneous
    for (const g of compact.filter((t) => t.actions)) {
      for (const a of g.actions) {
        const member = flat.find((f) => f.name === a.tool);
        assert.equal(member.requiresWrite, g.requiresWrite, `${a.tool} in ${g.name}`);
      }
    }

    // Group specs only reference real operations and never collide with the reserved `action` arg
    const names = new Set(flat.map((t) => t.name));
    for (const g of TOOL_GROUPS) {
      for (const m of g.members) {
        assert.ok(names.has(m), `stale group member ${m}`);
        const member = flat.find((f) => f.name === m);
        assert.equal(Object.prototype.hasOwnProperty.call(member.inputSchema?.properties || {}, 'action'), false, `${m} declares reserved "action" prop`);
      }
    }
    for (const h of HIDDEN_TOOLS) assert.ok(names.has(h), `stale hidden tool ${h}`);

    // Every emitted JSON schema satisfies strict validators (no bare array without `items`, no `$schema`)
    const checkSchema = (schema, loc) => {
      if (!schema || typeof schema !== 'object') return;
      assert.equal(schema.$schema, undefined, `$schema leaked at ${loc}`);
      if (schema.type === 'array') assert.ok(schema.items && typeof schema.items === 'object', `array missing items at ${loc}`);
      if (schema.properties) for (const [k, v] of Object.entries(schema.properties)) checkSchema(v, `${loc}.${k}`);
      if (schema.items && typeof schema.items === 'object') checkSchema(schema.items, `${loc}[]`);
    };
    for (const t of compact) checkSchema(t.inputSchema, t.name);
  });

  test('conflicting array schemas preserve items and shared descriptions are retained', () => {
    const flat = [
      fakeTool('games_create_game', 'games', true, {
        tags: { type: 'array', items: { type: 'string' }, maxItems: 5, description: '创建标签' },
        mixed: { type: 'array', items: { type: 'string' } },
        slug: { type: 'string' },
      }),
      fakeTool('games_update_game', 'games', true, {
        tags: { type: 'array', items: { type: 'string' }, maxItems: 10, description: '更新标签' },
        mixed: { type: 'array', items: { type: 'integer' } },
        slug: { type: 'string', description: '游戏 slug' },
      }),
    ];
    const [group] = consolidateTools(flat);
    assert.deepEqual(group.inputSchema.properties.tags.items, { type: 'string' });
    assert.equal(group.inputSchema.properties.tags.maxItems, undefined);
    assert.match(group.inputSchema.properties.tags.description, /create_game: 创建标签；update_game: 更新标签/);
    assert.deepEqual(group.inputSchema.properties.mixed.items, {});
    assert.equal(group.inputSchema.properties.slug.description, '游戏 slug');
  });

  test('dispatch accepts bare and prefixed action names and strips foreign args', async () => {
    const flat = [
      fakeTool('uf_get_application', 'uf', false, { id: { type: 'string' } }),
      fakeTool('uf_list_comments', 'uf', false, { page: { type: 'integer' } }),
    ];
    const [group] = consolidateTools(flat, [{ name: 'uf_query', site: 'uf', title: 't', summary: 's', write: false, members: ['uf_get_application', 'uf_list_comments'] }]);
    assert.equal(group.name, 'uf_query');
    const a = group.dispatch({ action: 'get_application', id: 'x', page: 2 });
    assert.equal(a.ok, true);
    assert.equal(a.target.name, 'uf_get_application');
    assert.deepEqual(a.args, { id: 'x' });
    const b = group.dispatch({ action: 'uf_list_comments', page: 2 });
    assert.equal(b.target.name, 'uf_list_comments');
    assert.equal(group.dispatch({}).ok, false);
    const res = await group.execute({ action: 'nope' });
    assert.equal(res.isError, true);
  });

  test('members with mismatched permission or unknown names stay standalone', () => {
    const flat = [
      fakeTool('games_list_games', 'games', false),
      fakeTool('games_verify_backup', 'games', true),
      fakeTool('games_shiny_new', 'games', false),
    ];
    const out = consolidateTools(flat);
    assert.deepEqual(out.map((t) => t.name), ['games_query', 'games_verify_backup', 'games_shiny_new']);
    assert.deepEqual(out[0].actions.map((a) => a.action), ['list_games']);
  });

  test('registry honours MCP_TOOL_LAYOUT=legacy', async () => {
    const store = new HubStore(':memory:');
    const base = {
      authIssuer: 'https://accounts.example', authPublicKeyPem: '', authPrivateKeyPem: '', ownerUserId: '', ownerUsername: 'Leo',
      upstreams: {
        nbd: { url: 'http://127.0.0.1:1/mcp', hostHeader: '', token: '' },
        games: { url: 'http://127.0.0.1:1/mcp', hostHeader: '', token: '' },
        uf: { baseUrl: 'http://127.0.0.1:1', origin: 'https://uf.example', adminKey: '' },
        clawdrop: { baseUrl: 'http://127.0.0.1:1', origin: 'https://cd.example' },
        plos: { baseUrl: 'http://127.0.0.1:1', origin: 'https://plos.example' },
        algomind: { baseUrl: 'http://127.0.0.1:1', token: '' },
      },
    };
    const legacy = new UnifiedRegistry({ ...base, toolLayout: 'legacy' }, store);
    const compact = new UnifiedRegistry(base, store);
    const legacyTools = await legacy.getExposedTools();
    const compactTools = await compact.getExposedTools();
    assert.equal(legacyTools.length, 42); // hub + uf 13 + clawdrop 12 + plos 9 + algomind 7 (proxies unconfigured)
    assert.ok(legacyTools.some((t) => t.name === 'uf_get_application'));
    assert.equal(compactTools.length, 12); // hub + uf 3 + clawdrop 3 + plos 2 + algomind 3
    store.close();
  });
});
