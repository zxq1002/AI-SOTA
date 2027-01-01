// 议题：申请、邮箱校验、访问码、审批、执行器接口、上架
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { VISIBLE_SEARCH_BATCH_SIZE } from '../src/services/store.js';
import { maskEmail, normEmail } from '../src/lib/mailer.js';
import { newAccessCode, createTopicStore } from '../src/services/topics.js';
import { createDiscussionModels, computeConfigDigest, defaultsV2 } from '../src/services/discussion-models.js';
import { spawnSync } from 'node:child_process';
import { trustedSiteOrigin } from '../src/lib/site-url.js';
import { undoV17, undoV30 } from './helpers/undo-migrations.js';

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

// 提交并完成邮箱校验，返回议题公开标识与访问码；附加字段（如 reportType）随表单提交
async function submitVerified(app, sent, { title = '如何评估智能体可观测性', email = 'user@example.com', ...extra } = {}) {
  const res = await post(app, '/topics', { title, body: '背景与问题说明', email, ...extra });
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
  db.run("UPDATE topics SET verify_sent_at = '2000-01-01T00:00:00.000Z', verify_send_attempted_at = NULL");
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

test('报告类型：提交默认与校验、重提保留与仅改类型、审批修正、领取透传与页面展示', async () => {
  const { app, sent, db } = await makeApp();
  // 未传与留空均默认 research；非法值拒绝
  const a = await submitVerified(app, sent, { title: '默认类型议题' });
  assert.equal(topicRow(db, a.pid).report_type, 'research');
  const bad = await post(app, '/topics', { title: '非法类型', body: '说明', email: 'bad@example.com', reportType: 'whitepaper' });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /报告类型须为务虚研讨、技术调研或实施方案/);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topics WHERE email = 'bad@example.com'").n, 0, '非法类型不落库');

  // 提交 strategy：审批页预填提交值，未传保留原值，审批入队后冻结
  const sv = await submitVerified(app, sent, { title: '务虚研讨议题', email: 's@example.com', reportType: 'strategy' });
  const pid = sv.pid;
  const mineS = { [sv.grant.name]: sv.grant.value };
  const { cookie, csrf } = await adminCookie(app);
  const admin = { rs_sess: cookie };
  const id = topicRow(db, pid).id;
  let page = await app.inject({ url: `/admin/topics/${id}`, cookies: admin });
  assert.match(page.body, /<option value="strategy" selected>/, '审批页预填提交值');
  assert.match(page.body, /报告类型 务虚研讨／方向研判/);
  await post(app, `/admin/topics/${id}/approve`, { _csrf: csrf }, admin);
  assert.equal(topicRow(db, pid).report_type, 'strategy');
  // 领取契约透传 reportType；旧任务缺列时为 null
  const claim = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: {} });
  assert.equal(claim.statusCode, 200);
  assert.equal(claim.json().topic.reportType, 'strategy');
  const info = await app.inject({ url: `/internal/worker/topics/${id}`, headers: worker });
  assert.equal(info.json().topic.reportType, 'strategy');
  // 前台详情展示类型
  const detail = await app.inject({ url: `/topics/${pid}`, cookies: mineS });
  assert.equal(detail.statusCode, 200);
  assert.match(detail.body, /报告类型 务虚研讨／方向研判/);

  // 审批修正：管理员显式修改生效，非法值拒绝
  const b = await submitVerified(app, sent, { title: '修正类型议题', email: 'fix@example.com' });
  const bid = topicRow(db, b.pid).id;
  await post(app, `/admin/topics/${bid}/approve`, { _csrf: csrf, reportType: 'implementation' }, admin);
  assert.equal(topicRow(db, b.pid).report_type, 'implementation');
  // 纯空白与留空同口径：保留提交人原选择，不按非法值拒绝
  const w = await submitVerified(app, sent, { title: '空白类型议题', email: 'w@example.com', reportType: 'strategy' });
  await post(app, `/admin/topics/${topicRow(db, w.pid).id}/approve`, { _csrf: csrf, reportType: '   ' }, admin);
  assert.equal(topicRow(db, w.pid).report_type, 'strategy', '纯空白按留空保留原值');
  const c = await submitVerified(app, sent, { title: '审批非法类型', email: 'c@example.com' });
  const cid = topicRow(db, c.pid).id;
  const denied = await post(app, `/admin/topics/${cid}/approve`, { _csrf: csrf, reportType: 'synthesis' }, admin);
  assert.equal(denied.statusCode, 303);
  const flashPage = await app.inject({ url: denied.headers.location, cookies: { rs_sess: cookie, ...Object.fromEntries(denied.cookies.map((x) => [x.name, x.value])) } });
  assert.match(flashPage.body, /报告类型须为务虚研讨、技术调研或实施方案/);
  assert.equal(topicRow(db, c.pid).status, 'pending', '非法值不改变状态');
  assert.equal(topicRow(db, c.pid).report_type, 'research', '非法值不写入');

  // 重提：未传保留原选择；仅修改报告类型也计为有效改动；表单预填原选择
  await post(app, `/admin/topics/${cid}/reject`, { _csrf: csrf, reason: '请收窄方向', allow_resubmit: '1' }, admin);
  const accessRes = await post(app, `/topics/${c.pid}/access`, { code: c.access });
  assert.equal(accessRes.statusCode, 303);
  const grantCookie = accessRes.cookies.find((x) => x.name.startsWith('rs_t'));
  const mine = { [grantCookie.name]: grantCookie.value };
  let r = await post(app, `/topics/${c.pid}/resubmit`, { title: '审批非法类型', body: '背景与问题说明' }, mine);
  assert.equal(r.statusCode, 400);
  assert.match(r.body, /标题和说明均未修改/);
  r = await post(app, `/topics/${c.pid}/resubmit`, { title: '审批非法类型', body: '背景与问题说明', reportType: 'bad-type' }, mine);
  assert.equal(r.statusCode, 400);
  assert.match(r.body, /报告类型须为务虚研讨、技术调研或实施方案/);
  page = await app.inject({ url: `/topics/${c.pid}`, cookies: mine });
  assert.match(page.body, /<option value="research" selected>/, '重提表单预填原选择');
  r = await post(app, `/topics/${c.pid}/resubmit`, { title: '审批非法类型', body: '背景与问题说明', reportType: 'implementation' }, mine);
  assert.equal(r.statusCode, 303, '仅修改报告类型也计为有效改动');
  assert.equal(topicRow(db, c.pid).report_type, 'implementation');
  assert.equal(topicRow(db, c.pid).status, 'pending');

  // 旧任务 NULL：页面显示默认尺度
  db.run(`UPDATE topics SET report_type = NULL WHERE public_id = '${a.pid}'`);
  const legacy = await app.inject({ url: `/topics/${a.pid}`, cookies: { [a.grant.name]: a.grant.value } });
  assert.match(legacy.body, /报告类型 技术调研／选型/);
  const aid = topicRow(db, a.pid).id;
  const adminLegacy = await app.inject({ url: `/admin/topics/${aid}`, cookies: admin });
  assert.match(adminLegacy.body, /报告类型 技术调研／选型/);
  // 旧议题审批表单提供「未设置」选项：提交空值沿用原规约（保持 NULL），不套用类型审稿尺度
  assert.match(adminLegacy.body, /<option value="" selected>未设置（沿用旧任务规约）<\/option>/);
  await post(app, `/admin/topics/${aid}/approve`, { _csrf: csrf, reportType: '' }, admin);
  assert.equal(topicRow(db, a.pid).report_type, null, '提交「未设置」保持 NULL');
  assert.equal(topicRow(db, a.pid).status, 'queued');
  const briefNull = await app.inject({ url: `/internal/worker/topics/${aid}`, headers: worker });
  assert.equal(briefNull.json().topic.reportType, null, '领取契约透传 null，执行器沿用原规约');
  // 管理员为旧议题显式选择类型：采用新审稿尺度（服务层构造，避免触发路由提交限流）
  const old2 = app.topics.create({ title: '旧议题采用类型', body: '说明', email: 'legacy2@example.com' });
  db.run('UPDATE topics SET status = :pending, report_type = NULL WHERE id = :id', { pending: 'pending', id: old2.topic.id });
  const old2Id = old2.topic.id;
  const old2Page = await app.inject({ url: `/admin/topics/${old2Id}`, cookies: admin });
  assert.match(old2Page.body, /<option value="" selected>未设置（沿用旧任务规约）<\/option>/);
  await post(app, `/admin/topics/${old2Id}/approve`, { _csrf: csrf, reportType: 'research' }, admin);
  assert.equal(topicRow(db, old2.topic.public_id).report_type, 'research', '显式选择为旧议题设置类型');

  // 两端口径一致：非字符串（数组、对象、数字）显式值拒绝，与执行器 resolve_report_type 一致
  for (const bad of [['strategy'], { reportType: 'strategy' }, 42]) {
    assert.throws(() => app.topics.create({ title: '坏类型', body: '说明', email: 'type@example.com', reportType: bad }), /报告类型须为务虚研讨、技术调研或实施方案/, JSON.stringify(bad));
    assert.throws(() => app.topics.approve(old2Id, 'test', { reportType: bad }), /报告类型须为务虚研讨、技术调研或实施方案/, JSON.stringify(bad));
  }

  // 旧议题重提：首次因内容未修改被拒后，重渲染表单仍预选「未设置」；仅修改标题重提后保留 NULL
  const lr = app.topics.create({ title: '旧议题重提', body: '说明', email: 'lr@example.com' });
  db.run('UPDATE topics SET status = :pending, report_type = NULL WHERE id = :id', { pending: 'pending', id: lr.topic.id });
  await post(app, `/admin/topics/${lr.topic.id}/reject`, { _csrf: csrf, reason: '请收窄范围', allow_resubmit: '1' }, admin);
  const lrAccess = await post(app, `/topics/${lr.topic.public_id}/access`, { code: lr.accessCode });
  assert.equal(lrAccess.statusCode, 303);
  const lrGrant = lrAccess.cookies.find((x) => x.name.startsWith('rs_t'));
  const lrMine = { [lrGrant.name]: lrGrant.value };
  let lrRes = await post(app, `/topics/${lr.topic.public_id}/resubmit`, { title: '旧议题重提', body: '说明', reportType: '' }, lrMine);
  assert.equal(lrRes.statusCode, 400);
  assert.match(lrRes.body, /标题和说明均未修改/);
  assert.match(lrRes.body, /<option value="" selected>未设置（沿用旧任务规约）<\/option>/, '校验失败重渲染仍预选「未设置」而非 research');
  lrRes = await post(app, `/topics/${lr.topic.public_id}/resubmit`, { title: '旧议题重提（收窄）', body: '说明', reportType: '' }, lrMine);
  assert.equal(lrRes.statusCode, 303, '仅修改标题重提成功');
  assert.equal(topicRow(db, lr.topic.public_id).report_type, null, '重提后仍保留 NULL，不静默套用新审稿尺度');
});

test('后台可隐藏前台议题：默认显示，隐藏后列表与匿名详情不可见，提交人和管理员仍可查看', async () => {
  const { app, sent, db } = await makeApp();
  const { pid, grant } = await submitVerified(app, sent, { title: '需隐藏议题' });
  const id = topicRow(db, pid).id;
  const { cookie, csrf } = await adminCookie(app);
  const admin = { rs_sess: cookie };
  await post(app, `/admin/topics/${id}/approve`, { _csrf: csrf }, admin);
  assert.equal(topicRow(db, pid).public_visible, 1, '新议题默认显示');
  let list = await app.inject({ url: '/topics' });
  assert.match(list.body, /需隐藏议题/);
  const page = await app.inject({ url: `/admin/topics/${id}`, cookies: admin });
  assert.match(page.body, /name="visible" value="1" checked/);
  let r = await post(app, `/admin/topics/${id}/visibility`, { _csrf: csrf }, admin);
  assert.equal(r.statusCode, 303);
  assert.equal(topicRow(db, pid).public_visible, 0);
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action='topic.visibility' AND detail LIKE '%\"visible\":false%'"));
  list = await app.inject({ url: '/topics' });
  assert.ok(!list.body.includes('需隐藏议题'), '隐藏后不出现在前台列表');
  const anon = await app.inject({ url: `/topics/${pid}` });
  assert.equal(anon.statusCode, 200);
  assert.ok(!anon.body.includes('需隐藏议题'));
  assert.ok(!anon.body.includes('背景与问题说明'));
  assert.match(anon.body, /未公开展示/);
  const mine = await app.inject({ url: `/topics/${pid}`, cookies: { [grant.name]: grant.value } });
  assert.match(mine.body, /需隐藏议题/);
  assert.match(mine.body, /背景与问题说明/);
  const asAdmin = await app.inject({ url: `/topics/${pid}`, cookies: admin });
  assert.match(asAdmin.body, /需隐藏议题/);
  const hiddenAdmin = await app.inject({ url: `/admin/topics/${id}`, cookies: admin });
  assert.match(hiddenAdmin.body, /前台已隐藏/);
  assert.ok(!hiddenAdmin.body.includes('name="visible" value="1" checked'), '隐藏后后台复选框未勾选');
  const adminList = await app.inject({ url: '/admin/topics', cookies: admin });
  assert.match(adminList.body, /已隐藏/);
  r = await post(app, `/admin/topics/${id}/visibility`, { _csrf: csrf, visible: '1' }, admin);
  assert.equal(topicRow(db, pid).public_visible, 1);
  list = await app.inject({ url: '/topics' });
  assert.match(list.body, /需隐藏议题/);
});

const tick = () => new Promise((ok) => setImmediate(ok));
const topicRow = (db, pid) => db.get('SELECT * FROM topics WHERE public_id = :pid', { pid });

test('未通过后修改重提：允许时邮件写明期限，提交人凭访问码修改后回到待审批，最多 2 次', async () => {
  const { app, sent, db } = await makeApp();
  const { pid, grant } = await submitVerified(app, sent, { title: '初版标题' });
  const mine = { [grant.name]: grant.value };
  const id = topicRow(db, pid).id;
  const { cookie, csrf } = await adminCookie(app);
  const admin = { rs_sess: cookie };
  let page = await app.inject({ url: `/admin/topics/${id}`, cookies: admin });
  assert.match(page.body, /name="allow_resubmit" value="1" checked/);
  assert.match(page.body, /3 天内未重新提交的议题将自动删除/);
  await post(app, `/admin/topics/${id}/reject`, { _csrf: csrf, reason: '范围过宽', allow_resubmit: '1' }, admin);
  await tick();
  const m = sent[sent.length - 1];
  assert.match(m.subject, /未通过审批/);
  assert.match(m.text, /北京时间 \d{4}-\d{2}-\d{2} \d{2}:\d{2} 前按上述原因修改后重新提交/);
  assert.ok(m.text.includes(`https://reports.test/topics/${pid}`));
  let t = topicRow(db, pid);
  assert.equal(t.resubmit_allowed, 1);
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'topic.reject' AND detail LIKE '%\"allowResubmit\":true%'"));

  // 提交人页面：未通过原因、期限、重提表单与删除入口；未授权与管理员前台只读
  page = await app.inject({ url: `/topics/${pid}`, cookies: mine });
  assert.match(page.body, /范围过宽/);
  assert.match(page.body, /还可重新提交 2 次/);
  assert.match(page.body, /action="\/topics\/[^"]+\/resubmit"/);
  assert.match(page.body, /action="\/topics\/[^"]+\/withdraw"/);
  assert.ok(!(await app.inject({ url: `/topics/${pid}` })).body.includes('/resubmit'));
  assert.ok(!(await app.inject({ url: `/topics/${pid}`, cookies: admin })).body.includes('/resubmit'), '管理员前台只读');

  // 未授权、跨源、未修改均不处理
  let r = await post(app, `/topics/${pid}/resubmit`, { title: '新标题', body: '新说明' });
  assert.equal(r.statusCode, 303);
  r = await app.inject({ method: 'POST', url: `/topics/${pid}/resubmit`, headers: { ...form, origin: 'https://evil.test' }, cookies: mine, payload: 'title=x&body=y' });
  assert.equal(r.statusCode, 403);
  r = await post(app, `/topics/${pid}/resubmit`, { title: '初版标题', body: '背景与问题说明' }, mine);
  assert.equal(r.statusCode, 400);
  assert.match(r.body, /均未修改/);
  assert.match(r.body, /value="初版标题"/, '出错时保留输入');
  assert.equal(topicRow(db, pid).status, 'rejected');

  r = await post(app, `/topics/${pid}/resubmit`, { title: '收窄后的标题', body: '只讨论推理成本' }, mine);
  assert.equal(r.statusCode, 303);
  assert.equal(r.headers.location, `/topics/${pid}?ok=resubmitted`);
  t = topicRow(db, pid);
  assert.equal(t.status, 'pending');
  assert.equal(t.title, '收窄后的标题');
  assert.equal(t.resubmits, 1);
  assert.equal(t.resubmit_allowed, 0);
  assert.equal(t.reject_reason, null);
  assert.equal(t.access_hash, topicRow(db, pid).access_hash);
  const rev = db.all('SELECT * FROM topic_revisions WHERE topic_id = :id', { id });
  assert.equal(rev.length, 1);
  assert.equal(rev[0].round, 1);
  assert.equal(rev[0].title, '初版标题');
  assert.equal(rev[0].reject_reason, '范围过宽');
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'topic.resubmit'"));
  page = await app.inject({ url: `/topics/${pid}?ok=resubmitted`, cookies: mine });
  assert.match(page.body, /已重新提交，议题回到管理员审批/);
  assert.match(page.body, /提交人已修改议题并重新提交（第 1 次）/);
  assert.ok(!page.body.includes('/resubmit"'), '待审批时不再显示重提表单');
  assert.match(page.body, /\/withdraw"/, '待审批仍可删除');
  page = await app.inject({ url: `/admin/topics/${id}`, cookies: admin });
  assert.match(page.body, /历次提交/);
  assert.match(page.body, /第 1 次提交：初版标题/);
  assert.match(page.body, /已修改重新提交 1 次/);

  // 第 2 次重提后达到上限：再拒绝时不能允许重提
  await post(app, `/admin/topics/${id}/reject`, { _csrf: csrf, reason: '仍需补充背景', allow_resubmit: '1' }, admin);
  r = await post(app, `/topics/${pid}/resubmit`, { title: '第三版', body: '补充了背景' }, mine);
  assert.equal(r.statusCode, 303);
  assert.equal(topicRow(db, pid).resubmits, 2);
  page = await app.inject({ url: `/admin/topics/${id}`, cookies: admin });
  assert.ok(!page.body.includes('name="allow_resubmit"'));
  assert.match(page.body, /已达到重新提交上限（2 次）/);
  await post(app, `/admin/topics/${id}/reject`, { _csrf: csrf, reason: '不适合讨论', allow_resubmit: '1' }, admin);
  await tick();
  assert.equal(topicRow(db, pid).resubmit_allowed, 0);
  assert.match(sent[sent.length - 1].text, /此议题不能修改后重新提交，将于北京时间 .+ 自动删除/);
  page = await app.inject({ url: `/topics/${pid}`, cookies: mine });
  assert.ok(!page.body.includes('/resubmit"'));
  assert.match(page.body, /此议题不能修改后重新提交/);
  r = await post(app, `/topics/${pid}/resubmit`, { title: '第四版', body: '再改' }, mine);
  assert.equal(r.statusCode, 409);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_revisions WHERE topic_id = :id', { id }).n, 2);
});

test('管理员不允许重提时只能查看或删除；提交人可删除待审批与未通过的议题，其他状态不可', async () => {
  const { app, sent, db } = await makeApp();
  const a = await submitVerified(app, sent, { title: '议题甲', email: 'a1@example.com' });
  const b = await submitVerified(app, sent, { title: '议题乙', email: 'b1@example.com' });
  const c = await submitVerified(app, sent, { title: '议题丙', email: 'c1@example.com' });
  const { cookie, csrf } = await adminCookie(app);
  const admin = { rs_sess: cookie };
  const ida = topicRow(db, a.pid).id;
  await post(app, `/admin/topics/${ida}/reject`, { _csrf: csrf, reason: '与站点主题无关' }, admin);
  await tick();
  assert.match(sent[sent.length - 1].text, /此议题不能修改后重新提交/);
  const mineA = { [a.grant.name]: a.grant.value };
  let page = await app.inject({ url: `/topics/${a.pid}`, cookies: mineA });
  assert.ok(!page.body.includes('/resubmit"'));
  assert.match(page.body, /删除议题/);
  let r = await post(app, `/topics/${a.pid}/resubmit`, { title: '改', body: '改' }, mineA);
  assert.equal(r.statusCode, 409);
  assert.match(r.body, /未允许/);

  // 未授权不能删除
  r = await post(app, `/topics/${a.pid}/withdraw`, {});
  assert.equal(r.statusCode, 303);
  assert.ok(topicRow(db, a.pid));
  // 删除未通过的议题：物理删除，动态一并删除，记操作记录，授权 Cookie 清除
  r = await post(app, `/topics/${a.pid}/withdraw`, {}, mineA);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /议题已删除/);
  assert.ok(r.cookies.some((x) => x.name === a.grant.name && !x.value));
  assert.equal(topicRow(db, a.pid), undefined);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_events WHERE topic_id = :id', { id: ida }).n, 0);
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'topic.withdraw' AND actor = 'submitter'"));
  assert.equal((await app.inject({ url: `/topics/${a.pid}` })).statusCode, 404);

  // 待审批可删除
  r = await post(app, `/topics/${b.pid}/withdraw`, {}, { [b.grant.name]: b.grant.value });
  assert.equal(r.statusCode, 200);
  assert.equal(topicRow(db, b.pid), undefined);

  // 已通过（排队中）不可删除，也不显示入口
  await post(app, `/admin/topics/${topicRow(db, c.pid).id}/approve`, { _csrf: csrf }, admin);
  const mineC = { [c.grant.name]: c.grant.value };
  page = await app.inject({ url: `/topics/${c.pid}`, cookies: mineC });
  assert.ok(!page.body.includes('/withdraw"'));
  r = await post(app, `/topics/${c.pid}/withdraw`, {}, mineC);
  assert.equal(r.statusCode, 409);
  assert.equal(topicRow(db, c.pid).status, 'queued');
});

test('未通过超过 3 天：前台按已删除处理，不能重提，定时清理物理删除并记操作记录；重提计入待审名额', async () => {
  const { app, sent, db } = await makeApp();
  const old = await submitVerified(app, sent, { title: '过期议题', email: 'old@example.com' });
  const fresh = await submitVerified(app, sent, { title: '未过期议题', email: 'new@example.com' });
  const { cookie, csrf } = await adminCookie(app);
  const admin = { rs_sess: cookie };
  for (const x of [old, fresh]) await post(app, `/admin/topics/${topicRow(db, x.pid).id}/reject`, { _csrf: csrf, reason: '请收窄范围', allow_resubmit: '1' }, admin);
  // 先完成一次重提再被拒，确认历次版本随议题删除
  const oldId = topicRow(db, old.pid).id;
  await post(app, `/topics/${old.pid}/resubmit`, { title: '过期议题 v2', body: '收窄' }, { [old.grant.name]: old.grant.value });
  await post(app, `/admin/topics/${oldId}/reject`, { _csrf: csrf, reason: '仍过宽', allow_resubmit: '1' }, admin);
  const past = new Date(Date.now() - (3 * 86400000 + 60000)).toISOString();
  db.run('UPDATE topics SET reviewed_at = :t WHERE id = :id', { t: past, id: oldId });
  const mineOld = { [old.grant.name]: old.grant.value };
  assert.equal((await app.inject({ url: `/topics/${old.pid}`, cookies: mineOld })).statusCode, 404, '过期待清理的按已删除处理');
  assert.equal((await post(app, `/topics/${old.pid}/resubmit`, { title: 'x', body: 'y' }, mineOld)).statusCode, 404);
  assert.throws(() => app.topics.resubmit(old.pid, { title: 'x', body: 'y' }), /超过保留期限/);
  assert.equal(app.topics.purgeRejected(), 1);
  assert.equal(topicRow(db, old.pid), undefined);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_revisions WHERE topic_id = :id', { id: oldId }).n, 0);
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'topic.expire' AND actor = 'system' AND target = :pid", { pid: old.pid }));
  assert.ok(topicRow(db, fresh.pid), '未过期的保留');
  assert.equal(app.topics.purgeRejected(), 0);

  // 同一邮箱已有 3 个待校验或待审批的议题时不能重提
  for (let i = 0; i < 3; i++) app.topics.create({ title: `占位 ${i}`, body: '说明', email: 'new@example.com' });
  const r = await post(app, `/topics/${fresh.pid}/resubmit`, { title: '未过期议题 v2', body: '收窄' }, { [fresh.grant.name]: fresh.grant.value });
  assert.equal(r.statusCode, 429);
  assert.equal(topicRow(db, fresh.pid).status, 'rejected');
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
  const activeClaim = r.json();

  r = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${ids[0]}/report`, headers: worker,
    payload: { kind: 'wait', stage: 'r2', message: 'Claude 5 小时额度已用 93%，等待重置', progress: { stages: [{ key: 'r1', name: '第 1 轮研讨', status: 'done', summary: '三方立场已形成' }], waiting: { until: '2030-01-01T00:00:00Z', reason: '等待额度' } }, workdir: 'debates/004-sota-x', generation: activeClaim.maintenanceGeneration, leaseToken: activeClaim.leaseToken },
  });
  assert.deepEqual(r.json(), { active: true, status: 'discussing' });
  r = await app.inject({ method: 'POST', url: `/internal/worker/topics/${ids[0]}/report`, headers: worker, payload: { kind: 'error', message: '内部错误详情', internal: true, generation: activeClaim.maintenanceGeneration, leaseToken: activeClaim.leaseToken } });
  const pid = db.get('SELECT public_id FROM topics WHERE id = :id', { id: ids[0] }).public_id;
  const detail = await app.inject({ url: `/topics/${pid}`, cookies: { rs_sess: cookie } });
  assert.match(detail.body, /三方立场已形成/);
  assert.match(detail.body, /预计 2030-01-01/);
  assert.ok(!detail.body.includes('内部错误详情'), '仅后台可见的动态不在前台显示');
  assert.match((await app.inject({ url: `/admin/topics/${ids[0]}`, cookies: { rs_sess: cookie } })).body, /内部错误详情/);

  // 环境检查未通过：前台只说明暂停，阶段标为“暂停”，后台提示查看动态
  await app.inject({ method: 'POST', url: `/internal/worker/topics/${ids[0]}/report`, headers: worker, payload: {
    kind: 'wait', stage: 'r2', message: '讨论环境需要维护，暂停中，修复后自动继续。',
    progress: { stages: [{ key: 'r2', name: '第 2 轮复审', status: 'paused' }], waiting: { until: '2030-01-01T00:30:00Z', reason: '讨论环境需要维护，暂停中', kind: 'env' } },
    generation: activeClaim.maintenanceGeneration, leaseToken: activeClaim.leaseToken,
  } });
  const paused = await app.inject({ url: `/topics/${pid}`, cookies: { rs_sess: cookie } });
  assert.match(paused.body, /讨论环境需要维护，暂停中，修复后自动继续/);
  assert.match(paused.body, /ts-paused[\s\S]*暂停/);
  assert.ok(!paused.body.includes('预计 2030-01-01'), '环境问题不给出预计恢复时间');
  assert.match((await app.inject({ url: `/admin/topics/${ids[0]}`, cookies: { rs_sess: cookie } })).body, /讨论环境检查未通过，已暂停/);

  // 活动刷新只更新快照，不往动态表增加重复事件；前台只显示概括活动。
  const eventCount = db.get('SELECT COUNT(*) AS n FROM topic_events WHERE topic_id = :id', { id: ids[0] }).n;
  await app.inject({ method: 'POST', url: `/internal/worker/topics/${ids[0]}/report`, headers: worker, payload: {
    kind: 'info', stage: 'r2', progress: { stages: [{ key: 'r2', name: '第 2 轮复审', status: 'running' }], activity: {
      message: '正在执行任务', elapsed_sec: 125, started_at: '2030-01-01T00:00:00Z', last_activity_at: '2030-01-01T00:01:00Z', observed_at: '2030-01-01T00:02:05Z',
    } },
    generation: activeClaim.maintenanceGeneration, leaseToken: activeClaim.leaseToken,
  } });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_events WHERE topic_id = :id', { id: ids[0] }).n, eventCount);
  const activeDetail = await app.inject({ url: `/topics/${pid}`, cookies: { rs_sess: cookie } });
  assert.match(activeDetail.body, /本次已执行 2 分 5 秒/);
  assert.match(activeDetail.body, /最近模型活动/);
  assert.match(activeDetail.body, /进度更新于/);
  assert.match((await app.inject({ url: `/admin/topics/${ids[0]}`, cookies: { rs_sess: cookie } })).body, /本次已执行 2 分 5 秒/);

  // 取消后执行器上报得到 active=false，随后领取下一个
  await post(app, `/admin/topics/${ids[0]}/cancel`, { _csrf: csrf }, { rs_sess: cookie });
  r = await app.inject({ method: 'POST', url: `/internal/worker/topics/${ids[0]}/report`, headers: worker, payload: { kind: 'stage', message: 'x' } });
  assert.equal(r.json().active, false);
  const claimRes1 = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  assert.equal(claimRes1.json().topic.id, ids[1]);

  r = await app.inject({ method: 'POST', url: `/internal/worker/topics/${ids[1]}/complete`, headers: worker,
    payload: { markdown: '# 结论报告\n\n> 版本：v1.0\n\n正文结论。', title: '结论报告', summary: '摘要',
      generation: claimRes1.json().maintenanceGeneration, leaseToken: claimRes1.json().leaseToken } });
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
  await app.inject({ method: 'POST', url: '/internal/worker/heartbeat', headers: worker, payload: {
    state: 'running', message: '讨论中：复审', activity: { topic: pid, stage: 'r2', elapsed_sec: 125, last_activity_at: '2030-01-01T00:01:00Z',
      command: 'SECRET_COMMAND', tools: [{ name: 'Bash', elapsed_sec: 65, started_at: '2030-01-01T00:00:00Z', input: 'SECRET_INPUT' }] },
  } });
  const activityPage = await app.inject({ url: '/admin/topics', cookies: { rs_sess: cookie } });
  assert.match(activityPage.body, /工具 <code>Bash<\/code>/);
  assert.match(activityPage.body, /已执行 <strong>1 分 5 秒<\/strong>/);
  assert.match(activityPage.body, /最近模型活动/);
  assert.ok(!db.getMeta('worker_status').includes('SECRET'), '心跳不保存工具输入或额外字段');
  const oversized = await app.inject({ method: 'POST', url: '/internal/worker/heartbeat', headers: worker, payload: {
    state: 'running', preflight: { lines: ['x'.repeat(9000)] }, agents: { claude: 'y'.repeat(9000) },
    activity: { stage: 'rev2', tools: [{ name: 'Bash', elapsed_sec: 123 }] },
  } });
  assert.equal(oversized.statusCode, 200);
  const saved = db.getMeta('worker_status');
  assert.ok(saved.length <= 8000);
  const snapshot = JSON.parse(saved);
  assert.equal(snapshot.state, 'running');
  assert.equal(snapshot.activity.tools[0].name, 'Bash');
  // 超大心跳只丢弃次要诊断字段；已提交的额度快照保核心保留，不被整块置空。
  assert.equal(snapshot.preflight.providers.Codex.level, 2);
  assert.ok(!saved.includes('x'.repeat(9000)), '未受控的超大明细不落库');
  assert.equal(snapshot.agents, null);
  await app.inject({ method: 'POST', url: '/internal/worker/heartbeat', headers: worker, payload: {
    message: '\u0001'.repeat(500), version: '\u0001'.repeat(40), host: '\u0001'.repeat(80), state: '\u0001'.repeat(40),
    activity: { topic: '\u0001'.repeat(40), stage: '\u0001'.repeat(40), started_at: '\u0001'.repeat(40), last_activity_at: '\u0001'.repeat(40),
      tools: Array.from({ length: 12 }, () => ({ name: '\u0001'.repeat(40), started_at: '\u0001'.repeat(40) })) },
  } });
  assert.ok(db.getMeta('worker_status').length <= 8000, 'JSON 转义膨胀后仍有结构化上限');
  assert.ok(JSON.parse(db.getMeta('worker_status')).activity);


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
  const claimRes2 = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/complete`, headers: worker,
    payload: { markdown: '# 议题 H 共识报告\n\n> 版本：v1.0 | 更新日期：2026-10-02\n\n## 结论\n\n正文。', title: '议题 H 共识报告', summary: '一句话摘要',
      generation: claimRes2.json().maintenanceGeneration, leaseToken: claimRes2.json().leaseToken } });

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

test('关联报告下架后议题显示已下架，重新上架恢复已上架；无报告与草稿保持待上架', async () => {
  const { app, db, sent } = await makeApp();
  const { cookie, csrf } = await adminCookie(app);
  const adminCookies = { rs_sess: cookie };

  const finishTopic = async (title, email) => {
    const { pid, grant } = await submitVerified(app, sent, { title, email });
    const id = db.get('SELECT id FROM topics WHERE public_id = :pid', { pid }).id;
    let r = await post(app, `/admin/topics/${id}/approve`, { _csrf: csrf }, adminCookies);
    assert.equal(r.statusCode, 303);
    const claim = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
    assert.equal(claim.statusCode, 200);
    const claimed = claim.json();
    assert.equal(claimed.topic.id, id);
    r = await app.inject({
      method: 'POST', url: `/internal/worker/topics/${id}/complete`, headers: worker,
      payload: {
        markdown: `# ${title} 报告\n\n> 版本：v1.0 | 更新日期：2026-12-20\n\n## 结论\n\n${title} 正文。`,
        title: `${title} 报告`, summary: '一句话摘要',
        generation: claimed.maintenanceGeneration, leaseToken: claimed.leaseToken,
      },
    });
    assert.equal(r.statusCode, 200);
    return { pid, grant, id };
  };

  const a = await finishTopic('议题甲已发布', 'topic-a239@example.com');
  let r = await post(app, `/admin/topics/${a.id}/publish`, { _csrf: csrf }, adminCookies);
  assert.equal(r.statusCode, 303);
  let draftId = r.headers.location.split('/').pop();
  r = await post(app, `/admin/drafts/${draftId}/commit`, {
    _csrf: csrf, title: '议题甲报告', category: 'discussion', target: 'new', slug: 'issue-239-published',
    visibility: 'public', publish: '1', summary: '摘要', tags: '',
  }, adminCookies);
  assert.equal(r.statusCode, 303);
  const report = db.get("SELECT id, status FROM reports WHERE slug = 'issue-239-published'");
  assert.equal(report.status, 'published');

  const b = await finishTopic('议题乙无报告', 'topic-b239@example.com');
  const c = await finishTopic('议题丙草稿', 'topic-c239@example.com');
  r = await post(app, `/admin/topics/${c.id}/publish`, { _csrf: csrf }, adminCookies);
  assert.equal(r.statusCode, 303);
  draftId = r.headers.location.split('/').pop();
  r = await post(app, `/admin/drafts/${draftId}/commit`, {
    _csrf: csrf, title: '议题丙报告', category: 'discussion', target: 'new', slug: 'issue-239-draft',
    visibility: 'public', summary: '摘要', tags: '',
  }, adminCookies);
  assert.equal(r.statusCode, 303);
  assert.equal(db.get("SELECT status FROM reports WHERE slug = 'issue-239-draft'").status, 'draft');

  const frontList = async () => (await app.inject({ url: '/topics' })).body;
  const frontDetail = async (topic) => (await app.inject({
    url: `/topics/${topic.pid}`, cookies: { [topic.grant.name]: topic.grant.value },
  })).body;
  const adminList = async () => (await app.inject({ url: '/admin/topics', cookies: adminCookies })).body;
  const adminDetail = async (id) => (await app.inject({ url: `/admin/topics/${id}`, cookies: adminCookies })).body;
  const itemOf = (body, title) => {
    const at = body.indexOf(`<h3>${title}</h3>`);
    assert.ok(at >= 0, `前台列表应包含 ${title}`);
    return body.slice(body.lastIndexOf('<li class="topic-item">', at), body.indexOf('</li>', at));
  };
  const adminRowOf = (body, id, title) => {
    const at = body.indexOf(`<a href="/admin/topics/${id}">${title}</a>`);
    assert.ok(at >= 0, `后台列表应包含 ${title}`);
    return body.slice(body.lastIndexOf('<tr>', at), body.indexOf('</tr>', at));
  };

  // 已上架：前后台均显示“已上架”，前台列表与详情提供阅读入口
  let list = await frontList();
  let item = itemOf(list, '议题甲已发布');
  assert.match(item, /<span class="topic-status st-published">已上架<\/span>/);
  assert.ok(!item.includes('已完成，待上架') && !item.includes('已下架'));
  assert.match(item, /href="\/r\/issue-239-published"/);
  let detail = await frontDetail(a);
  assert.match(detail, /<span class="topic-status st-published">已上架<\/span>/);
  assert.match(detail, /<h2>报告已上架<\/h2>/);
  assert.match(detail, /href="\/r\/issue-239-published"/);
  assert.ok(!detail.includes('报告尚未上架') && !detail.includes('报告已下架'));
  let adminListBody = await adminList();
  let row = adminRowOf(adminListBody, a.id, '议题甲已发布');
  assert.match(row, /<span class="badge ok">已上架<\/span>/);
  assert.ok(!row.includes('已完成，待上架') && !row.includes('已下架'));
  let adminDetailBody = await adminDetail(a.id);
  assert.match(adminDetailBody, /<span class="badge ok">已上架<\/span>/);
  assert.match(adminDetailBody, /已关联报告[\s\S]*已上架，/);
  assert.match(adminDetailBody, /href="\/r\/issue-239-published"/);

  // 下架：前后台列表与详情统一显示“已下架”，不再显示待上架或后台“尚未上架”
  r = await post(app, `/admin/reports/${report.id}/status`, { _csrf: csrf, status: 'unpublished' }, adminCookies);
  assert.equal(r.statusCode, 303);
  list = await frontList();
  item = itemOf(list, '议题甲已发布');
  assert.match(item, /<span class="topic-status st-unpublished">已下架<\/span>/);
  assert.ok(!item.includes('已完成，待上架') && !item.includes('/r/issue-239-published'));
  detail = await frontDetail(a);
  assert.match(detail, /<span class="topic-status st-unpublished">已下架<\/span>/);
  assert.ok(!detail.includes('已完成，待上架') && !detail.includes('报告尚未上架'));
  assert.match(detail, /报告已下架，以下内容仅对提交人可见/);
  assert.ok(!detail.includes('<h2>报告已上架</h2>') && !detail.includes('/r/issue-239-published'));
  adminListBody = await adminList();
  row = adminRowOf(adminListBody, a.id, '议题甲已发布');
  assert.match(row, /<span class="badge warn">已下架<\/span>/);
  assert.ok(!row.includes('已完成，待上架'));
  adminDetailBody = await adminDetail(a.id);
  assert.match(adminDetailBody, /<span class="badge warn">已下架<\/span>/);
  assert.ok(!adminDetailBody.includes('已完成，待上架') && !adminDetailBody.includes('尚未上架'));
  assert.match(adminDetailBody, /已关联报告[\s\S]*已下架。/);
  assert.match(adminDetailBody, new RegExp(`action="/admin/topics/${a.id}/publish"`));
  assert.match(adminDetailBody, />上架报告<\/button>/);

  // 无关联报告与待上架草稿：前后台仍显示“已完成，待上架”
  for (const [topic, title] of [[b, '议题乙无报告'], [c, '议题丙草稿']]) {
    item = itemOf(list, title);
    assert.match(item, /<span class="topic-status st-completed">已完成，待上架<\/span>/);
    assert.ok(!item.includes('st-unpublished') && !item.includes('st-published'));
    detail = await frontDetail(topic);
    assert.match(detail, /<span class="topic-status st-completed">已完成，待上架<\/span>/);
    assert.match(detail, /报告尚未上架，以下内容仅对提交人可见/);
    row = adminRowOf(adminListBody, topic.id, title);
    assert.match(row, /<span class="badge ok">已完成，待上架<\/span>/);
    assert.ok(!row.includes('已下架') && !row.includes('>已上架<'));
  }
  adminDetailBody = await adminDetail(b.id);
  assert.match(adminDetailBody, /<span class="badge ok">已完成，待上架<\/span>/);
  assert.ok(!adminDetailBody.includes('已关联报告'));
  adminDetailBody = await adminDetail(c.id);
  assert.match(adminDetailBody, /<span class="badge ok">已完成，待上架<\/span>/);
  assert.match(adminDetailBody, /已关联报告[\s\S]*尚未上架。/);

  // 通过现有“上架报告”入口重新上架：前后台恢复“已上架”与报告入口
  r = await post(app, `/admin/topics/${a.id}/publish`, { _csrf: csrf }, adminCookies);
  assert.equal(r.statusCode, 303);
  assert.equal(db.get('SELECT status FROM reports WHERE id = :id', { id: report.id }).status, 'published');
  item = itemOf(await frontList(), '议题甲已发布');
  assert.match(item, /<span class="topic-status st-published">已上架<\/span>/);
  assert.match(item, /href="\/r\/issue-239-published"/);
  assert.ok(!item.includes('已下架') && !item.includes('已完成，待上架'));
  detail = await frontDetail(a);
  assert.match(detail, /<span class="topic-status st-published">已上架<\/span>/);
  assert.match(detail, /<h2>报告已上架<\/h2>/);
  assert.ok(!detail.includes('报告尚未上架') && !detail.includes('报告已下架'));
  row = adminRowOf(await adminList(), a.id, '议题甲已发布');
  assert.match(row, /<span class="badge ok">已上架<\/span>/);
  assert.ok(!row.includes('已下架') && !row.includes('已完成，待上架'));
  adminDetailBody = await adminDetail(a.id);
  assert.match(adminDetailBody, /<span class="badge ok">已上架<\/span>/);
  assert.match(adminDetailBody, /已关联报告[\s\S]*已上架，/);
  assert.ok(!adminDetailBody.includes('尚未上架') && !adminDetailBody.includes('已下架'));
});

test('研讨议题待审稿丢弃后显示已废弃，重新送审恢复待上架并继续上架/下架', async () => {
  const { app, db, sent } = await makeApp();
  const { pid, grant } = await submitVerified(app, sent, { title: '待审稿废弃研讨', email: 'discard-topic@example.com' });
  const id = topicRow(db, pid).id;
  const { cookie, csrf } = await adminCookie(app);
  const admin = { rs_sess: cookie };
  const mine = { [grant.name]: grant.value };
  let r = await post(app, `/admin/topics/${id}/approve`, { _csrf: csrf }, admin);
  assert.equal(r.statusCode, 303);
  const claim = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  assert.equal(claim.statusCode, 200);
  assert.equal(claim.json().topic.id, id);
  const completed = await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/complete`, headers: worker, payload: {
    markdown: '# 讨论终稿\n\n> 版本：v1.0 | 更新日期：2026-12-22\n\n## 结论\n\n讨论正文。', title: '讨论终稿', summary: '摘要',
    generation: claim.json().maintenanceGeneration, leaseToken: claim.json().leaseToken,
  } });
  assert.equal(completed.statusCode, 200, completed.body);
  r = await post(app, `/admin/topics/${id}/publish`, { _csrf: csrf }, admin);
  assert.equal(r.statusCode, 303);
  const draftId = r.headers.location.split('/').pop();
  assert.equal(topicRow(db, pid).draft_discarded_at, null);
  await new Promise((ok) => setImmediate(ok));

  // 管理员丢弃待审稿：同一事务写入废弃标记并保留 draft.discard 审计，不发通知邮件
  const sentBefore = sent.length;
  r = await post(app, `/admin/drafts/${draftId}/discard`, { _csrf: csrf }, admin);
  assert.equal(r.statusCode, 303);
  await new Promise((ok) => setImmediate(ok));
  assert.equal(sent.length, sentBefore, '丢弃待审稿不发送通知邮件');
  assert.equal(db.get('SELECT 1 AS x FROM drafts WHERE id = :id', { id: draftId }), undefined);
  const t = topicRow(db, pid);
  assert.ok(t.draft_discarded_at, '丢弃关联待审稿后写入 draft_discarded_at');
  assert.equal(t.status, 'completed');
  assert.equal(t.report_id, null);
  assert.equal(t.public_visible, 1, '已废弃不改变前台显示开关');
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'draft.discard' AND actor = 'admin'"));
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'draft.discard'").n, 1);

  const frontList = async () => (await app.inject({ url: '/topics' })).body;
  const frontOwner = async () => (await app.inject({ url: `/topics/${pid}`, cookies: mine })).body;
  const adminList = async () => (await app.inject({ url: '/admin/topics', cookies: admin })).body;
  const adminDetail = async () => (await app.inject({ url: `/admin/topics/${id}`, cookies: admin })).body;
  const itemOf = (body) => {
    const at = body.indexOf('<h3>待审稿废弃研讨</h3>');
    assert.ok(at >= 0, '前台列表应包含议题');
    return body.slice(body.lastIndexOf('<li class="topic-item">', at), body.indexOf('</li>', at));
  };
  const adminRowOf = (body) => {
    const at = body.indexOf(`<a href="/admin/topics/${id}">待审稿废弃研讨</a>`);
    assert.ok(at >= 0, '后台列表应包含议题');
    return body.slice(body.lastIndexOf('<tr>', at), body.indexOf('</tr>', at));
  };

  // 前台列表/详情、匿名概要、后台列表/详情统一为“已废弃”
  let item = itemOf(await frontList());
  assert.match(item, /<span class="topic-status st-discarded">已废弃<\/span>/);
  assert.ok(!item.includes('已完成，待上架') && !item.includes('st-completed'));
  let detail = await frontOwner();
  assert.match(detail, /<span class="topic-status st-discarded">已废弃<\/span>/);
  assert.ok(!detail.includes('已完成，待上架'));
  assert.match(detail, /待审稿已废弃，当前未上架，以下内容仅对提交人可见。/);
  assert.ok(!detail.includes('上架前管理员会按脱敏规则审核'));
  let anon = await app.inject({ url: `/topics/${pid}` });
  assert.equal(anon.statusCode, 200);
  assert.match(anon.body, /<span class="topic-status st-discarded">已废弃<\/span>/);
  assert.ok(!anon.body.includes('已完成，待上架'));
  const wrongCode = await post(app, `/topics/${pid}/access`, { code: 'AAAA-AAAA' });
  assert.equal(wrongCode.statusCode, 401);
  assert.match(wrongCode.body, /<span class="topic-status st-discarded">已废弃<\/span>/);
  assert.ok(!wrongCode.body.includes('已完成，待上架'));
  let adminRow = adminRowOf(await adminList());
  assert.match(adminRow, /<span class="badge off">已废弃<\/span>/);
  assert.ok(!adminRow.includes('已完成，待上架'));
  let adminBody = await adminDetail();
  assert.match(adminBody, /<span class="badge off">已废弃<\/span>/);
  assert.ok(!adminBody.includes('已完成，待上架') && !adminBody.includes('讨论终稿在待审核中'));
  assert.match(adminBody, new RegExp(`action="/admin/topics/${id}/publish"`));
  assert.match(adminBody, />重新送审<\/button>/);

  // 仍按“前台显示”开关控制公开；隐藏后通用提示，恢复后重新显示已废弃
  r = await post(app, `/admin/topics/${id}/visibility`, { _csrf: csrf }, admin);
  assert.equal(r.statusCode, 303);
  assert.equal(topicRow(db, pid).public_visible, 0);
  assert.ok(!(await frontList()).includes('待审稿废弃研讨'));
  anon = await app.inject({ url: `/topics/${pid}` });
  assert.match(anon.body, /该议题未公开展示/);
  assert.ok(!anon.body.includes('已废弃') && !anon.body.includes('待审稿废弃研讨'));
  r = await post(app, `/admin/topics/${id}/visibility`, { _csrf: csrf, visible: '1' }, admin);
  assert.equal(r.statusCode, 303);
  assert.match(itemOf(await frontList()), /<span class="topic-status st-discarded">已废弃<\/span>/);

  // 重新送审：从 result_md 重建待审稿并清除废弃标记，重复点击复用同一草稿
  r = await post(app, `/admin/topics/${id}/publish`, { _csrf: csrf }, admin);
  assert.equal(r.statusCode, 303);
  assert.match(r.headers.location, /^\/admin\/drafts\//);
  const newDraftId = r.headers.location.split('/').pop();
  assert.notEqual(newDraftId, draftId);
  assert.equal(topicRow(db, pid).draft_discarded_at, null);
  assert.ok(db.get('SELECT 1 AS x FROM drafts WHERE id = :id', { id: newDraftId }));
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'topic.publish' AND detail LIKE '%\"draft\":%'"));
  r = await post(app, `/admin/topics/${id}/publish`, { _csrf: csrf }, admin);
  assert.equal(r.statusCode, 303);
  assert.equal(r.headers.location, `/admin/drafts/${newDraftId}`);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 1);
  assert.match(itemOf(await frontList()), /<span class="topic-status st-completed">已完成，待上架<\/span>/);
  assert.match(await frontOwner(), /<span class="topic-status st-completed">已完成，待上架<\/span>/);
  const restoredAdmin = await adminDetail();
  assert.match(restoredAdmin, /<span class="badge ok">已完成，待上架<\/span>/);
  assert.match(restoredAdmin, />继续审核终稿<\/button>/);

  // 再次丢弃重新回到已废弃，再送审恢复
  r = await post(app, `/admin/drafts/${newDraftId}/discard`, { _csrf: csrf }, admin);
  assert.equal(r.statusCode, 303);
  assert.ok(topicRow(db, pid).draft_discarded_at);
  assert.match(itemOf(await frontList()), /<span class="topic-status st-discarded">已废弃<\/span>/);
  r = await post(app, `/admin/topics/${id}/publish`, { _csrf: csrf }, admin);
  assert.equal(r.statusCode, 303);
  const finalDraftId = r.headers.location.split('/').pop();
  assert.equal(topicRow(db, pid).draft_discarded_at, null);

  // 提交草稿关联报告时必须清除遗留废弃标记，并写回 report_id / report_version_id
  db.run('UPDATE topics SET draft_discarded_at = :t WHERE id = :id', { t: new Date().toISOString(), id });
  r = await post(app, `/admin/drafts/${finalDraftId}/commit`, {
    _csrf: csrf, title: '讨论终稿', category: 'discussion', target: 'new', slug: 'discard-topic-report',
    visibility: 'public', publish: '1', summary: '摘要', tags: '',
  }, admin);
  assert.equal(r.statusCode, 303);
  const linked = topicRow(db, pid);
  assert.ok(linked.report_id && linked.report_version_id);
  assert.equal(linked.draft_discarded_at, null, '提交草稿关联报告时清除废弃标记');
  const report = db.get("SELECT * FROM reports WHERE slug = 'discard-topic-report'");
  assert.equal(report.status, 'published');
  assert.match(itemOf(await frontList()), /<span class="topic-status st-published">已上架<\/span>/);

  // 已关联报告优先级高于废弃标记：published > unpublished > draft：「已完成，待上架」
  db.run('UPDATE topics SET draft_discarded_at = :t WHERE id = :id', { t: new Date().toISOString(), id });
  assert.match(itemOf(await frontList()), /<span class="topic-status st-published">已上架<\/span>/);
  r = await post(app, `/admin/reports/${report.id}/status`, { _csrf: csrf, status: 'unpublished' }, admin);
  assert.equal(r.statusCode, 303);
  assert.match(itemOf(await frontList()), /<span class="topic-status st-unpublished">已下架<\/span>/);
  assert.match(await adminDetail(), /<span class="badge warn">已下架<\/span>/);
  db.run('UPDATE reports SET status = :s WHERE id = :id', { s: 'draft', id: report.id });
  item = itemOf(await frontList());
  assert.match(item, /<span class="topic-status st-completed">已完成，待上架<\/span>/);
  assert.ok(!item.includes('已废弃') && !item.includes('st-discarded'));
});

test('丢弃草稿议题联动边界：无关联、report_review、身份不匹配/复用、有报告、非完成态、损坏 meta 与剩余草稿', async () => {
  const { app, db } = await makeApp();
  const { cookie, csrf } = await adminCookie(app);
  const admin = { rs_sess: cookie };
  const discard = async (draftId) => {
    const r = await post(app, `/admin/drafts/${draftId}/discard`, { _csrf: csrf }, admin);
    assert.equal(r.statusCode, 303, r.body);
  };
  const makeTopic = (title, email, { completed = true } = {}) => {
    const created = app.topics.create({ title, body: '说明', email });
    app.topics.verifyByCode(created.topic.public_id, created.verifyCode);
    if (completed) {
      db.run("UPDATE topics SET status = 'completed', result_md = '# 终稿', finished_at = '2026-12-22T00:00:00.000Z' WHERE id = :id", { id: created.topic.id });
    }
    return created.topic;
  };
  const marker = (id) => db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id });
  const newDraft = (tag, overrides = {}) => app.store.createDraft({
    sourceName: `${tag}.md`, raw: `# ${tag}\n\n内容`, origin: 'topic', actor: 'admin', overrides: { target: 'new', ...overrides },
  });

  // 无关联议题的普通上传、API 与 MCP 草稿：删除留痕但不写任何议题
  const plainTopic = makeTopic('未被关联的议题', 'plain-topic@example.com');
  const webDraft = app.store.createDraft({ sourceName: 'plain.md', raw: '# plain\n\n内容', origin: 'web', actor: 'admin' });
  const apiDraft = app.store.createDraft({ sourceName: 'api.md', raw: '# api\n\n内容', origin: 'api', actor: 'token' });
  const mcpDraft = app.store.createDraft({
    sourceName: 'mcp.md', raw: '# mcp\n\n内容', origin: 'mcp', actor: 'mcp-client',
    mcp: { clientId: 'mcp-client', reason: 'manual-only' },
  });
  await discard(webDraft.id);
  await discard(apiDraft.id);
  await discard(mcpDraft.id);
  assert.equal(marker(plainTopic.id).draft_discarded_at, null);
  assert.equal(app.store.reportMcpDraftOutcome(mcpDraft.id).state, 'discarded', 'MCP 丢弃终态保持可用');
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'draft.discard' AND target = 'plain.md'"));

  // report_review 草稿丢弃不标记其审议议题（真实再审议流程）
  const seedReportDraft = app.store.createDraft({ sourceName: 'seed.md', raw: '# 原报告\n\n> 版本：v1.0\n\n正文。', origin: 'web', actor: 'admin', overrides: { target: 'new', category: 'external' } });
  const seedReport = app.store.commitDraft(seedReportDraft.id, { publish: true }, 'admin').report;
  const review = app.topics.createReportReview({ reportId: seedReport.id, versionId: seedReport.current_version_id, reportBodyMaxWords: 1000 }, 'admin');
  db.run("UPDATE topics SET status = 'completed', result_md = '# 审议终稿' WHERE id = :id", { id: review.id });
  const reviewDraft = newDraft('review-draft', { target: seedReport.id, reportReview: true, topicId: review.id, topicPublicId: review.public_id });
  await discard(reviewDraft.id);
  assert.equal(marker(review.id).draft_discarded_at, null, 'report_review 议题不写废弃标记');
  // 即使伪造 reportReview 标记指向普通已完成议题，也不误写
  const spoofReviewDraft = newDraft('review-spoof', { topicId: plainTopic.id, topicPublicId: plainTopic.public_id, reportReview: true });
  await discard(spoofReviewDraft.id);
  assert.equal(marker(plainTopic.id).draft_discarded_at, null);

  // topicPublicId 不匹配：不误写
  const wrongPidTopic = makeTopic('公开标识不匹配', 'wrong-pid@example.com');
  const wrongPidDraft = newDraft('wrong-pid', { topicId: wrongPidTopic.id, topicPublicId: 'other-public-id', topicKind: 'discussion' });
  await discard(wrongPidDraft.id);
  assert.equal(marker(wrongPidTopic.id).draft_discarded_at, null);

  // 旧议题已删除且整数 ID 被新议题复用：旧草稿丢弃不误写新议题
  const reusedOld = makeTopic('将被删除的旧议题', 'reuse-old@example.com');
  const oldDraft = newDraft('reuse-draft', { topicId: reusedOld.id, topicPublicId: reusedOld.public_id, topicKind: 'discussion' });
  app.topics.remove(reusedOld.id, 'admin');
  const reusedNew = makeTopic('复用编号的新议题', 'reuse-new@example.com');
  assert.equal(reusedNew.id, reusedOld.id, '新议题复用旧整数编号');
  await discard(oldDraft.id);
  assert.equal(marker(reusedNew.id).draft_discarded_at, null);

  // 已关联报告的议题不标记
  const linkedTopic = makeTopic('已关联报告议题', 'linked-topic@example.com');
  db.run('UPDATE topics SET report_id = :rid WHERE id = :id', { rid: seedReport.id, id: linkedTopic.id });
  const linkedDraft = newDraft('linked-draft', { topicId: linkedTopic.id, topicPublicId: linkedTopic.public_id, topicKind: 'discussion' });
  await discard(linkedDraft.id);
  assert.equal(marker(linkedTopic.id).draft_discarded_at, null);
  // 关联报告删除后外键置空 report_id，但议题不应被误标为已废弃
  app.store.deleteReport(seedReport.id, 'admin');
  const afterDelete = db.get('SELECT report_id, draft_discarded_at FROM topics WHERE id = :id', { id: linkedTopic.id });
  assert.equal(afterDelete.report_id, null);
  assert.equal(afterDelete.draft_discarded_at, null);

  // 非 completed 状态不标记
  const pendingTopic = makeTopic('待审批不标记', 'pending-topic@example.com', { completed: false });
  const pendingDraft = newDraft('pending-draft', { topicId: pendingTopic.id, topicPublicId: pendingTopic.public_id, topicKind: 'discussion' });
  await discard(pendingDraft.id);
  assert.equal(marker(pendingTopic.id).draft_discarded_at, null);

  // 非法 topicKind 不标记
  const badKindTopic = makeTopic('非法类型不标记', 'bad-kind@example.com');
  const badKindDraft = newDraft('bad-kind-draft', { topicId: badKindTopic.id, topicPublicId: badKindTopic.public_id, topicKind: 'report_review' });
  await discard(badKindDraft.id);
  assert.equal(marker(badKindTopic.id).draft_discarded_at, null);

  // 同一议题存在多份关联草稿：丢弃其中一份不标记，全部丢弃后才标记
  const multiTopic = makeTopic('多草稿议题', 'multi-topic@example.com');
  const firstDraft = newDraft('multi-1', { topicId: multiTopic.id, topicPublicId: multiTopic.public_id, topicKind: 'discussion' });
  const secondDraft = newDraft('multi-2', { topicId: multiTopic.id, topicPublicId: multiTopic.public_id, topicKind: 'discussion' });
  await discard(firstDraft.id);
  assert.equal(marker(multiTopic.id).draft_discarded_at, null, '仍有剩余关联草稿时不标记已废弃');
  await discard(secondDraft.id);
  assert.ok(marker(multiTopic.id).draft_discarded_at, '全部关联草稿丢弃后标记已废弃');

  // 损坏的草稿 meta JSON：删除与审计正常，不误写议题
  const corruptTopic = makeTopic('损坏元数据议题', 'corrupt-meta@example.com');
  db.run(`INSERT INTO drafts(id, source_name, raw, meta, target_report_id, origin, created_at, updated_at, created_by)
    VALUES('corrupt-draft', 'corrupt.md', '# bad', '{broken-json', NULL, 'topic', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z', 'admin')`);
  await discard('corrupt-draft');
  assert.equal(db.get("SELECT 1 AS x FROM drafts WHERE id = 'corrupt-draft'"), undefined);
  assert.equal(marker(corruptTopic.id).draft_discarded_at, null);
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'draft.discard' AND target = 'corrupt.md'"));

  // 重复丢弃同一 ID 静默返回，不重复写审计
  const beforeAudit = db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'draft.discard'").n;
  await discard('corrupt-draft');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'draft.discard'").n, beforeAudit);
});

test('purgeExpiredDrafts 定时清理过期草稿不写入议题废弃标记', async () => {
  const { app, db } = await makeApp();
  const created = app.topics.create({ title: '过期草稿关联议题', body: '说明', email: 'expire-draft@example.com' });
  app.topics.verifyByCode(created.topic.public_id, created.verifyCode);
  db.run("UPDATE topics SET status = 'completed', result_md = '# 终稿' WHERE id = :id", { id: created.topic.id });
  const draft = app.store.createDraft({
    sourceName: 'expired.md', raw: '# expired\n\n内容', origin: 'topic', actor: 'admin',
    overrides: { target: 'new', topicId: created.topic.id, topicPublicId: created.topic.public_id, topicKind: 'discussion' },
  });
  db.run("UPDATE drafts SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = :id", { id: draft.id });
  assert.equal(app.store.purgeExpiredDrafts(14), 1);
  assert.equal(db.get('SELECT 1 AS x FROM drafts WHERE id = :id', { id: draft.id }), undefined);
  assert.equal(db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id: created.topic.id }).draft_discarded_at, null);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'draft.discard'").n, 0);
});

test('丢弃与建稿事务中途失败时草稿、议题标记与审计一并回滚', async () => {
  const { app, db } = await makeApp();
  const seedTopic = (title, email) => {
    const created = app.topics.create({ title, body: '说明', email });
    app.topics.verifyByCode(created.topic.public_id, created.verifyCode);
    db.run("UPDATE topics SET status = 'completed', result_md = '# 终稿' WHERE id = :id", { id: created.topic.id });
    return created.topic;
  };
  const discardTopic = seedTopic('丢弃回滚议题', 'rollback-discard@example.com');
  const discardDraft = app.store.createDraft({
    sourceName: 'rollback-discard.md', raw: '# 内容\n\n正文', origin: 'topic', actor: 'admin',
    overrides: { target: 'new', topicId: discardTopic.id, topicPublicId: discardTopic.public_id, topicKind: 'discussion' },
  });
  db.exec(`CREATE TRIGGER fail_draft_audit BEFORE INSERT ON audit
    WHEN NEW.action IN ('draft.discard', 'draft.create')
    BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END;`);
  try {
    assert.throws(() => app.store.deleteDraft(discardDraft.id, 'admin'), /forced audit failure/);
    assert.ok(db.get('SELECT 1 AS x FROM drafts WHERE id = :id', { id: discardDraft.id }), '审计失败时草稿删除回滚');
    assert.equal(db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id: discardTopic.id }).draft_discarded_at, null);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'draft.discard'").n, 0);
  } finally {
    db.exec('DROP TRIGGER fail_draft_audit');
  }
  app.store.deleteDraft(discardDraft.id, 'admin');
  assert.equal(db.get('SELECT 1 AS x FROM drafts WHERE id = :id', { id: discardDraft.id }), undefined);
  assert.ok(db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id: discardTopic.id }).draft_discarded_at);

  const createTopicRow = seedTopic('建稿回滚议题', 'rollback-create@example.com');
  const preset = '2026-12-11T12:25:39.000Z';
  db.run('UPDATE topics SET draft_discarded_at = :t WHERE id = :id', { t: preset, id: createTopicRow.id });
  db.exec(`CREATE TRIGGER fail_draft_create_audit BEFORE INSERT ON audit
    WHEN NEW.action = 'draft.create'
    BEGIN SELECT RAISE(ABORT, 'forced create audit failure'); END;`);
  const overrides = { target: 'new', category: 'discussion', topicId: createTopicRow.id, topicPublicId: createTopicRow.public_id, topicKind: 'discussion' };
  try {
    assert.throws(() => app.store.createDraft({ sourceName: 'rollback-create.md', raw: '# 新稿\n\n正文', origin: 'topic', actor: 'admin', overrides }), /forced create audit failure/);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM drafts WHERE source_name = 'rollback-create.md'").n, 0, '审计失败时新草稿一并回滚');
    assert.equal(db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id: createTopicRow.id }).draft_discarded_at, preset, '建稿失败时废弃标记保持不变');
  } finally {
    db.exec('DROP TRIGGER fail_draft_create_audit');
  }
  app.store.createDraft({ sourceName: 'rollback-create.md', raw: '# 新稿\n\n正文', origin: 'topic', actor: 'admin', overrides });
  assert.equal(db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id: createTopicRow.id }).draft_discarded_at, null);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM drafts WHERE source_name = 'rollback-create.md'").n, 1);
});

test('v30 迁移新增 draft_discarded_at 并保守回填历史翻译解读议题', () => {
  const path = join(tmp, 'migration-v30.sqlite');
  let db = openDb(path);
  undoV30(db);
  db.setMeta('schema_version', '29');
  const at = (day) => `2026-12-${String(day).padStart(2, '0')}T00:00:00.000Z`;
  db.run(`INSERT INTO reports(id, slug, source_key, title, status, created_at, updated_at)
    VALUES(101, 'v30-report-draft', 'k101', '草稿报告', 'draft', :t, :t)`, { t: at(1) });
  db.run(`INSERT INTO reports(id, slug, source_key, title, status, created_at, updated_at)
    VALUES(102, 'v30-report-published', 'k102', '已上架报告', 'published', :t, :t)`, { t: at(1) });
  db.run(`INSERT INTO reports(id, slug, source_key, title, status, created_at, updated_at)
    VALUES(103, 'v30-report-unpublished', 'k103', '已下架报告', 'unpublished', :t, :t)`, { t: at(1) });
  const insertTopic = (pid, opts = {}) => {
    db.run(`INSERT INTO topics(public_id, title, body, email, status, access_hash, kind, result_md, report_id, public_visible,
        finished_at, created_at, updated_at)
      VALUES(:pid, :title, '说明', 'legacy@example.com', :status, 'hash', :kind, :result_md, :report_id, 1, :finished_at, :created_at, :updated_at)`, {
      pid, title: `历史解读 ${pid}`, status: 'completed', kind: 'interpretation', report_id: null,
      result_md: '# 成稿\n\n正文', finished_at: at(11), updated_at: at(12), created_at: at(1), ...opts,
    });
    return db.get('SELECT * FROM topics WHERE public_id = :pid', { pid });
  };
  const addEvent = (topicId) => {
    db.run(`INSERT INTO topic_events(topic_id, at, kind, message, internal)
      VALUES(:id, :t, 'info', '翻译解读成稿已进入待审核（草稿 old，围栏配对：0 对，未配对 0）', 1)`, { id: topicId, t: at(12) });
  };
  const addDraft = (id, meta) => {
    db.run(`INSERT INTO drafts(id, source_name, raw, meta, target_report_id, origin, created_at, updated_at, created_by)
      VALUES(:id, :id, '# draft', :meta, NULL, 'topic', :t, :t, 'admin')`,
    { id, meta: typeof meta === 'string' ? meta : JSON.stringify(meta), t: at(12) });
  };

  const sample = insertTopic('_2PjPz-E-4vz', { title: '翻译解读样本', finished_at: '2026-12-11T12:25:39.000Z', updated_at: at(12) });
  addEvent(sample.id);
  const fallback = insertTopic('v30-fallback-finished', { finished_at: null, updated_at: '2026-12-09T08:00:00.000Z' });
  addEvent(fallback.id);
  const withDraft = insertTopic('v30-has-draft');
  addEvent(withDraft.id);
  addDraft('v30-draft-keep', { topicId: withDraft.id, topicPublicId: withDraft.public_id, topicKind: 'interpretation' });
  const wrongPid = insertTopic('v30-wrong-pid');
  addEvent(wrongPid.id);
  addDraft('v30-draft-other-pid', { topicId: wrongPid.id, topicPublicId: 'some-other-topic' });
  const linkedDraft = insertTopic('v30-linked-draft', { report_id: 101 });
  addEvent(linkedDraft.id);
  const linkedPublished = insertTopic('v30-linked-published', { report_id: 102 });
  addEvent(linkedPublished.id);
  const linkedUnpublished = insertTopic('v30-linked-unpublished', { report_id: 103 });
  addEvent(linkedUnpublished.id);
  const discussion = insertTopic('v30-discussion', { kind: 'discussion' });
  addEvent(discussion.id);
  insertTopic('v30-no-event');
  const nonCompleted = insertTopic('v30-not-completed', { status: 'discussing' });
  addEvent(nonCompleted.id);
  const noResult = insertTopic('v30-no-result', { result_md: null });
  addEvent(noResult.id);
  addDraft('v30-corrupt-meta', '{broken-json');

  db.close();
  db = openDb(path);
  try {
    assert.equal(db.getMeta('schema_version'), '33');
    const byPid = (pid) => db.get('SELECT * FROM topics WHERE public_id = :pid', { pid });
    assert.equal(byPid('_2PjPz-E-4vz').draft_discarded_at, '2026-12-11T12:25:39.000Z');
    assert.equal(byPid('v30-fallback-finished').draft_discarded_at, '2026-12-09T08:00:00.000Z');
    assert.equal(byPid('v30-wrong-pid').draft_discarded_at, at(11));
    for (const pid of ['v30-has-draft', 'v30-linked-draft', 'v30-linked-published', 'v30-linked-unpublished',
      'v30-discussion', 'v30-no-event', 'v30-not-completed', 'v30-no-result']) {
      assert.equal(byPid(pid).draft_discarded_at, null, `${pid} 不应被回填`);
    }
    const before = db.all('SELECT public_id, draft_discarded_at FROM topics ORDER BY id').map((row) => ({ ...row }));
    db.close();
    db = openDb(path);
    assert.equal(db.getMeta('schema_version'), '33');
    assert.deepEqual(db.all('SELECT public_id, draft_discarded_at FROM topics ORDER BY id').map((row) => ({ ...row })), before);
  } finally { db.close(); }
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

test('已校验议题不能通过空码、错误码或旧验证码重新获取授权', async () => {
  const { app } = await makeApp();
  const c = app.topics.create({ title: '授权回归', body: 'PROTECTED-MARKER', email: 'auth@example.com' });
  app.topics.verifyByCode(c.topic.public_id, c.verifyCode);
  for (const status of ['pending', 'queued', 'discussing', 'completed', 'failed', 'rejected', 'cancelled']) {
    app.store.db.run('UPDATE topics SET status = :status, result_md = :md WHERE id = :id', { status, md: '# UNPUBLISHED-MARKER', id: c.topic.id });
    for (const code of ['', 'not-a-code', c.verifyCode]) {
      const r = await app.inject({ method: 'POST', url: `/topics/${c.topic.public_id}/verify`, headers: form,
        remoteAddress: `198.51.100.${['pending', 'queued', 'discussing', 'completed', 'failed', 'rejected', 'cancelled'].indexOf(status) + 1}`,
        payload: new URLSearchParams({ code }).toString() });
      assert.equal(r.statusCode, 409, status);
      assert.ok(!r.cookies.some((cookie) => cookie.name === `rs_t${c.topic.id}`));
    }
  }
  const anon = await app.inject({ url: `/topics/${c.topic.public_id}` });
  assert.ok(!anon.body.includes('PROTECTED-MARKER') && !anon.body.includes('UNPUBLISHED-MARKER'));
});

test('找回邮件失败保留原访问码和授权；发送成功后才切换凭据', async () => {
  let fails = false;
  const sent = [];
  const { app } = await makeApp({ mailer: { send: async (m) => { if (fails) throw new Error('SMTP unavailable'); sent.push(m); } } });
  const { pid, access, grant } = await submitVerified(app, sent);
  const initialHash = app.topics.getByPublicId(pid).access_hash;
  fails = true;
  const failed = await post(app, `/topics/${pid}/recover`, {});
  assert.equal(failed.statusCode, 502);
  assert.equal(app.topics.getByPublicId(pid).access_hash, initialHash);
  assert.equal((await post(app, `/topics/${pid}/access`, { code: access })).statusCode, 303);
  assert.match((await app.inject({ url: `/topics/${pid}`, cookies: { [grant.name]: grant.value } })).body, /背景与问题说明/);
  fails = false;
  assert.equal((await post(app, `/topics/${pid}/recover`, {})).statusCode, 200);
  const fresh = fromMail(sent.at(-1), /访问码：([A-Z0-9-]+)/);
  assert.equal((await post(app, `/topics/${pid}/access`, { code: access })).statusCode, 401);
  assert.equal((await post(app, `/topics/${pid}/access`, { code: fresh })).statusCode, 303);
});

test('同一议题的并发找回请求不会发出互相覆盖的访问码', async () => {
  let sendDone, sendStarted;
  const started = new Promise((ok) => { sendStarted = ok; });
  // 单独构建带延迟发信的站点，以真实异步路由验证并发互斥
  const { app: delayed } = await makeApp({ mailer: { send: () => { sendStarted(); return new Promise((ok) => { sendDone = ok; }); } } });
  const d = delayed.topics.create({ title: '并发找回', body: '正文', email: 'recover@example.com' });
  delayed.topics.verifyByCode(d.topic.public_id, d.verifyCode);
  const first = post(delayed, `/topics/${d.topic.public_id}/recover`, {});
  await started;
  const second = await post(delayed, `/topics/${d.topic.public_id}/recover`, {});
  assert.equal(second.statusCode, 429);
  assert.ok(delayed.topics.checkAccess(delayed.topics.get(d.topic.id), d.accessCode));
  sendDone();
  assert.equal((await first).statusCode, 200);
});

test('找回邮件发送期间删除并复用 ID，不会更新新议题凭据', async () => {
  const { app } = await makeApp();
  const c = app.topics.create({ title: '旧议题', body: '正文', email: 'old@example.com' });
  app.topics.verifyByCode(c.topic.public_id, c.verifyCode);
  const pending = app.topics.prepareAccess(c.topic.public_id);
  app.topics.remove(c.topic.id, 'test');
  const fresh = app.topics.create({ title: '新议题', body: '正文', email: 'new@example.com' });
  assert.equal(fresh.topic.id, c.topic.id);
  assert.throws(() => app.topics.commitAccess(pending), /已变更或议题已删除/);
  assert.ok(app.topics.checkAccess(fresh.topic, fresh.accessCode));
});

test('通知邮件失败与议题删除竞态不会产生未处理拒绝', () => {
  const script = `
    import { openDb } from './src/db.js';
    import { buildApp } from './src/app.js';
    const db=openDb(':memory:'); let reject;
    const app=buildApp({ config:{sessionSecret:'test',workerToken:'wt',publicUrl:'https://reports.test'}, db,
      mailer:{send:()=>new Promise((_,bad)=>{reject=bad;})} });
    await app.ready();
    const c=app.topics.create({title:'t',body:'b',email:'a@example.com'});
    app.topics.verifyByCode(c.topic.public_id,c.verifyCode);app.topics.approve(c.topic.id,'test');
    await app.inject({method:'POST',url:'/internal/worker/claim',headers:{authorization:'Bearer wt'}});
    app.topics.cancel(c.topic.id,'test');app.topics.remove(c.topic.id,'test');
    reject(new Error('SMTP delayed failure'));
    await new Promise(ok=>setTimeout(ok,30));
    await app.close();db.close();
  `;
  const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 0, result.stderr);
});

test('HTTP 显式站点地址供内部领取与完成邮件使用', async () => {
  const { app, sent } = await makeApp({ extra: { publicUrl: 'http://reports.test' } });
  const { pid } = await submitVerified(app, sent);
  const t = app.topics.getByPublicId(pid);
  assert.equal(t.public_base_url, 'http://reports.test');
  app.topics.approve(t.id, 'test');
  const headers = { ...worker, host: '127.0.0.1:3080' };
  const claimRes3 = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers });
  await app.inject({ method: 'POST', url: `/internal/worker/topics/${t.id}/complete`, headers,
    payload: { markdown: '# 结果', generation: claimRes3.json().maintenanceGeneration, leaseToken: claimRes3.json().leaseToken } });
  await new Promise((ok) => setImmediate(ok));
  const notifications = sent.filter((m) => /开始讨论|讨论完成/.test(m.subject));
  assert.equal(notifications.length, 2);
  for (const m of notifications) {
    assert.ok(m.text.includes(`http://reports.test/topics/${pid}`));
    assert.ok(!m.text.includes('127.0.0.1:3080'));
  }
});

function dropReviewSchema(db) {
  // A historical v6/v7 fixture must not retain the later briefing schema.
  for (const name of ['rules_scan_insert','rules_scan_update','rules_scan_delete','whitelist_scan_insert','whitelist_scan_update','whitelist_scan_delete']) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  for (const name of ['briefing_oauth_codes','briefing_oauth_tokens','briefing_oauth_grants','briefing_oauth_clients','briefing_versions','briefings','briefing_tokens','briefing_feeds','briefing_channels']) db.exec(`DROP TABLE IF EXISTS ${name}`);
  db.exec("DELETE FROM meta WHERE key IN ('scan_config_revision','briefing_auto_publish_paused','briefing_auto_publish_revision','briefing_channels')");
  // v28 局部索引引用 kind/source_url_norm/source_item_key，必须先删索引再撤 kind 列；
  // v28 的列本身留给随后的 undoV17 → undoV28 统一撤销，避免重复 DROP COLUMN。
  db.exec('DROP INDEX IF EXISTS idx_topics_active_interpretation_url; DROP INDEX IF EXISTS idx_topics_active_interpretation_item;');
  db.exec('DROP INDEX IF EXISTS idx_topics_source_url_norm; DROP INDEX IF EXISTS idx_topics_source_item_key;');
  db.exec('DROP INDEX IF EXISTS idx_reports_source_url_norm');
  db.exec('DROP INDEX idx_topics_active_review; DROP INDEX idx_topics_source_report');
  for (const name of ['kind', 'source_report_id', 'source_version_id', 'source_snapshot']) db.exec(`ALTER TABLE topics DROP COLUMN ${name}`);
}

test('v6 数据库迁移保留历史议题和凭据，新增字段使用安全默认值', () => {
  const path = join(tmp, 'migration-v6.sqlite');
  let db = openDb(path);
  dropReviewSchema(db);
  db.exec('ALTER TABLE topics DROP COLUMN public_base_url');
  db.exec('ALTER TABLE topics DROP COLUMN verify_send_attempted_at');
  // 撤销 v14：报告与版本的更新历史隐藏字段
  db.exec('ALTER TABLE reports DROP COLUMN history_mode; ALTER TABLE reports DROP COLUMN history_hide; ALTER TABLE versions DROP COLUMN hidden_sections;');
  // 撤销 v15：议题修改重提字段与历次版本表
  db.exec('DROP TABLE topic_revisions; ALTER TABLE topics DROP COLUMN resubmit_allowed; ALTER TABLE topics DROP COLUMN resubmits;');
  undoV17(db);
  db.setMeta('schema_version', '6');
  db.run(`INSERT INTO topics(public_id,title,body,email,status,access_hash,created_at,updated_at)
    VALUES('legacy','历史议题','正文','legacy@example.com','pending','old-hash','2026-10-02','2026-10-02')`);
  db.close();
  db = openDb(path);
  try {
    assert.equal(db.getMeta('schema_version'), '33');
    const topic = db.get("SELECT * FROM topics WHERE public_id = 'legacy'");
    assert.equal(topic.title, '历史议题');
    assert.equal(topic.kind, 'discussion');
    assert.equal(topic.access_hash, 'old-hash');
    assert.equal(topic.public_base_url, '');
    assert.equal(topic.verify_send_attempted_at, null);
  } finally { db.close(); }
});

test('历史 HTTP 议题无可信站点地址时停止通知，仍允许完成讨论', async () => {
  const { app, sent } = await makeApp({ extra: { publicUrl: '' } });
  const c = app.topics.create({ title: '历史议题', body: '正文', email: 'legacy@example.com' });
  app.topics.verifyByCode(c.topic.public_id, c.verifyCode);
  app.topics.approve(c.topic.id, 'test');
  const headers = { ...worker, host: '127.0.0.1:3080' };
  const claimRes4 = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers });
  await app.inject({ method: 'POST', url: `/internal/worker/topics/${c.topic.id}/complete`, headers,
    payload: { markdown: '# 结果', generation: claimRes4.json().maintenanceGeneration, leaseToken: claimRes4.json().leaseToken } });
  await new Promise((ok) => setImmediate(ok));
  assert.equal(sent.length, 0);
  assert.equal(app.topics.get(c.topic.id).status, 'completed');
  const skipped = app.topics.events(c.topic.id, { includeInternal: true }).filter((e) => e.kind === 'mail');
  assert.equal(skipped.length, 2);
  assert.ok(skipped.every((e) => e.internal && e.message.includes('PUBLIC_URL')));
});

test('可信源地址只接受显式 HTTP/HTTPS 源地址', () => {
  assert.equal(trustedSiteOrigin('https://Reports.Test:443/'), 'https://reports.test');
  assert.equal(trustedSiteOrigin('http://[::1]:3000'), 'http://[::1]:3000');
  for (const bad of ['', undefined, 'reports.test', '//evil.example', 'javascript:alert(1)',
    'https://user:pass@reports.test', 'https://reports.test/path', 'https://reports.test/?x=1', 'https://reports.test/#x']) {
    assert.equal(trustedSiteOrigin(bad), '', String(bad));
  }
});

test('缺少或无效 PUBLIC_URL 时提交、重发、找回不发信、不改凭据', async () => {
  for (const publicUrl of ['', 'http://reports.test:99999', 'https://reports.test/path', 'https://user:pass@reports.test']) {
    const { app, sent, db } = await makeApp({ extra: { publicUrl } });
    const malicious = { ...form, host: 'evil.example' };
    assert.equal((await app.inject({ url: '/topics/new', headers: malicious })).statusCode, 503);
    const submission = await app.inject({ method: 'POST', url: '/topics', headers: malicious,
      payload: 'title=钓鱼&body=正文&email=victim%40thirdparty.example' });
    assert.equal(submission.statusCode, 503);
    assert.match(submission.body, /PUBLIC_URL/);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM topics').n, 0);
    const c = app.topics.create({ title: '历史议题', body: '正文', email: 'victim@thirdparty.example', publicBaseUrl: 'http://evil.example' });
    const before = app.topics.get(c.topic.id);
    assert.equal((await app.inject({ method: 'POST', url: `/topics/${c.topic.public_id}/resend`, headers: malicious })).statusCode, 503);
    assert.deepEqual(app.topics.get(c.topic.id), before);
    app.topics.verifyByCode(c.topic.public_id, c.verifyCode);
    const verified = app.topics.get(c.topic.id);
    assert.equal((await app.inject({ method: 'POST', url: `/topics/${c.topic.public_id}/recover`, headers: malicious })).statusCode, 503);
    assert.deepEqual(app.topics.get(c.topic.id), verified);
    assert.equal(sent.length, 0);
  }
});

test('无效 PUBLIC_URL 下同源校验和访问码仍可用，议题邮件操作继续返回 503', async () => {
  for (const publicUrl of ['http://reports.test:99999', 'https://reports.test/base']) {
    const { app, sent } = await makeApp({ extra: { publicUrl } });
    const c = app.topics.create({ title: '原议题', body: '正文', email: 'user@example.com' });
    const headers = { ...form, origin: 'http://reports.test' };
    const submit = (suffix, data = {}, extraHeaders = {}) => app.inject({ method: 'POST', url: `/topics/${c.topic.public_id}/${suffix}`,
      headers: { ...headers, ...extraHeaders }, payload: new URLSearchParams(data).toString() });
    assert.equal((await submit('resend')).statusCode, 503);
    assert.equal((await submit('verify', { code: c.verifyCode }, { origin: 'http://evil.example' })).statusCode, 403);
    assert.equal((await submit('verify', { code: c.verifyCode })).statusCode, 303);
    assert.equal((await submit('access', { code: c.accessCode })).statusCode, 303);
    assert.equal((await submit('access', { code: c.accessCode }, { origin: 'http://evil.example' })).statusCode, 403);
    assert.equal((await submit('recover')).statusCode, 503);
    assert.equal(sent.length, 0);
  }
});

test('全部议题邮件忽略伪造 Host、转发主机和历史污染地址', async () => {
  for (const publicUrl of ['http://reports.test', 'https://reports.test']) {
    const { app, sent, db } = await makeApp({ extra: { publicUrl } });
    const malicious = { ...form, host: 'evil.example', 'x-forwarded-host': 'evil.example' };
    const badPost = (url, data = {}, cookies) => app.inject({ method: 'POST', url, headers: malicious, cookies, payload: new URLSearchParams(data).toString() });
    const submitted = await badPost('/topics', { title: '可信链接', body: '正文', email: 'victim@thirdparty.example' });
    assert.equal(submitted.statusCode, 303);
    const pid = submitted.headers.location.split('/')[2];
    const t = app.topics.getByPublicId(pid);
    assert.equal(t.public_base_url, publicUrl);
    db.run("UPDATE topics SET public_base_url='http://evil.example', verify_send_attempted_at='2000-01-01' WHERE id=:id", { id: t.id });
    assert.equal((await badPost(`/topics/${pid}/resend`)).statusCode, 303);
    assert.equal((await badPost(`/topics/${pid}/verify`, { code: fromMail(sent.at(-1), /验证码：(\d{6})/) })).statusCode, 303);
    assert.equal((await badPost(`/topics/${pid}/recover`)).statusCode, 200);
    const { cookie, csrf } = await adminCookie(app);
    assert.equal((await badPost(`/admin/topics/${t.id}/approve`, { _csrf: csrf }, { rs_sess: cookie })).statusCode, 303);
    const claimRes5 = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: { ...worker, host: '127.0.0.1:3080' } });
    await app.inject({ method: 'POST', url: `/internal/worker/topics/${t.id}/complete`, headers: worker,
      payload: { markdown: '# 结果', generation: claimRes5.json().maintenanceGeneration, leaseToken: claimRes5.json().leaseToken } });
    const draft = await badPost(`/admin/topics/${t.id}/publish`, { _csrf: csrf }, { rs_sess: cookie });
    const draftId = draft.headers.location.split('/').pop();
    assert.equal((await badPost(`/admin/drafts/${draftId}/commit`, { _csrf: csrf, title: '可信链接报告', category: 'discussion',
      target: 'new', slug: 'trusted-links', visibility: 'public', publish: '1', summary: '', tags: '' }, { rs_sess: cookie })).statusCode, 303);
    await new Promise((ok) => setImmediate(ok));
    assert.equal(sent.length, 7, '首发、重发、找回、通过、开始、完成、上架');
    for (const message of sent) {
      assert.equal(message.to, 'victim@thirdparty.example');
      assert.ok(!message.text.includes('evil.example'));
      const links = message.text.match(/https?:\/\/[^\s]+/g) || [];
      assert.ok(links.length > 0);
      assert.ok(links.every((link) => new URL(link).origin === publicUrl), message.subject);
    }
    assert.equal((await app.inject({ method: 'POST', url: '/topics', headers: { ...malicious, origin: 'http://evil.example' }, payload: '' })).statusCode, 403);
  }
});

test('已校验、过期与次数耗尽不会占用其他议题的 IP 验证额度', async () => {
  const { app, db } = await makeApp();
  const verified = app.topics.create({ title: '已校验', body: '正文', email: 'verified@example.com' });
  app.topics.verifyByCode(verified.topic.public_id, verified.verifyCode);
  const expired = app.topics.create({ title: '已过期', body: '正文', email: 'expired@example.com' });
  db.run("UPDATE topics SET verify_expires_at='2000-01-01' WHERE id=:id", { id: expired.topic.id });
  const exhausted = app.topics.create({ title: '次数耗尽', body: '正文', email: 'exhausted@example.com' });
  db.run('UPDATE topics SET verify_attempts=5 WHERE id=:id', { id: exhausted.topic.id });
  for (let i = 0; i < 21; i++) {
    for (const [c, status] of [[verified, 409], [expired, 410], [exhausted, 429]]) {
      assert.equal((await post(app, `/topics/${c.topic.public_id}/verify`, { code: '' })).statusCode, status);
    }
  }
  const fresh = app.topics.create({ title: '新议题', body: '正文', email: 'fresh@example.com' });
  assert.equal((await post(app, `/topics/${fresh.topic.public_id}/verify`, { code: fresh.verifyCode })).statusCode, 303);
});

test('真正验证码不匹配仍计入共享 IP 的 20 次限额', async () => {
  const { app } = await makeApp();
  for (let i = 0; i < 4; i++) {
    const c = app.topics.create({ title: '猜码测试', body: '正文', email: `guess${i}@example.com` });
    for (let n = 0; n < 5; n++) assert.equal((await post(app, `/topics/${c.topic.public_id}/verify`, { code: 'invalid' })).statusCode, 400);
  }
  const c = app.topics.create({ title: '正确验证', body: '正文', email: 'good@example.com' });
  assert.equal((await post(app, `/topics/${c.topic.public_id}/verify`, { code: c.verifyCode })).statusCode, 429);
  assert.equal(app.topics.get(c.topic.id).status, 'unverified');
});

test('SMTP 重发失败保留全部原凭据和发送额度，成功后才切换', async () => {
  let fails = false;
  const sent = [];
  const { app, db } = await makeApp({ mailer: { send: async (m) => { if (fails) throw new Error('SMTP down'); sent.push(m); } } });
  const submitted = await post(app, '/topics', { title: '重发回归', body: '正文', email: 'resend@example.com' });
  const pid = submitted.headers.location.split('/')[2];
  db.run("UPDATE topics SET verify_send_attempted_at='2000-01-01'");
  const before = app.topics.getByPublicId(pid);
  fails = true;
  assert.equal((await post(app, `/topics/${pid}/resend`, {})).statusCode, 502);
  const after = app.topics.getByPublicId(pid);
  for (const key of ['access_hash', 'verify_code_hash', 'verify_token_hash', 'verify_expires_at', 'verify_attempts', 'verify_sends', 'verify_sent_at']) {
    assert.equal(after[key], before[key], key);
  }
  assert.equal((await post(app, `/topics/${pid}/resend`, {})).statusCode, 429, '发送失败仍须间隔 60 秒');
  fails = false;
  db.run("UPDATE topics SET verify_send_attempted_at='2000-01-01'");
  assert.equal((await post(app, `/topics/${pid}/resend`, {})).statusCode, 303);
  assert.equal(app.topics.getByPublicId(pid).verify_sends, 2, '失败不消耗成功发送额度');
  const oldToken = fromMail(sent[0], /confirm\/([\w-]+)/);
  assert.equal((await app.inject({ url: `/topics/confirm/${oldToken}` })).statusCode, 404);
  const newCode = fromMail(sent.at(-1), /验证码：(\d{6})/);
  assert.equal((await post(app, `/topics/${pid}/verify`, { code: newCode })).statusCode, 303);
  assert.equal((await post(app, `/topics/${pid}/access`, { code: fromMail(sent[0], /访问码：([A-Z0-9-]+)/) })).statusCode, 401);
  assert.equal((await post(app, `/topics/${pid}/access`, { code: fromMail(sent.at(-1), /访问码：([A-Z0-9-]+)/) })).statusCode, 303);
});

test('连续 SMTP 失败受独立限频约束，原验证链接仍可使用', async () => {
  const { app, db } = await makeApp({ mailer: { send: async () => { throw new Error('SMTP down'); } } });
  const c = app.topics.create({ title: '连续失败', body: '正文', email: 'failure@example.com' });
  for (let i = 0; i < 5; i++) {
    db.run("UPDATE topics SET verify_send_attempted_at='2000-01-01'");
    assert.equal((await post(app, `/topics/${c.topic.public_id}/resend`, {})).statusCode, 502);
    assert.equal(app.topics.get(c.topic.id).verify_sends, 1);
  }
  db.run("UPDATE topics SET verify_send_attempted_at='2000-01-01'");
  assert.equal((await post(app, `/topics/${c.topic.public_id}/resend`, {})).statusCode, 429, '每议题每小时最多 5 次尝试');
  assert.equal((await app.inject({ url: `/topics/confirm/${c.verifyToken}` })).statusCode, 303);
  assert.equal((await post(app, `/topics/${c.topic.public_id}/access`, { code: c.accessCode })).statusCode, 303);
});

test('重发期间并发请求被拒，旧链接校验成功后不被迟到发送覆盖', async () => {
  let started, done;
  const sending = new Promise((ok) => { started = ok; });
  const { app, db } = await makeApp({ mailer: { send: () => { started(); return new Promise((ok) => { done = ok; }); } } });
  const c = app.topics.create({ title: '重发竞态', body: '正文', email: 'race@example.com' });
  db.run("UPDATE topics SET verify_send_attempted_at='2000-01-01'");
  const first = post(app, `/topics/${c.topic.public_id}/resend`, {});
  await sending;
  assert.equal((await post(app, `/topics/${c.topic.public_id}/resend`, {})).statusCode, 429);
  assert.equal((await app.inject({ url: `/topics/confirm/${c.verifyToken}` })).statusCode, 303);
  const verified = app.topics.get(c.topic.id);
  done();
  const response = await first;
  assert.equal(response.statusCode, 409);
  assert.ok(!response.cookies.some((cookie) => cookie.name === 'rs_tnew'));
  assert.deepEqual(app.topics.get(c.topic.id), verified);
  assert.ok(app.topics.checkAccess(verified, c.accessCode));
});

test('重发期间删除并复用 ID，不会将新凭据写入另一议题', async () => {
  const { app, db } = await makeApp();
  const c = app.topics.create({ title: '旧议题', body: '正文', email: 'old-resend@example.com' });
  db.run("UPDATE topics SET verify_send_attempted_at='2000-01-01'");
  const pending = app.topics.prepareVerifyResend(c.topic.public_id);
  app.topics.remove(c.topic.id, 'test');
  const fresh = app.topics.create({ title: '新议题', body: '正文', email: 'fresh-resend@example.com' });
  assert.equal(fresh.topic.id, c.topic.id);
  assert.throws(() => app.topics.commitVerifyResend(pending), /已校验、删除或凭据已变更/);
  assert.deepEqual(app.topics.get(fresh.topic.id), fresh.topic);
});

test('v7 数据库迁移保留议题凭据和成功发送次数', () => {
  const path = join(tmp, 'migration-v7.sqlite');
  let db = openDb(path);
  dropReviewSchema(db);
  db.exec('ALTER TABLE topics DROP COLUMN verify_send_attempted_at');
  // 撤销 v14：报告与版本的更新历史隐藏字段
  db.exec('ALTER TABLE reports DROP COLUMN history_mode; ALTER TABLE reports DROP COLUMN history_hide; ALTER TABLE versions DROP COLUMN hidden_sections;');
  // 撤销 v15：议题修改重提字段与历次版本表
  db.exec('DROP TABLE topic_revisions; ALTER TABLE topics DROP COLUMN resubmit_allowed; ALTER TABLE topics DROP COLUMN resubmits;');
  undoV17(db);
  db.setMeta('schema_version', '7');
  db.run(`INSERT INTO topics(public_id,title,body,email,status,access_hash,verify_sends,verify_sent_at,created_at,updated_at)
    VALUES('v7','旧议题','正文','v7@example.com','unverified','old-hash',4,'2026-10-02','2026-10-02','2026-10-02')`);
  db.close();
  db = openDb(path);
  try {
    assert.equal(db.getMeta('schema_version'), '33');
    const t = db.get("SELECT * FROM topics WHERE public_id='v7'");
    assert.equal(t.access_hash, 'old-hash');
    assert.equal(t.verify_sends, 4);
    assert.equal(t.verify_sent_at, '2026-10-02');
    assert.equal(t.verify_send_attempted_at, null);
    // v25：旧议题报告类型保持 NULL；三值约束拒绝白名单外的显式值
    assert.equal(t.report_type, null);
    db.run("UPDATE topics SET report_type = 'strategy' WHERE public_id = 'v7'");
    assert.equal(db.get("SELECT report_type FROM topics WHERE public_id='v7'").report_type, 'strategy');
    assert.throws(() => db.run("UPDATE topics SET report_type = 'whitepaper' WHERE public_id = 'v7'"), /CHECK constraint failed/);
  } finally { db.close(); }
});

test('邮箱校验通过后通知管理员；通知失败不影响校验', async () => {
  for (const fail of [false, true]) {
    const pushed = [];
    const pusher = { send: async (m) => { if (fail) throw new Error('boom'); pushed.push(m); } };
    const db = openDb(':memory:');
    const sent = [];
    const app = buildApp({ config: { ...base }, db, mailer: { send: async (m) => { sent.push(m); } }, pusher });
    await app.ready();
    apps.push({ app, db });
    await app.inject({ method: 'POST', url: '/topics', headers: form, payload: 'title=%E6%B5%8B%E8%AF%95%E8%AE%AE%E9%A2%98%E6%A0%87%E9%A2%98&body=%E8%BF%99%E6%98%AF%E4%B8%80%E4%B8%AA%E8%B6%B3%E5%A4%9F%E9%95%BF%E7%9A%84%E8%AE%AE%E9%A2%98%E6%AD%A3%E6%96%87%E5%86%85%E5%AE%B9&email=a%40example.com' });
    const token = sent[0].text.match(/confirm\/([\w-]+)/)[1];
    const r = await app.inject({ url: `/topics/confirm/${token}`, headers: { host: 'reports.test' } });
    assert.equal(r.statusCode, 303);
    await new Promise((res) => setImmediate(res));
    assert.equal(pushed.length, fail ? 0 : 1);
    if (!fail) { assert.match(pushed[0].title, /待审批议题/); assert.equal(pushed[0].channel, 'cmcc'); }
  }
});

test('设置页保存通知方式：渠道、邮件接收邮箱校验，邮件通知经 SMTP 发送', async () => {
  const pushed = [];
  const db = openDb(':memory:');
  const sent = [];
  const app = buildApp({ config: { ...base }, db, mailer: { send: async (m) => { sent.push(m); } }, pusher: { send: async (m) => { pushed.push(m); } } });
  await app.ready();
  apps.push({ app, db });
  const { cookie, csrf } = await adminCookie(app);
  const post = (q) => app.inject({ method: 'POST', url: '/admin/settings/notify', headers: { ...form, origin: 'https://reports.test' }, cookies: { rs_sess: cookie }, payload: `_csrf=${csrf}&${q}` });
  const stored = () => JSON.parse(db.getMeta('admin_notify') || 'null');
  for (const bad of ['sms', 'constructor', 'toString', '__proto__']) {
    await post(`pushChannel=${bad}&pushEnabled=1`);
    assert.equal(stored(), null);
  }
  await post('pushChannel=wechat&mailEnabled=1&mailTo=bad');
  assert.equal(stored(), null);
  await post('pushChannel=wechat&mailEnabled=1');
  assert.equal(stored(), null);
  assert.equal((await post('pushChannel=wechat&pushEnabled=1&mailEnabled=1&mailTo=Admin%40Example.com')).statusCode, 303);
  assert.deepEqual(stored(), { push: { enabled: true, channel: 'wechat' }, mail: { enabled: true, to: 'admin@example.com' } });
  const page = await app.inject({ url: '/admin/settings', cookies: { rs_sess: cookie } });
  assert.match(page.body, /<option value="wechat" selected>/);
  assert.match(page.body, /value="admin@example.com"/);
  await app.inject({ method: 'POST', url: '/topics', headers: form, payload: 'title=%E6%B5%8B%E8%AF%95%E8%AE%AE%E9%A2%98%E6%A0%87%E9%A2%98&body=%E8%BF%99%E6%98%AF%E4%B8%80%E4%B8%AA%E8%B6%B3%E5%A4%9F%E9%95%BF%E7%9A%84%E8%AE%AE%E9%A2%98%E6%AD%A3%E6%96%87%E5%86%85%E5%AE%B9&email=a%40example.com' });
  await app.inject({ url: `/topics/confirm/${sent[0].text.match(/confirm\/([\w-]+)/)[1]}`, headers: { host: 'reports.test' } });
  await new Promise((res) => setImmediate(res));
  assert.equal(pushed[0].channel, 'wechat');
  const m = sent.find((x) => x.to === 'admin@example.com');
  assert.match(m.subject, /待审批议题/);
});

test('邮件通道不可用时保存推送设置不会清掉已存的邮件设置', async () => {
  const db = openDb(':memory:');
  db.setMeta('admin_notify', JSON.stringify({ push: { enabled: true, channel: 'cmcc' }, mail: { enabled: true, to: 'admin@example.com' } }));
  const app = buildApp({ config: { ...base }, db, mailer: null, pusher: { send: async () => {} } });
  await app.ready();
  apps.push({ app, db });
  const { cookie, csrf } = await adminCookie(app);
  const res = await app.inject({ method: 'POST', url: '/admin/settings/notify', headers: { ...form, origin: 'https://reports.test' }, cookies: { rs_sess: cookie }, payload: `_csrf=${csrf}&pushChannel=wechat&pushEnabled=1` });
  assert.equal(res.statusCode, 303);
  assert.deepEqual(JSON.parse(db.getMeta('admin_notify')), { push: { enabled: true, channel: 'wechat' }, mail: { enabled: true, to: 'admin@example.com' } });
});

test('私密上架按私密访问通知提交人，改为公开时再通知一次', async () => {
  const { app, db, sent } = await makeApp();
  const { pid, grant } = await submitVerified(app, sent, { title: '议题 P' });
  const id = db.get('SELECT id FROM topics').id;
  const { cookie, csrf } = await adminCookie(app);
  await post(app, `/admin/topics/${id}/approve`, { _csrf: csrf }, { rs_sess: cookie });
  const claimRes6 = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/complete`, headers: worker,
    payload: { markdown: '# 议题 P 共识报告\n\n## 结论\n\n正文。', title: '议题 P 共识报告', summary: '一句话摘要',
      generation: claimRes6.json().maintenanceGeneration, leaseToken: claimRes6.json().leaseToken } });
  const draftId = (await post(app, `/admin/topics/${id}/publish`, { _csrf: csrf }, { rs_sess: cookie })).headers.location.split('/').pop();
  const r = await post(app, `/admin/drafts/${draftId}/commit`, { _csrf: csrf, title: '议题 P 共识报告', category: 'discussion', target: 'new', slug: 'topic-p', visibility: 'private', password: 'private-pass-1', publish: '1', summary: '一句话摘要', tags: '' }, { rs_sess: cookie });
  assert.equal(r.statusCode, 303);
  const report = db.get("SELECT * FROM reports WHERE slug = 'topic-p'");
  assert.deepEqual([report.status, report.visibility], ['published', 'private']);
  await new Promise((ok) => setImmediate(ok));
  // 私密上架：不说“公开”“所有读者均可阅读”
  const privateMails = sent.filter((m) => /议题报告已上架（私密访问）/.test(m.subject));
  assert.equal(privateMails.length, 1);
  assert.match(privateMails[0].text, /设为私密访问：需凭访问口令阅读/);
  assert.match(privateMails[0].text, /https:\/\/reports\.test\/r\/topic-p/);
  assert.ok(!sent.some((m) => /已公开发布|所有读者均可阅读/.test(m.subject + m.text)));
  // 前台议题页与列表如实标注
  const detail = (await app.inject({ url: `/topics/${pid}`, cookies: { [grant.name]: grant.value } })).body;
  assert.match(detail, /报告已上架（私密访问）/);
  assert.match(detail, /报告已上架，私密访问/);
  assert.ok(!detail.includes('阅读公开报告') && !detail.includes('公开发布'));
  assert.match((await app.inject({ url: '/topics' })).body, /阅读报告（需口令）/);
  // 下架再上架、保存其他信息均不重复通知
  await post(app, `/admin/reports/${report.id}/status`, { _csrf: csrf, status: 'unpublished' }, { rs_sess: cookie });
  await post(app, `/admin/reports/${report.id}/status`, { _csrf: csrf, status: 'published' }, { rs_sess: cookie });
  const info = { _csrf: csrf, title: report.title, summary: report.summary, category: report.category, tags: '', slug: report.slug };
  await post(app, `/admin/reports/${report.id}`, { ...info, visibility: 'private' }, { rs_sess: cookie });
  await new Promise((ok) => setImmediate(ok));
  assert.equal(sent.filter((m) => /议题报告已上架（私密访问）/.test(m.subject)).length, 1);
  // 改为公开：通知一次，说明由私密改为公开
  await post(app, `/admin/reports/${report.id}`, { ...info, visibility: 'public' }, { rs_sess: cookie });
  await new Promise((ok) => setImmediate(ok));
  const publicMails = sent.filter((m) => /已公开发布/.test(m.subject));
  assert.equal(publicMails.length, 1);
  assert.match(publicMails[0].text, /已由私密访问改为公开，所有读者均可阅读/);
  const after = (await app.inject({ url: `/topics/${pid}`, cookies: { [grant.name]: grant.value } })).body;
  assert.match(after, /阅读公开报告/);
  // 公开通知后再改回私密、再改公开都不再发信
  await post(app, `/admin/reports/${report.id}`, { ...info, visibility: 'private' }, { rs_sess: cookie });
  await post(app, `/admin/reports/${report.id}`, { ...info, visibility: 'public' }, { rs_sess: cookie });
  await new Promise((ok) => setImmediate(ok));
  assert.equal(sent.filter((m) => /议题报告已|已公开发布/.test(m.subject)).length, 2);
});

test('后台设置独立开关：开启/关闭议题申请，前台与接口响应，在途议题不受影响，审计留痕', async () => {
  const { app, db, sent } = await makeApp();
  const { cookie, csrf } = await adminCookie(app);

  // 1. 默认开放：前台有提交按钮，/topics/new 可访问
  let list = await app.inject({ url: '/topics' });
  assert.equal(list.statusCode, 200);
  assert.match(list.body, /href="\/topics\/new"/);
  let newPage = await app.inject({ url: '/topics/new' });
  assert.equal(newPage.statusCode, 200);

  // 先提交一个议题并获取验证码（用于测试关闭后在途校验）
  const submitRes = await post(app, '/topics', { title: '在途议题', body: '测试在途提交', email: 'inflight@example.com' });
  assert.equal(submitRes.statusCode, 303);
  const inflightPid = submitRes.headers.location.split('/')[2];
  const inflightCode = fromMail(sent[sent.length - 1], /验证码：(\d{6})/);
  assert.ok(inflightCode);

  // 后台设置页查看议题申请卡片与勾选框（默认选中）
  let settings = await app.inject({ url: '/admin/settings', cookies: { rs_sess: cookie } });
  assert.equal(settings.statusCode, 200);
  assert.match(settings.body, /id="topics"/);
  assert.match(settings.body, /name="open" value="1" checked/);

  // 后台议题页此时不显示关闭警告
  let adminTopics = await app.inject({ url: '/admin/topics', cookies: { rs_sess: cookie } });
  assert.doesNotMatch(adminTopics.body, /前台议题申请入口当前已在后台关闭/);

  // 2. 后台关闭议题申请
  const closeRes = await post(app, '/admin/settings/topics', { _csrf: csrf, open: '0' }, { rs_sess: cookie });
  assert.equal(closeRes.statusCode, 303);
  assert.equal(closeRes.headers.location, '/admin/settings#topics');

  // 审计留痕
  const audit = db.all("SELECT * FROM audit WHERE action = 'settings.topics' ORDER BY id DESC LIMIT 1")[0];
  assert.ok(audit);
  assert.equal(JSON.parse(audit.detail).open, false);

  // 后台设置页显示未勾选
  settings = await app.inject({ url: '/admin/settings', cookies: { rs_sess: cookie } });
  assert.doesNotMatch(settings.body, /name="open" value="1" checked/);
  assert.match(settings.body, /name="open" value="1"/);

  // 后台议题页展示关闭警告与设置链接
  adminTopics = await app.inject({ url: '/admin/topics', cookies: { rs_sess: cookie } });
  assert.match(adminTopics.body, /前台议题申请入口当前已在后台关闭/);
  assert.match(adminTopics.body, /href="\/admin\/settings#topics"/);

  // 3. 前台行为验证：按钮置灰，接口 503
  list = await app.inject({ url: '/topics' });
  assert.equal(list.statusCode, 200);
  assert.match(list.body, /议题申请暂未开放/);
  assert.doesNotMatch(list.body, /href="\/topics\/new"/);

  newPage = await app.inject({ url: '/topics/new' });
  assert.equal(newPage.statusCode, 503);
  assert.match(newPage.body, /管理员已暂停接收新议题，议题申请暂未开放/);

  const blockedPost = await post(app, '/topics', { title: '被拦截议题', body: '正文', email: 'blocked@example.com' });
  assert.equal(blockedPost.statusCode, 503);
  assert.match(blockedPost.body, /管理员已暂停接收新议题，议题申请暂未开放/);

  // 4. 在途验证、访问码依然有效
  const verifyRes = await post(app, `/topics/${inflightPid}/verify`, { code: inflightCode });
  assert.equal(verifyRes.statusCode, 303);

  // 5. 后台重新开启议题申请
  const openRes = await post(app, '/admin/settings/topics', { _csrf: csrf, open: '1' }, { rs_sess: cookie });
  assert.equal(openRes.statusCode, 303);
  assert.equal(openRes.headers.location, '/admin/settings#topics');

  const auditOpen = db.all("SELECT * FROM audit WHERE action = 'settings.topics' ORDER BY id DESC LIMIT 1")[0];
  assert.ok(auditOpen);
  assert.equal(JSON.parse(auditOpen.detail).open, true);

  newPage = await app.inject({ url: '/topics/new' });
  assert.equal(newPage.statusCode, 200);
  const allowedPost = await post(app, '/topics', { title: '重新放行议题', body: '正文', email: 'allowed@example.com' });
  assert.equal(allowedPost.statusCode, 303);
});

test('执行器回传与议题终稿送审拒绝内联图片且不落库', async () => {
  const { app, db, sent } = await makeApp();
  const { pid } = await submitVerified(app, sent, { title: '图片议题' });
  const id = db.get('SELECT id FROM topics').id;
  const { cookie, csrf } = await adminCookie(app);
  await post(app, `/admin/topics/${id}/approve`, { _csrf: csrf }, { rs_sess: cookie });
  const claim = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const rejected = await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/complete`, headers: worker,
    payload: { markdown: `# 图片结论\n\n![图](${png})`, title: '图片结论', summary: '摘要',
      generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken } });
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.json().code, 'INLINE_IMAGE_NOT_ALLOWED');
  const stored = db.get('SELECT status, result_md FROM topics WHERE id = :id', { id });
  assert.equal(stored.status, 'discussing');
  assert.equal(stored.result_md, null);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0);

  // 历史遗留 result_md：后台送审兜底拒绝，不建草稿
  db.run("UPDATE topics SET status = 'completed', result_md = :md WHERE id = :id", { md: `# 遗留\n\n![图](${png})`, id });
  const publish = await post(app, `/admin/topics/${id}/publish`, { _csrf: csrf }, { rs_sess: cookie });
  assert.equal(publish.statusCode, 303);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0);
  // 详情页渲染始终禁图
  const detail = await app.inject({ url: `/topics/${pid}`, cookies: { rs_sess: cookie } });
  assert.ok(!/<img[^>]+data:image/i.test(detail.body));
});

test('翻译解读回传：含图 400 禁图，格式错误仍返回 422 供执行器返工', async () => {
  const { app, db } = await makeApp();
  const { topic } = app.topics.createInterpretation({
    title: '解读议题', body: '', email: 'interp@example.com', publicBaseUrl: 'https://reports.test',
    sourceUrl: 'https://example.com/article', sourceUrlNorm: 'https://example.com/article',
    sourceItemKey: 'item-1', sourceSnapshot: { sourceUrl: 'https://example.com/article' },
  });
  db.run("UPDATE topics SET status = 'pending' WHERE id = :id", { id: topic.id });
  app.topics.approve(topic.id, 'test', { runner: 'claude' });
  const claim = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { interpretationProtocol: 1 } })).json();
  assert.equal(claim.topic.id, topic.id);
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const rejected = await app.inject({ method: 'POST', url: `/internal/worker/topics/${topic.id}/complete`, headers: worker,
    payload: { markdown: `# 解读\n\n![图](${png})`, title: '解读', summary: '', sourceLang: 'en',
      generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken } });
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.json().code, 'INLINE_IMAGE_NOT_ALLOWED');
  const format = await app.inject({ method: 'POST', url: `/internal/worker/topics/${topic.id}/complete`, headers: worker,
    payload: { markdown: '# 解读\n\n缺少成对围栏的正文。', title: '解读', summary: '', sourceLang: 'en',
      generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken } });
  assert.equal(format.statusCode, 422);
  assert.equal(format.json().code, 'INTERPRETATION_FORMAT_INVALID');
  assert.equal(db.get('SELECT status FROM topics WHERE id = :id', { id: topic.id }).status, 'discussing');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0);
});

test('动态长消息折叠展示并保留换行，短消息原样', async () => {
  const { app, sent } = await makeApp();
  const { pid, grant } = await submitVerified(app, sent);
  const id = app.topics.getByPublicId(pid).id;
  app.topics.approve(id, 'test');
  const claim = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
  const report = (kind, stage, message) => app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/report`, headers: worker,
    payload: { kind, stage, message, generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken } });
  const long = '一、依据：verdict.json 与五席 responses/critiques、synthesis。\n二、修订：\n1）第八节降级条改为分立表述；\n2）P0-2 现状改写为各自触发。';
  await report('info', 'resume-r4', long);
  await report('stage', 'r1', '三方立场已形成');
  const { cookie } = await adminCookie(app);
  const adminPage = await app.inject({ url: `/admin/topics/${id}`, cookies: { rs_sess: cookie } });
  assert.equal((adminPage.body.match(/evt-fold/g) || []).length, 1, '长消息折叠、短消息不折叠');
  assert.match(adminPage.body, /一、依据：verdict\.json 与五席 responses\/critiques、synthesis。\s*<details class="evt-fold">/);
  assert.match(adminPage.body, /<div class="evt-msg">一、依据：verdict\.json[^\n]*\n二、修订：/, '展开区保留原始换行（配合 pre-wrap 显示）');
  assert.match(adminPage.body, /展开全文（\d+ 字）/);
  const publicPage = await app.inject({ url: `/topics/${pid}`, cookies: { [grant.name]: grant.value } });
  assert.match(publicPage.body, /evt-fold/);
  assert.match(publicPage.body, /evt-body/);
});

test('终审要求全员复审，后台说明并携带 r4 修订上下文', async () => {
  const { app, sent } = await makeApp();
  const { pid } = await submitVerified(app, sent);
  const id = app.topics.getByPublicId(pid).id;
  app.topics.approve(id, 'test');
  const claim = async () => (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
  const initial = await claim();
  assert.equal(initial.topic.queuedAt, app.topics.get(id).queued_at);
  const failure = await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/fail`, headers: worker,
    payload: { generation: initial.maintenanceGeneration, leaseToken: initial.leaseToken, message: '终审要求全员复审',
      reviewFailure: { stage: 'r4', source: 'final-review', substantive: true, issues: ['按照终审第 1 次意见修订'] } } });
  assert.equal(failure.statusCode, 200);
  const { cookie, csrf } = await adminCookie(app);
  const cookies = { rs_sess: cookie };
  const page = await app.inject({ url: `/admin/topics/${id}`, cookies });
  assert.match(page.body, /先按终审反馈修订，再从第 4 轮复核/);
  assert.equal((await post(app, `/admin/topics/${id}/requeue`, { _csrf: csrf }, cookies)).statusCode, 303);
  const resumed = await claim();
  assert.equal(resumed.topic.resumeGuidance.review.source, 'final-review');
  assert.equal(resumed.topic.resumeGuidance.stage, 'r4');
  assert.equal(resumed.topic.resumeGuidance.revise, true);
});

test('只有管理员显式选择才把历史 NULL 任务切换为务虚并在同次续做留痕', async () => {
  const { app, db, sent } = await makeApp();
  const { pid } = await submitVerified(app, sent);
  const { id } = app.topics.getByPublicId(pid);
  app.topics.approve(id, 'test');
  db.run("UPDATE topics SET status='failed', report_type=NULL WHERE id=:id", { id });
  const { cookie, csrf } = await adminCookie(app);
  const cookies = { rs_sess: cookie };
  const route = `/admin/topics/${id}/requeue`;
  assert.match((await app.inject({ url: `/admin/topics/${id}`, cookies })).body, /name="resumeReportType"/);
  await post(app, route, { _csrf: csrf, resumeReportType: 'implementation' }, cookies);
  assert.equal(app.topics.get(id).status, 'failed');
  assert.equal(app.topics.get(id).report_type, null);
  assert.equal((await post(app, route, { _csrf: csrf, resumeReportType: 'strategy' }, cookies)).statusCode, 303);
  const claim = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
  assert.equal(claim.topic.reportType, 'strategy');
  assert.equal(claim.topic.resumeGuidance.strategySwitch, true);
  const event = db.get("SELECT detail FROM audit WHERE action='topic.requeue' AND target=:pid", { pid });
  assert.deepEqual(JSON.parse(event.detail).reportType, { from: null, to: 'strategy' });
});

test('重新排队显示上次判定，续做说明仅交给本次领取和恢复', async () => {
  const { app, sent } = await makeApp();
  const { pid, grant } = await submitVerified(app, sent);
  const id = app.topics.getByPublicId(pid).id;
  const { cookie, csrf } = await adminCookie(app);
  const cookies = { rs_sess: cookie };
  const requeue = (note) => post(app, `/admin/topics/${id}/requeue`, { _csrf: csrf, ...(note === undefined ? {} : { resumeNote: note }) }, cookies);
  const claim = async () => (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
  const fail = async (lease, message, reviewFailure) => {
    const response = await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/fail`, headers: worker,
      payload: { generation: lease.maintenanceGeneration, leaseToken: lease.leaseToken, message, reviewFailure } });
    assert.equal(response.statusCode, 200);
  };
  app.topics.approve(id, 'test');
  const initial = await claim();
  assert.equal(initial.resumed, false);
  await fail(initial, '第四轮赞成票不足', {
    stage: 'r4', approvingOrigins: 1, strongObjections: [{ seat: 'skeptic', verdict: 'REVISE' }], substantive: true,
  });
  await new Promise((ok) => setImmediate(ok));
  assert.match(sent.at(-1).subject, /讨论中断/);
  assert.ok(sent.at(-1).text.includes(`https://reports.test/topics/${pid}`), '中断邮件附前台进度链接');
  assert.ok(!sent.at(-1).text.includes('第四轮赞成票不足'), '中断邮件不携带面向管理员的内部中断详情');
  const page = await app.inject({ url: `/admin/topics/${id}`, cookies });
  assert.match(page.body, /上次中断原因.*第四轮赞成票不足/s);
  assert.match(page.body, /上次有效赞成 1 家。强席异议 质疑席 REVISE/);
  assert.match(page.body, /name="resumeNote"/);
  await requeue('字'.repeat(801));
  assert.equal(app.topics.get(id).status, 'failed');
  const note = '补齐 E01 <原句>\n' + '"'.repeat(785);
  assert.equal((await requeue(note)).statusCode, 303);
  const run = await claim();
  assert.equal(run.resumed, true, '重新排队领取应标记为续做');
  await new Promise((ok) => setImmediate(ok));
  assert.match(sent.at(-1).subject, /已恢复讨论/);
  assert.doesNotMatch(sent.at(-1).subject, /开始讨论/, '续做不得再发“开始讨论”通知');
  assert.equal(run.topic.resumeGuidance.note, note);
  assert.equal(run.topic.resumeGuidance.stage, 'r4');
  assert.equal(run.topic.resumeGuidance.revise, true);
  const publicPage = await app.inject({ url: `/topics/${pid}`, cookies: { [grant.name]: grant.value } });
  assert.doesNotMatch(publicPage.body, /补齐 E01/);
  assert.equal((await claim()).topic.resumeGuidance.id, run.topic.resumeGuidance.id);
  const resumed = await claim();
  await fail(resumed, '席位交付中断');
  const nextPage = await app.inject({ url: `/admin/topics/${id}`, cookies });
  assert.match(nextPage.body, /上次有效赞成 未记录。强席异议 未记录/);
  assert.doesNotMatch(nextPage.body, /补齐 E01/);
  await requeue();
  assert.equal((await claim()).topic.resumeGuidance, null);
});

test('终审全员复审隐藏无意义票数行并展示终审摘要；r4 展示 5 项阻塞摘要', async () => {
  const { app, sent } = await makeApp();
  const { pid } = await submitVerified(app, sent);
  const id = app.topics.getByPublicId(pid).id;
  app.topics.approve(id, 'test');
  const claim = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
  const finalIssues = [
    '终审表决 REVISE：终审判定驳回第三方核验异议处置（REJECT），不予放行',
    '驳回的第三方核验异议（2）：aaaaaaaaaaaa、bbbbbbbbbbbb',
    '终审意见展示副本：sota/final-review/1/review.md',
    '按终审第 1 次反馈修订后全员复审',
  ];
  const fail = async (lease, message, reviewFailure) => {
    const res = await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/fail`, headers: worker,
      payload: { generation: lease.maintenanceGeneration, leaseToken: lease.leaseToken, message, reviewFailure } });
    assert.equal(res.statusCode, 200, res.body);
  };
  await fail(claim, '终审要求全员复审', {
    stage: 'r4', source: 'final-review', substantive: true, approvingOrigins: 1,
    strongObjections: [{ seat: 'skeptic', verdict: 'REVISE' }], issues: finalIssues,
  });
  const { cookie, csrf } = await adminCookie(app);
  const cookies = { rs_sess: cookie };
  let page = await app.inject({ url: `/admin/topics/${id}`, cookies });
  assert.doesNotMatch(page.body, /上次有效赞成/);
  assert.doesNotMatch(page.body, /强席异议/);
  for (const issue of finalIssues) assert.ok(page.body.includes(issue), issue);
  assert.match(page.body, /先按终审反馈修订，再从第 4 轮复核/);
  assert.equal((await post(app, `/admin/topics/${id}/requeue`, { _csrf: csrf }, cookies)).statusCode, 303);
  const resumed = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
  assert.equal(resumed.topic.resumeGuidance.review.source, 'final-review');
  assert.equal(resumed.topic.resumeGuidance.previousFinalQueuedAt, claim.topic.queuedAt);
  const r4Issues = [1, 2, 3, 4, 5].map((i) => `命题 ${i}：需补充关键证据与定位（report/report-v0.2.md:${i}）`);
  await fail(resumed, '第 4 轮复审（按需）未达到插件法定人数', {
    stage: 'r4', approvingOrigins: 1, strongObjections: [{ seat: 'skeptic', verdict: 'REVISE' }],
    substantive: true, issues: r4Issues,
  });
  page = await app.inject({ url: `/admin/topics/${id}`, cookies });
  assert.match(page.body, /上次有效赞成 1 家。强席异议 质疑席 REVISE/);
  const items = [...page.body.matchAll(/<li>([^<]+)<\/li>/g)].map((m) => m[1]);
  for (const issue of r4Issues) assert.ok(items.includes(issue), issue);
});

async function seedReport(app, { slug, title = slug, content, visibility = 'public', publish = true, category = 'external', tags = '', groupId = null } = {}) {
  const raw = content || `# ${title}\n\n## 一、背景\n\n${title}正文。`;
  const draft = app.store.createDraft({
    sourceName: `${slug}.md`, raw, origin: 'web', actor: 'admin',
    overrides: { title, summary: `${title}摘要`, category, tags, visibility, slug },
  });
  const committed = app.store.commitDraft(draft.id, {
    publish, password: visibility === 'private' ? 'private-pass' : undefined,
  }, 'admin');
  if (groupId) app.store.setReportGroup(committed.report.id, groupId, null, 'admin');
  return committed.report;
}

test('执行器站内报告内部路由：鉴权、公开隔离、参数白名单、截断上限与排除自引', async () => {
  const { app } = await makeApp();
  const groupId = app.store.saveGroup({ title: '专题分组' }, 'admin');
  const main = await seedReport(app, {
    slug: 'main', title: '站内主报告', tags: '共识,云原生', groupId,
    content: '# 站内主报告\n\n## 一、背景\n\n针头内容 needle alpha。\n\n## 二、结论\n\n结论内容。\n\n## 更新历史\n\n隐藏历史内容。',
  });
  const related = await seedReport(app, { slug: 'related', title: '关联报告', groupId });
  const privateReport = await seedReport(app, { slug: 'secret', title: '私密报告', visibility: 'private' });
  const unpublished = await seedReport(app, { slug: 'unpub', title: '已下架报告', groupId });
  app.store.setStatus(unpublished.id, 'unpublished', 'admin');
  const draftOnly = await seedReport(app, { slug: 'draft-only', title: '草稿报告', publish: false });
  const groupedPrivate = await seedReport(app, { slug: 'group-secret', title: '私密关联', visibility: 'private', groupId });
  assert.ok(privateReport.id && draftOnly.id && groupedPrivate.id);

  // 鉴权：缺令牌 / 错误令牌 401；响应 private, no-store；未配置 workerToken 时 404
  for (const path of [
    '/internal/worker/reports/search?query=alpha',
    '/internal/worker/reports/main/outline',
    '/internal/worker/reports/main',
  ]) {
    const missing = await app.inject({ url: path, headers: { host: 'reports.test' } });
    assert.equal(missing.statusCode, 401, path);
    assert.equal(missing.headers['cache-control'], 'private, no-store');
    const wrong = await app.inject({ url: path, headers: { ...worker, authorization: 'Bearer wrong' } });
    assert.equal(wrong.statusCode, 401, path);
  }
  const disabled = await makeApp({ extra: { workerToken: '' } });
  const disabledRes = await disabled.app.inject({ url: '/internal/worker/reports/search?query=alpha', headers: worker });
  assert.equal(disabledRes.statusCode, 404);
  assert.equal(disabledRes.headers['cache-control'], 'private, no-store');

  // 连续失败触发既有认证限流（独立应用实例，避免影响本用例后续请求）
  const limited = await makeApp();
  for (let i = 0; i < 20; i++) {
    const bad = await limited.app.inject({ url: '/internal/worker/reports/search?query=alpha', headers: { host: 'reports.test', authorization: 'Bearer bad' } });
    assert.equal(bad.statusCode, 401);
  }
  const blocked = await limited.app.inject({ url: '/internal/worker/reports/search?query=alpha', headers: worker });
  assert.equal(blocked.statusCode, 429);

  const get = (url) => app.inject({ url, headers: worker });

  // search：仅公开已上架报告，白名单字段，limit 默认 8、上限 10
  let r = await get('/internal/worker/reports/search?query=alpha');
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['cache-control'], 'private, no-store');
  let body = r.json();
  assert.equal(body.limit, 8);
  assert.deepEqual(body.items.map((item) => item.slug), ['main']);
  assert.ok(body.items[0].snippet.includes('needle') || body.items[0].snippet.includes('alpha'));
  assert.equal(body.items[0].content, undefined);
  assert.equal(body.items[0].id, undefined);
  for (const slug of ['secret', 'unpub', 'draft-only', 'group-secret']) {
    assert.ok(!JSON.stringify(body).includes(slug), slug);
  }
  r = await get('/internal/worker/reports/search?query=%E7%AB%99%E5%86%85%E4%B8%BB%E6%8A%A5%E5%91%8A&category=external&tag=%E4%BA%91%E5%8E%9F%E7%94%9F');
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().items.map((item) => item.slug), ['main']);
  // 分页与排除原报告：COUNT/分页结果一致
  r = await get(`/internal/worker/reports/search?query=${'%E6%8A%A5%E5%91%8A'}&limit=1&page=1&exclude_report_id=${related.id}`);
  assert.equal(r.statusCode, 200);
  assert.ok(r.json().items.every((item) => item.slug !== 'related'));
  const page2 = await get(`/internal/worker/reports/search?query=${'%E6%8A%A5%E5%91%8A'}&limit=1&page=2&exclude_report_id=${related.id}`);
  assert.ok(page2.json().items.every((item) => item.slug !== 'related'), '分页第二页同样排除');
  for (const bad of [
    '/internal/worker/reports/search',
    '/internal/worker/reports/search?query=',
    `/internal/worker/reports/search?query=${'x'.repeat(81)}`,
    '/internal/worker/reports/search?query=alpha&limit=11',
    '/internal/worker/reports/search?query=alpha&limit=0',
    '/internal/worker/reports/search?query=alpha&page=0',
    '/internal/worker/reports/search?query=alpha&page=1.5',
    '/internal/worker/reports/search?query=alpha&extra=1',
    '/internal/worker/reports/search?query=alpha&exclude_report_id=0',
    '/internal/worker/reports/search?query=alpha&exclude_report_id=abc',
    '/internal/worker/reports/search?query=alpha&query=beta',
  ]) {
    const badRes = await get(bad);
    assert.equal(badRes.statusCode, 400, bad);
    assert.equal(badRes.json().code, 'invalid_arguments');
  }

  // outline：白名单元数据、TOC、同组公开关联；私密/下架/被排除统一 404
  r = await get('/internal/worker/reports/main/outline');
  assert.equal(r.statusCode, 200);
  body = r.json();
  assert.equal(body.slug, 'main');
  assert.ok(body.toc.some((entry) => entry.text === '一、背景'));
  assert.ok(body.toc.every((entry) => entry.text !== '更新历史'));
  assert.deepEqual(body.related_reports.map((item) => item.slug), ['related']);
  assert.equal(body.content, undefined);
  r = await get(`/internal/worker/reports/main/outline?exclude_report_id=${related.id}`);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().related_reports, []);
  for (const slug of ['secret', 'unpub', 'group-secret', 'missing']) {
    const res = await get(`/internal/worker/reports/${slug}/outline`);
    assert.equal(res.statusCode, 404, slug);
    assert.equal(res.json().code, 'not_found');
  }
  r = await get(`/internal/worker/reports/main/outline?exclude_report_id=${main.id}`);
  assert.equal(r.statusCode, 404);
  assert.equal((await get('/internal/worker/reports/main/outline?x=1')).statusCode, 400);
  assert.equal((await get('/internal/worker/reports/main/outline?exclude_report_id=-1')).statusCode, 400);
  assert.equal((await get(`/internal/worker/reports/${'a'.repeat(200)}/outline`)).statusCode, 404);
  const tooLongSlug = await get(`/internal/worker/reports/${'a'.repeat(201)}/outline`);
  assert.equal(tooLongSlug.statusCode, 400);
  assert.equal(tooLongSlug.json().code, 'invalid_arguments');

  // read：章节截取、隐藏历史、歧义、版本变化、max_chars 钳位、排除自引
  // 内部搜索只能命中前台可见正文：仅隐藏历史命中时不得计数/分页/展示，片段也不得跨越隐藏章节
  const hiddenOnly = await get(`/internal/worker/reports/search?query=${encodeURIComponent('隐藏历史内容')}`);
  assert.equal(hiddenOnly.statusCode, 200);
  assert.equal(hiddenOnly.json().total, 0);
  assert.deepEqual(hiddenOnly.json().items, []);
  await seedReport(app, {
    slug: 'history-window', title: '历史窗口',
    content: '# 历史窗口\n\n## 一、背景\n\nalpha 可见正文。\n\n## 更新历史\n\nHIDDEN_HISTORY_TOKEN 不应被搜索或片段带出。\n\n## 二、结论\n\n后续可见正文。',
  });
  const windowSearch = await get('/internal/worker/reports/search?query=alpha&limit=10');
  assert.equal(windowSearch.statusCode, 200);
  const windowItem = windowSearch.json().items.find((item) => item.slug === 'history-window');
  assert.ok(windowItem, '可见正文仍应正常命中');
  assert.ok(!windowItem.snippet.includes('HIDDEN_HISTORY_TOKEN'));
  assert.ok(!windowItem.snippet.includes('更新历史'));
  const hiddenToken = await get(`/internal/worker/reports/search?query=${encodeURIComponent('HIDDEN_HISTORY_TOKEN')}`);
  assert.equal(hiddenToken.statusCode, 200);
  assert.equal(hiddenToken.json().total, 0, '仅隐藏章节命中时不得计入 total');
  assert.deepEqual(hiddenToken.json().items, []);

  r = await get('/internal/worker/reports/main?section=%E4%B8%80%E3%80%81%E8%83%8C%E6%99%AF&max_chars=4');
  assert.equal(r.statusCode, 200);
  body = r.json();
  assert.ok(body.section.id);
  assert.ok(body.content.length <= 4);
  assert.equal(body.truncated, true);
  assert.ok(Number.isInteger(body.next_offset));
  const hidden = await get('/internal/worker/reports/main?section=%E6%9B%B4%E6%96%B0%E5%8E%86%E5%8F%B2');
  assert.equal(hidden.statusCode, 404);
  assert.equal(hidden.json().code, 'section_not_found');
  const full = await get('/internal/worker/reports/main?max_chars=99999');
  assert.equal(full.statusCode, 200);
  assert.ok(full.json().content.length <= 12000);
  assert.ok(!full.json().content.includes('隐藏历史内容'));
  for (const slug of ['secret', 'unpub', 'missing']) {
    const res = await get(`/internal/worker/reports/${slug}`);
    assert.equal(res.statusCode, 404, slug);
    assert.equal(res.json().code, 'not_found');
  }
  r = await get(`/internal/worker/reports/main?exclude_report_id=${main.id}`);
  assert.equal(r.statusCode, 404);
  r = await get('/internal/worker/reports/main?expected_version=99');
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().code, 'version_changed');
  assert.ok(r.json().current_version && r.json().current_version.seq === 1);
  assert.equal((await get('/internal/worker/reports/main?max_chars=0')).statusCode, 400);
  assert.equal((await get('/internal/worker/reports/main?offset=-1')).statusCode, 400);
  assert.equal((await get('/internal/worker/reports/main?expected_version=0')).statusCode, 400);
  assert.equal((await get('/internal/worker/reports/main?foo=bar')).statusCode, 400);

  // 歧义章节保留 candidates；内联 base64 剥离；紧急禁图整篇拒绝
  await seedReport(app, { slug: 'dup', title: '重复节', content: '# 重复节\n\n## Duplicate Section\n\n第一份。\n\n## Duplicate Section\n\n第二份。' });
  const amb = await get('/internal/worker/reports/dup?section=Duplicate%20Section');
  assert.equal(amb.statusCode, 400);
  assert.equal(amb.json().code, 'ambiguous_section');
  assert.ok(Array.isArray(amb.json().candidates) && amb.json().candidates.length === 2);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  await seedReport(app, { slug: 'with-image', title: '图文', content: `# 图文\n\n## 图\n\n![小图](data:image/png;base64,${png})` });
  const imageRead = await get('/internal/worker/reports/with-image');
  assert.equal(imageRead.statusCode, 200);
  assert.ok(!imageRead.json().content.includes(png));
  app.store.disableInlineImages('admin');
  const disabledImage = await get('/internal/worker/reports/with-image');
  assert.equal(disabledImage.statusCode, 409);
  assert.equal(disabledImage.json().code, 'inline_images_disabled');

  // 长文重复补齐/截断仍受 12000 上限约束
  await seedReport(app, { slug: 'long', title: '长文', content: `# 长文\n\n## 节\n\n${'字'.repeat(13000)}` });
  const longRead = await get('/internal/worker/reports/long?max_chars=99999');
  assert.equal(longRead.statusCode, 200);
  assert.ok(Array.from(longRead.json().content).length <= 12000);
  assert.equal(longRead.json().truncated, true);
});

test('内部站内报告搜索：改名后按持久化目录隐藏历史，解析异常拒绝回退原文', async () => {
  const { app, db } = await makeApp();
  const get = (url) => app.inject({ url, headers: worker });
  await seedReport(app, {
    slug: 'renamed-hidden', title: 'X',
    content: '# A\n\n公开正文 VISIBLERENAMEDMARKER。\n\n# 更新历史\n\n历史说明。\n\n## 旧版细节\n\nHIDDENRENAMEDMARKER。',
  });
  const row = app.store.getReportBySlug('renamed-hidden');
  app.store.updateReport(row.id, { title: 'A' }, 'admin');
  const hidden = await get('/internal/worker/reports/search?query=HIDDENRENAMEDMARKER');
  assert.equal(hidden.statusCode, 200);
  assert.equal(hidden.json().total, 0, '改名后隐藏历史章节仍不得命中');
  assert.deepEqual(hidden.json().items, []);
  const visible = await get('/internal/worker/reports/search?query=VISIBLERENAMEDMARKER');
  assert.equal(visible.statusCode, 200);
  assert.equal(visible.json().total, 1);
  assert.ok(visible.json().items[0].snippet.includes('VISIBLERENAMEDMARKER'));
  assert.ok(!visible.json().items[0].snippet.includes('HIDDENRENAMEDMARKER'));
  const read = await get('/internal/worker/reports/renamed-hidden');
  assert.equal(read.statusCode, 200);
  assert.ok(read.json().content.includes('VISIBLERENAMEDMARKER'));
  assert.ok(!read.json().content.includes('HIDDENRENAMEDMARKER'));

  // 损坏的单篇历史规则让可见正文解析抛错：不得回退原始 Markdown，匹配与摘要都按空可见正文处理。
  const broken = await seedReport(app, {
    slug: 'broken-history', title: '损坏规则',
    content: '# 损坏规则\n\n## 正文\n\nBROKENVISIBLEMARKER 可见片段。\n\n## 更新历史\n\nBROKENHIDDENMARKER 隐藏片段。',
  });
  db.run('UPDATE reports SET history_hide = :hide WHERE id = :id', { hide: '[{"toString":null}]', id: broken.id });
  for (const query of ['BROKENVISIBLEMARKER', 'BROKENHIDDENMARKER']) {
    const res = await get(`/internal/worker/reports/search?query=${query}`);
    assert.equal(res.statusCode, 200, query);
    assert.equal(res.json().total, 0, `解析异常不得匹配原始正文：${query}`);
    assert.deepEqual(res.json().items, []);
  }
  const metadataOnly = await get(`/internal/worker/reports/search?query=${encodeURIComponent('损坏规则')}`);
  // 标题/摘要元数据命中仍不以原文兜底摘要。
  assert.equal(metadataOnly.statusCode, 200);
  assert.equal(metadataOnly.json().total, 1, '标题元数据仍可命中，但不解析正文');
  assert.equal(metadataOnly.json().items[0].snippet, '', '解析异常时摘要不得回退原文');
});

test('内部站内报告搜索：保留 SQL 预筛、有界批量读取并复用当前页可见正文摘要', async () => {
  const { app, db } = await makeApp();
  const reportCount = VISIBLE_SEARCH_BATCH_SIZE + 5;
  for (let i = 0; i < reportCount; i++) {
    await seedReport(app, {
      slug: `bulk-${String(i).padStart(2, '0')}`,
      title: `批量报告 ${i}`,
      content: `# 批量报告 ${i}\n\n## 正文\n\nsharedbatch 可见内容 ${i}。\n\n## 更新历史\n\nHIDDENBATCHTOKEN 隐藏内容 ${i}。`,
    });
  }
  const originalAll = db.all;
  const originalGetMeta = db.getMeta;
  const batches = [];
  const prefilters = [];
  let historyRuleReads = 0;
  db.all = (sql, params = {}) => {
    const rows = originalAll(sql, params);
    if (sql.includes('v.content AS search_content')) {
      const idParams = Object.keys(params).filter((key) => /^id\d+$/.test(key));
      batches.push({ sql, params, rows: rows.length, idCount: idParams.length });
    }
    if (sql.includes('LIKE :q0') && sql.includes('ORDER BY')) {
      prefilters.push({ sql, params, rows: rows.length });
    }
    return rows;
  };
  db.getMeta = (key) => {
    if (key === 'history_rules') historyRuleReads++;
    return originalGetMeta(key);
  };
  const get = (url) => app.inject({ url, headers: worker });
  try {
    const page = await get('/internal/worker/reports/search?query=sharedbatch&limit=2&page=2');
    assert.equal(page.statusCode, 200);
    const pageBody = page.json();
    assert.equal(pageBody.total, reportCount);
    assert.equal(pageBody.page, 2);
    assert.equal(pageBody.items.length, 2);
    assert.equal(pageBody.has_more, true);
    assert.ok(pageBody.items.every((item) => item.snippet.includes('sharedbatch')));
    assert.ok(pageBody.items.every((item) => !item.snippet.includes('HIDDENBATCHTOKEN')));
    assert.equal(prefilters.length, 1, '跨多批候选时关键词预筛与排序只执行一次');
    assert.equal(prefilters[0].rows, reportCount);
    assert.equal(prefilters[0].params.q0, '%sharedbatch%');
    assert.ok(prefilters[0].sql.includes('r.title LIKE :q0'));
    assert.ok(prefilters[0].sql.includes('SELECT r.id AS id'), '预筛只读取轻量候选 ID');
    assert.equal(batches.length, 2, '候选正文应按固定大小分批读取（不再一次性加载全库正文）');
    assert.ok(batches.every((batch) => batch.rows <= VISIBLE_SEARCH_BATCH_SIZE));
    assert.ok(batches.every((batch) => batch.idCount <= VISIBLE_SEARCH_BATCH_SIZE));
    assert.ok(batches.every((batch) => !batch.sql.includes('LIKE') && !batch.sql.includes('ORDER BY')),
      '正文批次不得重复执行整库关键词筛选或排序');
    assert.equal(historyRuleReads, 1, '整次搜索只读取一次历史规则，摘要复用当前页可见正文不再解析');

    batches.length = 0;
    prefilters.length = 0;
    historyRuleReads = 0;
    const hidden = await get('/internal/worker/reports/search?query=HIDDENBATCHTOKEN&limit=10');
    assert.equal(hidden.statusCode, 200);
    assert.equal(hidden.json().total, 0);
    assert.deepEqual(hidden.json().items, []);
    assert.equal(prefilters.length, 1, '隐藏命中候选的预筛也只执行一次');
    assert.equal(batches.length, 2, '仅隐藏章节命中的候选也按批次复核并全部排除');
    assert.ok(batches.every((batch) => batch.rows <= VISIBLE_SEARCH_BATCH_SIZE));

    batches.length = 0;
    prefilters.length = 0;
    const absent = await get('/internal/worker/reports/search?query=NOSUCHCANDIDATETOKEN');
    assert.equal(absent.statusCode, 200);
    assert.equal(absent.json().total, 0);
    assert.deepEqual(absent.json().items, []);
    assert.equal(prefilters.length, 1, '无匹配时只执行一次轻量预筛');
    assert.equal(prefilters[0].rows, 0);
    assert.equal(prefilters[0].params.q0, '%NOSUCHCANDIDATETOKEN%');
    assert.ok(prefilters[0].sql.includes('r.title LIKE :q0'));
    assert.equal(batches.length, 0, '无候选 ID 时不得读取正文');

    batches.length = 0;
    prefilters.length = 0;
    const beyond = await get('/internal/worker/reports/search?query=sharedbatch&limit=2&page=99');
    assert.equal(beyond.statusCode, 200);
    assert.equal(beyond.json().total, reportCount);
    assert.equal(beyond.json().page, 99);
    assert.deepEqual(beyond.json().items, []);
    assert.equal(prefilters.length, 1);
    assert.equal(batches.length, 2);
  } finally {
    db.all = originalAll;
    db.getMeta = originalGetMeta;
  }
});

test('执行器站内报告路由：slug=search 可读且 report_review 改名后仍排除原报告', async () => {
  const { app } = await makeApp();
  // 无同名报告时缺少 query 仍按参数错误处理
  assert.equal((await app.inject({ url: '/internal/worker/reports/search', headers: worker })).statusCode, 400);
  await seedReport(app, { slug: 'search', title: '搜索报告', content: '# 搜索报告\n\n## 背景\n\n同名 slug 正文。' });
  const asRead = await app.inject({ url: '/internal/worker/reports/search', headers: worker });
  assert.equal(asRead.statusCode, 200);
  assert.equal(asRead.json().slug, 'search');
  assert.ok(asRead.json().content.includes('同名 slug 正文'));
  const asOutline = await app.inject({ url: '/internal/worker/reports/search/outline', headers: worker });
  assert.equal(asOutline.statusCode, 200);
  assert.equal(asOutline.json().slug, 'search');
  const asSearch = await app.inject({ url: '/internal/worker/reports/search?query=%E6%90%9C%E7%B4%A2', headers: worker });
  assert.equal(asSearch.statusCode, 200);
  assert.equal(asSearch.json().items[0].slug, 'search');

  // report_review 领取携带稳定 sourceReportId；领取后原报告改名仍按 ID 排除
  const groupId = app.store.saveGroup({ title: '再审议分组' }, 'admin');
  const original = await seedReport(app, { slug: 'orig', title: '原报告', groupId, content: '# 原报告\n\n## 背景\n\n原报告 needle。' });
  const sibling = await seedReport(app, { slug: 'sibling', title: '同组报告', groupId });
  const reviewTopic = app.topics.createReportReview({
    reportId: original.id, versionId: original.current_version_id, body: '核实原报告', reportBodyMaxWords: 1000,
  }, 'admin');
  assert.equal(reviewTopic.kind, 'report_review');
  const claim = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  assert.equal(claim.statusCode, 200);
  assert.equal(claim.json().topic.id, reviewTopic.id);
  assert.equal(claim.json().topic.sourceReportId, original.id);
  const info = await app.inject({ url: `/internal/worker/topics/${reviewTopic.id}`, headers: worker });
  assert.equal(info.json().topic.sourceReportId, original.id);
  app.store.updateReport(original.id, { slug: 'orig-renamed' }, 'admin');
  const renamedRow = app.store.getReport(original.id);
  assert.equal(renamedRow.slug, 'orig-renamed');
  const search = await app.inject({ url: `/internal/worker/reports/search?query=needle&exclude_report_id=${original.id}`, headers: worker });
  assert.equal(search.statusCode, 200);
  assert.ok(search.json().items.every((item) => item.slug !== 'orig-renamed'));
  const siblings = await app.inject({ url: `/internal/worker/reports/sibling/outline?exclude_report_id=${original.id}`, headers: worker });
  assert.equal(siblings.statusCode, 200);
  assert.deepEqual(siblings.json().related_reports, []);
  const outline = await app.inject({ url: `/internal/worker/reports/orig-renamed/outline?exclude_report_id=${original.id}`, headers: worker });
  assert.equal(outline.statusCode, 404);
  const direct = await app.inject({ url: `/internal/worker/reports/orig-renamed?exclude_report_id=${original.id}`, headers: worker });
  assert.equal(direct.statusCode, 404);
  // 不带排除时同组仍可看到关联报告（回归：仅排除指定 ID）
  const siblingAll = await app.inject({ url: '/internal/worker/reports/sibling/outline', headers: worker });
  assert.deepEqual(siblingAll.json().related_reports.map((item) => item.slug), ['orig-renamed']);
  assert.ok(sibling.id);
});

test('执行器领取真实透传重提代次，重提后旧代次登记隔离仍由执行器校验', async () => {
  const { app, sent, db } = await makeApp();
  const { pid } = await submitVerified(app, sent, { title: '重提代次议题', email: 'resubmit@example.com' });
  const row = topicRow(db, pid);
  app.topics.reject(row.id, '需要收窄范围', 'admin', { allowResubmit: true });
  const resubmitted = app.topics.resubmit(pid, { title: '重提代次议题（修订）', body: '收窄后的说明' });
  assert.equal(resubmitted.resubmits, 1);
  app.topics.approve(row.id, 'admin');
  const claim = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker });
  assert.equal(claim.statusCode, 200);
  assert.equal(claim.json().topic.id, row.id);
  assert.equal(claim.json().topic.resubmits, 1, '真实领取载荷必须携带当前非负代次');
  const info = await app.inject({ url: `/internal/worker/topics/${row.id}`, headers: worker });
  assert.equal(info.statusCode, 200);
  assert.equal(info.json().topic.resubmits, 1);
});

// ---------- 第四轮有限自动续修（二期）站点契约 ----------
const r4Fixture = JSON.parse(readFileSync(new URL('./fixtures/r4-auto-revision.json', import.meta.url), 'utf8'));

function seedR4ModelConfig(db) {
  db.setMeta('discussion_execution_settings_v2', JSON.stringify({
    changeId: 'r4-fixture', active: structuredClone(r4Fixture.frozenConfig),
    pending: null, inventory: null, refresh: null,
  }));
}

async function makeAutoApp(autoPids, extra = {}) {
  const db = openDb(':memory:');
  seedR4ModelConfig(db);
  return openAutoAppOnDb(db, autoPids, extra);
}

async function makeAutoAppWithConfig(config, autoPids, extra = {}) {
  const db = openDb(':memory:');
  db.setMeta('discussion_execution_settings_v2', JSON.stringify({
    changeId: 'r4-variant', active: structuredClone(config), pending: null, inventory: null, refresh: null,
  }));
  return openAutoAppOnDb(db, autoPids, extra);
}

async function openAutoAppOnDb(db, autoPids, extra = {}) {
  const sent = [];
  const app = buildApp({
    config: { ...base, discussAutoR4Topics: autoPids, ...extra }, db,
    mailer: { send: async (msg) => { sent.push(msg); } },
  });
  await app.ready();
  apps.push({ app, db });
  return { app, db, sent };
}

async function openFileAutoApp(file, autoPids, extra = {}) {
  const db = openDb(file);
  if (!db.getMeta('discussion_execution_settings_v2')) seedR4ModelConfig(db);
  return openAutoAppOnDb(db, autoPids, { ...extra, dbPath: file });
}

function seedQueuedTopic(db, { publicId, kind = 'discussion', reportType = 'research', queuedAt = '2026-12-29T00:00:00.000Z' }) {
  const res = db.run(`INSERT INTO topics(public_id, title, body, email, status, access_hash, kind, report_type,
      queued_at, created_at, updated_at)
    VALUES(:pid, :title, '说明', 'auto@example.com', 'queued', 'hash', :kind, :rtype, :t, :t, :t)`, {
    pid: publicId, title: `自动续修-${publicId}`, kind, rtype: reportType, t: queuedAt,
  });
  return Number(res.lastInsertRowid);
}

const claimAuto = async (app, extra = {}) => {
  const res = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2, autoR4Protocol: 1, ...extra } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
};

function attemptPayload(claim, overrides = {}) {
  return {
    version: 1,
    topicId: claim.topic.id,
    publicId: claim.topic.publicId,
    startEventId: claim.topic.autoR4.startEventId,
    resumeEventId: claim.topic.autoR4.resumeEventId,
    configDigest: claim.topic.autoR4.configDigest,
    attemptId: r4Fixture.attemptId,
    archiveDigest: r4Fixture.archiveDigest,
    stage: 'r4',
    source: structuredClone(r4Fixture.source),
    evidence: structuredClone(r4Fixture.evidence),
    ...overrides,
  };
}

const failAttempt = (app, claim, r4Attempt, extra = {}) => app.inject({
  method: 'POST', url: `/internal/worker/topics/${claim.topic.id}/fail`, headers: worker,
  payload: {
    message: '第四轮强席意见要求修订',
    generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken,
    reviewFailure: { stage: 'r4', approvingOrigins: 3, strongObjections: [{ seat: 'verifier', verdict: 'REVISE' }], issues: ['补齐证据'], substantive: true },
    r4Attempt,
    ...extra,
  },
});

test('第四轮自动续修正例：同事务队尾重排、无中断通知、回执重放与两次预算上限', async () => {
  const { app, db, sent } = await makeAutoApp(['p-auto-ok', 'p-auto-other']);
  const id = seedQueuedTopic(db, { publicId: 'p-auto-ok' });
  const otherId = seedQueuedTopic(db, { publicId: 'p-auto-other', queuedAt: '2026-12-29T00:00:00.000Z' });
  const first = await claimAuto(app);
  assert.equal(first.topic.id, id);
  assert.equal(first.topic.kind, 'discussion');
  assert.equal(first.topic.reportType, 'research');
  assert.equal(first.topic.autoR4.version, 1);
  assert.equal(first.topic.autoR4.source, 'first');
  assert.equal(first.topic.autoR4.used, 0);
  assert.equal(first.topic.autoR4.canSubmit, true);
  assert.equal(first.topic.resumeGuidance, null);
  assert.equal(sent.length, 1);
  const beforeLease = { ...db.get('SELECT * FROM topic_execution_leases WHERE topic_id=:id', { id }) };

  const attempt1 = attemptPayload(first, { attemptId: 'run-a1', archiveDigest: 'c'.repeat(64) });
  const beforeAudit = db.get('SELECT COUNT(*) AS n FROM audit').n;
  const ok = await failAttempt(app, first, attempt1);
  assert.equal(ok.statusCode, 200, ok.body);
  const okBody = ok.json();
  assert.equal(okBody.status, 'queued');
  assert.equal(okBody.replayed, false);
  assert.equal(okBody.reason, 'strong-revise');
  assert.equal(okBody.autoNo, 1);
  assert.ok(Number.isInteger(okBody.resumeId) && okBody.resumeId > 0);
  const queued = db.get('SELECT * FROM topics WHERE id=:id', { id });
  assert.equal(queued.status, 'queued');
  assert.equal(queued.queued_at, db.get('SELECT queued_at FROM topics WHERE id=:id', { id }).queued_at);
  assert.ok(queued.queued_at > '2026-12-29T00:00:00.000Z');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_execution_leases WHERE topic_id=:id', { id }).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome=\'queued\' AND auto_no=1', { id }).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM audit WHERE action=\'topic.auto_requeue\' AND target=\'p-auto-ok\'').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM audit').n, beforeAudit + 1);
  const resumeRows = db.all("SELECT * FROM topic_events WHERE topic_id=:id AND kind='resume'", { id });
  assert.equal(resumeRows.length, 1);
  const resume = JSON.parse(resumeRows[0].message);
  assert.equal(resume.mode, 'auto');
  assert.equal(resume.stage, 'r4');
  assert.equal(resume.revise, true);
  assert.equal(resume.note, '');
  assert.equal(resume.autoNo, 1);
  assert.equal(resume.parentAttemptId, 'run-a1');
  assert.equal(resume.reason, 'strong-revise');
  assert.ok(!JSON.stringify(resume).includes('第四轮强席意见要求修订'));
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='error' AND internal=1", { id }).n, 0);
  assert.equal(sent.length, 1, '自动入队不发送中断邮件');
  assert.ok(!JSON.stringify(queued.progress || '').includes('"activity":{'));

  // 队尾：另一个更早排队的任务先被领取；自动续做不能占用原租约等待
  const nextOther = await claimAuto(app);
  assert.equal(nextOther.topic.id, otherId);
  assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id }).status, 'queued');
  // 清理另一任务的 discussing，便于后续重领本议题
  db.run("UPDATE topics SET status='completed' WHERE id=:id", { id: otherId });

  // 同键同摘要重放：不要求原租约仍存在，返回历史 queued 回执且无新副作用
  const resumeCount = db.get('SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id', { id }).n;
  const replay = await failAttempt(app, first, attempt1);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().status, 'queued');
  assert.equal(replay.json().replayed, true);
  assert.equal(replay.json().autoNo, 1);
  assert.equal(replay.json().resumeId, okBody.resumeId);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id', { id }).n, resumeCount);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM audit WHERE action=\'topic.auto_requeue\'').n, 1);
  assert.equal(sent.length, 2, '只有另一任务的开始邮件，重放无通知');

  // 同键不同结果 / 错凭证 / 同归档换键均 409 且无新写入
  const conflict = await failAttempt(app, first, attempt1, { message: '另一份业务摘要' });
  assert.equal(conflict.statusCode, 409);
  const wrongLease = await failAttempt(app, { ...first, leaseToken: 'wrong-token' }, attempt1);
  assert.equal(wrongLease.statusCode, 409);
  const wrongGen = await failAttempt(app, { ...first, maintenanceGeneration: 999 }, attempt1);
  assert.equal(wrongGen.statusCode, 409);

  // 第二次自动续修：新开始事件与新尝试/归档身份，独立 resume id
  const second = await claimAuto(app, { r4TrackingProtocol: 1 });
  assert.equal(second.topic.id, id);
  assert.equal(second.resumed, true);
  assert.equal(second.topic.autoR4.source, 'auto');
  assert.equal(second.topic.autoR4.used, 1);
  assert.equal(second.topic.autoR4.canSubmit, true);
  assert.notEqual(second.topic.autoR4.startEventId, first.topic.autoR4.startEventId);
  assert.equal(second.topic.autoR4.resumeEventId, okBody.resumeId);
  assert.equal(second.topic.autoR4.trackingVersion, 1);
  assert.equal(second.topic.autoR4.originResumeEventId, okBody.resumeId);
  assert.equal(second.topic.autoR4.dispatchResumeEventId, okBody.resumeId);
  assert.equal(second.topic.autoR4.executionMode, 'auto');
  assert.equal(second.topic.autoR4.autoNo, 1);
  assert.equal(second.topic.resumeGuidance.mode, 'auto');
  assert.equal(second.topic.resumeGuidance.id, okBody.resumeId);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(sent.at(-1).subject, /继续讨论/);
  assert.doesNotMatch(sent.at(-1).text, /中断/);
  const attempt2 = attemptPayload(second, {
    attemptId: 'run-a2', archiveDigest: 'd'.repeat(64),
    source: { ...structuredClone(r4Fixture.source), kind: 'auto', eventId: okBody.resumeId },
  });
  // 同归档换新键（跨批次）409 且不改变当前 discussing/租约
  const crossBatch = await failAttempt(app, second, attemptPayload(second, {
    attemptId: 'run-a2-cross', archiveDigest: attempt1.archiveDigest,
    source: { ...structuredClone(r4Fixture.source), kind: 'auto', eventId: okBody.resumeId },
  }));
  assert.equal(crossBatch.statusCode, 409);
  assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id }).status, 'discussing');
  const sentBeforeSecondAuto = sent.length;
  const ok2 = await failAttempt(app, second, attempt2);
  assert.equal(ok2.statusCode, 200, ok2.body);
  assert.equal(ok2.json().autoNo, 2);
  assert.notEqual(ok2.json().resumeId, okBody.resumeId);
  assert.equal(sent.length, sentBeforeSecondAuto, '自动成功不新增通知');
  const sentBeforeThird = sent.length;

  // 第三次：可领取但预算耗尽，失败落 failed 且只发送一次中断通知，不再扣次
  const third = await claimAuto(app);
  assert.equal(third.topic.id, id);
  assert.equal(third.topic.autoR4.used, 2);
  assert.equal(third.topic.autoR4.canSubmit, false);
  const attempt3 = attemptPayload(third, {
    attemptId: 'run-a3', archiveDigest: 'e'.repeat(64),
    source: { ...structuredClone(r4Fixture.source), kind: 'auto', eventId: ok2.json().resumeId },
  });
  const noBudget = await failAttempt(app, third, attempt3);
  assert.equal(noBudget.statusCode, 200, noBudget.body);
  assert.equal(noBudget.json().status, 'failed');
  assert.equal(noBudget.json().reason, 'budget');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome=\'queued\'', { id }).n, 2);
  assert.equal(db.get('SELECT outcome, reason FROM topic_r4_attempts WHERE topic_id=:id AND attempt_id=\'run-a3\'', { id }).reason, 'budget');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, sentBeforeThird + 2, '续做恢复一封 + 本次失败中断一封');
  assert.match(sent.at(-1).subject, /讨论中断/);
  // 管理员人工重排不增加也不重置预算
  app.topics.requeue(id, 'admin', '补充说明');
  const afterManual = await claimAuto(app);
  assert.equal(afterManual.topic.id, id);
  assert.equal(afterManual.topic.autoR4.used, 2);
  assert.equal(afterManual.topic.autoR4.canSubmit, false);
  assert.equal(afterManual.topic.autoR4.source, 'manual-r4');
  assert.ok(beforeLease.lease_token);
});

test('第四轮自动续修：评估失败原子更新失败进度与错误阶段，重放幂等；成功重置进度且无错误事件', async () => {
  const { app, db } = await makeAutoApp(['p-progress-auto']);
  const id = seedQueuedTopic(db, { publicId: 'p-progress-auto' });
  const progressPayload = (stages, extra = {}) => ({
    stages, current: 'r4', waiting: { until: '2026-12-31T00:00:00.000Z', reason: '旧等待' },
    activity: { started_at: 't', elapsed_sec: 1 }, failed: 'rev4', updated_at: 'old', ...extra,
  });
  const stageRows = (states) => [
    { key: 'r1', name: '首轮', status: 'done', summary: '保留' },
    { key: 'r4', name: '第 4 轮复审', ...states.r4 },
    { key: 'rev4', name: '第 4 轮修订', ...states.rev4 },
    { key: 'final', name: '定稿与终审', ...states.final },
  ];
  const reportProgress = async (claim, progress) => {
    const res = await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/report`, headers: worker,
      payload: { kind: 'info', stage: 'r4', message: '进度', internal: true, progress,
        generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken } });
    assert.equal(res.statusCode, 200, res.body);
  };
  const c1 = await claimAuto(app);
  assert.equal(c1.topic.id, id);
  await reportProgress(c1, progressPayload(stageRows({
    r4: { status: 'done', summary: '旧摘要' }, rev4: { status: 'done', summary: '旧摘要' }, final: { status: 'done', summary: '旧摘要' },
  })));
  const ok1 = await failAttempt(app, c1, attemptPayload(c1, { attemptId: 'prog-1', archiveDigest: '1'.repeat(64) }));
  assert.equal(ok1.statusCode, 200, ok1.body);
  assert.equal(ok1.json().status, 'queued');
  let progress = JSON.parse(db.get('SELECT progress FROM topics WHERE id=:id', { id }).progress);
  assert.equal(progress.failed, undefined);
  assert.equal(progress.activity, null);
  assert.equal(progress.waiting, null);
  assert.equal(progress.current, null);
  for (const key of ['r4', 'rev4', 'final']) {
    const row = progress.stages.find((s) => s.key === key);
    assert.equal(row.status, 'pending', key);
    assert.equal(row.summary, undefined, key);
  }
  assert.equal(progress.stages.find((s) => s.key === 'r1').summary, '保留');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='error'", { id }).n, 0);

  const c2 = await claimAuto(app);
  assert.equal(c2.topic.id, id);
  const ok2 = await failAttempt(app, c2, attemptPayload(c2, {
    attemptId: 'prog-2', archiveDigest: '2'.repeat(64),
    source: { ...structuredClone(r4Fixture.source), kind: 'auto', eventId: ok1.json().resumeId },
  }));
  assert.equal(ok2.statusCode, 200, ok2.body);
  assert.equal(ok2.json().autoNo, 2);
  const c3 = await claimAuto(app);
  assert.equal(c3.topic.id, id);
  assert.equal(c3.topic.autoR4.used, 2);
  assert.equal(c3.topic.autoR4.canSubmit, false);
  await reportProgress(c3, progressPayload(stageRows({
    r4: { status: 'done', summary: '旧摘要' }, rev4: { status: 'done', summary: '旧摘要' }, final: { status: 'done', summary: '旧摘要' },
  })));
  const attempt3 = attemptPayload(c3, {
    attemptId: 'prog-3', archiveDigest: '3'.repeat(64),
    source: { ...structuredClone(r4Fixture.source), kind: 'auto', eventId: ok2.json().resumeId },
  });
  const before = await new Promise((resolve) => setImmediate(() => resolve({
    errors: db.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='error'", { id }).n,
    blocked: db.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='review-blocked'", { id }).n,
  })));
  const failedRes = await failAttempt(app, c3, attempt3);
  assert.equal(failedRes.statusCode, 200, failedRes.body);
  assert.equal(failedRes.json().status, 'failed');
  assert.equal(failedRes.json().reason, 'budget');
  const failedTopic = db.get('SELECT progress, finished_at FROM topics WHERE id=:id', { id });
  progress = JSON.parse(failedTopic.progress);
  assert.equal(progress.failed, 'r4');
  assert.equal(progress.updated_at, failedTopic.finished_at);
  assert.equal(progress.activity, null);
  assert.equal(progress.waiting, null);
  assert.equal(progress.current, null);
  const r4Row = progress.stages.find((s) => s.key === 'r4');
  assert.equal(r4Row.status, 'failed');
  assert.equal(r4Row.summary, undefined);
  for (const key of ['rev4', 'final']) {
    const row = progress.stages.find((s) => s.key === key);
    assert.equal(row.status, 'pending', key);
    assert.equal(row.summary, undefined, key);
  }
  const errorEvent = db.get("SELECT stage, message FROM topic_events WHERE topic_id=:id AND kind='error' ORDER BY id DESC LIMIT 1", { id });
  assert.equal(errorEvent.stage, 'r4');
  assert.equal(errorEvent.message, '第四轮强席意见要求修订');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='error'", { id }).n, before.errors + 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='review-blocked'", { id }).n, before.blocked + 1);
  const replay = await failAttempt(app, c3, attempt3);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().replayed, true);
  assert.equal(replay.json().status, 'failed');
  assert.equal(replay.json().reason, 'budget');
  assert.equal(JSON.parse(db.get('SELECT progress FROM topics WHERE id=:id', { id }).progress).updated_at, failedTopic.finished_at);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='error'", { id }).n, before.errors + 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='review-blocked'", { id }).n, before.blocked + 1);
});

test('普通 fail 不把终审退回、续修隔离或空转中断误记为 r4 失败', async () => {
  for (const [stage, status, r4] of [
    ['final', 'running', 'done'], ['final', 'running', 'skipped'],
    ['resume-r4', 'running', 'pending'], ['resume-r4', 'done', 'pending'],
    ['resume-r4', 'done', 'done'], // 仅最近事件能区分历史 r4 与当前续修
  ]) {
    const { app, db, sent } = await makeApp();
    const { pid } = await submitVerified(app, sent);
    const id = app.topics.getByPublicId(pid).id;
    app.topics.approve(id, 'test');
    const claim = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
    const post = (endpoint, payload) => app.inject({
      method: 'POST', url: `/internal/worker/topics/${id}/${endpoint}`, headers: worker,
      payload: { ...payload, generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken },
    });
    const final = stage === 'final';
    const progress = {
      current: status === 'running' ? stage : null,
      stages: [
        { key: 'r4', name: '第四轮复审', status: r4 },
        { key: 'rev4', name: '第四轮修订', status: final ? r4 : 'pending' },
        { key: stage, name: stage, status },
      ],
    };
    const report = await post('report', { kind: 'stage', stage, message: '阶段状态', internal: true, progress });
    assert.equal(report.statusCode, 200, report.body);
    const before = db.get('SELECT progress FROM topics WHERE id=:id', { id }).progress;
    if (status === 'done') {
      const original = app.topics.report;
      try {
        app.topics.report = () => { throw new Error('模拟上报失败'); };
        const lost = await post('report', { kind: 'error', stage, message: '材料未变化', internal: true });
        assert.equal(lost.statusCode, 500);
      } finally {
        app.topics.report = original;
      }
    }
    const res = await post('fail', {
      message: final ? '终审要求全员复审' : '续修中断',
      reviewFailure: { stage: 'r4', substantive: true, issues: ['补证'], ...(final ? { source: 'final-review' } : {}) },
    });
    assert.equal(res.statusCode, 200, res.body);
    const failed = db.get('SELECT status, progress FROM topics WHERE id=:id', { id });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.progress, before);
    const last = (kind) => db.get('SELECT stage, message FROM topic_events WHERE topic_id=:id AND kind=:kind ORDER BY id DESC LIMIT 1', { id, kind });
    assert.notEqual(last('error').stage, 'r4');
    const blocked = JSON.parse(last('review-blocked').message);
    assert.equal(blocked.stage, 'r4');
    if (final) assert.equal(blocked.source, 'final-review');
  }
});

test('普通 fail 在 /report 返回 5xx 后仍按合规 reviewFailure 补齐失败进度与错误阶段', async () => {
  const { app, db, sent } = await makeApp();
  const { pid } = await submitVerified(app, sent);
  const id = app.topics.getByPublicId(pid).id;
  app.topics.approve(id, 'test');
  const claim = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker })).json();
  const lease = { generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken };
  const initial = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${id}/report`, headers: worker,
    payload: {
      kind: 'stage', stage: 'r4', message: '完成：第 4 轮复审（按需）', internal: true, ...lease,
      progress: {
        stages: [
          { key: 'r1', name: '第 1 轮研讨', status: 'done', summary: '保留' },
          { key: 'r4', name: '第 4 轮复审（按需）', status: 'done', summary: '旧摘要' },
          { key: 'rev4', name: '第 4 轮意见修订（按需）', status: 'pending' },
          { key: 'final', name: '定稿与 Codex 终审', status: 'pending' },
        ],
        current: null, activity: { started_at: 't', elapsed_sec: 1 },
        waiting: { until: '2030-01-01T00:00:00.000Z', reason: '旧等待' }, failed: undefined,
        updated_at: 'old',
      },
    },
  });
  assert.equal(initial.statusCode, 200, initial.body);
  const originalReport = app.topics.report;
  app.topics.report = () => { throw new Error('模拟 /report 临时失败'); };
  let failedReport;
  try {
    failedReport = await app.inject({
      method: 'POST', url: `/internal/worker/topics/${id}/report`, headers: worker,
      payload: {
        kind: 'error', stage: 'r4', message: '第 4 轮复审未达到插件法定人数', internal: true, ...lease,
        progress: {
          stages: [
            { key: 'r1', name: '第 1 轮研讨', status: 'done', summary: '保留' },
            { key: 'r4', name: '第 4 轮复审（按需）', status: 'failed' },
            { key: 'rev4', name: '第 4 轮意见修订（按需）', status: 'pending' },
            { key: 'final', name: '定稿与 Codex 终审', status: 'pending' },
          ],
          current: null, failed: 'r4', updated_at: 'new',
        },
      },
    });
  } finally {
    app.topics.report = originalReport;
  }
  assert.equal(failedReport.statusCode, 500);
  const issues = [1, 2, 3, 4, 5].map((i) => `命题 ${i}：需补充关键证据（report/report-v0.2.md:${i}）`);
  const failRes = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${id}/fail`, headers: worker,
    payload: {
      message: '第 4 轮复审（按需）未达到插件法定人数', ...lease,
      reviewFailure: {
        stage: 'r4', approvingOrigins: 1,
        strongObjections: [{ seat: 'skeptic', verdict: 'REVISE' }],
        issues, substantive: true,
      },
    },
  });
  assert.equal(failRes.statusCode, 200, failRes.body);
  const failed = db.get('SELECT status, progress, finished_at FROM topics WHERE id=:id', { id });
  assert.equal(failed.status, 'failed');
  const progress = JSON.parse(failed.progress);
  assert.equal(progress.failed, 'r4');
  assert.equal(progress.updated_at, failed.finished_at);
  assert.equal(progress.activity, null);
  assert.equal(progress.waiting, null);
  assert.equal(progress.current, null);
  const status = Object.fromEntries(progress.stages.map((row) => [row.key, row]));
  assert.equal(status.r4.status, 'failed');
  assert.equal(status.r4.summary, undefined);
  assert.equal(status.rev4.status, 'pending');
  assert.equal(status.final.status, 'pending');
  assert.equal(status.r1.summary, '保留');
  const error = db.get("SELECT stage, message FROM topic_events WHERE topic_id=:id AND kind='error' ORDER BY id DESC LIMIT 1", { id });
  assert.equal(error.stage, 'r4');
  assert.equal(error.message, '第 4 轮复审（按需）未达到插件法定人数');
  const blocked = JSON.parse(db.get("SELECT message FROM topic_events WHERE topic_id=:id AND kind='review-blocked' ORDER BY id DESC LIMIT 1", { id }).message);
  assert.equal(blocked.stage, 'r4');
  assert.equal(blocked.issues.length, 5);
  assert.equal(blocked.substantive, true);
});

test('第四轮自动续修表驱动负例：类型、来源、证据、票源、内容与阻塞项异常均不进入新路径', async () => {
  const pids = Array.from({ length: 50 }, (_, i) => `p-neg-${i}`);
  const { app, db, sent } = await makeAutoApp(pids);
  let caseIndex = 0;
  const run = async (name, mutate, expectedReason = 'evidence', setup = null) => {
    const pid = pids[caseIndex++];
    const id = seedQueuedTopic(db, { publicId: pid });
    if (setup) setup(id);
    const claim = await claimAuto(app);
    assert.equal(claim.topic.id, id, name);
    if (expectedReason === 'no-auto') {
      assert.equal(claim.topic.autoR4, undefined, name);
      assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id', { id }).n, 0, name);
      db.run("UPDATE topics SET status='failed' WHERE id=:id", { id });
      return;
    }
    const attempt = attemptPayload(claim);
    if (mutate) mutate(attempt, claim);
    const beforeAudit = db.get('SELECT COUNT(*) AS n FROM audit WHERE action=\'topic.auto_requeue\'').n;
    const res = await failAttempt(app, claim, attempt);
    assert.equal(res.statusCode, 200, `${name}: ${res.body}`);
    assert.equal(res.json().status, 'failed', name);
    assert.equal(res.json().reason, expectedReason, `${name}: ${res.json().reason}`);
    assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id }).status, 'failed', name);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome=\'failed\' AND reason=:r', { id, r: expectedReason }).n, 1, name);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM audit WHERE action=\'topic.auto_requeue\'').n, beforeAudit, name);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='resume'", { id }).n, 0, name);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(sent.at(-1).subject, /讨论中断/, name);
  };

  // 类型与冻结原值：仅 discussion + research 才协商自动取证
  await run('kind report_review', null, 'no-auto', (id) => db.run("UPDATE topics SET kind='report_review' WHERE id=:id", { id }));
  await run('type strategy', null, 'no-auto', (id) => db.run("UPDATE topics SET report_type='strategy' WHERE id=:id", { id }));
  await run('type implementation', null, 'no-auto', (id) => db.run("UPDATE topics SET report_type='implementation' WHERE id=:id", { id }));
  await run('type NULL', null, 'no-auto', (id) => db.run("UPDATE topics SET report_type=NULL WHERE id=:id", { id }));

  // 证据完整性/门禁/票源/内容
  await run('missing plugin_exit', (a) => { delete a.evidence.verdict.plugin_exit; });
  await run('plugin_exit wrong type', (a) => { a.evidence.verdict.plugin_exit = '0'; });
  await run('local quorum false', (a) => { a.evidence.verdict.local_quorum_met = false; });
  await run('collected_only true', (a) => { a.evidence.verdict.collected_only = true; });
  await run('depth quick', (a) => { a.evidence.verdict.depth = 'quick'; });
  await run('missing synthesis delivery', (a) => { a.evidence.delivery.synthesis = false; });
  await run('missing critiques delivery', (a) => { a.evidence.delivery.critiques = false; });
  await run('preparation failed', (a) => { a.evidence.preparation_failed = true; }, 'identity');
  await run('blocked before wrong', (a) => { a.evidence.blocked_before = 'r3'; }, 'identity');
  await run('strong unparsed nonempty', (a) => { a.evidence.verdict.strong_unparsed = [{ index: 1 }]; a.evidence.verdict.counts.strong_unparsed = 1; });
  await run('degraded seats nonempty', (a) => { a.evidence.verdict.degraded_seats = [{ index: 2 }]; a.evidence.verdict.counts.degraded_seats = 1; });
  await run('problems nonempty', (a) => { a.evidence.verdict.problems = ['运行问题']; a.evidence.verdict.counts.problems = 1; });
  await run('extra not_passable reason', (a) => { a.evidence.verdict.not_passable_reasons.push('交付失败'); a.evidence.verdict.counts.not_passable_reasons = 2; });
  await run('passable contradiction', (a) => { a.evidence.verdict.passable = true; });
  await run('missing strong verdict', (a) => { delete a.evidence.verdict.strong_objections[0].verdict; });
  await run('lowercase verdict', (a) => { a.evidence.verdict.strong_objections[0].verdict = 'revise'; });
  await run('filtered malformed strong item', (a) => { a.evidence.verdict.strong_objections[0].verdict = 1; });
  await run('mixed reject strong', (a) => {
    const v = a.evidence.verdict;
    v.seat_verdicts[1].critiques = 'REJECT';
    v.seat_verdicts[1].final = 'REJECT';
    v.strong_objections.push({ index: 1, seat: 'skeptic', phase: 'critiques', verdict: 'REJECT' });
    v.counts.strong_objections = 2;
  });
  await run('ordinary negative final', (a) => { a.evidence.verdict.seat_verdicts[2].final = 'REVISE'; });
  await run('duplicate seat index', (a) => { a.evidence.verdict.seat_verdicts[1].index = 0; });
  await run('wrong phase', (a) => { a.evidence.verdict.strong_objections[0].phase = 'responses'; });
  await run('approving origins mismatch', (a) => { a.evidence.verdict.approving_origins = 1; });
  await run('empty blocking', (a) => { a.evidence.verdict.blocking = []; a.evidence.verdict.counts.blocking = 0; });
  await run('worker supplemented blocking', (a) => { a.evidence.verdict.blocking[0].origin = 'worker'; });
  await run('blocking empty quote', (a) => { a.evidence.verdict.blocking[0].quote = '   '; a.evidence.verdict.blocking[0].quoteDigest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'; });
  await run('blocking verification false', (a) => { a.evidence.verdict.blocking[0].verification.targetLocated = false; });
  await run('blocking runtime material', (a) => { a.evidence.verdict.blocking[0].materialRole = 'runtime'; });
  await run('source finalReview true', (a) => { a.source.finalReview = true; }, 'source');
  await run('source event mismatch', (a) => { a.source.eventId = 99; }, 'source');
  await run('source missing explicit false', (a) => { delete a.source.finalCouncilHit; }, 'source');
  await run('old protocol missing evidence', (a) => { delete a.evidence; });
});

test('第四轮自动续修来源核对、开关关闭、取消与人工重排边界', async () => {
  const { app, db, sent } = await makeAutoApp(['p-src-manual', 'p-src-final', 'p-src-cancel']);
  const claim = async () => claimAuto(app);
  // 人工空说明 r4 续做：来源可证明为 manual-r4，允许自动续修
  const manualId = seedQueuedTopic(db, { publicId: 'p-src-manual' });
  const c1 = await claim();
  assert.equal(c1.topic.id, manualId);
  const failRes = await app.inject({ method: 'POST', url: `/internal/worker/topics/${manualId}/fail`, headers: worker,
    payload: { generation: c1.maintenanceGeneration, leaseToken: c1.leaseToken, message: '第四轮强席要求修订',
      reviewFailure: { stage: 'r4', approvingOrigins: 3, strongObjections: [{ seat: 'verifier', verdict: 'REVISE' }], issues: ['补证'], substantive: true } } });
  assert.equal(failRes.statusCode, 200);
  app.topics.requeue(manualId, 'admin', '');
  const c2 = await claim();
  assert.equal(c2.topic.id, manualId);
  assert.equal(c2.topic.autoR4.source, 'manual-r4');
  assert.equal(c2.topic.autoR4.canSubmit, true);
  assert.ok(Number.isInteger(c2.topic.resumeGuidance.id));
  const manualAttempt = attemptPayload(c2, {
    attemptId: 'run-manual-1', archiveDigest: 'f'.repeat(64),
    source: { ...structuredClone(r4Fixture.source), kind: 'manual-r4', eventId: c2.topic.resumeGuidance.id },
  });
  const autoOk = await failAttempt(app, c2, manualAttempt);
  assert.equal(autoOk.statusCode, 200, autoOk.body);
  assert.equal(autoOk.json().status, 'queued');
  db.run("UPDATE topics SET status='completed' WHERE id=:id", { id: manualId });

  // 终审退回：requeue 保留 previousFinalQueuedAt，后续再次失败也不能洗掉
  const finalId = seedQueuedTopic(db, { publicId: 'p-src-final' });
  const f1 = await claim();
  assert.equal(f1.topic.id, finalId);
  const fFail = await app.inject({ method: 'POST', url: `/internal/worker/topics/${finalId}/fail`, headers: worker,
    payload: { generation: f1.maintenanceGeneration, leaseToken: f1.leaseToken, message: '终审要求全员复审',
      reviewFailure: { stage: 'r4', source: 'final-review', substantive: true, issues: ['按终审意见修订'] } } });
  assert.equal(fFail.statusCode, 200);
  app.topics.requeue(finalId, 'admin', '');
  const f2 = await claim();
  assert.equal(f2.topic.id, finalId);
  assert.equal(f2.topic.autoR4.source, 'final-review');
  assert.equal(f2.topic.autoR4.canSubmit, false);
  assert.equal(f2.topic.resumeGuidance.previousFinalQueuedAt, c1.topic.queuedAt);
  await app.inject({ method: 'POST', url: `/internal/worker/topics/${finalId}/fail`, headers: worker,
    payload: { generation: f2.maintenanceGeneration, leaseToken: f2.leaseToken, message: '技术重试失败' } });
  app.topics.requeue(finalId, 'admin', '');
  const f3 = await claim();
  assert.equal(f3.topic.id, finalId);
  assert.equal(f3.topic.autoR4.source, 'final-review');
  assert.equal(f3.topic.autoR4.canSubmit, false);
  assert.ok(f3.topic.resumeGuidance.previousFinalQueuedAt);
  db.run("UPDATE topics SET status='completed' WHERE id=:id", { id: finalId });

  // 取消不复活；显式重排来源不明仍可人工续做但不自动
  const cancelId = seedQueuedTopic(db, { publicId: 'p-src-cancel' });
  const cc = await claim();
  assert.equal(cc.topic.id, cancelId);
  app.topics.cancel(cancelId, 'admin');
  const lateFail = await failAttempt(app, cc, attemptPayload(cc, { attemptId: 'run-cancel-late', archiveDigest: '1'.repeat(64) }));
  assert.equal(lateFail.statusCode, 409);
  assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id: cancelId }).status, 'cancelled');
  app.topics.requeue(cancelId, 'admin', '');
  const cAgain = await claim();
  assert.equal(cAgain.topic.id, cancelId);
  assert.equal(cAgain.topic.autoR4.source, 'unknown');
  assert.equal(cAgain.topic.autoR4.canSubmit, false);
  const cancelAttempt = attemptPayload(cAgain, {
    attemptId: 'run-cancel-1', archiveDigest: '2'.repeat(64),
    source: { ...structuredClone(r4Fixture.source), kind: 'unknown' },
  });
  const cancelFail = await failAttempt(app, cAgain, cancelAttempt);
  assert.equal(cancelFail.statusCode, 200);
  assert.equal(cancelFail.json().status, 'failed');
  assert.equal(cancelFail.json().reason, 'source');

  // 灰度关闭：不协商新取证、不扣次；旧人工流程照常
  const closed = await makeAutoApp([]);
  const cid = seedQueuedTopic(closed.db, { publicId: 'p-closed' });
  const closedClaim = await claimAuto(closed.app);
  assert.equal(closedClaim.topic.id, cid);
  assert.equal(closedClaim.topic.autoR4, undefined);
  const closedFail = await closed.app.inject({ method: 'POST', url: `/internal/worker/topics/${cid}/fail`, headers: worker,
    payload: { message: '普通中断', generation: closedClaim.maintenanceGeneration, leaseToken: closedClaim.leaseToken } });
  assert.equal(closedFail.statusCode, 200);
  assert.equal(closedFail.json().status, 'failed');
  assert.equal(closed.db.get('SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id', { id: cid }).n, 0);
  assert.ok(sent.length >= 0);
});

test('第四轮自动续修：终审退回信号经失败、重排与重领后持续排除', async () => {
  const { app, db } = await makeAutoApp(['p-final-flag', 'p-final-nested', 'p-final-legacy']);
  const cases = [
    { pid: 'p-final-flag', mode: 'attempt', reviewFailure: { stage: 'r4', substantive: true, finalReview: true, issues: ['按终审意见修订'] } },
    { pid: 'p-final-nested', mode: 'attempt', reviewFailure: { stage: 'r4', substantive: true, review: { source: 'final-review' }, issues: ['按终审意见修订'] } },
    { pid: 'p-final-legacy', mode: 'legacy', reviewFailure: { stage: 'r4', substantive: true, finalReview: true, issues: ['按终审意见修订'] } },
  ];
  for (let index = 0; index < cases.length; index += 1) {
    const item = cases[index];
    const id = seedQueuedTopic(db, { publicId: item.pid });
    const claim = await claimAuto(app);
    assert.equal(claim.topic.id, id, item.pid);
    let res;
    if (item.mode === 'attempt') {
      res = await failAttempt(app, claim, attemptPayload(claim, {
        attemptId: `final-${item.pid}`,
        archiveDigest: (index + 1).toString(16).padStart(64, '0'),
      }), { reviewFailure: item.reviewFailure });
      assert.equal(res.statusCode, 200, `${item.pid}: ${res.body}`);
      assert.equal(res.json().status, 'failed', item.pid);
      assert.equal(res.json().reason, 'source', item.pid);
    } else {
      res = await app.inject({
        method: 'POST', url: `/internal/worker/topics/${id}/fail`, headers: worker,
        payload: {
          generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken,
          message: '终审要求全员复审', reviewFailure: item.reviewFailure,
        },
      });
      assert.equal(res.statusCode, 200, `${item.pid}: ${res.body}`);
      assert.equal(res.json().status, 'failed', item.pid);
    }
    const blocked = db.get("SELECT message FROM topic_events WHERE topic_id=:id AND kind='review-blocked' ORDER BY id DESC LIMIT 1", { id });
    assert.equal(JSON.parse(blocked.message).source, 'final-review', item.pid);
    app.topics.requeue(id, 'admin', '');
    const next = await claimAuto(app);
    assert.equal(next.topic.id, id, item.pid);
    assert.equal(next.topic.autoR4.source, 'final-review', item.pid);
    assert.equal(next.topic.autoR4.canSubmit, false, item.pid);
    assert.ok(next.topic.resumeGuidance.previousFinalQueuedAt, item.pid);
    const techFail = await app.inject({
      method: 'POST', url: `/internal/worker/topics/${id}/fail`, headers: worker,
      payload: { generation: next.maintenanceGeneration, leaseToken: next.leaseToken, message: '技术重试失败' },
    });
    assert.equal(techFail.statusCode, 200, techFail.body);
    app.topics.requeue(id, 'admin', '');
    const again = await claimAuto(app);
    assert.equal(again.topic.id, id, item.pid);
    assert.equal(again.topic.autoR4.source, 'final-review', item.pid);
    assert.equal(again.topic.autoR4.canSubmit, false, item.pid);
    db.run("UPDATE topics SET status='completed' WHERE id=:id", { id });
  }
});

test('第四轮自动续修：r4Attempt.source 终审信号持久化为 review-blocked 并在重排/重领后持续排除', async () => {
  const cases = [
    ['finalReview', (a) => { a.source.finalReview = true; }],
    ['finalCouncilHit', (a) => { a.source.finalCouncilHit = true; }],
    ['final_council_hit 别名', (a) => { delete a.source.finalCouncilHit; a.source.final_council_hit = true; }],
    ['previousFinalQueuedAt', (a) => { a.source.previousFinalQueuedAt = true; }],
    ['hasPreviousFinalQueuedAt 别名', (a) => { delete a.source.previousFinalQueuedAt; a.source.hasPreviousFinalQueuedAt = true; }],
    ['reviewSource=final-review', (a) => { a.source.reviewSource = 'final-review'; }],
    ['嵌套 review.source=final-review', (a) => {
      delete a.source.reviewSource;
      a.source.review = { source: 'final-review' };
    }],
    ['evidence.source.finalReview', (a) => {
      a.evidence.source = { ...structuredClone(r4Fixture.source), finalReview: true };
    }],
    ['evidence.source.finalCouncilHit', (a) => {
      a.evidence.source = { ...structuredClone(r4Fixture.source), finalCouncilHit: true };
    }],
    ['finalCouncilHit 与别名冲突（保留 false 追加 true）', (a) => {
      a.source.finalCouncilHit = false;
      a.source.final_council_hit = true;
    }],
    ['finalCouncilHit 反向别名冲突', (a) => {
      a.source.finalCouncilHit = true;
      a.source.final_council_hit = false;
    }],
    ['previousFinalQueuedAt 与别名冲突（保留 false 追加 true）', (a) => {
      a.source.previousFinalQueuedAt = false;
      a.source.hasPreviousFinalQueuedAt = true;
    }],
    ['previousFinalQueuedAt 反向别名冲突', (a) => {
      a.source.previousFinalQueuedAt = true;
      a.source.hasPreviousFinalQueuedAt = false;
    }],
    ['kind=final-review', (a) => { a.source.kind = 'final-review'; }],
    ['sourceKind=final-review', (a) => {
      delete a.source.kind;
      a.source.sourceKind = 'final-review';
    }],
    ['reviewSource 与嵌套 review.source 冲突', (a) => {
      a.source.reviewSource = 'other';
      a.source.review = { source: 'final-review' };
    }],
  ];
  const pids = cases.map((_, i) => `p-attempt-final-${i}`);
  const { app, db } = await makeAutoApp(pids);
  for (let index = 0; index < cases.length; index += 1) {
    const [name, mutate] = cases[index];
    const id = seedQueuedTopic(db, { publicId: pids[index] });
    const first = await claimAuto(app);
    assert.equal(first.topic.id, id, name);
    const attempt = attemptPayload(first, {
      attemptId: `attempt-final-${index}`,
      archiveDigest: (index + 1).toString(16).padStart(64, 'a'),
    });
    mutate(attempt);
    const failed = await failAttempt(app, first, attempt);
    assert.equal(failed.statusCode, 200, `${name}: ${failed.body}`);
    assert.equal(failed.json().status, 'failed', name);
    assert.equal(failed.json().reason, 'source', name);
    const blocked = db.get("SELECT message FROM topic_events WHERE topic_id=:id AND kind='review-blocked' ORDER BY id DESC LIMIT 1", { id });
    assert.equal(JSON.parse(blocked.message).source, 'final-review', name);

    app.topics.requeue(id, 'admin', '');
    const resumed = await claimAuto(app);
    assert.equal(resumed.topic.id, id, name);
    assert.equal(resumed.topic.autoR4.source, 'final-review', name);
    assert.equal(resumed.topic.autoR4.canSubmit, false, name);
    assert.ok(resumed.topic.resumeGuidance.previousFinalQueuedAt, name);

    // 讨论中重领（轮换租约）仍不得恢复自动资格
    const reclaimed = await claimAuto(app);
    assert.equal(reclaimed.topic.id, id, name);
    assert.equal(reclaimed.topic.autoR4.source, 'final-review', name);
    assert.equal(reclaimed.topic.autoR4.canSubmit, false, name);

    const techFail = await app.inject({
      method: 'POST', url: `/internal/worker/topics/${id}/fail`, headers: worker,
      payload: { generation: reclaimed.maintenanceGeneration, leaseToken: reclaimed.leaseToken, message: '技术重试失败' },
    });
    assert.equal(techFail.statusCode, 200, `${name}: ${techFail.body}`);
    app.topics.requeue(id, 'admin', '');
    const again = await claimAuto(app);
    assert.equal(again.topic.id, id, name);
    assert.equal(again.topic.autoR4.source, 'final-review', name);
    assert.equal(again.topic.autoR4.canSubmit, false, name);
    db.run("UPDATE topics SET status='completed' WHERE id=:id", { id });
  }
});

test('第四轮自动续修事务回滚、维护期别名与兼容协商', async () => {
  const db = openDb(':memory:');
  seedR4ModelConfig(db);
  let throwAudit = true;
  const events = [];
  const audit = (actor, action, target, detail) => {
    if (throwAudit && action === 'topic.auto_requeue') throw new Error('audit inject failure');
    events.push([actor, action, target, detail]);
  };
  const discussionModels = createDiscussionModels(db, { audit });
  const topics = createTopicStore(db, { audit, discussionModels, autoR4Topics: ['p-rollback'] });
  const id = seedQueuedTopic(db, { publicId: 'p-rollback' });
  const claimed = topics.claim({ autoR4Protocol: 1 });
  assert.equal(claimed.topic.id, id);
  assert.equal(claimed.autoR4.canSubmit, true);
  const attempt = {
    ...attemptPayload({
      topic: { ...claimed.topic, publicId: claimed.topic.public_id, autoR4: claimed.autoR4 },
      maintenanceGeneration: claimed.maintenanceGeneration, leaseToken: claimed.leaseToken,
    }),
    attemptId: 'run-rollback', archiveDigest: 'a'.repeat(64),
  };
  assert.throws(() => topics.fail(id, '强席修订', {
    generation: claimed.maintenanceGeneration, leaseToken: claimed.leaseToken,
    reviewFailure: { stage: 'r4', substantive: true, strongObjections: [{ seat: 'verifier', verdict: 'REVISE' }] },
    r4Attempt: attempt,
  }), /audit inject failure/);
  assert.equal(topics.get(id).status, 'discussing');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_execution_leases WHERE topic_id=:id AND lease_token=:tok', { id, tok: claimed.leaseToken }).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome IS NULL', { id }).n, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='resume'", { id }).n, 0);
  assert.equal(topics.autoR4UsedCount(id), 0);
  throwAudit = false;
  const ok = topics.fail(id, '强席修订', {
    generation: claimed.maintenanceGeneration, leaseToken: claimed.leaseToken,
    reviewFailure: { stage: 'r4', substantive: true, strongObjections: [{ seat: 'verifier', verdict: 'REVISE' }] },
    r4Attempt: attempt,
  });
  assert.equal(ok.status, 'queued');
  assert.equal(ok.autoNo, 1);
  assert.equal(topics.autoR4UsedCount(id), 1);

  // 维护代际变化 / 维护模式：旧凭证被拒绝且无新写入
  const id2 = seedQueuedTopic(db, { publicId: 'p-maint' });
  const c2 = topics.claim({ autoR4Protocol: 1 });
  assert.equal(c2.topic.id, id2);
  assert.equal(c2.autoR4, null); // 不在灰度，不登记
  topics.setMaintenanceGate({ mode: 'maintenance' }, 'admin');
  assert.throws(() => topics.fail(id2, '维护期提交', { generation: c2.maintenanceGeneration, leaseToken: c2.leaseToken }), /系统维护中/);
  assert.equal(topics.get(id2).status, 'discussing');
  topics.setMaintenanceGate({ mode: 'normal' }, 'admin');
  assert.throws(() => topics.fail(id2, '旧代际', { generation: c2.maintenanceGeneration, leaseToken: c2.leaseToken }), /维护代际已过期/);
  assert.equal(topics.get(id2).status, 'discussing');
  db.close();

  // 旧 Worker 不抢已承诺的自动续做；新站点要求协议能力
  const { app, db: db2 } = await makeAutoApp(['p-compat']);
  const cid = seedQueuedTopic(db2, { publicId: 'p-compat' });
  const a = await claimAuto(app);
  assert.equal(a.topic.id, cid);
  // 制造一个已承诺的自动复核排队（通过成功回执后回到 queued）
  const attemptOk = attemptPayload(a, { attemptId: 'run-compat-1', archiveDigest: '3'.repeat(64) });
  const okRes = await failAttempt(app, a, attemptOk);
  assert.equal(okRes.statusCode, 200, okRes.body);
  assert.equal(db2.get('SELECT status FROM topics WHERE id=:id', { id: cid }).status, 'queued');
  const oldClaim = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2 } });
  assert.equal(oldClaim.statusCode, 200);
  assert.equal(oldClaim.json().topic, null, '旧 Worker 跳过已承诺的自动续做');
  assert.equal(db2.get('SELECT status FROM topics WHERE id=:id', { id: cid }).status, 'queued');
});

test('第四轮自动续修：快照缺失不重冻、旧 Worker 拒领、代际重领与在途技术失败人工续做', async () => {
  const { app, db } = await makeAutoApp(['p-snap', 'p-gen', 'p-tech', 'p-cancelq']);
  // 快照缺失：normal 与 validation 都不得 fresh 重建
  const snapId = seedQueuedTopic(db, { publicId: 'p-snap' });
  const s1 = await claimAuto(app);
  const sFail = await failAttempt(app, s1, attemptPayload(s1, { attemptId: 'snap-1', archiveDigest: '4'.repeat(64) }));
  assert.equal(sFail.statusCode, 200, sFail.body);
  db.run('DELETE FROM topic_model_configs WHERE topic_id = :id', { id: snapId });
  const missingNormal = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2, autoR4Protocol: 1 } });
  assert.equal(missingNormal.statusCode, 409);
  assert.match(missingNormal.json().error, /冻结模型快照/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_model_configs WHERE topic_id = :id', { id: snapId }).n, 0);
  app.topics.setMaintenanceGate({
    mode: 'validation', validationRunId: 'val-r4', allowlist: [{
      topicId: snapId, publicId: 'p-snap', configDigest: s1.topic.autoR4.configDigest,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    }],
  }, 'admin');
  const missingVal = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2, autoR4Protocol: 1 } });
  assert.equal(missingVal.statusCode, 409);
  assert.match(missingVal.json().error, /冻结模型快照/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_model_configs WHERE topic_id = :id', { id: snapId }).n, 0);
  app.topics.setMaintenanceGate({ mode: 'normal' }, 'admin');
  db.run("UPDATE topics SET status='completed' WHERE id=:id", { id: snapId });

  // 维护代际变化与旧 Worker 拒领
  const genId = seedQueuedTopic(db, { publicId: 'p-gen' });
  const g1 = await claimAuto(app);
  const g1Fail = await failAttempt(app, g1, attemptPayload(g1, { attemptId: 'gen-1', archiveDigest: '5'.repeat(64) }));
  assert.equal(g1Fail.statusCode, 200, g1Fail.body);
  const resume1 = g1Fail.json().resumeId;
  const g2 = await claimAuto(app);
  assert.equal(g2.topic.id, genId);
  assert.equal(g2.topic.autoR4.source, 'auto');
  assert.equal(g2.topic.autoR4.used, 1);
  const leaseBefore = db.get('SELECT lease_token FROM topic_execution_leases WHERE topic_id=:id', { id: genId }).lease_token;
  const oldActive = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2 } });
  assert.equal(oldActive.statusCode, 409);
  assert.equal(db.get('SELECT lease_token FROM topic_execution_leases WHERE topic_id=:id', { id: genId }).lease_token, leaseBefore, '拒绝旧 Worker 时不得轮换令牌');
  app.topics.setMaintenanceGate({ mode: 'normal' }, 'admin');
  const stale = await failAttempt(app, g2, attemptPayload(g2, {
    attemptId: 'gen-stale', archiveDigest: '6'.repeat(64),
    source: { ...structuredClone(r4Fixture.source), kind: 'auto', eventId: resume1 },
  }));
  assert.equal(stale.statusCode, 409);
  assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id: genId }).status, 'discussing');
  const g3 = await claimAuto(app);
  assert.equal(g3.topic.id, genId);
  assert.equal(g3.topic.autoR4.startEventId, g2.topic.autoR4.startEventId);
  assert.equal(g3.topic.autoR4.resumeEventId, resume1);
  assert.notEqual(g3.leaseToken, g2.leaseToken);
  const g3Ok = await failAttempt(app, g3, attemptPayload(g3, {
    attemptId: 'gen-2', archiveDigest: '7'.repeat(64),
    source: { ...structuredClone(r4Fixture.source), kind: 'auto', eventId: resume1 },
  }));
  assert.equal(g3Ok.statusCode, 200, g3Ok.body);
  assert.equal(g3Ok.json().autoNo, 2);
  db.run("UPDATE topics SET status='completed' WHERE id=:id", { id: genId });

  // 自动续做在途技术失败后，管理员空说明重排沿用原自动续做身份与预算
  const techId = seedQueuedTopic(db, { publicId: 'p-tech' });
  const t1 = await claimAuto(app);
  const t1Fail = await failAttempt(app, t1, attemptPayload(t1, { attemptId: 'tech-1', archiveDigest: '8'.repeat(64) }));
  assert.equal(t1Fail.statusCode, 200, t1Fail.body);
  const techResume = t1Fail.json().resumeId;
  const t2 = await claimAuto(app);
  assert.equal(t2.topic.id, techId);
  assert.equal(t2.topic.autoR4.source, 'auto');
  const techFail = await app.inject({ method: 'POST', url: `/internal/worker/topics/${techId}/fail`, headers: worker,
    payload: { generation: t2.maintenanceGeneration, leaseToken: t2.leaseToken, message: '网络瞬断' } });
  assert.equal(techFail.statusCode, 200);
  app.topics.requeue(techId, 'admin', '');
  const t3 = await claimAuto(app);
  assert.equal(t3.topic.id, techId);
  assert.equal(t3.topic.autoR4.source, 'auto');
  assert.equal(t3.topic.autoR4.used, 1);
  assert.equal(t3.topic.autoR4.canSubmit, true);
  assert.equal(t3.topic.resumeGuidance.stage, 'r4');
  assert.equal(t3.topic.resumeGuidance.revise, true);
  assert.equal(t3.topic.resumeGuidance.autoResumeId, techResume);
  db.run("UPDATE topics SET status='completed' WHERE id=:id", { id: techId });

  // 自动排队后取消：不复活、不扣新次数，人工重排保留已扣次数
  const cancelId = seedQueuedTopic(db, { publicId: 'p-cancelq' });
  const q1 = await claimAuto(app);
  const q1Fail = await failAttempt(app, q1, attemptPayload(q1, { attemptId: 'cancelq-1', archiveDigest: '9'.repeat(64) }));
  assert.equal(q1Fail.statusCode, 200, q1Fail.body);
  app.topics.cancel(cancelId, 'admin');
  assert.equal((await claimAuto(app)).topic, null);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome=\'queued\'', { id: cancelId }).n, 1);
  app.topics.requeue(cancelId, 'admin', '');
  const q2 = await claimAuto(app);
  assert.equal(q2.topic.id, cancelId);
  assert.equal(q2.topic.autoR4.used, 1);
  assert.equal(q2.topic.autoR4.canSubmit, false);
  assert.equal(q2.topic.autoR4.source, 'unknown');
});

test('第四轮自动续修：纯原生配置拒绝与 protocol 2 混合证明逐项负例', async () => {
  // protocol 1 纯原生与 protocol 2 全原生均不具备可信兼容派发路径：不协商、不登记
  for (const [label, config, pid] of [['v1-native', null, 'p-native-v1'], ['v2-native', defaultsV2(), 'p-native-v2']]) {
    const db = openDb(':memory:');
    if (config) {
      db.setMeta('discussion_execution_settings_v2', JSON.stringify({
        changeId: 'native-only', active: config, pending: null, inventory: null, refresh: null,
      }));
    }
    const app = buildApp({ config: { ...base, discussAutoR4Topics: [pid] }, db, mailer: { send: async () => {} } });
    await app.ready();
    apps.push({ app, db });
    const id = seedQueuedTopic(db, { publicId: pid });
    const res = await claimAuto(app);
    assert.equal(res.topic.id, id, label);
    assert.equal(res.topic.autoR4, undefined, label);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id', { id }).n, 0, label);
  }

  const pids = Array.from({ length: 32 }, (_, i) => `p-proof-neg-${i}`);
  const { app, db } = await makeAutoApp(pids);
  let caseIndex = 0;
  const proofOf = (attempt, seatId) => attempt.evidence.verdict.seat_origin_proofs.find((p) => p.seatId === seatId);
  const check = async (name, mutate) => {
    const pid = pids[caseIndex++];
    const id = seedQueuedTopic(db, { publicId: pid });
    const claim = await claimAuto(app);
    assert.equal(claim.topic.id, id, name);
    const attempt = attemptPayload(claim, {
      attemptId: `proof-neg-${caseIndex}`,
      archiveDigest: caseIndex.toString(16).padStart(64, '0'),
    });
    mutate(attempt);
    const res = await failAttempt(app, claim, attempt);
    assert.equal(res.statusCode, 200, `${name}: ${res.body}`);
    assert.equal(res.json().status, 'failed', name);
    assert.equal(res.json().reason, 'evidence', name);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome='failed'", { id }).n, 1, name);
  };

  await check('缺失 requestCorrelationIds 不抛 500', (a) => { delete proofOf(a, 'skeptic').requestCorrelationIds; });
  await check('空 requestCorrelationIds', (a) => { proofOf(a, 'skeptic').requestCorrelationIds = []; });
  await check('重复 requestCorrelationIds', (a) => {
    const p = proofOf(a, 'skeptic');
    p.requestCorrelationIds = ['sk-req-1', 'sk-req-1'];
    p.responseSha256 = p.responseSha256.slice(0, 2);
  });
  await check('空白 correlation ID', (a) => {
    const p = proofOf(a, 'skeptic');
    p.requestCorrelationIds = ['sk-req-1', '   '];
    p.responseSha256 = p.responseSha256.slice(0, 2);
  });
  await check('缺失 responseSha256', (a) => { delete proofOf(a, 'skeptic').responseSha256; });
  await check('responseSha256 数量不匹配', (a) => { proofOf(a, 'skeptic').responseSha256 = proofOf(a, 'skeptic').responseSha256.slice(0, 2); });
  await check('responseSha256 非 hex', (a) => { proofOf(a, 'skeptic').responseSha256[0] = 'not-a-digest'; });
  await check('缺失 artifactSha256', (a) => { delete proofOf(a, 'skeptic').artifactSha256; });
  await check('缺失互评产物绑定', (a) => { delete proofOf(a, 'skeptic').artifactSha256['cross-critique']; });
  await check('兼容席实际模型使用请求别名', (a) => { proofOf(a, 'skeptic').actualModel = 'deepseek-r1'; });
  await check('兼容席实际模型未知', (a) => { proofOf(a, 'skeptic').actualModel = 'deepseek-v4-pro-x'; });
  await check('缺失 modelVerified', (a) => { delete proofOf(a, 'skeptic').modelVerified; });
  await check('modelVerified 为 false', (a) => { proofOf(a, 'skeptic').modelVerified = false; });
  await check('modelVerified 为字符串', (a) => { proofOf(a, 'skeptic').modelVerified = 'true'; });
  await check('缺失 requestModel', (a) => { delete proofOf(a, 'skeptic').requestModel; });
  await check('requestModel 与冻结 binding 冲突', (a) => { proofOf(a, 'skeptic').requestModel = 'deepseek-chat'; });
  await check('缺失 expectedModel', (a) => { delete proofOf(a, 'skeptic').expectedModel; });
  await check('expectedModel 与路由映射冲突', (a) => { proofOf(a, 'skeptic').expectedModel = 'deepseek-flash'; });
  await check('跨兼容席复用请求关联 ID', (a) => {
    proofOf(a, 'skeptic').requestCorrelationIds = ['pc-req-1', 'sk-req-2', 'sk-req-3'];
  });
  await check('错误 routeRevision', (a) => { proofOf(a, 'skeptic').routeRevision = '2'; });
  await check('数字 routeRevision', (a) => { proofOf(a, 'skeptic').routeRevision = 1; });
  await check('错误 routeId', (a) => { proofOf(a, 'skeptic').routeId = 'native'; });
  await check('原生席未知来源', (a) => { proofOf(a, 'advisor').expectedOrigin = 'unknown:unknown'; });
  await check('原生席错误实际模型', (a) => { proofOf(a, 'advisor').actualModel = 'gemini-wrong'; });
  await check('原生席缺少 verified', (a) => { delete proofOf(a, 'advisor').verified; });
  await check('deep 缺失修订阶段产物绑定', (a) => {
    const v = a.evidence.verdict;
    v.depth = 'deep';
    a.evidence.delivery.revisions = true;
    for (const seat of v.seat_verdicts) { seat.revisions = seat.final; seat.final_phase = 'revisions'; }
    v.strong_objections[0].phase = 'revisions';
    v.blocking[0].phase = 'revisions';
    for (const proof of v.seat_origin_proofs) {
      if (proof.artifactSha256) proof.artifactSha256['revision-after-critique'] = 'a'.repeat(64);
    }
    delete proofOf(a, 'skeptic').artifactSha256['revision-after-critique'];
  });
  await check('强席票值类型异常', (a) => { a.evidence.verdict.strong_objections[0] = { index: 1, seat: 'skeptic', phase: 'critiques', verdict: 1 }; });
});

test('第四轮自动续修：deep 深度兼容证明正例', async () => {
  const { app, db } = await makeAutoApp(['p-deep']);
  const id = seedQueuedTopic(db, { publicId: 'p-deep' });
  const claim = await claimAuto(app);
  assert.equal(claim.topic.id, id);
  const attempt = attemptPayload(claim, { attemptId: 'deep-1', archiveDigest: 'f'.repeat(64) });
  const v = attempt.evidence.verdict;
  v.depth = 'deep';
  attempt.evidence.delivery.revisions = true;
  for (const seat of v.seat_verdicts) { seat.revisions = seat.final; seat.final_phase = 'revisions'; }
  v.strong_objections[0].phase = 'revisions';
  v.blocking[0].phase = 'revisions';
  for (const proof of v.seat_origin_proofs) {
    if (proof.artifactSha256) proof.artifactSha256['revision-after-critique'] = 'b'.repeat(64);
  }
  const res = await failAttempt(app, claim, attempt);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().status, 'queued');
  assert.equal(res.json().autoNo, 1);
});

test('第四轮自动续修：来源、终审信号与嵌套/扁平重复表示冲突均拒绝', async () => {
  const pids = Array.from({ length: 16 }, (_, i) => `p-conflict-${i}`);
  const { app, db } = await makeAutoApp(pids);
  let index = 0;
  const check = async (name, mutate, expected = 'evidence', extra = {}) => {
    const pid = pids[index++];
    const id = seedQueuedTopic(db, { publicId: pid });
    const claim = await claimAuto(app);
    assert.equal(claim.topic.id, id, name);
    const attempt = attemptPayload(claim, {
      attemptId: `conflict-${index}`,
      archiveDigest: index.toString(16).padStart(64, 'a'),
    });
    if (mutate) mutate(attempt);
    const res = await failAttempt(app, claim, attempt, extra);
    assert.equal(res.statusCode, 200, `${name}: ${res.body}`);
    assert.equal(res.json().status, 'failed', name);
    assert.equal(res.json().reason, expected, name);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome='failed'", { id }).n, 1, name);
  };
  await check('reviewSource 与嵌套 review.source 冲突', (a) => {
    a.source.reviewSource = null;
    a.source.review = { source: 'final-review' };
  }, 'source');
  await check('顶层 source 与 evidence.source 冲突', (a) => {
    a.evidence.source = { ...structuredClone(r4Fixture.source), finalReview: true };
  }, 'source');
  await check('fail 请求 reviewFailure 明确终审退回', null, 'source', {
    reviewFailure: { stage: 'r4', source: 'final-review', substantive: true, issues: ['按终审意见修订'] },
  });
  await check('嵌套 stage_status 与扁平字段冲突', (a) => {
    a.evidence.stage = { name: 'r4', status: 'failed', entered: true, blocked_before: 'rev4', preparation_failed: false };
  }, 'identity');
  await check('顶层与 verdict delivery 冲突', (a) => {
    a.evidence.verdict.delivery = { ...structuredClone(r4Fixture.evidence.delivery), critiques: false };
  });
  await check('顶层与 verdict blocking 冲突', (a) => {
    a.evidence.blocking = [{ ...structuredClone(r4Fixture.evidence.verdict.blocking[0]), requirementSummary: '另一项修订要求' }];
  });
  await check('顶层 blocking_items 与 blocking 冲突', (a) => {
    a.evidence.blocking_items = [{ ...structuredClone(r4Fixture.evidence.verdict.blocking[0]), requirementSummary: '另一项修订要求' }];
  });
  await check('顶层与 verdict counts 冲突', (a) => {
    a.evidence.counts = { ...structuredClone(r4Fixture.evidence.verdict.counts), blocking: 2 };
  });
  await check('顶层 evidence.strong_objections 与 verdict 冲突为 REJECT', (a) => {
    a.evidence.strong_objections = [{ ...structuredClone(r4Fixture.evidence.verdict.strong_objections[0]), verdict: 'REJECT' }];
  });
  await check('顶层 evidence.quorum_met 与 verdict 冲突', (a) => {
    a.evidence.quorum_met = false;
  });
  await check('顶层 evidence.required_delivery_met 与 verdict 冲突', (a) => {
    a.evidence.required_delivery_met = false;
  });
  await check('顶层 evidence.plugin_exit 与 verdict 冲突', (a) => {
    a.evidence.plugin_exit = 1;
  });
  await check('顶层 evidence.passable 与 verdict 冲突', (a) => {
    a.evidence.passable = true;
  });
});

test('第四轮自动续修：同源跨 Runner 投票席与仅非计票主持来源不满足独立票源时拒绝', async () => {
  const variant = structuredClone(r4Fixture);
  variant.frozenConfig.bindings['binding-advisor'] = {
    ...variant.frozenConfig.bindings['binding-advisor'],
    runnerType: 'agy', modelId: 'gpt-5', upstreamProviderId: null,
    originVendor: 'openai', modelFamily: 'gpt', canonicalOriginKey: 'openai:gpt',
    originAssurance: 'approved-route', routeId: null, routeRevision: null, votingPolicy: 'ordinary_optional',
  };
  variant.frozenConfig.council.seats[2] = {
    ...variant.frozenConfig.council.seats[2],
    canonicalOriginKey: 'openai:gpt', routeId: null, routeRevision: null, votingPolicy: 'ordinary_optional',
  };
  variant.evidence.verdict.seat_verdicts[2].canonicalOriginKey = 'openai:gpt';
  variant.evidence.verdict.seat_origin_proofs[2] = {
    seatId: 'advisor', seat: 'advisor', persona: 'context-manager',
    expectedOrigin: 'openai:gpt', actualModel: 'gpt-5', requestCorrelationIds: [], verified: true,
  };
  variant.evidence.verdict.approving_origins = 2;
  const { app, db } = await makeAutoAppWithConfig(variant.frozenConfig, ['p-same-origin']);
  const id = seedQueuedTopic(db, { publicId: 'p-same-origin' });
  const claim = await claimAuto(app);
  assert.equal(claim.topic.id, id);
  const attempt = attemptPayload(claim, { attemptId: 'same-origin-1', archiveDigest: 'e'.repeat(64) });
  attempt.evidence = structuredClone(variant.evidence);
  const res = await failAttempt(app, claim, attempt);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().status, 'failed');
  assert.equal(res.json().reason, 'evidence');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome='queued'", { id }).n, 0);
});

test('第四轮自动续修：前修技术失败重排保留原自动身份，已裁决失败批次转人工', async () => {
  const { app, db } = await makeAutoApp(['p-req-tech', 'p-req-adj']);
  // 自动续修在 resume-r4 技术失败时回传原复核摘要：仍沿用原自动身份与次数
  const techId = seedQueuedTopic(db, { publicId: 'p-req-tech' });
  const t1 = await claimAuto(app);
  assert.equal(t1.topic.id, techId);
  const t1Fail = await failAttempt(app, t1, attemptPayload(t1, { attemptId: 'req-tech-1', archiveDigest: '1'.repeat(64) }));
  assert.equal(t1Fail.statusCode, 200, t1Fail.body);
  const techResume = t1Fail.json().resumeId;
  const t2 = await claimAuto(app);
  assert.equal(t2.topic.id, techId);
  const origReview = t2.topic.resumeGuidance.review;
  assert.ok(origReview);
  const report = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${techId}/report`, headers: worker,
    payload: {
      kind: 'error', stage: 'resume-r4', message: '前修隔离故障', internal: true,
      progress: { current: 'resume-r4', failed: 'resume-r4' },
      generation: t2.maintenanceGeneration, leaseToken: t2.leaseToken,
    },
  });
  assert.equal(report.statusCode, 200, report.body);
  const techFail = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${techId}/fail`, headers: worker,
    payload: { generation: t2.maintenanceGeneration, leaseToken: t2.leaseToken, message: '前修隔离故障', reviewFailure: origReview },
  });
  assert.equal(techFail.statusCode, 200, techFail.body);
  app.topics.requeue(techId, 'admin', '');
  const t3 = await claimAuto(app);
  assert.equal(t3.topic.id, techId);
  assert.equal(t3.topic.autoR4.source, 'auto');
  assert.equal(t3.topic.autoR4.used, 1);
  assert.equal(t3.topic.autoR4.canSubmit, true);
  assert.equal(t3.topic.resumeGuidance.stage, 'r4');
  assert.equal(t3.topic.resumeGuidance.revise, true);
  assert.equal(t3.topic.resumeGuidance.autoResumeId, techResume);
  assert.equal(t3.topic.resumeGuidance.parentAttemptId, t1Fail.json().attemptId);
  db.run("UPDATE topics SET status='completed' WHERE id=:id", { id: techId });

  // 已裁决失败的自动批次（已结算 outcome=failed）重排不得继承旧前修身份
  const adjId = seedQueuedTopic(db, { publicId: 'p-req-adj' });
  const a1 = await claimAuto(app);
  assert.equal(a1.topic.id, adjId);
  const a1Fail = await failAttempt(app, a1, attemptPayload(a1, { attemptId: 'req-adj-1', archiveDigest: '2'.repeat(64) }));
  assert.equal(a1Fail.statusCode, 200, a1Fail.body);
  const adjResume = a1Fail.json().resumeId;
  const a2 = await claimAuto(app);
  assert.equal(a2.topic.id, adjId);
  const badAttempt = attemptPayload(a2, {
    attemptId: 'req-adj-2', archiveDigest: '3'.repeat(64),
    source: { ...structuredClone(r4Fixture.source), kind: 'auto', eventId: adjResume },
  });
  badAttempt.evidence.verdict.seat_verdicts[0].policy = 'forged'; // 证据失败并结算 failed
  const adjFail = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${adjId}/fail`, headers: worker,
    payload: { generation: a2.maintenanceGeneration, leaseToken: a2.leaseToken, message: '第四轮判定不采信', r4Attempt: badAttempt },
  });
  assert.equal(adjFail.statusCode, 200, adjFail.body);
  assert.equal(adjFail.json().status, 'failed');
  assert.equal(adjFail.json().reason, 'evidence');
  assert.equal(db.get("SELECT outcome FROM topic_r4_attempts WHERE topic_id=:id AND attempt_id='req-adj-2'", { id: adjId }).outcome, 'failed');
  app.topics.requeue(adjId, 'admin', '');
  const a3 = await claimAuto(app);
  assert.equal(a3.topic.id, adjId);
  assert.equal(a3.topic.autoR4.source, 'unknown');
  assert.equal(a3.topic.autoR4.used, 1);
  assert.equal(a3.topic.autoR4.canSubmit, false);
  assert.equal(a3.topic.resumeGuidance, null);
});

test('第四轮自动续修：已承诺续做快照身份/摘要核对与验收候选预筛', async () => {
  const pids = ['p-snap-normal', 'p-snap-pid', 'p-snap-active', 'p-val-unrelated', 'p-val-ok'];
  const { app, db } = await makeAutoApp(pids);
  const future = () => new Date(Date.now() + 3600000).toISOString();
  const altered = structuredClone(r4Fixture.frozenConfig);
  altered.bindings['binding-skeptic'].effort = 'medium';
  const alteredDigest = computeConfigDigest(altered);

  // 同 publicId 但冻结快照变为另一份有效配置：normal 与 validation 均拒绝领取，状态/租约/绑定不变
  const normalId = seedQueuedTopic(db, { publicId: 'p-snap-normal' });
  const n1 = await claimAuto(app);
  assert.equal(n1.topic.id, normalId);
  const d1 = n1.topic.autoR4.configDigest;
  assert.notEqual(d1, alteredDigest);
  const n1Fail = await failAttempt(app, n1, attemptPayload(n1, { attemptId: 'snap-normal-1', archiveDigest: '1'.repeat(64) }));
  assert.equal(n1Fail.statusCode, 200, n1Fail.body);
  db.run('UPDATE topic_model_configs SET snapshot = :s WHERE topic_id = :id', { s: JSON.stringify(altered), id: normalId });
  const nReject = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2, autoR4Protocol: 1 } });
  assert.equal(nReject.statusCode, 409, nReject.body);
  assert.match(nReject.json().error, /冻结模型快照/);
  assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id: normalId }).status, 'queued');
  assert.equal(db.get("SELECT config_digest FROM topic_r4_attempts WHERE topic_id=:id AND outcome='queued'", { id: normalId }).config_digest, d1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_execution_leases WHERE topic_id=:id', { id: normalId }).n, 0);
  app.topics.setMaintenanceGate({
    mode: 'validation', validationRunId: 'snap-val',
    allowlist: [{ topicId: normalId, publicId: 'p-snap-normal', configDigest: alteredDigest, expiresAt: future() }],
  }, 'admin');
  const vReject = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2, autoR4Protocol: 1 } });
  assert.equal(vReject.statusCode, 409, vReject.body);
  assert.match(vReject.json().error, /冻结模型快照/);
  assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id: normalId }).status, 'queued');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_execution_leases WHERE topic_id=:id', { id: normalId }).n, 0);
  app.topics.setMaintenanceGate({ mode: 'normal' }, 'admin');

  // 快照 public_id 错配：两分支均拒绝且不轮换租约/绑定
  const pidId = seedQueuedTopic(db, { publicId: 'p-snap-pid' });
  const p1 = await claimAuto(app);
  assert.equal(p1.topic.id, pidId);
  const p1Fail = await failAttempt(app, p1, attemptPayload(p1, { attemptId: 'snap-pid-1', archiveDigest: '2'.repeat(64) }));
  assert.equal(p1Fail.statusCode, 200, p1Fail.body);
  const pidDigest = p1.topic.autoR4.configDigest;
  db.run("UPDATE topic_model_configs SET public_id = 'wrong-pid' WHERE topic_id = :id", { id: pidId });
  const pidNormal = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2, autoR4Protocol: 1 } });
  assert.equal(pidNormal.statusCode, 409, pidNormal.body);
  assert.match(pidNormal.json().error, /冻结模型快照/);
  app.topics.setMaintenanceGate({
    mode: 'validation', validationRunId: 'snap-pid-val',
    allowlist: [{ topicId: pidId, publicId: 'p-snap-pid', configDigest: pidDigest, expiresAt: future() }],
  }, 'admin');
  const pidVal = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2, autoR4Protocol: 1 } });
  assert.equal(pidVal.statusCode, 409, pidVal.body);
  assert.match(pidVal.json().error, /冻结模型快照/);
  assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id: pidId }).status, 'queued');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_execution_leases WHERE topic_id=:id', { id: pidId }).n, 0);
  app.topics.setMaintenanceGate({ mode: 'normal' }, 'admin');

  // 已协商 discussing 重领时快照摘要变化：拒绝且原租约/绑定不被覆盖
  const activeId = seedQueuedTopic(db, { publicId: 'p-snap-active' });
  const act1 = await claimAuto(app);
  assert.equal(act1.topic.id, activeId);
  const activeLease = db.get('SELECT * FROM topic_execution_leases WHERE topic_id=:id', { id: activeId });
  const activeBinding = db.get('SELECT * FROM topic_r4_attempts WHERE topic_id=:id AND start_event_id=:sid', { id: activeId, sid: act1.topic.autoR4.startEventId });
  db.run('UPDATE topic_model_configs SET snapshot = :s WHERE topic_id = :id', { s: JSON.stringify(altered), id: activeId });
  const reclaim = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2, autoR4Protocol: 1 } });
  assert.equal(reclaim.statusCode, 409, reclaim.body);
  assert.match(reclaim.json().error, /冻结模型快照/);
  const afterLease = db.get('SELECT * FROM topic_execution_leases WHERE topic_id=:id', { id: activeId });
  assert.equal(afterLease.lease_token, activeLease.lease_token);
  assert.equal(afterLease.generation, activeLease.generation);
  const afterBinding = db.get('SELECT * FROM topic_r4_attempts WHERE topic_id=:id AND start_event_id=:sid', { id: activeId, sid: act1.topic.autoR4.startEventId });
  assert.equal(afterBinding.config_digest, activeBinding.config_digest);
  assert.equal(afterBinding.lease_hash, activeBinding.lease_hash);
  assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id: activeId }).status, 'discussing');
  app.topics.setMaintenanceGate({
    mode: 'validation', validationRunId: 'snap-active-val',
    allowlist: [{ topicId: activeId, publicId: 'p-snap-active', configDigest: alteredDigest, expiresAt: future() }],
  }, 'admin');
  const activeValDigest = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2, autoR4Protocol: 1 } });
  assert.equal(activeValDigest.statusCode, 409, activeValDigest.body);
  assert.match(activeValDigest.json().error, /冻结模型快照/);
  assert.equal(db.get('SELECT lease_token FROM topic_execution_leases WHERE topic_id=:id', { id: activeId }).lease_token, activeLease.lease_token);
  db.run("UPDATE topic_model_configs SET public_id = 'wrong-active' WHERE topic_id = :id", { id: activeId });
  const activeValPid = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: { modelConfigProtocol: 2, autoR4Protocol: 1 } });
  assert.equal(activeValPid.statusCode, 409, activeValPid.body);
  assert.match(activeValPid.json().error, /冻结模型快照/);
  assert.equal(db.get('SELECT lease_token FROM topic_execution_leases WHERE topic_id=:id', { id: activeId }).lease_token, activeLease.lease_token);
  assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id: activeId }).status, 'discussing');
  db.run("UPDATE topics SET status='completed' WHERE id=:id", { id: activeId });
  app.topics.setMaintenanceGate({ mode: 'normal' }, 'admin');

  // 验收队列：先按 topicId/publicId/有效期筛掉无关候选，再对匹配项检查冻结快照
  const unrelatedId = seedQueuedTopic(db, { publicId: 'p-val-unrelated' });
  const u1 = await claimAuto(app);
  assert.equal(u1.topic.id, unrelatedId);
  const u1Fail = await failAttempt(app, u1, attemptPayload(u1, { attemptId: 'snap-unrel-1', archiveDigest: '3'.repeat(64) }));
  assert.equal(u1Fail.statusCode, 200, u1Fail.body);
  const activeDigest = u1.topic.autoR4.configDigest;
  db.run('DELETE FROM topic_model_configs WHERE topic_id = :id', { id: unrelatedId });
  const okId = seedQueuedTopic(db, { publicId: 'p-val-ok', queuedAt: '2026-12-29T00:00:01.000Z' });
  app.topics.setMaintenanceGate({
    mode: 'validation', validationRunId: 'val-prefilter',
    allowlist: [{ topicId: okId, publicId: 'p-val-ok', configDigest: activeDigest, expiresAt: future() }],
  }, 'admin');
  const claimed = await claimAuto(app);
  assert.equal(claimed.topic.id, okId);
  assert.equal(claimed.validation, true);
  assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id: unrelatedId }).status, 'queued');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_model_configs WHERE topic_id=:id', { id: unrelatedId }).n, 0);
});

test('第四轮自动续修：validation active 重领校验冻结快照结构且不轮换租约或绑定', async () => {
  const { app, db } = await makeAutoApp(['p-snap-struct']);
  const future = () => new Date(Date.now() + 3600000).toISOString();
  const id = seedQueuedTopic(db, { publicId: 'p-snap-struct' });
  const claim = await claimAuto(app);
  assert.equal(claim.topic.id, id);
  const digest = claim.topic.autoR4.configDigest;
  const leaseBefore = db.get('SELECT * FROM topic_execution_leases WHERE topic_id=:id', { id });
  const bindingBefore = db.get('SELECT * FROM topic_r4_attempts WHERE topic_id=:id AND start_event_id=:sid', {
    id, sid: claim.topic.autoR4.startEventId,
  });
  assert.equal(bindingBefore.config_digest, digest);

  // 删除 configId/id 不改变配置摘要，但协议 2 结构无效
  const invalid = structuredClone(r4Fixture.frozenConfig);
  delete invalid.configId;
  delete invalid.id;
  assert.equal(computeConfigDigest(invalid), digest);
  db.run('UPDATE topic_model_configs SET snapshot = :s WHERE topic_id = :id', { s: JSON.stringify(invalid), id });
  app.topics.setMaintenanceGate({
    mode: 'validation', validationRunId: 'snap-struct-val',
    allowlist: [{ topicId: id, publicId: 'p-snap-struct', configDigest: digest, expiresAt: future() }],
  }, 'admin');
  const res = await app.inject({
    method: 'POST', url: '/internal/worker/claim', headers: worker,
    payload: { modelConfigProtocol: 2, autoR4Protocol: 1 },
  });
  assert.equal(res.statusCode, 409, res.body);
  assert.match(res.json().error, /冻结模型快照/);
  const leaseAfter = db.get('SELECT * FROM topic_execution_leases WHERE topic_id=:id', { id });
  assert.equal(leaseAfter.lease_token, leaseBefore.lease_token);
  assert.equal(leaseAfter.generation, leaseBefore.generation);
  assert.equal(leaseAfter.config_digest, digest);
  const bindingAfter = db.get('SELECT * FROM topic_r4_attempts WHERE topic_id=:id AND start_event_id=:sid', {
    id, sid: claim.topic.autoR4.startEventId,
  });
  assert.equal(bindingAfter.config_digest, bindingBefore.config_digest);
  assert.equal(bindingAfter.generation, bindingBefore.generation);
  assert.equal(bindingAfter.lease_hash, bindingBefore.lease_hash);
  assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id }).status, 'discussing');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_model_configs WHERE topic_id=:id', { id }).n, 1);
  app.topics.setMaintenanceGate({ mode: 'normal' }, 'admin');
});

test('第四轮自动续修：独立连接竞争、失败回执通知去重与灰度关闭', async () => {
  const file = join(tmp, `r4-race-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`);
  const pids = ['p-race-same', 'p-race-diff', 'p-race-fail', 'p-gray-discuss', 'p-gray-queue'];
  const { app: appA, db: dbA, sent: sentA } = await openFileAutoApp(file, pids);
  dbA.setMeta('admin_notify', JSON.stringify({
    push: { enabled: false, channel: 'cmcc' }, mail: { enabled: true, to: 'admin@example.com' },
  }));
  const sameId = seedQueuedTopic(dbA, { publicId: 'p-race-same' });
  const claimSame = await claimAuto(appA);
  assert.equal(claimSame.topic.id, sameId);
  const { app: appB, sent: sentB } = await openFileAutoApp(file, pids);

  // 两独立连接同键同载荷竞争：一份提交，另一份只读历史回执
  const attemptSame = attemptPayload(claimSame, { attemptId: 'race-same', archiveDigest: 'a'.repeat(64) });
  const sameResults = await Promise.all([
    failAttempt(appA, claimSame, attemptSame),
    failAttempt(appB, claimSame, attemptSame),
  ]);
  for (const res of sameResults) assert.equal(res.statusCode, 200, res.body);
  const sameBodies = sameResults.map((res) => res.json());
  assert.equal(sameBodies.filter((b) => b.replayed === false).length, 1);
  assert.equal(sameBodies.filter((b) => b.replayed === true).length, 1);
  assert.ok(sameBodies.every((b) => b.status === 'queued' && b.autoNo === 1 && b.resumeId === sameBodies[0].resumeId));
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome='queued'", { id: sameId }).n, 1);
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='resume'", { id: sameId }).n, 1);
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM audit WHERE action='topic.auto_requeue' AND target='p-race-same'").n, 1);
  assert.equal(dbA.get('SELECT COUNT(*) AS n FROM topic_execution_leases WHERE topic_id=:id', { id: sameId }).n, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal([...sentA, ...sentB].filter((m) => /讨论中断/.test(m.subject)).length, 0);
  dbA.run("UPDATE topics SET status='completed' WHERE id=:id", { id: sameId });

  // 两独立连接不同键不同归档竞争：仅一份成功，另一份 409
  const diffId = seedQueuedTopic(dbA, { publicId: 'p-race-diff' });
  const claimDiff = await claimAuto(appA);
  assert.equal(claimDiff.topic.id, diffId);
  const attemptDiffA = attemptPayload(claimDiff, { attemptId: 'race-diff-a', archiveDigest: 'b'.repeat(64) });
  const attemptDiffB = attemptPayload(claimDiff, { attemptId: 'race-diff-b', archiveDigest: 'c'.repeat(64) });
  const diffResults = await Promise.all([
    failAttempt(appA, claimDiff, attemptDiffA),
    failAttempt(appB, claimDiff, attemptDiffB),
  ]);
  assert.deepEqual(diffResults.map((r) => r.statusCode).sort(), [200, 409]);
  assert.equal(diffResults.find((r) => r.statusCode === 200).json().status, 'queued');
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome='queued'", { id: diffId }).n, 1);
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='resume'", { id: diffId }).n, 1);
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM audit WHERE action='topic.auto_requeue' AND target='p-race-diff'").n, 1);
  dbA.run("UPDATE topics SET status='completed' WHERE id=:id", { id: diffId });

  // 同键 failed 回执重放：另一连接只读历史 failed，不重复写事件或发送中断/管理员通知
  const failId = seedQueuedTopic(dbA, { publicId: 'p-race-fail' });
  const claimFail = await claimAuto(appA);
  assert.equal(claimFail.topic.id, failId);
  const attemptFail = attemptPayload(claimFail, { attemptId: 'race-fail', archiveDigest: 'd'.repeat(64) });
  delete attemptFail.evidence.verdict.plugin_exit;
  const firstFail = await failAttempt(appA, claimFail, attemptFail);
  assert.equal(firstFail.statusCode, 200, firstFail.body);
  assert.equal(firstFail.json().status, 'failed');
  assert.equal(firstFail.json().replayed, false);
  await new Promise((resolve) => setImmediate(resolve));
  const sentAfterFirst = sentA.length + sentB.length;
  const errorCount = dbA.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='error'", { id: failId }).n;
  const blockedCount = dbA.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='review-blocked'", { id: failId }).n;
  assert.equal([...sentA, ...sentB].filter((m) => /讨论中断/.test(m.subject) && m.to === 'auto@example.com').length, 1);
  const replayFail = await failAttempt(appB, claimFail, attemptFail);
  assert.equal(replayFail.statusCode, 200, replayFail.body);
  assert.equal(replayFail.json().status, 'failed');
  assert.equal(replayFail.json().replayed, true);
  assert.equal(replayFail.json().reason, 'evidence');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sentA.length + sentB.length, sentAfterFirst);
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='error'", { id: failId }).n, errorCount);
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id AND kind='review-blocked'", { id: failId }).n, blockedCount);
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM audit WHERE action='topic.auto_requeue' AND target='p-race-fail'").n, 0);

  // 灰度关闭：已协商 discussing 重领 only 下发禁止提交；已承诺自动续做仍可领取完成但不得再扣次
  const { app: appOff, db: dbOff } = await openFileAutoApp(file, []);
  const grayDiscussId = seedQueuedTopic(dbA, { publicId: 'p-gray-discuss' });
  const gd = await claimAuto(appA);
  assert.equal(gd.topic.id, grayDiscussId);
  const gdOff = await claimAuto(appOff);
  assert.equal(gdOff.topic.id, grayDiscussId);
  assert.equal(gdOff.topic.autoR4.source, 'first');
  assert.equal(gdOff.topic.autoR4.used, 0);
  assert.equal(gdOff.topic.autoR4.canSubmit, false);
  const gdFail = await failAttempt(appOff, gdOff, attemptPayload(gdOff, {
    attemptId: 'gray-discuss-1', archiveDigest: 'e'.repeat(64),
    configDigest: gdOff.topic.autoR4.configDigest,
  }));
  assert.equal(gdFail.statusCode, 200, gdFail.body);
  assert.equal(gdFail.json().status, 'failed');
  assert.equal(gdFail.json().reason, 'budget');
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome='queued'", { id: grayDiscussId }).n, 0);
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM audit WHERE action='topic.auto_requeue' AND target='p-gray-discuss'").n, 0);
  assert.equal(dbA.get('SELECT status FROM topics WHERE id=:id', { id: grayDiscussId }).status, 'failed');

  const grayQueueId = seedQueuedTopic(dbA, { publicId: 'p-gray-queue' });
  const gq = await claimAuto(appA);
  assert.equal(gq.topic.id, grayQueueId);
  const gqOk = await failAttempt(appA, gq, attemptPayload(gq, { attemptId: 'gray-queue-1', archiveDigest: 'f'.repeat(64) }));
  assert.equal(gqOk.statusCode, 200, gqOk.body);
  const grayResume = gqOk.json().resumeId;
  const gqOff = await claimAuto(appOff);
  assert.equal(gqOff.topic.id, grayQueueId);
  assert.equal(gqOff.topic.autoR4.source, 'auto');
  assert.equal(gqOff.topic.autoR4.used, 1);
  assert.equal(gqOff.topic.autoR4.canSubmit, false);
  const gqOffFail = await failAttempt(appOff, gqOff, attemptPayload(gqOff, {
    attemptId: 'gray-queue-2', archiveDigest: '1'.repeat(64),
    source: { ...structuredClone(r4Fixture.source), kind: 'auto', eventId: grayResume },
  }));
  assert.equal(gqOffFail.statusCode, 200, gqOffFail.body);
  assert.equal(gqOffFail.json().status, 'failed');
  assert.equal(gqOffFail.json().reason, 'budget');
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome='queued'", { id: grayQueueId }).n, 1);
  assert.equal(dbA.get("SELECT COUNT(*) AS n FROM audit WHERE action='topic.auto_requeue' AND target='p-gray-queue'").n, 1);
  assert.equal(dbA.get('SELECT status FROM topics WHERE id=:id', { id: grayQueueId }).status, 'failed');
});

test('第四轮自动续修：删除后旧回执 404，数字编号复用不继承尝试与次数', async () => {
  const { app, db } = await makeAutoApp(['p-reuse-old', 'p-reuse-new']);
  const id = seedQueuedTopic(db, { publicId: 'p-reuse-old' });
  const claim = await claimAuto(app);
  assert.equal(claim.topic.id, id);
  const attempt = attemptPayload(claim, { attemptId: 'reuse-1', archiveDigest: 'a'.repeat(64) });
  const ok = await failAttempt(app, claim, attempt);
  assert.equal(ok.statusCode, 200, ok.body);
  app.topics.remove(id, 'admin');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id', { id }).n, 0);
  const removedReplay = await failAttempt(app, claim, attempt);
  assert.equal(removedReplay.statusCode, 404, removedReplay.body);
  db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, kind, report_type, queued_at, created_at, updated_at)
    VALUES(:id, 'p-reuse-new', '复用编号', '说明', 'auto@example.com', 'queued', 'hash', 'discussion', 'research',
      '2026-12-29T00:00:01.000Z', '2026-12-29T00:00:01.000Z', '2026-12-29T00:00:01.000Z')`, { id });
  const newClaim = await claimAuto(app);
  assert.equal(newClaim.topic.id, id);
  assert.equal(newClaim.topic.autoR4.source, 'first');
  assert.equal(newClaim.topic.autoR4.used, 0);
  assert.equal(newClaim.topic.autoR4.canSubmit, true);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome IS NOT NULL", { id }).n, 0);
  const oldReplay = await failAttempt(app, newClaim, attempt);
  assert.equal(oldReplay.statusCode, 409, oldReplay.body);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id', { id }).n, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome IS NOT NULL", { id }).n, 0);
});

test('第四轮自动续修：事件/计次/删租约写入失败整体回滚且同键可重试', async () => {
  const pids = ['p-inj-event', 'p-inj-count', 'p-inj-lease'];
  const { app, db, sent } = await makeAutoApp(pids);
  const cases = [
    {
      pid: 'p-inj-event',
      trigger: "CREATE TRIGGER inj_event BEFORE INSERT ON topic_events WHEN NEW.kind='resume' BEGIN SELECT RAISE(ABORT,'inject event'); END;",
      drop: 'DROP TRIGGER inj_event',
    },
    {
      pid: 'p-inj-count',
      trigger: "CREATE TRIGGER inj_count BEFORE UPDATE ON topic_r4_attempts WHEN NEW.outcome='queued' BEGIN SELECT RAISE(ABORT,'inject settle'); END;",
      drop: 'DROP TRIGGER inj_count',
    },
    {
      pid: 'p-inj-lease',
      trigger: "CREATE TRIGGER inj_lease BEFORE DELETE ON topic_execution_leases BEGIN SELECT RAISE(ABORT,'inject lease'); END;",
      drop: 'DROP TRIGGER inj_lease',
    },
  ];
  let caseIndex = 0;
  for (const item of cases) {
    const id = seedQueuedTopic(db, { publicId: item.pid });
    const claim = await claimAuto(app);
    assert.equal(claim.topic.id, id);
    const attempt = attemptPayload(claim, {
      attemptId: `inj-${item.pid}`,
      archiveDigest: (++caseIndex).toString(16).padStart(64, '0'),
    });
    const leaseBefore = db.get('SELECT * FROM topic_execution_leases WHERE topic_id=:id', { id });
    const eventCount = db.get('SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id', { id }).n;
    const auditCount = db.get("SELECT COUNT(*) AS n FROM audit WHERE action='topic.auto_requeue'").n;
    const sentCount = sent.length;
    db.exec(item.trigger);
    const failed = await failAttempt(app, claim, attempt);
    assert.equal(failed.statusCode, 500, `${item.pid}: ${failed.body}`);
    db.exec(item.drop);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(db.get('SELECT status FROM topics WHERE id=:id', { id }).status, 'discussing', item.pid);
    const leaseAfter = db.get('SELECT * FROM topic_execution_leases WHERE topic_id=:id', { id });
    assert.equal(leaseAfter.lease_token, leaseBefore.lease_token, item.pid);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_events WHERE topic_id=:id', { id }).n, eventCount, item.pid);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome IS NULL", { id }).n, 1, item.pid);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome IS NOT NULL", { id }).n, 0, item.pid);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action='topic.auto_requeue'").n, auditCount, item.pid);
    assert.equal(sent.length, sentCount, item.pid);
    const retry = await failAttempt(app, claim, attempt);
    assert.equal(retry.statusCode, 200, `${item.pid}: ${retry.body}`);
    assert.equal(retry.json().status, 'queued', item.pid);
    assert.equal(retry.json().replayed, false, item.pid);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM topic_r4_attempts WHERE topic_id=:id AND outcome='queued'", { id }).n, 1, item.pid);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action='topic.auto_requeue'").n, auditCount + 1, item.pid);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_execution_leases WHERE topic_id=:id', { id }).n, 0, item.pid);
    db.run("UPDATE topics SET status='completed' WHERE id=:id", { id });
  }
});

test('第四轮自动续修后台：区分自动与人工、真实阶段、暂停、取消和次数用尽', async () => {
  const { app, db } = await makeAutoApp(['p-admin-auto', 'p-admin-max']);
  const id = seedQueuedTopic(db, { publicId: 'p-admin-auto' });
  const c1 = await claimAuto(app);
  assert.equal(c1.topic.id, id);
  const ok1 = await failAttempt(app, c1, attemptPayload(c1, { attemptId: 'admin-1', archiveDigest: 'a'.repeat(64) }));
  assert.equal(ok1.statusCode, 200, ok1.body);
  assert.equal(ok1.json().status, 'queued');
  const { cookie } = await adminCookie(app);
  const pageOf = async (topicId) => (await app.inject({ url: `/admin/topics/${topicId}`, cookies: { rs_sess: cookie } })).body;
  let body = await pageOf(id);
  assert.match(body, /最近入队方式：自动/);
  assert.match(body, /自动续修 1\/2 · 等待重新领取/);
  assert.match(body, /累计自动续修：1\/2/);
  assert.match(body, /强席内容类 REVISE/);
  assert.doesNotMatch(body, /最近入队方式：人工/);

  const c2 = await claimAuto(app);
  assert.equal(c2.topic.id, id);
  body = await pageOf(id);
  assert.match(body, /最近入队方式：自动/);
  assert.match(body, /续做前修订/);
  assert.doesNotMatch(body, /等待重新领取/);
  const report = (payload) => app.inject({
    method: 'POST', url: `/internal/worker/topics/${id}/report`, headers: worker,
    payload: { generation: c2.maintenanceGeneration, leaseToken: c2.leaseToken, ...payload },
  });
  let rep = await report({ kind: 'stage', stage: 'r4', message: '开始：第 4 轮复审', progress: { current: 'r4' } });
  assert.equal(rep.statusCode, 200, rep.body);
  body = await pageOf(id);
  assert.match(body, /第四轮追加复核/);
  assert.doesNotMatch(body, /续做前修订/);
  rep = await report({ kind: 'stage', stage: 'rev4', message: '开始：按第 4 轮意见修订', progress: { current: 'rev4' } });
  assert.equal(rep.statusCode, 200, rep.body);
  body = await pageOf(id);
  assert.match(body, /按第 4 轮意见修订/);
  assert.doesNotMatch(body, /续做前修订/);
  assert.doesNotMatch(body, /第四轮追加复核/);
  rep = await report({ kind: 'stage', stage: 'final', message: '开始：定稿与终审', progress: { current: 'final' } });
  assert.equal(rep.statusCode, 200, rep.body);
  body = await pageOf(id);
  assert.match(body, /定稿与 Codex 终审/);
  assert.doesNotMatch(body, /续做前修订/);
  rep = await report({
    kind: 'wait', stage: 'final', message: '等待额度',
    progress: { current: 'final', waiting: { until: new Date(Date.now() + 60000).toISOString(), reason: '等待额度' } },
  });
  assert.equal(rep.statusCode, 200, rep.body);
  body = await pageOf(id);
  assert.match(body, /已暂停 · 等待恢复/);
  assert.doesNotMatch(body, /续做前修订/);
  assert.doesNotMatch(body, /第四轮追加复核/);

  app.topics.cancel(id, 'admin');
  body = await pageOf(id);
  assert.match(body, /已取消/);
  assert.doesNotMatch(body, /等待重新领取/);
  assert.doesNotMatch(body, /续做前修订/);

  app.topics.requeue(id, 'admin', '人工接管');
  body = await pageOf(id);
  assert.match(body, /最近入队方式：人工/);
  assert.match(body, /人工接管 · 等待重新领取/);
  assert.match(body, /累计自动续修：1\/2/);
  assert.doesNotMatch(body, /自动续修 1\/2 · 等待重新领取/);
  assert.doesNotMatch(body, /最近入队方式：自动/);
  db.run("UPDATE topics SET status='completed' WHERE id=:id", { id });
  body = await pageOf(id);
  assert.match(body, /已完成/);
  assert.doesNotMatch(body, /等待重新领取/);

  // 两次成功后第三次失败：后台显示次数用尽并转人工
  const maxId = seedQueuedTopic(db, { publicId: 'p-admin-max' });
  let resumeId = null;
  for (let round = 1; round <= 2; round += 1) {
    const claimed = await claimAuto(app);
    assert.equal(claimed.topic.id, maxId);
    const attempt = attemptPayload(claimed, {
      attemptId: `admin-max-${round}`, archiveDigest: (round + 4).toString(16).padStart(64, '0'),
    });
    if (resumeId) attempt.source = { ...structuredClone(r4Fixture.source), kind: 'auto', eventId: resumeId };
    const res = await failAttempt(app, claimed, attempt);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().status, 'queued');
    resumeId = res.json().resumeId;
  }
  const third = await claimAuto(app);
  assert.equal(third.topic.id, maxId);
  const thirdAttempt = attemptPayload(third, {
    attemptId: 'admin-max-3', archiveDigest: '9'.repeat(64),
    source: { ...structuredClone(r4Fixture.source), kind: 'auto', eventId: resumeId },
  });
  const thirdFail = await failAttempt(app, third, thirdAttempt);
  assert.equal(thirdFail.statusCode, 200, thirdFail.body);
  assert.equal(thirdFail.json().status, 'failed');
  body = await pageOf(maxId);
  assert.match(body, /最近入队方式：自动/);
  assert.match(body, /累计自动续修：2\/2/);
  assert.match(body, /转人工 · 次数已用完/);
  assert.match(body, /固定原因：额度已用尽或未开启灰度/);
});

