// 单独运行 Python 聚合测试，避免挤占 Builder 端到端测试的单文件预算。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const pythonBin = 'python3';
const hasPython = spawnSync(pythonBin, ['--version']).status === 0;
const tmp = mkdtempSync(join(tmpdir(), 'worker-python-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

test('执行器纯逻辑（Python unittest）', { skip: !hasPython && !process.env.DISCUSSION_GROUP_DIR && '未安装 python3' }, () => {
  const r = spawnSync(pythonBin, ['-m', 'unittest', 'discuss/test_worker.py', 'discuss/test_final_review.py', 'discuss/test_usage.py', 'discuss/test_preflight_scope.py', 'discuss/test_model_capabilities.py', 'discuss/test_compat_routes.py', 'discuss/test_research_exa.py', 'discuss/test_interpretation.py', 'discuss/test_strategy_voting.py', 'discuss/test_site_reports.py', 'discuss/test_r4_tracking.py'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, WORKER_STATE_DIR: join(tmp, 'ut-state') } });
  assert.equal(r.status, 0, r.stderr || r.stdout || r.error?.message);
});
