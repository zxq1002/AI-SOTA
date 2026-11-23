// 报告更新订阅：订阅与校验、入队规则、发信循环、统一额度、退订与一键退订、开放开关、迁移
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { createSubscriptionSender } from '../src/services/subscriptions.js';
import { reportUpdateMail } from '../src/lib/subscription-mail.js';
import { undoV17 } from './helpers/undo-migrations.js';

const tmp = mkdtempSync(join(tmpdir(), 'report-sub-'));
const base = {
  siteTitle: '测试站点', siteTagline: '测试', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'pass-for-test-1',
  sessionSecret: 'secret', publishToken: 'env-token', secureCookies: false, trustProxy: false, maxUploadMB: 5, draftTtlDays: 14,
  dbPath: ':memory:', backupDir: join(tmp, 'backups'), dataDir: tmp, localConfigPath: join(tmp, 'none.json'),
};
const form = { 'content-type': 'application/x-www-form-urlencoded', host: 'reports.test' };
const apps = [];

const DOC = (v, extra = '') => `# 订阅测试报告\n\n| 项目 | 内容 |\n|---|---|\n| 版本 | ${v} |\n| 更新日期 | 2026-10-2${v.slice(-1)} |\n\n这是一段足够长的正文摘要，用于验证订阅通知流程。${extra}\n\n## 第一章\n\n内容 ${v}\n`;

// 可控的假发信器：before 钩子用于模拟慢发送或在发送过程中改变状态；fail 为真时抛出发送失败
function fakeMailer() {
  const m = {
    sent: [], fail: false, before: null,
    async send(msg) {
      if (m.before) await m.before(msg);
      if (m.fail) throw new Error('smtp down');
      m.sent.push(msg);
    },
  };
  return m;
}

async function makeApp({ mailer, extra = {}, open = true, db = openDb(':memory:') } = {}) {
  const m = mailer === null ? null : (mailer || fakeMailer());
  const app = buildApp({ config: { ...base, ...extra }, db, mailer: m });
  await app.ready();
  apps.push({ app, db });
  if (open) app.subscriptions.setOpen(true, 'test');
  return { app, db, m, subs: app.subscriptions };
}

after(async () => {
  const dbs = new Set();
  for (const { app, db } of apps) { await app.close(); dbs.add(db); }
  for (const db of dbs) { try { db.close(); } catch { /* 已关闭 */ } }
  rmSync(tmp, { recursive: true, force: true });
});

const api = (app, method, url, payload) => app.inject({ method, url, payload, headers: { authorization: 'Bearer env-token' } });
const post = (app, url, data, cookies, headers = form) => app.inject({ method: 'POST', url, headers, cookies, payload: new URLSearchParams(data).toString() });
const fromMail = (msg, re) => (msg.text.match(re) || [])[1];

async function publish(app, v, body = {}) {
  const res = await api(app, 'POST', '/api/v1/publish', { filename: `订阅测试-${v}.md`, content: DOC(v, body.extra || ''), ...body });
  assert.equal(res.statusCode, body.draft ? 202 : 200, res.body);
  return res.json();
}

async function adminCookie(app) {
  const res = await app.inject({ method: 'POST', url: '/admin/login', headers: form, payload: 'username=admin&password=pass-for-test-1' });
  const cookie = res.cookies.find((c) => c.name === 'rs_sess').value;
  const page = await app.inject({ url: '/admin', cookies: { rs_sess: cookie } });
  return { cookies: { rs_sess: cookie }, csrf: page.body.match(/name="_csrf" value="([^"]+)"/)[1] };
}

// 提交订阅并返回 sid 与邮件中的验证码
async function subscribe(app, m, slug, email, cookies) {
  const res = await post(app, `/r/${slug}/subscribe`, { email }, cookies);
  assert.equal(res.statusCode, 303, res.body);
  return { sid: res.headers.location.split('/')[2], code: fromMail(m.sent.at(-1), /验证码：(\d{6})/) };
}

async function subscribed(app, m, slug, email, cookies) {
  const s = await subscribe(app, m, slug, email, cookies);
  const v = await post(app, `/subscribe/${s.sid}/verify`, { code: s.code });
  assert.equal(v.statusCode, 200, v.body);
  assert.match(v.body, /订阅成功/);
  return s;
}

const outbox = (db) => db.all('SELECT o.*, v.seq FROM mail_outbox o JOIN versions v ON v.id = o.version_id ORDER BY o.id').map((r) => ({ ...r }));
const reportRow = (db, slug) => db.get('SELECT * FROM reports WHERE slug = :slug', { slug });
const updates = (m) => m.sent.filter((x) => /报告已更新/.test(x.subject));

// ---------------------------------------------------------------- 订阅与校验

test('订阅入口：未上架、私密、历史版本不显示或拒绝；邮箱格式与单邮箱订阅上限', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await publish(app, 'v1.1');
  const page = await app.inject({ url: `/r/${r.slug}` });
  assert.match(page.body, /订阅更新/);
  assert.doesNotMatch((await app.inject({ url: `/r/${r.slug}/v/1` })).body, /subscribe-box/, '历史版本页不显示订阅表单');

  assert.equal((await post(app, `/r/${r.slug}/subscribe`, { email: 'bad' })).statusCode, 400);
  assert.equal((await post(app, `/r/${r.slug}/subscribe`, { email: 'a@example.com' }, undefined, { ...form, origin: 'https://evil.test' })).statusCode, 403);

  // 单邮箱有效订阅上限 50
  const t = new Date().toISOString();
  for (let i = 0; i < 50; i++) {
    const rid = Number(db.run(`INSERT INTO reports(slug, source_key, title, status, visibility, created_at, updated_at)
      VALUES(:s, :s, 'x', 'published', 'public', :t, :t)`, { s: `fill-${i}`, t }).lastInsertRowid);
    db.run(`INSERT INTO report_subscriptions(public_id, report_id, email, status, created_at) VALUES(:p, :rid, 'many@example.com', 'active', :t)`, { p: `p${i}`, rid, t });
  }
  assert.equal((await post(app, `/r/${r.slug}/subscribe`, { email: 'many@example.com' })).statusCode, 429);

  db.run("UPDATE reports SET visibility = 'private' WHERE slug = :s", { s: r.slug });
  assert.equal((await post(app, `/r/${r.slug}/subscribe`, { email: 'b@example.com' })).statusCode, 404);
  db.run("UPDATE reports SET visibility = 'public', status = 'unpublished' WHERE slug = :s", { s: r.slug });
  assert.equal((await post(app, `/r/${r.slug}/subscribe`, { email: 'b@example.com' })).statusCode, 404);
  assert.equal(m.sent.length, 0, '被拒绝的请求不发信');
});

test('验证码：正确、错误、过期、超次数；已订阅邮箱重复订阅的响应与新邮箱一致且保持生效', async () => {
  const { app, db, m, subs } = await makeApp();
  const r = await publish(app, 'v1.0');
  const s = await subscribe(app, m, r.slug, 'u1@example.com');
  assert.match(m.sent[0].subject, /订阅验证码/);
  assert.doesNotMatch(m.sent[0].text, /https?:\/\/\S+subscribe/, '验证邮件不含校验链接');
  const wrong = await post(app, `/subscribe/${s.sid}/verify`, { code: s.code === '000000' ? '111111' : '000000' });
  assert.equal(wrong.statusCode, 400);
  assert.match(wrong.body, /还可以再试 4 次/);
  await post(app, `/subscribe/${s.sid}/verify`, { code: s.code });
  assert.equal(subs.getByPublicId(s.sid).status, 'active');

  // 已订阅邮箱再次订阅：同样跳转到验证码页、收到同样格式的邮件，状态保持 active
  db.run("UPDATE report_subscriptions SET verify_sent_at = '2000-01-01T00:00:00.000Z'");
  const again = await subscribe(app, m, r.slug, 'u1@example.com');
  assert.equal(again.sid, s.sid);
  assert.equal(subs.getByPublicId(s.sid).status, 'active');
  const fresh = await subscribe(app, m, r.slug, 'u2@example.com');
  assert.equal(m.sent.at(-1).subject, m.sent.at(-2).subject);
  assert.equal(m.sent.at(-1).text.replace(/\d{6}/, ''), m.sent.at(-2).text.replace(/\d{6}/, ''));

  // 过期
  db.run("UPDATE report_subscriptions SET verify_expires_at = '2000-01-01T00:00:00.000Z' WHERE public_id = :p", { p: fresh.sid });
  assert.equal((await post(app, `/subscribe/${fresh.sid}/verify`, { code: fresh.code })).statusCode, 410);
  // 超次数
  db.run("UPDATE report_subscriptions SET verify_expires_at = '2999-01-01T00:00:00.000Z', verify_attempts = 5 WHERE public_id = :p", { p: fresh.sid });
  assert.equal((await post(app, `/subscribe/${fresh.sid}/verify`, { code: fresh.code })).statusCode, 429);
});

test('重发：60 秒间隔、单条记录 5 次上限；SMTP 失败时不写库、不记账', async () => {
  const { app, db, m, subs } = await makeApp();
  const r = await publish(app, 'v1.0');
  const s = await subscribe(app, m, r.slug, 'r1@example.com');
  const quick = await post(app, `/subscribe/${s.sid}/resend`, {});
  assert.equal(quick.statusCode, 429);
  assert.match(quick.body, /秒后再重新发送/);

  db.run("UPDATE report_subscriptions SET verify_sends = 5, verify_sent_at = :t WHERE public_id = :p",
    { t: new Date(Date.now() - 120000).toISOString(), p: s.sid });
  const capped = await post(app, `/subscribe/${s.sid}/resend`, {});
  assert.equal(capped.statusCode, 429);
  assert.match(capped.body, /过于频繁/);

  const logged = db.get('SELECT COUNT(*) AS n FROM sub_mail_log').n;
  m.fail = true;
  const failed = await post(app, `/r/${r.slug}/subscribe`, { email: 'r2@example.com' });
  assert.equal(failed.statusCode, 502);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM report_subscriptions WHERE email = 'r2@example.com'").n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sub_mail_log').n, logged, '发送失败不记账');
  assert.ok(subs.getByPublicId(s.sid));
});

test('激活只设置订阅自身的 since_seq，不推进报告的 notified_seq；激活前未处理的版本不通知新订阅者', async () => {
  const { app, db, m, subs } = await makeApp();
  const r = await publish(app, 'v1.0');
  // 模拟“发布后、入队前进程退出”：直接写入新版本，不触发入队
  const draft = app.store.createDraft({ sourceName: '订阅测试-v1.1.md', raw: DOC('v1.1'), origin: 'api', actor: 't' });
  app.store.commitDraft(draft.id, { publish: true }, 't');
  assert.equal(reportRow(db, r.slug).notified_seq, 1);
  const s = await subscribed(app, m, r.slug, 'late@example.com');
  assert.equal(subs.getByPublicId(s.sid).since_seq, 2);
  assert.equal(reportRow(db, r.slug).notified_seq, 1, '激活不改报告级序号');
  subs.reconcile();
  assert.equal(outbox(db).length, 0, '激活前已存在的版本不通知新订阅者');
  assert.equal(reportRow(db, r.slug).notified_seq, 2);
});

// ---------------------------------------------------------------- 入队与内容

test('入队：新版本入队；内容不变与恢复旧版本不入队；私密改公开、--no-publish 作用于已上架报告时入队', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'q@example.com');
  await publish(app, 'v1.1');
  assert.equal(outbox(db).length, 1);
  assert.equal(outbox(db)[0].seq, 2);
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 1);

  assert.equal((await publish(app, 'v1.1')).status, 'unchanged');
  assert.equal(outbox(db).filter((o) => o.status === 'pending').length, 0);

  const admin = await adminCookie(app);
  const v1 = db.get('SELECT id FROM versions WHERE seq = 1').id;
  assert.equal((await post(app, `/admin/versions/${v1}/restore`, { _csrf: admin.csrf }, admin.cookies)).statusCode, 303);
  assert.equal(db.get('SELECT notify FROM versions WHERE seq = 3').notify, 0, '恢复旧版本不通知');
  app.subscriptions.reconcile();
  assert.equal(outbox(db).filter((o) => o.status === 'pending').length, 0);

  // 私密期间更新，改为公开时入队
  const rid = reportRow(db, r.slug).id;
  await post(app, `/admin/reports/${rid}`, { _csrf: admin.csrf, title: '订阅测试报告', visibility: 'private' }, admin.cookies);
  await publish(app, 'v1.2');
  assert.equal(outbox(db).filter((o) => o.status === 'pending').length, 0, '私密期间不入队');
  await post(app, `/admin/reports/${rid}`, { _csrf: admin.csrf, title: '订阅测试报告', visibility: 'public' }, admin.cookies);
  assert.equal(outbox(db).filter((o) => o.status === 'pending').length, 1, '改为公开后入队');
  await app.subscriptionRoutes.runSendLoop();

  // 已上架报告以 --no-publish 生成的新版本同样对读者可见，照常入队
  await publish(app, 'v1.3', { publish: false });
  assert.equal(outbox(db).filter((o) => o.status === 'pending').length, 1);
});

test('审核页“通知订阅者”：取消勾选生成静默版本；--draft --no-notify 时默认不勾选', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'rv@example.com');
  const admin = await adminCookie(app);
  const rid = reportRow(db, r.slug).id;

  const d1 = await publish(app, 'v1.1', { draft: true });
  const id1 = d1.reviewUrl.split('/').pop();
  const page1 = await app.inject({ url: `/admin/drafts/${id1}`, cookies: admin.cookies });
  assert.match(page1.body, /name="notify" value="1" checked> 通知订阅者（1 人）/);
  await post(app, `/admin/drafts/${id1}/commit`, { _csrf: admin.csrf, title: '订阅测试报告', target: String(rid), publish: '1', notify_shown: '1' }, admin.cookies);
  assert.equal(db.get('SELECT notify FROM versions WHERE seq = 2').notify, 0);
  assert.equal(outbox(db).length, 0);

  const d2 = await publish(app, 'v1.2', { draft: true, notify: false });
  const page2 = await app.inject({ url: `/admin/drafts/${d2.reviewUrl.split('/').pop()}`, cookies: admin.cookies });
  assert.match(page2.body, /name="notify" value="1" > 通知订阅者/);
});

test('暂存版本：暂存不入队；暂存期间订阅的人在上线时同样收到通知；上线时可取消通知', async () => {
  const { app, db, m, subs } = await makeApp();
  const r = await publish(app, 'v1.0');
  const rid = reportRow(db, r.slug).id;
  const early = await subscribed(app, m, r.slug, 'early@example.com');
  const stage = (v) => {
    const draft = app.store.createDraft({ sourceName: `订阅测试-${v}.md`, raw: DOC(v), actor: 't', overrides: { target: rid } });
    const res = app.store.commitDraft(draft.id, { stage: true }, 't');
    app.subscriptions.onReportChanged(rid);
    return res;
  };
  const s1 = stage('v1.1');
  assert.equal(s1.staged, true);
  assert.equal(outbox(db).length, 0, '暂存不通知');
  const late = await subscribed(app, m, r.slug, 'late@example.com');
  assert.equal(subs.getByPublicId(late.sid).since_seq, 1, '暂存版本不计入新订阅者的起点');
  assert.equal(subs.getByPublicId(early.sid).since_seq, 1);

  const admin = await adminCookie(app);
  const page = await app.inject({ url: `/admin/reports/${rid}`, cookies: admin.cookies });
  assert.match(page.body, /name="notify" value="1" checked> 通知订阅者（2 人）/);
  await post(app, `/admin/versions/${s1.version.id}/promote`, { _csrf: admin.csrf, notify_shown: '1', notify: '1' }, admin.cookies);
  assert.deepEqual(outbox(db).map((o) => o.seq), [2, 2], '两位订阅者都收到上线版本的通知');
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 2);

  const s2 = stage('v1.2');
  await post(app, `/admin/versions/${s2.version.id}/promote`, { _csrf: admin.csrf, notify_shown: '1' }, admin.cookies);
  assert.equal(db.get('SELECT notify FROM versions WHERE id = :id', { id: s2.version.id }).notify, 0);
  assert.equal(outbox(db).filter((o) => o.status === 'pending').length, 0, '取消勾选时上线不通知');
  assert.equal(reportRow(db, r.slug).notified_seq, 3);
});

test('合并：连续两个通知版本只保留一条待发记录，指向最新版本', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'mg@example.com');
  await publish(app, 'v1.1');
  await publish(app, 'v1.2');
  const rows = outbox(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].seq, 3);
});

test('静默版本遇到旧待发通知：待发记录仍指向旧版本，邮件取自该版本，notified_seq 推进', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'sl@example.com');
  await publish(app, 'v1.1', { note: '补充第二章' });
  await publish(app, 'v1.2', { notify: false, note: '修正错别字' });
  const rows = outbox(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].seq, 2);
  assert.equal(reportRow(db, r.slug).notified_seq, 3);
  await app.subscriptionRoutes.runSendLoop();
  const mail = updates(m)[0];
  assert.match(mail.subject, /v1\.1/);
  assert.match(mail.text, /更新说明：补充第二章/);
  assert.doesNotMatch(mail.text, /修正错别字/);
});

test('发布后异常重启：reconcile 补入队，重复执行不重复入队', async () => {
  const { app, db, m, subs } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'rc@example.com');
  const draft = app.store.createDraft({ sourceName: '订阅测试-v1.1.md', raw: DOC('v1.1'), origin: 'api', actor: 't' });
  app.store.commitDraft(draft.id, { publish: true }, 't');
  assert.equal(outbox(db).length, 0);
  assert.deepEqual(subs.reconcile(), { reports: 1, queued: 1 });
  assert.deepEqual(subs.reconcile(), { reports: 0, queued: 0 });
  assert.equal(outbox(db).length, 1);
});

test('私密旧版遇到公开静默新版：不新增通知，旧版本内容不出现在邮件中', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'pv@example.com');
  const admin = await adminCookie(app);
  const rid = reportRow(db, r.slug).id;
  await post(app, `/admin/reports/${rid}`, { _csrf: admin.csrf, title: '订阅测试报告', visibility: 'private' }, admin.cookies);
  await publish(app, 'v1.1', { note: '私密期间的内部版本' });
  await publish(app, 'v1.2', { notify: false });
  await post(app, `/admin/reports/${rid}`, { _csrf: admin.csrf, title: '订阅测试报告', visibility: 'public' }, admin.cookies);
  assert.equal(outbox(db).length, 0);
  assert.equal(reportRow(db, r.slug).notified_seq, 3);
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 0);
});

test('不回溯中间版本：私密期间的两个通知版本，改为公开后只入队最后一个', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'mid@example.com');
  const admin = await adminCookie(app);
  const rid = reportRow(db, r.slug).id;
  await post(app, `/admin/reports/${rid}`, { _csrf: admin.csrf, title: '订阅测试报告', visibility: 'private' }, admin.cookies);
  await publish(app, 'v1.1');
  await publish(app, 'v1.2');
  await post(app, `/admin/reports/${rid}`, { _csrf: admin.csrf, title: '订阅测试报告', visibility: 'public' }, admin.cookies);
  const rows = outbox(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].seq, 3);
});

// ---------------------------------------------------------------- 发送

// 让下一次发送停在 before 钩子里，返回“已进入发送”的信号与放行函数
function holdNextSend(m) {
  let release, entered;
  const gate = new Promise((r) => { release = r; });
  const inside = new Promise((r) => { entered = r; });
  m.before = async () => { m.before = null; entered(); await gate; };
  return { inside, release };
}

test('发送中合并新版本：按取出时的版本确认，新版本保留待下一轮；失败分支同理', async () => {
  for (const failing of [false, true]) {
    const { app, db, m } = await makeApp();
    const r = await publish(app, 'v1.0');
    await subscribed(app, m, r.slug, 'race@example.com');
    await publish(app, 'v1.1');
    const hold = holdNextSend(m);
    const loop = app.subscriptionRoutes.runSendLoop();
    await hold.inside;
    await publish(app, 'v1.2');
    m.fail = failing;
    hold.release();
    await loop;
    m.fail = false;
    let rows = outbox(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'pending');
    assert.equal(rows[0].seq, 3, '记录已合并为 v1.2，未被误标');
    assert.equal(rows[0].attempts, 0, '失败未记到新版本上');
    await app.subscriptionRoutes.runSendLoop();
    rows = outbox(db);
    assert.equal(rows[0].status, 'sent');
    assert.match(updates(m).at(-1).subject, /v1\.2/);
  }
});

test('慢发送跨越下一次定时器：第二轮直接跳过，同一记录只发送一次', async () => {
  const { app, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'slow@example.com');
  await publish(app, 'v1.1');
  const hold = holdNextSend(m);
  const first = app.subscriptionRoutes.runSendLoop();
  await hold.inside;
  assert.deepEqual(await app.subscriptionRoutes.runSendLoop(), { skipped: true, sent: 0 });
  hold.release();
  assert.equal((await first).sent, 1);
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 1);
});

test('待发期间下架再上架：不取、不删，重新上架同一版本后正常发送', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'down@example.com');
  await publish(app, 'v1.1');
  await api(app, 'POST', `/api/v1/reports/${r.slug}/status`, { status: 'unpublished' });
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 0);
  assert.equal(outbox(db)[0].status, 'pending');
  const stats = app.subscriptions.reportStats(reportRow(db, r.slug).id);
  assert.equal(stats.deferred, 1);
  await api(app, 'POST', `/api/v1/reports/${r.slug}/status`, { status: 'published' });
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 1);
});

test('批次发送中退订或下架：退订的不发送且记录删除，下架的暂缓保留', async () => {
  const { app, db, m, subs } = await makeApp();
  const r1 = await publish(app, 'v1.0');
  const r2 = (await api(app, 'POST', '/api/v1/publish', { filename: '另一份报告-v1.0.md', content: DOC('v1.0', '另一份') })).json();
  await subscribed(app, m, r1.slug, 'a@example.com');
  const b = await subscribed(app, m, r1.slug, 'b@example.com');
  await subscribed(app, m, r2.slug, 'c@example.com');
  await publish(app, 'v1.1');
  await api(app, 'POST', '/api/v1/publish', { filename: '另一份报告-v1.1.md', content: DOC('v1.1', '另一份') });
  assert.equal(outbox(db).length, 3);
  const tokenB = subs.unsubToken(subs.getByPublicId(b.sid));
  m.before = async () => {
    m.before = null;
    subs.unsubscribe(tokenB);
    app.store.setStatus(reportRow(db, r2.slug).id, 'unpublished', 't');
  };
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 1, '只有第一封发出');
  const rows = outbox(db);
  assert.equal(rows.length, 2, '退订者的记录随订阅删除');
  assert.deepEqual(rows.map((o) => o.status), ['sent', 'pending']);
  app.store.setStatus(reportRow(db, r2.slug).id, 'published', 't');
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 2);
});

test('验证码与通知争用最后额度：只有一封进入 SMTP；失败释放占用后可再用', async () => {
  const { app, db, m, subs } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'last@example.com');
  await publish(app, 'v1.1');
  // 先记几封已发通知，让总预算而不是验证码份额成为最后一封的约束
  for (let i = 0; i < 3; i++) subs.logSent('update', 'pad@example.com');
  const dayAgo = () => new Date(Date.now() - 86400000).toISOString();
  const used = subs.sentSince(dayAgo());
  const mail = fakeMailer();
  const sender = createSubscriptionSender({ subs, mailer: mail, dailyMax: used + 1, buildUpdateMail: () => ({ subject: '报告已更新', text: 't' }) });
  const hold = holdNextSend(mail);
  const a = sender.send({ kind: 'verify', email: 'x1@example.com', msg: { subject: 'v', text: 'v' } });
  await hold.inside;
  const b = await sender.send({ kind: 'verify', email: 'x2@example.com', msg: { subject: 'v', text: 'v' } });
  const c = await sender.runOnce();
  hold.release();
  assert.deepEqual(await a, { ok: true });
  assert.equal(b.reason, 'budget');
  assert.equal(c.sent, 0);
  assert.equal(mail.sent.length, 1);
  assert.equal(outbox(db)[0].status, 'pending', '额度不足时通知留在队列');

  for (let i = 0; i < 4; i++) subs.logSent('update', 'pad@example.com');
  const sender2 = createSubscriptionSender({ subs, mailer: mail, dailyMax: subs.sentSince(dayAgo()) + 1, buildUpdateMail: () => ({ subject: 's', text: 't' }) });
  mail.fail = true;
  assert.equal((await sender2.send({ kind: 'verify', email: 'x3@example.com', msg: { subject: 'v', text: 'v' } })).reason, 'smtp');
  assert.equal(sender2.inflight, 0);
  mail.fail = false;
  assert.deepEqual(await sender2.send({ kind: 'verify', email: 'x3@example.com', msg: { subject: 'v', text: 'v' } }), { ok: true });
  assert.equal((await sender2.send({ kind: 'verify', email: 'x4@example.com', msg: { subject: 'v', text: 'v' } })).reason, 'budget');
});

test('每邮箱频率：并发重发只有一次成功；首次与重发合计每小时 3 封、跨报告', async () => {
  const { app, m, subs } = await makeApp();
  const email = 'freq@example.com';
  subs.logSent('verify', email);
  subs.logSent('verify', email);
  const mail = fakeMailer();
  const sender = createSubscriptionSender({ subs, mailer: mail, dailyMax: 100, buildUpdateMail: () => ({}) });
  const hold = holdNextSend(mail);
  const p1 = sender.send({ kind: 'verify', email, msg: { subject: 'v', text: 'v' } });
  await hold.inside;
  assert.equal((await sender.send({ kind: 'verify', email, msg: { subject: 'v', text: 'v' } })).reason, 'email');
  hold.release();
  assert.deepEqual(await p1, { ok: true });
  assert.equal((await sender.send({ kind: 'verify', email, msg: { subject: 'v', text: 'v' } })).reason, 'email');

  // 经页面：第 4 封验证邮件被拒绝（跨报告合计）
  const r1 = await publish(app, 'v1.0');
  const r2 = (await api(app, 'POST', '/api/v1/publish', { filename: '另一份报告-v1.0.md', content: DOC('v1.0', '另一份') })).json();
  await subscribe(app, m, r1.slug, 'web@example.com');
  await subscribe(app, m, r2.slug, 'web@example.com');
  apps.at(-1).db.run("UPDATE report_subscriptions SET verify_sent_at = '2000-01-01T00:00:00.000Z' WHERE email = 'web@example.com'");
  await subscribe(app, m, r1.slug, 'web@example.com');
  apps.at(-1).db.run("UPDATE report_subscriptions SET verify_sent_at = '2000-01-01T00:00:00.000Z' WHERE email = 'web@example.com'");
  const fourth = await post(app, `/r/${r2.slug}/subscribe`, { email: 'web@example.com' });
  assert.equal(fourth.statusCode, 429);
  assert.match(fourth.body, /过于频繁/);
});

test('每日预算：验证邮件与通知合计；验证码最多用一半；成功才记账，失败不记账', async () => {
  const { app, db, m } = await makeApp({ extra: { subscriptionDailyMax: 4 } });
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'b1@example.com');
  m.fail = true;
  assert.equal((await post(app, `/r/${r.slug}/subscribe`, { email: 'b2@example.com' })).statusCode, 502);
  m.fail = false;
  await subscribed(app, m, r.slug, 'b2@example.com');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sub_mail_log').n, 2);
  const capped = await post(app, `/r/${r.slug}/subscribe`, { email: 'b3@example.com' });
  assert.equal(capped.statusCode, 429);
  assert.match(capped.body, /今日订阅申请已达上限/);
  await publish(app, 'v1.1');
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 2, '验证码份额用完后，通知仍可使用另一半预算');
  await publish(app, 'v1.2');
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 2, '总预算用完后通知留在队列');
  assert.equal(outbox(db).filter((o) => o.status === 'pending').length, 2);
});

test('大量订阅申请耗不尽通知预算：验证码最多占每日预算一半', async () => {
  const { app, db, m } = await makeApp({ extra: { subscriptionDailyMax: 10 } });
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'real1@example.com');
  await subscribed(app, m, r.slug, 'real2@example.com');
  // 攻击者从多个来源提交虚假邮箱：验证码达到份额（10 的一半）后一律拒绝
  const codes = [];
  for (let i = 0; i < 8; i++) {
    const res = await app.inject({ method: 'POST', url: `/r/${r.slug}/subscribe`, headers: form, remoteAddress: `198.51.100.${i + 1}`,
      payload: new URLSearchParams({ email: `fake${i}@example.com` }).toString() });
    codes.push(res.statusCode);
  }
  assert.deepEqual(codes, [303, 303, 303, 429, 429, 429, 429, 429]);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM sub_mail_log WHERE kind = 'verify'").n, 5);
  await publish(app, 'v1.1');
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 2, '真实订阅者照常收到通知');
});

test('发送失败按退避重试，第 5 次失败标记 failed', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'fail@example.com');
  await publish(app, 'v1.1');
  m.fail = true;
  const delays = [];
  for (let i = 0; i < 5; i++) {
    const before = Date.now();
    await app.subscriptionRoutes.runSendLoop();
    const o = outbox(db)[0];
    if (o.status === 'pending') delays.push(Math.round((Date.parse(o.next_at) - before) / 60000));
    db.run("UPDATE mail_outbox SET next_at = '2000-01-01T00:00:00.000Z' WHERE status = 'pending'");
  }
  assert.deepEqual(delays, [1, 5, 30, 120]);
  const o = outbox(db)[0];
  assert.equal(o.status, 'failed');
  assert.equal(o.attempts, 5);
  assert.match(o.last_error, /smtp down/);
});

// ---------------------------------------------------------------- 退订

test('退订：GET 只显示确认页；POST 退订；无效令牌返回 200；待发通知级联删除', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'un@example.com');
  await publish(app, 'v1.1');
  await app.subscriptionRoutes.runSendLoop();
  const mail = updates(m)[0];
  const url = fromMail(mail, /退订：(https:\/\/\S+)/);
  assert.equal(mail.headers['List-Unsubscribe'], `<${url}>`);
  const path = new URL(url).pathname;
  await publish(app, 'v1.2');
  assert.equal(outbox(db).filter((o) => o.status === 'pending').length, 1);

  const page = await app.inject({ url: path });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /确认退订/);
  assert.match(page.body, /u\*\*\*@e\*\*\*\.com/);
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.body, /noindex/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_subscriptions').n, 1, '打开链接不退订');

  const done = await post(app, path, {});
  assert.equal(done.statusCode, 200);
  assert.match(done.body, /已退订/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_subscriptions').n, 0);
  assert.equal(outbox(db).filter((o) => o.status === 'pending').length, 0);

  const bad = await post(app, '/unsubscribe/nope.bad', {});
  assert.equal(bad.statusCode, 200);
  assert.match(bad.body, /已退订或链接已失效/);
  assert.equal((await app.inject({ url: path })).statusCode, 200);
});

test('一键退订：不带 Origin 与 Cookie，multipart 与 urlencoded 都返回 200 且不重定向', async () => {
  const { app, db, m, subs } = await makeApp();
  const r = await publish(app, 'v1.0');
  const a = await subscribed(app, m, r.slug, 'oc1@example.com');
  const b = await subscribed(app, m, r.slug, 'oc2@example.com');
  const tokenA = subs.unsubToken(subs.getByPublicId(a.sid));
  const tokenB = subs.unsubToken(subs.getByPublicId(b.sid));
  const boundary = '----rfc8058';
  const multi = await app.inject({
    method: 'POST', url: `/unsubscribe/${tokenA}`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, host: 'reports.test' },
    payload: `--${boundary}\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--${boundary}--\r\n`,
  });
  assert.equal(multi.statusCode, 200);
  assert.equal(multi.headers.location, undefined);
  const urlenc = await app.inject({
    method: 'POST', url: `/unsubscribe/${tokenB}`, headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'reports.test' },
    payload: 'List-Unsubscribe=One-Click',
  });
  assert.equal(urlenc.statusCode, 200);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_subscriptions').n, 0);
  // 跨站来源同样处理：令牌本身是凭据
  const c = await subscribed(app, m, r.slug, 'oc3@example.com');
  const cross = await post(app, `/unsubscribe/${subs.unsubToken(subs.getByPublicId(c.sid))}`, { 'List-Unsubscribe': 'One-Click' }, undefined, { ...form, origin: 'https://mail.example' });
  assert.equal(cross.statusCode, 200);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_subscriptions').n, 0);
});

test('退订令牌：重建应用实例后仍有效；重新订阅后旧令牌失效', async () => {
  const db = openDb(':memory:');
  const first = await makeApp({ db });
  const r = await publish(first.app, 'v1.0');
  const s = await subscribed(first.app, first.m, r.slug, 'tk@example.com');
  const token = first.subs.unsubToken(first.subs.getByPublicId(s.sid));
  const second = await makeApp({ db, extra: { sessionSecret: 'rotated-secret' } });
  assert.ok(second.subs.findByToken(token), '换了会话密钥也能校验');
  assert.equal(second.subs.unsubscribe(token), true);
  const again = await subscribed(second.app, second.m, r.slug, 'tk@example.com');
  assert.notEqual(again.sid, s.sid);
  assert.equal(second.subs.findByToken(token), null);
  assert.ok(second.subs.findByToken(second.subs.unsubToken(second.subs.getByPublicId(again.sid))));
});

// ---------------------------------------------------------------- 其他

test('迁移：v16 数据库升级后 notified_seq 等于各报告最大版本序号', () => {
  const path = join(tmp, 'migration-v16.sqlite');
  let db = openDb(path);
  undoV17(db);
  db.setMeta('schema_version', '16');
  const t = new Date().toISOString();
  db.run(`INSERT INTO reports(id, slug, source_key, title, status, created_at, updated_at) VALUES(1, 'old', 'old', '旧报告', 'published', :t, :t)`, { t });
  db.run(`INSERT INTO reports(id, slug, source_key, title, created_at, updated_at) VALUES(2, 'empty', 'empty', '无版本', :t, :t)`, { t });
  for (const seq of [1, 2, 3]) db.run(`INSERT INTO versions(report_id, seq, content, html, content_sha256, created_at) VALUES(1, :seq, 'x', 'x', 'h', :t)`, { seq, t });
  db.close();
  db = openDb(path);
  try {
    assert.equal(db.getMeta('schema_version'), '27');
    assert.equal(db.get('SELECT notified_seq FROM reports WHERE id = 1').notified_seq, 3);
    assert.equal(db.get('SELECT notified_seq FROM reports WHERE id = 2').notified_seq, 0);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM versions WHERE notify = 1').n, 3);
  } finally { db.close(); }
});

test('更新通知邮件：带一键退订邮件头，主题不含换行', () => {
  const msg = reportUpdateMail({
    item: { title: '标题\r\nBcc: x@evil.test', label: 'v2\n', seq: 2, doc_date: '2026-10-24', note: '说明\n第二行' },
    reportUrl: 'https://reports.test/r/a', unsubscribeUrl: 'https://reports.test/unsubscribe/tok',
  });
  assert.doesNotMatch(msg.subject, /[\r\n]/);
  assert.match(msg.subject, /标题 Bcc: x@evil\.test/);
  assert.equal(msg.headers['List-Unsubscribe'], '<https://reports.test/unsubscribe/tok>');
  assert.equal(msg.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.match(msg.text, /更新说明：说明 第二行/);
});

test('公开订阅开关：默认关闭只对管理员开放；关闭期间已有订阅照常通知与退订；打开后读者可订阅', async () => {
  const { app, db, m, subs } = await makeApp({ open: false });
  assert.equal(subs.isOpen(), false);
  const r = await publish(app, 'v1.0');
  const anon = await app.inject({ url: `/r/${r.slug}` });
  assert.doesNotMatch(anon.body, /subscribe-box/);
  assert.equal((await post(app, `/r/${r.slug}/subscribe`, { email: 'anon@example.com' })).statusCode, 404);
  const admin = await adminCookie(app);
  const adminPage = await app.inject({ url: `/r/${r.slug}`, cookies: admin.cookies });
  assert.match(adminPage.body, /仅管理员可见（验收中）/);
  const s = await subscribe(app, m, r.slug, 'owner@example.com', admin.cookies);
  assert.equal((await post(app, `/subscribe/${s.sid}/verify`, { code: s.code })).statusCode, 200);

  await publish(app, 'v1.1');
  await app.subscriptionRoutes.runSendLoop();
  assert.equal(updates(m).length, 1, '开关关闭不暂停发信');
  const path = new URL(fromMail(updates(m)[0], /退订：(https:\/\/\S+)/)).pathname;
  assert.equal((await post(app, path, {})).statusCode, 200);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_subscriptions').n, 0);

  const saved = await post(app, '/admin/settings/subscriptions', { _csrf: admin.csrf, open: '1' }, admin.cookies);
  assert.equal(saved.statusCode, 303);
  assert.equal(subs.isOpen(), true);
  assert.match((await app.inject({ url: `/r/${r.slug}` })).body, /subscribe-box/);
  assert.match((await app.inject({ url: '/admin/settings', cookies: admin.cookies })).body, /开放公开订阅/);
});

test('未配置发信服务或有效 PUBLIC_URL 时订阅入口对所有人隐藏', async () => {
  for (const opts of [{ mailer: null }, { extra: { publicUrl: '' } }]) {
    const { app } = await makeApp(opts);
    const r = await publish(app, 'v1.0');
    const admin = await adminCookie(app);
    assert.doesNotMatch((await app.inject({ url: `/r/${r.slug}`, cookies: admin.cookies })).body, /subscribe-box/);
    assert.equal((await post(app, `/r/${r.slug}/subscribe`, { email: 'x@example.com' }, admin.cookies)).statusCode, 404);
  }
});

test('后台报告详情显示订阅者（打码）并可移除', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  await subscribed(app, m, r.slug, 'shown@example.com');
  const admin = await adminCookie(app);
  const rid = reportRow(db, r.slug).id;
  const page = await app.inject({ url: `/admin/reports/${rid}`, cookies: admin.cookies });
  assert.match(page.body, /sh\*\*\*@e\*\*\*\.com/);
  assert.doesNotMatch(page.body, /shown@example\.com/);
  const sid = db.get('SELECT id FROM report_subscriptions').id;
  assert.equal((await post(app, `/admin/reports/${rid}/subscribers/${sid}/delete`, { _csrf: admin.csrf }, admin.cookies)).statusCode, 303);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_subscriptions').n, 0);
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'subscription.remove'"));
});

// ---------------------------------------------------------------- PR #38 审查意见回归

test('审查 P1：错误次数随每次错误请求持久化，从 0 连续输错 5 次后正确验证码也被拒绝', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  const s = await subscribe(app, m, r.slug, 'p1@example.com');
  const wrong = s.code === '000000' ? '111111' : '000000';
  const hints = [];
  for (let i = 0; i < 5; i++) {
    const res = await post(app, `/subscribe/${s.sid}/verify`, { code: wrong });
    assert.equal(res.statusCode, 400);
    hints.push((res.body.match(/还可以再试 (\d) 次|验证码错误次数过多/) || [])[0]);
    assert.equal(db.get('SELECT verify_attempts AS n FROM report_subscriptions WHERE public_id = :p', { p: s.sid }).n, i + 1, '每次错误都已写入数据库');
  }
  assert.deepEqual(hints, ['还可以再试 4 次', '还可以再试 3 次', '还可以再试 2 次', '还可以再试 1 次', '验证码错误次数过多']);
  const right = await post(app, `/subscribe/${s.sid}/verify`, { code: s.code });
  assert.equal(right.statusCode, 429);
  assert.equal(db.get('SELECT status FROM report_subscriptions WHERE public_id = :p', { p: s.sid }).status, 'pending');
});

test('审查 P2：报告转私密或下架并改标题后，验证码页、结果页与退订确认页不暴露新标题，凭令牌仍可退订', async () => {
  const { app, db, m, subs } = await makeApp();
  const r = await publish(app, 'v1.0');
  const pending = await subscribe(app, m, r.slug, 'vis1@example.com');
  const active = await subscribed(app, m, r.slug, 'vis2@example.com');
  const token = subs.unsubToken(subs.getByPublicId(active.sid));
  const CANARY = 'PRIVATE_METADATA_CANARY';
  for (const change of [{ visibility: 'private' }, { status: 'unpublished' }]) {
    db.run("UPDATE reports SET visibility = 'public', status = 'published', title = '订阅测试报告' WHERE slug = :s", { s: r.slug });
    db.run(`UPDATE reports SET title = :t, ${Object.keys(change)[0]} = :v WHERE slug = :s`, { t: CANARY, v: Object.values(change)[0], s: r.slug });
    const pages = [
      await app.inject({ url: `/subscribe/${pending.sid}` }),
      await post(app, `/subscribe/${pending.sid}/verify`, { code: pending.code === '000000' ? '111111' : '000000' }),
      await app.inject({ url: `/subscribe/${active.sid}` }),
      await app.inject({ url: `/unsubscribe/${token}` }),
    ];
    for (const p of pages) assert.doesNotMatch(p.body, new RegExp(CANARY), `${Object.keys(change)[0]}：${p.statusCode}`);
    assert.match(pages[3].body, /确认退订/);
  }
  const ok = await post(app, `/subscribe/${pending.sid}/verify`, { code: pending.code });
  assert.equal(ok.statusCode, 200);
  assert.doesNotMatch(ok.body, new RegExp(CANARY), '成功页同样不暴露');
  assert.equal((await post(app, `/unsubscribe/${token}`, {})).statusCode, 200);
  assert.equal(subs.getByPublicId(active.sid), null, '报告不可见时凭令牌仍可退订');
});

test('审查 P2：在途重发遇到退订，不会以原标识复活记录；重新订阅生成新标识，旧令牌始终失效', async () => {
  const { app, db, m, subs } = await makeApp();
  const r = await publish(app, 'v1.0');
  const a = await subscribed(app, m, r.slug, 'revive@example.com');
  const oldToken = subs.unsubToken(subs.getByPublicId(a.sid));
  db.run("UPDATE report_subscriptions SET verify_sent_at = '2000-01-01T00:00:00.000Z'");
  // 已生效订阅不能经 sid 重发（见第三轮 P2），同一竞态可经报告页以同一邮箱再次申请触发
  const hold = holdNextSend(m);
  const resend = post(app, `/r/${r.slug}/subscribe`, { email: 'revive@example.com' });
  await hold.inside;
  assert.equal(subs.unsubscribe(oldToken), true);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_subscriptions').n, 0);
  hold.release();
  const res = await resend;
  assert.equal(res.statusCode, 409);
  assert.match(res.body, /订阅申请已失效/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM report_subscriptions').n, 0, '旧请求没有复活记录');
  assert.equal(subs.getByPublicId(a.sid), null);

  db.run('DELETE FROM sub_mail_log');
  const again = await subscribed(app, m, r.slug, 'revive@example.com');
  assert.notEqual(again.sid, a.sid, '重新订阅生成新标识');
  assert.equal(subs.findByToken(oldToken), null);
  assert.equal(subs.unsubscribe(oldToken), false);
  assert.equal(subs.getByPublicId(again.sid).status, 'active', '旧令牌删不掉新的有效订阅');
});

test('审查 P2：同报告同邮箱并发发码只发一封，另一请求不覆盖有效验证码（首次申请与重发）', async () => {
  const { app, db, m } = await makeApp();
  const r = await publish(app, 'v1.0');
  // 首次申请：两个相同请求并发
  let hold = holdNextSend(m);
  const first = post(app, `/r/${r.slug}/subscribe`, { email: 'dup@example.com' });
  await hold.inside;
  const second = await post(app, `/r/${r.slug}/subscribe`, { email: 'dup@example.com' });
  hold.release();
  assert.equal((await first).statusCode, 303);
  assert.equal(second.statusCode, 429);
  assert.match(second.body, /验证码正在发送/);
  assert.equal(m.sent.length, 1);
  const sid = (await first).headers.location.split('/')[2];
  const code = fromMail(m.sent[0], /验证码：(\d{6})/);

  // 重发：已过 60 秒间隔、每小时额度充足时，两个重发并发也只发一封
  db.run("UPDATE report_subscriptions SET verify_sent_at = '2000-01-01T00:00:00.000Z'");
  db.run('DELETE FROM sub_mail_log');
  hold = holdNextSend(m);
  const r1 = post(app, `/subscribe/${sid}/resend`, {});
  await hold.inside;
  const r2 = await post(app, `/subscribe/${sid}/resend`, {});
  hold.release();
  assert.equal((await r1).statusCode, 303);
  assert.equal(r2.statusCode, 429);
  assert.equal(m.sent.length, 2);
  const newest = fromMail(m.sent[1], /验证码：(\d{6})/);
  if (newest !== code) assert.equal((await post(app, `/subscribe/${sid}/verify`, { code })).statusCode, 400, '旧验证码已被最新一封替换');
  assert.equal((await post(app, `/subscribe/${sid}/verify`, { code: newest })).statusCode, 200, '最后发出的验证码有效');

  // 发送失败后释放占用，可立即再次申请
  m.fail = true;
  assert.equal((await post(app, `/r/${r.slug}/subscribe`, { email: 'dup2@example.com' })).statusCode, 502);
  m.fail = false;
  assert.equal((await post(app, `/r/${r.slug}/subscribe`, { email: 'dup2@example.com' })).statusCode, 303);
});

test('审查 P2：激活时复核有效订阅上限，49 条有效订阅后两个待验证申请只能激活一个', async () => {
  const { app, db, m } = await makeApp();
  const t = new Date().toISOString();
  for (let i = 0; i < 49; i++) {
    const rid = Number(db.run(`INSERT INTO reports(slug, source_key, title, status, visibility, created_at, updated_at)
      VALUES(:s, :s, 'x', 'published', 'public', :t, :t)`, { s: `cap-${i}`, t }).lastInsertRowid);
    db.run(`INSERT INTO report_subscriptions(public_id, report_id, email, status, created_at) VALUES(:p, :rid, 'cap@example.com', 'active', :t)`, { p: `c${i}`, rid, t });
  }
  const ra = await publish(app, 'v1.0');
  const rb = (await api(app, 'POST', '/api/v1/publish', { filename: '另一份报告-v1.0.md', content: DOC('v1.0', '另一份') })).json();
  const a = await subscribe(app, m, ra.slug, 'cap@example.com');
  const b = await subscribe(app, m, rb.slug, 'cap@example.com');
  assert.equal((await post(app, `/subscribe/${a.sid}/verify`, { code: a.code })).statusCode, 200);
  const second = await post(app, `/subscribe/${b.sid}/verify`, { code: b.code });
  assert.equal(second.statusCode, 429);
  assert.match(second.body, /最多订阅 50 篇/);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM report_subscriptions WHERE email = 'cap@example.com' AND status = 'active'").n, 50);
  assert.equal(db.get('SELECT status FROM report_subscriptions WHERE public_id = :p', { p: b.sid }).status, 'pending');
});

test('审查（第三轮）P2：已生效且无待校验验证码的订阅不能凭 sid（可由退订令牌得到）触发重发', async () => {
  const { app, db, m, subs } = await makeApp();
  const r = await publish(app, 'v1.0');
  const s = await subscribed(app, m, r.slug, 'noresend@example.com');
  const token = subs.unsubToken(subs.getByPublicId(s.sid));
  const sid = token.slice(0, token.lastIndexOf('.'));
  assert.equal(sid, s.sid);
  db.run("UPDATE report_subscriptions SET verify_sent_at = '2000-01-01T00:00:00.000Z'");
  const before = m.sent.length;
  const res = await post(app, `/subscribe/${sid}/resend`, {});
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /订阅已生效/);
  assert.equal(m.sent.length, before, '没有发出验证邮件');
  assert.equal(subs.getByPublicId(sid).verify_code_hash, null);
});

test('审查（第三轮）P3：--draft --no-notify 在审核页未显示勾选框时仍生成静默版本', async () => {
  const { app, db } = await makeApp();
  const r = await publish(app, 'v1.0');
  const admin = await adminCookie(app);
  const rid = reportRow(db, r.slug).id;
  const d = await publish(app, 'v1.1', { draft: true, notify: false });
  const id = d.reviewUrl.split('/').pop();
  const page = await app.inject({ url: `/admin/drafts/${id}`, cookies: admin.cookies });
  assert.doesNotMatch(page.body, /name="notify_shown"/, '暂无订阅者时不显示勾选框');
  await post(app, `/admin/drafts/${id}/commit`, { _csrf: admin.csrf, title: '订阅测试报告', target: String(rid), publish: '1' }, admin.cookies);
  assert.equal(db.get('SELECT notify FROM versions WHERE seq = 2').notify, 0);
  // 未带 --no-notify 的待审稿在同样情况下仍默认通知
  const d2 = await publish(app, 'v1.2', { draft: true });
  await post(app, `/admin/drafts/${d2.reviewUrl.split('/').pop()}/commit`, { _csrf: admin.csrf, title: '订阅测试报告', target: String(rid), publish: '1' }, admin.cookies);
  assert.equal(db.get('SELECT notify FROM versions WHERE seq = 3').notify, 1);
});

test('审查（第三轮）P3：申请后、校验前报告转私密并更新，恢复公开时通知该订阅者', async () => {
  const { app, db, m, subs } = await makeApp();
  const r = await publish(app, 'v1.0');
  const s = await subscribe(app, m, r.slug, 'gap@example.com');
  const admin = await adminCookie(app);
  const rid = reportRow(db, r.slug).id;
  await post(app, `/admin/reports/${rid}`, { _csrf: admin.csrf, title: '订阅测试报告', visibility: 'private' }, admin.cookies);
  await publish(app, 'v1.1', { note: '私密期间的更新' });
  assert.equal((await post(app, `/subscribe/${s.sid}/verify`, { code: s.code })).statusCode, 200);
  assert.equal(subs.getByPublicId(s.sid).since_seq, 1, '报告不可见时取 notified_seq');
  await post(app, `/admin/reports/${rid}`, { _csrf: admin.csrf, title: '订阅测试报告', visibility: 'public' }, admin.cookies);
  const rows = outbox(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].seq, 2);
  await app.subscriptionRoutes.runSendLoop();
  assert.match(updates(m)[0].text, /更新说明：私密期间的更新/);
});
