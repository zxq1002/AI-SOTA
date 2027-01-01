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
  build|pull)
    exit 0
    ;;
  image)
    if [[ "\${1:-}" == "inspect" ]]; then
      echo "linux/amd64 \${FAKE_INSPECT_HASH:-}"
      exit 0
    fi
    ;;
  history)
    if [[ "\${FAKE_HISTORY_MODE:-clean}" == "fail" ]]; then
      echo "docker history failed" >&2
      exit 1
    elif [[ "\${FAKE_HISTORY_MODE:-clean}" == "early_leak_large" ]]; then
      echo "sha256:badlayer  RUN echo ghp_fakeleak1234567890"
      python3 -c 'for i in range(4000): print(f"sha256:clean{i:04d}  RUN echo clean line {i} padding-padding-padding")'
      exit 0
    fi
    echo "sha256:cleanlayer  RUN npm ci"
    exit 0
    ;;
  inspect)
    echo "ghcr.io/zxq1002/ai-sota-test@sha256:\${FAKE_DIGEST_HEX:-$(printf 'a%.0s' {1..64})}"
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

  const xargsScript = `#!/usr/bin/env python3
import subprocess, sys
args = [a for a in sys.argv[1:] if a != "-r"]
data = sys.stdin.read().split()
if not data:
    sys.exit(0)
sys.exit(subprocess.call(args + data))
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
import hashlib, json, os, sys
from pathlib import Path

cmd = sys.argv[1]
if cmd == "compute":
    root = Path(sys.argv[sys.argv.index("--root") + 1])
    pkg = json.loads((root / "package.json").read_text())
    deps = pkg.get("dependencies", {})
    raw = json.dumps(deps, sort_keys=True).encode()
    print(hashlib.sha256(raw).hexdigest())
elif cmd == "validate-lock":
    if os.environ.get("FAKE_VALIDATE_LOCK_FAIL") == "1":
        print("simulated lock validation error", file=sys.stderr)
        sys.exit(3)
    lf = Path(sys.argv[sys.argv.index("--lock-file") + 1])
    data = {}
    for line in lf.read_text().splitlines():
        k, v = line.split("=", 1)
        data[k] = v
    print(json.dumps({"image_digest": data["IMAGE_DIGEST"], "deps_hash": data["DEPS_HASH"]}))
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
  assert.equal(wf.jobs['build-and-publish']['timeout-minutes'], 35);
  assert.deepEqual(wf.on.push.branches, ['main']);
  assert.deepEqual(
    [...wf.on.push.paths].sort(),
    ['.npmrc', 'package-lock.json', 'package.json', 'scripts/builder-test/Dockerfile', 'scripts/builder-test/fingerprint.py', 'scripts/vendor.mjs'],
  );
  assert.equal(wf.on.workflow_dispatch, undefined, '禁止保留 workflow_dispatch 绕过机制');
  assert.deepEqual(wf.permissions, {});
  assert.deepEqual(wf.jobs['build-and-publish'].permissions, { contents: 'read', packages: 'write' });
  assert.deepEqual(wf.jobs['open-lock-pr'].permissions, { contents: 'write', 'pull-requests': 'write', actions: 'write' });
  assert.equal(wf.concurrency['cancel-in-progress'], false);

  for (const m of raw.matchAll(/uses:\s*([^\s#]+)/g)) {
    assert.match(m[1], /@[0-9a-f]{40}$/, `Action ${m[1]} 必须固定 40 位 SHA`);
  }
  assert.equal(byName.get('检出精确触发提交')?.with?.ref, '${{ github.sha }}');
  assert.ok(!raw.includes('--build-arg'));

  const hygieneRun = byName.get('校验镜像平台、指纹标记与层清洁性').run;
  assert.match(hygieneRun, /--user 0/);
  assert.doesNotMatch(hygieneRun, /docker history[^\n]*\|/, 'docker history 禁止直接通过管道喂给 grep');

  const smokeRun = byName.get('无 Git 快照全量冒烟测试').run;
  assert.match(smokeRun, /timeout --kill-after=10/);
  assert.ok(smokeRun.includes('run_in_container test-all 1500 test-all'));
  assert.ok(smokeRun.includes('test "$elapsed" -le 1500'));
  assert.match(smokeRun, /docker rm -f "\$cname"/);
  assert.match(smokeRun, /--pids-limit=512/);
  assert.match(smokeRun, /--memory=512m/);
  assert.match(smokeRun, /--memory-swap=1024m/);
  assert.match(smokeRun, /--cpus=1\.5/);
  assert.match(smokeRun, /\/work:rw,exec,nosuid,nodev,size=192m/);
  assert.match(smokeRun, /\/tmp:rw,exec,nosuid,nodev,size=128m/);
  assert.ok(byName.has('复用远端已发布镜像并核验指纹'), '必须支持跳过构建时核验远端镜像并重产候选');
});

test('test-image.yml 动态步骤：未初始化跳过、版本跳过/候选恢复、历史失败与大输出命中、漂移与冒烟清理', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'ai-sota-wf-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const { byName } = loadWorkflowSteps();
  const planScript = byName.get('检查初始化状态与依赖指纹变化').run;
  const hygieneScript = byName.get('校验镜像平台、指纹标记与层清洁性').run;
  const smokeScript = byName.get('无 Git 快照全量冒烟测试').run;
  const freshScript = byName.get('推送前核对主干最新指纹').run;
  const pushScript = byName.get('推送测试镜像').run;
  const reuseScript = byName.get('复用远端已发布镜像并核验指纹').run;
  const candidateScript = byName.get('生成并校验锁文件候选').run;

  const { binDir, logFile } = createFakeBin(tmp);
  const { bareDir, workDir, gitEnv, commitFiles } = initGitRepo(tmp);
  const runnerTemp = join(tmp, 'runner_temp');
  mkdirSync(runnerTemp, { recursive: true });

  const runStep = (script, extraEnv = {}) => {
    const ghOutput = join(runnerTemp, `out-${Math.random().toString(36).slice(2)}.txt`);
    const ghSummary = join(runnerTemp, `sum-${Math.random().toString(36).slice(2)}.md`);
    writeFileSync(ghOutput, '');
    writeFileSync(ghSummary, '');
    const res = spawnSync('bash', ['-c', script], {
      cwd: workDir,
      env: {
        ...gitEnv,
        PATH: `${binDir}:${process.env.PATH}`,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: ghOutput,
        GITHUB_STEP_SUMMARY: ghSummary,
        GITHUB_REPOSITORY: 'zxq1002/AI-SOTA',
        GITHUB_ACTOR: 'github-actions[bot]',
        GITHUB_RUN_ID: '9901',
        GHCR_TOKEN: 'dummy-token',
        EVENT_NAME: 'push',
        ...extraEnv,
      },
      encoding: 'utf8',
    });
    return { res, outputs: parseOutputs(ghOutput), summary: readFileSync(ghSummary, 'utf8') };
  };

  // 1. 构建输入尚未齐备：跳过，零 docker 调用
  const shaUninit = commitFiles({ 'package.json': JSON.stringify({ version: '1.0.0', dependencies: { a: '1.0.0' } }) }, 'uninit');
  const uninit = runStep(planScript, { BEFORE: '0'.repeat(40), GITHUB_SHA: shaUninit });
  assert.equal(uninit.res.status, 0, uninit.res.stderr);
  assert.equal(uninit.outputs.should_build, 'false');
  assert.equal(uninit.outputs.emit_candidate, 'false');

  // 2. 首次完整输入进入 main：触发构建并生成候选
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
  assert.equal(first.outputs.reuse_remote, 'false');
  assert.equal(first.outputs.emit_candidate, 'true');
  const hashInit = first.outputs.deps_hash;
  assert.match(hashInit, /^[0-9a-f]{64}$/);

  // 3. P2 #1：历史扫描异常路径（docker history 失败、早期命中 + >128KB 输出、正常放行）
  const histFail = runStep(hygieneScript, {
    DEPS_HASH: hashInit,
    FAKE_INSPECT_HASH: hashInit,
    FAKE_HISTORY_MODE: 'fail',
  });
  assert.notEqual(histFail.res.status, 0, 'docker history 失败不得被忽略');

  const histLeak = runStep(hygieneScript, {
    DEPS_HASH: hashInit,
    FAKE_INSPECT_HASH: hashInit,
    FAKE_HISTORY_MODE: 'early_leak_large',
  });
  assert.notEqual(histLeak.res.status, 0, '早期命中凭据且后续超 128KB 输出时必须稳定拦截，不可被 SIGPIPE 掩盖');
  assert.match(histLeak.res.stderr, /镜像历史层发现疑似凭据痕迹/);

  const histClean = runStep(hygieneScript, {
    DEPS_HASH: hashInit,
    FAKE_INSPECT_HASH: hashInit,
    FAKE_HISTORY_MODE: 'clean',
  });
  assert.equal(histClean.res.status, 0, histClean.res.stderr);

  // 4. P2 #2：先因缺包触发补建并推送成功，但在候选交付阶段失败（主干锁仍缺失）；随后同前后提交重试，tag 已存在 -> 跳过构建但复用远端镜像并重产候选
  const shaVerMissingLock = commitFiles({
    'package.json': JSON.stringify({ version: '1.0.1', dependencies: { a: '1.0.0' } }),
  }, 'version bump without lock');
  const recoverPlan1 = runStep(planScript, { BEFORE: shaInit, GITHUB_SHA: shaVerMissingLock, FAKE_MANIFEST_RESULT: 'missing' });
  assert.equal(recoverPlan1.res.status, 0, recoverPlan1.res.stderr);
  assert.equal(recoverPlan1.outputs.should_build, 'true');
  assert.equal(recoverPlan1.outputs.emit_candidate, 'true');

  const pushOk = runStep(pushScript, {
    DEPS_HASH: hashInit,
    FAKE_DIGEST_HEX: 'b'.repeat(64),
  });
  assert.equal(pushOk.res.status, 0, pushOk.res.stderr);
  const candFail = runStep(candidateScript, {
    DIGEST: pushOk.outputs.digest,
    DEPS_HASH: hashInit,
    REUSE_REMOTE: 'false',
    GITHUB_SHA: shaVerMissingLock,
    FAKE_VALIDATE_LOCK_FAIL: '1',
  });
  assert.notEqual(candFail.res.status, 0, '候选校验失败应中止首轮交付');

  // 重试同一次运行（同一 BEFORE / GITHUB_SHA，此时远端 manifest 已存在，且主干尚无 .github/test-image.lock）
  writeFileSync(logFile, '');
  const recoverPlan2 = runStep(planScript, { BEFORE: shaInit, GITHUB_SHA: shaVerMissingLock, FAKE_MANIFEST_RESULT: 'exists' });
  assert.equal(recoverPlan2.res.status, 0, recoverPlan2.res.stderr);
  assert.equal(recoverPlan2.outputs.should_build, 'false', '镜像已推送时重试不得重复构建');
  assert.equal(recoverPlan2.outputs.reuse_remote, 'true');
  assert.equal(recoverPlan2.outputs.emit_candidate, 'true', '主干锁未覆盖时必须继续恢复产出锁候选');

  const reuseOk = runStep(reuseScript, {
    DEPS_HASH: recoverPlan2.outputs.deps_hash,
    FAKE_INSPECT_HASH: hashInit,
    FAKE_DIGEST_HEX: 'b'.repeat(64),
  });
  assert.equal(reuseOk.res.status, 0, reuseOk.res.stderr);
  assert.equal(reuseOk.outputs.digest, `ghcr.io/zxq1002/ai-sota-test@sha256:${'b'.repeat(64)}`);

  const candRecovered = runStep(candidateScript, {
    DIGEST: reuseOk.outputs.digest,
    DEPS_HASH: recoverPlan2.outputs.deps_hash,
    REUSE_REMOTE: recoverPlan2.outputs.reuse_remote,
    GITHUB_SHA: shaVerMissingLock,
  });
  assert.equal(candRecovered.res.status, 0, candRecovered.res.stderr);
  assert.match(candRecovered.summary, /复用远端已发布镜像重产候选/);
  const reuseLog = readFileSync(logFile, 'utf8');
  assert.doesNotMatch(reuseLog, /DOCKER:build/);
  assert.doesNotMatch(reuseLog, /DOCKER:push/);
  assert.match(reuseLog, /DOCKER:pull/);
  assert.equal(
    readFileSync(join(workDir, '.tri-agent-artifacts', 'test-image.lock.candidate'), 'utf8'),
    `IMAGE_DIGEST=ghcr.io/zxq1002/ai-sota-test@sha256:${'b'.repeat(64)}\nDEPS_HASH=${hashInit}\n`,
  );

  // 5. 当主干 .github/test-image.lock 已覆盖当前指纹且远端镜像存在时，纯版本变更才完全跳过
  const shaVerWithLock = commitFiles({
    'package.json': JSON.stringify({ version: '1.0.2', dependencies: { a: '1.0.0' } }),
    '.github/test-image.lock': `IMAGE_DIGEST=ghcr.io/zxq1002/ai-sota-test@sha256:${'b'.repeat(64)}\nDEPS_HASH=${hashInit}\n`,
  }, 'version bump with matching lock');
  const fullSkip = runStep(planScript, { BEFORE: shaVerMissingLock, GITHUB_SHA: shaVerWithLock, FAKE_MANIFEST_RESULT: 'exists' });
  assert.equal(fullSkip.res.status, 0, fullSkip.res.stderr);
  assert.equal(fullSkip.outputs.should_build, 'false');
  assert.equal(fullSkip.outputs.reuse_remote, 'false');
  assert.equal(fullSkip.outputs.emit_candidate, 'false');

  // 6. 冒烟失败必须返回非零且清理对应容器
  writeFileSync(logFile, '');
  const smokeFail = runStep(smokeScript, {
    GITHUB_SHA: shaVerWithLock,
    DEPS_HASH: hashInit,
    FAKE_SMOKE_FAIL_ON: 'test-all',
  });
  assert.notEqual(smokeFail.res.status, 0, '冒烟失败必须中止流程');
  const dockerLog = readFileSync(logFile, 'utf8');
  assert.match(dockerLog, /TIMEOUT:30/);
  assert.match(dockerLog, /TIMEOUT:180/);
  assert.match(dockerLog, /TIMEOUT:1500/);
  assert.match(dockerLog, /DOCKER:rm -f ai-sota-smoke-9901-test-all/);
  assert.doesNotMatch(dockerLog, /DOCKER:push/);

  // 7. 排队期间主干推进且依赖指纹变化：fresh 检查必须标为 stale=true 丢弃过期候选
  const shaDrifted = commitFiles({
    'package.json': JSON.stringify({ version: '1.0.3', dependencies: { a: '2.0.0' } }),
  }, 'dep drift');
  assert.notEqual(shaDrifted, shaVerWithLock);
  const freshDrift = runStep(freshScript, {
    GITHUB_SHA: shaVerWithLock,
    DEPS_HASH: hashInit,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${bareDir}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/zxq1002/AI-SOTA.git',
  });
  assert.equal(freshDrift.res.status, 0, freshDrift.res.stderr);
  assert.equal(freshDrift.outputs.stale, 'true');
});

test('换锁 Job 仅消费可信 main 成功上传的非过期候选', () => {
  const { wf } = loadWorkflowSteps();
  const build = wf.jobs['build-and-publish'];
  const job = wf.jobs['open-lock-pr'];
  assert.equal(job.needs, 'build-and-publish');
  assert.match(build.outputs.candidate_ready, /steps\.fresh\.outputs\.stale == 'false' && steps\.upload\.outcome == 'success'/);
  assert.match(job.if, /github\.repository == 'zxq1002\/AI-SOTA' && github\.event_name == 'push'/);
  assert.match(job.if, /github\.ref == 'refs\/heads\/main' && needs\.build-and-publish\.outputs\.candidate_ready == 'true'/);
  const [download, checkout] = job.steps;
  assert.match(download.uses, /^actions\/download-artifact@/);
  assert.deepEqual(download.with, { name: build.steps.find(s => s.id === 'upload').with.name, path: '${{ runner.temp }}/lock-candidate' });
  assert.match(checkout.uses, /^actions\/checkout@/);
  assert.equal(checkout.with.ref, 'main');
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|pr merge|--auto-merge|git checkout/);
});

test('换锁脚本按最新 main 单提交创建、幂等跳过和原地刷新 PR，检查绑定实际推送的 SHA', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'lock-pr-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { workDir, gitEnv, commitFiles } = initGitRepo(tmp);
  const git = (...args) => execFileSync('git', args, { cwd: workDir, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const lock = '.github/test-image.lock';
  const branch = 'chore/update-test-image-lock';
  const remoteHead = () => git('ls-remote', 'origin', 'refs/heads/' + branch).split('\t')[0];
  const fp = 'scripts/builder-test/fingerprint.py';
  const hash = () => execFileSync('python3', ['-I', fp, 'compute', '--root', '.'], { cwd: workDir, encoding: 'utf8' }).trim();
  const files = ['package.json', 'package-lock.json', 'scripts/vendor.mjs', 'scripts/builder-test/Dockerfile', fp];
  const source = commitFiles(Object.fromEntries(files.map(f => [f, readFileSync(join(ROOT, f), 'utf8')])), 'inputs');
  const digest = 'ghcr.io/zxq1002/ai-sota-test@sha256:' + 'a'.repeat(64);
  const content = h => 'IMAGE_DIGEST=' + digest + '\nDEPS_HASH=' + h + '\n';
  const base = commitFiles({ [lock]: content('0'.repeat(64)) }, 'old lock');
  const log = join(tmp, 'calls');
  mkdirSync(join(tmp, 'lock-candidate'));
  writeFileSync(join(tmp, 'gh'), `#!/usr/bin/env python3
import json, os, sys
with open(os.environ['GH_LOG'], 'a') as f:
    print(json.dumps(sys.argv[1:]), file=f)
from pathlib import Path
title = Path(os.environ['GH_LOG'] + '.title')
fail = os.environ['FAIL_STEP']
if sys.argv[1:3] == ['workflow', 'run'] and sys.argv[3] == fail:
    sys.exit(1)
if sys.argv[1:3] == ['api', '--method']:
    if fail == 'metadata' and any(a.startswith('body=') for a in sys.argv):
        sys.exit(1)
    title.write_text(next(a[6:] for a in sys.argv if a.startswith('title=')))
elif sys.argv[1:3] == ['pr', 'create']:
    title.write_text(sys.argv[sys.argv.index('--title') + 1])
    print('https://github.com/zxq1002/AI-SOTA/pull/45')
elif sys.argv[1] == 'api' and sys.argv[2].startswith('repos/'):
    print(title.read_text() if sys.argv[-1] == '.title' else os.environ['OPEN_PR'])
`);
  chmodSync(join(tmp, 'gh'), 0o755);
  const script = loadWorkflowSteps().wf.jobs['open-lock-pr'].steps.at(-1).run;
  function run(deps, pr = '', candidate = content(deps), fail = '') {
    writeFileSync(log, '');
    writeFileSync(join(tmp, 'lock-candidate/test-image.lock.candidate'), candidate);
    git('switch', '--detach', 'origin/main');
    const result = spawnSync('bash', ['-c', script], { cwd: workDir, encoding: 'utf8', env: {
      ...gitEnv, PATH: tmp + ':' + process.env.PATH, GH_LOG: log, OPEN_PR: pr, FAIL_STEP: fail,
      RUNNER_TEMP: tmp, DIGEST: digest, DEPS_HASH: deps, REUSED: String(Boolean(pr)),
      GITHUB_REPOSITORY: 'zxq1002/AI-SOTA', GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_SHA: source, GITHUB_RUN_ID: '123',
    } });
    git('switch', 'main');
    assert.equal(result.status, !fail && candidate === content(deps) ? 0 : 1, result.stdout + result.stderr);
    return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  }
  function verify(calls, parent, deps) {
    const head = remoteHead();
    assert.equal(git('rev-parse', head + '^'), parent);
    assert.equal(git('diff', '--name-only', parent, head), lock);
    assert.equal(git('show', head + ':' + lock), content(deps).trim());
    assert.deepEqual(calls.filter(c => c[0] === 'workflow'), ['ci.yml', 'tri-agent-gate.yml'].map(file =>
      ['workflow', 'run', file, '--ref', 'main', '-f', 'pr_number=45', '-f', 'head_sha=' + head]));
    return head;
  }
  const first = hash();
  assert.deepEqual(run(first, '', content(first).replace(digest, digest.replace(/a$/, 'b'))), []);
  const created = run(first, '', content(first), 'ci.yml');
  const head = verify(created, base, first);
  assert.equal(created[0][1], 'repos/zxq1002/AI-SOTA/pulls?state=open&base=main&head=zxq1002:' + branch);
  assert.deepEqual(created[1].slice(0, 6), ['pr', 'create', '--base', 'main', '--head', branch]);
  assert.deepEqual(created[1].slice(-2), ['--assignee', 'zxq1002']);
  for (const detail of [source, base, '/actions/runs/123', digest, first, '冒烟']) {
    assert.ok(created[1][created[1].indexOf('--body') + 1].includes(detail));
  }
  const retried = run(first, '45');
  assert.deepEqual(retried.filter(c => c[0] === 'workflow'), [created[2]]);
  const reads = [created[0], ['api', 'repos/zxq1002/AI-SOTA/pulls/45', '--jq', '.title']];
  assert.deepEqual(run(first, '45'), reads);
  assert.equal(remoteHead(), head);
  const latest = commitFiles({ 'scripts/vendor.mjs': '// updated' }, 'change deps');
  assert.deepEqual(run(first, '45'), []);
  assert.equal(remoteHead(), head);
  const next = hash();
  const failed = run(next, '45', content(next), 'metadata');
  assert.equal(failed.length, 2);
  const pushed = remoteHead();
  const updated = run(next, '45');
  const refreshed = verify(updated, latest, next);
  assert.deepEqual(updated[2].slice(0, 4), ['api', '--method', 'PATCH', 'repos/zxq1002/AI-SOTA/pulls/45']);
  assert.ok(updated[2].some(arg => arg.startsWith('title=') && arg.includes(next.slice(0, 12))));
  assert.ok(updated[2].some(arg => arg.startsWith('body=') && arg.includes(next) && arg.includes('复用')));
  assert.equal(refreshed, pushed);
  assert.deepEqual(run(next, '45'), reads);
  commitFiles({ [lock]: content(next) }, 'merge lock');
  assert.deepEqual(run(next), []);
  assert.equal(remoteHead(), refreshed);
});
