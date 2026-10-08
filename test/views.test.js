import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { html } from '../src/lib/html.js';
import { config } from '../src/config.js';
import { headlineHtml, homePage, reportPage } from '../src/views/public.js';
import { renderMarkdown } from '../src/lib/markdown.js';

const render = (v) => String(html`${v}`);

test('首页大标题：竖线强制换行，标点处分段，内容转义', () => {
  assert.equal(render(headlineHtml('值得长期查阅的|AI 技术报告')),
    '<span class="hl-line"><span class="hl-seg">值得长期查阅的</span></span><span class="hl-line"><span class="hl-seg">AI 技术报告</span></span>');
  assert.equal(render(headlineHtml('三家模型独立入席，给出结论')),
    '<span class="hl-seg">三家模型独立入席，</span><span class="hl-seg">给出结论</span>');
  assert.ok(!render(headlineHtml('<b>x</b>')).includes('<b>'));
});

function readingPage(content, { report = {}, isHistory = false } = {}) {
  const rendered = renderMarkdown(content);
  const version = { ...rendered, content, toc: JSON.stringify(rendered.toc), seq: 1, label: 'v1.0' };
  return String(reportPage({
    report: { title: '阅读布局测试', slug: 'reading-layout', category: 'external', status: 'published', ...report },
    version, versions: [version], canDownload: true, isHistory,
  }));
}

function withPublicUrl(url, fn) {
  const saved = config.publicUrl;
  config.publicUrl = url;
  try { return fn(); } finally { config.publicUrl = saved; }
}

const metaOf = (page, prop) => (page.match(new RegExp(`<meta (?:property|name)="${prop}" content="([^"]*)">`)) || [])[1];

test('分享卡片：报告页输出 og 元信息，图片与链接用 PUBLIC_URL 拼成绝对地址', () => {
  const page = withPublicUrl('https://reports.test', () => readingPage('正文', {
    report: { title: '标题 "引号" & <尖括号>', slug: '中文 slug', summary: '摘要 <b>加粗</b>' },
  }));
  assert.equal(metaOf(page, 'og:type'), 'article');
  assert.equal(metaOf(page, 'og:title'), '标题 &quot;引号&quot; &amp; &lt;尖括号&gt;');
  assert.equal(metaOf(page, 'og:description'), '摘要 &lt;b&gt;加粗&lt;/b&gt;');
  assert.equal(metaOf(page, 'og:url'), `https://reports.test/r/${encodeURIComponent('中文 slug')}`);
  assert.match(metaOf(page, 'og:image'), /^https:\/\/reports\.test\/static\/img\/og-cover\.png\?v=[0-9a-f]{10}$/);
  assert.equal(metaOf(page, 'twitter:image'), metaOf(page, 'og:image'));
  assert.equal(metaOf(page, 'twitter:card'), 'summary_large_image');
  const history = withPublicUrl('https://reports.test', () => readingPage('正文', { isHistory: true }));
  assert.equal(metaOf(history, 'og:url'), 'https://reports.test/r/reading-layout/v/1');
});

test('分享卡片：未配置或配置无效的 PUBLIC_URL 时不输出绝对地址，也不按请求主机拼接', () => {
  for (const url of ['', 'https://reports.test/sub']) {
    const page = withPublicUrl(url, () => readingPage('正文'));
    assert.equal(metaOf(page, 'og:title'), '阅读布局测试');
    assert.equal(metaOf(page, 'og:url'), undefined);
    assert.equal(metaOf(page, 'og:image'), undefined);
    assert.equal(metaOf(page, 'twitter:card'), 'summary');
  }
});

test('分享卡片：首页的分类、搜索与标签页链接带上筛选参数，与页面标题一致', () => {
  const list = { items: [], page: 1, pages: 1, total: 0 };
  const render = (f) => withPublicUrl('https://reports.test', () => String(homePage({
    list, tags: [], q: '', cat: '', tag: '', snippets: {}, counts: { total: 0, byCat: {} }, feature: null, ...f,
  })));
  assert.equal(metaOf(render({}), 'og:url'), 'https://reports.test/');
  const search = render({ q: 'agent 网关' });
  assert.equal(metaOf(search, 'og:url'), 'https://reports.test/?q=agent+%E7%BD%91%E5%85%B3');
  assert.equal(metaOf(search, 'og:title'), '搜索：agent 网关');
  const tagged = render({ cat: 'discussion', tag: '大模型' });
  assert.equal(metaOf(tagged, 'og:url'), 'https://reports.test/?cat=discussion&amp;tag=%E5%A4%A7%E6%A8%A1%E5%9E%8B');
  assert.equal(metaOf(tagged, 'og:title'), '标签：大模型');
});

test('分享图为 1200×630 的 PNG（og:image 声明的尺寸）', () => {
  const buf = readFileSync(new URL('../public/img/og-cover.png', import.meta.url));
  assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG');
  assert.deepEqual([buf.readUInt32BE(16), buf.readUInt32BE(20)], [1200, 630]);
});

test('报告目录保留全部章节锚点，折叠结构中的标题与属性均转义', () => {
  const page = readingPage('## 第一章\n\n### 子章节 "引号" & <占位>\n\n正文\n\n## 第二章\n\n### 第二节');
  assert.equal((page.match(/data-toc-link/g) || []).length, 4);
  assert.equal((page.match(/class="toc-children"/g) || []).length, 2);
  assert.match(page, /子章节 &quot;引号&quot; &amp;/);
  assert.ok(!page.includes('<占位>'));
  for (const { id } of renderMarkdown('## 第一章\n\n### 子章节 "引号" & <占位>\n\n正文\n\n## 第二章\n\n### 第二节').toc) {
    assert.ok(page.includes(`href="#${id}"`));
  }
});

test('无章节报告不生成空目录栏，正文与下载入口仍可用', () => {
  const page = readingPage('没有章节标题的短报告。');
  assert.match(page, /class="doc-layout no-toc"/);
  assert.ok(!page.includes('id="toc-panel"'));
  assert.ok(!page.includes('data-toc-open'));
  assert.match(page, /没有章节标题的短报告。/);
  assert.match(page, /reading-layout\/raw.md/);
});
