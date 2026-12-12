// 页面骨架：顶栏（标志、导航、主题切换）、页脚
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { html, raw } from '../lib/html.js';
import { config } from '../config.js';
import { logoMark } from './mark.js';
import { categories } from '../lib/categories.js';
import { trustedSiteOrigin, canonicalUrl } from '../lib/site-url.js';

// 社交分享图（scripts/og-image.mjs 生成）：静态资源按一年不可变缓存，
// 地址带内容摘要作版本号，重新生成图片后分享平台与 CDN 会取到新图
const OG_IMAGE = { path: '/static/img/og-cover.png', width: 1200, height: 630 };
try {
  const hash = createHash('sha1').update(readFileSync(new URL('../../public/img/og-cover.png', import.meta.url))).digest('hex');
  OG_IMAGE.path += `?v=${hash.slice(0, 10)}`;
} catch {
  // 图片缺失时保留原路径
}

// 分享卡片元信息（微信、Telegram、X 等读取）：绝对地址只取显式配置的 PUBLIC_URL，
// 不按请求 Host 拼接，避免页面里出现被伪造的主机名；未配置时省略 og:url 与 og:image，卡片只有文字
function shareMeta(p, description) {
  const origin = trustedSiteOrigin(config.publicUrl);
  return html`<meta property="og:site_name" content="${config.siteTitle}">
<meta property="og:type" content="${p.ogType || 'website'}">
<meta property="og:title" content="${p.title || config.siteTitle}">
<meta property="og:description" content="${description}">
<meta property="og:locale" content="zh_CN">
${origin && p.path ? html`<meta property="og:url" content="${origin}${p.path}">` : ''}
${origin ? html`<meta property="og:image" content="${origin}${OG_IMAGE.path}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="${OG_IMAGE.width}">
<meta property="og:image:height" content="${OG_IMAGE.height}">
<meta property="og:image:alt" content="${config.siteTitle}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${origin}${OG_IMAGE.path}">` : html`<meta name="twitter:card" content="summary">`}`;
}

// 规范地址：与 og:url 同源同路径，告诉搜索引擎带呈现方式、跟踪参数等变体的地址以哪一个为准。
// noindex 页面不输出，避免与“不索引”互相矛盾；未配置 PUBLIC_URL 时省略（不按请求 Host 拼接）
function canonicalLink(p) {
  const url = canonicalUrl(config.publicUrl, p.path);
  return url && !p.noindex ? html`<link rel="canonical" href="${url}">` : '';
}

// 结构化数据（JSON-LD，https://schema.org）：内容来自报告标题、摘要等可由上传者控制的文本，
// 序列化后再转义 < > & 与 U+2028/U+2029，防止提前闭合 script 标签
export function jsonLdText(data) {
  return JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function jsonLd(data) {
  return data ? raw(`<script type="application/ld+json">${jsonLdText(data)}</script>`) : '';
}

/** 结构化数据中的绝对地址与分享图，未配置 PUBLIC_URL 时为空（页面不输出 JSON-LD） */
export function siteRefs() {
  const origin = trustedSiteOrigin(config.publicUrl);
  return origin ? { origin, image: `${origin}${OG_IMAGE.path}`, orgId: `${origin}/#organization`, siteId: `${origin}/#website` } : null;
}

export const icons = {
  moon: raw('<svg class="i-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>'),
  sun: raw('<svg class="i-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>'),
  list: raw('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>'),
  close: raw('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>'),
  download: raw('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg>'),
  rss: raw('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M5 11a8 8 0 0 1 8 8M5 5a14 14 0 0 1 14 14"/><circle cx="6" cy="18" r="1.3" fill="currentColor"/></svg>'),
  share: raw('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/></svg>'),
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
 * @param {string} [p.path] 页面规范路径（以 / 开头、已编码），用于分享卡片的 og:url
 * @param {string} [p.ogType] 分享卡片类型：website（默认）| article
 * @param {boolean} [p.noindex]
 * @param {boolean} [p.followLinks] noindex 页面是否允许跟踪链接，默认仍为 nofollow
 * @param {object} [p.jsonLd] 结构化数据（JSON-LD 对象），由 siteRefs() 提供的绝对地址构造
 * @param {boolean} [p.progress] 顶栏显示阅读进度条
 * @param {*} [p.head] 额外 head 内容
 * @param {string} [p.assetVer]
 * @param {boolean} [p.isAdmin]
 */
export function layout(p) {
  const v = p.assetVer || '1';
  // 首页标题可单独配置（含检索词），其他页面为“页面标题 | 站点名”
  const fullTitle = p.title ? `${p.title} | ${config.siteTitle}` : (config.siteHomeTitle || config.siteTitle);
  const year = new Date().getFullYear();
  const description = p.description || config.siteTagline;
  return html`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${fullTitle}</title>
<meta name="description" content="${description}">
${shareMeta(p, description)}
${canonicalLink(p)}
${p.noindex ? html`<meta name="robots" content="${p.followLinks ? 'noindex' : 'noindex, nofollow'}">` : ''}
${jsonLd(p.jsonLd)}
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
      <a href="/briefings" ${p.nav === 'briefings' ? raw('aria-current="page"') : ''}>科技资讯</a>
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
        <li><a href="/briefings">科技资讯</a></li>
        ${categories().map((c) => html`<li><a href="/?cat=${c.key}">${c.name}</a></li>`)}
      </ul>
    </div>
    <div>
      <h2>了解</h2>
      <ul>
        <li><a href="/about">关于 AI 讨论组</a></li>
        <li><a href="/topics">讨论议题</a></li>
        <li><a href="/feed.xml">RSS 订阅</a></li>
        <li><a href="https://github.com/zxq1002/AI-SOTA" target="_blank" rel="noopener noreferrer">GitHub 项目</a></li>
        <li><a href="mailto:win@aisota.win">联系邮箱：win@aisota.win</a></li>
      </ul>
    </div>
    <div class="base"><span>© ${year} ${config.siteTitle}</span><span>报告内容已按规则脱敏后发布</span></div>
  </div>
</footer>
<script src="/static/js/site.js?v=${v}" defer></script>
</body>
</html>`;
}
