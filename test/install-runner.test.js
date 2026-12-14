import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const installer = new URL('../scripts/ci/install-runner.sh', import.meta.url);
const goDefault = 'opencode-go/deepseek-v4.1-flash';
const goHigh = `${goDefault}#high`;
const repo = 'owner/private-repo';

function modelFile(codex = '', agy = '', opencode = goDefault, effort = '') {
  return `TRI_AGENT_CODEX_MODEL=${codex}\nTRI_AGENT_AGY_MODEL=${agy}\nTRI_AGENT_OPENCODE_MODEL=${opencode}\nTRI_AGENT_CODEX_EFFORT=${effort}\n`;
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
  for (const path of ['scripts/ci/run-agent.sh', 'scripts/ci/runner-model-catalog.py', 'package.json', 'package-lock.json']) {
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
sleep() { :; }
dbus-send() {
  if [[ "\${KEYRING_DELAY:-0}" -gt 0 ]]; then
    printf 'ping\\n' >> "$FIXTURE/dbus-calls"
    local count
    count=$(wc -l < "$FIXTURE/dbus-calls")
    if (( count <= KEYRING_DELAY )); then
      return 1
    fi
  fi
  touch "$FIXTURE/keyring-ready"
}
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
    *' _wait-keyring'*) /bin/bash "$FIXTURE/control" _wait-keyring ;;
    *) : ;;
  esac
}
chgrp() { :; }
systemd-analyze() { :; }
systemd-run() {
  local arg
  if [[ " $* " == *' _list-models '* ]]; then
    : > "$FIXTURE/list-models-flags"
    for arg in "$@"; do
      case "$arg" in
        --unit=*|InaccessiblePaths=*|EnvironmentFile=*|NoNewPrivileges=*|ProtectHome=*|ProtectSystem=*|PrivateTmp=*)
          printf '%s\\n' "$arg" >> "$FIXTURE/list-models-flags" ;;
      esac
    done
    local target="\${@: -1}"
    /bin/bash "$FIXTURE/control" _list-models "$target"
    return $?
  fi
  [[ " $* " != *' _preflight '* ]] && return 0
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

test('首次安装与后续调整保留 OpenCode variant，预检和 Runner 服务读取同一配置', (t) => {
  const { root, ok, run, models, log, unit } = fixture(t);
  ok([...install, '--codex-model', 'codex-test', '--codex-effort', 'high', '--antigravity-model', 'agy-test', '--opencode-model', goHigh]);
  const expected = modelFile('codex-test', 'agy-test', goHigh, 'high');
  assert.equal(readFileSync(models, 'utf8'), expected);
  assert.equal(statSync(models).mode & 0o777, 0o600);
  writeFileSync(models, expected.trimEnd());
  const unitLines = readFileSync(unit, 'utf8').split('\n');
  assert.ok(unitLines.includes(`EnvironmentFile=${models}`));
  assert.ok(unitLines.includes('Environment=TRI_AGENT_MANAGED_CLI=1'));
  assert.ok(unitLines.includes(`ExecStartPre=${join(root, 'control')} _check-cli`));
  assert.equal(ok(['models']), `Codex: codex-test（思考等级：high）\nAntigravity: agy-test\nOpenCode: ${goHigh}\n`);
  writeFileSync(models, expected);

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
  assert.equal(readFileSync(models, 'utf8'), modelFile('new', 'agy-test', goHigh, 'high'));
  const newOpenCode = 'opencode-go/test#high';
  ok(['models', '--opencode-model', newOpenCode]);
  const updated = modelFile('new', 'agy-test', newOpenCode, 'high');
  ok(install);
  assert.equal(readFileSync(models, 'utf8'), updated);
  ok(['verify']);
  ok(['start']);
  assert.ok(readFileSync(log, 'utf8').endsWith(`preflight\n${updated}preflight\n${updated}runner\n${updated}`));
});

test('已安装的 Runner 可部分调整模型、拒绝非法值并恢复默认值', (t) => {
  const { ok, run, models } = fixture(t);
  ok(install);
  assert.equal(readFileSync(models, 'utf8'), modelFile());
  ok(['models', '--codex-model', 'codex-test', '--codex-effort', 'high', '--antigravity-model', 'agy-test']);
  ok(['models', '--opencode-model', 'opencode-go/test']);
  const expected = modelFile('codex-test', 'agy-test', 'opencode-go/test', 'high');
  assert.equal(readFileSync(models, 'utf8'), expected);
  for (const [option, value] of [
    ['--opencode-model', 'other/test'],
    ['--opencode-model', 'other/test#high'],
    ['--opencode-model', 'opencode-go/test#'],
    ['--opencode-model', 'opencode-go/test#high#low'],
    ['--opencode-model', 'opencode-go/test#high\nTRI_AGENT_AGY_MODEL=other'],
    ['--codex-model', 'test\nTRI_AGENT_AGY_MODEL=other'],
    ['--codex-effort', 'high"'],
    ['--antigravity-model', ''],
  ]) {
    assert.notEqual(run(['models', option, value]).status, 0);
    assert.equal(readFileSync(models, 'utf8'), expected);
  }
  assert.match(ok(['models', '--codex-effort', 'default']), /Codex: codex-test（思考等级：CLI 默认）/);
  assert.equal(readFileSync(models, 'utf8'), modelFile('codex-test', 'agy-test', 'opencode-go/test'));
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
  const oldFormat = modelFile('', 'agy-test').replace('TRI_AGENT_CODEX_EFFORT=\n', '');
  writeFileSync(models, oldFormat);
  assert.match(ok(['models']), /思考等级：CLI 默认/);
  assert.equal(readFileSync(models, 'utf8'), oldFormat);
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
  executable(join(home, '.local/bin/agy'), `if [ "\${1:-}" = update ]; then
  printf 'update\\n' >> "$FIXTURE/agy-updates"
  printf '1.5.30\\n' > "$FIXTURE/agy-version"
  exit 0
fi
cat "$FIXTURE/agy-version" 2>/dev/null || echo 1.5.19`);
  executable(join(nodeBin, 'node'), 'echo v26.13.1');
  for (const name of ['codex', 'opencode']) {
    executable(join(root, 'system-bin', name), `echo 'unexpected system CLI' >&2; exit 77`);
  }
  executable(join(root, 'pinned/codex'), "echo 'codex-cli 0.177.4'");
  executable(join(root, 'pinned/opencode'), "echo 'opencode v2.5.1'");
  executable(join(nodeBin, 'npm'), `printf '%s\\n' "$*" >> "$FIXTURE/npm-calls"
cp -p "$FIXTURE/pinned/"* "$HOME/.local/tri-agent/agents/node_modules/.bin/"`);

  assert.match(run(['_check-cli']).stderr, /请重跑 install/);
  assert.match(ok(['_toolchain', 'x64']), /codex-cli 0\.177\.4\n1\.5\.30\nopencode v2\.5\.1/);
  assert.equal(readFileSync(join(root, 'agy-updates'), 'utf8'), 'update\n');
  ok(['_check-cli']);
  executable(join(bin, 'codex'), "echo 'codex-cli 0.100.0'");
  assert.match(run(['_check-cli']).stderr, /请重跑 install/);
  ok(['_toolchain', 'x64']);
  ok(['_toolchain', 'x64']);
  const calls = readFileSync(join(root, 'npm-calls'), 'utf8').trim().split('\n');
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => /--save-exact .*@openai\/codex@0\.177\.4 @opencode\/cli@2\.5\.1$/.test(call)));
  assert.equal(readFileSync(join(root, 'agy-updates'), 'utf8'), 'update\nupdate\nupdate\n');

  // 旧版 Antigravity 的 update 不可用或失败时，回退官方安装脚本的暂存目录安装最新版。
  executable(join(home, '.local/bin/agy'), `if [ "\${1:-}" = update ]; then exit 1; fi
echo 1.5.19`);
  writeFileSync(join(root, 'agy-install.sh'), `#!/bin/sh
dir=
while [ $# -gt 0 ]; do
  case "$1" in --dir) dir="$2"; shift ;; esac
  shift
done
mkdir -p "$dir"
printf '#!/bin/sh\\necho 1.5.30\\n' > "$dir/agy"
chmod +x "$dir/agy"
printf 'export PATH="%s:$PATH"\\n' "$dir" >> "$HOME/.bashrc"
printf 'export PATH="%s:$PATH"\\n' "$dir" >> "$HOME/.profile"
`);
  executable(join(root, 'system-bin/curl'), `#!/bin/sh
dest=
prev=
for arg in "$@"; do
  if [ "$prev" = -o ]; then dest="$arg"; fi
  prev="$arg"
done
case "$*" in
  *antigravity.google/cli/install.sh*) cp "$FIXTURE/agy-install.sh" "$dest" ;;
  *) echo "unexpected curl: $*" >&2; exit 1 ;;
esac`);
  assert.match(ok(['_toolchain', 'x64']), /1\.5\.30/);
  assert.equal(ok(['_check-cli']), '');
  // 官方安装脚本的 HOME 必须隔离到临时目录，不能在 Runner 真实 HOME 留下 profile。
  assert.equal(existsSync(join(home, '.bashrc')), false);
  assert.equal(existsSync(join(home, '.profile')), false);

  // 冷安装路径：agy 缺失时直接走官方安装脚本，仍保持 HOME 隔离。
  rmSync(join(home, '.local/bin/agy'));
  assert.match(ok(['_toolchain', 'x64']), /1\.5\.30/);
  assert.equal(ok(['_check-cli']), '');
  assert.equal(existsSync(join(home, '.bashrc')), false);
  assert.equal(existsSync(join(home, '.profile')), false);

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

function installFakeCatalogClis(root, opts = {}) {
  const home = join(root, 'runner');
  const agentBin = join(home, '.local/tri-agent/agents/node_modules/.bin');
  const agyDir = join(home, '.local/bin');
  mkdirSync(agentBin, { recursive: true });
  mkdirSync(agyDir, { recursive: true });
  const execFile = (path, body) => writeFileSync(path, body, { mode: 0o755 });

  if (opts.codex !== false) {
    const emptyCodex = opts.codexEmpty ? 'True' : 'False';
    const largePages = opts.codexLargePages || 0;
    execFile(join(agentBin, 'codex'), `#!/usr/bin/env python3
import json, os, sys
assert 'OPENAI_API_KEY' not in os.environ, 'OPENAI_API_KEY should be stripped'
if sys.argv[1:] != ['app-server']:
    sys.exit(2)
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get('method') == 'initialize':
        print(json.dumps({'id': msg['id'], 'result': {'ok': True}}), flush=True)
    elif msg.get('method') == 'model/list':
        params = msg.get('params', {})
        assert params.get('includeHidden') is False, f'expected includeHidden=False, got {params}'
        if ${largePages} > 0:
            page = int(params.get('cursor') or 0)
            start = page * 100 + 1
            items = [
                {'id': f'large-model-{i:04d}-' + ('m' * 40), 'displayName': f'Large Model {i:04d} ' + ('x' * 95)}
                for i in range(start, start + 100)
            ]
            res = {'data': items}
            if page + 1 < ${largePages}:
                res['nextCursor'] = str(page + 1)
            print(json.dumps({'id': msg['id'], 'result': res}), flush=True)
        elif ${emptyCodex}:
            print(json.dumps({'id': msg['id'], 'result': {'data': []}}), flush=True)
        elif not params.get('cursor'):
            print(json.dumps({'id': msg['id'], 'result': {
                'data': [
                    {'id': 'gpt-5.4', 'model': 'gpt-5.4', 'displayName': 'GPT-5.4', 'hidden': False,
                     'isDefault': True, 'defaultReasoningEffort': 'medium',
                     'supportedReasoningEfforts': [{'reasoningEffort': 'medium'}, {'reasoningEffort': 'high'},
                                                   {'reasoningEffort': 'bad effort!'}]},
                    {'id': 'codex-auto-review', 'model': 'codex-auto-review', 'displayName': 'Auto Review', 'hidden': True},
                    {'id': 'gpt-5.4-fallback', 'model': 'bad model id!', 'displayName': 'Fallback ID'},
                    {'id': 'bad id!', 'model': 'gpt-5.4-model-fallback', 'displayName': 'Model Field Fallback'},
                ],
                'nextCursor': 'page-2',
            }}), flush=True)
        else:
            print(json.dumps({'id': msg['id'], 'result': {
                'data': [{'id': 'gpt-5.4-mini', 'model': 'gpt-5.4-mini', 'displayName': 'GPT-5.4 Mini'}],
            }}), flush=True)
`);
  }

  if (opts.agy !== false) {
    execFile(join(agyDir, 'agy'), `#!/bin/sh
if [ "\${REQUIRE_KEYRING_READY:-0}" = 1 ] && [ ! -f "$FIXTURE/keyring-ready" ]; then
  echo 'keyring not ready' >&2
  exit 1
fi
if [ "$1" != "models" ]; then exit 2; fi
printf 'gemini-3.1-pro\\tGemini 3.1 Pro\\nclaude-opus-4.6\\tClaude Opus 4.6\\nauto\\tAuto\\n'
`);
  }

  if (opts.opencode !== false) {
    const models = opts.opencodeModels || [
      'opencode-go/deepseek-v4.1-flash',
      ...(opts.opencodeVariant ? ['opencode-go/deepseek-v4.1-flash#high'] : []),
      'opencode-go/glm-5.3',
      'openai/gpt-5.4',
      'anthropic/claude-opus-4-6',
    ];
    const modelArgs = models.map((model) => `'${model}'`).join(' ');
    execFile(join(agentBin, 'opencode'), `#!/bin/sh
if [ "$1" != "--standalone" ] || [ "$2" != "models" ]; then exit 2; fi
printf '%s\\n' ${modelArgs}
`);
  }
}

function runInPty(command, args, inputs, env) {
  const script = `
import os, pty, select, subprocess, sys, time
cmd = sys.argv[1:]
inputs = os.environ['PTY_INPUTS'].split('||') if os.environ['PTY_INPUTS'] else []
master, slave = pty.openpty()
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
chunks = []
idx = 0
deadline = time.monotonic() + 10
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            data = os.read(master, 4096)
        except OSError:
            break
        if not data:
            break
        chunks.append(data)
        text = b''.join(chunks).decode('utf-8', errors='replace')
        if idx < len(inputs) and (text.endswith('：') or text.endswith(': ')):
            os.write(master, (inputs[idx] + '\\n').encode('utf-8'))
            idx += 1
    elif proc.poll() is not None:
        break
os.close(master)
rc = proc.wait(timeout=5)
sys.stdout.write(b''.join(chunks).decode('utf-8', errors='replace'))
sys.exit(rc)
`;
  return spawnSync('python3', ['-c', script, command, ...args], {
    env: { ...env, PTY_INPUTS: inputs.join('||') },
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('models --list 等待密钥环就绪、隔离查询三家目录、过滤隐藏与非 Go 项并使用唯一瞬态单元名', (t) => {
  const { root, ok, run } = fixture(t);
  ok(install);
  installFakeCatalogClis(root);
  // 模拟冷启动 keyring（未就绪）且 Runner 正在运行、安装锁被占用
  rmSync(join(root, 'keyring-ready'), { force: true });
  writeFileSync(join(root, 'active'), '');

  const first = run(['models', '--list'], {
    KEYRING_DELAY: '2',
    REQUIRE_KEYRING_READY: '1',
    LOCK_BUSY: '1',
    OPENAI_API_KEY: 'sk-should-be-stripped',
  });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /当前配置：CLI 默认，思考等级：CLI 默认/);
  assert.match(first.stdout, /\[目录默认模型\] \[默认档位：medium；支持：medium\/high\]/);
  assert.doesNotMatch(first.stdout, /bad effort/);
  assert.match(first.stdout, /gpt-5\.4  \(GPT-5\.4\)/);
  assert.match(first.stdout, /gpt-5\.4-fallback  \(Fallback ID\)/);
  assert.match(first.stdout, /gpt-5\.4-model-fallback  \(Model Field Fallback\)/);
  assert.match(first.stdout, /gpt-5\.4-mini  \(GPT-5\.4 Mini\)/);
  assert.doesNotMatch(first.stdout, /codex-auto-review/);
  assert.match(first.stdout, /gemini-3\.1-pro  \(Gemini 3\.1 Pro\)/);
  assert.doesNotMatch(first.stdout, /\bauto\b/);
  assert.match(first.stdout, /opencode-go\/deepseek-v4\.1-flash \*/);
  assert.match(first.stdout, /opencode-go\/glm-5\.3/);
  assert.doesNotMatch(first.stdout, /openai\/gpt-5\.4/);

  // 确认冷启动等待了 2 次失败 + 1 次成功
  const dbusCalls = readFileSync(join(root, 'dbus-calls'), 'utf8').trim().split('\n');
  assert.equal(dbusCalls.length, 3);

  // 确认 _list-models 传入完整隔离参数及带 PID 后缀的瞬态单元名
  const flags1 = readFileSync(join(root, 'list-models-flags'), 'utf8').trim().split('\n');
  const unit1 = flags1.find((line) => line.startsWith('--unit='));
  assert.match(unit1, /^--unit=ai-sota-runner-models-\d+$/);
  assert.ok(flags1.includes('NoNewPrivileges=yes'));
  assert.ok(flags1.includes('ProtectHome=tmpfs'));
  assert.ok(flags1.includes('ProtectSystem=strict'));
  assert.ok(flags1.includes('PrivateTmp=yes'));
  assert.ok(flags1.some((line) => line.startsWith('EnvironmentFile=') && line.endsWith('/models.env')));
  assert.ok(flags1.some((line) => line.startsWith('InaccessiblePaths=') && line.includes('-/etc/ai-sota-routes.secrets.json')));

  // 再次执行应产生不同瞬态单元名，且单目标查询不输出其他 Provider
  const second = run(['models', '--list', 'opencode']);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /=== OpenCode \(opencode-go\/\)/);
  assert.doesNotMatch(second.stdout, /=== Codex/);
  assert.doesNotMatch(second.stdout, /=== Antigravity/);
  const flags2 = readFileSync(join(root, 'list-models-flags'), 'utf8').trim().split('\n');
  const unit2 = flags2.find((line) => line.startsWith('--unit='));
  assert.match(unit2, /^--unit=ai-sota-runner-models-\d+$/);
  assert.notEqual(unit1, unit2);
});

test('models --list 单家降级退出 0，全部失败仍输出详情并退出非零；Codex 空 data 报错', (t) => {
  const { root, ok, run } = fixture(t);
  ok(install);
  installFakeCatalogClis(root, { codexEmpty: true });

  const partial = run(['models', '--list']);
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(partial.stdout, /Codex[\s\S]*\[不可用\] 未解析到可用 Codex 模型/);
  assert.match(partial.stdout, /gemini-3\.1-pro/);
  assert.match(partial.stdout, /opencode-go\/deepseek-v4\.1-flash/);

  const singleFail = run(['models', '--list', 'codex']);
  assert.equal(singleFail.status, 1);
  assert.match(singleFail.stdout, /\[不可用\] 未解析到可用 Codex 模型/);

  // 全部不可用时退出码为非零，但仍输出各家 [不可用] 详情
  const { ok: ok2, run: run2 } = fixture(t);
  ok2(install);
  const allFail = run2(['models', '--list']);
  assert.equal(allFail.status, 1);
  assert.match(allFail.stdout, /Codex[\s\S]*\[不可用\]/);
  assert.match(allFail.stdout, /Antigravity[\s\S]*\[不可用\]/);
  assert.match(allFail.stdout, /OpenCode[\s\S]*\[不可用\]/);
});

test('命令行模型校验统一限制总长 128 字符并拒绝 auto 保留字', (t) => {
  const { ok, run, models } = fixture(t);
  ok(install);
  const initial = modelFile();
  const tooLong = 'a'.repeat(129);
  const maxValid = 'a'.repeat(128);
  const opencodeTooLong = `opencode-go/${'a'.repeat(117)}`; // 总长 129
  const opencodeMaxValid = `opencode-go/${'a'.repeat(116)}`; // 总长 128
  const variantMaxValid = `opencode-go/${'a'.repeat(111)}#high`;
  for (const [opt, val] of [
    ['--codex-model', 'auto'],
    ['--antigravity-model', 'auto'],
    ['--codex-model', tooLong],
    ['--antigravity-model', tooLong],
    ['--opencode-model', opencodeTooLong],
    ['--opencode-model', variantMaxValid + 'x'],
  ]) {
    assert.notEqual(run(['models', opt, val]).status, 0);
    assert.equal(readFileSync(models, 'utf8'), initial);
  }
  ok(['models', '--codex-model', maxValid, '--opencode-model', opencodeMaxValid]);
  assert.equal(readFileSync(models, 'utf8'), modelFile(maxValid, '', opencodeMaxValid));
  ok(['models', '--opencode-model', variantMaxValid]);
  assert.equal(readFileSync(models, 'utf8'), modelFile(maxValid, '', variantMaxValid));
});

test('models --interactive 支持 PTY 选择、手工输入校验、取消不落盘与运行中拒绝', (t) => {
  const { root, ok, run, models } = fixture(t);
  ok(install);
  installFakeCatalogClis(root);
  const command = join(root, 'scripts/ci/install-runner.sh');
  const baseEnv = {
    FIXTURE: root,
    BASH_ENV: join(root, 'mock-system'),
    HOME: join(root, 'runner'),
    PATH: '/usr/bin:/bin',
  };

  // 非 TTY 拒绝
  assert.match(run(['models', '--interactive']).stderr, /交互终端/);

  // Runner 运行中拒绝
  writeFileSync(join(root, 'active'), '');
  const whileRunning = runInPty('/bin/bash', [command, 'models', '--interactive'], [], baseEnv);
  assert.notEqual(whileRunning.status, 0);
  assert.match(whileRunning.stdout, /Runner 服务仍在运行/);
  rmSync(join(root, 'active'));

  // PTY 选择模型和 Codex 档位，拒绝非法输入后保存。
  const save = runInPty(
    '/bin/bash',
    [command, 'models', '--interactive'],
    ['1', 'm', 'auto', 'm', 'x'.repeat(129), 'm', 'gemini-3.1-pro', '2', 'bad value', 'xhigh', 'high', 'y'],
    baseEnv,
  );
  assert.equal(save.status, 0, save.stdout);
  assert.match(save.stdout, /输入无效/);
  assert.match(save.stdout, /当前模型的目录未列出档位 xhigh/);
  assert.match(save.stdout, /Codex 目录默认档位：medium，支持：medium\/high/);
  assert.equal(readFileSync(models, 'utf8'), modelFile('gpt-5.4', 'gemini-3.1-pro', 'opencode-go/glm-5.3', 'high'));

  const saveVariant = runInPty(
    '/bin/bash',
    [command, 'models', '--interactive'],
    ['0', '0', 'm', `${goDefault}#`, 'm', goHigh, '', 'y'],
    baseEnv,
  );
  assert.equal(saveVariant.status, 0, saveVariant.stdout);
  assert.match(saveVariant.stdout, /输入无效/);
  assert.equal(readFileSync(models, 'utf8'), modelFile('gpt-5.4', 'gemini-3.1-pro', goHigh, 'high'));

  // 取消确认（n）不修改配置
  const cancel = runInPty(
    '/bin/bash',
    [command, 'models', '-i'],
    ['d', 'd', 'd', 'default', 'n'],
    baseEnv,
  );
  assert.equal(cancel.status, 0, cancel.stdout);
  assert.match(cancel.stdout, /已取消，未修改配置/);
  assert.equal(readFileSync(models, 'utf8'), modelFile('gpt-5.4', 'gemini-3.1-pro', goHigh, 'high'));

  // 确认恢复模型和档位默认值。
  const reset = runInPty(
    '/bin/bash',
    [command, 'models', '-i'],
    ['d', 'd', 'd', 'default', 'y'],
    baseEnv,
  );
  assert.equal(reset.status, 0, reset.stdout);
  assert.equal(readFileSync(models, 'utf8'), modelFile());
});

test('models --list 优先精确匹配档位条目，交互选择基础项时保留档位', (t) => {
  const { root, ok, models } = fixture(t);
  ok(install);
  installFakeCatalogClis(root, { opencodeVariant: true });
  const command = join(root, 'scripts/ci/install-runner.sh');
  const baseEnv = {
    FIXTURE: root,
    BASH_ENV: join(root, 'mock-system'),
    HOME: join(root, 'runner'),
    PATH: '/usr/bin:/bin',
  };

  ok(['models', '--opencode-model', goHigh]);
  const listed = ok(['models', '--list', 'opencode']);
  assert.match(listed, /当前配置：opencode-go\/deepseek-v4\.1-flash#high/);
  assert.doesNotMatch(listed, /1\. opencode-go\/deepseek-v4\.1-flash \*/);
  assert.match(listed, /2\. opencode-go\/deepseek-v4\.1-flash#high \*/);

  const keep = runInPty(
    '/bin/bash',
    [command, 'models', '--interactive'],
    ['0', '0', '1', '', 'y'],
    baseEnv,
  );
  assert.equal(keep.status, 0, keep.stdout);
  assert.match(keep.stdout, /2\. opencode-go\/deepseek-v4\.1-flash#high \*/);
  assert.equal(readFileSync(models, 'utf8'), modelFile('', '', goHigh));
});

test('models --list 在目录只有基础模型时用档位标注当前配置', (t) => {
  const { root, ok, models } = fixture(t);
  ok(install);
  installFakeCatalogClis(root);
  const command = join(root, 'scripts/ci/install-runner.sh');
  const baseEnv = {
    FIXTURE: root,
    BASH_ENV: join(root, 'mock-system'),
    HOME: join(root, 'runner'),
    PATH: '/usr/bin:/bin',
  };

  ok(['models', '--opencode-model', goHigh]);
  const listed = ok(['models', '--list', 'opencode']);
  assert.match(listed, /当前配置：opencode-go\/deepseek-v4\.1-flash#high/);
  assert.match(listed, /1\. opencode-go\/deepseek-v4\.1-flash \* \(#high\)/);
  assert.doesNotMatch(listed, /^\s+\d+\. .*#high$/m);

  const keep = runInPty(
    '/bin/bash',
    [command, 'models', '--interactive'],
    ['0', '0', '1', '', 'y'],
    baseEnv,
  );
  assert.equal(keep.status, 0, keep.stdout);
  assert.match(keep.stdout, /1\. opencode-go\/deepseek-v4\.1-flash \* \(#high\)/);
  assert.equal(readFileSync(models, 'utf8'), modelFile('', '', goHigh));
});

test('交互选择其他模型清除档位，选择目录档位项直接保存，非法项被过滤', (t) => {
  const { root, ok, models } = fixture(t);
  ok(install);
  installFakeCatalogClis(root, {
    opencodeModels: [
      'opencode-go/modelA#high',
      'opencode-go/modelA#low',
      'opencode-go/modelB',
      'opencode-go/bad#',
      'opencode-go/#bad',
      `opencode-go/${'a'.repeat(117)}`,
    ],
  });
  const command = join(root, 'scripts/ci/install-runner.sh');
  const baseEnv = {
    FIXTURE: root,
    BASH_ENV: join(root, 'mock-system'),
    HOME: join(root, 'runner'),
    PATH: '/usr/bin:/bin',
  };

  ok(['models', '--opencode-model', 'opencode-go/modelA#high']);
  const listed = ok(['models', '--list', 'opencode']);
  assert.match(listed, /1\. opencode-go\/modelA#high \*/);
  assert.match(listed, /2\. opencode-go\/modelA#low/);
  assert.match(listed, /3\. opencode-go\/modelB/);
  assert.doesNotMatch(listed, /opencode-go\/bad#/);
  assert.doesNotMatch(listed, /opencode-go\/#bad/);
  assert.doesNotMatch(listed, /a{117}/);

  const toBare = runInPty(
    '/bin/bash',
    [command, 'models', '--interactive'],
    ['0', '0', '3', '', 'y'],
    baseEnv,
  );
  assert.equal(toBare.status, 0, toBare.stdout);
  assert.equal(readFileSync(models, 'utf8'), modelFile('', '', 'opencode-go/modelB'));

  const toVariant = runInPty(
    '/bin/bash',
    [command, 'models', '--interactive'],
    ['0', '0', '2', '', 'y'],
    baseEnv,
  );
  assert.equal(toVariant.status, 0, toVariant.stdout);
  assert.equal(readFileSync(models, 'utf8'), modelFile('', '', 'opencode-go/modelA#low'));
});

test('models --list 与 --interactive 支持超过 128 KiB 的大目录 JSON 且清理临时文件', (t) => {
  const { root, settings, ok, run, models } = fixture(t);
  ok(install);
  installFakeCatalogClis(root, { codexLargePages: 10 });
  const command = join(root, 'scripts/ci/install-runner.sh');
  const baseEnv = {
    FIXTURE: root,
    BASH_ENV: join(root, 'mock-system'),
    HOME: join(root, 'runner'),
    PATH: '/usr/bin:/bin',
  };

  const listed = run(['models', '--list', 'codex']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(Buffer.byteLength(listed.stdout, 'utf8') > 150 * 1024);
  assert.match(listed.stdout, /1\. large-model-0001-/);
  assert.match(listed.stdout, /1000\. large-model-1000-/);

  const picked = runInPty(
    '/bin/bash',
    [command, 'models', '--interactive'],
    ['1000', '0', '0', '', 'y'],
    baseEnv,
  );
  assert.equal(picked.status, 0, picked.stdout);
  assert.equal(readFileSync(models, 'utf8'), modelFile(`large-model-1000-${'m'.repeat(40)}`));
  const leftover = readdirSync(settings).filter((name) => name.startsWith('.catalog.') || name.startsWith('.interactive-models.'));
  assert.deepEqual(leftover, []);
});

test('models --interactive 在三家目录全部不可用时仍支持手工输入并保存', (t) => {
  const { root, ok, models } = fixture(t);
  ok(install);
  const command = join(root, 'scripts/ci/install-runner.sh');
  const baseEnv = {
    FIXTURE: root,
    BASH_ENV: join(root, 'mock-system'),
    HOME: join(root, 'runner'),
    PATH: '/usr/bin:/bin',
  };
  const manualAll = runInPty(
    '/bin/bash',
    [command, 'models', '--interactive'],
    ['m', 'gpt-5.4', 'm', 'gemini-3.1-pro', 'm', 'opencode-go/glm-5.3', 'high', 'y'],
    baseEnv,
  );
  assert.equal(manualAll.status, 0, manualAll.stdout);
  assert.match(manualAll.stdout, /Codex[\s\S]*\[不可用\]/);
  assert.match(manualAll.stdout, /Antigravity[\s\S]*\[不可用\]/);
  assert.match(manualAll.stdout, /OpenCode[\s\S]*\[不可用\]/);
  assert.equal(readFileSync(models, 'utf8'), modelFile('gpt-5.4', 'gemini-3.1-pro', 'opencode-go/glm-5.3', 'high'));
});
