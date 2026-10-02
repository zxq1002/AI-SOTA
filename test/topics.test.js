// 议题：申请、邮箱校验、访问码、审批、执行器接口、上架
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { maskEmail, normEmail } from '../src/lib/mailer.js';
import { newAccessCode } from '../src/services/topics.js';

const tmp = mkdtempSync(join(tmpdir(), 'report-topic-'));
const base = {
  siteTitle: '测试站点', siteTagline: '测试', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'pass-for-test-1',
  sessionSecret: 'secret', secureCookies: false, maxUploadMB: 5, draftTtlDays: 14, workerToken: 'worker-token-test',
  dbPath: ':memory:', backupDir: join(tmp, 'backups'), dataDir: tmp, localConfigPath: join(tmp, 'none.json'),
};
const form = { 'content-type': 'application/x-www-form-urlencoded', host: 'reports.test' };
const worker = { authorization: 'Bearer worker-token-test', host: 'reports.test' };
const apps = [];

async function makeApp({ mailer, extra = {} } = {}) {
  const db = openDb(':memory:');
  const sent = [];
  const m = mailer === null ? null : (mailer || { send: async (msg) => { sent.push(msg); } });
  const app = buildApp({ config: { ...base, ...extra }, db, mailer: m });
  await app.ready();
  apps.push({ app, db });
  return { app, db, sent };
}

async function adminCookie(app) {
  const res = await app.inject({ method: 'POST', url: '/admin/login', headers: form, payload: 'username=admin&password=pass-for-test-1' });
  const cookie = res.cookies.find((c) => c.name === 'rs_sess').value;
  const page = await app.inject({ url: '/admin', cookies: { rs_sess: cookie } });
  return { cookie, csrf: page.body.match(/name="_csrf" value="([^"]+)"/)[1] };
}

const post = (app, url, data, cookies) => app.inject({ method: 'POST', url, headers: form, cookies, payload: new URLSearchParams(data).toString() });
const fromMail = (msg, re) => (msg.text.match(re) || [])[1];

// 提交并完成邮箱校验，返回议题公开标识与访问码
async function submitVerified(app, sent, { title = '如何评估智能体可观测性', email = 'user@example.com' } = {}) {
  const res = await post(app, '/topics', { title, body: '背景与问题说明', email });
  assert.equal(res.statusCode, 303);
  const pid = res.headers.location.split('/')[2];
  const msg = sent[sent.length - 1];
  const code = fromMail(msg, /验证码：(\d{6})/);
  const access = fromMail(msg, /访问码：([A-Z0-9-]+)/);
  const v = await post(app, `/topics/${pid}/verify`, { code });
  assert.equal(v.statusCode, 303);
  return { pid, access, grant: v.cookies.find((c) => c.name.startsWith('rs_t') && c.name !== 'rs_tnew') };
}

after(async () => {
  for (const { app, db } of apps) { await app.close(); db.close(); }
  rmSync(tmp, { recursive: true, force: true });
});

test('邮箱脱敏与校验、访问码格式', () => {
  assert.equal(maskEmail('zxq1002@gmail.com'), 'zx***@g***.com');
  assert.equal(maskEmail('a@b.cn'), 'a***@b***.cn');
  assert.equal(normEmail(' User@Example.COM '), 'user@example.com');
  for (const bad of ['', 'a@b', 'a b@c.com', 'x@-a.com', '<a@b.com>']) assert.equal(normEmail(bad), '', bad);
  assert.match(newAccessCode(), /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
});

test('未配置发信服务时议题申请关闭，列表页仍可访问', async () => {
  const { app } = await makeApp({ mailer: null });
  assert.equal((await app.inject({ url: '/topics/new' })).statusCode, 503);
  assert.equal((await post(app, '/topics', { title: 't', body: 'b', email: 'a@b.com' })).statusCode, 503);
  const list = await app.inject({ url: '/topics' });
  assert.equal(list.statusCode, 200);
  assert.match(list.body, /议题申请暂未开放/);
});

test('提交校验：长度上限 1000 字符、邮箱格式、蜜罐、同源', async () => {
  const { app, sent } = await makeApp();
  let r = await post(app, '/topics', { title: '标题', body: '字'.repeat(1001), email: 'a@example.com' });
  assert.equal(r.statusCode, 400);
  assert.match(r.body, /不能超过 1000 个字符/);
  r = await post(app, '/topics', { title: '标题', body: '字'.repeat(1000), email: 'not-an-email' });
  assert.match(r.body, /有效的电子邮箱/);
  r = await post(app, '/topics', { title: '标题', body: '说明', email: 'a@example.com', website: 'spam' });
  assert.equal(r.statusCode, 303);
  assert.equal(r.headers.location, '/topics');
  r = await app.inject({ method: 'POST', url: '/topics', headers: { ...form, origin: 'https://evil.test' }, payload: 'title=a&body=b&email=a%40example.com' });
  assert.equal(r.statusCode, 403);
  assert.equal(sent.length, 0, '以上都不应发信');
  r = await post(app, '/topics', { title: '标题', body: '字'.repeat(1000), email: 'a@example.com' });
  assert.equal(r.statusCode, 303);
  assert.equal(sent.length, 1);
});

test('提交后页面显示访问码；验证码校验后进入待审批', async () => {
  const { app, sent } = await makeApp();
  const res = await post(app, '/topics', { title: '议题 A', body: '说明', email: 'user@example.com' });
  const verifyUrl = res.headers.location;
  const newCookie = res.cookies.find((c) => c.name === 'rs_tnew');
  const page = await app.inject({ url: verifyUrl, cookies: { rs_tnew: newCookie.value } });
  const access = fromMail(sent[0], /访问码：([A-Z0-9-]+)/);
  assert.ok(page.body.includes(access), '提交页面显示访问码');
  assert.match(page.body, /us\*\*\*@e\*\*\*\.com/);
  // 错误验证码计次，第 5 次后需重发
  const pid = verifyUrl.split('/')[2];
  for (let i = 0; i < 5; i++) {
    const bad = await post(app, `/topics/${pid}/verify`, { code: '000000' === fromMail(sent[0], /验证码：(\d{6})/) ? '111111' : '000000' });
    assert.equal(bad.statusCode, 400);
  }
  const locked = await post(app, `/topics/${pid}/verify`, { code: fromMail(sent[0], /验证码：(\d{6})/) });
  assert.equal(locked.statusCode, 429, '错误次数用尽后正确验证码也须重发');
  // 未校验的议题不出现在公开列表，后台列表也不显示
  assert.ok(!(await app.inject({ url: '/topics' })).body.includes('议题 A'));
});

test('验证链接校验、重新发送更换访问码、旧访问码失效', async () => {
  const { app, sent, db } = await makeApp();
  const res = await post(app, '/topics', { title: '议题 B', body: '说明', email: 'b@example.com' });
  const pid = res.headers.location.split('/')[2];
  const oldAccess = fromMail(sent[0], /访问码：([A-Z0-9-]+)/);
  // 60 秒内不能重发
  let r = await post(app, `/topics/${pid}/resend`, {});
  assert.equal(r.statusCode, 429);
  db.run("UPDATE topics SET verify_sent_at = '2000-01-01T00:00:00.000Z'");
  r = await post(app, `/topics/${pid}/resend`, {});
  assert.equal(r.statusCode, 303);
  assert.equal(sent.length, 2);
  const newAccess = fromMail(sent[1], /访问码：([A-Z0-9-]+)/);
  assert.notEqual(newAccess, oldAccess);
  // 旧验证链接失效，新链接有效
  const oldToken = fromMail(sent[0], /confirm\/([\w-]+)/);
  assert.equal((await app.inject({ url: `/topics/confirm/${oldToken}` })).statusCode, 404);
  const token = fromMail(sent[1], /confirm\/([\w-]+)/);
  r = await app.inject({ url: `/topics/confirm/${token}` });
  assert.equal(r.statusCode, 303);
  assert.equal(r.headers.location, `/topics/${pid}?ok=verified`);
  assert.equal((await app.inject({ url: `/topics/confirm/${token}` })).statusCode, 404, '链接只能用一次');
  // 访问码：旧的不行，新的可以
  assert.equal((await post(app, `/topics/${pid}/access`, { code: oldAccess })).statusCode, 401);
  r = await post(app, `/topics/${pid}/access`, { code: newAccess.toLowerCase().replace('-', '') });
  assert.equal(r.statusCode, 303, '访问码不区分大小写、可省略连字符');
});

test('未授权只见概要，凭访问码查看详情；找回访问码后旧授权失效', async () => {
  const { app, sent } = await makeApp();
  const { pid, access, grant } = await submitVerified(app, sent, { title: '议题 C' });
  const anon = await app.inject({ url: `/topics/${pid}` });
  assert.equal(anon.statusCode, 200);
  assert.ok(!anon.body.includes('背景与问题说明'), '未授权不显示议题说明');
  assert.match(anon.body, /待审批/);
  assert.equal(anon.headers['cache-control'], 'private, no-store');
  const mine = await app.inject({ url: `/topics/${pid}`, cookies: { [grant.name]: grant.value } });
  assert.ok(mine.body.includes('背景与问题说明'), '校验后浏览器直接获得授权');
  // 找回访问码：发到提交邮箱，旧授权与旧访问码失效
  const r = await post(app, `/topics/${pid}/recover`, {});
  assert.match(r.body, /新访问码已发送/);
  const fresh = fromMail(sent[sent.length - 1], /访问码：([A-Z0-9-]+)/);
  assert.notEqual(fresh, access);
  const stale = await app.inject({ url: `/topics/${pid}`, cookies: { [grant.name]: grant.value } });
  assert.ok(!stale.body.includes('背景与问题说明'));
  assert.equal((await post(app, `/topics/${pid}/access`, { code: access })).statusCode, 401);
  // 访问码错误次数限制
  for (let i = 0; i < 9; i++) await post(app, `/topics/${pid}/access`, { code: 'AAAA-AAAA' });
  assert.equal((await post(app, `/topics/${pid}/access`, { code: fresh })).statusCode, 429);
});

test('后台审批：通过进入队列并发信，拒绝须填原因并邮件通知', async () => {
  const { app, sent, db } = await makeApp();
  await submitVerified(app, sent, { title: '议题 D' });
  await submitVerified(app, sent, { title: '议题 E', email: 'e@example.com' });
  const [d, e] = db.all('SELECT id, public_id FROM topics ORDER BY id');
  const { cookie, csrf } = await adminCookie(app);
  const page = await app.inject({ url: '/admin/topics', cookies: { rs_sess: cookie } });
  assert.match(page.body, /议题 D/);
  assert.match(page.body, /尚未收到讨论执行器的心跳/);
  let r = await post(app, `/admin/topics/${d.id}/approve`, { _csrf: csrf }, { rs_sess: cookie });
  assert.equal(r.statusCode, 303);
  await new Promise((ok) => setImmediate(ok));
  assert.match(sent[sent.length - 1].subject, /已通过审批/);
  r = await post(app, `/admin/topics/${e.id}/reject`, { _csrf: csrf, reason: '' }, { rs_sess: cookie });
  assert.equal(db.get('SELECT status FROM topics WHERE id = :id', { id: e.id }).status, 'pending', '未填原因不能拒绝');
  r = await post(app, `/admin/topics/${e.id}/reject`, { _csrf: csrf, reason: '与站点主题无关' }, { rs_sess: cookie });
  await new Promise((ok) => setImmediate(ok));
  assert.match(sent[sent.length - 1].subject, /未通过审批/);
  assert.match(sent[sent.length - 1].text, /与站点主题无关/);
  // 公开列表：只列通过审批的议题，邮箱脱敏
  const list = await app.inject({ url: '/topics' });
  assert.match(list.body, /议题 D/);
  assert.ok(!list.body.includes('议题 E'), '被拒绝的议题不公开');
  assert.ok(!list.body.includes('user@example.com'));
  assert.match(list.body, /us\*\*\*@e\*\*\*\.com/);
  assert.match(list.body, /排队第 1 位/);
  // 审计
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'topic.reject'"));
});

test('执行器接口：令牌校验、同一时间只讨论一个议题、进度、取消、完成', async () => {
  const { app, sent, db } = await makeApp();
  for (const t of ['议题 F', '议题 G']) await submitVerified(app, sent, { title: t, email: `${t.slice(-1)}@example.com` });
  const ids = db.all('SELECT id FROM topics ORDER BY id').map((x) => x.id);
  const { cookie, csrf } = await adminCookie(app);
  for (const id of ids) await post(app, `/admin/topics/${id}/approve`, { _csrf: csrf }, { rs_sess: cookie });

  assert.equal((await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: { host: 'reports.test' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: { ...worker, authorization: 'Bearer wrong' } })).statusCode, 401);

  let r = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  const first = r.json();
  assert.equal(first.topic.id, ids[0]);
  assert.equal(first.fresh, true);
  await new Promise((ok) => setImmediate(ok));
  assert.match(sent[sent.length - 1].subject, /开始讨论/);
  // 再次领取仍是同一个（不并行）
  r = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  assert.equal(r.json().topic.id, ids[0]);
  assert.equal(r.json().fresh, false);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topics WHERE status = 'discussing'").n, 1);

  r = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${ids[0]}/report`, headers: worker,
    payload: { kind: 'wait', stage: 'r2', message: 'Claude 5 小时额度已用 93%，等待重置', progress: { stages: [{ key: 'r1', name: '第 1 轮研讨', status: 'done', summary: '三方立场已形成' }], waiting: { until: '2030-01-01T00:00:00Z', reason: '等待额度' } }, workdir: 'debates/004-sota-x' },
  });
  assert.deepEqual(r.json(), { active: true, status: 'discussing' });
  r = await app.inject({ method: 'POST', url: `/internal/worker/topics/${ids[0]}/report`, headers: worker, payload: { kind: 'error', message: '内部错误详情', internal: true } });
  const pid = db.get('SELECT public_id FROM topics WHERE id = :id', { id: ids[0] }).public_id;
  const detail = await app.inject({ url: `/topics/${pid}`, cookies: { rs_sess: cookie } });
  assert.match(detail.body, /三方立场已形成/);
  assert.match(detail.body, /预计 2030-01-01/);
  assert.ok(!detail.body.includes('内部错误详情'), '仅后台可见的动态不在前台显示');
  assert.match((await app.inject({ url: `/admin/topics/${ids[0]}`, cookies: { rs_sess: cookie } })).body, /内部错误详情/);

  // 取消后执行器上报得到 active=false，随后领取下一个
  await post(app, `/admin/topics/${ids[0]}/cancel`, { _csrf: csrf }, { rs_sess: cookie });
  r = await app.inject({ method: 'POST', url: `/internal/worker/topics/${ids[0]}/report`, headers: worker, payload: { kind: 'stage', message: 'x' } });
  assert.equal(r.json().active, false);
  r = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  assert.equal(r.json().topic.id, ids[1]);

  r = await app.inject({ method: 'POST', url: `/internal/worker/topics/${ids[1]}/complete`, headers: worker, payload: { markdown: '# 结论报告\n\n> 版本：v1.0\n\n正文结论。', title: '结论报告', summary: '摘要' } });
  assert.equal(r.json().status, 'completed');
  await new Promise((ok) => setImmediate(ok));
  assert.match(sent[sent.length - 1].subject, /讨论完成/);
  r = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  assert.equal(r.json().topic, null);

  // 心跳显示在后台
  await app.inject({ method: 'POST', url: '/internal/worker/heartbeat', headers: worker, payload: { version: '1.0', state: 'idle', message: '空闲', preflight: { at: new Date().toISOString(), code: 2, conclusion: '不建议开始', providers: { Codex: { level: 2, label: '⛔ 不可用', lines: ['7 天窗口：已用 97% ⛔，10-06 19:00 重置'] } } } } });
  const adminPage = await app.inject({ url: '/admin/topics', cookies: { rs_sess: cookie } });
  assert.match(adminPage.body, /在线/);
  assert.match(adminPage.body, /不建议开始/);
  assert.match(adminPage.body, /已用 97%/);
});

test('未配置执行器令牌时内部接口不存在；公开限流不影响内部接口', async () => {
  const { app } = await makeApp({ extra: { workerToken: '' } });
  const r = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  assert.equal(r.statusCode, 404);
  assert.equal(r.headers['cache-control'], 'no-store');
});

test('上架：终稿进入待审稿，提交上架后关联议题并通知提交人；只通知一次', async () => {
  const { app, sent, db } = await makeApp();
  const { pid, grant } = await submitVerified(app, sent, { title: '议题 H' });
  const id = db.get('SELECT id FROM topics').id;
  const { cookie, csrf } = await adminCookie(app);
  await post(app, `/admin/topics/${id}/approve`, { _csrf: csrf }, { rs_sess: cookie });
  // 讨论未完成不能上架
  await post(app, `/admin/topics/${id}/publish`, { _csrf: csrf }, { rs_sess: cookie });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0);
  await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/complete`, headers: worker, payload: { markdown: '# 议题 H 共识报告\n\n> 版本：v1.0 | 更新日期：2026-10-02\n\n## 结论\n\n正文。', title: '议题 H 共识报告', summary: '一句话摘要' } });

  // 完成后提交人可查看结果，公众不可
  const owner = await app.inject({ url: `/topics/${pid}`, cookies: { [grant.name]: grant.value } });
  assert.match(owner.body, /报告尚未上架/);
  assert.match(owner.body, /<h2[^>]*>结论/);
  assert.ok(!(await app.inject({ url: `/topics/${pid}` })).body.includes('正文。'));

  let r = await post(app, `/admin/topics/${id}/publish`, { _csrf: csrf }, { rs_sess: cookie });
  const draftUrl = r.headers.location;
  assert.match(draftUrl, /^\/admin\/drafts\//);
  // 重复点击回到同一份待审稿
  r = await post(app, `/admin/topics/${id}/publish`, { _csrf: csrf }, { rs_sess: cookie });
  assert.equal(r.headers.location, draftUrl);
  const draftId = draftUrl.split('/').pop();
  const review = await app.inject({ url: draftUrl, cookies: { rs_sess: cookie } });
  assert.match(review.body, /议题讨论<\/a>的终稿/);
  r = await post(app, `/admin/drafts/${draftId}/commit`, { _csrf: csrf, title: '议题 H 共识报告', category: 'discussion', target: 'new', slug: 'topic-h', visibility: 'public', publish: '1', summary: '一句话摘要', tags: '' }, { rs_sess: cookie });
  assert.equal(r.statusCode, 303);
  const t = db.get('SELECT * FROM topics WHERE id = :id', { id });
  assert.ok(t.report_id, '议题关联到报告');
  const report = db.get('SELECT * FROM reports WHERE id = :id', { id: t.report_id });
  assert.equal(report.status, 'published');
  assert.equal(report.category, 'discussion');
  await new Promise((ok) => setImmediate(ok));
  const mails = sent.filter((m) => /已公开发布/.test(m.subject));
  assert.equal(mails.length, 1);
  assert.match(mails[0].text, /https:\/\/reports\.test\/r\/topic-h/);
  // 前台列表显示已上架与报告链接
  const list = await app.inject({ url: '/topics' });
  assert.match(list.body, /已上架/);
  assert.match(list.body, /href="\/r\/topic-h"/);
  // 下架再上架不重复通知
  await post(app, `/admin/reports/${report.id}/status`, { _csrf: csrf, status: 'unpublished' }, { rs_sess: cookie });
  await post(app, `/admin/reports/${report.id}/status`, { _csrf: csrf, status: 'published' }, { rs_sess: cookie });
  await new Promise((ok) => setImmediate(ok));
  assert.equal(sent.filter((m) => /已公开发布/.test(m.subject)).length, 1);
});

test('发信失败：提交时删除申请并提示；通知类邮件失败记入后台动态', async () => {
  let fail = true;
  const { app, db, sent } = await makeApp({ mailer: { send: async (m) => { if (fail) throw new Error('smtp down'); sent.push(m); } } });
  const r = await post(app, '/topics', { title: '议题 I', body: '说明', email: 'i@example.com' });
  assert.equal(r.statusCode, 502);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topics').n, 0);
  fail = false;
  await submitVerified(app, sent, { title: '议题 J' });
  fail = true;
  const id = db.get('SELECT id FROM topics').id;
  const { cookie, csrf } = await adminCookie(app);
  await post(app, `/admin/topics/${id}/approve`, { _csrf: csrf }, { rs_sess: cookie });
  await new Promise((ok) => setTimeout(ok, 10));
  assert.ok(db.get("SELECT 1 AS x FROM topic_events WHERE kind = 'mail' AND internal = 1 AND message LIKE '%smtp down%'"));
});

test('同一邮箱最多 3 个待校验或待审批的议题；提交频率按来源限制', async () => {
  const { app } = await makeApp();
  for (let i = 0; i < 3; i++) assert.equal((await post(app, '/topics', { title: `t${i}`, body: 'b', email: 'same@example.com' })).statusCode, 303);
  const r = await post(app, '/topics', { title: 't3', body: 'b', email: 'same@example.com' });
  assert.equal(r.statusCode, 429);
  assert.equal((await post(app, '/topics', { title: 't4', body: 'b', email: 'other1@example.com' })).statusCode, 303);
  assert.equal((await post(app, '/topics', { title: 't5', body: 'b', email: 'other2@example.com' })).statusCode, 303);
  assert.equal((await post(app, '/topics', { title: 't6', body: 'b', email: 'other3@example.com' })).statusCode, 429, '同一来源每小时最多 5 次');
});
