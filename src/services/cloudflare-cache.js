// Cloudflare 缓存刷新协调服务：全局开关、变更快照派生、异步自动刷新与手工兜底刷新。
import { createThrottle } from '../lib/auth.js';
import {
  configStatus as purgeConfigStatus,
  createCloudflarePurger,
  sanitizeErrorMessage,
} from '../lib/cloudflare-purge.js';

const ENABLED_META = 'cloudflare_purge_enabled';
const MANUAL_COOLDOWN_MS = 10_000;
const MANUAL_PER_MINUTE = 20;

function unionPaths(before = [], after = []) {
  const seen = new Set();
  const out = [];
  for (const list of [before, after]) {
    if (!Array.isArray(list)) continue;
    for (const path of list) {
      if (typeof path !== 'string' || !path || seen.has(path)) continue;
      seen.add(path);
      out.push(path);
    }
  }
  return out;
}

function reportPaths(db, report) {
  const enc = encodeURIComponent(String(report.slug ?? ''));
  const paths = [`/r/${enc}`, `/r/${enc}/raw.md`];
  const current = report.current_version_id != null
    ? db.get('SELECT seq FROM versions WHERE id = :vid AND report_id = :rid', {
      vid: Number(report.current_version_id), rid: Number(report.id),
    })
    : null;
  if (current) paths.push(`/r/${enc}/v/${current.seq}/raw.md`);
  const versions = db.all(
    'SELECT seq FROM versions WHERE report_id = :id AND staged = 0 AND public_visible = 1 ORDER BY seq',
    { id: Number(report.id) },
  );
  for (const version of versions) {
    paths.push(`/r/${enc}/v/${version.seq}`, `/r/${enc}/v/${version.seq}/raw.md`);
  }
  return [...new Set(paths)];
}

/** 报告当前公开可访问的规范站内路径；未上架、非公开或无当前版本时为空。 */
export function reportPublicPaths(db, reportId) {
  const id = Number(reportId);
  if (!Number.isSafeInteger(id) || id <= 0) return [];
  const report = db.get('SELECT id, slug, status, visibility, current_version_id FROM reports WHERE id = :id', { id });
  if (!report || report.status !== 'published' || report.visibility !== 'public' || report.current_version_id == null) return [];
  return reportPaths(db, report);
}

/** 手工兜底派生：只要报告记录存在即清理其规范路径（允许已下架、改私密或草稿）。 */
export function reportManualPaths(db, reportId) {
  const id = Number(reportId);
  if (!Number.isSafeInteger(id) || id <= 0) return [];
  const report = db.get('SELECT id, slug, current_version_id FROM reports WHERE id = :id', { id });
  return report ? reportPaths(db, report) : [];
}

/** 资讯当前公开可访问的规范站内路径；非已上架或无当前版本时为空。 */
export function briefingPublicPaths(db, briefingId) {
  if (briefingId == null || briefingId === '') return [];
  const row = db.get('SELECT id, slug, status, current_version_id FROM briefings WHERE id = :id', { id: String(briefingId) });
  if (!row || row.status !== 'published' || row.current_version_id == null) return [];
  return [`/briefings/${encodeURIComponent(String(row.slug ?? ''))}`];
}

/** 资讯手工兜底派生：记录存在即可清理其规范路径（含已下架、已删除或退役记录）。 */
export function briefingManualPaths(db, briefingId) {
  if (briefingId == null || briefingId === '') return [];
  const row = db.get('SELECT id, slug FROM briefings WHERE id = :id', { id: String(briefingId) });
  if (!row) return [];
  return [`/briefings/${encodeURIComponent(String(row.slug ?? ''))}`];
}

export function createCloudflareCache({
  db,
  config = {},
  store,
  log,
  fetchImpl,
  fetch: fetchAlias,
  purger,
  timeoutMs,
  manualCooldownMs = MANUAL_COOLDOWN_MS,
  manualPerMinute = MANUAL_PER_MINUTE,
} = {}) {
  const fetchToUse = fetchImpl !== undefined ? fetchImpl : (fetchAlias !== undefined ? fetchAlias : globalThis.fetch);
  const purgeClient = purger || createCloudflarePurger(config, fetchToUse, { timeoutMs });
  const logger = log && typeof log === 'object' ? log : {};
  const logInfo = (fields, msg) => {
    if (typeof logger.info !== 'function') return;
    try { logger.info(fields, msg); } catch { /* 日志异常不阻断业务 */ }
  };
  const logWarn = (fields, msg) => {
    if (typeof logger.warn !== 'function') return;
    try { logger.warn(fields, msg); } catch { /* 日志异常不阻断业务 */ }
  };
  const cloudflareConfig = () => (config && typeof config.cloudflare === 'object' && config.cloudflare ? config.cloudflare : config);
  const tokenValue = () => {
    const cf = cloudflareConfig();
    return String(cf?.apiToken ?? cf?.CLOUDFLARE_API_TOKEN ?? '');
  };
  const zoneValue = () => {
    const cf = cloudflareConfig();
    return String(cf?.zoneId ?? cf?.CLOUDFLARE_ZONE_ID ?? '');
  };
  const sanitize = (value) => sanitizeErrorMessage(value, tokenValue(), zoneValue());
  const rawAudit = (actor, action, target, detail) => {
    if (store && typeof store.audit === 'function') {
      store.audit(actor, action, target, detail);
      return;
    }
    db.run('INSERT INTO audit(at, actor, action, target, detail) VALUES(:at,:actor,:action,:target,:detail)', {
      at: new Date().toISOString(),
      actor: actor || 'system',
      action,
      target: String(target || ''),
      detail: typeof detail === 'string' ? detail : JSON.stringify(detail ?? ''),
    });
  };
  const writeAudit = (actor, action, target, detail) => {
    try {
      rawAudit(actor, action, target, detail);
      return true;
    } catch (error) {
      logWarn({
        code: 'CLOUDFLARE_PURGE_AUDIT_FAILED',
        target,
        error: sanitize(error?.message || error),
      }, 'Cloudflare 缓存刷新审计写入失败');
      return false;
    }
  };

  const isEnabled = () => db.getMeta(ENABLED_META) !== '0';
  function setEnabled(value, actor = 'system') {
    const enabled = value === true || value === 1 || ['1', 'true', 'on'].includes(String(value ?? '').toLowerCase());
    db.setMeta(ENABLED_META, enabled ? '1' : '0');
    writeAudit(actor || 'system', 'settings.cloudflare', '', { enabled });
    return enabled;
  }

  const configStatus = () => purgeConfigStatus(config);
  const adminState = () => {
    const info = configStatus();
    return { enabled: isEnabled(), configured: info.configured, missing: info.missing };
  };
  const status = () => ({ ...configStatus(), enabled: isEnabled() });

  const cooldown = Number.isFinite(Number(manualCooldownMs)) && Number(manualCooldownMs) >= 0
    ? Number(manualCooldownMs)
    : MANUAL_COOLDOWN_MS;
  const perMinute = Number.isFinite(Number(manualPerMinute)) && Number(manualPerMinute) >= 0
    ? Number(manualPerMinute)
    : MANUAL_PER_MINUTE;
  const objectThrottle = createThrottle({ max: 1, windowMs: cooldown });
  const actorThrottle = createThrottle({ max: perMinute, windowMs: 60_000 });

  const inFlight = new Set();
  function schedule(taskFn) {
    const task = Promise.resolve().then(taskFn).catch((error) => {
      logWarn({
        code: 'CLOUDFLARE_PURGE_AUTO_ERROR',
        error: sanitize(error?.message || error),
      }, 'Cloudflare 自动缓存刷新任务异常');
    });
    inFlight.add(task);
    task.then(() => inFlight.delete(task), () => inFlight.delete(task));
    return task;
  }
  async function drain() {
    while (inFlight.size) await Promise.allSettled([...inFlight]);
  }

  function purgeAuto(input = {}) {
    if (!isEnabled()) return false;
    const type = input.type === 'briefing' ? 'briefing' : 'report';
    const paths = unionPaths(
      input.beforePaths ?? input.before ?? [],
      input.afterPaths ?? input.after ?? [],
    );
    if (!paths.length) return false;
    const slug = input.slug != null ? String(input.slug) : '';
    const id = input.id ?? input.reportId ?? input.briefingId ?? '';
    const target = `${type}:${slug || id}`;
    const reason = input.reason ? String(input.reason).slice(0, 80) : 'mutation';
    schedule(async () => {
      let result;
      try {
        result = await purgeClient.purgePaths(paths);
      } catch (error) {
        result = {
          ok: false,
          status: 'failed',
          requested: paths.length,
          purged: 0,
          batches: 0,
          error: sanitize(error?.message || error),
        };
      }
      if (!result || typeof result !== 'object') {
        result = { ok: false, status: 'failed', requested: paths.length, purged: 0, batches: 0, error: 'Cloudflare 刷新返回无效结果' };
      }
      const safeError = result.error ? sanitize(result.error) : '';
      const detail = {
        trigger: 'auto',
        reason,
        status: result.status,
        urls: Number.isFinite(result.requested) ? result.requested : paths.length,
        purged: Number.isFinite(result.purged) ? result.purged : 0,
        batches: Number.isFinite(result.batches) ? result.batches : 0,
        ...(Array.isArray(result.missing) && result.missing.length ? { missing: result.missing } : {}),
        ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
        ...(safeError ? { error: safeError } : {}),
      };
      writeAudit('system', 'cloudflare.purge.auto', target, detail);
      const fields = {
        code: result.ok === true ? 'CLOUDFLARE_PURGE_AUTO_OK' : 'CLOUDFLARE_PURGE_AUTO_FAILED',
        target,
        reason,
        status: result.status,
        urls: detail.urls,
        purged: detail.purged,
        batches: detail.batches,
        ...(detail.httpStatus !== undefined ? { httpStatus: detail.httpStatus } : {}),
        ...(detail.missing ? { missing: detail.missing } : {}),
        ...(safeError ? { error: safeError } : {}),
      };
      if (result.ok === true) logInfo(fields, 'Cloudflare 自动缓存刷新完成');
      else logWarn(fields, 'Cloudflare 自动缓存刷新未完成');
      return result;
    });
    return true;
  }
  const purgeAutoReport = (event = {}) => purgeAuto({ type: 'report', ...event });
  const purgeAutoBriefing = (event = {}) => purgeAuto({ type: 'briefing', ...event });

  async function purgeManual(type, targetObjectOrId, actor = 'admin') {
    const id = targetObjectOrId && typeof targetObjectOrId === 'object' ? targetObjectOrId.id : targetObjectOrId;
    const paths = type === 'briefing' ? briefingManualPaths(db, id) : reportManualPaths(db, id);
    if (!paths.length) {
      return {
        ok: false,
        status: 'not_found',
        requested: 0,
        purged: 0,
        batches: 0,
        flashType: 'error',
        flashText: type === 'briefing' ? '简报不存在' : '报告不存在',
      };
    }
    let slug = targetObjectOrId && typeof targetObjectOrId === 'object' ? targetObjectOrId.slug : '';
    if (!slug) {
      const row = type === 'briefing'
        ? db.get('SELECT slug FROM briefings WHERE id = :id', { id: String(id) })
        : db.get('SELECT slug FROM reports WHERE id = :id', { id: Number(id) });
      slug = row?.slug || '';
    }
    const target = `${type}:${slug || id}`;
    const auditActor = actor || 'admin';

    if (!isEnabled()) {
      const detail = { trigger: 'manual', status: 'disabled', urls: paths.length, purged: 0, batches: 0 };
      writeAudit(auditActor, 'cloudflare.purge.manual', target, detail);
      logWarn({
        code: 'CLOUDFLARE_PURGE_MANUAL_DISABLED', target, actor: auditActor, status: 'disabled', urls: paths.length,
      }, 'Cloudflare 手工缓存刷新未执行：全局开关已关闭');
      return {
        ok: false,
        status: 'disabled',
        requested: paths.length,
        purged: 0,
        batches: 0,
        flashType: 'warn',
        flashText: 'Cloudflare 缓存刷新已在系统设置中关闭，未执行刷新',
      };
    }

    const readiness = configStatus();
    if (!readiness.configured) {
      const detail = {
        trigger: 'manual', status: 'unconfigured', urls: paths.length, purged: 0, batches: 0, missing: readiness.missing,
      };
      writeAudit(auditActor, 'cloudflare.purge.manual', target, detail);
      logWarn({
        code: 'CLOUDFLARE_PURGE_MANUAL_UNCONFIGURED',
        target,
        actor: auditActor,
        status: 'unconfigured',
        urls: paths.length,
        missing: readiness.missing,
      }, 'Cloudflare 手工缓存刷新未执行：凭据未配置');
      return {
        ok: false,
        status: 'unconfigured',
        missing: readiness.missing,
        requested: paths.length,
        purged: 0,
        batches: 0,
        flashType: 'warn',
        flashText: `未配置 Cloudflare 缓存刷新（缺少：${readiness.missing.join('、')}），未执行刷新`,
      };
    }

    const allowedObject = objectThrottle(`${type}:${String(id)}`);
    const allowedActor = actorThrottle(`actor:${String(auditActor)}`);
    if (!allowedObject || !allowedActor) {
      const detail = { trigger: 'manual', status: 'throttled', urls: paths.length, purged: 0, batches: 0 };
      writeAudit(auditActor, 'cloudflare.purge.manual', target, detail);
      logWarn({
        code: 'CLOUDFLARE_PURGE_MANUAL_THROTTLED', target, actor: auditActor, status: 'throttled', urls: paths.length,
      }, 'Cloudflare 手工缓存刷新被限流');
      return {
        ok: false,
        status: 'throttled',
        requested: paths.length,
        purged: 0,
        batches: 0,
        flashType: 'warn',
        flashText: '操作过于频繁，请稍后再试',
      };
    }

    let result;
    try {
      result = await purgeClient.purgePaths(paths);
    } catch (error) {
      result = {
        ok: false,
        status: 'failed',
        requested: paths.length,
        purged: 0,
        batches: 0,
        error: sanitize(error?.message || error),
      };
    }
    if (!result || typeof result !== 'object') {
      result = { ok: false, status: 'failed', requested: paths.length, purged: 0, batches: 0, error: 'Cloudflare 刷新返回无效结果' };
    }
    const safeError = result.error ? sanitize(result.error) : '';
    const requested = Number.isFinite(result.requested) ? result.requested : paths.length;
    const purged = Number.isFinite(result.purged) ? result.purged : 0;
    const batches = Number.isFinite(result.batches) ? result.batches : 0;
    const detail = {
      trigger: 'manual',
      status: result.status,
      urls: requested,
      purged,
      batches,
      ...(Array.isArray(result.missing) && result.missing.length ? { missing: result.missing } : {}),
      ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
      ...(safeError ? { error: safeError } : {}),
    };
    writeAudit(auditActor, 'cloudflare.purge.manual', target, detail);
    const fields = {
      code: result.ok === true ? 'CLOUDFLARE_PURGE_MANUAL_OK' : 'CLOUDFLARE_PURGE_MANUAL_FAILED',
      target,
      actor: auditActor,
      status: result.status,
      urls: requested,
      purged,
      batches,
      ...(detail.httpStatus !== undefined ? { httpStatus: detail.httpStatus } : {}),
      ...(detail.missing ? { missing: detail.missing } : {}),
      ...(safeError ? { error: safeError } : {}),
    };
    if (result.ok === true) logInfo(fields, 'Cloudflare 手工缓存刷新完成');
    else logWarn(fields, 'Cloudflare 手工缓存刷新未完成');

    let flashType = 'error';
    let flashText = '';
    if (result.ok === true) {
      flashType = 'ok';
      flashText = `已刷新 Cloudflare 缓存（共 ${purged} 个 URL）`;
    } else if (result.status === 'unconfigured') {
      flashType = 'warn';
      const missing = Array.isArray(result.missing) && result.missing.length ? result.missing : readiness.missing;
      flashText = `未配置 Cloudflare 缓存刷新（缺少：${missing.join('、')}），未执行刷新`;
    } else if (result.status === 'disabled') {
      flashType = 'warn';
      flashText = 'Cloudflare 缓存刷新已在系统设置中关闭，未执行刷新';
    } else if (result.status === 'timeout') {
      flashType = 'error';
      flashText = `刷新 Cloudflare 缓存超时（已成功 ${purged}/${requested} 个 URL）`;
    } else {
      flashType = 'error';
      flashText = `刷新 Cloudflare 缓存失败（已成功 ${purged}/${requested} 个 URL）${safeError ? `：${safeError}` : ''}`;
    }
    return { ...result, requested, purged, batches, flashType, flashText };
  }

  const purgeManualReport = (reportOrId, actor = 'admin') => purgeManual('report', reportOrId, actor);
  const purgeManualBriefing = (briefingOrId, actor = 'admin') => purgeManual('briefing', briefingOrId, actor);

  return {
    isEnabled,
    setEnabled,
    configStatus,
    status,
    adminState,
    purgeAuto,
    purgeAutoReport,
    purgeAutoBriefing,
    purgeManualReport,
    purgeManualBriefing,
    drain,
  };
}
