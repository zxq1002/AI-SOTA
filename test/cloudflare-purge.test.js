import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUDFLARE_PURGE_BATCH_MAX,
  CLOUDFLARE_PURGE_TIMEOUT_MS,
  buildCanonicalUrls,
  configStatus,
  createCloudflarePurger,
  sanitizeErrorMessage,
} from '../src/lib/cloudflare-purge.js';

const CONFIG = {
  publicUrl: 'https://reports.test',
  cloudflare: { zoneId: 'zone_123', apiToken: 'cf-token-secret' },
};

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  async text() {
    return typeof body === 'string' ? body : JSON.stringify(body);
  },
});

test('Cloudflare Purge 常量、配置就绪判定与规范 URL 构造', () => {
  assert.equal(CLOUDFLARE_PURGE_BATCH_MAX, 30);
  assert.equal(CLOUDFLARE_PURGE_TIMEOUT_MS, 5000);

  const ready = configStatus(CONFIG);
  assert.equal(ready.configured, true);
  assert.equal(ready.hasZoneId, true);
  assert.equal(ready.hasApiToken, true);
  assert.equal(ready.hasValidPublicUrl, true);
  assert.deepEqual(ready.missing, []);
  assert.equal(ready.origin, 'https://reports.test');
  assert.ok(!JSON.stringify(ready).includes(CONFIG.cloudflare.apiToken));
  assert.ok(!JSON.stringify(ready).includes(CONFIG.cloudflare.zoneId));

  for (const zoneId of ['', '../zone', 'zone id', 'a'.repeat(65), 'zone/id']) {
    const status = configStatus({ ...CONFIG, cloudflare: { ...CONFIG.cloudflare, zoneId } });
    assert.equal(status.configured, false, zoneId);
    assert.ok(status.missing.includes('CLOUDFLARE_ZONE_ID'));
  }
  for (const apiToken of ['', 'token\nleak', 'token\rleak']) {
    const status = configStatus({ ...CONFIG, cloudflare: { ...CONFIG.cloudflare, apiToken } });
    assert.equal(status.configured, false);
    assert.ok(status.missing.includes('CLOUDFLARE_API_TOKEN'));
  }
  for (const publicUrl of ['', 'https://reports.test/path', 'ftp://reports.test', 'javascript:alert(1)']) {
    const status = configStatus({ ...CONFIG, publicUrl });
    assert.equal(status.configured, false, publicUrl);
    assert.ok(status.missing.includes('PUBLIC_URL'));
  }

  assert.deepEqual(
    buildCanonicalUrls('https://reports.test', [
      '/r/%E4%B8%AD%E6%96%87/raw.md',
      '/r/a?x=1',
      '/r/a?x=2',
      '/r/%E4%B8%AD%E6%96%87/raw.md',
      '//evil.test/x',
      '/\\evil',
      '/r/a\nb',
      'https://evil.test/r/a',
      '',
      42,
    ]),
    [
      'https://reports.test/r/%E4%B8%AD%E6%96%87/raw.md',
      'https://reports.test/r/a?x=1',
      'https://reports.test/r/a?x=2',
    ],
  );
  assert.deepEqual(buildCanonicalUrls('https://reports.test/path', ['/r/a']), []);
  assert.deepEqual(buildCanonicalUrls('https://reports.test', '/r/a'), []);
});

test('Purge 协议：Bearer 请求、绝对 URL 去重与按 30 条分批', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return jsonResponse(200, { success: true });
  };
  const purger = createCloudflarePurger(CONFIG, fetchImpl);
  const paths = Array.from({ length: 65 }, (_, i) => `/r/p${i}`);
  const result = await purger.purgePaths([...paths, ...paths.slice(0, 5), '/r/p1']);
  assert.deepEqual(result, { ok: true, status: 'ok', requested: 65, purged: 65, batches: 3 });
  assert.equal(calls.length, 3);
  for (const [i, call] of calls.entries()) {
    assert.equal(call.url, 'https://api.cloudflare.com/client/v4/zones/zone_123/purge_cache');
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.headers.Authorization, 'Bearer cf-token-secret');
    assert.equal(call.init.headers['Content-Type'], 'application/json');
    assert.ok(call.init.signal instanceof AbortSignal);
    assert.ok(call.body.files.every((u) => u.startsWith('https://reports.test/r/p')));
    assert.equal(call.body.files.length, i === 2 ? 5 : 30);
  }
  assert.equal(new Set(calls.flatMap((c) => c.body.files)).size, 65);

  const noop = await purger.purgePaths([]);
  assert.deepEqual(noop, { ok: true, status: 'noop', requested: 0, purged: 0, batches: 0 });
  assert.equal(calls.length, 3);
});

test('Purge 未配置：不发请求、缺失项只含环境变量名且不泄露凭据', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonResponse(200, { success: true }); };
  const unconfigured = createCloudflarePurger({
    publicUrl: 'https://reports.test',
    cloudflare: { zoneId: 'zone_123', apiToken: 'bad\nsecret-token' },
  }, fetchImpl);
  const result = await unconfigured.purgePaths(['/r/a']);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'unconfigured');
  assert.equal(result.batches, 0);
  assert.equal(result.purged, 0);
  assert.equal(result.requested, 1);
  assert.ok(result.missing.includes('CLOUDFLARE_API_TOKEN'));
  assert.match(result.error, /未配置/);
  assert.ok(!JSON.stringify(result).includes('secret-token'));
  assert.equal(calls, 0);

  const invalidUrl = createCloudflarePurger({
    publicUrl: 'https://reports.test/path',
    cloudflare: { zoneId: 'zone_123', apiToken: 'secret-token' },
  }, fetchImpl);
  const invalid = await invalidUrl.purgePaths(['/r/a']);
  assert.equal(invalid.status, 'unconfigured');
  assert.equal(invalid.requested, 0);
  assert.ok(invalid.missing.includes('PUBLIC_URL'));
  assert.ok(!JSON.stringify(invalid).includes('secret-token'));
  assert.equal(calls, 0);
});

test('Purge 严格成功判定、失败即止与脱敏截断', async () => {
  const seen = [];
  const scripted = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    const next = scripted.shift();
    if (typeof next === 'function') return next(url, init);
    return next;
  };

  scripted.push(jsonResponse(200, {
    success: false,
    errors: [{
      code: 1000,
      message: `invalid token cf-token-secret zone zone_123 /zones/zone_123/purge_cache Authorization: Bearer cf-token-secret\n${'x'.repeat(400)}`,
    }],
  }));
  const purger = createCloudflarePurger(CONFIG, fetchImpl);
  const first = await purger.purgePaths(Array.from({ length: 31 }, (_, i) => `/r/f${i}`));
  assert.equal(first.ok, false);
  assert.equal(first.status, 'failed');
  assert.equal(first.httpStatus, 200);
  assert.equal(first.requested, 31);
  assert.equal(first.purged, 0);
  assert.equal(first.batches, 1);
  assert.equal(seen.length, 1, '失败后停止后续批次');
  assert.match(first.error, /\[1000\]/);
  assert.ok(!first.error.includes('cf-token-secret'));
  assert.ok(!first.error.includes('zone_123'), 'Zone ID 同样不得出现在错误摘要中');
  assert.ok(!/authorization|bearer/i.test(first.error));
  assert.ok(!first.error.includes('\n'));
  assert.ok(first.error.length <= 240);

  seen.length = 0;
  scripted.push(jsonResponse(200, { success: true }), jsonResponse(500, { success: false, errors: [{ code: 500, message: 'boom' }] }));
  const second = await purger.purgePaths(Array.from({ length: 65 }, (_, i) => `/r/s${i}`));
  assert.equal(second.ok, false);
  assert.equal(second.status, 'failed');
  assert.equal(second.httpStatus, 500);
  assert.equal(second.requested, 65);
  assert.equal(second.purged, 30);
  assert.equal(second.batches, 2);
  assert.equal(seen.length, 2);

  seen.length = 0;
  scripted.push(jsonResponse(429, { success: false, errors: [{ code: 429, message: 'rate limited' }] }));
  const rateLimited = await purger.purgePaths(['/r/one']);
  assert.equal(rateLimited.status, 'failed');
  assert.equal(rateLimited.httpStatus, 429);
  assert.equal(rateLimited.purged, 0);

  scripted.push(jsonResponse(200, 'not-json'));
  const invalidJson = await purger.purgePaths(['/r/two']);
  assert.equal(invalidJson.status, 'failed');
  assert.match(invalidJson.error, /JSON/);

  scripted.push(jsonResponse(502, 'bad gateway https://api.cloudflare.com/client/v4/zones/zone_123/purge_cache Authorization: Bearer cf-token-secret'));
  const nonJsonError = await purger.purgePaths(['/r/non-json-error']);
  assert.equal(nonJsonError.ok, false);
  assert.equal(nonJsonError.status, 'failed');
  assert.equal(nonJsonError.httpStatus, 502);
  assert.ok(!nonJsonError.error.includes('zone_123'));
  assert.ok(!nonJsonError.error.includes('cf-token-secret'));
  assert.ok(!/authorization|bearer/i.test(nonJsonError.error));

  scripted.push(() => {
    throw new Error('network failure POST https://api.cloudflare.com/client/v4/zones/zone_123/purge_cache Authorization: Bearer cf-token-secret');
  });
  const network = await purger.purgePaths(['/r/three']);
  assert.equal(network.ok, false);
  assert.equal(network.status, 'failed');
  assert.ok(!network.error.includes('cf-token-secret'));
  assert.ok(!network.error.includes('zone_123'));
  assert.ok(!/authorization|bearer/i.test(network.error));
});

test('Purge 超时中止：AbortSignal 超时与拒绝 TimeoutError 均归类为 timeout', async () => {
  const hanging = createCloudflarePurger(CONFIG, () => new Promise(() => {}), { timeoutMs: 25 });
  const started = Date.now();
  const timedOut = await hanging.purgePaths(['/r/hang']);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.status, 'timeout');
  assert.equal(timedOut.batches, 1);
  assert.match(timedOut.error, /超时/);
  assert.ok(Date.now() - started < 2000);

  const aborted = createCloudflarePurger(CONFIG, async (url, init) => {
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
  }, { timeoutMs: 25 });
  const reason = await aborted.purgePaths(['/r/abort']);
  assert.equal(reason.status, 'timeout');

  const rejected = createCloudflarePurger(CONFIG, async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  const named = await rejected.purgePaths(['/r/named']);
  assert.equal(named.status, 'timeout');
  assert.ok(!named.error.includes('cf-token-secret'));

  const slowBody = createCloudflarePurger(CONFIG, async () => ({
    ok: true,
    status: 200,
    text() { return new Promise(() => {}); },
  }), { timeoutMs: 25 });
  const slow = await slowBody.purgePaths(['/r/slow-body']);
  assert.equal(slow.ok, false);
  assert.equal(slow.status, 'timeout');
  assert.equal(slow.batches, 1);
  assert.ok(!slow.error.includes('cf-token-secret'));
});

test('sanitizeErrorMessage 截断并剔除令牌、Zone ID 与 Authorization/Bearer 片段', () => {
  const token = 'tok-abc_123';
  const zone = 'zone-secret_456';
  const message = `Authorization: Bearer ${token} zone ${zone} /zones/${zone}/purge_cache failed ${token} ${'z'.repeat(400)}`;
  const clean = sanitizeErrorMessage(message, token, zone);
  assert.ok(clean.length <= 240);
  assert.ok(!clean.includes(token));
  assert.ok(!clean.includes(zone));
  assert.ok(!/authorization|bearer/i.test(clean));
  assert.equal(sanitizeErrorMessage('  \n  ', token, zone), '未知错误');
  assert.ok(sanitizeErrorMessage(`/zones/${encodeURIComponent(zone)}/purge_cache`, token, zone).indexOf(zone) < 0);
});
