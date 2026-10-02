// 页面骨架：顶栏（标志、导航、主题切换）、页脚
import { html, raw } from '../lib/html.js';
import { config } from '../config.js';
import { logoMark } from './mark.js';
import { categories } from '../lib/categories.js';

export const icons = {
  moon: raw('<svg class="i-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>'),
  sun: raw('<svg class="i-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>'),
  list: raw('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>'),
  close: raw('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>'),
  download: raw('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg>'),
  rss: raw('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M5 11a8 8 0 0 1 8 8M5 5a14 14 0 0 1 14 14"/><circle cx="6" cy="18" r="1.3" fill="currentColor"/></svg>'),
  arrowLeft: raw('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>'),
  lock: raw('<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>'),
};

export function themeToggle() {
  return html`<button type="button" class="icon-btn theme-toggle" data-theme-toggle aria-label="切换亮色或暗色主题" title="切换主题">${icons.moon}${icons.sun}</button>`;
}

// 标志组合：图形 + 中文字标 + 英文副标
export function brand(href = '/', suffix = '') {
  return html`<a class="brand" href="${href}" aria-label="${config.siteTitle}${suffix}，返回首页">
    ${logoMark({ size: 36 })}
    <span class="brand-text"><span class="brand-name">${config.brandName}${suffix}</span><span class="brand-sub">${config.brandSub}</span></span>
  </a>`;
}

/**
 * @param {object} p
 * @param {string} p.title 页面标题
 * @param {*} p.body 主体 HTML
 * @param {string} [p.nav] 当前导航项：reports | topics | about
 * @param {string} [p.description]
 * @param {boolean} [p.noindex]
 * @param {boolean} [p.progress] 顶栏显示阅读进度条
 * @param {*} [p.head] 额外 head 内容
 * @param {string} [p.assetVer]
 * @param {boolean} [p.isAdmin]
 */
export function layout(p) {
  const v = p.assetVer || '1';
  const fullTitle = p.title ? `${p.title} | ${config.siteTitle}` : config.siteTitle;
  const year = new Date().getFullYear();
  return html`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${fullTitle}</title>
<meta name="description" content="${p.description || config.siteTagline}">
${p.noindex ? raw('<meta name="robots" content="noindex, nofollow">') : ''}
<meta name="theme-color" content="#f2f3ef" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#101315" media="(prefers-color-scheme: dark)">
<link rel="icon" href="/static/favicon.svg?v=${v}" type="image/svg+xml">
<link rel="alternate" type="application/rss+xml" title="${config.siteTitle}" href="/feed.xml">
<link rel="preload" href="/static/fonts/InstrumentSerif-Regular.ttf" as="font" type="font/ttf" crossorigin>
<script src="/static/js/theme-init.js?v=${v}"></script>
<link rel="stylesheet" href="/static/css/site.css?v=${v}">
${p.head || ''}
</head>
<body class="${p.bodyClass || ''}">
<a class="skip-link" href="#main">跳到正文</a>
<header class="topbar">
  <div class="wrap">
    ${brand()}
    <span class="spacer"></span>
    <nav class="nav" aria-label="主导航">
      <a class="hide-sm" href="/" ${p.nav === 'reports' ? raw('aria-current="page"') : ''}>全部报告</a>
      <a href="/topics" ${p.nav === 'topics' ? raw('aria-current="page"') : ''}><span class="nav-long">讨论</span>议题</a>
      <a href="/about" ${p.nav === 'about' ? raw('aria-current="page"') : ''}>关于<span class="nav-long">讨论组</span></a>
      ${p.isAdmin ? html`<a class="hide-sm" href="/admin">后台</a>` : ''}
    </nav>
    <a class="icon-btn hide-sm" href="/feed.xml" aria-label="RSS 订阅" title="RSS 订阅">${icons.rss}</a>
    ${themeToggle()}
  </div>
  ${p.progress ? raw('<div class="read-progress" data-progress></div>') : ''}
</header>
<main id="main">${p.body}</main>
<footer class="site-foot">
  <div class="wrap">
    <div class="about">
      ${brand()}
      <p>${config.siteTagline}</p>
    </div>
    <div>
      <h2>浏览</h2>
      <ul>
        <li><a href="/">全部报告</a></li>
        ${categories().map((c) => html`<li><a href="/?cat=${c.key}">${c.name}</a></li>`)}
      </ul>
    </div>
    <div>
      <h2>了解</h2>
      <ul>
        <li><a href="/about">关于 AI 讨论组</a></li>
        <li><a href="/topics">讨论议题</a></li>
        <li><a href="/feed.xml">RSS 订阅</a></li>
      </ul>
    </div>
    <div class="base"><span>© ${year} ${config.siteTitle}</span><span>报告内容已按规则脱敏后发布</span></div>
  </div>
</footer>
<script src="/static/js/site.js?v=${v}" defer></script>
</body>
</html>`;
}
