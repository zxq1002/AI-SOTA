import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { createCloudflareViews } from '../src/services/cloudflare-views.js';

const PUBLIC_CC = 'public, max-age=300, must-revalidate';
const ETAG_RE = /^W\/"[0-9a-f]{32}"$/;

const serviceConfig = (over = {}) => ({
  publicUrl: 'https://reports.test',
  cloudflare: { zoneId: 'zone_test_views', apiToken: 'cf-secret-token' },
  ...over,
});

const analyticsResponse = (today = [2], last30 = [5]) => ({
  ok: true,
  status: 200,
  async text() {
    return JSON.stringify({
      data: {
        viewer: {
          zones: [{
            today: today.map((count) => ({ count })),
            last30: last30.map((count) => ({ count })),
          }],
        },
      },
    });
  },
});

function stubAnalytics(impl, config = serviceConfig()) {
  const calls = [];
  const analytics = {
    configStatus: () => ({ configured: true, hasPublicUrl: true, hasValidPublicUrl: true, missing: [], host: 'reports.test' }),
    fetchPageViews: async (path, opts = {}) => {
      calls.push({ path, opts });
      return impl ? impl(path, opts, calls.length) : { ok: true, today: 2, last30: 5 };
    },
  };
  return { analytics, calls, config };
}

function baseConfig(tmp, overrides = {}) {
  return {
    siteTitle: '测试站点',
    siteTagline: '测试',
    publicUrl: 'https://reports.test',
    adminUser: 'admin',
    adminPassword: 'pass-for-test-1',
    sessionSecret: 'secret',
    publishToken: 'env-token',
    secureCookies: false,
    trustProxy: false,
    maxUploadMB: 5,
    draftTtlDays: 14,
    dbPath: ':memory:',
    backupDir: join(tmp, 'backups'),
    dataDir: tmp,
    localConfigPath: join(tmp, 'site.local.json'),
    publicRatePerMin: 100000,
    searchRatePerMin: 100000,
    globalRatePerMin: 1000000,
    cloudflare: { zoneId: 'zone_test_views', apiToken: 'cf-secret-token' },
    ...overrides,
  };
}

async function setup(t, {
  config: overrides = {}, script, clock, ttlMs, negativeTtlMs, maxEntries, timeoutMs, loggerLevel = 'warn',
} = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'cf-views-'));
  const db = openDb(':memory:');
  const calls = [];
  const logs = [];
  let handler = typeof script === 'function' ? script : null;
  const analyticsFetch = async (url, init) => {
    const body = JSON.parse(String(init.body || '{}'));
    const call = { url, init, body, query: body.query, variables: body.variables };
    calls.push(call);
    if (handler) return handler(call, calls.length - 1);
    return analyticsResponse();
  };
  const purgeCalls = [];
  const purgeFetch = async (url, init) => {
    purgeCalls.push({ url, init });
    return { ok: true, status: 200, async text() { return '{"success":true}'; } };
  };
  const viewOptions = {};
  if (clock) viewOptions.clock = clock;
  if (ttlMs !== undefined) viewOptions.ttlMs = ttlMs;
  if (negativeTtlMs !== undefined) viewOptions.negativeTtlMs = negativeTtlMs;
  if (maxEntries !== undefined) viewOptions.maxEntries = maxEntries;
  if (timeoutMs !== undefined) viewOptions.timeoutMs = timeoutMs;
  const app = buildApp({
    config: baseConfig(tmp, overrides),
    db,
    cloudflareFetch: purgeFetch,
    cloudflareAnalyticsFetch: analyticsFetch,
    cloudflareViewsOptions: viewOptions,
    mailer: null,
    logger: { level: loggerLevel, stream: { write: (line) => logs.push(String(line)) } },
  });
  await app.ready();
  t.after(async () => {
    try { await app.cloudflareCache.drain(); } catch { /* ignore */ }
    await app.close();
    try { db.close(); } catch { /* already closed */ }
    rmSync(tmp, { recursive: true, force: true });
  });

  let feed = null;
  const ensureFeed = () => {
    if (!feed) feed = app.briefings.createFeed({ channel_key: 'muse', name: '访问统计系列', publish_policy: 'manual_review' }, 'test');
    return feed;
  };
  const seedReport = (slug, opts = {}) => {
    const draft = app.store.createDraft({
      sourceName: `${slug}.md`,
      raw: opts.raw ?? `# ${slug}\n\n公开正文内容。\n`,
      origin: 'test',
      actor: 'test',
      overrides: {
        target: 'new', title: opts.title ?? slug, slug, category: 'external',
        visibility: opts.visibility ?? 'public', summary: '', ...(opts.tags ? { tags: opts.tags } : {}),
      },
    });
    const commit = { publish: opts.publish !== false };
    if (opts.visibility === 'private') commit.password = opts.password || 'private-pass-123';
    return app.store.commitDraft(draft.id, commit, 'test').report;
  };
  const addVersion = (report, body) => {
    const draft = app.store.createDraft({
      sourceName: `${report.slug}-next.md`, raw: body, origin: 'test', actor: 'test',
      overrides: { target: String(report.id) },
    });
    app.store.commitDraft(draft.id, { publish: true }, 'test');
    return app.store.getReport(report.id);
  };
  const seedBriefing = (opts = {}) => {
    const feedRow = ensureFeed();
    const receipt = app.briefings.submitAdmin({
      feed_id: feedRow.id,
      brief_date: opts.brief_date || '2026-12-20',
      title: opts.title || '访问统计资讯',
      generated_at: '2026-12-20T09:00:00+08:00',
      markdown: opts.markdown || '## 今日动态\n\n公开资讯正文内容。',
      tags: ['技术'], sources: [],
    }, 'test');
    if (opts.publish !== false) {
      const preview = app.briefings.previewCandidate(receipt.briefing_id);
      app.briefings.adoptCandidate(receipt.briefing_id, { ...preview, publish: true }, 'test');
    }
    return app.briefings.get(receipt.briefing_id);
  };
  const briefingCasOf = (id) => {
    const b = app.briefings.get(id);
    return {
      pending_revision: b.pending_revision, current_version_id: b.current_version_id || '',
      metadata_revision: b.metadata_revision, scan_config_revision: b.scan_config_revision,
    };
  };
  const unpublishBriefing = (id) => {
    app.briefings.unpublish(id, briefingCasOf(id), 'test');
    return app.briefings.get(id);
  };

  let admin = null;
  const login = async () => {
    if (admin) return admin;
    const res = await app.inject({
      method: 'POST', url: '/admin/login', remoteAddress: '127.0.0.1',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'username=admin&password=pass-for-test-1',
    });
    assert.equal(res.statusCode, 303, res.body);
    const cookie = res.cookies.find((c) => c.name === 'rs_sess').value;
    const cookies = { rs_sess: cookie };
    const page = await app.inject({ url: '/admin', cookies, remoteAddress: '127.0.0.1' });
    assert.equal(page.statusCode, 200, page.body);
    const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)[1];
    admin = { cookies, csrf };
    return admin;
  };
  const get = (url, opts = {}) => app.inject({
    method: 'GET', url,
    cookies: opts.cookies || {},
    headers: opts.headers || {},
    remoteAddress: opts.remoteAddress || '127.0.0.1',
  });
  const getAdmin = async (url, opts = {}) => {
    const a = await login();
    return get(url, { ...opts, cookies: { ...a.cookies, ...(opts.cookies || {}) } });
  };
  const post = async (url, form = {}, opts = {}) => {
    const a = await login();
    return app.inject({
      method: 'POST', url,
      cookies: opts.cookies ?? a.cookies,
      remoteAddress: opts.remoteAddress || '127.0.0.1',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(opts.headers || {}) },
      payload: new URLSearchParams({ ...(opts.omitCsrf ? {} : { _csrf: a.csrf }), ...form }).toString(),
    });
  };
  const flashOf = (res) => {
    const c = (res.cookies || []).find((item) => item.name === 'rs_flash');
    return c ? JSON.parse(Buffer.from(c.value, 'base64url').toString()) : null;
  };
  const auditRows = (action) => db.all('SELECT * FROM audit WHERE action = :action ORDER BY id DESC', { action });
  const resetCalls = () => { calls.length = 0; };
  const setScript = (fn) => { handler = typeof fn === 'function' ? fn : null; };

  return {
    tmp, db, app, calls, logs, purgeCalls, seedReport, addVersion, seedBriefing, unpublishBriefing,
    briefingCasOf, login, get, getAdmin, post, flashOf, auditRows, resetCalls, setScript,
  };
}

const pageViewsBlockOf = (html) => html.match(/<div class="page-views"[\s\S]*?<\/div>/)?.[0] || '';

test('服务层：成功缓存 5 分钟 TTL、按路径隔离，跨北京时间零点自动切换缓存键', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  let now = Date.parse('2026-12-25T10:00:00.000Z');
  const { analytics, calls } = stubAnalytics((path) => ({
    ok: true,
    today: path === '/r/a' ? 1 : 9,
    last30: path === '/r/a' ? 10 : 90,
  }));
  const service = createCloudflareViews({
    db, config: serviceConfig(), analytics, clock: () => now, ttlMs: 300000, negativeTtlMs: 60000,
  });
  const a1 = await service.getPageViews('/r/a');
  assert.deepEqual({ ok: a1.ok, today: a1.today, last30: a1.last30 }, { ok: true, today: 1, last30: 10 });
  assert.equal(calls.length, 1);
  await service.getPageViews('/r/a');
  assert.equal(calls.length, 1, '成功结果缓存命中不重复调用上游');
  const b1 = await service.getPageViews('/r/b');
  assert.deepEqual({ ok: b1.ok, today: b1.today, last30: b1.last30 }, { ok: true, today: 9, last30: 90 });
  assert.equal(calls.length, 2, '不同路径缓存隔离');

  now += 299999;
  await service.getPageViews('/r/a');
  assert.equal(calls.length, 2, 'TTL 内命中缓存');
  now += 1;
  await service.getPageViews('/r/a');
  assert.equal(calls.length, 3, '超过 TTL 重新查询上游');

  // 跨北京时间零点：即使仍在 TTL 内，也因本地日期变化切换缓存键
  let dayNow = Date.parse('2026-12-25T15:59:00.000Z');
  const dayDb = openDb(':memory:');
  t.after(() => dayDb.close());
  const dayStub = stubAnalytics((_path, _opts, count) => ({ ok: true, today: count, last30: count * 10 }));
  const dayService = createCloudflareViews({
    db: dayDb, config: serviceConfig(), analytics: dayStub.analytics, clock: () => dayNow, ttlMs: 600000,
  });
  const d1 = await dayService.getPageViews('/r/day');
  assert.equal(d1.today, 1);
  dayNow += 60_000; // 2026-12-25T16:00:00Z = 北京时间 2026-12-26 00:00
  const d2 = await dayService.getPageViews('/r/day');
  assert.equal(d2.today, 2, '跨本地自然日不串用前一日缓存');
  await dayService.getPageViews('/r/day');
  assert.equal(dayStub.calls.length, 2, '新日期缓存命中');
});

test('服务层：失败短负缓存、超时/异常降级与日志脱敏', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  let now = Date.parse('2026-12-25T10:00:00.000Z');
  const warnings = [];
  const token = 'cf-secret-token';
  const zone = 'zone_test_views';
  const { analytics, calls } = stubAnalytics(async (path) => {
    if (path === '/r/throw') throw new Error(`boom ${token} ${zone} Authorization: Bearer ${token}`);
    if (path === '/r/badcount') return { ok: true, today: -1, last30: 2 };
    return { ok: false, status: 'failed', httpStatus: 503, error: `HTTP 503 Bearer ${token} zone ${zone}` };
  });
  const service = createCloudflareViews({
    db, config: serviceConfig(), analytics, clock: () => now, ttlMs: 300000, negativeTtlMs: 1000,
    log: { warn: (fields, msg) => warnings.push({ fields, msg }) },
  });
  const first = await service.getPageViews('/r/fail');
  assert.equal(first.ok, false);
  assert.equal(first.status, 'failed');
  assert.equal(calls.length, 1);
  await service.getPageViews('/r/fail');
  assert.equal(calls.length, 1, '失败后短负缓存避免重复打上游');
  now += 1000;
  await service.getPageViews('/r/fail');
  assert.equal(calls.length, 2, '负缓存过期后重新查询');

  const thrown = await service.getPageViews('/r/throw');
  assert.equal(thrown.ok, false);
  assert.equal(thrown.status, 'failed');
  const invalid = await service.getPageViews('/r/badcount');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 'failed');
  assert.equal(warnings.length, 4);
  assert.deepEqual(warnings.map((entry) => entry.fields.path), ['/r/fail', '/r/fail', '/r/throw', '/r/badcount']);
  for (const entry of warnings) {
    assert.equal(entry.fields.code, 'CLOUDFLARE_VIEWS_QUERY_FAILED');
    const serialized = JSON.stringify(entry);
    assert.ok(!serialized.includes(token), '日志不得泄露 Token');
    assert.ok(!serialized.includes(zone), '日志不得泄露 Zone ID');
    assert.ok(!/Bearer\s/i.test(serialized), '日志不得泄露 Bearer 片段');
    assert.ok(!serialized.includes('Authorization'), '日志不得泄露 Authorization 字样');
  }
});

test('服务层：并发请求合并（in-flight dedup）与容量上限 FIFO 淘汰', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const now = Date.parse('2026-12-25T10:00:00.000Z');

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const concurrent = stubAnalytics(async () => {
    await gate;
    return { ok: true, today: 4, last30: 8 };
  });
  const service = createCloudflareViews({
    db, config: serviceConfig(), analytics: concurrent.analytics, clock: () => now, ttlMs: 300000,
  });
  const pending = Array.from({ length: 5 }, () => service.getPageViews('/r/hot'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(concurrent.calls.length, 1, '同一缓存键未命中瞬间的并发请求共享一个上游 Promise');
  release();
  const results = await Promise.all(pending);
  for (const result of results) {
    assert.deepEqual({ ok: result.ok, today: result.today, last30: result.last30 }, { ok: true, today: 4, last30: 8 });
  }
  assert.equal(concurrent.calls.length, 1);
  await service.getPageViews('/r/hot');
  assert.equal(concurrent.calls.length, 1, '并发合并完成后结果进入缓存');

  const fifo = stubAnalytics((path) => ({ ok: true, today: Number(path.split('/').pop()), last30: 1 }));
  const fifoDb = openDb(':memory:');
  t.after(() => fifoDb.close());
  const fifoService = createCloudflareViews({
    db: fifoDb, config: serviceConfig(), analytics: fifo.analytics, clock: () => now, ttlMs: 300000, maxEntries: 3,
  });
  for (const path of ['/r/1', '/r/2', '/r/3']) await fifoService.getPageViews(path);
  assert.equal(fifo.calls.length, 3);
  await fifoService.getPageViews('/r/2');
  assert.equal(fifo.calls.length, 3, '容量内命中缓存');
  await fifoService.getPageViews('/r/4');
  assert.equal(fifo.calls.length, 4);
  await fifoService.getPageViews('/r/3');
  assert.equal(fifo.calls.length, 4, '最近插入条目仍在缓存');
  await fifoService.getPageViews('/r/1');
  assert.equal(fifo.calls.length, 5, '超限后按插入顺序淘汰最旧条目');
});

test('服务层：默认开启、独立开关审计、关闭/未配置/无效 PUBLIC_URL 不查上游且不占缓存', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const state = { enabled: true };
  const calls = [];
  const service = createCloudflareViews({
    db,
    config: serviceConfig(),
    analytics: {
      configStatus: () => ({ configured: state.enabled, hasPublicUrl: true, hasValidPublicUrl: true, missing: state.enabled ? [] : ['CLOUDFLARE_ZONE_ID'], host: 'reports.test' }),
      fetchPageViews: async (path) => { calls.push(path); return { ok: true, today: 1, last30: 2 }; },
    },
    clock: () => Date.parse('2026-12-25T10:00:00Z'),
  });
  assert.equal(service.isEnabled(), true, '无记录时默认开启');
  db.setMeta('cloudflare_purge_enabled', '1');
  service.setEnabled(false, 'admin');
  assert.equal(db.getMeta('cloudflare_views_enabled'), '0');
  assert.equal(db.getMeta('cloudflare_purge_enabled'), '1', '关闭访问统计不改变缓存刷新开关');
  const audit = db.get("SELECT * FROM audit WHERE action = 'settings.cloudflare.views' ORDER BY id DESC");
  assert.equal(audit.actor, 'admin');
  assert.equal(JSON.parse(audit.detail).enabled, false);
  const disabled = await service.getPageViews('/r/off');
  assert.equal(disabled.ok, false);
  assert.equal(disabled.status, 'disabled');
  assert.equal(calls.length, 0);
  service.setEnabled(true, 'admin');
  assert.equal(db.getMeta('cloudflare_views_enabled'), '1');
  const enabled = await service.getPageViews('/r/off');
  assert.equal(enabled.ok, true);
  assert.equal(calls.length, 1, '重新开启后立即查询，不沿用关闭期结果');

  // 真实客户端：未配置或非空无效 PUBLIC_URL 绝不查询，且不泄露原始值
  let fetchCalls = 0;
  const fetchSpy = async () => {
    fetchCalls++;
    return analyticsResponse([1], [1]);
  };
  const unconfigured = createCloudflareViews({
    db: openDb(':memory:'), config: serviceConfig({ publicUrl: '', cloudflare: { zoneId: '', apiToken: '' } }), fetchImpl: fetchSpy,
  });
  const noCreds = await unconfigured.getPageViews('/r/x');
  assert.equal(noCreds.status, 'unconfigured');
  assert.deepEqual(noCreds.missing, ['CLOUDFLARE_ZONE_ID', 'CLOUDFLARE_API_TOKEN']);
  assert.equal(fetchCalls, 0);

  const invalidDb = openDb(':memory:');
  const invalid = createCloudflareViews({
    db: invalidDb, config: serviceConfig({ publicUrl: 'https://user:verysecret@reports.test' }), fetchImpl: fetchSpy,
  });
  const invalidResult = await invalid.getPageViews('/r/x');
  assert.equal(invalidResult.ok, false);
  assert.equal(invalidResult.status, 'unconfigured');
  assert.deepEqual(invalidResult.missing, ['PUBLIC_URL']);
  assert.equal(fetchCalls, 0, '非空无效 PUBLIC_URL 判定不可用且不发起上游查询');
  assert.ok(!JSON.stringify(invalidResult).includes('verysecret'));
  assert.ok(!JSON.stringify(invalidResult).includes('https://'));
  invalidDb.close();
});

test('公开报告与资讯页面：默认隐藏占位、异步接口成功/空结果、nostore、缓存头与 ETag 回归、/s 短链跳转', async (t) => {
  const s = await setup(t, {
    script: (call) => {
      const path = call.variables.path;
      if (path.includes('%E8%AE%BF%E9%97%AE')) return analyticsResponse([2, 3], [5, 7]);
      return analyticsResponse([], []);
    },
  });
  const report = s.seedReport('访问统计-中文', { tags: '技术' });
  const reportEnc = encodeURIComponent(report.slug);
  const briefing = s.seedBriefing({ title: '公开资讯', brief_date: '2026-12-20' });
  const briefingEnc = encodeURIComponent(briefing.slug);

  const html = await s.get(`/r/${reportEnc}`);
  assert.equal(html.statusCode, 200, html.body);
  assert.equal(html.headers['cache-control'], PUBLIC_CC);
  assert.match(html.headers.etag, ETAG_RE);
  const block = pageViewsBlockOf(html.body);
  assert.ok(block, '公开报告页应渲染访问次数占位');
  assert.match(block, /data-page-views="\/r\/[^"]+\/views"/);
  assert.match(block, /\bhidden\b/);
  assert.match(block, /今日访问/);
  assert.match(block, /近 30 天访问/);
  const specBlock = html.body.match(/<dl class="spec">[\s\S]*?<\/dl>/)?.[0] || '';
  assert.ok(specBlock, '公开报告页保留 .spec 信息网格');
  assert.ok(!specBlock.includes('page-views'), '占位符不得插入 .spec 网格');
  const headerBlock = html.body.match(/<header class="doc-head">[\s\S]*?<\/header>/)?.[0] || '';
  assert.ok(headerBlock, '公开报告页保留文档头');
  const docDatesBlock = headerBlock.match(/<details class="doc-dates">[\s\S]*?<\/details>/)?.[0] || '';
  assert.ok(docDatesBlock, '报告页保留文档日期与站内更新时间摘要');
  assert.ok(headerBlock.indexOf(block) > headerBlock.indexOf(docDatesBlock), '报告页访问次数占位于文档日期摘要之后');
  assert.equal(s.calls.length, 0, 'HTML 渲染不得同步等待 Cloudflare 查询');
  const htmlAgain = await s.get(`/r/${reportEnc}`);
  assert.equal(htmlAgain.headers.etag, html.headers.etag, '占位符静态文案保证 ETag 稳定');
  const notModified = await s.get(`/r/${reportEnc}`, { headers: { 'if-none-match': html.headers.etag } });
  assert.equal(notModified.statusCode, 304);

  const shortRow = s.db.get('SELECT short_code FROM reports WHERE id = :id', { id: report.id });
  const shortRes = await s.get(`/s/${shortRow.short_code}`);
  assert.equal(shortRes.statusCode, 302);
  assert.equal(shortRes.headers.location, `/r/${reportEnc}`);
  const landed = await s.get(shortRes.headers.location);
  assert.ok(pageViewsBlockOf(landed.body).includes(`data-page-views="/r/${reportEnc}/views"`));

  const views = await s.get(`/r/${reportEnc}/views`);
  assert.equal(views.statusCode, 200);
  assert.equal(views.headers['cache-control'], 'no-store');
  assert.deepEqual(views.json(), { available: true, today: 5, last30: 12 });
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].variables.path, `/r/${reportEnc}`);
  assert.equal(s.calls[0].variables.zoneTag, 'zone_test_views');
  assert.equal(s.calls[0].variables.host, 'reports.test');
  const viewsAgain = await s.get(`/r/${reportEnc}/views`);
  assert.deepEqual(viewsAgain.json(), { available: true, today: 5, last30: 12 });
  assert.equal(s.calls.length, 1, '统计接口缓存命中不重复调用 Cloudflare');

  const briefingHtml = await s.get(`/briefings/${briefingEnc}`);
  assert.equal(briefingHtml.statusCode, 200, briefingHtml.body);
  assert.equal(briefingHtml.headers['cache-control'], PUBLIC_CC);
  assert.match(briefingHtml.headers.etag, ETAG_RE);
  assert.ok(!briefingHtml.body.includes('data-prose'), '资讯正文页没有 [data-prose] 守卫属性');
  const briefingBlock = pageViewsBlockOf(briefingHtml.body);
  assert.ok(briefingBlock, '公开资讯页应渲染访问次数占位');
  assert.match(briefingBlock, new RegExp(`data-page-views="/briefings/${briefingEnc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/views"`));
  assert.match(briefingBlock, /\bhidden\b/);
  assert.match(briefingHtml.body, /<header class="briefing-heading">/);
  const briefingMetaRow = briefingHtml.body.match(/<div class="briefing-meta"><span>AI 生成<\/span>[\s\S]*?<\/div><\/div>/)?.[0] || '';
  assert.ok(briefingMetaRow, '资讯页保留 AI 生成 / 上架方式 / 版本行');
  assert.ok(briefingMetaRow.includes(briefingBlock), '资讯页访问次数占位于 AI 生成 / 上架方式 / 版本的同一 .briefing-meta 行内');
  assert.match(briefingMetaRow, /<span>版本 [^<]*<\/span><div class="page-views"/, '资讯页访问次数位于版本文字右侧');
  assert.equal(s.calls.length, 1, '资讯 HTML 渲染不触发上游查询');
  const briefingMod = await s.get(`/briefings/${briefingEnc}`, { headers: { 'if-none-match': briefingHtml.headers.etag } });
  assert.equal(briefingMod.statusCode, 304);

  const briefingViews = await s.get(`/briefings/${briefingEnc}/views`);
  assert.equal(briefingViews.statusCode, 200);
  assert.equal(briefingViews.headers['cache-control'], 'no-store');
  assert.deepEqual(briefingViews.json(), { available: true, today: 0, last30: 0 }, '成功空结果按 0 展示');
  assert.equal(s.calls.length, 2);
  assert.equal(s.calls[1].variables.path, `/briefings/${briefingEnc}`);
  const briefingViewsAgain = await s.get(`/briefings/${briefingEnc}/views`);
  assert.deepEqual(briefingViewsAgain.json(), { available: true, today: 0, last30: 0 });
  assert.equal(s.calls.length, 2);
});

test('排除页面与边界：目录/筛选/历史/原稿/预览/私密/草稿/未上架无占位；非公开对象 /views 统一 404+nostore 且不查上游', async (t) => {
  const s = await setup(t);
  const pub = s.seedReport('公开报告', { tags: '技术' });
  const pubEnc = encodeURIComponent(pub.slug);
  const next = s.addVersion(pub, '# 公开报告\n\n第二版正文。\n');
  const v1 = s.db.get('SELECT id FROM versions WHERE report_id = :id AND seq = 1', { id: pub.id });
  s.app.store.setVersionVisible(v1.id, true, 'test');
  const groupId = s.app.store.saveGroup({ title: '访问分组', slug: 'views-group' }, 'test');
  s.app.store.setReportGroup(pub.id, groupId, 1, 'test');
  const second = s.seedReport('同组报告');
  s.app.store.setReportGroup(second.id, groupId, 1, 'test');

  const priv = s.seedReport('私密报告', { visibility: 'private', password: 'private-pass-123' });
  const privEnc = encodeURIComponent(priv.slug);
  const draft = s.seedReport('草稿报告', { publish: false });
  const draftEnc = encodeURIComponent(draft.slug);
  const unpub = s.seedReport('下架报告');
  s.app.store.setStatus(unpub.id, 'unpublished', 'test');
  const unpubEnc = encodeURIComponent(unpub.slug);

  const pubBrief = s.seedBriefing({ title: '公开资讯', brief_date: '2026-12-20' });
  const pubBriefEnc = encodeURIComponent(pubBrief.slug);
  const unpubBrief = s.seedBriefing({ title: '下架资讯', brief_date: '2026-12-21' });
  const unpubBriefRow = s.unpublishBriefing(unpubBrief.id);
  const unpubBriefEnc = encodeURIComponent(unpubBriefRow.slug);
  const pendingBrief = s.seedBriefing({ title: '待审资讯', brief_date: '2026-12-22', publish: false });

  // 私有解锁 Cookie 与管理员会话
  const unlock = await s.get(`/r/${privEnc}`);
  assert.equal(unlock.statusCode, 200);
  assert.equal(unlock.headers['cache-control'], 'private, no-store');
  assert.ok(!unlock.body.includes('data-page-views'), '私密口令页不得渲染访问次数占位');
  const unlockPost = await s.app.inject({
    method: 'POST', url: `/r/${privEnc}/unlock`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'password=private-pass-123',
  });
  assert.equal(unlockPost.statusCode, 303, unlockPost.body);
  const unlockCookie = unlockPost.cookies.find((c) => c.name.startsWith('rs_u'));
  assert.ok(unlockCookie);
  const unlockCookies = { [unlockCookie.name]: unlockCookie.value };
  const unlockedPage = await s.get(`/r/${privEnc}`, { cookies: unlockCookies });
  assert.equal(unlockedPage.statusCode, 200);
  assert.equal(unlockedPage.headers['cache-control'], 'private, no-store');
  assert.ok(!unlockedPage.body.includes('data-page-views'), '已解锁私密报告不得渲染访问次数占位');

  const adminPriv = await s.getAdmin(`/r/${privEnc}`);
  assert.equal(adminPriv.statusCode, 200);
  assert.equal(adminPriv.headers['cache-control'], 'private, no-store');
  assert.ok(!adminPriv.body.includes('data-page-views'), '管理员查看私密报告不得渲染占位');
  const adminDraft = await s.getAdmin(`/r/${draftEnc}`);
  assert.equal(adminDraft.statusCode, 200);
  assert.equal(adminDraft.headers['cache-control'], 'private, no-store');
  assert.ok(!adminDraft.body.includes('data-page-views'), '后台预览草稿不得渲染占位');
  const adminUnpub = await s.getAdmin(`/r/${unpubEnc}`);
  assert.equal(adminUnpub.statusCode, 200);
  assert.ok(!adminUnpub.body.includes('data-page-views'), '管理员查看未上架报告不得渲染占位');

  // 历史版本、raw.md 与后台草稿预览
  const history = await s.get(`/r/${pubEnc}/v/1`);
  assert.equal(history.statusCode, 200);
  assert.ok(!history.body.includes('data-page-views'), '历史版本不得渲染占位');
  const raw = await s.get(`/r/${pubEnc}/raw.md`);
  assert.equal(raw.statusCode, 200);
  assert.ok(!raw.body.includes('data-page-views'));
  const rawHistory = await s.get(`/r/${pubEnc}/v/1/raw.md`);
  assert.equal(rawHistory.statusCode, 200);
  assert.ok(!rawHistory.body.includes('data-page-views'));
  const draftRow = s.app.store.createDraft({
    sourceName: 'preview.md', raw: '# 预览草稿\n\n正文内容。', origin: 'web', actor: 'test',
    overrides: { target: 'new', title: '预览草稿', slug: 'preview-draft', category: 'external', visibility: 'public' },
  });
  const draftPreview = await s.getAdmin(`/admin/drafts/${draftRow.id}/preview`);
  assert.equal(draftPreview.statusCode, 200, draftPreview.body);
  assert.ok(!draftPreview.body.includes('data-page-views'), '后台草稿预览不得渲染占位');

  // 目录页、筛选、搜索、分组与列表
  const excludedPages = [
    '/',
    '/?q=%E5%85%AC%E5%BC%80',
    '/?cat=external',
    '/?tag=%E6%8A%80%E6%9C%AF',
    '/g/views-group',
    '/briefings',
    '/briefings?q=%E8%B5%84%E8%AE%AF',
    '/briefings?tag=%E6%8A%80%E6%9C%AF',
  ];
  for (const url of excludedPages) {
    const res = await s.get(url);
    assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
    assert.ok(!res.body.includes('data-page-views'), `${url} 不得渲染访问次数占位`);
    assert.doesNotMatch(res.body, /\/views["']/, `${url} 不得输出统计接口路径`);
  }
  const adminBriefing = await s.getAdmin(`/admin/briefings/${pubBrief.id}`);
  assert.equal(adminBriefing.statusCode, 200);
  assert.ok(!adminBriefing.body.includes('data-page-views'));
  const pendingAdmin = await s.getAdmin(`/admin/briefings/${pendingBrief.id}`);
  assert.equal(pendingAdmin.statusCode, 200);
  assert.ok(!pendingAdmin.body.includes('data-page-views'), '资讯后台预览不得渲染占位');

  // 非公开/不存在对象的 /views 统一 404 + no-store，且管理员态与解锁 Cookie 也不放宽
  s.resetCalls();
  const admin = await s.login();
  const notFoundCases = [
    ['不存在报告', '/r/no-such-report/views', {}],
    ['不存在资讯', '/briefings/no-such-briefing/views', {}],
    ['草稿报告匿名', `/r/${draftEnc}/views`, {}],
    ['草稿报告管理员', `/r/${draftEnc}/views`, { cookies: admin.cookies }],
    ['未上架报告匿名', `/r/${unpubEnc}/views`, {}],
    ['未上架报告管理员', `/r/${unpubEnc}/views`, { cookies: admin.cookies }],
    ['私密报告匿名', `/r/${privEnc}/views`, {}],
    ['私密报告已解锁 Cookie', `/r/${privEnc}/views`, { cookies: unlockCookies }],
    ['私密报告管理员', `/r/${privEnc}/views`, { cookies: admin.cookies }],
    ['不存在报告管理员', '/r/no-such-report/views', { cookies: admin.cookies }],
    ['未上架资讯匿名', `/briefings/${unpubBriefEnc}/views`, {}],
    ['未上架资讯管理员', `/briefings/${unpubBriefEnc}/views`, { cookies: admin.cookies }],
    ['不存在资讯管理员', '/briefings/no-such-briefing/views', { cookies: admin.cookies }],
  ];
  if (pendingBrief.slug) {
    const pendingEnc = encodeURIComponent(pendingBrief.slug);
    notFoundCases.push(['待审资讯匿名', `/briefings/${pendingEnc}/views`, {}]);
    notFoundCases.push(['待审资讯管理员', `/briefings/${pendingEnc}/views`, { cookies: admin.cookies }]);
  }
  for (const [label, url, opts] of notFoundCases) {
    const res = await s.get(url, opts);
    assert.equal(res.statusCode, 404, `${label}: ${res.body}`);
    assert.equal(res.headers['cache-control'], 'no-store', label);
    assert.deepEqual(res.json(), { error: 'Not Found' }, `${label} 不返回异常细节`);
  }
  assert.equal(s.calls.length, 0, '非公开/不存在对象及关闭态均不查询 Cloudflare');

  // 管理员会话访问公开对象的 /views 正常
  const adminPublicViews = await s.get(`/r/${pubEnc}/views`, { cookies: admin.cookies });
  assert.equal(adminPublicViews.statusCode, 200);
  assert.equal(adminPublicViews.headers['cache-control'], 'no-store');
  assert.equal(adminPublicViews.json().available, true);
  const pubBriefViews = await s.get(`/briefings/${pubBriefEnc}/views`);
  assert.equal(pubBriefViews.statusCode, 200);
  assert.equal(pubBriefViews.headers['cache-control'], 'no-store');
});

test('统计接口不受 ADMIN_ALLOWED_IPS 白名单影响且所有响应 no-store', async (t) => {
  const s = await setup(t, { config: { adminAllowedIps: ['127.0.0.1'] } });
  const report = s.seedReport('白名单报告');
  const reportEnc = encodeURIComponent(report.slug);
  const briefing = s.seedBriefing({ title: '白名单资讯', brief_date: '2026-12-20' });
  const briefingEnc = encodeURIComponent(briefing.slug);

  assert.equal((await s.get('/admin/login', { remoteAddress: '203.0.113.77' })).statusCode, 404, '白名单仅拦截后台/API');
  const views = await s.get(`/r/${reportEnc}/views`, { remoteAddress: '203.0.113.77' });
  assert.equal(views.statusCode, 200, views.body);
  assert.equal(views.headers['cache-control'], 'no-store');
  assert.equal(views.json().available, true);
  const briefingViews = await s.get(`/briefings/${briefingEnc}/views`, { remoteAddress: '203.0.113.198' });
  assert.equal(briefingViews.statusCode, 200, briefingViews.body);
  assert.equal(briefingViews.headers['cache-control'], 'no-store');
  assert.equal(briefingViews.json().available, true);
});

test('统计接口限流 429 分支强制 no-store 且不触发上游查询', async (t) => {
  // publicThrottle 提前拒绝：路由处理函数未执行
  const pub = await setup(t, { config: { publicRatePerMin: 1 } });
  const pubReport = pub.seedReport('限流公开报告');
  const pubReport2 = pub.seedReport('限流第二报告');
  const pubBrief = pub.seedBriefing({ title: '限流公开资讯', brief_date: '2026-12-20' });
  const pubBrief2 = pub.seedBriefing({ title: '限流第二资讯', brief_date: '2026-12-21' });
  const pubReportEnc = encodeURIComponent(pubReport.slug);
  const pubReport2Enc = encodeURIComponent(pubReport2.slug);
  const pubBriefEnc = encodeURIComponent(pubBrief.slug);
  const pubBrief2Enc = encodeURIComponent(pubBrief2.slug);

  const reportIp = '198.51.100.11';
  const firstReport = await pub.get(`/r/${pubReportEnc}/views`, { remoteAddress: reportIp });
  assert.equal(firstReport.statusCode, 200, firstReport.body);
  assert.equal(firstReport.headers['cache-control'], 'no-store');
  assert.equal(pub.calls.length, 1);
  const limitedReport = await pub.get(`/r/${pubReport2Enc}/views`, { remoteAddress: reportIp });
  assert.equal(limitedReport.statusCode, 429, limitedReport.body);
  assert.equal(limitedReport.headers['cache-control'], 'no-store', '公开限流 429 必须 no-store');
  assert.equal(pub.calls.length, 1, '公开限流 429 不得查询 Cloudflare');

  const briefIp = '198.51.100.12';
  const firstBrief = await pub.get(`/briefings/${pubBriefEnc}/views`, { remoteAddress: briefIp });
  assert.equal(firstBrief.statusCode, 200, firstBrief.body);
  assert.equal(firstBrief.headers['cache-control'], 'no-store');
  assert.equal(pub.calls.length, 2);
  const limitedBrief = await pub.get(`/briefings/${pubBrief2Enc}/views`, { remoteAddress: briefIp });
  assert.equal(limitedBrief.statusCode, 429, limitedBrief.body);
  assert.equal(limitedBrief.headers['cache-control'], 'no-store', '公开限流 429 必须 no-store');
  assert.equal(pub.calls.length, 2, '公开限流 429 不得查询 Cloudflare');

  // 全站兜底限流提前拒绝：错误处理器生成 HTML 429 时也不能落入默认 no-cache 分支
  const global = await setup(t, { config: { globalRatePerMin: 1 } });
  const gReport = global.seedReport('全局限流报告');
  const gBrief = global.seedBriefing({ title: '全局限流资讯', brief_date: '2026-12-20' });
  const gReportEnc = encodeURIComponent(gReport.slug);
  const gBriefEnc = encodeURIComponent(gBrief.slug);

  const globalReportIp = '198.51.100.21';
  assert.equal((await global.get('/healthz', { remoteAddress: globalReportIp })).statusCode, 200);
  const globalLimitedReport = await global.get(`/r/${gReportEnc}/views`, { remoteAddress: globalReportIp });
  assert.equal(globalLimitedReport.statusCode, 429, globalLimitedReport.body);
  assert.equal(globalLimitedReport.headers['cache-control'], 'no-store', '全局限流 429 必须 no-store');
  assert.equal(global.calls.length, 0, '全局限流 429 不得查询 Cloudflare');

  const globalBriefIp = '198.51.100.22';
  assert.equal((await global.get('/healthz', { remoteAddress: globalBriefIp })).statusCode, 200);
  const globalLimitedBrief = await global.get(`/briefings/${gBriefEnc}/views`, { remoteAddress: globalBriefIp });
  assert.equal(globalLimitedBrief.statusCode, 429, globalLimitedBrief.body);
  assert.equal(globalLimitedBrief.headers['cache-control'], 'no-store', '全局限流 429 必须 no-store');
  assert.equal(global.calls.length, 0, '全局限流 429 不得查询 Cloudflare');
});

test('失败降级：上游错误/超时/未配置/无效 PUBLIC_URL 时内容页缓存与 ETag 不变、隐藏且无异常文案、日志脱敏', async (t) => {
  let now = Date.parse('2026-12-25T10:00:00.000Z');
  const s = await setup(t, { clock: () => now, negativeTtlMs: 1000, timeoutMs: 25 });
  const report = s.seedReport('降级报告');
  const reportEnc = encodeURIComponent(report.slug);
  const html = await s.get(`/r/${reportEnc}`);
  assert.equal(html.statusCode, 200);
  const etag = html.headers.etag;
  assert.match(etag, ETAG_RE);
  assert.equal(html.headers['cache-control'], PUBLIC_CC);
  assert.ok(pageViewsBlockOf(html.body).includes('hidden'));
  assert.equal(s.calls.length, 0);

  const token = 'cf-secret-token';
  const zone = 'zone_test_views';
  s.setScript(async () => { throw new Error(`upstream failed ${token} ${zone} Authorization: Bearer ${token}`); });
  const failed = await s.get(`/r/${reportEnc}/views`);
  assert.equal(failed.statusCode, 200, '上游失败返回 200 + available:false');
  assert.equal(failed.headers['cache-control'], 'no-store');
  assert.deepEqual(failed.json(), { available: false });
  assert.equal(s.calls.length, 1);
  const failedAgain = await s.get(`/r/${reportEnc}/views`);
  assert.deepEqual(failedAgain.json(), { available: false });
  assert.equal(s.calls.length, 1, '失败短负缓存生效');
  const logsText = s.logs.join('\n');
  assert.ok(!logsText.includes(token), '服务日志不得泄露 Token');
  assert.ok(!logsText.includes(zone), '服务日志不得泄露 Zone ID');
  assert.ok(!/Bearer\s/i.test(logsText), '服务日志不得泄露 Bearer 片段');
  assert.ok(!logsText.includes('Authorization'), '服务日志不得泄露 Authorization');

  const afterFail = await s.get(`/r/${reportEnc}`);
  assert.equal(afterFail.statusCode, 200);
  assert.equal(afterFail.headers['cache-control'], PUBLIC_CC);
  assert.equal(afterFail.headers.etag, etag, '上游失败不改变内容页 ETag');
  assert.equal(afterFail.body, html.body, '上游失败不改变内容页响应体');
  const block = pageViewsBlockOf(afterFail.body);
  assert.match(block, /\bhidden\b/);
  for (const forbidden of ['错误', '异常', '加载失败', '—', '重试']) {
    assert.ok(!block.includes(forbidden), `访问次数占位不得包含异常文案：${forbidden}`);
  }
  const still304 = await s.get(`/r/${reportEnc}`, { headers: { 'if-none-match': etag } });
  assert.equal(still304.statusCode, 304);

  // 负缓存过期且上游恢复后重新显示
  now += 1000;
  s.setScript(() => analyticsResponse([4], [9]));
  const recovered = await s.get(`/r/${reportEnc}/views`);
  assert.deepEqual(recovered.json(), { available: true, today: 4, last30: 9 });
  assert.equal(s.calls.length, 2);

  // 超时：上游挂起，统计接口短超时返回 available:false，内容页保持可用
  const hanging = await setup(t, { timeoutMs: 25 });
  const hReport = hanging.seedReport('超时报告');
  const hEnc = encodeURIComponent(hReport.slug);
  hanging.setScript(() => new Promise(() => {}));
  const started = Date.now();
  const timedOut = await hanging.get(`/r/${hEnc}/views`);
  assert.equal(timedOut.statusCode, 200);
  assert.equal(timedOut.headers['cache-control'], 'no-store');
  assert.deepEqual(timedOut.json(), { available: false });
  assert.ok(Date.now() - started < 1000, '短超时快速返回');
  const hPage = await hanging.get(`/r/${hEnc}`);
  assert.equal(hPage.statusCode, 200);
  assert.equal(hPage.headers['cache-control'], PUBLIC_CC);
  assert.match(hPage.headers.etag, ETAG_RE);
  assert.equal(hanging.calls.length, 1);

  // 未配置凭据：不查上游，接口 available:false + no-store
  const unconfigured = await setup(t, { config: { cloudflare: { zoneId: '', apiToken: 'cf-secret-token' } } });
  const uReport = unconfigured.seedReport('未配置报告');
  const uEnc = encodeURIComponent(uReport.slug);
  const uPage = await unconfigured.get(`/r/${uEnc}`);
  assert.equal(uPage.statusCode, 200);
  assert.equal(uPage.headers['cache-control'], PUBLIC_CC);
  assert.match(uPage.headers.etag, ETAG_RE);
  const uViews = await unconfigured.get(`/r/${uEnc}/views`);
  assert.equal(uViews.statusCode, 200);
  assert.equal(uViews.headers['cache-control'], 'no-store');
  assert.deepEqual(uViews.json(), { available: false });
  assert.equal(unconfigured.calls.length, 0);
  assert.ok(!unconfigured.logs.join('\n').includes('cf-secret-token'));

  // 非空但无效 PUBLIC_URL（含内嵌凭据）：不查上游、不泄露原始值
  const invalid = await setup(t, { config: { publicUrl: 'https://user:topsecret@reports.test' } });
  const iReport = invalid.seedReport('无效地址报告');
  const iEnc = encodeURIComponent(iReport.slug);
  const iPage = await invalid.get(`/r/${iEnc}`);
  assert.equal(iPage.statusCode, 200);
  assert.equal(iPage.headers['cache-control'], PUBLIC_CC);
  const iViews = await invalid.get(`/r/${iEnc}/views`);
  assert.equal(iViews.statusCode, 200);
  assert.equal(iViews.headers['cache-control'], 'no-store');
  assert.deepEqual(iViews.json(), { available: false });
  assert.equal(invalid.calls.length, 0, '无效 PUBLIC_URL 不得静默省略 host 过滤发起查询');
  assert.ok(!invalid.logs.join('\n').includes('topsecret'));
  assert.ok(!iViews.body.includes('topsecret'));
  assert.ok(!iViews.body.includes('user:'));
});

test('后台独立开关：默认开启、与缓存刷新互不覆盖、关闭立即生效与重开恢复、CSRF/415/审计', async (t) => {
  const s = await setup(t);
  const report = s.seedReport('开关报告');
  const reportEnc = encodeURIComponent(report.slug);
  const briefing = s.seedBriefing({ title: '开关资讯', brief_date: '2026-12-20' });
  const briefingEnc = encodeURIComponent(briefing.slug);
  const admin = await s.login();

  assert.notEqual(s.db.getMeta('cloudflare_views_enabled'), '0', '无记录默认开启');
  const settings = await s.getAdmin('/admin/settings');
  assert.equal(settings.statusCode, 200);
  assert.match(settings.body, /id="cloudflare"/);
  assert.match(settings.body, /Cloudflare 缓存刷新/);
  assert.match(settings.body, /action="\/admin\/settings\/cloudflare"/);
  assert.match(settings.body, /action="\/admin\/settings\/cloudflare\/views"/);
  assert.match(settings.body, /访问统计/);
  assert.match(settings.body, /启用 Cloudflare 访问统计/);
  assert.match(settings.body, /访问统计开关：<span class="badge ok">已开启<\/span>/);
  assert.match(settings.body, /Zone → Analytics → Read/);
  assert.ok(!settings.body.includes('cf-secret-token'));
  assert.ok(!settings.body.includes('zone_test_views'));

  const oldHtml = (await s.get(`/r/${reportEnc}`)).body;
  assert.ok(oldHtml.includes('data-page-views'));
  const initialViews = await s.get(`/r/${reportEnc}/views`);
  assert.equal(initialViews.statusCode, 200);
  assert.deepEqual(initialViews.json(), { available: true, today: 2, last30: 5 });
  assert.equal(s.calls.length, 1);

  // 关闭缓存刷新不应影响访问统计
  const purgeOff = await s.post('/admin/settings/cloudflare', {});
  assert.equal(purgeOff.statusCode, 303);
  assert.equal(purgeOff.headers.location, '/admin/settings#cloudflare');
  assert.match(s.flashOf(purgeOff).text, /缓存刷新已关闭/);
  assert.equal(s.db.getMeta('cloudflare_purge_enabled'), '0');
  assert.notEqual(s.db.getMeta('cloudflare_views_enabled'), '0');
  const viewsWithPurgeOff = await s.get(`/r/${reportEnc}/views`);
  assert.equal(viewsWithPurgeOff.statusCode, 200);
  assert.equal(viewsWithPurgeOff.json().available, true, '缓存刷新关闭不影响访问统计查询');

  // 关闭访问统计：不误改缓存刷新，返回 303 + flash + 审计
  const viewsOff = await s.post('/admin/settings/cloudflare/views', {});
  assert.equal(viewsOff.statusCode, 303);
  assert.equal(viewsOff.headers.location, '/admin/settings#cloudflare');
  assert.match(s.flashOf(viewsOff).text, /访问统计已关闭/);
  assert.equal(s.db.getMeta('cloudflare_views_enabled'), '0');
  assert.equal(s.db.getMeta('cloudflare_purge_enabled'), '0', '操作访问统计开关不得误改缓存刷新开关');
  const viewAudit = s.auditRows('settings.cloudflare.views')[0];
  assert.equal(viewAudit.actor, 'admin');
  assert.equal(JSON.parse(viewAudit.detail).enabled, false);
  const auditPage = await s.getAdmin('/admin/audit');
  assert.match(auditPage.body, /修改 Cloudflare 访问统计开关/);

  // 关闭后新渲染内容页无占位；统计接口直接 404+no-store 不查上游
  const disabledPage = await s.get(`/r/${reportEnc}`);
  assert.equal(disabledPage.statusCode, 200);
  assert.equal(disabledPage.headers['cache-control'], PUBLIC_CC);
  assert.ok(!disabledPage.body.includes('data-page-views'), '关闭后新渲染内容页不渲染占位');
  assert.doesNotMatch(disabledPage.body, /\/views["']/);
  const disabledBrief = await s.get(`/briefings/${briefingEnc}`);
  assert.equal(disabledBrief.statusCode, 200);
  assert.ok(!disabledBrief.body.includes('data-page-views'), '关闭后资讯页不渲染占位');
  const oldSnapshot = pageViewsBlockOf(oldHtml);
  assert.match(oldSnapshot, /\bhidden\b/, '关闭前已缓存的旧 HTML 占位仍默认隐藏');

  s.resetCalls();
  for (const url of [`/r/${reportEnc}/views`, `/briefings/${briefingEnc}/views`]) {
    const res = await s.get(url);
    assert.equal(res.statusCode, 404, url);
    assert.equal(res.headers['cache-control'], 'no-store', url);
    assert.deepEqual(res.json(), { error: 'Not Found' }, url);
  }
  assert.equal(s.calls.length, 0, '关闭后统计接口不查询 Cloudflare');

  // 操作缓存刷新开关也不应覆盖已关闭的访问统计
  const purgeOn = await s.post('/admin/settings/cloudflare', { enabled: '1' });
  assert.equal(purgeOn.statusCode, 303);
  assert.match(s.flashOf(purgeOn).text, /缓存刷新已开启/);
  assert.equal(s.db.getMeta('cloudflare_purge_enabled'), '1');
  assert.equal(s.db.getMeta('cloudflare_views_enabled'), '0', '缓存刷新开关不得误改访问统计开关');
  const settingsOff = await s.getAdmin('/admin/settings');
  assert.match(settingsOff.body, /访问统计开关：<span class="badge warn">已关闭<\/span>/);

  // 重新开启立即恢复
  const viewsOn = await s.post('/admin/settings/cloudflare/views', { enabled: '1' });
  assert.equal(viewsOn.statusCode, 303);
  assert.equal(viewsOn.headers.location, '/admin/settings#cloudflare');
  assert.match(s.flashOf(viewsOn).text, /访问统计已开启/);
  assert.equal(s.db.getMeta('cloudflare_views_enabled'), '1');
  assert.equal(s.db.getMeta('cloudflare_purge_enabled'), '1');
  assert.equal(JSON.parse(s.auditRows('settings.cloudflare.views')[0].detail).enabled, true);
  const restoredViews = await s.get(`/r/${reportEnc}/views`);
  assert.equal(restoredViews.statusCode, 200);
  assert.equal(restoredViews.headers['cache-control'], 'no-store');
  assert.equal(restoredViews.json().available, true);
  const restoredPage = await s.get(`/r/${reportEnc}`);
  assert.ok(restoredPage.body.includes('data-page-views'), '重新开启后新渲染内容页恢复占位');

  // 鉴权、同源、CSRF 与 multipart 415 不写入数据/审计
  const auditCount = s.auditRows('settings.cloudflare.views').length;
  const anon = await s.app.inject({
    method: 'POST', url: '/admin/settings/cloudflare/views',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'enabled=0',
  });
  assert.equal(anon.statusCode, 401);
  const crossOrigin = await s.post('/admin/settings/cloudflare/views', { enabled: '0' }, { headers: { origin: 'https://evil.test' } });
  assert.equal(crossOrigin.statusCode, 403);
  const noCsrf = await s.post('/admin/settings/cloudflare/views', { enabled: '0' }, { omitCsrf: true });
  assert.equal(noCsrf.statusCode, 403);
  const wrongCsrf = await s.app.inject({
    method: 'POST', url: '/admin/settings/cloudflare/views', cookies: admin.cookies,
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '_csrf=wrong&enabled=0',
  });
  assert.equal(wrongCsrf.statusCode, 403);
  const multipart = (csrfPart) => s.app.inject({
    method: 'POST', url: '/admin/settings/cloudflare/views', cookies: admin.cookies,
    headers: { 'content-type': 'multipart/form-data; boundary=----cf', origin: 'https://reports.test' },
    payload: `${csrfPart ? `------cf\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${csrfPart}\r\n` : ''}------cf--\r\n`,
  });
  for (const res of [await multipart(''), await multipart('wrong')]) {
    assert.equal(res.statusCode, 415, res.body);
    assert.match(res.headers['content-type'], /^text\/plain/);
  }
  assert.equal(s.db.getMeta('cloudflare_views_enabled'), '1');
  assert.equal(s.auditRows('settings.cloudflare.views').length, auditCount);
});

test('前端 site.js：独立 IIFE 在无 [data-prose] 的资讯页也会执行，成功填充千分位数字，失败静默隐藏', async () => {
  const script = readFileSync(new URL('../public/js/site.js', import.meta.url), 'utf8');
  assert.ok(script.includes('// 公开内容页访问次数'), '脚本包含访问次数独立 IIFE');
  const makeNode = (endpoint) => {
    const today = { textContent: '' };
    const last30 = { textContent: '' };
    const attrs = { 'data-page-views': endpoint };
    return {
      hidden: true,
      getAttribute: (name) => (Object.hasOwn(attrs, name) ? attrs[name] : null),
      querySelector: (sel) => (sel === '[data-views-today]' ? today : sel === '[data-views-last30]' ? last30 : null),
      _today: today,
      _last30: last30,
    };
  };
  const settle = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const run = ({ nodes = [], fetchImpl, prose = null }) => {
    const timers = [];
    const fetchCalls = [];
    const errors = [];
    const queried = [];
    const document = {
      documentElement: {
        getAttribute: () => null, setAttribute() {}, style: { setProperty() {} },
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      },
      currentScript: null,
      querySelector: (sel) => { queried.push(sel); return sel === '[data-prose]' ? prose : null; },
      querySelectorAll: (sel) => (sel === '[data-page-views]' ? nodes : []),
      addEventListener() {},
      dispatchEvent() {},
    };
    const context = {
      document,
      window: {
        matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
        addEventListener() {}, innerWidth: 1024, innerHeight: 768,
      },
      localStorage: { getItem: () => null, setItem() {} },
      location: { href: 'https://reports.test/', origin: 'https://reports.test', assign() {} },
      fetch: async (url, opts) => { fetchCalls.push({ url, opts }); return fetchImpl(url, opts); },
      AbortController: class {
        constructor() { this.signal = { aborted: false }; }
        abort() { this.signal.aborted = true; }
      },
      setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, cleared: false }); return id; },
      clearTimeout: (id) => { const timer = timers.find((item) => item.id === id); if (timer) timer.cleared = true; },
      console: { error: (...args) => errors.push(args), warn: (...args) => errors.push(args), log() {} },
      getComputedStyle: () => ({ position: 'static', getPropertyValue: () => '' }),
    };
    runInNewContext(script, context);
    return { timers, fetchCalls, errors, queried };
  };
  const okJson = (body) => ({ ok: true, status: 200, async json() { return body; } });
  const notOk = (status) => ({ ok: false, status, async json() { return {}; } });

  // 报告页成功：千分位显示并移除 hidden，验证 credentials/cache/timeout
  const reportNode = makeNode('/r/%E4%B8%AD%E6%96%87/views');
  const reportRun = run({
    nodes: [reportNode],
    fetchImpl: async () => okJson({ available: true, today: 1234, last30: 567890 }),
  });
  assert.equal(reportNode.hidden, true, '初始默认隐藏');
  await settle();
  assert.equal(reportRun.fetchCalls.length, 1);
  assert.equal(reportRun.fetchCalls[0].url, '/r/%E4%B8%AD%E6%96%87/views');
  assert.equal(reportRun.fetchCalls[0].opts.credentials, 'same-origin');
  assert.equal(reportRun.fetchCalls[0].opts.cache, 'no-store');
  assert.ok(reportRun.fetchCalls[0].opts.signal, '携带中止信号超时兜底');
  assert.equal(reportNode.hidden, false);
  assert.equal(reportNode._today.textContent, (1234).toLocaleString('zh-CN'));
  assert.equal(reportNode._last30.textContent, (567890).toLocaleString('zh-CN'));
  assert.equal(reportRun.errors.length, 0);
  assert.equal(reportRun.timers[0].ms, 6000);
  assert.equal(reportRun.timers[0].cleared, true, '成功后清理超时定时器');

  // 资讯页无 [data-prose]（prose 查询返回 null），独立 IIFE 仍执行；成功空结果按 0 展示
  const briefNode = makeNode('/briefings/morning-brief/views');
  const briefRun = run({
    nodes: [briefNode],
    prose: null,
    fetchImpl: async () => okJson({ available: true, today: 0, last30: 0 }),
  });
  assert.ok(briefRun.queried.includes('[data-prose]'));
  await settle();
  assert.equal(briefRun.fetchCalls.length, 1);
  assert.equal(briefNode.hidden, false);
  assert.equal(briefNode._today.textContent, '0');
  assert.equal(briefNode._last30.textContent, '0');
  assert.equal(briefRun.errors.length, 0);

  // 各类失败：保持 hidden、无异常文案、不打印错误
  const failureCases = [
    ['404', async () => notOk(404)],
    ['429', async () => notOk(429)],
    ['500', async () => notOk(500)],
    ['available:false', async () => okJson({ available: false })],
    ['非法 JSON', async () => ({ ok: true, status: 200, async json() { throw new SyntaxError('bad json'); } })],
    ['网络异常', async () => { throw new Error('network'); }],
    ['负数计数', async () => okJson({ available: true, today: -1, last30: 2 })],
    ['字符串计数', async () => okJson({ available: true, today: '3', last30: 2 })],
    ['小数计数', async () => okJson({ available: true, today: 1.5, last30: 2 })],
    ['不安全整数', async () => okJson({ available: true, today: Number.MAX_SAFE_INTEGER + 1, last30: 2 })],
    ['缺少 last30', async () => okJson({ available: true, today: 1 })],
  ];
  for (const [label, fetchImpl] of failureCases) {
    const node = makeNode('/r/demo/views');
    const result = run({ nodes: [node], fetchImpl });
    await settle();
    assert.equal(node.hidden, true, label);
    assert.equal(node._today.textContent, '', label);
    assert.equal(node._last30.textContent, '', label);
    assert.equal(result.errors.length, 0, `${label} 不输出错误日志`);
  }

  // 非白名单/跨站端点不发起请求
  for (const endpoint of [
    'https://evil.test/r/x/views', '/api/r/x/views', '/r/x/views?x=1',
    '/r/a/b/views', '/briefings/x/views#f', '/r/x\\y/views',
  ]) {
    const node = makeNode(endpoint);
    const result = run({ nodes: [node], fetchImpl: async () => okJson({ available: true, today: 1, last30: 1 }) });
    await settle();
    assert.equal(result.fetchCalls.length, 0, endpoint);
    assert.equal(node.hidden, true, endpoint);
    assert.equal(result.errors.length, 0, endpoint);
  }

  // 目录页/排除页没有占位节点：零请求、零定时器
  const emptyRun = run({ nodes: [], fetchImpl: async () => { throw new Error('不应调用'); } });
  await settle();
  assert.equal(emptyRun.fetchCalls.length, 0);
  assert.equal(emptyRun.timers.length, 0);

  // 超时：触发 6 秒定时器后静默保持隐藏并中止请求
  const timeoutNode = makeNode('/r/slow/views');
  const timeoutRun = run({ nodes: [timeoutNode], fetchImpl: () => new Promise(() => {}) });
  await settle();
  assert.equal(timeoutRun.fetchCalls.length, 1);
  assert.equal(timeoutRun.timers[0].ms, 6000);
  timeoutRun.timers[0].fn();
  await settle();
  assert.equal(timeoutNode.hidden, true, '超时后保持隐藏');
  assert.equal(timeoutNode._today.textContent, '');
  assert.equal(timeoutRun.fetchCalls[0].opts.signal.aborted, true, '超时中止请求');
  assert.equal(timeoutRun.errors.length, 0);
});
