// 后台手工额度刷新：权限/门禁/内容类型、状态机、租约与原子结果提交
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { bindingKeyFor, resolveInterpretationRunners } from '../src/services/discussion-models.js';
import { compactWorkerPreflight, mergeWorkerPreflight } from '../src/services/worker-preflight.js';

const tmp = mkdtempSync(join(tmpdir(), 'worker-preflight-'));
const base = {
  siteTitle: '测试站点', siteTagline: '测试', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'pass-for-test-1',
  sessionSecret: 'secret', secureCookies: false, maxUploadMB: 5, draftTtlDays: 14, workerToken: 'worker-token-test',
  dbPath: ':memory:', backupDir: join(tmp, 'backups'), dataDir: tmp, localConfigPath: join(tmp, 'none.json'),
};
const form = { 'content-type': 'application/x-www-form-urlencoded', host: 'reports.test' };
const workerHeaders = { authorization: 'Bearer worker-token-test', host: 'reports.test', 'content-type': 'application/json' };
const apps = [];

async function makeApp() {
  const db = openDb(':memory:');
  const app = buildApp({ config: base, db, mailer: { send: async () => {} } });
  await app.ready();
  apps.push({ app, db });
  return { app, db };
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

function onlineWorker(db, over = {}) {
  const status = {
    at: new Date().toISOString(), version: '1.15.0', host: 'worker', state: 'idle', message: '空闲',
    preflightProtocol: 1, preflightSeq: 0, agents: {}, ...over,
  };
  db.setMeta('worker_status', JSON.stringify(status));
  return status;
}

const postJson = (app, url, body, cookie, csrf, extraHeaders = {}) => app.inject({
  method: 'POST', url,
  headers: { 'content-type': 'application/json', accept: 'application/json', host: 'reports.test', ...(csrf ? { 'x-csrf-token': csrf } : {}), ...extraHeaders },
  cookies: cookie ? { rs_sess: cookie } : {},
  payload: JSON.stringify(body),
});

test('绑定身份含无密钥路由账户引用且同路由换账户产生不同 bindingKey', () => {
  const option = { runnerType: 'claude', modelId: 'claude-sonnet-5-5', upstreamProviderId: null, routeId: 'route-compat',
    routeRevision: '1', originVendor: 'anthropic', modelFamily: 'claude',
    route: { id: 'route-compat', version: '2', endpoint: 'https://api.example', credentialRef: 'cred-a',
      originVendor: 'anthropic', modelFamily: 'claude', originAssurance: 'approved-route',
      models: { 'claude-sonnet-5-5': { upstreamModel: 'sonnet', originVendor: 'anthropic', modelFamily: 'claude' } } } };
  const first = bindingKeyFor('claude', option);
  const second = bindingKeyFor('claude', { ...option, route: { ...option.route, credentialRef: 'cred-b' } });
  assert.match(first, /^[0-9a-f]{16}$/);
  assert.notEqual(first, second);
  assert.equal(JSON.stringify(option).includes('secret'), false);
});

test('未登录、错误内容类型与维护门禁不会入队或写审计', async () => {
  const { app, db } = await makeApp();
  const anon = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion' }, null, null);
  assert.equal(anon.statusCode, 401);

  onlineWorker(db);
  const { cookie, csrf } = await adminCookie(app);
  const beforeAudit = db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'worker.preflight.refresh'").n;
  const wrongType = await app.inject({
    method: 'POST', url: '/admin/worker/preflight/refresh',
    headers: { 'content-type': 'text/plain', host: 'reports.test', 'x-csrf-token': csrf },
    cookies: { rs_sess: cookie }, payload: 'mode=discussion',
  });
  assert.equal(wrongType.statusCode, 415);
  const multipart = await app.inject({
    method: 'POST', url: '/admin/worker/preflight/refresh',
    headers: { 'content-type': 'multipart/form-data; boundary=x', host: 'reports.test' },
    cookies: { rs_sess: cookie }, payload: '--x--',
  });
  assert.equal(multipart.statusCode, 415);
  assert.equal(db.getMeta('worker_preflight_refresh'), null);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'worker.preflight.refresh'").n, beforeAudit);

  // 维护模式下 POST 被拒，GET 只读查询仍放行
  db.setMeta('discussion_maintenance_mode', 'maintenance');
  db.setMeta('discussion_maintenance_generation', '2');
  const blocked = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion', stage: 'council' }, cookie, csrf);
  assert.equal(blocked.statusCode, 503);
  const read = await app.inject({ url: '/admin/worker/preflight', headers: { accept: 'application/json', host: 'reports.test' }, cookies: { rs_sess: cookie } });
  assert.equal(read.statusCode, 200);
  assert.equal(JSON.parse(read.body).maintenanceMode, 'maintenance');
});

test('讨论刷新入队、领取、租约与结果提交闭环，并可按键读取本轮结果', async () => {
  const { app, db } = await makeApp();
  onlineWorker(db);
  const { cookie, csrf } = await adminCookie(app);

  const queued = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion', stage: 'council' }, cookie, csrf);
  assert.equal(queued.statusCode, 202);
  const pending = JSON.parse(queued.body).request;
  assert.equal(pending.status, 'pending');
  assert.deepEqual(pending.targetProviders, ['claude', 'codex', 'agy']);

  const claim = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-1', workerState: 'idle', skipTopicPriority: true }),
  });
  assert.equal(claim.statusCode, 200);
  const job = JSON.parse(claim.body).job;
  assert.ok(job && job.token);
  assert.deepEqual(job.targetProviders, ['claude', 'codex', 'agy']);
  assert.ok(job.modelConfig);

  const lease = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/lease', headers: workerHeaders,
    payload: JSON.stringify({ id: job.id, token: job.token, generation: job.generation }),
  });
  assert.equal(JSON.parse(lease.body).active, true);

  const checkedAt = new Date().toISOString();
  const providers = {
    Claude: { level: 0, label: '✅ 可用', lines: ['5 小时窗口正常'], checkedAt, bindingKey: null, scopeKind: 'discussion' },
    Codex: { level: 1, label: '⚠️ 有风险', lines: ['7 天窗口已用 80%'], checkedAt, bindingKey: null, scopeKind: 'discussion' },
    Antigravity: { level: 0, label: '✅ 可用', lines: ['账户正常'], checkedAt, bindingKey: null, scopeKind: 'discussion' },
  };
  const submitted = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/result', headers: workerHeaders,
    payload: JSON.stringify({ id: job.id, token: job.token, generation: job.generation, status: 'completed',
      discussionConfigKey: job.discussionConfigKey, providers }),
  });
  assert.equal(submitted.statusCode, 200, submitted.body);
  const body = JSON.parse(submitted.body);
  assert.equal(body.ok, true);
  assert.ok(body.preflight.providers.Claude);

  const read = await app.inject({ url: `/admin/worker/preflight?requestId=${pending.id}`, headers: { accept: 'application/json', host: 'reports.test' }, cookies: { rs_sess: cookie } });
  assert.equal(read.statusCode, 200);
  const data = JSON.parse(read.body);
  assert.equal(data.requestFound, true);
  assert.equal(data.request.status, 'completed');
  assert.ok(data.request.result.providers.Claude);
  const unknown = await app.inject({ url: '/admin/worker/preflight?requestId=does-not-exist', headers: { accept: 'application/json', host: 'reports.test' }, cookies: { rs_sess: cookie } });
  assert.equal(JSON.parse(unknown.body).requestFound, false);
  assert.equal(JSON.parse(unknown.body).request.status, 'unknown');
});

test('结果只能包含本轮目标条目且检查时间必须晚于领取时刻', async () => {
  const { app, db } = await makeApp();
  onlineWorker(db);
  const { cookie, csrf } = await adminCookie(app);
  const queued = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion', stage: 'write' }, cookie, csrf);
  assert.equal(queued.statusCode, 202);
  const claim = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-2', workerState: 'idle', skipTopicPriority: true }),
  });
  const job = JSON.parse(claim.body).job;
  assert.deepEqual(job.targetProviders, ['claude']);
  const stale = new Date(Date.parse(job.startedAt) - 120000).toISOString();
  const extra = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/result', headers: workerHeaders,
    payload: JSON.stringify({ id: job.id, token: job.token, generation: job.generation, status: 'completed',
      discussionConfigKey: job.discussionConfigKey,
      providers: { Claude: { level: 0, label: '✅ 可用', lines: ['ok'], checkedAt: stale, bindingKey: null, scopeKind: 'discussion' },
        Codex: { level: 0, label: '✅ 可用', lines: ['old'], checkedAt: stale, bindingKey: null, scopeKind: 'discussion' } } }),
  });
  assert.equal(extra.statusCode, 400);
  const missing = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/result', headers: workerHeaders,
    payload: JSON.stringify({ id: job.id, token: job.token, generation: job.generation, status: 'completed',
      discussionConfigKey: job.discussionConfigKey, providers: {} }),
  });
  assert.equal(missing.statusCode, 400);
});

test('执行器离线或正忙时拒绝入队，waiting 态允许', async () => {
  const { app, db } = await makeApp();
  const { cookie, csrf } = await adminCookie(app);
  onlineWorker(db, { at: '2000-01-01T00:00:00Z' });
  const offline = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion' }, cookie, csrf);
  assert.equal(offline.statusCode, 409);
  onlineWorker(db, { state: 'running' });
  const busy = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion' }, cookie, csrf);
  assert.equal(busy.statusCode, 409);
  onlineWorker(db, { state: 'waiting' });
  const waiting = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion', stage: 'final' }, cookie, csrf);
  assert.equal(waiting.statusCode, 202);
});

test('快照压缩优先保留目标条目，心跳合并以 checkedAt 为主并拦截同刻旧序号', () => {
  const lines = Array.from({ length: 8 }, () => 'x'.repeat(300));
  const providers = {};
  for (const name of ['Claude', 'Codex', 'Antigravity', 'OpenCode']) {
    providers[name] = { level: 0, label: '✅ 可用', lines, checkedAt: '2026-12-09T01:00:00Z' };
  }
  const packed = compactWorkerPreflight({ at: '2026-12-09T01:00:00Z', providers }, { targetProviders: ['claude'] });
  assert.ok(packed.providers.Claude, '目标条目不得被整块清空');
  assert.equal(packed.providers.Claude.checkedAt, '2026-12-09T01:00:00Z');

  const stored = { at: '2026-12-09T02:00:00Z', providers: {
    Claude: { level: 0, label: '✅ 可用', lines: ['new'], checkedAt: '2026-12-09T02:00:00Z', bindingKey: 'a' },
  } };
  const older = { at: '2026-12-09T01:00:00Z', providers: {
    Claude: { level: 2, label: '⛔ 不可用', lines: ['old'], checkedAt: '2026-12-09T01:00:00Z', bindingKey: 'b' },
  } };
  assert.equal(mergeWorkerPreflight(stored, older, { incomingSeq: 0, currentSeq: 3 }).providers.Claude.level, 0);
  const same = { at: '2026-12-09T02:00:00Z', providers: {
    Claude: { level: 2, label: '⛔ 不可用', lines: ['same'], checkedAt: '2026-12-09T02:00:00Z', bindingKey: 'b' },
  } };
  assert.equal(mergeWorkerPreflight(stored, same, { incomingSeq: 1, currentSeq: 5 }).providers.Claude.level, 0);
  assert.equal(mergeWorkerPreflight(stored, same, { incomingSeq: 6, currentSeq: 5 }).providers.Claude.level, 2);
  const later = { at: '2026-12-09T03:00:00Z', providers: {
    Claude: { level: 0, label: '✅ 可用', lines: ['recovered'], checkedAt: '2026-12-09T03:00:00Z' },
  } };
  assert.equal(mergeWorkerPreflight(stored, later, { incomingSeq: 0, currentSeq: 5 }).providers.Claude.lines[0], 'recovered');
});

test('resolveInterpretationRunners 保持既有契约并附带无密钥绑定身份', () => {
  const active = {
    protocol: 2, id: 'cfg',
    bindings: { b1: { runnerType: 'claude', modelId: 'claude-sonnet-5-5', effort: 'high', routeId: 'native', routeRevision: '1' } },
    council: { seats: [{ id: 'primary-chair', bindingRef: 'b1' }] },
    host: { bindingRef: 'b1' }, finalReview: { bindingRef: 'b1' }, routes: [],
  };
  const discussionModels = { info: () => ({ active, inventory: {
    providers: { claude: { status: 'ok', stale: false, models: [{ id: 'claude-sonnet-5-5', efforts: ['high'] }] } },
  } }) };
  const list = resolveInterpretationRunners({ discussionModels, worker: { agents: { claude: '2.1' } } });
  assert.equal(list.length, 4);
  const claude = list.find((option) => option.runnerType === 'claude');
  assert.equal(claude.enabled, true);
  assert.match(claude.binding.bindingKey, /^[0-9a-f]{16}$/);
  assert.ok(claude.binding.bindingSummary.includes('claude'));
  assert.equal(JSON.stringify(claude.binding).toLowerCase().includes('apikey'), false);
});
