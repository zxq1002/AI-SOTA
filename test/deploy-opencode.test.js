// 验证部署脚本中 OpenCode 的安装、升级、安全 PATH 配置及语法
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('deploy/agent-launch.sh 包含 ~/.opencode/bin 并通过 bash 语法核查', () => {
  const content = readFileSync(new URL('../deploy/agent-launch.sh', import.meta.url), 'utf8');
  assert.match(content, /export PATH="\$HOME\/\.local\/bin:\$HOME\/\.opencode\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin"/);
  const r = spawnSync('bash', ['-n', 'deploy/agent-launch.sh'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('deploy/discuss-setup.sh 包含 OpenCode 自动安装与升级并包含安全 PATH 与 NEED_LOGIN 连通', () => {
  const content = readFileSync(new URL('../deploy/discuss-setup.sh', import.meta.url), 'utf8');
  assert.match(content, /export PATH="\$HOME\/\.local\/bin:\$HOME\/\.opencode\/bin:\$PATH"/);
  assert.match(content, /step_cli "OpenCode" opencode/);
  // P1: 必须使用官方 install 地址（非 .sh，避免 404）
  assert.match(content, /https:\/\/opencode\.ai\/install[ |"']/);
  assert.doesNotMatch(content, /https:\/\/opencode\.ai\/install\.sh/);
  // v2: 动态解析 2.x 最新版本并显式传给安装器（官方安装器默认仍是 v1）
  assert.match(content, /@opencode\/cli\/latest/);
  assert.match(content, /anomalyco\/opencode\/releases/);
  assert.match(content, /--version \$oc_v2/);
  assert.match(content, /opencode upgrade/);
  assert.match(content, /ln -sf .*opencode\/bin\/opencode.*\.local\/bin\/opencode/);
  // P2: 未就绪时追加 need+=("opencode")
  assert.match(content, /need\+=\(["']opencode["']\)/);
  // P3: Step 4a 与 Step 4b 自检 export PATH 包含 ~/.opencode/bin
  assert.match(content, /export PATH="\$HOME\/\.local\/bin:\$HOME\/\.opencode\/bin:\$PATH"[\s\S]*?council-run\.sh --check/);
  const r = spawnSync('bash', ['-n', 'deploy/discuss-setup.sh'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('deploy/deploy.sh 包含 OpenCode 并通过 bash 语法核查', () => {
  const content = readFileSync(new URL('../deploy/deploy.sh', import.meta.url), 'utf8');
  assert.match(content, /OpenCode/);
  assert.match(content, /opencode auth login/);
  const r = spawnSync('bash', ['-n', 'deploy/deploy.sh'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('OpenCode 安装与软链接模拟执行验证', (t) => {
  const tempHome = mkdtempSync(join(tmpdir(), 'opencode-deploy-test-'));
  t.after(() => rmSync(tempHome, { recursive: true, force: true }));

  const binDir = join(tempHome, 'bin');
  mkdirSync(binDir, { recursive: true });

  // 模拟 curl 命令返回一个在 $HOME/.opencode/bin 下创建 fake opencode 2.2.0 的脚本
  const fakeCurl = join(binDir, 'curl');
  writeFileSync(fakeCurl, `#!/usr/bin/env bash
cat << 'INSTALLER'
mkdir -p "$HOME/.opencode/bin"
cat << 'OPENCODE' > "$HOME/.opencode/bin/opencode"
#!/usr/bin/env bash
echo "opencode v2.2.0"
OPENCODE
chmod +x "$HOME/.opencode/bin/opencode"
INSTALLER
`, { mode: 0o755 });

  // 模拟 discuss-setup 中的安装与软链接逻辑
  const script = `
set -euo pipefail
export HOME="${tempHome}"
export PATH="${binDir}:$PATH"

# 执行与 discuss-setup.sh 中一致的安装与软链接命令
curl -fsSL https://opencode.ai/install | bash && mkdir -p "$HOME/.local/bin" && if [ -f "$HOME/.opencode/bin/opencode" ]; then ln -sf "$HOME/.opencode/bin/opencode" "$HOME/.local/bin/opencode"; fi

# 验证 ver 函数能通过 .local/bin 正确提取版本
export PATH="$HOME/.local/bin:$HOME/.opencode/bin:$PATH"
ver() { command -v "$1" >/dev/null 2>&1 && "$1" --version 2>/dev/null | grep -oE '[0-9]+\\.[0-9]+(\\.[0-9]+)?' | head -1; }
ver opencode
`;

  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '2.2.0');

  const symlinkPath = join(tempHome, '.local/bin/opencode');
  assert.ok(existsSync(symlinkPath), '软链接应存在于 $HOME/.local/bin/opencode');
  assert.ok(lstatSync(symlinkPath).isSymbolicLink(), '必须是软链接');
});

test('deploy/discuss-setup.sh 与 deploy/deploy.sh 包含随包权威路由与模型增量自动合并逻辑并保留已有配置', () => {
  const setupContent = readFileSync(new URL('../deploy/discuss-setup.sh', import.meta.url), 'utf8');
  assert.match(setupContent, /已自动将随包默认配置合并至/);
  assert.match(setupContent, /rid not in existing_by_id/);

  const deployContent = readFileSync(new URL('../deploy/deploy.sh', import.meta.url), 'utf8');
  assert.match(deployContent, /已自动将随包默认配置合并至/);
  assert.match(deployContent, /rid not in existing_by_id/);

  // 模拟端到端路由与模型增量合并行为
  const tempDir = mkdtempSync(join(tmpdir(), 'routes-merge-test-'));
  try {
    const defaultRoutesFile = join(tempDir, 'claude-routes.default.json');
    const targetRoutesFile = join(tempDir, 'ai-sota-routes.json');

    // 默认文件包含 native, route-deepseek-compat, route-opencode-compat（含 2 个模型）
    writeFileSync(defaultRoutesFile, JSON.stringify({
      version: 1,
      routes: [
        { id: 'native', name: '官方直连', models: { 'claude-sonnet-5-5': { upstreamModel: 'claude-sonnet-5-5' } } },
        { id: 'route-deepseek-compat', name: 'DeepSeek', models: { 'deepseek-flash': { upstreamModel: 'deepseek-flash' } } },
        {
          id: 'route-opencode-compat',
          name: 'OpenCode',
          models: {
            'deepseek-v4.1-flash': { upstreamModel: 'deepseek-v4.1-flash', originVendor: 'deepseek' },
            'glm-5.3-flash': { upstreamModel: 'glm-5.3-flash', originVendor: 'zhipu' },
          },
        },
      ],
    }, null, 2));

    // 已有目标文件：
    // 1. native 含有用户自定义属性 customKey
    // 2. route-opencode-compat 已存在但只有旧的/部分模型，且有用户自配的 private-custom-model
    writeFileSync(targetRoutesFile, JSON.stringify({
      version: 1,
      routes: [
        { id: 'native', name: '官方直连', customKey: 'my-custom', models: { 'claude-sonnet-5-5': { upstreamModel: 'claude-sonnet-5-5' } } },
        {
          id: 'route-opencode-compat',
          name: 'OpenCode',
          credentialRef: 'cred-user-key',
          models: {
            'glm-5.3-flash': { upstreamModel: 'glm-5.3-flash', originVendor: 'zhipu' },
            'private-custom-model': { upstreamModel: 'my-model' },
          },
        },
      ],
    }, null, 2));

    // 执行合并命令（与 discuss-setup.sh 及 deploy.sh 中的 python3 脚本一致）
    const mergeScript = `
import json, sys, os
default_path, target_path = sys.argv[1], sys.argv[2]
with open(default_path, "r", encoding="utf-8") as f:
    d_data = json.load(f)
with open(target_path, "r", encoding="utf-8") as f:
    t_data = json.load(f)
t_routes = t_data.get("routes", []) if isinstance(t_data, dict) else []
existing_by_id = {r.get("id"): r for r in t_routes if isinstance(r, dict) and r.get("id")}
default_routes = [r for r in d_data.get("routes", []) if isinstance(r, dict) and r.get("id")]
added = []
updated = []
for dr in default_routes:
    rid = dr["id"]
    if rid not in existing_by_id:
        t_routes.append(dr)
        existing_by_id[rid] = dr
        added.append(rid)
    else:
        tr = existing_by_id[rid]
        d_models = dr.get("models")
        if isinstance(d_models, dict):
            t_models = tr.get("models")
            if not isinstance(t_models, dict):
                t_models = {}
                tr["models"] = t_models
            changed = False
            for m_id, m_spec in d_models.items():
                if m_id not in t_models or t_models[m_id] != m_spec:
                    t_models[m_id] = m_spec
                    changed = True
            if changed:
                updated.append(rid)
if added or updated:
    t_data["routes"] = t_routes
    tmp = target_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(t_data, f, ensure_ascii=False, indent=2)
        f.write("\\n")
    os.replace(tmp, target_path)
`;
    const r = spawnSync('python3', ['-c', mergeScript, defaultRoutesFile, targetRoutesFile], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);

    const merged = JSON.parse(readFileSync(targetRoutesFile, 'utf8'));
    assert.equal(merged.routes.length, 3);
    assert.equal(merged.routes[0].customKey, 'my-custom', '已有配置属性必须完整保留');
    assert.equal(merged.routes[1].credentialRef, 'cred-user-key', '已配置的凭据引用必须保留');
    // 检查新增路由
    assert.equal(merged.routes[2].id, 'route-deepseek-compat', '缺失的 route-deepseek-compat 必须被追加');
    // 检查模型同步与私有模型保留
    const openCodeModels = merged.routes[1].models;
    assert.ok(openCodeModels['deepseek-v4.1-flash'], '随包新增的 deepseek-v4.1-flash 必须被合并补全');
    assert.ok(openCodeModels['private-custom-model'], '用户私有自定义模型必须保留');
    assert.ok(openCodeModels['glm-5.3-flash'], '已有模型保持正常');

    // 幂等性测试：再次运行不应产生任何错误或重复
    const r2 = spawnSync('python3', ['-c', mergeScript, defaultRoutesFile, targetRoutesFile], { encoding: 'utf8' });
    assert.equal(r2.status, 0, r2.stderr);
    const merged2 = JSON.parse(readFileSync(targetRoutesFile, 'utf8'));
    assert.equal(merged2.routes.length, 3);
    assert.deepEqual(merged2, merged);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
