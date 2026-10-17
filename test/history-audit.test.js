import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { auditHistory } from '../src/lib/history-audit.js';

const run = promisify(execFile);

test('核对报告列出隐藏章节位置与待复核项', () => {
  const content = '# 示例\n\n| 项目 | 内容 |\n|---|---|\n| 版本 | v1.0 |\n\n## 更新历史\n\n- v0.9 草稿\n\n## 1. 正文\n\n内容。\n\n## 2. 版本管理策略\n\n内容。\n';
  const a = auditHistory({ title: '示例', content });
  assert.equal(a.hidden.length, 1);
  assert.equal(a.hidden[0].title, '更新历史');
  assert.equal(a.hidden[0].where, '文首');
  assert.match(a.hidden[0].preview, /v0\.9 草稿/);
  assert.deepEqual(a.suspects, ['2. 版本管理策略'], '元信息表的版本行不列入，正文中含相关词的章节列为待复核');
  assert.ok(a.words[1] < a.words[0]);
});

test('部署前核对脚本按站点地址拉取全部公开报告', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'history-audit-'));
  const config = {
    siteTitle: '测试站点', siteTagline: '测试', publicUrl: '', adminUser: 'admin', adminPassword: 'pass-for-test', sessionSecret: 's',
    publishToken: 'env-token', secureCookies: false, trustProxy: false, maxUploadMB: 5, draftTtlDays: 14, dbPath: ':memory:',
    backupDir: join(tmp, 'b'), dataDir: tmp, localConfigPath: join(tmp, 'none.json'),
  };
  const db = openDb(':memory:');
  const app = buildApp({ config, db });
  t.after(async () => { await app.close(); db.close(); rmSync(tmp, { recursive: true, force: true }); });
  const publish = (filename, content) => app.inject({ method: 'POST', url: '/api/v1/publish', payload: { filename, content, category: 'external' }, headers: { authorization: 'Bearer env-token' } });
  assert.equal((await publish('文首历史-v1.1.md', '# 文首历史 [测试]\n\n## 更新历史\n\n- v1.0 首版条目\n\n## 1. 正文\n\n这是一段足够长的正文内容，用于验证核对脚本。\n')).statusCode, 200);
  assert.equal((await publish('无历史.md', '# 无历史\n\n这是一段足够长的正文内容，没有更新历史章节。\n')).statusCode, 200);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const { stdout } = await run(process.execPath, ['scripts/check-history.mjs', address], { env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' } });
  assert.match(stdout, /■ 文首历史 \[测试\]/);
  assert.match(stdout, /隐藏：\[文首 第 \d+–\d+ 行\] 更新历史｜.*v1\.0 首版条目/);
  assert.match(stdout, /■ 无历史 .*\n  隐藏：无/);
  assert.match(stdout, /共 2 篇；有隐藏章节 1 篇/);
});
