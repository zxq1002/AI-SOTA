// 服务入口
import { config } from './config.js';
import { openDb } from './db.js';
import { buildApp } from './app.js';

const db = openDb(config.dbPath);
const app = buildApp({
  config,
  db,
  logger: { level: config.logLevel },
});
const { store } = app;

const rerendered = store.rerenderStale();
if (rerendered) app.log.info(`已按新渲染规则重渲染 ${rerendered} 个版本`);
if (!config.adminPassword && !db.getMeta('admin_password_hash')) app.log.warn('未配置 ADMIN_PASSWORD，后台无法登录');
if (config.sessionSecretEphemeral) app.log.warn('未配置 SESSION_SECRET，重启后需要重新登录');

// 定时维护：每 10 分钟检查一次，按后台设置的备份策略到期才备份；每天清理一次过期待审稿
let lastPurge = 0;
function maintenance() {
  try {
    if (Date.now() - lastPurge > 24 * 3600 * 1000) {
      lastPurge = Date.now();
      const purged = store.purgeExpiredDrafts(config.draftTtlDays);
      if (purged) app.log.info(`已清理 ${purged} 个过期待审稿`);
    }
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
