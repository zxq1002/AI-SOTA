import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp, computeAssetVersion, safeNext } from '../src/app.js';
import { createStore, UserError } from '../src/services/store.js';
import { NEW_WINDOW_MS, isNewReport, isHotReport, reportBadges } from '../src/views/report-badges.js';
import { dashboardPage, reportAdminPage } from '../src/views/admin.js';
import { undoV31 } from './helpers/undo-migrations.js';

const BADGE_MARKERS = ['report-new.svg', 'report-hot.svg', 'report-badges', 'report-badge'];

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
    globalRatePerMin: 100000,
    ...overrides,
  };
}

function insertReport(db, {
  slug,
  title = slug,
  status = 'published',
  visibility = 'public',
  publishedAt = new Date(Date.now() - 3600_000).toISOString(),
  createdAt = null,
  updatedAt = null,
  category = 'external',
  tags = '',
  pinned = 0,
  hot = 0,
  content = `# ${title}\n\n正文内容。`,
  docDate = null,
} = {}) {
  const created = createdAt ?? publishedAt ?? new Date(Date.now() - 3600_000).toISOString();
  const updated = updatedAt ?? created;
  db.run(`INSERT INTO reports(slug, source_key, title, summary, category, tags, status, visibility, pinned, hot, created_at, updated_at, published_at)
    VALUES(:slug, :source_key, :title, '', :category, :tags, :status, :visibility, :pinned, :hot, :created_at, :updated_at, :published_at)`, {
    slug, source_key: `key-${slug}`, title, category, tags, status, visibility, pinned, hot,
    created_at: created, updated_at: updated, published_at: publishedAt,
  });
  const id = db.get('SELECT id FROM reports WHERE slug = :slug', { slug }).id;
  db.run(`INSERT INTO versions(report_id, seq, content, html, doc_date, content_sha256, created_at)
    VALUES(:rid, 1, :content, '<p>正文</p>', :doc_date, :sha, :created_at)`, {
    rid: id, content, doc_date: docDate, sha: `sha-${id}-1`, created_at: created,
  });
  const vid = db.get('SELECT id FROM versions WHERE report_id = :rid AND seq = 1', { rid: id }).id;
  db.run('UPDATE reports SET current_version_id = :vid WHERE id = :id', { vid, id });
  return id;
}

function adminListUrl({ status, q, page, pageSize } = {}) {
  const p = new URLSearchParams();
  if (status) p.set('status', status);
  if (q) p.set('q', q);
  if (pageSize && Number(pageSize) !== 20) p.set('pageSize', String(pageSize));
  if (Number(page) > 1) p.set('page', String(Number(page)));
  const qs = p.toString();
  return qs ? `/admin?${qs}` : '/admin';
}

async function setup(t, { config: overrides = {}, cloudflareFetch, mailer, assetVersion = 'test-asset' } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'report-badges-'));
  const db = openDb(':memory:');
  const options = { config: baseConfig(tmp, overrides), db, cloudflareFetch, mailer };
  if (assetVersion !== false) options.assetVersion = assetVersion;
  const app = buildApp(options);
  await app.ready();
  t.after(async () => {
    await app.close();
    try { db.close(); } catch { /* already closed */ }
    rmSync(tmp, { recursive: true, force: true });
  });
  return { tmp, db, app };
}

async function login(app) {
  const res = await app.inject({
    method: 'POST', url: '/admin/login',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'username=admin&password=pass-for-test-1',
  });
  assert.equal(res.statusCode, 303, res.body);
  const cookie = res.cookies.find((c) => c.name === 'rs_sess').value;
  const page = await app.inject({ url: '/admin', cookies: { rs_sess: cookie } });
  const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)[1];
  return { cookie, csrf };
}

function postForm(app, cookie, csrf, url, form = {}, opts = {}) {
  return app.inject({
    method: 'POST', url,
    cookies: opts.cookies ?? { rs_sess: cookie },
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(opts.headers || {}) },
    payload: opts.rawPayload ?? new URLSearchParams({ ...(opts.omitCsrf ? {} : { _csrf: csrf }), ...form }).toString(),
  });
}

function flashOf(res) {
  const c = (res.cookies || []).find((x) => x.name === 'rs_flash');
  return c ? JSON.parse(Buffer.from(c.value, 'base64url').toString()) : null;
}

function rowSegment(body, slug) {
  const start = body.indexOf(`<a class="row" href="/r/${slug}">`);
  assert.ok(start >= 0, `缺少主列表行：${slug}`);
  return body.slice(start, body.indexOf('</a>', start));
}

function attachedSegment(body, slug) {
  const start = body.indexOf(`<a href="/r/${slug}">`);
  assert.ok(start >= 0, `缺少附属条目：${slug}`);
  return body.slice(start, body.indexOf('</a>', start));
}

function adminRowSegment(body, title) {
  const idx = body.indexOf(`>${title}</a>`);
  assert.ok(idx >= 0, `缺少后台行：${title}`);
  const start = body.lastIndexOf('<tr>', idx);
  return body.slice(start, body.indexOf('</tr>', idx));
}

function assertNoBadges(body, label) {
  for (const marker of BADGE_MARKERS) assert.ok(!body.includes(marker), `${label} 不应包含 ${marker}`);
}

test('NEW 24 小时边界、HOT 兜底与图片标识渲染顺序', () => {
  const now = Date.UTC(2026, 11, 22, 12, 0, 0);
  const at = (msAgo) => new Date(now - msAgo).toISOString();
  const base = { status: 'published', published_at: at(0), hot: 1 };
  assert.equal(isNewReport(base, now), true, '差值为 0 视为 NEW');
  assert.equal(isNewReport({ ...base, published_at: at(23 * 3600_000 + 59 * 60_000 + 59_000) }, now), true, '23:59:59 仍为 NEW');
  assert.equal(isNewReport({ ...base, published_at: at(NEW_WINDOW_MS - 1) }, now), true, '23:59:59.999 仍为 NEW');
  assert.equal(isNewReport({ ...base, published_at: at(NEW_WINDOW_MS) }, now), false, '正好 24 小时不再 NEW');
  assert.equal(isNewReport({ ...base, published_at: at(NEW_WINDOW_MS + 1) }, now), false);
  assert.equal(isNewReport({ ...base, published_at: new Date(now + 1000).toISOString() }, now), false, '未来时间不显示');
  for (const bad of [null, undefined, '', '   ', 'not-a-date', '2026-13-40']) {
    assert.equal(isNewReport({ ...base, published_at: bad }, now), false, `非法时间安全回退：${bad}`);
  }
  assert.equal(isNewReport({ ...base, status: 'draft' }, now), false);
  assert.equal(isNewReport({ ...base, status: 'unpublished' }, now), false);
  assert.equal(isNewReport(null, now), false);
  assert.equal(isNewReport({ ...base, published_at: at(1000) }, Number.NaN), false);

  assert.equal(isHotReport({ status: 'published', hot: 1 }), true);
  assert.equal(isHotReport({ status: 'published', hot: '1' }), true);
  assert.equal(isHotReport({ status: 'published', hot: 0 }), false);
  assert.equal(isHotReport({ status: 'draft', hot: 1 }), false);
  assert.equal(isHotReport({ status: 'unpublished', hot: 1 }), false);
  assert.equal(isHotReport(null), false);

  assert.equal(String(reportBadges({ status: 'published', published_at: at(25 * 3600_000), hot: 0 }, { assetVer: 'v9', nowMs: now })), '');

  const both = String(reportBadges({ status: 'published', published_at: at(1000), hot: 1 }, { assetVer: 'v9', nowMs: now }));
  assert.match(both, /^<span class="report-badges">/);
  const newIdx = both.indexOf('/static/img/report-new.svg?v=v9');
  const hotIdx = both.indexOf('/static/img/report-hot.svg?v=v9');
  assert.ok(newIdx > 0 && hotIdx > newIdx, '同时满足时固定先 NEW 后 HOT');
  assert.ok(both.includes('alt="新发布"'));
  assert.ok(both.includes('alt="热门报告"'));
  assert.ok(both.includes('width="46"'));
  assert.ok(both.includes('height="18"'));
  assert.ok(both.includes('decoding="async"'));
  assert.ok(!/<text/i.test(both), '不得使用文字/emoji 徽章');

  const compact = String(reportBadges({ status: 'published', published_at: at(1000), hot: 1 }, { assetVer: 'v9', nowMs: now, compact: true }));
  assert.match(compact, /^<span class="report-badges is-compact">/);
  const escaped = String(reportBadges({ status: 'published', published_at: at(1000), hot: 0 }, { assetVer: '"><x', nowMs: now }));
  assert.ok(!escaped.includes('"><x'));
  assert.ok(escaped.includes('?v=&quot;&gt;&lt;x'));
});

test('v31 迁移为存量报告增加 hot 默认 0 与 CHECK 约束', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'report-badges-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'site.db');
  let db = openDb(path);
  const t0 = '2026-12-01T00:00:00.000Z';
  for (const [slug, status, published] of [['mig-pub', 'published', t0], ['mig-draft', 'draft', null], ['mig-unpub', 'unpublished', t0]]) {
    db.run(`INSERT INTO reports(slug, source_key, title, status, created_at, updated_at, published_at)
      VALUES(:slug, :key, :title, :status, :t, :t, :pub)`, { slug, key: slug, title: slug, status, t: t0, pub: published });
  }
  undoV31(db);
  db.setMeta('schema_version', '30');
  assert.throws(() => db.all('SELECT hot FROM reports'), /no such column: hot/);
  db.close();
  db = openDb(path);
  try {
    assert.equal(db.getMeta('schema_version'), '31');
    assert.deepEqual(
      db.all('SELECT slug, hot FROM reports ORDER BY slug').map((r) => [r.slug, r.hot]),
      [['mig-draft', 0], ['mig-pub', 0], ['mig-unpub', 0]],
    );
    assert.throws(() => db.run("UPDATE reports SET hot = 2 WHERE slug = 'mig-pub'"), /CHECK constraint failed/);
    assert.throws(() => db.run("UPDATE reports SET hot = -1 WHERE slug = 'mig-pub'"), /CHECK constraint failed/);
    db.run("UPDATE reports SET hot = 1 WHERE slug = 'mig-pub'");
    assert.equal(db.get("SELECT hot FROM reports WHERE slug = 'mig-pub'").hot, 1);
  } finally { db.close(); }
});

test('setHot 持久化、审计、幂等与状态/排序约束', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const events = [];
  const store = createStore(db, { onReportMutated: (e) => events.push(e) });
  const published = insertReport(db, {
    slug: 'pub', title: '公开报告', status: 'published',
    publishedAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T01:00:00.000Z',
  });
  const privateReport = insertReport(db, {
    slug: 'priv', title: '私密报告', status: 'published', visibility: 'private',
    publishedAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T01:00:00.000Z',
  });
  const draft = insertReport(db, {
    slug: 'draft', title: '草稿', status: 'draft', publishedAt: null, updatedAt: '2026-12-21T01:00:00.000Z',
  });
  const unpub = insertReport(db, {
    slug: 'unpub', title: '已下架', status: 'unpublished',
    publishedAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T01:00:00.000Z',
  });
  const beforePub = store.getReport(published);
  const beforeList = store.listReports({}).rows.map((r) => r.id);
  const beforePublic = store.listFolded({ publicOnly: true }).items.map((it) => (it.type === 'group' ? it.main.id : it.report.id));
  const auditCount = () => db.get('SELECT COUNT(*) AS n FROM audit').n;

  for (const bad of ['1', 2, -1, null, undefined, {}, []]) {
    assert.throws(() => store.setHot(published, bad, 'admin'),
      (e) => e instanceof UserError && e.status === 400 && /无效的热点标记参数/.test(e.message));
  }
  assert.throws(() => store.setHot(999999, true, 'admin'), (e) => e instanceof UserError && e.status === 404);
  assert.throws(() => store.setHot('abc', true, 'admin'), (e) => e instanceof UserError && e.status === 404);
  for (const id of [draft, unpub]) {
    assert.throws(() => store.setHot(id, true, 'admin'),
      (e) => e instanceof UserError && e.status === 409 && /只有已上架的报告才能标记或取消热点/.test(e.message));
    assert.equal(db.get('SELECT hot FROM reports WHERE id = :id', { id }).hot, 0);
  }
  assert.equal(auditCount(), 0, '失败路径不写审计');

  const marked = store.setHot(published, true, 'admin');
  assert.equal(marked.hot, 1);
  assert.equal(marked.updated_at, beforePub.updated_at, '不改 updated_at');
  assert.equal(marked.published_at, beforePub.published_at, '不改 published_at');
  assert.equal(events.length, 0, '不触发缓存刷新或订阅副作用');
  let audits = db.all("SELECT * FROM audit WHERE action = 'report.hot' ORDER BY id");
  assert.equal(audits.length, 1);
  assert.equal(audits[0].target, 'pub');
  assert.deepEqual(JSON.parse(audits[0].detail), { hot: true });

  store.setHot(published, 1, 'admin');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'report.hot'").n, 1, '同值重复提交不写冗余审计');
  assert.deepEqual(store.listReports({}).rows.map((r) => r.id), beforeList, '后台列表排序不变');
  assert.deepEqual(
    store.listFolded({ publicOnly: true }).items.map((it) => (it.type === 'group' ? it.main.id : it.report.id)),
    beforePublic,
    '前台列表排序不变',
  );

  assert.equal(store.setHot(privateReport, true, 'admin').hot, 1, '已上架私密报告可标热点');
  assert.equal(store.updateReport(privateReport, { visibility: 'public' }, 'admin').hot, 1, '公开↔私密切换保留 hot');
  assert.equal(store.updateReport(privateReport, { visibility: 'private' }, 'admin').hot, 1);

  const unmarked = store.setHot(published, false, 'admin');
  assert.equal(unmarked.hot, 0);
  audits = db.all("SELECT * FROM audit WHERE action = 'report.hot' ORDER BY id");
  assert.equal(audits.length, 3);
  assert.deepEqual(JSON.parse(audits.at(-1).detail), { hot: false });

  const privBefore = store.getReport(privateReport);
  const unpublished = store.setStatus(privateReport, 'unpublished', 'admin');
  assert.equal(unpublished.hot, 0, '下架清除 hot');
  assert.equal(unpublished.published_at, privBefore.published_at);
  const republished = store.setStatus(privateReport, 'published', 'admin');
  assert.equal(republished.hot, 0, '重新上架不恢复旧热点');
  assert.equal(republished.published_at, privBefore.published_at, '重新上架不刷新首次上架时间');
  db.run('UPDATE reports SET hot = 1 WHERE id = :id', { id: unpub });
  assert.equal(store.setStatus(unpub, 'published', 'admin').hot, 0, '重新上架清理异常残留热点');

  store.deleteReport(published, 'admin');
  assert.equal(store.getReport(published), null);
});

test('后台列表仅已上架报告显示热点按钮与 returnTo，详情页不展示标识与入口', () => {
  const now = Date.now();
  const fresh = new Date(now - 3600_000).toISOString();
  const base = {
    id: 1, title: '报告 A', slug: 'a', short_code: '', visibility: 'public', pinned: false,
    category: 'external', cur_label: 'v1.0', cur_seq: 1, version_count: 1,
    updated_at: fresh, created_at: fresh, published_at: fresh, hot: 0, current_version_id: 1, review: null,
  };
  const list = {
    rows: [
      { ...base, id: 1, title: '已上架新报告', slug: 'pub', status: 'published', hot: 0 },
      { ...base, id: 2, title: '已上架热点', slug: 'hot', status: 'published', hot: 1, visibility: 'private' },
      { ...base, id: 3, title: '草稿报告', slug: 'draft', status: 'draft', hot: 1, published_at: null },
      { ...base, id: 4, title: '下架报告', slug: 'unpub', status: 'unpublished', hot: 1 },
    ],
    total: 4, page: 2, pages: 3, pageSize: 10,
  };
  const page = String(dashboardPage({
    list, stats: { reports: 4, published: 2, versions: 4, drafts: 1 },
    filter: 'published', q: '算力 集群', csrf: 'csrf1', assetVer: 'ver9', draftCount: 0,
  }));
  const returnTo = adminListUrl({ status: 'published', q: '算力 集群', page: 2, pageSize: 10 });
  assert.ok(page.includes(`name="returnTo" value="${returnTo.replaceAll('&', '&amp;')}"`));

  const pubRow = adminRowSegment(page, '已上架新报告');
  assert.match(pubRow, /action="\/admin\/reports\/1\/hot"[\s\S]*?name="hot" value="1"[\s\S]*?标热点/);
  assert.ok(pubRow.includes('/static/img/report-new.svg?v=ver9'));
  assert.ok(!pubRow.includes('report-hot.svg'));

  const hotRow = adminRowSegment(page, '已上架热点');
  assert.match(hotRow, /action="\/admin\/reports\/2\/hot"[\s\S]*?name="hot" value="0"[\s\S]*?取消热点/);
  const hotNew = hotRow.indexOf('/static/img/report-new.svg?v=ver9');
  const hotHot = hotRow.indexOf('/static/img/report-hot.svg?v=ver9');
  assert.ok(hotNew > 0 && hotHot > hotNew, '后台行同时满足时先 NEW 后 HOT');
  assert.ok(hotRow.includes('alt="新发布"') && hotRow.includes('alt="热门报告"'));

  const draftRow = adminRowSegment(page, '草稿报告');
  assert.ok(!draftRow.includes('/hot"'), '草稿无热点入口');
  assert.ok(!draftRow.includes('report-new.svg') && !draftRow.includes('report-hot.svg'), '草稿不显示标识');
  const unpubRow = adminRowSegment(page, '下架报告');
  assert.ok(!unpubRow.includes('/hot"'), '已下架无热点入口');
  assert.ok(!unpubRow.includes('report-new.svg') && !unpubRow.includes('report-hot.svg'), '已下架不显示标识');

  const detail = String(reportAdminPage({
    report: { ...base, status: 'published', hot: 1 },
    review: null,
    versions: [{
      id: 1, report_id: 1, seq: 1, label: 'v1.0', doc_date: '2026-12-22', created_at: fresh, created_by: 'admin',
      words: 100, redactions: 0, note: '', source_name: 'a.md', public_visible: 1, staged: 0,
    }],
    csrf: 'c', assetVer: 'ver9',
  }));
  assertNoBadges(detail, '后台报告详情页');
  assert.ok(!detail.includes('/hot"') && !detail.includes('标热点') && !detail.includes('取消热点'));
});

test('后台热点路由：成功/失败回跳、长中文筛选、安全校验与审计标签', async (t) => {
  const s = await setup(t);
  const now = Date.now();
  const fresh = new Date(now - 3600_000).toISOString();
  const pubId = insertReport(s.db, { slug: 'route-pub', title: '路由公开报告', publishedAt: fresh });
  const draftId = insertReport(s.db, { slug: 'route-draft', title: '路由草稿', status: 'draft', publishedAt: null });
  const unpubId = insertReport(s.db, { slug: 'route-unpub', title: '路由下架', status: 'unpublished', publishedAt: fresh });
  const { cookie, csrf } = await login(s.app);
  const post = (id, form, opts) => postForm(s.app, cookie, csrf, `/admin/reports/${id}/hot`, form, opts);

  // 鉴权、CSRF、同源与 multipart 防护
  const anon = await s.app.inject({
    method: 'POST', url: `/admin/reports/${pubId}/hot`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'hot=1',
  });
  assert.equal(anon.statusCode, 401);
  assert.equal((await post(pubId, { hot: '1' }, { omitCsrf: true })).statusCode, 403);
  assert.equal((await post(pubId, { hot: '1' }, { headers: { origin: 'https://evil.test' } })).statusCode, 403);
  const boundary = '----hotboundary';
  const multipart = await s.app.inject({
    method: 'POST', url: `/admin/reports/${pubId}/hot`,
    cookies: { rs_sess: cookie },
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, origin: 'https://reports.test' },
    payload: `--${boundary}\r\nContent-Disposition: form-data; name="hot"\r\n\r\n1\r\n--${boundary}--\r\n`,
  });
  assert.equal(multipart.statusCode, 415, multipart.body);
  assert.equal(s.db.get('SELECT hot FROM reports WHERE id = :id', { id: pubId }).hot, 0);
  assert.equal(s.db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'report.hot'").n, 0);

  const longQ = '测'.repeat(70);
  const longReturnTo = adminListUrl({ status: 'published', q: longQ, page: 2, pageSize: 10 });
  assert.ok(longReturnTo.length > 512 && longReturnTo.length <= 1024, `长中文地址长度 ${longReturnTo.length}`);

  // 成功标记：保留长中文搜索、筛选、页码与每页条数
  const marked = await post(pubId, { hot: '1', returnTo: longReturnTo });
  assert.equal(marked.statusCode, 303);
  assert.equal(marked.headers.location, longReturnTo);
  assert.match(flashOf(marked).text, /已标记热点：路由公开报告/);
  assert.equal(flashOf(marked).type, 'ok');
  assert.equal(s.db.get('SELECT hot FROM reports WHERE id = :id', { id: pubId }).hot, 1);
  let audits = s.db.all("SELECT * FROM audit WHERE action = 'report.hot' ORDER BY id");
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor, 'admin');
  assert.equal(audits[0].target, 'route-pub');
  assert.deepEqual(JSON.parse(audits[0].detail), { hot: true });
  const auditPage = await s.app.inject({ url: '/admin/audit', cookies: { rs_sess: cookie } });
  assert.equal(auditPage.statusCode, 200);
  assert.ok(auditPage.body.includes('热点标记'), '操作记录显示中文标签');
  assert.ok((await s.app.inject({ url: '/admin', cookies: { rs_sess: cookie } })).body.includes('/static/img/report-hot.svg?v=test-asset'));
  assert.ok((await s.app.inject({ url: '/' })).body.includes('/static/img/report-hot.svg?v=test-asset'));

  // 幂等重复提交不写冗余审计
  const again = await post(pubId, { hot: '1', returnTo: longReturnTo });
  assert.equal(again.statusCode, 303);
  assert.equal(again.headers.location, longReturnTo);
  assert.equal(s.db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'report.hot'").n, 1);

  // 取消热点
  const unmarked = await post(pubId, { hot: '0', returnTo: longReturnTo });
  assert.equal(unmarked.statusCode, 303);
  assert.equal(unmarked.headers.location, longReturnTo);
  assert.match(flashOf(unmarked).text, /已取消热点：路由公开报告/);
  assert.equal(s.db.get('SELECT hot FROM reports WHERE id = :id', { id: pubId }).hot, 0);
  audits = s.db.all("SELECT * FROM audit WHERE action = 'report.hot' ORDER BY id");
  assert.equal(audits.length, 2);
  assert.deepEqual(JSON.parse(audits.at(-1).detail), { hot: false });
  assert.ok(!(await s.app.inject({ url: '/' })).body.includes('/static/img/report-hot.svg?v=test-asset'));
  assert.ok(!(await s.app.inject({ url: '/admin', cookies: { rs_sess: cookie } })).body.includes('/static/img/report-hot.svg?v=test-asset'));

  // 业务失败（草稿/下架/非法参数/不存在）仍回跳原列表并给出明确错误，不写库不写审计
  const auditBeforeFail = s.db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'report.hot'").n;
  for (const [id, form, pattern] of [
    [draftId, { hot: '1', returnTo: longReturnTo }, /只有已上架的报告才能标记或取消热点/],
    [unpubId, { hot: '1', returnTo: longReturnTo }, /只有已上架的报告才能标记或取消热点/],
    [pubId, { hot: '2', returnTo: longReturnTo }, /无效的热点标记参数/],
    [pubId, { returnTo: longReturnTo }, /无效的热点标记参数/],
    [999999, { hot: '1', returnTo: longReturnTo }, /报告不存在/],
  ]) {
    const res = await post(id, form);
    assert.equal(res.statusCode, 303);
    assert.equal(res.headers.location, longReturnTo, `失败回跳应保留列表状态：${pattern}`);
    assert.equal(flashOf(res).type, 'error');
    assert.match(flashOf(res).text, pattern);
  }
  const dupHot = await post(pubId, {}, {
    rawPayload: `_csrf=${encodeURIComponent(csrf)}&hot=1&hot=0&returnTo=${encodeURIComponent(longReturnTo)}`,
  });
  assert.equal(dupHot.statusCode, 303);
  assert.equal(dupHot.headers.location, longReturnTo);
  assert.match(flashOf(dupHot).text, /无效的热点标记参数/);
  assert.equal(s.db.get('SELECT hot FROM reports WHERE id = :id', { id: pubId }).hot, 0);
  assert.equal(s.db.get('SELECT hot FROM reports WHERE id = :id', { id: draftId }).hot, 0);
  assert.equal(s.db.get('SELECT hot FROM reports WHERE id = :id', { id: unpubId }).hot, 0);
  assert.equal(s.db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'report.hot'").n, auditBeforeFail);

  // 篡改 returnTo：强制回退 /admin，即使带有合法 Referer 也不再回退 Referer
  const badReturnTos = [
    'https://evil.test/admin',
    '//evil.test/admin',
    '/\\evil.test',
    '/admin-evil',
    '/admin/reports/1',
    '/admin\n?x=1',
    `/admin?q=${'a'.repeat(1100)}`,
    `/admin?q=${'中'.repeat(120)}`, // 原始串 <=1024，但规范化编码后 >1024
  ];
  for (const bad of badReturnTos) {
    const res = await post(pubId, { hot: '0', returnTo: bad }, { headers: { referer: 'https://reports.test/admin?page=7' } });
    assert.equal(res.statusCode, 303);
    assert.equal(res.headers.location, '/admin', `非法 returnTo 应回退：${bad.slice(0, 30)}`);
  }
  const dupReturn = await post(pubId, {}, {
    rawPayload: `_csrf=${encodeURIComponent(csrf)}&hot=0&returnTo=${encodeURIComponent('/admin?page=2')}&returnTo=${encodeURIComponent('/admin?page=3')}`,
    headers: { referer: 'https://reports.test/admin?page=7' },
  });
  assert.equal(dupReturn.statusCode, 303);
  assert.equal(dupReturn.headers.location, '/admin', '重复字段数组不回退 Referer');

  // returnTo 缺失/空白时回退 Referer（含长中文搜索），跨源/跨协议/超长/非 /admin 回退 /admin
  const refererLong = `https://reports.test${longReturnTo}`;
  for (const form of [{ hot: '0' }, { hot: '0', returnTo: '   ' }]) {
    const res = await post(pubId, form, { headers: { referer: refererLong } });
    assert.equal(res.statusCode, 303);
    assert.equal(res.headers.location, longReturnTo);
  }
  const missingAll = await post(pubId, { hot: '0' });
  assert.equal(missingAll.statusCode, 303);
  assert.equal(missingAll.headers.location, '/admin');
  for (const ref of [
    'https://evil.test/admin?page=2',
    'http://reports.test/admin?page=2', // 同主机不同协议（PUBLIC_URL 为 https）
    `https://reports.test/admin?q=${'a'.repeat(2100)}`,
    'https://reports.test/admin-evil',
  ]) {
    const res = await post(pubId, { hot: '0' }, { headers: { referer: ref } });
    assert.equal(res.statusCode, 303);
    assert.equal(res.headers.location, '/admin', `非法 Referer 应回退：${ref.slice(0, 30)}`);
  }
  const relativeRef = await post(pubId, { hot: '0' }, { headers: { referer: '/admin?page=4' } });
  assert.equal(relativeRef.statusCode, 303);
  assert.equal(relativeRef.headers.location, '/admin?page=4');

  // /admin/login 的 safeNext 仍保持默认 512 上限
  assert.equal(safeNext('/admin?q=ok'), '/admin?q=ok');
  assert.equal(safeNext(`/admin?q=${'a'.repeat(510)}`), '/admin');
});

test('下架清除 hot 覆盖后台与 CLI 入口，重新上架不恢复且不重置 NEW', async (t) => {
  const s = await setup(t);
  const now = Date.now();
  const firstPublished = new Date(now - 3600_000).toISOString();
  const id = insertReport(s.db, { slug: 'lifecycle', title: '生命周期报告', publishedAt: firstPublished, hot: 1 });
  const { cookie, csrf } = await login(s.app);

  // 后台下架再上架
  const unpub = await postForm(s.app, cookie, csrf, `/admin/reports/${id}/status`, { status: 'unpublished' });
  assert.equal(unpub.statusCode, 303);
  let row = s.db.get('SELECT status, hot, published_at FROM reports WHERE id = :id', { id });
  assert.equal(row.status, 'unpublished');
  assert.equal(row.hot, 0);
  assert.equal(row.published_at, firstPublished);
  const pub = await postForm(s.app, cookie, csrf, `/admin/reports/${id}/status`, { status: 'published' });
  assert.equal(pub.statusCode, 303);
  row = s.db.get('SELECT status, hot, published_at FROM reports WHERE id = :id', { id });
  assert.equal(row.status, 'published');
  assert.equal(row.hot, 0, '重新上架不恢复旧热点');
  assert.equal(row.published_at, firstPublished, '重新上架不重置首次上架时间');
  const home = await s.app.inject({ url: '/' });
  assert.ok(home.body.includes('/static/img/report-new.svg?v=test-asset'), '首次上架 1 小时内重新上架仍按原时间显示 NEW');
  assert.ok(!home.body.includes('report-hot.svg'));

  // 已超过 24 小时的报告重新上架不再显示 NEW
  const staleFirst = new Date(now - 25 * 3600_000).toISOString();
  const staleId = insertReport(s.db, { slug: 'stale-lifecycle', title: '旧报告', publishedAt: staleFirst, hot: 1 });
  await postForm(s.app, cookie, csrf, `/admin/reports/${staleId}/status`, { status: 'unpublished' });
  await postForm(s.app, cookie, csrf, `/admin/reports/${staleId}/status`, { status: 'published' });
  const staleRow = s.db.get('SELECT status, hot, published_at FROM reports WHERE id = :id', { id: staleId });
  assert.equal(staleRow.hot, 0);
  assert.equal(staleRow.published_at, staleFirst);
  assert.ok(!rowSegment((await s.app.inject({ url: '/' })).body, 'stale-lifecycle').includes('report-new.svg'));

  // CLI /api/v1 下架入口同样清除 hot
  const cliId = insertReport(s.db, { slug: 'cli-lifecycle', title: 'CLI 生命周期', publishedAt: firstPublished, hot: 1 });
  const authHeaders = { authorization: 'Bearer env-token' };
  const cliUnpub = await s.app.inject({
    method: 'POST', url: '/api/v1/reports/cli-lifecycle/status', headers: authHeaders, payload: { status: 'unpublished' },
  });
  assert.equal(cliUnpub.statusCode, 200, cliUnpub.body);
  assert.equal(s.db.get('SELECT hot FROM reports WHERE id = :id', { id: cliId }).hot, 0);
  const cliPub = await s.app.inject({
    method: 'POST', url: '/api/v1/reports/cli-lifecycle/status', headers: authHeaders, payload: { status: 'published' },
  });
  assert.equal(cliPub.statusCode, 200, cliPub.body);
  assert.equal(s.db.get('SELECT hot FROM reports WHERE id = :id', { id: cliId }).hot, 0);
});

test('前台列表（含筛选、平铺与分组附属）独立展示标识，热点不改变排序', async (t) => {
  const s = await setup(t);
  const now = Date.now();
  const fresh = new Date(now - 3600_000).toISOString();
  const old = new Date(now - 5 * 86400_000).toISOString();
  const bothId = insertReport(s.db, {
    slug: 'both-report', title: '同时满足', category: 'external', tags: 'alpha,beta',
    publishedAt: fresh, hot: 1, docDate: '2026-12-22', updatedAt: new Date(now - 1000_000).toISOString(),
  });
  insertReport(s.db, {
    slug: 'new-only', title: '仅新发布', category: 'external', tags: 'alpha',
    publishedAt: fresh, hot: 0, docDate: '2026-12-21', updatedAt: new Date(now - 2 * 3600_000).toISOString(),
  });
  insertReport(s.db, {
    slug: 'hot-only', title: '仅热点', category: 'external', tags: 'beta',
    publishedAt: old, hot: 1, docDate: '2026-12-20', updatedAt: new Date(now - 3 * 3600_000).toISOString(),
  });
  const plainId = insertReport(s.db, {
    slug: 'plain-report', title: '普通报告', category: 'external', tags: '',
    publishedAt: old, hot: 0, docDate: '2026-12-19', updatedAt: old,
  });
  insertReport(s.db, { slug: 'empty-date', title: '空时间报告', publishedAt: null, createdAt: old, docDate: '2026-12-13' });
  insertReport(s.db, { slug: 'invalid-date', title: '非法时间报告', publishedAt: 'not-a-date', createdAt: old, docDate: '2026-12-12' });
  insertReport(s.db, {
    slug: 'future-date', title: '未来时间报告', publishedAt: new Date(now + 3600_000).toISOString(), createdAt: old, docDate: '2026-12-11',
  });

  const home = await s.app.inject({ url: '/' });
  assert.equal(home.statusCode, 200);
  const bothRow = rowSegment(home.body, 'both-report');
  assert.ok(bothRow.includes('<img class="report-badge report-badge-new"'));
  assert.ok(bothRow.includes('<img class="report-badge report-badge-hot"'));
  assert.ok(bothRow.indexOf('report-new.svg?v=test-asset') < bothRow.indexOf('report-hot.svg?v=test-asset'));
  assert.ok(rowSegment(home.body, 'new-only').includes('report-new.svg?v=test-asset'));
  assert.ok(!rowSegment(home.body, 'new-only').includes('report-hot.svg'));
  assert.ok(rowSegment(home.body, 'hot-only').includes('report-hot.svg?v=test-asset'));
  assert.ok(!rowSegment(home.body, 'hot-only').includes('report-new.svg'));
  const plainRow = rowSegment(home.body, 'plain-report');
  assert.ok(!plainRow.includes('report-badge') && !plainRow.includes('report-new.svg') && !plainRow.includes('report-hot.svg'));
  for (const slug of ['empty-date', 'invalid-date', 'future-date']) {
    const seg = rowSegment(home.body, slug);
    assert.ok(!seg.includes('report-new.svg') && !seg.includes('report-hot.svg'), `${slug} 时间异常不显示 NEW/HOT`);
  }

  // 分类、标签、搜索筛选与平铺视图均展示标识
  for (const url of ['/?cat=external', '/?tag=alpha', `/?q=${encodeURIComponent('同时满足')}`, '/?view=flat']) {
    const res = await s.app.inject({ url });
    assert.equal(res.statusCode, 200, url);
    assert.ok(res.body.includes('report-new.svg?v=test-asset'), `${url} 应展示 NEW`);
    assert.ok(res.body.includes('report-hot.svg?v=test-asset'), `${url} 应展示 HOT`);
  }

  // 分组附属报告不继承主报告标识
  const gidNew = s.app.store.saveGroup({ title: '主新附旧', slug: 'main-new-att-old' }, 'admin');
  const mainNew = insertReport(s.db, { slug: 'main-new', title: '主报告新', publishedAt: fresh, hot: 0, docDate: '2026-12-22' });
  const attOld = insertReport(s.db, { slug: 'att-old', title: '附属旧', publishedAt: old, hot: 0, docDate: '2026-12-18' });
  s.app.store.setReportGroup(mainNew, gidNew, 1, 'admin', { primary: true });
  s.app.store.setReportGroup(attOld, gidNew, 2, 'admin');

  const gidHot = s.app.store.saveGroup({ title: '主旧附热', slug: 'main-old-att-hot' }, 'admin');
  const mainOld = insertReport(s.db, { slug: 'main-old', title: '主报告旧', publishedAt: old, hot: 0, docDate: '2026-12-17' });
  const attHot = insertReport(s.db, { slug: 'att-hot', title: '附属热', publishedAt: old, hot: 1, docDate: '2026-12-16' });
  s.app.store.setReportGroup(mainOld, gidHot, 1, 'admin', { primary: true });
  s.app.store.setReportGroup(attHot, gidHot, 2, 'admin');

  const gidBoth = s.app.store.saveGroup({ title: '主附皆满足', slug: 'main-att-both' }, 'admin');
  const mainBoth = insertReport(s.db, { slug: 'main-both', title: '主报告双', publishedAt: fresh, hot: 1, docDate: '2026-12-15' });
  const attBoth = insertReport(s.db, { slug: 'att-both', title: '附属双', publishedAt: fresh, hot: 1, docDate: '2026-12-14' });
  s.app.store.setReportGroup(mainBoth, gidBoth, 1, 'admin', { primary: true });
  s.app.store.setReportGroup(attBoth, gidBoth, 2, 'admin');

  const grouped = await s.app.inject({ url: '/' });
  assert.equal(grouped.statusCode, 200);
  const mainNewSeg = rowSegment(grouped.body, 'main-new');
  assert.ok(mainNewSeg.includes('report-new.svg'));
  assert.ok(!mainNewSeg.includes('report-hot.svg'));
  assertNoBadges(attachedSegment(grouped.body, 'att-old'), '附属旧报告');
  assertNoBadges(rowSegment(grouped.body, 'main-old'), '主报告旧');
  const attHotSeg = attachedSegment(grouped.body, 'att-hot');
  assert.ok(attHotSeg.includes('report-hot.svg'));
  assert.ok(!attHotSeg.includes('report-new.svg'));
  const mainBothSeg = rowSegment(grouped.body, 'main-both');
  assert.ok(mainBothSeg.includes('report-new.svg') && mainBothSeg.includes('report-hot.svg'));
  assert.ok(mainBothSeg.indexOf('report-new.svg') < mainBothSeg.indexOf('report-hot.svg'));
  const attBothSeg = attachedSegment(grouped.body, 'att-both');
  assert.ok(attBothSeg.includes('report-new.svg') && attBothSeg.includes('report-hot.svg'));
  assert.ok(attBothSeg.indexOf('report-new.svg') < attBothSeg.indexOf('report-hot.svg'));

  const flat = await s.app.inject({ url: '/?view=flat' });
  assert.ok(rowSegment(flat.body, 'att-hot').includes('report-hot.svg'));
  assert.ok(!rowSegment(flat.body, 'att-hot').includes('report-new.svg'));
  assert.ok(!rowSegment(flat.body, 'att-old').includes('report-badge'));

  // 热点操作不改变前后台列表排序与 updated_at
  const { cookie, csrf } = await login(s.app);
  const publicOrder = (body) => [...body.matchAll(/<a class="row" href="\/r\/([^"]+)">/g)].map((m) => decodeURIComponent(m[1]));
  const adminOrder = (body) => [...body.matchAll(/<a href="\/admin\/reports\/(\d+)">/g)].map((m) => m[1]);
  const beforeHome = publicOrder((await s.app.inject({ url: '/' })).body);
  const beforeAdmin = adminOrder((await s.app.inject({ url: '/admin', cookies: { rs_sess: cookie } })).body);
  const beforeUpdated = s.db.get('SELECT updated_at FROM reports WHERE id = :id', { id: plainId }).updated_at;
  const mark = await postForm(s.app, cookie, csrf, `/admin/reports/${plainId}/hot`, { hot: '1', returnTo: '/admin' });
  assert.equal(mark.statusCode, 303);
  assert.equal(mark.headers.location, '/admin');
  assert.equal(s.db.get('SELECT updated_at FROM reports WHERE id = :id', { id: plainId }).updated_at, beforeUpdated);
  const afterHome = publicOrder((await s.app.inject({ url: '/' })).body);
  const afterAdmin = adminOrder((await s.app.inject({ url: '/admin', cookies: { rs_sess: cookie } })).body);
  assert.deepEqual(afterHome, beforeHome, '前台列表排序不变');
  assert.deepEqual(afterAdmin, beforeAdmin, '后台列表排序不变');
  assert.equal(s.db.get('SELECT hot FROM reports WHERE id = :id', { id: plainId }).hot, 1);
  assert.ok(rowSegment((await s.app.inject({ url: '/' })).body, 'plain-report').includes('report-hot.svg'));
});

test('详情页、特色卡片、分组页、RSS/sitemap、Markdown 与后台其他页面不展示标识', async (t) => {
  const s = await setup(t);
  const now = Date.now();
  const fresh = new Date(now - 3600_000).toISOString();
  const featureId = insertReport(s.db, {
    slug: 'feat-report', title: '特色共识报告', category: 'discussion', publishedAt: fresh, hot: 1, createdAt: fresh,
  });
  const histId = insertReport(s.db, { slug: 'hist-report', title: '历史报告', publishedAt: fresh, hot: 1, createdAt: fresh });
  s.db.run(`INSERT INTO versions(report_id, seq, content, html, content_sha256, created_at, public_visible)
    VALUES(:rid, 2, '# 历史报告\n\n第二版', '<p>第二版</p>', 'sha-v2', :t, 1)`, { rid: histId, t: fresh });
  const v2id = s.db.get('SELECT id FROM versions WHERE report_id = :rid AND seq = 2', { rid: histId }).id;
  s.db.run('UPDATE versions SET public_visible = 1 WHERE report_id = :rid AND seq = 1', { rid: histId });
  s.db.run('UPDATE reports SET current_version_id = :vid WHERE id = :rid', { vid: v2id, rid: histId });
  const gid = s.app.store.saveGroup({ title: '分组页', slug: 'group-page' }, 'admin');
  s.app.store.setReportGroup(histId, gid, 1, 'admin');

  const home = await s.app.inject({ url: '/' });
  assert.equal(home.statusCode, 200);
  const featureStart = home.body.indexOf('<a class="feature"');
  assert.ok(featureStart >= 0, '首页应渲染特色卡片');
  const featureHtml = home.body.slice(featureStart, home.body.indexOf('</a>', featureStart));
  assert.ok(featureHtml.includes('特色共识报告'));
  assertNoBadges(featureHtml, '首页特色卡片');
  assert.ok(rowSegment(home.body, 'feat-report').includes('report-new.svg'), '同一报告在列表中仍正常展示');

  assertNoBadges((await s.app.inject({ url: '/r/feat-report' })).body, '前台报告详情页');
  assertNoBadges((await s.app.inject({ url: '/r/hist-report/v/1' })).body, '历史版本页');
  assertNoBadges((await s.app.inject({ url: '/g/group-page' })).body, '分组页');
  assertNoBadges((await s.app.inject({ url: '/feed.xml' })).body, 'RSS');
  assertNoBadges((await s.app.inject({ url: '/sitemap.xml' })).body, 'sitemap');
  const markdown = await s.app.inject({ url: '/', headers: { accept: 'text/markdown' } });
  assert.match(markdown.headers['content-type'], /^text\/markdown/);
  assertNoBadges(markdown.body, '首页 Markdown 协商');
  for (const url of ['/about', '/topics', '/briefings']) {
    const res = await s.app.inject({ url });
    assert.equal(res.statusCode, 200, url);
    assertNoBadges(res.body, url);
  }

  const { cookie } = await login(s.app);
  assertNoBadges((await s.app.inject({ url: `/admin/reports/${featureId}`, cookies: { rs_sess: cookie } })).body, '后台报告详情页');
  assertNoBadges((await s.app.inject({ url: '/r/feat-report', cookies: { rs_sess: cookie } })).body, '管理员预览报告详情页');
  assertNoBadges((await s.app.inject({ url: '/r/hist-report/v/1', cookies: { rs_sess: cookie } })).body, '管理员历史版本页');
  for (const url of ['/admin/groups', '/admin/drafts', '/admin/audit']) {
    const res = await s.app.inject({ url, cookies: { rs_sess: cookie } });
    assert.equal(res.statusCode, 200, url);
    assertNoBadges(res.body, url);
  }
});

test('SVG 资源、静态缓存与 computeAssetVersion 覆盖 public/img', async (t) => {
  const s = await setup(t, { assetVersion: false });
  const expectedVer = computeAssetVersion();
  assert.match(expectedVer, /^[0-9a-f]{10}$/);
  const now = Date.now();
  insertReport(s.db, {
    slug: 'asset-badge', title: '资源标识报告',
    publishedAt: new Date(now - 3600_000).toISOString(), hot: 1,
  });

  for (const [name, colorMarkers] of [
    ['report-new.svg', ['#0f766e', '#15803d']],
    ['report-hot.svg', ['#ea580c', '#b91c1c']],
  ]) {
    const res = await s.app.inject({ url: `/static/img/${name}` });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.headers['content-type'], /^image\/svg\+xml/);
    assert.match(res.headers['cache-control'], /max-age=31536000/);
    assert.match(res.headers['cache-control'], /immutable/);
    const body = res.body;
    assert.ok(body.includes('<svg') && body.includes('<path') && body.includes('<linearGradient'));
    assert.ok(body.includes('<rect'));
    assert.ok(!/<script/i.test(body));
    assert.ok(!/<text/i.test(body), 'SVG 字形使用矢量路径，不依赖系统字体');
    assert.ok(!body.includes('var('), 'SVG 不依赖页面 CSS 变量');
    assert.ok(!body.replace('http://www.w3.org/2000/svg', '').includes('http'), 'SVG 不引用外部 URL');
    for (const color of colorMarkers) assert.ok(body.includes(color), `${name} 缺少配色 ${color}`);
    if (name === 'report-new.svg') {
      assert.ok(body.includes('M26 5 H22.5 V13 H26 M22.5 9 H25.6'), 'NEW 字母 E 竖笔位于左侧，三横笔向右');
      assert.ok(!body.includes('M22.5 5 H26 V13 H22.5'), 'NEW 字母 E 不得左右镜像');
    }
  }

  // 列表页使用 computeAssetVersion() 生成的 ?v=
  const home = await s.app.inject({ url: '/' });
  assert.ok(home.body.includes(`/static/img/report-new.svg?v=${expectedVer}`));
  assert.ok(home.body.includes(`/static/img/report-hot.svg?v=${expectedVer}`));
  const { cookie } = await login(s.app);
  const admin = await s.app.inject({ url: '/admin', cookies: { rs_sess: cookie } });
  assert.ok(admin.body.includes(`/static/img/report-new.svg?v=${expectedVer}`));
  assert.ok(admin.body.includes(`/static/img/report-hot.svg?v=${expectedVer}`));

  const dir = mkdtempSync(join(tmpdir(), 'asset-ver-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const empty = computeAssetVersion(dir);
  mkdirSync(join(dir, 'img'));
  writeFileSync(join(dir, 'img', 'report-new.svg'), '<svg><path d="M0 0"/></svg>');
  const v1 = computeAssetVersion(dir);
  assert.notEqual(v1, empty, '纳入 public/img 后哈希应变化');
  writeFileSync(join(dir, 'img', 'report-new.svg'), '<svg><path d="M1 1"/></svg>');
  const v2 = computeAssetVersion(dir);
  assert.notEqual(v2, v1, 'img 文件内容变更应改变哈希');
  writeFileSync(join(dir, 'img', 'report-hot.svg'), '<svg><path d="M2 2"/></svg>');
  const v3 = computeAssetVersion(dir);
  assert.notEqual(v3, v2, 'img 新增文件应改变哈希');
  mkdirSync(join(dir, 'img', 'nested'));
  assert.equal(computeAssetVersion(dir), v3, 'img 子目录不参与哈希');
  writeFileSync(join(dir, 'img', 'report-hot.svg'), '<svg><path d="M3 3"/></svg>');
  assert.notEqual(computeAssetVersion(dir), v3, '第二个 img 文件内容变更应改变哈希');

  const siteCss = readFileSync(new URL('../public/css/site.css', import.meta.url), 'utf8');
  const adminCss = readFileSync(new URL('../public/css/admin.css', import.meta.url), 'utf8');
  assert.match(siteCss, /\.report-badges\s*\{[^}]*display:\s*inline-flex[^}]*flex-wrap:\s*wrap[^}]*max-width:\s*100%/);
  assert.match(siteCss, /\.report-badge\s*\{[^}]*height:\s*18px/);
  assert.match(siteCss, /\.report-badges\.is-compact \.report-badge\s*\{[^}]*height:\s*16px/);
  assert.match(adminCss, /\.tbl \.title-cell \.report-badge\s*\{[^}]*height:\s*16px/);
});

test('热点标记不触发 Cloudflare 刷新与订阅邮件，下一次请求立即生效', async (t) => {
  const calls = [];
  const cloudflareFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, async text() { return '{"success":true}'; } };
  };
  const sent = [];
  const mailer = { send: async (msg) => { sent.push(msg); } };
  const s = await setup(t, {
    cloudflareFetch, mailer,
    config: { cloudflare: { zoneId: 'zone_test', apiToken: 'cf-secret-token' } },
  });
  const id = insertReport(s.db, {
    slug: 'notify-check', title: '通知检查报告',
    publishedAt: new Date(Date.now() - 5 * 86400_000).toISOString(),
  });
  const t0 = new Date().toISOString();
  s.db.run(`INSERT INTO report_subscriptions(public_id, report_id, email, status, since_seq, created_at, activated_at)
    VALUES('sub-notify-1', :rid, 'reader@example.com', 'active', 0, :t, :t)`, { rid: id, t: t0 });
  const { cookie, csrf } = await login(s.app);
  const beforeOutbox = s.db.get('SELECT COUNT(*) AS n FROM mail_outbox').n;
  assert.equal(beforeOutbox, 0);
  assert.equal(s.db.get('SELECT notified_seq FROM reports WHERE id = :id', { id }).notified_seq, 0, '当前版本 seq=1、notify=1 且尚未通知');

  assert.ok(!(await s.app.inject({ url: '/' })).body.includes('report-hot.svg'));
  const mark = await postForm(s.app, cookie, csrf, `/admin/reports/${id}/hot`, { hot: '1', returnTo: '/admin' });
  assert.equal(mark.statusCode, 303);
  await s.app.cloudflareCache.drain();
  assert.equal(calls.length, 0, '不调用 Cloudflare purge');
  assert.equal(s.db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'cloudflare.purge.auto'").n, 0);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM mail_outbox').n, beforeOutbox, '不新增订阅邮件');
  assert.equal(s.db.get('SELECT notified_seq FROM reports WHERE id = :id', { id }).notified_seq, 0, '标记热点不推进 notified_seq');
  assert.equal(sent.length, 0);
  assert.ok((await s.app.inject({ url: '/' })).body.includes('/static/img/report-hot.svg?v=test-asset'), '前台下一次请求即生效');
  assert.ok((await s.app.inject({ url: '/admin', cookies: { rs_sess: cookie } })).body.includes('/static/img/report-hot.svg?v=test-asset'), '后台下一次请求即生效');

  const unmark = await postForm(s.app, cookie, csrf, `/admin/reports/${id}/hot`, { hot: '0', returnTo: '/admin' });
  assert.equal(unmark.statusCode, 303);
  await s.app.cloudflareCache.drain();
  assert.equal(calls.length, 0);
  assert.equal(s.db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'cloudflare.purge.auto'").n, 0);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM mail_outbox').n, beforeOutbox);
  assert.equal(s.db.get('SELECT notified_seq FROM reports WHERE id = :id', { id }).notified_seq, 0, '取消热点不推进 notified_seq');
  assert.ok(!(await s.app.inject({ url: '/' })).body.includes('report-hot.svg'));
});
