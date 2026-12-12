// 版本号与更新日期：package.json、README 与 CHANGELOG 站点版本一致；docs/ 未修改保留项目版本基线，内容修改时更新为当前项目版本
// 包含合并前三大自检：
// 1. 本仓讨论组锁定文件与契约样本一致性检查（外部讨论组主干领先或不同时仅提示、不阻断）；
// 2. 本项目/README/执行器版本号同步更新；docs/ 文档未修改保留原项目版本，内容修改时对齐当前项目版本；
// 3. 代码改动需要检查文档是否需要同步更新，避免文档内容陈旧。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GROUP } from '../src/content/group.js';
import { defaultsV2 } from '../src/services/discussion-models.js';
import {
  parseSemver,
  assertValidBump,
  parseDocProjectVersionHeader,
  assertDocProjectVersion,
  describeUpstreamSync,
  buildCheckSummary,
  checkDiscussionLockSync,
  checkSemverAndExecutors,
  docSyncBlocked,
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

test('自检 1 细则：外部讨论组区分同步/领先/落后/分叉，兼容裸仓库与 master 回退且排除本仓与无 .git 子目录', () => {
  const [, pinnedCommit] = read('discuss/discussion-group.lock').match(/^DISCUSSION_COMMIT=([0-9a-f]{40})$/m) || [];
  assert.ok(pinnedCommit, '讨论组锁定文件须声明完整提交号');

  const tmpRoot = mkdtempSync(join(tmpdir(), 'ai-sota-discuss-mock-'));
  const repoDir = join(tmpRoot, 'repo');
  const bareDir = join(tmpRoot, 'bare.git');
  const masterDir = join(tmpRoot, 'master-only');
  const shallowDir = join(tmpRoot, 'shallow');
  const nestedExportDir = join(repoDir, 'export-copy');
  mkdirSync(repoDir);
  mkdirSync(masterDir);

  const cleanEnv = { ...process.env };
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  delete cleanEnv.GIT_INDEX_FILE;
  delete cleanEnv.GIT_COMMON_DIR;

  const gitCommit = (msg, cwd = repoDir) => {
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', msg],
      { cwd, env: cleanEnv, stdio: 'ignore' }
    );
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, env: cleanEnv, encoding: 'utf8' }).trim();
  };

  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: cleanEnv, stdio: 'ignore' });
    const baseCommit = gitCommit('base');
    const newerCommit = gitCommit('newer');
    execFileSync('git', ['checkout', '-b', 'side', baseCommit], { cwd: repoDir, env: cleanEnv, stdio: 'ignore' });
    const sideCommit = gitCommit('side');
    execFileSync('git', ['checkout', 'main'], { cwd: repoDir, env: cleanEnv, stdio: 'ignore' });

    const syncedMsg = describeUpstreamSync(repoDir, baseCommit, baseCommit);
    assert.ok(!syncedMsg.includes('[提示]'), '完全同步时不应产生提示');
    assert.match(syncedMsg, /保持完全同步/);

    const aheadMsg = describeUpstreamSync(repoDir, newerCommit, baseCommit);
    assert.match(aheadMsg, /\[提示\]/);
    assert.match(aheadMsg, /领先于当前锁定提交/);
    assert.match(aheadMsg, /如需升级锁定版本/);

    const behindMsg = describeUpstreamSync(repoDir, baseCommit, newerCommit);
    assert.match(behindMsg, /\[提示\]/);
    assert.match(behindMsg, /落后于当前锁定提交/);
    assert.match(behindMsg, /无需降级/);
    assert.ok(!behindMsg.includes('如需升级锁定版本'), '外部落后时不应展示可能引导降级的升级步骤');

    const divergedMsg = describeUpstreamSync(repoDir, sideCommit, newerCommit);
    assert.match(divergedMsg, /\[提示\]/);
    assert.match(divergedMsg, /已分叉/);
    assert.match(divergedMsg, /人工核对/);
    assert.match(divergedMsg, /如需升级锁定版本/);

    // 浅克隆缺少锁定提交历史时，归入「已分叉或缺少锁定提交历史」降级提示
    execFileSync('git', ['clone', '--depth', '1', `file://${repoDir}`, shallowDir], { env: cleanEnv, stdio: 'ignore' });
    const shallowMsg = describeUpstreamSync(shallowDir, newerCommit, baseCommit);
    assert.match(shallowMsg, /\[提示\]/);
    assert.match(shallowMsg, /已分叉或缺少锁定提交历史/);
    assert.match(shallowMsg, /如需升级锁定版本/);

    // 裸仓库（bare）应正常被探测
    execFileSync('git', ['clone', '--bare', repoDir, bareDir], { env: cleanEnv, stdio: 'ignore' });
    const bareResults = checkDiscussionLockSync({ candidateDirs: [bareDir] });
    const bareNotice = bareResults.find((item) => item.includes('[提示]'));
    assert.ok(bareNotice, '裸仓库应触发非阻断提示而不是被跳过');
    assert.ok(bareNotice.includes(newerCommit.slice(0, 7)), '裸仓库提示应包含其 main 短提交号');

    // 仅含 master 分支时应正常回退探测
    execFileSync('git', ['init', '-b', 'master'], { cwd: masterDir, env: cleanEnv, stdio: 'ignore' });
    const masterCommit = gitCommit('master-head', masterDir);
    const masterResults = checkDiscussionLockSync({ candidateDirs: [masterDir] });
    const masterNotice = masterResults.find((item) => item.includes('[提示]'));
    assert.ok(masterNotice, '仅含 master 分支时应触发非阻断提示');
    assert.ok(masterNotice.includes(masterCommit.slice(0, 7)), 'master 回退提示应包含 master 短提交号');

    // 位于父 Git 仓库内但无 .git 的导出副本，不应向上回溯误读父仓库提交；本仓 ROOT 也不得被误认为外部讨论组
    mkdirSync(nestedExportDir);
    writeFileSync(join(nestedExportDir, 'CLAUDE.md'), '# exported copy\n', 'utf8');
    const nestedResults = checkDiscussionLockSync({ candidateDirs: [nestedExportDir] });
    assert.ok(nestedResults.some((item) => item.includes('未探测到本地外部讨论组主干目录')));
    assert.ok(!nestedResults.some((item) => item.includes(newerCommit.slice(0, 7))), '无 .git 子目录不得误读父仓库提交');

    const selfResults = checkDiscussionLockSync({ candidateDirs: [ROOT] });
    assert.ok(selfResults.some((item) => item.includes('未探测到本地外部讨论组主干目录')), '本仓自身不应被误判为外部讨论组仓库');

    // 页脚汇总文案：0 条提示不带计数，N 条提示精确标注（含 N 条提示）
    const cleanSummary = buildCheckSummary({
      lockResults: ['锁定通过'],
      versionResults: ['版本通过'],
      docResults: ['文档通过'],
    });
    assert.match(cleanSummary, /^==================== 全部自检项目均已通过 ====================$/m);
    assert.ok(!cleanSummary.includes('（含 '), '无提示时不应输出提示计数');

    const noticedSummary = buildCheckSummary({
      lockResults: ['[提示] 外部领先'],
      versionResults: ['版本通过'],
      docResults: ['[提示] 手动放行文档检查'],
    });
    assert.match(noticedSummary, /  ⚠ \[提示\] 外部领先/);
    assert.match(noticedSummary, /^==================== 全部自检项目均已通过（含 2 条提示） ====================$/m);

    // CLI 端到端验证（不假设工作区额外提示条数为 0）
    const cliOutput = execFileSync(process.execPath, [join(ROOT, 'scripts/check-pre-merge.mjs'), '--strict'], {
      cwd: ROOT,
      env: { ...cleanEnv, DISCUSSION_GROUP_DIR: repoDir },
      encoding: 'utf8',
    });
    assert.match(cliOutput, /⚠ \[提示\]/);
    assert.ok(cliOutput.includes(newerCommit.slice(0, 7)), 'CLI 输出应包含外部讨论组主干短提交号');
    assert.ok(cliOutput.includes(pinnedCommit.slice(0, 7)), 'CLI 输出应包含当前锁定短提交号');
    assert.match(cliOutput, /全部自检项目均已通过（含 \d+ 条提示）/);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('自检 2：项目/README/执行器版本同步，docs 使用项目版本基线', () => {
  const results = checkSemverAndExecutors();
  assert.ok(results.length >= 3, '版本规范与一致性自检必须输出完整结果');
  assert.ok(results.some((item) => /docs\/ 下全部 \d+ 篇文档的项目版本头格式/.test(item)));
});

test('自检 2 细则：解析项目版本基线，忽略文档自身修订号', () => {
  assert.deepEqual(parseDocProjectVersionHeader('> 版本 v1.45.1 · 更新日期 2026-11-29 · 返回 README'), {
    version: 'v1.45.1', date: '2026-11-29', line: '> 版本 v1.45.1 · 更新日期 2026-11-29 · 返回 README',
  });
  assert.equal(parseDocProjectVersionHeader('> 适用项目版本 v1.45.1 · 更新日期 2026-11-29 · 见工作流').version, 'v1.45.1');
  assert.equal(parseDocProjectVersionHeader('> **适用代码基线**：站点版本 v1.45.1 · 更新日期 2026-11-29').version, 'v1.45.1');
  const withDocVersion = parseDocProjectVersionHeader(
    '> 版本 v1.45.1 · 更新日期 2026-11-29 · 状态：v2.2\n\n> **文档版本**：v1.2.4 · **更新日期**：2026-11-05'
  );
  assert.equal(withDocVersion.version, 'v1.45.1', '应读取项目版本，而不是文档自身修订号');
  assert.equal(
    parseDocProjectVersionHeader('> **适用项目版本**：v1.45.1 · 更新日期 2026-11-29 · **手册版本**：v1.2.2').version,
    'v1.45.1',
    '同一行混写手册版本时仍应读取项目版本'
  );
  assert.equal(parseDocProjectVersionHeader('> **文档版本**：v1.2.4 · **更新日期**：2026-11-05'), null);
  assert.equal(parseDocProjectVersionHeader('普通正文，无版本头'), null);
});

test('自检 2 细则：文档内容修改要求项目版本基线等于当前项目版本', () => {
  const current = '> 版本 v1.45.1 · 更新日期 2026-11-29\n\n正文\n';
  assert.equal(assertDocProjectVersion('docs/example.md', current, '1.45.1').version, 'v1.45.1');
  assert.throws(
    () => assertDocProjectVersion('docs/example.md', current.replace('v1.45.1', 'v1.45.0'), '1.45.1'),
    /项目版本应为 v1\.45\.1/
  );
  assert.throws(
    () => assertDocProjectVersion('docs/example.md', '正文没有版本头\n', '1.46.0'),
    /头部未声明项目版本.*v1\.46\.0/
  );
  const withDocVersion = '> 版本 v1.45.1 · 更新日期 2026-11-29\n\n> **文档版本**：v2.4 · **更新日期**：2026-11-29\n';
  assert.equal(assertDocProjectVersion('docs/example.md', withDocVersion, '1.45.1').version, 'v1.45.1');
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

test('严格模式忽略 SKIP_DOC_CHECK=1，非严格模式保留显式放行', () => {
  // 非严格模式：显式 SKIP_DOC_CHECK=1 可放行；未设置时仍然失败
  assert.equal(docSyncBlocked({ strictDiff: false, skipDoc: true }), false);
  assert.equal(docSyncBlocked({ strictDiff: false, skipDoc: false }), true);
  // 严格模式：无论是否设置 SKIP_DOC_CHECK，文档未同步都必须失败
  assert.equal(docSyncBlocked({ strictDiff: true, skipDoc: true }), true);
  assert.equal(docSyncBlocked({ strictDiff: true, skipDoc: false }), true);
});

test('CLI：--strict 失败提示不再建议 SKIP_DOC_CHECK=1，且实际行为与提示一致', (t) => {
  let baseRef;
  try {
    baseRef = execFileSync('git', ['rev-parse', '--verify', 'origin/main'], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    t.skip('缺少 origin/main，跳过 CLI 集成测试');
    return;
  }
  const worktree = mkdtempSync(join(tmpdir(), 'ai-sota-premerge-cli-'));
  const cleanEnv = { ...process.env };
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  delete cleanEnv.GIT_INDEX_FILE;
  delete cleanEnv.GIT_COMMON_DIR;
  delete cleanEnv.SKIP_DOC_CHECK;
  try {
    execFileSync('git', ['worktree', 'add', '--detach', worktree, baseRef], { cwd: ROOT, env: cleanEnv, stdio: 'ignore' });
    // macOS 的 tmpdir 可能是符号链接；CLI 入口用真实路径比较 import.meta.url，必须解析后再执行。
    const worktreeReal = realpathSync(worktree);
    // 基线 main 的文档完好；复制当前分支的新脚本，仅制造一个未同步文档的核心代码改动。
    writeFileSync(join(worktreeReal, 'scripts', 'check-pre-merge.mjs'), readFileSync(join(ROOT, 'scripts', 'check-pre-merge.mjs')));
    writeFileSync(join(worktreeReal, 'src', '__premerge_cli_test__.js'), 'export const premergeCliTest = true;\n');
    const cli = join(worktreeReal, 'scripts', 'check-pre-merge.mjs');
    const envBase = { ...cleanEnv, DISCUSSION_GROUP_DIR: join(worktreeReal, 'missing-discussion-group') };
    const run = (args, env) => {
      try {
        return {
          code: 0,
          output: execFileSync(process.execPath, [cli, ...args], {
            cwd: worktree, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
          }),
        };
      } catch (error) {
        return { code: error.status, output: `${error.stdout || ''}${error.stderr || ''}` };
      }
    };

    const nonStrictSkip = run([], { ...envBase, SKIP_DOC_CHECK: '1' });
    assert.equal(nonStrictSkip.code, 0);
    assert.match(nonStrictSkip.output, /已通过 SKIP_DOC_CHECK=1 放行文档检查/);

    const strictSkip = run(['--strict'], { ...envBase, SKIP_DOC_CHECK: '1' });
    assert.equal(strictSkip.code, 1);
    assert.match(strictSkip.output, /严格模式（--strict）不接受 SKIP_DOC_CHECK=1/);
    assert.ok(
      !strictSkip.output.includes('若此改动确实无需更新任何文档，请显式设置 SKIP_DOC_CHECK=1'),
      '严格模式不应再提示设置 SKIP_DOC_CHECK=1',
    );

    const nonStrictNoSkip = run([], envBase);
    assert.equal(nonStrictNoSkip.code, 1);
    assert.match(nonStrictNoSkip.output, /若此改动确实无需更新任何文档，请显式设置 SKIP_DOC_CHECK=1/);

    const strictNoSkip = run(['--strict'], envBase);
    assert.equal(strictNoSkip.code, 1);
    assert.match(strictNoSkip.output, /严格模式（--strict）不接受 SKIP_DOC_CHECK=1/);
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', worktree], { cwd: ROOT, env: cleanEnv, stdio: 'ignore' });
    } catch {
      rmSync(worktree, { recursive: true, force: true });
    }
    try {
      execFileSync('git', ['worktree', 'prune'], { cwd: ROOT, env: cleanEnv, stdio: 'ignore' });
    } catch {}
  }
});

test('合并前全量自检汇总运行（check-pre-merge 集成）', () => {
  const summary = runAllChecks({ strictDiff: false });
  assert.match(summary, /全部自检项目均已通过/);
});
