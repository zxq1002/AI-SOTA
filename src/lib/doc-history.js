// 报告正文中的“版本与更新历史”章节识别：前台默认隐藏，原文、下载与后台不受影响。
// 按章节标题判断，位置不限（文首、文末或附录内的子章节均可）；
// 标题须以历史类词语开头，“版本、供应链与审计”“讨论、审议与版本记录”等正文章节不受影响。
// 结构判断（标题层级、伪标题、引用块、表格、指引句）写在代码里；词表可由后台补充（rules.hide / rules.keep），
// 单篇报告可整体关闭（rules.mode = 'keep'）。
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';

// 文档历史专用词：以其开头，且后接结尾、分隔符或“与/和/及”并列时视为历史章节
export const BUILTIN_PREFIX_TERMS = ['更新历史', '更新记录', '更新日志', '版本历史', '版本记录', '版本修订记录', '版本修订历史', '版本演变', '版本演进', '版本沿革',
  '修订历史', '修订记录', '文档历史', 'Changelog', 'Change Log', 'Revision History', 'Version History', 'Document History'];
// 运维领域也常用的词（变更记录、版本说明等）须整题即为该词（可带括注）才视为历史，避免误隐藏正文章节
export const BUILTIN_EXACT_TERMS = ['版本', '版本信息', '版本说明', '版本变更', '历史版本', '变更历史', '变更记录', '变更日志', 'Release Notes', 'History'];
const termRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s*');
const HISTORY_PREFIX = new RegExp(`^(?:${BUILTIN_PREFIX_TERMS.map(termRe).join('|')})(?:$|[\\s（(：:、，,&/·—-]|与|和|及)`, 'i');
const HISTORY_EXACT = new RegExp(`^(?:${BUILTIN_EXACT_TERMS.map(termRe).join('|')})(?:\\s*[（(][^）)]*[）)])?$`, 'i');
// “版本与更新历史”“版本及修订记录”等并列写法
const VERSION_PAIR = /^版本\s*(?:与|和|及|&|\/)\s*(?:更新|修订)/;
// 章节编号：附录 B：、第 3 章、9.、A.3、一、、(1) 等；字母与汉字数字须后接分隔符，避免吃掉英文标题首字母
const NUMBERING = /^(?:附录\s*(?:[A-Za-z]|\d+|[一二三四五六七八九十]+)?|第\s*[一二三四五六七八九十百\d]+\s*[章节部分篇]|[A-Za-z](?:\.\d+)*(?=[\s、.．:：)）·・｜|])|\d+(?:\.\d+)*|[一二三四五六七八九十]+(?=[、.．:：\s])|[(（]\s*[\w一二三四五六七八九十]+\s*[)）])\s*[、.．:：)）\-—·・｜|]*\s*/;

// 规则：内置词表之外的补充词（hide）与例外词（keep），均按“去编号后的标题等于该词，或以该词开头并后接分隔符”匹配
export const DEFAULT_RULES = Object.freeze({ hide: [], keep: [], mode: 'auto' });
const squash = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
const TERM_FOLLOW = /^(?:[（(：:、，,&/·・—\-|｜]|与|和|及)/;
export function normalizeTitle(text) {
  let t = String(text || '').replace(/[*_`#]/g, '').trim();
  const stripped = t.replace(NUMBERING, '').trim();
  // 编号剥离后为空说明标题本身就是“附录”之类，按原文判断
  if (stripped) t = stripped;
  return t.replace(/[：:]\s*$/, '').trim();
}
function matchTerm(title, term) {
  const a = squash(title);
  const b = squash(normalizeTitle(term));
  return !!b && (a === b || (a.startsWith(b) && TERM_FOLLOW.test(a.slice(b.length))));
}
const anyTerm = (title, terms = []) => terms.some((term) => matchTerm(title, term));

function inlineText(token) {
  if (!token) return '';
  const parts = token.children
    ? token.children.filter((c) => ['text', 'code_inline'].includes(c.type)).map((c) => c.content)
    : [token.content];
  return parts.join('').replace(/\s+/g, ' ').trim();
}

export function isHistoryTitle(text, rules = DEFAULT_RULES) {
  const t = normalizeTitle(text);
  if (anyTerm(t, rules.keep)) return false;
  return HISTORY_PREFIX.test(t) || HISTORY_EXACT.test(t) || VERSION_PAIR.test(t) || anyTerm(t, rules.hide);
}

// 段落伪标题：整段加粗（**更新历史**）或以冒号结尾的短行（更新历史：）
function isPseudoHeading(inline, rules) {
  if (!inline || !inline.children) return false;
  const kids = inline.children.filter((c) => !(c.type === 'text' && !c.content.trim()));
  const bold = kids.length >= 3 && kids[0].type === 'strong_open' && kids.at(-1).type === 'strong_close'
    || kids.length >= 4 && kids[0].type === 'strong_open' && kids.at(-2).type === 'strong_close' && /^[：:]$/.test(kids.at(-1).content.trim());
  const text = inlineText(inline);
  const colon = /[：:]$/.test(text) && [...text].length <= 16;
  return (bold || colon) && isHistoryTitle(text, rules);
}

// 行内标签（“更新历史：…”）只认文档历史专用词与后台补充词，变更记录、版本等运维常用词不在此列
function isHistoryLabel(text, rules) {
  const m = String(text || '').match(/^([^：:\n]{1,24})[：:]/);
  if (!m) return false;
  const t = normalizeTitle(m[1]);
  if (anyTerm(t, rules.keep)) return false;
  return HISTORY_PREFIX.test(t + '：') || anyTerm(t, rules.hide);
}
// 以加粗历史标签开头的段落：**更新历史**：v1.1 …
function isBoldLabelParagraph(inline, rules) {
  const kids = (inline?.children || []).filter((c) => !(c.type === 'text' && !c.content));
  if (kids[0]?.type !== 'strong_open') return false;
  const close = kids.findIndex((c) => c.type === 'strong_close');
  if (close < 0) return false;
  const label = kids.slice(1, close).map((c) => c.content).join('');
  const after = kids.slice(close + 1).map((c) => c.content).join('');
  return isHistoryLabel(/^[：:]/.test(label.trim().slice(-1)) ? label : label + after.trimStart().slice(0, 1), rules);
}

// 段落伪标题（如单独一行的 **更新历史**），其后紧跟的表格、列表或引用一并视为历史
const PSEUDO_FOLLOW = new Set(['table_open', 'bullet_list_open', 'ordered_list_open', 'blockquote_open']);

function blockEnd(tokens, i) {
  // 从 i 处的块级开标签找到同层闭合位置（不含），单标签块返回 i + 1
  const open = tokens[i];
  if (open.nesting !== 1) return i + 1;
  let depth = 0;
  for (let j = i; j < tokens.length; j++) {
    depth += tokens[j].nesting;
    if (depth === 0) return j + 1;
  }
  return tokens.length;
}

/**
 * 在 markdown-it 词元序列中找出历史章节的区间 [start, end)。
 * 区间为顶层块或表格中的整行，删除后结构仍平衡；脚注定义由插件移到末尾，不受影响。
 * 删除后正文不剩任何内容时，先收窄为只隐藏标题直属内容（应对文首历史与正文标题层级混用），
 * 仍不剩内容（整篇就是更新历史）则返回空数组、保留全文。
 * @param {object} [rules] { hide, keep, mode }：mode 为 'keep' 时整篇不隐藏
 */
export function findHistoryRanges(tokens, rules = DEFAULT_RULES) {
  const r = { ...DEFAULT_RULES, ...(rules || {}) };
  if (r.mode === 'keep') return [];
  return scan(tokens, false, r) || scan(tokens, true, r) || [];
}

function scan(tokens, narrow, rules) {
  const isTail = (t) => t.type === 'footnote_block_open';
  const heads = tokens.filter((t) => t.type === 'heading_open' && t.level === 0);
  const h1Count = heads.filter((t) => t.tag === 'h1').length;
  const ranges = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (isTail(t)) break;
    if (t.level !== 0) { i++; continue; }
    if (t.type === 'heading_open' && isHistoryTitle(inlineText(tokens[i + 1]), rules)) {
      let level = Number(t.tag[1]);
      // 唯一的 h1 不是章节层级（正文从 h2 起），按 h2 计算章节边界
      if (level === 1 && h1Count < 2) level = 2;
      let j = i + 3;
      while (j < tokens.length && !isTail(tokens[j]) && !(tokens[j].type === 'heading_open' && tokens[j].level === 0 && (narrow || Number(tokens[j].tag[1]) <= level))) j++;
      ranges.push({ start: i, end: j, title: inlineText(tokens[i + 1]), id: t.attrGet ? t.attrGet('id') : null });
      i = j;
      continue;
    }
    if (t.type === 'paragraph_open' && isPseudoHeading(tokens[i + 1], rules)) {
      const next = i + 3;
      if (tokens[next] && tokens[next].level === 0 && PSEUDO_FOLLOW.has(tokens[next].type)) {
        const end = blockEnd(tokens, next);
        ranges.push({ start: i, end, title: inlineText(tokens[i + 1]), id: null });
        i = end;
        continue;
      }
    }
    // 引用块形式的文首历史：> 更新历史：v1.1 …
    if (t.type === 'blockquote_open' && tokens[i + 1]?.type === 'paragraph_open'
      && (isHistoryLabel(inlineText(tokens[i + 2]), rules) || isBoldLabelParagraph(tokens[i + 2], rules))) {
      const end = blockEnd(tokens, i);
      ranges.push({ start: i, end, title: label(tokens[i + 2]), id: null });
      i = end;
      continue;
    }
    // 自成一段的加粗历史标签：**更新历史**：v1.1 …
    if (t.type === 'paragraph_open' && isBoldLabelParagraph(tokens[i + 1], rules)) {
      ranges.push({ start: i, end: i + 3, title: label(tokens[i + 1]), id: null });
      i += 3;
      continue;
    }
    // 文首无标题的版本历史表：位于第一个章节标题之前，表头首列为“版本”且含“日期”列，各行首格均为版本号
    if (t.type === 'table_open' && beforeFirstSection(tokens, i) && isVersionHistoryTable(tokens, i) && !anyTerm(FRONT_TABLE, rules.keep)) {
      const end = blockEnd(tokens, i);
      ranges.push({ start: i, end, title: FRONT_TABLE, id: null });
      i = end;
      continue;
    }
    // 两列元信息表中的历史行：| 更新历史 | v1.1 …；v1.2 … |，表格其他行保留；索引表、链接单元格不处理
    if (t.type === 'table_open') {
      const end = blockEnd(tokens, i);
      const theadEnd = tokens.findIndex((x, k) => k > i && x.type === 'thead_close');
      const columns = tokens.slice(i, theadEnd < 0 ? i : theadEnd).filter((x) => x.type === 'th_open').length;
      const rows = [];
      let body = 0;
      for (let k = i; k < end; k++) {
        if (tokens[k].type !== 'tr_open' || tokens[k - 1]?.type === 'thead_open') continue;
        body++;
        const cell = tokens[k + 2];
        if (columns === 2 && tokens[k + 1]?.type === 'td_open' && cell?.type === 'inline'
          && !cell.children?.some((c) => c.type === 'link_open') && isHistoryLabel(inlineText(cell).replace(/[*_]/g, '') + '：', rules)) {
          rows.push({ start: k, end: blockEnd(tokens, k), title: inlineText(cell), id: null });
        }
      }
      if (rows.length && rows.length < body) ranges.push(...rows);
      i = end;
      continue;
    }
    i++;
  }
  if (!ranges.length) return [];
  pointerRanges(tokens, ranges);
  // 删除后至少要留下一个非标题的内容块，否则保留全文
  const hidden = new Set();
  for (const r of ranges) for (let k = r.start; k < r.end; k++) hidden.add(k);
  const rest = tokens.some((tok, k) => !hidden.has(k) && tok.level === 0 && tok.block && !isTail(tok)
    && !['heading_open', 'heading_close', 'hr'].includes(tok.type) && tok.nesting !== -1
    && !(tokens[k - 1] && tokens[k - 1].type === 'heading_open'));
  return rest ? ranges : null;
}

// 指引句“见附录 X”之前的部分：只允许历史导航描述词，且至少含一个版本历史类词组
const POINTER_WORDS = /^(?:(?:本文档|本文|本报告|文档|全文|本次|各版本|历次|外部|内部)|(?:版本|修订|更新|变更)(?:演进|演变|历史|记录|沿革|说明|过程|明细)?|(?:审查|评审|审议|复审)(?:意见|记录|过程)?|(?:逐条)?处置(?:结论|记录|情况)?|讨论过程|的|与|和|及|以及|、)+$/;
const POINTER_CORE = /(?:版本|修订|更新|变更)(?:演进|演变|历史|记录|沿革|说明|过程|明细)|版本修订/;
function isPointerLead(lead) {
  const t = lead.replace(/[，,：:（(]+$/, '').replace(/(?:请|详|参)$/, '').replace(/[，,：:]+$/, '');
  return !!t && POINTER_WORDS.test(t) && POINTER_CORE.test(t);
}

// 只用于说明“版本历史见附录 X”的短段落或引用：附录 X 已隐藏时一并隐藏，避免读者找不到被指向的内容
function pointerRanges(tokens, ranges) {
  const hiddenLabels = ranges.map((r) => (String(r.title).replace(/\s+/g, '').match(/^(附录[A-Za-z0-9一二三四五六七八九十]+|第[一二三四五六七八九十百\d]+[章节]|[\d一二三四五六七八九十]+(?=[、.．]))/) || [])[1]).filter(Boolean);
  if (!hiddenLabels.length) return;
  const extra = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.level !== 0 || ranges.some((r) => i >= r.start && i < r.end)) continue;
    const quote = t.type === 'blockquote_open';
    if (!(quote || t.type === 'paragraph_open')) continue;
    const end = quote ? blockEnd(tokens, i) : i + 3;
    const inlines = tokens.slice(i, end).filter((x) => x.type === 'inline');
    if (inlines.length !== 1) continue;
    const text = inlineText(inlines[0]).replace(/[*_]/g, '').replace(/\s+/g, '');
    if ([...text].length > 80 || !/(版本|修订|更新|变更)/.test(text)) continue;
    // 整段须是纯历史导航：以“见附录 X”结尾，前面只由版本历史、审查处置等描述词组成；
    // 夹带实施要求等实质内容（如“升级前必须停机备份数据库，本次版本修订记录见附录 A。”）时保留整段
    const m = text.match(/见(附录[A-Za-z0-9一二三四五六七八九十]+|第[一二三四五六七八九十百\d]+[章节])[。.]?$/);
    if (!m || !isPointerLead(text.slice(0, m.index))) continue;
    if (m && hiddenLabels.includes(m[1])) extra.push({ start: i, end, title: '指向已隐藏章节的说明', id: null, pointer: true });
  }
  ranges.push(...extra);
  ranges.sort((a, b) => a.start - b.start);
}

/**
 * 去掉历史章节后清理脚注：删除已无引用的脚注定义，删除已删除引用对应的回链，并按剩余顺序重新编号。
 * 正文与历史共用的脚注保留，只去掉历史一侧的回链。直接修改 tokens，返回被删脚注定义的源码行号范围。
 */
export function pruneFootnotes(tokens) {
  const start = tokens.findIndex((t) => t.type === 'footnote_block_open');
  if (start < 0) return [];
  const end = tokens.findIndex((t, k) => k > start && t.type === 'footnote_block_close');
  const items = [];
  for (let k = start + 1; k < end; k++) {
    if (tokens[k].type !== 'footnote_open') continue;
    let j = k;
    while (tokens[j].type !== 'footnote_close') j++;
    items.push({ id: tokens[k].meta.id, start: k, end: j + 1 });
    k = j;
  }
  const refsIn = (from, to) => tokens.slice(from, to).flatMap((t) => (t.children || []).filter((c) => c.type === 'footnote_ref'));
  const refs = refsIn(0, start);
  const live = new Set(refs.map((r) => r.meta.id));
  // 保留的脚注内部还可能引用其他脚注
  for (let changed = true; changed;) {
    changed = false;
    for (const it of items) {
      if (!live.has(it.id)) continue;
      for (const r of refsIn(it.start, it.end)) if (!live.has(r.meta.id)) { live.add(r.meta.id); changed = true; }
    }
  }
  const kept = items.filter((it) => live.has(it.id));
  const allRefs = [...refs, ...kept.flatMap((it) => refsIn(it.start, it.end))];
  if (kept.length === items.length && allRefs.length === tokens.slice(start, end).filter((t) => t.type === 'footnote_anchor').length) return [];
  // 编号：脚注按保留顺序，回链按各脚注剩余引用的顺序
  const newId = new Map(kept.map((it, i) => [it.id, i]));
  const subIds = new Map();
  for (const r of allRefs) {
    const list = subIds.get(r.meta.id) || [];
    list.push(r.meta.subId || 0);
    subIds.set(r.meta.id, list);
  }
  const subMap = (id, sub) => [...(subIds.get(id) || [])].sort((a, b) => a - b).indexOf(sub || 0);
  const removedLines = items.filter((it) => !live.has(it.id)).map((it) => rangeLines(tokens, it)).filter(Boolean);
  const out = [];
  for (const it of kept) {
    for (let k = it.start; k < it.end; k++) {
      const t = tokens[k];
      if (t.type === 'footnote_anchor') {
        const n = subMap(t.meta.id, t.meta.subId);
        if (n < 0) continue;
        t.meta = { ...t.meta, id: newId.get(t.meta.id), subId: n };
      } else if (t.type === 'footnote_open') t.meta = { ...t.meta, id: newId.get(t.meta.id) };
      out.push(t);
    }
  }
  for (const r of allRefs) r.meta = { ...r.meta, id: newId.get(r.meta.id), subId: subMap(r.meta.id, r.meta.subId) };
  tokens.splice(start, end + 1 - start, ...(out.length ? [tokens[start], ...out, tokens[end]] : []));
  return removedLines;
}

// 区间对应的源码行号范围 [lineStart, lineEnd)，用于字数统计与元数据提取
export function rangeLines(tokens, range) {
  let start = Infinity;
  let end = -1;
  for (let k = range.start; k < range.end; k++) {
    const m = tokens[k].map;
    if (m) { start = Math.min(start, m[0]); end = Math.max(end, m[1]); }
  }
  return start === Infinity ? null : [start, end];
}

export function removeLines(source, lineRanges) {
  if (!lineRanges.length) return source;
  const lines = String(source).split('\n');
  return lines.filter((_, n) => !lineRanges.some(([a, b]) => n >= a && n < b)).join('\n');
}

// 无标题的文首历史表在提示与例外词中使用的名称
export const FRONT_TABLE = '文首版本历史表';
const VERSION_HEAD = /^(?:版本|版本号|文档版本|version)$/i;
const DATE_HEAD = /^(?:日期|时间|更新日期|发布日期|修订日期|date)$/i;
const VERSION_CELL = /^v?\d+(?:\.\d+)*(?:\s*[\w.（()）-]*)?$/i;
function isVersionHistoryTable(tokens, i) {
  const end = blockEnd(tokens, i);
  const heads = [];
  const firsts = [];
  for (let k = i; k < end; k++) {
    if (tokens[k].type === 'th_open') heads.push(inlineText(tokens[k + 1]).replace(/[*_]/g, '').trim());
    if (tokens[k].type === 'tr_open' && tokens[k + 1]?.type === 'td_open') firsts.push(inlineText(tokens[k + 2]).replace(/[*_`]/g, '').trim());
  }
  return heads.length >= 2 && VERSION_HEAD.test(heads[0]) && heads.some((h) => DATE_HEAD.test(h))
    && firsts.length >= 1 && firsts.every((c) => VERSION_CELL.test(c));
}
// 第一个章节标题之前：之前至多有一个一级标题（报告标题，渲染时可能已去掉）
function beforeFirstSection(tokens, i) {
  const heads = tokens.slice(0, i).filter((x) => x.type === 'heading_open' && x.level === 0);
  return heads.length === 0 || (heads.length === 1 && heads[0].tag === 'h1' && tokens.slice(i).some((x) => x.type === 'heading_open' && x.level === 0 && x.tag === 'h1') === false);
}

function label(inline) {
  return inlineText(inline).split(/[：:]/)[0].trim();
}

// front matter 中 history: keep（或 false / 保留）表示作者要求整篇保留更新历史
export function frontMatterKeepsHistory(data) {
  const v = data?.history;
  return v === false || (typeof v === 'string' && ['keep', 'false', 'show', '保留'].includes(v.trim().toLowerCase()));
}

/**
 * 去掉与报告标题重复的首个 h1（渲染与元数据提取共用，保证历史章节的层级判断一致）。
 * norm 为标题归一化函数，由调用方传入，避免与 meta.js 循环依赖。
 */
export function dropTitleHeading(tokens, title, norm) {
  if (!title) return false;
  const first = tokens.findIndex((t) => t.block && (t.nesting === 1 || ['fence', 'hr', 'html_block', 'code_block'].includes(t.type)));
  if (first < 0 || tokens[first].type !== 'heading_open' || tokens[first].tag !== 'h1') return false;
  const inline = tokens[first + 1];
  if (!inline || !norm(inline.content).startsWith(norm(title))) return false;
  tokens.splice(first, 3);
  return true;
}

/**
 * 在词元序列上执行隐藏：去掉历史区间与只被其引用的脚注。渲染与元数据提取共用，保证两者看到同一份可见正文。
 * @returns {{ titles: string[], hiddenLines: Array<[number,number]|null>, removedLines: Array<[number,number]> }}
 */
export function applyHistory(tokens, rules = DEFAULT_RULES) {
  const ranges = findHistoryRanges(tokens, rules);
  const hiddenLines = ranges.map((r) => rangeLines(tokens, r));
  for (const r of [...ranges].reverse()) tokens.splice(r.start, r.end - r.start);
  const footnoteLines = ranges.length ? pruneFootnotes(tokens) : [];
  return { titles: ranges.map((r) => r.title), hiddenLines, removedLines: [...hiddenLines.filter(Boolean), ...footnoteLines] };
}

let parser = null;
/**
 * 去掉历史章节及其专属脚注后的 Markdown 正文（不含 front matter），供元数据提取使用。
 * 与渲染相同，先去掉与报告标题重复的首个 h1 再判断（只影响识别，返回的正文保留标题行）。
 */
export function withoutHistory(body, rules = DEFAULT_RULES, { title = '', norm = null } = {}) {
  parser ||= new MarkdownIt({ html: true }).use(footnote);
  const tokens = parser.parse(String(body || ''), {});
  if (title && norm) dropTitleHeading(tokens, title, norm);
  return removeLines(body, applyHistory(tokens, rules).removedLines);
}

/**
 * 整理后台录入的词表：每行一个，去空白与重复；单项 2–40 个字符，最多 100 项。
 * @returns {{ terms: string[], errors: string[] }}
 */
export function parseTerms(input) {
  const list = Array.isArray(input) ? input : String(input || '').split(/\r?\n/);
  const terms = [];
  const errors = [];
  const seen = new Set();
  for (const raw of list) {
    const term = String(raw).replace(/\s+/g, ' ').trim();
    if (!term) continue;
    const len = [...term].length;
    if (len < 2 || len > 40) { errors.push(`“${term.slice(0, 40)}”长度须为 2–40 个字符`); continue; }
    if (!normalizeTitle(term)) { errors.push(`“${term}”去掉编号后为空`); continue; }
    const key = squash(normalizeTitle(term));
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
  }
  if (terms.length > 100) errors.push('最多 100 项');
  return { terms: terms.slice(0, 100), errors };
}
