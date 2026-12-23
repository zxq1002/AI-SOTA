// 科技资讯翻译解读：原文 URL 规范化、来源提取、站内共用发布校验、Runner 白名单与 v28 迁移
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import {
  normalizeSourceUrl, isPublicHttpsUrl, extractReportSourceUrl,
} from '../src/lib/source-url.js';
import { validateInterpretationOutput, getInterpretationFormatSpec } from '../src/services/report-publish.js';
import { checkModelConfig, defaultsV2, resolveInterpretationRunners } from '../src/services/discussion-models.js';
import { createTopicStore } from '../src/services/topics.js';
import { buildApp } from '../src/app.js';
import { maskEmail } from '../src/lib/mailer.js';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

test('原文 URL 规范化：只放行公开 HTTPS，移除 fragment 与追踪参数并稳定排序', () => {
  assert.equal(normalizeSourceUrl('https://Example.com/a/?utm_source=x&b=2&a=1#frag'), 'https://example.com/a?a=1&b=2');
  assert.equal(normalizeSourceUrl('https://example.com/a?part=z&mode=1&part=a'), 'https://example.com/a?mode=1&part=z&part=a');
  assert.equal(normalizeSourceUrl('http://example.com/a'), '');
  assert.equal(normalizeSourceUrl('https://127.0.0.1/a'), '');
  assert.equal(normalizeSourceUrl('https://localhost/a'), '');
  assert.equal(normalizeSourceUrl('https://example.internal/a'), '');
  assert.equal(normalizeSourceUrl('https://user:pass@example.com/a'), '');
  assert.equal(normalizeSourceUrl('https://example.com:8443/a'), '');
  assert.equal(isPublicHttpsUrl('https://example.com/a'), true);
  assert.equal(isPublicHttpsUrl('ftp://example.com/a'), false);
});

test('从报告文首唯一识别原文出处；多候选或私密地址保持空', () => {
  assert.equal(extractReportSourceUrl('# 标题\n\n> 原文：https://example.com/a?utm_source=x\n\n正文'), 'https://example.com/a');
  assert.equal(extractReportSourceUrl('> https://a.example.com/x\n> https://b.example.com/y'), '');
  assert.equal(extractReportSourceUrl('# 标题\n\n正文没有原文链接'), '');
  assert.equal(extractReportSourceUrl('> https://10.0.0.1/x'), '');
});

test('站内权威校验：英文要求严格配对，中文拒绝双语围栏与无实质中文正文', () => {
  const spec = getInterpretationFormatSpec();
  assert.equal(spec.category, 'interpretation');
  assert.ok(spec.spec_markdown.length > 0);
  const en = '# 导读\n\n```en\nEnglish body\n```\n\n```zh\n中文正文\n```\n';
  assert.equal(validateInterpretationOutput(en, 'en').ok, true);
  const broken = '# 导读\n\n```en\nEnglish body\n```\n\n中文正文\n';
  assert.equal(validateInterpretationOutput(broken, 'en').ok, false);
  const zh = '# 中文解读\n\n' + '这是中文正文。'.repeat(30);
  assert.equal(validateInterpretationOutput(zh, 'zh').ok, true);
  assert.equal(validateInterpretationOutput(en, 'zh').ok, false);
  assert.equal(validateInterpretationOutput('English only text '.repeat(30), 'zh').ok, false);
  assert.equal(validateInterpretationOutput(zh, 'xx').ok, false);
});

test('v28 迁移新增翻译解读来源列与局部索引', () => {
  const db = openDb(':memory:');
  const cols = (table) => db.raw.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  assert.ok(cols('topics').includes('source_url_norm'));
  assert.ok(cols('topics').includes('source_item_key'));
  assert.ok(cols('topics').includes('runner_type'));
  assert.ok(cols('topics').includes('runner_snapshot'));
  assert.ok(cols('reports').includes('source_url_norm'));
  db.close();
});

test('审批 Runner 白名单：四家来自生效配置或已认证盘点，未安装 CLI 被禁用', () => {
  const discussionModels = {
    info: () => ({
      active: { protocol: 1, id: 'default', rows: [
        { id: 'primary-chair', provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high' },
        { id: 'skeptic', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
        { id: 'advisor', provider: 'agy', model: 'gemini-3.8-flash-high', effort: 'high' },
      ] },
      inventory: { providers: {
        claude: { status: 'ok', stale: false, models: [{ id: 'claude-sonnet-5-5', efforts: ['high'] }] },
        codex: { status: 'ok', stale: false, models: [{ id: 'gpt-6.1-sol', efforts: ['high'] }] },
        agy: { status: 'ok', stale: false, models: [{ id: 'gemini-3.8-flash-high', efforts: ['high'] }] },
        opencode: { status: 'ok', stale: false, models: [{ id: 'opencode-go/glm-5.3', efforts: ['high'] }] },
      } },
    }),
  };
  const worker = { agents: { claude: '2.1', codex: '0.16', agy: '1.3', opencode: '1.2' } };
  const list = resolveInterpretationRunners({ discussionModels, worker });
  assert.deepEqual(list.map((x) => x.runnerType).sort(), ['agy', 'claude', 'codex', 'opencode']);
  const opencode = list.find((x) => x.runnerType === 'opencode');
  assert.equal(opencode.enabled, true);
  assert.equal(opencode.binding.modelFamily, 'glm');
  assert.equal(opencode.binding.originVendor, 'zhipu');
  assert.equal(opencode.binding.modelId, 'opencode-go/glm-5.3');
  const noCli = resolveInterpretationRunners({ discussionModels, worker: { agents: { ...worker.agents, codex: '未安装' } } });
  assert.equal(noCli.find((x) => x.runnerType === 'codex').enabled, false);
});

test('去重查询在空库首次提交时不会因 JOIN 同名列报错，并拦截同源活跃任务', () => {
  const db = openDb(':memory:');
  const topics = createTopicStore(db, { audit: () => {}, discussionModels: null });
  assert.equal(topics.findInterpretationDuplicate({ sourceUrlNorm: 'https://example.com/a', sourceItemKey: 'brief#1' }), null);
  const created = topics.createInterpretation({
    title: '解读', email: 'a@example.com', sourceUrl: 'https://example.com/a',
    sourceUrlNorm: 'https://example.com/a', sourceItemKey: 'brief#1',
    sourceSnapshot: { briefingSlug: 'brief', itemId: '1' },
  });
  assert.ok(created.topic.id);
  // 未校验申请不跨邮箱锁死文章
  assert.equal(topics.findInterpretationDuplicate({ sourceUrlNorm: 'https://example.com/a', sourceItemKey: 'brief#1' }), null);
  db.run("UPDATE topics SET status = 'pending' WHERE id = :id", { id: created.topic.id });
  const dup = topics.findInterpretationDuplicate({ sourceUrlNorm: 'https://example.com/a', sourceItemKey: 'brief#1' });
  assert.equal(dup.kind, 'active_hidden');
  db.close();
});

test('验证码错误计次在事务内持久化，用尽后锁定', () => {
  const db = openDb(':memory:');
  const topics = createTopicStore(db, { audit: () => {}, discussionModels: null });
  const created = topics.create({ title: '议题', body: '说明', email: 'b@example.com', publicBaseUrl: 'https://reports.test' });
  const pid = created.topic.public_id;
  const wrong = created.verifyCode === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) {
    assert.throws(() => topics.verifyByCode(pid, wrong), (e) => e.status === 400);
  }
  assert.equal(db.get('SELECT verify_attempts FROM topics WHERE public_id = :pid', { pid }).verify_attempts, 5);
  assert.throws(() => topics.verifyByCode(pid, created.verifyCode), (e) => e.status === 429);
  db.close();
});

test('首次模型盘点前，缺少执行器心跳版本的原生 Runner 不得进入审批', () => {
  const active = { protocol: 2, id: 'cfg', bindings: {
    b1: { runnerType: 'claude', modelId: 'claude-sonnet-5-5', effort: 'high', routeId: 'native', routeRevision: '1' },
  }, council: { seats: [{ id: 'primary-chair', bindingRef: 'b1' }] }, host: { bindingRef: 'b1' }, finalReview: { bindingRef: 'b1' }, routes: [] };
  const discussionModels = { info: () => ({ active, inventory: null }) };
  const none = resolveInterpretationRunners({ discussionModels, worker: null });
  assert.equal(none.find((x) => x.runnerType === 'claude').enabled, false);
  assert.match(none.find((x) => x.runnerType === 'claude').reason, /尚未上报该 CLI 的有效版本/);
  const reported = resolveInterpretationRunners({ discussionModels, worker: { agents: { claude: '2.1' } } });
  assert.equal(reported.find((x) => x.runnerType === 'claude').enabled, true);
  // 审批与重排都经过同一份 runnerOptions：缺心跳版本时不得放行从未上报可用的 Runner。
  const db = openDb(':memory:');
  const audit = [];
  const topics = createTopicStore(db, { audit: (...args) => audit.push(args), discussionModels });
  const created = topics.createInterpretation({
    title: '解读', email: 'gate@example.com', sourceUrl: 'https://example.com/gate',
    sourceUrlNorm: 'https://example.com/gate', sourceItemKey: 'brief#gate', sourceSnapshot: { briefingSlug: 'brief', itemId: 'gate' },
  });
  db.run("UPDATE topics SET status = 'pending' WHERE id = :id", { id: created.topic.id });
  assert.throws(() => topics.approve(created.topic.id, 'admin', { runner: 'claude', runnerOptions: none }), /尚未上报/);
  db.run("UPDATE topics SET status = 'failed' WHERE id = :id", { id: created.topic.id });
  assert.throws(() => topics.requeue(created.topic.id, 'admin', '', { runner: 'claude', runnerOptions: none }), /尚未上报/);
  const codexOption = { runnerType: 'codex', enabled: true, reason: '', binding: {
    runnerType: 'codex', modelId: 'gpt-6.1-sol', effort: 'high', routeId: 'native', routeRevision: '1',
    originVendor: 'openai', modelFamily: 'gpt', canonicalOriginKey: 'openai:gpt', originAssurance: 'approved-route', route: null,
  } };
  const retried = topics.requeue(created.topic.id, 'admin', '', { runner: 'codex', runnerOptions: [codexOption] });
  assert.equal(retried.runner_type, 'codex', '失败/取消后重新排队可改选 Runner');
  assert.equal(JSON.parse(retried.runner_snapshot).modelId, 'gpt-6.1-sol');
  db.close();
});

test('领取协议分流：协议不兼容空队列 409，执行器未就绪保持空任务，新执行器仍可领取解读', () => {
  const db = openDb(':memory:');
  const discussionModels = {
    active: () => ({ protocol: 2, id: 'cfg', bindings: {}, council: { seats: [] }, host: {}, finalReview: {} }),
    snapshot: () => ({}), info: () => ({}),
  };
  const topics = createTopicStore(db, { audit: () => {}, discussionModels });
  assert.throws(() => topics.claim({ protocolIncompatible: true }), (e) => e.status === 409 && /协议/.test(e.message));
  assert.equal(topics.claim({ protocolIncompatible: true, councilReady: false }), null, '执行器未就绪优先返回空任务');
  assert.throws(() => topics.claim({ needsRevalidation: true }), (e) => e.status === 409 && /账号或认证环境已变化/.test(e.message));
  const created = topics.createInterpretation({
    title: '解读', email: 'a@example.com', sourceUrl: 'https://example.com/a',
    sourceUrlNorm: 'https://example.com/a', sourceItemKey: 'brief#1', sourceSnapshot: { briefingSlug: 'brief', itemId: '1' },
  });
  db.run("UPDATE topics SET status = 'queued', queued_at = datetime('now'), runner_type = 'claude', runner_snapshot = :snap WHERE id = :id",
    { id: created.topic.id, snap: JSON.stringify({ runnerType: 'claude', modelId: 'claude-sonnet-5-5', routeId: 'native' }) });
  const claimed = topics.claim({ interpretationProtocol: 1, protocolIncompatible: true,
    readiness: { runners: { claude: true }, claudeNativeLoggedIn: true } });
  assert.equal(claimed.topic.id, created.topic.id, '新执行器不受 Council 协议不兼容阻断，应领取就绪的解读任务');
  db.close();
});

test('来源键去重不依赖报告当前分类：改分类后仍凭已落库来源键拦截', () => {
  const db = openDb(':memory:');
  const topics = createTopicStore(db, { audit: () => {}, discussionModels: null });
  db.run(`INSERT INTO reports(slug, short_code, source_key, title, category, tags, status, visibility, source_url_norm, created_at, updated_at)
    VALUES('changed', 'sc', 'changed', '改分类报告', 'discussion', '[]', 'published', 'public', 'https://example.com/a', '2026-12-06', '2026-12-06')`);
  const dup = topics.findInterpretationDuplicate({ sourceUrlNorm: 'https://example.com/a' });
  assert.equal(dup.kind, 'published');
  assert.equal(dup.slug, 'changed');
  db.close();
});

test('解读任务仍有关联待审草稿时拒绝删除，丢弃草稿后放行', () => {
  const db = openDb(':memory:');
  const topics = createTopicStore(db, { audit: () => {}, discussionModels: null });
  const created = topics.createInterpretation({
    title: '解读', email: 'remove@example.com', sourceUrl: 'https://example.com/remove',
    sourceUrlNorm: 'https://example.com/remove', sourceItemKey: 'brief#remove', sourceSnapshot: { briefingSlug: 'brief', itemId: 'remove' },
  });
  db.run("UPDATE topics SET status = 'completed' WHERE id = :id", { id: created.topic.id });
  db.run(`INSERT INTO drafts(id, source_name, raw, meta, target_report_id, origin, created_at, updated_at, created_by)
    VALUES('draft-x', 'x.md', '# x', :meta, NULL, 'topic', '2026-12-06', '2026-12-06', 'worker:interpretation')`,
  { meta: JSON.stringify({ topicId: created.topic.id, topicPublicId: created.topic.public_id, topicKind: 'interpretation' }) });
  assert.throws(() => topics.remove(created.topic.id, 'admin'), /关联待审草稿/);
  db.run("DELETE FROM drafts WHERE id = 'draft-x'");
  topics.remove(created.topic.id, 'admin');
  assert.equal(topics.get(created.topic.id), null);
  db.close();
});

test('站内解读 complete：格式不通过 422 不建稿，通过后完成并生成待审草稿', async () => {
  const db = openDb(':memory:');
  const app = buildApp({ db, config: {
    adminUser: 'admin', adminPassword: 'password-for-test', sessionSecret: 'secret', secureCookies: false,
    dbPath: ':memory:', workerToken: 'worker-token', publicUrl: 'https://reports.test',
  } });
  await app.ready();
  const worker = { authorization: 'Bearer worker-token' };
  try {
    const created = app.topics.createInterpretation({
      title: '资讯解读', email: 'interp@example.com', sourceUrl: 'https://example.com/article',
      sourceUrlNorm: 'https://example.com/article', sourceItemKey: 'brief#item-1',
      sourceSnapshot: { briefingSlug: 'brief', itemId: 'item-1', briefingTitle: '简报' },
    });
    const id = created.topic.id;
    db.run("UPDATE topics SET status = 'queued', queued_at = datetime('now'), runner_type = 'claude', runner_snapshot = :snap WHERE id = :id",
      { id, snap: JSON.stringify({ runnerType: 'claude', modelId: 'claude-sonnet-5-5', routeId: 'native' }) });
    const claimRes = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: worker, payload: {
      modelConfigProtocol: 2, interpretationProtocol: 1,
      readiness: { runners: { claude: true }, claudeNativeLoggedIn: true },
    } });
    assert.equal(claimRes.statusCode, 200, claimRes.body);
    const claim = claimRes.json();
    assert.equal(claim.topic.kind, 'interpretation');
    assert.equal(claim.topic.interpretation.sourceUrlNorm, 'https://example.com/article');
    const invalid = await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/complete`, headers: worker, payload: {
      markdown: '```en\nEnglish only\n```\n\n中文', sourceLang: 'en',
      generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken,
    } });
    assert.equal(invalid.statusCode, 422);
    assert.equal(invalid.json().code, 'INTERPRETATION_FORMAT_INVALID');
    assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0, '权威校验失败不得建稿');
    assert.equal(app.topics.get(id).status, 'discussing', '失败后任务保持 discussing 可重交');
    const valid = await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/complete`, headers: worker, payload: {
      markdown: '# 中文解读\n\n' + '这是中文解读正文。'.repeat(30), sourceLang: 'zh',
      generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken,
    } });
    assert.equal(valid.statusCode, 200, valid.body);
    assert.equal(valid.json().status, 'completed');
    assert.ok(valid.json().draftId);
    const draft = db.get('SELECT * FROM drafts WHERE id = :id', { id: valid.json().draftId });
    const meta = JSON.parse(draft.meta);
    assert.equal(meta.topicKind, 'interpretation');
    assert.equal(meta.interpretationSourceUrlNorm, 'https://example.com/article');
    assert.equal(draft.target_report_id, null, '解读任务来源草稿固定新建报告');
    assert.equal(app.topics.findInterpretationDuplicate({ sourceUrlNorm: 'https://example.com/article' }).kind, 'draft_pending');
  } finally {
    await app.close();
    db.close();
  }
});

test('生效 v2 的 OpenCode 绑定返回带命名空间的派发模型', () => {
  const discussionModels = {
    info: () => ({
      active: {
        protocol: 2, id: 'cfg',
        bindings: { b1: { runnerType: 'opencode', modelId: 'glm-5.3', effort: 'high', upstreamProviderId: 'opencode-go' } },
        council: { seats: [{ id: 'primary-chair', bindingRef: 'b1' }] },
        host: { bindingRef: 'b1' }, finalReview: { bindingRef: 'b1' }, routes: [],
      },
      inventory: { providers: { opencode: { status: 'ok', stale: false, models: [{ id: 'opencode-go/glm-5.3' }] } } },
    }),
  };
  const worker = { agents: { claude: '1', codex: '1', agy: '1', opencode: '1' } };
  const oc = resolveInterpretationRunners({ discussionModels, worker }).find((x) => x.runnerType === 'opencode');
  assert.equal(oc.enabled, true);
  assert.equal(oc.binding.modelId, 'opencode-go/glm-5.3');
  assert.equal(oc.binding.modelFamily, 'glm');
  assert.equal(oc.binding.originVendor, 'zhipu');
});

test('Council 席位绑定 GLM Coding Plan 时，翻译解读的 OpenCode Runner 沿用该席位绑定', () => {
  const discussionModels = {
    info: () => ({
      active: {
        protocol: 2, id: 'cfg',
        bindings: { b1: { runnerType: 'opencode', modelId: 'zhipuai-coding-plan/glm-5.4', effort: null, upstreamProviderId: 'zhipuai-coding-plan' } },
        council: { seats: [{ id: 'advisor', bindingRef: 'b1' }] },
        host: { bindingRef: 'host-binding' }, finalReview: { bindingRef: 'review-binding' }, routes: [],
      },
      // 目录首条是 OpenCode Go 机型：生效配置里已有 OpenCode 席位时不得回落到目录顺序
      inventory: { providers: { opencode: { status: 'ok', stale: false, models: [{ id: 'opencode-go/kimi-k3' }, { id: 'zhipuai-coding-plan/glm-5.4' }] } } },
    }),
  };
  const worker = { agents: { claude: '1', codex: '1', agy: '1', opencode: '1' } };
  const oc = resolveInterpretationRunners({ discussionModels, worker }).find((x) => x.runnerType === 'opencode');
  assert.equal(oc.enabled, true);
  assert.equal(oc.source, 'active');
  assert.equal(oc.binding.modelId, 'zhipuai-coding-plan/glm-5.4');
  assert.equal(oc.binding.effort, null);
  assert.equal(oc.binding.originVendor, 'zhipu');
  assert.equal(oc.binding.modelFamily, 'glm');
  assert.equal(oc.binding.canonicalOriginKey, 'zhipu:glm');
});

test('未分配 OpenCode 席位时，审批 Runner 优先使用 CLI 默认模型而不是目录首条', () => {
  const worker = { agents: { claude: '1', codex: '1', agy: '1', opencode: '1' } };
  const info = (opencode) => ({
    active: null,
    inventory: { providers: { opencode: { status: 'ok', stale: false, ...opencode } } },
  });
  const models = [{ id: 'opencode-go/beam-contributor', efforts: [] }, { id: 'opencode-go/deepseek-v4.1-flash', efforts: [] }];

  // 目录首条是 Beam Contributor，但 OpenCode 默认模型为 DeepSeek；目录未声明档位时不传历史 max
  let oc = resolveInterpretationRunners({
    discussionModels: { info: () => info({ defaultModel: 'opencode-go/deepseek-v4.1-flash', defaultEffort: 'max', models }) },
    worker,
  }).find((x) => x.runnerType === 'opencode');
  assert.equal(oc.enabled, true);
  assert.equal(oc.source, 'inventory');
  assert.equal(oc.binding.modelId, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(oc.binding.effort, null);
  assert.equal(oc.binding.originVendor, 'deepseek');
  assert.equal(oc.binding.modelFamily, 'deepseek');

  // 目录明确声明支持档位时才采用默认档位
  oc = resolveInterpretationRunners({
    discussionModels: { info: () => info({ defaultModel: 'opencode-go/deepseek-v4.1-flash', defaultEffort: 'max',
      models: [{ id: 'opencode-go/beam-contributor', efforts: [] }, { id: 'opencode-go/deepseek-v4.1-flash', efforts: ['max'] }] }) },
    worker,
  }).find((x) => x.runnerType === 'opencode');
  assert.equal(oc.binding.modelId, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(oc.binding.effort, 'max');

  // 默认模型不在当前目录时回退目录首条，避免冻结一个已不可用的模型
  oc = resolveInterpretationRunners({
    discussionModels: { info: () => info({ defaultModel: 'opencode-go/not-listed', defaultEffort: 'max', models }) },
    worker,
  }).find((x) => x.runnerType === 'opencode');
  assert.equal(oc.enabled, true);
  assert.equal(oc.binding.modelId, 'opencode-go/beam-contributor');
  assert.equal(oc.binding.effort, null);

  // 默认模型在目录中但来源未获批准时，回退到目录首条且不继承原档位
  oc = resolveInterpretationRunners({
    discussionModels: { info: () => info({ defaultModel: 'unregistered-gateway/glm-5.4', defaultEffort: 'max',
      models: [{ id: 'unregistered-gateway/glm-5.4', efforts: ['max'] }, { id: 'opencode-go/beam-contributor', efforts: [] }] }) },
    worker,
  }).find((x) => x.runnerType === 'opencode');
  assert.equal(oc.enabled, true);
  assert.equal(oc.binding.modelId, 'opencode-go/beam-contributor');
  assert.equal(oc.binding.effort, null);
});

test('OpenCode 登录多个提供方时，翻译解读 Runner 按席位优先级取绑定，并沿用该席位自己的提供方', () => {
  const discussionModels = {
    info: () => ({
      active: {
        protocol: 2, id: 'cfg',
        bindings: {
          go: { runnerType: 'opencode', modelId: 'opencode-go/kimi-k3.1-pro', effort: 'high', upstreamProviderId: 'opencode-go' },
          glm: { runnerType: 'opencode', modelId: 'zhipuai-coding-plan/glm-5.4', effort: null, upstreamProviderId: 'zhipuai-coding-plan' },
        },
        // 两个 OpenCode 席位分属不同提供方：核验席优先于顾问席，取到的是核验席的 Go 绑定
        council: { seats: [{ id: 'advisor', bindingRef: 'glm' }, { id: 'verifier', bindingRef: 'go' }] },
        host: { bindingRef: 'host-binding' }, finalReview: { bindingRef: 'review-binding' }, routes: [],
      },
      inventory: { providers: { opencode: { status: 'ok', stale: false, models: [{ id: 'opencode-go/kimi-k3.1-pro' }, { id: 'zhipuai-coding-plan/glm-5.4' }] } } },
    }),
  };
  const worker = { agents: { claude: '1', codex: '1', agy: '1', opencode: '1' } };
  const oc = resolveInterpretationRunners({ discussionModels, worker }).find((x) => x.runnerType === 'opencode');
  assert.equal(oc.enabled, true);
  assert.equal(oc.source, 'active');
  assert.equal(oc.binding.modelId, 'opencode-go/kimi-k3.1-pro');
  assert.equal(oc.binding.effort, 'high');
  assert.equal(oc.binding.canonicalOriginKey, 'moonshot:kimi');
});

test('真实 Fastify 闭环：简报发起 → 邮箱校验 → 审批 → 成稿 → 上架 → 同源拦截', async () => {
  const db = openDb(':memory:');
  const sent = [];
  const app = buildApp({ db, mailer: { send: async (message) => sent.push(message) }, config: {
    adminUser: 'admin', adminPassword: 'password-for-test', sessionSecret: 'secret', secureCookies: false,
    dbPath: ':memory:', workerToken: 'worker-token', publicUrl: 'https://reports.test',
  } });
  const home = await mkdtemp(join(tmpdir(), 'interpretation-e2e-'));
  try {
    const site = await app.listen({ host: '127.0.0.1', port: 0 });
    const active = { protocol: 1, id: 'cfg', rows: [
      { id: 'primary-chair', provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high' },
      { id: 'skeptic', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
      { id: 'advisor', provider: 'agy', model: 'gemini-3.8-flash-high', effort: 'high' },
      { id: 'verifier', provider: 'claude', model: 'claude-opus-5-5', effort: 'high' },
      { id: 'secondary-chair', provider: 'codex', model: 'gpt-6-sol', effort: 'medium' },
    ] };
    const settings = {
      active, changeId: 'cfg', activeContext: [], pending: null,
      inventory: { providers: {
        claude: { status: 'ok', stale: false, models: [{ id: 'claude-sonnet-5-5', efforts: ['high'] }] },
        codex: { status: 'ok', stale: false, models: [{ id: 'gpt-6.1-sol', efforts: ['high'] }] },
        opencode: { status: 'ok', stale: false, models: [{ id: 'opencode-go/glm-5.3' }] },
      } },
      needsRevalidation: false,
    };
    const saveSettings = () => db.setMeta('discussion_execution_settings_v2', JSON.stringify(settings));
    saveSettings();
    db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), agents: { claude: '2.1', codex: '1.0', opencode: '2.0' } }));

    const feed = app.briefings.createFeed({ channel_key: 'chatgpt', name: '测试资讯' }, 'admin');
    const markdown = '### 1. 示例条目（示例 · 2026-12-06 · 官方发布）（P1 值得阅读）\n\n'
      + '- **原文链接**：https://example.com/article\n\n这是一段资讯正文。\n';
    const submitted = app.briefings.submitAdmin({
      feed_id: feed.id, brief_date: '2026-12-06', title: '测试简报',
      generated_at: '2026-12-06T08:00:00+08:00', markdown, tags: ['科技'],
    }, 'admin');
    app.briefings.adoptCandidate(submitted.briefing_id, {
      ...app.briefings.previewCandidate(submitted.briefing_id), publish: true,
    }, 'admin');
    const briefing = app.briefings.get(submitted.briefing_id);
    const form = { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://reports.test' };
    const briefingPage = await app.inject({ url: `/briefings/${briefing.slug}` });
    assert.equal(briefingPage.statusCode, 200);
    const entry = briefingPage.body.match(/<a[^>]+href="https:\/\/example\.com\/article"[^>]*>[^<]*<\/a> · <a class="briefing-item-interpret" href="([^"]+)">点此发起翻译解读/);
    assert.ok(entry, '原文链接与翻译解读入口之间应有文本分隔');
    const entryUrl = entry[1].replaceAll('&amp;', '&');
    const query = new URL(entryUrl, 'https://reports.test').searchParams;
    assert.equal(query.get('kind'), 'interpretation');
    assert.equal(query.get('briefing'), briefing.slug);
    assert.ok(query.get('item'), '入口保留条目锚点');

    let res = await app.inject({ url: entryUrl });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.body, /发起翻译解读/);

    res = await app.inject({ method: 'POST', url: '/topics', headers: form,
      payload: new URLSearchParams({ ...Object.fromEntries(query), email: 'reader@example.com', website: '' }).toString() });
    assert.equal(res.statusCode, 303, res.body);
    const pid = res.headers.location.split('/')[2];
    const code = (sent.at(-1).text.match(/验证码：(\d{6})/) || [])[1];
    const verify = await app.inject({ method: 'POST', url: `/topics/${pid}/verify`, headers: form,
      payload: new URLSearchParams({ code }).toString() });
    assert.equal(verify.statusCode, 303, verify.body);
    const grant = verify.cookies.find((c) => c.name.startsWith('rs_t') && c.name !== 'rs_tnew');
    const topic = db.get('SELECT id FROM topics WHERE public_id = :pid', { pid });
    assert.equal(db.get('SELECT status FROM topics WHERE id = :id', { id: topic.id }).status, 'pending');

    const login = await app.inject({ method: 'POST', url: '/admin/login',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'username=admin&password=password-for-test' });
    const admin = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
    let page = await app.inject({ url: `/admin/topics/${topic.id}`, cookies: admin });
    const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)?.[1];
    const adminAction = (action, fields = {}) => app.inject({
      method: 'POST', url: `/admin/topics/${topic.id}/${action}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, cookies: admin,
      payload: new URLSearchParams({ _csrf: csrf, ...fields }).toString(),
    });
    const assertApprovalRejected = async (runner) => {
      const result = await adminAction('approve', { runner });
      assert.equal(result.statusCode, 303, result.body);
      assert.equal(result.headers.location, '/admin');
      assert.equal(db.get('SELECT status FROM topics WHERE id = :id', { id: topic.id }).status, 'pending');
    };
    await assertApprovalRejected('agy');
    const claudeInventory = settings.inventory.providers.claude;
    settings.inventory.providers.claude = { ...claudeInventory, stale: true };
    saveSettings();
    await assertApprovalRejected('claude');
    settings.inventory.providers.claude = { ...claudeInventory, status: 'unauthenticated' };
    saveSettings();
    await assertApprovalRejected('claude');
    settings.inventory.providers.claude = claudeInventory;
    saveSettings();
    res = await adminAction('approve', { runner: 'codex' });
    assert.equal(res.statusCode, 303, res.body);
    assert.equal(db.get('SELECT runner_type FROM topics WHERE id = :id', { id: topic.id }).runner_type, 'codex');
    res = await adminAction('cancel');
    assert.equal(res.statusCode, 303, res.body);
    await mkdir(join(home, 'bin'));
    const discussionGroup = process.env.DISCUSSION_GROUP_DIR;
    if (discussionGroup) {
      for (const name of ['scripts', '.claude', 'CLAUDE.md']) {
        await cp(join(discussionGroup, name), join(home, name), { recursive: true });
      }
    } else {
      await mkdir(join(home, 'scripts'));
      // 普通 CI 使用确定性回执。跨仓 CI 对同一条真实领取路径执行锁定脚本。
      await writeFile(join(home, 'scripts', 'quota-preflight.sh'), `#!/bin/bash
set -eu
[[ "$3" == "--providers" && "$4" == "opencode" ]]
cat > "$QUOTA_RESULT_FILE" <<'JSON'
{"providers":["opencode"],"seat_level":0,"quota_level":0,"config_level":0,"overall":0,
 "opencode_specs":["opencode-go/glm-5.3"],"details":{"OpenCode":{"level":0,"lines":["短请求探测成功"]}}}
JSON
`);
    }
    await writeFile(join(home, 'bin', 'opencode'), `#!/usr/bin/env python3
import json, pathlib, sys
if "--version" in sys.argv:
    print("2.0.1")
    sys.exit(0)
assert sys.argv[1] == "run" and "--standalone" in sys.argv, sys.argv
assert "opencode-go/glm-5.3" in sys.argv, sys.argv
if "--file" in sys.argv:
    source = pathlib.Path(sys.argv[sys.argv.index("--file") + 1]).read_text()
    assert "来自抓源替身的资讯正文" in source
    article = "# 中文解读\\n\\n" + "这是中文解读正文。 " * 30
else:
    article = "MODEL_OK"
print(json.dumps({"type": "text", "part": {"text": article}}))
`, { mode: 0o755 });
    const runWorker = (script, fixtureEnv = {}) => promisify(execFile)('python3', ['-c', `
import json, os, sys
sys.path.insert(0, "discuss")
import worker
${script}
`], { timeout: 30_000, env: {
      ...process.env, PATH: `${join(home, 'bin')}:${process.env.PATH}`, DISCUSS_HOME: home,
      SOTA_API: site, DISCUSS_WORKER_TOKEN: 'worker-token', DISCUSS_AGENT_USER: '', WORKER_STATE_DIR: join(home, 'state'),
      ...fixtureEnv,
    } });
    if (discussionGroup) {
      const compat = defaultsV2();
      const route = compat.routes.find(({ id }) => id === 'route-opencode-compat');
      const chair = compat.council.seats.find(({ id }) => id === 'primary-chair');
      for (const [ref, binding] of Object.entries(compat.bindings)) {
        if (binding.runnerType !== 'claude') continue;
        binding.routeId = route.id;
        binding.routeRevision = route.version;
        binding.modelId = ref === chair.bindingRef ? 'deepseek-v4-pro' : 'claude-haiku-5-5';
        Object.assign(binding, {
          modelFamily: route.models[binding.modelId].modelFamily,
          originVendor: route.models[binding.modelId].originVendor,
        });
      }
      checkModelConfig(compat);
      settings.active = compat;
      saveSettings();
      res = await adminAction('requeue', { runner: 'claude' });
      assert.equal(res.statusCode, 303, res.body);
      await writeFile(join(home, 'bin', 'claude'), '#!/bin/sh\nexit 98\n', { mode: 0o755 });
      await runWorker(`
route = json.loads(os.environ["ROUTE_FIXTURE"])
worker.load_registered_routes = lambda: [route]
worker.load_route_secret = lambda *a: "fixture"
worker.fetch_opencode_balance = lambda *a, **kw: ({"usage": {"rolling": {"percent": 10, "status": "ok"}}}, None)
claim = worker.api("POST", "/internal/worker/claim", {
    "modelConfigProtocol": 2, "interpretationProtocol": 1, "readiness": {"runners": {"claude": True}}})
topic = claim["topic"]
binding = topic["interpretation"]["runner"]
assert binding["routeId"] == route["id"], binding
work = worker.ensure_workdir(topic)
worker.Worker().run_interpretation_preflight(work, binding)
raw = json.loads((work / "sota/interp-preflight.json").read_text())
assert raw["seat_level"] == 0 and raw["quota_level"] == 0, raw
`, { ROUTE_FIXTURE: JSON.stringify(route) });
      res = await adminAction('cancel');
      assert.equal(res.statusCode, 303, res.body);
      settings.active = active;
      saveSettings();
    }
    res = await adminAction('requeue', { runner: 'opencode' });
    assert.equal(res.statusCode, 303, res.body);
    assert.equal(db.get('SELECT runner_type FROM topics WHERE id = :id', { id: topic.id }).runner_type, 'opencode');
    const processResult = await runWorker(`
worker.fetch_interpretation_source = lambda *a, **kw: {
    "ok": True, "body": "来自抓源替身的资讯正文。" * 30, "method": "direct"}
claim = worker.api("POST", "/internal/worker/claim", {
    "modelConfigProtocol": 2, "interpretationProtocol": 1, "readiness": {"runners": {"opencode": True}}})
binding = claim["topic"]["interpretation"]["runner"]
assert binding["modelId"] == "opencode-go/glm-5.3" and binding["modelFamily"] == "glm", binding
worker.Worker().run_topic(claim["topic"], generation=claim["maintenanceGeneration"], lease_token=claim["leaseToken"])
`);
    const outcome = db.get('SELECT status FROM topics WHERE id = :id', { id: topic.id });
    assert.equal(outcome.status, 'completed', processResult.stdout + processResult.stderr);
    const draftId = db.get('SELECT id FROM drafts').id;
    assert.ok(draftId);
    const pendingDetail = await app.inject({ url: `/topics/${pid}`, cookies: { [grant.name]: grant.value } });
    assert.equal(pendingDetail.statusCode, 200);
    assert.doesNotMatch(pendingDetail.body, /这是中文解读正文/);

    page = await app.inject({ url: `/admin/drafts/${draftId}`, cookies: admin });
    const commitCsrf = page.body.match(/name="_csrf" value="([^"]+)"/)?.[1];
    res = await app.inject({ method: 'POST', url: `/admin/drafts/${draftId}/commit`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, cookies: admin,
      payload: new URLSearchParams({
        _csrf: commitCsrf, target: 'new', title: '示例条目翻译解读', summary: '摘要',
        category: 'interpretation', tags: '科技', publish: '1', slug: 'demo-interpretation',
      }).toString() });
    assert.equal(res.statusCode, 303, res.body);
    const report = db.get("SELECT slug,status,category FROM reports WHERE slug = 'demo-interpretation'");
    assert.equal(report.status, 'published');
    assert.equal(report.category, 'interpretation');
    assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0);

    const detail = await app.inject({ url: `/topics/${pid}`, cookies: { [grant.name]: grant.value } });
    assert.equal(detail.statusCode, 200);
    assert.match(detail.body, /\/r\/demo-interpretation/);
    assert.doesNotMatch(detail.body, /这是中文解读正文/);

    res = await app.inject({ method: 'POST', url: '/topics', headers: form,
      payload: new URLSearchParams({ ...Object.fromEntries(query), email: 'reader@example.com', website: '' }).toString() });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(app.topics.findInterpretationDuplicate({ sourceUrlNorm: 'https://example.com/article' }).kind, 'published');
  } finally {
    await app.close();
    db.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('翻译解读匿名访问：未审批隐藏，审批通过展示概要，后台隐藏/恢复与公共列表一致', async () => {
  const db = openDb(':memory:');
  const sent = [];
  const app = buildApp({ db, mailer: { send: async (msg) => sent.push(msg) }, config: {
    adminUser: 'admin', adminPassword: 'password-for-test', sessionSecret: 'secret', secureCookies: false,
    dbPath: ':memory:', workerToken: 'worker-token', publicUrl: 'https://reports.test',
  } });
  await app.ready();
  const formHeaders = { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://reports.test' };
  const postForm = (url, data = {}, cookies) => app.inject({
    method: 'POST', url, headers: formHeaders, cookies,
    payload: new URLSearchParams(data).toString(),
  });
  const fromMail = (msg, re) => (msg.text.match(re) || [])[1];
  const hiddenNotice = '该议题未公开展示。提交人可输入访问码查看。';
  try {
    const created = app.topics.createInterpretation({
      title: '匿名口径翻译解读', body: '仅提交人可见的关注点说明', email: 'reader@example.com',
      sourceUrl: 'https://example.com/anon-check', sourceUrlNorm: 'https://example.com/anon-check',
      sourceItemKey: 'brief#anon-check', sourceSnapshot: { briefingSlug: 'brief', itemId: 'anon-check' },
    });
    const id = created.topic.id;
    const pid = created.topic.public_id;
    app.topics.verifyByCode(pid, created.verifyCode);
    const wrongCode = created.accessCode === 'AAAA-AAAA' ? 'BBBB-BBBB' : 'AAAA-AAAA';
    const summaryChecks = (body, { title, statusLabel, position = false }) => {
      assert.ok(body.includes(title), `${statusLabel}概要应展示标题`);
      assert.ok(body.includes(statusLabel), `${statusLabel}概要应展示状态标签`);
      assert.ok(body.includes(maskEmail('reader@example.com')), `${statusLabel}概要应展示脱敏邮箱`);
      assert.match(body, /提交于 \d{4}-\d{2}-\d{2}/, `${statusLabel}概要应展示提交时间`);
      assert.ok(!body.includes(hiddenNotice), `${statusLabel}不应误显示未公开展示`);
      assert.ok(!body.includes('仅提交人可见的关注点说明'), '匿名概要不应展示议题说明');
      if (position) assert.match(body, /排队第 1 位/);
    };
    const hiddenChecks = (body, label) => {
      assert.ok(body.includes(hiddenNotice), `${label}应显示通用隐藏提示`);
      for (const secret of ['匿名口径翻译解读', maskEmail('reader@example.com'), '仅提交人可见的关注点说明',
        '仅后台审核可见的解读原稿标记']) {
        assert.ok(!body.includes(secret), `${label}不应泄露 ${secret}`);
      }
      assert.ok(!/提交于 \d{4}-\d{2}-\d{2}/.test(body), `${label}不应回显提交时间`);
    };

    // 未审批（pending，默认 public_visible=1）：GET、输错访问码与找回访问码统一隐藏
    let res = await app.inject({ url: `/topics/${pid}` });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'private, no-store');
    hiddenChecks(res.body, '待审批 GET');
    assert.ok(!res.body.includes('待审批'), '隐藏页不应回显状态标签');
    res = await postForm(`/topics/${pid}/access`, { code: wrongCode });
    assert.equal(res.statusCode, 401);
    hiddenChecks(res.body, '待审批访问码错误');
    assert.ok(!res.body.includes('待审批'));
    res = await postForm(`/topics/${pid}/recover`, {});
    assert.equal(res.statusCode, 200);
    hiddenChecks(res.body, '待审批找回访问码');
    assert.match(res.body, /新访问码已发送到提交邮箱/);
    assert.ok(!res.body.includes('待审批'));

    // 审批通过进入待讨论队列（public_visible=1）：公共列表与匿名详情一致展示概要
    const runnerOptions = [{
      runnerType: 'opencode', enabled: true,
      binding: { runnerType: 'opencode', modelId: 'opencode-go/glm-5.3', effort: 'high', routeId: 'native', routeRevision: '1' },
    }];
    const approved = app.topics.approve(id, 'admin', { runner: 'opencode', runnerOptions });
    assert.equal(approved.status, 'queued');
    let list = await app.inject({ url: '/topics' });
    assert.match(list.body, /<h3>匿名口径翻译解读<\/h3>/);
    assert.match(list.body, /<span class="topic-status st-queued">待讨论<\/span>/);
    assert.match(list.body, /排队第 1 位/);
    res = await app.inject({ url: `/topics/${pid}` });
    assert.equal(res.statusCode, 200);
    summaryChecks(res.body, { title: '匿名口径翻译解读', statusLabel: '待讨论', position: true });
    res = await postForm(`/topics/${pid}/access`, { code: wrongCode });
    assert.equal(res.statusCode, 401);
    summaryChecks(res.body, { title: '匿名口径翻译解读', statusLabel: '待讨论', position: true });
    assert.match(res.body, /访问码不正确/);
    res = await postForm(`/topics/${pid}/recover`, {});
    assert.equal(res.statusCode, 200);
    summaryChecks(res.body, { title: '匿名口径翻译解读', statusLabel: '待讨论', position: true });
    assert.match(res.body, /新访问码已发送到提交邮箱/);
    const freshCode = fromMail(sent.at(-1), /访问码：([A-Z0-9-]+)/);
    assert.ok(freshCode);

    // 已完成待上架：匿名详情与列表口径一致，仍不展示结果原稿；持访问码详情也不渲染 result_md
    db.run(`UPDATE topics SET status = 'completed', finished_at = :at, report_id = NULL,
      result_md = :md, result_title = :rtitle WHERE id = :id`, {
      id, at: new Date().toISOString(), md: '# 私密解读原稿\n\n仅后台审核可见的解读原稿标记', rtitle: '解读成稿',
    });
    list = await app.inject({ url: '/topics' });
    assert.match(list.body, /<h3>匿名口径翻译解读<\/h3>/);
    assert.match(list.body, /<span class="topic-status st-completed">已完成，待上架<\/span>/);
    res = await app.inject({ url: `/topics/${pid}` });
    summaryChecks(res.body, { title: '匿名口径翻译解读', statusLabel: '已完成，待上架' });
    assert.ok(!res.body.includes('仅后台审核可见的解读原稿标记'));
    res = await postForm(`/topics/${pid}/access`, { code: wrongCode });
    assert.equal(res.statusCode, 401);
    summaryChecks(res.body, { title: '匿名口径翻译解读', statusLabel: '已完成，待上架' });
    const grantRes = await postForm(`/topics/${pid}/access`, { code: freshCode });
    assert.equal(grantRes.statusCode, 303);
    const grantCookie = grantRes.cookies.find((c) => c.name.startsWith('rs_t') && c.name !== 'rs_tnew');
    assert.ok(grantCookie);
    const owner = await app.inject({ url: `/topics/${pid}`, cookies: { [grantCookie.name]: grantCookie.value } });
    assert.equal(owner.statusCode, 200);
    assert.ok(owner.body.includes('匿名口径翻译解读'));
    assert.ok(!owner.body.includes('仅后台审核可见的解读原稿标记'), '持访问码详情不得渲染翻译解读原稿');

    // 后台隐藏：列表移除，匿名 GET/错误访问码/找回均恢复通用提示；提交人仍可查看
    const login = await app.inject({ method: 'POST', url: '/admin/login', headers: formHeaders,
      payload: 'username=admin&password=password-for-test' });
    assert.equal(login.statusCode, 303);
    const session = login.cookies.find((c) => c.name === 'rs_sess').value;
    const adminPage = await app.inject({ url: '/admin', cookies: { rs_sess: session } });
    const csrf = adminPage.body.match(/name="_csrf" value="([^"]+)"/)?.[1];
    assert.ok(csrf);
    const adminPost = (url, data = {}) => postForm(url, { _csrf: csrf, ...data }, { rs_sess: session });
    let change = await adminPost(`/admin/topics/${id}/visibility`);
    assert.equal(change.statusCode, 303);
    assert.equal(db.get('SELECT public_visible FROM topics WHERE id = :id', { id }).public_visible, 0);
    list = await app.inject({ url: '/topics' });
    assert.ok(!list.body.includes('匿名口径翻译解读'), '隐藏后公共列表不再展示');
    res = await app.inject({ url: `/topics/${pid}` });
    hiddenChecks(res.body, '隐藏后 GET');
    assert.ok(!res.body.includes('已完成，待上架'));
    res = await postForm(`/topics/${pid}/access`, { code: wrongCode });
    assert.equal(res.statusCode, 401);
    hiddenChecks(res.body, '隐藏后访问码错误');
    assert.ok(!res.body.includes('已完成，待上架'));
    const ownerHidden = await app.inject({ url: `/topics/${pid}`, cookies: { [grantCookie.name]: grantCookie.value } });
    assert.ok(ownerHidden.body.includes('匿名口径翻译解读'), '隐藏后提交人仍可查看');
    assert.ok(!ownerHidden.body.includes('仅后台审核可见的解读原稿标记'));
    res = await postForm(`/topics/${pid}/recover`, {});
    assert.equal(res.statusCode, 200);
    hiddenChecks(res.body, '隐藏后找回访问码');
    assert.match(res.body, /新访问码已发送到提交邮箱/);
    assert.ok(!res.body.includes('已完成，待上架'));

    // 后台恢复显示：列表与匿名详情重新展示概要
    change = await adminPost(`/admin/topics/${id}/visibility`, { visible: '1' });
    assert.equal(change.statusCode, 303);
    assert.equal(db.get('SELECT public_visible FROM topics WHERE id = :id', { id }).public_visible, 1);
    list = await app.inject({ url: '/topics' });
    assert.match(list.body, /<h3>匿名口径翻译解读<\/h3>/);
    assert.match(list.body, /<span class="topic-status st-completed">已完成，待上架<\/span>/);
    res = await app.inject({ url: `/topics/${pid}` });
    summaryChecks(res.body, { title: '匿名口径翻译解读', statusLabel: '已完成，待上架' });
  } finally {
    await app.close();
    db.close();
  }
});

test('翻译解读待审稿丢弃后联动已废弃与匿名概要，重新送审清标并进入上架/下架', async () => {
  const db = openDb(':memory:');
  const sent = [];
  const app = buildApp({ db, mailer: { send: async (msg) => sent.push(msg) }, config: {
    adminUser: 'admin', adminPassword: 'password-for-test', sessionSecret: 'secret', secureCookies: false,
    dbPath: ':memory:', workerToken: 'worker-token', publicUrl: 'https://reports.test',
  } });
  await app.ready();
  const formHeaders = { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://reports.test' };
  const postForm = (url, data = {}, cookies) => app.inject({
    method: 'POST', url, headers: formHeaders, cookies,
    payload: new URLSearchParams(data).toString(),
  });
  const workerHeaders = { authorization: 'Bearer worker-token', host: 'reports.test' };
  const tick = () => new Promise((ok) => setImmediate(ok));
  try {
    const created = app.topics.createInterpretation({
      title: '废弃口径翻译解读', body: '仅提交人可见的关注点说明', email: 'discard-interp@example.com',
      sourceUrl: 'https://example.com/discard-check', sourceUrlNorm: 'https://example.com/discard-check',
      sourceItemKey: 'brief#discard-check', sourceSnapshot: { briefingSlug: 'brief', itemId: 'discard-check' },
    });
    const id = created.topic.id;
    const pid = created.topic.public_id;
    app.topics.verifyByCode(pid, created.verifyCode);
    const runnerOptions = [{
      runnerType: 'claude', enabled: true,
      binding: { runnerType: 'claude', modelId: 'claude-opus-5-5', effort: 'high', routeId: 'native', routeRevision: '1' },
    }];
    app.topics.approve(id, 'admin', { runner: 'claude', runnerOptions });
    const claimRes = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers: workerHeaders, payload: {
      modelConfigProtocol: 2, interpretationProtocol: 1, readiness: { runners: { claude: true }, claudeNativeLoggedIn: true },
    } });
    assert.equal(claimRes.statusCode, 200, claimRes.body);
    const claim = claimRes.json();
    assert.equal(claim.topic.id, id);
    const markdown = '# 中文解读\n\n' + '这是中文解读正文。'.repeat(30) + '\n\n仅后台审核可见的解读原稿标记';
    const completed = await app.inject({ method: 'POST', url: `/internal/worker/topics/${id}/complete`, headers: workerHeaders, payload: {
      markdown, title: '废弃口径解读成稿', summary: '摘要', sourceLang: 'zh',
      generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken,
    } });
    assert.equal(completed.statusCode, 200, completed.body);
    const draftId = completed.json().draftId;
    assert.ok(draftId);
    assert.equal(db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id }).draft_discarded_at, null);
    await tick();

    const login = await app.inject({ method: 'POST', url: '/admin/login', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'username=admin&password=password-for-test' });
    assert.equal(login.statusCode, 303);
    const admin = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
    const dashboard = await app.inject({ url: '/admin', cookies: admin });
    const csrf = dashboard.body.match(/name="_csrf" value="([^"]+)"/)?.[1];
    assert.ok(csrf);
    const adminPost = (url, data = {}) => postForm(url, { _csrf: csrf, ...data }, admin);

    // 丢弃前：后台显示待上架草稿入口，前台列表为“已完成，待上架”
    const beforeAdmin = await app.inject({ url: `/admin/topics/${id}`, cookies: admin });
    assert.match(beforeAdmin.body, /<span class="badge ok">已完成，待上架<\/span>/);
    assert.match(beforeAdmin.body, />继续审核终稿<\/button>/);
    let list = await app.inject({ url: '/topics' });
    assert.match(list.body, /<span class="topic-status st-completed">已完成，待上架<\/span>/);

    // 丢弃待审稿：事务写入标记与审计，不发邮件
    const sentBefore = sent.length;
    const discarded = await adminPost(`/admin/drafts/${draftId}/discard`);
    assert.equal(discarded.statusCode, 303, discarded.body);
    await tick();
    assert.equal(sent.length, sentBefore, '丢弃待审稿不发送通知邮件');
    assert.equal(db.get('SELECT 1 AS x FROM drafts WHERE id = :id', { id: draftId }), undefined);
    const afterDiscard = db.get('SELECT * FROM topics WHERE id = :id', { id });
    assert.ok(afterDiscard.draft_discarded_at);
    assert.equal(afterDiscard.status, 'completed');
    assert.equal(afterDiscard.report_id, null);
    assert.equal(afterDiscard.public_visible, 1);
    assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'draft.discard' AND actor = 'admin'"));

    // 前台列表、匿名三入口（GET/错误访问码/找回访问码）一致显示“已废弃”
    list = await app.inject({ url: '/topics' });
    assert.match(list.body, /<h3>废弃口径翻译解读<\/h3>/);
    assert.match(list.body, /<span class="topic-status st-discarded">已废弃<\/span>/);
    assert.ok(!list.body.includes('已完成，待上架'));
    const wrongCode = created.accessCode === 'AAAA-AAAA' ? 'BBBB-BBBB' : 'AAAA-AAAA';
    const summaryChecks = (body, label) => {
      assert.ok(body.includes('废弃口径翻译解读'), `${label}应展示标题`);
      assert.match(body, /<span class="topic-status st-discarded">已废弃<\/span>/, `${label}应展示已废弃`);
      assert.ok(!body.includes('已完成，待上架'), `${label}不应显示待上架`);
      assert.ok(!body.includes('仅提交人可见的关注点说明'), `${label}不应展示议题说明`);
    };
    let anon = await app.inject({ url: `/topics/${pid}` });
    assert.equal(anon.statusCode, 200);
    summaryChecks(anon.body, '已废弃匿名 GET');
    anon = await postForm(`/topics/${pid}/access`, { code: wrongCode });
    assert.equal(anon.statusCode, 401);
    summaryChecks(anon.body, '已废弃访问码错误');
    anon = await postForm(`/topics/${pid}/recover`, {});
    assert.equal(anon.statusCode, 200);
    summaryChecks(anon.body, '已废弃找回访问码');
    assert.match(anon.body, /新访问码已发送到提交邮箱/);
    const freshCode = (sent.at(-1).text.match(/访问码：([A-Z0-9-]+)/) || [])[1];
    assert.ok(freshCode);
    const grantRes = await postForm(`/topics/${pid}/access`, { code: freshCode });
    assert.equal(grantRes.statusCode, 303);
    const grantCookie = grantRes.cookies.find((c) => c.name.startsWith('rs_t') && c.name !== 'rs_tnew');
    assert.ok(grantCookie);
    const ownerCookies = { [grantCookie.name]: grantCookie.value };
    const owner = await app.inject({ url: `/topics/${pid}`, cookies: ownerCookies });
    assert.match(owner.body, /<span class="topic-status st-discarded">已废弃<\/span>/);
    assert.ok(!owner.body.includes('成稿提交后由管理员审核上架'), '已废弃时翻译解读详情不显示审核上架提示');
    assert.match(owner.body, /待审稿已废弃，当前未上架。/);
    assert.ok(!owner.body.includes('仅后台审核可见的解读原稿标记'));

    // 后台列表与详情一致显示已废弃，“重新送审”入口指向既有发布路由
    const adminList = await app.inject({ url: '/admin/topics', cookies: admin });
    const rowStart = adminList.body.indexOf(`<a href="/admin/topics/${id}">废弃口径翻译解读</a>`);
    assert.ok(rowStart >= 0);
    const adminRow = adminList.body.slice(adminList.body.lastIndexOf('<tr>', rowStart), adminList.body.indexOf('</tr>', rowStart));
    assert.match(adminRow, /<span class="badge off">已废弃<\/span>/);
    assert.ok(!adminRow.includes('已完成，待上架'));
    let adminBody = await app.inject({ url: `/admin/topics/${id}`, cookies: admin });
    assert.match(adminBody.body, /<span class="badge off">已废弃<\/span>/);
    assert.ok(!adminBody.body.includes('已完成，待上架') && !adminBody.body.includes('讨论终稿在待审核中'));
    assert.match(adminBody.body, new RegExp(`action="/admin/topics/${id}/publish"`));
    assert.match(adminBody.body, />重新送审<\/button>/);

    // 仍按 public_visible 公开展示：关闭“前台显示”后列表与匿名入口隐藏，恢复后重新显示已废弃
    let change = await adminPost(`/admin/topics/${id}/visibility`);
    assert.equal(change.statusCode, 303);
    assert.equal(db.get('SELECT public_visible FROM topics WHERE id = :id', { id }).public_visible, 0);
    list = await app.inject({ url: '/topics' });
    assert.ok(!list.body.includes('废弃口径翻译解读'));
    anon = await app.inject({ url: `/topics/${pid}` });
    assert.match(anon.body, /该议题未公开展示/);
    assert.ok(!anon.body.includes('已废弃') && !anon.body.includes('废弃口径翻译解读'));
    change = await adminPost(`/admin/topics/${id}/visibility`, { visible: '1' });
    assert.equal(change.statusCode, 303);
    list = await app.inject({ url: '/topics' });
    assert.match(list.body, /<span class="topic-status st-discarded">已废弃<\/span>/);

    // 重新送审失败路径保持废弃标记不变且不生成草稿
    const flashOf = (res) => {
      const c = res.cookies.find((cookie) => cookie.name === 'rs_flash');
      assert.ok(c, '后台错误应写入 flash');
      return JSON.parse(Buffer.from(c.value, 'base64url').toString());
    };
    const originalMd = db.get('SELECT result_md FROM topics WHERE id = :id', { id }).result_md;
    db.run('UPDATE topics SET result_md = :md WHERE id = :id', { md: '# 含图\n\n![x](data:image/png;base64,AAAA)', id });
    let failed = await adminPost(`/admin/topics/${id}/publish`);
    assert.equal(failed.statusCode, 303, failed.body);
    assert.match(flashOf(failed).text, /Inline data images/);
    assert.equal(db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id }).draft_discarded_at, afterDiscard.draft_discarded_at);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0);
    db.run('UPDATE topics SET result_md = :md WHERE id = :id', { md: '   ', id });
    failed = await adminPost(`/admin/topics/${id}/publish`);
    assert.equal(failed.statusCode, 303, failed.body);
    assert.match(flashOf(failed).text, /content is required/);
    assert.equal(db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id }).draft_discarded_at, afterDiscard.draft_discarded_at);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0);
    db.run('UPDATE topics SET result_md = :md WHERE id = :id', { md: originalMd, id });
    const blocker = app.topics.createInterpretation({
      title: '同源占位解读', email: 'blocker-interp@example.com',
      sourceUrl: 'https://example.com/discard-check', sourceUrlNorm: 'https://example.com/discard-check',
      sourceItemKey: 'brief#discard-check', sourceSnapshot: {},
    });
    app.topics.verifyByCode(blocker.topic.public_id, blocker.verifyCode);
    failed = await adminPost(`/admin/topics/${id}/publish`);
    assert.equal(failed.statusCode, 303, failed.body);
    assert.match(flashOf(failed).text, /不能重新生成待审草稿/);
    assert.equal(db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id }).draft_discarded_at, afterDiscard.draft_discarded_at);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0);
    app.topics.remove(blocker.topic.id, 'admin');

    // 重新送审：从 result_md 建稿并清除标记；重复点击返回同一草稿
    const resubmitted = await adminPost(`/admin/topics/${id}/publish`);
    assert.equal(resubmitted.statusCode, 303, resubmitted.body);
    assert.match(resubmitted.headers.location, /^\/admin\/drafts\//);
    const newDraftId = resubmitted.headers.location.split('/').pop();
    assert.equal(db.get('SELECT draft_discarded_at FROM topics WHERE id = :id', { id }).draft_discarded_at, null);
    assert.ok(db.get('SELECT 1 AS x FROM drafts WHERE id = :id', { id: newDraftId }));
    assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action = 'topic.publish' AND detail LIKE '%\"kind\":\"interpretation\"%'"));
    const again = await adminPost(`/admin/topics/${id}/publish`);
    assert.equal(again.statusCode, 303);
    assert.equal(again.headers.location, `/admin/drafts/${newDraftId}`);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 1);

    list = await app.inject({ url: '/topics' });
    assert.match(list.body, /<span class="topic-status st-completed">已完成，待上架<\/span>/);
    assert.ok(!list.body.includes('st-discarded'));
    anon = await app.inject({ url: `/topics/${pid}` });
    assert.match(anon.body, /<span class="topic-status st-completed">已完成，待上架<\/span>/);
    const restoredOwner = await app.inject({ url: `/topics/${pid}`, cookies: ownerCookies });
    assert.match(restoredOwner.body, /<span class="topic-status st-completed">已完成，待上架<\/span>/);
    assert.match(restoredOwner.body, /成稿提交后由管理员审核上架/);
    adminBody = await app.inject({ url: `/admin/topics/${id}`, cookies: admin });
    assert.match(adminBody.body, /<span class="badge ok">已完成，待上架<\/span>/);
    assert.match(adminBody.body, />继续审核终稿<\/button>/);

    // 提交上架：恢复已上架；下架后显示已下架
    const draftPage = await app.inject({ url: `/admin/drafts/${newDraftId}`, cookies: admin });
    const commitCsrf = draftPage.body.match(/name="_csrf" value="([^"]+)"/)?.[1] || csrf;
    const committed = await postForm(`/admin/drafts/${newDraftId}/commit`, {
      _csrf: commitCsrf, target: 'new', title: '废弃口径解读成稿', summary: '摘要', category: 'interpretation',
      tags: '', publish: '1', slug: 'discarded-interpretation', visibility: 'public',
    }, admin);
    assert.equal(committed.statusCode, 303, committed.body);
    const report = db.get("SELECT * FROM reports WHERE slug = 'discarded-interpretation'");
    assert.equal(report.status, 'published');
    const linked = db.get('SELECT * FROM topics WHERE id = :id', { id });
    assert.equal(linked.report_id, report.id);
    assert.equal(linked.draft_discarded_at, null);
    list = await app.inject({ url: '/topics' });
    assert.match(list.body, /<span class="topic-status st-published">已上架<\/span>/);
    adminBody = await app.inject({ url: `/admin/topics/${id}`, cookies: admin });
    assert.match(adminBody.body, /<span class="badge ok">已上架<\/span>/);
    const down = await adminPost(`/admin/reports/${report.id}/status`, { status: 'unpublished' });
    assert.equal(down.statusCode, 303);
    list = await app.inject({ url: '/topics' });
    assert.match(list.body, /<span class="topic-status st-unpublished">已下架<\/span>/);
    assert.ok(!list.body.includes('已完成，待上架'));
  } finally {
    await app.close();
    db.close();
  }
});

test('翻译解读非公共状态（待审批/已拒绝/已取消）：匿名 GET、访问码错误与找回均只显示通用隐藏入口', async () => {
  const db = openDb(':memory:');
  const sent = [];
  const app = buildApp({ db, mailer: { send: async (msg) => sent.push(msg) }, config: {
    adminUser: 'admin', adminPassword: 'password-for-test', sessionSecret: 'secret', secureCookies: false,
    dbPath: ':memory:', workerToken: 'worker-token', publicUrl: 'https://reports.test',
  } });
  await app.ready();
  const formHeaders = { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://reports.test' };
  const postForm = (url, data = {}) => app.inject({
    method: 'POST', url, headers: formHeaders,
    payload: new URLSearchParams(data).toString(),
  });
  const hiddenNotice = '该议题未公开展示。提交人可输入访问码查看。';
  const runnerOptions = [{
    runnerType: 'opencode', enabled: true,
    binding: { runnerType: 'opencode', modelId: 'opencode-go/glm-5.3', effort: 'high', routeId: 'native', routeRevision: '1' },
  }];
  try {
    const makeVerified = (suffix, title, email) => {
      const created = app.topics.createInterpretation({
        title, body: `${title}的私密说明`, email,
        sourceUrl: `https://example.com/${suffix}`, sourceUrlNorm: `https://example.com/${suffix}`,
        sourceItemKey: `brief#${suffix}`, sourceSnapshot: { briefingSlug: 'brief', itemId: suffix },
      });
      app.topics.verifyByCode(created.topic.public_id, created.verifyCode);
      return { ...created, pid: created.topic.public_id, id: created.topic.id };
    };
    const pending = makeVerified('pending', '待审批解读', 'pending@example.com');
    const rejected = makeVerified('rejected', '已拒绝解读', 'rejected@example.com');
    const cancelled = makeVerified('cancelled', '已取消解读', 'cancelled@example.com');
    app.topics.reject(rejected.id, '与站点主题无关', 'admin');
    app.topics.approve(cancelled.id, 'admin', { runner: 'opencode', runnerOptions });
    app.topics.cancel(cancelled.id, 'admin');
    for (const t of [pending, rejected, cancelled]) {
      const row = db.get('SELECT status, public_visible FROM topics WHERE id = :id', { id: t.id });
      assert.equal(row.public_visible, 1, '默认前台显示开关保持 1');
    }
    assert.equal(db.get('SELECT status FROM topics WHERE id = :id', { id: rejected.id }).status, 'rejected');
    assert.equal(db.get('SELECT status FROM topics WHERE id = :id', { id: cancelled.id }).status, 'cancelled');
    const list = await app.inject({ url: '/topics' });
    const cases = [
      { ...pending, title: '待审批解读', email: 'pending@example.com', statusLabel: '待审批' },
      { ...rejected, title: '已拒绝解读', email: 'rejected@example.com', statusLabel: '未通过' },
      { ...cancelled, title: '已取消解读', email: 'cancelled@example.com', statusLabel: '已取消' },
    ];
    for (const t of cases) {
      assert.ok(!list.body.includes(t.title), `${t.statusLabel}不应出现在公共列表`);
      const wrongCode = t.accessCode === 'AAAA-AAAA' ? 'BBBB-BBBB' : 'AAAA-AAAA';
      const assertHidden = (body, label) => {
        assert.ok(body.includes(hiddenNotice), `${label}应显示通用隐藏提示`);
        for (const secret of [t.title, maskEmail(t.email), `${t.title}的私密说明`, t.statusLabel]) {
          assert.ok(!body.includes(secret), `${label}不应泄露 ${secret}`);
        }
        assert.ok(!/提交于 \d{4}-\d{2}-\d{2}/.test(body), `${label}不应回显提交时间`);
      };
      let res = await app.inject({ url: `/topics/${t.pid}` });
      assert.equal(res.statusCode, 200);
      assertHidden(res.body, `${t.statusLabel} GET`);
      res = await postForm(`/topics/${t.pid}/access`, { code: wrongCode });
      assert.equal(res.statusCode, 401);
      assertHidden(res.body, `${t.statusLabel}访问码错误`);
      res = await postForm(`/topics/${t.pid}/recover`, {});
      assert.equal(res.statusCode, 200);
      assertHidden(res.body, `${t.statusLabel}找回访问码`);
      assert.match(res.body, /新访问码已发送到提交邮箱/);
    }
  } finally {
    await app.close();
    db.close();
  }
});
