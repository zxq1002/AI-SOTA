// 人工预研材料（Issue #334 站点侧）：校验、迁移、审批生命周期、隐私边界与 Worker 接口隔离
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { UserError } from '../src/services/store.js';
import { undoV32, undoV31 } from './helpers/undo-migrations.js';
import { preResearchSummaryPanel } from '../src/views/admin-topics.js';
import {
  PRE_RESEARCH_MAX_BYTES,
  PRE_RESEARCH_PREVIEW_CHARS,
  buildPreResearchPreview,
  normalizePreResearchText,
  validatePreResearchInput,
} from '../src/lib/pre-research.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'report-pre-research-'));
const base = {
  siteTitle: '测试站点', siteTagline: '测试', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'pass-for-test-1',
  sessionSecret: 'secret', secureCookies: false, maxUploadMB: 5, draftTtlDays: 14, workerToken: 'worker-token-test',
  dbPath: ':memory:', backupDir: join(tmp, 'backups'), dataDir: tmp, localConfigPath: join(tmp, 'none.json'),
};
const form = { 'content-type': 'application/x-www-form-urlencoded', host: 'reports.test' };
const workerHeaders = { authorization: 'Bearer worker-token-test', host: 'reports.test' };
const apps = [];

async function makeApp({ mailer, extra = {}, capturePush = false } = {}) {
  const db = openDb(':memory:');
  const sent = [];
  const pushed = [];
  const logs = [];
  const m = mailer === null ? null : (mailer || { send: async (msg) => { sent.push(msg); } });
  const p = capturePush ? { send: async (msg) => { pushed.push(msg); return { serial: 'ok' }; } } : null;
  const app = buildApp({
    config: { ...base, ...extra }, db, mailer: m, pusher: p,
    logger: { level: 'trace', stream: { write: (line) => logs.push(String(line)) } },
  });
  await app.ready();
  apps.push({ app, db });
  return { app, db, sent, pushed, logs };
}

after(async () => {
  for (const { app, db } of apps) { await app.close(); db.close(); }
  rmSync(tmp, { recursive: true, force: true });
});

async function adminCookie(app) {
  const res = await app.inject({ method: 'POST', url: '/admin/login', headers: form, payload: 'username=admin&password=pass-for-test-1' });
  const cookie = res.cookies.find((c) => c.name === 'rs_sess').value;
  const page = await app.inject({ url: '/admin', cookies: { rs_sess: cookie } });
  return { cookie, csrf: page.body.match(/name="_csrf" value="([^"]+)"/)[1] };
}

const post = (app, url, data, cookies, options = {}) => app.inject({
  method: 'POST', url, headers: form, cookies, payload: new URLSearchParams(data).toString(), ...options,
});
const fromMail = (msg, re) => (msg.text.match(re) || [])[1];

async function submitVerified(app, sent, { title = '预研测试议题', email = 'user@example.com', remoteAddress, ...extra } = {}) {
  const injectOptions = remoteAddress ? { remoteAddress } : {};
  const res = await post(app, '/topics', { title, body: '背景与问题说明', email, ...extra }, undefined, injectOptions);
  assert.equal(res.statusCode, 303);
  const pid = res.headers.location.split('/')[2];
  const msg = sent[sent.length - 1];
  const code = fromMail(msg, /验证码：(\d{6})/);
  const access = fromMail(msg, /访问码：([A-Z0-9-]+)/);
  const v = await post(app, `/topics/${pid}/verify`, { code }, undefined, injectOptions);
  assert.equal(v.statusCode, 303);
  return { pid, access, grant: v.cookies.find((c) => c.name.startsWith('rs_t') && c.name !== 'rs_tnew') };
}

const topicRow = (db, pid) => db.get('SELECT * FROM topics WHERE public_id = :pid', { pid });
const preCount = (db, id) => db.get('SELECT COUNT(*) AS n FROM topic_pre_research WHERE topic_id = :id', { id }).n;

function exactSizedContent(target = PRE_RESEARCH_MAX_BYTES, prefix = '# 人工预研 PRERESEARCH_BOUNDARY_334\n\n中文开头\t制表\r\n普通行\r继续\n') {
  const normalizedPrefix = normalizePreResearchText(prefix);
  const remaining = target - Buffer.byteLength(normalizedPrefix, 'utf8');
  assert.ok(remaining >= 0);
  const raw = prefix + 'a'.repeat(remaining);
  const normalized = normalizePreResearchText(raw);
  assert.equal(Buffer.byteLength(normalized, 'utf8'), target);
  return { raw, normalized, sha256: createHash('sha256').update(normalized, 'utf8').digest('hex') };
}

async function approveManual(app, id, csrf, adminCookies, content, extra = {}) {
  return post(app, `/admin/topics/${id}/approve`, {
    _csrf: csrf, preResearchMode: 'manual', preResearchContent: content, ...extra,
  }, adminCookies);
}

async function createPendingDiscussion(app, db, sent, opts = {}) {
  const { pid, access, grant } = await submitVerified(app, sent, opts);
  const row = topicRow(db, pid);
  return { pid, access, grant, row, id: row.id };
}

// ---------- 纯校验与预览 ----------

test('人工预研校验：模式、范围、规范化、非法 Unicode/控制字符与 128 KiB 边界', () => {
  assert.deepEqual(validatePreResearchInput({ kind: 'interpretation' }), { mode: 'none' });
  assert.deepEqual(validatePreResearchInput({ kind: 'report_review' }), { mode: 'none' });
  for (const kind of ['interpretation', 'report_review', 'other']) {
    for (const extra of [{ preResearchMode: 'none' }, { preResearchMode: 'manual', preResearchContent: 'x' }, { preResearchContent: '' }]) {
      assert.throws(() => validatePreResearchInput({ kind, ...extra }), (e) => e instanceof UserError && e.status === 400 && e.code === 'PRE_RESEARCH_NOT_ALLOWED');
    }
  }
  // 讨论议题缺省模式默认 none 并忽略残留正文
  assert.deepEqual(validatePreResearchInput({ kind: 'discussion', preResearchContent: '残留' }), { mode: 'none' });
  assert.deepEqual(validatePreResearchInput({ kind: 'discussion', preResearchMode: 'none', preResearchContent: '残留' }), { mode: 'none' });

  for (const bad of ['', ' ', 'foo', 'auto_grounding', 'auto_deep', null, 1, [], {}]) {
    assert.throws(() => validatePreResearchInput({ kind: 'discussion', preResearchMode: bad }),
      (e) => e instanceof UserError && e.status === 400 && e.code === 'PRE_RESEARCH_INVALID_MODE', String(bad));
  }
  for (const badContent of [undefined, null, 1, [], {}, '\uD800', 'abc\uDFFF']) {
    assert.throws(() => validatePreResearchInput({ kind: 'discussion', preResearchMode: 'manual', preResearchContent: badContent }),
      (e) => e instanceof UserError && e.status === 400 && e.code === 'PRE_RESEARCH_INVALID_CONTENT');
  }

  // 规范化：去除开头 BOM，CRLF/孤立 CR 统一为 LF；不裁剪首尾空白
  const normalized = validatePreResearchInput({
    kind: 'discussion', preResearchMode: 'manual', preResearchContent: '\uFEFF  第一行\r\n第二行\r第三行  \n',
  });
  assert.equal(normalized.mode, 'manual');
  assert.equal(normalized.content, '  第一行\n第二行\n第三行  \n');
  assert.equal(normalized.bytes, Buffer.byteLength(normalized.content, 'utf8'));
  assert.equal(normalized.sha256, createHash('sha256').update(normalized.content, 'utf8').digest('hex'));

  for (const bad of ['', ' \t\n ', '\0', 'a\u0007b', 'a\u001bb', 'a\u007fb', 'a\u009fb']) {
    const expected = bad.trim() === '' ? 'PRE_RESEARCH_EMPTY' : (/\0|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/.test(bad) ? 'PRE_RESEARCH_INVALID_CHARS' : 'PRE_RESEARCH_EMPTY');
    assert.throws(() => validatePreResearchInput({ kind: 'discussion', preResearchMode: 'manual', preResearchContent: bad }),
      (e) => e instanceof UserError && e.status === 400 && e.code === expected, JSON.stringify(bad));
  }
  const exact = exactSizedContent();
  const ok = validatePreResearchInput({ kind: 'discussion', preResearchMode: 'manual', preResearchContent: exact.raw });
  assert.equal(ok.bytes, PRE_RESEARCH_MAX_BYTES);
  assert.equal(ok.content, exact.normalized);
  assert.equal(ok.sha256, exact.sha256);
  const over = exact.normalized + 'a';
  assert.throws(() => validatePreResearchInput({ kind: 'discussion', preResearchMode: 'manual', preResearchContent: over }),
    (e) => e instanceof UserError && e.status === 413 && e.code === 'PRE_RESEARCH_TOO_LARGE');
});

test('人工预研入口类型隔离：允许类型仅由服务端调用位置指定', () => {
  const ok = validatePreResearchInput(
    { kind: 'report_review', preResearchMode: 'manual', preResearchContent: '再审议底稿' },
    { allowedKinds: ['report_review'] },
  );
  assert.equal(ok.mode, 'manual');
  assert.equal(ok.content, '再审议底稿');
  assert.throws(() => validatePreResearchInput(
    { kind: 'discussion', preResearchMode: 'none' },
    { allowedKinds: ['report_review'] },
  ), (e) => e instanceof UserError && e.status === 400 && e.code === 'PRE_RESEARCH_NOT_ALLOWED');
  assert.throws(() => validatePreResearchInput(
    { kind: 'interpretation', preResearchMode: 'manual', preResearchContent: '底稿' },
    { allowedKinds: ['discussion', 'report_review'] },
  ), (e) => e instanceof UserError && e.status === 400 && e.code === 'PRE_RESEARCH_NOT_ALLOWED');
  assert.deepEqual(validatePreResearchInput(
    { kind: 'report_review', preResearchContent: '残留' },
    { allowedKinds: ['report_review'] },
  ), { mode: 'none' });
});

test('人工预研预览：默认脱敏、300 码点截断与坏规则回退内置规则', () => {
  const masked = buildPreResearchPreview('密钥 AKIAABCDEFGHIJKLMNOP 与普通文本', (text) => ({
    hits: [{ fp: 'x', start: text.indexOf('AKIA'), end: text.indexOf('AKIA') + 20, action: 'mask', replacement: '[自定义已脱敏]' }],
  }));
  assert.equal(masked, '密钥 [自定义已脱敏] 与普通文本');
  // block 命中也默认脱敏；warn 保留
  const mixed = buildPreResearchPreview('AAA 与 BBB', (text) => ({
    hits: [
      { fp: 'a', start: 0, end: 3, action: 'block', replacement: '[block]' },
      { fp: 'b', start: text.indexOf('BBB'), end: text.indexOf('BBB') + 3, action: 'warn', replacement: '[warn]' },
    ],
  }));
  assert.equal(mixed, '[block] 与 BBB');
  // 自定义扫描器异常时回退仅内置规则
  const fallback = buildPreResearchPreview('密钥 AKIAABCDEFGHIJKLMNOP', () => { throw new Error('坏规则'); });
  assert.ok(fallback.includes('AKIA[已脱敏]'), fallback);
  // Unicode 码点截断（emoji 不拆半）
  const long = '😀'.repeat(PRE_RESEARCH_PREVIEW_CHARS + 20);
  const preview = buildPreResearchPreview(long, () => ({ hits: [] }));
  assert.equal(Array.from(preview).length, PRE_RESEARCH_PREVIEW_CHARS + 1);
  assert.ok(preview.endsWith('…'));
  assert.equal(preview.includes('\uFFFD'), false);
});

test('v32 迁移：新增模式列与私有表、默认 none、约束与级联删除；undoV31 链式撤销', () => {
  const file = join(tmp, 'migration-v32.sqlite');
  let db = openDb(file);
  undoV32(db);
  db.setMeta('schema_version', '31');
  db.run(`INSERT INTO topics(public_id, title, body, email, status, access_hash, created_at, updated_at)
    VALUES('legacy-v31', '历史议题', '正文', 'legacy@example.com', 'pending', 'hash', '2026-12-01', '2026-12-01')`);
  db.close();
  db = openDb(file);
  try {
    assert.equal(db.getMeta('schema_version'), '33');
    const topic = topicRow(db, 'legacy-v31');
    assert.equal(topic.pre_research_mode, 'none');
    assert.equal(preCount(db, topic.id), 0);
    assert.throws(() => db.run(`INSERT INTO topic_pre_research(topic_id, content, bytes, sha256, updated_at)
      VALUES(:id, 'x', 0, :sha, 't')`, { id: topic.id, sha: 'a'.repeat(64) }), /CHECK/);
    assert.throws(() => db.run(`INSERT INTO topic_pre_research(topic_id, content, bytes, sha256, updated_at)
      VALUES(:id, 'x', 131073, :sha, 't')`, { id: topic.id, sha: 'a'.repeat(64) }), /CHECK/);
    assert.throws(() => db.run(`INSERT INTO topic_pre_research(topic_id, content, bytes, sha256, updated_at)
      VALUES(:id, 'x', 1, 'short', 't')`, { id: topic.id }), /CHECK/);
    assert.throws(() => db.run("UPDATE topics SET pre_research_mode = 'auto_grounding' WHERE id = :id", { id: topic.id }), /CHECK/);
    db.run('UPDATE topics SET pre_research_mode = \'manual\' WHERE id = :id', { id: topic.id });
    db.run(`INSERT INTO topic_pre_research(topic_id, content, bytes, sha256, updated_at)
      VALUES(:id, 'x', 1, :sha, 't')`, { id: topic.id, sha: 'a'.repeat(64) });
    assert.equal(preCount(db, topic.id), 1);
    db.run('DELETE FROM topics WHERE id = :id', { id: topic.id });
    assert.equal(preCount(db, topic.id), 0, '删除议题须级联清理私有预研记录');
  } finally { db.close(); }

  const db2 = openDb(':memory:');
  try {
    undoV31(db2);
    const cols = db2.all('PRAGMA table_info(topics)').map((c) => c.name);
    assert.ok(!cols.includes('pre_research_mode'));
    assert.equal(db2.get("SELECT name FROM sqlite_master WHERE type='table' AND name='topic_pre_research'"), undefined);
    assert.ok(!db2.all('PRAGMA table_info(reports)').map((c) => c.name).includes('hot'));
  } finally { db2.close(); }
});

// ---------- 后台入口与审批 ----------

test('后台详情页与审批：互斥预研设置、真实 128 KiB 表单、严格校验与 4xx 行为', async () => {
  const { app, db, sent } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const { id, pid } = await createPendingDiscussion(app, db, sent, { title: '128KiB 边界议题' });

  const detail = await app.inject({ url: `/admin/topics/${id}`, cookies });
  assert.equal(detail.statusCode, 200);
  assert.match(detail.body, /预研材料将提供给讨论执行器及相关模型服务处理。请勿提交密钥、个人隐私、商业机密或禁止发送至外部服务的材料。材料原文不会作为公开附件展示。/);
  assert.match(detail.body, /name="preResearchMode" value="none" checked/);
  assert.match(detail.body, /name="preResearchMode" value="manual"/);
  assert.ok(!detail.body.includes('auto_grounding'));
  assert.ok(!detail.body.includes('auto_deep'));
  assert.match(detail.body, /131,072/);
  assert.match(detail.body, /128 KiB/);
  const fileTag = (detail.body.match(/<input[^>]*id="pre-research-file"[^>]*>/) || [''])[0];
  assert.ok(fileTag, '应渲染本地文本读入控件');
  assert.ok(!/name=/.test(fileTag), '本地读入控件不得设置 name 属性参与上传');
  assert.match(detail.body, /<textarea id="pre-research-content" name="preResearchContent"/);
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(detail.body), 'CSP 下不得输出内联脚本');

  const list = await app.inject({ url: '/admin/topics', cookies });
  assert.match(list.body, /需附带人工预研底稿请进入议题详情页审批/);
  assert.match(list.body, new RegExp(`action="/admin/topics/${id}/approve"`));

  // 恰好 128 KiB（含中文、CRLF/孤立 CR 规范化与制表符）真实表单提交成功
  const exact = exactSizedContent();
  let res = await approveManual(app, id, admin.csrf, cookies, exact.raw);
  assert.equal(res.statusCode, 303, res.body);
  const row = db.get('SELECT * FROM topics WHERE id = :id', { id });
  assert.equal(row.status, 'queued');
  assert.equal(row.pre_research_mode, 'manual');
  const privateRow = db.get('SELECT * FROM topic_pre_research WHERE topic_id = :id', { id });
  assert.equal(privateRow.content, exact.normalized);
  assert.equal(privateRow.bytes, PRE_RESEARCH_MAX_BYTES);
  assert.equal(privateRow.sha256, exact.sha256);
  const audit = db.get("SELECT detail FROM audit WHERE action = 'topic.approve' AND target = :pid ORDER BY id DESC LIMIT 1", { pid });
  const detailJson = JSON.parse(audit.detail);
  assert.deepEqual(Object.keys(detailJson).sort(), ['preResearchBytes', 'preResearchMode', 'preResearchSha256', 'reportBodyMaxWords', 'reportType', 'title'].sort());
  assert.equal(detailJson.preResearchMode, 'manual');
  assert.equal(detailJson.preResearchBytes, PRE_RESEARCH_MAX_BYTES);
  assert.equal(detailJson.preResearchSha256, exact.sha256);
  assert.ok(!audit.detail.includes('PRERESEARCH_BOUNDARY_334'));
  await new Promise((ok) => setImmediate(ok));
  assert.ok(sent.some((m) => /议题已通过审批/.test(m.subject) && !m.text.includes('PRERESEARCH_BOUNDARY_334')));

  // 审批后管理详情页只读面板
  const afterPage = await app.inject({ url: `/admin/topics/${id}`, cookies });
  assert.equal(afterPage.statusCode, 200);
  assert.match(afterPage.body, /模式：人工预研材料（manual）/);
  assert.match(afterPage.body, new RegExp(`UTF-8 字节数：${PRE_RESEARCH_MAX_BYTES}`));
  assert.ok(afterPage.body.includes(`SHA-256：<code class="inline">${exact.sha256}</code>`), '摘要区须完整渲染 64 位 SHA-256');
  assert.ok(afterPage.body.includes(exact.sha256));
  assert.ok(!afterPage.body.includes(`${exact.sha256.slice(0, 8)}…`), '不得以省略号截断 SHA-256');
  assert.match(afterPage.body, /<details class="fold pre-research-raw"><summary>展开查看原文/);
  assert.ok(!/<details class="fold pre-research-raw" open/.test(afterPage.body));
  assert.ok(afterPage.body.includes('PRERESEARCH_BOUNDARY_334'));
  assert.match(afterPage.body, /脱敏预览/);

  // 超 1 字节：413，不改变状态、无私有记录、无邮件、不写 Flash Cookie、不回显巨大正文
  const second = await createPendingDiscussion(app, db, sent, { title: '超限议题', email: 'over@example.com' });
  const sentBefore = sent.length;
  const overRaw = exact.normalized + 'b';
  res = await approveManual(app, second.id, admin.csrf, cookies, overRaw);
  assert.equal(res.statusCode, 413);
  assert.match(res.body, /超过 128 KiB/);
  assert.ok(res.body.length < 100000, '413 响应不得回显超限正文');
  assert.ok(!res.cookies.some((c) => c.name === 'rs_flash'));
  const secondRow = db.get('SELECT * FROM topics WHERE id = :id', { id: second.id });
  assert.equal(secondRow.status, 'pending');
  assert.equal(secondRow.pre_research_mode, 'none');
  assert.equal(preCount(db, second.id), 0);
  await new Promise((ok) => setImmediate(ok));
  assert.equal(sent.length, sentBefore, '失败审批不得发通过邮件');

  // 非法输入表：均返回 400、保持 pending、无私有记录、无 Flash Cookie
  const badCases = [
    { preResearchMode: 'foo', preResearchContent: 'x' },
    { preResearchMode: 'auto_grounding', preResearchContent: 'x' },
    { preResearchMode: 'auto_deep', preResearchContent: 'x' },
    { preResearchMode: '', preResearchContent: 'x' },
    { preResearchMode: 'manual' },
    { preResearchMode: 'manual', preResearchContent: '' },
    { preResearchMode: 'manual', preResearchContent: ' \t\n ' },
    { preResearchMode: 'manual', preResearchContent: 'a\0b' },
    { preResearchMode: 'manual', preResearchContent: 'a\u0007b' },
    { preResearchMode: 'manual', preResearchContent: 'a\u001bb' },
    { preResearchMode: 'manual', preResearchContent: 'a\u007fb' },
    { preResearchMode: 'manual', preResearchContent: 'a\u009fb' },
    // 旧请求未带模式字段但带残留正文：按 none 忽略并成功（不在此错误循环）
  ];
  for (const item of badCases) {
    const r = await post(app, `/admin/topics/${second.id}/approve`, { _csrf: admin.csrf, ...item }, cookies);
    assert.equal(r.statusCode, 400, JSON.stringify(item));
    assert.ok(!r.cookies.some((c) => c.name === 'rs_flash'));
    assert.equal(topicRow(db, second.pid).status, 'pending');
    assert.equal(preCount(db, second.id), 0);
  }

  // multipart 请求由 rejectMultipart 返回 415，且不改变状态
  res = await app.inject({
    method: 'POST', url: `/admin/topics/${second.id}/approve`, cookies,
    headers: { 'content-type': 'multipart/form-data; boundary=test', host: 'reports.test' },
    payload: '--test\r\nContent-Disposition: form-data; name="preResearchMode"\r\n\r\nmanual\r\n--test--\r\n',
  });
  assert.equal(res.statusCode, 415);
  assert.equal(topicRow(db, second.pid).status, 'pending');

  // 400 回显：合法范围内保留表单输入并安全转义；超大提交不回显
  const htmlPayload = '<script>alert(1)</script>PRERESEARCH_ECHO_334';
  res = await post(app, `/admin/topics/${second.id}/approve`, {
    _csrf: admin.csrf, preResearchMode: 'foo', preResearchContent: htmlPayload,
  }, cookies);
  assert.equal(res.statusCode, 400);
  assert.ok(res.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;PRERESEARCH_ECHO_334'));
  assert.ok(!res.body.includes(htmlPayload));
  assert.match(res.body, /name="preResearchMode" value="manual" checked/);
  const hugeEcho = 'b'.repeat(160000);
  res = await post(app, `/admin/topics/${second.id}/approve`, {
    _csrf: admin.csrf, preResearchMode: 'foo', preResearchContent: hugeEcho,
  }, cookies);
  assert.equal(res.statusCode, 400);
  assert.ok(res.body.length < 100000, '超大非法提交不得在 400 响应中完整回显');
  assert.ok(!res.body.includes('b'.repeat(1000)));

  // 非讨论议题显式携参返回 400（任何模式/正文都拒绝），无参数流程不受影响
  const interp = app.topics.createInterpretation({
    title: '翻译解读预研边界', email: 'interp@example.com', sourceUrl: 'https://example.com/a',
    sourceUrlNorm: 'https://example.com/a', sourceItemKey: 'interp-key-334', sourceSnapshot: {},
  }).topic;
  db.run("UPDATE topics SET status = 'pending' WHERE id = :id", { id: interp.id });
  const interpPage = await app.inject({ url: `/admin/topics/${interp.id}`, cookies });
  assert.ok(!interpPage.body.includes('data-pre-research-form'));
  for (const extra of [{ preResearchMode: 'none' }, { preResearchMode: 'manual', preResearchContent: '底稿' }, { preResearchContent: '底稿' }]) {
    const r = await post(app, `/admin/topics/${interp.id}/approve`, { _csrf: admin.csrf, ...extra }, cookies);
    assert.equal(r.statusCode, 400);
    assert.match(r.body, /仅常规讨论议题支持预研材料设置/);
    assert.ok(!r.cookies.some((c) => c.name === 'rs_flash'));
    assert.equal(db.get('SELECT status FROM topics WHERE id = :id', { id: interp.id }).status, 'pending');
  }
});

test('审批兼容：旧请求与快捷通过默认 none，清空残留私有材料，非讨论旧流程保持', async () => {
  const { app, db, sent } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const { id, pid } = await createPendingDiscussion(app, db, sent, { title: '快捷审批清理议题' });
  // 模拟历史/残留私有记录与 manual 模式
  db.run("UPDATE topics SET pre_research_mode = 'manual' WHERE id = :id", { id });
  db.run(`INSERT INTO topic_pre_research(topic_id, content, bytes, sha256, updated_at)
    VALUES(:id, '旧残留', 9, :sha, '2026-12-01T00:00:00.000Z')`, { id, sha: createHash('sha256').update('旧残留').digest('hex') });
  let res = await post(app, `/admin/topics/${id}/approve`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);
  const row = topicRow(db, pid);
  assert.equal(row.status, 'queued');
  assert.equal(row.pre_research_mode, 'none');
  assert.equal(preCount(db, id), 0);
  const audit = JSON.parse(db.get("SELECT detail FROM audit WHERE action = 'topic.approve' AND target = :pid ORDER BY id DESC LIMIT 1", { pid }).detail);
  assert.equal(audit.preResearchMode, 'none');
  assert.ok(!('preResearchBytes' in audit));
  assert.ok(!('preResearchSha256' in audit));

  // 领取/轮询：none 模式不返回 preResearch，仅轻量元数据
  const claimRes = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders });
  assert.equal(claimRes.statusCode, 200);
  const claim = claimRes.json();
  assert.equal(claim.topic.id, id);
  assert.equal(claim.topic.preResearchMode, 'none');
  assert.equal(claim.topic.resubmits, 0);
  assert.ok(!('preResearch' in claim.topic));
  const info = await app.inject({ url: `/internal/worker/topics/${id}`, headers: workerHeaders });
  assert.equal(info.statusCode, 200);
  assert.equal(info.json().topic.preResearchMode, 'none');
  assert.equal(info.json().topic.resubmits, 0);
  assert.ok(!JSON.stringify(info.json()).includes('旧残留'));
  assert.ok(!('preResearch' in info.json().topic));
});

test('审批入口与再审议创建入口隔离：report_review 经 approve 显式携参仍 400 且不改变状态', async () => {
  const { app, db } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const r = seedReviewReport(app, '入口隔离报告');
  const topic = app.topics.createReportReview({
    reportId: r.id, versionId: r.current_version_id, reportBodyMaxWords: 1000,
  }, 'test');
  const before = db.get('SELECT COUNT(*) AS n FROM topic_events').n;
  for (const extra of [{ preResearchMode: 'none' }, { preResearchMode: 'manual', preResearchContent: '底稿' }, { preResearchContent: '底稿' }]) {
    const res = await post(app, `/admin/topics/${topic.id}/approve`, { _csrf: admin.csrf, ...extra }, cookies);
    assert.equal(res.statusCode, 400, JSON.stringify(extra));
    assert.match(res.body, /仅常规讨论议题支持预研材料设置/);
    assert.ok(!res.cookies.some((c) => c.name === 'rs_flash'));
    assert.equal(topicRow(db, topic.public_id).status, 'queued');
    assert.equal(topicRow(db, topic.public_id).pre_research_mode, 'none');
    assert.equal(preCount(db, topic.id), 0);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_events').n, before);
  }
  assert.throws(() => app.topics.approve(topic.id, 'admin', { preResearchMode: 'none' }),
    (e) => e instanceof UserError && e.status === 400 && e.code === 'PRE_RESEARCH_NOT_ALLOWED');
});

// ---------- 报告再次审议入口（Issue #361） ----------

const HIDDEN_FIELD_RE = (name) => new RegExp(`<input type="hidden" name="${name}" value="([^"]*)"`);
function htmlAttr(value) {
  return value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
function hiddenValue(body, name) {
  const m = body.match(HIDDEN_FIELD_RE(name));
  return m ? htmlAttr(m[1]) : null;
}
function seedReviewReport(app, title = '再审议报告', raw = null) {
  const content = raw || `# ${title}\n\n> 版本：v2.3\n\n原报告正文。\n`;
  const draft = app.store.createDraft({ sourceName: `${title}-v2.3.md`, raw: content, actor: 'test',
    overrides: { target: 'new', category: 'external' } });
  return app.store.commitDraft(draft.id, { publish: true }, 'test').report;
}
const tableCounts = (db) => ({
  topics: db.get('SELECT COUNT(*) AS n FROM topics').n,
  pre: db.get('SELECT COUNT(*) AS n FROM topic_pre_research').n,
  events: db.get('SELECT COUNT(*) AS n FROM topic_events').n,
  reviewAudits: db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'report.review'").n,
});

test('报告再审议预研表单与创建：真实 URL 编码 128 KiB 边界、通道隔离、校验失败零写入', async () => {
  const { app, db, logs } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const reviewPayload = (report, state, extra = {}) => ({
    _csrf: admin.csrf, version: report.current_version_id, versionState: state,
    reportBodyMaxWords: '1000', reportType: 'research', ...extra,
  });

  // 后台表单：默认 none，仅 none/manual，复用隐私提示与本地文本读入，不含自动模式或内联脚本。
  const r1 = seedReviewReport(app, '中文边界再审议');
  const page = await app.inject({ url: `/admin/reports/${r1.id}/review`, cookies });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /name="preResearchMode" value="none" checked/);
  assert.match(page.body, /name="preResearchMode" value="manual"/);
  assert.match(page.body, /预研材料将提供给讨论执行器及相关模型服务处理。请勿提交密钥、个人隐私、商业机密或禁止发送至外部服务的材料。材料原文不会作为公开附件展示。/);
  assert.match(page.body, /131,072/);
  assert.match(page.body, /128 KiB/);
  assert.ok(!page.body.includes('auto_grounding'));
  assert.ok(!page.body.includes('auto_deep'));
  const fileTag = (page.body.match(/<input[^>]*id="pre-research-file"[^>]*>/) || [''])[0];
  assert.ok(fileTag && !/name=/.test(fileTag));
  assert.match(page.body, /<textarea id="pre-research-content" name="preResearchContent"/);
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(page.body));
  const state1 = hiddenValue(page.body, 'versionState');
  assert.ok(state1, '表单应携带版本状态隐藏字段');
  assert.equal(hiddenValue(page.body, 'version'), String(r1.current_version_id));

  // 边界一：43,690 个中文字符（3 字节）+ 2 个 ASCII 字符 = 131,072 字节，真实 URL 编码提交。
  const cn = `${'中'.repeat(43690)}ab`;
  assert.equal(Buffer.byteLength(cn, 'utf8'), PRE_RESEARCH_MAX_BYTES);
  let res = await post(app, `/admin/reports/${r1.id}/review`, reviewPayload(r1, state1, {
    body: '重点核对中文边界材料', preResearchMode: 'manual', preResearchContent: cn,
  }), cookies);
  assert.equal(res.statusCode, 303, res.body);
  const t1 = db.get("SELECT * FROM topics WHERE kind = 'report_review' ORDER BY id DESC LIMIT 1");
  assert.equal(t1.status, 'queued');
  assert.equal(t1.kind, 'report_review');
  assert.equal(t1.pre_research_mode, 'manual');
  assert.equal(t1.resubmits, 0);
  const cnSha = createHash('sha256').update(cn, 'utf8').digest('hex');
  const p1 = db.get('SELECT * FROM topic_pre_research WHERE topic_id = :id', { id: t1.id });
  assert.equal(p1.content, cn);
  assert.equal(p1.bytes, PRE_RESEARCH_MAX_BYTES);
  assert.equal(p1.sha256, cnSha);
  const audit1 = JSON.parse(db.get("SELECT detail FROM audit WHERE action = 'report.review' ORDER BY id DESC LIMIT 1").detail);
  assert.equal(audit1.topic, t1.public_id);
  assert.equal(audit1.preResearchMode, 'manual');
  assert.equal(audit1.preResearchBytes, PRE_RESEARCH_MAX_BYTES);
  assert.equal(audit1.preResearchSha256, cnSha);
  assert.equal(audit1.reportType, 'research');
  assert.equal(audit1.reportBodyMaxWords, 1000);
  assert.ok(!('preResearchContent' in audit1));

  // 仅 claim 下发完整预研对象；轮询与详情仅含轻量模式，管理员可见只读面板。
  const claim1 = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders })).json();
  assert.equal(claim1.topic.id, t1.id);
  assert.equal(claim1.topic.preResearchMode, 'manual');
  assert.equal(claim1.topic.preResearch.mode, 'manual');
  assert.equal(claim1.topic.preResearch.content, cn);
  assert.equal(claim1.topic.preResearch.bytes, PRE_RESEARCH_MAX_BYTES);
  assert.equal(claim1.topic.preResearch.sha256, cnSha);
  assert.ok(claim1.topic.review && claim1.topic.review.markdown.includes('原报告正文'));
  const poll1 = await app.inject({ url: `/internal/worker/topics/${t1.id}`, headers: workerHeaders });
  assert.equal(poll1.statusCode, 200);
  assert.equal(poll1.json().topic.preResearchMode, 'manual');
  assert.ok(!('preResearch' in poll1.json().topic));
  assert.ok(!JSON.stringify(poll1.json()).includes('中中中中中中'));
  const detail1 = await app.inject({ url: `/admin/topics/${t1.id}`, cookies });
  assert.equal(detail1.statusCode, 200);
  assert.match(detail1.body, /模式：人工预研材料（manual）/);
  assert.match(detail1.body, new RegExp(`UTF-8 字节数：${PRE_RESEARCH_MAX_BYTES}`));
  assert.ok(detail1.body.includes(cnSha));
  assert.match(detail1.body, /脱敏预览/);
  assert.match(detail1.body, /<details class="fold pre-research-raw"><summary>展开查看原文/);
  assert.ok(!/<details class="fold pre-research-raw" open/.test(detail1.body));
  await post(app, `/admin/topics/${t1.id}/cancel`, { _csrf: admin.csrf }, cookies);

  // 边界二：1 个 ASCII + 131,071 个 CRLF 换行；规范化后为 LF 131,072 字节。
  const r2 = seedReviewReport(app, '高换行密度再审议');
  const page2 = await app.inject({ url: `/admin/reports/${r2.id}/review`, cookies });
  const state2 = hiddenValue(page2.body, 'versionState');
  const raw2 = `A${'\r\n'.repeat(131071)}`;
  res = await post(app, `/admin/reports/${r2.id}/review`, reviewPayload(r2, state2, {
    preResearchMode: 'manual', preResearchContent: raw2,
  }), cookies);
  assert.equal(res.statusCode, 303, res.body);
  const normalized2 = `A${'\n'.repeat(131071)}`;
  assert.equal(Buffer.byteLength(normalized2, 'utf8'), PRE_RESEARCH_MAX_BYTES);
  const t2 = db.get('SELECT * FROM topics WHERE id = :id', { id: Number(res.headers.location.split('/').pop()) });
  assert.equal(t2.status, 'queued');
  assert.equal(t2.pre_research_mode, 'manual');
  const sha2 = createHash('sha256').update(normalized2, 'utf8').digest('hex');
  const p2 = db.get('SELECT * FROM topic_pre_research WHERE topic_id = :id', { id: t2.id });
  assert.equal(p2.content, normalized2);
  assert.equal(p2.bytes, PRE_RESEARCH_MAX_BYTES);
  assert.equal(p2.sha256, sha2);
  const claim2 = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders })).json();
  assert.equal(claim2.topic.id, t2.id);
  assert.equal(claim2.topic.preResearch.content, normalized2);
  assert.equal(claim2.topic.preResearch.sha256, sha2);
  await post(app, `/admin/topics/${t2.id}/cancel`, { _csrf: admin.csrf }, cookies);

  // 失败提交：超 1 字节 413；非法输入 400；均直接渲染且不创建任务/私有记录/事件/审计，不写 Flash Cookie。
  const r3 = seedReviewReport(app, '失败回滚再审议');
  const page3 = await app.inject({ url: `/admin/reports/${r3.id}/review`, cookies });
  const state3 = hiddenValue(page3.body, 'versionState');
  const baseline = tableCounts(db);
  const over = `${cn}c`;
  res = await post(app, `/admin/reports/${r3.id}/review`, reviewPayload(r3, state3, {
    preResearchMode: 'manual', preResearchContent: over,
  }), cookies);
  assert.equal(res.statusCode, 413);
  assert.match(res.body, /超过 128 KiB/);
  assert.ok(!res.cookies.some((c) => c.name === 'rs_flash'));
  assert.ok(res.body.length < 100000, '413 不得回显超限正文');
  assert.ok(!res.body.includes('中中中中中中'));
  assert.deepEqual(tableCounts(db), baseline);
  const badCases = [
    { preResearchMode: 'foo', preResearchContent: 'x' },
    { preResearchMode: 'auto_grounding', preResearchContent: 'x' },
    { preResearchMode: 'auto_deep', preResearchContent: 'x' },
    { preResearchMode: '', preResearchContent: 'x' },
    { preResearchMode: 'manual' },
    { preResearchMode: 'manual', preResearchContent: '' },
    { preResearchMode: 'manual', preResearchContent: ' \t\n ' },
    { preResearchMode: 'manual', preResearchContent: 'a\0b' },
    { preResearchMode: 'manual', preResearchContent: 'a\u0007b' },
    { preResearchMode: 'manual', preResearchContent: 'a\u001bb' },
    { preResearchMode: 'manual', preResearchContent: 'a\u007fb' },
    { preResearchMode: 'manual', preResearchContent: 'a\u009fb' },
  ];
  for (const item of badCases) {
    const r = await post(app, `/admin/reports/${r3.id}/review`, reviewPayload(r3, state3, item), cookies);
    assert.equal(r.statusCode, 400, JSON.stringify(item));
    assert.ok(!r.cookies.some((c) => c.name === 'rs_flash'));
    assert.ok(!r.body.includes('auto_grounding'));
    assert.ok(!r.body.includes('auto_deep'));
    assert.deepEqual(tableCounts(db), baseline, JSON.stringify(item));
  }
  // 显式重复字段数组（手工编码）同样按非字符串拒绝。
  const repeated = new URLSearchParams(reviewPayload(r3, state3));
  repeated.append('preResearchMode', 'manual');
  res = await app.inject({ method: 'POST', url: `/admin/reports/${r3.id}/review`, headers: form, cookies, payload: repeated.toString() });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(tableCounts(db), baseline);
  // 非法代理项在服务层直接校验。
  assert.throws(() => app.topics.createReportReview({
    reportId: r3.id, versionId: r3.current_version_id, versionState: state3,
    reportBodyMaxWords: 1000, preResearchMode: 'manual', preResearchContent: 'abc\uD800',
  }, 'admin'), (e) => e instanceof UserError && e.status === 400 && e.code === 'PRE_RESEARCH_INVALID_CONTENT');
  assert.deepEqual(tableCounts(db), baseline);

  // multipart 已认证请求即使无普通 CSRF 也返回 415；无认证、错误 CSRF、异源请求走原守卫。
  res = await app.inject({
    method: 'POST', url: `/admin/reports/${r3.id}/review`, cookies,
    headers: { 'content-type': 'multipart/form-data; boundary=test', host: 'reports.test' },
    payload: '--test\r\nContent-Disposition: form-data; name="preResearchMode"\r\n\r\nmanual\r\n--test--\r\n',
  });
  assert.equal(res.statusCode, 415);
  assert.deepEqual(tableCounts(db), baseline);
  res = await app.inject({ method: 'POST', url: `/admin/reports/${r3.id}/review`, headers: form,
    payload: new URLSearchParams({ version: r3.current_version_id, preResearchMode: 'manual', preResearchContent: 'x' }).toString() });
  assert.equal(res.statusCode, 401);
  res = await app.inject({ method: 'POST', url: `/admin/reports/${r3.id}/review`, headers: form, cookies,
    payload: new URLSearchParams({ version: r3.current_version_id, preResearchMode: 'manual', preResearchContent: 'x' }).toString() });
  assert.equal(res.statusCode, 403);
  res = await app.inject({ method: 'POST', url: `/admin/reports/${r3.id}/review`, cookies,
    headers: { ...form, origin: 'https://evil.example' },
    payload: new URLSearchParams(reviewPayload(r3, state3, { preResearchMode: 'manual', preResearchContent: 'x' })).toString() });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(tableCounts(db), baseline);

  // 缺省模式与显式 none 均忽略残留正文：不写私有记录。
  for (const [title, extra] of [['缺省模式残留正文', { preResearchContent: '残留正文' }], ['显式 none 残留正文', { preResearchMode: 'none', preResearchContent: '残留正文' }]]) {
    const report = seedReviewReport(app, title);
    const p = await app.inject({ url: `/admin/reports/${report.id}/review`, cookies });
    const state = hiddenValue(p.body, 'versionState');
    const r = await post(app, `/admin/reports/${report.id}/review`, reviewPayload(report, state, extra), cookies);
    assert.equal(r.statusCode, 303, r.body);
    const row = db.get('SELECT * FROM topics WHERE id = :id', { id: Number(r.headers.location.split('/').pop()) });
    assert.equal(row.pre_research_mode, 'none');
    assert.equal(preCount(db, row.id), 0);
    const audit = JSON.parse(db.get("SELECT detail FROM audit WHERE action = 'report.review' AND target = :slug ORDER BY id DESC LIMIT 1", { slug: report.slug }).detail);
    assert.equal(audit.preResearchMode, 'none');
    assert.ok(!('preResearchBytes' in audit) && !('preResearchSha256' in audit));
  }
  assert.ok(!logs.join('\n').includes('PRERESEARCH'));
});

test('报告再审议事务原子性：私有表或审计写入失败均整体回滚且正文不进入日志', async () => {
  const { app, db, logs } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const prepare = async (title, marker) => {
    const report = seedReviewReport(app, title);
    const page = await app.inject({ url: `/admin/reports/${report.id}/review`, cookies });
    return {
      url: `/admin/reports/${report.id}/review`,
      payload: {
        _csrf: admin.csrf, version: report.current_version_id, versionState: hiddenValue(page.body, 'versionState'),
        body: '事务回滚核对', reportBodyMaxWords: '1000', reportType: 'research',
        preResearchMode: 'manual', preResearchContent: `# ${marker}\n\n私有事务正文。\n`,
      },
      marker,
    };
  };

  // 私有表写入失败：任务行随事务回滚，不写事件与审计。
  const privateFailure = await prepare('私有写入失败再审议', 'RR_TX_PRIVATE_MARKER_361');
  let baseline = tableCounts(db);
  db.run("CREATE TRIGGER fail_review_pre BEFORE INSERT ON topic_pre_research BEGIN SELECT RAISE(ABORT, 'simulated review private write failure'); END");
  let res;
  try {
    res = await post(app, privateFailure.url, privateFailure.payload, cookies);
  } finally {
    db.run('DROP TRIGGER fail_review_pre');
  }
  assert.equal(res.statusCode, 500);
  assert.deepEqual(tableCounts(db), baseline);
  assert.ok(!res.body.includes(privateFailure.marker));
  assert.ok(!logs.join('\n').includes(privateFailure.marker));

  // 审计写入失败：已写入的议题、私有记录与事件也一并回滚。
  const auditFailure = await prepare('审计写入失败再审议', 'RR_TX_AUDIT_MARKER_361');
  baseline = tableCounts(db);
  db.run("CREATE TRIGGER fail_review_audit BEFORE INSERT ON audit WHEN NEW.action = 'report.review' BEGIN SELECT RAISE(ABORT, 'simulated review audit write failure'); END");
  try {
    res = await post(app, auditFailure.url, auditFailure.payload, cookies);
  } finally {
    db.run('DROP TRIGGER fail_review_audit');
  }
  assert.equal(res.statusCode, 500);
  assert.deepEqual(tableCounts(db), baseline);
  assert.ok(!res.body.includes(auditFailure.marker));
  assert.ok(!logs.join('\n').includes(auditFailure.marker));
});

// ---------- 生命周期、重提与清理 ----------

test('生命周期：manual 冻结、claim/轮询隔离、requeue 拒绝携参并保留快照', async () => {
  const { app, db, sent } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const { id, pid } = await createPendingDiscussion(app, db, sent, { title: '预研生命周期议题' });
  const content = '# 人工预研生命周期\n\n关键线索与反例。\n';
  let res = await approveManual(app, id, admin.csrf, cookies, content);
  assert.equal(res.statusCode, 303);
  const normalized = normalizePreResearchText(content);
  const sha = createHash('sha256').update(normalized, 'utf8').digest('hex');

  // claim 才携带正文/摘要；轮询详情携带轻量元数据但不含正文
  res = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders });
  assert.equal(res.statusCode, 200);
  const claim = res.json();
  assert.equal(claim.topic.id, id);
  assert.equal(claim.topic.preResearchMode, 'manual');
  assert.equal(claim.topic.resubmits, 0);
  assert.deepEqual(claim.topic.preResearch, {
    mode: 'manual', content: normalized, bytes: Buffer.byteLength(normalized, 'utf8'), sha256: sha,
  });
  const poll = await app.inject({ url: `/internal/worker/topics/${id}`, headers: workerHeaders });
  assert.equal(poll.statusCode, 200);
  const pollTopic = poll.json().topic;
  assert.equal(pollTopic.preResearchMode, 'manual');
  assert.equal(pollTopic.resubmits, 0);
  assert.ok(!('preResearch' in pollTopic));
  assert.ok(!JSON.stringify(poll.json()).includes('关键线索与反例'));
  assert.ok(!JSON.stringify(poll.json()).includes(normalized.slice(0, 10)));

  // 记录工作目录与进度后取消；requeue 拒绝任何显式预研参数且保留原快照
  const report = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${id}/report`, headers: workerHeaders,
    payload: { generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken, stage: 'r1',
      workdir: 'debates/001-sota-lifecycle', progress: { current: 'r1', stages: [{ key: 'r1', status: 'running' }] } },
  });
  assert.equal(report.statusCode, 200);
  res = await post(app, `/admin/topics/${id}/cancel`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);
  for (const extra of [{ preResearchMode: 'none' }, { preResearchMode: 'manual', preResearchContent: '换稿' }, { preResearchContent: '换稿' }]) {
    const denied = await post(app, `/admin/topics/${id}/requeue`, { _csrf: admin.csrf, ...extra }, cookies);
    assert.equal(denied.statusCode, 400);
    assert.match(denied.body, /预研材料在审批时已冻结/);
  }
  const multipartRequeue = await app.inject({
    method: 'POST', url: `/admin/topics/${id}/requeue`, cookies,
    headers: { 'content-type': 'multipart/form-data; boundary=x', host: 'reports.test' }, payload: '--x--\r\n',
  });
  assert.equal(multipartRequeue.statusCode, 415);
  assert.throws(() => app.topics.requeue(id, 'admin', '', { preResearchMode: 'manual', preResearchContent: '换稿' }),
    (e) => e instanceof UserError && e.status === 400 && e.code === 'PRE_RESEARCH_IMMUTABLE');
  assert.equal(db.get('SELECT pre_research_mode FROM topics WHERE id = :id', { id }).pre_research_mode, 'manual');
  assert.equal(db.get('SELECT content FROM topic_pre_research WHERE topic_id = :id', { id }).content, normalized);

  res = await post(app, `/admin/topics/${id}/requeue`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);
  const requeued = topicRow(db, pid);
  assert.equal(requeued.status, 'queued');
  assert.equal(requeued.pre_research_mode, 'manual');
  assert.equal(requeued.workdir, 'debates/001-sota-lifecycle');
  const claim2 = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders });
  assert.equal(claim2.statusCode, 200);
  assert.equal(claim2.json().resumed, true);
  assert.equal(claim2.json().topic.resubmits, 0);
  assert.equal(claim2.json().topic.preResearch.sha256, sha);
  assert.equal(claim2.json().topic.preResearch.content, normalized);
});

test('双 BOM 人工预研：冻结仅去首个 BOM，领取与重领保持原正文和摘要', async () => {
  const { app, db, sent } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const raw = '\uFEFF\uFEFF# 双 BOM 预研底稿 RR_DOUBLE_BOM_361\n\n候选方案与反例。\n';
  const expected = raw.slice(1);
  assert.equal(expected.charCodeAt(0), 0xFEFF, '规范化只去除开头一个 BOM');
  const bytes = Buffer.byteLength(expected, 'utf8');
  const sha = createHash('sha256').update(expected, 'utf8').digest('hex');
  const assertClaimPayload = (claim, id) => {
    assert.equal(claim.topic.id, id);
    assert.equal(claim.topic.preResearch.mode, 'manual');
    assert.equal(claim.topic.preResearch.content, expected);
    assert.equal(claim.topic.preResearch.bytes, bytes);
    assert.equal(claim.topic.preResearch.sha256, sha);
  };

  // 常规讨论：审批冻结，首次领取与执行中重启重领均返回同一份带 BOM 正文和摘要。
  const first = await createPendingDiscussion(app, db, sent, { title: '双 BOM 讨论议题', email: 'doublebom-d@example.com' });
  let res = await approveManual(app, first.id, admin.csrf, cookies, raw);
  assert.equal(res.statusCode, 303, res.body);
  let privateRow = db.get('SELECT * FROM topic_pre_research WHERE topic_id = :id', { id: first.id });
  assert.equal(privateRow.content, expected);
  assert.equal(privateRow.bytes, bytes);
  assert.equal(privateRow.sha256, sha);
  const claim1 = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders })).json();
  assertClaimPayload(claim1, first.id);
  const claim2 = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders })).json();
  assertClaimPayload(claim2, first.id);
  assert.notEqual(claim2.leaseToken, claim1.leaseToken);
  res = await post(app, `/admin/topics/${first.id}/cancel`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);

  // 报告再审议：创建冻结后领取，失败重排再次领取仍一致（不因二次 BOM 规范化被判损坏）。
  const report = seedReviewReport(app, '双 BOM 再审议报告');
  const page = await app.inject({ url: `/admin/reports/${report.id}/review`, cookies });
  res = await post(app, `/admin/reports/${report.id}/review`, {
    _csrf: admin.csrf, version: report.current_version_id, versionState: hiddenValue(page.body, 'versionState'),
    body: '核对双 BOM 底稿', reportBodyMaxWords: '1000', reportType: 'research',
    preResearchMode: 'manual', preResearchContent: raw,
  }, cookies);
  assert.equal(res.statusCode, 303, res.body);
  const topic = db.get('SELECT * FROM topics WHERE id = :id', { id: Number(res.headers.location.split('/').pop()) });
  assert.equal(topic.pre_research_mode, 'manual');
  privateRow = db.get('SELECT * FROM topic_pre_research WHERE topic_id = :id', { id: topic.id });
  assert.equal(privateRow.content, expected);
  assert.equal(privateRow.bytes, bytes);
  assert.equal(privateRow.sha256, sha);
  const claim3 = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders })).json();
  assertClaimPayload(claim3, topic.id);
  res = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${topic.id}/fail`, headers: workerHeaders,
    payload: { message: '测试中断', generation: claim3.maintenanceGeneration, leaseToken: claim3.leaseToken },
  });
  assert.equal(res.statusCode, 200);
  res = await post(app, `/admin/topics/${topic.id}/requeue`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);
  const claim4 = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders })).json();
  assertClaimPayload(claim4, topic.id);
  assert.equal(claim4.topic.resubmits, 0);
  res = await post(app, `/admin/topics/${topic.id}/cancel`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);
});

test('再审议领取 Fail-Closed：manual 私有记录缺行或摘要不一致时中断异常任务、释放租约且不阻塞后续任务', async () => {
  const { app, db } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const claimOnce = async () => {
    const res = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders });
    assert.equal(res.statusCode, 200, res.body);
    return { json: res.json(), body: res.body };
  };
  const createReview = async (title, marker) => {
    const report = seedReviewReport(app, title);
    const page = await app.inject({ url: `/admin/reports/${report.id}/review`, cookies });
    const content = `# ${marker}\n\n再审议人工底稿正文。\n`;
    const res = await post(app, `/admin/reports/${report.id}/review`, {
      _csrf: admin.csrf, version: report.current_version_id, versionState: hiddenValue(page.body, 'versionState'),
      body: `${title} 审议要求`, reportBodyMaxWords: '1000', reportType: 'research',
      preResearchMode: 'manual', preResearchContent: content,
    }, cookies);
    assert.equal(res.statusCode, 303, res.body);
    const id = Number(res.headers.location.split('/').pop());
    return { id, content, topic: db.get('SELECT * FROM topics WHERE id = :id', { id }) };
  };
  const assertInterrupted = (id, marker) => {
    const bad = db.get('SELECT * FROM topics WHERE id = :id', { id });
    assert.equal(bad.status, 'failed');
    assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_execution_leases WHERE topic_id = :id', { id }).n, 0);
    const events = db.all('SELECT message FROM topic_events WHERE topic_id = :id', { id }).map((e) => e.message || '').join('\n');
    assert.match(events, /人工预研材料记录缺失或完整性校验失败/);
    assert.ok(!events.includes(marker));
  };

  // 场景一：queued 中的 manual 再审议私有记录缺失，异常任务中断，同次领取返回后续健康任务。
  const badA = await createReview('队列缺行再审议', 'RR_CLAIM_QUEUED_MISSING_361');
  db.run('DELETE FROM topic_pre_research WHERE topic_id = :id', { id: badA.id });
  const goodA = await createReview('队列缺行后续健康', 'RR_CLAIM_HEALTHY_A_361');
  const claimA = await claimOnce();
  assert.equal(claimA.json.topic.id, goodA.id);
  assert.equal(claimA.json.topic.preResearchMode, 'manual');
  assert.equal(claimA.json.topic.preResearch.content, goodA.content);
  assert.ok(!claimA.body.includes('RR_CLAIM_QUEUED_MISSING_361'));
  assertInterrupted(badA.id, 'RR_CLAIM_QUEUED_MISSING_361');
  app.topics.cancel(goodA.id, 'admin');

  // 场景二：queued 中的 manual 再审议摘要不一致，同样中断并继续领取后续任务。
  const badB = await createReview('队列摘要错误再审议', 'RR_CLAIM_QUEUED_SHA_361');
  db.run('UPDATE topic_pre_research SET sha256 = :sha WHERE topic_id = :id', { id: badB.id, sha: '0'.repeat(64) });
  const goodB = await createReview('队列摘要后续健康', 'RR_CLAIM_HEALTHY_B_361');
  const claimB = await claimOnce();
  assert.equal(claimB.json.topic.id, goodB.id);
  assert.equal(claimB.json.topic.preResearch.content, goodB.content);
  assert.ok(!claimB.body.includes('RR_CLAIM_QUEUED_SHA_361'));
  assertInterrupted(badB.id, 'RR_CLAIM_QUEUED_SHA_361');
  app.topics.cancel(goodB.id, 'admin');

  // 场景三：discussing 中的 manual 再审议重领时私有记录缺失，释放旧租约并继续领取后续任务。
  const badC = await createReview('重领缺行再审议', 'RR_CLAIM_ACTIVE_MISSING_361');
  const goodC = await createReview('重领缺行后续健康', 'RR_CLAIM_HEALTHY_C_361');
  const firstC = await claimOnce();
  assert.equal(firstC.json.topic.id, badC.id);
  assert.equal(firstC.json.topic.preResearch.content, badC.content);
  db.run('DELETE FROM topic_pre_research WHERE topic_id = :id', { id: badC.id });
  const claimC = await claimOnce();
  assert.equal(claimC.json.topic.id, goodC.id);
  assert.equal(claimC.json.topic.preResearch.content, goodC.content);
  assert.ok(!claimC.body.includes('RR_CLAIM_ACTIVE_MISSING_361'));
  assertInterrupted(badC.id, 'RR_CLAIM_ACTIVE_MISSING_361');
  const staleComplete = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${badC.id}/complete`, headers: workerHeaders,
    payload: { markdown: '# 旧租约不应成功', generation: firstC.json.maintenanceGeneration, leaseToken: firstC.json.leaseToken },
  });
  assert.equal(staleComplete.statusCode, 409);
  app.topics.cancel(goodC.id, 'admin');

  // 场景四：discussing 中的 manual 再审议重领时摘要错误，同样释放租约并继续领取后续任务。
  const badD = await createReview('重领摘要错误再审议', 'RR_CLAIM_ACTIVE_SHA_361');
  const goodD = await createReview('重领摘要后续健康', 'RR_CLAIM_HEALTHY_D_361');
  const firstD = await claimOnce();
  assert.equal(firstD.json.topic.id, badD.id);
  db.run('UPDATE topic_pre_research SET sha256 = :sha WHERE topic_id = :id', { id: badD.id, sha: '0'.repeat(64) });
  const claimD = await claimOnce();
  assert.equal(claimD.json.topic.id, goodD.id);
  assert.equal(claimD.json.topic.preResearch.content, goodD.content);
  assert.ok(!claimD.body.includes('RR_CLAIM_ACTIVE_SHA_361'));
  assertInterrupted(badD.id, 'RR_CLAIM_ACTIVE_SHA_361');
  app.topics.cancel(goodD.id, 'admin');
});

test('领取 Fail-Closed：manual 私有记录缺失或摘要不一致时明确中断异常议题并释放执行资格，不阻塞后续队列', async () => {
  const { app, db, sent } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const claimOnce = async () => {
    const res = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const assertInterrupted = (badId, marker) => {
    const bad = db.get('SELECT * FROM topics WHERE id = :id', { id: badId });
    assert.equal(bad.status, 'failed');
    assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_execution_leases WHERE topic_id = :id', { id: badId }).n, 0);
    const events = db.all('SELECT message FROM topic_events WHERE topic_id = :id', { id: badId }).map((e) => e.message || '').join('\n');
    assert.match(events, /人工预研材料记录缺失或完整性校验失败/);
    assert.ok(!events.includes(marker));
  };

  // 每个合成议题使用独立来源地址，避免同源提交限流（5 次/小时）干扰领取队列验证。
  let sourceSeq = 0;
  const createPending = (opts) => createPendingDiscussion(app, db, sent, {
    ...opts, remoteAddress: `198.51.100.${++sourceSeq}`,
  });

  // 场景一：queued 中的 manual 私有记录缺失，异常议题被中断，同一领取请求继续返回后面的正常议题
  const badA = await createPending({ title: '领取校验缺失议题', email: 'bad-a@example.com' });
  const markerA = 'PRERESEARCH_MISSING_MARKER_334';
  let res = await approveManual(app, badA.id, admin.csrf, cookies, `# ${markerA}\n\n不可变内容。\n`);
  assert.equal(res.statusCode, 303);
  db.run('DELETE FROM topic_pre_research WHERE topic_id = :id', { id: badA.id });
  const goodA = await createPending({ title: '后续正常议题 A', email: 'good-a@example.com' });
  res = await post(app, `/admin/topics/${goodA.id}/approve`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);
  const claimA = await claimOnce();
  assert.equal(claimA.topic.id, goodA.id, '异常议题不得阻塞后续正常议题领取');
  assert.equal(claimA.topic.preResearchMode, 'none');
  assertInterrupted(badA.id, markerA);
  app.topics.cancel(goodA.id, 'admin');

  // 场景二：queued 中 manual 摘要不一致，同样中断异常议题并领取后续正常议题
  const badB = await createPending({ title: '领取校验摘要议题', email: 'bad-b@example.com' });
  const markerB = 'PRERESEARCH_MISMATCH_MARKER_334';
  res = await approveManual(app, badB.id, admin.csrf, cookies, `# ${markerB}\n\n不可变内容。\n`);
  assert.equal(res.statusCode, 303);
  db.run('UPDATE topic_pre_research SET sha256 = :sha WHERE topic_id = :id', { id: badB.id, sha: '0'.repeat(64) });
  const goodB = await createPending({ title: '后续正常议题 B', email: 'good-b@example.com' });
  res = await post(app, `/admin/topics/${goodB.id}/approve`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);
  const claimB = await claimOnce();
  assert.equal(claimB.topic.id, goodB.id, '摘要不一致的异常议题不得阻塞队列');
  assertInterrupted(badB.id, markerB);
  app.topics.cancel(goodB.id, 'admin');

  // 场景三：已在 discussing 的议题私有记录运行期丢失，重领时中断并释放旧租约，继续领取后续正常议题
  const badC = await createPending({ title: '领取校验续做议题', email: 'bad-c@example.com' });
  const markerC = 'PRERESEARCH_ACTIVE_MARKER_334';
  res = await approveManual(app, badC.id, admin.csrf, cookies, `# ${markerC}\n\n不可变内容。\n`);
  assert.equal(res.statusCode, 303);
  const firstClaim = await claimOnce();
  assert.equal(firstClaim.topic.id, badC.id);
  db.run('DELETE FROM topic_pre_research WHERE topic_id = :id', { id: badC.id });
  const goodC = await createPending({ title: '后续正常议题 C', email: 'good-c@example.com' });
  res = await post(app, `/admin/topics/${goodC.id}/approve`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);
  const claimC = await claimOnce();
  assert.equal(claimC.topic.id, goodC.id, 'discussing 中的异常议题不得阻塞新议题');
  assertInterrupted(badC.id, markerC);
});

test('清理路径：remove / withdraw / purgeRejected / purgeUnverified 均删除私有材料', async () => {
  const { app, db, sent } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const append = (id, text = '私有材料') => {
    db.run(`INSERT OR REPLACE INTO topic_pre_research(topic_id, content, bytes, sha256, updated_at)
      VALUES(:id, :text, :bytes, :sha, '2026-12-01T00:00:00.000Z')`, {
      id, text, bytes: Buffer.byteLength(text, 'utf8'), sha: createHash('sha256').update(text).digest('hex'),
    });
    db.run("UPDATE topics SET pre_research_mode = 'manual' WHERE id = :id", { id });
  };

  // remove
  const a = await createPendingDiscussion(app, db, sent, { title: '删除清理议题', email: 'remove@example.com' });
  append(a.id);
  app.topics.remove(a.id, 'admin');
  assert.equal(topicRow(db, a.pid), undefined);
  assert.equal(preCount(db, a.id), 0);

  // withdraw
  const b = await createPendingDiscussion(app, db, sent, { title: '撤回清理议题', email: 'withdraw@example.com' });
  assert.equal(preCount(db, b.id), 0, '待审批初始无私有材料');
  append(b.id);
  app.topics.withdraw(b.pid);
  assert.equal(topicRow(db, b.pid), undefined);
  assert.equal(preCount(db, b.id), 0);

  // purgeRejected：入队后拒绝保留记录，过期物理清理时删除
  const c = await createPendingDiscussion(app, db, sent, { title: '过期拒绝议题', email: 'reject@example.com' });
  let res = await approveManual(app, c.id, admin.csrf, cookies, '将被拒绝的底稿');
  assert.equal(res.statusCode, 303);
  app.topics.reject(c.id, '范围不符', 'admin', { allowResubmit: true });
  assert.equal(preCount(db, c.id), 1, '拒绝本身保留审批冻结的快照');
  db.run("UPDATE topics SET reviewed_at = '2020-01-01T00:00:00.000Z' WHERE id = :id", { id: c.id });
  assert.equal(app.topics.purgeRejected(), 1);
  assert.equal(topicRow(db, c.pid), undefined);
  assert.equal(preCount(db, c.id), 0);

  // purgeUnverified：即使存在异常残留私有记录也必须显式清理
  const d = app.topics.create({ title: '未校验过期议题', body: '说明', email: 'unverified@example.com' }).topic;
  append(d.id);
  db.run("UPDATE topics SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = :id", { id: d.id });
  assert.equal(app.topics.purgeUnverified(), 1);
  assert.equal(db.get('SELECT 1 AS x FROM topics WHERE id = :id', { id: d.id }), undefined);
  assert.equal(preCount(db, d.id), 0);
});

test('生命周期：拒绝重提清除材料/模型快照/目录绑定/进度与结果，并按重提代次重新审批', async () => {
  const { app, db, sent } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const { id, pid, grant } = await createPendingDiscussion(app, db, sent, { title: '重提清理议题', email: 'resubmit@example.com' });
  const owner = { [grant.name]: grant.value };
  const contentA = '# 底稿 A PRERESEARCH_RESUBMIT_MARKER_334\n\n旧代线索。\n';
  let res = await approveManual(app, id, admin.csrf, cookies, contentA);
  assert.equal(res.statusCode, 303);
  assert.equal(preCount(db, id), 1);
  const claim = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders })).json();
  assert.equal(claim.topic.preResearch.content, normalizePreResearchText(contentA));
  assert.ok(db.get('SELECT 1 AS x FROM topic_model_configs WHERE topic_id = :id', { id }), '首次领取应冻结模型快照');
  const report = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${id}/report`, headers: workerHeaders,
    payload: { generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken, stage: 'r1',
      workdir: 'debates/001-sota-old', progress: { current: 'r1', stages: [{ key: 'r1', status: 'done' }] } },
  });
  assert.equal(report.statusCode, 200);

  // 取消 → 重新排队 → 拒绝（允许重提）→ 提交人修改重提
  await post(app, `/admin/topics/${id}/cancel`, { _csrf: admin.csrf }, cookies);
  await post(app, `/admin/topics/${id}/requeue`, { _csrf: admin.csrf }, cookies);
  res = await post(app, `/admin/topics/${id}/reject`, { _csrf: admin.csrf, reason: '请收窄范围', allow_resubmit: '1' }, cookies);
  assert.equal(res.statusCode, 303);
  assert.equal(topicRow(db, pid).status, 'rejected');
  assert.equal(preCount(db, id), 1, '拒绝保留快照以支持原记录查看');
  // 人工写入结果残留以验证所有执行态字段均被重提清除
  db.run(`UPDATE topics SET result_title = '旧标题', result_summary = '旧摘要', result_md = '# 旧终稿', finished_at = '2026-12-01T00:00:00.000Z'
    WHERE id = :id`, { id });
  res = await post(app, `/topics/${pid}/resubmit`, { title: '重提清理议题（修订）', body: '补充后的说明' }, owner);
  assert.equal(res.statusCode, 303);
  assert.equal(res.headers.location, `/topics/${pid}?ok=resubmitted`);
  const afterResubmit = topicRow(db, pid);
  assert.equal(afterResubmit.status, 'pending');
  assert.equal(afterResubmit.resubmits, 1);
  assert.equal(afterResubmit.pre_research_mode, 'none');
  assert.equal(afterResubmit.workdir, null);
  assert.equal(afterResubmit.started_at, null);
  assert.equal(afterResubmit.finished_at, null);
  assert.equal(afterResubmit.progress, '{}');
  assert.equal(afterResubmit.result_title, null);
  assert.equal(afterResubmit.result_summary, null);
  assert.equal(afterResubmit.result_md, null);
  assert.equal(preCount(db, id), 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM topic_model_configs WHERE topic_id = :id', { id }).n, 0);
  const revision = db.get('SELECT * FROM topic_revisions WHERE topic_id = :id ORDER BY round DESC LIMIT 1', { id });
  assert.equal(revision.round, 1);
  assert.ok(!JSON.stringify(revision).includes('PRERESEARCH_RESUBMIT_MARKER_334'));
  const ownerPage = await app.inject({ url: `/topics/${pid}?ok=resubmitted`, cookies: owner });
  assert.ok(!ownerPage.body.includes('PRERESEARCH_RESUBMIT_MARKER_334'));

  // 再审批 none：无可下发底稿，resubmits=1，首次开始不复用旧目录
  res = await post(app, `/admin/topics/${id}/approve`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);
  assert.equal(preCount(db, id), 0);
  const claimNone = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders })).json();
  assert.equal(claimNone.topic.resubmits, 1);
  assert.equal(claimNone.topic.preResearchMode, 'none');
  assert.ok(!('preResearch' in claimNone.topic));
  assert.equal(claimNone.resumed, false, '重提清空 started_at/workdir 后新审批必须按首次开始');
  // 新代次再次拒绝重提并审批 manual 底稿 B
  await post(app, `/admin/topics/${id}/cancel`, { _csrf: admin.csrf }, cookies);
  await post(app, `/admin/topics/${id}/requeue`, { _csrf: admin.csrf }, cookies);
  res = await post(app, `/admin/topics/${id}/reject`, { _csrf: admin.csrf, reason: '继续收窄', allow_resubmit: '1' }, cookies);
  assert.equal(res.statusCode, 303);
  res = await post(app, `/topics/${pid}/resubmit`, { title: '重提清理议题（第二版）', body: '进一步收窄' }, owner);
  assert.equal(res.statusCode, 303);
  assert.equal(topicRow(db, pid).resubmits, 2);
  const contentB = '# 底稿 B PRERESEARCH_RESUBMIT_B_MARKER_334\n\n新代线索。\n';
  res = await approveManual(app, id, admin.csrf, cookies, contentB);
  assert.equal(res.statusCode, 303);
  const claimB = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders })).json();
  assert.equal(claimB.topic.resubmits, 2);
  assert.equal(claimB.topic.preResearchMode, 'manual');
  assert.equal(claimB.topic.preResearch.content, normalizePreResearchText(contentB));
  assert.notEqual(claimB.topic.preResearch.sha256, createHash('sha256').update(normalizePreResearchText(contentA)).digest('hex'));
  assert.equal(claimB.resumed, false);
  assert.ok(!JSON.stringify(claimB.topic).includes('PRERESEARCH_RESUBMIT_MARKER_334'));
});

// ---------- 隐私边界与安全转义 ----------

test('隐私边界：管理员安全展示、最小审计、公开页面/邮件/发布/动态与日志零泄露', async () => {
  const { app, db, sent, pushed, logs } = await makeApp({ capturePush: true });
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const { id, pid, grant } = await createPendingDiscussion(app, db, sent, { title: '隐私边界议题', email: 'privacy@example.com' });
  const marker = 'PRERESEARCH_SECRET_MARKER_334';
  const secret = 'AKIAABCDEFGHIJKLMNOP';
  const content = `# ${marker}\n\n疑似凭据：${secret}\n<script>alert(1)</script><img src=x onerror=alert(1)>\n`;
  const flush = async () => {
    await new Promise((ok) => setImmediate(ok));
    await new Promise((ok) => setImmediate(ok));
  };
  const assertLogsClean = (where) => {
    const text = logs.join('\n');
    assert.ok(!text.includes(marker), `${where}：错误日志不得包含原文标记`);
    assert.ok(!text.includes(secret), `${where}：错误日志不得包含疑似凭据`);
  };
  const assertEventsClean = (where) => {
    const text = db.all('SELECT message FROM topic_events WHERE topic_id = :id', { id }).map((e) => e.message || '').join('\n');
    assert.ok(!text.includes(marker), `${where}：议题动态不得包含原文标记`);
    assert.ok(!text.includes(secret), `${where}：议题动态不得包含疑似凭据`);
  };

  // 携带唯一标记的 4xx 审批失败：不改变状态、不留材料、不发邮件、不写日志
  let res = await approveManual(app, id, admin.csrf, cookies, content, { preResearchMode: 'foo' });
  assert.equal(res.statusCode, 400);
  assert.equal(topicRow(db, pid).status, 'pending');
  assert.equal(preCount(db, id), 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'topic.approve'").n, 0);
  assert.ok(!res.cookies.some((c) => c.name === 'rs_flash'));
  await flush();
  assert.equal(sent.some((m) => /议题已通过审批/.test(m.subject)), false);
  assertLogsClean('4xx 审批失败');

  // 携带唯一标记的 413 审批失败：不回显超限正文
  res = await approveManual(app, id, admin.csrf, cookies, `${marker}\n${'a'.repeat(PRE_RESEARCH_MAX_BYTES)}`);
  assert.equal(res.statusCode, 413);
  assert.equal(topicRow(db, pid).status, 'pending');
  assert.equal(preCount(db, id), 0);
  assert.ok(!res.body.includes(marker), '413 响应不得回显超限正文');
  assert.ok(!res.cookies.some((c) => c.name === 'rs_flash'));
  await flush();
  assertLogsClean('413 审批失败');

  // 事务写入失败（审计写入异常）携带标记：整事务回滚、无材料残留、错误日志被捕获且不含正文
  db.run("CREATE TRIGGER fail_approve_audit BEFORE INSERT ON audit WHEN NEW.action = 'topic.approve' BEGIN SELECT RAISE(ABORT, 'simulated audit write failure'); END");
  const logsBeforeTxFailure = logs.length;
  try {
    res = await approveManual(app, id, admin.csrf, cookies, content);
  } finally {
    db.run('DROP TRIGGER fail_approve_audit');
  }
  assert.equal(res.statusCode, 500);
  assert.equal(topicRow(db, pid).status, 'pending');
  assert.equal(preCount(db, id), 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'topic.approve'").n, 0);
  await flush();
  const txFailureLogs = logs.slice(logsBeforeTxFailure).join('\n');
  assert.match(txFailureLogs, /simulated audit write failure/, '测试日志器应捕获事务写入失败');
  assertLogsClean('事务写入失败');
  assert.equal(sent.some((m) => /议题已通过审批/.test(m.subject)), false);
  assertEventsClean('事务写入失败后');

  // 成功审批
  res = await approveManual(app, id, admin.csrf, cookies, content);
  assert.equal(res.statusCode, 303);
  await flush();
  assert.ok(sent.some((m) => /议题已通过审批/.test(m.subject)), '应发送审批通过通知');

  // 管理员详情页：预览脱敏、原文转义并默认折叠
  const detail = await app.inject({ url: `/admin/topics/${id}`, cookies });
  assert.equal(detail.statusCode, 200);
  assert.ok(detail.body.includes('AKIA[已脱敏]'));
  assert.ok(detail.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!detail.body.includes('<script>alert(1)</script>'));
  assert.match(detail.body, /<details class="fold pre-research-raw"><summary>展开查看原文/);
  assert.ok(!/<details class="fold pre-research-raw" open/.test(detail.body));
  // 列表不携带原文
  const adminList = await app.inject({ url: '/admin/topics', cookies });
  assert.ok(!adminList.body.includes(marker));

  // 审计只记最小元数据，不含原文/标记/疑似敏感值
  const audits = db.all("SELECT action, detail FROM audit");
  for (const row of audits) assert.ok(!JSON.stringify(row).includes(marker) && !String(row.detail || '').includes(secret));
  const approveAudit = JSON.parse(db.get("SELECT detail FROM audit WHERE action = 'topic.approve' ORDER BY id DESC LIMIT 1").detail);
  assert.equal(approveAudit.preResearchMode, 'manual');
  assert.equal(typeof approveAudit.preResearchBytes, 'number');
  assert.equal(typeof approveAudit.preResearchSha256, 'string');
  assert.ok(!('preResearchContent' in approveAudit));
  const revisions = db.all('SELECT * FROM topic_revisions WHERE topic_id = :id', { id });
  assert.ok(!JSON.stringify(revisions).includes(marker));

  // 前台列表与详情（匿名、提交人）不泄露
  for (const [url, optCookies] of [['/topics', undefined], [`/topics/${pid}`, undefined], [`/topics/${pid}`, { [grant.name]: grant.value }]]) {
    const page = await app.inject({ url, cookies: optCookies });
    assert.ok(!page.body.includes(marker), url);
    assert.ok(!page.body.includes(secret), url);
  }

  // 开始讨论通知
  const claim = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders })).json();
  assert.equal(claim.topic.id, id);
  await flush();
  assert.ok(sent.some((m) => /议题开始讨论/.test(m.subject)), '应发送开始讨论通知');

  // 讨论中断通知
  res = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${id}/fail`, headers: workerHeaders,
    payload: { message: '阶段失败', generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(topicRow(db, pid).status, 'failed');
  await flush();
  assert.ok(sent.some((m) => /议题讨论中断/.test(m.subject)), '应发送中断通知');
  assertLogsClean('讨论中断');
  assertEventsClean('讨论中断');

  // 重新排队并恢复讨论通知
  res = await post(app, `/admin/topics/${id}/requeue`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);
  const claim2 = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders })).json();
  assert.equal(claim2.topic.id, id);
  await flush();
  assert.ok(sent.some((m) => /议题已恢复讨论/.test(m.subject)), '应发送恢复讨论通知');
  assertLogsClean('恢复讨论');

  // 完成通知
  const markdown = '# 隐私边界报告\n\n> 版本：v1.0 | 更新日期：2026-12-29\n\n## 结论\n\n普通终稿正文。\n';
  res = await app.inject({
    method: 'POST', url: `/internal/worker/topics/${id}/complete`, headers: workerHeaders,
    payload: { markdown, title: '隐私边界报告', summary: '摘要', generation: claim2.maintenanceGeneration, leaseToken: claim2.leaseToken },
  });
  assert.equal(res.statusCode, 200);
  await flush();
  assert.ok(sent.some((m) => /议题讨论完成/.test(m.subject)), '应发送完成通知');
  assertLogsClean('讨论完成');

  // 发布到待审稿并上架为公开报告
  res = await post(app, `/admin/topics/${id}/publish`, { _csrf: admin.csrf }, cookies);
  assert.equal(res.statusCode, 303);
  assert.match(res.headers.location, /^\/admin\/drafts\//);
  const draftId = res.headers.location.split('/').pop();
  const draft = db.get('SELECT raw, meta FROM drafts WHERE id = :id', { id: draftId });
  assert.ok(draft);
  assert.ok(!draft.raw.includes(marker));
  assert.ok(!draft.meta.includes(marker));
  const draftPage = await app.inject({ url: `/admin/drafts/${draftId}`, cookies });
  assert.ok(!draftPage.body.includes(marker));
  res = await post(app, `/admin/drafts/${draftId}/commit`, {
    _csrf: admin.csrf, title: '隐私边界报告', category: 'discussion', target: 'new', slug: 'pre-research-privacy',
    visibility: 'public', publish: '1', summary: '摘要', tags: '',
  }, cookies);
  assert.equal(res.statusCode, 303);
  const reportRow = db.get("SELECT * FROM reports WHERE slug = 'pre-research-privacy'");
  assert.ok(reportRow);
  const versionContent = db.get('SELECT content FROM versions WHERE report_id = :id', { id: reportRow.id });
  assert.ok(!versionContent.content.includes(marker));
  const publicReport = await app.inject({ url: '/r/pre-research-privacy' });
  assert.equal(publicReport.statusCode, 200);
  assert.ok(!publicReport.body.includes(marker));
  assert.ok(!publicReport.body.includes(secret));
  await flush();
  assert.ok(sent.some((m) => /报告已公开发布/.test(m.subject)), '应发送报告发布通知');

  // 通知全部执行后核对邮件、PushPlus、事件、审计与日志
  const allMails = sent.map((m) => `${m.subject}\n${m.text}`).join('\n');
  assert.ok(!allMails.includes(marker));
  assert.ok(!allMails.includes(secret));
  assert.ok(pushed.length > 0, '应捕获管理员 PushPlus 通知');
  const allPushes = pushed.map((m) => `${m.title}\n${m.content}`).join('\n');
  assert.ok(!allPushes.includes(marker));
  assert.ok(!allPushes.includes(secret));
  assert.ok(logs.length > 0, '测试日志器应捕获错误日志');
  assertLogsClean('全流程结束');
  assertEventsClean('全流程结束');
  const finalAudits = db.all('SELECT action, detail FROM audit');
  for (const row of finalAudits) {
    assert.ok(!JSON.stringify(row).includes(marker));
    assert.ok(!String(row.detail || '').includes(secret));
  }
  const allEvents = db.all('SELECT message FROM topic_events WHERE topic_id = :id', { id }).map((e) => e.message || '').join('\n');
  assert.ok(!allEvents.includes(marker));
  assert.ok(!allEvents.includes(secret));

  // 管理员详情页仍可查看原文（仅管理员入口）
  const finalDetail = await app.inject({ url: `/admin/topics/${id}`, cookies });
  assert.equal(finalDetail.statusCode, 200);
  assert.ok(finalDetail.body.includes(marker));
});

test('预研材料摘要完整渲染 64 位 SHA-256，长连续标识样式可折行且不裁切', () => {
  const sha = createHash('sha256').update('预研摘要样式回归', 'utf8').digest('hex');
  assert.equal(sha.length, 64);
  const page = String(preResearchSummaryPanel(
    { kind: 'discussion', pre_research_mode: 'manual' },
    { bytes: 75398, sha256: sha, preview: '脱敏预览正文', content: '# 原文\n\n完整正文。' },
  ));
  assert.match(page, /<section class="panel pre-research-summary" data-pre-research-summary>/);
  assert.ok(page.includes(`SHA-256：<code class="inline">${sha}</code>`), '使用既有 code.inline 完整展示 64 位十六进制摘要');
  assert.equal((page.match(new RegExp(sha, 'g')) || []).length, 1);
  assert.doesNotMatch(page, /<code class="inline">[0-9a-f]{8}…<\/code>/);
  assert.match(page, /模式：人工预研材料（manual） · UTF-8 字节数：75398 · SHA-256：/);
  assert.match(page, /<pre class="pre-research-preview">脱敏预览正文<\/pre>/);
  assert.match(page, /<details class="fold pre-research-raw"><summary>展开查看原文（纯文本）<\/summary>\s*<pre class="pre-research-raw"># 原文\n\n完整正文。<\/pre>/);

  const css = readFileSync(join(ROOT, 'public/css/admin.css'), 'utf8');
  const codeRule = css.match(/(?:^|\n)code\.inline\s*\{[^}]*\}/)?.[0] || '';
  assert.match(codeRule, /overflow-wrap: break-word;/, '旧浏览器回退规则');
  assert.match(codeRule, /overflow-wrap: anywhere;/, 'code.inline 允许在长标识字符间断行');
  assert.doesNotMatch(codeRule, /white-space:\s*nowrap|text-overflow:\s*ellipsis|overflow:\s*hidden/);
  const panelDescRule = css.match(/\.panel > \.desc\s*\{[^}]*\}/)?.[0] || '';
  assert.match(panelDescRule, /overflow-wrap: anywhere;/);
  const descRule = css.match(/(?:^|\n)\.desc\s*\{[^}]*\}/)?.[0] || '';
  assert.match(descRule, /overflow-wrap: anywhere;/);
  const flashRule = css.match(/(?:^|\n)\.flash\s*\{[^}]*\}/)?.[0] || '';
  assert.match(flashRule, /overflow-wrap: anywhere;/);
  assert.doesNotMatch(flashRule, /white-space:\s*nowrap|text-overflow:\s*ellipsis/);
  const panelRule = css.match(/(?:^|\n)\.panel\s*\{[^}]*\}/)?.[0] || '';
  assert.match(panelRule, /min-width: 0;/);
  const gridPanelRule = css.match(/\.grid-2 > \.panel\s*\{[^}]*\}/)?.[0] || '';
  assert.match(gridPanelRule, /min-width: 0;/, 'Grid 子面板随可用列宽收缩，不被长标识撑破');
  const gridRule = css.match(/(?:^|\n)\.grid-2\s*\{[^}]*\}/)?.[0] || '';
  assert.match(gridRule, /minmax\(min\(260px, 100%\), 1fr\)/, '窄屏 320px 下网格列宽不超过容器');
  assert.match(css, /@media \(max-width: 720px\) \{[\s\S]*?\.tbl td \{[^}]*overflow-wrap: anywhere;/);
});

test('后台交互静态契约：本地 UTF-8 读入、规范化字节计数与互斥模式切换', () => {
  const js = readFileSync(join(ROOT, 'public/js/admin.js'), 'utf8');
  assert.match(js, /new TextDecoder\('utf-8', \{ fatal: true \}\)/);
  assert.match(js, /preResearchNormalize/);
  assert.match(js, /data-pre-research-form/);
  assert.match(js, /data-pre-research-file/);
  assert.match(js, /data-pre-research-content/);
  assert.match(js, /data-pre-research-count/);
  assert.match(js, /131,072/);
  const html = readFileSync(join(ROOT, 'src/views/admin-topics.js'), 'utf8');
  assert.match(html, /preResearchFields/);
  assert.match(html, /preResearchSummaryPanel/);
});

test('后台交互：迟到的预研文件读取不改变模式或覆盖更新内容，手动编辑取消旧读取', () => {
  const script = readFileSync(join(ROOT, 'public/js/admin.js'), 'utf8');
  function listenable(extra = {}) {
    return {
      listeners: {},
      addEventListener(type, fn) { this.listeners[type] = fn; },
      ...extra,
    };
  }
  const radios = [
    listenable({ value: 'none', checked: true }),
    listenable({ value: 'manual', checked: false }),
  ];
  const manualBox = listenable({ hidden: true });
  const textarea = listenable({ value: '', disabled: true });
  const fileInput = listenable({ files: [], value: '', disabled: true });
  const counter = listenable({ textContent: '', className: '' });
  const errorNode = listenable({ textContent: '' });
  const form = {
    getAttribute(name) { return name === 'data-max-bytes' ? String(PRE_RESEARCH_MAX_BYTES) : null; },
    querySelectorAll(selector) {
      if (selector === 'input[name="preResearchMode"]') return radios;
      return [];
    },
    querySelector(selector) {
      if (selector === 'input[name="preResearchMode"]:checked') return radios.find((r) => r.checked) || null;
      if (selector === 'input[name="preResearchMode"][value="manual"]') return radios.find((r) => r.value === 'manual') || null;
      if (selector === '[data-pre-research-manual]') return manualBox;
      if (selector === '[data-pre-research-content]') return textarea;
      if (selector === '[data-pre-research-file]') return fileInput;
      if (selector === '[data-pre-research-count]') return counter;
      if (selector === '[data-pre-research-error]') return errorNode;
      return null;
    },
  };
  const document = {
    querySelectorAll(selector) { return selector === '[data-pre-research-form]' ? [form] : []; },
    querySelector() { return null; },
    getElementById() { return null; },
    addEventListener() {},
    createElement() { return listenable(); },
    createTextNode(text) { return listenable({ textContent: text }); },
  };
  const readers = [];
  function FakeFileReader() {
    this.result = null;
    this.aborted = false;
    this.onload = null;
    this.onerror = null;
    readers.push(this);
  }
  FakeFileReader.prototype.readAsArrayBuffer = function readAsArrayBuffer(file) { this.file = file; };
  FakeFileReader.prototype.abort = function abort() { this.aborted = true; };
  runInNewContext(script, {
    document, window: {}, console, TextDecoder, TextEncoder, Uint8Array,
    FileReader: FakeFileReader, setTimeout: () => 0, clearTimeout: () => {},
    AbortController, Event: function Event() {}, fetch: () => Promise.resolve(),
  });
  const setMode = (value) => {
    radios.forEach((r) => { r.checked = r.value === value; });
    const radio = radios.find((r) => r.value === value);
    radio.listeners.change({ target: radio });
  };
  const chooseFile = (name) => {
    fileInput.files = [{ name }];
    fileInput.value = name;
    fileInput.listeners.change({ target: fileInput });
    return readers[readers.length - 1];
  };
  const finish = (reader, text) => {
    const bytes = new TextEncoder().encode(text);
    reader.result = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    reader.onload && reader.onload();
  };

  // 读取完成前切回 none：迟到回调不得恢复 manual 或把材料填回表单。
  setMode('manual');
  assert.equal(manualBox.hidden, false);
  assert.equal(textarea.disabled, false);
  const staleModeReader = chooseFile('stale-mode.md');
  setMode('none');
  assert.equal(staleModeReader.aborted, true);
  assert.equal(radios.find((r) => r.value === 'none').checked, true);
  assert.equal(radios.find((r) => r.value === 'manual').checked, false);
  assert.equal(manualBox.hidden, true);
  assert.equal(textarea.disabled, true);
  finish(staleModeReader, '# 迟到材料\n');
  assert.equal(radios.find((r) => r.value === 'none').checked, true);
  assert.equal(radios.find((r) => r.value === 'manual').checked, false);
  assert.equal(manualBox.hidden, true);
  assert.equal(textarea.disabled, true);
  assert.equal(textarea.value, '');
  setMode('manual');
  assert.equal(textarea.value, '');

  // 连续选择两份文件、后选先完成、先选迟到完成：只能保留最新选择的内容。
  const firstReader = chooseFile('first.md');
  const secondReader = chooseFile('second.md');
  assert.equal(firstReader.aborted, true);
  finish(secondReader, '# 最新文件\n');
  assert.equal(textarea.value, '# 最新文件\n');
  finish(firstReader, '# 旧文件不应覆盖\n');
  assert.equal(textarea.value, '# 最新文件\n');
  assert.equal(errorNode.textContent, '');

  // 读取挂起期间手动编辑：旧文件读取被作废，不覆盖手动输入的文本。
  const editedReader = chooseFile('edited.md');
  textarea.value = '手动编辑内容';
  textarea.listeners.input({ target: textarea });
  assert.equal(editedReader.aborted, true);
  finish(editedReader, '# 文件内容不应覆盖手动编辑\n');
  assert.equal(textarea.value, '手动编辑内容');
  assert.match(counter.textContent, /当前约 \d+ 字节/);
});

test('后台脱敏预览：自定义规则编译异常时回退内置规则且详情页不 500', async () => {
  const { app, db, sent } = await makeApp();
  const admin = await adminCookie(app);
  const cookies = { rs_sess: admin.cookie };
  const { id } = await createPendingDiscussion(app, db, sent, { title: '坏规则回退议题' });
  db.run(`INSERT INTO rules(kind, name, pattern, ignore_case, action, enabled, created_at, updated_at)
    VALUES('regex', '坏正则', '[', 1, 'mask', 1, '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')`);
  const res = await approveManual(app, id, admin.csrf, cookies, '凭据 AKIAABCDEFGHIJKLMNOP 与普通内容');
  assert.equal(res.statusCode, 303);
  const detail = await app.inject({ url: `/admin/topics/${id}`, cookies });
  assert.equal(detail.statusCode, 200);
  assert.ok(detail.body.includes('AKIA[已脱敏]'));
});
