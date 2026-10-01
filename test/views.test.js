import { test } from 'node:test';
import assert from 'node:assert/strict';
import { html } from '../src/lib/html.js';
import { headlineHtml, reportPage } from '../src/views/public.js';
import { renderMarkdown } from '../src/lib/markdown.js';

const render = (v) => String(html`${v}`);

test('首页大标题：竖线强制换行，标点处分段，内容转义', () => {
  assert.equal(render(headlineHtml('值得长期查阅的|AI 技术报告')),
    '<span class="hl-line"><span class="hl-seg">值得长期查阅的</span></span><span class="hl-line"><span class="hl-seg">AI 技术报告</span></span>');
  assert.equal(render(headlineHtml('三家模型独立入席，给出结论')),
    '<span class="hl-seg">三家模型独立入席，</span><span class="hl-seg">给出结论</span>');
  assert.ok(!render(headlineHtml('<b>x</b>')).includes('<b>'));
});

function readingPage(content) {
  const rendered = renderMarkdown(content);
  const version = { ...rendered, content, toc: JSON.stringify(rendered.toc), seq: 1, label: 'v1.0' };
  return String(reportPage({
    report: { title: '阅读布局测试', slug: 'reading-layout', category: 'external', status: 'published' },
    version, versions: [version], canDownload: true,
  }));
}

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
