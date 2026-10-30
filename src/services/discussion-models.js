// 保存时主主持由部署版本决定；已存版本及议题快照保留冻结值。
import { randomUUID } from 'node:crypto';
import { UserError } from './store.js';

export const MODEL_ROWS = [
  { id: 'primary-chair', label: '主主持 · 最终综合', provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high', readonly: true },
  { id: 'skeptic', label: '质疑席', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
  { id: 'advisor', label: '顾问席', provider: 'agy', model: 'gemini-3.8-flash-high', effort: 'high' },
  { id: 'verifier', label: '核验席', provider: 'claude', model: 'claude-opus-5-5', effort: 'high' },
  { id: 'secondary-chair', label: '第二主持', provider: 'codex', model: 'gpt-6-sol', effort: 'medium' },
  { id: 'final-review', label: '独立终审', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
];
export const MODEL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const KEY = 'discussion_model_settings';
const MAX_AGE = 5 * 60_000;
const stamp = () => new Date().toISOString();
const defaults = () => ({ protocol: 1, id: 'default', createdAt: null,
  rows: MODEL_ROWS.map(({ id, provider, model, effort }) => ({ id, provider, model, effort })) });
const identifier = (v) => typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(v)
  && !['auto', 'default', 'sonnet', 'opus', 'haiku'].includes(v);
const text = (v, size = 160) => typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, '').slice(0, size) : '';
const authContext = (inventory) => JSON.stringify(['claude', 'codex', 'agy'].map((id) => {
  const p = inventory?.providers?.[id] || {};
  return [id, ...['account', 'auth', 'plan', 'project', 'location'].map((key) => p[key] || '')];
}));
const changedContext = (before, after) => {
  const previous = JSON.parse(before), current = JSON.parse(after);
  return current.some((fields, i) => fields.some((value, j) => j > 0 && value && previous[i]?.[j] && value !== previous[i][j]));
};

export function checkModelConfig(config, { saving = false } = {}) {
  if (!config || config.protocol !== 1 || typeof config.id !== 'string' || config.id.length > 80
      || !Array.isArray(config.rows) || config.rows.length !== MODEL_ROWS.length) throw new UserError('模型配置结构无效');
  config.rows.forEach((row, i) => {
    const expected = MODEL_ROWS[i];
    if (!row || row.id !== expected.id || row.provider !== expected.provider || !identifier(row.model)
        || !MODEL_EFFORTS.includes(row.effort)) throw new UserError('模型、强度或固定席位无效');
    if (saving && expected.readonly && (row.model !== expected.model || row.effort !== expected.effort)) throw new UserError('主主持配置只读');
  });
  return config;
}

// 不保存提供方原始响应，避免凭据或任意诊断正文进入站点数据库。
export function cleanModelInventory(raw) {
  const providers = {};
  for (const name of ['claude', 'codex', 'agy']) {
    const p = raw?.providers?.[name];
    if (!p || typeof p !== 'object') continue;
    providers[name] = {
      account: text(p.account), plan: text(p.plan, 80), auth: text(p.auth, 60),
      project: text(p.project, 100), location: text(p.location, 40),
      status: ['ok', 'unknown', 'unauthenticated', 'error'].includes(p.status) ? p.status : 'unknown',
      catalogScope: ['account', 'client', 'unknown'].includes(p.catalogScope) ? p.catalogScope : 'unknown',
      models: Array.isArray(p.models) ? p.models.slice(0, 300).filter((m) => identifier(m?.id)).map((m) => ({
        id: m.id, name: text(m.name, 100),
        efforts: Array.isArray(m.efforts) ? MODEL_EFFORTS.filter((e) => m.efforts.includes(e)) : [],
      })) : [],
    };
  }
  return { at: stamp(), providers };
}

// 失败时保留上次成功采集值用于展示，并明确过期；校验及身份变化判断只使用本次原始结果。
function retainModelInventory(previous, current) {
  const providers = {};
  for (const id of ['claude', 'codex', 'agy']) {
    const next = current.providers[id], old = previous?.providers?.[id];
    if (next && ['ok', 'unauthenticated'].includes(next.status)) {
      providers[id] = { ...next, at: current.at, checkedAt: current.at, stale: false };
    } else if (next || old) {
      const at = old && Object.hasOwn(old, 'at') ? old.at
        : old && ['ok', 'unauthenticated'].includes(old.status) ? previous.at : null;
      providers[id] = { ...(old || next), at,
        checkedAt: current.at, stale: true };
    }
  }
  return { at: current.at, providers };
}

export function createDiscussionModels(db, { audit }) {
  const read = () => {
    const raw = db.getMeta(KEY);
    if (!raw) return { changeId: 'default', active: defaults(), pending: null, inventory: null, refresh: null };
    const state = JSON.parse(raw);
    checkModelConfig(state.active);
    if (state.pending) checkModelConfig(state.pending.config);
    return state;
  };
  const write = (state) => db.setMeta(KEY, JSON.stringify(state));
  const capable = () => {
    let worker;
    try { worker = JSON.parse(db.getMeta('worker_status') || '{}'); } catch { return false; }
    return worker.modelConfig?.protocol === 1 && Date.now() - Date.parse(worker.at) < MAX_AGE;
  };
  const info = () => {
    let host = null;
    try { host = JSON.parse(db.getMeta('worker_status') || '{}').modelConfig || null; } catch { /* 无心跳 */ }
    const state = read(), primary = state.active.rows[0], deployed = MODEL_ROWS[0];
    return { ...state, capable: capable(), host,
      primaryDefaultChanged: primary.model !== deployed.model || primary.effort !== deployed.effort };
  };

  function save(input, actor, { reset = false } = {}) {
    return db.tx(() => {
      if (!capable()) throw new UserError('执行器尚未上线或不支持模型设置，请先部署新版执行器', 409);
      const state = read();
      if (input.revision !== state.changeId) throw new UserError('配置已变化，请刷新后再保存', 409);
      const allowed = new Set(['_csrf', 'revision', ...MODEL_ROWS.filter((r) => !r.readonly).flatMap((r) => [`${r.id}_model`, `${r.id}_effort`])]);
      if (Object.keys(input).some((k) => !allowed.has(k))) throw new UserError('不能修改提供方或只读配置');
      const config = defaults();
      config.id = randomUUID(); config.createdAt = stamp();
      config.rows = config.rows.map((row, i) => MODEL_ROWS[i].readonly || reset ? row : ({ ...row,
        model: String(input[`${row.id}_model`] || '').trim(), effort: input[`${row.id}_effort`],
      }));
      checkModelConfig(config, { saving: true });
      state.changeId = config.id;
      state.pending = { config, status: 'pending', results: [], lease: null, attempts: 0 };
      write(state);
      audit(actor, 'settings.discussion-models', config.id, { reset, rows: config.rows });
      return config;
    });
  }

  function refresh(actor) {
    return db.tx(() => {
      const state = read();
      state.refresh = { id: randomUUID(), lease: null };
      write(state); audit(actor, 'settings.discussion-models.refresh', '', {});
    });
  }

  function claim({ protocol }) {
    if (protocol !== 1) throw new UserError('执行器协议不兼容', 409);
    return db.tx(() => {
      const state = read();
      const candidate = state.pending?.status === 'pending' ? state.pending : null;
      const target = candidate || state.refresh;
      if (!target) return null;
      if (target.lease && Date.parse(target.lease.until) > Date.now()) return null;
      if (candidate && candidate.attempts >= 3) {
        candidate.status = 'failed'; candidate.results = [{ id: 'worker', status: 'unknown', reason: 'timeout' }];
        write(state); return null;
      }
      target.lease = { token: randomUUID(), until: new Date(Date.now() + 15 * 60_000).toISOString() };
      if (candidate) candidate.attempts++;
      write(state);
      return { id: candidate ? candidate.config.id : target.id, token: target.lease.token,
        config: candidate ? candidate.config : null };
    });
  }

  function finish(body) {
    return db.tx(() => {
      const state = read();
      const candidate = state.pending?.config.id === body.id ? state.pending : null;
      const target = candidate || (state.refresh?.id === body.id ? state.refresh : null);
      if (!target?.lease || target.lease.token !== body.token || Date.parse(target.lease.until) <= Date.now()) {
        throw new UserError('校验任务已失效', 409);
      }
      const currentInventory = cleanModelInventory(body.failed ? {} : body.inventory);
      state.inventory = retainModelInventory(state.inventory, currentInventory);
      if (candidate) {
        candidate.results = MODEL_ROWS.filter((r) => !r.readonly).map((row) => {
          const v = !body.failed && Array.isArray(body.results) ? body.results.find((x) => x?.id === row.id) : null;
          return { id: row.id, status: v?.status === 'passed' ? 'passed' : v?.status === 'failed' ? 'failed' : 'unknown',
            method: ['list', 'probe'].includes(v?.method) ? v.method : '',
            reason: ['not-listed', 'unauthenticated', 'unsupported-effort', 'quota', 'timeout', 'unavailable', 'catalog', 'ok'].includes(v?.reason) ? v.reason : 'unavailable' };
        });
        candidate.lease = null;
        candidate.checkedAt = stamp();
        const passed = candidate.results.every((v) => v.status === 'passed');
        candidate.status = passed ? 'passed' : 'failed';
        if (passed) {
          state.active = structuredClone(candidate.config);
          state.activeContext = authContext(currentInventory);
          state.needsRevalidation = false;
          audit('worker', 'settings.discussion-models.activate', state.active.id, {});
        }
      } else {
        state.refresh = null;
        if (state.active.id !== 'default' && state.activeContext && changedContext(state.activeContext, authContext(currentInventory))) state.needsRevalidation = true;
      }
      write(state);
      return { ok: true, active: state.active.id };
    });
  }

  function snapshot(topic, { fresh = false } = {}) {
    const saved = db.get('SELECT * FROM topic_model_configs WHERE topic_id = :id', { id: topic.id });
    if (saved) {
      if (saved.public_id !== topic.public_id) throw new UserError('议题模型快照不匹配', 409);
      return checkModelConfig(JSON.parse(saved.snapshot));
    }
    // 老议题已开始过时，必须由执行器恢复原归档，不能静默换用当前配置。
    if (!fresh && (topic.workdir || topic.started_at)) return null;
    const config = structuredClone(read().active);
    db.run('INSERT INTO topic_model_configs(topic_id, public_id, snapshot) VALUES(:id,:pid,:snapshot)', {
      id: topic.id, pid: topic.public_id, snapshot: JSON.stringify(config),
    });
    return config;
  }

  function recover(topic, config) {
    checkModelConfig(config);
    return db.tx(() => {
      if (topic.status !== 'discussing') throw new UserError('议题未在讨论中', 409);
      const saved = db.get('SELECT * FROM topic_model_configs WHERE topic_id=:id', { id: topic.id });
      if (saved) {
        if (saved.public_id !== topic.public_id || JSON.stringify(JSON.parse(saved.snapshot).rows) !== JSON.stringify(config.rows)) throw new UserError('议题已有不同的模型快照', 409);
        return JSON.parse(saved.snapshot);
      }
      db.run('INSERT INTO topic_model_configs(topic_id,public_id,snapshot) VALUES(:id,:pid,:snapshot)', {
        id: topic.id, pid: topic.public_id, snapshot: JSON.stringify(config),
      });
      audit('worker', 'topic.models.recover', topic.public_id, { version: config.id });
      return config;
    });
  }
  return { info, save, refresh, claim, finish, snapshot, recover, active: () => read().active };
}
