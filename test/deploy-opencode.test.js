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
  // P1: 必须使用官方 v2 install 地址（非 .sh，避免 404）
  assert.match(content, /https:\/\/opencode\.ai\/v2\/install[ |"']/);
  assert.doesNotMatch(content, /https:\/\/opencode\.ai\/(v2\/)?install\.sh/);
  // v2: 动态解析 2.x 最新版本并显式传给安装器（官方安装器默认仍是 v1）
  assert.match(content, /@opencode\/cli\/latest/);
  assert.match(content, /anomalyco\/opencode\/releases/);
  assert.match(content, /--version \$oc_v2/);
  assert.match(content, /opencode upgrade/);
  // B1 防回归：升级失败必须向上传播，严禁 || true 或 2>/dev/null 静默掩盖错误
  assert.match(content, /set -o pipefail/);
  assert.match(content, /opencode upgrade \|\| \{/);
  assert.doesNotMatch(content, /opencode upgrade.*\|\| true/);
  assert.doesNotMatch(content, /opencode upgrade 2>\/dev\/null/);
  // B2 防回归：opencode --version 输出带 "opencode v" 前缀，升级分支前必须归一化提取纯版本号
  assert.match(content, /opencode --version 2>\/dev\/null \| grep -oE/);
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
curl -fsSL https://opencode.ai/v2/install | bash && mkdir -p "$HOME/.local/bin" && if [ -f "$HOME/.opencode/bin/opencode" ]; then ln -sf "$HOME/.opencode/bin/opencode" "$HOME/.local/bin/opencode"; fi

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

test('deploy 脚本增量合并随包路由：新增、模型、版本与端点漂移告警', () => {
  const setupContent = readFileSync(new URL('../deploy/discuss-setup.sh', import.meta.url), 'utf8');
  assert.match(setupContent, /已自动将随包默认配置合并至/);
  assert.match(setupContent, /rid not in existing_by_id/);
  assert.match(setupContent, /同步版本/);
  assert.match(setupContent, /端点与随包默认不同/);
  // P6: 临时文件带 PID、合并错误不再静默、调用不再 2>/dev/null
  assert.match(setupContent, /os\.getpid\(\)/);
  assert.match(setupContent, /清理弃用模型/);
  assert.doesNotMatch(setupContent, /target_path \+ "\.tmp"/);
  assert.doesNotMatch(setupContent, /ai-sota-routes\.json 2>\/dev\/null \|\| true/);

  const deployContent = readFileSync(new URL('../deploy/deploy.sh', import.meta.url), 'utf8');
  assert.match(deployContent, /已自动将随包默认配置合并至/);
  assert.match(deployContent, /rid not in existing_by_id/);
  assert.match(deployContent, /同步版本/);
  assert.match(deployContent, /端点与随包默认不同/);
  assert.match(deployContent, /os\.getpid\(\)/);
  assert.match(deployContent, /路由自动合并跳过/);
  assert.doesNotMatch(deployContent, /ai-sota-routes\.json" 2>\/dev\/null \|\| true/);

  // 直接执行 discuss-setup.sh 内的真实合并脚本，避免测试副本与部署脚本漂移。
  const extracted = setupContent.match(/python3 -c '\n(import json, sys, os\n[\s\S]*?)\n' "\$STAGE\/claude-routes\.default\.json"/);
  assert.ok(extracted, '无法从 discuss-setup.sh 提取路由合并脚本');
  const mergeScript = extracted[1];

  // 模拟端到端路由与模型增量合并行为
  const tempDir = mkdtempSync(join(tmpdir(), 'routes-merge-test-'));
  try {
    const defaultRoutesFile = join(tempDir, 'claude-routes.default.json');
    const targetRoutesFile = join(tempDir, 'ai-sota-routes.json');

    writeFileSync(defaultRoutesFile, JSON.stringify({
      version: 1,
      routes: [
        { id: 'native', name: '官方直连', version: '1', endpoint: 'https://api.anthropic.com', models: { 'claude-sonnet-5-5': { upstreamModel: 'claude-sonnet-5-5' } } },
        { id: 'route-deepseek-compat', name: 'DeepSeek', version: '1', endpoint: 'https://api.deepseek.com/anthropic', models: { 'deepseek-flash': { upstreamModel: 'deepseek-flash' } } },
        {
          id: 'route-opencode-compat',
          name: 'OpenCode Go',
          version: '2',
          endpoint: 'https://opencode.ai/inference/go/anthropic',
          models: {
            'deepseek-v4.1-flash': { upstreamModel: 'deepseek-v4.1-flash', originVendor: 'deepseek' },
            'glm-5.3-flash': { upstreamModel: 'glm-5.3-flash', originVendor: 'zhipu' },
          },
        },
      ],
    }, null, 2));

    writeFileSync(targetRoutesFile, JSON.stringify({
      version: 1,
      routes: [
        { id: 'native', name: '官方直连', version: '1', endpoint: 'https://my-proxy.local/anthropic', customKey: 'my-custom', models: { 'claude-sonnet-5-5': { upstreamModel: 'claude-sonnet-5-5' } } },
        {
          id: 'route-opencode-compat',
          name: 'OpenCode',
          version: '1',
          endpoint: 'https://opencode.ai/inference/anthropic',
          credentialRef: 'cred-user-key',
          models: {
            'glm-5.3-flash': { upstreamModel: 'glm-5.3-flash', originVendor: 'zhipu' },
            'claude-sonnet-5-5': { upstreamModel: 'claude-sonnet-5-5', originVendor: 'anthropic' },
            'private-custom-model': { upstreamModel: 'my-model' },
          },
        },
      ],
    }, null, 2));

    const r = spawnSync('python3', ['-c', mergeScript, defaultRoutesFile, targetRoutesFile], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /同步版本 route-opencode-compat/);
    assert.match(r.stdout, /同步端点 route-opencode-compat/);
    assert.match(r.stdout, /端点与随包默认不同.*native/);

    const merged = JSON.parse(readFileSync(targetRoutesFile, 'utf8'));
    assert.equal(merged.routes.length, 3);
    assert.equal(merged.routes[0].customKey, 'my-custom', '已有配置属性必须完整保留');
    const oc = merged.routes[1];
    assert.equal(oc.credentialRef, 'cred-user-key', '已配置的凭据引用必须保留');
    assert.equal(oc.endpoint, 'https://opencode.ai/inference/go/anthropic', '已知官方默认端点自动升级到当前默认');
    assert.equal(oc.name, 'OpenCode Go', '路由名称随版本同步');
    assert.equal(merged.routes[0].endpoint, 'https://my-proxy.local/anthropic', '自定义端点必须保留');
    assert.equal(oc.version, '2', '路由版本必须随包同步');
    assert.equal(merged.routes[2].id, 'route-deepseek-compat', '缺失的 route-deepseek-compat 必须被追加');
    assert.ok(oc.models['deepseek-v4.1-flash'], '随包新增的 deepseek-v4.1-flash 必须被合并补全');
    assert.ok(oc.models['private-custom-model'], '用户私有自定义模型必须保留');
    assert.ok(oc.models['glm-5.3-flash'], '已有模型保持正常');
    assert.ok(!('claude-sonnet-5-5' in oc.models), '随包已移除的弃用模型必须清理');
    assert.match(r.stdout, /清理弃用模型 route-opencode-compat/);

    // 幂等性测试：再次运行不应产生重复，端点漂移仍持续告警
    const r2 = spawnSync('python3', ['-c', mergeScript, defaultRoutesFile, targetRoutesFile], { encoding: 'utf8' });
    assert.equal(r2.status, 0, r2.stderr);
    const merged2 = JSON.parse(readFileSync(targetRoutesFile, 'utf8'));
    assert.deepEqual(merged2, merged);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('OpenCode v2 升级命令：归一化版本判定、upgrade 调用与回落全路径行为验证', (t) => {
  const tempHome = mkdtempSync(join(tmpdir(), 'opencode-path-test-'));
  t.after(() => rmSync(tempHome, { recursive: true, force: true }));

  const binDir = join(tempHome, 'bin');
  mkdirSync(binDir, { recursive: true });

  const upgradeMarker = join(tempHome, 'upgrade_called.marker');
  const curlMarker = join(tempHome, 'curl_called.marker');

  // 提取 discuss-setup.sh 中 OpenCode 的升级命令模版并还原一层引号转义
  const setupContent = readFileSync(new URL('../deploy/discuss-setup.sh', import.meta.url), 'utf8');
  const match = setupContent.match(/step_cli "OpenCode" opencode \\\s*"((?:[^"\\]|\\.)*)"\s*\\\s*"((?:[^"\\]|\\.)*)"/);
  assert.ok(match, '未能提取 OpenCode 升级命令');
  const rawUpgradeCmd = match[2].replace(/\\([$"'\\])/g, '$1');

  const runCmd = () => {
    const script = `
export HOME="${tempHome}"
export PATH="${binDir}:$PATH"
oc_v2="2.3.0"
${rawUpgradeCmd}
`;
    return spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  };

  // 路径 1: 真实 CLI 格式 "opencode v2.2.0"；opencode upgrade 成功，断言调用了 upgrade 且未调用 curl
  const fakeOpencode = join(binDir, 'opencode');
  writeFileSync(fakeOpencode, `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then
  echo "opencode v2.2.0"
  exit 0
elif [ "$1" = "upgrade" ]; then
  touch "${upgradeMarker}"
  exit 0
fi
exit 0
`, { mode: 0o755 });

  const fakeCurl = join(binDir, 'curl');
  writeFileSync(fakeCurl, `#!/usr/bin/env bash
touch "${curlMarker}"
exit 0
`, { mode: 0o755 });

  rmSync(upgradeMarker, { force: true });
  rmSync(curlMarker, { force: true });
  const r1 = runCmd();
  assert.equal(r1.status, 0, r1.stderr);
  assert.ok(existsSync(upgradeMarker), 'B2 验证：真实 "opencode v2.2.0" 必须命中 2.* 分支并调用 opencode upgrade');
  assert.ok(!existsSync(curlMarker), 'upgrade 成功时不应调用回落安装器');

  // 路径 2: opencode upgrade 失败，回落到 curl 安装器成功
  writeFileSync(fakeOpencode, `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then
  echo "opencode v2.2.0"
  exit 0
elif [ "$1" = "upgrade" ]; then
  touch "${upgradeMarker}"
  echo "network error" >&2
  exit 1
fi
exit 0
`, { mode: 0o755 });

  writeFileSync(fakeCurl, `#!/usr/bin/env bash
touch "${curlMarker}"
cat << 'INSTALLER'
mkdir -p "$HOME/.opencode/bin"
cat << 'OPENCODE' > "$HOME/.opencode/bin/opencode"
#!/usr/bin/env bash
echo "opencode v2.3.0"
OPENCODE
chmod +x "$HOME/.opencode/bin/opencode"
INSTALLER
`, { mode: 0o755 });

  rmSync(upgradeMarker, { force: true });
  rmSync(curlMarker, { force: true });
  const r2 = runCmd();
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(existsSync(upgradeMarker), '回落前必须尝试过 opencode upgrade');
  assert.ok(existsSync(curlMarker), 'upgrade 失败后必须成功回落到安装器');

  // 路径 3: opencode upgrade 失败且 curl 也失败，整条命令必须向上传播非 0 退出码
  writeFileSync(fakeCurl, `#!/usr/bin/env bash
touch "${curlMarker}"
echo "curl 500 error" >&2
exit 1
`, { mode: 0o755 });

  rmSync(upgradeMarker, { force: true });
  rmSync(curlMarker, { force: true });
  const r3 = runCmd();
  assert.notEqual(r3.status, 0, '双失败时必须向上传播非 0 退出码，严禁静默掩盖');
});
