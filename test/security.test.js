// 安全相关测试：每条对应安全审查中的一项修复
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp, safeNext } from '../src/app.js';
import {
  createRateLimiter, clientKey, createSigner, hashPassword, verifyPassword, needsRehash,
  base32Encode, totpCode, verifyTotp, safeEqual,
} from '../src/lib/auth.js';
import { renderMarkdown } from '../src/lib/markdown.js';
import { validatePattern } from '../src/lib/scanner.js';

const tmp = mkdtempSync(join(tmpdir(), 'report-sec-'));
const base = {
  siteTitle: '测试站点', siteTagline: '测试', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'pass-for-test-1',
  sessionSecret: 'secret', publishToken: 'env-token-xyz', secureCookies: false, maxUploadMB: 5, draftTtlDays: 14,
  dbPath: ':memory:', backupDir: join(tmp, 'backups'), dataDir: tmp, localConfigPath: join(tmp, 'none.json'),
};
const form = { 'content-type': 'application/x-www-form-urlencoded', host: 'reports.test' };
const apps = [];
async function makeApp(extra = {}, configure) {
  const db = openDb(':memory:');
  const app = buildApp({ config: { ...base, ...extra }, db });
  configure?.(app);
  await app.ready();
  apps.push({ app, db });
  return { app, db };
}
async function login(app, { code, ip = '127.0.0.1', user = 'admin', password = 'pass-for-test-1' } = {}) {
  const res = await app.inject({
    method: 'POST', url: '/admin/login', remoteAddress: ip, headers: form,
    payload: new URLSearchParams({ username: user, password, ...(code ? { code } : {}) }).toString(),
  });
  const c = res.cookies.find((x) => x.name === 'rs_sess');
  return { res, cookie: c ? c.value : null };
}
async function csrfOf(app, cookie) {
  const page = await app.inject({ url: '/admin', cookies: { rs_sess: cookie } });
  return page.body.match(/name="_csrf" value="([^"]+)"/)[1];
}

after(async () => {
  for (const { app, db } of apps) { await app.close(); db.close(); }
  rmSync(tmp, { recursive: true, force: true });
});

// ---------- 纯函数 ----------
test('登录后跳转只允许站内后台路径（开放重定向）', () => {
  assert.equal(safeNext('/admin/rules?x=1'), '/admin/rules?x=1');
  for (const bad of ['/\\evil.com', '//evil.com', 'https://evil.com', '/admin\\@evil', '/%2F%2Fevil.com', '/login', null, '/admin\n']) {
    assert.ok(safeNext(bad) === '/admin' || safeNext(bad).startsWith('/admin'), String(bad));
    assert.ok(!/evil/.test(safeNext(bad)) || safeNext(bad).startsWith('/admin'), String(bad));
  }
  assert.equal(safeNext('/\\evil.com'), '/admin');
  assert.equal(safeNext('//evil.com'), '/admin');
});

test('TOTP 符合 RFC 6238 测试向量，验证码不可重放', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(totpCode(secret, 1), '287082');          // T=59s
  assert.equal(totpCode(secret, 37037036), '081804');   // T=1111111109s
  const step = Math.floor(Date.now() / 30000);
  const code = totpCode(secret, step);
  const used = verifyTotp(secret, code, 0);
  assert.equal(used, step);
  assert.equal(verifyTotp(secret, code, used), 0, '同一步长不能再次使用');
  assert.equal(verifyTotp(secret, '000000x', 0), 0);
});

test('限流：超过容量淘汰最早记录而非整体清空；IPv6 按 /64 归并', () => {
  const lim = createRateLimiter({ max: 3, maxKeys: 5 });
  for (let i = 0; i < 3; i++) lim.fail('attacker');
  assert.ok(lim.blocked('attacker'));
  for (let i = 0; i < 3; i++) lim.fail(`noise-${i}`);
  assert.ok(lim.blocked('attacker'), '少量新记录不会重置攻击者的计数');
  assert.equal(clientKey('2001:db8:1:2:aaaa::1'), clientKey('2001:db8:1:2:ffff::9'));
  assert.notEqual(clientKey('2001:db8:1:2::1'), clientKey('2001:db8:1:3::1'));
  assert.equal(clientKey('::ffff:10.0.0.1'), '10.0.0.1');
});

test('恒定时间比较支持等长、异长与空字符串', () => {
  assert.equal(safeEqual('same', 'same'), true);
  assert.equal(safeEqual('same', 'same!'), false);
  assert.equal(safeEqual('', ''), true);
  assert.equal(safeEqual('', 'x'), false);
});

test('签名值按用途隔离；口令哈希参数升级', () => {
  const s = createSigner('k');
  const unlock = s.seal('unlock', { r: 1 }, 60);
  assert.equal(s.unseal('sess', unlock), null, '解锁凭证不能当会话使用');
  assert.equal(s.unseal('unlock', unlock).r, 1);
  assert.equal(s.unseal('unlock', unlock.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))), null);
  const h = hashPassword('correct horse');
  assert.ok(verifyPassword('correct horse', h) && !verifyPassword('wrong', h));
  assert.equal(needsRehash(h), false);
  assert.equal(needsRehash('scrypt$16384$8$1$c2FsdA$aGFzaA'), true);
  assert.equal(verifyPassword('x', 'scrypt$99999999$8$1$c2FsdA$aGFzaA'), false, '异常参数直接拒绝');
});

test('正文 class / id 受限，无法伪造页面元素', () => {
  const { html } = renderMarkdown('<div class="lightbox notice">x</div><a id="toc-panel" class="btn" href="#a">y</a><span class="hljs-string evil">z</span>\n\n## main');
  assert.ok(!/lightbox|notice|class="btn"|id="toc-panel"|evil/.test(html));
  assert.ok(html.includes('class="hljs-string"'));
  assert.ok(html.includes('id="sec-main"'), '与页面元素同名的标题锚点加前缀');
});

test('自定义正则拒绝灾难性回溯写法', () => {
  // 危险样例在运行时由字符码构造，避免静态分析把测试夹具本身当作可执行正则。
  const codes = (...items) => String.fromCharCode(...items);
  const nested = codes(40, 97, 43, 41, 43, 98); // (a+)+b
  const nestedTwo = codes(40, 92, 119, 43, 92, 115, 63, 41, 42, 120); // (\w+\s?)*x
  const emptyMatch = codes(40, 92, 119, 43, 92, 115, 63, 41, 42, 36); // (\w+\s?)*$
  const backref = codes(40, 97, 98, 41, 92, 49); // (ab)\1
  assert.match(validatePattern('regex', nested), /嵌套量词/);
  assert.match(validatePattern('regex', nestedTwo), /嵌套量词/);
  assert.ok(validatePattern('regex', emptyMatch), '可匹配空串的写法同样被拒绝');
  assert.match(validatePattern('regex', backref), /反向引用/);
  assert.equal(validatePattern('regex', 'EMP\\d{6}'), null);
});

// ---------- 应用层 ----------
test('退出登录即吊销会话；空闲超时后会话失效', async () => {
  const { app, db } = await makeApp();
  const { cookie } = await login(app);
  assert.equal((await app.inject({ url: '/admin', cookies: { rs_sess: cookie } })).statusCode, 200);
  const csrf = await csrfOf(app, cookie);
  await app.inject({ method: 'POST', url: '/admin/logout', cookies: { rs_sess: cookie }, headers: form, payload: `_csrf=${csrf}` });
  assert.equal((await app.inject({ url: '/admin', cookies: { rs_sess: cookie } })).statusCode, 302, '退出后旧 Cookie 失效');
  const { cookie: c2 } = await login(app);
  db.run("UPDATE sessions SET last_seen_at = '2000-01-01T00:00:00.000Z'");
  assert.equal((await app.inject({ url: '/admin', cookies: { rs_sess: c2 } })).statusCode, 302, '空闲超时');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions').n, 0);
});

test('修改密码与退出所有设备会吊销其他会话', async () => {
  const { app } = await makeApp();
  const a = (await login(app)).cookie;
  const b = (await login(app, { ip: '10.0.0.2' })).cookie;
  const csrf = await csrfOf(app, a);
  const res = await app.inject({ method: 'POST', url: '/admin/settings/password', cookies: { rs_sess: a }, headers: form, payload: `_csrf=${csrf}&current=pass-for-test-1&next=new-password-123&confirm=new-password-123` });
  assert.equal(res.statusCode, 303);
  assert.equal((await app.inject({ url: '/admin', cookies: { rs_sess: a } })).statusCode, 200, '当前会话保留');
  assert.equal((await app.inject({ url: '/admin', cookies: { rs_sess: b } })).statusCode, 302, '其他会话失效');
});

test('修改密码：两次输入不一致、与当前密码相同均被拒绝，并记录失败原因', async () => {
  const { app, db } = await makeApp();
  const { cookie } = await login(app);
  const csrf = await csrfOf(app, cookie);
  const change = (body) => app.inject({ method: 'POST', url: '/admin/settings/password', cookies: { rs_sess: cookie }, headers: form, payload: `_csrf=${csrf}&${body}` });
  await change('current=pass-for-test-1&next=new-password-123&confirm=new-password-124');
  await change('current=pass-for-test-1&next=new-password-123');
  await change('current=pass-for-test-1&next=pass-for-test-1&confirm=pass-for-test-1');
  assert.equal(db.getMeta('admin_password_hash'), null, '均未保存新密码');
  const reasons = db.all("SELECT detail FROM audit WHERE action = 'password.change.fail' ORDER BY id").map((r) => JSON.parse(r.detail).reason);
  assert.deepEqual(reasons, ['两次输入的新密码不一致', '两次输入的新密码不一致', '新密码不能与当前密码相同']);
  await change('current=pass-for-test-1&next=new-password-123&confirm=new-password-123');
  assert.ok(db.getMeta('admin_password_hash'), '两次一致时修改成功');
  assert.equal((await login(app, { password: 'new-password-123' })).res.statusCode, 303);
});

test('后台来源白名单：名单外返回 404', async () => {
  const { app } = await makeApp({ adminAllowedIps: ['10.1.0.0/16', '2001:db8::/32'] });
  assert.equal((await app.inject({ url: '/admin/login', remoteAddress: '8.8.8.8' })).statusCode, 404);
  assert.equal((await app.inject({ url: '/api/v1/ping', remoteAddress: '8.8.8.8' })).statusCode, 404);
  assert.equal((await app.inject({ url: '/admin/login', remoteAddress: '10.1.2.3' })).statusCode, 200);
  assert.equal((await app.inject({ url: '/admin/login', remoteAddress: '2001:db8:5::1' })).statusCode, 200);
  assert.equal((await app.inject({ url: '/', remoteAddress: '8.8.8.8' })).statusCode, 200, '前台不受影响');
});

test('伪造 X-Forwarded-For 无法绕过登录限流（只信任最近一跳）', async () => {
  const { app } = await makeApp();
  let last;
  for (let i = 0; i < 11; i++) {
    last = await app.inject({
      method: 'POST', url: '/admin/login', remoteAddress: '127.0.0.1',
      headers: { ...form, 'x-forwarded-for': `9.9.9.${i}, 5.5.5.5` }, payload: 'username=admin&password=wrong',
    });
  }
  assert.equal(last.statusCode, 429);
});

test('真实客户端 IP：只采信私有网段代理（Caddy）转发的地址，公网直连伪造无效', async () => {
  const { app } = await makeApp({ adminAllowedIps: ['203.0.113.9'] });
  const via = (remoteAddress, xff) => app.inject({ url: '/admin/login', remoteAddress, headers: { 'x-forwarded-for': xff } });
  assert.equal((await via('172.20.0.3', '203.0.113.9')).statusCode, 200, '经容器网络中的代理转发，按真实 IP 放行');
  assert.equal((await via('172.20.0.3', '8.8.8.8')).statusCode, 404, '真实 IP 不在白名单');
  assert.equal((await via('8.8.8.8', '203.0.113.9')).statusCode, 404, '公网直连伪造转发头无效');
  // 审计记录中是真实 IP，而不是代理地址
  const { app: app2, db: db2 } = await makeApp();
  await app2.inject({ method: 'POST', url: '/admin/login', remoteAddress: '172.20.0.3', headers: { ...form, 'x-forwarded-for': '198.51.100.7' }, payload: 'username=admin&password=wrong' });
  assert.equal(db2.get("SELECT target FROM audit WHERE action = 'login.fail'").target, '198.51.100.7');
});

test('CSP：默认只允许本站脚本，开启 cfWebAnalytics 后仅额外放行 Cloudflare 统计脚本', async () => {
  const csp = async (extra) => (await (await makeApp(extra)).app.inject({ url: '/' })).headers['content-security-policy'];
  const off = await csp();
  assert.match(off, /script-src 'self';/);
  assert.ok(!off.includes('cloudflareinsights'));
  const on = await csp({ cfWebAnalytics: true });
  assert.match(on, /script-src 'self' https:\/\/static\.cloudflareinsights\.com;/);
  assert.match(on, /connect-src 'self';/, '统计数据回传本站 /cdn-cgi/rum，无需放行其他地址');
});

test('登录：跨站提交被拒，跳转地址被净化', async () => {
  const { app } = await makeApp();
  const cross = await app.inject({ method: 'POST', url: '/admin/login', headers: { ...form, origin: 'https://evil.test' }, payload: 'username=admin&password=pass-for-test-1' });
  assert.equal(cross.statusCode, 403);
  const ok = await app.inject({ method: 'POST', url: '/admin/login', headers: form, payload: 'username=admin&password=pass-for-test-1&next=%2F%5Cevil.com' });
  assert.equal(ok.headers.location, '/admin');
});

test('无效 PUBLIC_URL 不阻断同源浏览器登录和私密报告解锁，跨站仍被拒', async () => {
  for (const publicUrl of ['http://reports.test:99999', 'https://reports.test/base', 'https://user:pass@reports.test', '']) {
    const { app, db } = await makeApp({ publicUrl });
    const headers = { ...form, origin: 'http://reports.test' };
    const payload = 'username=admin&password=pass-for-test-1';
    assert.equal((await app.inject({ method: 'POST', url: '/admin/login', headers, payload })).statusCode, 303, publicUrl);
    assert.equal((await app.inject({ method: 'POST', url: '/admin/login', headers: form, payload })).statusCode, 303);
    assert.equal((await app.inject({ method: 'POST', url: '/admin/login', headers: { ...headers, origin: 'http://evil.example' }, payload })).statusCode, 403);
    // 用真实发布流程生成报告，再设置私密口令，验证另一条 sameOrigin 调用路径。
    const published = (await app.inject({ method: 'POST', url: '/api/v1/publish', headers: { authorization: 'Bearer env-token-xyz' },
      payload: { filename: 'private-origin-v1.0.md', content: '# 同源解锁\n\n' + '正文内容。'.repeat(10) } })).json();
    db.run("UPDATE reports SET visibility='private', password_hash=:hash WHERE slug=:slug", { hash: hashPassword('private-password'), slug: published.slug });
    const url = `/r/${published.slug}/unlock`;
    assert.equal((await app.inject({ method: 'POST', url, headers, payload: 'password=private-password' })).statusCode, 303);
    assert.equal((await app.inject({ method: 'POST', url, headers: { ...headers, origin: 'http://evil.example' }, payload: 'password=private-password' })).statusCode, 403);
  }
});

test('安全响应头与缓存策略', async () => {
  const { app } = await makeApp();
  const home = await app.inject('/');
  for (const h of ['cross-origin-opener-policy', 'cross-origin-resource-policy', 'permissions-policy', 'x-frame-options']) assert.ok(home.headers[h], h);
  assert.ok(!home.headers['content-security-policy'].includes('https:'), '不允许外部图片');
  const { cookie } = await login(app);
  assert.equal((await app.inject({ url: '/admin', cookies: { rs_sess: cookie } })).headers['cache-control'], 'no-store');
  assert.equal((await app.inject({ url: '/api/v1/ping', headers: { authorization: 'Bearer env-token-xyz' } })).headers['cache-control'], 'no-store');
  const health = await app.inject('/healthz');
  assert.deepEqual(health.json(), { ok: true }, '健康检查不暴露版本');
});

test('畸形 URL 的早期 400 响应保留安全头，不回显路径和查询内容', async () => {
  const { app } = await makeApp();
  for (const url of ['/%c0%2e', '/r/%E0%A4%A', '/briefings/%', '/oauth/%?state=private-query-state']) {
    for (const method of ['GET', 'HEAD']) {
      const res = await app.inject({ method, url });
      assert.equal(res.statusCode, 400, url);
      assert.match(res.headers['content-type'], /^application\/json/);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['x-frame-options'], 'DENY');
      assert.equal(res.headers['referrer-policy'], 'no-referrer');
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.match(res.headers['content-security-policy'], /form-action 'self'/);
      for (const header of ['cross-origin-opener-policy', 'cross-origin-resource-policy', 'permissions-policy', 'x-permitted-cross-domain-policies']) assert.ok(res.headers[header], header);
      if (method === 'GET') assert.equal(res.json().code, 'FST_ERR_BAD_URL');
      else assert.equal(res.body, '');
      assert.ok(!res.body.includes(url));
      assert.ok(!res.body.includes('private-query-state'));
    }
  }
});

test('早期钩子报错且路由元数据缺失时仍返回预期错误与完整 HTML 安全头', async () => {
  const { app } = await makeApp({}, instance => {
    instance.addHook('onRequest', async req => {
      if (req.url.startsWith('/about?early=')) {
        // Model framework/plugin early errors with no route metadata or config.
        Object.defineProperty(req, 'routeOptions', { value: req.url.endsWith('route') ? undefined : {} });
        const error = new Error('synthetic early request error');
        error.statusCode = 400;
        throw error;
      }
    });
  });
  for (const path of ['/about?early=route', '/about?early=config']) {
    const res = await app.inject(path);
    assert.equal(res.statusCode, 400, res.body);
    assert.match(res.headers['content-type'], /^text\/html/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.match(res.headers['content-security-policy'], /form-action 'self'/);
    assert.ok(!res.body.includes('TypeError'));
  }
});

test('私密报告：口令至少 8 位，口令页不显示标题且不缓存，单篇失败达上限后暂停解锁', async () => {
  const { app, db } = await makeApp();
  const r = (await app.inject({ method: 'POST', url: '/api/v1/publish', headers: { authorization: 'Bearer env-token-xyz' }, payload: { filename: '机密方案-v1.0.md', content: '# 机密方案标题\n\n' + '正文内容。'.repeat(10) } })).json();
  const id = db.get('SELECT id FROM reports WHERE slug = :s', { s: r.slug }).id;
  const { cookie } = await login(app);
  const csrf = await csrfOf(app, cookie);
  const save = (pw) => app.inject({ method: 'POST', url: `/admin/reports/${id}`, cookies: { rs_sess: cookie }, headers: form, payload: new URLSearchParams({ _csrf: csrf, title: '机密方案标题', slug: r.slug, category: 'external', visibility: 'private', password: pw, summary: 's' }).toString() });
  await save('short12');
  assert.equal(db.get('SELECT password_hash FROM reports WHERE id = :id', { id }).password_hash, null, '7 位口令被拒绝');
  await save('long-enough-pass');
  const page = await app.inject(`/r/${encodeURIComponent(r.slug)}`);
  assert.ok(!page.body.includes('机密方案标题'), '口令页不泄露标题');
  assert.match(page.headers['cache-control'], /no-store/);
  let res;
  for (let i = 0; i < 61; i++) {
    res = await app.inject({ method: 'POST', url: `/r/${encodeURIComponent(r.slug)}/unlock`, remoteAddress: `10.9.${Math.floor(i / 200)}.${i % 200}`, headers: form, payload: 'password=wrong-guess' });
  }
  assert.equal(res.statusCode, 429, '分布式猜测也会被单篇上限拦截');
});

test('报告 MCP 私有读取授权不改变公开面：/r/:slug 仍需口令、公开聚合不含私有且 MCP 不生成解锁 Cookie', async () => {
  const { app } = await makeApp();
  const title = '私密边界标题QZ';
  const bodyToken = 'MCP_PRIVATE_BOUNDARY_QZ_TOKEN';
  const slug = 'private-boundary-323';
  const draft = app.store.createDraft({
    sourceName: `${slug}.md`, raw: `# ${title}\n\n## 背景\n\n${bodyToken} 私密正文。`,
    origin: 'web', actor: 'admin',
    overrides: { title, summary: '私密摘要', category: 'external', visibility: 'private', slug, tags: '私密边界' },
  });
  const report = app.store.commitDraft(draft.id, { publish: true, password: 'private-pass-123' }, 'admin').report;
  assert.equal(report.visibility, 'private');
  const gid = app.store.saveGroup({ title: '私有边界分组' }, 'admin');
  app.store.setReportGroup(report.id, gid, null, 'admin');
  const group = app.store.getGroup(gid);

  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const verifier = 'b'.repeat(43);
  const resource = 'https://reports.test/mcp/reports';
  app.reportOAuth.openRegistration();
  const client = app.reportOAuth.register({
    client_name: '私有读取边界客户端', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
  }, { ip: '127.0.0.1' });
  const request = app.reportOAuth.authorize({
    client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', resource,
    scope: 'reports:read reports:private:read offline_access',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }, { ip: '127.0.0.1' });
  app.reportOAuth.requestForSession(request.id, 's');
  const approved = app.reportOAuth.consent(request.id, {
    sessionId: 's', approve: true, scopes: ['reports:read', 'reports:private:read'], offlineAccess: true, totpVerified: true,
  });
  const oauthToken = app.reportOAuth.token({
    grant_type: 'authorization_code', client_id: client.client_id, resource, redirect_uri: redirectUri,
    code: new URL(approved.redirect).searchParams.get('code'), code_verifier: verifier,
  }, { ip: '127.0.0.1' });

  const mcpCall = (name, args) => app.inject({
    method: 'POST', url: '/mcp/reports',
    headers: {
      host: 'reports.test', 'x-forwarded-proto': 'https', 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call', 'mcp-name': name, authorization: `Bearer ${oauthToken.access_token}`,
    },
    payload: {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: {
        name, arguments: args,
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
      },
    },
  });
  const search = await mcpCall('search_reports', { query: bodyToken });
  assert.equal(search.statusCode, 200, search.body);
  const searchValue = search.json().result.structuredContent;
  assert.equal(searchValue.total, 1);
  assert.equal(searchValue.items[0].slug, slug);
  assert.equal(searchValue.items[0].visibility, 'private');
  assert.equal(search.headers['set-cookie'], undefined, 'MCP 响应不得生成解锁 Cookie');
  assert.match(search.headers['cache-control'], /no-store/);
  const read = await mcpCall('get_report', { slug });
  assert.equal(read.statusCode, 200, read.body);
  const readValue = read.json().result.structuredContent;
  assert.equal(readValue.visibility, 'private');
  assert.ok(readValue.content.includes(bodyToken));
  assert.equal(read.headers['set-cookie'], undefined, '读取私有正文不生成解锁 Cookie');

  // 未解锁浏览器仍只能看到口令页，且不泄露标题与正文
  const page = await app.inject({ url: `/r/${slug}` });
  assert.equal(page.statusCode, 200);
  assert.ok(!page.body.includes(title));
  assert.ok(!page.body.includes(bodyToken));
  assert.match(page.headers['cache-control'], /no-store/);
  assert.equal(page.headers['set-cookie'], undefined);
  for (const url of ['/', '/feed.xml']) {
    const res = await app.inject({ url });
    assert.equal(res.statusCode, 200, url);
    assert.ok(!res.body.includes(title), `${url} 不得出现私密标题`);
    assert.ok(!res.body.includes(bodyToken), `${url} 不得出现私密正文`);
  }
  const siteSearch = await app.inject({ url: `/?q=${encodeURIComponent(bodyToken)}` });
  assert.equal(siteSearch.statusCode, 200);
  assert.ok(!siteSearch.body.includes(title), '站内搜索不得返回私密标题');
  assert.ok(!siteSearch.body.includes(`/r/${slug}`), '站内搜索不得出现私密报告链接');
  const groupPage = await app.inject({ url: `/g/${encodeURIComponent(group.slug)}` });
  assert.equal(groupPage.statusCode, 404, '只有私密成员的分组页不公开');
  assert.ok(!groupPage.body.includes(title) && !groupPage.body.includes(bodyToken));
  const sitemap = await app.inject({ url: '/sitemap.xml' });
  assert.equal(sitemap.statusCode, 200);
  assert.ok(!sitemap.body.includes(slug), 'sitemap 不列私密报告');

  // 原有口令解锁流程仍有效；MCP 授权不改变报告状态
  const unlock = await app.inject({
    method: 'POST', url: `/r/${slug}/unlock`,
    headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'reports.test' },
    payload: 'password=private-pass-123',
  });
  assert.equal(unlock.statusCode, 303);
  const cookie = unlock.cookies.find((c) => c.name === `rs_u${report.id}`);
  assert.ok(cookie, '口令解锁仍签发访问 Cookie');
  const unlocked = await app.inject({ url: `/r/${slug}`, cookies: { [cookie.name]: cookie.value } });
  assert.equal(unlocked.statusCode, 200);
  assert.ok(unlocked.body.includes(title));
  assert.ok(unlocked.body.includes(bodyToken));
  assert.match(unlocked.headers['cache-control'], /no-store/);
  const after = app.store.getReport(report.id);
  assert.equal(after.visibility, 'private');
  assert.equal(after.status, 'published');
});

test('公开搜索与接口认证失败限流', async () => {
  const { app } = await makeApp({ searchRatePerMin: 3 });
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await app.inject({ url: `/?q=test${i}`, remoteAddress: '7.7.7.7' })).statusCode);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  assert.equal((await app.inject({ url: '/', remoteAddress: '7.7.7.8' })).statusCode, 200);
  let last;
  for (let i = 0; i < 21; i++) last = await app.inject({ url: '/api/v1/ping', remoteAddress: '6.6.6.6', headers: { authorization: `Bearer wrong-${i}` } });
  assert.equal(last.statusCode, 429);
});

test('全局限流覆盖健康检查、未匹配路由与后台/接口路径', async () => {
  const { app } = await makeApp({ globalRatePerMin: 2 });
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await app.inject({ url: '/healthz', remoteAddress: '8.8.4.4' })).statusCode);
  assert.deepEqual(codes, [200, 200, 429]);
  assert.equal((await app.inject({ url: '/healthz', remoteAddress: '8.8.4.5' })).statusCode, 200);
  const api404 = [];
  for (let i = 0; i < 3; i++) api404.push((await app.inject({ url: '/api/no-such-path', remoteAddress: '8.8.4.6' })).statusCode);
  assert.deepEqual(api404, [404, 404, 429], '未匹配的 API 路径也受全局限流保护');
  const healthPost = [];
  for (let i = 0; i < 3; i++) healthPost.push((await app.inject({ method: 'POST', url: '/healthz', remoteAddress: '8.8.4.7' })).statusCode);
  assert.deepEqual(healthPost, [404, 404, 429], '方法未匹配的路径也受全局限流保护');
});

test('全局限流命中机器入口时保留各协议既有 429 错误码与 Retry-After', async () => {
  const { app } = await makeApp({ globalRatePerMin: 1 });
  const hostHeaders = { host: 'reports.test', 'x-forwarded-proto': 'https' };
  const hitTwice = async (request) => {
    const first = await app.inject(request);
    const limited = await app.inject(request);
    assert.notEqual(first.statusCode, 429, `首请求不应被限流: ${first.statusCode} ${first.body}`);
    assert.equal(limited.statusCode, 429);
    assert.ok(limited.headers['retry-after'], '429 必须保留 Retry-After');
    return limited;
  };
  const token = await hitTwice({
    method: 'POST', url: '/oauth/token', remoteAddress: '10.10.0.1',
    headers: { ...hostHeaders, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'grant_type=authorization_code',
  });
  assert.deepEqual(token.json(), { error: 'temporarily_unavailable', error_description: 'Request rate exceeded' });
  const metadata = await hitTwice({ url: '/.well-known/oauth-authorization-server', remoteAddress: '10.10.0.2', headers: hostHeaders });
  assert.deepEqual(metadata.json(), { error: 'temporarily_unavailable', error_description: 'Request rate exceeded' });

  const feed = app.briefings.createFeed({ channel_key: 'muse', name: '限流测试', publish_policy: 'auto_first' }, 'admin');
  const fixed = app.briefings.createToken({
    name: 'fixed', channel_key: 'muse', feed_ids: [feed.id], scopes: ['briefings:submit'], transports: ['http', 'mcp'],
  }, 'admin');
  const ingest = await hitTwice({
    method: 'POST', url: '/briefings-api/v1/briefings', remoteAddress: '10.10.0.3',
    headers: { ...hostHeaders, authorization: `Bearer ${fixed.token}`, 'content-type': 'application/json' }, payload: '{}',
  });
  assert.equal(ingest.json().error, 'request_rate_limit');
  assert.equal(ingest.json().message, 'Request rate exceeded');

  const verifier = 'v'.repeat(43);
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const resource = 'https://reports.test/mcp/reports';
  app.reportOAuth.openRegistration();
  const client = app.reportOAuth.register({
    client_name: '限流测试客户端', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
  }, { ip: '127.0.0.1' });
  const pending = app.reportOAuth.authorize({
    client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', resource,
    scope: 'reports:read', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }, { ip: '127.0.0.1' });
  app.reportOAuth.requestForSession(pending.id, 's');
  const approved = app.reportOAuth.consent(pending.id, { sessionId: 's', approve: true, scopes: ['reports:read'], offlineAccess: false, totpVerified: true });
  const oauthToken = app.reportOAuth.token({
    grant_type: 'authorization_code', client_id: client.client_id, resource, redirect_uri: redirectUri,
    code: new URL(approved.redirect).searchParams.get('code'), code_verifier: verifier,
  }, { ip: '127.0.0.1' });
  const mcp = await hitTwice({
    method: 'POST', url: '/mcp/reports', remoteAddress: '10.10.0.4',
    headers: { ...hostHeaders, authorization: `Bearer ${oauthToken.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, payload: '{}',
  });
  const body = mcp.json();
  assert.equal(body.error.code, -32000);
  assert.equal(body.error.message, 'Request rate exceeded');
});

test('两步验证：启用后登录需要验证码，验证码不可重放', async () => {
  const { app, db } = await makeApp();
  const { cookie } = await login(app);
  const csrf = await csrfOf(app, cookie);
  const start = await app.inject({ method: 'POST', url: '/admin/settings/2fa/start', cookies: { rs_sess: cookie }, headers: form, payload: `_csrf=${csrf}` });
  assert.equal(start.statusCode, 200);
  const secret = db.getMeta('totp_pending');
  assert.ok(secret && start.body.includes(secret.slice(0, 4)));
  assert.match(start.body, /<svg class="qr"[^>]*viewBox="0 0 \d+ \d+"/, '设置页内联二维码');
  assert.ok(!/<img[^>]+src="https?:/.test(start.body), '二维码不依赖外部图片');
  const bad = await app.inject({ method: 'POST', url: '/admin/settings/2fa/confirm', cookies: { rs_sess: cookie }, headers: form, payload: `_csrf=${csrf}&code=000000` });
  assert.ok(bad.body.includes('验证码不正确'));
  const code = totpCode(secret);
  await app.inject({ method: 'POST', url: '/admin/settings/2fa/confirm', cookies: { rs_sess: cookie }, headers: form, payload: `_csrf=${csrf}&code=${code}` });
  assert.equal(db.getMeta('totp_secret'), secret);
  // 没有验证码无法登录；刚用过的验证码不能重放
  assert.equal((await login(app)).res.statusCode, 401);
  assert.equal((await login(app, { code })).res.statusCode, 401, '重放被拒绝');
  const next = totpCode(secret, Math.floor(Date.now() / 30000) + 1);
  const ok = await login(app, { code: next });
  assert.equal(ok.res.statusCode, 303);
  assert.ok((await app.inject('/admin/login')).body.includes('name="code"'));
});

test('已启用的脱敏规则无法编译时阻断报告发布并提示规则 ID', async () => {
  const db = openDb(':memory:');
  const t = new Date().toISOString();
  const ruleId = Number(db.run(`INSERT INTO rules(kind,name,pattern,ignore_case,action,replacement,enabled,note,created_at,updated_at)
    VALUES('regex','损坏规则','(',0,'mask','',1,'',:t,:t)`, { t }).lastInsertRowid);
  const app = buildApp({ config: { ...base }, db });
  await app.ready();
  try {
    const res = await app.inject({
      method: 'POST', url: '/api/v1/publish', headers: { authorization: 'Bearer env-token-xyz', 'content-type': 'application/json' },
      payload: JSON.stringify({ filename: '阻断测试.md', content: '# 阻断测试\n\n正文内容。' }),
    });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, new RegExp(`#${ruleId}`));
    assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0, '规则无法编译时不得创建待审稿');
    assert.equal(db.get('SELECT COUNT(*) AS n FROM reports').n, 0, '规则无法编译时不得发布报告');
  } finally {
    await app.close();
    db.close();
  }
});
