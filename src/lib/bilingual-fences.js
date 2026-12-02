// 双语对照围栏（```en / ```zh）的站点单一真源：严格配对识别、篇幅计数与再审议输入预处理。
// 只认 3 个反引号 + 单一语言词 en/zh 的行首围栏；围栏内按普通 Markdown 解析，但对外层结构保持保守。
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';
import { parseFrontMatter } from './front-matter.js';

const defaultMd = new MarkdownIt({ html: true, linkify: true }).use(footnote);

export const MAX_PREPROCESS_CHARS = 4 * 1024 * 1024;
const DEFAULT_FULL_REPARSES = 16;
const DEFAULT_REPARSE_CHARS = 4 * 1024 * 1024;

const RAW_BILINGUAL_OPEN = /^ {0,3}```[ \t]*(en|zh)[ \t]*$/i;
const RAW_BILINGUAL_CLOSE = /^ {0,3}```[ \t]*$/;
const RAW_BLANK_LINE = /^[ \t]*$/;
const SENTINEL = 'SENTINEL_PARAGRAPH';

/** 把合法 Front Matter 与正文分开；非法 YAML/JSON 或不支持的语言按完整原文处理，不抛异常。 */
export function splitFrontMatterRaw(source) {
  const raw = String(source ?? '');
  try {
    const { content } = parseFrontMatter(raw);
    const prefixLen = raw.length - content.length;
    return { prefix: raw.slice(0, prefixLen), body: content };
  } catch {
    return { prefix: '', body: raw };
  }
}

function normalize(text) {
  let s = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!s.endsWith('\n')) s += '\n';
  return s;
}

function fenceLang(token) {
  return String(token?.info || '').trim().toLowerCase();
}

function isStrictBilingualFence(token, lines) {
  if (!token || token.type !== 'fence' || !Array.isArray(token.map) || token.markup !== '```') return false;
  const open = lines[token.map[0]];
  return typeof open === 'string' && RAW_BILINGUAL_OPEN.test(open);
}

function isClosedFence(token, lines) {
  if (!token || token.type !== 'fence' || !Array.isArray(token.map) || typeof token.markup !== 'string') return false;
  const ch = token.markup[0];
  if (token.markup.length < 3 || (ch !== '`' && ch !== '~')) return false;
  if (token.map[1] > lines.length) return false;
  const contentLines = token.content === '' ? 0 : token.content.split('\n').length - 1;
  if ((token.map[1] - token.map[0]) !== contentLines + 2) return false;
  const close = lines[token.map[1] - 1];
  const re = new RegExp('^[ \\t>]*' + (ch === '`' ? '`' : '~') + '{' + token.markup.length + ',}[ \\t]*$');
  return typeof close === 'string' && re.test(close);
}

function isStrictBilingualClosed(token, lines) {
  return isStrictBilingualFence(token, lines) && isClosedFence(token, lines)
    && RAW_BILINGUAL_CLOSE.test(lines[token.map[1] - 1]);
}

function blankBetween(lines, start, end) {
  for (let i = start; i < end; i += 1) {
    if (typeof lines[i] !== 'string' || !RAW_BLANK_LINE.test(lines[i])) return false;
  }
  return true;
}

/** 按 markdown-it 块级 token 找出严格成对的 en/zh 围栏；返回原始 token 以便复用索引。 */
export function findBilingualPairs(body, md = defaultMd) {
  const norm = normalize(body);
  const lines = norm.split('\n');
  const env = {};
  const tokens = md.parse(norm, env);
  const pairs = [];
  for (let i = 0; i + 1 < tokens.length;) {
    const en = tokens[i];
    const zh = tokens[i + 1];
    if (fenceLang(en) === 'en' && fenceLang(zh) === 'zh' && en.level === zh.level
        && isStrictBilingualClosed(en, lines) && isStrictBilingualClosed(zh, lines)
        && blankBetween(lines, en.map[1], zh.map[0])) {
      pairs.push({ enIdx: i, zhIdx: i + 1, en, zh });
      i += 2;
    } else {
      i += 1;
    }
  }
  return { tokens, env, lines, pairs };
}

/** 发布回执口径：严格 3 反引号单语言词 en/zh 统计与配对。 */
export function analyzeFencePairs(text) {
  const { body } = splitFrontMatterRaw(text);
  const { tokens, lines, pairs } = findBilingualPairs(body);
  let enFences = 0;
  let zhFences = 0;
  for (const token of tokens) {
    if (!isStrictBilingualFence(token, lines)) continue;
    const lang = fenceLang(token);
    if (lang === 'en') enFences += 1;
    else if (lang === 'zh') zhFences += 1;
  }
  return {
    en_fences: enFences,
    zh_fences: zhFences,
    pairs: pairs.length,
    unpaired: enFences + zhFences - pairs.length * 2,
    strictly_alternating: pairs.length > 0 && pairs.length * 2 === enFences + zhFences,
  };
}

function envRefsEqual(a, b) {
  const ar = a?.references || {};
  const br = b?.references || {};
  const ak = Object.keys(ar).sort();
  const bk = Object.keys(br).sort();
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i += 1) {
    if (ak[i] !== bk[i]) return false;
    const x = ar[ak[i]];
    const y = br[bk[i]];
    if (!x || !y || x.href !== y.href || (x.title || '') !== (y.title || '')) return false;
  }
  const af = a?.footnotes?.refs || {};
  const bf = b?.footnotes?.refs || {};
  const afk = Object.keys(af).sort();
  const bfk = Object.keys(bf).sort();
  return afk.length === bfk.length && afk.every((key, i) => key === bfk[i]);
}

function collectBindings(tokens) {
  const out = [];
  for (const token of tokens) {
    if (token.type !== 'inline' || !Array.isArray(token.children)) continue;
    for (const child of token.children) {
      if (child.type === 'link_open') out.push(['link', child.attrGet('href') || '', child.attrGet('title') || '']);
      else if (child.type === 'image') out.push(['image', child.attrGet('src') || '', child.attrGet('title') || '', child.content || '']);
      else if (child.type === 'footnote_ref') out.push(['footnote', String(child.meta?.id ?? child.content ?? '')]);
    }
  }
  return out;
}

function bindingsEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function unclosedHtmlBlock(token, lines) {
  if (!token || token.type !== 'html_block' || !Array.isArray(token.map) || token.map[1] < lines.length - 1) return false;
  const content = String(token.content || '');
  if (/^<(?:pre|script|style|textarea)\b/i.test(content)
      && !/<\/(?:pre|script|style|textarea)>/i.test(content)) return true;
  if (content.startsWith('<!--') && !content.includes('-->')) return true;
  if (content.startsWith('<?') && !content.includes('?>')) return true;
  if (content.startsWith('<![CDATA[') && !content.includes(']]>')) return true;
  if (/^<![A-Z]/i.test(content) && !content.includes('>')) return true;
  return false;
}

function analyzeEnBlock(pair, md) {
  const content = String(pair.en.content || '');
  if (!content.trim()) return null;
  if (/\[\^[^\]]+\]/.test(content)) return null; // 脚注引用/定义一律保守保留，避免与围栏外定义互相影响。
  const norm = normalize(content);
  const env = {};
  const tokens = md.parse(norm, env);
  if (Object.keys(env.references || {}).length || Object.keys(env.footnotes?.refs || {}).length) return null;
  const lines = norm.split('\n');
  for (const token of tokens) {
    if (token.type === 'fence' && !isClosedFence(token, lines)) return null;
    if (unclosedHtmlBlock(token, lines)) return null;
  }
  return { bindings: collectBindings(tokens) };
}

function splitPhysicalLines(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    let j = i;
    while (j < text.length && text[j] !== '\n' && text[j] !== '\r') j += 1;
    const line = text.slice(i, j);
    let eol = '';
    if (text[j] === '\r') eol = text[j + 1] === '\n' ? '\r\n' : '\r';
    else if (text[j] === '\n') eol = '\n';
    out.push({ text: line, eol });
    if (!eol) break;
    i = j + eol.length;
  }
  return out;
}

function renderLines(lines) {
  return lines.map((line) => line.text + line.eol).join('');
}

function buildReplacement(pair, bodyLines, padMode) {
  const enStart = pair.en.map[0];
  const zhEnd = pair.zh.map[1];
  if (enStart < 0 || zhEnd > bodyLines.length || enStart >= zhEnd) return null;
  const open = bodyLines[enStart];
  const close = bodyLines[zhEnd - 1];
  if (!open || !close) return null;
  const indent = open.text.slice(0, open.text.indexOf('`'));
  const content = String(pair.en.content || '').replace(/\r\n?/g, '\n');
  const raw = content.endsWith('\n') ? content.slice(0, -1) : content;
  const contentLines = raw.split('\n');
  if (!contentLines.length || !contentLines.some((line) => line.trim())) return null;
  const innerEol = open.eol || '\n';
  const out = [];
  if (padMode === 'auto' && enStart > 0 && !RAW_BLANK_LINE.test(bodyLines[enStart - 1].text)) {
    out.push({ text: '', eol: innerEol });
  }
  contentLines.forEach((line, index) => {
    const last = index === contentLines.length - 1;
    out.push({ text: line.trim() === '' ? '' : indent + line, eol: last ? close.eol : innerEol });
  });
  if (padMode === 'auto' && zhEnd < bodyLines.length && !RAW_BLANK_LINE.test(bodyLines[zhEnd].text)) {
    if (!out.length || !out[out.length - 1].eol) {
      out[out.length - 1] = { ...out[out.length - 1], eol: bodyLines[zhEnd].eol || '\n' };
    }
    out.push({ text: '', eol: bodyLines[zhEnd].eol || '\n' });
  }
  return out;
}

function buildCandidate(bodyLines, entries, padMode) {
  const outLines = [];
  const regions = [];
  let pos = 0;
  for (const entry of entries) {
    const start = entry.pair.en.map[0];
    const end = entry.pair.zh.map[1];
    if (start < pos || end > bodyLines.length) continue;
    for (let i = pos; i < start; i += 1) outLines.push(bodyLines[i]);
    const replacement = buildReplacement(entry.pair, bodyLines, entry.padMode || padMode);
    if (!replacement) continue;
    const regionStart = outLines.length;
    outLines.push(...replacement);
    regions.push({ start: regionStart, end: outLines.length, entry });
    pos = end;
  }
  for (let i = pos; i < bodyLines.length; i += 1) outLines.push(bodyLines[i]);
  return { lines: outLines, text: renderLines(outLines), regions };
}

function tryFullParse(text, md, budget) {
  const parsedText = normalize(text);
  if (budget.parses < 1 || budget.chars < parsedText.length) return { ok: false, budgetExceeded: true };
  budget.parses -= 1;
  budget.chars -= parsedText.length;
  try {
    const env = {};
    const tokens = md.parse(parsedText, env);
    return { ok: true, tokens, env };
  } catch {
    return { ok: false };
  }
}

function verifyCandidate(candidate, original, md, budget, needsSentinel) {
  const parsed = tryFullParse(candidate.text, md, budget);
  if (!parsed.ok) return parsed;
  if (!envRefsEqual(original.env, parsed.env)) return { ok: false };
  const candNorm = normalize(candidate.text);
  const candLines = candNorm.split('\n');
  const slices = candidate.regions.map(() => []);
  let regionIndex = 0;
  for (const token of parsed.tokens) {
    if (!Array.isArray(token.map)) continue;
    while (regionIndex < candidate.regions.length && token.map[0] >= candidate.regions[regionIndex].end) regionIndex += 1;
    if (regionIndex >= candidate.regions.length) break;
    const region = candidate.regions[regionIndex];
    if (token.map[0] >= region.start && token.map[1] <= region.end) slices[regionIndex].push(token);
  }
  for (let index = 0; index < candidate.regions.length; index += 1) {
    const region = candidate.regions[index];
    const slice = slices[index];
    if (!slice.length) return { ok: false };
    const level = region.entry.pair.en.level;
    if (slice[0].level !== level || slice.some((token) => token.level < level)) return { ok: false };
    for (const token of slice) {
      if (token.type === 'fence' && !isClosedFence(token, candLines)) return { ok: false };
      if (unclosedHtmlBlock(token, candLines)) return { ok: false };
    }
    if (!bindingsEqual(collectBindings(slice), region.entry.bindings)) return { ok: false };
  }
  if (needsSentinel) {
    const base = candidate.text.endsWith('\n') ? candidate.text : candidate.text + '\n';
    const sentinel = tryFullParse(base + '\n' + SENTINEL + '\n', md, budget);
    if (!sentinel.ok) return sentinel;
    const inline = [...sentinel.tokens].reverse().find((token) => token.type === 'inline');
    if (!inline || String(inline.content || '').trim() !== SENTINEL) return { ok: false };
  }
  return { ok: true };
}

function verifyEntries(entries, bodyLines, original, md, budget) {
  if (!entries.length) return [];
  const candidate = buildCandidate(bodyLines, entries, 'auto');
  if (!candidate.regions.length || candidate.regions.length !== entries.length) return [];
  const needsSentinel = entries[entries.length - 1].pair.zh.map[1] === bodyLines.length;
  const result = verifyCandidate(candidate, original, md, budget, needsSentinel);
  if (result.ok) return entries;
  if (entries.length === 1 && !result.budgetExceeded) {
    const single = buildCandidate(bodyLines, entries, 'none');
    if (single.regions.length === entries.length
        && verifyCandidate(single, original, md, budget, needsSentinel).ok) {
      entries[0].padMode = 'none';
      return entries;
    }
  }
  if (result.budgetExceeded || entries.length <= 1) return [];
  const mid = Math.ceil(entries.length / 2);
  const left = verifyEntries(entries.slice(0, mid), bodyLines, original, md, budget);
  const right = verifyEntries(entries.slice(mid), bodyLines, original, md, budget);
  if (!left.length) return right;
  if (!right.length) return left;
  const joined = [...left, ...right];
  const joint = buildCandidate(bodyLines, joined, 'auto');
  const jointNeedsSentinel = joined[joined.length - 1].pair.zh.map[1] === bodyLines.length;
  if (joint.regions.length === joined.length && verifyCandidate(joint, original, md, budget, jointNeedsSentinel).ok) return joined;
  return left.length >= right.length ? left : right;
}

function emptyResult(markdown) {
  return { markdown, detected: false, stripped: false, pairs: 0, strippedPairs: 0, preservedPairs: 0 };
}

/**
 * 报告再审议输入预处理：保留英文原文、剥离可安全展开的 zh 译文围栏，完整保留围栏外内容。
 * 任何解析异常或超限均 Fail-Safe 返回原稿。
 */
export function preprocessBilingualForReview(source, options = {}) {
  const rawSource = String(source ?? '');
  const maxChars = Number.isSafeInteger(options.maxPreprocessChars) && options.maxPreprocessChars > 0
    ? options.maxPreprocessChars : MAX_PREPROCESS_CHARS;
  if (rawSource.length > maxChars) return emptyResult(rawSource);
  const md = options.md || defaultMd;
  try {
    const { prefix, body } = splitFrontMatterRaw(rawSource);
    const original = findBilingualPairs(body, md);
    if (!original.pairs.length) return emptyResult(rawSource);
    const bodyLines = splitPhysicalLines(body);
    const candidates = [];
    for (const pair of original.pairs) {
      const analyzed = analyzeEnBlock(pair, md);
      if (analyzed) candidates.push({ pair, bindings: analyzed.bindings });
    }
    if (!candidates.length) {
      return { markdown: rawSource, detected: true, stripped: false, pairs: original.pairs.length,
        strippedPairs: 0, preservedPairs: original.pairs.length };
    }
    const budget = {
      parses: Number.isSafeInteger(options.maxFullReparses) && options.maxFullReparses >= 0
        ? options.maxFullReparses : DEFAULT_FULL_REPARSES,
      chars: Number.isSafeInteger(options.maxTotalReparseChars) && options.maxTotalReparseChars >= 0
        ? options.maxTotalReparseChars : DEFAULT_REPARSE_CHARS,
    };
    const accepted = verifyEntries(candidates, bodyLines, original, md, budget);
    if (!accepted.length) {
      return { markdown: rawSource, detected: true, stripped: false, pairs: original.pairs.length,
        strippedPairs: 0, preservedPairs: original.pairs.length };
    }
    const rebuilt = buildCandidate(bodyLines, accepted, 'auto');
    if (rebuilt.regions.length !== accepted.length) {
      return { markdown: rawSource, detected: true, stripped: false, pairs: original.pairs.length,
        strippedPairs: 0, preservedPairs: original.pairs.length };
    }
    return {
      markdown: prefix + rebuilt.text,
      detected: true,
      stripped: true,
      pairs: original.pairs.length,
      strippedPairs: accepted.length,
      preservedPairs: original.pairs.length - accepted.length,
    };
  } catch {
    return emptyResult(rawSource);
  }
}
