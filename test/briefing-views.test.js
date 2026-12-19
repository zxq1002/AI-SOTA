import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import multipart from '@fastify/multipart';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';
import { createBriefingStore } from '../src/services/briefings.js';
import { createBriefingRoutes } from '../src/routes/briefings.js';
import { briefingPage, briefingsPage, briefingAdminPage, briefingConnectionsPage } from '../src/views/briefings.js';

const feed = { id: 'feed-test', channel_key: 'chatgpt', name: '每日 <速览>' };
const version = { id: 'version-test', seq: 1, title: '<标题>', summary: '<摘要>', html: '<p>安全正文</p>', content: '安全正文', tags: ['研发 & AI'], sources: [], generated_at: '2026-10-13T08:00:00+08:00', reviewed_at: null, adoption_method: 'auto' };
const briefing = { id: 'brief-test', slug: '中文 简报', feed_id: feed.id, feed, brief_date: '2026-10-13', status: 'published', publication_method: 'auto', current_version_id: version.id, current_version: version, pending_revision: 3, metadata_revision: 4, scan_config_revision: 1 };

test('简报列表转义元数据，分页保留全部筛选', () => {
  const filters = { channel: 'chatgpt', feed: feed.id, dateFrom: '2026-10-01', dateTo: '2026-10-13', tag: '研发 & AI', q: '<query>', page: 2 };
  const page = String(briefingsPage({ list: { items: [briefing], page: 2, total: 41, limit: 20 }, feeds: [feed], filters }));
  assert.match(page, /<meta name="description" content="各 AI 智能体生成的每日科技资讯简报。">/);
  assert.match(page, /<meta property="og:description" content="各 AI 智能体生成的每日科技资讯简报。">/);
  assert.match(page, /&lt;标题&gt;/);
  assert.match(page, /每日 &lt;速览&gt;/);
  assert.match(page, /value="&lt;query&gt;"/);
  assert.ok(!page.includes('<query>'));
  assert.match(page, /dateFrom=2026-10-01&amp;dateTo=2026-10-13/);
  assert.match(page, /page=3/);
  assert.match(page, /<span class="briefing-method auto">自动上架<\/span>/);
  assert.ok(!page.includes('人工审核'), '前台不展示审核状态');
  assert.match(page, /每篇标明自动上架或人工上架/);
});

test('简报筛选：关键词、来源、系列一行排开，日期与标签收进“更多条件”，已设置时默认展开', () => {
  const folded = String(briefingsPage({ list: { items: [], page: 1, total: 0, limit: 20 }, feeds: [feed], filters: { q: 'AI' } }));
  const main = folded.match(/<div class="briefing-filter-main">([\s\S]*?)<\/div>\s*<details/)[1];
  for (const name of ['q', 'channel', 'feed']) assert.match(main, new RegExp(`name="${name}"`));
  assert.ok(!main.includes('name="dateFrom"') && !main.includes('name="tag"'));
  assert.match(folded, /<details class="briefing-filter-more" >\s*<summary>更多条件<\/summary>/);
  for (const label of ['关键词', '简报来源', '系列']) assert.match(main, new RegExp(`aria-label="${label}"`));
  const opened = String(briefingsPage({ list: { items: [], page: 1, total: 0, limit: 20 }, feeds: [feed], filters: { dateFrom: '2026-10-01', tag: 'AI' } }));
  assert.match(opened, /<details class="briefing-filter-more" open>\s*<summary>更多条件（已设 2 项）<\/summary>/);
  assert.match(opened, /name="dateFrom" value="2026-10-01"/);
});

test('简报列表页刊头带 briefing-index-heading：手机上的刊头收紧只作用于列表页，文章页不受影响', () => {
  const list = String(briefingsPage({ list: { items: [], page: 1, total: 0, limit: 20 }, feeds: [feed] }));
  assert.match(list, /<header class="briefing-heading briefing-index-heading"><p class="eyebrow">每日技术动态<\/p>/);
  assert.match(String(briefingPage({ briefing })), /<header class="briefing-heading">/);
});

test('公开简报只标明上架方式、不展示审核状态，来源外链安全，候选及运行编号不公开', () => {
  const b = { ...briefing, reviewed_at: null, published_at: '2026-10-12T11:00:00Z', received_at: '2026-10-13T12:00:00Z', current_version: { ...version, generated_at: '2026-10-12T08:00:00Z', received_at: '2026-10-12T09:00:00Z', reviewed_at: '2026-10-12T10:00:00Z', run_id: 'private-run-id', sources: [{ title: '<source>', url: 'https://example.com/?x=1&y=2' }, { title: '无效链接', url: 'javascript:alert(1)' }] }, pending: { title: '未发布候选标题', markdown: '候选秘密正文' } };
  const page = String(briefingPage({ briefing: b }));
  assert.match(page, /<span class="briefing-method auto">自动上架<\/span>/);
  assert.ok(!page.includes('人工审核'), '前台不展示审核状态');
  const manual = String(briefingPage({ briefing: { ...b, publication_method: 'manual' } }));
  assert.match(manual, /<span class="briefing-method manual">人工上架<\/span>/);
  assert.ok(!manual.includes('自动上架') && !manual.includes('人工审核'));
  const unknown = String(briefingPage({ briefing: { ...b, publication_method: null } }));
  assert.ok(!unknown.includes('briefing-method'), '缺少上架方式时不显示标记');
  assert.match(page, /noopener noreferrer nofollow ugc/);
  assert.match(page, /&lt;source&gt;/);
  for (const label of ['生成时间（提交者提供）', '当前版本接收时间', '最近上架时间']) assert.ok(page.includes(label), label);
  assert.ok(page.includes('datetime="2026-10-12T09:00:00Z"'));
  assert.ok(!page.includes('2026-10-13T12:00:00Z'), '待审修订的接收时间不能替代公开版本的时间');
  for (const secret of ['private-run-id', '未发布候选标题', '候选秘密正文', 'javascript:']) assert.ok(!page.includes(secret), secret);
});

test('逐字段 block 处置必须明确选择，表单带完整CAS，检查不完整不能采用', () => {
  const b = { ...briefing, pending: { ...version, markdown: '原稿', expires_at: '2026-10-27T00:00:00Z' } };
  const preview = { preview: version, scan: { hits: [{ field: 'title', fp: 'title|fp-one', action: 'block', ruleName: '<规则>', text: '<命中>', replacement: '***' }, { field: 'sources.0.url', fp: 'sources.0.url|fp-two', action: 'block', text: '地址' }], summary: { byAction: { block: 2 } }, truncated: true, scan_config_revision: 1 } };
  const page = String(briefingAdminPage({ briefing: b, preview, csrf: 'csrf-test' }));
  for (const key of ['pending_revision', 'current_version_id', 'metadata_revision', 'scan_config_revision', '_csrf']) assert.ok(page.includes(`name="${key}"`), key);
  assert.match(page, /name="d:title\|fp-one" required/);
  assert.match(page, /name="d:sources\.0\.url\|fp-two" required/);
  assert.match(page, /value="">请选择/);
  assert.match(page, /type="submit" disabled>采用并替换公开版本/);
  assert.match(page, /&lt;命中&gt;/);
  assert.ok(!page.includes('<命中>'));
});

async function fixture(t) {
  const db = openDb(':memory:');
  const store = createStore(db);
  const service = createBriefingStore(db, { store, publicUrl: 'https://briefings.test' });
  const app = Fastify();
  app.register(formbody);
  app.register(multipart);
  const routes = createBriefingRoutes({ briefings: service, config: { publicUrl: 'https://briefings.test' },
    ctx: () => ({ csrf: 'test-csrf' }), sendHtml: (reply, value, status = 200) => reply.code(status).type('text/html').send(String(value)), actor: () => 'test-admin' });
  routes.registerPublic(app);
  app.register(async (admin) => {
    admin.addHook('preHandler', async (req, reply) => {
      req.admin = { csrf: 'test-csrf', user: 'test-admin' };
      if (req.method === 'POST' && !req.isMultipart() && req.body?._csrf !== 'test-csrf') return reply.code(403).send('CSRF');
    });
    routes.registerAdmin(admin);
  });
  app.setErrorHandler((error, req, reply) => reply.code(error.statusCode || error.status || 500).send({ error: error.message }));
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const f = service.createFeed({ name: '前台测试系列', channel_key: 'chatgpt' }, 'test-admin');
  const post = (url, values) => app.inject({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ _csrf: 'test-csrf', ...values }).toString() });
  return { app, db, store, service, feed: f, post };
}
const input = (f) => ({ feed_id: f.id, brief_date: '2026-10-13', title: '简报正文测试', generated_at: '2026-10-13T08:00:00+08:00', markdown: '## 本日科技\n\n这是可供阅读的安全科技资讯正文。', summary: '', tags: ['资讯'], sources: [] });
const cas = (b) => ({ pending_revision: String(b.pending_revision), current_version_id: b.current_version_id || '', metadata_revision: String(b.metadata_revision), scan_config_revision: String(b.scan_config_revision) });

test('后台新增自定义来源并配置协议，可改名、编辑协议并在公开筛选显示名称',async t=>{
  const {app,service,post}=await fixture(t);
  const created=await post('/admin/mcp/briefings/sources/feeds',{channel_key:'__new__',channel_name:'自建 <Bot>',name:'每日资讯',enabled:'1',transports:'http'});
  assert.equal(created.statusCode,303,created.body);
  const source=service.listChannels().find(c=>c.name==='自建 <Bot>');assert.ok(source);
  const feed=service.listFeeds().find(f=>f.channel_key===source.channel_key);assert.deepEqual(feed.transports,['http']);assert.equal(feed.publish_policy,'manual_review');
  const connections=await app.inject('/admin/mcp/briefings/sources');assert.match(connections.body,/自建 &lt;Bot&gt;/);assert.ok(!connections.body.includes('自建 <Bot>'));
  const missing=await post('/admin/mcp/briefings/sources/feeds',{channel_key:'__new__',channel_name:'不应残留',name:'无协议'});assert.equal(missing.statusCode,400);
  assert.ok(!service.listChannels().some(c=>c.name==='不应残留'));
  assert.equal((await post(`/admin/mcp/briefings/sources/channels/${source.channel_key}`,{name:'新的来源名称'})).statusCode,303);
  assert.equal((await post(`/admin/mcp/briefings/sources/feeds/${feed.id}`,{name:feed.name,enabled:'1',publish_policy:'manual_review',transports:'mcp'})).statusCode,303);
  assert.deepEqual(service.getFeed(feed.id).transports,['mcp']);assert.equal(service.getFeed(feed.id).channel_key,source.channel_key);
  const entry=service.submitAdmin(input(feed));service.adoptCandidate(entry.briefing_id,{...service.previewCandidate(entry.briefing_id),publish:true});
  const publicPage=await app.inject('/briefings');assert.match(publicPage.body,/新的来源名称/);
});

test('保留block的人工版本下架后可从详情页再次确认上架，不创建新版本',async t=>{
  const {app,store,service,feed,post}=await fixture(t);
  store.saveRule({kind:'keyword',name:'须人工确认',pattern:'REVIEWME',replacement:'已脱敏',action:'block',enabled:true},'test-admin');
  const created=service.submitAdmin({...input(feed),markdown:'REVIEWME 这是需要明确确认的资讯正文。'},'test-admin');
  const id=created.briefing_id,preview=service.previewCandidate(id);
  const decisions=Object.fromEntries(preview.scan.hits.map(h=>[`d:${h.fp}`,'keep']));
  assert.equal((await post(`/admin/briefings/${id}/adopt`,{...cas(service.get(id)),...decisions,publish:'1'})).statusCode,303);
  const original=service.get(id);assert.equal((await post(`/admin/briefings/${id}/unpublish`,cas(original))).statusCode,303);
  const detail=await app.inject(`/admin/briefings/${id}`);
  const form=detail.body.match(/<form[^>]*action="[^"]*\/publish"[\s\S]*?<\/form>/)?.[0];
  assert.ok(form,'详情页须提供上架表单');assert.match(form,/人工确认保留/);
  const publishPreview=service.previewVersion(id,original.current_version_id);
  const values=Object.fromEntries(publishPreview.scan.hits.map(h=>[`d:${h.fp}`,'keep']));
  assert.equal((await post(`/admin/briefings/${id}/publish`,{...cas(service.get(id)),...values})).statusCode,303);
  const current=service.get(id);assert.equal(current.status,'published');assert.equal(current.current_version_id,original.current_version_id);
  assert.equal(service.listVersions(id).length,1);assert.equal(current.reviewed_at,original.reviewed_at);
});

test('恢复后停用令牌在后台显示停用，且不再提供吊销按钮',async t=>{
  const {app,service,feed}=await fixture(t);
  const token=service.createToken({name:'恢复前的连接',channel_key:'chatgpt',feed_ids:[feed.id],scopes:['briefings:submit'],transports:['mcp']});
  service.invalidateAfterRestore('test-admin');
  const page=await app.inject('/admin/mcp/briefings/sources');
  assert.match(page.body,/已吊销 \/ 停用/);assert.ok(!page.body.includes(`/tokens/${token.id}/revoke`));
});

test('公开筛选不展示未公开系列，停用接收仍可筛选上架内容',async t=>{
  const {app,service,feed}=await fixture(t);
  service.createFeed({channel_key:'claude',name:'不应公开的内部系列'});
  const {briefing_id:id}=service.submitAdmin(input(feed));
  let page=await app.inject('/briefings');assert.ok(!page.body.includes(feed.name));assert.ok(!page.body.includes('不应公开的内部系列'));
  service.adoptCandidate(id,{...service.previewCandidate(id),publish:true});service.updateFeed(feed.id,{enabled:false});
  page=await app.inject('/briefings');assert.ok(page.body.includes(feed.name));assert.ok(!page.body.includes('不应公开的内部系列'));
});

test('真实服务路由闭环：补录隐藏、采用上架、编辑建立候选且旧页面冲突', async (t) => {
  const { app, service, feed, post } = await fixture(t);
  const i = input(feed);
  const form = { ...i, tags: JSON.stringify(i.tags), sources: JSON.stringify(i.sources) };
  const created = await post('/admin/briefings/new', form);
  assert.equal(created.statusCode, 303, created.body);
  const id = created.headers.location.split('/').at(-1);
  const before = service.get(id);
  assert.equal((await app.inject(`/briefings/${before.slug}`)).statusCode, 404);
  assert.ok(!(await app.inject('/briefings')).body.includes(i.title));
  const detail = await app.inject(created.headers.location);
  assert.equal(detail.statusCode, 200, detail.body);
  const adopted = await post(`/admin/briefings/${id}/adopt`, { ...cas(before), publish: '1' });
  assert.equal(adopted.statusCode, 303, adopted.body);
  assert.ok((await app.inject(`/briefings/${before.slug}`)).body.includes(i.title));
  const adoptedVersion = service.get(id);
  const edited = await post(`/admin/briefings/${id}/edit`, { ...form, title: '修订仍待审核', ...cas(adoptedVersion) });
  assert.equal(edited.statusCode, 303, edited.body);
  assert.ok(service.get(id).pending);
  assert.ok(!(await app.inject(`/briefings/${before.slug}`)).body.includes('修订仍待审核'));
  const stale = await post(`/admin/briefings/${id}/delete`, cas(adoptedVersion));
  assert.equal(stale.statusCode, 409, stale.body);
});

test('固定令牌仅签发响应显示明文，管理响应no-store，GET不可再次取得', async (t) => {
  const { app, feed, post } = await fixture(t);
  const issued = await post('/admin/mcp/briefings/sources/tokens', { name: '测试固定连接', channel_key: 'chatgpt', feed_ids: feed.id, scopes: 'briefings:submit', transports: 'mcp' });
  assert.equal(issued.statusCode, 200, issued.body);
  assert.equal(issued.headers['cache-control'], 'no-store');
  const token = issued.body.match(/bsf_[A-Za-z0-9_-]{20,}/)?.[0];
  assert.ok(token);
  const subsequent = await app.inject('/admin/mcp/briefings/sources');
  assert.equal(subsequent.headers['cache-control'], 'no-store');
  assert.ok(!subsequent.body.includes(token));
});

test('Markdown multipart补录逐字段校验CSRF，失败不创建日期槽', async (t) => {
  const { app, service, feed } = await fixture(t);
  const boundary = 'briefing-test-boundary';
  const body = Object.entries({ _csrf: 'wrong-csrf', feed_id: feed.id, brief_date: '2026-10-13', title: '不能保存', generated_at: '2026-10-13T08:00:00+08:00', tags: '[]', sources: '[]', markdown: '测试原稿' }).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('') + `--${boundary}--\r\n`;
  const res = await app.inject({ method: 'POST', url: '/admin/briefings/new', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: body });
  assert.equal(res.statusCode, 403, res.body);
  assert.equal(service.list().total, 0);
});

test('UTF-8 Markdown文件可补录，上传正文与粘贴正文冲突被拒绝', async (t) => {
  const { app, service, feed } = await fixture(t);
  const boundary = 'briefing-file-boundary';
  const makeBody = (markdown = '') => Object.entries({ _csrf: 'test-csrf', feed_id: feed.id, brief_date: '2026-10-13', title: '上传科技简报', generated_at: '2026-10-13T08:00:00+08:00', tags: '[]', sources: '[]', markdown }).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('') + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="news.md"\r\nContent-Type: text/markdown\r\n\r\n# 文件正文\n\n这是上传简报的正文。\r\n--${boundary}--\r\n`;
  const inject = (body) => app.inject({ method: 'POST', url: '/admin/briefings/new', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: body });
  const conflict = await inject(makeBody('已经粘贴的正文'));
  assert.equal(conflict.statusCode, 400, conflict.body);
  assert.equal(service.list().total, 0);
  const success = await inject(makeBody());
  assert.equal(success.statusCode, 303, success.body);
  const b = service.get(success.headers.location.split('/').at(-1));
  assert.match(b.pending.markdown, /文件正文/);
  assert.equal(b.status, 'draft');
});

test('历史版本按新规则显示block决定，明确脱敏后可恢复为新版本', async (t) => {
  const { app, store, service, feed, post } = await fixture(t);
  const receipt = service.submitAdmin(input(feed), 'test-admin');
  const initial = service.get(receipt.briefing_id);
  assert.equal((await post(`/admin/briefings/${initial.id}/adopt`, { ...cas(initial), publish: '1' })).statusCode, 303);
  const before = service.get(initial.id);
  store.saveRule({ name: '新人工规则', kind: 'keyword', pattern: '科技', action: 'block', replacement: '技术', enabled: true }, 'test-admin');
  const preview = service.previewVersion(before.id, before.current_version_id);
  const page = await app.inject(`/admin/briefings/${before.id}/versions/${before.current_version_id}`);
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /请选择/);
  const latest = service.get(before.id);
  const rejected = await post(`/admin/briefings/${before.id}/versions/${before.current_version_id}/restore`, cas(latest));
  assert.equal(rejected.statusCode, 409, rejected.body);
  const decisions = Object.fromEntries(preview.scan.hits.filter((h) => h.action === 'block').map((h) => [`d:${h.fp}`, 'mask']));
  const restored = await post(`/admin/briefings/${before.id}/versions/${before.current_version_id}/restore`, { ...cas(latest), ...decisions });
  assert.equal(restored.statusCode, 303, restored.body);
  const result = service.get(before.id);
  assert.equal(result.current_version.seq, before.current_version.seq + 1);
  assert.ok(!result.current_version.content.includes('科技'));
  assert.equal(result.status, 'published');
  assert.ok(result.reviewed_at);
});

test('admin.css 包含隐藏自定义来源输入框与授权选项的样式规则', () => {
  const css = readFileSync('public/css/admin.css', 'utf8');
  assert.match(css, /\.briefing-feed-create\s+\[data-briefing-custom-source\]\[hidden\]\s*\{\s*display:\s*none;?\s*\}/);
  assert.match(css, /\.oauth-permissions\s+\[data-oauth-feed-source\]\[hidden\]\s*\{\s*display:\s*none;?\s*\}/);
});

test('新增系列可下拉选择已有系列名称或自定义，同一来源下名称不能重复',async t=>{
  const {app,db,service,post,feed}=await fixture(t);
  // 已有系列“前台测试系列”（ChatGPT）出现在下拉中，并注明已用来源
  const page=(await app.inject('/admin/mcp/briefings/sources')).body;
  assert.match(page,/<select id="feed-name-choice" name="name_choice" data-briefing-name><option value="__custom__">自定义名称…<\/option><optgroup label="已有系列名称"><option value="前台测试系列">前台测试系列（已用于：ChatGPT）<\/option>/);
  assert.match(page,/<div class="field" data-briefing-custom-name><label for="feed-name">自定义系列名称<\/label>/);
  // 选择已有名称用于其他来源
  assert.equal((await post('/admin/mcp/briefings/sources/feeds',{channel_key:'claude',name_choice:'前台测试系列',name:'',enabled:'1',transports:'mcp'})).statusCode,303);
  assert.ok(service.listFeeds().some(f=>f.channel_key==='claude'&&f.name==='前台测试系列'));
  // 自定义名称
  assert.equal((await post('/admin/mcp/briefings/sources/feeds',{channel_key:'claude',name_choice:'__custom__',name:'Claude 晚报',enabled:'1',transports:'mcp'})).statusCode,303);
  assert.ok(service.listFeeds().some(f=>f.name==='Claude 晚报'));
  // 同一来源下重名（忽略全半角、空白与大小写）被拒，不产生系列
  const before=service.listFeeds().length;
  assert.equal((await post('/admin/mcp/briefings/sources/feeds',{channel_key:'chatgpt',name_choice:'前台测试系列',enabled:'1',transports:'mcp'})).statusCode,409);
  assert.throws(()=>service.createFeed({channel_key:'claude',name:' claude　晚报 ',transports:['mcp']}),e=>e.code==='duplicate_feed_name');
  assert.equal(service.listFeeds().length,before);
  // 改名为同来源已有名称被拒；保留原名修改其他设置不受影响（含历史遗留的重名系列）
  const evening=service.listFeeds().find(f=>f.name==='Claude 晚报');
  assert.throws(()=>service.updateFeed(evening.id,{name:'前台测试系列'}),e=>e.code==='duplicate_feed_name');
  db.run("INSERT INTO briefing_feeds(id,channel_key,name,created_at,updated_at) VALUES('legacy-dup','chatgpt','前台测试系列','2026-10-01T00:00:00Z','2026-10-01T00:00:00Z')");
  assert.equal(service.updateFeed('legacy-dup',{name:'前台测试系列',enabled:false}).enabled,0);
  assert.equal(service.updateFeed(feed.id,{name:'前台测试系列',publish_policy:'auto_first'}).publish_policy,'auto_first');
});

test('没有已有系列时只显示名称输入框',()=>{
  const page=String(briefingConnectionsPage({feeds:[],channels:[{channel_key:'chatgpt',name:'ChatGPT',builtin:1}],csrf:'c'}));
  assert.ok(!page.includes('data-briefing-name'));
  assert.match(page,/<label for="feed-name">系列名称<\/label><input id="feed-name" name="name" required/);
});

test('后台脚本按 hidden 切换的字段都有隐藏样式（.field 的 display: grid 会覆盖浏览器默认的 hidden）',()=>{
  const script=readFileSync(new URL('../public/js/admin.js',import.meta.url),'utf8');
  const css=readFileSync(new URL('../public/css/admin.css',import.meta.url),'utf8');
  const toggled=[...script.matchAll(/querySelector(?:All)?\('\[(data-[a-z-]+)\]'\)/g)].map(m=>m[1])
    .filter(attr=>['data-briefing-custom-source','data-briefing-custom-name','data-oauth-feed-source'].includes(attr));
  assert.deepEqual([...new Set(toggled)].sort(),['data-briefing-custom-name','data-briefing-custom-source','data-oauth-feed-source']);
  for(const attr of new Set(toggled)) assert.match(css,new RegExp(`\\[${attr}\\]\\[hidden\\] \\{ display: none; \\}`),attr);
});
