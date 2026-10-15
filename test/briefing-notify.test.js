import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';
import { createBriefingStore } from '../src/services/briefings.js';
import { briefingPendingNotice, createBriefingPendingNotifier, BRIEFING_REVIEW_REASONS } from '../src/lib/briefing-notify.js';

const receipt = { briefing_id: 'bb_1', feed_id: 'bf_1', brief_date: '2026-10-15', submission_status: 'pending_review', briefing_status: 'draft', review_reason: 'sensitive_decision', duplicate: false };

test('待审通知只含系列、日期、原因等元数据，并给出审核链接', () => {
  const notice = briefingPendingNotice({ receipt, feed: { name: '每日速览', channel_name: 'ChatGPT' }, credential: 'oauth', transport: 'mcp', adminUrl: 'https://site.test/admin/briefings/bb_1' });
  assert.equal(notice.title, '待审核简报：每日速览 2026-10-15');
  for (const text of ['来源：ChatGPT', '系列：每日速览', '归属日：2026-10-15', `原因：${BRIEFING_REVIEW_REASONS.sensitive_decision}`, '提交方式：MCP（OAuth 授权）', '审核：https://site.test/admin/briefings/bb_1']) assert.ok(notice.content.includes(text), text);
  assert.ok(!notice.content.includes('公开版本'), '无公开版本时不提示替换');
  const revision = briefingPendingNotice({ receipt: { ...receipt, briefing_status: 'published', review_reason: 'unknown_reason' }, feed: null, credential: 'fixed', transport: 'http', adminUrl: '' });
  assert.match(revision.content, /原因：需要人工审核/);
  assert.match(revision.content, /提交方式：HTTP API（固定令牌）/);
  assert.match(revision.content, /当前公开版本保持不变/);
  assert.match(revision.title, /bf_1/);
  assert.ok(!revision.content.includes('审核：'));
});

function setup(t, settings) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = createStore(db);
  const briefings = createBriefingStore(db, { store, publicUrl: 'https://site.test' });
  const feed = briefings.createFeed({ channel_key: 'chatgpt', name: '每日速览' }, 'admin');
  if (settings) db.setMeta('admin_notify', JSON.stringify(settings));
  const sent = { push: [], mail: [] }, logs = [];
  const make = ({ pushFails = false, mailFails = false, pusher = true, mailer = true } = {}) => createBriefingPendingNotifier({
    db, briefings,
    config: { publicUrl: 'https://site.test', siteTitle: '站点', brandName: '品牌' },
    pusher: pusher ? { send: async (msg) => { if (pushFails) throw new Error('PushPlus 返回 500'); sent.push.push(msg); } } : null,
    mailer: mailer ? { send: async (msg) => { if (mailFails) throw new Error('SMTP 不可用'); sent.mail.push(msg); } } : null,
    log: { warn: (...args) => logs.push(args) },
  });
  return { feed, sent, logs, make, input: { receipt: { ...receipt, feed_id: feed.id }, credential: 'oauth', transport: 'mcp' } };
}

test('按“设置”页启用的方式发送：PushPlus 渠道与接收邮箱沿用管理员通知配置', async (t) => {
  const f = setup(t, { push: { enabled: true, channel: 'wechat' }, mail: { enabled: true, to: 'admin@example.com' } });
  const result = await f.make()(f.input);
  assert.deepEqual(result, { attempted: 2, delivered: 2 });
  assert.equal(f.sent.push[0].channel, 'wechat');
  assert.equal(f.sent.push[0].title, '待审核简报：每日速览 2026-10-15');
  assert.match(f.sent.push[0].content, /审核：https:\/\/site\.test\/admin\/briefings\/bb_1/);
  assert.equal(f.sent.mail[0].to, 'admin@example.com');
  assert.equal(f.sent.mail[0].subject, '【品牌】待审核简报：每日速览 2026-10-15');
  assert.match(f.sent.mail[0].text, /此邮件由系统自动发送/);
});

test('关闭的方式不发送；单一渠道失败只记日志，不抛出，不影响另一渠道', async (t) => {
  const off = setup(t, { push: { enabled: false, channel: 'cmcc' }, mail: { enabled: false, to: '' } });
  assert.deepEqual(await off.make()(off.input), { attempted: 0, delivered: 0 });
  assert.equal(off.sent.push.length + off.sent.mail.length, 0);
  const partial = setup(t, { push: { enabled: true, channel: 'cmcc' }, mail: { enabled: true, to: 'admin@example.com' } });
  assert.deepEqual(await partial.make({ pushFails: true })(partial.input), { attempted: 2, delivered: 1 });
  assert.equal(partial.logs.length, 1);
  assert.equal(partial.logs[0][0].code, 'BRIEFING_PENDING_NOTICE_FAILED');
  assert.equal(partial.logs[0][0].channel, 'PushPlus');
  const missing = setup(t, { push: { enabled: true, channel: 'cmcc' }, mail: { enabled: true, to: 'admin@example.com' } });
  assert.deepEqual(await missing.make({ pusher: false, mailer: false })(missing.input), { attempted: 0, delivered: 0 });
});
