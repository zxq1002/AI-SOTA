// 以真实服务入口检查配置告警，数据库隔离在临时目录，监听随机回环端口。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

async function startupLogs(publicUrl) {
  const dir = mkdtempSync(join(tmpdir(), 'public-url-startup-'));
  const child = spawn(process.execPath, ['src/server.js'], {
    env: { ...process.env, NODE_ENV: 'production', DATA_DIR: dir, LOCAL_CONFIG: join(dir, 'none.json'),
      HOST: '127.0.0.1', PORT: '0', PUBLIC_URL: publicUrl, ADMIN_PASSWORD: 'test-admin-password',
      SESSION_SECRET: 'test-session', LOG_LEVEL: 'info', SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '',
      SECURE_COOKIES: 'false', PUBLISH_TOKEN: '', DISCUSS_WORKER_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let logs = '';
  let timer;
  try {
    await new Promise((ready, failed) => {
      const collect = (chunk) => { logs += chunk.toString(); if (logs.includes('Server listening')) ready(); };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.once('error', failed);
      child.once('exit', () => failed(new Error(`服务未正常启动：${logs}`)));
      // 冷启动需加载生产依赖；监听就绪即返回，仅保留卡死上限。
      timer = setTimeout(() => failed(new Error(`等待启动超时：${logs}`)), 20000);
    });
    return logs;
  } finally {
    clearTimeout(timer);
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await closed; } finally { clearTimeout(killTimer); rmSync(dir, { recursive: true, force: true }); }
  }
}

test('启动告警区分未配置与已设置但无效的 PUBLIC_URL，服务仍正常启动', async () => {
  for (const value of ['http://[:::]', 'http://999.999.999.999', 'http://reports.test:99999', 'https://reports.test/base']) {
    const logs = await startupLogs(value);
    assert.match(logs, /PUBLIC_URL 已设置但无效/);
    assert.match(logs, /议题发信已关闭/);
    assert.ok(!logs.includes('未配置 PUBLIC_URL：'));
  }
  const missing = await startupLogs('');
  assert.match(missing, /未配置 PUBLIC_URL：/);
  assert.ok(!missing.includes('PUBLIC_URL 已设置但无效'));
  const valid = await startupLogs('http://reports.test');
  assert.ok(!valid.includes('PUBLIC_URL 已设置但无效'));
  assert.ok(!valid.includes('未配置 PUBLIC_URL：'));
});
