// 报告再审议：后台任务、输入快照、审批终稿与原报告版本更新的边界。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { deepReviewConfig } from '../src/config.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { UserError } from '../src/services/store.js';
import { PRE_RESEARCH_MAX_BYTES } from '../src/lib/pre-research.js';

const worker = { authorization: 'Bearer review-worker' };
const form = { 'content-type': 'application/x-www-form-urlencoded' };

async function setup(t, extra = {}, deepReviewFetch, wrapDb = null) {
  const rawDb = openDb(':memory:');
  const db = wrapDb ? wrapDb(rawDb) : rawDb;
  const sent = [];
  const app = buildApp({ db, deepReviewFetch, mailer: { send: async (m) => sent.push(m) }, config: {
    siteTitle: '测试站点', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'review-pass',
    sessionSecret: 'test-secret', secureCookies: false, workerToken: 'review-worker', maxUploadMB: 5,
    localConfigPath: '/nonexistent/review-config.json', ...extra,
  } });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const login = await app.inject({ method: 'POST', url: '/admin/login', headers: form, payload: 'username=admin&password=review-pass' });
  const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
  const dashboard = await app.inject({ url: '/admin', cookies });
  const csrf = dashboard.body.match(/name="_csrf" value="([^"]+)"/)[1];
  const post = (url, data = {}) => app.inject({ method: 'POST', url, headers: form, cookies, payload: new URLSearchParams({ _csrf: csrf, ...data }).toString() });
  // 后台业务错误采用 303 + flash，核对实际提示，避免把重定向误当成成功。
  const denied = async (request, pattern) => {
    const res = await request;
    assert.equal(res.statusCode, 303);
    const page = await app.inject({ url: res.headers.location, cookies: { ...cookies, ...Object.fromEntries(res.cookies.map((c) => [c.name, c.value])) } });
    assert.match(page.body, pattern);
  };
  const seed = (title = '原报告', opts = {}) => {
    const draft = app.store.createDraft({ sourceName: `${title}-v2.3.md`, raw: `# ${title}\n\n> 版本：v2.3\n\n原报告正文。`,
      actor: 'test', overrides: { target: 'new', category: 'external', tags: '原标签', ...opts } });
    return app.store.commitDraft(draft.id, { publish: true, password: opts.visibility === 'private' ? 'private-pass' : undefined }, 'test').report;
  };
  const submit = (r, body = '') => post(`/admin/reports/${r.id}/review`, { version: r.current_version_id, body, reportBodyMaxWords: 1000 });
  const finish = async (id, markdown = '# 原报告\n\n> 版本：v2.4\n\n经审议修订的正文。') => {
    const claim = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
    const c = claim.json();
    assert.equal(c.topic.id, id);
    const done = await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/complete`, headers: worker,
      payload: { markdown, title: '原报告', summary: '新版摘要', generation: c.maintenanceGeneration, leaseToken: c.leaseToken } });
    assert.equal(done.statusCode, 200);
    return c;
  };
  return { app, db, sent, cookies, csrf, post, seed, submit, finish, denied };
}

test('后台报告再审议：完整快照、通过后更新原报告、保留归档与元数据，可再次审议', async (t) => {
  const s = await setup(t, { publicUrl: '' }); // 内部任务不依赖发信配置。
  const r = s.seed('原报告', { visibility: 'private' });
  const original = s.app.store.getVersionById(r.current_version_id);
  const adminPage = await s.app.inject({ url: '/admin', cookies: s.cookies });
  assert.equal(adminPage.statusCode, 200);
  assert.doesNotMatch(adminPage.body, /提交审议/, '选项 B：列表页操作列收敛，不再展示审议按钮');

  const detailPage = await s.app.inject({ url: `/admin/reports/${r.id}`, cookies: s.cookies });
  assert.equal(detailPage.statusCode, 200);
  assert.match(detailPage.body, />提交审议<\/a>/, '首次审议前详情页操作栏展示“提交审议”');

  const reviewFormPage = await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies });
  assert.equal(reviewFormPage.statusCode, 200);
  assert.match(reviewFormPage.body, /再次提交审议/);
  const submitted = await s.submit(r, '重点核实成本与来源');
  assert.equal(submitted.statusCode, 303);
  const topic = s.db.get('SELECT * FROM topics');
  assert.equal(topic.status, 'queued');
  assert.equal(topic.kind, 'report_review');
  assert.equal(topic.source_version_id, r.current_version_id);
  assert.equal(topic.report_id, null, '未更新前不冒充已上架结果');
  const snapshot = JSON.parse(topic.source_snapshot);
  assert.equal(snapshot.markdown, original.content);
  assert.equal(snapshot.label, 'v2.3');
  assert.equal(snapshot.seq, 1);
  await s.denied(s.submit(r), /该报告已有审议/);
  await s.denied(s.post(`/admin/topics/${topic.id}/publish`), /议题讨论完成后/);
  const info = await s.app.inject({ url: `/internal/worker/topics/${topic.id}`, headers: worker });
  assert.deepEqual(info.json().topic.review, snapshot);
  await s.finish(topic.id);
  assert.equal(s.app.store.getReport(r.id).current_version_id, r.current_version_id, '通过不直接改已发布报告');
  const dashboard = await s.app.inject({ url: '/admin', cookies: s.cookies });
  assert.match(dashboard.body, /待更新版本/);
  const p = await s.post(`/admin/topics/${topic.id}/publish`);
  assert.match(p.headers.location, /^\/admin\/drafts\//);
  assert.equal((await s.post(`/admin/topics/${topic.id}/publish`)).headers.location, p.headers.location, '重复点击采用同一终稿');
  const id = p.headers.location.split('/').pop();
  const draft = s.app.store.getDraft(id);
  assert.equal(draft.target_report_id, r.id);
  assert.equal(draft.meta.category, 'external');
  const reviewPage = await s.app.inject({ url: p.headers.location, cookies: s.cookies });
  assert.match(reviewPage.body, /审议已通过/);
  assert.ok(!reviewPage.body.includes('编辑原文后重新检查'));
  await s.denied(s.post(`/admin/drafts/${id}/content`, { raw: '# 未审议的新内容' }), /审议终稿不能直接改写/);
  const committed = await s.post(`/admin/drafts/${id}/commit`, { target: r.id, title: '原报告', summary: '新版摘要', category: 'external', tags: '原标签' });
  assert.equal(committed.statusCode, 303);
  const current = s.app.store.getReport(r.id);
  assert.equal(current.cur_seq, 2);
  assert.equal(current.cur_label, 'v2.4');
  assert.equal(current.version_count, 2);
  for (const key of ['id', 'slug', 'visibility', 'password_hash', 'status', 'category', 'tags']) assert.equal(current[key], r[key], key);
  assert.equal(s.app.store.getVersionById(original.id).content, original.content);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM reports').n, 1);
  assert.equal(s.app.topics.get(topic.id).report_id, r.id);
  assert.equal((await s.post(`/admin/topics/${topic.id}/publish`)).headers.location, `/admin/reports/${r.id}`);
  assert.equal(s.app.store.getReport(r.id).cur_seq, 2, '再次应用不生成重复版本');
  await new Promise((ok) => setImmediate(ok));
  assert.equal(s.sent.length, 0, '未启用管理员邮件时，内部任务不向提交人发送邮件');
  const second = await s.submit(current);
  assert.equal(second.statusCode, 303);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM topics').n, 2, '再次审议使用新任务，保留上次记录');
});

test('报告再审议草稿丢弃不写入议题废弃标记', async (t) => {
  const s = await setup(t);
  const r = s.seed('再审议来源报告');
  const submitted = await s.submit(r, '核实结论');
  assert.equal(submitted.statusCode, 303);
  const topic = s.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  await s.finish(topic.id);
  const p = await s.post(`/admin/topics/${topic.id}/publish`);
  assert.match(p.headers.location, /^\/admin\/drafts\//);
  const draftId = p.headers.location.split('/').pop();
  assert.equal(s.db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id: topic.id }).draft_discarded_at, null);
  const discarded = await s.post(`/admin/drafts/${draftId}/discard`);
  assert.equal(discarded.statusCode, 303);
  assert.equal(s.app.store.getDraft(draftId), null);
  const after = s.db.get('SELECT * FROM topics WHERE id = :id', { id: topic.id });
  assert.equal(after.kind, 'report_review');
  assert.equal(after.draft_discarded_at, null, 'report_review 丢弃不写废弃标记');
  assert.ok(s.db.get("SELECT 1 AS x FROM audit WHERE action = 'draft.discard'"));
});

test('再审议领取附带只读双语预处理结果，GET 与数据库快照保持完整原稿', async (t) => {
  const s = await setup(t);
  const raw = '# 双语报告\n\n> 版本：v2.3\n\n中文导语。\n\n```en\nEnglish body.\n```\n\n```zh\n中文正文。\n```\n\n中文结尾。';
  const draft = s.app.store.createDraft({ sourceName: '双语报告-v2.3.md', raw, actor: 'test', overrides: { target: 'new', category: 'external' } });
  const r = s.app.store.commitDraft(draft.id, { publish: true }, 'test').report;
  await s.submit(r, '重点核对英文原文');
  const topic = s.db.get("SELECT * FROM topics WHERE kind = 'report_review'");
  const snapshot = JSON.parse(topic.source_snapshot);
  const claim = (await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
  assert.equal(claim.topic.id, topic.id);
  const bilingual = claim.topic.review.bilingual;
  assert.equal(bilingual.detected, true);
  assert.equal(bilingual.stripped, true);
  assert.match(bilingual.markdown, /中文导语。/);
  assert.match(bilingual.markdown, /English body\./);
  assert.doesNotMatch(bilingual.markdown, /中文正文。/);
  assert.match(bilingual.markdown, /中文结尾。/);
  const info = await s.app.inject({ url: `/internal/worker/topics/${topic.id}`, headers: worker });
  assert.deepEqual(info.json().topic.review, snapshot);
  assert.equal(s.app.topics.get(topic.id).source_snapshot, topic.source_snapshot);
});

test('再审议完成取消重排后重领沿用同一双语预处理输入', async (t) => {
  const s = await setup(t);
  const raw = '# 双语报告\n\n> 版本：v2.3\n\n中文导语。\n\n```en\nEnglish body.\n```\n\n```zh\n中文正文。\n```\n\n中文结尾。';
  const draft = s.app.store.createDraft({ sourceName: '双语重排-v2.3.md', raw, actor: 'test', overrides: { target: 'new', category: 'external' } });
  const r = s.app.store.commitDraft(draft.id, { publish: true }, 'test').report;
  await s.submit(r, '重点核对英文原文');
  const old = s.db.get("SELECT * FROM topics WHERE kind = 'report_review'");
  const first = (await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
  assert.equal(first.topic.id, old.id);
  const firstBilingual = first.topic.review.bilingual;
  assert.equal(firstBilingual.detected, true);
  assert.equal(firstBilingual.stripped, true);
  const done = await s.app.inject({ method: 'POST', url: `/internal/worker/topics/${old.id}/complete`, headers: worker,
    payload: { markdown: '# 双语报告\n\n> 版本：v2.4\n\n经审议修订的纯中文正文。', title: '双语报告', summary: '新版摘要',
      generation: first.maintenanceGeneration, leaseToken: first.leaseToken } });
  assert.equal(done.statusCode, 200);
  // 已完成但尚未写回原报告：取消后重新排队，状态目录固定输入必须继续沿用。
  assert.equal((await s.post(`/admin/topics/${old.id}/cancel`)).statusCode, 303);
  assert.equal(s.app.topics.get(old.id).status, 'cancelled');
  assert.equal((await s.post(`/admin/topics/${old.id}/requeue`)).statusCode, 303);
  assert.equal(s.app.topics.get(old.id).status, 'queued');
  const second = (await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
  assert.equal(second.topic.id, old.id);
  assert.deepEqual(second.topic.review.bilingual, firstBilingual);
  assert.equal(second.topic.review.markdown, first.topic.review.markdown);
  assert.equal(second.topic.review.bilingual.markdown, firstBilingual.markdown);
  assert.equal(s.app.topics.get(old.id).source_snapshot, old.source_snapshot);
});

test('回滚新建再审议：已取消与先取消待写回两条路径均分配全新身份', async (t) => {
  const s = await setup(t);
  const seedReport = (title, version) => {
    const raw = `# ${title}\n\n> 版本：${version}\n\n原报告导语。\n\n`
      + '```en\nOriginal English evidence.\n```\n\n```zh\n原报告对应译文。\n```\n';
    const draft = s.app.store.createDraft({ sourceName: `${title}-${version}.md`, raw, actor: 'test', overrides: { target: 'new', category: 'external' } });
    return s.app.store.commitDraft(draft.id, { publish: true }, 'test').report;
  };
  const claim = async () => (await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();

  const finishStripped = async (old) => {
    assert.equal((await s.post(`/admin/topics/${old.id}/cancel`)).statusCode, 303);
    const note = '上一轮任务的续做说明';
    assert.equal((await s.post(`/admin/topics/${old.id}/requeue`, { resumeNote: note })).statusCode, 303);
    const oldClaim = await s.finish(old.id);
    assert.equal(oldClaim.topic.resumeGuidance.note, note);
    assert.match(oldClaim.topic.review.markdown, /原报告对应译文。/);
    const pinned = oldClaim.topic.review.bilingual;
    assert.equal(pinned.detected, true);
    assert.equal(pinned.stripped, true);
    assert.match(pinned.markdown, /Original English evidence\./);
    assert.doesNotMatch(pinned.markdown, /原报告对应译文。/);
  };

  // 路径一：回滚前已处于 cancelled 的旧剥离态议题，跳过重复取消直接新建。
  const r1 = seedReport('回滚已取消报告', 'v2.3');
  await s.submit(r1);
  const old1 = s.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  await finishStripped(old1);
  assert.equal(s.app.topics.get(old1.id).status, 'completed');
  assert.equal((await s.post(`/admin/topics/${old1.id}/cancel`)).statusCode, 303);
  assert.equal(s.app.topics.get(old1.id).status, 'cancelled');
  await s.denied(s.post(`/admin/topics/${old1.id}/cancel`), /不能执行该操作/);
  const created1 = s.app.topics.createReportReview({ reportId: r1.id, versionId: r1.current_version_id, reportBodyMaxWords: 1000 }, 'test');
  assert.notEqual(created1.id, old1.id);
  assert.notEqual(created1.public_id, old1.public_id);
  assert.equal(created1.source_snapshot, old1.source_snapshot);
  const claim1 = await claim();
  assert.equal(claim1.topic.id, created1.id);
  assert.equal(claim1.topic.publicId, created1.public_id);
  assert.equal(claim1.topic.resumeGuidance, null);
  await s.post(`/admin/topics/${created1.id}/cancel`);

  // 路径二：回滚中先取消尚未写回原报告的 completed 旧任务，再新建。
  const r2 = seedReport('回滚待写回报告', 'v2.3');
  await s.submit(r2);
  const old2 = s.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  await finishStripped(old2);
  assert.equal(s.app.topics.get(old2.id).status, 'completed');
  assert.equal(s.app.topics.get(old2.id).report_id, null);
  await s.denied(s.submit(r2), /该报告已有审议/);
  const pending = await s.post(`/admin/topics/${old2.id}/publish`);
  assert.match(pending.headers.location, /^\/admin\/drafts\//);
  const draftId = pending.headers.location.split('/').pop();
  assert.equal((await s.post(`/admin/topics/${old2.id}/cancel`)).statusCode, 303);
  assert.equal(s.app.store.getDraft(draftId), null);
  assert.equal((await s.submit(r2)).statusCode, 303);
  const created2 = s.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  assert.notEqual(created2.id, old2.id);
  assert.notEqual(created2.public_id, old2.public_id);
  assert.equal(created2.source_snapshot, old2.source_snapshot);
  const claim2 = await claim();
  assert.equal(claim2.topic.id, created2.id);
  assert.equal(claim2.topic.publicId, created2.public_id);
  assert.equal(claim2.topic.resumeGuidance, null);
});

test('私密报告再审议：匿名不可提交，CSRF 必须有效，所有前台详情和邮件接口隐藏任务', async (t) => {
  const s = await setup(t);
  const r = s.seed('仅后台可见的标题', { visibility: 'private' });
  const url = `/admin/reports/${r.id}/review`;
  const anon = await s.app.inject({ method: 'POST', url, headers: form, payload: `version=${r.current_version_id}` });
  assert.equal(anon.statusCode, 401);
  const noCsrf = await s.app.inject({ method: 'POST', url, headers: form, cookies: s.cookies, payload: `version=${r.current_version_id}` });
  assert.equal(noCsrf.statusCode, 403);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM topics').n, 0);
  await s.submit(r);
  const topic = s.db.get('SELECT * FROM topics');
  for (const suffix of ['', '/verify']) {
    const page = await s.app.inject({ url: `/topics/${topic.public_id}${suffix}`, cookies: s.cookies });
    assert.equal(page.statusCode, 404);
    assert.ok(!page.body.includes(r.title));
  }
  for (const suffix of ['/access', '/recover', '/verify', '/resend']) {
    const res = await s.app.inject({ method: 'POST', url: `/topics/${topic.public_id}${suffix}`, headers: form, payload: 'code=123456' });
    assert.equal(res.statusCode, 404, suffix);
  }
  assert.ok(!(await s.app.inject({ url: '/topics' })).body.includes(r.title));
  assert.equal(s.sent.length, 0);
});

test('并发版本边界：表单过时、终稿生成前后报告变化、改投其他报告均拒绝，取消后可新建', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  const other = s.seed('另一报告');
  await s.denied(s.post(`/admin/reports/${r.id}/review`, { version: 0 }), /报告版本已变更/);
  await s.denied(s.submit(r, '字'.repeat(1001)), /审议要求不能超过/);
  await s.denied(s.post('/admin/reports/99999/review', { version: 1 }), /报告不存在/);
  await s.submit(r);
  const topic = s.db.get('SELECT * FROM topics');
  await s.finish(topic.id);
  const published = await s.post(`/admin/topics/${topic.id}/publish`);
  const id = published.headers.location.split('/').pop();
  await s.denied(s.post(`/admin/drafts/${id}/commit`, { target: 'new' }), /只能更新原报告/);
  await s.denied(s.post(`/admin/drafts/${id}/commit`, { target: other.id }), /只能更新原报告/);
  const upload = s.app.store.createDraft({ sourceName: '原报告-v2.5.md', raw: '# 原报告\n\n> 版本：v2.5\n\n管理员另行更新。', actor: 'test', overrides: { target: r.id } });
  s.app.store.commitDraft(upload.id, {}, 'test');
  await s.denied(s.post(`/admin/topics/${topic.id}/publish`), /原报告版本已变更/);
  await s.denied(s.post(`/admin/drafts/${id}/commit`, { target: r.id }), /原报告版本已变更/);
  assert.equal(s.app.store.getReport(r.id).cur_label, 'v2.5');
  assert.equal((await s.post(`/admin/topics/${topic.id}/cancel`)).statusCode, 303);
  assert.equal(s.app.store.getDraft(id), null);
  await s.denied(s.post(`/admin/topics/${topic.id}/requeue`), /原报告已删除或版本已变更/);
  assert.equal((await s.submit(s.app.store.getReport(r.id))).statusCode, 303);
});

test('中断重试与取消：原快照续做，已有新审议时拒绝旧任务重新排队', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.submit(r);
  const first = s.db.get('SELECT * FROM topics');
  const cl = s.app.topics.claim();
  s.app.topics.fail(first.id, '测试中断', { generation: cl.maintenanceGeneration, leaseToken: cl.leaseToken });
  assert.equal((await s.post(`/admin/topics/${first.id}/requeue`)).statusCode, 303);
  assert.equal(s.app.topics.get(first.id).source_snapshot, first.source_snapshot);
  await s.post(`/admin/topics/${first.id}/cancel`);
  assert.equal((await s.submit(r)).statusCode, 303);
  await s.denied(s.post(`/admin/topics/${first.id}/requeue`), /已有其他审议待处理/);
});

test('删除边界：原报告或审议被删除后终稿不能生成新报告；议题 ID 重用也不能采用旧终稿', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.submit(r);
  const topic = s.db.get('SELECT * FROM topics');
  await s.finish(topic.id);
  const p = await s.post(`/admin/topics/${topic.id}/publish`);
  const id = p.headers.location.split('/').pop();
  s.app.topics.remove(topic.id, 'test');
  await s.submit(r);
  assert.equal(s.db.get('SELECT id FROM topics').id, topic.id, '复用整数 ID');
  await s.denied(s.post(`/admin/drafts/${id}/commit`, { target: r.id }), /原审议已删除/);
  const c1 = s.app.topics.claim();
  s.app.topics.complete(topic.id, { markdown: '# 通过的新版', generation: c1.maintenanceGeneration, leaseToken: c1.leaseToken });
  const nextDraft = await s.post(`/admin/topics/${topic.id}/publish`);
  assert.match(nextDraft.headers.location, /^\/admin\/drafts\//);
  assert.notEqual(nextDraft.headers.location, p.headers.location, 'ID 重用时不会选到已删除审议的旧终稿');
  s.app.store.deleteReport(r.id, 'test');
  await s.denied(s.post(`/admin/topics/${topic.id}/publish`), /原报告已删除/);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM reports').n, 0);
  assert.ok(!(await s.app.inject({ url: '/topics' })).body.includes(r.title));
});

test('未配置执行器时明确拒绝提交，不创建无人执行的任务', async (t) => {
  const s = await setup(t, { workerToken: '' });
  const r = s.seed();
  await s.denied(s.submit(r), /讨论执行器尚未配置/);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM topics').n, 0);
});

async function readerDraft(s) {
  const { topic } = s.app.topics.create({ title: '旧读者议题', body: '与原报告无关', email: 'old@example.com' });
  s.db.run("UPDATE topics SET status = 'pending' WHERE id = :id", { id: topic.id });
  s.app.topics.approve(topic.id, 'test');
  const c2 = s.app.topics.claim();
  s.app.topics.complete(topic.id, { markdown: '# 旧议题终稿\n\n与被审议的原报告无关的内容。', generation: c2.maintenanceGeneration, leaseToken: c2.leaseToken });
  const p = await s.post(`/admin/topics/${topic.id}/publish`);
  assert.match(p.headers.location, /^\/admin\/drafts\//);
  return { topic, draftId: p.headers.location.split('/').pop() };
}

test('编号重用：旧读者议题终稿不能更新再审议原报告或关联新读者议题', async (t) => {
  for (const kind of ['report_review', 'discussion']) {
    for (const legacy of [false, true]) {
      await t.test(`${kind} / ${legacy ? '历史草稿无公开标识' : '草稿有公开标识'}`, async (t) => {
        const s = await setup(t);
        const r = s.seed('报告 A');
        const old = await readerDraft(s);
        // 覆盖上线前的旧草稿，以及新增身份字段后的草稿。
        const meta = s.app.store.getDraft(old.draftId).meta;
        if (legacy) delete meta.topicPublicId;
        else meta.topicPublicId = old.topic.public_id;
        s.db.run('UPDATE drafts SET meta = :meta WHERE id = :id', { meta: JSON.stringify(meta), id: old.draftId });
        s.app.topics.remove(old.topic.id, 'test');
        let next;
        if (kind === 'report_review') {
          await s.submit(r);
          next = s.db.get('SELECT * FROM topics');
          await s.finish(next.id);
        } else {
          next = s.app.topics.create({ title: '新的读者议题', body: '新的说明', email: 'new@example.com' }).topic;
          s.db.run("UPDATE topics SET status = 'completed', result_md = '# 新议题终稿' WHERE id = :id", { id: next.id });
        }
        assert.equal(next.id, old.topic.id, '复用旧议题的整数编号');
        await s.denied(s.post(`/admin/drafts/${old.draftId}/commit`, { target: 'new' }), /议题身份|原议题已删除/);
        assert.equal(s.app.store.getReport(r.id).current_version_id, r.current_version_id);
        assert.equal(s.app.topics.get(next.id).report_id, null);
        assert.equal(s.db.get('SELECT COUNT(*) AS n FROM reports').n, 1);
        const fresh = await s.post(`/admin/topics/${next.id}/publish`);
        assert.match(fresh.headers.location, /^\/admin\/drafts\//);
        assert.notEqual(fresh.headers.location, `/admin/drafts/${old.draftId}`);
        const currentDraft = s.app.store.getDraft(fresh.headers.location.split('/').pop());
        assert.equal(currentDraft.meta.topicPublicId, next.public_id);
        assert.equal(currentDraft.raw, s.app.topics.get(next.id).result_md);
      });
    }
  }
});

test('报告再审议的报告类型：按报告关联预选原议题类型，可覆盖，无关联默认 research', async (t) => {
  const s = await setup(t);
  const r = s.seed('关联报告');
  // 无关联的报告：默认 research，表单预选
  let page = await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies });
  assert.match(page.body, /<option value="research" selected>/);
  // 报告关联的读者议题为 implementation：再审议预选该类型并沿用
  const created = s.app.topics.create({ title: '实施方案议题', body: '依赖与验收说明', email: 'impl@example.com', reportType: 'implementation' });
  s.db.run("UPDATE topics SET status = 'pending' WHERE id = :id", { id: created.topic.id });
  s.app.topics.approve(created.topic.id, 'test');
  s.app.topics.linkReport(created.topic.id, r.id);
  page = await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies });
  assert.match(page.body, /<option value="implementation" selected>/);
  const t1 = s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: 1000 }, 'test');
  assert.equal(t1.report_type, 'implementation', '未传时沿用报告关联的原议题类型');
  s.app.topics.cancel(t1.id, 'test');
  const t2 = s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: 1000, reportType: 'strategy' }, 'test');
  assert.equal(t2.report_type, 'strategy', '管理员可覆盖');
  s.app.topics.cancel(t2.id, 'test');
  // 已取消的再审议不参与预选回溯：被放弃的修正不改变下次默认类型，恢复按原议题（implementation）
  const t3 = s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: 1000 }, 'test');
  assert.equal(t3.report_type, 'implementation', '取消的审议不改变下次默认类型');
  s.app.topics.cancel(t3.id, 'test');
  page = await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies });
  assert.match(page.body, /<option value="implementation" selected>/, '表单预填恢复按有效记录回溯');
  // 完成过的再审议仍被继承：前次修正对二次审议有效（写回版本仍存在）
  s.db.run("UPDATE topics SET status = 'completed', report_id = :rid, report_version_id = :vid WHERE id = :id",
    { rid: r.id, vid: r.current_version_id, id: t2.id });
  const t4 = s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: 1000 }, 'test');
  assert.equal(t4.report_type, 'strategy', '完成的审议修正被二次审议继承');
  s.app.topics.cancel(t4.id, 'test');
  // 中断的再审议不参与预选：未写回报告的修正不改变下次默认类型
  const t5 = s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: 1000, reportType: 'implementation' }, 'test');
  s.db.run("UPDATE topics SET status = 'failed', finished_at = '2026-11-20T00:00:00.000Z' WHERE id = :id", { id: t5.id });
  const t6 = s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: 1000 }, 'test');
  assert.equal(t6.report_type, 'strategy', '中断的审议不参与回溯，默认值仍来自已应用的记录');
  s.app.topics.cancel(t6.id, 'test');
  // 中断的原任务重新排队沿用自身冻结值，不走回溯
  s.app.topics.requeue(t5.id, 'test');
  assert.equal(s.app.topics.get(t5.id).report_type, 'implementation', '重新排队沿用自身冻结值');
  s.app.topics.cancel(t5.id, 'test');
  // 写回版本被丢弃（deleteVersion 置空 report_version_id）：该次审议不再参与预选，回退原议题类型
  s.db.run('UPDATE topics SET report_version_id = NULL WHERE id = :id', { id: t2.id });
  const t7 = s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: 1000 }, 'test');
  assert.equal(t7.report_type, 'implementation', '已丢弃的写回不参与回溯，预选回退原议题类型');
  s.app.topics.cancel(t7.id, 'test');
  page = await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies });
  assert.match(page.body, /<option value="implementation" selected>/, '表单预填同样回退');
  // 非法值拒绝且不创建任务
  const before = s.db.get("SELECT COUNT(*) AS n FROM topics WHERE kind = 'report_review'").n;
  await s.denied(s.post(`/admin/reports/${r.id}/review`, { version: r.current_version_id, reportBodyMaxWords: 1000, reportType: 'whitepaper' }), /报告类型须为务虚研讨、技术调研或实施方案/);
  assert.equal(s.db.get("SELECT COUNT(*) AS n FROM topics WHERE kind = 'report_review'").n, before);
});

test('取消审议只清理同一公开标识的终稿，保留编号重用前的读者终稿', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  const old = await readerDraft(s);
  s.app.topics.remove(old.topic.id, 'test');
  await s.submit(r);
  const next = s.db.get('SELECT * FROM topics');
  assert.equal(next.id, old.topic.id);
  await s.finish(next.id);
  const fresh = await s.post(`/admin/topics/${next.id}/publish`);
  const freshId = fresh.headers.location.split('/').pop();
  await s.post(`/admin/topics/${next.id}/cancel`);
  assert.ok(s.app.store.getDraft(old.draftId), '取消再审议不应删除旧读者议题的终稿');
  assert.equal(s.app.store.getDraft(freshId), null, '本次审议自己的终稿应被清理');
});

test('历史读者终稿缺少身份时须重新生成，新的终稿正常关联，上传稿不能伪造议题关联', async (t) => {
  const s = await setup(t);
  const old = await readerDraft(s);
  const meta = s.app.store.getDraft(old.draftId).meta;
  delete meta.topicPublicId;
  s.db.run('UPDATE drafts SET meta = :meta WHERE id = :id', { id: old.draftId, meta: JSON.stringify(meta) });
  await s.denied(s.post(`/admin/drafts/${old.draftId}/commit`, { target: 'new' }), /缺少议题身份信息/);
  const fresh = await s.post(`/admin/topics/${old.topic.id}/publish`);
  const freshId = fresh.headers.location.split('/').pop();
  assert.notEqual(freshId, old.draftId);
  const freshPage = await s.app.inject({ url: `/admin/topics/${old.topic.id}`, cookies: s.cookies });
  assert.ok(freshPage.body.includes(`/admin/drafts/${freshId}`));
  assert.ok(!freshPage.body.includes(`/admin/drafts/${old.draftId}`));
  const uploaded = s.app.store.createDraft({ raw: '# 无关上传内容', overrides: { target: 'new' }, actor: 'test' });
  s.app.store.commitDraft(uploaded.id, { meta: { topicId: old.topic.id, topicPublicId: old.topic.public_id } }, 'test');
  assert.equal(s.app.topics.get(old.topic.id).report_id, null);
  const result = s.app.store.commitDraft(freshId, {}, 'test');
  assert.equal(s.app.topics.get(old.topic.id).report_id, result.report.id);
});

test('前台说明排队包含后台审议，后台任务讨论时显示忙碌状态且不泄露任务详情', async (t) => {
  const s = await setup(t);
  const r = s.seed('私密的后台报告标题', { visibility: 'private' });
  const review = s.app.topics.createReportReview({ reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: 1000 }, 'test');
  const readers = ['读者议题甲', '读者议题乙'].map((title) => {
    const topic = s.app.topics.create({ title, body: '前台议题说明', email: 'reader@example.com' }).topic;
    s.db.run("UPDATE topics SET status = 'pending' WHERE id = :id", { id: topic.id });
    return s.app.topics.approve(topic.id, 'test');
  });
  s.db.run("UPDATE topics SET queued_at = '2026-10-10T00:00:00.000Z' WHERE status = 'queued'");
  assert.equal(s.app.topics.queuePosition(s.app.topics.get(review.id)), 1);
  assert.equal(s.app.topics.queuePosition(s.app.topics.get(readers[0].id)), 2);
  assert.equal(s.app.topics.queuePosition(s.app.topics.get(readers[1].id)), 3);
  const waiting = await s.app.inject({ url: '/topics' });
  assert.match(waiting.body, /排队第 2 位/);
  assert.match(waiting.body, /排队位次包含后台报告审议任务/);
  assert.ok(!waiting.body.includes('讨论组正在处理任务'));
  assert.equal(s.app.topics.claim().topic.id, review.id);
  const busy = await s.app.inject({ url: '/topics' });
  assert.match(busy.body, /讨论组正在处理任务/);
  assert.ok(!busy.body.includes(r.title));
  assert.ok(!busy.body.includes(review.public_id));
  const reader = s.app.topics.get(readers[0].id);
  const access = await s.app.inject({ url: `/topics/${reader.public_id}` });
  assert.match(access.body, /排队位次包含后台报告审议任务/);
  const detail = await s.app.inject({ url: `/topics/${reader.public_id}`, cookies: s.cookies });
  assert.match(detail.body, /排队位次包含后台报告审议任务/);
  assert.ok(!detail.body.includes(r.title));
  s.app.topics.cancel(review.id, 'test');
  const idle = await s.app.inject({ url: '/topics' });
  assert.ok(!idle.body.includes('讨论组正在处理任务'));
});

test('审议关联版本溯源：丢弃暂存、删除归档版本与删除整篇报告不触发外键阻断并清空关联', async (t) => {
  const s = await setup(t, { publicUrl: '' });
  const r = s.seed('外键级联测试报告', { visibility: 'private' });

  // 1. 丢弃暂存版本
  await s.submit(r, '测试丢弃暂存版本');
  const topic1 = s.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  await s.finish(topic1.id);
  const p1 = await s.post(`/admin/topics/${topic1.id}/publish`);
  const draftId1 = p1.headers.location.split('/').pop();
  const resStage = await s.post(`/admin/drafts/${draftId1}/commit`, {
    target: r.id, title: '外键级联测试报告', summary: '暂存摘要', category: 'external', tags: '测试', mode: 'stage',
  });
  assert.equal(resStage.statusCode, 303);
  const repAfterStage = s.app.store.getReport(r.id);
  assert.ok(repAfterStage.staged_version_id);
  const topic1Row = s.app.topics.get(topic1.id);
  assert.equal(topic1Row.report_version_id, repAfterStage.staged_version_id, '终稿暂存后关联暂存版本 ID');

  const resDiscard = await s.post(`/admin/versions/${repAfterStage.staged_version_id}/delete`);
  assert.equal(resDiscard.statusCode, 303, '丢弃暂存版本成功');
  const topic1AfterDiscard = s.app.topics.get(topic1.id);
  assert.equal(topic1AfterDiscard.report_version_id, null, '暂存版本丢弃后关联版本置空');

  // 2. 删除归档版本
  await s.submit(r, '测试删除归档版本');
  const topic2 = s.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  await s.finish(topic2.id);
  const p2 = await s.post(`/admin/topics/${topic2.id}/publish`);
  const draftId2 = p2.headers.location.split('/').pop();
  await s.post(`/admin/drafts/${draftId2}/commit`, {
    target: r.id, title: '外键级联测试报告', summary: '审议通过摘要', category: 'external', tags: '测试',
  });
  const repAfterP2 = s.app.store.getReport(r.id);
  const reviewV2Id = repAfterP2.current_version_id;
  const topic2Row = s.app.topics.get(topic2.id);
  assert.equal(topic2Row.report_version_id, reviewV2Id, '直接上线后关联新版本 ID');

  // 提交新版本 r3 使 r2 成为归档版本
  const d3 = s.app.store.createDraft({ sourceName: 'v3.md', raw: '# 外键级联测试报告\n\n第三版正文内容...', actor: 'test', overrides: { target: r.id } });
  s.app.store.commitDraft(d3.id, { target: r.id, title: '外键级联测试报告', summary: '第三版摘要', category: 'external', tags: '测试' }, 'test');
  const repAfterV3 = s.app.store.getReport(r.id);
  assert.notEqual(repAfterV3.current_version_id, reviewV2Id, 'r3 成为当前版本，r2 成为归档版本');

  const resDelV2 = await s.post(`/admin/versions/${reviewV2Id}/delete`);
  assert.equal(resDelV2.statusCode, 303, '删除归档版本成功');
  const topic2AfterDel = s.app.topics.get(topic2.id);
  assert.equal(topic2AfterDel.report_version_id, null, '归档版本删除后关联版本置空');

  // 3. 删除整篇报告
  const rB = s.seed('待整篇删除报告', { visibility: 'private' });
  await s.submit(rB, '测试整篇删除');
  const topic3 = s.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  await s.finish(topic3.id);
  const p3 = await s.post(`/admin/topics/${topic3.id}/publish`);
  const draftId3 = p3.headers.location.split('/').pop();
  await s.post(`/admin/drafts/${draftId3}/commit`, {
    target: rB.id, title: '待整篇删除报告', summary: '审议后摘要', category: 'external', tags: '测试',
  });
  const topic3Row = s.app.topics.get(topic3.id);
  assert.ok(topic3Row.report_version_id, '已关联版本');
  assert.equal(topic3Row.report_id, rB.id, '已关联报告');

  const resDelReport = await s.post(`/admin/reports/${rB.id}/delete`);
  assert.equal(resDelReport.statusCode, 303, '删除整篇报告成功');
  assert.equal(s.app.store.getReport(rB.id), null);
  const topic3AfterDel = s.app.topics.get(topic3.id);
  assert.equal(topic3AfterDel.report_id, null, '删除报告后 report_id 为 null');
  assert.equal(topic3AfterDel.report_version_id, null, '删除报告后 report_version_id 为 null');
});

const deepReview = deepReviewConfig({ DEEP_REVIEW_ENABLED: 'true', DEEP_REVIEW_PROJECT: 'test-project',
  DEEP_REVIEW_CLIENT_ID: 'test-client', DEEP_REVIEW_CLIENT_SECRET: 'private-client-secret',
  DEEP_REVIEW_REFRESH_TOKEN: 'private-refresh', DEEP_REVIEW_GEMINI_API_KEY: 'private-gemini' });
const params = r => ({ version: r.current_version_id, requestId: randomUUID(), topology: 'HIGH' });

function flashOf(res) {
  const c = res?.cookies?.find((c) => c.name === 'rs_flash');
  return c ? JSON.parse(Buffer.from(c.value, 'base64url').toString()) : null;
}

async function followFlash(s, res) {
  const flash = res.cookies.find((c) => c.name === 'rs_flash');
  return s.app.inject({
    url: res.headers.location.split('#')[0],
    cookies: { ...s.cookies, ...(flash ? { rs_flash: flash.value } : {}) },
  });
}

function deepReviewPanelOf(body) {
  return body.match(/<section class="panel" id="deep-review">[\s\S]*?<\/section>/)?.[0] || '';
}

function topFlashOf(body) {
  const m = body.match(/<main class="admin-main"><div class="wrap">\s*(<div class="flash[^>]*>[\s\S]*?<\/div>)?/);
  return m?.[1] || '';
}

function mockGoogle(responses) {
  const calls = [];
  const fetcher = async (url, init) => {
    if (url === 'https://oauth2.googleapis.com/token' && init.body.get('refresh_token') === deepReview.refreshToken) {
      return Response.json({ access_token: 'private-access', expires_in: 3600 });
    }
    calls.push({ url, ...init });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (typeof next === 'number') return Response.json({ message: 'private-access' }, { status: next });
    return Response.json(next);
  };
  return { calls, fetcher };
}

function ajaxPost(s, url, data = {}, headers = {}) {
  return s.app.inject({
    method: 'POST', url, cookies: s.cookies,
    headers: { ...form, accept: 'application/json', ...headers },
    payload: new URLSearchParams({ _csrf: s.csrf, ...data }).toString(),
  });
}

function requestIdOf(html) {
  return hiddenFieldValue(String(html || ''), 'requestId');
}

function assertNoFlashCookie(res) {
  assert.equal(res.cookies.find((c) => c.name === 'rs_flash'), undefined, '异步响应不得写入 rs_flash Cookie');
}

test('外审默认关闭，后台认证、CSRF、multipart 和体积限制先于外发', async t => {
  assert.equal(deepReviewConfig({ DEEP_REVIEW_ENABLED: '1', CLOUDSDK_CONFIG: '/nonexistent/adc' }), null);
  const off = await setup(t);
  const a = off.seed();
  const disabled = await off.post(`/admin/reports/${a.id}/deep-review/quota`);
  assert.equal(disabled.statusCode, 303);
  assert.equal(disabled.headers.location, `/admin/reports/${a.id}#deep-review`);
  assert.match(flashOf(disabled).text, /未启用或凭据不完整/);
  assert.equal(flashOf(disabled).scope, 'deep-review');
  assert.equal(flashOf(disabled).reportId, a.id);
  assert.equal(flashOf(disabled).action, 'quota');
  const disabledPage = await followFlash(off, disabled);
  assert.equal(disabledPage.statusCode, 200);
  assert.doesNotMatch(disabledPage.body, /id="deep-review"/);
  assert.doesNotMatch(disabledPage.body, /deep-review-quota-result/);
  assert.match(topFlashOf(disabledPage.body), /未启用或凭据不完整/);
  assert.doesNotMatch((await off.app.inject({ url: `/admin/reports/${a.id}`, cookies: off.cookies })).body, /Deep Review/);
  const { calls, fetcher } = mockGoogle([]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed();
  const url = `/admin/reports/${r.id}/deep-review/submit`;
  assert.equal((await s.app.inject({ method: 'POST', url })).statusCode, 401);
  assert.equal((await s.app.inject({ method: 'POST', url, cookies: s.cookies, headers: form, payload: 'a=b' })).statusCode, 403);
  assert.equal((await s.app.inject({ method: 'POST', url, cookies: s.cookies,
    headers: { 'content-type': 'multipart/form-data; boundary=q' }, payload: '--q--\r\n' })).statusCode, 415);
  const bad = await s.post(url, { ...params(r), topology: 'BAD' });
  assert.equal(bad.statusCode, 303);
  assert.match(flashOf(bad).text, /档位或请求标识无效/);
  s.db.run("UPDATE versions SET content=printf('%.*c',20971521,'a')");
  const tooBig = await s.post(url, params(r));
  assert.equal(tooBig.statusCode, 303);
  assert.match(flashOf(tooBig).text, /报告超过 20 MiB/);
  assert.equal(calls.length, 0);
});

test('外审七个接口、文档复用与 404 重传、清理及领取原文，独立 UTF-8 截断', async t => {
  const raw = '<script>外审独有片段</script>' + '文'.repeat(90000);
  const money = { currencyCode: 'USD', nanos: 500000000 };
  const { calls, fetcher } = mockGoogle([
    { maxReviewCountPerWeek: 5, remainingReviewCount: 3 }, { name: 'documents/a' }, { pastReviewCount: 0 },
    404, { name: 'documents/b' }, { pastReviewCount: 2, lowCost: money, medianCost: money, highCost: money },
    404, { name: 'documents/c' }, { name: 'operations/documents/c/reviews/one' },
    {}, { done: true }, { state: 'SUCCEEDED', result: { reviewMarkdown: raw } }, 404,
  ]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed(), other = s.seed('另一篇');
  const url = `/admin/reports/${r.id}`;
  const page = async () => (await s.app.inject({ url, cookies: s.cookies })).body;
  const run = async (action, data) => {
    const res = await s.post(url + '/deep-review/' + action, data);
    assert.equal(res.statusCode, 303, res.body);
  };
  const row = () => s.db.get('SELECT * FROM deep_reviews ORDER BY id DESC LIMIT 1');
  await run('quota');
  await run('estimate', params(r));
  assert.match(await page(), /暂无历史参考样本/);
  await run('estimate', params(r));
  assert.match(row().estimate, /USD 0.5/);
  assert.deepEqual(JSON.parse(calls[2].body), { review: { runConfig: { topology: 'HIGH' } } });
  assert.match(calls[3].url, /documents\/a:estimateReviewCost/);
  const data = params(r);
  await run('submit', data);
  const { id } = row();
  assert.equal(row().document_name, 'documents/c');
  assert.equal(row().status, 'pending');
  const submitAudit = JSON.parse(s.db.get("SELECT detail FROM audit WHERE action = 'deepReview.submit' ORDER BY id DESC LIMIT 1").detail);
  assert.equal(submitAudit.reportId, r.id);
  assert.equal(submitAudit.reportVersion, s.app.store.getReport(r.id).cur_seq);
  assert.equal(submitAudit.deepReviewId, id);
  assert.equal(submitAudit.action, 'submit');
  assert.equal(submitAudit.outcome, 'ok');
  assert.equal(submitAudit.status, 'pending');
  const dup = await s.post(url + '/deep-review/submit', data);
  assert.equal(dup.statusCode, 303);
  assert.match(flashOf(dup).text, /该请求已处理/);
  const cleanActive = await s.post(url + '/deep-review/clean', { id });
  assert.equal(cleanActive.statusCode, 303);
  assert.match(flashOf(cleanActive).text, /仍有外审进行中/);
  const create = report => s.app.topics.createReportReview({ reportId: report.id, versionId: report.current_version_id,
    deepReviewId: id, reportBodyMaxWords: 1000 }, 'test');
  assert.throws(() => create(r), /已完成/);
  await run('refresh', { id });
  assert.equal(row().status, 'running');
  await run('refresh', { id });
  assert.equal(row().status, 'succeeded');
  assert.throws(() => create(other), /已完成/);
  await run('clean', { id });
  await run('clean', { id });
  assert.ok(row().document_deleted_at);
  assert.equal(row().raw_text, raw);
  assert.match(await page(), /&lt;script&gt;外审独有片段/);
  assert.doesNotMatch(await page(), /<script>外审/);
  assert.doesNotMatch((await page()) + JSON.stringify(row()), /private-(access|client|gemini|refresh)/);
  assert.equal(calls.length, 13);
  assert.ok(calls.every(c => c.headers.authorization === 'Bearer private-access' && c.headers['x-goog-user-project'] === 'test-project'));
  assert.equal(calls[1].headers['content-type'], 'text/markdown');
  assert.equal(calls[2].headers['content-type'], 'application/json');
  for (const call of calls.filter(c => c.method === 'GET' || c.method === 'DELETE')) {
    assert.equal(call.headers['content-type'], undefined, `${call.method} ${call.url} 不应携带 content-type`);
  }
  const deepAuditText = s.db.all("SELECT detail FROM audit WHERE action LIKE 'deepReview.%'").map(row => row.detail).join('\n');
  assert.doesNotMatch(deepAuditText, /外审独有片段|private-(access|client|gemini|refresh)/);
  assert.ok(calls[8].url.endsWith('requestId=' + data.requestId));
  assert.equal(JSON.parse(calls[8].body).runConfig.geminiApiKey, deepReview.geminiApiKey);
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.match(calls.at(-1).url, /force=true/);
  assert.match((await s.app.inject({ url: url + '/review', cookies: s.cookies })).body, /附带本次 Deep Review/);
  const res = await s.post(url + '/review', { deepReviewId: id, version: r.current_version_id, body: '独立要求', reportBodyMaxWords: 1000 });
  assert.match(res.headers.location, /admin\/topics/);
  const reviewAudit = JSON.parse(s.db.get("SELECT detail FROM audit WHERE action = 'report.review' ORDER BY id DESC LIMIT 1").detail);
  assert.equal(reviewAudit.deepReviewId, id);
  const claim = (await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json().topic;
  assert.equal(claim.body, '独立要求');
  const ext = claim.review.externalReview;
  assert.equal(ext.reviewName, 'documents/c/reviews/one');
  assert.ok(Buffer.byteLength(ext.rawText) <= 256 * 1024);
  assert.match(ext.rawText, /已截断/);
  assert.doesNotMatch(ext.rawText, /�/);
  const poll = await s.app.inject({ url: '/internal/worker/topics/' + claim.id, headers: worker });
  assert.equal(poll.statusCode, 200);
  assert.doesNotMatch(poll.body, /外审独有片段/);
});

test('外审上游失败不回显凭据，超时恢复复用提交 UUID，任务错误可清理', async t => {
  const { calls, fetcher } = mockGoogle([401, 403, 429, 500, { name: 'documents/a' },
    new DOMException('private-access', 'TimeoutError'), { name: 'operations/documents/a/reviews/b' },
    { done: true, error: { message: 'untrusted error text' } }, {}]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed();
  const base = `/admin/reports/${r.id}/deep-review/`;
  for (const code of [401, 403, 429, 500]) {
    const res = await s.post(base + 'quota');
    assert.equal(res.statusCode, 303);
    assert.equal(res.headers.location, `/admin/reports/${r.id}#deep-review`);
    const flash = flashOf(res);
    assert.equal(flash.type, 'error');
    assert.equal(flash.scope, 'deep-review');
    assert.equal(flash.reportId, r.id);
    assert.equal(flash.action, 'quota');
    assert.match(flash.text, /Deep Review 上游请求失败/);
    assert.match(flash.text, new RegExp(`HTTP ${code}`));
    assert.doesNotMatch(JSON.stringify(flash), /private-access/);
    const page = await followFlash(s, res);
    assert.equal(page.statusCode, 200);
    const panel = deepReviewPanelOf(page.body);
    assert.match(panel, new RegExp(
      `<div class="flash error deep-review-quota-result" data-deep-review-result tabindex="-1" role="alert">Deep Review 上游请求失败（HTTP ${code}）</div>`));
    const quotaFormAt = panel.indexOf(`action="/admin/reports/${r.id}/deep-review/quota"`);
    const quotaFormEnd = panel.indexOf('</form>', quotaFormAt);
    const resultAt = panel.indexOf('deep-review-quota-result');
    assert.ok(quotaFormAt >= 0 && quotaFormEnd > quotaFormAt && resultAt > quotaFormEnd, '错误结果紧随额度表单之后');
    assert.equal(topFlashOf(page.body), '', '顶部全局区域不重复渲染额度错误');
    assert.equal((page.body.match(/Deep Review 上游请求失败/g) || []).length, 1);
    assert.doesNotMatch(page.body, /private-access|untrusted error text/);
    assert.ok(page.cookies.some((c) => c.name === 'rs_flash' && c.value === ''), 'GET 消费并清除 Flash Cookie');
  }
  const quotaAudits = s.db.all("SELECT detail FROM audit WHERE action = 'deepReview.quota'");
  assert.equal(quotaAudits.length, 4);
  assert.ok(quotaAudits.every((row) => JSON.parse(row.detail).outcome === 'error'));
  const timeout = await s.post(base + 'submit', params(r));
  assert.equal(timeout.statusCode, 303);
  assert.match(flashOf(timeout).text, /请求超时/);
  const row = () => s.db.get('SELECT * FROM deep_reviews');
  assert.equal(row().status, 'submitting');
  const { id } = row();
  assert.equal((await s.post(base + 'recover', { id })).statusCode, 303);
  assert.equal(calls.at(-1).url, calls.at(-2).url);
  const refreshed = await s.post(base + 'refresh', { id });
  assert.equal(refreshed.statusCode, 303);
  assert.match(flashOf(refreshed).text, /远端评审任务失败/);
  assert.equal(row().status, 'failed');
  await s.post(base + 'clean', { id });
  assert.ok(row().document_deleted_at);
  const audits = s.db.all("SELECT action, detail FROM audit WHERE action LIKE 'deepReview.%'");
  assert.ok(audits.some(row => row.action === 'deepReview.submit' && JSON.parse(row.detail).outcome === 'error'));
  assert.ok(audits.some(row => row.action === 'deepReview.recover' && JSON.parse(row.detail).outcome === 'ok'));
  assert.doesNotMatch(audits.map(row => row.detail).join('\n'), /private-access|untrusted error text/);
});

test('删除预估清理共用文档，缺少综合正文回退摘要，完成响应指定实际评审名称', async t => {
  const { calls, fetcher } = mockGoogle([{ name: 'documents/doc' }, {}, {}, {},
    { name: 'documents/new' }, { name: 'operations/documents/new/reviews/op' },
    { done: true, response: { name: 'documents/new/reviews/actual' } },
    { state: 'SUCCEEDED', result: { anchoredComments: [{ summary: '不拆分' }] } }]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed();
  const run = (action, data) => s.post(`/admin/reports/${r.id}/deep-review/${action}`, data);
  for (let i = 0; i < 2; i++) assert.equal((await run('estimate', params(r))).statusCode, 303);
  const rows = () => s.db.all('SELECT * FROM deep_reviews ORDER BY id');
  assert.equal(rows()[0].estimate, '暂无历史参考样本');
  assert.equal((await run('discard', { id: rows()[0].id })).statusCode, 303);
  assert.equal(rows().length, 1);
  assert.ok(rows()[0].document_deleted_at);
  assert.equal(calls[3].method, 'DELETE');
  await run('submit', params(r));
  await run('refresh', { id: rows()[1].id });
  assert.equal(rows()[1].review_name, 'documents/new/reviews/actual');
  assert.match(rows()[1].raw_text, /锚定批注共 1 条/);
  assert.doesNotMatch(rows()[1].raw_text, /不拆分/);
  assert.ok(calls.at(-1).url.endsWith('/documents/new/reviews/actual'));
});

test('用户 ADC 支持默认路径、项目覆盖与显式优先级，坏文件不会回退到别的身份', t => {
  const dir = mkdtempSync(join(tmpdir(), 'deep-review-adc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'application_default_credentials.json');
  const adc = { type: 'authorized_user', client_id: 'client-id', client_secret: 'client-secret',
    refresh_token: 'refresh-token', quota_project_id: 'quota-project' };
  const env = { DEEP_REVIEW_ENABLED: 'true', CLOUDSDK_CONFIG: dir, GEMINI_API_KEY: 'ignore-global' };
  const expected = { project: 'quota-project', clientId: 'client-id', clientSecret: 'client-secret',
    refreshToken: 'refresh-token', geminiApiKey: '' };
  writeFileSync(file, JSON.stringify(adc), { mode: 0o600 });
  assert.equal(deepReviewConfig({ ...env, DEEP_REVIEW_ENABLED: 'false' }), null);
  assert.deepEqual(deepReviewConfig(env), expected);
  assert.equal(deepReviewConfig({ ...env, DEEP_REVIEW_CLIENT_ID: 'incomplete' }), null);
  assert.deepEqual(deepReviewConfig({ ...env, GOOGLE_APPLICATION_CREDENTIALS: file, DEEP_REVIEW_PROJECT: 'override' }),
    { ...expected, project: 'override' });
  const explicit = { ...env, DEEP_REVIEW_CREDENTIALS_FILE: file, GOOGLE_APPLICATION_CREDENTIALS: 'missing',
    DEEP_REVIEW_PROJECT: 'override', DEEP_REVIEW_CLIENT_ID: 'other', DEEP_REVIEW_CLIENT_SECRET: 'other',
    DEEP_REVIEW_REFRESH_TOKEN: 'other' };
  assert.deepEqual(deepReviewConfig(explicit), { ...expected, project: 'override' });
  assert.equal(deepReviewConfig({ ...explicit, DEEP_REVIEW_CREDENTIALS_FILE: dir }), null);
  assert.equal(deepReviewConfig({ ...explicit, DEEP_REVIEW_CREDENTIALS_FILE: file + '.missing' }), null);
  for (const content of ['broken', ' '.repeat(65537) + JSON.stringify(adc),
    JSON.stringify({ ...adc, type: 'service_account' }), JSON.stringify({ ...adc, refresh_token: 123 }),
    JSON.stringify({ ...adc, client_secret: ' ' })]) {
    writeFileSync(file, content);
    assert.equal(deepReviewConfig(explicit), null);
  }
});

test('ADC 走固定 OAuth 地址，额度区分奖励，免费模式不向外审传入通用 Gemini 密钥', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'deep-review-free-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'user.json');
  writeFileSync(file, JSON.stringify({ type: 'authorized_user', client_id: deepReview.clientId,
    client_secret: deepReview.clientSecret, refresh_token: deepReview.refreshToken,
    token_uri: 'https://invalid.example/token' }), { mode: 0o600 });
  const env = { DEEP_REVIEW_ENABLED: '1', DEEP_REVIEW_CREDENTIALS_FILE: file, GEMINI_API_KEY: 'ignore-global' };
  assert.equal(deepReviewConfig(env), null);
  const config = deepReviewConfig({ ...env, DEEP_REVIEW_PROJECT: deepReview.project });
  const { calls, fetcher } = mockGoogle([{ maxReviewCountPerWeek: 1, usedReviewCount: 1, remainingReviewCount: 3, bonusReviewCount: 3 },
    { name: 'documents/free' }, { name: 'operations/documents/free/reviews/mock' }]);
  const s = await setup(t, { deepReview: config }, fetcher);
  const r = s.seed();
  const base = `/admin/reports/${r.id}/deep-review/`;
  const quota = await s.post(base + 'quota');
  assert.equal(quota.statusCode, 303);
  assert.equal(quota.headers.location, `/admin/reports/${r.id}#deep-review`);
  const flash = flashOf(quota);
  assert.equal(flash.type, 'ok');
  assert.equal(flash.scope, 'deep-review');
  assert.equal(flash.reportId, r.id);
  assert.equal(flash.action, 'quota');
  assert.match(flash.text, /滚动 7 天额度 1，已用 1，免费可用共 3 次（含奖励 3 次）/);
  const quotaAudit = JSON.parse(s.db.get("SELECT detail FROM audit WHERE action = 'deepReview.quota' ORDER BY id DESC LIMIT 1").detail);
  assert.equal(quotaAudit.outcome, 'ok');
  assert.equal(quotaAudit.reportId, r.id);
  const quotaPage = await followFlash(s, quota);
  assert.equal(quotaPage.statusCode, 200);
  const quotaText = '滚动 7 天额度 1，已用 1，免费可用共 3 次（含奖励 3 次）';
  const panel = deepReviewPanelOf(quotaPage.body);
  assert.match(panel, /<div class="flash ok deep-review-quota-result" data-deep-review-result tabindex="-1" role="status">滚动 7 天额度 1，已用 1，免费可用共 3 次（含奖励 3 次）<\/div>/);
  const quotaFormAt = panel.indexOf(`action="/admin/reports/${r.id}/deep-review/quota"`);
  const quotaFormEnd = panel.indexOf('</form>', quotaFormAt);
  const resultAt = panel.indexOf('deep-review-quota-result');
  assert.ok(quotaFormAt >= 0 && quotaFormEnd > quotaFormAt && resultAt > quotaFormEnd, '成功结果紧随额度按钮表单之后');
  assert.equal(topFlashOf(quotaPage.body), '', 'adminLayout 顶部不重复渲染额度结果');
  assert.equal((quotaPage.body.match(new RegExp(quotaText, 'g')) || []).length, 1, '同一额度文案仅出现一次');
  assert.ok(quotaPage.cookies.some((c) => c.name === 'rs_flash' && c.value === ''), 'GET 消费并清除 Flash Cookie');
  const quotaAgain = await s.app.inject({ url: `/admin/reports/${r.id}`, cookies: s.cookies });
  assert.doesNotMatch(quotaAgain.body, /滚动 7 天额度/);
  assert.doesNotMatch(quotaAgain.body, /deep-review-quota-result/);
  assert.equal((await s.post(base + 'submit', params(r))).statusCode, 303);
  assert.deepEqual(JSON.parse(calls.at(-1).body), { runConfig: { topology: 'HIGH' } });
  assert.doesNotMatch(JSON.stringify(calls), /ignore-global|private-refresh|private-client-secret/);
});

test('额度查询超时在 Deep Review 面板内以错误语义展示且不回显凭据', async t => {
  const { fetcher } = mockGoogle([new DOMException('private-access', 'TimeoutError')]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed();
  const res = await s.post(`/admin/reports/${r.id}/deep-review/quota`);
  assert.equal(res.statusCode, 303);
  assert.equal(res.headers.location, `/admin/reports/${r.id}#deep-review`);
  const flash = flashOf(res);
  assert.equal(flash.type, 'error');
  assert.equal(flash.scope, 'deep-review');
  assert.equal(flash.reportId, r.id);
  assert.equal(flash.action, 'quota');
  assert.match(flash.text, /Deep Review 请求超时/);
  assert.doesNotMatch(JSON.stringify(flash), /private-access/);
  const page = await followFlash(s, res);
  assert.equal(page.statusCode, 200);
  const panel = deepReviewPanelOf(page.body);
  assert.match(panel, /<div class="flash error deep-review-quota-result" data-deep-review-result tabindex="-1" role="alert">Deep Review 请求超时<\/div>/);
  const formAt = panel.indexOf(`action="/admin/reports/${r.id}/deep-review/quota"`);
  const formEnd = panel.indexOf('</form>', formAt);
  assert.ok(formAt >= 0 && formEnd > formAt && panel.indexOf('deep-review-quota-result') > formEnd, '超时错误紧随额度表单之后');
  assert.equal(topFlashOf(page.body), '', '顶部全局区域不重复渲染额度超时错误');
  assert.equal((page.body.match(/Deep Review 请求超时/g) || []).length, 1);
  assert.doesNotMatch(page.body, /private-access/);
  const audit = JSON.parse(s.db.get("SELECT detail FROM audit WHERE action = 'deepReview.quota' ORDER BY id DESC LIMIT 1").detail);
  assert.equal(audit.outcome, 'error');
  assert.equal(audit.httpStatus, 504);
});

test('额度结果跨报告或跨页消费时回退顶部全局 Flash，不误入其他报告面板', async t => {
  const { fetcher } = mockGoogle([
    { maxReviewCountPerWeek: 2, usedReviewCount: 1, remainingReviewCount: 1 },
    { maxReviewCountPerWeek: 4, usedReviewCount: 2, remainingReviewCount: 2 },
  ]);
  const s = await setup(t, { deepReview }, fetcher);
  const target = s.seed('目标报告');
  const other = s.seed('其他报告');
  const first = await s.post(`/admin/reports/${target.id}/deep-review/quota`);
  assert.equal(first.statusCode, 303);
  const firstFlash = first.cookies.find((c) => c.name === 'rs_flash');
  const otherPage = await s.app.inject({
    url: `/admin/reports/${other.id}`,
    cookies: { ...s.cookies, rs_flash: firstFlash.value },
  });
  assert.equal(otherPage.statusCode, 200);
  const otherPanel = deepReviewPanelOf(otherPage.body);
  assert.match(otherPanel, /查询滑动窗口额度/, '其他报告仍正常渲染 Deep Review 面板');
  assert.doesNotMatch(otherPanel, /deep-review-quota-result/);
  assert.doesNotMatch(otherPanel, /滚动 7 天额度 2/);
  assert.match(topFlashOf(otherPage.body), /<div class="flash ok" role="status">滚动 7 天额度 2，已用 1，免费可用共 1 次<\/div>/);
  assert.equal((otherPage.body.match(/滚动 7 天额度 2/g) || []).length, 1);
  assert.ok(otherPage.cookies.some((c) => c.name === 'rs_flash' && c.value === ''));

  const second = await s.post(`/admin/reports/${target.id}/deep-review/quota`);
  assert.equal(second.statusCode, 303);
  const secondFlash = second.cookies.find((c) => c.name === 'rs_flash');
  const dashboard = await s.app.inject({ url: '/admin', cookies: { ...s.cookies, rs_flash: secondFlash.value } });
  assert.equal(dashboard.statusCode, 200);
  assert.match(topFlashOf(dashboard.body), /<div class="flash ok" role="status">滚动 7 天额度 4，已用 2，免费可用共 2 次<\/div>/);
  assert.doesNotMatch(dashboard.body, /deep-review-quota-result/);
  assert.equal((dashboard.body.match(/滚动 7 天额度 4/g) || []).length, 1);
  assert.ok(dashboard.cookies.some((c) => c.name === 'rs_flash' && c.value === ''));
});

test('Deep Review 动作结果在面板内展示且顶部不重复，普通后台保存与旧版全局 Flash 不变', async t => {
  const { fetcher } = mockGoogle([{ name: 'documents/reg' }, { pastReviewCount: 0 }]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed('面板提示报告');
  const estimate = await s.post(`/admin/reports/${r.id}/deep-review/estimate`, params(r));
  assert.equal(estimate.statusCode, 303);
  assert.equal(estimate.headers.location, `/admin/reports/${r.id}#deep-review`);
  const estimateFlash = flashOf(estimate);
  assert.equal(estimateFlash.type, 'ok');
  assert.equal(estimateFlash.scope, 'deep-review');
  assert.equal(estimateFlash.reportId, r.id);
  assert.equal(estimateFlash.action, 'estimate');
  assert.equal(estimateFlash.text, '暂无历史参考样本');
  const estimatePage = await followFlash(s, estimate);
  assert.equal(topFlashOf(estimatePage.body), '', '顶部全局区域不重复展示 Deep Review 结果');
  const estimatePanel = deepReviewPanelOf(estimatePage.body);
  assert.match(estimatePanel, /<div class="deep-review-feedback" data-deep-review-feedback><div class="flash ok deep-review-result" data-deep-review-result tabindex="-1" role="status">暂无历史参考样本<\/div><\/div>/);
  assert.match(estimatePanel, new RegExp(`data-deep-review-row="\\d+"`));
  assert.match(estimatePanel, /删除预估并清理/);
  const formEnd = estimatePanel.indexOf('</form>');
  const feedbackAt = estimatePanel.indexOf('data-deep-review-feedback');
  assert.ok(formEnd >= 0 && feedbackAt > formEnd, '面板结果区位于预估/提交表单之后');
  assert.equal((estimatePanel.match(/data-deep-review-result/g) || []).length, 1);
  assert.ok(estimatePage.cookies.some((c) => c.name === 'rs_flash' && c.value === ''), 'GET 消费并清除 Flash Cookie');

  // 旧版 quota 作用域 Cookie 仍兼容在额度区消费
  const legacyQuotaFlash = Buffer.from(JSON.stringify({
    type: 'ok', text: '旧版额度提示', scope: 'deep-review-quota', reportId: r.id,
  })).toString('base64url');
  const legacyQuotaPage = await s.app.inject({
    url: `/admin/reports/${r.id}`, cookies: { ...s.cookies, rs_flash: legacyQuotaFlash },
  });
  assert.match(deepReviewPanelOf(legacyQuotaPage.body),
    /<div class="flash ok deep-review-quota-result" data-deep-review-result tabindex="-1" role="status">旧版额度提示<\/div>/);
  assert.equal(topFlashOf(legacyQuotaPage.body), '');
  assert.equal((legacyQuotaPage.body.match(/旧版额度提示/g) || []).length, 1);

  // 旧版无作用域全局 Flash 仍展示在顶部
  const legacy = Buffer.from(JSON.stringify({ type: 'ok', text: '旧版全局提示' })).toString('base64url');
  const legacyPage = await s.app.inject({ url: '/admin', cookies: { ...s.cookies, rs_flash: legacy } });
  assert.equal(legacyPage.statusCode, 200);
  assert.match(topFlashOf(legacyPage.body), /<div class="flash ok" role="status">旧版全局提示<\/div>/);
  assert.equal((legacyPage.body.match(/旧版全局提示/g) || []).length, 1);
  assert.ok(legacyPage.cookies.some((c) => c.name === 'rs_flash' && c.value === ''));

  // 普通后台保存仍走顶部全局 Flash
  const save = await s.post(`/admin/reports/${r.id}`, {
    title: r.title, summary: r.summary, category: r.category, tags: r.tags, visibility: r.visibility,
  });
  assert.equal(save.statusCode, 303);
  const saveFlash = flashOf(save);
  assert.equal(saveFlash.type, 'ok');
  assert.equal(saveFlash.text, '已保存');
  assert.equal(saveFlash.scope, undefined);
  const savePage = await followFlash(s, save);
  assert.match(topFlashOf(savePage.body), /<div class="flash ok" role="status">已保存<\/div>/);
  assert.doesNotMatch(deepReviewPanelOf(savePage.body), /deep-review-quota-result|已保存/);
  assert.equal((savePage.body.match(/>已保存</g) || []).length, 1);
});

test('全部 Deep Review 动作成功与失败均在面板内展示且顶部不重复', async t => {
  const { calls, fetcher } = mockGoogle([
    { name: 'documents/d1' }, { pastReviewCount: 0 },
    { name: 'operations/documents/d1/reviews/op1' },
    {},
    { done: true, response: { name: 'documents/d1/reviews/op1' } },
    { state: 'SUCCEEDED', result: { reviewMarkdown: '<script>外审原文</script>' } },
    {},
    { name: 'documents/d2' }, { pastReviewCount: 0 },
    {},
    { name: 'documents/d3' }, 500,
    {},
  ]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed('全动作提示报告');
  const base = `/admin/reports/${r.id}/deep-review/`;
  const checkFlash = async (res, action, type, text) => {
    assert.equal(res.statusCode, 303);
    assert.equal(res.headers.location, `/admin/reports/${r.id}#deep-review`);
    const flash = flashOf(res);
    assert.equal(flash.type, type);
    assert.equal(flash.scope, 'deep-review');
    assert.equal(flash.reportId, r.id);
    assert.equal(flash.action, action);
    assert.equal(flash.text, text);
    const page = await followFlash(s, res);
    assert.equal(page.statusCode, 200);
    assert.equal(topFlashOf(page.body), '', `${action}/${type} 顶部不重复`);
    const panel = deepReviewPanelOf(page.body);
    const role = type === 'error' ? 'alert' : 'status';
    if (action === 'quota') {
      assert.ok(panel.includes(`<div class="flash ${type} deep-review-quota-result" data-deep-review-result tabindex="-1" role="${role}">${text}</div>`));
    } else {
      assert.ok(panel.includes(`<div class="deep-review-feedback" data-deep-review-feedback><div class="flash ${type} deep-review-result" data-deep-review-result tabindex="-1" role="${role}">${text}</div></div>`), `${action} 结果位于面板反馈区`);
    }
    assert.equal((panel.match(new RegExp(`>${text}<`, 'g')) || []).length, 1, '面板内同一结果节点仅渲染一次');
    return page;
  };

  let res = await s.post(base + 'estimate', params(r));
  let page = await checkFlash(res, 'estimate', 'ok', '暂无历史参考样本');
  let panel = deepReviewPanelOf(page.body);
  const id1 = s.db.get('SELECT id FROM deep_reviews ORDER BY id DESC LIMIT 1').id;
  assert.match(panel, new RegExp(`data-deep-review-row="${id1}"`));

  res = await s.post(base + 'estimate', { ...params(r), topology: 'BAD' });
  await checkFlash(res, 'estimate', 'error', '档位或请求标识无效');

  const submitData = params(r);
  res = await s.post(base + 'submit', submitData);
  page = await checkFlash(res, 'submit', 'ok', '已提交外审，请按需刷新进度');
  const id2 = s.db.get('SELECT id FROM deep_reviews ORDER BY id DESC LIMIT 1').id;
  assert.notEqual(id2, id1);
  assert.equal(s.db.get('SELECT status FROM deep_reviews WHERE id=:id', { id: id2 }).status, 'pending');
  assert.match(deepReviewPanelOf(page.body), /刷新进度/);

  res = await s.post(base + 'submit', submitData);
  await checkFlash(res, 'submit', 'error', '该请求已处理，请刷新查看');

  res = await s.post(base + 'refresh', { id: 999999 });
  await checkFlash(res, 'refresh', 'error', '未找到外审记录');

  res = await s.post(base + 'refresh', { id: id2 });
  await checkFlash(res, 'refresh', 'ok', '外审进行中');
  assert.equal(s.db.get('SELECT status FROM deep_reviews WHERE id=:id', { id: id2 }).status, 'running');

  res = await s.post(base + 'refresh', { id: id2 });
  page = await checkFlash(res, 'refresh', 'ok', '外审已完成');
  panel = deepReviewPanelOf(page.body);
  assert.match(panel, new RegExp(`<details class="fold" data-deep-review-raw="${id2}">`));
  assert.match(panel, /&lt;script&gt;外审原文&lt;\/script&gt;/);
  assert.doesNotMatch(panel, /<script>外审原文/);
  assert.match(panel, /清理远端文档/);

  res = await s.post(base + 'clean', { id: id2 });
  page = await checkFlash(res, 'clean', 'ok', '已清理远端文档，本地结果保留');
  panel = deepReviewPanelOf(page.body);
  assert.match(panel, /远端已清理/);
  assert.ok(s.db.get('SELECT document_deleted_at FROM deep_reviews WHERE id=:id', { id: id2 }).document_deleted_at);

  res = await s.post(base + 'clean', { id: 999999 });
  await checkFlash(res, 'clean', 'error', '未找到外审记录');

  res = await s.post(base + 'estimate', params(r));
  await checkFlash(res, 'estimate', 'ok', '暂无历史参考样本');
  const id3 = s.db.get('SELECT id FROM deep_reviews ORDER BY id DESC LIMIT 1').id;
  assert.notEqual(id3, id2);

  res = await s.post(base + 'discard', { id: id3 });
  page = await checkFlash(res, 'discard', 'ok', '已删除预估记录并清理远端文档');
  panel = deepReviewPanelOf(page.body);
  assert.doesNotMatch(panel, new RegExp(`data-deep-review-row="${id3}"`));
  assert.match(panel, new RegExp(`data-deep-review-row="${id2}"`));
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM deep_reviews WHERE id=:id', { id: id3 }).n, 0);

  res = await s.post(base + 'discard', { id: id2 });
  await checkFlash(res, 'discard', 'error', '只能删除未提交外审的预估或失败记录');

  res = await s.post(base + 'estimate', params(r));
  page = await checkFlash(res, 'estimate', 'error', 'Deep Review 上游请求失败（HTTP 500）');
  panel = deepReviewPanelOf(page.body);
  const id4 = s.db.get('SELECT id FROM deep_reviews ORDER BY id DESC LIMIT 1').id;
  assert.equal(s.db.get('SELECT status FROM deep_reviews WHERE id=:id', { id: id4 }).status, 'failed');
  assert.match(panel, /删除失败记录并清理/);

  res = await s.post(base + 'discard', { id: id4 });
  page = await checkFlash(res, 'discard', 'ok', '已删除失败记录并清理远端文档');
  panel = deepReviewPanelOf(page.body);
  assert.doesNotMatch(panel, new RegExp(`data-deep-review-row="${id4}"`));
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM deep_reviews WHERE id=:id', { id: id4 }).n, 0);
  assert.equal(calls.length, 13);
  const auditText = s.db.all("SELECT detail FROM audit WHERE action LIKE 'deepReview.%'").map((x) => x.detail).join('\n');
  assert.doesNotMatch(auditText, /外审原文|private-(access|client|gemini|refresh)/);
});

test('Deep Review 恢复动作成功与失败均在面板内展示并沿用原请求恢复', async t => {
  const { calls, fetcher } = mockGoogle([
    { name: 'documents/r1' }, { pastReviewCount: 0 },
    new DOMException('private-access', 'TimeoutError'),
    { name: 'operations/documents/r1/reviews/op2' },
  ]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed('恢复提示报告');
  const base = `/admin/reports/${r.id}/deep-review/`;
  const estimate = await s.post(base + 'estimate', params(r));
  assert.equal(estimate.statusCode, 303);
  assert.equal(flashOf(estimate).action, 'estimate');
  const id1 = s.db.get('SELECT id FROM deep_reviews ORDER BY id DESC LIMIT 1').id;
  const submitting = await s.post(base + 'submit', params(r));
  assert.equal(submitting.statusCode, 303);
  assert.equal(flashOf(submitting).action, 'submit');
  assert.equal(flashOf(submitting).type, 'error');
  assert.equal(flashOf(submitting).text, 'Deep Review 请求超时');
  const id2 = s.db.get('SELECT id FROM deep_reviews ORDER BY id DESC LIMIT 1').id;
  assert.equal(s.db.get('SELECT status FROM deep_reviews WHERE id=:id', { id: id2 }).status, 'submitting');
  const timeoutPage = await followFlash(s, submitting);
  assert.equal(topFlashOf(timeoutPage.body), '');
  assert.match(deepReviewPanelOf(timeoutPage.body), /用原请求恢复/);

  const failed = await s.post(base + 'recover', { id: id1 });
  assert.equal(failed.statusCode, 303);
  assert.equal(flashOf(failed).scope, 'deep-review');
  assert.equal(flashOf(failed).action, 'recover');
  assert.equal(flashOf(failed).type, 'error');
  assert.equal(flashOf(failed).text, '无需恢复');
  const failedPage = await followFlash(s, failed);
  assert.equal(topFlashOf(failedPage.body), '');
  assert.match(deepReviewPanelOf(failedPage.body), /<div class="deep-review-feedback" data-deep-review-feedback><div class="flash error deep-review-result" data-deep-review-result tabindex="-1" role="alert">无需恢复<\/div><\/div>/);

  const recovered = await s.post(base + 'recover', { id: id2 });
  assert.equal(recovered.statusCode, 303);
  assert.equal(flashOf(recovered).action, 'recover');
  assert.equal(flashOf(recovered).type, 'ok');
  assert.equal(flashOf(recovered).text, '已提交外审，请按需刷新进度');
  const recoveredPage = await followFlash(s, recovered);
  assert.equal(topFlashOf(recoveredPage.body), '');
  const recoveredPanel = deepReviewPanelOf(recoveredPage.body);
  assert.match(recoveredPanel, /data-deep-review-row="\d+"/);
  assert.match(recoveredPanel, /刷新进度/);
  assert.equal(s.db.get('SELECT status FROM deep_reviews WHERE id=:id', { id: id2 }).status, 'pending');
  assert.equal(calls.length, 4);
  const recoverAudits = s.db.all("SELECT detail FROM audit WHERE action = 'deepReview.recover'").map((row) => JSON.parse(row.detail));
  assert.deepEqual(recoverAudits.map((x) => x.outcome), ['error', 'ok']);
});

test('Deep Review 异步 JSON：提交超时返回可恢复记录，恢复复用原请求并返回 409 业务错误', async t => {
  const { calls, fetcher } = mockGoogle([
    { name: 'documents/ar1' }, { pastReviewCount: 0 },
    new DOMException('private-access', 'TimeoutError'),
    { name: 'operations/documents/ar1/reviews/op1' },
  ]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed('异步恢复报告');
  const base = `/admin/reports/${r.id}/deep-review/`;
  const expectJson = (res, status) => {
    assert.equal(res.statusCode, status, res.body);
    assert.match(res.headers['content-type'], /^application\/json/);
    assert.equal(res.headers.location, undefined);
    assertNoFlashCookie(res);
    return res.json();
  };

  let res = await ajaxPost(s, base + 'estimate', {
    version: r.current_version_id, topology: 'HIGH', requestId: randomUUID(),
  });
  let data = expectJson(res, 200);
  assert.equal(data.action, 'estimate');
  assert.equal(data.type, 'ok');
  const estimateId = requestIdOf(data.html);
  assert.ok(estimateId);
  const estimateRowId = s.db.get('SELECT id FROM deep_reviews ORDER BY id DESC LIMIT 1').id;
  assert.equal(s.db.get('SELECT status FROM deep_reviews WHERE id=:id', { id: estimateRowId }).status, 'estimated');

  // 提交上游超时：504 JSON 返回最新面板，包含待恢复行、恢复按钮与新 requestId。
  const submitRequestId = randomUUID();
  res = await ajaxPost(s, base + 'submit', {
    version: r.current_version_id, topology: 'HIGH', requestId: submitRequestId,
  });
  data = expectJson(res, 504);
  assert.equal(data.ok, false);
  assert.equal(data.action, 'submit');
  assert.equal(data.type, 'error');
  assert.equal(data.message, 'Deep Review 请求超时');
  const timeoutRequestId = requestIdOf(data.html);
  assert.ok(timeoutRequestId);
  assert.notEqual(timeoutRequestId, estimateId);
  assert.match(data.html, new RegExp(`data-deep-review-row="${estimateRowId}"`));
  assert.match(data.html, /用原请求恢复/);
  assert.match(data.html, /提交结果未知，请用原请求恢复/);
  assert.doesNotMatch(data.html, /private-access/);
  assert.doesNotMatch(res.body, /private-(access|client|gemini|refresh)/);
  const submittingRow = s.db.get('SELECT id, request_id, status FROM deep_reviews WHERE request_id=:requestId', {
    requestId: submitRequestId,
  });
  assert.ok(submittingRow);
  assert.equal(submittingRow.status, 'submitting');
  const submittingId = submittingRow.id;
  assert.match(data.html, new RegExp(`data-deep-review-row="${submittingId}"`));

  // 同一 requestId 重复提交：在落库查重阶段返回 409 JSON，不再调用 Google，面板仍保留恢复入口。
  res = await ajaxPost(s, base + 'submit', {
    version: r.current_version_id, topology: 'HIGH', requestId: submitRequestId,
  });
  data = expectJson(res, 409);
  assert.equal(data.ok, false);
  assert.equal(data.action, 'submit');
  assert.equal(data.type, 'error');
  assert.equal(data.message, '该请求已处理，请刷新查看');
  assert.match(data.html, /role="alert">该请求已处理，请刷新查看<\/div>/);
  assert.match(data.html, /用原请求恢复/);
  const conflictRequestId = requestIdOf(data.html);
  assert.ok(conflictRequestId);
  assert.notEqual(conflictRequestId, timeoutRequestId);
  assert.equal(calls.length, 3, '重复请求不再次调用 Google');

  // 用原请求恢复：200 JSON 变为 pending，复用数据库中的原 requestId，面板出现刷新进度按钮。
  const callsBeforeRecover = calls.length;
  res = await ajaxPost(s, base + 'recover', { id: submittingId });
  data = expectJson(res, 200);
  assert.equal(data.ok, true);
  assert.equal(data.action, 'recover');
  assert.equal(data.type, 'ok');
  assert.equal(data.message, '已提交外审，请按需刷新进度');
  assert.match(data.html, new RegExp(`data-deep-review-row="${submittingId}"`));
  assert.match(data.html, /刷新进度/);
  assert.doesNotMatch(data.html, /用原请求恢复/);
  const recoveredRequestId = requestIdOf(data.html);
  assert.ok(recoveredRequestId);
  assert.notEqual(recoveredRequestId, conflictRequestId);
  assert.equal(s.db.get('SELECT status FROM deep_reviews WHERE id=:id', { id: submittingId }).status, 'pending');
  assert.equal(s.db.get('SELECT request_id FROM deep_reviews WHERE id=:id', { id: submittingId }).request_id, submitRequestId);
  const recoverCalls = calls.slice(callsBeforeRecover);
  assert.equal(recoverCalls.length, 1);
  assert.match(recoverCalls[0].url, new RegExp(`/v1/documents/ar1/reviews\\?requestId=${submitRequestId}$`));
  assert.equal(JSON.parse(recoverCalls[0].body).runConfig.topology, 'HIGH');

  // 非 submitting 行再次恢复：返回 409 JSON「无需恢复」，不调用 Google，面板保留 pending 状态。
  const callsBeforeNoRecover = calls.length;
  res = await ajaxPost(s, base + 'recover', { id: submittingId });
  data = expectJson(res, 409);
  assert.equal(data.ok, false);
  assert.equal(data.action, 'recover');
  assert.equal(data.type, 'error');
  assert.equal(data.message, '无需恢复');
  assert.match(data.html, /role="alert">无需恢复<\/div>/);
  assert.match(data.html, /刷新进度/);
  assert.ok(requestIdOf(data.html));
  assert.equal(calls.length, callsBeforeNoRecover, '无需恢复在调用 Google 前拒绝');

  // 同一版本已有 pending 外审时再次提交新请求：返回 409 JSON，面板仍显示当前进行中记录。
  res = await ajaxPost(s, base + 'submit', {
    version: r.current_version_id, topology: 'HIGH', requestId: randomUUID(),
  });
  data = expectJson(res, 409);
  assert.equal(data.ok, false);
  assert.equal(data.action, 'submit');
  assert.equal(data.message, '该版本已有外审进行中，请先刷新或恢复原任务');
  assert.match(data.html, /role="alert">该版本已有外审进行中，请先刷新或恢复原任务<\/div>/);
  assert.match(data.html, /刷新进度/);
  assert.match(data.html, new RegExp(`data-deep-review-row="${submittingId}"`));
  assert.ok(requestIdOf(data.html));
  assert.equal(calls.length, callsBeforeNoRecover, '已有进行中任务时不调用 Google');

  assert.doesNotMatch(res.body, /private-(access|client|gemini|refresh)/);
  assert.ok(!res.body.toLowerCase().includes('<script'), '响应不得包含 script 标签');
  const auditRows = s.db.all("SELECT detail FROM audit WHERE action LIKE 'deepReview.%'").map((x) => JSON.parse(x.detail));
  assert.ok(auditRows.some((x) => x.action === 'estimate' && x.outcome === 'ok'));
  assert.ok(auditRows.some((x) => x.action === 'submit' && x.outcome === 'error' && x.httpStatus === 504));
  assert.ok(auditRows.some((x) => x.action === 'submit' && x.outcome === 'error' && x.httpStatus === 409));
  assert.ok(auditRows.some((x) => x.action === 'recover' && x.outcome === 'ok' && x.status === 'pending'));
  assert.ok(auditRows.some((x) => x.action === 'recover' && x.outcome === 'error' && x.httpStatus === 409));
  assert.ok(auditRows.every((x) => x.reportId === r.id));
  const auditText = s.db.all("SELECT detail FROM audit WHERE action LIKE 'deepReview.%'").map((x) => x.detail).join('\n');
  assert.doesNotMatch(auditText, /外审原文|提交结果未知|private-(access|client|gemini|refresh)/);
});

test('Deep Review 异步 JSON：连续动作返回最新面板与新 requestId，不写 Flash 不跳转', async t => {
  const { calls, fetcher } = mockGoogle([
    { maxReviewCountPerWeek: 5, usedReviewCount: 1, remainingReviewCount: 4 },
    { name: 'documents/a1' }, { pastReviewCount: 0 },
    { name: 'operations/documents/a1/reviews/op1' },
    { done: true, response: { name: 'documents/a1/reviews/op1' } },
    { state: 'SUCCEEDED', result: { reviewMarkdown: '<script>AJAX 外审</script>' } },
    {},
  ]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed('异步面板报告');
  const base = `/admin/reports/${r.id}/deep-review/`;
  const expectJson = (res, status) => {
    assert.equal(res.statusCode, status, res.body);
    assert.match(res.headers['content-type'], /^application\/json/);
    assert.equal(res.headers.location, undefined);
    assertNoFlashCookie(res);
    assert.match(String(res.headers.vary || ''), /Accept/i);
    return res.json();
  };

  let res = await ajaxPost(s, base + 'quota');
  let data = expectJson(res, 200);
  assert.deepEqual({ ok: data.ok, action: data.action, type: data.type }, { ok: true, action: 'quota', type: 'ok' });
  assert.match(data.message, /滚动 7 天额度 5，已用 1，免费可用共 4 次/);
  assert.match(data.html, /<section class="panel" id="deep-review">/);
  assert.match(data.html, /<div class="flash ok deep-review-quota-result" data-deep-review-result tabindex="-1" role="status">滚动 7 天额度 5/);
  assert.doesNotMatch(data.html, /<html|admin-nav/);
  const firstId = requestIdOf(data.html);
  assert.ok(firstId);

  res = await ajaxPost(s, base + 'estimate', { version: r.current_version_id, topology: 'HIGH', requestId: firstId });
  data = expectJson(res, 200);
  assert.equal(data.action, 'estimate');
  assert.equal(data.type, 'ok');
  assert.equal(data.message, '暂无历史参考样本');
  assert.match(data.html, /data-deep-review-feedback/);
  assert.match(data.html, /<div class="flash ok deep-review-result" data-deep-review-result tabindex="-1" role="status">暂无历史参考样本<\/div>/);
  assert.match(data.html, /data-deep-review-row="\d+"/);
  const secondId = requestIdOf(data.html);
  assert.ok(secondId);
  assert.notEqual(secondId, firstId);

  res = await ajaxPost(s, base + 'submit', { version: r.current_version_id, topology: 'HIGH', requestId: secondId });
  data = expectJson(res, 200);
  assert.equal(data.action, 'submit');
  assert.equal(data.message, '已提交外审，请按需刷新进度');
  assert.match(data.html, /刷新进度/);
  const submitId = s.db.get('SELECT id FROM deep_reviews ORDER BY id DESC LIMIT 1').id;
  const thirdId = requestIdOf(data.html);
  assert.ok(thirdId);
  assert.notEqual(thirdId, secondId);

  res = await ajaxPost(s, base + 'refresh', { id: submitId });
  data = expectJson(res, 200);
  assert.equal(data.action, 'refresh');
  assert.equal(data.message, '外审已完成');
  assert.match(data.html, new RegExp(`<details class="fold" data-deep-review-raw="${submitId}">`));
  assert.match(data.html, /&lt;script&gt;AJAX 外审&lt;\/script&gt;/);
  assert.doesNotMatch(data.html, /<script>AJAX 外审/);
  assert.match(data.html, /清理远端文档/);
  const fourthId = requestIdOf(data.html);
  assert.ok(fourthId);
  assert.notEqual(fourthId, thirdId);

  res = await ajaxPost(s, base + 'clean', { id: submitId });
  data = expectJson(res, 200);
  assert.equal(data.action, 'clean');
  assert.equal(data.message, '已清理远端文档，本地结果保留');
  assert.match(data.html, /远端已清理/);
  assert.doesNotMatch(data.html, /action="[^"]*\/deep-review\/clean"/);
  const fifthId = requestIdOf(data.html);
  assert.ok(fifthId);
  assert.notEqual(fifthId, fourthId);
  assert.doesNotMatch(res.body, /private-(access|client|gemini|refresh)|<script>AJAX 外审/);
  assert.equal(calls.length, 7);
  const audit = s.db.all("SELECT detail FROM audit WHERE action LIKE 'deepReview.%'").map((x) => JSON.parse(x.detail));
  assert.ok(audit.length >= 5);
  assert.ok(audit.every((x) => x.outcome === 'ok'));
});

test('Deep Review 异步 JSON：discard 移除记录后保留提示、空列表与脱敏错误', async t => {
  const { fetcher } = mockGoogle([
    { name: 'documents/d1' }, { pastReviewCount: 0 }, {},
    { name: 'documents/d2' }, 500, {},
  ]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed('异步删除报告');
  const base = `/admin/reports/${r.id}/deep-review/`;
  let res = await ajaxPost(s, base + 'estimate', {
    version: r.current_version_id, topology: 'HIGH', requestId: randomUUID(),
  });
  assert.equal(res.statusCode, 200, res.body);
  let data = res.json();
  const id1 = s.db.get('SELECT id FROM deep_reviews ORDER BY id DESC LIMIT 1').id;
  const idBeforeDiscard = requestIdOf(data.html);
  assert.ok(idBeforeDiscard);

  res = await ajaxPost(s, base + 'discard', { id: id1 });
  assert.equal(res.statusCode, 200, res.body);
  assertNoFlashCookie(res);
  data = res.json();
  assert.equal(data.action, 'discard');
  assert.equal(data.type, 'ok');
  assert.equal(data.message, '已删除预估记录并清理远端文档');
  assert.match(data.html, /<div class="flash ok deep-review-result" data-deep-review-result tabindex="-1" role="status">已删除预估记录并清理远端文档<\/div>/);
  assert.match(data.html, /data-deep-review-empty/);
  assert.match(data.html, /暂无外审记录/);
  assert.doesNotMatch(data.html, /data-deep-review-row=/);
  assert.doesNotMatch(data.html, /清理或删除预估会移除共享远端文档/);
  const afterDiscardId = requestIdOf(data.html);
  assert.ok(afterDiscardId);
  assert.notEqual(afterDiscardId, idBeforeDiscard);

  res = await ajaxPost(s, base + 'estimate', {
    version: r.current_version_id, topology: 'HIGH', requestId: randomUUID(),
  });
  assert.equal(res.statusCode, 502, res.body);
  assertNoFlashCookie(res);
  assert.equal(res.headers.location, undefined);
  data = res.json();
  assert.equal(data.ok, false);
  assert.equal(data.action, 'estimate');
  assert.equal(data.type, 'error');
  assert.equal(data.message, 'Deep Review 上游请求失败（HTTP 500）');
  assert.match(data.html, /role="alert">Deep Review 上游请求失败（HTTP 500）<\/div>/);
  assert.match(data.html, /删除失败记录并清理/);
  assert.doesNotMatch(JSON.stringify(data), /private-access/);
  const id2 = s.db.get('SELECT id FROM deep_reviews ORDER BY id DESC LIMIT 1').id;
  const failedIdBefore = requestIdOf(data.html);
  assert.ok(failedIdBefore);

  res = await ajaxPost(s, base + 'discard', { id: id2 });
  assert.equal(res.statusCode, 200, res.body);
  assertNoFlashCookie(res);
  data = res.json();
  assert.equal(data.action, 'discard');
  assert.equal(data.message, '已删除失败记录并清理远端文档');
  assert.match(data.html, /role="status">已删除失败记录并清理远端文档<\/div>/);
  assert.match(data.html, /data-deep-review-empty/);
  assert.doesNotMatch(data.html, /data-deep-review-row=/);
  assert.notEqual(requestIdOf(data.html), failedIdBefore);
});

test('Deep Review 异步 JSON 错误契约：400/404/429/502/503/504 状态码、脱敏与 html:null 边界', async t => {
  const { fetcher } = mockGoogle([429, 500, new DOMException('private-access', 'TimeoutError')]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed('异步错误报告');
  const base = `/admin/reports/${r.id}/deep-review/`;
  const sentId = randomUUID();
  let res = await ajaxPost(s, base + 'estimate', {
    version: r.current_version_id, topology: 'BAD', requestId: sentId,
  });
  assert.equal(res.statusCode, 400, res.body);
  assertNoFlashCookie(res);
  assert.equal(res.headers.location, undefined);
  let data = res.json();
  assert.equal(data.ok, false);
  assert.equal(data.action, 'estimate');
  assert.equal(data.type, 'error');
  assert.equal(data.message, '档位或请求标识无效');
  assert.match(data.html, /role="alert">档位或请求标识无效<\/div>/);
  const firstId = requestIdOf(data.html);
  assert.ok(firstId);
  assert.notEqual(firstId, sentId);

  res = await ajaxPost(s, '/admin/reports/999999/deep-review/quota');
  assert.equal(res.statusCode, 404, res.body);
  assertNoFlashCookie(res);
  assert.equal(res.headers.location, undefined);
  data = res.json();
  assert.equal(data.ok, false);
  assert.equal(data.action, 'quota');
  assert.equal(data.message, '报告不存在');
  assert.equal(data.html, null);

  res = await ajaxPost(s, base + 'quota');
  assert.equal(res.statusCode, 429, res.body);
  assertNoFlashCookie(res);
  data = res.json();
  assert.equal(data.ok, false);
  assert.equal(data.action, 'quota');
  assert.equal(data.type, 'error');
  assert.equal(data.message, 'Deep Review 上游请求失败（HTTP 429）');
  assert.match(data.html, /role="alert">Deep Review 上游请求失败（HTTP 429）<\/div>/);
  const secondId = requestIdOf(data.html);
  assert.ok(secondId);
  assert.notEqual(secondId, firstId);

  res = await ajaxPost(s, base + 'quota');
  assert.equal(res.statusCode, 502, res.body);
  assertNoFlashCookie(res);
  data = res.json();
  assert.equal(data.message, 'Deep Review 上游请求失败（HTTP 500）');
  assert.match(data.html, /Deep Review 上游请求失败（HTTP 500）/);
  const thirdId = requestIdOf(data.html);
  assert.ok(thirdId);
  assert.notEqual(thirdId, secondId);

  res = await ajaxPost(s, base + 'quota');
  assert.equal(res.statusCode, 504, res.body);
  assertNoFlashCookie(res);
  data = res.json();
  assert.equal(data.message, 'Deep Review 请求超时');
  assert.match(data.html, /role="alert">Deep Review 请求超时<\/div>/);
  assert.ok(requestIdOf(data.html));
  assert.doesNotMatch(res.body, /private-(access|client|gemini|refresh)/);

  const off = await setup(t);
  const a = off.seed('禁用报告');
  res = await ajaxPost(off, `/admin/reports/${a.id}/deep-review/quota`);
  assert.equal(res.statusCode, 503, res.body);
  assertNoFlashCookie(res);
  assert.equal(res.headers.location, undefined);
  data = res.json();
  assert.equal(data.ok, false);
  assert.equal(data.action, 'quota');
  assert.match(data.message, /未启用或凭据不完整/);
  assert.equal(data.html, null);
});

test('Deep Review 异步写库后意外 5xx 返回最新面板，渲染异常降级 html:null', async t => {
  let failOnce = true;
  const { fetcher } = mockGoogle([{ name: 'documents/w1' }, { pastReviewCount: 0 }]);
  const s = await setup(t, { deepReview }, fetcher, (rawDb) => {
    const wrapped = Object.create(rawDb);
    wrapped.run = (sql, params) => {
      if (failOnce && /SET estimate=/.test(sql)) {
        failOnce = false;
        throw new Error('simulated internal failure');
      }
      return rawDb.run(sql, params);
    };
    return wrapped;
  });
  const r = s.seed('写库后失败报告');
  const base = `/admin/reports/${r.id}/deep-review/`;
  const sentId = randomUUID();
  let res = await ajaxPost(s, base + 'estimate', {
    version: r.current_version_id, topology: 'HIGH', requestId: sentId,
  });
  assert.equal(res.statusCode, 500, res.body);
  assertNoFlashCookie(res);
  assert.equal(res.headers.location, undefined);
  let data = res.json();
  assert.equal(data.ok, false);
  assert.equal(data.action, 'estimate');
  assert.equal(data.type, 'error');
  assert.equal(data.message, '服务器内部错误，请查看日志');
  assert.ok(data.html && data.html.includes('id="deep-review"'));
  assert.match(data.html, /失败/);
  assert.match(data.html, /删除失败记录并清理/);
  const freshId = requestIdOf(data.html);
  assert.ok(freshId);
  assert.notEqual(freshId, sentId);
  assert.equal(s.db.get('SELECT status FROM deep_reviews ORDER BY id DESC LIMIT 1').status, 'failed');
  assert.doesNotMatch(res.body, /simulated internal failure/);

  s.db.run("UPDATE deep_reviews SET run_config='not-json'");
  res = await ajaxPost(s, base + 'estimate', {
    version: r.current_version_id, topology: 'BAD', requestId: randomUUID(),
  });
  assert.equal(res.statusCode, 400, res.body);
  assertNoFlashCookie(res);
  data = res.json();
  assert.equal(data.ok, false);
  assert.equal(data.action, 'estimate');
  assert.equal(data.message, '档位或请求标识无效');
  assert.equal(data.html, null);
});

test('Deep Review 异步安全边界：401/403 纯文本，415/413 按同源与 CSRF 降级，上游 429 保持 JSON', async t => {
  const { calls, fetcher } = mockGoogle([
    { name: 'documents/s1' }, { pastReviewCount: 0 }, 429,
  ]);
  const s = await setup(t, { deepReview, publicUrl: 'https://reports.test' }, fetcher);
  const r = s.seed('安全边界报告');
  const base = `/admin/reports/${r.id}/deep-review/`;
  await s.post(base + 'estimate', params(r));
  s.db.run("UPDATE deep_reviews SET raw_text='SECRET_RAW_TEXT'");
  const origin = 'https://reports.test';
  const multipartHeaders = (extra = {}) => ({
    'content-type': 'multipart/form-data; boundary=q',
    accept: 'application/json',
    ...extra,
  });
  const assertNoLeak = (res) => {
    assertNoFlashCookie(res);
    assert.equal(res.headers.location, undefined);
    assert.ok(!res.body.includes('SECRET_RAW_TEXT'));
    assert.ok(!res.body.includes(s.csrf));
    assert.ok(!res.body.includes('private-'));
  };

  let res = await s.app.inject({
    method: 'POST', url: base + 'quota', headers: { ...form, accept: 'application/json' }, payload: 'a=b',
  });
  assert.equal(res.statusCode, 401);
  assert.match(res.headers['content-type'], /^text\/plain/);
  assert.match(res.body, /登录已过期/);
  assertNoLeak(res);

  res = await s.app.inject({
    method: 'POST', url: base + 'quota', cookies: s.cookies,
    headers: { ...form, accept: 'application/json', origin }, payload: 'a=b',
  });
  assert.equal(res.statusCode, 403);
  assert.match(res.headers['content-type'], /^text\/plain/);
  assert.match(res.body, /表单已过期/);
  assertNoLeak(res);

  res = await s.app.inject({
    method: 'POST', url: base + 'quota', cookies: s.cookies,
    headers: { ...form, accept: 'application/json', origin: 'https://evil.test' },
    payload: '_csrf=' + s.csrf,
  });
  assert.equal(res.statusCode, 403);
  assert.match(res.headers['content-type'], /^text\/plain/);
  assert.match(res.body, /来源校验失败/);
  assertNoLeak(res);

  res = await s.app.inject({
    method: 'POST', url: base + 'quota', cookies: s.cookies,
    headers: multipartHeaders({ origin: 'https://evil.test', 'x-csrf-token': s.csrf }), payload: '--q--\r\n',
  });
  assert.equal(res.statusCode, 403);
  assert.match(res.headers['content-type'], /^text\/plain/);
  assert.match(res.body, /来源校验失败/);
  assertNoLeak(res);

  for (const token of [null, 'wrong-token']) {
    res = await s.app.inject({
      method: 'POST', url: base + 'quota', cookies: s.cookies,
      headers: multipartHeaders({ origin, ...(token ? { 'x-csrf-token': token } : {}) }),
      payload: '--q--\r\n',
    });
    assert.equal(res.statusCode, 415, res.body);
    assert.match(res.headers['content-type'], /^application\/json/);
    const data = res.json();
    assert.equal(data.ok, false);
    assert.equal(data.action, 'quota');
    assert.equal(data.type, 'error');
    assert.equal(data.message, '该操作仅接受普通表单提交，不支持文件上传');
    assert.equal(data.html, null);
    assertNoLeak(res);
  }

  res = await s.app.inject({
    method: 'POST', url: base + 'quota', cookies: s.cookies,
    headers: multipartHeaders({ origin, 'x-csrf-token': s.csrf }), payload: '--q--\r\n',
  });
  assert.equal(res.statusCode, 415);
  assert.match(res.headers['content-type'], /^application\/json/);
  let data = res.json();
  assert.equal(data.action, 'quota');
  assert.equal(data.message, '该操作仅接受普通表单提交，不支持文件上传');
  assert.match(data.html, /id="deep-review"/);
  assert.match(data.html, /SECRET_RAW_TEXT/);
  assert.match(data.html, /role="alert">该操作仅接受普通表单提交，不支持文件上传<\/div>/);
  assertNoFlashCookie(res);
  assert.equal(res.headers.location, undefined);
  const requestIdBefore413 = requestIdOf(data.html);

  const big = 'padding=' + 'a'.repeat(17000);
  res = await s.app.inject({
    method: 'POST', url: base + 'estimate', cookies: s.cookies,
    headers: { ...form, accept: 'application/json', origin, 'x-csrf-token': s.csrf }, payload: big,
  });
  assert.equal(res.statusCode, 413, res.body);
  assert.match(res.headers['content-type'], /^application\/json/);
  data = res.json();
  assert.equal(data.ok, false);
  assert.equal(data.action, 'estimate');
  assert.equal(data.type, 'error');
  assert.match(data.message, /large|limit|超过|大|限制/i);
  assert.match(data.html, /id="deep-review"/);
  assert.match(data.html, /SECRET_RAW_TEXT/);
  assertNoFlashCookie(res);
  assert.equal(res.headers.location, undefined);
  const freshId = requestIdOf(data.html);
  assert.ok(freshId);
  assert.notEqual(freshId, requestIdBefore413);

  res = await s.app.inject({
    method: 'POST', url: base + 'estimate', cookies: s.cookies,
    headers: { ...form, accept: 'application/json', origin }, payload: big,
  });
  assert.equal(res.statusCode, 413);
  data = res.json();
  assert.equal(data.action, 'estimate');
  assert.equal(data.html, null);
  assertNoLeak(res);

  res = await s.app.inject({
    method: 'POST', url: base + 'estimate', cookies: s.cookies,
    headers: { ...form, accept: 'application/json', origin: 'https://evil.test', 'x-csrf-token': s.csrf },
    payload: big,
  });
  assert.equal(res.statusCode, 413);
  data = res.json();
  assert.equal(data.html, null);
  assertNoLeak(res);

  res = await s.app.inject({
    method: 'POST', url: base + 'estimate', cookies: s.cookies,
    headers: { ...form, origin }, payload: big,
  });
  assert.equal(res.statusCode, 303);
  assert.equal(res.headers.location, `/admin/reports/${r.id}#deep-review`);
  const flash = flashOf(res);
  assert.equal(flash.scope, 'deep-review');
  assert.equal(flash.reportId, r.id);
  assert.equal(flash.action, 'estimate');
  assert.equal(flash.type, 'error');
  const page = await followFlash(s, res);
  assert.equal(topFlashOf(page.body), '');
  assert.match(deepReviewPanelOf(page.body), /role="alert">[\s\S]*<\/div>/);

  res = await s.app.inject({
    method: 'POST', url: base + 'estimate', cookies: s.cookies,
    headers: { ...form, origin: 'https://evil.test' }, payload: big,
  });
  assert.equal(res.statusCode, 303);
  assert.notEqual(flashOf(res).scope, 'deep-review');

  res = await ajaxPost(s, base + 'quota');
  assert.equal(res.statusCode, 429, res.body);
  data = res.json();
  assert.equal(data.ok, false);
  assert.equal(data.action, 'quota');
  assert.equal(data.type, 'error');
  assert.equal(data.message, 'Deep Review 上游请求失败（HTTP 429）');
  assert.match(data.html, /id="deep-review"/);
  assert.match(data.html, /Deep Review 上游请求失败（HTTP 429）/);
  assertNoFlashCookie(res);
  assert.equal(res.headers.location, undefined);
  assert.doesNotMatch(res.body, /private-(access|client|gemini|refresh)/);
  assert.equal(calls.length, 3);
});

test('Deep Review 全局限流 429 不写 Flash 不跳转：已认证 JSON 保守降级，未认证保持 HTML 错误页', async t => {
  const { fetcher } = mockGoogle([]);
  const s = await setup(t, { deepReview, globalRatePerMin: 4 }, fetcher);
  const r = s.seed('全局限流报告');
  const url = `/admin/reports/${r.id}/deep-review/estimate`;
  const ip = '198.51.100.30';
  for (let i = 0; i < 4; i += 1) {
    const res = await s.app.inject({
      method: 'POST', url, cookies: s.cookies, remoteAddress: ip,
      headers: { ...form, accept: 'application/json', origin: 'https://reports.test' },
      payload: new URLSearchParams({
        _csrf: s.csrf, version: r.current_version_id, topology: 'BAD', requestId: randomUUID(),
      }).toString(),
    });
    assert.equal(res.statusCode, 400, res.body);
  }
  const limited = await s.app.inject({
    method: 'POST', url, cookies: s.cookies, remoteAddress: ip,
    headers: { ...form, accept: 'application/json', origin: 'https://reports.test' },
    payload: '_csrf=' + s.csrf,
  });
  assert.equal(limited.statusCode, 429);
  assert.match(limited.headers['content-type'], /^application\/json/);
  const limitedData = limited.json();
  assert.equal(limitedData.ok, false);
  assert.equal(limitedData.action, 'estimate');
  assert.equal(limitedData.type, 'error');
  assert.match(limitedData.message, /请求过于频繁/);
  assert.equal(limitedData.html, null, '全局限流请求未通过 CSRF 头核验时保守降级 html:null');
  assert.ok(!limited.body.includes('id="deep-review"'));
  assertNoFlashCookie(limited);
  assert.equal(limited.headers.location, undefined);

  // 未登录会话无法进入后台面板渲染分支：全局限流保持 HTML 错误页，仍不写 Flash、不跳转
  const anonymousIp = '198.51.100.31';
  for (let i = 0; i < 4; i += 1) {
    const ok = await s.app.inject({ url: '/healthz', remoteAddress: anonymousIp });
    assert.equal(ok.statusCode, 200);
  }
  const anonymousLimited = await s.app.inject({
    method: 'POST', url, remoteAddress: anonymousIp,
    headers: { ...form, accept: 'application/json', origin: 'https://reports.test' },
    payload: '_csrf=x',
  });
  assert.equal(anonymousLimited.statusCode, 429);
  assert.match(anonymousLimited.headers['content-type'], /^text\/html/);
  assert.ok(!anonymousLimited.body.includes('id="deep-review"'));
  assertNoFlashCookie(anonymousLimited);
  assert.equal(anonymousLimited.headers.location, undefined);
});

function hiddenFieldValue(body, name) {
  const m = body.match(new RegExp(`<input type="hidden" name="${name}" value="([^"]*)"`));
  if (!m) return null;
  return m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

test('再审议预研错误 400/413 直渲染：安全回显、阈值边界、版本状态比对与不重绑', async (t) => {
  const s = await setup(t);
  const r = s.seed('回显范围报告');
  const url = `/admin/reports/${r.id}/review`;
  const page = await s.app.inject({ url, cookies: s.cookies });
  assert.equal(page.statusCode, 200);
  const state = hiddenFieldValue(page.body, 'versionState');
  assert.ok(state, 'GET 表单携带 versionState');
  assert.equal(hiddenFieldValue(page.body, 'version'), String(r.current_version_id));
  const counts = () => ({
    topics: s.db.get('SELECT COUNT(*) AS n FROM topics').n,
    pre: s.db.get('SELECT COUNT(*) AS n FROM topic_pre_research').n,
    events: s.db.get('SELECT COUNT(*) AS n FROM topic_events').n,
    audits: s.db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'report.review'").n,
  });
  const zero = counts();

  const reason = '保留审议要求PRERESEARCH_ECHO_BODY';
  const script = '<script>alert(1)</script>PRERESEARCH_ECHO_361';
  let res = await s.post(url, {
    version: r.current_version_id, versionState: state, body: reason, reportType: 'implementation',
    reportBodyMaxWords: '1500', preResearchMode: 'foo', preResearchContent: script,
  });
  assert.equal(res.statusCode, 400);
  assert.ok(!res.cookies.some((c) => c.name === 'rs_flash'));
  assert.ok(res.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;PRERESEARCH_ECHO_361'));
  assert.ok(!res.body.includes(script));
  assert.ok(res.body.includes(reason));
  assert.match(res.body, /<option value="implementation" selected>/);
  assert.match(res.body, /name="reportBodyMaxWords"[^>]*value="1500"/);
  assert.match(res.body, /name="preResearchMode" value="manual" checked/);
  assert.equal(hiddenFieldValue(res.body, 'versionState'), state);
  assert.equal(hiddenFieldValue(res.body, 'version'), String(r.current_version_id));
  assert.deepEqual(counts(), zero);

  // 回显阈值按原始字符串 UTF-8 字节计算：恰为 131,072 回显，多 1 字节不回显。
  const atLimit = `ECHO361${'中'.repeat(43688)}x`;
  assert.equal(Buffer.byteLength(atLimit, 'utf8'), PRE_RESEARCH_MAX_BYTES);
  res = await s.post(url, {
    version: r.current_version_id, versionState: state, body: '阈值核对', reportType: 'research',
    reportBodyMaxWords: '1000', preResearchMode: 'foo', preResearchContent: atLimit,
  });
  assert.equal(res.statusCode, 400);
  assert.ok(res.body.includes(atLimit));
  res = await s.post(url, {
    version: r.current_version_id, versionState: state, body: '阈值核对', reportType: 'research',
    reportBodyMaxWords: '1000', preResearchMode: 'foo', preResearchContent: `${atLimit}y`,
  });
  assert.equal(res.statusCode, 400);
  assert.ok(!res.body.includes('ECHO361'));
  assert.ok(res.body.length < 100000);
  assert.deepEqual(counts(), zero);

  // 超限规范化正文 413 不回显、不写 Flash；非法控制字符 400 保留 manual 选择。
  const huge = '中'.repeat(43691);
  res = await s.post(url, {
    version: r.current_version_id, versionState: state, body: '超限核对', reportBodyMaxWords: '1000',
    reportType: 'research', preResearchMode: 'manual', preResearchContent: huge,
  });
  assert.equal(res.statusCode, 413);
  assert.ok(!res.cookies.some((c) => c.name === 'rs_flash'));
  assert.ok(!res.body.includes('中中中中中中'));
  res = await s.post(url, {
    version: r.current_version_id, versionState: state, body: '非法字符', reportBodyMaxWords: '1000',
    reportType: 'research', preResearchMode: 'manual', preResearchContent: 'a\0b',
  });
  assert.equal(res.statusCode, 400);
  assert.match(res.body, /name="preResearchMode" value="manual" checked/);
  assert.deepEqual(counts(), zero);

  // 错误页后报告版本变化：旧 version/versionState 再次提交仍走原 409 处理，不创建任务或私有记录。
  const bump = s.app.store.createDraft({ sourceName: '回显范围报告-v2.4.md', raw: '# 回显范围报告\n\n> 版本：v2.4\n\n新版正文。', actor: 'test', overrides: { target: r.id } });
  s.app.store.commitDraft(bump.id, {}, 'test');
  await s.denied(s.post(url, {
    version: r.current_version_id, versionState: state, body: '旧表单', reportBodyMaxWords: '1000',
    reportType: 'research', preResearchMode: 'manual', preResearchContent: 'x',
  }), /报告版本已变更/);
  assert.deepEqual(counts(), zero);
  const updated = s.app.store.getReport(r.id);
  const updatedPage = await s.app.inject({ url, cookies: s.cookies });
  const updatedStateString = hiddenFieldValue(updatedPage.body, 'versionState');
  const updatedStateObject = JSON.parse(updatedStateString);
  const beforeBadState = counts();
  for (const badState of [state, '', null, [], {}, '{}', '{bad-json', updatedStateObject, [updatedStateObject], 1]) {
    assert.throws(() => s.app.topics.createReportReview({
      reportId: r.id, versionId: updated.current_version_id, versionState: badState,
      reportBodyMaxWords: 1000, preResearchMode: 'manual', preResearchContent: 'x',
    }, 'test'), (e) => e instanceof UserError && e.status === 409, `badState=${String(badState)}`);
  }
  assert.deepEqual(counts(), beforeBadState);
  // 匹配当前状态的 JSON 对象也必须按版本冲突 409 拒绝，不能经预研错误重渲染丢失 versionState 后回退旧分支。
  await s.denied(s.app.inject({
    method: 'POST', url, cookies: s.cookies, headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({
      _csrf: s.csrf, version: updated.current_version_id, versionState: updatedStateObject,
      body: '对象状态不可回退', reportBodyMaxWords: '1000', reportType: 'research',
      preResearchMode: 'foo', preResearchContent: 'x',
    }),
  }), /报告版本已变更/);
  assert.deepEqual(counts(), beforeBadState);
  const legacy = s.app.topics.createReportReview({
    reportId: r.id, versionId: updated.current_version_id, reportBodyMaxWords: 1000,
  }, 'test');
  assert.equal(legacy.status, 'queued', '未带 versionState 的旧调用仅按 versionId 校验');
  assert.equal(legacy.pre_research_mode, 'none');
});

test('再审议纠错页后暂存版本同 ID 被替换且 token 变化：旧表单提交 409 且零写入', async (t) => {
  const s = await setup(t);
  const r = s.seed('暂存 ID 复用报告');
  const stage = async (label, raw) => {
    const draft = s.app.store.createDraft({ sourceName: `暂存复用-${label}.md`, raw, actor: 'test', overrides: { target: r.id } });
    const res = await s.post(`/admin/drafts/${draft.id}/commit`, {
      target: r.id, title: r.title, summary: `暂存摘要 ${label}`, category: 'external', tags: '原标签', mode: 'stage',
    });
    assert.equal(res.statusCode, 303, res.body);
  };
  await stage('v2', '# 暂存 ID 复用报告\n\n> 版本：v2.4\n\n旧暂存正文 STAGED_REUSE_OLD_361。');
  const staged1 = s.app.store.getReport(r.id);
  const stagedId = staged1.staged_version_id;
  assert.ok(stagedId, '存在暂存版本');
  const url = `/admin/reports/${r.id}/review`;
  const page1 = await s.app.inject({ url, cookies: s.cookies });
  assert.equal(page1.statusCode, 200);
  assert.equal(hiddenFieldValue(page1.body, 'version'), String(stagedId));
  const oldState = hiddenFieldValue(page1.body, 'versionState');
  const oldParsed = JSON.parse(oldState);
  assert.equal(oldParsed.staged, stagedId);
  assert.ok(oldParsed.token);

  const counts = () => ({
    topics: s.db.get('SELECT COUNT(*) AS n FROM topics').n,
    pre: s.db.get('SELECT COUNT(*) AS n FROM topic_pre_research').n,
    events: s.db.get('SELECT COUNT(*) AS n FROM topic_events').n,
    audits: s.db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'report.review'").n,
  });
  const zero = counts();

  // 先触发一次预研校验错误，纠错页必须保留原 version 与 versionState 隐藏字段。
  let res = await s.post(url, {
    version: stagedId, versionState: oldState, body: '保留纠错表单', reportBodyMaxWords: '1000',
    reportType: 'research', preResearchMode: 'manual', preResearchContent: 'a\0b',
  });
  assert.equal(res.statusCode, 400);
  assert.equal(hiddenFieldValue(res.body, 'version'), String(stagedId));
  assert.equal(hiddenFieldValue(res.body, 'versionState'), oldState);
  assert.deepEqual(counts(), zero);

  // 丢弃暂存版本后新建的暂存版本复用同一整数 ID，但 stage_token 改变。
  res = await s.post(`/admin/versions/${stagedId}/delete`);
  assert.equal(res.statusCode, 303, res.body);
  await stage('v2-new', '# 暂存 ID 复用报告\n\n> 版本：v2.4\n\n新暂存正文 STAGED_REUSE_NEW_361。');
  const staged2 = s.app.store.getReport(r.id);
  assert.equal(staged2.staged_version_id, stagedId, '暂存版本 ID 被 SQLite 复用');
  const page2 = await s.app.inject({ url, cookies: s.cookies });
  const newState = hiddenFieldValue(page2.body, 'versionState');
  const newParsed = JSON.parse(newState);
  assert.equal(newParsed.staged, stagedId);
  assert.notEqual(newParsed.token, oldParsed.token, 'stage_token 必须随新暂存版本变化');

  // 用旧纠错表单（旧 versionState）提交：服务层按状态冲突拒绝，不静默绑定新暂存版本。
  const beforeReject = counts();
  assert.deepEqual(beforeReject, zero);
  await s.denied(s.post(url, {
    version: stagedId, versionState: oldState, body: '纠错提交', reportBodyMaxWords: '1000',
    reportType: 'research', preResearchMode: 'manual', preResearchContent: '合法纠错底稿',
  }), /报告版本已变更/);
  assert.deepEqual(counts(), beforeReject);
  assert.equal(s.app.store.getReport(r.id).staged_version_id, stagedId);
  assert.ok(s.db.get('SELECT content FROM versions WHERE id = :id', { id: stagedId }).content.includes('STAGED_REUSE_NEW_361'));
});

test('再审议预研生命周期：暂存版优先、冻结重排、取消新建默认 none 与删除清理', async (t) => {
  const s = await setup(t);
  const r = s.seed('暂存优先报告');
  const stagedDraft = s.app.store.createDraft({
    sourceName: '暂存优先报告-v2.4.md', raw: '# 暂存优先报告\n\n> 版本：v2.4\n\n暂存版本正文STAGED361。',
    actor: 'test', overrides: { target: r.id },
  });
  const stagedRes = await s.post(`/admin/drafts/${stagedDraft.id}/commit`, {
    target: r.id, title: '暂存优先报告', summary: '暂存摘要', category: 'external', tags: '原标签', mode: 'stage',
  });
  assert.equal(stagedRes.statusCode, 303);
  const stagedReport = s.app.store.getReport(r.id);
  assert.ok(stagedReport.staged_version_id);
  const page = await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies });
  assert.match(page.body, /本次审议基于暂存版本/);
  assert.equal(hiddenFieldValue(page.body, 'version'), String(stagedReport.staged_version_id));
  const state = hiddenFieldValue(page.body, 'versionState');
  const content = '# 再审议人工底稿 RR_LIFE_361\n\n候选方案、一手来源线索与反例。\n';
  const normalized = content;
  const sha = createHash('sha256').update(normalized, 'utf8').digest('hex');
  let res = await s.post(`/admin/reports/${r.id}/review`, {
    version: stagedReport.staged_version_id, versionState: state, body: '核对暂存版', reportBodyMaxWords: '1000',
    reportType: 'research', preResearchMode: 'manual', preResearchContent: content,
  });
  assert.equal(res.statusCode, 303, res.body);
  const topic = s.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  assert.equal(topic.status, 'queued');
  assert.equal(topic.source_version_id, stagedReport.staged_version_id);
  assert.match(JSON.parse(topic.source_snapshot).markdown, /暂存版本正文STAGED361/);
  assert.equal(topic.pre_research_mode, 'manual');
  const privateRow = s.db.get('SELECT * FROM topic_pre_research WHERE topic_id = :id', { id: topic.id });
  assert.equal(privateRow.content, normalized);
  assert.equal(privateRow.bytes, Buffer.byteLength(normalized, 'utf8'));
  assert.equal(privateRow.sha256, sha);
  const audit = JSON.parse(s.db.get("SELECT detail FROM audit WHERE action = 'report.review' ORDER BY id DESC LIMIT 1").detail);
  assert.equal(audit.topic, topic.public_id);
  assert.equal(audit.preResearchMode, 'manual');
  assert.equal(audit.preResearchBytes, Buffer.byteLength(normalized, 'utf8'));
  assert.equal(audit.preResearchSha256, sha);
  assert.equal(audit.version, stagedReport.staged_seq);

  const firstClaim = s.app.topics.claim();
  assert.equal(firstClaim.topic.id, topic.id);
  assert.equal(firstClaim.topic.pre_research_mode, 'manual');
  assert.equal(firstClaim.topic.preResearch.sha256, sha);
  assert.equal(firstClaim.topic.resubmits, 0);
  res = await s.app.inject({ method: 'POST', url: `/internal/worker/topics/${topic.id}/fail`, headers: worker,
    payload: { message: '测试中断', generation: firstClaim.maintenanceGeneration, leaseToken: firstClaim.leaseToken } });
  assert.equal(res.statusCode, 200);
  assert.equal(s.app.topics.get(topic.id).status, 'failed');

  // 重新排队显式携带任何预研字段都拒绝；未携参保持原快照与摘要。
  for (const extra of [{ preResearchMode: 'none' }, { preResearchMode: 'manual', preResearchContent: '换稿' },
    { preResearchContent: '换稿' }, { preResearchContent: '' }]) {
    res = await s.post(`/admin/topics/${topic.id}/requeue`, extra);
    assert.equal(res.statusCode, 400, JSON.stringify(extra));
    assert.equal(s.app.topics.get(topic.id).status, 'failed');
  }
  assert.throws(() => s.app.topics.requeue(topic.id, 'test', '', { preResearchMode: 'none' }),
    (e) => e instanceof UserError && e.status === 400 && e.code === 'PRE_RESEARCH_IMMUTABLE');
  res = await s.post(`/admin/topics/${topic.id}/requeue`);
  assert.equal(res.statusCode, 303);
  const secondClaim = s.app.topics.claim();
  assert.equal(secondClaim.topic.id, topic.id);
  assert.equal(secondClaim.topic.pre_research_mode, 'manual');
  assert.equal(secondClaim.topic.preResearch.sha256, sha);
  assert.equal(secondClaim.topic.preResearch.content, normalized);
  assert.equal(secondClaim.topic.resubmits, 0);

  // 取消后旧材料保留至删除；再次提交新任务默认 none，不继承旧材料。
  res = await s.post(`/admin/topics/${topic.id}/cancel`);
  assert.equal(res.statusCode, 303);
  assert.equal(s.app.topics.get(topic.id).status, 'cancelled');
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM topic_pre_research WHERE topic_id = :id', { id: topic.id }).n, 1);
  const page2 = await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies });
  res = await s.post(`/admin/reports/${r.id}/review`, {
    version: hiddenFieldValue(page2.body, 'version'), versionState: hiddenFieldValue(page2.body, 'versionState'),
    body: '新任务', reportBodyMaxWords: '1000', reportType: 'research',
  });
  assert.equal(res.statusCode, 303, res.body);
  const next = s.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  assert.notEqual(next.id, topic.id);
  assert.equal(next.pre_research_mode, 'none');
  assert.equal(next.resubmits, 0);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM topic_pre_research WHERE topic_id = :id', { id: next.id }).n, 0);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM topic_pre_research WHERE topic_id = :id', { id: topic.id }).n, 1);
  res = await s.post(`/admin/topics/${topic.id}/delete`);
  assert.equal(res.statusCode, 303);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM topic_pre_research WHERE topic_id = :id', { id: topic.id }).n, 0);
  assert.equal(s.db.get("SELECT detail FROM audit WHERE action = 'report.review' ORDER BY id DESC LIMIT 1").detail.includes('RR_LIFE_361'), false);
  assert.equal(s.db.all('SELECT message FROM topic_events').some((e) => String(e.message || '').includes('RR_LIFE_361')), false);
});

test('再审议可同时附带 Deep Review 原文与人工预研底稿，纠错回显保留两项选择', async (t) => {
  const { fetcher } = mockGoogle([]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed('联合输入报告');
  const externalText = '联合外审专用片段 JOINT_EXTERNAL_329';
  const { lastInsertRowid } = s.db.run(`INSERT INTO deep_reviews
    (report_id,version_id,request_id,document_name,review_name,run_config,status,raw_text)
    VALUES(:report,:version,'joint-review','documents/joint','documents/joint/reviews/r1','{"topology":"MID"}','succeeded',:text)`,
  { report: r.id, version: r.current_version_id, text: externalText });
  const url = `/admin/reports/${r.id}/review`;
  const page = await s.app.inject({ url, cookies: s.cookies });
  assert.equal(page.statusCode, 200);
  const state = hiddenFieldValue(page.body, 'versionState');
  assert.ok(state);
  assert.match(page.body, /附带本次 Deep Review/);
  assert.match(page.body, /name="preResearchMode"/);

  const content = '# 联合预研底稿 JOINT_PRE_361\n\n候选方案、一手来源线索与反例。\n';
  let res = await s.post(url, {
    version: r.current_version_id, versionState: state, body: '联合核对', reportBodyMaxWords: '1000',
    reportType: 'research', deepReviewId: String(lastInsertRowid), preResearchMode: 'manual', preResearchContent: 'a\0b',
  });
  assert.equal(res.statusCode, 400);
  assert.equal(hiddenFieldValue(res.body, 'versionState'), state);
  assert.match(res.body, new RegExp(`name="deepReviewId" value="${lastInsertRowid}" checked`));
  assert.match(res.body, /name="preResearchMode" value="manual" checked/);
  assert.match(res.body, /附带本次 Deep Review/);
  assert.equal(s.db.get("SELECT COUNT(*) AS n FROM topics WHERE kind = 'report_review'").n, 0);

  res = await s.post(url, {
    version: r.current_version_id, versionState: state, body: '联合核对', reportBodyMaxWords: '1000',
    reportType: 'research', deepReviewId: String(lastInsertRowid), preResearchMode: 'manual', preResearchContent: content,
  });
  assert.equal(res.statusCode, 303, res.body);
  const reviewAudit = JSON.parse(s.db.get("SELECT detail FROM audit WHERE action = 'report.review' ORDER BY id DESC LIMIT 1").detail);
  assert.equal(reviewAudit.deepReviewId, lastInsertRowid);
  const topic = s.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  const snapshot = JSON.parse(topic.source_snapshot);
  assert.equal(snapshot.externalReview.reviewId, lastInsertRowid);
  assert.match(snapshot.externalReview.rawText, /JOINT_EXTERNAL_329/);
  assert.equal(topic.pre_research_mode, 'manual');
  assert.equal(s.db.get('SELECT content FROM topic_pre_research WHERE topic_id = :id', { id: topic.id }).content, content);

  const claimRes = await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  assert.equal(claimRes.statusCode, 200);
  const claim = claimRes.json();
  assert.equal(claim.topic.id, topic.id);
  assert.equal(claim.topic.review.externalReview.reviewId, lastInsertRowid);
  assert.equal(claim.topic.preResearch.content, content);
  const poll = await s.app.inject({ url: `/internal/worker/topics/${topic.id}`, headers: worker });
  assert.equal(poll.statusCode, 200);
  assert.ok(!('preResearch' in poll.json().topic));
  assert.ok(!('externalReview' in (poll.json().topic.review || {})));
  assert.doesNotMatch(poll.body, /JOINT_EXTERNAL_329|JOINT_PRE_361/);
});

test('再审议预研隐私：管理员脱敏转义、claim 独占正文、轮询与发布链路零泄露', async (t) => {
  const s = await setup(t);
  const r = s.seed('隐私再审议报告');
  const marker = 'PRERESEARCH_RR_SECRET_MARKER_361';
  const secret = 'AKIAABCDEFGHIJKLMNOP';
  const content = `# ${marker}\n\n疑似凭据：${secret}\n<script>alert(1)</script>\n`;
  const page = await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies });
  let res = await s.post(`/admin/reports/${r.id}/review`, {
    version: r.current_version_id, versionState: hiddenFieldValue(page.body, 'versionState'),
    body: '隐私核对', reportBodyMaxWords: '1000', reportType: 'research',
    preResearchMode: 'manual', preResearchContent: content,
  });
  assert.equal(res.statusCode, 303, res.body);
  const topic = s.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  const auditRow = s.db.get("SELECT detail FROM audit WHERE action = 'report.review' ORDER BY id DESC LIMIT 1");
  assert.ok(!auditRow.detail.includes(marker) && !auditRow.detail.includes(secret));
  assert.deepEqual(Object.keys(JSON.parse(auditRow.detail)).sort(),
    ['originalBodyWords', 'preResearchBytes', 'preResearchMode', 'preResearchSha256', 'reportBodyMaxWords', 'reportType', 'topic', 'version'].sort());

  const detail = await s.app.inject({ url: `/admin/topics/${topic.id}`, cookies: s.cookies });
  assert.equal(detail.statusCode, 200);
  assert.ok(detail.body.includes('AKIA[已脱敏]'));
  assert.ok(detail.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!detail.body.includes('<script>alert(1)</script>'));
  assert.match(detail.body, /<details class="fold pre-research-raw"><summary>展开查看原文/);
  assert.ok(!/<details class="fold pre-research-raw" open/.test(detail.body));

  const claimRes = await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  assert.equal(claimRes.statusCode, 200);
  const claim = claimRes.json();
  assert.equal(claim.topic.id, topic.id);
  assert.equal(claim.topic.preResearchMode, 'manual');
  assert.equal(claim.topic.preResearch.content, content);
  assert.equal(claim.topic.preResearch.sha256, createHash('sha256').update(content, 'utf8').digest('hex'));
  const poll = await s.app.inject({ url: `/internal/worker/topics/${topic.id}`, headers: worker });
  assert.equal(poll.statusCode, 200);
  assert.equal(poll.json().topic.preResearchMode, 'manual');
  assert.ok(!('preResearch' in poll.json().topic));
  for (const payload of [poll.body, (await s.app.inject({ url: '/topics' })).body,
    (await s.app.inject({ url: `/topics/${topic.public_id}`, cookies: s.cookies })).body]) {
    assert.ok(!payload.includes(marker) && !payload.includes(secret));
  }

  // 完成任务并更新原报告审核链路：终稿、草稿、版本、事件与公开页均不出现底稿内容。
  res = await s.app.inject({ method: 'POST', url: `/internal/worker/topics/${topic.id}/complete`, headers: worker,
    payload: { markdown: '# 隐私再审议报告\n\n> 版本：v2.4\n\n经审议修订的正文。', title: '隐私再审议报告',
      summary: '新版摘要', generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken } });
  assert.equal(res.statusCode, 200, res.body);
  const published = await s.post(`/admin/topics/${topic.id}/publish`);
  assert.match(published.headers.location, /^\/admin\/drafts\//);
  const draftId = published.headers.location.split('/').pop();
  const draft = s.db.get('SELECT raw, meta FROM drafts WHERE id = :id', { id: draftId });
  assert.ok(!draft.raw.includes(marker) && !draft.raw.includes(secret));
  assert.ok(!draft.meta.includes(marker) && !draft.meta.includes(secret));
  res = await s.post(`/admin/drafts/${draftId}/commit`, {
    _csrf: s.csrf, target: r.id, title: '隐私再审议报告', summary: '新版摘要', category: 'external', tags: '原标签',
  });
  assert.equal(res.statusCode, 303);
  const version = s.db.get('SELECT content FROM versions WHERE report_id = :id ORDER BY seq DESC LIMIT 1', { id: r.id });
  assert.ok(!version.content.includes(marker) && !version.content.includes(secret));
  const publicPage = await s.app.inject({ url: `/r/${r.slug}` });
  assert.ok(!publicPage.body.includes(marker) && !publicPage.body.includes(secret));
  for (const row of s.db.all('SELECT message FROM topic_events')) {
    assert.ok(!String(row.message || '').includes(marker) && !String(row.message || '').includes(secret));
  }
  for (const row of s.db.all('SELECT action, detail FROM audit')) {
    assert.ok(!JSON.stringify(row).includes(marker) && !String(row.detail || '').includes(secret));
  }
});

test('预估失败记录可丢弃并清理共享远端文档', async (t) => {
  const { calls, fetcher } = mockGoogle([{ name: 'documents/estimate-failed' }, 502, {}]);
  const s = await setup(t, { deepReview }, fetcher);
  const r = s.seed('失败预估报告');
  const base = `/admin/reports/${r.id}/deep-review/`;
  const res = await s.post(base + 'estimate', params(r));
  assert.equal(res.statusCode, 303);
  assert.match(flashOf(res).text, /HTTP 502/);
  const row = s.db.get('SELECT * FROM deep_reviews');
  assert.equal(row.status, 'failed');
  assert.equal(row.operation_name, null);
  const page = await s.app.inject({ url: `/admin/reports/${r.id}`, cookies: s.cookies });
  assert.match(page.body, new RegExp(`/admin/reports/${r.id}/deep-review/discard`));
  assert.match(page.body, /删除失败记录并清理/);
  const discard = await s.post(base + 'discard', { id: row.id });
  assert.equal(discard.statusCode, 303);
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM deep_reviews').n, 0);
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.match(calls.at(-1).url, /documents\/estimate-failed/);
  const audits = s.db.all("SELECT action, detail FROM audit WHERE action LIKE 'deepReview.%' ORDER BY id");
  const failedAudit = audits.map(a => ({ action: a.action, detail: JSON.parse(a.detail) }))
    .find(x => x.action === 'deepReview.estimate' && x.detail.outcome === 'error');
  assert.equal(failedAudit.detail.reportId, r.id);
  assert.equal(failedAudit.detail.httpStatus, 502);
  assert.equal(failedAudit.detail.status, 'failed');
  assert.ok(audits.some(a => a.action === 'deepReview.discard' && JSON.parse(a.detail).outcome === 'ok'));
});

test('关闭外审时空串编号放行、非空拒绝；不同版本外审不可附带', async (t) => {
  const off = await setup(t);
  const r1 = off.seed('关闭外审空串');
  const p1 = await off.app.inject({ url: `/admin/reports/${r1.id}/review`, cookies: off.cookies });
  const empty = await off.post(`/admin/reports/${r1.id}/review`, {
    version: r1.current_version_id, versionState: hiddenFieldValue(p1.body, 'versionState'),
    body: '空串放行', reportBodyMaxWords: '1000', deepReviewId: '',
  });
  assert.equal(empty.statusCode, 303);
  const accepted = off.db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  assert.equal(accepted.source_report_id, r1.id);
  assert.equal(JSON.parse(accepted.source_snapshot).externalReview, undefined);
  const r2 = off.seed('关闭外审非空');
  const p2 = await off.app.inject({ url: `/admin/reports/${r2.id}/review`, cookies: off.cookies });
  await off.denied(off.post(`/admin/reports/${r2.id}/review`, {
    version: r2.current_version_id, versionState: hiddenFieldValue(p2.body, 'versionState'),
    body: '非空拒绝', reportBodyMaxWords: '1000', deepReviewId: '1',
  }), /Deep Review 未启用/);
  assert.equal(off.db.get("SELECT COUNT(*) AS n FROM topics WHERE kind = 'report_review'").n, 1);

  const s = await setup(t, { deepReview }, mockGoogle([]).fetcher);
  const rep = s.seed('跨版本外审报告');
  const oldVersionId = rep.current_version_id;
  const draft = s.app.store.createDraft({
    sourceName: '跨版本外审报告-v2.4.md', raw: '# 跨版本外审报告\n\n> 版本：v2.4\n\n第二版正文。',
    actor: 'test', overrides: { target: rep.id },
  });
  s.app.store.commitDraft(draft.id, {}, 'test');
  const updated = s.app.store.getReport(rep.id);
  assert.notEqual(updated.current_version_id, oldVersionId);
  const { lastInsertRowid } = s.db.run(`INSERT INTO deep_reviews
    (report_id,version_id,request_id,document_name,review_name,run_config,status,raw_text)
    VALUES(:report,:version,'old-version-review','documents/old','documents/old/reviews/r1','{"topology":"MID"}','succeeded',:text)`,
  { report: rep.id, version: oldVersionId, text: '旧版本外审原文' });
  assert.throws(() => s.app.topics.createReportReview({
    reportId: rep.id, versionId: updated.current_version_id, reportBodyMaxWords: 1000, deepReviewId: lastInsertRowid,
  }, 'test'), /须选择本报告该版本已完成的外审/);
});
