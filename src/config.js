// 运行配置由环境变量注入，Deep Review 可读取本机或只读挂载的用户 ADC。
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const env = process.env;

function bool(v, d = false) {
  if (v === undefined || v === '') return d;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

const dataDir = resolve(env.DATA_DIR || './data');

// 代理信任：按来源地址信任反向代理，只采信可信代理发来的 X-Forwarded-*
// 默认信任本机回环与私有网段（容器网络中的 Caddy；应用端口不对外暴露）
// Fastify 5.12 起纯跳数（如 1）不再信任任何代理，这里把 true 与跳数统一换成默认网段
export const DEFAULT_TRUSTED_PROXIES = ['loopback', 'uniquelocal'];
function trustProxy(v) {
  if (v === undefined || v === '') return DEFAULT_TRUSTED_PROXIES;
  if (['false', '0', 'no', 'off'].includes(String(v).toLowerCase())) return false;
  if (['true', 'yes', 'on'].includes(String(v).toLowerCase()) || /^\d+$/.test(v)) return DEFAULT_TRUSTED_PROXIES;
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

function list(v) {
  return String(v || '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}

// 第四轮有限自动续修灰度：逗号分隔的完整 publicId，去两端空白后精确匹配。
// 任意非法条目整组关闭，告警只说明配置无效，不输出配置值。
export const AUTO_R4_TOPIC_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
export function parseAutoR4Topics(raw) {
  if (raw === undefined || raw === null) return { topics: [], valid: true };
  if (Array.isArray(raw) || raw instanceof Set) {
    const out = new Set();
    for (const item of raw) {
      if (typeof item !== 'string') return { topics: [], valid: false };
      const v = item.trim();
      if (!AUTO_R4_TOPIC_ID_RE.test(v)) return { topics: [], valid: false };
      out.add(v);
    }
    return { topics: [...out], valid: true };
  }
  if (typeof raw !== 'string') return { topics: [], valid: false };
  if (!raw.trim()) return { topics: [], valid: true };
  const out = new Set();
  for (const part of raw.split(',')) {
    const v = part.trim();
    if (!AUTO_R4_TOPIC_ID_RE.test(v)) return { topics: [], valid: false };
    out.add(v);
  }
  return { topics: [...out], valid: true };
}
const autoR4Parsed = parseAutoR4Topics(env.DISCUSS_AUTO_R4_TOPICS);
if (!autoR4Parsed.valid) {
  console.warn('DISCUSS_AUTO_R4_TOPICS 配置无效，第四轮自动续修已整组关闭（不输出配置值）');
}

// 仅接受 gcloud 用户 ADC。忽略文件内的 token_uri 等可变端点，令牌只发往固定 Google 地址。
function readUserAdc(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) return null;
    const adc = JSON.parse(readFileSync(fd, 'utf8'));
    return adc?.type === 'authorized_user' ? adc : null;
  } finally {
    closeSync(fd);
  }
}

export function deepReviewConfig(e) {
  if (!bool(e.DEEP_REVIEW_ENABLED)) return null;
  const file = e.DEEP_REVIEW_CREDENTIALS_FILE?.trim() || e.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  let project = e.DEEP_REVIEW_PROJECT?.trim();
  let { DEEP_REVIEW_CLIENT_ID: clientId, DEEP_REVIEW_CLIENT_SECRET: clientSecret,
    DEEP_REVIEW_REFRESH_TOKEN: refreshToken } = e;
  // 显式文件优先。只要指定了旧认证字段，就不自动切换到本机其他身份。
  if (file || [clientId, clientSecret, refreshToken].every(v => !v)) {
    let adc;
    try {
      adc = readUserAdc(file || join(e.CLOUDSDK_CONFIG || join(homedir(), '.config', 'gcloud'), 'application_default_credentials.json'));
    } catch {
      return null;
    }
    if (!adc) return null;
    project ||= adc.quota_project_id;
    ({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken } = adc);
  }
  if (![project, clientId, clientSecret, refreshToken].every(v => typeof v === 'string' && v.trim())) return null;
  return { project, clientId, clientSecret, refreshToken, geminiApiKey: e.DEEP_REVIEW_GEMINI_API_KEY?.trim() || '' };
}

export const config = {
  deepReview: deepReviewConfig(env),
  port: Number(env.PORT || 3000),
  host: env.HOST || '0.0.0.0',
  dataDir,
  dbPath: join(dataDir, 'site.db'),
  // 本地配置（不入库）：机构名等敏感关键词规则、内部项目标签词表
  localConfigPath: resolve(env.LOCAL_CONFIG || join(dataDir, 'site.local.json')),
  backupDir: join(dataDir, 'backups'),
  siteTitle: env.SITE_TITLE || 'AI 讨论组共识报告',
  siteTagline: env.SITE_TAGLINE || '三方模型讨论定稿的共识报告，以及值得长期查阅的技术研究。',
  // 标志文字：主标题与英文副标题
  brandName: env.BRAND_NAME || '共识报告',
  brandSub: env.BRAND_SUB || 'AI Discussion Group',
  // 首页浏览器标题（搜索结果标题）：站点名加检索词，其他页面仍为“页面标题 | 站点名”
  siteHomeTitle: env.SITE_HOME_TITLE || `${env.SITE_TITLE || 'AI 讨论组共识报告'}｜大模型、智能体与可观测性技术研究报告`,
  // 首页大标题
  siteHeadline: env.SITE_HEADLINE || '三家模型独立入席，给出一个可核查的结论',
  // 对外访问地址，用于 RSS、CLI 回显的链接；未配置时按请求头推断
  publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
  // PUBLIC_URL 原值（保留尾斜杠）：仅访问统计用于区分“未配置”与“已配置但无效（如仅 /）”，其他模块继续使用规范化后的 publicUrl
  publicUrlRaw: env.PUBLIC_URL || '',
  adminUser: env.ADMIN_USER || 'admin',
  adminPassword: env.ADMIN_PASSWORD || '',
  // 会话签名密钥；未配置时每次启动随机生成（重启后需重新登录）
  sessionSecret: env.SESSION_SECRET || randomBytes(32).toString('hex'),
  sessionSecretEphemeral: !env.SESSION_SECRET,
  // 可选的引导发布令牌，CLI 使用；后台也可创建多个令牌
  publishToken: env.PUBLISH_TOKEN || '',
  // HTTPS 部署时 Cookie 带 Secure 标记
  secureCookies: bool(env.SECURE_COOKIES, env.NODE_ENV === 'production'),
  // 放行 Cloudflare Web Analytics 统计脚本（站点经 Cloudflare 代理且开启该功能时）
  cfWebAnalytics: ['1', 'true', 'yes', 'on'].includes(String(env.CF_WEB_ANALYTICS || '').toLowerCase()),
  trustProxy: trustProxy(env.TRUST_PROXY),
  // 后台与发布接口的来源地址白名单（IP 或 CIDR，逗号分隔）；为空表示不限制
  adminAllowedIps: list(env.ADMIN_ALLOWED_IPS),
  // Fixed briefing credentials can use a separately configured public TLS host.
  briefingsAllowedHosts: list(env.BRIEFINGS_ALLOWED_HOSTS),
  // 后台会话：空闲超时（小时）与绝对有效期（天）
  sessionIdleHours: Number(env.SESSION_IDLE_HOURS || 12),
  sessionMaxDays: Number(env.SESSION_MAX_DAYS || 7),
  // 请求超时（毫秒），防止慢速请求长期占用连接
  requestTimeoutMs: Number(env.REQUEST_TIMEOUT_MS || 120000),
  // 公开页面每个来源每分钟的请求上限；搜索单独限流
  publicRatePerMin: Number(env.PUBLIC_RATE_PER_MIN || 240),
  searchRatePerMin: Number(env.SEARCH_RATE_PER_MIN || 30),
  // 全站每来源每分钟兜底上限（后台、API、机器入口与静态资源均受保护）
  globalRatePerMin: Number(env.GLOBAL_RATE_PER_MIN || 1200),
  // 操作记录保留天数
  auditRetentionDays: Number(env.AUDIT_RETENTION_DAYS || 365),
  maxUploadMB: Number(env.MAX_UPLOAD_MB || 15),
  // 议题申请：发信配置（SMTP）。未配置 SMTP_HOST 时议题申请入口关闭
  smtp: {
    host: env.SMTP_HOST || '',
    port: Number(env.SMTP_PORT || 465),
    // 465 端口默认隐式 TLS，其余端口默认 STARTTLS
    secure: bool(env.SMTP_SECURE, Number(env.SMTP_PORT || 465) === 465),
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
  },
  // Cloudflare 缓存刷新与访问统计共用的只读凭据：仅从服务器环境变量读取，绝不入库或回显
  cloudflare: {
    zoneId: (env.CLOUDFLARE_ZONE_ID || '').trim(),
    apiToken: (env.CLOUDFLARE_API_TOKEN || '').trim(),
  },
  // 管理员通知（PushPlus）：议题进入待审批时推送；未配置令牌则关闭。channel 默认 cmcc（新消息ClawBot），后台可改
  pushplus: { token: env.PUSHPLUS_TOKEN || '', channel: env.PUSHPLUS_CHANNEL || 'cmcc' },
  mailFrom: env.MAIL_FROM || env.SMTP_USER || '',
  // 报告订阅邮件（验证码与更新通知合计）最近 24 小时的上限；设为 0 可紧急停止订阅发信
  subscriptionDailyMax: env.SUBSCRIPTION_DAILY_MAX !== undefined && env.SUBSCRIPTION_DAILY_MAX !== '' ? Number(env.SUBSCRIPTION_DAILY_MAX) : 200,
  // 仅本地开发：未配置 SMTP 时把邮件打印到控制台（生产环境忽略）
  mailDevLog: env.NODE_ENV !== 'production' && bool(env.MAIL_DEV_LOG),
  // 讨论执行器（宿主机上的 discuss/worker.py）调用内部接口的令牌；未配置时内部接口不可用
  workerToken: env.DISCUSS_WORKER_TOKEN || '',
  // 第四轮有限自动续修按议题灰度（默认关闭；修改后需重启站点生效）
  discussAutoR4Topics: autoR4Parsed.topics,
  draftTtlDays: Number(env.DRAFT_TTL_DAYS || 14),
  logLevel: env.LOG_LEVEL || 'info',
};
