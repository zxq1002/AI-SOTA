import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../src/lib/markdown.js';

test('过滤脚本与危险属性，未知标签转义为文本', () => {
  const { html } = renderMarkdown('段落 <name> <script>alert(1)</script> <img src=x onerror=alert(1)> <a href="javascript:alert(1)">x</a> <div onclick="y()">d</div> <b>粗</b><br/>');
  assert.ok(!/<script/i.test(html));
  assert.ok(!/onerror|onclick|javascript:/i.test(html));
  assert.ok(html.includes('&lt;name&gt;'));
  assert.ok(html.includes('<b>粗</b>'));
  assert.ok(html.includes('<br />'));
});

test('Mermaid 输出为转义源码，代码高亮，表格可滚动', () => {
  const { html, diagrams } = renderMarkdown('```mermaid\ngraph TD; A-->B["<img src=x onerror=1>"]\n```\n\n```js\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |');
  assert.equal(diagrams, 1);
  assert.ok(html.includes('<pre class="mermaid-src">graph TD; A--&gt;B["&lt;img'));
  assert.ok(html.includes('hljs-keyword'));
  assert.ok(html.includes('<div class="table-wrap"><table>'));
});

test('目录与重复标题处理', () => {
  const r = renderMarkdown('# 报告标题\n\n## 一、背景\n\n### 1.1 细节\n\n## 二、结论', { title: '报告标题' });
  assert.ok(!r.html.includes('<h1'), '与报告标题相同的首个 h1 被省略');
  assert.deepEqual(r.toc.map((t) => [t.level, t.text]), [[1, '一、背景'], [2, '1.1 细节'], [1, '二、结论']]);
  assert.ok(r.html.includes('id="一、背景"') || r.html.includes('id="一背景"'));
});

test('外链新窗口打开', () => {
  const { html } = renderMarkdown('[官网](https://example.com) [站内](#a)');
  assert.ok(html.includes('target="_blank"') && html.includes('rel="noopener noreferrer"'));
  assert.equal((html.match(/target="_blank"/g) || []).length, 1);
});
