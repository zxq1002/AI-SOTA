// sitemap.xml 与 robots.txt：只列读者可直接访问的规范页面，绝对地址只取显式配置的 PUBLIC_URL。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { sitemapXml } from '../src/views/public.js';

async function setup(t, extra = {}) {
  const db = openDb(':memory:');
  const app = buildApp({ db, mailer: null, config: {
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
  return { app, db, seed, locs, feed, seedBriefing, cas };
}

test('sitemap 列出首页、关于、议题、分类、分组与公开报告，排除私密、未上架与无公开成员的分组', async (t) => {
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
  for (const loc of ['/', '/about', '/topics', '/briefings', '/?cat=discussion', '/?cat=external',
    `/g/${encodeURIComponent(app.store.getGroup(app.store.getReportBySlug('public-a').group_id).slug)}`,
    '/r/public-a', `/r/${encodeURIComponent('中文报告')}`]) {
    assert.ok(list.includes(base + loc), loc);
  }
  assert.equal(new Set(list).size, list.length, '不重复');
  // 私密、未上架报告及只含私密报告的分组、只含未上架报告的分类都不列入
  const text = res.body;
  for (const hidden of ['private-b', 'draft-c', 'cat=interpretation']) assert.ok(!text.includes(hidden), hidden);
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
    assert.ok(response.body.includes(`<url><loc>${url}</loc></url>`), '未使用管理更新时间生成 lastmod');
    assert.equal((await app.inject(`/briefings/${encodeURIComponent(b.slug)}`)).statusCode, 200);
  }
  for (const b of [pending, draft, hidden, deleted]) assert.ok(!urls.some((url) => url.includes(b.slug)));
  assert.ok(urls.every((url) => !/[?#]/.test(url) || url.includes('/?cat=')), '没有资讯分页、筛选或条目定位参数');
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

test('sitemap 随上架、下架实时更新，不缓存在进程内', async (t) => {
  const { app, seed, locs } = await setup(t);
  const r = seed('later', { publish: false });
  assert.ok(!locs((await app.inject('/sitemap.xml')).body).includes('https://reports.test/r/later'));
  app.store.setStatus(r.id, 'published', 'test');
  assert.ok(locs((await app.inject('/sitemap.xml')).body).includes('https://reports.test/r/later'));
  app.store.setStatus(r.id, 'unpublished', 'test');
  assert.ok(!locs((await app.inject('/sitemap.xml')).body).includes('https://reports.test/r/later'));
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
  const xml = sitemapXml({ origin: 'https://reports.test', lastUpdated: null, reports, groups, categories: [{ key: 'external' }] });
  assert.equal((xml.match(/<url>/g) || []).length, 50000);
  assert.ok(xml.includes('<loc>https://reports.test/</loc>'), '固定页面排在前面，不被截掉');
  assert.match(xml, /<\/urlset>\n$/);
});
