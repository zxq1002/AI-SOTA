// 简报条目只读派生：按来源规则从目录抽取条目、回退、来源链接、列表卡片与议题入口
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderMarkdown } from '../src/lib/markdown.js';
import { extractItems, readItems, checkItems, itemCheckSummary, ITEM_FORMATS, itemSource, cleanItemTitle, itemHref, topicDraft, TOPIC_ITEM_ID_MAX } from '../src/lib/briefing-items.js';
import { BRIEFING_PROMPT_TEMPLATE, BRIEFING_FORMAT_EXAMPLE, BRIEFING_FORMAT_KEY } from '../src/content/briefing-format.js';
import { briefingsPage, briefingPage, withTopicLinks } from '../src/views/briefings.js';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { createStore } from '../src/services/store.js';
import { createBriefingStore } from '../src/services/briefings.js';

const version = (markdown, extra = {}) => { const r = renderMarkdown(markdown, { removeImages: true }); return { html: r.html, toc: r.toc, ...extra }; };

// 二级标题条目，条目内有三级分析小标题，另有补遗与篇级章节
const LEVEL2 = `# 示例晨报｜2026 年 1 月 2 日

## 今日综述

篇级综述。

## 1. 示例平台发布依赖锁定能力：构建可复现（P1 值得阅读）

### 新在哪里

条目一说明。

### 1. 读什么、验证什么

**一手来源：** [示例变更说明](https://example.com/changelog/a?x=1&y=2)；[第二个链接](https://example.com/b)

## 2. 示例集群调度诊断实践（P0 必读）

**原文：** [示例博客](https://example.org/blog/kueue)

## 补遗｜示例网关授权绕过研究

**一手研究：** [研究报告](https://research.example.net/report)

## 今日研究建议

篇级建议，**原文：** [不属于任何条目](https://example.com/none)
`;

// 三级标题条目，标题末尾带限定语与来源括号
const LEVEL3 = `## 本期概览

### 1. Example scheduler release（窗口边缘补录）（Example Blog · 2026-01-02 08:00 · 厂商自述）

- **原文链接**：[https://example.com/release](https://example.com/release)

### 2. 示例推理服务降本实践（Example News · 2026-01-02（页面未标时刻） · 媒体报道（作者 Alice））

- **值得深读**：没有原文标签时不取任何外链 [其他链接](https://example.com/other)

### 后续关注

- 篇级内容
`;

test('旧 ChatGPT 二级标题写法：选用标准格式时兼容读取编号条目与补遗，忽略篇级章节和条目内带编号的分析小标题', () => {
  const v = version(LEVEL2);
  const read = readItems(v, 'standard_v1');
  assert.equal(read.legacy, true);
  assert.equal(read.format, 'chatgpt_legacy');
  assert.match(read.check.reason, /使用了 ##，条目应使用 ###/, '严格检查仍按标准格式报告不符');
  assert.equal(readItems(v, 'none').items, null, '来源设为不识别时不做兼容读取');
  const items = extractItems(v, 'standard_v1');
  assert.deepEqual(items.map((it) => [it.number, it.supplement, it.title, it.rating]), [
    [1, false, '示例平台发布依赖锁定能力：构建可复现', 'P1 值得阅读'],
    [2, false, '示例集群调度诊断实践', 'P0 必读'],
    [null, true, '示例网关授权绕过研究', ''],
  ]);
  for (const it of items) assert.ok(v.html.includes(`id="${it.id}"`), '每个条目都能定位到正文标题');
  assert.equal(itemSource(v, 'chatgpt_legacy', items[0].id), 'https://example.com/changelog/a?x=1&y=2', '取标签后的第一个链接并还原实体');
  assert.equal(itemSource(v, 'chatgpt_legacy', items[1].id), 'https://example.org/blog/kueue');
  assert.equal(itemSource(v, 'chatgpt_legacy', items[2].id), 'https://research.example.net/report', '补遗的“一手研究”标签');
});

test('三级标题条目：只去掉末尾来源括号，保留前面的限定语，来源中的限定语另行展示', () => {
  const v = version(LEVEL3);
  const items = extractItems(v, 'standard_v1');
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'Example scheduler release（窗口边缘补录）');
  assert.deepEqual(items[0].qualifiers, ['厂商自述'], '已保留在标题中的限定语不重复');
  assert.equal(items[1].title, '示例推理服务降本实践');
  assert.match(items[1].meta, /媒体报道（作者 Alice）$/, '嵌套括号整组识别');
  assert.equal(itemSource(v, 'standard_v1', items[0].id), 'https://example.com/release');
  assert.equal(itemSource(v, 'standard_v1', items[1].id), '', '没有标签时不默认取第一个外链');
  assert.deepEqual(extractItems(v, 'standard_v1').map((it) => it.title), items.map((it) => it.title), '同规则的来源结果一致');
});

// Muse 简报的实际结构（取自 2026-10-23 期并缩写）：导语段落、三级标题条目、加粗段落的篇级章节与编号列表
const MUSE = `2026-10-23 每日技术资讯精选 · 本期 3 条。

### 1. LiteLLM 1.107.0 供应链投毒：凭证窃取器随官方发布渠道下发（窗口边缘补录）（Datadog Security Labs · 2026-10-21 · 独立研究）（P0 必读）

- **新变化/核心观点**：说明。
- **原文链接**：https://securitylabs.datadoghq.com/articles/litellm-compromised-pypi-docker/

### 2. 用 OpenTelemetry Collector 过滤与裁剪 AI Agent 遥测（CNCF 博客，作者 Adnan Rahic · 2026-10-22 · 社区文章）（P1 值得阅读）

- **原文链接**：https://www.cncf.io/blog/2026/10/22/filtering-and-reducing-ai-agent-telemetry-with-the-opentelemetry-collector/

### 3. RCSD：以强化学习与持续学习优化领域自适应推测解码（arXiv · 2026-10-22（公告批次；提交 2026-10-21） · 学术论文）（P2 可选）

- **原文链接**：https://arxiv.org/abs/2610.29527

**后续关注**
- 篇级内容

**已查信源**
1. 平台与容器项目官方渠道：本轮无新发布
`;

test('Muse 简报按三级标题识别条目，原文链接取“原文链接”标签后的裸链接', () => {
  const v = version(MUSE);
  const items = extractItems(v, 'standard_v1');
  assert.equal(items.length, 3);
  assert.equal(items[0].title, 'LiteLLM 1.107.0 供应链投毒：凭证窃取器随官方发布渠道下发（窗口边缘补录）');
  assert.equal(items[0].meta, 'Datadog Security Labs · 2026-10-21 · 独立研究');
  assert.equal(items[0].rating, 'P0 必读');
  assert.equal(items[1].meta, 'CNCF 博客，作者 Adnan Rahic · 2026-10-22 · 社区文章', '作者写在来源名后可识别');
  assert.match(items[2].title, /（arXiv · 2026-10-22（公告批次；提交 2026-10-21） · 学术论文）$/, '日期附注不是固定时间说明时整组留在标题中');
  assert.equal(itemSource(v, 'standard_v1', items[0].id), 'https://securitylabs.datadoghq.com/articles/litellm-compromised-pypi-docker/');
  assert.equal(itemSource(v, 'standard_v1', items[2].id), 'https://arxiv.org/abs/2610.29527');
});

test('识别不确定时整篇回退：未知来源、层级不符、编号不连续、目录与正文不一致', () => {
  assert.equal(extractItems(version(LEVEL3), 'unknown'), null, '未知格式');
  assert.equal(checkItems(version(LEVEL3), 'chatgpt_legacy').items, null, '条目级别与规则不符时没有可用条目');
  assert.equal(readItems(version(LEVEL3), 'standard_v1').legacy, false, '两种写法互斥：标准写法不会落到旧写法');
  assert.equal(checkItems(version(LEVEL2), 'standard_v1').items, null, '比规则更高级别出现编号标题');
  assert.equal(extractItems(version('### 1. 甲\n\n### 3. 乙\n'), 'standard_v1'), null, '编号不连续');
  assert.equal(extractItems(version('### 1. 甲\n\n### 1. 新在哪里\n\n### 2. 乙\n'), 'standard_v1'), null, '同级带编号的分析小标题打断序列');
  assert.equal(extractItems(version('### 后续关注\n\n正文'), 'standard_v1'), null, '没有编号条目');
  // 多个一级标题时目录只含一、二级，三级条目不在目录中，toc.level 为 2 的实际是正文二级标题
  const multiH1 = version('# 上篇\n\n## 1. 甲\n\n# 下篇\n\n### 1. 乙\n');
  assert.ok(multiH1.toc.some((h) => h.level === 2), '存在相对层级为 2 的目录项');
  assert.equal(checkItems(multiH1, 'standard_v1').items, null, '不按 toc.level 识别三级标题');
  const v = version(LEVEL3);
  assert.equal(extractItems({ ...v, toc: [...v.toc, { level: 2, id: 'missing', text: '3. 不存在' }] }, 'standard_v1'), null, '目录项在正文中找不到');
  assert.equal(extractItems({ toc: v.toc }, 'standard_v1'), null, '缺少正文');
});

test('显示标题清理：评级与来源括号另存，限定语与非来源括号保留', () => {
  assert.deepEqual(cleanItemTitle('标题（P1 值得阅读）'), { title: '标题', rating: 'P1 值得阅读', meta: '', source: '', qualifiers: [] });
  assert.equal(cleanItemTitle('标题（推断）').title, '标题（推断）');
  assert.equal(cleanItemTitle('标题（Example · 2026-01-02）（P1 值得阅读）').title, '标题', '来源与评级可同时去掉');
  assert.deepEqual(cleanItemTitle('标题（Example · 2026-01-02 · 推断）').qualifiers, ['推断']);
  assert.equal(cleanItemTitle('（仅括号）').title, '（仅括号）', '整个标题都是括号时不清理');
});

test('条目链接带 i 参数并以锚点定位，中文锚点编码', () => {
  assert.equal(itemHref('简报 1', '1-示例'), `/briefings/${encodeURIComponent('简报 1')}?i=${encodeURIComponent('1-示例')}#${encodeURIComponent('1-示例')}`);
  assert.equal(itemHref('s', 'a', { param: false }), '/briefings/s#a');
});

const feed = { id: 'feed-x', channel_key: 'claude', channel_name: 'Claude', name: '示例晚报', item_format: 'standard_v1' };
const card = (markdown, extra = {}) => {
  const v = { id: 'v1', seq: 1, title: '示例晚报｜2026-01-02', summary: '一段比较长的摘要', tags: ['AI'], sources: [], ...version(markdown) };
  return { id: 'b1', slug: 'brief-x', feed_id: feed.id, feed, brief_date: '2026-01-02', status: 'published', publication_method: 'auto', current_version_id: v.id, current_version: v, ...v, ...extra };
};

test('列表卡片：以条目标题为主体，系列与日期降为元信息，限定语随标题展示；识别失败回退原卡片', () => {
  const page = String(briefingsPage({ list: { items: [card(LEVEL3)], page: 1, total: 1, limit: 20 }, feeds: [feed] }));
  assert.match(page, /<li class="briefing-card has-items">/);
  assert.match(page, /<h2 class="briefing-card-series"><a href="\/briefings\/brief-x">示例晚报<\/a><span class="briefing-item-count">2 条<\/span><\/h2>/);
  assert.ok(!page.includes('<h2><a href="/briefings/brief-x">示例晚报｜2026-01-02</a></h2>'), '不再以“系列｜日期”作为主标题');
  assert.match(page, /href="\/briefings\/brief-x\?i=1-[^"#]+#1-[^"]+" title="Example scheduler release（窗口边缘补录）（Example Blog · 2026-01-02 08:00 · 厂商自述）">Example scheduler release（窗口边缘补录）<\/a><span class="briefing-item-source">Example Blog<\/span><span class="briefing-item-flag">厂商自述<\/span>/, '悬停显示完整原标题，来源名单独展示');
  assert.match(page, /<p class="briefing-card-summary">一段比较长的摘要<\/p>/);
  assert.match(page, /<span>AI 生成<\/span>/, '卡片保留 AI 生成标识');
  const fallback = String(briefingsPage({ list: { items: [card('普通正文，没有编号条目。')], page: 1, total: 1, limit: 20 }, feeds: [feed] }));
  assert.match(fallback, /<li class="briefing-card"><div class="briefing-meta">/);
  assert.match(fallback, /<h2><a href="\/briefings\/brief-x">示例晚报｜2026-01-02<\/a><\/h2>/);
  assert.ok(!fallback.includes('briefing-items'));
});

test('列表卡片最多展示 5 条，其余提示查看全文', () => {
  const md = Array.from({ length: 7 }, (_, i) => `### ${i + 1}. 条目${i + 1}（Example · 2026-01-02）\n\n正文`).join('\n\n');
  const page = String(briefingsPage({ list: { items: [card(md)], page: 1, total: 1, limit: 20 }, feeds: [feed] }));
  const list = page.match(/<ol class="briefing-items">([\s\S]*?)<\/ol>/)[1];
  assert.equal((list.match(/\?i=/g) || []).length, 5);
  assert.match(list, /另有 2 条，查看全文/);
  assert.match(page, /7 条/);
});

test('详情页：议题开放时在每个条目标题后插入“就此条发起议题”，否则不插入', () => {
  const b = card(LEVEL3);
  const open = String(briefingPage({ briefing: b, topicsOpen: true }));
  const links = [...open.matchAll(/<p class="briefing-item-topic"><a href="([^"]+)">就此条发起议题<\/a><\/p>/g)].map((m) => m[1]);
  assert.equal(links.length, 2);
  const first = new URLSearchParams(links[0].replace(/&amp;/g, '&').split('?')[1]);
  assert.equal(first.get('briefing'), 'brief-x');
  assert.equal(first.get('item'), extractItems(b.current_version, 'standard_v1')[0].id);
  assert.match(open, /<\/h3><p class="briefing-item-topic">/, '入口紧跟条目标题');
  assert.ok(!String(briefingPage({ briefing: b })).includes('briefing-item-topic'), '议题未开放时不显示入口');
  assert.equal(withTopicLinks('<p>x</p>', [{ id: 'none' }], 's'), '<p>x</p>', '找不到标题时原样返回');
});

test('翻译解读入口：与原文链接之间有文本分隔，参数正确且既有隐藏逻辑不变', () => {
  const b = card(LEVEL3);
  const [item] = extractItems(b.current_version, 'standard_v1');
  const opened = { format: 'standard_v1', interpretation: true };
  const rendered = String(withTopicLinks(b.current_version.html, [item], b.slug, opened));
  const match = rendered.match(/<a[^>]+href="https:\/\/example\.com\/release"[^>]*>[^<]*<\/a> · <a class="briefing-item-interpret" href="([^"]+)">点此发起翻译解读<\/a>/);
  assert.ok(match, '两个链接之间应有“ · ”文本分隔，且分隔符不属于任一链接文本');
  const href = new URL(match[1].replace(/&amp;/g, '&'), 'https://site.test');
  assert.equal(href.pathname, '/topics/new');
  assert.equal(href.searchParams.get('kind'), 'interpretation');
  assert.equal(href.searchParams.get('briefing'), b.slug);
  assert.equal(href.searchParams.get('item'), item.id);

  const noSource = card('### 1. 无来源条目（Example · 2026-01-02）\n\n正文。\n');
  const [noSourceItem] = extractItems(noSource.current_version, 'standard_v1');
  assert.ok(!String(withTopicLinks(noSource.current_version.html, [noSourceItem], noSource.slug, opened)).includes('briefing-item-interpret'), '无原文链接时不显示入口');
  const insecure = card('### 1. 非 HTTPS 条目（Example · 2026-01-02）\n\n- **原文链接**：[a](http://example.com/a)\n');
  const [insecureItem] = extractItems(insecure.current_version, 'standard_v1');
  assert.ok(!String(withTopicLinks(insecure.current_version.html, [insecureItem], insecure.slug, opened)).includes('briefing-item-interpret'), '非公开 HTTPS 时不显示入口');
  assert.ok(!String(withTopicLinks(b.current_version.html, [item], b.slug, { format: 'standard_v1' })).includes('briefing-item-interpret'), '关闭议题入口时不显示入口');
});

test('议题草稿：标题取条目标题并截断，说明附系列、简报链接与原文链接；找不到条目返回空', () => {
  const b = card(LEVEL3);
  const [first, second] = extractItems(b.current_version, 'standard_v1');
  const draft = topicDraft(b, first.id, { origin: 'https://site.test', titleMax: 80, bodyMax: 1000 });
  assert.equal(draft.title, 'Example scheduler release（窗口边缘补录）');
  assert.match(draft.body, /^资讯来源：Claude · 示例晚报 · 2026-01-02\n/);
  assert.match(draft.body, /条目：Example scheduler release（窗口边缘补录）（厂商自述）\n/);
  assert.ok(draft.body.includes(`简报链接：https://site.test/briefings/brief-x#${first.id}\n`));
  assert.match(draft.body, /原文链接：https:\/\/example.com\/release\n/);
  assert.ok(!topicDraft(b, second.id, { origin: 'https://site.test' }).body.includes('原文链接'), '无明确来源不预填');
  const short = topicDraft(b, first.id, { titleMax: 10 });
  assert.equal([...short.title].length, 10);
  assert.ok(short.title.endsWith('…'));
  assert.equal(topicDraft(b, 'not-an-item', {}), null);
  assert.equal(topicDraft({ ...b, feed: { ...feed, item_format: 'none' } }, first.id, {}), null);
});

// 建应用并经推送接口上架一篇三级标题条目的简报（固定时钟，落在接收业务日窗口内）
async function publishedApp(t, { mailer = { send: async () => {} }, markdown = LEVEL3 } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'briefing-items-'));
  const db = openDb(':memory:');
  const config = { siteTitle: '测试站点', siteTagline: '测试', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'pass-for-test-1',
    sessionSecret: 'secret', secureCookies: false, maxUploadMB: 5, draftTtlDays: 14, workerToken: 'worker-token-test',
    dbPath: ':memory:', backupDir: join(tmp, 'backups'), dataDir: tmp, localConfigPath: join(tmp, 'none.json') };
  const app = buildApp({ config, db, mailer });
  await app.ready();
  t.after(() => app.close());
  const briefings = createBriefingStore(db, { store: createStore(db), publicUrl: config.publicUrl, clock: () => new Date('2026-01-02T03:00:00Z') });
  const f = briefings.createFeed({ channel_key: 'claude', name: '示例晚报', publish_policy: 'auto_first' }, 'admin');
  const token = briefings.createToken({ name: '推送', channel_key: 'claude', feed_ids: [f.id], scopes: ['briefings:submit'], transports: ['http'] }, 'admin');
  const result = await briefings.submit({ feed_id: f.id, brief_date: '2026-01-02', title: '示例晚报｜2026-01-02', generated_at: '2026-01-02T09:00:00+08:00', markdown },
    briefings.authenticate(token.token, 'http'), { transport: 'http' });
  const b = briefings.get(result.briefing_id);
  assert.equal(b.status, 'published');
  return { app, briefings, b, host: { host: 'reports.test' } };
}

test('端到端：列表展示条目，详情页条目入口预填议题表单，未上架或无效条目不预填', async (t) => {
  const { app, briefings, b, host } = await publishedApp(t);
  const list = await app.inject({ url: '/briefings', headers: host });
  assert.match(list.body, /class="briefing-card has-items"/);
  const item = extractItems(b.current_version, 'standard_v1')[0];
  assert.ok(list.body.includes(itemHref(b.slug, item.id).replace(/&/g, '&amp;')));

  const detail = await app.inject({ url: itemHref(b.slug, item.id).split('#')[0], headers: host });
  assert.equal(detail.statusCode, 200, '带 i 参数的详情页正常返回');
  const href = detail.body.match(/<p class="briefing-item-topic"><a href="([^"]+)">/)[1].replace(/&amp;/g, '&');

  const form = await app.inject({ url: href, headers: host });
  assert.equal(form.statusCode, 200);
  assert.match(form.body, /已从科技资讯预填条目标题、简报链接与原文链接/);
  assert.match(form.body, /name="title" required maxlength="80" value="Example scheduler release（窗口边缘补录）"/);
  assert.ok(form.body.includes(`简报链接：https://reports.test/briefings/${b.slug}#${item.id}`));
  assert.ok(form.body.includes('原文链接：https://example.com/release'));

  const bad = await app.inject({ url: `/topics/new?${new URLSearchParams({ briefing: b.slug, item: 'not-an-item' })}`, headers: host });
  assert.ok(!bad.body.includes('已从科技资讯预填'));
  assert.match(bad.body, /name="title" required maxlength="80" value=""/);
  const cas = { pending_revision: b.pending_revision, current_version_id: b.current_version_id, metadata_revision: b.metadata_revision };
  briefings.unpublish(b.id, cas, 'admin');
  const hidden = await app.inject({ url: href, headers: host });
  assert.ok(!hidden.body.includes('已从科技资讯预填'), '下架后不再预填');
});

test('议题发信未配置时详情页不显示发起入口', async (t) => {
  const { app, b, host } = await publishedApp(t, { mailer: null });
  const detail = await app.inject({ url: `/briefings/${b.slug}`, headers: host });
  assert.equal(detail.statusCode, 200);
  assert.ok(!detail.body.includes('briefing-item-topic'));
});

test('标题清理：无法确认的括号整组保留，评级夹带限定语时不按评级去掉', () => {
  for (const title of ['某平台正式发布（仅限预览 · 尚未验证）', '推理性能提升（P1 值得阅读 · 厂商自述）', '某服务上线（InfoQ · 2026-01-02 · 仅限预览）', '某模型发布（Example · 待确认）']) {
    const r = cleanItemTitle(title);
    assert.equal(r.title, title, title);
    assert.equal(r.rating, '');
  }
  assert.deepEqual(cleanItemTitle('某服务上线（Example · 2026-01-02 08:00 · 来源类型：媒体报道/社区文章（作者 A） · 作者 B · 推断）'),
    { title: '某服务上线', rating: '', meta: 'Example · 2026-01-02 08:00 · 来源类型：媒体报道/社区文章（作者 A） · 作者 B · 推断', source: 'Example', qualifiers: ['推断'] }, '已知来源类型、作者与限定语');
  assert.equal(cleanItemTitle('某服务上线（2026-01-02）').title, '某服务上线', '只有日期的括号');
  assert.equal(cleanItemTitle('某服务上线（P2 可选）').rating, 'P2 可选');
});

test('议题说明：链接整行保留或整行替换为提示，超长时先压缩系列与条目文字', () => {
  const b = card(LEVEL3);
  const [first] = extractItems(b.current_version, 'standard_v1');
  const longSeries = { ...b, feed: { ...feed, name: '长'.repeat(600) } };
  const d = topicDraft(longSeries, first.id, { origin: 'https://site.test', bodyMax: 300 });
  assert.ok([...d.body].length <= 300);
  assert.ok(d.body.includes(`简报链接：https://site.test/briefings/brief-x#${first.id}\n`), '简报链接完整');
  assert.ok(d.body.includes('原文链接：https://example.com/release\n'), '原文链接完整');
  assert.match(d.body, /资讯来源：Claude · 长+…\n条目：Example/, '系列文字被压缩');
  const tight = topicDraft(b, first.id, { origin: 'https://site.test', bodyMax: 120 });
  assert.ok([...tight.body].length <= 120);
  assert.ok(!/https:\/\/\S*…/.test(tight.body), '不出现半截地址');
  assert.match(tight.body, /原文链接：地址过长未预填/);
  const tiny = topicDraft(b, first.id, { origin: 'https://site.test', bodyMax: 60 });
  assert.ok([...tiny.body].length <= 60);
  assert.ok(!tiny.body.includes('https://'), '放不下时两条链接都以提示代替');
});

test('端到端：括号限定语保留在列表与议题草稿中', async (t) => {
  const md = '### 1. 某平台正式发布（仅限预览 · 尚未验证）\n\n- **原文链接**：[a](https://example.com/a)\n\n### 2. 推理性能提升（P1 值得阅读 · 厂商自述）\n\n正文\n';
  const { app, b, host } = await publishedApp(t, { markdown: md });
  const list = await app.inject({ url: '/briefings', headers: host });
  assert.ok(list.body.includes('>某平台正式发布（仅限预览 · 尚未验证）</a>'));
  assert.ok(list.body.includes('>推理性能提升（P1 值得阅读 · 厂商自述）</a>'));
  const items = extractItems(b.current_version, 'standard_v1');
  const form = await app.inject({ url: `/topics/new?${new URLSearchParams({ briefing: b.slug, item: items[1].id })}`, headers: host });
  assert.match(form.body, /value="推理性能提升（P1 值得阅读 · 厂商自述）"/);
});

test('端到端：超过 256 字符的条目锚点仍生成入口并能预填', async (t) => {
  const title = `1. ${'A very long English headline about Kubernetes control planes and scaling limits '.repeat(3)}（Example News · 2026-01-02 08:00 · 媒体报道（作者 Someone））`;
  const { app, b, host } = await publishedApp(t, { markdown: `### ${title}\n\n- **原文链接**：[a](https://example.com/a)\n` });
  const [item] = extractItems(b.current_version, 'standard_v1');
  assert.ok(item.id.length > 256 && item.id.length <= TOPIC_ITEM_ID_MAX, `锚点长度 ${item.id.length}`);
  const detail = await app.inject({ url: `/briefings/${b.slug}`, headers: host });
  const href = detail.body.match(/<p class="briefing-item-topic"><a href="([^"]+)">/)[1].replace(/&amp;/g, '&');
  const form = await app.inject({ url: href, headers: host });
  assert.match(form.body, /已从科技资讯预填/);
  assert.ok(form.body.includes(`#${item.id}`));
  const tooLong = withTopicLinks(b.current_version.html, [{ ...item, id: 'x'.repeat(TOPIC_ITEM_ID_MAX + 1) }], b.slug);
  assert.ok(!tooLong.includes('briefing-item-topic'), '超出路由上限的锚点不生成入口');
});

test('端到端：原文链接过长时整行省略并提示，不预填半截地址', async (t) => {
  const url = `https://example.com/report?sig=${'a'.repeat(1100)}`;
  const { app, b, host } = await publishedApp(t, { markdown: `### 1. 示例条目（Example · 2026-01-02）\n\n- **原文链接**：[a](${url})\n` });
  const [item] = extractItems(b.current_version, 'standard_v1');
  assert.equal(itemSource(b.current_version, 'standard_v1', item.id), url);
  const form = await app.inject({ url: `/topics/new?${new URLSearchParams({ briefing: b.slug, item: item.id })}`, headers: host });
  const body = form.body.match(/<textarea id="t-body"[^>]*>([\s\S]*?)<\/textarea>/)[1];
  assert.ok([...body].length <= 1000);
  assert.ok(!body.includes('sig=aaa'), '不出现截断的原文地址');
  assert.match(body, /原文链接：地址过长未预填，请在简报中查看/);
  assert.ok(body.includes(`简报链接：https://reports.test/briefings/${b.slug}#${item.id}`), '简报链接完整保留');
});

// 复审：来源括号内的类型附注、日期尾部、作者尾部中的限定语
const NESTED_LIMITS = [
  '某平台发布（InfoQ · 2026-01-02 · 官方发布（仅限预览，尚未验证））',
  '某平台发布（InfoQ · 2026-01-02 尚未验证 · 官方发布）',
  '某平台发布（InfoQ · 2026-01-02 · 作者 A，仅限预览）',
  // 再次复审：元信息词与未列入任何词表的限定语混排
  '某平台发布（InfoQ · 2026-01-02 · 媒体报道（作者 A，未经独立核实））',
  '某平台发布（InfoQ · 2026-01-02（时间戳已记录，但尚不可用于生产） · 官方发布）',
];

test('标题清理：类型附注、日期尾部、作者尾部或来源名中出现无法确认的内容时整组保留', () => {
  for (const title of [...NESTED_LIMITS, '某平台发布（InfoQ · 2026-01-02（页面待确认） · 媒体报道）', '某平台发布（InfoQ · 2026-01-02 · 媒体报道（编辑观点））']) {
    assert.equal(cleanItemTitle(title).title, title, title);
  }
  // 加入“作者/日期/UTC”等元信息词，不会让原本需要保留的未知附注消失
  for (const title of ['某平台发布（InfoQ · 2026-01-02 · 媒体报道（作者 A，编辑观点））', '某平台发布（InfoQ · 2026-01-02（北京时间，原文 00:00 UTC，数据未复核） · 官方发布）',
    '某平台发布（InfoQ，作者 A，未复核 · 2026-01-02 · 官方发布）', '某平台发布（InfoQ · 2026-01-02 · 作者 A 未经独立核实）', '某平台发布（InfoQ · 2026-01-02 08:00 UTC 待定 · 官方发布）',
    '某平台发布（InfoQ · 2026-01-02 · 媒体报道（Google 员工，结论待复核））']) {
    assert.equal(cleanItemTitle(title).title, title, title);
  }
  // 时间说明与署名说明可确认为来源元信息
  const ok = cleanItemTitle('某平台发布（Example 博客（成员文章，作者 A） · 2026-01-02 08:00（北京时间，原文 00:00 UTC） · 来源类型：厂商自述（B 赞助文章） · 作者 C、D）');
  assert.equal(ok.title, '某平台发布');
  assert.deepEqual(ok.qualifiers, ['厂商自述']);
});

test('端到端：嵌套与尾部限定语保留在列表标题、议题标题与说明中', async (t) => {
  const md = NESTED_LIMITS.map((title, i) => `### ${i + 1}. ${title}\n\n- **原文链接**：[a](https://example.com/${i})\n`).join('\n');
  const { app, b, host } = await publishedApp(t, { markdown: md });
  const list = await app.inject({ url: '/briefings', headers: host });
  const items = extractItems(b.current_version, 'standard_v1');
  assert.equal(items.length, NESTED_LIMITS.length);
  for (const [i, title] of NESTED_LIMITS.entries()) {
    assert.ok(list.body.includes(`>${title}</a>`), `列表：${title}`);
    const form = await app.inject({ url: `/topics/new?${new URLSearchParams({ briefing: b.slug, item: items[i].id })}`, headers: host });
    assert.ok(form.body.includes(`value="${title}"`), `议题标题：${title}`);
    assert.ok(form.body.includes(`条目：${title}\n`), `议题说明：${title}`);
  }
});

test('来源名不限语言：中英文来源名原样作为来源标记展示，来源位置的文字不会丢失', () => {
  assert.deepEqual(cleanItemTitle('某平台发布（机器之心 · 2026-01-02 · 媒体报道）'), { title: '某平台发布', rating: '', meta: '机器之心 · 2026-01-02 · 媒体报道', source: '机器之心', qualifiers: [] });
  assert.equal(cleanItemTitle('某平台发布（InfoQ 仅限预览 · 2026-01-02 · 媒体报道）').source, 'InfoQ 仅限预览', '误写在来源位置的文字随来源标记展示');
  assert.equal(cleanItemTitle('某平台发布（InfoQ · 2026-01-02 · 作者 张三）').title, '某平台发布', '中文作者名');
  assert.equal(cleanItemTitle('某平台发布（某媒体，作者 李四 · 2026-01-02 · 媒体报道）').source, '某媒体');
  assert.equal(cleanItemTitle(`某平台发布（${'长'.repeat(61)} · 2026-01-02 · 媒体报道）`).source, '', '来源名过长时整组保留');
  assert.equal(cleanItemTitle('某平台发布（2026-01-02）').source, '', '只有日期的括号没有来源名');
});

test('端到端：中文来源名展示为来源标记，议题说明写入完整来源信息', async (t) => {
  const md = '### 1. 某平台发布新能力（机器之心 · 2026-01-02 08:00（北京时间） · 媒体报道（作者 张三））\n\n- **原文链接**：[a](https://example.com/a)\n';
  const { app, b, host } = await publishedApp(t, { markdown: md });
  const list = await app.inject({ url: '/briefings', headers: host });
  assert.ok(list.body.includes('>某平台发布新能力</a><span class="briefing-item-source">机器之心</span>'));
  assert.ok(list.body.includes('title="某平台发布新能力（机器之心 · 2026-01-02 08:00（北京时间） · 媒体报道（作者 张三））"'));
  const [item] = extractItems(b.current_version, 'standard_v1');
  const form = await app.inject({ url: `/topics/new?${new URLSearchParams({ briefing: b.slug, item: item.id })}`, headers: host });
  assert.match(form.body, /value="某平台发布新能力"/);
  assert.ok(form.body.includes('条目：某平台发布新能力\n来源信息：机器之心 · 2026-01-02 08:00（北京时间） · 媒体报道（作者 张三）\n'));
});

test('议题说明：来源信息与条目文字按比例压缩，链接仍完整', () => {
  const b = card(`### 1. ${'很长的条目标题'.repeat(30)}（Example · 2026-01-02 · 媒体报道（作者 ${'Alice '.repeat(80).trim()}））\n\n- **原文链接**：[a](https://example.com/a)\n`);
  const [first] = extractItems(b.current_version, 'standard_v1');
  const d = topicDraft(b, first.id, { origin: 'https://site.test', bodyMax: 1000 });
  assert.ok([...d.body].length <= 1000);
  assert.match(d.body, /\n来源信息：Example · 2026-01-02 · 媒体报道（作者 Alice[^\n]*…\n/);
  assert.ok(d.body.includes('原文链接：https://example.com/a\n') && d.body.includes(`#${first.id}\n`));
});


test('格式自检：回退时写明原因，识别成功时逐条列出写法问题', () => {
  const reason = (md, format = 'standard_v1') => checkItems(version(md), format).reason;
  assert.equal(reason(LEVEL3, 'none'), '该来源未启用条目识别');
  assert.equal(reason(LEVEL3, 'unknown'), '该来源未启用条目识别', '未知格式按不识别处理');
  assert.match(reason('### 后续关注\n\n正文'), /没有 ### 级编号标题/);
  assert.match(reason('### 1. 甲\n\n### 3. 乙\n'), /第 2 个编号标题的序号是 3（前一个是 1）/);
  assert.match(reason(LEVEL2), /使用了 ##，条目应使用 ###/);
  assert.equal(checkItems({ toc: [] }, 'standard_v1').reason, '缺少目录或正文');
  // 10-23 期 Muse 原稿：识别 3 条，但第 2、3 条写法不符；缺评级与缺原文链接也列出
  const muse = MUSE.replace('（CNCF 博客，作者 Adnan Rahic · 2026-10-22 · 社区文章）', '（CNCF 博客 · 2026-10-22 · 社区文章，作者 Adnan Rahic）')
    .replace('（P2 可选）', '').replace('- **原文链接**：https://arxiv.org/abs/2610.29527', '- 论文页面：https://arxiv.org/abs/2610.29527');
  const c = checkItems(version(muse), 'standard_v1');
  assert.equal(c.reason, '');
  assert.equal(c.items.length, 3);
  assert.deepEqual(c.issues, [
    '第 2 条的来源括号未识别，整段留在标题中',
    '第 3 条的来源括号未识别，整段留在标题中',
    '第 3 条缺少评级括号',
    '第 3 条没有“原文链接”标签后的链接',
  ]);
  assert.deepEqual(itemCheckSummary(version(muse), 'standard_v1'), { format: 'standard_v1', recognized: 3, issues: c.issues });
  assert.deepEqual(itemCheckSummary(version(LEVEL3), 'none'), { format: 'none', recognized: 0, reason: '该来源未启用条目识别', issues: [] });
  // ChatGPT 格式的补遗条目用“补遗”称呼
  assert.ok(checkItems(version(LEVEL2), 'chatgpt_legacy').issues.some((x) => x.startsWith('补遗“示例网关授权绕过研究”')));
});

test('提示词模板：示例按标准格式完整识别，文档与后台展示同一份模板', () => {
  const c = checkItems(version(BRIEFING_FORMAT_EXAMPLE), BRIEFING_FORMAT_KEY);
  assert.equal(c.reason, '');
  assert.deepEqual(c.issues, [], '模板示例不应有写法问题');
  assert.deepEqual(c.items.map((it) => it.title), ['示例网关 1.2.0 供应链事件：恶意版本经官方渠道分发（窗口边缘补录）', '用 OpenTelemetry Collector 裁剪 Agent 遥测', '推测解码新方法提升接受长度（仅限预览）']);
  assert.ok(Object.hasOwn(ITEM_FORMATS, BRIEFING_FORMAT_KEY));
  const doc = readFileSync(new URL('../docs/briefing-format.md', import.meta.url), 'utf8');
  assert.ok(doc.includes('```text\n' + BRIEFING_PROMPT_TEMPLATE + '\n```'), '文档中的模板须与 src/content/briefing-format.js 一致');
  assert.ok(doc.includes('```markdown\n' + BRIEFING_FORMAT_EXAMPLE.trimEnd() + '\n```'), '文档中的示例须与 src/content/briefing-format.js 一致');
});

test('提示词与规范只用可见编码说明内部引用，不嵌入真实引用字符', () => {
  const doc = readFileSync(new URL('../docs/briefing-format.md', import.meta.url), 'utf8');
  // 检查运行时模板，避免源文件中的 Unicode 转义在复制时又变成真实标记。
  for (const [name, text] of [['公共提示词', BRIEFING_PROMPT_TEMPLATE], ['格式规范', doc]]) {
    assert.doesNotMatch(text, /[\uE200-\uE202]/u, `${name} 不得包含真实的内部引用分隔字符`);
  }
  for (const example of [
    'U+E200 + cite + U+E202 + turn5view6 + U+E201',
    'U+E200 + filecite + U+E202 + turn0file0 + U+E201',
  ]) assert.ok(BRIEFING_PROMPT_TEMPLATE.includes(example), '引用结构须用可见编码说明');
});

test('提示词模板列出的来源括号写法都能识别', () => {
  for (const meta of [
    'The New Stack，作者 Paul Sawers · 2026-10-20 22:58（北京时间，原文 14:58 UTC） · 媒体报道/官方发布',
    'InfoQ · 2026-10-18（页面未标时刻） · 媒体报道',
    'SafeDep · 2026-10-21（页面仅标注日期） · 独立研究',
    'CNCF Blog，作者 张三 · 2026-10-21（北京时间） · 厂商成员观点/厂商自述/窗口边缘补录',
  ]) assert.equal(cleanItemTitle(`标题（${meta}）（P1 值得阅读）`).meta, meta);
  for (const allowed of ['北京时间', '原文 HH:MM UTC', '页面未标时刻', '页面仅标注日期']) assert.ok(BRIEFING_PROMPT_TEMPLATE.includes(allowed));
});

test('标准格式自检：来源括号缺失、只有日期、缺类型或评级不在三档之内都报问题，展示仍宽松识别', () => {
  const link = '\n\n- **原文链接**：https://example.com/a\n\n';
  const md = ['### 1. 没有来源括号（P1 值得阅读）', '### 2. 只有日期（2026-10-22）（P1 值得阅读）', '### 3. 评级不标准（示例 · 2026-10-22 · 官方发布）（P3 参考）',
    '### 4. 缺类型（示例 · 2026-10-22）（P1 值得阅读）', '### 5. 类型位置只有限定语（示例 · 2026-10-22 · 推断）（P1）',
    '### 6. 厂商自述算类型（Google Cloud 博客 · 2026-10-22 · 厂商自述）（P1 值得阅读）'].join(link) + link;
  const c = checkItems(version(md), 'standard_v1');
  assert.equal(c.items.length, 6, '展示仍识别全部条目');
  assert.deepEqual(c.issues, [
    '第 1 条缺少来源括号（来源 · 日期 · 类型）',
    '第 2 条的来源括号只有日期，缺少来源与类型',
    '第 3 条的评级“P3 参考”应改为（P0 必读）（P1 值得阅读）（P2 可选）之一',
    '第 4 条的来源括号缺少类型',
    '第 5 条的来源括号缺少类型',
    '第 5 条的评级“P1”应改为（P0 必读）（P1 值得阅读）（P2 可选）之一',
  ]);
  assert.ok(!checkItems(version(LEVEL2), 'chatgpt_legacy').issues.some((x) => x.includes('缺少来源括号')), '旧写法兼容读取不按标准格式严格检查');
});
