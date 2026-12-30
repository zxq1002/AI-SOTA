// 后台手工额度刷新：基于 meta 的轻量请求状态机、租约与结果原子提交。
// 不新增数据库表，不修改 scripts/quota-preflight.sh 契约，也不改变自动预检节奏。
import { randomUUID } from 'node:crypto';
import { UserError } from './store.js';
import { safeEqual } from '../lib/auth.js';
import {
  resolveInterpretationRunners, computeConfigDigest, loadRegisteredRoutes, validateCompatibleRoutes,
  activeBindings, RUNNER_TYPES,
} from './discussion-models.js';

const META_KEY = 'worker_preflight_refresh';
const WORKER_ONLINE_MS = 5 * 60_000;
const PENDING_TTL_MS = 60_000;
const LEASE_TTL_MS = 135_000;
const HISTORY_MAX = 32;
const HISTORY_TTL_MS = 30 * 60_000;
const PREFLIGHT_BUDGET_BYTES = 4800;
const RESULT_BUDGET_BYTES = 1500;

export const RUNNER_PREFLIGHT_NAME = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', opencode: 'OpenCode' };
export const PREFLIGHT_STAGES = {
  council: { label: '研讨全席' },
  write: { label: '执笔与修订' },
  final: { label: '定稿与终审' },
};

const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
const iso = (ms) => new Date(ms).toISOString();
const parseDate = (v) => {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

function formatShanghai(value) {
  const ms = parseDate(value);
  if (ms === null) return '';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).format(new Date(ms));
  } catch {
    return '';
  }
}

function safeText(value, max = 300) {
  return String(value || '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, max);
}

function emptyState() {
  return { preflightSeq: 0, active: null, pending: null, history: [] };
}

function normalizeProvider(name, entry, fallbackAt) {
  if (!object(entry)) return null;
  const level = Number(entry.level);
  if (!Number.isInteger(level) || level < 0 || level > 2) return null;
  const lines = Array.isArray(entry.lines)
    ? entry.lines.filter((line) => typeof line === 'string' && line.trim()).slice(0, 8).map((line) => safeText(line, 300))
    : [];
  return {
    level,
    label: safeText(entry.label, 40) || ({ 0: '✅ 可用', 1: '⚠️ 有风险', 2: '⛔ 不可用' }[level] || ''),
    lines,
    checkedAt: safeText(entry.checkedAt || fallbackAt || '', 40),
    ...(entry.bindingKey ? { bindingKey: safeText(entry.bindingKey, 80) } : {}),
    ...(entry.bindingSummary ? { bindingSummary: safeText(entry.bindingSummary, 240) } : {}),
    ...(entry.scopeKind ? { scopeKind: safeText(entry.scopeKind, 20) } : {}),
  };
}

// 字节预算不足时，优先保留智谱账户来源、阻断原因和每个窗口的已用百分比。
function compactQuotaLines(lines) {
  if (!lines[0]?.startsWith('数据来源：智谱官方用量 API')) return lines;
  const summary = ['智谱官方用量 API'];
  for (const line of lines.slice(1)) {
    if (line.startsWith('智谱')) summary.push(line.slice(2));
    const match = /^(5 小时|周)窗口：已用 ([0-9.]+%)/.exec(line);
    if (match) summary.push(match[1] + match[2]);
  }
  return [summary.join(' ')];
}

export function compactWorkerPreflight(preflight, { targetProviders = null, maxBytes = PREFLIGHT_BUDGET_BYTES } = {}) {
  if (!object(preflight) || !object(preflight.providers)) return preflight;
  void targetProviders;
  const out = {
    at: safeText(preflight.at || '', 40),
    stage: safeText(preflight.stage || '', 40),
    code: Number.isFinite(Number(preflight.code)) ? Number(preflight.code) : undefined,
    conclusion: safeText(preflight.conclusion || '', 240),
    providers: {},
  };
  for (const [name, entry] of Object.entries(preflight.providers)) {
    const normalized = normalizeProvider(name, entry, preflight.at);
    if (normalized) out.providers[name] = normalized;
  }
  const measure = () => Buffer.byteLength(JSON.stringify(out), 'utf8');
  if (measure() <= maxBytes) return out;
  // 先压缩各方的额外明细，再保留每家的状态、绑定、检查时间与一条有效明细。
  // 绝不在裁剪目标明细之前删除非目标条目，否则页面会把其他 Runner 误报为“未检查”。
  const trimAll = (keep, width) => {
    for (const name of Object.keys(out.providers)) {
      const p = out.providers[name];
      p.lines = compactQuotaLines(p.lines).slice(0, keep).map((line) => safeText(line, width));
    }
  };
  trimAll(2, 160);
  if (measure() <= maxBytes) return out;
  trimAll(1, 160);
  if (measure() <= maxBytes) return out;
  out.conclusion = safeText(out.conclusion, 120);
  trimAll(1, 120);
  if (measure() <= maxBytes) return out;
  trimAll(1, 80);
  if (measure() <= maxBytes) return out;
  // 极端情况仍保留全部提供方的核心字段，只截断可读文本；targets 为空（心跳合并且无目标）时也不清空。
  out.providers = Object.fromEntries(Object.entries(out.providers).map(([name, p]) => [name, {
    level: p.level, label: safeText(p.label, 24), lines: p.lines.slice(0, 1).map((line) => safeText(line, 60)),
    checkedAt: p.checkedAt,
    ...(p.bindingKey ? { bindingKey: p.bindingKey } : {}),
    ...(p.bindingSummary ? { bindingSummary: safeText(p.bindingSummary, 80) } : {}),
    ...(p.scopeKind ? { scopeKind: p.scopeKind } : {}),
  }]));
  return out;
}

export function mergeWorkerPreflight(stored, incoming, { incomingSeq = 0, currentSeq = 0 } = {}) {
  if (!object(incoming) || !object(incoming.providers) || !Object.keys(incoming.providers).length) {
    return object(stored) ? stored : incoming || null;
  }
  if (!object(stored) || !object(stored.providers)) return incoming;
  const result = {
    ...stored,
    providers: { ...(stored.providers || {}) },
  };
  for (const [name, rawEntry] of Object.entries(incoming.providers)) {
    const entry = normalizeProvider(name, rawEntry, incoming.at);
    if (!entry) continue;
    const prev = normalizeProvider(name, result.providers[name], stored.at);
    if (!prev) { result.providers[name] = entry; continue; }
    const prevAt = parseDate(prev.checkedAt) ?? parseDate(stored.at);
    const nextAt = parseDate(entry.checkedAt) ?? parseDate(incoming.at);
    if (prevAt !== null && nextAt !== null && nextAt !== prevAt) {
      if (nextAt > prevAt) result.providers[name] = entry;
      continue;
    }
    // 同刻或任一方缺少合法时间戳时，preflightSeq 只作为旧版本退让守卫。
    if (prevAt === null && nextAt !== null) { result.providers[name] = entry; continue; }
    if (nextAt === null && prevAt !== null) continue;
    if (Number(incomingSeq) >= Number(currentSeq)) result.providers[name] = entry;
  }
  const prevAt = parseDate(result.at);
  const nextAt = parseDate(incoming.at);
  result.at = prevAt !== null && nextAt !== null && prevAt > nextAt ? result.at : (incoming.at || result.at);
  if (incoming.stage && !result.stage) result.stage = incoming.stage;
  if (incoming.conclusion && (!result.conclusion || (nextAt !== null && (prevAt === null || nextAt >= prevAt)))) {
    result.conclusion = incoming.conclusion;
  }
  const incomingCode = incoming.code === null || incoming.code === undefined || incoming.code === ''
    ? null : Number(incoming.code);
  if (incomingCode !== null && Number.isInteger(incomingCode) && incomingCode >= 0 && incomingCode <= 127
    && (prevAt === null || nextAt === null || nextAt >= prevAt)) {
    result.code = incomingCode;
  }
  return result;
}

export function stageTargetProviders(config, stage) {
  const order = ['claude', 'codex', 'agy', 'opencode'];
  const found = new Set();
  if (!config || typeof config !== 'object') return [];
  if (config.protocol === 2) {
    const bindings = object(config.bindings) ? config.bindings : {};
    const add = (ref) => {
      const binding = bindings[ref];
      if (binding) found.add(binding.runnerType || binding.provider || 'claude');
    };
    if (stage === 'council') {
      add(config.host?.bindingRef);
      for (const seat of config.council?.seats || []) add(seat?.bindingRef);
    } else if (stage === 'write') {
      add(config.host?.bindingRef);
    } else {
      add(config.host?.bindingRef);
      add(config.finalReview?.bindingRef);
    }
  } else {
    const rows = Array.isArray(config.rows) ? config.rows : [];
    if (stage === 'council') {
      for (const row of rows) if (row?.provider) found.add(row.provider);
    } else if (stage === 'write') {
      const row = rows.find((item) => item?.id === 'primary-chair');
      if (row?.provider) found.add(row.provider);
    } else {
      for (const id of ['primary-chair', 'final-review']) {
        const row = rows.find((item) => item?.id === id);
        if (row?.provider) found.add(row.provider);
      }
    }
  }
  return order.filter((name) => found.has(name));
}

function loadState(db) {
  let parsed;
  try { parsed = JSON.parse(db.getMeta(META_KEY) || 'null'); } catch { parsed = null; }
  if (!object(parsed)) return emptyState();
  return {
    preflightSeq: Number.isInteger(parsed.preflightSeq) && parsed.preflightSeq >= 0 ? parsed.preflightSeq : 0,
    active: object(parsed.active) ? parsed.active : null,
    pending: object(parsed.pending) ? parsed.pending : null,
    history: Array.isArray(parsed.history) ? parsed.history.filter(object) : [],
  };
}

function writeState(db, state) {
  db.setMeta(META_KEY, JSON.stringify(state));
}

function trimHistory(state, now) {
  const cutoff = now - HISTORY_TTL_MS;
  state.history = state.history
    .filter((item) => (parseDate(item.finishedAt) ?? 0) >= cutoff)
    .slice(0, HISTORY_MAX);
}

function pushHistory(state, record, now) {
  state.history.unshift(record);
  trimHistory(state, now);
}

function requestSummary(record) {
  if (!object(record)) return null;
  return {
    id: record.id,
    mode: record.mode,
    runner: record.runner || null,
    stage: record.stage || null,
    status: record.status,
    bindingKey: record.bindingKey || null,
    bindingSummary: record.bindingSummary || null,
    discussionConfigKey: record.discussionConfigKey || null,
    targetProviders: Array.isArray(record.targetProviders) ? record.targetProviders : [],
    requestedAt: record.requestedAt || null,
    startedAt: record.startedAt || null,
    finishedAt: record.finishedAt || null,
    expiresAt: record.expiresAt || null,
    leaseUntil: record.lease?.until || null,
    error: record.error || null,
    ...(record.status === 'completed' && object(record.result) ? { result: record.result } : {}),
  };
}

function normalizeTargetProviders(list) {
  return Array.isArray(list) ? list.filter((name) => RUNNER_TYPES.includes(name)) : [];
}

function workerFromMeta(db) {
  try { return JSON.parse(db.getMeta('worker_status') || 'null'); } catch { return null; }
}

export function isWorkerOnline(worker, now = Date.now()) {
  const at = parseDate(worker?.at);
  return at !== null && now - at < WORKER_ONLINE_MS;
}

export function isWorkerBusy(worker, db, now = Date.now()) {
  const discussing = db.get("SELECT 1 AS n FROM topics WHERE status = 'discussing' LIMIT 1");
  if (!object(worker)) return Boolean(discussing);
  const state = String(worker.state || '');
  if (['running', 'checking', 'starting', 'blocked'].includes(state)) return true;
  if ((state === 'idle' || state === 'waiting') && isWorkerOnline(worker, now)) return false;
  return Boolean(discussing);
}

function decoratePreflight(pf) {
  if (!object(pf)) return null;
  const copy = { ...pf, providers: {} };
  copy.atText = formatShanghai(pf.at);
  for (const [name, entry] of Object.entries(object(pf.providers) ? pf.providers : {})) {
    if (!object(entry)) continue;
    copy.providers[name] = {
      ...entry,
      checkedAtText: formatShanghai(entry.checkedAt || pf.at),
    };
  }
  return copy;
}

function normalizeStoredPreflight(worker) {
  return object(worker?.preflight) ? compactWorkerPreflight(worker.preflight) : null;
}

function cleanState(state, { now, gate, workerBootId }) {
  let changed = false;
  if (state.pending && (parseDate(state.pending.expiresAt) ?? 0) <= now) {
    pushHistory(state, {
      ...state.pending,
      status: 'expired',
      finishedAt: iso(now),
      error: '请求已超时',
    }, now);
    state.pending = null;
    changed = true;
  }
  if (state.pending && state.pending.maintenanceGeneration !== undefined
    && Number(state.pending.maintenanceGeneration) !== Number(gate.maintenanceGeneration)) {
    pushHistory(state, {
      ...state.pending,
      status: 'failed',
      finishedAt: iso(now),
      error: '维护门禁已变更',
    }, now);
    state.pending = null;
    changed = true;
  }
  if (state.active) {
    const leaseUntil = parseDate(state.active.lease?.until) ?? 0;
    const bootMismatch = workerBootId && state.active.lease?.workerBootId
      && state.active.lease.workerBootId !== workerBootId;
    const gateMismatch = state.active.lease?.maintenanceGeneration !== undefined
      && Number(state.active.lease.maintenanceGeneration) !== Number(gate.maintenanceGeneration);
    if (leaseUntil <= now || bootMismatch || gateMismatch) {
      const { lease, ...rest } = state.active;
      pushHistory(state, {
        ...rest,
        status: (gateMismatch || bootMismatch) ? 'failed' : 'expired',
        error: gateMismatch ? '维护门禁已变更' : (bootMismatch ? '执行器已重启' : '租约已过期'),
        finishedAt: iso(now),
      }, now);
      state.active = null;
      changed = true;
    }
  }
  if (changed) trimHistory(state, now);
  return changed;
}

// 讨论配置身份必须按当前权威登记融合路由：仅修改登记中的凭据引用或上游映射也要使旧请求失效。
// 复用 discussion-models 的路由规范化/字段白名单，并按生效席位逐一核对所引用的兼容路由与模型映射：
// 登记移除仍被席位引用的路由时直接 Fail-Closed，避免 get_route_by_id() 返回空后改用其他账户却按原阶段写回。
function currentDiscussion(config) {
  if (!config || typeof config !== 'object') return null;
  let authoritative;
  try {
    authoritative = loadRegisteredRoutes();
  } catch {
    // 路由登记不可读时不能确认配置身份，按不可用处理（Fail-Closed）。
    return null;
  }
  if (!Array.isArray(authoritative)) return null;
  let routes;
  try {
    routes = validateCompatibleRoutes(authoritative, config);
  } catch {
    return null;
  }
  // 兼容路由绑定（含 v2 内联 host/finalReview/席位绑定）必须仍能解析到已登记路由并覆盖模型。
  for (const item of activeBindings(config)) {
    const binding = item.binding || {};
    const runnerType = binding.runnerType || binding.provider;
    if (runnerType !== 'claude') continue;
    const routeId = binding.routeId || 'native';
    if (!routeId || routeId === 'native' || routeId === 'route-anthropic-native') continue;
    const route = routes.find((r) => r && r.id === routeId);
    if (!route || route.endpointDrifted) return null;
    const modelId = binding.modelId || binding.model;
    if (modelId && !(route.models?.[modelId] || route.models?.['*'])) return null;
  }
  // 席位自身也可能覆盖 routeId；同样必须仍被权威登记覆盖。
  for (const seat of config.protocol === 2 ? config.council?.seats || [] : []) {
    const routeId = seat?.routeId;
    if (!routeId || routeId === 'native' || routeId === 'route-anthropic-native') continue;
    const route = routes.find((r) => r && r.id === routeId);
    if (!route || route.endpointDrifted) return null;
    const modelId = seat?.bindingRef ? config.bindings?.[seat.bindingRef]?.modelId : null;
    if (modelId && !(route.models?.[modelId] || route.models?.['*'])) return null;
  }
  const effective = { ...config, routes };
  return { config: effective, key: computeConfigDigest(effective) };
}

function targetForRequest({ discussionModels, worker }, pending) {
  if (pending.mode === 'runner') {
    if (!RUNNER_TYPES.includes(pending.runner)) return null;
    let options;
    try {
      options = resolveInterpretationRunners({ discussionModels, worker });
    } catch {
      return null;
    }
    const option = options.find((item) => item.runnerType === pending.runner);
    if (!option || option.enabled !== true || !option.binding) return null;
    if (pending.bindingKey && option.binding.bindingKey !== pending.bindingKey) return null;
    return { targetProviders: [pending.runner], binding: option.binding };
  }
  const active = currentDiscussion(discussionModels.active());
  if (!active) return null;
  if (active.key !== pending.discussionConfigKey) return null;
  const providers = stageTargetProviders(active.config, pending.stage);
  if (!providers.length || JSON.stringify(providers) !== JSON.stringify(pending.targetProviders)) return null;
  return { targetProviders: providers, discussionConfig: active.config, discussionConfigKey: active.key };
}

export function createWorkerPreflight({ db, topics, discussionModels, now = Date.now }) {
  const ctx = () => ({ db, topics, discussionModels });

  function getPreflightSnapshot(worker = workerFromMeta(db)) {
    return decoratePreflight(normalizeStoredPreflight(worker));
  }

  function getState({ requestId } = {}) {
    const current = now();
    const gate = topics.getMaintenanceGate();
    const worker = workerFromMeta(db);
    const online = isWorkerOnline(worker, current);
    const capable = online && Number(worker?.preflightProtocol || 0) >= 1;
    const busy = isWorkerBusy(worker, db, current);
    let state = loadState(db);
    if (cleanState(state, { now: current, gate })) writeState(db, state);

    const wantsRequest = requestId !== undefined && requestId !== null;
    const safeId = typeof requestId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(requestId) ? requestId : null;
    let found = null;
    let foundIn = null;
    if (!wantsRequest) {
      found = state.active || state.pending || state.history[0] || null;
      foundIn = state.active ? 'active' : (state.pending ? 'pending' : (found ? 'history' : null));
    } else if (safeId) {
      if (state.active?.id === safeId) { found = state.active; foundIn = 'active'; }
      else if (state.pending?.id === safeId) { found = state.pending; foundIn = 'pending'; }
      else {
        found = state.history.find((item) => item.id === safeId) || null;
        foundIn = found ? 'history' : null;
      }
    }

    let request = null;
    if (found) {
      request = requestSummary(found);
      if (foundIn && found.status === 'completed' && object(found.result)) {
        request.result = {
          ...found.result,
          atText: formatShanghai(found.result.at),
          providers: Object.fromEntries(Object.entries(found.result.providers || {}).map(([name, entry]) => [name, {
            ...entry,
            checkedAtText: formatShanghai(entry.checkedAt || found.result.at),
          }])),
        };
        request.supersededInLatest = supersededInLatest(found, worker);
      }
    }
    const out = {
      ok: true,
      maintenanceMode: gate.mode,
      workerOnline: online,
      workerCapable: capable,
      workerBusy: busy,
      workerState: String(worker?.state || ''),
      preflight: getPreflightSnapshot(worker),
      requestFound: wantsRequest ? Boolean(found) : undefined,
      request: found ? request : (wantsRequest ? {
        id: safeId || '',
        status: 'unknown',
        error: safeId ? '未找到该刷新请求（可能已过期清理或不存在）' : '无效的刷新请求标识',
      } : null),
    };
    if (!wantsRequest) delete out.requestFound;
    return out;
  }

  function supersededInLatest(record, worker) {
    if (!object(record.result)) return false;
    const stored = normalizeStoredPreflight(worker);
    if (stored) {
      for (const name of record.targetProviders || []) {
        const key = RUNNER_PREFLIGHT_NAME[name] || name;
        const latest = stored.providers?.[key];
        const own = record.result.providers?.[key];
        if (!latest || !own) continue;
        const latestAt = parseDate(latest.checkedAt) ?? parseDate(stored.at);
        const ownAt = parseDate(own.checkedAt) ?? parseDate(record.result.at);
        if (latestAt !== null && ownAt !== null && latestAt > ownAt) return true;
        if ((latest.bindingKey || null) !== (own.bindingKey || null)) return true;
      }
    }
    if (record.mode === 'discussion') {
      const active = currentDiscussion(discussionModels.active());
      if (active && active.key !== record.discussionConfigKey) return true;
    }
    return false;
  }

  function requestRefresh({ mode = 'discussion', runner, stage = 'council', bindingKey, requestedBy = '', worker } = {}) {
    if (!['runner', 'discussion'].includes(mode)) throw new UserError('mode 仅支持 runner 或 discussion', 400);
    if (mode === 'runner' && !RUNNER_TYPES.includes(runner)) throw new UserError('执行器类型无效', 400);
    if (mode === 'discussion' && !PREFLIGHT_STAGES[stage]) {
      throw new UserError('讨论阶段无效，仅支持 council / write / final', 400);
    }
    return db.tx(() => {
      // 取得 SQLite 写锁后再读取维护门禁、当前时间与冻结配置，避免与部署脚本的维护切换竞态。
      const current = now();
      const gate = topics.getMaintenanceGate();
      if (gate.mode !== 'normal') throw new UserError('系统维护或封闭验收中，暂不能触发额度刷新', 503);
      if (!isWorkerOnline(worker, current)) throw new UserError('讨论执行器离线，无法触发额度刷新', 409);
      if (Number(worker?.preflightProtocol || 0) < 1) throw new UserError('执行器版本过旧，请升级后重试', 409);
      if (isWorkerBusy(worker, db, current)) throw new UserError('执行器正忙于运行模型，请空闲或等待恢复后再刷新', 409);

      let target;
      if (mode === 'runner') {
        const options = resolveInterpretationRunners({ discussionModels, worker });
        const option = options.find((item) => item.runnerType === runner);
        if (!option || option.enabled !== true || !option.binding) {
          throw new UserError(option?.reason || '所选执行器当前不可用', 409);
        }
        if (bindingKey && option.binding.bindingKey !== bindingKey) {
          throw new UserError('执行器绑定已变化，请刷新页面后重试', 409);
        }
        target = {
          mode, runner, stage: null,
          bindingKey: option.binding.bindingKey || null,
          bindingSummary: option.binding.bindingSummary || null,
          discussionConfigKey: null,
          targetProviders: [runner],
        };
      } else {
        const active = currentDiscussion(discussionModels.active());
        if (!active) throw new UserError('当前讨论配置不可用，无法刷新额度', 409);
        const providers = stageTargetProviders(active.config, stage);
        if (!providers.length) throw new UserError('当前讨论阶段没有可检查的执行器', 409);
        target = {
          mode, runner: null, stage,
          bindingKey: null, bindingSummary: null,
          discussionConfigKey: active.key,
          targetProviders: providers,
        };
      }

      const state = loadState(db);
      cleanState(state, { now: current, gate });
      const identity = target.mode === 'runner'
        ? `runner|${target.runner}|${target.bindingKey || ''}`
        : `discussion|${target.stage}|${target.discussionConfigKey}`;
      const same = (item) => (item.mode === 'runner'
        ? `runner|${item.runner}|${item.bindingKey || ''}`
        : `discussion|${item.stage}|${item.discussionConfigKey}`) === identity;
      if (state.active && same(state.active)) {
        writeState(db, state);
        return { request: requestSummary(state.active), preflight: getPreflightSnapshot(worker) };
      }
      if (state.pending && same(state.pending) && (parseDate(state.pending.expiresAt) ?? 0) > current) {
        writeState(db, state);
        return { request: requestSummary(state.pending), preflight: getPreflightSnapshot(worker) };
      }
      if (state.pending) {
        // 待领讨论请求遇到同提供方的新配置时以 config_changed 收口，不能误记为普通 superseded。
        const configChanged = state.pending.mode === 'discussion' && target.mode === 'discussion'
          && state.pending.discussionConfigKey !== target.discussionConfigKey;
        pushHistory(state, {
          ...state.pending,
          status: configChanged ? 'failed' : 'superseded',
          finishedAt: iso(current),
          error: configChanged ? 'config_changed' : '已被更新的刷新请求替代',
        }, current);
        state.pending = null;
      }
      const record = {
        id: randomUUID(),
        ...target,
        maintenanceGeneration: gate.maintenanceGeneration,
        requestedBy: safeText(requestedBy, 80),
        requestedAt: iso(current),
        expiresAt: iso(current + PENDING_TTL_MS),
        status: 'pending',
      };
      state.pending = record;
      writeState(db, state);
      return { request: requestSummary(record), preflight: getPreflightSnapshot(worker) };
    });
  }

  function claim({ bootId, workerState, skipTopicPriority = false } = {}) {
    if (!['idle', 'waiting'].includes(workerState)) throw new UserError('workerState 仅支持 idle 或 waiting', 400);
    return db.tx(() => {
      const current = now();
      const gate = topics.getMaintenanceGate();
      const state = loadState(db);
      cleanState(state, { now: current, gate, workerBootId: bootId });
      if (gate.mode !== 'normal') {
        writeState(db, state);
        return { job: null };
      }
      if (state.active) {
        writeState(db, state);
        return { job: null };
      }
      if (workerState !== 'waiting') {
        const discussing = db.get("SELECT 1 AS n FROM topics WHERE status = 'discussing' LIMIT 1");
        if (discussing) { writeState(db, state); return { job: null }; }
      }
      if (!state.pending) { writeState(db, state); return { job: null }; }
      if (workerState === 'idle' && !skipTopicPriority) {
        const queued = db.get("SELECT 1 AS n FROM topics WHERE status = 'queued' LIMIT 1");
        if (queued) { writeState(db, state); return { job: null, queuedTopicHint: true }; }
      }
      const pending = state.pending;
      const resolved = targetForRequest({ discussionModels, worker: workerFromMeta(db) }, pending);
      if (!resolved) {
        pushHistory(state, {
          ...pending,
          status: 'failed',
          error: pending.mode === 'discussion' ? 'config_changed' : '冻结目标已失效（执行器绑定已变化）',
          finishedAt: iso(current),
        }, current);
        state.pending = null;
        writeState(db, state);
        return { job: null };
      }
      const token = randomUUID().replace(/-/g, '');
      const active = {
        ...pending,
        status: 'running',
        startedAt: iso(current),
        targetProviders: resolved.targetProviders,
        lease: {
          token,
          generation: randomUUID(),
          maintenanceGeneration: gate.maintenanceGeneration,
          until: iso(current + LEASE_TTL_MS),
          workerBootId: safeText(bootId, 80),
        },
      };
      state.pending = null;
      state.active = active;
      writeState(db, state);
      // 使用本轮核验通过的同一份冻结配置，不能在领取后再次读取可能已变化的生效配置。
      const modelConfig = pending.mode === 'discussion' ? (resolved.discussionConfig || null) : null;
      return {
        job: {
          id: active.id,
          token,
          generation: active.lease.generation,
          leaseUntil: active.lease.until,
          leaseRemainingSec: Math.max(0, Math.floor((parseDate(active.lease.until) - current) / 1000)),
          mode: active.mode,
          targetProviders: active.targetProviders,
          bindingKey: active.bindingKey,
          bindingSummary: active.bindingSummary,
          discussionConfigKey: active.discussionConfigKey,
          runner: active.runner,
          stage: active.stage,
          binding: active.mode === 'runner' ? (resolved.binding || null) : null,
          modelConfig,
          startedAt: active.startedAt,
        },
      };
    });
  }

  function checkLease({ id, token, generation } = {}) {
    return db.tx(() => {
      const current = now();
      const gate = topics.getMaintenanceGate();
      const state = loadState(db);
      if (gate.mode !== 'normal') {
        const changed = cleanState(state, { now: current, gate });
        if (changed) writeState(db, state);
        return { active: false, reason: 'maintenance' };
      }
      if (!state.active) return { active: false, reason: 'missing' };
      const active = state.active;
      if (active.id !== id) return { active: false, reason: 'missing' };
      if (!safeEqual(String(active.lease?.token || ''), String(token || ''))) return { active: false, reason: 'token' };
      if (active.lease?.generation !== generation) return { active: false, reason: 'generation' };
      if (Number(active.lease?.maintenanceGeneration) !== Number(gate.maintenanceGeneration)) {
        const { lease, ...rest } = active;
        pushHistory(state, { ...rest, status: 'failed', error: '维护门禁已变更', finishedAt: iso(current) }, current);
        state.active = null;
        writeState(db, state);
        return { active: false, reason: 'maintenance_generation' };
      }
      const until = parseDate(active.lease?.until) ?? 0;
      if (until <= current) {
        const { lease, ...rest } = active;
        pushHistory(state, { ...rest, status: 'expired', error: '租约已过期', finishedAt: iso(current) }, current);
        state.active = null;
        writeState(db, state);
        return { active: false, reason: 'expired' };
      }
      if (active.mode === 'discussion') {
        const discussion = currentDiscussion(discussionModels.active());
        if (!discussion || discussion.key !== active.discussionConfigKey) {
          const { lease, ...rest } = active;
          pushHistory(state, { ...rest, status: 'failed', error: 'config_changed', finishedAt: iso(current) }, current);
          state.active = null;
          writeState(db, state);
          return { active: false, reason: 'config_changed' };
        }
      }
      return { active: true, leaseRemainingSec: Math.max(0, Math.floor((until - current) / 1000)) };
    });
  }

  function normalizeResultEntry(name, entry, active, current) {
    if (!object(entry)) return { error: `缺少 ${name} 的检查结果` };
    const level = Number(entry.level);
    if (!Number.isInteger(level) || level < 0 || level > 2) return { error: `${name} 的 level 无效` };
    const label = safeText(entry.label, 40);
    if (!label) return { error: `${name} 缺少状态标签` };
    const checkedAt = safeText(entry.checkedAt, 40);
    const checkedMs = parseDate(checkedAt);
    if (checkedMs === null) return { error: `${name} 的 checkedAt 无效` };
    if (checkedMs < (parseDate(active.startedAt) ?? 0) - 5000) return { error: `${name} 的检查时间早于本轮探测` };
    const lines = Array.isArray(entry.lines)
      ? entry.lines.filter((line) => typeof line === 'string' && line.trim()).slice(0, 8).map((line) => safeText(line, 300))
      : [];
    if (!lines.length || lines.every((line) => line.includes('未检查') || line.includes('跳过检查'))) {
      return { error: `${name} 缺少有效明细` };
    }
    if (active.mode === 'runner') {
      if (entry.bindingKey !== active.bindingKey) return { error: `${name} 的绑定与请求不一致` };
      if (entry.scopeKind !== 'runner') return { error: `${name} 的作用域无效` };
    } else if (entry.scopeKind !== 'discussion' || entry.bindingKey) {
      return { error: `${name} 的作用域无效` };
    }
    return {
      entry: {
        level, label, lines, checkedAt,
        bindingKey: active.mode === 'runner' ? (active.bindingKey || null) : null,
        bindingSummary: active.mode === 'runner' ? (active.bindingSummary || null) : null,
        scopeKind: active.mode,
      },
    };
  }

  function boundResult(entries, targetProviders) {
    const copy = { providers: {} };
    for (const name of targetProviders) {
      const key = RUNNER_PREFLIGHT_NAME[name] || name;
      const entry = entries[key];
      copy.providers[key] = {
        level: entry.level,
        label: entry.label,
        lines: entry.lines.slice(0, 4),
        checkedAt: entry.checkedAt,
        ...(entry.bindingKey ? { bindingKey: entry.bindingKey } : {}),
        ...(entry.bindingSummary ? { bindingSummary: entry.bindingSummary } : {}),
        ...(entry.scopeKind ? { scopeKind: entry.scopeKind } : {}),
      };
    }
    copy.at = entries[RUNNER_PREFLIGHT_NAME[targetProviders[0]] || targetProviders[0]]?.checkedAt || iso(now());
    copy.conclusion = Object.values(copy.providers).every((entry) => entry.level === 0)
      ? '可以开始'
      : Object.values(copy.providers).some((entry) => entry.level === 2) ? '不建议开始' : '有风险';
    const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
    if (bytes(copy) <= RESULT_BUDGET_BYTES) return copy;
    for (const entry of Object.values(copy.providers)) entry.lines = compactQuotaLines(entry.lines).slice(0, 1).map((line) => safeText(line, 120));
    if (bytes(copy) <= RESULT_BUDGET_BYTES) return copy;
    for (const entry of Object.values(copy.providers)) entry.lines = entry.lines.slice(0, 1).map((line) => safeText(line, 60));
    if (bytes(copy) > RESULT_BUDGET_BYTES) {
      for (const entry of Object.values(copy.providers)) {
        entry.lines = entry.lines.slice(0, 1).map((line) => safeText(line, 30));
        entry.label = safeText(entry.label, 20);
      }
    }
    return copy;
  }

  function finish(body = {}) {
    const { id, token, generation, status, providers, error, discussionConfigKey } = body;
    if (status !== 'completed' && status !== 'failed') throw new UserError('status 仅支持 completed 或 failed', 400);
    const outcome = db.tx(() => {
      // 取得写锁后读取门禁、代际与当前时间，和部署脚本的维护切换串行化。
      const current = now();
      const gate = topics.getMaintenanceGate();
      if (gate.mode !== 'normal') throw new UserError('系统维护或封闭验收中，拒绝写入额度快照', 503);
      const state = loadState(db);
      const active = state.active;
      if (!active || active.id !== id) throw new UserError('刷新租约不存在或已失效', 409);
      if (!safeEqual(String(active.lease?.token || ''), String(token || ''))) throw new UserError('刷新租约令牌无效', 409);
      if (active.lease?.generation !== generation) throw new UserError('刷新租约代际无效', 409);
      if (Number(active.lease?.maintenanceGeneration) !== Number(gate.maintenanceGeneration)) {
        const { lease, ...rest } = active;
        pushHistory(state, { ...rest, status: 'failed', error: '维护门禁已变更', finishedAt: iso(current) }, current);
        state.active = null;
        writeState(db, state);
        return { reject: 'maintenance_generation' };
      }
      if ((parseDate(active.lease?.until) ?? 0) <= current) {
        const { lease, ...rest } = active;
        pushHistory(state, { ...rest, status: 'expired', error: '租约已过期', finishedAt: iso(current) }, current);
        state.active = null;
        writeState(db, state);
        return { reject: 'expired' };
      }
      if (active.mode === 'discussion') {
        const discussion = currentDiscussion(discussionModels.active());
        if (!discussion || discussion.key !== active.discussionConfigKey || discussionConfigKey !== active.discussionConfigKey) {
          const { lease, ...rest } = active;
          pushHistory(state, { ...rest, status: 'failed', error: 'config_changed', finishedAt: iso(current) }, current);
          state.active = null;
          writeState(db, state);
          return { reject: 'config_changed' };
        }
      }

      let result = null;
      let entries = null;
      if (status === 'completed') {
        if (!object(providers)) throw new UserError('providers 必须为对象', 400);
        const expectedKeys = active.targetProviders.map((name) => RUNNER_PREFLIGHT_NAME[name] || name);
        const actualKeys = Object.keys(providers);
        if (actualKeys.length !== expectedKeys.length || expectedKeys.some((key) => !actualKeys.includes(key))) {
          throw new UserError('提交的检查结果必须且只能包含本轮目标执行器', 400);
        }
        entries = {};
        for (const name of active.targetProviders) {
          const key = RUNNER_PREFLIGHT_NAME[name] || name;
          const normalized = normalizeResultEntry(name, providers[key], active, current);
          if (normalized.error) throw new UserError(normalized.error, 400);
          entries[key] = normalized.entry;
        }
        result = boundResult(entries, active.targetProviders);
      }

      const { lease, ...rest } = active;
      state.active = null;
      if (status === 'completed') {
        state.preflightSeq = (Number(state.preflightSeq) || 0) + 1;
        const worker = workerFromMeta(db);
        const storedStatus = object(worker) ? { ...worker } : { at: iso(current), preflight: null };
        const base = object(storedStatus.preflight) ? { ...storedStatus.preflight, providers: { ...(storedStatus.preflight.providers || {}) } } : { providers: {}, at: iso(current) };
        for (const [key, entry] of Object.entries(entries)) base.providers[key] = entry;
        base.at = iso(current);
        base.stage = 'manual';
        base.conclusion = result.conclusion;
        storedStatus.preflight = compactWorkerPreflight(base, { targetProviders: active.targetProviders });
        storedStatus.preflightSeq = state.preflightSeq;
        db.setMeta('worker_status', JSON.stringify(storedStatus));
        pushHistory(state, {
          ...rest,
          status: 'completed',
          finishedAt: iso(current),
          result,
        }, current);
        writeState(db, state);
        // 回执返回已持久化的完整快照；4 行/1,500 字节预算只作用于本次 request.result，
        // 避免心跳按同 checkedAt 把截断版本写回 worker_status.preflight。
        return { ok: true, preflight: decoratePreflight(storedStatus.preflight), preflightSeq: state.preflightSeq };
      }
      pushHistory(state, {
        ...rest,
        status: 'failed',
        error: safeText(error || '预检失败', 300),
        finishedAt: iso(current),
      }, current);
      writeState(db, state);
      return { ok: true, preflightSeq: state.preflightSeq };
    });
    // 终态已提交后再由路由返回错误；事务内抛错会回滚刚写入的 failed/expired 记录。
    if (outcome?.reject === 'config_changed') throw new UserError('讨论配置已变化，本次结果已丢弃', 409);
    if (outcome?.reject === 'expired') throw new UserError('刷新租约已过期', 409);
    if (outcome?.reject === 'maintenance_generation') throw new UserError('维护门禁已变更，拒绝写入额度快照', 409);
    return outcome;
  }

  function mergeHeartbeatStatus(status, { incomingSeq = 0 } = {}) {
    const refresh = loadState(db);
    const currentSeq = Number(refresh.preflightSeq) || 0;
    let storedStatus = null;
    try { storedStatus = JSON.parse(db.getMeta('worker_status') || 'null'); } catch { storedStatus = null; }
    const merged = mergeWorkerPreflight(
      object(storedStatus?.preflight) ? storedStatus.preflight : null,
      object(status?.preflight) ? status.preflight : null,
      { incomingSeq, currentSeq },
    );
    const out = { ...status };
    out.preflight = merged ? compactWorkerPreflight(merged) : (status?.preflight || null);
    out.preflightSeq = Math.max(currentSeq, Number.isInteger(incomingSeq) ? incomingSeq : 0);
    return out;
  }

  return { getState, getPreflightSnapshot, requestRefresh, claim, checkLease, finish, mergeHeartbeatStatus };
}
