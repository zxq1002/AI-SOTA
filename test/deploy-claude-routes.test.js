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

for (const script of ['deploy.sh', 'discuss-setup.sh']) {
  test(`${script} 合并智谱兼容路由，保留自定义端点并报告漂移`, (t) => {
    const source = readFileSync(new URL(`../deploy/${script}`, import.meta.url), 'utf8');
    const fragment = source.match(/python3 -c '\n(import json, sys, os\ndefault_path, target_path[\s\S]*?)\n' /);
    assert.ok(fragment);
    const python = script === 'deploy.sh' ? fragment[1].replaceAll('\\"', '"').replaceAll('\\\\', '\\') : fragment[1];
    const dir = mkdtempSync(join(tmpdir(), 'zhipu-merge-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const defaults = join(dir, 'default.json');
    const target = join(dir, 'target.json');
    const route = { id: 'route-zhipu-compat', credentialRef: 'cred-zhipu-compat', version: '1', endpoint: 'https://open.bigmodel.cn/api/anthropic',
      models: { 'glm-test': { originVendor: 'zhipu', modelFamily: 'glm' } } };
    const custom = { id: 'private-route', endpoint: 'https://custom.invalid', models: {} };
    writeFileSync(defaults, JSON.stringify({ routes: [route] }));
    function merge(routes) {
      writeFileSync(target, JSON.stringify({ routes }));
      const result = spawnSync('python3', ['-c', python, defaults, target], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      return { routes: JSON.parse(readFileSync(target, 'utf8')).routes, log: result.stdout };
    }
    assert.deepEqual(merge([custom]).routes, [custom, route]);
    const endpoint = 'https://gateway.invalid/anthropic';
    const drift = merge([custom, { ...route, version: '0', endpoint, credentialRef: 'custom', models: {} }]);
    assert.deepEqual(drift.routes, [custom, { ...route, endpoint, credentialRef: 'custom' }]);
    assert.match(drift.log, /保留现有值.*route-zhipu-compat/);
    assert.deepEqual(merge(drift.routes).routes, drift.routes);
  });
}
