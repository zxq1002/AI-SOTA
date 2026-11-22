// 服务入口
// 新建文件（数据库、备份、WAL）仅属主可读写
process.umask(0o077);
import { config } from './config.js';
import { openDb } from './db.js';
import { buildApp } from './app.js';
import { trustedSiteOrigin } from './lib/site-url.js';

const db = openDb(config.dbPath);
const app = buildApp({
  config,
  db,
  logger: { level: config.logLevel },
});
const { store } = app;

const rerendered = store.rerenderStale();
if (rerendered) app.log.info(`已按新渲染规则重渲染 ${rerendered} 个版本`);
const dated = store.fillMissingDocDates();
if (dated) app.log.info(`已为 ${dated} 个版本补上文档日期`);
if (!config.adminPassword && !db.getMeta('admin_password_hash')) app.log.warn('未配置 ADMIN_PASSWORD，后台无法登录');
if (config.sessionSecretEphemeral) app.log.warn('未配置 SESSION_SECRET，重启后需要重新登录');
if (!config.smtp.host) app.log.info('未配置 SMTP_HOST，议题申请入口关闭');
if (process.env.NODE_ENV === 'production' && !config.publicUrl) app.log.warn('未配置 PUBLIC_URL：订阅与接口返回的链接将按请求主机生成，建议在 .env 中设置');
if (config.publicUrl && !trustedSiteOrigin(config.publicUrl)) app.log.warn('PUBLIC_URL 已设置但无效：议题发信已关闭，请在 .env 中配置合法的 HTTP/HTTPS 站点源地址；不要包含路径、凭据、查询或片段，并检查 IP 与端口。');
if (process.env.NODE_ENV === 'production' && !config.secureCookies) app.log.warn('Cookie 未启用 Secure（HTTP 模式）：登录凭证以明文传输，仅建议内网临时使用');

// 定时维护：每 10 分钟检查一次，按后台设置的备份策略到期才备份；每天清理一次过期待审稿
let lastPurge = 0;
async function maintenance() {
  try {
    if (Date.now() - lastPurge > 24 * 3600 * 1000) {
      lastPurge = Date.now();
      const purged = store.purgeExpiredDrafts(config.draftTtlDays);
      if (purged) app.log.info(`已清理 ${purged} 个过期待审稿`);
      const sessions = store.purgeSessions(config.sessionIdleHours);
      if (sessions) app.log.info(`已清理 ${sessions} 个过期会话`);
      const topicsPurged = app.topics.purgeUnverified();
      if (topicsPurged) app.log.info(`已清理 ${topicsPurged} 个未完成邮箱校验的议题申请`);
      const audits = store.purgeAudit(config.auditRetentionDays);
      if (audits) app.log.info(`已清理 ${audits} 条超过保留期的操作记录`);
    }
    // 未通过的议题按删除期限清理：随每 10 分钟的维护执行，实际删除最多晚于期限 10 分钟
    const rejected = app.topics.purgeRejected();
    if (rejected) app.log.info(`已删除 ${rejected} 个超过保留期限的未通过议题`);
    // 报告订阅：补查遗漏入队的公开新版本；清理超过 24 小时未校验的订阅与过期的发送记录
    const rec = app.subscriptions.reconcile();
    if (rec.queued) app.log.info(`订阅补查：${rec.reports} 篇报告补入 ${rec.queued} 条通知`);
    app.subscriptions.purge();
    // Briefing TTL and OAuth codes/windows use their own lifecycle, not report drafts.
    app.briefings.purgeExpiredCandidates();
    await app.briefingOAuth.maintain();
    if (app.reportOAuth) await app.reportOAuth.maintain();
    if (config.dbPath !== ':memory:') {
      const file = store.backupIfDue(config.backupDir);
      if (file) app.log.info(`已备份：${file}`);
    }
  } catch (e) {
    app.log.error(e, '定时维护失败');
  }
}
setTimeout(maintenance, 60 * 1000).unref();
setInterval(maintenance, 10 * 60 * 1000).unref();

// 订阅通知发信循环：每 60 秒一轮；上一轮未结束时本轮跳过（发信器内部防重入）
setInterval(() => {
  app.subscriptionRoutes.runSendLoop().catch((e) => app.log.error(e, '订阅通知发信循环失败'));
}, 60 * 1000).unref();

async function shutdown(sig) {
  app.log.info(`收到 ${sig}，正在关闭`);
  try {
    await app.close();
  } finally {
    db.close();
    process.exit(0);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

app.listen({ port: config.port, host: config.host }).catch((e) => {
  app.log.error(e);
  process.exit(1);
});
