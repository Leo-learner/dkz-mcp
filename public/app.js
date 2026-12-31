import { bootDkzAuth } from '/vendor/dkz-boot.js';

const THEME_KEY = 'dkz.THEME';
const bootView = document.querySelector('#boot-view');
const gateView = document.querySelector('#gate-view');
const gateTitle = document.querySelector('#gate-title');
const gateCopy = document.querySelector('#gate-copy');
const gatePrimary = document.querySelector('#gate-primary');
const consentView = document.querySelector('#consent-view');
const consentError = document.querySelector('#consent-error');
const consentBody = document.querySelector('#consent-body');
const consentClientName = document.querySelector('#consent-client-name');
const consentClientMeta = document.querySelector('#consent-client-meta');
const consentScopeRead = document.querySelector('#consent-scope-read');
const consentScopeWrite = document.querySelector('#consent-scope-write');
const consentSitesEl = document.querySelector('#consent-sites');
const consentApproveBtn = document.querySelector('#consent-approve');
const consentDenyBtn = document.querySelector('#consent-deny');

const appView = document.querySelector('#app-view');
const endpointBadge = document.querySelector('#endpoint-badge');
const totalToolsPill = document.querySelector('#total-tools-pill');
const sitesGrid = document.querySelector('#sites-grid');
const createKeyForm = document.querySelector('#create-key-form');
const keyNameInput = document.querySelector('#key-name');
const keyDaysSelect = document.querySelector('#key-days');
const newKeyBox = document.querySelector('#new-key-box');
const newKeyValue = document.querySelector('#new-key-value');
const keysList = document.querySelector('#keys-list');
const grantsList = document.querySelector('#grants-list');
const auditList = document.querySelector('#audit-list');
const toolsCatalog = document.querySelector('#tools-catalog');
const snippetCode = document.querySelector('#snippet-code');
const themeMenu = document.querySelector('#theme-menu');
const themeItems = [...themeMenu.querySelectorAll('[data-theme-choice]')];
const themeTriggers = [...document.querySelectorAll('.theme-trigger')];
const themeColorMeta = document.querySelector('#theme-color-meta');
const toastEl = document.querySelector('#toast');

let authClient = null;
let hubConfig = { mcpEndpoint: `${location.origin}/mcp`, authUrl: 'https://accounts.dkz12345.com', sites: [] };
let overviewData = null;
let activeSnippet = 'claude';
let activeToolSite = 'all';
let latestRawKey = '';
let pendingConsent = null;
let toastTimer = null;

// ---- 3-Mode Theme (Light default / Dark / Follow System) ----
function syncThemeColor(mode) {
  const dark = mode === 'dark' || (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  if (themeColorMeta) themeColorMeta.setAttribute('content', dark ? '#05070E' : '#F6F8FC');
}

function applyTheme(mode, persist = true) {
  const valid = ['light', 'dark', 'system'].includes(mode) ? mode : 'light';
  document.documentElement.dataset.theme = valid;
  if (persist) localStorage.setItem(THEME_KEY, valid);
  for (const item of themeItems) item.classList.toggle('active', item.dataset.themeChoice === valid);
  syncThemeColor(valid);
}

function hideThemeMenu() {
  themeMenu.hidden = true;
  for (const btn of themeTriggers) btn.setAttribute('aria-expanded', 'false');
}

function openThemeMenu(anchor) {
  if (!themeMenu.hidden) {
    hideThemeMenu();
    return;
  }
  themeMenu.hidden = false;
  anchor.setAttribute('aria-expanded', 'true');
  const rect = anchor.getBoundingClientRect();
  const w = themeMenu.offsetWidth || 160;
  themeMenu.style.left = `${Math.max(10, Math.min(window.innerWidth - w - 10, rect.right - w))}px`;
  themeMenu.style.top = `${rect.bottom + 8}px`;
}

for (const btn of themeTriggers) {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openThemeMenu(btn);
  });
}
themeMenu.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-theme-choice]');
  if (!btn) return;
  hideThemeMenu();
  applyTheme(btn.dataset.themeChoice, true);
});
document.addEventListener('click', (e) => {
  if (!themeMenu.hidden && !themeMenu.contains(e.target) && !themeTriggers.some((b) => b.contains(e.target))) {
    hideThemeMenu();
  }
});

// ---- Utilities ----
function showToast(msg) {
  clearTimeout(toastTimer);
  toastEl.textContent = msg;
  toastEl.hidden = false;
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2600);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function formatTime(iso) {
  if (!iso) return '尚未使用';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}

function showView(view) {
  bootView.hidden = view !== 'boot';
  gateView.hidden = view !== 'gate';
  consentView.hidden = view !== 'consent';
  appView.hidden = view !== 'app';
}

function showGate(state) {
  showView('gate');
  const map = {
    'signed-out': { title: 'DKZ MCP 统一网关', copy: '请使用 dkz12345 主人账号登录后管理统一 MCP 密钥与 OAuth 授权。', btn: '使用 dkz12345 账号登录' },
    reauth: { title: '需要重新验证密码', copy: '为保护全部站点管理权限，请重新验证密码后继续。', btn: '重新验证密码' },
    'not-owner': { title: '仅限主人账号访问', copy: '当前账号无权管理 DKZ MCP 网关，请切换为主人账号。', btn: '切换账号' },
    offline: { title: '无法连接认证服务', copy: '暂时无法连接 accounts.dkz12345.com，请检查网络后重试。', btn: '重试' },
  };
  const cfg = map[state] || map.offline;
  gateTitle.textContent = cfg.title;
  gateCopy.textContent = cfg.copy;
  gatePrimary.textContent = cfg.btn;
  gatePrimary.dataset.state = state;
}

async function api(path, options = {}) {
  const token = await authClient?.getToken().catch(() => null);
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token || ''}`);
  const res = await fetch(path, { ...options, headers });
  if (res.status === 401) {
    showGate('signed-out');
    const err = new Error('Unauthorized');
    err.gateHandled = true;
    throw err;
  }
  if (res.status === 403) {
    const body = await res.clone().json().catch(() => ({}));
    showGate(body.code === 'NOT_OWNER' ? 'not-owner' : 'reauth');
    const err = new Error('Forbidden');
    err.gateHandled = true;
    throw err;
  }
  return res;
}

// ---- Render Console ----
function renderSnippet() {
  const endpoint = overviewData?.mcpEndpoint || hubConfig.mcpEndpoint;
  const keyPlaceholder = latestRawKey || '<你的 dkzmcp_ 密钥>';
  if (activeSnippet === 'claude') {
    snippetCode.textContent = `# Claude Code / Antigravity (Bearer 密钥)\nclaude mcp add --transport http --scope user dkz-hub \\\n  ${endpoint} \\\n  --header "Authorization: Bearer ${keyPlaceholder}"`;
  } else if (activeSnippet === 'codex') {
    snippetCode.textContent = `# ~/.codex/config.toml\n[mcp_servers.dkz_hub]\nurl = "${endpoint}"\nstartup_timeout_sec = 30\ntool_timeout_sec = 180\nhttp_headers = { Authorization = "Bearer ${keyPlaceholder}" }`;
  } else {
    snippetCode.textContent = `# Claude Web / Desktop / iOS App & ChatGPT 连接器\n# 直接在连接器中填入远程 MCP URL，系统将自动走 OAuth 2.1 登录授权：\n${endpoint}`;
  }
}

function renderToolsCatalog() {
  const tools = (overviewData?.tools || []).filter((t) => activeToolSite === 'all' || t.site === activeToolSite);
  toolsCatalog.replaceChildren();
  const frag = document.createDocumentFragment();
  for (const t of tools) {
    const card = document.createElement('div');
    card.className = 'tool-item';
    const head = document.createElement('div');
    head.className = 'tool-head';
    const name = document.createElement('code');
    name.className = 'tool-name mono';
    name.textContent = t.name;
    const badge = document.createElement('span');
    badge.className = `badge-rw ${t.requiresWrite ? 'write' : 'read'}`;
    badge.textContent = t.requiresWrite ? 'write' : 'read';
    head.append(name, badge);
    const desc = document.createElement('p');
    desc.className = 'tool-desc';
    // Grouped tools carry a multi-line action list; show the summary line + action chips.
    desc.textContent = String(t.description || '').split('\n')[0];
    card.append(head, desc);
    if (Array.isArray(t.actions) && t.actions.length) {
      const actions = document.createElement('div');
      actions.className = 'tool-actions';
      for (const a of t.actions) {
        const chip = document.createElement('code');
        chip.className = 'tool-action mono';
        chip.textContent = a;
        actions.append(chip);
      }
      card.append(actions);
    }
    frag.append(card);
  }
  toolsCatalog.append(frag);
}

function renderOverview() {
  if (!overviewData) return;
  endpointBadge.textContent = overviewData.mcpEndpoint;
  totalToolsPill.textContent = overviewData.totalOperations && overviewData.totalOperations !== overviewData.totalTools
    ? `${overviewData.totalTools} 个工具 · ${overviewData.totalOperations} 项操作`
    : `${overviewData.totalTools} 个工具`;

  // Sites grid
  sitesGrid.replaceChildren();
  for (const s of overviewData.sites || []) {
    const card = document.createElement('article');
    card.className = 'site-card lg-panel';
    const top = document.createElement('div');
    top.className = 'site-top';
    const title = document.createElement('span');
    title.className = 'site-name';
    title.textContent = s.name;
    const status = document.createElement('span');
    status.className = `status-dot ${s.ok ? 'ok' : 'down'}`;
    status.textContent = s.ok ? '在线' : '异常';
    top.append(title, status);

    const sub = document.createElement('p');
    sub.className = 'muted-sm';
    sub.textContent = s.ok ? s.label : (s.error || '未连接');

    const meta = document.createElement('div');
    meta.className = 'site-meta';
    const prefix = document.createElement('code');
    prefix.className = 'site-prefix mono';
    prefix.textContent = `${s.prefix}*`;
    const count = document.createElement('span');
    count.className = 'mono';
    count.textContent = s.operationCount && s.operationCount !== s.toolCount
      ? `${s.toolCount} 工具 / ${s.operationCount} 操作`
      : `${s.toolCount} 工具`;
    meta.append(prefix, count);

    card.append(top, sub, meta);
    sitesGrid.append(card);
  }

  // API keys
  keysList.replaceChildren();
  const keys = overviewData.apiKeys || [];
  if (!keys.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-row';
    empty.textContent = '暂无统一密钥，请在上方生成一枚给 Codex / Claude Code / Antigravity 使用。';
    keysList.append(empty);
  } else {
    for (const k of keys) {
      const row = document.createElement('div');
      row.className = 'list-row';
      const main = document.createElement('div');
      main.className = 'list-row-main';
      const title = document.createElement('div');
      title.className = 'list-row-title';
      title.textContent = k.name;
      const prefix = document.createElement('code');
      prefix.className = 'mono muted-sm';
      prefix.textContent = k.keyPrefix;
      title.append(prefix);
      const sub = document.createElement('div');
      sub.className = 'list-row-sub mono';
      sub.textContent = `${k.scopes.join('+')} · ${k.sites.join(',')} · 最近使用 ${formatTime(k.lastUsedAt)}${k.revokedAt ? ' · 已撤销' : ''}`;
      main.append(title, sub);
      row.append(main);
      if (!k.revokedAt) {
        const rev = document.createElement('button');
        rev.type = 'button';
        rev.className = 'btn btn-danger btn-sm';
        rev.textContent = '撤销';
        rev.addEventListener('click', () => revokeKey(k));
        row.append(rev);
      }
      keysList.append(row);
    }
  }

  // OAuth grants
  grantsList.replaceChildren();
  const grants = overviewData.oauthGrants || [];
  if (!grants.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-row';
    empty.textContent = '暂无已授权的远程 OAuth 客户端。';
    grantsList.append(empty);
  } else {
    for (const g of grants) {
      const row = document.createElement('div');
      row.className = 'list-row';
      const main = document.createElement('div');
      main.className = 'list-row-main';
      const title = document.createElement('div');
      title.className = 'list-row-title';
      title.textContent = g.clientName;
      const sub = document.createElement('div');
      sub.className = 'list-row-sub mono';
      sub.textContent = `${g.scopes.join('+')} · ${g.sites.join(',')} · 最近使用 ${formatTime(g.lastUsedAt)}${g.revokedAt ? ' · 已断开' : ''}`;
      main.append(title, sub);
      row.append(main);
      if (!g.revokedAt) {
        const rev = document.createElement('button');
        rev.type = 'button';
        rev.className = 'btn btn-danger btn-sm';
        rev.textContent = '断开';
        rev.addEventListener('click', () => revokeGrant(g));
        row.append(rev);
      }
      grantsList.append(row);
    }
  }

  // Audit log
  auditList.replaceChildren();
  const logs = overviewData.auditLogs || [];
  if (!logs.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-row';
    empty.textContent = '尚无工具调用记录。';
    auditList.append(empty);
  } else {
    for (const a of logs) {
      const row = document.createElement('div');
      row.className = 'list-row';
      const main = document.createElement('div');
      main.className = 'list-row-main';
      const title = document.createElement('div');
      title.className = 'list-row-title mono';
      title.textContent = a.toolName;
      const sub = document.createElement('div');
      sub.className = 'list-row-sub';
      sub.textContent = `${a.principalLabel} · ${formatTime(a.createdAt)} · ${a.durationMs}ms`;
      main.append(title, sub);
      const badge = document.createElement('span');
      badge.className = `status-dot ${a.ok ? 'ok' : 'down'}`;
      badge.textContent = a.ok ? 'OK' : (a.errorCode || 'ERR');
      row.append(main, badge);
      auditList.append(row);
    }
  }

  renderSnippet();
  renderToolsCatalog();
}

async function loadOverview() {
  const res = await api('/api/hub/overview');
  overviewData = await res.json();
  showView('app');
  renderOverview();
}

async function revokeKey(k) {
  if (!confirm(`确认撤销密钥「${k.name}」？使用该密钥的客户端将立即失去访问权限。`)) return;
  await api(`/api/hub/keys/${encodeURIComponent(k.id)}`, { method: 'DELETE' });
  showToast('密钥已撤销');
  await loadOverview();
}

async function revokeGrant(g) {
  if (!confirm(`确认断开 OAuth 应用「${g.clientName}」？`)) return;
  await api(`/api/hub/grants/${encodeURIComponent(g.id)}`, { method: 'DELETE' });
  showToast('OAuth 授权已断开');
  await loadOverview();
}

// ---- OAuth Consent Flow ----
async function loadConsent(reqId) {
  showView('consent');
  consentError.hidden = true;
  const res = await api(`/api/oauth/request/${encodeURIComponent(reqId)}`);
  const body = await res.json();
  if (!res.ok) {
    consentBody.hidden = true;
    consentError.hidden = false;
    consentError.textContent = body.error || '授权请求无效或已过期。';
    return;
  }
  pendingConsent = body.request;
  consentClientName.textContent = pendingConsent.clientName;
  consentClientMeta.textContent = `回调域名：${pendingConsent.redirectHost} · 资源：${pendingConsent.resource}`;
  consentScopeRead.checked = pendingConsent.requestedScopes.includes('read');
  consentScopeWrite.checked = pendingConsent.requestedScopes.includes('write');

  consentSitesEl.replaceChildren();
  for (const s of hubConfig.sites || []) {
    const label = document.createElement('label');
    label.className = 'chip-check';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = s.id;
    input.checked = true;
    const span = document.createElement('span');
    span.textContent = s.name;
    label.append(input, span);
    consentSitesEl.append(label);
  }
}

consentApproveBtn.addEventListener('click', async () => {
  if (!pendingConsent) return;
  const scopes = [];
  if (consentScopeRead.checked) scopes.push('read');
  if (consentScopeWrite.checked) scopes.push('write');
  if (!scopes.length) {
    showToast('至少勾选一项权限');
    return;
  }
  const sites = [...consentSitesEl.querySelectorAll('input:checked')].map((el) => el.value);
  if (!sites.length) {
    showToast('至少勾选一个站点');
    return;
  }
  consentApproveBtn.disabled = true;
  try {
    const res = await api('/api/oauth/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: pendingConsent.id, csrfToken: pendingConsent.csrfToken, scopes, sites }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || '授权失败');
    location.href = body.redirectUrl;
  } catch (err) {
    consentApproveBtn.disabled = false;
    showToast(err.message);
  }
});

consentDenyBtn.addEventListener('click', async () => {
  if (!pendingConsent) return;
  const res = await api('/api/oauth/deny', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: pendingConsent.id, csrfToken: pendingConsent.csrfToken }),
  });
  const body = await res.json();
  if (res.ok && body.redirectUrl) location.href = body.redirectUrl;
});

// ---- Event Bindings ----
createKeyForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = keyNameInput.value.trim();
  const scopes = [...createKeyForm.querySelectorAll('input[name="scope"]:checked')].map((i) => i.value);
  const sites = [...createKeyForm.querySelectorAll('input[name="site"]:checked')].map((i) => i.value);
  if (!name || !scopes.length || !sites.length) {
    showToast('请填写名称并至少选择一个权限与站点');
    return;
  }
  const res = await api('/api/hub/keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, scopes, sites, expiresInDays: keyDaysSelect.value ? Number(keyDaysSelect.value) : null }),
  });
  const body = await res.json();
  if (!res.ok) {
    showToast(body.error || '创建失败');
    return;
  }
  latestRawKey = body.rawKey;
  newKeyValue.textContent = body.rawKey;
  newKeyBox.hidden = false;
  keyNameInput.value = '';
  await copyText(body.rawKey);
  showToast('新密钥已生成并复制到剪贴板');
  await loadOverview();
});

document.querySelector('#copy-new-key').addEventListener('click', async () => {
  if (latestRawKey && await copyText(latestRawKey)) showToast('密钥已复制');
});
document.querySelector('#copy-endpoint').addEventListener('click', async () => {
  if (await copyText(overviewData?.mcpEndpoint || hubConfig.mcpEndpoint)) showToast('MCP 地址已复制');
});
document.querySelector('#copy-snippet').addEventListener('click', async () => {
  if (await copyText(snippetCode.textContent || '')) showToast('接入配置已复制');
});
document.querySelector('#refresh-btn').addEventListener('click', () => loadOverview().then(() => showToast('已刷新')));
document.querySelector('#logout-btn').addEventListener('click', () => {
  if (confirm('退出将同时退出所有 dkz12345 站点统一账号，确定退出吗？')) {
    void authClient?.signOut(`${location.origin}/`);
  }
});

for (const btn of document.querySelectorAll('[data-snippet]')) {
  btn.addEventListener('click', () => {
    activeSnippet = btn.dataset.snippet;
    for (const b of document.querySelectorAll('[data-snippet]')) b.classList.toggle('active', b === btn);
    renderSnippet();
  });
}

for (const btn of document.querySelectorAll('[data-tool-site]')) {
  btn.addEventListener('click', () => {
    activeToolSite = btn.dataset.toolSite;
    for (const b of document.querySelectorAll('[data-tool-site]')) b.classList.toggle('active', b === btn);
    renderToolsCatalog();
  });
}

gatePrimary.addEventListener('click', () => {
  const s = gatePrimary.dataset.state;
  if (s === 'signed-out') authClient?.signIn(location.href);
  else if (s === 'reauth') authClient?.reauth(location.href);
  else if (s === 'not-owner') void authClient?.signOut(location.href);
  else location.reload();
});

// ---- Boot ----
const savedTheme = localStorage.getItem(THEME_KEY);
applyTheme(['light', 'dark', 'system'].includes(savedTheme) ? savedTheme : 'light', false);
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (document.documentElement.dataset.theme === 'system') syncThemeColor('system');
});

try {
  const cfgRes = await fetch('/api/config');
  if (cfgRes.ok) hubConfig = await cfgRes.json();
  authClient = await bootDkzAuth({ authUrl: hubConfig.authUrl });
  if (!authClient.signedIn) {
    showGate('signed-out');
  } else if (location.pathname === '/oauth/consent') {
    const reqId = new URLSearchParams(location.search).get('req');
    if (reqId) await loadConsent(reqId);
    else await loadOverview();
  } else {
    await loadOverview();
  }
} catch (err) {
  if (!err?.gateHandled) showGate('offline');
}