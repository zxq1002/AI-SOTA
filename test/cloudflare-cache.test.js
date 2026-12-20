import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { createStore } from '../src/services/store.js';
import {
  briefingManualPaths,
  briefingPublicPaths,
  reportManualPaths,
  reportPublicPaths,
} from '../src/services/cloudflare-cache.js';

const okResponse = () => ({
  ok: true,
  status: 200,
  async text() { return '{"success":true}'; },
});
const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
});
const businessDate = (offsetDays = 0) => new Date(Date.now() + 8 * 3600000 - offsetDays * 86400000).toISOString().slice(0, 10);

function baseConfig(tmp, overrides = {}) {
  return {
    siteTitle: '测试站点',
    siteTagline: '测试',
    publicUrl: 'https://reports.test',
    adminUser: 'admin',
    adminPassword: 'pass-for-test',
    sessionSecret: 'secret',
    publishToken: 'env-token',
    secureCookies: false,
    trustProxy: false,
    maxUploadMB: 5,
    draftTtlDays: 14,
    dbPath: ':memory:',
    backupDir: join(tmp, 'backups'),
    dataDir: tmp,
    localConfigPath: join(tmp, 'site.local.json'),
    cloudflare: { zoneId: 'zone_test', apiToken: 'cf-secret-token' },
    ...overrides,
  };
}

async function setup(t, { config: overrides = {}, fetchScript, timeoutMs, mailer, loggerLevel = 'warn' } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'cf-cache-'));
  const db = openDb(':memory:');
  const calls = [];
  const logs = [];
  let script = typeof fetchScript === 'function' ? fetchScript : null;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const call = { url, init, body };
    calls.push(call);
    if (script) return script(call, calls.length - 1);
    return okResponse();
  };
  const config = baseConfig(tmp, overrides);
  const app = buildApp({
    config, db, cloudflareFetch: fetchImpl, cloudflarePurgeTimeoutMs: timeoutMs, mailer,
    logger: { level: loggerLevel, stream: { write: (line) => logs.push(String(line)) } },
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    try { db.close(); } catch { /* already closed */ }
    rmSync(tmp, { recursive: true, force: true });
  });
  const loginRes = await app.inject({
    method: 'POST',
    url: '/admin/login',
    payload: 'username=admin&password=pass-for-test',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(loginRes.statusCode, 303, loginRes.body);
  const cookie = loginRes.cookies.find((c) => c.name === 'rs_sess').value;
  const adminPage = await app.inject({ url: '/admin', cookies: { rs_sess: cookie } });
  const csrf = adminPage.body.match(/name="_csrf" value="([^"]+)"/)[1];
  const cookies = { rs_sess: cookie };
  const get = (url, extra = {}) => app.inject({ url, cookies: { ...cookies, ...extra } });
  const post = (url, form = {}, opts = {}) => app.inject({
    method: 'POST',
    url,
    cookies: opts.cookies ?? cookies,
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(opts.headers || {}) },
    payload: new URLSearchParams({ ...(opts.omitCsrf ? {} : { _csrf: csrf }), ...form }).toString(),
  });
  const api = (method, url, payload, token = 'env-token') => app.inject({
    method, url, payload, headers: { authorization: `Bearer ${token}` },
  });
  const drain = () => app.cloudflareCache.drain();
  const flashOf = (res) => {
    const c = (res.cookies || []).find((cookieItem) => cookieItem.name === 'rs_flash');
    return c ? JSON.parse(Buffer.from(c.value, 'base64url').toString()) : null;
  };
  const resetCalls = () => { calls.length = 0; };
  const setScript = (fn) => { script = typeof fn === 'function' ? fn : null; };
  const auditRows = (action) => db.all('SELECT * FROM audit WHERE action = :action ORDER BY id DESC', { action });
  const autoAudits = () => auditRows('cloudflare.purge.auto');
  const manualAudits = () => auditRows('cloudflare.purge.manual');
  return {
    tmp, db, app, config, calls, logs, cookies, csrf,
    get, post, api, drain, flashOf, resetCalls, setScript, auditRows, autoAudits, manualAudits,
  };
}

const filesOf = (call) => call.body.files;
function assertHasUrls(files, paths, origin = 'https://reports.test') {
  for (const path of paths) {
    const url = `${origin}${path}`;
    assert.ok(files.includes(url), `缺少清理 URL：${path}；实际：${JSON.stringify(files)}`);
  }
}

test('公开路径派生与变更前后快照：当前 raw.md、公开历史版本、下架/私密/删除与分组变更', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const events = [];
  const store = createStore(db, { onReportMutated: (event) => events.push(event) });

  const d1 = store.createDraft({
    sourceName: '中文路径-v1.0.md',
    raw: '# 中文路径\n\n第一版正文，用于路径派生和变更快照测试。',
    actor: 'test',
    overrides: { slug: '中文路径', category: 'external', tags: '' },
  });
  const c1 = store.commitDraft(d1.id, { publish: true }, 'test');
  const report = c1.report;
  const enc = encodeURIComponent(report.slug);
  const basePaths = [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1/raw.md`];
  assert.deepEqual(reportPublicPaths(db, report.id), basePaths);
  assert.deepEqual(reportManualPaths(db, report.id), basePaths);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].beforePaths, []);
  assert.deepEqual(events[0].afterPaths, basePaths);
  assert.equal(events[0].reason, 'report.commit');

  const dp = store.createDraft({
    sourceName: '私密路径-v1.0.md',
    raw: '# 私密路径\n\n私密报告正文，用于确认前后均非公开时不触发回调。',
    actor: 'test',
    overrides: { slug: '私密路径', visibility: 'private', category: 'external', tags: '' },
  });
  const privateReport = store.commitDraft(dp.id, { publish: true }, 'test').report;
  assert.deepEqual(reportPublicPaths(db, privateReport.id), []);
  assert.ok(reportManualPaths(db, privateReport.id).length >= 2);
  assert.equal(events.length, 1, '私密报告发布前后公开路径均为空，不触发快照回调');
  store.updateReport(privateReport.id, { title: '私密路径（内部改名）' }, 'test');
  assert.equal(events.length, 1, '私密报告内部修改不触发缓存刷新');

  const d2 = store.createDraft({
    sourceName: '中文路径-v1.1.md',
    raw: '# 中文路径\n\n第二版正文，用于路径派生和变更快照测试。',
    actor: 'test',
    overrides: { target: report.id, category: 'external', tags: '' },
  });
  store.commitDraft(d2.id, { notify: false }, 'test');
  assert.equal(events.length, 2);
  assert.ok(events[1].beforePaths.includes(`/r/${enc}/v/1/raw.md`));
  assert.ok(!events[1].afterPaths.includes(`/r/${enc}/v/1/raw.md`));
  assert.ok(events[1].afterPaths.includes(`/r/${enc}/v/2/raw.md`));
  const v1 = db.get('SELECT id FROM versions WHERE report_id = :id AND seq = 1', { id: report.id });
  store.setVersionVisible(v1.id, true, 'test');
  assert.equal(events.length, 3);
  const allPublic = [
    `/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/2/raw.md`, `/r/${enc}/v/1`, `/r/${enc}/v/1/raw.md`,
  ];
  assert.deepEqual(reportPublicPaths(db, report.id), allPublic);
  assert.deepEqual(reportManualPaths(db, report.id), allPublic);
  store.setVersionVisible(v1.id, true, 'test');
  assert.equal(events.length, 3, '公开可见性未变化不重复触发');

  store.setStatus(report.id, 'unpublished', 'test');
  assert.equal(events.length, 4);
  assert.deepEqual(events[3].afterPaths, []);
  assert.ok(events[3].beforePaths.includes(`/r/${enc}/v/1`));
  assert.deepEqual(reportPublicPaths(db, report.id), []);
  assert.deepEqual(reportManualPaths(db, report.id), allPublic, '下架后手工兜底仍派生规范 URL');
  store.setStatus(report.id, 'published', 'test');
  assert.equal(events.length, 5);
  assert.ok(events[4].afterPaths.includes(`/r/${enc}/v/2/raw.md`));

  store.updateReport(report.id, { visibility: 'private' }, 'test');
  assert.equal(events.length, 6);
  assert.deepEqual(reportPublicPaths(db, report.id), []);
  assert.deepEqual(reportManualPaths(db, report.id), allPublic);
  store.updateReport(report.id, { visibility: 'public' }, 'test');
  assert.equal(events.length, 7);

  store.setReportHistory(report.id, { mode: 'keep', hide: '' }, 'test');
  assert.equal(events.length, 8);
  assert.equal(events[7].reason, 'report.history');

  const gid = store.saveGroup({ title: '快照分组', slug: 'snapshot-group' }, 'test');
  store.setReportGroup(report.id, gid, 1, 'test');
  assert.equal(events.length, 9);
  assert.equal(events[8].reason, 'report.group');
  store.setReportGroup(report.id, gid, 1, 'test');
  assert.equal(events.length, 9, '分组与顺序未变化不触发');
  store.setReportGroup(report.id, gid, 1, 'test', { primary: true });
  assert.equal(events.length, 10, '仅主报告标记变化也触发');
  store.setReportGroup(report.id, gid, 1, 'test', { primary: true });
  assert.equal(events.length, 10);
  store.setReportGroup(report.id, null, null, 'test');
  assert.equal(events.length, 11);
  store.setReportGroup(report.id, null, null, 'test');
  assert.equal(events.length, 11, '未分组报告再次移出不触发');

  store.deleteReport(report.id, 'test');
  assert.equal(events.length, 12);
  assert.deepEqual(events[11].afterPaths, []);
  assert.deepEqual(events[11].beforePaths, allPublic);
  assert.deepEqual(reportPublicPaths(db, report.id), []);
  assert.deepEqual(reportManualPaths(db, report.id), []);
});

test('全局开关、设置页状态区分与 CSRF/multipart 防护', async (t) => {
  const s = await setup(t);
  assert.notEqual(s.db.getMeta('cloudflare_purge_enabled'), '0', '无记录时默认开启');
  const page = await s.get('/admin/settings');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /id="cloudflare"/);
  assert.match(page.body, /Cloudflare 缓存刷新/);
  assert.match(page.body, /已配置/);
  assert.match(page.body, /已开启/);
  assert.match(page.body, /action="\/admin\/settings\/cloudflare"/);
  assert.ok(!page.body.includes('cf-secret-token'));
  assert.ok(!page.body.includes('zone_test'));

  const off = await s.post('/admin/settings/cloudflare', {});
  assert.equal(off.statusCode, 303);
  assert.equal(off.headers.location, '/admin/settings#cloudflare');
  assert.match(s.flashOf(off).text, /已关闭/);
  assert.equal(s.db.getMeta('cloudflare_purge_enabled'), '0');
  const offAudit = s.auditRows('settings.cloudflare')[0];
  assert.equal(offAudit.actor, 'admin');
  assert.equal(JSON.parse(offAudit.detail).enabled, false);
  assert.match((await s.get('/admin/settings')).body, /已关闭/);

  const on = await s.post('/admin/settings/cloudflare', { enabled: '1' });
  assert.equal(on.statusCode, 303);
  assert.match(s.flashOf(on).text, /已开启/);
  assert.equal(s.db.getMeta('cloudflare_purge_enabled'), '1');
  assert.equal(JSON.parse(s.auditRows('settings.cloudflare')[0].detail).enabled, true);

  const auditCount = s.auditRows('settings.cloudflare').length;
  const anon = await s.app.inject({ method: 'POST', url: '/admin/settings/cloudflare', payload: 'enabled=0', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(anon.statusCode, 401);
  const crossOrigin = await s.post('/admin/settings/cloudflare', { enabled: '0' }, { headers: { origin: 'https://evil.test' } });
  assert.equal(crossOrigin.statusCode, 403);
  const noCsrf = await s.post('/admin/settings/cloudflare', { enabled: '0' }, { omitCsrf: true });
  assert.equal(noCsrf.statusCode, 403);
  const wrongCsrf = await s.app.inject({
    method: 'POST', url: '/admin/settings/cloudflare', cookies: s.cookies,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: '_csrf=wrong&enabled=0',
  });
  assert.equal(wrongCsrf.statusCode, 403);
  const multipart = (csrfPart) => s.app.inject({
    method: 'POST', url: '/admin/settings/cloudflare', cookies: s.cookies,
    headers: { 'content-type': 'multipart/form-data; boundary=----cf', origin: 'https://reports.test' },
    payload: `${csrfPart ? `------cf\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${csrfPart}\r\n` : ''}------cf--\r\n`,
  });
  for (const res of [await multipart(''), await multipart('wrong')]) {
    assert.equal(res.statusCode, 415, res.body);
    assert.match(res.headers['content-type'], /^text\/plain/);
  }
  assert.equal(s.db.getMeta('cloudflare_purge_enabled'), '1');
  assert.equal(s.auditRows('settings.cloudflare').length, auditCount);

  const partial = await setup(t, { config: { cloudflare: { zoneId: '', apiToken: 'cf-secret-token' } } });
  const partialPage = await partial.get('/admin/settings');
  assert.match(partialPage.body, /未配置/);
  assert.match(partialPage.body, /CLOUDFLARE_ZONE_ID/);
  assert.ok(partialPage.body.includes('<code class="inline">CLOUDFLARE_ZONE_ID</code>'));
  assert.ok(!partialPage.body.includes('&lt;code'));
  assert.ok(!partialPage.body.includes('cf-secret-token'));
});

test('自动刷新：报告提交/版本/历史公开/分组/上下架/slug/私密/删除全路径与快照并集', async (t) => {
  const s = await setup(t);
  const published = await s.api('POST', '/api/v1/publish', {
    filename: '缓存报告-v1.0.md',
    content: '# 缓存报告\n\n第一版正文足够长，用于验证报告缓存刷新。',
    category: 'external', tags: '',
  });
  assert.equal(published.statusCode, 200, published.body);
  assert.equal(published.json().published, true);
  await s.drain();
  assert.equal(s.calls.length, 1);
  const report = s.db.get("SELECT id, slug, current_version_id FROM reports WHERE slug = '缓存报告'");
  const enc = encodeURIComponent(report.slug);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1/raw.md`]);
  assert.ok(filesOf(s.calls[0]).every((url) => url.startsWith('https://reports.test/')), '仅使用 PUBLIC_URL 生成绝对 URL');
  const auto = JSON.parse(s.autoAudits()[0].detail);
  assert.equal(s.autoAudits()[0].target, `report:${report.slug}`);
  assert.equal(auto.trigger, 'auto');
  assert.equal(auto.status, 'ok');
  assert.equal(auto.urls, 3);
  assert.equal(auto.purged, 3);
  assert.equal(auto.batches, 1);

  s.resetCalls();
  const v2 = await s.api('POST', '/api/v1/publish', {
    filename: '缓存报告-v1.1.md',
    content: '# 缓存报告\n\n第二版正文足够长，用于验证报告缓存刷新。',
    category: 'external', tags: '',
  });
  assert.equal(v2.statusCode, 200, v2.body);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1/raw.md`, `/r/${enc}/v/2/raw.md`]);

  const v1 = s.db.get('SELECT id FROM versions WHERE report_id = :id AND seq = 1', { id: report.id });
  s.resetCalls();
  assert.equal((await s.post(`/admin/versions/${v1.id}/visibility`, { visible: '1' })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}/v/1`, `/r/${enc}/v/1/raw.md`, `/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/2/raw.md`]);
  s.resetCalls();
  assert.equal((await s.post(`/admin/versions/${v1.id}/visibility`, { visible: '1' })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 0, '公开可见性未变化不触发');

  s.resetCalls();
  assert.equal((await s.post(`/admin/reports/${report.id}/history`, { mode: 'keep', hide: '' })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'report.history');
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1`, `/r/${enc}/v/1/raw.md`, `/r/${enc}/v/2/raw.md`]);

  const createdGroup = await s.post('/admin/groups', { title: '缓存分组', slug: 'cache-group', description: '' });
  assert.equal(createdGroup.statusCode, 303);
  const gid = createdGroup.headers.location.split('/').pop();
  s.resetCalls();
  assert.equal((await s.post(`/admin/reports/${report.id}/group`, { group_id: gid, group_order: '1', primary: '1' })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1, '单篇分组变更只清理该报告');
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'report.group');
  s.resetCalls();
  assert.equal((await s.post(`/admin/reports/${report.id}/group`, { group_id: gid, group_order: '1', primary: '1' })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 0, '分组无实际变化不触发');
  s.resetCalls();
  assert.equal((await s.post(`/admin/reports/${report.id}/group`, { group_id: '' })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  s.resetCalls();
  assert.equal((await s.post(`/admin/reports/${report.id}/group`, { group_id: '' })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 0, '移出未分组报告不触发');

  s.resetCalls();
  assert.equal((await s.post(`/admin/reports/${report.id}/status`, { status: 'unpublished' })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1`, `/r/${enc}/v/1/raw.md`, `/r/${enc}/v/2/raw.md`]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'report.status');
  s.resetCalls();
  assert.equal((await s.post(`/admin/reports/${report.id}/status`, { status: 'published' })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);

  s.resetCalls();
  assert.equal((await s.post(`/admin/reports/${report.id}`, {
    title: '缓存报告', summary: '摘要', category: 'external', tags: '', slug: 'cache-renamed', visibility: 'public',
  })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  const renamed = encodeURIComponent('cache-renamed');
  assertHasUrls(filesOf(s.calls[0]), [
    `/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1`, `/r/${enc}/v/2/raw.md`,
    `/r/${renamed}`, `/r/${renamed}/raw.md`, `/r/${renamed}/v/1`, `/r/${renamed}/v/1/raw.md`, `/r/${renamed}/v/2/raw.md`,
  ]);

  s.resetCalls();
  assert.equal((await s.post(`/admin/reports/${report.id}`, {
    title: '缓存报告', summary: '摘要', category: 'external', tags: '', slug: 'cache-renamed', visibility: 'private',
  })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${renamed}`, `/r/${renamed}/raw.md`, `/r/${renamed}/v/1`, `/r/${renamed}/v/2/raw.md`]);

  assert.equal((await s.post(`/admin/reports/${report.id}`, {
    title: '缓存报告', summary: '摘要', category: 'external', tags: '', slug: 'cache-renamed', visibility: 'public',
  })).statusCode, 303);
  await s.drain();
  s.resetCalls();
  assert.equal((await s.post(`/admin/reports/${report.id}/delete`, {})).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'report.delete');
  assertHasUrls(filesOf(s.calls[0]), [`/r/${renamed}`, `/r/${renamed}/raw.md`, `/r/${renamed}/v/1`, `/r/${renamed}/v/2/raw.md`]);
});

test('自动刷新：暂存提交分组/主报告变化与暂存上线、恢复、删除公开历史、脱敏复查', async (t) => {
  const s = await setup(t);
  const created = await s.api('POST', '/api/v1/publish', {
    filename: '暂存报告-v1.0.md',
    content: '# 暂存报告\n\n第一版正文足够长，用于验证暂存与版本缓存刷新。',
    category: 'external', tags: '',
  });
  assert.equal(created.statusCode, 200, created.body);
  await s.drain();
  s.resetCalls();
  const report = s.db.get("SELECT id, slug, title, summary, category, tags, current_version_id FROM reports WHERE slug = '暂存报告'");
  const enc = encodeURIComponent(report.slug);
  const current = s.db.get('SELECT content FROM versions WHERE id = :id', { id: report.current_version_id });
  const draftFor = (raw, overrides = {}) => s.app.store.createDraft({
    sourceName: '暂存报告-新稿.md', raw, origin: 'web', actor: 'admin',
    overrides: {
      target: report.id, title: report.title, summary: report.summary, category: report.category, tags: report.tags,
      ...overrides,
    },
  });
  const stage = (draftId) => s.post(`/admin/drafts/${draftId}/commit`, {
    target: String(report.id), title: report.title, summary: report.summary, category: report.category, tags: report.tags,
    mode: 'stage',
  });

  // stagedSkipped（正文与报告信息相同）+ 分组变化：事务提交后恰好刷新一次
  const skipped = draftFor(current.content, { group: '暂存分组A', groupOrder: 1 });
  assert.equal((await stage(skipped.id)).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1/raw.md`]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'report.commit');

  // staged（正文变化）+ 分组未变化：读者内容不变，零调用
  s.resetCalls();
  const stagedDraft = draftFor('# 暂存报告\n\n第二版暂存正文，用于验证暂存不触发缓存刷新。', { group: '暂存分组A', groupOrder: 1 });
  assert.equal((await stage(stagedDraft.id)).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 0, '未上线暂存版本不改变公开内容');

  // staged + 分组变化：仅刷新一次，且不重复回调
  s.resetCalls();
  const stagedGroup = draftFor('# 暂存报告\n\n第三版暂存正文，用于验证分组变化刷新。', { group: '暂存分组B', groupOrder: 1 });
  assert.equal((await stage(stagedGroup.id)).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assert.equal(s.autoAudits().filter((row) => JSON.parse(row.detail).reason === 'report.commit').length >= 3, true);

  // 仅修改主报告标记（暂存提交）也计入实际变化
  s.resetCalls();
  const stagedRow = s.db.get('SELECT id, content FROM versions WHERE report_id = :id AND staged = 1', { id: report.id });
  const primaryDraft = draftFor(stagedRow.content, { group: '暂存分组B', groupOrder: 1, groupPrimary: true });
  assert.equal((await stage(primaryDraft.id)).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'report.commit');
  s.resetCalls();
  const repeatPrimary = draftFor(stagedRow.content, { group: '暂存分组B', groupOrder: 1, groupPrimary: true });
  assert.equal((await stage(repeatPrimary.id)).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 0, '分组与主报告标记均无变化时保持零调用');

  // 暂存版本上线：切换当前序号对应 raw.md 并清理旧当前 raw.md
  const stagedNow = s.db.get('SELECT id, seq FROM versions WHERE report_id = :id AND staged = 1', { id: report.id });
  s.resetCalls();
  assert.equal((await s.post(`/admin/versions/${stagedNow.id}/promote`, { publish: '0' })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}/v/1/raw.md`, `/r/${enc}/v/${stagedNow.seq}/raw.md`]);

  // 恢复旧版本：清理上线前当前版本 raw.md 与新当前版本 raw.md
  const v1 = s.db.get('SELECT id FROM versions WHERE report_id = :id AND seq = 1', { id: report.id });
  s.resetCalls();
  assert.equal((await s.post(`/admin/versions/${v1.id}/restore`, {})).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  const restoredNew = s.db.get('SELECT seq FROM versions WHERE report_id = :id ORDER BY seq DESC LIMIT 1', { id: report.id });
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}/v/${stagedNow.seq}/raw.md`, `/r/${enc}/v/${restoredNew.seq}/raw.md`]);

  // 公开历史版本显示与删除：删除公开历史版本清理其页面与 raw.md；删除未公开版本不触发
  const promoted = s.db.get('SELECT id, seq FROM versions WHERE report_id = :id AND seq = :seq', { id: report.id, seq: stagedNow.seq });
  s.resetCalls();
  assert.equal((await s.post(`/admin/versions/${promoted.id}/visibility`, { visible: '1' })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}/v/${promoted.seq}`, `/r/${enc}/v/${promoted.seq}/raw.md`]);
  s.resetCalls();
  assert.equal((await s.post(`/admin/versions/${promoted.id}/delete`, {})).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'version.delete');
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}/v/${promoted.seq}`, `/r/${enc}/v/${promoted.seq}/raw.md`]);
  s.resetCalls();
  assert.equal((await s.post(`/admin/versions/${v1.id}/delete`, {})).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 0, '删除未公开历史版本不触发');

  // 全量脱敏复查应用：正文命中生成新版本触发；无命中不触发
  const rescanReport = await s.api('POST', '/api/v1/publish', {
    filename: '复查报告-v1.0.md',
    content: '# 复查报告\n\n正文包含 CFRESCANMARK 待复查内容。',
    category: 'external', tags: '',
  });
  assert.equal(rescanReport.statusCode, 200, rescanReport.body);
  await s.drain();
  assert.equal((await s.post('/admin/rules', {
    name: '缓存复查词', kind: 'keyword', pattern: 'CFRESCANMARK', replacement: '[已脱敏]',
    action: 'mask', enabled: '1', ignore_case: '1',
  })).statusCode, 303);
  const rescanRow = s.db.get("SELECT id, slug, current_version_id FROM reports WHERE slug = '复查报告'");
  const rescanEnc = encodeURIComponent(rescanRow.slug);
  s.resetCalls();
  assert.equal((await s.post(`/admin/rescan/${rescanRow.id}/apply`, {})).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'report.rescan');
  const updated = s.db.get('SELECT current_version_id FROM reports WHERE id = :id', { id: rescanRow.id });
  const newSeq = s.db.get('SELECT seq FROM versions WHERE id = :id', { id: updated.current_version_id }).seq;
  assertHasUrls(filesOf(s.calls[0]), [`/r/${rescanEnc}/v/${newSeq}/raw.md`]);
  s.resetCalls();
  assert.equal((await s.post(`/admin/rescan/${rescanRow.id}/apply`, {})).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 0, '无脱敏实质变化不触发');

  // CLI 上下架接口同样收口
  s.resetCalls();
  const cliUnpublish = await s.api('POST', `/api/v1/reports/${rescanEnc}/status`, { status: 'unpublished' });
  assert.equal(cliUnpublish.statusCode, 200, cliUnpublish.body);
  assert.equal(cliUnpublish.json().status, 'unpublished');
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${rescanEnc}`, `/r/${rescanEnc}/raw.md`]);
  s.resetCalls();
  const cliPublish = await s.api('POST', `/api/v1/reports/${rescanEnc}/status`, { status: 'published' });
  assert.equal(cliPublish.statusCode, 200, cliPublish.body);
  await s.drain();
  assert.equal(s.calls.length, 1);
});

test('自动刷新：后台提交、CLI 待审不触发、分组加入/移出路由与非法分组回滚跳过', async (t) => {
  const s = await setup(t);

  // CLI POST /api/v1/publish 202 待审稿不触发
  const pending = await s.api('POST', '/api/v1/publish', {
    filename: '待审报告-v1.0.md',
    content: '# 待审报告\n\n待审正文足够长，仅生成待审草稿。',
    category: 'external', tags: '', draft: true,
  });
  assert.equal(pending.statusCode, 202, pending.body);
  assert.equal(pending.json().status, 'pending');
  await s.drain();
  assert.equal(s.calls.length, 0, 'CLI 待审稿不触发缓存刷新');
  assert.equal(s.autoAudits().length, 0);

  // 普通后台审核提交并上架触发
  const draft = s.app.store.createDraft({
    sourceName: '后台报告-v1.0.md',
    raw: '# 后台报告\n\n后台审稿提交正文足够长，用于验证普通提交入口。',
    origin: 'web', actor: 'admin',
    overrides: { category: 'external', tags: '' },
  });
  const commit = await s.post(`/admin/drafts/${draft.id}/commit`, {
    target: 'new', title: '后台报告', summary: '摘要', category: 'external', tags: '',
    slug: 'admin-commit', visibility: 'public', publish: '1',
  });
  assert.equal(commit.statusCode, 303, commit.body);
  await s.drain();
  assert.equal(s.calls.length, 1);
  const enc = encodeURIComponent('admin-commit');
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1/raw.md`]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'report.commit');
  const publicReport = s.db.get("SELECT id, slug FROM reports WHERE slug = 'admin-commit'");

  // 分组加入/移出路由触发单篇报告刷新
  const createdGroup = await s.post('/admin/groups', { title: '缓存路由分组', slug: 'cf-route-group', description: '' });
  assert.equal(createdGroup.statusCode, 303, createdGroup.body);
  const gid = createdGroup.headers.location.split('/').pop();
  s.resetCalls();
  assert.equal((await s.post(`/admin/groups/${gid}/add`, { report_id: String(publicReport.id) })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1/raw.md`]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'report.group');
  s.resetCalls();
  assert.equal((await s.post(`/admin/groups/${gid}/remove/${publicReport.id}`, {})).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1/raw.md`]);

  // 草稿、未上架与私密报告分组变更不触发
  const draftOnly = s.app.store.commitDraft(s.app.store.createDraft({
    sourceName: '分组草稿-v1.0.md', raw: '# 分组草稿\n\n未上架草稿正文足够长。', origin: 'web', actor: 'admin',
    overrides: { category: 'external', tags: '' },
  }).id, { publish: false }, 'admin').report;
  const privateReport = s.app.store.commitDraft(s.app.store.createDraft({
    sourceName: '分组私密-v1.0.md', raw: '# 分组私密\n\n私密报告正文足够长。', origin: 'web', actor: 'admin',
    overrides: { category: 'external', tags: '', visibility: 'private' },
  }).id, { publish: true }, 'admin').report;
  s.resetCalls();
  assert.equal((await s.post(`/admin/groups/${gid}/add`, { report_id: String(draftOnly.id) })).statusCode, 303);
  assert.equal((await s.post(`/admin/groups/${gid}/remove/${draftOnly.id}`, {})).statusCode, 303);
  assert.equal((await s.post(`/admin/groups/${gid}/add`, { report_id: String(privateReport.id) })).statusCode, 303);
  assert.equal((await s.post(`/admin/groups/${gid}/remove/${privateReport.id}`, {})).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 0, '非公开报告分组变更不触发缓存刷新');

  // 非法分组事务回滚不触发且不改变原分组
  assert.equal((await s.post(`/admin/groups/${gid}/add`, { report_id: String(publicReport.id) })).statusCode, 303);
  await s.drain();
  s.resetCalls();
  const beforeGroup = s.db.get('SELECT group_id, group_order FROM reports WHERE id = :id', { id: publicReport.id });
  const badAdd = await s.post('/admin/groups/999999/add', { report_id: String(publicReport.id) });
  assert.equal(badAdd.statusCode, 303);
  assert.equal(s.flashOf(badAdd).type, 'error');
  await s.drain();
  assert.equal(s.calls.length, 0, '非法分组事务回滚不触发缓存刷新');
  assert.deepEqual(s.db.get('SELECT group_id, group_order FROM reports WHERE id = :id', { id: publicReport.id }), beforeGroup);
});

test('自动刷新：/mcp/reports 自动发布触发，待审分支不触发', async (t) => {
  const s = await setup(t, { config: { trustProxy: true } });
  s.app.reportOAuth.openRegistration();
  const redirectUri = 'https://chatgpt.com/connector/oauth/cf-cache-test';
  const client = s.app.reportOAuth.register({
    redirect_uris: [redirectUri], client_name: '缓存测试连接', token_endpoint_auth_method: 'none',
  }, { ip: '127.0.0.1' });
  const verifier = 'v'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const request = s.app.reportOAuth.authorize({
    client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code',
    resource: 'https://reports.test/mcp/reports',
    scope: 'reports:publish reports:read offline_access',
    code_challenge: challenge, code_challenge_method: 'S256',
  }, { ip: '127.0.0.1' });
  s.app.reportOAuth.requestForSession(request.id, 's');
  const approved = s.app.reportOAuth.consent(request.id, {
    sessionId: 's', approve: true, scopes: ['reports:publish', 'reports:read'], offlineAccess: true, totpVerified: true,
  });
  const token = s.app.reportOAuth.token({
    grant_type: 'authorization_code', client_id: client.client_id,
    resource: 'https://reports.test/mcp/reports', redirect_uri: redirectUri,
    code: new URL(approved.redirect).searchParams.get('code'), code_verifier: verifier,
  });
  const content = (title) => `# ${title}\n\n\`\`\`en\n${title} body\n\`\`\`\n\n\`\`\`zh\n${title} 正文\n\`\`\``;
  const call = async (args, id = 1) => {
    const res = await s.app.inject({
      method: 'POST', url: '/mcp/reports',
      headers: {
        host: 'reports.test', 'x-forwarded-proto': 'https',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        authorization: `Bearer ${token.access_token}`,
        'content-type': 'application/json',
        'mcp-method': 'tools/call', 'mcp-name': 'publish_interpretation_report',
      },
      payload: {
        jsonrpc: '2.0', id, method: 'tools/call',
        params: {
          name: 'publish_interpretation_report', arguments: args,
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
        },
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.error, undefined, JSON.stringify(body.error));
    return body.result.structuredContent;
  };

  const published = await call({ content: content('MCP缓存报告'), tags: ['云原生'] });
  assert.equal(published.published, true, JSON.stringify(published));
  await s.drain();
  assert.equal(s.calls.length, 1);
  const report = s.db.get('SELECT id, slug, current_version_id FROM reports WHERE id = :id', { id: published.report_id });
  const enc = encodeURIComponent(report.slug);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1/raw.md`]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'report.commit');

  s.resetCalls();
  s.app.store.setReportMcpAutoPublish(false, 'admin');
  const pending = await call({ content: content('MCP待审报告') }, 2);
  assert.equal(pending.status, 'pending_review', JSON.stringify(pending));
  assert.equal(pending.published, false);
  await s.drain();
  assert.equal(s.calls.length, 0, 'MCP 待审稿不触发缓存刷新');
});

test('自动刷新：已关联报告的议题上架触发，首次上架建待审稿不触发', async (t) => {
  const sent = [];
  const s = await setup(t, {
    config: { workerToken: 'cf-worker-token' },
    mailer: { send: async (message) => { sent.push(message); } },
  });
  const formHeaders = { 'content-type': 'application/x-www-form-urlencoded', host: 'reports.test' };
  const submitted = await s.app.inject({
    method: 'POST', url: '/topics', headers: formHeaders,
    payload: new URLSearchParams({ title: '缓存议题', body: '议题说明正文', email: 'topic@example.com' }).toString(),
  });
  assert.equal(submitted.statusCode, 303, submitted.body);
  const pid = submitted.headers.location.split('/')[2];
  const code = sent.at(-1).text.match(/验证码：(\d{6})/)[1];
  const verified = await s.app.inject({
    method: 'POST', url: `/topics/${pid}/verify`, headers: formHeaders,
    payload: new URLSearchParams({ code }).toString(),
  });
  assert.equal(verified.statusCode, 303, verified.body);
  const topicId = s.db.get('SELECT id FROM topics WHERE public_id = :pid', { pid }).id;
  const approved = await s.post(`/admin/topics/${topicId}/approve`, {});
  assert.equal(approved.statusCode, 303, approved.body);
  const workerHeaders = { authorization: 'Bearer cf-worker-token', host: 'reports.test' };
  const claim = await s.app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders });
  assert.equal(claim.statusCode, 200, claim.body);
  const claimed = claim.json();
  const markdown = '# 缓存议题报告\n\n> 版本：v1.0 | 更新日期：2026-12-20\n\n## 结论\n\n议题报告正文。';
  const completed = await s.app.inject({
    method: 'POST', url: `/internal/worker/topics/${topicId}/complete`, headers: workerHeaders,
    payload: { markdown, title: '缓存议题报告', summary: '摘要', generation: claimed.maintenanceGeneration, leaseToken: claimed.leaseToken },
  });
  assert.equal(completed.statusCode, 200, completed.body);

  s.resetCalls();
  const publishDraft = await s.post(`/admin/topics/${topicId}/publish`, {});
  assert.equal(publishDraft.statusCode, 303, publishDraft.body);
  assert.match(publishDraft.headers.location, /^\/admin\/drafts\//);
  await s.drain();
  assert.equal(s.calls.length, 0, '议题首次上架只建立待审稿，不触发缓存刷新');
  const draftId = publishDraft.headers.location.split('/').pop();
  const committed = await s.post(`/admin/drafts/${draftId}/commit`, {
    target: 'new', title: '缓存议题报告', summary: '摘要', category: 'discussion', tags: '',
    slug: 'topic-cache-report', visibility: 'public', publish: '1',
  });
  assert.equal(committed.statusCode, 303, committed.body);
  await s.drain();
  s.resetCalls();
  const report = s.db.get("SELECT id, slug FROM reports WHERE slug = 'topic-cache-report'");
  const enc = encodeURIComponent(report.slug);
  assert.equal((await s.post(`/admin/reports/${report.id}/status`, { status: 'unpublished' })).statusCode, 303);
  await s.drain();
  s.resetCalls();
  const republished = await s.post(`/admin/topics/${topicId}/publish`, {});
  assert.equal(republished.statusCode, 303, republished.body);
  await s.drain();
  assert.equal(s.calls.length, 1, '已关联报告的议题上架触发缓存刷新');
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1/raw.md`]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'report.status');
});

test('非阻断：Cloudflare 429/异常失败不影响主发布，审计脱敏且不可用时自动手工均明确区分', async (t) => {
  const s = await setup(t);
  const base = {
    filename: '失败报告-v1.0.md',
    content: '# 失败报告\n\n第一版正文足够长，用于验证 Cloudflare 失败不阻断发布。',
    category: 'external', tags: '',
  };
  s.setScript(() => jsonResponse(429, {
    success: false,
    errors: [{ code: 429, message: 'rate limited https://api.cloudflare.com/client/v4/zones/zone_test/purge_cache cf-secret-token' }],
  }));
  const first = await s.api('POST', '/api/v1/publish', base);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().published, true);
  await s.drain();
  const failedAudit = s.autoAudits()[0];
  assert.equal(failedAudit.target, 'report:失败报告');
  const detail = JSON.parse(failedAudit.detail);
  assert.equal(detail.status, 'failed');
  assert.equal(detail.httpStatus, 429);
  assert.ok(!failedAudit.detail.includes('cf-secret-token'));
  assert.ok(!failedAudit.detail.includes('zone_test'));
  assert.ok(!/authorization|bearer/i.test(failedAudit.detail));
  assert.ok(!s.logs.join('\n').includes('cf-secret-token'));
  assert.ok(!s.logs.join('\n').includes('zone_test'));
  assert.equal((await s.app.inject(`/r/${encodeURIComponent('失败报告')}`)).statusCode, 200);

  s.setScript(() => {
    throw new Error('network down POST https://api.cloudflare.com/client/v4/zones/zone_test/purge_cache Authorization: Bearer cf-secret-token');
  });
  s.resetCalls();
  const second = await s.api('POST', '/api/v1/publish', {
    ...base,
    filename: '失败报告-v1.1.md',
    content: '# 失败报告\n\n第二版正文足够长，用于验证异常失败不阻断更新。',
  });
  assert.equal(second.statusCode, 200, second.body);
  await s.drain();
  const thrown = JSON.parse(s.autoAudits()[0].detail);
  assert.equal(thrown.status, 'failed');
  assert.ok(!JSON.stringify(thrown).includes('cf-secret-token'));
  assert.ok(!JSON.stringify(thrown).includes('zone_test'));
  assert.ok(!/authorization|bearer/i.test(JSON.stringify(thrown)));
  assert.ok(!s.logs.join('\n').includes('cf-secret-token'));
  assert.ok(!s.logs.join('\n').includes('zone_test'));
  assert.equal(s.db.get("SELECT title FROM reports WHERE slug = '失败报告'").title, '失败报告');

  // 非 JSON 错误响应同样只写入脱敏后的审计与日志
  s.setScript(() => jsonResponse(502, 'bad gateway https://api.cloudflare.com/client/v4/zones/zone_test/purge_cache Authorization: Bearer cf-secret-token'));
  s.resetCalls();
  const third = await s.api('POST', '/api/v1/publish', {
    ...base,
    filename: '失败报告-v1.2.md',
    content: '# 失败报告\n\n第三版正文足够长，用于验证非 JSON 错误脱敏。',
  });
  assert.equal(third.statusCode, 200, third.body);
  await s.drain();
  const nonJsonDetail = JSON.parse(s.autoAudits()[0].detail);
  assert.equal(nonJsonDetail.status, 'failed');
  assert.equal(nonJsonDetail.httpStatus, 502);
  assert.ok(!JSON.stringify(nonJsonDetail).includes('cf-secret-token'));
  assert.ok(!JSON.stringify(nonJsonDetail).includes('zone_test'));
  assert.ok(!/authorization|bearer/i.test(JSON.stringify(nonJsonDetail)));
  assert.ok(!s.logs.join('\n').includes('cf-secret-token'));
  assert.ok(!s.logs.join('\n').includes('zone_test'));

  // 关闭开关后自动触发零调用，手工按钮明确提示已关闭
  s.setScript(null);
  assert.equal((await s.post('/admin/settings/cloudflare', {})).statusCode, 303);
  s.resetCalls();
  const report = s.db.get("SELECT id FROM reports WHERE slug = '失败报告'");
  const autoBefore = s.autoAudits().length;
  assert.equal((await s.post(`/admin/reports/${report.id}`, {
    title: '失败报告', summary: '摘要', category: 'external', tags: '', slug: '失败报告', visibility: 'public',
  })).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 0, '全局关闭时自动流程不调用 Cloudflare');
  assert.equal(s.autoAudits().length, autoBefore, '关闭时自动流程不写无意义错误审计');
  const disabledManual = await s.post(`/admin/reports/${report.id}/purge-cache`, {});
  assert.equal(disabledManual.statusCode, 303);
  const disabledFlash = s.flashOf(disabledManual);
  assert.equal(disabledFlash.type, 'warn');
  assert.match(disabledFlash.text, /已在系统设置中关闭/);
  assert.equal(s.calls.length, 0);
  assert.equal(JSON.parse(s.manualAudits()[0].detail).status, 'disabled');

  // 未配置凭据：主流程成功；自动与手工均明确未配置且不发网络请求
  const missing = await setup(t, { config: { cloudflare: { zoneId: '', apiToken: '' } } });
  const published = await missing.api('POST', '/api/v1/publish', {
    filename: '未配置报告-v1.0.md',
    content: '# 未配置报告\n\n正文足够长，用于验证未配置凭据时主发布仍成功。',
    category: 'external', tags: '',
  });
  assert.equal(published.statusCode, 200, published.body);
  assert.equal(published.json().published, true);
  await missing.drain();
  assert.equal(missing.calls.length, 0, '未配置时 purger 不发网络请求');
  const unconfiguredAuto = JSON.parse(missing.autoAudits()[0].detail);
  assert.equal(unconfiguredAuto.status, 'unconfigured');
  assert.ok(unconfiguredAuto.missing.includes('CLOUDFLARE_ZONE_ID'));
  assert.ok(unconfiguredAuto.missing.includes('CLOUDFLARE_API_TOKEN'));
  const missingReport = missing.db.get("SELECT id, slug FROM reports WHERE slug = '未配置报告'");
  const missingManual = await missing.post(`/admin/reports/${missingReport.id}/purge-cache`, {});
  assert.equal(missingManual.statusCode, 303);
  const missingFlash = missing.flashOf(missingManual);
  assert.equal(missingFlash.type, 'warn');
  assert.match(missingFlash.text, /未配置 Cloudflare 缓存刷新/);
  assert.match(missingFlash.text, /CLOUDFLARE_ZONE_ID/);
  assert.equal(missing.calls.length, 0);
  assert.equal(JSON.parse(missing.manualAudits()[0].detail).status, 'unconfigured');
  assert.equal((await missing.app.inject(`/r/${encodeURIComponent(missingReport.slug)}`)).statusCode, 200);
});

test('自动刷新：资讯自动上架、采用上架/替换、恢复、更正归属日、下架与删除', async (t) => {
  const s = await setup(t, { config: { trustProxy: true } });
  const makeFeed = (name, policy) => s.app.briefings.createFeed({
    channel_key: 'muse', name, publish_policy: policy, transports: ['http'], enabled: true,
  }, 'admin');
  const makeToken = (feed) => s.app.briefings.createToken({
    name: `令牌-${feed.id}`, channel_key: 'muse', feed_ids: [feed.id],
    scopes: ['briefings:submit', 'briefings:read-own'], transports: ['http'],
  }, 'admin');
  const input = (feed, date, title, markdown) => ({
    feed_id: feed.id, brief_date: date, title, generated_at: `${date}T09:00:00+08:00`,
    markdown, summary: '', tags: ['资讯'], sources: [],
  });

  const today = businessDate();
  const autoFeed = makeFeed('自动资讯', 'auto_first');
  const autoToken = makeToken(autoFeed);
  const autoInput = input(autoFeed, today, '自动上架资讯', '## 今日科技\n\n这是一条公开可采用的科技资讯正文。');
  const autoHeaders = {
    host: 'reports.test', 'x-forwarded-proto': 'https', authorization: `Bearer ${autoToken.token}`,
  };
  const autoRes = await s.app.inject({ method: 'POST', url: '/briefings-api/v1/briefings', headers: autoHeaders, payload: autoInput });
  assert.equal(autoRes.statusCode, 200, autoRes.body);
  const auto = autoRes.json();
  assert.equal(auto.submission_status, 'adopted');
  await s.drain();
  assert.equal(s.calls.length, 1);
  const autoBriefing = s.app.briefings.get(auto.briefing_id);
  assertHasUrls(filesOf(s.calls[0]), [`/briefings/${encodeURIComponent(autoBriefing.slug)}`]);
  const autoAudit = s.autoAudits()[0];
  assert.equal(autoAudit.target, `briefing:${autoBriefing.slug}`);
  assert.equal(JSON.parse(autoAudit.detail).reason, 'briefing.auto_publish');
  s.resetCalls();
  const duplicateRes = await s.app.inject({ method: 'POST', url: '/briefings-api/v1/briefings', headers: autoHeaders, payload: autoInput });
  assert.equal(duplicateRes.statusCode, 200, duplicateRes.body);
  assert.equal(duplicateRes.json().duplicate, true);
  await s.drain();
  assert.equal(s.calls.length, 0, '重复提交不触发');

  // 待审/仅采用不上架/拒绝不触发
  const manualFeed = makeFeed('人工资讯', 'manual_review');
  const pending = s.app.briefings.submitAdmin(input(manualFeed, today, '待审资讯', '## 今日科技\n\n待审科技资讯正文。'), 'admin');
  await s.drain();
  assert.equal(s.calls.length, 0);
  const pendingId = pending.briefing_id;
  const casOf = (id) => {
    const b = s.app.briefings.get(id);
    return {
      pending_revision: String(b.pending_revision),
      current_version_id: b.current_version_id || '',
      metadata_revision: String(b.metadata_revision),
      scan_config_revision: String(b.scan_config_revision),
    };
  };
  const draftOnly = s.app.briefings.submitAdmin(input(manualFeed, businessDate(1), '草稿资讯', '## 今日科技\n\n仅采用不上架的资讯正文。'), 'admin');
  assert.equal(draftOnly.submission_status, 'pending_review');
  assert.equal((await s.post(`/admin/briefings/${draftOnly.briefing_id}/adopt`, casOf(draftOnly.briefing_id))).statusCode, 303);
  await s.drain();
  assert.equal(s.calls.length, 0, '未上架仅采用不触发');
  assert.equal((await s.post(`/admin/briefings/${draftOnly.briefing_id}/reject`, casOf(draftOnly.briefing_id))).statusCode, 409, '已采用候选不可再次拒绝');

  // 真实待审候选拒绝成功（303）且不触发
  const rejectable = s.app.briefings.submitAdmin(input(manualFeed, businessDate(2), '待拒资讯', '## 今日科技\n\n待审候选被拒绝后不应触发缓存刷新。'), 'admin');
  const rejectRes = await s.post(`/admin/briefings/${rejectable.briefing_id}/reject`, casOf(rejectable.briefing_id));
  assert.equal(rejectRes.statusCode, 303, rejectRes.body);
  assert.match(s.flashOf(rejectRes).text, /已丢弃待审候选/);
  await s.drain();
  assert.equal(s.calls.length, 0, '拒绝待审候选不触发');

  // 待审候选上架（采用并上架）
  const adopted = await s.post(`/admin/briefings/${pendingId}/adopt`, { ...casOf(pendingId), publish: '1' });
  assert.equal(adopted.statusCode, 303, adopted.body);
  await s.drain();
  assert.equal(s.calls.length, 1);
  const brief = s.db.get('SELECT id, slug, status FROM briefings WHERE id = :id', { id: pendingId });
  assert.equal(brief.status, 'published');
  const bPath = `/briefings/${encodeURIComponent(brief.slug)}`;
  assertHasUrls(filesOf(s.calls[0]), [bPath]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'briefing.adopt');

  s.resetCalls();
  const unpublish = await s.post(`/admin/briefings/${pendingId}/unpublish`, casOf(pendingId));
  assert.equal(unpublish.statusCode, 303, unpublish.body);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [bPath]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'briefing.unpublish');

  s.resetCalls();
  const publish = await s.post(`/admin/briefings/${pendingId}/publish`, casOf(pendingId));
  assert.equal(publish.statusCode, 303, publish.body);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [bPath]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'briefing.publish');

  s.resetCalls();
  const correctedDate = businessDate(-1);
  const corrected = await s.post(`/admin/briefings/${pendingId}/date`, { ...casOf(pendingId), brief_date: correctedDate });
  assert.equal(corrected.statusCode, 303, corrected.body);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [bPath]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'briefing.date');

  s.resetCalls();
  const currentBrief = s.app.briefings.get(pendingId);
  const restored = await s.post(`/admin/briefings/${pendingId}/versions/${encodeURIComponent(currentBrief.current_version_id)}/restore`, casOf(pendingId));
  assert.equal(restored.statusCode, 303, restored.body);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [bPath]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'briefing.restore');

  s.resetCalls();
  const deleted = await s.post(`/admin/briefings/${pendingId}/delete`, casOf(pendingId));
  assert.equal(deleted.statusCode, 303, deleted.body);
  await s.drain();
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [bPath]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'briefing.delete');
  assert.equal(s.db.get('SELECT status FROM briefings WHERE id = :id', { id: pendingId }).status, 'deleted');
  assert.equal(s.app.briefings.get(pendingId).status, 'deleted');
  assert.deepEqual(briefingPublicPaths(s.db, pendingId), []);
  assert.deepEqual(briefingManualPaths(s.db, pendingId), [bPath]);
});

test('自动刷新：资讯 MCP 自动上架、已上架采用替换、未上架更正归属日/恢复版本不触发', async (t) => {
  const s = await setup(t, { config: { trustProxy: true } });
  const today = businessDate();
  const createFeed = (name, policy, transports = ['mcp']) => s.app.briefings.createFeed({
    channel_key: 'muse', name, publish_policy: policy, transports, enabled: true,
  }, 'admin');
  const createToken = (feed) => s.app.briefings.createToken({
    name: `令牌-${feed.id}`, channel_key: 'muse', feed_ids: [feed.id],
    scopes: ['briefings:submit', 'briefings:read-own'], transports: ['mcp'],
  }, 'admin');
  const input = (feed, date, title, markdown) => ({
    feed_id: feed.id, brief_date: date, title, generated_at: `${date}T09:00:00+08:00`,
    markdown, summary: '', tags: ['资讯'], sources: [],
  });
  const casOf = (id) => {
    const b = s.app.briefings.get(id);
    return {
      pending_revision: String(b.pending_revision), current_version_id: b.current_version_id || '',
      metadata_revision: String(b.metadata_revision), scan_config_revision: String(b.scan_config_revision),
    };
  };
  const mcpCall = (token, args, id = 'mcp-1') => s.app.inject({
    method: 'POST', url: '/mcp/briefings',
    headers: {
      host: 'reports.test', 'x-forwarded-proto': 'https',
      authorization: `Bearer ${token.token}`,
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call', 'mcp-name': 'submit_tech_briefing',
      'content-type': 'application/json',
    },
    payload: {
      jsonrpc: '2.0', id, method: 'tools/call',
      params: {
        name: 'submit_tech_briefing', arguments: args,
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
      },
    },
  });

  const mcpFeed = createFeed('MCP自动资讯', 'auto_first');
  const mcpToken = createToken(mcpFeed);
  const autoRes = await mcpCall(mcpToken, input(mcpFeed, today, 'MCP自动上架资讯', '## 今日科技\n\nMCP 通道自动上架资讯正文。'));
  assert.equal(autoRes.statusCode, 200, autoRes.body);
  const autoValue = autoRes.json().result.structuredContent;
  assert.equal(autoValue.briefing_status, 'published', JSON.stringify(autoValue));
  await s.drain();
  assert.equal(s.calls.length, 1);
  const mcpBrief = s.app.briefings.get(autoValue.briefing_id);
  const mcpPath = `/briefings/${encodeURIComponent(mcpBrief.slug)}`;
  assertHasUrls(filesOf(s.calls[0]), [mcpPath]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'briefing.auto_publish');

  // MCP 待审分支不触发
  s.resetCalls();
  const manualFeed = createFeed('MCP待审资讯', 'manual_review');
  const manualToken = createToken(manualFeed);
  const pendingRes = await mcpCall(manualToken, input(manualFeed, today, 'MCP待审资讯', '## 今日科技\n\nMCP 待审资讯正文。'), 'mcp-2');
  assert.equal(pendingRes.statusCode, 200, pendingRes.body);
  assert.equal(pendingRes.json().result.structuredContent.submission_status, 'pending_review');
  await s.drain();
  assert.equal(s.calls.length, 0, 'MCP 待审候选不触发');

  // 已上架资讯提交修订并采用替换公开版本触发
  const revisedRes = await mcpCall(mcpToken, input(mcpFeed, today, 'MCP自动资讯修订', '## 今日科技\n\n修订后的公开资讯正文，验证已上架采用替换。'), 'mcp-3');
  assert.equal(revisedRes.statusCode, 200, revisedRes.body);
  const revisedValue = revisedRes.json().result.structuredContent;
  assert.equal(revisedValue.submission_status, 'pending_review', revisedRes.body);
  assert.equal(revisedValue.briefing_id, mcpBrief.id);
  await s.drain();
  assert.equal(s.calls.length, 0, '待审修订不触发');
  const adopted = await s.post(`/admin/briefings/${mcpBrief.id}/adopt`, casOf(mcpBrief.id));
  assert.equal(adopted.statusCode, 303, adopted.body);
  assert.match(s.flashOf(adopted).text, /已采用版本 2，前台已更新为该版本/);
  await s.drain();
  assert.equal(s.calls.length, 1, '已上架资讯采用替换公开版本触发');
  assertHasUrls(filesOf(s.calls[0]), [mcpPath]);
  assert.equal(JSON.parse(s.autoAudits()[0].detail).reason, 'briefing.adopt');

  // 人工确认当前版本不改变公开页，不触发
  s.resetCalls();
  const reviewed = await s.post(`/admin/briefings/${mcpBrief.id}/review`, casOf(mcpBrief.id));
  assert.equal(reviewed.statusCode, 303, reviewed.body);
  await s.drain();
  assert.equal(s.calls.length, 0, '人工确认当前版本不触发缓存刷新');

  // 下架触发后，对未上架资讯更正归属日与恢复版本均不触发
  const unpublished = await s.post(`/admin/briefings/${mcpBrief.id}/unpublish`, casOf(mcpBrief.id));
  assert.equal(unpublished.statusCode, 303, unpublished.body);
  await s.drain();
  assert.equal(s.calls.length, 1, '下架已上架资讯触发');
  assertHasUrls(filesOf(s.calls[0]), [mcpPath]);
  s.resetCalls();
  const corrected = await s.post(`/admin/briefings/${mcpBrief.id}/date`, { ...casOf(mcpBrief.id), brief_date: businessDate(-1) });
  assert.equal(corrected.statusCode, 303, corrected.body);
  await s.drain();
  assert.equal(s.calls.length, 0, '未上架资讯更正归属日不触发');
  const currentVersionId = s.app.briefings.get(mcpBrief.id).current_version_id;
  const restored = await s.post(`/admin/briefings/${mcpBrief.id}/versions/${encodeURIComponent(currentVersionId)}/restore`, casOf(mcpBrief.id));
  assert.equal(restored.statusCode, 303, restored.body);
  await s.drain();
  assert.equal(s.calls.length, 0, '未上架资讯恢复版本不触发');
});

test('自动刷新：未公开候选编辑与拒绝不触发', async (t) => {
  const s = await setup(t, { config: { trustProxy: true } });
  const today = businessDate();
  const feed = s.app.briefings.createFeed({
    channel_key: 'muse', name: '待审编辑资讯', publish_policy: 'manual_review', transports: ['http'], enabled: true,
  }, 'admin');
  const submitted = s.app.briefings.submitAdmin({
    feed_id: feed.id, brief_date: today, title: '待审编辑资讯', generated_at: `${today}T09:00:00+08:00`,
    markdown: '## 今日科技\n\n待审候选正文，用于验证编辑与拒绝不触发缓存刷新。', summary: '', tags: ['资讯'], sources: [],
  }, 'admin');
  const id = submitted.briefing_id;
  const casOf = () => {
    const b = s.app.briefings.get(id);
    return {
      pending_revision: String(b.pending_revision), current_version_id: b.current_version_id || '',
      metadata_revision: String(b.metadata_revision), scan_config_revision: String(b.scan_config_revision),
    };
  };
  await s.drain();
  s.resetCalls();
  const before = s.app.briefings.get(id);
  const editRes = await s.post(`/admin/briefings/${id}/edit`, {
    ...casOf(),
    title: '待审编辑资讯（修订）',
    generated_at: before.pending.generated_at,
    markdown: '## 今日科技\n\n编辑后的待审候选正文，仍未上架。',
    summary: before.pending.summary || '',
    tags: JSON.stringify(before.pending.tags || []),
    sources: JSON.stringify(before.pending.sources || []),
  });
  assert.equal(editRes.statusCode, 303, editRes.body);
  await s.drain();
  assert.equal(s.calls.length, 0, '编辑未公开候选不触发缓存刷新');
  const rejectRes = await s.post(`/admin/briefings/${id}/reject`, casOf());
  assert.equal(rejectRes.statusCode, 303, rejectRes.body);
  assert.match(s.flashOf(rejectRes).text, /已丢弃待审候选/);
  await s.drain();
  assert.equal(s.calls.length, 0, '拒绝待审候选不触发缓存刷新');
});

test('手工刷新按钮：详情页表单、鉴权/CSRF/multipart、限流、兜底清理与失败反馈', async (t) => {
  const s = await setup(t);
  const created = await s.api('POST', '/api/v1/publish', {
    filename: '手工报告-v1.0.md',
    content: '# 手工报告\n\n正文足够长，用于验证手工刷新缓存按钮。',
    category: 'external', tags: '',
  });
  assert.equal(created.statusCode, 200, created.body);
  await s.drain();
  s.resetCalls();
  const report = s.db.get("SELECT id, slug FROM reports WHERE slug = '手工报告'");
  const enc = encodeURIComponent(report.slug);
  const detail = await s.get(`/admin/reports/${report.id}`);
  assert.equal(detail.statusCode, 200);
  assert.match(detail.body, new RegExp(`action="/admin/reports/${report.id}/purge-cache"`));
  assert.match(detail.body, /刷新 Cloudflare 缓存/);

  const ok = await s.post(`/admin/reports/${report.id}/purge-cache`, { url: 'https://evil.test/x' });
  assert.equal(ok.statusCode, 303, ok.body);
  assert.equal(ok.headers.location, `/admin/reports/${report.id}`);
  const okFlash = s.flashOf(ok);
  assert.equal(okFlash.type, 'ok');
  assert.match(okFlash.text, /已刷新 Cloudflare 缓存（共 3 个 URL）/);
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc}`, `/r/${enc}/raw.md`, `/r/${enc}/v/1/raw.md`]);
  assert.ok(filesOf(s.calls[0]).every((url) => url.startsWith('https://reports.test/')));
  const manualOk = JSON.parse(s.manualAudits()[0].detail);
  assert.equal(manualOk.trigger, 'manual');
  assert.equal(manualOk.status, 'ok');
  assert.equal(manualOk.urls, 3);
  assert.equal(manualOk.purged, 3);
  assert.equal(s.manualAudits()[0].actor, 'admin');
  assert.equal(s.manualAudits()[0].target, `report:${report.slug}`);

  const throttled = await s.post(`/admin/reports/${report.id}/purge-cache`, {});
  assert.equal(throttled.statusCode, 303);
  const throttledFlash = s.flashOf(throttled);
  assert.equal(throttledFlash.type, 'warn');
  assert.match(throttledFlash.text, /操作过于频繁/);
  assert.equal(s.calls.length, 1);
  assert.equal(JSON.parse(s.manualAudits()[0].detail).status, 'throttled');

  // 鉴权、同源、CSRF 与 multipart 防护
  const anon = await s.app.inject({ method: 'POST', url: `/admin/reports/${report.id}/purge-cache`, payload: '_csrf=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(anon.statusCode, 401);
  assert.equal((await s.post(`/admin/reports/${report.id}/purge-cache`, {}, { headers: { origin: 'https://evil.test' } })).statusCode, 403);
  assert.equal((await s.post(`/admin/reports/${report.id}/purge-cache`, {}, { omitCsrf: true })).statusCode, 403);
  const wrong = await s.app.inject({
    method: 'POST', url: `/admin/reports/${report.id}/purge-cache`, cookies: s.cookies,
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '_csrf=wrong',
  });
  assert.equal(wrong.statusCode, 403);
  const multipart = (csrfPart) => s.app.inject({
    method: 'POST', url: `/admin/reports/${report.id}/purge-cache`, cookies: s.cookies,
    headers: { 'content-type': 'multipart/form-data; boundary=----cf', origin: 'https://reports.test' },
    payload: `${csrfPart ? `------cf\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${csrfPart}\r\n` : ''}------cf--\r\n`,
  });
  for (const res of [await multipart(''), await multipart('wrong')]) {
    assert.equal(res.statusCode, 415, res.body);
    assert.match(res.headers['content-type'], /^text\/plain/);
  }
  assert.equal(s.calls.length, 1);
  assert.equal((await s.post('/admin/reports/999999/purge-cache', {})).statusCode, 404);

  // 第二篇报告下架后手工兜底清理
  const created2 = await s.api('POST', '/api/v1/publish', {
    filename: '手工报告二-v1.0.md',
    content: '# 手工报告二\n\n正文足够长，用于验证下架后的兜底清理。',
    category: 'external', tags: '',
  });
  assert.equal(created2.statusCode, 200, created2.body);
  await s.drain();
  const report2 = s.db.get("SELECT id, slug FROM reports WHERE slug = '手工报告二'");
  assert.equal((await s.post(`/admin/reports/${report2.id}/status`, { status: 'unpublished' })).statusCode, 303);
  await s.drain();
  s.resetCalls();
  const fallback = await s.post(`/admin/reports/${report2.id}/purge-cache`, {});
  assert.equal(fallback.statusCode, 303);
  assert.match(s.flashOf(fallback).text, /已刷新 Cloudflare 缓存/);
  assert.equal(s.calls.length, 1);
  const enc2 = encodeURIComponent(report2.slug);
  assertHasUrls(filesOf(s.calls[0]), [`/r/${enc2}`, `/r/${enc2}/raw.md`, `/r/${enc2}/v/1/raw.md`]);

  // 资讯详情页按钮与删除后兜底清理
  const feed = s.app.briefings.createFeed({ channel_key: 'muse', name: '手工资讯', publish_policy: 'manual_review', transports: ['http'], enabled: true }, 'admin');
  const token = s.app.briefings.createToken({ name: '手工令牌', channel_key: 'muse', feed_ids: [feed.id], scopes: ['briefings:submit'], transports: ['http'] }, 'admin');
  const today = businessDate();
  const pending = s.app.briefings.submit({
    feed_id: feed.id, brief_date: today, title: '手工资讯条目', generated_at: `${today}T09:00:00+08:00`,
    markdown: '## 今日科技\n\n用于验证手工刷新按钮的资讯正文。', summary: '', tags: ['资讯'], sources: [],
  }, s.app.briefings.authenticate(token.token, 'http'), { transport: 'http' });
  const bid = pending.briefing_id;
  const b0 = s.app.briefings.get(bid);
  const casB = (id) => {
    const b = s.app.briefings.get(id);
    return {
      pending_revision: String(b.pending_revision), current_version_id: b.current_version_id || '',
      metadata_revision: String(b.metadata_revision), scan_config_revision: String(b.scan_config_revision),
    };
  };
  assert.equal((await s.post(`/admin/briefings/${bid}/adopt`, { ...casB(bid), publish: '1' })).statusCode, 303);
  await s.drain();
  const brief = s.db.get('SELECT id, slug FROM briefings WHERE id = :id', { id: bid });
  const bDetail = await s.get(`/admin/briefings/${bid}`);
  assert.equal(bDetail.statusCode, 200);
  assert.match(bDetail.body, new RegExp(`action="/admin/briefings/${bid}/purge-cache"`));
  assert.match(bDetail.body, /刷新 Cloudflare 缓存/);
  s.resetCalls();
  const briefAuditsBefore = s.manualAudits().length;
  assert.equal((await s.app.inject({
    method: 'POST', url: `/admin/briefings/${bid}/purge-cache`, payload: '_csrf=x',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  })).statusCode, 401);
  assert.equal((await s.post(`/admin/briefings/${bid}/purge-cache`, {}, { headers: { origin: 'https://evil.test' } })).statusCode, 403);
  assert.equal((await s.post(`/admin/briefings/${bid}/purge-cache`, {}, { omitCsrf: true })).statusCode, 403);
  const wrongBriefCsrf = await s.app.inject({
    method: 'POST', url: `/admin/briefings/${bid}/purge-cache`, cookies: s.cookies,
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '_csrf=wrong',
  });
  assert.equal(wrongBriefCsrf.statusCode, 403);
  const multipartBrief = (csrfPart) => s.app.inject({
    method: 'POST', url: `/admin/briefings/${bid}/purge-cache`, cookies: s.cookies,
    headers: { 'content-type': 'multipart/form-data; boundary=----cf', origin: 'https://reports.test' },
    payload: `${csrfPart ? `------cf\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${csrfPart}\r\n` : ''}------cf--\r\n`,
  });
  for (const res of [await multipartBrief(''), await multipartBrief('wrong')]) {
    assert.equal(res.statusCode, 415, res.body);
    assert.match(res.headers['content-type'], /^text\/plain/);
  }
  assert.equal(s.calls.length, 0, '资讯手工入口安全拒绝不得调用 Cloudflare');
  assert.equal(s.manualAudits().length, briefAuditsBefore, '资讯手工入口安全拒绝不得写审计');
  const bManual = await s.post(`/admin/briefings/${bid}/purge-cache`, { url: 'https://evil.test/brief' });
  assert.equal(bManual.statusCode, 303, bManual.body);
  assert.equal(bManual.headers.location, `/admin/briefings/${bid}`);
  assert.match(s.flashOf(bManual).text, /已刷新 Cloudflare 缓存（共 1 个 URL）/);
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/briefings/${encodeURIComponent(brief.slug)}`]);
  assert.ok(!JSON.stringify(s.calls[0].body).includes('evil.test'));
  const bThrottled = await s.post(`/admin/briefings/${bid}/purge-cache`, {});
  assert.match(s.flashOf(bThrottled).text, /操作过于频繁/);
  assert.equal(s.calls.length, 1);
  assert.equal((await s.post('/admin/briefings/does-not-exist/purge-cache', {})).statusCode, 404);
  assert.equal((await s.app.inject({ method: 'POST', url: `/admin/briefings/${bid}/purge-cache`, payload: '_csrf=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).statusCode, 401);

  // 下架并删除资讯后仍可按记录派生规范路径兜底清理（使用新对象避免命中同对象短冷却）
  const makePublishedBriefing = async (date, title) => {
    const feed = s.app.briefings.createFeed({ channel_key: 'muse', name: `${title}系列`, publish_policy: 'manual_review', transports: ['http'], enabled: true }, 'admin');
    const token = s.app.briefings.createToken({ name: `${title}令牌`, channel_key: 'muse', feed_ids: [feed.id], scopes: ['briefings:submit'], transports: ['http'] }, 'admin');
    const pendingItem = s.app.briefings.submit({
      feed_id: feed.id, brief_date: date, title, generated_at: `${date}T09:00:00+08:00`,
      markdown: `## 今日科技\n\n用于验证手工兜底清理的资讯正文：${title}。`, summary: '', tags: ['资讯'], sources: [],
    }, s.app.briefings.authenticate(token.token, 'http'), { transport: 'http' });
    const id = pendingItem.briefing_id;
    assert.equal((await s.post(`/admin/briefings/${id}/adopt`, { ...casB(id), publish: '1' })).statusCode, 303);
    await s.drain();
    const row = s.db.get('SELECT id, slug FROM briefings WHERE id = :id', { id });
    return row;
  };
  const fallbackBrief = await makePublishedBriefing(today, '下架兜底资讯');
  assert.equal((await s.post(`/admin/briefings/${fallbackBrief.id}/unpublish`, casB(fallbackBrief.id))).statusCode, 303);
  await s.drain();
  s.resetCalls();
  const afterUnpublish = await s.post(`/admin/briefings/${fallbackBrief.id}/purge-cache`, {});
  assert.equal(afterUnpublish.statusCode, 303);
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/briefings/${encodeURIComponent(fallbackBrief.slug)}`]);

  const deletedBrief = await makePublishedBriefing(today, '删除兜底资讯');
  assert.equal((await s.post(`/admin/briefings/${deletedBrief.id}/delete`, casB(deletedBrief.id))).statusCode, 303);
  await s.drain();
  s.resetCalls();
  const afterDelete = await s.post(`/admin/briefings/${deletedBrief.id}/purge-cache`, {});
  assert.equal(afterDelete.statusCode, 303, afterDelete.body);
  assert.equal(s.calls.length, 1);
  assertHasUrls(filesOf(s.calls[0]), [`/briefings/${encodeURIComponent(deletedBrief.slug)}`]);

  // 手工调用 Cloudflare 失败时明确提示失败而非成功，且错误摘要不得泄露 Zone ID/Token
  s.setScript(() => jsonResponse(429, {
    success: false,
    errors: [{ code: 429, message: 'rate limited https://api.cloudflare.com/client/v4/zones/zone_test/purge_cache cf-secret-token' }],
  }));
  const failReport = await s.api('POST', '/api/v1/publish', {
    filename: '手工失败报告-v1.0.md',
    content: '# 手工失败报告\n\n正文足够长，用于验证手工刷新失败提示。',
    category: 'external', tags: '',
  });
  assert.equal(failReport.statusCode, 200, failReport.body);
  await s.drain();
  const report3 = s.db.get("SELECT id FROM reports WHERE slug = '手工失败报告'");
  const failRes = await s.post(`/admin/reports/${report3.id}/purge-cache`, {});
  assert.equal(failRes.statusCode, 303);
  const failFlash = s.flashOf(failRes);
  assert.equal(failFlash.type, 'error');
  assert.match(failFlash.text, /刷新 Cloudflare 缓存失败（已成功 0\/3 个 URL）/);
  assert.match(failFlash.text, /rate limited/);
  assert.ok(!failFlash.text.includes('cf-secret-token'));
  assert.ok(!failFlash.text.includes('zone_test'));
  assert.equal(JSON.parse(s.manualAudits()[0].detail).status, 'failed');
  assert.equal(JSON.parse(s.manualAudits()[0].detail).httpStatus, 429);
  assert.ok(!s.manualAudits()[0].detail.includes('cf-secret-token'));
  assert.ok(!s.manualAudits()[0].detail.includes('zone_test'));
  assert.ok(!s.logs.join('\n').includes('cf-secret-token'));
  assert.ok(!s.logs.join('\n').includes('zone_test'));
});

test('自动刷新非阻断：挂起的外网请求不阻塞主发布响应，释放后写入成功审计与日志', async (t) => {
  let releaseFetch;
  const pendingFetch = new Promise((resolve) => { releaseFetch = resolve; });
  const s = await setup(t, {
    timeoutMs: 1000,
    loggerLevel: 'info',
    fetchScript: () => pendingFetch,
  });
  let publishSettled = false;
  const publishPromise = s.api('POST', '/api/v1/publish', {
    filename: '非阻断挂起报告-v1.0.md',
    content: '# 非阻断挂起报告\n\n第一版正文足够长，用于验证异步刷新不阻塞主发布。',
    category: 'external', tags: '',
  }).then((res) => {
    publishSettled = true;
    return res;
  });
  for (let i = 0; i < 100 && s.calls.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.calls.length, 1, '落库成功后应已异步发起 Cloudflare 请求');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(publishSettled, true, '主发布响应必须早于挂起的 Cloudflare 请求返回');
  releaseFetch(okResponse());
  const published = await publishPromise;
  assert.equal(published.statusCode, 200, published.body);
  assert.equal(published.json().published, true);
  await s.drain();
  const detail = JSON.parse(s.autoAudits()[0].detail);
  assert.equal(detail.status, 'ok');
  assert.equal(detail.urls, 3);
  assert.equal(detail.purged, 3);
  assert.ok(s.logs.join('\n').includes('CLOUDFLARE_PURGE_AUTO_OK'));
});

test('Cloudflare 超时非阻断：自动与手工均写入 timeout 审计与日志并给出失败/超时 flash', async (t) => {
  const s = await setup(t, { timeoutMs: 40, fetchScript: () => new Promise(() => {}) });
  const published = await s.api('POST', '/api/v1/publish', {
    filename: '超时报告-v1.0.md',
    content: '# 超时报告\n\n第一版正文足够长，用于验证自动与手工超时处理。',
    category: 'external', tags: '',
  });
  assert.equal(published.statusCode, 200, published.body);
  assert.equal(published.json().published, true);
  await s.drain();
  const autoDetail = JSON.parse(s.autoAudits()[0].detail);
  assert.equal(autoDetail.status, 'timeout');
  assert.equal(autoDetail.purged, 0);
  assert.ok(s.logs.join('\n').includes('CLOUDFLARE_PURGE_AUTO_FAILED'));
  assert.ok(s.logs.join('\n').includes('"status":"timeout"'));
  assert.ok(!s.logs.join('\n').includes('cf-secret-token'));
  assert.ok(!s.logs.join('\n').includes('zone_test'));

  const report = s.db.get("SELECT id FROM reports WHERE slug = '超时报告'");
  s.resetCalls();
  const manual = await s.post(`/admin/reports/${report.id}/purge-cache`, {});
  assert.equal(manual.statusCode, 303, manual.body);
  const manualFlash = s.flashOf(manual);
  assert.equal(manualFlash.type, 'error');
  assert.equal(manualFlash.text, '刷新 Cloudflare 缓存超时（已成功 0/3 个 URL）');
  assert.equal(JSON.parse(s.manualAudits()[0].detail).status, 'timeout');
  assert.ok(s.logs.join('\n').includes('CLOUDFLARE_PURGE_MANUAL_FAILED'));
  assert.ok(!s.logs.join('\n').includes('cf-secret-token'));
  assert.ok(!s.logs.join('\n').includes('zone_test'));

  // 资讯手工刷新超时同样给出明确条数提示
  const today = businessDate();
  const feed = s.app.briefings.createFeed({
    channel_key: 'muse', name: '超时资讯', publish_policy: 'manual_review', transports: ['http'], enabled: true,
  }, 'admin');
  const pending = s.app.briefings.submitAdmin({
    feed_id: feed.id, brief_date: today, title: '超时资讯条目', generated_at: `${today}T09:00:00+08:00`,
    markdown: '## 今日科技\n\n超时测试资讯正文。', summary: '', tags: ['资讯'], sources: [],
  }, 'admin');
  const b = s.app.briefings.get(pending.briefing_id);
  const cas = {
    pending_revision: String(b.pending_revision), current_version_id: b.current_version_id || '',
    metadata_revision: String(b.metadata_revision), scan_config_revision: String(b.scan_config_revision),
  };
  assert.equal((await s.post(`/admin/briefings/${b.id}/adopt`, { ...cas, publish: '1' })).statusCode, 303);
  await s.drain();
  s.resetCalls();
  const bManual = await s.post(`/admin/briefings/${b.id}/purge-cache`, {});
  assert.equal(bManual.statusCode, 303, bManual.body);
  const bFlash = s.flashOf(bManual);
  assert.equal(bFlash.type, 'error');
  assert.equal(bFlash.text, '刷新 Cloudflare 缓存超时（已成功 0/1 个 URL）');
  const bAudits = s.manualAudits();
  assert.equal(JSON.parse(bAudits[0].detail).status, 'timeout');
  assert.equal(bAudits[0].target, `briefing:${b.slug}`);
});
