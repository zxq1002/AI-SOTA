import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Fastify, { LogController } from 'fastify';
import formbody from '@fastify/formbody';
import { openDb } from '../src/db.js';
import { createBriefingOAuth } from '../src/services/briefing-oauth.js';
import { createReportOAuth } from '../src/services/report-oauth.js';
import { registerBriefingOAuth, registerBriefingOAuthAdmin } from '../src/routes/briefing-oauth.js';
import { registerMcpAdmin } from '../src/routes/mcp-admin.js';

const verifier = 'v'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const redirectUri = 'https://chatgpt.com/connector/oauth/test-connector';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const error = (name, status) => (e) => e.error === name && (!status || e.status === status);
const RESOURCE = 'https://reports.test/mcp/reports';

function fixture(t, options = {}) {
  const db = openDb(':memory:');
  let time = Date.parse('2026-11-23T12:00:00Z');
  const audit = [];
  db.run(`INSERT OR IGNORE INTO briefing_feeds(id,channel_key,name,transports,created_at,updated_at)
    VALUES('feed-chatgpt','chatgpt','每日科技','["mcp","http"]','2026-11-23','2026-11-23')`);
  const args = { publicUrl: 'https://reports.test', clock: () => time, store: { audit: (...values) => audit.push(values) }, ...options };
  const briefingOauth = createBriefingOAuth(db, args);
  const reportOauth = createReportOAuth(db, args);
  t.after(() => db.close());
  return { db, briefingOauth, reportOauth, audit, advance: (ms) => { time += ms; }, time: () => time };
}
function register(oauth) {
  oauth.openRegistration();
  return oauth.register({ redirect_uris: [redirectUri], client_name: '报告客户端', token_endpoint_auth_method: 'none' }, { ip: '127.0.0.1' });
}
function authorize(oauth, client, resource, extra = {}) {
  return oauth.authorize({
    client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code',
    resource, scope: 'reports:publish reports:read offline_access',
    code_challenge: challenge, code_challenge_method: 'S256', ...extra,
  }, { ip: '127.0.0.1' });
}
function approveReport(oauth, request, extra = {}) {
  oauth.requestForSession(request.id, 'admin-session');
  return oauth.consent(request.id, {
    sessionId: 'admin-session', approve: true, scopes: ['reports:publish', 'reports:read'],
    offlineAccess: true, totpVerified: true, ...extra,
  });
}
function tokenBody(oauth, client, approved, extra = {}) {
  return {
    grant_type: 'authorization_code', client_id: client.client_id, resource: oauth.resource,
    redirect_uri: redirectUri, code: new URL(approved.redirect).searchParams.get('code'),
    code_verifier: verifier, ...extra,
  };
}

test('报告资源完整生命周期：共享注册、独立授权表、scopes 只含 reports、刷新轮换与吊销', (t) => {
  const { db, reportOauth, briefingOauth, audit } = fixture(t);
  assert.equal(reportOauth.resource, RESOURCE);
  assert.equal(reportOauth.metadataUrl, 'https://reports.test/.well-known/oauth-protected-resource/mcp/reports');
  // 注册走共享客户端注册表（路由层固定经简报主实例，审计名保持历史）
  const client = register(briefingOauth);
  const request = authorize(reportOauth, client, RESOURCE);
  assert.equal(request.consentPath.startsWith('/admin/report-oauth/consent/'), true);
  const approved = approveReport(reportOauth, request);
  const tokens = reportOauth.token(tokenBody(reportOauth, client, approved));
  assert.equal(tokens.token_type, 'Bearer');
  assert.match(tokens.access_token, /^rsa_[A-Za-z0-9_-]{43}$/);
  assert.match(tokens.refresh_token, /^rsr_/);
  assert.equal(tokens.scope, 'reports:publish reports:read offline_access');
  // 授权落在报告三表，客户端表共享
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_grants').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_clients').n, 1);
  const grant = db.get('SELECT * FROM report_oauth_grants');
  assert.equal(grant.resource, RESOURCE);
  assert.equal(grant.scope, 'reports:publish reports:read');
  assert.equal(grant.grant_id.startsWith('rsg_'), true);
  // 身份：无系列附加字段；scope 校验按 reports scopes
  const identity = reportOauth.authenticateAccess(tokens.access_token);
  assert.equal(identity.resource, RESOURCE);
  assert.deepEqual(identity.scopes, ['reports:publish', 'reports:read']);
  assert.equal(identity.feedIds, undefined);
  assert.throws(() => reportOauth.authenticateAccess(tokens.access_token, { scope: 'briefings:submit' }), error('insufficient_scope', 403));
  // 公开客户端刷新轮换；缩小 scope 只发只读
  const next = reportOauth.token({ grant_type: 'refresh_token', client_id: client.client_id, resource: RESOURCE, refresh_token: tokens.refresh_token, scope: 'reports:read' });
  assert.equal(next.scope, 'reports:read');
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.throws(() => reportOauth.token({ grant_type: 'refresh_token', client_id: client.client_id, resource: RESOURCE, refresh_token: tokens.refresh_token }), error('invalid_grant'));
  // 吊销
  reportOauth.revokeGrant(grant.grant_id);
  assert.throws(() => reportOauth.authenticateAccess(next.access_token), error('invalid_token', 401));
  assert.ok(audit.some((row) => row[1] === 'report.oauth.grant.create'));
  assert.ok(audit.some((row) => row[1] === 'briefing.oauth.client.register'), '共享客户端注册沿用既有审计名');
});

test('资源严格隔离：两侧令牌互不通用，报告授权码不能在简报资源兑换', (t) => {
  const { db, briefingOauth, reportOauth } = fixture(t);
  const client = register(reportOauth);
  // 简报授权
  const briefRequest = authorize(briefingOauth, client, 'https://reports.test/mcp/briefings', { scope: 'briefings:submit offline_access' });
  briefingOauth.requestForSession(briefRequest.id, 's');
  const briefApproved = briefingOauth.consent(briefRequest.id, { sessionId: 's', approve: true, feedIds: ['feed-chatgpt'], scopes: ['briefings:submit'], offlineAccess: true, totpVerified: true });
  const briefTokens = briefingOauth.token(tokenBody(briefingOauth, client, briefApproved));
  // 报告授权
  const reportApproved = approveReport(reportOauth, authorize(reportOauth, client, RESOURCE));
  // 令牌前缀隔离：两侧 authenticateAccess 都拒绝对方令牌
  assert.throws(() => reportOauth.authenticateAccess(briefTokens.access_token), error('invalid_token', 401));
  assert.throws(() => briefingOauth.authenticateAccess('rsa_' + 'x'.repeat(43)), error('invalid_token', 401));
  // 授权码绑定资源：报告授权码拿到简报资源兑换 → invalid_grant，且不消费报告授权码
  assert.throws(() => briefingOauth.token(tokenBody(briefingOauth, client, reportApproved)), error('invalid_grant'));
  assert.equal(db.get('SELECT consumed_at FROM report_oauth_codes LIMIT 1').consumed_at, null, '简报侧失败尝试不消费报告授权码');
  const reportTokens = reportOauth.token(tokenBody(reportOauth, client, reportApproved));
  assert.equal(reportTokens.token_type, 'Bearer');
  assert.throws(() => briefingOauth.authenticateAccess(reportTokens.access_token), error('invalid_token', 401));
  // scope 命名空间隔离：报告实例不认简报 scopes
  assert.throws(() => authorize(reportOauth, client, RESOURCE, { scope: 'briefings:submit' }), error('invalid_scope'));
  assert.throws(() => authorize(briefingOauth, client, 'https://reports.test/mcp/briefings', { scope: 'reports:publish' }), error('invalid_scope'));
  // 同一客户端可在两个资源分别授权
  const reportGrants = reportOauth.listConnections().grants.filter((g) => g.revoked_at === null);
  assert.equal(reportGrants.length, 1);
});

test('受保护资源元数据与挑战头：reports scopes 与简报互不混用，含 offline_access', (t) => {
  const { briefingOauth, reportOauth } = fixture(t);
  assert.deepEqual(reportOauth.protectedResourceMetadata().scopes_supported, ['reports:publish', 'reports:read', 'offline_access']);
  assert.deepEqual(briefingOauth.protectedResourceMetadata().scopes_supported, ['briefings:submit', 'briefings:read-own', 'offline_access']);
  assert.equal(reportOauth.challenge(), `Bearer resource_metadata="https://reports.test/.well-known/oauth-protected-resource/mcp/reports", scope="reports:publish reports:read offline_access"`);
  assert.equal(reportOauth.challenge('reports:publish'), `Bearer resource_metadata="https://reports.test/.well-known/oauth-protected-resource/mcp/reports", error="insufficient_scope", scope="reports:publish"`);
  assert.equal(reportOauth.challenge(undefined, { invalidToken: true }).includes('error="invalid_token"'), true);
});

test('v26 三表外键指向 report_oauth_grants：简报 grant 无法写入报告令牌表', (t) => {
  const { db, reportOauth } = fixture(t);
  const client = register(reportOauth);
  const approved = approveReport(reportOauth, authorize(reportOauth, client, RESOURCE));
  reportOauth.token(tokenBody(reportOauth, client, approved));
  const reportGrant = db.get('SELECT grant_id FROM report_oauth_grants');
  // 伪造一条简报 grant 行，尝试把它的 grant_id 写进报告令牌表 → 外键拒绝
  db.run(`INSERT INTO briefing_oauth_grants(grant_id,client_id,channel_key,feed_ids,scope,offline_access,resource,authorized_at,idle_expires_at,absolute_expires_at)
    VALUES('bsg_fake',:client,'chatgpt','[]','briefings:submit',0,'https://reports.test/mcp/briefings',1,2,3)`, { client: client.client_id });
  assert.throws(() => db.run('INSERT INTO report_oauth_tokens(token_hash,grant_id,kind,created_at,expires_at) VALUES(:h,:g,\'access\',1,2)', { h: hash('fake'), g: 'bsg_fake' }), /FOREIGN KEY constraint failed/);
  db.run('DELETE FROM briefing_oauth_grants WHERE grant_id=:id', { id: 'bsg_fake' });
});

async function routeApp(t) {
  const setup = fixture(t);
  const app = Fastify({ trustProxy: true, logger: { stream: { write: () => {} } }, logController: new LogController({ disableRequestLogging: true }) });
  app.register(formbody);
  registerBriefingOAuth(app, { oauth: setup.briefingOauth, reportOauth: setup.reportOauth });
  app.register(async (admin) => {
    admin.addHook('preHandler', async (req, reply) => {
      if (!req.headers['x-admin-session']) return reply.code(401).send('Admin login required');
      req.admin = { sid: req.headers['x-admin-session'], user: 'admin', csrf: 'csrf-test' };
      if (req.method === 'POST' && req.body?._csrf !== req.admin.csrf) return reply.code(403).send('CSRF invalid');
    });
    registerBriefingOAuthAdmin(admin, { oauth: setup.briefingOauth, reportOauth: setup.reportOauth, totpSecret: () => 'configured-secret', checkTotp: (code) => code === '123456' });
    registerMcpAdmin(admin, { oauth: setup.briefingOauth, reportOauth: setup.reportOauth, totpSecret: () => 'configured-secret', checkTotp: (code) => code === '123456' });
  });
  await app.ready();
  t.after(() => app.close());
  return { ...setup, app };
}
const httpsHeaders = { host: 'reports.test', 'x-forwarded-proto': 'https' };
const adminHeaders = { ...httpsHeaders, 'x-admin-session': 'admin-session', 'content-type': 'application/x-www-form-urlencoded' };

test('路由层：/mcp/reports 元数据端点、authorize/token 按 resource 分发、管理页与吊销', async (t) => {
  const { reportOauth, briefingOauth, app } = await routeApp(t);
  // 元数据端点
  const meta = await app.inject({ url: '/.well-known/oauth-protected-resource/mcp/reports', headers: httpsHeaders });
  assert.equal(meta.statusCode, 200);
  assert.deepEqual(meta.json().scopes_supported, ['reports:publish', 'reports:read', 'offline_access']);
  const briefMeta = await app.inject({ url: '/.well-known/oauth-protected-resource/mcp/briefings', headers: httpsHeaders });
  assert.deepEqual(briefMeta.json().scopes_supported, ['briefings:submit', 'briefings:read-own', 'offline_access']);
  // authorize 分发：报告资源进入报告同意页
  reportOauth.openRegistration();
  const client = reportOauth.register({ redirect_uris: [redirectUri], client_name: '路由客户端', token_endpoint_auth_method: 'none' }, { ip: '127.0.0.1' });
  const query = `client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&resource=${encodeURIComponent(RESOURCE)}&scope=${encodeURIComponent('reports:publish reports:read offline_access')}&code_challenge=${challenge}&code_challenge_method=S256`;
  const redirected = await app.inject({ url: `/oauth/authorize?${query}`, headers: httpsHeaders });
  assert.equal(redirected.statusCode, 303);
  assert.match(redirected.headers.location, /^\/admin\/report-oauth\/consent\//);
  const consentId = redirected.headers.location.split('/').pop();
  // 管理同意页：渲染与批准（TOTP）
  const page = await app.inject({ url: `/admin/report-oauth/consent/${consentId}`, headers: { ...httpsHeaders, 'x-admin-session': 'admin-session' } });
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('MCP 报告发布授权确认'));
  assert.ok(page.body.includes('reports:publish') || page.body.includes('发布报告解读'));
  const approveForm = new URLSearchParams({ _csrf: 'csrf-test', decision: 'approve', offline_access: '1', code: '123456' });
  approveForm.append('scopes', 'reports:publish');
  approveForm.append('scopes', 'reports:read');
  const approve = await app.inject({ method: 'POST', url: `/admin/report-oauth/consent/${consentId}`, headers: adminHeaders, payload: approveForm.toString() });
  assert.equal(approve.statusCode, 303);
  const code = new URL(approve.headers.location, RESOURCE).searchParams.get('code');
  // token 分发：报告资源兑换成功
  const tokens = await app.inject({ method: 'POST', url: '/oauth/token', headers: { ...httpsHeaders, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, resource: RESOURCE, redirect_uri: redirectUri, code, code_verifier: verifier }).toString() });
  assert.equal(tokens.statusCode, 200);
  assert.match(tokens.json().access_token, /^rsa_/);
  // 报告 refresh 拿到简报资源 → invalid_grant（绑定校验）
  const wrong = await app.inject({ method: 'POST', url: '/oauth/token', headers: { ...httpsHeaders, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, resource: briefingOauth.resource, refresh_token: tokens.json().refresh_token }).toString() });
  assert.equal(wrong.statusCode, 400);
  assert.equal(wrong.json().error, 'invalid_grant');
  // 报告授权管理页与吊销
  const list = await app.inject({ url: '/admin/mcp/reports/authorizations', headers: { ...httpsHeaders, 'x-admin-session': 'admin-session' } });
  assert.equal(list.statusCode, 200);
  assert.ok(list.body.includes('报告发布 MCP · 授权管理'));
  const grantId = reportOauth.listConnections().grants[0].grant_id;
  const revoke = await app.inject({ method: 'POST', url: `/admin/mcp/reports/authorizations/${encodeURIComponent(grantId)}/revoke`, headers: adminHeaders, payload: new URLSearchParams({ _csrf: 'csrf-test' }).toString() });
  assert.equal(revoke.statusCode, 303);
  assert.throws(() => reportOauth.authenticateAccess(tokens.json().access_token), error('invalid_token', 401));
});

test('路由层：停用共享客户端同时吊销两个资源的授权', async (t) => {
  const { reportOauth, briefingOauth, app, db } = await routeApp(t);
  reportOauth.openRegistration();
  const client = reportOauth.register({ redirect_uris: [redirectUri], client_name: '双资源客户端', token_endpoint_auth_method: 'none' }, { ip: '127.0.0.1' });
  // 两侧分别授权
  approveReport(reportOauth, authorize(reportOauth, client, RESOURCE));
  const briefRequest = authorize(briefingOauth, client, briefingOauth.resource, { scope: 'briefings:submit offline_access' });
  briefingOauth.requestForSession(briefRequest.id, 's');
  briefingOauth.consent(briefRequest.id, { sessionId: 's', approve: true, feedIds: ['feed-chatgpt'], scopes: ['briefings:submit'], offlineAccess: true, totpVerified: true });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_grants WHERE revoked_at IS NULL').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants WHERE revoked_at IS NULL').n, 1);
  // 共享页停用客户端 → 两侧授权都吊销
  const disable = await app.inject({ method: 'POST', url: `/admin/mcp/clients/${encodeURIComponent(client.client_id)}/disable`, headers: adminHeaders, payload: new URLSearchParams({ _csrf: 'csrf-test' }).toString() });
  assert.equal(disable.statusCode, 303);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_grants WHERE revoked_at IS NOT NULL').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants WHERE revoked_at IS NOT NULL').n, 1);
});

test('RFC 7009 吊销不带 resource：按令牌前缀路由，报告令牌真实吊销', async (t) => {
  const { reportOauth, briefingOauth, app } = await routeApp(t);
  const client = register(briefingOauth);
  // 报告授权并取得令牌
  const approved = approveReport(reportOauth, authorize(reportOauth, client, RESOURCE));
  const tokens = reportOauth.token(tokenBody(reportOauth, client, approved));
  assert.equal(reportOauth.authenticateAccess(tokens.access_token).resource, RESOURCE);
  // 客户端吊销请求不带 resource（RFC 7009 常态）→ 仍应吊销报告令牌
  const revoke = await app.inject({ method: 'POST', url: '/oauth/revoke', headers: { ...httpsHeaders, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ client_id: client.client_id, token: tokens.refresh_token }).toString() });
  assert.equal(revoke.statusCode, 200);
  assert.throws(() => reportOauth.authenticateAccess(tokens.access_token), error('invalid_token', 401), '报告授权链应被整体吊销');
  // 简报令牌同样路径可用：两侧前缀各归各
  const briefRequest = authorize(briefingOauth, client, briefingOauth.resource, { scope: 'briefings:submit offline_access' });
  briefingOauth.requestForSession(briefRequest.id, 's');
  const briefApproved = briefingOauth.consent(briefRequest.id, { sessionId: 's', approve: true, feedIds: ['feed-chatgpt'], scopes: ['briefings:submit'], offlineAccess: true, totpVerified: true });
  const briefTokens = briefingOauth.token(tokenBody(briefingOauth, client, briefApproved));
  const briefRevoke = await app.inject({ method: 'POST', url: '/oauth/revoke', headers: { ...httpsHeaders, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ client_id: client.client_id, token: briefTokens.access_token }).toString() });
  assert.equal(briefRevoke.statusCode, 200);
  assert.throws(() => briefingOauth.authenticateAccess(briefTokens.access_token), error('invalid_token', 401));
});

test('撤销受信回调停用客户端时，报告侧授权同步吊销（clientDisabledHook 扇出）', async (t) => {
  const { db } = fixture(t);
  let reportOauth;
  const briefingOauth = createBriefingOAuth(db, { publicUrl: 'https://reports.test', clock: () => Date.parse('2026-11-23T12:00:00Z'), store: { audit: () => {} }, clientDisabledHook: (id, actor) => reportOauth?.setClientEnabled(id, false, actor) });
  reportOauth = createReportOAuth(db, { publicUrl: 'https://reports.test', clock: () => Date.parse('2026-11-23T12:00:00Z'), store: { audit: () => {} } });
  const customCallback = 'https://agent.example/oauth/callback';
  briefingOauth.openRegistration();
  const revision = briefingOauth.setTrustedRedirects([customCallback], briefingOauth.trustedRedirects().revision).revision;
  const client = briefingOauth.register({ redirect_uris: [customCallback], client_name: '自定义回调客户端', token_endpoint_auth_method: 'none' }, { ip: '127.0.0.1' });
  // 两侧授权
  approveReport(reportOauth, authorize(reportOauth, client, RESOURCE, { redirect_uri: customCallback }));
  const briefRequest = authorize(briefingOauth, client, briefingOauth.resource, { scope: 'briefings:submit offline_access', redirect_uri: customCallback });
  briefingOauth.requestForSession(briefRequest.id, 's');
  briefingOauth.consent(briefRequest.id, { sessionId: 's', approve: true, feedIds: ['feed-chatgpt'], scopes: ['briefings:submit'], offlineAccess: true, totpVerified: true });
  // 撤销该回调的信任 → 停用客户端 → 两侧授权都吊销（修复前报告侧留存）
  briefingOauth.setTrustedRedirects([], revision);
  assert.equal(db.get('SELECT disabled_at FROM briefing_oauth_clients WHERE client_id=:id', { id: client.client_id }).disabled_at !== null, true);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants WHERE revoked_at IS NOT NULL').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_grants WHERE revoked_at IS NOT NULL').n, 1, '撤销回调信任须同步吊销报告侧授权');
});

test('授权服务器元数据：双资源时 scopes_supported 取并集，仅简报时保持历史输出', async (t) => {
  const { app } = await routeApp(t);
  const both = await app.inject({ url: '/.well-known/oauth-authorization-server', headers: httpsHeaders });
  assert.deepEqual(both.json().scopes_supported.sort(), ['briefings:read-own', 'briefings:submit', 'offline_access', 'reports:publish', 'reports:read']);
  // 仅简报资源（不传 reportOauth）时输出不变
  const setup = fixture(t);
  const app2 = Fastify({ trustProxy: true, logger: false });
  app2.register(formbody);
  registerBriefingOAuth(app2, { oauth: setup.briefingOauth });
  await app2.ready();
  t.after(() => app2.close());
  const single = await app2.inject({ url: '/.well-known/oauth-authorization-server', headers: httpsHeaders });
  assert.deepEqual(single.json().scopes_supported, ['briefings:submit', 'briefings:read-own', 'offline_access']);
});
