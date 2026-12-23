// 提交前检查：项目文档白名单与 .gitignore 保持一致，其余 Markdown 一律视为报告文件
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProjectDoc, FORBIDDEN, maskOpaqueHashesForWordScan } from '../scripts/check-sensitive.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = ['README.md', 'CHANGELOG.md', 'public/fonts/README.md', 'docs/architecture.md', 'docs/新文档.md'];
const REPORTS = ['报告-v1.0.md', 'docs/sub/报告.md', 'docs/README.markdown.md/x.md', 'reports/README.md', 'src/README.md', 'deploy/CHANGELOG.md'];

test('项目文档放行，其他 Markdown 视为报告文件', () => {
  for (const f of DOCS) assert.equal(isProjectDoc(f), true, f);
  for (const f of REPORTS) assert.equal(isProjectDoc(f), false, f);
});

test('.gitignore 与提交前检查的文档范围一致', () => {
  // git check-ignore：退出码 0 表示被忽略，1 表示不被忽略
  const ignored = (f) => spawnSync('git', ['check-ignore', '-q', '--no-index', f], { cwd: ROOT }).status === 0;
  for (const f of DOCS) assert.equal(ignored(f), false, `${f} 不应被忽略`);
  for (const f of REPORTS) assert.equal(ignored(f), true, `${f} 应被忽略`);
});

test('.gitignore 与 FORBIDDEN 规则共同拦截 .api-key.* 本地密钥文件', () => {
  const ignored = (f) => spawnSync('git', ['check-ignore', '-q', '--no-index', f], { cwd: ROOT }).status === 0;
  const keys = ['.api-key.ds', '.api-key.exa', '.api-key.tavily', 'nested/.api-key.token'];
  for (const f of keys) {
    assert.equal(ignored(f), true, `${f} 应被 .gitignore 忽略`);
    assert.ok(FORBIDDEN.some(([re]) => re.test(f)), `${f} 应命中 FORBIDDEN 拦截规则`);
  }
});

test('maskOpaqueHashesForWordScan：等长屏蔽 40 位 Git SHA 与标准 sha512 SRI 哈希，保留正文与短串', () => {
  const gitSha = '0123456789abcdef0123456789abcdef01234567';
  const sri = `sha512-${'AbCdEf0123456789+/'.repeat(4)}AbCdEf01234567==`;
  const text = `commit ${gitSha}\n"integrity": "${sri}"\nplain sha512-short secretWord`;
  const masked = maskOpaqueHashesForWordScan(text);
  assert.equal(masked.length, text.length);
  assert.equal(masked.split('\n').length, text.split('\n').length);
  assert.ok(!masked.includes(gitSha));
  assert.ok(!masked.includes(sri.toLowerCase()));
  assert.ok(masked.includes('sha512-short'));
  assert.ok(masked.includes('secretword'));
});
