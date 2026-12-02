// 议题报告的正文字数口径；与阅读页的历史统计分开，避免改变已有报告展示。
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';
import sanitizeHtml from 'sanitize-html';
import { findBilingualPairs, splitFrontMatterRaw } from './bilingual-fences.js';
import { isHistoryTitle, normalizeTitle } from './doc-history.js';

export const REPORT_BODY_DEFAULT = 5000;
export const REPORT_BODY_MIN = 1000;
export const REPORT_BODY_USER_MAX = 10000;
export const REPORT_BODY_ADMIN_MAX = 20000;

const parser = new MarkdownIt({ html: true, linkify: true }).use(footnote);
const APPENDIX = /^(?:附录|附錄|appendix|appendices)(?:$|\s|[A-Za-z0-9一二三四五六七八九十甲乙丙丁：:、.．（(])/i;
const NON_BODY = /^(?:目录|目錄|contents|table of contents|参考文献|参考资料|参考来源|引用来源|references|bibliography)(?:\s*[（(][^）)]*[）)])?$/i;
const METADATA = /^(?:版本(?:号)?|文档版本|更新日期|发布日期|日期|version|updated(?: at)?|date)(?:\s*[：:]\s*|\s+)\S.*$/i;
const inlineText = (t) => (t.children || []).filter((c) => ['text', 'code_inline'].includes(c.type)).map((c) => c.content).join('');

/** 中文逐字、英文/数字按词；只统计正文的可读文本，不计链接地址、代码和附录。 */
export function countReportBodyWords(source) {
  const { body } = splitFrontMatterRaw(source);
  const { tokens, pairs } = findBilingualPairs(body, parser);
  const pairedEnIdx = new Set(pairs.map((pair) => pair.enIdx));
  const pairedZhIdx = new Set(pairs.map((pair) => pair.zhIdx));
  const parts = [];
  const collect = (list, allowBilingualPairs, startAtStart, startTitleSeen) => {
    let excludedLevel = null;
    let titleSeen = startTitleSeen;
    let atStart = startAtStart;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (t.type === 'footnote_block_open') break; // 脚注属于参考材料。
      if (t.type === 'heading_open' && t.level === 0) {
        const level = Number(t.tag.slice(1));
        const title = inlineText(list[i + 1]);
        if (excludedLevel !== null && level <= excludedLevel) excludedLevel = null;
        if (excludedLevel !== null) continue;
        if (APPENDIX.test(title.trim()) || APPENDIX.test(normalizeTitle(title)) || NON_BODY.test(normalizeTitle(title)) || isHistoryTitle(title)) {
          excludedLevel = level;
          continue;
        }
        // 第一个一级标题是报告总标题，其余章节标题属于正文。
        if (!titleSeen && t.tag === 'h1' && atStart) { i += 2; titleSeen = true; continue; }
        titleSeen = true;
        atStart = false;
      }
      if (excludedLevel !== null) continue;
      if (t.type === 'inline') {
        const text = inlineText(t);
        const lines = text.split('\n').filter((s) => s.trim());
        if (atStart && lines.length && lines.every((s) => METADATA.test(s.trim()))) continue;
        if (text.trim()) atStart = false;
        parts.push(text);
      } else if (t.type === 'html_block') {
        const text = sanitizeHtml(t.content, { allowedTags: [], allowedAttributes: {} });
        if (text.trim()) atStart = false;
        parts.push(text);
      } else if (t.type === 'fence') {
        if (allowBilingualPairs && pairedEnIdx.has(i)) continue;
        if (allowBilingualPairs && pairedZhIdx.has(i)) {
          const content = t.content.endsWith('\n') ? t.content : `${t.content}\n`;
          const before = parts.length;
          collect(parser.parse(content, {}), false, false, false);
          if (parts.length > before) atStart = false;
        }
      }
    }
    return { atStart, titleSeen };
  };
  collect(tokens, true, true, false);
  const text = parts.join('\n').replace(/(?:https?:\/\/|www\.)[^\s<>]+/gi, ' ');
  const han = (text.match(/\p{Script=Han}/gu) || []).length;
  const words = (text.replace(/\p{Script=Han}/gu, ' ').match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g) || []).length;
  return han + words;
}

export function validReportBodyMaxWords(value, max = REPORT_BODY_ADMIN_MAX) {
  if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value).trim())) return false;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= REPORT_BODY_MIN && n <= max;
}
