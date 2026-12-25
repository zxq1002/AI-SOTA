import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  CLOUDFLARE_ANALYTICS_TIMEOUT_MS,
  CLOUDFLARE_GRAPHQL_ENDPOINT,
  analyticsConfigStatus,
  buildViewsWindow,
  createCloudflareAnalytics,
} from '../src/lib/cloudflare-analytics.js';

const config = (over = {}) => ({
  publicUrl: 'https://reports.example.test',
  cloudflare: { zoneId: 'zone_test_123', apiToken: 'cf-test-token' },
  ...over,
});
const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
});
const successBody = (today, last30) => ({
  data: {
    viewer: {
      zones: [{
        today: today.map((count) => ({ count })),
        last30: last30.map((count) => ({ count })),
      }],
    },
  },
});
const windowFor = (iso) => buildViewsWindow(Date.parse(iso));

test('analyticsConfigStatus：严格区分 PUBLIC_URL 未配置与无效，且不泄露原始配置值', () => {
  const ready = analyticsConfigStatus(config());
  assert.deepEqual(ready, {
    configured: true,
    hasZoneId: true,
    hasApiToken: true,
    hasPublicUrl: true,
    hasValidPublicUrl: true,
    missing: [],
    host: 'reports.example.test',
  });

  // 大写域名与显式默认端口按 URL 规范归一化为小写主机名
  assert.equal(analyticsConfigStatus(config({ publicUrl: 'https://Reports.Example.Test:443' })).host, 'reports.example.test');
  // 未配置（空/全空白）时允许省略 host 过滤，missing 不包含 PUBLIC_URL
  for (const publicUrl of ['', '   \t\n ']) {
    const missing = analyticsConfigStatus(config({ publicUrl }));
    assert.equal(missing.configured, true, `空白 PUBLIC_URL 仍就绪：${JSON.stringify(publicUrl)}`);
    assert.equal(missing.hasPublicUrl, false);
    assert.equal(missing.hasValidPublicUrl, false);
    assert.deepEqual(missing.missing, []);
    assert.equal(missing.host, '');
  }

  for (const publicUrl of [
    'https://reports.example.test/site',
    'https://reports.example.test/?x=1',
    'https://reports.example.test/#frag',
    'https://user:pass@reports.example.test',
    'ftp://reports.example.test',
  ]) {
    const status = analyticsConfigStatus(config({ publicUrl }));
    assert.equal(status.configured, false, `无效 PUBLIC_URL 必须未就绪：${publicUrl}`);
    assert.equal(status.hasPublicUrl, true, publicUrl);
    assert.equal(status.hasValidPublicUrl, false, publicUrl);
    assert.equal(status.host, '', publicUrl);
    assert.deepEqual(status.missing, ['PUBLIC_URL'], publicUrl);
    assert.ok(!JSON.stringify(status).includes('user'), '不得回显内嵌凭据用户名');
    assert.ok(!JSON.stringify(status).includes('pass'), '不得回显内嵌凭据口令');
  }

  const missingZone = analyticsConfigStatus(config({ cloudflare: { zoneId: 'bad/zone', apiToken: 'cf-test-token' } }));
  assert.equal(missingZone.configured, false);
  assert.equal(missingZone.hasZoneId, false);
  assert.deepEqual(missingZone.missing, ['CLOUDFLARE_ZONE_ID']);
  const missingToken = analyticsConfigStatus({ publicUrl: '', CLOUDFLARE_ZONE_ID: 'zone_flat_1', CLOUDFLARE_API_TOKEN: 'token\nwith-newline' });
  assert.equal(missingToken.configured, false);
  assert.equal(missingToken.hasApiToken, false);
  assert.equal(missingToken.hasPublicUrl, false);
  assert.deepEqual(missingToken.missing, ['CLOUDFLARE_API_TOKEN']);
});

test('buildViewsWindow：北京时间自然日零点切换，输出 ISO 8601 UTC 且窗口不超过 30 天', () => {
  const before = buildViewsWindow(Date.parse('2026-12-25T15:59:59.000Z'));
  assert.deepEqual(before, {
    localDate: '2026-12-25',
    todayStart: '2026-12-24T16:00:00.000Z',
    last30Start: '2026-11-25T16:00:00.000Z',
    end: '2026-12-25T15:59:59.000Z',
  });
  const after = buildViewsWindow(Date.parse('2026-12-25T16:00:00.000Z'));
  assert.deepEqual(after, {
    localDate: '2026-12-26',
    todayStart: '2026-12-25T16:00:00.000Z',
    last30Start: '2026-11-26T16:00:00.000Z',
    end: '2026-12-25T16:00:00.000Z',
  });

  for (const iso of ['2026-12-25T15:59:59.000Z', '2026-12-25T16:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-03-01T12:34:56.000Z']) {
    const win = buildViewsWindow(Date.parse(iso));
    const end = Date.parse(win.end);
    const todayStart = Date.parse(win.todayStart);
    const last30Start = Date.parse(win.last30Start);
    for (const value of [win.todayStart, win.last30Start, win.end]) {
      assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }
    assert.ok(todayStart <= end, 'todayStart <= end');
    assert.ok(last30Start <= end, 'last30Start <= end');
    assert.ok(end - last30Start < 30 * 86400_000, '近 30 天窗口严格小于 30 天');
    assert.ok(end - last30Start >= 29 * 86400_000, '近 30 天窗口覆盖 29 天前零点');
    assert.ok(end - todayStart < 86400_000, '今日窗口不超过 24 小时');
  }
});

test('GraphQL 请求构造：单次 POST、别名、区域、百分号编码路径、host 过滤、变量绑定与 limit', async () => {
  const calls = [];
  const nowMs = Date.parse('2026-12-25T15:59:59.000Z');
  const client = createCloudflareAnalytics(config(), async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(200, successBody([3, 4], [10, 20, 0]));
  });
  const result = await client.fetchPageViews('/r/%E4%B8%AD%E6%96%87', { nowMs });
  assert.deepEqual({ ok: result.ok, today: result.today, last30: result.last30, localDate: result.localDate }, {
    ok: true, today: 7, last30: 30, localDate: '2026-12-25',
  });
  assert.equal(calls.length, 1, '今日与近 30 天在同一次请求内查询');
  const { url, init } = calls[0];
  assert.equal(url, CLOUDFLARE_GRAPHQL_ENDPOINT);
  assert.equal(url, 'https://api.cloudflare.com/client/v4/graphql');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Bearer cf-test-token');
  assert.equal(init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(init.body);
  assert.deepEqual(Object.keys(body).sort(), ['query', 'variables']);
  assert.deepEqual(body.variables, {
    zoneTag: 'zone_test_123',
    path: '/r/%E4%B8%AD%E6%96%87',
    todayStart: '2026-12-24T16:00:00.000Z',
    last30Start: '2026-11-25T16:00:00.000Z',
    end: '2026-12-25T15:59:59.000Z',
    limit: 1000,
    host: 'reports.example.test',
  });
  const { query } = body;
  assert.match(query, /query PageViews\(/);
  assert.match(query, /\$zoneTag: string!/);
  assert.match(query, /\$path: string!/);
  assert.match(query, /\$todayStart: Time!/);
  assert.match(query, /\$last30Start: Time!/);
  assert.match(query, /\$end: Time!/);
  assert.match(query, /\$limit: uint64!/);
  assert.match(query, /\$host: string!/);
  assert.match(query, /viewer\s*\{\s*zones\(filter: \{ zoneTag: \$zoneTag \}\)/);
  assert.match(query, /today: httpRequestsAdaptiveGroups\(limit: \$limit/);
  assert.match(query, /last30: httpRequestsAdaptiveGroups\(limit: \$limit/);
  assert.match(query, /clientRequestPath: \$path/);
  assert.match(query, /requestSource: "eyeball"/);
  assert.match(query, /clientRequestHTTPMethodName: "GET"/);
  assert.match(query, /clientRequestHTTPHost: \$host/);
  assert.match(query, /datetime_geq: \$todayStart/);
  assert.match(query, /datetime_geq: \$last30Start/);
  assert.match(query, /datetime_leq: \$end/);
  assert.ok(!query.includes('zone_test_123'), 'zoneTag 使用变量绑定而不是拼接字面量');
  assert.ok(!query.includes('%E4%B8%AD%E6%96%87'), '路径使用变量绑定而不是拼接字面量');
  assert.ok(!query.includes('reports.example.test'), 'host 使用变量绑定而不是拼接字面量');
});

test('GraphQL 请求：未配置 PUBLIC_URL 省略 host 过滤，空结果按 0 返回', async () => {
  const calls = [];
  const client = createCloudflareAnalytics(config({ publicUrl: '   ' }), async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(200, successBody([], []));
  });
  const result = await client.fetchPageViews('/briefings/morning', { nowMs: Date.parse('2026-12-25T16:00:00Z') });
  assert.equal(result.ok, true);
  assert.equal(result.today, 0);
  assert.equal(result.last30, 0);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(Object.hasOwn(body.variables, 'host'), false);
  assert.ok(!body.query.includes('$host'), '未配置 PUBLIC_URL 不声明 host 变量');
  assert.ok(!body.query.includes('clientRequestHTTPHost'), '未配置 PUBLIC_URL 不附加 host 过滤');
  assert.equal(body.variables.zoneTag, 'zone_test_123');
  assert.equal(body.variables.path, '/briefings/morning');
});

test('配置未就绪（含非空无效 PUBLIC_URL 与内嵌凭据）时不发请求且错误不含原始配置', async () => {
  const cases = [
    [config({ publicUrl: '' , cloudflare: { zoneId: '', apiToken: 'cf-test-token' } }), ['CLOUDFLARE_ZONE_ID']],
    [config({ publicUrl: '', cloudflare: { zoneId: 'zone_test_123', apiToken: '' } }), ['CLOUDFLARE_API_TOKEN']],
    [config({ publicUrl: 'https://reports.example.test/site' }), ['PUBLIC_URL']],
    [config({ publicUrl: 'https://user:verysecret@reports.example.test' }), ['PUBLIC_URL']],
  ];
  for (const [cfg, expectedMissing] of cases) {
    let calls = 0;
    const client = createCloudflareAnalytics(cfg, async () => {
      calls++;
      return jsonResponse(200, successBody([1], [1]));
    });
    const result = await client.fetchPageViews('/r/demo');
    assert.equal(result.ok, false);
    assert.equal(result.status, 'unconfigured');
    assert.deepEqual(result.missing, expectedMissing);
    assert.equal(calls, 0, '配置未就绪绝不发起上游查询');
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes('verysecret'), '错误结果不得泄露内嵌凭据');
    assert.ok(!serialized.includes('user:'), '错误结果不得泄露原始 PUBLIC_URL');
    assert.ok(!serialized.includes('cf-test-token'), '错误结果不得泄露 Token');
  }

  const unavailable = createCloudflareAnalytics(config(), null);
  const result = await unavailable.fetchPageViews('/r/demo');
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /不支持 fetch/);
});

test('失败分类与脱敏：非 2xx、GraphQL errors、非法 JSON、空 zones、计数异常、网络错误', async () => {
  const cfg = config();
  const token = 'cf-test-token';
  const zone = 'zone_test_123';
  const scenarios = [
    ['HTTP 403', async () => jsonResponse(403, { errors: [{ code: 1000, message: `denied token ${token} zone ${zone} Authorization: Bearer ${token}` }] }), 'failed', 403],
    ['HTTP 500 纯文本', async () => jsonResponse(500, 'upstream exploded'), 'failed', 500],
    ['GraphQL errors', async () => jsonResponse(200, { errors: [{ code: 1001, message: `invalid ${token} ${zone} Bearer ${token}` }], data: null }), 'failed', 200],
    ['非法 JSON', async () => jsonResponse(200, '{not-json'), 'failed', 200],
    ['空响应体', async () => jsonResponse(200, ''), 'failed', 200],
    ['zones 空数组', async () => jsonResponse(200, { data: { viewer: { zones: [] } } }), 'failed', 200],
    ['缺少 data', async () => jsonResponse(200, { data: {} }), 'failed', 200],
    ['负数计数', async () => jsonResponse(200, successBody([-1], [1])), 'failed', 200],
    ['字符串计数', async () => jsonResponse(200, successBody(['3'], [1])), 'failed', 200],
    ['小数计数', async () => jsonResponse(200, successBody([1.5], [1])), 'failed', 200],
    ['count 缺失', async () => jsonResponse(200, { data: { viewer: { zones: [{ today: [{}], last30: [{ count: 1 }] }] } } }), 'failed', 200],
    ['数组缺失', async () => jsonResponse(200, { data: { viewer: { zones: [{ today: null, last30: [] }] } } }), 'failed', 200],
    ['网络异常', async () => { throw new Error(`network failed ${token} zone ${zone} Authorization: Bearer ${token}`); }, 'failed', undefined],
  ];
  for (const [label, fetchImpl, expectedStatus, expectedHttp] of scenarios) {
    const client = createCloudflareAnalytics(cfg, fetchImpl);
    const result = await client.fetchPageViews('/r/demo');
    assert.equal(result.ok, false, label);
    assert.equal(result.status, expectedStatus, label);
    if (expectedHttp !== undefined) assert.equal(result.httpStatus, expectedHttp, label);
    assert.ok(typeof result.error === 'string' && result.error.length > 0, `${label} 应有脱敏错误`);
    assert.ok(!result.error.includes(token), `${label} 不得泄露 Token`);
    assert.ok(!result.error.includes(zone), `${label} 不得泄露 Zone ID`);
    assert.ok(!/Bearer\s/i.test(result.error), `${label} 不得泄露 Bearer 片段`);
    assert.ok(!result.error.includes('Authorization'), `${label} 不得泄露 Authorization 字样`);
  }
});

test('超时兜底：上游请求挂起与响应体读取挂起均归类 timeout', async () => {
  assert.equal(CLOUDFLARE_ANALYTICS_TIMEOUT_MS, 5000);
  const hangingFetch = createCloudflareAnalytics(config(), () => new Promise(() => {}), { timeoutMs: 20 });
  const started = Date.now();
  const first = await hangingFetch.fetchPageViews('/r/hang');
  assert.equal(first.ok, false);
  assert.equal(first.status, 'timeout');
  assert.ok(Date.now() - started < 1000, '短超时快速返回');
  assert.match(first.error, /超时/);

  const hangingBody = createCloudflareAnalytics(config(), async () => ({
    ok: true,
    status: 200,
    async text() { return new Promise(() => {}); },
  }), { timeoutMs: 20 });
  const second = await hangingBody.fetchPageViews('/r/hang-body');
  assert.equal(second.ok, false);
  assert.equal(second.status, 'timeout');
  assert.ok(!second.error.includes('cf-test-token'));
});

test('环境配置加载：纯斜杠 PUBLIC_URL 仍判定未配置且不查上游，真正空白配置省略 host', () => {
  const configUrl = new URL('../src/config.js', import.meta.url).href;
  const analyticsUrl = new URL('../src/lib/cloudflare-analytics.js', import.meta.url).href;
  const script = `
    import { config } from ${JSON.stringify(configUrl)};
    import { analyticsConfigStatus, createCloudflareAnalytics } from ${JSON.stringify(analyticsUrl)};
    const calls = [];
    const client = createCloudflareAnalytics(config, async (_url, init) => {
      const body = JSON.parse(String(init.body || '{}'));
      calls.push({
        hasHostVar: Boolean(body.variables && Object.hasOwn(body.variables, 'host')),
        hasHostFilter: Boolean(body.query && body.query.includes('clientRequestHTTPHost')),
      });
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ data: { viewer: { zones: [{ today: [{ count: 1 }], last30: [{ count: 2 }] }] } } });
        },
      };
    });
    const status = analyticsConfigStatus(config);
    const result = await client.fetchPageViews('/r/demo', { nowMs: Date.parse('2026-12-25T10:00:00.000Z') });
    process.stdout.write(JSON.stringify({
      normalizedPublicUrl: config.publicUrl,
      status,
      result: { ok: result.ok, status: result.status, missing: result.missing, today: result.today, last30: result.last30 },
      calls,
    }));
  `;
  const load = (publicUrl) => {
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        PUBLIC_URL: publicUrl,
        CLOUDFLARE_ZONE_ID: 'zone_test_env',
        CLOUDFLARE_API_TOKEN: 'cf-env-test-token',
      },
    });
    assert.equal(out.status, 0, `子进程失败（PUBLIC_URL=${JSON.stringify(publicUrl)}）：${out.stderr || out.stdout}`);
    return JSON.parse(out.stdout);
  };

  for (const publicUrl of ['/', '///', '///////']) {
    const got = load(publicUrl);
    assert.equal(got.normalizedPublicUrl, '', '其他模块仍沿用既有的去尾斜杠规范化结果');
    assert.equal(got.status.configured, false, `纯斜杠 PUBLIC_URL=${publicUrl} 必须未就绪`);
    assert.equal(got.status.hasPublicUrl, true, '非空原始 PUBLIC_URL 应视为已配置');
    assert.equal(got.status.hasValidPublicUrl, false);
    assert.equal(got.status.host, '');
    assert.deepEqual(got.status.missing, ['PUBLIC_URL']);
    assert.equal(got.result.ok, false);
    assert.equal(got.result.status, 'unconfigured');
    assert.deepEqual(got.result.missing, ['PUBLIC_URL']);
    assert.equal(got.calls.length, 0, '纯斜杠 PUBLIC_URL 不得省略 host 过滤发起上游查询');
  }

  for (const publicUrl of ['', '   \t\n ']) {
    const got = load(publicUrl);
    assert.equal(got.status.configured, true, `空白 PUBLIC_URL=${JSON.stringify(publicUrl)} 仍可就绪`);
    assert.equal(got.status.hasPublicUrl, false);
    assert.equal(got.status.hasValidPublicUrl, false);
    assert.equal(got.status.host, '');
    assert.deepEqual(got.status.missing, []);
    assert.equal(got.result.ok, true);
    assert.equal(got.result.today, 1);
    assert.equal(got.result.last30, 2);
    assert.equal(got.calls.length, 1);
    assert.equal(got.calls[0].hasHostVar, false, '空白配置省略 host 变量');
    assert.equal(got.calls[0].hasHostFilter, false, '空白配置省略 clientRequestHTTPHost 过滤');
  }

  const valid = load('https://Reports.Example.Test:443/');
  assert.equal(valid.status.configured, true);
  assert.equal(valid.status.host, 'reports.example.test');
  assert.equal(valid.result.ok, true);
  assert.equal(valid.calls.length, 1);
  assert.equal(valid.calls[0].hasHostVar, true);
  assert.equal(valid.calls[0].hasHostFilter, true);
});

test('无效路径直接失败且不发起上游请求', async () => {
  let calls = 0;
  const client = createCloudflareAnalytics(config(), async () => {
    calls++;
    return jsonResponse(200, successBody([1], [1]));
  });
  for (const path of ['', 'r/demo', 'https://evil.test/r/demo', '/r/demo\n']) {
    const result = await client.fetchPageViews(path);
    assert.equal(result.ok, false, JSON.stringify(path));
    assert.equal(result.status, 'failed');
  }
  assert.equal(calls, 0);
});
