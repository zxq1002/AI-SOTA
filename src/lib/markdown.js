// Markdown → 安全 HTML：服务端渲染 + 白名单过滤；Mermaid 交由浏览器按主题渲染
import { randomBytes } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import anchor from 'markdown-it-anchor';
import footnote from 'markdown-it-footnote';
import hljs from 'highlight.js';
import sanitizeHtml from 'sanitize-html';
import { parseFrontMatterSafe } from './front-matter.js';
import { esc } from './html.js';
import { plainText, countWords, normTitle } from './meta.js';
import { applyHistory, removeLines, frontMatterKeepsHistory, dropTitleHeading } from './doc-history.js';
import { parseDataImageUri, normalizeImageSrc, isDataImageSrc, INLINE_IMAGE_DEFAULTS, replaceInlineImagesWithPlaceholder } from './inline-images.js';

// 渲染逻辑变更时递增，服务启动时会自动重渲染旧版本
// 9：en/zh 成对围栏渲染为中英对照双栏（bi-pair）
// 10：CJK 宽容强调——收尾全角标点后紧跟汉字的加粗可正常闭合
// 11：报告内联 data 图片按版本资格与大小预算渲染，构造 HTML 前有界剥离
export const RENDER_REV = 11;

// 页面自身使用的元素 ID，正文标题不得占用（否则会干扰页面脚本）
const RESERVED_IDS = new Set(['main', 'toc-panel', 'ver-select', 'q', 'reports', 'hero-dial', 'band-dial', 'about-dial', 'pw', 'mermaid']);

// 线性移除 HTML 标签：跳过每个 <...> 区间，避免用正则清洗多字符标签绕过或回溯。
// 未闭合的 '<' 按普通字符保留，随后会被下方字符白名单过滤。
function stripHtmlTags(s) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] === '<') {
      const end = s.indexOf('>', i + 1);
      if (end > i + 1) {
        i = end + 1;
        continue;
      }
    }
    out += s[i];
    i++;
  }
  return out;
}

function headingSlug(s) {
  const slug = stripHtmlTags(String(s).trim().toLowerCase())
    .replace(/[\s]+/g, '-')
    .replace(/[^\p{L}\p{N}\-_]/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
  const out = slug || 'section';
  return RESERVED_IDS.has(out) ? `sec-${out}` : out;
}

// CJK 宽容强调：CommonMark 侧翼判定把全角标点一律当标点，导致「**…（X）**汉字」「**“…”**的」这类
// 收尾紧跟汉字的加粗不闭合、星号原样显示在页面上。CJK 排版里收型全角标点归属前文、启型归属后文，
// 故仅在 CJK 邻接语境把它们按文字参与判定；非 CJK 语境与 CommonMark 行为完全一致。
const CJK_TEXT_CHAR = /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const CJK_CLOSE_PUNCT = /[）」』】〉》”’、。！？；：…—]/;
const CJK_OPEN_PUNCT = /[（「『【〈《“‘]/;

// 与 StateInline.scanDelims 同构（markdown-it 15），仅在全角标点侧翼判定处追加 CJK 宽容
function scanDelimsCjk(state, start, canSplitWord, utils) {
  const max = state.posMax;
  const marker = state.src.charCodeAt(start);
  let lastChar;
  if (start === 0) lastChar = 32;
  else if (start === 1) {
    lastChar = state.src.charCodeAt(0);
    if ((lastChar & 63488) === 55296) lastChar = 65533;
  } else {
    lastChar = state.src.charCodeAt(start - 1);
    if ((lastChar & 64512) === 56320) {
      const highSurr = state.src.charCodeAt(start - 2);
      lastChar = (highSurr & 64512) === 55296 ? 65536 + ((highSurr - 55296) << 10) + (lastChar - 56320) : 65533;
    } else if ((lastChar & 64512) === 55296) lastChar = 65533;
  }
  let pos = start;
  while (pos < max && state.src.charCodeAt(pos) === marker) pos++;
  const count = pos - start;
  let nextChar = pos < max ? state.src.charCodeAt(pos) : 32;
  if ((nextChar & 64512) === 55296) {
    const lowSurr = state.src.charCodeAt(pos + 1);
    nextChar = (lowSurr & 64512) === 56320 ? 65536 + ((nextChar - 55296) << 10) + (lowSurr - 56320) : 65533;
  } else if ((nextChar & 64512) === 56320) nextChar = 65533;
  let isLastPunctChar = utils.isMdAsciiPunct(lastChar) || utils.isPunctCharCode(lastChar);
  let isNextPunctChar = utils.isMdAsciiPunct(nextChar) || utils.isPunctCharCode(nextChar);
  const isLastWhiteSpace = utils.isWhiteSpace(lastChar);
  const isNextWhiteSpace = utils.isWhiteSpace(nextChar);
  const lastStr = String.fromCodePoint(lastChar);
  const nextStr = String.fromCodePoint(nextChar);
  if (isLastPunctChar && CJK_CLOSE_PUNCT.test(lastStr) && CJK_TEXT_CHAR.test(nextStr)) isLastPunctChar = false;
  if (isNextPunctChar && CJK_OPEN_PUNCT.test(nextStr) && CJK_TEXT_CHAR.test(lastStr)) isNextPunctChar = false;
  const left_flanking = !isNextWhiteSpace && (!isNextPunctChar || isLastWhiteSpace || isLastPunctChar);
  const right_flanking = !isLastWhiteSpace && (!isLastPunctChar || isNextWhiteSpace || isNextPunctChar);
  return {
    can_open: left_flanking && (canSplitWord || !right_flanking || isLastPunctChar),
    can_close: right_flanking && (canSplitWord || !left_flanking || isNextPunctChar),
    length: count,
  };
}

// ---------- 内联 data 图片预算 ----------
// 每个渲染调用共享同一个可变预算对象。Markdown 图片在拼接 HTML 前计费并剥离；
// 原始 HTML <img> 由最终 sanitize-html 的真实解析结果统一复核并整枚丢弃，
// 引用式图片因此不会在输出字符串中放大。
function imageStateFor(opts = {}) {
  const limits = opts.imageLimits || {};
  const maxImageBytes = Number.isFinite(limits.maxImageBytes)
    ? limits.maxImageBytes : (Number.isFinite(limits.maxImageKB) ? limits.maxImageKB : INLINE_IMAGE_DEFAULTS.maxImageKB) * 1024;
  const maxDocBytes = Number.isFinite(limits.maxDocBytes)
    ? limits.maxDocBytes : (Number.isFinite(limits.maxDocKB) ? limits.maxDocKB : INLINE_IMAGE_DEFAULTS.maxDocKB) * 1024;
  return {
    allowDataImages: !!opts.allowDataImages,
    maxImageBytes,
    maxDocBytes,
    usedBytes: 0,
    strippedImages: 0,
    normalizations: 0,
    uriCache: new Map(),
    // 每次渲染随机生成，Markdown 自己产出的图片带此标记；原始 HTML 无法预测，
    // 因此不能靠静态属性名伪造“已计费”状态。
    nonce: randomBytes(16).toString('hex'),
  };
}

// 校验一张 data 图片是否可在当前预算内渲染；同一原始 URI 复用规范化与解析结果，
// 但仍按出现次数计费。预算耗尽后不再对后续完整 URI 做规范化/解码。
function budgetVerdict(uri, state) {
  const raw = String(uri ?? '');
  // 先按原始 URI 查缓存：引用式图片重复出现时不再次规范化/扫描整段 base64。
  const cached = state ? state.uriCache.get(raw) : null;
  if (cached) {
    const { src, parsed } = cached;
    if (!isDataImageSrc(src)) return { ok: true, data: false, src };
    if (!state.allowDataImages) return { ok: false, data: true };
    if (!parsed.ok || parsed.bytes > state.maxImageBytes) return { ok: false, data: true };
    if (state.usedBytes + parsed.uriBytes > state.maxDocBytes) return { ok: false, data: true };
    return { ok: true, data: true, src, uriBytes: parsed.uriBytes };
  }
  const looksData = isDataImageSrc(raw);
  if (!state || !state.allowDataImages) {
    return looksData ? { ok: false, data: true } : { ok: true, data: false, src: normalizeImageSrc(raw) };
  }
  // 预算已耗尽时不再规范化完整 URI；廉价协议判断已足以拒绝 data 候选。
  if (state.usedBytes >= state.maxDocBytes && looksData) return { ok: false, data: true };
  state.normalizations += 1;
  const src = normalizeImageSrc(raw);
  if (!isDataImageSrc(src)) {
    state.uriCache.set(raw, { src, parsed: null });
    return { ok: true, data: false, src };
  }
  const parsed = parseDataImageUri(src);
  state.uriCache.set(raw, { src, parsed });
  if (!parsed.ok || parsed.bytes > state.maxImageBytes) return { ok: false, data: true };
  if (state.usedBytes + parsed.uriBytes > state.maxDocBytes) return { ok: false, data: true };
  return { ok: true, data: true, src, uriBytes: parsed.uriBytes };
}

function createMd({ anchors = true } = {}) {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: false,
    breaks: false,
  });
  md.use(footnote);
  // 与检查器一致：先让 data: 候选进入 token，再由图片规则按白名单校验并剥离；
  // 链接的 data: 仍会在 sanitize-html 阶段被协议白名单移除。
  const validateLink = md.validateLink.bind(md);
  md.validateLink = (url) => (/^data:/i.test(String(url || '')) ? true : validateLink(url));
  if (anchors) md.use(anchor, {
    level: [1, 2, 3, 4],
    slugify: headingSlug,
    permalink: anchor.permalink.linkInsideHeader({
      symbol: '#',
      placement: 'after',
      class: 'h-anchor',
      ariaHidden: true,
    }),
  });

  // 替换 emphasis 的 tokenize（ruler2 的配对逻辑沿用原实现）：侧翼判定改用 CJK 宽容版本，
  // delimiter 结构（marker/length/token/end/open/close）与原版完全一致
  md.inline.ruler.at('emphasis', (state, silent) => {
    const start = state.pos;
    const marker = state.src.charCodeAt(start);
    if (silent) return false;
    if (marker !== 95 && marker !== 42) return false;
    const scanned = scanDelimsCjk(state, start, marker === 42, md.utils);
    for (let i = 0; i < scanned.length; i++) {
      const token = state.push('text', '', 0);
      token.content = String.fromCharCode(marker);
      state.delimiters.push({ marker, length: scanned.length, token: state.tokens.length - 1, end: -1, open: scanned.can_open, close: scanned.can_close });
    }
    state.pos += scanned.length;
    return true;
  });

  // 代码块：mermaid 交给前端；其他语言服务端高亮。
  // 中英对照：```en 围栏紧跟 ```zh 围栏（中间只允许空行）→ 左右双栏 bi-pair，
  // 块内按普通 Markdown 递归渲染（对照实例不启用锚点，块内标题不进目录、不产生锚点 id）；
  // 不成对（缺另一侧、中间隔了正文、顺序颠倒）时降级为普通代码块，内容不丢失。
  md.renderer.rules.fence = (tokens, idx, options, env) => {
    const token = tokens[idx];
    const info = (token.info || '').trim().split(/\s+/)[0].toLowerCase();
    const code = token.content;
    const neighborInfo = (t) => (t && t.type === 'fence' ? ((t.info || '').trim().split(/\s+/)[0] || '').toLowerCase() : '');
    if (info === 'en' && neighborInfo(tokens[idx + 1]) === 'zh') {
      const innerEnv = { removeImages: !!env.removeImages, imageState: env.imageState };
      return `<div class="bi-pair"><div class="bi-en">${biInner.render(code, innerEnv)}</div><div class="bi-zh">${biInner.render(tokens[idx + 1].content, innerEnv)}</div></div>\n`;
    }
    if (info === 'zh' && neighborInfo(tokens[idx - 1]) === 'en') return ''; // 已并入前一个对照块
    if (info === 'mermaid') {
      return `<figure class="diagram"><pre class="mermaid-src">${esc(code)}</pre></figure>\n`;
    }
    let body;
    let lang = '';
    if (info && hljs.getLanguage(info)) {
      lang = info;
      try {
        body = hljs.highlight(code, { language: info, ignoreIllegals: true }).value;
      } catch {
        body = esc(code);
      }
    } else {
      body = esc(code);
    }
    const langAttr = lang ? ` data-lang="${esc(lang)}"` : '';
    return `<pre class="code"${langAttr}><code class="hljs${lang ? ' language-' + esc(lang) : ''}">${body}</code></pre>\n`;
  };

  // 表格包一层滚动容器，窄屏可横向滑动
  md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';

  // 外链新窗口打开
  const defaultLinkOpen = md.renderer.rules.link_open || ((t, i, o, e, self) => self.renderToken(t, i, o));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const href = token.attrGet('href') || '';
    // 普通链接永不放行 data: 目标：在拼接 HTML 前删除 href，保留链接文字，
    // 避免同一引用定义被大量链接复用时在消毒前复制完整 base64。
    if (/^[\s\u0000-\u001f]*data:/i.test(href)) {
      const at = token.attrIndex('href');
      if (at >= 0) token.attrs.splice(at, 1);
    } else if (/^https?:\/\//i.test(href)) {
      token.attrSet('target', '_blank');
      token.attrSet('rel', 'noopener noreferrer');
    }
    return defaultLinkOpen(tokens, idx, options, env, self);
  };
  // markdown-it 15 起图片可能不再注册默认 rules.image；缺失时按内置规则语义兜底，
  // 用替代文本补齐 alt 后走通用 token 渲染，避免直接调用 undefined。
  const defaultImage = md.renderer.rules.image || ((tokens, idx, options, env, self) => {
    const token = tokens[idx];
    // 仅在有内联子 token 时按内置规则重算 alt；若新版本已在 token 上写好 alt，则保持原值。
    if (Array.isArray(token.children) && token.children.length && typeof self.renderInlineAsText === 'function') {
      token.attrSet('alt', self.renderInlineAsText(token.children, options, env));
    } else if (token.attrIndex('alt') < 0) {
      token.attrSet('alt', token.content || '');
    }
    return self.renderToken(tokens, idx, options);
  });
  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    if (env.removeImages) return '';
    const token = tokens[idx];
    const raw = token.attrGet('src');
    const state = env.imageState;
    const verdict = budgetVerdict(raw, state);
    if (verdict.data) {
      if (!verdict.ok) {
        if (state) state.strippedImages++;
        return '';
      }
      token.attrSet('src', verdict.src);
      state.usedBytes += verdict.uriBytes;
      token.attrSet('data-inline-nonce', state.nonce);
    }
    return defaultImage(tokens, idx, options, env, self);
  };
  return md;
}

const md = createMd();
// 对照块内部渲染：与主实例同规则，但不加标题锚点（不进目录、不产生重复 id）
const biInner = createMd({ anchors: false });

// 白名单过滤：未列出的标签转义为文本（报告里常见 `<name>` 这类占位写法，不能直接删掉）
function keepId(attribs, re) {
  if (attribs.id !== undefined && !re.test(attribs.id)) {
    const { id, ...rest } = attribs;
    return rest;
  }
  return attribs;
}

// 作者手写的锚点（如参考文献 <a id="ref-1"></a>）：只接受含连字符的名称。
// 含连字符的名称不能作为 JS 标识符被直接访问，不会经 window 命名属性覆盖页面脚本的全局对象；页面自身占用的 ID 一律去掉
const AUTHOR_ANCHOR = /^[A-Za-z][\w]*(?:-[\w]+)+$/;
function authorAnchor(attribs) {
  const { name, ...rest } = attribs;
  // 旧式 <a name="x"> 转为 id
  const id = rest.id !== undefined ? rest.id : name;
  if (id === undefined) return rest;
  delete rest.id;
  if (/^fnref\d+(?::\d+)?$/.test(id) || (id.length <= 64 && AUTHOR_ANCHOR.test(id) && !RESERVED_IDS.has(id))) rest.id = id;
  return rest;
}

// 与简报的二次过滤共用属性定义；样式类仍由 allowedClasses 单独限制。
export const MARKDOWN_ALLOWED_ATTRIBUTES = {
  a: ['href', 'id', 'name', 'target', 'rel', 'title', 'aria-hidden'],
  img: ['src', 'alt', 'title', 'width', 'height', 'loading'],
  h1: ['id'], h2: ['id'], h3: ['id'], h4: ['id'], h5: ['id'], h6: ['id'],
  td: ['style', 'colspan', 'rowspan', 'align'],
  th: ['style', 'colspan', 'rowspan', 'align'],
  pre: ['data-lang'],
  li: ['id'],
  sup: ['id'],
  ol: ['start'],
  abbr: ['title'],
  details: ['open'],
  input: ['type', 'checked', 'disabled'],
};

const SANITIZE = {
  allowedTags: [
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'blockquote', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
    'a', 'b', 'strong', 'i', 'em', 'u', 's', 'del', 'ins', 'mark', 'sub', 'sup', 'small', 'kbd', 'abbr',
    'code', 'pre', 'span', 'div', 'figure', 'figcaption', 'br', 'hr', 'img',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
    'details', 'summary', 'section', 'input',
  ],
  allowedAttributes: MARKDOWN_ALLOWED_ATTRIBUTES,
  // class 只允许渲染器自身产生的取值，正文无法借用站点样式伪造页面元素（如全屏遮罩、提示条）
  allowedClasses: {
    a: ['h-anchor', 'footnote-backref'],
    pre: ['code', 'mermaid-src'],
    code: ['hljs', 'language-*'],
    span: ['hljs-*', 'language-*'],
    div: ['table-wrap', 'bi-pair', 'bi-en', 'bi-zh'],
    figure: ['diagram'],
    section: ['footnotes'],
    ol: ['footnotes-list'],
    li: ['footnote-item'],
    sup: ['footnote-ref'],
    hr: ['footnotes-sep'],
  },
  allowedStyles: {
    td: { 'text-align': [/^(left|right|center)$/] },
    th: { 'text-align': [/^(left|right|center)$/] },
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesAppliedToAttributes: ['href', 'src'],
  allowProtocolRelative: false,
  disallowedTagsMode: 'escape',
  transformTags: {
    // a 的 id：脚注产生的格式，或作者手写的含连字符锚点；其他元素只保留脚注 id
    a: (tagName, attribs) => {
      const out = authorAnchor(attribs);
      // 新窗口打开的链接一律加 noopener，防止被打开页面反向控制本页
      if (out.target) { out.target = '_blank'; out.rel = 'noopener noreferrer'; }
      return { tagName, attribs: out };
    },
    li: (tagName, attribs) => ({ tagName, attribs: keepId(attribs, /^fn\d+$/) }),
    sup: (tagName, attribs) => ({ tagName, attribs: keepId(attribs, /^fnref\d+(?::\d+)?$/) }),
    input: (tagName, attribs) => ({ tagName, attribs: { type: 'checkbox', disabled: 'disabled', ...(attribs.checked !== undefined ? { checked: 'checked' } : {}) } }),
  },
  exclusiveFilter: (frame) => frame.tag === 'input' && frame.attribs.type && frame.attribs.type !== 'checkbox',
};


// 目录：收集 h1–h3；若正文存在多个 h1，则 h1 作为一级，否则从 h2 开始。
// 渲染目录与按章节读取共用同一筛选规则与锚点来源，保证 get_report_outline 的 toc 锚点可回读。
function collectTocEntries(tokens) {
  const heads = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'heading_open' && ['h1', 'h2', 'h3'].includes(t.tag)) {
      heads.push({
        level: Number(t.tag[1]), id: t.attrGet('id'), text: plainText(tokens[i + 1]?.content ?? ''),
        tokenIndex: i, tokenLevel: t.level, lineStart: t.map ? t.map[0] : null,
      });
    }
  }
  const h1Count = heads.filter((h) => h.level === 1).length;
  const top = h1Count >= 2 ? 1 : 2;
  return heads
    .filter((h) => h.level >= top && h.level <= top + 1 && h.id && h.text)
    .map((h) => ({
      level: h.level - top + 1, rawLevel: h.level, id: h.id, text: h.text,
      tokenIndex: h.tokenIndex, tokenLevel: h.tokenLevel, lineStart: h.lineStart,
    }));
}

export class MarkdownSectionError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'MarkdownSectionError';
    this.code = code;
    Object.assign(this, extra);
  }
}

function firstBlockIndex(tokens) {
  return tokens.findIndex((t) => t.block && (t.nesting === 1 || ['fence', 'hr', 'html_block', 'code_block'].includes(t.type)));
}

function normalizeTocExpectation(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || !Number.isInteger(entry.level)
      || typeof entry.id !== 'string' || typeof entry.text !== 'string') return null;
    out.push({ level: entry.level, id: entry.id, text: entry.text });
  }
  return out;
}

function tocMatches(entries, expected) {
  if (entries.length !== expected.length) return false;
  return entries.every((entry, i) => entry.level === expected[i].level
    && entry.id === expected[i].id && entry.text === expected[i].text);
}

function buildSectionCandidate(tokens, { title, front, hideHistory, history, mode }) {
  let droppedTitleLines = null;
  if (mode === 'title') {
    // 沿用 dropTitleHeading 判定，并记录被剥离首标题的源码行，全文与章节读取均不返回该行。
    if (title) {
      const first = firstBlockIndex(tokens);
      const candidate = first >= 0 ? tokens[first] : null;
      const inline = first >= 0 ? tokens[first + 1] : null;
      if (candidate?.type === 'heading_open' && candidate.tag === 'h1' && inline
        && normTitle(inline.content).startsWith(normTitle(title)) && candidate.map) {
        droppedTitleLines = [candidate.map[0], candidate.map[1]];
      }
    }
    if (!dropTitleHeading(tokens, title, normTitle)) droppedTitleLines = null;
  } else if (mode === 'first-h1') {
    // 标题被后台改名后，按发布时既有的首标题剥离结果校准（仅当首个块就是 h1 时剥离）。
    const first = firstBlockIndex(tokens);
    const candidate = first >= 0 ? tokens[first] : null;
    if (candidate?.type === 'heading_open' && candidate.tag === 'h1' && tokens[first + 1]) {
      if (candidate.map) droppedTitleLines = [candidate.map[0], candidate.map[1]];
      tokens.splice(first, 3);
    }
  }
  const removedLines = [];
  if (hideHistory) {
    const rules = { ...(history || {}) };
    if (frontMatterKeepsHistory(front)) rules.mode = 'keep';
    removedLines.push(...(applyHistory(tokens, rules).removedLines || []));
  }
  return { tokens, droppedTitleLines, removedLines, entries: collectTocEntries(tokens) };
}

/**
 * 从报告正文提取可见全文或指定章节，复用 renderMarkdown 同一解析实例、首标题剥离、
 * 历史隐藏与目录筛选规则；传入 expectedToc（如持久化的 versions.toc）时据此校准首标题处理
 * 与章节索引，保证后台改名后目录锚点仍可逐项回读。命中章节标题与 versions.toc 保持 1:1 对齐。
 * @param {string} source 报告 Markdown（可含 front matter）
 * @param {object} [opts] { title, hideHistory, history, section, expectedToc, imagePlaceholders }
 * @returns {{ content: string, section: { id: string, title: string, level: number } | null, toc: Array<{level:number,id:string,text:string}> }}
 */
export function extractMarkdownSection(source, {
  title = '', hideHistory = true, history = {}, section, expectedToc, imagePlaceholders = false,
} = {}) {
  // 与 renderMarkdown 一致先按原始换行解析 front matter（其分隔行只认 LF/CRLF，
  // 单独 CR 的 front matter 不被识别，避免提前规范化而激活前台未生效的 history: keep）；
  // 再仅对提取出的正文统一换行，供词元解析、图片替换与按行切片共用同一行坐标。
  const raw = String(source || '');
  const { data: front, content: rawBody } = parseFrontMatterSafe(raw);
  const body = rawBody.replace(/\r\n?/g, '\n');
  const expected = normalizeTocExpectation(expectedToc);
  let chosen = null;
  for (const mode of expected ? ['title', 'first-h1', 'none'] : ['title']) {
    const candidate = buildSectionCandidate(md.parse(body, {}), { title, front, hideHistory, history, mode });
    if (!chosen) chosen = candidate;
    if (!expected || tocMatches(candidate.entries, expected)) { chosen = candidate; break; }
  }
  const { tokens, droppedTitleLines, removedLines, entries } = chosen;
  const removed = new Set();
  for (const [a, b] of removedLines) {
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    for (let n = Math.max(0, a); n < b; n++) removed.add(n);
  }
  if (droppedTitleLines) for (let n = droppedTitleLines[0]; n < droppedTitleLines[1]; n++) removed.add(n);

  const lines = body.split('\n');
  let outputLines = lines;
  if (imagePlaceholders) {
    // 基于整篇可见 Markdown 的解析位置替换内联图，避免章节切片丢失列表/引用等容器上下文。
    const replaced = replaceInlineImagesWithPlaceholder(body, { bodyOnly: true });
    const replacedLines = replaced.split('\n');
    if (replacedLines.length === lines.length) outputLines = replacedLines;
  }
  let matched = null;
  if (section !== undefined && section !== null) {
    const query = String(section).trim();
    const findId = (id) => entries.find((entry) => entry.id === id);
    matched = findId(query);
    if (!matched && query.startsWith('#')) matched = findId(query.slice(1));
    if (!matched) {
      const norm = (value) => String(value).trim().toLowerCase();
      const wanted = norm(query);
      const hits = entries.filter((entry) => norm(entry.text) === wanted);
      if (hits.length === 1) matched = hits[0];
      else if (hits.length > 1) {
        throw new MarkdownSectionError('ambiguous_section', 'Section title matches multiple headings; pass an anchor id from get_report_outline', {
          candidates: hits.map((entry) => ({ id: entry.id, title: entry.text, level: entry.level })),
        });
      } else {
        throw new MarkdownSectionError('section_not_found', 'Section not found; call get_report_outline for the chapter list');
      }
    }
  }

  let startLine = 0;
  let endLine = lines.length;
  if (matched) {
    startLine = Number.isInteger(matched.lineStart) ? matched.lineStart : 0;
    const startMapEnd = tokens[matched.tokenIndex]?.map?.[1];
    let maxEnd = Number.isInteger(startMapEnd) ? startMapEnd : startLine;
    let boundary = null;
    for (let j = matched.tokenIndex + 3; j < tokens.length; j++) {
      const tok = tokens[j];
      if (tok.type === 'footnote_block_open') break;
      if (tok.map && Number.isInteger(tok.map[1]) && tok.map[1] > maxEnd) maxEnd = tok.map[1];
      if (tok.type === 'heading_open' && tok.level === matched.tokenLevel && Number(tok.tag[1]) <= matched.rawLevel) {
        if (tok.map && Number.isInteger(tok.map[0])) { boundary = tok.map[0]; break; }
        continue;
      }
      if (matched.tokenLevel > 0 && tok.nesting === -1 && tok.level < matched.tokenLevel) {
        let open = null;
        for (let k = matched.tokenIndex - 1; k >= 0; k--) {
          if (tokens[k].nesting === 1 && tokens[k].level === tok.level) { open = tokens[k]; break; }
        }
        const outerEnd = open?.map?.[1];
        boundary = Number.isInteger(outerEnd) ? outerEnd : maxEnd;
        break;
      }
    }
    endLine = Number.isInteger(boundary) ? boundary : lines.length;
    if (endLine < startLine) endLine = startLine;
  }

  const kept = [];
  for (let n = startLine; n < endLine && n < outputLines.length; n++) {
    if (!removed.has(n)) kept.push(outputLines[n]);
  }
  return {
    content: kept.join('\n'),
    section: matched ? { id: matched.id, title: matched.text, level: matched.level } : null,
    toc: entries.map(({ level, id, text }) => ({ level, id, text })),
  };
}

/**
 * 渲染 Markdown
 * @param {string} source 脱敏后的 Markdown
 * @param {object} opts { title, removeImages, hideHistory, history, allowDataImages, imageLimits, audit }
 *   removeImages 简报模式移除所有图像；allowDataImages 仅显式 true 时允许合规 data 图片；
 *   imageLimits 为 { maxImageBytes, maxDocBytes }（缺省 1 MB / 5 MB）；
 *   hideHistory 去掉“版本与更新历史”章节（前台阅读用），目录与字数随之排除；
 *   history 为识别规则 { hide, keep, mode }（后台补充词、例外词与单篇设置），front matter 的 history: keep 同样整篇保留
 * @returns {{ html: string, toc: Array<{level:number,id:string,text:string}>, words: number, diagrams: number, bilingual: number, hiddenSections: string[], strippedImages: number, ... }}
 */
export function renderMarkdown(source, opts = {}) {
  const original = String(source || '');
  // 与检查器共用 front matter 提取与解析失败回退；解析失败时按普通正文保留。
  const { data: front, content: body } = parseFrontMatterSafe(original);
  const state = imageStateFor({ ...opts, allowDataImages: !!opts.allowDataImages && !opts.removeImages });
  // 文档预算按完整原文（含 front matter）计算，与写入口口径一致；超限时即使版本有资格也剥离内联图。
  if (Buffer.byteLength(original, 'utf8') > state.maxDocBytes) state.allowDataImages = false;
  const env = { removeImages: !!opts.removeImages, imageState: state };
  const tokens = md.parse(body, env);

  // 去掉与报告标题重复的首个 h1（与元数据提取共用）
  dropTitleHeading(tokens, opts.title, normTitle);

  // 前台阅读：去掉版本与更新历史章节，位置不限；整篇都是历史时保留全文
  let visible = body;
  const hiddenSections = [];
  let hiddenLines = [];
  if (opts.hideHistory) {
    const rules = { ...(opts.history || {}) };
    if (frontMatterKeepsHistory(front)) rules.mode = 'keep';
    // 与元数据提取共用：去掉历史区间与只被其引用的脚注，字数按剩余正文计算
    const res = applyHistory(tokens, rules);
    hiddenLines = res.hiddenLines;
    hiddenSections.push(...res.titles.map((t) => plainText(t)));
    visible = removeLines(body, res.removedLines);
  }

  // 目录：收集 h1–h3；若正文存在多个 h1，则 h1 作为一级，否则从 h2 开始
  const toc = collectTocEntries(tokens).map(({ level, id, text }) => ({ level, id, text }));

  const rendered = md.renderer.render(tokens, md.options, env);
  const baseSanitize = opts.removeImages ? {
    ...SANITIZE,
    allowedTags: SANITIZE.allowedTags.filter((tag) => !['img', 'picture', 'source'].includes(tag)),
    disallowedTagsMode: 'discard',
  } : SANITIZE;
  // 最终消毒阶段使用真实 HTML 解析后的属性复核所有实际保留的 <img src>：
  // - Markdown 图片带本次渲染随机 nonce，已在前一步计费；
  // - 原始 HTML（含实体混淆、引号内 >、data-src 等）一律在这里按 MIME/魔数/单张/预算复核；
  // - 非法或超限图片加临时标记，由 exclusiveFilter 整枚丢弃，绝不只依赖协议白名单。
  const sanitize = {
    ...baseSanitize,
    allowedAttributes: {
      ...baseSanitize.allowedAttributes,
      img: [...(baseSanitize.allowedAttributes.img || []), 'data-inline-drop'],
    },
    transformTags: {
      ...baseSanitize.transformTags,
      img: (tagName, attribs) => {
        const out = { ...attribs };
        const nonce = out['data-inline-nonce'];
        if (nonce !== undefined) {
          delete out['data-inline-nonce'];
          if (nonce === state.nonce) {
            out.loading = 'lazy';
            return { tagName, attribs: out };
          }
        }
        const verdict = budgetVerdict(out.src, state);
        if (verdict.data) {
          if (!verdict.ok) {
            state.strippedImages++;
            // 不带 src 输出，避免把超限/非法 data URI 拼进中间字符串。
            return { tagName, attribs: { 'data-inline-drop': '1' } };
          }
          state.usedBytes += verdict.uriBytes;
          out.src = verdict.src;
        } else if (verdict.src !== undefined && out.src !== undefined) {
          out.src = verdict.src;
        }
        out.loading = 'lazy';
        return { tagName, attribs: out };
      },
    },
    exclusiveFilter: (frame) => {
      if (frame.tag === 'img' && String(frame.attribs['data-inline-drop'] || '') === '1') return true;
      return baseSanitize.exclusiveFilter ? baseSanitize.exclusiveFilter(frame) : false;
    },
  };
  // 仅在允许内联图（且原文未超预算）时对 img 放行 data 协议；
  // a[href] 等始终沿用原白名单，data: 链接永远不会被放行。
  if (state.allowDataImages) {
    sanitize.allowedSchemesByTag = { ...(baseSanitize.allowedSchemesByTag || {}), img: ['http', 'https', 'data'] };
  }
  const html = sanitizeHtml(rendered, sanitize);
  const diagrams = (html.match(/class="mermaid-src"/g) || []).length;
  const bilingual = (html.match(/class="bi-pair"/g) || []).length;
  return {
    html, toc, words: countWords(visible), diagrams, bilingual, hiddenSections,
    strippedImages: state.strippedImages,
    ...(opts.audit ? { body, hiddenLines, imageNormalizations: state.normalizations } : {}),
  };
}
