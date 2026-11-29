// 版本号与更新日期一致：package.json、README、docs/ 各文档与 CHANGELOG 最新条目
// 包含合并前三大自检：
// 1. 本仓讨论组锁定文件与契约样本一致性检查（外部讨论组主干领先或不同时仅提示、不阻断）；
// 2. 本项目及文档版本号、执行器版本号在涉及改动时同步更新，遵循 x.y.z 三位版本规则；
// 3. 代码改动需要检查文档是否需要同步更新，避免文档内容陈旧。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GROUP } from '../src/content/group.js';
import { defaultsV2 } from '../src/services/discussion-models.js';
import {
  parseSemver,
  assertValidBump,
  checkDiscussionLockSync,
  checkSemverAndExecutors,
  checkDocsFreshnessAndPlaceholders,
  runAllChecks,
} from '../scripts/check-pre-merge.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(ROOT, f), 'utf8');

test('关于页引擎版本与执行器文档的当前固定插件版本一致', () => {
  const [, pinned] = read('docs/discussion-worker.md').match(/内部固定 claude-octopus `([0-9]+\.[0-9]+\.[0-9]+)`/) || [];
  assert.ok(pinned, '执行器文档须明确声明当前固定插件版本');
  assert.equal(GROUP.engine.version, `${pinned}（讨论组固定副本）`);
});

test('自检 1：本仓锁定与契约样本一致（外部讨论组版本不同时仅提示、不阻断）', () => {
  const results = checkDiscussionLockSync();
  assert.ok(results.length >= 2, '讨论组锁定与契约自检必须输出完整结果');

  const [, commit] = read('discuss/discussion-group.lock').match(/^DISCUSSION_COMMIT=([0-9a-f]{40})$/m) || [];
  assert.ok(commit, '讨论组锁定文件须声明完整提交号');
  assert.equal(defaultsV2().engine.discussionCommit, commit, 'Protocol v2 默认快照必须标记当前讨论组锁定提交');
  assert.ok(GROUP.source.includes(`锁定提交 ${commit.slice(0, 7)}`), '关于页不能展示过时的讨论组来源提交');
});

test('自检 1 细则：外部讨论组主干与锁定版本不同时仅输出提示、不阻断自检', () => {
  const [, pinnedCommit] = read('discuss/discussion-group.lock').match(/^DISCUSSION_COMMIT=([0-9a-f]{40})$/m) || [];
  assert.ok(pinnedCommit, '讨论组锁定文件须声明完整提交号');

  const tmpDir = mkdtempSync(join(tmpdir(), 'ai-sota-discuss-mock-'));
  const cleanEnv = { ...process.env };
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  delete cleanEnv.GIT_INDEX_FILE;
  delete cleanEnv.GIT_COMMON_DIR;
  delete cleanEnv.ALLOW_STALE_DISCUSSION_LOCK;

  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir, env: cleanEnv, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'mock upstream'],
      { cwd: tmpDir, env: cleanEnv, stdio: 'ignore' }
    );
    const mockHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpDir, env: cleanEnv, encoding: 'utf8' }).trim();
    assert.notEqual(mockHead, pinnedCommit);

    const results = checkDiscussionLockSync({ candidateDirs: [tmpDir] });
    const notice = results.find((item) => item.includes('[提示]'));
    assert.ok(notice, '应输出非阻断的 [提示] 条目');
    assert.ok(notice.includes(mockHead.slice(0, 7)), '提示应包含外部讨论组主干短提交号');
    assert.ok(notice.includes(pinnedCommit.slice(0, 7)), '提示应包含当前锁定短提交号');

    const cliOutput = execFileSync('node', [join(ROOT, 'scripts/check-pre-merge.mjs'), '--strict'], {
      cwd: ROOT,
      env: { ...cleanEnv, DISCUSSION_GROUP_DIR: tmpDir },
      encoding: 'utf8',
    });
    assert.match(cliOutput, /\[提示\]/);
    assert.ok(cliOutput.includes(mockHead.slice(0, 7)), 'CLI 输出应包含外部讨论组主干短提交号');
    assert.match(cliOutput, /全部自检项目均已通过/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('自检 2：本项目及文档版本号、执行器版本号符合 x.y.z 三位版本规则并全源同步', () => {
  const results = checkSemverAndExecutors();
  assert.ok(results.length >= 3, '版本规范与一致性自检必须输出完整结果');
});

test('自检 2 细则：x.y.z 升位规则算法单元测试（正例与反例）', () => {
  // 正例：Major 重大架构变动
  assert.equal(assertValidBump('1.35.0', '2.0.0'), 'major');
  // 正例：Minor 功能性升级
  assert.equal(assertValidBump('1.35.0', '1.36.0'), 'minor');
  // 正例：Patch 缺陷修复或微小改动
  assert.equal(assertValidBump('1.35.0', '1.35.1'), 'patch');

  // 反例：Patch 跳号
  assert.throws(() => assertValidBump('1.35.0', '1.35.2'), /不符合 x\.y\.z 三位版本规则/);
  // 反例：Minor 跳号
  assert.throws(() => assertValidBump('1.35.0', '1.37.0'), /不符合 x\.y\.z 三位版本规则/);
  // 反例：Minor 升级但末位未归零
  assert.throws(() => assertValidBump('1.35.1', '1.36.1'), /不符合 x\.y\.z 三位版本规则/);
  // 反例：Major 升级但次位/末位未归零
  assert.throws(() => assertValidBump('1.35.0', '2.1.0'), /不符合 x\.y\.z 三位版本规则/);
  // 反例：版本倒退
  assert.throws(() => assertValidBump('1.35.1', '1.35.0'), /不符合 x\.y\.z 三位版本规则/);
  // 反例：非三位格式
  assert.throws(() => parseSemver('1.35'), /不符合 x\.y\.z 三位版本号规范/);
  assert.throws(() => parseSemver('1.35.0-beta.1'), /不符合 x\.y\.z 三位版本号规范/);
});

test('自检 3：代码改动与文档同步防陈旧检查（含占位符与死链接自检）', () => {
  // 运行文档防陈旧与占位符扫描（在测试套件中允许通过当前非严格 diff 验证静态文档规范）
  const results = checkDocsFreshnessAndPlaceholders({ strictDiff: false });
  assert.ok(results.length >= 1, '文档防陈旧自检必须成功扫描');
});

test('合并前全量自检汇总运行（check-pre-merge 集成）', () => {
  const summary = runAllChecks({ strictDiff: false });
  assert.match(summary, /全部自检项目均已通过/);
});
