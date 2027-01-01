// tri-agent 工作流零依赖封闭性回归：tri-agent-auto.yml、tri-agent-runner-queue.yml、
// tri-agent-gate.yml 与 tri-agent-dev.yml 的 prepare/publish/publish-ci-fix/archive/
// publish-revision/dispatch-review/wait-ci/卡点通知 Job 都在不执行 npm ci 的 Runner 上
// 直接 `node scripts/ci/*.mjs`。这些入口的静态 import 闭包一旦触及 npm 包，模块解析期即
// ERR_MODULE_NOT_FOUND，整条流水线在发起任何 API 调用前崩溃（2026-12-11 三连败，
// 源头是 PR #218 让 src/lib/scanner.js 经 inline-images 引入 markdown-it）。
//
// 守卫边界：只识别静态 import / import-from / export-from 语句；模块顶层的无条件动态
// import('npm 包') 与 createRequire 不在识别范围。当前代码约定动态 import 仅允许出现在
// 函数体内且必须带失败降级（见 builderReason），新增顶层动态依赖需人工评审。
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';

import { notifyAutomation } from '../scripts/ci/tri-agent-notify.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 无 npm ci 步骤、直接以 node 运行的入口脚本（按工作流对应关系列全）。
const bareEntries = [
  'scripts/ci/tri-agent-auto.mjs',         // tri-agent-auto.yml 的 dispatch / authorization / merge-approved
  'scripts/ci/tri-agent-runner-queue.mjs', // tri-agent-runner-queue.yml
  'scripts/ci/tri-agent-notify.mjs',       // tri-agent-dev.yml 的卡点通知 Job
  'scripts/ci/tri-agent-control.mjs',      // tri-agent-dev.yml 的 prepare / publish / publish-ci-fix / archive / publish-revision / dispatch-review
  'scripts/ci/tri-agent-ci-gate.mjs',      // tri-agent-dev.yml 的 wait-ci
  'scripts/ci/check-tri-agent-gate.mjs',   // tri-agent-gate.yml
  'scripts/ci/tri-agent-lib.mjs',          // tri-agent-gate.yml 多处直接调用
  'scripts/ci/deploy-precheck.mjs',        // deploy.yml precheck（无 npm ci）
  'scripts/ci/verify-deploy-issues.mjs',   // deploy.yml verify-issues（无 npm ci）
  'scripts/ci/tri-agent-metrics.mjs',      // 离线聚合脚本（纯标准库，无 npm ci）
];

function staticSpecifiers(source) {
  const patterns = [
    /\bimport\s+[^'"]*?from\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bexport\s+[^'"]*?from\s*['"]([^'"]+)['"]/g,
  ];
  const specs = [];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specs.push(match[1]);
  }
  return specs;
}

function resolveSpecifier(spec, importerAbs) {
  if (isAbsolute(spec)) return resolve(repoRoot, `.${spec}`);
  return resolve(dirname(importerAbs), spec);
}

// 只沿静态 import 闭包行走；动态 import（延迟加载）允许触及 npm 包，不入图。
function collectBarePackages(entryRel) {
  const entryAbs = resolve(repoRoot, entryRel);
  const seen = new Set();
  const violations = [];
  const walk = (absPath) => {
    if (seen.has(absPath)) return;
    seen.add(absPath);
    const source = readFileSync(absPath, 'utf8');
    for (const spec of staticSpecifiers(source)) {
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('.') && !spec.startsWith('/')) {
        violations.push(`${spec}（被 ${entryRel} 的闭包成员 ${absPath} 静态引入）`);
        continue;
      }
      const target = resolveSpecifier(spec, absPath);
      if (!/\.(js|mjs|cjs)$/.test(target)) {
        violations.push(`${spec} 缺少文件扩展名（被 ${absPath} 引入）`);
        continue;
      }
      walk(target);
    }
  };
  walk(entryAbs);
  return violations;
}

for (const entry of bareEntries) {
  test(`零依赖封闭：${entry} 的静态 import 闭包不触及 npm 包`, () => {
    const violations = collectBarePackages(entry);
    assert.deepEqual(violations, [],
      `tri-agent 工作流入口出现静态 npm 依赖（Runner 未执行 npm ci，会在模块加载期崩溃）；`
      + `如确需使用，请改为函数体内动态 import 并提供失败降级：\n${violations.join('\n')}`);
  });
}

// 生产脱敏样例：手机号与 sk- 密钥只有 scanner 的内置规则能拦（builderReason 的前置
// 正则只处理 Bearer/Basic 与 URL），删掉 scanner 脱敏本用例必须失败。
const sensitiveReason = 'NO_CHANGES_REASON: 页脚文案微调，联系人 13812345678，密钥 sk-test-ABCDEF0123456789ABCDEF，出处 https://secret.example/leak';

async function postNoChanges(reasonFile, { api, notifier } = {}) {
  let posted = '';
  const sent = await notifyAutomation({
    api: api ?? {
      repo: 'zxq1002/AI-SOTA',
      listIssueComments: async () => [],
      commentIssue: async (id, body) => { posted = body; },
    },
    kind: 'no_changes',
    pr: 135,
    sha: '',
    reasonFile,
    notifier: notifier ?? { send: async () => {} },
  });
  return { sent, posted };
}

test('builderReason 经动态 import 脱敏：手机号/密钥/链接不泄漏且理由可见', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-agent-notify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reasonFile = join(dir, 'no-changes.txt');
  writeFileSync(reasonFile, `${sensitiveReason}\n`);

  const { sent, posted } = await postNoChanges(reasonFile);
  assert.equal(sent, true);
  assert.match(posted, /Builder 理由 · 页脚文案微调/);
  assert.ok(!posted.includes('13812345678'), '手机号必须被内置规则脱敏');
  assert.ok(!posted.includes('sk-test-ABCDEF0123456789ABCDEF'), 'sk- 密钥必须被内置规则脱敏');
  assert.ok(!posted.includes('secret.example'), '链接必须被前置正则脱敏');
  // 脱敏替换保留前 3/后 4 位（138****5678），随后的单行净化会把星号折叠成空格，
  // 因此残留形态是「138 5678」——它的存在证明 scanner 掩码确实生效。
  assert.match(posted, /138\s+5678/);
  assert.ok(!posted.includes('未提供可显示的理由'), 'scanner 可加载时不得退回兜底文案');
});

test('文件缺失或无内容时显示「未提供」兜底', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-agent-notify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { posted } = await postNoChanges(join(dir, 'missing.txt'));
  assert.ok(posted.includes('未提供可显示的理由'));
});

// 生产降级路径：通知 Job 运行在无 node_modules 的 Runner 上，builderReason 的动态
// import 必然失败。把静态闭包与动态目标链复制到无依赖的临时目录，用子进程复现该
// 环境，断言显示「未完成脱敏扫描」且原始敏感内容绝不泄漏。
test('无 node_modules 环境降级：理由不发布原文且明确说明原因', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-agent-nofallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const rel of [
    'scripts/ci/tri-agent-notify.mjs',
    'scripts/ci/tri-agent-lib.mjs',
    'src/lib/pushplus.js',
    'src/lib/rules-builtin.js',
    'src/lib/scanner.js',       // 动态目标；其依赖 markdown-it 等不复制，等价于生产缺失环境
    'src/lib/inline-images.js',
    'src/lib/front-matter.js',
  ]) {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(resolve(repoRoot, rel), target);
  }
  const reasonFile = join(dir, 'no-changes.txt');
  writeFileSync(reasonFile, `${sensitiveReason}\n`);
  const driver = join(dir, 'driver.mjs');
  writeFileSync(driver, `
    const { notifyAutomation } = await import('./scripts/ci/tri-agent-notify.mjs');
    let posted = '';
    const sent = await notifyAutomation({
      api: { repo: 'zxq1002/AI-SOTA', listIssueComments: async () => [], commentIssue: async (id, body) => { posted = body; } },
      kind: 'no_changes', pr: 135, sha: '',
      reasonFile: ${JSON.stringify(reasonFile)},
      notifier: { send: async () => {} },
    });
    console.log(JSON.stringify({ sent, posted }));
  `);
  const run = spawnSync(process.execPath, [driver], { cwd: dir, encoding: 'utf8', timeout: 30000 });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, `子进程应正常完成：${run.stderr}`);
  const { sent, posted } = JSON.parse(run.stdout.trim());
  assert.equal(sent, true);
  assert.ok(posted.includes('理由未完成脱敏扫描'), '降级时应区分「无法脱敏」与「未提供」');
  assert.ok(!posted.includes('13812345678'), '降级时手机号不得泄漏');
  assert.ok(!posted.includes('sk-test-ABCDEF0123456789ABCDEF'), '降级时密钥不得泄漏');
  assert.ok(!posted.includes('secret.example'), '降级时链接不得泄漏');
  assert.ok(!posted.includes('页脚文案微调'), '降级时未扫描的原文整体不得发布');
});

test('自测准入阻断与必测拦截通知：无 PushPlus 时仍评论、脱敏原因并按运行去重', async () => {
  const comments = [];
  const api = {
    repo: 'zxq1002/AI-SOTA',
    listIssueComments: async () => comments.map((body) => ({ user: { type: 'Bot', login: 'github-actions[bot]' }, body })),
    commentIssue: async (_id, body) => { comments.push(body); },
  };
  const first = await notifyAutomation({
    api,
    kind: 'builder_test_admission_failed',
    issue: 332,
    phase: 'code',
    stage: 'build',
    runId: '52212868507',
    reason: 'WORKFLOW_DIGEST_MISMATCH',
    notifier: null,
  });
  assert.equal(first, true);
  assert.equal(comments.length, 1);
  assert.match(comments[0], /代码自测准入未放行.*（原因：`WORKFLOW_DIGEST_MISMATCH`）/);
  assert.match(comments[0], /allowed_workflow_sha256/);
  assert.match(comments[0], /actions\/runs\/52212868507/);

  const duplicate = await notifyAutomation({
    api,
    kind: 'builder_test_admission_failed',
    issue: 332,
    phase: 'code',
    stage: 'build',
    runId: '52212868507',
    reason: 'WORKFLOW_DIGEST_MISMATCH',
    notifier: null,
  });
  assert.equal(duplicate, false);

  const unsafeReasonRun = await notifyAutomation({
    api,
    kind: 'builder_test_admission_failed',
    issue: 332,
    phase: 'code',
    stage: 'build',
    runId: '52212868508',
    reason: 'bad <script> reason',
    notifier: null,
  });
  assert.equal(unsafeReasonRun, true);
  assert.ok(!comments[1].includes('bad <script>'));

  const blocked = await notifyAutomation({
    api,
    kind: 'builder_selftest_blocked',
    pr: 347,
    issue: 332,
    phase: 'code',
    stage: 'revise',
    runId: '52212868509',
    notifier: null,
  });
  assert.equal(blocked, true);
  assert.match(comments[2], /缺少最终快照的隔离自测回执，补丁已阻止导出/);

  const lockBlocked = await notifyAutomation({
    api,
    kind: 'builder_deps_lock_blocked',
    issue: 332,
    phase: 'code',
    stage: 'build',
    runId: '52260667305',
    reason: 'lock_behind_main',
    notifier: null,
  });
  assert.equal(lockBlocked, true);
  assert.ok(comments[3].startsWith('<!-- tri-agent-alert:builder_deps_lock_blocked:run-52260667305 -->\n'));
  assert.match(comments[3], /受控自测依赖锁与主干不一致，已中止启动 Builder.*（原因：`lock_behind_main`）/);
  assert.match(comments[3], /\.github\/test-image\.lock/);
  assert.match(comments[3], /actions\/runs\/52260667305/);
  const lockDuplicate = await notifyAutomation({
    api,
    kind: 'builder_deps_lock_blocked',
    issue: 332,
    phase: 'code',
    stage: 'build',
    runId: '52260667305',
    reason: 'lock_behind_main',
    notifier: null,
  });
  assert.equal(lockDuplicate, false);
});

