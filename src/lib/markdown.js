// Markdown → 安全 HTML：服务端渲染 + 白名单过滤；Mermaid 交由浏览器按主题渲染
import MarkdownIt from 'markdown-it';
import anchor from 'markdown-it-anchor';
import footnote from 'markdown-it-footnote';
import hljs from 'highlight.js';
import sanitizeHtml from 'sanitize-html';
import { parseFrontMatter } from './front-matter.js';
import { esc } from './html.js';
import { plainText, countWords, normTitle } from './meta.js';
import { applyHistory, removeLines, frontMatterKeepsHistory, dropTitleHeading } from './doc-history.js';

// 渲染逻辑变更时递增，服务启动时会自动重渲染旧版本
// 9：en/zh 成对围栏渲染为中英对照双栏（bi-pair）
// 10：CJK 宽容强调——收尾全角标点后紧跟汉字的加粗可正常闭合
export const RENDER_REV = 10;

// 页面自身使用的元素 ID，正文标题不得占用（否则会干扰页面脚本）
const RESERVED_IDS = new Set(['main', 'toc-panel', 'ver-select', 'q', 'reports', 'hero-dial', 'band-dial', 'about-dial', 'pw', 'mermaid']);

function headingSlug(s) {
  const slug = String(s)
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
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

function createMd({ anchors = true } = {}) {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: false,
    breaks: false,
  });
  md.use(footnote);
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
      const innerEnv = { removeImages: !!env.removeImages };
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
    const href = tokens[idx].attrGet('href') || '';
    if (/^https?:\/\//i.test(href)) {
      tokens[idx].attrSet('target', '_blank');
      tokens[idx].attrSet('rel', 'noopener noreferrer');
    }
    return defaultLinkOpen(tokens, idx, options, env, self);
  };
  const defaultImage = md.renderer.rules.image;
  md.renderer.rules.image = (tokens, idx, options, env, self) => env.removeImages
    ? '' : defaultImage(tokens, idx, options, env, self);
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
    img: (tagName, attribs) => ({ tagName, attribs: { ...attribs, loading: 'lazy' } }),
    input: (tagName, attribs) => ({ tagName, attribs: { type: 'checkbox', disabled: 'disabled', ...(attribs.checked !== undefined ? { checked: 'checked' } : {}) } }),
  },
  exclusiveFilter: (frame) => frame.tag === 'input' && frame.attribs.type && frame.attribs.type !== 'checkbox',
};


/**
 * 渲染 Markdown
 * @param {string} source 脱敏后的 Markdown
 * @param {object} opts { title, removeImages, hideHistory, history } 简报模式移除所有图像，报告默认行为保持；
 *   hideHistory 去掉“版本与更新历史”章节（前台阅读用），目录与字数随之排除；
 *   history 为识别规则 { hide, keep, mode }（后台补充词、例外词与单篇设置），front matter 的 history: keep 同样整篇保留
 * @returns {{ html: string, toc: Array<{level:number,id:string,text:string}>, words: number, diagrams: number, bilingual: number, hiddenSections: string[] }}
 */
export function renderMarkdown(source, opts = {}) {
  let body = String(source || '');
  let front = {};
  try {
    ({ data: front, content: body } = parseFrontMatter(body));
  } catch {
    // 保留原文
  }
  const env = { removeImages: !!opts.removeImages };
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
  const heads = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'heading_open' && ['h1', 'h2', 'h3'].includes(t.tag)) {
      heads.push({ level: Number(t.tag[1]), id: t.attrGet('id'), text: plainText(tokens[i + 1].content) });
    }
  }
  const h1Count = heads.filter((h) => h.level === 1).length;
  const top = h1Count >= 2 ? 1 : 2;
  const toc = heads
    .filter((h) => h.level >= top && h.level <= top + 1 && h.id && h.text)
    .map((h) => ({ level: h.level - top + 1, id: h.id, text: h.text }));

  const rendered = md.renderer.render(tokens, md.options, env);
  const sanitize = opts.removeImages ? {
    ...SANITIZE,
    allowedTags: SANITIZE.allowedTags.filter((tag) => !['img', 'picture', 'source'].includes(tag)),
    disallowedTagsMode: 'discard',
  } : SANITIZE;
  const html = sanitizeHtml(rendered, sanitize);
  const diagrams = (html.match(/class="mermaid-src"/g) || []).length;
  const bilingual = (html.match(/class="bi-pair"/g) || []).length;
  return { html, toc, words: countWords(visible), diagrams, bilingual, hiddenSections, ...(opts.audit ? { body, hiddenLines } : {}) };
}
