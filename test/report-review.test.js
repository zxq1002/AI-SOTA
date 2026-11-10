// 报告再审议：后台任务、输入快照、审批终稿与原报告版本更新的边界。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';

const worker = { authorization: 'Bearer review-worker' };
const form = { 'content-type': 'application/x-www-form-urlencoded' };

async function setup(t, extra = {}) {
  const db = openDb(':memory:');
  const sent = [];
  const app = buildApp({ db, mailer: { send: async (m) => sent.push(m) }, config: {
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
  };
  return { app, db, sent, cookies, csrf, post, seed, submit, finish, denied };
}

test('后台报告再审议：完整快照、通过后更新原报告、保留归档与元数据，可再次审议', async (t) => {
  const s = await setup(t, { publicUrl: '' }); // 内部任务不依赖发信配置。
  const r = s.seed('原报告', { visibility: 'private' });
  const original = s.app.store.getVersionById(r.current_version_id);
  for (const url of ['/admin', `/admin/reports/${r.id}`, `/admin/reports/${r.id}/review`]) {
    const page = await s.app.inject({ url, cookies: s.cookies });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /再次提交审议/);
  }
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
  assert.match(dashboard.body, /审议通过，待更新/);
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
