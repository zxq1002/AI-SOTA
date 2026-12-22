// 前台议题页面：议题列表、提交申请、邮箱校验、访问码、讨论详情
import { html, raw, esc, dateTime, eventMessage } from '../lib/html.js';
import { layout } from './layout.js';
import { logoMark } from './mark.js';
import { maskEmail } from '../lib/mailer.js';
import { TOPIC_STATUS, TOPIC_TITLE_MAX, TOPIC_BODY_MAX, RESUBMIT_MAX } from '../services/topics.js';
import { REPORT_BODY_DEFAULT } from '../lib/report-length.js';
import { reportLengthField } from './report-length.js';
import { reportTypeField } from './report-type.js';
import { reportTypeLabel } from '../services/topics.js';

const pidUrl = (t) => `/topics/${encodeURIComponent(t.public_id)}`;
const queueScope = () => html`<p class="muted-line">排队位次包含后台报告审议任务；这些任务的详情不在前台展示。</p>`;

// 议题状态（前后台统一口径）：已完成且报告已上架显示“已上架”，已下架显示“已下架”；
// 关联报告（含待上架草稿）优先于废弃标记；无关联报告且管理员丢弃待审稿后显示“已废弃”，
// 其余无关联报告显示“已完成，待上架”。
export function topicStatus(t) {
  if (t.status === 'completed' && t.report_status === 'published') return { key: 'published', label: '已上架' };
  if (t.status === 'completed' && t.report_status === 'unpublished') return { key: 'unpublished', label: '已下架' };
  if (t.status === 'completed') {
    if (!t.report_id && !t.report_status && t.draft_discarded_at) return { key: 'discarded', label: '已废弃' };
    return { key: 'completed', label: '已完成，待上架' };
  }
  return { key: t.status, label: TOPIC_STATUS[t.status] || t.status };
}

const statusTag = (t) => {
  const s = topicStatus(t);
  return html`<span class="topic-status st-${s.key}">${s.label}</span>`;
};

function parseProgress(t) {
  try { return JSON.parse(t.progress || '{}') || {}; } catch { return {}; }
}

// 进度步骤：执行器上报的阶段列表
function stageList(progress) {
  const stages = Array.isArray(progress.stages) ? progress.stages : [];
  if (!stages.length) return '';
  const label = { done: '已完成', running: '进行中', waiting: '等待额度', paused: '暂停', pending: '未开始', skipped: '跳过', failed: '失败' };
  return html`<ol class="topic-stages">${stages.map((s) => html`<li class="ts-${esc(s.status || 'pending')}">
    <span class="ts-dot" aria-hidden="true"></span>
    <div><strong>${s.name || s.key}</strong><span class="ts-state">${label[s.status] || ''}</span>
      ${s.summary ? html`<p>${s.summary}</p>` : ''}</div>
  </li>`)}</ol>`;
}

export function activityBlock(activity) {
  if (!activity || typeof activity !== 'object') return '';
  const elapsed = Math.max(0, Math.floor(Number(activity.elapsed_sec) || 0));
  const minutes = Math.floor(elapsed / 60);
  return html`<p class="desc">${activity.message || '阶段正在执行'}，本次已执行 ${minutes} 分 ${elapsed % 60} 秒。
    ${activity.last_activity_at ? html`最近模型活动 ${dateTime(activity.last_activity_at)}。` : '尚未收到模型活动。'}
    ${activity.observed_at ? html`进度更新于 ${dateTime(activity.observed_at)}。` : ''}</p>`;
}

export function topicsPage({ topics, pending, queueBusy = false, canSubmit, isAdmin, assetVer }) {
  const body = html`
<section class="page-intro">
  <div class="wrap topic-intro">
    <div>
      <h1>讨论议题</h1>
      <p>任何人都可以提交希望讨论组研讨的技术议题。议题经邮箱校验与管理员审批后进入队列，讨论组一次只讨论一个议题，按通过审批的先后进行；讨论完成并经管理员上架后，报告公开发布。</p>
      ${queueScope()}
      ${queueBusy ? html`<p class="muted-line" role="status">讨论组正在处理任务，后续任务按队列顺序等待。</p>` : ''}
    </div>
    <div class="topic-intro-actions">
      ${canSubmit ? html`<a class="btn primary lg" href="/topics/new">提交议题</a>` : html`<span class="muted-line">议题申请暂未开放</span>`}
    </div>
  </div>
</section>
<div class="wrap">
  ${topics.length ? html`<ol class="topic-list">${topics.map((t) => html`<li class="topic-item">
    <div class="ti-main">
      <h3>${t.title}</h3>
      <div class="ti-meta">
        ${statusTag(t)}
        ${t.kind === 'interpretation' ? html`<span class="badge">翻译解读</span>` : ''}
        ${t.status === 'queued' && t.position ? html`<span>排队第 ${t.position} 位</span>` : ''}
        <span>提交人 ${maskEmail(t.email)}</span>
        <span>提交于 ${dateTime(t.created_at)}</span>
        ${t.finished_at ? html`<span>结束于 ${dateTime(t.finished_at)}</span>` : t.started_at ? html`<span>开始于 ${dateTime(t.started_at)}</span>` : ''}
      </div>
    </div>
    <div class="ti-actions">
      ${t.report_status === 'published' && t.report_slug && (t.report_visibility === 'public' || t.kind !== 'interpretation')
        ? html`<a class="btn" href="/r/${encodeURIComponent(t.report_slug)}">${t.report_visibility === 'private' ? '阅读报告（需口令）' : '阅读报告'}</a>` : ''}
      <a class="btn" href="${pidUrl(t)}">详情</a>
    </div>
  </li>`)}</ol>` : html`<div class="empty"><strong>暂无公开的议题</strong>通过审批的议题会出现在这里。</div>`}
  ${pending ? html`<p class="muted-line topic-pending">另有 ${pending} 个议题等待管理员审批。</p>` : ''}
  <div class="list-end"></div>
</div>`;
  return layout({ title: '讨论议题', description: '向 AI 讨论组提交技术议题，查看讨论队列与进度。', path: '/topics', body, isAdmin, assetVer, nav: 'topics' });
}

export function topicNewPage({ values = {}, error, fromBriefing = false, interpretation = false, duplicate = null, assetVer, isAdmin }) {
  const duplicateBlock = duplicate ? html`<div class="notice info" role="status">
    <p>${duplicate.message}</p>
    ${duplicate.href ? html`<p><a class="btn" href="${duplicate.href}">${duplicate.label || '查看已有结果'}</a></p>` : ''}
  </div>` : '';
  const body = interpretation ? html`<div class="narrow topic-form">
    ${logoMark({ size: 44 })}
    <h1>发起翻译解读</h1>
    <p>系统将抓取原文并指派一个执行器完成翻译与深度解读，成稿经管理员审核后上架。提交后我们会向你的邮箱发送验证邮件，完成校验后进入审批。</p>
    ${duplicateBlock}
    ${duplicate ? '' : html`<form class="card-form" method="post" action="/topics" data-topic-form>
      ${error ? html`<div class="error-msg" role="alert">${error}</div>` : ''}
      <input type="hidden" name="kind" value="interpretation">
      <input type="hidden" name="briefing" value="${values.briefingSlug || values.briefing || ''}">
      <input type="hidden" name="item" value="${values.itemId || values.item || ''}">
      <p class="notice info" role="status">来源：${values.briefingSeries || values.briefingTitle || '科技资讯'}<br>原文：<a href="${values.sourceUrl || '#'}" target="_blank" rel="noopener noreferrer nofollow ugc">${values.sourceUrl || '—'}</a></p>
      <div class="field">
        <label for="t-title">解读标题</label>
        <input id="t-title" name="title" required maxlength="${TOPIC_TITLE_MAX}" value="${values.title || ''}">
      </div>
      <div class="field">
        <label for="t-body">希望重点关注的问题（可选）</label>
        <textarea id="t-body" name="body" maxlength="${TOPIC_BODY_MAX}" rows="5" data-counter="t-body-n" placeholder="例如：重点解释架构取舍、性能数据与适用边界">${values.body || ''}</textarea>
        <span class="hint"><span id="t-body-n">${[...(values.body || '')].length}</span> / ${TOPIC_BODY_MAX} 字符；留空时按站点报告解读格式规约完成完整翻译与解读。</span>
      </div>
      <div class="field">
        <label for="t-email">电子邮箱</label>
        <input id="t-email" name="email" type="email" required maxlength="254" autocomplete="email" value="${values.email || ''}">
        <span class="hint">用于校验与接收审批、上架通知；前台只显示脱敏后的邮箱。</span>
      </div>
      <div class="hp-field" aria-hidden="true"><label for="t-site">网站</label><input id="t-site" name="website" tabindex="-1" autocomplete="off"></div>
      <button class="btn primary" type="submit">提交并发送验证邮件</button>
    </form>`}
  </div>` : html`<div class="narrow topic-form">
    ${logoMark({ size: 44 })}
    <h1>提交讨论议题</h1>
    <p>说明希望讨论组研讨的问题、背景与期望得到的结论。提交后我们会向你的邮箱发送验证邮件，完成校验后议题进入审批。</p>
    <form class="card-form" method="post" action="/topics" data-topic-form>
      ${error ? html`<div class="error-msg" role="alert">${error}</div>` : ''}
      ${fromBriefing ? html`<p class="notice info" role="status">已从科技资讯预填条目标题、简报链接与原文链接。请在议题说明中补充希望讨论的问题与期望结论；资讯内容由 AI 生成，提交前请核对原文。</p>` : ''}
      <div class="field">
        <label for="t-title">议题标题</label>
        <input id="t-title" name="title" required maxlength="${TOPIC_TITLE_MAX}" value="${values.title || ''}" placeholder="一句话概括要讨论的问题">
      </div>
      <div class="field">
        <label for="t-body">议题说明</label>
        <textarea id="t-body" name="body" required maxlength="${TOPIC_BODY_MAX}" rows="8" data-counter="t-body-n" placeholder="背景、约束、希望回答的具体问题">${values.body || ''}</textarea>
        <span class="hint"><span id="t-body-n">${[...(values.body || '')].length}</span> / ${TOPIC_BODY_MAX} 字符</span>
      </div>
      <div class="field">
        <label for="t-email">电子邮箱</label>
        <input id="t-email" name="email" type="email" required maxlength="254" autocomplete="email" value="${values.email || ''}">
        <span class="hint">用于校验与接收审批、讨论进度通知；前台只显示脱敏后的邮箱。</span>
      </div>
      ${reportTypeField({ value: values.reportType })}
      ${reportLengthField({ value: values.reportBodyMaxWords === undefined ? REPORT_BODY_DEFAULT : values.reportBodyMaxWords })}
      <div class="hp-field" aria-hidden="true"><label for="t-site">网站</label><input id="t-site" name="website" tabindex="-1" autocomplete="off"></div>
      <button class="btn primary" type="submit">提交并发送验证邮件</button>
    </form>
  </div>`;
  return layout({ title: interpretation ? '发起翻译解读' : '提交讨论议题', body, noindex: true, assetVer, isAdmin, nav: 'topics' });
}

// 访问码展示块：只在提交（或重新发送验证邮件）后的页面出现
function accessCodeBlock(t, accessCode, baseUrl) {
  if (!accessCode) return '';
  return html`<div class="access-once" role="note">
    <strong>请保存访问链接与访问码</strong>
    <p>之后可凭它们查看讨论进度与结果（验证邮件中也有一份）。</p>
    <dl><dt>访问链接</dt><dd><code>${baseUrl}${pidUrl(t)}</code></dd><dt>访问码</dt><dd><code class="access-code">${accessCode}</code></dd></dl>
  </div>`;
}

export function topicVerifyPage({ topic, accessCode, baseUrl, error, notice, assetVer, isAdmin }) {
  const body = html`<div class="narrow topic-form">
    ${logoMark({ size: 44 })}
    <h1>校验电子邮箱</h1>
    <p>验证邮件已发送到 <strong>${maskEmail(topic.email)}</strong>。点击邮件中的链接，或在下方输入邮件中的 6 位验证码，即可完成校验。验证码 30 分钟内有效。</p>
    ${accessCodeBlock(topic, accessCode, baseUrl)}
    <form class="card-form" method="post" action="${pidUrl(topic)}/verify">
      ${error ? html`<div class="error-msg" role="alert">${error}</div>` : ''}
      ${notice ? html`<div class="notice-msg" role="status">${notice}</div>` : ''}
      <div class="field">
        <label for="v-code">邮箱验证码</label>
        <input id="v-code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required autofocus placeholder="6 位数字">
      </div>
      <button class="btn primary" type="submit">完成校验</button>
    </form>
    <form class="resend" method="post" action="${pidUrl(topic)}/resend">
      <span>没有收到邮件？请检查垃圾邮件箱，或</span><button class="link-btn" type="submit">重新发送</button>
      <span class="hint">（重新发送会同时更换访问码）</span>
    </form>
  </div>`;
  return layout({ title: '校验电子邮箱', body, noindex: true, assetVer, isAdmin, nav: 'topics' });
}

// 未凭访问码时只显示概要
export function topicAccessPage({ topic, position, error, notice, hidden = false, assetVer, isAdmin }) {
  const body = html`<div class="narrow topic-form">
    ${logoMark({ size: 44 })}
    <h1>${!hidden && topic.title && ['queued', 'discussing', 'completed', 'failed'].includes(topic.status) ? topic.title : '讨论议题'}</h1>
    ${hidden ? '' : html`<div class="ti-meta topic-summary">
      ${statusTag(topic)}
      ${position ? html`<span>排队第 ${position} 位</span>` : ''}
      <span>提交人 ${maskEmail(topic.email)}</span>
      <span>提交于 ${dateTime(topic.created_at)}</span>
    </div>
    ${position ? queueScope() : ''}`}
    <p>${hidden ? '该议题未公开展示。提交人可输入访问码查看。' : '讨论详情与报告只对提交人开放。请输入提交时页面显示、邮件中提供的访问码。'}</p>
    <form class="card-form" method="post" action="${pidUrl(topic)}/access">
      ${error ? html`<div class="error-msg" role="alert">${error}</div>` : ''}
      ${notice ? html`<div class="notice-msg" role="status">${notice}</div>` : ''}
      <div class="field">
        <label for="a-code">访问码</label>
        <input id="a-code" name="code" required maxlength="16" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" autofocus>
      </div>
      <button class="btn primary" type="submit">查看详情</button>
    </form>
    <form class="resend" method="post" action="${pidUrl(topic)}/recover">
      <span>忘记访问码？</span><button class="link-btn" type="submit">发送新访问码到提交邮箱</button>
    </form>
  </div>`;
  return layout({ title: '讨论议题', body, noindex: true, assetVer, isAdmin, nav: 'topics' });
}

// 未通过：原因、删除期限；提交人可修改后重新提交（管理员允许且未超次数时）
function rejectBlock(topic, deadline, canResubmit) {
  if (topic.status !== 'rejected') return '';
  const left = RESUBMIT_MAX - topic.resubmits;
  return html`<section class="topic-card topic-reject"><h2>未通过原因</h2>
    ${topic.reject_reason ? html`<p>${topic.reject_reason}</p>` : ''}
    <p class="muted-line">${canResubmit ? html`可在 <strong>${dateTime(deadline)}</strong>（北京时间）前修改后重新提交，还可重新提交 ${left} 次；逾期未重新提交的议题将自动删除，无法恢复。`
      : html`${topic.resubmit_allowed ? '' : '此议题不能修改后重新提交。'}议题将于 <strong>${dateTime(deadline)}</strong>（北京时间）自动删除，无法恢复。`}</p>
  </section>`;
}

function resubmitForm(topic, values, error) {
  const v = values || { title: topic.title, body: topic.body, reportBodyMaxWords: topic.report_body_max_words };
  return html`<section class="topic-card" id="resubmit"><h2>修改后重新提交</h2>
    <form method="post" action="${pidUrl(topic)}/resubmit">
      ${error ? html`<div class="error-msg" role="alert">${error}</div>` : ''}
      <div class="field">
        <label for="r-title">议题标题</label>
        <input id="r-title" name="title" required maxlength="${TOPIC_TITLE_MAX}" value="${v.title}">
      </div>
      <div class="field">
        <label for="r-body">议题说明</label>
        <textarea id="r-body" name="body" required maxlength="${TOPIC_BODY_MAX}" rows="8" data-counter="r-body-n">${v.body}</textarea>
        <span class="hint"><span id="r-body-n">${[...v.body].length}</span> / ${TOPIC_BODY_MAX} 字符；提交后议题回到管理员审批，无需再次校验邮箱。</span>
      </div>
      ${reportTypeField({ value: v.reportType !== undefined ? v.reportType : topic.report_type, legacy: topic.report_type == null })}
      ${reportLengthField({ value: v.reportBodyMaxWords === undefined ? topic.report_body_max_words : v.reportBodyMaxWords, required: topic.report_body_max_words != null })}
      ${topic.report_body_max_words == null ? html`<p class="hint">旧议题未设置篇幅限制；留空时沿用原要求。</p>` : ''}
      <button class="btn primary" type="submit">重新提交审批</button>
    </form>
  </section>`;
}

// 删除：两步确认（展开后再点按钮），不依赖脚本
function withdrawBlock(topic) {
  return html`<section class="topic-card topic-withdraw"><details>
    <summary>删除议题</summary>
    <p class="muted-line">删除后议题说明、动态记录与访问链接一并失效，无法恢复。</p>
    <form method="post" action="${pidUrl(topic)}/withdraw"><button class="btn danger" type="submit">确认删除</button></form>
  </details></section>`;
}

export function topicDetailPage({ topic, events, position, resultHtml, notice, error, values, deadline, canResubmit = false, canWithdraw = false, assetVer, isAdmin }) {
  const progress = parseProgress(topic);
  const s = topicStatus(topic);
  const waiting = topic.status === 'discussing' && progress.waiting && progress.waiting.until ? progress.waiting : null;
  const body = html`
<section class="page-intro">
  <div class="wrap">
    <div class="crumbs"><a href="/topics">讨论议题</a><span aria-hidden="true">/</span><span>详情</span></div>
    <h1>${topic.title}</h1>
    <div class="ti-meta topic-summary">
      ${statusTag(topic)}
      ${topic.kind === 'interpretation' ? html`<span>翻译解读</span>` : html`<span>报告类型 ${reportTypeLabel(topic)}</span>`}
      ${position ? html`<span>排队第 ${position} 位</span>` : ''}
      <span>提交人 ${maskEmail(topic.email)}</span>
      <span>提交于 ${dateTime(topic.created_at)}</span>
      ${topic.started_at ? html`<span>开始于 ${dateTime(topic.started_at)}</span>` : ''}
      ${topic.finished_at ? html`<span>结束于 ${dateTime(topic.finished_at)}</span>` : ''}
      ${isAdmin && topic.workdir ? html`<span>讨论目录 <code>${topic.workdir}</code></span>` : ''}
    </div>
    ${position ? queueScope() : ''}
  </div>
</section>
<div class="wrap topic-detail">
  ${notice ? html`<div class="notice-msg topic-notice" role="status">${notice}</div>` : ''}
  <div class="topic-col">
    <section class="topic-card">
      <h2>议题说明</h2>
      <div class="topic-body">${topic.body}</div>
      ${topic.kind !== 'interpretation' && topic.report_body_max_words != null ? html`<p class="desc">报告正文最多 ${topic.report_body_max_words} 字（附录不计）。</p>` : ''}
      ${topic.kind === 'interpretation' ? html`<p class="desc">${s.key === 'discarded'
        ? '待审稿已废弃，当前未上架。'
        : '成稿提交后由管理员审核上架；审核通过后此处提供正式阅读入口。'}</p>` : ''}
    </section>
    ${rejectBlock(topic, deadline, canResubmit)}
    ${error && !canResubmit ? html`<div class="error-msg" role="alert">${error}</div>` : ''}
    ${canResubmit ? resubmitForm(topic, values, error) : ''}
    ${canWithdraw ? withdrawBlock(topic) : ''}
    ${s.key === 'published' && topic.report_slug ? (topic.report_visibility === 'private'
      ? html`<section class="topic-card"><h2>报告已上架（私密访问）</h2><p class="muted-line">该报告需凭访问口令阅读，口令由管理员另行提供。</p><p><a class="btn primary" href="/r/${encodeURIComponent(topic.report_slug)}">阅读报告</a></p></section>`
      : html`<section class="topic-card"><h2>报告已上架</h2><p><a class="btn primary" href="/r/${encodeURIComponent(topic.report_slug)}">阅读公开报告</a></p></section>`) : ''}
    ${resultHtml ? html`<section class="topic-card topic-result">
      <h2>讨论结果${topic.result_title ? html`：${topic.result_title}` : ''}</h2>
      ${s.key === 'unpublished'
        ? html`<p class="muted-line">报告已下架，以下内容仅对提交人可见；重新上架后才对读者公开。</p>`
        : s.key === 'discarded'
          ? html`<p class="muted-line">待审稿已废弃，当前未上架，以下内容仅对提交人可见。</p>`
          : s.key !== 'published' ? html`<p class="muted-line">报告尚未上架，以下内容仅对提交人可见；上架前管理员会按脱敏规则审核。</p>` : ''}
      <article class="prose">${raw(resultHtml)}</article>
    </section>` : ''}
  </div>
  <aside class="topic-side">
    ${waiting ? html`<div class="notice-msg is-wait">${waiting.kind === 'env' ? `${waiting.reason || '讨论环境需要维护，暂停中'}，修复后自动继续。` : `${waiting.reason || '等待额度重置'}，预计 ${dateTime(waiting.until)} 继续。`}</div>` : ''}
    ${topic.kind !== 'interpretation' && stageList(progress) ? html`<section class="topic-card"><h2>讨论进度</h2>${topic.status === 'discussing' ? activityBlock(progress.activity) : ''}${stageList(progress)}</section>` : ''}
    <section class="topic-card">
      <h2>动态</h2>
      <ol class="topic-events">${[...events].reverse().map((e) => html`<li class="te-${e.kind}"><time>${dateTime(e.at)}</time><div class="evt-body">${eventMessage(e.message)}</div></li>`)}</ol>
    </section>
  </aside>
</div>`;
  return layout({ title: topic.title, body, noindex: true, assetVer, isAdmin, nav: 'topics', head: resultHtml && resultHtml.includes('mermaid-src') ? raw(`<link rel="preload" href="/static/vendor/mermaid.min.js?v=${esc(assetVer)}" as="script">`) : '' });
}
