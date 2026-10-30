import { html, raw, dateTime } from '../lib/html.js';
import { MODEL_ROWS, MODEL_EFFORTS } from '../services/discussion-models.js';

const providers = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const statuses = { pending: '等待执行器校验', passed: '已通过', failed: '未通过' };
const reasons = { 'not-listed': '当前账号模型列表未包含该模型', unauthenticated: '尚未登录',
  'unsupported-effort': '不支持该思考强度', quota: '额度或容量不足', timeout: '查询超时',
  unavailable: '无法确认可用性', catalog: '目录信息不足', ok: '通过' };

export function discussionModelsBlock(state, csrf) {
  if (!state) return '';
  const displayed = state.pending?.config || state.active;
  const field = html`<input type="hidden" name="_csrf" value="${csrf}">
    <input type="hidden" name="revision" value="${state.changeId}">`;
  return html`<section class="panel" id="discussion-models">
    <h2>讨论组模型</h2>
    <p class="desc">只调整模型与思考强度，提供方和职责固定。保存后由执行器在空闲时优先核对当前模型目录，信息不足时发起少量短请求；通过后仅对新开始的议题生效。已开始的议题、重启和续做沿用原快照。</p>
    <p>当前有效版本：<code>${state.active.id}</code>${state.capable ? '' : '；执行器离线或尚未支持模型设置，暂不能保存。'}</p>
    ${state.primaryDefaultChanged ? html`<p class="flash warn">部署默认主主持已变化。当前有效版本继续使用原值；重新保存并校验后，新议题采用部署默认主主持，已开始议题仍沿用冻结值。</p>` : ''}
    ${state.pending ? html`<details class="fold"><summary>查看当前有效配置</summary><ul>${state.active.rows.map((row) => html`<li>${MODEL_ROWS.find((r) => r.id === row.id)?.label}：<code>${row.model}</code> / ${row.effort}</li>`)}</ul></details>` : ''}
    ${state.needsRevalidation ? html`<p class="flash warn">账号或认证环境已变化，已暂停领取议题。请重新保存并校验模型配置。</p>` : ''}
    ${state.pending ? html`<div class="flash ${state.pending.status === 'failed' ? 'warn' : 'ok'}">
      ${statuses[state.pending.status]} · <code>${state.pending.config.id}</code>
      ${state.pending.checkedAt ? html` · ${dateTime(state.pending.checkedAt)}` : ''}
      ${state.pending.results.length ? html`<ul>${state.pending.results.map((v) => html`<li>${MODEL_ROWS.find((r) => r.id === v.id)?.label || v.id}：${reasons[v.reason] || '无法确认'}${v.method ? `（${v.method === 'list' ? '模型目录核对' : '短请求验证'}）` : ''}</li>`)}</ul>` : ''}
    </div>` : ''}
    <form method="post" action="/admin/settings/discussion-models">
      ${field}
      <div class="tbl-wrap"><table class="tbl model-settings-table"><thead><tr><th>角色</th><th>提供方</th><th>模型 ID</th><th>思考强度</th></tr></thead>
      <tbody>${MODEL_ROWS.map((row) => {
        const value = displayed.rows.find((r) => r.id === row.id);
        return html`<tr><td>${row.label}${row.readonly ? '（只读）' : ''}</td><td>${providers[row.provider]}</td>
          <td>${row.readonly ? html`<code>${value.model}</code>` : html`<input aria-label="${row.label}模型" name="${row.id}_model" value="${value.model}" list="model-catalog-${row.provider}" pattern="[a-z0-9][a-z0-9._-]{0,79}" maxlength="80" required ${state.capable ? '' : raw('disabled')}>`}</td>
          <td>${row.readonly ? value.effort : html`<select aria-label="${row.label}思考强度" name="${row.id}_effort" ${state.capable ? '' : raw('disabled')}>${MODEL_EFFORTS.map((e) => html`<option value="${e}" ${value.effort === e ? raw('selected') : ''}>${e}</option>`)}</select>`}</td></tr>`;
      })}<tr><td>宿主会话（只读）</td><td>Claude</td><td>${state.host?.hostModel || '未固定，沿用 CLI 默认'}
        ${state.host?.actualHostModel ? html`<span class="sub">最近会话实际模型：${state.host.actualHostModel}</span>` : ''}</td><td>${state.host?.hostEffort || '未报告'}</td></tr></tbody></table></div>
      ${Object.keys(providers).map((p) => html`<datalist id="model-catalog-${p}">${(state.inventory?.providers[p]?.models || []).map((m) => html`<option value="${m.id}" data-efforts="${state.inventory?.providers[p]?.stale ? '' : m.efforts.join(',')}">${m.name || m.id}${m.efforts.length ? `（${m.efforts.join(' / ')}）` : ''}</option>`)}</datalist>`)}
      <div class="form-actions model-actions">
        <button class="btn primary" type="submit" ${state.capable ? '' : raw('disabled')}>保存并校验</button>
        <button class="btn" type="submit" formaction="/admin/settings/discussion-models/reset" formnovalidate ${state.capable ? '' : raw('disabled')}>恢复默认并校验</button>
        <button class="btn" type="submit" formaction="/admin/settings/discussion-models/refresh" formnovalidate ${state.refresh ? raw('disabled') : ''}>${state.refresh ? '已请求刷新' : '刷新目录与账号信息'}</button>
      </div>
    </form>
    ${state.refresh || state.pending?.status === 'pending' ? html`<p class="desc">${state.refresh ? '已请求刷新模型目录与账号信息' : '新配置等待校验'}，执行器空闲时处理（议题讨论中会等到讨论结束），本页不会自动更新；稍后<a href="/admin/settings#discussion-models">重新载入本页</a>查看结果。</p>` : ''}
    <h3>提供方账号与计费方式</h3>
    <p class="desc">${state.inventory?.at ? html`最近采集尝试：${dateTime(state.inventory.at)}。` : '尚未采集：点击「刷新目录与账号信息」，或保存一次配置，执行器空闲时采集。'}信息来自服务器模型运行账号；未返回的字段不推测。目录核对通过不保证未来额度或服务容量。</p>
    ${state.inventory?.at ? html`<dl>${Object.entries(providers).map(([id, label]) => {
      const p = state.inventory.providers[id];
      // Antigravity CLI 没有账号或登录状态查询命令；采集器只在明确看到 Cloud ADC 认证时填写认证方式，
      // 空值不能证明未启用 Cloud ADC（查询失败时同样为空），只说明未报告。
      const missing = id === 'agy' && p ? 'CLI 不提供' : '未获取';
      return html`<div><dt>${label}</dt><dd>账号：${p?.account || missing}；认证：${p?.auth || (id === 'agy' && p ? 'CLI 未报告认证方式' : '未知')}；套餐/计费：${p?.plan || missing}${p?.project ? `；Cloud 项目：${p.project}` : ''}${p?.location ? `；区域：${p.location}` : ''}
        ${p?.stale ? html`<span class="sub">刷新失败或信息未知；所示为过期参考信息，不作为本次校验依据。最近成功采集：${p.at ? dateTime(p.at) : '无记录'}</span>` : ''}</dd></div>`;
    })}</dl>` : ''}
    <p class="desc">Argon 的权限取决于实际套餐和登录方式。试用或赠送 Pro 账号权限不足时，可由管理员在服务器切换为 Google Cloud 登录，选择已授权和启用服务的项目后刷新、重新校验。Cloud 请求按 API 用量计费，赠金是否适用以结算账号规则为准。</p>
    <p><a href="https://console.cloud.google.com/billing" target="_blank" rel="noopener noreferrer">打开 Google Cloud 结算控制台（选择账号后查看 Credits / 赠金）</a> · 赠金余额暂不支持自动查询。</p>
  </section>`;
}
