// 应用装配：插件、认证钩子、路由
import Fastify, { LogController } from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { createHash } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { readFileSync, readdirSync, statSync, existsSync, createReadStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDeepReviews } from './services/deep-reviews.js';
import { createStore, UserError, normTags, normCategory, REPORT_PASSWORD_MIN, ADMIN_PASSWORD_MIN } from './services/store.js';
import {
  createSigner, createRateLimiter, createThrottle, clientKey, safeEqual, verifyPassword, hashPassword, needsRehash, sha256,
  newTotpSecret, verifyTotp, totpUri,
} from './lib/auth.js';
import { applyDecisions } from './lib/scanner.js';
import { DEFAULT_TRUSTED_PROXIES, parseAutoR4Topics } from './config.js';
import { renderMarkdown } from './lib/markdown.js';
import { inspectMarkdownInlineImages } from './lib/inline-images.js';
import { auditHistory } from './lib/history-audit.js';
import { extractMeta, plainText } from './lib/meta.js';
import { lineDiff } from './lib/diff.js';
import * as pub from './views/public.js';
import * as adm from './views/admin.js';
import { createTopicStore } from './services/topics.js';
import { createDiscussionModels } from './services/discussion-models.js';
import { createWorkerPreflight } from './services/worker-preflight.js';
import { createMailer } from './lib/mailer.js';
import { createPushNotifier } from './lib/pushplus.js';
import { createTopicRoutes } from './routes/topics.js';
import { createSubscriptionStore } from './services/subscriptions.js';
import { createSubscriptionRoutes } from './routes/subscriptions.js';
import { trustedSiteOrigin, canonicalUrl } from './lib/site-url.js';
import { robotsTxt } from './lib/robots.js';
import { prefersMarkdown, prefersJson, linkHeader } from './lib/negotiate.js';
import {
  PRIVATE_NO_STORE, NO_STORE, appendVary, sendPublicCacheable,
} from './lib/http-cache.js';
import { createBriefingStore } from './services/briefings.js';
import { createBriefingOAuth } from './services/briefing-oauth.js';
import { createReportOAuth } from './services/report-oauth.js';
import { createBriefingRoutes } from './routes/briefings.js';
import { topicDraft, interpretationDraft } from './lib/briefing-items.js';
import { registerBriefingIngest } from './routes/briefing-ingest.js';
import { registerReportMcp } from './routes/report-mcp.js';
import { registerBriefingOAuth, registerBriefingOAuthAdmin } from './routes/briefing-oauth.js';
import { registerMcpAdmin } from './routes/mcp-admin.js';
import { readNotifySettings } from './lib/admin-notify.js';
import { createBriefingPendingNotifier } from './lib/briefing-notify.js';
import { createReportMcpPendingNotifier } from './lib/report-mcp-notify.js';
import { createCloudflareCache } from './services/cloudflare-cache.js';
import { createCloudflareViews } from './services/cloudflare-views.js';
import { rejectMultipart } from './lib/request-guards.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = join(ROOT, 'public');
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const FLASH_COOKIE = 'rs_flash';
const UNLOCK_TTL = 30 * 24 * 3600;
const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
  'X-Permitted-Cross-Domain-Policies': 'none',
};

// Exact machine routes have their own credential/IP limits, separate from page search.
const BRIEFING_MACHINE_PATHS = new Set([
  '/mcp/briefings', '/mcp/reports', '/briefings-api/v1/briefings', '/oauth/register', '/oauth/authorize', '/oauth/token', '/oauth/revoke',
  '/.well-known/oauth-protected-resource/mcp/briefings', '/.well-known/oauth-protected-resource/mcp/reports', '/.well-known/oauth-authorization-server',
]);
export function isBriefingMachinePath(url) {
  const path = String(url).split('?')[0];
  return BRIEFING_MACHINE_PATHS.has(path) || /^\/briefings-api\/v1\/briefings\/[^/]+\/[^/]+\/status$/.test(path);
}

// Protocol URLs must not enter page canonicalization, including misspelled
// endpoints and trailing slashes. Only exact routes above bypass public limits.
function isBriefingProtocolPath(url) {
  const path = String(url).split('?')[0];
  return /^\/(?:mcp|briefings-api|oauth)(?:\/|$)/.test(path)
    || /^\/\.well-known\/oauth-(?:protected-resource|authorization-server)(?:\/|$)/.test(path);
}

// 静态资源版本号：按文件内容计算，变更后浏览器自动拉取新文件
export function computeAssetVersion(publicDir = PUBLIC_DIR) {
  const h = createHash('sha1');
  for (const dir of ['css', 'js', 'img']) {
    const p = join(publicDir, dir);
    if (!existsSync(p)) continue;
    for (const f of readdirSync(p).sort()) {
      const full = join(p, f);
      if (!statSync(full).isFile()) continue;
      h.update(`${dir}/${f}`);
      h.update(readFileSync(full));
    }
  }
  const m = join(publicDir, 'vendor', 'mermaid.min.js');
  if (existsSync(m)) h.update(String(statSync(m).size));
  return h.digest('hex').slice(0, 10);
}

// cfWebAnalytics：放行 Cloudflare Web Analytics 自动注入的统计脚本（数据回传本站 /cdn-cgi/rum，connect-src 'self' 已覆盖）
// 注入地址带版本路径（/beacon.min.js/<版本>），CSP 中不以 / 结尾的路径只精确匹配，故按主机放行
// 来源：https://developers.cloudflare.com/web-analytics/faq/
const buildCsp = ({ cfWebAnalytics = false } = {}) => [
  "default-src 'self'",
  `script-src 'self'${cfWebAnalytics ? ' https://static.cloudflareinsights.com' : ''}`,
  "style-src 'self' 'unsafe-inline'",
  // 不加载外部图片：避免读者 IP 与阅读行为泄露给第三方
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

// 解析 IP/CIDR 白名单
function buildAllowList(items) {
  if (!items || !items.length) return null;
  const bl = new BlockList();
  for (const it of items) {
    const [addr, bits] = it.split('/');
    const type = isIP(addr) === 6 ? 'ipv6' : isIP(addr) === 4 ? 'ipv4' : null;
    if (!type) throw new Error(`ADMIN_ALLOWED_IPS 中的地址无效：${it}`);
    if (bits !== undefined) bl.addSubnet(addr, Number(bits), type);
    else bl.addAddress(addr, type);
  }
  return {
    check(ip) {
      const a = String(ip || '').replace(/^::ffff:(?=\d+\.)/i, '');
      const t = isIP(a);
      return t ? bl.check(a, t === 6 ? 'ipv6' : 'ipv4') : false;
    },
  };
}

// 登录后跳转地址只允许站内后台路径，防止开放重定向（如 /\evil.com、//evil.com）
export function safeNext(next) {
  if (typeof next !== 'string' || next.length > 512 || !next.startsWith('/admin') || /[\\\x00-\x1f]/.test(next)) return '/admin';
  try {
    const u = new URL(next, 'http://site.invalid');
    return u.origin === 'http://site.invalid' && u.pathname.startsWith('/admin') ? u.pathname + u.search : '/admin';
  } catch {
    return '/admin';
  }
}

// 读取本地配置文件（不入库）；不存在或格式错误时按空配置处理
function readLocalConfig(path) {
  if (!path || !existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    console.error(`本地配置 ${path} 解析失败，已忽略：${e.message}`);
    return {};
  }
}

// 安全相关配置的默认值：调用方未提供时按安全取值补齐
const SECURITY_DEFAULTS = {
  trustProxy: DEFAULT_TRUSTED_PROXIES, adminAllowedIps: [], sessionIdleHours: 12, sessionMaxDays: 7, requestTimeoutMs: 120000,
  publicRatePerMin: 240, searchRatePerMin: 30, globalRatePerMin: 1200, auditRetentionDays: 365, maxUploadMB: 15,
  // 订阅邮件每日上限不属于安全配置，但同样需要调用方未提供时有确定取值
  subscriptionDailyMax: 200,
};

// 计算 Markdown 声明前的分隔换行：线性检查末尾最多两个逻辑换行，避免回溯正则与全量切片；
// 单独的回车符后接 \n 会合并成一个 CRLF，仍无法与 --- 之间形成空行，故需补两个 \n
export function markdownGap(content) {
  const value = String(content ?? '');
  let i = value.length;
  let breaks = 0;
  let lastIsLoneCR = false;
  while (i > 0 && breaks < 2) {
    const ch = value[i - 1];
    if (ch === '\n') {
      i -= i >= 2 && value[i - 2] === '\r' ? 2 : 1;
      breaks += 1;
      lastIsLoneCR = false;
    } else if (ch === '\r') {
      i -= 1;
      breaks += 1;
      lastIsLoneCR = true;
    } else {
      break;
    }
  }
  if (breaks >= 2) return '';
  if (breaks === 0) return '\n\n';
  return lastIsLoneCR ? '\n\n' : '\n';
}

// mailer：测试时注入假的发信器；未传入时按 SMTP 配置创建（未配置则为 null，议题申请关闭）
// assetVersion：测试时可注入固定值或取值函数；未传入时按静态资源内容计算（开发环境每次请求重算）
// briefingClock：测试时可注入简报服务的固定时钟；未传入时使用系统时钟
export function buildApp({ config: rawConfig, db, logger = false, mailer: mailerOverride, pusher: pusherOverride, assetVersion: assetVersionOverride, deepReviewFetch, cloudflareFetch, cloudflarePurgeTimeoutMs, cloudflareAnalyticsFetch, cloudflareViewsOptions, briefingClock }) {
  const config = { ...SECURITY_DEFAULTS };
  for (const [k, v] of Object.entries(rawConfig)) if (v !== undefined && !(typeof v === 'number' && Number.isNaN(v))) config[k] = v;
  let cloudflareCache = null;
  const store = createStore(db, {
    localConfig: readLocalConfig(config.localConfigPath), maxUploadMB: config.maxUploadMB,
    onReportMutated: (event) => cloudflareCache?.purgeAutoReport(event),
  });
  const mailer = mailerOverride !== undefined ? mailerOverride : createMailer(config);
  const pusher = pusherOverride !== undefined ? pusherOverride : createPushNotifier(config);
  const briefings = createBriefingStore(db, {
    store, publicUrl: config.publicUrl, draftTtlDays: config.draftTtlDays, clock: briefingClock,
    onBriefingMutated: (event) => cloudflareCache?.purgeAutoBriefing(event),
  });
  // 晚绑定：撤销受信回调停用共享客户端时，扇出吊销报告侧授权（reportOAuth 在下方创建）
  let reportOAuthRef = null;
  const briefingOAuth = createBriefingOAuth(db, { briefings, store, publicUrl: config.publicUrl, clientDisabledHook: (id, actor) => reportOAuthRef?.setClientEnabled(id, false, actor), notify: async (notice) => {
    const settings = readNotifySettings(db, config);
    const labels = { replay: '简报连接因令牌重放已吊销', expires_7_days: '简报连接将在七天内到期', expires_1_day: '简报连接将在一天内到期' };
    const title = labels[notice.type] || '简报连接需要处理';
    const origin = trustedSiteOrigin(config.publicUrl);
    const content = `${title}。请在后台「MCP 服务 → 科技资讯简报 MCP → 授权管理」检查并重新授权。${origin ? `\n${origin}/admin/mcp/briefings/authorizations` : ''}`;
    const jobs = [];
    if (pusher && settings.push.enabled) jobs.push(Promise.resolve().then(() => pusher.send({ title, content, channel: settings.push.channel })));
    if (mailer && settings.mail.enabled && settings.mail.to) jobs.push(Promise.resolve().then(() => mailer.send({ to: settings.mail.to, subject: `【${config.siteTitle}】${title}`, text: content })));
    if (!jobs.length) return false;
    const results = await Promise.allSettled(jobs);
    if (results.some((result) => result.status === 'rejected')) app.log.warn({ code: 'BRIEFING_NOTICE_FAILED', grantId: notice.grantId }, '简报连接通知发送失败');
    return results.some((result) => result.status === 'fulfilled');
  } });
  // 报告发布 OAuth（/mcp/reports）：与简报共享客户端注册表与回调信任；授权/令牌/授权码独立存储。
  // 创建完成后绑定到简报实例的停用扇出钩子（撤销回调信任 → 停用客户端 → 双侧授权吊销）
  const reportOAuth = createReportOAuth(db, { store, publicUrl: config.publicUrl, notify: async (notice) => {
    const settings = readNotifySettings(db, config);
    const labels = { replay: '报告发布连接因令牌重放已吊销', expires_7_days: '报告发布连接将在七天内到期', expires_1_day: '报告发布连接将在一天内到期' };
    const title = labels[notice.type] || '报告发布连接需要处理';
    const origin = trustedSiteOrigin(config.publicUrl);
    const content = `${title}。请在后台「MCP 服务 → 报告发布 MCP → 授权管理」检查并重新授权。${origin ? `\n${origin}/admin/mcp/reports/authorizations` : ''}`;
    const jobs = [];
    if (pusher && settings.push.enabled) jobs.push(Promise.resolve().then(() => pusher.send({ title, content, channel: settings.push.channel })));
    if (mailer && settings.mail.enabled && settings.mail.to) jobs.push(Promise.resolve().then(() => mailer.send({ to: settings.mail.to, subject: `【${config.siteTitle}】${title}`, text: content })));
    if (!jobs.length) return false;
    const results = await Promise.allSettled(jobs);
    if (results.some((result) => result.status === 'rejected')) app.log.warn({ code: 'REPORT_OAUTH_NOTICE_FAILED', grantId: notice.grantId }, '报告发布连接通知发送失败');
    return results.some((result) => result.status === 'fulfilled');
  } });
  reportOAuthRef = reportOAuth;
  const discussionModels = createDiscussionModels(db, { audit: store.audit });
  const autoR4Raw = rawConfig.discussAutoR4Topics !== undefined ? rawConfig.discussAutoR4Topics : process.env.DISCUSS_AUTO_R4_TOPICS;
  const autoR4Parsed = parseAutoR4Topics(autoR4Raw);
  if (!autoR4Parsed.valid) {
    console.warn('DISCUSS_AUTO_R4_TOPICS 配置无效，第四轮自动续修已整组关闭（不输出配置值）');
  }
  const topics = createTopicStore(db, {
    audit: store.audit, discussionModels,
    autoR4Topics: autoR4Parsed.valid ? autoR4Parsed.topics : [],
  });
  const workerPreflight = createWorkerPreflight({ db, topics, discussionModels });
  const subscriptions = createSubscriptionStore(db, { audit: store.audit });
  const signer = createSigner(config.sessionSecret);
  const SESSION_COOKIE = config.secureCookies ? '__Host-rs_sess' : 'rs_sess';
  const loginLimiter = createRateLimiter({ max: 10 });
  const unlockLimiter = createRateLimiter({ max: 20 });
  // 单篇私密报告跨所有来源的失败上限：防止分布式猜测口令
  const unlockReportLimiter = createRateLimiter({ max: 60, windowMs: 60 * 60 * 1000 });
  const apiAuthLimiter = createRateLimiter({ max: 20 });
  const publicThrottle = createThrottle({ max: config.publicRatePerMin });
  const searchThrottle = createThrottle({ max: config.searchRatePerMin });
  const allowList = buildAllowList(config.adminAllowedIps);
  // 静态资源版本号：生产环境启动时计算一次；开发环境每次请求重新计算，改完样式刷新即生效
  const injectedAssetVer = () => {
    const value = typeof assetVersionOverride === 'function' ? assetVersionOverride() : assetVersionOverride;
    return String(value ?? '1');
  };
  let assetVer = assetVersionOverride !== undefined ? injectedAssetVer() : computeAssetVersion();
  const devAssets = assetVersionOverride === undefined && process.env.NODE_ENV !== 'production';
  const startedAt = new Date().toISOString();

  const CSP = buildCsp(config);

  const app = Fastify({
    logger,
    trustProxy: config.trustProxy,
    requestTimeout: config.requestTimeoutMs,
    bodyLimit: config.maxUploadMB * 1024 * 1024 * 1.4,
    routerOptions: {
      // 报告 slug 最长 200 字符；放宽默认 100 字符的参数上限，交由各路由按自身规则校验并返回明确 400。
      maxParamLength: 512,
      // Bad URL decoding happens before Fastify creates a decorated request,
      // so onSend cannot attach headers to this response.
      onBadUrl(_path, req, res) {
        const body = JSON.stringify({ error: 'Bad Request', code: 'FST_ERR_BAD_URL', message: 'Request URL contains invalid encoding', statusCode: 400 });
        res.writeHead(400, {
          ...BASE_SECURITY_HEADERS,
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': CSP,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
      },
    },
    logController: new LogController({ disableRequestLogging: true }),
  });
  cloudflareCache = createCloudflareCache({
    db, config, store, log: app.log, fetchImpl: cloudflareFetch, timeoutMs: cloudflarePurgeTimeoutMs,
  });
  const viewOptions = cloudflareViewsOptions && typeof cloudflareViewsOptions === 'object' ? { ...cloudflareViewsOptions } : {};
  const analyticsFetch = Object.hasOwn(viewOptions, 'fetchImpl')
    ? viewOptions.fetchImpl
    : (cloudflareAnalyticsFetch !== undefined ? cloudflareAnalyticsFetch : cloudflareFetch);
  const cloudflareViews = createCloudflareViews({
    ...viewOptions,
    db, config, store, log: app.log,
    fetchImpl: analyticsFetch,
  });
  app.decorate('cloudflareCache', cloudflareCache);
  app.decorate('cloudflareViews', cloudflareViews);
  app.decorate('store', store);
  app.decorate('topics', topics);
  app.decorate('subscriptions', subscriptions);
  app.decorate('briefings', briefings);
  app.decorate('briefingOAuth', briefingOAuth);
  app.decorate('reportOAuth', reportOAuth);

  // 全局限流兜底：所有路由（含根路由、后台、API 与机器协议入口的解析/错误分支）共享每来源上限；
  // 既有专用限流（登录、议题、OAuth、MCP 等）继续按更严格规则先拦截。
  const globalRateLimit = {
    max: Math.max(1, Number(config.globalRatePerMin) || 1200),
    timeWindow: 60 * 1000,
    errorResponseBuilder: (_req, context) => Object.assign(new Error('请求过于频繁，请稍后再试'), { statusCode: context.statusCode }),
  };
  // @fastify/rate-limit 在 app.register 的 ready 阶段才安装 onRoute 钩子，而 buildApp 会同步注册大量根路由；
  // 先同步安装一次让根路由与后续子插件路由都真正受限，再以 global:false 注册一次供路由树分析识别限流中间件。
  rateLimit(app, globalRateLimit);
  // Fastify 的 404 处理器直接挂在底层 router 上，不经过 onRoute 钩子，需在处理器内手动套用同一限流器。
  const notFoundRateLimit = app.rateLimit();
  app.register(rateLimit, { ...globalRateLimit, global: false });

  app.register(cookie);
  app.register(formbody, { bodyLimit: config.maxUploadMB * 1024 * 1024 * 1.4 });
  app.register(multipart, { limits: {
    // 浏览器/编辑器保存的 Markdown 可能使用 CRLF；按 2 倍展开预留，规范化后再严守 maxUploadMB。
    fileSize: config.maxUploadMB * 1024 * 1024 * 2,
    fieldSize: config.maxUploadMB * 1024 * 1024 * 2,
    files: 30, fields: 20,
  } });
  app.register(fastifyStatic, {
    root: PUBLIC_DIR,
    prefix: '/static/',
    index: false,
    // v10 起回调收到的是 fastify reply
    setHeaders(reply, path) {
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      if (path.endsWith('.svg')) reply.header('Content-Type', 'image/svg+xml');
    },
  });

  // ---------- 通用工具 ----------
  const cookieOpts = (maxAge) => ({
    path: '/', httpOnly: true, sameSite: 'lax', secure: config.secureCookies, maxAge,
  });

  // 站点对外地址：优先使用配置的 PUBLIC_URL；未配置时用请求主机（经 trustProxy 处理，不直接读 X-Forwarded-Host）
  function baseUrl(req) {
    if (config.publicUrl) return config.publicUrl;
    return `${req.protocol}://${req.host}`;
  }

  function siteHost(req) {
    // 浏览器同源校验须保留未配置时的访问方式；无效邮件配置不能阻断登录与解锁。
    // 此回落只用于表单来源校验，议题邮件仍只接受 trustedSiteOrigin 的非空结果。
    const origin = trustedSiteOrigin(config.publicUrl);
    return origin ? new URL(origin).host : req.host;
  }

  // 后台报告列表回跳地址：仅放行同源 /admin 列表路径，原始串与规范化结果均有界，
  // 防止开放重定向、超长响应头与长中文搜索词（编码后 > 512）被截断丢失筛选/分页状态。
  const ADMIN_LIST_RETURN_MAX = 1024;
  const ADMIN_LIST_REFERER_MAX = 2048;

  function safeAdminListPath(value) {
    if (typeof value !== 'string' || !value.startsWith('/admin') || value.length > ADMIN_LIST_RETURN_MAX
      || /[\\\x00-\x1f]/.test(value)) return null;
    try {
      const u = new URL(value, 'http://site.invalid');
      if (u.origin !== 'http://site.invalid' || u.pathname !== '/admin') return null;
      const out = u.pathname + u.search;
      return out.length <= ADMIN_LIST_RETURN_MAX ? out : null;
    } catch {
      return null;
    }
  }

  function resolveAdminListReturnTo(req, body) {
    const raw = body ? body.returnTo : undefined;
    // 非空 returnTo（含重复字段数组等篡改值）校验失败时直接回落 /admin，不再回退 Referer
    const hasReturnTo = !(raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === ''));
    if (hasReturnTo) return safeAdminListPath(raw) || '/admin';

    const ref = req.headers.referer;
    if (typeof ref !== 'string' || !ref || ref.length > ADMIN_LIST_REFERER_MAX || /[\x00-\x1f]/.test(ref)) return '/admin';
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref)) {
      let u;
      try { u = new URL(ref); } catch { return '/admin'; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '/admin';
      const origin = trustedSiteOrigin(config.publicUrl);
      const same = origin ? u.origin === origin : (u.host === siteHost(req) || u.host === req.host);
      if (!same) return '/admin';
      return safeAdminListPath(u.pathname + u.search) || '/admin';
    }
    return safeAdminListPath(ref) || '/admin';
  }

  // 同源校验：请求带 Origin 时必须与站点一致
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try { return new URL(origin).host === siteHost(req); } catch { return false; }
  }

  function readSession(req) {
    const s = signer.unseal('sess', req.cookies[SESSION_COOKIE]);
    if (!s || !s.sid) return null;
    const row = store.getSession(s.sid, { idleHours: config.sessionIdleHours });
    if (!row) return null;
    return { user: row.user, sid: s.sid, csrf: signer.sign(`csrf:${s.sid}`).slice(0, 32) };
  }

  function startSession(req, reply, user) {
    const sid = store.createSession(user, { ip: req.ip, userAgent: req.headers['user-agent'], maxDays: config.sessionMaxDays });
    reply.setCookie(SESSION_COOKIE, signer.seal('sess', { sid }, config.sessionMaxDays * 86400), cookieOpts(config.sessionMaxDays * 86400));
    return sid;
  }

  function clearSessionCookie(reply) {
    reply.clearCookie(SESSION_COOKIE, { path: '/', secure: config.secureCookies, httpOnly: true, sameSite: 'lax' });
  }

  function setFlash(reply, type, text, target = null) {
    const payload = target
      ? { type, text, scope: target.scope, reportId: target.reportId, ...(target.action !== undefined ? { action: target.action } : {}) }
      : { type, text };
    reply.setCookie(FLASH_COOKIE, Buffer.from(JSON.stringify(payload)).toString('base64url'), cookieOpts(60));
  }

  function takeFlash(req, reply) {
    const v = req.cookies[FLASH_COOKIE];
    if (!v) return null;
    reply.clearCookie(FLASH_COOKIE, { path: '/' });
    try { return JSON.parse(Buffer.from(v, 'base64url').toString()); } catch { return null; }
  }

  function sendHtml(reply, content, status = 200) {
    return reply.code(status).type('text/html; charset=utf-8').send(String(content));
  }

  // 后台页面公共参数；预研校验 4xx 重渲染时可不消费/清除已有 Flash Cookie
  function ctx(req, reply, { consumeFlash = true } = {}) {
    return {
      csrf: req.admin.csrf,
      flash: consumeFlash ? takeFlash(req, reply) : null,
      assetVer,
      draftCount: db.get('SELECT COUNT(*) AS n FROM drafts').n,
      topicCount: topics.pendingCount(),
      briefingCount: briefings.pendingCount(),
      cloudflare: cloudflareCache.adminState(),
      cloudflareViews: cloudflareViews.adminState(),
    };
  }

  // 上传/编辑统一规范化与字节上限（去除 BOM、CRLF→LF 后再按 UTF-8 计）。
  const normalizeUploadText = (text) => String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  function assertUploadText(text, name = '内容') {
    if (Buffer.byteLength(text, 'utf8') > config.maxUploadMB * 1024 * 1024) {
      throw new UserError(`${name}超过 ${config.maxUploadMB} MB 上传限制`, 413);
    }
  }

  function unlockValue(report) {
    return sha256(`${report.id}:${report.password_hash}`).slice(0, 24);
  }

  function isUnlocked(req, report) {
    if (!report.password_hash) return false;
    const s = signer.unseal('unlock', req.cookies[`rs_u${report.id}`]);
    return !!s && s.r === report.id && s.h === unlockValue(report);
  }

  function checkAdminPassword(user, pw) {
    if (!safeEqual(user || '', config.adminUser)) return false;
    const stored = db.getMeta('admin_password_hash');
    if (stored) {
      if (!verifyPassword(pw, stored)) return false;
      // 旧参数的哈希在验证成功后升级
      if (needsRehash(stored)) db.setMeta('admin_password_hash', hashPassword(pw));
      return true;
    }
    if (!config.adminPassword) return false;
    return safeEqual(pw || '', config.adminPassword);
  }

  const totpSecret = () => db.getMeta('totp_secret') || '';
  // 校验两步验证码并记录已用步长（同一验证码不可重复使用）
  function checkTotp(code) {
    const secret = totpSecret();
    if (!secret) return true;
    const step = verifyTotp(secret, code, Number(db.getMeta('totp_last_step') || 0));
    if (!step) return false;
    db.setMeta('totp_last_step', String(step));
    return true;
  }

  const pathOnly = (url) => String(url || '').split('?')[0];
  const isMcpAdminPath = (url) => { const p = pathOnly(url); return p === '/admin/mcp' || p.startsWith('/admin/mcp/'); };
  const isBriefingAdminPath = (url) => { const p = pathOnly(url); return p === '/admin/briefings' || p.startsWith('/admin/briefings/') || p === '/admin/mcp/briefings/sources' || p.startsWith('/admin/mcp/briefings/sources/'); };
  const isSanitizedAdminPath = (url) => isBriefingAdminPath(url) || isMcpAdminPath(url) || url.startsWith('/admin/oauth/') || url.startsWith('/admin/report-oauth/');

  // ---------- 安全响应头 ----------
  app.addHook('onSend', async (req, reply, payload) => {
    for (const [name, value] of Object.entries(BASE_SECURITY_HEADERS)) reply.header(name, value);
    const oauthConsent = req.routeOptions?.config?.briefingOAuthConsent === true;
    const oauthPage = oauthConsent || req.url.startsWith('/oauth/');
    // 授权确认页用 same-origin：跳回客户端回调时不带 Referer，而本站表单提交仍带真实 Origin；
    // no-referrer 会让浏览器提交 Origin: null，被后台同源校验拒绝。
    reply.header('Referrer-Policy', oauthConsent || isMcpAdminPath(req.url) ? 'same-origin' : oauthPage ? 'no-referrer' : 'strict-origin-when-cross-origin');
    const type = String(reply.getHeader('content-type') || '');
    if (type.startsWith('text/html')) reply.header('Content-Security-Policy', oauthConsent
      ? CSP.split('; ').filter((directive) => !directive.startsWith('form-action ')).join('; ') : CSP);
    // 后台与接口响应一律不缓存（含令牌、审核原文等敏感内容）
    const privateArea = req.url.startsWith('/admin') || req.url.startsWith('/api/') || req.url.startsWith('/internal/') || isBriefingProtocolPath(req.url);
    const internalReports = req.url.startsWith('/internal/worker/reports/');
    // 访问统计接口包括限流提前拒绝等所有响应分支都强制 no-store（路由处理函数可能尚未执行）
    const viewsEndpoint = req.routeOptions?.url === '/r/:slug/views' || req.routeOptions?.url === '/briefings/:slug/views';
    if (privateArea || viewsEndpoint) reply.header('Cache-Control', internalReports ? 'private, no-store' : 'no-store');
    // 页面（HTML 与按 Accept 协商的 Markdown）默认每次重新验证；需要更严格的路由自行设置 private, no-store
    else if ((type.startsWith('text/html') || type.startsWith('text/markdown')) && !reply.getHeader('Cache-Control')) reply.header('Cache-Control', 'no-cache');
    // 按 Accept 协商的页面：缓存须区分 HTML 与 Markdown 两种表示（保留已写入的 Cookie）
    if (req.negotiated) appendVary(reply, ['Accept']);
    // Link 响应头（RFC 8288）：公开页面声明 Markdown 表示、RSS 与 sitemap，代理无需解析 HTML 即可发现
    if (!privateArea && (type.startsWith('text/html') || type.startsWith('text/markdown'))) {
      const origin = trustedSiteOrigin(config.publicUrl);
      reply.header('Link', linkHeader([
        req.alternate,
        { href: '/feed.xml', rel: 'alternate', type: 'application/rss+xml' },
        origin ? { href: '/sitemap.xml', rel: 'sitemap' } : null,
        reply.statusCode === 200 || reply.statusCode === 304 ? req.canonical : null,
      ]));
    }
    return payload;
  });

  // 内容协商标记：negotiated 表示响应随 Accept 变化；alternate 为另一种表示的 Link（HTML 页指向 Markdown，反之亦然）
  app.decorateRequest('negotiated', false);
  app.decorateRequest('alternate', null);
  app.decorateRequest('canonical', null);
  app.decorateRequest('deepReviewCsrfOk', false);

  app.addHook('onRequest', async (req, reply) => {
    const url = req.url;
    if (assetVersionOverride !== undefined) assetVer = injectedAssetVer();
    else if (devAssets && !url.startsWith('/static/')) assetVer = computeAssetVersion();
    const isAdminArea = url.startsWith('/admin') || url.startsWith('/api/');
    // 后台与发布接口的来源白名单：不在名单内一律按不存在处理
    if (isAdminArea && allowList && !allowList.check(req.ip)) {
      return reply.code(404).type('text/plain; charset=utf-8').send('Not Found');
    }
    // 公开页面按来源限流（静态资源、健康检查与执行器内部接口除外）；搜索单独限流
    if (!isAdminArea && !isBriefingMachinePath(url) && !url.startsWith('/static/') && !url.startsWith('/internal/') && url !== '/healthz') {
      const key = clientKey(req.ip);
      if (!publicThrottle(key) || (req.query && req.query.q && !searchThrottle(key))) {
        return reply.code(429).header('Retry-After', '60').type('text/plain; charset=utf-8').send('请求过于频繁，请稍后再试');
      }
    }
    req.admin = url.startsWith('/admin') ? readSession(req) : (req.cookies[SESSION_COOKIE] ? readSession(req) : null);
  });

  app.setErrorHandler((err, req, reply) => {
    const status = err instanceof UserError ? err.status : (err.statusCode && err.statusCode < 500 ? err.statusCode : 500);
    if (status >= 500) {
      if (isBriefingMachinePath(req.url) || isSanitizedAdminPath(req.url)) {
        req.log.error({ code: 'BRIEFING_REQUEST_FAILED' }, '简报请求处理失败');
      } else req.log.error(err);
    }
    const message = status >= 500 ? '服务器内部错误，请查看日志' : (err.code === 'FST_REQ_FILE_TOO_LARGE' ? `文件超过 ${config.maxUploadMB} MB 限制` : err.message);
    if (req.url.startsWith('/api/') || req.url.startsWith('/internal/') || isBriefingMachinePath(req.url)) {
      const body = { error: message };
      // 保留显式业务错误码（如 INLINE_IMAGE_NOT_ALLOWED），供 CLI / 执行器区分失败原因并停止返工。
      if (err instanceof UserError && status < 500 && err.code) body.code = err.code;
      return reply.code(status).send(body);
    }
    if (req.admin && isBriefingAdminPath(req.url) && status < 500) {
      return sendHtml(reply, pub.messagePage({ title: '简报操作未完成', message, assetVer, isAdmin: true }), status);
    }
    const deepReviewRequest = req.admin ? parseDeepReviewActionPath(req) : null;
    if (deepReviewRequest) {
      // Deep Review 异步提交：统一 JSON 响应，不写 rs_flash、不返回 303；安全校验未通过或面板不可用时 html 降级为 null。
      if (prefersJson(req.headers.accept)) {
        req.negotiated = true;
        const html = renderDeepReviewPanelSafe(req, deepReviewRequest.reportId, {
          type: 'error', text: message, action: deepReviewRequest.action,
        });
        return reply.code(status).type('application/json; charset=utf-8').send({
          ok: false, action: deepReviewRequest.action, type: 'error', message, html,
        });
      }
      // 原生表单（无 JS）路径：仅同源且报告编号有效时写作用域 Flash，回到报告页面板内消费。
      if (status < 500 && status !== 429 && sameOrigin(req) && deepReviewRequest.reportId) {
        setFlash(reply, 'error', message, {
          scope: 'deep-review', reportId: deepReviewRequest.reportId, action: deepReviewRequest.action,
        });
        return reply.redirect(`/admin/reports/${deepReviewRequest.reportId}#deep-review`, 303);
      }
    }
    if (req.admin && req.url.startsWith('/admin') && req.method === 'POST' && status < 500 && status !== 429) {
      setFlash(reply, 'error', message);
      const back = req.headers.referer && new URL(req.headers.referer, 'http://x').pathname.startsWith('/admin') ? new URL(req.headers.referer, 'http://x').pathname : '/admin';
      return reply.redirect(back, 303);
    }
    return sendHtml(reply, pub.messagePage({ title: status >= 500 ? '出错了' : '请求无法完成', message, assetVer, isAdmin: !!req.admin }), status);
  });

  app.setNotFoundHandler(async (req, reply) => {
    await notFoundRateLimit(req, reply);
    if (req.url.startsWith('/api/') || req.url.startsWith('/internal/') || isBriefingProtocolPath(req.url)) return reply.header('Cache-Control', 'no-store').code(404).send({ error: '接口不存在' });
    // 多带尾斜杠的页面地址（如 /r/slug/）永久跳转到不带斜杠的规范地址，查询参数原样保留。
    // 只在没有路由匹配时处理，不影响已有路由；去掉斜杠后以 // 或 /\ 开头的地址不跳转，避免被当作外站地址
    if (req.method === 'GET' || req.method === 'HEAD') {
      const q = req.url.indexOf('?');
      const path = q < 0 ? req.url : req.url.slice(0, q);
      const trimmed = path.replace(/\/+$/, '');
      if (trimmed !== path && /^\/[^/\\]/.test(trimmed)) return reply.redirect(trimmed + (q < 0 ? '' : req.url.slice(q)), 301);
    }
    return sendHtml(reply, pub.messagePage({ title: '页面不存在', message: '链接可能已失效，或报告已下架。', assetVer, isAdmin: !!req.admin }), 404);
  });

  // ============================================================
  // 前台
  // ============================================================
  app.get('/', async (req, reply) => {
    const q = String(req.query.q || '').trim().slice(0, 80);
    const cat = normCategory(req.query.cat) || '';
    const tag = String(req.query.tag || '').trim().slice(0, 24);
    // 呈现方式：链接参数优先并记住选择（Cookie），默认分组呈现
    let view = req.query.view === 'flat' || req.query.view === 'group' ? req.query.view : (req.cookies.rs_view === 'flat' ? 'flat' : 'group');
    if (req.query.view === 'flat' || req.query.view === 'group') {
      reply.setCookie('rs_view', view, { path: '/', sameSite: 'lax', secure: config.secureCookies, maxAge: 365 * 24 * 3600 });
    }
    req.negotiated = true;
    if (prefersMarkdown(req.headers.accept)) {
      // Markdown 表示：与网页相同的筛选，不分页，列出全部匹配的公开报告（上限 2000）
      const all = store.listReports({ publicOnly: true, q, category: cat, tag, pageSize: 2000 });
      req.alternate = { href: req.url, rel: 'alternate', type: 'text/html' };
      return reply.type('text/markdown; charset=utf-8').send(pub.homeMarkdown({
        rows: all.rows, total: all.total, origin: trustedSiteOrigin(config.publicUrl) || '', q, cat, tag,
      }));
    }
    req.alternate = { href: req.url, rel: 'alternate', type: 'text/markdown' };
    const list = store.listFolded({ publicOnly: true, q, category: cat, tag, page: req.query.page, pageSize: 20, flat: view === 'flat' });
    const snippets = {};
    if (q) {
      for (const it of list.items) {
        for (const r of it.type === 'group' ? [it.main, ...it.attached] : [it.report]) snippets[r.id] = store.snippet(r.id, q);
      }
    }
    const feature = store.listReports({ publicOnly: true, category: 'discussion', pageSize: 1, latest: true }).rows[0] || null;
    return sendHtml(reply, pub.homePage({
      list, tags: store.publicTags(cat), q, cat, tag, snippets, counts: store.publicCounts(), feature, view,
      isAdmin: !!req.admin, assetVer,
    }));
  });

  app.get('/about', async (req, reply) => {
    const { active, inventory } = discussionModels.info();
    const catalogName = (runner, model) => inventory?.providers?.[runner]?.models?.find((m) => m.id === model)?.name || '';
    const modelNames = Object.fromEntries((active.rows || []).map((row) => [row.id,
      catalogName(row.provider, row.model)]));
    if (active.protocol === 2 && active.bindings) {
      for (const [id, ref] of [['host', active.host?.bindingRef], ['final-review', active.finalReview?.bindingRef]]) {
        const binding = ref ? active.bindings[ref] : null;
        if (binding) modelNames[id] = catalogName(binding.runnerType, binding.modelId) || binding.modelId || '';
      }
    }
    return sendHtml(reply, pub.aboutPage({ counts: store.publicCounts(), isAdmin: !!req.admin, assetVer, modelConfig: active, modelNames }));
  });

  // 报告解读待审通知：MCP 与站内翻译解读共用同一通道
  const reportPendingNotifier = createReportMcpPendingNotifier({ db, config, pusher, mailer, log: app.log });
  // 议题：前台申请与查看、后台审批与上架、执行器内部接口
  const deepReviews = createDeepReviews(db, config.deepReview, deepReviewFetch, store.audit.bind(store));

  function parsePositiveReportId(value) {
    const text = typeof value === 'number' ? String(value) : value;
    if (typeof text !== 'string' || !/^\d+$/.test(text)) return null;
    const n = Number(text);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }

  // 解析后台 Deep Review 动作 POST 路径（错误处理器与路由守卫共用）。
  function parseDeepReviewActionPath(req) {
    if (!req || req.method !== 'POST') return null;
    const match = pathOnly(req.url).match(/^\/admin\/reports\/([^/]+)\/deep-review\/([^/]+)$/);
    if (!match) return null;
    let rawId;
    let action;
    try {
      rawId = decodeURIComponent(match[1]);
      action = decodeURIComponent(match[2]);
    } catch {
      return null;
    }
    return { reportId: parsePositiveReportId(rawId), action };
  }

  function isDeepReviewActionPost(req) {
    return Boolean(parseDeepReviewActionPath(req));
  }

  // Deep Review 异步响应需同时满足已认证、同源与 CSRF 校验；解析期错误以 X-CSRF-Token 请求头核验会话绑定令牌。
  function hasVerifiedDeepReviewSecurity(req) {
    if (!req || !req.admin) return false;
    if (!sameOrigin(req)) return false;
    if (req.deepReviewCsrfOk === true) return true;
    const header = req.headers && req.headers['x-csrf-token'];
    const token = Array.isArray(header) ? header[0] : header;
    return safeEqual(String(token || ''), req.admin.csrf);
  }

  // 以服务端 deepReviewPanel() 为唯一渲染源生成最新面板片段；任何安全校验/读取/渲染异常均保守返回 null。
  function renderDeepReviewPanelSafe(req, reportId, feedback) {
    try {
      if (!hasVerifiedDeepReviewSecurity(req)) return null;
      const id = parsePositiveReportId(reportId);
      if (!id) return null;
      const report = store.getReport(id);
      if (!report) return null;
      const rows = deepReviews.list(report.id);
      if (!rows) return null;
      const versions = store.listVersions(report.id);
      const html = String(adm.deepReviewPanel(report, versions, rows, deepReviews.paidKey, req.admin.csrf, feedback) || '').trim();
      return html || null;
    } catch {
      return null;
    }
  }
  const topicRoutes = createTopicRoutes({
    deepReviews,
    config, store, topics, discussionModels, workerPreflight, signer, mailer, pusher, sendHtml, sameOrigin, setFlash, baseUrl, cookieOpts, ctx,
    assetVer: () => assetVer, notFound: (reply, req) => notFound(reply, req), messagePage: pub.messagePage, log: app.log,
    onReportChanged: (id) => reportChanged(id),
    reportPendingNotifier,
    // 从科技资讯条目发起议题：只解析已上架简报的当前公开版本
    briefingTopicDraft: (slug, item, opts) => {
      const b = briefings.getBySlug(slug, { publicOnly: true });
      return b && b.status === 'published' && b.current_version ? topicDraft(b, item, opts) : null;
    },
    // 翻译解读：服务端只从已上架简报条目的原文链接权威解析，不开放自由输入 URL
    briefingInterpretationDraft: (slug, item, opts) => {
      const b = briefings.getBySlug(slug, { publicOnly: true });
      return b && b.status === 'published' && b.current_version ? interpretationDraft(b, item, opts) : null;
    },
  });
  topicRoutes.registerPublic(app);
  topicRoutes.registerWorker(app);

  // 报告更新订阅：前台订阅与退订、后台订阅者管理；发信循环由 server.js 定时调用
  const subRoutes = createSubscriptionRoutes({
    config, store, subs: subscriptions, mailer, sendHtml, sameOrigin, setFlash,
    assetVer: () => assetVer, notFound: (reply, req) => notFound(reply, req), log: app.log,
  });
  subRoutes.registerPublic(app);
  app.decorate('subscriptionRoutes', subRoutes);
  // 报告版本或可见范围变化后调用：可见的新版本按规则为订阅者入队（失败由定时补查兜底）
  const reportChanged = (id) => subRoutes.onReportChanged(id);

  const briefingRoutes = createBriefingRoutes({ briefings, config, ctx, sendHtml, cloudflareCache, cloudflareViews,
    actor: (req) => req.admin.user, assetVer: () => assetVer, isAdmin: (req) => !!req.admin, topicsOpen: () => topicRoutes.submitOpen, setFlash });
  briefingRoutes.registerPublic(app);
  registerBriefingIngest(app, { briefings, oauth: briefingOAuth, config, log: app.log,
    onPendingReview: createBriefingPendingNotifier({ db, config, briefings, pusher, mailer, log: app.log }) });
  registerBriefingOAuth(app, { oauth: briefingOAuth, reportOauth: reportOAuth, briefings, config, sendHtml });
  // 报告发布 MCP（/mcp/reports）：通用服务 + 分类工具注册表（本期仅报告解读）
  registerReportMcp(app, { oauth: reportOAuth, store, config, log: app.log,
    onPendingReview: reportPendingNotifier,
    onPublished: reportChanged });

  // 访问控制：未上架仅管理员可见；私密需口令；管理员会话下的报告内容一律不进入共享缓存
  function resolveReport(req, reply) {
    const report = store.getReportBySlug(req.params.slug);
    if (!report || !report.current_version_id) return { stop: true };
    if (report.status !== 'published' && !req.admin) return { stop: true };
    if (req.admin || report.visibility === 'private' || report.status !== 'published') reply.header('Cache-Control', PRIVATE_NO_STORE);
    if (report.visibility === 'private' && !req.admin && !isUnlocked(req, report)) {
      sendHtml(reply, pub.unlockPage({ report, assetVer }));
      return { stop: true, handled: true };
    }
    return { report };
  }

  function notFound(reply, req) {
    return sendHtml(reply, pub.messagePage({ title: '页面不存在', message: '链接可能已失效，或报告已下架。', assetVer, isAdmin: !!req.admin }), 404);
  }

  // 内容路由专用 404：不改变其他页面共用的 notFound，确保内容页的未找到/未公开分支不进入共享缓存
  function contentNotFound(reply, req) {
    reply.header('Cache-Control', PRIVATE_NO_STORE);
    return notFound(reply, req);
  }

  function setNoStore(reply) {
    const existing = String(reply.getHeader('Cache-Control') || '');
    if (!/(?:^|,)\s*(?:private|no-store)\b/i.test(existing)) reply.header('Cache-Control', NO_STORE);
  }

  // 报告页的关联分组信息：组内只列读者可见的报告（管理员预览时列全部）
  function groupContext(report, isAdmin) {
    if (!report.group_id) return {};
    const group = store.getGroup(report.group_id);
    if (!group) return {};
    const members = store.groupMembers(group.id, { publicOnly: !isAdmin });
    if (!members.length) return {};
    return members.length > 1 || isAdmin ? { group, members, primaryId: store.pickPrimary(group, members).id } : {};
  }

  app.get('/g/:slug', async (req, reply) => {
    const group = store.getGroup(String(req.params.slug));
    if (!group || /^\d+$/.test(String(req.params.slug))) return notFound(reply, req);
    const members = store.groupMembers(group.id, { publicOnly: !req.admin });
    if (!members.length && !req.admin) return notFound(reply, req);
    // 管理员看到的组内报告含未上架与私密报告：不得进入任何共享缓存
    if (req.admin) reply.header('Cache-Control', 'private, no-store');
    req.negotiated = true;
    if (prefersMarkdown(req.headers.accept)) {
      req.alternate = { href: req.url, rel: 'alternate', type: 'text/html' };
      return reply.type('text/markdown; charset=utf-8').send(pub.groupMarkdown({ group, members, origin: trustedSiteOrigin(config.publicUrl) || '' }));
    }
    req.alternate = { href: req.url, rel: 'alternate', type: 'text/markdown' };
    return sendHtml(reply, pub.groupPage({ group, members, primaryId: members.length ? store.pickPrimary(group, members).id : null, isAdmin: !!req.admin, assetVer }));
  });

  // 短链接：302 跳到报告的规范地址，访问控制（私密口令等）仍由 /r/:slug 处理。
  // 不用 301 且不缓存：修改链接标识后，已分享的短链接跳到新地址。
  // 未上架、已下架的报告对读者直接 404，不经跳转地址暴露链接标识
  app.get('/s/:code', async (req, reply) => {
    const report = store.getReportByShortCode(req.params.code);
    if (!report || !report.current_version_id || (report.status !== 'published' && !req.admin)) return notFound(reply, req);
    reply.header('Cache-Control', 'private, no-store');
    return reply.redirect(`/r/${encodeURIComponent(report.slug)}`, 302);
  });

  app.get('/r/:slug', async (req, reply) => {
    const r = resolveReport(req, reply);
    if (r.handled) return reply;
    if (r.stop) return contentNotFound(reply, req);
    const version = store.getVersionById(r.report.current_version_id);
    const md = `/r/${encodeURIComponent(r.report.slug)}/raw.md`;
    if (negotiateReport(req, md)) return sendMarkdown(req, reply, r.report, version, { inline: true });
    return sendPublicCacheable(reply, req, {
      contentType: 'text/html; charset=utf-8',
      body: pub.reportPage({
        report: r.report, version, versions: store.publicVersions(r.report.id), isAdmin: !!req.admin,
        isHistory: false, canDownload: true, assetVer, ...groupContext(r.report, !!req.admin),
        hiddenSections: req.admin ? hiddenOf(version) : [], subscribe: subRoutes.boxState(req, r.report, false),
        pageViewsEnabled: cloudflareViews.isEnabled(),
      }),
    });
  });

  // 公开内容页访问次数只读接口：不在 /api/ 前缀下，不走 ADMIN_ALLOWED_IPS 白名单，仅放行公开当前版本对象。
  app.get('/r/:slug/views', async (req, reply) => {
    reply.header('Cache-Control', NO_STORE);
    if (!cloudflareViews.isEnabled()) return reply.code(404).send({ error: 'Not Found' });
    const report = store.getReportBySlug(req.params.slug);
    if (!report || report.current_version_id == null || report.status !== 'published' || report.visibility !== 'public') {
      return reply.code(404).send({ error: 'Not Found' });
    }
    try {
      const canonicalPath = `/r/${encodeURIComponent(String(report.slug ?? ''))}`;
      const result = await cloudflareViews.getPageViews(canonicalPath);
      if (result && result.ok === true) {
        return reply.code(200).send({ available: true, today: result.today, last30: result.last30 });
      }
    } catch {
      req.log.warn({ code: 'CLOUDFLARE_VIEWS_ENDPOINT_FAILED', path: '/r/:slug/views' }, 'Cloudflare 访问统计接口异常');
    }
    return reply.code(200).send({ available: false });
  });

  app.get('/r/:slug/v/:seq', async (req, reply) => {
    const r = resolveReport(req, reply);
    if (r.handled) return reply;
    if (r.stop) return contentNotFound(reply, req);
    const version = store.getVersion(r.report.id, req.params.seq);
    if (!version) return contentNotFound(reply, req);
    if (version.id === r.report.current_version_id) {
      setNoStore(reply);
      return reply.redirect(`/r/${encodeURIComponent(r.report.slug)}`);
    }
    if (!version.public_visible && !req.admin) return contentNotFound(reply, req);
    // 未向读者公开的历史版本只有管理员可见：不得进入任何共享缓存
    if (!version.public_visible) reply.header('Cache-Control', PRIVATE_NO_STORE);
    if (negotiateReport(req, `/r/${encodeURIComponent(r.report.slug)}/v/${version.seq}/raw.md`)) {
      return sendMarkdown(req, reply, r.report, version, { inline: true });
    }
    return sendPublicCacheable(reply, req, {
      contentType: 'text/html; charset=utf-8',
      body: pub.reportPage({
        report: r.report, version, versions: store.publicVersions(r.report.id), isAdmin: !!req.admin,
        isHistory: true, canDownload: true, assetVer, ...groupContext(r.report, !!req.admin),
        hiddenSections: req.admin ? hiddenOf(version) : [],
      }),
    });
  });

  // 版本记录的前台已隐藏章节（管理员提示用）
  function hiddenOf(version) {
    try { const v = JSON.parse(version.hidden_sections || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
  }

  // 报告页按 Accept 协商：Markdown 请求返回报告原文；HTML 页面以 Link 声明对应的 raw.md
  function negotiateReport(req, rawPath) {
    req.negotiated = true;
    if (prefersMarkdown(req.headers.accept)) {
      req.alternate = { href: req.url, rel: 'alternate', type: 'text/html' };
      return true;
    }
    req.alternate = { href: rawPath, rel: 'alternate', type: 'text/markdown' };
    return false;
  }

  // Markdown 末尾的站点声明：只依赖可信站点配置与报告 slug，不含动态年份等每请求变化字段，保证缓存与 ETag 稳定
  function markdownNotice(report) {
    const source = canonicalUrl(config.publicUrl, `/r/${encodeURIComponent(report.slug)}`);
    const siteName = plainText(config.siteTitle)
      .replace(/[#`*_~[\]<>\\|]/g, ' ')
      .replace(/\s+/g, ' ').trim().slice(0, 120) || '本站';
    const lines = [];
    if (source) lines.push(`> 来源：${source}`, '>');
    lines.push(`> 版权声明：© ${siteName} 版权所有。`);
    return lines.join('\n');
  }

  // 保留原始正文逐字节不变，仅在末尾按需补足换行后追加分隔线与声明：
  // 分隔线前始终为空行，避免原文末行被 CommonMark 解析为 Setext 标题；声明不使用 Markdown 标题。
  function withMarkdownNotice(content, report) {
    const original = String(content ?? '');
    const gap = markdownGap(original);
    return `${original}${gap}---\n\n${markdownNotice(report)}\n`;
  }

  // 报告原文：下载接口作为附件，内容协商时内联返回。私密、未上架或管理员响应已由 resolveReport 设为 private, no-store，不得被覆盖
  function sendMarkdown(req, reply, report, version, { inline = false } = {}) {
    // 紧急禁图期间，包含内联图的历史/当前原文也不得经下载或内容协商绕过缓存禁图。
    const policy = store.inlineImagePolicy();
    if (!policy.enabled && inspectMarkdownInlineImages(version.content, { firstOnly: true }).hasImages) {
      setNoStore(reply);
      return reply.code(503).type('text/plain; charset=utf-8').send('内联图片功能已停用，含内联图片的原文暂不可下载');
    }
    const name = `${report.slug}${version.label ? '-' + version.label : ''}.md`;
    reply.type('text/markdown; charset=utf-8');
    if (!inline) reply.header('Content-Disposition', `attachment; filename="report.md"; filename*=UTF-8''${encodeURIComponent(name)}`);
    return sendPublicCacheable(reply, req, {
      contentType: 'text/markdown; charset=utf-8',
      body: withMarkdownNotice(version.content, report),
    });
  }

  app.get('/r/:slug/raw.md', async (req, reply) => {
    const r = resolveReport(req, reply);
    if (r.handled) return reply;
    if (r.stop) return contentNotFound(reply, req);
    if (r.report.status === 'published' && r.report.visibility === 'public') {
      const href = canonicalUrl(config.publicUrl, `/r/${encodeURIComponent(r.report.slug)}`);
      if (href) req.canonical = { href, rel: 'canonical' };
    }
    return sendMarkdown(req, reply, r.report, store.getVersionById(r.report.current_version_id));
  });

  app.get('/r/:slug/v/:seq/raw.md', async (req, reply) => {
    const r = resolveReport(req, reply);
    if (r.handled) return reply;
    if (r.stop) return contentNotFound(reply, req);
    const version = store.getVersion(r.report.id, req.params.seq);
    if (!version || (!version.public_visible && !req.admin && version.id !== r.report.current_version_id)) {
      return contentNotFound(reply, req);
    }
    if (!version.public_visible && version.id !== r.report.current_version_id) reply.header('Cache-Control', PRIVATE_NO_STORE);
    return sendMarkdown(req, reply, r.report, version);
  });

  app.post('/r/:slug/unlock', async (req, reply) => {
    const report = store.getReportBySlug(req.params.slug);
    if (!report || report.status !== 'published' || report.visibility !== 'private') return notFound(reply, req);
    reply.header('Cache-Control', 'private, no-store');
    if (!sameOrigin(req)) return sendHtml(reply, pub.unlockPage({ report, error: '来源校验失败，请刷新页面后重试。', assetVer }), 403);
    const key = `${clientKey(req.ip)}#${report.id}`;
    const rkey = `report#${report.id}`;
    if (unlockLimiter.blocked(key) || unlockReportLimiter.blocked(rkey)) {
      return sendHtml(reply, pub.unlockPage({ report, error: '尝试次数过多，请稍后再试。', assetVer }), 429);
    }
    const pw = String((req.body && req.body.password) || '').slice(0, 256);
    if (!report.password_hash || !verifyPassword(pw, report.password_hash)) {
      unlockLimiter.fail(key);
      unlockReportLimiter.fail(rkey);
      if (unlockReportLimiter.count(rkey) === 60) store.audit('system', 'unlock.locked', report.slug, '私密报告 1 小时内口令错误达 60 次，暂停解锁');
      return sendHtml(reply, pub.unlockPage({ report, error: '口令不正确。', assetVer }), 401);
    }
    unlockLimiter.reset(key);
    reply.setCookie(`rs_u${report.id}`, signer.seal('unlock', { r: report.id, h: unlockValue(report) }, UNLOCK_TTL), cookieOpts(UNLOCK_TTL));
    return reply.redirect(`/r/${encodeURIComponent(report.slug)}`, 303);
  });

  app.get('/feed.xml', async (req, reply) => {
    const list = store.listReports({ publicOnly: true, pageSize: 50 });
    return reply.type('application/rss+xml; charset=utf-8').header('Cache-Control', 'public, max-age=600')
      .send(pub.rssFeed({ rows: list.rows, baseUrl: baseUrl(req) }));
  });

  // sitemap 与 robots 中的绝对地址只取显式配置的 PUBLIC_URL，不按请求 Host 拼接：两者可被缓存，
  // 不能让伪造的主机名进入缓存内容。未配置有效地址时不提供 sitemap，robots 也不引用它
  app.get('/sitemap.xml', async (req, reply) => {
    const origin = trustedSiteOrigin(config.publicUrl);
    if (!origin) return notFound(reply, req);
    const { reports, groups } = store.sitemapEntries();
    // 分组页拒绝纯数字标识（与按编号查找冲突），这类分组不列入
    return reply.type('application/xml; charset=utf-8').header('Cache-Control', 'public, max-age=600').send(pub.sitemapXml({
      origin, lastUpdated: store.publicCounts().lastUpdated, reports, briefings: briefings.sitemapEntries(),
      groups: groups.filter((g) => g.slug && !/^\d+$/.test(g.slug)),
    }));
  });

  // 显式缓存 10 分钟（与 sitemap、RSS 一致）：CDN 默认按静态 .txt 缓存数小时，修改后迟迟不生效
  app.get('/robots.txt', async (req, reply) => reply.type('text/plain; charset=utf-8').header('Cache-Control', 'public, max-age=600')
    .send(robotsTxt({ origin: trustedSiteOrigin(config.publicUrl) })));

  // 微信域名校验文件：平台要求必须位于站点根路径，内容精确比对；禁止缓存，避免代理保留旧值
  app.get('/57b81101cfaf6b39824afbd257ca6711.txt', async (req, reply) =>
    reply.type('text/plain; charset=utf-8').header('Cache-Control', 'no-store')
      .send(readFileSync(join(PUBLIC_DIR, '57b81101cfaf6b39824afbd257ca6711.txt'), 'utf8')));

  // 健康检查不暴露版本信息
  app.get('/healthz', async () => {
    db.get('SELECT 1 AS ok');
    return { ok: true };
  });

  // ============================================================
  // 后台
  // ============================================================
  app.get('/admin/login', async (req, reply) => {
    if (req.admin) return reply.redirect('/admin');
    const configured = !!(db.getMeta('admin_password_hash') || config.adminPassword);
    return sendHtml(reply, adm.loginPage({
      next: safeNext(req.query.next), assetVer, totp: !!totpSecret(),
      error: configured ? null : '尚未配置管理员密码：请在服务器 .env 中设置 ADMIN_PASSWORD 后重启服务。',
    }));
  });

  app.post('/admin/login', async (req, reply) => {
    const ip = req.ip;
    const key = clientKey(ip);
    const b = req.body || {};
    const totp = !!totpSecret();
    const next = safeNext(b.next);
    if (!sameOrigin(req)) return sendHtml(reply, adm.loginPage({ error: '来源校验失败，请刷新页面后重试。', next, totp, assetVer }), 403);
    if (loginLimiter.blocked(key)) {
      return sendHtml(reply, adm.loginPage({ error: '失败次数过多，请 15 分钟后再试。', next, totp, assetVer }), 429);
    }
    const okPw = checkAdminPassword(String(b.username || '').slice(0, 64), String(b.password || '').slice(0, 256));
    const okCode = okPw && checkTotp(b.code);
    if (!okPw || !okCode) {
      loginLimiter.fail(key);
      store.audit(String(b.username || '?').slice(0, 40), okPw ? 'login.fail.2fa' : 'login.fail', ip);
      return sendHtml(reply, adm.loginPage({ error: okPw ? '验证码不正确或已使用。' : '用户名或密码不正确。', next, totp, assetVer }), 401);
    }
    loginLimiter.reset(key);
    startSession(req, reply, config.adminUser);
    store.audit(config.adminUser, 'login.ok', ip);
    return reply.redirect(next, 303);
  });

  // 后台鉴权 + CSRF 校验
  app.register(async (admin) => {
    admin.addHook('preHandler', async (req, reply) => {
      if (!req.admin) {
        if (req.method === 'GET') return reply.redirect(`/admin/login?next=${encodeURIComponent(req.url)}`);
        return reply.code(401).type('text/plain; charset=utf-8').send('登录已过期，请重新登录');
      }
      if (req.method === 'POST') {
        if (!sameOrigin(req)) return reply.code(403).type('text/plain; charset=utf-8').send('来源校验失败');
        const token = (req.body && req.body._csrf) || req.headers['x-csrf-token'];
        if (!req.isMultipart()) {
          if (!safeEqual(String(token || ''), req.admin.csrf)) {
            return reply.code(403).type('text/plain; charset=utf-8').send('表单已过期，请刷新页面后重试');
          }
          req.deepReviewCsrfOk = true;
        }
      }
    });

    const actor = (req) => req.admin.user;
    const redirectBack = (reply, url) => reply.redirect(url, 303);

    admin.post('/admin/settings/discussion-models', async (req, reply) => {
      discussionModels.save(req.body || {}, actor(req));
      setFlash(reply, 'ok', '模型配置已保存，等待执行器空闲后校验；通过后对新议题生效。');
      return redirectBack(reply, '/admin/settings#discussion-models');
    });
    admin.post('/admin/settings/discussion-models/reset', async (req, reply) => {
      discussionModels.save(req.body || {}, actor(req), { reset: true });
      setFlash(reply, 'ok', '默认配置已送交校验，通过后对新议题生效。');
      return redirectBack(reply, '/admin/settings#discussion-models');
    });
    admin.post('/admin/settings/discussion-models/refresh', async (req, reply) => {
      discussionModels.refresh(actor(req));
      setFlash(reply, 'ok', '已请求执行器刷新模型目录与账号信息。');
      return redirectBack(reply, '/admin/settings#discussion-models');
    });
    topicRoutes.registerAdmin(admin);
    subRoutes.registerAdmin(admin);
    briefingRoutes.registerAdmin(admin);
    registerBriefingOAuthAdmin(admin, { oauth: briefingOAuth, reportOauth: reportOAuth, briefings, ctx, sendHtml, totpSecret, checkTotp });
    registerMcpAdmin(admin, { oauth: briefingOAuth, reportOauth: reportOAuth, briefings, store, ctx, sendHtml, totpSecret, checkTotp, tx: (fn) => db.tx(fn) });

    admin.post('/admin/logout', async (req, reply) => {
      store.deleteSession(req.admin.sid);
      clearSessionCookie(reply);
      store.audit(actor(req), 'logout');
      return redirectBack(reply, '/admin/login');
    });

    // ----- 报告 -----
    admin.get('/admin', async (req, reply) => {
      const status = ['published', 'unpublished', 'draft'].includes(req.query.status) ? req.query.status : '';
      const q = String(req.query.q || '').trim().slice(0, 80);
      const pageSize = adm.normalizeAdminReportPageSize(req.query.pageSize);
      const list = store.listReports({ status, q, page: req.query.page, pageSize });
      const reviews = topics.latestReviews(list.rows.map((r) => r.id));
      list.rows = list.rows.map((r) => ({ ...r, review: reviews.get(r.id) }));
      return sendHtml(reply, adm.dashboardPage({ list, stats: store.stats(), filter: status, q, ...ctx(req, reply) }));
    });

    async function rejectDeepReviewMultipart(req, reply) {
      if (!req.isMultipart()) return;
      if (!prefersJson(req.headers.accept)) return rejectMultipart(req, reply);
      req.negotiated = true;
      const action = String(req.params.action || '');
      const reportId = parsePositiveReportId(req.params.id);
      const message = '该操作仅接受普通表单提交，不支持文件上传';
      const html = renderDeepReviewPanelSafe(req, reportId, { type: 'error', text: message, action });
      return reply.code(415).type('application/json; charset=utf-8').send({
        ok: false, action, type: 'error', message, html,
      });
    }

    admin.post('/admin/reports/:id/deep-review/:action', { bodyLimit: 16384, preHandler: rejectDeepReviewMultipart }, async (req, reply) => {
      const action = String(req.params.action || '');
      const reportId = parsePositiveReportId(req.params.id);
      const back = `/admin/reports/${Number(req.params.id)}#deep-review`;
      const ajax = prefersJson(req.headers.accept);
      if (ajax) req.negotiated = true;
      // 结果只绑定当前报告面板；面板未渲染、跨报告/跨页消费时由视图回退到顶部全局 Flash。
      const target = reportId ? { scope: 'deep-review', reportId, action } : null;
      try {
        const message = await deepReviews.run(req.params.id, action, req.body || {}, actor(req));
        if (ajax) {
          // 异步响应永不写 rs_flash/不返回 303；复用同一面板渲染源并刷新 requestId。
          const html = renderDeepReviewPanelSafe(req, reportId, { type: 'ok', text: message, action });
          return reply.code(200).type('application/json; charset=utf-8').send({
            ok: true, action, type: 'ok', message, html,
          });
        }
        setFlash(reply, 'ok', message, target);
        return reply.redirect(back, 303);
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        if (ajax) {
          const html = renderDeepReviewPanelSafe(req, reportId, { type: 'error', text: error.message, action });
          return reply.code(error.status || 500).type('application/json; charset=utf-8').send({
            ok: false, action, type: 'error', message: error.message, html,
          });
        }
        // 后台表单错误走作用域 Flash 回跳到报告页面板内，重新渲染带新 requestId 的外审表单，避免返回旧表单重提。
        // 登录、CSRF 与 multipart 校验在路由前直接返回 401/403/415。
        setFlash(reply, 'error', error.message, target);
        return reply.redirect(back, 303);
      }
    });

    admin.get('/admin/reports/:id', async (req, reply) => {
      const report = store.getReport(req.params.id);
      if (!report) return notFound(reply, req);
      return sendHtml(reply, adm.reportAdminPage({
        deepReviews: deepReviews.list(report.id), paidKey: deepReviews.paidKey,
        report, review: topics.latestReviews([report.id]).get(report.id), versions: store.listVersions(report.id), groups: store.listGroups(),
        group: report.group_id ? store.getGroup(report.group_id) : null,
        subscribers: { list: subscriptions.listForReport(report.id), stats: subscriptions.reportStats(report.id) }, ...ctx(req, reply),
      }));
    });

    admin.post('/admin/reports/:id', async (req, reply) => {
      const b = req.body || {};
      const r = store.updateReport(req.params.id, {
        title: b.title, summary: b.summary, category: b.category, tags: b.tags, slug: b.slug,
        visibility: b.visibility, pinned: b.pinned === '1', password: b.password ? String(b.password) : undefined,
        clearPassword: b.clear_password === '1',
      }, actor(req));
      // 已上架的议题报告由私密改为公开时，通知议题提交人；订阅者按当前公开版本处理
      if (r.status === 'published') topicRoutes.afterPublish(r.id, req);
      reportChanged(r.id);
      setFlash(reply, r.visibility === 'private' && !r.password_hash ? 'warn' : 'ok',
        r.visibility === 'private' && !r.password_hash ? '已保存。私密报告尚未设置访问口令，读者暂时无法访问。' : '已保存');
      return redirectBack(reply, `/admin/reports/${r.id}`);
    });

    admin.post('/admin/reports/:id/purge-cache', { bodyLimit: 16384, preHandler: rejectMultipart }, async (req, reply) => {
      const report = store.getReport(req.params.id);
      if (!report) return notFound(reply, req);
      const res = await cloudflareCache.purgeManualReport(report, actor(req));
      setFlash(reply, res.flashType || (res.ok ? 'ok' : 'error'), res.flashText || '');
      return redirectBack(reply, `/admin/reports/${report.id}`);
    });

    admin.post('/admin/reports/auto-tag', async (req, reply) => {
      const r = store.autoTagReports(actor(req));
      const message = r.updated
        ? `已为 ${r.updated} 篇报告补充标签，可在各报告详情中调整`
        : r.scanned
          ? `扫描了 ${r.scanned} 篇无标签报告，未匹配到建议标签；可在报告详情中手动补充`
          : '没有需要补充标签的报告';
      setFlash(reply, r.updated || !r.scanned ? 'ok' : 'warn', message);
      return redirectBack(reply, '/admin');
    });

    admin.post('/admin/reports/:id/status', async (req, reply) => {
      const r = store.setStatus(req.params.id, req.body.status, actor(req));
      if (r.status === 'published') topicRoutes.afterPublish(r.id, req);
      reportChanged(r.id);
      setFlash(reply, 'ok', r.status === 'published' ? `已上架：${r.title}` : `已下架：${r.title}`);
      const ref = req.headers.referer ? new URL(req.headers.referer, 'http://x') : null;
      return redirectBack(reply, ref && ref.pathname.startsWith('/admin') ? ref.pathname + ref.search : '/admin');
    });

    admin.post('/admin/reports/:id/hot', { bodyLimit: 16384, preHandler: rejectMultipart }, async (req, reply) => {
      const b = req.body || {};
      const back = resolveAdminListReturnTo(req, b);
      if (b.hot !== '1' && b.hot !== '0') {
        setFlash(reply, 'error', '无效的热点标记参数');
        return redirectBack(reply, back);
      }
      try {
        const r = store.setHot(req.params.id, b.hot === '1', actor(req));
        setFlash(reply, 'ok', b.hot === '1' ? `已标记热点：${r.title}` : `已取消热点：${r.title}`);
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        setFlash(reply, 'error', e.message);
      }
      return redirectBack(reply, back);
    });

    admin.post('/admin/reports/:id/group', async (req, reply) => {
      const b = req.body || {};
      store.setReportGroup(req.params.id, b.group_id ? Number(b.group_id) : null, b.group_order, actor(req), { primary: b.primary === '1' });
      setFlash(reply, 'ok', b.group_id ? (b.primary === '1' ? '已加入分组并设为主报告' : '已保存分组设置') : '已移出分组');
      return redirectBack(reply, `/admin/reports/${req.params.id}`);
    });

    // ----- 报告类型 -----
    admin.get('/admin/categories', async (req, reply) => sendHtml(reply, adm.categoriesPage({ cats: store.listCategories(), ...ctx(req, reply) })));
    admin.post('/admin/categories', async (req, reply) => {
      store.saveCategory({ ...(req.body || {}), isNew: true }, actor(req));
      setFlash(reply, 'ok', `已新增类型：${req.body.name}`);
      return redirectBack(reply, '/admin/categories');
    });
    admin.post('/admin/categories/:key', async (req, reply) => {
      store.saveCategory({ ...(req.body || {}), key: req.params.key }, actor(req));
      setFlash(reply, 'ok', '已保存');
      return redirectBack(reply, '/admin/categories');
    });
    admin.post('/admin/categories/:key/delete', async (req, reply) => {
      store.deleteCategory(req.params.key, actor(req));
      setFlash(reply, 'ok', '已删除');
      return redirectBack(reply, '/admin/categories');
    });

    // ----- 关联分组 -----
    admin.get('/admin/groups', async (req, reply) => sendHtml(reply, adm.groupsPage({ groups: store.listGroups(), ...ctx(req, reply) })));
    admin.post('/admin/groups', async (req, reply) => {
      const id = store.saveGroup(req.body || {}, actor(req));
      setFlash(reply, 'ok', '分组已创建，请添加报告');
      return redirectBack(reply, `/admin/groups/${id}`);
    });
    admin.get('/admin/groups/:id', async (req, reply) => {
      const group = store.getGroup(Number(req.params.id));
      if (!group) return notFound(reply, req);
      const members = store.groupMembers(group.id);
      const candidates = store.groupCandidates(group.id);
      const primaryId = members.length ? store.pickPrimary(group, members).id : null;
      return sendHtml(reply, adm.groupEditPage({ group, members, candidates, primaryId, ...ctx(req, reply) }));
    });
    admin.post('/admin/groups/:id', async (req, reply) => {
      store.saveGroup({ ...(req.body || {}), id: req.params.id }, actor(req));
      setFlash(reply, 'ok', '已保存');
      return redirectBack(reply, `/admin/groups/${req.params.id}`);
    });
    admin.post('/admin/groups/:id/add', async (req, reply) => {
      if (!req.body.report_id) throw new UserError('请选择报告');
      store.setReportGroup(Number(req.body.report_id), Number(req.params.id), null, actor(req));
      setFlash(reply, 'ok', '已加入分组');
      return redirectBack(reply, `/admin/groups/${req.params.id}`);
    });
    admin.post('/admin/groups/:id/order', async (req, reply) => {
      const orders = {};
      for (const [k, v] of Object.entries(req.body || {})) if (k.startsWith('o:')) orders[k.slice(2)] = v;
      store.reorderGroup(Number(req.params.id), orders, actor(req), req.body.primary ? Number(req.body.primary) : null);
      setFlash(reply, 'ok', '顺序与主报告已保存');
      return redirectBack(reply, `/admin/groups/${req.params.id}`);
    });
    admin.post('/admin/groups/:id/remove/:rid', async (req, reply) => {
      store.setReportGroup(Number(req.params.rid), null, null, actor(req));
      setFlash(reply, 'ok', '已移出分组');
      return redirectBack(reply, `/admin/groups/${req.params.id}`);
    });
    admin.post('/admin/groups/:id/delete', async (req, reply) => {
      store.deleteGroup(Number(req.params.id), actor(req));
      setFlash(reply, 'ok', '分组已删除，组内报告已恢复独立展示');
      return redirectBack(reply, '/admin/groups');
    });

    admin.post('/admin/reports/:id/delete', async (req, reply) => {
      const r = store.getReport(req.params.id);
      store.deleteReport(req.params.id, actor(req));
      setFlash(reply, 'ok', `已删除：${r ? r.title : ''}`);
      return redirectBack(reply, '/admin');
    });

    admin.get('/admin/reports/:id/diff', async (req, reply) => {
      const report = store.getReport(req.params.id);
      if (!report) return notFound(reply, req);
      const from = store.getVersion(report.id, req.query.from);
      const to = store.getVersion(report.id, req.query.to);
      if (!from || !to) throw new UserError('请选择两个存在的版本', 404);
      const { rows, stat } = lineDiff(from.content, to.content);
      return sendHtml(reply, adm.diffPage({ report, from, to, rows, stat, ...ctx(req, reply) }));
    });

    // ----- 版本 -----
    admin.post('/admin/versions/:id/visibility', async (req, reply) => {
      const v = store.getVersionById(req.params.id);
      store.setVersionVisible(req.params.id, req.body.visible === '1', actor(req));
      setFlash(reply, 'ok', req.body.visible === '1' ? `r${v.seq} 已对读者公开` : `r${v.seq} 已对读者隐藏`);
      return redirectBack(reply, `/admin/reports/${v.report_id}`);
    });

    admin.post('/admin/versions/:id/restore', async (req, reply) => {
      const v = store.getVersionById(req.params.id);
      const nv = store.restoreVersion(req.params.id, actor(req));
      setFlash(reply, 'ok', `已将 r${v.seq} 的内容恢复为新版本 r${nv.seq}${nv.strippedImages ? `；已剥离 ${nv.strippedImages} 处遗留内联图片` : ''}`);
      return redirectBack(reply, `/admin/reports/${v.report_id}`);
    });

    admin.post('/admin/versions/:id/delete', async (req, reply) => {
      const v = store.getVersionById(req.params.id);
      if (!v) throw new UserError('版本不存在', 404);
      store.deleteVersion(req.params.id, actor(req));
      setFlash(reply, 'ok', v.staged ? `已丢弃暂存版本 r${v.seq}` : `已删除 r${v.seq}`);
      return redirectBack(reply, `/admin/reports/${v.report_id}`);
    });

    // 暂存版本上线：成为当前版本；可选同时上架，订阅通知按本次选择
    admin.post('/admin/versions/:id/promote', async (req, reply) => {
      const b = req.body || {};
      const v = store.getVersionById(req.params.id);
      if (!v) throw new UserError('版本不存在', 404);
      const res = store.promoteVersion(v.id, {
        notify: b.notify_shown === '1' ? b.notify === '1' : undefined, publish: b.publish === '1',
      }, actor(req));
      if (res.report.status === 'published') topicRoutes.afterPublish(res.report.id, req);
      reportChanged(res.report.id);
      // 暂存后又有新版本上线时序号顺延，提示新序号
      const seq = res.version.seq === v.seq ? `r${v.seq} 已上线` : `r${v.seq} 已上线为 r${res.version.seq}`;
      setFlash(reply, 'ok', `暂存版本 ${seq}${res.published ? '并上架' : res.report.status === 'published' ? '，读者现在看到新内容' : '；报告尚未上架，读者仍不可见'}${res.masked ? `；按最新规则补充脱敏 ${res.masked} 处` : ''}`);
      return redirectBack(reply, `/admin/reports/${res.report.id}`);
    });

    // 修改暂存版本：生成待审稿，在审核页编辑后重新检查并再次暂存
    admin.post('/admin/versions/:id/edit', async (req, reply) => {
      const draft = store.draftFromStaged(req.params.id, actor(req));
      return reply.redirect(`/admin/drafts/${draft.id}#edit`, 303);
    });

    // ----- 上传与审核 -----
    const reportOptions = () => store.listReports({ pageSize: 200 }).rows;

    admin.get('/admin/upload', async (req, reply) => sendHtml(reply, adm.uploadPage({
      reports: reportOptions(), target: req.query.target, maxMB: config.maxUploadMB,
      inlineImages: store.inlineImagePolicy(), ...ctx(req, reply),
    })));

    admin.post('/admin/upload', async (req, reply) => {
      const fields = {};
      const files = [];
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          const buf = await part.toBuffer();
          if (part.file?.truncated) throw new UserError(`${part.filename || '文件'}超过 ${config.maxUploadMB} MB 上传限制`, 413);
          if (part.filename) files.push({ name: part.filename, buf });
        } else {
          if (part.valueTruncated) throw new UserError(`字段 ${part.fieldname} 超过允许的传输上限`, 413);
          fields[part.fieldname] = part.value;
        }
      }
      const csrfToken = fields._csrf || req.headers['x-csrf-token'];
      if (!safeEqual(String(csrfToken || ''), req.admin.csrf)) throw new UserError('表单已过期，请刷新页面后重试', 403);
      if (fields.paste && String(fields.paste).trim()) {
        const text = normalizeUploadText(fields.paste);
        assertUploadText(text, '粘贴内容');
        files.push({ name: String(fields.paste_name || '').trim() || '粘贴内容.md', buf: Buffer.from(text) });
      }
      if (!files.length) throw new UserError('请选择文件或粘贴内容');
      const created = [];
      const errors = [];
      files.forEach((f, i) => {
        if (!/\.(md|markdown|txt)$/i.test(f.name)) { errors.push(`${f.name}：只支持 Markdown 文件`); return; }
        try {
          const text = normalizeUploadText(f.buf.toString('utf8'));
          assertUploadText(text, f.name);
          created.push(store.createDraft({
            sourceName: f.name, raw: text, origin: 'web', actor: actor(req),
            overrides: {
              category: fields.category || undefined,
              tags: fields.tags && fields.tags.trim() ? fields.tags : undefined,
              target: i === 0 && fields.target ? fields.target : undefined,
            },
          }));
        } catch (e) {
          errors.push(`${f.name}：${e.message}`);
        }
      });
      if (errors.length) setFlash(reply, created.length ? 'warn' : 'error', `${created.length ? `已上传 ${created.length} 个，` : ''}以下文件未处理：${errors.join('；')}`);
      if (created.length === 1) return redirectBack(reply, `/admin/drafts/${created[0].id}`);
      if (created.length > 1 && !errors.length) setFlash(reply, 'ok', `已上传 ${created.length} 个文件，请逐个审核`);
      return redirectBack(reply, created.length ? '/admin/drafts' : '/admin/upload');
    });

    admin.get('/admin/drafts', async (req, reply) => sendHtml(reply, adm.draftsPage({ drafts: store.listDrafts(), ...ctx(req, reply) })));

    admin.get('/admin/drafts/:id', async (req, reply) => {
      const draft = store.getDraft(req.params.id);
      if (!draft) { setFlash(reply, 'warn', '待审稿不存在或已处理'); return reply.redirect('/admin/drafts'); }
      return sendHtml(reply, adm.draftReviewPage({ draft, reports: reportOptions(),
        subscribers: draft.target ? subscriptions.reportStats(draft.target.id).active : 0, ...ctx(req, reply) }));
    });

    admin.get('/admin/drafts/:id/preview', async (req, reply) => {
      const draft = store.getDraft(req.params.id);
      if (!draft) return notFound(reply, req);
      const { content } = applyDecisions(draft.raw, draft.scan.hits, {});
      const policy = store.inlineImagePolicy();
      const allowDataImages = policy.enabled && store.draftAllowsDataImages(draft, draft.meta);
      const r = renderMarkdown(content, {
        title: draft.meta.title, hideHistory: true, history: store.historyOptions(draft.target),
        allowDataImages, imageLimits: store.inlineImageLimits(policy),
      });
      const report = { id: 0, slug: 'preview', title: draft.meta.title, category: draft.meta.category, tags: draft.meta.tags, status: 'draft', visibility: 'public', summary: draft.meta.summary };
      const version = { seq: 0, label: draft.meta.label, doc_date: draft.meta.docDate, created_at: new Date().toISOString(), words: r.words, html: r.html, toc: JSON.stringify(r.toc), content };
      return sendHtml(reply, pub.reportPage({ report, version, versions: [], isAdmin: false, isHistory: false, canDownload: false, assetVer, hiddenSections: r.hiddenSections }));
    });

    admin.post('/admin/drafts/:id/content', async (req, reply) => {
      let raw;
      if (req.isMultipart()) {
        let token = String(req.headers['x-csrf-token'] || '');
        for await (const part of req.parts()) {
          if (part.type === 'file') { await part.toBuffer(); continue; }
          if (part.valueTruncated) throw new UserError(`字段 ${part.fieldname} 超过允许的传输上限`, 413);
          if (part.fieldname === '_csrf') token = part.value;
          if (part.fieldname === 'raw') raw = part.value;
        }
        if (!safeEqual(String(token || ''), req.admin.csrf)) throw new UserError('表单已过期，请刷新页面后重试', 403);
      } else {
        raw = req.body?.raw;
      }
      const text = normalizeUploadText(raw);
      assertUploadText(text, '正文');
      store.updateDraftContent(req.params.id, text, actor(req));
      setFlash(reply, 'ok', '已保存并重新检查');
      return redirectBack(reply, `/admin/drafts/${req.params.id}`);
    });

    admin.post('/admin/drafts/:id/discard', async (req, reply) => {
      store.deleteDraft(req.params.id, actor(req));
      setFlash(reply, 'ok', '已丢弃');
      return redirectBack(reply, '/admin/drafts');
    });

    admin.post('/admin/drafts/:id/commit', async (req, reply) => {
      const b = req.body || {};
      const decisions = {};
      for (const [k, v] of Object.entries(b)) if (k.startsWith('d:') && ['mask', 'keep', 'allow'].includes(v)) decisions[k.slice(2)] = v;
      const isNew = b.target === 'new';
      if (isNew && b.visibility === 'private' && b.password && String(b.password).length < REPORT_PASSWORD_MIN) throw new UserError(`访问口令至少 ${REPORT_PASSWORD_MIN} 个字符`);
      const res = store.commitDraft(req.params.id, {
        meta: {
          title: b.title, summary: b.summary, category: b.category, tags: normTags(b.tags), target: b.target || undefined,
          ...(isNew ? { slug: b.slug, visibility: b.visibility } : {}),
        },
        decisions,
        publish: b.publish === '1',
        // 提交方式：stage 暂存（当前版本不变），其他为立即生效
        stage: b.mode === 'stage',
        note: b.note ? String(b.note).slice(0, 200) : null,
        password: isNew && b.visibility === 'private' && b.password ? String(b.password) : null,
        // 审核页带 notify_shown 时按勾选框决定；未显示勾选框（如暂无订阅者）时沿用待审稿记录的选择（--no-notify），默认通知
        notify: b.notify_shown === '1' ? b.notify === '1' : undefined,
      }, actor(req));
      const r = res.report;
      // 已上架报告不再显示“提交后上架”，按提交后的实际状态通知议题提交人（afterPublish 自带去重）
      if (!res.staged && r.status === 'published') topicRoutes.afterPublish(r.id, req);
      reportChanged(r.id);
      const parts = [];
      if (res.stagedSkipped) {
        setFlash(reply, 'ok', '正文与报告信息都与当前版本相同，没有可暂存的内容，未生成暂存版本');
        return redirectBack(reply, `/admin/reports/${r.id}`);
      }
      if (res.staged) {
        parts.push(res.unchanged ? `内容与暂存版本 r${res.version.seq} 相同，未生成新版本，已更新随它上线的报告信息` : `已暂存为 r${res.version.seq}，读者仍看到当前版本`);
        if (res.masked) parts.push(`脱敏 ${res.masked} 处`);
        parts.push('可在报告详情预览、修改、再次审议或上线');
        setFlash(reply, 'ok', parts.join('，'));
        return redirectBack(reply, `/admin/reports/${r.id}`);
      }
      if (res.unchanged) parts.push('内容与当前版本相同，未生成新版本');
      else parts.push(res.created ? `已创建报告，版本 r${res.version.seq}` : `已生成新版本 r${res.version.seq}`);
      if (res.masked) parts.push(`脱敏 ${res.masked} 处`);
      parts.push(r.status === 'published' ? '已上架' : '未上架');
      if (r.visibility === 'private' && !r.password_hash) parts.push('私密报告尚未设置口令');
      setFlash(reply, 'ok', parts.join('，'));
      return redirectBack(reply, `/admin/reports/${r.id}`);
    });

    // ----- 更新历史识别 -----
    const historyView = (req, reply, test) => adm.historyPage({ rules: store.historyRules(), overview: store.historyOverview(), test, ...ctx(req, reply) });
    admin.get('/admin/history', async (req, reply) => sendHtml(reply, historyView(req, reply)));
    admin.post('/admin/history', async (req, reply) => {
      const b = req.body || {};
      const res = store.saveHistoryRules({ hide: String(b.hide || ''), keep: String(b.keep || '') }, actor(req));
      setFlash(reply, 'ok', `已保存，按新规则重新生成 ${res.rerendered} 个版本`);
      return redirectBack(reply, '/admin/history');
    });
    admin.post('/admin/history/test', async (req, reply) => {
      const text = String((req.body && req.body.text) || '').slice(0, 1000000);
      const audit = auditHistory({ title: extractMeta(text).title, content: text, history: store.historyOptions(null) });
      return sendHtml(reply, historyView(req, reply, { text, audit }));
    });
    admin.post('/admin/reports/:id/history', async (req, reply) => {
      const b = req.body || {};
      const res = store.setReportHistory(req.params.id, { mode: String(b.mode || 'auto'), hide: String(b.hide || '') }, actor(req));
      setFlash(reply, 'ok', `已保存，重新生成本篇 ${res.rerendered} 个版本`);
      return redirectBack(reply, `/admin/reports/${req.params.id}`);
    });

    // ----- 规则 -----
    const rulesView = (req, reply, test) => adm.rulesPage({ rules: store.listRules(), whitelist: store.listWhitelist(), test, ...ctx(req, reply) });
    admin.get('/admin/rules', async (req, reply) => sendHtml(reply, rulesView(req, reply)));

    const ruleInput = (b) => ({
      name: b.name, kind: b.kind, pattern: b.pattern, replacement: b.replacement, action: b.action,
      enabled: b.enabled === '1', ignore_case: b.ignore_case === '1',
    });
    admin.post('/admin/rules', async (req, reply) => {
      store.saveRule(ruleInput(req.body || {}), actor(req));
      setFlash(reply, 'ok', '规则已添加');
      return redirectBack(reply, '/admin/rules');
    });
    admin.post('/admin/rules/test', async (req, reply) => {
      const text = String((req.body && req.body.text) || '').slice(0, 200000);
      const res = store.scanText(text);
      const { content } = applyDecisions(text, res.hits, {});
      return sendHtml(reply, rulesView(req, reply, { text, hits: res.hits, output: content }));
    });
    admin.post('/admin/rules/:id', async (req, reply) => {
      store.saveRule({ id: req.params.id, ...ruleInput(req.body || {}) }, actor(req));
      setFlash(reply, 'ok', '规则已保存');
      return redirectBack(reply, '/admin/rules');
    });
    admin.post('/admin/rules/:id/delete', async (req, reply) => {
      store.deleteRule(Number(req.params.id), actor(req));
      setFlash(reply, 'ok', '规则已删除');
      return redirectBack(reply, '/admin/rules');
    });
    admin.post('/admin/whitelist', async (req, reply) => {
      store.addWhitelist(req.body.value, req.body.note, actor(req));
      setFlash(reply, 'ok', '已加入白名单');
      return redirectBack(reply, '/admin/rules');
    });
    admin.post('/admin/whitelist/:id/delete', async (req, reply) => {
      store.removeWhitelist(Number(req.params.id), actor(req));
      setFlash(reply, 'ok', '已移出白名单');
      return redirectBack(reply, '/admin/rules');
    });

    // ----- 全量脱敏复查 -----
    admin.get('/admin/rescan', async (req, reply) => sendHtml(reply, adm.rescanPage({ results: store.rescanAll(), ...ctx(req, reply) })));
    admin.post('/admin/rescan/:id/apply', async (req, reply) => {
      const res = store.applyRescan(Number(req.params.id), actor(req));
      const msg = [];
      if (res.masked) msg.push(`正文脱敏 ${res.masked} 处，生成新版本 r${res.seq}`);
      if (res.strippedImages) msg.push(`已剥离 ${res.strippedImages} 处遗留内联图片`);
      if (res.metaChanged) msg.push('标题、摘要或标签已脱敏');
      setFlash(reply, 'ok', msg.length ? msg.join('；') : '没有需要脱敏的内容');
      return redirectBack(reply, '/admin/rescan');
    });

    // ----- 令牌 -----
    admin.get('/admin/tokens', async (req, reply) => sendHtml(reply, adm.tokensPage({
      tokens: store.listTokens(), baseUrl: baseUrl(req), envToken: !!config.publishToken, ...ctx(req, reply),
    })));
    admin.post('/admin/tokens', async (req, reply) => {
      const token = store.createToken(String(req.body.name || '').trim() || '未命名', actor(req));
      return sendHtml(reply, adm.tokensPage({
        tokens: store.listTokens(), created: token, baseUrl: baseUrl(req), envToken: !!config.publishToken, ...ctx(req, reply),
      }));
    });
    admin.post('/admin/tokens/:id/delete', async (req, reply) => {
      store.deleteToken(Number(req.params.id), actor(req));
      setFlash(reply, 'ok', '令牌已吊销');
      return redirectBack(reply, '/admin/tokens');
    });

    // ----- 操作记录与设置 -----
    admin.get('/admin/audit', async (req, reply) => {
      const pageSize = adm.normalizeAdminAuditPageSize(req.query.pageSize);
      const list = store.listAudit({ page: req.query.page, pageSize });
      return sendHtml(reply, adm.auditPage({ list, ...ctx(req, reply) }));
    });

    admin.get('/admin/settings', async (req, reply) => {
      let dbSize = '内存数据库';
      if (existsSync(config.dbPath)) dbSize = `${(statSync(config.dbPath).size / 1024 / 1024).toFixed(2)} MB`;
      return sendHtml(reply, adm.settingsPage({
        adminUser: config.adminUser,
        backup: store.backupStatus(config.backupDir),
        notify: { settings: topicRoutes.notifySettings(), pushAvailable: topicRoutes.pushAvailable, mailAvailable: topicRoutes.mailAvailable },
        topics: topicRoutes.settingsInfo(),
        subscriptions: subRoutes.settingsInfo(),
        discussionModels: discussionModels.info(),
        security: {
          totp: !!totpSecret(), sessions: store.listSessions(), currentHash: sha256(req.admin.sid),
          allowList: config.adminAllowedIps, idleHours: config.sessionIdleHours, maxDays: config.sessionMaxDays,
        },
        info: { version: PKG.version, node: process.version, dbPath: config.dbPath, dbSize, publicUrl: config.publicUrl, startedAt, backupDir: config.backupDir },
        inlineImages: store.inlineImagePolicy(),
        maxUploadMB: config.maxUploadMB,
        backupPage: req.query?.backupPage,
        ...ctx(req, reply),
      }));
    });

    admin.post('/admin/settings/password', async (req, reply) => {
      const b = req.body || {};
      // 失败也留痕，便于排查“提示与实际不符”一类问题
      const reject = (msg) => { store.audit(actor(req), 'password.change.fail', req.ip, { reason: msg }); throw new UserError(msg); };
      const next = String(b.next || '');
      if (!checkAdminPassword(config.adminUser, String(b.current || ''))) reject('当前密码不正确');
      if (next.length < ADMIN_PASSWORD_MIN) reject(`新密码至少 ${ADMIN_PASSWORD_MIN} 个字符`);
      if (next.length > 256) reject('新密码过长');
      if (next !== String(b.confirm || '')) reject('两次输入的新密码不一致');
      if (next === String(b.current || '')) reject('新密码不能与当前密码相同');
      db.setMeta('admin_password_hash', hashPassword(next));
      const n = store.deleteAllSessions(req.admin.sid);
      store.audit(actor(req), 'password.change', req.ip, { revokedSessions: n });
      setFlash(reply, 'ok', `密码已修改，其他 ${n} 个会话已退出`);
      return redirectBack(reply, '/admin/settings#account');
    });

    admin.post('/admin/settings/backup', async (req, reply) => {
      const file = store.backup(config.backupDir);
      store.audit(actor(req), 'backup.create', file);
      setFlash(reply, 'ok', `已备份：${file.split('/').pop()}`);
      return redirectBack(reply, '/admin/settings');
    });

    admin.post('/admin/settings/backup-policy', async (req, reply) => {
      const b = req.body || {};
      store.saveBackupPolicy({ enabled: b.enabled === '1', intervalHours: b.intervalHours, keepCount: b.keepCount, keepDays: b.keepDays, maxMB: b.maxMB }, actor(req));
      const removed = store.pruneBackups(config.backupDir);
      setFlash(reply, 'ok', `备份策略已保存${removed.length ? `，按新策略清理了 ${removed.length} 份旧备份` : ''}`);
      return redirectBack(reply, '/admin/settings#backup');
    });

    admin.post('/admin/settings/inline-images', async (req, reply) => {
      const b = req.body || {};
      store.saveInlineImagePolicy({ maxImageKB: b.maxImageKB, maxDocKB: b.maxDocKB }, actor(req));
      setFlash(reply, 'ok', '内联图片限制已保存，立即生效');
      return redirectBack(reply, '/admin/settings#inline-images');
    });

    admin.post('/admin/settings/cloudflare', { bodyLimit: 16384, preHandler: rejectMultipart }, async (req, reply) => {
      const b = req.body || {};
      const requested = typeof b.enabled === 'boolean' ? b.enabled : ['1', 'true', 'on'].includes(String(b.enabled ?? '').toLowerCase());
      const enabled = cloudflareCache.setEnabled(requested, actor(req));
      setFlash(reply, 'ok', enabled ? 'Cloudflare 缓存刷新已开启' : 'Cloudflare 缓存刷新已关闭');
      return redirectBack(reply, '/admin/settings#cloudflare');
    });

    admin.post('/admin/settings/cloudflare/views', { bodyLimit: 16384, preHandler: rejectMultipart }, async (req, reply) => {
      const b = req.body || {};
      const requested = typeof b.enabled === 'boolean' ? b.enabled : ['1', 'true', 'on'].includes(String(b.enabled ?? '').toLowerCase());
      const enabled = cloudflareViews.setEnabled(requested, actor(req));
      setFlash(reply, 'ok', enabled ? 'Cloudflare 访问统计已开启' : 'Cloudflare 访问统计已关闭');
      return redirectBack(reply, '/admin/settings#cloudflare');
    });

    admin.post('/admin/backups/:name/delete', async (req, reply) => {
      store.deleteBackup(config.backupDir, String(req.params.name), actor(req));
      setFlash(reply, 'ok', '已删除备份');
      return redirectBack(reply, '/admin/settings#backup');
    });

    admin.post('/admin/settings/logout-all', async (req, reply) => {
      const n = store.deleteAllSessions();
      store.audit(actor(req), 'logout.all', '', { revokedSessions: n });
      clearSessionCookie(reply);
      return redirectBack(reply, '/admin/login');
    });

    // 两步验证：生成密钥 → 用验证码确认后启用；停用需当前密码与验证码
    admin.post('/admin/settings/2fa/start', async (req, reply) => {
      if (totpSecret()) throw new UserError('两步验证已启用');
      const secret = newTotpSecret();
      db.setMeta('totp_pending', secret);
      return sendHtml(reply, adm.totpSetupPage({ secret, uri: totpUri(secret, config.adminUser, config.siteTitle), ...ctx(req, reply) }));
    });
    admin.post('/admin/settings/2fa/confirm', async (req, reply) => {
      const pending = db.getMeta('totp_pending');
      if (!pending) throw new UserError('请重新开始设置两步验证');
      const step = verifyTotp(pending, req.body.code, 0);
      if (!step) {
        return sendHtml(reply, adm.totpSetupPage({ secret: pending, uri: totpUri(pending, config.adminUser, config.siteTitle), error: '验证码不正确，请核对手机时间后重试', ...ctx(req, reply) }));
      }
      db.setMeta('totp_secret', pending);
      db.setMeta('totp_last_step', String(step));
      db.setMeta('totp_pending', '');
      const n = store.deleteAllSessions(req.admin.sid);
      store.audit(actor(req), '2fa.enable', '', { revokedSessions: n });
      setFlash(reply, 'ok', '两步验证已启用，下次登录需要输入验证码');
      return redirectBack(reply, '/admin/settings#security');
    });
    admin.post('/admin/settings/2fa/disable', async (req, reply) => {
      if (!checkAdminPassword(config.adminUser, String(req.body.current || ''))) throw new UserError('当前密码不正确');
      if (!checkTotp(req.body.code)) throw new UserError('验证码不正确或已使用');
      db.setMeta('totp_secret', '');
      store.audit(actor(req), '2fa.disable');
      setFlash(reply, 'ok', '两步验证已停用');
      return redirectBack(reply, '/admin/settings#security');
    });
    admin.post('/admin/sessions/:hash/revoke', async (req, reply) => {
      db.run('DELETE FROM sessions WHERE id_hash = :h', { h: String(req.params.hash) });
      store.audit(actor(req), 'session.revoke', String(req.params.hash).slice(0, 12));
      setFlash(reply, 'ok', '该会话已退出');
      return redirectBack(reply, '/admin/settings#security');
    });

    admin.get('/admin/backups/:name', async (req, reply) => {
      const name = String(req.params.name);
      if (!/^site-\d{8}-\d{6}\.db$/.test(name)) return notFound(reply, req);
      const p = join(config.backupDir, name);
      if (!existsSync(p)) return notFound(reply, req);
      return reply.type('application/octet-stream').header('Content-Disposition', `attachment; filename="${name}"`).send(createReadStream(p));
    });
  });

  // ============================================================
  // 发布接口（CLI 使用）
  // ============================================================
  app.register(async (api) => {
    api.addHook('preHandler', async (req, reply) => {
      const key = clientKey(req.ip);
      if (apiAuthLimiter.blocked(key)) return reply.code(429).send({ error: '认证失败次数过多，请稍后再试' });
      const h = String(req.headers.authorization || '');
      const token = h.startsWith('Bearer ') ? h.slice(7).trim().slice(0, 200) : '';
      if (token && config.publishToken && safeEqual(token, config.publishToken)) {
        req.apiActor = 'token:env';
        return;
      }
      const row = token ? store.verifyToken(token) : null;
      if (!row) {
        apiAuthLimiter.fail(key);
        return reply.code(401).send({ error: '令牌无效或已吊销' });
      }
      apiAuthLimiter.reset(key);
      req.apiActor = `token:${row.name}`;
    });

    api.get('/api/v1/ping', async (req) => ({ ok: true, site: config.siteTitle, version: PKG.version, actor: req.apiActor }));

    api.get('/api/v1/reports', async (req) => {
      const rows = store.listReports({ pageSize: 200 }).rows;
      return {
        reports: rows.map((r) => ({
          id: r.id, slug: r.slug, sourceKey: r.source_key, title: r.title, status: r.status, visibility: r.visibility, groupId: r.group_id,
          category: r.category, label: r.cur_label, seq: r.cur_seq, versions: r.version_count, updatedAt: r.updated_at,
          currentSourceSha: r.cur_source_sha256,
          sourceShas: db.all('SELECT source_sha256 AS s FROM versions WHERE report_id = :id AND source_sha256 IS NOT NULL', { id: r.id }).map((x) => x.s),
          url: `${baseUrl(req)}/r/${encodeURIComponent(r.slug)}`,
          shortUrl: r.short_code ? `${baseUrl(req)}/s/${r.short_code}` : null,
        })),
      };
    });

    api.post('/api/v1/scan', async (req) => {
      const b = req.body || {};
      const res = store.scanText(String(b.content || ''));
      return {
        summary: res.summary, truncated: res.truncated,
        hits: res.hits.map((h) => ({ line: h.line, rule: h.ruleName, action: h.action, text: h.text, replacement: h.replacement })),
      };
    });

    api.post('/api/v1/publish', async (req, reply) => {
      const b = req.body || {};
      if (!b.content || typeof b.content !== 'string') throw new UserError('缺少 content');
      const filename = String(b.filename || 'report.md').slice(0, 200);
      const draft = store.createDraft({
        sourceName: filename, raw: b.content, origin: 'api', actor: req.apiActor,
        overrides: {
          category: b.category, tags: b.tags !== undefined ? b.tags : undefined, slug: b.slug, title: b.title,
          target: b.target, visibility: b.visibility, group: b.group, groupOrder: b.groupOrder, groupPrimary: b.groupPrimary,
          notify: b.notify === false ? false : undefined,
        },
      });
      const s = draft.scan.summary;
      const reviewUrl = `${baseUrl(req)}/admin/drafts/${draft.id}`;
      const hitsBrief = draft.scan.hits.slice(0, 50).map((h) => ({ line: h.line, rule: h.ruleName, action: h.action, text: h.text }));
      if (b.draft || s.byAction.block > 0 || draft.scan.truncated) {
        return reply.code(202).send({
          status: 'pending', reason: b.draft ? 'requested' : 'needs-review', reviewUrl, summary: s, hits: hitsBrief,
          target: draft.target ? draft.target.slug : null,
        });
      }
      const res = store.commitDraft(draft.id, {
        publish: b.publish !== false, note: b.note ? String(b.note).slice(0, 200) : null, notify: b.notify !== false,
      }, req.apiActor);
      // 该入口不经过 afterPublish，订阅通知须单独触发
      reportChanged(res.report.id);
      return {
        status: res.unchanged ? 'unchanged' : (res.created ? 'created' : 'updated'),
        published: res.report.status === 'published',
        slug: res.report.slug,
        title: res.report.title,
        seq: res.version.seq,
        label: res.report.cur_label,
        masked: res.masked,
        summary: s,
        hits: hitsBrief,
        url: `${baseUrl(req)}/r/${encodeURIComponent(res.report.slug)}`,
        shortUrl: res.report.short_code ? `${baseUrl(req)}/s/${res.report.short_code}` : null,
        adminUrl: `${baseUrl(req)}/admin/reports/${res.report.id}`,
      };
    });

    api.post('/api/v1/reports/:slug/status', async (req) => {
      const r = store.getReportBySlug(req.params.slug);
      if (!r) throw new UserError('报告不存在', 404);
      const res = store.setStatus(r.id, (req.body || {}).status, req.apiActor);
      reportChanged(res.id);
      return { slug: res.slug, status: res.status };
    });
  });

  return app;
}
