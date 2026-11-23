import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { LogController } from 'fastify';
import formbody from '@fastify/formbody';
import { openDb } from '../src/db.js';
import { createBriefingOAuth } from '../src/services/briefing-oauth.js';
import { registerBriefingOAuth, registerBriefingOAuthAdmin } from '../src/routes/briefing-oauth.js';
import { registerMcpAdmin } from '../src/routes/mcp-admin.js';
import { createStore } from '../src/services/store.js';
import { createBriefingStore } from '../src/services/briefings.js';

const DAY = 86400000;
const verifier = 'v'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const redirectUri = 'https://chatgpt.com/connector/oauth/test-connector';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const error = (name, status) => (e) => e.error === name && (!status || e.status === status);

function fixture(t, options = {}) {
  const db = options.db || openDb(':memory:');
  let time = Date.parse('2026-10-13T12:00:00Z');
  const audit = [];
  db.run(`INSERT OR IGNORE INTO briefing_feeds(id,channel_key,name,created_at,updated_at)
    VALUES('feed-chatgpt','chatgpt','每日科技',:time,:time)`, { time: new Date(time).toISOString() });
  db.run(`INSERT OR IGNORE INTO briefing_feeds(id,channel_key,name,created_at,updated_at)
    VALUES('feed-claude','claude','Claude系列',:time,:time)`, { time: new Date(time).toISOString() });
  const args = { publicUrl: 'https://briefings.test', clock: () => time, store: { audit: (...values) => audit.push(values) }, ...options };
  const oauth = createBriefingOAuth(db, args);
  t.after(() => { if (!options.db) db.close(); });
  return { db, oauth, audit, args, advance: (ms) => { time += ms; }, time: () => time };
}
function register(oauth, extra = {}, ip = '127.0.0.1') {
  oauth.openRegistration();
  return oauth.register({ client_name: '测试客户端', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none', ...extra }, { ip });
}
function authorization(oauth, client, extra = {}) {
  return oauth.authorize({ client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', resource: oauth.resource, scope: 'briefings:submit briefings:read-own offline_access', code_challenge: challenge, code_challenge_method: 'S256', state: 'state-secret-123', ...extra }, { ip: '127.0.0.1' });
}
function approval(oauth, request, extra = {}) {
  oauth.requestForSession(request.id, 'admin-session');
  return oauth.consent(request.id, { sessionId: 'admin-session', approve: true, channelKey: 'chatgpt', feedIds: ['feed-chatgpt'], scopes: ['briefings:submit', 'briefings:read-own'], offlineAccess: true, totpVerified: true, ...extra });
}
function codeBody(oauth, client, approved) {
  return { grant_type: 'authorization_code', client_id: client.client_id, resource: oauth.resource, redirect_uri: redirectUri, code: new URL(approved.redirect).searchParams.get('code'), code_verifier: verifier };
}
function authorized(oauth, extra = {}) {
  const client = register(oauth);
  const requested = authorization(oauth, client, extra.request);
  const approved = approval(oauth, requested, extra.approval);
  const body = codeBody(oauth, client, approved);
  return { client, requested, approved, body, tokens: oauth.token(body) };
}
function refreshBody(oauth, client, token) {
  return { grant_type: 'refresh_token', client_id: client.client_id, resource: oauth.resource, refresh_token: token };
}
function basic(client) {
  return 'Basic ' + Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64');
}
function authorizedConfidential(oauth, extra = {}) {
  const client = register(oauth, { token_endpoint_auth_method: 'client_secret_basic' });
  const requested = authorization(oauth, client, extra.request);
  const approved = approval(oauth, requested, extra.approval);
  const body = codeBody(oauth, client, approved);
  return { client, approved, body, tokens: oauth.token(body, { authorization: basic(client) }) };
}

test('OAuth 适用于所有来源，但只授权已启用 MCP 的同来源系列；关协议后旧授权不能继续提交', t=>{
  const {db,oauth,time}=fixture(t),client=register(oauth),requested=authorization(oauth,client);
  db.run("UPDATE briefing_feeds SET transports='[\"http\"]' WHERE id='feed-chatgpt'");
  assert.throws(()=>approval(oauth,requested),error('access_denied',403));
  const briefings=createBriefingStore(db,{store:createStore(db),publicUrl:oauth.issuer,clock:()=>new Date(time())});
  const custom=briefings.createFeed({channel_name:'另一个智能体',name:'任务',transports:['mcp']});
  assert.throws(()=>approval(oauth,requested,{channelKey:custom.channel_key,feedIds:[custom.id,'feed-claude']}),error('access_denied',403));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants').n,0);
  const approved=approval(oauth,requested,{channelKey:undefined,feedIds:[custom.id]}),tokens=oauth.token(codeBody(oauth,client,approved));
  const identity=briefings.authenticate(tokens.access_token,'mcp');assert.equal(identity.channelKey,custom.channel_key);
  const input={feed_id:custom.id,brief_date:'2026-10-13',title:'资讯',generated_at:new Date(time()).toISOString(),markdown:'这是足够完整的科技新闻内容。'};
  assert.equal(briefings.submit(input,identity,{transport:'mcp'}).submission_status,'pending_review');
  briefings.updateFeed(custom.id,{transports:['http']});
  assert.throws(()=>briefings.submit(input,identity,{transport:'mcp'}),e=>e.code==='invalid_transport');
  assert.equal(briefings.getOwnStatus(custom.id,'2026-10-13',identity,{transport:'mcp'}).pending_status,'pending');
});

test('OAuth and briefing intake share access validity for revoked, consumed and expired chains', t=>{
  const mutations=[
    "UPDATE briefing_oauth_tokens SET revoked_at=1 WHERE kind='access'",
    "UPDATE briefing_oauth_tokens SET consumed_at=1 WHERE kind='access'",
    "UPDATE briefing_oauth_tokens SET expires_at=1 WHERE kind='access'",
    "UPDATE briefing_oauth_grants SET revoked_at=1",
    "UPDATE briefing_oauth_grants SET idle_expires_at=1",
    "UPDATE briefing_oauth_grants SET absolute_expires_at=1",
    "UPDATE briefing_oauth_clients SET disabled_at=1",
    "UPDATE briefing_oauth_grants SET resource='https://other.test/mcp/briefings'",
  ];
  for(const sql of mutations) {
    const {db,oauth,time}=fixture(t),{tokens}=authorized(oauth);
    const briefings=createBriefingStore(db,{store:createStore(db),publicUrl:oauth.issuer,clock:()=>new Date(time())});
    assert.equal(oauth.authenticateAccess(tokens.access_token).grantId,briefings.authenticate(tokens.access_token,'mcp').grantId);
    db.run(sql);
    assert.throws(()=>oauth.authenticateAccess(tokens.access_token),error('invalid_token',401));
    assert.throws(()=>briefings.authenticate(tokens.access_token,'mcp'),e=>['invalid_token','invalid_target'].includes(e.code));
  }
});

test('OAuth requires trusted HTTPS configuration and has one strict canonical resource', (t) => {
  for (const publicUrl of ['', 'http://briefings.test', 'https://user:pw@briefings.test', 'https://briefings.test/path', 'broken']) {
    const { oauth } = fixture(t, { publicUrl });
    assert.equal(oauth.enabled, false);
    assert.equal(oauth.challenge(), '');
    assert.throws(() => oauth.openRegistration(), error('temporarily_unavailable', 503));
  }
  const { oauth } = fixture(t, { publicUrl: 'HTTPS://BRIEFINGS.TEST:8443' });
  const client = register(oauth);
  assert.equal(oauth.resource, 'https://briefings.test:8443/mcp/briefings');
  assert.ok(authorization(oauth, client, { resource: 'HTTPS://BRIEFINGS.TEST:8443/mcp/briefings' }).id);
  for (const resource of [oauth.resource + '/', oauth.resource + '?x=1', oauth.resource + '#x', oauth.resource.replace('/mcp/', '/MCP/'), oauth.resource.replace('8443', '443'), oauth.resource.replace('/mcp/', '/%6dcp/'), oauth.resource.replace('/mcp/', '/x/../mcp/')]) {
    assert.throws(() => authorization(oauth, client, { resource }), error('invalid_target'));
  }
  // MCP 客户端按 PRM 的 scopes_supported 申请权限，须包含 offline_access 才能拿到刷新令牌
  assert.deepEqual(oauth.protectedResourceMetadata().scopes_supported, ['briefings:submit', 'briefings:read-own', 'offline_access']);
  assert.ok(oauth.authorizationMetadata().scopes_supported.includes('offline_access'));
  assert.match(oauth.challenge('briefings:submit'), /error="insufficient_scope", scope="briefings:submit"$/);
  assert.ok(!oauth.challenge('offline_access').includes('insufficient_scope'), 'offline_access 不是业务权限，不按权限不足挑战');
  assert.equal(oauth.challenge(), `Bearer resource_metadata="${oauth.metadataUrl}", scope="briefings:submit briefings:read-own offline_access"`);
  assert.equal(oauth.challenge(undefined, { invalidToken: true }), `Bearer resource_metadata="${oauth.metadataUrl}", scope="briefings:submit briefings:read-own offline_access", error="invalid_token"`);
});

test('DCR is limited to the registration window, trusted callback shapes and supported code clients', (t) => {
  const { oauth, advance } = fixture(t);
  assert.throws(() => oauth.register({ redirect_uris: [redirectUri] }), error('temporarily_unavailable', 403));
  oauth.openRegistration();
  for (const uri of ['https://chatgpt.com.evil.test/connector/oauth/id', 'https://evil@chatgpt.com/connector/oauth/id', 'http://chatgpt.com/connector/oauth/id', 'https://chatgpt.com:8443/connector/oauth/id', 'https://chatgpt.com/connector/oauth/a/b', 'https://chatgpt.com/connector/oauth/id#fragment', 'https://chatgpt.com/x/../connector/oauth/id', 'https://accounts.google.com/connector/oauth/id', 'http://127.0.0.1/callback']) {
    assert.throws(() => oauth.register({ redirect_uris: [uri] }, { ip: uri }), error('invalid_redirect_uri'));
  }
  assert.throws(() => oauth.register({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'client_secret_post' }, { ip: 'client-secret' }), error('invalid_client_metadata'));
  assert.throws(() => oauth.register({ redirect_uris: [redirectUri], grant_types: ['client_credentials'] }, { ip: 'client-credentials' }), error('invalid_client_metadata'));
  const client = register(oauth);
  advance(15 * 60000);
  assert.equal(oauth.registrationWindow().open, false);
  assert.throws(() => oauth.register({ redirect_uris: [redirectUri] }, { ip: 'new-ip' }), error('temporarily_unavailable', 403));
  assert.ok(authorization(oauth, client).id, 'Existing clients may authorize while DCR is closed');
});

test('only never-authorized clients are automatically cleaned; grants can be reauthorized with the retained identity', (t) => {
  const { oauth, db, advance } = fixture(t, { maxUnauthorizedClients: 2 });
  const one = authorized(oauth);
  const first = db.get('SELECT first_authorized_at FROM briefing_oauth_clients WHERE client_id=:id', { id: one.client.client_id }).first_authorized_at;
  register(oauth, {}, 'another-ip');
  oauth.revokeGrant(one.approved.grantId);
  advance(3600001);
  assert.equal(oauth.cleanUnregistered(), 1);
  assert.ok(db.get('SELECT * FROM briefing_oauth_clients WHERE client_id=:id', { id: one.client.client_id }));
  const second = approval(oauth, authorization(oauth, one.client));
  assert.ok(second.grantId !== one.approved.grantId);
  assert.equal(db.get('SELECT first_authorized_at FROM briefing_oauth_clients WHERE client_id=:id', { id: one.client.client_id }).first_authorized_at, first);
  assert.throws(() => db.run('UPDATE briefing_oauth_clients SET first_authorized_at=NULL WHERE client_id=:id', { id: one.client.client_id }), /immutable/);
});

test('authorization preview cannot create a grant and consent is bounded, session-bound, TOTP-checked and one-use', (t) => {
  const { oauth, db, advance } = fixture(t, { maxPending: 2, maxPendingPerClient: 2 });
  const client = register(oauth);
  const item = authorization(oauth, client);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants').n, 0);
  oauth.requestForSession(item.id, 'admin-session');
  assert.throws(() => oauth.requestForSession(item.id, 'another-session'), error('access_denied', 403));
  assert.throws(() => approval(oauth, item, { totpVerified: false }), error('access_denied', 403));
  assert.throws(() => approval(oauth, item, { feedIds: ['feed-claude'] }), error('access_denied', 403));
  authorization(oauth, client);
  assert.throws(() => authorization(oauth, client), error('temporarily_unavailable', 429));
  const approved = approval(oauth, item);
  const callback = new URL(approved.redirect);
  assert.equal(callback.searchParams.get('state'), 'state-secret-123');
  assert.equal(callback.searchParams.get('iss'), oauth.issuer);
  assert.throws(() => approval(oauth, item), error('invalid_request', 410));
  const deniedRequest = authorization(oauth, client);
  const denied = oauth.consent(deniedRequest.id, { sessionId: 'admin-session', approve: false });
  assert.equal(new URL(denied.redirect).searchParams.get('error'), 'access_denied');
  advance(10 * 60000);
  assert.throws(() => oauth.requestForSession(deniedRequest.id, 'admin-session'), error('invalid_request', 410));
});

test('PKCE and client/resource/redirect bindings are checked before code-replay revocation, including after restart', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'briefing-oauth-'));
  const path = join(directory, 'oauth.sqlite');
  let db = openDb(path);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const setup = fixture(t, { db });
  const { oauth } = setup;
  const client = register(oauth);
  const approved = approval(oauth, authorization(oauth, client));
  const body = codeBody(oauth, client, approved);
  assert.throws(() => oauth.token({ ...body, code_verifier: 'w'.repeat(43) }), error('invalid_grant'));
  assert.equal(db.get('SELECT consumed_at FROM briefing_oauth_codes').consumed_at, null);
  const tokens = oauth.token(body);
  const other = register(oauth, {}, 'other-client');
  assert.throws(() => oauth.token({ ...body, client_id: other.client_id }), error('invalid_grant'));
  assert.throws(() => oauth.token({ ...body, redirect_uri: redirectUri + '-different' }), error('invalid_grant'));
  assert.throws(() => oauth.token({ ...body, resource: oauth.resource + '/' }), error('invalid_target'));
  assert.ok(oauth.authenticateAccess(tokens.access_token));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_tokens WHERE token_hash=:hash', { hash: tokens.access_token }).n, 0, 'No plaintext tokens are stored');
  db.close();
  db = openDb(path);
  const resumed = createBriefingOAuth(db, setup.args);
  assert.throws(() => resumed.token(body), error('invalid_grant'));
  assert.throws(() => resumed.authenticateAccess(tokens.access_token), error('invalid_token', 401));
  assert.equal(db.get('SELECT revoke_reason FROM briefing_oauth_grants WHERE grant_id=:id', { id: approved.grantId }).revoke_reason, 'authorization_code_replay');
  assert.equal(resumed.registrationWindow().open, false);
});

test('codes expire at 60 seconds; non-offline grants issue access only and cannot expand permissions', (t) => {
  const { oauth, advance } = fixture(t);
  const client = register(oauth);
  const expired = approval(oauth, authorization(oauth, client));
  advance(60000);
  assert.throws(() => oauth.token(codeBody(oauth, client, expired)), error('invalid_grant'));
  const limited = authorized(oauth, { request: { scope: 'briefings:read-own' }, approval: { scopes: ['briefings:read-own'], offlineAccess: false } });
  assert.equal(limited.tokens.refresh_token, undefined);
  assert.equal(limited.tokens.expires_in, 3600);
  assert.throws(() => oauth.authenticateAccess(limited.tokens.access_token, { scope: 'briefings:submit' }), error('insufficient_scope', 403));
  assert.throws(() => oauth.authenticateAccess(limited.tokens.access_token, { feedId: 'feed-claude' }), error('access_denied', 403));
  assert.throws(() => oauth.authenticateAccess(limited.tokens.access_token, { transport: 'http' }), error('invalid_token', 401));
  advance(3600000);
  assert.throws(() => oauth.authenticateAccess(limited.tokens.access_token), error('invalid_token', 401));
});

test('refresh rotates atomically, never extends the absolute lifetime and rejects token-type/ownership/target confusion', (t) => {
  const { oauth, db, advance } = fixture(t);
  const original = authorized(oauth);
  const before = db.get('SELECT * FROM briefing_oauth_grants WHERE grant_id=:id', { id: original.approved.grantId });
  assert.throws(() => oauth.authenticateAccess(original.tokens.refresh_token), error('invalid_token', 401));
  assert.throws(() => oauth.token(refreshBody(oauth, original.client, original.tokens.access_token)), error('invalid_grant'));
  const other = register(oauth, {}, 'another-client');
  assert.throws(() => oauth.token(refreshBody(oauth, other, original.tokens.refresh_token)), error('invalid_grant'));
  assert.throws(() => oauth.token({ ...refreshBody(oauth, original.client, original.tokens.refresh_token), resource: oauth.resource + '/' }), error('invalid_target'));
  assert.throws(() => oauth.token({ ...refreshBody(oauth, original.client, original.tokens.refresh_token), scope: 'briefings:submit briefings:read-own offline_access administrator' }), error('invalid_scope'));
  advance(20 * DAY);
  const next = oauth.token(refreshBody(oauth, original.client, original.tokens.refresh_token));
  assert.notEqual(next.refresh_token, original.tokens.refresh_token);
  const after = db.get('SELECT * FROM briefing_oauth_grants WHERE grant_id=:id', { id: original.approved.grantId });
  assert.equal(after.absolute_expires_at, before.absolute_expires_at);
  assert.equal(after.idle_expires_at, before.idle_expires_at + 20 * DAY);
  const consumed = db.get('SELECT * FROM briefing_oauth_tokens WHERE token_hash=:hash', { hash: hash(original.tokens.refresh_token) });
  assert.equal(consumed.child_hash, hash(next.refresh_token));
  assert.ok(consumed.consumed_at);
  assert.throws(() => oauth.token(refreshBody(oauth, original.client, original.tokens.refresh_token)), error('invalid_grant'));
  assert.throws(() => oauth.authenticateAccess(next.access_token), error('invalid_token', 401));
  assert.equal(db.get('SELECT revoke_reason FROM briefing_oauth_grants WHERE grant_id=:id', { id: after.grant_id }).revoke_reason, 'refresh_token_replay');
});

test('已轮换的旧 refresh token 带越界或无效 scope 重放仍触发重放检测并吊销授权链', (t) => {
  const { db, oauth } = fixture(t);
  const original = authorized(oauth);
  const next = oauth.token(refreshBody(oauth, original.client, original.tokens.refresh_token));
  assert.notEqual(next.refresh_token, original.tokens.refresh_token);
  assert.throws(
    () => oauth.token({ ...refreshBody(oauth, original.client, original.tokens.refresh_token), scope: 'administrator' }),
    error('invalid_grant')
  );
  assert.equal(
    db.get('SELECT revoke_reason FROM briefing_oauth_grants WHERE grant_id=:id', { id: original.approved.grantId }).revoke_reason,
    'refresh_token_replay'
  );
  assert.throws(() => oauth.authenticateAccess(next.access_token), error('invalid_token', 401));
});

test('机密客户端刷新保持同一 refresh token 并滑动过期，并发重试不吊销授权链', (t) => {
  const { oauth, db, advance } = fixture(t);
  const original = authorizedConfidential(oauth);
  assert.match(original.tokens.refresh_token, /^bsr_/);
  const grantId = original.approved.grantId;
  const before = db.get('SELECT idle_expires_at, absolute_expires_at FROM briefing_oauth_grants WHERE grant_id=:id', { id: grantId });
  const first = oauth.token(refreshBody(oauth, original.client, original.tokens.refresh_token), { authorization: basic(original.client) });
  assert.equal(first.refresh_token, original.tokens.refresh_token);
  assert.notEqual(first.access_token, original.tokens.access_token);
  const stored = db.get("SELECT consumed_at, child_hash FROM briefing_oauth_tokens WHERE token_hash=:hash AND kind='refresh'", { hash: hash(original.tokens.refresh_token) });
  assert.equal(stored.consumed_at, null);
  assert.equal(stored.child_hash, null);
  // 同一 token 再次刷新（模拟 Google Account Linking 集群的并发/重试）仍成功，且不吊销
  const second = oauth.token(refreshBody(oauth, original.client, original.tokens.refresh_token), { authorization: basic(original.client) });
  assert.equal(second.refresh_token, original.tokens.refresh_token);
  assert.notEqual(second.access_token, first.access_token);
  const grant = db.get('SELECT idle_expires_at, revoked_at, revoke_reason FROM briefing_oauth_grants WHERE grant_id=:id', { id: grantId });
  assert.equal(grant.revoked_at, null);
  assert.equal(grant.revoke_reason, null);
  // 滑动过期：grant 与 refresh token 行同步延长，绝对上限不变
  advance(20 * DAY);
  const third = oauth.token(refreshBody(oauth, original.client, original.tokens.refresh_token), { authorization: basic(original.client) });
  assert.equal(third.refresh_token, original.tokens.refresh_token);
  const after = db.get('SELECT idle_expires_at, absolute_expires_at FROM briefing_oauth_grants WHERE grant_id=:id', { id: grantId });
  assert.equal(after.idle_expires_at, before.idle_expires_at + 20 * DAY);
  assert.equal(after.absolute_expires_at, before.absolute_expires_at);
  const slid = db.get("SELECT expires_at FROM briefing_oauth_tokens WHERE token_hash=:hash AND kind='refresh'", { hash: hash(original.tokens.refresh_token) });
  assert.equal(slid.expires_at, Math.min(after.idle_expires_at, after.absolute_expires_at));
});

test('机密客户端的稳定 refresh token 仍随授权吊销失效', (t) => {
  const { oauth } = fixture(t);
  const original = authorizedConfidential(oauth);
  oauth.revokeGrant(original.approved.grantId);
  assert.throws(
    () => oauth.token(refreshBody(oauth, original.client, original.tokens.refresh_token), { authorization: basic(original.client) }),
    error('invalid_grant')
  );
});

test('升级前机密客户端的历史已消费令牌只拒绝本次刷新，不吊销当前授权', (t) => {
  const { oauth, db } = fixture(t);
  const original = authorizedConfidential(oauth);
  const grantId = original.approved.grantId;
  const grant = db.get('SELECT * FROM briefing_oauth_grants WHERE grant_id=:id', { id: grantId });
  const legacyHash = hash(original.tokens.refresh_token);
  const current = 'bsr_upgraded_current_token';
  const currentHash = hash(current);
  // 模拟旧版轮换：历史令牌已消费，当前 refresh 由它签发，父链指向历史令牌。
  db.run("UPDATE briefing_oauth_tokens SET consumed_at=:time, child_hash=:child WHERE token_hash=:hash", {
    time: grant.authorized_at,
    child: currentHash,
    hash: legacyHash,
  });
  db.run(
    "INSERT INTO briefing_oauth_tokens(token_hash,grant_id,kind,created_at,expires_at,parent_hash,scope) VALUES(:hash,:grant,'refresh',:time,:expires,:parent,:scope)",
    {
      hash: currentHash,
      grant: grantId,
      time: grant.authorized_at,
      expires: Math.min(grant.idle_expires_at, grant.absolute_expires_at),
      parent: legacyHash,
      scope: grant.scope,
    }
  );
  // 历史令牌只返回 invalid_grant，保留当前授权与当前 refresh。
  assert.throws(
    () => oauth.token(refreshBody(oauth, original.client, original.tokens.refresh_token), { authorization: basic(original.client) }),
    error('invalid_grant')
  );
  const after = db.get('SELECT revoked_at, revoke_reason FROM briefing_oauth_grants WHERE grant_id=:id', { id: grantId });
  assert.equal(after.revoked_at, null);
  assert.equal(after.revoke_reason, null);
  // 当前令牌仍可稳定刷新，且不吊销。
  const next = oauth.token(refreshBody(oauth, original.client, current), { authorization: basic(original.client) });
  assert.equal(next.refresh_token, current);
  assert.equal(db.get('SELECT revoked_at FROM briefing_oauth_grants WHERE grant_id=:id', { id: grantId }).revoked_at, null);
});

test('invalid scope and PKCE requests cannot consume the authenticated grant allowance', (t) => {
  const { oauth } = fixture(t);
  const original = authorized(oauth);
  for (let index = 0; index < 35; index++) {
    assert.throws(() => oauth.token({ ...refreshBody(oauth, original.client, original.tokens.refresh_token), scope: 'administrator' }, { ip: 'invalid-scope' }), error('invalid_scope'));
    assert.throws(() => oauth.token({ ...original.body, code_verifier: 'wrong'.repeat(9) }, { ip: 'invalid-pkce' }), error('invalid_grant'));
  }
  assert.ok(oauth.token(refreshBody(oauth, original.client, original.tokens.refresh_token)).refresh_token);
  for (let index = 0; index < 60; index++) assert.throws(() => oauth.token({ client_secret: 'unsupported' }, { ip: 'malformed-client' }), error('invalid_client'));
  assert.throws(() => oauth.token({ client_secret: 'unsupported' }, { ip: 'malformed-client' }), error('temporarily_unavailable', 429));
});

test('idle and absolute expiration are enforced; access identity revalidation observes revocation immediately', (t) => {
  const setup = fixture(t);
  const { oauth, advance } = setup;
  const original = authorized(oauth);
  const identity = oauth.authenticateAccess(original.tokens.access_token);
  assert.equal(identity.connectionId, 'oauth:' + original.approved.grantId);
  oauth.revokeGrant(original.approved.grantId);
  assert.throws(() => identity.revalidate({ scope: 'briefings:submit', feedId: 'feed-chatgpt' }), error('invalid_token', 401));
  const idle = authorized(oauth);
  advance(30 * DAY);
  assert.throws(() => oauth.token(refreshBody(oauth, idle.client, idle.tokens.refresh_token)), error('invalid_grant'));
  const active = authorized(oauth);
  let tokens = active.tokens;
  for (let index = 0; index < 4; index++) {
    advance(20 * DAY);
    tokens = oauth.token(refreshBody(oauth, active.client, tokens.refresh_token));
  }
  advance(10 * DAY);
  assert.throws(() => oauth.token(refreshBody(oauth, active.client, tokens.refresh_token)), error('invalid_grant'));
});

test('revocation is scoped to the authenticating client and client disable/recovery preserves client identity', (t) => {
  const { oauth, db } = fixture(t);
  const original = authorized(oauth);
  const other = register(oauth, {}, 'unrelated-client');
  oauth.revoke({ client_id: other.client_id, token: original.tokens.refresh_token });
  assert.ok(oauth.authenticateAccess(original.tokens.access_token));
  oauth.revoke({ client_id: original.client.client_id, token: 'bsr_' + 'unknown'.repeat(6) });
  assert.ok(oauth.authenticateAccess(original.tokens.access_token));
  oauth.setClientEnabled(original.client.client_id, false);
  assert.throws(() => oauth.authenticateAccess(original.tokens.access_token), error('invalid_token', 401));
  assert.throws(() => authorization(oauth, original.client), error('invalid_client', 401));
  oauth.setClientEnabled(original.client.client_id, true);
  assert.ok(approval(oauth, authorization(oauth, original.client)).grantId);
  assert.ok(db.get('SELECT first_authorized_at FROM briefing_oauth_clients WHERE client_id=:id', { id: original.client.client_id }).first_authorized_at);
});

test('maintenance reminders deduplicate and retry failures; restore invalidates all chains without deleting authorized clients', async (t) => {
  const notices = [];
  let delivery = false;
  const { oauth, db, advance } = fixture(t, { notify: async (notice) => { notices.push(notice); return delivery; } });
  const original = authorized(oauth);
  let tokens = original.tokens;
  for (let index = 0; index < 4; index++) {
    advance(20 * DAY);
    tokens = oauth.token(refreshBody(oauth, original.client, tokens.refresh_token));
  }
  advance(3 * DAY);
  assert.equal((await oauth.maintain()).notificationFailures, 1);
  assert.equal((await oauth.maintain()).notificationFailures, 0);
  advance(3600000);
  delivery = true;
  const simultaneous = await Promise.all([oauth.maintain(), oauth.maintain()]);
  assert.equal(simultaneous[0].notificationsSent, 1);
  assert.equal(simultaneous[1], simultaneous[0], 'Concurrent upkeep shares one notification attempt');
  assert.equal((await oauth.maintain()).notificationsSent, 0);
  advance(6 * DAY);
  assert.equal((await oauth.maintain()).notificationsSent, 1);
  assert.deepEqual(notices.map((notice) => notice.type), ['expires_7_days', 'expires_7_days', 'expires_1_day']);
  const request = authorization(oauth, original.client);
  oauth.openRegistration();
  oauth.invalidateAfterRestore();
  assert.equal(oauth.registrationWindow().open, false);
  assert.throws(() => oauth.requestForSession(request.id, 'admin-session'), error('invalid_request', 410));
  assert.throws(() => oauth.authenticateAccess(tokens.access_token), error('invalid_token', 401));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_codes WHERE revoked_at IS NULL').n, 0);
  assert.ok(db.get('SELECT first_authorized_at FROM briefing_oauth_clients WHERE client_id=:id', { id: original.client.client_id }).first_authorized_at);
  assert.ok(approval(oauth, authorization(oauth, original.client)).grantId, 'Recovery reuses retained client without DCR');
});

async function routeApp(t, options = {}) {
  const setup = fixture(t, options);
  const logs = [];
  const app = Fastify({ trustProxy: true, logger: { stream: { write: (line) => logs.push(line) } }, logController: new LogController({ disableRequestLogging: true }) });
  app.register(formbody);
  app.addHook('onSend', async (req, reply) => {
    if (String(reply.getHeader('content-type') || '').startsWith('text/html')) reply.header('Content-Security-Policy', `default-src 'self'; base-uri 'self'; frame-ancestors 'none'${req.routeOptions.config.briefingOAuthConsent ? '' : "; form-action 'self'"}`);
  });
  registerBriefingOAuth(app, { oauth: setup.oauth });
  app.register(async (admin) => {
    admin.addHook('preHandler', async (req, reply) => {
      if (!req.headers['x-admin-session']) return reply.code(401).send('Admin login required');
      req.admin = { sid: req.headers['x-admin-session'], user: 'admin', csrf: 'csrf-test' };
      if (req.method === 'POST' && req.body?._csrf !== req.admin.csrf) return reply.code(403).send('CSRF invalid');
    });
    const briefingStore = { listFeeds: () => setup.db.all('SELECT * FROM briefing_feeds').map(row=>({...row,transports:JSON.parse(row.transports)})), listTokens: () => [] };
    registerBriefingOAuthAdmin(admin, { oauth: setup.oauth, briefings: briefingStore, totpSecret: () => options.totp === false ? '' : 'configured-secret', checkTotp: (code) => code === '123456' });
    registerMcpAdmin(admin, { oauth: setup.oauth, briefings: briefingStore, totpSecret: () => options.totp === false ? '' : 'configured-secret', checkTotp: (code) => code === '123456' });
  });
  await app.ready();
  t.after(() => app.close());
  return { ...setup, app, logs };
}
const httpsHeaders = { host: 'briefings.test', 'x-forwarded-proto': 'https' };
const adminHeaders = { ...httpsHeaders, 'x-admin-session': 'admin-session', 'content-type': 'application/x-www-form-urlencoded' };

test('OAuth management uses the admin shell and shows actual HTTPS/TOTP readiness with setup links',async t=>{
  for(const options of [{totp:false},{totp:true},{publicUrl:'http://briefings.test',totp:false}]) {
    const {app,oauth}=await routeApp(t,options);
    const page=await app.inject({url:'/admin/mcp/clients',headers:adminHeaders});
    assert.equal(page.statusCode,200);assert.match(page.body,/<body class="is-admin">/);assert.match(page.body,/\/static\/css\/admin\.css/);
    assert.match(page.body,/MCP 客户端与回调/);assert.match(page.body,/注册窗口/);assert.match(page.body,/受信客户端回调/);
    assert.match(page.body,/尚无客户端/);assert.ok(!page.body.includes('configured-secret'));
    const open=page.body.match(/<button[^>]*name="action" value="open"[^>]*>/)?.[0];assert.ok(open);
    assert.equal(open.includes('disabled'),!oauth.enabled||options.totp===false);
    assert.equal(page.headers['cache-control'],'no-store');assert.match(page.headers['content-security-policy'],/form-action 'self'/);
  }
});

test('consent and expired-request errors keep the admin shell; no enabled feed offers an actionable recovery',async t=>{
  const {app,oauth,db}=await routeApp(t);
  const client=register(oauth),item=authorization(oauth,client);
  db.run("UPDATE briefing_feeds SET enabled=0");
  const page=await app.inject({url:item.consentPath,headers:adminHeaders});
  assert.match(page.body,/\/static\/css\/admin\.css/);assert.match(page.body,/尚无可授权的 MCP 系列/);
  assert.match(page.body,/创建新系列，或为已有系列开启“允许智能体推送”/);
  assert.match(page.body,/href="\/admin\/mcp\/briefings\/sources"/);assert.match(page.body,/value="approve" disabled/);
  assert.match(page.body,/value="deny" formnovalidate/);assert.ok(!page.headers['content-security-policy'].includes('form-action'));
  const bad=await app.inject({url:'/admin/oauth/consent/not-a-real-request',headers:adminHeaders});
  assert.equal(bad.statusCode,410);assert.match(bad.body,/\/static\/css\/admin\.css/);assert.equal(bad.headers['cache-control'],'no-store');
  assert.ok(!bad.headers['content-security-policy'].includes('form-action'));assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants').n,0);
});

test('grant history explains revocation in Chinese and safely handles unknown reasons without changing stored codes',async t=>{
  const {app,oauth,db}=await routeApp(t),original=authorized(oauth);
  const cases=[['administrator_revocation','管理员已吊销授权'],['refresh_token_replay','检测到旧刷新凭据重复使用'],['unexpected_internal_reason','授权已失效，请重新授权']];
  for(const [reason,message] of cases){
    db.run('UPDATE briefing_oauth_grants SET revoked_at=:at,revoke_reason=:reason WHERE grant_id=:id',{at:1,reason,id:original.approved.grantId});
    const page=await app.inject({url:'/admin/mcp/briefings/authorizations',headers:adminHeaders});
    assert.equal(page.statusCode,200);assert.ok(page.body.includes(message));assert.ok(!page.body.includes(reason));
    assert.equal(db.get('SELECT revoke_reason FROM briefing_oauth_grants WHERE grant_id=:id',{id:original.approved.grantId}).revoke_reason,reason);
  }
});

test('revoked grants are folded by default while active grants stay visible',async t=>{
  const {app,oauth,db}=await routeApp(t),original=authorized(oauth);
  const active=await app.inject({url:'/admin/mcp/briefings/authorizations',headers:adminHeaders});
  assert.ok(active.body.includes(`/admin/mcp/briefings/authorizations/${original.approved.grantId}/revoke`));assert.ok(!active.body.includes('已吊销的授权'));
  db.run('UPDATE briefing_oauth_grants SET revoked_at=:at,revoke_reason=:reason WHERE grant_id=:id',{at:1,reason:'administrator_revocation',id:original.approved.grantId});
  const page=await app.inject({url:'/admin/mcp/briefings/authorizations',headers:adminHeaders});
  assert.match(page.body,/当前没有有效授权/);
  const folded=page.body.match(/<details class="fold oauth-revoked">([\s\S]*?)<\/details>/);
  assert.ok(folded,'吊销记录应位于默认折叠的 details 中');assert.match(folded[0],/<summary>已失效的授权（吊销或过期，1）<\/summary>/);
  assert.ok(folded[1].includes(original.approved.grantId));assert.ok(!folded[0].startsWith('<details class="fold oauth-revoked" open'));
});

test('grants without offline_access are flagged and fold once their last access token expires',async t=>{
  const {app,oauth,advance}=await routeApp(t);
  const {approved}=authorized(oauth,{request:{scope:'briefings:submit briefings:read-own'},approval:{offlineAccess:false}});
  const id=approved.grantId;
  let page=await app.inject({url:'/admin/mcp/briefings/authorizations',headers:adminHeaders});
  assert.match(page.body,/<dt>离线刷新<\/dt><dd>未请求：没有刷新令牌/);assert.match(page.body,/未获离线刷新权限：访问令牌于 /);
  assert.ok(page.body.includes(`/admin/mcp/briefings/authorizations/${id}/revoke`));assert.equal(page.body.match(/<details class="fold oauth-revoked">/),null);
  advance(3600000+1000);
  page=await app.inject({url:'/admin/mcp/briefings/authorizations',headers:adminHeaders});
  const folded=page.body.match(/<details class="fold oauth-revoked">([\s\S]*?)<\/details>/);
  assert.ok(folded&&folded[1].includes(id));assert.match(folded[1],/已过期：未获离线刷新权限/);
  assert.ok(!page.body.includes(`/admin/mcp/briefings/authorizations/${id}/revoke`));
});

test('grants awaiting code exchange stay active and revocable, then expire if the code is never redeemed',async t=>{
  const {app,oauth,advance}=await routeApp(t);
  const client=register(oauth),requested=authorization(oauth,client,{scope:'briefings:submit briefings:read-own'});
  const approved=approval(oauth,requested,{offlineAccess:false}),id=approved.grantId;
  const grant=()=>oauth.listConnections().grants.find(g=>g.grant_id===id);
  assert.equal(grant().access_expires_at,null);assert.equal(grant().expired,false);assert.equal(grant().awaiting_exchange,true);
  let page=await app.inject({url:'/admin/mcp/briefings/authorizations',headers:adminHeaders});
  assert.match(page.body,/待兑换：授权码 /);assert.ok(page.body.includes(`/admin/mcp/briefings/authorizations/${id}/revoke`));
  assert.equal(page.body.match(/<details class="fold oauth-revoked">/),null);
  // 兑换窗口内仍能取得访问令牌，之后按访问令牌计算
  const pending=authorized(oauth,{request:{scope:'briefings:submit briefings:read-own'},approval:{offlineAccess:false}});
  assert.ok(pending.tokens.access_token);
  const exchanged=oauth.listConnections().grants.find(g=>g.grant_id===pending.approved.grantId);
  assert.equal(exchanged.awaiting_exchange,false);assert.equal(exchanged.expired,false);
  // 授权码过期且从未兑换：归入折叠区
  advance(61000);
  assert.equal(grant().expired_reason,'no_refresh');
  page=await app.inject({url:'/admin/mcp/briefings/authorizations',headers:adminHeaders});
  const folded=page.body.match(/<details class="fold oauth-revoked">([\s\S]*?)<\/details>/);
  assert.ok(folded&&folded[1].includes(id));assert.match(folded[1],/授权码未兑换即失效/);
  assert.ok(!page.body.includes(`/admin/mcp/briefings/authorizations/${id}/revoke`));
});

test('consent page warns when the client did not request offline_access',async t=>{
  const {app,oauth}=await routeApp(t);
  const client=register(oauth),request=authorization(oauth,client,{scope:'briefings:submit briefings:read-own'});
  oauth.requestForSession(request.id,'admin-session');
  const page=await app.inject({url:`/admin/oauth/consent/${request.id}`,headers:adminHeaders});
  assert.equal(page.statusCode,200);assert.match(page.body,/客户端此次未请求离线权限（offline_access）/);
});

test('naturally expired grants are folded with revoked ones and labelled as expired',async t=>{
  const {app,oauth,db,time}=await routeApp(t),original=authorized(oauth),id=original.approved.grantId;
  const fold=async()=>{const page=await app.inject({url:'/admin/mcp/briefings/authorizations',headers:adminHeaders});return {page,folded:page.body.match(/<details class="fold oauth-revoked">([\s\S]*?)<\/details>/)};};
  const past=time()-1000,future=time()+86400000;
  db.run('UPDATE briefing_oauth_grants SET idle_expires_at=:past,absolute_expires_at=:future WHERE grant_id=:id',{past,future,id});
  let {page,folded}=await fold();
  assert.ok(folded&&folded[1].includes(id));assert.match(folded[1],/已过期：闲置超过 30 天/);assert.match(page.body,/当前没有有效授权/);
  assert.ok(!page.body.includes(`/admin/mcp/briefings/authorizations/${id}/revoke`),'已过期授权不再提供吊销按钮');
  db.run('UPDATE briefing_oauth_grants SET idle_expires_at=:future,absolute_expires_at=:past WHERE grant_id=:id',{past,future,id});
  ({folded}=await fold());assert.match(folded[1],/已过期：已满最长有效期/);
  db.run('UPDATE briefing_oauth_grants SET idle_expires_at=:future,absolute_expires_at=:future WHERE grant_id=:id',{future,id});
  ({page,folded}=await fold());assert.equal(folded,null);assert.ok(page.body.includes(`/admin/mcp/briefings/authorizations/${id}/revoke`));
});

test('OAuth metadata has independent shared per-IP and global bounded throttles',async t=>{
  const {app}=await routeApp(t);
  const paths=['/.well-known/oauth-authorization-server','/.well-known/oauth-protected-resource/mcp/briefings'];
  for(let i=0;i<60;i++) assert.equal((await app.inject({url:paths[i%2],headers:httpsHeaders,remoteAddress:'192.0.2.1'})).statusCode,200);
  const limited=await app.inject({url:paths[0],headers:httpsHeaders,remoteAddress:'192.0.2.1'});
  assert.equal(limited.statusCode,429);assert.equal(limited.headers['retry-after'],'60');assert.equal(limited.headers['cache-control'],'no-store');
  for(let i=0;i<239;i++) assert.equal((await app.inject({url:paths[i%2],headers:httpsHeaders,remoteAddress:`198.51.100.${i%200+1}`})).statusCode,200);
  assert.equal((await app.inject({url:paths[1],headers:httpsHeaders,remoteAddress:'203.0.113.1'})).statusCode,429);
});

test('machine endpoints reject insecure origins, enforce smaller bodies, return no-store and keep secrets out of logs', async (t) => {
  const { app, oauth, logs } = await routeApp(t);
  assert.equal((await app.inject({ url: '/.well-known/oauth-authorization-server', headers: { host: 'briefings.test' } })).statusCode, 403);
  assert.equal((await app.inject({ url: '/.well-known/oauth-authorization-server', headers: { ...httpsHeaders, host: 'evil.test' } })).statusCode, 403);
  const meta = await app.inject({ url: '/.well-known/oauth-authorization-server', headers: httpsHeaders });
  assert.equal(meta.statusCode, 200);
  assert.equal(meta.headers['cache-control'], 'no-store');
  assert.equal(meta.json().issuer, oauth.issuer);
  assert.equal((await app.inject({ method: 'POST', url: '/oauth/token', headers: { ...httpsHeaders, 'content-type': 'application/json' }, payload: {} })).statusCode, 415);
  assert.equal((await app.inject({ method: 'POST', url: '/oauth/token', headers: { ...httpsHeaders, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'token=' + 'z'.repeat(32769) })).statusCode, 413);
  assert.equal((await app.inject({ url: '/oauth/authorize?state=' + 'q'.repeat(8193), headers: httpsHeaders })).statusCode, 413);
  const original = authorized(oauth);
  const tokenReply = await app.inject({ method: 'POST', url: '/oauth/token', headers: { ...httpsHeaders, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ ...original.body, code_verifier: 'x'.repeat(43) }).toString() });
  assert.equal(tokenReply.statusCode, 400);
  assert.equal(tokenReply.json().error, 'invalid_grant');
  assert.equal(tokenReply.headers['cache-control'], 'no-store');
  const malformed = await app.inject({ url: '/oauth/authorize?state=private-state-value&resource=not-a-resource', headers: httpsHeaders });
  assert.equal(malformed.statusCode, 400);
  assert.ok(malformed.headers['content-type'].startsWith('text/html'));
  const combined = logs.join('') + tokenReply.body + malformed.body;
  for (const secret of [original.body.code, original.tokens.access_token, original.tokens.refresh_token, 'private-state-value', 'x'.repeat(43)]) assert.ok(!combined.includes(secret), secret);
});

test('malformed OAuth bodies have independent IP throttling while valid token exchanges remain usable', async (t) => {
  const { app, oauth, logs } = await routeApp(t);
  const original = authorized(oauth);
  for (let index = 0; index < 60; index++) {
    const rejected = await app.inject({ method: 'POST', url: '/oauth/token', headers: { ...httpsHeaders, 'content-type': 'application/json' }, payload: { private: 'private-malformed-body' } });
    assert.equal(rejected.statusCode, 415);
  }
  const blocked = await app.inject({ method: 'POST', url: '/oauth/token', headers: { ...httpsHeaders, 'content-type': 'application/json' }, payload: {} });
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.headers['retry-after'], '60');
  const valid = await app.inject({ method: 'POST', url: '/oauth/token', headers: { ...httpsHeaders, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(refreshBody(oauth, original.client, original.tokens.refresh_token)).toString() });
  assert.equal(valid.statusCode, 200);
  assert.ok(valid.json().refresh_token);
  assert.ok(!logs.join('').includes('private-malformed-body'));
});

test('consent HTML escapes client text, retains route-specific CSP on errors, requires CSRF and configured TOTP, and redirects by 303', async (t) => {
  const { app, oauth, db } = await routeApp(t, { totp: false });
  const client = register(oauth, { client_name: '<img src=x onerror=alert(1)>' });
  const item = authorization(oauth, client);
  const page = await app.inject({ url: item.consentPath, headers: adminHeaders });
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!page.body.includes('<img src=x'));
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.ok(!page.headers['content-security-policy'].includes('form-action'));
  assert.equal(page.headers['referrer-policy'], 'same-origin');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants').n, 0);
  assert.equal((await app.inject({ method: 'POST', url: item.consentPath, headers: adminHeaders, payload: 'code=' + 'z'.repeat(16385) })).statusCode, 413);
  const body = { decision: 'approve', channel_key: 'chatgpt', feed_ids: 'feed-chatgpt', scopes: 'briefings:submit', code: '123456', _csrf: 'csrf-test' };
  const csrf = await app.inject({ method: 'POST', url: item.consentPath, headers: adminHeaders, payload: new URLSearchParams({ ...body, _csrf: 'wrong' }).toString() });
  assert.equal(csrf.statusCode, 403);
  const notConfigured = await app.inject({ method: 'POST', url: item.consentPath, headers: adminHeaders, payload: new URLSearchParams(body).toString() });
  assert.equal(notConfigured.statusCode, 403);
  assert.ok(notConfigured.body.includes('配置TOTP'));
  assert.ok(!notConfigured.headers['content-security-policy'].includes('form-action'));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants').n, 0);
  const denied = await app.inject({ method: 'POST', url: item.consentPath, headers: adminHeaders, payload: new URLSearchParams({ _csrf: 'csrf-test', decision: 'deny' }).toString() });
  assert.equal(denied.statusCode, 303);
  assert.equal(new URL(denied.headers.location).searchParams.get('error'), 'access_denied');
  const regular = await app.inject({ url: '/admin/mcp/clients', headers: adminHeaders });
  assert.ok(regular.headers['content-security-policy'].includes("form-action 'self'"));
});

test('HTTPS-disabled OAuth has no discovery/token routes and successful consent uses exact code callback', async (t) => {
  const disabled = await routeApp(t, { publicUrl: 'http://briefings.test' });
  assert.equal((await disabled.app.inject({ url: '/.well-known/oauth-authorization-server' })).statusCode, 404);
  assert.equal((await disabled.app.inject({ method: 'POST', url: '/oauth/token', payload: {} })).statusCode, 404);
  const { app, oauth } = await routeApp(t);
  const client = register(oauth);
  const item = authorization(oauth, client);
  const payload = new URLSearchParams({ _csrf: 'csrf-test', decision: 'approve', channel_key: 'chatgpt', feed_ids: 'feed-chatgpt', scopes: 'briefings:submit', offline_access: '1', code: '123456' }).toString();
  const approved = await app.inject({ method: 'POST', url: item.consentPath, headers: adminHeaders, payload });
  assert.equal(approved.statusCode, 303);
  const callback = new URL(approved.headers.location);
  assert.equal(callback.origin + callback.pathname, redirectUri);
  assert.ok(callback.searchParams.get('code'));
  assert.equal(callback.searchParams.get('iss'), oauth.issuer);
  assert.equal((await app.inject({ method: 'POST', url: item.consentPath, headers: adminHeaders, payload })).statusCode, 410);
});

test('registration window shows a single toggle button that matches its state',async t=>{
  const {app,oauth}=await routeApp(t);
  const buttons=body=>[...body.matchAll(/<button[^>]*name="action" value="(open|close)"[^>]*>/g)].map(m=>m[1]);
  const closed=await app.inject({url:'/admin/mcp/clients',headers:adminHeaders});
  assert.deepEqual(buttons(closed.body),['open']);assert.match(closed.body,/已关闭<\/span>/);
  oauth.openRegistration('tester');
  const opened=await app.inject({url:'/admin/mcp/clients',headers:adminHeaders});
  assert.deepEqual(buttons(opened.body),['close']);assert.match(opened.body,/已开启<\/span>/);assert.match(opened.body,/自动关闭（北京时间）/);
  oauth.closeRegistration('tester');
  assert.deepEqual(buttons((await app.inject({url:'/admin/mcp/clients',headers:adminHeaders})).body),['open']);
});

test('same-name clients show registration, last token time and active grant count; grants show client IDs',async t=>{
  const {app,oauth}=await routeApp(t);
  const old=authorized(oauth),fresh=authorized(oauth),idle=register(oauth);
  oauth.revokeGrant(old.approved.grantId,'tester');
  const page=await app.inject({url:'/admin/mcp/clients',headers:adminHeaders});
  const state=oauth.listConnections(),byId=Object.fromEntries(state.clients.map(c=>[c.client_id,c]));
  assert.equal(byId[old.client.client_id].active_grants,0);assert.equal(byId[fresh.client.client_id].active_grants,1);
  assert.ok(byId[fresh.client.client_id].last_token_at>0);assert.equal(byId[idle.client_id].last_token_at,null);
  assert.match(page.body,/注册时间/);
  assert.match(page.body,/简报授权<\/dt><dd>现存 1 · 待兑换 0/);
  assert.match(page.body,/报告授权<\/dt><dd>现存 0 · 待兑换 0/);
  assert.ok(!page.body.includes('客户端无法调用'));
  const grants=await app.inject({url:'/admin/mcp/briefings/authorizations',headers:adminHeaders});
  assert.ok(grants.body.includes(`<a href="/admin/mcp/clients#client-${fresh.client.client_id}">测试客户端 · <code>${fresh.client.client_id}</code></a>`));
});
