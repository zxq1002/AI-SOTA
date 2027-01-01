// 后台页面
import { randomUUID } from 'node:crypto';
import { topologies } from '../services/deep-review-client.js';
import { html, raw, esc, day, dateTime } from '../lib/html.js';
import { themeToggle, brand, siteRefs } from './layout.js';
import { config } from '../config.js';
import { STATUS_LABEL } from '../services/store.js';
import { categories, catName } from '../lib/categories.js';
import { CAT_ICONS, catIcon } from './cat-icons.js';
import { ACTION_LABEL } from '../lib/scanner.js';
import { fmtWords } from './public.js';
import { qrSvg } from '../lib/qr.js';
import { shortPath } from '../lib/short-code.js';
import { PUSH_CHANNELS } from '../lib/pushplus.js';
import { TOPIC_STATUS } from '../services/topics.js';
import { discussionModelsBlock } from './discussion-models.js';
import { BUILTIN_PREFIX_TERMS, BUILTIN_EXACT_TERMS, FRONT_TABLE } from '../lib/doc-history.js';
import { analyzeFencePairs } from '../lib/report-format-check.js';
import { reportBadges, isHotReport } from './report-badges.js';

// 短链接完整地址：只用显式配置的 PUBLIC_URL，未配置时给出站内路径
const shortUrl = (code) => `${siteRefs()?.origin || ''}${shortPath(code)}`;

const NAV = [
  ['reports', '/admin', '报告'],
  ['topics', '/admin/topics', '议题'],
  ['briefings', '/admin/briefings', '科技资讯'],
  ['mcp', '/admin/mcp', 'MCP 服务'],
  ['rules', '/admin/rules', '脱敏规则'],
  ['audit', '/admin/audit', '操作记录'],
  ['settings', '/admin/settings', '设置'],
];
const navGroup = (...keys) => keys.map((key) => NAV.find(([k]) => k === key)).filter(Boolean);
const NAV_GROUPS = [
  ['内容管理', navGroup('reports', 'topics', 'briefings')],
  ['接入与治理', navGroup('mcp', 'rules')],
  ['系统管理', navGroup('audit', 'settings')],
];

export const ADMIN_REPORT_PAGE_SIZES = [10, 20, 50, 100];
export const ADMIN_REPORT_DEFAULT_PAGE_SIZE = 20;
const ADMIN_REPORT_PAGE_SIZE_STRINGS = new Set(ADMIN_REPORT_PAGE_SIZES.map(String));

// 严格匹配单一白名单值，拒绝数字前缀、小数与重复查询参数数组
export function normalizeAdminReportPageSize(v) {
  if (typeof v === 'number') {
    return Number.isInteger(v) && ADMIN_REPORT_PAGE_SIZES.includes(v) ? v : ADMIN_REPORT_DEFAULT_PAGE_SIZE;
  }
  if (typeof v === 'string') {
    const trimmed = v.trim();
    return ADMIN_REPORT_PAGE_SIZE_STRINGS.has(trimmed) ? Number(trimmed) : ADMIN_REPORT_DEFAULT_PAGE_SIZE;
  }
  return ADMIN_REPORT_DEFAULT_PAGE_SIZE;
}

// 统一构造后台报告列表地址，切换筛选/搜索/每页条数时省略默认值，非第 1 页才保留 page
function adminReportsUrl({ status, q, page, pageSize } = {}) {
  const p = new URLSearchParams();
  if (status) p.set('status', status);
  if (q) p.set('q', q);
  const size = normalizeAdminReportPageSize(pageSize);
  if (size !== ADMIN_REPORT_DEFAULT_PAGE_SIZE) p.set('pageSize', String(size));
  if (Number(page) > 1) p.set('page', String(Number(page)));
  const qs = p.toString();
  return qs ? `/admin?${qs}` : '/admin';
}

// 紧凑页码序列：总页数 <= 7 全列，否则保留首尾与当前页前后各 1 页
function reportPageNumbers(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const picked = [...new Set([1, current - 1, current, current + 1, total].filter((n) => n >= 1 && n <= total))].sort((a, b) => a - b);
  const items = [];
  for (let i = 0; i < picked.length; i += 1) {
    if (i > 0) {
      const gap = picked[i] - picked[i - 1];
      if (gap === 2) items.push(picked[i - 1] + 1);
      else if (gap > 2) items.push('…');
    }
    items.push(picked[i]);
  }
  return items;
}

// 操作记录分页：默认每页 50 条，HTTP 层严格白名单 20/50/100/200
export const ADMIN_AUDIT_PAGE_SIZES = [20, 50, 100, 200];
export const ADMIN_AUDIT_DEFAULT_PAGE_SIZE = 50;
const ADMIN_AUDIT_PAGE_SIZE_STRINGS = new Set(ADMIN_AUDIT_PAGE_SIZES.map(String));

export function normalizeAdminAuditPageSize(v) {
  if (typeof v === 'number') {
    return Number.isInteger(v) && ADMIN_AUDIT_PAGE_SIZES.includes(v) ? v : ADMIN_AUDIT_DEFAULT_PAGE_SIZE;
  }
  if (typeof v === 'string') {
    if (v.length > 32) return ADMIN_AUDIT_DEFAULT_PAGE_SIZE;
    const trimmed = v.trim();
    return ADMIN_AUDIT_PAGE_SIZE_STRINGS.has(trimmed) ? Number(trimmed) : ADMIN_AUDIT_DEFAULT_PAGE_SIZE;
  }
  return ADMIN_AUDIT_DEFAULT_PAGE_SIZE;
}

// 页码只接受严格十进制正整数，第 1 页省略 page，避免 '0x10' / '1e2' 等宽松值进入 URL
function auditPageParam(page) {
  if (typeof page === 'number') {
    return Number.isSafeInteger(page) && page > 1 ? page : null;
  }
  if (typeof page === 'string') {
    if (page.length > 32) return null;
    const trimmed = page.trim();
    if (!/^[1-9]\d{0,14}$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return n > 1 ? n : null;
  }
  return null;
}

export function adminAuditUrl({ page, pageSize } = {}) {
  const p = new URLSearchParams();
  const size = normalizeAdminAuditPageSize(pageSize);
  if (size !== ADMIN_AUDIT_DEFAULT_PAGE_SIZE) p.set('pageSize', String(size));
  const n = auditPageParam(page);
  if (n) p.set('page', String(n));
  const qs = p.toString();
  return qs ? `/admin/audit?${qs}` : '/admin/audit';
}

const REPORT_TABS = [
  ['list', '/admin', '报告列表'],
  ['drafts', '/admin/drafts', '待审核'],
  ['upload', '/admin/upload', '上传报告'],
  ['groups', '/admin/groups', '关联分组'],
  ['categories', '/admin/categories', '报告类型'],
  ['rescan', '/admin/rescan', '全量脱敏复查'],
  ['history', '/admin/history', '更新历史识别'],
];

export function reportTabs(active, draftCount = 0) {
  const draftBadge = draftCount ? html`<span class="badge warn">${draftCount}<span class="visually-hidden"> 篇</span></span>` : '';
  return html`<nav class="briefing-admin-tabs" aria-label="报告管理">${REPORT_TABS.map(([key, href, label]) =>
    html`<a class="btn" href="${href}" ${active === key ? raw('aria-current="page"') : ''}>${label}${key === 'drafts' ? draftBadge : ''}</a>`
  )}</nav>`;
}

const SETTINGS_TABS = [
  ['general', '/admin/settings', '系统设置'],
  ['tokens', '/admin/tokens', '发布令牌'],
];

function settingsTabs(active) {
  return html`<nav class="briefing-admin-tabs" aria-label="设置管理">${SETTINGS_TABS.map(([key, href, label]) =>
    html`<a class="btn" href="${href}" ${active === key ? raw('aria-current="page"') : ''}>${label}</a>`
  )}</nav>`;
}

const csrfField = (t) => html`<input type="hidden" name="_csrf" value="${t}">`;

function statusBadge(s) {
  const cls = s === 'published' ? 'ok' : s === 'unpublished' ? 'warn' : 'off';
  return html`<span class="badge ${cls}">${STATUS_LABEL[s] || s}</span>`;
}

function actionBadge(a) {
  return html`<span class="badge act-${a}">${ACTION_LABEL[a] || a}</span>`;
}

// 二次确认按钮：第一次点击变为确认态，4 秒内再次点击才提交（不使用浏览器原生弹窗）
function confirmBtn(label, confirmLabel, cls = 'btn sm danger') {
  return html`<button type="submit" class="${cls}" data-confirm="${confirmLabel}">${label}</button>`;
}

function postForm(action, csrf, inner, cls = 'inline') {
  return html`<form method="post" action="${action}" class="${cls}">${csrfField(csrf)}${inner}</form>`;
}

// 报告列表页状态列微型徽章：当有活跃或待更新的审议议题时展示
function reviewStatusBadge(review) {
  if (!review) return '';
  if (['queued', 'discussing'].includes(review.status)) {
    return html` <a class="badge ok" href="/admin/topics/${review.id}" title="审议研讨进行中">审议中</a>`;
  }
  if (review.status === 'completed' && !review.report_id) {
    return html` <a class="badge warn" href="/admin/topics/${review.id}" title="审议已通过，等待审核终稿并更新版本">待更新版本</a>`;
  }
  return '';
}

// 报告详情页操作栏发起审议按钮：当没有活跃审议时允许提交
function reviewAction(report, review) {
  const waiting = review && (['queued', 'discussing'].includes(review.status) || (review.status === 'completed' && !review.report_id));
  if (waiting) return '';
  const label = review && review.status === 'completed' ? '再次提交审议' : '提交审议';
  return html`<a class="btn" href="/admin/reports/${report.id}/review">${label}</a>`;
}

// 报告详情页顶部横幅：针对进行中与待更新审议的引导提示
function reviewBanner(review) {
  if (!review) return '';
  if (['queued', 'discussing'].includes(review.status)) {
    return html`<div class="flash">当前报告正在进行多轮审议研讨，<a href="/admin/topics/${review.id}">查看实时审议进度与日志（议题 #${review.id}）</a>。</div>`;
  }
  if (review.status === 'completed' && !review.report_id) {
    return html`<div class="flash warn">审议议题 #${review.id} 已通过，<a href="/admin/topics/${review.id}">前往审核终稿并更新版本</a>。</div>`;
  }
  return '';
}

// 导航角标：待审稿数、待审批议题数
function navBadge(k, draftCount, topicCount, briefingCount) {
  if (k === 'reports' && draftCount) {
    return html`<span class="badge warn" title="有 ${draftCount} 篇待审核稿件">${draftCount}<span class="visually-hidden"> 篇待审核</span></span>`;
  }
  if (k === 'topics' && topicCount) return html`<span class="badge warn">${topicCount}</span>`;
  if (k === 'briefings' && briefingCount) return html`<span class="badge warn">${briefingCount}</span>`;
  return '';
}

export function adminLayout({ title, body, nav, csrf, flash, assetVer, draftCount = 0, topicCount = 0, briefingCount = 0 }) {
  const v = assetVer || '1';
  return html`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>${title} | 后台 | ${config.siteTitle}</title>
<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
<script src="/static/js/theme-init.js?v=${v}"></script>
<link rel="stylesheet" href="/static/css/site.css?v=${v}">
<link rel="stylesheet" href="/static/css/admin.css?v=${v}">
</head>
<body class="is-admin">
<header class="topbar">
  <div class="wrap">
    ${brand('/admin', '后台')}
    <span class="spacer"></span>
    <a class="btn hide-sm" href="/" target="_blank" rel="noopener">查看站点</a>
    ${csrf ? postForm('/admin/logout', csrf, html`<button class="btn" type="submit">退出</button>`) : ''}
    ${themeToggle()}
  </div>
</header>
${nav ? html`<nav class="admin-nav" aria-label="后台导航"><div class="wrap">
  ${NAV.map(([k, href, label]) => html`<a href="${href}" ${k === nav ? raw('aria-current="page"') : ''}>${label}${navBadge(k, draftCount, topicCount, briefingCount)}</a>`)}
</div></nav><details class="admin-menu"><summary>后台菜单 <strong>${NAV.find(([k]) => k === nav)?.[2] || '报告'}</strong></summary>
  <nav aria-label="后台功能菜单">${NAV_GROUPS.map(([heading, links]) => html`<div class="admin-menu-group"><h2>${heading}</h2>
    ${links.map(([k, href, label]) => html`<a href="${href}" ${k === nav ? raw('aria-current="page"') : ''}>${label}${navBadge(k, draftCount, topicCount, briefingCount)}</a>`)}</div>`)}</nav>
</details>` : ''}
<main class="admin-main"><div class="wrap">
  ${flash ? html`<div class="flash ${flash.type || ''}" role="status">${flash.text}</div>` : ''}
  ${body}
</div></main>
<script src="/static/js/site.js?v=${v}" defer></script>
<script src="/static/js/admin.js?v=${v}" defer></script>
</body>
</html>`;
}

// ---------- 登录 ----------
export function loginPage({ error, next, totp = false, assetVer }) {
  const body = html`<div class="narrow" style="margin-top:40px">
    <h1>登录后台</h1>
    <p>管理报告的上架、版本与脱敏规则。</p>
    ${error ? html`<div class="error-msg" role="alert">${error}</div>` : ''}
    <form method="post" action="/admin/login">
      <input type="hidden" name="next" value="${next || ''}">
      <div class="field"><label for="u">用户名</label><input id="u" name="username" autocomplete="username" required autofocus></div>
      <div class="field"><label for="p">密码</label><input id="p" name="password" type="password" autocomplete="current-password" required></div>
      ${totp ? html`<div class="field"><label for="c">验证码</label><input id="c" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required placeholder="验证器应用中的 6 位数字"></div>` : ''}
      <button class="btn primary" type="submit">登录</button>
    </form>
  </div>`;
  return adminLayout({ title: '登录', body, assetVer });
}

// ---------- 两步验证设置 ----------
export function totpSetupPage({ secret, uri, error, csrf, ...rest }) {
  const grouped = secret.replace(/(.{4})/g, '$1 ').trim();
  const body = html`
  ${settingsTabs('general')}
  <div class="page-head"><div><h1>启用两步验证</h1><p>用手机上的验证器应用添加账户，再输入它显示的 6 位验证码完成启用。</p></div></div>
  <section class="panel">
    ${error ? html`<div class="flash error" role="alert">${error}</div>` : ''}
    <h2>第 1 步：在验证器应用中添加账户</h2>
    <div class="totp-setup">
      <figure class="totp-qr">
        ${raw(qrSvg(uri, { size: 200, label: '两步验证密钥二维码，请用验证器应用扫描' }))}
        <figcaption>用验证器应用扫描</figcaption>
      </figure>
      <div class="totp-manual">
        <p class="desc">打开 Google Authenticator、Microsoft Authenticator、1Password 等验证器应用，选择“扫描二维码”添加账户。</p>
        <p class="desc">无法扫码时，选择“手动输入密钥”，账户名任意，密钥如下（基于时间，6 位，30 秒）：</p>
        <div class="token-once" style="font-size:1.1rem;letter-spacing:.08em">${grouped}</div>
        <details class="totp-uri"><summary>显示导入链接</summary><div class="token-once">${uri}</div></details>
      </div>
    </div>
    <h2 style="margin-top:24px">第 2 步：输入验证码确认</h2>
    <form class="form-actions" method="post" action="/admin/settings/2fa/confirm">
      ${csrfField(csrf)}
      <input class="input" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required placeholder="6 位验证码" style="width:auto;flex:0 1 180px" aria-label="验证码" autofocus>
      <button class="btn primary" type="submit">确认启用</button>
      <a class="btn" href="/admin/settings#security">取消</a>
    </form>
    <p class="desc" style="margin-top:16px">二维码与密钥只显示在此页面，请勿截图外传。手机丢失时，可在服务器上执行 <code class="inline">docker compose exec app node src/tasks.js disable-2fa</code> 停用。</p>
  </section>`;
  return adminLayout({ title: '启用两步验证', body, nav: 'settings', csrf, ...rest });
}

// ---------- 报告列表 ----------
export function dashboardPage({ list, stats, filter, q, csrf, draftCount = 0, assetVer, ...rest }) {
  const tabs = [['', '全部'], ['published', '已上架'], ['unpublished', '已下架'], ['draft', '未上架']];
  const pendingDrafts = draftCount || stats?.drafts || 0;
  const pageSize = normalizeAdminReportPageSize(list.pageSize);
  const pageNumbers = list.pages > 1 ? reportPageNumbers(list.page, list.pages) : [];
  const hasActions = !!(stats?.taggable || stats?.untaggedUnmatched?.length);
  const returnTo = adminReportsUrl({ status: filter, q, page: list.page, pageSize });
  const body = html`
  ${reportTabs('list', pendingDrafts)}
  <div class="page-head">
    <div><h1>报告</h1><p>上架后读者可见；每次上传新内容会自动归档旧版本。</p></div>
    ${hasActions ? html`<div class="actions">
      ${stats.taggable ? postForm('/admin/reports/auto-tag', csrf, html`<button class="btn" type="submit" title="按正文内容为没有标签的报告补充建议标签">为 ${stats.taggable} 篇无标签报告补充标签</button>`) : ''}
      ${stats.untaggedUnmatched?.length ? html`<span class="desc">${stats.untaggedUnmatched.length} 篇无标签报告未匹配到内置词表，请手动补充：${stats.untaggedUnmatched.slice(0, 3).map((r, i) => html`${i ? '、' : ''}<a href="/admin/reports/${r.id}">${r.title}</a>`)}${stats.untaggedUnmatched.length > 3 ? ` 等 ${stats.untaggedUnmatched.length} 篇` : ''}</span>` : ''}
    </div>` : ''}
  </div>
  <div class="stats">
    <div class="stat"><b>${stats.reports}</b><span>报告总数</span></div>
    <div class="stat"><b>${stats.published}</b><span>已上架</span></div>
    <div class="stat"><b>${stats.versions}</b><span>版本总数</span></div>
    <div class="stat"><a href="/admin/drafts"><b>${stats.drafts}</b><span>待审核</span></a></div>
  </div>
  <div class="controls" style="border-top-width:1px;margin-bottom:16px">
    <nav class="seg" aria-label="按状态筛选">${tabs.map(([k, l]) => html`<a href="${adminReportsUrl({ status: k, q, pageSize })}" aria-current="${(filter || '') === k ? 'true' : 'false'}">${l}</a>`)}</nav>
    <form class="search" method="get" action="/admin">
      ${filter ? html`<input type="hidden" name="status" value="${filter}">` : ''}
      ${pageSize !== ADMIN_REPORT_DEFAULT_PAGE_SIZE ? html`<input type="hidden" name="pageSize" value="${pageSize}">` : ''}
      <input name="q" type="search" value="${q || ''}" placeholder="搜索标题或正文" aria-label="搜索报告">
      <button type="submit">搜索</button>
    </form>
  </div>
  ${list.rows.length ? html`<div class="tbl-wrap"><table class="tbl">
    <thead><tr><th>报告</th><th>状态</th><th>分类</th><th class="num">文档版本</th><th class="num">站内版本</th><th>最近更新</th><th>操作</th></tr></thead>
    <tbody>
    ${list.rows.map((r) => {
      const hot = isHotReport(r);
      return html`<tr>
      <td class="title-cell"><a href="/admin/reports/${r.id}">${r.title}</a>${reportBadges(r, { assetVer, compact: true })}
        <span class="sub">/r/${r.slug}${r.short_code ? ` · 短链接 /s/${r.short_code}` : ''}${r.visibility === 'private' ? '（私密）' : ''}${r.pinned ? '（置顶）' : ''}</span></td>
      <td>${statusBadge(r.status)}${r.staged_seq ? html` <span class="badge warn" title="有未上线的暂存版本">暂存 r${r.staged_seq}</span>` : ''}${reviewStatusBadge(r.review)}</td>
      <td class="nowrap">${catName(r.category)}</td>
      <td class="num">${r.cur_label || '—'}</td>
      <td class="num">r${r.cur_seq || 0} / ${r.version_count}</td>
      <td class="nowrap">${dateTime(r.updated_at)}</td>
      <td><div class="row-actions">
        <a class="btn sm" href="/r/${encodeURIComponent(r.slug)}" target="_blank" rel="noopener">查看</a>
        ${r.status === 'published'
          ? postForm(`/admin/reports/${r.id}/status`, csrf, html`<input type="hidden" name="status" value="unpublished"><button class="btn sm" type="submit">下架</button>`)
          : postForm(`/admin/reports/${r.id}/status`, csrf, html`<input type="hidden" name="status" value="published"><button class="btn sm primary" type="submit">上架</button>`)}
        ${r.status === 'published'
          ? postForm(`/admin/reports/${r.id}/hot`, csrf, html`<input type="hidden" name="hot" value="${hot ? '0' : '1'}"><input type="hidden" name="returnTo" value="${returnTo}"><button class="btn sm" type="submit">${hot ? '取消热点' : '标热点'}</button>`)
          : ''}
      </div></td>
    </tr>`;
    })}
    </tbody></table></div>
    ${list.total > 0 ? html`<div class="admin-pager">
      <div class="page-size" role="group" aria-labelledby="report-page-size-label">
        <span id="report-page-size-label">每页</span>
        ${ADMIN_REPORT_PAGE_SIZES.map((n) => html`<a href="${adminReportsUrl({ status: filter, q, pageSize: n })}" ${n === pageSize ? raw('aria-current="true"') : ''} aria-label="每页 ${n} 篇">${n}</a>`)}
      </div>
      <span class="pager-meta">第 ${list.page} / ${list.pages} 页，共 ${list.total} 篇</span>
      ${list.pages > 1 ? html`<nav class="pager-nav" aria-label="报告列表分页">
        ${list.page > 1 ? html`<a class="pager-btn" href="${adminReportsUrl({ status: filter, q, page: list.page - 1, pageSize })}">上一页</a>` : ''}
        ${pageNumbers.map((p) => p === '…'
          ? html`<span class="pager-gap" aria-hidden="true">…</span>`
          : html`<a class="pager-num" href="${adminReportsUrl({ status: filter, q, page: p, pageSize })}" ${p === list.page ? raw('aria-current="page"') : ''} aria-label="第 ${p} 页">${p}</a>`)}
        ${list.page < list.pages ? html`<a class="pager-btn" href="${adminReportsUrl({ status: filter, q, page: list.page + 1, pageSize })}">下一页</a>` : ''}
      </nav>` : ''}
    </div>` : ''}`
    : html`<div class="panel empty"><strong>${q || filter ? '没有符合条件的报告' : '还没有报告'}</strong>${q || filter ? '' : html`<a href="/admin/upload">上传第一篇报告</a>，或用本地命令 <code class="inline">publish.sh</code> 发布。`}</div>`}`;
  return adminLayout({ title: '报告', body, nav: 'reports', csrf, draftCount: pendingDrafts, assetVer, ...rest });
}

// ---------- 上传 ----------
export function uploadPage({ csrf, reports, target, maxMB, inlineImages = null, draftCount = 0, ...rest }) {
  const body = html`
  ${reportTabs('upload', draftCount)}
  <div class="page-head"><div><h1>上传报告</h1><p>支持 Markdown（.md）。上传后先进入敏感信息审核，确认后才会生成版本。</p></div></div>
  <form class="panel" method="post" action="/admin/upload" enctype="multipart/form-data" data-upload-form>
    ${csrfField(csrf)}
    <label class="dropzone" data-dropzone>
      <strong>拖入 Markdown 文件，或点击选择</strong>
      <span>可一次选择多个文件，单个不超过 ${maxMB} MB。同名报告（忽略文件名中的版本号）会自动识别为新版本。</span>
      <input type="file" name="files" accept=".md,.markdown,text/markdown,text/plain" multiple class="visually-hidden" data-file-input>
    </label>
    ${inlineImages ? html`<p class="hint" style="margin:10px 0 0">支持内联 <code class="inline">data:</code> 图片（PNG/JPEG/WebP/GIF）：单张最多 ${inlineImages.maxImageKB} KB，含图文档最多 ${inlineImages.maxDocKB} KB${inlineImages.enabled ? '' : '；当前内联图片功能已停用'}。仅后台上传/粘贴入口接受内联图片。</p>` : ''}
    <ul class="file-list" data-file-list></ul>
    <div class="grid-2" style="margin-top:16px">
      <div class="field"><label for="category">分类</label>
        <select id="category" name="category">
          <option value="">自动（沿用已有报告，新报告为“技术研究”）</option>
          ${categories().map((c) => html`<option value="${c.key}">${c.name}</option>`)}
        </select></div>
      <div class="field"><label for="target">归入报告</label>
        <select id="target" name="target">
          <option value="">自动识别</option>
          <option value="new">作为新报告</option>
          ${reports.map((r) => html`<option value="${r.id}" ${String(target) === String(r.id) ? raw('selected') : ''}>更新：${r.title}</option>`)}
        </select>
        <span class="hint">多文件上传时，指定报告只对第一个文件生效。</span></div>
      <div class="field"><label for="tags">标签</label><input id="tags" name="tags" placeholder="用逗号分隔，留空则沿用"></div>
    </div>
    <details class="fold"><summary>或直接粘贴 Markdown</summary>
      <div class="field"><label for="paste-name">文件名</label><input id="paste-name" name="paste_name" placeholder="例如：某某分析报告-v1.0.md"></div>
      <div class="field"><label for="paste">内容</label><textarea id="paste" name="paste" class="editor" style="min-height:220px"></textarea></div>
    </details>
    <div class="form-actions"><button class="btn primary" type="submit">上传并检查</button></div>
  </form>`;
  return adminLayout({ title: '上传报告', body, nav: 'reports', csrf, draftCount, ...rest });
}

// ---------- 待审列表 ----------
export function draftsPage({ drafts, csrf, draftCount = 0, ...rest }) {
  const pendingDrafts = draftCount || drafts.length;
  const body = html`
  ${reportTabs('drafts', pendingDrafts)}
  <div class="page-head"><div><h1>待审核</h1><p>待审稿保存原文，提交或丢弃后删除；${config.draftTtlDays} 天未处理的会自动清理。</p></div></div>
  ${drafts.length ? html`<div class="tbl-wrap"><table class="tbl">
    <thead><tr><th>文件</th><th>归入</th><th>来源</th><th>上传时间</th><th>操作</th></tr></thead>
    <tbody>${drafts.map((d) => html`<tr>
      <td class="title-cell"><a href="/admin/drafts/${d.id}">${d.meta.title}</a><span class="sub">${d.source_name || '粘贴内容'}${d.meta.label ? `，${d.meta.label}` : ''}</span></td>
      <td>${d.target ? html`更新 <a href="/admin/reports/${d.target.id}">${d.target.title}</a>` : html`<span class="badge">新报告</span>`}</td>
      <td class="nowrap">${d.origin === 'api' ? `命令行（${d.created_by || ''}）` : d.origin === 'topic' ? html`<a href="/admin/topics/${d.meta.topicId}">议题讨论</a>` : '后台上传'}</td>
      <td class="nowrap">${dateTime(d.created_at)}</td>
      <td><div class="row-actions"><a class="btn sm primary" href="/admin/drafts/${d.id}">审核</a>
        ${postForm(`/admin/drafts/${d.id}/discard`, csrf, confirmBtn('丢弃', '确认丢弃'))}</div></td>
    </tr>`)}</tbody></table></div>`
    : html`<div class="panel empty"><strong>没有待审核的稿件</strong>上传的报告检查通过后会直接出现在报告列表。</div>`}`;
  return adminLayout({ title: '待审核', body, nav: 'reports', csrf, draftCount: pendingDrafts, ...rest });
}

// ---------- 审核页 ----------
export function draftReviewPage({ draft, reports, subscribers = 0, csrf, draftCount = 0, ...rest }) {
  const { meta, scan, target } = draft;
  const hits = scan.hits;
  const s = scan.summary;
  const rulesInHits = [...new Set(hits.map((h) => h.ruleName))];
  const isNew = !target;
  const isInterpretation = meta.topicKind === 'interpretation' && meta.topicId;
  const fenceCheck = isInterpretation ? analyzeFencePairs(draft.raw) : null;
  // 提交方式默认值：再审议终稿与暂存版本的修改默认暂存，其他默认立即生效
  const stageDefault = !!(meta.reportReview || meta.stage);
  const body = html`
  ${reportTabs('drafts', draftCount)}
  <div class="page-head">
    <div><h1>审核：${meta.title}</h1>
      <p>${draft.source_name || '粘贴内容'}${meta.label ? `，文档版本 ${meta.label}` : ''}${meta.docDate ? `，文档日期 ${meta.docDate}` : ''}。
      ${target ? html`将作为 <a href="/admin/reports/${target.id}">${target.title}</a> 的新版本（当前 ${target.cur_label || ''} r${target.cur_seq || 0}）。` : meta.reportReview ? '原报告已删除，不能更新版本。' : '将创建新报告。'}
      ${meta.topicId ? (isInterpretation
        ? html`这是<a href="/admin/topics/${meta.topicId}">科技资讯翻译解读</a>的成稿，提交后创建新报告并关联任务；转载来源与原文链接已随任务冻结。`
        : html`这是<a href="/admin/topics/${meta.topicId}">议题讨论</a>的终稿，${meta.reportReview ? '审议已通过，提交后更新原报告；原报告版本变更后须重新审议。' : '提交后与议题关联。'}`) : ''}
      ${meta.stageOf ? '这是暂存版本的修改稿，可在下方编辑原文后重新检查，再次暂存或直接上线。' : ''}
      ${target && target.staged_seq ? html`该报告已有暂存版本 r${target.staged_seq}，再次暂存会取代它（原暂存版本转为归档）。` : ''}</p></div>
    <div class="actions">
      <a class="btn" href="/admin/drafts/${draft.id}/preview" target="_blank" rel="noopener">预览（按默认处置）</a>
      ${postForm(`/admin/drafts/${draft.id}/discard`, csrf, confirmBtn('丢弃', '确认丢弃', 'btn danger'))}
    </div>
  </div>

  ${isInterpretation ? html`<section class="panel">
    <h2>围栏配对检查</h2>
    <p class="desc">en/zh 围栏：${fenceCheck.en_fences} / ${fenceCheck.zh_fences}，配对 ${fenceCheck.pairs} 对，未配对 ${fenceCheck.unpaired} 对${fenceCheck.strictly_alternating ? '，严格交替' : '，未严格交替'}。</p>
    ${fenceCheck.unpaired > 0 || !fenceCheck.strictly_alternating ? html`<div class="flash warn">存在未配对或未严格交替的双语围栏，请核对后决定是否上架。</div>` : ''}
    ${meta.interpretationSourceUrlNorm ? html`<p class="desc">原文来源键：<code class="inline">${meta.interpretationSourceUrlNorm}</code></p>` : ''}
  </section>` : ''}

  <form method="post" action="/admin/drafts/${draft.id}/commit" data-review-form>
    ${csrfField(csrf)}
    <section class="panel">
      <h2>敏感信息检查</h2>
      ${hits.length ? html`
        <p class="desc">共 ${s.total} 处命中。“自动脱敏”和“人工确认”默认替换，“仅提示”默认保留。选择“白名单”会保留原文，并把该内容加入白名单，以后不再提示。</p>
        <div class="scan-summary">
          ${s.byAction.mask ? html`<span class="badge act-mask">自动脱敏 ${s.byAction.mask}</span>` : ''}
          ${s.byAction.block ? html`<span class="badge act-block">人工确认 ${s.byAction.block}</span>` : ''}
          ${s.byAction.warn ? html`<span class="badge act-warn">仅提示 ${s.byAction.warn}</span>` : ''}
          ${Object.entries(s.byRule).map(([k, n]) => html`<span class="badge">${k} ${n}</span>`)}
        </div>
        ${scan.truncated ? html`<div class="flash warn" style="margin-top:12px">命中过多，已截断显示。建议检查规则是否过宽。</div>` : ''}
        <div class="rule-bulk" style="margin-top:16px">
          <span class="muted">批量处置：</span>
          <select data-bulk-rule aria-label="选择规则">
            <option value="*">全部命中</option>
            ${rulesInHits.map((r) => html`<option value="${r}">${r}</option>`)}
          </select>
          <button type="button" class="btn sm" data-bulk="mask">全部脱敏</button>
          <button type="button" class="btn sm" data-bulk="keep">全部保留</button>
        </div>
        <div class="tbl-wrap"><table class="tbl hits">
          <thead><tr><th class="num">行</th><th>规则</th><th>上下文</th><th>替换为</th><th>处置</th></tr></thead>
          <tbody>${hits.map((h) => {
            const def = h.action === 'warn' ? 'keep' : 'mask';
            return html`<tr data-rule="${h.ruleName}">
              <td class="num">${h.line}</td>
              <td class="nowrap">${h.ruleName}<br>${actionBadge(h.action)}</td>
              <td><div class="ctx">${h.before}<mark>${h.text}</mark>${h.after}</div></td>
              <td><div class="rep">${h.replacement}</div></td>
              <td><div class="decide" role="radiogroup" aria-label="第 ${h.line} 行处置">
                <label><input type="radio" name="d:${h.fp}" value="mask" ${def === 'mask' ? raw('checked') : ''}><span>脱敏</span></label>
                <label><input type="radio" name="d:${h.fp}" value="keep" ${def === 'keep' ? raw('checked') : ''}><span>保留</span></label>
                <label><input type="radio" name="d:${h.fp}" value="allow"><span>白名单</span></label>
              </div></td>
            </tr>`;
          })}</tbody></table></div>`
        : html`<p class="desc" style="margin:0">未发现敏感信息。</p>`}
    </section>

    <section class="panel">
      <h2>报告信息</h2>
      <p class="desc">已按正文自动识别，可以修改。</p>
      <div class="grid-2">
        <div class="field"><label for="title">标题</label><input id="title" name="title" value="${meta.title}" required maxlength="200"></div>
        <div class="field"><label for="target">归入报告</label>
          ${meta.reportReview || meta.stageOf ? html`<input type="hidden" name="target" value="${draft.target_report_id}" data-published="${target?.status === 'published' ? '1' : '0'}"><input id="target" value="更新：${target?.title || '原报告已删除'}" readonly>`
            : isInterpretation ? html`<input type="hidden" name="target" value="new"><input id="target" value="作为新报告（科技资讯翻译解读固定新建）" readonly>`
            : html`
          <select id="target" name="target">
            <option value="new" ${isNew ? raw('selected') : ''}>作为新报告</option>
            ${reports.map((r) => html`<option value="${r.id}" data-published="${r.status === 'published' ? '1' : '0'}" ${target && target.id === r.id ? raw('selected') : ''}>更新：${r.title}</option>`)}
          </select>`}</div>
        <div class="field"><label for="category">分类</label>
          <select id="category" name="category">
            ${categories().map((c) => html`<option value="${c.key}" ${meta.category === c.key ? raw('selected') : ''}>${c.name}</option>`)}
          </select></div>
        <div class="field"><label for="tags">标签</label><input id="tags" name="tags" value="${meta.tags}" placeholder="用逗号分隔"></div>
        <div class="field" data-new-only><label for="slug">链接标识</label><input id="slug" name="slug" value="${meta.slug}" maxlength="80">
          <span class="hint">访问地址为 /r/链接标识；仅新报告生效。</span></div>
        <div class="field" data-new-only><label for="visibility">可见范围</label>
          <select id="visibility" name="visibility">
            <option value="public" ${meta.visibility !== 'private' ? raw('selected') : ''}>公开</option>
            <option value="private" ${meta.visibility === 'private' ? raw('selected') : ''}>私密（凭口令访问）</option>
          </select></div>
        <div class="field" data-new-only><label for="password">访问口令</label><input id="password" name="password" type="text" autocomplete="off" placeholder="私密报告必填，至少 8 位"></div>
        <div class="field"><label for="note">版本备注</label><input id="note" name="note" maxlength="200" placeholder="例如：第 4 轮复审定稿"></div>
      </div>
      <div class="field"><label for="summary">摘要</label><textarea id="summary" name="summary" maxlength="400">${meta.summary}</textarea></div>
      <fieldset class="field submit-mode" data-existing-only ${isNew ? raw('hidden disabled') : ''}><legend>提交方式</legend>
        <label class="check"><input type="radio" name="mode" value="live" ${stageDefault ? '' : raw('checked')}> 立即生效：新版本替换当前版本</label>
        <label class="check"><input type="radio" name="mode" value="stage" ${stageDefault ? raw('checked') : ''}> 暂存：当前版本与报告信息保持不变，上线前可预览、修改或再次审议</label>
      </fieldset>
      <div class="form-actions">
        <label class="check" data-publish-option ${target && (target.status === 'published' || stageDefault) ? raw('hidden') : ''}><input type="checkbox" name="publish" value="1" ${!target ? raw('checked') : ''}> 提交后上架</label>
        <span data-live-only ${stageDefault && target ? raw('hidden') : ''}>${subscribers
          ? html`<input type="hidden" name="notify_shown" value="1"><label class="check" title="取消勾选则本次新版本不发通知，已在排队的通知不受影响"><input type="checkbox" name="notify" value="1" ${meta.notify !== false ? raw('checked') : ''}> 通知订阅者（${subscribers} 人）</label>`
          : html`<label class="check muted" title="该报告暂无订阅者"><input type="checkbox" disabled> 通知订阅者（暂无订阅者）</label>`}</span>
        <button class="btn primary" type="submit">提交</button>
        <span class="muted" style="font-size:var(--fs-sm)" data-live-note ${target && target.status === 'published' && !stageDefault ? '' : raw('hidden')}>该报告已上架，立即生效时新版本马上对读者可见；不想马上公开请选择“暂存”。</span>
        <span class="muted" style="font-size:var(--fs-sm)" data-stage-note ${stageDefault && target ? '' : raw('hidden')}>暂存不改变上架状态，也不通知订阅者；上线时再选择。</span>
      </div>
    </section>
  </form>

  ${meta.reportReview ? '' : html`<section class="panel" id="edit">
    <details class="fold" ${meta.stageOf ? raw('open') : ''}><summary>编辑原文后重新检查</summary>
      <form method="post" action="/admin/drafts/${draft.id}/content" enctype="multipart/form-data">
        ${csrfField(csrf)}
        <textarea name="raw" class="editor" spellcheck="false" aria-label="Markdown 原文">${draft.raw}</textarea>
        <div class="form-actions"><button class="btn" type="submit">保存并重新检查</button></div>
      </form>
    </details>
  </section>`}`;
  return adminLayout({ title: '审核', body, nav: 'reports', csrf, draftCount, ...rest });
}

// ---------- 报告详情 ----------
// 暂存版本面板：预览、对比、修改、再次审议、上线与丢弃
function stagedPanel(report, versions, subscribers, csrf) {
  const v = versions.find((x) => x.staged);
  if (!v) return '';
  const base = `/r/${encodeURIComponent(report.slug)}`;
  const meta = (() => { try { return JSON.parse(v.staged_meta || '{}') || {}; } catch { return {}; } })();
  const changes = [
    meta.title && meta.title !== report.title ? html`标题改为“${meta.title}”` : '',
    meta.summary !== undefined && meta.summary !== report.summary ? '摘要更新' : '',
    meta.category && meta.category !== report.category ? html`分类改为${catName(meta.category)}` : '',
    meta.tags !== undefined && meta.tags !== report.tags ? html`标签改为“${meta.tags || '无'}”` : '',
  ].filter(Boolean);
  const older = report.cur_seq && v.seq < report.cur_seq;
  const active = subscribers?.stats?.active || 0;
  return html`<section class="panel staged-panel">
    <h2>暂存版本 r${v.seq}${v.label ? ` · ${v.label}` : ''}<span class="badge warn">未上线</span></h2>
    <p class="desc">暂存于 ${dateTime(v.created_at)}${v.created_by ? `（${v.created_by}）` : ''}${v.note ? `，备注：${v.note}` : ''}。读者仍看到当前版本 r${report.cur_seq || 0}；上线前可预览、修改或再次提交审议。
      ${changes.length ? html`上线时同时应用：${changes.map((c, i) => html`${i ? '；' : ''}${c}`)}。` : ''}</p>
    ${older ? html`<div class="flash warn">暂存后已有新版本 r${report.cur_seq} 上线，暂存版本不含其中的修改；上线会以暂存内容替换当前版本。</div>` : ''}
    <div class="row-actions">
      <a class="btn sm" href="${base}/v/${v.seq}" target="_blank" rel="noopener">预览</a>
      ${report.cur_seq ? html`<a class="btn sm" href="/admin/reports/${report.id}/diff?from=${report.cur_seq}&to=${v.seq}">与当前版本对比</a>` : ''}
      ${postForm(`/admin/versions/${v.id}/edit`, csrf, html`<button class="btn sm" type="submit">修改</button>`)}
      ${postForm(`/admin/versions/${v.id}/delete`, csrf, confirmBtn('丢弃', '确认丢弃'))}
    </div>
    <form method="post" action="/admin/versions/${v.id}/promote" class="form-actions">
      ${csrfField(csrf)}
      ${report.status === 'published' ? '' : html`<label class="check"><input type="checkbox" name="publish" value="1"> 同时上架</label>`}
      ${active ? html`<input type="hidden" name="notify_shown" value="1"><label class="check"><input type="checkbox" name="notify" value="1" ${v.notify ? raw('checked') : ''}> 通知订阅者（${active} 人）</label>` : ''}
      ${confirmBtn('上线', '确认上线', 'btn primary')}
      <span class="muted" style="font-size:var(--fs-sm)">${report.status === 'published' ? '上线后读者立即看到新内容，当前版本转为归档。' : '报告尚未上架：上线只替换当前版本，勾选“同时上架”才对读者公开。'}上线前按最新脱敏规则复查：有须人工确认的新命中时不上线，其余新命中自动脱敏。</span>
    </form>
  </section>`;
}

export function deepReviewPanel(report, versions, rows, paidKey, csrf, feedback = null) {
  if (!rows) return '';
  const base = `/admin/reports/${report.id}/deep-review`;
  const button = (row, action, label, confirm) => postForm(`${base}/${action}`, csrf,
    html`<input type="hidden" name="id" value="${row.id}">${confirm ? confirmBtn(label, confirm) : html`<button class="btn sm">${label}</button>`}`);
  const status = { estimated: '已预估', pending: '排队中', running: '评审中', submitting: '待确认', succeeded: '已完成', failed: '失败' };
  const quotaFeedback = feedback && feedback.action === 'quota' ? feedback : null;
  const panelFeedback = feedback && feedback.action !== 'quota' ? feedback : null;
  const roleOf = (item) => item.type === 'error' ? 'alert' : 'status';
  return html`<section class="panel" id="deep-review">
    <h2 tabindex="-1">Google Deep Review</h2>
    <p class="desc">预估与提交均会向 Google 上传所选版本全文（含私密内容）。请确认已获授权。提交可能计费${paidKey ? '，使用已配置的 Gemini 计费项目' : ''}，预估金额仅供参考。</p>
    <div class="deep-review-quota">
      ${postForm(base + '/quota', csrf, html`<button class="btn sm">查询滑动窗口额度</button>`)}
      ${quotaFeedback ? html`<div class="flash ${quotaFeedback.type || ''} deep-review-quota-result" data-deep-review-result tabindex="-1" role="${roleOf(quotaFeedback)}">${quotaFeedback.text}</div>` : ''}
    </div>
    <form method="post" action="${base}/estimate">${csrfField(csrf)}
      <input type="hidden" name="requestId" value="${randomUUID()}">
      <label>报告版本 <select name="version">${versions.map(v => html`<option value="${v.id}"${v.id === (report.staged_version_id || report.current_version_id) ? raw(' selected') : ''}>r${v.seq} ${v.label} ${v.staged ? '暂存' : v.id === report.current_version_id ? '当前' : '归档'}</option>`)}</select></label>
      <label>深度 <select name="topology">${topologies.map(t => html`<option${t === 'MID' ? raw(' selected') : ''}>${t}</option>`)}</select></label>
      <button class="btn" type="submit">预估费用</button>
      <button class="btn primary" type="submit" formaction="${base}/submit" data-confirm="确认外发并提交？">提交外审</button>
    </form>
    <div class="deep-review-feedback" data-deep-review-feedback>${panelFeedback ? html`<div class="flash ${panelFeedback.type || ''} deep-review-result" data-deep-review-result tabindex="-1" role="${roleOf(panelFeedback)}">${panelFeedback.text}</div>` : ''}</div>
    ${rows.length ? html`<p class="hint">清理或删除预估会移除共享远端文档及其全部远端评审，本地评审结果保留。</p>` : html`<p class="hint" data-deep-review-empty>暂无外审记录</p>`}
    ${rows.map(row => html`<div class="field" data-deep-review-row="${row.id}"><strong>#${row.id} · r${row.seq} · ${JSON.parse(row.run_config).topology} · ${status[row.status]}</strong>
      <span>${row.created_at} UTC ${row.estimate} ${row.error}</span>
      ${['pending', 'running'].includes(row.status) ? button(row, 'refresh', '刷新进度') : ''}
      ${row.status === 'submitting' ? button(row, 'recover', '用原请求恢复', '可能计费，确认恢复？') : ''}
      ${row.raw_text ? html`<details class="fold" data-deep-review-raw="${row.id}"><summary>查看外审原文</summary><pre class="pre-research-raw">${row.raw_text}</pre></details>` : ''}
      ${row.document_deleted_at ? '远端已清理' : ['estimated', 'succeeded', 'failed'].includes(row.status) ? button(row, 'clean', '清理远端文档', '确认清理？') : ''}
      ${row.status === 'estimated' || (row.status === 'failed' && !row.operation_name)
        ? button(row, 'discard', row.status === 'estimated' ? '删除预估并清理' : '删除失败记录并清理', '确认删除？') : ''}
    </div>`)}
  </section>`;
}

export function reportAdminPage({ report, review, versions, deepReviews, paidKey, groups = [], group = null, subscribers = null, csrf, draftCount = 0, cloudflare = null, flash = null, ...rest }) {
  const base = `/r/${encodeURIComponent(report.slug)}`;
  const cf = cloudflare || { enabled: true, configured: false };
  const cfLabel = cf.enabled === false ? '刷新 Cloudflare 缓存（已关闭）' : cf.configured ? '刷新 Cloudflare 缓存' : '刷新 Cloudflare 缓存（未配置）';
  // 仅当作用域匹配当前报告且 Deep Review 面板实际渲染时在面板内消费，其余情况保留为顶部全局 Flash。
  const deepReviewFlash = flash && (flash.scope === 'deep-review' || flash.scope === 'deep-review-quota')
    && flash.reportId === report.id && deepReviews
    ? {
      type: flash.type,
      text: flash.text,
      action: flash.scope === 'deep-review-quota' ? 'quota' : (flash.action || ''),
    } : null;
  const layoutFlash = deepReviewFlash ? null : flash;
  const body = html`
  ${reportTabs('list', draftCount)}
  <div class="page-head">
    <div><h1>${report.title}</h1>
      <p>${statusBadge(report.status)} ${report.visibility === 'private' ? html`<span class="badge warn">私密</span>` : ''}
        ${catName(report.category)}，${report.version_count} 个版本，创建于 ${day(report.created_at)}${report.published_at ? `，首次上架 ${day(report.published_at)}` : ''}</p></div>
    <div class="actions">
      <a class="btn" href="${base}" target="_blank" rel="noopener">查看</a>
      <a class="btn" href="/admin/upload?target=${report.id}">上传新版本</a>
      ${reviewAction(report, review)}
      ${report.status === 'published'
        ? postForm(`/admin/reports/${report.id}/status`, csrf, html`<input type="hidden" name="status" value="unpublished"><button class="btn" type="submit">下架</button>`)
        : postForm(`/admin/reports/${report.id}/status`, csrf, html`<input type="hidden" name="status" value="published"><button class="btn primary" type="submit">上架</button>`)}
      ${postForm(`/admin/reports/${report.id}/purge-cache`, csrf, html`<button class="btn" type="submit">${cfLabel}</button>`)}
    </div>
  </div>

  ${reviewBanner(review)}
  ${stagedPanel(report, versions, subscribers, csrf)}
  ${deepReviewPanel(report, versions, deepReviews, paidKey, csrf, deepReviewFlash)}

  <section class="panel">
    <h2>版本</h2>
    <p class="desc">上传新内容会生成新版本，旧版本自动归档；审核时也可选择暂存，暂存版本上线前不替换当前版本。归档版本默认不对读者公开，可逐个设为公开；恢复会以旧内容生成一个新版本。</p>
    <div class="tbl-wrap"><table class="tbl">
      <thead><tr><th>站内版本</th><th>文档版本</th><th>归档时间</th><th class="num">字数</th><th class="num">脱敏</th><th>备注</th><th>读者可见</th><th>操作</th></tr></thead>
      <tbody>${versions.map((v, i) => {
        const isCur = v.id === report.current_version_id;
        const prev = versions[i + 1];
        return html`<tr class="${isCur ? 'is-current' : v.staged ? 'is-staged' : ''}">
          <td class="nowrap"><b>r${v.seq}</b> ${isCur ? html`<span class="badge ok">当前</span>` : v.staged ? html`<span class="badge warn">暂存</span>` : ''}</td>
          <td class="nowrap">${v.label || '—'}${v.doc_date ? html`<span class="sub">${v.doc_date}</span>` : ''}</td>
          <td class="nowrap">${dateTime(v.created_at)}<span class="sub">${v.created_by || ''}</span></td>
          <td class="num">${fmtWords(v.words)}</td>
          <td class="num">${v.redactions || 0}</td>
          <td>${v.note || ''}<span class="sub">${v.source_name || ''}</span>${review && review.status === 'completed' && ((review.report_version_id && review.report_version_id === v.id) || (!review.report_version_id && isCur && review.report_id === report.id)) ? html`<span class="sub">由 <a href="/admin/topics/${review.id}">议题 #${review.id}</a> 审议更新</span>` : ''}</td>
          <td>${isCur ? html`<span class="muted">当前版本始终随报告可见</span>` : v.staged ? html`<span class="muted">上线前不对读者公开</span>` : postForm(`/admin/versions/${v.id}/visibility`, csrf,
            html`<input type="hidden" name="visible" value="${v.public_visible ? '0' : '1'}"><button class="btn sm" type="submit" title="点击切换">${v.public_visible ? '已公开' : '未公开'}</button>`)}</td>
          <td><div class="row-actions">
            <a class="btn sm" href="${base}/v/${v.seq}" target="_blank" rel="noopener">查看</a>
            ${prev ? html`<a class="btn sm" href="/admin/reports/${report.id}/diff?from=${prev.seq}&to=${v.seq}">与上一版对比</a>` : ''}
            ${!isCur && !v.staged ? postForm(`/admin/versions/${v.id}/restore`, csrf, confirmBtn('恢复', '确认恢复', 'btn sm')) : ''}
            ${!isCur ? postForm(`/admin/versions/${v.id}/delete`, csrf, v.staged ? confirmBtn('丢弃', '确认丢弃') : confirmBtn('删除', '确认删除')) : ''}
          </div></td>
        </tr>`;
      })}</tbody></table></div>
    ${versions.length > 1 ? html`<form method="get" action="/admin/reports/${report.id}/diff" class="form-actions" style="margin-top:12px">
      <span class="muted" style="font-size:var(--fs-sm)">任选两版对比：</span>
      <select name="from" class="ver-select" aria-label="旧版本">${versions.map((v, i) => html`<option value="${v.seq}" ${i === 1 ? raw('selected') : ''}>r${v.seq} ${v.label || ''}</option>`)}</select>
      <select name="to" class="ver-select" aria-label="新版本">${versions.map((v, i) => html`<option value="${v.seq}" ${i === 0 ? raw('selected') : ''}>r${v.seq} ${v.label || ''}</option>`)}</select>
      <button class="btn sm" type="submit">对比</button>
    </form>` : ''}
  </section>

  <form class="panel" method="post" action="/admin/reports/${report.id}">
    ${csrfField(csrf)}
    <h2>报告信息</h2>
    <p class="desc">修改标题、摘要和访问方式。上传新版本时，标题和摘要会按新正文刷新。</p>
    <div class="grid-2">
      <div class="field"><label for="title">标题</label><input id="title" name="title" value="${report.title}" required maxlength="200"></div>
      <div class="field"><label for="slug">链接标识</label><input id="slug" name="slug" value="${report.slug}" maxlength="80"><span class="hint">修改后旧链接失效，短链接不受影响。</span></div>
      ${report.short_code ? html`<div class="field"><label for="short-url">短链接</label><input id="short-url" value="${shortUrl(report.short_code)}" readonly><span class="hint">固定不变，始终跳到报告当前地址；报告未上架时读者打开显示“页面不存在”。</span></div>` : ''}
      <div class="field"><label for="category">分类</label>
        <select id="category" name="category">${categories().map((c) => html`<option value="${c.key}" ${report.category === c.key ? raw('selected') : ''}>${c.name}</option>`)}</select></div>
      <div class="field"><label for="tags">标签</label><input id="tags" name="tags" value="${report.tags}" placeholder="用逗号分隔"></div>
      <div class="field"><label for="visibility">可见范围</label>
        <select id="visibility" name="visibility">
          <option value="public" ${report.visibility === 'public' ? raw('selected') : ''}>公开</option>
          <option value="private" ${report.visibility === 'private' ? raw('selected') : ''}>私密（凭口令访问，不出现在列表和订阅中）</option>
        </select></div>
      <div class="field"><label for="password">访问口令</label><input id="password" name="password" type="text" autocomplete="off" placeholder="${report.password_hash ? '已设置，留空则不修改' : '未设置'}">
        ${report.password_hash ? html`<label class="check"><input type="checkbox" name="clear_password" value="1"> 清除口令</label>` : ''}</div>
    </div>
    <div class="field"><label for="summary">摘要</label><textarea id="summary" name="summary" maxlength="400">${report.summary}</textarea></div>
    <div class="form-actions">
      <label class="check"><input type="checkbox" name="pinned" value="1" ${report.pinned ? raw('checked') : ''}> 在首页置顶</label>
      <button class="btn primary" type="submit">保存</button>
    </div>
  </form>

  ${historyPanel(report, csrf)}

  ${subscribers ? subscribersPanel(report, subscribers, csrf) : ''}

  <form class="panel" method="post" action="/admin/reports/${report.id}/group">
    ${csrfField(csrf)}
    <h2>关联分组</h2>
    <p class="desc">同一主题拆分成的多篇报告放进同一分组，前台会合并展示，并在报告页提供组内导航。${group ? html`当前属于 <a href="/admin/groups/${group.id}">${group.title}</a>。` : ''}</p>
    <div class="form-actions">
      <select name="group_id" class="input" style="width:auto;min-width:240px" aria-label="所属分组">
        <option value="">不属于任何分组</option>
        ${groups.map((g) => html`<option value="${g.id}" ${report.group_id === g.id ? raw('selected') : ''}>${g.title}（${g.members} 篇）</option>`)}
      </select>
      <label class="check">组内顺序 <input class="input" type="number" name="group_order" min="1" max="99" value="${report.group_order || ''}" placeholder="末尾" style="width:84px"></label>
      <label class="check"><input type="checkbox" name="primary" value="1" ${group && group.primary_report_id === report.id ? raw('checked') : ''}> 设为主报告</label>
      <button class="btn" type="submit">保存</button>
      <a class="btn" href="/admin/groups">管理分组</a>
    </div>
  </form>

  <section class="panel warn-zone">
    <h2>删除报告</h2>
    <p class="desc">删除报告及其全部 ${report.version_count} 个版本，无法恢复。只想暂时不让读者看到的话，请用“下架”。</p>
    ${postForm(`/admin/reports/${report.id}/delete`, csrf, confirmBtn('删除报告', '再次点击确认删除', 'btn danger'))}
  </section>`;
  return adminLayout({ title: report.title, body, nav: 'reports', csrf, draftCount, ...rest, flash: layoutFlash });
}

// ---------- 前台隐藏版本与更新历史 ----------
const HISTORY_MODE = { auto: '按规则识别（默认）', keep: '整篇保留，不隐藏' };
const HISTORY_MODE_SHORT = { auto: '按规则', keep: '整篇保留' };
const listOf = (v) => { try { const x = typeof v === 'string' ? JSON.parse(v || '[]') : v; return Array.isArray(x) ? x : []; } catch { return []; } };
const hiddenList = (items) => items.length
  ? html`${items.map((t, i) => html`${i ? '、' : ''}“${t}”`)}`
  : html`<span class="muted">无</span>`;

function historyPanel(report, csrf) {
  const hide = listOf(report.history_hide);
  return html`<form class="panel" id="history" method="post" action="/admin/reports/${report.id}/history">
    ${csrfField(csrf)}
    <h2>前台隐藏版本与更新历史</h2>
    <p class="desc">前台报告页默认隐藏正文中的更新历史、版本记录等章节；原文、Markdown 下载与版本对比不受影响。当前版本前台已隐藏：${hiddenList(listOf(report.cur_hidden_sections))}。
      识别词表在 <a href="/admin/history">更新历史识别</a> 中维护；正文 front matter 写 <code class="inline">history: keep</code> 也可整篇保留。</p>
    <div class="grid-2">
      <div class="field"><label for="history-mode">本篇处理方式</label>
        <select id="history-mode" name="mode">${Object.entries(HISTORY_MODE).map(([k, v]) => html`<option value="${k}" ${(report.history_mode || 'auto') === k ? raw('selected') : ''}>${v}</option>`)}</select></div>
      <div class="field"><label for="history-hide">本篇补充隐藏的章节标题</label>
        <textarea id="history-hide" name="hide" rows="3" placeholder="每行一个，例如：附录 D：评审意见处置">${hide.join('\n')}</textarea>
        <span class="hint">编号可省略，按去掉编号后的标题匹配；只对本篇生效。选择“整篇保留”时不生效。</span></div>
    </div>
    <div class="form-actions"><button class="btn primary" type="submit">保存并重新生成</button></div>
  </form>`;
}

export function historyPage({ rules, overview, test, csrf, draftCount = 0, ...rest }) {
  const STATUS = { published: '已上架', unpublished: '已下架', draft: '未上架' };
  const body = html`
  ${reportTabs('history', draftCount)}
  <div class="page-head"><div><h1>更新历史识别</h1>
    <p>前台报告页默认隐藏正文中的版本与更新历史，原文、Markdown 下载、内容协商与版本对比不变。识别的结构规则（标题章节、加粗伪标题、引用块、元信息表中的历史行、文首无标题历史表、指向已隐藏附录的指引句）固定在程序中；这里维护识别用的标题词。保存后立即按新规则重新生成全部报告的前台页面。</p></div></div>

  <form class="panel" method="post" action="/admin/history">
    ${csrfField(csrf)}
    <h2>标题词</h2>
    <p class="desc">每行一个词，按去掉编号（如“附录 B：”“9.”“一、”）后的标题匹配：标题等于该词，或以该词开头并后接分隔符、括号或“与 / 和 / 及”。不隐藏的词优先于一切隐藏规则；单篇报告还可在报告管理页整篇保留或补充本篇标题。</p>
    <div class="grid-2">
      <div class="field"><label for="hist-hide">补充隐藏的标题词</label>
        <textarea id="hist-hide" name="hide" rows="6" placeholder="例如：勘误记录">${rules.hide.join('\n')}</textarea>
        <span class="hint">在内置词之外补充；同样用于以“更新历史：”开头的加粗标签段落、引用块和两列元信息表中的历史行。</span></div>
      <div class="field"><label for="hist-keep">不隐藏的标题词（例外）</label>
        <textarea id="hist-keep" name="keep" rows="6" placeholder="例如：版本说明">${rules.keep.join('\n')}</textarea>
        <span class="hint">用于纠正误判，包括内置词命中的标题；填写“${FRONT_TABLE}”可停用文首无标题历史表的识别。</span></div>
    </div>
    <details class="fold"><summary>内置词表（不可修改）</summary>
      <p class="desc">以下列词开头即识别：${BUILTIN_PREFIX_TERMS.join('、')}。</p>
      <p class="desc">整题为下列词才识别（运维正文常用，避免误判“变更记录与审计”等章节）：${BUILTIN_EXACT_TERMS.join('、')}；另识别“版本与更新 / 修订……”并列写法。</p>
    </details>
    <div class="form-actions"><button class="btn primary" type="submit">保存并重新生成</button></div>
  </form>

  <section class="panel" id="test">
    <h2>识别测试</h2>
    <p class="desc">粘贴一篇 Markdown，按当前全局词表查看会隐藏哪些内容，不保存。</p>
    <form method="post" action="/admin/history/test#test">
      ${csrfField(csrf)}
      <textarea name="text" class="editor" style="min-height:140px" aria-label="测试 Markdown">${test ? test.text : ''}</textarea>
      <div class="form-actions"><button class="btn" type="submit">测试</button></div>
    </form>
    ${test ? html`<div style="margin-top:16px">
      ${test.audit.hidden.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>位置</th><th>隐藏内容</th><th>预览</th></tr></thead><tbody>
        ${test.audit.hidden.map((h) => html`<tr><td class="nowrap">${h.where}<span class="sub">第 ${h.from}–${h.to} 行</span></td><td>${h.title}</td><td>${h.preview}</td></tr>`)}
      </tbody></table></div>` : html`<p class="muted">不隐藏任何内容。</p>`}
      ${test.audit.suspects.length ? html`<p class="desc" style="margin-top:12px">待复核（含相关词但未隐藏，多数是正文）：${test.audit.suspects.join('；')}</p>` : ''}
    </div>` : ''}
  </section>

  <section class="panel">
    <h2>各报告当前版本</h2>
    <p class="desc">列出每篇报告当前版本在前台隐藏的内容；需要调整单篇时进入报告管理页。</p>
    ${overview.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>报告</th><th>状态</th><th>本篇设置</th><th>前台隐藏</th><th></th></tr></thead><tbody>
      ${overview.map((r) => html`<tr>
        <td class="title-cell"><a href="/admin/reports/${r.id}">${r.title}</a>${r.visibility === 'private' ? html`<span class="sub">私密</span>` : ''}</td>
        <td class="nowrap">${STATUS[r.status] || r.status}</td>
        <td class="nowrap">${HISTORY_MODE_SHORT[r.history_mode] || r.history_mode}${r.history_hide.length ? html`<span class="sub">补充 ${r.history_hide.length} 项</span>` : ''}</td>
        <td>${r.history_mode === 'keep' ? html`<span class="muted">不隐藏</span>` : hiddenList(r.hidden_sections)}</td>
        <td><a class="btn sm" href="/admin/reports/${r.id}#history">设置</a></td></tr>`)}
    </tbody></table></div>` : html`<p class="muted">暂无报告。</p>`}
  </section>`;
  return adminLayout({ title: '更新历史识别', body, nav: 'reports', csrf, draftCount, ...rest });
}

// ---------- 差异对比 ----------
export function diffPage({ report, from, to, rows, stat, csrf, draftCount = 0, ...rest }) {
  const body = html`
  ${reportTabs('list', draftCount)}
  <div class="page-head">
    <div><h1>版本对比</h1><p><a href="/admin/reports/${report.id}">${report.title}</a>：r${from.seq} ${from.label || ''} → r${to.seq} ${to.label || ''}</p></div>
  </div>
  <div class="diff-stat"><span class="add">+${stat.add}</span> 行新增，<span class="del">-${stat.del}</span> 行删除</div>
  ${rows.length ? html`<div class="diff"><table><tbody>
    ${rows.map((r) => r.type === 'gap'
      ? html`<tr class="gap"><td colspan="4">省略 ${r.count} 行未改动内容</td></tr>`
      : html`<tr class="${r.type}"><td class="ln">${r.a || ''}</td><td class="ln">${r.b || ''}</td><td class="mark">${r.type === 'add' ? '+' : r.type === 'del' ? '-' : ' '}</td><td class="code">${r.text}</td></tr>`)}
  </tbody></table></div>` : html`<div class="panel empty"><strong>两个版本内容相同</strong></div>`}`;
  return adminLayout({ title: '版本对比', body, nav: 'reports', csrf, draftCount, ...rest });
}

// ---------- 规则 ----------
export function rulesPage({ rules, whitelist, csrf, test, ...rest }) {
  const builtin = rules.filter((r) => r.kind === 'builtin');
  const custom = rules.filter((r) => r.kind !== 'builtin');
  const actionSelect = (name, val, form) => html`<select name="${name}" ${form ? raw(`form="${esc(form)}"`) : ''} aria-label="处置动作">
    ${Object.entries(ACTION_LABEL).map(([k, l]) => html`<option value="${k}" ${val === k ? raw('selected') : ''}>${l}</option>`)}</select>`;
  const body = html`
  <div class="page-head"><div><h1>脱敏规则</h1>
    <p>上传和发布时按以下规则检查。“自动脱敏”直接替换；“人工确认”会拦截命令行发布，转入待审核；“仅提示”默认保留原文。</p></div>
    <div class="actions"><a class="btn" href="/admin/rescan">前往全量脱敏复查</a></div></div>

  <section class="panel">
    <h2>标准规则</h2>
    <p class="desc">内置的标准脱敏规则，匹配逻辑不可修改，可以调整处置方式或停用。</p>
    ${builtin.map((r) => html`<form class="rule-row" method="post" action="/admin/rules/${r.id}">
      ${csrfField(csrf)}
      <div><div class="name">${r.name}</div></div>
      <div class="note">${r.note}</div>
      <div class="ctrls">
        ${actionSelect('action', r.action)}
        <label class="check"><input type="checkbox" name="enabled" value="1" ${r.enabled ? raw('checked') : ''}> 启用</label>
        <button class="btn sm" type="submit">保存</button>
      </div>
    </form>`)}
  </section>

  <section class="panel">
    <h2>自定义规则</h2>
    <p class="desc">关键词按字面匹配（例如公司名、内部系统名、人名）；正则使用 JavaScript 语法。替换文本留空时替换为 ***。</p>
    <div class="rule-edit-head"><span>名称</span><span>类型</span><span>关键词或正则</span><span>替换为</span><span>处置</span><span></span></div>
    ${custom.map((r) => html`<div class="rule-edit">
      <form id="rule-${r.id}" method="post" action="/admin/rules/${r.id}" hidden>${csrfField(csrf)}</form>
      <input type="text" name="name" value="${r.name}" form="rule-${r.id}" aria-label="名称">
      <select name="kind" form="rule-${r.id}" aria-label="类型"><option value="keyword" ${r.kind === 'keyword' ? raw('selected') : ''}>关键词</option><option value="regex" ${r.kind === 'regex' ? raw('selected') : ''}>正则</option></select>
      <input type="text" class="pattern" name="pattern" value="${r.pattern}" form="rule-${r.id}" aria-label="关键词或正则" required>
      <input type="text" name="replacement" value="${r.replacement || ''}" form="rule-${r.id}" placeholder="***" aria-label="替换为">
      ${actionSelect('action', r.action, `rule-${r.id}`)}
      <div class="row-actions" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        <label class="check" title="忽略大小写"><input type="checkbox" name="ignore_case" value="1" form="rule-${r.id}" ${r.ignore_case ? raw('checked') : ''}> Aa</label>
        <label class="check"><input type="checkbox" name="enabled" value="1" form="rule-${r.id}" ${r.enabled ? raw('checked') : ''}> 启用</label>
        <button class="btn sm" type="submit" form="rule-${r.id}">保存</button>
        ${postForm(`/admin/rules/${r.id}/delete`, csrf, confirmBtn('删除', '确认删除'))}
      </div>
    </div>`)}
    <form class="rule-edit" method="post" action="/admin/rules">
      ${csrfField(csrf)}
      <input type="text" name="name" placeholder="名称（可选）" aria-label="新规则名称">
      <select name="kind" aria-label="新规则类型"><option value="keyword">关键词</option><option value="regex">正则</option></select>
      <input type="text" class="pattern" name="pattern" placeholder="例如：某某银行" required aria-label="新规则内容">
      <input type="text" name="replacement" placeholder="***" aria-label="新规则替换文本">
      ${actionSelect('action', 'mask')}
      <div style="display:flex;gap:6px;align-items:center">
        <input type="hidden" name="enabled" value="1">
        <label class="check" title="忽略大小写"><input type="checkbox" name="ignore_case" value="1" checked> Aa</label>
        <button class="btn sm primary" type="submit">添加</button>
      </div>
    </form>
  </section>

  <section class="panel">
    <h2>白名单</h2>
    <p class="desc">原文中出现白名单内容的位置不会被任何规则命中，例如公开的客服邮箱、文档示例地址。</p>
    <form class="form-actions" method="post" action="/admin/whitelist" style="margin-bottom:12px">
      ${csrfField(csrf)}
      <input class="input" name="value" placeholder="白名单内容" required style="flex:1 1 220px;width:auto" aria-label="白名单内容">
      <input class="input" name="note" placeholder="说明（可选）" style="flex:1 1 180px;width:auto" aria-label="说明">
      <button class="btn primary" type="submit">加入</button>
    </form>
    ${whitelist.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>内容</th><th>说明</th><th>加入时间</th><th></th></tr></thead><tbody>
      ${whitelist.map((w) => html`<tr><td><code class="inline">${w.value}</code></td><td>${w.note || ''}</td><td class="nowrap">${dateTime(w.created_at)}</td>
        <td>${postForm(`/admin/whitelist/${w.id}/delete`, csrf, confirmBtn('移除', '确认移除'))}</td></tr>`)}
    </tbody></table></div>` : html`<p class="muted" style="margin:0;font-size:var(--fs-sm)">白名单为空。</p>`}
  </section>

  <section class="panel" id="test">
    <h2>规则测试</h2>
    <p class="desc">粘贴一段文字，查看当前规则的命中和替换效果，不会保存任何内容。</p>
    <form method="post" action="/admin/rules/test#test">
      ${csrfField(csrf)}
      <textarea name="text" class="editor" style="min-height:140px" aria-label="测试文本">${test ? test.text : ''}</textarea>
      <div class="form-actions"><button class="btn" type="submit">测试</button></div>
    </form>
    ${test ? html`<div style="margin-top:16px">
      ${test.hits.length ? html`<div class="tbl-wrap"><table class="tbl hits"><thead><tr><th class="num">行</th><th>规则</th><th>命中</th><th>替换为</th></tr></thead><tbody>
        ${test.hits.map((h) => html`<tr><td class="num">${h.line}</td><td>${h.ruleName} ${actionBadge(h.action)}</td><td><div class="ctx">${h.before}<mark>${h.text}</mark>${h.after}</div></td><td class="rep">${h.replacement}</td></tr>`)}
      </tbody></table></div>
      <h3 style="font-size:var(--fs-md);margin:16px 0 8px">按默认处置的结果</h3>
      <pre class="token-once" style="white-space:pre-wrap">${test.output}</pre>` : html`<p class="muted">没有命中。</p>`}
    </div>` : ''}
  </section>`;
  return adminLayout({ title: '脱敏规则', body, nav: 'rules', csrf, ...rest });
}

// ---------- 全量脱敏复查 ----------
export function rescanPage({ results, csrf, draftCount = 0, ...rest }) {
  const body = html`
  ${reportTabs('rescan', draftCount)}
  <div class="page-head"><div><h1>全量脱敏复查</h1><p>用当前脱敏规则检查所有报告的当前版本（含正文与标题、摘要、标签；不含暂存版本与科技资讯）。列表将标题、摘要和标签合并扫描。提交时按最新规则重扫当前版本，并逐字段检查元数据。正文有待脱敏命中时生成新版本。正文无此类命中且标题、摘要或标签发生变化时，仅更新元数据。以提交后提示为准。</p></div></div>
  ${results.length ? results.map((r) => html`<section class="panel">
    <div class="page-head" style="margin-bottom:8px">
      <div><h2 style="font-family:var(--font-serif);font-size:var(--fs-lg);margin:0"><a href="/admin/reports/${r.id}">${r.title}</a></h2>
        <div class="scan-summary">${statusBadge(r.status)}
          ${r.summary.byAction.mask ? html`<span class="badge act-mask">自动脱敏 ${r.summary.byAction.mask}</span>` : ''}
          ${r.summary.byAction.block ? html`<span class="badge act-block">人工确认 ${r.summary.byAction.block}</span>` : ''}
          ${r.summary.byAction.warn ? html`<span class="badge act-warn">仅提示 ${r.summary.byAction.warn}</span>` : ''}
          ${r.metaHits ? html`<span class="badge act-block">标题/摘要/标签 ${r.metaHits}</span>` : ''}</div></div>
      ${(r.summary.byAction.mask || r.summary.byAction.block || r.metaHits)
        ? postForm(`/admin/rescan/${r.id}/apply`, csrf, confirmBtn('重新扫描并脱敏', '确认重扫并脱敏（正文有待脱敏命中时生成新版本）', 'btn primary rescan-confirm'))
        : html`<span class="muted" style="font-size:var(--fs-sm)">本次列表仅检出提示项</span>`}
    </div>
    ${r.hits.length ? html`<details class="fold"><summary>查看正文 ${r.hits.length} 处命中</summary>
      <div class="tbl-wrap"><table class="tbl hits"><thead><tr><th class="num">行</th><th>规则</th><th>上下文</th><th>替换为</th></tr></thead><tbody>
        ${r.hits.slice(0, 300).map((h) => html`<tr><td class="num">${h.line}</td><td class="nowrap">${h.ruleName}<br>${actionBadge(h.action)}</td><td><div class="ctx">${h.before}<mark>${h.text}</mark>${h.after}</div></td><td class="rep">${h.action === 'warn' ? '（保留）' : h.replacement}</td></tr>`)}
      </tbody></table></div>
    </details>` : ''}
  </section>`) : html`<div class="panel empty"><strong>本次复查列表未检出命中</strong>列表将标题、摘要和标签合并扫描；提交时按最新规则重扫当前版本并逐字段检查元数据，正文有待脱敏命中时生成新版本。</div>`}`;
  return adminLayout({ title: '全量脱敏复查', body, nav: 'reports', csrf, draftCount, ...rest });
}

// ---------- 令牌 ----------
export function tokensPage({ tokens, created, csrf, baseUrl, envToken, ...rest }) {
  const body = html`
  ${settingsTabs('tokens')}
  <div class="page-head"><div><h1>发布令牌</h1><p>本地命令 <code class="inline">publish.sh</code> 通过令牌调用发布接口。令牌只在创建时显示一次。</p></div></div>
  ${created ? html`<section class="panel">
    <h2>新令牌已创建</h2>
    <p class="desc">请立即复制保存，离开本页后无法再次查看。</p>
    <div class="token-once">${created}</div>
    <p class="desc" style="margin-top:12px">在本机配置：</p>
    <pre class="token-once" style="white-space:pre-wrap">./cli/publish.sh login ${baseUrl} ${created}</pre>
  </section>` : ''}
  <section class="panel">
    <h2>创建令牌</h2>
    <form class="form-actions" method="post" action="/admin/tokens">
      ${csrfField(csrf)}
      <input class="input" name="name" placeholder="用途，例如：MacBook 发布" required style="flex:1 1 260px;width:auto" aria-label="令牌用途">
      <button class="btn primary" type="submit">创建</button>
    </form>
  </section>
  <section class="panel">
    <h2>已有令牌</h2>
    ${envToken ? html`<p class="desc">另有一个由部署配置 <code class="inline">PUBLISH_TOKEN</code> 提供的引导令牌，如需停用，请从服务器 .env 删除后重启。</p>` : ''}
    ${tokens.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>用途</th><th>前缀</th><th>创建时间</th><th>最近使用</th><th></th></tr></thead><tbody>
      ${tokens.map((t) => html`<tr><td>${t.name}</td><td><code class="inline">${t.prefix}…</code></td><td class="nowrap">${dateTime(t.created_at)}</td><td class="nowrap">${t.last_used_at ? dateTime(t.last_used_at) : '从未使用'}</td>
        <td>${postForm(`/admin/tokens/${t.id}/delete`, csrf, confirmBtn('吊销', '确认吊销'))}</td></tr>`)}
    </tbody></table></div>` : html`<p class="muted" style="margin:0;font-size:var(--fs-sm)">还没有令牌。</p>`}
  </section>`;
  return adminLayout({ title: '发布令牌', body, nav: 'settings', csrf, ...rest });
}

// ---------- 操作记录 ----------
const AUDIT_LABEL = {
  'report.create': '新建报告', 'version.create': '新增版本', 'report.publish': '上架', 'report.unpublish': '下架',
  'report.update': '修改报告信息', 'report.hot': '热点标记', 'report.delete': '删除报告', 'version.show': '公开历史版本', 'version.hide': '隐藏历史版本',
  'version.delete': '删除版本', 'version.restore': '恢复版本', 'version.redact': '补充脱敏', 'draft.create': '上传待审',
  'draft.edit': '编辑待审稿', 'draft.discard': '丢弃待审稿', 'rule.create': '新增规则', 'rule.update': '修改规则', 'rule.delete': '删除规则',
  'whitelist.add': '加入白名单', 'whitelist.remove': '移出白名单', 'token.create': '创建令牌', 'token.delete': '吊销令牌',
  'category.create': '新增报告类型', 'category.update': '修改报告类型', 'category.delete': '删除报告类型',
  'group.primary': '设置主报告', 'group.create': '新建分组', 'group.update': '修改分组', 'group.delete': '删除分组', 'group.assign': '加入分组', 'group.remove': '移出分组', 'group.reorder': '调整组内顺序',
  'backup.policy': '修改备份策略', 'backup.delete': '删除备份',
  'settings.inline-images': '修改内联图片限制', 'settings.inline-images.disable': '紧急停用内联图片',
  'settings.discussion-models': '提交模型配置校验', 'settings.discussion-models.activate': '激活模型配置',
  'settings.discussion-models.refresh': '刷新模型与账号信息', 'topic.models.recover': '恢复议题模型快照',
  'subscription.create': '新增订阅', 'subscription.delete': '读者退订', 'subscription.remove': '移除订阅者', 'settings.subscriptions': '修改订阅开关',
  'topic.approve': '通过议题', 'topic.reject': '拒绝议题', 'topic.cancel': '取消议题讨论', 'topic.requeue': '议题重新排队', 'topic.auto_requeue': '议题自动续修排队', 'topic.delete': '删除议题', 'topic.publish': '议题报告上架',
  'login.ok': '登录', 'login.fail.2fa': '验证码错误', 'logout': '退出登录', '2fa.enable': '启用两步验证', '2fa.disable': '停用两步验证', 'session.revoke': '退出会话', 'unlock.locked': '私密报告暂停解锁', 'login.fail': '登录失败', 'logout.all': '退出所有设备', 'password.change': '修改密码', 'password.change.fail': '修改密码失败', 'backup.create': '手动备份',
  'settings.cloudflare': '修改 Cloudflare 缓存刷新开关', 'settings.cloudflare.views': '修改 Cloudflare 访问统计开关',
  'cloudflare.purge.auto': '自动刷新 Cloudflare 缓存', 'cloudflare.purge.manual': '手工刷新 Cloudflare 缓存',
  'deepReview.quota': '查询 Deep Review 额度', 'deepReview.estimate': '预估 Deep Review 费用',
  'deepReview.submit': '提交 Deep Review 外审', 'deepReview.refresh': '刷新 Deep Review 进度',
  'deepReview.recover': '恢复 Deep Review 外审', 'deepReview.clean': '清理 Deep Review 远端文档',
  'deepReview.discard': '删除 Deep Review 预估或失败记录',
};

const AUDIT_DETAIL_INLINE_MAX = 300;

// 详情为空或较短时内联展示；超长或含换行时保留首行预览并提供展开全文，不截断隐藏审计信息
function auditDetail(detail) {
  const text = String(detail ?? '');
  if (!text) return '';
  if (text.length <= AUDIT_DETAIL_INLINE_MAX && !text.includes('\n')) {
    return html`<span class="sub audit-detail-text">${text}</span>`;
  }
  const firstLine = text.split('\n')[0].trim();
  const preview = firstLine.length > AUDIT_DETAIL_INLINE_MAX
    ? `${firstLine.slice(0, AUDIT_DETAIL_INLINE_MAX)}…`
    : firstLine;
  return html`${preview ? html`<span class="sub audit-detail-text">${preview}</span>` : ''}<details class="evt-fold"><summary>展开全文（${text.length} 字）</summary><div class="evt-msg">${text}</div></details>`;
}

function auditPager(list) {
  const pageNumbers = reportPageNumbers(list.page, list.pages);
  return html`<div class="admin-pager">
    <div class="page-size" role="group" aria-labelledby="audit-page-size-label">
      <span id="audit-page-size-label">每页</span>
      ${ADMIN_AUDIT_PAGE_SIZES.map((n) => html`<a href="${adminAuditUrl({ pageSize: n })}" ${n === list.pageSize ? raw('aria-current="true"') : ''} aria-label="每页 ${n} 条">${n}</a>`)}
    </div>
    <span class="pager-meta">第 ${list.page} / ${list.pages} 页，共 ${list.total} 条</span>
    ${list.pages > 1 ? html`<nav class="pager-nav" aria-label="操作记录分页">
      ${list.page > 1 ? html`<a class="pager-btn" href="${adminAuditUrl({ page: list.page - 1, pageSize: list.pageSize })}">上一页</a>` : ''}
      ${pageNumbers.map((p) => p === '…'
        ? html`<span class="pager-gap" aria-hidden="true">…</span>`
        : html`<a class="pager-num" href="${adminAuditUrl({ page: p, pageSize: list.pageSize })}" ${p === list.page ? raw('aria-current="page"') : ''} aria-label="第 ${p} 页">${p}</a>`)}
      ${list.page < list.pages ? html`<a class="pager-btn" href="${adminAuditUrl({ page: list.page + 1, pageSize: list.pageSize })}">下一页</a>` : ''}
    </nav>` : ''}
  </div>`;
}

export function auditPage({ list, rows, ...rest }) {
  const data = list || {
    rows: Array.isArray(rows) ? rows : [],
    total: Array.isArray(rows) ? rows.length : 0,
    page: 1,
    pageSize: ADMIN_AUDIT_DEFAULT_PAGE_SIZE,
    pages: 1,
  };
  const empty = !data.total || !data.rows.length;
  const body = html`
  <div class="page-head"><div><h1>操作记录</h1><p>后台和发布接口操作审计记录。</p></div></div>
  ${empty ? html`<div class="panel empty"><strong>暂无操作记录</strong>后台登录、报告变更与规则调整等操作会自动记录在这里。</div>` : html`
  <div class="tbl-wrap"><table class="tbl tbl-audit">
    <colgroup><col class="col-time"><col class="col-actor"><col class="col-action"><col class="col-target"><col class="col-detail"></colgroup>
    <thead><tr><th>时间</th><th>操作人</th><th>操作</th><th>对象</th><th>详情</th></tr></thead><tbody>
    ${data.rows.map((r) => html`<tr><td class="audit-time">${dateTime(r.at)}</td><td class="audit-actor">${r.actor}</td><td class="audit-action">${AUDIT_LABEL[r.action] || r.action}</td><td class="audit-target">${r.target}</td><td class="audit-detail">${auditDetail(r.detail)}</td></tr>`)}
  </tbody></table></div>
  ${auditPager(data)}`}`;
  return adminLayout({ title: '操作记录', body, nav: 'audit', ...rest });
}

// 报告详情页的订阅者区块：邮箱已打码；暂缓指报告当前不可见、待恢复可见后再发的通知
function subscribersPanel(report, { list, stats }, csrf) {
  return html`<section class="panel" id="subscribers">
    <h2>订阅者</h2>
    <p class="desc">读者凭邮件验证码订阅本报告，发布新版本时收到邮件通知；邮箱已打码显示。审核提交时可选择本次不通知。</p>
    <div class="stats" style="margin-bottom:12px">
      <div class="stat"><b>${stats.active}</b><span>有效订阅</span></div>
      <div class="stat"><b>${stats.pending}</b><span>待校验</span></div>
      <div class="stat"><b>${stats.queued}</b><span>待发通知</span></div>
      <div class="stat"><b>${stats.deferred}</b><span>暂缓（报告不可见）</span></div>
      <div class="stat"><b>${stats.failed}</b><span>发送失败</span></div>
    </div>
    ${list.length ? html`<div class="tbl-wrap"><table class="tbl">
      <thead><tr><th>邮箱</th><th>状态</th><th>时间</th><th>操作</th></tr></thead>
      <tbody>${list.map((s) => html`<tr>
        <td>${s.email}</td>
        <td>${s.status === 'active' ? html`<span class="badge ok">有效</span>` : html`<span class="badge">待校验</span>`}</td>
        <td class="nowrap">${dateTime(s.activated_at || s.created_at)}</td>
        <td>${postForm(`/admin/reports/${report.id}/subscribers/${s.id}/delete`, csrf, confirmBtn('移除', '确认移除'))}</td>
      </tr>`)}</tbody></table></div>` : html`<p class="desc" style="margin:0">暂无订阅者。</p>`}
  </section>`;
}

// ---------- 设置 ----------
const mb = (n) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 2 : 1)} MB`;
const gb = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;

const BACKUP_PAGE_SIZE = 10;

export function settingsPage({ csrf, backup, notify, subscriptions = null, discussionModels = null, topics = null, info, security, adminUser = '', inlineImages = null, maxUploadMB = 0, backupPage = 1, cloudflare = null, cloudflareViews = null, ...rest }) {
  const cloudflareState = cloudflare || { enabled: true, configured: false, missing: [] };
  const cfMissing = Array.isArray(cloudflareState.missing) ? cloudflareState.missing : [];
  const cfMissingText = cfMissing.map((name) => name === 'PUBLIC_URL' ? 'PUBLIC_URL（未配置或无效）' : name).join('、');
  const viewsState = cloudflareViews || { enabled: true, configured: false, missing: [] };
  const viewsMissing = Array.isArray(viewsState.missing) ? viewsState.missing : [];
  const viewsMissingText = viewsMissing.map((name) => name === 'PUBLIC_URL' ? 'PUBLIC_URL（未配置或无效）' : name).join('、');
  // 备份按时间倒序，每页 10 份；页码越界时取最后一页。
  const backupPages = Math.max(1, Math.ceil(backup.files.length / BACKUP_PAGE_SIZE));
  const backupCurrent = Math.min(Math.max(1, Math.trunc(Number(backupPage)) || 1), backupPages);
  const backupRows = { page: backupCurrent, pages: backupPages, offset: (backupCurrent - 1) * BACKUP_PAGE_SIZE,
    items: backup.files.slice((backupCurrent - 1) * BACKUP_PAGE_SIZE, backupCurrent * BACKUP_PAGE_SIZE) };
  const body = html`
  ${settingsTabs('general')}
  <div class="page-head"><div><h1>设置</h1></div></div>
  <nav class="settings-toc" aria-label="设置分区">
    <a href="#account">账号与登录安全</a><a href="#notify">通知</a>${topics ? html`<a href="#topics">议题申请</a>` : ''}${subscriptions ? html`<a href="#subscriptions">报告订阅</a>` : ''}${discussionModels ? html`<a href="#discussion-models">讨论组模型</a>` : ''}${inlineImages ? html`<a href="#inline-images">报告内联图片</a>` : ''}<a href="#cloudflare">Cloudflare 缓存刷新</a><a href="#backup">数据备份</a><a href="#runtime">运行信息</a>
  </nav>
  <form class="panel" id="account" method="post" action="/admin/settings/password">
    ${csrfField(csrf)}
    <h2>修改管理员密码</h2>
    <p class="desc">管理员用户名：<b>${adminUser}</b>（由部署配置 <code class="inline">ADMIN_USER</code> 指定）。修改密码后其他设备上的登录会失效。新密码保存在数据库中，优先于部署配置中的初始密码。</p>
    <input type="text" name="username" value="${adminUser}" autocomplete="username" hidden>
    <div class="grid-2">
      <div class="field"><label for="cur">当前密码</label><input id="cur" name="current" type="password" autocomplete="current-password" required></div>
      <div class="field"><label for="new">新密码</label><input id="new" name="next" type="password" autocomplete="new-password" minlength="10" maxlength="256" required><span class="hint">至少 10 个字符，且不能与当前密码相同。</span></div>
      <div class="field"><label for="new2">确认新密码</label><input id="new2" name="confirm" type="password" autocomplete="new-password" minlength="10" maxlength="256" required data-match="new" data-match-msg="两次输入的新密码不一致"><span class="hint">再输入一遍新密码。</span></div>
    </div>
    <button class="btn primary" type="submit">修改密码</button>
  </form>

  <section class="panel" id="security">
    <h2>登录安全</h2>
    <p class="desc">会话空闲 ${security.idleHours} 小时自动失效，最长保持 ${security.maxDays} 天；退出登录、修改密码后对应会话立即作废。${security.allowList.length ? html`后台与发布接口仅允许以下来源访问：<code class="inline">${security.allowList.join('、')}</code>。` : html`后台未限制来源地址，可在服务器 .env 中设置 <code class="inline">ADMIN_ALLOWED_IPS</code>（IP 或网段，逗号分隔）。`}</p>
    <h3 style="font-size:var(--fs-md);margin:18px 0 8px">两步验证</h3>
    ${security.totp
      ? html`<p class="desc"><span class="badge ok">已启用</span> 登录时需要输入验证器应用中的 6 位验证码。停用需要当前密码和一个有效验证码。</p>
        <form class="form-actions" method="post" action="/admin/settings/2fa/disable">
          ${csrfField(csrf)}
          <input class="input" name="current" type="password" autocomplete="current-password" placeholder="当前密码" required style="width:auto;flex:1 1 180px" aria-label="当前密码">
          <input class="input" name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="6 位验证码" required style="width:auto;flex:0 1 140px" aria-label="验证码">
          ${confirmBtn('停用两步验证', '确认停用', 'btn danger')}
        </form>`
      : html`<p class="desc"><span class="badge warn">未启用</span> 站点面向互联网时建议启用：即使密码泄露，没有手机上的验证码也无法登录。支持 Google Authenticator、Microsoft Authenticator、1Password 等验证器应用。</p>
        ${postForm('/admin/settings/2fa/start', csrf, html`<button class="btn primary" type="submit">启用两步验证</button>`)}`}
    <h3 style="font-size:var(--fs-md);margin:22px 0 8px">当前会话</h3>
    <div class="tbl-wrap"><table class="tbl"><thead><tr><th>登录时间</th><th>最近活动</th><th>来源</th><th>浏览器</th><th></th></tr></thead><tbody>
      ${security.sessions.map((x) => html`<tr>
        <td class="nowrap">${dateTime(x.created_at)}${x.id_hash === security.currentHash ? html` <span class="badge ok">当前</span>` : ''}</td>
        <td class="nowrap">${dateTime(x.last_seen_at)}</td>
        <td class="nowrap">${x.ip || ''}</td>
        <td><span class="sub" style="margin:0">${x.user_agent || ''}</span></td>
        <td>${x.id_hash !== security.currentHash ? postForm(`/admin/sessions/${x.id_hash}/revoke`, csrf, confirmBtn('退出', '确认退出')) : ''}</td>
      </tr>`)}
    </tbody></table></div>
    <div class="form-actions" style="margin-top:12px">
      ${postForm('/admin/settings/logout-all', csrf, confirmBtn('退出所有设备', '确认退出所有设备', 'btn danger'))}
      <span class="muted" style="font-size:var(--fs-sm)">怀疑密码泄露时使用，包括当前设备。</span>
    </div>
  </section>

  <form class="panel" id="notify" method="post" action="/admin/settings/notify">
    ${csrfField(csrf)}
    <h2>通知设置</h2>
    <p class="desc">管理员通知的发送方式，两种方式相互独立，可任选其一或同时启用；所有管理员通知共用这里的设置。当前触发的通知：新议题通过邮箱校验、进入待审批；议题讨论或报告再次审议完成、讨论中断待处理；机器提交的科技简报进入待审；简报 OAuth 授权即将到期或因令牌重放被吊销。</p>
    <div class="grid-2">
      <fieldset class="notify-method">
        <legend><label class="check"><input type="checkbox" name="pushEnabled" value="1" ${notify.settings.push.enabled && notify.pushAvailable ? raw('checked') : ''} ${notify.pushAvailable ? '' : raw('disabled')}> PushPlus 推送</label></legend>
        <p class="hint">${notify.pushAvailable ? '令牌已在部署配置中设置。' : '未配置 PUSHPLUS_TOKEN，请在 deploy.env 中设置后重新部署。'}</p>
        <div class="field"><label for="nt-channel">发送渠道（PUSHPLUS_CHANNEL）</label>
          <select id="nt-channel" name="pushChannel">${Object.entries(PUSH_CHANNELS).map(([k, v]) => html`<option value="${k}" ${notify.settings.push.channel === k ? raw('selected') : ''}>${k === 'cmcc' ? `${v}（中国移动）` : v}</option>`)}</select>
          <span class="hint">默认新消息ClawBot，仅支持中国移动用户；渠道需已在 PushPlus 中配置。此处保存的值优先于部署配置。</span></div>
      </fieldset>
      <fieldset class="notify-method">
        <legend><label class="check"><input type="checkbox" name="mailEnabled" value="1" ${notify.settings.mail.enabled && notify.mailAvailable ? raw('checked') : ''} ${notify.mailAvailable ? '' : raw('disabled')}> 邮件通知</label></legend>
        <p class="hint">${notify.mailAvailable ? '使用站点已有的 SMTP 发信配置。' : '站点未配置 SMTP，无法发送邮件。'}</p>
        <div class="field"><label for="nt-mail">接收邮箱</label>
          <input id="nt-mail" name="mailTo" type="email" maxlength="254" value="${notify.settings.mail.to}" placeholder="admin@example.com" ${notify.mailAvailable ? '' : raw('disabled')}></div>
      </fieldset>
    </div>
    <div class="form-actions"><button class="btn primary" type="submit">保存</button></div>
  </form>

  ${topics ? html`<form class="panel" id="topics" method="post" action="/admin/settings/topics">
    ${csrfField(csrf)}
    <h2>议题申请</h2>
    <p class="desc">读者在公开议题页提交技术议题，经邮箱校验与管理员审批后排队讨论。关闭时前台提交入口对读者隐藏并提示暂未开放；已有议题的邮箱验证、进度查询、凭据找回及管理员审批上架不受影响。</p>
    ${topics.available ? '' : html`<p class="hint">站点未配置发信服务（SMTP）或有效的 PUBLIC_URL，议题申请入口已对所有人隐藏。</p>`}
    <div class="form-actions">
      <label class="check"><input type="checkbox" name="open" value="1" ${topics.open ? raw('checked') : ''} ${topics.available ? '' : raw('disabled')}> 开放议题申请</label>
      <button class="btn primary" type="submit" ${topics.available ? '' : raw('disabled')}>保存</button>
    </div>
  </form>` : ''}

  ${subscriptions ? html`<form class="panel" id="subscriptions" method="post" action="/admin/settings/subscriptions">
    ${csrfField(csrf)}
    <h2>报告更新订阅</h2>
    <p class="desc">读者在公开报告页凭邮件验证码订阅，报告发布新版本时收到邮件通知。关闭时订阅表单只对管理员显示（用于上线验收），已有订阅照常通知、可以退订。验证码与通知合计最近 24 小时最多 ${subscriptions.dailyMax} 封（<code class="inline">SUBSCRIPTION_DAILY_MAX</code>，设为 0 可紧急停止订阅发信），其中验证码最多 ${subscriptions.verifyMax} 封，其余留给更新通知；已发 ${subscriptions.sent24h} 封，其中验证码 ${subscriptions.verify24h} 封。</p>
    ${subscriptions.available ? '' : html`<p class="hint">站点未配置 SMTP 或有效的 PUBLIC_URL，订阅入口对所有人隐藏。</p>`}
    <div class="form-actions">
      <label class="check"><input type="checkbox" name="open" value="1" ${subscriptions.open ? raw('checked') : ''} ${subscriptions.available ? '' : raw('disabled')}> 开放公开订阅</label>
      <button class="btn primary" type="submit" ${subscriptions.available ? '' : raw('disabled')}>保存</button>
    </div>
  </form>` : ''}

  ${discussionModelsBlock(discussionModels, csrf)}

  ${inlineImages ? html`<form class="panel" id="inline-images" method="post" action="/admin/settings/inline-images">
    ${csrfField(csrf)}
    <h2>报告内联图片</h2>
    <p class="desc">仅后台上传/粘贴的报告支持内联 <code class="inline">data:</code> 图片（PNG/JPEG/WebP/GIF），命令行、MCP、执行器回传与议题送审暂不接受含图正文。单张按解码后的图片字节数计算；文档上限同时约束 Markdown UTF-8 字节数与引用展开后的图片总体积。</p>
    ${inlineImages.enabled ? '' : html`<div class="flash warn">内联图片已紧急停用：现有与新草稿均不能发布图片，读者原文附件也暂停返回含图内容。请通过维护命令重新启用。</div>`}
    <div class="grid-2">
      <div class="field"><label for="inline-image-kb">单张图片上限（KB）</label>
        <input id="inline-image-kb" name="maxImageKB" type="number" min="64" max="10240" value="${inlineImages.maxImageKB}" required>
        <span class="hint">默认 1024 KB；允许 64–10240 KB。</span></div>
      <div class="field"><label for="inline-doc-kb">文档总上限（KB）</label>
        <input id="inline-doc-kb" name="maxDocKB" type="number" min="256" max="15360" value="${inlineImages.maxDocKB}" required>
        <span class="hint">默认 5120 KB；不得超过上传限制${maxUploadMB ? `（${maxUploadMB} MB）` : ''}，且不小于单张上限。</span></div>
    </div>
    <div class="form-actions"><button class="btn primary" type="submit">保存限制</button>
      <span class="muted" style="font-size:var(--fs-sm)">保存后立即影响下一次上传、编辑、提交、上架与渲染，不会自动改写已有版本或重新启用已停用的图片。</span></div>
  </form>` : ''}

  <section class="panel" id="cloudflare">
    <h2>Cloudflare 缓存刷新</h2>
    <p class="desc">站点经 Cloudflare 代理并缓存公开报告与科技资讯内容页时，发布、更新、下架、删除等操作落库后会按对象 URL 异步清理边缘缓存；报告与资讯详情页还提供手工刷新按钮。关闭此开关后，自动清理与手工刷新都不会调用 Cloudflare，并在操作结果中明确提示已关闭。</p>
    <p>全局开关：<span class="badge ${cloudflareState.enabled ? 'ok' : 'warn'}">${cloudflareState.enabled ? '已开启' : '已关闭'}</span></p>
    <form method="post" action="/admin/settings/cloudflare">
      ${csrfField(csrf)}
      <div class="form-actions">
        <label class="check"><input type="checkbox" name="enabled" value="1" ${cloudflareState.enabled ? raw('checked') : ''}> 启用 Cloudflare 缓存刷新</label>
        <button class="btn primary" type="submit">保存开关</button>
      </div>
    </form>
    <h3 style="font-size:var(--fs-md);margin:18px 0 8px">访问统计</h3>
    <p class="desc">在公开报告与科技资讯内容页只读展示「今日访问」和「近 30 天访问」（按北京时间自然日统计，数据来自 Cloudflare 边缘 HTTP 分析的自适应采样估算值）。此开关独立于上方缓存刷新开关；关闭后公开内容页不渲染访问次数且统计接口不查询 Cloudflare，已缓存的旧页面也会隐藏访问次数。</p>
    <p>访问统计开关：<span class="badge ${viewsState.enabled ? 'ok' : 'warn'}">${viewsState.enabled ? '已开启' : '已关闭'}</span></p>
    <form method="post" action="/admin/settings/cloudflare/views">
      ${csrfField(csrf)}
      <div class="form-actions">
        <label class="check"><input type="checkbox" name="enabled" value="1" ${viewsState.enabled ? raw('checked') : ''}> 启用 Cloudflare 访问统计</label>
        <button class="btn primary" type="submit">保存统计开关</button>
      </div>
    </form>
    <h3 style="font-size:var(--fs-md);margin:18px 0 8px">凭据状态</h3>
    <p>配置状态：<span class="badge ${cloudflareState.configured ? 'ok' : 'warn'}">${cloudflareState.configured ? '已配置' : '未配置'}</span></p>
    ${cloudflareState.configured
      ? html`<p class="hint">服务器环境变量已就绪。凭据仅在服务端读取，不会在后台展示或允许编辑。</p>`
      : html`<p class="hint">请在服务器 <code class="inline">.env</code>（及部署配置）中补齐缺失项；API Token 用于缓存刷新需授予目标站点 Zone → Cache Purge → Purge 权限，用于访问统计需补充只读 Zone → Analytics → Read 权限（禁止使用 Global API Key），凭据仅在服务端读取，不会在后台展示或允许编辑。${cfMissingText ? html`当前缺失或无效：<code class="inline">${cfMissingText}</code>。` : ''}</p>`}
    <p>访问统计配置状态：<span class="badge ${viewsState.configured ? 'ok' : 'warn'}">${viewsState.configured ? '已配置' : '未配置'}</span></p>
    ${viewsState.configured
      ? html`<p class="hint">访问统计所需环境变量已就绪（API Token 需具备只读 Zone → Analytics → Read 权限）。凭据仅在服务端读取，不会在后台展示或允许编辑。</p>`
      : html`<p class="hint">请补齐缺失项，并确认 API Token 已增加只读 Zone → Analytics → Read 权限；凭据仅在服务端读取，不会在后台展示或允许编辑。${viewsMissingText ? html`当前缺失或无效：<code class="inline">${viewsMissingText}</code>。` : ''}</p>`}
  </section>

  <section class="panel" id="backup">
    <h2>数据备份</h2>
    <p class="desc">按下列策略自动备份到服务器 <code class="inline">${info.backupDir}</code>；部署升级前也会备份一次。每次备份后按保留规则清理旧文件，始终保留最新一份。</p>
    <div class="stats" style="margin-bottom:16px">
      <div class="stat"><b>${backup.files.length}</b><span>现有备份</span></div>
      <div class="stat"><b>${mb(backup.totalSize)}</b><span>备份占用</span></div>
      <div class="stat"><b>${backup.disk ? gb(backup.disk.free) : '—'}</b><span>磁盘可用${backup.disk ? `（共 ${gb(backup.disk.total)}）` : ''}</span></div>
      <div class="stat"><b style="font-size:var(--fs-lg)">${backup.last ? dateTime(new Date(backup.last).toISOString()) : '尚无'}</b><span>最近备份</span></div>
      <div class="stat"><b style="font-size:var(--fs-lg)">${backup.policy.enabled ? (backup.next <= Date.now() ? '即将执行' : dateTime(new Date(backup.next).toISOString())) : '已停用'}</b><span>下次自动备份</span></div>
    </div>
    <form method="post" action="/admin/settings/backup-policy">
      ${csrfField(csrf)}
      <div class="grid-2">
        <div class="field"><label for="bk-int">备份周期</label>
          <select id="bk-int" name="intervalHours">
            ${[[6, '每 6 小时'], [12, '每 12 小时'], [24, '每天'], [48, '每 2 天'], [72, '每 3 天'], [168, '每周'], [720, '每 30 天']].map(([v, l]) => html`<option value="${v}" ${backup.policy.intervalHours === v ? raw('selected') : ''}>${l}</option>`)}
            ${![6, 12, 24, 48, 72, 168, 720].includes(backup.policy.intervalHours) ? html`<option value="${backup.policy.intervalHours}" selected>每 ${backup.policy.intervalHours} 小时</option>` : ''}
          </select></div>
        <div class="field"><label for="bk-count">最多保留份数</label><input id="bk-count" name="keepCount" type="number" min="0" max="1000" value="${backup.policy.keepCount}"><span class="hint">0 表示不限。</span></div>
        <div class="field"><label for="bk-days">最长保留天数</label><input id="bk-days" name="keepDays" type="number" min="0" max="3650" value="${backup.policy.keepDays}"><span class="hint">0 表示不限。</span></div>
        <div class="field"><label for="bk-mb">备份总量上限（MB）</label><input id="bk-mb" name="maxMB" type="number" min="0" value="${backup.policy.maxMB}"><span class="hint">超出时从最旧的开始删除；0 表示不限。</span></div>
      </div>
      <div class="form-actions">
        <label class="check"><input type="checkbox" name="enabled" value="1" ${backup.policy.enabled ? raw('checked') : ''}> 启用自动备份</label>
        <button class="btn primary" type="submit">保存策略并清理</button>
      </div>
    </form>
    <div class="form-actions" style="margin-top:16px">${postForm('/admin/settings/backup', csrf, html`<button class="btn" type="submit">立即备份</button>`)}</div>
    ${backup.files.length ? html`<div class="tbl-wrap" style="margin-top:12px"><table class="tbl"><thead><tr><th>文件</th><th>时间</th><th class="num">大小</th><th></th></tr></thead><tbody>
      ${backupRows.items.map((b, k) => { const i = backupRows.offset + k; return html`<tr><td><code class="inline">${b.name}</code>${i === 0 ? html` <span class="badge ok">最新</span>` : ''}</td><td class="nowrap">${dateTime(new Date(b.mtime).toISOString())}</td><td class="num">${mb(b.size)}</td>
        <td><div class="row-actions"><a class="btn sm" href="/admin/backups/${b.name}">下载</a>${i > 0 ? postForm(`/admin/backups/${b.name}/delete`, csrf, confirmBtn('删除', '确认删除')) : ''}</div></td></tr>`; })}
    </tbody></table></div>${backupRows.pages > 1 ? html`<nav class="settings-pager" aria-label="备份分页">${backupRows.page > 1 ? html`<a class="btn sm" href="/admin/settings?backupPage=${backupRows.page - 1}#backup">上一页</a>` : ''}<span>第 ${backupRows.page} / ${backupRows.pages} 页（共 ${backup.files.length} 份）</span>${backupRows.page < backupRows.pages ? html`<a class="btn sm" href="/admin/settings?backupPage=${backupRows.page + 1}#backup">下一页</a>` : ''}</nav>` : ''}` : ''}
  </section>

  <section class="panel" id="runtime">
    <h2>运行信息</h2>
    <dl class="kv">
      <dt>程序版本</dt><dd>${info.version}</dd>
      <dt>Node.js</dt><dd>${info.node}</dd>
      <dt>数据库</dt><dd>${info.dbPath}（${info.dbSize}）</dd>
      <dt>对外地址</dt><dd>${info.publicUrl || '未配置，按请求推断'}</dd>
      <dt>启动时间</dt><dd>${dateTime(info.startedAt)}</dd>
    </dl>
  </section>`;
  return adminLayout({ title: '设置', body, nav: 'settings', csrf, ...rest });
}

// ---------- 报告类型 ----------
const STYLE_LABEL = { default: '普通', consensus: '讨论组样式' };

// 图标选择：单选按钮网格，form 为空时属于所在表单
function iconPicker(current, form = '', idPrefix = 'ico') {
  const cur = CAT_ICONS[current] || CAT_ICONS.document;
  return html`<div class="icon-panel">
    <div class="icon-grid" role="radiogroup" aria-label="选择图标">
      ${Object.entries(CAT_ICONS).map(([k, ic]) => html`<label class="icon-opt" title="${ic.name}">
        <input type="radio" name="icon" value="${k}" data-name="${ic.name}" ${form ? raw(`form="${esc(form)}"`) : ''} ${k === current ? raw('checked') : ''} id="${idPrefix}-${k}">
        <span>${catIcon(k, { size: 22 })}</span><span class="visually-hidden">${ic.name}</span>
      </label>`)}
    </div>
    <p class="icon-caption" aria-live="polite">当前选择：<b data-icon-name>${cur.name}</b></p>
  </div>`;
}

export function categoriesPage({ cats, csrf, draftCount = 0, ...rest }) {
  const body = html`
  ${reportTabs('categories', draftCount)}
  <div class="page-head"><div><h1>报告类型</h1><p>类型决定前台的分类筛选与悬浮说明。标识用于链接（/?cat=标识），创建后不可修改；“讨论组样式”会显示三色标记与讨论组介绍。</p></div></div>
  <section class="panel">
    <h2>现有类型</h2>
    <p class="desc">系统类型被发布命令使用，不能删除；其他类型在没有报告时可以删除。</p>
    <div class="cat-head"><span>标识</span><span>图标</span><span>名称</span><span>说明（前台悬浮提示）</span><span>样式</span><span>排序</span><span></span></div>
    ${cats.map((c) => html`<div class="cat-row">
      <form id="cat-${c.key}" method="post" action="/admin/categories/${c.key}" hidden>${csrfField(csrf)}</form>
      <div><code class="inline">${c.key}</code><span class="sub">${c.reports} 篇报告${c.system ? '，系统类型' : ''}</span></div>
      <details class="icon-pick">
        <summary title="更换图标"><span class="ip-ico" data-icon-preview>${catIcon(c.icon, { size: 22 })}</span><span class="ip-name" data-icon-name>${(CAT_ICONS[c.icon] || CAT_ICONS.document).name}</span><span class="ip-hint">更换</span></summary>
        ${iconPicker(c.icon, `cat-${c.key}`, `ico-${c.key}`)}
      </details>
      <input class="input" name="name" value="${c.name}" form="cat-${c.key}" required maxlength="20" aria-label="名称">
      <textarea class="input" name="description" form="cat-${c.key}" rows="3" maxlength="300" aria-label="说明">${c.description}</textarea>
      <select class="input" name="style" form="cat-${c.key}" aria-label="样式">${Object.entries(STYLE_LABEL).map(([k, l]) => html`<option value="${k}" ${c.style === k ? raw('selected') : ''}>${l}</option>`)}</select>
      <input class="input" name="sort" type="number" value="${c.sort}" form="cat-${c.key}" aria-label="排序">
      <div class="row-actions">
        <button class="btn sm" type="submit" form="cat-${c.key}">保存</button>
        ${!c.system && !c.reports ? postForm(`/admin/categories/${c.key}/delete`, csrf, confirmBtn('删除', '确认删除')) : ''}
      </div>
    </div>`)}
  </section>
  <form class="panel" method="post" action="/admin/categories">
    ${csrfField(csrf)}
    <h2>新增类型</h2>
    <div class="grid-2">
      <div class="field"><label for="c-key">标识</label><input id="c-key" name="key" required pattern="[a-z][a-z0-9-]{1,31}" placeholder="例如：review"><span class="hint">小写字母开头，只含小写字母、数字、短横线。</span></div>
      <div class="field"><label for="c-name">名称</label><input id="c-name" name="name" required maxlength="20" placeholder="例如：复盘总结"></div>
      <div class="field"><span class="field-label">图标</span>${iconPicker('document', '', 'ico-new')}<span class="hint">前台列表中标题左侧与分类名前显示。</span></div>
      <div class="field"><label for="c-style">样式</label><select id="c-style" name="style">${Object.entries(STYLE_LABEL).map(([k, l]) => html`<option value="${k}">${l}</option>`)}</select></div>
      <div class="field"><label for="c-sort">排序</label><input id="c-sort" name="sort" type="number" value="${(cats.length + 1) * 10}"><span class="hint">数字小的排在前面。</span></div>
    </div>
    <div class="field"><label for="c-desc">说明</label><textarea id="c-desc" name="description" maxlength="300" placeholder="一两句话说明这类报告是什么，显示在前台分类的悬浮提示中"></textarea></div>
    <button class="btn primary" type="submit">新增</button>
  </form>`;
  return adminLayout({ title: '报告类型', body, nav: 'reports', csrf, draftCount, ...rest });
}

// ---------- 关联分组 ----------
export function groupsPage({ groups, csrf, draftCount = 0, ...rest }) {
  const body = html`
  ${reportTabs('groups', draftCount)}
  <div class="page-head"><div><h1>关联分组</h1><p>同一主题拆分成的多篇报告放进一个分组：前台清单合并为一组展示，报告页显示组内导航与上一篇、下一篇。</p></div></div>
  ${groups.length ? html`<div class="tbl-wrap" style="margin-bottom:20px"><table class="tbl">
    <thead><tr><th>分组</th><th class="num">报告数</th><th>最近更新</th><th>操作</th></tr></thead>
    <tbody>${groups.map((g) => html`<tr>
      <td class="title-cell"><a href="/admin/groups/${g.id}">${g.title}</a><span class="sub">/g/${g.slug}${g.description ? `，${g.description}` : ''}</span></td>
      <td class="num">${g.members}</td>
      <td class="nowrap">${dateTime(g.updated_at)}</td>
      <td><div class="row-actions"><a class="btn sm" href="/admin/groups/${g.id}">编辑</a><a class="btn sm" href="/g/${encodeURIComponent(g.slug)}" target="_blank" rel="noopener">查看</a></div></td>
    </tr>`)}</tbody></table></div>` : html`<div class="panel empty"><strong>还没有分组</strong>在下方新建，或在报告详情页加入分组。</div>`}
  <form class="panel" method="post" action="/admin/groups">
    ${csrfField(csrf)}
    <h2>新建分组</h2>
    <div class="grid-2">
      <div class="field"><label for="g-title">名称</label><input id="g-title" name="title" required maxlength="80" placeholder="例如：某平台演进"></div>
      <div class="field"><label for="g-slug">链接标识</label><input id="g-slug" name="slug" maxlength="80" placeholder="留空则按名称生成"></div>
    </div>
    <div class="field"><label for="g-desc">说明</label><textarea id="g-desc" name="description" maxlength="400" placeholder="这组报告共同回答的问题、建议的阅读顺序"></textarea></div>
    <button class="btn primary" type="submit">新建并添加报告</button>
  </form>`;
  return adminLayout({ title: '关联分组', body, nav: 'reports', csrf, draftCount, ...rest });
}

export function groupEditPage({ group, members, candidates, primaryId = null, csrf, draftCount = 0, ...rest }) {
  const body = html`
  ${reportTabs('groups', draftCount)}
  <div class="page-head">
    <div><h1>${group.title}</h1><p>关联分组，${members.length} 篇报告。前台地址 <a href="/g/${encodeURIComponent(group.slug)}" target="_blank" rel="noopener">/g/${group.slug}</a></p></div>
  </div>
  <section class="panel">
    <h2>组内报告与顺序</h2>
    <p class="desc">顺序决定组内排列与上一篇、下一篇。主报告在首页“分组呈现”时代表整组，与其他报告同样展示，同组其他报告依附在它下方；未指定时取顺序第一篇。只有已上架且公开的报告会出现在前台。</p>
    ${members.length ? html`<form method="post" action="/admin/groups/${group.id}/order">
      ${csrfField(csrf)}
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th style="width:90px">顺序</th><th style="width:80px">主报告</th><th>报告</th><th>类型</th><th>状态</th><th></th></tr></thead>
        <tbody>${members.map((r) => html`<tr>
          <td><input class="input" type="number" min="1" max="99" name="o:${r.id}" value="${r.group_order || ''}" style="width:72px" aria-label="${r.title} 的顺序"></td>
          <td><label class="check" title="设为主报告"><input type="radio" name="primary" value="${r.id}" ${r.id === primaryId ? raw('checked') : ''} aria-label="将 ${r.title} 设为主报告">${r.id === primaryId && !group.primary_report_id ? html`<span class="muted" style="font-size:var(--fs-xs);white-space:nowrap">默认</span>` : ''}</label></td>
          <td class="title-cell"><a href="/admin/reports/${r.id}">${r.title}</a><span class="sub">${r.cur_label || ''}</span></td>
          <td class="nowrap">${catName(r.category)}</td>
          <td>${statusBadge(r.status)}${r.visibility === 'private' ? html` <span class="badge warn">私密</span>` : ''}</td>
          <td><button class="btn sm danger" type="submit" formaction="/admin/groups/${group.id}/remove/${r.id}">移出</button></td>
        </tr>`)}</tbody></table></div>
      <div class="form-actions" style="margin-top:12px"><button class="btn primary" type="submit">保存顺序与主报告</button></div>
    </form>` : html`<p class="muted" style="margin:0">分组里还没有报告。</p>`}
    <form class="form-actions" method="post" action="/admin/groups/${group.id}/add" style="margin-top:16px">
      ${csrfField(csrf)}
      <select name="report_id" class="input" style="width:auto;min-width:0;flex:1 1 240px" required aria-label="添加报告">
        <option value="">选择要加入的报告</option>
        ${candidates.map((r) => html`<option value="${r.id}">${r.title}${r.group_id ? '（将从原分组移出）' : ''}</option>`)}
      </select>
      <button class="btn" type="submit">加入分组</button>
    </form>
  </section>
  <form class="panel" method="post" action="/admin/groups/${group.id}">
    ${csrfField(csrf)}
    <h2>分组信息</h2>
    <div class="grid-2">
      <div class="field"><label for="g-title">名称</label><input id="g-title" name="title" value="${group.title}" required maxlength="80"></div>
      <div class="field"><label for="g-slug">链接标识</label><input id="g-slug" name="slug" value="${group.slug}" maxlength="80"><span class="hint">修改后旧链接失效。</span></div>
    </div>
    <div class="field"><label for="g-desc">说明</label><textarea id="g-desc" name="description" maxlength="400">${group.description}</textarea></div>
    <button class="btn primary" type="submit">保存</button>
  </form>
  <section class="panel warn-zone">
    <h2>删除分组</h2>
    <p class="desc">只删除分组本身，组内报告保留，恢复为独立展示。</p>
    ${postForm(`/admin/groups/${group.id}/delete`, csrf, confirmBtn('删除分组', '再次点击确认删除', 'btn danger'))}
  </section>`;
  return adminLayout({ title: group.title, body, nav: 'reports', csrf, draftCount, ...rest });
}
export { csrfField, confirmBtn, postForm };
