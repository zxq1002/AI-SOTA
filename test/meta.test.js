import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractMeta, sourceKeyFromName, versionFromName, slugify, countWords, suggestTags } from '../src/lib/meta.js';

test('归并键去掉文件名末尾的版本号', () => {
  const cases = {
    '示例系统-架构决策报告-v1.4.md': '示例系统-架构决策报告',
    '指标日志联合分析报告_v1_6_1.md': '指标日志联合分析报告',
    '某平台适配K8s-v1_34_方案报告v8.md': '某平台适配K8s-v1_34_方案报告',
    '某平台K8s-v1.34适配代码分析报告.md': '某平台K8s-v1.34适配代码分析报告',
    '数据契约规范_v1_3_final_contract_2_0_frozen.md': '数据契约规范',
    '网关演进调研报告.md': '网关演进调研报告',
  };
  for (const [name, key] of Object.entries(cases)) assert.equal(sourceKeyFromName(name), key, name);
  assert.equal(versionFromName('a_v1_6_1.md'), 'v1.6.1');
  assert.equal(versionFromName('无版本.md'), null);
});

test('从表格、行内与 front matter 识别版本和日期', () => {
  const table = '# 标题 A（v1.4）\n\n| 项目 | 内容 |\n|---|---|\n| 版本 | v1.4 |\n| 更新日期 | 2026-09-28 |\n\n正文第一段，内容足够长，用来作为摘要进行展示测试。';
  const m1 = extractMeta(table, 'A-v1.3.md');
  assert.equal(m1.title, '标题 A');
  assert.equal(m1.label, 'v1.4');
  assert.equal(m1.docDate, '2026-09-28');
  assert.match(m1.summary, /^正文第一段/);

  const inline = '# B\n\n**版本：** v2.5（定稿）　**日期：** 2026-09-17\n\n## 目录\n\n**正文** 一、二、三\n\n## 摘要\n\n这是摘要章节的第一段内容，应当被优先选作摘要文本。';
  const m2 = extractMeta(inline, 'B.md');
  assert.equal(m2.label, 'v2.5');
  assert.equal(m2.docDate, '2026-09-17');
  assert.match(m2.summary, /^这是摘要章节/);

  const fm = '---\ntitle: 前置标题 v5.4\nversion: 5.4\ndate: 2026-09-22\ntags: [甲, 乙]\ncategory: discussion\n---\n# 正文标题\n\n内容';
  const m3 = extractMeta(fm, 'C.md');
  assert.equal(m3.title, '前置标题');
  assert.equal(m3.label, 'v5.4');
  assert.equal(m3.docDate, '2026-09-22');
  assert.deepEqual(m3.tags, ['甲', '乙']);
  assert.equal(m3.category, 'discussion');
});

test('slug 与字数', () => {
  assert.equal(slugify('DemoSys 架构/决策（ADR）'), 'demosys-架构-决策-adr');
  assert.equal(countWords('中文五个字 hello world\n```\n代码不计\n```'), 7);
});

test('标签建议：标题命中优先，正文需达到一定频次', () => {
  assert.deepEqual(suggestTags('GitOps 实践总结', '正文'), ['GitOps']);
  assert.deepEqual(suggestTags('无关标题', 'Kubernetes '.repeat(5)), [], '正文频次不足不建议');
  assert.ok(suggestTags('某报告', 'Kubernetes '.repeat(20)).includes('Kubernetes'));
});
