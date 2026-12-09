// 核对报告的“版本与更新历史”隐藏结果：列出每篇隐藏的章节及位置，以及标题含相关词但未隐藏的可疑项，供人工复核
import { renderMarkdown } from './markdown.js';
import { plainText } from './meta.js';

const SUSPECT = /更新|版本|修订|变更|历史|沿革|演变|change\s*log|revision|history/i;

// 可见章节标题所在行（跳过代码块、隐藏区间与首个一级标题即报告标题）
function visibleHeadingLines(lines, hiddenLines) {
  const out = [];
  let fence = false;
  let first = true;
  for (const [n, line] of lines.entries()) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence || !/^#{1,6}\s/.test(line)) continue;
    if (first && /^#\s/.test(line)) { first = false; continue; }
    first = false;
    if (!hiddenLines.some((x) => x && n >= x[0] && n < x[1])) out.push(n);
  }
  return out;
}
// 文首：之前没有可见章节；文末：之后没有可见章节；其余为文中。全文没有其他可见章节时，按之前是否有正文区分文首与文末
function position([a, b], heads, lines) {
  const before = heads.some((n) => n < a);
  const after = heads.some((n) => n >= b);
  if (!before && !after) return lines.slice(0, a).some((l) => l.trim() && !/^#\s/.test(l)) ? '文末' : '文首';
  if (!before) return '文首';
  if (!after) return '文末';
  return '文中';
}

/** @param {{title:string, content:string, history?:object}} doc history 为识别规则（全局词表与单篇设置），缺省用内置规则 */
export function auditHistory(doc) {
  const full = renderMarkdown(doc.content, { title: doc.title });
  const r = renderMarkdown(doc.content, { title: doc.title, hideHistory: true, history: doc.history, audit: true });
  const lines = r.body.split('\n');
  const heads = visibleHeadingLines(lines, r.hiddenLines);
  const hidden = r.hiddenSections.map((title, i) => {
    const [a, b] = r.hiddenLines[i] || [0, 0];
    return { title, from: a + 1, to: b, where: position([a, b], heads, lines), preview: plainText(lines.slice(a, b).join(' ')).slice(0, 80) };
  });
  // 可疑项：可见目录中的标题、前 80 行内的短段落或引用以相关词开头
  const visibleHeads = r.toc.map((t) => t.text).filter((t) => SUSPECT.test(t));
  const hiddenSet = new Set(r.hiddenSections);
  const leading = [];
  for (const [n, line] of lines.slice(0, 80).entries()) {
    const t = plainText(line.replace(/^\s*(?:>\s*)+/, '').replace(/^\|/, '')).trim();
    // 元信息表中的“版本 | v1.4”“更新日期 | …”属于正常表头信息，不列入
    if (/^(?:版本|版本号|文档版本|更新日期|更新时间)\s*\|/.test(t)) continue;
    if (t && !/^#/.test(line.trim()) && /^(?:更新|版本|修订|变更|历史)/.test(t) && !r.hiddenLines.some((x) => x && n >= x[0] && n < x[1])) leading.push(`${n + 1}: ${t.slice(0, 60)}`);
  }
  return { hidden, suspects: [...visibleHeads.filter((t) => !hiddenSet.has(t)), ...leading], words: [full.words, r.words] };
}

/** 单篇文本报告：返回该篇输出行与计数，供逐篇处理时只保留轻量结果。 */
export function auditEntry(item) {
  const a = auditHistory(item);
  const lines = [`■ ${item.title}${item.note ? `（${item.note}）` : ''}  字数 ${a.words[0]} → ${a.words[1]}`];
  if (!a.hidden.length) lines.push('  隐藏：无');
  for (const h of a.hidden) lines.push(`  隐藏：[${h.where} 第 ${h.from}–${h.to} 行] ${h.title}｜${h.preview}`);
  for (const s of a.suspects) lines.push(`  待复核（未隐藏）：${s}`);
  return { lines, hidden: a.hidden.length > 0, suspect: a.suspects.length > 0 };
}

/** 汇总行。 */
export function auditFooter(total, hiddenDocs, suspectDocs) {
  return `共 ${total} 篇；有隐藏章节 ${hiddenDocs} 篇；含待复核项 ${suspectDocs} 篇。待复核项只是标题或文首短行含“更新/版本/修订/变更/历史”等词，多数是正文，需人工确认。`;
}

/** 文本报告：每篇一段，末尾汇总 */
export function formatAudit(items) {
  const out = [];
  let hiddenDocs = 0;
  let suspectDocs = 0;
  for (const it of items) {
    const entry = auditEntry(it);
    if (entry.hidden) hiddenDocs++;
    if (entry.suspect) suspectDocs++;
    out.push(...entry.lines);
  }
  out.push('', auditFooter(items.length, hiddenDocs, suspectDocs));
  return out.join('\n');
}
