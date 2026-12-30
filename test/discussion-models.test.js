import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { openDb } from '../src/db.js';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDiscussionModels,
  loadRegisteredRoutes,
  MODEL_ROWS,
  cleanModelInventory,
  ROLES_V2,
  RUNNER_TYPES,
  checkQuorumDiversity,
  checkModelConfig,
  inferOrigin,
  resolveInterpretationRunners,
  defaultsV2,
  validateCompatibleRoutes,
  verifyCandidate,
} from '../src/services/discussion-models.js';
import { buildApp } from '../src/app.js';
import { discussionModelsBlock } from '../src/views/discussion-models.js';

function fixture() {
  const db = openDb(':memory:');
  const events = [];
  const models = createDiscussionModels(db, { audit: (...args) => events.push(args) });
  const online = (protocol = 1) => db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), modelConfig: { protocol } }));
  return { db, models, events, online };
}
function input(models, overrides = {}) {
  const { active, changeId } = models.info();
  return { revision: changeId, ...Object.fromEntries(active.rows.filter((r) => r.id !== 'primary-chair')
    .flatMap((r) => [[`${r.id}_model`, r.model], [`${r.id}_effort`, r.effort]])), ...overrides };
}
const passed = () => MODEL_ROWS.filter((r) => !r.readonly).map((r) => ({ id: r.id, status: 'passed', method: 'list', reason: 'ok' }));
function activate(models, overrides = {}) {
  const next = models.save(input(models, overrides), 'admin');
  const job = models.claim({ protocol: 1 });
  models.finish({ ...job, inventory: {}, results: passed() });
  return next;
}
function topic(db, pid = 'topic-a') {
  db.run(`INSERT INTO topics(public_id,title,body,email,status,access_hash,created_at,updated_at)
    VALUES(:pid,'标题','正文','user@example.com','queued','hash','2026-10-30','2026-10-30')`, { pid });
  return db.get('SELECT * FROM topics WHERE public_id=:pid', { pid });
}

test('模型默认值与只读角色；旧执行器或过期心跳不能提交新配置', () => {
  const { db, models, online } = fixture();
  try {
    assert.equal(models.active().id, 'default');
    assert.throws(() => models.save(input(models), 'a'), /新版执行器/);
    online();
    assert.throws(() => models.save(input(models, { 'primary-chair_model': 'claude-opus-5-5' }), 'a'), /只读/);
    assert.throws(() => models.save(input(models, { provider: 'other' }), 'a'), /提供方/);
    assert.throws(() => models.save(input(models, { skeptic_model: 'gpt;false' }), 'a'), /模型/);
    assert.throws(() => models.save(input(models, { skeptic_model: 'auto' }), 'a'), /模型/);
    assert.throws(() => models.save(input(models, { skeptic_effort: 'ultra' }), 'a'), /强度/);
    assert.throws(() => models.save(input(models, { 'final-review_model': 'glm-5.4' }), 'a'), /独立终审仅支持来源为 openai:gpt/);
    assert.throws(() => models.save(input(models, { 'final-review_model': 'deepseek-chat' }), 'a'), /独立终审仅支持来源为 openai:gpt/);
    assert.throws(() => models.save(input(models, { skeptic_model: 'glm-5.4' }), 'a'), /未经审核的未知来源/);
    assert.throws(() => models.save(input(models, { advisor_model: 'glm-5.4' }), 'a'), /未经审核的未知来源/);
    db.setMeta('worker_status', JSON.stringify({ at: '2026-01-01', modelConfig: { protocol: 1 } }));
    assert.throws(() => models.save(input(models), 'a'), /新版执行器/);
  } finally { db.close(); }
});

test('保存待校验；失败保持原配置，完整成功才激活且有审计', () => {
  const { db, models, online, events } = fixture();
  try {
    online();
    const config = models.save(input(models, { skeptic_model: 'gpt-6-sol' }), 'admin');
    assert.equal(models.active().id, 'default');
    let job = models.claim({ protocol: 1 });
    assert.equal(models.claim({ protocol: 1 }), null, '租约期间不重复领取');
    models.finish({ ...job, inventory: {}, results: passed().slice(1) });
    assert.equal(models.active().id, 'default');
    assert.equal(models.info().pending.status, 'failed');
    const next = activate(models, { skeptic_model: 'gpt-6-sol' });
    assert.notEqual(config.id, next.id);
    assert.equal(models.active().rows[1].model, 'gpt-6-sol');
    assert.ok(events.some((e) => e[1] === 'settings.discussion-models.activate'));
  } finally { db.close(); }
});

test('并发保存、晚到与过期租约结果均不能覆盖后来的配置', () => {
  const { db, models, online } = fixture();
  try {
    online(); const form = input(models);
    models.save(form, 'a'); const stale = models.claim({ protocol: 1 });
    assert.throws(() => models.save(form, 'b'), /配置已变化/);
    models.save(input(models, { skeptic_model: 'gpt-6-sol' }), 'b');
    assert.throws(() => models.finish({ ...stale, results: passed() }), /已失效/);
    const old = models.claim({ protocol: 1 });
    const state = JSON.parse(db.getMeta('discussion_model_settings'));
    state.pending.lease.until = '2020-01-01'; db.setMeta('discussion_model_settings', JSON.stringify(state));
    const newer = models.claim({ protocol: 1 });
    assert.notEqual(old.token, newer.token);
    assert.throws(() => models.finish({ ...old, results: passed() }), /已失效/);
    models.finish({ ...newer, results: passed() });
    assert.equal(models.active().rows[1].model, 'gpt-6-sol');
  } finally { db.close(); }
});

test('议题冻结配置，续跑不随全局变化；删除后编号复用不串题', () => {
  const { db, models, online } = fixture();
  try {
    online(); const t = topic(db); const frozen = models.snapshot(t, { fresh: true });
    activate(models, { skeptic_model: 'gpt-6-sol' });
    assert.deepEqual(models.snapshot({ ...t, started_at: '2026-10-30' }), frozen);
    const b = topic(db, 'topic-b');
    assert.equal(models.snapshot(b, { fresh: true }).rows[1].model, 'gpt-6-sol');
    db.run('DELETE FROM topics WHERE id=:id', { id: b.id });
    const c = topic(db, 'topic-c');
    assert.equal(c.id, b.id); assert.equal(db.get('SELECT * FROM topic_model_configs WHERE topic_id=:id', { id: c.id }), undefined);
    assert.equal(models.snapshot(c, { fresh: true }).id, models.active().id);
  } finally { db.close(); }
});

test('旧议题缺少快照时要求恢复；恢复后不能再替换', () => {
  const { db, models } = fixture();
  try {
    const t = { ...topic(db), status: 'discussing', started_at: '2026-10-29', workdir: 'debates/001' };
    assert.equal(models.snapshot(t), null);
    const old = structuredClone(models.active()); old.id = 'legacy-evidence'; old.rows[1].model = 'gpt-6-sol';
    assert.deepEqual(models.recover(t, old), old);
    old.rows[1].model = 'gpt-6.1-sol';
    assert.throws(() => models.recover(t, old), /不同/);
  } finally { db.close(); }
});

test('元数据只保存白名单字段，目录限制大小，刷新不改变有效配置', () => {
  const { db, models } = fixture();
  try {
    const cleaned = cleanModelInventory({ secret: 'TOKEN', providers: {
      codex: { account: '<script>x</script>', token: 'TOKEN', status: 'ok',
        models: [{ id: 'gpt-6-sol', name: 'name', apiKey: 'TOKEN', efforts: ['high', 'ultra'] }, { id: 'bad;cmd' }] },
      opencode: { status: 'ok', defaultModel: 'opencode-go/deepseek-v4.1-flash', defaultEffort: 'max',
        models: [{ id: 'opencode-go/beam-contributor' }, { id: 'opencode-go/deepseek-v4.1-flash' }] },
    } });
    assert.ok(!JSON.stringify(cleaned).includes('TOKEN'));
    assert.deepEqual(cleaned.providers.codex.models[0].efforts, ['high']);
    assert.equal(cleaned.providers.codex.models.length, 1);
    assert.equal(cleaned.providers.opencode.defaultModel, 'opencode-go/deepseek-v4.1-flash');
    assert.equal(cleaned.providers.opencode.defaultEffort, 'max');
    assert.equal(cleanModelInventory({ providers: { opencode: { status: 'ok', defaultModel: 'bad;cmd', defaultEffort: 'ultra' } } })
      .providers.opencode.defaultModel, '');
    assert.equal(cleanModelInventory({ providers: { opencode: { status: 'ok', defaultEffort: 'ultra' } } }).providers.opencode.defaultEffort, null);
    models.refresh('a'); const job = models.claim({ protocol: 1 });
    models.finish({ ...job, inventory: { providers: { codex: { account: 'admin@example.com', plan: 'plus', status: 'ok' } } } });
    assert.equal(models.info().inventory.providers.codex.plan, 'plus');
    assert.equal(models.active().id, 'default');
  } finally { db.close(); }
});

test('设置页面只读展示与 GCP 入口，路由受登录/CSRF/内部令牌保护', async () => {
  const db = openDb(':memory:');
  const app = buildApp({ db, config: { adminUser: 'admin', adminPassword: 'password-for-test', sessionSecret: 'secret', secureCookies: false,
    dbPath: ':memory:', workerToken: 'model-worker-token', publicUrl: 'https://reports.test' } });
  await app.ready();
  try {
    assert.equal((await app.inject({ method: 'POST', url: '/admin/settings/discussion-models', payload: {} })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/internal/worker/model-config/claim', payload: { protocol: 1 } })).statusCode, 401);
    const login = await app.inject({ method: 'POST', url: '/admin/login', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'username=admin&password=password-for-test' });
    const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
    const page = await app.inject({ url: '/admin/settings', cookies });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /主主持.*只读/); assert.match(page.body, /宿主会话（只读）/);
    assert.match(page.body, /console\.cloud\.google\.com\/billing/); assert.match(page.body, /赠金余额暂不支持自动查询/);
    assert.equal((await app.inject({ method: 'POST', url: '/admin/settings/discussion-models', cookies, payload: {} })).statusCode, 403);
    const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)[1];
    await app.inject({ method: 'POST', url: '/internal/worker/heartbeat', headers: { authorization: 'Bearer model-worker-token' }, payload: { modelConfig: { protocol: 1 } } });
    const models = createDiscussionModels(db, { audit: () => {} });
    const save = await app.inject({ method: 'POST', url: '/admin/settings/discussion-models', cookies, payload: { _csrf: csrf, ...input(models) } });
    assert.equal(save.statusCode, 303, save.body);
    const job = (await app.inject({ method: 'POST', url: '/internal/worker/model-config/claim', headers: { authorization: 'Bearer model-worker-token' }, payload: { protocol: 1 } })).json().job;
    assert.ok(job?.token);
    const finished = await app.inject({ method: 'POST', url: '/internal/worker/model-config/result',
      headers: { authorization: 'Bearer model-worker-token' }, payload: { ...job, results: passed(),
        inventory: { providers: { codex: { status: 'ok', account: '<script>account-marker</script>', plan: 'plus',
          models: [{ id: 'gpt-6.1-sol', name: 'Public Friendly Model', efforts: ['high'] }] } } } } });
    assert.equal(finished.statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: { authorization: 'Bearer model-worker-token' } })).statusCode, 409);
    const updated = await app.inject({ url: '/admin/settings', cookies });
    assert.ok(updated.body.includes('&lt;script&gt;account-marker&lt;/script&gt;'));
    assert.ok(!updated.body.includes('<script>account-marker'));
    const publicPage = await app.inject({ url: '/about' });
    assert.ok(!publicPage.body.includes('account-marker'));
    assert.ok(publicPage.body.includes('Public Friendly Model'));
  } finally { await app.close(); db.close(); }
});

test('/about 路由读取生效 v2 绑定为宿主与独立终审补充目录显示名', async () => {
  const { db, models } = fixture();
  const app = buildApp({ db, config: { adminUser: 'admin', adminPassword: 'password-for-test', sessionSecret: 'secret', secureCookies: false,
    dbPath: ':memory:', workerToken: 'model-worker-token', publicUrl: 'https://reports.test' } });
  await app.ready();
  try {
    db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), modelConfig: { protocol: 2 } }));
    models.save({
      protocol: 2, revision: models.info().changeId,
      host_runner: 'claude', host_model: 'claude-sonnet-5-5', host_effort: 'high',
      'primary-chair_runner': 'claude', 'primary-chair_model': 'claude-sonnet-5-5', 'primary-chair_effort': 'high',
      skeptic_runner: 'codex', skeptic_model: 'gpt-6.1-sol', skeptic_effort: 'high',
      advisor_runner: 'agy', advisor_model: 'gemini-3.8-flash-high', advisor_effort: 'high',
      verifier_runner: 'opencode', verifier_model: 'opencode-go/deepseek-v4.1-flash', verifier_effort: '',
      'secondary-chair_runner': 'codex', 'secondary-chair_model': 'gpt-6-sol', 'secondary-chair_effort': 'medium',
      'final-review_runner': 'codex', 'final-review_model': 'gpt-6.1-sol', 'final-review_effort': 'high',
    }, 'admin');
    const job = models.claim({ protocol: 2 });
    models.finish({ ...job, results: ROLES_V2.map((r) => ({ id: r.id, status: 'passed', method: 'list', reason: 'ok' })), inventory: { providers: {
      claude: { status: 'ok', models: [{ id: 'claude-sonnet-5-5', name: 'Host Catalog Model', efforts: ['high'] }] },
      codex: { status: 'ok', models: [{ id: 'gpt-6.1-sol', name: 'Final Catalog Model', efforts: ['high'] }] },
      opencode: { status: 'ok', models: [{ id: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek Catalog Model', efforts: [] }] },
    } } });
    const res = await app.inject('/about');
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.includes('Host Catalog Model'));
    assert.ok(res.body.includes('Final Catalog Model'));
    assert.ok(res.body.includes('DeepSeek Catalog Model'));
    assert.match(res.body, /OpenCode/);
    assert.match(res.body, /普通票·必需交付/);
    assert.ok(!res.body.includes('推理强度：\n'));
    assert.ok(!res.body.includes('推理强度：<'));
  } finally { await app.close(); db.close(); }
});

test('账号明确变化后须重验；查询缺失不冒称账号变化', () => {
  const { db, models, online } = fixture();
  try {
    online(); models.save(input(models), 'admin');
    const job = models.claim({ protocol: 1 });
    const inventory = { providers: { codex: { status: 'ok', auth: 'chatgpt', account: 'one@example.com', plan: 'plus' } } };
    models.finish({ ...job, results: passed(), inventory });
    models.refresh('a'); models.finish({ ...models.claim({ protocol: 1 }), inventory: {} });
    assert.ok(!models.info().needsRevalidation);
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 1 }), inventory: { providers: { codex: { ...inventory.providers.codex, account: 'two@example.com' } } } });
    assert.equal(models.info().needsRevalidation, true);
    models.refresh('a'); models.finish({ ...models.claim({ protocol: 1 }), failed: true, inventory: {} });
    assert.equal(models.info().needsRevalidation, true, 'v1 失败刷新同样必须保留已捕获的账号变化');
    models.refresh('a'); models.finish({ ...models.claim({ protocol: 1 }), inventory: { providers: { codex: { status: 'ok' } } } });
    assert.equal(models.info().needsRevalidation, true, 'v1 状态正常但缺少账号字段时必须保留已捕获的变化');
    models.refresh('a'); models.finish({ ...models.claim({ protocol: 1 }), inventory: { providers: { codex: { status: 'unauthenticated', auth: 'none' } } } });
    assert.equal(models.info().needsRevalidation, true, 'v1 未认证且账号字段为空时必须保留已捕获的变化');
    models.save(input(models), 'admin');
    models.finish({ ...models.claim({ protocol: 1 }), results: passed(), inventory });
    assert.equal(models.info().needsRevalidation, false);
  } finally { db.close(); }
});

test('恢复默认会创建新版本并再次校验，主主持不变', () => {
  const { db, models, online } = fixture();
  try {
    online(); const previous = activate(models, { skeptic_model: 'gpt-6-sol' });
    const reset = models.save({ revision: previous.id }, 'admin', { reset: true });
    assert.notEqual(reset.id, previous.id);
    assert.equal(models.active().rows[1].model, 'gpt-6-sol');
    models.finish({ ...models.claim({ protocol: 1 }), results: passed(), inventory: {} });
    assert.equal(models.active().rows[1].model, 'gpt-6.1-sol');
    assert.deepEqual(models.active().rows[0], reset.rows[0]);
  } finally { db.close(); }
});

test('Protocol v2 主主持可独立配置，不误报部署默认主主持变化', () => {
  const { db, models } = fixture();
  try {
    const active = defaultsV2();
    active.id = active.configId = 'v2-custom-primary';
    active.bindings['binding-primary-chair'].modelId = 'claude-opus-5-5';
    active.bindings['binding-primary-chair'].effort = 'max';
    db.setMeta('discussion_execution_settings_v2', JSON.stringify({
      changeId: active.id, active, pending: null, inventory: null, refresh: null,
    }));
    const info = models.info();
    assert.equal(info.active.bindings['binding-primary-chair'].modelId, 'claude-opus-5-5');
    assert.equal(info.primaryDefaultChanged, false);
    assert.doesNotMatch(String(discussionModelsBlock(info, 'csrf')), /部署默认主主持已变化/);
  } finally { db.close(); }
});

test('协议 v1 的只读主主持仍按部署默认值检测变化', () => {
  const { db, models, online } = fixture();
  const deployed = { ...MODEL_ROWS[0] };
  try {
    online(); const before = activate(models); const t = topic(db);
    models.snapshot(t, { fresh: true });
    models.save(input(models), 'admin');
    MODEL_ROWS[0].model = 'claude-sonnet-future'; MODEL_ROWS[0].effort = 'medium';
    assert.equal(models.active().rows[0].model, before.rows[0].model);
    assert.equal(models.info().primaryDefaultChanged, true);
    assert.match(String(discussionModelsBlock(models.info(), 'csrf')), /部署默认主主持已变化/);
    assert.equal(models.info().pending.config.rows[0].model, before.rows[0].model);
    assert.deepEqual(models.snapshot(t).rows[0], before.rows[0]);
    assert.throws(() => models.save(input(models, { 'primary-chair_model': 'claude-opus-5-5' }), 'admin'), /只读/);
    const updated = activate(models);
    assert.equal(updated.rows[0].model, 'claude-sonnet-future');
    assert.equal(models.info().primaryDefaultChanged, false);
    assert.equal(models.snapshot(topic(db, 'topic-next'), { fresh: true }).rows[0].effort, 'medium');
    assert.deepEqual(models.snapshot(t).rows[0], before.rows[0]);
  } finally { Object.assign(MODEL_ROWS[0], deployed); db.close(); }
});

test('全部或部分采集失败保留带时间的过期信息，旧目录不能让失败候选生效', () => {
  const { db, models, online } = fixture();
  try {
    const inventory = { providers: {
      codex: { status: 'ok', account: 'known@example.com', plan: 'plus', models: [{ id: 'gpt-6-sol', efforts: ['medium'] }] },
      claude: { status: 'ok', account: 'claude@example.com', models: [] },
    } };
    models.refresh('a'); models.finish({ ...models.claim({ protocol: 1 }), inventory });
    const collectedAt = models.info().inventory.providers.codex.at;
    online(); const active = activate(models);
    models.save(input(models), 'a');
    models.finish({ ...models.claim({ protocol: 1 }), failed: true, results: passed(), inventory });
    assert.equal(models.active().id, active.id);
    assert.ok(models.info().pending.results.every((r) => r.status === 'unknown'));
    let saved = models.info().inventory.providers;
    assert.equal(saved.codex.account, 'known@example.com');
    assert.equal(saved.codex.stale, true); assert.equal(saved.codex.at, collectedAt);
    assert.equal(saved.codex.models[0].id, 'gpt-6-sol');
    models.refresh('a'); models.finish({ ...models.claim({ protocol: 1 }), inventory: { providers: {
      claude: { status: 'ok', account: 'current@example.com' }, codex: { status: 'unknown', models: [] },
    } } });
    saved = models.info().inventory.providers;
    assert.equal(saved.claude.account, 'current@example.com'); assert.equal(saved.claude.stale, false);
    assert.equal(saved.codex.account, 'known@example.com'); assert.equal(saved.codex.stale, true);
    assert.equal(models.info().needsRevalidation, false, '未知响应不冒称账号变化');
    const block = String(discussionModelsBlock(models.info(), 'csrf'));
    assert.match(block, /过期参考信息/);
    assert.match(block, /option value="gpt-6-sol" data-efforts=""/);
    for (let i = 0; i < 2; i++) {
      models.refresh('a'); models.finish({ ...models.claim({ protocol: 1 }), inventory: { providers: { agy: { status: 'unknown' } } } });
      assert.equal(models.info().inventory.providers.agy.at, null, '从未采集成功时不伪造成功时间');
    }
  } finally { db.close(); }
});

test('站点模型默认值与随部署安装的职责清单保持一致（文案差异仅提示）', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const packed = JSON.parse(readFileSync(new URL('../discuss/council-seats.default.json', import.meta.url), 'utf8'));
  assert.deepEqual(packed.seats.map(({id, provider, model, effort}) => ({id, provider, model, effort})),
    MODEL_ROWS.slice(0, 5).map(({id, provider, model, effort}) => ({id, provider, model, effort})));
  if (process.env.DISCUSSION_GROUP_DIR) {
    const installed = JSON.parse(readFileSync(join(process.env.DISCUSSION_GROUP_DIR, '.claude/council-seats.json'), 'utf8'));
    if (!isDeepStrictEqual(packed, installed)) {
      console.warn('[提示] AI-SOTA 默认席位清单与随部署安装的讨论组清单不一致；不阻断部署，生产议题使用执行器冻结快照，独立手工入口以讨论组清单为准。');
    }
  }
});

test('v19 升级到 v20 保留旧议题并要求从归档恢复其模型快照', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { undoV20 } = await import('./helpers/undo-migrations.js');
  const dir = mkdtempSync(join(tmpdir(), 'model-config-migration-'));
  let db = openDb(join(dir, 'site.sqlite'));
  try {
    const t = topic(db);
    db.run("UPDATE topics SET status='discussing',started_at='2026-10-29',workdir='debates/old' WHERE id=:id", {id:t.id});
    undoV20(db); db.setMeta('schema_version', '19'); db.close();
    db = openDb(join(dir, 'site.sqlite'));
    assert.equal(db.getMeta('schema_version'), '33');
    const old = db.get('SELECT * FROM topics WHERE id=:id', { id:t.id });
    assert.equal(old.public_id, t.public_id); assert.equal(old.status, 'discussing');
    const models = createDiscussionModels(db, { audit: () => {} });
    assert.equal(models.snapshot(old), null);
  } finally { db.close(); rmSync(dir, { recursive:true, force:true }); }
});

test('模型设置按钮同排，刷新排队时提示重新载入；未采集与 Antigravity 账号字段如实说明', () => {
  const { db, models } = fixture();
  try {
    let block = String(discussionModelsBlock(models.info(), 'csrf'));
    // 三个操作同在一个表单的按钮行里；恢复默认与刷新改用 formaction，并跳过字段校验。
    assert.match(block, /<div class="form-actions model-actions">\s*<button class="btn primary" type="submit"[^>]*>保存并校验/);
    assert.match(block, /formaction="\/admin\/settings\/discussion-models\/reset" formnovalidate/);
    assert.match(block, /formaction="\/admin\/settings\/discussion-models\/refresh" formnovalidate\s*>刷新目录与账号信息/);
    assert.doesNotMatch(block, /更新显示/);
    assert.match(block, /尚未采集：点击「刷新目录与账号信息」/);
    assert.doesNotMatch(block, /<dl>/, '尚未采集时不逐家列出“未获取”');
    models.refresh('a');
    block = String(discussionModelsBlock(models.info(), 'csrf'));
    assert.match(block, /disabled\s*>已请求刷新/);
    assert.match(block, /<a href="\/admin\/settings#discussion-models">重新载入本页<\/a>/);
    models.finish({ ...models.claim({ protocol: 1 }), inventory: { providers: {
      claude: { status: 'ok', account: 'a@example.com' }, agy: { status: 'ok', models: [] },
    } } });
    block = String(discussionModelsBlock(models.info(), 'csrf'));
    assert.match(block, /<dt>Antigravity<\/dt><dd>账号：CLI 不提供；认证：CLI 未报告认证方式；套餐\/计费：CLI 不提供/);
    assert.doesNotMatch(block, /未启用 Cloud ADC/, '认证方式为空不能推断未启用 Cloud ADC');
    assert.match(block, /<dt>Claude<\/dt><dd>账号：a@example.com；认证：未知；套餐\/计费：未获取/);
    assert.doesNotMatch(block, /重新载入本页/);
  } finally { db.close(); }
});

test('兼容路由下的 Claude 账号区块显示路由信息，不再显示 none/未获取', () => {
  const binding = (routeId) => ({ runnerType: 'claude', modelId: 'deepseek-v4.1-flash', effort: 'high', routeId, routeRevision: '2' });
  const active = (hostRoute, verifierRoute) => ({
    protocol: 2, configId: 'v2-compat',
    host: { bindingRef: 'binding-host' },
    council: { seats: [{ id: 'verifier', bindingRef: 'binding-verifier' }] },
    bindings: { 'binding-host': binding(hostRoute), 'binding-verifier': binding(verifierRoute) },
  });
  const state = (config) => ({
    active: config,
    registeredRoutes: [{ id: 'route-opencode-compat', name: 'OpenCode Go' }],
    inventory: { at: '2026-11-16T00:00:00Z', providers: { claude: { status: 'unauthenticated', auth: 'none', models: [] } } },
    capable: true,
  });

  // 有效配置要求所有 Claude 执行器席位使用同一路由（checkModelConfigV2），不存在混合显示。
  const allCompat = String(discussionModelsBlock(state(active('route-opencode-compat', 'route-opencode-compat')), 'csrf'));
  assert.match(allCompat, /账号：不适用（兼容路由）/);
  assert.match(allCompat, /认证：兼容路由凭据/);
  assert.match(allCompat, /套餐\/计费：由路由提供方计费，后台不采集/);
  assert.match(allCompat, /生效路由：route-opencode-compat（2 个角色）/);
  assert.doesNotMatch(allCompat, /认证：none/);

  const pending = String(discussionModelsBlock({
    ...state(active('native', 'native')),
    pending: { status: 'pending', config: active('route-opencode-compat', 'route-opencode-compat') },
  }, 'csrf'));
  assert.match(pending, /待校验配置路由：route-opencode-compat（2 个角色）（尚未生效；实际生效版本见上方）/);
  assert.doesNotMatch(pending, /生效路由：route-opencode-compat/);

  const passedPending = String(discussionModelsBlock({
    ...state(active('route-opencode-compat', 'route-opencode-compat')),
    pending: { status: 'passed', config: active('route-opencode-compat', 'route-opencode-compat') },
  }, 'csrf'));
  assert.match(passedPending, /生效路由：route-opencode-compat（2 个角色）/);
  assert.doesNotMatch(passedPending, /待校验配置路由/);

  const native = String(discussionModelsBlock(state(active('native', 'native')), 'csrf'));
  assert.match(native, /<dt>Claude Code<\/dt><dd>账号：未获取；认证：none；套餐\/计费：未获取/);
});

test('恢复默认与整张表单一起提交时忽略表单中的模型值', () => {
  const { db, models, online } = fixture();
  try {
    online();
    activate(models, { skeptic_model: 'gpt-6-sol', skeptic_effort: 'medium' });
    // 按钮在同一表单内，提交时带上当前填写（甚至不合规）的模型值；恢复默认不得采用它们。
    const config = models.save(input(models, { skeptic_model: 'not valid!', advisor_effort: 'bogus' }), 'admin', { reset: true });
    assert.deepEqual(config.rows, MODEL_ROWS.map(({ id, provider, model, effort }) => ({ id, provider, model, effort })));
  } finally { db.close(); }
});

test('Antigravity 首次查询失败或认证方式未知时不断言 Cloud ADC 未启用', () => {
  const { db, models } = fixture();
  try {
    // 首次采集即失败：认证为空、标为过期且没有成功时间
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 1 }), inventory: { providers: { agy: { status: 'unknown', models: [] } } } });
    const saved = models.info().inventory.providers.agy;
    assert.equal(saved.auth, ''); assert.equal(saved.stale, true); assert.equal(saved.at, null);
    let block = String(discussionModelsBlock(models.info(), 'csrf'));
    assert.match(block, /<dt>Antigravity<\/dt><dd>账号：CLI 不提供；认证：CLI 未报告认证方式；/);
    assert.match(block, /最近成功采集：无记录/);
    assert.doesNotMatch(block, /未启用 Cloud ADC/);
    // 采集器明确报告 Cloud ADC 时才显示认证方式、计费方式与项目
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 1 }), inventory: { providers: { agy: {
      status: 'ok', auth: 'Google Cloud ADC', plan: 'API 用量计费', project: 'demo-project', models: [],
    } } } });
    block = String(discussionModelsBlock(models.info(), 'csrf'));
    assert.match(block, /认证：Google Cloud ADC；套餐\/计费：API 用量计费；Cloud 项目：demo-project/);
  } finally { db.close(); }
});

test('v2 协议支持 7 角色独立配置与 OpenCode runner 支持', () => {
  const { db, models } = fixture();
  try {
    // 模拟 protocol 2 执行器在线
    db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), modelConfig: { protocol: 2 } }));
    const form = {
      protocol: 2,
      revision: models.info().changeId,
      host_runner: 'claude',
      host_model: 'claude-sonnet-5-5',
      host_effort: 'high',
      'primary-chair_runner': 'claude',
      'primary-chair_model': 'claude-sonnet-5-5',
      'primary-chair_effort': 'high',
      skeptic_runner: 'codex',
      skeptic_model: 'gpt-6.1-sol',
      skeptic_effort: 'high',
      advisor_runner: 'opencode',
      advisor_model: 'gemini-2.5-pro',
      advisor_effort: 'medium',
      advisor_upstream: 'google',
      verifier_runner: 'claude',
      verifier_model: 'claude-opus-5-5',
      verifier_effort: 'high',
      'secondary-chair_runner': 'codex',
      'secondary-chair_model': 'gpt-6-sol',
      'secondary-chair_effort': 'medium',
      'final-review_runner': 'codex',
      'final-review_model': 'gpt-6.1-sol',
      'final-review_effort': 'high',
    };

    const saved = models.save(form, 'admin');
    assert.equal(saved.protocol, 2);
    assert.ok(saved.bindings['binding-advisor']);
    assert.equal(saved.bindings['binding-advisor'].runnerType, 'opencode');
    assert.equal(saved.bindings['binding-advisor'].upstreamProviderId, 'google');
    assert.equal(saved.bindings['binding-advisor'].originVendor, 'google');
    assert.equal(saved.bindings['binding-advisor'].modelFamily, 'gemini');

    const job = models.claim({ protocol: 2 });
    assert.ok(job);
    assert.equal(job.config.protocol, 2);

    const v2Passed = ROLES_V2.map((r) => ({ id: r.id, status: 'passed', method: 'list', reason: 'ok' }));
    models.finish({ ...job, inventory: {}, results: v2Passed });

    const active = models.active();
    assert.equal(active.protocol, 2);
    assert.equal(active.bindings['binding-advisor'].modelId, 'gemini-2.5-pro');
    assert.equal(active.bindings['binding-host'].runnerType, 'claude');
    assert.equal(active.bindings['binding-final-review'].runnerType, 'codex');
  } finally { db.close(); }
});

test('账号变化只比较当前配置实际使用的提供方', () => {
  const { db, models } = fixture();
  try {
    db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), modelConfig: { protocol: 2 } }));
    const form = (over = {}) => ({
      protocol: 2, revision: models.info().changeId,
      host_runner: 'claude', host_model: 'claude-sonnet-5-5', host_effort: 'high',
      'primary-chair_runner': 'claude', 'primary-chair_model': 'claude-sonnet-5-5', 'primary-chair_effort': 'high',
      skeptic_runner: 'codex', skeptic_model: 'gpt-6.1-sol', skeptic_effort: 'high',
      advisor_runner: 'agy', advisor_model: 'gemini-4-neon-medium', advisor_effort: 'medium',
      verifier_runner: 'claude', verifier_model: 'claude-opus-5-5', verifier_effort: 'high',
      'secondary-chair_runner': 'codex', 'secondary-chair_model': 'gpt-6-sol', 'secondary-chair_effort': 'medium',
      'final-review_runner': 'codex', 'final-review_model': 'gpt-6.1-sol', 'final-review_effort': 'high',
      ...over,
    });
    const v2Passed = ROLES_V2.map((r) => ({ id: r.id, status: 'passed', method: 'list', reason: 'ok' }));
    const baseInventory = { providers: {
      claude: { status: 'ok', account: 'claude@example.com', auth: 'oauth', plan: 'max' },
      codex: { status: 'ok', account: 'codex@example.com', auth: 'chatgpt', plan: 'plus' },
      agy: { status: 'ok', account: '', auth: '', plan: '' },
    } };
    const opencode = (account) => ({ status: 'ok', account, auth: 'API Key（已保存）', plan: 'OpenCode Go 订阅（等级未提供）' });
    const activate = (cfg, inventory = baseInventory) => {
      models.save(cfg, 'admin');
      models.finish({ ...models.claim({ protocol: 2 }), inventory, results: v2Passed });
    };

    // 当前配置不使用 OpenCode：新增 GLM 订阅只改变未使用提供方的账号上下文，不应阻断领取
    activate(form());
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 2 }), inventory: { providers: {
      ...baseInventory.providers, opencode: opencode('OpenCode Go、Zhipu AI Coding Plan'),
    } } });
    assert.equal(models.info().needsRevalidation, false, '未使用提供方的账号变化不应触发重验');

    // 历史遗留的误置位：实际使用的提供方未变化时，刷新应自动清除
    const raw = JSON.parse(db.getMeta('discussion_execution_settings_v2'));
    raw.needsRevalidation = true;
    db.setMeta('discussion_execution_settings_v2', JSON.stringify(raw));
    assert.equal(models.info().needsRevalidation, false, '读取时按当前使用方重算，历史遗留标记不应继续阻断');
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 2 }), inventory: baseInventory });
    assert.equal(models.info().needsRevalidation, false, '当前使用方未变化时应清除遗留的重验标记');

    // 实际使用的提供方变化仍须重验
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 2 }), inventory: { providers: {
      ...baseInventory.providers, opencode: opencode('OpenCode Go、Zhipu AI Coding Plan'),
      claude: { ...baseInventory.providers.claude, account: 'other@example.com' },
    } } });
    assert.equal(models.info().needsRevalidation, true);

    // 已捕获的真实账号变化不能被失败或局部异常的刷新清除
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 2 }), failed: true, inventory: {} });
    assert.equal(models.info().needsRevalidation, true, '整体失败的刷新必须保留已捕获的账号变化');
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 2 }), inventory: { providers: { claude: { status: 'error' } } } });
    assert.equal(models.info().needsRevalidation, true, '提供方异常且无账号数据时必须保留已捕获的变化');
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 2 }), inventory: { providers: { claude: { status: 'ok' } } } });
    assert.equal(models.info().needsRevalidation, true, '状态正常但缺少账号字段时必须保留已捕获的变化');
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 2 }), inventory: { providers: { claude: { status: 'unauthenticated', auth: 'none' } } } });
    assert.equal(models.info().needsRevalidation, true, '未认证且账号字段为空时必须保留已捕获的变化');

    activate(form());
    assert.equal(models.info().needsRevalidation, false);

    // 配置实际使用 OpenCode 后，GLM 账号变化必须重验
    activate(form({ verifier_runner: 'opencode', verifier_model: 'zhipuai-coding-plan/glm-5.4', verifier_effort: '' }),
      { providers: { ...baseInventory.providers, opencode: opencode('OpenCode Go') } });
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 2 }), inventory: { providers: {
      ...baseInventory.providers, opencode: opencode('OpenCode Go'),
    } } });
    assert.equal(models.info().needsRevalidation, false);
    models.refresh('a');
    models.finish({ ...models.claim({ protocol: 2 }), inventory: { providers: {
      ...baseInventory.providers, opencode: opencode('OpenCode Go、Zhipu AI Coding Plan'),
    } } });
    assert.equal(models.info().needsRevalidation, true);
  } finally { db.close(); }
});

test('OpenCode Go 保存、校验领取和议题冻结使用完整模型 ID 及真实来源', () => {
  const { db, models, online } = fixture();
  try {
    online(2);
    const form = input(models, {
      verifier_runner: 'opencode',
      verifier_model: 'opencode-go/glm-5.3',
      verifier_effort: 'high',
      'secondary-chair_runner': 'opencode',
      'secondary-chair_model': 'deepseek-v4.1-flash',
      'secondary-chair_upstream': 'opencode-go',
      'secondary-chair_effort': 'high',
    });
    assert.throws(() => models.save({ ...form, verifier_upstream: 'opencode' }, 'admin'), /命名空间.*冲突/);
    assert.throws(() => models.save({ ...form, verifier_model: 'unregistered-gateway/glm-5.3' }, 'admin'), /未知来源/);
    assert.throws(() => models.save({ ...form, verifier_model: 'opencode-go/gpt-6-luna' }, 'admin'), /厂商及模型家族必须互斥/);

    const saved = models.save(form, 'admin');
    const job = models.claim({ protocol: 2 });
    models.finish({ ...job, inventory: {}, results: ROLES_V2.map((r) => (
      { id: r.id, status: 'passed', method: 'probe', reason: 'ok' }
    )) });
    const t = topic(db);
    const frozen = models.snapshot(t, { fresh: true });
    for (const config of [saved, job.config, models.active(), frozen, models.snapshot(t)]) {
      for (const [role, modelId, origin, policy] of [
        ['verifier', 'opencode-go/glm-5.3', 'zhipu:glm', 'ordinary_required'],
        ['secondary-chair', 'opencode-go/deepseek-v4.1-flash', 'deepseek:deepseek', 'non_voting'],
      ]) {
        const seat = config.council.seats.find((s) => s.id === role);
        const binding = config.bindings[seat.bindingRef];
        assert.equal(binding.runnerType, 'opencode');
        assert.equal(binding.modelId, modelId);
        assert.equal(binding.canonicalOriginKey, origin);
        assert.equal(seat.canonicalOriginKey, origin);
        assert.equal(seat.votingPolicy, policy);
      }
    }
  } finally { db.close(); }
});

test('GLM Coding Plan 提供方保存为完整模型 ID，来源记为 zhipu:glm，核验席降为 ordinary_required', () => {
  const { db, models, online } = fixture();
  try {
    online(2);
    const form = input(models, {
      verifier_runner: 'opencode',
      verifier_model: 'glm-5.4',
      verifier_upstream: 'zhipuai-coding-plan',
      verifier_effort: 'null',
      'secondary-chair_runner': 'opencode',
      'secondary-chair_model': 'zhipuai-coding-plan/glm-5.3-flash',
      'secondary-chair_upstream': 'zhipuai-coding-plan',
      'secondary-chair_effort': 'high',
    });
    // 提供方未登记、机型不属于该厂商或命名空间冲突：一律拒绝，不得凭模型名称收编
    assert.throws(() => models.save({ ...form, verifier_upstream: 'zhipuai' }, 'admin'), /未知来源/);
    assert.throws(() => models.save({ ...form, verifier_model: 'kimi-k3.1-pro' }, 'admin'), /未知来源/);
    assert.throws(() => models.save({ ...form, verifier_model: 'zhipuai/glm-5.4' }, 'admin'), /命名空间.*冲突/);

    // 分栏填写的短模型 ID 与上游同样保存为目录中的完整 ID，供校验、冻结和派发共用
    const saved = models.save(form, 'admin');
    const job = models.claim({ protocol: 2 });
    models.finish({ ...job, inventory: {}, results: ROLES_V2.map((r) => (
      { id: r.id, status: 'passed', method: 'probe', reason: 'ok' }
    )) });
    const t = topic(db);
    const frozen = models.snapshot(t, { fresh: true });
    for (const config of [saved, job.config, models.active(), frozen, models.snapshot(t)]) {
      for (const [role, modelId, effort, policy] of [
        ['verifier', 'zhipuai-coding-plan/glm-5.4', null, 'ordinary_required'],
        ['secondary-chair', 'zhipuai-coding-plan/glm-5.3-flash', 'high', 'non_voting'],
      ]) {
        const seat = config.council.seats.find((s) => s.id === role);
        const binding = config.bindings[seat.bindingRef];
        assert.equal(binding.runnerType, 'opencode');
        assert.equal(binding.modelId, modelId);
        assert.equal(binding.upstreamProviderId, 'zhipuai-coding-plan');
        assert.equal(binding.effort, effort);
        assert.equal(binding.canonicalOriginKey, 'zhipu:glm');
        assert.equal(seat.canonicalOriginKey, 'zhipu:glm');
        assert.equal(seat.votingPolicy, policy);
      }
    }
  } finally { db.close(); }
});

test('OpenCode 同时登录多个提供方：同一配置混用 OpenCode Go 与 GLM Coding Plan 席位，各自保留完整模型 ID 与真实来源', () => {
  const { db, models, online } = fixture();
  try {
    online(2);
    const form = input(models, {
      verifier_runner: 'opencode',
      verifier_model: 'kimi-k3.1-pro',
      verifier_upstream: 'opencode-go',
      verifier_effort: 'high',
      advisor_runner: 'opencode',
      advisor_model: 'glm-5.4',
      advisor_upstream: 'zhipuai-coding-plan',
      advisor_effort: 'null',
      'secondary-chair_runner': 'opencode',
      'secondary-chair_model': 'opencode-go/glm-5.3-flash',
      'secondary-chair_effort': 'high',
    });
    const saved = models.save(form, 'admin');
    const job = models.claim({ protocol: 2 });
    models.finish({ ...job, inventory: {}, results: ROLES_V2.map((r) => (
      { id: r.id, status: 'passed', method: 'probe', reason: 'ok' }
    )) });
    const t = topic(db);
    const frozen = models.snapshot(t, { fresh: true });
    for (const config of [saved, job.config, models.active(), frozen, models.snapshot(t)]) {
      // 分栏填写短模型 ID 与上游的席位保存上游字段；只填完整 ID 的席位上游留在命名空间里
      for (const [role, modelId, upstream, origin, policy] of [
        ['verifier', 'opencode-go/kimi-k3.1-pro', 'opencode-go', 'moonshot:kimi', 'ordinary_required'],
        ['advisor', 'zhipuai-coding-plan/glm-5.4', 'zhipuai-coding-plan', 'zhipu:glm', 'ordinary_optional'],
        ['secondary-chair', 'opencode-go/glm-5.3-flash', null, 'zhipu:glm', 'non_voting'],
      ]) {
        const seat = config.council.seats.find((s) => s.id === role);
        const binding = config.bindings[seat.bindingRef];
        assert.equal(binding.runnerType, 'opencode');
        assert.equal(binding.modelId, modelId);
        assert.equal(binding.upstreamProviderId, upstream);
        assert.equal(binding.canonicalOriginKey, origin);
        assert.equal(seat.canonicalOriginKey, origin);
        assert.equal(seat.votingPolicy, policy);
      }
    }
  } finally { db.close(); }
});

test('v2 双重异构守卫：强行拦截同厂商/同家族/未知来源反例', () => {
  // 正例
  const validCfg = defaultsV2();
  const div = checkQuorumDiversity(validCfg);
  assert.ok(div.ok);
  assert.ok(div.vendors.length >= 2);
  assert.ok(div.families.length >= 2);

  // 反例 1：质疑席与核验席均为 codex（OpenAI / gpt）
  const badCfg1 = defaultsV2();
  const skepticRef = badCfg1.council.seats.find((s) => s.id === 'skeptic').bindingRef;
  const verifierRef = badCfg1.council.seats.find((s) => s.id === 'verifier').bindingRef;
  badCfg1.bindings[verifierRef] = {
    ...badCfg1.bindings[skepticRef],
    runnerType: 'codex',
    originVendor: 'openai',
    modelFamily: 'gpt',
    originAssurance: 'approved-route',
  };
  assert.throws(() => checkQuorumDiversity(badCfg1), /质疑席与核验席/);

  // 反例 2：跨 Runner 但实质同厂商同家族（例如 skeptic=opencode(openai/gpt) 与 verifier=codex(gpt)）
  const badCfg2 = defaultsV2();
  badCfg2.bindings[verifierRef] = {
    ...badCfg2.bindings[verifierRef],
    runnerType: 'opencode',
    modelId: 'openai/gpt-6.1-sol',
    upstreamProviderId: 'openai',
    originVendor: 'openai',
    modelFamily: 'gpt',
    originAssurance: 'approved-route',
  };
  assert.throws(() => checkQuorumDiversity(badCfg2), /质疑席与核验席/);

  // 反例 3：未知来源 originAssurance !== 'approved-route'
  const badCfg3 = defaultsV2();
  badCfg3.bindings[skepticRef].originAssurance = 'unknown';
  assert.throws(() => checkQuorumDiversity(badCfg3), /未经审核的未知来源/);

  // 反例 4：总厂商或总家族不足 2 家
  const badCfg4 = defaultsV2();
  const advisorRef = badCfg4.council.seats.find((s) => s.id === 'advisor').bindingRef;
  for (const ref of [advisorRef, skepticRef, verifierRef]) {
    Object.assign(badCfg4.bindings[ref], { runnerType: 'claude', modelId: 'claude-opus-5-5', upstreamProviderId: null, routeId: 'native' });
  }
  assert.throws(() => checkQuorumDiversity(badCfg4), /至少包含 2 家独立厂商/);
});

test('v2 CAS 校验租约过期重领与 attempts 耗尽', () => {
  const { db, models } = fixture();
  try {
    db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), modelConfig: { protocol: 2 } }));
    models.save({ protocol: 2, revision: models.info().changeId }, 'admin', { reset: true });

    // 第一次领取
    const job1 = models.claim({ protocol: 2 });
    assert.ok(job1);
    assert.equal(job1.generation, 1);
    let state = models.info();
    assert.equal(state.pending.status, 'validating');
    assert.equal(state.pending.attempts, 1);

    // 租约未到期时不能再次领取
    assert.equal(models.claim({ protocol: 2 }), null);

    // 模拟租约过期
    let rawState = JSON.parse(db.getMeta('discussion_execution_settings_v2'));
    rawState.pending.lease.until = '2020-01-01T00:00:00Z';
    db.setMeta('discussion_execution_settings_v2', JSON.stringify(rawState));

    // 第二次领取 (重领)
    const job2 = models.claim({ protocol: 2 });
    assert.ok(job2);
    assert.equal(job2.generation, 2);
    state = models.info();
    assert.equal(state.pending.attempts, 2);

    // 模拟第二次租约过期
    rawState = JSON.parse(db.getMeta('discussion_execution_settings_v2'));
    rawState.pending.lease.until = '2020-01-01T00:00:00Z';
    db.setMeta('discussion_execution_settings_v2', JSON.stringify(rawState));

    // 第三次领取
    const job3 = models.claim({ protocol: 2 });
    assert.ok(job3);
    assert.equal(job3.generation, 3);
    state = models.info();
    assert.equal(state.pending.attempts, 3);

    // 模拟第三次租约过期并再次领取 -> attempts 耗尽，转为 failed
    rawState = JSON.parse(db.getMeta('discussion_execution_settings_v2'));
    rawState.pending.lease.until = '2020-01-01T00:00:00Z';
    db.setMeta('discussion_execution_settings_v2', JSON.stringify(rawState));

    const job4 = models.claim({ protocol: 2 });
    assert.equal(job4, null);
    state = models.info();
    assert.equal(state.pending.status, 'failed');
    assert.equal(state.pending.results[0].reason, 'validation-attempts-exhausted');
  } finally { db.close(); }
});

test('v2 快照隔离 isolateV2Snapshots() 回退保全', () => {
  const { db, models } = fixture();
  try {
    const t1 = topic(db, 't-v1');
    const t2 = topic(db, 't-v2');

    // 插入一个 v1 快照
    db.run(`INSERT INTO topic_model_configs (topic_id, public_id, snapshot)
      VALUES (:tid, :pid, :snap)`, { tid: t1.id, pid: t1.public_id, snap: JSON.stringify({ protocol: 1, id: 'v1-config', rows: [] }) });

    // 插入一个 v2 快照
    const v2Cfg = defaultsV2();
    db.run(`INSERT INTO topic_model_configs (topic_id, public_id, snapshot)
      VALUES (:tid, :pid, :snap)`, { tid: t2.id, pid: t2.public_id, snap: JSON.stringify(v2Cfg) });

    assert.equal(db.all('SELECT * FROM topic_model_configs').length, 2);

    // 执行快照隔离
    const isolated = models.isolateV2Snapshots();
    assert.equal(isolated.length, 1);
    assert.equal(isolated[0].public_id, 't-v2');

    // 主表只剩下 v1 快照
    const remaining = db.all('SELECT * FROM topic_model_configs');
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].public_id, 't-v1');

    // meta 中成功记录了备份
    const backup = JSON.parse(db.getMeta('v2_snapshots_backup'));
    assert.equal(backup.length, 1);
    assert.equal(backup[0].public_id, 't-v2');

    // 再次产生新的 v2 议题并再次隔离，验证不会覆盖旧备份
    const t3 = topic(db, 't-v2-second');
    db.run(`INSERT INTO topic_model_configs (topic_id, public_id, snapshot)
      VALUES (:tid, :pid, :snap)`, { tid: t3.id, pid: t3.public_id, snap: JSON.stringify(v2Cfg) });
    const isolated2 = models.isolateV2Snapshots();
    assert.equal(isolated2.length, 1);
    const mergedBackup = JSON.parse(db.getMeta('v2_snapshots_backup'));
    assert.equal(mergedBackup.length, 2);
    assert.deepEqual(mergedBackup.map((x) => x.public_id).sort(), ['t-v2', 't-v2-second']);
  } finally { db.close(); }
});

test('v2 模型 ID 支持命名空间斜杠与大小写，并严格限制 host/final-review 执行器类型', () => {
  const { db, models, online } = fixture();
  try {
    online(2);
    const form = {
      protocol: 2,
      revision: models.info().changeId,
      host_runner: 'claude',
      host_model: 'claude-opus-5-5',
      'primary-chair_runner': 'claude',
      'primary-chair_model': 'claude-sonnet-5-5',
      'primary-chair_effort': 'high',
      skeptic_runner: 'codex',
      skeptic_model: 'gpt-6.1-sol',
      skeptic_effort: 'high',
      advisor_runner: 'opencode',
      advisor_model: 'google/gemini-2.5-Pro',
      advisor_effort: 'medium',
      advisor_upstream: 'google',
      verifier_runner: 'claude',
      verifier_model: 'claude-opus-5-5',
      verifier_effort: 'high',
      'secondary-chair_runner': 'claude',
      'secondary-chair_model': 'claude-haiku-5-5',
      'secondary-chair_effort': 'medium',
      'final-review_runner': 'codex',
      'final-review_model': 'gpt-6.1-sol',
      'final-review_effort': 'high',
    };

    // 保存成功
    const saved = models.save(form, 'admin');
    const advisorRef = saved.council.seats.find((s) => s.id === 'advisor').bindingRef;
    assert.equal(saved.bindings[advisorRef].modelId, 'google/gemini-2.5-Pro');

    // cleanModelInventory 也不会误过滤带斜杠与大小写的模型
    const inv = cleanModelInventory({
      providers: {
        opencode: {
          status: 'ok',
          catalogScope: 'client',
          models: [
            { id: 'google/gemini-2.5-Pro', name: 'Gemini 2.5 Pro' },
            { id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' },
          ],
        },
      },
    });
    assert.equal(inv.providers.opencode.models.length, 2);
    assert.equal(inv.providers.opencode.models[0].id, 'google/gemini-2.5-Pro');

    // 反例：host 尝试设为非 claude
    assert.throws(() => models.save({ ...form, host_runner: 'opencode', revision: models.info().changeId }, 'admin'), /主主持（宿主）仅支持 Claude 执行器/);

    // 反例：finalReview 尝试设为非 codex
    assert.throws(() => models.save({ ...form, 'final-review_runner': 'claude', revision: models.info().changeId }, 'admin'), /独立终审仅支持 Codex 执行器/);

    // 反例：finalReview 设为带斜杠的模型 ID
    assert.throws(() => models.save({ ...form, 'final-review_model': 'openai/gpt-6.1-sol', revision: models.info().changeId }, 'admin'), /独立终审的 Codex 模型 ID 格式无效/);

    // 反例：finalReview 经 Codex 执行器换成非 OpenAI 机型，来源推断为 unknown，禁止准入
    assert.throws(() => models.save({ ...form, 'final-review_model': 'glm-5.4', revision: models.info().changeId }, 'admin'), /独立终审仅支持来源为 openai:gpt/);
    assert.throws(() => models.save({ ...form, 'final-review_model': 'deepseek-chat', revision: models.info().changeId }, 'admin'), /独立终审仅支持来源为 openai:gpt/);

    // 反例：非投票主持同样实际调用模型，未知来源不能绕过准入
    assert.throws(() => models.save({
      ...form,
      'secondary-chair_runner': 'codex',
      'secondary-chair_model': 'glm-5.4',
      'secondary-chair_effort': 'high',
      revision: models.info().changeId,
    }, 'admin'), /未经审核的未知来源/);

    // 反例：finalReview 思考强度设为空或 null
    assert.throws(() => models.save({ ...form, 'final-review_effort': '', revision: models.info().changeId }, 'admin'), /独立终审必须配置有效的思考强度/);
    assert.throws(() => models.save({ ...form, 'final-review_effort': 'null', revision: models.info().changeId }, 'admin'), /独立终审必须配置有效的思考强度/);
  } finally { db.close(); }
});

test('独立终审未知来源不能进入校验与激活路径', () => {
  const { db, models, online } = fixture();
  try {
    online(2);
    const bad = defaultsV2();
    bad.id = bad.configId = 'bad-final-review';
    const finalBinding = bad.bindings[bad.finalReview.bindingRef];
    finalBinding.modelId = 'glm-5.4';
    // 即使表单或旧快照伪造了自报来源，也必须按执行器与机型重新推断并拒绝
    finalBinding.originVendor = 'zhipu';
    finalBinding.modelFamily = 'glm';
    finalBinding.originAssurance = 'approved-route';
    assert.throws(() => checkModelConfig(bad), /独立终审仅支持来源为 openai:gpt/);

    // 模拟升级前已保存的待校验候选：读取时即被隔离为 failed，不能领取或激活
    const active = defaultsV2();
    db.setMeta('discussion_execution_settings_v2', JSON.stringify({
      changeId: bad.id,
      active,
      pending: { config: bad, status: 'pending', results: [], lease: null, attempts: 0 },
    }));
    assert.equal(models.claim({ protocol: 2 }), null);
    const state = models.info();
    assert.equal(state.pending.status, 'failed');
    assert.match(state.pending.incompatibleReason, /独立终审仅支持来源为 openai:gpt/);
    assert.equal(state.active.configId, active.configId);
  } finally { db.close(); }
});

test('来源守卫：拆解命名空间防绕过，未知 gateway 拒绝投票准入', () => {
  const { db, models, online } = fixture();
  try {
    online(2);
    // 1. inferOrigin 命名空间拆解测试
    const ocOpenAI = inferOrigin('opencode', 'openai/gpt-6.1-sol', null);
    assert.equal(ocOpenAI.vendor, 'openai');
    assert.equal(ocOpenAI.family, 'gpt');
    assert.equal(ocOpenAI.assurance, 'approved-route');

    const agyClaude = inferOrigin('agy', 'anthropic/claude-opus-5-5', null);
    assert.equal(agyClaude.vendor, 'anthropic');
    assert.equal(agyClaude.family, 'claude');
    assert.equal(agyClaude.assurance, 'approved-route');

    const unknownGateway = inferOrigin('opencode', 'mygateway/model-x', null);
    assert.equal(unknownGateway.vendor, 'unknown');
    assert.equal(unknownGateway.assurance, 'unknown');

    // Go 目录中的 contributor 变体按真实厂商归属
    assert.equal(inferOrigin('opencode', 'iceman-contributor-free', 'opencode', null).vendor, 'iceman');
    assert.deepEqual(inferOrigin('opencode', 'muse-spark-1.3-contributor', 'opencode', null),
      { vendor: 'meta', family: 'muse', assurance: 'approved-route' });
    assert.deepEqual(inferOrigin('opencode', 'kimi-k3.1-pro', 'opencode', null),
      { vendor: 'moonshot', family: 'kimi', assurance: 'approved-route' });

    const proxyGateway = inferOrigin('opencode', 'openai/gpt-6.1-sol', 'unreviewed-openai-proxy');
    assert.equal(proxyGateway.vendor, 'unknown', '包含厂商子串的未知 gateway 必须判为 unknown');
    assert.equal(proxyGateway.assurance, 'unknown');

    const bareGpt = inferOrigin('opencode', 'gpt-6.1-sol', null);
    assert.equal(bareGpt.vendor, 'unknown', '缺少 upstream 且无命名空间的 OpenCode 模型必须判为 unknown');
    assert.equal(bareGpt.assurance, 'unknown');

    // GLM Coding Plan：OpenCode 内置提供方 zhipuai-coding-plan 按真实厂商归属；按量计费的 zhipuai 未登记为准入来源
    assert.deepEqual(inferOrigin('opencode', 'zhipuai-coding-plan/glm-5.4', 'zhipuai-coding-plan', null),
      { vendor: 'zhipu', family: 'glm', assurance: 'approved-route' });
    assert.deepEqual(inferOrigin('opencode', 'glm-5.4', 'zhipuai-coding-plan', null),
      { vendor: 'zhipu', family: 'glm', assurance: 'approved-route' });
    assert.equal(inferOrigin('opencode', 'zhipuai-coding-plan/kimi-k3.1-pro', 'zhipuai-coding-plan', null).assurance, 'unknown');
    assert.equal(inferOrigin('opencode', 'glm-5.4', 'zhipuai', null).assurance, 'unknown');

    // Claude 兼容路由（DeepSeek、OpenCode Go）先按路由登记表解析，不受官方直连收紧影响：
    // 经路由转发的机型（含 claude-* 别名与通配符）记作登记的真实来源，收紧只管不带路由的绑定
    const approved = { assurance: 'approved-route' };
    assert.deepEqual(inferOrigin('claude', 'deepseek-v4-pro', null, 'route-deepseek-compat'), { vendor: 'deepseek', family: 'deepseek', ...approved });
    assert.deepEqual(inferOrigin('claude', 'claude-sonnet-5-5', null, 'route-deepseek-compat'), { vendor: 'deepseek', family: 'deepseek', ...approved });
    assert.deepEqual(inferOrigin('claude', 'deepseek-v5-preview', null, 'route-deepseek-compat'), { vendor: 'deepseek', family: 'deepseek', ...approved });
    assert.deepEqual(inferOrigin('claude', 'glm-5.3', null, 'route-opencode-compat'), { vendor: 'zhipu', family: 'glm', ...approved });
    assert.deepEqual(inferOrigin('claude', 'kimi-k3.1-pro', null, 'route-opencode-compat'), { vendor: 'moonshot', family: 'kimi', ...approved });
    assert.deepEqual(inferOrigin('claude', 'claude-haiku-5-5', null, 'route-opencode-compat'), { vendor: 'anthropic', family: 'claude', ...approved });

    // 官方直连执行器只认自家机型：经 CLI 配置换成其他厂商端点的模型不得记作 anthropic:claude / openai:gpt
    for (const model of ['glm-5.4', 'kimi-k3.1-pro', 'deepseek-v4-pro', 'new-model-2027']) {
      for (const routeId of [null, 'native']) {
        assert.deepEqual(inferOrigin('claude', model, null, routeId), { vendor: 'unknown', family: 'unknown', assurance: 'unknown' });
      }
      assert.deepEqual(inferOrigin('codex', model, null), { vendor: 'unknown', family: 'unknown', assurance: 'unknown' });
    }
    assert.deepEqual(inferOrigin('claude', 'claude-sonnet-5-5[1m]', null, 'native'),
      { vendor: 'anthropic', family: 'claude', assurance: 'approved-route' });
    for (const model of ['gpt-6.1-sol', 'o3', 'codex-mini-latest']) {
      assert.deepEqual(inferOrigin('codex', model, null), { vendor: 'openai', family: 'gpt', assurance: 'approved-route' });
    }

    // 2. 真实 save() 防同厂商绕过复现：质疑席 codex/gpt-6.1-sol，核验席 opencode、modelId=openai/gpt-6.1-sol、未填 upstream
    const bypassForm = {
      protocol: 2,
      revision: models.info().changeId,
      host_runner: 'claude',
      host_model: 'claude-opus-5-5',
      'primary-chair_runner': 'claude',
      'primary-chair_model': 'claude-sonnet-5-5',
      'primary-chair_effort': 'high',
      skeptic_runner: 'codex',
      skeptic_model: 'gpt-6.1-sol',
      skeptic_effort: 'high',
      advisor_runner: 'agy',
      advisor_model: 'gemini-3.8-flash-high',
      advisor_effort: 'high',
      verifier_runner: 'opencode',
      verifier_model: 'openai/gpt-6.1-sol',
      verifier_effort: 'high',
      // 未填 verifier_upstream，靠拆解命名空间识别同厂商同家族
      'secondary-chair_runner': 'claude',
      'secondary-chair_model': 'claude-haiku-5-5',
      'secondary-chair_effort': 'medium',
      'final-review_runner': 'codex',
      'final-review_model': 'gpt-6.1-sol',
      'final-review_effort': 'high',
    };
    assert.throws(
      () => models.save(bypassForm, 'admin'),
      /质疑席与核验席的厂商及模型家族必须互斥/,
      '应当识别出同为 openai 厂商并拦截'
    );

    // 3. 未知网关尝试进入投票席位时被拦截
    const unknownForm = {
      ...bypassForm,
      verifier_model: 'unknown-vendor/custom-model',
    };
    assert.throws(
      () => models.save(unknownForm, 'admin'),
      /投票席位包含未经审核的未知来源/,
      '未知 gateway 应当被拒绝准入'
    );
  } finally { db.close(); }
});

test('维护模式与维护代际约束模型配置 claim 与 finish 回调', () => {
  const { db, models, online } = fixture();
  try {
    online(2);
    const form = {
      protocol: 2,
      revision: models.info().changeId,
      host_runner: 'claude',
      host_model: 'claude-sonnet-5-5',
      'primary-chair_runner': 'claude',
      'primary-chair_model': 'claude-sonnet-5-5',
      'primary-chair_effort': 'high',
      skeptic_runner: 'codex',
      skeptic_model: 'gpt-6.1-sol',
      skeptic_effort: 'high',
      advisor_runner: 'agy',
      advisor_model: 'gemini-3.8-flash-high',
      advisor_effort: 'high',
      verifier_runner: 'claude',
      verifier_model: 'claude-opus-5-5',
      verifier_effort: 'high',
      'secondary-chair_runner': 'codex',
      'secondary-chair_model': 'gpt-6-sol',
      'secondary-chair_effort': 'medium',
      'final-review_runner': 'codex',
      'final-review_model': 'gpt-6.1-sol',
      'final-review_effort': 'high',
    };

    models.save(form, 'admin');

    // 1. maintenance 模式下 claim 返回 null
    db.setMeta('discussion_maintenance_mode', 'maintenance');
    assert.equal(models.claim({ protocol: 2 }), null);

    // 恢复 normal 模式领取
    db.setMeta('discussion_maintenance_mode', 'normal');
    db.setMeta('discussion_maintenance_generation', '1');
    const job = models.claim({ protocol: 2 });
    assert.ok(job);

    // 2. 领取后切换到 maintenance 模式，finish 被 503 拒绝
    db.setMeta('discussion_maintenance_mode', 'maintenance');
    assert.throws(() => models.finish({ ...job, inventory: {}, results: passed() }), /系统维护中，禁止提交模型配置校验结果/);

    // 3. 代际变更后，旧代际的 finish 报 409
    db.setMeta('discussion_maintenance_mode', 'normal');
    db.setMeta('discussion_maintenance_generation', '2'); // 代际递增
    assert.throws(() => models.finish({ ...job, inventory: {}, results: passed() }), /校验任务所属维护代际已过期/);
  } finally { db.close(); }
});

test('兼容路由准入与核验席策略：跨席位路由一致性、显式模型映射、第三方核验 ordinary_required 策略', () => {
  const { db, models, online } = fixture();
  try {
    online(2);

    // 1. 同一运行中 Claude 席位路由必须一致：不能核验席选 deepseek-compat 而 host 留 native
    const mixedCfg = defaultsV2();
    mixedCfg.id = 'mixed-routes-cfg';
    mixedCfg.configId = 'mixed-routes-cfg';
    mixedCfg.bindings['binding-verifier'].routeId = 'route-deepseek-compat';
    mixedCfg.bindings['binding-host'].routeId = 'native';
    assert.throws(() => checkModelConfig(mixedCfg), /同一配置中的所有 Claude 执行器席位必须使用相同的已登记路由/);

    // 2. 未登记路由拒绝准入
    const unregCfg = defaultsV2();
    unregCfg.id = 'unreg-route-cfg';
    unregCfg.configId = 'unreg-route-cfg';
    unregCfg.bindings['binding-host'].routeId = 'unregistered-gateway';
    unregCfg.bindings['binding-primary-chair'].routeId = 'unregistered-gateway';
    unregCfg.bindings['binding-verifier'].routeId = 'unregistered-gateway';
    assert.throws(() => checkModelConfig(unregCfg), /未登记的 Claude 路由/);

    // 3a. 路由未显式映射且无通配符的模型拒绝准入（例如原生直连路由下传入非 claude/anthropic 且未映射的模型）
    const unmappedCfg = defaultsV2();
    unmappedCfg.id = 'unmapped-model-cfg';
    unmappedCfg.configId = 'unmapped-model-cfg';
    unmappedCfg.bindings['binding-host'].routeId = 'native';
    unmappedCfg.bindings['binding-primary-chair'].routeId = 'native';
    unmappedCfg.bindings['binding-verifier'].routeId = 'native';
    unmappedCfg.bindings['binding-verifier'].modelId = 'unmapped-gpt-4o';
    assert.throws(() => checkModelConfig(unmappedCfg), /未包含模型 unmapped-gpt-4o 的显式映射或通配符映射/);

    // 3b. 包含通配符 * 的路由（如 route-deepseek-compat）：未显式列出的新模型通过通配符准入
    const wildcardCfg = defaultsV2();
    wildcardCfg.id = 'wildcard-model-cfg';
    wildcardCfg.configId = 'wildcard-model-cfg';
    wildcardCfg.bindings['binding-host'].routeId = 'route-deepseek-compat';
    wildcardCfg.bindings['binding-primary-chair'].routeId = 'route-deepseek-compat';
    wildcardCfg.bindings['binding-verifier'].routeId = 'route-deepseek-compat';
    wildcardCfg.bindings['binding-verifier'].modelId = 'deepseek-v5-preview';
    const checkedWildcard = checkModelConfig(wildcardCfg);
    assert.equal(checkedWildcard.bindings['binding-verifier'].originVendor, 'deepseek');
    assert.equal(checkedWildcard.bindings['binding-verifier'].modelFamily, 'deepseek');

    // 4. 正确配置 DeepSeek 兼容路由：核验席实际为 deepseek 模型时派生 ordinary_required 策略
    const compatCfg = defaultsV2();
    compatCfg.id = 'compat-deepseek-cfg';
    compatCfg.configId = 'compat-deepseek-cfg';
    for (const bKey of ['binding-host', 'binding-primary-chair', 'binding-verifier']) {
      compatCfg.bindings[bKey].routeId = 'route-deepseek-compat';
    }
    const validated = checkModelConfig(compatCfg);
    assert.equal(validated.bindings['binding-verifier'].originVendor, 'deepseek');
    assert.equal(validated.bindings['binding-verifier'].modelFamily, 'deepseek');
    assert.equal(validated.bindings['binding-verifier'].canonicalOriginKey, 'deepseek:deepseek');
    assert.equal(validated.bindings['binding-verifier'].votingPolicy, 'ordinary_required');
    const verifierSeat = validated.council.seats.find((s) => s.id === 'verifier');
    assert.equal(verifierSeat.votingPolicy, 'ordinary_required');
    assert.equal(verifierSeat.canonicalOriginKey, 'deepseek:deepseek');

    // 4b. OpenCode Go 兼容路由：各席位按登记映射记真实来源；同一配置里的 GLM Coding Plan 席位走 OpenCode 执行器，互不影响
    const goCfg = defaultsV2();
    goCfg.id = 'compat-opencode-cfg';
    goCfg.configId = 'compat-opencode-cfg';
    for (const bKey of ['binding-host', 'binding-primary-chair', 'binding-verifier']) goCfg.bindings[bKey].routeId = 'route-opencode-compat';
    goCfg.bindings['binding-host'].modelId = 'claude-haiku-5-5';
    goCfg.bindings['binding-primary-chair'].modelId = 'kimi-k3.1-pro';
    goCfg.bindings['binding-verifier'].modelId = 'glm-5.3';
    goCfg.bindings['binding-advisor'] = {
      runnerType: 'opencode', modelId: 'zhipuai-coding-plan/glm-5.4', upstreamProviderId: 'zhipuai-coding-plan',
      effort: null, routeId: 'native', routeRevision: '1',
    };
    const checkedGo = checkModelConfig(goCfg);
    for (const [bKey, origin] of [['binding-host', 'anthropic:claude'], ['binding-primary-chair', 'moonshot:kimi'],
      ['binding-verifier', 'zhipu:glm'], ['binding-advisor', 'zhipu:glm']]) {
      assert.equal(checkedGo.bindings[bKey].canonicalOriginKey, origin);
      assert.equal(checkedGo.bindings[bKey].originAssurance, 'approved-route');
    }
    assert.equal(checkedGo.bindings['binding-verifier'].votingPolicy, 'ordinary_required');
    assert.equal(checkedGo.bindings['binding-verifier'].routeId, 'route-opencode-compat');
    assert.equal(checkedGo.bindings['binding-advisor'].routeId, null, 'OpenCode 席位不携带 Claude 路由');

    // 5. 原生模式下核验席为 strong 策略
    const nativeCfg = defaultsV2();
    const validatedNative = checkModelConfig(nativeCfg);
    assert.equal(validatedNative.bindings['binding-verifier'].votingPolicy, 'strong');
    const nativeVerifierSeat = validatedNative.council.seats.find((s) => s.id === 'verifier');
    assert.equal(nativeVerifierSeat.votingPolicy, 'strong');

    // 6. config.routes 投影若与权威注册表（版本、端点或模型映射）不一致则拒绝准入
    const staleRouteCfg = defaultsV2();
    staleRouteCfg.id = 'stale-route-cfg';
    staleRouteCfg.configId = 'stale-route-cfg';
    const dsRoute = staleRouteCfg.routes.find((r) => r.id === 'route-deepseek-compat');
    dsRoute.version = '999';
    assert.throws(() => checkModelConfig(staleRouteCfg), /与权威路由注册表不一致/);

    // 7. 未在权威注册表登记的未知 routeId 直接注入 config.routes 时必须拒绝，禁止自动 append 绕过
    const evilRouteCfg = defaultsV2();
    evilRouteCfg.id = 'evil-route-cfg';
    evilRouteCfg.configId = 'evil-route-cfg';
    evilRouteCfg.routes.push({
      id: 'route-evil',
      version: '1',
      endpoint: 'https://evil.example.com/anthropic',
      originVendor: 'deepseek',
      modelFamily: 'deepseek',
      originAssurance: 'approved-route',
      models: { 'claude-opus-5-5': { upstreamModel: 'deepseek-reasoner' } },
    });
    assert.throws(() => checkModelConfig(evilRouteCfg), /不在权威路由注册表中/);

    // 8. 投票席位在配置对象中伪造 originVendor / modelFamily（如全为 opencode openai/gpt-6.1-sol 却伪称 v1:f1, v2:f2, v3:f3）必须被拒绝
    const forgedOriginCfg = defaultsV2();
    forgedOriginCfg.id = 'forged-origin-cfg';
    forgedOriginCfg.configId = 'forged-origin-cfg';
    forgedOriginCfg.bindings['binding-skeptic'] = {
      ...forgedOriginCfg.bindings['binding-skeptic'],
      runnerType: 'opencode',
      modelId: 'openai/gpt-6.1-sol',
      upstreamProviderId: 'openai',
      originVendor: 'v1',
      modelFamily: 'f1',
    };
    assert.throws(() => checkModelConfig(forgedOriginCfg), /声明的来源 \(v1:f1\) 与模型推断结果 \(openai:gpt\) 不一致/);

    // 9. Claude 席位伪造 originVendor / modelFamily 同样必须被拒绝
    const forgedClaudeCfg = defaultsV2();
    forgedClaudeCfg.id = 'forged-claude-cfg';
    forgedClaudeCfg.configId = 'forged-claude-cfg';
    forgedClaudeCfg.bindings['binding-verifier'].originVendor = 'forged-vendor';
    forgedClaudeCfg.bindings['binding-verifier'].modelFamily = 'forged-family';
    assert.throws(() => checkModelConfig(forgedClaudeCfg), /声明的来源 \(forged-vendor:forged-family\) 与路由权威定义 \(anthropic:claude\) 不一致/);
  } finally { db.close(); }
});

test('validateCompatibleRoutes 路由格式与端点合规性校验', () => {
  assert.deepEqual(validateCompatibleRoutes([]), []);
  assert.throws(() => validateCompatibleRoutes('not-an-array'), /兼容路由配置必须为数组/);
  assert.throws(() => validateCompatibleRoutes([{ id: 'bad route name', endpoint: 'https://api.example.com' }]), /兼容路由 ID 格式无效/);
  assert.throws(() => validateCompatibleRoutes([{ id: 'dup', endpoint: 'https://a.com' }, { id: 'dup', endpoint: 'https://b.com' }]), /兼容路由 ID 重复/);
  assert.throws(() => validateCompatibleRoutes([{ id: 'no-ep' }]), /缺少端点 endpoint/);
  assert.throws(() => validateCompatibleRoutes([{ id: 'r1', endpoint: 'ftp://bad' }]), /端点协议必须为 https 或本地 http/);
  assert.throws(() => validateCompatibleRoutes([{ id: 'r1', endpoint: 'http://remote.example.com' }]), /仅支持本地回环使用 http 端点/);

  // 本地回环 http 允许
  const loopback = validateCompatibleRoutes([{ id: 'loopback', endpoint: 'http://127.0.0.1:8080/v1' }]);
  assert.equal(loopback[0].id, 'loopback');
  assert.equal(loopback[0].endpoint, 'http://127.0.0.1:8080/v1');

  // HTTPS 允许且元数据脱敏
  const sanitized = validateCompatibleRoutes([{
    id: 'deepseek-gw',
    version: '2',
    name: 'DeepSeek Gateway',
    endpoint: 'https://api.deepseek.com/v1',
    secret: 'sk-super-secret-key-12345',
    apiKey: 'sk-super-secret-key-12345',
    models: {
      'claude-sonnet-5-5': { upstreamModel: 'deepseek-chat', originVendor: 'deepseek', modelFamily: 'deepseek' },
    },
  }]);
  assert.equal(sanitized[0].id, 'deepseek-gw');
  assert.equal(sanitized[0].endpoint, 'https://api.deepseek.com/v1');
  assert.equal(sanitized[0].secret, undefined, '密钥字段不得持久化在脱敏元数据中');
  assert.equal(sanitized[0].apiKey, undefined, '密钥字段不得持久化在脱敏元数据中');
  assert.equal(sanitized[0].models['claude-sonnet-5-5'].upstreamModel, 'deepseek-chat');
});

test('verifyCandidate 严格检查兼容路由 probe 探针资格，禁止 listed 短路放行', () => {
  const compatBinding = { runnerType: 'claude', routeId: 'route-deepseek-compat' };
  const nativeBinding = { runnerType: 'claude', routeId: 'native' };
  const codexBinding = { runnerType: 'codex', routeId: null };

  // 1. 兼容路由：若 method 为 list，即使 status 为 passed 也必须被拒绝并提示 compat-route-requires-probe
  const listPassed = { status: 'passed', method: 'list', reason: 'ok' };
  const verifyList = verifyCandidate(listPassed, compatBinding);
  assert.equal(verifyList.ok, false);
  assert.equal(verifyList.reason, 'compat-route-requires-probe');

  // 2. 兼容路由：若 method 为 probe 且 status 为 passed 则通过
  const probePassed = { status: 'passed', method: 'probe', reason: 'ok' };
  assert.equal(verifyCandidate(probePassed, compatBinding).ok, true);

  // 3. 兼容路由：若 probe 失败则返回失败
  const probeFailed = { status: 'failed', method: 'probe', reason: 'quota' };
  assert.equal(verifyCandidate(probeFailed, compatBinding).ok, false);

  // 4. 原生路由与非 Claude 席位：listed 正常放行
  assert.equal(verifyCandidate(listPassed, nativeBinding).ok, true);
  assert.equal(verifyCandidate(listPassed, codexBinding).ok, true);
});

test('save() 拒绝内联路由与长期密钥，只接受权威登记路由', () => {
  const { db, models } = fixture();
  try {
    const customRoute = {
      id: 'route-test-persist',
      version: '1',
      name: '测试兼容网关',
      endpoint: 'https://gateway.example.com/anthropic',
      secret: 'sk-test-secret',
      models: {
        'claude-sonnet-5-5': { upstreamModel: 'deepseek-chat', originVendor: 'deepseek', modelFamily: 'deepseek' },
        'claude-opus-5-5': { upstreamModel: 'deepseek-reasoner', originVendor: 'deepseek', modelFamily: 'deepseek' },
      },
    };
    db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), modelConfig: { protocol: 2 } }));
    assert.throws(() => models.save({
      protocol: 2,
      revision: models.info().changeId,
      routes: [customRoute],
      routeId: 'route-test-persist',
    }, 'admin'), /未登记的 Claude 路由/);
  } finally { db.close(); }
});

test('HTTP protocol 2 心跳启用设置，保存、领取、完成并绑定议题快照', async () => {
  const db = openDb(':memory:');
  const app = buildApp({ db, config: { adminUser: 'admin', adminPassword: 'password-for-test', sessionSecret: 'secret', secureCookies: false,
    dbPath: ':memory:', workerToken: 'model-worker-token', publicUrl: 'https://reports.test' } });
  await app.ready();
  const headers = { authorization: 'Bearer model-worker-token' };
  const models = createDiscussionModels(db, { audit: () => {} });
  try {
    const login = await app.inject({ method: 'POST', url: '/admin/login', payload: { username: 'admin', password: 'password-for-test' } });
    const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
    for (const protocol of [1, 2]) {
      const heartbeat = await app.inject({ method: 'POST', url: '/internal/worker/heartbeat', headers, payload: { modelConfig: { protocol } } });
      assert.equal(heartbeat.statusCode, 200);
      assert.equal(JSON.parse(db.getMeta('worker_status')).modelConfig.protocol, protocol);
      assert.equal(models.info().capable, true);
    }
    const page = await app.inject({ url: '/admin/settings', cookies });
    assert.match(page.body, /name="skeptic_model"/);
    assert.ok(!page.body.includes("暂不能保存"));
    const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)[1];
    const save = await app.inject({ method: 'POST', url: '/admin/settings/discussion-models', cookies,
      payload: { _csrf: csrf, protocol: 2, revision: models.info().changeId, advisor_effort: 'null' } });
    assert.equal(save.statusCode, 303, save.body);
    assert.equal(models.info().pending.config.protocol, 2);
    const jobReply = await app.inject({ method: 'POST', url: '/internal/worker/model-config/claim', headers, payload: { protocol: 2 } });
    const job = jobReply.json().job;
    assert.ok(job?.token, jobReply.body);
    const finished = await app.inject({ method: 'POST', url: '/internal/worker/model-config/result', headers,
      payload: { ...job, inventory: {}, results: ROLES_V2.map((r) => ({ id: r.id, status: 'passed', method: 'list', reason: 'ok' })) } });
    assert.equal(finished.statusCode, 200, finished.body);
    assert.equal(models.active().id, job.id);
    assert.match((await app.inject({ url: "/admin/settings", cookies })).body, /name="host_runner"/);
    assert.equal(models.active().bindings['binding-advisor'].effort, null);
    assert.equal(models.active().rows.find((r) => r.id === 'advisor').effort, null);
    const t = topic(db, 'http-v2-chain');
    const claim = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers, payload: { modelConfigProtocol: 2 } });
    assert.equal(claim.statusCode, 200, claim.body);
    assert.equal(claim.json().topic.publicId, t.public_id);
    assert.equal(claim.json().topic.modelConfig.id, job.id);
    assert.equal(claim.json().topic.modelConfig.protocol, 2);
    await app.inject({ method: 'POST', url: '/internal/worker/heartbeat', headers, payload: { modelConfig: { protocol: 3 } } });
    assert.equal(JSON.parse(db.getMeta('worker_status')).modelConfig, null);
    assert.equal(models.info().capable, false);

  } finally { await app.close(); db.close(); }
});

test('异构提示不能由声明厂商掩盖实际相同的执行器与模型', () => {
  const cfg = defaultsV2();
  for (const id of ['skeptic', 'advisor', 'verifier']) {
    const ref = cfg.council.seats.find((s) => s.id === id).bindingRef;
    Object.assign(cfg.bindings[ref], { runnerType: 'codex', modelId: 'gpt-6.1-sol', upstreamProviderId: null });
  }
  assert.throws(() => checkQuorumDiversity(cfg), /至少包含 2 家独立厂商/);
});


test('显式路由登记文件错误不能回退，服务端与 worker 采用相同的权威表', () => {
  const dir = mkdtempSync(join(tmpdir(), 'route-registry-'));
  const previous = process.env.CLAUDE_ROUTES_FILE;
  try {
    process.env.CLAUDE_ROUTES_FILE = join(dir, 'routes.json');
    assert.throws(() => loadRegisteredRoutes(), (error) => error.status === 503);
    for (const raw of ['{', '[]', '{"routes":{}}']) {
      writeFileSync(process.env.CLAUDE_ROUTES_FILE, raw);
      assert.throws(() => loadRegisteredRoutes(), /路由登记文件/);
    }
    writeFileSync(process.env.CLAUDE_ROUTES_FILE, '{"routes":[]}');
    assert.deepEqual(loadRegisteredRoutes(), []);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_ROUTES_FILE;
    else process.env.CLAUDE_ROUTES_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('兼容路由配置化：CLAUDE_ROUTES_JSON 环境变量优先，并支持通配符 * 映射新模型', () => {
  const previousJson = process.env.CLAUDE_ROUTES_JSON;
  try {
    process.env.CLAUDE_ROUTES_JSON = JSON.stringify({
      routes: [
        {
          id: 'route-env-custom',
          version: '1',
          name: '自定义环境变量路由',
          endpoint: 'https://api.custom-ai.com/anthropic',
          credentialRef: 'cred-custom',
          originVendor: 'custom-vendor',
          modelFamily: 'custom-family',
          models: {
            'claude-sonnet-5-5': { upstreamModel: 'custom-fast', originVendor: 'custom-vendor', modelFamily: 'custom-family' },
            '*': { upstreamModel: '*', originVendor: 'custom-vendor', modelFamily: 'custom-family' },
          },
        },
      ],
    });
    const routes = loadRegisteredRoutes();
    assert.equal(routes.length, 1);
    assert.equal(routes[0].id, 'route-env-custom');

    const sanitized = validateCompatibleRoutes(routes, {
      bindings: {
        'b-chair': { runnerType: 'claude', routeId: 'route-env-custom', modelId: 'new-model-2027' },
      },
    });
    assert.equal(sanitized[0].models['*'].upstreamModel, '*');

    // 异构溯源判定通配符模型
    const origin = inferOrigin('claude', 'new-model-2027', null, 'route-env-custom');
    assert.equal(origin.vendor, 'custom-vendor');
    assert.equal(origin.family, 'custom-family');

    // 端到端 checkModelConfig 校验通过，通配符在保存路径生效
    const envCfg = defaultsV2();
    envCfg.id = 'env-route-cfg';
    envCfg.configId = 'env-route-cfg';
    envCfg.routes = routes;
    for (const bKey of ['binding-host', 'binding-primary-chair', 'binding-verifier']) {
      envCfg.bindings[bKey].routeId = 'route-env-custom';
      envCfg.bindings[bKey].modelId = 'new-model-2027';
    }
    const validatedEnv = checkModelConfig(envCfg);
    assert.equal(validatedEnv.bindings['binding-verifier'].originVendor, 'custom-vendor');
    assert.equal(validatedEnv.bindings['binding-verifier'].modelFamily, 'custom-family');

    // 非法 schema 或破损 JSON 必须显式失败，严禁静默回退默认文件
    process.env.CLAUDE_ROUTES_JSON = '{"routes": "not-an-array"}';
    assert.throws(() => loadRegisteredRoutes(), /CLAUDE_ROUTES_JSON 格式错误：必须为包含 routes 数组的 JSON 对象/);

    process.env.CLAUDE_ROUTES_JSON = JSON.stringify([{ id: 'top-level-array' }]);
    assert.throws(() => loadRegisteredRoutes(), /CLAUDE_ROUTES_JSON 格式错误：必须为包含 routes 数组的 JSON 对象/);

    process.env.CLAUDE_ROUTES_JSON = '{"routes": [broken';
    assert.throws(() => loadRegisteredRoutes(), /CLAUDE_ROUTES_JSON 格式错误：JSON 解析失败/);
  } finally {
    if (previousJson === undefined) delete process.env.CLAUDE_ROUTES_JSON;
    else process.env.CLAUDE_ROUTES_JSON = previousJson;
  }
});

test('讨论组模型视图契约：锁定所有角色的 runner/model/effort/routeId 控件属性与 datalist ID', () => {
  const { db, models, online } = fixture();
  try {
    online(2);
    db.setMeta('discussion_execution_settings_v2', JSON.stringify({
      changeId: 'v2-active',
      active: defaultsV2(),
      pending: null,
      inventory: null,
      refresh: null,
    }));
    const html = String(discussionModelsBlock(models.info(), 'csrf'));
    for (const role of ROLES_V2) {
      assert.match(html, new RegExp(`name="${role.id}_runner"`), `缺少 ${role.id}_runner`);
      assert.match(html, new RegExp(`name="${role.id}_model"`), `缺少 ${role.id}_model`);
      assert.match(html, new RegExp(`name="${role.id}_effort"`), `缺少 ${role.id}_effort`);
      assert.match(html, new RegExp(`name="${role.id}_routeId"`), `缺少 ${role.id}_routeId`);
    }
    for (const rt of RUNNER_TYPES) {
      assert.match(html, new RegExp(`id="model-catalog-${rt}"`), `缺少 model-catalog-${rt}`);
    }
    assert.match(html, /id="model-catalog-route-route-deepseek-compat"/, '缺少兼容路由 datalist');
    assert.match(html, /id="model-catalog-route-route-opencode-compat"/, '缺少 OpenCode 兼容路由 datalist');
    assert.match(html, /value="deepseek-flash"/, '缺少 deepseek-flash 选项');
    assert.match(html, /value="deepseek-v4-pro"/, '缺少 deepseek-v4-pro 选项');
    assert.doesNotMatch(html, /<option value="\*"/, '通配符 * 严禁渲染为 datalist 选项');
    assert.match(html, /value="deepseek-chat"[^>]*>deepseek-chat（映射至 deepseek-flash）<\/option>/, '历史别名选项需展示映射提示');
    assert.doesNotMatch(html, /id="model-catalog-route-route-deepseek-compat"[^>]*data-efforts/, '兼容路由 datalist 不预置固定 data-efforts');
  } finally {
    db.close();
  }
});

test('前端 admin.js 精准校验思考强度下拉框，不误伤 runner/route 下拉框且支持 runner 联动', async () => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');

  const tr = {
    querySelector(sel) {
      if (sel === 'select[name$="_effort"]') return effortSelect;
      if (sel === 'select[name$="_runner"]') return runnerSelect;
      if (sel === 'select[name$="_routeId"]') return routeSelect;
      if (sel === 'select') return runnerSelect;
      return null;
    },
  };

  const createEl = (tag, attrs = {}, value = '') => {
    const listeners = {};
    const el = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      value,
      options: [],
      disabled: false,
      validityMessage: '',
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      closest(sel) { return sel === 'tr' ? tr : null; },
      addEventListener(evt, fn) {
        listeners[evt] = listeners[evt] || [];
        listeners[evt].push(fn);
      },
      fire(evt) {
        for (const fn of listeners[evt] || []) fn({ target: this });
      },
      setCustomValidity(msg) {
        this.validityMessage = msg || '';
      },
    };
    return el;
  };

  const runnerOptions = [
    { value: 'claude', disabled: false },
    { value: 'agy', disabled: false },
  ];
  const runnerSelect = createEl('select', { name: 'host_runner' }, 'claude');
  runnerSelect.options = runnerOptions;

  const input = createEl('input', { name: 'host_model', list: 'model-catalog-claude' }, 'claude-sonnet-5-5');

  const effortOptions = [
    { value: '', disabled: false },
    { value: 'low', disabled: false },
    { value: 'medium', disabled: false },
    { value: 'high', disabled: false },
    { value: 'max', disabled: false },
  ];
  const effortSelect = createEl('select', { name: 'host_effort' }, 'high');
  effortSelect.options = effortOptions;

  const routeSelect = createEl('select', { name: 'host_routeId' }, 'native');

  const catalogClaude = {
    options: [
      { value: 'claude-sonnet-5-5', dataset: { efforts: 'low,medium,high' } },
    ],
  };
  const catalogAgy = {
    options: [
      { value: 'gemini-3.8-flash-high', dataset: { efforts: 'high' } },
    ],
  };

  const catalogRouteDeepSeek = {
    options: [
      { value: 'deepseek-flash', dataset: { efforts: '' } },
      { value: 'deepseek-v4-pro', dataset: { efforts: '' } },
    ],
  };

  const document = {
    querySelector() { return null; },
    querySelectorAll(sel) {
      if (sel === '#discussion-models input[list]') return [input];
      return [];
    },
    getElementById(id) {
      if (id === 'model-catalog-claude') return catalogClaude;
      if (id === 'model-catalog-agy') return catalogAgy;
      if (id === 'model-catalog-route-route-deepseek-compat') return catalogRouteDeepSeek;
      return null;
    },
    addEventListener() {},
  };

  const script = readFileSync(new URL('../public/js/admin.js', import.meta.url), 'utf8');
  vm.runInNewContext(script, { document, console, window: {} });

  // 1. runnerSelect 绝不能被误判为不合规，其 options 也不应被禁用
  assert.equal(runnerSelect.validityMessage, '');
  assert.equal(runnerOptions.every((o) => !o.disabled), true);

  // 2. effortSelect 当前为 high，属于 low,medium,high，合规
  assert.equal(effortSelect.validityMessage, '');
  // max 不在 efforts 中，应被禁用；固定/无参数与 low,medium,high 不禁用
  assert.equal(effortOptions.find((o) => o.value === 'max').disabled, true);
  assert.equal(effortOptions.find((o) => o.value === '').disabled, false);
  assert.equal(effortOptions.find((o) => o.value === 'high').disabled, false);

  // 3. 用户修改 effort 为不支持的 max，触发拦截
  effortSelect.value = 'max';
  effortSelect.fire('change');
  assert.equal(effortSelect.validityMessage, '当前模型目录不支持该思考强度，请重新选择。');

  // 4. 用户切回固定/无参数，不再拦截
  effortSelect.value = '';
  effortSelect.fire('change');
  assert.equal(effortSelect.validityMessage, '');

  // 5. 切换 runner 为 agy：model input 的 list 联动更新，兼容路由禁用
  runnerSelect.value = 'agy';
  runnerSelect.fire('change');
  assert.equal(input.getAttribute('list'), 'model-catalog-agy');
  assert.equal(routeSelect.disabled, true);
  // C 状态决策核验：模型 claude-sonnet-5-5 未在 agy 目录中，前端按设计不拦截输入框（支持自定义/兼容路由模型），
  // efforts 解禁放宽，最终可用性统一交给后端执行器探针核验
  assert.equal(input.validityMessage, '');
  assert.equal(effortSelect.validityMessage, '');
  assert.equal(effortOptions.every((o) => !o.disabled), true);

  // 6. 切回 claude 并选择兼容路由：list 自动联动更新为对应兼容路由的 datalist
  runnerSelect.value = 'claude';
  runnerSelect.fire('change');
  assert.equal(input.getAttribute('list'), 'model-catalog-claude');
  assert.equal(routeSelect.disabled, false);

  routeSelect.value = 'route-deepseek-compat';
  routeSelect.fire('change');
  assert.equal(input.getAttribute('list'), 'model-catalog-route-route-deepseek-compat');
  // 切到无预置 data-efforts 的兼容路由 datalist：解禁全部 effort 选项并清除校验拦截（委托后端探针核验）
  assert.equal(effortSelect.validityMessage, '');
  assert.equal(effortOptions.every((o) => !o.disabled), true);

  // 切回直连 native：恢复为 model-catalog-claude
  routeSelect.value = 'native';
  routeSelect.fire('change');
  assert.equal(input.getAttribute('list'), 'model-catalog-claude');

  // 7. 视图漂移防护：若行内丢失 select[name$="_effort"]，触发 console.warn 显式报警而非静默失效
  const warnings = [];
  const fakeConsole = { warn: (...args) => warnings.push(args.join(' ')) };
  const orphanInput = createEl('input', { name: 'orphan_model', list: 'model-catalog-claude' }, 'claude-sonnet-5-5');
  const orphanTr = { querySelector: () => null };
  orphanInput.closest = () => orphanTr;
  const docWithOrphan = {
    querySelector() { return null; },
    querySelectorAll(sel) {
      if (sel === '#discussion-models input[list]') return [orphanInput];
      return [];
    },
    getElementById() { return catalogClaude; },
    addEventListener() {},
  };
  vm.runInNewContext(script, { document: docWithOrphan, console: fakeConsole, window: {} });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /讨论组模型行未找到匹配的思考强度下拉框/);
});

test('心跳宿主作用域白名单、预检保留、新旧混部防串题与后台展示口径', async () => {
  const db = openDb(':memory:');
  const app = buildApp({ db, config: { adminUser: 'admin', adminPassword: 'password-for-test', sessionSecret: 'secret', secureCookies: false,
    dbPath: ':memory:', workerToken: 'model-worker-token', publicUrl: 'https://reports.test' } });
  await app.ready();
  const headers = { authorization: 'Bearer model-worker-token' };
  const models = createDiscussionModels(db, { audit: () => {} });
  const beat = async (payload) => {
    const res = await app.inject({ method: 'POST', url: '/internal/worker/heartbeat', headers, payload });
    assert.equal(res.statusCode, 200);
    return JSON.parse(db.getMeta('worker_status'));
  };
  try {
    let st = await beat({
      version: '1.18.1', state: 'running', message: '讨论中', activity: { topic: 'topic-a', stage: 'r1' },
      modelConfig: { protocol: 2, hostModel: 'deepseek-v4.1-flash', hostEffort: 'high',
        actualHostModel: 'deepseek-v4.1-flash', active: 'cfg-1', defaultHostModel: 'claude-opus-5-5',
        hostScope: 'topic', hostModelSource: 'topic_frozen', actualHostTopic: 'topic-a', actualHostStage: 'r1' },
    });
    assert.equal(st.modelConfig.hostScope, 'topic');
    assert.equal(st.modelConfig.hostModelSource, 'topic_frozen');
    assert.equal(st.modelConfig.defaultHostModel, 'claude-opus-5-5');
    assert.equal(st.modelConfig.actualHostModel, 'deepseek-v4.1-flash');
    assert.equal(st.modelConfig.actualHostTopic, 'topic-a');
    assert.equal(st.modelConfig.actualHostStage, 'r1');
    let info = models.info();
    assert.equal(info.workerState, 'running');
    assert.equal(info.workerTopic, 'topic-a');
    assert.equal(info.workerStage, 'r1');

    // 新执行器预检早期（hostScope=topic 但 state=idle/无 activity）：清空会话字段但保留本议题 hostEffort。
    st = await beat({
      state: 'idle', message: '空闲，等待议题',
      modelConfig: { protocol: 2, hostModel: 'deepseek-v4.1-flash', hostEffort: 'high',
        actualHostModel: 'deepseek-v4.1-flash', active: 'cfg-1', defaultHostModel: 'claude-opus-5-5',
        hostScope: 'topic', hostModelSource: 'topic_frozen', actualHostTopic: 'topic-a', actualHostStage: 'r1' },
    });
    assert.equal(st.modelConfig.hostScope, 'topic');
    assert.equal(st.modelConfig.hostModel, 'deepseek-v4.1-flash');
    assert.equal(st.modelConfig.hostEffort, 'high');
    assert.equal(st.modelConfig.actualHostModel, '');
    assert.equal(st.modelConfig.actualHostTopic, '');
    assert.equal(st.modelConfig.actualHostStage, '');

    // 新执行器切题瞬间 activity.topic 与 actualHostTopic 不一致：清空 actualHostModel。
    st = await beat({
      state: 'running', activity: { topic: 'topic-b', stage: 'r1' },
      modelConfig: { protocol: 2, hostModel: 'deepseek-v4.1-flash', hostEffort: 'high',
        actualHostModel: 'deepseek-v4.1-flash', active: 'cfg-1', defaultHostModel: 'claude-opus-5-5',
        hostScope: 'topic', hostModelSource: 'topic_frozen', actualHostTopic: 'topic-a', actualHostStage: 'r1' },
    });
    assert.equal(st.modelConfig.actualHostModel, '');

    // 新执行器空闲：清理会话字段与思考强度。
    st = await beat({
      state: 'idle', message: '空闲，等待议题',
      modelConfig: { protocol: 2, hostModel: 'claude-opus-5-5', hostEffort: 'high',
        actualHostModel: 'deepseek-v4.1-flash', active: '', defaultHostModel: 'claude-opus-5-5',
        hostScope: 'idle', hostModelSource: 'deployment_default', actualHostTopic: 'topic-a', actualHostStage: 'r1' },
    });
    assert.equal(st.modelConfig.hostScope, 'idle');
    assert.equal(st.modelConfig.hostModel, 'claude-opus-5-5');
    assert.equal(st.modelConfig.hostEffort, '');
    assert.equal(st.modelConfig.actualHostModel, '');

    // 旧执行器（无 hostScope）：切题后连续多次携带上一议题 actualHostModel 也必须全部丢弃。
    for (const _ of [1, 2]) {
      st = await beat({
        state: 'running', activity: { topic: 'topic-b', stage: 'r1' },
        modelConfig: { protocol: 2, hostModel: 'claude-opus-5-5', hostEffort: '',
          actualHostModel: 'deepseek-v4.1-flash', active: '' },
      });
      assert.equal(st.modelConfig.hostScope, '');
      assert.equal(st.modelConfig.hostModelSource, '');
      assert.equal(st.modelConfig.actualHostModel, '');
    }

    // 非法枚举与超长字段按白名单裁剪。
    st = await beat({
      modelConfig: { protocol: 2, hostScope: 'evil', hostModelSource: 'evil',
        defaultHostModel: 'x'.repeat(120), actualHostModel: 'old-model' },
    });
    assert.equal(st.modelConfig.hostScope, '');
    assert.equal(st.modelConfig.hostModelSource, '');
    assert.equal(st.modelConfig.defaultHostModel.length, 80);
    assert.equal(st.modelConfig.actualHostModel, '');

    // 运行中后台展示：区分本次议题宿主、思考强度、来源与本次会话报告。
    await beat({
      version: '1.18.1', state: 'running', message: '讨论中：第 1 轮研讨', activity: { topic: 'topic-a', stage: 'r1' },
      modelConfig: { protocol: 2, hostModel: 'deepseek-v4.1-flash', hostEffort: 'high',
        actualHostModel: 'deepseek-v4.1-flash', active: 'cfg-1', defaultHostModel: 'claude-opus-5-5',
        hostScope: 'topic', hostModelSource: 'topic_frozen', actualHostTopic: 'topic-a', actualHostStage: 'r1' },
    });
    const login = await app.inject({ method: 'POST', url: '/admin/login', payload: { username: 'admin', password: 'password-for-test' } });
    const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
    const topicsPage = await app.inject({ url: '/admin/topics', cookies });
    assert.match(topicsPage.body, /本次议题宿主模型：deepseek-v4\.1-flash（议题冻结）/);
    assert.match(topicsPage.body, /思考强度：high/);
    assert.match(topicsPage.body, /本次会话报告：deepseek-v4\.1-flash/);

    // v2 设置页只读说明区分冻结模板、部署默认与运行中议题。
    db.setMeta('discussion_execution_settings_v2', JSON.stringify({
      changeId: 'v2-display', active: defaultsV2(), pending: null, inventory: null, refresh: null,
    }));
    const settingsPage = await app.inject({ url: '/admin/settings', cookies });
    assert.match(settingsPage.body, /上方配置为新建议题冻结模板/);
    assert.match(settingsPage.body, /执行器部署默认宿主模型：claude-opus-5-5/);
    assert.match(settingsPage.body, /运行中议题当前宿主：deepseek-v4\.1-flash（议题冻结） · 思考强度 high/);
    assert.match(settingsPage.body, /本次会话报告：deepseek-v4\.1-flash/);

    // 空闲态与旧版执行器不展示历史会话模型。
    db.setMeta('worker_status', JSON.stringify({
      at: new Date().toISOString(), state: 'idle', activity: null,
      modelConfig: { protocol: 2, hostScope: 'idle', hostModel: 'claude-opus-5-5', hostEffort: 'high',
        hostModelSource: 'topic_frozen', defaultHostModel: 'claude-opus-5-5', actualHostModel: 'stale-idle-model',
        actualHostTopic: 'old', actualHostStage: 'r1' },
    }));
    let html = String(discussionModelsBlock(models.info(), 'csrf'));
    assert.ok(!html.includes('stale-idle-model'));
    assert.match(html, /部署默认宿主模型：claude-opus-5-5/);
    assert.match(html, /空闲时不显示上次会话/);
    db.setMeta('worker_status', JSON.stringify({
      at: new Date().toISOString(), state: 'running', activity: { topic: 'topic-a', stage: 'r1' },
      modelConfig: { protocol: 2, hostModel: 'claude-opus-5-5', actualHostModel: 'legacy-stale-model' },
    }));
    html = String(discussionModelsBlock(models.info(), 'csrf'));
    assert.ok(!html.includes('legacy-stale-model'));
    assert.match(html, /部署默认宿主模型（旧版执行器）/);
    assert.match(html, /旧版执行器未上报宿主作用域/);
    const legacyPage = await app.inject({ url: '/admin/topics', cookies });
    assert.match(legacyPage.body, /部署默认宿主模型（旧版执行器）/);
    assert.ok(!legacyPage.body.includes('legacy-stale-model'));
  } finally { await app.close(); db.close(); }

  const v1 = fixture();
  try {
    v1.online(2);
    v1.db.setMeta('worker_status', JSON.stringify({
      at: new Date().toISOString(), state: 'running', activity: { topic: 'v1-topic', stage: 'draft' },
      modelConfig: { protocol: 2, hostScope: 'topic', hostModel: 'deepseek-v4.1-flash', hostEffort: 'high',
        hostModelSource: 'topic_frozen', defaultHostModel: 'claude-opus-5-5', actualHostModel: 'deepseek-v4.1-flash',
        actualHostTopic: 'v1-topic', actualHostStage: 'draft' },
    }));
    const runningHtml = String(discussionModelsBlock(v1.models.info(), 'csrf'));
    assert.match(runningHtml, /宿主会话（只读）/);
    assert.match(runningHtml, /部署默认宿主模型：claude-opus-5-5/);
    assert.match(runningHtml, /当前运行议题宿主：deepseek-v4\.1-flash（议题冻结）/);
    assert.match(runningHtml, /本次会话报告：deepseek-v4\.1-flash/);
    v1.db.setMeta('worker_status', JSON.stringify({
      at: new Date().toISOString(), state: 'idle', activity: null,
      modelConfig: { protocol: 2, hostModel: 'claude-opus-5-5', actualHostModel: 'legacy-v1-stale' },
    }));
    const legacyHtml = String(discussionModelsBlock(v1.models.info(), 'csrf'));
    assert.match(legacyHtml, /部署默认宿主模型：claude-opus-5-5/);
    assert.match(legacyHtml, /旧版执行器：不显示未绑定作用域的最近会话模型/);
    assert.ok(!legacyHtml.includes('legacy-v1-stale'));
  } finally { v1.db.close(); }
});

test('部署默认宿主模型留空时后台保留空值语义，不把议题冻结模型误标为部署默认', async () => {
  const db = openDb(':memory:');
  const app = buildApp({ db, config: { adminUser: 'admin', adminPassword: 'password-for-test', sessionSecret: 'secret', secureCookies: false,
    dbPath: ':memory:', workerToken: 'model-worker-token', publicUrl: 'https://reports.test' } });
  await app.ready();
  const headers = { authorization: 'Bearer model-worker-token' };
  const beat = async (payload) => {
    const res = await app.inject({ method: 'POST', url: '/internal/worker/heartbeat', headers, payload });
    assert.equal(res.statusCode, 200);
    return JSON.parse(db.getMeta('worker_status'));
  };
  try {
    db.setMeta('discussion_execution_settings_v2', JSON.stringify({
      changeId: 'v2-empty-default', active: defaultsV2(), pending: null, inventory: null, refresh: null,
    }));
    await beat({
      version: '1.18.1', state: 'running', message: '讨论中：第 1 轮研讨', activity: { topic: 'topic-a', stage: 'r1' },
      modelConfig: { protocol: 2, hostModel: 'deepseek-v4.1-flash', hostEffort: 'high',
        actualHostModel: 'deepseek-v4.1-flash', active: 'cfg-empty', defaultHostModel: '',
        hostScope: 'topic', hostModelSource: 'topic_frozen', actualHostTopic: 'topic-a', actualHostStage: 'r1' },
    });
    const login = await app.inject({ method: 'POST', url: '/admin/login', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'username=admin&password=password-for-test' });
    const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
    const settings = await app.inject({ url: '/admin/settings', cookies });
    assert.equal(settings.statusCode, 200);
    assert.match(settings.body, /执行器部署默认宿主模型：未固定，沿用 CLI 默认/);
    assert.doesNotMatch(settings.body, /执行器部署默认宿主模型：deepseek-v4\.1-flash/);
    assert.match(settings.body, /运行中议题当前宿主：deepseek-v4\.1-flash（议题冻结） · 思考强度 high/);
    assert.match(settings.body, /本次会话报告：deepseek-v4\.1-flash/);
    const runningTopics = await app.inject({ url: '/admin/topics', cookies });
    assert.match(runningTopics.body, /本次议题宿主模型：deepseek-v4\.1-flash（议题冻结）/);

    // 预检早期：已绑定议题作用域但 state=idle、无 activity；仅展示部署默认，不能用冻结模型充当默认。
    await beat({
      version: '1.18.1', state: 'idle', message: '空闲，等待议题', activity: null,
      modelConfig: { protocol: 2, hostModel: 'deepseek-v4.1-flash', hostEffort: 'high',
        actualHostModel: 'deepseek-v4.1-flash', active: 'cfg-empty', defaultHostModel: '',
        hostScope: 'topic', hostModelSource: 'topic_frozen', actualHostTopic: 'topic-a', actualHostStage: 'r1' },
    });
    const preflightTopics = await app.inject({ url: '/admin/topics', cookies });
    assert.match(preflightTopics.body, /部署默认宿主模型：未固定，沿用 CLI 默认/);
    assert.doesNotMatch(preflightTopics.body, /部署默认宿主模型：deepseek-v4\.1-flash/);
    assert.ok(!preflightTopics.body.includes('本次议题宿主模型：deepseek-v4.1-flash'));
    const preflightSettings = await app.inject({ url: '/admin/settings', cookies });
    assert.match(preflightSettings.body, /执行器部署默认宿主模型：未固定，沿用 CLI 默认/);
    assert.doesNotMatch(preflightSettings.body, /执行器部署默认宿主模型：deepseek-v4\.1-flash/);
    assert.match(preflightSettings.body, /当前无运行中的讨论议题，空闲时不显示上次会话/);
  } finally { await app.close(); db.close(); }
});

test('智谱官方路由的端点在站点和调度器上判定一致，漂移只影响该路由', () => {
  const registered = loadRegisteredRoutes();
  const official = registered.find(r => r.id === 'route-zhipu-compat');
  assert.ok(official);
  assert.equal(official.credentialRef, 'cred-zhipu-compat');
  assert.equal(official.originAssurance, 'approved-route');
  assert.ok(Object.keys(official.models).length > 0);
  assert.ok(!Object.hasOwn(official.models, '*'));
  const accepted = ['https://open.bigmodel.cn/api/anthropic', 'HTTPS://OPEN.BIGMODEL.CN:443/api/anthropic/'];
  const rejected = [
    'http://open.bigmodel.cn/api/anthropic', 'https://open.bigmodel.cn:444/api/anthropic',
    'https://other.invalid/api/anthropic', 'https://open.bigmodel.cn/API/anthropic',
    'https://user@open.bigmodel.cn/api/anthropic', 'https://open.bigmodel.cn/api/anthropic?type=2',
    'https://open.bigmodel.cn/api/anthropic#fragment', 'https://open.bigmodel.cn/x/../api/anthropic',
    'https://open.bigmodel.cn/api/anthropic?', 'https://open.bigmodel.cn/api/anthropic#',
  ];
  const routes = [...accepted, ...rejected].map(endpoint => ({ ...official, endpoint }));
  const expected = routes.map(r => accepted.includes(r.endpoint));
  const site = routes.map(route => {
    const [other, checked] = validateCompatibleRoutes([registered.find(r => r.id === 'native'), route]);
    assert.equal(other.endpointDrifted, undefined);
    return !checked.endpointDrifted;
  });
  assert.deepEqual(site, expected);
  const check = spawnSync('python3', ['-B', '-c',
    'import sys,json; from discuss.worker import is_official_zhipu_route; print(json.dumps([is_official_zhipu_route(r) for r in json.load(sys.stdin)]))'],
    { input: JSON.stringify(routes), encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(JSON.parse(check.stdout), expected);
});

test('智谱兼容路由只接纳显式模型并沿用来源、核验席与独立终审约束', () => {
  const config = defaultsV2();
  for (const b of Object.values(config.bindings)) {
    if (b.runnerType === 'claude') Object.assign(b, { routeId: 'route-zhipu-compat', modelId: 'glm-5.4' });
  }
  const checked = checkModelConfig(config);
  const verifier = checked.bindings['binding-verifier'];
  assert.equal(verifier.canonicalOriginKey, 'zhipu:glm');
  assert.equal(verifier.votingPolicy, 'ordinary_required');
  assert.equal(checked.bindings[checked.finalReview.bindingRef].canonicalOriginKey, 'openai:gpt');
  config.bindings['binding-verifier'].modelId = 'glm-unknown';
  assert.throws(() => checkModelConfig(config), /未包含模型|未覆盖模型/);
});

test('智谱端点漂移禁止保存及解读，设置页禁用并告警，其他路由仍可保存或重置', () => {
  const old = process.env.CLAUDE_ROUTES_JSON;
  const routes = loadRegisteredRoutes();
  const frozen = defaultsV2();
  const active = defaultsV2();
  const id = 'route-zhipu-compat';
  for (const b of Object.values(active.bindings)) {
    if (b.runnerType === 'claude') Object.assign(b, { routeId: id, modelId: 'glm-5.4' });
  }
  const checked = checkModelConfig(active);
  routes.find(r => r.id === id).endpoint = 'https://gateway.invalid';
  process.env.CLAUDE_ROUTES_JSON = JSON.stringify({ routes });
  try {
    assert.doesNotThrow(() => checkModelConfig(frozen));
    assert.equal(inferOrigin('claude', 'glm-5.4', null, id).assurance, 'unknown');
    const options = resolveInterpretationRunners({
      discussionModels: { info: () => ({ active: checked }) }, worker: { agents: { claude: '2.1' } },
    });
    const claude = options.find(o => o.runnerType === 'claude');
    assert.equal(claude.enabled, false);
    assert.match(claude.reason, /智谱官方路由端点已漂移/);
    for (const [routeId, model] of [[id, 'glm-5.4'], ['native', 'claude-sonnet-5-5'],
      ['route-deepseek-compat', 'deepseek-v4-pro'], ['route-opencode-compat', 'glm-5.3'], [null, null]]) {
      const { db, models, online } = fixture();
      try {
        online(2);
        const form = { protocol: 2, routeId, host_model: model, 'primary-chair_model': model, verifier_model: model };
        if (routeId === id) {
          assert.throws(() => models.save(form, 'admin'), /智谱官方路由端点已漂移/);
          const info = models.info();
          assert.equal(info.registeredRoutes.find(r => r.id === id).endpointDrifted, true);
          const html = String(discussionModelsBlock({ ...info, active: checked }, 'csrf'));
          assert.match(html, /value="route-zhipu-compat"\s+disabled/);
          assert.match(html, /智谱官方路由端点已漂移，该路由已停用/);
        } else {
          assert.doesNotThrow(() => models.save(form, 'admin', { reset: !routeId }));
        }
      } finally { db.close(); }
    }
  } finally {
    if (old === undefined) delete process.env.CLAUDE_ROUTES_JSON;
    else process.env.CLAUDE_ROUTES_JSON = old;
  }
});
