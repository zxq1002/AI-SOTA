import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';
import { createBriefingStore } from '../src/services/briefings.js';
import { briefingPage, briefingsPage } from '../src/views/briefings.js';

const clock = () => new Date('2026-10-13T01:00:00Z');
function service(db, options = {}) {
  return createBriefingStore(db, { store: createStore(db), publicUrl: 'https://sources.test', clock, ...options });
}
function fixture(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  let hook;
  const briefings = service(db, { beforeCommit: (info) => hook?.(info) });
  return {
    db,
    briefings,
    setHook: (value) => {
      hook = value;
    },
  };
}
const input = (feed) => ({
  feed_id: feed.id,
  brief_date: '2026-10-13',
  title: '科技日报',
  generated_at: clock().toISOString(),
  markdown: '这是完整公开的每日科技资讯内容。',
});
function credential(briefings, feed, transports = ['http', 'mcp'], feeds = [feed.id]) {
  return briefings.createToken({
    name: '自动推送',
    channel_key: feed.channel_key,
    feed_ids: feeds,
    transports,
    scopes: ['briefings:submit', 'briefings:read-own'],
  });
}
const hasCode = (code) => (e) => e.code === code;

test('v10 升级保留来源键、系列与旧令牌，既有双入口由原凭据继续限制', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'briefing-sources-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'legacy.sqlite');
  let db = openDb(path),
    briefings = service(db);
  const feed = briefings.createFeed({ channel_key: 'muse', name: '已有日报', publish_policy: 'auto_first' });
  const token = credential(briefings, feed, ['http']);
  const first = briefings.submit(input(feed), briefings.authenticate(token.token, 'http'), { transport: 'http' });
  const version = briefings.get(first.briefing_id).current_version_id;
  const names = JSON.stringify(briefings.channels());
  db.exec('DROP TABLE briefing_channels; ALTER TABLE briefing_feeds DROP COLUMN transports; ALTER TABLE briefing_oauth_clients DROP COLUMN client_secret_hash; ALTER TABLE briefing_oauth_clients DROP COLUMN token_endpoint_auth_method; ALTER TABLE briefing_oauth_tokens DROP COLUMN scope;');
  db.run("INSERT INTO meta(key,value) VALUES('briefing_channels',:names)", { names });
  db.setMeta('schema_version', '10');
  db.close();
  db = openDb(path);
  briefings = service(db);
  try {
    assert.equal(db.getMeta('schema_version'), '12');
    assert.equal(briefings.listChannels().length, 5);
    assert.deepEqual(briefings.getFeed(feed.id).transports, ['mcp', 'http']);
    assert.equal(briefings.getFeed(feed.id).channel_key, 'muse');
    assert.equal(briefings.get(first.briefing_id).current_version_id, version);
    assert.equal(
      briefings.submit(input(feed), briefings.authenticate(token.token, 'http'), { transport: 'http' }).duplicate,
      true,
    );
    assert.throws(() => briefings.authenticate(token.token, 'mcp'), hasCode('invalid_transport'));
  } finally {
    db.close();
  }
  db = openDb(path);
  assert.equal(service(db).listChannels().length, 5);
  db.close();
});

test('自定义来源持久化、名称规范化去重，改名保留凭据归属和已有版本', (t) => {
  const { db, briefings } = fixture(t);
  const feed = briefings.createFeed({
    channel_name: '  Ｍｙ Agent  ',
    name: '我的日报',
    transports: ['http'],
    publish_policy: 'auto_first',
  });
  assert.equal(feed.channel_name, 'My Agent');
  assert.match(feed.channel_key, /^bc_/);
  const another = briefings.createFeed({ channel_name: 'my agent', name: '另一个任务', transports: ['mcp'] });
  assert.equal(another.channel_key, feed.channel_key);
  assert.equal(briefings.listChannels().length, 6);
  assert.equal(another.publish_policy, 'manual_review');
  const token = credential(briefings, feed, ['http']);
  const received = briefings.submit(input(feed), briefings.authenticate(token.token, 'http'), { transport: 'http' });
  const before = briefings.get(received.briefing_id);
  briefings.renameChannel(feed.channel_key, '新来源 <img src=x onerror=1>');
  const after = briefings.get(before.id);
  assert.equal(after.feed.channel_key, feed.channel_key);
  assert.equal(after.current_version_id, before.current_version_id);
  assert.equal(briefings.authenticate(token.token, 'http').channelKey, feed.channel_key);
  assert.equal(briefings.listTokens()[0].channel_name, '新来源 <img src=x onerror=1>');
  const page = String(briefingPage({ briefing: after }));
  assert.match(page, /新来源 &lt;img/);
  assert.ok(!page.includes('<img src=x'));
  const list = String(briefingsPage({ feeds: briefings.listPublicFeeds(), list: briefings.listPublic({}) }));
  assert.match(list, /新来源 &lt;img/);
  const reopened = service(db);
  assert.equal(reopened.getFeed(feed.id).channel_name, after.feed.channel_name);
  assert.throws(() => briefings.renameChannel(feed.channel_key, 'CHATGPT'), hasCode('source_name_exists'));
  assert.throws(() => briefings.renameChannel('chatgpt', '其他名字'));
});

test('新增来源与系列事务原子化，非法协议或字段不会留下孤立来源', (t) => {
  const { db, briefings } = fixture(t);
  for (const transports of [[], ['sse'], ['http', 'http'], 'mcp', null]) {
    assert.throws(() => briefings.createFeed({ channel_name: '不能残留的来源', name: '任务', transports }));
  }
  for (const channel_name of ['', '字'.repeat(81), 'bad\0name'])
    assert.throws(() => briefings.createFeed({ channel_name, name: '任务', transports: ['mcp'] }));
  assert.throws(() => briefings.createFeed({ channel_key: 'claude', channel_name: '冲突', name: '任务' }));
  assert.equal(briefings.listChannels().length, 5);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_feeds').n, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action='briefing.source_create'").n, 0);
});

test('同一来源可分别使用 MCP 与 HTTP，提交需同时满足系列和凭据协议权限', (t) => {
  const { db, briefings } = fixture(t);
  const mcp = briefings.createFeed({ channel_name: '自建智能体', name: 'MCP任务', transports: ['mcp'] });
  const http = briefings.createFeed({ channel_key: mcp.channel_key, name: 'HTTP任务', transports: ['http'] });
  const token = credential(briefings, mcp, ['mcp', 'http'], [mcp.id, http.id]);
  const byHttp = briefings.authenticate(token.token, 'http'),
    byMcp = briefings.authenticate(token.token, 'mcp');
  assert.throws(() => briefings.submit(input(mcp), byHttp, { transport: 'http' }), hasCode('invalid_transport'));
  assert.throws(() => briefings.submit(input(http), byMcp, { transport: 'mcp' }), hasCode('invalid_transport'));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefings').n, 0);
  assert.equal(briefings.submit(input(mcp), byMcp, { transport: 'mcp' }).submission_status, 'pending_review');
  assert.equal(briefings.submit(input(http), byHttp, { transport: 'http' }).submission_status, 'pending_review');
  assert.throws(() => credential(briefings, http, ['mcp']));
  const readOnly = briefings.createToken({
    name: '只读',
    channel_key: mcp.channel_key,
    feed_ids: [mcp.id],
    transports: ['http'],
    scopes: ['briefings:read-own'],
  });
  assert.throws(
    () => briefings.submit(input(mcp), briefings.authenticate(readOnly.token, 'http'), { transport: 'http' }),
    hasCode('insufficient_scope'),
  );
});

test('关闭协议保留已上架内容和状态查询；在途收紧协议在最终事务拒绝且不消耗额度', (t) => {
  const { db, briefings, setHook } = fixture(t);
  const feed = briefings.createFeed({
    channel_name: '自动化推送器',
    name: '日报',
    transports: ['http', 'mcp'],
    publish_policy: 'auto_first',
  });
  const token = credential(briefings, feed),
    identity = briefings.authenticate(token.token, 'http');
  setHook(() => briefings.updateFeed(feed.id, { transports: ['mcp'] }));
  assert.throws(() => briefings.submit(input(feed), identity, { transport: 'http' }), hasCode('invalid_transport'));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefings').n, 0);
  assert.equal(briefings.listTokens()[0].received_count, 0);
  setHook(undefined);
  briefings.updateFeed(feed.id, { transports: ['mcp', 'http'] });
  const first = briefings.submit(input(feed), identity, { transport: 'http' });
  briefings.updateFeed(feed.id, { transports: ['mcp'] });
  assert.equal(
    briefings.getOwnStatus(feed.id, '2026-10-13', identity, { transport: 'http' }).briefing_status,
    'published',
  );
  assert.equal(briefings.listPublic({}).items[0].id, first.briefing_id);
  assert.throws(() => briefings.submit(input(feed), identity, { transport: 'http' }), hasCode('invalid_transport'));
  briefings.revokeToken(token.id);
  assert.throws(
    () => briefings.getOwnStatus(feed.id, '2026-10-13', identity, { transport: 'http' }),
    hasCode('invalid_token'),
  );
});

test('未发布的自定义来源不会出现在公开筛选里', (t) => {
  const { briefings } = fixture(t);
  briefings.createFeed({ channel_name: '内部未公开来源', name: '内部简报', transports: ['http'] });
  const publicFeeds = briefings.listPublicFeeds();
  assert.deepEqual(publicFeeds, []);
  const page = String(briefingsPage({ feeds: publicFeeds, list: briefings.listPublic({}) }));
  assert.ok(!page.includes('内部未公开来源'));
});
