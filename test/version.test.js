// 版本号一致：package.json、README、docs/ 各文档与 CHANGELOG 最新条目
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(ROOT, f), 'utf8');

test('项目与文档版本号一致', () => {
  const v = `v${JSON.parse(read('package.json')).version}`;
  assert.equal(JSON.parse(read('package-lock.json')).version, v.slice(1), 'package-lock.json');
  assert.match(read('README.md'), new RegExp(`^\\| 版本 \\| ${v} \\|$`, 'm'), 'README.md');
  const changelog = read('CHANGELOG.md');
  assert.match(changelog, new RegExp(`当前版本 ${v} ·`), 'CHANGELOG.md 页首');
  assert.equal(changelog.match(/^\| (v\d+\.\d+\.\d+) \|/m)?.[1], v, 'CHANGELOG.md 最新条目');
  for (const f of readdirSync(join(ROOT, 'docs')).filter((x) => x.endsWith('.md'))) {
    assert.match(read(`docs/${f}`), new RegExp(`版本 ${v} ·`), `docs/${f}`);
  }
});
