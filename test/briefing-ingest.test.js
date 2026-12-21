import { test } from 'node:test';
import assert from 'node:assert/strict';
import packageInfo from '../package.json' with { type: 'json' };
import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';
import { createBriefingStore, BriefingError } from '../src/services/briefings.js';
import { createBriefingOAuth } from '../src/services/briefing-oauth.js';
import { registerBriefingIngest, BRIEFING_BODY_LIMIT, BRIEFING_TOOLS } from '../src/routes/briefing-ingest.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';

const PATH = '/mcp/briefings';
const HTTP = '/briefings-api/v1/briefings';
const modern = '2026-07-28';
const legacy = '2025-11-25';
const secureHeaders = { host: 'briefings.test', 'x-forwarded-proto': 'https' };
const initialized = { protocolVersion: legacy, capabilities: {}, clientInfo: { name: 'test-client', version: '1' } };

async function fixture(t, options = {}) {
  const db = openDb(':memory:');
  const store = createStore(db);
  const now = () => new Date('2026-10-13T01:00:00Z');
  const briefings = createBriefingStore(db, { store, publicUrl: 'https://briefings.test', clock: now });
  const feed = briefings.createFeed({ channel_key: 'muse', name: '日报', publish_policy: 'auto_first' }, 'admin');
  const token = briefings.createToken({ name: 'fixed', channel_key: 'muse', feed_ids: [feed.id], scopes: ['briefings:submit', 'briefings:read-own'], transports: ['http', 'mcp'] }, 'admin');
  const oauth = createBriefingOAuth(db, { briefings, store, publicUrl: 'https://briefings.test', clock: () => now().getTime() });
  const logs = [];
  const warnings = [];
  const app = Fastify({ trustProxy: ['loopback'], logger: false, bodyLimit: BRIEFING_BODY_LIMIT * 4 });
  const captures = [];
  app.addHook('onRequest', async req => { captures.push(req); });
  // 认证（onRequest）完成后、正文解析前的窗口，用于模拟在途请求期间凭据变化。
  if (options.preParsing) app.addHook('preParsing', async (req) => { await options.preParsing(req); });
  const config = { publicUrl: 'https://briefings.test', ...options.config };
  registerBriefingIngest(app, { briefings: options.wrap ? options.wrap(briefings) : briefings, oauth: options.oauth === null ? undefined : oauth, config, log: { error: (...data) => logs.push(data), warn: (...data) => warnings.push(data) }, clock: options.clock || Date.now, onPendingReview: options.onPendingReview });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const payload = (extra = {}) => ({ feed_id: feed.id, brief_date: '2026-10-13', title: '今日科技', generated_at: '2026-10-13T09:00:00+08:00', markdown: '完整且公开的科技新闻简报内容。', ...extra });
  const headers = { ...secureHeaders, authorization: `Bearer ${token.token}` };
  const post = (data = payload(), extra = {}) => app.inject({ method: 'POST', url: HTTP, headers: { ...headers, ...extra }, payload: data });
  const rpc = (method, params = {}, options = {}) => {
    const version = options.version || modern;
    const body = { jsonrpc: '2.0', ...(options.notification ? {} : { id: options.id ?? 7 }), method, params: version === modern ? { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': modern, 'io.modelcontextprotocol/clientCapabilities': {}, ...options.meta } } : params };
    const h = { ...headers, accept: 'application/json, text/event-stream', 'mcp-protocol-version': version, ...(version === modern ? { 'mcp-method': method, ...(method === 'tools/call' ? { 'mcp-name': params.name } : {}) } : {}), ...options.headers };
    for (const [key, value] of Object.entries(h)) if (value === undefined) delete h[key];
    return app.inject({ method: 'POST', url: PATH, headers: h, payload: options.body ?? body });
  };
  return { app, db, store, briefings, oauth, feed, token, headers, payload, post, rpc, logs, warnings, captures };
}

test('HTTP 与两版 MCP 共用内部引用校验，拒绝时不接收内容，修正后可正常提交', async t => {
  const f=await fixture(t);
  const marker='\uE200cite\uE202turn5view6\uE202turn5view7\uE201';
  const payload=f.payload({markdown:'需要核实来源的正文。'+marker});
  const http=await f.post(payload);
  assert.equal(http.statusCode,400,http.body);assert.equal(http.json().error,'unresolved_citation');
  assert.match(http.json().message,/markdown.*核实来源/);
  for(const version of [modern,legacy]) {
    const rpc=await f.rpc('tools/call',{name:'submit_tech_briefing',arguments:payload},{version});
    assert.equal(rpc.statusCode,200,rpc.body);
    const result=rpc.json().result;
    assert.equal(result.isError,true);
    assert.equal(result.structuredContent.error.code,'unresolved_citation');
    assert.equal(JSON.parse(result.content[0].text).error.code,'unresolved_citation');
  }
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM briefings').n,0);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM briefing_versions').n,0);
  assert.ok(!JSON.stringify(f.warnings).includes('turn5view6'),'拒绝日志不包含引用标识或正文');
  const corrected=await f.post(f.payload({markdown:'已核实的消息。[来源](https://news.test/article)'}));
  assert.equal(corrected.statusCode,200,corrected.body);
  assert.equal(corrected.json().version_seq,1);
  assert.equal(corrected.json().submission_status,'adopted');
});

test('HTTP fixed intake uses the real briefing service, returns committed receipts and separate slot status', async t => {
  const f = await fixture(t);
  const first = await f.post();
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().submission_status, 'adopted');
  assert.equal(first.json().publication_method, 'auto');
  assert.equal(first.json().version_seq, 1);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal((await f.post()).json().duplicate, true);
  const revision = await f.post(f.payload({ markdown: '改写后的公开科技新闻简报。' }));
  assert.equal(revision.json().submission_status, 'pending_review');
  assert.equal(revision.json().briefing_status, 'published');
  const overview = await f.app.inject({ url: `${HTTP}/${f.feed.id}/2026-10-13/status`, headers: f.headers });
  assert.equal(overview.statusCode, 200, overview.body);
  assert.equal(overview.json().pending_status, 'pending');
  assert.equal(overview.json().submission_status, undefined);
  for (const key of ['markdown', 'title', 'summary', 'run_id', 'pending_raw', 'pending_meta', 'scan', 'hits']) assert.equal(overview.json()[key], undefined, key);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM reports').n, 0);
});

test('自定义来源可用 MCP 和 HTTP 实际推送，错误系列协议不会绕过令牌权限', async t => {
  const f=await fixture(t);
  const mcp=f.briefings.createFeed({channel_name:'新智能体',name:'MCP任务',transports:['mcp']});
  const http=f.briefings.createFeed({channel_key:mcp.channel_key,name:'HTTP任务',transports:['http']});
  const issued=f.briefings.createToken({name:'新连接',channel_key:mcp.channel_key,feed_ids:[mcp.id,http.id],transports:['mcp','http'],scopes:['briefings:submit']});
  const headers={authorization:`Bearer ${issued.token}`};
  const wrongHttp=await f.post(f.payload({feed_id:mcp.id}),headers);assert.equal(wrongHttp.statusCode,403);
  const pushedHttp=await f.post(f.payload({feed_id:http.id}),headers);assert.equal(pushedHttp.statusCode,200,pushedHttp.body);
  assert.equal(pushedHttp.json().submission_status,'pending_review');
  const pushedMcp=await f.rpc('tools/call',{name:'submit_tech_briefing',arguments:f.payload({feed_id:mcp.id})},{headers});
  assert.equal(pushedMcp.statusCode,200,pushedMcp.body);assert.equal(pushedMcp.json().result.isError,false);
  const wrongMcp=await f.rpc('tools/call',{name:'submit_tech_briefing',arguments:f.payload({feed_id:http.id})},{headers});
  assert.equal(wrongMcp.statusCode,403,wrongMcp.body);
  assert.match(wrongMcp.json().error.message,/推送方式/);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM briefings').n,2);assert.equal(f.briefings.listTokens().find(t=>t.id===issued.id).received_count,2);
});

test('Intake validates configured hosts, origins and actual trusted HTTPS; an absent Origin still requires authentication', async t => {
  const f = await fixture(t);
  for (const headers of [{ authorization: '' }, { authorization: 'Bearer report-publish-secret' }, { host: 'attacker.test' }, { host: 'briefings.test.attacker.test' }, { origin: 'https://attacker.test' }, { origin: 'null' }, { 'x-forwarded-proto': 'http' }]) {
    const response = await f.post(f.payload(), headers);
    assert.ok([401, 403].includes(response.statusCode), response.body);
    assert.match(response.headers['content-type'], /^application\/json/);
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM briefings').n, 0);
  assert.equal((await f.post(f.payload(), { origin: 'https://briefings.test' })).statusCode, 200);
  const disabled = await fixture(t, { config: { publicUrl: '', briefingsAllowedHosts: [] }, oauth: null });
  assert.equal((await disabled.post()).statusCode, 503);
  const explicit = await fixture(t, { config: { publicUrl: '', briefingsAllowedHosts: ['briefings.test'] }, oauth: null });
  assert.equal((await explicit.post()).statusCode, 200);
  assert.equal((await explicit.post(explicit.payload(), { 'x-forwarded-proto': 'http' })).statusCode, 403);
  const untrusted = await f.app.inject({ method: 'POST', url: HTTP, remoteAddress: '203.0.113.8', headers: f.headers, payload: f.payload() });
  assert.equal(untrusted.statusCode, 403, 'an untrusted sender cannot manufacture HTTPS via forwarded headers');
});

test('Fixed credentials enforce transport, scope and feed binding; machine fields cannot grant administrator permissions', async t => {
  const f = await fixture(t);
  const read = f.briefings.createToken({ name: 'read', channel_key: 'muse', feed_ids: [f.feed.id], scopes: ['briefings:read-own'], transports: ['http'] }, 'admin');
  const denied = await f.post(f.payload(), { authorization: `Bearer ${read.token}` });
  assert.equal(denied.statusCode, 403);
  assert.match(denied.headers['www-authenticate'], /scope="briefings:submit"/);
  assert.doesNotMatch(denied.headers['www-authenticate'], /offline_access/);
  const wrongTransport = await f.rpc('tools/list', {}, { headers: { authorization: `Bearer ${read.token}` } });
  assert.equal(wrongTransport.statusCode, 403);
  const feed = f.briefings.createFeed({ channel_key: 'muse', name: '另一系列' }, 'admin');
  assert.equal((await f.post(f.payload({ feed_id: feed.id }))).statusCode, 403);
  assert.equal((await f.post(f.payload({ published: true }))).statusCode, 400);
  f.briefings.revokeToken(f.token.id, 'admin');
  assert.equal((await f.post()).statusCode, 401);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM briefings').n, 0);
});

test('Every intake response and parsing failure stays JSON with no-store; 2 MiB route limit is below the global limit', async t => {
  const f = await fixture(t);
  const oversized = JSON.stringify(f.payload({ markdown: 'x'.repeat(BRIEFING_BODY_LIMIT) }));
  for (const url of [HTTP, PATH]) {
    const response = await f.app.inject({ method: 'POST', url, headers: { ...f.headers, 'content-type': 'application/json' }, payload: oversized });
    assert.equal(response.statusCode, 413, response.body);
    assert.match(response.headers['content-type'], /^application\/json/);
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  const invalid = await f.app.inject({ method: 'POST', url: PATH, headers: { ...f.headers, 'content-type': 'application/json' }, payload: '{broken-secret' });
  assert.equal(invalid.statusCode, 400);
  assert.doesNotMatch(invalid.body, /broken-secret/);
  const text = await f.app.inject({ method: 'POST', url: HTTP, headers: { ...f.headers, 'content-type': 'text/plain' }, payload: 'arbitrary body' });
  assert.equal(text.statusCode, 415);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM briefings').n, 0);
  assert.equal((await f.post()).json().submission_status, 'adopted');
});

test('MCP 2025-11-25 supports JSON initialize, bodyless initialized, list and call without sessions', async t => {
  const f = await fixture(t);
  const initialization = await f.rpc('initialize', initialized, { version: legacy, headers: { 'mcp-protocol-version': undefined } });
  assert.equal(initialization.statusCode, 200, initialization.body);
  assert.equal(initialization.json().result.protocolVersion, legacy);
  assert.equal(initialization.json().result.serverInfo.version, packageInfo.version);
  assert.deepEqual(initialization.json().result.capabilities, { tools: {} });
  assert.equal(initialization.headers['mcp-session-id'], undefined);
  assert.match(initialization.headers['content-type'], /^application\/json/);
  const notification = await f.rpc('notifications/initialized', {}, { version: legacy, notification: true });
  assert.equal(notification.statusCode, 202);
  assert.equal(notification.body, '');
  const list = await f.rpc('tools/list', {}, { version: legacy });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().result.resultType, undefined);
  assert.deepEqual(list.json().result.tools.map(tool => tool.name), ['submit_tech_briefing', 'get_briefing_submission_status', 'list_authorized_feeds']);
  const called = await f.rpc('tools/call', { name: 'submit_tech_briefing', arguments: f.payload() }, { version: legacy });
  assert.equal(called.statusCode, 200, called.body);
  assert.equal(called.json().result.structuredContent.submission_status, 'adopted');
  assert.equal(called.json().result.resultType, undefined);
  assert.match(called.headers['content-type'], /^application\/json/);
});

test('MCP 2025-11-25 initialize negotiates unsupported requested versions instead of rejecting them', async t => {
  const f = await fixture(t);
  const init = (protocolVersion, options = {}) => f.rpc('initialize', { ...initialized, protocolVersion, ...options.params }, { version: legacy, headers: { 'mcp-protocol-version': undefined, ...options.headers } });
  // 规范要求：请求的版本不受支持时，服务端回复自己支持的版本，由客户端决定是否继续
  for (const requested of ['2025-06-18', '2025-03-26', modern, '2099-01-01']) {
    const response = await init(requested);
    assert.equal(response.statusCode, 200, `${requested}: ${response.body}`);
    assert.equal(response.json().result.protocolVersion, legacy);
    assert.equal(response.headers['mcp-session-id'], undefined);
  }
  const meta = await init('2025-06-18', { params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-06-18' } } });
  assert.equal(meta.statusCode, 200, meta.body);
  assert.equal(meta.json().result.protocolVersion, legacy);
  // 带了版本请求头即视为已声明版本，不再协商；正文版本缺失仍是无效握手
  const claimed = await init('2025-06-18', { headers: { 'mcp-protocol-version': legacy } });
  assert.equal(claimed.statusCode, 400);
  assert.equal(claimed.json().error.code, -32020);
  const missing = await f.rpc('initialize', { capabilities: {}, clientInfo: initialized.clientInfo }, { version: legacy, headers: { 'mcp-protocol-version': undefined } });
  assert.equal(missing.statusCode, 400);
  // 握手之后的请求仍须带受支持的版本请求头
  const after = await f.rpc('tools/list', {}, { version: legacy, headers: { 'mcp-protocol-version': '2025-06-18' } });
  assert.equal(after.statusCode, 400);
  assert.equal(after.json().error.code, -32022);
});

test('MCP 2025-11-25 accepts null arguments for list_authorized_feeds, ignores other notifications and answers ping', async t => {
  const f = await fixture(t);
  const listed = await f.rpc('tools/call', { name: 'list_authorized_feeds', arguments: null }, { version: legacy });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().result.isError, false);
  assert.equal(listed.json().result.structuredContent.feeds[0].feed_id, f.feed.id);
  // 只有无参数工具放宽；需要参数的工具传 null 仍是无效调用
  const submitted = await f.rpc('tools/call', { name: 'submit_tech_briefing', arguments: null }, { version: legacy });
  assert.equal(submitted.statusCode, 400);
  assert.equal(submitted.json().error.code, -32602);
  for (const [method, params] of [['notifications/cancelled', { requestId: 3, reason: 'timeout' }], ['notifications/progress', { progressToken: 1, progress: 1 }], ['notifications/roots/list_changed', {}]]) {
    const response = await f.rpc(method, params, { version: legacy, notification: true });
    assert.equal(response.statusCode, 202, `${method}: ${response.body}`);
    assert.equal(response.body, '');
  }
  const request = await f.rpc('tools/list', {}, { version: legacy, notification: true });
  assert.equal(request.statusCode, 400);
  assert.equal(request.json().error.code, -32600);
  const modernNotice = await f.rpc('notifications/cancelled', { requestId: 3 }, { notification: true });
  assert.equal(modernNotice.statusCode, 400);
  const ping = await f.rpc('ping', {}, { version: legacy, id: 'p1' });
  assert.equal(ping.statusCode, 200, ping.body);
  assert.deepEqual(ping.json(), { jsonrpc: '2.0', id: 'p1', result: {} });
  assert.equal((await f.rpc('ping', { extra: 1 }, { version: legacy })).statusCode, 400);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM briefings').n, 0);
});

test('Rejected MCP requests log their shape for diagnosis without values or credentials', async t => {
  const f = await fixture(t);
  const secret = 'SECRET-BRIEFING-VALUE';
  const rejected = await f.rpc('tools/call', { name: 'submit_tech_briefing', arguments: f.payload({ markdown: secret }), task: { ttl: 1 } }, { version: legacy, meta: undefined, headers: { 'user-agent': 'gemini-test/1.0' } });
  assert.equal(rejected.statusCode, 400);
  assert.equal(f.warnings.length, 1);
  const [entry, message] = f.warnings[0];
  assert.equal(message, 'Briefing request rejected');
  const fields = entry.briefingRejected;
  assert.equal(fields.status, 400);
  assert.equal(fields.code, 'invalid_params');
  assert.equal(fields.rpcCode, -32602);
  assert.equal(fields.rpcMethod, 'tools/call');
  assert.equal(fields.protocolHeader, legacy);
  assert.equal(fields.tool, 'submit_tech_briefing');
  assert.deepEqual(fields.paramKeys, ['name', 'arguments', 'task']);
  assert.ok(fields.argumentKeys.includes('markdown'));
  assert.equal(fields.credential, 'fixed');
  assert.equal(fields.channel, 'muse');
  assert.equal(fields.userAgent, 'gemini-test/1.0');
  const serialized = JSON.stringify(f.warnings);
  for (const hidden of [secret, f.token.token, f.feed.id]) assert.ok(!serialized.includes(hidden), hidden);
  // SDK 自己拒绝的请求（这里是 JSON-RPC 错误回复）同样记录；2.6.0 对非法 initialize 参数返回 InvalidParams (-32602)
  const sdk = await f.rpc('initialize', { ...initialized, capabilities: { roots: 'x' } }, { version: legacy, headers: { 'mcp-protocol-version': undefined } });
  assert.equal(sdk.json().error.code, -32602);
  assert.equal(f.warnings.length, 2);
  assert.equal(f.warnings[1][0].briefingRejected.code, 'sdk_rejected');
  assert.equal(f.warnings[1][0].briefingRejected.rpcMethod, 'initialize');
  assert.deepEqual(f.warnings[1][0].briefingRejected.client, { name: 'test-client', version: '1' });
  assert.doesNotMatch(f.warnings[1][0].briefingRejected.message, /\n/);
  // 完全不带 Authorization 头的 401 属于 OAuth 发现流程，不记录；出示了无效凭据才记录
  assert.equal((await f.rpc('tools/list', {}, { headers: { authorization: undefined } })).statusCode, 401);
  assert.equal(f.warnings.length, 2);
  assert.equal((await f.rpc('tools/list', {}, { headers: { authorization: 'Bearer bsa_invalid' } })).statusCode, 401);
  assert.equal(f.warnings.length, 3);
  assert.equal(f.warnings[2][0].briefingRejected.credential, 'rejected');
  // 成功请求不记录
  assert.equal((await f.rpc('tools/call', { name: 'list_authorized_feeds', arguments: {} })).statusCode, 200);
  assert.equal(f.warnings.length, 3);
});

test('Malformed Authorization headers are logged as client configuration errors without their values', async t => {
  const f = await fixture(t);
  const marker = 'MARKER-credential-value';
  const cases = [
    [`Bearer Bearer ${marker}`, 'Bearer', 'extra_parts'],
    [`Bearer ${marker}+x`, 'Bearer', 'invalid_characters'],
    ['Bearer', 'Bearer', 'missing_token'],
    [`Basic ${marker}`, 'Basic', 'unsupported_scheme'],
    // 没有方案名、直接写令牌时，第一段就是令牌，只能记为 other
    [marker, 'other', 'unsupported_scheme'],
  ];
  for (const [authorization, authScheme, authIssue] of cases) {
    const before = f.warnings.length;
    const response = await f.rpc('tools/list', {}, { headers: { authorization } });
    assert.equal(response.statusCode, 401, authorization);
    assert.equal(f.warnings.length, before + 1, authorization);
    const fields = f.warnings.at(-1)[0].briefingRejected;
    assert.equal(fields.credential, 'malformed');
    assert.equal(fields.authScheme, authScheme, authorization);
    assert.equal(fields.authIssue, authIssue, authorization);
  }
  // HTTP 推送接口同样记录
  const http = await f.post(f.payload(), { authorization: `Bearer Bearer ${marker}` });
  assert.equal(http.statusCode, 401);
  assert.equal(f.warnings.at(-1)[0].briefingRejected.endpoint, HTTP);
  assert.equal(f.warnings.at(-1)[0].briefingRejected.authIssue, 'extra_parts');
  const count = f.warnings.length;
  assert.equal((await f.app.inject({ method: 'POST', url: HTTP, headers: secureHeaders, payload: f.payload() })).statusCode, 401);
  assert.equal(f.warnings.length, count, 'HTTP 不带头的 401 不记录');
  // 认证校验本身不放宽，日志不含头的值
  assert.ok(!JSON.stringify(f.warnings).includes(marker));
  assert.ok(!JSON.stringify(f.warnings).includes(f.token.token));
});

test('Requests rejected before the credential check log the credential as unchecked, not malformed', async t => {
  const f = await fixture(t);
  // 有效凭据 + 认证前的传输检查失败：凭据尚未检查，不能标为格式不合规
  const cases = [
    [{ host: 'other.test' }, 'host_not_allowed'],
    [{ 'x-forwarded-proto': 'http' }, 'https_required'],
    [{ origin: 'https://evil.test' }, 'origin_not_allowed'],
  ];
  for (const [headers, code] of cases) {
    const before = f.warnings.length;
    const response = await f.rpc('tools/list', {}, { headers });
    assert.equal(response.statusCode, 403, code);
    assert.equal(f.warnings.length, before + 1, code);
    const fields = f.warnings.at(-1)[0].briefingRejected;
    assert.equal(fields.code, code);
    assert.equal(fields.credential, 'unchecked', code);
    assert.equal(fields.authScheme, undefined, code);
    assert.equal(fields.authIssue, undefined, code);
  }
  // 不带头时仍为 none
  const noHeader = await f.app.inject({ method: 'POST', url: PATH, headers: { ...secureHeaders, host: 'other.test' }, payload: {} });
  assert.equal(noHeader.statusCode, 403);
  assert.equal(f.warnings.at(-1)[0].briefingRejected.credential, 'none');
  // HTTP 入口同样
  const http = await f.post(f.payload(), { host: 'other.test' });
  assert.equal(http.statusCode, 403);
  assert.equal(f.warnings.at(-1)[0].briefingRejected.credential, 'unchecked');
  assert.ok(!JSON.stringify(f.warnings).includes(f.token.token));
});

test('MCP 2026-07-28 discovery, list and calls carry complete results and only three appropriately annotated tools', async t => {
  const f = await fixture(t);
  const discovery = await f.rpc('server/discover');
  assert.equal(discovery.statusCode, 200, discovery.body);
  assert.equal(discovery.json().result.resultType, 'complete');
  assert.deepEqual(discovery.json().result.supportedVersions, [modern], 'SDK discovery advertises modern versions; legacy negotiation uses initialize');
  assert.deepEqual(discovery.json().result.capabilities, { tools: {} });
  assert.equal(discovery.json().result._meta['io.modelcontextprotocol/serverInfo'].name, 'ai-sota-briefings');
  assert.equal(discovery.json().result._meta['io.modelcontextprotocol/serverInfo'].version, packageInfo.version);
  const list = await f.rpc('tools/list');
  assert.equal(list.json().result.tools.length, 3);
  assert.equal(list.json().result.tools[0].annotations.readOnlyHint, false);
  assert.equal(list.json().result.tools[1].annotations.readOnlyHint, true);
  assert.equal(list.json().result.tools[2].annotations.readOnlyHint, true);
  const call = await f.rpc('tools/call', { name: 'submit_tech_briefing', arguments: f.payload() });
  assert.equal(call.statusCode, 200, call.body);
  assert.equal(call.json().result.resultType, 'complete');
  assert.equal(call.json().result.isError, false);
  assert.equal(call.json().result.structuredContent.submission_status, 'adopted');
  const status = await f.rpc('tools/call', { name: 'get_briefing_submission_status', arguments: { feed_id: f.feed.id, brief_date: '2026-10-13' } });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().result.structuredContent.briefing_status, 'published');
  assert.equal(status.json().result.structuredContent.submission_status, undefined);
});

test('Modern metadata and mirrored headers strictly agree and cannot downgrade to an implicit legacy version', async t => {
  const f = await fixture(t);
  const call = { name: 'submit_tech_briefing', arguments: f.payload() };
  for (const options of [{ headers: { 'mcp-protocol-version': undefined } }, { headers: { 'mcp-method': undefined } }, { headers: { 'mcp-method': 'tools/list' } }, { headers: { 'mcp-name': undefined } }, { headers: { 'mcp-name': 'different' } }, { meta: { 'io.modelcontextprotocol/protocolVersion': legacy } }, { meta: { 'io.modelcontextprotocol/clientCapabilities': null } }, { headers: { 'mcp-protocol-version': legacy } }]) {
    const response = await f.rpc('tools/call', call, options);
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().error.code, -32020);
    assert.equal(response.json().id, 7);
  }
  const unsupported = await f.rpc('tools/list', {}, { headers: { 'mcp-protocol-version': '2025-06-18' } });
  assert.equal(unsupported.statusCode, 400);
  assert.equal(unsupported.json().error.code, -32022);
  assert.deepEqual(unsupported.json().error.data.supported, [modern, legacy]);
  const query = await f.app.inject({ method: 'POST', url: `${PATH}?other-resource=true`, headers: f.headers, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(query.statusCode, 400);
  for (const url of [`${PATH}/`, '/MCP/briefings']) {
    const noncanonical = await f.app.inject({ method: 'POST', url, headers: f.headers, payload: {} });
    assert.equal(noncanonical.statusCode, 404);
    assert.equal(noncanonical.headers.location, undefined);
  }
  const encoded = `=?base64?${Buffer.from(call.name).toString('base64')}?=`;
  assert.equal((await f.rpc('tools/call', call, { headers: { 'mcp-name': encoded } })).statusCode, 200);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM briefing_versions').n, 1);
});

test('Unsupported subscriptions and GET/DELETE immediately finish, preserve ids, return JSON and do not occupy capacity', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 4; i++) {
    const response = await f.rpc('subscriptions/listen', { toolsListChanged: true }, { id: `listen-${i}` });
    assert.equal(response.statusCode, 404, response.body);
    assert.equal(response.json().error.code, -32601);
    assert.equal(response.json().id, `listen-${i}`);
    assert.match(response.headers['content-type'], /^application\/json/);
    assert.equal(response.headers['cache-control'], 'no-store');
    for (const method of ['GET', 'DELETE']) {
      const old = await f.app.inject({ method, url: PATH, headers: { ...f.headers, 'mcp-session-id': 'discarded-session' } });
      assert.equal(old.statusCode, 405);
      assert.equal(old.headers.allow, 'POST');
      assert.equal(old.headers['mcp-session-id'], undefined);
      assert.match(old.headers['content-type'], /^application\/json/);
      assert.equal(old.headers['cache-control'], 'no-store');
    }
  }
  assert.equal((await f.rpc('tools/call', { name: 'submit_tech_briefing', arguments: f.payload() })).statusCode, 200);
  assert.equal((await f.rpc('subscriptions/listen', {}, { headers: { authorization: undefined } })).statusCode, 401);
});

test('Business failures are schema-compatible tool results while protocol failures use JSON-RPC errors', async t => {
  const f = await fixture(t);
  const failed = await f.rpc('tools/call', { name: 'submit_tech_briefing', arguments: f.payload({ published: true }) });
  assert.equal(failed.statusCode, 200, failed.body);
  const result = failed.json().result;
  assert.equal(result.resultType, 'complete');
  assert.equal(result.isError, true);
  assert.deepEqual(Object.keys(result.structuredContent).sort(), ['error', 'ok']);
  assert.equal(result.structuredContent.ok, false);
  assert.equal(typeof result.structuredContent.error.code, 'string');
  assert.equal(BRIEFING_TOOLS[0].outputSchema.anyOf[1].properties.ok.const, false);
  assert.equal(failed.json().error, undefined);
  const unknown = await f.rpc('tools/call', { name: 'get_briefing_profile', arguments: {} });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.json().error.code, -32602);
  const array = await f.rpc('tools/list', {}, { body: [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }] });
  assert.equal(array.statusCode, 400);
  assert.equal(array.json().error.code, -32600);
});

test('Connection request limits span HTTP/MCP and invalid credentials have separate IP/global throttles', async t => {
  let now = 10000;
  const f = await fixture(t, { config: { briefingsRatePerMin: 3, briefingsInvalidRatePerMin: 2, briefingsInvalidGlobalRatePerMin: 3 }, clock: () => now });
  assert.equal((await f.post()).statusCode, 200);
  assert.equal((await f.rpc('tools/list')).statusCode, 200);
  assert.equal((await f.rpc('subscriptions/listen')).statusCode, 404);
  const exceeded = await f.rpc('tools/list');
  assert.equal(exceeded.statusCode, 429);
  assert.equal(exceeded.headers['retry-after'], '60');
  now += 60000;
  assert.equal((await f.rpc('tools/list')).statusCode, 200);
  for (let i = 0; i < 2; i++) assert.equal((await f.post(f.payload(), { authorization: `Bearer attacker-${i}` })).statusCode, 401);
  assert.equal((await f.post(f.payload(), { authorization: 'Bearer attacker-third' })).statusCode, 429);
  assert.equal((await f.app.inject({ method: 'POST', url: HTTP, remoteAddress: '127.0.0.2', headers: { ...f.headers, authorization: 'Bearer another-attacker' }, payload: f.payload() })).statusCode, 429);
  assert.equal((await f.post()).statusCode, 200, 'anonymous throttles do not consume the authenticated connection rate');
});

test('Cancellation retains the active-work slot until the blocked service actually exits, then releases exactly once', async t => {
  const jobs = [];
  const f = await fixture(t, { wrap: briefings => ({ ...briefings, submit: async (input, identity, options) => new Promise(resolve => { jobs.push({ signal: options.signal, resolve: () => resolve({ briefing_id: 'test', feed_id: input.feed_id, brief_date: input.brief_date, submission_status: 'pending_review', briefing_status: 'draft', duplicate: false }) }); }) }) });
  const first = f.post();
  while (jobs.length < 1) await new Promise(resolve => setImmediate(resolve));
  const second = f.post();
  while (jobs.length < 2) await new Promise(resolve => setImmediate(resolve));
  f.captures[0].raw.emit('aborted');
  assert.equal(jobs[0].signal.aborted, true);
  const stillBusy = await f.post();
  assert.equal(stillBusy.statusCode, 429);
  jobs[0].resolve();
  assert.equal((await first).statusCode, 200);
  const third = f.post();
  while (jobs.length < 3) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.post()).statusCode, 429);
  jobs[1].resolve(); jobs[2].resolve();
  assert.equal((await second).statusCode, 200);
  assert.equal((await third).statusCode, 200);
  assert.equal((await f.rpc('tools/list')).statusCode, 200);
});

test('401 challenges advertise offline_access per MCP scope selection and flag presented-but-invalid tokens', async t => {
  const f = await fixture(t);
  const metadata = 'resource_metadata="https://briefings.test/.well-known/oauth-protected-resource/mcp/briefings"';
  const missing = await f.rpc('tools/list', {}, { headers: { authorization: undefined } });
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.headers['www-authenticate'], `Bearer ${metadata}, scope="briefings:submit briefings:read-own offline_access"`);
  const expired = await f.rpc('tools/list', {}, { headers: { authorization: `Bearer bsa_${'x'.repeat(43)}` } });
  assert.equal(expired.statusCode, 401);
  assert.equal(expired.headers['www-authenticate'], `Bearer ${metadata}, scope="briefings:submit briefings:read-own offline_access", error="invalid_token"`);
});

test('MCP JSON response mode notice from the SDK is filtered while other warnings still pass through', async t => {
  const f = await fixture(t);
  const warn = console.warn, seen = [];
  console.warn = (...args) => seen.push(args.join(' '));
  t.after(() => { console.warn = warn; });
  assert.equal((await f.rpc('tools/list')).statusCode, 200);
  assert.equal((await f.rpc('tools/list')).statusCode, 200);
  console.warn('other warning');
  assert.deepEqual(seen, ['other warning']);
});

test('OAuth access is MCP-only, refresh rotation keeps grant quotas and insufficient scope challenges name the minimum permission', async t => {
  const f = await fixture(t, { config: { briefingsRatePerMin: 2 } });
  const feed = f.briefings.createFeed({ channel_key: 'chatgpt', name: 'ChatGPT日报', publish_policy: 'auto_first' }, 'admin');
  const verifier = 'v'.repeat(43), pkce = createHash('sha256').update(verifier).digest('base64url');
  const redirect = 'https://chatgpt.com/connector/oauth/transport-test';
  f.oauth.openRegistration();
  const client = f.oauth.register({ client_name: 'transport-test', redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
  const request = f.oauth.authorize({ client_id: client.client_id, redirect_uri: redirect, response_type: 'code', resource: f.oauth.resource, scope: 'briefings:read-own offline_access', code_challenge: pkce, code_challenge_method: 'S256', state: 'state-never-log' });
  f.oauth.requestForSession(request.id, 'session');
  const consent = f.oauth.consent(request.id, { sessionId: 'session', approve: true, channelKey: 'chatgpt', feedIds: [feed.id], scopes: ['briefings:read-own'], offlineAccess: true, totpVerified: true });
  const tokens = f.oauth.token({ grant_type: 'authorization_code', client_id: client.client_id, resource: f.oauth.resource, redirect_uri: redirect, code: new URL(consent.redirect).searchParams.get('code'), code_verifier: verifier });
  const bearer = { authorization: `Bearer ${tokens.access_token}` };
  assert.equal((await f.post(f.payload(), bearer)).statusCode, 401);
  const denied = await f.rpc('tools/call', { name: 'submit_tech_briefing', arguments: f.payload({ feed_id: feed.id }) }, { headers: bearer });
  assert.equal(denied.statusCode, 403);
  assert.match(denied.headers['www-authenticate'], /error="insufficient_scope"/);
  assert.match(denied.headers['www-authenticate'], /scope="briefings:submit"/);
  assert.match(denied.headers['www-authenticate'], /resource_metadata="https:\/\/briefings.test\/\.well-known\/oauth-protected-resource\/mcp\/briefings"/);
  // 只读授权也能列出系列，但不能提交（同时占用本连接每分钟 2 次额度中的 1 次）。
  const readOnlyList = await f.rpc('tools/call', { name: 'list_authorized_feeds', arguments: {} }, { headers: bearer });
  assert.equal(readOnlyList.statusCode, 200, readOnlyList.body);
  assert.deepEqual(readOnlyList.json().result.structuredContent.feeds.map(item => [item.feed_id, item.accepts_submissions]), [[feed.id, false]]);
  const refreshed = f.oauth.token({ grant_type: 'refresh_token', client_id: client.client_id, resource: f.oauth.resource, refresh_token: tokens.refresh_token });
  const sharedLimit = await f.rpc('tools/list', {}, { headers: { authorization: `Bearer ${refreshed.access_token}` } });
  assert.equal(sharedLimit.statusCode, 429, 'rotating access does not reset grant request quotas');
  assert.equal((await f.rpc('tools/list', {}, { headers: { authorization: `Bearer ${tokens.refresh_token}` } })).statusCode, 401);
  assert.equal((await f.rpc('tools/list', {}, { headers: { authorization: undefined } })).statusCode, 401);
});

test('Unexpected service errors do not echo or log tokens, payloads, scanner fragments or query secrets', async t => {
  const secret = 'do-not-log-markdown-secret';
  const f = await fixture(t, { wrap: briefings => ({ ...briefings, submit: () => { throw new Error(`database error with ${secret}`); } }) });
  const failed = await f.app.inject({ method: 'POST', url: `${HTTP}?state=query-state-secret`, headers: f.headers, payload: f.payload({ markdown: secret, run_id: 'internal-run-secret' }) });
  assert.equal(failed.statusCode, 500);
  assert.equal(failed.json().error, 'server_error');
  const rendered = JSON.stringify(f.logs) + failed.body;
  for (const value of [secret, f.token.token, 'query-state-secret', 'internal-run-secret']) assert.equal(rendered.includes(value), false, value);
  assert.equal(f.logs.length, 1);
});

test('list_authorized_feeds 返回凭据授权的系列与当前业务日，按系列状态、协议和权限标记可否提交', async t => {
  const f = await fixture(t);
  const paused = f.briefings.createFeed({ channel_key: 'muse', name: '周报', enabled: false }, 'admin');
  const httpOnly = f.briefings.createFeed({ channel_key: 'muse', name: 'HTTP 日报', transports: ['http'] }, 'admin');
  const other = f.briefings.createFeed({ channel_key: 'claude', name: '其他来源' }, 'admin');
  const token = f.briefings.createToken({ name: 'list', channel_key: 'muse', feed_ids: [f.feed.id, paused.id, httpOnly.id], scopes: ['briefings:submit', 'briefings:read-own'], transports: ['mcp', 'http'] }, 'admin');
  const headers = { authorization: `Bearer ${token.token}` };
  for (const version of [modern, legacy]) {
    const response = await f.rpc('tools/call', { name: 'list_authorized_feeds', arguments: {} }, { version, headers });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json().result;
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.current_brief_date, '2026-10-13');
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    assert.deepEqual(result.structuredContent.feeds, [
      { feed_id: f.feed.id, name: '日报', source: 'Muse', transports: ['mcp', 'http'], accepts_submissions: true },
      { feed_id: paused.id, name: '周报', source: 'Muse', transports: ['mcp', 'http'], accepts_submissions: false },
      { feed_id: httpOnly.id, name: 'HTTP 日报', source: 'Muse', transports: ['http'], accepts_submissions: false },
    ]);
    assert.ok(!response.body.includes(other.id), '不列出其他来源或未授权系列');
    for (const key of ['publish_policy', 'enabled', 'auto_published_count', 'pending_count', 'policy_revision']) assert.ok(!response.body.includes(`"${key}"`), key);
  }
  // MCP 允许省略无参数工具的 arguments；客户端附加的多余字段（如 Gemini 的说明字段）被忽略，
  // 不按其中的 feed_id 过滤或校验授权，结果与无参调用一致。arguments 不是对象时仍是无效调用。
  const omitted = await f.rpc('tools/call', { name: 'list_authorized_feeds' }, { headers });
  assert.equal(omitted.statusCode, 200, omitted.body);
  assert.equal(omitted.json().result.structuredContent.feeds.length, 3);
  for (const version of [modern, legacy]) {
    for (const args of [{ toolAction: 'list', explanation: '查询授权系列', toolSummary: '列出系列' }, { feed_id: other.id }]) {
      const extra = await f.rpc('tools/call', { name: 'list_authorized_feeds', arguments: args }, { version, headers });
      assert.equal(extra.statusCode, 200, extra.body);
      assert.equal(extra.json().result.isError, false);
      assert.deepEqual(extra.json().result.structuredContent, omitted.json().result.structuredContent);
      assert.ok(!extra.body.includes(other.id), '多余的 feed_id 不扩大授权范围');
    }
  }
  for (const args of [[], 'list', 1]) {
    const invalid = await f.rpc('tools/call', { name: 'list_authorized_feeds', arguments: args }, { headers });
    assert.equal(invalid.statusCode, 400, JSON.stringify(args));
    assert.equal(invalid.json().error.code, -32602);
  }
  // 只读固定令牌可以列出，但不可提交。
  const readOnly = f.briefings.createToken({ name: 'read', channel_key: 'muse', feed_ids: [f.feed.id], scopes: ['briefings:read-own'], transports: ['mcp'] }, 'admin');
  const listed = await f.rpc('tools/call', { name: 'list_authorized_feeds', arguments: {} }, { headers: { authorization: `Bearer ${readOnly.token}` } });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().result.structuredContent.feeds[0].accepts_submissions, false);
  // 吊销后不可再列出。
  f.briefings.revokeToken(token.id, 'admin');
  assert.equal((await f.rpc('tools/call', { name: 'list_authorized_feeds', arguments: {} }, { headers })).statusCode, 401);
});

test('认证后、正文解析前吊销或到期的固定令牌，清单与状态工具在途请求均被拒绝', async t => {
  let change = null;
  const f = await fixture(t, { preParsing: () => { change?.(); change = null; } });
  for (const version of [modern, legacy]) {
    for (const kind of ['revoke', 'expire']) {
      for (const [name, args] of [['list_authorized_feeds', {}], ['get_briefing_submission_status', { feed_id: f.feed.id, brief_date: '2026-10-13' }]]) {
        const token = f.briefings.createToken({ name: `${kind}-${name}`, channel_key: 'muse', feed_ids: [f.feed.id], scopes: ['briefings:submit', 'briefings:read-own'], transports: ['mcp'] }, 'admin');
        change = kind === 'revoke'
          ? () => f.briefings.revokeToken(token.id, 'admin')
          : () => f.db.run("UPDATE briefing_tokens SET expires_at='2026-10-13T00:00:00Z' WHERE id=:id", { id: token.id });
        const response = await f.rpc('tools/call', { name, arguments: args }, { version, headers: { authorization: `Bearer ${token.token}` } });
        assert.equal(change, null, '钩子已在认证后执行');
        assert.equal(response.statusCode, 401, `${version} ${kind} ${name}: ${response.body}`);
        assert.ok(!response.body.includes(f.feed.id), `${version} ${kind} ${name} 不返回系列`);
      }
    }
  }
});

test('机器提交进入待审时触发通知：自动上架与重复提交不触发，HTTP 与 MCP 标明提交方式', async t => {
  const notices = [];
  const f = await fixture(t, { onPendingReview: (notice) => { notices.push(notice); throw new Error('通知失败不影响回执'); } });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  assert.equal((await f.post()).json().submission_status, 'adopted');
  await settle();
  assert.equal(notices.length, 0, '自动上架不通知');
  const revision = f.payload({ markdown: '改写后的公开科技新闻简报。' });
  const pending = await f.post(revision);
  assert.equal(pending.statusCode, 200, pending.body);
  assert.equal(pending.json().submission_status, 'pending_review');
  await settle();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].transport, 'http');
  assert.equal(notices[0].credential, 'fixed');
  assert.equal(notices[0].receipt.review_reason, 'existing_slot_revision');
  assert.equal(notices[0].receipt.briefing_id, pending.json().briefing_id);
  assert.equal((await f.post(revision)).json().duplicate, true);
  await settle();
  assert.equal(notices.length, 1, '重复提交取回原回执，不再通知');
  const mcp = await f.rpc('tools/call', { name: 'submit_tech_briefing', arguments: f.payload({ markdown: 'MCP 再次改写的公开科技新闻简报。' }) });
  assert.equal(mcp.json().result.structuredContent.submission_status, 'pending_review');
  await settle();
  assert.equal(notices.length, 2);
  assert.equal(notices[1].transport, 'mcp');
});


test('输出结构允许额外字段，输入结构保持严格：缓存旧工具定义的客户端不会因回执新增字段而校验失败', () => {
  const closed = (schema, path = '$') => {
    if (!schema || typeof schema !== 'object') return [];
    const own = schema.additionalProperties === false ? [path] : [];
    return [...own, ...Object.entries(schema).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x, i) => closed(x, `${path}.${k}[${i}]`)).flat() : closed(v, `${path}.${k}`)))];
  };
  for (const tool of BRIEFING_TOOLS) {
    assert.deepEqual(closed(tool.outputSchema), [], `${tool.name} 的输出结构不应禁止额外字段`);
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} 的输入结构仍禁止额外字段`);
  }
  const submit = BRIEFING_TOOLS.find((t) => t.name === 'submit_tech_briefing');
  assert.ok(submit.outputSchema.anyOf[0].properties.item_check, '成功回执结构包含 item_check');
});

test('两种协议下 tools/list 公布的输出结构都能校验实际 tools/call 的结构化内容', async t => {
  const f = await fixture(t);
  const validator = new AjvJsonSchemaValidator();
  for (const version of [legacy, modern]) {
    const listed = await f.rpc('tools/list', {}, { version });
    assert.equal(listed.statusCode, 200, `${version} ${listed.body}`);
    const schemas = Object.fromEntries(listed.json().result.tools.map((tool) => [tool.name, tool.outputSchema]));
    const call = async (name, args) => {
      const res = await f.rpc('tools/call', { name, arguments: args }, { version, id: Math.floor(Math.random() * 1e6) });
      assert.equal(res.statusCode, 200, `${version} ${name} ${res.body}`);
      const result = res.json().result;
      const check = validator.getValidator(schemas[name])(result.structuredContent);
      assert.ok(check.valid, `${version} ${name}：${check.errorMessage}`);
      return result;
    };
    const date = version === legacy ? '2026-10-13' : '2026-10-12';
    const payload = f.payload({ brief_date: date, markdown: `### 1. 条目（示例 · ${date} · 官方发布）（P1 值得阅读）\n\n- **原文链接**：https://example.com/${version}\n` });
    const first = await call('submit_tech_briefing', payload);
    assert.ok(first.structuredContent.item_check, '回执带 item_check');
    assert.equal((await call('submit_tech_briefing', payload)).structuredContent.duplicate, true);
    assert.equal((await call('submit_tech_briefing', { ...payload, markdown: payload.markdown + '\n补充。\n' })).structuredContent.submission_status, 'pending_review');
    await call('get_briefing_submission_status', { feed_id: f.feed.id, brief_date: date });
    await call('list_authorized_feeds', {});
    const failed = await call('submit_tech_briefing', { ...payload, published: true });
    assert.equal(failed.isError, true, '业务错误也须符合公布的结构');
  }
});
