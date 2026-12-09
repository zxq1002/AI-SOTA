import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractMeta, sourceKeyFromName, versionFromName, slugify, countWords, plainText, suggestTags } from '../src/lib/meta.js';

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
  assert.deepEqual(suggestTags('AI 与工作', '正文'), ['人工智能']);
  assert.deepEqual(suggestTags('无关标题', 'Kubernetes '.repeat(5)), [], '正文频次不足不建议');
  assert.ok(suggestTags('某报告', 'Kubernetes '.repeat(20)).includes('Kubernetes'));
});

test('更新历史放在文首时，版本号、日期与摘要取自正文而非历史条目', () => {
  const md = '# 文首历史报告\n\n## 更新历史\n\n- 版本 v1.0，日期：2026-09-01，首版成稿，按第一轮意见整理。\n- 版本 v1.1，日期：2026-09-10，按复审意见修订若干条目。\n\n## 1. 概述\n\n更新日期：2026-10-05\n\n本报告给出可观测平台建设的最终方案，覆盖采集、存储与告警。\n';
  const m = extractMeta(md, '文首历史报告-v1.2.md');
  assert.equal(m.label, 'v1.2', '不取历史条目中的旧版本号');
  assert.equal(m.docDate, '2026-10-05', '不取历史条目中的旧日期');
  assert.match(m.summary, /^本报告给出可观测平台建设的最终方案/);
  // 只有被隐藏的历史里写了版本号或日期时不取用，与前台渲染一致
  const onlyHistory = extractMeta('# 仅历史\n\n## 更新历史\n\n- 版本 v2.0，日期：2026-01-01：修订\n\n## 正文\n\n这是一段足够长的正文内容用于摘要提取。\n', '仅历史.md');
  assert.equal(onlyHistory.label, null);
  assert.equal(onlyHistory.docDate, null);
});

test('元数据不取只被隐藏章节引用的脚注，与前台渲染一致', () => {
  const raw = '# 脚注报告\n\n这是当前技术方案的完整正文，包含最新结论与实施建议。\n\n## 更新历史\n\n旧版说明[^old]。\n\n[^old]: 版本 v1.0，日期：2026-01-01，旧版修订详情，仅属更新历史。\n';
  const m = extractMeta(raw, '脚注报告-v2.0.md');
  assert.equal(m.label, 'v2.0');
  assert.equal(m.docDate, null);
  assert.match(m.summary, /^这是当前技术方案的完整正文/);
  // 正文与历史共用的脚注保留，其中的版本与日期仍可识别
  const shared = '# 共用脚注\n\n这是当前技术方案的完整正文[^meta]，包含最新结论与实施建议。\n\n## 更新历史\n\n旧版说明[^meta]。\n\n[^meta]: 版本 v3.1，日期：2026-10-01。\n';
  const s = extractMeta(shared, '共用脚注.md');
  assert.equal(s.label, 'v3.1');
  assert.equal(s.docDate, '2026-10-01');
});

test('元数据与渲染采用相同的报告标题预处理：文首概述 + h1 历史 + h2 正文', () => {
  const raw = '# 混合层级报告\n\n这是文首概述，介绍当前方案的范围与用途，属于正文。\n\n# 更新历史\n\n- 版本 v1.0，日期：2026-01-01，首版。\n\n## 1. 当前方案\n\n版本：v2.0\n更新日期：2026-10-17\n\n这是当前方案的最终正文，包含最新结论与实施建议。\n';
  const m = extractMeta(raw, '混合层级报告.md');
  assert.equal(m.label, 'v2.0');
  assert.equal(m.docDate, '2026-10-17');
  // 历史改用 h2 时结果相同
  const h2 = extractMeta(raw.replace('# 更新历史', '## 更新历史'), '混合层级报告.md');
  assert.deepEqual([h2.label, h2.docDate], ['v2.0', '2026-10-17']);
});

test('中文日期带空格时也能识别文档日期', () => {
  const m = extractMeta('# 报告\n\n> **版本：** v1.9  \n> **更新日期：** 2026 年 10 月 29 日  \n\n正文内容。');
  assert.equal(m.label, 'v1.9');
  assert.equal(m.docDate, '2026-10-29');
  assert.equal(extractMeta('# 报告\n\n| 更新日期 | 2026 年 1 月 5 日 |\n|---|---|\n\n正文。').docDate, '2026-01-05');
});

test('内联图片 base64 不触发标签建议', () => {
  const png = 'data:image/png;base64,' + Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(600, 0x41),
  ]).toString('base64');
  const extra = [{ tag: '载荷噪声', pattern: 'QUFB' }];
  assert.deepEqual(suggestTags('普通报告', `正文\n\n![图](${png})`, { extra }), []);
  assert.deepEqual(suggestTags('普通报告', 'QUFB '.repeat(12), { extra }), ['载荷噪声']);
  assert.deepEqual(suggestTags('AI 平台', '正文'), ['人工智能']);
});

test('内联图片 base64 不污染字数与纯文本摘要', () => {
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const md = `# 报告\n\n这是正文。\n\n![图](${png})\n`;
  assert.ok(!plainText(md).includes('base64'));
  assert.ok(!plainText(md).includes('iVBOR'));
  assert.equal(countWords(md), countWords('# 报告\n\n这是正文。\n\n![图]()\n'));
});
