// 前台页面：首页、报告阅读、关于讨论组、口令页、错误页
import { html, raw, esc, day, dateTime } from '../lib/html.js';
import { layout, icons, siteRefs } from './layout.js';
import { logoMark, dial } from './mark.js';
import { config } from '../config.js';
import { categories, catName, catDesc, isConsensus, catIconKey } from '../lib/categories.js';
import { catIcon } from './cat-icons.js';
import { GROUP } from '../content/group.js';
import { plainText } from '../lib/meta.js';
import { subscribeBox } from './subscriptions.js';
import { qrSvg } from '../lib/qr.js';
import { shortPath } from '../lib/short-code.js';
import { reportBadges } from './report-badges.js';

// 比较用的归一化：去掉 Markdown 标记、空白与标点，只保留文字
const normForCompare = (s) => plainText(s).replace(/[\s>#*_`|~\-—…·，。、；：:,.;!?！？“”"'‘’()（）\[\]【】《》<>]/g, '').toLowerCase();

// 摘要是否就是正文开头的内容：在正文前 300 个字（去掉标记、空白与标点后）内原样出现才算
// 命中时报告页不再重复显示；摘要出现在长表格、目录之后时，标题下的摘要仍作为导读显示
export const SUMMARY_LEAD_CHARS = 300;
export function summaryAtStart(summary, content) {
  const s = normForCompare(String(summary || '').replace(/…$/, ''));
  if (!s) return true;
  const i = normForCompare(content).indexOf(s);
  return i >= 0 && i < SUMMARY_LEAD_CHARS;
}

export function fmtWords(n) {
  if (!n) return '';
  return n >= 10000 ? `${(n / 10000).toFixed(1).replace(/\.0$/, '')} 万字` : `${n.toLocaleString('zh-CN')} 字`;
}

export function readMinutes(n) {
  const m = Math.max(1, Math.round((n || 0) / 400));
  return m >= 60 ? `约 ${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分钟` : ''}` : `约 ${m} 分钟`;
}

// 首页大标题：“|” 为强制换行（不显示）；每行内在中文逗号、分号、冒号后允许断行
export function headlineHtml(text) {
  const lines = String(text).split('|').map((s) => s.trim()).filter(Boolean);
  const segs = (line) => line.split(/(?<=[，,；;：:])/).map((seg) => html`<span class="hl-seg">${seg}</span>`);
  if (lines.length <= 1) return segs(lines[0] || '');
  return lines.map((line) => html`<span class="hl-line">${segs(line)}</span>`);
}

function qs(base, params) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) u.set(k, v);
  const s = u.toString();
  return s ? `${base}?${s}` : base;
}

function highlight(text, q) {
  const terms = [...new Set(String(q || '').trim().split(/\s+/).filter(Boolean).slice(0, 5))]
    .sort((a, b) => b.length - a.length);
  if (!terms.length) return raw(esc(text));
  const pattern = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return raw(String(text).split(pattern).map((part, i) => i % 2 ? `<mark>${esc(part)}</mark>` : esc(part)).join(''));
}

const triad = () => raw('<span class="triad" aria-hidden="true"><i></i><i></i><i></i></span>');

// 分类标记：分类图标 + 分类名。宽屏时标题左侧另有悬挂图标，此处图标由样式隐藏
const catLabel = (key, size = 16) => html`${catIcon(catIconKey(key), { size, cls: 'meta-ico' })}${catName(key)}`;
const hangIcon = (key) => html`<span class="hang-ico" title="${catName(key)}">${catIcon(catIconKey(key), { size: 22 })}</span>`;

/**
 * 分类说明悬浮提示：鼠标悬停或键盘聚焦触发，触屏可点按 ⓘ
 * @param {string} kind discussion | external
 * @param {*} trigger 触发元素（通常是分类链接）
 * @param {object} o { align: 'right', id: 确定性元素 ID, button: false 不输出“说明”按钮（由触发元素自带 aria-describedby） }
 */
export function categoryTip(kind, trigger, o = {}) {
  if (!catDesc(kind)) return trigger;
  const id = o.id || `tip-${kind}`;
  const cons = isConsensus(kind);
  const tip = html`<span class="tip ${o.align === 'right' ? 'right' : ''}" role="tooltip" id="${id}">
    <strong>${cons ? triad() : ''}${catName(kind)}</strong>${catDesc(kind)}
    ${cons ? html`<br><a href="/about">了解 AI 讨论组的运行机制</a>` : ''}
  </span>`;
  if (o.button === false) return html`<span class="tip-wrap">${trigger}${tip}</span>`;
  return html`<span class="tip-wrap">${trigger}<button type="button" class="tip-btn" aria-describedby="${id}" aria-label="${catName(kind)}是什么">说明</button>${tip}</span>`;
}


// 报告行：分组呈现时主报告也用这一模板，同组其他报告以依附列表挂在行下
function entryRow(r, { q, snippet, attach = null, group = null, snippets = {}, assetVer }) {
  const isD = isConsensus(r.category);
  const date = r.cur_doc_date || day(r.published_at || r.created_at);
  const g = attach ? attach.group : group;
  return html`<li class="entry ${isD ? 'is-discussion' : ''} ${attach ? 'has-attached' : ''}">
    <a class="row" href="/r/${encodeURIComponent(r.slug)}">
      <div class="folio">
        ${r.cur_label ? html`<span class="ver" title="文档版本">${r.cur_label}</span>` : html`<span class="ver none" title="文档未标注版本">—</span>`}
        <time datetime="${r.cur_doc_date || r.published_at || r.created_at}">${date}</time>
      </div>
      <div class="row-main">
        ${hangIcon(r.category)}
        <h3>${q ? highlight(r.title, q) : r.title}${reportBadges(r, { assetVer })}</h3>
        ${r.summary ? html`<p class="summary">${q ? highlight(r.summary, q) : r.summary}</p>` : ''}
        ${snippet ? html`<p class="hit"><span class="hit-label">正文命中</span>${highlight(snippet, q)}</p>` : ''}
        <div class="meta">
          ${r.pinned ? html`<span class="pin">置顶</span>` : ''}
          <span class="cat" title="${catDesc(r.category)}">${catLabel(r.category)}</span>
          ${r.cur_label ? html`<span class="meta-ver">${r.cur_label}</span>` : ''}
          <time class="meta-date" datetime="${r.cur_doc_date || r.published_at || r.created_at}">${date}</time>
          ${r.cur_words ? html`<span>${fmtWords(r.cur_words)}</span>` : ''}
          ${!attach && g ? html`<span class="grp-tag">关联分组：${g.title}</span>` : ''}
          ${r.tags ? r.tags.split(',').map((t) => html`<span class="tag">${t}</span>`) : ''}
        </div>
      </div>
    </a>
    ${attach ? attachedBlock(attach, { q, snippets, assetVer }) : ''}
  </li>`;
}

// 依附列表：同组其他报告，每篇一行，视觉上从属于主报告
function attachedBlock(it, { q, snippets, assetVer }) {
  const g = it.group;
  const hidden = it.total - 1 - it.attached.length;
  if (!it.attached.length && hidden <= 0) return '';
  return html`<div class="attached">
    <p class="att-head">关联分组 <a href="/g/${encodeURIComponent(g.slug)}">${g.title}</a><span>${it.attached.length ? `同组还有 ${it.attached.length} 篇` : ''}${hidden > 0 ? `${it.attached.length ? '，' : ''}另有 ${hidden} 篇不在当前筛选中` : ''}</span></p>
    ${it.attached.length ? html`<ol class="att-list">
      ${it.attached.map((m) => html`<li class="${isConsensus(m.category) ? 'is-discussion' : ''}">
        <a href="/r/${encodeURIComponent(m.slug)}">
          <span class="t">${q ? highlight(m.title, q) : m.title}${reportBadges(m, { assetVer, compact: true })}</span>
          <span class="c">${catIcon(catIconKey(m.category), { size: 14 })}${catName(m.category)}</span>
          ${m.cur_label ? html`<span class="v">${m.cur_label}</span>` : ''}
        </a>
        ${snippets[m.id] ? html`<p class="hit"><span class="hit-label">正文命中</span>${highlight(snippets[m.id], q)}</p>` : ''}
      </li>`)}
    </ol>` : ''}
  </div>`;
}

export function homePage({ list, tags, q, cat, tag, snippets, counts, feature, view = 'group', isAdmin, assetVer }) {
  const filtered = !!(q || cat || tag);
  const showHero = !filtered && list.page === 1;
  // 首屏展示“最近更新的讨论组共识”（特色卡片）：统计标签里的年份在它的完整日期里也看得到
  const withFeature = showHero && !!feature;

  const hero = html`<section class="hero">
    <div class="wrap">
      <div>
        <h1>${headlineHtml(config.siteHeadline)}</h1>
        <p class="lead">${config.siteTagline}</p>
        <ul class="legend" aria-label="讨论组的工作方式">
          ${GROUP.points.map((p) => html`<li style="--c:var(--${p.color})">${p.text} <b>${p.strong}</b></li>`)}
        </ul>
        ${counts.all ? html`<dl class="hero-stats${withFeature ? ' has-feature' : ''}">
          ${categories().filter((c) => counts.byCat[c.key]).slice(0, 3).map((c) => html`<div><dt>篇${c.name}</dt><dd>${counts.byCat[c.key]}</dd></div>`)}
          ${counts.lastUpdated ? html`<div><dt>最近更新<span class="stat-year">（${day(counts.lastUpdated).slice(0, 4)} 年）</span></dt><dd>${day(counts.lastUpdated).slice(5)}</dd></div>` : ''}
        </dl>` : ''}
        <div class="hero-actions">
          <a class="btn primary lg" href="#reports">浏览报告</a>
          <a class="btn lg" href="/topics">提交讨论议题</a>
          <a class="btn lg" href="/about">了解 AI 讨论组</a>
        </div>
      </div>
      <div class="hero-art">${dial({ size: 520, flow: true, animate: true, id: 'hero-dial' })}</div>
    </div>
  </section>`;

  const featureBlock = withFeature ? html`<a class="feature" href="/r/${encodeURIComponent(feature.slug)}">
    <div class="kicker">${triad()}<b>最近更新的讨论组共识</b><span>${day(feature.cur_created_at)}</span></div>
    <div>
      <h2>${feature.title}</h2>
      ${feature.summary ? html`<p>${feature.summary}</p>` : ''}
      <div class="fmeta">
        ${feature.cur_words ? html`<span>${fmtWords(feature.cur_words)}，${readMinutes(feature.cur_words)}</span>` : ''}
        ${feature.tags ? html`<span>${feature.tags.split(',').join('、')}</span>` : ''}
      </div>
    </div>
    ${feature.cur_label ? html`<div class="big-ver" aria-label="文档版本 ${feature.cur_label}">${feature.cur_label}</div>` : ''}
  </a>` : '';

  const heading = q ? `搜索“${q}”` : tag ? `标签：${tag}` : cat ? catName(cat) : '全部报告';
  const cats = categories().filter((c) => counts.byCat[c.key] || c.key === cat);
  const segItem = (k, label, n) => {
    // 分类筛选条不再逐项放“说明”按钮：悬停或键盘聚焦分类链接即显示说明，分类页也会展示完整说明
    const described = k && catDesc(k) ? raw(` aria-describedby="${esc(`tip-${k}`)}"`) : '';
    const a = html`<a href="${qs('/', { cat: k, q, tag })}#reports" aria-current="${(cat || '') === k ? 'true' : 'false'}"${described}>${label}<small>${n}</small></a>`;
    return k ? categoryTip(k, a, { align: k === cats[cats.length - 1]?.key ? 'right' : '', button: false }) : a;
  };

  const body = html`
${showHero ? hero : ''}
<div class="wrap" id="reports">
  ${!showHero ? html`<section class="page-intro">
    ${cat && !q && !tag ? html`<h1>${isConsensus(cat) ? logoMark({ size: 42 }) : ''}${catName(cat)}</h1>
      <p>${catDesc(cat)}${isConsensus(cat) ? html` <a href="/about">了解讨论组如何运作</a>` : ''}</p>` : ''}
  </section>` : ''}
  ${featureBlock}
  <div class="list-head">
    <div class="lh-left">
      <h2>${heading}<small>${list.reports}</small></h2>
      <nav class="view-toggle" aria-label="呈现方式">
        <a href="${qs('/', { cat, q, tag, view: 'group' })}#reports" aria-current="${view === 'group' ? 'true' : 'false'}" title="同组报告依附在主报告下方">分组呈现</a>
        <a href="${qs('/', { cat, q, tag, view: 'flat' })}#reports" aria-current="${view === 'flat' ? 'true' : 'false'}" title="每篇报告单独列出">平铺呈现</a>
      </nav>
    </div>
    <div class="controls" role="search">
      ${counts.all ? html`<nav class="seg" aria-label="报告分类">
        ${segItem('', '全部', counts.all)}
        ${cats.map((c) => segItem(c.key, c.name, counts.byCat[c.key] || 0))}
      </nav>` : ''}
      <form class="search" method="get" action="/#reports">
        ${cat ? html`<input type="hidden" name="cat" value="${cat}">` : ''}
        ${tag ? html`<input type="hidden" name="tag" value="${tag}">` : ''}
        <label class="visually-hidden" for="q">搜索报告</label>
        <input id="q" name="q" type="search" value="${q || ''}" placeholder="搜索标题、摘要或正文" autocomplete="off">
        <button type="submit">搜索</button>
      </form>
    </div>
  </div>
  ${filtered ? html`<div class="active-filters" aria-label="当前筛选">
    ${q ? html`<span>关键词：${q}</span>` : ''}
    ${cat ? html`<span>分类：${catName(cat)}</span>` : ''}
    ${tag ? html`<span>标签：${tag}</span>` : ''}
    <a href="/#reports">清除全部条件</a>
  </div>` : ''}
  ${tags.length ? html`<details class="tag-filters" ${tag ? raw('open') : ''}>
    <summary>按标签筛选${tag ? `：${tag}` : ''}<span>共 ${tags.length} 个标签</span></summary>
    <nav class="tags-row" aria-label="标签">
    ${tag ? html`<a class="chip" href="${qs('/', { cat, q })}#reports">全部标签</a>` : ''}
    ${tags.map((t) => html`<a class="chip" href="${qs('/', { cat, q, tag: t.name === tag ? '' : t.name })}#reports" aria-current="${t.name === tag ? 'true' : 'false'}">${t.name}<small>${t.n}</small></a>`)}
    </nav>
  </details>` : ''}
  ${counts.all ? html`<p class="sort-note">置顶报告优先，其余按文档日期排序。${showHero && feature ? '上方展示最近更新的讨论组共识。' : ''}</p>` : ''}

  ${list.items.length ? html`<ol class="ledger">${list.items.map((it) => (it.type === 'group'
    ? entryRow(it.main, { q, snippet: snippets[it.main.id], attach: it, snippets, assetVer })
    : entryRow(it.report, { q, snippet: snippets[it.report.id], group: it.group, assetVer })))}</ol>`
    : html`<div class="empty">
    ${filtered
      ? (cat && !q && !tag
        ? html`<strong>“${catName(cat)}”下暂无文章</strong>这一类报告发布后会出现在这里。<a href="/">查看全部报告</a>`
        : html`<strong>没有找到匹配的报告</strong>换个关键词，或 <a href="/">查看全部报告</a>。`)
      : html`<strong>还没有上架的报告</strong>${isAdmin ? html`前往 <a href="/admin/upload">后台上传</a> 第一篇报告。` : '报告上架后会出现在这里。'}`}
  </div>`}

  ${list.pages > 1 ? html`<nav class="pager" aria-label="分页">
    ${list.page > 1 ? html`<a href="${qs('/', { cat, q, tag, page: list.page - 1 })}#reports">上一页</a>` : html`<span></span>`}
    <span>第 ${list.page} / ${list.pages} 页</span>
    ${list.page < list.pages ? html`<a href="${qs('/', { cat, q, tag, page: list.page + 1 })}#reports">下一页</a>` : html`<span></span>`}
  </nav>` : ''}
  <div class="list-end"></div>
</div>`;
  // 第 2 页起标题与规范地址带上页码，各页互不重复；呈现方式（view）不进入规范地址
  const pageNo = list.page > 1 ? list.page : 0;
  const baseTitle = q ? `搜索：${q}` : tag ? `标签：${tag}` : cat ? catName(cat) : '';
  return layout({
    title: pageNo ? `${baseTitle || '全部报告'}（第 ${pageNo} 页）` : baseTitle, body, isAdmin, assetVer,
    noindex: !!(q || tag), followLinks: !!tag && !q, nav: 'reports',
    path: qs('/', { cat, q, tag, page: pageNo || '' }),
    jsonLd: showHero ? homeJsonLd() : null,
  });
}

// 首页结构化数据：站点（WebSite）与发布机构（Organization），报告页以 @id 引用同一机构
function homeJsonLd() {
  const s = siteRefs();
  if (!s) return null;
  return {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebSite', '@id': s.siteId, url: `${s.origin}/`, name: config.siteTitle, description: config.siteTagline,
        inLanguage: 'zh-CN', publisher: { '@id': s.orgId } },
      orgNode(s),
    ],
  };
}

function orgNode(s) {
  return { '@type': 'Organization', '@id': s.orgId, name: config.siteTitle, url: `${s.origin}/` };
}

// 报告页结构化数据：技术文章（TechArticle）与面包屑（全部报告 > 分类 > 报告）
// 发布时间取报告首次上架时间，修改时间取当前版本的站内更新时间；
// 先保存、后上架的版本早于上架时间，此时修改时间取上架时间，不早于发布时间
function isoTime(t) {
  const d = new Date(t || '');
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function laterTime(a, b) {
  if (!a || !b) return a || b;
  return a > b ? a : b;
}

export function reportJsonLd({ report, version }) {
  const s = siteRefs();
  if (!s) return null;
  const url = `${s.origin}/r/${encodeURIComponent(report.slug)}`;
  const tags = report.tags ? report.tags.split(',').filter(Boolean) : [];
  const published = isoTime(report.published_at || report.created_at);
  const article = {
    '@type': 'TechArticle', '@id': `${url}#article`, url, mainEntityOfPage: url,
    headline: report.title,
    description: report.summary || undefined,
    image: [s.image],
    inLanguage: 'zh-CN',
    datePublished: published,
    dateModified: laterTime(isoTime(version.created_at), published),
    author: { '@id': s.orgId },
    publisher: { '@id': s.orgId },
    isPartOf: { '@id': s.siteId },
    articleSection: catName(report.category),
    keywords: tags.length ? tags.join(',') : undefined,
    wordCount: version.words || undefined,
    version: version.label || undefined,
  };
  const breadcrumb = {
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: '全部报告', item: `${s.origin}/` },
      { '@type': 'ListItem', position: 2, name: catName(report.category), item: `${s.origin}${qs('/', { cat: report.category })}` },
      { '@type': 'ListItem', position: 3, name: report.title, item: url },
    ],
  };
  // undefined 字段由 JSON.stringify 省略
  return { '@context': 'https://schema.org', '@graph': [article, breadcrumb, orgNode(s), { '@type': 'WebSite', '@id': s.siteId, url: `${s.origin}/`, name: config.siteTitle }] };
}

// 一级章节保持可见，子章节可折叠；无脚本时仍可使用完整目录。
function reportToc(toc) {
  const groups = [];
  for (const t of toc) {
    if (t.level === 1 || !groups.length) groups.push({ heading: t, children: [] });
    else groups.at(-1).children.push(t);
  }
  return html`<ol class="toc">${groups.map(({ heading: t, children }) => html`<li class="toc-group l${t.level}">
    <div class="toc-row"><a href="#${t.id}" data-toc-link>${t.text}</a>
      ${children.length ? html`<button type="button" class="toc-branch" data-toc-branch aria-expanded="true" aria-label="展开或收起：${t.text}" hidden>⌄</button>` : ''}</div>
    ${children.length ? html`<ol class="toc-children">${children.map((c) => html`<li class="l${c.level}"><a href="#${c.id}" data-toc-link>${c.text}</a></li>`)}</ol>` : ''}
  </li>`)}</ol>`;
}

// 分享卡片：短链接、复制按钮与二维码，以原生 popover 弹出。完整地址只取显式配置的 PUBLIC_URL
// （与分享卡片元信息一致，不按请求 Host 拼接）；未配置时只给出站内路径，由前台脚本按当前站点补全，不生成二维码
export function shareCard(report) {
  if (!report.short_code) return '';
  const path = shortPath(report.short_code);
  const s = siteRefs();
  const full = s ? `${s.origin}${path}` : '';
  return html`<div class="share-pop" id="share-pop" popover role="dialog" aria-labelledby="share-pop-title" data-share-pop>
  <div class="share-head">
    <h2 id="share-pop-title">分享这份报告</h2>
    <button type="button" class="icon-btn" popovertarget="share-pop" popovertargetaction="hide" aria-label="关闭">${icons.close}</button>
  </div>
  <p class="share-title">${report.title}</p>
  <label class="visually-hidden" for="share-url">短链接</label>
  <div class="share-row">
    <input id="share-url" class="share-url" readonly value="${full || path}" data-share-url>
    <button type="button" class="btn primary" data-share-copy hidden>复制链接</button>
  </div>
  ${full ? html`<figure class="share-qr">${raw(qrSvg(full, { size: 168, label: '报告短链接二维码' }))}<figcaption>扫码在手机上阅读</figcaption></figure>` : ''}
  ${report.visibility === 'private' ? html`<p class="hint">这是私密报告，对方打开链接后需要输入访问口令。</p>` : ''}
</div>`;
}

// 公开内容页的访问次数占位：默认隐藏，静态文案与端点保证 HTML/ETag 确定性；由 site.js 异步拉取填充。
export function pageViewsBlock(endpoint) {
  return html`<div class="page-views" data-page-views="${endpoint}" hidden aria-live="polite"><span>今日访问 <b data-views-today></b></span><span>近 30 天访问 <b data-views-last30></b></span></div>`;
}

// subscribe：订阅表单状态，null 不显示；{ adminOnly } 显示（公开订阅未开放时只对管理员显示）
export function reportPage({ report, version, versions, isAdmin, isHistory, canDownload, assetVer, group = null, members = [], primaryId = null, hiddenSections = [], subscribe = null, pageViewsEnabled = false }) {
  const toc = JSON.parse(version.toc || '[]');
  const showPageViews = Boolean(pageViewsEnabled) && report.status === 'published' && report.visibility === 'public' && !isHistory;
  // 中英对照块（en/zh 成对围栏）：阅读页提供对照/仅中文/仅英文切换，默认对照；切换由 site.js 记忆在本地
  const bi = /class="bi-pair"/.test(version.html || '');
  const base = `/r/${encodeURIComponent(report.slug)}`;
  const isD = isConsensus(report.category);
  // 历史版本页不提供分享：短链接总是指向当前版本
  const share = isHistory ? '' : shareCard(report);
  const statusNote = report.status !== 'published'
    ? html`<div class="notice">管理员预览：这篇报告${report.status === 'unpublished' ? '已下架' : '尚未上架'}，读者无法访问。</div>`
    : '';
  const privateNote = report.visibility === 'private' && isAdmin
    ? html`<div class="notice info">私密报告：读者需要输入访问口令才能阅读${report.password_hash ? '' : '（尚未设置口令，读者无法访问）'}。</div>`
    : '';
  const historyNote = isHistory && version.staged
    ? html`<div class="notice">管理员预览：暂存版本 r${version.seq}${version.label ? `（${version.label}）` : ''}，尚未上线，读者看不到。<a href="${base}">查看当前版本</a></div>`
    : isHistory
    ? html`<div class="notice">你正在查看历史版本 ${version.label || `r${version.seq}`}（${day(version.created_at)} 归档）。<a href="${base}">查看当前版本</a>${isAdmin && !version.public_visible ? '。该版本未对读者公开。' : ''}</div>`
    : '';

  // 只有管理员访问或后台预览时才传入：说明读者看不到哪些章节
  const historyHiddenNote = hiddenSections.length
    ? html`<div class="notice info">读者视图已隐藏版本与更新历史章节：${hiddenSections.map((t, i) => html`${i ? '、' : ''}“${t}”`)}。原文完整保留，可下载 Markdown 或在后台版本对比中查看。</div>`
    : '';

  const catBadge = isD
    ? categoryTip(report.category, html`<a class="badge-consensus" href="/?cat=${report.category}">${catLabel(report.category, 20)}</a>`)
    : categoryTip(report.category, html`<a class="badge-research" href="/?cat=${report.category}">${catLabel(report.category, 18)}</a>`);

  // 关联分组：组内导航 + 上一篇 / 下一篇
  const idx = group ? members.findIndex((m) => m.id === report.id) : -1;
  const prev = idx > 0 ? members[idx - 1] : null;
  const next = idx >= 0 && idx < members.length - 1 ? members[idx + 1] : null;
  const groupNav = group && members.length ? html`<details class="group-nav">
    <summary>关联分组 <strong>${group.title}</strong>${idx >= 0 ? html`<span>第 ${idx + 1} 篇，共 ${members.length} 篇</span>` : html`<span>共 ${members.length} 篇</span>`}</summary>
    <nav aria-label="关联分组：${group.title}">
      <a class="group-page-link" href="/g/${encodeURIComponent(group.slug)}">查看分组介绍</a>
      <ol class="rail compact">
      ${members.map((m, i) => html`<li class="${m.id === report.id ? 'current' : ''}">${m.id === report.id
        ? html`<span class="row-in" aria-current="page"><span class="n">${m.group_order || i + 1}</span><span class="t">${m.title}${m.id === primaryId ? html`<em class="primary-mark">主报告</em>` : ''}</span><span class="v">正在阅读</span></span>`
        : html`<a href="/r/${encodeURIComponent(m.slug)}"><span class="n">${m.group_order || i + 1}</span><span class="t">${m.title}${m.id === primaryId ? html`<em class="primary-mark">主报告</em>` : ''}</span>${m.cur_label ? html`<span class="v">${m.cur_label}</span>` : ''}</a>`}</li>`)}
      </ol>
    </nav>
  </details>` : '';
  const pager = prev || next ? html`<nav class="doc-pager" aria-label="同组上一篇、下一篇">
    ${prev ? html`<a class="dp prev" href="/r/${encodeURIComponent(prev.slug)}"><span class="dir">上一篇</span><span class="t">${prev.title}</span></a>` : html`<span></span>`}
    ${next ? html`<a class="dp next" href="/r/${encodeURIComponent(next.slug)}"><span class="dir">下一篇</span><span class="t">${next.title}</span></a>` : html`<span></span>`}
  </nav>` : '';

  const body = html`
<div class="doc-band">
  ${isD ? html`<div class="band-art" aria-hidden="true">${dial({ size: 460, id: 'band-dial' })}</div>` : ''}
  <div class="wrap doc-header-wrap">
    <header class="doc-head">
      <div class="crumbs">
        <a href="/">全部报告</a><span aria-hidden="true">/</span>
        ${catBadge}
        ${report.visibility === 'private' ? html`<span title="私密报告">${icons.lock} 私密</span>` : ''}
      </div>
      <h1>${report.title}</h1>
      ${report.summary && !summaryAtStart(report.summary, version.content || '') ? html`<p class="doc-summary">${report.summary}</p>` : ''}
      <div class="doc-info-row">
      <div class="doc-meta-row"><dl class="spec">
        <div><dt>文档版本</dt><dd class="ver">${version.label || `r${version.seq}`}</dd></div>
        <div><dt>文档日期</dt><dd>${version.doc_date || '未标注'}</dd></div>
        <div><dt>站内更新</dt><dd>${dateTime(version.created_at)}</dd></div>
        <div><dt>篇幅</dt><dd>${version.words ? `${fmtWords(version.words)}，${readMinutes(version.words)}` : '—'}</dd></div>
      </dl>
        ${versions.length > 1 ? html`<label class="visually-hidden" for="ver-select">切换版本</label>
          <select id="ver-select" class="ver-select" data-version-select>
            ${versions.map((v, i) => html`<option value="${i === 0 ? base : `${base}/v/${v.seq}`}" ${v.seq === version.seq ? raw('selected') : ''}>${i === 0 ? '当前版本' : '历史版本'} ${v.label || `r${v.seq}`}（${day(v.created_at)}）</option>`)}
          </select>` : ''}
      </div>
      <div class="doc-toolbar" role="group" aria-label="报告操作">
        <div class="reading-tools" hidden>
          ${toc.length ? html`<button type="button" class="btn" data-toc-toggle aria-controls="toc-panel" aria-expanded="true">收起目录</button>` : ''}
          <button type="button" class="btn" data-reading-wide aria-pressed="false">切换宽幅阅读</button>
        </div>
        ${share || canDownload || (isAdmin && report.id) ? html`<div class="doc-actions">
          ${share ? html`<button type="button" class="btn" popovertarget="share-pop" aria-haspopup="dialog">${icons.share} 分享</button>` : ''}
          ${canDownload ? html`<a class="btn" href="${isHistory ? `${base}/v/${version.seq}/raw.md` : `${base}/raw.md`}" download>${icons.download} 下载 Markdown</a>` : ''}
          ${isAdmin && report.id ? html`<a class="btn" href="/admin/reports/${report.id}">在后台管理</a>` : ''}
        </div>` : ''}
      </div>
      ${report.tags ? html`<div class="meta">${report.tags.split(',').map((t) => html`<a class="chip" href="/?tag=${encodeURIComponent(t)}#reports">${t}</a>`)}</div>` : ''}
      <details class="doc-dates">
        <summary>文档日期与站内更新时间</summary>
        <dl><div><dt>文档日期</dt><dd>${version.doc_date || '未标注'}</dd></div><div><dt>站内更新</dt><dd>${dateTime(version.created_at)}</dd></div></dl>
      </details>
      ${showPageViews ? pageViewsBlock(`${base}/views`) : ''}
      ${subscribe ? subscribeBox({ report, adminOnly: subscribe.adminOnly }) : ''}
      </div>
      ${statusNote}${privateNote}${historyNote}${historyHiddenNote}
      ${groupNav}
    </header>
  </div>
</div>

<div class="doc-layout ${toc.length ? '' : 'no-toc'}" data-reading-layout>
  ${toc.length ? html`<aside class="toc-panel" id="toc-panel" aria-label="目录">
    <div class="toc-inner">
      <button type="button" class="icon-btn toc-close" data-toc-close aria-label="关闭目录">${icons.close}</button>
      <div class="toc-title">目录<span data-read-pct>0%</span></div>
      <div class="toc-tools" hidden><button type="button" data-toc-all aria-pressed="false">展开全部</button><button type="button" data-toc-reset>恢复宽度</button><button type="button" data-toc-hide>收起目录</button><button type="button" data-reading-wide aria-pressed="false">切换宽幅阅读</button></div>
      <div class="toc-meter" aria-hidden="true"><i data-read-bar></i></div>
      <div class="toc-scroll">${reportToc(toc)}</div>
      <p class="toc-scroll-hint" data-toc-overflow hidden>目录可上下滚动</p>
    </div>
    <div class="toc-resize" data-toc-resize role="separator" aria-label="调整目录宽度，方向键调整，Home 恢复默认" aria-orientation="vertical" aria-valuemin="200" aria-valuemax="360" aria-valuenow="250" tabindex="0" hidden></div>
  </aside>` : ''}
  <div class="scrim" data-scrim hidden></div>

  <article class="doc-main">
    ${bi ? html`<div class="bi-bar" role="group" aria-label="原文与译文显示模式">
      <div class="bi-switch" data-bi-switch>
        <button type="button" data-bi-mode-btn="all" aria-pressed="true">双语对照</button>
        <button type="button" data-bi-mode-btn="zh" aria-pressed="false">仅中文</button>
        <button type="button" data-bi-mode-btn="en" aria-pressed="false">仅英文</button>
      </div>
    </div>` : ''}
    <div class="prose" data-prose${bi ? raw(' data-bi-mode="all"') : ''}>${raw(version.html)}</div>
    ${pager}
    ${isD ? html`<aside class="doc-end" aria-label="关于这份报告">
      ${logoMark({ size: 44 })}
      <div>
        <h2>这是一份讨论组共识报告</h2>
        <p>${catDesc(report.category)}</p>
        <div class="links"><a class="btn primary" href="/about">了解 AI 讨论组</a><a class="btn" href="/?cat=${report.category}#reports">更多${catName(report.category)}报告</a></div>
      </div>
    </aside>` : html`<aside class="doc-end plain" aria-label="继续阅读">
      <div class="links" style="margin:0"><a class="btn" href="/#reports">${icons.arrowLeft} 返回全部报告</a><a class="btn" href="/?cat=${report.category}#reports">更多${catName(report.category)}</a></div>
    </aside>`}
  </article>
</div>
${toc.length ? html`<button type="button" class="toc-fab" data-toc-open aria-controls="toc-panel" aria-expanded="false">${icons.list} 目录</button>` : ''}
<div class="lightbox" data-lightbox hidden role="dialog" aria-modal="true" aria-label="图表放大查看">
  <div class="lightbox-bar">
    <div class="lightbox-tools">
      <button type="button" class="btn" data-zoom="out" aria-label="缩小">缩小</button>
      <button type="button" class="btn" data-zoom="fit">适应屏幕</button>
      <button type="button" class="btn" data-zoom="in" aria-label="放大">放大</button>
    </div>
    <button type="button" class="icon-btn" data-lightbox-close aria-label="关闭">${icons.close}</button>
  </div>
  <div class="lightbox-body" data-lightbox-body></div>
</div>
${share}`;

  const noindex = report.visibility === 'private' || report.status !== 'published' || isHistory;
  return layout({
    title: report.title,
    description: report.summary,
    path: isHistory ? `${base}/v/${version.seq}` : base,
    ogType: 'article',
    body,
    isAdmin,
    assetVer,
    progress: true,
    bodyClass: 'is-doc',
    nav: 'reports',
    noindex,
    jsonLd: noindex ? null : reportJsonLd({ report, version }),
    head: version.html.includes('mermaid-src') ? raw(`<link rel="preload" href="/static/vendor/mermaid.min.js?v=${esc(assetVer)}" as="script">`) : '',
  });
}

// 运行机制的规则条目；带 fold 的步骤把细则折叠起来，首屏只留结论性的说明
function ruleList(r) {
  const rules = (r.rules || []).map(([tag, color, text]) => html`<div class="rule"><span class="tag" style="--c:var(--${color})">${tag}</span>${text}</div>`);
  if (!rules.length) return '';
  return r.fold ? html`<details class="rule-fold"><summary>${r.fold}</summary>${rules}</details>` : rules;
}

const EFFORT_LABELS = { low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' };
const RUNNER_INFO = {
  claude: { name: 'Claude', key: 'claude' },
  codex: { name: 'Codex', key: 'codex' },
  agy: { name: 'Antigravity', key: 'agy' },
  opencode: { name: 'OpenCode', key: 'opencode' },
};
const VOTING_POLICY_LABELS = {
  non_voting: '不计票',
  strong: '强表决',
  ordinary_optional: '普通票·可选',
  ordinary_required: '普通票·必需交付',
};
const DEFAULT_VOTING_POLICIES = {
  'primary-chair': 'non_voting',
  skeptic: 'strong',
  advisor: 'ordinary_optional',
  verifier: 'strong',
  'secondary-chair': 'non_voting',
};

function normalizeEffort(value) {
  if (value === null || value === undefined || value === '' || value === 'null') return null;
  return String(value).trim().toLowerCase();
}

function effortLabel(value) {
  const effort = normalizeEffort(value);
  if (!effort) return '';
  return EFFORT_LABELS[effort] || effort;
}

function bindingForRole(modelConfig, roleId) {
  if (modelConfig?.protocol !== 2 || !modelConfig.bindings || typeof modelConfig.bindings !== 'object') return null;
  let ref;
  if (roleId === 'host') ref = modelConfig.host?.bindingRef;
  else if (roleId === 'final-review') ref = modelConfig.finalReview?.bindingRef;
  else ref = modelConfig.council?.seats?.find((seat) => seat?.id === roleId)?.bindingRef;
  return ref ? modelConfig.bindings[ref] || null : null;
}

function votingPolicyFor(modelConfig, roleId) {
  if (!Array.isArray(modelConfig?.council?.seats)) return null;
  const seat = modelConfig.council.seats.find((item) => item?.id === roleId);
  return seat?.votingPolicy || null;
}

function seatLabelWithPolicy(seat, policy) {
  const label = VOTING_POLICY_LABELS[policy];
  if (!label) return seat;
  return seat.includes('独立投票') ? seat.replace('独立投票', label) : `${seat} · ${label}`;
}

function roundsForPolicy(ordinaryRequired) {
  if (!ordinaryRequired) return GROUP.rounds;
  return GROUP.rounds.map((round) => {
    if (round.k === 'R4') return { ...round, d: GROUP.configured.ordinaryR4 };
    if (round.k === '定稿') {
      return {
        ...round,
        d: GROUP.configured.ordinaryFinal,
        rules: (round.rules || []).map(([tag, color, text]) => {
          if (tag === '闭环') return [tag, color, GROUP.configured.ordinaryClosure];
          if (tag === '出席') return [tag, color, GROUP.configured.ordinaryAttendance];
          return [tag, color, text];
        }),
      };
    }
    return round;
  });
}

export function aboutPage({ counts, isAdmin, assetVer, modelConfig = null, modelNames = {} }) {
  const rows = Array.isArray(modelConfig?.rows) ? modelConfig.rows : [];
  const rowById = new Map(rows.filter(Boolean).map((row) => [row.id, row]));
  const isV2 = modelConfig?.protocol === 2 && modelConfig.bindings && typeof modelConfig.bindings === 'object';

  const pick = (rowValue, bindingValue, defaultValue) => {
    const rv = rowValue === undefined || rowValue === null || rowValue === '' ? undefined : rowValue;
    const bv = bindingValue === undefined || bindingValue === null || bindingValue === '' ? undefined : bindingValue;
    if (rv !== undefined && bv !== undefined && rv !== bv) {
      if (rv === defaultValue && bv !== defaultValue) return bv;
      if (bv === defaultValue && rv !== defaultValue) return rv;
      return bv;
    }
    return bv !== undefined ? bv : rv;
  };
  const resolvedMembers = GROUP.members.map((m) => {
    const row = rowById.get(m.id) || null;
    const binding = isV2 ? bindingForRole(modelConfig, m.id) : null;
    const defaultEffort = normalizeEffort(Object.keys(EFFORT_LABELS).find((key) => EFFORT_LABELS[key] === m.effort));
    const hasRowEffort = Boolean(row && Object.hasOwn(row, 'effort'));
    const hasBindingEffort = Boolean(binding && Object.hasOwn(binding, 'effort'));
    const runner = pick(row?.provider, binding?.runnerType, m.key) || '';
    const modelId = pick(row?.model, binding?.modelId, m.modelId) || '';
    let effortRaw;
    if (hasRowEffort && hasBindingEffort) {
      const rowEffort = normalizeEffort(row.effort);
      const bindingEffort = normalizeEffort(binding.effort);
      if (rowEffort === bindingEffort) effortRaw = row.effort;
      else if (rowEffort === defaultEffort && bindingEffort !== defaultEffort) effortRaw = binding.effort;
      else if (bindingEffort === defaultEffort && rowEffort !== defaultEffort) effortRaw = row.effort;
      else effortRaw = binding.effort;
    } else if (hasRowEffort) effortRaw = row.effort;
    else if (hasBindingEffort) effortRaw = binding.effort;
    const policy = votingPolicyFor(modelConfig, m.id);
    return { m, row, binding, runner, modelId, effortRaw, policy, hasConfig: Boolean(row || binding) };
  });

  const memberChanged = (item) => {
    if (!item.hasConfig) return false;
    const modelChanged = Boolean(item.modelId) && item.modelId !== item.m.modelId;
    const effortChanged = normalizeEffort(item.effortRaw) !== null && effortLabel(item.effortRaw) !== item.m.effort;
    const providerChanged = Boolean(item.runner) && item.runner !== item.m.key;
    return modelChanged || effortChanged || providerChanged;
  };

  const changed = resolvedMembers.some(memberChanged);
  const policyChanged = resolvedMembers.some(({ m, policy }) => policy && DEFAULT_VOTING_POLICIES[m.id] && policy !== DEFAULT_VOTING_POLICIES[m.id]);
  const configuredCopy = changed || policyChanged;
  const ordinaryRequired = resolvedMembers.some(({ policy }) => policy === 'ordinary_required');
  const knownModel = (modelId) => GROUP.members.find((member) => member.modelId === modelId)?.model || '';

  const members = resolvedMembers.map((item) => {
    const { m, runner, modelId, effortRaw, policy } = item;
    if (!item.hasConfig) {
      if (!policy) return m;
      return {
        ...m,
        seat: seatLabelWithPolicy(m.seat, policy),
        ...(m.id === 'verifier' && policy === 'ordinary_required' ? { desc: GROUP.configured.verifierDesc } : {}),
      };
    }
    const runnerInfo = runner ? (RUNNER_INFO[runner] || { name: runner, key: m.key }) : { name: m.name, key: m.key };
    const effort = effortRaw === undefined ? m.effort : effortLabel(effortRaw);
    let desc = m.desc;
    if (m.id === 'advisor' && memberChanged(item)) desc = GROUP.configured.advisorDesc;
    if (m.id === 'verifier' && policy === 'ordinary_required') desc = GROUP.configured.verifierDesc;
    return {
      ...m,
      name: runnerInfo.name,
      key: runnerInfo.key,
      model: modelNames[m.id] || knownModel(modelId) || modelId || m.model,
      effort,
      seat: seatLabelWithPolicy(m.seat, policy),
      desc,
    };
  });

  const executionRoles = isV2 ? GROUP.executionRoles.map((role) => {
    const binding = bindingForRole(modelConfig, role.id);
    if (!binding || typeof binding !== 'object') return null;
    const runner = binding.runnerType || binding.runner || binding.provider || '';
    if (!runner) return null;
    const runnerInfo = RUNNER_INFO[runner] || { name: runner, key: 'ink' };
    const modelId = binding.modelId || binding.model || '';
    return {
      ...role,
      runnerName: runnerInfo.name,
      key: runnerInfo.key,
      model: modelNames[role.id] || knownModel(modelId) || modelId,
      effort: effortLabel(binding.effort),
    };
  }).filter(Boolean) : [];

  const g = modelConfig ? { ...GROUP,
    ...(configuredCopy ? { motto: GROUP.configured.motto, intro: GROUP.configured.intro } : {}),
    points: GROUP.points.map((p, i) => configuredCopy && i === 0 ? { ...p, ...GROUP.configured.point } : p),
    members,
    rounds: roundsForPolicy(ordinaryRequired),
    footnote: configuredCopy ? GROUP.configured.footnote : GROUP.footnote,
  } : GROUP;
  const body = html`
<section class="about-hero">
  <div class="wrap">
    <div>
      <h1>AI <span>讨论组</span></h1>
      <p class="motto">${g.motto}</p>
      <p class="lead">${g.intro}</p>
      <ul class="legend">${g.points.map((p) => html`<li style="--c:var(--${p.color})">${p.text} <b>${p.strong}</b></li>`)}</ul>
      <div class="hero-actions">
        <a class="btn primary lg" href="/?cat=discussion#reports">阅读共识报告${counts.byCat.discussion ? `（${counts.byCat.discussion} 篇）` : ''}</a>
        <a class="btn lg" href="/topics">查看与提交议题</a>
      </div>
    </div>
    <div>${dial({ size: 500, labels: true, animate: true, id: 'about-dial' })}</div>
  </div>
</section>

<div class="wrap">
  ${g.video ? html`<section class="section" id="video">
    <div class="sec-h"><h2>${g.video.title}</h2><p>${g.video.sub}（${g.video.seconds} 秒）</p></div>
    <figure class="promo">
      <video controls preload="none" playsinline poster="${g.video.poster}" width="${g.video.width}" height="${g.video.height}" aria-label="AI 讨论组${g.video.title}">
        <source src="${g.video.src}" type="video/mp4">
        <a href="${g.video.src}">下载视频</a>
      </video>
      <details class="promo-tx"><summary>文字稿</summary><ol>${g.video.transcript.map((l) => html`<li>${l}</li>`)}</ol></details>
    </figure>
  </section>` : ''}

  <section class="section">
    <div class="sec-h"><h2>成员分工</h2><p>${ordinaryRequired ? '固定五席：两席主持，三席投票（含普通票·必需交付席）' : '固定五席：两席主持，三席独立投票'}</p></div>
    <div class="members">
      ${g.members.map((m) => html`<article class="member" style="--c:var(--${m.key})">
        <div class="who"><span class="name">${m.name}</span><span class="model">${m.model}</span></div>
        <div class="seat">${m.seat}</div>
        ${m.effort ? html`<p class="muted">推理强度：${m.effort}</p>` : ''}
        <p>${m.desc}</p>
      </article>`)}
    </div>
  </section>

  ${executionRoles.length ? html`<section class="section" id="execution-roles">
    <div class="sec-h"><h2>执行角色</h2><p>阶段宿主与独立终审不参与五席投票</p></div>
    <div class="exec-roles">
      ${executionRoles.map((r) => html`<article class="exec-role" style="--c:var(--${r.key})">
        <div class="who"><span class="name">${r.runnerName}</span><span class="model">${r.model}</span></div>
        <div class="seat">${r.label}</div>
        ${r.effort ? html`<p class="muted">推理强度：${r.effort}</p>` : ''}
        <p>${r.desc}</p>
      </article>`)}
    </div>
  </section>` : ''}

  <section class="section">
    <div class="sec-h"><h2>运行机制</h2><p>默认三轮，第四轮为硬上限</p></div>
    <ol class="flow">
      ${g.rounds.map((r) => html`<li class="st ${r.kind || ''}">
        <div class="h"><span class="k">${r.k}</span><span class="t">${r.t}</span></div>
        <div class="d">${r.d}</div>
        ${ruleList(r)}
      </li>`)}
    </ol>
  </section>

  <section class="section">
    <div class="sec-h"><h2>从议题到报告</h2><p>提交申请、跟踪讨论、查看结果</p></div>
    <ol class="flow">
      ${g.siteSteps.map((s) => html`<li class="st">
        <div class="h"><span class="k">${s.k}</span><span class="t">${s.t}</span></div>
        <div class="d">${s.d}</div>
      </li>`)}
    </ol>
  </section>

  <section class="section" id="more-content">
    <div class="sec-h"><h2>站内更多内容</h2><p>科技资讯与翻译解读报告</p></div>
    <div class="content-types">
      ${g.contentTypes.map((item) => html`<article class="content-card">
        <h3>${item.title}</h3>
        <p>${item.desc}</p>
        <p class="content-card-note">${item.note}</p>
        <a class="btn" href="${item.href}">${item.cta}</a>
      </article>`)}
    </div>
  </section>

  <div class="about-foot">
    <span>引擎 <a href="${g.engine.url}" target="_blank" rel="noopener noreferrer">${g.engine.name}</a> ${g.engine.version}，${g.footnote}</span>
    <span>${g.source}</span>
  </div>
</div>`;
  return layout({ title: '关于 AI 讨论组', description: g.intro, path: '/about', body, isAdmin, assetVer, nav: 'about' });
}

// 关联分组页：组说明 + 按顺序列出成员
export function groupPage({ group, members, primaryId = null, isAdmin, assetVer }) {
  const body = html`
<section class="page-intro group-intro">
  <div class="wrap">
    <div class="crumbs"><a href="/">全部报告</a><span aria-hidden="true">/</span><span>关联分组</span></div>
    <h1>${group.title}</h1>
    ${group.description ? html`<p>${group.description}</p>` : ''}
    <p class="muted-line">共 ${members.length} 篇，建议按顺序阅读。${isAdmin ? html` <a href="/admin/groups/${group.id}">在后台管理</a>` : ''}</p>
  </div>
</section>
<div class="wrap">
  ${members.length ? html`<ol class="ledger group-page-list">${members.map((r, i) => html`<li class="entry ${isConsensus(r.category) ? 'is-discussion' : ''}">
    <a class="row" href="/r/${encodeURIComponent(r.slug)}">
      <div class="folio"><span class="ver part-no">${String(r.group_order || i + 1).padStart(2, '0')}</span><time>${r.cur_label || ''}</time></div>
      <div class="row-main">
        ${hangIcon(r.category)}
        <h3>${r.title}</h3>
        ${r.summary ? html`<p class="summary">${r.summary}</p>` : ''}
        <div class="meta">
          <span class="meta-part">第 ${r.group_order || i + 1} 篇</span>
          ${r.id === primaryId ? html`<span class="pin">主报告</span>` : ''}
          <span class="cat">${catLabel(r.category)}</span>
          ${r.cur_doc_date ? html`<span>${r.cur_doc_date}</span>` : ''}
          ${r.cur_words ? html`<span>${fmtWords(r.cur_words)}，${readMinutes(r.cur_words)}</span>` : ''}
        </div>
      </div>
    </a>
  </li>`)}</ol>` : html`<div class="empty"><strong>这个分组还没有公开的报告</strong></div>`}
  <div class="list-end"></div>
</div>`;
  return layout({ title: group.title, description: group.description, path: `/g/${encodeURIComponent(group.slug)}`, body, isAdmin, assetVer, nav: 'reports' });
}

export function unlockPage({ report, error, assetVer }) {
  const body = html`<div class="narrow">
    ${logoMark({ size: 44 })}
    <h1>私密报告</h1>
    <p>这篇报告需要访问口令才能阅读。</p>
    <form class="card-form" method="post" action="/r/${encodeURIComponent(report.slug)}/unlock">
      ${error ? html`<div class="error-msg" role="alert">${error}</div>` : ''}
      <div class="field">
        <label for="pw">访问口令</label>
        <input id="pw" name="password" type="password" required autocomplete="current-password" autofocus>
      </div>
      <button class="btn primary" type="submit">打开报告</button>
    </form>
  </div>`;
  return layout({ title: '需要访问口令', body, noindex: true, assetVer });
}

export function messagePage({ title, message, assetVer, isAdmin }) {
  const body = html`<div class="narrow">
    ${logoMark({ size: 44 })}
    <h1>${title}</h1>
    <p>${message}</p>
    <a class="btn primary" href="/">返回全部报告</a>
  </div>`;
  return layout({ title, body, noindex: true, assetVer, isAdmin });
}

// ---------- Markdown 表示（Accept: text/markdown，供 AI 代理读取）----------
// 链接文字中的方括号、反斜杠会破坏 Markdown 链接语法；摘要等单行字段压平换行，避免打断列表结构
const mdText = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const mdLinkText = (v) => mdText(v).replace(/[\\[\]]/g, (c) => `\\${c}`);

function mdReportItem(r, origin) {
  const url = `${origin}/r/${encodeURIComponent(r.slug)}`;
  const date = r.cur_doc_date || String(r.published_at || r.created_at || '').slice(0, 10);
  const meta = [catName(r.category), r.cur_label ? `版本 ${mdText(r.cur_label)}` : '', date ? `日期 ${date}` : ''].filter(Boolean).join(' · ');
  return [`- [${mdLinkText(r.title)}](${url})`, meta ? `  - ${meta}` : '', `  - Markdown 原文：${url}/raw.md`,
    r.summary ? `  - 摘要：${mdText(r.summary)}` : ''].filter(Boolean).join('\n');
}

/** 首页的 Markdown 表示：与网页相同的筛选条件，列出全部匹配的公开报告（不分页） */
export function homeMarkdown({ rows, total, origin = '', q = '', cat = '', tag = '' }) {
  const filters = [cat ? `分类 ${catName(cat)}` : '', tag ? `标签 ${mdText(tag)}` : '', q ? `关键词 ${mdText(q)}` : ''].filter(Boolean);
  return [
    `# ${mdText(config.siteTitle)}`, '', `> ${mdText(config.siteTagline)}`, '',
    filters.length ? `筛选条件：${filters.join('，')}。\n` : '',
    `## 报告（${total} 篇${rows.length < total ? `，列出最新 ${rows.length} 篇` : ''}）`, '',
    rows.length ? rows.map((r) => mdReportItem(r, origin)).join('\n') : '暂无符合条件的公开报告。', '',
    '## 其他入口', '',
    `- [关于 AI 讨论组](${origin}/about)`, `- [讨论议题](${origin}/topics)`, `- [RSS 订阅](${origin}/feed.xml)`,
    origin ? `- [站点地图](${origin}/sitemap.xml)` : '', '',
  ].filter((l, i, arr) => l !== '' || arr[i - 1] !== '').join('\n');
}

/** 分组页的 Markdown 表示：分组说明与组内公开报告 */
export function groupMarkdown({ group, members, origin = '' }) {
  return [
    `# ${mdText(group.title)}`, '', group.description ? `> ${mdText(group.description)}\n` : '',
    `## 组内报告（${members.length} 篇）`, '', members.map((r) => mdReportItem(r, origin)).join('\n'), '',
    `返回 [${mdLinkText(config.siteTitle)}](${origin}/)`, '',
  ].filter((l, i, arr) => l !== '' || arr[i - 1] !== '').join('\n');
}

// Sitemaps 协议（https://www.sitemaps.org/protocol.html）：loc 为绝对地址，非 ASCII 字符已百分号编码，再做 XML 实体转义；
// lastmod 用 W3C 日期时间格式，无法解析的时间省略该字段
function w3cTime(t) {
  const d = new Date(t || '');
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function sitemapXml({ origin, lastUpdated, reports, groups, briefings = [] }) {
  const url = (path, lastmod) => {
    const t = w3cTime(lastmod);
    return `<url><loc>${esc(origin + path)}</loc>${t ? `<lastmod>${t}</lastmod>` : ''}</url>`;
  };
  const urls = [
    url('/', lastUpdated), url('/about'), url('/topics'), url('/briefings'),
    ...groups.map((g) => url(`/g/${encodeURIComponent(g.slug)}`, g.lastmod)),
    ...reports.map((r) => url(`/r/${encodeURIComponent(r.slug)}`, r.lastmod)),
    ...briefings.map((b) => url(`/briefings/${encodeURIComponent(b.slug)}`, b.lastmod)),
  ];
  // 协议规定单个 sitemap 至多 50 000 条，对报告、分组与资讯合计后的总数兜底。
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.slice(0, 50000).join('\n')}
</urlset>
`;
}

export function rssFeed({ rows, baseUrl }) {
  const items = rows.map((r) => `<item>
  <title>${esc(r.title)}${r.cur_label ? ' ' + esc(r.cur_label) : ''}</title>
  <link>${esc(baseUrl)}/r/${encodeURIComponent(r.slug)}</link>
  <guid isPermaLink="false">${esc(r.slug)}#${r.cur_seq}</guid>
  <pubDate>${new Date(r.cur_created_at || r.updated_at).toUTCString()}</pubDate>
  <category>${esc(catName(r.category))}</category>
  <description>${esc(r.summary)}</description>
</item>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
<channel>
<title>${esc(config.siteTitle)}</title>
<link>${esc(baseUrl)}/</link>
<description>${esc(config.siteTagline)}</description>
<language>zh-CN</language>
${items}
</channel>
</rss>`;
}
