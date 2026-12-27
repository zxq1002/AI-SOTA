// 真实 UID/bwrap/离线沙箱集成回归：在一次性 Ubuntu 24.04 容器中完整执行 test/discuss-isolation.sh。
// 主 CI Job 使用 GitHub 托管的 ubuntu-latest（具备 Docker），跨仓 Job 跳过避免重复执行。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const crossRepoJob = Boolean(process.env.DISCUSSION_GROUP_DIR);
const inCI = process.env.CI === 'true';
const force = process.env.RUN_ISOLATION_TEST === '1';
const shouldRun = force || (inCI && !crossRepoJob);
const probe = spawnSync('docker', ['info'], { encoding: 'utf8', timeout: 15000 });
const hasDocker = !probe.error && probe.status === 0;

test('真实双 UID/bwrap 隔离集成回归（一次性 Ubuntu 24.04 容器）', {
  skip: shouldRun ? false : '非 CI 主测试 Job（设置 RUN_ISOLATION_TEST=1 可强制执行）',
  timeout: 10 * 60 * 1000,
}, () => {
  assert.ok(hasDocker, 'CI 主测试 Job 必须具备 Docker 才能执行 test/discuss-isolation.sh');
  const install = [
    'apt-get update -qq',
    'DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 sudo git curl jq util-linux bubblewrap',
    'bash /repo/test/discuss-isolation.sh',
  ].join(' && ');
  const r = spawnSync('docker', [
    'run', '--rm', '--privileged', '--cgroupns=private',
    '-v', `${ROOT}:/repo:ro`, 'ubuntu:24.04', 'bash', '-c', install,
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 9 * 60 * 1000 });
  assert.equal(r.status, 0, r.error ? `${r.error}\n${r.stderr}` : `${r.stdout}\n${r.stderr}`);
});
