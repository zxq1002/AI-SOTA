// 运行配置：全部来自环境变量，部署时由 .env 注入
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';

const env = process.env;

function bool(v, d = false) {
  if (v === undefined || v === '') return d;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

const dataDir = resolve(env.DATA_DIR || './data');

export const config = {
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
  // 首页大标题
  siteHeadline: env.SITE_HEADLINE || '三家模型独立入席，给出一个可核查的结论',
  // 对外访问地址，用于 RSS、CLI 回显的链接；未配置时按请求头推断
  publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
  adminUser: env.ADMIN_USER || 'admin',
  adminPassword: env.ADMIN_PASSWORD || '',
  // 会话签名密钥；未配置时每次启动随机生成（重启后需重新登录）
  sessionSecret: env.SESSION_SECRET || randomBytes(32).toString('hex'),
  sessionSecretEphemeral: !env.SESSION_SECRET,
  // 可选的引导发布令牌，CLI 使用；后台也可创建多个令牌
  publishToken: env.PUBLISH_TOKEN || '',
  // HTTPS 部署时 Cookie 带 Secure 标记
  secureCookies: bool(env.SECURE_COOKIES, env.NODE_ENV === 'production'),
  trustProxy: bool(env.TRUST_PROXY, true),
  maxUploadMB: Number(env.MAX_UPLOAD_MB || 15),
  draftTtlDays: Number(env.DRAFT_TTL_DAYS || 14),
  logLevel: env.LOG_LEVEL || 'info',
};
