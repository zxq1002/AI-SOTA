// 异地上传脚本：只读快照、SQLite 校验、命名映射、OCI 过滤模式与凭据边界。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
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

  const result = run([], { ...ctx.env, PUSHPLUS_TOKEN: '' });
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

test('拒绝 rclone 会改写的对象前缀，保留空前缀与自定义字符前缀', (t) => {
  for (const prefix of ['db//', '/db/', 'db/./', 'db/../archive/', './db/']) {
    const result = run(['lifecycle-pattern', prefix], { BACKUP_REMOTE_CONFIG: '/dev/null' });
    assert.equal(result.status, 1, `前缀 ${JSON.stringify(prefix)} 应被拒绝`);
    assert.match(result.stderr, /BACKUP_REMOTE_PREFIX/);
  }

  const custom = run(['object-key', 'site-20261204-010000.db', 'db[1]/'], { BACKUP_REMOTE_CONFIG: '/dev/null' });
  assert.equal(custom.status, 0, custom.stderr);
  assert.equal(custom.stdout.trim(), 'db[1]/ai-sota-db-20261204-010000.sqlite.gz');

  const root = run(['object-key', 'site-20261204-010000.db', ''], { BACKUP_REMOTE_CONFIG: '/dev/null' });
  assert.equal(root.status, 0, root.stderr);
  assert.equal(root.stdout.trim(), 'ai-sota-db-20261204-010000.sqlite.gz');

  const ctx = setup();
  t.after(() => rmSync(ctx.root, { recursive: true, force: true }));
  writeConfig(ctx.config, ctx.backupDir, 'BACKUP_REMOTE_PREFIX=db//');
  createDb(join(ctx.backupDir, 'site-20261204-010000.db'));
  const upload = run([], ctx.env);
  assert.equal(upload.status, 1);
  assert.match(upload.stderr, /BACKUP_REMOTE_PREFIX/);
  assert.ok(!existsSync(ctx.rcloneLog), '非法前缀不得开始上传');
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

  const badPrefix = check('BACKUP_REMOTE_ENABLED=true\nBACKUP_REMOTE_ENDPOINT=https://namespace.example.com\nBACKUP_REMOTE_REGION=r\nBACKUP_REMOTE_BUCKET=b\nBACKUP_REMOTE_PREFIX=db//');
  assert.equal(badPrefix.status, 1);
  assert.match(badPrefix.stderr, /BACKUP_REMOTE_PREFIX/);
  assert.ok(!`${badPrefix.stdout}${badPrefix.stderr}`.includes('TEST_SSH_REACHED'));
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
  assert.match(deploy, /systemctl stop ai-sota-backup-remote\.timer/);
  assert.match(deploy, /systemctl disable ai-sota-backup-remote\.timer/);
  assert.doesNotMatch(deploy, /systemctl disable --now ai-sota-backup-remote\.timer/);
  assert.match(deploy, /backup_remote_manifest/, '备份与恢复须共用真实路径清单');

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
  assert.match(deploy, /systemctl show -p LoadState -p UnitFileState -p ActiveState ai-sota-backup-remote\.timer/);
  assert.match(deploy, /install -m 644 -o root -g root '\$stage\/backup-remote\.env'/, '非敏感配置须允许普通运维用户读取');
  assert.match(deploy, /rsh "\$SUDO bash -s"/, '凭据检查须经已探测的提权路径');
});

const DEPLOY_ENABLED_CONFIG = [
  'BACKUP_REMOTE_ENABLED=true',
  'BACKUP_REMOTE_ENDPOINT=https://namespace.example.com',
  'BACKUP_REMOTE_REGION=example-region-1',
  'BACKUP_REMOTE_BUCKET=test-bucket',
  'BACKUP_REMOTE_PREFIX=db/',
  'BACKUP_REMOTE_SCHEDULE=*-*-* 03:30:00',
].join('\n');

const DEPLOY_HARNESS = [
  '#!/usr/bin/env bash',
  'set -uo pipefail',
  'source "$DEPLOY_SH" --config "$CONFIG" --skip-tests --yes',
  'SUDO="sudo -n"',
  'DOCKER="docker"',
  'rewrite() {',
  '  sed -e "s|/etc/ai-sota-backup-remote\\.env|$FAKE_ROOT/etc/ai-sota-backup-remote.env|g" \\',
  '      -e "s|/etc/ai-sota-backup\\.env|$FAKE_ROOT/etc/ai-sota-backup.env|g" \\',
  '      -e "s|/etc/systemd/system/|$FAKE_ROOT/etc/systemd/system/|g" \\',
  '      -e "s|/usr/local/lib/ai-sota|$FAKE_ROOT/usr/local/lib/ai-sota|g"',
  '}',
  'rsh() {',
  '  local cmd="$*" script',
  '  cmd="${cmd//sudo -n /}"',
  '  cmd="${cmd//-o root -g root /}"',
  '  cmd="${cmd//-o root /}"',
  '  if [ "$cmd" = "id -u" ]; then printf "1000\\n"; return 0; fi',
  '  if [ "$cmd" = "true" ]; then return 0; fi',
  '  cmd="$(printf "%s" "$cmd" | rewrite)"',
  '  if [[ "$cmd" == "bash -s"* ]]; then',
  '    script="$(cat)"',
  '    script="$(printf "%s" "$script" | rewrite)"',
  '    if [ "${FAKE_CURL_MISSING:-}" = 1 ]; then',
  '      script="$(printf \'%s\\n%s\\n\' \'command() { if [ "$*" = "-v curl" ]; then return 1; fi; builtin command "$@"; }\' "$script")"',
  '    fi',
  '    bash -c "$cmd" <<< "$script"',
  '  else',
  '    bash -c "$cmd"',
  '  fi',
  '}',
  'rcp() { cp "$1" "$2"; }',
  'case "$ACTION" in',
  '  check-prereqs) check_backup_remote_prereqs ;;',
  '  disable) disable_backup_remote ;;',
  '  apply) apply_backup_remote ;;',
  '  *) echo "unknown action" >&2; exit 2 ;;',
  'esac',
].join('\n');

const FAKE_SYSTEMCTL = [
  '#!/usr/bin/env bash',
  'set -u',
  'root="${FAKE_ROOT:?}"',
  'state="$root/systemd-state"',
  'mkdir -p "$state"',
  'log() { printf "%s\\n" "$*" >> "$state/calls.log"; }',
  'unit_for() { [ -e "$root/etc/systemd/system/$1" ]; }',
  'cmd="$1"; shift || true',
  'case "$cmd" in',
  '  daemon-reload) log "daemon-reload"; exit 0 ;;',
  '  show)',
  '    [ "${FAKE_SYSTEMCTL_FAIL_SHOW:-}" != 1 ] || exit 255',
  '    if [ -n "${FAKE_SYSTEMCTL_FAIL_SHOW_AFTER:-}" ] && grep -qs "^$FAKE_SYSTEMCTL_FAIL_SHOW_AFTER " "$state/calls.log"; then exit 255; fi',
  '    if [ "${FAKE_SYSTEMCTL_FAIL_SHOW_ONCE_AFTER_RESTART:-}" = 1 ] && grep -qs "^restart " "$state/calls.log" && [ ! -e "$state/show-failed" ]; then',
  '      touch "$state/show-failed"; exit 255',
  '    fi',
  '    unit="${*: -1}"',
  '    if ! unit_for "$unit"; then echo LoadState=not-found; exit 0; fi',
  '    enabled=$(cat "$state/$unit.enabled" 2>/dev/null || echo disabled)',
  '    active=$(cat "$state/$unit.active" 2>/dev/null || echo inactive)',
  '    printf "LoadState=loaded\\nUnitFileState=%s\\nActiveState=%s\\n" "$enabled" "$active"',
  '    exit 0 ;;',
  '  stop) unit="${*: -1}"; log "stop $unit"; [ "${FAKE_SYSTEMCTL_FAIL_STOP:-}" != "1" ] || exit 1; echo inactive > "$state/$unit.active"; exit 0 ;;',
  '  start) unit="${*: -1}"; log "start $unit"; echo active > "$state/$unit.active"; exit 0 ;;',
  '  restart) unit="${*: -1}"; log "restart $unit"; [ "${FAKE_SYSTEMCTL_FAIL_RESTART:-}" != "1" ] || exit 1; echo active > "$state/$unit.active"; exit 0 ;;',
  '  enable)',
  '    now=0; for a in "$@"; do [ "$a" = --now ] && now=1; done',
  '    unit="${*: -1}"; log "enable $unit now=$now"',
  '    if [ "${FAKE_SYSTEMCTL_FAIL_ENABLE:-}" = "1" ]; then exit 1; fi',
  '    if [ "$now" = 1 ] && [ "${FAKE_SYSTEMCTL_FAIL_ENABLE_NOW:-}" = "1" ]; then exit 1; fi',
  '    echo enabled > "$state/$unit.enabled"',
  '    if [ "$now" = 1 ]; then echo active > "$state/$unit.active"; fi',
  '    exit 0 ;;',
  '  disable) unit="${*: -1}"; log "disable $unit"; echo disabled > "$state/$unit.enabled"; exit 0 ;;',
  '  *) log "unknown $cmd $*"; exit 1 ;;',
  'esac',
].join('\n');

const FAKE_STAT = [
  '#!/usr/bin/env bash',
  'last="${*: -1}"',
  'if [ "$last" = "$FAKE_ROOT/etc/ai-sota-backup.env" ]; then echo "root:root:600"; exit 0; fi',
  'for p in /usr/bin/stat /bin/stat; do if [ -x "$p" ]; then exec "$p" "$@"; fi; done',
  'exit 1',
].join('\n');

function writeExecutable(file, content) {
  writeFileSync(file, content, { mode: 0o755 });
}

function deployHarness(t, { action, configExtra = '', env = {}, files = {}, timerState = null }) {
  const root = mkdtempSync(join(tmpdir(), 'backup-remote-deploy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const fakeRoot = join(root, 'remote');
  const deployDir = join(fakeRoot, 'deploy');
  for (const dir of [
    bin,
    deployDir,
    join(fakeRoot, 'etc/systemd/system'),
    join(fakeRoot, 'usr/local/lib/ai-sota'),
    join(fakeRoot, 'systemd-state'),
  ]) mkdirSync(dir, { recursive: true });

  writeExecutable(join(bin, 'systemctl'), FAKE_SYSTEMCTL);
  writeExecutable(join(bin, 'systemd-analyze'), '#!/usr/bin/env bash\n[ "${FAKE_SYSTEMD_ANALYZE_FAIL:-}" != "1" ]\n');
  writeExecutable(join(bin, 'rclone'), '#!/usr/bin/env bash\nexit 0\n');
  writeExecutable(join(bin, 'python3'), '#!/usr/bin/env bash\nexit 0\n');
  writeExecutable(join(bin, 'gzip'), '#!/usr/bin/env bash\nexit 0\n');
  writeExecutable(join(bin, 'stat'), FAKE_STAT);

  const config = join(root, 'deploy.env');
  writeFileSync(config, `DEPLOY_HOST=test-server\nDOMAIN=:80\nDEPLOY_DIR=${deployDir}\n${configExtra}\n`);
  writeFileSync(
    join(fakeRoot, 'etc/ai-sota-backup.env'),
    'OCI_ACCESS_KEY_ID=test-access-key\nOCI_SECRET_ACCESS_KEY=test-secret-key\n',
    { mode: 0o600 }
  );

  for (const [rel, content] of Object.entries(files)) {
    const target = join(fakeRoot, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  if (timerState) {
    writeFileSync(join(fakeRoot, 'systemd-state/ai-sota-backup-remote.timer.enabled'), `${timerState.enabled}\n`);
    writeFileSync(join(fakeRoot, 'systemd-state/ai-sota-backup-remote.timer.active'), `${timerState.active}\n`);
  }

  const harness = join(root, 'harness.sh');
  writeFileSync(harness, DEPLOY_HARNESS);
  const runDeploy = () => spawnSync('bash', [harness], {
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      PUSHPLUS_TOKEN: '',
      PUSHPLUS_TOKEN_CLEAR: '',
      ...env,
      DEPLOY_SH: resolve('deploy/deploy.sh'),
      CONFIG: config,
      FAKE_ROOT: fakeRoot,
      ACTION: action,
      PATH: `${bin}:${process.env.PATH}`,
    },
  });
  return { root, fakeRoot, deployDir, config, bin, result: runDeploy(), runDeploy };
}

test('部署启用前的凭据检查支持非 root + 免密 sudo，且不回显密钥', (t) => {
  const ctx = deployHarness(t, { action: 'check-prereqs', configExtra: DEPLOY_ENABLED_CONFIG });
  assert.equal(ctx.result.status, 0, ctx.result.stderr);
  assert.doesNotMatch(`${ctx.result.stdout}${ctx.result.stderr}`, /test-access-key|test-secret-key/);
});

test('缺少 curl 时仅阻断使用新令牌或保留旧令牌的异地上传', (t) => {
  const existingToken = { 'deploy/.env': "PUSHPLUS_TOKEN = 'existing-token' # 运维备注\n" };
  for (const [scenario, localToken, files, expected] of [
    ['新令牌', '\nPUSHPLUS_TOKEN=new-token', {}, 1],
    ['保留旧令牌', '', existingToken, 1],
    ['显式清空', '\nPUSHPLUS_TOKEN=', existingToken, 0],
    ['已有空令牌', '', { 'deploy/.env': 'PUSHPLUS_TOKEN = "" # 未配置\n' }, 0],
    ['从未配置', '', {}, 0],
  ]) {
    const { result } = deployHarness(t, {
      action: 'check-prereqs',
      configExtra: DEPLOY_ENABLED_CONFIG + localToken,
      files,
      env: { FAKE_CURL_MISSING: '1' },
    });
    assert.equal(result.status, expected, `${scenario} ${result.stderr}`);
    if (expected) assert.match(result.stderr, /目标主机安装 curl/);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /new-token|existing-token/);
  }
});

test('上传失败时从旧配置读取令牌，保留令牌中的 # 并忽略行尾注释', (t) => {
  const ctx = setup();
  t.after(() => rmSync(ctx.root, { recursive: true, force: true }));
  createDb(join(ctx.backupDir, 'site-20261204-010000.db'));

  for (const [assignment, expected] of [
    ["PUSHPLUS_TOKEN = 'existing-token' # 运维备注", 'existing-token'],
    ['PUSHPLUS_TOKEN = "existing#token" # 运维备注', 'existing#token'],
    ['PUSHPLUS_TOKEN=existing#token # 运维备注', 'existing#token'],
    ["PUSHPLUS_TOKEN = 'existing-token'  ", 'existing-token'],
  ]) {
    writeFileSync(ctx.env.BACKUP_REMOTE_SITE_ENV, `${assignment}\n`);
    const result = run([], { ...ctx.env, PUSHPLUS_TOKEN: '', FAKE_RCLONE_EXIT: '1' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /上传失败（rclone 退出码 1）/);
    assert.equal(JSON.parse(readFileSync(ctx.curlBody, 'utf8')).token, expected);
    assert.match(result.stdout, /PushPlus 告警已受理/);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(expected));
  }
});

test('停用任务在从未安装定时器时不依赖 systemd 查询', (t) => {
  const ctx = deployHarness(t, { action: 'disable', configExtra: 'BACKUP_REMOTE_ENABLED=false' });
  assert.equal(ctx.result.status, 0, ctx.result.stderr);
  assert.ok(!existsSync(join(ctx.fakeRoot, 'systemd-state/calls.log')), '未安装时不应调用 systemctl');
});

test('停用任务在停止失败时不得报告成功', (t) => {
  const ctx = deployHarness(t, {
    action: 'disable',
    configExtra: 'BACKUP_REMOTE_ENABLED=false',
    files: { 'etc/systemd/system/ai-sota-backup-remote.timer': '[Timer]\nOnCalendar=*-*-* 03:30:00\n' },
    timerState: { enabled: 'enabled', active: 'active' },
    env: { FAKE_SYSTEMCTL_FAIL_STOP: '1' },
  });
  assert.equal(ctx.result.status, 1);
  assert.match(ctx.result.stderr, /无法停止异地上传定时器/);
  assert.doesNotMatch(ctx.result.stdout, /数据库异地上传已停用/);
});

test('停用后的状态查询失败时不报告成功', (t) => {
  const { result } = deployHarness(t, {
    action: 'disable',
    configExtra: 'BACKUP_REMOTE_ENABLED=false',
    files: { 'etc/systemd/system/ai-sota-backup-remote.timer': '[Timer]\n' },
    timerState: { enabled: 'enabled', active: 'active' },
    env: { FAKE_SYSTEMCTL_FAIL_SHOW_AFTER: 'disable' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /无法核验异地上传定时器停用状态/);
  assert.doesNotMatch(result.stdout, /数据库异地上传已停用/);
});

test('启用前旧状态查询失败时不安装，并保留已有副本', (t) => {
  const ctx = deployHarness(t, {
    action: 'apply',
    configExtra: DEPLOY_ENABLED_CONFIG,
    files: {
      'etc/systemd/system/ai-sota-backup-remote.timer': 'old-timer\n',
      'deploy/.backup-remote-previous/ai-sota-backup-remote.timer': 'saved-timer\n',
    },
    timerState: { enabled: 'enabled', active: 'active' },
    env: { FAKE_SYSTEMCTL_FAIL_SHOW: '1' },
  });
  assert.equal(ctx.result.status, 1);
  assert.match(ctx.result.stderr, /无法确认安装前的异地上传定时器状态/);
  assert.equal(readFileSync(join(ctx.fakeRoot, 'etc/systemd/system/ai-sota-backup-remote.timer'), 'utf8'), 'old-timer\n');
  assert.equal(readFileSync(join(ctx.deployDir, '.backup-remote-previous/ai-sota-backup-remote.timer'), 'utf8'), 'saved-timer\n');
  assert.ok(!existsSync(join(ctx.deployDir, '.backup-remote-upload')));
});

test('启用后查询失败但回滚确认成功时，同一目录可直接重试', (t) => {
  const ctx = deployHarness(t, {
    action: 'apply',
    configExtra: DEPLOY_ENABLED_CONFIG,
    files: { 'etc/systemd/system/ai-sota-backup-remote.timer': 'old-timer\n' },
    timerState: { enabled: 'disabled', active: 'inactive' },
    env: { FAKE_SYSTEMCTL_FAIL_SHOW_ONCE_AFTER_RESTART: '1' },
  });
  assert.equal(ctx.result.status, 1);
  assert.match(ctx.result.stderr, /无法核验异地上传定时器启用状态，已恢复原配置/);
  assert.doesNotMatch(ctx.result.stderr, /异地上传配置未完全恢复/);
  assert.doesNotMatch(ctx.result.stdout, /数据库异地上传已启用/);
  assert.equal(readFileSync(join(ctx.fakeRoot, 'etc/systemd/system/ai-sota-backup-remote.timer'), 'utf8'), 'old-timer\n');
  const rollback = join(ctx.deployDir, '.backup-remote-previous');
  assert.ok(!existsSync(rollback), '确认回滚后无需人工清理');
  const retry = ctx.runDeploy();
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /数据库异地上传已启用/);
  assert.ok(!existsSync(rollback));
});

test('apply_backup_remote 失败时完整还原原文件并恢复原启用与运行状态', (t) => {
  const files = {
    'usr/local/lib/ai-sota/backup-remote.sh': 'old-script\n',
    'etc/systemd/system/ai-sota-backup-remote.service': 'old-service\n',
    'etc/systemd/system/ai-sota-backup-remote.timer': 'old-timer\n',
    'etc/ai-sota-backup-remote.env': 'old-env\n',
  };
  const ctx = deployHarness(t, {
    action: 'apply',
    configExtra: DEPLOY_ENABLED_CONFIG,
    files,
    timerState: { enabled: 'enabled', active: 'active' },
    env: { FAKE_SYSTEMCTL_FAIL_ENABLE_NOW: '1' },
  });
  assert.equal(ctx.result.status, 1, ctx.result.stdout);
  assert.match(ctx.result.stderr, /无法启用异地上传定时器/);
  for (const [rel, content] of Object.entries(files)) {
    assert.equal(readFileSync(join(ctx.fakeRoot, rel), 'utf8'), content, `${rel} 应还原为原文件`);
  }
  assert.equal(existsSync(join(ctx.deployDir, '.backup-remote-previous')), false, '回滚目录应清理');
  assert.equal(readFileSync(join(ctx.fakeRoot, 'systemd-state/ai-sota-backup-remote.timer.enabled'), 'utf8').trim(), 'enabled');
  assert.equal(readFileSync(join(ctx.fakeRoot, 'systemd-state/ai-sota-backup-remote.timer.active'), 'utf8').trim(), 'active');
  assert.doesNotMatch(ctx.result.stdout, /数据库异地上传已启用/);
});

test('首次启用失败时清理刚安装的单元与配置，恢复失败会报告', (t) => {
  const ctx = deployHarness(t, {
    action: 'apply',
    configExtra: DEPLOY_ENABLED_CONFIG,
    env: { FAKE_SYSTEMCTL_FAIL_ENABLE_NOW: '1' },
  });
  assert.equal(ctx.result.status, 1);
  assert.match(ctx.result.stderr, /无法启用异地上传定时器/);
  for (const rel of [
    'usr/local/lib/ai-sota/backup-remote.sh',
    'etc/systemd/system/ai-sota-backup-remote.service',
    'etc/systemd/system/ai-sota-backup-remote.timer',
    'etc/ai-sota-backup-remote.env',
  ]) {
    assert.equal(existsSync(join(ctx.fakeRoot, rel)), false, `${rel} 不应残留`);
  }
  assert.equal(existsSync(join(ctx.deployDir, '.backup-remote-previous')), false);

  const failing = deployHarness(t, {
    action: 'apply',
    configExtra: DEPLOY_ENABLED_CONFIG,
    files: {
      'usr/local/lib/ai-sota/backup-remote.sh': 'old-script\n',
      'etc/systemd/system/ai-sota-backup-remote.service': 'old-service\n',
      'etc/systemd/system/ai-sota-backup-remote.timer': 'old-timer\n',
      'etc/ai-sota-backup-remote.env': 'old-env\n',
    },
    timerState: { enabled: 'enabled', active: 'active' },
    env: { FAKE_SYSTEMCTL_FAIL_ENABLE: '1' },
  });
  assert.equal(failing.result.status, 1);
  assert.match(`${failing.result.stdout}${failing.result.stderr}`, /恢复上一份异地上传配置失败/);
  assert.equal(existsSync(join(failing.deployDir, '.backup-remote-previous')), true, '恢复失败时保留回滚副本');
});

test('回滚时停止命令或状态确认失败均保留副本', (t) => {
  const files = {
    'usr/local/lib/ai-sota/backup-remote.sh': 'old-script\n',
    'etc/systemd/system/ai-sota-backup-remote.service': 'old-service\n',
    'etc/systemd/system/ai-sota-backup-remote.timer': 'old-timer\n',
    'etc/ai-sota-backup-remote.env': 'old-env\n',
  };
  for (const [timerState, env] of [
    [{ enabled: 'disabled', active: 'inactive' }, { FAKE_SYSTEMCTL_FAIL_RESTART: '1', FAKE_SYSTEMCTL_FAIL_STOP: '1' }],
    [{ enabled: 'enabled', active: 'active' }, { FAKE_SYSTEMCTL_FAIL_ENABLE_NOW: '1', FAKE_SYSTEMCTL_FAIL_SHOW_AFTER: 'start' }],
  ]) {
    const ctx = deployHarness(t, { action: 'apply', configExtra: DEPLOY_ENABLED_CONFIG, files, timerState, env });
    assert.equal(ctx.result.status, 1);
    assert.match(ctx.result.stderr, /无法启用异地上传定时器/);
    assert.match(`${ctx.result.stdout}${ctx.result.stderr}`, /恢复上一份异地上传配置失败/);
    assert.equal(readFileSync(join(ctx.fakeRoot, 'etc/ai-sota-backup-remote.env'), 'utf8'), 'old-env\n');
    assert.equal(readFileSync(join(ctx.deployDir, '.backup-remote-previous/ai-sota-backup-remote.env'), 'utf8'), 'old-env\n');
  }
});

