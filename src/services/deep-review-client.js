import { UserError } from './store.js';

const origin = 'https://deepreview.googleapis.com';
const docName = /^documents\/[A-Za-z0-9_-]+$/;
const operationName = /^operations\/documents\/[A-Za-z0-9_-]+\/reviews\/[A-Za-z0-9_-]+$/;
export const topologies = ['LOW', 'MID', 'HIGH', 'EXTRA_HIGH'];

function invalid() {
  throw new UserError('Deep Review 响应格式异常', 502);
}

// 不透传第三方错误体、请求头或网络异常，避免凭据进入 Flash 和日志。
async function request(fetcher, url, init) {
  const signal = AbortSignal.timeout(45000);
  try {
    const res = await fetcher(url, { ...init, signal, redirect: 'error' });
    if (!res.ok) {
      await res.body?.cancel();
      const err = new UserError(`Deep Review 上游请求失败（HTTP ${res.status}）`, res.status === 429 ? 429 : 502);
      err.upstream = res.status;
      throw err;
    }
    let size = 0;
    const chunks = [];
    if (res.body) for await (const chunk of res.body) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) invalid();
      chunks.push(chunk);
    }
    const result = size ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    if (!result || typeof result !== 'object' || Array.isArray(result)) invalid();
    return result;
  } catch (e) {
    if (e instanceof UserError) throw e;
    if (signal.aborted || e.name === 'TimeoutError') throw new UserError('Deep Review 请求超时', 504);
    throw new UserError('Deep Review 网络或响应异常', 502);
  }
}

function money(value) {
  if (!value || !/^[A-Z]{3}$/.test(value.currencyCode) || !/^\d{1,15}$/.test(value.units ?? '0')
      || !Number.isInteger(value.nanos ?? 0) || (value.nanos ?? 0) < 0 || value.nanos >= 1e9) return null;
  return `${value.currencyCode} ${Number(value.units ?? 0) + (value.nanos ?? 0) / 1e9}`;
}

export function deepReviewClient(config, fetcher = fetch) {
  const { project, clientId, clientSecret, refreshToken, geminiApiKey } = config;
  let token, expires = 0;
  async function call(path, method = 'GET', data) {
    if (Date.now() >= expires) {
      const auth = await request(fetcher, 'https://oauth2.googleapis.com/token', {
        method: 'POST', body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret,
          refresh_token: refreshToken, grant_type: 'refresh_token' }),
      });
      if (!auth.access_token || typeof auth.access_token !== 'string') invalid();
      token = auth.access_token;
      expires = Date.now() + (Number(auth.expires_in || 0) - 60) * 1000;
    }
    const media = typeof data === 'string';
    const headers = { authorization: `Bearer ${token}`, 'x-goog-user-project': project };
    if (data !== undefined) headers['content-type'] = media ? 'text/markdown' : 'application/json';
    try {
      const result = await request(fetcher, origin + path, {
        method, headers, body: data === undefined ? undefined : (media ? data : JSON.stringify(data)),
      });
      // 防止异常响应回显密钥，禁止将整个响应写入数据库。
      const serialized = JSON.stringify(result);
      if ([token, geminiApiKey, clientSecret, refreshToken].some(v => v && serialized.includes(v))) invalid();
      return result;
    } catch (e) {
      if (e.upstream === 401) expires = 0;
      throw e;
    }
  }
  return {
    async quota() {
      const q = await call('/v1/userQuota');
      const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
      const bonus = count(q.bonusReviewCount);
      return `滚动 7 天额度 ${count(q.maxReviewCountPerWeek)}，已用 ${count(q.usedReviewCount)}，免费可用共 ${count(q.remainingReviewCount)} 次`
        + (bonus ? `（含奖励 ${bonus} 次）` : '');
    },
    async upload(text, id) {
      const { name } = await call(`/upload/v1/documents?uploadType=media&requestId=${id}`, 'POST', text);
      if (typeof name !== 'string' || !docName.test(name)) invalid();
      return name;
    },
    async estimate(doc, topology) {
      const e = await call(`/v1/${doc}:estimateReviewCost`, 'POST', { review: { runConfig: { topology } } });
      const costs = [e.lowCost, e.medianCost, e.highCost].map(money);
      return e.pastReviewCount > 0 && Number.isSafeInteger(e.pastReviewCount) && costs.every(Boolean)
        ? `低 / 中 / 高：${costs.join(' / ')}（${e.pastReviewCount} 个样本）` : '暂无历史参考样本';
    },
    async submit(doc, topology, id) {
      const runConfig = { topology, ...(geminiApiKey ? { geminiApiKey } : {}) };
      const { name } = await call(`/v1/${doc}/reviews?requestId=${id}`, 'POST', { runConfig });
      if (typeof name !== 'string' || !operationName.test(name) || !name.startsWith(`operations/${doc}/reviews/`)) invalid();
      return name;
    },
    async refresh(operation, review) {
      const op = await call('/v1/' + operation);
      if (op.error) return { status: 'failed', error: '远端评审任务失败' };
      if (!op.done) return { status: 'running' };
      // 以完成响应的 Review 名称为准，必须仍属于本次上传的文档。
      const name = op.response?.name ?? review;
      if (typeof name !== 'string' || !operationName.test('operations/' + name)
          || name.split('/')[1] !== review.split('/')[1]) invalid();
      const r = await call('/v1/' + name);
      if (r.name && r.name !== name) invalid();
      if (r.result?.error || r.state === 'FAILED') return { status: 'failed', error: '外审结果生成失败' };
      if (['PENDING', 'RUNNING'].includes(r.state)) return { status: 'running' };
      if (r.state !== 'SUCCEEDED') invalid();
      const { reviewMarkdown, anchoredComments } = r.result ?? {};
      const count = Array.isArray(anchoredComments) ? anchoredComments.length : 0;
      const raw = typeof reviewMarkdown === 'string' && reviewMarkdown.trim() ? reviewMarkdown
        : `外审已完成，未返回综合正文。锚定批注共 ${count} 条。`;
      return { status: 'succeeded', raw, name };
    },
    async remove(doc) {
      try { await call(`/v1/${doc}?force=true`, 'DELETE'); }
      catch (e) { if (e.upstream !== 404) throw e; }
    },
  };
}
