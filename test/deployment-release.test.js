import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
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
    { version: '1.13.1' }, { discussion: { ...status.discussion, commit: first.sha } }]) {
    assert.throws(() => verify({ ...status, ...change }), /心跳/);
  }
  assert.equal(verify(status), first.sha);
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

test('启用讨论执行器时先验收新心跳，终审自检失败不会进入解锁', () => {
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
    release_review_required=$1
    release_stage() { echo "stage:$1"; }
    verify_running_image() { :; }
    release_http_health() { :; }
    rsh() {
      case "$1" in
        *systemd-run*) echo "self-test:$1"; return "\${SELF_TEST_STATUS:-0}" ;;
        *is-active*) return 0 ;;
      esac
    }
    release_db() { echo "db:$*" >&2; if [ "$1" = release ]; then echo "$RELEASE_SHA"; fi; }
    die() { echo "$*" >&2; exit 1; }
    verify_owned_release_health
    finish_owned_release`;
  const invoke = (required, status) => {
    const env = { ...process.env, SELF_TEST_STATUS: String(status) };
    delete env.GITHUB_OUTPUT;
    return spawnSync('bash', ['-c', shell, 'fixture', required], { encoding: 'utf8', env });
  };
  const success = invoke('true', 0);
  assert.equal(success.status, 0, success.stderr);
  const workerVersion = readFileSync('discuss/worker.py', 'utf8').match(/^VERSION = "(\d+\.\d+\.\d+)"$/m)?.[1];
  assert.ok(workerVersion, '执行器源码应声明版本');
  assert.ok(success.stderr.split('\n').includes(`db:worker 1234567890123 ${workerVersion} ${'b'.repeat(40)}`));
  assert.match(success.stdout, /self-test:.*--self-test-review --expect valid/);
  assert.match(success.stderr, /db:release/);
  const fail = invoke('true', 1);
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /终审自检未通过/);
  assert.doesNotMatch(fail.stderr, /db:release/);
  const unchanged = invoke('false', 1);
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.doesNotMatch(unchanged.stdout, /self-test:/);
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
