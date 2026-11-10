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
  // P1: 优先使用 opencode upgrade
  assert.match(content, /opencode upgrade.*opencode update/);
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
