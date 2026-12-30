// 后台手工额度刷新：权限/门禁/内容类型、状态机、租约与原子结果提交
import { test, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { bindingKeyFor, createDiscussionModels, resolveInterpretationRunners, defaultsV1, defaultsV2, KEY_V1, KEY_V2 } from '../src/services/discussion-models.js';
import { createWorkerPreflight, compactWorkerPreflight, mergeWorkerPreflight, RUNNER_PREFLIGHT_NAME } from '../src/services/worker-preflight.js';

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

  // 即使有旧代际待办，维护期 POST 的错误快照也不触发状态清理。
  const queued = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion' }, cookie, csrf);
  assert.equal(queued.statusCode, 202);
  const pendingMeta = db.getMeta('worker_preflight_refresh');
  const workerMeta = db.getMeta('worker_status');
  db.setMeta('discussion_maintenance_mode', 'maintenance');
  db.setMeta('discussion_maintenance_generation', '2');
  const blocked = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion', stage: 'council' }, cookie, csrf);
  assert.equal(blocked.statusCode, 503);
  assert.equal(db.getMeta('worker_preflight_refresh'), pendingMeta);
  assert.equal(db.getMeta('worker_status'), workerMeta);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'worker.preflight.refresh'").n, beforeAudit + 1);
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
  for (const name of ['Claude', 'Codex', 'Antigravity', 'OpenCode']) {
    assert.ok(packed.providers[name], `已有非目标条目 ${name} 不得被删除`);
    assert.equal(packed.providers[name].checkedAt, '2026-12-09T01:00:00Z');
    assert.ok(packed.providers[name].lines.length, `已有非目标条目 ${name} 保留一条有效明细`);
  }
  // 心跳合并没有目标集合时也不能把全部条目清空。
  const noTargets = compactWorkerPreflight({ at: '2026-12-09T01:00:00Z', providers }, { targetProviders: [] });
  assert.equal(Object.keys(noTargets.providers).length, 4);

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

function expectedRunnerOptions(worker) {
  return resolveInterpretationRunners({
    discussionModels: { info: () => ({ active: defaultsV1(), inventory: null }) },
    worker,
  });
}

// 让 v2 执行图真实包含一个原生 OpenCode 席位，供手工刷新端点生成可认领任务。
function installOpencodeRunner(db, bindingKey = 'binding-advisor') {
  const cfg = defaultsV2();
  cfg.id = 'worker-preflight-opencode';
  cfg.configId = cfg.id;
  cfg.createdAt = new Date().toISOString();
  cfg.bindings[bindingKey] = {
    ...cfg.bindings[bindingKey],
    runnerType: 'opencode',
    connectionId: 'conn-opencode',
    connectionRevision: '1',
    credentialRef: 'cred-opencode',
    modelId: 'opencode-go/glm-5.3',
    effort: 'high',
    upstreamProviderId: 'opencode-go',
    originVendor: 'zhipu',
    modelFamily: 'glm',
    originAssurance: 'approved-route',
    capabilityProfile: 'v2',
    safetyProfile: 'v2',
    quotaScopeId: 'quota-opencode',
    routeId: 'native',
    routeRevision: '1',
    canonicalOriginKey: 'zhipu:glm',
    votingPolicy: 'ordinary_optional',
  };
  db.setMeta(KEY_V2, JSON.stringify({ changeId: cfg.id, active: cfg, pending: null, inventory: null, refresh: null }));
}

async function queueAndClaim(app, db, body = { mode: 'discussion', stage: 'council' }, claimOver = {}) {
  const { cookie, csrf } = await adminCookie(app);
  const queued = await postJson(app, '/admin/worker/preflight/refresh', body, cookie, csrf);
  assert.equal(queued.statusCode, 202, queued.body);
  const pending = JSON.parse(queued.body).request;
  const claim = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-1', workerState: 'idle', skipTopicPriority: true, ...claimOver }),
  });
  return { cookie, csrf, pending, claim, job: JSON.parse(claim.body).job };
}

test('单 Runner 刷新闭环使用真实绑定标识，换绑提交返回 409', async () => {
  const { app, db } = await makeApp();
  const agents = { claude: '2.1', codex: '0.99', agy: '1.2', opencode: '2.5' };
  const worker = onlineWorker(db, { agents });
  const { cookie, csrf } = await adminCookie(app);
  const claude = expectedRunnerOptions(worker).find((option) => option.runnerType === 'claude');
  assert.equal(claude.enabled, true, claude.reason);

  const mismatch = await postJson(app, '/admin/worker/preflight/refresh', {
    mode: 'runner', runner: 'claude', bindingKey: 'ffffffffffffffff',
  }, cookie, csrf);
  assert.equal(mismatch.statusCode, 409);

  const queued = await postJson(app, '/admin/worker/preflight/refresh', {
    mode: 'runner', runner: 'claude', bindingKey: claude.bindingKey,
  }, cookie, csrf);
  assert.equal(queued.statusCode, 202, queued.body);
  const pending = JSON.parse(queued.body).request;
  assert.equal(pending.bindingKey, claude.binding.bindingKey);

  const claim = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-runner', workerState: 'idle', skipTopicPriority: true }),
  });
  const job = JSON.parse(claim.body).job;
  assert.equal(job.mode, 'runner');
  assert.deepEqual(job.targetProviders, ['claude']);
  assert.equal(job.bindingKey, claude.binding.bindingKey);

  const checkedAt = new Date().toISOString();
  const submitted = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/result', headers: workerHeaders,
    payload: JSON.stringify({
      id: job.id, token: job.token, generation: job.generation, status: 'completed',
      providers: { Claude: { level: 0, label: '✅ 可用', lines: ['5 小时窗口正常'], checkedAt,
        bindingKey: job.bindingKey, scopeKind: 'runner' } },
    }),
  });
  assert.equal(submitted.statusCode, 200, submitted.body);
  const read = await app.inject({
    url: `/admin/worker/preflight?requestId=${pending.id}`, headers: { accept: 'application/json', host: 'reports.test' },
    cookies: { rs_sess: cookie },
  });
  const data = JSON.parse(read.body);
  assert.equal(data.request.status, 'completed');
  assert.equal(data.request.result.providers.Claude.bindingKey, claude.bindingKey);
  assert.equal(data.request.result.providers.Claude.bindingSummary, claude.bindingSummary);
  assert.equal(data.preflight.providers.Claude.bindingKey, claude.bindingKey);
});

test('OpenCode 混合失败回执在 4 行预算内保留失败原因与两条 Provider 摘要', async () => {
  const { app, db } = await makeApp();
  installOpencodeRunner(db);
  const agents = { claude: '2.1', codex: '0.99', agy: '1.2', opencode: '2.5' };
  const worker = onlineWorker(db, { agents });
  const { cookie, csrf } = await adminCookie(app);
  const models = createDiscussionModels(db, { audit: () => {} });
  const opencode = resolveInterpretationRunners({ discussionModels: models, worker })
    .find((option) => option.runnerType === 'opencode');
  assert.equal(opencode?.enabled, true, opencode?.reason);
  const queued = await postJson(app, '/admin/worker/preflight/refresh', {
    mode: 'runner', runner: 'opencode', bindingKey: opencode.bindingKey,
  }, cookie, csrf);
  assert.equal(queued.statusCode, 202, queued.body);
  const pending = JSON.parse(queued.body).request;
  const claim = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-oc-runner', workerState: 'idle', skipTopicPriority: true }),
  });
  const job = JSON.parse(claim.body).job;
  const checkedAt = new Date().toISOString();
  const lines = [
    '⛔ OpenCode Go 额度限流，12-13 18:00 重置',
    'OpenCode Go｜5 小时剩 0% 12-13 18:00 重置；周剩 20%；月剩 10%',
    '智谱 GLM Coding Plan｜5 小时剩 30%；周余量未知',
    '短请求可用：opencode-go/glm-5.3（短请求探测成功）',
    '机型 opencode-go/glm-5.3：探测执行失败：[1308] 已达到使用上限',
  ];
  const submitted = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/result', headers: workerHeaders,
    payload: JSON.stringify({
      id: job.id, token: job.token, generation: job.generation, status: 'completed',
      providers: { OpenCode: { level: 2, label: '⛔ 不可用', lines, checkedAt,
        bindingKey: job.bindingKey, scopeKind: 'runner' } },
    }),
  });
  assert.equal(submitted.statusCode, 200, submitted.body);
  // 回执返回已持久化的完整快照（最长 8 行），4 行/1,500 字节预算只作用于 request.result。
  const reply = JSON.parse(submitted.body).preflight.providers.OpenCode;
  assert.equal(reply.lines.length, 5);
  assert.match(reply.lines[0], /⛔/);
  assert.match(reply.lines[1], /OpenCode Go｜/);
  assert.match(reply.lines[2], /智谱 GLM Coding Plan｜/);
  const read = await app.inject({
    url: `/admin/worker/preflight?requestId=${pending.id}`, headers: { accept: 'application/json', host: 'reports.test' },
    cookies: { rs_sess: cookie },
  });
  const result = JSON.parse(read.body).request.result.providers.OpenCode;
  assert.equal(result.lines.length, 4);
  assert.match(result.lines[0], /⛔/);
  assert.match(result.lines[1], /OpenCode Go｜/);
  assert.match(result.lines[2], /智谱 GLM Coding Plan｜/);
  assert.match(result.lines[3], /短请求可用/);
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 1500);
});

test('多提供方讨论阶段的完整快照保留兼容路由与原生 Provider 摘要', async () => {
  const { app, db } = await makeApp();
  installOpencodeRunner(db);
  onlineWorker(db, { agents: { claude: '2.1', codex: '0.99', agy: '1.2', opencode: '2.5' } });
  const { cookie, csrf } = await adminCookie(app);
  const queued = await postJson(app, '/admin/worker/preflight/refresh', {
    mode: 'discussion', stage: 'council',
  }, cookie, csrf);
  assert.equal(queued.statusCode, 202, queued.body);
  const pending = JSON.parse(queued.body).request;
  const claim = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-oc-discussion', workerState: 'idle', skipTopicPriority: true }),
  });
  const job = JSON.parse(claim.body).job;
  assert.ok(job.targetProviders.includes('opencode'), job.targetProviders);
  assert.ok(job.targetProviders.includes('claude'), job.targetProviders);
  const checkedAt = new Date().toISOString();
  const entries = {};
  for (const provider of job.targetProviders) {
    entries[RUNNER_PREFLIGHT_NAME[provider] || provider] = {
      level: 0, label: '✅ 可用', checkedAt, bindingKey: null, scopeKind: 'discussion',
      lines: [`${provider} 检查通过`],
    };
  }
  entries.OpenCode = {
    level: 1, label: '⚠️ 有风险', checkedAt, bindingKey: null, scopeKind: 'discussion',
    lines: [
      '兼容路由（OpenCode）：✅ 可用',
      'OpenCode Go｜5 小时剩 75% 12-13 18:00 重置；周剩 60% 12-14 08:00 重置；月剩 20% 01-01 08:00 重置',
      '智谱 GLM Coding Plan｜5 小时剩 30%；周余量未知',
      '短请求可用：opencode-go/glm-5.3（短请求探测成功）',
    ],
  };
  entries.Claude = {
    level: 0, label: '✅ 可用', checkedAt, bindingKey: null, scopeKind: 'discussion',
    lines: ['数据来源：OpenCode 官方 API（实时，不消耗额度）', '可用状态：✅ 可用'],
  };
  const submitted = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/result', headers: workerHeaders,
    payload: JSON.stringify({ id: job.id, token: job.token, generation: job.generation, status: 'completed',
      discussionConfigKey: job.discussionConfigKey, providers: entries }),
  });
  assert.equal(submitted.statusCode, 200, submitted.body);
  const stored = JSON.parse(db.getMeta('worker_status')).preflight;
  const opencode = stored.providers.OpenCode;
  assert.equal(opencode.lines.length, 4);
  assert.match(opencode.lines[0], /兼容路由（OpenCode）/);
  assert.match(opencode.lines[1], /OpenCode Go｜/);
  assert.match(opencode.lines[2], /智谱 GLM Coding Plan｜/);
  assert.ok(Buffer.byteLength(JSON.stringify(stored), 'utf8') <= 4800);
  const read = await app.inject({
    url: `/admin/worker/preflight?requestId=${pending.id}`, headers: { accept: 'application/json', host: 'reports.test' },
    cookies: { rs_sess: cookie },
  });
  assert.equal(JSON.parse(read.body).preflight.providers.OpenCode.level, 1);
});

test('多目标讨论阶段混合失败回执在 4 行预算与 1500 字节内保留各类别及两条摘要', async () => {
  const { app, db } = await makeApp();
  installOpencodeRunner(db, 'binding-verifier');
  onlineWorker(db, { agents: { claude: '2.1', codex: '0.99', agy: '1.2', opencode: '2.5' } });
  const { cookie, csrf } = await adminCookie(app);
  const queued = await postJson(app, '/admin/worker/preflight/refresh', {
    mode: 'discussion', stage: 'council',
  }, cookie, csrf);
  assert.equal(queued.statusCode, 202, queued.body);
  const pending = JSON.parse(queued.body).request;
  const claim = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-oc-mixed-multi', workerState: 'idle', skipTopicPriority: true }),
  });
  const job = JSON.parse(claim.body).job;
  assert.deepEqual(job.targetProviders, ['claude', 'codex', 'agy', 'opencode']);
  const checkedAt = new Date().toISOString();
  const entries = {};
  for (const provider of ['claude', 'codex', 'agy']) {
    entries[RUNNER_PREFLIGHT_NAME[provider]] = {
      level: 0, label: '✅ 可用', checkedAt, bindingKey: null, scopeKind: 'discussion',
      lines: [`${provider} 检查通过`],
    };
  }
  const lines = JSON.parse(execFileSync('python3', ['-B', '-c', `
import json
from datetime import datetime
from worker import opencode_probe_lines, opencode_seat_result

early = int(datetime(datetime.now().year, 12, 13, 18).timestamp())
go = {"status": "rate_limited", "limitResets": [early], "windows": []}
short_quota = opencode_seat_result("opencode-go/glm-5.3", "opencode-go", go, 2,
    ["探测执行失败：[1308] 已达到使用上限，12-13 19:00 重置"])
transient = opencode_seat_result("opencode-go/deepseek-v4.1-flash", "opencode-go", go, 2,
    ["探测执行失败：[1305] 访问量过大"])
zhipu = opencode_seat_result("zhipuai-coding-plan/glm-5.4", "zhipuai-coding-plan",
    {"status": "unsupported"}, 2, ["探测返回错误：[1309] 套餐已到期"])
print(json.dumps(opencode_probe_lines([short_quota, transient, zhipu])))
`], { cwd: new URL('../discuss/', import.meta.url), encoding: 'utf8' }));
  entries.OpenCode = {
    level: 2, label: '⛔ 不可用', checkedAt, bindingKey: null, scopeKind: 'discussion', lines,
  };
  const submitted = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/result', headers: workerHeaders,
    payload: JSON.stringify({
      id: job.id, token: job.token, generation: job.generation, status: 'completed',
      discussionConfigKey: job.discussionConfigKey, providers: entries,
    }),
  });
  assert.equal(submitted.statusCode, 200, submitted.body);
  const read = await app.inject({
    url: `/admin/worker/preflight?requestId=${pending.id}`, headers: { accept: 'application/json', host: 'reports.test' },
    cookies: { rs_sess: cookie },
  });
  assert.equal(read.statusCode, 200);
  const data = JSON.parse(read.body);
  for (const view of [data.preflight.providers.OpenCode, data.request.result.providers.OpenCode]) {
    assert.equal(view.lines.length, 4);
    assert.match(view.lines[0], /⛔.*12-13 19:00 重置/);
    assert.doesNotMatch(view.lines[0], /18:00/);
    assert.match(view.lines[1], /\[1309\]/);
    assert.match(view.lines[1], /\[1305\]/);
    assert.match(view.lines[2], /OpenCode Go｜/);
    assert.match(view.lines[3], /智谱 GLM Coding Plan｜/);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(data.request.result), 'utf8') <= 1500);
});

test('维护代际在待领、已领取与结果提交时均阻断且不泄露快照', async () => {
  const { app, db } = await makeApp();
  onlineWorker(db);
  // 待领时切换代际：claim 拒领并写入 failed。
  let queued = await queueAndClaim(app, db, { mode: 'discussion', stage: 'council' });
  db.setMeta('discussion_maintenance_generation', '2');
  let claim = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-1', workerState: 'idle', skipTopicPriority: true }),
  });
  assert.equal(JSON.parse(claim.body).job, null);
  let state = JSON.parse(db.getMeta('worker_preflight_refresh'));
  assert.equal(state.pending, null);
  assert.ok(state.history.some((item) => item.status === 'failed'));

  // 已领取后切换代际：lease 返回 active:false。
  db.setMeta('discussion_maintenance_generation', '3');
  queued = await queueAndClaim(app, db, { mode: 'discussion', stage: 'council' });
  assert.ok(queued.job);
  db.setMeta('discussion_maintenance_generation', '4');
  const lease = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/lease', headers: workerHeaders,
    payload: JSON.stringify({ id: queued.job.id, token: queued.job.token, generation: queued.job.generation }),
  });
  assert.equal(JSON.parse(lease.body).active, false);

  // 维护模式下结果提交被拒，不写入 worker_status.preflight。
  db.setMeta('discussion_maintenance_generation', '5');
  const active = await queueAndClaim(app, db, { mode: 'discussion', stage: 'write' });
  assert.ok(active.job);
  db.setMeta('discussion_maintenance_mode', 'maintenance');
  db.setMeta('discussion_maintenance_generation', '6');
  const checkedAt = new Date().toISOString();
  const submitted = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/result', headers: workerHeaders,
    payload: JSON.stringify({ id: active.job.id, token: active.job.token, generation: active.job.generation,
      status: 'completed', discussionConfigKey: active.job.discussionConfigKey,
      providers: { Claude: { level: 0, label: '✅ 可用', lines: ['ok'], checkedAt, bindingKey: null, scopeKind: 'discussion' } } }),
  });
  assert.equal(submitted.statusCode, 503);
  const stored = JSON.parse(db.getMeta('worker_status') || 'null');
  assert.equal(stored?.preflight ?? null, null);
});

test('讨论配置在领取前变化时旧请求以 config_changed 收口，提交前换绑则先提交终态再返回 409', async () => {
  const { app, db } = await makeApp();
  onlineWorker(db);
  const base = defaultsV1();

  // 待领前切换同提供方的新配置：旧请求不启动探测。
  const { cookie, csrf } = await adminCookie(app);
  const queuedOnly = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion', stage: 'council' }, cookie, csrf);
  assert.equal(queuedOnly.statusCode, 202, queuedOnly.body);
  const pendingRes = JSON.parse(queuedOnly.body).request;
  const changed = { ...base, id: 'cfg-changed', rows: base.rows.map((row) => row.id === 'primary-chair' ? { ...row, model: 'claude-opus-9-9' } : row) };
  db.setMeta(KEY_V1, JSON.stringify({ active: changed }));
  const claim = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-1', workerState: 'idle', skipTopicPriority: true }),
  });
  assert.equal(JSON.parse(claim.body).job, null);
  const state = JSON.parse(db.getMeta('worker_preflight_refresh'));
  assert.ok(state.history.some((item) => item.error === 'config_changed' && item.id === pendingRes.id));

  // 领取后提交前换绑：终态先提交，随后路由返回 409。
  db.setMeta(KEY_V1, JSON.stringify({ active: base }));
  const active = await queueAndClaim(app, db, { mode: 'discussion', stage: 'write' });
  assert.ok(active.job);
  const changedAgain = { ...base, id: 'cfg-again', rows: base.rows.map((row) => row.id === 'primary-chair' ? { ...row, model: 'claude-opus-9-8' } : row) };
  db.setMeta(KEY_V1, JSON.stringify({ active: changedAgain }));
  const checkedAt = new Date().toISOString();
  const submitted = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/result', headers: workerHeaders,
    payload: JSON.stringify({ id: active.job.id, token: active.job.token, generation: active.job.generation,
      status: 'completed', discussionConfigKey: active.job.discussionConfigKey,
      providers: { Claude: { level: 0, label: '✅ 可用', lines: ['ok'], checkedAt, bindingKey: null, scopeKind: 'discussion' } } }),
  });
  assert.equal(submitted.statusCode, 409);
  const after = JSON.parse(db.getMeta('worker_preflight_refresh'));
  assert.equal(after.active, null);
  assert.ok(after.history.some((item) => item.id === active.job.id && item.status === 'failed' && item.error === 'config_changed'));
  const stored = JSON.parse(db.getMeta('worker_status') || 'null');
  assert.equal(stored?.preflight ?? null, null);
});

test('后台刷新拒绝错误 Origin/CSRF，普通表单 303 且拦截开放重定向，超限返回 429', async () => {
  const { app, db } = await makeApp();
  onlineWorker(db);
  const { cookie, csrf } = await adminCookie(app);

  const badOrigin = await app.inject({
    method: 'POST', url: '/admin/worker/preflight/refresh',
    headers: { 'content-type': 'application/json', accept: 'application/json', host: 'reports.test',
      origin: 'https://evil.test', 'x-csrf-token': csrf },
    cookies: { rs_sess: cookie }, payload: JSON.stringify({ mode: 'discussion' }),
  });
  assert.equal(badOrigin.statusCode, 403);
  const noCsrf = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion' }, cookie, null);
  assert.equal(noCsrf.statusCode, 403);

  const formPost = await app.inject({
    method: 'POST', url: '/admin/worker/preflight/refresh',
    headers: { ...form, accept: 'text/html' }, cookies: { rs_sess: cookie },
    payload: `mode=discussion&stage=council&returnTo=${encodeURIComponent('https://evil.test/phish')}&_csrf=${encodeURIComponent(csrf)}`,
  });
  assert.equal(formPost.statusCode, 303);
  assert.equal(formPost.headers.location, '/admin/topics');

  let last;
  for (let i = 0; i < 12; i += 1) {
    last = await app.inject({
      method: 'POST', url: '/admin/worker/preflight/refresh',
      headers: { 'content-type': 'application/json', accept: 'application/json', host: 'reports.test', 'x-csrf-token': csrf },
      cookies: { rs_sess: cookie }, payload: JSON.stringify({ mode: 'discussion', stage: 'council' }),
    });
    if (last.statusCode === 429) break;
  }
  assert.equal(last.statusCode, 429);
});

test('普通议题入队提示、bootId 变更清理与 supersededInLatest 标记', async () => {
  const { app, db } = await makeApp();
  onlineWorker(db);
  const { cookie, csrf } = await adminCookie(app);
  const nowIso = new Date().toISOString();
  db.run("INSERT INTO topics(public_id,title,body,email,status,access_hash,created_at,updated_at) VALUES(:p,:t,:b,:e,'queued',:a,:c,:u)",
    { p: 'topic-queued', t: '排队议题', b: '', e: 'a@example.com', a: 'hash', c: nowIso, u: nowIso });
  const idle = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-a', workerState: 'idle' }),
  });
  assert.deepEqual(JSON.parse(idle.body), { job: null });
  const queued = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion', stage: 'council' }, cookie, csrf);
  assert.equal(queued.statusCode, 202);
  const noSkip = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-a', workerState: 'idle', skipTopicPriority: false }),
  });
  assert.equal(JSON.parse(noSkip.body).queuedTopicHint, true);
  db.run("UPDATE topics SET status = 'completed' WHERE public_id = 'topic-queued'");

  const first = JSON.parse(queued.body).request;
  const claim = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-a', workerState: 'idle', skipTopicPriority: true }),
  });
  const job = JSON.parse(claim.body).job;
  assert.ok(job);
  // 新 bootId 在领取时回收旧 active，但不影响已提交历史。
  const secondQueue = await postJson(app, '/admin/worker/preflight/refresh', { mode: 'discussion', stage: 'write' }, cookie, csrf);
  assert.equal(secondQueue.statusCode, 202);
  const reboot = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/claim', headers: workerHeaders,
    payload: JSON.stringify({ protocol: 1, bootId: 'boot-b', workerState: 'idle', skipTopicPriority: true }),
  });
  const next = JSON.parse(reboot.body).job;
  assert.ok(next, '新 bootId 应清理旧 active 后领取新的待办');
  assert.equal(next.id, JSON.parse(secondQueue.body).request.id);
  const state = JSON.parse(db.getMeta('worker_preflight_refresh'));
  assert.ok(state.history.some((item) => item.id === job.id && item.status === 'failed'));

  // 完成一次结果后，用更晚的全局快照验证 supersededInLatest。
  const checkedAt = new Date().toISOString();
  const submitted = await app.inject({
    method: 'POST', url: '/internal/worker/preflight/result', headers: workerHeaders,
    payload: JSON.stringify({ id: next.id, token: next.token, generation: next.generation, status: 'completed',
      discussionConfigKey: next.discussionConfigKey,
      providers: { Claude: { level: 0, label: '✅ 可用', lines: ['ok'], checkedAt, bindingKey: null, scopeKind: 'discussion' } } }),
  });
  assert.equal(submitted.statusCode, 200, submitted.body);
  const worker = JSON.parse(db.getMeta('worker_status'));
  worker.preflight = { ...worker.preflight, providers: { ...worker.preflight.providers,
    Claude: { level: 2, label: '⛔ 不可用', lines: ['newer'], checkedAt: new Date(Date.parse(checkedAt) + 60000).toISOString(), bindingKey: null, scopeKind: 'discussion' } } };
  db.setMeta('worker_status', JSON.stringify(worker));
  const read = await app.inject({
    url: `/admin/worker/preflight?requestId=${next.id}`, headers: { accept: 'application/json', host: 'reports.test' },
    cookies: { rs_sess: cookie },
  });
  const data = JSON.parse(read.body);
  assert.equal(data.request.supersededInLatest, true);
  assert.equal(data.request.result.providers.Claude.checkedAt, checkedAt);
  void first;
});

test('讨论配置引用的兼容路由从权威登记移除后拒领并标记 config_changed', () => {
  const db = openDb(':memory:');
  const route = {
    id: 'route-x', version: '1', endpoint: 'https://api.example', credentialRef: 'cred-x',
    originVendor: 'deepseek', modelFamily: 'deepseek', originAssurance: 'approved-route',
    models: { 'claude-sonnet-5-5': { upstreamModel: 'deepseek-chat', originVendor: 'deepseek', modelFamily: 'deepseek' } },
  };
  const config = {
    protocol: 2, id: 'cfg-route', bindings: {
      host: { runnerType: 'claude', modelId: 'claude-sonnet-5-5', routeId: 'native' },
      b1: { runnerType: 'claude', modelId: 'claude-sonnet-5-5', routeId: 'route-x' },
    },
    host: { bindingRef: 'host' }, council: { seats: [{ id: 'primary-chair', bindingRef: 'b1' }] },
    finalReview: { bindingRef: 'host' }, routes: [route],
  };
  const discussionModels = { active: () => config, info: () => ({ active: config, inventory: null }) };
  const topics = { getMaintenanceGate: () => ({ mode: 'normal', maintenanceGeneration: 1 }) };
  const svc = createWorkerPreflight({ db, topics, discussionModels });
  const worker = { at: new Date().toISOString(), state: 'idle', preflightProtocol: 1 };
  const previous = process.env.CLAUDE_ROUTES_JSON;
  try {
    process.env.CLAUDE_ROUTES_JSON = JSON.stringify({ routes: [route] });
    const queued = svc.requestRefresh({ mode: 'discussion', stage: 'council', requestedBy: 'test', worker });
    assert.equal(queued.request.status, 'pending');
    assert.deepEqual(queued.request.targetProviders, ['claude']);
    // 权威登记移除仍被非宿主 Claude 席位使用的路由：不能改用其他账户继续探测。
    process.env.CLAUDE_ROUTES_JSON = JSON.stringify({ routes: [] });
    const claim = svc.claim({ bootId: 'boot-route', workerState: 'idle', skipTopicPriority: true });
    assert.equal(claim.job, null);
    const state = JSON.parse(db.getMeta('worker_preflight_refresh'));
    assert.ok(state.history.some((item) => item.status === 'failed' && item.error === 'config_changed'));
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_ROUTES_JSON;
    else process.env.CLAUDE_ROUTES_JSON = previous;
    db.close();
  }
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

test('预检快照受限时保留智谱来源、阻断原因与两个窗口', () => {
  const lines = ['数据来源：智谱官方用量 API（实时，不消耗额度）', '智谱额度达到阻断阈值',
    '5 小时窗口：已用 95%（剩余 5%） ⛔ 未提供重置时间', '周窗口：已用 20%（剩余 80%） ✅ 未提供重置时间'];
  const packed = compactWorkerPreflight({ providers: { Claude: { level: 2, lines } } }, { maxBytes: 320 });
  assert.match(packed.providers.Claude.lines[0], /智谱官方用量 API.*阻断.*95%.*20%/);
});

test('智谱登记漂移时仅拒绝引用该路由的手工刷新', () => {
  const old = process.env.CLAUDE_ROUTES_JSON;
  const cfg = defaultsV2();
  const routes = structuredClone(cfg.routes);
  routes.find(r => r.id === 'route-zhipu-compat').endpoint = 'https://gateway.invalid';
  process.env.CLAUDE_ROUTES_JSON = JSON.stringify({ routes });
  try {
    for (const mode of ['native', 'binding', 'inline', 'seat', 'route-deepseek-compat', 'route-opencode-compat']) {
      const db = openDb(':memory:');
      try {
        const active = structuredClone(cfg);
        if (mode === 'binding') Object.assign(active.bindings[active.host.bindingRef],
          { routeId: 'route-zhipu-compat', modelId: 'glm-5.4' });
        if (mode === 'inline') active.host = { runnerType: 'claude', routeId: 'route-zhipu-compat', modelId: 'glm-5.4' };
        if (mode === 'seat') {
          const seat = active.council.seats[0];
          seat.routeId = 'route-zhipu-compat';
          // 使用登记的模型，防止未映射模型校验掩盖席位端点漂移。
          active.bindings[seat.bindingRef].modelId = 'glm-5.4';
        }
        if (mode.startsWith('route-')) {
          for (const b of Object.values(active.bindings)) {
            if (b.runnerType === 'claude') Object.assign(b, { routeId: mode,
              modelId: mode === 'route-deepseek-compat' ? 'deepseek-v4-pro' : 'glm-5.3' });
          }
        }
        // 直接传冻结配置，避免数据库读取时的旧配置隔离将其替换为默认配置。
        const service = createWorkerPreflight({ db, discussionModels: { active: () => active },
          topics: { getMaintenanceGate: () => ({ mode: 'normal', maintenanceGeneration: 1 }) } });
        const request = () => service.requestRefresh({ worker: onlineWorker(db) });
        if (['binding', 'inline', 'seat'].includes(mode)) assert.throws(request, /讨论配置不可用/);
        else assert.equal(request().request.status, 'pending');
      } finally { db.close(); }
    }
  } finally {
    if (old === undefined) delete process.env.CLAUDE_ROUTES_JSON;
    else process.env.CLAUDE_ROUTES_JSON = old;
  }
});
