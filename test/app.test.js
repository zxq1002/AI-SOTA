import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { RENDER_REV } from '../src/lib/markdown.js';
import { GROUP } from '../src/content/group.js';

const tmp = mkdtempSync(join(tmpdir(), 'report-site-'));
// 本地配置（不入库）的测试替身：通用示例关键词与标签
writeFileSync(join(tmp, 'site.local.json'), JSON.stringify({
  keywordRules: [
    { name: '机构名：示例银行', pattern: '示例银行', replacement: '某银行' },
    { name: '机构名：示例行', pattern: '示例行', replacement: '某银行' },
    { name: '机构名：EXBANK', pattern: 'EXBANK', replacement: 'BANK' },
  ],
  tags: [{ tag: '示例平台', pattern: '示例平台' }],
}));
const config = {
  siteTitle: '测试站点', siteTagline: '测试', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'pass-for-test',
  sessionSecret: 'secret', publishToken: 'env-token', secureCookies: false, trustProxy: false, maxUploadMB: 5,
  draftTtlDays: 14, dbPath: ':memory:', backupDir: join(tmp, 'backups'), dataDir: tmp, localConfigPath: join(tmp, 'site.local.json'),
};
let app;
let db;
const api = (method, url, payload, token = 'env-token') => app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });

// 管理员会话：登录后取 Cookie 与 CSRF 令牌
let adminCookie = '';
let csrf = '';
async function login() {
  const res = await app.inject({ method: 'POST', url: '/admin/login', payload: 'username=admin&password=pass-for-test', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(res.statusCode, 303);
  adminCookie = res.cookies.find((c) => c.name === 'rs_sess').value;
  const page = await adminGet('/admin');
  csrf = page.body.match(/name="_csrf" value="([^"]+)"/)[1];
}
const adminGet = (url) => app.inject({ method: 'GET', url, cookies: { rs_sess: adminCookie } });
const adminPost = (url, form, extra = {}) => app.inject({
  method: 'POST', url, cookies: { rs_sess: adminCookie }, headers: { 'content-type': 'application/x-www-form-urlencoded', ...extra },
  payload: new URLSearchParams({ _csrf: csrf, ...form }).toString(),
});
const flashOf = (res) => {
  const c = (res.cookies || []).find((cookie) => cookie.name === 'rs_flash');
  return c ? JSON.parse(Buffer.from(c.value, 'base64url').toString()) : null;
};

// 报告域页面统一断言：分别提取桌面顶栏、窄屏折叠菜单与报告二级标签，避免跨 </nav> 假绿
function assertReportNavShell(body, label, { activeHref, draftTotal = 0 } = {}) {
  const topNav = body.match(/<nav class="admin-nav"[\s\S]*?<\/nav>/)?.[0] || '';
  const mobileNav = body.match(/<details class="admin-menu">[\s\S]*?<\/details>/)?.[0] || '';
  const tabs = body.match(/<nav class="briefing-admin-tabs" aria-label="报告管理">[\s\S]*?<\/nav>/)?.[0] || '';
  assert.ok(topNav, `${label} 缺少桌面顶栏`);
  assert.ok(mobileNav, `${label} 缺少窄屏菜单`);
  assert.ok(tabs, `${label} 缺少报告二级菜单`);
  assert.match(topNav, /href="\/admin" aria-current="page">报告/, `${label} 桌面顶栏高亮报告`);
  assert.match(mobileNav, /href="\/admin" aria-current="page">报告/, `${label} 窄屏菜单高亮报告`);
  assert.match(mobileNav, /<summary>后台菜单 <strong>报告<\/strong><\/summary>/, `${label} 窄屏摘要为报告`);
  if (draftTotal) {
    const badge = new RegExp(`href="/admin" aria-current="page">报告<span class="badge warn"[^>]*>${draftTotal}`);
    assert.match(topNav, badge, `${label} 桌面顶栏报告角标`);
    assert.match(mobileNav, badge, `${label} 窄屏菜单报告角标`);
    assert.match(tabs, new RegExp(`href="/admin/drafts"\\s*>待审核<span class="badge warn">${draftTotal}`), `${label} 二级待审核角标`);
  } else {
    assert.doesNotMatch(topNav, /href="\/admin" aria-current="page">报告<span class="badge/, `${label} 无待审稿时桌面顶栏不显示角标`);
    assert.doesNotMatch(mobileNav, /href="\/admin" aria-current="page">报告<span class="badge/, `${label} 无待审稿时窄屏菜单不显示角标`);
    assert.doesNotMatch(tabs, /href="\/admin\/drafts"\s*>待审核<span class="badge/, `${label} 无待审稿时二级标签不显示角标`);
  }
  if (activeHref) {
    assert.ok(tabs.includes(`href="${activeHref}" aria-current="page"`), `${label} 高亮二级 ${activeHref}`);
  }
  return { topNav, mobileNav, tabs };
}

before(async () => {
  db = openDb(':memory:');
  app = buildApp({ config, db });
  await app.ready();
  await login();
});
after(async () => {
  await app.close();
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const DOC = (v, extra = '') => `# 测试报告\n\n| 项目 | 内容 |\n|---|---|\n| 版本 | ${v} |\n| 更新日期 | 2026-09-2${v.slice(-1)} |\n\n这是一段足够长的正文摘要，用于验证站点发布流程是否正常。${extra}\n\n## 第一章\n\n内容 ${v}\n`;

test('接口令牌校验', async () => {
  assert.equal((await api('GET', '/api/v1/ping', undefined, 'wrong')).statusCode, 401);
  assert.equal((await api('GET', '/api/v1/ping')).json().ok, true);
});

test('发布、自动识别新版本、历史版本默认隐藏', async () => {
  const r1 = (await api('POST', '/api/v1/publish', { filename: '测试报告-v1.0.md', content: DOC('v1.0'), category: 'discussion', tags: 'A,B' })).json();
  assert.equal(r1.status, 'created');
  assert.equal(r1.published, true);
  assert.equal(r1.url, 'https://reports.test/r/测试报告'.replace('测试报告', encodeURIComponent('测试报告')));
  const r2 = (await api('POST', '/api/v1/publish', { filename: '测试报告-v1.1.md', content: DOC('v1.1') })).json();
  assert.equal(r2.status, 'updated');
  assert.equal(r2.seq, 2);
  assert.equal(r2.label, 'v1.1');
  // 相同内容不重复生成版本
  assert.equal((await api('POST', '/api/v1/publish', { filename: '测试报告-v1.1.md', content: DOC('v1.1') })).json().status, 'unchanged');

  const slug = encodeURIComponent('测试报告');
  const page = await app.inject(`/r/${slug}`);
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('内容 v1.1'));
  assert.ok(!page.body.includes('data-version-select'), '历史版本未公开时不显示版本切换');
  assert.equal((await app.inject(`/r/${slug}/v/1`)).statusCode, 404, '历史版本默认对读者不可见');
  assert.equal((await adminGet(`/r/${slug}/v/1`)).statusCode, 200, '管理员可查看历史版本');

  // 公开历史版本后读者可见
  const v1 = db.get("SELECT v.id FROM versions v JOIN reports r ON r.id = v.report_id WHERE r.slug = '测试报告' AND v.seq = 1");
  assert.equal((await adminPost(`/admin/versions/${v1.id}/visibility`, { visible: '1' })).statusCode, 303);
  const hist = await app.inject(`/r/${slug}/v/1`);
  assert.equal(hist.statusCode, 200);
  assert.ok(hist.body.includes('内容 v1.0'));
  assert.ok((await app.inject(`/r/${slug}`)).body.includes('data-version-select'));
  // 下载 Markdown
  const raw = await app.inject(`/r/${slug}/raw.md`);
  assert.equal(raw.headers['content-type'], 'text/markdown; charset=utf-8');
  assert.ok(raw.body.includes('内容 v1.1'));
});

test('多词搜索同时标出关键词并展示包含两词的正文片段', async () => {
  const content = '# 多词检索示例\n\n这是用于验证检索片段的公开报告。\n\n## 观察\n\n苍穹信号与琥珀链路在同一次分析中相互关联。\n';
  const published = await api('POST', '/api/v1/publish', {
    filename: '多词检索示例-v1.0.md', content, category: 'external', tags: '检索',
  });
  assert.equal(published.statusCode, 200);
  const page = await app.inject('/?q=%E8%8B%8D%E7%A9%B9%20%E7%90%A5%E7%8F%80');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /正文命中/);
  assert.match(page.body, /<mark>苍穹<\/mark>/);
  assert.match(page.body, /<mark>琥珀<\/mark>/);
});

test('须人工确认的敏感信息转入待审核，元数据同样脱敏', async () => {
  const content = DOC('v1.0', '联系电话 13812345678。') + '\n```\npassword: Hunter2024!\n```\n';
  const res = await api('POST', '/api/v1/publish', { filename: '敏感-v1.0.md', content });
  assert.equal(res.statusCode, 202);
  const body = res.json();
  assert.equal(body.status, 'pending');
  assert.equal(body.summary.byAction.block, 1);
  const draftId = body.reviewUrl.split('/').pop();
  // 摘要来自原文，也必须脱敏
  const review = await adminGet(`/admin/drafts/${draftId}`);
  assert.ok(review.body.includes('138****5678'));
  assert.ok(!/<textarea id="summary"[^>]*>[^<]*13812345678/.test(review.body), '摘要不应含原始手机号');
  // 提交：人工确认项选择脱敏
  const fps = [...review.body.matchAll(/name="d:([^"]+)" value="mask"/g)].map((m) => m[1]);
  const form = { title: '敏感报告', target: 'new', category: 'external', tags: '', slug: 'sensitive', visibility: 'public', summary: '摘要 13900001111', publish: '1' };
  for (const fp of fps) form[`d:${fp}`] = 'mask';
  assert.equal((await adminPost(`/admin/drafts/${draftId}/commit`, form)).statusCode, 303);
  const r = db.get("SELECT r.summary, v.content FROM reports r JOIN versions v ON v.id = r.current_version_id WHERE r.slug = 'sensitive'");
  assert.ok(!r.content.includes('13812345678') && !r.content.includes('Hunter2024!'));
  assert.equal(r.summary, '摘要 139****1111', '管理员填写的摘要也会脱敏');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0, '提交后删除原文');
  // 首页与 RSS 不含原文
  const feed = await app.inject('/feed.xml');
  assert.ok(!feed.body.includes('13900001111'));
});

test('下架后读者 404，管理员可预览', async () => {
  const r = db.get("SELECT id FROM reports WHERE slug = 'sensitive'");
  await adminPost(`/admin/reports/${r.id}/status`, { status: 'unpublished' });
  assert.equal((await app.inject('/r/sensitive')).statusCode, 404);
  assert.ok(!(await app.inject('/')).body.includes('敏感报告'));
  const preview = await adminGet('/r/sensitive');
  assert.equal(preview.statusCode, 200);
  assert.ok(preview.body.includes('已下架'));
  // 命令行重新上架
  assert.equal((await api('POST', '/api/v1/reports/sensitive/status', { status: 'published' })).json().status, 'published');
  assert.equal((await app.inject('/r/sensitive')).statusCode, 200);
});

test('私密报告需要口令，不出现在列表中', async () => {
  const r = db.get("SELECT id FROM reports WHERE slug = 'sensitive'");
  await adminPost(`/admin/reports/${r.id}`, { title: '敏感报告', slug: 'sensitive', category: 'external', tags: '', visibility: 'private', password: 'open-sesame', summary: 's' });
  assert.ok(!(await app.inject('/')).body.includes('敏感报告'));
  const locked = await app.inject('/r/sensitive');
  assert.ok(locked.body.includes('访问口令'));
  assert.ok(!locked.body.includes('data-prose'));
  const lockedRaw = await app.inject('/r/sensitive/raw.md');
  assert.match(lockedRaw.headers['content-type'], /^text\/html/, '未解锁时下载地址返回口令页而非 Markdown');
  assert.ok(!lockedRaw.body.includes('第一章'));
  const bad = await app.inject({ method: 'POST', url: '/r/sensitive/unlock', payload: 'password=wrong', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(bad.statusCode, 401);
  const ok = await app.inject({ method: 'POST', url: '/r/sensitive/unlock', payload: 'password=open-sesame', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(ok.statusCode, 303);
  const cookie = ok.cookies.find((c) => c.name === `rs_u${r.id}`);
  const opened = await app.inject({ url: '/r/sensitive', cookies: { [cookie.name]: cookie.value } });
  assert.ok(opened.body.includes('data-prose'));
  // 修改口令后旧凭证失效
  await adminPost(`/admin/reports/${r.id}`, { visibility: 'private', password: 'new-pass', title: '敏感报告', slug: 'sensitive', category: 'external', tags: '', summary: 's' });
  const again = await app.inject({ url: '/r/sensitive', cookies: { [cookie.name]: cookie.value } });
  assert.ok(!again.body.includes('data-prose'));
});

test('后台鉴权与 CSRF', async () => {
  const anon = await app.inject('/admin');
  assert.equal(anon.statusCode, 302);
  const noCsrf = await app.inject({ method: 'POST', url: '/admin/rules', cookies: { rs_sess: adminCookie }, payload: 'pattern=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(noCsrf.statusCode, 403);
  const badOrigin = await adminPost('/admin/rules', { pattern: 'x', kind: 'keyword', action: 'mask', enabled: '1' }, { origin: 'https://evil.test' });
  assert.equal(badOrigin.statusCode, 403);
  const badLogin = await app.inject({ method: 'POST', url: '/admin/login', payload: 'username=admin&password=nope', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(badLogin.statusCode, 401);
  // 伪造的会话 Cookie 无效
  assert.equal((await app.inject({ url: '/admin', cookies: { rs_sess: adminCookie.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a')) } })).statusCode, 302);
});

test('新增关键词规则后全量脱敏复查并补充脱敏', async () => {
  assert.equal((await adminPost('/admin/rules', { name: '内部代号', kind: 'keyword', pattern: '第一章', replacement: '[代号]', action: 'mask', enabled: '1', ignore_case: '1' })).statusCode, 303);
  const rescan = await adminGet('/admin/rescan');
  assert.ok(rescan.body.includes('测试报告'));
  const r = db.get("SELECT id, current_version_id FROM reports WHERE slug = '测试报告'");
  await adminPost(`/admin/rescan/${r.id}/apply`, {});
  const after = db.get("SELECT v.seq, v.content FROM reports r JOIN versions v ON v.id = r.current_version_id WHERE r.slug = '测试报告'");
  assert.equal(after.seq, 3);
  assert.ok(after.content.includes('## [代号]') && !after.content.includes('第一章'));
});

test('恢复旧版本生成新版本，差异对比可用', async () => {
  const r = db.get("SELECT id FROM reports WHERE slug = '测试报告'");
  const v1 = db.get('SELECT id FROM versions WHERE report_id = :id AND seq = 1', { id: r.id });
  await adminPost(`/admin/versions/${v1.id}/restore`, {});
  const cur = db.get('SELECT v.seq, v.content, v.note FROM reports r JOIN versions v ON v.id = r.current_version_id WHERE r.id = :id', { id: r.id });
  assert.equal(cur.seq, 4);
  assert.ok(cur.content.includes('内容 v1.0'));
  assert.equal(cur.note, '恢复自 r1');
  const diff = await adminGet(`/admin/reports/${r.id}/diff?from=2&to=4`);
  assert.equal(diff.statusCode, 200);
  assert.ok(diff.body.includes('行新增'));
  const draftTotal = db.get('SELECT COUNT(*) AS n FROM drafts').n;
  assertReportNavShell(diff.body, '版本对比页', { activeHref: '/admin', draftTotal });
  // 缺参或无效版本仍保持 404 契约
  for (const url of [
    `/admin/reports/${r.id}/diff`,
    `/admin/reports/${r.id}/diff?from=2`,
    `/admin/reports/${r.id}/diff?from=2&to=999`,
  ]) {
    assert.equal((await adminGet(url)).statusCode, 404, `${url} 应返回 404`);
  }
  // 当前版本不能删除
  const curRow = db.get('SELECT current_version_id AS id FROM reports WHERE id = :id', { id: r.id });
  await adminPost(`/admin/versions/${curRow.id}/delete`, {});
  assert.ok(db.get('SELECT id FROM versions WHERE id = :id', { id: curRow.id }));
});

test('后台上传：multipart 需要 CSRF，上传后进入审核', async () => {
  const boundary = '----t';
  const part = (name, value, filename) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${filename ? `; filename="${filename}"` : ''}\r\n${filename ? 'Content-Type: text/markdown\r\n' : ''}\r\n${value}\r\n`;
  const payload = (withCsrf) => (withCsrf ? part('_csrf', csrf) : '') + part('files', DOC('v2.0'), '测试报告-v2.0.md') + `--${boundary}--\r\n`;
  const headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  const denied = await app.inject({ method: 'POST', url: '/admin/upload', cookies: { rs_sess: adminCookie }, headers, payload: payload(false) });
  assert.notEqual(denied.statusCode, 200);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, 0);
  const ok = await app.inject({ method: 'POST', url: '/admin/upload', cookies: { rs_sess: adminCookie }, headers, payload: payload(true) });
  assert.equal(ok.statusCode, 303);
  assert.match(ok.headers.location, /^\/admin\/drafts\//);
  const d = db.get('SELECT target_report_id FROM drafts');
  assert.ok(d.target_report_id, '自动识别为已有报告的新版本');
});

test('内联图片：后台上传/预览/上架展示，API 入口拒绝，设置页即时生效', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const png = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const md = `# 内联图片报告\n\n这是含内联图片的正文，用于验证后台入口、渲染与上架流程。\n\n![示例图](${png})\n`;
  const boundary = '----inline';
  const part = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const payload = part('_csrf', csrf) + part('pause_placeholder', '') + part('paste_name', '内联图片报告-v1.0.md') + part('paste', md) + `--${boundary}--\r\n`;
  const headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  const before = db.get('SELECT COUNT(*) AS n FROM drafts').n;
  const up = await app.inject({ method: 'POST', url: '/admin/upload', cookies: { rs_sess: adminCookie }, headers, payload });
  assert.equal(up.statusCode, 303);
  assert.match(up.headers.location, /^\/admin\/drafts\//);
  const draftId = up.headers.location.split('/').pop();
  assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, before + 1);
  const draft = db.get('SELECT meta, origin FROM drafts WHERE id = :id', { id: draftId });
  assert.equal(JSON.parse(draft.meta).allowDataImages, true);

  const preview = await adminGet(`/admin/drafts/${draftId}/preview`);
  assert.equal(preview.statusCode, 200);
  assert.match(preview.body, /<img src="data:image\/png;base64,[^"]+"[^>]*loading="lazy"\s*\/?>/);

  const committed = await adminPost(`/admin/drafts/${draftId}/commit`, {
    title: '内联图片报告', target: 'new', category: 'external', tags: '', slug: 'inline-image-report', visibility: 'public', summary: '含内联图片', publish: '1',
  });
  assert.equal(committed.statusCode, 303);
  const page = await app.inject('/r/inline-image-report');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /<img src="data:image\/png;base64,[^"]+"[^>]*loading="lazy"\s*\/?>/);

  // 命令行入口拒绝内联图片并返回结构化错误码
  const rejected = await api('POST', '/api/v1/publish', { filename: '命令行含图-v1.0.md', content: md });
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.json().code, 'INLINE_IMAGE_NOT_ALLOWED');

  // 设置页读取当前值并即时更新
  const settings = await adminGet('/admin/settings');
  assert.match(settings.body, /id="inline-images"/);
  assert.match(settings.body, /name="maxImageKB"[^>]+value="1024"/);
  assert.equal((await adminPost('/admin/settings/inline-images', { maxImageKB: '1024', maxDocKB: '5120' })).statusCode, 303);
  assert.match((await adminGet('/admin/settings')).body, /name="maxDocKB"[^>]+value="5120"/);
  // 单张大于总上限与越界值被拒绝，配置不变
  assert.equal((await adminPost('/admin/settings/inline-images', { maxImageKB: '2048', maxDocKB: '1024' })).statusCode, 303);
  assert.match((await adminGet('/admin/settings')).body, /name="maxImageKB"[^>]+value="1024"/);

  // 调低单张上限后，新的上传被拒绝且不建草稿
  await adminPost('/admin/settings/inline-images', { maxImageKB: '64', maxDocKB: '5120' });
  const big = Buffer.concat([pngBytes, Buffer.alloc(70 * 1024)]);
  const bigMd = `# 超限图\n\n![大图](data:image/png;base64,${big.toString('base64')})\n`;
  const bigPayload = part('_csrf', csrf) + part('paste_name', '超限图-v1.0.md') + part('paste', bigMd) + `--${boundary}--\r\n`;
  const after = db.get('SELECT COUNT(*) AS n FROM drafts').n;
  const rejectedUp = await app.inject({ method: 'POST', url: '/admin/upload', cookies: { rs_sess: adminCookie }, headers, payload: bigPayload });
  assert.equal(rejectedUp.statusCode, 303);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, after, '超限上传不建草稿');
  // 恢复默认，避免影响后续共享用例
  await adminPost('/admin/settings/inline-images', { maxImageKB: '1024', maxDocKB: '5120' });
});

test('内联图片：大字段 CRLF 粘贴与审核页 multipart 保存，截断/坏 CSRF 不覆盖原草稿', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const png = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const boundary = '----big';
  const field = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  // 浏览器 textarea 会把 LF 展开为 CRLF：规范化约 4.95 MB、传输约 5.6 MB，旧 fieldSize(1 MB) 会截断。
  const large = `# 高换行密度\n\n![图](${png})\n\n${'a'.repeat(4300000)}${'\r\n'.repeat(650000)}\n`;
  const beforeDrafts = db.get('SELECT COUNT(*) AS n FROM drafts').n;
  const uploaded = await app.inject({
    method: 'POST', url: '/admin/upload', cookies: { rs_sess: adminCookie }, headers,
    payload: field('_csrf', csrf) + field('paste_name', '高换行-v1.0.md') + field('paste', large) + `--${boundary}--\r\n`,
  });
  assert.equal(uploaded.statusCode, 303);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n, beforeDrafts + 1);
  const draftId = uploaded.headers.location.split('/').pop();
  const original = db.get('SELECT raw FROM drafts WHERE id = :id', { id: draftId }).raw;
  assert.ok(Buffer.byteLength(original) > 1024 * 1024, '规范化后仍超过 1 MB');

  // 接近 maxUploadMB 的多字节中文 + 合法小图，经 multipart/form-data 原样保存。
  const edited = `# 编辑标题\n\n${'中文内容。'.repeat(300000)}\n\n![图](${png})\n`;
  const editPayload = (token, raw) => field('_csrf', token) + field('raw', raw) + `--${boundary}--\r\n`;
  const saved = await app.inject({
    method: 'POST', url: `/admin/drafts/${draftId}/content`, cookies: { rs_sess: adminCookie }, headers,
    payload: editPayload(csrf, edited),
  });
  assert.equal(saved.statusCode, 303);
  const after = db.get('SELECT raw FROM drafts WHERE id = :id', { id: draftId }).raw;
  assert.ok(after.startsWith('# 编辑标题'));
  assert.ok(after.includes(png), '图片字节完整保存');

  // 错误 CSRF 不覆盖
  const badToken = await app.inject({
    method: 'POST', url: `/admin/drafts/${draftId}/content`, cookies: { rs_sess: adminCookie }, headers,
    payload: editPayload('wrong-token', '# 覆盖\n'),
  });
  // 后台 POST 的 UserError 经统一错误处理展示 flash 并 303 返回审核页
  assert.equal(badToken.statusCode, 303);
  assert.equal(db.get('SELECT raw FROM drafts WHERE id = :id', { id: draftId }).raw, after);

  // 超过 fieldSize 的字段被截断时同样拒绝，原草稿保持原样。
  const truncated = await app.inject({
    method: 'POST', url: `/admin/drafts/${draftId}/content`, cookies: { rs_sess: adminCookie }, headers,
    payload: editPayload(csrf, 'x'.repeat(10 * 1024 * 1024 + 1024)),
  });
  assert.equal(truncated.statusCode, 303);
  assert.equal(db.get('SELECT raw FROM drafts WHERE id = :id', { id: draftId }).raw, after);
  // 清理未提交草稿，避免影响后续共享用例
  await adminPost(`/admin/drafts/${draftId}/discard`, {});
});

test('内联图片：调低上限后历史版本公开/恢复与重新上架被拒绝且保留原状态', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // 已上架报告追加一个含较大图片的版本（约 80 KB），调低上限后该版本不得公开或恢复。
  const big = `data:image/png;base64,${Buffer.concat([pngBytes, Buffer.alloc(80 * 1024, 0x41)]).toString('base64')}`;
  const report = db.get("SELECT id, current_version_id FROM reports WHERE slug = 'inline-image-report'");
  const md = `# 内联图片报告\n\n## 大图版本\n\n![大图](${big})\n`;
  const boundary = '----big2';
  const part = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const up = await app.inject({
    method: 'POST', url: '/admin/upload', cookies: { rs_sess: adminCookie },
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: part('_csrf', csrf) + part('paste_name', '内联图片报告-v1.1.md') + part('paste', md) + `--${boundary}--\r\n`,
  });
  assert.equal(up.statusCode, 303);
  const draftId = up.headers.location.split('/').pop();
  await adminPost(`/admin/drafts/${draftId}/commit`, {
    title: '内联图片报告', target: String(report.id), category: 'external', tags: '', summary: '含内联图片', publish: '1',
  });
  const bigVersion = db.get('SELECT id, seq, public_visible FROM versions WHERE report_id = :id ORDER BY seq DESC LIMIT 1', { id: report.id });
  assert.equal(bigVersion.public_visible, 0);

  // 调低单张上限后，存量可见历史版本不能让报告重新上架。
  await adminPost('/admin/settings/inline-images', { maxImageKB: '64', maxDocKB: '5120' });
  const visible = await adminPost(`/admin/versions/${bigVersion.id}/visibility`, { visible: '1' });
  assert.equal(visible.statusCode, 303);
  assert.equal(db.get('SELECT public_visible FROM versions WHERE id = :id', { id: bigVersion.id }).public_visible, 0);

  // 新建合规小图版本作为当前版本，使大图版本成为可恢复的历史版本。
  const small = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const smallMd = `# 内联图片报告\n\n## 小图版本\n\n![小图](${small})\n`;
  const upSmall = await app.inject({
    method: 'POST', url: '/admin/upload', cookies: { rs_sess: adminCookie },
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: part('_csrf', csrf) + part('paste_name', '内联图片报告-v1.2.md') + part('paste', smallMd) + `--${boundary}--\r\n`,
  });
  assert.equal(upSmall.statusCode, 303);
  const smallDraft = upSmall.headers.location.split('/').pop();
  await adminPost(`/admin/drafts/${smallDraft}/commit`, {
    title: '内联图片报告', target: String(report.id), category: 'external', tags: '', summary: '含内联图片', publish: '1',
  });
  const versionsBefore = db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: report.id }).n;
  const restored = await adminPost(`/admin/versions/${bigVersion.id}/restore`, {});
  assert.equal(restored.statusCode, 303);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: report.id }).n, versionsBefore, '恢复被拒绝，未生成新版本');

  // 模拟降限前已公开的存量历史版本：首次/重新上架必须一并复核。
  db.run('UPDATE versions SET public_visible = 1 WHERE id = :id', { id: bigVersion.id });
  await adminPost(`/admin/reports/${report.id}/status`, { status: 'unpublished' });
  const republish = await adminPost(`/admin/reports/${report.id}/status`, { status: 'published' });
  assert.equal(republish.statusCode, 303);
  assert.equal(db.get('SELECT status FROM reports WHERE id = :id', { id: report.id }).status, 'unpublished');
  // 隐藏超限历史版本后即可重新上架。
  db.run('UPDATE versions SET public_visible = 0 WHERE id = :id', { id: bigVersion.id });
  await adminPost(`/admin/reports/${report.id}/status`, { status: 'published' });
  assert.equal(db.get('SELECT status FROM reports WHERE id = :id', { id: report.id }).status, 'published');
  // 恢复默认，避免影响后续共享用例
  await adminPost('/admin/settings/inline-images', { maxImageKB: '1024', maxDocKB: '5120' });
});

test('内联图片：暂存上线与补充脱敏超限时事务回滚，旧暂存版本可经审核页修复', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const small = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const big = `data:image/png;base64,${Buffer.concat([pngBytes, Buffer.alloc(80 * 1024, 0x41)]).toString('base64')}`;
  const createReport = (title, body, slug, extra = {}) => {
    const draft = app.store.createDraft({
      sourceName: `${title}-v1.0.md`, raw: `# ${title}\n\n${body}\n`, origin: 'web',
      overrides: { target: 'new', title, slug, category: 'external', visibility: 'public', ...extra }, actor: 'test',
    });
    return app.store.commitDraft(draft.id, { publish: true }, 'test').report;
  };
  const createStaged = (report, body, title) => {
    const draft = app.store.createDraft({
      sourceName: `${title}-v1.1.md`, raw: `# ${title}\n\n${body}\n`, origin: 'web',
      overrides: { target: report.id, title, stage: true }, actor: 'test',
    });
    return app.store.commitDraft(draft.id, { stage: true }, 'test').version;
  };

  // 1) 暂存版本在降限后上线：409 回滚，当前版本、暂存状态、版本数与报告元数据均不变。
  const promoteReport = createReport('暂存上线回滚', `当前版本\n\n![小图](${small})`, 'promote-rollback');
  const staged = createStaged(promoteReport, `暂存大图\n\n![大图](${big})`, '暂存上线回滚');
  const stagedBefore = db.get('SELECT seq, staged, staged_meta, content FROM versions WHERE id = :id', { id: staged.id });
  const reportBefore = db.get('SELECT title, current_version_id FROM reports WHERE id = :id', { id: promoteReport.id });
  const versionCountBefore = db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: promoteReport.id }).n;
  await adminPost('/admin/settings/inline-images', { maxImageKB: '64', maxDocKB: '5120' });
  const promote = await adminPost(`/admin/versions/${staged.id}/promote`, {});
  assert.equal(promote.statusCode, 303);
  assert.match(flashOf(promote)?.text || '', /内联图片|超过|上限/);
  assert.deepEqual(db.get('SELECT title, current_version_id FROM reports WHERE id = :id', { id: promoteReport.id }), reportBefore);
  assert.deepEqual(db.get('SELECT seq, staged, staged_meta, content FROM versions WHERE id = :id', { id: staged.id }), stagedBefore);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: promoteReport.id }).n, versionCountBefore);
  await adminPost('/admin/settings/inline-images', { maxImageKB: '1024', maxDocKB: '5120' });

  // 2) 补充脱敏后正文仍超限：409 回滚正文脱敏、元数据修改与新版本。
  const rescanReport = createReport('补充脱敏回滚', `![大图](${big})`, 'rescan-rollback');
  // 建稿时会先脱敏；这里直接写回含手机号的当前版本，模拟补充脱敏确实产生正文替换。
  db.run('UPDATE versions SET content = :content WHERE id = :id', {
    content: `# 补充脱敏回滚\n\n电话 13812345678\n\n![大图](${big})\n`, id: rescanReport.current_version_id,
  });
  db.run('UPDATE reports SET title = :t, summary = :s WHERE id = :id', {
    t: '电话 13812345678', s: '电话 13812345678', id: rescanReport.id,
  });
  const rescanReportBefore = db.get('SELECT title, summary, current_version_id FROM reports WHERE id = :id', { id: rescanReport.id });
  const rescanVersionBefore = db.get('SELECT content, redactions FROM versions WHERE id = :id', { id: rescanReport.current_version_id });
  const rescanCountBefore = db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: rescanReport.id }).n;
  await adminPost('/admin/settings/inline-images', { maxImageKB: '64', maxDocKB: '5120' });
  const rescan = await adminPost(`/admin/rescan/${rescanReport.id}/apply`, {});
  assert.equal(rescan.statusCode, 303);
  assert.match(flashOf(rescan)?.text || '', /内联图片|超过|上限/);
  assert.deepEqual(db.get('SELECT title, summary, current_version_id FROM reports WHERE id = :id', { id: rescanReport.id }), rescanReportBefore);
  assert.deepEqual(db.get('SELECT content, redactions FROM versions WHERE id = :id', { id: rescanReport.current_version_id }), rescanVersionBefore);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: rescanReport.id }).n, rescanCountBefore);

  // 3) 资格 0 的旧暂存版本首次拉稿不能被含图正文卡死；移除图片后可重新提交。
  const legacyReport = createReport('旧暂存修复', '当前正文', 'legacy-staged-fix');
  const legacyStaged = createStaged(legacyReport, '旧暂存正文', '旧暂存修复');
  db.run('UPDATE versions SET content = :content, allow_data_images = 0, render_rev = 0 WHERE id = :id', {
    content: `# 旧暂存修复\n\n旧暂存正文\n\n![旧图](${small})\n`, id: legacyStaged.id,
  });
  const fixedDraft = app.store.draftFromStaged(legacyStaged.id, 'test');
  assert.ok(fixedDraft?.id, '旧暂存版本必须能生成审核草稿');
  assert.equal(fixedDraft.meta.allowDataImages, false);
  app.store.updateDraftContent(fixedDraft.id, '# 旧暂存修复\n\n移除旧图后的正文\n', 'test');
  const fixed = app.store.commitDraft(fixedDraft.id, { stage: true }, 'test');
  assert.equal(fixed.version.seq >= legacyStaged.seq, true);
  const fixedRow = db.get('SELECT content, allow_data_images, staged FROM versions WHERE id = :id', { id: fixed.version.id });
  assert.equal(fixedRow.allow_data_images, 0);
  assert.equal(fixedRow.staged, 1);
  assert.ok(!fixedRow.content.includes(';base64,'));

  await adminPost('/admin/settings/inline-images', { maxImageKB: '1024', maxDocKB: '5120' });
});

test('内联图片：补充脱敏的长替换使文档超限时，暂存上线与全量复查均回滚', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const small = `data:image/png;base64,${pngBytes.toString('base64')}`;
  // 5000 个短命中各替换为 60 字符，原正文约 25 KB，替换后约 325 KB。
  const expansion = 'zzqq '.repeat(5000);
  const body = `# 长替换回滚\n\n${expansion}\n\n![图](${small})\n`;
  const maxDocKB = 280;
  assert.ok(Buffer.byteLength(body) < maxDocKB * 1024);
  const createReport = (slug) => {
    const draft = app.store.createDraft({
      sourceName: '长替换回滚-v1.0.md', raw: body, origin: 'web',
      overrides: { target: 'new', title: '长替换回滚', slug, category: 'external', visibility: 'public' }, actor: 'test',
    });
    return app.store.commitDraft(draft.id, { publish: true }, 'test').report;
  };
  const createStaged = (report) => {
    const draft = app.store.createDraft({
      sourceName: '长替换回滚-v1.1.md', raw: `${body}\n\n暂存差异\n`, origin: 'web',
      overrides: { target: report.id, title: 'zzqq', stage: true }, actor: 'test',
    });
    return app.store.commitDraft(draft.id, { stage: true }, 'test').version;
  };
  const restoreLimit = async () => {
    await adminPost('/admin/settings/inline-images', { maxImageKB: '1024', maxDocKB: '5120' });
  };
  const promoteReport = createReport('long-expand-promote');
  const staged = createStaged(promoteReport);
  const rescanReport = createReport('long-expand-rescan');
  db.run('UPDATE reports SET title = :t, summary = :s WHERE id = :id', {
    t: 'zzqq', s: 'zzqq', id: rescanReport.id,
  });
  const ruleId = app.store.saveRule({
    kind: 'keyword', name: '长替换回滚测试', pattern: 'zzqq', replacement: 'Q'.repeat(60), action: 'mask', enabled: 1,
  }, 'test');
  try {
    const stagedBefore = db.get('SELECT seq, staged, staged_meta, content FROM versions WHERE id = :id', { id: staged.id });
    const reportBefore = db.get('SELECT title, current_version_id FROM reports WHERE id = :id', { id: promoteReport.id });
    const countBefore = db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: promoteReport.id }).n;
    await adminPost('/admin/settings/inline-images', { maxImageKB: '256', maxDocKB: String(maxDocKB) });
    await assert.rejects(
      async () => app.store.promoteVersion(staged.id, {}, 'test'),
      (error) => error.status === 409 && /文档总上限|超过/.test(error.message),
    );
    const promote = await adminPost(`/admin/versions/${staged.id}/promote`, {});
    assert.equal(promote.statusCode, 303);
    assert.match(flashOf(promote)?.text || '', /文档总上限|超过/);
    assert.deepEqual(db.get('SELECT title, current_version_id FROM reports WHERE id = :id', { id: promoteReport.id }), reportBefore);
    assert.deepEqual(db.get('SELECT seq, staged, staged_meta, content FROM versions WHERE id = :id', { id: staged.id }), stagedBefore);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: promoteReport.id }).n, countBefore);

    await restoreLimit();
    const versionBefore = db.get('SELECT content, redactions FROM versions WHERE id = :id', { id: rescanReport.current_version_id });
    const rescanReportBefore = db.get('SELECT title, summary, current_version_id FROM reports WHERE id = :id', { id: rescanReport.id });
    const rescanCountBefore = db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: rescanReport.id }).n;
    await adminPost('/admin/settings/inline-images', { maxImageKB: '256', maxDocKB: String(maxDocKB) });
    await assert.rejects(
      async () => app.store.applyRescan(rescanReport.id, 'test'),
      (error) => error.status === 409 && /文档总上限|超过/.test(error.message),
    );
    const rescan = await adminPost(`/admin/rescan/${rescanReport.id}/apply`, {});
    assert.equal(rescan.statusCode, 303);
    assert.match(flashOf(rescan)?.text || '', /文档总上限|超过/);
    assert.deepEqual(db.get('SELECT content, redactions FROM versions WHERE id = :id', { id: rescanReport.current_version_id }), versionBefore);
    assert.deepEqual(db.get('SELECT title, summary, current_version_id FROM reports WHERE id = :id', { id: rescanReport.id }), rescanReportBefore);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: rescanReport.id }).n, rescanCountBefore);
  } finally {
    app.store.deleteRule(ruleId, 'test');
    await restoreLimit();
  }
});

test('紧急禁图：页面/历史原文/草稿与新上传均被阻断，重复执行只续跑剩余版本', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const pending = app.store.createDraft({
    sourceName: '禁图前已合格草稿.md',
    raw: `# 禁图前草稿\n\n![图](${png})\n`,
    origin: 'web',
    overrides: { target: 'new', slug: 'disabled-pending-draft' },
    actor: 'test',
  });
  const versionsBefore = db.get('SELECT COUNT(*) AS n FROM versions').n;
  const first = app.store.disableInlineImages('test');
  assert.equal(first.policy.enabled, false);
  const raw = await app.inject('/r/inline-image-report/raw.md');
  assert.equal(raw.statusCode, 503);
  assert.match(raw.headers['cache-control'], /no-store/);
  const page = await app.inject('/r/inline-image-report');
  assert.equal(page.statusCode, 200);
  assert.ok(!/<img[^>]+data:image/i.test(page.body), '渲染缓存中的内联图已剥离');

  // 已公开的含图历史版本：下载与内容协商都必须返回 503 + no-store。
  const report = db.get("SELECT id, current_version_id FROM reports WHERE slug = 'inline-image-report'");
  const history = db.get(`SELECT id, seq FROM versions WHERE report_id = :rid AND id != :cur AND content LIKE '%data:image%' ORDER BY seq DESC LIMIT 1`,
    { rid: report.id, cur: report.current_version_id });
  assert.ok(history, '需要一条含图历史版本');
  db.run('UPDATE versions SET public_visible = 1 WHERE id = :id', { id: history.id });
  const histRaw = await app.inject(`/r/inline-image-report/v/${history.seq}/raw.md`);
  assert.equal(histRaw.statusCode, 503);
  assert.match(histRaw.headers['cache-control'], /no-store/);
  const histMd = await app.inject({ url: `/r/inline-image-report/v/${history.seq}`, headers: { accept: 'text/markdown' } });
  assert.equal(histMd.statusCode, 503);
  assert.match(histMd.headers['cache-control'], /no-store/);

  // 真实的已上架无图报告仍可下载，不能再用不存在的 slug 以 404 假绿。
  const plain = await app.inject({ url: `/r/${encodeURIComponent('测试报告')}`, headers: { accept: 'text/markdown' } });
  assert.equal(plain.statusCode, 200);
  assert.match(plain.headers['content-type'], /text\/markdown/);
  assert.ok(!plain.body.includes('data:image'));

  // 禁图期间，禁图前已合格的草稿也不能提交含图正文。
  await assert.rejects(
    async () => app.store.commitDraft(pending.id, { publish: true }, 'test'),
    (error) => error.status === 400 && error.code === 'INLINE_IMAGE_DISABLED',
  );
  assert.equal(db.get('SELECT COUNT(*) AS n FROM versions').n, versionsBefore);

  // 新上传含图正文同样被拒绝且不建草稿。
  const boundary = '----disabled';
  const part = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const upload = await app.inject({
    method: 'POST', url: '/admin/upload', cookies: { rs_sess: adminCookie },
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: part('_csrf', csrf) + part('paste_name', '禁图上传.md') + part('paste', `# 禁图上传\n\n![图](${png})\n`) + `--${boundary}--\r\n`,
  });
  assert.equal(upload.statusCode, 303);
  assert.match(flashOf(upload)?.text || '', /停用|移除图片/);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM drafts WHERE source_name = '禁图上传.md'").n, 0);

  // 已禁用时再次执行只续跑 render_rev 落后的版本，不重置全部版本。
  const versions = db.all('SELECT id FROM versions ORDER BY id LIMIT 2');
  db.run('UPDATE versions SET render_rev = 0, html = :html WHERE id = :id', { html: 'SENTINEL', id: versions[0].id });
  db.run('UPDATE versions SET render_rev = :rev, html = :html WHERE id = :id', { rev: RENDER_REV, html: 'KEEP', id: versions[1].id });
  const again = app.store.disableInlineImages('test');
  assert.equal(again.disabled, false);
  assert.equal(again.rerendered, 1);
  assert.notEqual(db.get('SELECT html FROM versions WHERE id = :id', { id: versions[0].id }).html, 'SENTINEL');
  assert.equal(db.get('SELECT html FROM versions WHERE id = :id', { id: versions[1].id }).html, 'KEEP', '已完成版本不重复重建');
  const third = app.store.disableInlineImages('test');
  assert.equal(third.rerendered, 0, '全部完成后再次执行不再重建');

  // 设置页只调整上限，不能顺带复开。
  await adminPost('/admin/settings/inline-images', { maxImageKB: '1024', maxDocKB: '5120' });
  assert.equal(app.store.inlineImagePolicy().enabled, false, '设置页不会顺带重新启用');

  // 恢复启用并重建缓存，避免影响后续共享用例
  app.store.deleteDraft(pending.id, 'test');
  const policy = JSON.parse(db.getMeta('inline_image_policy'));
  db.setMeta('inline_image_policy', JSON.stringify({ ...policy, enabled: true }));
  db.run('UPDATE versions SET render_rev = 0');
  app.store.rerenderStale();
});

test('内联图片：升级前无标记草稿不可通过预览/编辑/提交提权', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const raw = `# 旧稿\n\n![图](${png})\n`;
  const id = 'legacy-draft-no-meta';
  const t = new Date().toISOString();
  db.run(`INSERT INTO drafts(id, source_name, raw, meta, target_report_id, origin, created_at, updated_at, created_by)
    VALUES(:id, '旧稿-v1.0.md', :raw, :meta, NULL, 'web', :t, :t, 'legacy')`, {
    id, raw, t, meta: JSON.stringify({ title: '旧稿', category: 'external', tags: '', slug: 'legacy-no-meta', visibility: 'public', summary: '' }),
  });
  const preview = await adminGet(`/admin/drafts/${id}/preview`);
  assert.equal(preview.statusCode, 200);
  assert.ok(!/<img[^>]+data:image/i.test(preview.body), '无资格草稿预览剥离内联图');
  // 原样保存含图正文被拒绝，原草稿不变
  const save = await app.inject({
    method: 'POST', url: `/admin/drafts/${id}/content`, cookies: { rs_sess: adminCookie },
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ _csrf: csrf, raw }).toString(),
  });
  assert.equal(save.statusCode, 303);
  assert.equal(db.get('SELECT raw FROM drafts WHERE id = :id', { id }).raw, raw);
  // 提交同样被拒绝且不生成版本
  const before = db.get('SELECT COUNT(*) AS n FROM versions').n;
  const commit = await adminPost(`/admin/drafts/${id}/commit`, {
    title: '旧稿', target: 'new', category: 'external', tags: '', slug: 'legacy-no-meta', visibility: 'public', summary: '',
  });
  assert.equal(commit.statusCode, 303);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM versions').n, before);
  // 移除图片后可保存并提交，新版本资格仍为 0
  const clean = '# 旧稿\n\n无图正文\n';
  await app.inject({
    method: 'POST', url: `/admin/drafts/${id}/content`, cookies: { rs_sess: adminCookie },
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ _csrf: csrf, raw: clean }).toString(),
  });
  await adminPost(`/admin/drafts/${id}/commit`, {
    title: '旧稿', target: 'new', category: 'external', tags: '', slug: 'legacy-no-meta', visibility: 'public', summary: '',
  });
  const v = db.get("SELECT allow_data_images FROM versions WHERE report_id = (SELECT id FROM reports WHERE slug = 'legacy-no-meta') ORDER BY seq DESC LIMIT 1");
  assert.equal(v.allow_data_images, 0);
});

test('内联图片：资格 0 的存量版本重渲染禁图，恢复时剥离遗留图片并提示', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const seed = app.store.createDraft({ sourceName: 'legacy-restore-v1.0.md', raw: '# 旧报告\n\n旧正文\n', origin: 'web', actor: 'test' });
  const first = app.store.commitDraft(seed.id, { meta: { target: 'new', title: '旧报告', category: 'external', slug: 'legacy-restore', visibility: 'public' } }, 'test');
  const oldVersionId = first.version.id;
  const seed2 = app.store.createDraft({ sourceName: 'legacy-restore-v1.1.md', raw: '# 旧报告\n\n新正文\n', origin: 'web', actor: 'test' });
  app.store.commitDraft(seed2.id, { meta: { target: String(first.report.id), title: '旧报告', category: 'external' } }, 'test');
  // 模拟升级前经 CLI 写入的含图版本：资格 0，缓存待重建。
  const legacy = `# 旧报告\n\n旧正文\n\n![旧图](${png})\n`;
  db.run('UPDATE versions SET content = :content, allow_data_images = 0, render_rev = 0 WHERE id = :id', { content: legacy, id: oldVersionId });
  app.store.rerenderStale();
  const oldRow = db.get('SELECT html FROM versions WHERE id = :id', { id: oldVersionId });
  assert.ok(!/<img[^>]+data:image/i.test(oldRow.html), '资格 0 的存量版本重渲染后仍禁图');
  const beforeVersions = db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: first.report.id }).n;
  const restored = await adminPost(`/admin/versions/${oldVersionId}/restore`, {});
  assert.equal(restored.statusCode, 303);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: first.report.id }).n, beforeVersions + 1);
  const nv = db.get('SELECT content, allow_data_images, note FROM versions WHERE report_id = :id ORDER BY seq DESC LIMIT 1', { id: first.report.id });
  assert.equal(nv.allow_data_images, 0);
  assert.ok(!nv.content.includes(';base64,'), '新版本已剥离遗留图片');
  assert.match(nv.note, /已剥离/);
  assert.equal(db.get('SELECT content FROM versions WHERE id = :id', { id: oldVersionId }).content, legacy, '源版本字节保持不变');
});

test('备份与安全响应头', async () => {
  assert.equal((await adminPost('/admin/settings/backup', {})).statusCode, 303);
  const settings = await adminGet('/admin/settings');
  assert.match(settings.body, /site-\d{8}-\d{6}\.db/);
  const home = await app.inject('/');
  assert.match(home.headers['content-security-policy'], /script-src 'self'/);
  assert.equal(home.headers['x-frame-options'], 'DENY');
  assert.equal((await app.inject('/admin/backups/..%2Fsite.db')).statusCode, 302, '未登录重定向');
  assert.equal((await adminGet('/admin/backups/..%2Fetc%2Fpasswd')).statusCode, 404);
});

test('本地配置的关键词规则与 IPv4 升级只执行一次，且保留管理员修改', async () => {
  const kw = db.all("SELECT pattern, action, replacement FROM rules WHERE kind = 'keyword' AND note = '本地配置' ORDER BY id");
  assert.deepEqual(kw.map((k) => k.pattern), ['示例银行', '示例行', 'EXBANK']);
  assert.ok(kw.every((k) => k.action === 'mask'));
  assert.deepEqual(kw.map((k) => k.replacement), ['某银行', '某银行', 'BANK']);
  assert.equal(db.get("SELECT action FROM rules WHERE builtin_key = 'ipv4'").action, 'mask');
  const res = (await api('POST', '/api/v1/scan', { content: '示例银行（EXBANK）与示例行，服务器 10.1.2.3' })).json();
  assert.equal(res.summary.total, 4);
  // 管理员删除一条、把 IPv4 改回仅提示后，再次按同一本地配置启动不会被还原
  const ex = db.get("SELECT id FROM rules WHERE pattern = 'EXBANK'");
  await adminPost(`/admin/rules/${ex.id}/delete`, {});
  const ip = db.get("SELECT id FROM rules WHERE builtin_key = 'ipv4'");
  await adminPost(`/admin/rules/${ip.id}`, { action: 'warn', enabled: '1' });
  const { createStore } = await import('../src/services/store.js');
  const { readFileSync } = await import('node:fs');
  createStore(db, { localConfig: JSON.parse(readFileSync(join(tmp, 'site.local.json'), 'utf8')) });
  assert.equal(db.get("SELECT COUNT(*) AS n FROM rules WHERE pattern = 'EXBANK'").n, 0);
  assert.equal(db.get("SELECT action FROM rules WHERE builtin_key = 'ipv4'").action, 'warn');
  // 本地配置中的标签词表参与标签建议
  const r = (await api('POST', '/api/v1/publish', { filename: '示例平台说明-v1.0.md', content: '# 示例平台说明\n\n' + '这是一段关于内部系统的正文内容，用来测试本地标签词表。'.repeat(3) })).json();
  assert.match(db.get('SELECT tags FROM reports WHERE slug = :s', { s: r.slug }).tags, /示例平台/);
});

test('分类名称与标签补充', async () => {
  const home = await app.inject('/');
  assert.ok(home.body.includes('技术研究') && !home.body.includes('其他报告'));
  assert.ok((await app.inject('/?cat=research')).statusCode === 200);
  // 上传时未带标签则按内容建议
  const r = (await api('POST', '/api/v1/publish', { filename: 'GitOps 演进-v1.0.md', content: '# GitOps 演进\n\n' + '这是一段关于 GitOps 与 Argo CD 的正文内容。'.repeat(3) })).json();
  assert.equal(r.status, 'created');
  assert.match(db.get('SELECT tags FROM reports WHERE slug = :s', { s: r.slug }).tags, /GitOps/);
  const about = await app.inject('/about');
  assert.equal(about.statusCode, 200);
  assert.ok(about.body.includes('质疑席') && about.body.includes('至少两席赞成'));
});

test('报告类型：默认三类，可增删改，系统类型与有报告的类型不可删除', async () => {
  const cats = db.all('SELECT key, name, system FROM categories ORDER BY sort');
  assert.deepEqual(cats.map((c) => c.name), ['讨论组共识', '技术研究', '报告解读']);
  const home = await app.inject('/');
  assert.ok(home.body.includes('报告解读'));
  const empty = await app.inject('/?cat=interpretation');
  assert.equal(empty.statusCode, 200);
  assert.ok(empty.body.includes('“报告解读”下暂无文章'));
  // 新增、修改、非法标识
  assert.equal((await adminPost('/admin/categories', { key: 'review', name: '复盘总结', description: '事后复盘', style: 'default', sort: '40' })).statusCode, 303);
  assert.equal(db.get("SELECT name FROM categories WHERE key = 'review'").name, '复盘总结');
  await adminPost('/admin/categories/review', { name: '复盘', description: '改', style: 'default', sort: '5' });
  assert.equal(db.get("SELECT name, sort FROM categories WHERE key = 'review'").sort, 5);
  await adminPost('/admin/categories', { key: 'Bad Key', name: 'x' });
  assert.equal(db.get("SELECT COUNT(*) AS n FROM categories WHERE name = 'x'").n, 0);
  // 系统类型、有报告的类型不能删
  await adminPost('/admin/categories/external/delete', {});
  assert.ok(db.get("SELECT key FROM categories WHERE key = 'external'"));
  const r = (await api('POST', '/api/v1/publish', { filename: '复盘-v1.0.md', content: '# 复盘\n\n一段足够长的正文内容，用来测试报告类型删除保护是否生效。', category: 'review' })).json();
  await adminPost('/admin/categories/review/delete', {});
  assert.ok(db.get("SELECT key FROM categories WHERE key = 'review'"), '有报告时不可删除');
  // 改到其他类型后可以删除
  const rid = db.get('SELECT id FROM reports WHERE slug = :s', { s: r.slug }).id;
  await adminPost(`/admin/reports/${rid}`, { title: '复盘', slug: r.slug, category: 'interpretation', tags: '', summary: 's' });
  await adminPost('/admin/categories/review/delete', {});
  assert.equal(db.get("SELECT COUNT(*) AS n FROM categories WHERE key = 'review'").n, 0);
  assert.ok((await app.inject('/?cat=interpretation')).body.includes('复盘'));
});

test('关联分组：首页合并展示，报告页组内导航与上下篇，分组页', async () => {
  const pub = async (name, body) => (await api('POST', '/api/v1/publish', { filename: name, content: `# ${name.replace(/-v.*$/, '')}\n\n${body}`.padEnd(120, '。') })).json();
  const a = await pub('主题A-1_总览-v1.0.md', '总览部分正文，用于测试关联分组展示效果。');
  const b = await pub('主题A-2_细节-v1.0.md', '细节部分正文，用于测试关联分组展示效果。');
  const c = (await api('POST', '/api/v1/publish', { filename: '主题A-3_附录-v1.0.md', content: '# 主题A-3_附录\n\n附录部分正文，用于测试发布时直接指定分组。'.padEnd(120, '。'), group: '主题 A 系列', groupOrder: 3 })).json();
  const g = db.get("SELECT id, slug FROM report_groups WHERE title = '主题 A 系列'");
  assert.ok(g, '发布时指定的分组会自动创建');
  const idOf = (x) => db.get('SELECT id FROM reports WHERE slug = :s', { s: x.slug }).id;
  await adminPost(`/admin/groups/${g.id}/add`, { report_id: String(idOf(b)) });
  await adminPost(`/admin/groups/${g.id}/add`, { report_id: String(idOf(a)) });
  await adminPost(`/admin/groups/${g.id}/order`, { [`o:${idOf(a)}`]: '1', [`o:${idOf(b)}`]: '2', [`o:${idOf(c)}`]: '3' });
  const members = db.all('SELECT slug FROM reports WHERE group_id = :g ORDER BY group_order', { g: g.id }).map((r) => r.slug);
  assert.deepEqual(members, [a.slug, b.slug, c.slug]);

  // 分组呈现：主报告（默认组内第一篇）与其他报告同样呈现，同组其他报告依附其下
  const home = await app.inject('/');
  const entryOf = (body, slug) => {
    const i = body.indexOf(`<a class="row" href="/r/${encodeURIComponent(slug)}"`);
    return i < 0 ? '' : body.slice(body.lastIndexOf('<li class="entry', i), body.indexOf('</li>', body.indexOf('att-list', i) > 0 ? body.indexOf('</ol>', i) : i));
  };
  assert.ok(home.body.includes(`<a class="row" href="/r/${encodeURIComponent(a.slug)}"`), '主报告以普通报告行呈现');
  assert.ok(!home.body.includes(`<a class="row" href="/r/${encodeURIComponent(b.slug)}"`), '非主报告不单独成行');
  const main = entryOf(home.body, a.slug);
  assert.ok(main.includes('has-attached') && main.includes('同组还有 2 篇'));
  assert.ok(main.indexOf('细节') < main.indexOf('附录'), '依附列表按组内顺序');

  // 指定主报告后，由它代表整组
  await adminPost(`/admin/groups/${g.id}/order`, { [`o:${idOf(a)}`]: '1', [`o:${idOf(b)}`]: '2', [`o:${idOf(c)}`]: '3', primary: String(idOf(b)) });
  assert.equal(db.get('SELECT primary_report_id AS p FROM report_groups WHERE id = :id', { id: g.id }).p, idOf(b));
  const home2 = await app.inject('/');
  assert.ok(home2.body.includes(`<a class="row" href="/r/${encodeURIComponent(b.slug)}"`));
  assert.ok(!home2.body.includes(`<a class="row" href="/r/${encodeURIComponent(a.slug)}"`));

  // 平铺呈现：逐篇列出并标注所属分组，选择会被记住
  const flat = await app.inject('/?view=flat');
  for (const x of [a, b, c]) assert.ok(flat.body.includes(`<a class="row" href="/r/${encodeURIComponent(x.slug)}"`));
  assert.ok(flat.body.includes('关联分组：主题 A 系列') && !flat.body.includes('has-attached'));
  const viewCookie = flat.cookies.find((ck) => ck.name === 'rs_view');
  assert.equal(viewCookie.value, 'flat');
  const remembered = await app.inject({ url: '/', cookies: { rs_view: 'flat' } });
  assert.ok(!remembered.body.includes('has-attached'));
  assert.ok((await app.inject('/?view=group')).body.includes('has-attached'));

  // 主报告移出分组后自动恢复默认
  await adminPost(`/admin/groups/${g.id}/remove/${idOf(b)}`, {});
  assert.equal(db.get('SELECT primary_report_id AS p FROM report_groups WHERE id = :id', { id: g.id }).p, null);
  await adminPost(`/admin/groups/${g.id}/add`, { report_id: String(idOf(b)) });
  await adminPost(`/admin/groups/${g.id}/order`, { [`o:${idOf(a)}`]: '1', [`o:${idOf(b)}`]: '2', [`o:${idOf(c)}`]: '3' });

  const page = await app.inject(`/r/${encodeURIComponent(b.slug)}`);
  assert.ok(page.body.includes('class="group-nav"') && page.body.includes('第 2 篇，共 3 篇'));
  assert.ok(page.body.includes('上一篇') && page.body.includes('下一篇'));
  const gp = await app.inject(`/g/${encodeURIComponent(g.slug)}`);
  assert.equal(gp.statusCode, 200);
  assert.ok(gp.body.includes('共 3 篇'));

  // 下架一篇后，读者看到的组内导航只剩两篇
  await adminPost(`/admin/reports/${idOf(c)}/status`, { status: 'unpublished' });
  const page2 = await app.inject(`/r/${encodeURIComponent(b.slug)}`);
  assert.ok(page2.body.includes('共 2 篇') && !page2.body.includes('主题A-3_附录</span>'));
  // 删除分组后恢复独立展示
  await adminPost(`/admin/groups/${g.id}/delete`, {});
  assert.equal(db.get('SELECT COUNT(*) AS n FROM reports WHERE group_id IS NOT NULL').n, 0);
  assert.ok(!(await app.inject('/')).body.includes('has-attached'));
});

test('备份保留策略：数量、天数、总量', async () => {
  const { mkdirSync, writeFileSync, utimesSync, readdirSync } = await import('node:fs');
  const dir = join(tmp, 'policy');
  mkdirSync(dir, { recursive: true });
  const { createStore } = await import('../src/services/store.js');
  const s = createStore(db);
  const make = (i, daysAgo, kb) => {
    const f = join(dir, `site-2026090${i}-120000.db`);
    writeFileSync(f, Buffer.alloc(kb * 1024));
    const t = (Date.now() - daysAgo * 86400000) / 1000;
    utimesSync(f, t, t);
  };
  const list = () => readdirSync(dir).sort();
  // 数量
  for (let i = 1; i <= 6; i++) make(i, 7 - i, 400);
  s.pruneBackups(dir, { keepCount: 3, keepDays: 0, maxMB: 0 });
  assert.deepEqual(list(), ['site-20260904-120000.db', 'site-20260905-120000.db', 'site-20260906-120000.db']);
  // 天数：各文件 6.5…1.5 天前，保留 3 天内的（避开边界，文件时间只精确到秒）
  for (let i = 1; i <= 6; i++) make(i, 7.5 - i, 400);
  s.pruneBackups(dir, { keepCount: 0, keepDays: 3, maxMB: 0 });
  assert.deepEqual(list(), ['site-20260905-120000.db', 'site-20260906-120000.db']);
  // 总量：6 × 400KB，上限 1MB 只能留 2 份
  for (let i = 1; i <= 6; i++) make(i, 7 - i, 400);
  s.pruneBackups(dir, { keepCount: 0, keepDays: 0, maxMB: 1 });
  assert.deepEqual(list(), ['site-20260905-120000.db', 'site-20260906-120000.db']);
  // 全部超标时也保留最新一份
  s.pruneBackups(dir, { keepCount: 1, keepDays: 0, maxMB: 0 });
  assert.deepEqual(list(), ['site-20260906-120000.db']);
  // 后台保存策略
  assert.equal((await adminPost('/admin/settings/backup-policy', { enabled: '1', intervalHours: '12', keepCount: '5', keepDays: '10', maxMB: '200' })).statusCode, 303);
  assert.deepEqual(JSON.parse(db.getMeta('backup_policy')), { enabled: 1, intervalHours: 12, keepCount: 5, keepDays: 10, maxMB: 200 });
  const settings = await adminGet('/admin/settings');
  assert.ok(settings.body.includes('每 12 小时') && settings.body.includes('磁盘可用'));
});

test('关于页展示 claude-octopus 仓库与当前固定版本', async () => {
  const about = await app.inject('/about');
  assert.equal(about.statusCode, 200);
  assert.ok(about.body.includes('href="https://github.com/nyldn/claude-octopus"'));
  assert.ok(about.body.includes(GROUP.engine.version), '关于页须渲染当前固定引擎版本');
  assert.ok(about.body.includes(GROUP.source), '关于页须渲染当前讨论组来源声明');
});

test('报告页摘要：与正文重复时不显示，手工改写后显示', async () => {
  const r = (await api('POST', '/api/v1/publish', { filename: '摘要去重-v1.0.md', content: '# 摘要去重\n\n| 版本 | v1.0 |\n|---|---|\n\n## 概述\n\n**这是一段自动提取的摘要**，内容足够长，会同时出现在正文中。\n' })).json();
  const url = `/r/${encodeURIComponent(r.slug)}`;
  assert.ok(!(await app.inject(url)).body.includes('class="doc-summary"'), '自动提取的摘要不重复显示');
  const id = db.get('SELECT id FROM reports WHERE slug = :s', { s: r.slug }).id;
  await adminPost(`/admin/reports/${id}`, { title: '摘要去重', slug: r.slug, category: 'external', tags: '', summary: '管理员手工写的导语，正文中没有这句话' });
  const page = await app.inject(url);
  assert.ok(page.body.includes('class="doc-summary">管理员手工写的导语'), '手工改写的摘要显示在标题下');
});

test('报告类型图标：默认值、后台更换、非法值回退，列表中按分类显示', async () => {
  const icons = Object.fromEntries(db.all('SELECT key, icon FROM categories').map((c) => [c.key, c.icon]));
  assert.equal(icons.discussion, 'consensus');
  assert.equal(icons.external, 'research');
  assert.equal(icons.interpretation, 'interpret');
  // 列表：每篇报告都有标题悬挂图标与信息行图标
  const home = await app.inject('/?view=flat');
  const rows = (home.body.match(/<li class="entry/g) || []).length;
  assert.ok(rows > 0);
  assert.equal((home.body.match(/class="hang-ico"/g) || []).length, rows, '每篇报告都有悬挂图标');
  assert.ok(home.body.includes('class="ci-claude"'), '讨论组共识使用三角测定图标');
  // 更换图标
  await adminPost('/admin/categories/external', { name: '技术研究', description: 'd', style: 'default', sort: '20', icon: 'chart' });
  assert.equal(db.get("SELECT icon FROM categories WHERE key = 'external'").icon, 'chart');
  // 非法值保留原图标；新建类型未选图标时用默认文档图标
  await adminPost('/admin/categories/external', { name: '技术研究', description: 'd', style: 'default', sort: '20', icon: '<script>' });
  assert.equal(db.get("SELECT icon FROM categories WHERE key = 'external'").icon, 'chart');
  await adminPost('/admin/categories', { key: 'memo', name: '备忘', description: '', style: 'default', sort: '50' });
  assert.equal(db.get("SELECT icon FROM categories WHERE key = 'memo'").icon, 'document');
  await adminPost('/admin/categories/memo/delete', {});
  await adminPost('/admin/categories/external', { name: '技术研究', description: 'd', style: 'default', sort: '20', icon: 'research' });
});

test('报告页摘要：出现在长表格之后时仍作为导读显示；讨论组分类标记跟随分类图标', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => `| 字段${i} | 这是版本信息表中的一行较长说明文字，用来占据正文开头的篇幅 |`).join('\n');
  const content = `# 长表格开头\n\n| 项目 | 内容 |\n|---|---|\n${rows}\n\n## 概述\n\n这是位于长表格之后的第一段正文，会被自动提取为摘要。\n`;
  const r = (await api('POST', '/api/v1/publish', { filename: '长表格开头-v1.0.md', content, category: 'discussion' })).json();
  const page = await app.inject(`/r/${encodeURIComponent(r.slug)}`);
  assert.ok(page.body.includes('class="doc-summary">这是位于长表格之后的第一段正文'), '摘要不在正文开头时显示导读');
  // 讨论组分类标记读取分类图标：换成灯泡图标后报告页随之变化
  const bulb = 'M9 18h6M10 21h4';
  assert.ok(!page.body.includes(bulb));
  await adminPost('/admin/categories/discussion', { name: '讨论组共识', description: 'd', style: 'consensus', sort: '10', icon: 'lightbulb' });
  const page2 = await app.inject(`/r/${encodeURIComponent(r.slug)}`);
  const badge = page2.body.slice(page2.body.indexOf('class="badge-consensus"'), page2.body.indexOf('</a>', page2.body.indexOf('class="badge-consensus"')));
  assert.ok(badge.includes(bulb), '报告页分类标记使用分类图标');
  await adminPost('/admin/categories/discussion', { name: '讨论组共识', description: 'd', style: 'consensus', sort: '10', icon: 'consensus' });
});

test('首页与后台列表接受小数、无穷大及超大页码，不返回数据库错误', async () => {
  for (const page of ['1.5', 'Infinity', '1e309', '-2', '999999999999999999999']) {
    for (const view of ['group', 'flat']) {
      const res = await app.inject(`/?view=${view}&page=${page}`);
      assert.equal(res.statusCode, 200, `首页 ${view} / ${page}`);
      assert.ok(res.body.includes('class="entry'), '无效或越界页码回退后仍显示报告');
    }
    const admin = await adminGet(`/admin?page=${page}`);
    assert.equal(admin.statusCode, 200, `后台 / ${page}`);
  }
});

test('后台分组编辑页可选择 2000 篇之外的报告，且排除本组成员', async () => {
  const { createStore } = await import('../src/services/store.js');
  const store = createStore(db);
  const gid = store.saveGroup({ title: '候选数量回归测试' }, 'test');
  const ids = [];
  try {
    db.tx(() => {
      for (let i = 1; i <= 2005; i++) {
        const created = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
        ids.push(Number(db.run(`INSERT INTO reports(slug, source_key, title, created_at, updated_at)
          VALUES(:slug, 'candidate-regression', :title, :created, :created)`,
        { slug: `candidate-${i}`, title: `候选报告 ${i}`, created }).lastInsertRowid));
      }
    });
    store.setReportGroup(ids.at(-1), gid, 1, 'test');
    const page = await adminGet(`/admin/groups/${gid}`);
    assert.equal(page.statusCode, 200);
    const select = page.body.match(/<select name="report_id"[\s\S]*?<\/select>/)[0];
    for (let i = 0; i < ids.length - 1; i++) {
      assert.ok(select.includes(`<option value="${ids[i]}">候选报告 ${i + 1}</option>`), `候选报告 ${i + 1} 应可选`);
    }
    assert.ok(!select.includes(`<option value="${ids.at(-1)}">`), '本组成员不重复列入候选');
  } finally {
    db.run("DELETE FROM reports WHERE source_key = 'candidate-regression'");
    store.deleteGroup(gid, 'test');
  }
});

test('报告前台默认隐藏版本与更新历史章节，原文下载与管理员提示保留', async () => {
  const content = '# 历史隐藏示例\n\n| 项目 | 内容 |\n|---|---|\n| 版本 | v2.0 |\n| 更新日期 | 2026-10-10 |\n\n## 更新历史\n\n| 版本 | 日期 | 说明 |\n|---|---|---|\n| v1.0 | 2026-09-01 | 文首历史条目 |\n\n## 1. 结论\n\n这是历史隐藏示例的正文结论，用于验证前台阅读视图。\n\n## 附录 B：更新历史\n\n- 文末历史条目\n';
  const res = (await api('POST', '/api/v1/publish', { filename: '历史隐藏示例-v2.0.md', content, category: 'external' })).json();
  assert.equal(res.published, true);
  const slug = encodeURIComponent('历史隐藏示例');
  const page = (await app.inject(`/r/${slug}`)).body;
  assert.ok(page.includes('这是历史隐藏示例的正文结论'));
  for (const t of ['文首历史条目', '文末历史条目', 'href="#更新历史"', '附录 B：更新历史', '读者视图已隐藏']) assert.ok(!page.includes(t), t);
  assert.ok(page.includes('<dd class="ver">v2.0</dd>'), '站点仍显示文档版本');
  const raw = (await app.inject(`/r/${slug}/raw.md`)).body;
  assert.ok(raw.includes('文首历史条目') && raw.includes('文末历史条目'), '下载的原文完整保留');
  const admin = (await adminGet(`/r/${slug}`)).body;
  assert.match(admin, /读者视图已隐藏版本与更新历史章节：“更新历史”、“附录 B：更新历史”/);
  assert.ok(!admin.includes('文首历史条目'), '管理员看到的正文与读者一致');
});

test('后台维护更新历史识别词表与单篇设置，保存后立即重新生成前台页面', async () => {
  const content = '# 词表示例\n\n这是词表示例的正文，用于验证后台规则保存后的重新生成。\n\n## 附录 A：勘误记录\n\n- 勘误条目\n\n## 附录 B：更新历史\n\n- 历史条目\n';
  assert.equal((await api('POST', '/api/v1/publish', { filename: '词表示例-v1.0.md', content, category: 'external' })).json().published, true);
  const slug = encodeURIComponent('词表示例');
  const id = db.get("SELECT id FROM reports WHERE slug = '词表示例'").id;
  const page = async () => (await app.inject(`/r/${slug}`)).body;
  assert.ok((await page()).includes('勘误条目') && !(await page()).includes('历史条目'));
  assert.deepEqual(JSON.parse(db.get('SELECT v.hidden_sections AS h FROM versions v JOIN reports r ON r.current_version_id = v.id WHERE r.id = :id', { id }).h), ['附录 B：更新历史']);

  // 未登录与缺少 CSRF 均不能修改
  assert.equal((await app.inject({ method: 'GET', url: '/admin/history' })).statusCode, 302);
  assert.notEqual((await app.inject({ method: 'POST', url: '/admin/history', cookies: { rs_sess: adminCookie }, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'hide=勘误记录' })).statusCode, 303);
  assert.equal(JSON.parse(db.getMeta('history_rules') || '{"hide":[]}').hide.length, 0);

  // 全局补充词与例外词
  const saved = await adminPost('/admin/history', { hide: '勘误记录', keep: '' });
  assert.equal(saved.statusCode, 303);
  assert.ok(!(await page()).includes('勘误条目'), '补充词保存后立即生效');
  const overview = (await adminGet('/admin/history')).body;
  assert.match(overview, /<a href="\/admin\/reports\/\d+">词表示例<\/a>/);
  assert.match(overview, /“附录 A：勘误记录”、“附录 B：更新历史”/);
  assert.match(overview, /<textarea id="hist-hide" name="hide" rows="6" placeholder="例如：勘误记录">勘误记录<\/textarea>/);
  assert.equal((await adminPost('/admin/history', { hide: '勘误记录', keep: '更新历史' })).statusCode, 303);
  assert.ok((await page()).includes('历史条目'), '例外词优先于内置词');
  // 输入不合法时不保存
  await adminPost('/admin/history', { hide: '一', keep: '' });
  assert.deepEqual(JSON.parse(db.getMeta('history_rules')), { hide: ['勘误记录'], keep: ['更新历史'] });
  assert.equal((await adminPost('/admin/history', { hide: '', keep: '' })).statusCode, 303);

  // 识别测试不保存
  const tested = (await adminPost('/admin/history/test', { text: '# 测\n\n正文内容。\n\n## 更新历史\n\n- 条目\n' })).body;
  assert.match(tested, /文末<span class="sub">第 5–7 行<\/span><\/td><td>更新历史<\/td>/);

  // 单篇：补充隐藏与整篇保留
  assert.equal((await adminPost(`/admin/reports/${id}/history`, { mode: 'auto', hide: '勘误记录' })).statusCode, 303);
  assert.ok(!(await page()).includes('勘误条目') && !(await page()).includes('历史条目'));
  const adminPage = (await adminGet(`/admin/reports/${id}`)).body;
  assert.match(adminPage, /当前版本前台已隐藏：“附录 A：勘误记录”、“附录 B：更新历史”/);
  assert.match((await adminGet(`/r/${slug}`)).body, /读者视图已隐藏版本与更新历史章节：“附录 A：勘误记录”、“附录 B：更新历史”/);
  assert.equal((await adminPost(`/admin/reports/${id}/history`, { mode: 'keep', hide: '' })).statusCode, 303);
  assert.ok((await page()).includes('勘误条目') && (await page()).includes('历史条目'), '整篇保留');
  assert.ok(!(await adminGet(`/r/${slug}`)).body.includes('读者视图已隐藏'));
  await adminPost(`/admin/reports/${id}/history`, { mode: 'invalid', hide: '' });
  assert.equal(db.get('SELECT history_mode FROM reports WHERE id = :id', { id }).history_mode, 'keep', '无效方式不保存');
  // 新版本沿用单篇设置
  assert.equal((await api('POST', '/api/v1/publish', { filename: '词表示例-v1.1.md', content: content + '\n补充。\n' })).json().status, 'updated');
  assert.ok((await page()).includes('历史条目'));
  assert.ok(db.get("SELECT COUNT(*) AS n FROM audit WHERE action IN ('history.rules', 'report.history')").n >= 4, '变更留痕');
});

test('上传新版本时按目标报告的单篇设置提取版本号、日期与摘要', async () => {
  const v1 = '# 规则示例\n\n| 项目 | 内容 |\n|---|---|\n| 版本 | v1.5 |\n| 更新日期 | 2026-09-01 |\n\n这是规则示例的正文摘要，用于验证上传时的元数据提取。\n';
  assert.equal((await api('POST', '/api/v1/publish', { filename: '规则示例-v1.5.md', content: v1, category: 'external' })).json().published, true);
  const id = db.get("SELECT id FROM reports WHERE slug = '规则示例'").id;
  assert.equal((await adminPost(`/admin/reports/${id}/history`, { mode: 'auto', hide: '内部修订明细' })).statusCode, 303);
  const v2 = '# 规则示例\n\n## 内部修订明细\n\n版本 v1.0，日期：2026-01-01，旧修订说明：首版整理若干条目并调整结构。\n\n## 1. 概述\n\n这是规则示例第二版的正文摘要，用于验证上传时的元数据提取。\n';
  const res = (await api('POST', '/api/v1/publish', { filename: '规则示例-v2.0.md', content: v2 })).json();
  assert.equal(res.status, 'updated');
  const cur = db.get('SELECT v.label, v.doc_date FROM versions v JOIN reports r ON r.current_version_id = v.id WHERE r.id = :id', { id });
  assert.equal(cur.label, 'v2.0', '不取被本篇隐藏章节中的旧版本号');
  assert.notEqual(cur.doc_date, '2026-01-01', '不取被本篇隐藏章节中的旧日期');
  assert.match(db.get('SELECT summary FROM reports WHERE id = :id', { id }).summary, /^这是规则示例第二版的正文摘要/);
  assert.ok(!(await app.inject(`/r/${encodeURIComponent('规则示例')}`)).body.includes('旧修订说明'));
});

test('上传时被隐藏章节专属脚注中的版本与日期不进入版本记录', async () => {
  const raw = '# 脚注报告\n\n这是当前技术方案的完整正文，包含最新结论与实施建议。\n\n## 更新历史\n\n旧版说明[^old]。\n\n[^old]: 版本 v1.0，日期：2026-01-01，旧版修订详情，仅属更新历史。\n';
  assert.equal((await api('POST', '/api/v1/publish', { filename: '脚注报告-v2.0.md', content: raw, category: 'external' })).json().published, true);
  const v = db.get("SELECT v.label, v.doc_date FROM versions v JOIN reports r ON r.current_version_id = v.id WHERE r.slug = '脚注报告'");
  assert.equal(v.label, 'v2.0');
  assert.equal(v.doc_date, null);
  assert.ok(!(await app.inject(`/r/${encodeURIComponent('脚注报告')}`)).body.includes('旧版修订详情'));
});

test('文首概述 + h1 历史 + h2 正文：入库的版本号与日期取自正文', async () => {
  const raw = '# 混合层级报告\n\n这是文首概述，介绍当前方案的范围与用途，属于正文。\n\n# 更新历史\n\n- 版本 v1.0，日期：2026-01-01，首版。\n\n## 1. 当前方案\n\n版本：v2.0\n更新日期：2026-10-17\n\n这是当前方案的最终正文，包含最新结论与实施建议。\n';
  assert.equal((await api('POST', '/api/v1/publish', { filename: '混合层级报告.md', content: raw, category: 'external' })).json().published, true);
  const v = db.get("SELECT v.label, v.doc_date, v.hidden_sections FROM versions v JOIN reports r ON r.current_version_id = v.id WHERE r.slug = '混合层级报告'");
  assert.deepEqual([v.label, v.doc_date, JSON.parse(v.hidden_sections)], ['v2.0', '2026-10-17', ['更新历史']]);
  const page = (await app.inject(`/r/${encodeURIComponent('混合层级报告')}`)).body;
  assert.ok(page.includes('这是当前方案的最终正文') && !page.includes('首版。'));
});

test('启动维护只为缺日期的版本补文档日期，已有日期不变', async () => {
  const content = '# 补日期示例\n\n> **版本：** v1.9  \n> **更新日期：** 2026 年 10 月 29 日  \n\n这是一段足够长的正文摘要，用来验证文档日期补齐。\n';
  const r = (await api('POST', '/api/v1/publish', { filename: '补日期示例-v1.9.md', content })).json();
  const row = () => db.get('SELECT doc_date FROM versions WHERE report_id = (SELECT id FROM reports WHERE slug = :s)', { s: r.slug });
  assert.equal(row().doc_date, '2026-10-29', '新发布的版本直接识别带空格的中文日期');
  // 模拟放宽解析规则前入库的版本：日期为空
  db.run('UPDATE versions SET doc_date = NULL WHERE report_id = (SELECT id FROM reports WHERE slug = :s)', { s: r.slug });
  const others = db.all('SELECT id, doc_date FROM versions WHERE doc_date IS NOT NULL');
  assert.ok(app.store.fillMissingDocDates() >= 1);
  assert.equal(row().doc_date, '2026-10-29');
  for (const o of others) assert.equal(db.get('SELECT doc_date FROM versions WHERE id = :id', { id: o.id }).doc_date, o.doc_date);
  assert.equal(app.store.fillMissingDocDates(), 0, '再次运行没有可补的版本');
});

test('后台报告导航合并与列表分页切换（保留筛选、搜索词与每页条数）', async () => {
  // 批量创建超过默认每页 20 篇的报告，使用唯一关键词避免混淆
  for (let i = 1; i <= 25; i += 1) {
    const n = String(i).padStart(2, '0');
    const content = `# 分页验证报告 ${n}\n\n这是分页验证报告 ${n} 的正文摘要，用于检查后台列表分页与检索保留。\n`;
    const r = await api('POST', '/api/v1/publish', { filename: `分页验证-${n}.md`, content, category: 'external' });
    assert.equal(r.statusCode, 200);
  }
  // 同时制造 1 篇待审核稿件验证导航与二级标签角标（密码字段命中人工确认）
  const pendingRes = await api('POST', '/api/v1/publish', {
    filename: '分页待审示例.md',
    content: '# 分页待审示例\n\n```\npassword: SecretPass99!\n```\n',
  });
  assert.equal(pendingRes.statusCode, 202);
  const draftId = pendingRes.json().reviewUrl.split('/').pop();
  const draftTotal = db.get('SELECT COUNT(*) AS n FROM drafts').n;

  // 1. 默认分页：每页 20 篇
  const defPage = await adminGet('/admin');
  assert.equal(defPage.statusCode, 200);
  const countTableRows = (body) => (body.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0]?.match(/<tr>/g) || []).length;
  assert.equal(countTableRows(defPage.body), 20);
  assert.match(defPage.body, /aria-current="true" aria-label="每页 20 篇">20<\/a>/);
  assert.match(defPage.body, /第 1 \/ \d+ 页/);
  const topNav = defPage.body.match(/<nav class="admin-nav"[\s\S]*?<\/nav>/)?.[0] || '';
  const topLinks = [...topNav.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(topLinks, ['/admin', '/admin/topics', '/admin/briefings', '/admin/mcp', '/admin/rules', '/admin/audit', '/admin/settings']);
  for (const href of ['/admin/upload', '/admin/drafts', '/admin/groups', '/admin/categories', '/admin/rescan', '/admin/history', '/admin/tokens']) {
    assert.doesNotMatch(topNav, new RegExp(`href="${href}"`), `${href} 不应出现在顶级导航`);
  }
  assert.match(topNav, new RegExp(`href="/admin" aria-current="page">报告<span class="badge warn"[^>]*>${draftTotal}`));
  const mobileNav = defPage.body.match(/<details class="admin-menu">[\s\S]*?<\/details>/)?.[0] || '';
  assert.deepEqual([...mobileNav.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]), topLinks);
  const reportTabs = defPage.body.match(/<nav class="briefing-admin-tabs" aria-label="报告管理">[\s\S]*?<\/nav>/)?.[0] || '';
  assert.match(reportTabs, /href="\/admin\/groups"\s*>关联分组<\/a>/);
  assert.match(reportTabs, /href="\/admin\/categories"\s*>报告类型<\/a>/);
  assert.match(reportTabs, /href="\/admin\/rescan"\s*>全量脱敏复查<\/a>/);
  assert.match(reportTabs, /href="\/admin\/history"\s*>更新历史识别<\/a>/);
  assert.match(defPage.body, new RegExp(`href="/admin" aria-current="page">报告<span class="badge warn"[^>]*>${draftTotal}`));

  // 2. 切换为每页 10 篇 + 过滤与关键词 + 翻到第 2 页
  const qEnc = encodeURIComponent('分页验证报告');
  const p2 = await adminGet(`/admin?status=published&q=${qEnc}&pageSize=10&page=2`);
  assert.equal(p2.statusCode, 200);
  assert.equal(countTableRows(p2.body), 10);
  assert.match(p2.body, /第 2 \/ 3 页，共 25 篇/);
  assert.match(p2.body, /href="\/admin\?status=published&amp;q=%E5%88%86%E9%A1%B5%E9%AA%8C%E8%AF%81%E6%8A%A5%E5%91%8A&amp;pageSize=10">上一页<\/a>/);
  assert.match(p2.body, /href="\/admin\?status=published&amp;q=%E5%88%86%E9%A1%B5%E9%AA%8C%E8%AF%81%E6%8A%A5%E5%91%8A&amp;pageSize=10&amp;page=3">下一页<\/a>/);
  assert.match(p2.body, /<input type="hidden" name="pageSize" value="10">/);

  // 3. 切换为每页 50 篇时共 1 页，仍保留每页条数切换栏且高亮 50
  const p50 = await adminGet(`/admin?status=published&q=${qEnc}&pageSize=50`);
  assert.equal(p50.statusCode, 200);
  assert.equal(countTableRows(p50.body), 25);
  assert.match(p50.body, /第 1 \/ 1 页，共 25 篇/);
  assert.match(p50.body, /aria-current="true" aria-label="每页 50 篇">50<\/a>/);

  // 4. 非法、带后缀、小数或重复 pageSize 参数均回落到默认值 20
  for (const badUrl of ['/admin?pageSize=999', '/admin?pageSize=50abc', '/admin?pageSize=10.5', '/admin?pageSize=100&pageSize=20']) {
    const invalidSize = await adminGet(badUrl);
    assert.equal(invalidSize.statusCode, 200);
    assert.equal(countTableRows(invalidSize.body), 20, `${badUrl} 应回落至 20 条`);
    assert.match(invalidSize.body, /aria-current="true" aria-label="每页 20 篇">20<\/a>/);
  }

  // 5. 待审核列表、审核页、上传页与报告详情页共用“报告”一级导航与二级标签页
  const draftsRes = await adminGet('/admin/drafts');
  assert.equal(draftsRes.statusCode, 200);
  assert.match(draftsRes.body, /href="\/admin" aria-current="page">报告/);
  assert.match(draftsRes.body, /<a class="btn" href="\/admin\/drafts" aria-current="page">待审核/);

  const reviewRes = await adminGet(`/admin/drafts/${draftId}`);
  assert.equal(reviewRes.statusCode, 200);
  assert.match(reviewRes.body, /href="\/admin" aria-current="page">报告/);
  assert.match(reviewRes.body, /<a class="btn" href="\/admin\/drafts" aria-current="page">待审核/);

  const uploadRes = await adminGet('/admin/upload');
  assert.equal(uploadRes.statusCode, 200);
  assert.match(uploadRes.body, /href="\/admin" aria-current="page">报告/);
  assert.match(uploadRes.body, /<a class="btn" href="\/admin\/upload" aria-current="page">上传报告<\/a>/);

  const anyReport = db.get("SELECT id FROM reports WHERE slug = '分页验证-25'");
  const detailRes = await adminGet(`/admin/reports/${anyReport.id}`);
  assert.equal(detailRes.statusCode, 200);
  assert.match(detailRes.body, /href="\/admin" aria-current="page">报告/);
  const detailTabs = detailRes.body.match(/<nav class="briefing-admin-tabs" aria-label="报告管理">[\s\S]*?<\/nav>/)?.[0] || '';
  assert.match(detailTabs, /href="\/admin" aria-current="page">报告列表<\/a>/);
  assert.match(detailTabs, new RegExp(`href="/admin/drafts"\\s*>待审核<span class="badge warn">${draftTotal}`));

  // 6. 版本对比路由在有待审稿时仍向视图透传 draftCount：桌面、窄屏与二级标签三个角标一致
  const testReport = db.get("SELECT id FROM reports WHERE slug = '测试报告'");
  const diffWithDraft = await adminGet(`/admin/reports/${testReport.id}/diff?from=2&to=4`);
  assert.equal(diffWithDraft.statusCode, 200);
  assertReportNavShell(diffWithDraft.body, '有待审稿的版本对比页', { activeHref: '/admin', draftTotal });
});

// 独立内存实例：用于扫描/规则变化的复查回归，避免共享夹具与执行顺序影响
async function makeIsolatedAdmin() {
  const idb = openDb(':memory:');
  const iapp = buildApp({ config: { ...config }, db: idb });
  await iapp.ready();
  const res = await iapp.inject({
    method: 'POST', url: '/admin/login', payload: 'username=admin&password=pass-for-test',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(res.statusCode, 303);
  const cookie = res.cookies.find((c) => c.name === 'rs_sess').value;
  const page = await iapp.inject({ method: 'GET', url: '/admin', cookies: { rs_sess: cookie } });
  const token = page.body.match(/name="_csrf" value="([^"]+)"/)[1];
  const get = (url, extraCookies = {}) => iapp.inject({ method: 'GET', url, cookies: { rs_sess: cookie, ...extraCookies } });
  const post = (url, form = {}) => iapp.inject({
    method: 'POST', url, cookies: { rs_sess: cookie },
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ _csrf: token, ...form }).toString(),
  });
  const publish = (payload) => iapp.inject({
    method: 'POST', url: '/api/v1/publish', payload,
    headers: { authorization: 'Bearer env-token' },
  });
  return { app: iapp, db: idb, get, post, publish, close: async () => { await iapp.close(); idb.close(); } };
}

const flashText = (body) => body.match(/<div class="flash[^"]*" role="status">([\s\S]*?)<\/div>/)?.[1] || '';

test('报告相关子页面直接访问均高亮对应菜单，设置与发布令牌保持单一入口', async () => {
  // 关联分组：先创建再进入编辑页
  const createdGroup = await adminPost('/admin/groups', { title: '导航回归分组', slug: 'nav-regression-group', description: '' });
  assert.equal(createdGroup.statusCode, 303);
  const groupId = createdGroup.headers.location.split('/').pop();
  const draftTotal = db.get('SELECT COUNT(*) AS n FROM drafts').n;
  const assertReportNav = (body, label) => assertReportNavShell(body, label, { draftTotal });

  const pages = [
    ['/admin/groups', '/admin/groups'],
    [`/admin/groups/${groupId}`, '/admin/groups'],
    ['/admin/categories', '/admin/categories'],
    ['/admin/rescan', '/admin/rescan'],
    ['/admin/history', '/admin/history'],
  ];
  for (const [url, active] of pages) {
    const res = await adminGet(url);
    assert.equal(res.statusCode, 200, url);
    assertReportNav(res.body, url);
    const tabs = res.body.match(/<nav class="briefing-admin-tabs" aria-label="报告管理">[\s\S]*?<\/nav>/)?.[0] || '';
    assert.ok(tabs.includes(`href="${active}" aria-current="page"`), `${url} 高亮二级 ${active}`);
  }
  const rescan = await adminGet('/admin/rescan');
  assert.match(rescan.body, /<h1>全量脱敏复查<\/h1>/);
  assert.match((await adminGet('/admin/rules')).body, /href="\/admin\/rescan">前往全量脱敏复查<\/a>/);

  const historyTest = await adminPost('/admin/history/test', { text: '# 更新历史\n\n旧内容' });
  assert.equal(historyTest.statusCode, 200);
  assert.match(historyTest.body, /<a class="btn" href="\/admin\/history" aria-current="page">更新历史识别<\/a>/);
  assertReportNav(historyTest.body, 'POST /admin/history/test');

  const report = db.get("SELECT id FROM reports WHERE slug = '分页验证-25'");
  const review = await adminGet(`/admin/reports/${report.id}/review`);
  assert.equal(review.statusCode, 200);
  assertReportNav(review.body, '报告再审议页');
  assert.match(review.body, /<a class="btn" href="\/admin" aria-current="page">报告列表<\/a>/);

  // 设置与发布令牌：二级菜单唯一入口，/admin/settings 的分区目录不重复
  const settings = await adminGet('/admin/settings');
  assert.equal(settings.statusCode, 200);
  assert.match(settings.body, /href="\/admin\/settings" aria-current="page">设置/);
  const settingsTabs = settings.body.match(/<nav class="briefing-admin-tabs" aria-label="设置管理">[\s\S]*?<\/nav>/)?.[0] || '';
  assert.match(settingsTabs, /href="\/admin\/tokens"\s*>发布令牌<\/a>/);
  assert.doesNotMatch(settings.body.match(/<nav class="settings-toc"[\s\S]*?<\/nav>/)?.[0] || '', /\/admin\/tokens/);
  const settingsMobile = settings.body.match(/<details class="admin-menu">[\s\S]*?<\/details>/)?.[0] || '';
  assert.match(settingsMobile, /<summary>后台菜单 <strong>设置<\/strong><\/summary>/);
  assert.match(settingsMobile, /href="\/admin\/settings" aria-current="page">设置/);
  assert.doesNotMatch(settingsMobile, /href="\/admin\/tokens"/);

  const tokensBefore = await adminGet('/admin/tokens');
  assert.equal(tokensBefore.statusCode, 200);
  assert.match(tokensBefore.body, /href="\/admin\/settings" aria-current="page">设置/);
  assert.match(tokensBefore.body, /<a class="btn" href="\/admin\/tokens" aria-current="page">发布令牌<\/a>/);
  assert.doesNotMatch(tokensBefore.body.match(/<nav class="admin-nav"[\s\S]*?<\/nav>/)?.[0] || '', /href="\/admin\/tokens"/);
  const tokensMobile = tokensBefore.body.match(/<details class="admin-menu">[\s\S]*?<\/details>/)?.[0] || '';
  assert.match(tokensMobile, /<summary>后台菜单 <strong>设置<\/strong><\/summary>/);
  assert.match(tokensMobile, /href="\/admin\/settings" aria-current="page">设置/);
  assert.doesNotMatch(tokensMobile, /href="\/admin\/tokens"/);

  const created = await adminPost('/admin/tokens', { name: '导航回归令牌' });
  assert.equal(created.statusCode, 200);
  assert.match(created.body, /href="\/admin\/settings" aria-current="page">设置/);
  assert.match(created.body, /<a class="btn" href="\/admin\/tokens" aria-current="page">发布令牌<\/a>/);
  const createdMobile = created.body.match(/<details class="admin-menu">[\s\S]*?<\/details>/)?.[0] || '';
  assert.match(createdMobile, /<summary>后台菜单 <strong>设置<\/strong><\/summary>/);
  const token = created.body.match(/<div class="token-once">([^<]+)<\/div>/)?.[1];
  assert.ok(token, '创建令牌后直出明文');
  assert.equal((await api('GET', '/api/v1/ping', undefined, token)).statusCode, 200);

  const tokenRow = db.get("SELECT id FROM tokens WHERE name = '导航回归令牌'");
  const revoked = await adminPost(`/admin/tokens/${tokenRow.id}/delete`, {});
  assert.equal(revoked.statusCode, 303);
  assert.equal(revoked.headers.location, '/admin/tokens');
  assert.equal((await api('GET', '/api/v1/ping', undefined, token)).statusCode, 401);

  // 未登录访问报告治理与设置子页仍跳转登录
  for (const url of ['/admin/groups', '/admin/categories', '/admin/rescan', '/admin/history', '/admin/tokens']) {
    const anon = await app.inject(url);
    assert.equal(anon.statusCode, 302, url);
    assert.match(anon.headers.location, /^\/admin\/login\?next=/, `${url} 跳转登录`);
  }
});

test('全量脱敏复查：仅元数据命中时更新元数据但不生成新版本', async () => {
  const iso = await makeIsolatedAdmin();
  try {
    const content = '# 元数据复查示例\n\n这是一篇正文不含目标词、仅标签需要脱敏的报告。\n';
    const published = await iso.publish({ filename: '元数据复查示例-v1.0.md', content, category: 'external', tags: '元数据先行敏感词' });
    assert.equal(published.statusCode, 200);
    const report = iso.db.get("SELECT id, current_version_id FROM reports WHERE slug = '元数据复查示例'");
    const versionsBefore = iso.db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: report.id }).n;
    assert.equal((await iso.post('/admin/rules', { name: '元数据先行敏感词', kind: 'keyword', pattern: '元数据先行敏感词', replacement: '[元数据已脱敏]', action: 'mask', enabled: '1' })).statusCode, 303);

    const rescan = await iso.get('/admin/rescan');
    assert.equal(rescan.statusCode, 200);
    const card = rescan.body.match(new RegExp(`<section class="panel">[\\s\\S]*?href="/admin/reports/${report.id}"[\\s\\S]*?</section>`))?.[0] || '';
    assert.match(card, /标题\/摘要\/标签 1/);
    assert.match(card, /重新扫描并脱敏/);
    assert.match(card, /data-confirm="确认重扫并脱敏（正文有待脱敏命中时生成新版本）"/);
    assert.doesNotMatch(card, /自动脱敏|人工确认 [1-9]/);

    const applied = await iso.post(`/admin/rescan/${report.id}/apply`, {});
    assert.equal(applied.statusCode, 303);
    assert.equal(applied.headers.location, '/admin/rescan');
    const flash = applied.cookies.find((c) => c.name === 'rs_flash');
    const after = await iso.get('/admin/rescan', { rs_flash: flash.value });
    const feedback = flashText(after.body);
    assert.match(feedback, /标题、摘要或标签已脱敏/);
    assert.doesNotMatch(feedback, /生成新版本/);

    const updated = iso.db.get('SELECT tags, current_version_id FROM reports WHERE id = :id', { id: report.id });
    assert.match(updated.tags, /\[元数据已脱敏\]/);
    assert.equal(updated.current_version_id, report.current_version_id, '仅元数据命中不推进当前版本');
    assert.equal(iso.db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: report.id }).n, versionsBefore);
  } finally {
    await iso.close();
  }
});

test('全量脱敏复查：单字段规则可命中但列表合并扫描时展示空态文案', async () => {
  const iso = await makeIsolatedAdmin();
  try {
    // 摘要恰为锚定词，标题、正文、标签均不相同；front matter 保证正文不含锚定词
    const content = `---
title: 空态复查示例
summary: 验收锚定词
tags: 合并扫描示例
---

# 空态复查示例

这是用于验证列表合并扫描口径的正文，不含复查锚定词。
`;
    const published = await iso.publish({ filename: '空态复查示例-v1.0.md', content, category: 'external' });
    assert.equal(published.statusCode, 200);
    const report = iso.db.get("SELECT id, title, summary, tags FROM reports WHERE slug = '空态复查示例'");
    assert.equal(report.summary, '验收锚定词');
    assert.notEqual(report.title, '验收锚定词');
    assert.notEqual(report.tags, '验收锚定词');
    const current = iso.db.get('SELECT v.content FROM reports r JOIN versions v ON v.id = r.current_version_id WHERE r.id = :id', { id: report.id });
    const bodyAfterFrontMatter = current.content.replace(/^---[\s\S]*?\n---\s*/, '');
    assert.doesNotMatch(bodyAfterFrontMatter, /验收锚定词/, '正文主体不含锚定词，仅摘要字段命中');

    assert.equal((await iso.post('/admin/rules', {
      name: '验收锚定词', kind: 'regex', pattern: '^验收锚定词$', replacement: '[已脱敏]', action: 'mask', enabled: '1',
    })).statusCode, 303);

    // 单字段规则测试确认摘要单独命中
    const tested = await iso.post('/admin/rules/test', { text: '验收锚定词' });
    assert.equal(tested.statusCode, 200);
    assert.match(tested.body, /<mark>验收锚定词<\/mark>/);
    assert.doesNotMatch(tested.body, /没有命中/);

    // 列表把标题、摘要、标签拼接后扫描，^...$ 不再命中，应展示空态而非全部通过
    const rescan = await iso.get('/admin/rescan');
    assert.equal(rescan.statusCode, 200);
    assert.match(rescan.body, /本次复查列表未检出命中/);
    assert.match(rescan.body, /列表将标题、摘要和标签合并扫描/);
    assert.match(rescan.body, /提交时按最新规则重扫当前版本并逐字段检查元数据/);
    assert.doesNotMatch(rescan.body, /所有报告的当前版本都通过了当前规则/);
    assert.doesNotMatch(rescan.body, /重新扫描并脱敏/);
  } finally {
    await iso.close();
  }
});

test('全量脱敏复查：GET 与 POST 之间新增正文规则时按最新规则重扫并生成新版本', async () => {
  const iso = await makeIsolatedAdmin();
  try {
    const content = '# 延迟复查示例\n\n正文包含正文延迟敏感词，需要提交时按最新规则处理。\n';
    const published = await iso.publish({ filename: '延迟复查示例-v1.0.md', content, category: 'external', tags: '元数据先行敏感词' });
    assert.equal(published.statusCode, 200);
    const report = iso.db.get("SELECT id, current_version_id FROM reports WHERE slug = '延迟复查示例'");
    const versionsBefore = iso.db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: report.id }).n;
    assert.equal((await iso.post('/admin/rules', { name: '元数据先行敏感词', kind: 'keyword', pattern: '元数据先行敏感词', replacement: '[元数据已脱敏]', action: 'mask', enabled: '1' })).statusCode, 303);

    const rescan = await iso.get('/admin/rescan');
    const card = rescan.body.match(new RegExp(`<section class="panel">[\\s\\S]*?href="/admin/reports/${report.id}"[\\s\\S]*?</section>`))?.[0] || '';
    assert.match(card, /标题\/摘要\/标签 1/);
    assert.doesNotMatch(card, /自动脱敏|人工确认 [1-9]/);
    assert.match(card, /data-confirm="确认重扫并脱敏（正文有待脱敏命中时生成新版本）"/);

    // 模拟打开复查页后、提交前新增正文规则
    assert.equal((await iso.post('/admin/rules', { name: '正文延迟敏感词', kind: 'keyword', pattern: '正文延迟敏感词', replacement: '[正文已脱敏]', action: 'mask', enabled: '1' })).statusCode, 303);

    const applied = await iso.post(`/admin/rescan/${report.id}/apply`, {});
    assert.equal(applied.statusCode, 303);
    const flash = applied.cookies.find((c) => c.name === 'rs_flash');
    const after = await iso.get('/admin/rescan', { rs_flash: flash.value });
    const feedback = flashText(after.body);
    assert.match(feedback, /正文脱敏 1 处，生成新版本 r/);
    assert.match(feedback, /标题、摘要或标签已脱敏/);

    const updated = iso.db.get('SELECT current_version_id, tags FROM reports WHERE id = :id', { id: report.id });
    assert.notEqual(updated.current_version_id, report.current_version_id, '正文命中推进当前版本');
    assert.match(updated.tags, /\[元数据已脱敏\]/);
    assert.equal(iso.db.get('SELECT COUNT(*) AS n FROM versions WHERE report_id = :id', { id: report.id }).n, versionsBefore + 1);
    const newContent = iso.db.get('SELECT content FROM versions WHERE id = :id', { id: updated.current_version_id }).content;
    assert.match(newContent, /\[正文已脱敏\]/);
    assert.doesNotMatch(newContent, /正文延迟敏感词/);
  } finally {
    await iso.close();
  }
});

function seedIsolatedAudit(iso, count) {
  iso.db.run('DELETE FROM audit');
  for (let i = 1; i <= count; i += 1) {
    iso.db.run(`INSERT INTO audit(at, actor, action, target, detail)
      VALUES(:at, :actor, :action, :target, :detail)`, {
      at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      actor: 'admin', action: 'report.update', target: `report-${i}`, detail: `{"i":${i}}`,
    });
  }
}

const auditRowCount = (body) => {
  const tbody = body.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] || '';
  return (tbody.match(/<tr>/g) || []).length;
};

test('操作记录页：分页参数归一化、空状态与超过 300 条历史可达', async () => {
  const iso = await makeIsolatedAdmin();
  try {
    iso.db.run('DELETE FROM audit');
    assert.equal(iso.db.get('SELECT COUNT(*) AS n FROM audit').n, 0);
    let res = await iso.get('/admin/audit');
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /暂无操作记录/);
    assert.doesNotMatch(res.body, /<thead>/);
    assert.doesNotMatch(res.body, /class="pager-nav"/);

    // 未登录访问仍跳转登录
    const anon = await iso.app.inject('/admin/audit');
    assert.equal(anon.statusCode, 302);
    assert.match(anon.headers.location, /^\/admin\/login/);

    // 只有 1 页时不渲染无效翻页控件
    seedIsolatedAudit(iso, 10);
    res = await iso.get('/admin/audit');
    assert.equal(res.statusCode, 200);
    assert.equal(auditRowCount(res.body), 10);
    assert.match(res.body, /第 1 \/ 1 页，共 10 条/);
    assert.doesNotMatch(res.body, /class="pager-nav"/);
    assert.match(res.body, /aria-label="每页 50 条">50<\/a>/);

    // 默认第 1 页、每页 50 条，页码与每页条数链接省略默认值
    seedIsolatedAudit(iso, 120);
    res = await iso.get('/admin/audit');
    assert.equal(res.statusCode, 200);
    assert.equal(auditRowCount(res.body), 50);
    assert.match(res.body, /第 1 \/ 3 页，共 120 条/);
    assert.match(res.body, /href="\/admin\/audit" aria-current="true" aria-label="每页 50 条">50<\/a>/);
    assert.match(res.body, /report-120/);
    assert.doesNotMatch(res.body, /report-70/);

    res = await iso.get('/admin/audit?pageSize=20&page=2');
    assert.equal(res.statusCode, 200);
    assert.equal(auditRowCount(res.body), 20);
    assert.match(res.body, /第 2 \/ 6 页，共 120 条/);
    assert.match(res.body, /href="\/admin\/audit\?pageSize=20">上一页<\/a>/);
    assert.match(res.body, /href="\/admin\/audit\?pageSize=20&amp;page=3">下一页<\/a>/);
    assert.match(res.body, /href="\/admin\/audit\?pageSize=20" aria-current="true" aria-label="每页 20 条">20<\/a>/);
    assert.match(res.body, /href="\/admin\/audit"\s+aria-label="每页 50 条">50<\/a>/);

    // 非法/重复页码回退第 1 页，越界页码钳制到末页
    for (const query of ['page=0', 'page=-1', 'page=abc', 'page=2.5', 'page=0x10', 'page=1e2', 'page=02',
      'page=1&page=2', `page=${'9'.repeat(100)}`, 'page=999999999999999999999']) {
      const r = await iso.get(`/admin/audit?${query}`);
      assert.equal(r.statusCode, 200, query);
      assert.match(r.body, /第 1 \/ 3 页，共 120 条/, query);
      assert.match(r.body, /report-120/, query);
      assert.doesNotMatch(r.body, /report-70/, query);
    }
    const clamped = await iso.get('/admin/audit?page=999999');
    assert.equal(clamped.statusCode, 200);
    assert.equal(auditRowCount(clamped.body), 20);
    assert.match(clamped.body, /第 3 \/ 3 页，共 120 条/);
    assert.match(clamped.body, /report-20/);
    assert.doesNotMatch(clamped.body, /report-21/);

    // 非法每页条数一律回退默认 50
    for (const query of ['pageSize=999', 'pageSize=50abc', 'pageSize=20.5', 'pageSize=0x32', 'pageSize=5e1',
      'pageSize=050', 'pageSize=-50', 'pageSize=100&pageSize=20', 'pageSize=10', `pageSize=${'5'.repeat(100)}`]) {
      const r = await iso.get(`/admin/audit?${query}`);
      assert.equal(r.statusCode, 200, query);
      assert.equal(auditRowCount(r.body), 50, query);
      assert.match(r.body, /第 1 \/ 3 页，共 120 条/, query);
      assert.match(r.body, /href="\/admin\/audit" aria-current="true" aria-label="每页 50 条">50<\/a>/, query);
    }

    // 超过 300 条后仍可翻到最早记录
    seedIsolatedAudit(iso, 320);
    const older = await iso.get('/admin/audit?page=7');
    assert.equal(older.statusCode, 200);
    assert.equal(auditRowCount(older.body), 20);
    assert.match(older.body, /第 7 \/ 7 页，共 320 条/);
    assert.match(older.body, /report-20/);
    assert.doesNotMatch(older.body, /report-21/);

    // 历史 NULL 记录不触发 500，单元格安全渲染为空
    iso.db.run('DELETE FROM audit');
    iso.db.run(`INSERT INTO audit(at, actor, action, target, detail)
      VALUES(:at, 'admin', 'report.update', NULL, NULL)`, { at: new Date().toISOString() });
    const nulls = await iso.get('/admin/audit');
    assert.equal(nulls.statusCode, 200);
    assert.match(nulls.body, /修改报告信息/);
    assert.match(nulls.body, /第 1 \/ 1 页，共 1 条/);
  } finally {
    await iso.close();
  }
});

test('操作记录页头使用中性文案，不随保留天数配置变化', async () => {
  for (const days of [90, 0.5, 0, -1, Number.NaN]) {
    const idb = openDb(':memory:');
    const iapp = buildApp({ config: { ...config, auditRetentionDays: days }, db: idb });
    await iapp.ready();
    try {
      const login = await iapp.inject({
        method: 'POST', url: '/admin/login', payload: 'username=admin&password=pass-for-test',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      assert.equal(login.statusCode, 303);
      const cookie = login.cookies.find((c) => c.name === 'rs_sess').value;
      const res = await iapp.inject({ method: 'GET', url: '/admin/audit', cookies: { rs_sess: cookie } });
      assert.equal(res.statusCode, 200);
      assert.match(res.body, /后台和发布接口操作审计记录。/);
      assert.doesNotMatch(res.body, /最近 300 条/);
      assert.doesNotMatch(res.body, /已停用自动清理/);
      assert.doesNotMatch(res.body, /保留\s*\d+\s*天/);
    } finally {
      await iapp.close();
      idb.close();
    }
  }
});
