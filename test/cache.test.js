// 公开内容页缓存策略：短期公共缓存、弱 ETag、条件请求与访问控制隔离
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import {
  PUBLIC_CONTENT_MAX_AGE, PUBLIC_CONTENT_CACHE_CONTROL, PRIVATE_NO_STORE, NO_STORE,
  computeWeakEtag, matchesIfNoneMatch, sendPublicCacheable,
} from '../src/lib/http-cache.js';

const PUBLIC_CC = 'public, max-age=300, must-revalidate';
const ETAG_RE = /^W\/"[0-9a-f]{32}"$/;

// 公开 Markdown 响应 = 存储原文逐字节 + 末尾站点来源/版权声明
function expectedMarkdown(content, slug) {
  const gap = content.endsWith('\n\n') ? '' : content.endsWith('\n') ? '\n' : '\n\n';
  return `${content}${gap}---\n\n> 来源：https://reports.test/r/${encodeURIComponent(slug)}\n>\n> 版权声明：© 测试站点 版权所有。\n`;
}

function fakeReply(initial = {}) {
  const headers = new Map(Object.entries(initial).map(([k, v]) => [k.toLowerCase(), v]));
  const reply = {
    statusCode: 200,
    payload: undefined,
    header(name, value) { headers.set(name.toLowerCase(), value); return reply; },
    getHeader(name) { return headers.get(name.toLowerCase()); },
    type(value) { return reply.header('content-type', value); },
    code(status) { reply.statusCode = status; return reply; },
    send(payload) { reply.payload = payload; return reply; },
    value(name) { return headers.get(name.toLowerCase()); },
  };
  return reply;
}

function baseConfig(tmp, extra = {}) {
  return {
    siteTitle: '测试站点', siteTagline: '测试', publicUrl: 'https://reports.test',
    adminUser: 'admin', adminPassword: 'pass-for-test-1',
    sessionSecret: 'secret', secureCookies: false, maxUploadMB: 5, draftTtlDays: 14,
    dbPath: ':memory:', backupDir: join(tmp, 'backups'), dataDir: tmp, localConfigPath: join(tmp, 'none.json'),
    publicRatePerMin: 100000, searchRatePerMin: 100000, globalRatePerMin: 1000000,
    ...extra,
  };
}

async function setup(t, { extra = {}, mailer = null, assetVersion } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'report-cache-'));
  const db = openDb(':memory:');
  const app = buildApp({ config: baseConfig(tmp, extra), db, mailer, assetVersion });
  await app.ready();
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  const seedReport = (slug, body = `# ${slug}\n\n公开正文内容。\n`, opts = {}) => {
    const { title = slug, publish = true, visibility = 'public', category = 'external', summary = '', origin = 'test', raw } = opts;
    const draft = app.store.createDraft({
      sourceName: `${slug}.md`, raw: raw ?? body, origin, actor: 'test',
      overrides: { target: 'new', title, slug, category, visibility, summary },
    });
    const commit = { publish };
    if (visibility === 'private') commit.password = opts.password || 'private-pass';
    if (opts.group) commit.meta = { group: opts.group };
    return app.store.commitDraft(draft.id, commit, 'test').report;
  };
  const addVersion = (report, body, opts = {}) => {
    const draft = app.store.createDraft({
      sourceName: `${report.slug}.md`, raw: body, origin: opts.origin || 'test', actor: 'test',
      overrides: { target: String(report.id) },
    });
    app.store.commitDraft(draft.id, { publish: opts.publish !== false }, 'test');
    return app.store.getReport(report.id);
  };
  const seedBriefing = (markdown, opts = {}) => {
    const feed = opts.feed || app.briefings.createFeed({
      channel_key: opts.channel_key || 'muse', name: opts.feedName || '缓存资讯系列', publish_policy: 'manual_review',
    }, 'test');
    const receipt = app.briefings.submitAdmin({
      feed_id: feed.id, brief_date: opts.brief_date || '2026-12-19', title: opts.title || '缓存资讯',
      generated_at: opts.generated_at || '2026-12-19T09:00:00+08:00', markdown, tags: ['技术'], sources: [],
    }, 'test');
    app.briefings.adoptCandidate(receipt.briefing_id, { ...app.briefings.previewCandidate(receipt.briefing_id), publish: true }, 'test');
    return app.briefings.get(receipt.briefing_id);
  };
  const login = async () => {
    const res = await app.inject({
      method: 'POST', url: '/admin/login',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'username=admin&password=pass-for-test-1',
    });
    assert.equal(res.statusCode, 303);
    const name = extra.secureCookies ? '__Host-rs_sess' : 'rs_sess';
    const cookie = res.cookies.find((c) => c.name === name);
    assert.ok(cookie, `登录应签发 ${name}`);
    const cookies = { [name]: cookie.value };
    const page = await app.inject({ url: '/admin', cookies });
    assert.equal(page.statusCode, 200);
    const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)[1];
    const post = (url, form = {}, headers = {}) => app.inject({
      method: 'POST', url, cookies, headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      payload: new URLSearchParams({ _csrf: csrf, ...form }).toString(),
    });
    const get = (url, headers = {}) => app.inject({ url, cookies, headers });
    return { name, value: cookie.value, cookies, csrf, post, get };
  };
  const casOf = (briefingId) => {
    const b = app.briefings.get(briefingId);
    return {
      pending_revision: b.pending_revision, current_version_id: b.current_version_id || '',
      metadata_revision: b.metadata_revision, scan_config_revision: b.scan_config_revision,
    };
  };
  const updateBriefing = (briefingId, { markdown, title, summary } = {}) => {
    const current = app.briefings.get(briefingId);
    const v = current.current_version;
    const input = {
      feed_id: current.feed_id, brief_date: current.brief_date,
      title: title ?? current.title,
      generated_at: v.generated_at || '2026-12-19T09:00:00+08:00',
      markdown: markdown ?? v.markdown,
      summary: (summary ?? v.summary) || '',
      tags: v.tags || [],
      sources: v.sources || [],
    };
    app.briefings.edit(current.id, input, casOf(current.id), 'test');
    const preview = app.briefings.previewCandidate(current.id);
    app.briefings.adoptCandidate(current.id, { ...preview, publish: true }, 'test');
    return app.briefings.get(current.id);
  };
  return { tmp, db, app, seedReport, addVersion, seedBriefing, login, casOf, updateBriefing };
}

test('缓存常量与弱 ETag 契约：300 秒严格再验证、确定性及媒体类型隔离', () => {
  assert.equal(PUBLIC_CONTENT_MAX_AGE, 300);
  assert.equal(PUBLIC_CONTENT_CACHE_CONTROL, PUBLIC_CC);
  assert.equal(PRIVATE_NO_STORE, 'private, no-store');
  assert.equal(NO_STORE, 'no-store');
  const html = computeWeakEtag('text/html; charset=utf-8', '<p>同内容</p>');
  assert.match(html, ETAG_RE);
  assert.equal(computeWeakEtag('TEXT/HTML', '<p>同内容</p>'), html);
  assert.equal(computeWeakEtag('text/html', Buffer.from('<p>同内容</p>')), html);
  assert.notEqual(computeWeakEtag('text/markdown; charset=utf-8', '<p>同内容</p>'), html);
  assert.notEqual(computeWeakEtag('text/html', '<p>不同内容</p>'), html);
});

test('If-None-Match：GET/HEAD 弱比较、大小写敏感 W/、多标签、通配符与异常头降级', () => {
  const etag = computeWeakEtag('text/html', '<p>x</p>');
  const strong = etag.slice(2);
  assert.equal(matchesIfNoneMatch(etag, etag), true);
  assert.equal(matchesIfNoneMatch(strong, etag), true);
  assert.equal(matchesIfNoneMatch(`"other", ${etag}`, etag), true);
  assert.equal(matchesIfNoneMatch('*', etag), true);
  assert.equal(matchesIfNoneMatch('  *  ', etag), true, '通配符前后空白仍为单独通配符');
  assert.equal(matchesIfNoneMatch('"old", *', etag), false, '通配符混入列表整体降级');
  assert.equal(matchesIfNoneMatch(`*, ${etag}`, etag), false, '通配符与匹配标签混合降级');
  assert.equal(matchesIfNoneMatch('*, *', etag), false, '重复通配符非法降级');
  assert.equal(matchesIfNoneMatch(`not-a-tag, ${etag}`, etag), false, '非法标签与匹配标签混合整体降级');
  assert.equal(matchesIfNoneMatch(`${etag}, not-a-tag`, etag), false, '匹配标签后接非法标签整体降级');
  assert.equal(matchesIfNoneMatch(`"bad tag", ${etag}`, etag), false, 'opaque-tag 含空格非法降级');
  assert.equal(matchesIfNoneMatch(`${etag}, "unterminated`, etag), false, '未闭合引号非法降级');
  assert.equal(matchesIfNoneMatch(etag, etag, 'HEAD'), true);
  assert.equal(matchesIfNoneMatch(etag, etag, 'POST'), false);
  assert.equal(matchesIfNoneMatch(`w/${strong}`, etag), false, 'W/ 前缀区分大小写');
  assert.equal(matchesIfNoneMatch(`"${'a'.repeat(32)}"`, etag), false);
  assert.equal(matchesIfNoneMatch('', etag), false);
  assert.equal(matchesIfNoneMatch(undefined, etag), false);
  assert.equal(matchesIfNoneMatch('not-a-tag', etag), false);
  assert.equal(matchesIfNoneMatch('*'.repeat(5000), etag), false, '超长头安全降级');
  assert.equal(matchesIfNoneMatch(Array.from({ length: 33 }, (_, i) => `"x${i}"`).join(','), etag), false, '过多标签安全降级');
  assert.equal(matchesIfNoneMatch([etag, ...Array.from({ length: 32 }, (_, i) => `"x${i}"`)].join(','), etag), false, '标签超限时即使首项匹配也降级');
  const maxTags = [...Array.from({ length: 31 }, (_, i) => `"x${i}"`), etag].join(',');
  assert.equal(matchesIfNoneMatch(maxTags, etag), true);
  assert.equal(matchesIfNoneMatch([etag], etag), true);
  assert.equal(matchesIfNoneMatch(etag, 'not-an-etag'), false);
});

test('sendPublicCacheable：防降级守卫、Vary 合并与 304 空正文', () => {
  const html = '<!doctype html><title>缓存</title>';
  const req = { method: 'GET', headers: {}, admin: false, negotiated: false };
  const reply = fakeReply();
  sendPublicCacheable(reply, req, { contentType: 'text/html; charset=utf-8', body: html });
  assert.equal(reply.statusCode, 200);
  assert.equal(reply.payload, html);
  assert.equal(reply.value('cache-control'), PUBLIC_CC);
  assert.match(reply.value('etag'), ETAG_RE);
  assert.equal(reply.value('vary'), 'Cookie');
  assert.equal(reply.value('content-type'), 'text/html; charset=utf-8');

  const negotiated = fakeReply();
  sendPublicCacheable(negotiated, { ...req, negotiated: true }, { contentType: 'text/html; charset=utf-8', body: html });
  assert.equal(negotiated.value('vary'), 'Accept, Cookie');

  const existingVary = fakeReply({ Vary: 'cookie, Origin' });
  sendPublicCacheable(existingVary, { ...req, negotiated: true }, { contentType: 'text/html; charset=utf-8', body: html });
  assert.equal(existingVary.value('vary'), 'cookie, Origin, Accept');

  const etag = negotiated.value('etag');
  const notModified = fakeReply();
  sendPublicCacheable(notModified, { ...req, headers: { 'if-none-match': etag } }, { contentType: 'text/html; charset=utf-8', body: html });
  assert.equal(notModified.statusCode, 304);
  assert.equal(notModified.payload, undefined);
  assert.equal(notModified.value('cache-control'), PUBLIC_CC);
  assert.equal(notModified.value('etag'), etag);
  assert.equal(notModified.value('vary'), 'Cookie');

  for (const [label, guardReq, initial, expectedCache] of [
    ['已有 private, no-store', req, { 'Cache-Control': 'private, no-store' }, 'private, no-store'],
    ['管理员会话', { ...req, admin: true }, {}, PRIVATE_NO_STORE],
    ['管理员已有 no-store', { ...req, admin: true }, { 'Cache-Control': 'no-store' }, PRIVATE_NO_STORE],
  ]) {
    const r = fakeReply(initial);
    sendPublicCacheable(r, { ...guardReq, headers: { 'if-none-match': '*' } }, { contentType: 'text/html; charset=utf-8', body: html });
    assert.equal(r.statusCode, 200, label);
    assert.equal(r.payload, html, label);
    assert.equal(r.value('etag'), undefined, label);
    assert.equal(r.value('vary'), undefined, label);
    assert.equal(r.value('cache-control'), expectedCache, label);
  }
});

test('公开报告 HTML/Markdown：短期公共缓存、确定性 ETag、304 与内容协商隔离', async (t) => {
  const { app, seedReport } = await setup(t);
  const report = seedReport('cache-report', '# 缓存报告\n\n第一版正文。\n\n## 第一章\n\n安全内容。\n', { title: '缓存报告' });
  const url = `/r/${report.slug}`;
  const html = await app.inject(url);
  assert.equal(html.statusCode, 200);
  assert.equal(html.headers['cache-control'], PUBLIC_CC);
  assert.match(html.headers.etag, ETAG_RE);
  assert.equal(html.headers.vary, 'Accept, Cookie');
  assert.match(html.headers['content-type'], /^text\/html; charset=utf-8/);
  assert.equal(html.headers['x-content-type-options'], 'nosniff');
  assert.match(html.headers.link, /<\/r\/cache-report\/raw\.md>; rel="alternate"; type="text\/markdown"/);
  assert.match(html.headers.link, /<\/feed\.xml>; rel="alternate"; type="application\/rss\+xml"/);
  assert.match(html.headers.link, /<\/sitemap\.xml>; rel="sitemap"/);
  assert.ok(html.body.includes('id="tip-external"'), '分类提示使用确定性 ID');

  const htmlAgain = await app.inject(url);
  assert.equal(htmlAgain.headers.etag, html.headers.etag, '连续渲染 ETag 稳定');
  assert.equal(htmlAgain.body, html.body, '连续渲染响应体逐字节一致');

  const etag = html.headers.etag;
  const strong = etag.slice(2);
  for (const value of [etag, strong, `"other", ${etag}`, '*']) {
    const res = await app.inject({ url, headers: { 'if-none-match': value } });
    assert.equal(res.statusCode, 304, value);
    assert.equal(res.body, '', value);
    assert.match(res.headers['content-type'], /^text\/html; charset=utf-8/, value);
    assert.equal(res.headers['cache-control'], PUBLIC_CC, value);
    assert.equal(res.headers.etag, etag, value);
    assert.equal(res.headers.vary, 'Accept, Cookie', value);
    assert.match(res.headers.link, /<\/r\/cache-report\/raw\.md>; rel="alternate"; type="text\/markdown"/, value);
  }
  const head = await app.inject({ method: 'HEAD', url, headers: { 'if-none-match': etag } });
  assert.equal(head.statusCode, 304);
  assert.equal(head.body, '');
  for (const value of [
    `w/${strong}`, `"${'a'.repeat(32)}"`, `*${' '.repeat(5000)}`,
    '"old", *', `not-a-tag, ${etag}`, `${etag}, not-a-tag`, `*, ${etag}`,
  ]) {
    const res = await app.inject({ url, headers: { 'if-none-match': value } });
    assert.equal(res.statusCode, 200, value.slice(0, 24));
    assert.equal(res.body, html.body, value.slice(0, 24));
    assert.equal(res.headers.etag, etag, value.slice(0, 24));
    assert.equal(res.headers['cache-control'], PUBLIC_CC, value.slice(0, 24));
  }

  const md = await app.inject({ url, headers: { accept: 'text/markdown' } });
  assert.equal(md.statusCode, 200);
  assert.match(md.headers['content-type'], /^text\/markdown; charset=utf-8/);
  assert.equal(md.headers['cache-control'], PUBLIC_CC);
  assert.equal(md.headers.vary, 'Accept, Cookie');
  assert.match(md.headers.etag, ETAG_RE);
  assert.notEqual(md.headers.etag, etag, 'HTML 与 Markdown 表示 ETag 不同');
  assert.equal(md.headers['content-disposition'], undefined);
  assert.match(md.headers.link, /<\/r\/cache-report>; rel="alternate"; type="text\/html"/);
  assert.equal(md.body, expectedMarkdown(app.store.getVersionById(report.current_version_id).content, report.slug));

  const htmlEtagOnMd = await app.inject({ url, headers: { accept: 'text/markdown', 'if-none-match': etag } });
  assert.equal(htmlEtagOnMd.statusCode, 200, 'HTML 的 ETag 不得命中 Markdown 表示');
  assert.match(htmlEtagOnMd.headers['content-type'], /^text\/markdown/);
  const mdEtagOnHtml = await app.inject({ url, headers: { accept: 'text/html', 'if-none-match': md.headers.etag } });
  assert.equal(mdEtagOnHtml.statusCode, 200, 'Markdown 的 ETag 不得命中 HTML 表示');
  assert.match(mdEtagOnHtml.headers['content-type'], /^text\/html/);
  const md304 = await app.inject({ url, headers: { accept: 'text/markdown', 'if-none-match': md.headers.etag } });
  assert.equal(md304.statusCode, 304);
  assert.equal(md304.body, '');
  assert.match(md304.headers['content-type'], /^text\/markdown; charset=utf-8/);
  assert.equal(md304.headers['cache-control'], PUBLIC_CC);
  assert.equal(md304.headers.etag, md.headers.etag);
  assert.equal(md304.headers.vary, 'Accept, Cookie');
  assert.match(md304.headers.link, /<\/r\/cache-report>; rel="alternate"; type="text\/html"/);
});

test('公开报告 ETag 随正文、元数据、assetVer、公开版本、分组与订阅开关变化', async (t) => {
  let assetVersion = 'ver-1';
  const { app, seedReport, addVersion, login } = await setup(t, {
    assetVersion: () => assetVersion,
    mailer: { send: async () => ({ ok: true }) },
  });
  const report = seedReport('etag-report', '# ETag 报告\n\n第一版正文。\n', { title: 'ETag 报告', summary: '初始摘要' });
  const admin = await login();
  const url = '/r/etag-report';
  const get = (headers = {}) => app.inject({ url, headers });
  const check = async (label) => {
    const res = await get();
    assert.equal(res.statusCode, 200, label);
    assert.equal(res.headers['cache-control'], PUBLIC_CC, label);
    assert.match(res.headers.etag, ETAG_RE, label);
    assert.equal(res.headers.vary, 'Accept, Cookie', label);
    return res;
  };

  const initial = await check('初始');
  assetVersion = 'ver-2';
  const afterAsset = await check('assetVer');
  assert.notEqual(afterAsset.headers.etag, initial.headers.etag);
  assert.ok(afterAsset.body.includes('ver-2'));
  const stale1 = await get({ 'if-none-match': initial.headers.etag });
  assert.equal(stale1.statusCode, 200);
  assert.equal(stale1.headers.etag, afterAsset.headers.etag);

  const edit = await admin.post(`/admin/reports/${report.id}`, {
    title: 'ETag 报告（修订标题）', slug: report.slug, category: report.category, tags: report.tags || '',
    visibility: 'public', summary: '修订后的摘要',
  });
  assert.equal(edit.statusCode, 303);
  const afterMeta = await check('元数据');
  assert.notEqual(afterMeta.headers.etag, afterAsset.headers.etag);
  assert.ok(afterMeta.body.includes('ETag 报告（修订标题）'));
  assert.ok(afterMeta.body.includes('修订后的摘要'));
  assert.equal((await get({ 'if-none-match': afterAsset.headers.etag })).statusCode, 200);

  addVersion(report, '# ETag 报告\n\n第二版正文内容。\n');
  const afterContent = await check('正文');
  assert.notEqual(afterContent.headers.etag, afterMeta.headers.etag);
  assert.ok(afterContent.body.includes('第二版正文内容'));
  assert.equal((await get({ 'if-none-match': afterMeta.headers.etag })).statusCode, 200);

  const v1 = app.store.getVersion(report.id, 1);
  assert.equal((await admin.post(`/admin/versions/${v1.id}/visibility`, { visible: '1' })).statusCode, 303);
  const afterVersions = await check('公开版本列表');
  assert.notEqual(afterVersions.headers.etag, afterContent.headers.etag);
  assert.ok(afterVersions.body.includes('data-version-select'));
  assert.equal((await get({ 'if-none-match': afterContent.headers.etag })).statusCode, 200);

  const sibling = seedReport('etag-sibling', '# 同组报告\n\n正文。\n', { title: '同组报告' });
  const groupRes = await admin.post('/admin/groups', { title: '缓存测试分组' });
  assert.equal(groupRes.statusCode, 303);
  const groupId = groupRes.headers.location.split('/').pop();
  assert.equal((await admin.post(`/admin/groups/${groupId}/add`, { report_id: String(report.id) })).statusCode, 303);
  assert.equal((await admin.post(`/admin/groups/${groupId}/add`, { report_id: String(sibling.id) })).statusCode, 303);
  const afterGroup = await check('分组');
  assert.notEqual(afterGroup.headers.etag, afterVersions.headers.etag);
  assert.ok(afterGroup.body.includes('关联分组'));
  assert.equal((await get({ 'if-none-match': afterVersions.headers.etag })).statusCode, 200);

  assert.ok(!afterGroup.body.includes('class="subscribe-box"'));
  assert.equal((await admin.post('/admin/settings/subscriptions', { open: '1' })).statusCode, 303);
  const afterSubscribe = await check('订阅开关');
  assert.notEqual(afterSubscribe.headers.etag, afterGroup.headers.etag);
  assert.ok(afterSubscribe.body.includes('class="subscribe-box"'));
  const stale = await get({ 'if-none-match': afterGroup.headers.etag });
  assert.equal(stale.statusCode, 200);
  assert.equal(stale.headers.etag, afterSubscribe.headers.etag);
});

test('访问控制矩阵：私密、未上架、未公开历史、管理员与解锁响应均 private, no-store', async (t) => {
  const { app, seedReport, addVersion, login } = await setup(t);
  const pub = seedReport('pub-report', '# 公开报告\n\n第一版公开正文。\n', { title: '公开报告' });
  addVersion(pub, '# 公开报告\n\n第二版公开正文。\n');
  const hist = seedReport('hist-report', '# 历史报告\n\n第一版历史正文 HIST-V1。\n', { title: '历史报告' });
  addVersion(hist, '# 历史报告\n\n第二版历史正文 HIST-V2。\n');
  const histV1 = app.store.getVersion(hist.id, 1);
  const priv = seedReport('priv-report', '# 私密报告\n\nPRIVATE-BODY-MARKER 私密正文。\n', {
    title: '私密报告', visibility: 'private', password: 'private-pass',
  });
  seedReport('unpub-report', '# 未上架报告\n\nUNPUBLISHED-BODY-MARKER 正文。\n', { title: '未上架报告', publish: false });
  const admin = await login();

  const privateNoStore = (res, label) => {
    assert.equal(res.headers['cache-control'], PRIVATE_NO_STORE, label);
    assert.equal(res.headers.etag, undefined, label);
    assert.ok(!/cookie/i.test(res.headers.vary || ''), label);
  };

  // 私密报告未解锁：口令页不泄露标题/正文，且不参与条件请求
  for (const [url, headers, label] of [
    ['/r/priv-report', {}, '锁定 HTML'],
    ['/r/priv-report', { accept: 'text/markdown' }, '锁定 Markdown 协商'],
    ['/r/priv-report/raw.md', {}, '锁定 raw.md'],
  ]) {
    const res = await app.inject({ url, headers });
    assert.equal(res.statusCode, 200, label);
    privateNoStore(res, label);
    assert.match(res.body, /访问口令/, label);
    assert.ok(!res.body.includes('PRIVATE-BODY-MARKER'), label);
    const cond = await app.inject({ url, headers: { ...headers, 'if-none-match': '*' } });
    assert.equal(cond.statusCode, 200, label);
    privateNoStore(cond, label);
  }

  // 解锁后私密 HTML / Markdown / raw.md 仍不进入共享缓存
  const unlock = await app.inject({
    method: 'POST', url: '/r/priv-report/unlock',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'password=private-pass',
  });
  assert.equal(unlock.statusCode, 303);
  const unlockCookie = unlock.cookies.find((c) => c.name === `rs_u${priv.id}`);
  assert.ok(unlockCookie);
  const unlockCookies = { [unlockCookie.name]: unlockCookie.value };
  for (const [url, headers, label] of [
    ['/r/priv-report', {}, '已解锁 HTML'],
    ['/r/priv-report', { accept: 'text/markdown' }, '已解锁 Markdown'],
    ['/r/priv-report/raw.md', {}, '已解锁 raw.md'],
  ]) {
    const res = await app.inject({ url, headers, cookies: unlockCookies });
    assert.equal(res.statusCode, 200, label);
    privateNoStore(res, label);
    assert.ok(res.body.includes('PRIVATE-BODY-MARKER'), label);
    const cond = await app.inject({ url, headers: { ...headers, 'if-none-match': '*' }, cookies: unlockCookies });
    assert.equal(cond.statusCode, 200, label);
    privateNoStore(cond, label);
  }
  const privRedirect = await app.inject({ url: '/r/priv-report/v/1', cookies: unlockCookies });
  assert.equal(privRedirect.statusCode, 302);
  assert.equal(privRedirect.headers.location, '/r/priv-report');
  assert.equal(privRedirect.headers['cache-control'], PRIVATE_NO_STORE, '解锁私密当前版本 302 保留私有标记');

  // 管理员访问私密报告与公开报告、公开 raw.md：均不产生共享缓存或 ETag
  for (const [url, headers, label, marker] of [
    ['/r/priv-report', {}, '管理员私密 HTML', 'PRIVATE-BODY-MARKER'],
    ['/r/priv-report', { accept: 'text/markdown' }, '管理员私密 Markdown', 'PRIVATE-BODY-MARKER'],
    ['/r/priv-report/raw.md', {}, '管理员私密 raw.md', 'PRIVATE-BODY-MARKER'],
    ['/r/pub-report', {}, '管理员公开 HTML', '第二版公开正文'],
    ['/r/pub-report', { accept: 'text/markdown' }, '管理员公开 Markdown', '第二版公开正文'],
    ['/r/pub-report/raw.md', {}, '管理员公开 raw.md', '第二版公开正文'],
  ]) {
    const res = await admin.get(url, { ...headers, 'if-none-match': '*' });
    assert.equal(res.statusCode, 200, label);
    privateNoStore(res, label);
    assert.ok(res.body.includes(marker), label);
    if (label === '管理员公开 HTML') assert.ok(res.body.includes(`/admin/reports/${pub.id}`), '管理员视图入口');
  }

  // 未公开历史版本：匿名 404 且与不存在版本不可区分；管理员 200 但 private, no-store
  const hiddenHistory = await app.inject('/r/hist-report/v/1');
  const hiddenHistoryRaw = await app.inject('/r/hist-report/v/1/raw.md');
  const missingVersion = await app.inject('/r/hist-report/v/99');
  const missingVersionRaw = await app.inject('/r/hist-report/v/99/raw.md');
  for (const res of [hiddenHistoryRaw, missingVersion, missingVersionRaw]) {
    assert.equal(res.statusCode, 404);
    privateNoStore(res, '未公开历史/不存在');
  }
  assert.equal(hiddenHistory.statusCode, 404);
  privateNoStore(hiddenHistory, '未公开历史');
  assert.equal(hiddenHistory.body, missingVersion.body, '未公开历史与不存在版本响应不可区分');
  assert.equal(hiddenHistoryRaw.body, missingVersionRaw.body, '未公开历史 raw.md 与不存在版本响应不可区分');
  assert.ok(!hiddenHistory.body.includes('HIST-V1'));
  for (const [url, headers] of [
    ['/r/hist-report/v/1', {}], ['/r/hist-report/v/1', { accept: 'text/markdown' }], ['/r/hist-report/v/1/raw.md', {}],
  ]) {
    const res = await admin.get(url, { ...headers, 'if-none-match': '*' });
    assert.equal(res.statusCode, 200, url);
    privateNoStore(res, `管理员未公开历史 ${url}`);
    assert.ok(res.body.includes('第一版历史正文 HIST-V1'), url);
  }

  // 未上架报告：匿名 404 与不存在不可区分；管理员可预览但 private, no-store
  const unpub = await app.inject('/r/unpub-report');
  assert.equal(unpub.statusCode, 404);
  privateNoStore(unpub, '未上架报告');
  assert.ok(!unpub.body.includes('UNPUBLISHED-BODY-MARKER'));
  assert.equal(unpub.body, (await app.inject('/r/no-such-report')).body, '未上架与不存在不可区分');
  for (const url of ['/r/unpub-report/raw.md', '/r/unpub-report/v/1', '/r/no-such-report/raw.md']) {
    const res = await app.inject(url);
    assert.equal(res.statusCode, 404, url);
    privateNoStore(res, url);
    const cond = await app.inject({ url, headers: { 'if-none-match': '*' } });
    assert.equal(cond.statusCode, 404, url);
    privateNoStore(cond, url);
  }
  const adminUnpub = await admin.get('/r/unpub-report', { 'if-none-match': '*' });
  assert.equal(adminUnpub.statusCode, 200);
  privateNoStore(adminUnpub, '管理员预览未上架');
  assert.ok(adminUnpub.body.includes('UNPUBLISHED-BODY-MARKER'));

  // 当前版本 302 不缓存（有私有标记时保留 private, no-store）
  const pubCurrentSeq = app.store.getVersionById(app.store.getReport(pub.id).current_version_id).seq;
  const redirect = await app.inject({ url: `/r/pub-report/v/${pubCurrentSeq}`, headers: { 'if-none-match': '*' } });
  assert.equal(redirect.statusCode, 302);
  assert.equal(redirect.headers.location, '/r/pub-report');
  assert.equal(redirect.headers['cache-control'], NO_STORE);
  assert.equal(redirect.headers.etag, undefined);
  const adminRedirect = await admin.get(`/r/pub-report/v/${pubCurrentSeq}`, { 'if-none-match': '*' });
  assert.equal(adminRedirect.statusCode, 302);
  assert.equal(adminRedirect.headers['cache-control'], PRIVATE_NO_STORE);

  // 公开历史版本与公开 raw.md：同一短缓存 + ETag + 304
  const pubRaw = await app.inject('/r/pub-report/raw.md');
  assert.equal(pubRaw.statusCode, 200);
  assert.equal(pubRaw.headers['cache-control'], PUBLIC_CC);
  assert.equal(pubRaw.headers.vary, 'Cookie');
  assert.match(pubRaw.headers.etag, ETAG_RE);
  assert.match(pubRaw.headers['content-disposition'], /^attachment/);
  assert.match(pubRaw.headers.link, /<https:\/\/reports\.test\/r\/pub-report>; rel="canonical"/);
  const pubRaw304 = await app.inject({ url: '/r/pub-report/raw.md', headers: { 'if-none-match': pubRaw.headers.etag } });
  assert.equal(pubRaw304.statusCode, 304);
  assert.equal(pubRaw304.body, '');
  assert.match(pubRaw304.headers['content-type'], /^text\/markdown; charset=utf-8/);
  assert.equal(pubRaw304.headers['cache-control'], PUBLIC_CC);
  assert.equal(pubRaw304.headers.vary, 'Cookie');
  assert.equal(pubRaw304.headers.etag, pubRaw.headers.etag);
  assert.match(pubRaw304.headers.link, /<https:\/\/reports\.test\/r\/pub-report>; rel="canonical"/);
  assert.match(pubRaw304.headers.link, /<\/feed\.xml>; rel="alternate"; type="application\/rss\+xml"/);
  assert.match(pubRaw304.headers.link, /<\/sitemap\.xml>; rel="sitemap"/);

  assert.equal((await admin.post(`/admin/versions/${histV1.id}/visibility`, { visible: '1' })).statusCode, 303);
  const histHtml = await app.inject('/r/hist-report/v/1');
  assert.equal(histHtml.statusCode, 200);
  assert.equal(histHtml.headers['cache-control'], PUBLIC_CC);
  assert.equal(histHtml.headers.vary, 'Accept, Cookie');
  assert.match(histHtml.headers.etag, ETAG_RE);
  const histMd = await app.inject({ url: '/r/hist-report/v/1', headers: { accept: 'text/markdown' } });
  assert.equal(histMd.statusCode, 200);
  assert.equal(histMd.headers['cache-control'], PUBLIC_CC);
  assert.equal(histMd.headers.vary, 'Accept, Cookie');
  assert.match(histMd.headers.etag, ETAG_RE);
  assert.notEqual(histMd.headers.etag, histHtml.headers.etag);
  assert.equal(histMd.body, expectedMarkdown(app.store.getVersion(hist.id, 1).content, hist.slug));
  const histRaw = await app.inject('/r/hist-report/v/1/raw.md');
  assert.equal(histRaw.statusCode, 200);
  assert.equal(histRaw.headers['cache-control'], PUBLIC_CC);
  assert.equal(histRaw.headers.vary, 'Cookie');
  assert.match(histRaw.headers.etag, ETAG_RE);
  assert.match(histRaw.headers['content-disposition'], /^attachment/);
  for (const [url, headers, expectedVary, label] of [
    ['/r/hist-report/v/1', {}, 'Accept, Cookie', '公开历史 HTML'],
    ['/r/hist-report/v/1', { accept: 'text/markdown' }, 'Accept, Cookie', '公开历史 Markdown'],
    ['/r/hist-report/v/1/raw.md', {}, 'Cookie', '公开历史 raw.md'],
  ]) {
    const base = await app.inject({ url, headers });
    const cond = await app.inject({ url, headers: { ...headers, 'if-none-match': base.headers.etag } });
    assert.equal(cond.statusCode, 304, label);
    assert.equal(cond.body, '', label);
    assert.equal(cond.headers['cache-control'], PUBLIC_CC, label);
    assert.equal(cond.headers.vary, expectedVary, label);
    assert.equal(cond.headers.etag, base.headers.etag, label);
  }
});

test('资讯内容页：公开短缓存、ETag 304、内容/议题开关失效与管理员私有', async (t) => {
  let assetVersion = 'ver-1';
  const { app, seedBriefing, login, casOf, updateBriefing } = await setup(t, {
    assetVersion: () => assetVersion,
    mailer: { send: async () => ({ ok: true }) },
  });
  const admin = await login();
  const markdown = '## 本期概览\n\n### 1. Example scheduler release（窗口边缘补录）（Example Blog · 2026-01-02 08:00 · 厂商自述）\n\n- **原文链接**：[https://example.com/release](https://example.com/release)\n\n这是一段资讯正文。\n';
  const briefing = seedBriefing(markdown, { title: '缓存资讯' });
  const url = `/briefings/${encodeURIComponent(briefing.slug)}`;

  const page = await app.inject(url);
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers['cache-control'], PUBLIC_CC);
  assert.equal(page.headers.vary, 'Cookie');
  assert.match(page.headers.etag, ETAG_RE);
  assert.match(page.headers.link, /<\/feed\.xml>; rel="alternate"; type="application\/rss\+xml"/);
  assert.match(page.headers.link, /<\/sitemap\.xml>; rel="sitemap"/);
  assert.ok(page.body.includes('briefing-item-topic'), '议题开放时资讯页含发起入口');
  const pageAgain = await app.inject(url);
  assert.equal(pageAgain.headers.etag, page.headers.etag);
  assert.equal(pageAgain.body, page.body);

  const notModified = await app.inject({ url, headers: { 'if-none-match': page.headers.etag } });
  assert.equal(notModified.statusCode, 304);
  assert.equal(notModified.body, '');
  assert.equal(notModified.headers['cache-control'], PUBLIC_CC);
  assert.equal(notModified.headers.vary, 'Cookie');
  assert.equal(notModified.headers.etag, page.headers.etag);
  assert.match(notModified.headers.link, /rel="sitemap"/);
  for (const value of [page.headers.etag.slice(2), `"other", ${page.headers.etag}`, '*']) {
    assert.equal((await app.inject({ url, headers: { 'if-none-match': value } })).statusCode, 304, value);
  }
  for (const value of ['"old", *', `*, ${page.headers.etag}`, `not-a-tag, ${page.headers.etag}`]) {
    const res = await app.inject({ url, headers: { 'if-none-match': value } });
    assert.equal(res.statusCode, 200, value);
    assert.equal(res.body, page.body, value);
    assert.equal(res.headers.etag, page.headers.etag, value);
  }

  assetVersion = 'ver-2';
  const afterAsset = await app.inject(url);
  assert.notEqual(afterAsset.headers.etag, page.headers.etag);
  assert.equal((await app.inject({ url, headers: { 'if-none-match': page.headers.etag } })).statusCode, 200);

  const updated = updateBriefing(briefing.id, { markdown: markdown + '\n新增更新内容。\n', summary: '更新后的摘要' });
  assert.ok(updated);
  const afterContent = await app.inject(url);
  assert.notEqual(afterContent.headers.etag, afterAsset.headers.etag);
  assert.ok(afterContent.body.includes('新增更新内容'));
  assert.ok(afterContent.body.includes('更新后的摘要'));
  assert.equal((await app.inject({ url, headers: { 'if-none-match': afterAsset.headers.etag } })).statusCode, 200);

  assert.equal((await admin.post('/admin/settings/topics', { open: '0' })).statusCode, 303);
  const afterTopics = await app.inject(url);
  assert.notEqual(afterTopics.headers.etag, afterContent.headers.etag);
  assert.ok(!afterTopics.body.includes('briefing-item-topic'));
  assert.equal((await app.inject({ url, headers: { 'if-none-match': afterContent.headers.etag } })).statusCode, 200);

  const adminView = await admin.get(url, { 'if-none-match': '*' });
  assert.equal(adminView.statusCode, 200);
  assert.equal(adminView.headers['cache-control'], PRIVATE_NO_STORE);
  assert.equal(adminView.headers.etag, undefined);
  assert.match(adminView.body, /href="\/admin"/);

  app.briefings.unpublish(briefing.id, casOf(briefing.id), 'test');
  const hidden = await app.inject(url);
  assert.equal(hidden.statusCode, 404);
  assert.equal(hidden.headers['cache-control'], PRIVATE_NO_STORE);
  assert.equal(hidden.headers.vary, undefined);
  assert.equal(hidden.headers.etag, undefined);
  assert.equal((await app.inject({ url, headers: { 'if-none-match': afterTopics.headers.etag } })).statusCode, 404);
  assert.equal((await app.inject({ url, headers: { 'if-none-match': '*' } })).statusCode, 404);
  assert.equal(hidden.body, (await app.inject('/briefings/no-such-briefing')).body, '下架与不存在响应不可区分');
  const adminHidden = await admin.get(url, { 'if-none-match': '*' });
  assert.equal(adminHidden.statusCode, 404);
  assert.equal(adminHidden.headers['cache-control'], PRIVATE_NO_STORE);
  assert.equal(adminHidden.headers.etag, undefined);

  app.briefings.deleteBriefing(briefing.id, casOf(briefing.id), 'test');
  const deleted = await app.inject(url);
  assert.equal(deleted.statusCode, 404);
  assert.equal(deleted.headers['cache-control'], PRIVATE_NO_STORE);
  assert.equal(deleted.headers.etag, undefined);
});

test('内容路由 404 与紧急禁图 503：均不覆盖为非预期共享缓存', async (t) => {
  const { app, seedReport, addVersion, login } = await setup(t);
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const png = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const imageMd = (title, marker) => `# ${title}\n\n${marker}\n\n![图](${png})\n`;
  seedReport('plain-report', '# 普通报告\n\n无图正文。\n', { title: '普通报告' });
  const imageReport = seedReport('img-report', imageMd('含图报告', '含图正文第一版'), { title: '含图报告', origin: 'web' });
  addVersion(imageReport, imageMd('含图报告', '含图正文第二版'), { origin: 'web' });
  const imageV1 = app.store.getVersion(imageReport.id, 1);
  app.store.setVersionVisible(imageV1.id, true, 'test');
  const privateImage = seedReport('priv-img-report', imageMd('私密含图', '私密含图正文'), {
    title: '私密含图', visibility: 'private', password: 'private-pass', origin: 'web',
  });
  const admin = await login();

  // 五条内容路由的全部未找到 404 均为 private, no-store 且忽略条件请求
  const missingRoutes = [
    '/r/no-such-report', '/r/no-such-report/v/1', '/r/no-such-report/raw.md',
    '/r/no-such-report/v/1/raw.md', '/briefings/no-such-briefing',
  ];
  const report404Bodies = [];
  for (const url of missingRoutes) {
    const res = await app.inject({ url });
    assert.equal(res.statusCode, 404, url);
    assert.equal(res.headers['cache-control'], PRIVATE_NO_STORE, url);
    assert.equal(res.headers.etag, undefined, url);
    assert.ok(!/cookie/i.test(res.headers.vary || ''), url);
    const cond = await app.inject({ url, headers: { 'if-none-match': '*' } });
    assert.equal(cond.statusCode, 404, url);
    assert.equal(cond.headers['cache-control'], PRIVATE_NO_STORE, url);
    assert.equal(cond.headers.etag, undefined, url);
    if (url.startsWith('/r/')) report404Bodies.push(res.body);
  }
  assert.ok(report404Bodies.every((body) => body === report404Bodies[0]), '报告内容路由未找到响应一致');

  const lockedPrivateRaw = await app.inject('/r/priv-img-report/raw.md');
  assert.equal(lockedPrivateRaw.statusCode, 200);
  assert.equal(lockedPrivateRaw.headers['cache-control'], PRIVATE_NO_STORE);
  assert.equal(lockedPrivateRaw.headers.etag, undefined);
  assert.ok(!lockedPrivateRaw.body.includes('data:image'));

  app.store.disableInlineImages('test');
  for (const [url, headers, label] of [
    ['/r/img-report/raw.md', {}, '当前版本 raw.md 503'],
    ['/r/img-report', { accept: 'text/markdown' }, '当前版本 Markdown 503'],
    ['/r/img-report/v/1/raw.md', {}, '公开历史 raw.md 503'],
    ['/r/img-report/v/1', { accept: 'text/markdown' }, '公开历史 Markdown 503'],
  ]) {
    const res = await app.inject({ url, headers });
    assert.equal(res.statusCode, 503, label);
    assert.equal(res.headers['cache-control'], NO_STORE, label);
    assert.equal(res.headers.etag, undefined, label);
    assert.ok(!/cookie/i.test(res.headers.vary || ''), label);
    const cond = await app.inject({ url, headers: { ...headers, 'if-none-match': '*' } });
    assert.equal(cond.statusCode, 503, label);
    assert.equal(cond.headers['cache-control'], NO_STORE, label);
    assert.equal(cond.headers.etag, undefined, label);
  }
  for (const [url, headers, label] of [
    ['/r/img-report/raw.md', {}, '管理员公开含图 raw.md 503'],
    ['/r/img-report', { accept: 'text/markdown' }, '管理员公开含图 Markdown 503'],
    ['/r/priv-img-report/raw.md', {}, '管理员私密含图 raw.md 503'],
  ]) {
    const res = await admin.get(url, { ...headers, 'if-none-match': '*' });
    assert.equal(res.statusCode, 503, label);
    assert.equal(res.headers['cache-control'], PRIVATE_NO_STORE, label);
    assert.equal(res.headers.etag, undefined, label);
  }
  const unlock = await app.inject({
    method: 'POST', url: '/r/priv-img-report/unlock',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'password=private-pass',
  });
  assert.equal(unlock.statusCode, 303);
  const unlockCookie = unlock.cookies.find((c) => c.name === `rs_u${privateImage.id}`);
  assert.ok(unlockCookie);
  const unlockedRaw = await app.inject({ url: '/r/priv-img-report/raw.md', cookies: { [unlockCookie.name]: unlockCookie.value } });
  assert.equal(unlockedRaw.statusCode, 503);
  assert.equal(unlockedRaw.headers['cache-control'], PRIVATE_NO_STORE);
  assert.equal(unlockedRaw.headers.etag, undefined);

  const plainRaw = await app.inject('/r/plain-report/raw.md');
  assert.equal(plainRaw.statusCode, 200);
  assert.equal(plainRaw.headers['cache-control'], PUBLIC_CC);
  assert.match(plainRaw.headers.etag, ETAG_RE);
});

test('范围外路由缓存策略不变，公开内容缓存不波及首页、列表、分组、后台、接口与协议资源', async (t) => {
  const { app, seedReport, login } = await setup(t, { extra: { publishToken: 'test-token' } });
  seedReport('scope-report', '# 范围测试\n\n正文。\n', { title: '范围测试', group: '范围分组' });
  const group = app.store.getGroup(app.store.getReportBySlug('scope-report').group_id);
  const admin = await login();
  const noCookieVary = (res, label) => assert.ok(!/cookie/i.test(res.headers.vary || ''), label);

  for (const [path, headers, label] of [
    ['/', {}, '首页 HTML'],
    ['/', { accept: 'text/markdown' }, '首页 Markdown'],
  ]) {
    const res = await app.inject({ url: path, headers });
    assert.equal(res.statusCode, 200, label);
    assert.equal(res.headers['cache-control'], 'no-cache', label);
    assert.equal(res.headers.vary, 'Accept', label);
    assert.equal(res.headers.etag, undefined, label);
  }
  for (const [path, label] of [['/briefings', '资讯列表'], ['/about', '关于页']]) {
    const res = await app.inject(path);
    assert.equal(res.statusCode, 200, label);
    assert.equal(res.headers['cache-control'], 'no-cache', label);
    assert.equal(res.headers.etag, undefined, label);
    noCookieVary(res, label);
  }
  const groupPath = `/g/${encodeURIComponent(group.slug)}`;
  const groupPage = await app.inject({ url: groupPath, headers: { accept: 'text/html' } });
  assert.equal(groupPage.statusCode, 200);
  assert.equal(groupPage.headers['cache-control'], 'no-cache');
  assert.equal(groupPage.headers.vary, 'Accept');
  assert.equal(groupPage.headers.etag, undefined);
  const groupAdmin = await admin.get(groupPath, { accept: 'text/html' });
  assert.equal(groupAdmin.statusCode, 200);
  assert.equal(groupAdmin.headers['cache-control'], PRIVATE_NO_STORE);

  const adminAnon = await app.inject('/admin');
  assert.equal(adminAnon.statusCode, 302);
  assert.equal(adminAnon.headers['cache-control'], 'no-store');
  const adminPage = await admin.get('/admin');
  assert.equal(adminPage.statusCode, 200);
  assert.equal(adminPage.headers['cache-control'], 'no-store');
  const api = await app.inject({ url: '/api/v1/ping', headers: { authorization: 'Bearer test-token' } });
  assert.equal(api.statusCode, 200);
  assert.equal(api.headers['cache-control'], 'no-store');
  for (const path of ['/feed.xml', '/sitemap.xml', '/robots.txt']) {
    const res = await app.inject(path);
    assert.equal(res.statusCode, 200, path);
    assert.equal(res.headers['cache-control'], 'public, max-age=600', path);
    noCookieVary(res, path);
  }
  const asset = await app.inject('/static/css/site.css');
  assert.equal(asset.statusCode, 200);
  assert.match(asset.headers['cache-control'], /immutable/);
  noCookieVary(asset, '静态资源');
});

test('secureCookies 下 __Host-rs_sess 管理员访问公开报告、raw.md 与资讯页同样 private, no-store', async (t) => {
  const { app, seedReport, seedBriefing, login } = await setup(t, { extra: { secureCookies: true } });
  seedReport('secure-report', '# 安全报告\n\n正文内容。\n', { title: '安全报告' });
  const briefing = seedBriefing('## 本期概览\n\n公开资讯正文。\n', { title: '安全资讯' });
  const admin = await login();
  assert.equal(admin.name, '__Host-rs_sess');
  for (const [url, headers, label] of [
    ['/r/secure-report', {}, '管理员公开报告 HTML'],
    ['/r/secure-report', { accept: 'text/markdown' }, '管理员公开报告 Markdown'],
    ['/r/secure-report/raw.md', {}, '管理员公开报告 raw.md'],
    [`/briefings/${encodeURIComponent(briefing.slug)}`, {}, '管理员公开资讯'],
  ]) {
    const res = await admin.get(url, { ...headers, 'if-none-match': '*' });
    assert.equal(res.statusCode, 200, label);
    assert.equal(res.headers['cache-control'], PRIVATE_NO_STORE, label);
    assert.equal(res.headers.etag, undefined, label);
    assert.ok(!/cookie/i.test(res.headers.vary || ''), label);
  }
  assert.equal((await app.inject('/r/secure-report')).headers['cache-control'], PUBLIC_CC);
  assert.equal((await app.inject(`/briefings/${encodeURIComponent(briefing.slug)}`)).headers['cache-control'], PUBLIC_CC);
});
