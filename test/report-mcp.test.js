import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';
import { createReportOAuth } from '../src/services/report-oauth.js';
import { registerReportMcp } from '../src/routes/report-mcp.js';
import { REPORT_MCP_TOOL_REGISTRY, REPORT_MCP_TOOLS, REPORT_MCP_TOOL_SCOPES } from '../src/content/report-mcp-tools.js';
import { REPORT_FORMAT_SPEC_DIGEST } from '../src/content/report-format-spec.js';

const PATH = '/mcp/reports';
const RESOURCE = 'https://reports.test/mcp/reports';
const modern = '2026-07-28';
const legacy = '2025-11-25';
const verifier = 'v'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const redirectUri = 'https://chatgpt.com/connector/oauth/test-connector';
const secureHeaders = { host: 'reports.test', 'x-forwarded-proto': 'https' };

function register(oauth) {
  oauth.openRegistration();
  return oauth.register({ redirect_uris: [redirectUri], client_name: '报告智能体', token_endpoint_auth_method: 'none' }, { ip: '127.0.0.1' });
}
function tokenFor(oauth, client, scopes) {
  const request = oauth.authorize({
    client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', resource: RESOURCE,
    scope: [...scopes, 'offline_access'].join(' '), code_challenge: challenge, code_challenge_method: 'S256',
  }, { ip: '127.0.0.1' });
  oauth.requestForSession(request.id, 's');
  const approved = oauth.consent(request.id, { sessionId: 's', approve: true, scopes, offlineAccess: true, totpVerified: true });
  return oauth.token({ grant_type: 'authorization_code', client_id: client.client_id, resource: RESOURCE, redirect_uri: redirectUri, code: new URL(approved.redirect).searchParams.get('code'), code_verifier: verifier });
}

async function fixture(t, options = {}) {
  const db = openDb(':memory:');
  const store = createStore(db);
  const oauth = createReportOAuth(db, { store, publicUrl: 'https://reports.test', clock: () => Date.parse('2026-11-23T12:00:00Z') });
  const client = register(oauth);
  const tokens = tokenFor(oauth, client, ['reports:publish', 'reports:read']);
  const reader = register(oauth);
  const readerTokens = tokenFor(oauth, reader, ['reports:read']);
  const published = [];
  const pending = [];
  const app = Fastify({ trustProxy: ['loopback'], logger: false, bodyLimit: 2 * 1024 * 1024 * 4 });
  registerReportMcp(app, {
    oauth, store, config: { publicUrl: 'https://reports.test', ...options.config },
    log: { error: () => {}, warn: () => {} }, clock: () => Date.parse('2026-11-23T12:00:00Z'),
    onPublished: (id) => published.push(id), onPendingReview: (info) => pending.push(info),
  });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const rpc = (method, params = {}, { token, version = modern, headers = {}, id = 7 } = {}) => {
    const body = { jsonrpc: '2.0', id, method, params: version === modern ? { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': modern, 'io.modelcontextprotocol/clientCapabilities': {} } } : params };
    const h = {
      ...secureHeaders, accept: 'application/json, text/event-stream', 'mcp-protocol-version': version,
      authorization: token === '' ? undefined : `Bearer ${token ?? tokens.access_token}`, 'content-type': 'application/json',
      ...(version === modern ? { 'mcp-method': method, ...(method === 'tools/call' ? { 'mcp-name': params.name } : {}) } : {}),
      ...headers,
    };
    for (const key of Object.keys(h)) if (h[key] === undefined) delete h[key];
    return app.inject({ method: 'POST', url: PATH, headers: h, payload: body });
  };
  const call = async (name, args, opts = {}) => {
    const r = await rpc('tools/call', { name, arguments: args }, opts);
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    assert.equal(body.error, undefined, JSON.stringify(body.error));
    return { result: body.result, isError: body.result.isError, value: body.result.structuredContent };
  };
  const content = (title = '双语解读') => `# ${title}\n\n\`\`\`en\n${title} body\n\`\`\`\n\n\`\`\`zh\n${title} 正文\n\`\`\``;
  return { app, db, store, oauth, client, tokens, reader, readerTokens, published, pending, rpc, call, content };
}

test('工具注册表驱动 tools/list：七个工具、分类条目仅报告解读、scope 映射完整', async (t) => {
  const f = await fixture(t);
  const r = await f.rpc('tools/list', {});
  assert.equal(r.statusCode, 200);
  const names = r.json().result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'get_interpretation_format_spec', 'get_report', 'get_report_outline', 'get_report_status',
    'list_recent_reports', 'publish_interpretation_report', 'search_reports',
  ]);
  assert.ok(REPORT_MCP_TOOL_REGISTRY.some((entry) => entry.category === 'interpretation'));
  assert.ok(REPORT_MCP_TOOL_REGISTRY.every((entry) => entry.category === 'interpretation' || entry.category === null));
  for (const tool of REPORT_MCP_TOOLS) assert.equal(typeof REPORT_MCP_TOOL_SCOPES[tool.name], 'string', tool.name);
  // 规范两版握手均可列出工具
  const legacyList = await f.rpc('tools/list', {}, { version: legacy });
  assert.equal(legacyList.statusCode, 200);
});

test('格式规约工具：返回部署版本、digest、全文与机器要点；只读 scope 可用', async (t) => {
  const f = await fixture(t);
  const { value } = await f.call('get_interpretation_format_spec', {}, { token: f.readerTokens.access_token });
  assert.equal(value.category, 'interpretation');
  assert.equal(value.digest, REPORT_FORMAT_SPEC_DIGEST);
  assert.ok(value.spec_markdown.includes('成对且紧邻'));
  assert.ok(Array.isArray(value.machine_rules.checklist));
});

test('发布：干净内容直发并触发订阅通知与 format_check；只读凭证 403 insufficient_scope', async (t) => {
  const f = await fixture(t);
  const { value } = await f.call('publish_interpretation_report', { content: f.content('直发稿'), tags: ['云原生'] });
  assert.equal(value.status, 'created');
  assert.equal(value.published, true);
  assert.equal(value.report_id > 0, true);
  assert.equal(value.version.seq, 1);
  assert.match(value.url, /^https:\/\/reports\.test\/r\//);
  assert.deepEqual(value.format_check, { en_fences: 1, zh_fences: 1, pairs: 1, unpaired: 0, strictly_alternating: true });
  assert.deepEqual(Object.keys(value.scan_summary).sort(), ['block', 'hit_lines', 'mask', 'total', 'truncated', 'warn']);
  assert.ok(!JSON.stringify(value).includes('ruleName'), '回执不含内部规则名');
  assert.deepEqual(f.published, [value.report_id]);
  assert.equal(f.store.getReport(value.report_id).status, 'published');
  // 只读凭证不能发布：路由层 403 insufficient_scope 并带所需 scope 的挑战头
  const denied = await f.rpc('tools/call', { name: 'publish_interpretation_report', arguments: { content: f.content('越权稿') } }, { token: f.readerTokens.access_token });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().error.message, 'Required business permission is missing');
  assert.match(String(denied.headers['www-authenticate']), /scope="reports:publish"/);
});

test('发布：内联 data 图片被拒绝，返回 inline_image_not_allowed 且零草稿零通知', async (t) => {
  const f = await fixture(t);
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const before = f.db.get('SELECT COUNT(*) AS n FROM drafts').n;
  const r = await f.call('publish_interpretation_report', { content: `${f.content('含图稿')}\n\n![图](${png})` });
  assert.equal(r.isError, true);
  assert.equal(r.value.ok, false);
  assert.equal(r.value.error.code, 'inline_image_not_allowed');
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM drafts').n, before);
  assert.equal(f.pending.length, 0);
  assert.equal(f.published.length, 0);
});

test('发布四分支：关自动上架→manual-only、显式 draft→manual-only、命中阻断→needs-review；待审通知不含正文', async (t) => {
  const f = await fixture(t);
  // 关闭自动上架 → 全部待审
  f.store.setReportMcpAutoPublish(false, 'admin');
  const manual = await f.call('publish_interpretation_report', { content: f.content('关开关稿') });
  assert.equal(manual.value.status, 'pending_review');
  assert.equal(manual.value.published, false);
  assert.equal(manual.value.mcp_reason, 'manual-only');
  assert.match(manual.value.review_url, /^https:\/\/reports\.test\/admin\/drafts\//);
  const pendingReceipt = f.pending.at(-1).receipt;
  assert.equal(pendingReceipt.title, '关开关稿');
  assert.ok(!JSON.stringify(pendingReceipt).includes('正文'), '待审通知不含正文');
  // 开关打开，但显式 draft=true
  f.store.setReportMcpAutoPublish(true, 'admin');
  const explicit = await f.call('publish_interpretation_report', { content: f.content('显式待审稿'), draft: true });
  assert.equal(explicit.value.status, 'pending_review');
  assert.equal(explicit.value.mcp_reason, 'manual-only');
  // 敏感扫描命中阻断 → needs-review
  const blockedContent = `${f.content('命中稿')}\n\n密码：Hunter2Secret99`;
  const blocked = await f.call('publish_interpretation_report', { content: blockedContent });
  assert.equal(blocked.value.status, 'pending_review');
  assert.equal(blocked.value.mcp_reason, 'needs-review');
  assert.ok(blocked.value.scan_summary.block >= 1);
  assert.ok(!JSON.stringify(blocked.value).includes('Hunter2Secret99'), '回执不泄露命中原文');
  assert.equal(f.store.getReportBySlug('hit')?.status, undefined, '阻断内容不直发');
});

test('幂等：同客户端同内容待审重试返回原稿；不同客户端各自独立', async (t) => {
  const f = await fixture(t);
  f.store.setReportMcpAutoPublish(false, 'admin');
  const first = await f.call('publish_interpretation_report', { content: f.content('幂等稿') });
  const retry = await f.call('publish_interpretation_report', { content: f.content('幂等稿') });
  assert.equal(retry.value.status, 'duplicate_pending');
  assert.equal(retry.value.draft_id, first.value.draft_id);
  assert.equal(retry.value.duplicate, true);
  // 另一客户端（新授权）同内容 → 新草稿
  const other = register(f.oauth);
  const otherTokens = tokenFor(f.oauth, other, ['reports:publish', 'reports:read']);
  const otherResult = await f.call('publish_interpretation_report', { content: f.content('幂等稿') }, { token: otherTokens.access_token });
  assert.equal(otherResult.value.status, 'pending_review');
  assert.notEqual(otherResult.value.draft_id, first.value.draft_id);
});

test('目标校验先于写操作：技术研究/私密报告的 slug 一律 409 且零元数据回显；未传 slug 不按 sourceKey 归并', async (t) => {
  const f = await fixture(t);
  const research = f.store.createDraft({ sourceName: 'research.md', raw: '# 技术研究\n\n内容', origin: 'web', actor: 'admin', overrides: { title: '技术研究', category: 'research' } });
  const researchReport = f.store.commitDraft(research.id, { publish: true }, 'admin').report;
  const priv = f.store.createDraft({ sourceName: 'private.md', raw: '# 私密解读\n\n内容', origin: 'web', actor: 'admin', overrides: { title: '私密解读', category: 'interpretation', visibility: 'private' } });
  const privReport = f.store.commitDraft(priv.id, { publish: true }, 'admin').report;
  const draftsBefore = f.store.listDrafts().length;
  for (const slug of [researchReport.slug, privReport.slug]) {
    const r = await f.rpc('tools/call', { name: 'publish_interpretation_report', arguments: { content: f.content('覆盖尝试'), slug } });
    assert.equal(r.statusCode, 200);
    const body = r.json().result;
    assert.equal(body.isError, true);
    assert.equal(body.structuredContent.error.code, 'target_not_allowed');
    assert.ok(!JSON.stringify(body.structuredContent).includes('技术研究'), '错误不含目标元数据');
  }
  assert.equal(f.store.listDrafts().length, draftsBefore, '校验失败不产生草稿');
  // 未传 slug：两份不同内容（同默认文件名）各自新建，不因 sourceKey 归并为版本
  const a = await f.call('publish_interpretation_report', { content: f.content('甲') });
  const b = await f.call('publish_interpretation_report', { content: f.content('乙') });
  assert.notEqual(a.value.report_id, b.value.report_id);
  assert.equal(a.value.version.seq, 1);
  assert.equal(b.value.version.seq, 1);
});

test('按 slug 更新既有报告解读为新版本；状态查询：公开已上架可见、未上架/私密 404、草稿限本人', async (t) => {
  const f = await fixture(t);
  const first = await f.call('publish_interpretation_report', { content: f.content('更新稿') });
  const slug = first.value.slug;
  const second = await f.call('publish_interpretation_report', { content: `${f.content('更新稿')}\n\n补充段落。`, slug });
  assert.equal(second.value.report_id, first.value.report_id);
  assert.equal(second.value.status, 'updated');
  assert.equal(second.value.version.seq, 2);
  // 状态查询（公开已上架）；整数 report_id 与 slug 均可
  const status = await f.call('get_report_status', { report: slug });
  assert.equal(status.value.report_id, first.value.report_id);
  assert.equal(status.value.status, 'published');
  assert.equal(status.value.current_version.seq, 2);
  const byId = await f.call('get_report_status', { report: first.value.report_id });
  assert.equal(byId.value.slug, slug, '整型 report_id 直接可用（与发布回执字段一致）');
  // 未上架与私密统一 404
  const draftPrivate = f.store.createDraft({ sourceName: 'p2.md', raw: '# 私密二', origin: 'web', actor: 'admin', overrides: { title: '私密二', category: 'interpretation', visibility: 'private' } });
  f.store.commitDraft(draftPrivate.id, { publish: true }, 'admin');
  const draftUnpub = f.store.createDraft({ sourceName: 'p3.md', raw: '# 未上架稿', origin: 'web', actor: 'admin', overrides: { title: '未上架稿', category: 'interpretation' } });
  f.store.commitDraft(draftUnpub.id, { publish: false }, 'admin');
  for (const q of ['私密二', '未上架稿']) {
    const r = await f.call('get_report_status', { report: q });
    assert.equal(r.isError, true);
    assert.equal(r.value.error.code, 'not_found');
  }
  // 待审草稿仅本人可见；他人 draft_id 404
  f.store.setReportMcpAutoPublish(false, 'admin');
  const mine = await f.call('publish_interpretation_report', { content: f.content('待审状态稿') });
  const mineStatus = await f.call('get_report_status', { draft_id: mine.value.draft_id });
  assert.equal(mineStatus.value.draft.state, 'pending_review');
  assert.equal(mineStatus.value.draft.mcp_reason, 'manual-only');
  assert.match(mineStatus.value.draft.review_url, /^https:\/\/reports\.test\/admin\/drafts\//, '具备发布权限时返回后台审核链接');
  const other = register(f.oauth);
  const otherTokens = tokenFor(f.oauth, other, ['reports:publish', 'reports:read']);
  const foreign = await f.call('get_report_status', { draft_id: mine.value.draft_id }, { token: otherTokens.access_token });
  assert.equal(foreign.isError, true);
  assert.equal(foreign.value.error.code, 'not_found');
  // 纯只读客户端：即使（越权构造的）归属草稿可见，也不返回后台审核链接
  const owned = f.store.createDraft({
    sourceName: 'reader.md', raw: f.content('只读客户端的草稿'), origin: 'mcp', actor: f.reader.client_id,
    overrides: { category: 'interpretation', target: 'new' }, mcp: { clientId: f.reader.client_id, reason: 'manual-only' },
  });
  const readStatus = await f.call('get_report_status', { draft_id: owned.id }, { token: f.readerTokens.access_token });
  assert.equal(readStatus.value.draft.state, 'pending_review');
  assert.equal(readStatus.value.draft.review_url, undefined, '只读凭证不返回后台审核链接');
});

test('终态追踪：审核发布后 draft_id 查 published 归属，丢弃后查 discarded；报告状态回显本人待审草稿', async (t) => {
  const f = await fixture(t);
  f.store.setReportMcpAutoPublish(false, 'admin');
  const pendingReceipt = await f.call('publish_interpretation_report', { content: f.content('终态稿') });
  const draftId = pendingReceipt.value.draft_id;
  // 管理员发布
  const committed = f.store.commitDraft(draftId, { publish: true }, 'admin');
  const published = await f.call('get_report_status', { draft_id: draftId });
  assert.equal(published.value.draft.state, 'published');
  assert.equal(published.value.draft.report_id, committed.report.id);
  assert.equal(published.value.draft.slug, committed.report.slug);
  assert.equal(published.value.draft.url, `https://reports.test/r/${committed.report.slug}`, '终态 published 附直达 URL');
  // 本人待审草稿在报告状态中回显
  const again = await f.call('publish_interpretation_report', { content: `${f.content('终态稿')}\n\n第二版。`, slug: committed.report.slug });
  assert.equal(again.value.status, 'pending_review');
  const reportStatus = await f.call('get_report_status', { report: committed.report.slug });
  assert.equal(reportStatus.value.pending_draft.draft_id, again.value.draft_id);
  // 管理员丢弃
  f.store.deleteDraft(again.value.draft_id, 'admin');
  const discarded = await f.call('get_report_status', { draft_id: again.value.draft_id });
  assert.equal(discarded.value.draft.state, 'discarded');
});

test('认证与挑战：缺凭证/错前缀 401 带报告资源挑战头；简报令牌被拒', async (t) => {
  const f = await fixture(t);
  const none = await f.rpc('tools/list', {}, { token: '', headers: { authorization: undefined } });
  assert.equal(none.statusCode, 401);
  const challengeHeader = none.headers['www-authenticate'];
  assert.ok(challengeHeader.includes('resource_metadata="https://reports.test/.well-known/oauth-protected-resource/mcp/reports"'));
  assert.ok(challengeHeader.includes('reports:publish reports:read reports:private:read offline_access'), challengeHeader);
  const briefingToken = `${'bsa_'}${'x'.repeat(43)}`;
  const wrong = await f.rpc('tools/list', {}, { token: briefingToken });
  assert.equal(wrong.statusCode, 401);
  assert.ok(String(wrong.headers['www-authenticate']).includes('invalid_token'));
});
