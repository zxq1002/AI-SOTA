// 部署脚本的兼容路由识别：直接执行 discuss-setup.sh 内的真实 Python 片段，避免测试副本与部署脚本漂移。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const SETUP = new URL('../deploy/discuss-setup.sh', import.meta.url);

test('deploy/discuss-setup.sh 兼容路由识别：无文件、仅原生、含兼容路由与无效 ID', () => {
  const content = readFileSync(SETUP, 'utf8');
  const match = content.match(/# COMPAT_ROUTES_PY_BEGIN\n([\s\S]*?)\n# COMPAT_ROUTES_PY_END/);
  assert.ok(match, '无法从 discuss-setup.sh 提取兼容路由检查脚本');
  assert.match(content, /elif \[ -n "\$compat_routes" \][\s\S]*?已登记兼容路由/);
  const script = match[1];
  const dir = mkdtempSync(join(tmpdir(), 'compat-routes-test-'));
  const file = join(dir, 'routes.json');
  const run = (payload) => {
    if (payload === null) rmSync(file, { force: true });
    else writeFileSync(file, JSON.stringify(payload));
    const r = spawnSync('python3', ['-c', script, file], { encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr };
  };
  try {
    assert.deepEqual(run(null), { status: 1, stdout: '', stderr: '' }, '无路由文件时按读取失败处理');
    assert.deepEqual(run({ routes: [{ id: 'native' }, { id: 'route-anthropic-native' }] }), { status: 0, stdout: '', stderr: '' }, '仅原生路由不应视为兼容路由');
    assert.deepEqual(run({ routes: [{ id: 'route-deepseek-compat' }, { id: ' route-opencode-compat ' }] }),
      { status: 0, stdout: 'route-deepseek-compat route-opencode-compat', stderr: '' });
    assert.deepEqual(run({ routes: [{ id: null }, { id: '' }, { id: '   ' }, { id: 42 }, { id: 'native' }] }),
      { status: 0, stdout: '', stderr: '' }, '无效 ID 不得被 str() 转成路由');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
