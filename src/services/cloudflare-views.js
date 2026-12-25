// Cloudflare 访问统计协调服务：独立开关、内存缓存/负缓存、并发合并、容量淘汰与脱敏告警日志。
import {
  analyticsConfigStatus,
  buildViewsWindow,
  createCloudflareAnalytics,
} from '../lib/cloudflare-analytics.js';
import { sanitizeErrorMessage } from '../lib/cloudflare-purge.js';

const ENABLED_META = 'cloudflare_views_enabled';
const DEFAULT_TTL_MS = 300_000;
const DEFAULT_NEGATIVE_TTL_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 500;

const isCount = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && Number.isSafeInteger(value);

export function createCloudflareViews({
  db,
  config = {},
  store,
  log,
  fetchImpl,
  fetch: fetchAlias,
  analytics,
  timeoutMs,
  clock = Date.now,
  ttlMs = DEFAULT_TTL_MS,
  negativeTtlMs = DEFAULT_NEGATIVE_TTL_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
} = {}) {
  const fetchToUse = fetchImpl !== undefined ? fetchImpl : (fetchAlias !== undefined ? fetchAlias : globalThis.fetch);
  const analyticsClient = analytics || createCloudflareAnalytics(config, fetchToUse, { timeoutMs });
  const logger = log && typeof log === 'object' ? log : {};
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

  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0 ? Number(ttlMs) : DEFAULT_TTL_MS;
  const negativeTtl = Number.isFinite(Number(negativeTtlMs)) && Number(negativeTtlMs) >= 0
    ? Number(negativeTtlMs)
    : DEFAULT_NEGATIVE_TTL_MS;
  const capacity = Number.isFinite(Number(maxEntries)) && Number(maxEntries) >= 1
    ? Math.floor(Number(maxEntries))
    : DEFAULT_MAX_ENTRIES;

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
        code: 'CLOUDFLARE_VIEWS_AUDIT_FAILED',
        target,
        error: sanitize(error?.message || error),
      }, 'Cloudflare 访问统计审计写入失败');
      return false;
    }
  };

  const isEnabled = () => db.getMeta(ENABLED_META) !== '0';
  function setEnabled(value, actor = 'system') {
    const enabled = value === true || value === 1 || ['1', 'true', 'on'].includes(String(value ?? '').toLowerCase());
    db.setMeta(ENABLED_META, enabled ? '1' : '0');
    writeAudit(actor || 'system', 'settings.cloudflare.views', '', { enabled });
    return enabled;
  }

  const configStatus = () => (typeof analyticsClient?.configStatus === 'function'
    ? analyticsClient.configStatus()
    : analyticsConfigStatus(config));
  const adminState = () => {
    const info = configStatus();
    return { enabled: isEnabled(), configured: Boolean(info?.configured), missing: Array.isArray(info?.missing) ? info.missing : [] };
  };
  const status = () => ({ ...configStatus(), enabled: isEnabled() });

  const cache = new Map();
  const inFlight = new Map();

  function cacheSet(key, result, entryTtl, nowMs) {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, { expiresAt: nowMs + entryTtl, result });
    while (cache.size > capacity) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function normalizeFailure(result) {
    const statusValue = typeof result?.status === 'string' && result.status ? result.status : 'failed';
    const httpStatus = Number.isFinite(Number(result?.httpStatus)) ? Number(result.httpStatus) : undefined;
    const error = result?.error ? sanitize(result.error) : '';
    const missing = Array.isArray(result?.missing)
      ? result.missing.filter((name) => typeof name === 'string' && name)
      : undefined;
    return {
      ok: false,
      status: statusValue,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(missing && missing.length ? { missing } : {}),
      ...(error ? { error } : {}),
    };
  }

  async function getPageViews(canonicalPath) {
    if (!isEnabled()) return { ok: false, status: 'disabled' };
    const readiness = configStatus();
    if (!readiness || readiness.configured !== true) {
      return {
        ok: false,
        status: 'unconfigured',
        missing: Array.isArray(readiness?.missing) ? readiness.missing : [],
      };
    }
    const rawNow = typeof clock === 'function' ? clock() : Date.now();
    const nowMs = Number.isFinite(Number(rawNow)) ? Number(rawNow) : Date.now();
    const window = buildViewsWindow(nowMs);
    const key = `${window.localDate}:${canonicalPath}`;
    const hit = cache.get(key);
    if (hit) {
      if (hit.expiresAt > nowMs) return { ...hit.result };
      cache.delete(key);
    }
    if (inFlight.has(key)) return inFlight.get(key);

    const task = (async () => {
      let result;
      try {
        result = await analyticsClient.fetchPageViews(canonicalPath, { nowMs });
      } catch (error) {
        result = { ok: false, status: 'failed', error: sanitize(error?.message || error) };
      }
      if (result && result.ok === true && isCount(result.today) && isCount(result.last30)) {
        const success = { ok: true, today: result.today, last30: result.last30 };
        cacheSet(key, success, ttl, nowMs);
        return success;
      }
      if (result && result.ok === true) {
        result = { ok: false, status: 'failed', error: sanitize('Cloudflare 访问统计返回无效计数') };
      }
      const failure = normalizeFailure(result);
      logWarn({
        code: 'CLOUDFLARE_VIEWS_QUERY_FAILED',
        path: canonicalPath,
        status: failure.status,
        ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
        ...(failure.error ? { error: failure.error } : {}),
      }, 'Cloudflare 访问统计查询未完成');
      cacheSet(key, failure, negativeTtl, nowMs);
      return failure;
    })();
    const tracked = task.finally(() => {
      if (inFlight.get(key) === tracked) inFlight.delete(key);
    });
    inFlight.set(key, tracked);
    return tracked;
  }

  return {
    isEnabled,
    setEnabled,
    configStatus,
    status,
    adminState,
    getPageViews,
  };
}
