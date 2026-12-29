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
  assert.deepEqual(reportOauth.protectedResourceMetadata().scopes_supported, ['reports:publish', 'reports:read', 'reports:private:read', 'offline_access']);
  assert.deepEqual(reportOauth.authorizationMetadata().scopes_supported, ['reports:publish', 'reports:read', 'reports:private:read', 'offline_access']);
  assert.deepEqual(briefingOauth.protectedResourceMetadata().scopes_supported, ['briefings:submit', 'briefings:read-own', 'offline_access']);
  assert.deepEqual(briefingOauth.authorizationMetadata().scopes_supported, ['briefings:submit', 'briefings:read-own', 'offline_access']);
  assert.equal(reportOauth.challenge(), `Bearer resource_metadata="https://reports.test/.well-known/oauth-protected-resource/mcp/reports", scope="reports:publish reports:read reports:private:read offline_access"`);
  assert.equal(reportOauth.challenge('reports:publish'), `Bearer resource_metadata="https://reports.test/.well-known/oauth-protected-resource/mcp/reports", error="insufficient_scope", scope="reports:publish"`);
  assert.equal(reportOauth.challenge('reports:private:read'), `Bearer resource_metadata="https://reports.test/.well-known/oauth-protected-resource/mcp/reports", error="insufficient_scope", scope="reports:private:read"`);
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
  // 模拟生产 checkTotp 的验证码核销语义：仅签发的验证码可用，且同一验证码只能成功一次。
  const issuedTotp = new Set();
  const consumedTotp = new Set();
  let totpSeq = 0;
  const nextTotp = () => {
    const code = String(100000 + ++totpSeq);
    issuedTotp.add(code);
    return code;
  };
  const checkTotp = (code) => {
    if (!issuedTotp.has(code) || consumedTotp.has(code)) return false;
    consumedTotp.add(code);
    return true;
  };
  app.register(async (admin) => {
    admin.addHook('preHandler', async (req, reply) => {
      if (!req.headers['x-admin-session']) return reply.code(401).send('Admin login required');
      req.admin = { sid: req.headers['x-admin-session'], user: 'admin', csrf: 'csrf-test' };
      if (req.method === 'POST' && req.body?._csrf !== req.admin.csrf) return reply.code(403).send('CSRF invalid');
    });
    registerBriefingOAuthAdmin(admin, { oauth: setup.briefingOauth, reportOauth: setup.reportOauth, totpSecret: () => 'configured-secret', checkTotp });
    registerMcpAdmin(admin, { oauth: setup.briefingOauth, reportOauth: setup.reportOauth, totpSecret: () => 'configured-secret', checkTotp });
  });
  await app.ready();
  t.after(() => app.close());
  return { ...setup, app, nextTotp };
}
const httpsHeaders = { host: 'reports.test', 'x-forwarded-proto': 'https' };
const adminHeaders = { ...httpsHeaders, 'x-admin-session': 'admin-session', 'content-type': 'application/x-www-form-urlencoded' };

test('路由层：/mcp/reports 元数据端点、authorize/token 按 resource 分发、管理页与吊销', async (t) => {
  const { reportOauth, briefingOauth, app, nextTotp } = await routeApp(t);
  // 元数据端点
  const meta = await app.inject({ url: '/.well-known/oauth-protected-resource/mcp/reports', headers: httpsHeaders });
  assert.equal(meta.statusCode, 200);
  assert.deepEqual(meta.json().scopes_supported, ['reports:publish', 'reports:read', 'reports:private:read', 'offline_access']);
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
  const approveForm = new URLSearchParams({ _csrf: 'csrf-test', decision: 'approve', offline_access: '1', code: nextTotp() });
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
  assert.deepEqual(both.json().scopes_supported.sort(), ['briefings:read-own', 'briefings:submit', 'offline_access', 'reports:private:read', 'reports:publish', 'reports:read']);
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

function registerConfidential(oauth) {
  oauth.openRegistration();
  return oauth.register({ redirect_uris: [redirectUri], client_name: '机密报告客户端', token_endpoint_auth_method: 'client_secret_basic' }, { ip: '127.0.0.1' });
}
const basicAuthorization = (client) => `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}`;

test('私有读 scope：发现与缺省分离、组合校验拒绝无副作用、显式批准与审计记录范围', (t) => {
  const { db, reportOauth, audit } = fixture(t);
  const client = register(reportOauth);
  // 省略 scope 的缺省值保持历史公开能力，不包含私有读取
  const omitted = reportOauth.authorize({
    client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', resource: RESOURCE,
    code_challenge: challenge, code_challenge_method: 'S256',
  }, { ip: '127.0.0.1' });
  assert.deepEqual(reportOauth.requestForSession(omitted.id, 's-default').scopes, ['reports:publish', 'reports:read']);
  // 显式空串、未知项、仅离线仍按原校验拒绝
  for (const scope of ['', 'offline_access', 'reports:unknown']) {
    assert.throws(() => authorize(reportOauth, client, RESOURCE, { scope }), error('invalid_scope'));
  }
  // 仅请求私有读可以到达同意页，但批准时缺基础读直接拒绝且不产生任何写入
  const onlyPrivate = authorize(reportOauth, client, RESOURCE, { scope: 'reports:private:read' });
  assert.deepEqual(reportOauth.requestForSession(onlyPrivate.id, 's-private').scopes, ['reports:private:read']);
  const grantsBefore = db.get('SELECT COUNT(*) AS n FROM report_oauth_grants').n;
  const codesBefore = db.get('SELECT COUNT(*) AS n FROM report_oauth_codes').n;
  const tokensBefore = db.get('SELECT COUNT(*) AS n FROM report_oauth_tokens').n;
  const auditsBefore = audit.filter((row) => row[1] === 'report.oauth.grant.create').length;
  assert.throws(() => reportOauth.consent(onlyPrivate.id, {
    sessionId: 's-private', approve: true, scopes: ['reports:private:read'], offlineAccess: false, totpVerified: true,
  }), (e) => e.error === 'invalid_scope' && e.status === 400 && e.message.includes('读取私密报告须同时勾选基础读取权限'));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_grants').n, grantsBefore);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_codes').n, codesBefore);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_tokens').n, tokensBefore);
  assert.equal(audit.filter((row) => row[1] === 'report.oauth.grant.create').length, auditsBefore);
  assert.equal(db.get('SELECT first_authorized_at FROM briefing_oauth_clients WHERE client_id=:id', { id: client.client_id }).first_authorized_at, null);
  // 组合错误后原 pending 仍有效，重试可正常批准（未选私有则不含私有）
  const mixed = authorize(reportOauth, client, RESOURCE, { scope: 'reports:publish reports:private:read offline_access' });
  reportOauth.requestForSession(mixed.id, 's-mixed');
  assert.throws(() => reportOauth.consent(mixed.id, {
    sessionId: 's-mixed', approve: true, scopes: ['reports:publish', 'reports:private:read'], offlineAccess: true, totpVerified: true,
  }), error('invalid_scope', 400));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_grants').n, grantsBefore);
  assert.equal(audit.filter((row) => row[1] === 'report.oauth.grant.create').length, auditsBefore);
  const mixedApproved = reportOauth.consent(mixed.id, {
    sessionId: 's-mixed', approve: true, scopes: ['reports:publish'], offlineAccess: true, totpVerified: true,
  });
  const mixedGrant = db.get('SELECT * FROM report_oauth_grants WHERE grant_id=:id', { id: mixedApproved.grantId });
  assert.equal(mixedGrant.scope, 'reports:publish');
  assert.equal(mixedGrant.offline_access, 1);
  const mixedCode = new URL(mixedApproved.redirect).searchParams.get('code');
  assert.equal(db.get('SELECT scope FROM report_oauth_codes WHERE code_hash=:h', { h: hash(mixedCode) }).scope, 'reports:publish offline_access');
  const mixedTokens = reportOauth.token(tokenBody(reportOauth, client, mixedApproved));
  assert.equal(mixedTokens.scope, 'reports:publish offline_access');
  assert.deepEqual(reportOauth.authenticateAccess(mixedTokens.access_token).scopes, ['reports:publish']);
  // 未请求而伪造提交私有读：拒绝且不创建 grant
  const defaultReq = authorize(reportOauth, client, RESOURCE);
  reportOauth.requestForSession(defaultReq.id, 's-forged');
  assert.throws(() => reportOauth.consent(defaultReq.id, {
    sessionId: 's-forged', approve: true, scopes: ['reports:publish', 'reports:read', 'reports:private:read'], offlineAccess: true, totpVerified: true,
  }), error('invalid_scope', 400));
  // 成功双读：grant、code、兑换响应、访问令牌与审计明细一致
  const dualReq = authorize(reportOauth, client, RESOURCE, { scope: 'reports:publish reports:read reports:private:read offline_access' });
  reportOauth.requestForSession(dualReq.id, 's-dual');
  const dualApproved = reportOauth.consent(dualReq.id, {
    sessionId: 's-dual', approve: true, scopes: ['reports:read', 'reports:private:read'], offlineAccess: true, totpVerified: true,
  });
  const dualCode = new URL(dualApproved.redirect).searchParams.get('code');
  const dualGrant = db.get('SELECT * FROM report_oauth_grants WHERE grant_id=:id', { id: dualApproved.grantId });
  assert.equal(dualGrant.scope, 'reports:read reports:private:read');
  assert.equal(dualGrant.offline_access, 1);
  assert.equal(db.get('SELECT scope FROM report_oauth_codes WHERE code_hash=:h', { h: hash(dualCode) }).scope, 'reports:read reports:private:read offline_access');
  const dualAudit = audit.find((row) => row[1] === 'report.oauth.grant.create' && row[2] === dualApproved.grantId);
  assert.equal(dualAudit[3].clientId, client.client_id);
  assert.equal(dualAudit[3].scope, 'reports:read reports:private:read offline_access');
  const dualTokens = reportOauth.token(tokenBody(reportOauth, client, dualApproved));
  assert.equal(dualTokens.scope, 'reports:read reports:private:read offline_access');
  assert.deepEqual(reportOauth.authenticateAccess(dualTokens.access_token).scopes, ['reports:read', 'reports:private:read']);
  // 请求了私有读但管理员未勾选：grant 不含私有读
  const unselectedReq = authorize(reportOauth, client, RESOURCE, { scope: 'reports:read reports:private:read offline_access' });
  reportOauth.requestForSession(unselectedReq.id, 's-unselected');
  const unselectedApproved = reportOauth.consent(unselectedReq.id, {
    sessionId: 's-unselected', approve: true, scopes: ['reports:read'], offlineAccess: true, totpVerified: true,
  });
  assert.equal(db.get('SELECT scope FROM report_oauth_grants WHERE grant_id=:id', { id: unselectedApproved.grantId }).scope, 'reports:read');
  const unselectedCode = new URL(unselectedApproved.redirect).searchParams.get('code');
  assert.equal(db.get('SELECT scope FROM report_oauth_codes WHERE code_hash=:h', { h: hash(unselectedCode) }).scope, 'reports:read offline_access');
});

test('私有读 scope：旧授权不扩权、刷新组合校验、合法缩权/恢复与重放优先级', (t) => {
  const { db, reportOauth } = fixture(t);
  const client = register(reportOauth);
  const oldApproved = approveReport(reportOauth, authorize(reportOauth, client, RESOURCE));
  const oldTokens = reportOauth.token(tokenBody(reportOauth, client, oldApproved));
  assert.deepEqual(reportOauth.authenticateAccess(oldTokens.access_token).scopes, ['reports:publish', 'reports:read']);
  const oldGrantBefore = db.get('SELECT * FROM report_oauth_grants WHERE grant_id=:id', { id: oldApproved.grantId });
  const oldRefreshBefore = db.get('SELECT * FROM report_oauth_tokens WHERE token_hash=:h', { h: hash(oldTokens.refresh_token) });
  const oldTokenCount = db.get('SELECT COUNT(*) AS n FROM report_oauth_tokens').n;
  for (const scope of ['reports:private:read', 'reports:publish reports:read reports:private:read']) {
    assert.throws(() => reportOauth.token({
      grant_type: 'refresh_token', client_id: client.client_id, resource: RESOURCE,
      refresh_token: oldTokens.refresh_token, scope,
    }), error('invalid_scope', 400));
  }
  assert.equal(db.get('SELECT consumed_at FROM report_oauth_tokens WHERE token_hash=:h', { h: hash(oldTokens.refresh_token) }).consumed_at, null);
  const oldGrantAfter = db.get('SELECT last_refresh_at,idle_expires_at,scope FROM report_oauth_grants WHERE grant_id=:id', { id: oldApproved.grantId });
  assert.equal(oldGrantAfter.last_refresh_at, null);
  assert.equal(oldGrantAfter.idle_expires_at, oldGrantBefore.idle_expires_at);
  assert.equal(oldGrantAfter.scope, 'reports:publish reports:read');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_tokens').n, oldTokenCount);
  assert.equal(db.get('SELECT expires_at FROM report_oauth_tokens WHERE token_hash=:h', { h: hash(oldTokens.refresh_token) }).expires_at, oldRefreshBefore.expires_at);
  const oldNext = reportOauth.token({ grant_type: 'refresh_token', client_id: client.client_id, resource: RESOURCE, refresh_token: oldTokens.refresh_token });
  assert.equal(oldNext.scope, 'reports:publish reports:read offline_access');
  assert.deepEqual(reportOauth.authenticateAccess(oldNext.access_token).scopes, ['reports:publish', 'reports:read']);

  // 双读授权：显式仅离线 / 仅私有拒绝且不消费、不更新授权；
  const dualClient = register(reportOauth);
  const dualReq = authorize(reportOauth, dualClient, RESOURCE, { scope: 'reports:read reports:private:read offline_access' });
  reportOauth.requestForSession(dualReq.id, 's-dual-refresh');
  const dualApproved = reportOauth.consent(dualReq.id, {
    sessionId: 's-dual-refresh', approve: true, scopes: ['reports:read', 'reports:private:read'], offlineAccess: true, totpVerified: true,
  });
  const dualTokens = reportOauth.token(tokenBody(reportOauth, dualClient, dualApproved));
  const dualGrantBefore = db.get('SELECT * FROM report_oauth_grants WHERE grant_id=:id', { id: dualApproved.grantId });
  const dualRefreshBefore = db.get('SELECT * FROM report_oauth_tokens WHERE token_hash=:h', { h: hash(dualTokens.refresh_token) });
  const dualTokenCount = db.get('SELECT COUNT(*) AS n FROM report_oauth_tokens').n;
  for (const scope of ['offline_access', 'reports:private:read']) {
    assert.throws(() => reportOauth.token({
      grant_type: 'refresh_token', client_id: dualClient.client_id, resource: RESOURCE,
      refresh_token: dualTokens.refresh_token, scope,
    }), error('invalid_scope', 400));
  }
  assert.equal(db.get('SELECT consumed_at,expires_at FROM report_oauth_tokens WHERE token_hash=:h', { h: hash(dualTokens.refresh_token) }).consumed_at, null);
  assert.equal(db.get('SELECT expires_at FROM report_oauth_tokens WHERE token_hash=:h', { h: hash(dualTokens.refresh_token) }).expires_at, dualRefreshBefore.expires_at);
  const dualGrantAfter = db.get('SELECT last_refresh_at,idle_expires_at,scope FROM report_oauth_grants WHERE grant_id=:id', { id: dualApproved.grantId });
  assert.equal(dualGrantAfter.last_refresh_at, null);
  assert.equal(dualGrantAfter.idle_expires_at, dualGrantBefore.idle_expires_at);
  assert.equal(dualGrantAfter.scope, 'reports:read reports:private:read');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_tokens').n, dualTokenCount);
  // 合法缩权为仅基础读：本次 access 只能公开，refresh 仍受原 grant 约束
  const shrunk = reportOauth.token({
    grant_type: 'refresh_token', client_id: dualClient.client_id, resource: RESOURCE,
    refresh_token: dualTokens.refresh_token, scope: 'reports:read',
  });
  assert.equal(shrunk.scope, 'reports:read');
  assert.notEqual(shrunk.refresh_token, dualTokens.refresh_token);
  assert.deepEqual(reportOauth.authenticateAccess(shrunk.access_token).scopes, ['reports:read']);
  assert.equal(db.get('SELECT scope FROM report_oauth_grants WHERE grant_id=:id', { id: dualApproved.grantId }).scope, 'reports:read reports:private:read');
  // 随后省略 scope 可恢复原授权范围
  const restored = reportOauth.token({
    grant_type: 'refresh_token', client_id: dualClient.client_id, resource: RESOURCE, refresh_token: shrunk.refresh_token,
  });
  assert.equal(restored.scope, 'reports:read reports:private:read offline_access');
  assert.deepEqual(reportOauth.authenticateAccess(restored.access_token).scopes, ['reports:read', 'reports:private:read']);
  // 已消费令牌即使带非法组合也优先按重放处理并吊销整条授权，而非报 invalid_scope
  assert.throws(() => reportOauth.token({
    grant_type: 'refresh_token', client_id: dualClient.client_id, resource: RESOURCE,
    refresh_token: dualTokens.refresh_token, scope: 'reports:private:read',
  }), (e) => e.error === 'invalid_grant' && /already used/i.test(e.message));
  assert.ok(db.get('SELECT revoked_at FROM report_oauth_grants WHERE grant_id=:id', { id: dualApproved.grantId }).revoked_at !== null);

  // 机密客户端：旧公开授权不能扩权；双读刷新保持同一 refresh token 且同样校验组合
  const conf = registerConfidential(reportOauth);
  const confAuth = basicAuthorization(conf);
  const confOldReq = authorize(reportOauth, conf, RESOURCE);
  reportOauth.requestForSession(confOldReq.id, 's-conf-old');
  const confOldApproved = reportOauth.consent(confOldReq.id, {
    sessionId: 's-conf-old', approve: true, scopes: ['reports:publish', 'reports:read'], offlineAccess: true, totpVerified: true,
  });
  const confOldTokens = reportOauth.token(tokenBody(reportOauth, conf, confOldApproved), { authorization: confAuth });
  const confOldCount = db.get('SELECT COUNT(*) AS n FROM report_oauth_tokens').n;
  assert.throws(() => reportOauth.token({
    grant_type: 'refresh_token', client_id: conf.client_id, resource: RESOURCE,
    refresh_token: confOldTokens.refresh_token, scope: 'reports:private:read',
  }, { authorization: confAuth }), error('invalid_scope', 400));
  assert.equal(db.get('SELECT consumed_at FROM report_oauth_tokens WHERE token_hash=:h', { h: hash(confOldTokens.refresh_token) }).consumed_at, null);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_tokens').n, confOldCount);
  const confOldNext = reportOauth.token({
    grant_type: 'refresh_token', client_id: conf.client_id, resource: RESOURCE, refresh_token: confOldTokens.refresh_token,
  }, { authorization: confAuth });
  assert.equal(confOldNext.scope, 'reports:publish reports:read offline_access');
  assert.equal(confOldNext.refresh_token, confOldTokens.refresh_token);

  const confDualReq = authorize(reportOauth, conf, RESOURCE, { scope: 'reports:read reports:private:read offline_access' });
  reportOauth.requestForSession(confDualReq.id, 's-conf-dual');
  const confDualApproved = reportOauth.consent(confDualReq.id, {
    sessionId: 's-conf-dual', approve: true, scopes: ['reports:read', 'reports:private:read'], offlineAccess: true, totpVerified: true,
  });
  const confDualTokens = reportOauth.token(tokenBody(reportOauth, conf, confDualApproved), { authorization: confAuth });
  const confRefreshBefore = db.get('SELECT * FROM report_oauth_tokens WHERE token_hash=:h', { h: hash(confDualTokens.refresh_token) });
  const confGrantBefore = db.get('SELECT * FROM report_oauth_grants WHERE grant_id=:id', { id: confDualApproved.grantId });
  const confCount = db.get('SELECT COUNT(*) AS n FROM report_oauth_tokens').n;
  assert.throws(() => reportOauth.token({
    grant_type: 'refresh_token', client_id: conf.client_id, resource: RESOURCE,
    refresh_token: confDualTokens.refresh_token, scope: 'reports:private:read',
  }, { authorization: confAuth }), error('invalid_scope', 400));
  assert.equal(db.get('SELECT consumed_at,expires_at FROM report_oauth_tokens WHERE token_hash=:h', { h: hash(confDualTokens.refresh_token) }).consumed_at, null);
  assert.equal(db.get('SELECT expires_at FROM report_oauth_tokens WHERE token_hash=:h', { h: hash(confDualTokens.refresh_token) }).expires_at, confRefreshBefore.expires_at);
  assert.equal(db.get('SELECT last_refresh_at FROM report_oauth_grants WHERE grant_id=:id', { id: confDualApproved.grantId }).last_refresh_at, null);
  assert.equal(db.get('SELECT idle_expires_at FROM report_oauth_grants WHERE grant_id=:id', { id: confDualApproved.grantId }).idle_expires_at, confGrantBefore.idle_expires_at);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_tokens').n, confCount);
  const confShrunk = reportOauth.token({
    grant_type: 'refresh_token', client_id: conf.client_id, resource: RESOURCE,
    refresh_token: confDualTokens.refresh_token, scope: 'reports:read',
  }, { authorization: confAuth });
  assert.equal(confShrunk.scope, 'reports:read');
  assert.equal(confShrunk.refresh_token, confDualTokens.refresh_token);
  assert.deepEqual(reportOauth.authenticateAccess(confShrunk.access_token).scopes, ['reports:read']);
  const confRestored = reportOauth.token({
    grant_type: 'refresh_token', client_id: conf.client_id, resource: RESOURCE, refresh_token: confDualTokens.refresh_token,
  }, { authorization: confAuth });
  assert.equal(confRestored.scope, 'reports:read reports:private:read offline_access');
  assert.equal(confRestored.refresh_token, confDualTokens.refresh_token);
  assert.deepEqual(reportOauth.authenticateAccess(confRestored.access_token).scopes, ['reports:read', 'reports:private:read']);
});

test('路由层：报告同意页默认不勾选私有读、风险说明、TOTP 无效/重放拒绝、孤立组合 400 提示与错误重绘', async (t) => {
  const { reportOauth, db, app, audit, nextTotp } = await routeApp(t);
  reportOauth.openRegistration();
  const client = reportOauth.register({ redirect_uris: [redirectUri], client_name: '同意页客户端', token_endpoint_auth_method: 'none' }, { ip: '127.0.0.1' });
  const authUrl = (scope) => {
    const params = new URLSearchParams({
      client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', resource: RESOURCE,
      code_challenge: challenge, code_challenge_method: 'S256',
    });
    if (scope !== undefined) params.set('scope', scope);
    return `/oauth/authorize?${params.toString()}`;
  };
  // 省略 scope：同意页不展示私有读选项
  const omitted = await app.inject({ url: authUrl(undefined), headers: httpsHeaders });
  assert.equal(omitted.statusCode, 303);
  const omittedPage = await app.inject({ url: omitted.headers.location, headers: { ...httpsHeaders, 'x-admin-session': 'admin-session' } });
  assert.equal(omittedPage.statusCode, 200);
  assert.ok(!omittedPage.body.includes('reports:private:read'));
  assert.ok(!omittedPage.body.includes('读取已上架私密报告'));
  // 显式请求私有读：独立复选框默认不勾选、风险说明可见、其余已请求项保持默认勾选
  const explicit = await app.inject({ url: authUrl('reports:publish reports:read reports:private:read offline_access'), headers: httpsHeaders });
  assert.equal(explicit.statusCode, 303);
  const consentId = explicit.headers.location.split('/').pop();
  const page = await app.inject({ url: explicit.headers.location, headers: { ...httpsHeaders, 'x-admin-session': 'admin-session' } });
  assert.equal(page.statusCode, 200);
  const privateInput = page.body.match(/<input[^>]*value="reports:private:read"[^>]*>/)?.[0] || '';
  assert.ok(privateInput, '私有读独立复选框');
  assert.ok(!/\schecked(?:\s|>|=)/.test(privateInput), '私有读复选框默认不勾选');
  assert.match(page.body, /value="reports:publish"[^>]*checked/);
  assert.match(page.body, /value="reports:read"[^>]*checked/);
  assert.match(page.body, /name="offline_access"[^>]*checked/);
  assert.ok(page.body.includes('勾选后，该客户端可搜索并读取全部已上架私密报告的目录和正文，无需输入报告访问口令。请同时勾选基础读取权限。'));
  assert.ok(page.body.includes('检索和阅读公开报告、查询格式规约与报告状态'));
  assert.ok(page.body.includes('读取已上架私密报告（需基础读取）'));
  // 仅勾选私有读（缺基础读）→ 400 中文提示、不写 grant/code/成功审计、pending 保留、重绘仍不勾选
  const grantsBefore = db.get('SELECT COUNT(*) AS n FROM report_oauth_grants').n;
  const codesBefore = db.get('SELECT COUNT(*) AS n FROM report_oauth_codes').n;
  const auditBefore = audit.filter((row) => row[1] === 'report.oauth.grant.create').length;
  const successAuditCount = () => audit.filter((row) => row[1] === 'report.oauth.grant.create').length;
  const assertNoAuthorizationWrites = () => {
    assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_grants').n, grantsBefore);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_codes').n, codesBefore);
    assert.equal(successAuditCount(), auditBefore);
  };
  const postConsent = (id, scopes, code) => {
    const form = new URLSearchParams({ _csrf: 'csrf-test', decision: 'approve', offline_access: '1', code });
    for (const scope of scopes) form.append('scopes', scope);
    return app.inject({ method: 'POST', url: `/admin/report-oauth/consent/${id}`, headers: adminHeaders, payload: form.toString() });
  };
  // 无效验证码：即使 scopes 合法也 403，无任何授权写入
  const invalidTotp = await postConsent(consentId, ['reports:read', 'reports:private:read'], '999999');
  assert.equal(invalidTotp.statusCode, 403);
  assert.ok(invalidTotp.body.includes('验证码无效或已使用'));
  assertNoAuthorizationWrites();
  assert.ok(reportOauth.requestForSession(consentId, 'admin-session'));
  // 组合错误：合法验证码在路由层被核销，再进入 consent 返回 400，且不写入；pending 保留、重绘仍不勾选
  const consumedCode = nextTotp();
  const bad = await postConsent(consentId, ['reports:private:read'], consumedCode);
  assert.equal(bad.statusCode, 400);
  assert.ok(bad.body.includes('读取私密报告须同时勾选基础读取权限'));
  const retryPrivateInput = bad.body.match(/<input[^>]*value="reports:private:read"[^>]*>/)?.[0] || '';
  assert.ok(retryPrivateInput && !/\schecked(?:\s|>|=)/.test(retryPrivateInput), '错误重绘仍不勾选私有读');
  assertNoAuthorizationWrites();
  assert.ok(reportOauth.requestForSession(consentId, 'admin-session'));
  // 重放已核销验证码：即使 scopes 合法也必须 403，无任何授权写入
  const replay = await postConsent(consentId, ['reports:read', 'reports:private:read'], consumedCode);
  assert.equal(replay.statusCode, 403);
  assert.ok(replay.body.includes('验证码无效或已使用'));
  assertNoAuthorizationWrites();
  assert.ok(reportOauth.requestForSession(consentId, 'admin-session'));
  // 新验证码 + 显式勾选私有读与基础读 → 批准成功
  const approved = await postConsent(consentId, ['reports:read', 'reports:private:read'], nextTotp());
  assert.equal(approved.statusCode, 303);
  const grant = db.get("SELECT scope FROM report_oauth_grants WHERE scope LIKE '%reports:private:read%'");
  assert.equal(grant.scope, 'reports:read reports:private:read');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_oauth_codes').n, codesBefore + 1);
  const createdAudit = audit.filter((row) => row[1] === 'report.oauth.grant.create').at(-1);
  assert.ok(createdAudit[3].scope.includes('reports:private:read'));
  // 路由层兑换与刷新：孤立私有读返回 invalid_scope，原 refresh 未被消费
  const code = new URL(approved.headers.location, RESOURCE).searchParams.get('code');
  const tokenRes = await app.inject({
    method: 'POST', url: '/oauth/token', headers: { ...httpsHeaders, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({
      grant_type: 'authorization_code', client_id: client.client_id, resource: RESOURCE,
      redirect_uri: redirectUri, code, code_verifier: verifier,
    }).toString(),
  });
  assert.equal(tokenRes.statusCode, 200, tokenRes.body);
  assert.ok(tokenRes.json().scope.includes('reports:private:read'));
  const badRefresh = await app.inject({
    method: 'POST', url: '/oauth/token', headers: { ...httpsHeaders, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({
      grant_type: 'refresh_token', client_id: client.client_id, resource: RESOURCE,
      refresh_token: tokenRes.json().refresh_token, scope: 'reports:private:read',
    }).toString(),
  });
  assert.equal(badRefresh.statusCode, 400);
  assert.equal(badRefresh.json().error, 'invalid_scope');
  const goodRefresh = await app.inject({
    method: 'POST', url: '/oauth/token', headers: { ...httpsHeaders, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({
      grant_type: 'refresh_token', client_id: client.client_id, resource: RESOURCE,
      refresh_token: tokenRes.json().refresh_token,
    }).toString(),
  });
  assert.equal(goodRefresh.statusCode, 200, goodRefresh.body);
  assert.ok(goodRefresh.json().scope.includes('reports:private:read'));
  // 未勾选私有读批准：grant 仅基础读
  const unselected = await app.inject({ url: authUrl('reports:read reports:private:read offline_access'), headers: httpsHeaders });
  const unselectedId = unselected.headers.location.split('/').pop();
  const unselectedForm = new URLSearchParams({ _csrf: 'csrf-test', decision: 'approve', offline_access: '1', code: nextTotp() });
  unselectedForm.append('scopes', 'reports:read');
  const unselectedApproved = await app.inject({ method: 'POST', url: `/admin/report-oauth/consent/${unselectedId}`, headers: adminHeaders, payload: unselectedForm.toString() });
  assert.equal(unselectedApproved.statusCode, 303);
  assert.equal(db.get('SELECT scope FROM report_oauth_grants WHERE grant_id != :g', { g: createdAudit[2] }).scope.startsWith('reports:read'), true);
  // 仅请求私有读：页面提示无法补选基础读，需拒绝并重新连接
  const privateOnly = await app.inject({ url: authUrl('reports:private:read'), headers: httpsHeaders });
  const privateOnlyPage = await app.inject({ url: privateOnly.headers.location, headers: { ...httpsHeaders, 'x-admin-session': 'admin-session' } });
  assert.equal(privateOnlyPage.statusCode, 200);
  assert.ok(privateOnlyPage.body.includes('未请求基础读取权限'));
  assert.ok(privateOnlyPage.body.includes('请拒绝并让客户端重新发起包含基础读取的授权'));
});
