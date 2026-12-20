// Cloudflare Purge by URL 客户端：仅使用 PUBLIC_URL 生成规范绝对地址，单批最多 30 条。
import { trustedSiteOrigin } from './site-url.js';

export const CLOUDFLARE_PURGE_BATCH_MAX = 30;
export const CLOUDFLARE_PURGE_TIMEOUT_MS = 5000;
export const CLOUDFLARE_PURGE_API_BASE = 'https://api.cloudflare.com/client/v4/zones';
const ERROR_MAX_LEN = 240;
const ZONE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function configValues(config) {
  const root = config && typeof config === 'object' ? config : {};
  const cf = root.cloudflare && typeof root.cloudflare === 'object' ? root.cloudflare : root;
  return {
    zoneId: String(cf.zoneId ?? cf.CLOUDFLARE_ZONE_ID ?? '').trim(),
    apiToken: String(cf.apiToken ?? cf.CLOUDFLARE_API_TOKEN ?? '').trim(),
    publicUrl: root.publicUrl ?? root.PUBLIC_URL ?? cf.publicUrl ?? '',
  };
}

/** 配置就绪判定：只返回布尔状态与缺失的环境变量名，绝不返回凭据值。 */
export function configStatus(config = {}) {
  const { zoneId, apiToken, publicUrl } = configValues(config);
  const hasZoneId = ZONE_ID_RE.test(zoneId);
  const hasApiToken = Boolean(apiToken) && !/[\r\n]/.test(apiToken);
  const origin = trustedSiteOrigin(publicUrl);
  const hasValidPublicUrl = Boolean(origin);
  const missing = [];
  if (!hasZoneId) missing.push('CLOUDFLARE_ZONE_ID');
  if (!hasApiToken) missing.push('CLOUDFLARE_API_TOKEN');
  if (!hasValidPublicUrl) missing.push('PUBLIC_URL');
  return {
    configured: hasZoneId && hasApiToken && hasValidPublicUrl,
    hasZoneId,
    hasApiToken,
    hasValidPublicUrl,
    missing,
    origin,
  };
}

function stripSecretLiteral(text, secret) {
  const value = String(secret ?? '');
  if (!value) return text;
  let out = text.split(value).join('[已脱敏]');
  try {
    const encoded = encodeURIComponent(value);
    if (encoded !== value) out = out.split(encoded).join('[已脱敏]');
  } catch { /* 忽略编码异常，仍按原文脱敏 */ }
  return out;
}

/** 错误摘要脱敏并截断：剔除令牌与 Zone ID 字面量、Bearer/Authorization 片段，折叠控制字符与换行。 */
export function sanitizeErrorMessage(value, apiToken = '', zoneId = '') {
  let text = String(value ?? '');
  text = stripSecretLiteral(text, apiToken);
  text = stripSecretLiteral(text, zoneId);
  text = text.replace(/authorization\s*[:=]\s*(?:bearer\s+)?[^\s,;]+/gi, '[已脱敏]');
  text = text.replace(/Bearer%20[^\s,;]+/gi, '[已脱敏]');
  text = text.replace(/Bearer\s+[^\s,;]+/gi, '[已脱敏]');
  text = text.replace(/\bauthorization\b/gi, '[已脱敏]');
  text = text.replace(/\bbearer\b/gi, '[已脱敏]');
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) text = '未知错误';
  return text.length > ERROR_MAX_LEN ? `${text.slice(0, ERROR_MAX_LEN - 1)}…` : text;
}

/** 仅接受经 trustedSiteOrigin 校验的 PUBLIC_URL 与单斜杠开头的站内路径，保持顺序去重。 */
export function buildCanonicalUrls(publicUrl, paths = []) {
  const origin = trustedSiteOrigin(publicUrl);
  if (!origin || !Array.isArray(paths)) return [];
  const urls = [];
  const seen = new Set();
  for (const path of paths) {
    if (typeof path !== 'string') continue;
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || /[\u0000-\u001f\u007f]/.test(path)) continue;
    const url = `${origin}${path}`;
    if (seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

function describeCloudflareFailure({ httpOk, status, body, text, parseError }) {
  if (body && Array.isArray(body.errors) && body.errors.length) {
    const parts = body.errors.slice(0, 3).map((item) => {
      if (!item || typeof item !== 'object') return String(item ?? '');
      const code = item.code !== undefined && item.code !== null ? `[${item.code}] ` : '';
      return `${code}${item.message ?? ''}`.trim();
    }).filter(Boolean);
    if (parts.length) return parts.join('; ');
  }
  if (!httpOk) {
    const detail = parseError && text ? `：${String(text).slice(0, 2000)}` : '';
    return `HTTP ${status || 'error'}${detail}`;
  }
  if (parseError) return parseError;
  if (body && body.success !== true) return `Cloudflare 响应 success=${String(body.success)}`;
  return 'Cloudflare 响应无效';
}

/**
 * 创建按 URL 清理 Cloudflare 边缘缓存的客户端。
 * 未配置或无效时绝不发网络请求；仅 HTTP 2xx 且 JSON success === true 判定成功。
 */
export function createCloudflarePurger(config = {}, fetchImpl = globalThis.fetch, opts = {}) {
  const configuredFetch = typeof fetchImpl === 'function' ? fetchImpl : null;
  const timeoutMs = Number.isFinite(Number(opts?.timeoutMs)) && Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs)
    : CLOUDFLARE_PURGE_TIMEOUT_MS;
  const { zoneId, apiToken, publicUrl } = configValues(config);

  function timeoutError() {
    const error = new Error(`Cloudflare 缓存刷新请求超时（${timeoutMs}ms）`);
    error.name = 'TimeoutError';
    return error;
  }

  async function requestBatch(batch) {
    const url = `${CLOUDFLARE_PURGE_API_BASE}/${encodeURIComponent(zoneId)}/purge_cache`;
    const init = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ files: batch }),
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
          res = await configuredFetch(url, init);
        } catch (error) {
          if (init.signal?.aborted) throw timeoutError();
          throw error;
        }
        const status = Number(res?.status ?? 0);
        let body = null;
        let text = '';
        let parseError = null;
        if (res && typeof res.text === 'function') {
          text = await res.text();
          if (text) {
            try { body = JSON.parse(text); } catch { parseError = 'Cloudflare 响应不是有效 JSON'; }
          }
        } else if (res && typeof res.json === 'function') {
          try { body = await res.json(); } catch { parseError = 'Cloudflare 响应不是有效 JSON'; }
        }
        const httpOk = typeof res?.ok === 'boolean' ? res.ok : status >= 200 && status < 300;
        return { res, status, body, text, parseError, httpOk, signal };
      })();
      task.catch(() => {});
      return await Promise.race([task, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function purgePaths(paths = []) {
    const urls = buildCanonicalUrls(publicUrl, paths);
    const requested = urls.length;
    const status = configStatus(config);
    if (!status.configured) {
      const missing = status.missing;
      return {
        ok: false,
        status: 'unconfigured',
        requested,
        purged: 0,
        batches: 0,
        missing,
        error: `未配置 Cloudflare 缓存刷新（缺少：${missing.join('、')}）`,
      };
    }
    if (!requested) return { ok: true, status: 'noop', requested: 0, purged: 0, batches: 0 };
    if (!configuredFetch) {
      return {
        ok: false,
        status: 'failed',
        requested,
        purged: 0,
        batches: 0,
        error: sanitizeErrorMessage('当前 Node 运行环境不支持 fetch', apiToken, zoneId),
      };
    }

    let purged = 0;
    let batches = 0;
    for (let offset = 0; offset < urls.length; offset += CLOUDFLARE_PURGE_BATCH_MAX) {
      const batch = urls.slice(offset, offset + CLOUDFLARE_PURGE_BATCH_MAX);
      batches++;
      try {
        const out = await requestBatch(batch);
        if (out.httpOk && out.body && out.body.success === true) {
          purged += batch.length;
          continue;
        }
        const error = sanitizeErrorMessage(
          describeCloudflareFailure(out),
          apiToken,
          zoneId,
        );
        return {
          ok: false,
          status: 'failed',
          requested,
          purged,
          batches,
          ...(out.status ? { httpStatus: out.status } : {}),
          error,
        };
      } catch (error) {
        const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
          || error?.code === 'ABORT_ERR' || error?.code === 20;
        const summary = timedOut
          ? error?.message || `Cloudflare 缓存刷新请求超时（${timeoutMs}ms）`
          : (error?.message || error?.name || '网络错误');
        return {
          ok: false,
          status: timedOut ? 'timeout' : 'failed',
          requested,
          purged,
          batches,
          error: sanitizeErrorMessage(summary, apiToken, zoneId),
        };
      }
    }
    return { ok: true, status: 'ok', requested, purged, batches };
  }

  return {
    purgePaths,
    timeoutMs,
    configStatus: () => configStatus(config),
  };
}
