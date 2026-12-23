import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, extractMarkdownSection } from '../src/lib/markdown.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const PNG_URI = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const SVG_URI = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';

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

test('作者手写锚点：含连字符的 id 保留（参考文献跳转可用），页面保留名与非连字符名去掉', () => {
  const { html } = renderMarkdown([
    '见文献 [[1]](#ref-1)。',
    '',
    '<a id="ref-1"></a>[1] 某文献',
    '<a name="ref-2"></a>[2] 旧式写法',
    '<a id="toc-panel"></a>冒名页面元素',
    '<a id="mermaid"></a>覆盖全局对象',
    '<a id="note"></a>无连字符',
    '<a id="x-1&quot; onclick=&quot;alert(1)"></a>注入尝试',
  ].join('\n'));
  assert.match(html, /href="#ref-1"/);
  assert.match(html, /<a id="ref-1"><\/a>/);
  assert.match(html, /<a id="ref-2"><\/a>/, '旧式 name 转为 id');
  assert.ok(!/name="/.test(html), '不输出 name 属性');
  assert.ok(!/id="toc-panel"/.test(html) && !/id="mermaid"/.test(html) && !/id="note"/.test(html));
  assert.ok(!/onclick/.test(html.replace(/&quot;/g, '"').match(/<a [^>]*>/g).join('')), '属性注入无效');
});

// 前台默认隐藏版本与更新历史章节：位置不限，原文不变
const HISTORY_DOC = `# 示例报告

| 项目 | 内容 |
|---|---|
| 版本 | v1.2 |
| 更新日期 | 2026-10-01 |

## 更新历史

| 版本 | 日期 | 说明 |
|---|---|---|
| v1.0 | 2026-09-01 | 首版历史条目甲 |

### v1.1 修订细节

历史条目乙。

## 1. 结论

正文结论[^1]，详见[参考][ref]。

## 6. 版本、供应链与审计

正文：版本策略。

## 附录 A：讨论、审议与版本记录

讨论过程。

### A.2 修订记录

- 历史条目丙

## 附录 C：更新历史

- 历史条目丁

[^1]: 脚注内容。
[ref]: https://example.com/ref
`;

test('hideHistory 隐藏文首、文末与附录内的更新历史，保留正文、脚注与引用链接', () => {
  const full = renderMarkdown(HISTORY_DOC, { title: '示例报告' });
  const r = renderMarkdown(HISTORY_DOC, { title: '示例报告', hideHistory: true });
  assert.deepEqual(r.hiddenSections, ['更新历史', 'A.2 修订记录', '附录 C：更新历史']);
  for (const t of ['历史条目甲', '历史条目乙', '历史条目丙', '历史条目丁', 'v1.1 修订细节']) assert.ok(!r.html.includes(t), t);
  for (const t of ['正文结论', '正文：版本策略', '讨论过程', '脚注内容', 'href="https://example.com/ref"', '<td>v1.2</td>']) assert.ok(r.html.includes(t), t);
  assert.deepEqual(r.toc.map((t) => t.text), ['1. 结论', '6. 版本、供应链与审计', '附录 A：讨论、审议与版本记录']);
  assert.ok(r.words < full.words, '字数不计隐藏章节');
  // 未开启时行为不变（简报等其他渲染）
  assert.deepEqual(full.hiddenSections, []);
  assert.ok(full.html.includes('历史条目甲') && full.html.includes('历史条目丁'));
});

test('hideHistory 识别加粗伪标题，不误伤运维正文章节，整篇是历史时保留全文', () => {
  const pseudo = renderMarkdown('# T\n\n**更新历史**\n\n- v1.0 首版条目\n\n## 正文\n\n内容。\n', { title: 'T', hideHistory: true });
  assert.deepEqual(pseudo.hiddenSections, ['更新历史']);
  assert.ok(!pseudo.html.includes('首版条目') && pseudo.html.includes('内容。'));
  const keep = '# T\n\n## 变更记录与审计\n\n变更记录须保存。\n\n## 5. 变更管理\n\n审批。\n\n## 更新日志采集链路\n\n采集。\n\n**变更记录要求如下：**\n\n- 留痕\n';
  assert.deepEqual(renderMarkdown(keep, { title: 'T', hideHistory: true }).hiddenSections, []);
  const only = renderMarkdown('# 更新历史\n\n| 版本 | 日期 |\n|---|---|\n| v1.0 | 2026-10-01 |\n', { title: '其他标题', hideHistory: true });
  assert.deepEqual(only.hiddenSections, []);
  assert.ok(only.html.includes('v1.0'), '全部是历史时不隐藏，避免空白页面');
  // 文首历史与正文同为 h1 时，只隐藏标题直属内容
  const mixed = renderMarkdown('# 文档\n\n# 更新历史\n\n- 历史条目\n\n## 1. 正文\n\n内容。\n', { title: '无关', hideHistory: true });
  assert.deepEqual(mixed.hiddenSections, ['更新历史']);
  assert.ok(!mixed.html.includes('历史条目') && mixed.html.includes('内容。'));
});

test('历史章节标题识别', async () => {
  const { isHistoryTitle } = await import('../src/lib/doc-history.js');
  for (const t of ['附录 C：更新历史', '9. 版本演变与审查记录（Revision History & Council Notes）', 'Changelog', 'Revision History', '版本与更新历史', 'A.5 版本记录', '一、修订记录', '变更记录', '变更记录（v1.0–v2.1）', '版本', '第 9 章 更新记录', '附录：版本历史']) assert.ok(isHistoryTitle(t), t);
  for (const t of ['附录 A：讨论、审议与版本记录', '6. 版本、供应链与审计', '变更记录与审计', '更新日志采集链路', '版本管理', '历史版本兼容策略', 'History of SRE', 'B.4 第 4 轮定向复核意见（v1.3 → v1.4）', '附录']) assert.ok(!isHistoryTitle(t), t);
});

test('hideHistory 兼容文首的引用块、加粗标签段落与元信息表历史行', () => {
  const doc = '# T\n\n| 项目 | 内容 |\n|---|---|\n| 版本 | v1.2 |\n| **更新历史** | v1.0 历史甲；v1.1 历史乙 |\n| 范围 | 正文范围 |\n\n> 更新历史：v1.0 历史丙\n\n**修订记录**：v1.0 历史丁。\n\n## 正文\n\n内容。\n';
  const r = renderMarkdown(doc, { title: 'T', hideHistory: true });
  assert.deepEqual(r.hiddenSections, ['更新历史', '更新历史', '修订记录']);
  assert.ok(!/历史[甲乙丙丁]/.test(r.html));
  for (const t of ['<td>v1.2</td>', '正文范围', '内容。']) assert.ok(r.html.includes(t), t);
  // 运维常用词、索引表链接与正文提及不受影响
  const keep = '# T\n\n> 变更记录：所有变更须审批。\n\n**变更记录**：须保存一年。\n\n> 注意：更新历史见附录。\n\n| 文档 | 内容 | 读者 |\n|---|---|---|\n| [更新历史](CHANGELOG.md) | 变更 | 所有人 |\n\n| 项目 | 内容 |\n|---|---|\n| 变更记录 | 保存一年 |\n';
  assert.deepEqual(renderMarkdown(keep, { title: 'T', hideHistory: true }).hiddenSections, []);
});

test('hideHistory 识别文首无标题版本历史表、中点分隔的附录标题及指向它的说明', () => {
  // 线上部分报告的写法：元信息之后、第一个章节之前直接放历史表
  const front = '# T\n\n文档版本：v1.3 final\n更新日期：2026-09-20\n\n| 版本 | 日期 | 更新概要 |\n| --- | --- | --- |\n| v1.0 | 2026-09-20 | 历史甲 |\n| v1.3 final | 2026-09-20 | 历史乙 |\n\n---\n\n## 1. 定位\n\n| 版本 | 日期 | 主要变化 |\n|---|---|---|\n| v1.28 | 2023-08-15 | 正文中的软件版本对比 |\n';
  const r = renderMarkdown(front, { title: 'T', hideHistory: true });
  assert.deepEqual(r.hiddenSections, ['文首版本历史表']);
  assert.ok(!/历史[甲乙]/.test(r.html));
  assert.ok(r.html.includes('文档版本：v1.3 final') && r.html.includes('正文中的软件版本对比'), '元信息与正文表格保留');
  // 首格不是版本号的表格不当作历史表
  const notHistory = renderMarkdown('# T\n\n| 版本 | 日期 | 说明 |\n|---|---|---|\n| 社区版 | 2026-01-01 | 功能对比 |\n\n## 正文\n\n内容。\n', { title: 'T', hideHistory: true });
  assert.deepEqual(notHistory.hiddenSections, []);
  // 线上一篇报告的写法：文首指引句 + “附录 A · 版本修订记录与审查处置”
  const pointer = '# T\n\n> 版本 v3.4 ｜ 2026-09-30\n\n---\n\n> 文档版本演进与历次外部审查的逐条处置，见**附录 A**。\n\n---\n\n## 一、范围\n\n正文。\n\n## 附录 A · 版本修订记录与审查处置\n\n历史丙。\n';
  const p = renderMarkdown(pointer, { title: 'T', hideHistory: true });
  assert.deepEqual(p.hiddenSections, ['指向已隐藏章节的说明', '附录 A · 版本修订记录与审查处置']);
  assert.ok(!p.html.includes('历史丙') && !p.html.includes('逐条处置'));
  assert.ok(p.html.includes('版本 v3.4'), '文首元信息保留');
  // 被指向的附录未隐藏时，说明句保留
  const kept = renderMarkdown('# T\n\n> 文档版本演进见附录 B。\n\n## 正文\n\n内容。\n\n## 附录 B：参考\n\n参考。\n', { title: 'T', hideHistory: true });
  assert.deepEqual(kept.hiddenSections, []);
});

test('识别规则可由后台补充与例外：补充词、例外词优先、单篇整篇保留与 front matter', () => {
  const doc = '# T\n\n| 版本 | 日期 | 说明 |\n|---|---|---|\n| v1.0 | 2026-10-01 | 历史表条目 |\n\n## 1. 正文\n\n内容。\n\n## 附录 D：勘误记录\n\n勘误条目。\n\n## 附录 E：更新历史\n\n历史条目。\n\n> **评审纪要**：纪要条目\n';
  const base = renderMarkdown(doc, { title: 'T', hideHistory: true });
  assert.deepEqual(base.hiddenSections, ['文首版本历史表', '附录 E：更新历史']);
  const custom = renderMarkdown(doc, { title: 'T', hideHistory: true, history: { hide: ['勘误记录', '评审纪要'], keep: ['更新历史', '文首版本历史表'] } });
  assert.deepEqual(custom.hiddenSections, ['附录 D：勘误记录', '评审纪要']);
  assert.ok(custom.html.includes('历史条目') && custom.html.includes('历史表条目'), '例外词优先于内置词与结构规则');
  assert.ok(!custom.html.includes('勘误条目') && !custom.html.includes('纪要条目'));
  // 补充词按“等于或以该词开头并后接分隔符”匹配，编号可写可不写
  assert.deepEqual(renderMarkdown('# T\n\n## 勘误记录表\n\n保留。\n\n## 3. 勘误记录（v1）\n\n隐藏。\n', { title: 'T', hideHistory: true, history: { hide: ['附录 X：勘误记录'] } }).hiddenSections, ['3. 勘误记录（v1）']);
  assert.deepEqual(renderMarkdown(doc, { title: 'T', hideHistory: true, history: { mode: 'keep' } }).hiddenSections, []);
  const front = renderMarkdown('---\nhistory: keep\n---\n' + doc, { title: 'T', hideHistory: true });
  assert.deepEqual(front.hiddenSections, [], 'front matter history: keep 整篇保留');
});

test('后台词表输入校验', async () => {
  const { parseTerms } = await import('../src/lib/doc-history.js');
  assert.deepEqual(parseTerms('勘误记录\n\n 勘误记录 \n附录 B：勘误记录\nChange  Notes'), { terms: ['勘误记录', 'Change Notes'], errors: [] });
  assert.match(parseTerms('一').errors[0], /2–40/);
  assert.match(parseTerms('x'.repeat(41)).errors[0], /2–40/);
  assert.match(parseTerms(Array.from({ length: 101 }, (_, i) => `词条${i}`).join('\n')).errors[0], /最多 100 项/);
});

test('指引句只在整段就是“……见附录 X”时隐藏，含正文要求的段落保留', () => {
  const doc = '# T\n\n## 1. 实施\n\n升级前必须停机备份数据库；本次版本修订记录见附录 A。\n\n> 文档版本演进见附录 A。\n\n下一段。\n\n## 附录 A：更新历史\n\n- 条目\n';
  const r = renderMarkdown(doc, { title: 'T', hideHistory: true });
  assert.deepEqual(r.hiddenSections, ['指向已隐藏章节的说明', '附录 A：更新历史']);
  assert.ok(r.html.includes('升级前必须停机备份数据库'), '混合段落保留');
  assert.ok(!r.html.includes('文档版本演进见附录 A'));
  // 指引不在段尾时同样保留
  assert.ok(renderMarkdown('# T\n\n版本修订记录见附录 A，升级须先备份。\n\n## 附录 A：更新历史\n\n- 条目\n', { title: 'T', hideHistory: true }).html.includes('升级须先备份'));
});

test('隐藏章节后清理只被其引用的脚注，共用脚注保留并重新编号', () => {
  const doc = '# T\n\n甲[^a]，共享[^shared]。\n\n## 更新历史\n\n- 旧版[^old]，共享[^shared]\n\n## 2. 后文\n\n乙[^b]，再引甲[^a]。\n\n[^a]: 甲注。\n[^shared]: 共享注。\n[^old]: 旧版修订详情，仅属更新历史。\n[^b]: 乙注。\n';
  const full = renderMarkdown(doc, { title: 'T' });
  const r = renderMarkdown(doc, { title: 'T', hideHistory: true });
  assert.ok(full.html.includes('旧版修订详情'));
  assert.ok(!r.html.includes('旧版修订详情'), '仅历史引用的脚注删除');
  assert.ok(r.html.includes('共享注。') && r.html.includes('乙注。'));
  // 编号连续：甲 1、共享 2、乙 3；共享只剩正文一侧的回链，甲两次引用均保留回链
  assert.match(r.html, /乙<sup class="footnote-ref"><a href="#fn3" id="fnref3">\[3\]<\/a><\/sup>/);
  assert.match(r.html, /<li id="fn2" class="footnote-item"><p>共享注。 <a href="#fnref2" class="footnote-backref">↩︎<\/a><\/p>/);
  assert.match(r.html, /<li id="fn1" class="footnote-item"><p>甲注。 <a href="#fnref1" class="footnote-backref">↩︎<\/a> <a href="#fnref1:1" class="footnote-backref">↩︎<\/a><\/p>/);
  assert.equal((r.html.match(/footnote-backref/g) || []).length, 4);
  for (const [, id] of r.html.matchAll(/href="#(fn(?:ref)?[\d:]+)"/g)) assert.ok(r.html.includes(`id="${id}"`), `${id} 有对应锚点`);
  assert.ok(r.words < full.words - 8, '脚注内容不计入字数');
  // 全部脚注只属历史时，不保留空的脚注区
  const only = renderMarkdown('# T\n\n正文。\n\n## 更新历史\n\n- 旧[^old]\n\n[^old]: 旧注。\n', { title: 'T', hideHistory: true });
  assert.ok(!only.html.includes('footnotes'));
  // 未隐藏任何章节时脚注不变
  assert.ok(renderMarkdown('# T\n\n正文[^x]。\n\n[^x]: 注。\n', { title: 'T', hideHistory: true }).html.includes('<li id="fn1" class="footnote-item">'));
});

test('指引句只认纯历史导航描述：逗号连接的混合正文保留', () => {
  const render = (p) => renderMarkdown(`# T\n\n正文段落。\n\n> ${p}\n\n## 附录 A：更新历史\n\n- 条目\n`, { title: 'T', hideHistory: true });
  for (const p of ['升级前必须停机备份数据库，本次版本修订记录见附录 A。', '部署须先备份，详见附录 A。', '变更窗口与版本记录见附录 A。']) {
    const r = render(p);
    assert.deepEqual(r.hiddenSections, ['附录 A：更新历史'], p);
    assert.ok(r.html.includes(p.slice(0, 6)), p);
  }
  for (const p of ['文档版本演进与历次外部审查的逐条处置，见**附录 A**。', '本次版本修订记录见附录 A。', '版本修订记录详见附录 A。', '更新历史请见附录 A。']) {
    assert.deepEqual(render(p).hiddenSections, ['指向已隐藏章节的说明', '附录 A：更新历史'], p);
  }
});

// 中英对照块：```en 围栏紧跟 ```zh 围栏 → bi-pair 双栏；不成对降级为普通代码块
test('en/zh 成对围栏渲染为对照双栏，块内按普通 Markdown 渲染且不进目录、不产生锚点', () => {
  const src = [
    '# 报告',
    '',
    '## 一、原文对照',
    '',
    '```en',
    '### Headline',
    '',
    'Platform **engineering** matters.',
    '',
    '- 54% developers',
    '```',
    '',
    '```zh',
    '### 标题',
    '',
    '平台**工程**很重要。',
    '',
    '- 54% 的开发者',
    '```',
    '',
    '## 二、解读',
    '',
    '正文。',
  ].join('\n');
  const r = renderMarkdown(src, { title: '报告' });
  assert.equal(r.bilingual, 1);
  assert.match(r.html, /<div class="bi-pair"><div class="bi-en"><h3>Headline<\/h3>/);
  assert.match(r.html, /<div class="bi-zh"><h3>标题<\/h3>/);
  assert.ok(r.html.includes('<strong>工程</strong>'));
  const enBlock = r.html.match(/<div class="bi-en">([\s\S]*?)<\/div><div class="bi-zh">/)?.[1] || '';
  const zhBlock = r.html.match(/<div class="bi-zh">([\s\S]*?)<\/div><\/div>/)?.[1] || '';
  assert.ok(enBlock && zhBlock, '两栏内容均存在');
  assert.ok(!/<h[1-6][^>]*id=/.test(enBlock + zhBlock), '块内标题不生成锚点 id');
  assert.deepEqual(r.toc.map((t) => t.text), ['一、原文对照', '二、解读'], '块内标题不进目录');
  assert.ok(r.html.includes('<li>54% 的开发者</li>'), '块内列表正常渲染');
});

test('不成对或顺序错误的 en/zh 围栏降级为普通代码块，多对逐对配对、落单的降级', () => {
  const zhOnly = renderMarkdown('```zh\n只有中文\n```');
  assert.equal(zhOnly.bilingual, 0);
  assert.match(zhOnly.html, /<pre class="code"><code class="hljs">只有中文\n<\/code><\/pre>/);
  const separated = renderMarkdown('```en\nEnglish\n```\n\n中间隔了正文段落。\n\n```zh\n中文\n```');
  assert.equal(separated.bilingual, 0);
  assert.ok(separated.html.includes('<code class="hljs">English') && separated.html.includes('<code class="hljs">中文'), '两侧均按代码块显示');
  const multi = renderMarkdown(['```en', 'A', '```', '', '```zh', '甲', '```', '', '```en', 'B', '```', '', '```zh', '乙', '```', '', '```en', 'C', '```'].join('\n'));
  assert.equal(multi.bilingual, 2, '前两对配对');
  assert.match(multi.html, /<div class="bi-en"><p>A<\/p>/);
  assert.match(multi.html, /<div class="bi-zh"><p>乙<\/p>/);
  assert.ok(multi.html.includes('<code class="hljs">C'), '落单的 en 块降级为代码块');
  // 中间只隔空行仍然配对
  const blank = renderMarkdown('```en\nA\n```\n\n```zh\n甲\n```');
  assert.equal(blank.bilingual, 1);
});

test('对照块内的脚本与危险属性同样被过滤，块内 mermaid 照常计数', () => {
  const src = ['```en', '<script>alert(1)</script>', '', '<img src=x onerror=alert(1)>', '```', '', '```zh', '中文', '```'].join('\n');
  const r = renderMarkdown(src);
  assert.equal(r.bilingual, 1);
  assert.ok(!/<script/i.test(r.html));
  assert.ok(!/onerror/i.test(r.html));
  const m = renderMarkdown('```en\nA\n```\n\n```zh\n```mermaid\ngraph TD; A-->B\n```\n```');
  assert.equal(m.bilingual, 1);
  assert.equal(m.diagrams, 1);
});

// CJK 宽容强调：收型全角标点收尾、后接汉字的加粗可正常闭合（线上报告的实际踩坑形态）
test('CJK 加粗：全角标点收尾后紧跟汉字正常闭合；启型标点与对照块内同样生效；非 CJK 语境保持 CommonMark 严格行为', () => {
  const cases = [
    ['本报告由**云原生计算基金会（CNCF）**与机构发布。', /<strong>云原生计算基金会（CNCF）<\/strong>与/],
    ['必须将**成本熔断（Cost Circuit Breaking）**内嵌在网关层。', /<strong>成本熔断（Cost Circuit Breaking）<\/strong>内/],
    ['增幅最大的是**跨团队编排（33% → 39%）**与自动化监控。', /<strong>跨团队编排（33% → 39%）<\/strong>与/],
    ['建立**“面向 AI 的可观测性（Observability of AI）”与“AI 赋能的可观测性”**的双向闭环。', /<strong>“面向 AI 的可观测性（Observability of AI）”与“AI 赋能的可观测性”<\/strong>的/],
  ];
  for (const [src, re] of cases) {
    const r = renderMarkdown(src);
    assert.match(r.html, re, src);
    assert.ok(!/\*\*/.test(r.html), `${src} 不再出现字面星号`);
  }
  // 非 CJK 语境维持 CommonMark：收尾标点后是英文字母仍不闭合
  const en = renderMarkdown('foo**bar）**baz');
  assert.ok(en.html.includes('**bar）**'), '非 CJK 语境不放宽');
  // 跨词下划线不加粗、普通加粗斜体不受影响
  assert.ok(!renderMarkdown('foo_bar_baz').html.includes('<em>'));
  assert.ok(renderMarkdown('普通 **b** 与 *i*。').html.includes('<strong>b</strong>') && renderMarkdown('普通 **b** 与 *i*。').html.includes('<em>i</em>'));
  // 对照块内（独立渲染实例）同样生效
  const bi = renderMarkdown('```en\nA **x（Y）**乙\n```\n\n```zh\n**甲（A）**乙\n```');
  assert.equal(bi.bilingual, 1);
  assert.match(bi.html, /<strong>甲（A）<\/strong>乙/);
  assert.ok(!/\*\*/.test(bi.html));
  // 收尾标点后是拉丁字母（非 CJK 语境）时，对照块内同样不放宽
  const biStrict = renderMarkdown('```en\nA **x（Y）**z\n```\n\n```zh\n中文\n```');
  assert.ok(biStrict.html.includes('**x（Y）**z'));
});

test('内联 data 图片：默认剥离，显式允许时保留并延迟加载，a[href] 永不放行 data:', () => {
  const md = `图片 ![a](${PNG_URI}) 与 [链接](${PNG_URI})`;
  const off = renderMarkdown(md);
  assert.ok(!/src="data:image\/png/i.test(off.html), '默认不渲染 data 图片');
  assert.ok(!/href="data:image/i.test(off.html), 'a[href] 不因图片策略放行 data:');

  const on = renderMarkdown(md, { allowDataImages: true, imageLimits: { maxImageBytes: 1024 * 1024, maxDocBytes: 1024 * 1024 } });
  assert.match(on.html, /<img src="data:image\/png;base64,[^"]+" alt="a" loading="lazy"\s*\/?>/);
  assert.ok(!/href="data:image/i.test(on.html), '链接协议白名单保持不变');
  assert.equal(on.strippedImages, 0);
});

test('内联 data 图片：普通链接复用 data 引用定义时不复制完整载荷', () => {
  const links = Array.from({ length: 40 }, (_, i) => `[链接${i}][r]`).join(' ');
  const md = `${links}\n\n[r]: ${PNG_URI}\n`;
  const r = renderMarkdown(md, { allowDataImages: true });
  assert.ok(!/href="data:image/i.test(r.html));
  assert.ok(!r.html.includes(PNG_BYTES.toString('base64')));
  assert.ok(r.html.includes('链接0') && r.html.includes('链接39'));
  assert.ok(r.html.length < Buffer.byteLength(md) * 3, '中间 HTML 不按引用次数放大');
});

test('内联 data 图片：SVG、伪造魔数、超单张与超文档预算均在构造 HTML 前剥离', () => {
  const svg = renderMarkdown(`![s](${SVG_URI})`, { allowDataImages: true });
  assert.ok(!/<img[^>]+svg/i.test(svg.html));
  const fake = renderMarkdown('![s](data:image/png;base64,' + Buffer.from('<svg/>').toString('base64') + ')', { allowDataImages: true });
  assert.ok(!/<img[^>]+data:image/i.test(fake.html));
  assert.equal(fake.strippedImages, 1);

  const tooBig = renderMarkdown(`![a](${PNG_URI})`, {
    allowDataImages: true, imageLimits: { maxImageBytes: PNG_BYTES.length - 1, maxDocBytes: 1024 * 1024 },
  });
  assert.ok(!/<img[^>]+data:image/i.test(tooBig.html));
  assert.equal(tooBig.strippedImages, 1);

  const docTooBig = renderMarkdown(`![a](${PNG_URI})`, {
    allowDataImages: true, imageLimits: { maxImageBytes: 1024 * 1024, maxDocBytes: 8 },
  });
  assert.ok(!/<img[^>]+data:image/i.test(docTooBig.html));
  assert.equal(docTooBig.strippedImages, 1);
});

test('内联 data 图片：引用式重复引用按预算有界剥离，预算内保留前 N 张', () => {
  const uriBytes = Buffer.byteLength(PNG_URI, 'utf8');
  const md = `![a][r] ![b][r] ![c][r]\n\n[r]: ${PNG_URI}\n`;
  const r = renderMarkdown(md, {
    allowDataImages: true,
    imageLimits: { maxImageBytes: 1024 * 1024, maxDocBytes: Math.max(Buffer.byteLength(md), uriBytes * 2) + 4 },
  });
  assert.equal((r.html.match(/<img src="data:image\/png/g) || []).length, 2);
  assert.equal(r.strippedImages, 1);
});

test('内联 data 图片：原始 HTML（含实体混淆）按同一预算计费并与 Markdown 图片分开计次', () => {
  const md = `![a](${PNG_URI})\n\n<img src="${PNG_URI.replace('data:', '&#100;ata:')}" alt="h">`;
  const r = renderMarkdown(md, {
    allowDataImages: true,
    imageLimits: { maxImageBytes: 1024 * 1024, maxDocBytes: Math.max(Buffer.byteLength(md), Buffer.byteLength(PNG_URI) * 2) + 4 },
  });
  const imgs = r.html.match(/<img[^>]+data:image\/png/g) || [];
  assert.equal(imgs.length, 2, 'Markdown 与原始 HTML 各出现一次，按两次计费');
  assert.equal(r.strippedImages, 0);
});

test('内联 data 图片：原始 HTML 由最终消毒器统一校验，静态标记不可伪造', () => {
  const svg = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';
  const cases = [
    `<img data-src="https://example.com/a.png" src="${svg}">`,
    `<img alt="a>b" src="${svg}">`,
    `<img src="${svg}" data-inline-counted="1">`,
    `<img src="${svg}" data-inline-nonce="1">`,
    `<img src="${svg}" data-inline-drop="0">`,
  ];
  for (const md of cases) {
    const r = renderMarkdown(md, { allowDataImages: true });
    assert.ok(!/<img[^>]+data:image/i.test(r.html), md);
    assert.equal(r.strippedImages, 1, md);
  }
  // 合法 PNG 经原始 HTML 进入时同样受预算计费并保留延迟加载
  const html = renderMarkdown(`<img src="${PNG_URI}" alt="h">`, { allowDataImages: true });
  assert.match(html.html, /<img src="data:image\/png;base64,[^"]+" alt="h" loading="lazy"\s*\/?>/);
  assert.equal(html.strippedImages, 0);
});

test('内联 data 图片：文档预算按完整原文（含 front matter）计算', () => {
  const padding = 'x'.repeat(80);
  const front = `---\ntitle: t\nnote: "${padding}"\n---\n\n`;
  const md = `${front}![a](${PNG_URI})`;
  const limit = Buffer.byteLength(md) - 10;
  assert.ok(Buffer.byteLength(md.replace(front, '')) < limit, '正文本身低于预算');
  const r = renderMarkdown(md, {
    allowDataImages: true,
    imageLimits: { maxImageBytes: 1024 * 1024, maxDocBytes: limit },
  });
  assert.ok(!/src="data:image/i.test(r.html), '完整原文超限时剥离内联图');
  assert.equal(r.strippedImages, 1);
});

test('内联 data 图片：重复引用只规范化一次，预算耗尽后的控制字符/NBSP 仍被剥离', () => {
  const md = `![a][r] ![b][r] ![c][r]\n\n[r]: ${PNG_URI}\n`;
  const r = renderMarkdown(md, {
    allowDataImages: true,
    audit: true,
    imageLimits: { maxImageBytes: 1024 * 1024, maxDocBytes: Buffer.byteLength(md) + Buffer.byteLength(PNG_URI) * 3 },
  });
  assert.equal(r.imageNormalizations, 1, '同一原始 URI 只规范化一次');
  assert.equal((r.html.match(/<img src="data:image\/png/g) || []).length, 3);

  const control = PNG_URI.replace('data:', 'd\u0001ata:');
  const nbsp = `\u00a0${PNG_URI}`;
  for (const uri of [control, nbsp]) {
    const allowed = renderMarkdown(`<img src="${uri}" alt="h">`, { allowDataImages: true });
    assert.match(allowed.html, /<img src="data:image\/png;base64,[^"]+" alt="h" loading="lazy"\s*\/?>/, JSON.stringify(uri));
    const refs = Array.from({ length: 6 }, (_, i) => `![r${i}][r]`).join(' ');
    const exhaustedDoc = `${refs} <img src="${uri}" alt="h">\n\n[r]: ${PNG_URI}\n`;
    const stripped = renderMarkdown(exhaustedDoc, {
      allowDataImages: true,
      imageLimits: { maxImageBytes: 1024 * 1024, maxDocBytes: Buffer.byteLength(exhaustedDoc) },
    });
    assert.ok(!stripped.html.includes('d\u0001ata:') && !stripped.html.includes(`\u00a0${PNG_URI}`), JSON.stringify(uri));
    assert.ok(stripped.strippedImages >= 1, JSON.stringify(uri));
  }
});

test('内联 data 图片：双语对照块同样受预算约束', () => {
  // 两个对照块各含一个引用定义、各重复引用两次：原文只含两份 URI，但展开后共 4 次，
  // 令 maxDocBytes 恰好只容得下 3 次展开，验证 en/zh 内部渲染共享同一预算。
  const md = [
    '```en',
    '![a][r] ![b][r]',
    '',
    `[r]: ${PNG_URI}`,
    '```',
    '',
    '```zh',
    '![c][r] ![d][r]',
    '',
    `[r]: ${PNG_URI}`,
    '```',
    '',
  ].join('\n');
  const uriBytes = Buffer.byteLength(PNG_URI, 'utf8');
  const maxDocBytes = Buffer.byteLength(md);
  assert.ok(maxDocBytes > uriBytes * 3 && maxDocBytes < uriBytes * 4, '构造的文档仅容得下 3 次展开');
  const r = renderMarkdown(md, {
    allowDataImages: true,
    imageLimits: { maxImageBytes: 1024 * 1024, maxDocBytes },
  });
  assert.equal((r.html.match(/<img src="data:image\/png/g) || []).length, 3);
  assert.equal(r.strippedImages, 1);
});

test('extractMarkdownSection：复用同一解析链路，目录锚点/唯一标题/歧义/嵌套/隐藏历史与渲染一致', () => {
  const doc = `# 文档

## 一、背景

背景正文。

### 1.1 子节

子节。

#### 1.1.1 深层

深层。

> ## 嵌套
>
> 引用正文。
>
> ### 嵌套子
>
> 子文。

块外正文。

## Key Findings

发现。

#### Key Findings

深层同名。

## Duplicate

A。

## Duplicate

B。

## 二、代码

\`\`\`js
# 注释
\`\`\`

## 附录 A

附录。

### 更新历史

隐藏子节。

### 保留

保留子节。

[^1]: 脚注。
`;
  const r = renderMarkdown(doc, { title: '文档', hideHistory: true });
  const full = extractMarkdownSection(doc, { title: '文档' });
  assert.ok(full.content.includes('背景正文') && !full.content.includes('隐藏子节') && !full.content.includes('---'));
  assert.deepEqual(full.toc, r.toc);
  for (const entry of r.toc) {
    const extracted = extractMarkdownSection(doc, { title: '文档', section: entry.id });
    assert.equal(extracted.section.id, entry.id, entry.id);
    assert.ok(extracted.content.includes(entry.text), entry.id);
  }
  // 唯一标题匹配排除目录外深层同名标题
  const key = extractMarkdownSection(doc, { title: '文档', section: 'Key Findings' });
  assert.equal(key.section.id, 'key-findings');
  assert.ok(key.content.includes('深层同名'));
  assert.throws(
    () => extractMarkdownSection(doc, { title: '文档', section: 'Duplicate' }),
    (error) => error.code === 'ambiguous_section' && error.candidates.length === 2,
  );
  assert.throws(
    () => extractMarkdownSection(doc, { title: '文档', section: '不存在' }),
    (error) => error.code === 'section_not_found',
  );
  // 嵌套标题不越过引用块容器
  const nested = extractMarkdownSection(doc, { title: '文档', section: '嵌套' });
  assert.ok(nested.content.includes('引用正文') && !nested.content.includes('块外正文'));
  // 隐藏历史子节不随父章节带出
  const appendix = extractMarkdownSection(doc, { title: '文档', section: '附录 A' });
  assert.ok(appendix.content.includes('保留子节') && !appendix.content.includes('隐藏子节'));
  // 代码块内 # 注释不是章节
  assert.throws(
    () => extractMarkdownSection(doc, { title: '文档', section: '注释' }),
    (error) => error.code === 'section_not_found',
  );
  // front matter history: keep 整篇保留
  const kept = extractMarkdownSection('---\nhistory: keep\n---\n' + doc, { title: '文档' });
  assert.ok(kept.content.includes('隐藏子节'));
  // 勾选锚点 ID 优先于同名标题
  const dup = renderMarkdown('## 结论\n\n甲\n\n## 结论\n\n乙\n', { title: 'T' }).toc;
  assert.equal(extractMarkdownSection('## 结论\n\n甲\n\n## 结论\n\n乙\n', { title: 'T', section: '结论' }).section.id, dup[0].id);
  assert.throws(
    () => extractMarkdownSection('## A B\n\n甲\n\n## A B\n\n乙\n', { title: 'T', section: 'A B' }),
    (error) => error.code === 'ambiguous_section' && error.candidates.length === 2,
  );
});

test('extractMarkdownSection：依据持久化目录校准首标题处理，后台改名后目录逐项可回读', () => {
  const doc = '# A\n\n# B\n\n## C\n\nC 正文。\n\n### D\n\nD 正文。\n';
  const published = renderMarkdown(doc, { title: 'A', hideHistory: true });
  assert.deepEqual(published.toc.map((entry) => entry.text), ['C', 'D']);
  const renamed = extractMarkdownSection(doc, { title: 'X', expectedToc: published.toc });
  assert.deepEqual(renamed.toc, published.toc);
  assert.ok(!renamed.content.includes('# A'), '首标题按持久化目录校准剥离');
  for (const entry of published.toc) {
    const sec = extractMarkdownSection(doc, { title: 'X', expectedToc: published.toc, section: entry.id });
    assert.equal(sec.section.id, entry.id);
    assert.ok(sec.content.includes(entry.text));
  }
  assert.ok(extractMarkdownSection(doc, { title: 'X', expectedToc: published.toc, section: 'D' }).content.includes('D 正文'));
  // 发布时首标题未匹配、后来标题改成与首标题同名：按持久化目录保留两个 h1 与对应筛选层级
  const other = '# Other\n\n# Second\n\n## Sec\n\nSec 正文。\n\n### Sub\n\nSub 正文。\n';
  const tocNoDrop = renderMarkdown(other, { title: 'Report', hideHistory: true }).toc;
  assert.deepEqual(tocNoDrop.map((entry) => entry.text), ['Other', 'Second', 'Sec']);
  const renamedMatch = extractMarkdownSection(other, { title: 'Other', expectedToc: tocNoDrop });
  assert.deepEqual(renamedMatch.toc, tocNoDrop);
  assert.ok(renamedMatch.content.includes('# Other'));
  const otherSec = extractMarkdownSection(other, { title: 'Other', expectedToc: tocNoDrop, section: 'Sec' });
  assert.equal(otherSec.section.id, 'sec');
  assert.ok(otherSec.content.includes('Sec 正文'));
  assert.ok(otherSec.content.includes('Sub 正文'));
});

test('extractMarkdownSection：CRLF、单独 CR 与混合换行统一行坐标，隐藏历史一致且章节可读', () => {
  const cr = '## 正文\r\r可见内容\r\r## 更新历史\r\r隐藏内容';
  const full = extractMarkdownSection(cr, { title: '' });
  assert.ok(full.content.includes('可见内容'));
  assert.ok(!full.content.includes('隐藏内容'));
  assert.deepEqual(full.toc.map((entry) => entry.text), ['正文']);
  const sec = extractMarkdownSection(cr, { title: '', section: '正文' });
  assert.equal(sec.section.id, '正文');
  assert.ok(sec.content.includes('可见内容'));
  assert.ok(!sec.content.includes('隐藏内容'));
  const mixed = '---\r\nhistory: auto\r\n---\r\n# 标题\r\r## 甲\r\n\r\n正文甲\r\r### 更新历史\r\r隐藏混合\n\r\n## 乙\n\n正文乙';
  const mixedFull = extractMarkdownSection(mixed, { title: '标题' });
  assert.ok(mixedFull.content.includes('正文甲'));
  assert.ok(mixedFull.content.includes('正文乙'));
  assert.ok(!mixedFull.content.includes('隐藏混合'));
  const mixedSec = extractMarkdownSection(mixed, { title: '标题', section: '甲' });
  assert.ok(mixedSec.content.includes('正文甲'));
  assert.ok(!mixedSec.content.includes('隐藏混合'));
  assert.ok(!mixedSec.content.includes('正文乙'));
});

test('extractMarkdownSection：单独 CR 的 front matter 不激活 history: keep，按既有渲染目录保留 Setext 标题并隐藏历史', () => {
  const doc = '---\rhistory: keep\r---\r\r## 正文\r\r可见内容\r\r## 更新历史\r\r隐藏内容';
  const rendered = renderMarkdown(doc, { title: '', hideHistory: true });
  // 单独 CR 的文首区块不构成 front matter，markdown-it 规范化换行后保留既有的 Setext 标题
  assert.deepEqual(rendered.toc.map((entry) => entry.text), ['history: keep', '正文']);
  assert.deepEqual(rendered.hiddenSections, ['更新历史']);
  assert.ok(!rendered.html.includes('隐藏内容'));
  // 持久化目录模式与无目录模式均不激活前台未识别的 keep 规则，且目录与渲染 1:1 一致
  for (const opts of [{ expectedToc: rendered.toc }, {}]) {
    const full = extractMarkdownSection(doc, { title: '', hideHistory: true, ...opts });
    assert.deepEqual(full.toc, rendered.toc);
    assert.ok(full.content.includes('可见内容'));
    assert.ok(!full.content.includes('隐藏内容'));
  }
  const keepHeading = rendered.toc.find((entry) => entry.text === 'history: keep');
  const keepSec = extractMarkdownSection(doc, {
    title: '', hideHistory: true, expectedToc: rendered.toc, section: keepHeading.id,
  });
  assert.equal(keepSec.section.id, keepHeading.id);
  const sec = extractMarkdownSection(doc, {
    title: '', hideHistory: true, expectedToc: rendered.toc, section: '正文',
  });
  assert.equal(sec.section.id, '正文');
  assert.ok(sec.content.includes('可见内容'));
  assert.ok(!sec.content.includes('隐藏内容'));
  assert.throws(
    () => extractMarkdownSection(doc, {
      title: '', hideHistory: true, expectedToc: rendered.toc, section: '更新历史',
    }),
    (error) => error.code === 'section_not_found',
  );
});

test('extractMarkdownSection：单独 CR 文首水平线不剥离正文，水平线之间章节与锚点保留', () => {
  const doc = '---\r\r## 第一节\r\r正文甲\r\r---\r\r## 第二节\r\r正文乙';
  const rendered = renderMarkdown(doc, { title: '', hideHistory: true });
  assert.deepEqual(rendered.toc.map((entry) => entry.text), ['第一节', '第二节']);
  assert.ok(rendered.html.includes('正文甲'));
  assert.ok(rendered.html.includes('正文乙'));
  const full = extractMarkdownSection(doc, { title: '', hideHistory: true, expectedToc: rendered.toc });
  assert.deepEqual(full.toc, rendered.toc);
  assert.ok(full.content.includes('正文甲'));
  assert.ok(full.content.includes('正文乙'));
  for (const entry of rendered.toc) {
    const sec = extractMarkdownSection(doc, {
      title: '', hideHistory: true, expectedToc: rendered.toc, section: entry.id,
    });
    assert.equal(sec.section.id, entry.id);
    assert.ok(sec.content.includes(entry.text));
  }
  assert.ok(extractMarkdownSection(doc, { title: '', hideHistory: true, expectedToc: rendered.toc, section: '第一节' }).content.includes('正文甲'));
  assert.ok(extractMarkdownSection(doc, { title: '', hideHistory: true, expectedToc: rendered.toc, section: '第二节' }).content.includes('正文乙'));
});

test('extractMarkdownSection：imagePlaceholders 按整篇容器上下文替换列表章节图片并保留代码示例', () => {
  const doc = [
    '# 列表文档',
    '',
    '100. 引言',
    '',
    '     ## 图片节',
    '',
    `     ![示意图](${PNG_URI})`,
    '',
    '     ![引用图][ref]',
    '',
    '     ```md',
    `     ![代码示例](${PNG_URI})`,
    '     ```',
    '',
    `[ref]: ${PNG_URI}`,
  ].join('\n');
  const toc = renderMarkdown(doc, { title: '列表文档', hideHistory: true }).toc;
  const entry = toc.find((item) => item.text === '图片节');
  assert.ok(entry, JSON.stringify(toc));
  const sec = extractMarkdownSection(doc, {
    title: '列表文档', section: entry.id, expectedToc: toc, imagePlaceholders: true,
  });
  assert.equal(sec.section.id, entry.id);
  assert.ok(sec.content.includes('[内联图片: 示意图]'));
  assert.ok(sec.content.includes('[内联图片: 引用图]'));
  assert.ok(sec.content.includes(`![代码示例](${PNG_URI})`), '代码块示例不替换');
  const outside = sec.content.replace(/```[\s\S]*?```/g, '');
  assert.ok(!outside.includes(';base64,'));
});
