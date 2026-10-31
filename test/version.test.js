// 版本号与更新日期一致：package.json、README、docs/ 各文档与 CHANGELOG 最新条目
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GROUP } from '../src/content/group.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(ROOT, f), 'utf8');

test('关于页引擎版本与执行器文档的当前固定插件版本一致', () => {
  const [, pinned] = read('docs/discussion-worker.md').match(/内部固定 claude-octopus `([0-9]+\.[0-9]+\.[0-9]+)`/) || [];
  assert.ok(pinned, '执行器文档须明确声明当前固定插件版本');
  assert.equal(GROUP.engine.version, `${pinned}（讨论组固定副本）`);
});

test('关于页来源提交与讨论组锁定提交一致', () => {
  const [, commit] = read('discuss/discussion-group.lock').match(/^DISCUSSION_COMMIT=([0-9a-f]{40})$/m) || [];
  assert.ok(commit, '讨论组锁定文件须声明完整提交号');
  assert.ok(GROUP.source.includes(`锁定提交 ${commit.slice(0, 7)}`), '关于页不能展示过时的讨论组来源提交');
});

test('项目与文档版本号、更新日期一致', () => {
  const v = `v${JSON.parse(read('package.json')).version}`;
  assert.equal(JSON.parse(read('package-lock.json')).version, v.slice(1), 'package-lock.json');

  // CHANGELOG 最新条目给出版本与日期，其余文档以它为准
  const changelog = read('CHANGELOG.md');
  const [, latest, date] = changelog.match(/^\| (v\d+\.\d+\.\d+) \| (\d{4}-\d{2}-\d{2}) \|/m) || [];
  assert.equal(latest, v, 'CHANGELOG.md 最新条目版本');
  assert.match(changelog, new RegExp(`当前版本 ${v} · 更新日期 ${date} ·`), 'CHANGELOG.md 页首');

  const readme = read('README.md');
  assert.match(readme, new RegExp(`^\\| 版本 \\| ${v} \\|$`, 'm'), 'README.md 首页版本');
  assert.match(readme, new RegExp(`^\\| 更新日期 \\| ${date} \\|$`, 'm'), 'README.md 首页更新日期');
  assert.match(readme, new RegExp(`当前为 ${v}（${date}）`), 'README.md 版本说明');
  for (const f of readdirSync(join(ROOT, 'docs')).filter((x) => x.endsWith('.md'))) {
    assert.match(read(`docs/${f}`), new RegExp(`版本 ${v} · 更新日期 ${date} ·`), `docs/${f}`);
  }
});
