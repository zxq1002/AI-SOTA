// 报告短链接：短码生成、/s/<短码> 跳转与访问控制、改链接标识后仍有效、存量补齐迁移、报告页分享卡片与二维码
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { createStore } from '../src/services/store.js';
import { newShortCode, isShortCode, SHORT_ALPHABET, SHORT_LEN } from '../src/lib/short-code.js';
import { renderMarkdown } from '../src/lib/markdown.js';
import { reportPage } from '../src/views/public.js';
import { config } from '../src/config.js';
import { undoV18 } from './helpers/undo-migrations.js';

const tmp = mkdtempSync(join(tmpdir(), 'short-link-'));
const base = {
  siteTitle: '测试站点', siteTagline: '测试', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'pass-for-test-1',
  sessionSecret: 'secret', publishToken: 'env-token', secureCookies: false, trustProxy: false, maxUploadMB: 5, draftTtlDays: 14,
  dbPath: ':memory:', backupDir: join(tmp, 'backups'), dataDir: tmp, localConfigPath: join(tmp, 'none.json'),
};
const form = { 'content-type': 'application/x-www-form-urlencoded', host: 'reports.test' };
const apps = [];

after(async () => {
  for (const { app, db } of apps) { await app.close(); db.close(); }
  rmSync(tmp, { recursive: true, force: true });
});

async function makeApp() {
  const db = openDb(':memory:');
  const app = buildApp({ config: base, db });
  await app.ready();
  apps.push({ app, db });
  return { app, db };
}

const api = (app, method, url, payload) => app.inject({ method, url, payload, headers: { authorization: 'Bearer env-token' } });
const DOC = (title) => `# ${title}\n\n| 项目 | 内容 |\n|---|---|\n| 版本 | v1.0 |\n| 更新日期 | 2026-10-24 |\n\n这是一段足够长的正文摘要，用于验证短链接。\n\n## 第一章\n\n内容\n`;

async function publish(app, name, extra = {}) {
  const res = await api(app, 'POST', '/api/v1/publish', { filename: `${name}.md`, content: DOC(name), ...extra });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

async function adminCookies(app) {
  const res = await app.inject({ method: 'POST', url: '/admin/login', headers: form, payload: 'username=admin&password=pass-for-test-1' });
  return { rs_sess: res.cookies.find((c) => c.name === 'rs_sess').value };
}

const codeOf = (db, slug) => db.get('SELECT short_code FROM reports WHERE slug = :slug', { slug }).short_code;

// ---------------------------------------------------------------- 短码

test('短码：6 位、只含去掉易混淆字符后的字母表，格式校验严格', () => {
  assert.equal(SHORT_ALPHABET.length, 56);
  assert.ok(!/[0Oo1lI]/.test(SHORT_ALPHABET));
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const c = newShortCode();
    assert.equal(c.length, SHORT_LEN);
    assert.ok(isShortCode(c), c);
    seen.add(c);
  }
  assert.ok(seen.size > 1990, '随机短码不应大量重复');
  for (const bad of ['', 'abc', 'abcdefg', 'abc0de', 'abcde/', '../abc', 'ABCDE1', null, undefined]) assert.equal(isShortCode(bad), false, String(bad));
});

// ---------------------------------------------------------------- 跳转与访问控制

test('发布即分配短码；接口返回短链接，/s/<短码> 以 302 跳到规范地址且不缓存', async () => {
  const { app, db } = await makeApp();
  const res = await publish(app, '短链接报告');
  const code = codeOf(db, res.slug);
  assert.ok(isShortCode(code));
  assert.equal(res.shortUrl, `https://reports.test/s/${code}`);

  const r = await app.inject({ url: `/s/${code}` });
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, `/r/${encodeURIComponent(res.slug)}`);
  assert.equal(r.headers['cache-control'], 'private, no-store');

  const list = (await api(app, 'GET', '/api/v1/reports')).json().reports;
  assert.equal(list.find((x) => x.slug === res.slug).shortUrl, `https://reports.test/s/${code}`);
});

test('不存在、格式不符的短码返回 404；短码区分大小写', async () => {
  const { app, db } = await makeApp();
  const res = await publish(app, '大小写报告');
  const code = codeOf(db, res.slug);
  const flipped = [...code].map((ch) => (ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase())).join('');
  for (const c of ['zzzzzz', 'abc', 'abcdefg', encodeURIComponent('中文短码'), flipped === code ? 'yyyyyy' : flipped]) {
    if (c === code) continue;
    const r = await app.inject({ url: `/s/${c}` });
    assert.equal(r.statusCode, 404, c);
    assert.equal(r.headers.location, undefined);
  }
});

test('未上架、已下架的报告：读者打开短链接得到 404，不暴露链接标识；管理员仍可跳转预览', async () => {
  const { app, db } = await makeApp();
  const draft = (await api(app, 'POST', '/api/v1/publish', { filename: '草稿报告.md', content: DOC('草稿报告'), publish: false })).json();
  const dcode = codeOf(db, draft.slug);
  assert.equal(draft.published, false);
  let r = await app.inject({ url: `/s/${dcode}` });
  assert.equal(r.statusCode, 404);
  assert.ok(!r.body.includes(draft.slug));

  const pub = await publish(app, '将下架报告');
  const code = codeOf(db, pub.slug);
  assert.equal((await api(app, 'POST', `/api/v1/reports/${encodeURIComponent(pub.slug)}/status`, { status: 'unpublished' })).statusCode, 200);
  r = await app.inject({ url: `/s/${code}` });
  assert.equal(r.statusCode, 404);

  const cookies = await adminCookies(app);
  r = await app.inject({ url: `/s/${code}`, cookies });
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, `/r/${encodeURIComponent(pub.slug)}`);
  r = await app.inject({ url: `/s/${dcode}`, cookies });
  assert.equal(r.statusCode, 302);
});

test('私密报告：短链接跳到报告地址，由报告页要求输入访问口令', async () => {
  const { app, db } = await makeApp();
  const res = await publish(app, '私密短链报告', { visibility: 'private' });
  const r = await app.inject({ url: `/s/${codeOf(db, res.slug)}` });
  assert.equal(r.statusCode, 302);
  const page = await app.inject({ url: r.headers.location });
  assert.match(page.body, /访问口令/);
  assert.ok(!page.body.includes('data-share-pop'), '未解锁时不输出报告内容与分享卡片');
});

test('修改链接标识后短码不变，短链接跳到新地址', async () => {
  const { app, db } = await makeApp();
  const res = await publish(app, '改名前报告');
  const code = codeOf(db, res.slug);
  const report = app.store.getReportBySlug(res.slug);
  app.store.updateReport(report.id, { slug: 'renamed-report' }, 'test');
  assert.equal(codeOf(db, 'renamed-report'), code);
  const r = await app.inject({ url: `/s/${code}` });
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, '/r/renamed-report');
  assert.equal((await app.inject({ url: `/r/${encodeURIComponent(res.slug)}` })).statusCode, 404);
});

// ---------------------------------------------------------------- 迁移与存量补齐

test('v17 数据库升级到 v18 后，存量报告在启动时补齐互不相同的短码，再次启动不改变', () => {
  const path = join(tmp, 'migration-v17.sqlite');
  let db = openDb(path);
  let store = createStore(db);
  const t = new Date().toISOString();
  for (let i = 1; i <= 30; i++) {
    db.run(`INSERT INTO reports(slug, short_code, source_key, title, created_at, updated_at) VALUES(:s, NULL, :s, :s, :t, :t)`, { s: `legacy-${i}`, t });
  }
  undoV18(db);
  db.setMeta('schema_version', '17');
  db.close();

  db = openDb(path);
  assert.equal(db.getMeta('schema_version'), '26');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM reports WHERE short_code IS NULL').n, 30);
  store = createStore(db);
  const codes = db.all('SELECT slug, short_code FROM reports ORDER BY id').map((r) => ({ ...r }));
  assert.equal(codes.length, 30);
  assert.ok(codes.every((r) => isShortCode(r.short_code)));
  assert.equal(new Set(codes.map((r) => r.short_code)).size, 30);
  assert.equal(store.getReportByShortCode(codes[0].short_code).slug, 'legacy-1');
  assert.equal(store.getReportByShortCode('not-a-code'), null);
  assert.equal(store.assignShortCodes(), 0);
  db.close();

  db = openDb(path);
  createStore(db);
  assert.deepEqual(db.all('SELECT slug, short_code FROM reports ORDER BY id').map((r) => ({ ...r })), codes);
  assert.throws(() => db.run('UPDATE reports SET short_code = :c WHERE slug = :s', { c: codes[0].short_code, s: 'legacy-2' }), /UNIQUE/);
  db.close();
});

// ---------------------------------------------------------------- 报告页与后台

function readingPage({ report = {}, isHistory = false } = {}) {
  const content = '# 标题\n\n正文\n';
  const rendered = renderMarkdown(content);
  const version = { ...rendered, content, toc: JSON.stringify(rendered.toc), seq: 1, label: 'v1.0' };
  return String(reportPage({
    report: { id: 1, title: '分享测试 <报告>', slug: 'share-test', short_code: 'Ab3Kx9', category: 'external', status: 'published', visibility: 'public', ...report },
    version, versions: [version], canDownload: true, isHistory,
  }));
}

function withPublicUrl(url, fn) {
  const saved = config.publicUrl;
  config.publicUrl = url;
  try { return fn(); } finally { config.publicUrl = saved; }
}

test('报告页分享卡片：配置 PUBLIC_URL 时给出完整短链接与二维码，标题转义', () => {
  const page = withPublicUrl('https://reports.test', () => readingPage());
  assert.match(page, /<button type="button" class="btn" popovertarget="share-pop" aria-haspopup="dialog">/);
  assert.match(page, /<div class="share-pop" id="share-pop" popover role="dialog"/);
  assert.match(page, /value="https:\/\/reports\.test\/s\/Ab3Kx9" data-share-url/);
  assert.match(page, /<figure class="share-qr"><svg class="qr"[^>]*aria-label="报告短链接二维码"/);
  assert.match(page, /<p class="share-title">分享测试 &lt;报告&gt;<\/p>/);
  assert.ok(!page.includes('需要输入访问口令'));
});

test('报告页分享卡片：未配置 PUBLIC_URL 时只给站内路径、不生成二维码；私密报告提示口令；历史版本与无短码时不显示', () => {
  const page = withPublicUrl('', () => readingPage({ report: { visibility: 'private' } }));
  assert.match(page, /value="\/s\/Ab3Kx9" data-share-url/);
  assert.ok(!page.includes('share-qr'));
  assert.match(page, /对方打开链接后需要输入访问口令/);

  const history = withPublicUrl('https://reports.test', () => readingPage({ isHistory: true }));
  assert.ok(!history.includes('popovertarget="share-pop"'));
  assert.ok(!history.includes('data-share-pop'));

  const noCode = withPublicUrl('https://reports.test', () => readingPage({ report: { short_code: null } }));
  assert.ok(!noCode.includes('data-share-pop'));
});

test('报告页与后台显示短链接', async () => {
  const { app, db } = await makeApp();
  const res = await publish(app, '后台短链报告');
  const code = codeOf(db, res.slug);
  const page = await app.inject({ url: `/r/${encodeURIComponent(res.slug)}` });
  assert.match(page.body, /data-share-pop/);
  assert.ok(page.body.includes(`/s/${code}`));

  const cookies = await adminCookies(app);
  const list = await app.inject({ url: '/admin', cookies });
  assert.ok(list.body.includes(`短链接 /s/${code}`));
  const id = app.store.getReportBySlug(res.slug).id;
  const detail = await app.inject({ url: `/admin/reports/${id}`, cookies });
  assert.match(detail.body, new RegExp(`id="short-url" value="[^"]*/s/${code}" readonly`));
});
