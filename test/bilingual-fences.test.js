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

test('预处理：存在无法安全展开的配对时保留整篇，但不影响其他独立配对判定', () => {
  const src = '# 标题\n\n[ref]: https://example.com/a\n\n```en\nSee [Evidence][ref].\n```\n\n```zh\n见证据。\n```\n';
  const out = preprocessBilingualForReview(src);
  assert.equal(out.detected, true);
  assert.equal(out.stripped, false);
  assert.equal(out.strippedPairs, 0);
  assert.equal(out.preservedPairs, 1);
});
