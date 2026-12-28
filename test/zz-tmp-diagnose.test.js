// 站内报告内部路由的独立冒烟校验（详细回归见 topics.test.js）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';

test('站内报告内部路由拒绝缺失令牌并返回私有 no-store', async (t) => {
  const db = openDb(':memory:');
  const app = buildApp({
    db,
    config: {
      siteTitle: '测试站点', siteTagline: '测试', publicUrl: 'https://reports.test',
      adminUser: 'admin', adminPassword: 'pass-for-test-1', sessionSecret: 'secret',
      secureCookies: false, maxUploadMB: 5, draftTtlDays: 14, workerToken: 'wt-smoke',
      dbPath: ':memory:', backupDir: '/tmp/ai-sota-smoke-backups', dataDir: '/tmp/ai-sota-smoke-data',
      localConfigPath: '/tmp/ai-sota-smoke-none.json',
    },
    mailer: { send: async () => {} },
  });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const res = await app.inject({ url: '/internal/worker/reports/search?query=smoke', headers: { host: 'reports.test' } });
  assert.equal(res.statusCode, 401);
  assert.equal(res.headers['cache-control'], 'private, no-store');
});
