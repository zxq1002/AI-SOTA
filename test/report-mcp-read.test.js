import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';
import { createReportOAuth } from '../src/services/report-oauth.js';
import { registerReportMcp } from '../src/routes/report-mcp.js';

const PATH = '/mcp/reports';
const RESOURCE = 'https://reports.test/mcp/reports';
const modern = '2026-07-28';
const legacy = '2025-11-25';
const NOW = Date.parse('2026-12-23T12:00:00Z');
const verifier = 'v'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const redirectUri = 'https://chatgpt.com/connector/oauth/test-connector';
const secureHeaders = { host: 'reports.test', 'x-forwarded-proto': 'https' };
const PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64')}`;
const day = 86400000;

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
  let now = NOW;
  const clock = () => now;
  const db = openDb(':memory:');
  const store = createStore(db);
  const oauth = createReportOAuth(db, { store, publicUrl: 'https://reports.test', clock });
  const client = register(oauth);
  const tokens = tokenFor(oauth, client, ['reports:publish', 'reports:read']);
  const reader = register(oauth);
  const readerTokens = tokenFor(oauth, reader, ['reports:read']);
  const app = Fastify({ trustProxy: ['loopback'], logger: false, bodyLimit: 2 * 1024 * 1024 * 4 });
  registerReportMcp(app, {
    oauth, store, config: { publicUrl: 'https://reports.test', ...options.config },
    log: { error: () => {}, warn: () => {} }, clock,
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
  const callNoArgs = async (name, opts = {}) => {
    const r = await rpc('tools/call', { name }, opts);
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    assert.equal(body.error, undefined, JSON.stringify(body.error));
    return { result: body.result, isError: body.result.isError, value: body.result.structuredContent };
  };
  const createReport = (spec = {}) => {
    const slug = spec.slug || `report-${Math.random().toString(36).slice(2, 8)}`;
    const title = spec.title || `报告 ${slug}`;
    const content = spec.content ?? `# ${title}\n\n## 一、背景\n\n${title}正文。`;
    const draft = store.createDraft({
      sourceName: `${slug}.md`, raw: content, origin: 'web', actor: 'admin',
      overrides: {
        title, summary: spec.summary || '', category: spec.category || 'external', tags: spec.tags || '',
        visibility: spec.visibility || 'public', slug,
      },
    });
    const committed = store.commitDraft(draft.id, { publish: spec.publish !== false }, 'admin');
    if (spec.versionTime) db.run('UPDATE versions SET created_at = :t WHERE id = :id', { t: spec.versionTime, id: committed.version.id });
    if (spec.publishedTime) db.run('UPDATE reports SET published_at = :t WHERE id = :id', { t: spec.publishedTime, id: committed.report.id });
    return committed.report;
  };
  return {
    app, db, store, oauth, client, tokens, reader, readerTokens, rpc, call, callNoArgs, createReport,
    advance: (ms) => { now += ms; }, now: () => now,
  };
}

test('tools/list 暴露 7 个工具与完整 schema/注解；两版 server.instructions 含渐进检索与安全提示', async (t) => {
  const f = await fixture(t);
  for (const version of [modern, legacy]) {
    const r = await f.rpc('tools/list', {}, { version });
    assert.equal(r.statusCode, 200);
    const tools = r.json().result.tools;
    assert.equal(tools.length, 7);
    for (const name of ['search_reports', 'list_recent_reports', 'get_report_outline', 'get_report']) {
      const tool = tools.find((item) => item.name === name);
      assert.ok(tool, name);
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(typeof tool.inputSchema.properties, 'object');
      assert.equal(tool.outputSchema.type, 'object');
      assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    }
    const getReport = tools.find((item) => item.name === 'get_report');
    assert.equal(getReport.inputSchema.properties.max_chars.default, 12000);
    assert.equal(getReport.inputSchema.properties.section.maxLength, undefined);
    assert.ok(getReport.inputSchema.properties.section);
    assert.ok(getReport.outputSchema.properties.section);
    assert.ok(!tools.find((item) => item.name === 'list_recent_reports').outputSchema.properties.items.items.properties.snippet);
  }
  // 只读凭证可调用 4 个新工具，仍不能发布
  const outline = await f.call('get_report_outline', { slug: 'missing' }, { token: f.readerTokens.access_token });
  assert.equal(outline.isError, true);
  assert.equal(outline.value.error.code, 'not_found');
  const denied = await f.rpc('tools/call', { name: 'publish_interpretation_report', arguments: { content: '# T\n\n内容' } }, { token: f.readerTokens.access_token });
  assert.equal(denied.statusCode, 403);
  assert.match(String(denied.headers['www-authenticate']), /scope="reports:publish"/);
  // 握手 instructions（旧版 initialize / 新版 server/discover）
  const init = await f.rpc('initialize', { protocolVersion: legacy, capabilities: {}, clientInfo: { name: 'c', version: '1' } }, { version: legacy });
  assert.equal(init.statusCode, 200);
  const instructions = JSON.stringify(init.json());
  for (const needle of ['search_reports', 'list_recent_reports', 'get_report_outline', 'get_report', 'AND', '5', 'untrusted', 'execute']) {
    assert.ok(instructions.toLowerCase().includes(needle.toLowerCase()), needle);
  }
  const discover = await f.rpc('server/discover', {}, { version: modern });
  assert.equal(discover.statusCode, 200);
  assert.ok(JSON.stringify(discover.json()).includes('search_reports'));
});

test('search_reports：白名单轻量字段、分页/过滤、多词 AND、片段与私密隔离', async (t) => {
  const f = await fixture(t);
  const main = f.createReport({ slug: 'alpha', title: 'Alpha 报告', summary: 'Alpha 摘要', tags: ['共识', '云原生'], category: 'external', content: '# Alpha 报告\n\n## 背景\n\nAlpha 正文 needle alpha。' });
  const second = f.createReport({ slug: 'beta', title: 'Beta 报告', tags: ['云原生'], category: 'discussion', content: '# Beta 报告\n\n## 背景\n\nBeta 正文 needle beta。' });
  f.createReport({ slug: 'gamma', title: 'Alpha Gamma', tags: ['其他'], category: 'interpretation', content: '# Alpha Gamma\n\n正文。' });
  f.createReport({ slug: 'private-alpha', title: 'Alpha 私密', visibility: 'private', content: '# Alpha 私密\n\nAlpha 正文。' });
  f.createReport({ slug: 'draft-alpha', title: 'Alpha 未上架', publish: false, content: '# Alpha 未上架\n\nAlpha 正文。' });

  const { value } = await f.call('search_reports', { query: 'Alpha', limit: 2, page: 1 }, { token: f.readerTokens.access_token });
  assert.equal(value.total, 2);
  assert.equal(value.page, 1);
  assert.equal(value.limit, 2);
  assert.equal(value.has_more, false);
  assert.deepEqual(value.items.map((item) => item.slug).sort(), ['alpha', 'gamma']);
  const item = value.items.find((entry) => entry.slug === 'alpha');
  assert.deepEqual(Object.keys(item).sort(), [
    'category', 'current_version', 'published_at', 'slug', 'snippet', 'summary', 'tags', 'title', 'updated_at', 'url', 'words',
  ]);
  assert.deepEqual(item.tags, ['共识', '云原生']);
  assert.ok(item.url.endsWith('/r/alpha'));
  assert.ok(item.snippet.includes('needle') || item.snippet.includes('Alpha'));
  assert.equal(item.content, undefined);
  assert.equal(item.id, undefined);
  assert.equal(item.source_key, undefined);
  // 分页越界不钳位回末页
  const over = await f.call('search_reports', { query: 'Alpha', limit: 1, page: 9 });
  assert.equal(over.value.page, 9);
  assert.equal(over.value.items.length, 0);
  assert.equal(over.value.has_more, false);
  const p1 = await f.call('search_reports', { query: 'Alpha', limit: 1, page: 1 });
  assert.equal(p1.value.total, 2);
  assert.equal(p1.value.has_more, true);
  const p2 = await f.call('search_reports', { query: 'Alpha', limit: 1, page: 2 });
  assert.equal(p2.value.has_more, false);
  assert.notEqual(p1.value.items[0].slug, p2.value.items[0].slug);
  // 多词 AND、分类、标签过滤
  const andResult = await f.call('search_reports', { query: 'Alpha needle' });
  assert.deepEqual(andResult.value.items.map((entry) => entry.slug), ['alpha']);
  const cat = await f.call('search_reports', { query: 'Alpha', category: 'interpretation' });
  assert.deepEqual(cat.value.items.map((entry) => entry.slug), ['gamma']);
  const tag = await f.call('search_reports', { query: 'Alpha', tag: '其他' });
  assert.deepEqual(tag.value.items.map((entry) => entry.slug), ['gamma']);
  // 参数校验
  for (const args of [
    { query: '' }, { query: 'x'.repeat(81) }, { query: 'a', category: 'not-a-category' },
    { query: 'a', limit: 21 }, { query: 'a', page: 0 }, { query: 'a', extra: 1 },
    { query: 'a', page: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const bad = await f.call('search_reports', args);
    assert.equal(bad.isError, true, JSON.stringify(args));
    assert.equal(bad.value.error.code, 'invalid_arguments');
  }
  assert.ok(main.id && second.id);
});

test('list_recent_reports：可省略 arguments/null/{}，SQL 时间窗口与 time_basis 排序分页准确', async (t) => {
  const f = await fixture(t);
  f.createReport({ slug: 'new-version-old-pub', versionTime: new Date(NOW - 1 * day).toISOString(), publishedTime: new Date(NOW - 100 * day).toISOString() });
  f.createReport({ slug: 'old-version-new-pub', versionTime: new Date(NOW - 40 * day).toISOString(), publishedTime: new Date(NOW - 2 * day).toISOString() });
  f.createReport({ slug: 'both-recent', versionTime: new Date(NOW - 3 * day).toISOString(), publishedTime: new Date(NOW - 3 * day).toISOString() });
  f.createReport({ slug: 'both-old', versionTime: new Date(NOW - 20 * day).toISOString(), publishedTime: new Date(NOW - 20 * day).toISOString() });
  f.createReport({ slug: 'private-recent', visibility: 'private', versionTime: new Date(NOW - 1 * day).toISOString(), publishedTime: new Date(NOW - 1 * day).toISOString() });
  f.createReport({ slug: 'draft-recent', publish: false, versionTime: new Date(NOW - 1 * day).toISOString() });

  const omitted = await f.callNoArgs('list_recent_reports', { version: modern });
  assert.equal(omitted.value.total, 2);
  assert.deepEqual(omitted.value.items.map((i) => i.slug), ['new-version-old-pub', 'both-recent']);
  for (const item of omitted.value.items) {
    assert.equal(item.snippet, undefined);
    assert.equal(item.content, undefined);
  }
  const nullArgs = await f.rpc('tools/call', { name: 'list_recent_reports', arguments: null }, { version: legacy });
  assert.equal(nullArgs.statusCode, 200, nullArgs.body);
  assert.equal(nullArgs.json().result.structuredContent.total, 2);
  const emptyArgs = await f.call('list_recent_reports', {}, { version: legacy });
  assert.equal(emptyArgs.value.total, 2);
  // time_basis=published 使用首次上架时间过滤与排序
  const published = await f.call('list_recent_reports', { time_basis: 'published', days: 14 });
  assert.equal(published.value.total, 2);
  assert.deepEqual(published.value.items.map((i) => i.slug), ['old-version-new-pub', 'both-recent']);
  // SQL 层过滤后分页 total/has_more 准确
  const paged = await f.call('list_recent_reports', { time_basis: 'published', days: 14, limit: 1, page: 1 });
  assert.equal(paged.value.total, 2);
  assert.equal(paged.value.has_more, true);
  assert.deepEqual(paged.value.items.map((i) => i.slug), ['old-version-new-pub']);
  const paged2 = await f.call('list_recent_reports', { time_basis: 'published', days: 14, limit: 1, page: 2 });
  assert.equal(paged2.value.has_more, false);
  assert.deepEqual(paged2.value.items.map((i) => i.slug), ['both-recent']);
  const beyond = await f.call('list_recent_reports', { limit: 1, page: 99 });
  assert.equal(beyond.value.page, 99);
  assert.deepEqual(beyond.value.items, []);
  for (const args of [{ days: 0 }, { days: 366 }, { time_basis: 'bad' }, { limit: 0 }, { limit: 21 }, { page: 0 }, { days: 1.5 }, { x: 1 }]) {
    const bad = await f.call('list_recent_reports', args);
    assert.equal(bad.isError, true, JSON.stringify(args));
    assert.equal(bad.value.error.code, 'invalid_arguments');
  }
});

test('get_report_outline：白名单元数据、toc、同组公开关联与 not_found 隔离', async (t) => {
  const f = await fixture(t);
  const main = f.createReport({ slug: 'main', title: '主报告', tags: '共识,云原生', summary: '摘要' });
  const related = f.createReport({ slug: 'related', title: '关联报告', category: 'discussion' });
  const hidden = f.createReport({ slug: 'hidden', title: '私密关联', visibility: 'private' });
  const unpublished = f.createReport({ slug: 'unpub', title: '下架关联', publish: false });
  const gid = f.store.saveGroup({ title: '专题分组' }, 'admin');
  for (const row of [main, related, hidden, unpublished]) f.store.setReportGroup(row.id, gid, null, 'admin');
  const version = f.store.getVersionById(main.current_version_id);

  const { value, isError } = await f.call('get_report_outline', { slug: 'main' }, { token: f.readerTokens.access_token });
  assert.equal(isError, false);
  assert.deepEqual(Object.keys(value).sort(), [
    'category', 'current_version', 'group', 'published_at', 'related_reports', 'slug', 'summary',
    'tags', 'title', 'toc', 'updated_at', 'url', 'words',
  ]);
  assert.deepEqual(value.toc, JSON.parse(version.toc));
  assert.deepEqual(value.tags, ['共识', '云原生']);
  assert.equal(value.group.slug, gid ? f.store.getGroup(gid).slug : '');
  assert.match(value.group.url, /^https:\/\/reports\.test\/g\//);
  assert.equal(value.current_version.seq, 1);
  assert.equal(value.current_version.updated_at, version.created_at);
  assert.deepEqual(value.related_reports.map((r) => r.slug), ['related']);
  assert.deepEqual(Object.keys(value.related_reports[0]).sort(), ['category', 'published_at', 'slug', 'title', 'updated_at', 'url']);
  assert.ok(!JSON.stringify(value).includes('hidden'));
  assert.ok(!JSON.stringify(value).includes('unpub'));
  assert.equal(value.content, undefined);
  assert.equal(value.id, undefined);
  // 只读凭证可读；非公开/未上架/不存在/非规范 slug 统一 not_found
  for (const slug of ['hidden', 'unpub', 'missing', '???', ' main ']) {
    const r = await f.call('get_report_outline', { slug });
    if (slug === ' main ') { assert.equal(r.isError, false); continue; }
    assert.equal(r.isError, true, slug);
    assert.equal(r.value.error.code, 'not_found');
  }
  const bad = await f.call('get_report_outline', { slug: 'main', extra: true });
  assert.equal(bad.value.error.code, 'invalid_arguments');
});

const RICH_DOC = `# 丰富报告

## 一、背景

背景正文。

## 二、结论

结论总述。

### 2.1 子节

子节内容。

#### 2.1.1 更深

深层内容。

> ## 嵌套标题
>
> 引用内正文。
>
> ### 嵌套子节
>
> 子节正文。

引用块外正文。

## Key Findings

关键发现正文。

#### Key Findings

目录外同名深层标题。

## Duplicate Section

第一份重复。

## Duplicate Section

第二份重复。

## 四、代码

\`\`\`js
# 不是标题
\`\`\`

## 五、附录 A

附录正文。

### 更新历史

隐藏历史子节内容。

### 保留子节

保留子节内容。

## 附录 C：更新历史

隐藏历史章节内容。
`;

test('get_report：章节锚点/唯一标题/歧义/嵌套容器/子标题/代码/隐藏历史与版本校验', async (t) => {
  const f = await fixture(t);
  const repo = f.createReport({ slug: 'rich', title: '丰富报告', content: RICH_DOC, tags: ['t'] });
  const outline = await f.call('get_report_outline', { slug: 'rich' });
  const toc = outline.value.toc;
  const byText = (text) => toc.find((entry) => entry.text === text);
  assert.ok(byText('一、背景'));
  assert.ok(byText('2.1 子节'));
  assert.ok(byText('嵌套标题'));
  assert.ok(byText('嵌套子节'));
  assert.ok(!toc.some((entry) => entry.text === '不是标题'));
  assert.ok(!toc.some((entry) => entry.text === '更新历史'));
  assert.equal(toc.filter((entry) => entry.text === 'Duplicate Section').length, 2);

  // 锚点精确读取 + 包含所有下级子标题（含未进目录的 h4）
  const sec = await f.call('get_report', { slug: 'rich', section: byText('二、结论').id }, { token: f.readerTokens.access_token });
  assert.equal(sec.isError, false);
  assert.deepEqual(sec.value.section, { id: byText('二、结论').id, title: '二、结论' });
  assert.equal(sec.value.section_url, `https://reports.test/r/rich#${encodeURIComponent(byText('二、结论').id)}`);
  assert.ok(sec.value.content.includes('结论总述'));
  assert.ok(sec.value.content.includes('2.1 子节'));
  assert.ok(sec.value.content.includes('深层内容'));
  assert.ok(!sec.value.content.includes('Key Findings'));

  // 唯一标题匹配（目录外 h4 同名不影响）
  const key = await f.call('get_report', { slug: 'rich', section: 'Key Findings' });
  assert.equal(key.isError, false);
  assert.equal(key.value.section.id, 'key-findings');
  assert.ok(key.value.content.includes('关键发现正文'));
  assert.ok(key.value.content.includes('目录外同名深层标题'));
  // 同名标题返回 ambiguous_section + candidates
  const amb = await f.call('get_report', { slug: 'rich', section: 'Duplicate Section' });
  assert.equal(amb.isError, true);
  assert.equal(amb.value.error.code, 'ambiguous_section');
  assert.equal(amb.value.error.candidates.length, 2);
  assert.ok(amb.value.error.candidates.every((c) => c.id && c.title === 'Duplicate Section' && c.level === 1));
  // 精确锚点仍可确定唯一
  const dup2 = await f.call('get_report', { slug: 'rich', section: amb.value.error.candidates[1].id });
  assert.equal(dup2.isError, false);
  assert.ok(dup2.value.content.includes('第二份重复'));
  assert.ok(!dup2.value.content.includes('第一份重复'));
  // 嵌套标题读取不越过引用块
  const nested = await f.call('get_report', { slug: 'rich', section: byText('嵌套标题').id });
  assert.equal(nested.isError, false);
  assert.ok(nested.value.content.includes('引用内正文'));
  assert.ok(nested.value.content.includes('嵌套子节'));
  assert.ok(!nested.value.content.includes('引用块外正文'));
  const nestedChild = await f.call('get_report', { slug: 'rich', section: '嵌套子节' });
  assert.equal(nestedChild.isError, false);
  assert.ok(nestedChild.value.content.includes('子节正文'));
  assert.ok(!nestedChild.value.content.includes('引用块外正文'));
  // 代码块 # 注释不是标题
  const code = await f.call('get_report', { slug: 'rich', section: byText('四、代码').id });
  assert.ok(code.value.content.includes('# 不是标题'));
  const codeSec = await f.call('get_report', { slug: 'rich', section: '不是标题' });
  assert.equal(codeSec.isError, true);
  assert.equal(codeSec.value.error.code, 'section_not_found');
  // 隐藏历史章节不可读且不被父章节带出；保留子节仍可读
  const hiddenSection = await f.call('get_report', { slug: 'rich', section: '附录 C：更新历史' });
  assert.equal(hiddenSection.isError, true);
  assert.equal(hiddenSection.value.error.code, 'section_not_found');
  const appendix = await f.call('get_report', { slug: 'rich', section: byText('五、附录 A').id });
  assert.ok(appendix.value.content.includes('附录正文'));
  assert.ok(appendix.value.content.includes('保留子节内容'));
  assert.ok(!appendix.value.content.includes('隐藏历史子节内容'));
  const full = await f.call('get_report', { slug: 'rich' });
  assert.ok(!full.value.content.includes('隐藏历史章节内容'));
  assert.ok(full.value.content.includes('保留子节内容'));
  // 版本一致性：版本变化返回 version_changed + 当前版本并提示重新 outline
  const okVersion = await f.call('get_report', { slug: 'rich', expected_version: 1 });
  assert.equal(okVersion.isError, false);
  const d2 = f.store.createDraft({
    sourceName: 'rich.md', raw: `${RICH_DOC}\n\n补充。`, origin: 'web', actor: 'admin',
    overrides: { title: '丰富报告', category: 'external', tags: ['t'], target: repo.id },
  });
  f.store.commitDraft(d2.id, { publish: true }, 'admin');
  const changed = await f.call('get_report', { slug: 'rich', expected_version: 1 });
  assert.equal(changed.isError, true);
  assert.equal(changed.value.error.code, 'version_changed');
  assert.equal(changed.value.error.current_version.seq, 2);
  const currentRow = f.store.getReportBySlug('rich');
  assert.equal(changed.value.error.current_version.updated_at, f.store.getVersionById(currentRow.current_version_id).created_at);
  const fresh = await f.call('get_report', { slug: 'rich', expected_version: 2 });
  assert.equal(fresh.isError, false);
  // 非公开/未上架/不存在统一 not_found
  const priv = f.createReport({ slug: 'secret', visibility: 'private' });
  const unpub = f.createReport({ slug: 'draftx', publish: false });
  assert.ok(priv.id && unpub.id);
  for (const slug of ['secret', 'draftx', 'nope', '???']) {
    for (const args of [{ slug }, { slug, expected_version: 99, section: 'x' }]) {
      const r = await f.call('get_report', args);
      assert.equal(r.isError, true);
      assert.equal(r.value.error.code, 'not_found');
    }
  }
});

test('get_report：后台改名后按持久化目录校准章节索引，目录逐项可回读', async (t) => {
  const f = await fixture(t);
  f.createReport({ slug: 'renamed', title: 'A', content: '# A\n\n# B\n\n## C\n\nC 正文。\n\n### D\n\nD 正文。\n' });
  const row = f.store.getReportBySlug('renamed');
  const versionBefore = f.store.getVersionById(row.current_version_id);
  const storedToc = JSON.parse(versionBefore.toc);
  assert.deepEqual(storedToc.map((entry) => entry.text), ['C', 'D']);
  f.store.updateReport(row.id, { title: 'X' }, 'admin');
  const after = f.store.getReportBySlug('renamed');
  assert.equal(after.title, 'X');
  assert.equal(f.store.getVersionById(after.current_version_id).toc, versionBefore.toc, '后台改名不改写版本 toc');
  const outline = await f.call('get_report_outline', { slug: 'renamed' }, { token: f.readerTokens.access_token });
  assert.equal(outline.isError, false);
  assert.deepEqual(outline.value.toc, storedToc);
  for (const entry of outline.value.toc) {
    const sec = await f.call('get_report', {
      slug: 'renamed', section: entry.id, expected_version: outline.value.current_version.seq,
    }, { token: f.readerTokens.access_token });
    assert.equal(sec.isError, false, entry.id);
    assert.equal(sec.value.section.id, entry.id);
    assert.ok(sec.value.content.includes(entry.text));
  }
  const byTitle = await f.call('get_report', { slug: 'renamed', section: 'D', expected_version: 1 });
  assert.equal(byTitle.isError, false);
  assert.ok(byTitle.value.content.includes('D 正文'));
  const full = await f.call('get_report', { slug: 'renamed' });
  assert.ok(!full.value.content.includes('# A'));
  assert.ok(full.value.content.includes('# B'));
});

test('get_report：单独 CR 与混合换行正文统一行坐标并隐藏历史', async (t) => {
  const f = await fixture(t);
  f.createReport({ slug: 'cr', title: 'CR 报告', content: '# CR 报告\r\r## 正文\r\r可见内容\r\r## 更新历史\r\r隐藏内容' });
  const full = await f.call('get_report', { slug: 'cr' });
  assert.equal(full.isError, false);
  assert.ok(full.value.content.includes('可见内容'));
  assert.ok(!full.value.content.includes('隐藏内容'));
  const sec = await f.call('get_report', { slug: 'cr', section: '正文' });
  assert.equal(sec.isError, false);
  assert.ok(sec.value.content.includes('可见内容'));
  assert.ok(!sec.value.content.includes('隐藏内容'));
});

test('get_report：单独 CR 的 front matter 不激活 history: keep，目录与渲染 1:1 一致且隐藏历史不可读出', async (t) => {
  const f = await fixture(t);
  const content = '---\rhistory: keep\r---\r\r## 正文\r\r可见内容\r\r## 更新历史\r\r隐藏内容';
  const created = f.createReport({ slug: 'cr-front', title: 'CR Front 报告', content });
  const version = f.store.getVersionById(created.current_version_id);
  assert.deepEqual(JSON.parse(version.toc).map((entry) => entry.text), ['history: keep', '正文']);
  const outline = await f.call('get_report_outline', { slug: 'cr-front' });
  assert.equal(outline.isError, false);
  assert.deepEqual(outline.value.toc, JSON.parse(version.toc));
  assert.match(outline.value.title, /CR Front/);
  const full = await f.call('get_report', { slug: 'cr-front', expected_version: 1 });
  assert.equal(full.isError, false);
  assert.ok(full.value.content.includes('可见内容'));
  assert.ok(!full.value.content.includes('隐藏内容'));
  const bodyEntry = outline.value.toc.find((entry) => entry.text === '正文');
  assert.ok(bodyEntry);
  const sec = await f.call('get_report', { slug: 'cr-front', section: bodyEntry.id, expected_version: 1 });
  assert.equal(sec.isError, false);
  assert.equal(sec.value.section.id, bodyEntry.id);
  assert.ok(sec.value.content.includes('可见内容'));
  assert.ok(!sec.value.content.includes('隐藏内容'));
  const hidden = await f.call('get_report', { slug: 'cr-front', section: '更新历史' });
  assert.equal(hidden.isError, true);
  assert.equal(hidden.value.error.code, 'section_not_found');
});

test('get_report：单独 CR 文首水平线之间的正文与章节锚点保留可回读', async (t) => {
  const f = await fixture(t);
  const content = '---\r\r## 第一节\r\r正文甲\r\r---\r\r## 第二节\r\r正文乙';
  f.createReport({ slug: 'cr-hr', title: 'CR 水平线报告', content });
  const outline = await f.call('get_report_outline', { slug: 'cr-hr' });
  assert.equal(outline.isError, false);
  assert.deepEqual(outline.value.toc.map((entry) => entry.text), ['第一节', '第二节']);
  const full = await f.call('get_report', { slug: 'cr-hr', expected_version: 1 });
  assert.equal(full.isError, false);
  assert.ok(full.value.content.includes('正文甲'));
  assert.ok(full.value.content.includes('正文乙'));
  for (const entry of outline.value.toc) {
    const sec = await f.call('get_report', { slug: 'cr-hr', section: entry.id, expected_version: 1 });
    assert.equal(sec.isError, false, entry.id);
    assert.equal(sec.value.section.id, entry.id);
  }
  const first = await f.call('get_report', { slug: 'cr-hr', section: '第一节', expected_version: 1 });
  const second = await f.call('get_report', { slug: 'cr-hr', section: '第二节', expected_version: 1 });
  assert.ok(first.value.content.includes('正文甲'));
  assert.ok(second.value.content.includes('正文乙'));
});

test('get_report：单独 CR 文首区块中的内联图仍触发紧急禁图', async (t) => {
  const f = await fixture(t);
  const content = `---\r![x](${PNG})\r---\r\n# 标题\n\n正文`;
  f.createReport({ slug: 'cr-image', title: 'CR 图片报告', content });
  f.store.disableInlineImages('admin');
  const blocked = await f.call('get_report', { slug: 'cr-image' });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.value.error.code, 'inline_images_disabled');
  assert.equal(blocked.value.content, undefined);
});

test('get_report：Base64 内联图占位替换、跨章节引用、紧急禁图整篇拒绝', async (t) => {
  const f = await fixture(t);
  const content = `# 图文

## 图片节

![示意图](${PNG})

![引用图][ref]

<img src="${PNG}" alt="网页图">

<img src="${PNG}">

## 代码示例

\`\`\`md
示例 ${PNG}
\`\`\`

## 文末

[ref]: ${PNG}
`;
  const repo = f.createReport({ slug: 'images', title: '图文', content });
  const full = await f.call('get_report', { slug: 'images' }, { token: f.readerTokens.access_token });
  assert.equal(full.isError, false);
  assert.ok(full.value.content.includes('[内联图片: 示意图]'));
  assert.ok(full.value.content.includes('[内联图片: 引用图]'));
  assert.ok(full.value.content.includes('[内联图片: 网页图]'));
  assert.ok(full.value.content.includes('[内联图片]'));
  assert.ok(full.value.content.includes(`示例 ${PNG}`), '代码围栏示例保留');
  assert.ok(!full.value.content.includes('[ref]:'));
  const outsideCode = full.value.content.replace(/```[\s\S]*?```/g, '');
  assert.ok(!outsideCode.includes(';base64,'), '代码围栏之外的 base64 全部替换');
  // 按节读取：引用定义在节外仍能替换
  const sec = await f.call('get_report', { slug: 'images', section: '图片节' });
  assert.equal(sec.isError, false);
  assert.ok(sec.value.content.includes('[内联图片: 引用图]'));
  assert.ok(!sec.value.content.includes(';base64,'));
  // 紧急禁图关闭时整篇拒绝，即使读取无图章节
  f.store.disableInlineImages('admin');
  const blocked = await f.call('get_report', { slug: 'images', section: '文末' });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.value.error.code, 'inline_images_disabled');
  assert.equal(blocked.value.content, undefined);
  const plain = f.createReport({ slug: 'plain', title: '纯文', content: '# 纯文\n\n## 节\n\n纯文字。' });
  assert.ok(plain.id);
  const ok = await f.call('get_report', { slug: 'plain', section: '节' });
  assert.equal(ok.isError, false);
  assert.ok(ok.value.content.includes('纯文字'));
});

test('get_report：深缩进列表章节图片按整篇上下文占位替换，代码示例保留', async (t) => {
  const f = await fixture(t);
  const listContent = [
    '# 列表图文',
    '',
    '100. 引言',
    '',
    '     ## 图片节',
    '',
    `     ![示意图](${PNG})`,
    '',
    '     ![引用图][ref]',
    '',
    '     ```md',
    `     ![代码示例](${PNG})`,
    '     ```',
    '',
    `[ref]: ${PNG}`,
  ].join('\n');
  f.createReport({ slug: 'list-images', title: '列表图文', content: listContent });
  const outline = await f.call('get_report_outline', { slug: 'list-images' }, { token: f.readerTokens.access_token });
  const entry = outline.value.toc.find((item) => item.text === '图片节');
  assert.ok(entry, JSON.stringify(outline.value.toc));
  const sec = await f.call('get_report', { slug: 'list-images', section: entry.id }, { token: f.readerTokens.access_token });
  assert.equal(sec.isError, false);
  assert.equal(sec.value.section.id, entry.id);
  assert.ok(sec.value.content.includes('[内联图片: 示意图]'));
  assert.ok(sec.value.content.includes('[内联图片: 引用图]'));
  assert.ok(sec.value.content.includes(`![代码示例](${PNG})`), '代码示例保留');
  const outside = sec.value.content.replace(/```[\s\S]*?```/g, '');
  assert.ok(!outside.includes(';base64,'), '深缩进列表章节不得泄漏 base64');
});

test('get_report：Unicode 码点分页续读、max_chars 默认与硬上限、offset 边界', async (t) => {
  const f = await fixture(t);
  const unicode = `# 分页\n\n## 节\n\n😀😀😀abc𠮷𠮷汉字𠮷。`;
  f.createReport({ slug: 'unicode', title: '分页', content: unicode });
  const first = await f.call('get_report', { slug: 'unicode', section: '节', max_chars: 4 });
  assert.equal(first.isError, false);
  const full = await f.call('get_report', { slug: 'unicode', section: '节', max_chars: 50000 });
  assert.equal(first.value.total_chars, full.value.total_chars);
  assert.ok(Array.from(first.value.content).length <= 4);
  assert.equal(first.value.truncated, true);
  assert.ok(first.value.next_offset > first.value.offset);
  let assembled = first.value.content;
  let next = first.value.next_offset;
  let guard = 0;
  while (next !== null) {
    const page = await f.call('get_report', { slug: 'unicode', section: '节', offset: next, max_chars: 4 });
    assert.equal(page.value.truncated, page.value.next_offset !== null);
    if (page.value.truncated) assert.ok(page.value.next_offset > page.value.offset);
    assert.ok(Array.from(page.value.content).length <= 4);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(page.value.content), '不撕裂代理对');
    assembled += page.value.content;
    next = page.value.next_offset;
    assert.ok(++guard < 200);
  }
  assert.equal(assembled, full.value.content);
  assert.equal(first.value.total_chars, Array.from(full.value.content).length);
  const beyond = await f.call('get_report', { slug: 'unicode', section: '节', offset: full.value.total_chars + 5 });
  assert.equal(beyond.value.content, '');
  assert.equal(beyond.value.truncated, false);
  assert.equal(beyond.value.next_offset, null);
  // 默认 max_chars=12000
  const longContent = `# 长文\n\n## 节\n\n${'汉'.repeat(13000)}`;
  f.createReport({ slug: 'long', title: '长文', content: longContent });
  const long = await f.call('get_report', { slug: 'long', section: '节' });
  assert.equal(Array.from(long.value.content).length, 12000);
  assert.equal(long.value.truncated, true);
  assert.equal(long.value.next_offset, 12000);
  const big = await f.call('get_report', { slug: 'long', section: '节', max_chars: 100000 });
  assert.equal(big.value.truncated, false);
  assert.equal(Array.from(big.value.content).length, big.value.total_chars);
  // 更长的内容验证硬上限 50000
  const huge = f.createReport({ slug: 'huge', title: '巨长', content: `# 巨长\n\n## 节\n\n${'字'.repeat(55000)}` });
  assert.ok(huge.id);
  const clamped = await f.call('get_report', { slug: 'huge', section: '节', max_chars: 100000 });
  assert.equal(Array.from(clamped.value.content).length, 50000);
  assert.equal(clamped.value.truncated, true);
  assert.equal(clamped.value.next_offset, 50000);
  for (const args of [
    { slug: 'unicode', offset: -1 }, { slug: 'unicode', max_chars: 0 },
    { slug: 'unicode', expected_version: 0 }, { slug: 'unicode', section: '' },
    { slug: 'unicode', extra: 1 }, { slug: 'unicode', max_chars: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const bad = await f.call('get_report', args);
    assert.equal(bad.isError, true, JSON.stringify(args));
    assert.equal(bad.value.error.code, 'invalid_arguments');
  }
});

test('分类限流：search 20、recent 60、read 共享 60、默认控制桶 20 且窗口重置', async (t) => {
  const f = await fixture(t);
  f.createReport({ slug: 'rate', title: '限流报告' });
  // search 20/min
  for (let i = 0; i < 20; i++) {
    const r = await f.call('search_reports', { query: '限流' });
    assert.equal(r.isError, false, `search ${i}`);
  }
  const s21 = await f.rpc('tools/call', { name: 'search_reports', arguments: { query: '限流' } });
  assert.equal(s21.statusCode, 429);
  assert.match(s21.json().error.message, /rate exceeded/i);
  assert.ok(s21.headers['retry-after']);
  // 只读桶打满不影响默认桶：发布 + 状态仍可各走默认 20 次
  const pub = await f.call('publish_interpretation_report', { content: '# 新报告\n\n## 节\n\n内容' });
  assert.equal(pub.isError, false);
  for (let i = 0; i < 19; i++) {
    const r = await f.call('get_report_status', { report: 'rate' });
    assert.equal(r.isError, false, `status ${i}`);
  }
  const d21 = await f.rpc('tools/call', { name: 'get_report_status', arguments: { report: 'rate' } });
  assert.equal(d21.statusCode, 429);
  assert.ok(d21.headers['retry-after']);
  // 窗口重置
  f.advance(61000);
  const after = await f.call('search_reports', { query: '限流' });
  assert.equal(after.isError, false);
  // recent 60/min
  for (let i = 0; i < 60; i++) {
    const r = await f.call('list_recent_reports', {});
    assert.equal(r.isError, false, `recent ${i}`);
  }
  const r61 = await f.rpc('tools/call', { name: 'list_recent_reports', arguments: {} });
  assert.equal(r61.statusCode, 429);
  f.advance(61000);
  // read 共享 60/min (outline + get_report)
  for (let i = 0; i < 60; i++) {
    const name = i % 2 ? 'get_report' : 'get_report_outline';
    const args = name === 'get_report' ? { slug: 'rate' } : { slug: 'rate' };
    const r = await f.call(name, args);
    assert.equal(r.isError, false, `read ${i}`);
  }
  const read61 = await f.rpc('tools/call', { name: 'get_report_outline', arguments: { slug: 'rate' } });
  assert.equal(read61.statusCode, 429);
  f.advance(61000);
  const recovered = await f.call('get_report', { slug: 'rate' });
  assert.equal(recovered.isError, false);
});

test('控制请求与畸形已认证请求共享默认桶 20/min，窗口重置且只读桶隔离；405 与无效凭证限流不变', async (t) => {
  const f = await fixture(t);
  f.createReport({ slug: 'rate-default', title: '默认桶报告' });
  const token = f.readerTokens.access_token;
  const malformed = () => f.app.inject({
    method: 'POST', url: PATH,
    headers: {
      ...secureHeaders, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    payload: '{"jsonrpc":"2.0","id":1,"method":"tools/list"',
  });
  // 20 次已认证提前失败请求：畸形 JSON、协议校验失败、未知工具均在进入具体桶前由 sendError 补扣默认桶
  for (let i = 0; i < 20; i++) {
    let r;
    if (i % 3 === 0) {
      r = await malformed();
      assert.equal(r.statusCode, 400, `malformed ${i}`);
    } else if (i % 3 === 1) {
      r = await f.rpc('tools/list', {}, { token, headers: { 'mcp-protocol-version': '1999-01-01' } });
      assert.equal(r.statusCode, 400, `protocol ${i}`);
    } else {
      r = await f.rpc('tools/call', { name: 'no_such_tool', arguments: {} }, { token });
      assert.equal(r.statusCode, 400, `unknown tool ${i}`);
    }
  }
  // 第 21 次同类提前失败被默认桶拒绝并携带 Retry-After
  const limited = await f.rpc('tools/call', { name: 'no_such_tool', arguments: {} }, { token });
  assert.equal(limited.statusCode, 429);
  assert.match(limited.json().error.message, /rate exceeded/i);
  assert.ok(limited.headers['retry-after']);
  // 合法控制请求共享同一默认桶
  const controlLimited = await f.rpc('tools/list', {}, { token, id: 100 });
  assert.equal(controlLimited.statusCode, 429);
  assert.ok(controlLimited.headers['retry-after']);
  // 只读桶不受默认桶耗尽影响
  const readOk = await f.call('get_report', { slug: 'rate-default' }, { token });
  assert.equal(readOk.isError, false);
  // 窗口恢复：畸形请求与合法控制请求均重新可用
  f.advance(61000);
  const recoveredMalformed = await malformed();
  assert.equal(recoveredMalformed.statusCode, 400);
  const recoveredList = await f.rpc('tools/list', {}, { token, id: 101 });
  assert.equal(recoveredList.statusCode, 200);
  // 405 同样走默认桶：另一个连接/令牌验证
  const fresh = await fixture(t);
  for (let i = 0; i < 21; i++) {
    const r = await fresh.app.inject({
      method: 'GET', url: PATH,
      headers: { ...secureHeaders, authorization: `Bearer ${fresh.readerTokens.access_token}` },
    });
    if (i < 20) assert.equal(r.statusCode, 405, `get ${i}`);
    else assert.equal(r.statusCode, 429, `get ${i}`);
  }
  // 无效凭证 40/min 后 429 authentication_rate_limit
  const auth = await fixture(t);
  for (let i = 0; i < 40; i++) {
    const r = await auth.rpc('tools/list', {}, { token: 'rsa_invalid' });
    assert.equal(r.statusCode, 401, `invalid ${i}`);
  }
  const authLimited = await auth.rpc('tools/list', {}, { token: 'rsa_invalid' });
  assert.equal(authLimited.statusCode, 429);
  assert.match(authLimited.json().error.message, /Authentication request rate exceeded/);
  assert.ok(authLimited.headers['retry-after']);
});

test('同一连接并发上限 2：两个请求在途时第三个返回 429，结束后恢复', async (t) => {
  const f = await fixture(t);
  f.createReport({ slug: 'concurrency', title: '并发报告' });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let held = 0;
  let markBothHeld;
  const bothHeld = new Promise((resolve) => { markBothHeld = resolve; });
  const original = f.oauth.revalidate.bind(f.oauth);
  f.oauth.revalidate = (identity, requirements) => {
    if (held < 2) {
      held += 1;
      if (held === 2) markBothHeld();
      return gate.then(() => original(identity, requirements));
    }
    return original(identity, requirements);
  };
  const first = f.call('get_report_status', { report: 'concurrency' });
  const second = f.call('get_report_status', { report: 'concurrency' });
  await bothHeld;
  const third = await f.rpc('tools/call', { name: 'get_report_status', arguments: { report: 'concurrency' } });
  assert.equal(third.statusCode, 429);
  assert.match(third.json().error.message, /two active requests/i);
  assert.ok(third.headers['retry-after']);
  release();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.isError, false);
  assert.equal(r2.isError, false);
  const after = await f.call('get_report_status', { report: 'concurrency' });
  assert.equal(after.isError, false);
  assert.equal(held, 2);
});
