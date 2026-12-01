// 由 deploy.sh 通过 stdin 在现有站点容器中执行，仅读取生产 SQLite。
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

let db;
try {
  db = new DatabaseSync(join(process.env.DATA_DIR || './data', 'site.db'), { readOnly: true });
  db.exec('PRAGMA busy_timeout=3000; BEGIN');
  const meta = db.prepare('SELECT value FROM meta WHERE key = ?');
  const mode = meta.get('discussion_maintenance_mode')?.value;
  const raw = meta.get('discussion_maintenance_gate')?.value;
  const generation = Number(meta.get('discussion_maintenance_generation')?.value);
  let gate;
  try {
    gate = JSON.parse(raw || 'null');
  } catch {
    throw new Error('维护状态无法解析');
  }
  // 损坏状态也会令线上执行器暂停，但不能被当作管理员已明确开启维护。
  if (mode !== 'maintenance' || gate?.mode !== 'maintenance'
      || !Number.isSafeInteger(generation) || generation < 1 || gate.maintenanceGeneration !== generation) {
    throw new Error('尚未确认管理员开启维护模式');
  }
  if (db.prepare("SELECT 1 FROM topics WHERE status = 'discussing' LIMIT 1").get()) {
    throw new Error('仍有讨论中的议题');
  }
  console.log('已确认维护开启且无在途讨论');
} catch (error) {
  console.error(`自动部署维护检查未通过：${error.message}`);
  process.exitCode = 1;
} finally {
  db?.close();
}
