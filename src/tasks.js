// 运维命令：node src/tasks.js <命令>
//   backup                 立即备份数据库，输出备份文件路径
//   reset-password <密码>  重置管理员密码（忘记密码时使用），并使所有会话失效
//   rerender               按当前渲染规则重渲染全部版本
import { config } from './config.js';
import { openDb } from './db.js';
import { createStore } from './services/store.js';
import { hashPassword } from './lib/auth.js';

const [cmd, arg] = process.argv.slice(2);
const db = openDb(config.dbPath);
const store = createStore(db);

try {
  if (cmd === 'backup') {
    console.log(store.backup(config.backupDir));
  } else if (cmd === 'reset-password') {
    if (!arg || arg.length < 10) throw new Error('新密码至少 10 个字符');
    db.setMeta('admin_password_hash', hashPassword(arg));
    db.setMeta('session_epoch', String(Number(db.getMeta('session_epoch') || 0) + 1));
    store.audit('cli', 'password.change');
    console.log('管理员密码已重置');
  } else if (cmd === 'rerender') {
    db.run('UPDATE versions SET render_rev = 0');
    console.log(`已重渲染 ${store.rerenderStale()} 个版本`);
  } else {
    console.log('用法：node src/tasks.js backup | reset-password <新密码> | rerender');
    process.exitCode = 1;
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  db.close();
}
