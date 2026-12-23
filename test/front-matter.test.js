// front matter：只解析 YAML / JSON，任何写法都不执行代码；异常情况按普通正文处理
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFrontMatter, parseFrontMatterSafe } from '../src/lib/front-matter.js';
import { extractMeta } from '../src/lib/meta.js';
import { renderMarkdown } from '../src/lib/markdown.js';

test('YAML 与 JSON front matter', () => {
  const y = parseFrontMatter('---\ntitle: 标题\ntags: [甲, 乙]\n---\n# 正文\n');
  assert.deepEqual(y.data, { title: '标题', tags: ['甲', '乙'] });
  assert.equal(y.content, '# 正文\n');
  assert.equal(parseFrontMatter('---yaml\r\ntitle: A\r\n---\r\n正文').data.title, 'A');
  assert.equal(parseFrontMatter('﻿---\ntitle: B\n---\n正文').data.title, 'B');
  assert.deepEqual(parseFrontMatter('---json\n{"title": "C"}\n---\n正文').data, { title: 'C' });
  // 只有注释、空白、非对象内容都视为空数据；多文档 YAML 块按解析失败处理
  assert.deepEqual(parseFrontMatter('---\n# 注释\n---\n正文'), { data: {}, content: '正文' });
  assert.deepEqual(parseFrontMatter('---\n\n---\n正文'), { data: {}, content: '正文' });
  assert.deepEqual(parseFrontMatter('---\n- a\n- b\n---\n正文').data, {});
  assert.throws(() => parseFrontMatter('---\na: 1\n...\nb: 2\n---\n正文'), /single document/);
});

test('不是 front matter 的写法保持原文', () => {
  for (const s of ['# 标题\n---\n正文', '----\n正文\n----\n', '---\n只有开头的水平线\n\n正文', '']) {
    assert.deepEqual(parseFrontMatter(s), { data: {}, content: s });
  }
  // 其他语言或不合法的 JSON：即使块内只有注释或空白，也不能移除，由调用方按正文保留
  for (const lang of ['python', 'js', 'javascript']) {
    const md = `---${lang}\n# 应保留的文本\n---\n正文`;
    assert.throws(() => parseFrontMatter(md), /不支持的 front matter 语言/);
    assert.match(renderMarkdown(md).html, /应保留的文本/);
    assert.throws(() => parseFrontMatter(`---${lang}\n\n---\n正文`), /不支持的 front matter 语言/);
  }
  for (const block of ['# 不是 JSON', '{"title": "A",}', '']) {
    const md = `---json\n${block}\n---\n正文`;
    assert.throws(() => parseFrontMatter(md), SyntaxError);
    // 解析失败时整段原文按正文保留
    assert.ok(renderMarkdown(md).html.includes(block.replace(/^# /, '')), block);
  }
  assert.equal(extractMeta('---json\n{"title": "A",}\n---\n# 正文标题\n内容', 'a.md').title, '正文标题');
  // 结束分隔行必须独占一行
  assert.equal(parseFrontMatter('---\ntitle: A\n---x\n正文').content, '---\ntitle: A\n---x\n正文');
});

test('单独 CR 换行的文首区块不识别为 front matter，共享解析器原样保留内容', () => {
  for (const s of [
    '---\rhistory: keep\r---\r\r## 正文\r\r可见内容',
    '---\r\r## 第一节\r\r正文甲\r\r---\r\r## 第二节\r\r正文乙',
    '---js\r# 应保留的文本\r---\r正文',
    '---json\r{"title":"A",}\r---\r正文',
    '---\r![x](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAAAAAAAA)\r---\r\n# 标题',
  ]) {
    assert.deepEqual(parseFrontMatterSafe(s), { data: {}, content: s });
  }
});

test('不执行 front matter 中的代码', () => {
  globalThis.__fmEval = 0;
  const payload = '(globalThis.__fmEval += 1, { title: "被执行" })';
  for (const lang of ['js', 'javascript', 'coffee']) {
    const md = `---${lang}\n${payload}\n---\n# 正文标题\n\n内容`;
    assert.throws(() => parseFrontMatter(md), /不支持的 front matter 语言/);
    // 解析失败时按普通正文处理：标题取正文一级标题，渲染时保留原文
    assert.equal(extractMeta(md, 'a.md').title, '正文标题');
    assert.match(renderMarkdown(md).html, /globalThis/);
  }
  // YAML 自定义类型标签不会构造函数
  assert.throws(() => parseFrontMatter('---\nx: !!js/function "function () { globalThis.__fmEval += 1 }"\n---\n'));
  assert.equal(globalThis.__fmEval, 0);
  delete globalThis.__fmEval;
});
