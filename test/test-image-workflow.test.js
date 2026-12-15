// 受控 test-image.yml 工作流步骤与边界回归测试（真实 git 仓库 + 受控 docker 替身）
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as parseYaml, CORE_SCHEMA } from 'js-yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_PATH = join(ROOT, '.github', 'workflows', 'test-image.yml');

function loadWorkflowSteps() {
  const raw = readFileSync(WORKFLOW_PATH, 'utf8');
  const wf = parseYaml(raw, { schema: CORE_SCHEMA });
  const steps = wf?.jobs?.['build-and-publish']?.steps || [];
  const byName = new Map(steps.map((s) => [s.name, s]));
  return { raw, wf, byName };
}

function createFakeBin(dir) {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const logFile = join(dir, 'docker.log');

  // 最小 timeout 替身（macOS 无 GNU timeout 时也能驱动真实工作流脚本，并保留 --kill-after=10 语义验证）
  const timeoutScript = `#!/usr/bin/env bash
set -e
while [[ "$1" == -* ]]; do
  if [[ "$1" == "--kill-after="* ]]; then shift; else shift; fi
done
deadline="$1"
shift
echo "TIMEOUT:$deadline" >> "${logFile}"
exec "$@"
`;
  const timeoutPath = join(binDir, 'timeout');
  writeFileSync(timeoutPath, timeoutScript, 'utf8');
  chmodSync(timeoutPath, 0o755);

  const dockerScript = `#!/usr/bin/env bash
set -euo pipefail
echo "DOCKER:$*" >> "${logFile}"
sub="\${1:-}"
shift || true
case "$sub" in
  login)
    cat >/dev/null || true
    exit 0
    ;;
  manifest)
    if [[ "\${1:-}" == "inspect" ]]; then
      if [[ "\${FAKE_MANIFEST_RESULT:-exists}" == "exists" ]]; then
        exit 0
      elif [[ "\${FAKE_MANIFEST_RESULT:-}" == "missing" ]]; then
        echo "manifest unknown: manifest unknown" >&2
        exit 1
      else
        echo "500 Internal Server Error" >&2
        exit 1
      fi
    fi
    ;;
  build)
    exit 0
    ;;
  image)
    if [[ "\${1:-}" == "inspect" ]]; then
      echo "linux/amd64 \${FAKE_INSPECT_HASH:-}"
      exit 0
    fi
    ;;
  history)
    echo "sha256:cleanlayer  RUN npm ci"
    exit 0
    ;;
  inspect)
    echo "ghcr.io/zxq1002/ai-sota-test@sha256:$(printf 'a%.0s' {1..64})"
    exit 0
    ;;
  run)
    if [[ "\${FAKE_SMOKE_FAIL_ON:-}" != "" ]]; then
      for arg in "$@"; do
        if [[ "$arg" == "\${FAKE_SMOKE_FAIL_ON}" ]]; then
          echo "simulated smoke failure on $arg" >&2
          exit 2
        fi
      done
    fi
    if [[ "$*" == *"test-file"* ]]; then
      echo "ℹ tests 3"
      echo "ℹ pass 3"
      echo "ℹ skipped 0"
    fi
    exit 0
    ;;
  rm|push)
    exit 0
    ;;
esac
exit 0
`;
  const dockerPath = join(binDir, 'docker');
  writeFileSync(dockerPath, dockerScript, 'utf8');
  chmodSync(dockerPath, 0o755);

  // macOS 可能缺少 xargs -r；提供轻量 GNU xargs -r 兼容包装
  const xargsScript = `#!/usr/bin/env python3
import os, subprocess, sys
args = [a for a in sys.argv[1:] if a != "-r"]
data = sys.stdin.read().split()
if not data:
    sys.exit(0)
rc = subprocess.call(args + data)
sys.exit(rc)
`;
  const xargsPath = join(binDir, 'xargs');
  writeFileSync(xargsPath, xargsScript, 'utf8');
  chmodSync(xargsPath, 0o755);

  return { binDir, logFile };
}

function initGitRepo(tmpDir) {
  const bareDir = join(tmpDir, 'origin.git');
  const workDir = join(tmpDir, 'work');
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  delete gitEnv.GIT_DIR;
  delete gitEnv.GIT_WORK_TREE;

  execFileSync('git', ['init', '--bare', '-b', 'main', bareDir], { env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['clone', bareDir, workDir], { env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['-C', workDir, 'config', 'user.name', 'Test'], { env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['-C', workDir, 'config', 'user.email', 'test@example.invalid'], { env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['-C', workDir, 'config', 'commit.gpgsign', 'false'], { env: gitEnv, stdio: 'ignore' });

  const commitFiles = (files, msg) => {
    for (const [rel, content] of Object.entries(files)) {
      const target = join(workDir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
    }
    execFileSync('git', ['-C', workDir, 'add', '-A'], { env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['-C', workDir, 'commit', '--no-verify', '-m', msg], { env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['-C', workDir, 'push', 'origin', 'main'], { env: gitEnv, stdio: 'ignore' });
    return execFileSync('git', ['-C', workDir, 'rev-parse', 'HEAD'], { env: gitEnv, encoding: 'utf8' }).trim();
  };

  return { bareDir, workDir, gitEnv, commitFiles };
}

const STUB_FINGERPRINT_PY = `#!/usr/bin/env python3
import hashlib, json, sys
from pathlib import Path

cmd = sys.argv[1]
if cmd == "compute":
    root = Path(sys.argv[sys.argv.index("--root") + 1])
    pkg = json.loads((root / "package.json").read_text())
    deps = pkg.get("dependencies", {})
    raw = json.dumps(deps, sort_keys=True).encode()
    print(hashlib.sha256(raw).hexdigest())
elif cmd == "validate-lock":
    sys.exit(0)
`;

function parseOutputs(filePath) {
  const out = {};
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return out;
}

test('test-image.yml 静态契约：仅 main push 触发、精确 SHA 检出、最小权限与超时回收', () => {
  const { raw, wf, byName } = loadWorkflowSteps();
  assert.deepEqual(wf.on.push.branches, ['main']);
  assert.deepEqual(
    [...wf.on.push.paths].sort(),
    ['.npmrc', 'package-lock.json', 'package.json', 'scripts/builder-test/Dockerfile', 'scripts/builder-test/fingerprint.py', 'scripts/vendor.mjs'],
  );
  assert.equal(wf.on.workflow_dispatch, undefined, '禁止保留 workflow_dispatch 绕过机制');
  assert.deepEqual(wf.permissions, { contents: 'read', packages: 'write' });
  assert.equal(wf.concurrency['cancel-in-progress'], false);

  for (const m of raw.matchAll(/uses:\s*([^\s#]+)/g)) {
    assert.match(m[1], /@[0-9a-f]{40}$/, `Action ${m[1]} 必须固定 40 位 SHA`);
  }
  assert.equal(byName.get('检出精确触发提交')?.with?.ref, '${{ github.sha }}');
  assert.ok(!raw.includes('--build-arg'));
  assert.match(byName.get('校验镜像平台、指纹标记与层清洁性').run, /--user 0/);
  assert.match(byName.get('无 Git 快照全量冒烟测试').run, /timeout --kill-after=10/);
  assert.match(byName.get('无 Git 快照全量冒烟测试').run, /docker rm -f "\$cname"/);
});

test('test-image.yml 动态步骤：覆盖未初始化跳过、版本跳过/缺包补建、主干漂移丢弃与冒烟失败清理', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'ai-sota-wf-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const { byName } = loadWorkflowSteps();
  const planScript = byName.get('检查初始化状态与依赖指纹变化').run;
  const smokeScript = byName.get('无 Git 快照全量冒烟测试').run;
  const freshScript = byName.get('推送前核对主干最新指纹').run;

  const { binDir, logFile } = createFakeBin(tmp);
  const { bareDir, workDir, gitEnv, commitFiles } = initGitRepo(tmp);
  const runnerTemp = join(tmp, 'runner_temp');
  mkdirSync(runnerTemp, { recursive: true });

  const runStep = (script, extraEnv = {}) => {
    const ghOutput = join(runnerTemp, `out-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(ghOutput, '');
    const res = spawnSync('bash', ['-c', script], {
      cwd: workDir,
      env: {
        ...gitEnv,
        PATH: `${binDir}:${process.env.PATH}`,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: ghOutput,
        GITHUB_REPOSITORY: 'zxq1002/AI-SOTA',
        GITHUB_ACTOR: 'github-actions[bot]',
        GITHUB_RUN_ID: '9901',
        GHCR_TOKEN: 'dummy-token',
        EVENT_NAME: 'push',
        ...extraEnv,
      },
      encoding: 'utf8',
    });
    return { res, outputs: parseOutputs(ghOutput) };
  };

  // 1. 构建输入尚未齐备：跳过，零 docker 调用
  const shaUninit = commitFiles({ 'package.json': JSON.stringify({ version: '1.0.0', dependencies: { a: '1.0.0' } }) }, 'uninit');
  const uninit = runStep(planScript, { BEFORE: '0'.repeat(40), GITHUB_SHA: shaUninit });
  assert.equal(uninit.res.status, 0, uninit.res.stderr);
  assert.equal(uninit.outputs.should_build, 'false');

  // 2. 首次完整输入进入 main：触发构建
  const shaInit = commitFiles({
    'package.json': JSON.stringify({ version: '1.0.0', dependencies: { a: '1.0.0' } }),
    'package-lock.json': '{}',
    'scripts/vendor.mjs': '// v',
    'scripts/builder-test/Dockerfile': 'FROM scratch\n',
    'scripts/builder-test/fingerprint.py': STUB_FINGERPRINT_PY,
  }, 'init inputs');
  const first = runStep(planScript, { BEFORE: shaUninit, GITHUB_SHA: shaInit });
  assert.equal(first.res.status, 0, first.res.stderr);
  assert.equal(first.outputs.should_build, 'true');
  assert.equal(first.outputs.source_sha, shaInit);
  const hashInit = first.outputs.deps_hash;
  assert.match(hashInit, /^[0-9a-f]{64}$/);

  // 3. 仅升项目版本 + 远端镜像已存在：跳过构建
  const shaVer = commitFiles({
    'package.json': JSON.stringify({ version: '1.0.1', dependencies: { a: '1.0.0' } }),
  }, 'version bump');
  const verSkip = runStep(planScript, { BEFORE: shaInit, GITHUB_SHA: shaVer, FAKE_MANIFEST_RESULT: 'exists' });
  assert.equal(verSkip.res.status, 0, verSkip.res.stderr);
  assert.equal(verSkip.outputs.should_build, 'false');

  // 4. 仅升项目版本但远端镜像缺失（前序排队构建被取消）：不得跳过
  const verMissing = runStep(planScript, { BEFORE: shaInit, GITHUB_SHA: shaVer, FAKE_MANIFEST_RESULT: 'missing' });
  assert.equal(verMissing.res.status, 0, verMissing.res.stderr);
  assert.equal(verMissing.outputs.should_build, 'true');

  // 5. 冒烟失败必须返回非零且清理对应容器，绝不静默成功
  writeFileSync(logFile, '');
  const smokeFail = runStep(smokeScript, {
    GITHUB_SHA: shaVer,
    DEPS_HASH: hashInit,
    FAKE_SMOKE_FAIL_ON: 'test-all',
  });
  assert.notEqual(smokeFail.res.status, 0, '冒烟失败必须中止流程');
  const dockerLog = readFileSync(logFile, 'utf8');
  assert.match(dockerLog, /TIMEOUT:30/);
  assert.match(dockerLog, /TIMEOUT:180/);
  assert.match(dockerLog, /TIMEOUT:600/);
  assert.match(dockerLog, /DOCKER:rm -f ai-sota-smoke-9901-test-all/);
  assert.doesNotMatch(dockerLog, /DOCKER:push/);

  // 6. 排队期间主干推进且依赖指纹变化：fresh 检查必须标为 stale=true 丢弃过期候选
  const shaDrifted = commitFiles({
    'package.json': JSON.stringify({ version: '1.0.2', dependencies: { a: '2.0.0' } }),
  }, 'dep drift');
  assert.notEqual(shaDrifted, shaVer);
  const freshDrift = runStep(freshScript, {
    GITHUB_SHA: shaVer,
    DEPS_HASH: hashInit,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${bareDir}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/zxq1002/AI-SOTA.git',
  });
  assert.equal(freshDrift.res.status, 0, freshDrift.res.stderr);
  assert.equal(freshDrift.outputs.stale, 'true');
});
