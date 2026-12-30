// 讨论组模型与执行设置（方案 B）：七对象全栈解耦、多 Runner 支持、异构守卫与不可变快照
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserError } from './store.js';
import { readDiscussionMaintenanceGate } from '../lib/discussion-maintenance.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROUTES_PATH = path.resolve(__dirname, '../../discuss/claude-routes.default.json');

function canonicalizeRouteModels(models) {
  if (!models || typeof models !== 'object' || Array.isArray(models)) return '{}';
  const sorted = {};
  for (const mKey of Object.keys(models).sort()) {
    const mVal = models[mKey];
    if (mVal && typeof mVal === 'object') {
      sorted[mKey] = {
        modelFamily: String(mVal.modelFamily || '').trim(),
        originVendor: String(mVal.originVendor || '').trim(),
        upstreamModel: String(mVal.upstreamModel || mKey).trim(),
      };
    }
  }
  return JSON.stringify(sorted);
}

export function loadRegisteredRoutes() {
  if (process.env.CLAUDE_ROUTES_JSON) {
    let data;
    try {
      data = JSON.parse(process.env.CLAUDE_ROUTES_JSON);
    } catch {
      throw new UserError('环境变量 CLAUDE_ROUTES_JSON 格式错误：JSON 解析失败', 503);
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.routes)) {
      throw new UserError('环境变量 CLAUDE_ROUTES_JSON 格式错误：必须为包含 routes 数组的 JSON 对象', 503);
    }
    return data.routes;
  }
  const customPath = process.env.CLAUDE_ROUTES_FILE || '/etc/ai-sota-routes.json';
  for (const [index, file] of [customPath, DEFAULT_ROUTES_PATH].entries()) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (!data || !Array.isArray(data.routes)) throw new Error('invalid routes');
      return data.routes;
    } catch (error) {
      if (index === 0 && error.code === 'ENOENT' && !process.env.CLAUDE_ROUTES_FILE) continue;
      throw new UserError(`路由登记文件无法读取或格式错误：${file}`, 503);
    }
  }
  return [];
}

export const RUNNER_TYPES = ['claude', 'codex', 'agy', 'opencode'];
export const MODEL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export const ROLES_V2 = [
  { id: 'host', label: '阶段宿主', defaultRunner: 'claude', defaultModel: 'claude-sonnet-5-5', defaultEffort: 'high', role: 'host' },
  { id: 'primary-chair', label: '主主持 · 最终综合', defaultRunner: 'claude', defaultModel: 'claude-sonnet-5-5', defaultEffort: 'high', role: 'chair' },
  { id: 'skeptic', label: '质疑席', defaultRunner: 'codex', defaultModel: 'gpt-6.1-sol', defaultEffort: 'high', role: 'skeptic' },
  { id: 'advisor', label: '顾问席', defaultRunner: 'agy', defaultModel: 'gemini-3.8-flash-high', defaultEffort: 'high', role: 'advisor' },
  { id: 'verifier', label: '核验席', defaultRunner: 'claude', defaultModel: 'claude-opus-5-5', defaultEffort: 'high', role: 'verifier' },
  { id: 'secondary-chair', label: '第二主持', defaultRunner: 'codex', defaultModel: 'gpt-6-sol', defaultEffort: 'medium', role: 'chair' },
  { id: 'final-review', label: '独立终审', defaultRunner: 'codex', defaultModel: 'gpt-6.1-sol', defaultEffort: 'high', role: 'final-review' },
];

// 向后兼容 v1
export const MODEL_ROWS = [
  { id: 'primary-chair', label: '主主持 · 最终综合', provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high', readonly: true },
  { id: 'skeptic', label: '质疑席', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
  { id: 'advisor', label: '顾问席', provider: 'agy', model: 'gemini-3.8-flash-high', effort: 'high' },
  { id: 'verifier', label: '核验席', provider: 'claude', model: 'claude-opus-5-5', effort: 'high' },
  { id: 'secondary-chair', label: '第二主持', provider: 'codex', model: 'gpt-6-sol', effort: 'medium' },
  { id: 'final-review', label: '独立终审', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
];

export const KEY_V2 = 'discussion_execution_settings_v2';
export const KEY_V1 = 'discussion_model_settings';
export const VALIDATION_LEASE_SECONDS = 900; // 15 分钟
export const VALIDATION_MAX_ATTEMPTS = 3;

const MAX_AGE = 5 * 60_000;
const stamp = () => new Date().toISOString();

export function inferOrigin(runnerType, modelId = '', upstreamProviderId = null, routeId = null) {
  const rawModel = String(modelId || '').trim();
  let namespace = '';
  let modelName = rawModel;
  if (rawModel.includes('/')) {
    const slashIdx = rawModel.indexOf('/');
    namespace = rawModel.slice(0, slashIdx).toLowerCase();
    modelName = rawModel.slice(slashIdx + 1);
  }
  const mid = modelName.toLowerCase();
  const up = String(upstreamProviderId || namespace || '').toLowerCase();

  // 1. Claude 执行器：官方通道与兼容路由
  if (runnerType === 'claude') {
    if (routeId && routeId !== 'native' && routeId !== 'route-anthropic-native') {
      const routes = loadRegisteredRoutes();
      const route = routes.find((r) => r.id === routeId);
      if (route && !zhipuDrifted(route)) {
        const mapped = route.models?.[rawModel] || route.models?.['*'];
        if (!mapped) return { vendor: 'unknown', family: 'unknown', assurance: 'unknown' };
        return { vendor: mapped.originVendor || route.originVendor, family: mapped.modelFamily || route.modelFamily, assurance: route.originAssurance || 'approved-route' };
      }
      return { vendor: 'unknown', family: 'unknown', assurance: 'unknown' };
    }
    // 官方直连只认 Claude 自家机型：CLI 配置换成其他厂商端点时，其余机型一律 unknown，不得记作 anthropic:claude。
    if ((!up || up === 'anthropic') && (mid.startsWith('claude') || mid.startsWith('anthropic'))) {
      return { vendor: 'anthropic', family: 'claude', assurance: 'approved-route' };
    }
    return { vendor: 'unknown', family: 'unknown', assurance: 'unknown' };
  }

  // 2. Codex 执行器：官方通道，面向 OpenAI / GPT
  if (runnerType === 'codex') {
    // 同理只认 OpenAI 自家机型：经 config.toml 换成其他厂商端点的模型不得记作 openai:gpt。
    if ((!up || up === 'openai') && /^(?:gpt|o\d|codex|chatgpt)/.test(mid)) {
      return { vendor: 'openai', family: 'gpt', assurance: 'approved-route' };
    }
    return { vendor: 'unknown', family: 'unknown', assurance: 'unknown' };
  }

  // 3. AGY 执行器：Google 通道，但通过命名空间/模型名准确识别实际模型归属
  if (runnerType === 'agy') {
    if (up === 'google' || (!up && mid.startsWith('gemini'))) {
      return { vendor: 'google', family: 'gemini', assurance: 'approved-route' };
    }
    if (up === 'anthropic' || (!up && mid.startsWith('claude'))) {
      return { vendor: 'anthropic', family: 'claude', assurance: 'approved-route' };
    }
    if (up === 'openai' || (!up && (mid.startsWith('gpt') || mid.startsWith('o1') || mid.startsWith('o3')))) {
      return { vendor: 'openai', family: 'gpt', assurance: 'approved-route' };
    }
    if (up === 'deepseek' || (!up && mid.startsWith('deepseek'))) {
      return { vendor: 'deepseek', family: 'deepseek', assurance: 'approved-route' };
    }
    return { vendor: 'unknown', family: 'unknown', assurance: 'unknown' };
  }

  // 4. OpenCode 执行器：多网关通道，必须拆解命名空间并严格对齐受信任审核白名单
  if (runnerType === 'opencode') {
    const rawUpstream = upstreamProviderId ? String(upstreamProviderId).trim().toLowerCase() : '';
    const rawNamespace = namespace ? String(namespace).trim().toLowerCase() : '';
    // 若两者皆提供且不一致，或均未提供，视为不可信或缺少上游
    if (!rawUpstream && !rawNamespace) {
      return { vendor: 'unknown', family: 'unknown', assurance: 'unknown' };
    }
    if (rawUpstream && rawNamespace && rawUpstream !== rawNamespace) {
      return { vendor: 'unknown', family: 'unknown', assurance: 'unknown' };
    }
    const upstream = rawUpstream || rawNamespace;
    // Go 使用自己的 CLI 命名空间，来源识别沿用官方 OpenCode 网关规则。
    const effectiveUp = upstream === 'opencode-go' ? 'opencode' : upstream;

    // 匹配 OpenCode 官方 Go 模型或指定提供方
    if (effectiveUp === 'anthropic' || effectiveUp === 'opencode') {
      if (mid.startsWith('claude')) return { vendor: 'anthropic', family: 'claude', assurance: 'approved-route' };
    }
    if (effectiveUp === 'openai' || effectiveUp === 'opencode') {
      if (mid.startsWith('gpt') || mid.startsWith('o1') || mid.startsWith('o3') || mid.startsWith('chatgpt')) {
        return { vendor: 'openai', family: 'gpt', assurance: 'approved-route' };
      }
    }
    if (effectiveUp === 'google' || effectiveUp === 'opencode') {
      if (mid.startsWith('gemini')) return { vendor: 'google', family: 'gemini', assurance: 'approved-route' };
    }
    if (effectiveUp === 'deepseek' || effectiveUp === 'opencode') {
      if (mid.startsWith('deepseek')) return { vendor: 'deepseek', family: 'deepseek', assurance: 'approved-route' };
    }
    // OpenCode 内置的 GLM Coding Plan 提供方 ID 为 zhipuai-coding-plan，与 OpenCode Go 目录一样按真实厂商归属。
    if (effectiveUp === 'zhipu' || effectiveUp === 'zhipuai-coding-plan' || effectiveUp === 'opencode') {
      if (mid.startsWith('glm')) return { vendor: 'zhipu', family: 'glm', assurance: 'approved-route' };
    }
    if (effectiveUp === 'moonshot' || effectiveUp === 'opencode') {
      if (mid.startsWith('kimi')) return { vendor: 'moonshot', family: 'kimi', assurance: 'approved-route' };
    }
    if (effectiveUp === 'minimax' || effectiveUp === 'opencode') {
      if (mid.startsWith('minimax')) return { vendor: 'minimax', family: 'minimax', assurance: 'approved-route' };
    }
    if (effectiveUp === 'alibaba' || effectiveUp === 'opencode') {
      if (mid.startsWith('qwen')) return { vendor: 'alibaba', family: 'qwen', assurance: 'approved-route' };
    }
    if (effectiveUp === 'xai' || effectiveUp === 'opencode') {
      if (mid.startsWith('grok')) return { vendor: 'xai', family: 'grok', assurance: 'approved-route' };
    }
    if (effectiveUp === 'xiaomi' || effectiveUp === 'opencode') {
      if (mid.startsWith('mimo')) return { vendor: 'xiaomi', family: 'mimo', assurance: 'approved-route' };
    }
    if (effectiveUp === 'meituan' || effectiveUp === 'opencode') {
      if (mid.startsWith('longcat')) return { vendor: 'meituan', family: 'longcat', assurance: 'approved-route' };
    }
    if (effectiveUp === 'stepfun' || effectiveUp === 'opencode') {
      if (mid.startsWith('step')) return { vendor: 'stepfun', family: 'step', assurance: 'approved-route' };
    }
    if (effectiveUp === 'beam' || effectiveUp === 'opencode') {
      if (mid.startsWith('beam')) return { vendor: 'beam', family: 'beam', assurance: 'approved-route' };
    }
    if (effectiveUp === 'iceman' || effectiveUp === 'opencode') {
      if (mid.startsWith('iceman')) return { vendor: 'iceman', family: 'iceman', assurance: 'approved-route' };
    }
    if (effectiveUp === 'meta' || effectiveUp === 'opencode') {
      if (mid.startsWith('muse')) return { vendor: 'meta', family: 'muse', assurance: 'approved-route' };
    }
    if (effectiveUp === 'tencent' || effectiveUp === 'opencode') {
      if (mid.startsWith('hy')) return { vendor: 'tencent', family: 'hunyuan', assurance: 'approved-route' };
    }
    // 未经审核确认的路由、无明确上游或未知 gateway：一律 unknown，杜绝自动 approved-vendor 绕过
    return { vendor: 'unknown', family: 'unknown', assurance: 'unknown' };
  }

  return { vendor: 'unknown', family: 'unknown', assurance: 'unknown' };
}

const RUNNER_LABELS = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', opencode: 'OpenCode' };
const ROLE_PRIORITY = {
  claude: ['primary-chair', 'host', 'verifier', 'skeptic', 'advisor', 'secondary-chair', 'final-review'],
  codex: ['skeptic', 'final-review', 'secondary-chair', 'primary-chair', 'host', 'verifier', 'advisor'],
  agy: ['advisor', 'primary-chair', 'host', 'verifier', 'skeptic', 'secondary-chair', 'final-review'],
  opencode: ['primary-chair', 'verifier', 'skeptic', 'advisor', 'secondary-chair', 'host', 'final-review'],
};

export function activeBindings(config) {
  const out = [];
  if (!config || typeof config !== 'object') return out;
  const bindings = config.bindings && typeof config.bindings === 'object' ? config.bindings : {};
  const push = (role, bindingRef, inline) => {
    if (bindingRef && bindings[bindingRef]) out.push({ role, binding: bindings[bindingRef] });
    else if (inline && typeof inline === 'object') out.push({ role, binding: inline });
  };
  if (config.protocol === 2) {
    push('host', config.host?.bindingRef, config.host);
    push('final-review', config.finalReview?.bindingRef, config.finalReview);
    for (const seat of config.council?.seats || []) push(seat?.id, seat?.bindingRef, seat);
  }
  return out;
}

function routeForBinding(config, routeId) {
  if (!routeId || routeId === 'native' || routeId === 'route-anthropic-native') return null;
  const routes = Array.isArray(config?.routes) ? config.routes : loadRegisteredRoutes();
  const route = routes.find((item) => item && item.id === routeId);
  return route || null;
}

function publicRoute(route) {
  if (!route) return null;
  const models = route.models && typeof route.models === 'object'
    ? Object.fromEntries(Object.entries(route.models).map(([key, value]) => [key, {
      upstreamModel: value?.upstreamModel || key,
      originVendor: value?.originVendor || route.originVendor || null,
      modelFamily: value?.modelFamily || route.modelFamily || null,
    }]))
    : undefined;
  return {
    id: route.id,
    version: route.version,
    endpoint: route.endpoint,
    credentialRef: route.credentialRef || null,
    originVendor: route.originVendor || null,
    modelFamily: route.modelFamily || null,
    originAssurance: route.originAssurance || null,
    models,
  };
}

// 无密钥绑定身份：只覆盖冻结绑定与兼容路由身份，永不包含密钥或凭据文件内容。
export function bindingIdentity(runnerType, binding) {
  const route = binding?.route || null;
  const matched = route && binding?.modelId
    ? (route.models?.[binding.modelId] || route.models?.['*'] || null)
    : null;
  const identity = {
    runnerType,
    modelId: binding?.modelId || null,
    upstreamProviderId: binding?.upstreamProviderId || null,
    routeId: binding?.routeId || 'native',
    routeRevision: String(binding?.routeRevision || '1'),
    originVendor: binding?.originVendor || null,
    modelFamily: binding?.modelFamily || null,
    bindingCredentialRef: binding?.bindingCredentialRef || route?.credentialRef || null,
  };
  if (route) {
    identity.route = {
      routeId: route.id,
      routeVersion: String(route.version || '1'),
      endpoint: route.endpoint || null,
      credentialRef: route.credentialRef || `cred-${route.id}`,
      originVendor: route.originVendor || null,
      modelFamily: route.modelFamily || null,
      originAssurance: route.originAssurance || null,
      matchedModelMapping: matched ? {
        mapKey: route.models?.[binding.modelId] ? binding.modelId : '*',
        upstreamModel: matched.upstreamModel || null,
        originVendor: matched.originVendor || null,
        modelFamily: matched.modelFamily || null,
      } : null,
      modelsCanonical: canonicalizeRouteModels(route.models),
    };
  }
  return identity;
}

export function bindingKeyFor(runnerType, binding) {
  return createHash('sha256').update(JSON.stringify(bindingIdentity(runnerType, binding))).digest('hex').slice(0, 16);
}

function bindingSummaryFor(runnerType, binding) {
  const base = `${runnerType} · ${binding.modelId || '未指定模型'}`;
  const route = binding.route;
  if (!route || !binding.routeId || ['native', 'route-anthropic-native'].includes(binding.routeId)) return base;
  return `${base} · 路由 ${route.id} (${route.credentialRef || `cred-${route.id}`})`;
}

function buildRunnerBinding(runnerType, raw, config) {
  const fields = extractBindingFields(raw || {}, { strict: false });
  const modelId = fields.modelId;
  const effectiveDispatchModel = fields.effectiveDispatchModel || modelId;
  const upstreamProviderId = fields.upstreamProviderId
    || (runnerType === 'opencode' && modelId.includes('/') ? modelId.slice(0, modelId.indexOf('/')) : null);
  const routeId = raw?.routeId || (runnerType === 'claude' ? 'native' : 'native');
  const routeRevision = raw?.routeRevision || raw?.routeRevision === 0 ? raw?.routeRevision : '1';
  const route = runnerType === 'claude' ? routeForBinding(config, routeId) : null;
  if (runnerType === 'claude' && routeId && routeId !== 'native' && routeId !== 'route-anthropic-native') {
    if (!route) return { error: `兼容路由 ${routeId} 未登记` };
    if (routeId === ZHIPU_ROUTE) {
      const registered = loadRegisteredRoutes().find(r => r.id === routeId);
      if (!registered) return { error: '智谱官方路由未登记' };
      try {
        assertZhipuRoute(route);
        assertZhipuRoute(registered);
      } catch (error) { return { error: error.message }; }
    }
    if (!route.models?.[modelId] && !route.models?.['*']) return { error: `兼容路由 ${routeId} 未覆盖模型 ${modelId}` };
  }
  const inferred = inferOrigin(runnerType, effectiveDispatchModel, upstreamProviderId, routeId);
  const originVendor = raw?.originVendor || inferred.vendor;
  const modelFamily = raw?.modelFamily || inferred.family;
  const originAssurance = raw?.originAssurance || inferred.assurance || 'unknown';
  if (originAssurance !== 'approved-route') return { error: '模型来源未经批准路由核验' };
  // OpenCode 派发必须携带上游命名空间（如 opencode-go/glm-5.3）；模型家族来自 inferOrigin，绝不用含 `/` 的模型名回填。
  const dispatchModelId = runnerType === 'opencode' ? effectiveDispatchModel : modelId;
  const binding = {
    runnerType,
    modelId: dispatchModelId,
    effort: fields.effort,
    upstreamProviderId,
    routeId: routeId || 'native',
    routeRevision: String(routeRevision || '1'),
    originVendor,
    modelFamily,
    canonicalOriginKey: raw?.canonicalOriginKey || `${originVendor}:${modelFamily}`,
    originAssurance,
    bindingCredentialRef: raw?.credentialRef || route?.credentialRef || null,
    route: publicRoute(route),
  };
  binding.bindingKey = bindingKeyFor(runnerType, binding);
  binding.bindingSummary = bindingSummaryFor(runnerType, binding);
  return binding;
}

function inventoryBinding(runnerType, provider) {
  const models = Array.isArray(provider?.models) ? provider.models : [];
  // OpenCode 未分配席位时优先使用 CLI 最近选择/默认模型，目录未列出时回退目录顺序。
  const preferred = runnerType === 'opencode' && identifier(provider?.defaultModel) ? provider.defaultModel : '';
  const preferredEffort = runnerType === 'opencode' && MODEL_EFFORTS.includes(provider?.defaultEffort) ? provider.defaultEffort : null;
  const preferredModel = preferred ? models.find((m) => String(m?.id || '') === preferred) : null;
  const ordered = preferredModel ? [preferredModel, ...models.filter((m) => m !== preferredModel)] : models;
  for (const model of ordered) {
    const modelId = String(model?.id || '');
    if (!modelId) continue;
    const declared = Array.isArray(model.efforts) ? model.efforts : [];
    const effort = model === preferredModel && preferredEffort && declared.includes(preferredEffort)
      ? preferredEffort : (declared[0] || null);
    const binding = buildRunnerBinding(runnerType, {
      runnerType, modelId, effort,
      upstreamProviderId: runnerType === 'opencode' && modelId.includes('/') ? modelId.slice(0, modelId.indexOf('/')) : null,
    }, { routes: [] });
    if (!binding.error) return binding;
  }
  return null;
}

/**
 * 解析审批页可选的 4 家单 Runner 与冻结绑定。
 * 优先当前生效讨论组配置（protocol 2 席位/host/finalReview，protocol 1 rows），
 * 次选执行器盘点目录；明确未认证、过期盘点与陈旧快照一律禁用。
 */
export function resolveInterpretationRunners({ discussionModels, worker } = {}) {
  const info = (() => { try { return discussionModels?.info?.() || {}; } catch { return {}; } })();
  const active = info.active || null;
  const inventory = info.inventory || null;
  const agents = worker && typeof worker.agents === 'object' ? worker.agents : null;
  const candidates = activeBindings(active);
  if (active?.protocol === 1 && Array.isArray(active.rows)) {
    for (const row of active.rows) candidates.push({ role: row.id, binding: { runnerType: row.provider, modelId: row.model, effort: row.effort } });
  }
  return RUNNER_TYPES.map((runnerType) => {
    const label = RUNNER_LABELS[runnerType] || runnerType;
    const disabled = (reason) => ({ runnerType, label, enabled: false, reason, source: 'none', binding: null });
    // 执行器 CLI 安装状态门禁
    if (agents && (!agents[runnerType] || agents[runnerType] === '未知' || agents[runnerType] === '未安装')) {
      return disabled('执行器未安装该 CLI 或版本未知');
    }
    const inv = inventory?.providers?.[runnerType] || null;
    // 从当前生效配置按确定性角色优先级取绑定
    let found = null;
    for (const role of ROLE_PRIORITY[runnerType] || []) {
      const hit = candidates.find((item) => item.role === role && extractBindingFields(item.binding || {}).runnerType === runnerType);
      if (hit) { found = hit; break; }
    }
    if (!found) {
      found = candidates.find((item) => extractBindingFields(item.binding || {}).runnerType === runnerType) || null;
    }
    let binding = null;
    let source = 'active';
    if (found) {
      const built = buildRunnerBinding(runnerType, found.binding, active);
      if (built.error) return disabled(built.error);
      binding = built;
    } else {
      // 未分配在 Council 席位时，严格使用已认证且未过期的盘点目录
      if (!inv || inv.stale === true || inv.status !== 'ok') return disabled('当前讨论组配置未启用且无已认证可用模型');
      binding = inventoryBinding(runnerType, inv);
      if (!binding) return disabled('当前讨论组配置未启用且无已认证可用模型');
      source = 'inventory';
    }
    // 原生 CLI 状态门禁（Claude 兼容路由不受原生 Claude 未认证约束）
    const compatClaude = runnerType === 'claude' && binding.routeId && !['native', 'route-anthropic-native'].includes(binding.routeId);
    if (!compatClaude) {
      if (inv && inv.status === 'unauthenticated') return disabled('执行器当前未认证该 CLI');
      if (inventory === null) {
        // 首次盘点前：即便存在生效绑定，也必须由执行器心跳报出有效 CLI 版本，禁止把从未上报可用的原生 Runner 放进审批。
        const version = agents?.[runnerType];
        if (!agents || !version || version === '未知' || version === '未安装') {
          return disabled('执行器尚未上报该 CLI 的有效版本，请等待执行器上线');
        }
      } else if (!inv || inv.stale === true || inv.status !== 'ok') {
        return disabled('模型目录已过期或失败，请先刷新模型目录');
      }
    }
    if (binding.originAssurance !== 'approved-route') return disabled('模型来源未经批准路由核验');
    // 同时导出顶层无密钥绑定标识，审批视图与刷新请求统一读取同一字段。
    return {
      runnerType, label, enabled: true, reason: '', source, binding,
      bindingKey: binding.bindingKey || null,
      bindingSummary: binding.bindingSummary || null,
    };
  });
}

export function defaultsV2() {
  const bindings = {};
  const now = stamp();
  ROLES_V2.forEach((r) => {
    const ref = `binding-${r.id}`;
    const origin = inferOrigin(r.defaultRunner, r.defaultModel, null);
    let policy = 'non_voting';
    if (r.role === 'skeptic' || r.role === 'verifier') policy = 'strong';
    else if (r.role === 'advisor') policy = 'ordinary_optional';
    bindings[ref] = {
      runnerType: r.defaultRunner,
      connectionId: `conn-${r.defaultRunner}`,
      connectionRevision: '1',
      credentialRef: `cred-${r.defaultRunner}`,
      modelId: r.defaultModel,
      effort: r.defaultEffort,
      upstreamProviderId: r.defaultRunner === 'opencode' ? 'anthropic' : null,
      originVendor: origin.vendor,
      modelFamily: origin.family,
      originAssurance: origin.assurance || 'approved-route',
      capabilityProfile: 'v2',
      safetyProfile: 'v2',
      quotaScopeId: `quota-${r.defaultRunner}`,
      routeId: r.defaultRunner === 'claude' ? 'native' : null,
      routeRevision: r.defaultRunner === 'claude' ? '1' : null,
      canonicalOriginKey: `${origin.vendor}:${origin.family}`,
      votingPolicy: policy,
    };
  });
  const cfg = {
    protocol: 2,
    id: 'baseline-default',
    configId: 'baseline-default',
    createdAt: now,
    registryRevision: 'registry-v2',
    baselineId: 'baseline-v1.0',
    bindings,
    host: { bindingRef: 'binding-host' },
    council: {
      seats: [
        { id: 'primary-chair', role: 'chair', bindingRef: 'binding-primary-chair', canonicalOriginKey: 'anthropic:claude', votingPolicy: 'non_voting', routeId: 'native', routeRevision: '1' },
        { id: 'skeptic', role: 'skeptic', bindingRef: 'binding-skeptic', canonicalOriginKey: 'openai:gpt', votingPolicy: 'strong' },
        { id: 'advisor', role: 'advisor', bindingRef: 'binding-advisor', canonicalOriginKey: 'google:gemini', votingPolicy: 'ordinary_optional' },
        { id: 'verifier', role: 'verifier', bindingRef: 'binding-verifier', canonicalOriginKey: 'anthropic:claude', votingPolicy: 'strong', routeId: 'native', routeRevision: '1' },
        { id: 'secondary-chair', role: 'chair', bindingRef: 'binding-secondary-chair', canonicalOriginKey: 'openai:gpt', votingPolicy: 'non_voting' },
      ],
    },
    finalReview: { bindingRef: 'binding-final-review' },
    policies: {
      pipelineRevision: 'locked-policy-v1.9',
      diversityRevision: 'diversity-v2',
      reviewEvidenceVersion: 2,
      safetyRevision: 'qualified-policy-v2',
    },
    engine: {
      discussionCommit: '3b04180d16279dd43876c90dbd8ecb0b303207ec',
      pluginCommit: '08ea53eef884cc62551ad47f81bcf634badd2895',
    },
  };
  const defaultRoutes = validateCompatibleRoutes(loadRegisteredRoutes());
  if (defaultRoutes.length > 0) {
    cfg.routes = defaultRoutes;
  }
  attachRowsProjection(cfg);
  return cfg;
}

export function defaultsV1() {
  return {
    protocol: 1,
    id: 'default',
    createdAt: null,
    rows: MODEL_ROWS.map(({ id, provider, model, effort }) => ({ id, provider, model, effort })),
  };
}

export function extractBindingFields(b, { strict = false, label = '' } = {}) {
  if (!b || typeof b !== 'object') {
    if (strict) throw new UserError(`席位 ${label} 缺少绑定的模型配置`);
    return { runnerType: '', modelId: '', effort: null, upstreamProviderId: null, effectiveDispatchModel: '', conflicts: {} };
  }
  const trimOrNull = (v) => (v !== undefined && v !== null && String(v).trim() !== '' ? String(v).trim() : null);

  const r1 = trimOrNull(b.runnerType);
  const r2 = trimOrNull(b.runner);
  const r3 = trimOrNull(b.provider);
  const rUnique = Array.from(new Set([r1, r2, r3].filter((x) => x !== null)));
  if (strict && rUnique.length > 1) {
    throw new UserError(`席位 ${label} 的执行器字段冲突：${rUnique.join(' vs ')}`);
  }
  const runnerType = r1 || r2 || r3 || '';

  const m1 = trimOrNull(b.modelId);
  const m2 = trimOrNull(b.model);
  if (strict && m1 && m2 && m1 !== m2) {
    throw new UserError(`席位 ${label} 的模型字段冲突：${m1} vs ${m2}`);
  }
  const modelId = m1 || m2 || '';

  const u1 = trimOrNull(b.upstreamProviderId);
  const u2 = trimOrNull(b.upstream);
  if (strict && u1 && u2 && u1 !== u2) {
    throw new UserError(`席位 ${label} 的上游通道字段冲突（upstreamProviderId 与 upstream 不一致）：${u1} vs ${u2}`);
  }
  const upstreamProviderId = u1 || u2 || null;

  if (runnerType === 'opencode' && modelId.includes('/')) {
    const ns = modelId.slice(0, modelId.indexOf('/'));
    if (strict && upstreamProviderId && ns !== upstreamProviderId) {
      throw new UserError(`席位 ${label} 的模型命名空间（${ns}）与上游通道（${upstreamProviderId}）冲突`);
    }
  }

  const rawEffort = b.effort;
  const effort = (rawEffort === null || rawEffort === 'null' || rawEffort === '' || rawEffort === undefined)
    ? null
    : String(rawEffort).trim().toLowerCase();

  const conflicts = {};
  if (rUnique.length > 1) conflicts.runnerConflict = rUnique;
  if (m1 && m2 && m1 !== m2) conflicts.modelConflict = [m1, m2];
  if (u1 && u2 && u1 !== u2) conflicts.upstreamConflict = [u1, u2];

  const effectiveDispatchModel = (runnerType === 'opencode' && upstreamProviderId && modelId && !modelId.startsWith(`${upstreamProviderId}/`))
    ? `${upstreamProviderId}/${modelId}`
    : modelId;

  return {
    runnerType,
    modelId,
    effort,
    upstreamProviderId,
    effectiveDispatchModel,
    conflicts,
  };
}

const ZHIPU_ROUTE = 'route-zhipu-compat';
const ZHIPU_ENDPOINT = 'https://open.bigmodel.cn/api/anthropic';

// 先校验原始地址，避免 URL 构造器消除路径中的 ..、空查询串等差异。
function zhipuDrifted(route) {
  return route?.id === ZHIPU_ROUTE && (route.originVendor !== 'zhipu' || typeof route.endpoint !== 'string'
    || !/^https:\/\/open\.bigmodel\.cn(?::443)?$/i.test(route.endpoint?.split('/').slice(0, 3).join('/'))
    || !/^api\/anthropic\/*$/.test(route.endpoint?.split('/').slice(3).join('/')));
}

function assertZhipuRoute(route) {
  if (route?.id !== ZHIPU_ROUTE) return;
  if (route.endpointDrifted || zhipuDrifted(route)) throw new UserError('智谱官方路由端点已漂移，请核对登记配置');
  if (route.credentialRef !== 'cred-zhipu-compat' || route.modelFamily !== 'glm'
      || route.originAssurance !== 'approved-route' || route.models?.['*']
      || Object.values(route.models || {}).some(m => (m.originVendor || 'zhipu') !== 'zhipu' || (m.modelFamily || 'glm') !== 'glm')) {
    throw new UserError('智谱官方路由凭据引用、来源或模型映射无效');
  }
}

export function validateCompatibleRoutes(routes, config = null) {
  if (!routes) return [];
  if (!Array.isArray(routes)) {
    throw new UserError('兼容路由配置必须为数组');
  }
  const validated = [];
  const seenIds = new Set();
  for (const r of routes) {
    if (!r || typeof r !== 'object') throw new UserError('兼容路由条目无效');
    const id = String(r.id || '').trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(id)) {
      throw new UserError(`兼容路由 ID 格式无效：${id}`);
    }
    if (seenIds.has(id)) {
      throw new UserError(`兼容路由 ID 重复：${id}`);
    }
    seenIds.add(id);

    let endpoint = String(r.endpoint || '').trim();
    const drift = zhipuDrifted({ ...r, id, endpoint });
    if (id === ZHIPU_ROUTE && !drift) endpoint = ZHIPU_ENDPOINT;
    if (!drift && !endpoint) {
      throw new UserError(`路由 ${id} 缺少端点 endpoint`);
    }
    if (!drift) {
      try {
        const u = new URL(endpoint);
        const isHttp = u.protocol === 'http:';
        const isHttps = u.protocol === 'https:';
        if (!isHttp && !isHttps) {
          throw new UserError(`路由 ${id} 端点协议必须为 https 或本地 http：${endpoint}`);
        }
        if (isHttp && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost' && u.hostname !== '[::1]') {
          throw new UserError(`路由 ${id} 仅支持本地回环使用 http 端点，远程端点必须为 https：${endpoint}`);
        }
      } catch (e) {
        if (e instanceof UserError) throw e;
        throw new UserError(`路由 ${id} 端点 URL 格式无效：${endpoint}`);
      }
    }

    if (r.models !== undefined && (typeof r.models !== 'object' || r.models === null || Array.isArray(r.models))) {
      throw new UserError(`路由 ${id} 的 models 必须为映射字典`);
    }

    // 脱敏存储：只保留元数据字段，剔除 secret / apiKey
    const cleanRoute = {
      id,
      version: String(r.version || '1'),
      name: text(r.name || id, 100),
      endpoint,
      credentialRef: text(r.credentialRef || `cred-${id}`, 80),
      originVendor: text(r.originVendor || 'unknown', 50),
      modelFamily: text(r.modelFamily || 'unknown', 50),
      originAssurance: text(r.originAssurance || 'approved-route', 50),
      models: {},
    };
    if (r.models && typeof r.models === 'object') {
      for (const [mKey, mVal] of Object.entries(r.models)) {
        if (mKey !== '*' && !identifier(mKey)) continue;
        if (mVal && typeof mVal === 'object') {
          cleanRoute.models[mKey] = {
            upstreamModel: String(mVal.upstreamModel || mKey).trim(),
            originVendor: text(mVal.originVendor || cleanRoute.originVendor, 50),
            modelFamily: text(mVal.modelFamily || cleanRoute.modelFamily, 50),
          };
        }
      }
    }
    if (drift) cleanRoute.endpointDrifted = true;
    validated.push(cleanRoute);
  }

  // 若传入了 config，校验 config 中所有 claude 绑定所引用的路由均在权威路由注册表中存在并覆盖其 modelId
  if (config && config.bindings && typeof config.bindings === 'object') {
    const allRoutes = loadRegisteredRoutes();
    for (const [bKey, bObj] of Object.entries(config.bindings)) {
      if (bObj?.runnerType === 'claude') {
        const routeId = bObj.routeId || 'native';
        if (routeId !== 'native' && routeId !== 'route-anthropic-native') {
          const matched = allRoutes.find((r) => r.id === routeId);
          if (!matched) {
            throw new UserError(`未登记的 Claude 路由：${routeId}`);
          }
          assertZhipuRoute(matched);
          if (bObj.modelId && matched.models) {
            const mappedModel = matched.models[bObj.modelId] || matched.models['*'];
            if (!mappedModel) {
              throw new UserError(`所选路由 ${routeId} 未包含模型 ${bObj.modelId} 的显式映射`);
            }
          }
        }
      }
    }
  }

  return validated;
}

export function verifyCandidate(result, binding) {
  if (!result || typeof result !== 'object') {
    return { ok: false, reason: 'missing-result' };
  }
  const isCompatRoute = Boolean(binding?.runnerType === 'claude' && binding?.routeId && binding?.routeId !== 'native' && binding?.routeId !== 'route-anthropic-native');
  if (isCompatRoute) {
    if (result.method !== 'probe' && result.method !== 'qualification') {
      return { ok: false, reason: 'compat-route-requires-probe' };
    }
    if (result.status !== 'passed') {
      return { ok: false, reason: result.reason || 'probe-failed' };
    }
    return { ok: true };
  }
  if (result.status === 'passed') {
    return { ok: true };
  }
  return { ok: false, reason: result.reason || 'check-failed' };
}

export function canonicalizeConfig(config) {
  if (!config) return null;
  const normEffort = (val) => {
    if (val === null || val === 'null' || val === '' || val === undefined) return null;
    return String(val).trim().toLowerCase();
  };

  if (config.protocol === 2) {
    const sortedBindings = {};
    if (config.bindings && typeof config.bindings === 'object') {
      const bKeys = Object.keys(config.bindings).sort();
      for (const k of bKeys) {
        const b = config.bindings[k] || {};
        const ext = extractBindingFields(b, { strict: false, label: k });
        const entry = {
          canonicalOriginKey: b.canonicalOriginKey ?? null,
          capabilityProfile: b.capabilityProfile ?? null,
          connectionId: b.connectionId ?? null,
          connectionRevision: b.connectionRevision ?? null,
          credentialRef: b.credentialRef ?? null,
          effectiveDispatchModel: ext.effectiveDispatchModel,
          effort: ext.effort,
          modelFamily: b.modelFamily ?? null,
          modelId: ext.modelId,
          originAssurance: b.originAssurance ?? null,
          originVendor: b.originVendor ?? null,
          quotaScopeId: b.quotaScopeId ?? null,
          routeId: b.routeId ?? null,
          routeRevision: b.routeRevision ?? null,
          runnerType: ext.runnerType,
          safetyProfile: b.safetyProfile ?? null,
          upstreamProviderId: ext.upstreamProviderId,
          votingPolicy: b.votingPolicy ?? null,
        };
        if (Object.keys(ext.conflicts).length > 0) {
          entry.conflicts = ext.conflicts;
        }
        sortedBindings[k] = entry;
      }
    }
    const seats = Array.isArray(config.council?.seats)
      ? config.council.seats.map((s) => ({
          bindingRef: String(s?.bindingRef || ''),
          canonicalOriginKey: s?.canonicalOriginKey ?? null,
          id: String(s?.id || ''),
          role: String(s?.role || ''),
          routeId: s?.routeId ?? null,
          routeRevision: s?.routeRevision ?? null,
          votingPolicy: s?.votingPolicy ?? null,
        }))
      : [];

    const canonicalRoutes = Array.isArray(config.routes)
      ? config.routes.map((r) => ({
          credentialRef: r.credentialRef ?? null,
          endpoint: r.endpoint ?? null,
          id: String(r.id || ''),
          modelFamily: r.modelFamily ?? null,
          models: r.models && typeof r.models === 'object'
            ? Object.keys(r.models).sort().reduce((acc, k) => {
                const m = r.models[k] || {};
                acc[k] = {
                  modelFamily: m.modelFamily ?? null,
                  originVendor: m.originVendor ?? null,
                  upstreamModel: m.upstreamModel ?? null,
                };
                return acc;
              }, {})
            : {},
          name: r.name ?? null,
          originAssurance: r.originAssurance ?? null,
          originVendor: r.originVendor ?? null,
          version: String(r.version || '1'),
        })).sort((a, b) => a.id.localeCompare(b.id))
      : undefined;

    return {
      protocol: 2,
      baselineId: config.baselineId ?? null,
      bindings: sortedBindings,
      council: { seats },
      engine: config.engine
        ? {
            discussionCommit: String(config.engine.discussionCommit || ''),
            pluginCommit: String(config.engine.pluginCommit || ''),
          }
        : null,
      finalReview: { bindingRef: String(config.finalReview?.bindingRef || '') },
      host: { bindingRef: String(config.host?.bindingRef || '') },
      policies: config.policies
        ? {
            diversityRevision: String(config.policies.diversityRevision || ''),
            pipelineRevision: String(config.policies.pipelineRevision || ''),
            reviewEvidenceVersion: config.policies.reviewEvidenceVersion ?? null,
            safetyRevision: String(config.policies.safetyRevision || ''),
          }
        : null,
      registryRevision: config.registryRevision ?? null,
      ...(canonicalRoutes !== undefined ? { routes: canonicalRoutes } : {}),
    };
  } else {
    const rows = Array.isArray(config.rows)
      ? config.rows.map((r) => ({
          effort: normEffort(r.effort),
          id: String(r.id || '').trim(),
          model: String(r.model || '').trim(),
          provider: String(r.provider || '').trim(),
        })).sort((a, b) => a.id.localeCompare(b.id))
      : [];
    return {
      protocol: 1,
      rows,
    };
  }
}

export function computeConfigDigest(config) {
  const canonical = canonicalizeConfig(config);
  if (!canonical) return null;
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function defaults(protocol = 1) {
  return protocol === 2 ? defaultsV2() : defaultsV1();
}

const identifier = (v) => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$/.test(v)
  && !['auto', 'default', 'sonnet', 'opus', 'haiku'].includes(v.toLowerCase());
const text = (v, size = 160) => typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, '').slice(0, size) : '';

export function attachRowsProjection(config) {
  if (!config || config.protocol !== 2) return config;
  const seats = config.council?.seats || [];
  config.rows = MODEL_ROWS.map((mr) => {
    let bRef;
    if (mr.id === 'final-review') bRef = config.finalReview?.bindingRef;
    else bRef = seats.find((s) => s.id === mr.id)?.bindingRef;
    const b = config.bindings?.[bRef] || {};
    return {
      id: mr.id,
      provider: b.runnerType || mr.provider,
      model: b.modelId || mr.model,
      effort: b.effort === null ? null : (b.effort ?? mr.effort),
    };
  });
  return config;
}

export function checkQuorumDiversity(config) {
  let skepticBinding, advisorBinding, verifierBinding;
  if (config.protocol === 2) {
    const seats = config.council?.seats || [];
    const skepticSeat = seats.find((s) => s.id === 'skeptic');
    const advisorSeat = seats.find((s) => s.id === 'advisor');
    const verifierSeat = seats.find((s) => s.id === 'verifier');
    skepticBinding = config.bindings?.[skepticSeat?.bindingRef];
    advisorBinding = config.bindings?.[advisorSeat?.bindingRef];
    verifierBinding = config.bindings?.[verifierSeat?.bindingRef];
  } else if (config.protocol === 1 && Array.isArray(config.rows)) {
    const skepticRow = config.rows.find((r) => r.id === 'skeptic');
    const advisorRow = config.rows.find((r) => r.id === 'advisor');
    const verifierRow = config.rows.find((r) => r.id === 'verifier');
    if (skepticRow) {
      const orig = inferOrigin(skepticRow.provider, skepticRow.model);
      skepticBinding = { originVendor: orig.vendor, modelFamily: orig.family, originAssurance: 'approved-route' };
    }
    if (advisorRow) {
      const orig = inferOrigin(advisorRow.provider, advisorRow.model);
      advisorBinding = { originVendor: orig.vendor, modelFamily: orig.family, originAssurance: 'approved-route' };
    }
    if (verifierRow) {
      const orig = inferOrigin(verifierRow.provider, verifierRow.model);
      verifierBinding = { originVendor: orig.vendor, modelFamily: orig.family, originAssurance: 'approved-route' };
    }
  }

  if (!skepticBinding || !advisorBinding || !verifierBinding) {
    throw new UserError('缺少投票席位配置（质疑席、顾问席、核验席）');
  }

  // 统一按执行器、模型和权威路由推断，展示路径也不采用自报厂商制造异构。
  const list = [skepticBinding, advisorBinding, verifierBinding].map((b) => {
    if (b.originAssurance !== 'approved-route') {
      throw new UserError('投票席位包含未经审核的未知来源（originAssurance: unknown），禁止准入');
    }
    if (config.protocol !== 2) return b;
    const ext = extractBindingFields(b, { strict: true, label: '投票席位' });
    const inferred = inferOrigin(ext.runnerType, ext.modelId, ext.upstreamProviderId, b.routeId);
    if (inferred.assurance !== 'approved-route') {
      throw new UserError('投票席位包含未经审核的未知来源（originAssurance: unknown），禁止准入');
    }
    return { originVendor: inferred.vendor, modelFamily: inferred.family };
  });
  [skepticBinding, advisorBinding, verifierBinding] = list;

  const uniqueVendors = new Set(list.map((b) => b.originVendor));
  const uniqueFamilies = new Set(list.map((b) => b.modelFamily));

  if (uniqueVendors.size < 2 || uniqueFamilies.size < 2) {
    throw new UserError('投票席位必须至少包含 2 家独立厂商与 2 个独立模型家族');
  }

  if (skepticBinding.originVendor === verifierBinding.originVendor || skepticBinding.modelFamily === verifierBinding.modelFamily) {
    throw new UserError('质疑席与核验席的厂商及模型家族必须互斥，确保批判与复核具有独立性');
  }

  return {
    ok: true,
    vendors: Array.from(uniqueVendors),
    families: Array.from(uniqueFamilies),
  };
}

export function checkModelConfigV2(config, { saving = false } = {}) {
  if (!config || config.protocol !== 2) throw new UserError('模型配置协议必须为 protocol 2');
  const cid = config.configId || config.id;
  if (typeof cid !== 'string' || cid.length > 80) throw new UserError('配置 ID 无效');
  if (!config.bindings || typeof config.bindings !== 'object') throw new UserError('缺少有效的 bindings 映射');
  if (!config.host?.bindingRef || !config.bindings[config.host.bindingRef]) throw new UserError('阶段宿主未指定有效 binding');
  if (!config.finalReview?.bindingRef || !config.bindings[config.finalReview.bindingRef]) throw new UserError('独立终审未指定有效 binding');

  const seats = config.council?.seats;
  if (!Array.isArray(seats) || seats.length !== 5) throw new UserError('议题席位必须恰好为 5 席');

  for (const [bKey, bObj] of Object.entries(config.bindings)) {
    const ext = extractBindingFields(bObj, { strict: true, label: bKey });
    bObj.runnerType = ext.runnerType;
    // 新保存的 Go 与 GLM Coding Plan 配置用目录中的完整 ID，供校验、冻结和派发共用。
    bObj.modelId = saving && ext.runnerType === 'opencode'
      && ['opencode-go', 'zhipuai-coding-plan'].includes(ext.upstreamProviderId)
      ? ext.effectiveDispatchModel
      : ext.modelId;
    bObj.effort = ext.effort;
    bObj.upstreamProviderId = ext.upstreamProviderId;
    delete bObj.runner;
    delete bObj.provider;
    delete bObj.model;
    delete bObj.upstream;
  }

  ROLES_V2.forEach((role) => {
    let bindingRef;
    if (role.id === 'host') bindingRef = config.host?.bindingRef;
    else if (role.id === 'final-review') bindingRef = config.finalReview?.bindingRef;
    else bindingRef = seats.find((s) => s.id === role.id)?.bindingRef;

    const b = config.bindings[bindingRef];
    if (!b) throw new UserError(`席位 ${role.label} 缺少绑定的模型配置`);
    const ext = extractBindingFields(b, { strict: true, label: role.label });
    if (!RUNNER_TYPES.includes(ext.runnerType)) throw new UserError(`席位 ${role.label} 的执行器类型无效：${ext.runnerType}`);
    if (!identifier(ext.modelId)) throw new UserError(`席位 ${role.label} 的模型 ID 无效：${ext.modelId}`);
    if (ext.effort !== null && !MODEL_EFFORTS.includes(ext.effort)) throw new UserError(`席位 ${role.label} 的思考强度无效：${ext.effort}`);
  });

  const hostBinding = config.bindings[config.host?.bindingRef];
  if (hostBinding && hostBinding.runnerType !== 'claude') {
    throw new UserError('当前版本主主持（宿主）仅支持 Claude 执行器');
  }
  const reviewBinding = config.bindings[config.finalReview?.bindingRef];
  if (reviewBinding) {
    if (reviewBinding.runnerType !== 'codex') {
      throw new UserError('当前版本独立终审仅支持 Codex 执行器');
    }
    const reviewOrigin = inferOrigin(reviewBinding.runnerType, reviewBinding.modelId, reviewBinding.upstreamProviderId);
    if (reviewOrigin.vendor !== 'openai' || reviewOrigin.family !== 'gpt' || reviewOrigin.assurance !== 'approved-route') {
      throw new UserError('独立终审仅支持来源为 openai:gpt 且经过审核的 OpenAI 机型，禁止未知来源准入');
    }
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(reviewBinding.modelId)) {
      throw new UserError(`独立终审的 Codex 模型 ID 格式无效（不支持斜杠或大写）：${reviewBinding.modelId}`);
    }
    if (!reviewBinding.effort || !MODEL_EFFORTS.includes(reviewBinding.effort)) {
      throw new UserError('独立终审必须配置有效的思考强度（low, medium, high, xhigh, max），不支持 null');
    }
  }

  const authoritativeRoutes = validateCompatibleRoutes(loadRegisteredRoutes());
  let configRoutes = [];
  if (config.routes) {
    configRoutes = validateCompatibleRoutes(config.routes, config);
    for (const r of configRoutes) {
      const auth = authoritativeRoutes.find((ar) => ar.id === r.id);
      if (!auth) {
        throw new UserError(`未登记的 Claude 路由：${r.id}（不在权威路由注册表中）`);
      }
      if (r.id === ZHIPU_ROUTE && (auth.endpointDrifted || r.endpointDrifted)
          && !Object.values(config.bindings).some(b => b.runnerType === 'claude' && b.routeId === r.id)) continue;
      if (
        String(r.version || '1') !== String(auth.version || '1') ||
        r.endpoint !== auth.endpoint ||
        r.credentialRef !== auth.credentialRef ||
        r.originVendor !== auth.originVendor ||
        r.modelFamily !== auth.modelFamily ||
        r.originAssurance !== auth.originAssurance ||
        canonicalizeRouteModels(r.models) !== canonicalizeRouteModels(auth.models)
      ) {
        throw new UserError(`兼容路由 ${r.id} 与权威路由注册表不一致（版本、端点、凭据引用或模型映射已变更）`);
      }
    }
  }
  const registeredRoutes = [...authoritativeRoutes];
  const claudeBindings = [];

  for (const [bKey, bObj] of Object.entries(config.bindings)) {
    if (bObj.runnerType === 'claude') {
      claudeBindings.push({ key: bKey, binding: bObj });
    }
  }

  if (claudeBindings.length > 0) {
    const routeIds = claudeBindings.map((c) => c.binding.routeId || 'native');
    const normalizedIds = routeIds.map((id) => (id === 'route-anthropic-native' ? 'native' : id));
    const uniqueIds = Array.from(new Set(normalizedIds));
    if (uniqueIds.length > 1) {
      throw new UserError('同一配置中的所有 Claude 执行器席位必须使用相同的已登记路由');
    }
    const targetRouteId = uniqueIds[0];
    const effectiveRoute = registeredRoutes.find((r) => r.id === targetRouteId || (targetRouteId === 'native' && r.id === 'route-anthropic-native'));
    if (!effectiveRoute) {
      throw new UserError(`未登记的 Claude 路由：${targetRouteId}`);
    }

    assertZhipuRoute(effectiveRoute);
    for (const { key, binding } of claudeBindings) {
      // 版本由服务端按权威登记解析，不信任表单隐藏字段或旧绑定；登记变化时以当前权威版本冻结。
      binding.routeId = effectiveRoute.id;
      binding.routeRevision = String(effectiveRoute.version || '1');

      const mapped = effectiveRoute.models?.[binding.modelId] || effectiveRoute.models?.['*'];
      let expVendor;
      let expFamily;
      let expAssurance;
      if (mapped) {
        expVendor = mapped.originVendor || effectiveRoute.originVendor || 'unknown';
        expFamily = mapped.modelFamily || effectiveRoute.modelFamily || 'unknown';
        expAssurance = effectiveRoute.originAssurance || 'approved-route';
      } else if ((effectiveRoute.id === 'native' || effectiveRoute.id === 'route-anthropic-native') && (binding.modelId.startsWith('claude') || binding.modelId.startsWith('anthropic'))) {
        expVendor = 'anthropic';
        expFamily = 'claude';
        expAssurance = 'approved-route';
      } else {
        throw new UserError(`所选路由 ${effectiveRoute.id} 未包含模型 ${binding.modelId} 的显式映射或通配符映射`);
      }
      if (
        (binding.originVendor && !['unknown', 'anthropic', expVendor].includes(binding.originVendor)) ||
        (binding.modelFamily && !['unknown', 'claude', expFamily].includes(binding.modelFamily)) ||
        ((effectiveRoute.id === 'native' || effectiveRoute.id === 'route-anthropic-native') &&
          ((binding.originVendor && binding.originVendor !== 'unknown' && binding.originVendor !== expVendor) ||
           (binding.modelFamily && binding.modelFamily !== 'unknown' && binding.modelFamily !== expFamily)))
      ) {
        throw new UserError(`席位绑定 ${key} 声明的来源 (${binding.originVendor}:${binding.modelFamily}) 与路由权威定义 (${expVendor}:${expFamily}) 不一致`);
      }
      binding.originVendor = expVendor;
      binding.modelFamily = expFamily;
      binding.originAssurance = expAssurance;
      binding.canonicalOriginKey = `${binding.originVendor}:${binding.modelFamily}`;
    }
  }

  for (const [bKey, bObj] of Object.entries(config.bindings)) {
    if (bObj.runnerType !== 'claude') {
      const orig = inferOrigin(bObj.runnerType, bObj.modelId, bObj.upstreamProviderId);
      if (
        (bObj.originVendor && bObj.originVendor !== 'unknown' && bObj.originVendor !== orig.vendor) ||
        (bObj.modelFamily && bObj.modelFamily !== 'unknown' && bObj.modelFamily !== orig.family)
      ) {
        throw new UserError(`席位绑定 ${bKey} 声明的来源 (${bObj.originVendor}:${bObj.modelFamily}) 与模型推断结果 (${orig.vendor}:${orig.family}) 不一致`);
      }
      bObj.originVendor = orig.vendor;
      bObj.modelFamily = orig.family;
      bObj.originAssurance = orig.assurance || 'unknown';
      bObj.canonicalOriginKey = `${bObj.originVendor}:${bObj.modelFamily}`;
      bObj.routeId = null;
      bObj.routeRevision = null;
    }
  }

  for (const s of seats) {
    const b = config.bindings[s.bindingRef];
    if (!b) continue;
    s.canonicalOriginKey = b.canonicalOriginKey;
    s.routeId = b.routeId;
    s.routeRevision = b.routeRevision;

    let policy = 'non_voting';
    if (s.role === 'skeptic') policy = 'strong';
    else if (s.role === 'advisor') policy = 'ordinary_optional';
    else if (s.role === 'chair') policy = 'non_voting';
    else if (s.role === 'verifier') {
      if (b.originVendor === 'anthropic' && b.modelFamily === 'claude') {
        policy = 'strong';
      } else {
        policy = 'ordinary_required';
      }
    }
    s.votingPolicy = policy;
    b.votingPolicy = policy;
  }

  checkQuorumDiversity(config);
  ROLES_V2.forEach((role) => {
    let bindingRef;
    if (role.id === 'host') bindingRef = config.host?.bindingRef;
    else if (role.id === 'final-review') bindingRef = config.finalReview?.bindingRef;
    else bindingRef = seats.find((s) => s.id === role.id)?.bindingRef;
    const b = config.bindings[bindingRef];
    if (!b) return;
    // 所有实际参与调用的角色（含非投票主持、宿主与终审）都必须来源经过审核；
    // 不能只拦截投票席位与 OpenCode 席位，否则非投票主持可经 Codex/agy 换成未知端点。
    const origin = inferOrigin(b.runnerType, b.modelId, b.upstreamProviderId, b.routeId);
    if (origin.assurance !== 'approved-route' || b.originAssurance !== 'approved-route') {
      throw new UserError(`席位 ${role.label} 包含未经审核的未知来源（originAssurance: unknown），禁止准入`);
    }
  });
  attachRowsProjection(config);
  return config;
}

export function checkModelConfigV1(config, { saving = false } = {}) {
  if (!config || config.protocol !== 1 || typeof config.id !== 'string' || config.id.length > 80
      || !Array.isArray(config.rows) || config.rows.length !== MODEL_ROWS.length) throw new UserError('模型配置结构无效');
  config.rows.forEach((row, i) => {
    const expected = MODEL_ROWS[i];
    if (!row || row.id !== expected.id || row.provider !== expected.provider || !identifier(row.model)
        || !MODEL_EFFORTS.includes(row.effort)) throw new UserError('模型、强度或固定席位无效');
    if (saving && expected.readonly && (row.model !== expected.model || row.effort !== expected.effort)) throw new UserError('主主持配置只读');
  });
  // v1 为兼容通道，但来源准入与 v2 一致：任何实际参与调用的席位都不能使用未经审核的未知来源。
  const finalRow = config.rows.find((r) => r.id === 'final-review');
  if (finalRow) {
    const origin = inferOrigin(finalRow.provider, finalRow.model);
    if (origin.vendor !== 'openai' || origin.family !== 'gpt' || origin.assurance !== 'approved-route') {
      throw new UserError('独立终审仅支持来源为 openai:gpt 且经过审核的 OpenAI 机型，禁止未知来源准入');
    }
  }
  for (const row of config.rows) {
    if (row.id === 'final-review') continue;
    const origin = inferOrigin(row.provider, row.model);
    if (origin.assurance !== 'approved-route') {
      throw new UserError(`席位 ${row.id} 包含未经审核的未知来源（originAssurance: unknown），禁止准入`);
    }
  }
  return config;
}

export function checkModelConfig(config, opts = {}) {
  if (!config) throw new UserError('模型配置无效');
  if (config.protocol === 2) return checkModelConfigV2(config, opts);
  if (config.protocol === 1) return checkModelConfigV1(config, opts);
  throw new UserError(`不支持的模型配置协议版本：${config.protocol}`);
}

export function cleanModelInventory(raw) {
  const providers = {};
  for (const name of ['claude', 'codex', 'agy', 'opencode']) {
    const p = raw?.providers?.[name];
    if (!p || typeof p !== 'object') continue;
    providers[name] = {
      account: text(p.account),
      plan: text(p.plan, 80),
      auth: text(p.auth, 60),
      project: text(p.project, 100),
      location: text(p.location, 40),
      status: ['ok', 'unknown', 'unauthenticated', 'error'].includes(p.status) ? p.status : 'unknown',
      catalogScope: ['account', 'client', 'unknown'].includes(p.catalogScope) ? p.catalogScope : 'unknown',
      defaultModel: identifier(p.defaultModel) ? p.defaultModel : '',
      defaultEffort: MODEL_EFFORTS.includes(p.defaultEffort) ? p.defaultEffort : null,
      models: Array.isArray(p.models) ? p.models.slice(0, 300).filter((m) => identifier(m?.id)).map((m) => ({
        id: m.id,
        name: text(m.name, 100),
        efforts: Array.isArray(m.efforts) ? MODEL_EFFORTS.filter((e) => m.efforts.includes(e)) : [],
      })) : [],
    };
  }
  return { at: stamp(), providers };
}

function retainModelInventory(previous, current) {
  const providers = {};
  for (const id of ['claude', 'codex', 'agy', 'opencode']) {
    const next = current.providers[id];
    const old = previous?.providers?.[id];
    if (next && ['ok', 'unauthenticated'].includes(next.status)) {
      providers[id] = { ...next, at: current.at, checkedAt: current.at, stale: false };
    } else if (next || old) {
      const at = old && Object.hasOwn(old, 'at') ? old.at
        : old && ['ok', 'unauthenticated'].includes(old.status) ? previous.at : null;
      providers[id] = { ...(old || next), at, checkedAt: current.at, stale: true };
    }
  }
  return { at: current.at, providers };
}

const AUTH_CONTEXT_PROVIDERS = ['claude', 'codex', 'agy', 'opencode'];

// 只比较当前配置实际使用的提供方：新增未使用的订阅/账号不应暂停既有配置。
const usedRunnerTypes = (config) => {
  const used = new Set();
  if (config?.protocol === 2) {
    const refs = [config.host?.bindingRef, config.finalReview?.bindingRef,
      ...(Array.isArray(config.council?.seats) ? config.council.seats.map((s) => s?.bindingRef) : [])];
    for (const ref of refs) {
      if (!ref) continue;
      const binding = config.bindings?.[ref];
      if (binding && typeof binding === 'object') used.add(binding.runnerType || 'claude');
    }
  } else if (Array.isArray(config?.rows)) {
    for (const row of config.rows) if (typeof row?.provider === 'string') used.add(row.provider);
  }
  const valid = AUTH_CONTEXT_PROVIDERS.filter((id) => used.has(id));
  return valid.length ? valid : null;
};

const authContextV2 = (inventory, config) => JSON.stringify((usedRunnerTypes(config) || AUTH_CONTEXT_PROVIDERS).map((id) => {
  const p = inventory?.providers?.[id] || {};
  return [id, ...['account', 'auth', 'plan', 'project', 'location'].map((key) => p[key] || '')];
}));

const authContextV1 = (inventory, config) => JSON.stringify((usedRunnerTypes(config) || ['claude', 'codex', 'agy']).map((id) => {
  const p = inventory?.providers?.[id] || {};
  return [id, ...['account', 'auth', 'plan', 'project', 'location'].map((key) => p[key] || '')];
}));

const compareAuthContext = (before, after) => {
  // 三态比较：changed / same / unknown。空值不能证明账号已恢复，按 unknown 保留已有拦截。
  try {
    const previous = new Map(JSON.parse(before).map((fields) => [fields[0], fields]));
    let unknown = false;
    for (const fields of JSON.parse(after)) {
      const old = previous.get(fields[0]);
      if (!Array.isArray(old)) return 'unknown';
      for (let i = 1; i < fields.length; i += 1) {
        const current = fields[i];
        const prior = old[i];
        if (current && prior) {
          if (current !== prior) return 'changed';
        } else if (current || prior) {
          unknown = true;
        }
      }
    }
    return unknown ? 'unknown' : 'same';
  } catch {
    return 'unknown';
  }
};

// 读取时按当前配置实际使用的提供方重算，避免历史遗留的误置位继续阻断领取。
const needsRevalidationNow = (state) => {
  if (!state.needsRevalidation) return false;
  if (!state.activeContext || !state.inventory) return true;
  const ctxFn = state.active?.protocol === 2 ? authContextV2 : authContextV1;
  return compareAuthContext(state.activeContext, ctxFn(state.inventory, state.active)) !== 'same';
};

export function createDiscussionModels(db, { audit }) {
  const normalizeLoadedState = (state) => {
    let needsIsolationWrite = false;
    try {
      checkModelConfig(state.active);
      attachRowsProjection(state.active);
      if (state.active.configDigest || state.active.protocol === 2) {
        state.active.configDigest = computeConfigDigest(state.active);
      }
    } catch (activeErr) {
      // 升级前已激活但不符合新版准入约束的旧配置：
      // 自动将其隔离备份并降级标记为 failed 候选，同时将 active 恢复为当前协议的安全基线配置，
      // 保留新版准入约束，且不阻断普通议题领取、后台 info 读取与管理员重置操作
      const incompatibleActive = state.active;
      const isV2 = incompatibleActive?.protocol === 2 || state.pending?.config?.protocol === 2;
      if (incompatibleActive && typeof incompatibleActive === 'object') {
        attachRowsProjection(incompatibleActive);
      }
      state.isolatedActive = incompatibleActive;
      const safeBaseline = isV2 ? defaultsV2() : defaultsV1();
      attachRowsProjection(safeBaseline);
      if (isV2) {
        safeBaseline.configDigest = computeConfigDigest(safeBaseline);
      }
      state.active = safeBaseline;
      state.activeContext = null;
      state.needsRevalidation = false;
      if (!state.pending || state.pending.status === 'passed') {
        state.pending = {
          config: incompatibleActive,
          status: 'failed',
          results: [{ id: 'primary-chair', status: 'failed', method: 'qualification', reason: 'unavailable' }],
          lease: null,
          attempts: state.pending?.attempts || 1,
          generation: state.pending?.generation || 1,
          checkedAt: stamp(),
          incompatibleReason: activeErr?.message || 'incompatible-active-config',
        };
      }
      needsIsolationWrite = true;
    }

    if (state.pending) {
      try {
        const prevCachedDigest = state.pending.config?.configDigest || null;
        checkModelConfig(state.pending.config);
        attachRowsProjection(state.pending.config);
        const realDigest = computeConfigDigest(state.pending.config);
        if (prevCachedDigest && prevCachedDigest !== realDigest) {
          if (state.pending.lease && !state.pending.lease.configDigest) {
            state.pending.lease.configDigest = prevCachedDigest;
          }
        }
        state.pending.config.configDigest = realDigest;
      } catch (err) {
        // 升级前保存但不符合新版准入规则的待校验候选：单独标记为失败并隔离，绝不阻断有效配置读取、普通任务领取或配置重置
        if (state.pending.status !== 'failed' || state.pending.lease !== null) {
          needsIsolationWrite = true;
        }
        state.pending.status = 'failed';
        state.pending.lease = null;
        state.pending.checkedAt = state.pending.checkedAt || stamp();
        state.pending.incompatibleReason = err?.message || 'incompatible-candidate';
        if (!Array.isArray(state.pending.results) || state.pending.results.length === 0 || state.pending.results.every((r) => r.status === 'passed')) {
          state.pending.results = [{ id: 'primary-chair', status: 'failed', method: 'qualification', reason: 'unavailable' }];
        }
        if (state.pending.config && typeof state.pending.config === 'object') {
          attachRowsProjection(state.pending.config);
        }
      }
    }

    if (needsIsolationWrite) {
      try { write(state); } catch { /* ignore */ }
    }
    return state;
  };

  const read = () => {
    const rawV2 = db.getMeta(KEY_V2);
    if (rawV2) {
      return normalizeLoadedState(JSON.parse(rawV2));
    }

    const rawV1 = db.getMeta(KEY_V1);
    if (rawV1) {
      return normalizeLoadedState(JSON.parse(rawV1));
    }

    return {
      changeId: 'default',
      active: defaultsV1(),
      pending: null,
      inventory: null,
      refresh: null,
    };
  };

  const write = (state) => {
    const isV2 = state.active?.protocol === 2 || state.pending?.config?.protocol === 2;
    db.setMeta(isV2 ? KEY_V2 : KEY_V1, JSON.stringify(state));
  };

  const capable = () => {
    let worker;
    try { worker = JSON.parse(db.getMeta('worker_status') || '{}'); } catch { return false; }
    const proto = worker.modelConfig?.protocol;
    return (proto === 1 || proto === 2) && Date.now() - Date.parse(worker.at) < MAX_AGE;
  };

  const info = () => {
    let worker = {};
    try { worker = JSON.parse(db.getMeta('worker_status') || '{}') || {}; } catch { /* 无心跳 */ }
    const host = worker.modelConfig || null;
    const workerState = typeof worker.state === 'string' ? worker.state : '';
    const workerTopic = typeof worker.activity?.topic === 'string' ? worker.activity.topic : '';
    const workerStage = typeof worker.activity?.stage === 'string' ? worker.activity.stage : '';
    const state = read();
    let primaryDefaultChanged = false;
    // Protocol v2 的主持（host）与主主持席位可独立配置；部署默认只作为新配置初始值，
    // 不能把“与默认不同”误报为“默认已变化”。只读主主持约束仅适用于 v1。
    if (state.active?.protocol !== 2) {
      const primary = state.active?.rows?.[0];
      const deployed = MODEL_ROWS[0];
      primaryDefaultChanged = primary && (primary.model !== deployed.model || primary.effort !== deployed.effort);
    }
    const maintenanceMode = getMaintenanceGate().mode;
    return { ...state, needsRevalidation: needsRevalidationNow(state), capable: capable(), host, workerState, workerTopic, workerStage,
      primaryDefaultChanged, maintenanceMode,
      registeredRoutes: validateCompatibleRoutes(loadRegisteredRoutes()).map((r) => ({ id: r.id, name: r.name || r.id, version: r.version, models: r.models, ...(r.endpointDrifted ? { endpointDrifted: true } : {}) })) };
  };

  function save(input, actor, { reset = false } = {}) {
    return db.tx(() => {
      if (!capable()) throw new UserError('执行器尚未上线或不支持模型设置，请先部署新版执行器', 409);
      const state = read();
      if (input.revision && input.revision !== state.changeId) {
        throw new UserError('配置已变化，请刷新后再保存', 409);
      }

      let worker;
      try { worker = JSON.parse(db.getMeta('worker_status') || '{}'); } catch { worker = {}; }
      const workerProto = worker.modelConfig?.protocol || 1;

      // 判断是生成 v2 还是 v1
      const isExplicitV2 = workerProto === 2
        || input.protocol === 2
        || state.active?.protocol === 2
        || Object.keys(input).some((k) => k.endsWith('_runner') || k.endsWith('_upstream') || k.startsWith('host_'));

      let config;
      if (isExplicitV2) {
        if (reset) {
          config = defaultsV2();
          config.id = randomUUID();
          config.configId = config.id;
          config.createdAt = stamp();
        } else {
          config = defaultsV2();
          config.id = randomUUID();
          config.configId = config.id;
          config.createdAt = stamp();
          ROLES_V2.forEach((r) => {
            let bRef;
            if (r.id === 'host') bRef = config.host.bindingRef;
            else if (r.id === 'final-review') bRef = config.finalReview.bindingRef;
            else bRef = config.council.seats.find((s) => s.id === r.id).bindingRef;

            const runner = String(input[`${r.id}_runner`] || input[`${r.id}_provider`] || r.defaultRunner).trim();
            const model = String(input[`${r.id}_model`] || r.defaultModel).trim();
            let effortVal = input[`${r.id}_effort`];
            if (effortVal === '' || effortVal === 'null' || effortVal === null) effortVal = null;
            else if (effortVal === undefined) effortVal = r.defaultEffort;
            const upstream = input[`${r.id}_upstream`] ? String(input[`${r.id}_upstream`]).trim() : null;
            const routeId = runner === 'claude' ? (input[`${r.id}_routeId`] || input.routeId || 'native') : null;
            const routeRevision = runner === 'claude' ? (input[`${r.id}_routeRevision`] || input.routeRevision || '1') : null;
            const orig = inferOrigin(runner, model, upstream, routeId);

            config.bindings[bRef] = {
              runnerType: runner,
              connectionId: `conn-${runner}`,
              connectionRevision: '1',
              credentialRef: `cred-${runner}`,
              modelId: model,
              effort: effortVal,
              upstreamProviderId: upstream,
              originVendor: orig.vendor,
              modelFamily: orig.family,
              originAssurance: orig.assurance || 'unknown',
              capabilityProfile: 'v2',
              safetyProfile: 'v2',
              quotaScopeId: `quota-${runner}`,
              routeId,
              routeRevision,
            };
          });
        }
        checkModelConfigV2(config, { saving: true });
      } else {
        // 兼容 v1
        const allowed = new Set(['_csrf', 'revision', ...MODEL_ROWS.filter((r) => !r.readonly).flatMap((r) => [`${r.id}_model`, `${r.id}_effort`])]);
        if (Object.keys(input).some((k) => !allowed.has(k))) throw new UserError('不能修改提供方或只读配置');
        config = defaultsV1();
        config.id = randomUUID();
        config.createdAt = stamp();
        config.rows = config.rows.map((row, i) => MODEL_ROWS[i].readonly || reset ? row : ({
          ...row,
          model: String(input[`${row.id}_model`] || '').trim(),
          effort: input[`${row.id}_effort`],
        }));
        checkModelConfigV1(config, { saving: true });
      }

      config.configDigest = computeConfigDigest(config);
      state.changeId = config.id;
      state.pending = {
        config,
        status: 'pending',
        results: [],
        lease: null,
        attempts: 0,
        generation: 0,
      };
      write(state);
      audit(actor, 'settings.discussion-models', config.id, { reset, configId: config.id, protocol: config.protocol });
      return config;
    });
  }

  function refresh(actor) {
    return db.tx(() => {
      const state = read();
      state.refresh = { id: randomUUID(), lease: null };
      write(state);
      audit(actor, 'settings.discussion-models.refresh', '', {});
    });
  }

  function getMaintenanceGate() {
    return readDiscussionMaintenanceGate(db);
  }

  function claim({ protocol }) {
    if (protocol !== 1 && protocol !== 2) throw new UserError('执行器协议不兼容', 409);
    return db.tx(() => {
      const gate = getMaintenanceGate();
      if (gate.mode === 'maintenance') return null;

      const state = read();
      const candidate = state.pending?.status === 'pending' || state.pending?.status === 'validating' ? state.pending : null;
      const target = candidate || state.refresh;
      if (!target) return null;

      const candDigest = candidate ? computeConfigDigest(candidate.config) : null;
      if (candidate && candidate.config) {
        candidate.config.configDigest = candDigest;
      }

      if (gate.mode === 'validation') {
        // 封闭验收模式：必须严格限制模型候选
        // 1. refresh 不允许在封闭验收中执行（只允许显式登记的候选）
        if (!candidate || !candDigest) return null;
        // 2. 按当前规范重算 candidate 的 configDigest，检查其是否在 gate.allowlist 中且未过期（严禁使用旧缓存摘要放行）
        const nowMs = Date.now();
        const allowed = gate.allowlist?.some((item) => {
          if (!item?.configDigest || !/^[0-9a-f]{64}$/i.test(item.configDigest)) return false;
          if (item.configDigest.toLowerCase() !== candDigest.toLowerCase()) return false;
          const exp = Date.parse(item.expiresAt);
          if (!Number.isFinite(exp) || exp <= nowMs) return false;
          return true;
        });
        if (!allowed) {
          return null;
        }
      }

      const nowMs = Date.now();
      if (target.lease && Date.parse(target.lease.until) > nowMs) {
        // 若升级前遗留租约未绑定当前摘要或摘要不一致，视为旧租约失效并允许按新规则重新领取
        const leaseDigestMatches = !candidate || (target.lease.configDigest && target.lease.configDigest === candDigest);
        if (leaseDigestMatches) {
          return null;
        }
      }

      if (candidate && candidate.attempts >= VALIDATION_MAX_ATTEMPTS) {
        candidate.status = 'failed';
        candidate.results = [{ id: 'worker', status: 'unknown', reason: 'validation-attempts-exhausted' }];
        write(state);
        return null;
      }

      const nextGen = (target.generation || 0) + 1;
      target.lease = {
        token: randomUUID(),
        until: new Date(nowMs + VALIDATION_LEASE_SECONDS * 1000).toISOString(),
        generation: nextGen,
        maintenanceGeneration: gate.maintenanceGeneration,
        isValidation: gate.mode === 'validation',
        ...(candidate ? { configDigest: candDigest } : {}),
      };
      target.generation = nextGen;
      if (candidate) {
        candidate.status = 'validating';
        candidate.attempts = (candidate.attempts || 0) + 1;
      }
      write(state);

      return {
        id: candidate ? (candidate.config.configId || candidate.config.id) : target.id,
        token: target.lease.token,
        generation: target.lease.generation,
        config: candidate ? candidate.config : null,
      };
    });
  }

  function finish(body) {
    return db.tx(() => {
      const gate = getMaintenanceGate();
      if (gate.mode === 'maintenance') {
        throw new UserError('系统维护中，禁止提交模型配置校验结果', 503);
      }

      const state = read();
      const candId = state.pending?.config?.configId || state.pending?.config?.id;
      const candidate = candId === body.id ? state.pending : null;
      const target = candidate || (state.refresh?.id === body.id ? state.refresh : null);

      if (!target?.lease || target.lease.token !== body.token || Date.parse(target.lease.until) <= Date.now()) {
        throw new UserError('校验任务已失效', 409);
      }
      if (body.generation !== undefined && target.lease.generation !== undefined && body.generation !== target.lease.generation) {
        throw new UserError('校验任务代际已更新', 409);
      }
      if (target.lease.maintenanceGeneration !== undefined && target.lease.maintenanceGeneration !== gate.maintenanceGeneration) {
        throw new UserError('校验任务所属维护代际已过期', 409);
      }

      const candDigest = candidate ? computeConfigDigest(candidate.config) : null;
      if (candidate && candidate.config) {
        candidate.config.configDigest = candDigest;
      }

      if (gate.mode === 'validation') {
        if (!candidate || !candDigest) {
          throw new UserError('系统处于封闭验收状态，非登记验收的模型候选禁止提交校验结果并激活', 503);
        }
        const nowMs = Date.now();
        const allowed = gate.allowlist?.some((item) => {
          if (!item?.configDigest || !/^[0-9a-f]{64}$/i.test(item.configDigest)) return false;
          if (item.configDigest.toLowerCase() !== candDigest.toLowerCase()) return false;
          const exp = Date.parse(item.expiresAt);
          if (!Number.isFinite(exp) || exp <= nowMs) return false;
          return true;
        });
        if (!allowed) {
          throw new UserError('系统处于封闭验收状态，非登记验收的模型候选禁止提交校验结果并激活', 503);
        }
      }

      if (candidate && target.lease.configDigest !== candDigest) {
        throw new UserError('校验任务配置摘要已变更或升级，请重新领取', 409);
      }

      const currentInventory = cleanModelInventory(body.failed ? {} : body.inventory);
      state.inventory = retainModelInventory(state.inventory, currentInventory);

      if (candidate) {
        const isV2 = candidate.config.protocol === 2;
        const roleList = isV2 ? ROLES_V2 : MODEL_ROWS.filter((r) => !r.readonly);

        candidate.results = roleList.map((role) => {
          const v = !body.failed && Array.isArray(body.results) ? body.results.find((x) => x?.id === role.id) : null;
          if (!v) {
            return {
              id: role.id,
              status: 'unknown',
              method: '',
              reason: 'unavailable',
            };
          }
          let b = null;
          if (isV2) {
            let bRef;
            if (role.id === 'host') bRef = candidate.config.host?.bindingRef;
            else if (role.id === 'final-review') bRef = candidate.config.finalReview?.bindingRef;
            else bRef = candidate.config.council?.seats?.find((s) => s.id === role.id)?.bindingRef;
            b = candidate.config.bindings?.[bRef] || null;
          }
          const verified = verifyCandidate(v, b);
          let status = 'unknown';
          let reason = v.reason || 'unavailable';
          if (verified.ok) {
            status = 'passed';
            reason = v.reason || 'ok';
          } else if (v.status === 'failed' || (!verified.ok && v.status === 'passed')) {
            status = 'failed';
            reason = verified.reason || v.reason || 'unavailable';
          }
          return {
            id: role.id,
            status,
            method: ['list', 'probe', 'qualification'].includes(v.method) ? v.method : (v.method || ''),
            reason: ['not-listed', 'unauthenticated', 'unsupported-effort', 'quota', 'timeout', 'unavailable', 'catalog', 'ok', 'compat-route-requires-probe', 'seat-isolation-unavailable'].includes(reason) ? reason : 'unavailable',
          };
        });

        candidate.lease = null;
        candidate.checkedAt = stamp();
        const passed = candidate.results.length === roleList.length && candidate.results.every((v) => v.status === 'passed');
        candidate.status = passed ? 'passed' : 'failed';

        if (passed) {
          if (isV2) {
            checkModelConfigV2(candidate.config);
          }
          state.active = structuredClone(candidate.config);
          state.active.configDigest = candDigest;
          state.activeContext = isV2 ? authContextV2(currentInventory, candidate.config) : authContextV1(currentInventory, candidate.config);
          state.needsRevalidation = false;
          audit('worker', 'settings.discussion-models.activate', state.active.id || state.active.configId, {});
        }
      } else {
        state.refresh = null;
        const activeId = state.active?.configId || state.active?.id;
        const ctxFn = state.active?.protocol === 2 ? authContextV2 : authContextV1;
        if (activeId !== 'baseline-default' && activeId !== 'default' && state.activeContext) {
          // 使用合并保留后的 state.inventory：单次刷新失败或局部提供方异常时，不得丢掉已捕获的账号变化。
          const verdict = compareAuthContext(state.activeContext, ctxFn(state.inventory, state.active));
          if (verdict === 'changed') state.needsRevalidation = true;
          else if (verdict === 'same') state.needsRevalidation = false;
          // unknown：新盘点缺少账号信息，保留已有标志，不能据此解除拦截。
        }
      }

      write(state);
      return { ok: true, active: state.active?.configId || state.active?.id };
    });
  }

  function snapshot(topic, { fresh = false } = {}) {
    const saved = db.get('SELECT * FROM topic_model_configs WHERE topic_id = :id', { id: topic.id });
    if (saved) {
      if (saved.public_id !== topic.public_id) throw new UserError('议题模型快照不匹配', 409);
      const cfg = checkModelConfig(JSON.parse(saved.snapshot));
      cfg.configDigest = computeConfigDigest(cfg);
      return cfg;
    }
    if (!fresh && (topic.workdir || topic.started_at)) return null;

    const config = structuredClone(read().active);
    config.configDigest = computeConfigDigest(config);
    db.run('INSERT INTO topic_model_configs(topic_id, public_id, snapshot) VALUES(:id,:pid,:snapshot)', {
      id: topic.id, pid: topic.public_id, snapshot: JSON.stringify(config),
    });
    return config;
  }

  function recover(topic, config) {
    if (!config || typeof config !== 'object') throw new UserError('缺少模型配置快照', 400);
    const hasIncomingDigest = Boolean(config.configDigest);
    const incomingDigest = config.configDigest || null;
    const realDigest = computeConfigDigest(config);
    if (incomingDigest && incomingDigest !== realDigest) {
      throw new UserError('快照配置摘要与内容不匹配', 409);
    }
    checkModelConfig(config);
    return db.tx(() => {
      if (topic.status !== 'discussing') throw new UserError('议题未在讨论中', 409);
      const saved = db.get('SELECT * FROM topic_model_configs WHERE topic_id=:id', { id: topic.id });
      if (saved) {
        const savedCfg = checkModelConfig(JSON.parse(saved.snapshot));
        const savedDigest = computeConfigDigest(savedCfg);
        const match = saved.public_id === topic.public_id && savedDigest === realDigest && (
          config.protocol === 2
            ? (savedCfg.configId === config.configId && JSON.stringify(savedCfg.bindings) === JSON.stringify(config.bindings))
            : JSON.stringify(savedCfg.rows) === JSON.stringify(config.rows)
        );
        if (!match) throw new UserError('议题已有不同的模型快照', 409);
        if (savedCfg.protocol === 2 || hasIncomingDigest || savedCfg.configDigest) {
          savedCfg.configDigest = savedDigest;
        }
        return savedCfg;
      }
      const toStore = structuredClone(config);
      toStore.configDigest = realDigest;
      if (config.protocol === 2 || hasIncomingDigest) {
        config.configDigest = realDigest;
      }
      db.run('INSERT INTO topic_model_configs(topic_id,public_id,snapshot) VALUES(:id,:pid,:snapshot)', {
        id: topic.id, pid: topic.public_id, snapshot: JSON.stringify(toStore),
      });
      audit('worker', 'topic.models.recover', topic.public_id, { version: config.configId || config.id });
      return config;
    });
  }

  function isolateV2Snapshots() {
    return db.tx(() => {
      const rows = db.all('SELECT topic_id, public_id, snapshot FROM topic_model_configs');
      const v2Rows = [];
      for (const r of rows) {
        try {
          const cfg = JSON.parse(r.snapshot);
          if (cfg.protocol === 2) v2Rows.push(r);
        } catch { /* ignore */ }
      }
      if (v2Rows.length > 0) {
        let existingBackup = [];
        try {
          const meta = db.getMeta('v2_snapshots_backup');
          if (meta) existingBackup = JSON.parse(meta);
          if (!Array.isArray(existingBackup)) existingBackup = [];
        } catch {
          existingBackup = [];
        }
        const mergedMap = new Map();
        for (const item of existingBackup) {
          if (item?.topic_id) mergedMap.set(item.topic_id, item);
        }
        for (const r of v2Rows) {
          mergedMap.set(r.topic_id, r);
        }
        db.setMeta('v2_snapshots_backup', JSON.stringify(Array.from(mergedMap.values())));
        for (const r of v2Rows) {
          db.run('DELETE FROM topic_model_configs WHERE topic_id = :id', { id: r.topic_id });
        }
      }
      return v2Rows;
    });
  }

  return {
    info,
    save,
    refresh,
    claim,
    finish,
    snapshot,
    recover,
    isolateV2Snapshots,
    active: () => read().active,
  };
}
