import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { html } from '../src/lib/html.js';
import { config } from '../src/config.js';
import { categories, setCategories } from '../src/lib/categories.js';
import { headlineHtml, homePage, reportPage, aboutPage } from '../src/views/public.js';
import { renderMarkdown } from '../src/lib/markdown.js';
import { topicsAdminPage, topicAdminPage, WORKER_STAGE_NAMES } from '../src/views/admin-topics.js';
import { adminLayout } from '../src/views/admin.js';
import { topicDetailPage, topicsPage, topicStatus } from '../src/views/topics.js';

const render = (v) => String(html`${v}`);

test('后台阶段名称表与执行器 STAGES 的编号、名称和顺序一致', () => {
  // 仅解析源码中的常量，不导入执行器或运行它的初始化逻辑。
  const stages = JSON.parse(execFileSync('python3', ['-c', `
import ast, json, pathlib, sys
tree = ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
definitions = [node.value for node in tree.body if isinstance(node, ast.Assign)
               and any(isinstance(target, ast.Name) and target.id == "STAGES" for target in node.targets)]
assert len(definitions) == 1, "必须找到唯一的 STAGES 常量定义"
stages = ast.literal_eval(definitions[0])
assert stages and all(isinstance(stage, tuple) and len(stage) == 3
                      and all(isinstance(value, str) for value in stage) for stage in stages), "STAGES 结构异常"
assert len({stage[0] for stage in stages}) == len(stages), "STAGES 阶段编号重复"
print(json.dumps([[stage[0], stage[1]] for stage in stages], ensure_ascii=False))
`, fileURLToPath(new URL('../discuss/worker.py', import.meta.url))], { encoding: 'utf8' }));
  // Council 阶段与翻译解读阶段共用一张展示表：这里只核对 Council 阶段与 STAGES 完全一致，
  // 另单独断言新增的解读阶段存在，避免两组阶段混比。
  const councilKeys = new Set(stages.map(([key]) => key));
  assert.deepEqual([...WORKER_STAGE_NAMES].filter(([key]) => councilKeys.has(key)), stages, '执行器阶段有增删、改名或调序时，须同步后台名称表');
  for (const [key, name] of [['fetch', '抓取原文'], ['interpret', '单 Runner 翻译解读'], ['publish', '提交待审草稿']]) {
    assert.equal(WORKER_STAGE_NAMES.get(key), name);
  }
});

test('执行器状态保留阶段、工具、额度与部署信息，离线时明确显示快照并转义上报文本', () => {
  const worker = { at: new Date().toISOString(), version: '1.4.0', host: '<host>', state: 'running', message: '讨论中：第 3 轮复审',
    activity: { stage: 'r3', topic: '<topic>', elapsed_sec: 490, last_activity_at: '2026-10-10T14:29:00Z',
      tools: [{ name: '<Bash>', elapsed_sec: 420, started_at: '2026-10-10T14:21:00Z' }] },
    preflight: { at: '2026-10-10T14:21:00Z', conclusion: '可以开始', providers: {
      Codex: { level: 1, label: '有风险', lines: ['7 天窗口已用 85%，等待情况需留意'] },
    } },
    discussion: { commit: 'a'.repeat(40), pinned: 'b'.repeat(40), verified: false, deployed_at: '2026-10-10T12:11:00Z' },
    agents: { claude: '2.1.296', codex: '0.162.1', agy: '1.3.3' },
  };
  const renderWorker = (worker) => String(topicsAdminPage({ rows: [], counts: {}, smtp: true, worker, csrf: 'test' }));
  const page = renderWorker(worker);
  assert.match(page, /当前阶段 <span>第 3 轮复审<\/span>/);
  assert.ok(!page.includes('<code>r3</code>'));
  const unknown = renderWorker({ ...worker, activity: { ...worker.activity, stage: '<future-stage>' } });
  assert.match(unknown, /当前阶段 <span>&lt;future-stage&gt;<\/span>/);
  for (const text of ['在线', '阶段已执行', '8 分 10 秒', '7 分 0 秒', '最近模型活动', '可以开始', '已用 85%',
    'aaaaaaaaaaaa', 'bbbbbbbbbbbb', '未验证', '部署于', '2.1.296', '0.162.1', '1.3.3']) assert.ok(page.includes(text), text);
  for (const text of ['&lt;host&gt;', '&lt;topic&gt;', '&lt;Bash&gt;']) assert.ok(page.includes(text), text);
  for (const text of ['<host>', '<topic>', '<Bash>']) assert.ok(!page.includes(text), text);
  assert.match(renderWorker({ ...worker, at: '2000-01-01T00:00:00Z' }), /执行器当前离线，以下为最近一次上报的状态快照/);
  const idle = renderWorker({ at: new Date().toISOString(), state: 'idle', message: '空闲' });
  assert.match(idle, /空闲/);
  assert.match(idle, /暂无（每个讨论阶段开始前运行）/);
  assert.match(idle, /未记录（部署时未同步讨论组项目）/);
  assert.ok(!idle.includes('当前阶段与工具'));
  assert.match(renderWorker(null), /尚未收到讨论执行器的心跳/);
});

test('翻译解读任务不展示讨论进度，讨论目录统一移至状态区域', () => {
  const stages = JSON.stringify({ stages: [{ key: 'fetch', name: '抓取原文', status: 'done', summary: '已抓取' }] });
  const base = {
    id: 1, public_id: 'p-204', title: '翻译解读测试', body: '正文', email: 'read@example.com',
    created_at: '2026-12-01T00:00:00Z', status: 'discussing', progress: stages, workdir: 'debates/204-interpretation',
  };
  const interp = { ...base, kind: 'interpretation', source_snapshot: '{}' };
  const council = { ...base, id: 2, public_id: 'p-205', kind: 'discussion' };

  const interpDetail = String(topicDetailPage({ topic: interp, events: [] }));
  assert.doesNotMatch(interpDetail, /讨论进度/);
  assert.doesNotMatch(interpDetail, /class="topic-stages"/);
  // 仅管理员在状态区域看到执行器目录，持访问码的普通提交人不可见
  assert.doesNotMatch(interpDetail, /讨论目录/);

  const interpAdminDetail = String(topicDetailPage({ topic: interp, events: [], isAdmin: true }));
  assert.doesNotMatch(interpAdminDetail, /讨论进度/);
  assert.doesNotMatch(interpAdminDetail, /class="topic-stages"/);
  assert.match(interpAdminDetail, /讨论目录 <code>debates\/204-interpretation<\/code>/);

  const councilDetail = String(topicDetailPage({ topic: council, events: [] }));
  assert.match(councilDetail, /<h2>讨论进度<\/h2>/);
  assert.match(councilDetail, /class="topic-stages"/);
  assert.doesNotMatch(councilDetail, /讨论目录/);

  const councilAdminDetail = String(topicDetailPage({ topic: council, events: [], isAdmin: true }));
  assert.match(councilAdminDetail, /<h2>讨论进度<\/h2>/);
  assert.match(councilAdminDetail, /class="topic-stages"/);
  assert.match(councilAdminDetail, /讨论目录 <code>debates\/204-interpretation<\/code>/);

  const interpAdmin = String(topicAdminPage({ topic: interp, events: [], csrf: 'c', worker: null }));
  assert.doesNotMatch(interpAdmin, /<h2>讨论进度<\/h2>/);
  assert.doesNotMatch(interpAdmin, /class="topic-stages"/);
  assert.match(interpAdmin, /讨论目录：<code class="inline">debates\/204-interpretation<\/code>/);

  const councilAdmin = String(topicAdminPage({ topic: council, events: [], csrf: 'c', worker: null }));
  assert.match(councilAdmin, /<h2>讨论进度<\/h2>/);
  assert.match(councilAdmin, /class="topic-stages"/);
  assert.match(councilAdmin, /讨论目录：<code class="inline">debates\/204-interpretation<\/code>/);

  // 翻译解读隐藏阶段列表后，等待额度/环境的提示仍保留在后台状态区域
  const waitingProgress = JSON.stringify({
    stages: [{ key: 'fetch', name: '抓取原文', status: 'waiting', summary: '等待额度' }],
    waiting: { kind: 'quota', reason: 'OpenCode 额度不足', until: '2026-12-08T12:00:00Z' },
  });
  const interpWaitingAdmin = String(topicAdminPage({
    topic: { ...interp, progress: waitingProgress }, events: [], csrf: 'c', worker: null,
  }));
  assert.doesNotMatch(interpWaitingAdmin, /<h2>讨论进度<\/h2>/);
  assert.doesNotMatch(interpWaitingAdmin, /class="topic-stages"/);
  assert.match(interpWaitingAdmin, /OpenCode 额度不足/);
  assert.match(interpWaitingAdmin, /预计 .* 继续/);

  // 无 workdir 时状态区域隐藏讨论目录，不输出空占位
  const noWorkdirDetail = String(topicDetailPage({ topic: { ...interp, workdir: null }, events: [], isAdmin: true }));
  assert.doesNotMatch(noWorkdirDetail, /讨论目录/);
  const noWorkdirAdmin = String(topicAdminPage({ topic: { ...council, workdir: null }, events: [], csrf: 'c', worker: null }));
  assert.doesNotMatch(noWorkdirAdmin, /讨论目录/);
});

test('后台议题列表按类型显示研讨议题、翻译解读标签，报告再审议保持原样', () => {
  const row = (over) => ({
    id: 1, public_id: 'p-205', title: '示例议题', body: '正文', email: 'read@example.com',
    status: 'pending', public_visible: 1, created_at: '2026-12-08T00:00:00Z', ...over,
  });
  const page = String(topicsAdminPage({
    rows: [
      row({ id: 1, title: '研讨议题', kind: 'discussion' }),
      row({ id: 2, title: '翻译解读', kind: 'interpretation' }),
      row({ id: 3, title: '报告再审议', kind: 'report_review', email: 'admin' }),
      row({ id: 4, title: '隐藏议题', kind: 'discussion', public_visible: 0 }),
    ],
    counts: {}, smtp: true, csrf: 'c',
  }));
  const rows = (page.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] || '').split('</tr>').filter((r) => r.includes('<tr'));
  const rowOf = (title) => rows.find((r) => r.includes(`>${title}</a>`)) || '';
  assert.match(rowOf('研讨议题'), /<span class="badge">研讨议题<\/span>/);
  assert.match(rowOf('翻译解读'), /<span class="badge">翻译解读<\/span>/);
  assert.doesNotMatch(rowOf('翻译解读'), /研讨议题/);
  assert.doesNotMatch(rowOf('报告再审议'), /研讨议题|翻译解读/);
  // 类型标签与既有“已隐藏”标签并存，沿用同一 badge 样式
  assert.match(rowOf('隐藏议题'), /<span class="badge">研讨议题<\/span> <span class="badge off">已隐藏<\/span>/);
});

test('议题状态与关联报告一致：已上架、已下架与待上架在前后台统一展示', () => {
  const makeTopic = (id, reportStatus) => ({
    id, public_id: `p-${id}`, title: `状态议题 ${id}`, body: '议题说明', email: 'read@example.com',
    created_at: '2026-12-01T00:00:00Z', finished_at: '2026-12-01T01:00:00Z', status: 'completed', kind: 'discussion',
    report_id: reportStatus ? 100 + id : null,
    report_slug: reportStatus ? `state-${id}` : null,
    report_title: reportStatus ? `关联报告 ${id}` : null,
    report_visibility: 'public',
    report_status: reportStatus || null,
  });
  const published = makeTopic(1, 'published');
  const unpublished = makeTopic(2, 'unpublished');
  const draft = makeTopic(3, 'draft');
  const none = makeTopic(4, null);
  assert.deepEqual(topicStatus(published), { key: 'published', label: '已上架' });
  assert.deepEqual(topicStatus(unpublished), { key: 'unpublished', label: '已下架' });
  assert.deepEqual(topicStatus(draft), { key: 'completed', label: '已完成，待上架' });
  assert.deepEqual(topicStatus(none), { key: 'completed', label: '已完成，待上架' });
  assert.deepEqual(topicStatus({ status: 'discussing', report_status: null }), { key: 'discussing', label: '讨论中' });

  const listHtml = String(topicsPage({
    topics: [published, unpublished, draft, none], pending: 0, canSubmit: true, isAdmin: false, assetVer: 'v-test',
  }));
  const listItem = (title) => {
    const at = listHtml.indexOf(`<h3>${title}</h3>`);
    assert.ok(at >= 0, `前台列表应包含 ${title}`);
    return listHtml.slice(listHtml.lastIndexOf('<li class="topic-item">', at), listHtml.indexOf('</li>', at));
  };
  const pubItem = listItem(published.title);
  assert.match(pubItem, /<span class="topic-status st-published">已上架<\/span>/);
  assert.ok(!pubItem.includes('已完成，待上架'));
  assert.match(pubItem, /href="\/r\/state-1"/);
  const unpubItem = listItem(unpublished.title);
  assert.match(unpubItem, /<span class="topic-status st-unpublished">已下架<\/span>/);
  assert.ok(!unpubItem.includes('已完成，待上架') && !unpubItem.includes('/r/state-2'));
  for (const pending of [draft, none]) {
    const item = listItem(pending.title);
    assert.match(item, /<span class="topic-status st-completed">已完成，待上架<\/span>/);
    assert.ok(!item.includes('st-unpublished') && !item.includes('/r/state-'));
  }

  const detailHtml = (topic) => String(topicDetailPage({
    topic, events: [], resultHtml: '<h2>结论</h2><p>正文</p>',
  }));
  const pubDetail = detailHtml(published);
  assert.match(pubDetail, /<span class="topic-status st-published">已上架<\/span>/);
  assert.match(pubDetail, /<h2>报告已上架<\/h2>/);
  assert.match(pubDetail, /href="\/r\/state-1"/);
  assert.ok(!pubDetail.includes('报告尚未上架') && !pubDetail.includes('报告已下架'));
  const unpubDetail = detailHtml(unpublished);
  assert.match(unpubDetail, /<span class="topic-status st-unpublished">已下架<\/span>/);
  assert.ok(!unpubDetail.includes('已完成，待上架') && !unpubDetail.includes('报告尚未上架'));
  assert.match(unpubDetail, /报告已下架，以下内容仅对提交人可见/);
  assert.ok(!unpubDetail.includes('<h2>报告已上架</h2>') && !unpubDetail.includes('/r/state-2'));
  for (const pending of [draft, none]) {
    const detail = detailHtml(pending);
    assert.match(detail, /<span class="topic-status st-completed">已完成，待上架<\/span>/);
    assert.match(detail, /报告尚未上架，以下内容仅对提交人可见/);
    assert.ok(!detail.includes('<h2>报告已上架</h2>') && !detail.includes('/r/state-'));
  }

  const adminList = String(topicsAdminPage({
    rows: [published, unpublished, draft, none], counts: {}, smtp: true, csrf: 'c', worker: null,
  }));
  const adminRow = (title, id) => {
    const at = adminList.indexOf(`<a href="/admin/topics/${id}">${title}</a>`);
    assert.ok(at >= 0, `后台列表应包含 ${title}`);
    return adminList.slice(adminList.lastIndexOf('<tr>', at), adminList.indexOf('</tr>', at));
  };
  assert.match(adminRow(published.title, published.id), /<span class="badge ok">已上架<\/span>/);
  const unpubRow = adminRow(unpublished.title, unpublished.id);
  assert.match(unpubRow, /<span class="badge warn">已下架<\/span>/);
  assert.ok(!unpubRow.includes('已完成，待上架'));
  for (const pending of [draft, none]) {
    const row = adminRow(pending.title, pending.id);
    assert.match(row, /<span class="badge ok">已完成，待上架<\/span>/);
    assert.ok(!row.includes('已下架') && !row.includes('>已上架<'));
  }

  const adminDetail = (topic) => String(topicAdminPage({ topic, events: [], csrf: 'c', worker: null }));
  const pubAdmin = adminDetail(published);
  assert.match(pubAdmin, /<span class="badge ok">已上架<\/span>/);
  assert.match(pubAdmin, /已关联报告[\s\S]*已上架，/);
  assert.match(pubAdmin, /href="\/r\/state-1"/);
  const unpubAdmin = adminDetail(unpublished);
  assert.match(unpubAdmin, /<span class="badge warn">已下架<\/span>/);
  assert.ok(!unpubAdmin.includes('已完成，待上架') && !unpubAdmin.includes('尚未上架'));
  assert.match(unpubAdmin, /已关联报告[\s\S]*已下架。/);
  assert.match(unpubAdmin, /action="\/admin\/topics\/2\/publish"/);
  assert.match(unpubAdmin, />上架报告<\/button>/);
  const draftAdmin = adminDetail(draft);
  assert.match(draftAdmin, /<span class="badge ok">已完成，待上架<\/span>/);
  assert.match(draftAdmin, /已关联报告[\s\S]*尚未上架。/);
  const noneAdmin = adminDetail(none);
  assert.match(noneAdmin, /<span class="badge ok">已完成，待上架<\/span>/);
  assert.ok(!noneAdmin.includes('已关联报告'));
});

test('议题废弃状态：固定优先级、前后台与结果区提示一致并具备最小样式', () => {
  const ts = '2026-12-11T12:25:39.000Z';
  const make = (id, title, over = {}) => ({
    id, public_id: `p-discard-${id}`, title, body: '议题说明', email: 'read@example.com',
    created_at: '2026-12-01T00:00:00Z', finished_at: '2026-12-01T01:00:00Z', status: 'completed', kind: 'discussion',
    report_id: null, report_slug: null, report_title: null, report_visibility: 'public', report_status: null,
    draft_discarded_at: null, ...over,
  });
  const published = make(1, '已上架废弃标记', { report_id: 101, report_status: 'published', report_slug: 'discard-1', report_title: '报告一', draft_discarded_at: ts });
  const unpublished = make(2, '已下架废弃标记', { report_id: 102, report_status: 'unpublished', report_slug: 'discard-2', report_title: '报告二', draft_discarded_at: ts });
  const draftReport = make(3, '待上架报告废弃标记', { report_id: 103, report_status: 'draft', report_slug: 'discard-3', report_title: '报告三', draft_discarded_at: ts });
  const discarded = make(4, '已废弃议题', { draft_discarded_at: ts });
  const completed = make(5, '待上架议题');

  assert.deepEqual(topicStatus(published), { key: 'published', label: '已上架' });
  assert.deepEqual(topicStatus(unpublished), { key: 'unpublished', label: '已下架' });
  assert.deepEqual(topicStatus(draftReport), { key: 'completed', label: '已完成，待上架' });
  assert.deepEqual(topicStatus({ status: 'completed', report_status: 'draft', draft_discarded_at: ts }), { key: 'completed', label: '已完成，待上架' });
  assert.deepEqual(topicStatus(discarded), { key: 'discarded', label: '已废弃' });
  assert.deepEqual(topicStatus(completed), { key: 'completed', label: '已完成，待上架' });
  assert.deepEqual(topicStatus({ status: 'discussing', draft_discarded_at: ts }), { key: 'discussing', label: '讨论中' });

  const listHtml = String(topicsPage({
    topics: [published, unpublished, draftReport, discarded, completed], pending: 0, canSubmit: true, isAdmin: false, assetVer: 'v-test',
  }));
  const itemOf = (title) => {
    const at = listHtml.indexOf(`<h3>${title}</h3>`);
    assert.ok(at >= 0, `前台列表应包含 ${title}`);
    return listHtml.slice(listHtml.lastIndexOf('<li class="topic-item">', at), listHtml.indexOf('</li>', at));
  };
  const discardItem = itemOf(discarded.title);
  assert.match(discardItem, /<span class="topic-status st-discarded">已废弃<\/span>/);
  assert.ok(!discardItem.includes('已完成，待上架') && !discardItem.includes('/r/'));
  assert.match(itemOf(completed.title), /<span class="topic-status st-completed">已完成，待上架<\/span>/);
  for (const tied of [published, unpublished, draftReport]) {
    const item = itemOf(tied.title);
    assert.ok(!item.includes('已废弃') && !item.includes('st-discarded'), '关联报告优先于废弃标记');
  }

  const detail = String(topicDetailPage({ topic: discarded, events: [], resultHtml: '<h2>结论</h2><p>正文</p>' }));
  assert.match(detail, /<span class="topic-status st-discarded">已废弃<\/span>/);
  assert.match(detail, /待审稿已废弃，当前未上架，以下内容仅对提交人可见。/);
  assert.ok(!detail.includes('上架前管理员会按脱敏规则审核'));
  assert.ok(!detail.includes('已完成，待上架'));

  const interpDiscarded = make(6, '废弃翻译解读', { kind: 'interpretation', draft_discarded_at: ts });
  const interpDetail = String(topicDetailPage({ topic: interpDiscarded, events: [], resultHtml: '' }));
  assert.match(interpDetail, /<span class="topic-status st-discarded">已废弃<\/span>/);
  assert.match(interpDetail, /待审稿已废弃，当前未上架。/);
  assert.ok(!interpDetail.includes('成稿提交后由管理员审核上架'), '已废弃翻译解读不显示审核上架提示');

  const adminList = String(topicsAdminPage({
    rows: [published, unpublished, draftReport, discarded, completed], counts: {}, smtp: true, csrf: 'c', worker: null,
  }));
  const adminRow = (title, id) => {
    const at = adminList.indexOf(`<a href="/admin/topics/${id}">${title}</a>`);
    assert.ok(at >= 0, `后台列表应包含 ${title}`);
    return adminList.slice(adminList.lastIndexOf('<tr>', at), adminList.indexOf('</tr>', at));
  };
  const discRow = adminRow(discarded.title, discarded.id);
  assert.match(discRow, /<span class="badge off">已废弃<\/span>/);
  assert.ok(!discRow.includes('已完成，待上架'));
  for (const tied of [published, unpublished, draftReport]) {
    const row = adminRow(tied.title, tied.id);
    assert.ok(!row.includes('已废弃'), '后台关联报告优先于废弃标记');
  }

  const adminDetail = String(topicAdminPage({ topic: discarded, events: [], csrf: 'c', worker: null }));
  assert.match(adminDetail, /<span class="badge off">已废弃<\/span>/);
  assert.ok(!adminDetail.includes('已完成，待上架') && !adminDetail.includes('讨论终稿在待审核中'));
  assert.match(adminDetail, /action="\/admin\/topics\/4\/publish"/);
  assert.match(adminDetail, />重新送审<\/button>/);
  assert.match(String(topicAdminPage({ topic: completed, events: [], csrf: 'c', worker: null })), />上架（进入审核）<\/button>/);
  assert.match(String(topicAdminPage({ topic: draftReport, events: [], csrf: 'c', worker: null })), />上架报告<\/button>/);
  const withDraft = String(topicAdminPage({
    topic: discarded, events: [], draft: { id: 'draft-1', meta: { title: '待审稿' } }, csrf: 'c', worker: null,
  }));
  assert.match(withDraft, />继续审核终稿<\/button>/);
  assert.match(withDraft, /讨论终稿在待审核中/);

  const css = readFileSync(new URL('../public/css/site.css', import.meta.url), 'utf8');
  assert.match(css, /\.topic-status\.st-discarded \{ background: var\(--surface-2\); color: var\(--muted\); \}/);
});

test('关于页按锁定规约展示固定五席、强度与有效复审门槛，去除旧试点说明', () => {
  const page = String(aboutPage({ counts: { byCat: { discussion: 1 } } }));
  // 清单顺序来自讨论组锁定提交的 .claude/council-seats.json。
  const cards = [...page.matchAll(/<article class="member"[\s\S]*?<\/article>/g)].map((m) => m[0]);
  assert.equal(cards.length, 5);
  for (const [i, model, role, effort] of [
    [0, 'Claude Sonnet 5.5', '主主持', '高'],
    [1, 'GPT-6.1 Sol', '质疑席', '高'],
    [2, 'Gemini 3.8 Flash', '顾问席', '高'],
    [3, 'Claude Opus 5.5', '核验席', '高'],
    [4, 'GPT-6 Sol', '第二主持', '中'],
  ]) {
    assert.ok(cards[i].includes(model), model);
    assert.ok(cards[i].includes(role), role);
    assert.ok(cards[i].includes(`推理强度：${effort}`), `${role} ${effort}`);
  }
  assert.match(page, /两个主持席均不计票/);
  assert.equal((page.match(/class="dl-seat hollow dl-claude"/g) || []).length, 1);
  assert.equal((page.match(/class="dl-seat hollow dl-codex"/g) || []).length, 1);
  assert.match(page, /主主持（不计票）/);
  assert.match(page, /第二主持（不计票）/);
  assert.match(page, /仅收集独立意见、缺少必要产物或表决无法核对的轮次不能判为通过/);
  assert.match(page, /达到硬上限仍未满足通过条件，讨论中断/);
  // 第 4 轮：第 3 轮只完成意见收集时执行器总会加轮（worker.skipped_stages），不能只写强席位缺席
  assert.match(page, /或第 3 轮尚未完成有效复审（如只完成意见收集、强席位缺席、表决无法核对）时进入此轮/);
  assert.match(page, /至少两席赞成/);
  assert.match(page, /已有报告再次审议/);
  assert.match(page, /11\.23\.0（讨论组固定副本）/);
  const lock = readFileSync(new URL('../discuss/discussion-group.lock', import.meta.url), 'utf8');
  const [, year, month, day] = lock.match(/^DISCUSSION_VERIFIED_AT=(\d{4})-(\d{2})-(\d{2})$/m);
  assert.ok(page.includes(`${year} 年 ${Number(month)} 月 ${Number(day)} 日`));
  assert.match(page, /依据 AI-Discussion-Group 项目规范 v2.2 与固定五席清单/);
  const [, commit] = lock.match(/^DISCUSSION_COMMIT=([0-9a-f]{40})$/m);
  assert.ok(page.includes(`锁定提交 ${commit.slice(0, 7)}`));
  // 规范 v1.8：顾问席或第二主持单席缺席按非强席位缺席规则采纳，强席位缺席仍不能作为通过依据
  assert.match(page, /质疑席或核验席缺席的轮次不作为通过依据；顾问席或第二主持单席临时缺席时，本轮照常采纳/);
  assert.match(page, /执行器发起 Codex 终审，复核终稿全文与自第 2 轮送审版以来的全部修订/);
  assert.match(page, /终审后终稿若有改动，须重新复核/);
  const linkedPrivateRepo = [...page.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((match) => {
    try {
      return new URL(match[0]);
    } catch {
      return null;
    }
  }).filter(Boolean).some((url) => url.hostname.toLowerCase() === 'github.com'
    && url.pathname.startsWith('/zxq1002/AI-Discussion-Group'));
  assert.ok(!linkedPrivateRepo, '公开页面不展示或链接私有仓库地址');
  for (const old of ['主持席 ×2', '试点', '旗舰模型', '≥ 11.9.2', '--members', '--max-cost']) assert.ok(!page.includes(old), old);
  // 读者视角：名称与站点一致，不出现英文表决词；引用由主持人核实（规范“质量要求”），定稿细则折叠
  assert.match(page, /<h1>AI <span>讨论组<\/span><\/h1>/);
  for (const jargon of ['AI 专家', 'APPROVE', '逐条闭环</b>']) assert.ok(!page.includes(jargon), jargon);
  // 规范只要求强席位的阻塞项闭环，其余分歧可作为少数意见保留：不得写成“全部反对意见都须解决”
  for (const wide of ['反对意见', '不解决不定稿']) assert.ok(!page.includes(wide), wide);
  assert.match(page, /核验席或质疑席指出的影响结论的问题（阻塞项）未被修复或有据驳回之前，报告不会定稿；其他有依据的分歧作为少数意见保留/);
  assert.match(page, /阻塞项 <b>闭环后才定稿<\/b>/);
  assert.match(page, /核验席与质疑席的阻塞项全部闭环后/);
  assert.ok(cards[0].includes('引用由本席核实后才写入报告'));
  assert.ok(!cards[3].includes('引用'), '核验席卡片不写引用核实职责');
  const fold = page.match(/<details class="rule-fold"><summary>查看完整通过条件<\/summary>([\s\S]*?)<\/details>/);
  assert.ok(fold, '定稿细则折叠');
  assert.equal((fold[1].match(/class="rule"/g) || []).length, 5);
  assert.match(page, /短链接与二维码分享，读者还可以用邮箱订阅报告更新/);
});

test('关于页在从议题到报告之后展示站内更多内容：科技资讯与翻译解读报告', async () => {
  const { GROUP } = await import('../src/content/group.js');
  const page = String(aboutPage({ counts: { byCat: { discussion: 1 } } }));
  const sec = page.match(/<section class="section" id="more-content">[\s\S]*?<\/section>/)?.[0];
  assert.ok(sec, '关于页有站内更多内容区块');
  const order = ['id="video"', '成员分工', '运行机制', '从议题到报告', 'id="more-content"', '<div class="about-foot">', '<footer class="site-foot">']
    .map((mark) => page.indexOf(mark));
  assert.ok(order.every((pos, i) => pos > 0 && (i === 0 || pos > order[i - 1])), `关于页分区顺序：${order}`);
  assert.match(sec, /<h2>站内更多内容<\/h2>/);
  const cards = [...sec.matchAll(/<article class="content-card">[\s\S]*?<\/article>/g)].map((m) => m[0]);
  assert.equal(cards.length, 2);
  assert.ok(!sec.includes('class="member"'), '新卡片不复用成员卡片类名');
  const [briefings, interpretation] = cards;
  assert.match(briefings, /<h3>科技资讯<\/h3>/);
  assert.match(briefings, /href="\/briefings"[^>]*>浏览科技资讯<\/a>/);
  for (const text of ['AI 智能体', '自动化服务', '来源、系列与归属日', '原文链接', '已识别', '公开 HTTPS',
    '讨论议题', '翻译解读', 'AI 生成', '自动上架', '人工上架', '敏感检查不代表新闻事实核验', '请结合原始来源判断']) {
    assert.ok(briefings.includes(text), `科技资讯说明包含：${text}`);
  }
  assert.match(interpretation, /<h3>翻译解读报告<\/h3>/);
  assert.match(interpretation, /href="\/\?cat=interpretation#reports"[^>]*>阅读翻译解读报告<\/a>/);
  for (const text of ['公开文章', '翻译与深度解读', '中英对照', '中文解读', '管理员审批', '成稿审核', '报告发布服务',
    '格式校验', '敏感检查', '发布策略', '自动上架', '人工审核', '报告解读', '不同于讨论组的多模型共识报告']) {
    assert.ok(interpretation.includes(text), `翻译解读说明包含：${text}`);
  }
  // 内容卡片文案来自静态配置并经模板转义
  assert.equal(GROUP.contentTypes.length, 2);
  const saved = GROUP.contentTypes;
  try {
    GROUP.contentTypes = [{ id: 'xss', title: '<img src=x>', desc: '<b>说明</b>', note: '<script>x</script>', href: '/x', cta: '<i>入口</i>' }];
    const escaped = String(aboutPage({ counts: { byCat: {} } }));
    assert.ok(!escaped.includes('<img src=x>') && escaped.includes('&lt;img src=x&gt;'));
    assert.ok(!escaped.includes('<script>x</script>'));
    assert.ok(!escaped.includes('<b>说明</b>'));
  } finally {
    GROUP.contentTypes = saved;
  }
  // 桌面两列、窄屏单列，卡片样式独立于成员布局
  const css = readFileSync(new URL('../public/css/site.css', import.meta.url), 'utf8');
  assert.match(css, /\.content-types \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); gap: 18px; \}/);
  assert.match(css, /@media \(max-width: 900px\) \{[\s\S]*?\.content-types \{ grid-template-columns: 1fr; \}/);
});

test('首页大标题：竖线强制换行，标点处分段，内容转义', () => {
  assert.equal(render(headlineHtml('值得长期查阅的|AI 技术报告')),
    '<span class="hl-line"><span class="hl-seg">值得长期查阅的</span></span><span class="hl-line"><span class="hl-seg">AI 技术报告</span></span>');
  assert.equal(render(headlineHtml('三家模型独立入席，给出结论')),
    '<span class="hl-seg">三家模型独立入席，</span><span class="hl-seg">给出结论</span>');
  assert.ok(!render(headlineHtml('<b>x</b>')).includes('<b>'));
});

function readingPage(content, { report = {}, isHistory = false } = {}) {
  const rendered = renderMarkdown(content);
  const version = { ...rendered, content, toc: JSON.stringify(rendered.toc), seq: 1, label: 'v1.0' };
  return String(reportPage({
    report: { title: '阅读布局测试', slug: 'reading-layout', category: 'external', status: 'published', ...report },
    version, versions: [version], canDownload: true, isHistory,
  }));
}

function withPublicUrl(url, fn) {
  const saved = config.publicUrl;
  config.publicUrl = url;
  try { return fn(); } finally { config.publicUrl = saved; }
}

test('全站页脚展示 GitHub 项目与联系邮箱，保留原有入口和脱敏说明', () => {
  const list = { items: [], page: 1, pages: 1, total: 0 };
  const pages = {
    首页: String(homePage({
      list, tags: [], q: '', cat: '', tag: '', snippets: {}, counts: { total: 0, byCat: {} }, feature: null,
    })),
    关于页: String(aboutPage({ counts: { byCat: {} } })),
    报告页: readingPage('正文'),
  };
  for (const [name, page] of Object.entries(pages)) {
    assert.equal((page.match(/<footer class="site-foot">/g) || []).length, 1, `${name}只有一个页脚`);
    const foot = page.match(/<footer class="site-foot">[\s\S]*?<\/footer>/)?.[0] || '';
    assert.ok(foot, `${name}页脚存在`);
    // 外链新窗口打开并阻断 opener；邮箱直接显示完整地址
    assert.match(foot, /<li><a href="https:\/\/github\.com\/zxq1002\/AI-SOTA" target="_blank" rel="noopener noreferrer">GitHub 项目<\/a><\/li>/, name);
    assert.match(foot, /<li><a href="mailto:win@aisota\.win">联系邮箱：win@aisota\.win<\/a><\/li>/, name);
    for (const text of ['<h2>浏览</h2>', '<h2>了解</h2>', '>全部报告</a>', '>科技资讯</a>',
      '>关于 AI 讨论组</a>', '>讨论议题</a>', '>RSS 订阅</a>', '报告内容已按规则脱敏后发布']) {
      assert.ok(foot.includes(text), `${name}保留${text}`);
    }
  }
  // 窄屏两列布局下邮箱等长文本可在链接内换行，避免页脚横向溢出
  const css = readFileSync(new URL('../public/css/site.css', import.meta.url), 'utf8');
  assert.match(css, /\.site-foot a \{[^}]*overflow-wrap: anywhere;/);
});

test('移动端首屏：窄屏下顶栏、刊头、分类行与文档头收紧，宽屏的基础规则不变', () => {
  const css = readFileSync(new URL('../public/css/site.css', import.meta.url), 'utf8');
  // 取出某个断点下全部多行媒体查询块里的规则
  const blocks = (max) => [...css.matchAll(new RegExp(`@media \\(max-width: ${max.replaceAll('.', '\\.')}\\) \\{\\n([\\s\\S]*?)\\n\\}`, 'g'))]
    .map((m) => m[1]).join('\n');
  const phone = blocks('640px');
  assert.match(phone, /\.topbar \.wrap \{ height: 56px; gap: 8px; \}/, '手机顶栏收窄');
  // 370px 以下前台顶栏放不下品牌名与三项导航（品牌名会压到“科技资讯”上）：只留标志。
  // 规则按 body:not(.is-admin) 限定，后台顶栏没有主导航，不受影响
  assert.match(css, /@media \(max-width: 369px\) \{ body:not\(\.is-admin\) \.topbar \.brand-text \{ display: none; \} \}/, '屏宽不足 370px 时前台顶栏只显示标志');
  assert.match(phone, /\.hero-stats \{ display: grid; grid-template-columns: repeat\(3, minmax\(0, max-content\)\) minmax\(0, 1fr\);/, '首页统计并成一行');
  assert.match(phone, /\.hero-actions \{ display: none; \}/, '首页三个入口与导航重复，手机上不显示');
  assert.match(css, /@media \(max-width: 640px\) \{ \.page-intro \{ padding: 20px 0 14px; \} \}/);
  assert.match(phone, /\.sort-note \{ display: none; \}/);
  assert.match(blocks('380px'), /\.hero-stats div \{ padding-right: 5px; margin-right: 5px; \}/, '屏宽不足 380px 时统计行的间距与字号再收一档');
  assert.match(blocks('380px'), /\.hero-stats dt \{ font-size: \.66rem; \}/);
  // 屏宽不足 350px 时四项放不下“最近更新（年份）”：年份只在媒体查询里、且只在有特色卡片（has-feature，完整日期在屏幕上
  // 别处看得到）时不显示；用视觉隐藏而不是 display:none，读屏照常读得到
  const narrowStats = blocks('349px');
  assert.match(narrowStats, /\.hero-stats\.has-feature \.stat-year \{ position: absolute; width: 1px; height: 1px;[^\n]*overflow: hidden; clip: rect\(0 0 0 0\); white-space: nowrap;[^\n]*\}/, '屏宽不足 350px 时统计标签不再显示年份');
  assert.doesNotMatch(css, /\.stat-year \{ display: none; \}/, '年份不用 display:none 隐藏');
  assert.equal((css.match(/\.stat-year \{/g) || []).length, 1, '年份不会在其余宽度被隐藏');
  for (const rule of [
    /\.doc-info-row \{ display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 14px; \}/,
    /\.doc-meta-row, \.doc-toolbar, \.doc-info-row > \.meta \{ width: 100%; \}/,
    /\.doc-dates \{ display: block; margin-top: 0;/,
    /\.doc-dates\[open\], \.doc-info-row > \.subscribe-box\[open\] \{ flex-basis: 100%; \}/,
  ]) assert.match(phone, rule, '报告页文档头按“操作 → 标签 → 日期与订阅”成行');
  // 各行的先后只由标记顺序决定，读屏与不套样式的环境看到的顺序相同
  assert.doesNotMatch(phone, /\.doc-(?:info-row|meta-row|toolbar|dates)[^{]*\{[^}]*\border: \d/, '文档头不用 order 调整视觉顺序');
  const tablet = blocks('720px');
  assert.match(tablet, /\.seg \{ width: 100%; display: flex; flex-wrap: nowrap;[^\n]*overflow-x: auto;/, '分类行单行横向滚动');
  assert.doesNotMatch(tablet, /\.seg \.tip-btn/, '首页分类项不再输出单独的说明按钮');
  assert.match(tablet, /\.seg \.tip, \.seg \.tip\.right \{ position: fixed;/, '说明卡片脱离横向滚动的分类行');
  const small = blocks('700px');
  assert.match(small, /\.briefing-index-heading \.eyebrow \{ display: none; \}/);
  assert.match(small, /\.briefing-public \.briefing-filter-main > label:not\(\.briefing-filter-q\) \{ order: 2; \}/, '搜索框排在筛选按钮之前');
  assert.match(css, /@media \(max-width: 832px\) \{ \[data-reading-wide\] \{ display: none; \} \}/, '阅读栏占满屏宽时不显示宽幅切换');
  assert.match(blocks('1099.98px'), /body:not\(\.toc-ready\) \.toc-fab, body\.doc-head-inview \.toc-fab \{ display: none; \}/, '悬浮目录按钮只在窄屏随文档头进出视口切换，脚本接管前不显示');
  // 宽屏的基础规则不受影响
  for (const rule of [
    /\.topbar \.wrap \{ display: flex; align-items: center; gap: 10px; height: 64px; \}/,
    /\.seg \{ display: inline-flex; align-items: center; border: 1px solid var\(--line-strong\);/,
    /\.doc-toolbar \.doc-actions \{ margin-left: auto; \}/,
  ]) assert.match(css, rule);
  // 仅靠样式按屏宽隐藏，页面标记照常输出，宽屏与搜索引擎看到的入口不变
  const saved = categories();
  const homeWith = (feature) => {
    setCategories([
      { key: 'discussion', name: '讨论组共识', description: '三家模型表决定稿', style: 'consensus' },
      { key: 'external', name: '技术研究', description: '调研与方案', style: 'default' },
    ]);
    try {
      return String(homePage({
        list: { items: [], page: 1, pages: 1, reports: 8 }, tags: [], q: '', cat: '', tag: '', snippets: {},
        counts: { all: 8, byCat: { discussion: 4, external: 4 }, lastUpdated: '2026-12-19T00:00:00Z' }, feature,
      }));
    } finally { setCategories(saved); }
  };
  const home = homeWith(null);
  assert.match(home, /<div class="hero-actions">/);
  assert.doesNotMatch(home, /class="tip-btn"/, '首页分类筛选不再逐项显示“说明”按钮');
  assert.equal((home.match(/aria-describedby="tip-(?:discussion|external)"/g) || []).length, 2, '分类链接通过 aria-describedby 关联说明');
  assert.match(home, /aria-describedby="tip-discussion">[\s\S]*?<\/a>/, '分类筛选链接仍保留，说明关联到自身');
  assert.match(home, /id="tip-discussion"[\s\S]*?三家模型表决定稿/, '分类说明卡片照常输出');
  assert.match(home, /id="tip-external"[\s\S]*?调研与方案/, '分类说明卡片照常输出');
  const savedCats = categories();
  setCategories([{ key: 'external', name: '技术研究', description: '调研与方案', style: 'default' }]);
  try {
    assert.match(readingPage('正文'), /<button type="button" class="tip-btn" aria-describedby="tip-external" aria-label="技术研究是什么">说明<\/button>/, '报告页分类标记保留点按“说明”按钮');
  } finally { setCategories(savedCats); }
  assert.match(home, /<dl class="hero-stats">/, '没有特色卡片时统计行不带 has-feature，窄屏照常显示年份');
  assert.match(home, /<dt>最近更新<span class="stat-year">（2026 年）<\/span><\/dt><dd>\d{2}-\d{2}<\/dd>/, '统计标签照常输出年份，是否显示交给样式');
  const featured = homeWith({ slug: 'consensus-report', title: '共识报告', cur_created_at: '2026-12-19T00:00:00Z' });
  assert.match(featured, /<a class="feature" href="\/r\/consensus-report">/, '特色卡片照常输出');
  assert.match(featured, /<dl class="hero-stats has-feature">/, '有特色卡片时统计行标记 has-feature，窄屏不再显示年份');
  const page = readingPage('## 执行摘要\n\n正文');
  assert.match(page, /<header class="topbar">\s*<div class="wrap">\s*<a class="brand" href="\/" aria-label="[^"]+">/, '前台顶栏的品牌链接带读屏文字');
  assert.doesNotMatch(page, /<body class="[^"]*\bis-admin\b/, '前台页面的 body 不带 is-admin');
  assert.match(String(adminLayout({ title: '后台', body: html`<p>正文</p>`, assetVer: '1' })), /<body class="is-admin">/, '后台页面的 body 带 is-admin');
  assert.match(page, /data-toc-toggle/, '“打开目录”按钮照常输出');
  assert.match(page, /data-reading-wide/);
});

test('报告页文档头的标记顺序与窄屏的视觉顺序一致：版本与篇幅 → 操作 → 标签 → 日期', () => {
  const page = readingPage('正文', { report: { tags: '检索,RAG' } });
  const start = page.indexOf('<div class="doc-info-row">');
  const row = page.slice(start, page.indexOf('</header>', start));
  const marks = ['<div class="doc-meta-row">', '<div class="doc-toolbar"', '<div class="meta">', '<details class="doc-dates">'];
  const positions = marks.map((mark) => row.indexOf(mark));
  assert.ok(positions.every((p) => p >= 0), '文档头的四个部分都输出');
  assert.deepEqual(positions, [...positions].sort((x, y) => x - y), '标记顺序与窄屏上的排列顺序相同');
});

test('内容页访问统计内联布局：固定槽位、非独占整行、桌面网格与窄屏紧凑规则', () => {
  const css = readFileSync(new URL('../public/css/site.css', import.meta.url), 'utf8');
  const blocks = (query) => [...css.matchAll(new RegExp(`@media ${query.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{\\n([\\s\\S]*?)\\n\\}`, 'g'))]
    .map((m) => m[1]).join('\n');

  // 隐藏态通过 visibility 保留槽位，且不再 display:none
  assert.match(css, /\.page-views\[hidden\] \{ display: flex; visibility: hidden; \}/, '隐藏占位保留槽位且视觉/读屏隐藏');
  assert.doesNotMatch(css, /\.page-views\[hidden\] \{[^}]*display: none/, '隐藏占位不收起空间');
  assert.match(css, /\.page-views span \{ white-space: nowrap; \}/);

  // 报告页统计不再独占整行，而是两行紧凑块与固定槽位
  assert.doesNotMatch(css, /\.doc-info-row > \.page-views \{[^}]*grid-column: 1 \/ -1/, '访问统计不再跨满整行');
  const reportViews = css.match(/\.doc-info-row > \.page-views \{([^}]*)\}/)?.[1] || '';
  assert.match(reportViews, /flex-direction: column;/, '报告页统计为两行紧凑块');
  assert.match(reportViews, /width: 7\.75rem;/, '报告页统计固定槽位宽度');
  assert.match(reportViews, /font-size: \.8rem; line-height: 1\.35;/, '报告页统计行高固定');

  // 641px–1199px：信息卡（受可用空间约束）、统计固定槽位、余下空间三列，操作栏位于下方独占一行
  const tablet = blocks('(min-width: 641px)');
  const tabletGrid = tablet.match(/\.doc-info-row \{([^}]*)\}/)?.[1] || '';
  assert.match(tabletGrid, /display: grid;/);
  assert.match(tabletGrid, /grid-template-columns: minmax\(0, max-content\) 7\.75rem minmax\(0, 1fr\);/);
  assert.match(tabletGrid, /align-items: center;/);
  assert.match(tabletGrid, /column-gap: 16px;/);
  assert.doesNotMatch(tabletGrid, /grid-template-columns: max-content/, '信息卡列不再使用无上限的 max-content');
  assert.match(tablet, /\.doc-meta-row \{ display: contents; \}/);
  assert.match(tablet, /\.spec div \{ padding: 10px 8px 11px; \}/, '信息卡收窄左右内边距容纳统计');
  assert.match(tablet, /\.doc-meta-row \.spec \{ grid-area: 1 \/ 1; min-width: 0; \}/, '信息卡受网格列宽约束并可收缩');
  assert.match(tablet, /\.doc-meta-row \.spec dd \{ white-space: normal; line-height: 1\.4; \}/, '空间不足时信息卡字段可在卡内折行');
  assert.match(css, /\.spec dd \{[^\n]*overflow-wrap: anywhere;/, '长版本号/篇幅等连续文本不会溢出信息卡');
  assert.match(tablet, /\.doc-info-row > \.page-views \{ grid-area: 1 \/ 2; \}/);
  assert.match(tablet, /\.doc-toolbar \{ grid-column: 1 \/ -1; margin-top: 12px; \}/);
  // 641px 临界宽度：641 - 左右 16px 页边距 - 124px 统计槽位 - 两处 16px 列间距 = 453px 可用信息卡宽度
  assert.equal(641 - 16 * 2 - 7.75 * 16 - 16 * 2, 453, '641px 下信息卡可用宽度预算为 453px');

  // ≥1200px：操作栏进入第三列同行，第三列至少保留工具栏 max-content 宽度，统计两侧留间距、按钮不换行
  const desktop = blocks('(min-width: 1200px)');
  assert.match(desktop, /\.doc-info-row \{ grid-template-columns: minmax\(0, max-content\) 7\.75rem minmax\(max-content, 1fr\); column-gap: 20px; \}/);
  assert.doesNotMatch(desktop, /grid-template-columns: max-content/, '桌面信息卡列同样受可用空间约束');
  assert.match(desktop, /minmax\(max-content, 1fr\)/, '桌面第三列为不换行工具栏预留所需宽度');
  assert.match(desktop, /\.doc-toolbar \{ grid-row: 1; grid-column: 3; justify-self: end; justify-content: flex-end; flex-wrap: nowrap;/);
  assert.match(desktop, /\.reading-tools, \.doc-toolbar \.doc-actions \{ flex-wrap: nowrap; gap: 5px; \}/);

  // 较长但合法的元数据（日期式版本号、完整日期时间、约 3 万字）与管理员工具栏在约束布局下仍完整渲染
  const longVersion = {
    label: 'v2026.12.26.1', doc_date: '2026-12-26', created_at: '2026-12-26T10:30:00Z', words: 30100,
    html: '<p>正文</p>', toc: '[]', seq: 1, content: '正文',
  };
  const longPage = String(reportPage({
    report: { id: 7, title: '长元数据布局', slug: 'long-meta', category: 'external', status: 'published', visibility: 'public', tags: '技术,架构' },
    version: longVersion, versions: [longVersion], isAdmin: true, canDownload: true, pageViewsEnabled: true,
  }));
  assert.match(longPage, /<dd class="ver">v2026\.12\.26\.1<\/dd>/);
  assert.match(longPage, /<dd>2026-12-26<\/dd>/);
  assert.match(longPage, /<dd>2026-12-26 18:30<\/dd>/);
  assert.match(longPage, /<dd>3 万字，约 1 小时 15 分钟<\/dd>/);
  assert.match(longPage, /<a class="btn" href="\/admin\/reports\/7">在后台管理<\/a>/, '管理员态保留完整操作栏');
  const longHeaderStart = longPage.indexOf('<header class="doc-head">');
  const longHeader = longPage.slice(longHeaderStart, longPage.indexOf('</header>', longHeaderStart));
  assert.ok(longHeader.indexOf('class="page-views"') > longHeader.indexOf('class="doc-dates"'), '长元数据下统计占位仍在文档日期摘要之后');

  // ≤640px：统计与日期摘要同行并靠右
  const phone = blocks('(max-width: 640px)');
  assert.match(phone, /\.doc-dates \{ display: block; margin-top: 0; font-size: var\(--fs-xs\); color: var\(--muted\); \}/);
  assert.match(phone, /\.doc-info-row > \.page-views \{ margin-left: auto; \}/);

  // 极窄屏（含 320px）：收紧统计字号与列间距
  const narrow = blocks('(max-width: 360px)');
  assert.match(narrow, /\.doc-info-row \{ column-gap: 6px; \}/);
  assert.match(narrow, /\.doc-info-row > \.page-views \{ width: 7\.2rem; font-size: \.7rem; line-height: 1\.25; \}/);
  assert.match(narrow, /\.briefing-meta \{ column-gap: 6px; font-size: var\(--fs-xs\); \}/);
  assert.match(narrow, /\.briefing-meta \.briefing-method \{ padding: 1px 6px; \}/);
  assert.match(narrow, /\.briefing-meta \.page-views \{ width: 7\.2rem; margin-left: 2px; font-size: \.7rem; line-height: 1\.15; \}/);

  // 资讯页：宽屏行内（列间距 14 + margin-left 8 合计约 22px），窄屏两行紧凑块
  assert.match(css, /\.briefing-meta \{ display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; color: var\(--muted\); font-size: var\(--fs-sm\); \}/, '资讯元信息行保持列间距 14px');
  const briefingViews = css.match(/\.briefing-meta \.page-views \{([^}]*)\}/)?.[1] || '';
  assert.match(briefingViews, /flex-wrap: nowrap;/);
  assert.match(briefingViews, /width: 15\.5rem;/);
  assert.match(briefingViews, /margin-left: 8px;/, '与版本文字合计间距约 22px');
  const narrow560 = blocks('(max-width: 560px)');
  assert.match(narrow560, /\.briefing-meta \{ column-gap: 8px; \}/);
  assert.match(narrow560, /\.briefing-meta \.page-views \{[\s\S]*?flex-direction: column; align-items: flex-start; gap: 0;[\s\S]*?width: 7\.75rem; margin-left: 4px; line-height: 1\.2;[\s\S]*?\}/, '资讯页窄屏为两行紧凑块且行高小于徽章');
});

test('移动端与平板端响应式：双栏刊头、横屏适配、安全区、防缩放与分类行滚动提示', () => {
  const css = readFileSync(new URL('../public/css/site.css', import.meta.url), 'utf8');
  const blocks = (query) => [...css.matchAll(new RegExp(`@media ${query.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{\\n([\\s\\S]*?)\\n\\}`, 'g'))]
    .map((m) => m[1]).join('\n');

  const tablet900 = blocks('(max-width: 900px)');
  assert.match(tablet900, /\.hero \.wrap \{ grid-template-columns: minmax\(0, 1\.25fr\) minmax\(180px, \.75fr\);/, '平板保持左右双栏刊头');
  assert.doesNotMatch(tablet900, /\.hero-art \{ order: -1; \}/, '平板不再把刻度盘提到标题上方');
  assert.match(tablet900, /\.feature \.big-ver \{ font-size: clamp\(2\.2rem, 1\.4rem \+ 2\.5vw, 3\.2rem\); \}/, '平板缩小特色卡片版本号');
  assert.match(tablet900, /\.about-hero \.wrap \{ grid-template-columns: minmax\(0, 1\.2fr\) minmax\(200px, \.8fr\);/, '关于页平板保持左右双栏');

  const landscape = blocks('(min-width: 641px) and (max-height: 500px)');
  assert.match(landscape, /\.topbar \.wrap \{ height: 52px; \}/, '手机横屏收紧顶栏');
  assert.match(landscape, /\.hero \.legend \{ display: none; \}/, '手机横屏隐藏次要图例');
  assert.match(landscape, /\.hero-art svg, \.hero-art svg\.flow \{ max-width: 180px; \}/, '手机横屏缩小刻度盘');

  const phone = blocks('(max-width: 640px)');
  assert.match(phone, /input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\),[\s\S]*?\.ver-select,[\s\S]*?\.share-url,[\s\S]*?\.subscribe-row input\[type="email"\],[\s\S]*?\.briefing-filters input,[\s\S]*?\.briefing-filters select \{ font-size: 16px; \}/, '移动端表单防 iOS 自动缩放覆盖高优先级组件选择器');
  assert.match(phone, /\.doc-end \{ grid-template-columns: 1fr;/, '窄屏文末卡片单列显示');
  assert.match(phone, /\.about-hero \.wrap \{ grid-template-columns: minmax\(0, 1fr\);/, '手机关于页单列显示');
  assert.ok(css.indexOf('.prose figure.diagram { padding: 14px 12px; }') > css.indexOf('.prose figure.diagram {'), 'figure.diagram 窄屏覆盖须位于基础样式之后');
  assert.ok(css.indexOf('.doc-end { grid-template-columns: 1fr;') > css.indexOf('.doc-end {'), '.doc-end 窄屏覆盖须位于基础样式之后');
  assert.ok(css.indexOf('.narrow { margin: 28px auto 48px; }') > css.indexOf('.narrow {'), '.narrow 窄屏覆盖须位于基础样式之后');
  assert.ok(css.indexOf('.card-form { padding: 20px 16px; }') > css.indexOf('.card-form {'), '.card-form 窄屏覆盖须位于基础样式之后');
  assert.ok(css.indexOf('.briefing-filters select { font-size: 16px; }') > css.indexOf('.briefing-filters input, .briefing-filters select {'), '表单防缩放规则须位于组件基础样式之后');

  const navCompact = blocks('(max-width: 520px)');
  assert.match(navCompact, /\.nav-long \{ display: none; \}/, '中宽手机收起导航长字');
  assert.match(navCompact, /\.nav a \{ padding: 6px 8px; \}/);

  // @media (max-width: 480px) 必须在 @media (max-width: 640px) 之后且不含被覆盖的 hero-stats 死规则
  assert.ok(css.indexOf('@media (max-width: 480px)') > css.indexOf('@media (max-width: 640px)'));
  assert.doesNotMatch(blocks('(max-width: 480px)'), /\.hero-stats/);

  // 分类行仅用内阴影提示横滑，严禁在 .seg 上使用 mask-image 破坏内部 fixed 提示框
  const seg720 = blocks('(max-width: 720px)');
  assert.match(seg720, /\.seg\[data-fade-right\] \{ box-shadow: var\(--shadow-sm\), inset -/);
  assert.match(seg720, /\.seg\[data-fade-left\] \{ box-shadow: var\(--shadow-sm\), inset /);
  assert.doesNotMatch(seg720, /\.seg[^{]*\{[^}]*mask-image:/);

  // 安全区与次级页面细节
  assert.match(css, /\.wrap \{[^}]*env\(safe-area-inset-left\)[^}]*env\(safe-area-inset-right\)/);
  assert.match(css, /\.doc-layout \{[\s\S]*?env\(safe-area-inset-left\)[\s\S]*?env\(safe-area-inset-right\)/);
  assert.match(css, /\.toc-inner \{[^}]*env\(safe-area-inset-right\)[^}]*env\(safe-area-inset-bottom\)/);
  assert.match(css, /\.site-foot \.wrap \{[^}]*env\(safe-area-inset-bottom\)/);
  assert.match(css, /\.lightbox-bar \{[^}]*flex-wrap: wrap;[^}]*env\(safe-area-inset-top\)/);
  assert.match(css, /\.ver-select \{ max-width: 100%;/);
  assert.match(css, /\.sec-h \{[^}]*flex-wrap: wrap;/);
  assert.match(css, /\.topic-intro > div:first-child \{[^}]*min-width: 0;/);
  assert.match(css, /\.briefing-prose table \{[^}]*-webkit-overflow-scrolling: touch;/);
});

test('分类行横向滚动提示：根据滚动位置切换左右内阴影并仅在横向被遮挡时调整 scrollLeft', () => {
  const code = between(siteScript(), '// ---------- 窄屏分类行横向滚动提示与当前项可见 ----------', 'var prose = document.querySelector');
  assert.doesNotMatch(code, /scrollIntoView/, '不使用 scrollIntoView，避免页面纵向跳动');

  const mount = (activeLeft, activeRight, initialScrollLeft = 0) => {
    const attrs = new Map();
    const listeners = {};
    const seg = {
      scrollWidth: 500,
      clientWidth: 320,
      scrollLeft: initialScrollLeft,
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (type, fn) => { listeners[type] = fn; },
      getBoundingClientRect: () => ({ left: 16, right: 336 }),
      querySelector: (sel) => (sel === 'a[aria-current="true"]' ? {
        getBoundingClientRect: () => ({ left: activeLeft - seg.scrollLeft, right: activeRight - seg.scrollLeft }),
      } : null),
    };
    const win = { scrollY: 0, addEventListener: (type, fn) => { listeners[`win:${type}`] = fn; } };
    runInNewContext(code, {
      document: { querySelectorAll: (sel) => (sel === '.seg' ? [seg] : []) },
      window: win,
      console,
    });
    return { attrs, listeners, seg, win };
  };

  // 场景 1：默认“全部”已在栏内可见，不滚动分类栏也不滚动页面
  const def = mount(20, 96, 0);
  assert.equal(def.seg.scrollLeft, 0, '默认选中项可见时不改变 scrollLeft');
  assert.equal(def.win.scrollY, 0, '默认首页不触发页面纵向滚动');
  assert.equal(def.attrs.has('data-fade-left'), false, '位于最左端时不显示左侧阴影');
  assert.equal(def.attrs.has('data-fade-right'), true, '右侧尚有溢出时显示右侧阴影');

  def.seg.scrollLeft = 80;
  def.listeners.scroll();
  assert.equal(def.attrs.has('data-fade-left'), true, '向右滚动后显示左侧阴影');
  assert.equal(def.attrs.has('data-fade-right'), true, '未滚到底时保留右侧阴影');

  def.seg.scrollLeft = 180;
  def.listeners.scroll();
  assert.equal(def.attrs.has('data-fade-left'), true, '滚到最右端时保留左侧阴影');
  assert.equal(def.attrs.has('data-fade-right'), false, '滚到最右端时隐藏右侧阴影');

  def.seg.clientWidth = 520;
  def.listeners['win:resize']();
  assert.equal(def.attrs.has('data-fade-left'), false, '视口变宽无溢出时隐藏左侧阴影');
  assert.equal(def.attrs.has('data-fade-right'), false, '视口变宽无溢出时隐藏右侧阴影');

  // 场景 2：选中最右分类超出右边界时，仅向右调整 scrollLeft 使其完整露出
  const rightClip = mount(400, 490, 0);
  assert.equal(rightClip.seg.scrollLeft, Math.ceil(490 - 336 + 12), '选中项超出右边界时自动向右滚动露出');
  assert.equal(rightClip.win.scrollY, 0, '不触发页面纵向滚动');
  assert.equal(rightClip.attrs.has('data-fade-left'), true, '自动右移后显示左侧阴影');

  // 场景 3：选中项在当前 scrollLeft 左侧被遮挡时，向左调整 scrollLeft
  const leftClip = mount(20, 96, 120);
  assert.equal(leftClip.seg.scrollLeft, 120 - Math.ceil(16 - (20 - 120) + 12), '选中项超出左边界时自动向左滚动露出');
  assert.equal(leftClip.win.scrollY, 0, '不触发页面纵向滚动');
});

// ---------- 前台脚本片段的简化页面环境 ----------
// 节点只实现类名、事件、按类选择器查找、悬停与焦点，够 public/js/site.js 里与窄屏相关的片段真实执行
function fakeNode(doc, parent = null, classes = []) {
  const names = new Set(classes);
  const handlers = {};
  const node = {
    parent, children: [], offsetHeight: 0, handlers, hovered: false,
    style: { props: {}, setProperty(name, value) { this.props[name] = value; } },
    classList: {
      add: (...list) => list.forEach((n) => names.add(n)),
      remove: (...list) => list.forEach((n) => names.delete(n)),
      contains: (n) => names.has(n),
      toggle(n, force) { const on = force === undefined ? !names.has(n) : !!force; if (on) names.add(n); else names.delete(n); return on; },
    },
    // 只认 :hover、:focus-within 和以点开头的类选择器；指针是否悬停由测试通过 hovered 设定
    matches(sel) {
      if (sel === ':hover') return this.hovered;
      if (sel === ':focus-within') return this.contains(doc.activeElement);
      return matches(node, sel);
    },
    addEventListener: (type, fn) => { (handlers[type] ||= []).push(fn); },
    // 触发节点上的监听，并像真实事件一样逐层冒泡（focusin、click 都冒泡），target 始终是起点节点
    fire: (type) => { for (let e = node; e; e = e.parent) (e.handlers[type] || []).forEach((fn) => fn({ target: node })); },
    getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0, height: 0 }),
    querySelector: (sel) => descendants(node).find((e) => matches(e, sel)) || null,
    querySelectorAll: (sel) => descendants(node).filter((e) => matches(e, sel)),
    closest(sel) { for (let e = node; e; e = e.parent) if (matches(e, sel)) return e; return null; },
    contains(el) { for (let e = el; e; e = e.parent) if (e === node) return true; return false; },
    blur() { doc.activeElement = doc.body; },
  };
  if (parent) parent.children.push(node);
  return node;
}
const descendants = (node) => [node, ...node.children.flatMap(descendants)];
// 只认以点开头的类选择器，可连写（.tip-wrap.open）
const matches = (node, sel) => sel.split('.').filter(Boolean).every((n) => node.classList.contains(n));
function fakePage() {
  const handlers = {};
  const doc = { activeElement: null };
  doc.body = fakeNode(doc);
  doc.activeElement = doc.body;
  doc.addEventListener = (type, fn) => { (handlers[type] ||= []).push(fn); };
  // target 默认是说明以外的页面位置；props 是事件的其他字段（如 key）
  doc.fire = (type, target = { closest: () => null }, props = {}) => (handlers[type] || []).forEach((fn) => fn({ target, ...props }));
  doc.querySelector = (sel) => descendants(doc.body).find((e) => matches(e, sel)) || null;
  doc.querySelectorAll = (sel) => descendants(doc.body).filter((e) => matches(e, sel));
  return doc;
}
// 截取脚本里两个标记之间的代码；标记找不到时直接失败，避免截出空片段还通过
function between(source, from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `脚本里找不到片段：${from}`);
  return source.slice(start, end);
}
const siteScript = () => readFileSync(new URL('../public/js/site.js', import.meta.url), 'utf8');
const tipCode = (script) => between(script, '// ---------- 分类说明提示', '// ---------- 版本切换');
// 滚动让图标在视口里挪了位置：脚本靠位置判断说明是否还对得上图标
const moveIcon = (x, top = 40) => { x.btn.getBoundingClientRect = () => ({ top, bottom: top + 18, left: 0, right: 0, height: 0 }); };

test('分类说明：点开后滚动或点页面其他位置即收起，连同点按留下的焦点一起解除；再点可重新展开', () => {
  const doc = fakePage();
  const [a, b] = [0, 1].map(() => {
    const wrap = fakeNode(doc, doc.body, ['tip-wrap']);
    return { wrap, tip: fakeNode(doc, wrap, ['tip']), btn: fakeNode(doc, wrap, ['tip-btn']) };
  });
  runInNewContext(tipCode(siteScript()), {
    document: doc, window: { innerWidth: 390, innerHeight: 845 }, getComputedStyle: () => ({ position: 'static' }), console,
  });
  const open = (x) => x.wrap.classList.contains('open');
  const closed = (x) => x.wrap.classList.contains('closed');
  doc.fire('click', a.btn);
  assert.ok(open(a) && !open(b), '点按 ⓘ 展开说明');
  doc.fire('scroll');
  assert.ok(open(a), '图标位置没变的滚动（页面上别处滚动）不收起');
  // 点按后按钮保有焦点，触屏上还留着悬停态：样式里的 :focus-within 与 :hover 仍会让说明显示
  moveIcon(a);
  doc.activeElement = a.btn;
  doc.fire('scroll');
  assert.ok(!open(a) && closed(a), '滚动后收起并标记 closed，抵消焦点与悬停');
  assert.equal(doc.activeElement, doc.body, '说明里的焦点一并移走');
  moveIcon(b);
  doc.fire('scroll');
  assert.ok(!closed(b), '没点开也没显示的说明不受影响');
  doc.fire('click', a.btn);
  assert.ok(open(a) && !closed(a), '再点一次重新展开');
  doc.fire('click', b.btn);
  assert.ok(open(b) && !open(a), '同一时间只展开一个');
  assert.ok(closed(a), '原先点开的说明也彻底收起');
  // 点页面其他位置：焦点未必随之移走，同样要彻底收起
  doc.activeElement = b.btn;
  doc.fire('click');
  assert.ok(!open(b) && closed(b), '点页面其他位置收起');
  assert.equal(doc.activeElement, doc.body);
});

test('分类说明：键盘把焦点移到 ⓘ 时说明随焦点显示，Escape 收起后焦点再进来才恢复；点开的说明按 Escape 彻底收起', () => {
  const doc = fakePage();
  const wrap = fakeNode(doc, doc.body, ['tip-wrap']);
  const btn = fakeNode(doc, wrap, ['tip-btn']);
  fakeNode(doc, wrap, ['tip']);
  runInNewContext(tipCode(siteScript()), {
    document: doc, window: { innerWidth: 390, innerHeight: 845 }, getComputedStyle: () => ({ position: 'static' }), console,
  });
  const open = () => wrap.classList.contains('open');
  const closed = () => wrap.classList.contains('closed');
  // 焦点不在说明里：Escape 不留下任何标记
  doc.fire('keydown', btn, { key: 'Escape' });
  assert.ok(!closed() && !open(), '焦点不在说明里时按 Escape 不改动任何说明');
  // 键盘 Tab 到 ⓘ：说明靠 :focus-within 显示（没有 open）。Escape 后标记 closed 让样式把它藏起来，焦点不移走
  doc.activeElement = btn;
  doc.fire('keydown', btn, { key: 'Enter' });
  assert.ok(!closed(), '其他按键不影响');
  doc.fire('keydown', btn, { key: 'Escape' });
  assert.ok(closed() && !open(), 'Escape 后标记 closed');
  assert.equal(doc.activeElement, btn, '焦点留在按钮上');
  // 离开后再 Tab 回来：focusin 清掉 closed，说明重新随焦点显示
  btn.fire('focusin');
  assert.ok(!closed(), '焦点再次进入时清除 closed');
  // 点开的说明：Escape 彻底收起（移除 open、标记 closed、焦点移走）
  doc.fire('click', btn);
  assert.ok(open() && !closed(), '点按展开');
  doc.fire('keydown', btn, { key: 'Escape' });
  assert.ok(!open() && closed(), '点开的说明按 Escape 后收起');
  assert.equal(doc.activeElement, doc.body, '焦点一并移走');
});

test('窄屏分类说明：分类项没有独立说明按钮时，以分类项自身为定位与滚动判断基准', () => {
  const doc = fakePage();
  const wrap = fakeNode(doc, doc.body, ['tip-wrap']);
  const trigger = fakeNode(doc, wrap);
  const tip = fakeNode(doc, wrap, ['tip']);
  let top = 300;
  wrap.getBoundingClientRect = () => ({ top, bottom: top + 30, left: 100, right: 180, height: 30 });
  tip.offsetHeight = 120;
  runInNewContext(tipCode(siteScript()), {
    document: doc, window: { innerWidth: 390, innerHeight: 845 }, getComputedStyle: () => ({ position: 'fixed' }), console,
  });
  doc.activeElement = trigger;
  wrap.fire('focusin');
  assert.equal(tip.style.props['--tip-top'], '340px', '固定在分类项下方 10px');
  assert.ok(!wrap.classList.contains('closed'));
  top = 260;
  doc.fire('scroll');
  assert.ok(wrap.classList.contains('closed'), '分类项位置变化后收起说明');
});

test('窄屏分类说明卡片固定定位：跟在图标下方，下方放不下时移到上方，不压住顶栏', () => {
  const code = tipCode(siteScript());
  const place = ({ rect, tipHeight, topbar = 56, viewportHeight = 845 }) => {
    const doc = fakePage();
    const wrap = fakeNode(doc, doc.body, ['tip-wrap']);
    const tip = fakeNode(doc, wrap, ['tip']);
    const btn = fakeNode(doc, wrap, ['tip-btn']);
    if (topbar) fakeNode(doc, doc.body, ['topbar']).getBoundingClientRect = () => ({ height: topbar });
    btn.getBoundingClientRect = () => rect;
    tip.offsetHeight = tipHeight;
    runInNewContext(code, {
      document: doc, window: { innerWidth: 390, innerHeight: viewportHeight }, getComputedStyle: () => ({ position: 'fixed' }), console,
    });
    doc.fire('click', btn);
    return tip.style.props['--tip-top'];
  };
  assert.equal(place({ rect: { top: 300, bottom: 318 }, tipHeight: 120 }), '328px', '图标下方 10px');
  assert.equal(place({ rect: { top: 760, bottom: 778 }, tipHeight: 120 }), '630px', '下方放不下时移到图标上方');
  assert.equal(place({ rect: { top: 100, bottom: 118 }, tipHeight: 800 }), '64px', '上下都放不下时贴着顶栏下沿');
  assert.equal(place({ rect: { top: 20, bottom: 38 }, tipHeight: 120, topbar: null }), '48px', '没有顶栏时不设顶栏下沿的限制');
});

test('分类说明的收起规则：Escape 与滚动对靠焦点、靠悬停显示的说明同样生效；焦点还在里面时鼠标移动不会让收起的说明重新弹出', () => {
  const doc = fakePage();
  const [a, b] = [0, 1].map(() => {
    const wrap = fakeNode(doc, doc.body, ['tip-wrap']);
    return { wrap, tip: fakeNode(doc, wrap, ['tip']), btn: fakeNode(doc, wrap, ['tip-btn']) };
  });
  runInNewContext(tipCode(siteScript()), {
    document: doc, window: { innerWidth: 390, innerHeight: 845 }, getComputedStyle: () => ({ position: 'static' }), console,
  });
  const open = (x) => x.wrap.classList.contains('open');
  const closed = (x) => x.wrap.classList.contains('closed');
  const elsewhere = { closest: () => null };            // 指针下的元素不在任何说明里
  const inside = (x) => ({ closest: () => x.wrap });    // 指针下的元素在 x 这条（已收起的）说明里

  // 靠焦点显示的说明：Escape 收起后焦点还在按钮上。此时指针移到别处不能清掉 closed，否则它会立刻重新弹出
  doc.activeElement = a.btn;
  a.wrap.fire('focusin');
  doc.fire('keydown', a.btn, { key: 'Escape' });
  assert.ok(closed(a) && !open(a), '靠焦点显示的说明按 Escape 后收起');
  doc.fire('mouseover', elsewhere);
  assert.ok(closed(a), '焦点还在里面：指针移到别处也不清除 closed');
  doc.activeElement = doc.body;                         // 焦点离开后，指针移动才会清掉 closed
  doc.fire('mouseover', elsewhere);
  assert.ok(!closed(a), '焦点离开后，指针移到别处即清除 closed');

  // 靠悬停显示的说明（没有点开、没有焦点）：Escape 同样收起；指针离开后清除，再次移入即恢复显示
  b.wrap.hovered = true;
  doc.fire('keydown', b.btn, { key: 'Escape' });
  assert.ok(closed(b) && !open(b), '靠悬停显示的说明按 Escape 后收起');
  assert.equal(doc.activeElement, doc.body, '不改动焦点');
  doc.fire('mouseover', inside(b));
  assert.ok(closed(b), '指针还在说明里面时不清除 closed');
  doc.fire('mouseover', elsewhere);
  assert.ok(!closed(b), '指针移到别处后清除 closed');

  // 滚动同样收起靠焦点、靠悬停显示的说明，焦点留在原处
  doc.activeElement = a.btn;
  a.wrap.fire('focusin');
  b.wrap.hovered = true;
  moveIcon(a);
  moveIcon(b);
  doc.fire('scroll');
  assert.ok(closed(a) && !open(a) && closed(b) && !open(b), '滚动后靠焦点、靠悬停显示的说明都收起');
  assert.equal(doc.activeElement, a.btn, '焦点留在按钮上');
});

test('分类说明：聚焦时浏览器为露出按钮而滚动，说明按滚动后的位置对位，这次滚动不会把它收起', () => {
  // Chromium 先滚动、后派发 focusin；WebKit、Gecko 先派发 focusin、后滚动，这次滚动的 scroll 事件还会赶在下一帧的对位之前到达
  for (const focusFirst of [false, true]) {
    const doc = fakePage();
    const frames = [];
    const wrap = fakeNode(doc, doc.body, ['tip-wrap']);
    const tip = fakeNode(doc, wrap, ['tip']);
    const btn = fakeNode(doc, wrap, ['tip-btn']);
    let top = 700;                                      // 聚焦前按钮在视口下方
    btn.getBoundingClientRect = () => ({ top, bottom: top + 18, left: 0, right: 0, height: 0 });
    runInNewContext(tipCode(siteScript()), {
      document: doc, window: { innerWidth: 390, innerHeight: 845, requestAnimationFrame: (fn) => frames.push(fn) },
      getComputedStyle: () => ({ position: 'fixed' }), console,
    });
    const closed = () => wrap.classList.contains('closed');
    doc.activeElement = btn;
    if (focusFirst) {
      wrap.fire('focusin');
      top = 500;                                        // 浏览器随后把按钮滚进视口
    } else {
      top = 500;                                        // 浏览器先把按钮滚进视口
      wrap.fire('focusin');
    }
    doc.fire('scroll');                                 // 这次滚动的 scroll 事件到达，可能赶在下一帧之前
    assert.ok(!closed(), '聚焦引起的滚动不收起');
    frames.splice(0).forEach((fn) => fn());             // 下一帧按滚动后的位置对位
    assert.equal(tip.style.props['--tip-top'], '528px', '按滚动后的按钮位置对位');
    doc.fire('scroll');
    assert.ok(!closed(), '图标位置没变：这次滚动迟到的 scroll 事件也不收起');
    top = 460;                                          // 用户接着滚动
    doc.fire('scroll');
    assert.ok(closed(), '说明不再对着图标，收起');
    assert.equal(doc.activeElement, btn, '焦点留在按钮上');
  }
});

test('窄屏悬浮目录按钮：脚本接管前不显示，随文档头进出视口切换；无法观察文档头时保持常显', () => {
  const code = between(siteScript(), 'if (fab) {\n    var docHead', 'function clampWidth');
  const run = ({ fab = {}, observer = true } = {}) => {
    const doc = fakePage();
    const docHead = fakeNode(doc, doc.body, ['doc-head']);
    const topbar = fakeNode(doc, doc.body, ['topbar']);
    topbar.getBoundingClientRect = () => ({ height: 56 });
    const observers = [];
    const IntersectionObserver = observer ? class {
      constructor(fn, options) { this.fn = fn; this.options = options; observers.push(this); }
      observe(target) { this.target = target; }
    } : undefined;
    // 脚本先查 window 上有没有 IntersectionObserver，再按全局名调用
    const context = IntersectionObserver ? { window: { IntersectionObserver }, IntersectionObserver } : { window: {} };
    runInNewContext(code, { ...context, document: doc, fab, topbar, console });
    return { doc, docHead, observers };
  };
  const bodyHas = (page, name) => page.doc.body.classList.contains(name);
  const settle = (page, isIntersecting) => page.observers[0].fn([{ isIntersecting }]);

  const page = run();
  assert.ok(bodyHas(page, 'toc-ready'), '脚本接管后才允许显示按钮');
  assert.ok(bodyHas(page, 'doc-head-inview'), '接管之初先按文档头在视口内处理');
  assert.equal(page.observers.length, 1);
  assert.equal(page.observers[0].target, page.docHead);
  assert.equal(page.observers[0].options.rootMargin, '-56px 0px 0px 0px', '以顶栏下沿为视口上界');
  settle(page, false);
  assert.ok(!bodyHas(page, 'doc-head-inview'), '滚过文档头后显示按钮');
  settle(page, true);
  assert.ok(bodyHas(page, 'doc-head-inview'), '回到文档头后隐藏按钮');

  const legacy = run({ observer: false });
  assert.ok(bodyHas(legacy, 'toc-ready') && !bodyHas(legacy, 'doc-head-inview'), '不支持 IntersectionObserver 时按钮常显');

  const bare = run({ fab: null });
  assert.ok(!bodyHas(bare, 'toc-ready') && !bodyHas(bare, 'doc-head-inview'), '没有悬浮按钮的页面不加类');
});

const metaOf = (page, prop) => (page.match(new RegExp(`<meta (?:property|name)="${prop}" content="([^"]*)">`)) || [])[1];

test('分享卡片：报告页输出 og 元信息，图片与链接用 PUBLIC_URL 拼成绝对地址', () => {
  const page = withPublicUrl('https://reports.test', () => readingPage('正文', {
    report: { title: '标题 "引号" & <尖括号>', slug: '中文 slug', summary: '摘要 <b>加粗</b>' },
  }));
  assert.equal(metaOf(page, 'og:type'), 'article');
  assert.equal(metaOf(page, 'og:title'), '标题 &quot;引号&quot; &amp; &lt;尖括号&gt;');
  assert.equal(metaOf(page, 'og:description'), '摘要 &lt;b&gt;加粗&lt;/b&gt;');
  assert.equal(metaOf(page, 'og:url'), `https://reports.test/r/${encodeURIComponent('中文 slug')}`);
  assert.match(metaOf(page, 'og:image'), /^https:\/\/reports\.test\/static\/img\/og-cover\.png\?v=[0-9a-f]{10}$/);
  assert.equal(metaOf(page, 'twitter:image'), metaOf(page, 'og:image'));
  assert.equal(metaOf(page, 'twitter:card'), 'summary_large_image');
  const history = withPublicUrl('https://reports.test', () => readingPage('正文', { isHistory: true }));
  assert.equal(metaOf(history, 'og:url'), 'https://reports.test/r/reading-layout/v/1');
});

test('分享卡片：未配置或配置无效的 PUBLIC_URL 时不输出绝对地址，也不按请求主机拼接', () => {
  for (const url of ['', 'https://reports.test/sub']) {
    const page = withPublicUrl(url, () => readingPage('正文'));
    assert.equal(metaOf(page, 'og:title'), '阅读布局测试');
    assert.equal(metaOf(page, 'og:url'), undefined);
    assert.equal(metaOf(page, 'og:image'), undefined);
    assert.equal(metaOf(page, 'twitter:card'), 'summary');
  }
});

test('分享卡片：首页的分类、搜索与标签页链接带上筛选参数，与页面标题一致', () => {
  const list = { items: [], page: 1, pages: 1, total: 0 };
  const render = (f) => withPublicUrl('https://reports.test', () => String(homePage({
    list, tags: [], q: '', cat: '', tag: '', snippets: {}, counts: { total: 0, byCat: {} }, feature: null, ...f,
  })));
  assert.equal(metaOf(render({}), 'og:url'), 'https://reports.test/');
  const search = render({ q: 'agent 网关' });
  assert.equal(metaOf(search, 'og:url'), 'https://reports.test/?q=agent+%E7%BD%91%E5%85%B3');
  assert.equal(metaOf(search, 'og:title'), '搜索：agent 网关');
  const tagged = render({ cat: 'discussion', tag: '大模型' });
  assert.equal(metaOf(tagged, 'og:url'), 'https://reports.test/?cat=discussion&amp;tag=%E5%A4%A7%E6%A8%A1%E5%9E%8B');
  assert.equal(metaOf(tagged, 'og:title'), '标签：大模型');
});

test('分享图为 1200×630 的 PNG（og:image 声明的尺寸）', () => {
  const buf = readFileSync(new URL('../public/img/og-cover.png', import.meta.url));
  assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG');
  assert.deepEqual([buf.readUInt32BE(16), buf.readUInt32BE(20)], [1200, 630]);
});

test('报告目录保留全部章节锚点，折叠结构中的标题与属性均转义', () => {
  const page = readingPage('## 第一章\n\n### 子章节 "引号" & <占位>\n\n正文\n\n## 第二章\n\n### 第二节');
  assert.equal((page.match(/data-toc-link/g) || []).length, 4);
  assert.equal((page.match(/class="toc-children"/g) || []).length, 2);
  assert.match(page, /子章节 &quot;引号&quot; &amp;/);
  assert.ok(!page.includes('<占位>'));
  for (const { id } of renderMarkdown('## 第一章\n\n### 子章节 "引号" & <占位>\n\n正文\n\n## 第二章\n\n### 第二节').toc) {
    assert.ok(page.includes(`href="#${id}"`));
  }
});

test('无章节报告不生成空目录栏，正文与下载入口仍可用', () => {
  const page = readingPage('没有章节标题的短报告。');
  assert.match(page, /class="doc-layout no-toc"/);
  assert.ok(!page.includes('id="toc-panel"'));
  assert.ok(!page.includes('data-toc-open'));
  assert.match(page, /没有章节标题的短报告。/);
  assert.match(page, /reading-layout\/raw.md/);
});

test('中英对照报告页显示三态切换并默认对照，普通报告不显示切换', () => {
  const pair = ['## 一、原文', '', '```en', 'English', '```', '', '```zh', '中文', '```', '', '## 二、解读', '', '正文'].join('\n');
  const page = readingPage(pair);
  assert.match(page, /<div class="prose" data-prose data-bi-mode="all">/, '正文容器带默认对照模式');
  assert.match(page, /<div class="bi-switch" data-bi-switch>/);
  assert.equal((page.match(/data-bi-mode-btn/g) || []).length, 3);
  assert.match(page, /data-bi-mode-btn="all" aria-pressed="true"/);
  assert.match(page, /data-bi-mode-btn="zh" aria-pressed="false"/);
  assert.ok(page.includes('双语对照') && page.includes('仅中文') && page.includes('仅英文'));
  assert.match(page, /<div class="bi-pair"><div class="bi-en"><p>English<\/p>/);
  const plain = readingPage('普通正文，没有对照块。');
  assert.ok(!plain.includes('data-bi-switch') && !plain.includes('data-bi-mode'), '无对照块时不渲染切换');
  assert.match(plain, /<div class="prose" data-prose>/);
});

test('首页刻度盘外圈为六站闭环：顺序与宣发短片一致，只播一轮，减少动态效果时直接显示终态', async () => {
  const { dial, FLOW_STEPS } = await import('../src/views/mark.js');
  assert.deepEqual(FLOW_STEPS, ['资讯提交', '读者议题', '讨论与质询', '审核发布', '再次审议', '更新通知']);
  const home = String(homePage({
    list: { items: [], page: 1, pages: 1, total: 0 }, tags: [], q: '', cat: '', tag: '', snippets: {}, counts: { total: 0, byCat: {} }, feature: null,
  }));
  const svg = home.match(/<svg class="dial flow animate" id="hero-dial"[\s\S]*?<\/svg>/)?.[0];
  assert.ok(svg, '首页使用带外圈流程的刻度盘');
  const steps = [...svg.matchAll(/<text class="fl-lb"[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]);
  assert.deepEqual(steps, FLOW_STEPS);
  assert.match(svg, /aria-label="AI 讨论组流程：[^"]*资讯提交、读者议题、讨论与质询、审核发布、再次审议、更新通知，首尾相接形成闭环"/);
  // 关于页的席位标注版不带外圈
  assert.ok(!String(dial({ labels: true, flow: true })).includes('fl-st'));
  const css = readFileSync(new URL('../public/css/site.css', import.meta.url), 'utf8');
  for (const rule of css.match(/\.dial\.flow\.animate [^{]+\{[^}]*\}/g)) assert.doesNotMatch(rule, /infinite/, '动画只播一轮');
  assert.match(css, /prefers-reduced-motion: reduce\) \{ \.dial\.animate \* \{ animation: none !important; \} \}/);
  // 静止样式即终态：亮弧画满，各站可见
  assert.match(css, /\.dial \.fl-arc \{[^}]*stroke-dashoffset: 0;/);
});

test('关于页展示已激活模型，不将可配置的顾问模型说成固定 Gemini', () => {
  const page = String(aboutPage({ counts: { byCat: {} }, modelConfig: { id: 'configured', rows: [
    { id: 'advisor', model: 'argon-test', effort: 'medium' },
  ] } }));
  const advisor = [...page.matchAll(/<article class="member"[\s\S]*?<\/article>/g)][2][0];
  assert.match(advisor, /argon-test/);
  assert.match(advisor, /推理强度：中/);
  assert.doesNotMatch(advisor, /运行 Gemini/);
  assert.doesNotMatch(page, /Three model families|Claude、Codex、Gemini 三家模型/);
  assert.match(page, /每个议题开始时冻结版本/);
});

test('默认等价配置按内容展示，目录显示名转义且强度使用中文', async () => {
  const { MODEL_ROWS } = await import('../src/services/discussion-models.js');
  const modelConfig = { id: 'reset-random-id', rows: MODEL_ROWS.map((r) => ({ ...r })) };
  let page = String(aboutPage({ counts: { byCat: {} }, modelConfig }));
  assert.match(page, /Three model families/);
  assert.match(page, /GPT-6 Sol/);
  assert.match(page, /推理强度：中/);
  assert.doesNotMatch(page, /推理强度：medium/);
  modelConfig.rows[2].model = 'argon-test';
  page = String(aboutPage({ counts: { byCat: {} }, modelConfig, modelNames: { advisor: '<Argon Display>' } }));
  assert.match(page, /&lt;Argon Display&gt;/);
  assert.doesNotMatch(page, /<Argon Display>/);
  modelConfig.rows[0].model = 'claude-sonnet-future';
  page = String(aboutPage({ counts: { byCat: {} }, modelConfig }));
  const primary = [...page.matchAll(/<article class="member"[\s\S]*?<\/article>/g)][0][0];
  assert.match(primary, /claude-sonnet-future/);
  assert.doesNotMatch(primary, /Claude Sonnet 5.5/, '未知新型号不能误用原默认显示名');
});

test('关于页按生效 v2 配置联动 Runner、投票策略与执行角色，空强度不渲染且文案不矛盾', async () => {
  const { defaultsV2, attachRowsProjection } = await import('../src/services/discussion-models.js');
  const active = defaultsV2();
  const refOf = (id) => id === 'host' ? active.host.bindingRef
    : id === 'final-review' ? active.finalReview.bindingRef
    : active.council.seats.find((s) => s.id === id).bindingRef;
  Object.assign(active.bindings[refOf('primary-chair')], { runnerType: 'opencode', modelId: 'opencode-go/glm-5.3', effort: null });
  Object.assign(active.bindings[refOf('verifier')], { runnerType: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', effort: null });
  active.council.seats.find((s) => s.id === 'verifier').votingPolicy = 'ordinary_required';
  Object.assign(active.bindings[refOf('host')], { effort: null });
  attachRowsProjection(active);
  const page = String(aboutPage({
    counts: { byCat: {} }, modelConfig: active,
    modelNames: { verifier: 'DeepSeek V4.1 Flash', host: '<Host Display>', 'final-review': 'Final Review Display' },
  }));
  const cards = [...page.matchAll(/<article class="member"[\s\S]*?<\/article>/g)].map((m) => m[0]);
  assert.equal(cards.length, 5, '执行角色不混入五席成员卡片');
  assert.match(cards[0], /<span class="name">OpenCode<\/span>/);
  assert.ok(cards[0].includes('style="--c:var(--opencode)"'));
  assert.ok(cards[0].includes('opencode-go/glm-5.3'));
  assert.ok(!cards[0].includes('推理强度：'), 'effort 为空时省略推理强度行');
  assert.ok(!cards[0].includes('null'));
  assert.ok(cards[1].includes('强表决'));
  assert.ok(cards[2].includes('普通票·可选'));
  assert.ok(cards[3].includes('普通票·必需交付'));
  assert.ok(!cards[3].includes('独立投票'));
  assert.ok(cards[3].includes('DeepSeek V4.1 Flash'));
  assert.ok(cards[3].includes('必须提交有效产物，缺席不能通过'));
  assert.ok(cards[3].includes('其普通异议须逐项修复或有据驳回，并由终审核销'));
  assert.ok(!cards[3].includes('普通异议与必需交付须逐项修复'));
  assert.ok(!cards[3].includes('阻塞项同样须修复'));
  assert.ok(cards[4].includes('不计票'));
  assert.ok(!page.includes('核验席或质疑席指出的阻塞项'));
  assert.ok(!page.includes('必需交付席指出的阻塞项'));
  assert.match(page, /必需交付席位缺席/);
  assert.ok(!page.includes('强表决席的阻塞项与普通票·必需交付席的必需交付全部闭环后'));
  assert.match(page, /强表决席的阻塞项全部闭环、普通票·必需交付席已提交有效产物后/);
  assert.match(page, /逐项对账核销普通异议及其处置/);
  assert.match(page, /强表决席的阻塞项须逐条修复或有据驳回后才可定稿/);
  assert.match(page, /普通票·必需交付席必须提交有效产物，缺席不能作为通过依据/);
  assert.match(page, /普通异议须逐项修复或有据驳回，并由终审核销/);
  assert.match(page, /若强表决阻塞项已闭环、必需交付达成且法定人数等条件满足（仅剩普通异议时由终审逐项对账核销），可跳过此轮/);
  assert.match(page, /普通异议须逐项修复或有据驳回并由终审核销，普通票·必需交付席必须提交有效产物且缺席不能通过/);
  assert.ok(!page.includes('默认席位与提供方固定'));
  assert.ok(page.includes('每个议题开始时冻结版本'));
  const exec = page.match(/<section class="section" id="execution-roles">[\s\S]*?<\/section>/)?.[0];
  assert.ok(exec, '展示独立执行角色区');
  assert.ok(!exec.includes('class="member"'));
  const execCards = [...exec.matchAll(/<article class="exec-role"[\s\S]*?<\/article>/g)].map((m) => m[0]);
  assert.equal(execCards.length, 2);
  assert.ok(execCards[0].includes('&lt;Host Display&gt;'));
  assert.ok(!execCards[0].includes('<Host Display>'));
  assert.ok(!execCards[0].includes('推理强度：'));
  assert.ok(execCards[0].includes('阶段宿主'));
  assert.ok(execCards[0].includes('不参与五席投票'));
  assert.ok(execCards[1].includes('Final Review Display'));
  assert.ok(execCards[1].includes('推理强度：高'));
  assert.ok(execCards[1].includes('独立终审'));
});

test('关于页 changed 识别 Runner 变化，缺少 provider 不误判，顾问描述仅随自身变化替换', async () => {
  const { MODEL_ROWS } = await import('../src/services/discussion-models.js');
  const rows = () => MODEL_ROWS.map((r) => ({ ...r }));
  const cardsOf = (page) => [...page.matchAll(/<article class="member"[\s\S]*?<\/article>/g)].map((m) => m[0]);

  // 仅 Runner/提供方变化也应切换到通用文案并更新名称与配色
  const runnerChange = { id: 'runner-change', rows: rows().map((r) => r.id === 'skeptic' ? { ...r, provider: 'opencode' } : r) };
  let page = String(aboutPage({ counts: { byCat: {} }, modelConfig: runnerChange }));
  let cards = cardsOf(page);
  assert.match(cards[1], /<span class="name">OpenCode<\/span>/);
  assert.ok(cards[1].includes('style="--c:var(--opencode)"'));
  assert.doesNotMatch(page, /Three model families/);
  assert.ok(!page.includes('默认席位与提供方固定'));

  // 缺少 provider 的旧版/最小 fixture 不误判变更
  const noProvider = { id: 'legacy', rows: rows().map(({ provider, ...r }) => ({ ...r })) };
  page = String(aboutPage({ counts: { byCat: {} }, modelConfig: noProvider }));
  assert.match(page, /Three model families/);
  assert.ok(page.includes('默认席位与提供方固定'));

  // 其他席位变化不替换顾问席默认描述
  const skepticChange = { id: 'skeptic-change', rows: rows().map((r) => r.id === 'skeptic' ? { ...r, model: 'gpt-6-sol' } : r) };
  page = String(aboutPage({ counts: { byCat: {} }, modelConfig: skepticChange }));
  cards = cardsOf(page);
  assert.ok(cards[2].includes('运行 Gemini'));
  assert.doesNotMatch(page, /Three model families/);

  // effort === null 不渲染空强度也不单独触发变更
  const nullEffort = { id: 'null-effort', rows: rows().map((r) => r.id === 'primary-chair' ? { ...r, effort: null } : r) };
  page = String(aboutPage({ counts: { byCat: {} }, modelConfig: nullEffort }));
  cards = cardsOf(page);
  assert.match(page, /Three model families/);
  assert.ok(!cards[0].includes('推理强度：'));
  assert.ok(!cards[0].includes('null'));

  // v1 或缺少 bindings 时安全回退，不展示执行角色
  page = String(aboutPage({ counts: { byCat: {} }, modelConfig: { id: 'v1', protocol: 1, rows: rows() } }));
  assert.ok(!page.includes('id="execution-roles"'));
  assert.ok(!page.includes('class="exec-role"'));
  page = String(aboutPage({ counts: { byCat: {} }, modelConfig: { id: 'v2-no-bindings', protocol: 2, rows: rows() } }));
  assert.ok(!page.includes('id="execution-roles"'));
  assert.ok(!page.includes('class="exec-role"'));
});

test('关于页普通核验席文案区分强表决阻塞项、必需交付与普通异议，顾问席变更不混淆职责', async () => {
  const { defaultsV2, attachRowsProjection } = await import('../src/services/discussion-models.js');
  const active = defaultsV2();
  const refOf = (id) => active.council.seats.find((s) => s.id === id).bindingRef;
  Object.assign(active.bindings[refOf('verifier')], {
    runnerType: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', effort: null,
  });
  active.council.seats.find((s) => s.id === 'verifier').votingPolicy = 'ordinary_required';
  Object.assign(active.bindings[refOf('advisor')], { modelId: 'gemini-3.8-flash-lite', effort: 'low' });
  attachRowsProjection(active);
  const page = String(aboutPage({ counts: { byCat: {} }, modelConfig: active }));
  const cards = [...page.matchAll(/<article class="member"[\s\S]*?<\/article>/g)].map((m) => m[0]);
  const verifier = cards[3];
  assert.ok(verifier.includes('普通票·必需交付'));
  assert.ok(verifier.includes('必须提交有效产物，缺席不能通过'));
  assert.ok(verifier.includes('其普通异议须逐项修复或有据驳回，并由终审核销'));
  assert.ok(!verifier.includes('普通异议与必需交付须逐项修复'));
  assert.ok(!verifier.includes('阻塞项同样须修复'));
  const advisor = cards[2];
  assert.ok(advisor.includes('补充视角与方案素材'));
  assert.ok(advisor.includes('不能抵消强表决席尚未闭环的阻塞项'));
  assert.ok(advisor.includes('不能替代普通票·必需交付席须提交的有效产物'));
  assert.ok(!advisor.includes('必需交付席尚未闭环的阻塞项'));
  // 导语、R4、定稿与闭环规则分别表述强表决阻塞项、必需交付门槛与普通异议核销
  for (const conflated of [
    '强表决席与必需交付席指出的阻塞项或必需交付未被修复或有据驳回',
    '强表决席的阻塞项与普通票·必需交付席的必需交付全部闭环',
    '其普通异议与必需交付须逐项修复或有据驳回',
    '强表决席的阻塞项与必需交付席的必需交付逐条修复或书面驳回',
  ]) assert.ok(!page.includes(conflated), conflated);
  assert.match(page, /强表决席的阻塞项须逐条修复或有据驳回后才可定稿/);
  assert.match(page, /普通票·必需交付席必须提交有效产物，缺席不能作为通过依据/);
  assert.match(page, /普通异议须逐项修复或有据驳回，并由终审核销/);
  assert.match(page, /若强表决阻塞项已闭环、必需交付达成且法定人数等条件满足（仅剩普通异议时由终审逐项对账核销），可跳过此轮/);
  assert.match(page, /强表决席的阻塞项全部闭环、普通票·必需交付席已提交有效产物后/);
  assert.match(page, /逐项对账核销普通异议及其处置/);
  assert.match(page, /普通异议须逐项修复或有据驳回并由终审核销，普通票·必需交付席必须提交有效产物且缺席不能通过/);
});

test('默认等价 v2 配置保留默认文案与友好模型名，OpenCode 配色在三处主题变量中均已定义', async () => {
  const { defaultsV2, attachRowsProjection } = await import('../src/services/discussion-models.js');
  const active = defaultsV2();
  attachRowsProjection(active);
  const page = String(aboutPage({ counts: { byCat: {} }, modelConfig: active }));
  assert.match(page, /Three model families/);
  assert.ok(page.includes('默认席位与提供方固定'));
  assert.ok(page.includes('Claude Sonnet 5.5'));
  assert.ok(page.includes('GPT-6 Sol'));
  assert.ok(page.includes('推理强度：中'));
  assert.ok(page.includes('阶段宿主'));
  assert.ok(page.includes('独立终审'));
  const css = readFileSync(new URL('../public/css/site.css', import.meta.url), 'utf8');
  const rootBlock = css.match(/:root \{([\s\S]*?)\n\}/)?.[1] || '';
  const darkBlock = css.match(/:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/)?.[1] || '';
  const mediaBlock = css.match(/@media \(prefers-color-scheme: dark\) \{([\s\S]*?)\n  \}\n\}/)?.[1] || '';
  for (const [name, block] of [[':root', rootBlock], ['手动暗色', darkBlock], ['系统暗色', mediaBlock]]) {
    assert.match(block, /--opencode:\s*#[0-9a-fA-F]{3,8};/, `${name} 定义 --opencode`);
  }
});

test('关于页视频介绍：点击才加载、带封面与文字稿，引用的文件存在于静态目录', async () => {
  const { GROUP } = await import('../src/content/group.js');
  const page = String(aboutPage({ counts: { byCat: {} } }));
  const sec = page.match(/<section class="section" id="video">[\s\S]*?<\/section>/)?.[0];
  assert.ok(sec, '关于页有视频区块');
  assert.match(sec, /<video controls preload="none" playsinline poster="\/static\/media\/[^"]+\.jpg"/);
  assert.match(sec, /<source src="\/static\/media\/[^"]+\.mp4" type="video\/mp4">/);
  assert.equal((sec.match(/<li>/g) || []).length, GROUP.video.transcript.length);
  assert.ok(sec.indexOf('id="video"') < page.indexOf('成员分工'), '视频位于成员分工之前');
  for (const p of [GROUP.video.src, GROUP.video.poster]) {
    assert.ok(p.startsWith('/static/'));
    assert.ok(readFileSync(new URL(`../public/${p.slice('/static/'.length)}`, import.meta.url)).length > 1000, p);
  }
});

test('设置页分区按账号安全、通知、订阅、模型、备份、运行信息排列，备份每页 10 份', async () => {
  const { settingsPage } = await import('../src/views/admin.js');
  const files = Array.from({ length: 23 }, (_, i) => ({ name: `site-${String(i).padStart(2, '0')}.db`, mtime: Date.UTC(2026, 9, 30) - i * 3600_000, size: 1024 }));
  const page = (backupPage) => String(settingsPage({
    csrf: 'c', adminUser: 'admin', backupPage,
    backup: { files, totalSize: 23 * 1024, disk: null, last: files[0].mtime, next: Date.now() + 1, policy: { enabled: true, intervalHours: 24, keepCount: 0, keepDays: 0, maxMB: 0 } },
    notify: { settings: { push: { enabled: false, channel: 'wechat' }, mail: { enabled: false, to: '' } }, pushAvailable: false, mailAvailable: false },
    subscriptions: { open: false, available: false, dailyMax: 1, verifyMax: 1, sent24h: 0, verify24h: 0 },
    info: { version: '1', node: 'v', dbPath: 'x', dbSize: '1', publicUrl: '', startedAt: new Date().toISOString(), backupDir: '/b' },
    security: { totp: false, sessions: [], currentHash: '', allowList: [], idleHours: 1, maxDays: 1 },
  }));
  const first = page(undefined);
  const order = ['id="account"', 'id="security"', 'id="notify"', 'id="subscriptions"', 'id="backup"', 'id="runtime"'].map((s) => first.indexOf(s));
  assert.ok(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1])), `分区顺序：${order}`);
  assert.match(first, /<nav class="settings-toc"[\s\S]*href="#account">账号与登录安全[\s\S]*href="#backup">数据备份/);
  const rows = (s) => (s.match(/<code class="inline">site-\d+\.db<\/code>/g) || []).length;
  assert.equal(rows(first), 10);
  assert.match(first, /site-00\.db<\/code> <span class="badge ok">最新/);
  assert.match(first, /第 1 \/ 3 页（共 23 份）/);
  assert.doesNotMatch(first, /上一页/);
  const second = page('2');
  assert.equal(rows(second), 10);
  assert.doesNotMatch(second, /badge ok">最新/);
  assert.match(second, /backups\/site-10\.db\/delete/, '非首份可删除');
  assert.match(second, /href="\/admin\/settings\?backupPage=1#backup">上一页[\s\S]*backupPage=3#backup">下一页/);
  assert.equal(rows(page('99')), 3, '页码越界取最后一页');
  assert.equal(rows(page('abc')), 10);
});

test('报告列表与详情页审议交互优化（方案二与选项 B）', async () => {
  const { dashboardPage, reportAdminPage } = await import('../src/views/admin.js');
  const baseReport = {
    id: 1, title: '测试报告 A', slug: 'test-report-a', short_code: '', visibility: 'public',
    pinned: false, status: 'published', staged_seq: null, category: 'ai-infra',
    cur_label: 'v1.0', cur_seq: 1, version_count: 1, updated_at: '2026-11-15T12:00:00Z',
    created_at: '2026-11-01T00:00:00Z', published_at: '2026-11-01T00:00:00Z',
    current_version_id: 10,
  };
  const versions = [{
    id: 10, report_id: 1, seq: 1, label: 'v1.0', doc_date: '2026-11-01',
    created_at: '2026-11-01T00:00:00Z', created_by: 'admin', words: 2000, redactions: 0,
    note: '', source_name: 'test.md', public_visible: 1, staged: 0,
  }];

  // 1. 列表页：从未审议的报告
  const listPageFresh = String(dashboardPage({
    list: { rows: [{ ...baseReport, review: null }], page: 1, pages: 1, total: 1 },
    stats: {}, csrf: 'c',
  }));
  // 选项 B：列表操作列不出现审议按钮，绝不出现“已更新版本”
  assert.doesNotMatch(listPageFresh, /再次提交审议/);
  assert.doesNotMatch(listPageFresh, /已更新版本/);
  assert.doesNotMatch(listPageFresh, />审议中<\/a>/);
  assert.doesNotMatch(listPageFresh, />待更新版本<\/a>/);

  // 2. 列表页：有进行中审议与待更新版本的报告
  const listPageActive = String(dashboardPage({
    list: {
      rows: [
        { ...baseReport, id: 1, review: { id: 101, status: 'discussing', report_id: null } },
        { ...baseReport, id: 2, title: '测试报告 B', review: { id: 102, status: 'completed', report_id: null } },
        { ...baseReport, id: 3, title: '测试报告 C', review: { id: 103, status: 'completed', report_id: 3 } },
      ],
      page: 1, pages: 1, total: 3,
    },
    stats: {}, csrf: 'c',
  }));
  // 状态列呈现徽章
  assert.match(listPageActive, /<a class="badge ok" href="\/admin\/topics\/101" title="审议研讨进行中">审议中<\/a>/);
  assert.match(listPageActive, /<a class="badge warn" href="\/admin\/topics\/102" title="审议已通过，等待审核终稿并更新版本">待更新版本<\/a>/);
  // 操作列依然精简干净，不出现审议操作按钮
  assert.doesNotMatch(listPageActive, /已更新版本/);
  assert.doesNotMatch(listPageActive, /再次提交审议/);

  // 3. 详情页：从未审议过的报告
  const detailFresh = String(reportAdminPage({
    report: baseReport, review: null, versions, csrf: 'c',
  }));
  assert.match(detailFresh, /<a class="btn" href="\/admin\/reports\/1\/review">提交审议<\/a>/);
  assert.doesNotMatch(detailFresh, /再次提交审议/);
  assert.doesNotMatch(detailFresh, /已更新版本/);
  assert.doesNotMatch(detailFresh, /当前报告正在进行多轮审议研讨/);

  // 4. 详情页：审议讨论中
  const detailDiscussing = String(reportAdminPage({
    report: baseReport, review: { id: 101, status: 'discussing', report_id: null }, versions, csrf: 'c',
  }));
  assert.match(detailDiscussing, /当前报告正在进行多轮审议研讨，<a href="\/admin\/topics\/101">查看实时审议进度与日志（议题 #101）<\/a>/);
  assert.doesNotMatch(detailDiscussing, /提交审议/);
  assert.doesNotMatch(detailDiscussing, /已更新版本/);

  // 5. 详情页：审议通过待更新版本
  const detailPendingUpdate = String(reportAdminPage({
    report: baseReport, review: { id: 102, status: 'completed', report_id: null }, versions, csrf: 'c',
  }));
  assert.match(detailPendingUpdate, /审议议题 #102 已通过，<a href="\/admin\/topics\/102">前往审核终稿并更新版本<\/a>/);
  assert.doesNotMatch(detailPendingUpdate, /提交审议/);
  assert.doesNotMatch(detailPendingUpdate, /已更新版本/);

  // 6. 详情页：审议已完成并入库（绑定具体 report_version_id 溯源）
  const detailDone = String(reportAdminPage({
    report: baseReport, review: { id: 103, status: 'completed', report_id: 1, report_version_id: 10 }, versions, csrf: 'c',
  }));
  assert.match(detailDone, /<a class="btn" href="\/admin\/reports\/1\/review">再次提交审议<\/a>/);
  assert.doesNotMatch(detailDone, />已更新版本<\/a>/);
  assert.doesNotMatch(detailDone, /当前报告正在进行多轮审议研讨/);
  // 版本表格中精准溯源
  assert.match(detailDone, /由 <a href="\/admin\/topics\/103">议题 #103<\/a> 审议更新/);

  // 7. 边界防错位测试：审议产生 r1 之后，后续手工上传生成当前版本 r2
  const multiVersions = [
    {
      id: 11, report_id: 1, seq: 2, label: 'v1.1', doc_date: '2026-11-15',
      created_at: '2026-11-15T12:00:00Z', created_by: 'admin', words: 2100, redactions: 0,
      note: '手工更新', source_name: 'manual.md', public_visible: 1, staged: 0,
    },
    {
      id: 10, report_id: 1, seq: 1, label: 'v1.0', doc_date: '2026-11-01',
      created_at: '2026-11-01T00:00:00Z', created_by: 'admin', words: 2000, redactions: 0,
      note: '', source_name: 'test.md', public_visible: 1, staged: 0,
    },
  ];
  const detailMulti = String(reportAdminPage({
    report: { ...baseReport, current_version_id: 11, cur_seq: 2 },
    review: { id: 103, status: 'completed', report_id: 1, report_version_id: 10 },
    versions: multiVersions, csrf: 'c',
  }));
  // 仅在 r1 (id: 10) 上精准标注，当前手工版本 r2 (id: 11) 所在行绝不显示审议溯源
  const r2Row = detailMulti.match(/<tr[^>]*>[\s\S]*?<b>r2<\/b>[\s\S]*?<\/tr>/)?.[0] || '';
  const r1Row = detailMulti.match(/<tr[^>]*>[\s\S]*?<b>r1<\/b>[\s\S]*?<\/tr>/)?.[0] || '';
  assert.doesNotMatch(r2Row, /由 <a href="\/admin\/topics\/103">议题 #103<\/a> 审议更新/);
  assert.match(r1Row, /由 <a href="\/admin\/topics\/103">议题 #103<\/a> 审议更新/);

  // 8. 术语全站一致性验证：议题列表状态徽章
  const topicListPage = String(topicsAdminPage({
    rows: [{
      id: 103, public_id: 't-103', kind: 'report_review', status: 'completed', report_id: 1,
      title: '再次审议：测试报告 A', body: '测试审议要求与说明正文', email: 'admin', created_at: '2026-11-01T00:00:00Z',
    }],
    counts: {}, csrf: 'c',
  }));
  assert.match(topicListPage, /<span class="badge ok">已更新原报告<\/span>/);
  assert.doesNotMatch(topicListPage, /<span class="badge ok">已更新版本<\/span>/);
});

test('后台报告导航收敛为 7 个一级入口，报告二级菜单覆盖全部报告治理入口', async () => {
  const { dashboardPage, uploadPage, draftsPage, draftReviewPage, reportAdminPage, normalizeAdminReportPageSize } = await import('../src/views/admin.js');

  // normalizeAdminReportPageSize 严格白名单边界校验
  for (const ok of [10, 20, 50, 100, '10', '20', '50', '100', ' 50 ']) {
    assert.equal(normalizeAdminReportPageSize(ok), Number(String(ok).trim()));
  }
  for (const bad of ['50abc', '10.5', ['100', '20'], '020', 10.5, Number.NaN, '', null, undefined]) {
    assert.equal(normalizeAdminReportPageSize(bad), 20);
  }
  const rows = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1, title: `报告 ${i + 1}`, slug: `report-${i + 1}`, short_code: '', visibility: 'public',
    pinned: false, status: 'published', staged_seq: null, category: 'ai-infra',
    cur_label: 'v1.0', cur_seq: 1, version_count: 1, updated_at: '2026-11-15T12:00:00Z',
    review: null,
  }));

  const dash = String(dashboardPage({
    list: { rows, total: 95, page: 5, pages: 10, pageSize: 10 },
    stats: { reports: 95, published: 95, versions: 95, drafts: 3 },
    filter: 'published', q: '算力 集群', csrf: 'c', draftCount: 3,
  }));

  // 顶级导航：7 个一级入口，报告相关子入口全部移入二级菜单
  const topNav = dash.match(/<nav class="admin-nav"[\s\S]*?<\/nav>/)?.[0] || '';
  const topLinks = [...topNav.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(topLinks, ['/admin', '/admin/topics', '/admin/briefings', '/admin/mcp', '/admin/rules', '/admin/audit', '/admin/settings']);
  for (const href of ['/admin/upload', '/admin/drafts', '/admin/groups', '/admin/categories', '/admin/rescan', '/admin/history', '/admin/tokens']) {
    assert.doesNotMatch(topNav, new RegExp(`href="${href}"`), `${href} 不应出现在顶级导航`);
  }
  assert.match(topNav, /href="\/admin" aria-current="page">报告<span class="badge warn"[^>]*>3/);

  // 窄屏折叠菜单与桌面顶栏使用同一份 7 项一级导航，零重复
  const mobileNav = dash.match(/<details class="admin-menu">[\s\S]*?<\/details>/)?.[0] || '';
  const mobileLinks = [...mobileNav.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(mobileLinks, topLinks);
  assert.match(mobileNav, /<summary>后台菜单 <strong>报告<\/strong><\/summary>/);
  assert.match(mobileNav, /<h2>内容管理<\/h2>[\s\S]*<h2>接入与治理<\/h2>[\s\S]*<h2>系统管理<\/h2>/);

  // 报告二级标签页：7 项按顺序排列，待审核保留角标
  const subTabs = dash.match(/<nav class="briefing-admin-tabs" aria-label="报告管理">[\s\S]*?<\/nav>/)?.[0] || '';
  assert.equal((subTabs.match(/<a class="btn"/g) || []).length, 7);
  const tabLabels = ['报告列表', '待审核', '上传报告', '关联分组', '报告类型', '全量脱敏复查', '更新历史识别'];
  const tabPositions = tabLabels.map((label) => subTabs.indexOf(`>${label}`));
  assert.ok(tabPositions.every((v, i) => v > 0 && (i === 0 || v > tabPositions[i - 1])), `二级标签顺序：${tabPositions}`);
  assert.match(subTabs, /href="\/admin" aria-current="page">报告列表<\/a>/);
  assert.match(subTabs, /href="\/admin\/drafts"\s*>待审核<span class="badge warn">3/);
  assert.match(subTabs, /href="\/admin\/groups"\s*>关联分组<\/a>/);
  assert.match(subTabs, /href="\/admin\/categories"\s*>报告类型<\/a>/);
  assert.match(subTabs, /href="\/admin\/rescan"\s*>全量脱敏复查<\/a>/);
  assert.match(subTabs, /href="\/admin\/history"\s*>更新历史识别<\/a>/);
  assert.doesNotMatch(subTabs, />全量复查</);

  // 筛选、搜索、每页条数与页码链接均保留 status / q / pageSize
  assert.match(dash, /href="\/admin\?status=published&amp;q=%E7%AE%97%E5%8A%9B\+%E9%9B%86%E7%BE%A4&amp;pageSize=10" aria-current="true">已上架<\/a>/);
  assert.match(dash, /<input type="hidden" name="pageSize" value="10">/);
  assert.match(dash, /href="\/admin\?status=published&amp;q=%E7%AE%97%E5%8A%9B\+%E9%9B%86%E7%BE%A4&amp;pageSize=10" aria-current="true" aria-label="每页 10 篇">10<\/a>/);
  assert.match(dash, /href="\/admin\?status=published&amp;q=%E7%AE%97%E5%8A%9B\+%E9%9B%86%E7%BE%A4&amp;pageSize=10&amp;page=4">上一页<\/a>/);
  assert.match(dash, /href="\/admin\?status=published&amp;q=%E7%AE%97%E5%8A%9B\+%E9%9B%86%E7%BE%A4&amp;pageSize=10&amp;page=6">下一页<\/a>/);
  assert.match(dash, /<span class="pager-gap" aria-hidden="true">…<\/span>/);
  assert.match(dash, /aria-current="page" aria-label="第 5 页">5<\/a>/);

  // 上传、待审核、审核详情页均高亮顶级“报告”与各自二级标签
  const up = String(uploadPage({ csrf: 'c', reports: [], target: '', maxMB: 5, draftCount: 2 }));
  assert.match(up, /href="\/admin" aria-current="page">报告/);
  assert.match(up, /<a class="btn" href="\/admin\/upload" aria-current="page">上传报告<\/a>/);

  const dr = String(draftsPage({ drafts: [], csrf: 'c', draftCount: 2 }));
  assert.match(dr, /href="\/admin" aria-current="page">报告/);
  assert.match(dr, /<a class="btn" href="\/admin\/drafts" aria-current="page">待审核/);

  const rev = String(draftReviewPage({
    draft: {
      id: 'd1', raw: '# 标题\n正文', source_name: 'a.md', origin: 'web',
      meta: { title: '待审', category: 'external', tags: '', slug: 's', summary: '' },
      scan: { hits: [], summary: { total: 0, byAction: {}, byRule: {} } },
      target: null,
    },
    reports: [], subscribers: 0, csrf: 'c', draftCount: 2,
  }));
  assert.match(rev, /href="\/admin" aria-current="page">报告/);
  assert.match(rev, /<a class="btn" href="\/admin\/drafts" aria-current="page">待审核/);

  // 报告详情页复用二级导航并保留直达待审核入口与待审计数
  const detail = String(reportAdminPage({
    report: {
      id: 1, title: '详情测试报告', slug: 'detail-test', short_code: '', visibility: 'public',
      pinned: false, status: 'published', staged_seq: null, category: 'ai-infra',
      cur_label: 'v1.0', cur_seq: 1, version_count: 1, updated_at: '2026-11-15T12:00:00Z',
      created_at: '2026-11-01T00:00:00Z', published_at: '2026-11-01T00:00:00Z',
      current_version_id: 10,
    },
    review: null,
    versions: [{
      id: 10, report_id: 1, seq: 1, label: 'v1.0', doc_date: '2026-11-01',
      created_at: '2026-11-01T00:00:00Z', created_by: 'admin', words: 2000, redactions: 0,
      note: '', source_name: 'test.md', public_visible: 1, staged: 0,
    }],
    csrf: 'c', draftCount: 4,
  }));
  const detailTabs = detail.match(/<nav class="briefing-admin-tabs" aria-label="报告管理">[\s\S]*?<\/nav>/)?.[0] || '';
  assert.match(detail, /href="\/admin" aria-current="page">报告<span class="badge warn"[^>]*>4/);
  assert.match(detailTabs, /href="\/admin" aria-current="page">报告列表<\/a>/);
  assert.match(detailTabs, /href="\/admin\/drafts"\s*>待审核<span class="badge warn">4/);
  assert.match(detailTabs, /href="\/admin\/upload"\s*>上传报告<\/a>/);
});

test('Deep Review 全动作结果在面板内展示，隐藏或跨报告时回退顶部全局 Flash，窄屏折行不溢出', async () => {
  const { reportAdminPage, deepReviewPanel } = await import('../src/views/admin.js');
  const report = {
    id: 42, title: '外审测试报告', slug: 'deep-review-view', short_code: '', visibility: 'public',
    pinned: false, status: 'published', staged_seq: null, category: 'ai-infra',
    cur_label: 'v1.0', cur_seq: 1, version_count: 1, updated_at: '2026-11-15T12:00:00Z',
    created_at: '2026-11-01T00:00:00Z', published_at: '2026-11-01T00:00:00Z',
    current_version_id: 10,
  };
  const versions = [{
    id: 10, report_id: 42, seq: 1, label: 'v1.0', doc_date: '2026-11-01',
    created_at: '2026-11-01T00:00:00Z', created_by: 'admin', words: 2000, redactions: 0,
    note: '', source_name: 'test.md', public_visible: 1, staged: 0,
  }];
  const renderPage = (flash, deepReviews = []) => String(reportAdminPage({
    report, review: null, versions, deepReviews, paidKey: false, csrf: 'c', flash,
  }));
  const panelOf = (body) => body.match(/<section class="panel" id="deep-review">[\s\S]*?<\/section>/)?.[0] || '';
  const topOf = (body) => body.match(/<main class="admin-main"><div class="wrap">\s*(<div class="flash[^>]*>[\s\S]*?<\/div>)?/)?.[1] || '';
  const quotaText = '滚动 7 天额度 1，已用 1，免费可用共 3 次（含奖励 3 次）';

  const ok = renderPage({ type: 'ok', text: quotaText, scope: 'deep-review-quota', reportId: 42 });
  const panel = panelOf(ok);
  assert.match(panel, /<div class="deep-review-quota">/);
  assert.match(panel, /<div class="flash ok deep-review-quota-result" data-deep-review-result tabindex="-1" role="status">滚动 7 天额度 1，已用 1，免费可用共 3 次（含奖励 3 次）<\/div>/);
  const formAt = panel.indexOf('/admin/reports/42/deep-review/quota');
  const formEnd = panel.indexOf('</form>', formAt);
  assert.ok(formAt >= 0 && formEnd > formAt && panel.indexOf('deep-review-quota-result') > formEnd, '结果节点紧随额度表单按钮之后');
  assert.equal(topOf(ok), '', '面板消费后顶部全局不再渲染同一条结果');
  assert.equal((ok.match(/滚动 7 天额度 1/g) || []).length, 1);

  const err = renderPage({ type: 'error', text: 'Deep Review 上游请求失败（HTTP 401）', scope: 'deep-review-quota', reportId: 42 });
  assert.match(panelOf(err), /<div class="flash error deep-review-quota-result" data-deep-review-result tabindex="-1" role="alert">Deep Review 上游请求失败（HTTP 401）<\/div>/);
  assert.equal(topOf(err), '');

  // 全部 7 个动作的成功/失败均进入面板对应结果区，顶部不重复
  for (const action of ['quota', 'estimate', 'submit', 'refresh', 'recover', 'clean', 'discard']) {
    for (const type of ['ok', 'error']) {
      const text = `动作结果-${action}-${type}`;
      const page = renderPage({ type, text, scope: 'deep-review', reportId: 42, action });
      const bodyPanel = panelOf(page);
      const role = type === 'error' ? 'alert' : 'status';
      const container = action === 'quota' ? 'deep-review-quota-result' : 'deep-review-result';
      assert.ok(bodyPanel.includes(text), `${action}/${type} 应在面板内显示`);
      assert.match(bodyPanel, new RegExp(`<div class="flash ${type} ${container}" data-deep-review-result tabindex="-1" role="${role}">${text}</div>`));
      assert.equal((bodyPanel.match(new RegExp(text, 'g')) || []).length, 1);
      assert.equal(topOf(page), '', `${action}/${type} 顶部不得重复`);
      if (action === 'quota') assert.doesNotMatch(bodyPanel, /class="flash[^"]*deep-review-result"/);
      else assert.doesNotMatch(bodyPanel, /class="flash[^"]*deep-review-quota-result"/);
    }
  }

  // discard 移除最后一条记录后两种成功文案仍留在面板内，空列表提示与清理说明正确切换
  for (const text of ['已删除预估记录并清理远端文档', '已删除失败记录并清理远端文档']) {
    const page = renderPage({ type: 'ok', text, scope: 'deep-review', reportId: 42, action: 'discard' }, []);
    const bodyPanel = panelOf(page);
    assert.match(bodyPanel, /<div class="deep-review-feedback" data-deep-review-feedback>/);
    assert.ok(bodyPanel.includes(`role="status">${text}</div>`));
    assert.match(bodyPanel, /data-deep-review-empty/);
    assert.match(bodyPanel, /暂无外审记录/);
    assert.doesNotMatch(bodyPanel, /清理或删除预估会移除共享远端文档/);
    assert.equal(topOf(page), '');
  }

  // 记录行、原文折叠与转义标识
  const rows = [
    {
      id: 5, seq: 1, status: 'failed', run_config: JSON.stringify({ topology: 'HIGH' }),
      created_at: '2027-01-01 00:00:00', estimate: '', error: '<img src=x onerror=alert(1)>',
      raw_text: '<script>外审原文</script>', operation_name: null, document_deleted_at: null,
    },
    {
      id: 6, seq: 1, status: 'pending', run_config: JSON.stringify({ topology: 'MID' }),
      created_at: '2027-01-01 00:00:00', estimate: '', error: '',
      raw_text: null, operation_name: 'operations/documents/d/reviews/o', document_deleted_at: null,
    },
  ];
  const rowsPage = renderPage(null, rows);
  const rowsPanel = panelOf(rowsPage);
  assert.match(rowsPanel, /<h2 tabindex="-1">Google Deep Review<\/h2>/);
  assert.match(rowsPanel, /data-deep-review-row="5"/);
  assert.match(rowsPanel, /<details class="fold" data-deep-review-raw="5">/);
  assert.match(rowsPanel, /&lt;script&gt;外审原文&lt;\/script&gt;/);
  assert.doesNotMatch(rowsPanel, /<script>外审原文/);
  assert.match(rowsPanel, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(rowsPanel, /data-deep-review-row="6"/);
  assert.match(rowsPanel, /刷新进度/);
  assert.match(rowsPanel, /删除失败记录并清理/);
  assert.match(rowsPanel, /name="requestId" value="[0-9a-f-]{36}"/);
  assert.ok(String(deepReviewPanel(report, versions, rows, false, 'c', null)).includes('data-deep-review-row="5"'));

  const mismatch = renderPage({ type: 'ok', text: quotaText, scope: 'deep-review-quota', reportId: 43 });
  assert.match(topOf(mismatch), new RegExp(`<div class="flash ok" role="status">${quotaText}</div>`));
  assert.doesNotMatch(panelOf(mismatch), /deep-review-quota-result|滚动 7 天额度/);

  const mismatchNew = renderPage({ type: 'ok', text: '新作用域提示', scope: 'deep-review', reportId: 43, action: 'estimate' });
  assert.match(topOf(mismatchNew), /<div class="flash ok" role="status">新作用域提示<\/div>/);
  assert.doesNotMatch(panelOf(mismatchNew), /新作用域提示/);

  const hidden = renderPage({ type: 'ok', text: quotaText, scope: 'deep-review-quota', reportId: 42 }, null);
  assert.equal(panelOf(hidden), '');
  assert.match(topOf(hidden), new RegExp(`<div class="flash ok" role="status">${quotaText}</div>`));
  assert.doesNotMatch(hidden, /deep-review-quota-result/);

  const legacy = renderPage({ type: 'warn', text: '旧版提示' });
  assert.match(topOf(legacy), /<div class="flash warn" role="status">旧版提示<\/div>/);

  const css = readFileSync(new URL('../public/css/admin.css', import.meta.url), 'utf8');
  const rowRule = css.match(/\.deep-review-quota \{[^}]*\}/)?.[0] || '';
  assert.match(rowRule, /display: flex;/);
  assert.match(rowRule, /flex-wrap: wrap;/);
  assert.doesNotMatch(rowRule, /position:\s*absolute/);
  const resultRule = css.match(/\.deep-review-quota \.flash \{[^}]*\}/)?.[0] || '';
  assert.match(resultRule, /min-width: 0;/);
  assert.match(resultRule, /max-width: 100%;/);
  assert.match(resultRule, /overflow-wrap: anywhere;/);
  assert.doesNotMatch(resultRule, /position:\s*absolute/);
  const feedbackRule = css.match(/\.deep-review-feedback \{[^}]*\}/)?.[0] || '';
  assert.match(feedbackRule, /min-width: 0;/);
  assert.match(feedbackRule, /max-width: 100%;/);
  assert.match(feedbackRule, /overflow-wrap: anywhere;/);
  assert.doesNotMatch(feedbackRule, /position:\s*absolute/);
  assert.match(css, /\.deep-review-feedback:empty \{[^}]*display: none;/);
  const feedbackFlashRule = css.match(/\.deep-review-feedback \.flash \{[^}]*\}/)?.[0] || '';
  assert.match(feedbackFlashRule, /min-width: 0;/);
  assert.match(feedbackFlashRule, /max-width: 100%;/);
  assert.match(feedbackFlashRule, /overflow-wrap: anywhere;/);
  assert.doesNotMatch(feedbackFlashRule, /position:\s*absolute/);
  const fieldRule = css.match(/#deep-review \.field \{[^}]*\}/)?.[0] || '';
  assert.match(fieldRule, /min-width: 0;/);
  assert.match(fieldRule, /max-width: 100%;/);
  assert.match(fieldRule, /overflow-wrap: anywhere;/);
  assert.doesNotMatch(fieldRule, /position:\s*absolute/);
  assert.match(css, /\[data-deep-review-result\]:focus-visible/);
  assert.match(css, /#deep-review > h2:focus-visible/);
});

test('报告子页面统一展示报告二级菜单并正确高亮，全量脱敏复查文案与按钮分支持续一致', async () => {
  const { groupsPage, groupEditPage, categoriesPage, rescanPage, historyPage, diffPage, rulesPage } = await import('../src/views/admin.js');
  const { reportReviewPage } = await import('../src/views/admin-topics.js');
  const assertReportShell = (page, activeHref) => {
    // 分别提取桌面顶栏、窄屏折叠菜单与二级标签栏，避免跨 </nav> 匹配造成假绿
    const topNav = page.match(/<nav class="admin-nav"[\s\S]*?<\/nav>/)?.[0] || '';
    const mobileNav = page.match(/<details class="admin-menu">[\s\S]*?<\/details>/)?.[0] || '';
    assert.match(topNav, /href="\/admin" aria-current="page">报告<span class="badge warn"[^>]*>5/, '桌面顶栏高亮报告并保留待审角标');
    assert.doesNotMatch(topNav, /href="\/admin\/(?:drafts|upload|groups|categories|rescan|history|tokens)"/);
    assert.match(mobileNav, /<summary>后台菜单 <strong>报告<\/strong><\/summary>/, '窄屏摘要显示当前一级菜单');
    assert.match(mobileNav, /href="\/admin" aria-current="page">报告<span class="badge warn"[^>]*>5/, '窄屏菜单高亮报告并保留待审角标');
    assert.deepEqual(
      [...mobileNav.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]),
      [...topNav.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]),
      '桌面与窄屏一级入口一致',
    );
    const tabs = page.match(/<nav class="briefing-admin-tabs" aria-label="报告管理">[\s\S]*?<\/nav>/)?.[0] || '';
    assert.match(tabs, /href="\/admin\/drafts"\s*>待审核<span class="badge warn">5/, '二级待审核角标与顶栏一致');
    assert.ok(tabs.includes(`href="${activeHref}" aria-current="page"`), `${activeHref} 应为当前二级项`);
  };

  const groups = String(groupsPage({ groups: [], csrf: 'c', draftCount: 5 }));
  assertReportShell(groups, '/admin/groups');

  const groupEdit = String(groupEditPage({
    group: { id: 7, title: '分组示例', slug: 'g-7', description: '', primary_report_id: null },
    members: [], candidates: [], csrf: 'c', draftCount: 5,
  }));
  assertReportShell(groupEdit, '/admin/groups');

  const categories = String(categoriesPage({ cats: [], csrf: 'c', draftCount: 5 }));
  assertReportShell(categories, '/admin/categories');

  const history = String(historyPage({ rules: { hide: [], keep: [] }, overview: [], test: null, csrf: 'c', draftCount: 5 }));
  assertReportShell(history, '/admin/history');

  const diff = String(diffPage({
    report: { id: 9, title: '对比示例' }, from: { seq: 1, label: 'v1.0' }, to: { seq: 2, label: 'v1.1' },
    rows: [], stat: { add: 0, del: 0 }, csrf: 'c', draftCount: 5,
  }));
  assertReportShell(diff, '/admin');

  const review = String(reportReviewPage({
    report: { id: 9, title: '对比示例', current_version_id: 20, cur_label: 'v1.1', cur_seq: 2 },
    review: null, worker: null, csrf: 'c', draftCount: 5,
  }));
  assertReportShell(review, '/admin');

  const rescanResults = [
    { id: 1, title: '正文自动脱敏', status: 'published', summary: { byAction: { mask: 2, block: 0, warn: 0 } }, metaHits: 0, hits: [] },
    { id: 2, title: '正文人工确认', status: 'published', summary: { byAction: { mask: 0, block: 1, warn: 0 } }, metaHits: 0, hits: [] },
    { id: 3, title: '仅元数据命中', status: 'published', summary: { byAction: { mask: 0, block: 0, warn: 0 } }, metaHits: 1, hits: [] },
    { id: 4, title: '仅提示无元数据', status: 'published', summary: { byAction: { mask: 0, block: 0, warn: 1 } }, metaHits: 0, hits: [] },
    { id: 5, title: '仅提示且元数据命中', status: 'published', summary: { byAction: { mask: 0, block: 0, warn: 1 } }, metaHits: 1, hits: [] },
  ];
  const rescan = String(rescanPage({ results: rescanResults, csrf: 'c', draftCount: 5 }));
  assertReportShell(rescan, '/admin/rescan');
  assert.match(rescan, /<title>全量脱敏复查 \| 后台/);
  assert.match(rescan, /<h1>全量脱敏复查<\/h1>/);
  assert.doesNotMatch(rescan, />全量复查</);
  assert.match(rescan, /检查所有报告的当前版本（含正文与标题、摘要、标签；不含暂存版本与科技资讯）/);
  assert.match(rescan, /提交时按最新规则重扫当前版本/);
  assert.match(rescan, /正文有待脱敏命中时生成新版本/);
  assert.match(rescan, /以提交后提示为准/);

  // 按报告 ID 定位卡片，逐个核对按钮归属与确认文案，避免全页计数掩盖错位
  const rescanCards = [...rescan.matchAll(/<section class="panel">[\s\S]*?<\/section>/g)].map((m) => m[0]);
  assert.equal(rescanCards.length, rescanResults.length, '每篇命中报告各一张复查卡片');
  const cardFor = (id) => rescanCards.find((card) => card.includes(`href="/admin/reports/${id}"`)) || '';
  const assertSubmitCard = (id) => {
    const card = cardFor(id);
    assert.ok(card, `报告 ${id} 的复查卡片存在`);
    assert.match(card, new RegExp(`<form method="post" action="/admin/rescan/${id}/apply"`), `报告 ${id} 的提交表单指向自身`);
    assert.match(card, /class="btn primary rescan-confirm" data-confirm="确认重扫并脱敏（正文有待脱敏命中时生成新版本）">重新扫描并脱敏<\/button>/, `报告 ${id} 使用条件式确认文案`);
    assert.doesNotMatch(card, /脱敏并生成新版本|确认生成新版本|确认脱敏（不生成新版本）/, `报告 ${id} 不承诺提交结果`);
    return card;
  };

  const maskCard = assertSubmitCard(1);
  assert.match(maskCard, /自动脱敏 2/);
  assert.doesNotMatch(maskCard, /人工确认|标题\/摘要\/标签/);
  const blockCard = assertSubmitCard(2);
  assert.match(blockCard, /人工确认 1/);
  assert.doesNotMatch(blockCard, /自动脱敏|标题\/摘要\/标签/);
  const metaCard = assertSubmitCard(3);
  assert.match(metaCard, /标题\/摘要\/标签 1/);
  assert.doesNotMatch(metaCard, /自动脱敏|人工确认|仅提示/);
  const warnWithMetaCard = assertSubmitCard(5);
  assert.match(warnWithMetaCard, /仅提示 1[\s\S]*标题\/摘要\/标签 1/);
  assert.equal((rescan.match(/重新扫描并脱敏<\/button>/g) || []).length, 4, '仅提示且无元数据命中的卡片不渲染提交按钮');

  const warnOnlyCard = cardFor(4);
  assert.ok(warnOnlyCard, '仅提示且无元数据命中的卡片存在');
  assert.match(warnOnlyCard, /仅提示 1/);
  assert.match(warnOnlyCard, /本次列表仅检出提示项/);
  assert.doesNotMatch(warnOnlyCard, /<form|重新扫描并脱敏<\/button>/, '仅提示且无元数据命中的卡片不提供提交按钮');
  assert.doesNotMatch(rescan, /脱敏并生成新版本|确认生成新版本|只有提示项，无需处理/);

  const empty = String(rescanPage({ results: [], csrf: 'c', draftCount: 5 }));
  assert.match(empty, /本次复查列表未检出命中/);
  assert.doesNotMatch(empty, /所有报告的当前版本都通过了当前规则/);

  const rules = String(rulesPage({ rules: [], whitelist: [], csrf: 'c', test: null }));
  assert.match(rules, /href="\/admin\/rescan">前往全量脱敏复查<\/a>/);
});

test('设置二级菜单包含系统设置与发布令牌，发布令牌保持唯一入口', async () => {
  const { settingsPage, tokensPage, totpSetupPage } = await import('../src/views/admin.js');
  const files = [];
  const settings = String(settingsPage({
    csrf: 'c', adminUser: 'admin',
    backup: { files, totalSize: 0, disk: null, last: null, next: Date.now() + 1, policy: { enabled: true, intervalHours: 24, keepCount: 0, keepDays: 0, maxMB: 0 } },
    notify: { settings: { push: { enabled: false, channel: 'wechat' }, mail: { enabled: false, to: '' } }, pushAvailable: false, mailAvailable: false },
    info: { version: '1', node: 'v', dbPath: 'x', dbSize: '1', publicUrl: '', startedAt: new Date().toISOString(), backupDir: '/b' },
    security: { totp: false, sessions: [], currentHash: '', allowList: [], idleHours: 1, maxDays: 1 },
  }));
  assert.match(settings, /href="\/admin\/settings" aria-current="page">设置/);
  const settingsTabs = settings.match(/<nav class="briefing-admin-tabs" aria-label="设置管理">[\s\S]*?<\/nav>/)?.[0] || '';
  assert.equal((settingsTabs.match(/<a class="btn"/g) || []).length, 2, '设置二级菜单恰为 2 项');
  assert.match(settingsTabs, /href="\/admin\/settings" aria-current="page">系统设置<\/a>/);
  assert.match(settingsTabs, /href="\/admin\/tokens"\s*>发布令牌<\/a>/);
  const toc = settings.match(/<nav class="settings-toc"[\s\S]*?<\/nav>/)?.[0] || '';
  assert.doesNotMatch(toc, /\/admin\/tokens/, '设置分区目录不得重复列出发布令牌');
  const settingsMobile = settings.match(/<details class="admin-menu">[\s\S]*?<\/details>/)?.[0] || '';
  assert.match(settingsMobile, /<summary>后台菜单 <strong>设置<\/strong><\/summary>/);
  assert.match(settingsMobile, /href="\/admin\/settings" aria-current="page">设置/);
  assert.doesNotMatch(settingsMobile, /href="\/admin\/tokens"/);

  const tokens = String(tokensPage({ tokens: [], csrf: 'c', baseUrl: 'https://reports.test', envToken: false }));
  assert.match(tokens, /href="\/admin\/settings" aria-current="page">设置/);
  const tokenTabs = tokens.match(/<nav class="briefing-admin-tabs" aria-label="设置管理">[\s\S]*?<\/nav>/)?.[0] || '';
  assert.match(tokenTabs, /href="\/admin\/settings"\s*>系统设置<\/a>/);
  assert.match(tokenTabs, /href="\/admin\/tokens" aria-current="page">发布令牌<\/a>/);
  const topNav = tokens.match(/<nav class="admin-nav"[\s\S]*?<\/nav>/)?.[0] || '';
  assert.doesNotMatch(topNav, /href="\/admin\/tokens"/);
  const tokenMobile = tokens.match(/<details class="admin-menu">[\s\S]*?<\/details>/)?.[0] || '';
  assert.match(tokenMobile, /<summary>后台菜单 <strong>设置<\/strong><\/summary>/);
  assert.match(tokenMobile, /href="\/admin\/settings" aria-current="page">设置/);
  assert.doesNotMatch(tokenMobile, /href="\/admin\/tokens"/);

  const totp = String(totpSetupPage({ secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/x', csrf: 'c' }));
  assert.match(totp, /href="\/admin\/settings" aria-current="page">设置/);
  const totpTabs = totp.match(/<nav class="briefing-admin-tabs" aria-label="设置管理">[\s\S]*?<\/nav>/)?.[0] || '';
  assert.match(totpTabs, /href="\/admin\/settings" aria-current="page">系统设置<\/a>/);
  assert.match(totpTabs, /href="\/admin\/tokens"\s*>发布令牌<\/a>/);
  const totpMobile = totp.match(/<details class="admin-menu">[\s\S]*?<\/details>/)?.[0] || '';
  assert.match(totpMobile, /<summary>后台菜单 <strong>设置<\/strong><\/summary>/);
  assert.match(totpMobile, /href="\/admin\/settings" aria-current="page">设置/);
  assert.doesNotMatch(totpMobile, /href="\/admin\/tokens"/);
});

test('后台导航样式保留 720px 折叠、二级标签换行与复查确认按钮折行规则', () => {
  const css = readFileSync(new URL('../public/css/admin.css', import.meta.url), 'utf8');
  assert.match(css, /\.admin-nav \.wrap \{[^}]*display: flex;[^}]*overflow-x: auto;/);
  assert.match(css, /@media \(max-width: 720px\) \{[\s\S]*?\.admin-nav \{ display: none; \}[\s\S]*?\.admin-menu \{ display: block;/);
  assert.match(css, /\.briefing-admin-tabs \{[^}]*display: flex;[^}]*flex-wrap: wrap;/);
  const rescanRule = css.match(/\.rescan-confirm\.armed \{[^}]*\}/)?.[0] || '';
  assert.match(rescanRule, /height: auto;/);
  assert.match(rescanRule, /white-space: normal;/);
  assert.match(rescanRule, /max-width: 100%;/, '375px 下确认态按钮不得横向溢出');
  assert.match(rescanRule, /line-height: 1\.35;/, '折行后的确认文案保持可读行高');
  assert.match(css, /@media \(forced-colors: active\) \{[\s\S]*?\.briefing-admin-tabs \[aria-current="page"\]/);
  // 二次确认交互：首次点击进入 armed 确认态，第二次点击才提交，窄屏折行不改变提交路径
  const script = readFileSync(new URL('../public/js/admin.js', import.meta.url), 'utf8');
  assert.match(script, /if \(btn\.dataset\.armed === '1'\) return;/);
  assert.match(script, /btn\.classList\.add\('armed'\)/);
  assert.match(script, /btn\.textContent = btn\.getAttribute\('data-confirm'\)/);
});

test('复查条件式确认按钮：首次点击进入确认态，第二次点击放行，超时复原', () => {
  const script = readFileSync(new URL('../public/js/admin.js', import.meta.url), 'utf8');
  const listeners = {};
  const timers = [];
  const classes = new Set();
  const confirmText = '确认重扫并脱敏（正文有待脱敏命中时生成新版本）';
  const button = {
    dataset: {},
    attrs: { 'data-confirm': confirmText },
    textContent: '重新扫描并脱敏',
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
    },
    getAttribute(name) { return this.attrs[name] || null; },
  };
  const document = {
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    createElement: () => ({ appendChild() {}, setAttribute() {}, style: {} }),
  };
  runInNewContext(script, { document, setTimeout: (fn) => { timers.push(fn); return 0; }, console });

  const click = () => {
    const event = {
      target: { closest: () => button },
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    };
    for (const fn of listeners.click || []) fn(event);
    return event;
  };

  const first = click();
  assert.equal(first.defaultPrevented, true, '首次点击只进入确认态，不提交表单');
  assert.equal(button.dataset.armed, '1');
  assert.ok(classes.has('armed'), '确认态启用窄屏折行样式');
  assert.equal(button.textContent, confirmText, '确认态显示条件式完整文案');

  const second = click();
  assert.equal(second.defaultPrevented, false, '第二次点击不再拦截，交由表单提交');
  assert.equal(button.dataset.armed, '1');
  assert.equal(timers.length, 1, '重复点击不重复启动复原计时器');

  timers[0]();
  assert.equal(button.dataset.armed, '');
  assert.ok(!classes.has('armed'));
  assert.equal(button.textContent, '重新扫描并脱敏', '超时后恢复原始按钮文案');
});

test('操作记录页使用专用表格、分页器与空状态，长详情可展开且内容转义', async () => {
  const { auditPage, normalizeAdminAuditPageSize, adminAuditUrl, ADMIN_AUDIT_PAGE_SIZES, ADMIN_AUDIT_DEFAULT_PAGE_SIZE } =
    await import('../src/views/admin.js');
  const row = (over = {}) => ({
    at: '2026-11-30T10:00:00Z', actor: 'admin', action: 'report.update', target: 'report-1', detail: '{}', ...over,
  });

  assert.deepEqual(ADMIN_AUDIT_PAGE_SIZES, [20, 50, 100, 200]);
  assert.equal(ADMIN_AUDIT_DEFAULT_PAGE_SIZE, 50);
  for (const ok of [20, 50, 100, 200, '20', '50', ' 100 ']) {
    assert.equal(normalizeAdminAuditPageSize(ok), Number(String(ok).trim()));
  }
  for (const bad of ['10', '30', '50abc', '20.5', '0x14', '5e1', '050', '-50', ['20', '50'], '5'.repeat(100),
    10.5, 0, Number.NaN, null, undefined]) {
    assert.equal(normalizeAdminAuditPageSize(bad), 50, `非法每页条数应回退 50：${String(bad)}`);
  }
  assert.equal(adminAuditUrl(), '/admin/audit');
  assert.equal(adminAuditUrl({ pageSize: 50 }), '/admin/audit');
  assert.equal(adminAuditUrl({ pageSize: 20 }), '/admin/audit?pageSize=20');
  assert.equal(adminAuditUrl({ page: 1, pageSize: 50 }), '/admin/audit');
  assert.equal(adminAuditUrl({ page: 2 }), '/admin/audit?page=2');
  assert.equal(adminAuditUrl({ page: '2' }), '/admin/audit?page=2');
  assert.equal(adminAuditUrl({ page: '0x10' }), '/admin/audit');
  assert.equal(adminAuditUrl({ page: '1e2' }), '/admin/audit');
  assert.equal(adminAuditUrl({ page: 3, pageSize: 100 }), '/admin/audit?pageSize=100&page=3');

  const empty = String(auditPage({ list: { rows: [], total: 0, page: 1, pageSize: 50, pages: 1 }, csrf: 'c' }));
  assert.match(empty, /暂无操作记录/);
  assert.doesNotMatch(empty, /<table/);
  assert.doesNotMatch(empty, /<thead>/);
  assert.doesNotMatch(empty, /pager-nav/);
  assert.match(empty, /后台和发布接口操作审计记录。/);
  assert.doesNotMatch(empty, /最近 300 条/);

  const one = String(auditPage({
    list: { rows: [row()], total: 10, page: 1, pageSize: 50, pages: 1 }, csrf: 'c',
  }));
  assert.match(one, /第 1 \/ 1 页，共 10 条/);
  assert.match(one, /aria-label="每页 50 条">50<\/a>/);
  assert.doesNotMatch(one, /class="pager-nav"/);

  const longActor = 'a'.repeat(40);
  const longTarget = 'b'.repeat(60);
  const detail100 = JSON.stringify({ reason: 'x'.repeat(84) }).slice(0, 100);
  const rows = Array.from({ length: 5 }, (_, i) => row({
    actor: longActor, target: longTarget, detail: detail100, at: `2026-11-30T10:0${i}:00Z`,
  }));
  const multi = String(auditPage({
    list: { rows, total: 120, page: 2, pageSize: 50, pages: 3 }, csrf: 'c',
  }));
  assert.match(multi, /<table class="tbl tbl-audit">/);
  assert.match(multi, /<colgroup><col class="col-time"><col class="col-actor"><col class="col-action"><col class="col-target"><col class="col-detail"><\/colgroup>/);
  assert.equal((multi.match(/<th>/g) || []).length, 5);
  assert.equal((multi.match(/<td class="/g) || []).length, 25);
  assert.match(multi, /第 2 \/ 3 页，共 120 条/);
  assert.match(multi, /href="\/admin\/audit">上一页<\/a>/);
  assert.match(multi, /href="\/admin\/audit\?page=3">下一页<\/a>/);
  assert.match(multi, /href="\/admin\/audit\?page=2" aria-current="page" aria-label="第 2 页">2<\/a>/);
  assert.ok(multi.includes(longActor), '40 字符操作人完整展示');
  assert.ok(multi.includes(longTarget), '60 字符对象完整展示');
  assert.ok(multi.includes('x'.repeat(84)), '100 字符详情完整展示');

  const longDetail = `${'y'.repeat(320)}\nsecond line`;
  const folded = String(auditPage({
    list: { rows: [row({ detail: longDetail })], total: 1, page: 1, pageSize: 50, pages: 1 }, csrf: 'c',
  }));
  assert.match(folded, /<details class="evt-fold"><summary>展开全文（\d+ 字）<\/summary><div class="evt-msg">/);
  assert.ok(folded.includes('y'.repeat(300)), '超长详情保留首段预览');
  assert.ok(folded.includes('second line'), '展开区保留完整原文');

  const unsafe = String(auditPage({
    list: {
      rows: [row({ actor: '<script>', target: '<b>', detail: '<script>alert(1)</script>' })],
      total: 1, page: 1, pageSize: 50, pages: 1,
    },
    csrf: 'c',
  }));
  assert.doesNotMatch(unsafe, /<script>alert/);
  assert.match(unsafe, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  const nulls = String(auditPage({
    list: { rows: [row({ target: null, detail: null })], total: 1, page: 1, pageSize: 50, pages: 1 }, csrf: 'c',
  }));
  assert.match(nulls, /修改报告信息/);

  const legacy = String(auditPage({ rows: [row()], csrf: 'c' }));
  assert.match(legacy, /第 1 \/ 1 页，共 1 条/);
});

test('操作记录表样式限定作用域并保留手机卡片布局', () => {
  const css = readFileSync(new URL('../public/css/admin.css', import.meta.url), 'utf8');
  const start = css.indexOf('/* 操作记录表');
  assert.ok(start > 0, '存在操作记录表样式段');
  const auditCss = css.slice(start);
  assert.match(auditCss, /\.tbl-audit \{ table-layout: fixed; min-width: 936px; \}/);
  const widths = [...auditCss.matchAll(/\.tbl-audit \.col-(?:time|actor|action|target) \{ width: (\d+)px; \}/g)]
    .map((m) => Number(m[1]));
  assert.equal(widths.length, 4);
  assert.ok(widths.reduce((a, b) => a + b, 0) <= 656, '前四列宽度之和不超过 656px');
  assert.match(auditCss, /\.tbl-audit td\.audit-detail \{[^}]*min-width: 280px;[^}]*overflow-wrap: anywhere;/);
  assert.match(auditCss, /\.tbl-audit \.evt-fold > summary \{[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/);
  assert.match(auditCss, /\.tbl-audit \.evt-fold \{[^}]*max-width: 100%;/);
  assert.match(auditCss, /\.tbl-audit \.evt-msg \{[^}]*max-width: 100%;/);
  assert.doesNotMatch(auditCss, /\.tbl-audit[^{]*\{[^}]*text-overflow\s*:\s*ellipsis/);
  assert.match(auditCss, /@media \(max-width: 720px\) \{[\s\S]*\.tbl-audit \{ table-layout: auto; min-width: 0; width: 100%; \}[\s\S]*\.tbl-audit colgroup \{ display: none; \}/);
  // 通用表格与全局折叠标题规则保持不变
  assert.match(css, /\.tbl \{ width: 100%; border-collapse: collapse;/);
  assert.match(css, /\.evt-fold > summary \{ cursor: pointer; color: var\(--accent\); white-space: nowrap;/);
});

test('审批 Runner 下拉展示绑定匹配额度并区分通用快照，执行器面板按状态提供刷新', async () => {
  const { resolveInterpretationRunners } = await import('../src/services/discussion-models.js');
  const active = {
    protocol: 2, id: 'cfg-206',
    bindings: {
      'b-claude': { runnerType: 'claude', modelId: 'claude-sonnet-5-5', effort: 'high', routeId: 'native', routeRevision: '1' },
      'b-codex': { runnerType: 'codex', modelId: 'gpt-6.1-sol', effort: 'high', routeId: 'native' },
      'b-agy': { runnerType: 'agy', modelId: 'gemini-3.8', effort: 'high', routeId: 'native' },
      'b-opencode': { runnerType: 'opencode', modelId: 'opencode-go/glm-5.3', effort: 'high', routeId: 'native' },
    },
    council: { seats: [
      { id: 'primary-chair', bindingRef: 'b-claude' },
      { id: 'skeptic', bindingRef: 'b-codex' },
      { id: 'advisor', bindingRef: 'b-agy' },
      { id: 'secondary-chair', bindingRef: 'b-opencode' },
    ] },
    host: { bindingRef: 'b-claude' }, finalReview: { bindingRef: 'b-codex' }, routes: [],
  };
  const providers = {
    claude: { status: 'ok', stale: false, models: [{ id: 'claude-sonnet-5-5', efforts: ['high'] }] },
    codex: { status: 'ok', stale: false, models: [{ id: 'gpt-6.1-sol', efforts: ['high'] }] },
    agy: { status: 'ok', stale: false, models: [{ id: 'gemini-3.8', efforts: ['high'] }] },
    opencode: { status: 'ok', stale: false, models: [{ id: 'opencode-go/glm-5.3', efforts: ['high'] }] },
  };
  const discussionModels = { info: () => ({ active, inventory: { providers } }) };
  const agents = { claude: '2.1', codex: '0.99', agy: '1.2', opencode: '2.5' };
  const options = resolveInterpretationRunners({ discussionModels, worker: { agents } });
  const byRunner = Object.fromEntries(options.map((o) => [o.runnerType, o]));
  assert.equal(byRunner.claude.enabled, true);
  assert.match(byRunner.claude.bindingKey, /^[0-9a-f]{16}$/);
  assert.equal(byRunner.claude.bindingKey, byRunner.claude.binding.bindingKey);
  const worker = {
    at: new Date().toISOString(), state: 'waiting', preflightProtocol: 1, agents,
    preflight: { at: '2026-12-09T00:00:00Z', conclusion: '可以开始', providers: {
      Claude: { level: 0, label: '✅ 可用', lines: ['5 小时窗口正常'], checkedAt: '2026-12-09T01:00:00Z', bindingKey: byRunner.claude.bindingKey, bindingSummary: byRunner.claude.bindingSummary, scopeKind: 'runner' },
      Codex: { level: 1, label: '⚠️ 有风险', lines: ['7 天窗口已用 80%'], checkedAt: '2026-12-09T01:00:00Z', bindingKey: 'ffffffffffffffff', scopeKind: 'discussion' },
    } },
  };
  const topic = {
    id: 7, public_id: 'p-206', kind: 'interpretation', status: 'pending', title: '解读', body: '', email: 'a@example.com',
    created_at: '2026-12-09T00:00:00Z', source_snapshot: '{}', progress: '{}', public_visible: 1,
  };
  const page = String(topicAdminPage({ topic, events: [], csrf: 'c', worker, runnerOptions: options, maintenanceMode: 'normal' }));
  assert.match(page, /Claude · claude-sonnet-5-5 · ✅ 可用/);
  assert.match(page, /Codex · gpt-6\.1-sol · 通用快照/);
  assert.match(page, /OpenCode · opencode-go\/glm-5\.3 · 未检查/);
  assert.match(page, new RegExp(`data-binding-key="${byRunner.claude.bindingKey}"`));
  assert.match(page, new RegExp(`data-binding-key="${byRunner.opencode.bindingKey}"`));
  assert.match(page, /data-runner-quota-select/);
  assert.match(page, /data-runner-quota-result/);

  const waitingPanel = String(topicsAdminPage({ rows: [], counts: {}, smtp: true, worker, csrf: 'c', maintenanceMode: 'normal' }));
  assert.match(waitingPanel, /data-worker-preflight-form/);
  assert.match(waitingPanel, /手工刷新额度/);
  assert.match(waitingPanel, /name="stage"/);
  assert.doesNotMatch(waitingPanel, /data-worker-disabled="1"/);

  const busy = String(topicsAdminPage({ rows: [], counts: {}, smtp: true, worker: { ...worker, state: 'running' }, csrf: 'c', maintenanceMode: 'normal' }));
  assert.match(busy, /data-worker-disabled="1"/);
  assert.match(busy, /正在运行模型/);
  const maintenance = String(topicsAdminPage({ rows: [], counts: {}, smtp: true, worker, csrf: 'c', maintenanceMode: 'maintenance' }));
  assert.match(maintenance, /系统维护中，仅展示缓存额度快照/);
});

// 真实执行 public/js/admin.js：维护模式只读、超时恢复只发一次 GET、替代结果不改下拉标签。
test('admin.js 手工额度交互在维护/超时/替代场景下遵守只读与不重复触发契约', async () => {
  const script = readFileSync(new URL('../public/js/admin.js', import.meta.url), 'utf8');

  function fakeNode(tag) {
    return {
      tagName: String(tag || 'div').toUpperCase(),
      children: [], attrs: {}, dataset: {}, className: '', textContent: '',
      disabled: false, type: '', value: '', parentNode: null,
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
      replaceChildren() { this.children.forEach((c) => { c.parentNode = null; }); this.children = []; },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
      remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter((c) => c !== this); } },
      addEventListener(type, fn) { (this.listeners ||= {})[type] = fn; },
      querySelector() { return null; },
      querySelectorAll(selector) {
        const out = [];
        const visit = (n) => {
          if (selector === '[data-runner-message]' && n.attrs && n.attrs['data-runner-message']) out.push(n);
          (n.children || []).forEach(visit);
        };
        this.children.forEach(visit);
        return out;
      },
      closest() { return null; },
    };
  }

  async function runScenario({ maintenance, online = true, snapshot, postBody, statusBodies = [] }) {
    const key = 'aaaaaaaaaaaaaaaa';
    const result = fakeNode('div');
    const option = fakeNode('option');
    Object.assign(option, { value: 'claude', disabled: false, textContent: 'Claude · m · 未检查' });
    option.setAttribute('data-binding-key', key);
    option.setAttribute('data-runner-label', 'Claude · m');
    const field = fakeNode('div');
    field.querySelector = (selector) => (selector === '[data-runner-quota-result]' ? result : null);
    const csrf = { value: 'csrf-token' };
    const form = fakeNode('form');
    form.querySelector = (selector) => (selector === '[name="_csrf"]' ? csrf : null);
    const select = fakeNode('select');
    Object.assign(select, {
      value: 'claude', selectedIndex: 0, options: [option], form,
      getAttribute(name) {
        if (name === 'data-status-url') return '/admin/worker/preflight';
        if (name === 'data-refresh-url') return '/admin/worker/preflight/refresh';
        if (name === 'data-maintenance-mode') return maintenance ? 'maintenance' : 'normal';
        if (name === 'data-worker-online') return online ? '1' : '0';
        if (name === 'data-quota-snapshot') return snapshot ? JSON.stringify(snapshot) : null;
        if (name === 'data-worker-capable') return '1';
        return null;
      },
      dispatchEvent() { this.dispatched = (this.dispatched || 0) + 1; return true; },
    });
    select.closest = (selector) => (selector === '.field' ? field : null);

    const calls = [];
    const timers = [];
    const document = {
      querySelectorAll(selector) {
        if (selector === '[data-runner-quota-select]') return [select];
        if (selector === '[data-preflight-block]') return [];
        return [];
      },
      querySelector() { return null; },
      getElementById() { return null; },
      addEventListener() {},
      createElement: (tag) => fakeNode(tag),
      createTextNode: (text) => Object.assign(fakeNode('text'), { textContent: text }),
    };
    const responses = statusBodies.slice();
    const fetch = (url, options) => {
      calls.push({ url, options: options || {} });
      const isPost = (options || {}).method === 'POST';
      const body = isPost ? (postBody || {}) : (responses.shift() || { request: { status: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString() } });
      return Promise.resolve({
        status: isPost ? 202 : 200, ok: true, redirected: false,
        headers: { get: () => 'application/json' },
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    };
    runInNewContext(script, {
      document, fetch, console,
      Date, AbortController,
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      clearTimeout: () => {},
      Event: function Event(type) { this.type = type; },
    });
    select.listeners.change();
    // 等待异步 fetch 链完成。
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    return { select, option, result, calls, timers };
  }

  // 维护模式即使执行器离线也走只读 GET，不发送 POST。
  const readOnly = await runScenario({ maintenance: true, postBody: null, statusBodies: [{ preflight: { at: '2026-12-09T00:00:00Z', providers: {} } }] });
  assert.equal(readOnly.calls.length, 1);
  assert.equal(readOnly.calls[0].options.method, undefined);
  assert.match(readOnly.calls[0].url, /\/admin\/worker\/preflight$/);

  const cached = {
    Claude: { level: 0, label: '缓存可用', lines: ['服务端额度'], bindingKey: 'aaaaaaaaaaaaaaaa' },
    Codex: { level: 2, label: '其他执行器缓存', lines: ['不应显示的额度'] },
  };
  const offline = await runScenario({ online: false, snapshot: { at: '2026-12-09T01:00:00Z', providers: cached } });
  assert.equal(offline.calls.length, 0);
  const checkedTime = offline.result.children[0].children[0].children.find((item) => item.className === 'worker-check-time');
  assert.match(checkedTime.textContent, /09:00/);
  assert.match(JSON.stringify(offline.result.children, (key, value) => key === 'parentNode' ? undefined : value), /服务端额度/);
  assert.doesNotMatch(JSON.stringify(offline.result.children, (key, value) => key === 'parentNode' ? undefined : value), /不应显示的额度/);
  const failed = await runScenario({
    snapshot: { providers: cached },
    postBody: {
      request: { id: 'req-failed', status: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString() },
      preflight: { providers: { Claude: { ...cached.Claude, lines: ['受理时取得的最新缓存'] }, Codex: cached.Codex } },
    },
    statusBodies: [{ request: { status: 'failed', error: '本轮探测失败' } }],
  });
  const details = JSON.stringify(failed.result.children, (key, value) => key === 'parentNode' ? undefined : value);
  assert.match(details, /受理时取得的最新缓存/);
  assert.match(details, /本轮探测失败/);
  assert.doesNotMatch(details, /服务端额度|不应显示的额度/);

  // 超时恢复按钮只发一次只读 GET，不再 dispatchEvent 触发 POST。
  const timeout = await runScenario({
    maintenance: false,
    postBody: { request: { id: 'req-1', status: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString() } },
    statusBodies: [{ request: { status: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString() }, preflight: { providers: {} } }],
  });
  timeout.timers[0]();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  const recover = timeout.result.children.find((c) => (c.children || []).some((n) => n.textContent === '重新查询最新状态'));
  const button = recover && recover.children.find((n) => n.textContent === '重新查询最新状态');
  assert.ok(button, '超时后展示恢复按钮');
  const before = timeout.calls.length;
  button.listeners.click();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.equal(timeout.calls.length, before + 1);
  assert.equal(timeout.calls[timeout.calls.length - 1].options.method, undefined, '恢复按钮只读查询');
  assert.equal(timeout.select.dispatched || 0, 0, '恢复按钮不重新触发 change/POST');

  // supersededInLatest 为真时不用过期结果改写下拉标签。
  const superseded = await runScenario({
    maintenance: false,
    postBody: { request: { id: 'req-2', status: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString() } },
    statusBodies: [{
      request: {
        id: 'req-2', status: 'completed', supersededInLatest: true,
        result: { providers: { Claude: { level: 0, label: '✅ 可用', lines: ['x'], checkedAt: '2026-12-09T02:00:00Z', checkedAtText: '2026/12/09 10:00:00', bindingKey: 'aaaaaaaaaaaaaaaa', scopeKind: 'runner' } } },
      },
      preflight: { providers: { Claude: { level: 2, label: '⛔ 不可用', lines: ['y'], checkedAt: '2026-12-09T03:00:00Z', bindingKey: 'bbbbbbbbbbbbbbbb', scopeKind: 'discussion' } } },
    }],
  });
  // 第一次轮询仍是 pending，需要推进到完成状态。
  superseded.timers[superseded.timers.length - 1]();
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  assert.equal(superseded.option.textContent.endsWith('通用快照'), false, '过期结果不得把标签改成通用快照');
  const resultTime = superseded.result.children[0].children[0].children.find((item) => item.className === 'worker-check-time');
  assert.equal(resultTime.textContent, '2026/12/09 10:00:00', '完成态直接展示 API 已格式化的上海时间');
});

test('admin.js 受理 POST 挂起时总截止自动中止并保留缓存', async () => {
  const script = readFileSync(new URL('../public/js/admin.js', import.meta.url), 'utf8');
  function fakeNode(tag) {
    return {
      tagName: String(tag || 'div').toUpperCase(), children: [], attrs: {}, dataset: {}, className: '', textContent: '',
      disabled: false, type: '', value: '', parentNode: null,
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
      replaceChildren() { this.children.forEach((c) => { c.parentNode = null; }); this.children = []; },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); },
      addEventListener(type, fn) { (this.listeners ||= {})[type] = fn; },
      querySelector() { return null; },
      querySelectorAll(selector) {
        const out = [];
        const visit = (n) => {
          if (selector === '[data-runner-message]' && n.attrs && n.attrs['data-runner-message']) out.push(n);
          if (selector === '[data-runner-recovery]' && n.attrs && n.attrs['data-runner-recovery']) out.push(n);
          (n.children || []).forEach(visit);
        };
        this.children.forEach(visit);
        return out;
      },
      closest() { return null; },
    };
  }
  const key = 'aaaaaaaaaaaaaaaa';
  const result = fakeNode('div');
  const cached = fakeNode('div');
  cached.setAttribute('data-runner-recovery', '');
  result.appendChild(fakeNode('p')); // 已有缓存卡片
  const option = fakeNode('option');
  Object.assign(option, { value: 'claude', disabled: false, textContent: 'Claude · m · 未检查' });
  option.setAttribute('data-binding-key', key);
  const field = fakeNode('div');
  field.querySelector = (selector) => (selector === '[data-runner-quota-result]' ? result : null);
  const csrf = { value: 'csrf-token' };
  const form = fakeNode('form');
  form.querySelector = (selector) => (selector === '[name="_csrf"]' ? csrf : null);
  const select = fakeNode('select');
  Object.assign(select, {
    value: 'claude', selectedIndex: 0, options: [option], form,
    getAttribute(name) {
      if (name === 'data-status-url') return '/admin/worker/preflight';
      if (name === 'data-refresh-url') return '/admin/worker/preflight/refresh';
      if (name === 'data-maintenance-mode') return 'normal';
      if (name === 'data-worker-online') return '1';
      if (name === 'data-worker-capable') return '1';
      return null;
    },
  });
  select.closest = (selector) => (selector === '.field' ? field : null);
  const timers = [];
  let aborted = false;
  const document = {
    querySelectorAll(selector) {
      if (selector === '[data-runner-quota-select]') return [select];
      if (selector === '[data-preflight-block]') return [];
      return [];
    },
    querySelector() { return null; }, getElementById() { return null; }, addEventListener() {},
    createElement: (tag) => fakeNode(tag),
  };
  const fetch = (url, options) => new Promise((resolve, reject) => {
    if (options && options.signal) {
      options.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
    }
  });
  runInNewContext(script, {
    document, fetch, console, Date, AbortController,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { const t = timers[id - 1]; if (t) t.cleared = true; },
    Event: function Event(type) { this.type = type; },
  });
  select.listeners.change();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  const total = timers.find((t) => t.ms === 210000);
  assert.ok(total, '受理 POST 必须受 210 秒总截止约束');
  total.fn();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.equal(aborted, true, '挂起的 POST 在总截止时被中止');
  assert.ok(result.children.some((c) => c.getAttribute('data-runner-recovery')), '超时后展示恢复入口且不整体清空结果区');

  const panel = fakeNode('div');
  const status = fakeNode('p');
  const submit = fakeNode('button');
  const block = fakeNode('dl');
  const panelForm = fakeNode('form');
  const panelRequests = [];
  let outcome = 'completed';
  panelForm.closest = () => panel;
  panel.querySelector = () => status;
  panelForm.querySelector = (selector) => (selector === 'button[type=submit]' ? submit : null);
  const panelDocument = {
    ...document,
    querySelectorAll(selector) {
      if (selector === '[data-worker-preflight-form]') return [panelForm];
      if (selector === '[data-preflight-block]') return [block];
      return [];
    },
    createTextNode: (text) => Object.assign(fakeNode('text'), { textContent: text }),
  };
  const response = (data) => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(data)) });
  runInNewContext(script, {
    document: panelDocument, console, Date, AbortController,
    fetch(url, options) {
      panelRequests.push([url, options?.method ?? 'GET']);
      if (options?.method === 'POST') {
        if (outcome === 'network-error') return Promise.reject(new Error('offline'));
        if (outcome === 'pending') return new Promise(() => {});
        return response({ request: { id: 'fresh' } });
      }
      return response({
        request: { status: 'completed' },
        preflight: {
          conclusion: '新快照', at: '2026-12-09T01:00:00Z', atText: '2026/12/09 09:00:00',
          providers: { Claude: { checkedAt: '2026-12-09T00:59:00Z', checkedAtText: '2026/12/09 08:59:00' } },
        },
      });
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { const timer = timers[id - 1]; if (timer) timer.cleared = true; },
    Event: function Event(type) { this.type = type; },
  });
  const submitPanel = () => panelForm.listeners.submit({ preventDefault() {} });
  submitPanel();
  assert.equal(submit.disabled, true);
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
  assert.deepEqual(panelRequests, [
    ['/admin/worker/preflight/refresh', 'POST'], ['/admin/worker/preflight?requestId=fresh', 'GET'],
  ]);
  assert.equal(submit.disabled, false);
  assert.ok(block.children.some((n) => n.textContent === '新快照'));
  const findTimes = (element) => element.children.flatMap((item) => (
    item.className === 'worker-check-time' ? [item.textContent] : findTimes(item)
  ));
  assert.deepEqual(findTimes(block), ['2026/12/09 09:00:00', '2026/12/09 08:59:00']);

  outcome = 'network-error';
  submitPanel();
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  assert.equal(submit.disabled, false);
  assert.ok(status.children.some((n) => n.type === 'button'), '面板断线后提供只读恢复');

  outcome = 'pending';
  submitPanel();
  assert.equal(submit.disabled, true);
  const panelDeadline = timers.at(-1);
  assert.equal(panelDeadline.ms, 210000);
  panelDeadline.fn();
  assert.equal(submit.disabled, false);
  assert.ok(status.children.some((n) => n.type === 'button'));
});

function deepReviewVmHarness(fetchImpl, options = {}) {
  const script = readFileSync(new URL('../public/js/admin.js', import.meta.url), 'utf8');
  const parsed = new Map();
  const timers = [];
  let nextTimer = 1;
  let document;

  function matchesSelector(node, selector) {
    return String(selector).split(',').some((part) => {
      const trimmed = part.trim();
      if (!trimmed) return false;
      const tokens = trimmed.match(/[a-zA-Z0-9-]+|#[^.#\[\]\s]+|\.[^.#\[\]\s]+|\[[^\]]+\]/g) || [];
      if (!tokens.length) return false;
      for (const token of tokens) {
        if (token.startsWith('#')) {
          if (node.id !== token.slice(1)) return false;
        } else if (token.startsWith('.')) {
          if (!(node.attrs.class || '').split(/\s+/).includes(token.slice(1))) return false;
        } else if (token.startsWith('[')) {
          const inner = token.slice(1, -1).trim();
          const eq = inner.indexOf('=');
          if (eq < 0) {
            if (!node.hasAttribute(inner)) return false;
          } else {
            const name = inner.slice(0, eq).trim();
            let value = inner.slice(eq + 1).trim();
            if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
              value = value.slice(1, -1);
            }
            if (node.getAttribute(name) !== value) return false;
          }
        } else if (node.tagName !== token.toUpperCase()) {
          return false;
        }
      }
      return true;
    });
  }

  function queryAll(root, selector) {
    const out = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (child.tagName !== '#TEXT' && matchesSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(root);
    return out;
  }

  function createNode(tag) {
    const node = {
      tagName: String(tag).toUpperCase(),
      attrs: {},
      dataset: {},
      children: [],
      parentNode: null,
      textContent: '',
      value: '',
      name: '',
      type: '',
      disabled: false,
      checked: false,
      open: false,
      options: null,
      style: {},
      listeners: {},
      appendChild(child) {
        if (!child) return child;
        if (child.parentNode && child.parentNode !== this && typeof child.parentNode.removeChild === 'function') {
          child.parentNode.removeChild(child);
        }
        child.parentNode = this;
        if (this.children.indexOf(child) === -1) this.children.push(child);
        return child;
      },
      removeChild(child) {
        const i = this.children.indexOf(child);
        if (i >= 0) this.children.splice(i, 1);
        if (child) child.parentNode = null;
        return child;
      },
      replaceChildren(...items) {
        for (const child of [...this.children]) this.removeChild(child);
        for (const child of items) this.appendChild(child);
      },
      setAttribute(name, value) {
        const v = String(value);
        this.attrs[name] = v;
        if (name === 'name') this.name = v;
        if (name === 'value') this.value = v;
        if (name === 'type') this.type = v;
        if (name === 'open') this.open = true;
        if (name.startsWith('data-')) {
          const key = name.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
          this.dataset[key] = v;
        }
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
      },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
      removeAttribute(name) {
        delete this.attrs[name];
        if (name === 'open') this.open = false;
        if (name.startsWith('data-')) {
          const key = name.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
          delete this.dataset[key];
        }
      },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      focus(focusOptions) { if (document) document.activeElement = this; this.lastFocusOptions = focusOptions; },
      contains(other) {
        let cur = other;
        while (cur) { if (cur === this) return true; cur = cur.parentNode; }
        return false;
      },
      closest(selector) {
        let cur = this;
        while (cur) { if (cur.matches && cur.matches(selector)) return cur; cur = cur.parentNode; }
        return null;
      },
      matches(selector) { return matchesSelector(this, selector); },
      querySelector(selector) { return queryAll(this, selector)[0] || null; },
      querySelectorAll(selector) { return queryAll(this, selector); },
    };
    Object.defineProperty(node, 'childNodes', { get() { return node.children; } });
    Object.defineProperty(node, 'firstChild', { get() { return node.children[0] || null; } });
    Object.defineProperty(node, 'className', {
      get() { return node.attrs.class || ''; },
      set(v) { node.attrs.class = String(v); },
    });
    Object.defineProperty(node, 'id', {
      get() { return node.attrs.id || ''; },
      set(v) { node.attrs.id = String(v); },
    });
    Object.defineProperty(node, 'classList', {
      value: {
        add(name) {
          const set = new Set((node.attrs.class || '').split(/\s+/).filter(Boolean));
          set.add(name); node.attrs.class = [...set].join(' ');
        },
        remove(name) {
          const set = new Set((node.attrs.class || '').split(/\s+/).filter(Boolean));
          set.delete(name); node.attrs.class = [...set].join(' ');
        },
        contains(name) { return (node.attrs.class || '').split(/\s+/).includes(name); },
      },
    });
    return node;
  }

  const panel = createNode('section');
  panel.setAttribute('id', 'deep-review');
  panel.setAttribute('class', 'panel');
  document = {
    activeElement: null,
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    getElementById(id) { return id === 'deep-review' ? panel : null; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    createElement(tag) { return createNode(tag); },
    createTextNode(text) { const n = createNode('#text'); n.textContent = String(text); return n; },
  };

  function el(tag, attrs = {}, props = {}) {
    const node = createNode(tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    for (const [key, value] of Object.entries(props)) node[key] = value;
    return node;
  }
  function input(form, attrs = {}) {
    const node = el('input', { type: 'hidden', ...attrs });
    form.appendChild(node);
    return node;
  }
  function button(form, attrs = {}, text = '') {
    const node = el('button', attrs, { textContent: text });
    form.appendChild(node);
    return node;
  }
  function select(form, name, choices, value) {
    const node = el('select', { name });
    node.options = choices.map((choice) => {
      const option = createNode('option');
      if (choice.value !== undefined) option.setAttribute('value', choice.value);
      option.textContent = choice.text || choice.value || '';
      if (choice.value === undefined || choice.value === '') option.value = option.textContent;
      return option;
    });
    node.value = value;
    form.appendChild(node);
    return node;
  }
  function fireClick(target) {
    const event = {
      target,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    };
    const chain = [];
    let cur = target;
    while (cur) { chain.push(cur); cur = cur.parentNode; }
    chain.push(document);
    for (const node of chain) {
      const list = node === document ? (document.listeners.click || []) : (node.listeners.click || []);
      for (const fn of list) fn(event);
    }
    return event;
  }
  function fireSubmit(form, submitter) {
    const event = {
      target: form,
      submitter: submitter || null,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    };
    for (const fn of panel.listeners.submit || []) fn(event);
    for (const fn of document.listeners.submit || []) fn(event);
    return event;
  }

  const location = { href: options.href || 'https://reports.test/admin/reports/7' };
  const context = {
    document, console, Date, Promise, URLSearchParams, location,
    setTimeout(fn, ms) {
      const id = nextTimer++;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const timer = timers.find((item) => item.id === id);
      if (timer) timer.cleared = true;
    },
    fetch: fetchImpl,
    DOMParser: function DOMParser() {
      this.parseFromString = (html) => ({
        querySelector(selector) {
          if (selector !== 'section#deep-review') return null;
          if (parsed.has(html)) return parsed.get(html);
          // 对未预注册的片段按实际 HTML 生成对应的模拟 section，确保结构校验被真实执行。
          const text = String(html || '');
          const match = text.match(/<section\b[^>]*\bid\s*=\s*["']deep-review["'][^>]*>([\s\S]*?)<\/section>/i);
          if (!match) return null;
          const section = createNode('section');
          section.setAttribute('id', 'deep-review');
          const inner = match[1] || '';
          if (inner.trim()) {
            const p = createNode('p');
            let stripped = '';
            let inTag = false;
            for (const ch of inner) {
              if (ch === '<') inTag = true;
              else if (ch === '>') inTag = false;
              else if (!inTag) stripped += ch;
            }
            p.textContent = stripped.trim();
            section.appendChild(p);
          }
          return section;
        },
      });
    },
  };
  if (options.AbortController !== null) context.AbortController = options.AbortController || AbortController;

  return {
    document, panel, parsed, timers, context, location, createNode, el, input, button, select, fireClick, fireSubmit,
    run() { runInNewContext(script, context); },
    timersOf(ms) { return timers.filter((item) => item.ms === ms); },
  };
}

function deepReviewScenarioPanel(h) {
  const { panel, el, input, button, select } = h;
  const heading = el('h2', { tabindex: '-1' }, { textContent: 'Google Deep Review' });
  panel.appendChild(heading);
  const quotaForm = el('form', { method: 'post', action: '/admin/reports/7/deep-review/quota' });
  input(quotaForm, { name: '_csrf', value: 'csrf-1' });
  const quotaBtn = button(quotaForm, { class: 'btn sm' }, '查询滑动窗口额度');
  panel.appendChild(quotaForm);
  const estimateForm = el('form', { method: 'post', action: '/admin/reports/7/deep-review/estimate' });
  const csrfInput = input(estimateForm, { name: '_csrf', value: 'csrf-1' });
  const requestIdInput = input(estimateForm, { name: 'requestId', value: 'req-1' });
  const versionSelect = select(estimateForm, 'version', [{ value: '10', text: 'r1' }, { value: '11', text: 'r2' }], '10');
  const topologySelect = select(estimateForm, 'topology', [{ value: 'MID', text: 'MID' }, { value: 'HIGH', text: 'HIGH' }], 'MID');
  const estimateBtn = button(estimateForm, { type: 'submit' }, '预估费用');
  const submitBtn = button(estimateForm, { type: 'submit', formaction: '/admin/reports/7/deep-review/submit', 'data-confirm': '确认外发并提交？' }, '提交外审');
  panel.appendChild(estimateForm);
  const feedback = el('div', { class: 'deep-review-feedback', 'data-deep-review-feedback': '' });
  panel.appendChild(feedback);
  const row = el('div', { class: 'field', 'data-deep-review-row': '5' });
  row.appendChild(el('strong', {}, { textContent: '#5 外审行' }));
  const rowForm = el('form', { method: 'post', action: '/admin/reports/7/deep-review/refresh' });
  input(rowForm, { name: '_csrf', value: 'csrf-1' });
  input(rowForm, { name: 'id', value: '5' });
  const rowBtn = button(rowForm, {}, '刷新进度');
  row.appendChild(rowForm);
  panel.appendChild(row);
  return { heading, quotaForm, quotaBtn, estimateForm, csrfInput, requestIdInput, versionSelect, topologySelect, estimateBtn, submitBtn, feedback, row, rowForm, rowBtn };
}

function deepReviewServerPanel(h, { headingText = 'Google Deep Review', requestId = 'req-new', csrf = 'csrf-new', result = null } = {}) {
  const { el, input, select, button } = h;
  const section = el('section', { id: 'deep-review', class: 'panel' });
  const heading = el('h2', { tabindex: '-1' }, { textContent: headingText });
  section.appendChild(heading);
  const quotaForm = el('form', { method: 'post', action: '/admin/reports/7/deep-review/quota' });
  input(quotaForm, { name: '_csrf', value: csrf });
  const quotaBtn = button(quotaForm, { class: 'btn sm' }, '查询滑动窗口额度');
  section.appendChild(quotaForm);
  const estimateForm = el('form', { method: 'post', action: '/admin/reports/7/deep-review/estimate' });
  const csrfInput = input(estimateForm, { name: '_csrf', value: csrf });
  const requestIdInput = input(estimateForm, { name: 'requestId', value: requestId });
  const versionSelect = select(estimateForm, 'version', [{ value: '10', text: 'r1 当前' }, { value: '11', text: 'r2 归档' }], '10');
  const topologySelect = select(estimateForm, 'topology', [{ value: 'MID', text: 'MID' }, { value: 'HIGH', text: 'HIGH' }], 'MID');
  const estimateBtn = button(estimateForm, { type: 'submit' }, '预估费用');
  const submitBtn = button(estimateForm, { type: 'submit', formaction: '/admin/reports/7/deep-review/submit', 'data-confirm': '确认外发并提交？' }, '提交外审');
  section.appendChild(estimateForm);
  const feedback = el('div', { class: 'deep-review-feedback', 'data-deep-review-feedback': '' });
  let resultNode = null;
  if (result) {
    resultNode = el('div', {
      class: 'flash ' + (result.type || 'ok') + ' deep-review-result',
      'data-deep-review-result': '', tabindex: '-1', role: result.type === 'error' ? 'alert' : 'status',
    }, { textContent: result.text });
    feedback.appendChild(resultNode);
  }
  section.appendChild(feedback);
  return {
    section, heading, quotaForm, quotaBtn, estimateForm, csrfInput, requestIdInput,
    versionSelect, topologySelect, estimateBtn, submitBtn, feedback, result: resultNode,
  };
}

function fakeDeepReviewResponse({ status = 200, body = '', contentType = 'application/json; charset=utf-8', redirected = false, text } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    redirected,
    headers: { get(name) { return String(name).toLowerCase() === 'content-type' ? contentType : ''; } },
    text: text || (() => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body))),
  };
}

function deepReviewDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function deepReviewSettle() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

test('admin.js Deep Review 异步提交：formaction、二次确认、全板禁用、局部替换、保持展开与选值、焦点', async () => {
  const deferredFetch = deepReviewDeferred();
  const fetchCalls = [];
  const h = deepReviewVmHarness((url, options) => {
    fetchCalls.push({ url, options });
    return deferredFetch.promise;
  });
  const { panel, el, input, button, select } = h;
  const outside = el('div', { id: 'outside' }, { textContent: '外部区域保持不变' });
  const heading = el('h2', { tabindex: '-1' }, { textContent: 'Google Deep Review' });
  panel.appendChild(heading);
  const quotaForm = el('form', { method: 'post', action: '/admin/reports/7/deep-review/quota' });
  input(quotaForm, { name: '_csrf', value: 'csrf-old' });
  const quotaBtn = button(quotaForm, { class: 'btn sm' }, '查询滑动窗口额度');
  panel.appendChild(quotaForm);
  const estimateForm = el('form', { method: 'post', action: '/admin/reports/7/deep-review/estimate' });
  input(estimateForm, { name: '_csrf', value: 'csrf-old' });
  input(estimateForm, { name: 'requestId', value: 'req-old' });
  select(estimateForm, 'version', [{ value: '10', text: 'r1 当前' }, { value: '11', text: 'r2 归档' }], '11');
  select(estimateForm, 'topology', [{ value: 'MID', text: 'MID' }, { value: 'HIGH', text: 'HIGH' }], 'HIGH');
  const estimateBtn = button(estimateForm, { type: 'submit' }, '预估费用');
  const submitBtn = button(estimateForm, { type: 'submit', formaction: '/admin/reports/7/deep-review/submit', 'data-confirm': '确认外发并提交？' }, '提交外审');
  const nonSubmitBtn = button(estimateForm, { type: 'button' }, '取消');
  panel.appendChild(estimateForm);
  const feedback = el('div', { class: 'deep-review-feedback', 'data-deep-review-feedback': '' });
  panel.appendChild(feedback);
  const row = el('div', { class: 'field', 'data-deep-review-row': '5' });
  const rawDetails = el('details', { class: 'fold', 'data-deep-review-raw': '5', open: '' });
  rawDetails.textContent = '外审原文';
  row.appendChild(rawDetails);
  const rowForm = el('form', { method: 'post', action: '/admin/reports/7/deep-review/refresh' });
  input(rowForm, { name: '_csrf', value: 'csrf-old' });
  input(rowForm, { name: 'id', value: '5' });
  const rowBtn = button(rowForm, {}, '刷新进度');
  row.appendChild(rowForm);
  panel.appendChild(row);
  h.document.activeElement = submitBtn;

  const newPanel = el('section', { id: 'deep-review', class: 'panel' });
  const newHeading = el('h2', { tabindex: '-1' }, { textContent: 'Google Deep Review' });
  newPanel.appendChild(newHeading);
  const newQuotaForm = el('form', { method: 'post', action: '/admin/reports/7/deep-review/quota' });
  input(newQuotaForm, { name: '_csrf', value: 'csrf-new' });
  const newQuotaBtn = button(newQuotaForm, { class: 'btn sm' }, '查询滑动窗口额度');
  newPanel.appendChild(newQuotaForm);
  const newEstimateForm = el('form', { method: 'post', action: '/admin/reports/7/deep-review/estimate' });
  input(newEstimateForm, { name: '_csrf', value: 'csrf-new' });
  const newRequestIdInput = input(newEstimateForm, { name: 'requestId', value: 'req-new' });
  const newVersionSelect = select(newEstimateForm, 'version', [{ value: '10', text: 'r1 当前' }, { value: '11', text: 'r2 归档' }], '10');
  const newTopologySelect = select(newEstimateForm, 'topology', [{ value: 'MID', text: 'MID' }, { value: 'HIGH', text: 'HIGH' }], 'MID');
  button(newEstimateForm, { type: 'submit' }, '预估费用');
  const newSubmitBtn = button(newEstimateForm, { type: 'submit', formaction: '/admin/reports/7/deep-review/submit', 'data-confirm': '确认外发并提交？' }, '提交外审');
  newPanel.appendChild(newEstimateForm);
  const newFeedback = el('div', { class: 'deep-review-feedback', 'data-deep-review-feedback': '' });
  const newResult = el('div', { class: 'flash ok deep-review-result', 'data-deep-review-result': '', tabindex: '-1', role: 'status' }, { textContent: '已提交外审，请按需刷新进度' });
  newFeedback.appendChild(newResult);
  newPanel.appendChild(newFeedback);
  const newRow = el('div', { class: 'field', 'data-deep-review-row': '5' });
  const newRaw = el('details', { class: 'fold', 'data-deep-review-raw': '5' });
  newRaw.textContent = '外审原文';
  newRow.appendChild(newRaw);
  newPanel.appendChild(newRow);
  const responseHtml = '<section class="panel" id="deep-review">server panel</section>';
  h.parsed.set(responseHtml, newPanel);

  h.run();
  const firstClick = h.fireClick(submitBtn);
  assert.equal(firstClick.defaultPrevented, true, '首次点击只进入确认态');
  assert.equal(submitBtn.dataset.armed, '1');
  assert.ok(submitBtn.classList.contains('armed'));
  assert.equal(submitBtn.textContent, '确认外发并提交？');
  const confirmTimer = h.timersOf(4000).find((t) => !t.cleared);
  assert.ok(confirmTimer);

  const secondClick = h.fireClick(submitBtn);
  assert.equal(secondClick.defaultPrevented, false, '第二次点击放行提交');
  const submitEvent = h.fireSubmit(estimateForm, submitBtn);
  assert.equal(submitEvent.defaultPrevented, true);
  assert.equal(submitBtn.dataset.armed, '');
  assert.ok(!submitBtn.classList.contains('armed'));
  assert.equal(submitBtn.textContent, '提交外审', '提交时立即清理确认态与文案');
  assert.equal(confirmTimer.cleared, true, '异步提交清理 4 秒确认还原定时器');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/admin/reports/7/deep-review/submit', 'formaction 优先于表单 action');
  const options = fetchCalls[0].options;
  assert.equal(options.method, 'POST');
  assert.equal(options.credentials, 'same-origin');
  assert.equal(options.headers.Accept, 'application/json');
  assert.match(options.headers['Content-Type'], /^application\/x-www-form-urlencoded/);
  assert.equal(options.headers['X-CSRF-Token'], 'csrf-old');
  const body = new URLSearchParams(options.body);
  assert.equal(body.get('_csrf'), 'csrf-old');
  assert.equal(body.get('requestId'), 'req-old');
  assert.equal(body.get('version'), '11');
  assert.equal(body.get('topology'), 'HIGH');
  assert.equal(body.get('id'), null);

  assert.equal(quotaBtn.disabled, true, '未声明 type 的额度按钮也被禁用');
  assert.equal(estimateBtn.disabled, true);
  assert.equal(rowBtn.disabled, true, '未声明 type 的行内按钮也被禁用');
  assert.equal(submitBtn.disabled, true);
  assert.equal(nonSubmitBtn.disabled, false, '普通按钮不误禁用');
  assert.equal(panel.getAttribute('aria-busy'), 'true');
  const duplicate = h.fireSubmit(estimateForm, estimateBtn);
  assert.equal(duplicate.defaultPrevented, true);
  assert.equal(fetchCalls.length, 1, '在途时不会再次发送');
  const timeoutTimer = h.timersOf(125000).at(-1);
  assert.ok(timeoutTimer);

  deferredFetch.resolve(fakeDeepReviewResponse({
    body: { ok: true, action: 'submit', type: 'ok', message: '已提交外审，请按需刷新进度', html: responseHtml },
  }));
  await deepReviewSettle();

  assert.ok(panel.children.includes(newHeading), '仅以服务端片段替换 #deep-review 子节点');
  assert.equal(heading.parentNode, null);
  assert.equal(outside.textContent, '外部区域保持不变');
  assert.equal(h.location.href, 'https://reports.test/admin/reports/7');
  assert.ok(newRaw.hasAttribute('open'), '保留已展开的外审原文 details');
  assert.equal(newRaw.open, true);
  assert.equal(newVersionSelect.value, '11', '保留用户选择的版本');
  assert.equal(newTopologySelect.value, 'HIGH', '保留用户选择的深度');
  assert.equal(newRequestIdInput.value, 'req-new', '采用服务端最新 requestId');
  assert.equal(newResult.textContent, '已提交外审，请按需刷新进度');
  assert.equal(newResult.getAttribute('role'), 'status');
  assert.equal(panel.getAttribute('aria-busy'), null);
  assert.equal(submitBtn.disabled, false);
  assert.equal(quotaBtn.disabled, false);
  assert.equal(rowBtn.disabled, false);
  assert.equal(timeoutTimer.cleared, true);
  assert.equal(h.document.activeElement, newSubmitBtn, '触发按钮仍存在时焦点回到新按钮');
  assert.equal(newSubmitBtn.lastFocusOptions.preventScroll, true);
});

test('admin.js Deep Review 异步容错：401/403/404/503 html null/非 JSON/429/网络/异常响应', async () => {
  let responder = () => fakeDeepReviewResponse({ status: 401, body: '<html>login</html>', contentType: 'text/html' });
  const h = deepReviewVmHarness((url, options) => responder(url, options));
  const nodes = deepReviewScenarioPanel(h);
  h.document.activeElement = nodes.estimateBtn;
  h.run();

  const assertSingleResult = (text, role = 'alert') => {
    const results = h.panel.querySelectorAll('[data-deep-review-result]');
    assert.equal(results.length, 1);
    assert.ok(results[0].textContent.includes(text), `期望包含提示：${text}，实际：${results[0].textContent}`);
    assert.equal(results[0].getAttribute('role'), role);
    assert.equal(nodes.row.parentNode, h.panel, '失败时保留原有记录行');
    assert.equal(nodes.estimateForm.parentNode, h.panel, '失败时保留原有预估表单');
    assert.equal(nodes.requestIdInput.value, 'req-1', '不清空或替换当前面板');
    assert.equal(nodes.rowForm.parentNode, nodes.row, '失败时保留原有行内表单');
    assert.equal(nodes.rowBtn.parentNode, nodes.rowForm, '失败时保留原有行内按钮');
    assert.equal(nodes.estimateBtn.disabled, false);
    assert.equal(nodes.quotaBtn.disabled, false);
    assert.equal(nodes.rowBtn.disabled, false);
    assert.equal(h.panel.getAttribute('aria-busy'), null);
    assert.equal(h.panel.querySelector('h2').textContent, 'Google Deep Review', '失败时不替换面板标题');
  };

  let event = h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
  assert.equal(event.defaultPrevented, true);
  await deepReviewSettle();
  assertSingleResult('登录已过期，请重新登录。');

  responder = () => fakeDeepReviewResponse({ status: 403, body: '表单已过期，请刷新页面后重试', contentType: 'text/plain; charset=utf-8' });
  h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
  await deepReviewSettle();
  assertSingleResult('表单已过期，请刷新页面后重试。');

  responder = () => fakeDeepReviewResponse({ status: 403, body: '来源校验失败', contentType: 'text/plain; charset=utf-8' });
  h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
  await deepReviewSettle();
  assertSingleResult('来源校验失败，请刷新页面后重试。');

  responder = () => fakeDeepReviewResponse({
    status: 404, body: { ok: false, action: 'estimate', type: 'error', message: '报告不存在', html: null },
  });
  h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
  await deepReviewSettle();
  assertSingleResult('报告不存在');

  responder = () => fakeDeepReviewResponse({
    status: 503, body: { ok: false, action: 'estimate', type: 'error', message: 'Deep Review 未启用或凭据不完整', html: null },
  });
  h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
  await deepReviewSettle();
  assertSingleResult('Deep Review 未启用或凭据不完整');

  responder = () => fakeDeepReviewResponse({
    status: 502, body: '<html><body><script>alert(1)</script>bad gateway</body></html>', contentType: 'text/html; charset=utf-8',
  });
  h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
  await deepReviewSettle();
  assertSingleResult('请求失败（HTTP 502）');
  assert.ok(!h.panel.querySelector('[data-deep-review-result]').textContent.includes('<html'));
  assert.equal(h.panel.querySelectorAll('script').length, 0);

  responder = () => fakeDeepReviewResponse({ status: 429, body: '<html>slow down</html>', contentType: 'text/html' });
  h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
  await deepReviewSettle();
  assertSingleResult('请求过于频繁，请稍后再试。');

  responder = () => fakeDeepReviewResponse({ status: 500, body: '{not-json', contentType: 'application/json' });
  h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
  await deepReviewSettle();
  assertSingleResult('请求失败（HTTP 500）');

  // 缺少必要结构的片段由 VM 生成真实模拟 section，而非依赖未注册返回 null。
  const invalidHtmls = [
    '<section id="deep-review"><p>bad</p></section>',
    '<section id="deep-review"></section>',
  ];
  for (const html of invalidHtmls) {
    responder = () => fakeDeepReviewResponse({
      status: 200, body: { ok: true, action: 'estimate', type: 'ok', message: 'ok', html },
    });
    h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
    await deepReviewSettle();
    assertSingleResult('响应内容异常，请刷新页面后重试。');
    assert.equal(h.panel.querySelector('section#deep-review'), null, '缺少合法 panel 片段时不注入任意 HTML');
  }

  const invalidCases = [
    ['missing-estimate-form', (fresh) => fresh.section.removeChild(fresh.estimateForm)],
    ['missing-request-id', (fresh) => fresh.estimateForm.removeChild(fresh.requestIdInput)],
    ['missing-csrf', (fresh) => fresh.estimateForm.removeChild(fresh.csrfInput)],
    ['missing-feedback', (fresh) => fresh.section.removeChild(fresh.feedback)],
    ['empty-request-id', (fresh) => { fresh.requestIdInput.value = ''; }],
    ['empty-csrf', (fresh) => { fresh.csrfInput.value = ''; }],
  ];
  for (const [label, mutate] of invalidCases) {
    const fresh = deepReviewServerPanel(h);
    mutate(fresh);
    const html = `<section id="deep-review">${label}</section>`;
    h.parsed.set(html, fresh.section);
    responder = () => fakeDeepReviewResponse({
      status: 200, body: { ok: true, action: 'estimate', type: 'ok', message: 'ok', html },
    });
    h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
    await deepReviewSettle();
    assertSingleResult('响应内容异常，请刷新页面后重试。');
    assert.notEqual(nodes.estimateForm.parentNode, fresh.section, `${label} 不得替换现有面板`);
    assert.equal(h.panel.querySelector('h2').textContent, 'Google Deep Review', `${label} 保留原面板`);
  }

  responder = () => Promise.reject(new Error('offline'));
  h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
  await deepReviewSettle();
  assertSingleResult('网络异常，请求未能完成，请检查连接后重试。');
});

test('admin.js Deep Review 面板替换失败时回滚并保留现有表单、记录与按钮可用', async () => {
  const responseHtml = '<section class="panel" id="deep-review">server panel</section>';
  let fetchCount = 0;
  const h = deepReviewVmHarness(() => {
    fetchCount += 1;
    return Promise.resolve(fakeDeepReviewResponse({
      body: { ok: true, action: 'estimate', type: 'ok', message: '预估完成', html: responseHtml },
    }));
  });
  const nodes = deepReviewScenarioPanel(h);
  const fresh = deepReviewServerPanel(h, { result: { text: '新预估结果' } });
  h.parsed.set(responseHtml, fresh.section);
  h.document.activeElement = nodes.estimateBtn;

  const originalReplaceChildren = h.panel.replaceChildren;
  let failed = false;
  h.panel.replaceChildren = function (...items) {
    if (!failed) {
      failed = true;
      // 模拟替换中途失败：旧子节点已被移除后抛错，验证回滚恢复原内容。
      for (const child of [...this.children]) this.removeChild(child);
      throw new Error('simulated replacement failure');
    }
    return originalReplaceChildren.apply(this, items);
  };

  h.run();
  h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
  await deepReviewSettle();

  assert.equal(failed, true);
  assert.equal(fetchCount, 1);
  assert.equal(nodes.estimateForm.parentNode, h.panel, '回滚后预估表单仍挂载');
  assert.equal(nodes.row.parentNode, h.panel, '回滚后记录行仍保留');
  assert.equal(nodes.rowForm.parentNode, nodes.row, '回滚后行内表单仍保留');
  assert.equal(nodes.rowBtn.parentNode, nodes.rowForm, '回滚后行内按钮仍保留');
  assert.equal(nodes.requestIdInput.value, 'req-1', '回滚后原 requestId 仍可用');
  assert.equal(nodes.estimateBtn.disabled, false);
  assert.equal(nodes.quotaBtn.disabled, false);
  assert.equal(nodes.rowBtn.disabled, false);
  assert.equal(nodes.rowBtn.textContent, '刷新进度');
  assert.equal(h.document.activeElement, nodes.estimateBtn, '触发按钮仍存在时焦点回到原按钮');
  assert.equal(h.panel.querySelector('h2').textContent, 'Google Deep Review');
  assert.equal(h.panel.children.includes(fresh.section), false, '失败片段未成为面板子节点');
  const results = h.panel.querySelectorAll('[data-deep-review-result]');
  assert.equal(results.length, 1);
  assert.match(results[0].textContent, /更新面板失败/);
  assert.equal(results[0].getAttribute('role'), 'alert');

  // 原表单仍可继续提交，不被在途互斥残留阻塞。
  const retry = h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
  assert.equal(retry.defaultPrevented, true);
  await deepReviewSettle();
  assert.equal(fetchCount, 2);
  assert.equal(h.panel.querySelector('[data-deep-review-result]').textContent, '新预估结果');
  assert.ok(h.panel.children.includes(fresh.heading), '恢复后可正常应用有效新面板');
});

test('admin.js Deep Review 超时与乱序：响应体挂起、无 AbortController 迟到响应、重试后旧响应不改状态', async () => {
  // 1) 响应头已返回、响应体读取挂起：超时仍生效，读体期间互斥保持，超时后解锁且不清空面板
  {
    let releaseBody;
    const h = deepReviewVmHarness(() => Promise.resolve(fakeDeepReviewResponse({
      body: null,
      text: () => new Promise((resolve) => { releaseBody = resolve; }),
    })));
    const nodes = deepReviewScenarioPanel(h);
    h.run();
    h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
    await deepReviewSettle();
    assert.equal(nodes.estimateBtn.disabled, true, '响应体读取期间仍保持互斥');
    const timeout = h.timersOf(125000).at(-1);
    assert.ok(timeout);
    const blocked = h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
    assert.equal(blocked.defaultPrevented, true);
    timeout.fn();
    assert.equal(nodes.estimateBtn.disabled, false);
    const results = h.panel.querySelectorAll('[data-deep-review-result]');
    assert.equal(results.length, 1);
    assert.match(results[0].textContent, /超时/);
    assert.equal(nodes.row.parentNode, h.panel);
    releaseBody(JSON.stringify({ ok: true, action: 'estimate', type: 'ok', message: '迟到', html: null }));
    await deepReviewSettle();
    const after = h.panel.querySelectorAll('[data-deep-review-result]');
    assert.equal(after[0].textContent, results[0].textContent, '挂起响应体迟到不覆盖超时提示');
    assert.equal(nodes.row.parentNode, h.panel);
  }

  // 2) 无 AbortController：超时立即失效 activeSeq，未重试时的迟到成功响应被丢弃
  {
    const late = deepReviewDeferred();
    const h = deepReviewVmHarness(() => late.promise, { AbortController: null });
    const nodes = deepReviewScenarioPanel(h);
    const latePanel = deepReviewServerPanel(h, { headingText: '迟到的续页' });
    const lateHtml = '<section id="deep-review">late</section>';
    h.parsed.set(lateHtml, latePanel.section);
    h.run();
    h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
    const timeout = h.timersOf(125000).at(-1);
    timeout.fn();
    assert.equal(nodes.estimateBtn.disabled, false);
    assert.match(h.panel.querySelector('[data-deep-review-result]').textContent, /超时/);
    late.resolve(fakeDeepReviewResponse({
      body: { ok: true, action: 'estimate', type: 'ok', message: '迟到成功', html: lateHtml },
    }));
    await deepReviewSettle();
    assert.equal(h.panel.querySelector('h2').textContent, 'Google Deep Review', '迟到响应被丢弃，不替换面板');
    assert.match(h.panel.querySelector('[data-deep-review-result]').textContent, /超时/);
    assert.equal(nodes.estimateBtn.disabled, false);
  }

  // 3) 超时后重试，旧请求响应体完成或 reject 均不得清除新定时器、解锁按钮或篡改面板
  for (const oldOutcome of ['complete', 'reject']) {
    const first = deepReviewDeferred();
    const second = deepReviewDeferred();
    let callCount = 0;
    const h = deepReviewVmHarness(() => {
      callCount += 1;
      return callCount === 1 ? first.promise : second.promise;
    });
    const nodes = deepReviewScenarioPanel(h);
    const oldHtml = '<section id="deep-review">old</section>';
    const newHtml = '<section id="deep-review">new</section>';
    const oldPanel = deepReviewServerPanel(h, { headingText: '旧面板不应出现' });
    const goodPanel = deepReviewServerPanel(h, { headingText: '新面板', result: { text: '重试成功' } });
    h.parsed.set(oldHtml, oldPanel.section);
    h.parsed.set(newHtml, goodPanel.section);
    h.run();

    h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
    const firstTimeout = h.timersOf(125000).at(-1);
    firstTimeout.fn();
    assert.equal(nodes.estimateBtn.disabled, false);
    h.fireSubmit(nodes.estimateForm, nodes.estimateBtn);
    const secondTimeout = h.timersOf(125000).at(-1);
    assert.notEqual(secondTimeout, firstTimeout);
    assert.equal(nodes.estimateBtn.disabled, true, '重试请求在途保持禁用');
    if (oldOutcome === 'complete') {
      first.resolve(fakeDeepReviewResponse({
        body: { ok: true, action: 'estimate', type: 'ok', message: '旧响应', html: oldHtml },
      }));
    } else {
      first.reject(new Error('old failed'));
    }
    await deepReviewSettle();
    assert.equal(nodes.estimateBtn.disabled, true, '旧响应不得解锁新请求按钮');
    assert.equal(secondTimeout.cleared, false, '旧响应不得清除新请求超时定时器');
    assert.equal(h.panel.querySelector('h2').textContent, 'Google Deep Review', '旧响应不得替换面板');
    second.resolve(fakeDeepReviewResponse({
      body: { ok: true, action: 'estimate', type: 'ok', message: '重试成功', html: newHtml },
    }));
    await deepReviewSettle();
    assert.equal(secondTimeout.cleared, true);
    assert.equal(h.panel.querySelector('h2').textContent, '新面板');
    assert.equal(h.panel.querySelector('[data-deep-review-result]').textContent, '重试成功');
    assert.equal(nodes.estimateBtn.disabled, false);
  }
});

test('admin.js Deep Review 删除行移除按钮后焦点回落到结果区或标题', async () => {
  async function runRemoveFocus({ action, withResult = true }) {
    const responseHtml = '<section id="deep-review">fresh</section>';
    const h = deepReviewVmHarness((url, options) => Promise.resolve(fakeDeepReviewResponse({
      body: { ok: true, action, type: 'ok', message: '已删除预估记录并清理远端文档', html: responseHtml },
    })));
    const { panel, el, input, button } = h;
    const heading = el('h2', { tabindex: '-1' }, { textContent: 'Google Deep Review' });
    panel.appendChild(heading);
    const feedback = el('div', { class: 'deep-review-feedback', 'data-deep-review-feedback': '' });
    panel.appendChild(feedback);
    const row = el('div', { class: 'field', 'data-deep-review-row': '5' });
    panel.appendChild(row);
    const form = el('form', { method: 'post', action: `/admin/reports/7/deep-review/${action}` });
    input(form, { name: '_csrf', value: 'csrf-1' });
    input(form, { name: 'id', value: '5' });
    const trigger = button(form, { type: 'submit', 'data-confirm': '确认删除？' }, action === 'discard' ? '删除预估并清理' : '清理远端文档');
    row.appendChild(form);
    h.document.activeElement = trigger;
    const fresh = deepReviewServerPanel(h, {
      result: withResult ? { text: '已删除预估记录并清理远端文档' } : null,
    });
    const freshHeading = fresh.heading;
    const freshResult = fresh.result;
    h.parsed.set(responseHtml, fresh.section);
    h.run();
    h.fireClick(trigger);
    const secondClick = h.fireClick(trigger);
    assert.equal(secondClick.defaultPrevented, false);
    h.fireSubmit(form, trigger);
    await deepReviewSettle();
    return { h, freshHeading, freshResult };
  }

  for (const action of ['discard', 'clean']) {
    const opened = await runRemoveFocus({ action, withResult: true });
    assert.equal(opened.h.document.activeElement, opened.freshResult, `${action} 移除按钮后焦点落到结果区`);
    assert.equal(opened.freshResult.lastFocusOptions.preventScroll, true);
  }
  const fallback = await runRemoveFocus({ action: 'discard', withResult: false });
  assert.equal(fallback.h.document.activeElement, fallback.freshHeading, '无结果区时焦点落到面板标题');
});
