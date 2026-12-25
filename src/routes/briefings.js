// 管理路由注册在主应用受保护的 admin 插件内，继承登录、IP 与 CSRF 防护。
import { UserError } from '../services/store.js';
import { safeEqual } from '../lib/auth.js';
import { trustedSiteOrigin } from '../lib/site-url.js';
import { BRIEFING_FILTER_LIMITS } from '../lib/briefing-filters.js';
import { NO_STORE, PRIVATE_NO_STORE, sendPublicCacheable } from '../lib/http-cache.js';
import { rejectMultipart } from '../lib/request-guards.js';
import * as view from '../views/briefings.js';
import { messagePage } from '../views/public.js';

const MAX_MARKDOWN = 1024 * 1024;
const ADMIN_BODY_LIMIT = 2 * 1024 * 1024;
const text = (v, name, fallback = '') => {
  if (v === undefined) return fallback;
  if (typeof v !== 'string') throw new UserError(`${name}必须为文本`);
  return v;
};
const arrayOf = (v) => v === undefined ? [] : Array.isArray(v) ? v : [v];
function jsonArray(v, name) {
  if (v === undefined || v === '') return [];
  if (typeof v !== 'string') throw new UserError(`${name}必须使用 JSON 数组`);
  let a;
  try { a = JSON.parse(v); } catch { throw new UserError(`${name}不是有效的 JSON 数组`); }
  if (!Array.isArray(a)) throw new UserError(`${name}必须使用 JSON 数组`);
  return a;
}
export function briefingFormInput(b, { newEntry = false } = {}) {
  const input = {
    title: text(b.title, '标题'), generated_at: text(b.generated_at, '生成时间'),
    markdown: text(b.markdown, '正文'), summary: text(b.summary, '摘要'),
    tags: jsonArray(b.tags, '标签'), sources: jsonArray(b.sources, '来源'),
  };
  for (const name of ['model', 'run_id']) if (b[name] !== undefined && b[name] !== '') input[name] = text(b[name], name);
  if (newEntry) { input.feed_id = text(b.feed_id, '系列'); input.brief_date = text(b.brief_date, '归属日'); }
  return input;
}
// 后台操作完成后的提示：操作结果写在页首，避免误以为未生效而重复操作
const ACTION_DONE = { publish: '已上架', unpublish: '已下架', reject: '已丢弃待审候选', delete: '已删除', release: '已释放日期槽', review: '已确认当前版本已人工审核' };
function adoptMessage(r, publish) {
  const seq = r?.version?.seq ?? '';
  const status = r?.briefing?.status;
  if (publish && status === 'published') return `已采用版本 ${seq} 并上架`;
  if (status === 'published') return `已采用版本 ${seq}，前台已更新为该版本`;
  if (status === 'unpublished') return `已采用版本 ${seq}，简报仍处于下架状态`;
  return `已采用版本 ${seq}，尚未上架`;
}
export function briefingCas(b) {
  const integer = (value, name) => {
    if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new UserError('管理表单已过期，请重新打开页面', 409);
    return Number(value);
  };
  const cas = {
    pending_revision: integer(b.pending_revision, '候选编号'),
    current_version_id: text(b.current_version_id, '当前版本') || null,
    metadata_revision: integer(b.metadata_revision, '元数据修订'),
  };
  if (b.scan_config_revision !== undefined) cas.scan_config_revision = integer(b.scan_config_revision, '扫描配置修订');
  return cas;
}
function decisionInput(b) {
  const decisions = Object.create(null);
  for (const [key, value] of Object.entries(b)) if (key.startsWith('d:')) {
    if (!['mask', 'keep'].includes(value) || key.length > 512) throw new UserError('请选择每个人工决定项的处置');
    decisions[key.slice(2)] = value;
  }
  return decisions;
}
function filters(query = {}, admin = false) {
  const f = {};
  for (const [name, max] of Object.entries(BRIEFING_FILTER_LIMITS)) {
    if (query[name] === undefined || query[name] === '') continue;
    const value = text(query[name], '筛选条件').trim();
    if (value.length > max) throw new UserError('筛选条件过长');
    if (['dateFrom', 'dateTo'].includes(name) && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new UserError('请使用 YYYY-MM-DD 日期');
    f[name] = value;
  }
  if (query.page !== undefined) {
    const value = text(query.page, '页码');
    if (!/^\d{1,7}$/.test(value) || Number(value) < 1) throw new UserError('页码无效');
    f.page = Number(value);
  }
  if (admin && query.status !== undefined && query.status !== '') {
    if (!['pending', 'draft', 'published', 'unpublished', 'deleted', 'retired'].includes(query.status)) throw new UserError('状态无效');
    f.status = query.status;
  }
  return f;
}
export function createBriefingRoutes({ briefings, config, ctx, sendHtml, cloudflareCache = null, cloudflareViews = null, actor, assetVer = () => '1', isAdmin = (req) => !!req.admin, topicsOpen = () => false, setFlash = () => {} }) {
  const views = cloudflareViews && typeof cloudflareViews.isEnabled === 'function' && typeof cloudflareViews.getPageViews === 'function'
    ? cloudflareViews
    : null;
  const get = (id) => {
    const b = briefings.get(id);
    if (!b) throw new UserError('简报不存在', 404);
    return b;
  };
  const path = (id) => `/admin/briefings/${encodeURIComponent(id)}`;
  const go = (reply, url) => reply.redirect(url, 303);
  const adminContext = (req, reply) => { reply.header('Cache-Control', 'no-store'); return ctx(req, reply); };
  const notFound = (req, reply) => {
    reply.header('Cache-Control', PRIVATE_NO_STORE);
    return sendHtml(reply, messagePage({ title: '简报不存在', message: '简报可能尚未上架或已下架。', assetVer: assetVer(), isAdmin: isAdmin(req) }), 404);
  };
  const origin = trustedSiteOrigin(config.publicUrl);
  const httpsOrigin = origin && new URL(origin).protocol === 'https:' ? origin : '';
  function connections(req, reply, created) {
    return sendHtml(reply, view.briefingConnectionsPage({ feeds: briefings.listFeeds(), channels: briefings.listChannels(), tokens: briefings.listTokens(), created,
      paused: briefings.getAutoPublishState().paused, canonicalMcp: httpsOrigin ? `${httpsOrigin}/mcp/briefings` : '',
      canonicalHttp: httpsOrigin ? `${httpsOrigin}/briefings-api/v1/briefings` : '', ...adminContext(req, reply) }));
  }
  function registerPublic(app) {
    app.get('/briefings', async (req, reply) => {
      const f = filters(req.query);
      const list = briefings.list({ ...f, publicOnly: true, limit: 20 });
      return sendHtml(reply, view.briefingsPage({ list, filters: f, feeds: briefings.listPublicFeeds(), assetVer: assetVer(), isAdmin: isAdmin(req) }));
    });
    app.get('/briefings/:slug', async (req, reply) => {
      const b = briefings.getBySlug(req.params.slug, { publicOnly: true });
      if (!b || b.status !== 'published' || !b.current_version) return notFound(req, reply);
      return sendPublicCacheable(reply, req, {
        contentType: 'text/html; charset=utf-8',
        body: view.briefingPage({
          briefing: b, topicsOpen: topicsOpen(), assetVer: assetVer(), isAdmin: isAdmin(req),
          pageViewsEnabled: Boolean(views && views.isEnabled()),
        }),
      });
    });
    app.get('/briefings/:slug/views', async (req, reply) => {
      reply.header('Cache-Control', NO_STORE);
      if (!views || !views.isEnabled()) return reply.code(404).send({ error: 'Not Found' });
      const b = briefings.getBySlug(req.params.slug, { publicOnly: true });
      if (!b || b.status !== 'published' || !b.current_version || b.current_version_id == null) {
        return reply.code(404).send({ error: 'Not Found' });
      }
      try {
        const canonicalPath = `/briefings/${encodeURIComponent(String(b.slug ?? ''))}`;
        const result = await views.getPageViews(canonicalPath);
        if (result && result.ok === true) {
          return reply.code(200).send({ available: true, today: result.today, last30: result.last30 });
        }
      } catch {
        req.log.warn({ code: 'CLOUDFLARE_VIEWS_ENDPOINT_FAILED', path: '/briefings/:slug/views' }, 'Cloudflare 访问统计接口异常');
      }
      return reply.code(200).send({ available: false });
    });
  }
  function registerAdmin(admin) {
    // Feed/tokens/new precede opaque-ID detail routes for readability; Fastify matches static paths first.
    admin.get('/admin/briefings', async (req, reply) => {
      const f = filters(req.query, true);
      const pendingCount = briefings.list({ status: 'pending', limit: 1 }).total;
      return sendHtml(reply, view.briefingsAdminPage({ list: briefings.list({ ...f, limit: 30 }), filters: f,
        feeds: briefings.listFeeds(), paused: briefings.getAutoPublishState().paused, pendingCount, ...adminContext(req, reply) }));
    });
    admin.post('/admin/briefings/auto-publish', { bodyLimit: 16384 }, async (req, reply) => {
      const value = (req.body || {}).paused;
      if (!['0', '1'].includes(value)) throw new UserError('暂停设置无效');
      briefings.setAutoPublishPaused(value === '1', actor(req));
      return go(reply, '/admin/briefings');
    });
    admin.get('/admin/mcp/briefings/sources', async (req, reply) => connections(req, reply));
    admin.post('/admin/mcp/briefings/sources/feeds', { bodyLimit: 32768 }, async (req, reply) => {
      const b = req.body || {};
      const source = b.channel_key === '__new__' ? { channel_name: text(b.channel_name, '来源名称') } : { channel_key: text(b.channel_key, '来源') };
      // 下拉选择已有名称时以选项为准，“自定义名称…”或无下拉时取输入框
      const name = typeof b.name_choice === 'string' && b.name_choice && b.name_choice !== '__custom__' ? b.name_choice : b.name;
      briefings.createFeed({ ...source, name: text(name, '系列名称'), transports: arrayOf(b.transports), enabled: b.enabled === '1', publish_policy: 'manual_review' }, actor(req));
      return go(reply, '/admin/mcp/briefings/sources');
    });
    admin.post('/admin/mcp/briefings/sources/feeds/:id', { bodyLimit: 32768 }, async (req, reply) => {
      const b = req.body || {};
      briefings.updateFeed(req.params.id, { name: text(b.name, '系列名称'), transports: arrayOf(b.transports), enabled: b.enabled === '1', publish_policy: text(b.publish_policy, '发布策略') }, actor(req));
      return go(reply, '/admin/mcp/briefings/sources');
    });
    admin.post('/admin/mcp/briefings/sources/channels/:id', { bodyLimit: 16384 }, async (req, reply) => {
      const b = req.body || {};
      const changes = {};
      if (b.name !== undefined) changes.name = text(b.name, '来源名称');
      if (b.item_format !== undefined) changes.item_format = text(b.item_format, '条目格式');
      briefings.updateChannel(req.params.id, changes, actor(req));
      setFlash(reply, 'ok', '来源设置已保存');
      return go(reply, '/admin/mcp/briefings/sources');
    });
    admin.post('/admin/mcp/briefings/sources/tokens', { bodyLimit: 32768 }, async (req, reply) => {
      const b = req.body || {};
      const input = { name: text(b.name, '用途名称'), channel_key: text(b.channel_key, '来源'),
        feed_ids: arrayOf(b.feed_ids), scopes: arrayOf(b.scopes), transports: arrayOf(b.transports) };
      if (b.expires_at) input.expires_at = text(b.expires_at, '到期时间');
      const created = briefings.createToken(input, actor(req));
      // Plaintext is rendered in this response only, never stored in a cookie or redirect query.
      return connections(req, reply, created);
    });
    admin.post('/admin/mcp/briefings/sources/tokens/:id/revoke', { bodyLimit: 16384 }, async (req, reply) => {
      briefings.revokeToken(req.params.id, actor(req));
      return go(reply, '/admin/mcp/briefings/sources');
    });
    admin.get('/admin/briefings/new', async (req, reply) => sendHtml(reply, view.briefingNewPage({ feeds: briefings.listFeeds(), ...adminContext(req, reply) })));
    admin.post('/admin/briefings/new', { bodyLimit: ADMIN_BODY_LIMIT }, async (req, reply) => {
      let fields = req.body || {};
      let fileBuffer;
      if (req.isMultipart()) {
        fields = {};
        let fileCount = 0;
        for await (const part of req.parts({ limits: { fileSize: MAX_MARKDOWN, files: 1, fields: 20, fieldSize: MAX_MARKDOWN } })) {
          if (part.type === 'file') {
            if (!part.filename) { await part.toBuffer(); continue; }
            if (++fileCount > 1 || !/\.(md|markdown|txt)$/i.test(part.filename)) throw new UserError('请上传一个 Markdown 文件');
            fileBuffer = await part.toBuffer();
            if (part.file.truncated || fileBuffer.length > MAX_MARKDOWN) throw new UserError('Markdown 文件超过 1 MiB', 413);
          } else {
            if (part.valueTruncated || Object.hasOwn(fields, part.fieldname)) throw new UserError('上传表单字段无效');
            fields[part.fieldname] = part.value;
          }
        }
        // The shared admin hook defers multipart CSRF validation until parts have been read.
        if (!safeEqual(text(fields._csrf, '表单令牌'), req.admin.csrf)) throw new UserError('表单已过期，请刷新页面后重试', 403);
      }
      if (fileBuffer) {
        if (text(fields.markdown, '正文').trim()) throw new UserError('请在粘贴正文与上传文件之间选择一种');
        try { fields.markdown = new TextDecoder('utf-8', { fatal: true }).decode(fileBuffer); }
        catch { throw new UserError('Markdown 文件必须使用 UTF-8 编码'); }
      }
      const input = briefingFormInput(fields, { newEntry: true });
      const result = await briefings.submitAdmin(input, actor(req));
      const id = result.briefing_id || result.briefing?.id || result.id;
      if (!id) throw new UserError('简报未能保存，请重试', 503);
      return go(reply, path(id));
    });
    admin.get('/admin/briefings/:id', async (req, reply) => {
      const b = get(req.params.id);
      const preview = b.pending ? await briefings.previewCandidate(b.id) : null;
      // 扫描预览可能清理到期候选，以返回的最新状态生成表单。
      const current = preview?.briefing || get(b.id);
      const publicationPreview = current.current_version_id && current.status !== 'published'
        ? await briefings.previewVersion(current.id, current.current_version_id) : null;
      return sendHtml(reply, view.briefingAdminPage({ briefing: current, preview, publicationPreview, versions: briefings.listVersions(b.id), ...adminContext(req, reply) }));
    });
    admin.post('/admin/briefings/:id/edit', { bodyLimit: ADMIN_BODY_LIMIT }, async (req, reply) => {
      const b = req.body || {};
      const existing = get(req.params.id);
      const r = await briefings.edit(req.params.id, { ...briefingFormInput(b), feed_id: existing.feed_id, brief_date: existing.brief_date }, briefingCas(b), actor(req));
      if (r?.unchanged) setFlash(reply, 'warn', `内容与${r.unchanged === 'pending' ? '待审候选' : '当前版本'}相同，未建立新修订`);
      else setFlash(reply, 'ok', `已保存为待审候选 ${r?.pending_revision ?? ''}，采用后才会生效`.replace(' ，', '，'));
      return go(reply, path(req.params.id));
    });
    admin.post('/admin/briefings/:id/adopt', { bodyLimit: ADMIN_BODY_LIMIT }, async (req, reply) => {
      const b = req.body || {};
      const decisions = decisionInput(b);
      const r = await briefings.adoptCandidate(req.params.id, { ...briefingCas(b), decisions, publish: b.publish === '1' }, actor(req));
      setFlash(reply, 'ok', adoptMessage(r, b.publish === '1'));
      return go(reply, path(req.params.id));
    });
    const actions = { publish: 'publish', unpublish: 'unpublish', reject: 'rejectCandidate', delete: 'deleteBriefing', release: 'releaseSlot', review: 'reviewVersion' };
    for (const [action, method] of Object.entries(actions)) admin.post(`/admin/briefings/:id/${action}`, { bodyLimit: 16384 }, async (req, reply) => {
      const b = req.body || {};
      await briefings[method](req.params.id, { ...briefingCas(b), ...(['review', 'publish'].includes(action) ? { decisions: decisionInput(b) } : {}) }, actor(req));
      setFlash(reply, 'ok', ACTION_DONE[action]);
      return go(reply, path(req.params.id));
    });
    admin.post('/admin/briefings/:id/date', { bodyLimit: 16384 }, async (req, reply) => {
      const b = req.body || {};
      await briefings.correctDate(req.params.id, text(b.brief_date, '归属日'), briefingCas(b), actor(req));
      setFlash(reply, 'ok', '归属日已更正');
      return go(reply, path(req.params.id));
    });
    admin.post('/admin/briefings/:id/purge-cache', { bodyLimit: 16384, preHandler: rejectMultipart }, async (req, reply) => {
      const b = get(req.params.id);
      if (!cloudflareCache) throw new UserError('Cloudflare 缓存刷新未启用', 503);
      const res = await cloudflareCache.purgeManualBriefing(b, actor(req));
      setFlash(reply, res.flashType || (res.ok ? 'ok' : 'error'), res.flashText || '');
      return go(reply, path(b.id));
    });
    admin.get('/admin/briefings/:id/versions/:versionId', async (req, reply) => {
      const b = get(req.params.id);
      const v = briefings.listVersions(b.id).find((x) => x.id === req.params.versionId);
      if (!v) throw new UserError('简报版本不存在', 404);
      return sendHtml(reply, view.briefingVersionPage({ briefing: b, version: v, preview: await briefings.previewVersion(b.id, v.id), ...adminContext(req, reply) }));
    });
    admin.post('/admin/briefings/:id/versions/:versionId/restore', { bodyLimit: 16384 }, async (req, reply) => {
      const b = req.body || {};
      const r = await briefings.restoreVersion(req.params.id, req.params.versionId, { ...briefingCas(b), decisions: decisionInput(b) }, actor(req));
      setFlash(reply, 'ok', `已恢复为新版本 ${r?.current_version?.seq ?? ''}${r?.status === 'published' ? '，前台已更新' : ''}`.replace(' ，', '，'));
      return go(reply, path(req.params.id));
    });
  }
  return { registerPublic, registerAdmin };
}
