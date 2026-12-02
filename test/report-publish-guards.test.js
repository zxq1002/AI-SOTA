import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';
import { analyzeFencePairs } from '../src/lib/report-format-check.js';
import { REPORT_FORMAT_SPEC_MARKDOWN, REPORT_FORMAT_SPEC_DIGEST, REPORT_FORMAT_MACHINE_RULES } from '../src/content/report-format-spec.js';

test('规约内嵌副本与 docs/report-bilingual-format.md 正文逐字一致（版本头各自独立）', () => {
  const doc = readFileSync(new URL('../docs/report-bilingual-format.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const docBody = doc.slice(doc.search(/^> 版本 /m));
  const embeddedBody = REPORT_FORMAT_SPEC_MARKDOWN.slice(REPORT_FORMAT_SPEC_MARKDOWN.search(/^报告正文支持/m));
  // docs 版本头之后与内嵌副本正文（跳过副本说明头）须完全一致；首尾空白不属内容
  assert.equal(embeddedBody.trim(), docBody.slice(docBody.indexOf('\n') + 1).trim());
  assert.ok(REPORT_FORMAT_SPEC_DIGEST.length === 64, 'digest 为 sha256 十六进制');
  assert.equal(REPORT_FORMAT_MACHINE_RULES.category, 'interpretation');
  assert.ok(REPORT_FORMAT_MACHINE_RULES.checklist.length >= 5, '机器可读自查清单存在');
});

test('围栏配对统计：成对交替、零围栏、隔断、单侧与降级形态', () => {
  const paired = '## A\n\n```en\nhello\n```\n\n```zh\n你好\n```\n\n```en\nworld\n```\n\n```zh\n世界\n```';
  assert.deepEqual(analyzeFencePairs(paired), { en_fences: 2, zh_fences: 2, pairs: 2, unpaired: 0, strictly_alternating: true });
  // 相邻（中间无空行）同样配对
  const adjacent = '```en\na\n```\n```zh\n甲\n```';
  assert.deepEqual(analyzeFencePairs(adjacent).pairs, 1);
  // 零围栏（非双语解读）：非阻断统计让 Agent 立即发现
  assert.deepEqual(analyzeFencePairs('# 无围栏\n\n普通正文'), { en_fences: 0, zh_fences: 0, pairs: 0, unpaired: 0, strictly_alternating: false });
  // zh 在前 / 顺序颠倒：不配对
  const reversed = '```zh\n甲\n```\n\n```en\na\n```';
  const r = analyzeFencePairs(reversed);
  assert.equal(r.pairs, 0);
  assert.equal(r.unpaired, 2);
  // en 与 zh 之间隔了正文行：不配对（渲染器同样不认）
  const separated = '```en\na\n```\n\n隔断正文\n\n```zh\n甲\n```';
  assert.equal(analyzeFencePairs(separated).pairs, 0);
  // 只有 en：单侧未配对
  const onlyEn = '```en\na\n```\n\n```en\nb\n```';
  const oe = analyzeFencePairs(onlyEn);
  assert.deepEqual([oe.en_fences, oe.zh_fences, oe.pairs, oe.unpaired], [2, 0, 0, 2]);
  // 混合其他围栏语言不影响 en/zh 统计
  const mixed = '```en\na\n```\n\n```zh\n甲\n```\n\n```js\nconst x = 1;\n```';
  assert.deepEqual(analyzeFencePairs(mixed), { en_fences: 1, zh_fences: 1, pairs: 1, unpaired: 0, strictly_alternating: true });
  // 缩进围栏（列表内）也计入
  const indented = '- 项\n\n  ```en\n  a\n  ```\n\n  ```zh\n  甲\n  ```';
  assert.equal(analyzeFencePairs(indented).pairs, 1);
});

test('围栏配对统计：严格 3 反引号单语言词口径与既有渲染差异固定', () => {
  for (const doc of [
    '> ```en\n> a\n> ```\n>\n> ```zh\n> 甲\n> ```',
    '10. 項\n\n    ```en\n    a\n    ```\n\n    ```zh\n    甲\n    ```',
    '- ```en\n- ```zh',
    '````en\na\n````\n\n````zh\n甲\n````',
    '~~~en\na\n~~~\n\n~~~zh\n甲\n~~~',
    '```en title\na\n```\n\n```zh title\n甲\n```',
  ]) {
    const r = analyzeFencePairs(doc);
    assert.equal(r.pairs, 0, doc);
    assert.equal(r.en_fences + r.zh_fences, 0, doc);
  }
  const unclosed = analyzeFencePairs('```en\na\n');
  assert.deepEqual([unclosed.en_fences, unclosed.zh_fences, unclosed.pairs, unclosed.unpaired], [1, 0, 0, 1]);
  const type7 = analyzeFencePairs('<custom>\n```en\na\n```\n\n```zh\n甲\n```');
  assert.equal(type7.pairs, 0);
  const invalid = analyzeFencePairs('---js\nfoo\n---\n\n```en\na\n```\n\n```zh\n甲\n```');
  assert.equal(typeof invalid.pairs, 'number');
});

test('MCP 待审草稿：同客户端同内容查重返回原稿，不同内容新建；mcp 元数据拒绝非 MCP 通道', () => {
  const db = openDb(':memory:');
  const store = createStore(db);
  const make = (content, extra = {}) => store.createDraft({
    sourceName: 'report.md', raw: content, origin: 'mcp', actor: 'client-a',
    overrides: { title: 'T', category: 'interpretation' },
    mcp: { clientId: 'client-a', reason: 'needs-review' }, ...extra,
  });
  const first = make('# 双语\n\n```en\na\n```\n\n```zh\n甲\n```');
  assert.equal(first.duplicate, undefined);
  assert.equal(first.meta.mcpClientId, 'client-a');
  assert.equal(first.meta.mcpReason, 'needs-review');
  // 相同内容重试 → 同一草稿，幂等回执
  const retry = make('# 双语\n\n```en\na\n```\n\n```zh\n甲\n```');
  assert.equal(retry.duplicate, true);
  assert.equal(retry.id, first.id);
  assert.equal(retry.mcp_reason, 'needs-review');
  // 内容不同 → 新草稿
  const second = make('# 另一篇\n\n```en\nb\n```\n\n```zh\n乙\n```');
  assert.equal(second.duplicate, undefined);
  assert.notEqual(second.id, first.id);
  // 其他客户端同内容 → 各自建稿（不跨客户端去重）
  const other = store.createDraft({
    sourceName: 'report.md', raw: '# 双语\n\n```en\na\n```\n\n```zh\n甲\n```', origin: 'mcp', actor: 'client-b',
    overrides: { title: 'T', category: 'interpretation' }, mcp: { clientId: 'client-b' },
  });
  assert.equal(other.duplicate, undefined);
  // 非 MCP 通道不得携带 mcp 元数据
  assert.throws(() => store.createDraft({
    sourceName: 'x.md', raw: '# 普通', origin: 'web', actor: 'admin',
    overrides: { title: 'T' }, mcp: { clientId: 'client-a' },
  }), /mcp 元数据仅随 MCP 通道草稿保存/);
  db.close();
});

test('MCP 待审草稿终态：发布、未上架提交与丢弃分别留痕，draft_id 可查归属', () => {
  const db = openDb(':memory:');
  const store = createStore(db);
  const draft = store.createDraft({
    sourceName: 'a.md', raw: '# 终稿\n\n```en\na\n```\n\n```zh\n甲\n```', origin: 'mcp', actor: 'client-a',
    overrides: { title: '终稿', category: 'interpretation' }, mcp: { clientId: 'client-a', reason: 'needs-review' },
  });
  const res = store.commitDraft(draft.id, { publish: true }, 'admin');
  assert.equal(res.report.status, 'published');
  // drafts 行已删，终态表补上归属
  assert.ok(!store.getDraft(draft.id), '草稿行已删除');
  const outcome = store.reportMcpDraftOutcome(draft.id);
  assert.equal(outcome.state, 'published');
  assert.equal(outcome.report_id, res.report.id);
  assert.equal(outcome.slug, res.report.slug);
  assert.equal(outcome.client, 'client-a');
  // 未上架提交（publish: false）→ unpublished，仍附报告归属
  const draftUnpub = store.createDraft({
    sourceName: 'b.md', raw: '# 未上架\n\n```en\nb\n```\n\n```zh\n乙\n```', origin: 'mcp', actor: 'client-a',
    overrides: { title: '未上架', category: 'interpretation' }, mcp: { clientId: 'client-a' },
  });
  const unpub = store.commitDraft(draftUnpub.id, { publish: false }, 'admin');
  assert.notEqual(unpub.report.status, 'published');
  const outcomeUnpub = store.reportMcpDraftOutcome(draftUnpub.id);
  assert.equal(outcomeUnpub.state, 'unpublished');
  assert.equal(outcomeUnpub.report_id, unpub.report.id);
  // 暂存提交（stage: true，仅已有报告可暂存）→ unpublished
  const stagedDraft = store.createDraft({
    sourceName: 'c.md', raw: '# 暂存版\n\n```en\nc\n```\n\n```zh\n丙\n```', origin: 'mcp', actor: 'client-a',
    overrides: { target: String(unpub.report.id) }, mcp: { clientId: 'client-a' },
  });
  store.commitDraft(stagedDraft.id, { stage: true }, 'admin');
  assert.equal(store.reportMcpDraftOutcome(stagedDraft.id).state, 'unpublished');
  // 已上架报告提交 publish: false 的新版本：状态保持已上架 → published
  const publishedTarget = store.createDraft({
    sourceName: 'a.md', raw: '# 终稿2\n\n```en\nd\n```\n\n```zh\n丁\n```', origin: 'mcp', actor: 'client-a',
    overrides: { target: String(res.report.id) }, mcp: { clientId: 'client-a' },
  });
  store.commitDraft(publishedTarget.id, { publish: false }, 'admin');
  assert.equal(store.reportMcpDraftOutcome(publishedTarget.id).state, 'published');
  // 丢弃路径
  const draft2 = store.createDraft({
    sourceName: 'e.md', raw: '# 待丢弃\n\n```en\ne\n```\n\n```zh\n戊\n```', origin: 'mcp', actor: 'client-a',
    overrides: { title: '待丢弃', category: 'interpretation' }, mcp: { clientId: 'client-a' },
  });
  store.deleteDraft(draft2.id, 'admin');
  const outcome2 = store.reportMcpDraftOutcome(draft2.id);
  assert.equal(outcome2.state, 'discarded');
  assert.equal(outcome2.report_id, null);
  assert.match(outcome2.at, /^\d{4}-\d{2}-\d{2}T/, 'at 为 ISO 文本，与 drafts/reports 时间列一致');
  // 非 MCP 草稿不留终态
  const plain = store.createDraft({ sourceName: 'web.md', raw: '# 普通待审稿', origin: 'web', actor: 'admin', overrides: { title: 'W' } });
  store.deleteDraft(plain.id, 'admin');
  assert.equal(store.reportMcpDraftOutcome(plain.id), null);
  db.close();
});

test('「MCP 发布自动上架」开关：默认开、可切换并审计', () => {
  const db = openDb(':memory:');
  const store = createStore(db);
  assert.equal(store.reportMcpAutoPublish(), true, '默认开');
  assert.equal(store.setReportMcpAutoPublish(false, 'admin'), false);
  assert.equal(store.reportMcpAutoPublish(), false);
  assert.equal(store.setReportMcpAutoPublish(true, 'admin'), true);
  assert.equal(db.get("SELECT detail FROM audit WHERE action='report.mcp.auto_publish' ORDER BY rowid DESC LIMIT 1").detail.includes('"enabled":true'), true);
  db.close();
});
