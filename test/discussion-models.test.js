import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createDiscussionModels, MODEL_ROWS, cleanModelInventory } from '../src/services/discussion-models.js';
import { buildApp } from '../src/app.js';
import { discussionModelsBlock } from '../src/views/discussion-models.js';

function fixture() {
  const db = openDb(':memory:');
  const events = [];
  const models = createDiscussionModels(db, { audit: (...args) => events.push(args) });
  const online = () => db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), modelConfig: { protocol: 1 } }));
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
    const cleaned = cleanModelInventory({ secret: 'TOKEN', providers: { codex: { account: '<script>x</script>', token: 'TOKEN', status: 'ok',
      models: [{ id: 'gpt-6-sol', name: 'name', apiKey: 'TOKEN', efforts: ['high', 'ultra'] }, { id: 'bad;cmd' }] } } });
    assert.ok(!JSON.stringify(cleaned).includes('TOKEN'));
    assert.deepEqual(cleaned.providers.codex.models[0].efforts, ['high']);
    assert.equal(cleaned.providers.codex.models.length, 1);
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
    assert.match(page.body, /console.cloud.google.com\/billing/); assert.match(page.body, /赠金余额暂不支持自动查询/);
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

test('部署默认主主持变化后旧有效版本、待校验版本及议题快照仍可读，重新保存才采用新默认', () => {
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

test('站点模型默认值与随部署安装的职责清单及锁定依赖保持一致', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const packed = JSON.parse(readFileSync(new URL('../discuss/council-seats.default.json', import.meta.url), 'utf8'));
  assert.deepEqual(packed.seats.map(({id, provider, model, effort}) => ({id, provider, model, effort})),
    MODEL_ROWS.slice(0, 5).map(({id, provider, model, effort}) => ({id, provider, model, effort})));
  if (process.env.DISCUSSION_GROUP_DIR) {
    assert.deepEqual(packed, JSON.parse(readFileSync(join(process.env.DISCUSSION_GROUP_DIR, '.claude/council-seats.json'), 'utf8')));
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
    assert.equal(db.getMeta('schema_version'), '20');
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
