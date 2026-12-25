// 科技资讯使用独立简报版本；普通读者只接收已发布脱敏数据。
import { html, raw, esc, dateTime } from '../lib/html.js';
import { layout } from './layout.js';
import { pageViewsBlock } from './public.js';
import { adminLayout, csrfField, confirmBtn } from './admin.js';
import { mcpTopTabs, serviceTabs } from './mcp.js';
import { extractItems, readItems, itemHref, itemSourceMatch, TOPIC_ITEM_ID_MAX, briefingFormat, itemCheckSummary, ITEM_FORMAT_CHOICES, LEGACY_FORMATS } from '../lib/briefing-items.js';
import { isPublicHttpsUrl } from '../lib/source-url.js';
import { BRIEFING_PROMPT_TEMPLATE } from '../content/briefing-format.js';
import { BRIEFING_FILTER_LIMITS } from '../lib/briefing-filters.js';

const STATES = { draft: '待采用', published: '已上架', unpublished: '已下架', deleted: '已删除', retired: '日期已更正' };
const selected = (yes) => yes ? raw('selected') : '';
const checked = (yes) => yes ? raw('checked') : '';
const rootPath = (b) => `/admin/briefings/${encodeURIComponent(b.id)}`;
const channelName = (b) => b.feed?.channel_name || b.channel_name || b.feed?.channel_key || b.channel_key || '';
const feedName = (b) => b.feed?.name || b.feed_name || b.feed_id || '';
const titleOf = (b) => b.title || b.current_version?.title || b.pending?.title || `${feedName(b)} · ${b.brief_date}`;
const current = (b) => b.current_version || b;
const reviewedAt = (b) => Object.hasOwn(b, 'reviewed_at') ? b.reviewed_at : current(b).reviewed_at;
const listValues = (value) => Array.isArray(value) ? value : [];
const json = (value) => JSON.stringify(value ?? [], null, 2);

export function briefingUrl(base, filters = {}, extra = {}) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...filters, ...extra })) if (v !== '' && v !== undefined && v !== null && !(k === 'page' && Number(v) === 1)) p.set(k, String(v));
  return p.size ? `${base}?${p}` : base;
}
function pager(list, base, filters) {
  const pages = list.pages || Math.max(1, Math.ceil((list.total || 0) / (list.limit || 20)));
  const page = Number(list.page) || 1;
  if (pages <= 1) return '';
  return html`<nav class="briefing-pagination" aria-label="分页">${page > 1 ? html`<a class="btn" href="${briefingUrl(base, filters, { page: page - 1 })}">上一页</a>` : ''}<span>第 ${page} / ${pages} 页</span>${page < pages ? html`<a class="btn" href="${briefingUrl(base, filters, { page: page + 1 })}">下一页</a>` : ''}</nav>`;
}
function statusBadge(b) {
  return html`<span class="badge ${b.status === 'published' ? 'ok' : b.status === 'unpublished' ? 'warn' : 'off'}">${STATES[b.status] || b.status}</span>${b.pending ? html` <span class="badge warn">${b.current_version ? '修订待审' : '候选待审'}</span>` : ''}`;
}
// 前台只标明上架方式；是否经过人工审核仅在后台展示
function methodBadge(b) {
  if (!['auto', 'manual'].includes(b.publication_method)) return '';
  return html`<span class="briefing-method ${b.publication_method}">${b.publication_method === 'auto' ? '自动上架' : '人工上架'}</span>`;
}
function timestamp(label, value) {
  return value ? html`<span>${label}：<time datetime="${value}">${dateTime(value)}（北京时间）</time></span>` : '';
}
function filterForm(base, filters, feeds, admin = false) {
  const channels = [...new Map(feeds.map(f=>[f.channel_key,f.channel_name||f.channel_key]))];
  // 关键词、来源、系列常用，放在一行；日期与标签收进“更多条件”，已填写时默认展开
  const more = [filters.dateFrom, filters.dateTo, filters.tag].filter(Boolean).length;
  return html`<form class="briefing-filters ${admin ? 'panel' : ''}" method="get" action="${base}" role="search">
    <div class="briefing-filter-main">
      <label class="briefing-filter-q"><span class="visually-hidden">关键词</span><input type="search" name="q" value="${filters.q || ''}" maxlength="80" placeholder="搜索标题、摘要或正文" aria-label="关键词"></label>
      <label><span class="visually-hidden">简报来源</span><select name="channel" aria-label="简报来源"><option value="">全部来源</option>${channels.map(([k,name]) => html`<option value="${k}" ${selected(filters.channel === k)}>${name}</option>`)}</select></label>
      <label><span class="visually-hidden">系列</span><select name="feed" aria-label="系列"><option value="">全部系列</option>${feeds.map((f) => html`<option value="${f.id}" ${selected(filters.feed === f.id)}>${f.channel_name || f.channel_key} · ${f.name}</option>`)}</select></label>
      ${admin ? html`<label><span class="visually-hidden">状态</span><select name="status" aria-label="状态"><option value="">全部状态</option><option value="pending" ${selected(filters.status === 'pending')}>有待审候选</option>${Object.entries(STATES).map(([s, name]) => html`<option value="${s}" ${selected(filters.status === s)}>${name}</option>`)}</select></label>` : ''}
      <div class="briefing-filter-actions"><button class="btn primary" type="submit">筛选</button><a class="btn" href="${base}">重置</a></div>
    </div>
    <details class="briefing-filter-more" ${more ? raw('open') : ''}><summary>更多条件${more ? `（已设 ${more} 项）` : ''}</summary>
      <div class="briefing-filter-extra"><label>起始日<input type="date" name="dateFrom" value="${filters.dateFrom || ''}"></label><label>截止日<input type="date" name="dateTo" value="${filters.dateTo || ''}"></label><label>标签<input name="tag" value="${filters.tag || ''}" maxlength="24" placeholder="输入标签"></label></div>
    </details>
  </form>`;
}

// 条目附带的限定语与评级：随标题展示，单条转发时不丢失
function itemFlags(it) {
  return html`${it.supplement ? html`<span class="briefing-item-flag">补遗</span>` : ''}${it.qualifiers.map((q) => html`<span class="briefing-item-flag">${q}</span>`)}${it.rating ? html`<span class="briefing-item-flag rating">${it.rating.split(' ')[0]}</span>` : ''}`;
}
// 列表卡片：能识别条目时以条目标题为主体（最多 5 行），系列与日期降为元信息；否则保持原样式
export const CARD_ITEMS_MAX = 5;
function briefingCard(b, filters) {
  const v = current(b);
  const items = extractItems(v, briefingFormat(b));
  const summary = b.summary || b.current_version?.summary;
  const href = `/briefings/${encodeURIComponent(b.slug)}`;
  const tags = html`<div class="briefing-tags">${listValues(b.tags || b.current_version?.tags).map((t) => html`<a href="${briefingUrl('/briefings', filters, { tag: t, page: 1 })}">${t}</a>`)}</div>`;
  const time = html`<div class="briefing-time">${timestamp('生成时间（提交者提供）', b.generated_at || b.current_version?.generated_at)}</div>`;
  if (!items) return html`<li class="briefing-card"><div class="briefing-meta"><time datetime="${b.brief_date}">${b.brief_date}</time><span>${channelName(b)}</span><span>${feedName(b)}</span>${methodBadge(b)}</div><h2><a href="${href}">${titleOf(b)}</a></h2>${time}${summary ? html`<p>${summary}</p>` : ''}${tags}</li>`;
  const shown = items.slice(0, CARD_ITEMS_MAX);
  return html`<li class="briefing-card has-items"><div class="briefing-meta"><time datetime="${b.brief_date}">${b.brief_date}</time><span>${channelName(b)}</span>${methodBadge(b)}<span>AI 生成</span></div><h2 class="briefing-card-series"><a href="${href}">${feedName(b)}</a><span class="briefing-item-count">${items.length} 条</span></h2>
    <ol class="briefing-items">${shown.map((it) => html`<li><a href="${itemHref(b.slug, it.id)}" title="${it.original || it.title}">${it.title}</a>${it.source ? html`<span class="briefing-item-source">${it.source}</span>` : ''}${itemFlags(it)}</li>`)}${items.length > shown.length ? html`<li class="briefing-items-more"><a href="${href}">另有 ${items.length - shown.length} 条，查看全文</a></li>` : ''}</ol>
    ${summary ? html`<p class="briefing-card-summary">${summary}</p>` : ''}${tags}</li>`;
}

export function briefingsPage({ list, filters = {}, feeds = [], ...rest }) {
  const noindex = Object.keys(BRIEFING_FILTER_LIMITS).some((name) => !!filters[name]);
  const body = html`<div class="wrap briefing-public"><header class="briefing-heading briefing-index-heading"><p class="eyebrow">每日技术动态</p><h1>科技资讯</h1><p>各智能体生成的科技简报，按系列与归属日汇集。内容由 AI 生成，每篇标明自动上架或人工上架；请结合原始来源判断。</p></header>
    ${filterForm('/briefings', filters, feeds)}<p class="briefing-result-count">共 ${list.total || 0} 篇${filters.q ? `，关键词：${filters.q}` : ''}</p>
    ${list.items.length ? html`<ol class="briefing-list">${list.items.map((b) => briefingCard(b, filters))}</ol>` : html`<div class="briefing-empty">暂无符合筛选条件的已上架简报。</div>`}
    ${pager(list, '/briefings', filters)}</div>`;
  return layout({ title: '科技资讯', description: '各 AI 智能体生成的每日科技资讯简报。', path: briefingUrl('/briefings', filters), noindex, followLinks: true, body, nav: 'briefings', ...rest });
}
function sourceLink(s) {
  try {
    const u = new URL(s.url);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return html`<span>${s.title || '来源链接不可用'}</span>`;
    return html`<a href="${u.href}" target="_blank" rel="noopener noreferrer nofollow ugc">${s.title || u.host}</a>`;
  } catch { return html`<span>${s.title || '来源链接不可用'}</span>`; }
}
// 在每个条目标题后插入“发起议题”入口，在原文链接后插入“发起翻译解读”入口；
// 正文为已清洗 HTML，只在已识别的条目与原文链接之后插入站点自己生成的链接。
export function withTopicLinks(bodyHtml, items, slug, { format = '', interpretation = false } = {}) {
  let out = String(bodyHtml || '');
  for (const it of items || []) {
    // 与新建议题路由接受的锚点长度一致，超出时不生成入口，避免点开后无法预填
    if (it.id.length > TOPIC_ITEM_ID_MAX) continue;
    // 翻译解读入口紧跟原文链接并以文本分隔；无合法公开 HTTPS 原文时不展示
    if (interpretation && format) {
      const match = itemSourceMatch({ html: out }, format, it.id);
      if (match && isPublicHttpsUrl(match.href)) {
        const href = `/topics/new?${new URLSearchParams({ kind: 'interpretation', briefing: slug, item: it.id })}`;
        // 原文链接与入口之间插入站点生成的文本分隔，避免两段可点击文字连写
        out = `${out.slice(0, match.end)}${html` · <a class="briefing-item-interpret" href="${href}">点此发起翻译解读</a>`}${out.slice(match.end)}`;
      }
    }
    const open = out.indexOf(`id="${esc(it.id)}"`);
    if (open < 0) continue;
    const tagStart = out.lastIndexOf('<h', open);
    const level = out.slice(tagStart + 2, tagStart + 3);
    const close = out.indexOf(`</h${level}>`, open);
    if (!/^[1-6]$/.test(level) || close < 0) continue;
    const end = close + 5;
    const href = `/topics/new?${new URLSearchParams({ briefing: slug, item: it.id })}`;
    out = `${out.slice(0, end)}${html`<p class="briefing-item-topic"><a href="${href}">就此条发起议题</a></p>`}${out.slice(end)}`;
  }
  return out;
}
export function briefingPage({ briefing, topicsOpen = false, pageViewsEnabled = false, ...rest }) {
  const v = current(briefing);
  const read = topicsOpen ? readItems(v, briefingFormat(briefing)) : null;
  const items = read?.items || null;
  const showPageViews = Boolean(pageViewsEnabled) && briefing.status === 'published' && Boolean(briefing.current_version);
  const body = html`<article class="wrap briefing-public briefing-article"><a class="briefing-back" href="/briefings">← 科技资讯</a><header class="briefing-heading"><div class="briefing-meta"><time datetime="${briefing.brief_date}">${briefing.brief_date}</time><span>${channelName(briefing)}</span><span>${feedName(briefing)}</span></div><h1>${titleOf(briefing)}</h1><div class="briefing-meta"><span>AI 生成</span>${methodBadge(briefing)}<span>版本 ${v.seq || 1}</span></div><p class="briefing-disclosure">内容由 AI 生成，敏感检查不代表新闻事实核验，请结合来源核实内容。</p><div class="briefing-timeline">${timestamp('生成时间（提交者提供）', v.generated_at)}${timestamp('当前版本接收时间', v.received_at)}${timestamp('最近上架时间', briefing.published_at)}</div>${v.summary ? html`<p class="briefing-lead">${v.summary}</p>` : ''}<div class="briefing-tags">${listValues(v.tags).map((t) => html`<a href="${briefingUrl('/briefings', { tag: t })}">${t}</a>`)}</div>${showPageViews ? pageViewsBlock(`/briefings/${encodeURIComponent(String(briefing.slug ?? ''))}/views`) : ''}</header><div class="prose briefing-prose">${raw(items ? withTopicLinks(v.html, items, briefing.slug, { format: read.format, interpretation: true }) : (v.html || ''))}</div>${listValues(v.sources).length ? html`<section class="briefing-sources"><h2>新闻来源</h2><ul>${v.sources.map((s) => html`<li>${sourceLink(s)}</li>`)}</ul></section>` : ''}</article>`;
  return layout({ title: titleOf(briefing), description: v.summary, path: `/briefings/${encodeURIComponent(briefing.slug)}`, ogType: 'article', progress: true, body, nav: 'briefings', ...rest });
}

// 新增系列的名称：可选已有系列名称（同一任务接入不同来源时沿用），也可自定义；无已有系列时只显示输入框
function feedNameFields(feeds) {
  const used = new Map();
  for (const f of feeds) {
    const list = used.get(f.name) || [];
    list.push(f.channel_name || f.channel_key);
    used.set(f.name, list);
  }
  const names = [...used.keys()].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const input = (label) => html`<div class="field" ${names.length ? raw('data-briefing-custom-name') : ''}><label for="feed-name">${label}</label><input id="feed-name" name="name" required maxlength="160" placeholder="例如：每日科技速览">${names.length ? html`<span class="hint">选择“自定义名称…”时填写。</span>` : ''}</div>`;
  if (!names.length) return input('系列名称');
  return html`<div class="field"><label for="feed-name-choice">系列名称</label><select id="feed-name-choice" name="name_choice" data-briefing-name><option value="__custom__">自定义名称…</option><optgroup label="已有系列名称">${names.map((n) => html`<option value="${n}">${n}（已用于：${used.get(n).join('、')}）</option>`)}</optgroup></select><span class="hint">同一来源下系列名称不能重复，可沿用其他来源已有的名称。</span></div>${input('自定义系列名称')}`;
}

function adminTabs(active) {
  return html`<nav class="briefing-admin-tabs" aria-label="简报管理"><a class="btn" href="/admin/briefings" ${active === 'list' ? raw('aria-current="page"') : ''}>简报</a><a class="btn" href="/admin/briefings/new" ${active === 'new' ? raw('aria-current="page"') : ''}>补录 Markdown</a></nav>`;
}
function adminPage(title, body, csrf, rest) { return adminLayout({ title, body, nav: 'briefings', csrf, ...rest }); }
function casFields(b, scanRevision) {
  return html`<input type="hidden" name="pending_revision" value="${b.pending_revision ?? 0}"><input type="hidden" name="current_version_id" value="${b.current_version_id || ''}"><input type="hidden" name="metadata_revision" value="${b.metadata_revision ?? 0}">${scanRevision !== undefined ? html`<input type="hidden" name="scan_config_revision" value="${scanRevision}">` : ''}`;
}
function actionForm(b, action, label, csrf, { danger = false, scanRevision } = {}) {
  return html`<form class="inline" method="post" action="${rootPath(b)}/${action}">${csrfField(csrf)}${casFields(b, scanRevision)}${danger ? confirmBtn(label, `确认${label}`, 'btn danger') : html`<button class="btn" type="submit">${label}</button>`}</form>`;
}
export function briefingsAdminPage({ list, filters = {}, feeds = [], paused = false, pendingCount = 0, csrf, ...rest }) {
  const body = html`${adminTabs('list')}<div class="page-head"><div><h1>科技资讯</h1><p><a href="/admin/briefings?status=pending">${pendingCount} 篇有待审候选</a>。已有槽的新修订、补录与版本恢复均须人工处理。</p></div><a class="btn" href="/briefings" target="_blank" rel="noopener">查看前台</a></div>
    <section class="panel ${paused ? 'warn-zone' : ''}"><h2>全局自动上架${paused ? '已暂停' : '控制'}</h2><p class="desc">暂停期间继续接收，全部进入待审。恢复只影响后续全新日期的首稿，历史待审稿需逐篇处理。</p><form method="post" action="/admin/briefings/auto-publish">${csrfField(csrf)}<input type="hidden" name="paused" value="${paused ? '0' : '1'}">${confirmBtn(paused ? '恢复自动上架' : '暂停所有简报自动上架', paused ? '确认恢复' : '确认暂停', `btn ${paused ? 'primary' : 'danger'}`)}</form></section>
    ${filterForm('/admin/briefings', filters, feeds, true)}${list.items.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>简报</th><th>来源 / 系列</th><th>归属日</th><th>状态</th><th>最近更新</th><th></th></tr></thead><tbody>${list.items.map((b) => html`<tr><td class="title-cell"><a href="${rootPath(b)}">${titleOf(b)}</a>${b.current_version ? html`<span class="sub">版本 ${b.current_version.seq} · ${reviewedAt(b) ? '已人工审核' : '未经人工审核'}</span>` : ''}</td><td>${channelName(b)}<span class="sub">${feedName(b)}</span></td><td class="nowrap">${b.brief_date}</td><td>${statusBadge(b)}</td><td>${dateTime(b.updated_at || b.created_at)}</td><td><a class="btn sm" href="${rootPath(b)}">管理</a></td></tr>`)}</tbody></table></div>` : html`<div class="panel empty"><strong>暂无简报</strong>可从补录页面创建，或配置简报来源与推送设置。</div>`}${pager(list, '/admin/briefings', filters)}`;
  return adminPage('科技资讯', body, csrf, rest);
}
// 各 textarea 在开始标签后先输出一个换行：HTML 解析会丢弃紧跟开始标签的第一个换行，
// 否则以空行开头的正文在浏览器里少一个换行，原样保存也会被当作修改
function contentFields(value = {}, { feeds = [], newEntry = false } = {}) {
  return html`<div class="grid-2">${newEntry ? html`<div class="field"><label for="b-feed">系列</label><select id="b-feed" name="feed_id" required><option value="">选择来源与系列</option>${feeds.map((f) => html`<option value="${f.id}" ${selected(value.feed_id === f.id)}>${f.channel_name || f.channel_key} · ${f.name}</option>`)}</select></div><div class="field"><label for="b-date">归属日（北京时间）</label><input id="b-date" name="brief_date" type="date" required value="${value.brief_date || ''}"></div>` : ''}<div class="field"><label for="b-title">标题</label><input id="b-title" name="title" required maxlength="400" value="${value.title || ''}"><span class="hint">最多 200 个 Unicode 字符。</span></div><div class="field"><label for="b-generated">生成时间（含时区）</label><input id="b-generated" name="generated_at" required value="${value.generated_at || new Date().toISOString()}" placeholder="2026-10-13T08:00:00+08:00"><span class="hint">提交者提供的生成时间。</span></div></div><div class="field"><label for="b-summary">摘要</label><textarea id="b-summary" name="summary" rows="3">
${value.summary || ''}</textarea><span class="hint">最多 400 字符，留空从脱敏正文生成。</span></div><div class="grid-2"><div class="field"><label for="b-tags">标签（JSON 数组）</label><textarea id="b-tags" name="tags" rows="3">
${json(value.tags)}</textarea><span class="hint">例如 ["人工智能", "芯片"]，最多 10 项。</span></div><div class="field"><label for="b-sources">新闻来源（JSON 数组）</label><textarea id="b-sources" name="sources" rows="3">
${json(value.sources)}</textarea><span class="hint">例如 [{"title":"新闻标题","url":"https://example.com/news"}]。</span></div></div><details class="fold"><summary>生成任务信息（不公开运行编号）</summary><div class="grid-2"><div class="field"><label for="b-model">模型名称（自述）</label><input id="b-model" name="model" value="${value.model || ''}" maxlength="256"></div><div class="field"><label for="b-run">运行编号</label><input id="b-run" name="run_id" value="${value.run_id || ''}" maxlength="256"></div></div></details><div class="field"><label for="b-markdown">Markdown 正文</label><textarea id="b-markdown" class="editor" name="markdown" rows="20" ${newEntry ? '' : raw('required')}>
${value.markdown ?? value.content ?? ''}</textarea><span class="hint">最多 1 MiB。外部图片不会加载，来源外链保留。</span></div>`;
}
export function briefingNewPage({ feeds = [], value = {}, error = '', csrf, ...rest }) {
  const body = html`${adminTabs('new')}<div class="page-head"><div><h1>补录科技简报</h1><p>粘贴正文或上传一个 Markdown 文件。补录始终进入待审，可选择历史归属日。</p></div></div>${error ? html`<div class="flash error" role="alert">${error}</div>` : ''}${feeds.length ? html`<form class="panel" method="post" action="/admin/briefings/new" enctype="multipart/form-data">${csrfField(csrf)}${contentFields(value, { feeds, newEntry: true })}<div class="field"><label for="b-file">上传 Markdown（与粘贴正文二选一）</label><input id="b-file" name="file" type="file" accept=".md,.markdown,.txt,text/markdown,text/plain"><span class="hint">文件按 UTF-8 读取，最多 1 MiB。标题、日期与来源以本页表单为准。</span></div><button class="btn primary" type="submit">保存待审候选</button></form>` : html`<section class="panel empty"><strong>请先创建系列</strong><a href="/admin/mcp/briefings/sources">简报来源与推送设置</a></section>`}`;
  return adminPage('补录科技简报', body, csrf, rest);
}
function scanSummary(scan = {}) {
  const a = scan.summary?.byAction || {};
  return html`<div class="scan-summary"><span class="badge act-mask">自动脱敏 ${a.mask || 0}</span><span class="badge act-block">人工决定 ${a.block || 0}</span><span class="badge act-warn">提示 ${a.warn || 0}</span>${scan.truncated ? html`<span class="badge act-block">检查不完整</span>` : ''}${scan.scan_error ? html`<span class="badge act-block">扫描失败</span>` : ''}</div>`;
}
const FORMAT_NAMES = Object.fromEntries(ITEM_FORMAT_CHOICES.map((o) => [o.key, o.name]));
// 后台条目自检：按来源选用的格式严格检查，无法识别时写明原因，写法问题逐条列出；
// 旧写法兼容读取成功时注明前台仍按条目展示，但新稿应改用所选格式
function itemCheckBlock(version, format) {
  if (!version) return '';
  const c = itemCheckSummary(version, format);
  const read = c.reason ? readItems(version, format) : null;
  const outcome = !c.reason ? `识别 ${c.recognized} 条${c.issues.length ? '，以下写法需调整：' : '。'}`
    : read?.legacy ? html`<strong>不符合</strong>，${c.reason}；已按${LEGACY_FORMATS[read.format]?.name || read.format}兼容识别 ${read.items.length} 条展示，新稿请改用${FORMAT_NAMES[c.format] || c.format}。`
    : html`<strong>未识别</strong>，${c.reason}；前台按原卡片展示。`;
  return html`<div class="briefing-item-check"><p class="desc">条目识别（${FORMAT_NAMES[c.format] || c.format}）：${outcome}</p>${c.issues.length ? html`<ul class="hint">${c.issues.map((x) => html`<li>${x}</li>`)}</ul>` : ''}</div>`;
}
export function briefingAdminPage({ briefing: b, preview, publicationPreview, versions = [], csrf, cloudflare = null, ...rest }) {
  const v = b.current_version;
  const scanRevision = preview?.scan?.scan_config_revision ?? b.scan_config_revision;
  const cf = cloudflare || { enabled: true, configured: false };
  const cfLabel = cf.enabled === false ? '刷新 Cloudflare 缓存（已关闭）' : cf.configured ? '刷新 Cloudflare 缓存' : '刷新 Cloudflare 缓存（未配置）';
  const body = html`${adminTabs('list')}<div class="page-head"><div><h1>${titleOf(b)}</h1><p>${channelName(b)} / ${feedName(b)} · ${b.brief_date} ${statusBadge(b)}</p></div><div class="actions">${b.status === 'published' ? html`<a class="btn" href="/briefings/${encodeURIComponent(b.slug)}" target="_blank" rel="noopener">查看前台</a>` : ''}<form class="inline" method="post" action="${rootPath(b)}/purge-cache">${csrfField(csrf)}<button class="btn" type="submit">${cfLabel}</button></form></div></div>
    ${b.pending && preview ? html`<section class="panel briefing-review-panel"><h2>待审候选 ${b.pending_revision}</h2>${itemCheckBlock(preview.preview, briefingFormat(b))}<p class="desc">到期时间：${dateTime(b.pending.expires_at)}。页面打开不锁定候选；提交前会核对当前版本、候选编号和扫描配置。${b.status === 'published' ? '审核期间读者继续看到当前上架版本。' : ''}</p>${scanSummary(preview.scan)}${preview.scan?.truncated || preview.scan?.scan_error ? html`<p class="error-msg" role="alert">检查未完整完成，请编辑为可完整扫描的稿件后再采用。</p>` : ''}<form method="post" action="${rootPath(b)}/adopt">${csrfField(csrf)}${casFields(b, scanRevision)}${preview.scan?.hits?.length ? html`<div class="tbl-wrap"><table class="tbl hits"><thead><tr><th>字段 / 行</th><th>规则</th><th>命中上下文</th><th>替换为</th><th>处置</th></tr></thead><tbody>${preview.scan.hits.map((h) => html`<tr><td>${h.field}<span class="sub">${h.line ? `第 ${h.line} 行` : ''}</span></td><td>${h.ruleName || h.rule_key || ''}<span class="sub">${h.action === 'block' ? '人工决定' : h.action === 'mask' ? '自动脱敏' : '提示'}</span></td><td><div class="ctx">${h.before}<mark>${h.text}</mark>${h.after}</div></td><td>${h.replacement}</td><td>${h.action === 'block' ? html`<select name="d:${h.fp}" required aria-label="${h.field} 命中的处置"><option value="">请选择</option><option value="mask">脱敏替换</option><option value="keep">人工确认保留</option></select>` : html`<span>${h.action === 'warn' ? '保留并提示' : '脱敏替换'}</span>`}</td></tr>`)}</tbody></table></div>` : html`<p class="desc">所有字段均无敏感规则命中。</p>`}<details class="fold"><summary>查看默认脱敏后的预览</summary><h3>${preview.preview?.title}</h3><p>${preview.preview?.summary}</p><div class="prose briefing-prose">${raw(preview.preview?.html || '')}</div></details><div class="form-actions"><button class="btn primary" type="submit" ${preview.scan?.truncated || preview.scan?.scan_error ? raw('disabled') : ''}>${b.status === 'published' ? '采用并替换公开版本' : '采用人工审核版本'}</button>${!['published', 'deleted', 'retired'].includes(b.status) ? html`<button class="btn" type="submit" name="publish" value="1" ${preview.scan?.truncated || preview.scan?.scan_error ? raw('disabled') : ''}>采用并上架</button>` : ''}</div><p class="hint">${b.status === 'published' ? '简报已上架，采用后读者立即看到新版本，无需再次上架。' : '采用修订保持当前上架状态。'}“人工确认保留”仅适用于本候选，不会增加全站白名单。</p></form><div class="form-actions">${actionForm(b, 'reject', '丢弃待审候选', csrf, { danger: true })}<a class="btn" href="${rootPath(b)}">重新扫描 / 刷新</a></div></section>` : ''}
    ${!['deleted', 'retired'].includes(b.status) ? html`<form class="panel" method="post" action="${rootPath(b)}/edit">${csrfField(csrf)}${casFields(b, scanRevision)}<h2>${b.pending ? '编辑待审候选' : '编辑并建立待审修订'}</h2>${contentFields(b.pending || (v ? { ...v, markdown: v.content } : {}))}<button class="btn" type="submit">保存并重新扫描</button></form>` : ''}
    ${v ? html`<section class="panel"><h2>当前版本 ${v.seq}</h2><p class="desc">最初${v.adoption_method === 'auto' ? '自动采用' : '人工采用'} · ${reviewedAt(b) ? `人工审核于 ${dateTime(reviewedAt(b))}` : '未经人工审核'}。下架后重新上架不改变审核状态。</p>${itemCheckBlock(v, briefingFormat(b))}<div class="form-actions">${b.status === 'published' ? actionForm(b, 'unpublish', '下架', csrf, { danger: true }) : publicationForm(b, publicationPreview, csrf)}${!reviewedAt(b) ? html`<a class="btn" href="${rootPath(b)}/versions/${encodeURIComponent(v.id)}">审核当前版本</a>` : ''}</div><details class="fold"><summary>查看当前脱敏正文</summary><div class="prose briefing-prose">${raw(v.html || '')}</div></details></section>` : ''}
    <section class="panel"><h2>版本历史</h2>${versions.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>版本</th><th>采用方式 / 审核</th><th>创建时间</th><th>操作</th></tr></thead><tbody>${versions.map((x) => html`<tr><td>${x.seq} ${x.id === b.current_version_id ? html`<span class="badge ok">当前</span>` : ''}</td><td>${x.adoption_method === 'auto' ? '自动采用' : '人工采用'}<span class="sub">${x.reviewed_at ? '已人工审核' : '未经人工审核'}</span></td><td>${dateTime(x.created_at)}</td><td><a class="btn sm" href="${rootPath(b)}/versions/${encodeURIComponent(x.id)}">查看 / 恢复</a></td></tr>`)}</tbody></table></div>` : html`<p class="desc">尚无可采用版本。</p>`}</section>
    ${!['deleted', 'retired'].includes(b.status) ? html`<form class="panel" method="post" action="${rootPath(b)}/date">${csrfField(csrf)}${casFields(b)}<h2>更正归属日</h2><p class="desc">目标日期必须从未存在同系列日期槽。原日保留退役记录，不能直接改回原日；正文、链接与上架状态保留。</p><div class="form-actions"><input class="input" type="date" name="brief_date" required value="${b.brief_date}" aria-label="新的归属日">${confirmBtn('更正日期', '确认更正', 'btn')}</div></form><section class="panel warn-zone"><h2>删除简报</h2><p class="desc">删除正文、待审候选与全部版本，保留日期槽并关闭机器接收。</p>${actionForm(b, 'delete', '删除简报', csrf, { danger: true })}</section>` : html`<section class="panel warn-zone"><h2>释放日期槽</h2><p class="desc">重新开放此日期的待审接收。迟到的旧提交也可能再次被接收；释放后任何稿件仍须人工审核，不恢复自动首稿资格。</p>${actionForm(b, 'release', '释放日期槽', csrf, { danger: true })}</section>`}
    ${b.intake_closed && !['deleted', 'retired'].includes(b.status) ? html`<section class="panel warn-zone"><h2>重新开放接收</h2><p class="desc">初稿已丢弃，机器输入已关闭。重新开放后仍全部待审，旧提交可能再次被接收。</p>${actionForm(b, 'release', '重新开放日期槽', csrf, { danger: true })}</section>` : ''}`;
  return adminPage(titleOf(b), body, csrf, rest);
}
function publicationForm(b, preview, csrf) {
  const scan = preview?.scan || {};
  const incomplete = scan.truncated || scan.scan_error || scan.summary?.validation_error;
  return html`<form method="post" action="${rootPath(b)}/publish">${csrfField(csrf)}${casFields(b, scan.scan_config_revision ?? b.scan_config_revision)}${versionDecisions(scan)}<p class="hint">按当前规则重新确认。需要保留的命中请逐项选择；替换内容须先采用新版本。上架不生成新版本，也不更改已有审核记录。</p>${incomplete ? html`<p class="error-msg">检查未完整完成，请先编辑并采用可通过扫描的版本。</p>` : ''}<button class="btn" type="submit" ${incomplete ? raw('disabled') : ''}>人工上架</button></form>`;
}
function versionDecisions(scan = {}) {
  if (!scan.hits?.length) return html`<p class="desc">所有字段均无敏感规则命中。</p>`;
  return html`<div class="tbl-wrap"><table class="tbl hits"><thead><tr><th>字段</th><th>规则 / 命中</th><th>替换为</th><th>处置</th></tr></thead><tbody>${scan.hits.map((h) => html`<tr><td>${h.field}</td><td>${h.ruleName}<div class="ctx">${h.before}<mark>${h.text}</mark>${h.after}</div></td><td>${h.replacement}</td><td>${h.action === 'block' ? html`<select name="d:${h.fp}" required aria-label="${h.field} 命中的处置"><option value="">请选择</option><option value="mask">脱敏替换</option><option value="keep">人工确认保留</option></select>` : h.action === 'warn' ? '保留并提示' : '自动脱敏'}</td></tr>`)}</tbody></table></div>`;
}
export function briefingVersionPage({ briefing: b, version: v, preview, csrf, ...rest }) {
  const scan = preview?.scan || {};
  const incomplete = scan.truncated || scan.scan_error || scan.summary?.validation_error;
  const body = html`${adminTabs('list')}<div class="page-head"><div><h1>版本 ${v.seq}</h1><p><a href="${rootPath(b)}">${titleOf(b)}</a> · ${dateTime(v.created_at)} · ${v.adoption_method === 'auto' ? '自动采用' : '人工采用'} · ${v.reviewed_at ? '曾人工审核' : '未经人工审核'}</p></div></div><section class="panel"><h2>${v.title}</h2><p>${v.summary}</p><div class="prose briefing-prose">${raw(v.html || '')}</div>${listValues(v.sources).length ? html`<ul>${v.sources.map((s) => html`<li>${sourceLink(s)}</li>`)}</ul>` : ''}<details class="fold"><summary>查看脱敏 Markdown</summary><pre class="token-once briefing-markdown">${v.content || v.markdown}</pre></details></section><section class="panel"><h2>${v.id === b.current_version_id ? '人工审核或恢复为新版本' : '恢复为新版本'}</h2><p class="desc">按当前规则重新扫描。恢复生成新的人工审核版本，保持现有上架状态；确认当前版本时内容须保持不变。</p>${scanSummary(scan)}${incomplete ? html`<p class="error-msg" role="alert">检查未完整完成或脱敏后字段无效，请先编辑为可完整扫描的稿件。</p>` : ''}<form method="post" action="${rootPath(b)}/versions/${encodeURIComponent(v.id)}/restore">${csrfField(csrf)}${casFields(b, scan.scan_config_revision ?? b.scan_config_revision)}${versionDecisions(scan)}${preview?.preview ? html`<details class="fold"><summary>查看当前规则默认脱敏后的预览</summary><h3>${preview.preview.title}</h3><p>${preview.preview.summary}</p><div class="prose briefing-prose">${raw(preview.preview.html || '')}</div></details>` : ''}<div class="form-actions"><button type="submit" class="btn primary" data-confirm="确认恢复为新版本" ${incomplete ? raw('disabled') : ''}>恢复此版本</button>${v.id === b.current_version_id ? html`<button type="submit" class="btn" formaction="${rootPath(b)}/review" ${incomplete ? raw('disabled') : ''}>确认当前版本已人工审核</button>` : ''}</div><p class="hint">需要替换内容时请恢复为新版本；“确认当前版本”只记录对当前内容的审核，不改写正文。</p></form></section>`;
  return adminPage(`版本 ${v.seq}`, body, csrf, rest);
}
const transportName = value => value === 'http' ? 'HTTP API' : 'MCP';
function feedTransportOptions(values = []) {
  return html`<fieldset class="briefing-transport-options" aria-describedby="briefing-transport-help"><legend>推送方式</legend>${['mcp','http'].map(value=>html`<label class="check"><input type="checkbox" name="transports" value="${value}" ${checked(values.includes(value))}>${transportName(value)}</label>`)}</fieldset>`;
}
export function briefingConnectionsPage({ feeds = [], channels = [], tokens = [], created, paused = false, canonicalMcp = '', canonicalHttp = '', csrf, ...rest }) {
  const channelNames = Object.fromEntries(channels.map(c=>[c.channel_key,c.name]));
  const body = html`<div class="briefing-connections">${mcpTopTabs('briefing')}${serviceTabs('briefing', 'sources')}<div class="page-head"><div><h1>简报来源与推送</h1><p>管理预置或自定义来源的简报任务、推送方式和发布策略。新系列默认人工审核，确认运行正常后可开启合格新稿自动上架。${paused ? '当前全局自动上架已暂停。' : ''}</p></div></div>
    ${created ? html`<section class="panel"><h2>固定令牌已创建</h2><p class="desc">令牌仅本次显示，请立即保存到平台的受保护凭据配置，离开后无法再次查看。</p><div class="token-once">${created.token || created}</div></section>` : ''}
    <section class="panel"><h2>连接地址</h2>${canonicalMcp ? html`<p>MCP 地址</p><div class="token-once">${canonicalMcp}</div>` : html`<p class="desc">尚未配置可信 HTTPS 站点地址，智能体推送暂不可用。</p>`}${canonicalHttp ? html`<p>HTTP API 提交地址</p><div class="token-once">${canonicalHttp}</div>` : ''}<p class="desc">支持 MCP 或 HTTP API 及固定令牌认证的来源均可接入。MCP 可使用 OAuth 授权或固定令牌；HTTP API 使用固定令牌。OAuth 客户端、回调与授权在「MCP 服务 → 客户端与回调」及各服务授权页配置。</p></section>
    <section class="panel briefing-feed-settings" aria-labelledby="briefing-feeds-title">
      <h2 id="briefing-feeds-title">简报系列</h2><p class="desc">每个系列对应一项固定简报任务，例如“每日科技速览”。来源可选预置智能体，也可输入自建智能体或自动化服务的名称。</p>
      <p class="hint" id="briefing-push-help">“允许智能体推送”：勾选后，持有该系列有效凭据的智能体可提交新简报；关闭后拒绝新推送，已上架内容不受影响。是否自动上架由发布策略决定。</p><p class="hint" id="briefing-transport-help">推送方式至少选择一项，可同时允许 MCP 和 HTTP API；提交还必须符合凭据的协议权限。关闭某种方式会立即阻止该方式的新提交，保留已有内容和凭据记录。</p>
      ${feeds.length ? html`<div class="briefing-feed-list">${feeds.map((f) => html`
        <form class="briefing-feed-row" method="post" action="/admin/mcp/briefings/sources/feeds/${encodeURIComponent(f.id)}">${csrfField(csrf)}
          <div><strong>${f.channel_name || f.channel_key}</strong><code class="sub">${f.id}</code><span class="sub">自动发布 ${f.auto_published_count || f.auto_count || 0} · 待审 ${f.pending_count || 0}</span></div>
          <label class="field">系列名称<input name="name" value="${f.name}" required maxlength="160"></label>
          <label class="field">发布策略<select name="publish_policy"><option value="manual_review" ${selected(f.publish_policy !== 'auto_first')}>全部待审</option><option value="auto_first" ${selected(f.publish_policy === 'auto_first')}>合格新稿自动上架</option></select></label>
          ${feedTransportOptions(f.transports)}<div class="form-actions briefing-feed-actions"><label class="check"><input type="checkbox" name="enabled" value="1" aria-describedby="briefing-push-help" ${checked(Boolean(f.enabled))}>允许智能体推送</label><button class="btn" type="submit">保存</button></div>
        </form>`)}</div>` : html`<p class="desc">尚无简报系列，请在下方添加第一个任务。</p>`}
      <details class="fold briefing-feed-create" ${feeds.length ? '' : raw('open')}><summary>新增简报系列</summary>
        <form method="post" action="/admin/mcp/briefings/sources/feeds">${csrfField(csrf)}
          <div class="grid-2"><div class="field"><label for="feed-channel">简报来源</label><select id="feed-channel" name="channel_key" data-briefing-source>${channels.map(c => html`<option value="${c.channel_key}">${c.name}</option>`)}<option value="__new__">新增来源…</option></select></div><div class="field" data-briefing-custom-source><label for="feed-source-name">新来源名称</label><input id="feed-source-name" name="channel_name" maxlength="80" placeholder="例如：我的科技情报 Agent"><span class="hint">选择“新增来源…”时填写；保存后会出现在来源列表。</span></div>${feedNameFields(feeds)}</div>
          ${feedTransportOptions(['mcp'])}<label class="check"><input type="checkbox" name="enabled" value="1" aria-describedby="briefing-push-help" checked>允许智能体推送</label><p class="hint">创建后默认全部待审；后续可在上方调整发布策略。系列 ID 由站点生成。</p><button class="btn primary" type="submit">创建系列</button>
        </form>
      </details><details class="fold briefing-source-manager"><summary>管理来源（名称与条目格式）</summary><p class="hint">条目格式决定列表与详情页如何把简报拆成新闻条目。新增来源默认使用“标准格式 v1”：提示词照抄下方模板的简报无需改代码即可按条目展示；格式不符时整篇按原卡片展示，后台详情页与推送回执会写明原因。修改后对该来源的已有简报立即生效。</p><p class="hint">预置来源名称不可修改；自定义来源可以重命名，不改变系列 ID、历史内容或凭据归属。</p>${channels.map((c) => html`<form class="briefing-source-row" method="post" action="/admin/mcp/briefings/sources/channels/${encodeURIComponent(c.channel_key)}">${csrfField(csrf)}${c.builtin ? html`<div class="field"><span>来源名称</span><strong>${c.name}</strong><span class="sub">预置来源</span></div>` : html`<label class="field">来源名称<input name="name" value="${c.name}" maxlength="80" required></label>`}<label class="field">条目格式<select name="item_format">${ITEM_FORMAT_CHOICES.map((o) => html`<option value="${o.key}" ${selected(o.key === (c.item_format || 'none'))}>${o.name}</option>`)}</select></label><button class="btn" type="submit">保存</button></form>`)}</details><details class="fold briefing-format-template"><summary>简报格式规范与提示词模板（标准格式 v1）</summary><p class="hint">把下面整段附在定时任务提示词的末尾，前面只写任务本身（聚焦领域、信源、筛选标准、每条的分析要点）。说明见 docs/briefing-format.md。</p><pre class="token-once briefing-markdown">${BRIEFING_PROMPT_TEMPLATE}</pre></details><p class="hint">开启自动上架或解除全局暂停，不会自动发布已有待审稿。</p>
    </section>
    <section class="panel"><h2>固定令牌</h2>${tokens.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>名称 / 来源</th><th>范围 / 用途</th><th>状态 / 到期</th><th>最近使用</th><th></th></tr></thead><tbody>${tokens.map((t) => html`<tr><td>${t.name}<span class="sub">${t.channel_name || channelNames[t.channel_key] || t.channel_key}</span></td><td>${listValues(t.feed_ids).map((id) => feeds.find((f) => f.id === id)?.name || id).join('、')}<span class="sub">${listValues(t.transports).map(transportName).join(' / ')} · ${listValues(t.scopes).map((s) => s.endsWith('submit') ? '提交' : '查询自身').join('、')}</span></td><td>${t.revoked_at != null || t.disabled_at != null ? '已吊销 / 停用' : t.expires_at && Date.parse(t.expires_at) <= Date.now() ? '已到期' : '有效'}<span class="sub">${t.expires_at ? dateTime(t.expires_at) : '未设置期限'}</span></td><td>${dateTime(t.last_used_at) || '从未使用'}</td><td>${t.revoked_at == null && t.disabled_at == null ? html`<form method="post" action="/admin/mcp/briefings/sources/tokens/${encodeURIComponent(t.id)}/revoke">${csrfField(csrf)}${confirmBtn('吊销', '确认吊销')}</form>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="desc">尚无固定令牌。</p>`}</section>
    ${feeds.length ? html`<form class="panel" method="post" action="/admin/mcp/briefings/sources/tokens">${csrfField(csrf)}<h2>创建固定令牌</h2><div class="grid-2"><div class="field"><label for="token-name">令牌用途名称</label><input id="token-name" name="name" required maxlength="120"></div><div class="field"><label for="token-channel">简报来源</label><select id="token-channel" name="channel_key">${channels.map(c => html`<option value="${c.channel_key}">${c.name}</option>`)}</select></div><div class="field"><label for="token-expiry">到期时间（可选，带时区）</label><input id="token-expiry" name="expires_at" placeholder="2027-01-13T00:00:00+08:00"></div></div><fieldset class="briefing-admin-fieldset"><legend>允许的系列（必须属于所选来源）</legend>${feeds.map((f) => html`<label class="check"><input type="checkbox" name="feed_ids" value="${f.id}">${f.channel_name || f.channel_key} · ${f.name}（${listValues(f.transports).map(transportName).join(' / ')}）</label>`)}</fieldset><fieldset class="briefing-admin-fieldset"><legend>权限</legend><label class="check"><input type="checkbox" name="scopes" value="briefings:submit" checked>提交简报</label><label class="check"><input type="checkbox" name="scopes" value="briefings:read-own" checked>查询自身简报状态</label></fieldset><fieldset class="briefing-admin-fieldset"><legend>凭据允许的推送方式</legend><label class="check"><input type="checkbox" name="transports" value="mcp">MCP</label><label class="check"><input type="checkbox" name="transports" value="http">HTTP API</label></fieldset><p class="hint">令牌仅显示一次，疑似泄漏请立即吊销并重新签发。</p><button class="btn primary" type="submit">创建令牌</button></form>` : ''}</div>`;
  return adminLayout({ title: '简报来源与推送', body, nav: 'mcp', csrf, ...rest });
}
