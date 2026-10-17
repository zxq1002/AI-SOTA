// 报告正文中的“版本与更新历史”章节识别：前台默认隐藏，原文、下载与后台不受影响。
// 只按章节标题判断，位置不限（文首、文末或附录内的子章节均可）；
// 标题须以历史类词语开头，“版本、供应链与审计”“讨论、审议与版本记录”等正文章节不受影响。
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';

// 文档历史专用词：以其开头，且后接结尾、分隔符或“与/和/及”并列时视为历史章节
const HISTORY_PREFIX = /^(?:更新历史|更新记录|更新日志|版本历史|版本记录|版本修订记录|版本修订历史|版本演变|版本演进|版本沿革|修订历史|修订记录|文档历史|change\s*log|revision\s+history|version\s+history|document\s+history)(?:$|[\s（(：:、，,&/·—-]|与|和|及)/i;
// 运维领域也常用的词（变更记录、版本说明等）须整题即为该词（可带括注）才视为历史，避免误隐藏正文章节
const HISTORY_EXACT = /^(?:版本|版本信息|版本说明|版本变更|历史版本|变更历史|变更记录|变更日志|release\s+notes|history)(?:\s*[（(][^）)]*[）)])?$/i;
// “版本与更新历史”“版本及修订记录”等并列写法
const VERSION_PAIR = /^版本\s*(?:与|和|及|&|\/)\s*(?:更新|修订)/;
// 章节编号：附录 B：、第 3 章、9.、A.3、一、、(1) 等；字母与汉字数字须后接分隔符，避免吃掉英文标题首字母
const NUMBERING = /^(?:附录\s*(?:[A-Za-z]|\d+|[一二三四五六七八九十]+)?|第\s*[一二三四五六七八九十百\d]+\s*[章节部分篇]|[A-Za-z](?:\.\d+)*(?=[\s、.．:：)）·・｜|])|\d+(?:\.\d+)*|[一二三四五六七八九十]+(?=[、.．:：\s])|[(（]\s*[\w一二三四五六七八九十]+\s*[)）])\s*[、.．:：)）\-—·・｜|]*\s*/;

function inlineText(token) {
  if (!token) return '';
  const parts = token.children
    ? token.children.filter((c) => ['text', 'code_inline'].includes(c.type)).map((c) => c.content)
    : [token.content];
  return parts.join('').replace(/\s+/g, ' ').trim();
}

export function isHistoryTitle(text) {
  let t = String(text || '').replace(/[*_`#]/g, '').trim();
  const stripped = t.replace(NUMBERING, '').trim();
  // 编号剥离后为空说明标题本身就是“附录”之类，按原文判断
  if (stripped) t = stripped;
  t = t.replace(/[：:]\s*$/, '').trim();
  return HISTORY_PREFIX.test(t) || HISTORY_EXACT.test(t) || VERSION_PAIR.test(t);
}

// 段落伪标题：整段加粗（**更新历史**）或以冒号结尾的短行（更新历史：）
function isPseudoHeading(inline) {
  if (!inline || !inline.children) return false;
  const kids = inline.children.filter((c) => !(c.type === 'text' && !c.content.trim()));
  const bold = kids.length >= 3 && kids[0].type === 'strong_open' && kids.at(-1).type === 'strong_close'
    || kids.length >= 4 && kids[0].type === 'strong_open' && kids.at(-2).type === 'strong_close' && /^[：:]$/.test(kids.at(-1).content.trim());
  const text = inlineText(inline);
  const colon = /[：:]$/.test(text) && [...text].length <= 16;
  return (bold || colon) && isHistoryTitle(text);
}

// 行内标签（“更新历史：…”）只认文档历史专用词，变更记录、版本等运维常用词不在此列
function isHistoryLabel(text) {
  const m = String(text || '').match(/^([^：:\n]{1,24})[：:]/);
  return !!m && HISTORY_PREFIX.test(m[1].replace(/[*_`]/g, '').trim().replace(NUMBERING, '').trim() + '：');
}
// 以加粗历史标签开头的段落：**更新历史**：v1.1 …
function isBoldLabelParagraph(inline) {
  const kids = (inline?.children || []).filter((c) => !(c.type === 'text' && !c.content));
  if (kids[0]?.type !== 'strong_open') return false;
  const close = kids.findIndex((c) => c.type === 'strong_close');
  if (close < 0) return false;
  const label = kids.slice(1, close).map((c) => c.content).join('');
  const after = kids.slice(close + 1).map((c) => c.content).join('');
  return isHistoryLabel(/^[：:]/.test(label.trim().slice(-1)) ? label : label + after.trimStart().slice(0, 1));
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
 */
export function findHistoryRanges(tokens) {
  return scan(tokens, false) || scan(tokens, true) || [];
}

function scan(tokens, narrow) {
  const isTail = (t) => t.type === 'footnote_block_open';
  const heads = tokens.filter((t) => t.type === 'heading_open' && t.level === 0);
  const h1Count = heads.filter((t) => t.tag === 'h1').length;
  const ranges = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (isTail(t)) break;
    if (t.level !== 0) { i++; continue; }
    if (t.type === 'heading_open' && isHistoryTitle(inlineText(tokens[i + 1]))) {
      let level = Number(t.tag[1]);
      // 唯一的 h1 不是章节层级（正文从 h2 起），按 h2 计算章节边界
      if (level === 1 && h1Count < 2) level = 2;
      let j = i + 3;
      while (j < tokens.length && !isTail(tokens[j]) && !(tokens[j].type === 'heading_open' && tokens[j].level === 0 && (narrow || Number(tokens[j].tag[1]) <= level))) j++;
      ranges.push({ start: i, end: j, title: inlineText(tokens[i + 1]), id: t.attrGet ? t.attrGet('id') : null });
      i = j;
      continue;
    }
    if (t.type === 'paragraph_open' && isPseudoHeading(tokens[i + 1])) {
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
      && (isHistoryLabel(inlineText(tokens[i + 2])) || isBoldLabelParagraph(tokens[i + 2]))) {
      const end = blockEnd(tokens, i);
      ranges.push({ start: i, end, title: label(tokens[i + 2]), id: null });
      i = end;
      continue;
    }
    // 自成一段的加粗历史标签：**更新历史**：v1.1 …
    if (t.type === 'paragraph_open' && isBoldLabelParagraph(tokens[i + 1])) {
      ranges.push({ start: i, end: i + 3, title: label(tokens[i + 1]), id: null });
      i += 3;
      continue;
    }
    // 文首无标题的版本历史表：位于第一个章节标题之前，表头首列为“版本”且含“日期”列，各行首格均为版本号
    if (t.type === 'table_open' && beforeFirstSection(tokens, i) && isVersionHistoryTable(tokens, i)) {
      const end = blockEnd(tokens, i);
      ranges.push({ start: i, end, title: '文首版本历史表', id: null });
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
          && !cell.children?.some((c) => c.type === 'link_open') && isHistoryLabel(inlineText(cell).replace(/[*_]/g, '') + '：')) {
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
    const m = text.match(/见(附录[A-Za-z0-9一二三四五六七八九十]+|第[一二三四五六七八九十百\d]+[章节])/);
    if (m && hiddenLabels.includes(m[1])) extra.push({ start: i, end, title: '指向已隐藏章节的说明', id: null, pointer: true });
  }
  ranges.push(...extra);
  ranges.sort((a, b) => a.start - b.start);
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

let parser = null;
/** 去掉历史章节后的 Markdown 正文（不含 front matter），供元数据提取使用 */
export function withoutHistory(body) {
  parser ||= new MarkdownIt({ html: true }).use(footnote);
  const tokens = parser.parse(String(body || ''), {});
  const lines = findHistoryRanges(tokens).map((r) => rangeLines(tokens, r)).filter(Boolean);
  return removeLines(body, lines);
}
