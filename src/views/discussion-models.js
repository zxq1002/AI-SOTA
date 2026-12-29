import { html, raw, dateTime } from '../lib/html.js';
import {
  ROLES_V2,
  RUNNER_TYPES,
  MODEL_ROWS,
  MODEL_EFFORTS,
  checkQuorumDiversity,
} from '../services/discussion-models.js';

const RUNNER_LABELS = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  agy: 'Antigravity',
  opencode: 'OpenCode CLI',
};

const providersV1 = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };

const HOST_SOURCE_LABELS = { topic_frozen: '议题冻结', deployment_default: '部署默认', cli_default: 'CLI 默认' };

function hostRuntimeParts(state) {
  const host = state.host;
  const legacy = !host?.hostScope;
  const defaultModel = legacy ? (host?.hostModel || '') : (host?.defaultHostModel || '');
  const topicActive = Boolean(host && host.hostScope === 'topic' && state.workerState !== 'idle');
  const topic = state.workerTopic || '';
  const actual = host?.actualHostModel
    && !(topic && host.actualHostTopic && topic !== host.actualHostTopic)
    ? host.actualHostModel : '';
  return {
    host, legacy, defaultModel, topicActive, actual,
    source: HOST_SOURCE_LABELS[host?.hostModelSource] || '',
    effort: host?.hostEffort || '',
  };
}

function hostRuntimeNote(state) {
  const parts = hostRuntimeParts(state);
  const lines = ['上方配置为新建议题冻结模板。'];
  if (!parts.host) {
    lines.push('尚未收到执行器心跳，执行器部署默认宿主模型未知（仅 v1 或未指定宿主模型时回退）；运行中议题当前宿主与会话报告不可用。');
    return lines.join(' ');
  }
  lines.push(parts.legacy
    ? `部署默认宿主模型（旧版执行器）：${parts.defaultModel || '未固定，沿用 CLI 默认'}（仅 v1 或未指定宿主模型时回退）。`
    : `执行器部署默认宿主模型：${parts.defaultModel || '未固定，沿用 CLI 默认'}（仅 v1 或未指定宿主模型时回退）。`);
  if (parts.legacy) {
    lines.push('旧版执行器未上报宿主作用域，不显示未绑定作用域的最近会话模型。');
  } else if (parts.topicActive) {
    const effort = parts.effort ? ` · 思考强度 ${parts.effort}` : '';
    lines.push(`运行中议题当前宿主：${parts.host.hostModel || '未固定，沿用 CLI 默认'}${parts.source ? `（${parts.source}）` : ''}${effort}；本次会话报告：${parts.actual || '待初始化'}。`);
  } else {
    lines.push('当前无运行中的讨论议题，空闲时不显示上次会话。');
  }
  return lines.join(' ');
}

const STATUS_LABELS = {
  pending: '等待执行器校验',
  validating: '执行器校验中',
  passed: '已通过',
  failed: '未通过',
  superseded: '已被新版本替代',
};

const REASON_LABELS = {
  'not-listed': '当前账号模型列表未包含该模型',
  unauthenticated: '尚未登录',
  'seat-isolation-unavailable': '兼容 Claude 暂只支持阶段宿主。Council 席位需要独立可信派发',
  'unsupported-effort': '不支持该思考强度',
  quota: '额度或容量不足',
  timeout: '查询超时',
  unavailable: '无法确认可用性',
  catalog: '目录信息不足',
  'validation-attempts-exhausted': '校验重试次数耗尽',
  ok: '通过',
};

function getBinding(config, roleId) {
  if (!config) return null;
  if (config.protocol === 2 && config.bindings) {
    let bRef;
    if (roleId === 'host') bRef = config.host?.bindingRef;
    else if (roleId === 'final-review') bRef = config.finalReview?.bindingRef;
    else bRef = config.council?.seats?.find((s) => s.id === roleId)?.bindingRef;
    return config.bindings[bRef] || null;
  }
  const row = config.rows?.find((r) => r.id === roleId);
  if (row) {
    return {
      runnerType: row.provider,
      modelId: row.model,
      effort: row.effort,
      upstreamProviderId: null,
    };
  }
  return null;
}

export function discussionModelsBlock(state, csrf) {
  if (!state) return '';
  const displayed = state.pending?.config || state.active;
  const isV2 = displayed?.protocol === 2;

  const claudeRoutes = [];
  if (isV2 && displayed) {
    for (const role of ROLES_V2) {
      const binding = getBinding(displayed, role.id);
      const routeId = binding?.runnerType === 'claude' ? binding.routeId : null;
      if (routeId && routeId !== 'native' && routeId !== 'route-anthropic-native') {
        claudeRoutes.push(routeId);
      }
    }
  }
  const claudeRouteIds = [...new Set(claudeRoutes)];
  // checkModelConfigV2 要求所有 Claude 执行器席位使用同一路由，正常配置不会混合官方直连与兼容路由。
  const pendingInactive = Boolean(state.pending && !(state.pending.status === 'passed'
    && state.pending.config && state.active
    && (state.pending.config.configId || state.pending.config.id)
       === (state.active.configId || state.active.id)));
  const claudeRouteLabel = pendingInactive ? '待校验配置路由' : '生效路由';

  let diversity = null;
  let diversityErr = null;
  if (isV2) {
    try {
      diversity = checkQuorumDiversity(displayed);
    } catch (err) {
      diversityErr = err.message;
    }
  }

  const field = html`<input type="hidden" name="_csrf" value="${csrf}">
    <input type="hidden" name="revision" value="${state.changeId}">`;
  const hostParts = hostRuntimeParts(state);
  const hostDefault = hostParts.defaultModel || '未固定，沿用 CLI 默认';
  const hostSession = !hostParts.host ? ''
    : hostParts.legacy ? '旧版执行器：不显示未绑定作用域的最近会话模型'
      : hostParts.topicActive
        ? `当前运行议题宿主：${hostParts.host.hostModel || '未固定，沿用 CLI 默认'}${hostParts.source ? `（${hostParts.source}）` : ''}；本次会话报告：${hostParts.actual || '待初始化'}`
        : '当前空闲，不显示上次会话模型';

  return html`<section class="panel" id="discussion-models">
    <h2>讨论组模型${isV2 ? '（v2 协议）' : ''}</h2>
    <p class="desc">${isV2
      ? '支持阶段宿主、五个 Council 席位与独立终审共 7 个执行对象独立配置 Runner 与模型。保存后由执行器校验，全部通过后原子激活并仅对新议题生效。已开始的议题与续跑严格沿用冻结快照。'
      : '只调整模型与思考强度，提供方和职责固定。保存后由执行器在空闲时优先核对当前模型目录，信息不足时发起少量短请求；通过后仅对新开始的议题生效。已开始的议题、重启和续做沿用原快照。'}</p>

    ${state.maintenanceMode && state.maintenanceMode !== 'normal' ? html`<div class="flash warn">
      <strong>系统维护闸门已开启：</strong>当前处于 <code>${state.maintenanceMode}</code> 模式，普通议题入队与领取已被安全阻断。
    </div>` : ''}

    <p>当前有效版本：<code>${state.active?.configId || state.active?.id}</code>${state.capable ? '' : '；执行器离线或尚未支持模型设置，暂不能保存。'}</p>
    ${state.primaryDefaultChanged ? html`<p class="flash warn">部署默认主主持已变化。当前有效版本继续使用原值；重新保存并校验后，新议题采用部署默认主主持，已开始议题仍沿用冻结值。</p>` : ''}
    ${!isV2 && state.pending ? html`<details class="fold"><summary>查看当前有效配置</summary><ul>${state.active.rows.map((row) => html`<li>${MODEL_ROWS.find((r) => r.id === row.id)?.label}：<code>${row.model}</code> / ${row.effort}</li>`)}</ul></details>` : ''}
    ${state.needsRevalidation ? html`<p class="flash warn">账号或认证环境已变化，已暂停领取议题。请重新保存并校验模型配置。</p>` : ''}

    ${isV2 ? html`<div class="flash ${diversity ? 'ok' : 'warn'}">
      <strong>投票席位异构守卫：</strong>
      ${diversity ? html`满足双重异构（厂商：${diversity.vendors.join('、')}；家族：${diversity.families.join('、')}）` : html`未满足异构约束：${diversityErr}`}
    </div>` : ''}

    ${state.pending ? html`<div class="flash ${state.pending.status === 'failed' ? 'warn' : 'ok'}">
      ${STATUS_LABELS[state.pending.status] || state.pending.status} · <code>${state.pending.config?.configId || state.pending.config?.id}</code>
      ${state.pending.checkedAt ? html` · ${dateTime(state.pending.checkedAt)}` : ''}
      ${state.pending.results?.length ? html`<ul>${state.pending.results.map((v) => {
        const role = ROLES_V2.find((r) => r.id === v.id) || MODEL_ROWS.find((r) => r.id === v.id);
        const label = role?.label || v.id;
        return html`<li>${label}：${REASON_LABELS[v.reason] || v.reason || '无法确认'}${v.method ? `（${v.method === 'list' ? '模型目录核对' : '短请求验证'}）` : ''}</li>`;
      })}</ul>` : ''}
    </div>` : ''}

    <form method="post" action="/admin/settings/discussion-models">
      ${field}
      <div class="tbl-wrap">
        ${isV2 ? html`
        <table class="tbl model-settings-table">
          <thead>
            <tr>
              <th>角色与职责</th>
              <th>执行通道 (Runner)</th>
              <th>模型 ID</th>
              <th>思考强度 (Effort)</th>
              <th>OpenCode 上游 (可选)</th>
              <th>兼容路由</th>
            </tr>
          </thead>
          <tbody>
            ${ROLES_V2.map((role) => {
              const b = getBinding(displayed, role.id) || {
                runnerType: role.defaultRunner,
                modelId: role.defaultModel,
                effort: role.defaultEffort,
                upstreamProviderId: null,
                routeId: 'native',
                routeRevision: '1',
              };
              const allowedRunners = role.id === 'host' ? ['claude']
                : role.id === 'final-review' ? ['codex']
                : RUNNER_TYPES;
              const modelPattern = role.id === 'final-review'
                ? '[a-z0-9][a-z0-9._-]{0,79}'
                : '[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}';
              const hasCustomRoute = b.runnerType === 'claude' && b.routeId && b.routeId !== 'native' && b.routeId !== 'route-anthropic-native';
              const initialCatalog = hasCustomRoute ? `model-catalog-route-${b.routeId}` : `model-catalog-${b.runnerType}`;
              return html`<tr>
                <td>
                  <strong>${role.name || role.label}</strong>
                  <br><span class="sub">${role.label}${role.voting ? ' · 投票席' : ''}${role.strong ? ' · 强表决' : ''}</span>
                </td>
                <td>
                  <select aria-label="${role.name || role.label} Runner" name="${role.id}_runner" ${state.capable ? '' : raw('disabled')}>
                    ${allowedRunners.map((rt) => html`<option value="${rt}" ${b.runnerType === rt ? raw('selected') : ''}>${RUNNER_LABELS[rt] || rt}</option>`)}
                  </select>
                </td>
                <td>
                  <input aria-label="${role.name || role.label} 模型" name="${role.id}_model" value="${b.modelId}" list="${initialCatalog}" pattern="${modelPattern}" maxlength="80" required ${state.capable ? '' : raw('disabled')}>
                </td>
                <td>
                  <select aria-label="${role.name || role.label} 思考强度" name="${role.id}_effort" ${state.capable ? '' : raw('disabled')}>
                    ${role.id !== 'final-review' ? html`<option value="" ${b.effort === null ? raw('selected') : ''}>固定 / 无参数</option>` : ''}
                    ${MODEL_EFFORTS.map((e) => html`<option value="${e}" ${b.effort === e ? raw('selected') : ''}>${e}</option>`)}
                  </select>
                </td>
                <td>
                  <input aria-label="${role.name || role.label} OpenCode 上游 Provider" name="${role.id}_upstream" value="${b.upstreamProviderId || ''}" placeholder="例如 anthropic / openai" pattern="[a-z0-9_-]{0,40}" maxlength="40" ${state.capable ? '' : raw('disabled')}>
                </td>
                <td>
                  <select aria-label="${role.name || role.label} 兼容路由" name="${role.id}_routeId" ${b.runnerType === 'claude' && state.capable ? '' : raw('disabled')}>
                    <option value="native" ${b.routeId === 'native' || !b.routeId ? raw('selected') : ''}>官方直连</option>
                    ${(state.registeredRoutes || []).filter((r) => r.id !== 'route-anthropic-native').map((r) => html`<option value="${r.id}" ${r.endpointDrifted ? raw('disabled') : ''} ${b.routeId === r.id ? raw('selected') : ''}>${r.name}</option>`)}
                  </select>
                  <input type="hidden" name="${role.id}_routeRevision" value="${b.routeRevision || '1'}">
                </td>
              </tr>`;
            })}
          </tbody>
        </table>
        ` : html`
        <table class="tbl model-settings-table">
          <thead>
            <tr><th>角色</th><th>提供方</th><th>模型 ID</th><th>思考强度</th></tr>
          </thead>
          <tbody>
            ${MODEL_ROWS.map((row) => {
              const value = displayed.rows?.find((r) => r.id === row.id) || row;
              return html`<tr>
                <td>${row.label}${row.readonly ? '（只读）' : ''}</td>
                <td>${providersV1[row.provider] || row.provider}</td>
                <td>${row.readonly ? html`<code>${value.model}</code>` : html`<input aria-label="${row.label}模型" name="${row.id}_model" value="${value.model}" list="model-catalog-${row.provider}" pattern="[a-z0-9][a-z0-9._-]{0,79}" maxlength="80" required ${state.capable ? '' : raw('disabled')}>`}</td>
                <td>${row.readonly ? value.effort : html`<select aria-label="${row.label}思考强度" name="${row.id}_effort" ${state.capable ? '' : raw('disabled')}>${MODEL_EFFORTS.map((e) => html`<option value="${e}" ${value.effort === e ? raw('selected') : ''}>${e}</option>`)}</select>`}</td>
              </tr>`;
            })}
            <tr>
              <td>宿主会话（只读）</td>
              <td>Claude</td>
              <td>部署默认宿主模型：${hostDefault}${hostSession ? html`<span class="sub">${hostSession}</span>` : ''}</td>
              <td>${hostParts.effort || '未报告'}</td>
            </tr>
          </tbody>
        </table>
        `}
      </div>

      ${(isV2 ? RUNNER_TYPES : Object.keys(providersV1)).map((p) => html`<datalist id="model-catalog-${p}">${(state.inventory?.providers?.[p]?.models || []).map((m) => html`<option value="${m.id}" data-efforts="${state.inventory?.providers?.[p]?.stale ? '' : (m.efforts || []).join(',')}">${m.name || m.id}${(m.efforts || []).length ? `（${m.efforts.join(' / ')}）` : ''}</option>`)}</datalist>`)}
      ${isV2 && state.registeredRoutes?.some(r => r.endpointDrifted) ? html`<p role="alert">智谱官方路由端点已漂移，该路由已停用。请检查路由登记或选择其他路由。</p>` : ''}
      ${isV2 ? (state.registeredRoutes || []).filter((r) => r.id !== 'native' && r.id !== 'route-anthropic-native').map((r) => html`<datalist id="model-catalog-route-${r.id}">${Object.keys(r.models || {}).filter((k) => k !== '*').map((mid) => html`<option value="${mid}">${mid}${r.models[mid]?.upstreamModel && r.models[mid]?.upstreamModel !== mid ? `（映射至 ${r.models[mid].upstreamModel}）` : ''}</option>`)}</datalist>`) : ''}

      <div class="form-actions model-actions">
        <button class="btn primary" type="submit" ${state.capable ? '' : raw('disabled')}>保存并校验</button>
        <button class="btn" type="submit" formaction="/admin/settings/discussion-models/reset" formnovalidate ${state.capable ? '' : raw('disabled')}>恢复默认并校验</button>
        <button class="btn" type="submit" formaction="/admin/settings/discussion-models/refresh" formnovalidate ${state.refresh ? raw('disabled') : ''}>${state.refresh ? '已请求刷新' : '刷新目录与账号信息'}</button>
      </div>
    </form>

    ${isV2 ? html`<p class="desc host-runtime-note">${hostRuntimeNote(state)}</p>` : ''}
    ${state.refresh || state.pending?.status === 'pending' || state.pending?.status === 'validating' ? html`<p class="desc">${state.refresh ? '已请求刷新模型目录与账号信息' : '新配置等待校验'}，执行器空闲时处理（议题讨论中会等到讨论结束），本页不会自动更新；稍后<a href="/admin/settings#discussion-models">重新载入本页</a>查看结果。</p>` : ''}

    <h3>提供方账号与计费方式</h3>
    <p class="desc">${state.inventory?.at ? html`最近采集尝试：${dateTime(state.inventory.at)}。` : '尚未采集：点击「刷新目录与账号信息」，或保存一次配置，执行器空闲时采集。'}信息来自服务器模型运行账号；未返回的字段不推测。目录核对通过不保证未来额度或服务容量。</p>
    ${state.inventory?.at ? html`<dl>${Object.entries(isV2 ? RUNNER_LABELS : providersV1).map(([id, label]) => {
      const p = state.inventory.providers?.[id];
      const missing = id === 'agy' && p ? 'CLI 不提供' : '未获取';
      if (id === 'claude' && claudeRouteIds.length > 0) {
        return html`<div><dt>${label}</dt><dd>账号：不适用（兼容路由）；认证：兼容路由凭据；套餐/计费：由路由提供方计费，后台不采集；${claudeRouteLabel}：${claudeRouteIds.join('、')}（${claudeRoutes.length} 个角色）${pendingInactive ? '（尚未生效；实际生效版本见上方）' : ''}
          <span class="sub">官方 Claude 账号与套餐不适用于兼容路由；路由账号与余额请以提供方控制台为准，本页不推测。</span>
          ${p?.stale ? html`<span class="sub">刷新失败或信息未知；最近成功采集：${p.at ? dateTime(p.at) : '无记录'}</span>` : ''}
        </dd></div>`;
      }
      return html`<div><dt>${label}</dt><dd>账号：${p?.account || missing}；认证：${p?.auth || (id === 'agy' && p ? 'CLI 未报告认证方式' : '未知')}；套餐/计费：${p?.plan || missing}${p?.project ? `；Cloud 项目：${p.project}` : ''}${p?.location ? `；区域：${p.location}` : ''}
        ${p?.stale ? html`<span class="sub">刷新失败或信息未知；所示为过期参考信息，不作为本次校验依据。最近成功采集：${p.at ? dateTime(p.at) : '无记录'}</span>` : ''}</dd></div>`;
    })}</dl>` : ''}
    <p class="desc">Argon 的权限取决于实际套餐和登录方式。试用或赠送 Pro 账号权限不足时，可由管理员在服务器切换为 Google Cloud 登录，选择已授权和启用服务的项目后刷新、重新校验。Cloud 请求按 API 用量计费，赠金是否适用以结算账号规则为准。</p>
    <p><a href="https://console.cloud.google.com/billing" target="_blank" rel="noopener noreferrer">打开 Google Cloud 结算控制台（选择账号后查看 Credits / 赠金）</a> · 赠金余额暂不支持自动查询。</p>
  </section>`;
}
