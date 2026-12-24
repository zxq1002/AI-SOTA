// 工作流缓存策略：带 workflow_dispatch 且检出非 main 代码的工作流必须禁用 Actions 缓存，避免默认分支缓存投毒。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as loadYaml } from 'js-yaml';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const WORKFLOW_DIR = join(REPO_ROOT, '.github/workflows');
const CACHE_ACTION_PATTERN = /actions\/cache(?:\/|@|:|$)/i;
const SETUP_NODE_PATTERN = /^actions\/setup-node@/i;

function loadWorkflows() {
  return readdirSync(WORKFLOW_DIR)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => {
      const text = readFileSync(join(WORKFLOW_DIR, name), 'utf8');
      return { name, text, workflow: loadYaml(text) };
    });
}

function hasWorkflowDispatch(workflow) {
  const on = workflow?.on;
  if (!on) return false;
  if (typeof on === 'string') return on === 'workflow_dispatch';
  if (Array.isArray(on)) return on.includes('workflow_dispatch');
  return Object.hasOwn(on, 'workflow_dispatch');
}

function isSafeStaticRef(ref, step) {
  if (!ref || ref === 'main') return true;
  if (step?.with?.repository) return true; // 跨仓锁定提交，不执行本仓 PR 代码
  return /^\$\{\{\s*github\.sha\s*\}\}$/.test(ref); // 仅默认分支自身提交
}

function checksOutNonMainCode(workflow) {
  for (const job of Object.values(workflow.jobs || {})) {
    for (const step of job?.steps || []) {
      const uses = typeof step?.uses === 'string' ? step.uses : '';
      if (!/^actions\/checkout@/i.test(uses)) continue;
      const ref = step.with?.ref == null ? '' : String(step.with.ref).trim();
      if (!isSafeStaticRef(ref, step)) return true;
    }
  }
  return false;
}

function assertNoCacheAction(uses, label, seen = new Set()) {
  assert.doesNotMatch(uses, CACHE_ACTION_PATTERN, `${label} 不得使用缓存动作 ${uses}`);
  if (!uses.startsWith('./')) return;
  const actionDir = join(REPO_ROOT, uses.slice(2));
  if (seen.has(actionDir)) return;
  seen.add(actionDir);
  const actionFiles = ['action.yml', 'action.yaml']
    .map((file) => join(actionDir, file))
    .filter((file) => existsSync(file));
  assert.ok(actionFiles.length > 0, `${label} 引用的本地 Action 缺少 action.yml/action.yaml：${uses}`);
  for (const actionFile of actionFiles) {
    const action = loadYaml(readFileSync(actionFile, 'utf8'));
    for (const step of action?.runs?.steps || []) {
      const nestedUses = typeof step?.uses === 'string' ? step.uses : '';
      if (nestedUses) assertNoCacheAction(nestedUses, `${label} → ${uses}`, seen);
    }
  }
}

test('workflow_dispatch 且检出非 main 代码的工作流禁用 Actions 缓存与 setup-node 缓存', () => {
  const sensitive = loadWorkflows().filter(
    ({ workflow }) => hasWorkflowDispatch(workflow) && checksOutNonMainCode(workflow),
  );
  const names = sensitive.map(({ name }) => name);
  assert.ok(names.includes('ci.yml'), '应识别 ci.yml 检出 PR 代码');
  assert.ok(names.includes('tri-agent-dev.yml'), '应识别 tri-agent-dev.yml 检出 PR 代码');

  for (const { name, workflow } of sensitive) {
    assert.equal(workflow['cache-mode'], 'none', `${name} 需在 workflow 级声明 cache-mode: none`);
    for (const [jobId, job] of Object.entries(workflow.jobs || {})) {
      if (job?.['cache-mode'] !== undefined) {
        assert.equal(job['cache-mode'], 'none', `${name}#${jobId} 不得覆盖为可读写缓存`);
      }
      for (const step of job?.steps || []) {
        const uses = typeof step?.uses === 'string' ? step.uses : '';
        if (uses) assertNoCacheAction(uses, `${name}#${jobId}`);
        if (SETUP_NODE_PATTERN.test(uses)) {
          assert.equal(Object.hasOwn(step.with || {}, 'cache'), false, `${name}#${jobId} setup-node 不得启用 cache`);
        }
      }
    }
  }
});
