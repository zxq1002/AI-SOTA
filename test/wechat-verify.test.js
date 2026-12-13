// 微信域名校验文件：必须位于站点根路径，内容与微信后台给出的校验串完全一致，且不能被缓存。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';

const VERIFY_PATH = '/57b81101cfaf6b39824afbd257ca6711.txt';
const VERIFY_TOKEN = '7563b71e33c0db5f8a6ff6e9760dae717b953025';

async function setup(t) {
  const db = openDb(':memory:');
  const app = buildApp({ db, mailer: null, config: {
    siteTitle: '测试站点', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'wechat-pass',
    sessionSecret: 'test-secret', secureCookies: false, maxUploadMB: 5, localConfigPath: '/nonexistent/wechat.json',
  } });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  return app;
}

test('微信域名校验文件在根路径按精确内容返回且不缓存', async (t) => {
  const app = await setup(t);
  const res = await app.inject(VERIFY_PATH);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /^text\/plain; charset=utf-8/);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.body, VERIFY_TOKEN, '校验串必须与微信后台完全一致，不能有额外换行');

  const head = await app.inject({ method: 'HEAD', url: VERIFY_PATH });
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, '');

  // 只放行这一个固定文件名，相似路径仍按不存在处理
  assert.equal((await app.inject('/57b81101cfaf6b39824afbd257ca6711.txt.bak')).statusCode, 404);
  assert.equal((await app.inject('/57b81101cfaf6b39824afbd257ca6711')).statusCode, 404);
});
