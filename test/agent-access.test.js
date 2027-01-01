// 面向 AI 代理的读取方式：Accept: text/markdown 内容协商与 Link 响应头。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { buildApp, markdownGap } from '../src/app.js';
import { prefersMarkdown, prefersJson, linkHeader } from '../src/lib/negotiate.js';
import { config as viewConfig } from '../src/config.js';

const MD = { accept: 'text/markdown' };
// 常见浏览器的 Accept：不含 text/markdown，必须继续得到 HTML
const BROWSER = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8' };
const DEFAULT_SITE = '测试站点';
const canonicalSource = (slug, origin = 'https://reports.test') => `${origin}/r/${encodeURIComponent(slug)}`;
const declarationOf = (body) => {
  const at = body.lastIndexOf('\n\n---\n\n');
  assert.ok(at >= 0, '响应应以空行后的分隔线开始声明块');
  return body.slice(at);
};
const expectedMarkdown = (content, { source = '', site = DEFAULT_SITE } = {}) => {
  const gap = markdownGap(content);
  const notice = source
    ? `> 来源：${source}\n>\n> 版权声明：© ${site} 版权所有。`
    : `> 版权声明：© ${site} 版权所有。`;
  return `${content}${gap}---\n\n${notice}\n`;
};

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

test('markdownGap：按逻辑换行计数并处理单独回车符', () => {
  for (const [tail, gap] of [
    ['', '\n\n'],
    ['\n', '\n'],
    ['\r', '\n\n'],
    ['\r\n', '\n'],
    ['\n\n', ''],
    ['\n\n\n', ''],
    ['\r\r', ''],
    ['\r\n\r\n', ''],
    ['\r\n\n', ''],
    ['\n\n\r\n', ''],
    ['\n\r\n', ''],
  ]) assert.equal(markdownGap(`正文${tail}`), gap, JSON.stringify(tail));
});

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

test('协商规则：仅显式要求且不低于 HTML 偏好时才为后台操作返回 JSON', () => {
  for (const [accept, expected] of [
    ['application/json', true],
    ['application/json, text/html;q=0.9', true],
    ['text/html;q=0.5, application/json', true],
    ['application/json;q=0.8, */*;q=0.8', true],
    ['APPLICATION/JSON', true],
    ['application/json; charset=utf-8', true],
    ['application/json;q=0.001', true],
    [BROWSER.accept, false],
    ['*/*', false],
    ['text/*', false],
    ['application/*', false],
    ['text/html', false],
    ['', false],
    [undefined, false],
    ['text/html, application/json;q=0.5', false],
    ['application/json;q=0', false],
    ['application/json;q=0.5, text/*', false],
    ['application/json;q=abc', false],
    ['application/json;q=1.5', false],
  ]) assert.equal(prefersJson(accept), expected, String(accept));
});

test('报告页：Markdown 请求内联返回原文，浏览器仍得 HTML；两种表示互相以 Link 声明', async (t) => {
  const { app, seed } = await setup(t);
  const body = '# 报告甲\n\n> 版本：v1.0\n\n| 列 | 值 |\n|---|---|\n| a | 1 |\n\n```mermaid\ngraph TD; A-->B\n```\n';
  seed('report-a', body);

  const md = await app.inject({ url: '/r/report-a', headers: MD });
  assert.equal(md.statusCode, 200);
  assert.match(md.headers['content-type'], /^text\/markdown; charset=utf-8/);
  const stored = app.store.getVersionById(app.store.getReportBySlug('report-a').current_version_id).content;
  assert.equal(md.body, expectedMarkdown(stored, { source: canonicalSource('report-a') }), '原文逐字节保留并追加站点声明');
  assert.ok(md.body.startsWith(stored), '原文位于响应最前且逐字节不变');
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

  // 下载接口不变：仍为附件，并在原文末尾附加同一来源与版权声明
  const raw = await app.inject('/r/report-a/raw.md');
  assert.match(raw.headers['content-disposition'], /^attachment/);
  assert.equal(raw.body, expectedMarkdown(stored, { source: canonicalSource('report-a') }));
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

  const content = app.store.getVersionById(report.current_version_id).content;
  for (const suffix of ['', '?i=1&utm_source=test']) {
    const response = await app.inject({ url: `${path}/raw.md${suffix}`,
      headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example' } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, expectedMarkdown(content, { source: target }), '原文逐字节保留，来源只取可信 PUBLIC_URL');
    assert.ok(!response.body.includes('evil.example'));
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
  const historyV1 = app.store.getVersion(report.id, 1);
  assert.equal(history.body, expectedMarkdown(historyV1.content, { source: canonicalSource('canonical-history') }),
    '历史版本来源仍指向当前规范报告地址');
  assert.ok(!declarationOf(history.body).includes('/v/1'));
  seed('not-published', '# 尚未上架', { publish: false });
  for (const path of ['/r/not-published/raw.md', '/r/missing/raw.md']) {
    const response = await app.inject(path);
    assert.equal(response.statusCode, 404);
    assert.ok(!(response.headers.link || '').includes('rel="canonical"'));
    assert.ok(!response.body.includes('版权声明') && !response.body.includes('> 来源：'));
  }
  for (const publicUrl of ['', 'https://reports.test/base', 'ftp://reports.test', 'https://user:pass@reports.test']) {
    const { app: bare, seed: seedBare } = await setup(t, { publicUrl });
    seedBare('without-origin', '# 无站点地址');
    const response = await bare.inject({ url: '/r/without-origin/raw.md', headers: { host: 'evil.example' } });
    assert.equal(response.statusCode, 200);
    assert.ok(!(response.headers.link || '').includes('rel="canonical"'));
    assert.match(response.headers.link, /<\/feed\.xml>/);
    const stored = bare.store.getVersionById(bare.store.getReportBySlug('without-origin').current_version_id).content;
    assert.equal(response.body, expectedMarkdown(stored), '无有效 PUBLIC_URL 时仅输出静态版权声明');
    assert.ok(!response.body.includes('来源：') && !response.body.includes('evil.example'));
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
  assert.equal(md.body, expectedMarkdown(v1.content, { source: canonicalSource('report-h') }));
  assert.ok(!declarationOf(md.body).includes('/v/1'), '历史版本不指向历史页面地址');
  assert.equal(md.headers['cache-control'], 'public, max-age=300, must-revalidate', '公开后使用公开短缓存');
  const html = await app.inject({ url: '/r/report-h/v/1', headers: BROWSER });
  assert.match(html.headers.link, /<\/r\/report-h\/v\/1\/raw\.md>; rel="alternate"; type="text\/markdown"/);
  const histRaw = await app.inject('/r/report-h/v/1/raw.md');
  assert.equal(histRaw.headers['cache-control'], 'public, max-age=300, must-revalidate');
  assert.equal(histRaw.body, expectedMarkdown(v1.content, { source: canonicalSource('report-h') }));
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
  assert.ok(!lockedRaw.body.includes('版权声明') && !lockedRaw.body.includes('---\n\n> 来源：'), '未解锁不输出声明');

  const hidden = await app.inject({ url: '/r/hidden', headers: MD });
  assert.equal(hidden.statusCode, 404);
  assert.ok(!hidden.body.includes('HIDDEN-BODY-MARKER'));
  assert.ok(!hidden.body.includes('版权声明'));
  const hiddenRaw = await app.inject('/r/hidden/raw.md');
  assert.equal(hiddenRaw.statusCode, 404);
  assert.ok(!hiddenRaw.body.includes('版权声明'));

  // 解锁后可读取；此前下载接口会把 private, no-store 覆盖为 no-cache
  const unlock = await app.inject({ method: 'POST', url: '/r/secret/unlock', headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'reports.test', origin: 'https://reports.test' }, payload: 'password=private-pass' });
  assert.equal(unlock.statusCode, 303);
  const cookies = Object.fromEntries(unlock.cookies.map((c) => [c.name, c.value]));
  const secretVersion = app.store.getVersionById(app.store.getReportBySlug('secret').current_version_id);
  const secretExpected = expectedMarkdown(secretVersion.content, { source: canonicalSource('secret') });
  const md = await app.inject({ url: '/r/secret', headers: MD, cookies });
  assert.equal(md.statusCode, 200);
  assert.equal(md.body, secretExpected, '已解锁私密 Markdown 正常附带声明');
  assert.equal(md.headers['cache-control'], 'private, no-store');
  const raw = await app.inject({ url: '/r/secret/raw.md', cookies });
  assert.equal(raw.body, secretExpected);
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

test('Markdown 声明：保留 front matter 与无尾换行原文，安全分隔且使用单行静态版权', async (t) => {
  const { app, seed } = await setup(t);
  const front = '---\ntitle: "带元数据"\nversion: "v1.0"\n---\n\n# 带元数据\n\n正文。\n';
  const noNewline = '# 无尾换行\n\n最后一段没有结尾换行';
  const oneNewline = '# 单换行\n\n正文结束。\n';
  const twoNewlines = '# 双换行\n\n正文结束。\n\n';
  seed('front-report', front);
  seed('no-newline', noNewline);
  seed('one-newline', oneNewline);
  seed('two-newlines', twoNewlines);
  for (const [slug, content, gap] of [
    ['front-report', front, '\n'],
    ['no-newline', noNewline, '\n\n'],
    ['one-newline', oneNewline, '\n'],
    ['two-newlines', twoNewlines, ''],
  ]) {
    const res = await app.inject(`/r/${slug}/raw.md`);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.startsWith(content), `${slug} 原文逐字节位于开头`);
    assert.equal(res.body, expectedMarkdown(content, { source: canonicalSource(slug) }), slug);
    const appended = res.body.slice(content.length);
    assert.ok(appended.startsWith(`${gap}---\n\n`), `${slug} 分隔线前保留空行`);
    assert.ok(!appended.split('\n').some((line) => /^#{1,6}\s/.test(line)), `${slug} 声明不含标题`);
    assert.ok(!appended.includes('\n# '), `${slug} 不引入 Markdown 标题`);
    assert.ok(!appended.includes(String(new Date().getFullYear())), `${slug} 无动态年份`);
  }
  // YAML front matter 仍位于文件最前，原有结束分隔符保持一致
  const frontBody = (await app.inject('/r/front-report/raw.md')).body;
  assert.ok(frontBody.startsWith('---\ntitle: "带元数据"\nversion: "v1.0"\n---\n'));
  // 无尾换行段落不会被解析成 Setext 标题：追加分隔线前必须是空行
  const noNewlineBody = (await app.inject('/r/no-newline/raw.md')).body;
  assert.ok(noNewlineBody.includes('最后一段没有结尾换行\n\n---\n\n> 来源：'));
  assert.ok(!noNewlineBody.includes('最后一段没有结尾换行\n---'));

  // 静态声明确定性：重复请求正文与 ETag 完全一致
  const first = await app.inject('/r/no-newline/raw.md');
  const second = await app.inject('/r/no-newline/raw.md');
  assert.equal(second.body, first.body);
  assert.equal(second.headers.etag, first.headers.etag);
  // 配置的 siteTitle 经单行纯文本规范化，不能注入标题、HTML、多行或链接
  const { app: custom, seed: seedCustom } = await setup(t, { siteTitle: '测试站点\n# 注入标题\n<script>x</script> [链接](https://evil.example)' });
  seedCustom('custom-site', '# 自定义站点\n\n正文。\n');
  const customDeclaration = declarationOf((await custom.inject('/r/custom-site/raw.md')).body);
  assert.match(customDeclaration, /^\n\n---\n\n> 来源：https:\/\/reports\.test\/r\/custom-site\n>\n> 版权声明：© [^\n]+ 版权所有。\n$/);
  assert.ok(!customDeclaration.includes('\n# 注入标题'));
  assert.ok(!customDeclaration.includes('<script>'));
  assert.ok(!customDeclaration.includes('evil.example'));
  assert.ok(!customDeclaration.split('\n').some((line) => /^\s*#{1,6}\s/.test(line)));
});

test('Markdown 声明：原文以单独回车符结尾时补足空行，避免与分隔线合并为 Setext 标题', async (t) => {
  const { app, seed } = await setup(t);
  const v1Content = '# 单独回车\n\n最后一段\r';
  const r = seed('cr-ending', v1Content);
  const d2 = app.store.createDraft({ sourceName: 'cr-ending.md', raw: '# 单独回车\n\n第二版末段\r', actor: 'test',
    overrides: { target: String(r.id) } });
  app.store.commitDraft(d2.id, { publish: true }, 'test');
  const v1 = app.store.getVersion(r.id, 1);
  const v2 = app.store.getVersionById(app.store.getReportBySlug('cr-ending').current_version_id);
  assert.equal(v1.content, v1Content, '存储正文保留单独回车符');
  assert.equal(v2.content, '# 单独回车\n\n第二版末段\r', '存储正文保留单独回车符');
  app.store.setVersionVisible(v1.id, true, 'test');
  const source = canonicalSource('cr-ending');
  for (const [url, headers, content, tail] of [
    ['/r/cr-ending/raw.md', {}, v2.content, '第二版末段\r\n\n---'],
    ['/r/cr-ending', MD, v2.content, '第二版末段\r\n\n---'],
    ['/r/cr-ending/v/1/raw.md', {}, v1.content, '最后一段\r\n\n---'],
    ['/r/cr-ending/v/1', MD, v1.content, '最后一段\r\n\n---'],
  ]) {
    const res = await app.inject({ url, headers });
    assert.equal(res.statusCode, 200, url);
    assert.ok(res.body.startsWith(content), `${url} 原文逐字节保留`);
    assert.equal(res.body, expectedMarkdown(content, { source }), url);
    assert.ok(res.body.includes(tail), `${url} 单独回车后补足空行再追加分隔线`);
    assert.ok(!res.body.includes(`${content}\n---`), `${url} 不在单个 CRLF 后紧跟分隔线`);
  }
});

test('四条 Markdown 路由声明一致：raw.md 与内容协商，历史版本来源指向当前规范地址', async (t) => {
  const { app, seed } = await setup(t);
  const r = seed('route-report', '# 路由报告\n\n第一版。\n');
  const d2 = app.store.createDraft({ sourceName: 'route-report.md', raw: '# 路由报告\n\n第二版。', actor: 'test', overrides: { target: String(r.id) } });
  app.store.commitDraft(d2.id, { publish: true }, 'test');
  const v1 = app.store.getVersion(r.id, 1);
  const v2 = app.store.getVersionById(app.store.getReportBySlug('route-report').current_version_id);
  app.store.setVersionVisible(v1.id, true, 'test');
  const source = canonicalSource('route-report');
  const cases = [
    ['/r/route-report/raw.md', {}, v2.content],
    ['/r/route-report', MD, v2.content],
    ['/r/route-report/v/1/raw.md', {}, v1.content],
    ['/r/route-report/v/1', MD, v1.content],
  ];
  const declarations = new Set();
  for (const [url, headers, content] of cases) {
    const res = await app.inject({ url, headers });
    assert.equal(res.statusCode, 200, url);
    assert.equal(res.body, expectedMarkdown(content, { source }), url);
    declarations.add(declarationOf(res.body));
  }
  assert.equal(declarations.size, 1, '当前与历史版本四条路径的声明块一致');
  const [declaration] = [...declarations];
  assert.match(declaration, /^\n\n---\n\n> 来源：https:\/\/reports\.test\/r\/route-report\n>\n> 版权声明：© 测试站点 版权所有。\n$/);
  assert.ok(!declaration.includes('/v/1'), '历史版本来源不指向历史页面');
});

test('边界：紧急禁图 503 不附加声明且保持 no-store', async (t) => {
  const { app, seed } = await setup(t);
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png = `data:image/png;base64,${pngBytes.toString('base64')}`;
  seed('inline-off', `# 禁图\n\n![图](${png})\n`);
  app.store.disableInlineImages('test');
  for (const [url, headers] of [['/r/inline-off/raw.md', {}], ['/r/inline-off', MD]]) {
    const res = await app.inject({ url, headers });
    assert.equal(res.statusCode, 503, url);
    assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8', url);
    assert.ok(!res.body.includes('版权声明') && !res.body.includes('---'), url);
    assert.match(res.headers['cache-control'], /no-store/, url);
    assert.equal(res.headers.etag, undefined, url);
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
