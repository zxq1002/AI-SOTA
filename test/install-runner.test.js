import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const installer = new URL('../scripts/ci/install-runner.sh', import.meta.url);
const goDefault = 'opencode-go/deepseek-v4.1-flash';
const repo = 'owner/private-repo';

function modelFile(codex = '', agy = '', opencode = goDefault) {
  return `TRI_AGENT_CODEX_MODEL=${codex}\nTRI_AGENT_AGY_MODEL=${agy}\nTRI_AGENT_OPENCODE_MODEL=${opencode}\n`;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tri-install-runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ['scripts/ci', 'settings', 'units']) {
    mkdirSync(join(root, path), { recursive: true });
  }
  const command = join(root, 'scripts/ci/install-runner.sh');
  const mocks = join(root, 'mock-system');
  const settings = join(root, 'settings');
  const models = join(settings, 'models.env');
  const log = join(root, 'events');
  const unit = join(root, 'units/ai-sota-runner.service');

  // 使用真实安装入口和文件读写，仅替换主机路径、权限前置检查与系统命令。
  writeFileSync(command, readFileSync(installer, 'utf8')
    .replace('export PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'export PATH="$FIXTURE/system-bin:/usr/sbin:/usr/bin:/sbin:/bin"')
    .replace('/home/$account', '"$FIXTURE/runner"')
    .replace('/etc/ai-sota-runner', '"$FIXTURE/settings"')
    .replace('/usr/local/libexec/ai-sota-runner', '"$FIXTURE/libexec"')
    .replace('/usr/local/sbin/ai-sota-runner', '"$FIXTURE/control"')
    .replaceAll('/etc/systemd/system/', '$FIXTURE/units/')
    .replace('/run/lock/ai-sota-runner-install.lock', '"$FIXTURE/lock"')
    .replace('/usr/bin/bwrap --unshare-user', '"$FIXTURE/system-bwrap" --unshare-user')
    .replace(/\[\[ "\$EUID" == 0 \]\][^\n]*\n[^\n]*\n[^\n]*\n/, ''));
  for (const path of ['scripts/ci/run-agent.sh', 'package.json', 'package-lock.json']) {
    copyFileSync(new URL(`../${path}`, import.meta.url), join(root, path));
  }
  writeFileSync(mocks, `
flock() { [[ "\${LOCK_BUSY:-0}" != 1 ]]; }
uname() { echo x86_64; }
nproc() { echo 4; }
awk() { if [[ "$*" == *'/proc/meminfo' ]]; then echo 4096; else command awk "$@"; fi; }
apt-get() { :; }
ldconfig() { echo libicuuc.so; }
ldd() { :; }
dbus-send() { :; }
id() {
  if [[ "$*" == '-Gn ai-sota-runner' || "$*" == '-un' ]]; then echo ai-sota-runner; else [[ -d "$FIXTURE/runner" ]]; fi
}
getent() { printf 'ai-sota-runner:x:1000:1000::%s/runner:/usr/sbin/nologin\\n' "$FIXTURE"; }
passwd() { echo 'ai-sota-runner L'; }
useradd() {
  mkdir -p "$FIXTURE/runner/actions-runner"
  echo '{}' > "$FIXTURE/runner/actions-runner/.runner"
}
runuser() {
  case " $* " in
    *' sudo '*) return 1 ;;
    *' jq '*) echo https://github.com/${repo} ;;
    *) : ;;
  esac
}
chgrp() { :; }
systemd-analyze() { :; }
systemd-run() {
  [[ " $* " != *' _preflight '* ]] && return 0
  local arg
  for arg in "$@"; do
    case "$arg" in
      InaccessiblePaths=*) printf '%s\\n' "$arg" > "$FIXTURE/preflight-paths" ;;
      EnvironmentFile=*)
        printf 'preflight\\n' >> "$FIXTURE/events"
        cat "\${arg#*=}" >> "$FIXTURE/events" ;;
    esac
  done
  [[ "\${PREFLIGHT_FAIL:-0}" != 1 ]]
}
systemctl() {
  case "$1 \${2:-}" in
    'is-active --quiet') [[ -f "$FIXTURE/active" ]] ;;
    'show ai-sota-runner.service')
      printf '%s\\n' User=ai-sota-runner NoNewPrivileges=yes ProtectHome=tmpfs ProtectSystem=strict PrivateTmp=yes ;;
    'start ai-sota-runner.service')
      printf 'runner\\n' >> "$FIXTURE/events"
      cat "$(sed -n 's/^EnvironmentFile=//p' "$FIXTURE/units/ai-sota-runner.service")" >> "$FIXTURE/events"
      touch "$FIXTURE/active" ;;
    'start ai-sota-runner-keyring.service'|'restart ai-sota-runner-keyring.service') printf '%s\\n' "$1" >> "$FIXTURE/keyring-events" ;;
    'disable --now') rm -f "$FIXTURE/active" ;;
    *) : ;;
  esac
}
`);

  function run(args, env = {}) {
    return spawnSync('/bin/bash', [command, ...args], {
      env: { FIXTURE: root, BASH_ENV: mocks, HOME: join(root, 'runner'), PATH: '/usr/bin:/bin', ...env },
      encoding: 'utf8', timeout: 10000,
    });
  }

  function ok(args) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout;
  }

  return { root, settings, models, log, unit, run, ok };
}

const install = ['install', '--repo', repo, '--name', 'test-runner', '--swap-gib', '0'];

test('安装器保存三家模型，预检和 Runner 服务读取同一个文件', (t) => {
  const { root, ok, run, models, log, unit } = fixture(t);
  ok([...install, '--codex-model', 'codex-test', '--antigravity-model', 'agy-test', '--opencode-model', 'opencode-go/test']);
  const expected = modelFile('codex-test', 'agy-test', 'opencode-go/test');
  assert.equal(readFileSync(models, 'utf8'), expected);
  assert.equal(statSync(models).mode & 0o777, 0o600);
  const unitLines = readFileSync(unit, 'utf8').split('\n');
  assert.ok(unitLines.includes(`EnvironmentFile=${models}`));
  assert.ok(unitLines.includes('Environment=TRI_AGENT_MANAGED_CLI=1'));
  assert.ok(unitLines.includes(`ExecStartPre=${join(root, 'control')} _check-cli`));
  assert.match(ok(['models']), /Codex: codex-test\nAntigravity: agy-test\nOpenCode: opencode-go\/test/);

  assert.notEqual(run(['start'], { PREFLIGHT_FAIL: '1' }).status, 0);
  assert.equal(readFileSync(log, 'utf8'), `preflight\n${expected}`);
  ok(['start']);
  const inaccessible = readFileSync(join(root, 'preflight-paths'), 'utf8').trim();
  assert.ok(unitLines.includes(inaccessible));
  for (const path of ['ai-sota-discuss-agent.env', 'ai-sota-routes.json', 'ai-sota-routes.secrets.json']) {
    assert.ok(inaccessible.split(' ').includes(`-/etc/${path}`));
  }
  assert.equal(readFileSync(log, 'utf8'), `preflight\n${expected}preflight\n${expected}runner\n${expected}`);
  assert.match(run(['models', '--codex-model', 'other']).stderr, /Runner 服务仍在运行/);
  assert.equal(readFileSync(models, 'utf8'), expected);
  ok(['stop']);
  ok(['models', '--codex-model', 'new']);
  ok(['start']);
  const updated = modelFile('new', 'agy-test', 'opencode-go/test');
  assert.ok(readFileSync(log, 'utf8').endsWith(`preflight\n${updated}runner\n${updated}`));
});

test('已安装的 Runner 可部分调整模型、拒绝非法值并恢复默认值', (t) => {
  const { ok, run, models } = fixture(t);
  ok(install);
  assert.equal(readFileSync(models, 'utf8'), modelFile());
  ok(['models', '--codex-model', 'codex-test', '--antigravity-model', 'agy-test']);
  ok(['models', '--opencode-model', 'opencode-go/test']);
  const expected = modelFile('codex-test', 'agy-test', 'opencode-go/test');
  assert.equal(readFileSync(models, 'utf8'), expected);
  for (const [option, value] of [
    ['--opencode-model', 'other/test'],
    ['--codex-model', 'test\nTRI_AGENT_AGY_MODEL=other'],
    ['--antigravity-model', ''],
  ]) {
    assert.notEqual(run(['models', option, value]).status, 0);
    assert.equal(readFileSync(models, 'utf8'), expected);
  }
  ok(['models', '--codex-model', 'default', '--antigravity-model', 'default', '--opencode-model', 'default']);
  assert.equal(readFileSync(models, 'utf8'), modelFile());
});

test('重装迁移旧 Go 模型，后续重装以统一配置为准，缺失时拒绝预检', (t) => {
  const { ok, run, settings, models, log } = fixture(t);
  ok(install);
  rmSync(models);
  writeFileSync(join(settings, 'model'), 'opencode-go/legacy\n');
  assert.match(run(['verify']).stderr, /缺少模型配置/);
  assert.equal(existsSync(log), false);

  ok([...install, '--antigravity-model', 'agy-test']);
  assert.equal(readFileSync(models, 'utf8'), modelFile('', 'agy-test', 'opencode-go/legacy'));
  ok(['models', '--opencode-model', 'default']);
  ok(install);
  assert.equal(readFileSync(models, 'utf8'), modelFile('', 'agy-test'));
});

test('CLI 只核对专用目录，缺失或版本漂移时安装锁定版本', (t) => {
  const { root, ok, run } = fixture(t);
  ok(install);
  const home = join(root, 'runner');
  const prefix = join(home, '.local/tri-agent');
  const bin = join(prefix, 'agents/node_modules/.bin');
  const nodeBin = join(prefix, 'node/bin');
  function executable(path, body) {
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  for (const dir of [nodeBin, bin, join(home, '.local/bin'), join(root, 'system-bin'), join(root, 'pinned')]) {
    mkdirSync(dir, { recursive: true });
  }
  executable(join(home, 'actions-runner/config.sh'), 'exit 0');
  executable(join(home, '.local/bin/agy'), 'echo 1.5.19');
  executable(join(nodeBin, 'node'), 'echo v26.13.1');
  for (const name of ['codex', 'opencode']) {
    executable(join(root, 'system-bin', name), `echo 'unexpected system CLI' >&2; exit 77`);
  }
  executable(join(root, 'pinned/codex'), "echo 'codex-cli 0.172.0'");
  executable(join(root, 'pinned/opencode'), "echo 'opencode v2.3.0'");
  executable(join(nodeBin, 'npm'), `printf '%s\\n' "$*" >> "$FIXTURE/npm-calls"
cp -p "$FIXTURE/pinned/"* "$HOME/.local/tri-agent/agents/node_modules/.bin/"`);

  assert.match(run(['_check-cli']).stderr, /请重跑 install/);
  assert.match(ok(['_toolchain', 'x64']), /codex-cli 0\.172\.0\n1\.5\.19\nopencode v2\.3\.0/);
  ok(['_check-cli']);
  executable(join(bin, 'codex'), "echo 'codex-cli 0.100.0'");
  assert.match(run(['_check-cli']).stderr, /请重跑 install/);
  ok(['_toolchain', 'x64']);
  ok(['_toolchain', 'x64']);
  const calls = readFileSync(join(root, 'npm-calls'), 'utf8').trim().split('\n');
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => /--save-exact .*@openai\/codex@0\.172\.0 @opencode\/cli@2\.3\.0$/.test(call)));

  executable(join(root, 'system-bwrap'), 'exit 1');
  const failedProbe = run(['_preflight']);
  assert.notEqual(failedProbe.status, 0);
  assert.match(failedProbe.stderr, /Ubuntu 24\.04.*bwrap-userns-restrict.*保留全局/);
});

test('登录持有安装锁，重装只在密钥环单元变化时重启', (t) => {
  const { root, ok, run } = fixture(t);
  ok(install);
  assert.match(run(['login', 'codex'], { LOCK_BUSY: '1' }).stderr, /请稍后重试/);
  ok(install);
  const keyringUnit = join(root, 'units/ai-sota-runner-keyring.service');
  writeFileSync(keyringUnit, readFileSync(keyringUnit, 'utf8').replace('MemoryMax=64M', 'MemoryMax=96M'));
  ok(install);
  assert.equal(readFileSync(join(root, 'keyring-events'), 'utf8'), 'start\nstart\nrestart\n');
});
