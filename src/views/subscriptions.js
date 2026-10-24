// 前台订阅页面：报告页订阅表单、验证码页、结果页、退订确认页
import { html } from '../lib/html.js';
import { layout } from './layout.js';
import { logoMark } from './mark.js';
import { maskEmail } from '../lib/mailer.js';
import { SUB_VERIFY_TTL_MIN } from '../services/subscriptions.js';

const reportHref = (slug) => `/r/${encodeURIComponent(slug)}`;
const subHref = (s) => `/subscribe/${encodeURIComponent(s.public_id)}`;

// 订阅辅助页面中的 report 只在报告当前可见时传入，为 null 时显示通用说明，不暴露报告的当前元数据

/** 报告页的订阅表单；adminOnly 表示公开订阅尚未开放，只有管理员能看到（上线验收） */
export function subscribeBox({ report, adminOnly = false }) {
  return html`<details class="subscribe-box">
    <summary>订阅更新${adminOnly ? html` <span class="tag-admin">仅管理员可见（验收中）</span>` : ''}</summary>
    <form method="post" action="${reportHref(report.slug)}/subscribe">
      <p class="hint">报告发布新版本时邮件通知你。提交后会收到 6 位验证码，输入后订阅生效；每封通知都附退订链接。</p>
      <div class="subscribe-row">
        <input id="sub-email" name="email" type="email" maxlength="254" required autocomplete="email" placeholder="you@example.com" aria-label="电子邮箱">
        <button class="btn" type="submit">获取验证码</button>
      </div>
      <div class="hp-field" aria-hidden="true"><label for="sub-site">网站</label><input id="sub-site" name="website" tabindex="-1" autocomplete="off"></div>
    </form>
  </details>`;
}

export function subscribeVerifyPage({ sub, report, error, notice, assetVer, isAdmin }) {
  const body = html`<div class="narrow topic-form">
    ${logoMark({ size: 44 })}
    <h1>输入订阅验证码</h1>
    <p>订阅${report ? html`报告<a href="${reportHref(report.slug)}">《${report.title}》</a>` : '该报告'}的更新通知。验证码已发送到 <strong>${maskEmail(sub.email)}</strong>，${SUB_VERIFY_TTL_MIN} 分钟内有效。</p>
    <form class="card-form" method="post" action="${subHref(sub)}/verify">
      ${error ? html`<div class="error-msg" role="alert">${error}</div>` : ''}
      ${notice ? html`<div class="notice-msg" role="status">${notice}</div>` : ''}
      <div class="field">
        <label for="s-code">邮件验证码</label>
        <input id="s-code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required autofocus placeholder="6 位数字">
      </div>
      <button class="btn primary" type="submit">完成订阅</button>
    </form>
    <form class="resend" method="post" action="${subHref(sub)}/resend">
      <span>没有收到邮件？请检查垃圾邮件箱，或</span><button class="link-btn" type="submit">重新发送</button>
    </form>
  </div>`;
  return layout({ title: '输入订阅验证码', body, noindex: true, assetVer, isAdmin });
}

/** 订阅相关的结果页：可附返回报告的链接 */
export function subscribeResultPage({ title, message, report, assetVer, isAdmin }) {
  const body = html`<div class="narrow">
    ${logoMark({ size: 44 })}
    <h1>${title}</h1>
    <p>${message}</p>
    <a class="btn primary" href="${report ? reportHref(report.slug) : '/'}">${report ? '返回报告' : '返回全部报告'}</a>
  </div>`;
  return layout({ title, body, noindex: true, assetVer, isAdmin });
}

/** 退订确认页：点一次按钮完成，无需验证；sub 为空表示令牌无效或已退订 */
export function unsubscribePage({ sub, token, done = false, assetVer, isAdmin }) {
  if (done || !sub) {
    return subscribeResultPage({ title: '已退订', message: '已退订或链接已失效，你不会再收到该报告的更新通知。', assetVer, isAdmin });
  }
  const body = html`<div class="narrow">
    ${logoMark({ size: 44 })}
    <h1>退订报告更新</h1>
    <p>确认后，<strong>${maskEmail(sub.email)}</strong> 将不再收到${sub.report_title ? html`报告《${sub.report_title}》` : '该报告'}的更新通知。</p>
    <form method="post" action="/unsubscribe/${encodeURIComponent(token)}">
      <button class="btn primary" type="submit">确认退订</button>
    </form>
  </div>`;
  return layout({ title: '退订报告更新', body, noindex: true, assetVer, isAdmin });
}
