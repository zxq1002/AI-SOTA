import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { LogController } from 'fastify';
import formbody from '@fastify/formbody';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';
import { createBriefingStore } from '../src/services/briefings.js';
import { createBriefingOAuth } from '../src/services/briefing-oauth.js';
import { registerBriefingOAuth } from '../src/routes/briefing-oauth.js';
import { registerBriefingIngest } from '../src/routes/briefing-ingest.js';
import { mcpClientsBody } from '../src/views/mcp.js';
import { undoV17 } from './helpers/undo-migrations.js';

const uri = 'https://client.example.test/oauth/callback?deployment=cloud';
const verifier = 'standards-verifier-'.repeat(3);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const fullScope = 'briefings:submit briefings:read-own offline_access';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const isError = (name, status) => (e) => e.error === name && (!status || e.status === status);
const headers = { host: 'standards.test', 'x-forwarded-proto': 'https' };
const basic = (client) =>
  'Basic ' +
  Buffer.from(encodeURIComponent(client.client_id) + ':' + encodeURIComponent(client.client_secret)).toString('base64');
function setup(db, options = {}) {
  const clock = () => new Date('2026-10-13T01:00:00Z');
  const store = createStore(db);
  const briefings = createBriefingStore(db, { store, clock, publicUrl: 'https://standards.test', ...options });
  const oauth = createBriefingOAuth(db, {
    briefings,
    store,
    clock: () => clock().getTime(),
    publicUrl: 'https://standards.test',
  });
  if (!oauth.trustedRedirects().revision) oauth.setTrustedRedirects([uri], 0);
  return { db, clock, briefings, oauth };
}
function fixture(t, options) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  return setup(db, options);
}
function register(f, method = 'none') {
  f.oauth.openRegistration();
  return f.oauth.register({
    client_name: '标准 MCP 客户端',
    redirect_uris: [uri],
    ...(method === undefined ? {} : { token_endpoint_auth_method: method }),
  });
}
const request = (f, client, extra = {}) => ({
  client_id: client.client_id,
  redirect_uri: uri,
  response_type: 'code',
  resource: f.oauth.resource,
  scope: fullScope,
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state: 'private-standards-state',
  ...extra,
});
// 同一来源下系列名称不能重复，多次准备时按序号区分
let prepared = 0;
function prepare(f, client, scope = fullScope) {
  const feed = f.briefings.createFeed({ channel_name: '标准接入来源', name: `日报 ${++prepared}`, transports: ['mcp'] });
  const item = f.oauth.authorize(request(f, client, { scope }));
  const approved = f.oauth.consent(item.id, {
    sessionId: 'session',
    approve: true,
    feedIds: [feed.id],
    scopes: scope.split(' ').filter((s) => s !== 'offline_access'),
    offlineAccess: scope.includes('offline_access'),
    totpVerified: true,
  });
  const body = {
    grant_type: 'authorization_code',
    client_id: client.client_id,
    redirect_uri: uri,
    resource: f.oauth.resource,
    code: new URL(approved.redirect).searchParams.get('code'),
    code_verifier: verifier,
  };
  return { feed, body, grantId: approved.grantId };
}
const refresh = (f, client, token, extra = {}) => ({
  grant_type: 'refresh_token',
  client_id: client.client_id,
  resource: f.oauth.resource,
  refresh_token: token,
  ...extra,
});
const payload = (feed) => ({
  feed_id: feed.id,
  brief_date: '2026-10-13',
  title: '标准协议测试',
  generated_at: '2026-10-13T01:00:00Z',
  markdown: '这是完整且安全的科技资讯简报内容。',
});
async function routes(t, options) {
  const f = fixture(t, options),
    logs = [];
  const app = Fastify({
    trustProxy: true,
    logger: { stream: { write: (line) => logs.push(line) } },
    logController: new LogController({ disableRequestLogging: true }),
  });
  app.register(formbody);
  registerBriefingOAuth(app, { oauth: f.oauth });
  registerBriefingIngest(app, {
    briefings: f.briefings,
    oauth: f.oauth,
    config: { publicUrl: 'https://standards.test' },
  });
  await app.ready();
  t.after(() => app.close());
  const post = (path, body, authorization) =>
    app.inject({
      method: 'POST',
      url: path,
      headers: {
        ...headers,
        'content-type': 'application/x-www-form-urlencoded',
        ...(authorization === undefined ? {} : { authorization }),
      },
      payload: new URLSearchParams(body).toString(),
    });
  return { ...f, app, logs, post };
}

test('已验证客户端的授权错误通过精确回调返回 error/state/iss；无效客户端或回调不跳转', async (t) => {
  const f = await routes(t),
    client = register(f);
  for (const [extra, expected] of [
    [{ scope: 'unsupported' }, 'invalid_scope'],
    [{ response_type: 'token' }, 'unsupported_response_type'],
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
    [{ resource: 'https://elsewhere.test/mcp' }, 'invalid_target'],
  ]) {
    const result = await f.app.inject({
      url: '/oauth/authorize?' + new URLSearchParams(request(f, client, extra)),
      headers,
    });
    assert.equal(result.statusCode, 303, result.body);
    const callback = new URL(result.headers.location);
    assert.equal(callback.origin + callback.pathname, 'https://client.example.test/oauth/callback');
    assert.equal(callback.searchParams.get('deployment'), 'cloud');
    assert.equal(callback.searchParams.get('error'), expected);
    assert.equal(callback.searchParams.get('state'), 'private-standards-state');
    assert.equal(callback.searchParams.get('iss'), f.oauth.issuer);
    assert.equal(callback.searchParams.get('code'), null);
    assert.equal(result.headers['cache-control'], 'no-store');
  }
  for (const extra of [{ client_id: 'unknown-client' }, { redirect_uri: 'https://attacker.test/callback' }]) {
    const result = await f.app.inject({
      url: '/oauth/authorize?' + new URLSearchParams(request(f, client, extra)),
      headers,
    });
    assert.ok([400, 401].includes(result.statusCode));
    assert.equal(result.headers.location, undefined);
    assert.ok(!result.body.includes('private-standards-state'));
  }
  try {
    f.oauth.authorize(request(f, client, { scope: 'unsupported' }));
  } catch (e) {
    assert.ok(!JSON.stringify(e).includes('private-standards-state'));
  }
  assert.ok(!f.logs.join('').includes('private-standards-state'));
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM briefing_oauth_grants').n, 0);
});

test('DCR 按标准默认签发 Basic 客户端密钥，仅返回一次，数据库及管理状态不含明文', async (t) => {
  const f = await routes(t);
  f.oauth.openRegistration();
  const result = await f.app.inject({
    method: 'POST',
    url: '/oauth/register',
    headers,
    payload: { redirect_uris: [uri] },
  });
  assert.equal(result.statusCode, 201, result.body);
  const client = result.json();
  assert.equal(client.token_endpoint_auth_method, 'client_secret_basic');
  assert.equal(client.client_secret_expires_at, 0);
  assert.match(client.client_secret, /^bss_[A-Za-z0-9_-]{43}$/);
  const row = f.db.get('SELECT * FROM briefing_oauth_clients WHERE client_id=:id', { id: client.client_id });
  assert.equal(row.client_secret_hash, hash(client.client_secret));
  assert.ok(!JSON.stringify(row).includes(client.client_secret));
  const state = JSON.stringify(f.oauth.listConnections());
  assert.ok(!state.includes(client.client_secret) && !state.includes(row.client_secret_hash));
  const connections = f.oauth.listConnections();
  const page = String(mcpClientsBody({
    clients: connections.clients.map((c) => ({ ...c, briefing_existing: 0, briefing_awaiting: 0, briefing_last_token_at: c.last_token_at, report_existing: 0, report_awaiting: 0, report_last_token_at: null })),
    registration: connections.registration,
    callbacks: connections.trustedRedirects,
    candidates: [],
    totpEnabled: true,
    enabled: true,
    csrf: 'csrf',
  }));
  assert.match(page, /机密客户端 · HTTP Basic/);
  assert.match(page, /MCP 客户端与回调/);
  assert.ok(!page.includes(client.client_secret) && !page.includes(row.client_secret_hash));
  assert.equal(register(f).client_secret, undefined);
  assert.deepEqual(f.oauth.authorizationMetadata().token_endpoint_auth_methods_supported, [
    'none',
    'client_secret_basic',
  ]);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.ok(!f.logs.join('').includes(client.client_secret));
});

test('Basic 客户端在兑换、刷新和吊销时均验证密钥，PKCE 仍必须校验；失败不消费授权码', async (t) => {
  const f = await routes(t),
    client = register(f, 'client_secret_basic');
  const { body, feed } = prepare(f, client);
  const correct = basic(client);
  const variants = [
    [body, undefined],
    [body, basic({ ...client, client_secret: 'wrong-secret' })],
    [{ ...body, client_secret: client.client_secret }, undefined],
    [{ ...body, client_id: 'different-id' }, correct],
    [body, 'Basic not-valid'],
    [body, 'Bearer unrelated'],
  ];
  for (const [input, auth] of variants) {
    const denied = await f.post('/oauth/token', input, auth);
    assert.equal(denied.statusCode, 401, denied.body);
    assert.equal(denied.json().error, 'invalid_client');
    assert.match(denied.headers['www-authenticate'], /^Basic /);
    assert.ok(!denied.body.includes(client.client_secret));
    assert.equal(
      f.db.get('SELECT consumed_at FROM briefing_oauth_codes WHERE code_hash=:hash', { hash: hash(body.code) })
        .consumed_at,
      null,
    );
  }
  const pkce = await f.post('/oauth/token', { ...body, code_verifier: 'x'.repeat(43) }, correct);
  assert.equal(pkce.json().error, 'invalid_grant');
  const { client_id, ...withoutId } = body;
  const encoded =
    'Basic ' + Buffer.from('%62' + client_id.slice(1) + ':%62' + client.client_secret.slice(1)).toString('base64');
  const exchange = await f.post('/oauth/token', withoutId, encoded);
  assert.equal(exchange.statusCode, 200, exchange.body);
  const tokens = exchange.json();
  const pushed = await f.app.inject({
    method: 'POST',
    url: '/mcp/briefings',
    headers: {
      ...headers,
      authorization: 'Bearer ' + tokens.access_token,
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': 'submit_tech_briefing',
      'mcp-protocol-version': '2026-07-28',
    },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'submit_tech_briefing',
        arguments: payload(feed),
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    },
  });
  assert.equal(pushed.statusCode, 200, pushed.body);
  assert.equal(pushed.json().result.structuredContent.submission_status, 'pending_review');
  const deniedRefresh = await f.post('/oauth/token', refresh(f, client, tokens.refresh_token));
  assert.equal(deniedRefresh.statusCode, 401);
  const next = await f.post('/oauth/token', refresh(f, client, tokens.refresh_token), correct);
  assert.equal(next.statusCode, 200, next.body);
  assert.equal(f.oauth.authenticateAccess(next.json().access_token).feedIds[0], feed.id);
  assert.equal((await f.post('/oauth/revoke', { client_id, token: next.json().refresh_token })).statusCode, 401);
  assert.equal((await f.post('/oauth/revoke', { token: next.json().refresh_token }, correct)).statusCode, 200);
  assert.throws(() => f.oauth.authenticateAccess(next.json().access_token), isError('invalid_token', 401));
  assert.ok(!f.logs.join('').includes(client.client_secret));
  assert.ok(!f.logs.join('').includes(correct));
});

test('公共客户端不会被 Basic 冒用，错误密钥不耗用真实授权链额度', (t) => {
  const f = fixture(t),
    publicClient = register(f),
    pub = prepare(f, publicClient);
  assert.throws(
    () => f.oauth.token(pub.body, { authorization: basic({ ...publicClient, client_secret: 'provided' }) }),
    isError('invalid_client', 401),
  );
  assert.ok(f.oauth.token(pub.body).access_token);
  const confidential = register(f, 'client_secret_basic'),
    c = prepare(f, confidential);
  for (let n = 0; n < 31; n++)
    assert.throws(
      () =>
        f.oauth.token(c.body, { authorization: basic({ ...confidential, client_secret: 'wrong' }), ip: 'bad-client' }),
      isError('invalid_client', 401),
    );
  let tokens = f.oauth.token(c.body, { authorization: basic(confidential) });
  for (let n = 0; n < 29; n++)
    tokens = f.oauth.token(refresh(f, confidential, tokens.refresh_token), { authorization: basic(confidential) });
  assert.throws(
    () => f.oauth.token(refresh(f, confidential, tokens.refresh_token), { authorization: basic(confidential) }),
    isError('temporarily_unavailable', 429),
  );
});

test('缩小刷新 scope 真正约束 access token；两个认证入口及最终写入不能扩权，原授权不被改写', async (t) => {
  const f = await routes(t),
    client = register(f),
    c = prepare(f, client),
    original = f.oauth.token(c.body);
  const narrowed = f.oauth.token(refresh(f, client, original.refresh_token, { scope: 'briefings:read-own' }));
  assert.equal(narrowed.scope, 'briefings:read-own');
  assert.deepEqual(f.oauth.authenticateAccess(narrowed.access_token).scopes, ['briefings:read-own']);
  const identity = f.briefings.authenticate(narrowed.access_token);
  assert.deepEqual(identity.scopes, ['briefings:read-own']);
  assert.throws(
    () => f.briefings.submit(payload(c.feed), { ...identity, scopes: ['briefings:submit'] }),
    (e) => e.code === 'insufficient_scope',
  );
  const rpc = await f.app.inject({
    method: 'POST',
    url: '/mcp/briefings',
    headers: {
      ...headers,
      authorization: 'Bearer ' + narrowed.access_token,
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': 'submit_tech_briefing',
      'mcp-protocol-version': '2026-07-28',
    },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'submit_tech_briefing',
        arguments: payload(c.feed),
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    },
  });
  assert.equal(rpc.statusCode, 403, rpc.body);
  assert.match(rpc.headers['www-authenticate'], /insufficient_scope/);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM briefings').n, 0);
  assert.equal(
    f.db.get('SELECT scope FROM briefing_oauth_grants WHERE grant_id=:id', { id: c.grantId }).scope,
    'briefings:submit briefings:read-own',
  );
  assert.ok(f.oauth.authenticateAccess(original.access_token).scopes.includes('briefings:submit'));
  const restored = f.oauth.token(refresh(f, client, narrowed.refresh_token));
  assert.equal(restored.scope, fullScope, '新 refresh 保留原始授权范围；省略 scope 时使用原授权');
});

test('越界或无效 scope 返回 invalid_scope，不消费 refresh，合法子集与原范围均可继续使用', (t) => {
  const f = fixture(t),
    client = register(f),
    c = prepare(f, client, 'briefings:read-own offline_access'),
    tokens = f.oauth.token(c.body);
  for (const scope of ['briefings:submit', 'unknown', '']) {
    assert.throws(() => f.oauth.token(refresh(f, client, tokens.refresh_token, { scope })), isError('invalid_scope'));
    assert.equal(
      f.db.get('SELECT consumed_at FROM briefing_oauth_tokens WHERE token_hash=:hash', {
        hash: hash(tokens.refresh_token),
      }).consumed_at,
      null,
    );
  }
  const next = f.oauth.token(refresh(f, client, tokens.refresh_token, { scope: 'offline_access briefings:read-own' }));
  assert.equal(next.scope, 'briefings:read-own offline_access');
  assert.throws(
    () => f.oauth.authenticateAccess(next.access_token, { scope: 'briefings:submit' }),
    isError('insufficient_scope', 403),
  );
});

test('扫描期间令牌范围收紧，最终事务拒绝提交而不消耗日期槽和额度', (t) => {
  let currentHash;
  const f = fixture(t, {
    beforeCommit: () =>
      f.db.run("UPDATE briefing_oauth_tokens SET scope='briefings:read-own' WHERE token_hash=:hash", {
        hash: currentHash,
      }),
  });
  const client = register(f),
    c = prepare(f, client),
    tokens = f.oauth.token(c.body);
  const identity = f.briefings.authenticate(tokens.access_token);
  currentHash = hash(tokens.access_token);
  assert.throws(
    () => f.briefings.submit(payload(c.feed), identity),
    (e) => e.code === 'insufficient_scope',
  );
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM briefings').n, 0);
});

test('v11 文件库升级保留公共客户端、旧 access/refresh 和授权；旧令牌范围回退到原授权', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oauth-v12-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'site.sqlite');
  let db = openDb(file);
  const f = setup(db),
    client = register(f),
    c = prepare(f, client),
    tokens = f.oauth.token(c.body);
  db.exec(
    'ALTER TABLE briefing_oauth_clients DROP COLUMN client_secret_hash; ALTER TABLE briefing_oauth_clients DROP COLUMN token_endpoint_auth_method; ALTER TABLE briefing_oauth_tokens DROP COLUMN scope;',
  );
  // 撤销 v14：报告与版本的更新历史隐藏字段
  db.exec('ALTER TABLE reports DROP COLUMN history_mode; ALTER TABLE reports DROP COLUMN history_hide; ALTER TABLE versions DROP COLUMN hidden_sections;');
  // 撤销 v15：议题修改重提字段与历次版本表
  db.exec('DROP TABLE topic_revisions; ALTER TABLE topics DROP COLUMN resubmit_allowed; ALTER TABLE topics DROP COLUMN resubmits;');
  // 撤销 v16：来源的条目格式
  db.exec('ALTER TABLE briefing_channels DROP COLUMN item_format;');
  undoV17(db);
  db.setMeta('schema_version', '11');
  db.close();
  db = openDb(file);
  t.after(() => db.close());
  const resumed = setup(db);
  assert.equal(db.getMeta('schema_version'), '30');
  const row = db.get('SELECT * FROM briefing_oauth_clients WHERE client_id=:id', { id: client.client_id });
  assert.equal(row.token_endpoint_auth_method, 'none');
  assert.equal(row.client_secret_hash, null);
  assert.ok(resumed.oauth.authenticateAccess(tokens.access_token).scopes.includes('briefings:submit'));
  assert.ok(resumed.briefings.authenticate(tokens.access_token).scopes.includes('briefings:submit'));
  const next = resumed.oauth.token(refresh(resumed, client, tokens.refresh_token, { scope: 'briefings:read-own' }));
  assert.deepEqual(resumed.briefings.authenticate(next.access_token).scopes, ['briefings:read-own']);
});

test('ChatGPT 固定回调 connector_platform_oauth_redirect 内置放行，变体仍需精确登记', async (t) => {
  const f = fixture(t);
  f.oauth.openRegistration();
  const stable = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const client = f.oauth.register({ client_name: 'ChatGPT', redirect_uris: [stable], token_endpoint_auth_method: 'none' });
  assert.deepEqual(client.redirect_uris, [stable]);
  for (const variant of [
    `${stable}?x=1`,
    `${stable}/extra`,
    'https://chatgpt.com:8443/connector_platform_oauth_redirect',
    'https://evil.example/connector_platform_oauth_redirect',
  ]) {
    assert.throws(
      () => f.oauth.register({ client_name: 'x', redirect_uris: [variant], token_endpoint_auth_method: 'none' }),
      isError('invalid_redirect_uri'),
      variant,
    );
  }
  // 预置回调不进入可移除列表，保存回调配置不会停用此客户端。
  f.oauth.setTrustedRedirects([], f.oauth.trustedRedirects().revision);
  assert.equal(f.db.get('SELECT disabled_at FROM briefing_oauth_clients WHERE client_id=:id', { id: client.client_id }).disabled_at, null);
  const audit = f.db.get("SELECT detail FROM audit WHERE action='briefing.oauth.client.register' ORDER BY rowid DESC LIMIT 1");
  assert.deepEqual(JSON.parse(audit.detail), { authMethod: 'none', redirectUris: [stable] });
});

test('OAuth 拒绝请求写入脱敏诊断日志：记录原因与请求形状，不含密钥、授权码、state 或 PKCE', async (t) => {
  const f = await routes(t);
  f.oauth.openRegistration();
  const rejected = () => f.logs.map((line) => JSON.parse(line)).filter((entry) => entry.requestRejected).map((entry) => entry.requestRejected);
  const json = { ...headers, 'content-type': 'application/json' };

  // 1. 来源头不被允许
  let result = await f.app.inject({ method: 'POST', url: '/oauth/register', headers: { ...json, origin: 'https://chatgpt.com', 'user-agent': 'probe-agent' },
    payload: { client_name: 'ChatGPT', redirect_uris: [uri] } });
  assert.equal(result.statusCode, 403);
  let entry = rejected().at(-1);
  assert.equal(entry.endpoint, '/oauth/register');
  assert.equal(entry.description, 'Origin is not allowed');
  assert.equal(entry.origin, 'https://chatgpt.com');
  assert.equal(entry.userAgent, 'probe-agent');

  // 2. 不支持的认证方式：记录元数据形状，客户端自带密钥只记字段名
  result = await f.app.inject({ method: 'POST', url: '/oauth/register', headers: json,
    payload: { client_name: 'ChatGPT', redirect_uris: [uri], token_endpoint_auth_method: 'client_secret_post', grant_types: ['authorization_code'], client_secret: 'private-dcr-secret' } });
  assert.equal(result.statusCode, 400);
  entry = rejected().at(-1);
  assert.equal(entry.error, 'invalid_client_metadata');
  assert.equal(entry.params.token_endpoint_auth_method, 'client_secret_post');
  assert.deepEqual(entry.params.redirect_uris, [uri]);
  assert.deepEqual(entry.params.grant_types, ['authorization_code']);
  assert.ok(entry.fields.includes('client_secret'));

  // 3. 授权与令牌错误
  const client = register(f);
  await f.app.inject({ url: '/oauth/authorize?' + new URLSearchParams(request(f, client, { scope: 'unsupported' })), headers });
  entry = rejected().at(-1);
  assert.equal(entry.error, 'invalid_scope');
  assert.equal(entry.params.redirect_uri, uri);
  await f.post('/oauth/token', { grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: uri, resource: f.oauth.resource,
    code: 'private-code-value', code_verifier: verifier }, 'Basic cHJpdmF0ZS1iYXNpYzpjcmVk');
  entry = rejected().at(-1);
  assert.equal(entry.error, 'invalid_client');
  assert.equal(entry.clientAuth, 'Basic');
  assert.equal(entry.params.grant_type, 'authorization_code');

  // 4. 非法 JSON 只记录错误代码
  result = await f.app.inject({ method: 'POST', url: '/oauth/register', headers: json, payload: '{"private-json-fragment":' });
  assert.equal(result.statusCode, 400);
  assert.match(rejected().at(-1).description, /^FST_/);

  const text = f.logs.join('');
  for (const secret of ['private-dcr-secret', 'private-standards-state', 'private-code-value', verifier, challenge, 'cHJpdmF0ZS1iYXNpYzpjcmVk', 'private-json-fragment'])
    assert.ok(!text.includes(secret), secret);
});
