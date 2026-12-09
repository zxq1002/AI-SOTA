// 运维命令：node src/tasks.js <命令>
//   backup                 立即备份数据库，输出备份文件路径
//   reset-password <密码>  重置管理员密码（忘记密码时使用），并使所有会话失效；同时输出当前用户名
//   disable-2fa            停用两步验证（验证器丢失时使用），并使所有会话失效
//   revoke-sessions        使所有后台会话失效
//   rerender [--disable-inline-images]  按当前渲染规则重渲染全部版本；带参数时持久停用报告内联图片
//   briefings-recover      恢复备份后停用简报凭据、撤销会话并暂停自动发布（应用须停止）
//   schema-version         查看当前数据库迁移版本号
//   history-check          列出各报告当前版本在前台隐藏的版本与更新历史章节（只读）
import { config } from './config.js';
import { openDb } from './db.js';
import { createStore, ADMIN_PASSWORD_MIN } from './services/store.js';
import { hashPassword } from './lib/auth.js';
import { createBriefingStore } from './services/briefings.js';
import { createBriefingOAuth } from './services/briefing-oauth.js';
import { createReportOAuth } from './services/report-oauth.js';
import { auditEntry, auditFooter } from './lib/history-audit.js';

// 生成的备份等文件仅属主可读写
process.umask(0o077);

const [cmd, arg] = process.argv.slice(2);
const db = openDb(config.dbPath);
const store = createStore(db, { maxUploadMB: config.maxUploadMB });

try {
  if (cmd === 'backup') {
    console.log(store.backup(config.backupDir));
  } else if (cmd === 'reset-password') {
    if (!arg || arg.length < ADMIN_PASSWORD_MIN) throw new Error(`新密码至少 ${ADMIN_PASSWORD_MIN} 个字符`);
    db.setMeta('admin_password_hash', hashPassword(arg));
    const n = store.deleteAllSessions();
    store.audit('cli', 'password.change', '', { revokedSessions: n });
    console.log(`管理员密码已重置，${n} 个会话已失效`);
    console.log(`管理员用户名：${config.adminUser}`);
  } else if (cmd === 'disable-2fa') {
    db.setMeta('totp_secret', '');
    const n = store.deleteAllSessions();
    store.audit('cli', '2fa.disable', '', { revokedSessions: n });
    console.log(`两步验证已停用，${n} 个会话已失效`);
  } else if (cmd === 'revoke-sessions') {
    const n = store.deleteAllSessions();
    store.audit('cli', 'logout.all', '', { revokedSessions: n });
    console.log(`${n} 个会话已失效`);
  } else if (cmd === 'history-check') {
    // 与前台一致：使用后台维护的词表与各报告的单篇设置；逐篇读取正文，避免一次性载入全部报告。
    const ids = db.all('SELECT r.id FROM reports r JOIN versions v ON v.id = r.current_version_id ORDER BY r.id');
    const STATUS = { published: '已上架', unpublished: '已下架', draft: '未上架' };
    // 逐篇读取、审计并立即释放正文；跨篇只保留格式化后的文本行与计数，避免多 MiB 正文同时驻留。
    const lines = [];
    let total = 0;
    let hiddenDocs = 0;
    let suspectDocs = 0;
    for (const { id } of ids) {
      const r = db.get(`SELECT r.title, r.status, r.visibility, r.history_mode, r.history_hide, v.content
        FROM reports r JOIN versions v ON v.id = r.current_version_id WHERE r.id = :id`, { id });
      if (!r) continue;
      total++;
      const entry = auditEntry({
        title: r.title, content: r.content, history: store.historyOptions(r),
        note: [STATUS[r.status] || r.status, r.visibility === 'private' ? '私密' : '', r.history_mode === 'keep' ? '本篇整篇保留' : ''].filter(Boolean).join('·'),
      });
      if (entry.hidden) hiddenDocs++;
      if (entry.suspect) suspectDocs++;
      lines.push(...entry.lines);
      r.content = null;
    }
    console.log([...lines, '', auditFooter(total, hiddenDocs, suspectDocs)].join('\n'));
  } else if (cmd === 'rerender') {
    if (arg === '--disable-inline-images') {
      const res = store.disableInlineImages('cli');
      console.log(`${res.disabled ? '已停用内联图片并' : '内联图片已处于停用状态，'}重渲染 ${res.rerendered} 个版本`);
    } else {
      db.run('UPDATE versions SET render_rev = 0');
      console.log(`已重渲染 ${store.rerenderStale()} 个版本`);
    }
  } else if (cmd === 'briefings-recover') {
    // Run while the public application is stopped, after restoring a database.
    const briefings = createBriefingStore(db, { store, publicUrl: config.publicUrl, draftTtlDays: config.draftTtlDays });
    const oauth = createBriefingOAuth(db, { briefings, store, publicUrl: config.publicUrl });
    const reportOauth = createReportOAuth(db, { store, publicUrl: config.publicUrl });
    const result = db.tx(() => {
      const fixed = briefings.invalidateAfterRestore('cli').fixed_tokens;
      oauth.invalidateAfterRestore('cli');
      reportOauth.invalidateAfterRestore('cli');
      const sessions = store.deleteAllSessions();
      store.audit('cli', 'briefing.restore_recovery', '', { fixedDisabled: fixed, sessionsRevoked: sessions });
      return { fixed, sessions };
    });
    console.log(`恢复保护已完成：${result.fixed} 个固定凭据停用，OAuth 授权失效，${result.sessions} 个会话撤销，自动上架暂停。客户端 ID 保留供重新授权。`);
  } else if (cmd === 'schema-version') {
    console.log(db.getMeta('schema_version') || '0');
  } else {
    console.log('用法：node src/tasks.js backup | reset-password <新密码> | disable-2fa | revoke-sessions | rerender [--disable-inline-images] | briefings-recover | schema-version');
    process.exitCode = 1;
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  db.close();
}
