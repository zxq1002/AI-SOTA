import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';
import { createTopicStore } from '../src/services/topics.js';
import { deploymentRelease } from '../scripts/ci/deployment-release.mjs';
import { reportDeployFailure } from '../scripts/ci/deploy-failure.mjs';

const first = { owner: 'gha-101-1', sha: 'a'.repeat(40) };
const second = { owner: 'gha-101-2', sha: first.sha };
const filename = 'scripts/ci/deployment-release.mjs';
const source = readFileSync(filename, 'utf8');
const exec = promisify(execFile);

function fixture(t, { queued = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deployment-release-'));
  const db = openDb(join(dir, 'site.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const topics = createTopicStore(db, { audit: createStore(db).audit });
  if (queued) {
    db.run(`INSERT INTO topics (public_id,title,body,email,status,access_hash,created_at,updated_at)
      VALUES ('fixture','测试','test','a@example.com','queued','hash','2026-12-03','2026-12-03')`);
  }
  return { db, topics, dir };
}

function run(dir, action, run, generation, previousRevision = '') {
  return spawnSync(process.execPath, ['--input-type=module', '-', action, run.owner, run.sha, String(generation ?? 0), previousRevision],
    { input: source, env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
}

test('上一版基线只来自与切换前镜像一致的成功回执，并绑定本次运行', (t) => {
  const { db, dir } = fixture(t);
  const current = { ...second, sha: 'b'.repeat(40) };
  const third = { owner: 'gha-102-1', sha: 'c'.repeat(40) };
  assert.equal(run(dir, 'accepted-baseline', first).status, 1);
  let generation = Number(run(dir, 'acquire', first, 0, 'd'.repeat(40)).stdout);
  assert.equal(run(dir, 'release', first, generation).status, 0);
  assert.equal(run(dir, 'accepted-baseline', first).stdout.trim(), '');
  generation = Number(run(dir, 'acquire', current, 0, first.sha).stdout);
  assert.equal(run(dir, 'release', current, generation).status, 0);
  assert.equal(run(dir, 'accepted-baseline', current).stdout.trim(), first.sha);
  assert.equal(run(dir, 'accepted-baseline', first).status, 1);

  // 人工换过镜像或回滚后 SHA 与回执不一致，拒绝把更早记录解释为本次基线。
  generation = Number(run(dir, 'acquire', third, 0, first.sha).stdout);
  assert.equal(run(dir, 'release', third, generation).status, 0);
  assert.equal(run(dir, 'accepted-baseline', third).stdout.trim(), '');
  db.setMeta('deployment_release_receipt', '{');
  assert.equal(run(dir, 'acquire', first, 0, third.sha).status, 0);
});

test('先领取则原子维护拒绝，且不改维护代次、归属或议题状态', (t) => {
  const { db, dir, topics } = fixture(t, { queued: true });
  assert.equal(topics.claim().topic.status, 'discussing');
  const previous = topics.getMaintenanceGate();
  assert.match(run(dir, 'acquire', first).stderr, /正在讨论/);
  assert.deepEqual(topics.getMaintenanceGate(), previous);
  assert.equal(db.get('SELECT status FROM topics').status, 'discussing');
  assert.equal(db.get("SELECT count(*) AS count FROM audit WHERE action LIKE 'deployment.%'").count, 0);
});

test('先建立维护则领取暂停，异次运行及代次不匹配无法解除', (t) => {
  const { db, dir, topics } = fixture(t, { queued: true });
  const result = run(dir, 'acquire', first);
  assert.equal(result.status, 0, result.stderr);
  const generation = Number(result.stdout);
  assert.equal(topics.claim(), null);
  assert.equal(db.get('SELECT status FROM topics').status, 'queued');
  assert.match(run(dir, 'acquire', second).stderr, /已有维护/);
  assert.match(run(dir, 'release', second, generation).stderr, /归属或代次/);
  assert.match(run(dir, 'release', first, generation + 1).stderr, /归属或代次/);
  assert.equal(run(dir, 'accepted', first).status, 1);
  assert.equal(run(dir, 'release', first, generation).stdout.trim(), first.sha);
  assert.equal(run(dir, 'accepted', first).stdout.trim(), first.sha);
  assert.equal(run(dir, 'accepted', second).status, 1);
  assert.equal(topics.claim().topic.status, 'discussing');
});

test('有效维护、封闭验收和损坏状态均拒绝接管，人工接管有审计并使旧回执失效', (t) => {
  const { db, dir, topics } = fixture(t);
  topics.setMaintenanceGate({ mode: 'maintenance' }, 'admin');
  assert.match(run(dir, 'acquire', first).stderr, /已有维护/);
  topics.setMaintenanceGate({ mode: 'validation', validationRunId: 'validation-fixture',
    allowlist: [{ configDigest: 'b'.repeat(64), expiresAt: new Date(Date.now() + 60000).toISOString() }] }, 'admin');
  assert.match(run(dir, 'acquire', first).stderr, /封闭验收/);
  assert.equal(topics.getMaintenanceGate().validationRunId, 'validation-fixture');
  topics.setMaintenanceGate({ mode: 'normal' }, 'admin');
  const generation = Number(run(dir, 'acquire', first).stdout);
  const takeover = topics.setMaintenanceGate({ mode: 'maintenance' }, 'admin');
  assert.match(run(dir, 'release', first, generation).stderr, /归属或代次/);
  assert.deepEqual(topics.getMaintenanceGate(), takeover);
  const row = db.get("SELECT detail FROM audit WHERE action = 'settings.maintenance' ORDER BY id DESC LIMIT 1");
  assert.deepEqual(JSON.parse(row.detail).previousDeployment, first);
  topics.setMaintenanceGate({ mode: 'normal' }, 'admin');
  const next = Number(run(dir, 'acquire', second).stdout);
  assert.equal(run(dir, 'release', second, next).status, 0);
  topics.setMaintenanceGate({ mode: 'maintenance' }, 'admin');
  assert.match(run(dir, 'accepted', second).stderr, /验收记录/);
  db.setMeta('discussion_maintenance_gate', '{');
  assert.equal(run(dir, 'acquire', first).status, 1);
  assert.equal(db.getMeta('discussion_maintenance_gate'), '{');
});

test('备份数据库保留维护归属和议题，且备份冲突失败后保持维护', (t) => {
  const { dir, db, topics } = fixture(t, { queued: true });
  const generation = Number(run(dir, 'acquire', first).stdout);
  const result = run(dir, 'backup', first, generation);
  assert.equal(result.status, 0, result.stderr);
  const backup = new DatabaseSync(join(dir, 'backups', result.stdout.trim()), { readOnly: true });
  try {
    assert.equal(backup.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(backup.prepare('SELECT status FROM topics').get().status, 'queued');
    assert.equal(deploymentRelease(backup, 'check', { ...first, generation }), generation);
  } finally { backup.close(); }
  assert.equal(run(dir, 'backup', first, generation).status, 1);
  assert.equal(topics.getMaintenanceGate().deployment.owner, first.owner);
  assert.equal(db.getMeta('deployment_release_receipt'), null);
});

test('执行器验收拒绝旧心跳、未就绪、非锁定提交和版本不一致', (t) => {
  const { db } = fixture(t);
  const generation = deploymentRelease(db.raw, 'acquire', first);
  const since = Date.now() - 1000;
  const pinned = 'b'.repeat(40);
  const status = { at: new Date().toISOString(), state: 'idle', version: '1.13.2',
    discussion: { commit: pinned, pinned, verified: true } };
  const verify = (value) => {
    db.setMeta('worker_status', JSON.stringify(value));
    return deploymentRelease(db.raw, 'worker', { ...first, generation, since, pinned, workerVersion: '1.13.2' });
  };
  for (const change of [{ at: new Date(since).toISOString() }, { state: 'starting' }, { state: 'blocked' },
    { version: '1.13.1' }, { discussion: { ...status.discussion, commit: first.sha } },
    { discussion: { ...status.discussion, verified: false } }]) {
    assert.throws(() => verify({ ...status, ...change }), /心跳/);
  }
  assert.equal(verify(status), first.sha);
});

test('解除维护后 worker-live 按真实回执与心跳矩阵拒绝过期、未就绪、错版本及锁定提交不符', (t) => {
  const { db } = fixture(t);
  const generation = deploymentRelease(db.raw, 'acquire', first);
  assert.equal(deploymentRelease(db.raw, 'release', { ...first, generation }), first.sha);
  const pinned = 'b'.repeat(40);
  const now = Date.now();
  const status = { at: new Date(now).toISOString(), state: 'idle', version: '1.26.0',
    discussion: { commit: pinned, pinned, verified: true } };
  const verify = (value) => {
    db.setMeta('worker_status', JSON.stringify(value));
    return deploymentRelease(db.raw, 'worker-live', { ...first, workerVersion: '1.26.0', pinned });
  };
  for (const [name, change] of [
    ['expired', { at: new Date(now - 180000).toISOString() }],
    ['future', { at: new Date(now + 60000).toISOString() }],
    ['starting', { state: 'starting' }],
    ['blocked', { state: 'blocked' }],
    ['version', { version: '1.25.0' }],
    ['commit', { discussion: { ...status.discussion, commit: first.sha } }],
    ['pinned', { discussion: { ...status.discussion, pinned: first.sha } }],
    ['verified', { discussion: { ...status.discussion, verified: false } }],
  ]) {
    assert.throws(() => verify({ ...status, ...change }), /心跳/, name);
  }
  assert.equal(verify(status), first.sha);
  for (const state of ['running', 'waiting', 'checking']) {
    assert.equal(verify({ ...status, state }), first.sha, `worker-live 允许 ${state}`);
  }
});

test('两个独立进程并发领取和上锁，SQLite 只接受一方', async (t) => {
  const { db, dir } = fixture(t, { queued: true });
  const date = Date.now() + 350;
  const launch = (script) => exec(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, FIXTURE_DB: join(dir, 'site.db'), FIXTURE_START: String(date) },
  });
  const prefix = `import { openDb } from './src/db.js';
    const db = openDb(process.env.FIXTURE_DB);
    await new Promise((done) => setTimeout(done, Number(process.env.FIXTURE_START) - Date.now()));`;
  const [claim, acquire] = await Promise.all([
    launch(`import { createTopicStore } from './src/services/topics.js'; ${prefix}
      console.log(createTopicStore(db, { audit: () => {} }).claim() ? 'claimed' : 'paused'); db.close();`),
    launch(`import { deploymentRelease } from './${filename}'; ${prefix}
      try { deploymentRelease(db.raw, 'acquire', ${JSON.stringify(first)}); console.log('held'); }
      catch (error) { if (!error.message.includes('正在讨论')) throw error; console.log('busy'); } db.close();`),
  ]);
  assert.equal(Number(claim.stdout.trim() === 'claimed') + Number(acquire.stdout.trim() === 'held'), 1);
  const held = acquire.stdout.trim() === 'held';
  assert.equal(db.get('SELECT status FROM topics').status, held ? 'queued' : 'discussing');
  assert.equal(db.getMeta('discussion_maintenance_mode'), held ? 'maintenance' : 'normal');
});

test('启用讨论执行器时验收新心跳，部署不再运行终审自检', () => {
  const shell = `set -euo pipefail
    source deploy/release-guard.sh
    ROOT=$PWD
    DISCUSS_ENABLED=true
    DISCUSS_WORKER_USER=fixture-worker
    DISCUSS_DIR=/opt/fixture
    DISCUSS_PINNED=${'b'.repeat(40)}
    SUDO=sudo
    RELEASE_SHA=${first.sha}
    release_worker_after=1234567890123
    release_stage() { echo "stage:$1"; }
    verify_running_image() { :; }
    release_http_health() { :; }
    rsh() {
      case "$1" in
        *systemd-run*) echo "self-test:$1"; return 1 ;;
        *is-active*) return 0 ;;
      esac
    }
    release_db() { echo "db:$*" >&2; if [ "$1" = release ]; then echo "$RELEASE_SHA"; fi; }
    die() { echo "$*" >&2; exit 1; }
    verify_owned_release_health
    finish_owned_release`;
  const env = { ...process.env };
  delete env.GITHUB_OUTPUT;
  const result = spawnSync('bash', ['-c', shell], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  const workerVersion = readFileSync('discuss/worker.py', 'utf8').match(/^VERSION = "(\d+\.\d+\.\d+)"$/m)?.[1];
  assert.ok(workerVersion, '执行器源码应声明版本');
  assert.ok(result.stderr.split('\n').includes(`db:worker 1234567890123 ${workerVersion} ${'b'.repeat(40)}`));
  assert.doesNotMatch(result.stdout, /self-test:/, '部署链路不应调用 Codex 终审自检');
  assert.match(result.stderr, /db:release/);
});

test('release_http_health 使用 Node fetch 检查 /healthz 而不依赖 shell 展开 URL', async (t) => {
  let mode = 'ok';
  const server = createServer((req, res) => {
    if (req.url !== '/healthz') {
      res.writeHead(404).end();
      return;
    }
    if (mode === 'bad_body') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false }));
      return;
    }
    if (mode === 'unavailable') {
      res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const runHealth = async (targetUrl) => {
    try {
      await exec('bash', ['-c', 'set -euo pipefail\nsource deploy/release-guard.sh\nRELEASE_URL="$1"\nrelease_http_health', 'fixture', targetUrl], { encoding: 'utf8' });
      return 0;
    } catch (error) {
      return error.code ?? 1;
    }
  };

  assert.equal(await runHealth(`http://127.0.0.1:${port}`), 0);
  mode = 'bad_body';
  assert.notEqual(await runHealth(`http://127.0.0.1:${port}`), 0);
  mode = 'unavailable';
  assert.notEqual(await runHealth(`http://127.0.0.1:${port}`), 0);
});

test('deploy.sh 在 finish_discussion_release 前记录 worker 阶段，deploy-failure 仅回写打开的非 PR Issue', async () => {
  const deployScript = readFileSync('deploy/deploy.sh', 'utf8');
  const finishBlock = deployScript.slice(deployScript.indexOf('if [ -n "${RELEASE_OWNER:-}" ]; then\n    release_db check'));
  assert.match(finishBlock, /release_stage worker .*\n\s*finish_discussion_release/);

  const alerts = [];
  const comments = [];
  const warnings = [];
  const res = await reportDeployFailure({
    env: {
      GITHUB_REPOSITORY: 'zxq1002/AI-SOTA',
      GITHUB_TOKEN: 'tok',
      GITHUB_RUN_ID: '9001',
      GITHUB_RUN_ATTEMPT: '2',
      TARGET_SHA: first.sha,
      RELEASE_STAGE: 'worker',
      ISSUE_NUMBERS: '#159, 160, 161, 162',
      TRI_AGENT_PUSHPLUS_TOKEN: 'push-tok',
      TRI_AGENT_PUSHPLUS_CHANNEL: 'wechat',
    },
    createNotifier: () => ({
      async send(payload) {
        alerts.push(payload);
      },
    }),
    createApi: () => ({
      async getIssue(num) {
        if (num === 159) return { number: 159, state: 'open' };
        if (num === 160) return { number: 160, state: 'closed' };
        if (num === 161) return { number: 161, state: 'open', pull_request: {} };
        throw new Error('网络超时');
      },
      async commentIssue(num, body) {
        comments.push({ num, body });
      },
    }),
    log: () => {},
    warn: (msg) => warnings.push(msg),
    error: () => {},
  });

  assert.equal(res.title, '人工发布未完成：执行器验收');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].content, /gha-9001-2/);
  assert.deepEqual(res.commented, [159]);
  assert.equal(comments.length, 1);
  assert.equal(comments[0].num, 159);
  assert.equal(warnings.length, 1);
});

const SHA = 'a'.repeat(40);
const PINNED = 'b'.repeat(40);
const IMAGE_ID = `sha256:${'c'.repeat(64)}`;
const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

function guardPrelude(dir) {
  return `set -euo pipefail
ROOT=${shellQuote(process.cwd())}
DIR=${shellQuote(dir)}
step() { :; }
ok() { printf 'OK %s\\n' "$*"; }
warn() { printf 'WARN %s\\n' "$*" >&2; }
die() { printf 'DIE %s\\n' "$*" >&2; exit 1; }
source deploy/release-guard.sh
`;
}

function runGuard(t, script, { env = {}, timeout = 15000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'release-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync('bash', ['-c', guardPrelude(dir) + script], {
    cwd: process.cwd(), encoding: 'utf8', timeout,
    env: { ...process.env, RELEASE_READONLY_RETRY_DELAYS: '0 0 0', ...env },
  });
  return { ...result, dir };
}

async function runGuardAsync(t, script, { env = {}, timeout = 15000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'release-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try {
    const result = await exec('bash', ['-c', guardPrelude(dir) + script], {
      cwd: process.cwd(), encoding: 'utf8', timeout,
      env: { ...process.env, RELEASE_READONLY_RETRY_DELAYS: '0 0 0', ...env },
    });
    return { ...result, status: 0, dir };
  } catch (error) {
    return { stdout: error.stdout || '', stderr: error.stderr || '', status: error.code ?? 1, dir };
  }
}

function lineCount(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0;
}

function counterValue(file) {
  if (!existsSync(file)) return 0;
  const text = readFileSync(file, 'utf8').trim();
  return text ? Number(text.split('\n').at(-1)) : 0;
}

function waitForProcessExit(pid, timeout = 1000) {
  const deadline = Date.now() + timeout;
  const hasProc = existsSync('/proc/self');
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (hasProc) {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
        if (state === 'Z' || state === 'X') return true;
      } catch {
        return true;
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  return false;
}

test('发布验收只读 SSH 瞬时断连按上限重试：各类瞬时错误恢复通过，超限失败保持维护', (t) => {
  const patterns = [
    'kex_exchange_identification: read: Connection reset by peer',
    'Connection reset by peer',
    'Connection closed by 203.0.113.9 port 22',
    'Connection timed out during banner exchange',
    'write: Broken pipe',
  ];
  patterns.forEach((pattern, index) => {
    const failures = (index % 3) + 1;
    const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
DOCKER=docker
GITHUB_OUTPUT="$DIR/github-output"
calls="$DIR/calls"
rsh() {
  n=$(cat "$calls" 2>/dev/null || echo 0); n=$((n + 1)); printf '%s\\n' "$n" > "$calls"
  printf 'call:%s\\n' "$*" >> "$DIR/log"
  if [ "$n" -le ${failures} ]; then
    printf '%s\\n' ${shellQuote(pattern)} >&2
    return 255
  fi
  printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}
}
release_http_health() { return 0; }
verify_owned_release_health
`);
    assert.equal(result.status, 0, `${pattern} -> ${result.stderr}`);
    assert.equal(counterValue(join(result.dir, 'calls')), failures + 2, `${pattern} 首次与最终核验共用重试`);
    assert.match(result.stderr, /SSH 传输瞬时失败/);
    assert.equal(readFileSync(join(result.dir, 'github-output'), 'utf8').trim().split('\n').at(-1), 'stage=health');
  });

  const exhausted = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
DOCKER=docker
GITHUB_OUTPUT="$DIR/github-output"
calls="$DIR/calls"
rsh() {
  n=$(cat "$calls" 2>/dev/null || echo 0); n=$((n + 1)); printf '%s\\n' "$n" > "$calls"
  printf 'Connection reset by peer\\n' >&2
  return 255
}
release_http_health() { return 0; }
verify_owned_release_health
finish_owned_release
`);
  assert.notEqual(exhausted.status, 0);
  assert.equal(counterValue(join(exhausted.dir, 'calls')), 4, '首次 + 3 次重试后停止，不进入最终核验或解除维护');
  assert.match(exhausted.stderr, /SSH 传输瞬时失败（退出码 255），已尝试 4 次仍失败/);
  assert.match(exhausted.stderr, /首次镜像与容器健康核验 SSH 传输失败，保持维护/);
  assert.ok(!exhausted.stderr.includes('stage=release'));
});

test('发布验收对带 stdin 的 release_db 只读调用整体重试，且不额外插入 check 或重试写操作', (t) => {
  const scriptBytes = Buffer.byteLength(readFileSync('scripts/ci/deployment-release.mjs', 'utf8'), 'utf8');
  const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
RELEASE_GENERATION=2
DISCUSS_ENABLED=true
DISCUSS_PINNED=${shellQuote(PINNED)}
release_generation=2
release_worker_after=1234567890123
DOCKER=docker
GITHUB_OUTPUT="$DIR/github-output"
rsh() {
  printf '%s\\n' "$*" >> "$DIR/log"
  case "$*" in
    *"inspect --type container"*"ai-report-site"*)
      n=$(cat "$DIR/image_count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/image_count"
      if [ "$n" -eq 1 ]; then printf 'kex_exchange_identification: read: Connection reset by peer\\n' >&2; return 255; fi
      printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}
      return 0 ;;
    *"node --input-type=module -"*)
      bytes=$(wc -c | tr -d ' ')
      printf '%s\\n' "$bytes" >> "$DIR/stdin-bytes"
      case "$*" in
        *" 'check' "*)
          n=$(cat "$DIR/check_count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/check_count"
          if [ "$n" -eq 1 ]; then printf 'Connection reset by peer\\n' >&2; return 255; fi
          return 0 ;;
        *" 'worker' "*)
          n=$(cat "$DIR/worker_count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/worker_count"
          if [ "$n" -le 2 ]; then printf 'Connection closed by 203.0.113.10 port 22\\n' >&2; return 255; fi
          return 0 ;;
        *" 'release' "*)
          n=$(cat "$DIR/release_count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/release_count"
          printf '%s\\n' "$RELEASE_SHA"; return 0 ;;
        *" 'accepted-baseline' "*)
          n=$(cat "$DIR/baseline_count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/baseline_count"
          return 0 ;;
      esac
      return 0 ;;
    *"systemctl is-active"*)
      n=$(cat "$DIR/systemctl_count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/systemctl_count"
      if [ "$n" -eq 1 ]; then printf 'Connection timed out\\n' >&2; return 255; fi
      return 0 ;;
  esac
  return 0
}
release_http_health() { return 0; }
verify_owned_release_health
finish_owned_release
`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(counterValue(join(result.dir, 'check_count')), 2, 'check 首次断连后完整重试一次，不额外插入检查');
  assert.equal(counterValue(join(result.dir, 'systemctl_count')), 2);
  assert.equal(counterValue(join(result.dir, 'worker_count')), 3);
  assert.equal(counterValue(join(result.dir, 'image_count')), 3, '首次核验断连重试成功后最终核验再执行一次');
  assert.equal(counterValue(join(result.dir, 'release_count')), 1);
  assert.equal(counterValue(join(result.dir, 'baseline_count')), 1);
  const bytes = readFileSync(join(result.dir, 'stdin-bytes'), 'utf8').trim().split('\n').map(Number);
  assert.equal(bytes.length, 2 + 3 + 1 + 1);
  assert.ok(bytes.every((value) => value === scriptBytes), '每次 release_db 尝试都完整重读 stdin 脚本');
  assert.match(result.stderr, /SSH 传输瞬时失败/);
  assert.match(readFileSync(join(result.dir, 'github-output'), 'utf8'), new RegExp(`accepted_sha=${SHA}`));
});

test('永久 SSH 错误、未知 255 与镜像/容器业务不符零重试立即失败', (t) => {
  const permanent = [
    'Permission denied (publickey).',
    'Host key verification failed.',
    'REMOTE HOST IDENTIFICATION HAS CHANGED!',
    'Authentication failed.',
    'Too many authentication failures',
    'Unable to negotiate with 203.0.113.1 port 22: no matching key exchange method',
    'Bad configuration option: Foo',
    '',
    'some unknown ssh failure without whitelisted text',
  ];
  for (const message of permanent) {
    const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
DOCKER=docker
rsh() {
  printf '1\\n' > "$DIR/calls"
  printf '%s\\n' ${shellQuote(message)} >&2
  return 255
}
verify_running_image
`);
    assert.notEqual(result.status, 0, message);
    assert.equal(lineCount(join(result.dir, 'calls')), 1, `不应重试：${message}`);
    assert.doesNotMatch(result.stderr, /后重试|已尝试 4 次/, `不应出现瞬时重试日志：${message}`);
  }

  const business = [
    ['invalid_id', `sha256:${'d'.repeat(63)}`, SHA, 'healthy', /镜像 ID 格式无效/],
    ['wrong_revision', IMAGE_ID, 'd'.repeat(40), 'healthy', /运行镜像提交与本次发布不一致/],
    ['unhealthy', IMAGE_ID, SHA, 'unhealthy', /容器健康状态不符合发布要求/],
    ['extra_line', IMAGE_ID, SHA, 'healthy\nextra', /输出行数异常/],
    ['missing_line', IMAGE_ID, SHA, '', /输出行数异常/],
  ];
  for (const [name, image, revision, health, expected] of business) {
    const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
DOCKER=docker
rsh() {
  printf '1\\n' > "$DIR/calls"
  printf '%s\\n%s\\n%s\\n' ${shellQuote(image)} ${shellQuote(revision)} ${shellQuote(health)}
  return 0
}
verify_running_image
`);
    assert.notEqual(result.status, 0, name);
    assert.equal(lineCount(join(result.dir, 'calls')), 1, `${name} 业务判定失败不得重试`);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr, /SSH 传输瞬时失败/);
  }
});

test('verify_running_image 合并为单次 POSIX sh 远端命令，兼容 sudo -n docker 并拒绝空 DOCKER', (t) => {
  const fakeTools = `
mkdir -p "$DIR/bin"
cat > "$DIR/bin/docker" <<'DOCKER'
#!/bin/sh
if [ "\${FAKE_VIA_SUDO:-0}" != 1 ]; then
  echo "permission denied while trying to connect to the Docker daemon socket" >&2
  exit 1
fi
case "$*" in
  *"image inspect --format {{index .Config.Labels \\"org.opencontainers.image.revision\\"}}"*) printf '%s\\n' ${shellQuote(SHA)} ;;
  *"--format {{.State.Health.Status}} ai-report-site"*) printf 'healthy\\n' ;;
  *"--format {{.Image}} ai-report-site"*) printf '%s\\n' ${shellQuote(IMAGE_ID)} ;;
  *) exit 3 ;;
esac
DOCKER
cat > "$DIR/bin/sudo" <<'SUDO'
#!/bin/sh
if [ "$1" = "-n" ]; then shift; fi
FAKE_VIA_SUDO=1 exec "$@"
SUDO
chmod +x "$DIR/bin/docker" "$DIR/bin/sudo"
export PATH="$DIR/bin:$PATH"
rsh() {
  echo 1 >> "$DIR/handshakes"
  printf '%s\\n' "$*" >> "$DIR/calls"
  sh -c "$1"
}
`;
  const direct = runGuard(t, `${fakeTools}
RELEASE_SHA=${shellQuote(SHA)}
SUDO="sudo -n"
DOCKER="sudo -n docker"
verify_running_image
`);
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(lineCount(join(direct.dir, 'handshakes')), 1, '镜像核验仅一次 SSH 握手');
  const log = readFileSync(join(direct.dir, 'calls'), 'utf8');
  assert.match(log, /sudo -n docker inspect/);
  assert.match(log, /sudo -n docker image inspect/);

  const owned = runGuard(t, `${fakeTools}
RELEASE_SHA=${shellQuote(SHA)}
SUDO="sudo -n"
DOCKER="sudo -n docker"
release_http_health() { return 0; }
verify_owned_release_health
`);
  assert.equal(owned.status, 0, owned.stderr);
  assert.equal(lineCount(join(owned.dir, 'handshakes')), 2, '首次与最终镜像核验各一次握手');

  const accepted = runGuard(t, `${fakeTools}
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DISCUSS_ENABLED=false
detect_remote() { SUDO="sudo -n"; DOCKER="sudo -n docker"; }
release_http_health() { return 0; }
release_db() { printf '%s\\n' "$RELEASE_SHA"; }
verify_accepted_release
`);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(lineCount(join(accepted.dir, 'handshakes')), 1, 'verify-release 事后镜像核验仅一次握手');

  const emptyOwned = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
DOCKER=""
rsh() { printf 'unexpected\\n' >> "$DIR/calls"; return 0; }
verify_owned_release_health
`);
  assert.notEqual(emptyOwned.status, 0);
  assert.equal(lineCount(join(emptyOwned.dir, 'calls')), 0);
  assert.match(emptyOwned.stderr, /无法确认远端 Docker 调用方式/);

  const emptyAccepted = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DISCUSS_ENABLED=false
detect_remote() { SUDO=""; DOCKER=""; }
rsh() { printf 'unexpected\\n' >> "$DIR/calls"; return 0; }
verify_accepted_release
`);
  assert.notEqual(emptyAccepted.status, 0);
  assert.equal(lineCount(join(emptyAccepted.dir, 'calls')), 0);
  assert.match(emptyAccepted.stderr, /远端 Docker 不可用/);
});

function acceptedGuardScript(scenario) {
  return `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DISCUSS_ENABLED=true
DISCUSS_PINNED=${shellQuote(PINNED)}
DOCKER=docker
SCENARIO=${shellQuote(scenario)}
: > "$DIR/log"
detect_remote() { SUDO=""; DOCKER="docker"; }
release_http_health() { if [ "$SCENARIO" = http_fail ]; then return 1; fi; return 0; }
rsh() {
  printf '%s\\n' "$*" >> "$DIR/log"
  case "$*" in
    *"node --input-type=module -"*)
      cat >/dev/null
      case "$*" in
        *" 'accepted' "*)
          n=$(cat "$DIR/accepted" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/accepted"
          case "$SCENARIO" in
            retry)
              if [ "$n" -eq 1 ]; then printf 'Connection reset by peer\\n' >&2; return 255; fi ;;
            accepted_fail)
              printf '发布维护检查失败：本次部署的验收记录已失效或缺失\\n' >&2; return 1 ;;
          esac
          printf '%s\\n' "$RELEASE_SHA"; return 0 ;;
        *" 'worker-live' "*)
          n=$(cat "$DIR/live" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/live"
          case "$SCENARIO" in
            retry)
              if [ "$n" -eq 1 ]; then printf 'kex_exchange_identification: read: Connection reset by peer\\n' >&2; return 255; fi ;;
            live_fail)
              printf '发布维护检查失败：尚无本次发布后的就绪心跳，或执行器版本与讨论组锁定提交不一致\\n' >&2; return 1 ;;
            live_hang_retry)
              if [ "$n" -eq 1 ]; then printf 'Broken pipe\\n' >&2; return 255; fi
              sleep 30 & echo $! > "$DIR/child.pid"; wait; return 1 ;;
            live_hang_first)
              sleep 30 & echo $! > "$DIR/child.pid"; wait; return 1 ;;
          esac
          return 0 ;;
      esac
      return 0 ;;
    *"inspect --type container"*"ai-report-site"*)
      n=$(cat "$DIR/image" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/image"
      case "$SCENARIO" in
        retry)
          if [ "$n" -eq 1 ]; then printf 'Connection timed out\\n' >&2; return 255; fi ;;
        image_fail)
          printf '%s\\n%s\\nunhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}; return 0 ;;
        image_hang_first)
          sleep 30 & echo $! > "$DIR/child.pid"; wait; return 1 ;;
        image_hang_retry)
          if [ "$n" -eq 1 ]; then printf 'Connection reset by peer\\n' >&2; return 255; fi
          sleep 30 & echo $! > "$DIR/child.pid"; wait; return 1 ;;
      esac
      printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}; return 0 ;;
    *"is-active"*)
      n=$(cat "$DIR/systemctl" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/systemctl"
      case "$SCENARIO" in
        retry)
          if [ "$n" -eq 1 ]; then printf 'Connection closed by 203.0.113.8 port 22\\n' >&2; return 255; fi ;;
        system_fail)
          return 1 ;;
      esac
      return 0 ;;
  esac
  return 0
}
verify_accepted_release
`;
}

test('verify_accepted_release 只读调用遇瞬时断连重试恢复，并保持 stdout 无重试日志污染', (t) => {
  const result = runGuard(t, acceptedGuardScript('retry'));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', '重试提示只写 stderr，不污染捕获输出');
  assert.equal(counterValue(join(result.dir, 'image')), 2, '镜像首次断连后完整重试');
  assert.equal(counterValue(join(result.dir, 'accepted')), 2);
  assert.equal(counterValue(join(result.dir, 'systemctl')), 2);
  assert.equal(counterValue(join(result.dir, 'live')), 2);
  assert.match(result.stderr, /SSH 传输瞬时失败/);
});

test('verify_accepted_release 业务/健康失败零重试立即失败且错误分类可区分', (t) => {
  const cases = [
    ['image_fail', /容器健康状态不符合发布要求/, /verify-release 整体时间预算耗尽/, 0],
    ['http_fail', /独立站点健康检查失败（\/healthz 非 200 或 ok 不为 true）/, /SSH 传输瞬时失败|时间预算耗尽/, 0],
    ['accepted_fail', /本次验收记录无法确认/, /SSH 传输瞬时失败|时间预算耗尽/, 1],
    ['system_fail', /讨论执行器服务未处于活跃状态/, /SSH 传输瞬时失败|时间预算耗尽/, 1],
    ['live_fail', /讨论执行器实时心跳、版本或锁定提交不符合验收要求/, /SSH 传输瞬时失败|时间预算耗尽/, 1],
  ];
  for (const [scenario, expected, notExpected, acceptedCalls] of cases) {
    const result = runGuard(t, acceptedGuardScript(scenario));
    assert.notEqual(result.status, 0, scenario);
    assert.match(result.stderr, expected, scenario);
    assert.doesNotMatch(result.stderr, notExpected, `${scenario} 不应被误判为传输/预算失败`);
    assert.equal(counterValue(join(result.dir, 'accepted')), acceptedCalls, `${scenario} accepted 不应重试`);
    if (scenario === 'live_fail') {
      assert.equal(counterValue(join(result.dir, 'live')), 1, 'worker-live 业务失败不重试');
    }
    if (scenario === 'system_fail') {
      assert.equal(counterValue(join(result.dir, 'systemctl')), 1, 'systemctl 业务失败不重试');
    }
    if (scenario === 'http_fail') {
      assert.equal(counterValue(join(result.dir, 'accepted')), 0, '健康失败后不再进行验收记录核验');
    }
  }
});

test('/healthz 非 200 或 ok=false 在 verify_accepted_release 中立即失败，不误判为传输错误', async (t) => {
  let mode = 'unavailable';
  const server = createServer((req, res) => {
    if (req.url !== '/healthz') {
      res.writeHead(404).end();
      return;
    }
    if (mode === 'bad_body') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const port = server.address().port;
  for (const nextMode of ['unavailable', 'bad_body']) {
    mode = nextMode;
    const result = await runGuardAsync(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DISCUSS_ENABLED=false
RELEASE_URL="http://127.0.0.1:${port}"
DOCKER=docker
detect_remote() { SUDO=""; DOCKER="docker"; }
verify_running_image() { return 0; }
verify_accepted_release
`);
    assert.equal(result.status, 1, `${nextMode}: ${result.stderr}`);
    assert.match(result.stderr, /独立站点健康检查失败（\/healthz 非 200 或 ok 不为 true）/);
    assert.doesNotMatch(result.stderr, /SSH 传输|时间预算耗尽/);
  }
});

test('verify_owned_release_health 执行器保护层：check/systemctl/worker 的 SSH 失败立即中止不空等', (t) => {
  for (const failure of ['check', 'systemctl', 'worker']) {
    const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DISCUSS_ENABLED=true
DISCUSS_PINNED=${shellQuote(PINNED)}
release_generation=2
release_worker_after=1234567890123
DOCKER=docker
sleep() { if [ "$1" != "0" ]; then printf 'sleep:%s\\n' "$*" >> "$DIR/sleeps"; fi; }
rsh() {
  case "$*" in
    *"inspect --type container"*"ai-report-site"*) printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}; return 0 ;;
    *" 'check' "*)
      if [ "$failure_mode" = check ]; then printf 'kex_exchange_identification: read: Connection reset by peer\\n' >&2; return 255; fi
      return 0 ;;
    *"is-active"*)
      echo 1 >> "$DIR/systemctl"
      if [ "$failure_mode" = systemctl ]; then printf 'Connection reset by peer\\n' >&2; return 255; fi
      return 0 ;;
    *" 'worker' "*)
      echo 1 >> "$DIR/worker"
      if [ "$failure_mode" = worker ]; then printf 'Connection closed by 203.0.113.2 port 22\\n' >&2; return 255; fi
      return 0 ;;
  esac
  return 0
}
failure_mode=${failure}
release_http_health() { return 0; }
verify_owned_release_health
`);
    assert.notEqual(result.status, 0, failure);
    assert.match(result.stderr, /SSH 传输瞬时失败（退出码 255），已尝试 4 次仍失败/);
    assert.match(result.stderr, /SSH 传输失败，保持维护/);
    assert.doesNotMatch(result.stderr, /维护归属已变化|维护控制状态异常/);
    assert.ok(!existsSync(join(result.dir, 'sleeps')), 'SSH 传输失败不应进入 5 秒心跳等待循环');
    if (failure === 'check') {
      assert.ok(!existsSync(join(result.dir, 'systemctl')), '维护归属检查传输失败即停止');
    }
    if (failure === 'systemctl') {
      assert.ok(!existsSync(join(result.dir, 'worker')), '服务状态传输失败即停止，不空等 18 轮');
    }
    if (failure === 'worker') {
      assert.equal(lineCount(join(result.dir, 'worker')), 4, 'worker 只读调用共 4 次尝试');
    }
  }
});

test('verify_owned_release_health 执行器循环遵循控制状态/业务失败分层', (t) => {
  // 维护控制状态异常：0 次 SSH 重试，立即中止。
  const control = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
release_generation=2
DISCUSS_ENABLED=true
DISCUSS_PINNED=${shellQuote(PINNED)}
release_worker_after=1234567890123
DOCKER=docker
sleep() { :; }
release_http_health() { return 0; }
rsh() {
  case "$*" in
    *"inspect --type container"*"ai-report-site"*) printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}; return 0 ;;
    *" 'check' "*) return 0 ;;
    *"is-active"*) return 0 ;;
    *" 'worker' "*)
      echo 1 >> "$DIR/worker"
      printf '发布维护检查失败：维护归属或代次已变化，保留当前维护状态\\n' >&2
      return 1 ;;
  esac
  return 0
}
verify_owned_release_health
`);
  assert.notEqual(control.status, 0);
  assert.equal(lineCount(join(control.dir, 'worker')), 1, '控制状态异常 0 次重试且不进入下一轮');
  assert.match(control.stderr, /维护控制状态异常/);
  assert.doesNotMatch(control.stderr, /SSH 传输瞬时失败/);

  // 冷启动 starting -> idle 收敛：首轮业务退出码 1 后下一轮通过。
  const recovering = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
release_generation=2
DISCUSS_ENABLED=true
DISCUSS_PINNED=${shellQuote(PINNED)}
release_worker_after=1234567890123
DOCKER=docker
sleep() { printf 'sleep:%s\\n' "$*" >> "$DIR/sleeps"; }
release_http_health() { return 0; }
rsh() {
  case "$*" in
    *"inspect --type container"*"ai-report-site"*) printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}; return 0 ;;
    *" 'check' "*) return 0 ;;
    *"is-active"*) return 0 ;;
    *" 'worker' "*)
      n=$(cat "$DIR/worker" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/worker"
      if [ "$n" -eq 1 ]; then printf '发布维护检查失败：尚无本次发布后的就绪心跳，或执行器版本与讨论组锁定提交不一致\\n' >&2; return 1; fi
      return 0 ;;
  esac
  return 0
}
verify_owned_release_health
`);
  assert.equal(recovering.status, 0, recovering.stderr);
  assert.equal(counterValue(join(recovering.dir, 'worker')), 2);
  assert.equal(readFileSync(join(recovering.dir, 'sleeps'), 'utf8').trim(), 'sleep:5');

  // 持续版本/锁定提交不匹配：0 次 SSH 重试，耗尽 18 轮窗口后 Fail-Closed 保持维护。
  const sustained = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
release_generation=2
DISCUSS_ENABLED=true
DISCUSS_PINNED=${shellQuote(PINNED)}
release_worker_after=1234567890123
DOCKER=docker
sleep() { :; }
release_http_health() { return 0; }
rsh() {
  case "$*" in
    *"inspect --type container"*"ai-report-site"*) printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}; return 0 ;;
    *" 'check' "*) return 0 ;;
    *"is-active"*) return 0 ;;
    *" 'worker' "*)
      echo 1 >> "$DIR/worker"
      printf '发布维护检查失败：尚无本次发布后的就绪心跳，或执行器版本与讨论组锁定提交不一致\\n' >&2
      return 1 ;;
  esac
  return 0
}
verify_owned_release_health
finish_owned_release
`);
  assert.notEqual(sustained.status, 0);
  assert.equal(lineCount(join(sustained.dir, 'worker')), 18, '统一退出码 1 不触发 SSH 重试，仅按既有 18 轮窗口观测');
  assert.match(sustained.stderr, /执行器心跳未通过验收，保持维护/);
  assert.match(sustained.stderr, /末次原因：.*尚无本次发布后的就绪心跳/);
  assert.ok(!sustained.stderr.includes('stage=release'));
  assert.doesNotMatch(sustained.stderr, /SSH 传输瞬时失败/);
});

test('verify_owned_release_health 维护归属检查业务失败立即中止且不执行后续调用或解除维护', (t) => {
  const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
release_generation=2
DISCUSS_ENABLED=true
DISCUSS_PINNED=${shellQuote(PINNED)}
release_worker_after=1234567890123
DOCKER=docker
sleep() { :; }
release_http_health() { return 0; }
rsh() {
  case "$*" in
    *"inspect --type container"*"ai-report-site"*) printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}; return 0 ;;
    *" 'check' "*)
      echo 1 >> "$DIR/check"
      printf '发布维护检查失败：维护归属或代次已变化，保留当前维护状态\\n' >&2
      return 1 ;;
    *"is-active"*) echo 1 >> "$DIR/systemctl"; return 0 ;;
    *" 'worker' "*) echo 1 >> "$DIR/worker"; return 0 ;;
    *" 'release' "*) echo 1 >> "$DIR/release"; printf '%s\\n' "$RELEASE_SHA"; return 0 ;;
  esac
  return 0
}
verify_owned_release_health
finish_owned_release
`);
  assert.notEqual(result.status, 0);
  assert.equal(lineCount(join(result.dir, 'check')), 1, '业务失败不触发 SSH 重试');
  assert.ok(!existsSync(join(result.dir, 'systemctl')), '维护归属失败即停止，不检查执行器服务');
  assert.ok(!existsSync(join(result.dir, 'worker')), '维护归属失败即停止，不检查执行器心跳');
  assert.ok(!existsSync(join(result.dir, 'release')), '不得解除维护');
  assert.match(result.stderr, /执行器验收期间维护归属已变化/);
  assert.doesNotMatch(result.stderr, /SSH 传输瞬时失败/);
});

test('verify_owned_release_health 执行器心跳验收对非 1 远端异常退出码立即分类失败且不重试', (t) => {
  for (const code of [2, 126, 127, 137]) {
    const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
release_generation=2
DISCUSS_ENABLED=true
DISCUSS_PINNED=${shellQuote(PINNED)}
release_worker_after=1234567890123
DOCKER=docker
sleep() { printf 'sleep:%s\\n' "$*" >> "$DIR/sleeps"; }
release_http_health() { return 0; }
rsh() {
  case "$*" in
    *"inspect --type container"*"ai-report-site"*) printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}; return 0 ;;
    *" 'check' "*) return 0 ;;
    *"is-active"*) return 0 ;;
    *" 'worker' "*)
      echo 1 >> "$DIR/worker"
      printf '远端 docker exec 无法执行或进程被终止\\n' >&2
      return ${code} ;;
    *" 'release' "*) echo 1 >> "$DIR/release"; printf '%s\\n' "$RELEASE_SHA"; return 0 ;;
  esac
  return 0
}
verify_owned_release_health
finish_owned_release
`);
    assert.notEqual(result.status, 0, String(code));
    assert.equal(lineCount(join(result.dir, 'worker')), 1, `退出码 ${code} 只调用一次且不重试`);
    assert.ok(!existsSync(join(result.dir, 'sleeps')), `退出码 ${code} 不进入 18 轮等待`);
    assert.ok(!existsSync(join(result.dir, 'release')), `退出码 ${code} 不得解除维护`);
    assert.match(result.stderr, new RegExp(`执行器心跳验收远端执行异常（退出码 ${code}），保持维护`));
    assert.doesNotMatch(result.stderr, /SSH 传输瞬时失败|执行器心跳未通过验收/);
  }
});

const deploySource = readFileSync('deploy/deploy.sh', 'utf8');
function detectRemoteFunction() {
  const start = deploySource.indexOf('detect_remote() {');
  const end = deploySource.indexOf('\n}\n', start) + 3;
  assert.ok(start >= 0 && end > start, 'deploy.sh 应包含 detect_remote');
  return deploySource.slice(start, end);
}

test('finish_owned_release、detect_remote 与写操作命令注入 SSH 瞬时失败均不自动重试', (t) => {
  const releaseFail = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DOCKER=docker
GITHUB_OUTPUT="$DIR/github-output"
rsh() {
  echo 1 >> "$DIR/rsh"
  printf '%s\\n' "$*" >> "$DIR/log"
  printf 'kex_exchange_identification: read: Connection reset by peer\\n' >&2
  return 255
}
finish_owned_release
`);
  assert.notEqual(releaseFail.status, 0);
  assert.equal(lineCount(join(releaseFail.dir, 'rsh')), 1, 'release_db release 是写操作，不得重试');
  assert.match(readFileSync(join(releaseFail.dir, 'log'), 'utf8'), / 'release' /);
  assert.match(releaseFail.stderr, /未能确认本次维护已解除/);
  assert.doesNotMatch(releaseFail.stderr, /SSH 传输瞬时失败（退出码 255），已尝试/);

  const baselineFallback = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DOCKER=docker
GITHUB_OUTPUT="$DIR/github-output"
rsh() {
  printf '%s\\n' "$*" >> "$DIR/log"
  case "$*" in
    *" 'release' "*) echo 1 >> "$DIR/release"; printf '%s\\n' "$RELEASE_SHA"; return 0 ;;
    *" 'accepted-baseline' "*) echo 1 >> "$DIR/baseline"; printf 'Connection reset by peer\\n' >&2; return 255 ;;
  esac
  return 0
}
finish_owned_release
`);
  assert.equal(baselineFallback.status, 0, baselineFallback.stderr);
  assert.equal(lineCount(join(baselineFallback.dir, 'release')), 1);
  assert.equal(lineCount(join(baselineFallback.dir, 'baseline')), 1, 'accepted-baseline 失败降级，不重试');
  assert.match(baselineFallback.stderr, /无法核对上次验收提交/);
  const output = readFileSync(join(baselineFallback.dir, 'github-output'), 'utf8');
  assert.match(output, new RegExp(`accepted_sha=${SHA}`));
  assert.match(output, /previous_accepted_sha=\n/);

  const detectFail = runGuard(t, `
DEPLOY_HOST=test.invalid
${detectRemoteFunction()}
rsh() {
  echo 1 >> "$DIR/rsh"
  printf 'Connection reset by peer\\n' >&2
  return 255
}
detect_remote
`);
  assert.notEqual(detectFail.status, 0);
  assert.equal(lineCount(join(detectFail.dir, 'rsh')), 1, 'detect_remote 必须保持 0 次重试');
  assert.match(detectFail.stderr, /无法通过 SSH 连接/);
  assert.doesNotMatch(detectFail.stderr, /SSH 传输瞬时失败（退出码 255），已尝试/);

  const acquireFail = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DOCKER=docker
rsh() {
  echo 1 >> "$DIR/rsh"
  cat >/dev/null
  printf 'Connection reset by peer\\n' >&2
  return 255
}
begin_owned_release
`);
  assert.notEqual(acquireFail.status, 0);
  assert.equal(lineCount(join(acquireFail.dir, 'rsh')), 1, 'release_db acquire 是写操作，不得重试');
  assert.match(acquireFail.stderr, /无法建立发布维护/);

  const backupFail = runGuard(t, `
DEPLOY_DIR=/opt/ai-report-site
DISCUSS_DIR=/data/discussion
RELEASE_OWNER=gha-1-1
SUDO=""
rsh() {
  echo 1 >> "$DIR/rsh"
  cat >/dev/null
  printf 'Connection reset by peer\\n' >&2
  return 255
}
backup_release_components
`);
  assert.notEqual(backupFail.status, 0);
  assert.equal(lineCount(join(backupFail.dir, 'rsh')), 1, '组件备份写操作不得重试');
});

test('verify_accepted_release 整体时间预算：重试前预留不足即停止且不再退避', (t) => {
  const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DISCUSS_ENABLED=false
DOCKER=docker
detect_remote() { SUDO=""; DOCKER="docker"; }
release_http_health() { return 0; }
rsh() {
  echo 1 >> "$DIR/rsh"
  printf 'kex_exchange_identification: read: Connection reset by peer\\n' >&2
  return 255
}
verify_accepted_release
`, { env: { RELEASE_ACCEPT_BUDGET_MS: '2000', RELEASE_ACCEPT_CONNECT_RESERVE_MS: '5000' } });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(lineCount(join(result.dir, 'rsh')), 1, '累计预算不足时不再发起重试连接');
  assert.match(result.stderr, /SSH 瞬时传输失败且 verify-release 时间预算不足，停止重试/);
  assert.match(result.stderr, /verify-release 整体时间预算不足：镜像与容器健康核验的 SSH 瞬时传输失败重试已停止/);
});

test('verify_accepted_release 整体时间预算：detect_remote 第 5 次探测阻塞跨越截止时间被终止且不重试', async (t) => {
  const result = await runGuardAsync(t, `
DEPLOY_HOST=test.invalid
${detectRemoteFunction()}
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
RELEASE_READONLY_RETRY_DELAYS="0 0 0"
rsh() {
  n=$(cat "$DIR/rsh" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/rsh"
  case "$*" in
    "true") return 0 ;;
    "id -u") printf '1000\\n'; return 0 ;;
    "sudo -n true") return 0 ;;
    "docker info") return 1 ;;
    "sudo -n docker info")
      sleep 30 & echo $! > "$DIR/child.pid"; wait; return 1 ;;
  esac
  return 1
}
verify_accepted_release
`, { env: { RELEASE_ACCEPT_BUDGET_MS: '700', RELEASE_ACCEPT_TERM_GRACE_MS: '100' }, timeout: 6000 });
  assert.notEqual(result.status, 0);
  assert.equal(counterValue(join(result.dir, 'rsh')), 5, 'detect_remote 非 root + sudo 路径最多 5 次串行探测且不重试');
  assert.match(result.stderr, /verify-release 整体时间预算耗尽：远端环境探测（detect_remote）执行中超出截止时间并已终止/);
  assert.doesNotMatch(result.stderr, /无法通过 SSH 连接/);
  const pidFile = join(result.dir, 'child.pid');
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 0);
    assert.ok(waitForProcessExit(pid, 1500), '超时终止后不得残留 ssh/sleep 子进程');
  }
});

test('verify_accepted_release 整体时间预算：detect_remote 截止前失败保持原报错与 0 次重试', (t) => {
  const result = runGuard(t, `
DEPLOY_HOST=test.invalid
${detectRemoteFunction()}
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
rsh() {
  echo 1 >> "$DIR/rsh"
  return 255
}
verify_accepted_release
`, { env: { RELEASE_ACCEPT_BUDGET_MS: '5000' } });
  assert.notEqual(result.status, 0);
  assert.equal(lineCount(join(result.dir, 'rsh')), 1);
  assert.match(result.stderr, /无法通过 SSH 连接/);
  assert.doesNotMatch(result.stderr, /时间预算耗尽/);
});

test('verify_accepted_release 整体时间预算：前序重试消耗预算后远端只读命令阻塞被截止终止', async (t) => {
  const result = await runGuardAsync(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DISCUSS_ENABLED=false
DOCKER=docker
detect_remote() { SUDO=""; DOCKER="docker"; }
release_http_health() { return 0; }
rsh() {
  case "$*" in
    *"inspect --type container"*"ai-report-site"*)
      n=$(cat "$DIR/image" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/image"
      if [ "$n" -eq 1 ]; then sleep 0.3; printf 'Connection reset by peer\\n' >&2; return 255; fi
      printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}; return 0 ;;
    *"node --input-type=module -"*)
      cat >/dev/null
      echo 1 >> "$DIR/accepted"
      sleep 30 & echo $! > "$DIR/child.pid"; wait; return 1 ;;
  esac
  return 0
}
verify_accepted_release
`, {
    env: {
      RELEASE_ACCEPT_BUDGET_MS: '3000',
      RELEASE_ACCEPT_CONNECT_RESERVE_MS: '0',
      RELEASE_ACCEPT_TERM_GRACE_MS: '100',
      RELEASE_READONLY_RETRY_DELAYS: '0.2 0 0',
    },
    timeout: 9000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(counterValue(join(result.dir, 'image')), 2, '首次瞬时断连后重试成功');
  assert.equal(lineCount(join(result.dir, 'accepted')), 1, '连接建立后远端阻塞不重试');
  assert.match(result.stderr, /verify-release 整体时间预算耗尽：本次验收记录核验执行中超出截止时间并已终止/);
  assert.doesNotMatch(result.stderr, /本次验收记录无法确认/);
  const pid = Number(readFileSync(join(result.dir, 'child.pid'), 'utf8').trim());
  assert.ok(waitForProcessExit(pid, 1500), '阻塞的远端只读测试子进程必须在截止时被清理');
});

test('verify_accepted_release 整体时间预算：单步骤首次/重试阻塞均在截止时终止子进程', async (t) => {
  for (const scenario of ['image_hang_first', 'image_hang_retry', 'live_hang_retry']) {
    const budget = scenario === 'live_hang_retry' ? '3000' : '1500';
    const result = await runGuardAsync(t, acceptedGuardScript(scenario), {
      env: {
        RELEASE_ACCEPT_BUDGET_MS: budget,
        RELEASE_ACCEPT_CONNECT_RESERVE_MS: '0',
        RELEASE_ACCEPT_TERM_GRACE_MS: '100',
        RELEASE_READONLY_RETRY_DELAYS: '0 0 0',
      },
      timeout: 9000,
    });
    assert.equal(result.status, 1, `${scenario}: ${result.stderr}`);
    const expectedStep = scenario.startsWith('image_') ? '镜像与容器健康核验' : '执行器实时心跳核验';
    assert.match(result.stderr, new RegExp(`verify-release 整体时间预算耗尽：${expectedStep}执行中超出截止时间并已终止`));
    assert.doesNotMatch(result.stderr, /无法确认|不符合验收要求/);
    if (scenario === 'image_hang_retry') {
      assert.equal(counterValue(join(result.dir, 'image')), 2, '重试尝试超时后不再继续重试');
    }
    if (scenario === 'live_hang_retry') {
      assert.equal(counterValue(join(result.dir, 'live')), 2, 'worker-live 重试尝试超时后不再继续重试');
    }
    const pid = Number(readFileSync(join(result.dir, 'child.pid'), 'utf8').trim());
    assert.ok(waitForProcessExit(pid, 1500), `${scenario} 不得残留子进程`);
  }
});

test('verify_accepted_release 整体时间预算：步间预算耗尽不再发起后续检查', (t) => {
  const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DISCUSS_ENABLED=false
DOCKER=docker
detect_remote() { SUDO=""; DOCKER="docker"; }
verify_running_image() { sleep 0.3; return 0; }
release_http_health() { echo called >> "$DIR/http"; return 0; }
verify_accepted_release
`, { env: { RELEASE_ACCEPT_BUDGET_MS: '150', RELEASE_ACCEPT_TERM_GRACE_MS: '100' } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /verify-release 整体时间预算耗尽：独立站点健康检查尚未开始/);
  assert.ok(!existsSync(join(result.dir, 'http')), '预算耗尽后不得再发起 /healthz 检查');
});

test('verify_accepted_release 整体时间预算：最后一步在轮询间隔越过截止时间后成功退出仍按预算耗尽失败', async (t) => {
  for (const discuss of [true, false]) {
    const trigger = discuss ? 'worker-live' : 'accepted';
    const result = await runGuardAsync(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DISCUSS_ENABLED=${discuss}
DISCUSS_PINNED=${shellQuote(PINNED)}
DOCKER=docker
TRIGGER=${shellQuote(trigger)}
CLOCK="$DIR/clock"
printf '1000000\\n' > "$CLOCK"
release_now_ms() { cat "$CLOCK"; }
sleep() {
  if [ "$1" = "0.05" ] && [ -f "$DIR/final-active" ] && [ ! -f "$DIR/final-release" ]; then
    printf '1005001\\n' > "$CLOCK"
    : > "$DIR/final-release"
    command sleep 0.1
    return 0
  fi
  command sleep "$@"
}
detect_remote() { SUDO=""; DOCKER="docker"; }
release_http_health() { return 0; }
rsh() {
  case "$*" in
    *"inspect --type container"*"ai-report-site"*)
      printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}; return 0 ;;
    *" '$TRIGGER' "*)
      cat >/dev/null
      : > "$DIR/final-active"
      i=0
      while [ ! -f "$DIR/final-release" ] && [ "$i" -lt 500 ]; do
        command sleep 0.01
        i=$((i + 1))
      done
      return 0 ;;
    *"node --input-type=module -"*)
      cat >/dev/null
      case "$*" in
        *" 'accepted' "*) printf '%s\\n' "$RELEASE_SHA"; return 0 ;;
        *" 'worker-live' "*) return 0 ;;
      esac
      return 0 ;;
    *"is-active"*) return 0 ;;
  esac
  return 0
}
verify_accepted_release
`, {
      env: {
        RELEASE_ACCEPT_BUDGET_MS: '5000',
        RELEASE_ACCEPT_TERM_GRACE_MS: '100',
      },
      timeout: 8000,
    });
    assert.equal(result.status, 1, `${trigger}: ${result.stderr}`);
    const expectedStep = discuss ? '执行器实时心跳核验' : '本次验收记录核验';
    assert.match(result.stderr, new RegExp(`verify-release 整体时间预算耗尽：(${expectedStep}执行中超出截止时间并已终止|验收完成前超出截止时间)`));
    assert.doesNotMatch(result.stderr, /无法确认|不符合验收要求/);
  }
});

test('verify_accepted_release 整体时间预算：/healthz 在剩余预算处提前中止而非等待 10 秒', async (t) => {
  const server = createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const port = server.address().port;
  const started = Date.now();
  const result = await runGuardAsync(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DISCUSS_ENABLED=false
RELEASE_URL="http://127.0.0.1:${port}"
DOCKER=docker
detect_remote() { SUDO=""; DOCKER="docker"; }
verify_running_image() { return 0; }
verify_accepted_release
`, {
    env: { RELEASE_ACCEPT_BUDGET_MS: '500', RELEASE_ACCEPT_TERM_GRACE_MS: '100' },
    timeout: 5000,
  });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /verify-release 整体时间预算耗尽：独立站点健康检查（\/healthz）/);
  assert.ok(elapsed < 4000, `/healthz 应按剩余预算提前中止，实际耗时 ${elapsed}ms`);
});

test('verify_owned_release_health 不受 verify-release 70 秒预算限制', (t) => {
  const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
DOCKER=docker
rsh() { printf '%s\\n%s\\nhealthy\\n' ${shellQuote(IMAGE_ID)} ${shellQuote(SHA)}; return 0; }
release_http_health() { return 0; }
verify_owned_release_health
`, { env: { RELEASE_ACCEPT_BUDGET_MS: '1' } });
  assert.equal(result.status, 0, result.stderr);
});

test('最终镜像或健康核验失败时阶段输出为 health，失败通知回写站点验收', async (t) => {
  for (const finalFailure of ['image', 'http']) {
    const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
DOCKER=docker
GITHUB_OUTPUT="$DIR/github-output"
DISCUSS_ENABLED=true
DISCUSS_PINNED=${shellQuote(PINNED)}
release_worker_after=1234567890123
verify_image_count=0
http_count=0
verify_running_image() {
  verify_image_count=$((verify_image_count + 1))
  if [ ${finalFailure === 'image' ? '1' : '0'} = 1 ] && [ "$verify_image_count" -eq 2 ]; then
    printf '  ! 运行容器健康状态不符合发布要求：unhealthy\\n' >&2
    return 1
  fi
  return 0
}
release_http_health() {
  http_count=$((http_count + 1))
  if [ ${finalFailure === 'http' ? '1' : '0'} = 1 ] && [ "$http_count" -eq 2 ]; then
    return 1
  fi
  return 0
}
release_db() { printf 'db:%s\\n' "$*" >&2; return 0; }
rsh() { return 0; }
verify_owned_release_health
`);
    assert.equal(result.status, 1, `${finalFailure}: ${result.stderr}`);
    const stages = readFileSync(join(result.dir, 'github-output'), 'utf8').trim().split('\n');
    assert.deepEqual(stages, ['stage=health', 'stage=worker', 'stage=health'], finalFailure);
    assert.match(result.stderr, finalFailure === 'image'
      ? /最终镜像提交或容器健康不符合本次发布，保持维护/
      : /最终独立站点健康检查失败，保持维护/);
    const failure = await reportDeployFailure({
      env: {
        GITHUB_REPOSITORY: 'zxq1002/AI-SOTA',
        GITHUB_RUN_ID: '9002',
        GITHUB_RUN_ATTEMPT: '1',
        TARGET_SHA: SHA,
        RELEASE_STAGE: stages.at(-1).slice('stage='.length),
        ISSUE_NUMBERS: '',
      },
      createNotifier: () => null,
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    assert.equal(failure.title, '人工发布未完成：站点验收');
  }
});

test('只读重试提示不污染命令替换 stdout，且不覆盖既有 EXIT trap', (t) => {
  const result = runGuard(t, `
RELEASE_SHA=${shellQuote(SHA)}
RELEASE_OWNER=gha-1-1
DOCKER=docker
trap 'printf "TRAP_OK\\n"' EXIT
calls="$DIR/calls"
rsh() {
  n=$(cat "$calls" 2>/dev/null || echo 0); n=$((n + 1)); printf '%s\\n' "$n" > "$calls"
  cat >/dev/null
  if [ "$n" -eq 1 ]; then printf 'Connection reset by peer\\n' >&2; return 255; fi
  printf '%s\\n' "$RELEASE_SHA"
}
out=$(release_readonly_retry "验收记录核验" release_db accepted)
printf 'CAPTURED=%s\\n' "$out"
`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`CAPTURED=${SHA}`));
  assert.match(result.stdout, /TRAP_OK/, '发布护栏不得注册 trap EXIT 覆盖既有清理钩子');
  assert.match(result.stderr, /SSH 传输瞬时失败/);
});
