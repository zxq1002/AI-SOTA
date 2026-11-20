// 讨论完成与中断复用管理员通知；与提交人邮件、重新排队和渠道故障的边界。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';

const worker = { authorization: 'Bearer admin-notice-worker', host: '127.0.0.1:3080' };
const adminEmail = 'admin@example.com';
const readerEmail = 'reader@example.com';
const privateBody = '内部讨论要求，不应放入管理员通知正文。';
const privateResult = '仅在后台查看的终稿正文。';
const privateError = '内部诊断详情，不应直接推送。';
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function setup(t, { push = true, mail = true, pushAvailable = true, mailAvailable = true,
  failPush = false, failMail = false, hangPush = false, pushReturns = undefined, pushError = null, publicUrl = 'https://reports.test' } = {}) {
  const db = openDb(':memory:');
  const sent = [], pushed = [];
  db.setMeta('admin_notify', JSON.stringify({ push: { enabled: push, channel: 'wechat' }, mail: { enabled: mail, to: adminEmail } }));
  const app = buildApp({ db, config: {
    siteTitle: '测试站点', brandName: '测试品牌', publicUrl, sessionSecret: 'notice-test-secret',
    workerToken: 'admin-notice-worker', secureCookies: false, maxUploadMB: 5,
    localConfigPath: '/nonexistent/topic-admin-notice.json',
  }, pusher: pushAvailable ? { send: async (msg) => {
    if (pushError) throw pushError;
    if (failPush) throw new Error('push unavailable');
    // 模拟三次请求都在等待响应：send 永不结束，验证业务状态先落库、接口先返回
    if (hangPush) return new Promise(() => {});
    pushed.push(msg);
    // 桩推送可能返回任意非对象值（如数组 push 的返回长度），验证回执归一
    return pushReturns;
  } } : null, mailer: mailAvailable ? { send: async (msg) => {
    if (failMail && msg.to === adminEmail) throw new Error('mail unavailable');
    sent.push(msg);
  } } : null });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });

  let count = 0;
  function seed(kind = 'report_review') {
    count++;
    if (kind === 'report_review') {
      const draft = app.store.createDraft({ sourceName: `待审议报告-${count}.md`, raw: '# 待审议报告\n\n原报告正文。',
        actor: 'test', overrides: { target: 'new', visibility: 'private' } });
      const report = app.store.commitDraft(draft.id, {}, 'test').report;
      const topic = app.topics.createReportReview({ reportId: report.id, versionId: report.current_version_id, reportBodyMaxWords: 1000, body: privateBody }, 'test');
      return { topic, report };
    }
    const created = app.topics.create({ title: `读者议题-${count}`, body: privateBody, email: readerEmail });
    app.topics.verifyByCode(created.topic.public_id, created.verifyCode);
    return { topic: app.topics.approve(created.topic.id, 'test') };
  }

  const result = (topic, status) => {
    const lease = db.get('SELECT * FROM topic_execution_leases WHERE topic_id = :id', { id: topic.id });
    return app.inject({ method: 'POST', url: `/internal/worker/topics/${topic.id}/${status === 'completed' ? 'complete' : 'fail'}`,
      headers: worker, payload: status === 'completed'
        ? { markdown: `# 终稿\n\n${privateResult}`, title: '终稿', summary: privateResult, generation: lease?.generation, leaseToken: lease?.lease_token }
        : { message: privateError, generation: lease?.generation, leaseToken: lease?.lease_token } });
  };
  return { app, db, sent, pushed, seed, result };
}

for (const kind of ['discussion', 'report_review']) {
  for (const status of ['completed', 'failed']) {
    test(`${kind} ${status}：按后台渠道通知，重复回调不重复发送`, async (t) => {
      const s = await setup(t);
      const { topic, report } = s.seed(kind);
      assert.equal(s.app.topics.claim().topic.id, topic.id);
      const response = await s.result(topic, status);
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(s.app.topics.get(topic.id).status, status);
      await flush();

      const adminMessages = s.sent.filter((msg) => msg.to === adminEmail);
      assert.equal(adminMessages.length, 1);
      assert.equal(s.pushed.length, 1);
      assert.equal(s.pushed[0].channel, 'wechat');
      const expected = `${kind === 'report_review' ? '报告再次审议' : '议题讨论'}${status === 'completed' ? '完成' : '中断'}`;
      assert.ok(s.pushed[0].title.includes(expected));
      assert.ok(adminMessages[0].subject.includes(expected));
      for (const content of [s.pushed[0].content, adminMessages[0].text]) {
        assert.ok(content.includes(topic.title));
        assert.ok(content.includes(`https://reports.test/admin/topics/${topic.id}`));
        assert.ok(!content.includes('127.0.0.1'));
        for (const hidden of [privateBody, privateResult, privateError]) assert.ok(!content.includes(hidden));
        if (status === 'failed') assert.match(content, /查看原因并处理/);
        else assert.match(content, kind === 'report_review' ? /原报告尚未更新/ : /报告尚未发布/);
      }
      const readerMessages = s.sent.filter((msg) => msg.to === readerEmail);
      assert.equal(readerMessages.length, kind === 'discussion' ? 1 : 0);
      if (kind === 'discussion') {
        assert.match(readerMessages[0].subject, status === 'completed' ? /讨论完成/ : /讨论中断/);
        assert.ok(readerMessages[0].text.includes(`https://reports.test/topics/${topic.public_id}`));
        // 提交人邮件不携带面向管理员的内部正文与中断详情
        for (const hidden of [privateBody, privateResult, privateError]) assert.ok(!readerMessages[0].text.includes(hidden));
      }
      assert.ok(s.sent.every((msg) => [adminEmail, readerEmail].includes(msg.to)));
      if (report) assert.equal(s.app.store.getReport(report.id).current_version_id, report.current_version_id);
      // 每次通知触发记录一条 PushPlus 最终结果；注入的桩推送无回执，按「已受理（缺少流水号）」记录
      const notifyEvents = s.app.topics.events(topic.id, { includeInternal: true }).filter((e) => e.kind === 'notify');
      assert.equal(notifyEvents.length, 1);
      assert.ok(notifyEvents[0].internal);
      assert.match(notifyEvents[0].message, /管理员 PushPlus 通知已受理.*缺少流水号.*尝试 1 次/);
      assert.ok(notifyEvents[0].message.includes(topic.title));
      assert.ok(!s.app.topics.events(topic.id).some((e) => e.kind === 'notify'), '通知结果动态仅后台可见');

      assert.equal((await s.result(topic, status)).statusCode, 409);
      await flush();
      assert.equal(s.sent.filter((msg) => msg.to === adminEmail).length, 1);
      assert.equal(s.pushed.length, 1);
    });
  }

  test(`${kind}：重新排队后再次中断及完成都会通知`, async (t) => {
    const s = await setup(t);
    const { topic } = s.seed(kind);
    for (const status of ['failed', 'failed', 'completed']) {
      if (s.app.topics.get(topic.id).status === 'failed') s.app.topics.requeue(topic.id, 'test');
      assert.equal(s.app.topics.claim().topic.id, topic.id);
      assert.equal((await s.result(topic, status)).statusCode, 200);
      await flush();
    }
    assert.equal(s.pushed.length, 3);
    assert.equal(s.sent.filter((msg) => msg.to === adminEmail).length, 3);
    assert.match(s.pushed[0].title, /中断/);
    assert.match(s.pushed[1].title, /中断/);
    assert.match(s.pushed[2].title, /完成/);
    // 提交人侧：discussion 中断两次各发一封通用中断邮件，完成发完成邮件；report_review 不发
    const readerMails = s.sent.filter((msg) => msg.to === readerEmail);
    if (kind === 'discussion') {
      assert.equal(readerMails.length, 3);
      assert.match(readerMails[0].subject, /讨论中断/);
      assert.match(readerMails[1].subject, /讨论中断/);
      assert.match(readerMails[2].subject, /讨论完成/);
    } else {
      assert.equal(readerMails.length, 0);
    }
  });
}

for (const options of [
  { name: '仅推送', push: true, mail: false, pushes: 2, mails: 0 },
  { name: '仅邮件', push: false, mail: true, pushes: 0, mails: 2 },
  { name: '全部关闭', push: false, mail: false, pushes: 0, mails: 0 },
  { name: '渠道未配置', pushAvailable: false, mailAvailable: false, pushes: 0, mails: 0 },
]) {
  test(`管理员通知遵循渠道设置：${options.name}`, async (t) => {
    const s = await setup(t, options);
    for (const status of ['completed', 'failed']) {
      const { topic } = s.seed();
      s.app.topics.claim();
      assert.equal((await s.result(topic, status)).statusCode, 200);
      assert.equal(s.app.topics.get(topic.id).status, status);
      await flush();
    }
    assert.equal(s.pushed.length, options.pushes);
    assert.equal(s.sent.length, options.mails);
  });
}

for (const options of [{ failPush: true }, { failMail: true }, { failPush: true, failMail: true }]) {
  test(`通知渠道失败不影响完成或中断，也不阻断另一渠道：${JSON.stringify(options)}`, async (t) => {
    const s = await setup(t, options);
    for (const status of ['completed', 'failed']) {
      const { topic } = s.seed();
      s.app.topics.claim();
      assert.equal((await s.result(topic, status)).statusCode, 200);
      await flush();
      assert.equal(s.app.topics.get(topic.id).status, status);
      const all = s.app.topics.events(topic.id, { includeInternal: true });
      // PushPlus 每次通知触发记录一条最终结果（成功「已受理」、失败含分类与终态）；邮件失败沿用「邮件」动态
      const mailEvents = all.filter((e) => e.kind === 'mail');
      const notifyEvents = all.filter((e) => e.kind === 'notify');
      assert.equal(mailEvents.length, Number(!!options.failMail));
      assert.ok(mailEvents.every((e) => e.internal && /管理员邮件通知发送失败/.test(e.message)));
      assert.equal(notifyEvents.length, 1);
      assert.ok(notifyEvents[0].internal);
      if (options.failPush) assert.match(notifyEvents[0].message, /管理员 PushPlus 通知发送失败/);
      else assert.match(notifyEvents[0].message, /管理员 PushPlus 通知已受理/);
      assert.ok(notifyEvents[0].message.includes(status === 'completed' ? '完成' : '中断'), '通知动态可对应到本次事件');
      assert.ok(!s.app.topics.events(topic.id).some((e) => ['mail', 'notify'].includes(e.kind)), '通知动态仅后台可见');
    }
    assert.equal(s.pushed.length, options.failPush ? 0 : 2);
    assert.equal(s.sent.length, options.failMail ? 0 : 2);
  });
}

test('推送发送仍挂起时，中断已先落库并返回，终态通知动态延后写入', async (t) => {
  const s = await setup(t, { hangPush: true });
  const { topic } = s.seed();
  assert.equal(s.app.topics.claim().topic.id, topic.id);
  const response = await s.result(topic, 'failed');
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(s.app.topics.get(topic.id).status, 'failed', '发送挂起时业务状态已落库');
  const notifyEvents = s.app.topics.events(topic.id, { includeInternal: true }).filter((e) => e.kind === 'notify');
  assert.equal(notifyEvents.length, 0, '发送未结束时没有终态通知动态');
});

test('桩推送返回非对象或异常回执时按「已受理（缺少流水号，1 次）」记录', async (t) => {
  for (const weird of [7, true, 'ok', [1], { serial: { nested: true } }, { attempts: 'x' }]) {
    const s = await setup(t, { pushReturns: weird });
    const { topic } = s.seed();
    s.app.topics.claim();
    assert.equal((await s.result(topic, 'failed')).statusCode, 200);
    await flush();
    const events = s.app.topics.events(topic.id, { includeInternal: true }).filter((e) => e.kind === 'notify');
    assert.equal(events.length, 1, JSON.stringify(weird));
    assert.match(events[0].message, /管理员 PushPlus 通知已受理（.*，缺少流水号，尝试 1 次）/, JSON.stringify(weird));
    assert.ok(!events[0].message.includes('undefined'), JSON.stringify(weird));
    assert.ok(!events[0].message.includes('[object Object]'), JSON.stringify(weird));
  }
});

test('有超时请求且未确认受理时，整条动态以「请求超时，送达未知」开头并保留业务码与尝试次数', async (t) => {
  const { PushPlusError } = await import('../src/lib/pushplus.js');
  // 首次超时、第二次业务码 900：停止重试，最终状态为请求超时，送达未知
  const err = new PushPlusError('PushPlus 拒绝：账号受限（业务码 900）', { category: 'rejected', code: 900, attempts: 2, outcome: 'failed' });
  err.timedOut = true;
  const s = await setup(t, { pushError: err });
  const { topic } = s.seed();
  s.app.topics.claim();
  assert.equal((await s.result(topic, 'failed')).statusCode, 200);
  await flush();
  const events = s.app.topics.events(topic.id, { includeInternal: true }).filter((e) => e.kind === 'notify');
  assert.equal(events.length, 1);
  assert.match(events[0].message, /^管理员 PushPlus 通知：请求超时，送达未知（/, '标题与最终状态一致');
  assert.ok(events[0].message.includes('业务码 900'));
  assert.ok(events[0].message.includes('尝试 2 次'));
  assert.ok(!events[0].message.includes('通知发送失败'), '不再以「发送失败」开头与终态矛盾');
});

test('「送达未知」场景的整条动态同样以最终状态开头', async (t) => {
  const { PushPlusError } = await import('../src/lib/pushplus.js');
  // HTTP 200 缺少业务码：响应无法判读、送达未知（非超时场景）
  const err = new PushPlusError('PushPlus 响应无法判读', { category: 'unreadable', outcome: 'unknown', attempts: 1 });
  const s = await setup(t, { pushError: err });
  const { topic } = s.seed();
  s.app.topics.claim();
  assert.equal((await s.result(topic, 'failed')).statusCode, 200);
  await flush();
  const events = s.app.topics.events(topic.id, { includeInternal: true }).filter((e) => e.kind === 'notify');
  assert.equal(events.length, 1);
  assert.match(events[0].message, /^管理员 PushPlus 通知：送达未知（/, '以「送达未知」开头');
  assert.ok(events[0].message.includes('PushPlus 响应无法判读'));
  assert.ok(!events[0].message.includes('通知发送失败'), '标题与终态一致');
});

test('再审议没有 SMTP 或 PUBLIC_URL 时仍可完成并推送，省略不可用的链接', async (t) => {
  const s = await setup(t, { mailAvailable: false, publicUrl: '' });
  const { topic } = s.seed();
  s.app.topics.claim();
  assert.equal((await s.result(topic, 'completed')).statusCode, 200);
  await flush();
  assert.equal(s.pushed.length, 1);
  assert.match(s.pushed[0].title, /报告再次审议完成/);
  assert.ok(!s.pushed[0].content.includes('http'));
  assert.ok(!s.pushed[0].content.includes('处理：'));
});
