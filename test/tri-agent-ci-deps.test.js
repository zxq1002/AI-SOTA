// tri-agent 工作流零依赖封闭性回归：tri-agent-auto.yml、tri-agent-runner-queue.yml、
// tri-agent-gate.yml 与 tri-agent-dev.yml 的卡点通知 Job 都在不执行 npm ci 的 Runner 上
// 直接 `node scripts/ci/*.mjs`。这些入口的静态 import 闭包一旦触及 npm 包，模块解析期即
// ERR_MODULE_NOT_FOUND，整条流水线在发起任何 API 调用前崩溃（2026-12-11 三连败，
// 源头是 PR #218 让 src/lib/scanner.js 经 inline-images 引入 markdown-it）。
// 动态 import 不在约束内：延迟加载的 npm 依赖必须由调用方失败降级（如 builderReason 的兜底文案）。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { notifyAutomation } from '../scripts/ci/tri-agent-notify.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 无 npm ci 步骤、直接以 node 运行的入口脚本（按工作流对应关系列全）。
const bareEntries = [
  'scripts/ci/tri-agent-auto.mjs',       // tri-agent-auto.yml 的 dispatch / authorization / merge-approved
  'scripts/ci/tri-agent-runner-queue.mjs', // tri-agent-runner-queue.yml
  'scripts/ci/tri-agent-notify.mjs',     // tri-agent-dev.yml 的卡点通知 Job
  'scripts/ci/check-tri-agent-gate.mjs', // tri-agent-gate.yml
  'scripts/ci/tri-agent-lib.mjs',        // tri-agent-gate.yml 多处直接调用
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
      + `如确需使用，请改为使用处动态 import 并提供失败降级：\n${violations.join('\n')}`);
  });
}

test('builderReason 经动态 import 完成脱敏扫描并写入通知', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-agent-notify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reasonFile = join(dir, 'no-changes.txt');
  writeFileSync(reasonFile, 'NO_CHANGES_REASON: 页脚文案微调，未产生可发布变更\n');

  let posted = '';
  const api = {
    repo: 'zxq1002/AI-SOTA',
    listIssueComments: async () => [],
    commentIssue: async (id, body) => { posted = body; },
  };
  const sent = await notifyAutomation({
    api,
    kind: 'no_changes',
    pr: 135,
    sha: '',
    reasonFile,
    notifier: { send: async () => {} },
  });
  assert.equal(sent, true);
  assert.match(posted, /Builder 理由 · 页脚文案微调/);
  assert.ok(!posted.includes('未提供可显示的理由'), 'scanner 可加载时不得退回兜底文案');
});
