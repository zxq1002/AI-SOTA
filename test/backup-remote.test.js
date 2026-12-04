// 异地上传脚本：只读快照、SQLite 校验、命名映射、OCI 过滤模式与凭据边界。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const SCRIPT = resolve('deploy/backup-remote.sh');
const PATTERN = 'ai-sota-db-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].sqlite.gz';

function run(args, env = {}) {
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8', timeout: 20000,
    env: { ...process.env, ...env },
  });
}

function createDb(file) {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', '27')").run();
  db.close();
}

function writeConfig(file, backupDir, extra = '') {
  writeFileSync(file, `BACKUP_REMOTE_ENABLED=true
BACKUP_REMOTE_BACKUP_DIR=${backupDir}
BACKUP_REMOTE_ENDPOINT=https://namespace.compat.objectstorage.example.oraclecloud.com
BACKUP_REMOTE_REGION=example-region-1
BACKUP_REMOTE_BUCKET=test-bucket
BACKUP_REMOTE_PREFIX=db/
BACKUP_REMOTE_SETTLE_SECONDS=0
${extra}
`);
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'backup-remote-'));
  const bin = join(root, 'bin');
  const backupDir = join(root, 'backups');
  const runTmp = join(root, 'run-tmp');
  for (const dir of [bin, backupDir, runTmp]) mkdirSync(dir, { recursive: true });

  const rcloneLog = join(root, 'rclone.log');
  const rcloneCapture = join(root, 'upload.gz');
  writeFileSync(join(bin, 'rclone'), `#!/usr/bin/env bash
set -euo pipefail
{
  printf '%s\\n' "$@"
  for name in RCLONE_CONFIG_OCIBACKUP_FORCE_PATH_STYLE RCLONE_CONFIG_OCIBACKUP_LEAVE_PARTS_ON_ERROR RCLONE_S3_NO_CHECK_BUCKET; do
    printf 'ENV:%s=%s\\n' "$name" "\${!name:-}"
  done
} > "$FAKE_RCLONE_LOG"
for arg in "$@"; do
  if [ -f "$arg" ]; then cp "$arg" "$FAKE_RCLONE_CAPTURE"; break; fi
done
exit "\${FAKE_RCLONE_EXIT:-0}"
`, { mode: 0o755 });
  const curlArgs = join(root, 'curl.args');
  const curlBody = join(root, 'curl.body');
  writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$@" > "$FAKE_CURL_ARGS"
cat > "$FAKE_CURL_BODY"
printf '%s\\n200' "\${FAKE_CURL_RESPONSE:-}"
exit "\${FAKE_CURL_EXIT:-0}"
`, { mode: 0o755 });

  const config = join(root, 'backup-remote.env');
  const credentials = join(root, 'backup-credentials.env');
  writeConfig(config, backupDir);
  writeFileSync(credentials, 'OCI_ACCESS_KEY_ID=test-access-key\nOCI_SECRET_ACCESS_KEY=test-secret-key\n', { mode: 0o600 });

  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    TMPDIR: runTmp,
    BACKUP_REMOTE_CONFIG: config,
    BACKUP_REMOTE_CREDENTIALS: credentials,
    BACKUP_REMOTE_SITE_ENV: join(root, 'site.env'),
    FAKE_RCLONE_LOG: rcloneLog,
    FAKE_RCLONE_CAPTURE: rcloneCapture,
    FAKE_CURL_ARGS: curlArgs,
    FAKE_CURL_BODY: curlBody,
    FAKE_CURL_RESPONSE: '{"code":200,"msg":"ok"}',
  };
  return { root, bin, backupDir, runTmp, config, credentials, env, rcloneLog, rcloneCapture, curlArgs, curlBody };
}

test('异地上传只读取最新快照并完成校验、压缩与对象键映射', (t) => {
  const ctx = setup();
  t.after(() => rmSync(ctx.root, { recursive: true, force: true }));
  const backup = join(ctx.backupDir, 'site-20261204-010000.db');
  createDb(backup);
  const before = readFileSync(backup);
  const beforeNames = readdirSync(ctx.backupDir);

  const result = run([], ctx.env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已上传 db\/ai-sota-db-20261204-010000\.sqlite\.gz/);

  const lines = readFileSync(ctx.rcloneLog, 'utf8').trim().split('\n');
  const args = lines.filter((line) => !line.startsWith('ENV:'));
  const rcloneEnv = Object.fromEntries(lines.filter((line) => line.startsWith('ENV:'))
    .map((line) => line.slice(4).split('=')));
  assert.equal(args[0], 'copyto');
  assert.equal(args[2], 'ocibackup:test-bucket/db/ai-sota-db-20261204-010000.sqlite.gz');
  assert.ok(args.includes('--no-update-modtime'), '重复上传不得回写远端对象元数据');
  assert.equal(rcloneEnv.RCLONE_CONFIG_OCIBACKUP_FORCE_PATH_STYLE, 'true');
  assert.equal(rcloneEnv.RCLONE_CONFIG_OCIBACKUP_LEAVE_PARTS_ON_ERROR, 'true');
  assert.equal(rcloneEnv.RCLONE_S3_NO_CHECK_BUCKET, 'true');
  assert.deepEqual(gunzipSync(readFileSync(ctx.rcloneCapture)), before, '上传内容必须是原快照的 gzip');
  assert.deepEqual(readdirSync(ctx.backupDir), beforeNames, '本地备份列表不得改变');
  assert.deepEqual(readFileSync(backup), before, '本地快照内容不得改变');
  assert.deepEqual(readdirSync(ctx.runTmp), [], '临时文件应随任务退出清理');
});

test('无可用快照或校验失败时不上传，失败会告警', (t) => {
  const ctx = setup();
  t.after(() => rmSync(ctx.root, { recursive: true, force: true }));

  const noSnapshot = run([], ctx.env);
  assert.equal(noSnapshot.status, 1);
  assert.match(noSnapshot.stderr, /没有可用的本地快照/);
  assert.ok(!existsSync(ctx.rcloneLog), '无快照时不得调用 rclone');

  writeFileSync(join(ctx.backupDir, 'site-20261204-010000.db'), 'not a sqlite database\n');
  const invalid = run([], { ...ctx.env, PUSHPLUS_TOKEN: 'test-push-token' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /校验失败/);
  assert.ok(!existsSync(ctx.rcloneLog), '校验失败时不得调用 rclone');
  assert.ok(existsSync(ctx.curlBody), '失败时应复用 PushPlus 告警');
  const body = readFileSync(ctx.curlBody, 'utf8');
  assert.match(body, /test-push-token/);
  assert.doesNotMatch(body, /test-access-key|test-secret-key/);
  assert.match(invalid.stdout, /PushPlus 告警已受理/);
  assert.doesNotMatch(`${invalid.stdout}${invalid.stderr}`, /test-access-key|test-secret-key|test-push-token/);
});

test('备份目录尚不存在时进入无快照告警分支', (t) => {
  const ctx = setup();
  t.after(() => rmSync(ctx.root, { recursive: true, force: true }));
  rmSync(ctx.backupDir, { recursive: true, force: true });

  const result = run([], { ...ctx.env, PUSHPLUS_TOKEN: 'te"st-token' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /没有可用的本地快照/);
  assert.ok(!existsSync(ctx.rcloneLog), '无快照时不得调用 rclone');
  assert.ok(existsSync(ctx.curlBody), '目录缺失也应发送告警');
  const body = JSON.parse(readFileSync(ctx.curlBody, 'utf8'));
  assert.equal(body.token, 'te"st-token', '告警 JSON 必须转义令牌中的引号');
});

test('临时磁盘余量只接受 df -Pk 的整数块数', (t) => {
  const ctx = setup();
  t.after(() => rmSync(ctx.root, { recursive: true, force: true }));
  createDb(join(ctx.backupDir, 'site-20261204-010000.db'));
  const fakeBin = join(ctx.root, 'df-bin');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, 'df'), `#!/usr/bin/env bash
printf '%s\\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on' '/dev/sda1 100 10 1.2e+09 1% /tmp'
`, { mode: 0o755 });

  const result = run([], {
    ...ctx.env,
    PATH: `${fakeBin}:${ctx.env.PATH}`,
    PUSHPLUS_TOKEN: 'test-push-token',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /临时磁盘余量格式无效/);
  assert.ok(!existsSync(ctx.rcloneLog), '余量字段无效时不得继续复制或上传');
});

test('PushPlus 返回 HTTP 200 但业务拒绝时记录发送失败', (t) => {
  const ctx = setup();
  t.after(() => rmSync(ctx.root, { recursive: true, force: true }));
  writeFileSync(join(ctx.backupDir, 'site-20261204-010000.db'), 'not a sqlite database\n');

  const result = run([], {
    ...ctx.env,
    PUSHPLUS_TOKEN: 'test-push-token',
    FAKE_CURL_RESPONSE: '{"code":903,"msg":"token invalid"}',
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /PushPlus 告警发送失败/);
  assert.doesNotMatch(result.stdout, /PushPlus 告警已受理/);
});

test('未配置 PushPlus 令牌时只记日志，不调用告警接口', (t) => {
  const ctx = setup();
  t.after(() => rmSync(ctx.root, { recursive: true, force: true }));

  const result = run([], ctx.env);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /未配置 PUSHPLUS_TOKEN，跳过告警/);
  assert.ok(!existsSync(ctx.curlArgs), '无令牌时不得调用 curl');
});

test('上传失败返回非零并告警，凭据不进入命令行或日志', (t) => {
  const ctx = setup();
  t.after(() => rmSync(ctx.root, { recursive: true, force: true }));
  createDb(join(ctx.backupDir, 'site-20261204-010000.db'));

  const result = run([], {
    ...ctx.env,
    PUSHPLUS_TOKEN: 'test-push-token',
    FAKE_RCLONE_EXIT: '7',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /上传失败（rclone 退出码 7）/);
  const args = readFileSync(ctx.curlArgs, 'utf8');
  assert.match(args, /--data-binary/);
  assert.doesNotMatch(args, /test-push-token|test-access-key|test-secret-key/);
  const body = readFileSync(ctx.curlBody, 'utf8');
  assert.match(body, /上传失败（rclone 退出码 7）/);
  assert.doesNotMatch(body, /test-access-key|test-secret-key/);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /test-access-key|test-secret-key|test-push-token/);
});

test('OCI 生命周期过滤模式按完整对象键转义自定义前缀', () => {
  const custom = run(['lifecycle-pattern', 'db[1]/'], { BACKUP_REMOTE_CONFIG: '/dev/null' });
  assert.equal(custom.status, 0, custom.stderr);
  assert.equal(custom.stdout.trim(), `db\\[1\\]/${PATTERN}`);
  assert.equal(custom.stdout.trim(), 'db\\[1\\]/ai-sota-db-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].sqlite.gz');

  const root = run(['lifecycle-pattern', ''], { BACKUP_REMOTE_CONFIG: '/dev/null' });
  assert.equal(root.status, 0, root.stderr);
  assert.equal(root.stdout.trim(), PATTERN);

  const escaped = run(['lifecycle-pattern', 'a*?[]\\b/'], { BACKUP_REMOTE_CONFIG: '/dev/null' });
  assert.equal(escaped.status, 0, escaped.stderr);
  assert.equal(escaped.stdout.trim(), `a\\*\\?\\[\\]\\\\b/${PATTERN}`);
});

function filterMatches(pattern, key) {
  return spawnSync('bash', ['-c', '[[ "$1" == $2 ]]', '_', key, pattern], { encoding: 'utf8' }).status === 0;
}

test('完整过滤模式匹配本站备份并排除相似前缀、其他文件与子目录', () => {
  const custom = run(['lifecycle-pattern', 'db[1]/'], { BACKUP_REMOTE_CONFIG: '/dev/null' }).stdout.trim();
  assert.equal(filterMatches(custom, 'db[1]/ai-sota-db-20261204-010000.sqlite.gz'), true);
  assert.equal(filterMatches(custom, 'db1/ai-sota-db-20261204-010000.sqlite.gz'), false);
  assert.equal(filterMatches(custom, 'db[1]/other.txt'), false);
  assert.equal(filterMatches(custom, 'db[1]/archive/ai-sota-db-20261204-010000.sqlite.gz'), false);

  const root = run(['lifecycle-pattern', ''], { BACKUP_REMOTE_CONFIG: '/dev/null' }).stdout.trim();
  assert.equal(filterMatches(root, 'ai-sota-db-20261204-010000.sqlite.gz'), true);
  assert.equal(filterMatches(root, 'db/ai-sota-db-20261204-010000.sqlite.gz'), false);
});

test('站点快照名映射为固定对象名，桶根不使用额外前缀', () => {
  const custom = run(['object-key', 'site-20261204-010000.db', 'db[1]/'], { BACKUP_REMOTE_CONFIG: '/dev/null' });
  assert.equal(custom.status, 0, custom.stderr);
  assert.equal(custom.stdout.trim(), 'db[1]/ai-sota-db-20261204-010000.sqlite.gz');

  const root = run(['object-key', 'site-20261204-010000.db', ''], { BACKUP_REMOTE_CONFIG: '/dev/null' });
  assert.equal(root.status, 0, root.stderr);
  assert.equal(root.stdout.trim(), 'ai-sota-db-20261204-010000.sqlite.gz');

  const invalid = run(['object-key', 'site-2026.db', ''], { BACKUP_REMOTE_CONFIG: '/dev/null' });
  assert.equal(invalid.status, 1);
});

test('默认关闭时跳过上传；启用但缺少必要配置时明确失败', (t) => {
  const ctx = setup();
  t.after(() => rmSync(ctx.root, { recursive: true, force: true }));

  writeFileSync(ctx.config, 'BACKUP_REMOTE_ENABLED=false\n');
  const disabled = run([], ctx.env);
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.match(disabled.stdout, /异地上传未启用/);
  assert.ok(!existsSync(ctx.rcloneLog));

  const missing = run([], {
    ...ctx.env,
    BACKUP_REMOTE_CONFIG: join(ctx.root, 'missing.env'),
    BACKUP_REMOTE_ENABLED: 'true',
    BACKUP_REMOTE_BACKUP_DIR: '',
    BACKUP_REMOTE_ENDPOINT: '',
    BACKUP_REMOTE_REGION: '',
    BACKUP_REMOTE_BUCKET: '',
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /配置不完整/);
});

test('部署在连接服务器前拒绝不完整或非 HTTPS 的异地上传配置', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'backup-remote-deploy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'ssh'), '#!/bin/sh\necho TEST_SSH_REACHED >&2\nexit 1\n', { mode: 0o755 });
  const config = join(root, 'deploy.env');
  const check = (extra) => {
    writeFileSync(config, `DEPLOY_HOST=test-server\nDOMAIN=:80\nPUBLIC_URL=http://reports.test\n${extra}\n`);
    return spawnSync('bash', ['deploy/deploy.sh', '--config', config, '--skip-tests', '--yes'], {
      encoding: 'utf8', timeout: 5000,
      env: { ...process.env, PATH: `${root}:${process.env.PATH}`, PUBLIC_URL: '' },
    });
  };

  const missing = check('BACKUP_REMOTE_ENABLED=true');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /启用异地上传须设置 BACKUP_REMOTE_ENDPOINT/);
  assert.ok(!`${missing.stdout}${missing.stderr}`.includes('TEST_SSH_REACHED'));

  const insecure = check('BACKUP_REMOTE_ENABLED=true\nBACKUP_REMOTE_ENDPOINT=http://namespace.example.com\nBACKUP_REMOTE_REGION=r\nBACKUP_REMOTE_BUCKET=b');
  assert.equal(insecure.status, 1);
  assert.match(insecure.stderr, /BACKUP_REMOTE_ENDPOINT 必须是 HTTPS/);
  assert.ok(!`${insecure.stdout}${insecure.stderr}`.includes('TEST_SSH_REACHED'));
});

test('部署模板与安装接线保持默认关闭且不在仓库接收 OCI 密钥', () => {
  const example = readFileSync('deploy/deploy.env.example', 'utf8');
  assert.match(example, /BACKUP_REMOTE_ENABLED=false/);
  assert.match(example, /\/etc\/ai-sota-backup\.env/);
  assert.doesNotMatch(example, /^OCI_ACCESS_KEY_ID=.+$/m);
  assert.doesNotMatch(example, /^OCI_SECRET_ACCESS_KEY=.+$/m);

  const deploy = readFileSync('deploy/deploy.sh', 'utf8');
  assert.match(deploy, /BACKUP_REMOTE_ENABLED/);
  assert.match(deploy, /ai-sota-backup-remote\.timer/);
  assert.match(deploy, /BACKUP_REMOTE_ENDPOINT 必须是 HTTPS/);
  assert.match(deploy, /systemctl disable --now ai-sota-backup-remote\.timer/);

  for (const file of ['deploy/backup-remote.sh', 'deploy/deploy.sh']) {
    const syntax = spawnSync('bash', ['-n', file], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  }
  const service = readFileSync('deploy/backup-remote.service', 'utf8');
  const timer = readFileSync('deploy/backup-remote.timer', 'utf8');
  assert.match(service, /ExecStart=\/usr\/local\/lib\/ai-sota\/backup-remote\.sh/);
  assert.doesNotMatch(service, /^EnvironmentFile=/m, '不得让 systemd 在脚本检查权限前读取凭据文件');
  assert.match(service, /ProtectHome=read-only/, '自定义 DEPLOY_DIR 位于 /home 时仍须只读可见');
  assert.doesNotMatch(service, /ProtectHome=true/);
  assert.match(timer, /OnCalendar=\*-\*-\* 03:30:00/);
  assert.match(timer, /Persistent=true/);

  assert.match(deploy, /BACKUP_REMOTE_SCHEDULE_RE=/, '调度正则须存入变量，避免未引用空格拆词');
  assert.match(deploy, /systemd-analyze calendar/, '切站前须由目标机校验日历表达式');
  assert.match(deploy, /systemd-analyze verify/, '切站前须校验待安装的 systemd 单元');
  assert.match(deploy, /systemctl show -p LoadState --value ai-sota-backup-remote\.timer/, '停用只忽略 not-found');
  assert.match(deploy, /install -m 644 -o root -g root '\$stage\/backup-remote\.env'/, '非敏感配置须允许普通运维用户读取');
  assert.match(deploy, /rsh "\$SUDO bash -s"/, '凭据检查须经已探测的提权路径');
});
