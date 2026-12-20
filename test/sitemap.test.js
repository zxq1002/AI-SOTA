// sitemap.xml 与 robots.txt：只列读者可直接访问的规范页面，绝对地址只取显式配置的 PUBLIC_URL。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { sitemapXml } from '../src/views/public.js';

const W3C_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const w3c = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lastmodOf = (xml, url) => {
  const match = xml.match(new RegExp(`<url><loc>${escapeRe(url)}</loc>(?:<lastmod>([^<]*)</lastmod>)?</url>`));
  assert.ok(match, `缺少 sitemap 条目：${url}`);
  return match[1] || null;
};

async function setup(t, extra = {}) {
  const db = openDb(':memory:');
  let now = new Date('2026-12-01T01:02:03.000Z');
  const app = buildApp({ db, mailer: null, briefingClock: () => now, config: {
    siteTitle: '测试站点', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'sitemap-pass',
    sessionSecret: 'test-secret', secureCookies: false, maxUploadMB: 5, localConfigPath: '/nonexistent/sitemap.json', ...extra,
  } });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  // 直接经存储层发布，覆盖公开、私密、未上架与分组几种状态
  const seed = (slug, { publish = true, visibility = 'public', group, category = 'external' } = {}) => {
    const draft = app.store.createDraft({ sourceName: `${slug}.md`, raw: `# ${slug}\n\n正文。`, actor: 'test',
      overrides: { target: 'new', category, slug, visibility } });
    return app.store.commitDraft(draft.id, { publish, meta: group ? { group } : {},
      password: visibility === 'private' ? 'private-pass' : undefined }, 'test').report;
  };
  const locs = (xml) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const feed = app.briefings.createFeed({ channel_key: 'muse', name: '资讯索引测试' }, 'test');
  const seedBriefing = (date, { adopt = true, publish = true } = {}) => {
    const receipt = app.briefings.submitAdmin({ feed_id: feed.id, brief_date: date, title: `资讯 ${date}`,
      generated_at: `${date}T09:00:00+08:00`, markdown: `# 资讯 ${date}\n\n公开技术资讯正文。`, tags: ['技术'] }, 'test');
    if (adopt) app.briefings.adoptCandidate(receipt.briefing_id,
      { ...app.briefings.previewCandidate(receipt.briefing_id), publish }, 'test');
    return app.briefings.get(receipt.briefing_id);
  };
  const cas = (id) => {
    const b = app.briefings.get(id);
    return { pending_revision: b.pending_revision, current_version_id: b.current_version_id,
      metadata_revision: b.metadata_revision, scan_config_revision: b.scan_config_revision };
  };
  const setNow = (value) => { now = new Date(value); };
  return { app, db, seed, locs, feed, seedBriefing, cas, setNow };
}

test('sitemap 列出首页、关于、议题、分组与公开报告，排除分类筛选页、私密、未上架与无公开成员的分组', async (t) => {
  const { app, seed, locs } = await setup(t);
  seed('public-a', { group: '公开分组', category: 'discussion' });
  seed('中文报告');
  seed('private-b', { visibility: 'private', group: '私密分组' });
  seed('draft-c', { publish: false, category: 'interpretation' });

  const res = await app.inject('/sitemap.xml');
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /^application\/xml; charset=utf-8/);
  assert.equal(res.headers['cache-control'], 'public, max-age=600');
  assert.match(res.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);

  const list = locs(res.body);
  const base = 'https://reports.test';
  for (const loc of ['/', '/about', '/topics', '/briefings',
    `/g/${encodeURIComponent(app.store.getGroup(app.store.getReportBySlug('public-a').group_id).slug)}`,
    '/r/public-a', `/r/${encodeURIComponent('中文报告')}`]) {
    assert.ok(list.includes(base + loc), loc);
  }
  assert.equal(new Set(list).size, list.length, '不重复');
  // 分类筛选页与首页、分类导航重复，不再列入 sitemap；分类页自身仍在站内导航中可访问
  assert.ok(list.every((loc) => !loc.includes('?cat=')), '不包含分类筛选页');
  // 私密、未上架报告及只含私密报告的分组都不列入
  const text = res.body;
  for (const hidden of ['private-b', 'draft-c', '?cat=']) assert.ok(!text.includes(hidden), hidden);
  assert.equal(app.store.getReportBySlug('draft-c').category, 'interpretation', '未上架报告确实属于该分类');
  const privateGroup = app.store.getGroup(app.store.getReportBySlug('private-b').group_id);
  assert.ok(!list.includes(`${base}/g/${encodeURIComponent(privateGroup.slug)}`), '无公开成员的分组');
  // 非 ASCII 已百分号编码；lastmod 为 W3C 日期时间
  assert.ok(list.every((l) => /^[\x21-\x7e]+$/.test(l)), '地址只含可打印 ASCII');
  assert.match(text, /<url><loc>https:\/\/reports\.test\/r\/public-a<\/loc><lastmod>\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ<\/lastmod><\/url>/);
  assert.ok(!/<lastmod><\/lastmod>/.test(text));
});

test('sitemap 包含超过一页的全部已上架资讯，保留原节点并排除候选、草稿、下架与已删除项', async (t) => {
  const { app, seed, locs, feed, seedBriefing, cas } = await setup(t);
  seed('existing-report', { group: '已有分组' });
  const before = locs((await app.inject('/sitemap.xml')).body);
  const published = Array.from({ length: 28 }, (_, i) => seedBriefing(`2026-09-${String(i + 1).padStart(2, '0')}`));
  const pending = seedBriefing('2026-08-01', { adopt: false });
  const draft = seedBriefing('2026-08-02', { publish: false });
  const hidden = seedBriefing('2026-08-03');
  app.briefings.unpublish(hidden.id, cas(hidden.id), 'test');
  const deleted = seedBriefing('2026-08-04');
  app.briefings.deleteBriefing(deleted.id, cas(deleted.id), 'test');
  app.briefings.updateFeed(feed.id, { enabled: false }, 'test');

  const response = await app.inject('/sitemap.xml');
  const urls = locs(response.body);
  assert.equal(urls.length, before.length + published.length);
  assert.equal(new Set(urls).size, urls.length);
  assert.ok(before.every((url) => urls.includes(url)), '原报告、分类、分组与固定页面均保留');
  for (const b of published) {
    const url = `https://reports.test/briefings/${encodeURIComponent(b.slug)}`;
    assert.ok(urls.includes(url), b.brief_date);
    const lastmod = lastmodOf(response.body, url);
    assert.match(lastmod, W3C_RE);
    assert.equal(lastmod, w3c(b.current_version.created_at), 'lastmod 取当前公开版本创建时间');
    assert.equal((await app.inject(`/briefings/${encodeURIComponent(b.slug)}`)).statusCode, 200);
  }
  for (const b of [pending, draft, hidden, deleted]) assert.ok(!urls.some((url) => url.includes(b.slug)));
  assert.ok(urls.every((url) => !/[?#]/.test(url)), '没有查询参数、资讯分页、筛选或条目定位参数');
  assert.ok(!response.body.includes('raw.md'));
});

test('资讯 sitemap 随采用、上架、下架与修订更新，URL 不使用候选内容或请求参数', async (t) => {
  const { app, seedBriefing, cas, locs } = await setup(t);
  const b = seedBriefing('2026-08-05', { publish: false });
  const url = `https://reports.test/briefings/${encodeURIComponent(b.slug)}`;
  const listed = async () => locs((await app.inject('/sitemap.xml')).body).includes(url);
  assert.equal(await listed(), false);
  app.briefings.publish(b.id, cas(b.id), 'test');
  assert.equal(await listed(), true);
  app.briefings.unpublish(b.id, cas(b.id), 'test');
  assert.equal(await listed(), false);
  app.briefings.publish(b.id, cas(b.id), 'test');
  app.briefings.submitAdmin({ feed_id: b.feed_id, brief_date: b.brief_date, title: '尚未采用的修订',
    generated_at: '2026-08-05T09:00:00+08:00', markdown: '尚未采用的正文。' }, 'test');
  const response = await app.inject('/sitemap.xml?i=1&tag=技术');
  assert.equal(locs(response.body).filter((entry) => entry === url).length, 1);
  assert.ok(!response.body.includes('尚未采用'));
});

test('资讯 lastmod 取当前公开版本创建时间，不随候选操作、改日期与上下架变化，仅在新公开版本时更新', async (t) => {
  const { app, seedBriefing, cas, setNow } = await setup(t);
  const b = seedBriefing('2026-11-01');
  const id = b.id;
  const url = `https://reports.test/briefings/${encodeURIComponent(b.slug)}`;
  const sitemapLastmod = async () => {
    const match = (await app.inject('/sitemap.xml')).body.match(
      new RegExp(`<url><loc>${escapeRe(url)}</loc>(?:<lastmod>([^<]*)</lastmod>)?</url>`));
    return match ? match[1] || null : null;
  };
  const versionTime = (versionId) => w3c(app.briefings.getVersion(id, versionId).created_at);
  const firstVersion = b.current_version_id;
  const initial = await sitemapLastmod();
  assert.match(initial, W3C_RE);
  assert.equal(initial, versionTime(firstVersion));

  // 待审候选接收、后台编辑候选、拒绝候选、改日期与未改变公开内容的上下架都不改变 lastmod
  setNow('2026-12-01T01:03:03.000Z');
  app.briefings.submitAdmin({ feed_id: b.feed_id, brief_date: b.brief_date, title: '待审候选',
    generated_at: '2026-11-01T09:00:00+08:00', markdown: '# 待审候选\n\n尚未公开的正文。' }, 'test');
  const received = app.briefings.get(id);
  assert.notEqual(w3c(received.updated_at), initial, 'updated_at 已随后台编辑操作变化');
  assert.equal(await sitemapLastmod(), initial);

  setNow('2026-12-01T01:04:03.000Z');
  app.briefings.edit(id, { feed_id: b.feed_id, brief_date: b.brief_date, title: '后台编辑候选',
    generated_at: '2026-11-01T09:00:00+08:00', markdown: '# 后台编辑候选\n\n仍在待审的正文。' }, cas(id), 'test');
  assert.equal(await sitemapLastmod(), initial);

  setNow('2026-12-01T01:05:03.000Z');
  app.briefings.rejectCandidate(id, cas(id), 'test');
  assert.equal(await sitemapLastmod(), initial);

  setNow('2026-12-01T01:06:03.000Z');
  app.briefings.correctDate(id, '2026-11-02', cas(id), 'test');
  assert.equal(await sitemapLastmod(), initial);

  setNow('2026-12-01T01:07:03.000Z');
  app.briefings.unpublish(id, cas(id), 'test');
  assert.equal(await sitemapLastmod(), null, '下架期间不列入 sitemap');

  setNow('2026-12-01T01:08:03.000Z');
  app.briefings.publish(id, cas(id), 'test');
  const republished = app.briefings.get(id);
  assert.notEqual(w3c(republished.published_at), initial, 'published_at 已随重新上架变化');
  assert.equal(await sitemapLastmod(), initial, '重新上架未产生新公开版本');

  // 人工采用候选生成新公开版本：lastmod 更新为新版本创建时间
  setNow('2026-12-01T01:09:03.000Z');
  app.briefings.submitAdmin({ feed_id: b.feed_id, brief_date: '2026-11-02', title: '人工采用修订',
    generated_at: '2026-11-02T09:00:00+08:00', markdown: '# 人工采用修订\n\n新的公开正文。' }, 'test');
  const adopted = app.briefings.adoptCandidate(id, { ...app.briefings.previewCandidate(id), publish: true }, 'test');
  const adoptedLastmod = await sitemapLastmod();
  assert.equal(adoptedLastmod, w3c(adopted.version.created_at));
  assert.notEqual(adoptedLastmod, initial);

  // 恢复历史版本同样生成新公开版本，lastmod 随之更新
  setNow('2026-12-01T01:10:03.000Z');
  app.briefings.restoreVersion(id, firstVersion, cas(id), 'test');
  const restored = app.briefings.get(id);
  const restoredLastmod = await sitemapLastmod();
  assert.equal(restoredLastmod, w3c(restored.current_version.created_at));
  assert.notEqual(restoredLastmod, adoptedLastmod);
  assert.equal(restored.current_version.seq, 3);
});

test('自动上架的资讯在 sitemap 中以自动创建版本的创建时间为 lastmod', async (t) => {
  const { app, setNow } = await setup(t);
  setNow('2026-12-01T02:00:00.000Z');
  const autoFeed = app.briefings.createFeed({ channel_key: 'claude', name: '自动系列', publish_policy: 'auto_first' }, 'test');
  const token = app.briefings.createToken({ name: '自动推送', channel_key: 'claude', feed_ids: [autoFeed.id],
    scopes: ['briefings:submit', 'briefings:read-own'], transports: ['http'] }, 'test');
  const identity = app.briefings.authenticate(token.token, 'http');
  const receipt = app.briefings.submit({ feed_id: autoFeed.id, brief_date: '2026-12-01', title: '自动资讯',
    generated_at: '2026-12-01T09:00:00+08:00', markdown: '# 自动资讯\n\n自动上架的公开正文。' }, identity, { transport: 'http' });
  assert.equal(receipt.submission_status, 'adopted');
  const published = app.briefings.get(receipt.briefing_id);
  assert.equal(published.status, 'published');
  const url = `https://reports.test/briefings/${encodeURIComponent(published.slug)}`;
  const lastmod = lastmodOf((await app.inject('/sitemap.xml')).body, url);
  assert.match(lastmod, W3C_RE);
  assert.equal(lastmod, w3c(published.current_version.created_at));
});

test('sitemap 随上架、下架实时更新，不缓存在进程内', async (t) => {
  const { app, seed, locs } = await setup(t);
  const r = seed('later', { publish: false });
  const laterUrl = 'https://reports.test/r/later';
  const hasLater = async () => locs((await app.inject('/sitemap.xml')).body).some((entry) => entry === laterUrl);
  assert.equal(await hasLater(), false);
  app.store.setStatus(r.id, 'published', 'test');
  assert.equal(await hasLater(), true);
  app.store.setStatus(r.id, 'unpublished', 'test');
  assert.equal(await hasLater(), false);
});

test('robots 声明内容信号并引用 sitemap；地址不随请求 Host 变化，未配置有效 PUBLIC_URL 时不提供 sitemap', async (t) => {
  const { app, seed, locs } = await setup(t);
  seed('public-a');
  const robots = await app.inject('/robots.txt');
  assert.equal(robots.statusCode, 200);
  assert.match(robots.headers['content-type'], /^text\/plain; charset=utf-8/);
  assert.equal(robots.headers['cache-control'], 'public, max-age=600', '显式短缓存，CDN 不按静态文件长期缓存');
  // 非注释行：内容信号位于 User-agent: * 组内，原有禁止规则不变
  const rules = robots.body.split('\n').filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(rules, ['User-agent: *', 'Content-Signal: search=yes, ai-input=yes, ai-train=no',
    'Disallow: /admin', 'Disallow: /api', 'Disallow: /internal', 'Disallow: /topics/',
    'Disallow: /mcp/', 'Disallow: /briefings-api/', 'Disallow: /oauth/', 'Disallow: /subscribe/', 'Disallow: /unsubscribe/',
    'Sitemap: https://reports.test/sitemap.xml']);
  // 政策正文以注释给出，含权利保留声明；注释行不会被爬虫当作规则
  assert.match(robots.body, /^# As a condition of accessing this website/);
  assert.match(robots.body, /\n# ANY RESTRICTIONS EXPRESSED VIA CONTENT SIGNALS ARE EXPRESS RESERVATIONS OF RIGHTS UNDER ARTICLE 4/);
  assert.ok(robots.body.split('\n').every((l) => l === '' || l.startsWith('#') || /^[A-Za-z-]+: \S/.test(l)), '只有注释、空行与指令');
  assert.match(robots.body, /\nSitemap: https:\/\/reports\.test\/sitemap\.xml\n$/);
  const forged = await app.inject({ url: '/sitemap.xml', headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example' } });
  assert.ok(locs(forged.body).every((l) => l.startsWith('https://reports.test/')));
  assert.ok(!forged.body.includes('evil.example'));

  for (const publicUrl of ['', 'not a url', 'https://reports.test/sub/path']) {
    await t.test(`PUBLIC_URL=${JSON.stringify(publicUrl)}`, async (tt) => {
      const { app: bare } = await setup(tt, { publicUrl });
      const sm = await bare.inject({ url: '/sitemap.xml', headers: { host: 'evil.example' } });
      assert.equal(sm.statusCode, 404);
      const rb = await bare.inject({ url: '/robots.txt', headers: { host: 'evil.example' } });
      assert.equal(rb.statusCode, 200);
      assert.ok(!rb.body.includes('Sitemap:'));
      assert.match(rb.body, /\nContent-Signal: search=yes, ai-input=yes, ai-train=no\n/, '内容信号不依赖 PUBLIC_URL');
      assert.ok(!rb.body.includes('evil.example'));
    });
  }
});

test('sitemap 总条数不超过协议上限 50 000', () => {
  const groups = Array.from({ length: 2000 }, (_, i) => ({ slug: `g${i}`, lastmod: '2026-10-14T00:00:00Z' }));
  const reports = Array.from({ length: 49000 }, (_, i) => ({ slug: `r${i}`, lastmod: '2026-10-14T00:00:00Z' }));
  const xml = sitemapXml({ origin: 'https://reports.test', lastUpdated: null, reports, groups });
  assert.equal((xml.match(/<url>/g) || []).length, 50000);
  assert.ok(xml.includes('<loc>https://reports.test/</loc>'), '固定页面排在前面，不被截掉');
  assert.match(xml, /<\/urlset>\n$/);
});
