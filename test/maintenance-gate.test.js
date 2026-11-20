import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createTopicStore } from '../src/services/topics.js';
import { createDiscussionModels, defaultsV2, computeConfigDigest } from '../src/services/discussion-models.js';
import { buildApp } from '../src/app.js';

function setup() {
  const db = openDb(':memory:');
  const events = [];
  const audit = (...args) => events.push(args);
  const discussionModels = createDiscussionModels(db, { audit });
  const topics = createTopicStore(db, { audit, discussionModels });
  return { db, topics, discussionModels, events };
}

test('维护模式三态切换与持久化', () => {
  const { db, topics, discussionModels } = setup();
  try {
    assert.equal(topics.getMaintenanceGate().mode, 'normal');

    topics.setMaintenanceGate({ mode: 'maintenance' }, 'admin');
    assert.equal(topics.getMaintenanceGate().mode, 'maintenance');

    const cur = discussionModels.active();
    const digest = cur.configDigest || computeConfigDigest(cur);
    const expiresAt = new Date(Date.now() + 3600000).toISOString();

    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-run-1',
      allowlist: [{ topicId: 1, publicId: 'topic-test-val', configDigest: digest, expiresAt }],
    }, 'admin');
    const gate = topics.getMaintenanceGate();
    assert.equal(gate.mode, 'validation');
    assert.equal(gate.validationRunId, 'val-run-1');
    assert.equal(gate.allowlist[0].publicId, 'topic-test-val');
    assert.equal(gate.allowlist[0].topicId, 1);

    topics.setMaintenanceGate({ mode: 'normal' }, 'admin');
    assert.equal(topics.getMaintenanceGate().mode, 'normal');
  } finally { db.close(); }
});

test('topics.claim() 双分支在 maintenance 与 validation 下的严格拦截与白名单放行', () => {
  const { db, topics, discussionModels } = setup();
  try {
    const cur = discussionModels.active();
    const digest = cur.configDigest || computeConfigDigest(cur);
    const expiresAt = new Date(Date.now() + 3600000).toISOString();

    // 创建一个已 queued 的议题和一个已 discussing 的议题
    const resQueued = topics.create({
      title: '排会议题',
      body: '测试排队',
      email: 'queued@example.com',
      publicBaseUrl: 'http://localhost',
    });
    const tQueued = resQueued.topic;
    db.run("UPDATE topics SET status = 'queued', queued_at = datetime('now') WHERE id = :id", { id: tQueued.id });

    const resDiscussing = topics.create({
      title: '讨论中议题',
      body: '测试讨论中',
      email: 'discussing@example.com',
      publicBaseUrl: 'http://localhost',
    });
    const tDiscussing = resDiscussing.topic;
    db.run("UPDATE topics SET status = 'discussing', started_at = datetime('now') WHERE id = :id", { id: tDiscussing.id });
    discussionModels.snapshot(tDiscussing, { fresh: true });

    // 1. Normal 模式下：优先返回 discussing，无 discussing 时返回 queued
    assert.equal(topics.getMaintenanceGate().mode, 'normal');
    let claimed = topics.claim();
    assert.ok(claimed);
    assert.equal(claimed.topic.id, tDiscussing.id);

    // 2. Maintenance 模式下：直接返回 null，双分支皆被阻断
    topics.setMaintenanceGate({ mode: 'maintenance' }, 'admin');
    claimed = topics.claim();
    assert.equal(claimed, null, '维护模式下任何任务均不可领取');

    // 3. Validation 模式下：
    // 若白名单仅包含无关任务，全部阻断
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-unrelated',
      allowlist: [{ topicId: 9999, publicId: 'topic-9999', configDigest: digest, expiresAt }],
    }, 'admin');
    assert.equal(topics.claim(), null);

    // 若存在非白名单 discussing 议题，即使 allowlist 包含 tQueued 也不能并发新开，必须保持暂停返回 null
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-queued-wait',
      allowlist: [{ topicId: tQueued.id, publicId: tQueued.public_id, configDigest: digest, expiresAt }],
    }, 'admin');
    assert.equal(topics.claim(), null, '存在非白名单 discussing 时不能并发新开 queued 议题');

    // 若 allowlist 包含 tDiscussing，则放行并续做 tDiscussing
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-discussing-ok',
      allowlist: [{ topicId: tDiscussing.id, publicId: tDiscussing.public_id, configDigest: digest, expiresAt }],
    }, 'admin');
    claimed = topics.claim();
    assert.ok(claimed);
    assert.equal(claimed.topic.id, tDiscussing.id);

    // 当非白名单 discussing 结束或不存在后，白名单中的 tQueued 才能被领取开启
    db.run("UPDATE topics SET status = 'completed' WHERE id = :id", { id: tDiscussing.id });
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-queued-ok',
      allowlist: [{ topicId: tQueued.id, publicId: tQueued.public_id, configDigest: digest, expiresAt }],
    }, 'admin');
    claimed = topics.claim();
    assert.ok(claimed);
    assert.equal(claimed.topic.id, tQueued.id);
  } finally { db.close(); }
});

test('HTTP 路由层维护模式全面阻断与 503 保护', async () => {
  const db = openDb(':memory:');
  const app = buildApp({
    db,
    config: {
      adminUser: 'admin',
      adminPassword: 'password-for-test',
      sessionSecret: 'secret',
      secureCookies: false,
      dbPath: ':memory:',
      workerToken: 'model-worker-token',
      publicUrl: 'https://reports.test',
    },
  });
  await app.ready();

  try {
    const login = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'username=admin&password=password-for-test',
    });
    const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };

    const page = await app.inject({ url: '/admin/settings', cookies });
    const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)[1];

    // 开启维护模式
    const mRes = await app.inject({
      method: 'POST',
      url: '/admin/settings/maintenance',
      cookies,
      payload: { _csrf: csrf, mode: 'maintenance' },
    });
    assert.equal(mRes.statusCode, 303);

    // 创建测试议题用于测试各路由
    db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, resubmit_allowed, created_at, updated_at)
      VALUES(1, 't-verify', '待验议题', '正文', 'u@test.com', 'unverified', 'hash', 1, '2026-10-30', '2026-10-30')`);
    db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, resubmit_allowed, created_at, updated_at)
      VALUES(2, 't-resubmit', '待重提议题', '正文', 'u2@test.com', 'rejected', 'hash', 1, '2026-10-30', '2026-10-30')`);

    // 1. 新申请 POST /topics 拦截 503
    const submitRes = await app.inject({
      method: 'POST',
      url: '/topics',
      payload: {
        title: '新议题',
        body: '这是维护期间尝试提交的新议题正文，足够长',
        email: 'test@example.com',
      },
    });
    assert.equal(submitRes.statusCode, 503);
    assert.ok(submitRes.body.includes('维护'));

    // 2. 邮箱验证 POST /topics/:pid/verify 拦截 503
    const verifyRes = await app.inject({
      method: 'POST',
      url: '/topics/t-verify/verify',
      payload: { code: '123456' },
    });
    assert.equal(verifyRes.statusCode, 503);

    // 3. 邮箱令牌验证 GET /topics/confirm/:token 拦截 503
    const confirmRes = await app.inject({
      method: 'GET',
      url: '/topics/confirm/some-token',
    });
    assert.equal(confirmRes.statusCode, 503);

    // 4. 重提 POST /topics/:pid/resubmit 拦截 503
    const resubmitRes = await app.inject({
      method: 'POST',
      url: '/topics/t-resubmit/resubmit',
      payload: { title: 't', body: 'b' },
    });
    assert.equal(resubmitRes.statusCode, 503);

    // 5. 后台报告再审议 POST /admin/reports/:id/review 拦截 503
    const reviewRes = await app.inject({
      method: 'POST',
      url: '/admin/reports/1/review',
      cookies,
      payload: { _csrf: csrf },
    });
    assert.equal(reviewRes.statusCode, 503);

    // 6. 后台审批 POST /admin/topics/:id/approve 拦截 503
    const approveRes = await app.inject({
      method: 'POST',
      url: '/admin/topics/1/approve',
      cookies,
      payload: { _csrf: csrf },
    });
    assert.equal(approveRes.statusCode, 503);

    // 7. 后台重排队 POST /admin/topics/:id/requeue 拦截 503
    const requeueRes = await app.inject({
      method: 'POST',
      url: '/admin/topics/1/requeue',
      cookies,
      payload: { _csrf: csrf },
    });
    assert.equal(requeueRes.statusCode, 503);
  } finally {
    await app.close();
    db.close();
  }
});

test('维护模式未知状态故障闭锁与非法变更拒绝 (P1 Comment 9)', () => {
  const { db, topics } = setup();
  try {
    // 1. 设置维护模式为 maintenance
    topics.setMaintenanceGate({ mode: 'maintenance' }, 'admin');
    assert.equal(topics.getMaintenanceGate().mode, 'maintenance');

    // 2. 尝试提交拼错的模式 'maintenace' 或缺省模式，应抛出 400 且保留原 maintenance 模式
    assert.throws(() => topics.setMaintenanceGate({ mode: 'maintenace' }, 'admin'), /无效的维护模式/);
    assert.throws(() => topics.setMaintenanceGate({}, 'admin'), /无效的维护模式/);
    assert.equal(topics.getMaintenanceGate().mode, 'maintenance', '维护保护严禁被非法输入解除');

    // 3. 模拟持久化未知/畸形模式，读取时必须安全闭锁（fail-closed）按 maintenance 处理
    db.setMeta('discussion_maintenance_mode', 'corrupted-mode-string');
    assert.equal(topics.getMaintenanceGate().mode, 'maintenance', '未知持久化模式必须故障闭锁为 maintenance');

    // 4. 只有明确、有效的 normal 请求才能恢复
    topics.setMaintenanceGate({ mode: 'normal' }, 'admin');
    assert.equal(topics.getMaintenanceGate().mode, 'normal');
  } finally { db.close(); }
});

test('已有 worker 回调拦截：维护模式下 report 返回 active:false，complete/fail 抛 503 (P1 Comment 6)', () => {
  const { db, topics, discussionModels } = setup();
  try {
    const cur = discussionModels.active();
    const digest = cur.configDigest || computeConfigDigest(cur);
    const expiresAt = new Date(Date.now() + 3600000).toISOString();

    const res = topics.create({ title: '议题-执行中', body: '正文', email: 'w@test.com', publicBaseUrl: 'http://localhost' });
    const t = res.topic;
    db.run("UPDATE topics SET status = 'queued', queued_at = datetime('now') WHERE id = :id", { id: t.id });
    const claimed = topics.claim();
    assert.ok(claimed);

    // 1. 正常运行状态下 report 返回 active: true
    let rep = topics.report(t.id, {
      kind: 'stage',
      stage: 'drafting',
      message: '执笔中',
      generation: claimed.maintenanceGeneration,
      leaseToken: claimed.leaseToken,
    });
    assert.equal(rep.active, true);

    // 2. 切换至 maintenance 模式：report 立即返回 active: false 阻断旧 worker 推进
    topics.setMaintenanceGate({ mode: 'maintenance' }, 'admin');
    rep = topics.report(t.id, {
      kind: 'stage',
      stage: 'drafting',
      message: '尝试继续',
      generation: claimed.maintenanceGeneration,
      leaseToken: claimed.leaseToken,
    });
    assert.equal(rep.active, false);
    assert.equal(rep.maintenance, true);

    // 3. maintenance 模式下 complete 与 fail 均抛出 503 拒绝写入
    assert.throws(
      () => topics.complete(t.id, { markdown: '# 终稿', generation: claimed.maintenanceGeneration, leaseToken: claimed.leaseToken }),
      /系统维护中/
    );
    assert.throws(
      () => topics.fail(t.id, '超时', { generation: claimed.maintenanceGeneration, leaseToken: claimed.leaseToken }),
      /系统维护中/
    );

    // 4. 切换至 validation 模式，非白名单议题同样被拒绝
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-other-check',
      allowlist: [{ topicId: 9999, publicId: 'other-topic', configDigest: digest, expiresAt }],
    }, 'admin');
    rep = topics.report(t.id, {
      kind: 'stage',
      stage: 'drafting',
      generation: claimed.maintenanceGeneration,
      leaseToken: claimed.leaseToken,
    });
    assert.equal(rep.active, false);
    assert.equal(rep.validationBlocked, true);
    assert.throws(
      () => topics.complete(t.id, { markdown: '# 终稿', generation: claimed.maintenanceGeneration, leaseToken: claimed.leaseToken }),
      /系统处于封闭验收状态/
    );
    assert.throws(
      () => topics.fail(t.id, '超时', { generation: claimed.maintenanceGeneration, leaseToken: claimed.leaseToken }),
      /系统处于封闭验收状态/
    );
  } finally { db.close(); }
});

test('validation 白名单绑定实际配置、身份与有效期 (P1 Comment 7)', () => {
  const { db, topics, discussionModels } = setup();
  try {
    const currentActive = discussionModels.active();
    const activeDigest = currentActive.configDigest || computeConfigDigest(currentActive);
    const validFuture = new Date(Date.now() + 3600000).toISOString();
    const wrongDigest = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const resQueued = topics.create({ title: '验收议题', body: '正文', email: 'v@test.com', publicBaseUrl: 'http://localhost' });
    const t = resQueued.topic;
    db.run("UPDATE topics SET status = 'queued', queued_at = datetime('now') WHERE id = :id", { id: t.id });

    // 1. 白名单配置摘要不符：必须保持暂停返回 null
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-wrong-digest',
      allowlist: [{ topicId: t.id, publicId: t.public_id, configDigest: wrongDigest, expiresAt: validFuture }],
    }, 'admin');
    assert.equal(topics.claim(), null, 'configDigest 不符必须暂停');

    // 2. 严格 Schema 校验负例：拒绝缺失摘要、使用配置ID、缺身份、畸形/过期日期等
    assert.throws(() => {
      topics.setMaintenanceGate({
        mode: 'validation',
        validationRunId: 'val-no-digest',
        allowlist: [{ topicId: t.id, publicId: t.public_id, expiresAt: validFuture }],
      }, 'admin');
    }, /必须提供有效的 64 位 SHA-256 配置摘要/);

    assert.throws(() => {
      topics.setMaintenanceGate({
        mode: 'validation',
        validationRunId: 'val-cfg-id',
        allowlist: [{ topicId: t.id, publicId: t.public_id, configDigest: 'default-v2', expiresAt: validFuture }],
      }, 'admin');
    }, /必须提供有效的 64 位 SHA-256 配置摘要（禁止使用配置 ID 替代）/);

    assert.throws(() => {
      topics.setMaintenanceGate({
        mode: 'validation',
        validationRunId: 'val-incomplete-id',
        allowlist: [{ topicId: t.id, configDigest: activeDigest, expiresAt: validFuture }],
      }, 'admin');
    }, /必须同时绑定完整的 topicId 与 publicId/);

    assert.throws(() => {
      topics.setMaintenanceGate({
        mode: 'validation',
        validationRunId: 'val-bad-date',
        allowlist: [{ topicId: t.id, publicId: t.public_id, configDigest: activeDigest, expiresAt: 'not-a-date' }],
      }, 'admin');
    }, /expiresAt 必须是有效的未来时间戳/);

    assert.throws(() => {
      topics.setMaintenanceGate({
        mode: 'validation',
        validationRunId: 'val-expired',
        allowlist: [{ topicId: t.id, publicId: t.public_id, configDigest: activeDigest, expiresAt: '2020-01-01T00:00:00Z' }],
      }, 'admin');
    }, /expiresAt 必须是有效的未来时间戳/);

    // 3. 完整匹配（议题身份、配置摘要、有效期）：成功领取并标记 validation: true
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-run-123',
      allowlist: [{ topicId: t.id, publicId: t.public_id, configDigest: activeDigest, expiresAt: validFuture }],
    }, 'admin');
    const claimed = topics.claim();
    assert.ok(claimed);
    assert.equal(claimed.topic.id, t.id);
    assert.equal(claimed.validation, true);
    assert.equal(claimed.validationRunId, 'val-run-123');
  } finally { db.close(); }
});

test('验收任务真实失败通知管理员，普通等待和完成保持静默', async () => {
  for (const restoreNormal of [false, true]) {
    const db = openDb(':memory:');
    const mails = [], pushes = [];
    const app = buildApp({ db,
      config: { adminUser: 'admin', adminPassword: 'test-password', sessionSecret: 'secret', secureCookies: false,
        dbPath: ':memory:', workerToken: 'worker-test', publicUrl: 'https://reports.test', brandName: 'AI-SOTA' },
      mailer: { send: async (m) => { mails.push(m); } },
      pusher: { send: async (m) => { pushes.push(m); } },
    });
    await app.ready();
    try {
      db.setMeta('admin_notify', JSON.stringify({ push: { enabled: true, channel: 'wechat' },
        mail: { enabled: true, to: 'admin@example.com' } }));
      const models = createDiscussionModels(db, { audit: () => {} });
      const topics = createTopicStore(db, { audit: () => {}, discussionModels: models });
      db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, queued_at, created_at, updated_at)
        VALUES(1, 'validation-failure', '补研验收', '正文', 'submitter@example.com', 'queued', 'hash',
        '2026-11-09', '2026-11-09', '2026-11-09')`);
      topics.setMaintenanceGate({ mode: 'validation', validationRunId: 'failure-test', allowlist: [{
        topicId: 1, publicId: 'validation-failure', configDigest: computeConfigDigest(models.active()),
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      }] }, 'test');
      const headers = { authorization: 'Bearer worker-test' };
      const claim = (await app.inject({ method: 'POST', url: '/internal/worker/claim', headers,
        payload: { modelConfigProtocol: 2 } })).json();
      assert.equal(claim.validation, true);
      if (restoreNormal) {
        // 已登记的验收身份在 normal 下仍存在；保持租约代际以便覆盖回调分支。
        db.setMeta('discussion_maintenance_mode', 'normal');
        db.setMeta('discussion_maintenance_gate', JSON.stringify({ mode: 'normal',
          maintenanceGeneration: claim.maintenanceGeneration, allowlist: [] }));
      }
      const lease = { generation: claim.maintenanceGeneration, leaseToken: claim.leaseToken };
      const wait = await app.inject({ method: 'POST', url: '/internal/worker/topics/1/report', headers,
        payload: { ...lease, kind: 'wait', stage: 'r3', message: '余额不足，等待恢复' } });
      assert.equal(wait.statusCode, 200);
      assert.equal(mails.length + pushes.length, 0, '领取和等待不发通知');
      const fail = (payload) => app.inject({ method: 'POST', url: '/internal/worker/topics/1/fail', headers,
        payload: { ...lease, message: '席位交付不完整', ...payload } });
      assert.equal((await fail({ leaseToken: 'wrong' })).statusCode, 409);
      assert.equal(mails.length + pushes.length, 0, '无效回调不得触发告警');
      assert.equal((await fail({})).statusCode, 200);
      await new Promise((ok) => setImmediate(ok));
      assert.equal(db.get('SELECT status FROM topics WHERE id=1').status, 'failed');
      assert.equal(mails.length, 1);
      assert.equal(mails[0].to, 'admin@example.com');
      assert.match(mails[0].subject, /中断/);
      assert.equal(pushes.length, 1);
      assert.equal(pushes[0].channel, 'wechat');
      assert.equal((await fail({})).statusCode, 409);
      await new Promise((ok) => setImmediate(ok));
      assert.equal(mails.length, 1, '重复失败回调不重复告警');
      assert.equal(pushes.length, 1);
      assert.equal(db.get('SELECT COUNT(*) AS n FROM reports').n, 0, '失败不得发布报告');
    } finally { await app.close(); db.close(); }
  }
});

test('validation 普通通知静默且恢复 normal 后仍持久隔离 (P1 Comment 7, 8)', async () => {
  const db = openDb(':memory:');
  const sentMails = [];
  const fakeMailer = {
    send: async (mail) => {
      sentMails.push(mail);
      return { messageId: 'test-1' };
    },
  };

  const app = buildApp({
    db,
    config: {
      adminUser: 'admin',
      adminPassword: 'password-for-test',
      sessionSecret: 'secret',
      secureCookies: false,
      dbPath: ':memory:',
      workerToken: 'model-worker-token',
      publicUrl: 'https://reports.test',
      brandName: 'AI-SOTA',
    },
    mailer: fakeMailer,
  });
  await app.ready();

  try {
    const discussionModels = createDiscussionModels(db, { audit: () => {} });
    const cur = discussionModels.active();
    const digest = cur.configDigest || computeConfigDigest(cur);
    const expiresAt = new Date(Date.now() + 3600000).toISOString();

    // 注入 queued 议题并设置 validation 白名单
    db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, queued_at, created_at, updated_at)
      VALUES(1, 't-val-notify', '验收议题', '正文', 'client@test.com', 'queued', 'hash', '2026-10-30 08:00:00', '2026-10-30', '2026-10-30')`);

    // 设置维护模式为 validation
    const gate = {
      mode: 'validation',
      gateRevision: 'val-rev-1',
      maintenanceGeneration: 2,
      validationRunId: 'val-run-notify-1',
      allowlist: [{ topicId: 1, publicId: 't-val-notify', configDigest: digest, expiresAt }],
    };
    db.setMeta('discussion_maintenance_mode', 'validation');
    db.setMeta('discussion_maintenance_generation', '2');
    db.setMeta('discussion_maintenance_gate', JSON.stringify(gate));

    // 执行器 claim 领取任务
    const claimRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/claim',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { modelConfigProtocol: 2 },
    });
    assert.equal(claimRes.statusCode, 200);
    const claimData = JSON.parse(claimRes.body);
    assert.ok(claimData.topic);
    assert.equal(claimData.validation, true);
    assert.equal(claimData.maintenanceGeneration, 2);
    assert.ok(claimData.leaseToken);

    // 验证：绝对不应调用 mailer.send 发送邮件
    assert.equal(sentMails.length, 0, 'validation 领取任务严禁触发 startedMail');

    // 验收任务中断与重新排队续做同样严禁向提交人发送邮件（中断邮件/恢复邮件均不触发）
    const failRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/topics/1/fail',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { message: '验收运行中断', generation: 2, leaseToken: claimData.leaseToken },
    });
    assert.equal(failRes.statusCode, 200);
    app.topics.requeue(1, 'test');
    const reclaimRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/claim',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { modelConfigProtocol: 2 },
    });
    assert.equal(reclaimRes.statusCode, 200);
    const reclaimData = JSON.parse(reclaimRes.body);
    assert.equal(reclaimData.validation, true);
    assert.equal(reclaimData.resumed, true, '验收任务重新排队领取应标记为续做');
    assert.equal(sentMails.length, 0, 'validation 中断与续做恢复严禁发送提交人邮件');

    // 关键回归复现：管理员结束验收，恢复为 normal 模式
    db.setMeta('discussion_maintenance_mode', 'normal');
    const normalGate = { mode: 'normal', maintenanceGeneration: 2, allowlist: [] };
    db.setMeta('discussion_maintenance_gate', JSON.stringify(normalGate));

    // 恢复 normal 后执行器 complete 提交完成：由于验收身份已持久化，仍严禁发送普通通知
    const compRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/topics/1/complete',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: {
        markdown: '# 最终验收报告',
        title: '完成标题',
        summary: '完成摘要',
        generation: 2,
        leaseToken: reclaimData.leaseToken,
      },
    });
    assert.equal(compRes.statusCode, 200);

    // 验证：恢复 normal 模式后，已持久标记的验收任务提交仍严禁触发通知邮件
    assert.equal(sentMails.length, 0, '恢复 normal 后验收任务完成严禁发送通知邮件');

    // 对照测试：新创建一个普通议题并在 normal 模式下领取，必须正常发送 startedMail
    db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, queued_at, created_at, updated_at)
      VALUES(2, 't-normal-notify', '普通议题', '正文', 'normal@test.com', 'queued', 'hash', '2026-10-30 09:00:00', '2026-10-30', '2026-10-30')`);
    const normalClaim = await app.inject({
      method: 'POST',
      url: '/internal/worker/claim',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { modelConfigProtocol: 2 },
    });
    assert.equal(normalClaim.statusCode, 200);
    assert.equal(sentMails.length, 1, '普通议题在 normal 模式下领取应正常发送邮件');
  } finally {
    await app.close();
    db.close();
  }
});

test('代际 CAS 与租约保护：代际变更后旧 worker 回调被 409 拦截 (P1 Comment 4)', () => {
  const { db, topics } = setup();
  try {
    const res = topics.create({ title: '议题-代际测试', body: '正文', email: 'gen@test.com', publicBaseUrl: 'http://localhost' });
    const t = res.topic;
    db.run("UPDATE topics SET status = 'queued', queued_at = datetime('now') WHERE id = :id", { id: t.id });

    // 1. Generation 1 下领取任务
    const claim1 = topics.claim();
    assert.ok(claim1);
    assert.equal(claim1.maintenanceGeneration, 1);
    assert.ok(claim1.leaseToken);

    // 2. 期间经历维护再恢复：代际从 1 递增至 3
    topics.setMaintenanceGate({ mode: 'maintenance' }, 'admin');
    assert.equal(topics.getMaintenanceGate().maintenanceGeneration, 2);
    topics.setMaintenanceGate({ mode: 'normal' }, 'admin');
    assert.equal(topics.getMaintenanceGate().maintenanceGeneration, 3);

    // 3. 原 worker（持有代际 1）上报进度、提交完成或中断，服务端必须直接拦截抛出 409
    assert.throws(
      () => topics.report(t.id, { stage: 'drafting', generation: 1, leaseToken: claim1.leaseToken }),
      (err) => err.status === 409 && /代际已过期/.test(err.message),
      '旧代际 report 必须被 409 拒绝'
    );
    assert.throws(
      () => topics.complete(t.id, { markdown: '# 终稿', generation: 1, leaseToken: claim1.leaseToken }),
      (err) => err.status === 409 && /代际已过期/.test(err.message),
      '旧代际 complete 必须被 409 拒绝'
    );
    assert.throws(
      () => topics.fail(t.id, '失败原因', { generation: 1, leaseToken: claim1.leaseToken }),
      (err) => err.status === 409 && /代际已过期/.test(err.message),
      '旧代际 fail 必须被 409 拒绝'
    );
  } finally { db.close(); }
});

test('封闭验收期间禁止领取和激活未登记的模型候选 (P1 Comment 6)', () => {
  const { db, topics, discussionModels } = setup();
  try {
    // 1. 在后台暂存一个未登记的模型候选
    const candidateConfig = {
      ...defaultsV2(),
      id: 'unregistered-candidate-cfg',
      configId: 'unregistered-candidate-cfg',
    };
    candidateConfig.configDigest = computeConfigDigest(candidateConfig);

    db.setMeta('discussion_execution_settings_v2', JSON.stringify({
      active: defaultsV2(),
      pending: { config: candidateConfig, status: 'pending', attempts: 0 },
    }));

    const validFuture = new Date(Date.now() + 3600000).toISOString();
    const authorizedDigest = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    // 2. 进入封闭验收模式，白名单中仅登记已授权配置
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-cand-test',
      allowlist: [{ configDigest: authorizedDigest, expiresAt: validFuture }],
    }, 'admin');

    // 3. 执行器尝试 claim 候选：未登记的普通模型候选禁止领取，返回 null
    const claimed = discussionModels.claim({ protocol: 2 });
    assert.equal(claimed, null, '封闭验收期间未登记的模型候选严禁被 claim 领取');

    // 4. 将授权配置（candidate 真实 SHA-256）加入白名单后，允许正常 claim
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-cand-auth',
      allowlist: [{ configDigest: candidateConfig.configDigest, expiresAt: validFuture }],
    }, 'admin');
    const authorizedClaim = discussionModels.claim({ protocol: 2 });
    assert.ok(authorizedClaim);
    assert.equal(authorizedClaim.id, 'unregistered-candidate-cfg');
  } finally { db.close(); }
});

test('HTTP worker 回调省略凭证或伪造租约负例 (P1: 回调租约字段仍为可选，可绕过代际保护)', async () => {
  const db = openDb(':memory:');
  const app = buildApp({
    db,
    config: {
      adminUser: 'admin',
      adminPassword: 'password-for-test',
      sessionSecret: 'secret',
      secureCookies: false,
      dbPath: ':memory:',
      workerToken: 'model-worker-token',
      publicUrl: 'https://reports.test',
      brandName: 'AI-SOTA',
    },
  });
  await app.ready();

  try {
    // 注入议题并在 generation 1 下由 worker claim 领取
    db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, created_at, updated_at)
      VALUES(1, 't-lease-http', '租约测试议题', '正文', 'lease@test.com', 'queued', 'hash', '2026-10-30', '2026-10-30')`);

    const claimRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/claim',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { modelConfigProtocol: 2 },
    });
    assert.equal(claimRes.statusCode, 200);
    const claimData = JSON.parse(claimRes.body);
    const validLeaseToken = claimData.leaseToken;
    assert.ok(validLeaseToken);
    assert.equal(claimData.maintenanceGeneration, 1);

    // 1. 省略 generation 或省略 leaseToken：必须直接返回 409
    const noGenRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/topics/1/complete',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { markdown: '# 终稿', leaseToken: validLeaseToken },
    });
    assert.equal(noGenRes.statusCode, 409);
    assert.ok(JSON.parse(noGenRes.body).error.includes('缺少任务维护代际或租约凭证'));

    const noLeaseRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/topics/1/complete',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { markdown: '# 终稿', generation: 1 },
    });
    assert.equal(noLeaseRes.statusCode, 409);
    assert.ok(JSON.parse(noLeaseRes.body).error.includes('缺少任务维护代际或租约凭证'));

    const noCredsReportRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/topics/1/report',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { kind: 'stage', stage: 'drafting' },
    });
    assert.equal(noCredsReportRes.statusCode, 409);

    const noCredsFailRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/topics/1/fail',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { message: '失败原因' },
    });
    assert.equal(noCredsFailRes.statusCode, 409);

    // 2. 伪造 leaseToken：必须直接返回 409
    const wrongLeaseRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/topics/1/complete',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { markdown: '# 终稿', generation: 1, leaseToken: 'fake-lease-token' },
    });
    assert.equal(wrongLeaseRes.statusCode, 409);
    assert.ok(JSON.parse(wrongLeaseRes.body).error.includes('任务租约不匹配'));

    // 3. 模拟代际递增至 3（经历维护并恢复为 normal）：旧 generation (1) 回调必须返回 409
    db.setMeta('discussion_maintenance_generation', '3');

    const staleGenRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/topics/1/complete',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { markdown: '# 终稿', generation: 1, leaseToken: validLeaseToken },
    });
    assert.equal(staleGenRes.statusCode, 409);
    assert.ok(JSON.parse(staleGenRes.body).error.includes('代际已过期'));

    // 4. 对未被 claim 领取（topic_execution_leases 中无记录）的议题调用 complete：返回 409
    db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, created_at, updated_at)
      VALUES(2, 't-no-lease', '无租约议题', '正文', 'nolease@test.com', 'discussing', 'hash', '2026-10-30', '2026-10-30')`);

    const noRecordRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/topics/2/complete',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { markdown: '# 终稿', generation: 3, leaseToken: 'any-token' },
    });
    assert.equal(noRecordRes.statusCode, 409);
    assert.ok(JSON.parse(noRecordRes.body).error.includes('未找到有效的任务执行租约'));
  } finally {
    await app.close();
    db.close();
  }
});

test('扫描验收队列时只读计算候选摘要，禁止提前冻结普通任务配置快照 (P1: 扫描验收队列提前冻结普通任务)', () => {
  const { db, topics, discussionModels } = setup();
  try {
    // 1. 创建普通议题 A (id 1) 和验收目标议题 B (id 2)
    const resA = topics.create({ title: '普通议题A', body: '正文A', email: 'a@test.com', publicBaseUrl: 'http://localhost' });
    const tA = resA.topic;
    db.run("UPDATE topics SET status = 'queued', queued_at = '2026-10-30 08:00:00' WHERE id = :id", { id: tA.id });

    const resB = topics.create({ title: '验收议题B', body: '正文B', email: 'b@test.com', publicBaseUrl: 'http://localhost' });
    const tB = resB.topic;
    db.run("UPDATE topics SET status = 'queued', queued_at = '2026-10-30 09:00:00' WHERE id = :id", { id: tB.id });

    const curActive = discussionModels.active();
    const digestActive = curActive.configDigest || computeConfigDigest(curActive);
    const validFuture = new Date(Date.now() + 3600000).toISOString();

    // 2. 开启封闭验收模式，白名单只允许议题 B
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-run-read-only',
      allowlist: [{ topicId: tB.id, publicId: tB.public_id, configDigest: digestActive, expiresAt: validFuture }],
    }, 'admin');

    // 3. 执行器 claim：遍历 queued 列表，跳过 A，领取 B
    const claimedB = topics.claim();
    assert.ok(claimedB);
    assert.equal(claimedB.topic.id, tB.id);
    assert.equal(claimedB.validation, true);

    // 4. 关键验证：普通议题 A 绝不能被提前写入 topic_model_configs 快照
    const cfgA = db.get('SELECT * FROM topic_model_configs WHERE topic_id = :id', { id: tA.id });
    assert.equal(cfgA, undefined, '扫描验收队列时普通议题 A 严禁被提前冻结配置快照');

    // 5. 管理员更新全局活动配置（修改 skeptic 的 effort 为 low）
    const updated = {
      ...curActive,
      rows: curActive.rows.map((r) => (r.id === 'skeptic' ? { ...r, effort: 'low' } : r)),
    };
    updated.configDigest = computeConfigDigest(updated);
    db.setMeta('discussion_model_settings', JSON.stringify({ active: updated }));

    // 议题 B 验收完成
    db.run("UPDATE topics SET status = 'completed' WHERE id = :id", { id: tB.id });

    // 恢复为 normal 模式
    topics.setMaintenanceGate({ mode: 'normal' }, 'admin');

    // 6. 执行器领取普通议题 A：此时议题 A 首次运行，必须冻结并使用最新的全局配置快照
    const claimedA = topics.claim();
    assert.ok(claimedA);
    assert.equal(claimedA.topic.id, tA.id);

    const snapshotA = db.get('SELECT * FROM topic_model_configs WHERE topic_id = :id', { id: tA.id });
    assert.ok(snapshotA, '普通议题 A 首次开始时写入快照');
    const parsedSnapshotA = JSON.parse(snapshotA.snapshot);
    const skepticRow = parsedSnapshotA.rows.find((r) => r.id === 'skeptic');
    assert.equal(skepticRow.effort, 'low', '普通议题 A 首次运行必须绑定更新后的最新配置，而非旧配置');
  } finally { db.close(); }
});

test('议题删除级联清理关联表，编号复用杜绝继承旧验收身份与抑制通知 (P2: 验收记录未随议题删除清理)', async () => {
  const db = openDb(':memory:');
  const sentMails = [];
  const fakeMailer = {
    send: async (mail) => {
      sentMails.push(mail);
      return { messageId: 'test-reuse' };
    },
  };

  const app = buildApp({
    db,
    config: {
      adminUser: 'admin',
      adminPassword: 'password-for-test',
      sessionSecret: 'secret',
      secureCookies: false,
      dbPath: ':memory:',
      workerToken: 'model-worker-token',
      publicUrl: 'https://reports.test',
      brandName: 'AI-SOTA',
    },
    mailer: fakeMailer,
  });
  await app.ready();

  try {
    const discussionModels = createDiscussionModels(db, { audit: () => {} });
    const cur = discussionModels.active();
    const digest = cur.configDigest || computeConfigDigest(cur);
    const validFuture = new Date(Date.now() + 3600000).toISOString();

    // 1. 创建验收议题（ID 100，publicId: 't-val-old'）并在 validation 模式下运行完成
    db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, queued_at, created_at, updated_at)
      VALUES(100, 't-val-old', '旧验收议题', '正文', 'val@test.com', 'queued', 'hash', '2026-10-30 08:00:00', '2026-10-30', '2026-10-30')`);

    const gate = {
      mode: 'validation',
      gateRevision: 'rev-reuse-1',
      maintenanceGeneration: 2,
      validationRunId: 'val-run-clean',
      allowlist: [{ topicId: 100, publicId: 't-val-old', configDigest: digest, expiresAt: validFuture }],
    };
    db.setMeta('discussion_maintenance_mode', 'validation');
    db.setMeta('discussion_maintenance_generation', '2');
    db.setMeta('discussion_maintenance_gate', JSON.stringify(gate));

    const claimRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/claim',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { modelConfigProtocol: 2 },
    });
    const claimData = JSON.parse(claimRes.body);
    assert.equal(claimData.validation, true);

    // 完成验收议题
    const compRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/topics/100/complete',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: {
        markdown: '# 验收终稿',
        generation: 2,
        leaseToken: claimData.leaseToken,
      },
    });
    assert.equal(compRes.statusCode, 200);

    // 此时各关联表中应有 ID 100 的记录
    assert.ok(db.get('SELECT * FROM topic_validation_records WHERE topic_id = 100'));
    assert.ok(db.get('SELECT * FROM topic_execution_leases WHERE topic_id = 100'));
    assert.ok(db.get('SELECT * FROM topic_model_configs WHERE topic_id = 100'));

    // 2. 调用 topics.remove 删除议题 100
    app.topics.remove(100);

    // 验证：关联表中的记录必须全部被级联清理！
    assert.equal(db.get('SELECT * FROM topic_validation_records WHERE topic_id = 100'), undefined, 'topic_validation_records 必须被级联清理');
    assert.equal(db.get('SELECT * FROM topic_execution_leases WHERE topic_id = 100'), undefined, 'topic_execution_leases 必须被级联清理');
    assert.equal(db.get('SELECT * FROM topic_model_configs WHERE topic_id = 100'), undefined, 'topic_model_configs 必须被级联清理');

    // 3. 恢复 normal 模式，复用 ID 100 创建全新的普通议题（publicId: 't-normal-new'）
    db.setMeta('discussion_maintenance_mode', 'normal');
    const normalGate = { mode: 'normal', maintenanceGeneration: 3, allowlist: [] };
    db.setMeta('discussion_maintenance_generation', '3');
    db.setMeta('discussion_maintenance_gate', JSON.stringify(normalGate));

    db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, queued_at, created_at, updated_at)
      VALUES(100, 't-normal-new', '新普通议题', '正文', 'normal-new@test.com', 'queued', 'hash', '2026-10-30 09:00:00', '2026-10-30', '2026-10-30')`);

    // 4. 执行器领取复用 ID 100 的新议题
    const newClaimRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/claim',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { modelConfigProtocol: 2 },
    });
    assert.equal(newClaimRes.statusCode, 200);
    const newClaimData = JSON.parse(newClaimRes.body);
    assert.equal(newClaimData.topic.id, 100);
    assert.equal(newClaimData.topic.publicId, 't-normal-new');
    assert.equal(newClaimData.validation, false, '编号复用议题严禁继承旧议题的 validation 身份');

    // 验证：领取普通议题时正常触发 startedMail 通知邮件，杜绝被误抑制
    assert.equal(sentMails.length, 1, '新议题领取应正常发送邮件通知');
  } finally {
    await app.close();
    db.close();
  }
});

test('effort 为 null 与 high 必须生成完全不同的配置摘要 (P1: null 与 high 生成相同摘要)', () => {
  // 1. v2 协议下测试
  const cfgV2Null = defaultsV2();
  const hostRef = cfgV2Null.host.bindingRef;
  cfgV2Null.bindings[hostRef].effort = null;

  const cfgV2High = defaultsV2();
  cfgV2High.bindings[hostRef].effort = 'high';

  const digestV2Null = computeConfigDigest(cfgV2Null);
  const digestV2High = computeConfigDigest(cfgV2High);
  assert.ok(digestV2Null && digestV2High);
  assert.notEqual(digestV2Null, digestV2High, 'v2 中 effort: null 与 effort: "high" 必须生成不同摘要');

  // 2. v1 协议下测试
  const cfgV1Null = {
    protocol: 1,
    rows: [
      { id: 'skeptic', provider: 'codex', model: 'gpt-6.1-sol', effort: null },
    ],
  };
  const cfgV1High = {
    protocol: 1,
    rows: [
      { id: 'skeptic', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
    ],
  };
  const digestV1Null = computeConfigDigest(cfgV1Null);
  const digestV1High = computeConfigDigest(cfgV1High);
  assert.ok(digestV1Null && digestV1High);
  assert.notEqual(digestV1Null, digestV1High, 'v1 中 effort: null 与 effort: "high" 必须生成不同摘要');

  // 3. 验证白名单中登记 null 摘要时，high 配置的任务在 validation 模式下被拦截
  const { db, topics } = setup();
  try {
    const res = topics.create({ title: 'Null测试议题', body: '正文', email: 'null@test.com', publicBaseUrl: 'http://localhost' });
    const t = res.topic;
    db.run("UPDATE topics SET status = 'queued', queued_at = datetime('now') WHERE id = :id", { id: t.id });

    // 当前系统配置为 high
    const curActive = defaultsV2();
    curActive.bindings[curActive.host.bindingRef].effort = 'high';
    curActive.configDigest = computeConfigDigest(curActive);
    db.setMeta('discussion_execution_settings_v2', JSON.stringify({ active: curActive }));

    // 白名单中登记 null 摘要
    const validFuture = new Date(Date.now() + 3600000).toISOString();
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-effort-diff',
      allowlist: [{ topicId: t.id, publicId: t.public_id, configDigest: digestV2Null, expiresAt: validFuture }],
    }, 'admin');

    // 领取必须返回 null（因为当前配置是 high，与白名单中的 null 摘要严格不匹配）
    assert.equal(topics.claim(), null, '当前配置为 high 时，不能匹配白名单中的 null 摘要');
  } finally { db.close(); }
});

test('恢复快照篡改模型但保留旧合规摘要时，严格拒绝并阻断验收放行 (P1: 恢复快照换模型留旧摘要)', async () => {
  const db = openDb(':memory:');
  const app = buildApp({
    db,
    config: {
      adminUser: 'admin',
      adminPassword: 'password-for-test',
      sessionSecret: 'secret',
      secureCookies: false,
      dbPath: ':memory:',
      workerToken: 'model-worker-token',
      publicUrl: 'https://reports.test',
      brandName: 'AI-SOTA',
    },
  });
  await app.ready();

  try {
    const legitConfig = defaultsV2();
    const legitDigest = computeConfigDigest(legitConfig);
    const validFuture = new Date(Date.now() + 3600000).toISOString();

    // 注入一个处于 discussing 状态的议题
    db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, started_at, created_at, updated_at)
      VALUES(50, 't-tamper', '防篡改议题', '正文', 'tamper@test.com', 'discussing', 'hash', datetime('now'), '2026-10-30', '2026-10-30')`);

    // 设置 validation 白名单，仅允许合规配置 legitDigest
    const gate = {
      mode: 'validation',
      gateRevision: 'rev-tamper-1',
      maintenanceGeneration: 2,
      validationRunId: 'val-anti-tamper',
      allowlist: [{ topicId: 50, publicId: 't-tamper', configDigest: legitDigest, expiresAt: validFuture }],
    };
    db.setMeta('discussion_maintenance_mode', 'validation');
    db.setMeta('discussion_maintenance_generation', '2');
    db.setMeta('discussion_maintenance_gate', JSON.stringify(gate));

    // 构造篡改后的模型配置：修改了 binding-host 的 modelId，但假冒保留了旧的合规摘要 legitDigest
    const tamperedConfig = structuredClone(legitConfig);
    tamperedConfig.bindings['binding-host'].modelId = 'unauthorized-malicious-model';
    tamperedConfig.configDigest = legitDigest; // 故意伪造旧摘要

    // 1. worker 调用 POST /internal/worker/topics/50/model-config 尝试恢复快照
    // 服务端必须校验真实内容哈希并抛出 409 拒绝！
    const recoverRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/topics/50/model-config',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { config: tamperedConfig },
    });
    assert.equal(recoverRes.statusCode, 409);
    assert.ok(JSON.parse(recoverRes.body).error.includes('快照配置摘要与内容不匹配'));

    // 2. 模拟即使绕过接口通过直接修改数据库写入了篡改模型 + 伪造旧摘要的快照
    db.run('INSERT OR REPLACE INTO topic_model_configs(topic_id, public_id, snapshot) VALUES(:id, :pid, :snapshot)', {
      id: 50,
      pid: 't-tamper',
      snapshot: JSON.stringify(tamperedConfig),
    });

    // 3. 执行器尝试 claim 领取任务：服务端必须按快照实际内容重新计算摘要，绝不信任篡改的旧摘要！
    // 白名单比对失败，必须拒绝领取，返回 topic: null！
    const claimRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/claim',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { modelConfigProtocol: 2 },
    });
    assert.equal(claimRes.statusCode, 200);
    const claimData = JSON.parse(claimRes.body);
    assert.equal(claimData.topic, null, '换掉模型保留旧摘要的议题严禁被当作白名单验收任务放行！');
  } finally {
    await app.close();
    db.close();
  }
});

test('拒绝 upstream 与 upstreamProviderId 冲突别名，且摘要与派发优先级严格对齐 (P1: 上游别名相反优先级碰撞)', async () => {
  const { db, topics, discussionModels } = setup();
  try {
    const legit = defaultsV2();
    legit.bindings['binding-advisor'] = {
      ...legit.bindings['binding-advisor'],
      runnerType: 'opencode',
      modelId: 'gemini-2.5-pro',
      effort: 'medium',
      upstream: 'google',
      upstreamProviderId: 'google',
      originVendor: 'google',
      modelFamily: 'gemini',
      originAssurance: 'approved-route',
    };
    const legitDigest = computeConfigDigest(legit);

    // 保留 upstream='google'，但将 upstreamProviderId 篡改为 'other-google-endpoint'
    const conflicting = structuredClone(legit);
    conflicting.bindings['binding-advisor'].upstream = 'google';
    conflicting.bindings['binding-advisor'].upstreamProviderId = 'other-google-endpoint';
    conflicting.configDigest = legitDigest;

    // 1. 即使直接调用 computeConfigDigest，两者的摘要也绝不相同
    const conflictingDigest = computeConfigDigest(conflicting);
    assert.notEqual(conflictingDigest, legitDigest, '冲突的 upstream 与 upstreamProviderId 绝不能生成相同摘要');

    // 2. recover 必须拒绝冲突别名或摘要不匹配的快照
    const res = topics.create({ title: '别名冲突议题', body: '正文', email: 'alias@test.com', publicBaseUrl: 'http://localhost' });
    const t = res.topic;
    db.run("UPDATE topics SET status = 'discussing', started_at = datetime('now') WHERE id = :id", { id: t.id });
    const discussingTopic = topics.get(t.id);

    assert.throws(
      () => discussionModels.recover(discussingTopic, conflicting),
      /上游通道字段冲突|不匹配/,
      'recover 必须拒绝 upstream 与 upstreamProviderId 冲突的快照'
    );

    // 3. 即使直接注入数据库，验收 claim 也因摘要不同被拦截
    db.run('INSERT OR REPLACE INTO topic_model_configs(topic_id, public_id, snapshot) VALUES(:id, :pid, :snapshot)', {
      id: t.id,
      pid: t.public_id,
      snapshot: JSON.stringify(conflicting),
    });
    const validFuture = new Date(Date.now() + 3600000).toISOString();
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-alias-conflict',
      allowlist: [{ topicId: t.id, publicId: t.public_id, configDigest: legitDigest, expiresAt: validFuture }],
    }, 'admin');

    assert.equal(topics.claim(), null, '含冲突上游别名的快照绝不能以原摘要通过验收 claim');
  } finally {
    db.close();
  }
});

test('摘要算法升级后待校验候选按新版内容摘要授权，拒绝旧缓存摘要与升级前旧租约 (P1: 摘要升级后待校验候选仍按旧摘要授权)', () => {
  const { db, topics, discussionModels } = setup();
  try {
    db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), modelConfig: { protocol: 2 } }));

    // 构造含 null effort 的待校验候选，模拟升级前遗留的旧缓存 configDigest
    const candidateCfg = defaultsV2();
    candidateCfg.id = 'cand-null-effort-upgrade';
    candidateCfg.configId = 'cand-null-effort-upgrade';
    candidateCfg.bindings['binding-skeptic'].effort = null;

    const currentContentDigest = computeConfigDigest(candidateCfg);
    const legacyCachedDigest = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    assert.notEqual(currentContentDigest, legacyCachedDigest);

    // 模拟数据库中持久化了升级前的旧缓存摘要与升级前的旧租约
    const validFuture = new Date(Date.now() + 3600000).toISOString();
    const legacyCandidate = structuredClone(candidateCfg);
    legacyCandidate.configDigest = legacyCachedDigest;

    db.setMeta('discussion_execution_settings_v2', JSON.stringify({
      changeId: candidateCfg.id,
      active: defaultsV2(),
      pending: {
        config: legacyCandidate,
        status: 'validating',
        results: [],
        attempts: 1,
        generation: 1,
        lease: {
          token: 'legacy-pre-upgrade-token',
          until: validFuture,
          generation: 1,
          maintenanceGeneration: 2,
          isValidation: true,
        },
      },
    }));

    // 1. 验收白名单若登记旧缓存摘要 legacyCachedDigest：claim 与 finish 均必须拒绝
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-legacy-digest',
      allowlist: [{ configDigest: legacyCachedDigest, expiresAt: validFuture }],
    }, 'admin');

    // maintenanceGeneration 此时为 2，与 legacy lease 的 maintenanceGeneration 一致
    assert.equal(discussionModels.claim({ protocol: 2 }), null, '白名单仅登记旧缓存摘要时，禁止 claim 领取');
    assert.throws(
      () => discussionModels.finish({
        id: candidateCfg.id,
        token: 'legacy-pre-upgrade-token',
        generation: 1,
        inventory: {},
        results: [],
      }),
      (err) => err.status === 503,
      '白名单仅登记旧缓存摘要时，finish 必须以 503 拒绝激活'
    );

    // 2. 验收白名单登记新版内容摘要 currentContentDigest：
    //    升级前的旧租约因摘要与当前重算值不匹配，finish 仍须以 409 拒绝旧租约，而 claim 可失效旧租约并重新领取！
    topics.setMaintenanceGate({
      mode: 'validation',
      validationRunId: 'val-current-digest',
      allowlist: [{ configDigest: currentContentDigest, expiresAt: validFuture }],
    }, 'admin');

    // 同步 legacy lease 的 maintenanceGeneration 以单独验证摘要升级对旧租约的拦截
    const rawState = JSON.parse(db.getMeta('discussion_execution_settings_v2'));
    rawState.pending.lease.maintenanceGeneration = 3;
    db.setMeta('discussion_execution_settings_v2', JSON.stringify(rawState));

    assert.throws(
      () => discussionModels.finish({
        id: candidateCfg.id,
        token: 'legacy-pre-upgrade-token',
        generation: 1,
        inventory: {},
        results: [],
      }),
      (err) => err.status === 409 && /摘要已变更或升级/.test(err.message),
      '升级前旧租约必须因摘要升级被 finish 409 拒绝'
    );

    // 按新版内容摘要登记后，claim 成功作废旧租约并领取候选
    const claimed = discussionModels.claim({ protocol: 2 });
    assert.ok(claimed, '白名单登记新版内容摘要时，claim 必须成功领取');
    assert.equal(claimed.id, candidateCfg.id);
    assert.equal(claimed.config.configDigest, currentContentDigest, '领取的配置必须携带新版内容摘要');

    // 使用新领取的租约完成校验并激活
    const roleIds = ['host', 'primary-chair', 'skeptic', 'advisor', 'verifier', 'secondary-chair', 'final-review'];
    const finishRes = discussionModels.finish({
      id: claimed.id,
      token: claimed.token,
      generation: claimed.generation,
      inventory: {},
      results: roleIds.map((id) => ({ id, status: 'passed', method: 'list', reason: 'ok' })),
    });
    assert.equal(finishRes.ok, true);
    assert.equal(finishRes.active, candidateCfg.id);
    assert.equal(discussionModels.active().configDigest, currentContentDigest);
  } finally {
    db.close();
  }
});

test('升级前保存的不兼容待校验候选自动隔离标记为失败，不阻断普通议题领取、info 与配置重置 (P1: 不兼容旧待校验候选阻断任务领取与重置)', async () => {
  const db = openDb(':memory:');
  const app = buildApp({
    db,
    config: {
      adminUser: 'admin',
      adminPassword: 'password-for-test',
      sessionSecret: 'secret',
      secureCookies: false,
      dbPath: ':memory:',
      workerToken: 'model-worker-token',
      publicUrl: 'https://reports.test',
      brandName: 'AI-SOTA',
    },
  });
  await app.ready();

  try {
    db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), modelConfig: { protocol: 2 } }));

    // 构造上一版本 save() 真实生成的数据库记录：
    // active 保持合法 defaultsV2()，pending 为主主持使用 OpenCode + openrouter/anthropic/claude-sonnet-5-5 的待校验候选
    const validActive = defaultsV2();
    const legacyPendingCfg = defaultsV2();
    legacyPendingCfg.id = 'legacy-openrouter-chair-cand';
    legacyPendingCfg.configId = 'legacy-openrouter-chair-cand';
    const chairRef = legacyPendingCfg.council.seats.find((s) => s.id === 'primary-chair').bindingRef;
    legacyPendingCfg.bindings[chairRef] = {
      runnerType: 'opencode',
      connectionId: 'conn-opencode',
      connectionRevision: '1',
      credentialRef: 'cred-opencode',
      modelId: 'openrouter/anthropic/claude-sonnet-5-5',
      effort: 'high',
      upstreamProviderId: null,
      originVendor: 'unknown',
      modelFamily: 'unknown',
      originAssurance: 'unknown',
      capabilityProfile: 'v2',
      safetyProfile: 'v2',
      quotaScopeId: 'quota-opencode',
    };
    legacyPendingCfg.configDigest = computeConfigDigest(legacyPendingCfg);

    db.setMeta('discussion_execution_settings_v2', JSON.stringify({
      changeId: legacyPendingCfg.id,
      active: validActive,
      pending: {
        config: legacyPendingCfg,
        status: 'pending',
        results: [],
        lease: {
          token: 'pre-upgrade-cand-lease',
          until: new Date(Date.now() + 3600000).toISOString(),
          generation: 1,
          maintenanceGeneration: 1,
          isValidation: false,
        },
        attempts: 1,
        generation: 1,
      },
      inventory: null,
      refresh: null,
    }));

    // 注入一条处于 queued 状态的普通议题
    db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, queued_at, created_at, updated_at)
      VALUES(88, 't-upgrade-claim', '升级回归测试议题', '正文', 'up@test.com', 'queued', 'hash', datetime('now'), '2026-10-30', '2026-10-30')`);

    const discussionModels = createDiscussionModels(db, { audit: () => {} });

    // 1. info() 正常读取，不抛 400，且不兼容的 pending 被自动隔离标记为 failed、清除 lease
    const infoBefore = discussionModels.info();
    assert.equal(infoBefore.active.id, validActive.id);
    assert.equal(infoBefore.pending.status, 'failed', '不兼容的旧待校验候选必须被单独标记为 failed');
    assert.equal(infoBefore.pending.lease, null, '不兼容候选的旧租约必须被清除');

    // 2. 该不兼容候选不能被模型校验 worker 领取
    assert.equal(discussionModels.claim({ protocol: 2 }), null);

    // 3. 普通议题通过 HTTP /internal/worker/claim 正常领取（返回 200，绝不能返回 400），议题转为 discussing
    const claimRes = await app.inject({
      method: 'POST',
      url: '/internal/worker/claim',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { modelConfigProtocol: 2 },
    });
    assert.equal(claimRes.statusCode, 200, `Expected 200 from /internal/worker/claim, got ${claimRes.statusCode}: ${claimRes.body}`);
    const claimBody = JSON.parse(claimRes.body);
    assert.ok(claimBody.topic, '普通议题必须被成功领取');
    assert.equal(claimBody.topic.id, 88);
    assert.equal(claimBody.topic.status, 'discussing');
    assert.equal(claimBody.topic.modelConfig.id, validActive.id, '议题快照应采用原有效配置');

    // 4. save(..., { reset: true }) 正常执行重置，不因旧候选报错
    const resetCfg = discussionModels.save({ protocol: 2, revision: discussionModels.info().changeId }, 'admin', { reset: true });
    assert.equal(resetCfg.protocol, 2);
    const infoAfterReset = discussionModels.info();
    assert.equal(infoAfterReset.pending.status, 'pending');
    assert.equal(infoAfterReset.pending.config.id, resetCfg.id);

    // 5. 对照场景：升级前已通过 save -> claim -> finish 激活的不兼容 active 配置，
    //    升级后自动将旧 active 隔离为 failed 并回退到安全基线，同时保持新版准入约束、普通议题领取与配置重置正常可用
    const legacyActivatedCfg = structuredClone(legacyPendingCfg);
    legacyActivatedCfg.id = 'legacy-openrouter-activated-cfg';
    legacyActivatedCfg.configId = 'legacy-openrouter-activated-cfg';
    const roleIds = ['host', 'primary-chair', 'skeptic', 'advisor', 'verifier', 'secondary-chair', 'final-review'];
    db.setMeta('discussion_execution_settings_v2', JSON.stringify({
      changeId: legacyActivatedCfg.id,
      active: legacyActivatedCfg,
      activeContext: '[]',
      needsRevalidation: false,
      pending: {
        config: structuredClone(legacyActivatedCfg),
        status: 'passed',
        results: roleIds.map((id) => ({ id, status: 'passed', method: 'list', reason: 'ok' })),
        lease: null,
        attempts: 1,
        generation: 1,
        checkedAt: '2026-11-01T00:00:00Z',
      },
      inventory: null,
      refresh: null,
    }));

    // 注入第二条 queued 普通议题（先将 88 置为 completed 以腾出执行队列）
    db.run("UPDATE topics SET status = 'completed', finished_at = datetime('now') WHERE id = 88");
    db.run(`INSERT INTO topics(id, public_id, title, body, email, status, access_hash, queued_at, created_at, updated_at)
      VALUES(89, 't-upgrade-active-claim', '已激活旧配置升级测试议题', '正文', 'up2@test.com', 'queued', 'hash', datetime('now'), '2026-10-30', '2026-10-30')`);

    // 5a. info() 正常返回：active 已安全回退至 baseline-default，旧不兼容配置降级保存在 isolatedActive 与 failed pending 中
    const infoActivated = discussionModels.info();
    assert.equal(infoActivated.active.id, 'baseline-default', '不兼容的旧 active 必须自动回退为安全基线配置');
    assert.equal(infoActivated.pending.status, 'failed', '旧已激活的不兼容配置在 pending 中应标记为 failed');
    assert.equal(infoActivated.isolatedActive.id, legacyActivatedCfg.id, '旧不兼容 active 应保存在 isolatedActive 供审计追溯');

    // 5b. HTTP /internal/worker/claim 正常返回 200 并领取议题 89，且采用安全基线配置而非不兼容的 openrouter 配置
    const claimRes2 = await app.inject({
      method: 'POST',
      url: '/internal/worker/claim',
      headers: { authorization: 'Bearer model-worker-token' },
      payload: { modelConfigProtocol: 2 },
    });
    assert.equal(claimRes2.statusCode, 200, `Expected 200 from /internal/worker/claim, got ${claimRes2.statusCode}: ${claimRes2.body}`);
    const claimBody2 = JSON.parse(claimRes2.body);
    assert.ok(claimBody2.topic, '普通议题 89 必须被成功领取');
    assert.equal(claimBody2.topic.id, 89);
    assert.equal(claimBody2.topic.status, 'discussing');
    assert.equal(claimBody2.topic.modelConfig.id, 'baseline-default', '新领取的议题必须采用回退后的安全基线配置');

    // 5c. 新版准入约束依然严格生效：尝试重新保存 openrouter/anthropic/claude-sonnet-5-5 仍被 400 拒绝
    assert.throws(
      () => discussionModels.save({
        protocol: 2,
        revision: discussionModels.info().changeId,
        'primary-chair_runner': 'opencode',
        'primary-chair_model': 'openrouter/anthropic/claude-sonnet-5-5',
      }, 'admin'),
      /未经审核的未知来源/,
      '新版准入约束必须继续拒绝未经审核的 OpenCode 来源'
    );

    // 5d. 管理员执行 save(..., { reset: true }) 正常成功
    const resetCfg2 = discussionModels.save({ protocol: 2, revision: discussionModels.info().changeId }, 'admin', { reset: true });
    assert.equal(resetCfg2.protocol, 2);
    assert.equal(discussionModels.info().pending.status, 'pending');
  } finally {
    await app.close();
    db.close();
  }
});

test('损坏的封闭验收控制状态在议题、设置展示和候选领取中一致闭锁', () => {
  const { db, topics, discussionModels } = setup();
  try {
    db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), modelConfig: { protocol: 2 } }));
    const candidate = discussionModels.save({ protocol: 2 }, 'admin', { reset: true });
    const allowlist = [{ configDigest: computeConfigDigest(candidate), expiresAt: new Date(Date.now() + 3600000).toISOString() }];
    db.setMeta('discussion_maintenance_mode', 'validation');
    for (const raw of ['{', 'null', '[]', JSON.stringify({ validationRunId: null, allowlist }),
      JSON.stringify({ validationRunId: 'test', allowlist: {} })]) {
      db.setMeta('discussion_maintenance_gate', raw);
      assert.equal(topics.getMaintenanceGate().mode, 'maintenance', raw);
      assert.equal(discussionModels.info().maintenanceMode, 'maintenance', raw);
      assert.equal(discussionModels.claim({ protocol: 2 }), null, raw);
    }
    db.setMeta('discussion_maintenance_gate', JSON.stringify({ validationRunId: 'test', allowlist: [
      { ...allowlist[0], expiresAt: '2000-01-01T00:00:00Z' }, { configDigest: 'bad', expiresAt: allowlist[0].expiresAt },
    ] }));
    assert.deepEqual(topics.getMaintenanceGate().allowlist, []);
    assert.equal(discussionModels.claim({ protocol: 2 }), null);
    db.setMeta('discussion_maintenance_gate', JSON.stringify({ validationRunId: 'test', allowlist }));
    db.setMeta('discussion_maintenance_generation', 'bad');
    assert.equal(topics.getMaintenanceGate().mode, 'maintenance');
    assert.equal(discussionModels.claim({ protocol: 2 }), null);
    db.setMeta('discussion_maintenance_generation', '1');
    assert.equal(topics.getMaintenanceGate().mode, 'validation');
    assert.ok(discussionModels.claim({ protocol: 2 })?.token);
  } finally { db.close(); }
});

test('v2 基线默认配置也拒绝旧 worker 领取，v2 worker 可正常领取', async () => {
  const db = openDb(':memory:');
  const app = buildApp({ db, config: { adminUser: 'admin', adminPassword: 'password-for-test', sessionSecret: 'secret',
    dbPath: ':memory:', workerToken: 'test-worker', publicUrl: 'https://reports.test' } });
  await app.ready();
  try {
    const cfg = defaultsV2();
    db.setMeta('discussion_execution_settings_v2', JSON.stringify({ active: cfg, changeId: cfg.id, activeContext: '[]', pending: null, refresh: null }));
    db.run(`INSERT INTO topics(public_id,title,body,email,status,access_hash,queued_at,created_at,updated_at)
      VALUES('v2-baseline','测试','正文','test@example.com','queued','hash',datetime('now'),datetime('now'),datetime('now'))`);
    const headers = { authorization: 'Bearer test-worker' };
    for (const modelConfigProtocol of [0, 1]) {
      const res = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers, payload: { modelConfigProtocol } });
      assert.equal(res.statusCode, 409, res.body);
      assert.match(res.body, /protocol 2/);
    }
    const res = await app.inject({ method: 'POST', url: '/internal/worker/claim', headers, payload: { modelConfigProtocol: 2 } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().topic.modelConfig.id, 'baseline-default');
  } finally { await app.close(); db.close(); }
});
