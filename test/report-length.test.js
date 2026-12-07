// 报告正文上限：计数、权限、再审议版本选择、旧任务及执行器接口。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { openDb } from '../src/db.js';
import { undoV22 } from './helpers/undo-migrations.js';
import { buildApp } from '../src/app.js';
import { countReportBodyWords, validReportBodyMaxWords } from '../src/lib/report-length.js';
import { reportLengthField } from '../src/views/report-length.js';

test('正文字数：中文逐字、英文数字按词，计入标题、表格、少数意见和链接文字', () => {
  const doc = '# 报告标题\n\n**版本：v1.0**\n\n> 更新日期：2026-11-10\n\n## 摘要\n\n中文 hello world 123 [来源](https://example.com/a/b) `API`。\n\n| 项目 | 值 |\n|---|---|\n| 成本 | 20 |\n\n## 少数意见\n\n待核。';
  assert.equal(countReportBodyWords(doc), 22);
  assert.equal(countReportBodyWords('---\ntitle: 测试元信息\nversion: v1\n---\n# 报告\n\n正文 hello'), 3);
  assert.equal(countReportBodyWords('# 报告\n\n> 版本 v1.0\n\n更新日期 2026-11-10\n\n正文。'), 2);
});

test('正文字数：按章节层级排除目录、附录、参考文献和更新历史，代码中的假标题不影响正文', () => {
  const doc = '# 报告\n\n## 目录\n\n很多目录文字\n\n## 结论\n\n正文。\n\n```md\n## 附录\n不计代码\n```\n\n~~~mermaid\ngraph LR\nA --> B\n~~~\n\n    缩进代码不计\n\n### 附录 A：例子\n\n不计附录。\n\n#### 子节\n\n更多附录。\n\n## 风险\n\n少数意见。\n\n## References\n\n不计来源。\n\n## 附录 B：证据\n\n不计。\n\n## 更新历史\n\n版本记录。';
  assert.equal(countReportBodyWords(doc), 10);
  assert.equal(countReportBodyWords('# 标题\n\n正文[^a]\n\n[^a]: 脚注参考资料'), 2);
  assert.equal(countReportBodyWords('# 标题\n\n## 附录设计的风险\n\n正文'), 9, '不能把包含“附录”二字的业务标题当作附录');
  assert.equal(countReportBodyWords('# 标题\n\n![图说明不计](https://example.com/image.png) https://example.com/long/url\n\n正文'), 2);
  assert.equal(countReportBodyWords('# 标题\n\n正文\n\n## 9. 附录 A：来源\n\n附录内容'), 2);
});

test('正文字数：成对双语只计 zh 译文，围栏外中文与英文原文分别按原口径处理', () => {
  const doc = '# 标题\n\n中文导语 hello\n\n```en\nEnglish only words\n```\n\n```zh\n中文正文 world\n```\n\n尾部 ending\n';
  assert.equal(countReportBodyWords(doc), 13, '只计 zh 与围栏外正文，不计 en 原文');
  const withFrontMatter = '---\ntitle: 双语\n---\n# 标题\n\n```en\na b\n```\n\n```zh\n中文\n```';
  assert.equal(countReportBodyWords(withFrontMatter), 2);
  const nested = '# 标题\n\n```en\na\n```\n\n```zh\n中文\n\n~~~mermaid\ngraph LR\nA-->B\n~~~\n```';
  assert.equal(countReportBodyWords(nested), 2, 'zh 内的 Mermaid 仍不计字');
  const separated = '# 标题\n\n```en\nEnglish words\n```\n\n隔断\n\n```zh\n中文\n```';
  assert.equal(countReportBodyWords(separated), 2, '配对失效后 en/zh 均不计字');
  const code = '# 标题\n\n正文\n\n```js\nconst x = 1;\n```\n\n~~~mermaid\ngraph LR\nA-->B\n~~~\n';
  assert.equal(countReportBodyWords(code), 2);
});

test('正文字数：排除章节中的双语配对不泄露计字，非法 Front Matter 安全统计原文', () => {
  const doc = '# 标题\n\n正文\n\n## 附录 A：双语\n\n```en\nEnglish\n```\n\n```zh\n附录中文\n```\n';
  assert.equal(countReportBodyWords(doc), 2);
  assert.ok(Number.isSafeInteger(countReportBodyWords('---js\nfoo\n---\n# 标题\n\n正文')));
});

test('上限严格校验：仅允许范围内整数，不接受布尔、数组、小数及指数写法', () => {
  for (const v of [1000, '1000', 5000, 10000, 20000]) assert.ok(validReportBodyMaxWords(v), String(v));
  for (const v of [null, undefined, '', true, [], [1000], {}, 999, 20001, '1000.0', '1e3', 1000.5, Infinity]) {
    assert.equal(validReportBodyMaxWords(v), false, String(v));
  }
  assert.equal(validReportBodyMaxWords(10001, 10000), false);
});

const form = { 'content-type': 'application/x-www-form-urlencoded' };
const auth = { authorization: 'Bearer word-limit-worker' };
async function setup(t) {
  const db = openDb(':memory:');
  const app = buildApp({ db, mailer: { send: async () => {} }, config: {
    siteTitle: '字数测试', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'word-limit-pass',
    sessionSecret: 'word-limit-secret', secureCookies: false, workerToken: 'word-limit-worker', maxUploadMB: 5,
    localConfigPath: '/nonexistent/word-limit.json',
  } });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const login = await app.inject({ method: 'POST', url: '/admin/login', headers: form, payload: 'username=admin&password=word-limit-pass' });
  const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
  const csrf = (await app.inject({ url: '/admin', cookies })).body.match(/name="_csrf" value="([^"]+)"/)[1];
  const post = (url, data = {}) => app.inject({ method: 'POST', url, headers: form, cookies, payload: new URLSearchParams({ _csrf: csrf, ...data }).toString() });
  const seed = (words) => {
    const raw = `# 字数报告\n\n版本：v1.0\n\n更新日期：2026-11-10\n\n${'字'.repeat(words)}\n\n## 附录 A：资料\n\n${'附'.repeat(3000)}`;
    const draft = app.store.createDraft({ sourceName: '字数报告-v1.0.md', raw, actor: 'test', overrides: { target: 'new' } });
    return app.store.commitDraft(draft.id, {}, 'test').report;
  };
  const create = (reportBodyMaxWords) => {
    const t = app.topics.create({ title: '字数议题', body: '说明', email: 'user@example.com', ...(reportBodyMaxWords === undefined ? {} : { reportBodyMaxWords }) }).topic;
    db.run("UPDATE topics SET status = 'pending' WHERE id = :id", { id: t.id });
    return t;
  };
  return { app, db, cookies, post, seed, create };
}

test('前台默认与边界、错误回显、重提及管理员调整，快捷审批保留原值', async (t) => {
  const s = await setup(t);
  const page = await s.app.inject({ url: '/topics/new' });
  assert.match(page.body, /name="reportBodyMaxWords"[^>]*min="1000"[^>]*max="10000"[^>]*value="5000"/);
  for (const value of ['999', '10001', '20000', '1e3', '', '1500.5']) {
    const res = await s.app.inject({ method: 'POST', url: '/topics', headers: form,
      payload: new URLSearchParams({ title: '标题', body: '说明', email: 'u@example.com', reportBodyMaxWords: value }).toString() });
    assert.equal(res.statusCode, 400, value);
    assert.match(res.body, /1000～10000/);
    assert.match(res.body, new RegExp(`value="${value.replace('.', '\\.')}"`));
  }
  for (const value of [1000, 10000]) {
    const res = await s.app.inject({ method: 'POST', url: '/topics', headers: form,
      payload: new URLSearchParams({ title: '标题', body: '说明', email: 'u@example.com', reportBodyMaxWords: value }).toString() });
    assert.equal(res.statusCode, 303);
    assert.equal(s.app.topics.getByPublicId(res.headers.location.split('/')[2]).report_body_max_words, value);
  }
  const a = s.create();
  assert.equal(a.report_body_max_words, 5000);
  const detail = await s.app.inject({ url: `/admin/topics/${a.id}`, cookies: s.cookies });
  assert.match(detail.body, /name="reportBodyMaxWords"[^>]*max="20000"[^>]*value="5000"/);
  await s.post(`/admin/topics/${a.id}/approve`, { reportBodyMaxWords: 20000 });
  assert.equal(s.app.topics.get(a.id).report_body_max_words, 20000);
  s.app.topics.reject(a.id, '请缩短篇幅', 'test', { allowResubmit: true });
  s.app.topics.resubmit(a.public_id, { title: a.title, body: a.body, reportBodyMaxWords: 10000 });
  assert.equal(s.app.topics.get(a.id).report_body_max_words, 10000);
  await s.post(`/admin/topics/${a.id}/approve`);
  assert.equal(s.app.topics.get(a.id).report_body_max_words, 10000);
  for (const value of [999, 20001, '', '1000.5', '1e3']) {
    const b = s.create(1000);
    assert.throws(() => s.app.topics.approve(b.id, 'test', { reportBodyMaxWords: value }), /1000～20000/);
    assert.equal(s.app.topics.get(b.id).status, 'pending');
    s.app.topics.remove(b.id, 'test');
  }
});

test('再次审议：默认正文实际字数，管理员调低只提示；超范围必须明确选择合法值', async (t) => {
  const s = await setup(t);
  for (const words of [1000, 6820, 20000]) {
    const r = s.seed(words);
    const page = await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies });
    assert.match(page.body, new RegExp(`name="reportBodyMaxWords"[^>]*value="${words}"`));
    const topic = s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id }, 'test');
    assert.equal(topic.report_body_max_words, words);
    s.app.topics.cancel(topic.id, 'test');
    const shorter = s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: 1000 }, 'test');
    assert.equal(shorter.report_body_max_words, 1000);
  }
  for (const words of [999, 20001]) {
    const r = s.seed(words);
    const page = await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies });
    assert.match(page.body, /超出可选范围，请明确选择合法上限/);
    assert.match(page.body, /name="reportBodyMaxWords"[^>]*value=""[^>]*required/);
    assert.throws(() => s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id }, 'test'), /明确选择/);
    assert.equal(s.db.get('SELECT COUNT(*) AS n FROM topics WHERE source_report_id = :id', { id: r.id }).n, 0);
    assert.throws(() => s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: '' }, 'test'), /1000～20000/);
    const res = await s.post(`/admin/reports/${r.id}/review`, { version: r.current_version_id, reportBodyMaxWords: 1000 });
    assert.match(res.headers.location, /^\/admin\/topics\//);
  }
  const field = String(reportLengthField({ value: 5000, max: 20000, originalWords: 6820 }));
  assert.match(field, /当前上限小于原报告正文 6820 字/);
  assert.doesNotMatch(field, /data-report-length-warning hidden/);
});

test('再审议字数与实际暂存版本绑定，过时表单不能改取旧版', async (t) => {
  const s = await setup(t);
  const r = s.seed(2000);
  const draft = s.app.store.createDraft({ sourceName: '字数报告-v1.1.md', raw: `# 字数报告\n\n版本：v1.1\n\n${'新'.repeat(3456)}\n\n## 附录\n\n${'附'.repeat(5000)}`, actor: 'test', overrides: { target: r.id } });
  await s.post(`/admin/drafts/${draft.id}/commit`, { target: r.id, title: '字数报告', mode: 'stage' });
  const stagedId = s.app.store.getReport(r.id).staged_version_id;
  assert.ok(stagedId);
  const page = await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies });
  assert.match(page.body, /name="reportBodyMaxWords"[^>]*value="3456"/);
  assert.throws(() => s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: 2000 }, 'test'), /版本已变更/);
  const topic = s.app.topics.createReportReview({ reportId: r.id, versionId: stagedId }, 'test');
  assert.equal(topic.report_body_max_words, 3456);
  assert.equal(topic.source_version_id, stagedId);
});

test('执行器领取/恢复携带同一上限，统一实测与完成接口拒绝超限，附录不计', async (t) => {
  const s = await setup(t);
  const topic = s.create(1000);
  s.app.topics.approve(topic.id, 'test');
  const claimed = (await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: auth })).json();
  assert.equal(claimed.topic.reportBodyMaxWords, 1000);
  const again = (await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: auth })).json();
  assert.equal(again.topic.reportBodyMaxWords, 1000);
  assert.equal((await s.app.inject({ url: `/internal/worker/topics/${topic.id}`, headers: auth })).json().topic.reportBodyMaxWords, 1000);
  const checkUrl = `/internal/worker/topics/${topic.id}/report-length`;
  assert.equal((await s.app.inject({ method: 'POST', url: checkUrl, payload: { markdown: '正文' } })).statusCode, 401);
  const over = `# 标题\n\n${'字'.repeat(1001)}\n\n## 附录\n\n${'附'.repeat(5000)}`;
  const counted = await s.app.inject({ method: 'POST', url: checkUrl, headers: auth, payload: { markdown: over } });
  assert.deepEqual(counted.json(), { bodyWords: 1001, maxWords: 1000, withinLimit: false });
  const complete = (markdown) => s.app.inject({ method: 'POST', url: `/internal/worker/topics/${topic.id}/complete`, headers: auth,
    payload: { markdown, generation: again.maintenanceGeneration, leaseToken: again.leaseToken } });
  assert.match((await complete(over)).body, /超过上限 1000/);
  assert.equal(s.app.topics.get(topic.id).status, 'discussing');
  const exact = over.replace('字'.repeat(1001), '字'.repeat(1000));
  assert.equal((await complete(exact)).statusCode, 200);
  assert.equal(s.app.topics.get(topic.id).result_md, exact, '不得截断或改写正文及附录');
});

test('旧数据库迁移保持 NULL；旧任务审批、重新排队及完成均不追溯套用新限制', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'report-length-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'site.db');
  let db = openDb(path);
  undoV22(db);
  db.setMeta('schema_version', 21);
  for (const status of ['pending', 'queued', 'discussing', 'failed', 'completed']) {
    db.run(`INSERT INTO topics(public_id,title,body,email,status,access_hash,created_at,updated_at) VALUES(:status,'旧题','说明','old@example.com',:status,'hash','2026-11-01','2026-11-01')`, { status });
  }
  db.close();
  db = openDb(path);
  try {
    assert.equal(db.getMeta('schema_version'), '28');
    assert.ok(db.all('SELECT report_body_max_words FROM topics').every((r) => r.report_body_max_words === null));
  } finally { db.close(); }
  const s = await setup(t);
  const topic = s.create();
  s.db.run('UPDATE topics SET report_body_max_words = NULL WHERE id = :id', { id: topic.id });
  await s.post(`/admin/topics/${topic.id}/approve`, { reportBodyMaxWords: '' });
  assert.equal(s.app.topics.get(topic.id).report_body_max_words, null);
  const claim = (await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: auth })).json();
  assert.equal(claim.topic.reportBodyMaxWords, null);
  s.app.topics.fail(topic.id, '旧任务中断', { generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken });
  s.app.topics.requeue(topic.id, 'test');
  const resumed = (await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: auth })).json();
  assert.equal(resumed.topic.reportBodyMaxWords, null);
  const markdown = `# 旧报告\n\n${'字'.repeat(20001)}`;
  const done = await s.app.inject({ method: 'POST', url: `/internal/worker/topics/${topic.id}/complete`, headers: auth,
    payload: { markdown, generation: resumed.maintenanceGeneration, leaseToken: resumed.leaseToken } });
  assert.equal(done.statusCode, 200);
});

test('页面缩短提示随输入更新，提示不阻止提交', () => {
  let update;
  const warning = { hidden: true };
  const input = { value: '5000', validity: { valid: true }, form: { querySelector: () => warning },
    getAttribute: () => '6820', addEventListener: (name, fn) => { if (name === 'input') update = fn; } };
  const empty = [];
  runInNewContext(readFileSync(new URL('../public/js/admin.js', import.meta.url), 'utf8'), {
    document: { querySelectorAll: (q) => q === '[data-report-length-original]' ? [input] : empty,
      querySelector: () => null, getElementById: () => null, addEventListener: () => {} },
    window: { addEventListener: () => {} },
  });
  assert.equal(warning.hidden, false);
  input.value = '6820'; update(); assert.equal(warning.hidden, true);
  input.value = ''; update(); assert.equal(warning.hidden, true);
});
