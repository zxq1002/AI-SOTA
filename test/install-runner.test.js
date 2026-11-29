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
    .replace('/home/$account', '"$FIXTURE/runner"')
    .replace('/etc/ai-sota-runner', '"$FIXTURE/settings"')
    .replace('/usr/local/libexec/ai-sota-runner', '"$FIXTURE/libexec"')
    .replace('/usr/local/sbin/ai-sota-runner', '"$FIXTURE/control"')
    .replaceAll('/etc/systemd/system/', '$FIXTURE/units/')
    .replace('/run/lock/ai-sota-runner-install.lock', '"$FIXTURE/lock"')
    .replace(/\[\[ "\$EUID" == 0 \]\][^\n]*\n[^\n]*\n[^\n]*\n/, ''));
  for (const path of ['scripts/ci/run-agent.sh', 'package.json', 'package-lock.json']) {
    copyFileSync(new URL(`../${path}`, import.meta.url), join(root, path));
  }
  writeFileSync(mocks, `
flock() { :; }
uname() { echo x86_64; }
nproc() { echo 4; }
awk() { if [[ "$*" == *'/proc/meminfo' ]]; then echo 4096; else command awk "$@"; fi; }
apt-get() { :; }
ldconfig() { echo libicuuc.so; }
id() {
  if [[ "$*" == '-Gn ai-sota-runner' ]]; then echo ai-sota-runner; else [[ -d "$FIXTURE/runner" ]]; fi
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
      EnvironmentFile=*)
        printf 'preflight\\n' >> "$FIXTURE/events"
        cat "\${arg#*=}" >> "$FIXTURE/events"
        [[ "\${PREFLIGHT_FAIL:-0}" != 1 ]] && return 0
        return 1 ;;
    esac
  done
  return 1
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
    'disable --now') rm -f "$FIXTURE/active" ;;
    *) : ;;
  esac
}
`);

  function run(args, env = {}) {
    return spawnSync('/bin/bash', [command, ...args], {
      env: { FIXTURE: root, BASH_ENV: mocks, PATH: '/usr/bin:/bin', ...env },
      encoding: 'utf8', timeout: 10000,
    });
  }

  function ok(args) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout;
  }

  return { settings, models, log, unit, run, ok };
}

const install = ['install', '--repo', repo, '--name', 'test-runner', '--swap-gib', '0'];

test('安装器保存三家模型，预检和 Runner 服务读取同一个文件', (t) => {
  const { ok, run, models, log, unit } = fixture(t);
  ok([...install, '--codex-model', 'codex-test', '--antigravity-model', 'agy-test', '--opencode-model', 'opencode-go/test']);
  const expected = modelFile('codex-test', 'agy-test', 'opencode-go/test');
  assert.equal(readFileSync(models, 'utf8'), expected);
  assert.equal(statSync(models).mode & 0o777, 0o600);
  assert.ok(readFileSync(unit, 'utf8').split('\n').includes(`EnvironmentFile=${models}`));
  assert.match(ok(['models']), /Codex: codex-test\nAntigravity: agy-test\nOpenCode: opencode-go\/test/);

  assert.notEqual(run(['start'], { PREFLIGHT_FAIL: '1' }).status, 0);
  assert.equal(readFileSync(log, 'utf8'), `preflight\n${expected}`);
  ok(['start']);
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
