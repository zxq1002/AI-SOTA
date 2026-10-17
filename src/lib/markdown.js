// Markdown → 安全 HTML：服务端渲染 + 白名单过滤；Mermaid 交由浏览器按主题渲染
import MarkdownIt from 'markdown-it';
import anchor from 'markdown-it-anchor';
import footnote from 'markdown-it-footnote';
import hljs from 'highlight.js';
import sanitizeHtml from 'sanitize-html';
import { parseFrontMatter } from './front-matter.js';
import { esc } from './html.js';
import { plainText, countWords } from './meta.js';
import { findHistoryRanges, rangeLines, removeLines, frontMatterKeepsHistory, pruneFootnotes } from './doc-history.js';

// 渲染逻辑变更时递增，服务启动时会自动重渲染旧版本
export const RENDER_REV = 8;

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

function createMd() {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: false,
    breaks: false,
  });
  md.use(footnote);
  md.use(anchor, {
    level: [1, 2, 3, 4],
    slugify: headingSlug,
    permalink: anchor.permalink.linkInsideHeader({
      symbol: '#',
      placement: 'after',
      class: 'h-anchor',
      ariaHidden: true,
    }),
  });

  // 代码块：mermaid 交给前端；其他语言服务端高亮
  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    const info = (token.info || '').trim().split(/\s+/)[0].toLowerCase();
    const code = token.content;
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
    div: ['table-wrap'],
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

function normTitle(s) {
  return plainText(s).replace(/[\s（）()]/g, '').toLowerCase();
}

/**
 * 渲染 Markdown
 * @param {string} source 脱敏后的 Markdown
 * @param {object} opts { title, removeImages, hideHistory, history } 简报模式移除所有图像，报告默认行为保持；
 *   hideHistory 去掉“版本与更新历史”章节（前台阅读用），目录与字数随之排除；
 *   history 为识别规则 { hide, keep, mode }（后台补充词、例外词与单篇设置），front matter 的 history: keep 同样整篇保留
 * @returns {{ html: string, toc: Array<{level:number,id:string,text:string}>, words: number, diagrams: number, hiddenSections: string[] }}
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

  // 去掉与报告标题重复的首个 h1
  const firstBlock = tokens.findIndex((t) => t.block && (t.nesting === 1 || ['fence', 'hr', 'html_block', 'code_block'].includes(t.type)));
  if (opts.title && firstBlock >= 0 && tokens[firstBlock].type === 'heading_open' && tokens[firstBlock].tag === 'h1') {
    const inline = tokens[firstBlock + 1];
    if (inline && normTitle(inline.content).startsWith(normTitle(opts.title))) {
      tokens.splice(firstBlock, 3);
    }
  }

  // 前台阅读：去掉版本与更新历史章节，位置不限；整篇都是历史时保留全文
  let visible = body;
  const hiddenSections = [];
  let hiddenLines = [];
  if (opts.hideHistory) {
    const rules = { ...(opts.history || {}) };
    if (frontMatterKeepsHistory(front)) rules.mode = 'keep';
    const ranges = findHistoryRanges(tokens, rules);
    hiddenLines = ranges.map((r) => rangeLines(tokens, r));
    visible = removeLines(body, hiddenLines.filter(Boolean));
    for (const r of ranges.reverse()) {
      hiddenSections.unshift(plainText(r.title));
      tokens.splice(r.start, r.end - r.start);
    }
    // 只被隐藏章节引用的脚注一并去掉，字数同步扣除
    if (ranges.length) {
      const footnoteLines = pruneFootnotes(tokens);
      if (footnoteLines.length) visible = removeLines(body, [...hiddenLines.filter(Boolean), ...footnoteLines]);
    }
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
  return { html, toc, words: countWords(visible), diagrams, hiddenSections, ...(opts.audit ? { body, hiddenLines } : {}) };
}
