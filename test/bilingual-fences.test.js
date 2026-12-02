// 双语对照围栏的站点单一真源：严格配对、篇幅计数与再审议预处理。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';
import {
  analyzeFencePairs, findBilingualPairs, preprocessBilingualForReview, splitFrontMatterRaw,
} from '../src/lib/bilingual-fences.js';

test('Front Matter 切分保留原始前缀、BOM 与换行；非法头部按完整原文处理', () => {
  const src = '\uFEFF---\r\ntitle: 测试\r\nnote: |\r\n  ```en\r\n  inside\r\n  ```\r\n---\r\n# 报告\r\n\r\n正文\r\n';
  const { prefix, body } = splitFrontMatterRaw(src);
  assert.ok(prefix.startsWith('\uFEFF---'));
  assert.ok(prefix.endsWith('---\r\n'));
  assert.ok(prefix.includes('```en'));
  assert.equal(body, '# 报告\r\n\r\n正文\r\n');
  const invalid = '---js\nfoo\n---\n\n正文';
  assert.deepEqual(splitFrontMatterRaw(invalid), { prefix: '', body: invalid });
  const noHeader = '---\n不是可闭合头部';
  assert.deepEqual(splitFrontMatterRaw(noHeader), { prefix: '', body: noHeader });
});

test('严格配对识别：标准、相邻与 2 空格列表缩进；引用块/4 空格/4 反引号不配对', () => {
  const paired = '## A\n\n```en\nhello\n```\n\n```zh\n你好\n```';
  assert.equal(findBilingualPairs(paired).pairs.length, 1);
  assert.equal(findBilingualPairs('```en\na\n```\n```zh\n甲\n```').pairs.length, 1);
  assert.equal(findBilingualPairs('- 项\n\n  ```en\n  a\n  ```\n\n  ```zh\n  甲\n  ```').pairs.length, 1);
  assert.equal(findBilingualPairs('> ```en\n> a\n> ```\n>\n> ```zh\n> 甲\n> ```').pairs.length, 0);
  assert.equal(findBilingualPairs('10. 项\n\n    ```en\n    a\n    ```\n\n    ```zh\n    甲\n    ```').pairs.length, 0);
  assert.equal(findBilingualPairs('````en\na\n````\n\n````zh\n甲\n````').pairs.length, 0);
  assert.equal(findBilingualPairs('```en\na\n```\n\n正文\n\n```zh\n甲\n```').pairs.length, 0);
});

test('发布回执严格口径：只认 3 反引号单语言词，未闭合计入未配对', () => {
  assert.deepEqual(analyzeFencePairs('```en\na\n```\n\n```zh\n甲\n```'),
    { en_fences: 1, zh_fences: 1, pairs: 1, unpaired: 0, strictly_alternating: true });
  const unclosed = analyzeFencePairs('```en\na\n');
  assert.deepEqual([unclosed.en_fences, unclosed.zh_fences, unclosed.pairs, unclosed.unpaired], [1, 0, 0, 1]);
  for (const doc of [
    '> ```en\n> a\n> ```\n>\n> ```zh\n> 甲\n> ```',
    '10. 项\n\n    ```en\n    a\n    ```\n\n    ```zh\n    甲\n    ```',
    '````en\na\n````\n\n````zh\n甲\n````',
    '~~~en\na\n~~~\n\n~~~zh\n甲\n~~~',
    '```en title\na\n```\n\n```zh title\n甲\n```',
  ]) {
    const r = analyzeFencePairs(doc);
    assert.equal(r.pairs, 0);
    assert.equal(r.en_fences + r.zh_fences, 0, doc);
  }
});

test('预处理：保留围栏外中文与英文原文，仅剥离可安全展开的 zh 译文', () => {
  const src = '# 报告\n\n中文导语。\n\n```en\nEnglish body.\n```\n\n```zh\n中文正文。\n```\n\n中文结尾。\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, true);
  assert.equal(out.pairs, 1);
  assert.equal(out.strippedPairs, 1);
  assert.equal(out.preservedPairs, 0);
  assert.ok(out.markdown.startsWith('# 报告\n\n中文导语。'));
  assert.ok(out.markdown.includes('English body.'));
  assert.ok(out.markdown.includes('中文结尾。'));
  assert.doesNotMatch(out.markdown, /```zh/);
  assert.match(out.markdown, /English body\.\n/);
});

test('预处理：顶层围栏的缩进不把英文段落变成代码块', () => {
  const src = '# 报告\n\n  ```en\n    English evidence.\n  ```\n\n  ```zh\n  中文译文。\n  ```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.strippedPairs, 1);
  assert.equal(out.markdown, '# 报告\n\n  English evidence.\n');
  const tokens = new MarkdownIt().parse(out.markdown, {});
  assert.ok(tokens.some((token) => token.type === 'inline' && token.content === 'English evidence.'));
  assert.ok(!tokens.some((token) => token.type === 'code_block'));
});

test('预处理：列表缩进无法保持英文块类型时保守保留原配对', () => {
  const src = '- 列表项\n\n   ```en\n      English evidence.\n   ```\n\n'
    + '   ```zh\n   中文译文。\n   ```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, false);
  assert.equal(out.markdown, src);
});

test('预处理：保留英文原来已有的缩进代码块', () => {
  const src = '  ```en\n  English evidence.\n\n      example()\n  ```\n\n  ```zh\n  中文译文。\n  ```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.strippedPairs, 1);
  assert.equal(out.markdown, 'English evidence.\n\n    example()\n');
  const code = new MarkdownIt().parse(out.markdown, {}).find((token) => token.type === 'code_block');
  assert.equal(code?.content, 'example()\n');
});

test('预处理：隔断失效、普通代码块与 Mermaid 保持原文逐字节不变', () => {
  for (const src of [
    '```en\na\n```\n\n隔断正文\n\n```zh\n甲\n```\n',
    '# 标题\n\n```js\nconst x = 1;\n```\n\n~~~mermaid\ngraph LR\nA --> B\n~~~\n',
    '```en\nonly english\n```\n',
  ]) {
    const out = preprocessBilingualForReview(src);
    assert.equal(out.markdown, src);
    assert.equal(out.detected, false);
    assert.equal(out.stripped, false);
  }
});

test('预处理：引用式链接/图片与脚注不得借展开绑定围栏外定义', () => {
  const ref = '# 标题\n\n[ref]: https://example.com/a\n\n```en\nSee [Evidence][ref].\n```\n\n```zh\n见证据。\n```\n';
  const out = preprocessBilingualForReview(ref);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, false);
  assert.equal(out.markdown, ref);
  const footnoteDoc = '# 标题\n\n[^a]: 说明\n\n```en\nSee[^a].\n```\n\n```zh\n见注。\n```\n';
  const note = preprocessBilingualForReview(footnoteDoc);
  assert.equal(note.detected, true);
  assert.equal(note.stripped, false);
  assert.equal(note.markdown, footnoteDoc);
});

test('预处理：超大输入在前置解析前 O(1) 回退，解析异常 Fail-Safe', () => {
  let parses = 0;
  const md = new MarkdownIt({ html: true, linkify: true }).use(footnote);
  const originalParse = md.parse.bind(md);
  md.parse = (...args) => { parses += 1; return originalParse(...args); };
  const huge = '```en\n' + 'a'.repeat(100) + '\n```\n\n```zh\n' + '甲'.repeat(100) + '\n```\n';
  const out = preprocessBilingualForReview(huge, { md, maxPreprocessChars: 10 });
  assert.equal(out.markdown, huge);
  assert.equal(out.detected, false);
  assert.equal(parses, 0);
  let thrown = 0;
  const bad = { parse() { thrown += 1; throw new Error('boom'); } };
  const safe = preprocessBilingualForReview('```en\na\n```\n\n```zh\n甲\n```', { md: bad });
  assert.equal(thrown, 1);
  assert.equal(safe.markdown, '```en\na\n```\n\n```zh\n甲\n```');
  assert.equal(safe.detected, false);
});

test('预处理：多对中仅剥离独立安全子集，引用反绑的配对保守保留', () => {
  const src = '# 标题\n\n[ref]: https://example.com/a\n\n'
    + '```en\nSafe English body.\n```\n\n```zh\n安全中文正文。\n```\n\n'
    + '```en\nSee [Evidence][ref].\n```\n\n```zh\n见证据。\n```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, true);
  assert.equal(out.pairs, 2);
  assert.equal(out.strippedPairs, 1);
  assert.equal(out.preservedPairs, 1);
  assert.ok(out.markdown.includes('Safe English body.'));
  assert.ok(!out.markdown.includes('安全中文正文。'));
  assert.ok(out.markdown.includes('[Evidence][ref]'));
  assert.ok(out.markdown.includes('见证据。'));
});

test('预处理：表格内的行内链接绑定参与校验并可安全展开', () => {
  const src = '# 报告\n\n```en\n| Claim | Source |\n| --- | --- |\n| Fact | [Source](https://example.com/a) |\n```\n\n'
    + '```zh\n| 主张 | 来源 |\n| --- | --- |\n| 事实 | [来源](https://example.com/a) |\n```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, true);
  assert.ok(out.markdown.includes('[Source](https://example.com/a)'));
  assert.ok(!out.markdown.includes('主张'));
});

test('预处理：表格内未定义引用链接/图片不得反绑围栏外定义', () => {
  const src = '# 报告\n\n[ref]: https://example.com/outer\n\n'
    + '```en\n| Claim | Source |\n| --- | --- |\n| Fact | [Evidence][ref] |\n```\n\n'
    + '```zh\n| 主张 | 来源 |\n| --- | --- |\n| 事实 | 证据 |\n```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, false);
  assert.equal(out.markdown, src);
  const image = src.replace('[Evidence][ref]', '![Evidence][ref]');
  const imageOut = preprocessBilingualForReview(image);
  assert.equal(imageOut.stripped, false);
  assert.equal(imageOut.markdown, image);
});

test('预处理：英文围栏内引用定义不得覆盖围栏外定义', () => {
  const src = '# 报告\n\n[ref]: https://example.com/outer\n\n'
    + '```en\nSee [x][ref].\n\n[ref]: /english\n```\n\n```zh\n见 [x][ref]。\n```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, false);
  assert.equal(out.markdown, src);
});

test('预处理：英文内嵌闭合 Mermaid 保留且译文剥离', () => {
  const src = '# 报告\n\n```en\nFlow:\n\n~~~mermaid\ngraph LR\nA --> B\n~~~\n```\n\n'
    + '```zh\n流程：\n\n~~~mermaid\ngraph LR\nA --> B\n~~~\n```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, true);
  assert.ok(out.markdown.includes('Flow:'));
  assert.ok(out.markdown.includes('~~~mermaid'));
  assert.ok(!out.markdown.includes('流程：'));
});

test('预处理：跨替换边界合并有序列表的候选被拒绝', () => {
  const src = '# 报告\n\n```en\nEvidence.\n\n7. English fact\n```\n\n'
    + '```zh\n证据。\n\n7. 英文事实\n```\n\n42. 中文分析\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, false);
  assert.equal(out.markdown, src);
});

test('预处理：相邻有序列表不得因跨对合并而同时展开', () => {
  const src = '# 报告\n\n```en\n1. Alpha\n```\n\n```zh\n1. 甲\n```\n\n'
    + '```en\n7. Beta\n```\n\n```zh\n7. 乙\n```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.ok(out.strippedPairs <= 1, '相邻有序列表被合并为同一列表');
});

test('预处理：英文内未闭合 HTML 块（含缩进/闭合标签不匹配）拒绝展开', () => {
  for (const src of [
    '# 报告\n\n```en\nEvidence.\n\n  <!-- unclosed\n```\n\n```zh\n证据\n```\n\n## 后续中文分析\n',
    '# 报告\n\n```en\nEvidence.\n\n<pre>\nfoo\n</style>\n```\n\n```zh\n证据\n```\n\n## 后续中文分析\n',
  ]) {
    const out = preprocessBilingualForReview(src);
    assert.equal(out.detected, true);
    assert.equal(out.stripped, false, src);
    assert.equal(out.markdown, src);
  }
});

test('预处理：列表项在译文闭栏处结束时允许保持既有容器并剥离译文', () => {
  const src = '- 中文条目\n\n  ```en\n  English fact.\n  ```\n\n  ```zh\n  中文事实。\n  ```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, true);
  assert.equal(out.strippedPairs, 1);
  assert.ok(out.markdown.includes('- 中文条目'));
  assert.ok(out.markdown.includes('  English fact.'));
  assert.ok(!out.markdown.includes('中文事实。'));
  assert.doesNotMatch(out.markdown, /```zh/);
});

test('预处理：列表容器使用候选稿行号核对，在长列表和前置配对后仍可剥离', () => {
  const list = '- 中文条目\n\n  ```en\n  English fact.\n  ```\n\n  ```zh\n  列表内译文。\n  ```\n';
  const tail = Array.from({ length: 6 }, (_, i) => `- 后续条目 ${i + 1}\n`).join('');
  const leading = '```en\nTop-level fact.\n```\n\n```zh\n顶层译文。\n```\n\n'
    + '围栏外分析。\n\n';
  for (const [label, src, pairs] of [
    ['配对后还有多个列表项', list + tail, 1],
    ['列表前已有一对顶层围栏', leading + list, 2],
  ]) {
    const out = preprocessBilingualForReview(src);
    assert.equal(out.pairs, pairs, label);
    assert.equal(out.strippedPairs, pairs, label);
    assert.equal(out.preservedPairs, 0, label);
    assert.match(out.markdown, /(?:^|\n)- 中文条目\n\n  English fact\./, label);
    assert.doesNotMatch(out.markdown, /列表内译文|顶层译文|```(?:en|zh)/, label);
    if (pairs === 1) assert.ok(out.markdown.endsWith(tail), label);
    else assert.match(out.markdown, /Top-level fact\.\n+围栏外分析。/, label);
  }
});

test('预处理：多配对压力下保持线性校验并全部安全剥离', () => {
  const n = 10000;
  const parts = ['# 报告\n'];
  for (let i = 0; i < n; i += 1) {
    parts.push(`\`\`\`en\nFact ${i}.\n\`\`\`\n\n\`\`\`zh\n事实 ${i}。\n\`\`\`\n`);
  }
  const src = parts.join('');
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, true);
  assert.equal(out.pairs, n);
  assert.equal(out.strippedPairs, n);
  assert.equal(out.preservedPairs, 0);
  assert.doesNotMatch(out.markdown, /```zh/);
  assert.match(out.markdown, /Fact 0\./);
  assert.match(out.markdown, new RegExp(`Fact ${n - 1}\\.`));
});

test('预处理：重解析预算不足时整篇保守保留', () => {
  const src = '# 报告\n\n```en\nEnglish body.\n```\n\n```zh\n中文正文。\n```\n';
  const out = preprocessBilingualForReview(src, { maxFullReparses: 0 });
  assert.equal(out.detected, true);
  assert.equal(out.stripped, false);
  assert.equal(out.markdown, src);
});

test('预处理：大量未闭合脚注起始符按线性路径安全处理', () => {
  const filler = '[^'.repeat(50000);
  const src = '```en\n' + filler + '\n```\n\n```zh\n中文\n```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(typeof out.markdown, 'string');
  assert.equal(out.detected, true);
});
