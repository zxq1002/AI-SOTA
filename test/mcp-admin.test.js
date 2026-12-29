// MCP 后台管理：总览、共享客户端聚合、服务页、来源表单错误、响应头与旧 URL 下线。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { registerMcpAdmin } from '../src/routes/mcp-admin.js';
import { reportCategoriesPanel } from '../src/views/mcp.js';

const verifier = 'm'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const redirectUri = 'https://chatgpt.com/connector/oauth/test-connector';
const form = { 'content-type': 'application/x-www-form-urlencoded' };

async function setup(t) {
  const db = openDb(':memory:');
  const config = {
    siteTitle: '测试站点', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'mcp-pass', trustProxy: true,
    sessionSecret: 'test-secret', secureCookies: false, maxUploadMB: 5, localConfigPath: '/nonexistent/mcp-config.json',
  };
  const app = buildApp({ db, config });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const login = await app.inject({ method: 'POST', url: '/admin/login', headers: form, payload: 'username=admin&password=mcp-pass' });
  const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
  const get = (url) => app.inject({ url, cookies });
  const dashboard = await get('/admin');
  const csrf = dashboard.body.match(/name="_csrf" value="([^"]+)"/)[1];
  const post = (url, data = {}) => app.inject({ method: 'POST', url, cookies, headers: form, payload: new URLSearchParams({ _csrf: csrf, ...data }).toString() });
  const feed = app.briefings.createFeed({ channel_key: 'chatgpt', name: '每日科技', transports: ['mcp', 'http'] }, 'admin');
  const register = (oauth) => {
    oauth.openRegistration();
    return oauth.register({ redirect_uris: [redirectUri], client_name: 'MCP 测试客户端', token_endpoint_auth_method: 'none' }, { ip: '127.0.0.1' });
  };
  const authorizeReport = (client, { requested = ['reports:publish', 'reports:read'], approved = requested, offline = true } = {}) => {
    const request = app.reportOAuth.authorize({
      client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', resource: app.reportOAuth.resource,
      scope: [...requested, ...(offline ? ['offline_access'] : [])].join(' '), code_challenge: challenge, code_challenge_method: 'S256',
    }, { ip: '127.0.0.1' });
    app.reportOAuth.requestForSession(request.id, 'admin-session');
    return app.reportOAuth.consent(request.id, {
      sessionId: 'admin-session', approve: true, scopes: approved, offlineAccess: offline, totpVerified: true,
    });
  };
  const authorizeBriefing = (client) => {
    const request = app.briefingOAuth.authorize({
      client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', resource: app.briefingOAuth.resource,
      scope: 'briefings:submit briefings:read-own offline_access', code_challenge: challenge, code_challenge_method: 'S256',
    }, { ip: '127.0.0.1' });
    app.briefingOAuth.requestForSession(request.id, 'admin-session');
    return app.briefingOAuth.consent(request.id, {
      sessionId: 'admin-session', approve: true, channelKey: 'chatgpt', feedIds: [feed.id],
      scopes: ['briefings:submit', 'briefings:read-own'], offlineAccess: true, totpVerified: true,
    });
  };
  const exchangeBriefing = (client, approved) => app.briefingOAuth.token({
    grant_type: 'authorization_code', client_id: client.client_id, resource: app.briefingOAuth.resource,
    redirect_uri: redirectUri, code: new URL(approved.redirect).searchParams.get('code'), code_verifier: verifier,
  });
  const exchangeReport = (client, approved) => app.reportOAuth.token({
    grant_type: 'authorization_code', client_id: client.client_id, resource: app.reportOAuth.resource,
    redirect_uri: redirectUri, code: new URL(approved.redirect).searchParams.get('code'), code_verifier: verifier,
  });
  return { app, db, config, feed, cookies, csrf, get, post, register, authorizeReport, authorizeBriefing, exchangeReport, exchangeBriefing };
}

test('MCP 总览与共享客户端：报告/简报授权计数、待兑换、最近令牌分开显示', async (t) => {
  const s = await setup(t);
  const client = s.register(s.app.reportOAuth);
  s.authorizeReport(client);
  s.authorizeBriefing(client);

  const overview = (await s.get('/admin/mcp')).body;
  assert.match(overview, /科技资讯简报 MCP/);
  assert.match(overview, /报告发布 MCP/);
  assert.match(overview, /共享能力/);
  assert.match(overview, /MCP 服务/);
  const reportOverview = (await s.get('/admin/mcp/reports')).body;
  assert.match(reportOverview, /已开放分类/);
  assert.match(reportOverview, /报告解读/);
  assert.match(reportOverview, /get_interpretation_format_spec/);
  assert.match(reportOverview, /reports:private:read/);
  assert.match(reportOverview, /读取已上架私密报告（需基础读取）/);
  assert.match(reportOverview, /整条吊销/);
  assert.match(overview, /reports:private:read/);
  assert.match(overview, /读取已上架私密报告（需基础读取）/);
  assert.match((await s.get('/admin/mcp/briefings')).body, /固定令牌/);

  const clients = (await s.get('/admin/mcp/clients')).body;
  assert.match(clients, /MCP 客户端与回调/);
  assert.match(clients, /简报授权<\/dt><dd>现存 1 · 待兑换 1/);
  assert.match(clients, /报告授权<\/dt><dd>现存 1 · 待兑换 1/);
  assert.ok(!clients.includes('无法调用'), '不再以单一资源判断客户端不可调用');
  assert.match(clients, /查看报告授权/);
  assert.match(clients, /停用（影响两个服务）/);

  const reportClients = (await s.get('/admin/mcp/reports/clients')).body;
  assert.match(reportClients, /MCP 测试客户端/);
  assert.match(reportClients, /现存 1 · 待兑换 1/);
  const briefingClients = (await s.get('/admin/mcp/briefings/clients')).body;
  assert.match(briefingClients, /MCP 测试客户端/);
  assert.match(briefingClients, /现存 1 · 待兑换 1/);

  const filtered = (await s.get(`/admin/mcp/reports/authorizations?client=${encodeURIComponent(client.client_id)}`)).body;
  assert.match(filtered, /正在筛选客户端/);
  assert.match(filtered, /清除筛选/);
  assert.match(filtered, /待兑换：授权码/);
  assert.match(filtered, /href="\/admin\/mcp\/clients#client-/);
  assert.match(filtered, /检索和阅读公开报告、查询格式规约与报告状态/);
  assert.ok(!filtered.includes('读取已上架私密报告（需基础读取）'), '旧授权不得暗示已批准私有读');
  assert.match(filtered, /撤销须整条吊销该授权/);
  // 新批准私有读的授权才展示私有权限与中文标签
  const privateClient = s.register(s.app.reportOAuth);
  const dualApproved = s.authorizeReport(privateClient, {
    requested: ['reports:read', 'reports:private:read'],
    approved: ['reports:read', 'reports:private:read'],
  });
  const dualView = (await s.get(`/admin/mcp/reports/authorizations?client=${encodeURIComponent(privateClient.client_id)}`)).body;
  assert.ok(dualView.includes(dualApproved.grantId));
  assert.match(dualView, /检索和阅读公开报告、查询格式规约与报告状态/);
  assert.match(dualView, /读取已上架私密报告（需基础读取）/);
  assert.match(dualView, /旧授权不含 reports:private:read/);
});

test('报告授权兑换后最近令牌更新，待兑换归零；服务卡不展示可调用结论', async (t) => {
  const s = await setup(t);
  const client = s.register(s.app.reportOAuth);
  const approved = s.authorizeReport(client);
  const before = (await s.get('/admin/mcp/clients')).body;
  assert.match(before, /报告授权<\/dt><dd>现存 1 · 待兑换 1/);
  assert.match(before, /最近令牌<\/dt><dd>简报 — · 报告 —/);
  assert.ok(!before.includes('当前可调用'));
  const tokens = s.exchangeReport(client, approved);
  assert.match(tokens.access_token, /^rsa_/);
  const after = (await s.get('/admin/mcp/clients')).body;
  assert.match(after, /报告授权<\/dt><dd>现存 1 · 待兑换 0/);
  assert.doesNotMatch(after, /最近令牌<\/dt><dd>简报 — · 报告 —/);
});

test('MCP 管理页最终响应头为 same-origin + no-store；旧管理 URL 登录态 404，同意页保留', async (t) => {
  const s = await setup(t);
  for (const url of ['/admin/mcp', '/admin/mcp?x=1', '/admin/mcp/reports', '/admin/mcp/clients', '/admin/mcp/briefings/sources']) {
    const res = await s.get(url);
    assert.equal(res.statusCode, 200, url);
    assert.equal(res.headers['referrer-policy'], 'same-origin', url);
    assert.equal(res.headers['cache-control'], 'no-store', url);
  }
  const missing = await s.get('/admin/mcp/not-a-page');
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.headers['referrer-policy'], 'same-origin');
  for (const url of ['/admin/oauth', '/admin/oauth/callbacks', '/admin/report-oauth', '/admin/report-oauth/auto-publish', '/admin/briefings/connections']) {
    assert.equal((await s.get(url)).statusCode, 404, url);
  }
  assert.equal((await s.get('/admin/briefings/connections/')).statusCode, 301, '尾斜杠先规范化');
  assert.equal((await s.app.inject({ url: '/admin/briefings/connections' })).statusCode, 302, '匿名请求先进入登录检查');
  const client = s.register(s.app.reportOAuth);
  const request = s.app.reportOAuth.authorize({
    client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', resource: s.app.reportOAuth.resource,
    scope: 'reports:publish offline_access', code_challenge: challenge, code_challenge_method: 'S256',
  }, { ip: '127.0.0.1' });
  const consent = await s.get(`/admin/report-oauth/consent/${request.id}`);
  assert.equal(consent.statusCode, 200);
  assert.equal(consent.headers['referrer-policy'], 'same-origin');
});

test('来源管理沿用简报表单错误分支：缺少推送协议返回 400，不变成 303', async (t) => {
  const s = await setup(t);
  const res = await s.post('/admin/mcp/briefings/sources/feeds', { channel_key: '__new__', channel_name: '无协议来源', name: '无协议系列' });
  assert.equal(res.statusCode, 400);
  assert.equal(res.headers['referrer-policy'], 'same-origin');
  assert.match(res.body, /简报操作未完成/);
});

test('报告发布设置：关闭/开启自动上架并刷新页面状态', async (t) => {
  const s = await setup(t);
  assert.equal(s.app.store.reportMcpAutoPublish(), true);
  const settingsPost = await s.post('/admin/mcp/reports/settings', { enabled: '0' });
  assert.equal(settingsPost.statusCode, 303);
  assert.equal(settingsPost.headers['referrer-policy'], 'same-origin');
  assert.equal(settingsPost.headers['cache-control'], 'no-store');
  assert.equal(s.app.store.reportMcpAutoPublish(), false);
  assert.match((await s.get('/admin/mcp/reports/settings')).body, /已关闭/);
  assert.equal((await s.post('/admin/mcp/reports/settings', { enabled: '1' })).statusCode, 303);
  assert.equal(s.app.store.reportMcpAutoPublish(), true);
});

test('简报 HTTP 状态查询只接受固定令牌，两类 OAuth 访问令牌均 401', async (t) => {
  const s = await setup(t);
  const fixed = s.app.briefings.createToken({
    name: '状态查询', channel_key: 'chatgpt', feed_ids: [s.feed.id],
    scopes: ['briefings:submit', 'briefings:read-own'], transports: ['http'],
  }, 'admin');
  const identity = s.app.briefings.authenticate(fixed.token, 'http');
  const briefDate = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  s.app.briefings.submit({
    feed_id: s.feed.id, brief_date: briefDate, title: '状态测试',
    generated_at: new Date().toISOString(), markdown: '这是一段完整的公开科技资讯内容。',
  }, identity, { transport: 'http' });
  const headers = { host: 'reports.test', 'x-forwarded-proto': 'https' };
  const status = await s.app.inject({ url: `/briefings-api/v1/briefings/${s.feed.id}/${briefDate}/status`, headers: { ...headers, authorization: `Bearer ${fixed.token}` } });
  assert.equal(status.statusCode, 200, status.body);
  assert.equal(status.json().feed_id, s.feed.id);

  const client = s.register(s.app.reportOAuth);
  const reportTokens = s.exchangeReport(client, s.authorizeReport(client));
  const reportDenied = await s.app.inject({ url: `/briefings-api/v1/briefings/${s.feed.id}/${briefDate}/status`, headers: { ...headers, authorization: `Bearer ${reportTokens.access_token}` } });
  assert.equal(reportDenied.statusCode, 401, reportDenied.body);

  const briefClient = s.register(s.app.briefingOAuth);
  const briefTokens = s.exchangeBriefing(briefClient, s.authorizeBriefing(briefClient));
  const briefDenied = await s.app.inject({ url: `/briefings-api/v1/briefings/${s.feed.id}/${briefDate}/status`, headers: { ...headers, authorization: `Bearer ${briefTokens.access_token}` } });
  assert.equal(briefDenied.statusCode, 401, briefDenied.body);
});

test('共享停用外层事务：第二侧失败时简报侧一并回滚', async (t) => {
  const s = await setup(t);
  const client = s.register(s.app.reportOAuth);
  s.authorizeBriefing(client);
  const original = s.app.reportOAuth.setClientEnabled;
  s.app.reportOAuth.setClientEnabled = () => { throw new Error('second side failed'); };
  const res = await s.post(`/admin/mcp/clients/${encodeURIComponent(client.client_id)}/disable`);
  s.app.reportOAuth.setClientEnabled = original;
  assert.notEqual(res.statusCode, 303);
  assert.equal(s.db.get('SELECT disabled_at FROM briefing_oauth_clients WHERE client_id=:id', { id: client.client_id }).disabled_at, null);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants WHERE client_id=:id AND revoked_at IS NULL', { id: client.client_id }).n, 1);
});

test('共享删除清理两侧授权与客户端行', async (t) => {
  const s = await setup(t);
  const client = s.register(s.app.reportOAuth);
  s.authorizeReport(client);
  s.authorizeBriefing(client);
  const res = await s.post(`/admin/mcp/clients/${encodeURIComponent(client.client_id)}/delete`, { confirm: 'delete' });
  assert.equal(res.statusCode, 303);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants WHERE client_id=:id', { id: client.client_id }).n, 0);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM report_oauth_grants WHERE client_id=:id', { id: client.client_id }).n, 0);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM briefing_oauth_clients WHERE client_id=:id', { id: client.client_id }).n, 0);
});

test('授权页客户端筛选区分缺省、合法单值、未知与非法/重复参数', async (t) => {
  const s = await setup(t);
  const first = s.register(s.app.reportOAuth);
  const second = s.register(s.app.reportOAuth);
  s.authorizeReport(first);
  s.authorizeReport(second);
  s.authorizeBriefing(first);
  s.authorizeBriefing(second);
  const grants = s.app.reportOAuth.listConnections().grants;
  assert.equal(grants.length, 2);
  const briefingGrants = s.app.briefingOAuth.listConnections().grants;
  const firstBriefGrant = briefingGrants.find((g) => g.client_id === first.client_id);
  const firstGrant = grants.find((g) => g.client_id === first.client_id);
  const secondGrant = grants.find((g) => g.client_id === second.client_id);

  const all = (await s.get('/admin/mcp/reports/authorizations')).body;
  assert.ok(all.includes(firstGrant.grant_id) && all.includes(secondGrant.grant_id));

  const one = (await s.get(`/admin/mcp/reports/authorizations?client=${encodeURIComponent(first.client_id)}`)).body;
  assert.ok(one.includes(firstGrant.grant_id) && !one.includes(secondGrant.grant_id));

  const star = (await s.get('/admin/mcp/reports/authorizations?client=%2A')).body;
  assert.match(star, /筛选参数无效，已显示空结果/);
  assert.ok(!star.includes(firstGrant.grant_id) && !star.includes(secondGrant.grant_id));

  const repeated = (await s.get(`/admin/mcp/reports/authorizations?client=${encodeURIComponent(first.client_id)}&client=${encodeURIComponent(second.client_id)}`)).body;
  assert.match(repeated, /筛选参数无效，已显示空结果/);
  assert.ok(!repeated.includes(firstGrant.grant_id));

  const unknown = (await s.get('/admin/mcp/reports/authorizations?client=not-a-client')).body;
  assert.match(unknown, /该客户端暂无授权记录/);
  assert.ok(!unknown.includes(firstGrant.grant_id));

  const briefStar = (await s.get('/admin/mcp/briefings/authorizations?client=%2A')).body;
  assert.match(briefStar, /筛选参数无效，已显示空结果/);
  assert.ok(!briefStar.includes(firstBriefGrant.grant_id));
  const briefOne = (await s.get(`/admin/mcp/briefings/authorizations?client=${encodeURIComponent(first.client_id)}`)).body;
  assert.ok(briefOne.includes(firstBriefGrant.grant_id));

  const revoked = await s.post(`/admin/mcp/reports/authorizations/${encodeURIComponent(firstGrant.grant_id)}/revoke`, { client: first.client_id });
  assert.equal(revoked.statusCode, 303);
  assert.match(revoked.headers.location, new RegExp(`\\?client=${encodeURIComponent(first.client_id)}$`));
});

test('OAuth 配置未启用时仍展示已保存的报告授权与共享计数', async (t) => {
  const s = await setup(t);
  const client = s.register(s.app.reportOAuth);
  s.authorizeReport(client);
  const grantId = s.app.reportOAuth.listConnections().grants[0].grant_id;
  const app2 = buildApp({ db: s.db, config: { ...s.config, publicUrl: '' } });
  await app2.ready();
  t.after(() => app2.close());
  const login = await app2.inject({ method: 'POST', url: '/admin/login', headers: form, payload: 'username=admin&password=mcp-pass' });
  const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
  const clients = (await app2.inject({ url: '/admin/mcp/clients', cookies })).body;
  assert.match(clients, /报告授权<\/dt><dd>现存 1 · 待兑换 1/);
  const auth = (await app2.inject({ url: '/admin/mcp/reports/authorizations', cookies })).body;
  assert.ok(auth.includes(grantId));
  assert.match(auth, /OAuth 连接暂不可用/);
  const overview = (await app2.inject({ url: '/admin/mcp', cookies })).body;
  assert.match(overview, /报告发布 MCP/);
  assert.match(overview, /未配置/);
});

test('MCP 总览的来源数使用来源而非系列数', async (t) => {
  const s = await setup(t);
  s.app.briefings.createFeed({ channel_key: 'muse', name: '科技日报', transports: ['mcp'] }, 'admin');
  assert.match((await s.get('/admin/mcp')).body, /4 个来源/);
  assert.match((await s.get('/admin/mcp/briefings')).body, /来源<\/dt><dd>4 个/);
});

test('仅挂载简报实例时不注册报告吊销入口', async (t) => {
  const app = Fastify({ logger: false });
  app.register(async (admin) => {
    registerMcpAdmin(admin, {
      oauth: { enabled: true, resource: 'https://reports.test/mcp/briefings' },
      briefings: { listFeeds: () => [], listChannels: () => [], listTokens: () => [] },
    });
  });
  await app.ready();
  t.after(() => app.close());
  const res = await app.inject({ method: 'POST', url: '/admin/mcp/reports/authorizations/x/revoke', headers: form, payload: '_csrf=x' });
  assert.equal(res.statusCode, 404);
});

test('同名客户端只读提示，不合并授权与操作', async (t) => {
  const s = await setup(t);
  const first = s.register(s.app.reportOAuth);
  const second = s.register(s.app.reportOAuth);
  const page = (await s.get('/admin/mcp/clients')).body;
  assert.match(page, /同一个智能体可能因多个连接器注册出多个客户端/);
  assert.match(page, /同名客户端 2 个/);
  assert.equal((page.match(/class="oauth-connection" id="client-/g) || []).length, 2);
  assert.ok(page.includes(first.client_id) && page.includes(second.client_id));
  assert.equal((page.match(/\/admin\/mcp\/clients\/[^/]+\/disable/g) || []).length, 2, '每个身份独立停用');
});

test('报告发布 MCP 页面通用工具按注册表展示全部工具且与分类工具隔离', async (t) => {
  const s = await setup(t);
  const page = (await s.get('/admin/mcp/reports')).body;
  const panel = page.slice(page.indexOf('<h2>已开放分类</h2>'));
  const commonRow = panel.match(/<dt>通用工具<\/dt><dd>([\s\S]*?)<\/dd>/)?.[1];
  assert.equal(
    commonRow,
    '<code>get_report_status</code> <code>search_reports</code> <code>list_recent_reports</code> <code>get_report_outline</code> <code>get_report</code>（跨分类）',
  );
  assert.ok(!commonRow.includes('get_interpretation_format_spec'));
  assert.ok(!commonRow.includes('publish_interpretation_report'));
  const toolsRow = panel.match(/<dt>工具<\/dt><dd>([\s\S]*?)<\/dd>/)?.[1];
  assert.equal(toolsRow, '<code>get_interpretation_format_spec</code> <code>publish_interpretation_report</code>');
  assert.match(panel, /<dt>权限<\/dt><dd>分类发布 <code>reports:publish<\/code> · 通用读取 <code>reports:read<\/code> · 私密读取（需通用读取） <code>reports:private:read<\/code><\/dd>/);
});

test('reportCategoriesPanel 动态派生通用工具：注册表增删、声明顺序、去重与未定义过滤', () => {
  const tools = [
    { name: 'alpha' }, { name: 'beta' }, { name: 'zeta' },
    { name: 'spec_tool' }, { name: 'publish_tool' }, { name: 'research_tool' },
  ];
  const registry = [
    { category: null, tools: ['zeta', 'alpha', 'alpha', 'ghost'] },
    { category: 'interpretation', spec: 'report-format-spec', tools: ['spec_tool', 'publish_tool'] },
    { category: null, tools: ['beta', 'zeta', 'ghost', 'alpha'] },
    { category: 'research', spec: 'x', tools: ['research_tool'] },
  ];
  const rendered = String(reportCategoriesPanel({ registry, tools }));
  const commonRows = [...rendered.matchAll(/<dt>通用工具<\/dt><dd>([\s\S]*?)<\/dd>/g)].map((match) => match[1]);
  assert.equal(commonRows.length, 2);
  for (const row of commonRows) {
    assert.equal(row, '<code>zeta</code> <code>alpha</code> <code>beta</code>（跨分类）');
    assert.ok(!row.includes('ghost'));
    assert.ok(!row.includes('spec_tool'));
    assert.ok(!row.includes('publish_tool'));
    assert.ok(!row.includes('get_report_status'));
  }
  assert.match(rendered, /<strong>报告解读<\/strong>/);
  assert.match(rendered, /<dt>工具<\/dt><dd><code>spec_tool<\/code> <code>publish_tool<\/code><\/dd>/);
  assert.match(rendered, /<strong>research<\/strong>/);
  assert.match(rendered, /<dt>工具<\/dt><dd><code>research_tool<\/code><\/dd>/);

  const added = String(reportCategoriesPanel({
    registry: [{ category: 'interpretation', tools: ['spec_tool'] }, { category: null, tools: ['beta'] }],
    tools: [{ name: 'beta' }, { name: 'spec_tool' }],
  }));
  assert.match(added, /<dt>通用工具<\/dt><dd><code>beta<\/code>（跨分类）<\/dd>/);
  assert.ok(!added.includes('get_report_status'));
  assert.ok(!added.includes('search_reports'));

  const removed = String(reportCategoriesPanel({
    registry: [{ category: 'interpretation', tools: ['spec_tool'] }],
    tools: [{ name: 'spec_tool' }, { name: 'get_report_status' }],
  }));
  assert.ok(!removed.includes('get_report_status'));
  assert.ok(!removed.includes('search_reports'));
  assert.match(removed, /<dt>工具<\/dt><dd><code>spec_tool<\/code><\/dd>/);

  const escaped = String(reportCategoriesPanel({
    registry: [{ category: 'x', tools: ['<img src=x>'] }, { category: null, tools: ['<script>'] }],
    tools: [{ name: '<img src=x>' }, { name: '<script>' }],
  }));
  assert.ok(!escaped.includes('<img src=x>') && !escaped.includes('<script>'));
  assert.match(escaped, /<code>&lt;script&gt;<\/code>/);
});
