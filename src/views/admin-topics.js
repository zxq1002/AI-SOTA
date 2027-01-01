// 后台议题页面：列表（按状态筛选、执行器状态）与详情（审批、取消、重新排队、上架）
import { html, raw, dateTime, eventMessage } from '../lib/html.js';
import { adminLayout, csrfField, confirmBtn, postForm, reportTabs } from './admin.js';
import { TOPIC_STATUS, RESUBMIT_MAX, REJECTED_TTL_DAYS, RESUME_NOTE_MAX, lastInterruption, reportTypeLabel } from '../services/topics.js';
import { topicStatus, activityBlock } from './topics.js';
import { REPORT_BODY_ADMIN_MAX, validReportBodyMaxWords, countReportBodyWords } from '../lib/report-length.js';
import { reportLengthField } from './report-length.js';
import { reportTypeField } from './report-type.js';
import { RUNNER_PREFLIGHT_NAME, PREFLIGHT_STAGES } from '../services/worker-preflight.js';
import { PRE_RESEARCH_MAX_BYTES, preResearchByteLength } from '../lib/pre-research.js';

export { RUNNER_PREFLIGHT_NAME };

const BADGE = {
  pending: 'warn', queued: 'ok', discussing: 'ok', completed: 'ok', published: 'ok', unpublished: 'warn', discarded: 'off', failed: 'danger', rejected: 'off', cancelled: 'off', unverified: 'off',
};
function badge(t) {
  if (t.kind === 'report_review' && t.status === 'completed') return html`<span class="badge ok">${t.report_id ? '已更新原报告' : '审议通过，待更新'}</span>`;
  const s = topicStatus(t);
  return html`<span class="badge ${BADGE[s.key] || ''}">${s.label}</span>`;
}

// 议题类型标签：翻译解读与研讨议题各显其名，报告再审议保持无类型标签。
function kindBadge(t) {
  if (t.kind === 'interpretation') return html` <span class="badge">翻译解读</span>`;
  if (t.kind === 'report_review') return '';
  return html` <span class="badge">研讨议题</span>`;
}

function parseProgress(t) {
  try { return JSON.parse(t.progress || '{}') || {}; } catch { return {}; }
}

const EVENT_LABEL = { status: '状态', stage: '阶段', wait: '等待', mail: '邮件', error: '错误', info: '信息', notify: '通知' };

const LEVEL_BADGE = ['ok', 'warn', 'danger'];

// 单 Runner 白名单与后台固定展示顺序（与 scripts/quota-preflight.sh 的提供方名称一致）
export const PREFLIGHT_RUNNERS = ['Claude', 'Codex', 'Antigravity', 'OpenCode'];

// 最近一次讨论组额度检查（scripts/quota-preflight.sh）的结论：各家额度与环境检查（席位、插件配置）的状态与明细。
// Council 与单 Runner 解读两条预检路径共用条目级 checkedAt；未检查过的 Runner 显式标注，不套用整块 pf.at。
function preflightBlock(pf) {
  if (!pf || !pf.providers) return html`<div data-preflight-block><dt>最近一次额度检查</dt><dd>暂无（每个讨论阶段开始前运行）</dd></div>`;
  const providers = pf.providers || {};
  const names = [...PREFLIGHT_RUNNERS, ...Object.keys(providers).filter((name) => !PREFLIGHT_RUNNERS.includes(name))];
  return html`<div data-preflight-block><dt>最近一次额度检查 <span class="worker-check-time">${dateTime(pf.at)}</span></dt>
    <dd class="worker-check-result">${pf.conclusion || `退出码 ${pf.code}`}</dd>
    <dd class="pf-list">${names.map((name) => {
      const p = providers[name];
      if (!p) return html`<details><summary><span class="badge off">未检查</span> ${name}</summary><ul><li>暂无该 Runner 的额度检查记录</li></ul></details>`;
      const checkedAt = p.checkedAt || pf.at;
      const scope = p.scopeKind === 'discussion' || !p.bindingKey
        ? (p.scopeKind ? html` <span class="hint">共享快照</span>` : '')
        : html` <span class="hint">${p.bindingSummary ? `绑定 ${p.bindingSummary}` : '绑定已核验'}</span>`;
      return html`<details><summary><span class="badge ${LEVEL_BADGE[p.level] || ''}">${name} ${p.label}</span> <span class="worker-check-time">${dateTime(checkedAt)}</span>${scope}</summary>
        <ul>${(p.lines || []).map((l) => html`<li>${l}</li>`)}</ul></details>`;
    })}</dd></div>`;
}

// 讨论组项目版本：部署时记录的提交；与 AI-SOTA 固定的已验证版本不一致时提示
function discussionBlock(d) {
  if (!d || !d.commit) return html`<div><dt>讨论组项目版本</dt><dd>未记录（部署时未同步讨论组项目）</dd></div>`;
  return html`<div><dt>讨论组项目版本</dt><dd><div class="worker-version"><code>${d.commit.slice(0, 12)}</code>
    <span class="badge ${d.verified ? 'ok' : 'warn'}">${d.verified ? '已验证' : '未验证'}</span></div>
    ${d.verified ? '' : html`<small>已验证版本 <code>${(d.pinned || '').slice(0, 12) || '未知'}</code></small>`}
    ${d.deployed_at ? html`<small>部署于 <time datetime="${d.deployed_at}">${dateTime(d.deployed_at)}</time></small>` : ''}</dd></div>`;
}

function elapsedText(value) {
  const n = Number(value);
  const seconds = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

// 与执行器 discuss/worker.py 的 STAGES 名称保持一致；未知阶段保留上报值。
export const WORKER_STAGE_NAMES = new Map([
  ['r1', '第 1 轮研讨'], ['draft', '执笔初稿'],
  ['r2', '第 2 轮复审'], ['rev2', '按第 2 轮意见修订'],
  ['r3', '第 3 轮复审'], ['rev3', '按第 3 轮意见修订'],
  ['r4', '第 4 轮复审（按需）'], ['rev4', '按第 4 轮意见修订（按需）'],
  ['final', '定稿与 Codex 终审'],
  ['fetch', '抓取原文'], ['interpret', '单 Runner 翻译解读'], ['publish', '提交待审草稿'],
]);

// 阶段与工具占据主要阅读空间，分别显示用时、活动时间和工具列表。
function workerActivity(a) {
  const tools = Array.isArray(a.tools) ? a.tools : [];
  return html`<section class="worker-activity" aria-label="当前阶段与工具">
    <div class="worker-activity-head"><h3>当前阶段 <span>${(a.stage === 'resume-r4' ? '第 4 轮续做前修订' : WORKER_STAGE_NAMES.get(a.stage)) || a.stage || '—'}</span></h3>
      ${a.topic ? html`<span class="worker-topic">议题 <code>${a.topic}</code></span>` : ''}</div>
    <dl class="worker-metrics">
      <div><dt>阶段已执行</dt><dd class="worker-elapsed">${elapsedText(a.elapsed_sec)}</dd></div>
      <div><dt>最近模型活动</dt><dd>${a.last_activity_at ? html`<time datetime="${a.last_activity_at}">${dateTime(a.last_activity_at)}</time>` : '尚未收到'}</dd></div>
    </dl>
    ${tools.length ? html`<ul class="worker-tools" aria-label="正在执行的工具">${tools.map((t) => html`<li>
      <span class="worker-tool-name">工具 <code>${t.name}</code></span>
      <span>已执行 <strong>${elapsedText(t.elapsed_sec)}</strong></span>
      <span class="worker-tool-start">开始于 <time datetime="${t.started_at || ''}">${dateTime(t.started_at) || '未记录'}</time></span>
    </li>`)}</ul>` : html`<p class="worker-no-tools">当前没有正在执行的工具。</p>`}
  </section>`;
}

const HOST_SOURCE_LABELS = { topic_frozen: '议题冻结', deployment_default: '部署默认', cli_default: 'CLI 默认' };

function hostRuntimeSummary(w) {
  const host = w.modelConfig;
  if (!host) return '';
  const scope = host.hostScope || '';
  const defaultModel = scope ? (host.defaultHostModel || '') : (host.defaultHostModel || host.hostModel || '');
  if (!scope) {
    return `部署默认宿主模型（旧版执行器）：${defaultModel || '未固定，沿用 CLI 默认'}`;
  }
  if (scope === 'topic' && w.state !== 'idle') {
    const source = HOST_SOURCE_LABELS[host.hostModelSource] || '未指定来源';
    const effort = host.hostEffort || '无参数';
    const topic = w.activity?.topic || '';
    const actual = host.actualHostModel
      && !(topic && host.actualHostTopic && topic !== host.actualHostTopic)
      ? host.actualHostModel : '';
    return `本次议题宿主模型：${host.hostModel || '未固定，沿用 CLI 默认'}（${source}）· 思考强度：${effort} · 本次会话报告：${actual || '待初始化'}`;
  }
  return `部署默认宿主模型：${defaultModel || '未固定，沿用 CLI 默认'}`;
}

// 「讨论执行器」面板：复用 preflightBlock 快照，并提供按阶段范围的手工额度刷新入口。
function workerPanel(w, opts = {}) {
  const { csrf, maintenanceMode = 'normal', returnTo = '/admin/topics' } = opts;
  if (!w) {
    return html`<div class="flash warn">尚未收到讨论执行器的心跳：执行器未部署或未启动。部署时在 deploy.env 中设置 DISCUSS_ENABLED=true，详见 docs/discussion-worker.md。</div>`;
  }
  const ageMin = (Date.now() - Date.parse(w.at)) / 60000;
  const online = ageMin < 5;
  const agents = w.agents || {};
  const capable = Number(w.preflightProtocol || 0) >= 1;
  const busy = ['running', 'checking', 'starting', 'blocked'].includes(String(w.state || ''));
  const maintenance = maintenanceMode !== 'normal';
  // 维护/验收优先：即使执行器离线或版本较旧，也只做只读缓存展示，不提示升级或刷新。
  const disabledReason = maintenance ? (maintenanceMode === 'validation' ? '封闭验收模式中，仅展示缓存额度快照。' : '系统维护中，仅展示缓存额度快照。')
    : !online ? '执行器离线，暂不能刷新额度。'
      : !capable ? '执行器版本较旧，升级并重新上报心跳后可手工刷新额度。'
        : busy ? '执行器正在运行模型，请空闲或等待恢复后再刷新。' : '';
  const disabled = Boolean(disabledReason);
  const actions = csrf ? html`<div class="worker-preflight-actions">
    <form method="post" action="/admin/worker/preflight/refresh" class="worker-preflight-form" data-worker-preflight-form
      data-status-url="/admin/worker/preflight" data-refresh-url="/admin/worker/preflight/refresh" data-maintenance-mode="${maintenanceMode}"
      data-worker-disabled="${disabled ? '1' : ''}">
      ${csrfField(csrf)}
      <input type="hidden" name="mode" value="discussion">
      <input type="hidden" name="returnTo" value="${returnTo}">
      <label>检查范围
        <select name="stage" ${disabled ? raw('disabled') : ''}>
          ${Object.entries(PREFLIGHT_STAGES).map(([key, info]) => html`<option value="${key}">${info.label}</option>`)}
        </select>
      </label>
      <button class="btn sm" type="submit" ${disabled ? raw('disabled') : ''}>手工刷新额度</button>
      <span class="worker-preflight-status" data-preflight-status aria-live="polite"></span>
    </form>
    ${disabledReason ? html`<p class="hint">${disabledReason}</p>` : html`<p class="hint">执行器空闲或等待恢复时可刷新；普通议题与自动复查优先。</p>`}
  </div>` : '';
  return html`<section class="panel worker-panel">
    <div class="worker-head">
      <h2>讨论执行器 <span class="badge ${online ? 'ok' : 'danger'}">${online ? '在线' : '离线'}</span></h2>
      <dl class="worker-identity">
        <div><dt>最近心跳</dt><dd><time datetime="${w.at}">${dateTime(w.at)}</time></dd></div>
        ${w.host ? html`<div><dt>主机</dt><dd>${w.host}</dd></div>` : ''}
        ${w.version ? html`<div><dt>执行器版本</dt><dd>${w.version}</dd></div>` : ''}
      </dl>
    </div>
    ${online ? '' : html`<p class="worker-stale-note">执行器当前离线，以下为最近一次上报的状态快照。</p>`}
    <div class="worker-overview ${w.activity ? 'has-activity' : ''}">
      <dl class="worker-status"><div><dt>执行状态</dt><dd>${w.message || w.state || '—'}</dd></div></dl>
      ${w.activity ? workerActivity(w.activity) : ''}
    </div>
    ${w.modelConfig ? html`<dl class="worker-stats worker-host-runtime"><div><dt>宿主模型</dt><dd>${hostRuntimeSummary(w)}</dd></div></dl>` : ''}
    <dl class="worker-check">${preflightBlock(w.preflight)}</dl>
    ${actions}
    <dl class="worker-stats">
      ${discussionBlock(w.discussion)}
      ${Object.keys(agents).length ? html`<div><dt>CLI 版本</dt><dd class="agents">${Object.entries(agents).map(([k, v]) => html`<span>${k} <code>${v}</code></span>`)}</dd></div>` : ''}
    </dl>
  </section>`;
}

const FILTERS = ['', 'pending', 'queued', 'discussing', 'completed', 'failed', 'rejected', 'cancelled'];

export function reportReviewPage({
  report: r, externalReviews = [], review, worker, csrf, maintenanceMode = 'normal', originalBodyWords, reportType,
  draftCount = 0, targetVersion = null, versionId = null, versionState = null,
  preResearchError = '', versionExpired = false, formValues = null, ...rest
}) {
  const waiting = review && (['queued', 'discussing'].includes(review.status) || (review.status === 'completed' && !review.report_id));
  // 以 GET 同一次 readVersionState() 的目标版本为准（暂存优先，否则当前版本）；未传时沿用报告字段。
  const target = targetVersion || (r.staged_version_id
    ? { id: r.staged_version_id, seq: r.staged_seq, staged: true }
    : { id: r.current_version_id, seq: r.cur_seq, label: r.cur_label, staged: false });
  const targetId = versionId !== null && versionId !== undefined ? versionId : (target?.id ?? r.current_version_id ?? '');
  const targetStaged = Boolean(target?.staged);
  const targetSeq = target?.seq ?? r.cur_seq ?? 0;
  const targetLabel = target?.label || (targetStaged ? '' : (r.cur_label || ''));
  const fv = formValues || {};
  const bodyValue = fv.body !== undefined ? fv.body : '';
  const typeValue = fv.reportType !== undefined ? fv.reportType : reportType;
  const lengthValue = fv.reportBodyMaxWords !== undefined
    ? fv.reportBodyMaxWords
    : (validReportBodyMaxWords(originalBodyWords) ? originalBodyWords : '');
  const preMode = fv.preResearchMode === 'manual' ? 'manual' : 'none';
  const preContent = typeof fv.preResearchContent === 'string' ? fv.preResearchContent : '';
  const deepReviewValue = typeof fv.deepReviewId === 'string' ? fv.deepReviewId : '';
  const selectedDeepReview = externalReviews.some((x) => String(x.id) === deepReviewValue) ? deepReviewValue : '';
  const versionStateField = typeof versionState === 'string' && versionState.length > 0 ? versionState : null;
  const targetDesc = targetStaged
    ? html`本次审议基于暂存版本 r${targetSeq}（未上线）。讨论期间读者仍看到当前版本 r${r.cur_seq || 0}；审议结果可再次暂存或直接上线。`
    : html`本次审议基于 ${targetLabel || '未标注文档版本'} · 站内版本 r${targetSeq}。讨论期间当前报告继续保留；审议结果可先暂存，上线后旧版本自动归档。`;
  const body = html`${reportTabs('list', draftCount)}<div class="page-head"><div><h1>再次提交审议</h1><p>以${targetStaged ? '暂存版本' : '当前版本'}重新核实、修订并复审；审议通过后，审核终稿并暂存或更新原报告版本。</p></div>
    <a class="btn" href="/admin/reports/${r.id}">返回报告</a></div>
    <section class="panel"><h2>${r.title}</h2><p class="desc">${versionExpired
      ? '原提交表单针对的报告版本已变更，本次表单已过期，未创建审议任务。'
      : targetDesc}</p>
      ${preResearchError ? html`<div class="flash error" role="alert">${preResearchError}</div>` : ''}
      ${waiting ? html`<div class="flash warn">已有审议待处理：<a href="/admin/topics/${review.id}">${badge(review)}，查看进度或更新版本</a>。</div>` : versionExpired ? html`
      <div class="flash warn" role="alert">报告版本已变更，请刷新页面确认目标版本后重新提交审议。</div>
      <div class="form-actions"><a class="btn primary" href="/admin/reports/${r.id}/review">刷新并重新确认版本</a></div>` : html`
      <form method="post" action="/admin/reports/${r.id}/review">${csrfField(csrf)}
        <input type="hidden" name="version" value="${targetId}">
        ${versionStateField ? html`<input type="hidden" name="versionState" value="${versionStateField}">` : ''}
        <div class="field"><label for="review-body">审议要求（可选）</label><textarea id="review-body" name="body" maxlength="1000" placeholder="例如：核实最新技术进展、补充来源，重点复核成本与落地条件。">${bodyValue}</textarea>
          <span class="hint">最多 1000 个字符；留空时全面核实事实、来源与结论。原报告全文会作为本次审议的输入。</span></div>
        ${externalReviews.length ? html`<fieldset class="field"><legend>附带本次 Deep Review 结果原文</legend>
          <label><input type="radio" name="deepReviewId" value=""${selectedDeepReview === '' ? raw(' checked') : ''}> 不附带</label>
          ${externalReviews.map(rev => html`<label><input type="radio" name="deepReviewId" value="${rev.id}"${String(rev.id) === selectedDeepReview ? raw(' checked') : ''}> #${rev.id} · ${JSON.parse(rev.run_config).topology} · ${rev.created_at} UTC</label>`)}
          <p class="hint">仅列出本版本已完成的外审。原文将独立提供给讨论宿主，超过 256 KiB 时截断，不占用审议要求。</p></fieldset>` : ''}
        ${reportTypeField({ value: typeValue })}
        ${reportLengthField({ value: lengthValue, max: REPORT_BODY_ADMIN_MAX, originalWords: originalBodyWords })}
        ${preResearchFields({ mode: preMode, content: preContent })}
        ${fv.preResearchContentOmitted ? html`<p class="hint">原提交的预研正文超过回显上限或格式无效，未在此回显；请重新输入或选择本地文件。</p>` : ''}
        <div class="form-actions"><button class="btn primary" type="submit">提交讨论组审议</button></div>
      </form>`}
    </section>${workerPanel(worker, { csrf, maintenanceMode, returnTo: `/admin/reports/${r.id}/review` })}`;
  return adminLayout({ title: '再次提交审议', body, nav: 'reports', csrf, draftCount, ...rest });
}

export function topicsAdminPage({ rows, counts, filter, worker, smtp, mailError, topicsOpen = true, csrf, maintenanceMode = 'normal', ...rest }) {
  const total = Object.entries(counts).filter(([k]) => k !== 'unverified').reduce((a, [, n]) => a + n, 0);
  const body = html`
  <div class="page-head"><div><h1>议题</h1><p>读者议题与后台报告再审议共用讨论队列，由执行器逐个讨论；通过后在详情页上架新报告或更新原报告版本。</p></div>
    <div class="actions"><a class="btn" href="/topics" target="_blank" rel="noopener">前台议题页</a></div></div>
  ${!smtp ? html`<div class="flash warn">${mailError || '议题发信配置未完成。'} 前台议题申请入口已关闭。请在 deploy.env 中配置 SMTP_HOST 和有效的 PUBLIC_URL 后重新部署。</div>`
    : !topicsOpen ? html`<div class="flash warn">前台议题申请入口当前已在后台关闭（<a href="/admin/settings#topics">前往设置开启</a>）。已有议题处理不受影响。</div>` : ''}
  ${workerPanel(worker, { csrf, maintenanceMode, returnTo: '/admin/topics' })}
  <p class="hint pre-research-list-hint">列表快捷“通过”将按不启用人工预研材料（none）处理；需附带人工预研底稿请进入议题详情页审批。</p>
  <nav class="seg admin-seg" aria-label="按状态筛选">
    ${FILTERS.map((k) => html`<a href="/admin/topics${k ? `?status=${k}` : ''}" aria-current="${filter === k ? 'true' : 'false'}">${k ? TOPIC_STATUS[k] : '全部'}<small>${k ? counts[k] || 0 : total}</small></a>`)}
  </nav>
  ${rows.length ? html`<div class="tbl-wrap"><table class="tbl">
    <thead><tr><th>议题</th><th>状态</th><th>提交人</th><th>提交时间</th><th>操作</th></tr></thead>
    <tbody>${rows.map((t) => html`<tr>
      <td class="title-cell"><a href="/admin/topics/${t.id}">${t.title}</a>${kindBadge(t)}${t.kind !== 'report_review' && t.public_visible === 0 ? html` <span class="badge off">已隐藏</span>` : ''}<span class="sub">${t.body.slice(0, 80)}${t.body.length > 80 ? '…' : ''}</span></td>
      <td class="nowrap">${badge(t)}</td>
      <td class="nowrap">${t.kind === 'report_review' ? '后台报告再审议' : t.email}</td>
      <td class="nowrap">${dateTime(t.created_at)}</td>
      <td><div class="row-actions">
        ${t.status === 'pending' ? (t.kind === 'interpretation'
          ? html`<a class="btn sm primary" href="/admin/topics/${t.id}">审批并选 Runner</a>`
          : postForm(`/admin/topics/${t.id}/approve`, csrf, html`<button class="btn sm primary" type="submit" title="快捷通过：不启用人工预研材料；需附带底稿请进入详情页审批">通过</button>`)) : ''}
        <a class="btn sm" href="/admin/topics/${t.id}">详情</a>
      </div></td>
    </tr>`)}</tbody></table></div>`
    : html`<div class="panel empty"><strong>没有议题</strong>${filter ? '该状态下暂无议题。' : '读者在前台提交并完成邮箱校验后会出现在这里。'}</div>`}`;
  return adminLayout({ title: '议题', body, nav: 'topics', csrf, ...rest });
}

// 被拒后修改重提的历次版本（含当时的拒绝原因），新的在前
function revisionsBlock(revisions) {
  if (!revisions || !revisions.length) return '';
  return html`<section class="panel">
    <h2>历次提交</h2>
    <p class="desc">提交人按拒绝原因修改后重新提交前的版本；当前版本见上方“议题说明”。</p>
    ${[...revisions].reverse().map((r) => html`<details class="fold"><summary>第 ${r.round} 次提交：${r.title}${r.rejected_at ? html`（${dateTime(r.rejected_at)} 未通过）` : ''}</summary>
      <div class="topic-body">${r.body}</div>
      ${r.reject_reason ? html`<p class="desc"><strong>拒绝原因：</strong>${r.reject_reason}</p>` : ''}
    </details>`)}
  </section>`;
}

function rejectedNote(t, deadline) {
  if (t.status !== 'rejected') return '';
  const resub = t.resubmit_allowed && t.resubmits < RESUBMIT_MAX;
  return html`<p class="desc">${resub ? `提交人可修改后重新提交（还可 ${RESUBMIT_MAX - t.resubmits} 次）。` : '不允许修改后重新提交。'}未重新提交的将于 ${dateTime(deadline)} 自动删除。</p>`;
}

// 下拉额度标签：仅 bindingKey 精确匹配才视为当前绑定结果，其余明确标为通用快照。
// resolveInterpretationRunners 把无密钥标识挂在 binding 下，同时兼容顶层的旧/新调用形态。
function runnerBindingKey(option) {
  return option?.bindingKey || option?.binding?.bindingKey || '';
}

function runnerQuotaEntry(option, preflight) {
  const name = RUNNER_PREFLIGHT_NAME[option?.runnerType];
  if (!name || !preflight?.providers) return null;
  return preflight.providers[name] || null;
}

function runnerQuotaMatches(option, entry) {
  const key = runnerBindingKey(option);
  return Boolean(entry && key && entry.bindingKey === key);
}

function runnerQuotaLabel(option, entry) {
  if (!entry) return '未检查';
  return runnerQuotaMatches(option, entry) ? (entry.label || '已检查') : '通用快照';
}

function runnerQuotaDetail(option, extra) {
  if (!option) return '';
  const entry = runnerQuotaEntry(option, extra?.preflight);
  if (!entry) return html`<p class="hint">该执行器尚无缓存额度记录；选中可用执行器后将自动查询。</p>`;
  const exact = runnerQuotaMatches(option, entry);
  const checkedAt = entry.checkedAt || extra?.preflight?.at;
  return html`<div class="runner-quota-card">
    <p><span class="badge ${LEVEL_BADGE[entry.level] || ''}">${entry.label || runnerQuotaLabel(option, entry)}</span>
      <span class="worker-check-time">${dateTime(checkedAt)}</span></p>
    <p class="hint">${exact
      ? `绑定已核验：${entry.bindingSummary || runnerBindingKey(option) || '当前执行器绑定'}`
      : '通用快照：缓存记录来自其他绑定或共享检查，不能代表当前选项的精确额度。'}</p>
    ${entry.lines?.length ? html`<ul>${entry.lines.map((line) => html`<li>${line}</li>`)}</ul>` : ''}
  </div>`;
}

// 审批/重排时的必选 Runner 选择器：未启用项禁用并标注原因；默认不预选（重排时预选原 Runner）
function runnerSelect(options, selected = '', extra = {}) {
  const list = Array.isArray(options) ? options : [];
  const selectedOption = list.find((o) => o.runnerType === selected) || null;
  const maintenanceMode = extra.maintenanceMode || 'normal';
  const preflight = extra.preflight || null;
  const worker = extra.worker || null;
  return html`<div class="field">
    <label for="runner-select">执行器（必选）</label>
    <select id="runner-select" name="runner" required
      data-runner-quota-select data-refresh-url="/admin/worker/preflight/refresh" data-status-url="/admin/worker/preflight"
      data-quota-snapshot="${preflight ? JSON.stringify(preflight) : ''}"
      data-maintenance-mode="${maintenanceMode}" data-worker-online="${worker && (Date.now() - Date.parse(worker.at)) < 5 * 60_000 ? '1' : '0'}"
      data-worker-capable="${Number(worker?.preflightProtocol || 0) >= 1 ? '1' : '0'}">
      <option value="" ${selected ? '' : raw('selected')}>请选择执行器…</option>
      ${list.map((o) => {
        const entry = runnerQuotaEntry(o, preflight);
        const label = runnerQuotaLabel(o, entry);
        const summary = `${o.label}${o.binding?.modelId ? ` · ${o.binding.modelId}` : ''} · ${label}${o.enabled ? '' : `（${o.reason || '不可用'}）`}`;
        return html`<option value="${o.runnerType}" ${o.runnerType === selected ? raw('selected') : ''} ${o.enabled ? '' : raw('disabled')}
          data-binding-key="${runnerBindingKey(o)}" data-runner-label="${summary}">${summary}</option>`;
      })}
    </select>
    <div class="runner-quota-result" data-runner-quota-result aria-live="polite">${runnerQuotaDetail(selectedOption, extra)}</div>
    ${list.some((o) => o.enabled) ? '' : html`<p class="hint">当前没有可用的执行器：请等待额度快照刷新或检查执行器认证状态。</p>`}
  </div>`;
}

// 人工预研材料：审批表单的互斥设置、本地文件读入与实时字节计数（行为由 public/js/admin.js 注入）
export function preResearchFields({ mode = 'none', content = '', maxBytes = PRE_RESEARCH_MAX_BYTES } = {}) {
  const manual = mode === 'manual';
  const count = preResearchByteLength(content);
  return html`<fieldset class="pre-research" data-pre-research-form data-max-bytes="${maxBytes}">
    <legend>预研设置</legend>
    <p class="pre-research-note">预研材料将提供给讨论执行器及相关模型服务处理。请勿提交密钥、个人隐私、商业机密或禁止发送至外部服务的材料。材料原文不会作为公开附件展示。</p>
    <div class="pre-research-modes">
      <label class="check"><input type="radio" name="preResearchMode" value="none"${manual ? '' : raw(' checked')}> 不启用（none）</label>
      <label class="check"><input type="radio" name="preResearchMode" value="manual"${manual ? raw(' checked') : ''}> 人工预研材料（manual）</label>
    </div>
    <div class="pre-research-manual" data-pre-research-manual${manual ? '' : raw(' hidden')}>
      <div class="field">
        <label for="pre-research-file">本地读入 .md / .txt 文本</label>
        <input id="pre-research-file" type="file" accept=".md,.txt,text/markdown,text/plain" data-pre-research-file${manual ? '' : raw(' disabled')}>
        <span class="hint">仅在浏览器本地按 UTF-8 读取并填入下方文本框，不会上传文件；非法 UTF-8 或二进制文件会被拒绝。</span>
      </div>
      <div class="field">
        <label for="pre-research-content">人工预研底稿正文（Markdown / 纯文本）</label>
        <textarea id="pre-research-content" name="preResearchContent" rows="10" data-pre-research-content placeholder="粘贴底稿，或从本地 .md / .txt 文件读入"${manual ? '' : raw(' disabled')}>${content}</textarea>
        <div class="pre-research-meta">
          <span class="hint" data-pre-research-count>当前约 ${count.toLocaleString('en-US')} 字节（上限 128 KiB = 131,072 字节）</span>
          <span class="hint pre-research-error" data-pre-research-error role="alert"></span>
        </div>
      </div>
    </div>
  </fieldset>`;
}

// 后台详情页只读展示：模式、字节数、摘要、脱敏预览与默认折叠的原文（全部经模板转义）
export function preResearchSummaryPanel(topic, preResearch) {
  const mode = topic?.pre_research_mode === 'manual' ? 'manual' : 'none';
  if (mode !== 'manual') {
    return html`<section class="panel pre-research-summary">
      <h2>预研材料</h2>
      <p class="desc">模式：不启用（none）；本次${topic?.kind === 'report_review' ? '再审议' : '审批'}未启用人工预研材料。</p>
    </section>`;
  }
  if (!preResearch) {
    return html`<section class="panel pre-research-summary">
      <h2>预研材料</h2>
      <p class="flash error" role="alert">模式：人工预研材料（manual）；私有材料记录缺失，请在本机核对数据库。</p>
    </section>`;
  }
  return html`<section class="panel pre-research-summary" data-pre-research-summary>
    <h2>预研材料</h2>
    <p class="desc">模式：人工预研材料（manual） · UTF-8 字节数：${preResearch.bytes} · SHA-256：<code class="inline">${preResearch.sha256}</code></p>
    <h3>脱敏预览</h3>
    <pre class="pre-research-preview">${preResearch.preview || ''}</pre>
    <details class="fold pre-research-raw"><summary>展开查看原文（纯文本）</summary>
      <pre class="pre-research-raw">${preResearch.content}</pre>
    </details>
    <p class="hint">原文仅在此管理员详情页展示，不会作为公开附件或通知内容输出。</p>
  </section>`;
}

const AUTO_R4_REASON_LABELS = {
  'strong-revise': '强席内容类 REVISE',
  identity: '身份核验未通过',
  source: '来源不可核验',
  evidence: '证据不足',
  budget: '额度已用尽或未开启灰度',
};

function autoR4Panel(t, events, attempts, position) {
  const rows = Array.isArray(attempts) ? attempts : [];
  const autoResumes = [];
  for (const e of events || []) {
    if (e.kind !== 'resume') continue;
    try {
      const g = JSON.parse(e.message);
      if (g && (g.mode === 'auto' || g.autoResumeId)) autoResumes.push({ id: e.id, ...g });
    } catch { /* ignore malformed legacy resume note */ }
  }
  if (!rows.length && !autoResumes.length) return '';
  const used = rows.filter((r) => r.outcome === 'queued' && Number.isInteger(r.auto_no)).length;
  const latestAttempt = rows.at(-1) || null;
  const resumeRecords = [];
  for (const e of events || []) {
    if (e.kind !== 'resume') continue;
    try {
      const g = JSON.parse(e.message);
      if (g && typeof g === 'object' && !Array.isArray(g)) resumeRecords.push({ id: e.id, ...g });
    } catch { /* ignore malformed legacy resume note */ }
  }
  const guidance = [...resumeRecords].reverse().find((g) => g.queuedAt === t.queued_at) || null;
  const mode = guidance?.mode === 'auto' ? 'auto' : guidance?.mode === 'manual' ? 'manual' : 'unknown';
  const autoActive = Boolean(guidance && guidance.mode === 'auto' && guidance.queuedAt === t.queued_at);
  let progress = {};
  try { progress = JSON.parse(t.progress || '{}') || {}; } catch { progress = {}; }
  const waiting = t.status === 'discussing' && progress.waiting && progress.waiting.until ? progress.waiting : null;
  const stageNames = {
    'resume-r4': '续做前修订', r4: '第四轮追加复核', rev4: '按第 4 轮意见修订', final: '定稿与 Codex 终审',
    ...Object.fromEntries(WORKER_STAGE_NAMES),
  };
  let state = mode === 'manual' ? '人工接管' : '人工或未知';
  if (t.status === 'cancelled') state = '已取消';
  else if (t.status === 'completed') state = '已完成';
  else if (t.status === 'failed') state = used >= 2
    ? '转人工 · 次数已用完'
    : `转人工 · ${AUTO_R4_REASON_LABELS[latestAttempt?.reason] || '保留中断'}`;
  else if (t.status === 'queued') {
    if (autoActive) state = `自动续修 ${used}/2 · 等待重新领取`;
    else if (mode === 'manual') state = '人工接管 · 等待重新领取';
    else state = '等待重新领取';
  } else if (t.status === 'discussing') {
    if (waiting) {
      state = '已暂停 · 等待恢复';
    } else {
      const current = typeof progress.current === 'string' && progress.current ? progress.current : null;
      let stageName = current ? (stageNames[current] || current) : (autoActive ? '续做前修订' : '执行中');
      if (autoActive && current === 'r4') stageName = '第四轮追加复核';
      else if (autoActive && (current === 'resume-r4' || !current)) stageName = '续做前修订';
      state = mode === 'manual' ? `人工接管 · ${stageName}` : stageName;
    }
  }
  const enqueueLabel = mode === 'auto' ? '自动' : mode === 'manual' ? '人工' : '人工或未知';
  const reason = latestAttempt?.reason ? (AUTO_R4_REASON_LABELS[latestAttempt.reason] || latestAttempt.reason) : '无';
  return html`<section class="panel" data-r4-auto>
    <h2>第四轮自动续修</h2>
    <p class="desc">最近入队方式：${enqueueLabel} · 累计自动续修：${used}/2 · 固定原因：${reason}${position ? ` · 队列第 ${position} 位` : ''} · 当前状态：${state}</p>
    <p class="hint">仅正常技术调研第四轮、经协议核实且满足强席内容类 REVISE 与独立票源门槛时自动排到队尾；终审退回、来源不明、已取消与次数用尽转人工处理。</p>
  </section>`;
}

export function topicAdminPage({ topic: t, events, revisions = [], deadline = '', position, draft, resultHtml, autoR4Attempts = [], worker, runnerOptions = null, preResearch = null, approveError = '', preResearchForm = null, reportTypeValue, reportLengthValue, csrf, maintenanceMode = 'normal', ...rest }) {
  const interruption = lastInterruption(t, events);
  const isReview = t.kind === 'report_review';
  const isInterpretation = t.kind === 'interpretation';
  const source = isReview ? JSON.parse(t.source_snapshot || '{}') : null;
  const interpSource = isInterpretation ? (() => { try { return JSON.parse(t.source_snapshot || '{}') || {}; } catch { return {}; } })() : null;
  const progress = parseProgress(t);
  const stages = Array.isArray(progress.stages) ? progress.stages : [];
  const waiting = t.status === 'discussing' && progress.waiting && progress.waiting.until ? progress.waiting : null;
  const STAGE_LABEL = { done: '已完成', running: '进行中', waiting: '等待额度', paused: '暂停', pending: '未开始', skipped: '跳过', failed: '失败' };
  const body = html`
  <div class="page-head">
    <div><h1>${t.title}</h1>
      <p>${badge(t)}${!isReview && t.public_visible === 0 ? html` <span class="badge off">前台已隐藏</span>` : ''} ${position ? `排队第 ${position} 位，` : ''}${isReview ? '后台报告再审议（仅后台可见）' : `提交人 ${t.email}`}，${isInterpretation ? '科技资讯翻译解读' : `报告类型 ${reportTypeLabel(t)}`}，提交于 ${dateTime(t.created_at)}${t.submit_ip ? `（${t.submit_ip}）` : ''}${t.resubmits ? `，已修改重新提交 ${t.resubmits} 次` : ''}。
      ${isReview ? '' : html`<a href="/topics/${encodeURIComponent(t.public_id)}" target="_blank" rel="noopener">前台详情页</a>`}</p></div>
    <div class="actions">
      ${t.status === 'completed' ? (isReview && t.report_id ? html`<a class="btn" href="/admin/reports/${t.report_id}">查看更新版本</a>` : postForm(`/admin/topics/${t.id}/publish`, csrf, html`<button class="btn primary" type="submit">${isReview ? (draft ? '继续审核终稿' : '更新版本（进入审核）') : t.report_id ? (t.report_status === 'published' ? '已上架' : '上架报告') : draft ? '继续审核终稿' : topicStatus(t).key === 'discarded' ? '重新送审' : '上架（进入审核）'}</button>`)) : ''}
      ${['queued', 'discussing'].includes(t.status) || (isReview && t.status === 'completed' && !t.report_id) ? postForm(`/admin/topics/${t.id}/cancel`, csrf, confirmBtn(isReview ? '取消审议' : '取消讨论', '确认取消', 'btn danger')) : ''}
      ${t.status !== 'discussing' ? postForm(`/admin/topics/${t.id}/delete`, csrf, confirmBtn('删除', '确认删除', 'btn danger')) : ''}
    </div>
  </div>
  ${t.workdir ? html`<p class="desc">讨论目录：<code class="inline">${t.workdir}</code></p>` : ''}
  ${isInterpretation && waiting ? html`<div class="flash warn">${waiting.kind === 'env' ? `讨论环境检查未通过，已暂停（明细见下方动态），修复后 ${dateTime(waiting.until)} 复查。` : `${waiting.reason || '等待额度重置'}，预计 ${dateTime(waiting.until)} 继续。`}</div>` : ''}

  ${isReview ? html`<div class="flash">审议输入：${t.source_report_id ? html`<a href="/admin/reports/${t.source_report_id}">${source.title}</a>` : `${source.title || '原报告'}（已删除）`}，${source.label || '未标注文档版本'} · r${source.seq || 0}。通过后更新原报告，旧版本自动归档。</div>` : ''}
  ${[t.kind === 'discussion' ? autoR4Panel(t, events, autoR4Attempts, position) : '']}
  ${['discussion', 'report_review'].includes(t.kind) && t.status !== 'pending' ? preResearchSummaryPanel(t, preResearch) : ''}
  ${isInterpretation ? html`<div class="flash">来源：${interpSource.briefingSlug ? html`<a href="/briefings/${encodeURIComponent(interpSource.briefingSlug)}#${interpSource.itemId || ''}" target="_blank" rel="noopener">${interpSource.briefingSeries || interpSource.briefingTitle || '科技资讯'}</a>` : '科技资讯'} · 原文：<a href="${interpSource.sourceUrl || t.source_url_norm || '#'}" target="_blank" rel="noopener noreferrer nofollow ugc">${interpSource.sourceUrl || t.source_url_norm || '—'}</a>
    ${t.body ? html`<div class="desc">读者关注点：${t.body}</div>` : ''}
    ${t.runner_type ? html`<div class="desc">已冻结执行器：<strong>${t.runner_type}</strong>${(() => { try { const snap = JSON.parse(t.runner_snapshot || 'null'); return snap?.modelId ? ` · ${snap.modelId}${snap.routeId && snap.routeId !== 'native' ? `（路由 ${snap.routeId}）` : ''}` : ''; } catch { return ''; } })()}</div>` : ''}</div>` : ''}

  ${!isReview ? html`<section class="panel">
    <h2>前台显示</h2>
    <form method="post" action="/admin/topics/${t.id}/visibility">
      ${csrfField(csrf)}
      <label class="check"><input type="checkbox" name="visible" value="1" ${t.public_visible === 0 ? '' : raw('checked')}> 在前台议题列表和详情中公开展示</label>
      <p class="desc">默认显示。隐藏后，前台列表不再出现该议题；未持有访问码的访客只看到通用提示。隐藏不影响已上架报告，如需隐藏报告请使用报告的可见性设置。</p>
      <button class="btn sm" type="submit">保存显示设置</button>
    </form>
  </section>` : ''}

  ${t.report_id && t.report_slug ? html`<div class="flash ${t.report_status === 'published' ? '' : 'warn'}">已关联报告 <a href="/admin/reports/${t.report_id}">${t.report_title || t.report_slug}</a>，${t.report_status === 'published'
    ? html`已上架，<a href="/r/${encodeURIComponent(t.report_slug)}" target="_blank" rel="noopener">查看公开页</a>。`
    : t.report_status === 'unpublished' ? '已下架。' : '尚未上架。'}</div>` : ''}
  ${draft ? html`<div class="flash warn">讨论终稿在待审核中：<a href="/admin/drafts/${draft.id}">${draft.meta.title}</a>。</div>` : ''}

  ${['failed', 'cancelled'].includes(t.status) ? html`<section class="panel">
    <h2>重新排队</h2>
    ${isInterpretation ? html`<p class="desc">翻译解读失败或取消后，可改选其他已启用的执行器重新排队；原执行器仍启用时默认沿用。</p>
      <dl class="worker-check">${preflightBlock(worker?.preflight)}</dl>`
      : html`${interruption?.reason ? html`<p class="desc">上次中断原因</p><p>${interruption.reason}</p>` : ''}
        ${interruption && interruption.review?.source !== 'final-review' ? html`<p>上次有效赞成 ${interruption.review?.approvingOrigins ?? '未记录'}${interruption.review?.approvingOrigins != null ? ' 家' : ''}。强席异议 ${interruption.review
          ? interruption.review.strongObjections.map((o) => `${o.seat === 'skeptic' ? '质疑席' : '核验席'} ${o.verdict}`).join('、') || '无'
          : '未记录'}。</p>` : ''}
        ${interruption?.review?.issues?.length ? html`<ul>${interruption.review.issues.map((issue) => html`<li>${issue}</li>`)}</ul>` : ''}
        ${interruption?.review?.source === 'final-review' ? html`<p>终审要求全员复审。重新排队后将先按终审反馈修订，再从第 4 轮复核。</p>`
          : interruption?.review?.substantive && interruption.review.stage === 'r4' ? html`<p>执行器将先修订稿件和证据，再发起第 4 轮复核。</p>` : ''}`}
    <form method="post" action="/admin/topics/${t.id}/requeue">
      ${csrfField(csrf)}
      ${isInterpretation ? runnerSelect(runnerOptions, t.runner_type || '', { preflight: worker?.preflight, worker, maintenanceMode }) : ''}
      <div class="field"><label for="resume-note">续做说明（可选）</label><textarea id="resume-note" name="resumeNote" maxlength="${RESUME_NOTE_MAX}" rows="3" placeholder="指出要修订的章节、待补证据或需要复核的问题"></textarea>
        <span class="hint">仅用于本次重新排队。</span></div>
      ${!isInterpretation && t.report_type == null ? html`<label><input type="checkbox" name="resumeReportType" value="strategy"> 将未设置的报告类型设为务虚研讨</label>` : ''}
      <button class="btn primary" type="submit">重新排队</button>
    </form>
  </section>` : ''}

  <div class="grid-2 topic-admin-grid">
    <section class="panel">
      <h2>议题说明</h2>
      <div class="topic-body">${t.body}</div>
      <p class="desc">${isInterpretation ? '翻译解读不套用 Council 报告正文上限，成稿以报告解读格式规约为准。'
        : html`${t.report_body_max_words != null ? `报告正文最多 ${t.report_body_max_words} 字（附录不计）。` : '旧任务未设置篇幅限制，不追溯套用新上限。'}${t.result_md ? `终稿正文实际 ${countReportBodyWords(t.result_md)} 字。` : ''}`}</p>
      ${approveError ? html`<div class="flash error" role="alert">${approveError}</div>` : ''}
      ${t.status === 'pending' ? (isInterpretation ? html`<form method="post" action="/admin/topics/${t.id}/approve">
        ${csrfField(csrf)}
        <dl class="worker-check">${preflightBlock(worker?.preflight)}</dl>
        ${runnerSelect(runnerOptions, '', { preflight: worker?.preflight, worker, maintenanceMode })}
        <button class="btn primary" type="submit">通过审批并排队</button>
      </form>` : html`<form method="post" action="/admin/topics/${t.id}/approve">
        ${csrfField(csrf)}
        ${reportTypeField({ value: reportTypeValue !== undefined ? reportTypeValue : t.report_type, legacy: t.report_type == null })}
        ${reportLengthField({ value: reportLengthValue !== undefined ? reportLengthValue : t.report_body_max_words, max: REPORT_BODY_ADMIN_MAX, required: t.report_body_max_words != null })}
        ${t.report_body_max_words == null ? html`<p class="hint">留空时沿用旧任务要求，不增加限制。</p>` : ''}
        ${t.kind === 'discussion' ? preResearchFields({ mode: preResearchForm?.mode ?? t.pre_research_mode ?? 'none', content: preResearchForm?.content ?? '' }) : ''}
        <button class="btn primary" type="submit">通过审批</button>
      </form>`) : ''}
      ${!isReview && (t.status === 'pending' || t.status === 'queued') ? html`<form method="post" action="/admin/topics/${t.id}/reject" class="reject-form">
        ${csrfField(csrf)}
        <div class="field"><label for="reason">拒绝原因（会通过邮件告知提交人）</label><textarea id="reason" name="reason" maxlength="500" required></textarea></div>
        <div class="field">
          ${!isInterpretation && t.resubmits < RESUBMIT_MAX ? html`<label class="check"><input type="checkbox" name="allow_resubmit" value="1" checked> 允许提交人修改后重新提交（还可 ${RESUBMIT_MAX - t.resubmits} 次）</label>`
            : html`<span class="hint">${isInterpretation ? '翻译解读任务被拒后不支持修改重提。' : `已达到重新提交上限（${RESUBMIT_MAX} 次），拒绝后不能再修改重提。`}</span>`}
          <span class="hint">拒绝后 ${REJECTED_TTL_DAYS} 天内未重新提交的议题将自动删除（物理删除，提交人与后台均不可见）。</span>
        </div>
        ${confirmBtn('拒绝并通知', '确认拒绝', 'btn danger')}
      </form>` : ''}
      ${t.reject_reason ? html`<p class="desc"><strong>拒绝原因：</strong>${t.reject_reason}</p>` : ''}
      ${rejectedNote(t, deadline)}
    </section>
    ${isInterpretation ? '' : html`<section class="panel">
      <h2>讨论进度</h2>
      ${t.status === 'discussing' ? activityBlock(progress.activity) : ''}
      ${waiting ? html`<div class="flash warn">${waiting.kind === 'env' ? `讨论环境检查未通过，已暂停（明细见下方动态），修复后 ${dateTime(waiting.until)} 复查。` : `${waiting.reason || '等待额度重置'}，预计 ${dateTime(waiting.until)} 继续。`}</div>` : ''}
      ${stages.length ? html`<ol class="topic-stages">${stages.map((s) => html`<li class="ts-${s.status || 'pending'}"><span class="ts-dot" aria-hidden="true"></span>
        <div><strong>${s.name || s.key}</strong><span class="ts-state">${STAGE_LABEL[s.status] || ''}</span>${s.summary ? html`<p>${s.summary}</p>` : ''}</div></li>`)}</ol>`
        : html`<p class="desc">尚未开始。</p>`}
    </section>`}
  </div>

  ${revisionsBlock(revisions)}

  ${worker ? '' : html`<div class="flash warn">尚未收到讨论执行器的心跳。</div>`}

  <section class="panel">
    <h2>动态</h2>
    <div class="tbl-wrap"><table class="tbl"><thead><tr><th>时间</th><th>类型</th><th>阶段</th><th>内容</th></tr></thead><tbody>
      ${events.filter((e) => !['resume', 'review-blocked'].includes(e.kind)).reverse().map((e) => html`<tr><td class="nowrap">${dateTime(e.at)}</td><td class="nowrap">${EVENT_LABEL[e.kind] || e.kind}${e.internal ? html` <span class="badge off">仅后台</span>` : ''}</td><td class="nowrap">${e.stage || ''}</td><td class="evt">${eventMessage(e.message)}</td></tr>`)}
    </tbody></table></div>
  </section>

  ${resultHtml ? html`<section class="panel">
    <h2>讨论终稿${t.result_title ? `：${t.result_title}` : ''}</h2>
    ${t.result_summary ? html`<p class="desc">${t.result_summary}</p>` : ''}
    <details class="fold"><summary>展开全文</summary><article class="prose">${raw(resultHtml)}</article></details>
  </section>` : ''}`;
  return adminLayout({ title: t.title, body, nav: 'topics', csrf, ...rest });
}
