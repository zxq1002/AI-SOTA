// Cloudflare GraphQL 访问统计只读客户端：复用现有 Zone ID/API Token，单次 POST 查询今日与近 30 天。
import { trustedSiteOrigin } from './site-url.js';
import { sanitizeErrorMessage } from './cloudflare-purge.js';

export const CLOUDFLARE_GRAPHQL_ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
export const CLOUDFLARE_ANALYTICS_TIMEOUT_MS = 5000;
export const CLOUDFLARE_VIEWS_LIMIT = 1000;
const ZONE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BEIJING_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 24 * 3600_000;

function configValues(config) {
  const root = config && typeof config === 'object' ? config : {};
  const cf = root.cloudflare && typeof root.cloudflare === 'object' ? root.cloudflare : root;
  // 生产配置会去掉 PUBLIC_URL 尾斜杠（例如仅 / 会变成空串），访问统计须优先校验原值以避免误判为未配置而省略 host 过滤
  const rawPublicUrl = root.publicUrlRaw;
  const publicUrl = typeof rawPublicUrl === 'string' && rawPublicUrl !== ''
    ? rawPublicUrl
    : (root.publicUrl ?? root.PUBLIC_URL ?? cf.publicUrl ?? '');
  return {
    zoneId: String(cf.zoneId ?? cf.CLOUDFLARE_ZONE_ID ?? '').trim(),
    apiToken: String(cf.apiToken ?? cf.CLOUDFLARE_API_TOKEN ?? '').trim(),
    publicUrl,
  };
}

/**
 * 配置就绪判定：绝不返回凭据或原始 PUBLIC_URL 值。
 * 未配置 PUBLIC_URL（空或全空白）时省略 host 过滤；已配置但无效时必须判定未就绪，避免静默串数。
 */
export function analyticsConfigStatus(config = {}) {
  const { zoneId, apiToken, publicUrl } = configValues(config);
  const hasZoneId = ZONE_ID_RE.test(zoneId);
  const hasApiToken = Boolean(apiToken) && !/[\r\n]/.test(apiToken);
  const publicUrlText = typeof publicUrl === 'string' ? publicUrl : (publicUrl == null ? '' : String(publicUrl));
  const hasPublicUrl = publicUrlText.trim() !== '';
  const origin = hasPublicUrl ? trustedSiteOrigin(publicUrlText) : '';
  const hasValidPublicUrl = Boolean(origin);
  let host = '';
  if (hasValidPublicUrl) {
    try { host = new URL(origin).hostname; } catch { host = ''; }
  }
  const missing = [];
  if (!hasZoneId) missing.push('CLOUDFLARE_ZONE_ID');
  if (!hasApiToken) missing.push('CLOUDFLARE_API_TOKEN');
  if (hasPublicUrl && !hasValidPublicUrl) missing.push('PUBLIC_URL');
  return {
    configured: hasZoneId && hasApiToken && (!hasPublicUrl || hasValidPublicUrl),
    hasZoneId,
    hasApiToken,
    hasPublicUrl,
    hasValidPublicUrl,
    missing,
    host,
  };
}

/**
 * 计算北京时间自然日统计窗口：单次查询只取一次当前时刻，全部输出 ISO 8601 UTC。
 * 今日为本地当日 00:00 至查询时刻；近 30 天含今日（本地 29 天前 00:00 至查询时刻），严格小于 30 天上限。
 */
export function buildViewsWindow(nowMs = Date.now()) {
  const raw = Number(nowMs);
  const ms = Number.isFinite(raw) ? raw : Date.now();
  const bjMs = ms + BEIJING_OFFSET_MS;
  const localDate = new Date(bjMs).toISOString().slice(0, 10);
  const todayStartMs = Math.floor(bjMs / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS;
  const last30StartMs = todayStartMs - 29 * DAY_MS;
  return {
    localDate,
    todayStart: new Date(todayStartMs).toISOString(),
    last30Start: new Date(last30StartMs).toISOString(),
    end: new Date(ms).toISOString(),
  };
}

function buildPageViewsQuery(hasHost) {
  const hostVar = hasHost ? ', $host: string!' : '';
  const hostFilter = (indent) => (hasHost ? `${indent}clientRequestHTTPHost: $host\n` : '');
  return `query PageViews($zoneTag: string!, $path: string!, $todayStart: Time!, $last30Start: Time!, $end: Time!, $limit: uint64!${hostVar}) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      today: httpRequestsAdaptiveGroups(limit: $limit, filter: {
        clientRequestPath: $path
        requestSource: "eyeball"
        clientRequestHTTPMethodName: "GET"
${hostFilter('        ')}        datetime_geq: $todayStart
        datetime_leq: $end
      }) { count }
      last30: httpRequestsAdaptiveGroups(limit: $limit, filter: {
        clientRequestPath: $path
        requestSource: "eyeball"
        clientRequestHTTPMethodName: "GET"
${hostFilter('        ')}        datetime_geq: $last30Start
        datetime_leq: $end
      }) { count }
    }
  }
}`;
}

function describeGraphQlErrors(errors) {
  if (!Array.isArray(errors)) return '';
  const parts = errors.slice(0, 3).map((item) => {
    if (!item || typeof item !== 'object') return String(item ?? '');
    const code = item.code !== undefined && item.code !== null ? `[${item.code}] ` : '';
    return `${code}${item.message ?? ''}`.trim();
  }).filter(Boolean);
  return parts.join('; ');
}

function sumCounts(list) {
  if (!Array.isArray(list)) return null;
  let total = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') return null;
    const count = item.count;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || !Number.isSafeInteger(count)) return null;
    total += count;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

/**
 * 创建 Cloudflare GraphQL 访问统计客户端。
 * 未配置（含非空但无效的 PUBLIC_URL）时绝不发网络请求；错误信息统一脱敏。
 */
export function createCloudflareAnalytics(config = {}, fetchImpl = globalThis.fetch, opts = {}) {
  const configuredFetch = typeof fetchImpl === 'function' ? fetchImpl : null;
  const timeoutMs = Number.isFinite(Number(opts?.timeoutMs)) && Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs)
    : CLOUDFLARE_ANALYTICS_TIMEOUT_MS;
  const limit = Number.isFinite(Number(opts?.limit)) && Number.isInteger(Number(opts.limit)) && Number(opts.limit) > 0
    ? Number(opts.limit)
    : CLOUDFLARE_VIEWS_LIMIT;
  const { zoneId, apiToken } = configValues(config);
  const sanitize = (value) => sanitizeErrorMessage(value, apiToken, zoneId);

  function timeoutError() {
    const error = new Error(`Cloudflare 访问统计查询超时（${timeoutMs}ms）`);
    error.name = 'TimeoutError';
    return error;
  }

  async function requestQuery(path, nowMs) {
    const status = analyticsConfigStatus(config);
    if (!status.configured) {
      const missing = status.missing;
      return {
        ok: false,
        status: 'unconfigured',
        missing,
        error: `未配置或无效的 Cloudflare 访问统计配置（缺少或无效：${missing.join('、')}）`,
      };
    }
    if (typeof path !== 'string' || !path.startsWith('/') || path.length > 2048 || /[\u0000-\u001f\u007f]/.test(path)) {
      return { ok: false, status: 'failed', error: sanitize('统计路径无效') };
    }
    if (!configuredFetch) {
      return { ok: false, status: 'failed', error: sanitize('当前 Node 运行环境不支持 fetch') };
    }

    const window = buildViewsWindow(nowMs);
    const hasHost = Boolean(status.host);
    const query = buildPageViewsQuery(hasHost);
    const variables = {
      zoneTag: zoneId,
      path,
      todayStart: window.todayStart,
      last30Start: window.last30Start,
      end: window.end,
      limit,
    };
    if (hasHost) variables.host = status.host;

    const init = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
    };
    let signal;
    try {
      signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
    } catch { signal = undefined; }
    if (signal) init.signal = signal;

    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), timeoutMs);
      });
      const task = (async () => {
        let res;
        try {
          res = await configuredFetch(CLOUDFLARE_GRAPHQL_ENDPOINT, init);
        } catch (error) {
          if (init.signal?.aborted) throw timeoutError();
          throw error;
        }
        const httpStatus = Number(res?.status ?? 0);
        let body = null;
        let text = '';
        let parseError = null;
        if (res && typeof res.text === 'function') {
          text = await res.text();
          if (text) {
            try { body = JSON.parse(text); } catch { parseError = 'Cloudflare 响应不是有效 JSON'; }
          } else {
            parseError = 'Cloudflare 响应为空';
          }
        } else if (res && typeof res.json === 'function') {
          try { body = await res.json(); } catch { parseError = 'Cloudflare 响应不是有效 JSON'; }
        } else {
          parseError = 'Cloudflare 响应无效';
        }
        const httpOk = typeof res?.ok === 'boolean' ? res.ok : httpStatus >= 200 && httpStatus < 300;
        return { httpStatus, body, parseError, httpOk };
      })();
      task.catch(() => {});
      const out = await Promise.race([task, timeout]);
      const { httpStatus, body, parseError, httpOk } = out;
      if (!httpOk) {
        const graphErrors = body && Array.isArray(body.errors) && body.errors.length
          ? describeGraphQlErrors(body.errors) : '';
        return {
          ok: false,
          status: 'failed',
          httpStatus,
          error: sanitize(graphErrors || `HTTP ${httpStatus || 'error'}`),
        };
      }
      if (parseError) return { ok: false, status: 'failed', httpStatus, error: sanitize(parseError) };
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, status: 'failed', httpStatus, error: sanitize('Cloudflare 响应格式异常') };
      }
      if (body.errors !== undefined && body.errors !== null && !Array.isArray(body.errors)) {
        return { ok: false, status: 'failed', httpStatus, error: sanitize('Cloudflare GraphQL 响应格式异常') };
      }
      if (Array.isArray(body.errors) && body.errors.length) {
        return {
          ok: false,
          status: 'failed',
          httpStatus,
          error: sanitize(describeGraphQlErrors(body.errors) || 'Cloudflare GraphQL 返回错误'),
        };
      }
      const zones = body?.data?.viewer?.zones;
      if (!Array.isArray(zones) || zones.length === 0) {
        return {
          ok: false,
          status: 'failed',
          httpStatus,
          error: sanitize('Cloudflare GraphQL 未返回可访问的 zone（权限不足或 zone 无效）'),
        };
      }
      const zone = zones[0];
      if (!zone || typeof zone !== 'object') {
        return { ok: false, status: 'failed', httpStatus, error: sanitize('Cloudflare 响应格式异常') };
      }
      const today = sumCounts(zone.today);
      const last30 = sumCounts(zone.last30);
      if (today === null || last30 === null) {
        return { ok: false, status: 'failed', httpStatus, error: sanitize('Cloudflare 响应计数格式异常') };
      }
      return { ok: true, status: 'ok', today, last30, localDate: window.localDate, window };
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
        || error?.code === 'ABORT_ERR' || error?.code === 20;
      const summary = timedOut
        ? error?.message || `Cloudflare 访问统计查询超时（${timeoutMs}ms）`
        : (error?.message || error?.name || '网络错误');
      return {
        ok: false,
        status: timedOut ? 'timeout' : 'failed',
        error: sanitize(summary),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    fetchPageViews: (path, options = {}) => requestQuery(path, options?.nowMs ?? Date.now()),
    timeoutMs,
    limit,
    configStatus: () => analyticsConfigStatus(config),
  };
}
