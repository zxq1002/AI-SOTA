import { test } from 'node:test';
import assert from 'node:assert/strict';
import { html } from '../src/lib/html.js';
import { headlineHtml } from '../src/views/public.js';

const render = (v) => String(html`${v}`);

test('首页大标题：竖线强制换行，标点处分段，内容转义', () => {
  assert.equal(render(headlineHtml('值得长期查阅的|AI 技术报告')),
    '<span class="hl-line"><span class="hl-seg">值得长期查阅的</span></span><span class="hl-line"><span class="hl-seg">AI 技术报告</span></span>');
  assert.equal(render(headlineHtml('三家模型独立入席，给出结论')),
    '<span class="hl-seg">三家模型独立入席，</span><span class="hl-seg">给出结论</span>');
  assert.ok(!render(headlineHtml('<b>x</b>')).includes('<b>'));
});
