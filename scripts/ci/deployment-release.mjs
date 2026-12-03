// 通过 docker exec 的 stdin 注入，首次启用时也能在旧镜像中操作站点数据库。
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const modeKey = 'discussion_maintenance_mode';
const gateKey = 'discussion_maintenance_gate';
const generationKey = 'discussion_maintenance_generation';
const receiptKey = 'deployment_release_receipt';
const shaPattern = /^[0-9a-f]{40}$/;
const ownerPattern = /^gha-[1-9][0-9]*-[1-9][0-9]*$/;

export function deploymentRelease(db, action, { owner, sha, generation, since, workerVersion, pinned, previousRevision }) {
  if (!ownerPattern.test(owner || '') || !shaPattern.test(sha || '')) {
    throw new Error('部署归属或提交格式无效');
  }
  const meta = db.prepare('SELECT value FROM meta WHERE key = ?');
  const get = (key) => meta.get(key)?.value ?? null;
  const write = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  function guard() {
    const mode = get(modeKey);
    const raw = get(gateKey);
    const rawGeneration = get(generationKey);
    if ((mode === null || mode === 'normal') && raw === null && rawGeneration === null) {
      return { mode: 'normal', maintenanceGeneration: 1 };
    }
    const gate = JSON.parse(raw);
    const current = Number(rawGeneration);
    if (!gate || !['normal', 'maintenance', 'validation'].includes(mode) || gate.mode !== mode
        || !Number.isSafeInteger(current) || current < 1 || gate.maintenanceGeneration !== current) {
      throw new Error('现有维护状态无法确认，请由管理员核对');
    }
    return gate;
  }
  function idle() {
    if (db.prepare("SELECT 1 FROM topics WHERE status = 'discussing' LIMIT 1").get()) {
      throw new Error('仍有正在讨论的议题，待空闲后重新发起部署');
    }
  }
  function owns(gate) {
    if (!Number.isSafeInteger(generation) || gate.mode !== 'maintenance' || gate.maintenanceGeneration !== generation
        || gate.deployment?.owner !== owner || gate.deployment.sha !== sha) {
      throw new Error('维护归属或代次已变化，保留当前维护状态');
    }
  }
  function previousAcceptedSha(gate) {
    let receipt;
    try { receipt = JSON.parse(get(receiptKey)); } catch { return ''; }
    return shaPattern.test(previousRevision || '') && receipt?.sha === previousRevision
      && ownerPattern.test(receipt.owner || '') && Number.isSafeInteger(receipt.generation)
      && receipt.generation > 1 && receipt.generation <= gate.maintenanceGeneration ? previousRevision : '';
  }
  function checkWorker(after, states) {
    const status = JSON.parse(get('worker_status'));
    const at = Date.parse(status?.at);
    const age = Date.now() - at;
    if (!Number.isFinite(after) || !Number.isFinite(at) || at <= after || age < 0 || age > 120_000
        || !/^\d+\.\d+\.\d+$/.test(workerVersion || '') || !shaPattern.test(pinned || '')
        || status.version !== workerVersion || !states.includes(status.state)
        || status.discussion?.commit !== pinned || status.discussion.pinned !== pinned || status.discussion.verified !== true) {
      throw new Error('尚无本次发布后的就绪心跳，或执行器版本与讨论组锁定提交不一致');
    }
  }
  function update(gate, mode, deployment) {
    const next = gate.maintenanceGeneration + 1;
    if (!Number.isSafeInteger(next)) throw new Error('维护代次已超出范围');
    write.run(modeKey, mode);
    write.run(generationKey, String(next));
    write.run(gateKey, JSON.stringify({ mode, gateRevision: randomUUID(), maintenanceGeneration: next,
      validationRunId: null, allowlist: [], ...(deployment && { deployment }) }));
    db.prepare('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), `deployment:${owner}`, `deployment.maintenance.${action}`, sha,
        JSON.stringify({ mode, generation: next }));
    return next;
  }

  if (!['acquire', 'check', 'release', 'accepted', 'accepted-baseline', 'worker', 'worker-live'].includes(action)) throw new Error('未知部署维护操作');
  const writing = action === 'acquire' || action === 'release';
  // 与议题领取使用同一 SQLite 写事务，读取与设置之间没有其他写入窗口。
  db.exec(writing ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const gate = guard();
    let result;
    if (action === 'acquire') {
      if (gate.mode !== 'normal') throw new Error('已有维护或封闭验收，请由当前所有者处理');
      idle();
      const baseline = previousAcceptedSha(gate);
      result = update(gate, 'maintenance', { owner, sha, ...(baseline && { previousAcceptedSha: baseline }) });
    } else if (action === 'accepted' || action === 'accepted-baseline' || action === 'worker-live') {
      const receipt = JSON.parse(get(receiptKey));
      if (receipt?.owner !== owner || receipt.sha !== sha || receipt.generation !== gate.maintenanceGeneration
          || gate.mode !== 'normal') throw new Error('本次部署的验收记录已失效或缺失');
      if (action === 'worker-live') checkWorker(0, ['idle', 'running', 'waiting', 'checking']);
      result = action === 'accepted-baseline'
        ? (shaPattern.test(receipt.previousAcceptedSha || '') ? receipt.previousAcceptedSha : '') : sha;
    } else {
      owns(gate);
      idle();
      if (action === 'release') {
        const next = update(gate, 'normal', null);
        const baseline = gate.deployment.previousAcceptedSha;
        write.run(receiptKey, JSON.stringify({ owner, sha, generation: next,
          ...(shaPattern.test(baseline || '') && { previousAcceptedSha: baseline }) }));
        result = sha;
      } else if (action === 'worker') {
        checkWorker(since, ['idle']);
        result = sha;
      } else result = generation;
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

if (process.argv[1] === '-' || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  const [, , action, owner, sha, rawGeneration, rawSince, workerVersion, pinned] = process.argv;
  const data = process.env.DATA_DIR || './data';
  const backup = action === 'backup';
  let db;
  try {
    db = new DatabaseSync(join(data, 'site.db'), { readOnly: !['acquire', 'release', 'backup'].includes(action) });
    db.exec('PRAGMA busy_timeout=3000');
    const params = { owner, sha, generation: Number(rawGeneration), since: Number(rawSince), workerVersion, pinned,
      previousRevision: action === 'acquire' ? rawSince : undefined };
    const result = deploymentRelease(db, backup ? 'check' : action, params);
    if (backup) {
      process.umask(0o077);
      const dir = join(data, 'backups');
      mkdirSync(dir, { recursive: true });
      const name = `release-${owner}.db`;
      db.prepare('VACUUM INTO ?').run(join(dir, name));
      const copy = new DatabaseSync(join(dir, name), { readOnly: true });
      try {
        if (copy.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('数据库备份完整性核验失败');
        deploymentRelease(copy, 'check', params);
      } finally { copy.close(); }
      console.log(name);
    } else console.log(result);
  } catch (error) {
    console.error(`发布维护检查失败：${error.message}`);
    process.exitCode = 1;
  } finally { db?.close(); }
}
