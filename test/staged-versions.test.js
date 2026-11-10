// 暂存版本：提交时不替换当前版本，上线前可预览、修改、再次审议，上线时才应用内容与报告信息。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';

const worker = { authorization: 'Bearer stage-worker' };
const form = { 'content-type': 'application/x-www-form-urlencoded' };
const DOC = (label, body) => `# 暂存测试报告\n\n> 版本：${label}\n\n${body}`;

async function setup(t) {
  const db = openDb(':memory:');
  const app = buildApp({ db, mailer: { send: async () => {} }, config: {
    siteTitle: '测试站点', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'stage-pass',
    sessionSecret: 'test-secret', secureCookies: false, workerToken: 'stage-worker', maxUploadMB: 5,
    localConfigPath: '/nonexistent/stage-config.json',
  } });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const login = await app.inject({ method: 'POST', url: '/admin/login', headers: form, payload: 'username=admin&password=stage-pass' });
  const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
  const csrf = (await app.inject({ url: '/admin', cookies })).body.match(/name="_csrf" value="([^"]+)"/)[1];
  const post = (url, data = {}) => app.inject({ method: 'POST', url, headers: form, cookies, payload: new URLSearchParams({ _csrf: csrf, ...data }).toString() });
  const flash = async (res) => {
    assert.equal(res.statusCode, 303);
    const page = await app.inject({ url: res.headers.location, cookies: { ...cookies, ...Object.fromEntries(res.cookies.map((c) => [c.name, c.value])) } });
    return page.body;
  };
  const seed = (opts = {}) => {
    const draft = app.store.createDraft({ sourceName: '暂存测试报告-v1.0.md', raw: DOC('v1.0', '已上线的正文。'), actor: 'test',
      overrides: { target: 'new', category: 'external', tags: '原标签' } });
    return app.store.commitDraft(draft.id, { publish: opts.publish !== false }, 'test').report;
  };
  // 上传一份新内容到已有报告，经审核页按指定方式提交
  const upload = async (report, label, body, data = {}) => {
    const draft = app.store.createDraft({ sourceName: `暂存测试报告-${label}.md`, raw: DOC(label, body), actor: 'test', overrides: { target: report.id } });
    const res = await post(`/admin/drafts/${draft.id}/commit`, { target: report.id, title: data.title || '暂存测试报告', summary: data.summary || '摘要',
      category: 'external', tags: data.tags || '原标签', ...data });
    return { draft, res };
  };
  const staged = (reportId) => db.get('SELECT * FROM versions WHERE report_id = :id AND staged = 1', { id: reportId });
  const completeWorker = (topicId, payload) => {
    const lease = db.get('SELECT * FROM topic_execution_leases WHERE topic_id = :id', { id: topicId });
    return app.inject({
      method: 'POST',
      url: `/internal/worker/topics/${topicId}/complete`,
      headers: worker,
      payload: { ...payload, generation: lease?.generation, leaseToken: lease?.lease_token },
    });
  };
  return { app, db, cookies, csrf, post, flash, seed, upload, staged, completeWorker };
}

test('暂存：当前版本、报告信息与上架状态不变；仅管理员可预览；不能公开、恢复或用于新报告', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  const { res } = await s.upload(r, 'v1.1', '暂存中的新正文。', { mode: 'stage', title: '改过的标题', tags: '新标签', publish: '1' });
  assert.match(await s.flash(res), /已暂存为 r2，读者仍看到当前版本/);
  const after = s.app.store.getReport(r.id);
  for (const key of ['current_version_id', 'title', 'summary', 'tags', 'status', 'cur_seq']) assert.equal(after[key], r[key], key);
  const v = s.staged(r.id);
  assert.equal(v.seq, 2);
  assert.equal(after.staged_version_id, v.id);
  assert.deepEqual(JSON.parse(v.staged_meta), { title: '改过的标题', summary: '摘要', category: 'external', tags: '新标签' });

  const pub = await s.app.inject({ url: `/r/${r.slug}` });
  assert.match(pub.body, /已上线的正文/);
  assert.ok(!pub.body.includes('暂存中的新正文'));
  for (const url of [`/r/${r.slug}/v/2`, `/r/${r.slug}/v/2/raw.md`]) assert.equal((await s.app.inject({ url })).statusCode, 404, url);
  const preview = await s.app.inject({ url: `/r/${r.slug}/v/2`, cookies: s.cookies });
  assert.equal(preview.statusCode, 200);
  assert.match(preview.body, /管理员预览：暂存版本 r2/);
  assert.match(preview.headers['cache-control'], /no-store/);
  assert.deepEqual(s.app.store.publicVersions(r.id).map((x) => x.seq), [1]);

  const admin = await s.app.inject({ url: `/admin/reports/${r.id}`, cookies: s.cookies });
  assert.match(admin.body, /暂存版本 r2/);
  assert.match(admin.body, /标题改为“改过的标题”/);
  assert.match(admin.body, /上线前不对读者公开/);
  assert.match((await s.app.inject({ url: '/admin', cookies: s.cookies })).body, /暂存 r2/);

  assert.match(await s.flash(await s.post(`/admin/versions/${v.id}/visibility`, { visible: '1' })), /暂存版本上线前不能对读者公开/);
  assert.match(await s.flash(await s.post(`/admin/versions/${v.id}/restore`)), /暂存版本请使用“上线”/);
  assert.equal(s.staged(r.id).public_visible, 0);

  // 内容与暂存版本相同：不生成新版本，只更新随版本保存的报告信息
  const same = await s.upload(r, 'v1.1', '暂存中的新正文。', { mode: 'stage', title: '再次改过的标题' });
  assert.match(await s.flash(same.res), /内容与暂存版本 r2 相同/);
  assert.equal(JSON.parse(s.staged(r.id).staged_meta).title, '再次改过的标题');
  assert.equal(s.db.get('SELECT COUNT(*) AS n FROM versions').n, 2);

  // 新报告不能暂存
  const fresh = s.app.store.createDraft({ sourceName: '全新报告.md', raw: '# 全新报告\n\n正文。', actor: 'test', overrides: { target: 'new' } });
  assert.match(await s.flash(await s.post(`/admin/drafts/${fresh.id}/commit`, { target: 'new', title: '全新报告', mode: 'stage' })), /新报告不能暂存/);
  assert.ok(s.app.store.getDraft(fresh.id), '拒绝后待审稿保留');
});

test('审核页：已上架报告不显示“提交后上架”，再审议终稿与暂存修改默认暂存', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  const live = s.app.store.createDraft({ sourceName: 'x.md', raw: DOC('v1.1', '正文。'), actor: 'test', overrides: { target: r.id } });
  const page = (await s.app.inject({ url: `/admin/drafts/${live.id}`, cookies: s.cookies })).body;
  assert.match(page, /<label class="check" data-publish-option hidden>/);
  assert.match(page, /value="live" checked/);
  assert.match(page, /立即生效时新版本马上对读者可见/);
  const hidden = s.seed({ publish: false });
  const draft2 = s.app.store.createDraft({ sourceName: 'y.md', raw: DOC('v1.1', '正文。'), actor: 'test', overrides: { target: hidden.id } });
  const page2 = (await s.app.inject({ url: `/admin/drafts/${draft2.id}`, cookies: s.cookies })).body;
  assert.match(page2, /<label class="check" data-publish-option >/);
  assert.ok(!page2.includes('name="publish" value="1" checked'), '未上架报告默认不勾选上架');
  const fresh = s.app.store.createDraft({ sourceName: 'z.md', raw: '# 新报告\n\n正文。', actor: 'test', overrides: { target: 'new' } });
  const page3 = (await s.app.inject({ url: `/admin/drafts/${fresh.id}`, cookies: s.cookies })).body;
  assert.match(page3, /data-existing-only hidden/);
  assert.match(page3, /name="publish" value="1" checked/);
});

test('修改暂存版本：生成待审稿并复用，编辑后再次暂存取代旧暂存，旧修改稿失效；立即生效时消耗暂存版本', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.upload(r, 'v1.1', '第一次暂存。', { mode: 'stage' });
  const first = s.staged(r.id);
  const edit = await s.post(`/admin/versions/${first.id}/edit`);
  assert.equal(edit.statusCode, 303);
  assert.match(edit.headers.location, /^\/admin\/drafts\/[^/]+#edit$/);
  assert.equal((await s.post(`/admin/versions/${first.id}/edit`)).headers.location, edit.headers.location, '重复点击复用同一待审稿');
  const draftId = edit.headers.location.split('/').pop().replace('#edit', '');
  const draft = s.app.store.getDraft(draftId);
  assert.equal(draft.raw, first.content);
  assert.equal(draft.target_report_id, r.id);
  assert.equal(draft.meta.stageOf, first.id);
  const page = (await s.app.inject({ url: `/admin/drafts/${draftId}`, cookies: s.cookies })).body;
  assert.match(page, /value="stage" checked/);
  assert.match(page, /暂存版本的修改稿/);
  assert.match(page, /<details class="fold" open>/);

  await s.post(`/admin/drafts/${draftId}/content`, { raw: DOC('v1.2', '修改后的暂存。') });
  const commit = await s.post(`/admin/drafts/${draftId}/commit`, { target: r.id, title: '暂存测试报告', summary: '摘要', mode: 'stage' });
  assert.match(await s.flash(commit), /已暂存为 r3/);
  const second = s.staged(r.id);
  assert.equal(second.seq, 3);
  assert.match(second.content, /修改后的暂存/);
  const archived = s.app.store.getVersionById(first.id);
  assert.equal(archived.staged, 0, '旧暂存版本转为归档');
  assert.equal(s.app.store.getReport(r.id).current_version_id, r.current_version_id);

  // 基于 r2 的另一份修改稿：r2 已不是最新版本，拒绝提交
  const stale = s.app.store.createDraft({ sourceName: 'old.md', raw: DOC('v1.2', '过时的修改。'), actor: 'test', overrides: { target: r.id, stage: true, stageOf: first.id } });
  assert.match(await s.flash(await s.post(`/admin/drafts/${stale.id}/commit`, { target: r.id, title: '暂存测试报告', mode: 'stage' })), /暂存版本已变化/);
  assert.match(await s.flash(await s.post(`/admin/versions/${first.id}/edit`)), /只有暂存版本可以这样修改/);

  // 修改稿以立即生效提交：新内容成为当前版本，被修改的暂存版本不再暂存
  const edit2 = await s.post(`/admin/versions/${second.id}/edit`);
  const id2 = edit2.headers.location.split('/').pop().replace('#edit', '');
  await s.post(`/admin/drafts/${id2}/content`, { raw: DOC('v1.3', '直接上线的修改。') });
  assert.equal((await s.post(`/admin/drafts/${id2}/commit`, { target: r.id, title: '暂存测试报告', summary: '摘要', mode: 'live' })).statusCode, 303);
  const cur = s.app.store.getReport(r.id);
  assert.equal(cur.cur_seq, 4);
  assert.equal(cur.staged_version_id, null);
  assert.equal(s.staged(r.id), undefined);
});

test('上线：成为当前版本并应用报告信息，可同时上架；暂存后有新版本上线时序号顺延', async (t) => {
  const s = await setup(t);
  const r = s.seed({ publish: false });
  await s.upload(r, 'v1.1', '准备上线的正文。', { mode: 'stage', title: '上线后的标题', tags: '新标签' });
  const v = s.staged(r.id);
  const admin = (await s.app.inject({ url: `/admin/reports/${r.id}`, cookies: s.cookies })).body;
  assert.match(admin, /同时上架/);
  assert.match(await s.flash(await s.post(`/admin/versions/${v.id}/promote`, {})), /暂存版本 r2 已上线；报告尚未上架，读者仍不可见/);
  let cur = s.app.store.getReport(r.id);
  assert.equal(cur.current_version_id, v.id);
  assert.equal(cur.cur_seq, 2);
  assert.equal(cur.title, '上线后的标题');
  assert.equal(cur.tags, '新标签');
  assert.equal(cur.status, 'draft');
  assert.equal(cur.staged_version_id, null);
  assert.equal(s.app.store.getVersionById(v.id).staged_meta, null);
  assert.ok(s.app.store.getVersionById(v.id).created_at >= v.created_at, '上线时间作为版本时间');
  assert.match(await s.flash(await s.post(`/admin/versions/${v.id}/promote`)), /不是暂存版本/);

  // 暂存 r3 后又有 r4 立即生效；r3 上线时顺延为 r5，保证当前版本序号最大
  await s.upload(cur, 'v1.2', '较早的暂存。', { mode: 'stage', title: '上线后的标题' });
  const older = s.staged(r.id);
  await s.upload(cur, 'v1.3', '期间直接上线。', { mode: 'live', title: '上线后的标题' });
  assert.equal(s.app.store.getReport(r.id).cur_seq, 4);
  const warn = (await s.app.inject({ url: `/admin/reports/${r.id}`, cookies: s.cookies })).body;
  assert.match(warn, /暂存后已有新版本 r4 上线/);
  assert.match(await s.flash(await s.post(`/admin/versions/${older.id}/promote`, { publish: '1' })), /暂存版本 r3 已上线为 r5并上架/);
  cur = s.app.store.getReport(r.id);
  assert.equal(cur.cur_seq, 5);
  assert.equal(cur.current_version_id, older.id);
  assert.equal(cur.status, 'published');
  assert.match((await s.app.inject({ url: `/r/${r.slug}` })).body, /较早的暂存/);
});

test('再次审议以暂存版本为输入；审议期间产生新暂存版本时拒绝应用旧结果；审议结果可再次暂存', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.upload(r, 'v1.1', '待审议的暂存。', { mode: 'stage' });
  const v = s.staged(r.id);
  const page = (await s.app.inject({ url: `/admin/reports/${r.id}/review`, cookies: s.cookies })).body;
  assert.match(page, /本次审议基于暂存版本 r2/);
  assert.match(page, new RegExp(`name="version" value="${v.id}"`));
  assert.match(await s.flash(await s.post(`/admin/reports/${r.id}/review`, { reportBodyMaxWords: 1000, version: r.current_version_id })), /报告版本已变更/);
  assert.equal((await s.post(`/admin/reports/${r.id}/review`, { reportBodyMaxWords: 1000, version: v.id })).statusCode, 303);
  const topic = s.db.get('SELECT * FROM topics');
  assert.equal(topic.source_version_id, v.id);
  assert.match(JSON.parse(topic.source_snapshot).markdown, /待审议的暂存/);
  assert.match(s.db.get("SELECT message FROM topic_events WHERE topic_id = :id AND kind = 'status' ORDER BY id LIMIT 1", { id: topic.id }).message, /暂存版本 r2/);

  const claim = await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  assert.equal(claim.json().topic.id, topic.id);
  await s.completeWorker(topic.id, { markdown: DOC('v1.2', '审议后的修订。'), title: '暂存测试报告', summary: '审议摘要' });
  const p = await s.post(`/admin/topics/${topic.id}/publish`);
  const draftId = p.headers.location.split('/').pop();
  assert.match((await s.app.inject({ url: p.headers.location, cookies: s.cookies })).body, /value="stage" checked/);
  const commit = await s.post(`/admin/drafts/${draftId}/commit`, { target: r.id, title: '暂存测试报告', summary: '审议摘要', mode: 'stage' });
  assert.match(await s.flash(commit), /已暂存为 r3/);
  assert.equal(s.app.topics.get(topic.id).report_id, r.id);
  assert.equal(s.app.store.getReport(r.id).current_version_id, r.current_version_id, '审议结果暂存，读者仍看到原版本');
  assert.equal(s.staged(r.id).seq, 3);

  // 以当前版本为输入的审议：期间新增暂存版本，审议结果不能覆盖它
  const r2 = s.seed();
  await s.post(`/admin/reports/${r2.id}/review`, { reportBodyMaxWords: 1000, version: r2.current_version_id });
  const t2 = s.db.get('SELECT * FROM topics WHERE source_report_id = :id', { id: r2.id });
  await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  await s.completeWorker(t2.id, { markdown: DOC('v1.2', '基于旧版的修订。'), title: '暂存测试报告', summary: '摘要' });
  const p2 = await s.post(`/admin/topics/${t2.id}/publish`);
  await s.upload(r2, 'v1.1', '审议期间的暂存。', { mode: 'stage' });
  const id2 = p2.headers.location.split('/').pop();
  assert.match(await s.flash(await s.post(`/admin/drafts/${id2}/commit`, { target: r2.id, title: '暂存测试报告', mode: 'stage' })), /原报告版本已变更/);
  assert.match(await s.flash(await s.post(`/admin/topics/${t2.id}/publish`)), /原报告版本已变更/);
});

test('丢弃暂存版本：删除未上线的版本，当前版本不受影响', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.upload(r, 'v1.1', '要丢弃的暂存。', { mode: 'stage' });
  const v = s.staged(r.id);
  assert.match(await s.flash(await s.post(`/admin/versions/${v.id}/delete`)), /已丢弃暂存版本 r2/);
  assert.equal(s.app.store.getVersionById(v.id), null);
  const cur = s.app.store.getReport(r.id);
  assert.equal(cur.current_version_id, r.current_version_id);
  assert.equal(cur.staged_version_id, null);
  assert.equal(s.db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'version.discard'").n, 1);
});

test('上线前按最新规则复查：新增须人工确认的命中拒绝上线，修改时保留原文后可上线；新增自动脱敏的命中上线时补充脱敏', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.upload(r, 'v1.1', '暂存正文提到 ALPHACODE 与 BETACODE。', { mode: 'stage', title: '含 BETACODE 的标题' });
  const v = s.staged(r.id);
  // 暂存之后才新增规则
  s.app.store.saveRule({ kind: 'keyword', name: '人工确认词', pattern: 'ALPHACODE', replacement: '［已脱敏］', action: 'block', enabled: true }, 'test');
  s.app.store.saveRule({ kind: 'keyword', name: '自动脱敏词', pattern: 'BETACODE', replacement: '［自动］', action: 'mask', enabled: true }, 'test');
  assert.match(await s.flash(await s.post(`/admin/versions/${v.id}/promote`)), /按最新脱敏规则，暂存版本有 1 处须人工确认的敏感信息/);
  const kept = s.app.store.getReport(r.id);
  assert.equal(kept.current_version_id, r.current_version_id, '拒绝时不做任何修改');
  assert.equal(kept.staged_version_id, v.id);

  // 修改：审核页对须人工确认的命中选择保留原文，再次暂存；上线时不再因它拦截
  const edit = await s.post(`/admin/versions/${v.id}/edit`);
  const draftId = edit.headers.location.split('/').pop().replace('#edit', '');
  const draft = s.app.store.getDraft(draftId);
  const hit = draft.scan.hits.find((h) => h.text === 'ALPHACODE');
  assert.equal(hit.action, 'block');
  await s.post(`/admin/drafts/${draftId}/commit`, { target: r.id, title: '含 BETACODE 的标题', summary: '摘要', mode: 'stage', [`d:${hit.fp}`]: 'keep' });
  const next = s.staged(r.id);
  assert.match(next.content, /ALPHACODE/);
  assert.doesNotMatch(next.content, /BETACODE/, '审核时自动脱敏词已按默认处置替换');
  assert.deepEqual(JSON.parse(next.staged_meta).kept, ['ALPHACODE']);

  // 审核后再新增一条自动脱敏规则：上线时补充脱敏，标题同样处理
  s.app.store.saveRule({ kind: 'keyword', name: '后加脱敏词', pattern: '暂存正文', replacement: '［后加］', action: 'mask', enabled: true }, 'test');
  assert.match(await s.flash(await s.post(`/admin/versions/${next.id}/promote`)), /按最新规则补充脱敏 1 处/);
  const live = s.app.store.getVersionById(next.id);
  assert.equal(s.app.store.getReport(r.id).current_version_id, next.id);
  assert.match(live.content, /［后加］提到 ALPHACODE/);
  assert.equal(live.redactions, next.redactions + 1);
  assert.equal(s.app.store.getReport(r.id).title, '含 ［自动］ 的标题');
  assert.match((await s.app.inject({ url: `/r/${r.slug}` })).body, /［后加］/);
});

// ---------------------------------------------------------------- 审查反例回归

test('审查 P2：基于暂存版本的审议期间有新版本立即生效，旧结果不能生成待审稿、提交或重新排队', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.upload(r, 'v1.1', '暂存 r2。', { mode: 'stage' });
  const v = s.staged(r.id);
  await s.post(`/admin/reports/${r.id}/review`, { reportBodyMaxWords: 1000, version: v.id });
  const topic = s.db.get('SELECT * FROM topics');
  assert.deepEqual(JSON.parse(topic.source_state), { current: r.current_version_id, staged: v.id, token: v.stage_token });
  await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  await s.completeWorker(topic.id, { markdown: DOC('v1.2', '基于 r2 的审议结果。'), title: '暂存测试报告', summary: '摘要' });
  const early = await s.post(`/admin/topics/${topic.id}/publish`);
  const draftId = early.headers.location.split('/').pop();
  // 审议期间另一修正立即生效为 r3，暂存 r2 保持不变
  await s.upload(r, 'v1.1.1', '期间上线的修正 r3。', { mode: 'live' });
  assert.equal(s.staged(r.id).id, v.id);
  assert.match(await s.flash(await s.post(`/admin/drafts/${draftId}/commit`, { target: r.id, title: '暂存测试报告', mode: 'live' })), /原报告版本已变更/);
  assert.match((await s.app.inject({ url: `/r/${r.slug}` })).body, /期间上线的修正 r3/);
  s.app.store.deleteDraft(draftId, 'test');
  assert.match(await s.flash(await s.post(`/admin/topics/${topic.id}/publish`)), /原报告版本已变更/);
  s.app.topics.cancel(topic.id, 'test');
  assert.match(await s.flash(await s.post(`/admin/topics/${topic.id}/requeue`)), /版本已变更/);
});

test('审查 P2：修改稿生成后有新版本立即生效，修改稿不能覆盖', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.upload(r, 'v1.1', '暂存 r2。', { mode: 'stage' });
  const edit = await s.post(`/admin/versions/${s.staged(r.id).id}/edit`);
  const draftId = edit.headers.location.split('/').pop().replace('#edit', '');
  await s.upload(r, 'v1.1.1', '期间上线的修正。', { mode: 'live' });
  assert.match(await s.flash(await s.post(`/admin/drafts/${draftId}/commit`, { target: r.id, title: '暂存测试报告', mode: 'live' })), /暂存版本已变化/);
  assert.match((await s.app.inject({ url: `/r/${r.slug}` })).body, /期间上线的修正/);
});

test('审查 P2：丢弃后版本 ID 被复用，旧修改稿与旧审议都不能取代新的暂存版本', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.upload(r, 'v1.1', '第一份暂存。', { mode: 'stage' });
  const first = s.staged(r.id);
  const edit = await s.post(`/admin/versions/${first.id}/edit`);
  const oldDraft = edit.headers.location.split('/').pop().replace('#edit', '');
  await s.post(`/admin/reports/${r.id}/review`, { reportBodyMaxWords: 1000, version: first.id });
  const topic = s.db.get('SELECT * FROM topics');
  s.app.topics.cancel(topic.id, 'test');
  await s.post(`/admin/versions/${first.id}/delete`);
  await s.upload(r, 'v1.2', '全新的暂存。', { mode: 'stage' });
  const second = s.staged(r.id);
  assert.equal(second.id, first.id, '前提：SQLite 复用了最大的版本 ID');
  assert.notEqual(second.stage_token, first.stage_token);
  assert.match(await s.flash(await s.post(`/admin/drafts/${oldDraft}/commit`, { target: r.id, title: '暂存测试报告', mode: 'stage' })), /暂存版本已变化/);
  assert.match(s.staged(r.id).content, /全新的暂存/);
  const again = await s.post(`/admin/versions/${second.id}/edit`);
  assert.notEqual(again.headers.location.split('/').pop().replace('#edit', ''), oldDraft, '不复用旧暂存版本的修改稿');
  assert.match(await s.flash(await s.post(`/admin/topics/${topic.id}/requeue`)), /版本已变更/);
});

test('审查 P2：首次暂存只改报告信息时生成暂存版本保存信息；正文与信息都未变时明确提示且不暂存', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  const same = s.app.store.getVersionById(r.current_version_id).content;
  const draft = s.app.store.createDraft({ sourceName: 'same.md', raw: same, actor: 'test', overrides: { target: r.id } });
  const res = await s.post(`/admin/drafts/${draft.id}/commit`, { target: r.id, title: '只改了标题', summary: r.summary, category: r.category, tags: r.tags, mode: 'stage' });
  assert.match(await s.flash(res), /已暂存为 r2/);
  const v = s.staged(r.id);
  assert.equal(v.content, same);
  assert.equal(JSON.parse(v.staged_meta).title, '只改了标题');
  assert.equal(s.app.store.getReport(r.id).title, r.title, '上线前报告标题不变');
  await s.post(`/admin/versions/${v.id}/promote`);
  assert.equal(s.app.store.getReport(r.id).title, '只改了标题');

  const cur = s.app.store.getReport(r.id);
  const d2 = s.app.store.createDraft({ sourceName: 'same.md', raw: same, actor: 'test', overrides: { target: r.id } });
  const res2 = await s.post(`/admin/drafts/${d2.id}/commit`, { target: r.id, title: cur.title, summary: cur.summary, category: cur.category, tags: cur.tags, mode: 'stage' });
  assert.match(await s.flash(res2), /正文与报告信息都与当前版本相同，没有可暂存的内容/);
  assert.equal(s.staged(r.id), undefined);
});

test('审查 P2：以暂存版本再审议时，快照标题与终稿待审稿的分类、标签沿用暂存信息，再次暂存后不丢失', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.upload(r, 'v1.1', '带新信息的暂存。', { mode: 'stage', title: '暂存的新标题', summary: '暂存摘要', tags: '待上线标签' });
  const v = s.staged(r.id);
  await s.post(`/admin/reports/${r.id}/review`, { reportBodyMaxWords: 1000, version: v.id });
  const topic = s.db.get('SELECT * FROM topics');
  assert.equal(JSON.parse(topic.source_snapshot).title, '暂存的新标题');
  assert.equal(topic.title, '再次审议：暂存的新标题');
  await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  await s.completeWorker(topic.id, { markdown: DOC('v1.2', '审议后的正文。') });
  const p = await s.post(`/admin/topics/${topic.id}/publish`);
  const draft = s.app.store.getDraft(p.headers.location.split('/').pop());
  assert.equal(draft.meta.title, '暂存的新标题');
  assert.equal(draft.meta.summary, '暂存摘要');
  assert.equal(draft.meta.tags, '待上线标签');
  const m = draft.meta;
  await s.post(`/admin/drafts/${draft.id}/commit`, { target: r.id, title: m.title, summary: m.summary, category: m.category, tags: m.tags, mode: 'stage' });
  const next = JSON.parse(s.staged(r.id).staged_meta);
  assert.equal(next.title, '暂存的新标题');
  assert.equal(next.tags, '待上线标签');
  assert.equal(s.app.store.getReport(r.id).tags, '原标签', '线上报告信息仍不变');
});

test('审查 P2：审核页选过“暂存”再切回新报告时，提交方式被禁用而不随表单提交；切回已有报告时恢复', async () => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  // 最小页面模型：只实现脚本用到的接口；fieldset.disabled 为真时其中的单选项不随表单提交
  const el = (attrs = {}) => {
    const handlers = {};
    return { hidden: false, disabled: false, checked: false, ...attrs,
      getAttribute(name) { return this.attrs?.[name] ?? null; },
      addEventListener(type, fn) { handlers[type] = fn; }, fire(type) { handlers[type]?.({ target: this }); } };
  };
  const options = [el({ value: 'new', attrs: {} }), el({ value: '7', attrs: { 'data-published': '0' } })];
  const target = el({ tagName: 'SELECT', value: '7', selectedIndex: 1, options });
  const live = el({ checked: true }), stage = el();
  const fieldset = el(), publish = el(), liveOnly = el(), liveNote = el(), stageNote = el();
  const form = {
    querySelector(sel) { return { '[name=target]': target, '[name=mode][value=stage]': stage }[sel] || null; },
    querySelectorAll(sel) {
      return { '[name=mode]': [live, stage], '[data-existing-only]': [fieldset], '[data-publish-option]': [publish],
        '[data-live-only]': [liveOnly], '[data-live-note]': [liveNote], '[data-stage-note]': [stageNote] }[sel] || [];
    },
  };
  const document = {
    querySelector: (sel) => (sel === '[data-review-form]' ? form : null),
    querySelectorAll: () => [], addEventListener() {},
  };
  vm.runInNewContext(readFileSync(new URL('../public/js/admin.js', import.meta.url), 'utf8'), { document, window: {} });
  const submitted = () => (fieldset.disabled ? null : [live, stage].find((x) => x.checked) === stage ? 'stage' : 'live');
  assert.equal(submitted(), 'live');
  live.checked = false; stage.checked = true; stage.fire('change');
  assert.equal(publish.hidden, true, '暂存时不显示上架选项');
  assert.equal(submitted(), 'stage');
  target.value = 'new'; target.selectedIndex = 0; target.fire('change');
  assert.equal(fieldset.hidden, true);
  assert.equal(fieldset.disabled, true);
  assert.equal(submitted(), null, '新报告不提交 mode=stage');
  assert.equal(publish.hidden, false);
  target.value = '7'; target.selectedIndex = 1; target.fire('change');
  assert.equal(fieldset.disabled, false);
  assert.equal(submitted(), 'stage');
});

test('审查（第二轮）P2：正文相同再次暂存只改报告信息时，旧审议稿与旧修改稿都不能覆盖新信息', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.upload(r, 'v1.1', '同一份暂存正文。', { mode: 'stage', title: '标题 A', tags: '标签A' });
  const v = s.staged(r.id);
  await s.post(`/admin/reports/${r.id}/review`, { reportBodyMaxWords: 1000, version: v.id });
  const topic = s.db.get('SELECT * FROM topics');
  await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  await s.completeWorker(topic.id, { markdown: DOC('v1.2', '审议结果。') });
  const reviewDraft = (await s.post(`/admin/topics/${topic.id}/publish`)).headers.location.split('/').pop();
  const editDraft = (await s.post(`/admin/versions/${v.id}/edit`)).headers.location.split('/').pop().replace('#edit', '');

  // 相同正文再次暂存，只把报告信息改为 B：同一暂存版本，随机标识更换
  const same = await s.upload(r, 'v1.1', '同一份暂存正文。', { mode: 'stage', title: '标题 B', tags: '标签B' });
  assert.match(await s.flash(same.res), /内容与暂存版本 r2 相同/);
  const after = s.staged(r.id);
  assert.equal(after.id, v.id);
  assert.notEqual(after.stage_token, v.stage_token);
  // 信息未变时再次提交不换标识
  await s.upload(r, 'v1.1', '同一份暂存正文。', { mode: 'stage', title: '标题 B', tags: '标签B' });
  assert.equal(s.staged(r.id).stage_token, after.stage_token);

  const draft = s.app.store.getDraft(reviewDraft);
  assert.match(await s.flash(await s.post(`/admin/drafts/${reviewDraft}/commit`, { target: r.id, title: draft.meta.title, tags: draft.meta.tags, mode: 'stage' })), /原报告版本已变更/);
  assert.match(await s.flash(await s.post(`/admin/drafts/${editDraft}/commit`, { target: r.id, title: '标题 A', tags: '标签A', mode: 'stage' })), /暂存版本已变化/);
  const meta = JSON.parse(s.staged(r.id).staged_meta);
  assert.equal(meta.title, '标题 B');
  assert.equal(meta.tags, '标签B');
});

test('审查（第二轮）P2：修改稿因新版本上线失效后，重新点“修改”生成可用的新稿并能提交，旧稿保留', async (t) => {
  const s = await setup(t);
  const r = s.seed();
  await s.upload(r, 'v1.1', '暂存 r2。', { mode: 'stage' });
  const v = s.staged(r.id);
  const first = (await s.post(`/admin/versions/${v.id}/edit`)).headers.location.split('/').pop().replace('#edit', '');
  await s.upload(r, 'v1.1.1', '期间上线的 r3。', { mode: 'live' });
  assert.match(await s.flash(await s.post(`/admin/drafts/${first}/commit`, { target: r.id, title: '暂存测试报告', mode: 'stage' })), /暂存版本已变化/);
  const second = (await s.post(`/admin/versions/${v.id}/edit`)).headers.location.split('/').pop().replace('#edit', '');
  assert.notEqual(second, first, '不复用状态已失效的修改稿');
  assert.ok(s.app.store.getDraft(first), '旧稿保留供管理员处理');
  assert.equal((await s.post(`/admin/versions/${v.id}/edit`)).headers.location.split('/').pop().replace('#edit', ''), second, '状态一致时复用新稿');
  await s.post(`/admin/drafts/${second}/content`, { raw: DOC('v1.2', '基于最新状态的修改。') });
  assert.match(await s.flash(await s.post(`/admin/drafts/${second}/commit`, { target: r.id, title: '暂存测试报告', summary: '摘要', mode: 'stage' })), /已暂存为 r4/);
  assert.match(s.staged(r.id).content, /基于最新状态的修改/);
});
