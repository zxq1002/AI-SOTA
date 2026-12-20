// 面向 AI 代理的读取方式：Accept: text/markdown 内容协商与 Link 响应头。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { prefersMarkdown, linkHeader } from '../src/lib/negotiate.js';
import { config as viewConfig } from '../src/config.js';

const MD = { accept: 'text/markdown' };
// 常见浏览器的 Accept：不含 text/markdown，必须继续得到 HTML
const BROWSER = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8' };

async function setup(t, extra = {}) {
  const db = openDb(':memory:');
  const app = buildApp({ db, mailer: null, config: {
    siteTitle: '测试站点', siteTagline: '测试简介', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'agent-pass',
    sessionSecret: 'test-secret', secureCookies: false, maxUploadMB: 5, localConfigPath: '/nonexistent/agent.json', ...extra,
  } });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const seed = (slug, body, { publish = true, visibility = 'public', group, category = 'external', summary } = {}) => {
    const draft = app.store.createDraft({ sourceName: `${slug}.md`, raw: body, actor: 'test',
      overrides: { target: 'new', category, slug, visibility, summary } });
    return app.store.commitDraft(draft.id, { publish, meta: group ? { group } : {},
      password: visibility === 'private' ? 'private-pass' : undefined }, 'test').report;
  };
  return { app, db, seed };
}

test('协商规则：只有显式要求且不低于 HTML 偏好时才返回 Markdown', () => {
  for (const [accept, expected] of [
    ['text/markdown', true],
    ['text/markdown, text/html;q=0.9', true],
    ['text/html;q=0.5, text/markdown', true],
    ['text/markdown;q=0.8, */*;q=0.8', true],
    ['TEXT/MARKDOWN', true],
    [BROWSER.accept, false],
    ['*/*', false],
    ['text/*', false],
    ['', false],
    [undefined, false],
    ['text/html, text/markdown;q=0.5', false],
    ['text/markdown;q=0', false],
    ['text/markdown;q=0.5, text/*', false],
    ['text/markdown;q=abc', false],
    ['text/markdown;q=1.5', false],
    ['text/markdown;q=0.001', true],
    ['text/markdown; charset=utf-8', true],
  ]) assert.equal(prefersMarkdown(accept), expected, String(accept));
  assert.equal(linkHeader([{ href: '/a', rel: 'alternate', type: 'text/markdown' }, null, { href: '/s', rel: 'sitemap' }]),
    '</a>; rel="alternate"; type="text/markdown", </s>; rel="sitemap"');
  // RFC 8187：attr-char 之外的字符（含 encodeURIComponent 保留的 ' ( ) *）都须百分号编码
  const titled = linkHeader([{ href: '/x', rel: 'alternate', title: "John's (Draft)* 报告" }]);
  assert.equal(titled, "</x>; rel=\"alternate\"; title*=UTF-8''John%27s%20%28Draft%29%2A%20%E6%8A%A5%E5%91%8A");
  assert.match(titled.split("UTF-8''")[1], /^[A-Za-z0-9!#$&+\-.^_`|~%]+$/, '只含 attr-char 与百分号编码');
});

test('报告页：Markdown 请求内联返回原文，浏览器仍得 HTML；两种表示互相以 Link 声明', async (t) => {
  const { app, seed } = await setup(t);
  const body = '# 报告甲\n\n> 版本：v1.0\n\n| 列 | 值 |\n|---|---|\n| a | 1 |\n\n```mermaid\ngraph TD; A-->B\n```\n';
  seed('report-a', body);

  const md = await app.inject({ url: '/r/report-a', headers: MD });
  assert.equal(md.statusCode, 200);
  assert.match(md.headers['content-type'], /^text\/markdown; charset=utf-8/);
  assert.equal(md.body, app.store.getVersionById(app.store.getReportBySlug('report-a').current_version_id).content, '与下载原文一致');
  assert.equal(md.headers['content-disposition'], undefined, '内联返回，不触发下载');
  assert.equal(md.headers['cache-control'], 'public, max-age=300, must-revalidate');
  assert.match(md.headers.vary, /(^|, )Accept(,|$)/);
  assert.match(md.headers.link, /<\/r\/report-a>; rel="alternate"; type="text\/html"/);
  assert.match(md.headers.link, /<\/sitemap\.xml>; rel="sitemap"/);

  const html = await app.inject({ url: '/r/report-a', headers: BROWSER });
  assert.equal(html.statusCode, 200);
  assert.match(html.headers['content-type'], /^text\/html/);
  assert.match(html.headers.vary, /(^|, )Accept(,|$)/);
  assert.match(html.headers.link, /<\/r\/report-a\/raw\.md>; rel="alternate"; type="text\/markdown"/);
  assert.match(html.headers.link, /<\/feed\.xml>; rel="alternate"; type="application\/rss\+xml"/);
  assert.match((await app.inject('/r/report-a')).headers['content-type'], /^text\/html/, '未带 Accept 时为 HTML');

  // 下载接口不变：仍为附件
  const raw = await app.inject('/r/report-a/raw.md');
  assert.match(raw.headers['content-disposition'], /^attachment/);
});

test('公开 raw.md 的唯一 canonical 对应 HTML，保留下载与原有 Link，不信任请求主机或参数', async (t) => {
  const { app, seed } = await setup(t);
  const report = seed('中文报告', '# 中文报告\n\n公开正文。');
  const path = `/r/${encodeURIComponent(report.slug)}`;
  const target = `https://reports.test${path}`;
  const previous = viewConfig.publicUrl;
  viewConfig.publicUrl = 'https://reports.test';
  t.after(() => { viewConfig.publicUrl = previous; });
  const html = await app.inject(path);
  assert.ok(html.body.includes(`<link rel="canonical" href="${target}">`));

  for (const suffix of ['', '?i=1&utm_source=test']) {
    const response = await app.inject({ url: `${path}/raw.md${suffix}`,
      headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example' } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, app.store.getVersionById(report.current_version_id).content);
    assert.match(response.headers['content-type'], /^text\/markdown; charset=utf-8/);
    assert.match(response.headers['content-disposition'], /^attachment/);
    const canonical = [...response.headers.link.matchAll(/<([^>]+)>; rel="canonical"/g)].map((match) => match[1]);
    assert.deepEqual(canonical, [target]);
    assert.ok(!target.includes('%25'), '中文 slug 只编码一次');
    assert.ok(!response.headers.link.includes('evil.example'));
    assert.match(response.headers.link, /<\/feed\.xml>; rel="alternate"; type="application\/rss\+xml"/);
    assert.match(response.headers.link, /<\/sitemap\.xml>; rel="sitemap"/);
    assert.equal(response.headers['x-robots-tag'], undefined);
  }
});

test('raw canonical 不扩展到历史版本、未上架报告或错误页，站点地址缺失时省略', async (t) => {
  const { app, seed } = await setup(t);
  const report = seed('canonical-history', '# 报告\n\n第一版。');
  const next = app.store.createDraft({ sourceName: 'canonical-history.md', raw: '# 报告\n\n第二版。',
    actor: 'test', overrides: { target: String(report.id) } });
  app.store.commitDraft(next.id, { publish: true }, 'test');
  app.store.setVersionVisible(app.store.getVersion(report.id, 1).id, true, 'test');
  const history = await app.inject('/r/canonical-history/v/1/raw.md');
  assert.equal(history.statusCode, 200);
  assert.ok(!(history.headers.link || '').includes('rel="canonical"'));
  seed('not-published', '# 尚未上架', { publish: false });
  for (const path of ['/r/not-published/raw.md', '/r/missing/raw.md']) {
    const response = await app.inject(path);
    assert.equal(response.statusCode, 404);
    assert.ok(!(response.headers.link || '').includes('rel="canonical"'));
  }
  for (const publicUrl of ['', 'https://reports.test/base']) {
    const { app: bare, seed: seedBare } = await setup(t, { publicUrl });
    seedBare('without-origin', '# 无站点地址');
    const response = await bare.inject({ url: '/r/without-origin/raw.md', headers: { host: 'evil.example' } });
    assert.equal(response.statusCode, 200);
    assert.ok(!(response.headers.link || '').includes('rel="canonical"'));
    assert.match(response.headers.link, /<\/feed\.xml>/);
  }
});

test('历史版本：公开的历史版本可按 Markdown 读取，隐藏版本不可', async (t) => {
  const { app, seed } = await setup(t);
  const r = seed('report-h', '# 报告\n\n第一版正文。');
  const d2 = app.store.createDraft({ sourceName: 'report-h.md', raw: '# 报告\n\n第二版正文。', actor: 'test', overrides: { target: String(r.id) } });
  app.store.commitDraft(d2.id, { publish: true }, 'test');
  const v1 = app.store.getVersion(r.id, 1);
  assert.equal((await app.inject({ url: '/r/report-h/v/1', headers: MD })).statusCode, 404, '未公开的历史版本');
  // 管理员可查看未公开的历史版本：HTML、Markdown 与下载都不得进入共享缓存
  const login = await app.inject({ method: 'POST', url: '/admin/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'username=admin&password=agent-pass' });
  const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
  for (const [url, headers] of [['/r/report-h/v/1', BROWSER], ['/r/report-h/v/1', MD], ['/r/report-h/v/1/raw.md', {}]]) {
    const res = await app.inject({ url, headers, cookies });
    assert.equal(res.statusCode, 200, `${url} ${headers.accept || ''}`);
    assert.ok(res.body.includes('第一版正文'));
    assert.equal(res.headers['cache-control'], 'private, no-store', `${url} ${headers.accept || ''}`);
  }
  app.store.setVersionVisible(v1.id, true, 'test');
  const md = await app.inject({ url: '/r/report-h/v/1', headers: MD });
  assert.equal(md.statusCode, 200);
  assert.equal(md.body, v1.content);
  assert.equal(md.headers['cache-control'], 'public, max-age=300, must-revalidate', '公开后使用公开短缓存');
  const html = await app.inject({ url: '/r/report-h/v/1', headers: BROWSER });
  assert.match(html.headers.link, /<\/r\/report-h\/v\/1\/raw\.md>; rel="alternate"; type="text\/markdown"/);
  assert.equal((await app.inject('/r/report-h/v/1/raw.md')).headers['cache-control'], 'public, max-age=300, must-revalidate');
});

test('访问控制：私密报告未解锁不返回原文，未上架报告 404；raw.md 保留私密报告的不缓存设置', async (t) => {
  const { app, seed } = await setup(t);
  seed('secret', '# 私密\n\nSECRET-BODY-MARKER', { visibility: 'private' });
  seed('hidden', '# 未上架\n\nHIDDEN-BODY-MARKER', { publish: false });

  const locked = await app.inject({ url: '/r/secret', headers: MD });
  assert.ok(!locked.body.includes('SECRET-BODY-MARKER'), '未解锁不返回原文');
  assert.match(locked.headers['content-type'], /^text\/html/, '返回口令页');
  assert.equal(locked.headers['cache-control'], 'private, no-store');
  assert.ok(!(locked.headers.link || '').includes('raw.md'), '口令页不声明原文地址');
  const lockedRaw = await app.inject('/r/secret/raw.md');
  assert.ok(!lockedRaw.body.includes('SECRET-BODY-MARKER'));
  assert.ok(!(lockedRaw.headers.link || '').includes('rel="canonical"'));
  assert.match(lockedRaw.body, /noindex, nofollow/);

  const hidden = await app.inject({ url: '/r/hidden', headers: MD });
  assert.equal(hidden.statusCode, 404);
  assert.ok(!hidden.body.includes('HIDDEN-BODY-MARKER'));

  // 解锁后可读取；此前下载接口会把 private, no-store 覆盖为 no-cache
  const unlock = await app.inject({ method: 'POST', url: '/r/secret/unlock', headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'reports.test', origin: 'https://reports.test' }, payload: 'password=private-pass' });
  assert.equal(unlock.statusCode, 303);
  const cookies = Object.fromEntries(unlock.cookies.map((c) => [c.name, c.value]));
  const md = await app.inject({ url: '/r/secret', headers: MD, cookies });
  assert.equal(md.statusCode, 200);
  assert.ok(md.body.includes('SECRET-BODY-MARKER'));
  assert.equal(md.headers['cache-control'], 'private, no-store');
  const raw = await app.inject({ url: '/r/secret/raw.md', cookies });
  assert.equal(raw.headers['cache-control'], 'private, no-store');
  assert.ok(!(raw.headers.link || '').includes('rel="canonical"'), '解锁后的私密下载也不声明公开 canonical');
});

test('首页与分组页：Markdown 目录只含公开报告并沿用网页筛选；HTML 首页声明 Markdown 表示', async (t) => {
  const { app, seed } = await setup(t);
  seed('alpha', '# 甲\n\n正文。', { category: 'discussion', group: '组一', summary: '甲的摘要\n第二行' });
  seed('beta', '# 乙\n\n正文。', { category: 'external', group: '组一' });
  seed('secret', '# 私\n\n正文。', { visibility: 'private' });
  seed('hidden', '# 藏\n\n正文。', { publish: false });

  const md = await app.inject({ url: '/', headers: MD });
  assert.equal(md.statusCode, 200);
  assert.match(md.headers['content-type'], /^text\/markdown; charset=utf-8/);
  assert.match(md.body, /^# \S.*\n\n> \S.*\n/, '站点标题与简介');
  assert.match(md.body, /## 报告（2 篇）/);
  assert.match(md.body, /- \[甲\]\(https:\/\/reports\.test\/r\/alpha\)\n  - 讨论组共识 · /);
  assert.match(md.body, /  - Markdown 原文：https:\/\/reports\.test\/r\/alpha\/raw\.md\n  - 摘要：甲的摘要 第二行/);
  for (const hidden of ['/r/secret', '/r/hidden']) assert.ok(!md.body.includes(hidden), hidden);
  assert.match(md.body, /- \[站点地图\]\(https:\/\/reports\.test\/sitemap\.xml\)/);
  assert.match(md.headers.link, /<\/>; rel="alternate"; type="text\/html"/);

  const filtered = await app.inject({ url: '/?cat=discussion', headers: MD });
  assert.match(filtered.body, /筛选条件：分类 讨论组共识。/);
  assert.match(filtered.body, /## 报告（1 篇）/);
  assert.ok(!filtered.body.includes('/r/beta'));

  const html = await app.inject({ url: '/', headers: BROWSER });
  assert.match(html.headers['content-type'], /^text\/html/);
  assert.match(html.headers.link, /<\/>; rel="alternate"; type="text\/markdown"/);
  assert.match(html.headers.vary, /(^|, )Accept(,|$)/);

  const groupSlug = app.store.getGroup(app.store.getReportBySlug('alpha').group_id).slug;
  const g = await app.inject({ url: `/g/${encodeURIComponent(groupSlug)}`, headers: MD });
  assert.equal(g.statusCode, 200);
  assert.match(g.body, /^# 组一\n/);
  assert.match(g.body, /## 组内报告（2 篇）/);
  assert.match(g.body, /\(https:\/\/reports\.test\/r\/beta\)/);
});

test('缓存头：Markdown 页面默认 no-cache；管理员看到的分组页含未公开报告，HTML 与 Markdown 均不进入共享缓存', async (t) => {
  const { app, seed } = await setup(t);
  seed('pub', '# 公开\n\n正文。', { group: '组' });
  seed('hid', '# 未上架\n\nHID-MARKER', { publish: false, group: '组' });
  seed('sec', '# 私密\n\nSEC-MARKER', { visibility: 'private', group: '组' });
  const g = `/g/${encodeURIComponent(app.store.getGroup(app.store.getReportBySlug('pub').group_id).slug)}`;
  for (const url of ['/', g]) {
    const r = await app.inject({ url, headers: MD });
    assert.match(r.headers['content-type'], /^text\/markdown/);
    assert.equal(r.headers['cache-control'], 'no-cache', url);
    assert.ok(!/\/r\/(hid|sec)\b/.test(r.body), `${url} 读者看不到未公开报告`);
  }
  const login = await app.inject({ method: 'POST', url: '/admin/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'username=admin&password=agent-pass' });
  const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
  for (const headers of [MD, BROWSER]) {
    const r = await app.inject({ url: g, headers, cookies });
    assert.equal(r.statusCode, 200);
    assert.ok(/\/r\/hid\b/.test(r.body) && /\/r\/sec\b/.test(r.body), '管理员可预览全部成员');
    assert.equal(r.headers['cache-control'], 'private, no-store', headers.accept);
  }
});

test('Link 头只用于公开页面：后台不加；未配置 PUBLIC_URL 时不声明 sitemap，Markdown 使用相对链接', async (t) => {
  const { app } = await setup(t);
  const login = await app.inject({ method: 'POST', url: '/admin/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'username=admin&password=agent-pass' });
  const admin = await app.inject({ url: '/admin', cookies: { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value } });
  assert.equal(admin.statusCode, 200);
  assert.equal(admin.headers.link, undefined);
  assert.match((await app.inject('/about')).headers.link, /rel="sitemap"/, '其他公开页面也声明 sitemap 与 RSS');

  await t.test('无 PUBLIC_URL', async (tt) => {
    const { app: bare, seed } = await setup(tt, { publicUrl: '' });
    seed('alpha', '# 甲\n\n正文。');
    const md = await bare.inject({ url: '/', headers: MD });
    assert.ok(!md.headers.link.includes('sitemap'));
    assert.match(md.body, /- \[甲\]\(\/r\/alpha\)/);
    assert.ok(!md.body.includes('站点地图'));
  });
});
