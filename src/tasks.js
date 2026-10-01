// 运维命令：node src/tasks.js <命令>
//   backup                 立即备份数据库，输出备份文件路径
//   reset-password <密码>  重置管理员密码（忘记密码时使用），并使所有会话失效；同时输出当前用户名
//   disable-2fa            停用两步验证（验证器丢失时使用），并使所有会话失效
//   revoke-sessions        使所有后台会话失效
//   rerender               按当前渲染规则重渲染全部版本
import { config } from './config.js';
import { openDb } from './db.js';
import { createStore, ADMIN_PASSWORD_MIN } from './services/store.js';
import { hashPassword } from './lib/auth.js';

// 生成的备份等文件仅属主可读写
process.umask(0o077);

const [cmd, arg] = process.argv.slice(2);
const db = openDb(config.dbPath);
const store = createStore(db);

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
  } else if (cmd === 'rerender') {
    db.run('UPDATE versions SET render_rev = 0');
    console.log(`已重渲染 ${store.rerenderStale()} 个版本`);
  } else {
    console.log('用法：node src/tasks.js backup | reset-password <新密码> | disable-2fa | revoke-sessions | rerender');
    process.exitCode = 1;
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  db.close();
}
