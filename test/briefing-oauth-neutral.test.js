import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';
import { createBriefingStore } from '../src/services/briefings.js';
import { createBriefingOAuth, callbackCandidateKey as key } from '../src/services/briefing-oauth.js';
import { registerBriefingOAuthAdmin } from '../src/routes/briefing-oauth.js';
import { registerMcpAdmin } from '../src/routes/mcp-admin.js';

const verifier = 'test-verifier-'.repeat(5);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const callback = 'https://agent.example.test:8443/oauth/callback?deployment=cloud';
const alternate = 'https://another.example.test/oauth/callback';
const scope = 'briefings:submit briefings:read-own offline_access';
const hasError = (code, status) => (e) => e.error === code && (status === undefined || e.status === status);
function fixture(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = createStore(db);
  const clock = () => new Date('2026-10-13T01:00:00Z');
  const briefings = createBriefingStore(db, { store, publicUrl: 'https://briefings.test', clock });
  const args = { briefings, store, publicUrl: 'https://briefings.test', clock: () => clock().getTime() };
  const oauth = createBriefingOAuth(db, args);
  return { db, store, briefings, oauth, args, clock };
}
function connect(f, uri = callback, feed) {
  f.oauth.openRegistration();
  const client = f.oauth.register({
    client_name: '自建 MCP 客户端',
    redirect_uris: [uri],
    token_endpoint_auth_method: 'none',
  });
  const item = f.oauth.authorize({
    client_id: client.client_id,
    redirect_uri: uri,
    response_type: 'code',
    resource: f.oauth.resource,
    scope,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'bound-state',
  });
  if (!feed) return { client, item };
  const approved = f.oauth.consent(item.id, {
    sessionId: 'admin-session',
    approve: true,
    feedIds: [feed.id],
    scopes: ['briefings:submit', 'briefings:read-own'],
    offlineAccess: true,
    totpVerified: true,
  });
  const code = new URL(approved.redirect).searchParams.get('code');
  const body = {
    grant_type: 'authorization_code',
    client_id: client.client_id,
    redirect_uri: uri,
    resource: f.oauth.resource,
    code,
    code_verifier: verifier,
  };
  return { client, item, approved, body, tokens: f.oauth.token(body) };
}

test('受信精确回调支持自定义 MCP 客户端和任意来源；持久配置、PKCE、查询参数与刷新兼容', (t) => {
  const f = fixture(t);
  f.oauth.openRegistration();
  assert.throws(() => f.oauth.register({ redirect_uris: [callback] }), hasError('invalid_redirect_uri'));
  f.oauth.setTrustedRedirects([callback], 0);
  const feed = f.briefings.createFeed({ channel_name: '自动化简报', name: '日报', transports: ['mcp'] });
  const c = connect(f, callback, feed);
  assert.equal(new URL(c.approved.redirect).searchParams.get('deployment'), 'cloud');
  assert.equal(new URL(c.approved.redirect).searchParams.get('state'), 'bound-state');
  const identity = f.briefings.authenticate(c.tokens.access_token, 'mcp');
  assert.equal(identity.channelKey, feed.channel_key);
  assert.throws(
    () => f.oauth.authenticateAccess(c.tokens.access_token, { feedId: 'unapproved' }),
    hasError('access_denied', 403),
  );
  assert.throws(() => f.oauth.token({ ...c.body, redirect_uri: callback + '&extra=1' }), hasError('invalid_grant'));
  const resumed = createBriefingOAuth(f.db, f.args);
  assert.deepEqual(resumed.trustedRedirects(), { revision: 1, uris: [callback] });
  assert.equal(resumed.registrationWindow().open, false);
  const next = resumed.token({
    grant_type: 'refresh_token',
    client_id: c.client.client_id,
    refresh_token: c.tokens.refresh_token,
    resource: resumed.resource,
  });
  assert.ok(next.refresh_token);
  assert.equal(resumed.authenticateAccess(next.access_token).channelKey, feed.channel_key);
  const record = resumed.listConnections().grants[0];
  assert.equal(record.channel_name, '自动化简报');
  assert.deepEqual(record.feed_names, ['日报']);
});

test('Gemini 式一次注册 6 个回调：未登记时全部进入待确认列表，登记后可通过，超过 10 个仍拒绝', (t) => {
  const f = fixture(t);
  // 形状同 Gemini 的注册请求：3 个回调域名 × /r/、/a/ 两种路径，标识为虚构值
  const gemini = ['oauth-redirect-sandbox', 'oauth-redirect-test', 'oauth-redirect'].flatMap((host) =>
    ['r', 'a'].map((kind) => `https://${host}.googleusercontent.com/${kind}/user_bound_custom-mcp-000-briefings_test`),
  );
  f.oauth.openRegistration();
  // 未登记时 6 个地址全部进入待确认列表，而不是先被数量上限拒绝
  assert.throws(
    () => f.oauth.register({ client_name: 'Google', redirect_uris: gemini }, { ip: 'first-try' }),
    hasError('invalid_redirect_uri'),
  );
  assert.deepEqual(f.oauth.callbackCandidates().map((c) => c.uri).sort(), [...gemini].sort());
  f.oauth.setTrustedRedirects(gemini, 0);
  assert.equal(f.oauth.callbackCandidates().length, 0);
  const client = f.oauth.register({
    client_name: 'Google',
    redirect_uris: gemini,
    response_types: ['code'],
    grant_types: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_method: 'client_secret_basic',
  });
  assert.deepEqual(client.redirect_uris, gemini);
  assert.match(client.client_secret, /^bss_/);
  const eleven = Array.from({ length: 11 }, (_, i) => `https://agent${i}.example.test/oauth/callback`);
  assert.throws(
    () => f.oauth.register({ redirect_uris: eleven, token_endpoint_auth_method: 'none' }, { ip: 'eleven' }),
    hasError('invalid_client_metadata'),
  );
  // 未登记的回调即使在数量范围内也拒绝
  assert.throws(
    () => f.oauth.register({ redirect_uris: [...gemini.slice(0, 5), alternate], token_endpoint_auth_method: 'none' }, { ip: 'untrusted' }),
    hasError('invalid_redirect_uri'),
  );
});

test('回调登记拒绝非 HTTPS、通配符、路径归并、片段与 OAuth 响应参数；错误更新不覆盖现有配置', (t) => {
  const { oauth } = fixture(t);
  oauth.setTrustedRedirects([callback], 0);
  for (const uri of [
    'http://agent.test/cb',
    'https://u:p@agent.test/cb',
    'https://agent.test/cb#fragment',
    'https://agent.test/x/../cb',
    'https://*.agent.test/cb',
    'https://agent.test/cb?code=x',
    'https://agent.test/cb?state=x',
    'https://agent.test/cb?iss=x',
    'https://agent.test/cb?error=x',
    'https://agent.test/cb?error_uri=x',
    'https://agent.test/cb?error_description=x',
  ]) {
    assert.throws(() => oauth.setTrustedRedirects([callback, uri], 1), hasError('invalid_redirect_uri'), uri);
  }
  assert.throws(() => oauth.setTrustedRedirects(Array(21).fill(callback), 1), hasError('invalid_request'));
  assert.throws(() => oauth.setTrustedRedirects([alternate], 0), hasError('invalid_request', 409));
  assert.deepEqual(oauth.trustedRedirects(), { revision: 1, uris: [callback] });
  oauth.openRegistration();
  for (const uri of [
    callback + '&extra=1',
    callback.replace('cloud', 'other'),
    callback.replace('/oauth/', '/OAuth/'),
    callback.replace(':8443', ''),
    callback.replace('agent.example.test', 'agent.example.test.evil.test'),
  ]) {
    assert.throws(() => oauth.register({ redirect_uris: [uri] }, { ip: uri }), hasError('invalid_redirect_uri'), uri);
  }
});

test('撤销回调信任原子停用关联客户端及授权，重加不自动恢复，原 ChatGPT 连接保持有效', (t) => {
  const f = fixture(t);
  f.oauth.setTrustedRedirects([callback, alternate], 0);
  const feed = f.briefings.createFeed({ channel_key: 'claude', name: 'Claude来源日报', transports: ['mcp'] });
  const removed = connect(f, callback, feed),
    kept = connect(f, alternate, feed);
  const legacy = connect(f, 'https://chatgpt.com/connector/oauth/existing', feed);
  f.oauth.setTrustedRedirects([alternate], 1);
  assert.throws(() => f.oauth.authenticateAccess(removed.tokens.access_token), hasError('invalid_token', 401));
  assert.throws(
    () => f.briefings.authenticate(removed.tokens.access_token),
    (e) => e.code === 'invalid_token',
  );
  assert.throws(
    () =>
      f.oauth.token({
        grant_type: 'refresh_token',
        client_id: removed.client.client_id,
        refresh_token: removed.tokens.refresh_token,
        resource: f.oauth.resource,
      }),
    hasError('invalid_client', 401),
  );
  assert.throws(() => f.oauth.setClientEnabled(removed.client.client_id, true), hasError('invalid_redirect_uri'));
  assert.equal(f.oauth.authenticateAccess(kept.tokens.access_token).channelKey, 'claude');
  assert.equal(f.oauth.authenticateAccess(legacy.tokens.access_token).channelKey, 'claude');
  f.oauth.setTrustedRedirects([callback, alternate], 2);
  assert.throws(() => f.oauth.authenticateAccess(removed.tokens.access_token), hasError('invalid_token', 401));
  f.oauth.setClientEnabled(removed.client.client_id, true);
  assert.throws(() => f.oauth.authenticateAccess(removed.tokens.access_token), hasError('invalid_token', 401));
  const grant = f.db.get('SELECT * FROM briefing_oauth_grants WHERE grant_id=:id', { id: removed.approved.grantId });
  assert.equal(grant.revoke_reason, 'client_disabled');
});

test('移除回调也终止待确认请求；损坏配置保守拒绝未知客户端注册', (t) => {
  const f = fixture(t);
  f.oauth.setTrustedRedirects([callback], 0);
  const { item } = connect(f);
  f.oauth.setTrustedRedirects([], 1);
  assert.throws(() => f.oauth.requestForSession(item.id, 'admin-session'), hasError('invalid_client', 401));
  f.db.setMeta('briefing_oauth_trusted_redirects', '{');
  assert.throws(() => f.oauth.register({ redirect_uris: [callback] }), hasError('temporarily_unavailable', 503));
});

async function routes(t, { configured = true } = {}) {
  const f = fixture(t);
  const app = Fastify({ logger: false });
  app.register(formbody);
  app.register(async (admin) => {
    admin.addHook('preHandler', async (req, reply) => {
      if (req.headers['x-admin'] !== 'true') return reply.code(401).send('login required');
      req.admin = { user: 'admin', sid: 'session', csrf: 'csrf' };
      if (req.method === 'POST' && req.body?._csrf !== 'csrf') return reply.code(403).send('csrf rejected');
    });
    registerBriefingOAuthAdmin(admin, {
      oauth: f.oauth,
      briefings: f.briefings,
      totpSecret: () => (configured ? 'configured' : ''),
      checkTotp: (value) => value === '123456',
    });
    registerMcpAdmin(admin, {
      oauth: f.oauth,
      briefings: f.briefings,
      totpSecret: () => (configured ? 'configured' : ''),
      checkTotp: (value) => value === '123456',
    });
  });
  await app.ready();
  t.after(() => app.close());
  const headers = { 'x-admin': 'true', 'content-type': 'application/x-www-form-urlencoded' };
  const post = (body, extra = {}) =>
    app.inject({
      method: 'POST',
      url: '/admin/mcp/clients/callbacks',
      headers: { ...headers, ...extra },
      payload: new URLSearchParams({
        _csrf: 'csrf',
        code: '123456',
        revision: '0',
        trusted_redirects: callback,
        ...body,
      }).toString(),
    });
  return { ...f, app, post, headers };
}

test('回调管理由后台登录、CSRF、已配置 TOTP 和配置修订保护，出错不回显验证码', async (t) => {
  const f = await routes(t);
  assert.equal((await f.post({}, { 'x-admin': '' })).statusCode, 401);
  assert.equal((await f.post({ _csrf: 'wrong' })).statusCode, 403);
  const invalid = await f.post({ code: 'private-code' });
  assert.equal(invalid.statusCode, 403);
  assert.ok(!invalid.body.includes('private-code'));
  assert.equal(f.oauth.trustedRedirects().revision, 0);
  assert.equal((await f.post({})).statusCode, 303);
  assert.equal((await f.post({ trusted_redirects: alternate })).statusCode, 409);
  assert.deepEqual(f.oauth.trustedRedirects().uris, [callback]);
  const page = await f.app.inject({ url: '/admin/mcp/clients', headers: f.headers });
  assert.match(page.body, /MCP 客户端与回调/);
  assert.match(page.body, /客户端注册表与回调信任由两个 MCP 服务共用/);
  assert.match(page.body, /https:\/\/agent.example.test:8443\/oauth\/callback\?deployment=cloud/);
  assert.equal(page.headers['cache-control'], 'no-store');
  const unconfigured = await routes(t, { configured: false });
  assert.equal((await unconfigured.post({})).statusCode, 403);
  assert.deepEqual(unconfigured.oauth.trustedRedirects().uris, []);
});

test('OAuth 确认页可选择预置及自定义来源，HTTP-only 和停用系列不参与授权', async (t) => {
  const f = await routes(t);
  const custom = f.briefings.createFeed({ channel_name: '独立 <Agent>', name: 'MCP日报', transports: ['mcp'] });
  const preset = f.briefings.createFeed({ channel_key: 'claude', name: 'Claude日报', transports: ['mcp'] });
  const http = f.briefings.createFeed({ channel_key: custom.channel_key, name: '仅HTTP', transports: ['http'] });
  const disabled = f.briefings.createFeed({
    channel_key: 'muse',
    name: '停用系列',
    enabled: false,
    transports: ['mcp'],
  });
  f.oauth.setTrustedRedirects([callback], 0);
  const { item } = connect(f);
  const page = await f.app.inject({ url: item.consentPath, headers: f.headers });
  assert.match(page.body, /MCP 简报授权确认/);
  assert.match(page.body, /独立 &lt;Agent&gt;/);
  assert.ok(page.body.includes(custom.id) && page.body.includes(preset.id));
  assert.ok(!page.body.includes(http.id) && !page.body.includes(disabled.id));
  assert.ok(!page.body.includes('type="hidden" name="channel_key" value="chatgpt"'));
});

test('回调配置逐行校验并返回精准中文错误提示与行号', async (t) => {
  const f = await routes(t);
  const resFragment = await f.post({
    trusted_redirects: `https://agent.example.test/callback1\nhttps://agent.example.test/callback2\nhttps://agent.example.test/callback3#fragment`,
  });
  assert.equal(resFragment.statusCode, 400);
  assert.match(resFragment.body, /第 3 行（https:\/\/agent\.example\.test\/callback3#fragment）：不支持片段（#）/);

  const resAuth = await f.post({
    trusted_redirects: `https://user:pass@agent.example.test/callback`,
  });
  assert.equal(resAuth.statusCode, 400);
  assert.match(resAuth.body, /第 1 行（https:\/\/user:pass@agent\.example\.test\/callback）：不支持用户名或密码/);

  const resHttp = await f.post({
    trusted_redirects: `http://agent.example.test/callback`,
  });
  assert.equal(resHttp.statusCode, 400);
  assert.match(resHttp.body, /第 1 行（http:\/\/agent\.example\.test\/callback）：必须使用 https 协议/);

  const resReserved = await f.post({
    trusted_redirects: `https://agent.example.test/callback?code=123`,
  });
  assert.equal(resReserved.statusCode, 400);
  assert.match(resReserved.body, /第 1 行.*不能包含 OAuth 响应参数（code）/);
});


test('注册窗口内被拒的未登记回调记为待确认，信任后可注册；窗口外、格式无效与内置回调不记录', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  let time = Date.parse('2026-10-13T01:00:00Z');
  const oauth = createBriefingOAuth(db, { publicUrl: 'https://briefings.test', clock: () => time });
  const reg = (uris, name = '自建 <Agent>') => () => oauth.register({ client_name: name, redirect_uris: uris, token_endpoint_auth_method: 'none' }, { ip: '127.0.0.1' });
  // 窗口关闭时不记录
  assert.throws(reg([callback]), hasError('temporarily_unavailable', 403));
  assert.deepEqual(oauth.callbackCandidates(), []);
  oauth.openRegistration();
  assert.throws(reg([callback, 'http://insecure.test/cb', 'https://chatgpt.com/connector_platform_oauth_redirect']), hasError('invalid_redirect_uri'));
  assert.throws(reg([callback]), hasError('invalid_redirect_uri'));
  const list = oauth.callbackCandidates();
  assert.equal(list.length, 1, '只记录格式合规、未登记且非内置的回调');
  assert.deepEqual([list[0].uri, list[0].clientName, list[0].count], [callback, '自建 <Agent>', 2]);
  assert.equal(oauth.listConnections().callbackCandidates.length, 1);
  // 信任须匹配当前修订；成功后加入受信列表、移出待确认，重试注册成功
  assert.throws(() => oauth.trustCandidate(callback, 5), hasError('invalid_request', 409));
  assert.throws(() => oauth.trustCandidate(alternate, 0), hasError('invalid_request', 404));
  oauth.trustCandidate(callback, 0, 'admin');
  assert.deepEqual(oauth.trustedRedirects().uris, [callback]);
  assert.deepEqual(oauth.callbackCandidates(), []);
  assert.ok(reg([callback])().client_id);
  // 忽略与 24 小时过期
  assert.throws(reg([alternate]), hasError('invalid_redirect_uri'));
  oauth.dismissCandidate(alternate, 'admin');
  assert.deepEqual(oauth.callbackCandidates(), []);
  assert.throws(reg([alternate]), hasError('invalid_redirect_uri'));
  time += 24 * 3600000 + 1;
  assert.deepEqual(oauth.callbackCandidates(), [], '超过 24 小时不再列出');
  // 最多保留 20 条，名称去除控制字符并截断
  oauth.openRegistration();
  for (let n = 0; n < 25; n++) {
    time += 1000;
    try { oauth.register({ client_name: `c${n}\u0007${'x'.repeat(100)}`, redirect_uris: [`https://c${n}.example.test/cb`], token_endpoint_auth_method: 'none' }, { ip: `10.0.0.${n}` }); } catch { /* 预期被拒 */ }
  }
  const capped = oauth.callbackCandidates();
  assert.equal(capped.length, 20);
  assert.equal(capped[0].uri, 'https://c24.example.test/cb', '按最近被拒排序');
  assert.ok(capped.every((c) => c.clientName.length <= 80 && !c.clientName.includes('\u0007')));
});

test('待确认回调的信任须登录、CSRF 与 TOTP，忽略无需验证码；页面转义客户端自报名称', async (t) => {
  const f = await routes(t);
  f.oauth.openRegistration();
  assert.throws(() => f.oauth.register({ client_name: '<script>x</script>', redirect_uris: [callback], token_endpoint_auth_method: 'none' }, { ip: '127.0.0.1' }), hasError('invalid_redirect_uri'));
  const post = (body, extra = {}) => f.app.inject({ method: 'POST', url: '/admin/mcp/clients/callbacks/candidates', headers: { ...f.headers, ...extra }, payload: new URLSearchParams({ _csrf: 'csrf', action: 'trust', candidate: key(callback), revision: '0', code: '123456', ...body }).toString() });
  const page = (await f.app.inject({ url: '/admin/mcp/clients', headers: f.headers })).body;
  assert.match(page, /待确认回调（1）/);
  assert.ok(page.includes('&lt;script&gt;x&lt;/script&gt;') && !page.includes('<script>x</script>'));
  assert.equal((await post({}, { 'x-admin': '' })).statusCode, 401);
  assert.equal((await post({ _csrf: 'wrong' })).statusCode, 403);
  const bad = await post({ code: 'private-code' });
  assert.equal(bad.statusCode, 403);
  assert.ok(!bad.body.includes('private-code'));
  assert.deepEqual(f.oauth.trustedRedirects().uris, []);
  assert.equal((await post({})).statusCode, 303);
  assert.deepEqual(f.oauth.trustedRedirects().uris, [callback]);
  assert.match((await f.app.inject({ url: '/admin/mcp/clients', headers: f.headers })).body, /暂无待确认回调/);
  // 忽略
  assert.throws(() => f.oauth.register({ client_name: 'other', redirect_uris: [alternate], token_endpoint_auth_method: 'none' }, { ip: '127.0.0.2' }), hasError('invalid_redirect_uri'));
  assert.equal((await post({ action: 'dismiss', candidate: key(alternate), code: '' })).statusCode, 303);
  assert.deepEqual(f.oauth.callbackCandidates(), []);
  assert.equal((await post({ action: 'other' })).statusCode, 400);
});

test('待确认回调可勾选多条，用一个验证码一次信任或一次忽略；含已失效地址时整体不处理', async (t) => {
  const f = await routes(t);
  // 形状同 Gemini 一次注册的 6 个回调，标识为虚构值
  const gemini = ['oauth-redirect-sandbox', 'oauth-redirect-test', 'oauth-redirect'].flatMap((host) =>
    ['r', 'a'].map((kind) => `https://${host}.googleusercontent.com/${kind}/user_bound_custom-mcp-000-briefings_test`),
  );
  f.oauth.openRegistration();
  assert.throws(() => f.oauth.register({ client_name: 'Google', redirect_uris: gemini }, { ip: '127.0.0.1' }), hasError('invalid_redirect_uri'));
  const page = (await f.app.inject({ url: '/admin/mcp/clients', headers: f.headers })).body;
  assert.match(page, /待确认回调（6）/);
  assert.equal((page.match(/name="candidate" value="[0-9a-f]{64}"/g) || []).length, 6, '每条一个勾选框，值为地址摘要');
  assert.ok(gemini.every((u) => page.includes(`value="${key(u)}"`)));
  assert.equal((page.match(/action="\/admin\/mcp\/clients\/callbacks\/candidates"/g) || []).length, 1, '只有一个表单');
  assert.match(page, /data-check-all="candidate"/);
  const post = (pairs) => f.app.inject({ method: 'POST', url: '/admin/mcp/clients/callbacks/candidates', headers: f.headers, payload: new URLSearchParams([['_csrf', 'csrf'], ...pairs]).toString() });
  // 未勾选
  assert.equal((await post([['action', 'trust'], ['revision', '0'], ['code', '123456']])).statusCode, 400);
  // 含一条不在待确认列表的地址：整体拒绝，不信任任何一条；摘要格式不对直接拒绝
  assert.equal((await post([['action', 'trust'], ['revision', '0'], ['code', '123456'], ...gemini.slice(0, 4).map((u) => ['candidate', key(u)]), ['candidate', key(alternate)]])).statusCode, 404);
  assert.equal((await post([['action', 'trust'], ['revision', '0'], ['code', '123456'], ['candidate', gemini[0]]])).statusCode, 400);
  assert.deepEqual(f.oauth.trustedRedirects().uris, []);
  // 一次信任 4 条
  assert.equal((await post([['action', 'trust'], ['revision', '0'], ['code', '123456'], ...gemini.slice(0, 4).map((u) => ['candidate', key(u)])])).statusCode, 303);
  assert.deepEqual(f.oauth.trustedRedirects().uris, gemini.slice(0, 4));
  assert.deepEqual(f.oauth.callbackCandidates().map((c) => c.uri).sort(), gemini.slice(4).sort());
  // 一次忽略剩余 2 条，无需验证码
  assert.equal((await post([['action', 'dismiss'], ...gemini.slice(4).map((u) => ['candidate', key(u)])])).statusCode, 303);
  assert.deepEqual(f.oauth.callbackCandidates(), []);
});

test('一次信任 20 条最长回调（含转义字符或国际化域名）的请求正文与地址长度无关', async (t) => {
  // 每条接近或等于 2048 字符：ASCII 大量 %2F；IDN 中文域名在 UTF-8 加表单编码后每字符 9 字节
  const host = Array(3).fill('例'.repeat(40)).join('.') + '.测试';
  const groups = {
    escaped: Array.from({ length: 20 }, (_, n) => `https://agent${n}.example.test/callback?deployment=${'%2F'.repeat(660)}`),
    idn: Array.from({ length: 20 }, (_, n) => {
      const prefix = `https://${n}.${host}/callback?deployment=`;
      return prefix + '+'.repeat(2048 - prefix.length);
    }),
  };
  for (const [name, uris] of Object.entries(groups)) {
    const f = await routes(t);
    assert.ok(uris.every((uri) => uri.length > 2000 && uri.length <= 2048), name);
    f.oauth.openRegistration();
    for (const [i, batch] of [uris.slice(0, 10), uris.slice(10)].entries())
      assert.throws(() => f.oauth.register({ client_name: name, redirect_uris: batch, token_endpoint_auth_method: 'none' }, { ip: `10.1.0.${i}` }), hasError('invalid_redirect_uri'));
    assert.equal(f.oauth.callbackCandidates().length, 20, name);
    const payload = new URLSearchParams([['_csrf', 'csrf'], ['action', 'trust'], ['revision', '0'], ['code', '123456'], ...uris.map((u) => ['candidate', key(u)])]).toString();
    assert.ok(payload.length < 2000, `${name} 正文 ${payload.length} 字节`);
    const res = await f.app.inject({ method: 'POST', url: '/admin/mcp/clients/callbacks/candidates', headers: f.headers, payload });
    assert.equal(res.statusCode, 303, `${name}: ${res.body.slice(0, 200)}`);
    assert.equal(f.oauth.trustedRedirects().uris.length, 20, name);
    assert.deepEqual(f.oauth.callbackCandidates(), [], name);
  }
});
