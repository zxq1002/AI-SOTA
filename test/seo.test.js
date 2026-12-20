// 搜索引擎优化：规范地址、结构化数据、首页标题与尾斜杠跳转
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { homePage, reportPage } from '../src/views/public.js';
import { jsonLdText } from '../src/views/layout.js';
import { renderMarkdown } from '../src/lib/markdown.js';
import { catName } from '../src/lib/categories.js';
import { briefingsPage } from '../src/views/briefings.js';
import { unlockPage, messagePage } from '../src/views/public.js';

function withConfig(patch, fn) {
  const saved = Object.fromEntries(Object.keys(patch).map((k) => [k, config[k]]));
  Object.assign(config, patch);
  try { return fn(); } finally { Object.assign(config, saved); }
}

const ORIGIN = 'https://reports.test';
const canonicalOf = (page) => (page.match(/<link rel="canonical" href="([^"]*)">/) || [])[1];
const titleOf = (page) => (page.match(/<title>([^<]*)<\/title>/) || [])[1];
const jsonLdOf = (page) => {
  const m = page.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g) || [];
  assert.ok(m.length <= 1, '每页至多一段 JSON-LD');
  if (!m.length) return null;
  const openEnd = m[0].indexOf('>');
  const closeStart = m[0].lastIndexOf('</script>');
  return JSON.parse(m[0].slice(openEnd + 1, closeStart));
};
const node = (ld, type) => ld['@graph'].find((n) => n['@type'] === type);

function readingPage({ report = {}, version = {}, isHistory = false } = {}) {
  const content = '# 标题\n\n正文。';
  const rendered = renderMarkdown(content);
  const v = { ...rendered, content, toc: JSON.stringify(rendered.toc), seq: 2, label: 'v1.2', words: 1234,
    created_at: '2026-10-12T08:00:00.000Z', ...version };
  return String(reportPage({
    report: { id: 1, title: '限流最佳实践', slug: '全局 限流', category: 'external', status: 'published', visibility: 'public',
      summary: '摘要', tags: '限流,网关', published_at: '2026-10-01T02:03:04.000Z', created_at: '2026-09-30T00:00:00.000Z', ...report },
    version: v, versions: [v], canDownload: true, isHistory,
  }));
}

function home(f = {}) {
  const list = { items: [], page: 1, pages: 3, total: 0, ...f.list };
  return String(homePage({ tags: [], q: '', cat: '', tag: '', snippets: {}, counts: { total: 0, byCat: {} }, feature: null, ...f, list }));
}

test('规范地址：报告页指向当前版本地址；历史版本、私密与未上架报告不输出', () => {
  withConfig({ publicUrl: ORIGIN }, () => {
    assert.equal(canonicalOf(readingPage()), `${ORIGIN}/r/${encodeURIComponent('全局 限流')}`);
    assert.equal(canonicalOf(readingPage({ isHistory: true })), undefined);
    assert.equal(canonicalOf(readingPage({ report: { visibility: 'private' } })), undefined);
    assert.equal(canonicalOf(readingPage({ report: { status: 'unpublished' } })), undefined);
  });
  for (const url of ['', 'https://reports.test/sub']) {
    withConfig({ publicUrl: url }, () => assert.equal(canonicalOf(readingPage()), undefined, `PUBLIC_URL=${url}`));
  }
});

test('规范地址：首页不含呈现方式，第 2 页起带页码；搜索与标签页为 noindex 不输出', () => {
  withConfig({ publicUrl: ORIGIN }, () => {
    assert.equal(canonicalOf(home({ view: 'flat' })), `${ORIGIN}/`);
    assert.equal(canonicalOf(home({ cat: 'discussion' })), `${ORIGIN}/?cat=discussion`);
    assert.equal(canonicalOf(home({ cat: 'discussion', list: { page: 2 } })), `${ORIGIN}/?cat=discussion&amp;page=2`);
    assert.equal(canonicalOf(home({ q: 'agent' })), undefined);
    assert.equal(canonicalOf(home({ tag: '大模型' })), undefined);
  });
});

test('分类筛选页仍可访问、保留站内导航与自引用 canonical 且无 noindex，但不列入 sitemap', async (t) => {
  const db = openDb(':memory:');
  const app = buildApp({ db, mailer: null, config: {
    siteTitle: '测试站点', publicUrl: ORIGIN, adminUser: 'admin', adminPassword: 'seo-pass',
    sessionSecret: 'test-secret', secureCookies: false, localConfigPath: '/nonexistent/seo.json',
  } });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const savedUrl = config.publicUrl;
  config.publicUrl = ORIGIN;
  t.after(() => { config.publicUrl = savedUrl; });
  const draft = app.store.createDraft({ sourceName: 'cat.md', raw: '# 分类报告\n\n正文。', actor: 'test',
    overrides: { target: 'new', category: 'discussion', slug: 'cat-report' } });
  app.store.commitDraft(draft.id, { publish: true }, 'test');

  const page = await app.inject('/?cat=discussion');
  assert.equal(page.statusCode, 200);
  assert.equal(canonicalOf(page.body), `${ORIGIN}/?cat=discussion`, '分类页规范地址自引用');
  assert.deepEqual([...page.body.matchAll(/<meta name="robots" content="([^"]*)">/g)].map((m) => m[1]), [], '分类页未加 noindex');
  assert.ok(page.body.includes('href="/?cat=discussion"'), '分类链接仍保留在站内导航中');

  const sitemap = await app.inject('/sitemap.xml');
  assert.equal(sitemap.statusCode, 200);
  assert.ok(!sitemap.body.includes('?cat='), 'sitemap 不再包含分类筛选页');
  assert.ok(sitemap.body.includes(`<loc>${ORIGIN}/r/cat-report</loc>`), '公开报告仍保留');
});

test('公开报告标签筛选页保留 noindex 并移除 nofollow，分类与布局组合一致', () => {
  const robotsOf = (page) => [...String(page).matchAll(/<meta name="robots" content="([^"]*)">/g)].map((match) => match[1]);
  for (const cat of ['', 'discussion', 'external']) {
    for (const view of ['group', 'flat']) {
      assert.deepEqual(robotsOf(home({ tag: '智能体', cat, view })), ['noindex']);
      assert.deepEqual(robotsOf(home({ tag: '没有匹配报告的标签', cat, view })), ['noindex']);
    }
  }
  assert.deepEqual(robotsOf(home({ q: 'agent' })), ['noindex, nofollow']);
  assert.deepEqual(robotsOf(home({ q: 'agent', tag: '智能体' })), ['noindex, nofollow'], '带搜索条件时沿用搜索页策略');
  assert.deepEqual(robotsOf(home()), []);
  assert.deepEqual(robotsOf(home({ cat: 'discussion', view: 'flat' })), []);
  assert.deepEqual(robotsOf(readingPage({ report: { visibility: 'private' } })), ['noindex, nofollow']);
  assert.deepEqual(robotsOf(unlockPage({ report: { id: 1, slug: 'private' } })), ['noindex, nofollow']);
  assert.deepEqual(robotsOf(messagePage({ title: '流程页', message: '仍不索引' })), ['noindex, nofollow']);
  const briefing = String(briefingsPage({ list: { items: [], total: 0, page: 1, pages: 1 }, filters: { tag: '智能体' } }));
  assert.deepEqual(robotsOf(briefing), ['noindex'], '资讯筛选页不索引，允许跟踪链接');
});

test('资讯搜索与筛选页不索引并允许跟踪链接，列表及正常分页保持可索引', async (t) => {
  const db = openDb(':memory:');
  const app = buildApp({ db, mailer: null, config: {
    siteTitle: '测试站点', publicUrl: ORIGIN, adminUser: 'admin', adminPassword: 'seo-pass',
    sessionSecret: 'test-secret', secureCookies: false, localConfigPath: '/nonexistent/seo.json',
  } });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const savedUrl = config.publicUrl;
  config.publicUrl = ORIGIN;
  t.after(() => { config.publicUrl = savedUrl; });
  const feed = app.briefings.createFeed({ channel_key: 'muse', name: '资讯索引测试' }, 'test');
  const receipt = app.briefings.submitAdmin({ feed_id: feed.id, brief_date: '2026-10-26', title: '公开资讯',
    generated_at: '2026-10-26T09:00:00+08:00', markdown: '公开技术资讯正文。', tags: ['技术'] }, 'test');
  app.briefings.adoptCandidate(receipt.briefing_id,
    { ...app.briefings.previewCandidate(receipt.briefing_id), publish: true }, 'test');
  const briefing = app.briefings.get(receipt.briefing_id);
  const robotsOf = (page) => [...page.matchAll(/<meta name="robots" content="([^"]*)">/g)].map((match) => match[1]);
  const filters = [
    { q: '公开' }, { q: '没有匹配的任意搜索词' }, { tag: '技术' }, { channel: 'muse' }, { feed: feed.id },
    { dateFrom: '2026-10-01' }, { dateTo: '2026-10-31' }, { q: '公开', tag: '技术', page: 2 },
  ];
  for (const filter of filters) {
    const url = `/briefings?${new URLSearchParams(filter)}`;
    const res = await app.inject(url);
    assert.equal(res.statusCode, 200, url);
    assert.deepEqual(robotsOf(res.body), ['noindex'], url);
    assert.equal(canonicalOf(res.body), undefined, url);
    if (Object.keys(filter).length === 1 && filter.q !== '没有匹配的任意搜索词') {
      assert.ok(res.body.includes(`href="/briefings/${encodeURIComponent(briefing.slug)}"`), '筛选页仍链接到公开正文');
    }
  }
  for (const [path, canonical] of [
    ['/briefings', '/briefings'], ['/briefings?page=2', '/briefings?page=2'],
    ['/briefings?q=&tag=&channel=&feed=&dateFrom=&dateTo=&page=1', '/briefings'],
    ['/briefings?q=%20%20&tag=%20', '/briefings'],
    [`/briefings/${encodeURIComponent(briefing.slug)}`, `/briefings/${encodeURIComponent(briefing.slug)}`],
  ]) {
    const res = await app.inject(path);
    assert.equal(res.statusCode, 200, path);
    assert.deepEqual(robotsOf(res.body), [], path);
    assert.equal(canonicalOf(res.body), `${ORIGIN}${canonical}`, path);
  }
});

test('首页标题：第 1 页用可配置的首页标题，分页与分类页为“页面标题 | 站点名”', () => {
  withConfig({ siteTitle: '测试站点', siteHomeTitle: '测试站点｜大模型技术报告' }, () => {
    assert.equal(titleOf(home()), '测试站点｜大模型技术报告');
    assert.equal(titleOf(home({ list: { page: 2 } })), '全部报告（第 2 页） | 测试站点');
    assert.equal(titleOf(home({ cat: 'external', list: { page: 3 } })), `${catName('external')}（第 3 页） | 测试站点`);
    assert.equal(titleOf(readingPage()), '限流最佳实践 | 测试站点');
  });
  withConfig({ siteTitle: '测试站点', siteHomeTitle: '' }, () => assert.equal(titleOf(home()), '测试站点'));
});

test('结构化数据：报告页输出 TechArticle 与面包屑，时间为 ISO 8601，绝对地址取 PUBLIC_URL', () => {
  withConfig({ publicUrl: ORIGIN, siteTitle: '测试站点' }, () => {
    const ld = jsonLdOf(readingPage());
    assert.equal(ld['@context'], 'https://schema.org');
    const url = `${ORIGIN}/r/${encodeURIComponent('全局 限流')}`;
    const a = node(ld, 'TechArticle');
    assert.equal(a.headline, '限流最佳实践');
    assert.equal(a.url, url);
    assert.equal(a.datePublished, '2026-10-01T02:03:04.000Z', '首次上架时间');
    assert.equal(a.dateModified, '2026-10-12T08:00:00.000Z', '当前版本时间');
    assert.equal(a.inLanguage, 'zh-CN');
    assert.equal(a.keywords, '限流,网关');
    assert.equal(a.wordCount, 1234);
    assert.match(a.image[0], /^https:\/\/reports\.test\/static\/img\/og-cover\.png\?v=/);
    const org = node(ld, 'Organization');
    assert.deepEqual(a.author, { '@id': org['@id'] });
    assert.equal(org.name, '测试站点');
    const crumbs = node(ld, 'BreadcrumbList').itemListElement;
    assert.deepEqual(crumbs.map((c) => [c.position, c.name, c.item]), [
      [1, '全部报告', `${ORIGIN}/`], [2, catName('external'), `${ORIGIN}/?cat=external`], [3, '限流最佳实践', url]]);
    // 先保存、后上架：版本时间早于上架时间时，修改时间不早于发布时间
    const late = node(jsonLdOf(readingPage({ version: { created_at: '2026-09-01T00:00:00.000Z' } })), 'TechArticle');
    assert.equal(late.dateModified, late.datePublished);
    // 缺少的字段省略，而不是输出 null
    const bare = node(jsonLdOf(readingPage({ report: { summary: '', tags: '' }, version: { label: null, words: 0 } })), 'TechArticle');
    for (const k of ['description', 'keywords', 'version', 'wordCount']) assert.ok(!(k in bare), k);
  });
});

test('结构化数据：历史版本、私密报告与未配置 PUBLIC_URL 时不输出', () => {
  withConfig({ publicUrl: ORIGIN }, () => {
    assert.equal(jsonLdOf(readingPage({ isHistory: true })), null);
    assert.equal(jsonLdOf(readingPage({ report: { visibility: 'private' } })), null);
  });
  withConfig({ publicUrl: '' }, () => assert.equal(jsonLdOf(readingPage()), null));
});

test('结构化数据：首页第 1 页输出 WebSite 与 Organization，筛选与分页不输出', () => {
  withConfig({ publicUrl: ORIGIN, siteTitle: '测试站点' }, () => {
    const ld = jsonLdOf(home());
    const site = node(ld, 'WebSite');
    assert.equal(site.url, `${ORIGIN}/`);
    assert.equal(site.name, '测试站点');
    assert.deepEqual(site.publisher, { '@id': node(ld, 'Organization')['@id'] });
    assert.equal(jsonLdOf(home({ cat: 'external' })), null);
    assert.equal(jsonLdOf(home({ list: { page: 2 } })), null);
  });
});

test('结构化数据：标题中的 </script> 等字符被转义，不会提前闭合脚本', () => {
  const evil = '</script><script>alert(1)</script> & \u2028';
  const text = jsonLdText({ headline: evil });
  assert.ok(!/[<>&\u2028]/.test(text));
  assert.equal(JSON.parse(text).headline, evil);
  withConfig({ publicUrl: ORIGIN }, () => {
    const page = readingPage({ report: { title: evil } });
    assert.equal(node(jsonLdOf(page), 'TechArticle').headline, evil);
    assert.ok(!page.includes('<script>alert(1)'));
  });
});

test('尾斜杠：页面地址 301 跳转到不带斜杠的地址并保留查询参数；接口与外站形式的地址不跳转', async (t) => {
  const db = openDb(':memory:');
  const app = buildApp({ db, mailer: null, config: {
    siteTitle: '测试站点', publicUrl: ORIGIN, adminUser: 'admin', adminPassword: 'seo-pass',
    sessionSecret: 'test-secret', secureCookies: false, maxUploadMB: 5, localConfigPath: '/nonexistent/seo.json',
  } });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const draft = app.store.createDraft({ sourceName: 'slash.md', raw: '# 斜杠\n\n正文。', actor: 'test', overrides: { target: 'new', slug: 'slash' } });
  app.store.commitDraft(draft.id, { publish: true }, 'test');

  for (const [from, to] of [['/r/slash/', '/r/slash'], ['/r/slash//', '/r/slash'], ['/about/', '/about'],
    ['/about/?x=1&y=%2F', '/about?x=1&y=%2F'], ['/g/%E5%88%86%E7%BB%84/', '/g/%E5%88%86%E7%BB%84'], ['/r/slash/raw.md/', '/r/slash/raw.md']]) {
    const res = await app.inject(from);
    assert.equal(res.statusCode, 301, from);
    assert.equal(res.headers.location, to, from);
  }
  assert.equal((await app.inject({ method: 'HEAD', url: '/r/slash/' })).statusCode, 301, 'HEAD');
  assert.equal((await app.inject('/r/slash')).statusCode, 200, '规范地址本身不跳转');
  assert.equal((await app.inject('/')).statusCode, 200, '根路径不跳转');
  // 去掉斜杠后形如 //host 或 /\host 的地址会被浏览器当作外站，不能跳转
  for (const url of ['//evil.test/', '/\\evil.test/', '///']) {
    const res = await app.inject(url);
    assert.ok(!res.headers.location, url);
  }
  const api = await app.inject('/api/v1/nothing/');
  assert.equal(api.statusCode, 404);
  assert.ok(!api.headers.location);
  assert.equal((await app.inject({ method: 'POST', url: '/r/slash/', payload: {} })).statusCode, 404, 'POST 不跳转');
});
