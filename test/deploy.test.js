// 部署配置校验使用假的 SSH，避免测试连接或修改服务器。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { trustedSiteOrigin } from '../src/lib/site-url.js';
import { openDb } from '../src/db.js';

const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

function checkConfig(extra, { withoutNode = false, withoutPython = false, skipTests = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'topic-deploy-'));
  try {
    writeFileSync(join(dir, 'ssh'), '#!/bin/sh\necho TEST_SSH_REACHED >&2\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(dir, 'docker'), `#!/bin/sh
if [ "$1" = run ]; then
  echo TEST_VALIDATOR_DOCKER >&2
  for last in "$@"; do :; done
  exec ${shellQuote(process.execPath)} ${shellQuote(resolve('scripts/check-public-url.mjs'))} "$last"
fi
case "$1" in --version) echo "Docker version 0.0.0";; *) exit 0;; esac
`, { mode: 0o755 });
    // 仅在测试 shell 中模拟缺少 Node，Docker 假命令仍调用真实的共用解析器。
    const init = join(dir, 'bash-init');
    const hidden = [withoutNode && 'node', withoutPython && 'python3'].filter(Boolean).join('|') || '__none__';
    writeFileSync(init, `command() { if [ "$1" = -v ]; then case "\${2:-}" in ${hidden}) return 1 ;; esac; fi; builtin command "$@"; }\n`);
    const config = join(dir, 'deploy.env');
    writeFileSync(config, `DEPLOY_HOST=test-server\nDOMAIN=:80\nSMTP_HOST=smtp.example.com\n${extra}\n`);
    return spawnSync('bash', ['deploy/deploy.sh', '--config', config, ...(skipTests ? ['--skip-tests'] : []), '--yes'], {
      encoding: 'utf8', timeout: 5000,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PUBLIC_URL: '', CHECK_URL: '', BASH_ENV: withoutNode || withoutPython ? init : '' },
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('HTTP SMTP 部署缺少可信站点地址时在连接服务器前拒绝', () => {
  const result = checkConfig('');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /启用议题发信须配置 PUBLIC_URL/);
  assert.ok(!`${result.stdout}${result.stderr}`.includes('TEST_SSH_REACHED'));
});

test('HTTP SMTP 部署接受显式地址与 http:// 域名，并回显最终采用的邮件地址', () => {
  for (const extra of ['PUBLIC_URL=http://reports.test', 'DOMAIN=http://reports.test']) {
    const result = checkConfig(extra);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /无法通过 SSH 连接 test-server/);
    assert.ok(!result.stderr.includes('启用议题发信须配置 PUBLIC_URL'));
    assert.match(result.stdout, /议题邮件链接使用的对外地址：http:\/\/reports\.test/);
  }
  const bad = checkConfig('PUBLIC_URL=http://reports.test/path');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /PUBLIC_URL 须为完整/);
});

test('CHECK_URL 只用于连通性检查，不作为邮件链接地址', () => {
  for (const url of ['http://reports.test', 'http://10.0.0.5/healthz']) {
    const result = checkConfig(`CHECK_URL=${url}`);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /启用议题发信须配置 PUBLIC_URL/);
    assert.ok(!`${result.stdout}${result.stderr}`.includes('TEST_SSH_REACHED'));
  }
});

test('部署和应用的端口边界一致，越界端口在连接服务器前拒绝', () => {
  for (const port of ['65536', '99999']) {
    const url = `http://reports.test:${port}`;
    assert.equal(trustedSiteOrigin(url), '');
    for (const key of ['PUBLIC_URL', 'DOMAIN']) {
      const result = checkConfig(`${key}=${url}`);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /PUBLIC_URL 无效/);
      assert.ok(!result.stdout.includes('检查服务器'));
    }
  }
  for (const port of ['0', '1', '00080', '65535']) {
    const url = `http://reports.test:${port}`;
    assert.ok(trustedSiteOrigin(url));
    const result = checkConfig(`PUBLIC_URL=${url}`);
    assert.match(result.stderr, /无法通过 SSH 连接 test-server/);
  }
});

test('部署复用应用解析器拒绝非法 IPv4/IPv6，合法字面量通过', () => {
  for (const url of ['http://[:::]', 'http://[12345::]', 'http://[1:2:3:4:5:6:7:8:9]', 'http://[1::2::3]',
    'http://999.999.999.999', 'http://127.0.0.999', 'http://4294967296', 'http://reports.123']) {
    assert.equal(trustedSiteOrigin(url), '');
    for (const key of ['PUBLIC_URL', 'DOMAIN']) {
      const result = checkConfig(`${key}=${url}`);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /PUBLIC_URL 无效/);
      assert.ok(!result.stdout.includes('检查服务器'));
    }
  }
  for (const url of ['http://[::]', 'http://[::1]:3080', 'https://[2001:db8::1]', 'http://[1:2:3:4:5:6:7:8]',
    'http://127.0.0.1', 'http://127.1', 'http://0x7f000001', 'http://255.255.255.255']) {
    assert.ok(trustedSiteOrigin(url));
    assert.match(checkConfig(`PUBLIC_URL=${url}`).stderr, /无法通过 SSH 连接 test-server/);
  }
});

test('无本机 Node 时仍通过 Docker 校验路径使用应用解析器', () => {
  for (const url of ['http://[:::]', 'http://999.999.999.999', 'http://[::1]:3080', 'http://127.0.0.1']) {
    const result = checkConfig(`PUBLIC_URL=${url}`, { withoutNode: true });
    assert.match(result.stderr, /TEST_VALIDATOR_DOCKER/);
    if (trustedSiteOrigin(url)) assert.match(result.stderr, /无法通过 SSH 连接 test-server/);
    else {
      assert.match(result.stderr, /PUBLIC_URL 无效/);
      assert.ok(!result.stdout.includes('检查服务器'));
    }
  }
});

// reload_caddy 单独抽出测试：替换 compose，按脚本模拟管理接口未就绪与配置错误两种失败
function runReload(script) {
  const dir = mkdtempSync(join(tmpdir(), 'caddy-reload-'));
  try {
    const src = readFileSync('deploy/deploy.sh', 'utf8');
    const fn = src.slice(src.indexOf('reload_caddy() {'), src.indexOf('\n}\n', src.indexOf('reload_caddy() {')) + 3);
    const counter = join(dir, 'n');
    const harness = `set -euo pipefail
ok() { echo "OK $*"; }
warn() { echo "WARN $*" >&2; }
die() { echo "DIE $*" >&2; exit 1; }
compose() {
  n=$(( $(cat ${shellQuote(counter)} 2>/dev/null || echo 0) + 1 )); echo "$n" > ${shellQuote(counter)}
  case "$1 $2" in "logs --tail") echo "caddy 容器日志"; return 0 ;; esac
  ${script}
}
${fn}
reload_caddy`;
    const r = spawnSync('bash', ['-c', harness], { encoding: 'utf8', timeout: 5000, env: { ...process.env, CADDY_RELOAD_WAIT: '0', CADDY_RELOAD_TRIES: '5' } });
    return { ...r, calls: Number(readFileSync(counter, 'utf8')) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('Caddy 管理接口尚未就绪时有限重试，就绪后成功', () => {
  const r = runReload('[ "$n" -le 2 ] && { echo "Error: sending configuration to instance: performing request: Post \\"http://127.0.0.1:2019/load\\": dial tcp 127.0.0.1:2019: connect: connection refused"; return 1; }; return 0');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /OK Caddy 已加载最新配置/);
  assert.equal(r.calls, 3);
});

test('Caddyfile 解析错误立即中止，并输出 reload 客户端的错误原文', () => {
  const r = runReload('echo "Error: adapting config using caddyfile: Caddyfile:7: unrecognized directive: bogus"; return 1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Caddyfile:7: unrecognized directive: bogus/);
  assert.match(r.stderr, /DIE Caddy 未能加载新配置/);
  assert.equal(r.calls, 2, '配置错误不重试：一次 reload 加一次读取容器日志');
});

test('管理接口始终不可用时重试有上限', () => {
  const r = runReload('echo "service \\"caddy\\" is not running"; return 1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is not running/);
  assert.equal(r.calls, 5 + 1);
});

// 讨论组项目版本固定：默认同步 discuss/discussion-group.lock 中的已验证提交；其他版本视为未验证，必须运行兼容测试
test('讨论组项目默认使用锁定的已验证提交，其他版本不能跳过测试，均在连接服务器前判定', () => {
  const repo = mkdtempSync(join(tmpdir(), 'discussion-repo-'));
  try {
    const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    git('init', '-q');
    writeFileSync(join(repo, 'CLAUDE.md'), '# 规约\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
    const head = git('rev-parse', 'HEAD').stdout.trim();
    const base = `PUBLIC_URL=http://reports.test\nDISCUSS_ENABLED=true\nDISCUSS_DIR=/data/discussion\nDISCUSS_REPO_DIR=${repo}`;
    const pinned = readFileSync('discuss/discussion-group.lock', 'utf8').match(/^DISCUSSION_COMMIT=([0-9a-f]{40})$/m)[1];

    const missing = checkConfig(base);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, new RegExp(`中没有提交 ${pinned}，请先在该仓库执行 git fetch`));
    assert.ok(!missing.stderr.includes('TEST_SSH_REACHED'));

    const skipped = checkConfig(`${base}\nDISCUSS_REPO_REF=HEAD`);
    assert.equal(skipped.status, 1);
    assert.match(skipped.stderr, new RegExp(`${head.slice(0, 12)} 不是已验证版本.*不能使用 --skip-tests`));
    assert.ok(!skipped.stderr.includes('TEST_SSH_REACHED'));

    const tested = checkConfig(`${base}\nDISCUSS_REPO_REF=HEAD`, { skipTests: false });
    assert.match(tested.stdout, new RegExp(`讨论组项目使用未验证版本 ${head.slice(0, 12)}`));
    assert.match(tested.stderr, /无法通过 SSH 连接 test-server/, '版本判定通过后才连接服务器');

    // 兼容测试依赖 python3：缺少时在连接服务器前中止，而不是让测试跳过后继续部署
    const noPython = checkConfig(`${base}\nDISCUSS_REPO_REF=HEAD`, { skipTests: false, withoutPython: true });
    assert.equal(noPython.status, 1);
    assert.match(noPython.stderr, /本机缺少 python3/);
    assert.ok(!noPython.stderr.includes('TEST_SSH_REACHED'));
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('cmd_rollback 在目标版本低于当前数据库 schema 时阻止回滚并提示恢复备份', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-test-'));
  try {
    const src = readFileSync('deploy/deploy.sh', 'utf8');
    const fn = src.slice(src.indexOf('cmd_rollback() {'), src.indexOf('\n}\n', src.indexOf('cmd_rollback() {')) + 3);
    const harness = `set -euo pipefail
DEPLOY_DIR=/opt/test
IMAGE=ai-report-site
SUDO=""
ok() { echo "OK $*"; }
warn() { echo "WARN $*" >&2; }
die() { echo "DIE $*" >&2; exit 1; }
detect_remote() { :; }
rsh() {
  case "$*" in
    *"tail -2"*"head -1"*) echo "v1.18.0" ;;
    *"tail -1"*) echo "v1.19.0" ;;
    *"ls -t"*) echo "site-20261015-120000.db" ;;
    *) echo "" ;;
  esac
}
get_db_schema_version() { echo "13"; }
get_image_max_schema() { echo "10"; }
confirm() { return 0; }
step() { :; }
compose() { :; }
wait_healthy() { return 0; }
${fn}
cmd_rollback`;
    const r = spawnSync('bash', ['-c', harness], { encoding: 'utf8', timeout: 5000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /当前数据库版本为 v13，而回滚目标版本 v1.18.0 仅支持到 v10/);
    assert.match(r.stderr, /跨数据库迁移的回滚必须恢复升级前备份/);
    assert.match(r.stdout, /site-20261015-120000\.db/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('deploy.sh 中的 get_db_schema_version 能正确从真实数据库读取 schema_version', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'schema-test-'));
  const dbFile = join(dir, 'site.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const db = openDb(dbFile);
  assert.equal(db.getMeta('schema_version'), '32');
  db.close();

  const src = readFileSync('deploy/deploy.sh', 'utf8');
  const match = src.match(/get_db_schema_version\(\)\s*\{[\s\S]*?node -e '([\s\S]*?)'/);
  assert.ok(match, '未能从 deploy.sh 提取到 get_db_schema_version 脚本');
  // 经 bash 双引号展开后 \" 还原为 "
  const nodeScript = match[1].replaceAll('\\"', '"').replaceAll('/data/site.db', dbFile.replaceAll('\\', '/'));

  const r = spawnSync(process.execPath, ['-e', nodeScript], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '32');
});

test('cmd_rollback 在版本无法确认时主动停止回滚', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-unknown-'));
  try {
    const src = readFileSync('deploy/deploy.sh', 'utf8');
    const fn = src.slice(src.indexOf('cmd_rollback() {'), src.indexOf('\n}\n', src.indexOf('cmd_rollback() {')) + 3);
    const harness = `set -euo pipefail
DEPLOY_DIR=/opt/test
IMAGE=ai-report-site
SUDO=""
ok() { echo "OK $*"; }
warn() { echo "WARN $*" >&2; }
die() { echo "DIE $*" >&2; exit 1; }
detect_remote() { :; }
rsh() {
  case "$*" in
    *"tail -2"*"head -1"*) echo "v1.18.0" ;;
    *"tail -1"*) echo "v1.19.0" ;;
    *"ls -t"*) echo "site-20261015-120000.db" ;;
    *) echo "" ;;
  esac
}
get_db_schema_version() { return 1; }
get_image_max_schema() { echo "10"; }
confirm() { return 0; }
step() { :; }
compose() { :; }
wait_healthy() { return 0; }
${fn}
cmd_rollback`;
    const r = spawnSync('bash', ['-c', harness], { encoding: 'utf8', timeout: 5000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /无法确认当前数据库版本/);
    assert.match(r.stderr, /已停止自动回滚/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('健康检查失败自动回滚：当存在升级前备份时，版本未知或升高均保守恢复备份', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-auto-'));
  try {
    const src = readFileSync('deploy/deploy.sh', 'utf8');
    const startMarker = 'if [ -n "$prev" ]; then';
    const endMarker = 'wait_healthy && die "已回滚到 ${prev}，新版本 $tag 部署失败" || die "回滚后仍不健康，请登录服务器排查"';
    const startIndex = src.indexOf(startMarker);
    const endIndex = src.indexOf(endMarker) + endMarker.length + '\n    fi'.length;
    assert.ok(startIndex > 0 && endIndex > startIndex, '未能从 deploy.sh 提取自动回滚逻辑');
    const rollbackSnippet = src.slice(startIndex, endIndex);

    const runHarness = (preBackup, preSchema, curSchema) => {
      const harness = `set -euo pipefail
DEPLOY_DIR=/opt/test
IMAGE=ai-report-site
tag=v1.19.0
prev=v1.18.0
DOCKER=docker
SUDO=""
pre_backup="${preBackup}"
pre_schema="${preSchema}"
ok() { echo "OK $*"; }
warn() { echo "WARN $*" >&2; }
die() { echo "DIE $*" >&2; exit 0; }
step() { echo "STEP $*"; }
compose() { :; }
rsh() { echo "RSH $*"; }
get_db_schema_version() { echo "${curSchema}"; }
wait_healthy() { return 0; }
auto_rollback() {
${rollbackSnippet}
}
auto_rollback`;
      return spawnSync('bash', ['-c', harness], { encoding: 'utf8', timeout: 5000 });
    };

    // 1. pre_schema 为空，cur_schema 已知：保守恢复
    const r1 = runHarness('/opt/test/data/backups/site-20261015.db', '', '12');
    assert.match(r1.stderr, /升级前数据库版本未知，按可能发生迁移保守处理/);
    assert.match(r1.stdout, /自动恢复升级前数据库备份：site-20261015\.db/);
    assert.match(r1.stdout, /RSH\s+.*cp -p/);

    // 2. cur_schema 为空，pre_schema 已知：保守恢复
    const r2 = runHarness('/opt/test/data/backups/site-20261015.db', '10', '');
    assert.match(r2.stderr, /无法确认新版本数据库版本，按已发生迁移保守处理/);
    assert.match(r2.stdout, /自动恢复升级前数据库备份：site-20261015\.db/);

    // 3. cur_schema > pre_schema：恢复
    const r3 = runHarness('/opt/test/data/backups/site-20261015.db', '10', '12');
    assert.match(r3.stderr, /检测到数据库已从 v10 迁移至 v12/);
    assert.match(r3.stdout, /自动恢复升级前数据库备份：site-20261015\.db/);

    // 4. cur_schema == pre_schema：无需恢复，直接切回旧镜像
    const r4 = runHarness('/opt/test/data/backups/site-20261015.db', '10', '10');
    assert.ok(!r4.stdout.includes('自动恢复升级前数据库备份'));
    assert.match(r4.stderr, /DIE 已回滚到 v1.18.0/);

    // 5. 无升级前备份且版本未知（如部署前应用未运行）：拦截回滚，避免旧代码直接运行在迁移后的数据库上
    const r5 = runHarness('', '', '12');
    assert.match(r5.stderr, /升级前数据库版本未知，按可能发生迁移保守处理/);
    assert.match(r5.stderr, /无升级前备份可用（例如部署前应用未运行），无法安全自动回滚/);
    assert.ok(!r5.stdout.includes('RSH docker tag ai-report-site:v1.18.0'));

    // 6. 无升级前备份但明确检测到版本升高：同样拦截回滚
    const r6 = runHarness('', '10', '12');
    assert.match(r6.stderr, /检测到数据库已从 v10 迁移至 v12/);
    assert.match(r6.stderr, /无升级前备份可用/);
    assert.ok(!r6.stdout.includes('RSH docker tag ai-report-site:v1.18.0'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});




function deployFunction(name) {
  const src = readFileSync('deploy/deploy.sh', 'utf8');
  const start = src.indexOf(`${name}() {`);
  assert.ok(start >= 0);
  return src.slice(start, src.indexOf('\n}\n', start) + 3);
}

test('执行器安装和上传失败均返回失败，不能继续报告部署成功', () => {
  for (const failure of ['install', 'upload', 'version-write']) {
    const harness = `set -euo pipefail
DEPLOY_DIR=/tmp/test-release
DISCUSS_ENABLED=true
DISCUSS_USER=aidg
DISCUSS_WORKER_USER=aidg-worker
DISCUSS_DIR=/tmp/discussion
DISCUSS_COMMIT=${'a'.repeat(40)}
DISCUSS_PINNED=$DISCUSS_COMMIT
DISCUSS_REPO_DIR=/tmp/repo
DISCUSS_LOCK=${shellQuote(resolve('discuss/discussion-group.lock'))}
DISCUSS_REPO_REF=''
DISCUSS_AGENTS_UPDATE=false
DISCUSS_PLUGIN_UPDATE=false
DISCUSS_HOST_MODEL=''
DISCUSS_BWRAP_APPARMOR=true
RESTART_WORKER=false
ROOT=${shellQuote(resolve('.'))}
SUDO=''
step() { :; }
ok() { :; }
warn() { echo "$*" >&2; }
die() { echo "$*" >&2; exit 1; }
rsh() {
  case "$*" in
    'id -u') echo 0 ;;
    *'systemctl stop'*) echo WORKER_STOPPED ;;
    *"bash '"*) ${failure === 'install' ? 'echo INSTALL_FAILED; return 8' : ':'} ;;
  esac
}
rcp() {
  ${failure === 'upload' ? 'return 9' : ':'}
  case "$2" in *discussion-group.json) echo VERSION_METADATA_UPLOADED ;; esac
}
${failure === 'version-write' ? `printf() { case "$1" in '{"repo":'*) return 1 ;; esac; builtin printf "$@"; }` : ''}
discuss_archive() { echo archive; }
${deployFunction('setup_discuss')}
${deployFunction('finish_discussion_release')}
finish_discussion_release test-release
echo 部署完成`;
    const res = spawnSync('bash', ['-c', harness], { encoding: 'utf8', timeout: 5000 });
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /部署未完成/);
    assert.match(res.stdout, /WORKER_STOPPED/);
    assert.ok(!res.stdout.includes('部署完成'));
    if (failure === 'version-write') assert.ok(!res.stdout.includes('VERSION_METADATA_UPLOADED'));
  }
});

test('回滚按远端安装状态校验，不受本地关闭开关影响，探测失败不放行', () => {
  const scenarios = [
    { enabled: false, remote: 'installed', expected: '', actual: 'a'.repeat(64), status: 1 },
    { enabled: false, remote: 'installed', expected: 'a'.repeat(64), actual: 'b'.repeat(64), status: 1 },
    { enabled: false, remote: 'installed', expected: 'a'.repeat(64), actual: 'a'.repeat(64), status: 0 },
    { enabled: true, remote: 'installed', expected: 'a'.repeat(64), actual: 'b'.repeat(64), status: 1 },
    { enabled: false, remote: 'absent', expected: '', actual: '', status: 0 },
    { enabled: false, remote: 'unreachable', expected: '', actual: '', status: 1 },
    { enabled: false, remote: 'garbled', expected: '', actual: '', status: 1 },
  ];
  for (const { enabled, remote, expected, actual, status } of scenarios) {
    const harness = `set -euo pipefail
DISCUSS_ENABLED=${enabled}
DEPLOY_DIR=/tmp/test-release
${deployFunction('remote_discussion_installed')}
${deployFunction('check_discussion_rollback')}
${deployFunction('cmd_rollback')}
discussion_bundle_digest() { echo '${actual}'; }
die() { echo "$*" >&2; exit 1; }
detect_remote() { :; }
get_db_schema_version() { echo 21; }
get_image_max_schema() { echo 21; }
confirm() { return 0; }
step() { :; }
ok() { :; }
compose() { :; }
wait_healthy() { return 0; }
IMAGE=test-image
DOCKER=docker
rsh() {
 case "$*" in
  *'/opt/ai-sota-discuss/worker.py'*) ${remote === 'unreachable' ? 'return 255' : `echo '${remote}'`} ;;
  *'tail -2'*) echo previous ;;
  *'tail -1'*) echo current ;;
  *'cat '*) printf '%s' '${expected}' ;;
  *'docker tag'*) echo IMAGE_CHANGED ;;
 esac
}
cmd_rollback`;
    const res = spawnSync('bash', ['-c', harness], { encoding: 'utf8', timeout: 5000 });
    assert.equal(res.status, status, res.stdout + res.stderr);
    assert.equal(res.stdout.includes('IMAGE_CHANGED'), status === 0);
    if (remote === 'unreachable' || remote === 'garbled') assert.match(res.stderr, /状态.*中止操作/);
    else if (status) assert.match(res.stderr, /整包恢复/);
  }
});

test('完整执行器安装后才能记录发布，记录失败或摘要无效时停止 worker', () => {
  for (const scenario of ['success', 'bad-digest', 'record-failed', 'stop-failed', 'record-stop-failed']) {
    const harness = `set -euo pipefail
DISCUSS_ENABLED=true
DEPLOY_DIR=/tmp/test-release
SUDO=''
setup_discuss() { return 0; }
discussion_bundle_digest() { echo '${['bad-digest', 'stop-failed'].includes(scenario) ? '' : 'a'.repeat(64)}'; }
rsh() {
 case "$*" in
  *'systemctl stop'*) ${scenario.includes('stop-failed') ? 'return 9' : 'echo WORKER_STOPPED'} ;;
  *'mkdir -p'*) ${['record-failed', 'record-stop-failed'].includes(scenario) ? 'return 1' : 'echo VERSION_RECORDED'} ;;
 esac
}
die() { echo "$*" >&2; exit 1; }
warn() { echo "$*" >&2; }
${deployFunction('finish_discussion_release')}
finish_discussion_release test-release
echo 部署完成`;
    const res = spawnSync('bash', ['-c', harness], { encoding: 'utf8', timeout: 5000 });
    assert.equal(res.status, scenario === 'success' ? 0 : 1, res.stdout + res.stderr);
    assert.equal(res.stdout.includes('部署完成'), scenario === 'success');
    assert.equal(res.stdout.includes('WORKER_STOPPED'), scenario !== 'success' && !scenario.includes('stop-failed'));
    if (scenario.includes('stop-failed')) assert.match(res.stderr, /无法停止执行器，请立即人工停服/);
  }
});

test('远端已装执行器而本地关闭时，部署在任何版本切换前中止', () => {
  for (const remote of ['installed', 'unreachable']) {
    const harness = `set -euo pipefail
DISCUSS_ENABLED=false
DEPLOY_HOST=test-server
${deployFunction('remote_discussion_installed')}
${deployFunction('cmd_deploy')}
die() { echo "$*" >&2; exit 1; }
step() { :; }
ok() { :; }
detect_remote() { :; }
docker() { :; }
rsh() {
 case "$*" in
  *'/opt/ai-sota-discuss/worker.py'*) ${remote === 'unreachable' ? 'return 255' : 'echo installed'} ;;
  *) echo UNEXPECTED_REMOTE_OPERATION ;;
 esac
}
cmd_deploy`;
    const res = spawnSync('bash', ['-c', harness], { encoding: 'utf8', timeout: 5000 });
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.ok(!res.stdout.includes('UNEXPECTED_REMOTE_OPERATION'));
    assert.match(res.stderr, remote === 'installed' ? /先对齐部署配置/ : /无法确认远端执行器状态/);
  }
});

test('修改已安装的 AppArmor 辅助脚本会改变执行组件摘要', () => {
  const dir = mkdtempSync(join(tmpdir(), 'discussion-bundle-'));
  try {
    const files = ['worker.py', 'model_capabilities.py', 'agent-launch.sh', 'council-seats.default.json',
      'claude-routes.default.json', 'usage_collect.py', 'check-claude-hook.py', 'bwrap-apparmor.sh',
      'sudoers', 'service', 'routes'];
    for (const f of files) writeFileSync(join(dir, f), f);
    writeFileSync(join(dir, 'discussion-group.json'), JSON.stringify({ commit: 'a'.repeat(40) }));
    // 只替代远端路径及 hash 命令，以便在 macOS/Linux 均实测清单遗漏；不连接服务器。
    writeFileSync(join(dir, 'sha256sum'), `#!${process.execPath}
const fs=require('fs'), crypto=require('crypto');
const names=process.argv.slice(2);
for(const name of names.length?names:['-']) {
 const data=fs.readFileSync(name==='-'?0:name);
 process.stdout.write(crypto.createHash('sha256').update(data).digest('hex')+'  '+name+'\\n');
}
`, { mode: 0o755 });
    const setup = spawnSync('mkdir', ['-p', join(dir, 'discussion-scripts')]);
    assert.equal(setup.status, 0);
    writeFileSync(join(dir, 'discussion-scripts', 'entry.sh'), 'entry');
    const fn = deployFunction('discussion_bundle_digest').replace('cd /opt/ai-sota-discuss', `cd ${shellQuote(dir)}`)
      .replace('/etc/sudoers.d/ai-sota-discuss', shellQuote(join(dir, 'sudoers')))
      .replace('/etc/systemd/system/ai-sota-discuss.service', shellQuote(join(dir, 'service')))
      .replace('/etc/ai-sota-routes.json', shellQuote(join(dir, 'routes')));
    const run = () => {
      const res = spawnSync('bash', ['-c', `set -euo pipefail\nSUDO=''\nrsh() { bash -s; }\n${fn}\ndiscussion_bundle_digest`], {
        encoding: 'utf8', timeout: 5000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout.trim(), /^[0-9a-f]{64}$/);
      return res.stdout.trim();
    };
    const before = run();
    writeFileSync(join(dir, 'bwrap-apparmor.sh'), 'changed');
    assert.notEqual(run(), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('自动部署脚本校验工作区及有效的讨论组 ref，只有干净镜像才可标注源码提交', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'deploy-image-revision-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  for (const dir of ['src', '_discuss/repo', 'public/vendor']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, '.gitignore'), 'src/local.js\n/public/vendor/\n');
  writeFileSync(join(root, 'src/main.js'), 'tracked\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'image source');
  const sha = git('rev-parse', 'HEAD');
  writeFileSync(join(root, '_discuss/repo/checkout'), 'not in the image\n');
  writeFileSync(join(root, 'public/vendor/generated.js'), 'regenerated inside the image\n');
  const lock = 'a'.repeat(40);
  const check = (mode, extra = {}) => spawnSync('bash', ['-uc', `set -e
${deployFunction('clean_image_revision')}
${deployFunction('check_auto_deploy_inputs')}
die() { echo "$*" >&2; exit 1; }
${mode}`], {
    encoding: 'utf8', env: {
      ...process.env, ROOT: root, AUTO_MERGE_SHA: sha, DISCUSS_PINNED: lock,
      DISCUSS_REPO_REF: '', RESTART_WORKER: 'false', SKIP_TESTS: 'false', ...extra,
    },
  });
  assert.equal(check('clean_image_revision').stdout.trim(), sha);
  assert.equal(check('check_auto_deploy_inputs').status, 0);
  assert.equal(check('check_auto_deploy_inputs', { DISCUSS_REPO_REF: lock }).status, 0);
  assert.match(check('check_auto_deploy_inputs', { DISCUSS_REPO_REF: 'other-ref' }).stderr, /禁止覆盖讨论组锁定版本/);
  assert.equal(check('check_auto_deploy_inputs', { AUTO_MERGE_SHA: '', DISCUSS_REPO_REF: 'other-ref' }).status, 0);
  writeFileSync(join(root, 'src/local.js'), 'ignored file that would be copied by Docker\n');
  assert.equal(check('clean_image_revision').status, 1);
  rmSync(join(root, 'src/local.js'));
  writeFileSync(join(root, 'src/main.js'), 'working copy drift\n');
  assert.equal(check('clean_image_revision').status, 1);
  assert.match(check('check_auto_deploy_inputs').stderr, /干净的工作区/);
});

test('部署构建上下文排除 Python 字节码缓存', () => {
  const dockerignore = readFileSync('.dockerignore', 'utf8').split('\n');
  assert.ok(dockerignore.includes('**/__pycache__'));
  assert.ok(dockerignore.includes('**/*.pyc'));
});

test('Cloudflare 凭据格式在连接服务器前校验，示例配置仅含注释占位符', () => {
  const example = readFileSync('deploy/deploy.env.example', 'utf8');
  assert.match(example, /^# CLOUDFLARE_ZONE_ID=\s*$/m);
  assert.match(example, /^# CLOUDFLARE_API_TOKEN=\s*$/m);
  assert.doesNotMatch(example, /^\s*CLOUDFLARE_ZONE_ID=\S/m);
  assert.doesNotMatch(example, /^\s*CLOUDFLARE_API_TOKEN=\S/m);
  for (const [line, pattern] of [
    ['CLOUDFLARE_ZONE_ID=bad/zone', /CLOUDFLARE_ZONE_ID 须为/],
    ['CLOUDFLARE_ZONE_ID=bad zone', /CLOUDFLARE_ZONE_ID 须为/],
    ["CLOUDFLARE_API_TOKEN=bad'token", /CLOUDFLARE_API_TOKEN 不能包含换行或单引号/],
  ]) {
    const result = checkConfig(line);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, pattern);
    assert.ok(!`${result.stdout}${result.stderr}`.includes('TEST_SSH_REACHED'), '非法凭据须在连接服务器前拦截');
  }
});

test('Cloudflare 凭据同步：未写保留、空值清除、非空字面写入且不回显明文', () => {
  const sourceDeploy = (configExtra, scriptBody, envOverrides = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-deploy-'));
    try {
      const config = join(dir, 'deploy.env');
      writeFileSync(config, `DEPLOY_HOST=test-server\nDOMAIN=:80\n${configExtra}\n`);
      const log = join(dir, 'rsh.log');
      const written = join(dir, 'written.log');
      writeFileSync(log, '');
      writeFileSync(written, '');
      const harness = `set -- --config ${shellQuote(config)} --yes
source ${shellQuote(resolve('deploy/deploy.sh'))}
LOG=${shellQuote(log)}
WRITTEN=${shellQuote(written)}
ok() { printf 'OK %s\\n' "$*"; }
warn() { printf 'WARN %s\\n' "$*" >&2; }
rsh() {
  local cmd="$*"
  printf '%s\\n' "$cmd" >> "$LOG"
  if [[ "$cmd" == *".env.new"* && "$cmd" == *"grep -v"* ]]; then
    cat >> "$WRITTEN"
  fi
}
${scriptBody}`;
      // 不继承测试进程可能存在的真实 Cloudflare 环境变量；仅使用用例显式构造的父进程变量。
      const env = { ...process.env, PUBLIC_URL: '', CHECK_URL: '' };
      for (const key of ['CLOUDFLARE_ZONE_ID', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ZONE_ID_CLEAR', 'CLOUDFLARE_API_TOKEN_CLEAR']) delete env[key];
      Object.assign(env, envOverrides);
      const res = spawnSync('bash', ['-c', harness], { encoding: 'utf8', timeout: 5000, env });
      return {
        status: res.status, stdout: res.stdout, stderr: res.stderr,
        log: readFileSync(log, 'utf8'), written: readFileSync(written, 'utf8'),
      };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  // 配置文件缺行时，即使父进程导出了同名凭据与 CLEAR 标志也必须完整保留服务器 .env 且不回显
  const parentZone = 'parent-zone-sentinel';
  const parentToken = 'parent-token-sentinel';
  const preserved = sourceDeploy('', 'sync_cloudflare_env', {
    CLOUDFLARE_ZONE_ID: parentZone,
    CLOUDFLARE_API_TOKEN: parentToken,
    CLOUDFLARE_ZONE_ID_CLEAR: 'true',
    CLOUDFLARE_API_TOKEN_CLEAR: 'true',
  });
  assert.equal(preserved.status, 0, preserved.stderr);
  assert.ok(!preserved.log.trim(), '未写该行时不触碰服务器 .env');
  assert.ok(!preserved.written, '未写该行时不写入继承的父进程值');
  assert.ok(!preserved.stdout.includes(parentZone));
  assert.ok(!preserved.stdout.includes(parentToken));
  assert.ok(!preserved.stdout.includes('已同步'));
  assert.ok(!preserved.stdout.includes('已清除'));

  const literalToken = 'tok-$HOME-#1';
  const written = sourceDeploy(`CLOUDFLARE_ZONE_ID=zone_abc\nCLOUDFLARE_API_TOKEN='${literalToken}'`, 'sync_cloudflare_env');
  assert.equal(written.status, 0, written.stderr);
  assert.match(written.stdout, /CLOUDFLARE_ZONE_ID=（已同步，不显示）/);
  assert.match(written.stdout, /CLOUDFLARE_API_TOKEN=（已同步，不显示）/);
  assert.ok(!written.stdout.includes('zone_abc'));
  assert.ok(!written.stdout.includes(literalToken));
  assert.equal(written.written.trim(), `CLOUDFLARE_ZONE_ID='zone_abc'\nCLOUDFLARE_API_TOKEN='${literalToken}'`);
  assert.match(written.log, /grep -v '\^CLOUDFLARE_ZONE_ID='/);
  assert.match(written.log, /grep -v '\^CLOUDFLARE_API_TOKEN='/);

  const cleared = sourceDeploy('CLOUDFLARE_ZONE_ID=\nCLOUDFLARE_API_TOKEN=clear-me-token', 'sync_cloudflare_env');
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.match(cleared.stdout, /已清除服务器上的 CLOUDFLARE_ZONE_ID/);
  assert.match(cleared.stdout, /CLOUDFLARE_API_TOKEN=（已同步，不显示）/);
  assert.ok(!cleared.stdout.includes('clear-me-token'));
  assert.equal(cleared.written.trim(), "CLOUDFLARE_API_TOKEN='clear-me-token'");
  assert.match(cleared.log, /grep -Ev '\^\[\[:space:\]\]\*CLOUDFLARE_ZONE_ID\[\[:space:\]\]\*='/);
  assert.doesNotMatch(cleared.log, /grep -Ev '\^\[\[:space:\]\]\*CLOUDFLARE_API_TOKEN/);
});

test('自动部署从运行镜像读取已部署提交，目标已上线时跳过维护与重复切换', () => {
  const revision = 'a'.repeat(40);
  const probe = (imageRevision, range) => spawnSync('bash', ['-uc', `set -e
${deployFunction('check_auto_deploy')}
die() { echo "$*" >&2; exit 1; }
ok() { echo "$*"; }
check_auto_maintenance() { echo "CHECK_MAINTENANCE"; }
node() { printf '%s\\n' "$RANGE"; }
rsh() {
  case "$*" in
    *tail*) echo "20261201-000000-${revision.slice(0, 7)}" ;;
    *'image inspect'*) printf 'sha256:test %s\\n' "$IMAGE_REVISION" ;;
    *'inspect --type container'*) echo "healthy sha256:test" ;;
  esac
}
check_auto_deploy
echo "CONTINUE_DEPLOY"
`], {
    encoding: 'utf8', env: {
      ...process.env, ROOT: process.cwd(), DEPLOY_DIR: '/opt/test', IMAGE: 'ai-report-site',
      DOCKER: 'docker', IMAGE_REVISION: imageRevision, RANGE: range,
    },
  });
  const deployed = probe(revision, 'already-deployed');
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /跳过重复切换，继续独立健康核验/);
  assert.doesNotMatch(deployed.stdout, /CHECK_MAINTENANCE|CONTINUE_DEPLOY/);
  const fresh = probe(revision, 'forward');
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.stdout, /CHECK_MAINTENANCE\nCONTINUE_DEPLOY/);
  for (const label of ['', 'b'.repeat(40)]) {
    const unverified = probe(label, 'forward');
    assert.equal(unverified.status, 1);
    assert.match(unverified.stderr, /缺少与发布记录一致的干净构建提交/);
    assert.doesNotMatch(unverified.stdout, /CONTINUE_DEPLOY/);
  }
});

test('两套部署脚本补齐智谱官方路由并保留已有自定义端点和凭据引用', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zhipu-routes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const defaults = resolve('discuss/claude-routes.default.json');
  const target = join(dir, 'routes.json');
  const id = 'route-zhipu-compat';
  for (const script of ['deploy/deploy.sh', 'deploy/discuss-setup.sh']) {
    const source = readFileSync(script, 'utf8').replaceAll('\\\\', '\\').replaceAll('\\"', '"');
    const code = source.match(/import json, sys, os\ndefault_path, target_path[\s\S]*?路由自动合并跳过：.*?file=sys.stderr\)/)?.[0];
    assert.ok(code, script);
    for (const existing of [[], [{ id, endpoint: 'https://custom.invalid', credentialRef: 'custom' }]]) {
      writeFileSync(target, JSON.stringify({ routes: existing }));
      const result = spawnSync('python3', ['-c', code, defaults, target], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      const routes = JSON.parse(readFileSync(target, 'utf8')).routes.filter(r => r.id === id);
      assert.equal(routes.length, 1);
      assert.equal(routes[0].credentialRef, existing.length ? 'custom' : 'cred-zhipu-compat');
      assert.equal(routes[0].endpoint, existing.length ? 'https://custom.invalid' : 'https://open.bigmodel.cn/api/anthropic');
      assert.ok(Object.keys(routes[0].models).length);
      if (existing.length) assert.match(result.stdout, /保留现有值.*route-zhipu-compat/);
    }
  }
});
