// 部署配置校验使用假的 SSH，避免测试连接或修改服务器。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { trustedSiteOrigin } from '../src/lib/site-url.js';

const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

function checkConfig(extra, { withoutNode = false } = {}) {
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
    writeFileSync(init, 'command() { if [ "$1" = -v ] && [ "${2:-}" = node ]; then return 1; fi; builtin command "$@"; }\n');
    const config = join(dir, 'deploy.env');
    writeFileSync(config, `DEPLOY_HOST=test-server\nDOMAIN=:80\nSMTP_HOST=smtp.example.com\n${extra}\n`);
    return spawnSync('bash', ['deploy/deploy.sh', '--config', config, '--skip-tests', '--yes'], {
      encoding: 'utf8', timeout: 5000,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PUBLIC_URL: '', CHECK_URL: '', BASH_ENV: withoutNode ? init : '' },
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
