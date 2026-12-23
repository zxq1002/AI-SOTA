// 报告内联图片（data URI）解析、校验与剥离。
//
// 安全边界：
// - 仅接受 data:<mime>;base64,<payload>，MIME 限 png/jpeg/webp/gif；
// - 解码文件头魔数必须与声明 MIME 一致，拒绝 MIME 伪造；
// - 单张按解码后字节数、文档按完整 Markdown（含 front matter）UTF-8 字节数、
//   按实际出现次数累计的展开图片 URI 总体积三重约束；
// - 图片识别统一来自 Markdown 解析结果：image token 与 html_block/html_inline token，
//   原始 HTML 再用与渲染消毒器相同的 HTML 属性规则解析，代码围栏/行内代码保持原样；
// - 所有位置都从解析器 token 的源码行映射得到，不对整篇正文做兜底子串扫描；
// - 检查实例允许 data: 候选进入 token，便于把非法或超限图片也识别出来。
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';
import { parseFrontMatterSafe } from './front-matter.js';

export const ALLOWED_IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const INLINE_IMAGE_DEFAULTS = Object.freeze({ maxImageKB: 1024, maxDocKB: 5120, enabled: true });
export const INLINE_IMAGE_LIMITS = Object.freeze({ imageMinKB: 64, imageMaxKB: 10240, docMinKB: 256, docMaxKB: 15360 });

function createInspector() {
  const md = new MarkdownIt({ html: true, linkify: false, typographer: false, breaks: false });
  md.use(footnote);
  // 保留 reference_definition token（带 map），用于定位引用定义所在行；
  // 渲染实例不受影响，仍使用默认的 strip_references。
  try { md.core.ruler.disable('strip_references'); } catch { /* 旧版 markdown-it 无此规则 */ }
  // 默认 validateLink 会拒绝非白名单 data:，这里放宽为“全部 data: 都进入 token”，
  // 使检查器能发现非法/超限候选；是否允许渲染由后续校验决定。
  const original = md.validateLink.bind(md);
  md.validateLink = (url) => (/^data:/i.test(String(url || '')) ? true : original(url));
  return md;
}

export function decodeHtmlEntities(value) {
  return String(value ?? '').replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);?/gi, (all, body) => {
    const lower = body.toLowerCase();
    if (lower[0] === '#') {
      const hex = lower[1] === 'x';
      const code = Number.parseInt(lower.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return all; }
      }
      return all;
    }
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', colon: ':', sol: '/', tab: '\t', newline: '\n', comma: ',' };
    return Object.prototype.hasOwnProperty.call(named, lower) ? named[lower] : all;
  });
}

// 浏览器会忽略 src 中的 ASCII 控制字符；检查时同样先剥离，避免控制字符绕过 ^data: 判断。
export function normalizeImageSrc(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

/** 廉价 data 协议判断：允许协议名内部混入浏览器会忽略的 ASCII 控制字符，不解析完整 URI。 */
export function isDataImageSrc(value) {
  return /^[\s\u0000-\u001f\u007f]*d[\s\u0000-\u001f\u007f]*a[\s\u0000-\u001f\u007f]*t[\s\u0000-\u001f\u007f]*a[\s\u0000-\u001f\u007f]*:/i
    .test(String(value ?? ''));
}

function magicMatches(mime, head) {
  if (mime === 'image/png') {
    return head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
      && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a;
  }
  if (mime === 'image/jpeg') return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  if (mime === 'image/gif') {
    if (head.length < 6) return false;
    const sig = head.toString('latin1', 0, 6);
    return sig === 'GIF87a' || sig === 'GIF89a';
  }
  if (mime === 'image/webp') {
    return head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP';
  }
  return false;
}

/**
 * 解析 data 图片 URI。
 * @returns {{ok:true, mime:string, bytes:number, uriBytes:number}|{ok:false, code:string, message:string}}
 */
export function parseDataImageUri(uri) {
  const text = String(uri ?? '').trim();
  if (!/^data:/i.test(text)) return { ok: false, code: 'not_data_uri', message: '不是 data URI' };
  const match = /^data:([^;,]+)((?:;[^,]*)?),([\s\S]*)$/i.exec(text);
  if (!match) {
    return { ok: false, code: 'invalid_data_uri', message: '无法解析 data 图片 URI' };
  }
  const mime = match[1].trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.includes(mime)) {
    return { ok: false, code: 'unsupported_mime', message: `不支持的内联图片类型：${mime || '未知'}` };
  }
  // 只接受精确的 ;base64 参数；带 charset 等额外参数的 URI 一律拒绝。
  if (!/^;base64$/i.test(match[2] || '')) {
    return { ok: false, code: 'invalid_data_uri', message: '仅支持 base64 编码的 data 图片' };
  }
  const payload = match[3].replace(/\s+/g, '');
  if (!payload) return { ok: false, code: 'invalid_data_uri', message: '内联图片内容为空' };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
    return { ok: false, code: 'invalid_data_uri', message: '内联图片不是合法的 base64 编码' };
  }
  const trailing = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  const core = payload.length - trailing;
  if (core % 4 === 1 || (trailing && payload.length % 4 !== 0)) {
    return { ok: false, code: 'invalid_data_uri', message: '内联图片 base64 长度或填充不合法' };
  }
  const bytes = Math.floor((payload.length * 3) / 4) - trailing;
  const head = Buffer.from(payload.slice(0, 16), 'base64');
  if (!magicMatches(mime, head)) {
    return { ok: false, code: 'invalid_magic', message: `内联图片内容与声明的类型 ${mime} 不一致` };
  }
  return { ok: true, mime, bytes, byteLength: bytes, size: bytes, uriBytes: Buffer.byteLength(text, 'utf8') };
}

function base64Payload(uri) {
  const match = /^data:[^;,]+;base64,([\s\S]*)$/i.exec(String(uri ?? '').trim());
  return match ? match[1].replace(/\s+/g, '') : '';
}

function mergeRanges(ranges) {
  const sorted = ranges.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function lineStarts(body) {
  const starts = [0];
  for (let i = 0; i < body.length; i++) if (body.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function isEscaped(text, pos) {
  let n = 0;
  for (let i = pos - 1; i >= 0 && text[i] === '\\'; i--) n++;
  return n % 2 === 1;
}

function normRef(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function findClosingParen(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    } else if (c === '\n' && text[i + 1] === '\n') return -1;
  }
  return -1;
}

function findTagEnd(text, pos) {
  let i = pos;
  while (i < text.length) {
    const c = text[i];
    if (c === '>') return i + 1;
    if (c === '=') {
      i++;
      while (i < text.length && /\s/.test(text[i])) i++;
      if (text[i] === '"' || text[i] === "'") {
        const q = text[i++];
        while (i < text.length && text[i] !== q) i++;
        if (i < text.length) i++;
        continue;
      }
      while (i < text.length && !/[\s>]/.test(text[i])) i++;
      continue;
    }
    i++;
  }
  return -1;
}

// HTML 属性解析：同时返回解码后的值、原始值和源码范围。
function parseTagAttrsWithRanges(tag) {
  const attrs = {};
  const head = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(tag);
  if (!head) return attrs;
  let i = head[0].length;
  while (i < tag.length) {
    while (i < tag.length && /[\s/]/.test(tag[i])) i++;
    if (i >= tag.length || tag[i] === '>') break;
    const nameStart = i;
    while (i < tag.length && !/[\s=/>]/.test(tag[i])) i++;
    const name = tag.slice(nameStart, i).toLowerCase();
    while (i < tag.length && /\s/.test(tag[i])) i++;
    let vs = -1;
    let ve = -1;
    if (tag[i] === '=') {
      i++;
      while (i < tag.length && /\s/.test(tag[i])) i++;
      if (tag[i] === '"' || tag[i] === "'") {
        const q = tag[i++];
        vs = i;
        while (i < tag.length && tag[i] !== q) i++;
        ve = i;
        if (tag[i] === q) i++;
      } else {
        vs = i;
        while (i < tag.length && !/[\s>]/.test(tag[i])) i++;
        ve = i;
      }
    }
    if (!(name in attrs)) {
      attrs[name] = {
        value: decodeHtmlEntities(vs >= 0 ? tag.slice(vs, ve) : ''),
        raw: vs >= 0 ? tag.slice(vs, ve) : '',
        start: vs,
        end: ve,
      };
    }
  }
  return attrs;
}

// 在解析器实际产出的 HTML 片段中查找 <img>；注释、script/style 等内容不参与。
function findHtmlImageTags(fragment) {
  const src = String(fragment ?? '');
  const out = [];
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    const match = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(src.slice(lt));
    if (!match) { i = lt + 1; continue; }
    const name = match[1].toLowerCase();
    const end = findTagEnd(src, lt + 1);
    if (end < 0) { i = lt + 1; continue; }
    if (name === 'script' || name === 'style' || name === 'textarea' || name === 'title') {
      const close = src.toLowerCase().indexOf(`</${name}`, end);
      i = close < 0 ? src.length : close;
      continue;
    }
    if (name === 'img') {
      const tag = src.slice(lt, end);
      const attrs = parseTagAttrsWithRanges(tag);
      if (attrs.src) {
        out.push({
          start: lt,
          end,
          raw: tag,
          src: attrs.src.value,
          srcStart: lt + attrs.src.start,
          srcEnd: lt + attrs.src.end,
          alt: attrs.alt ? attrs.alt.value : '',
        });
      }
    }
    i = end;
  }
  return out;
}

/**
 * 建立 token.content 到原文的逐行偏移映射。
 * markdown-it 的 inline/html_block/fence content 会去掉引用块前缀与缩进，
 * 直接 body.indexOf(inner) 在引用块内会失败，也会在前文有相同示例时命中错误位置。
 */
function contentLineMap(text, starts, token, fromLine = null) {
  const inner = String(token?.content ?? '');
  const innerStarts = lineStarts(inner);
  const begin = fromLine ?? (token?.map?.[0] ?? 0);
  const segments = [];
  for (let i = 0; i < innerStarts.length; i++) {
    const innerStart = innerStarts[i];
    const innerEnd = i + 1 < innerStarts.length ? innerStarts[i + 1] - 1 : inner.length;
    const rawLine = inner.slice(innerStart, innerEnd);
    const bodyLine = begin + i;
    const bodyStart = starts[bodyLine] ?? text.length;
    const bodyEnd = starts[bodyLine + 1] ?? text.length;
    const bodyLineText = text.slice(bodyStart, bodyEnd);
    let offset = rawLine ? bodyLineText.indexOf(rawLine) : 0;
    if (offset < 0) {
      const trimmed = rawLine.trimStart();
      const at = trimmed ? bodyLineText.indexOf(trimmed) : 0;
      if (at >= 0) offset = at + (rawLine.length - trimmed.length);
    }
    if (offset < 0) {
      const prefix = /^[\s>]*(?:(?:[-+*]|\d+[.)])\s+)?/.exec(bodyLineText)?.[0] ?? '';
      offset = prefix.length;
    }
    segments.push({
      innerStart,
      innerEnd,
      bodyStart: bodyStart + offset,
      bodyEnd: bodyStart + offset + rawLine.length,
    });
  }
  const mapPos = (pos) => {
    if (!segments.length) return 0;
    let lo = 0;
    let hi = segments.length - 1;
    let idx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segments[mid].innerStart <= pos) { idx = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    const seg = segments[idx];
    const delta = Math.max(0, Math.min(pos - seg.innerStart, seg.innerEnd - seg.innerStart));
    return seg.bodyStart + delta;
  };
  return { inner, segments, mapPos };
}

// 仅在解析器产出的 HTML token 内识别图片；不再对整篇原文做兜底扫描。
function analyzeHtmlFragment(fragment, base, mapInfo, images) {
  for (const tag of findHtmlImageTags(fragment)) {
    if (!isDataImageSrc(tag.src)) continue;
    images.push({
      kind: 'html',
      start: mapInfo.mapPos(base + tag.start),
      end: mapInfo.mapPos(base + tag.end),
      rawStart: base + tag.start,
      rawEnd: base + tag.end,
      src: tag.src,
      srcStart: mapInfo.mapPos(base + tag.srcStart),
      srcEnd: mapInfo.mapPos(base + tag.srcEnd),
      alt: tag.alt,
    });
  }
}

function findCodeSpan(text, from, markup) {
  const runLength = Math.max(1, String(markup || '`').length);
  let i = from;
  while (i < text.length) {
    const open = text.indexOf('`', i);
    if (open < 0) return null;
    if (isEscaped(text, open)) { i = open + 1; continue; }
    let run = 0;
    while (text[open + run] === '`') run++;
    if (run !== runLength) { i = open + run; continue; }
    let j = open + run;
    while (j < text.length) {
      const close = text.indexOf('`', j);
      if (close < 0) return null;
      if (isEscaped(text, close)) { j = close + 1; continue; }
      let closeRun = 0;
      while (text[close + closeRun] === '`') closeRun++;
      if (closeRun === run) return { start: open, end: close + run };
      j = close + closeRun;
    }
    return null;
  }
  return null;
}

function sortedRangeAt(ranges, pos) {
  let lo = 0;
  let hi = ranges.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid][0] <= pos) { idx = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return idx >= 0 && pos < ranges[idx][1] ? ranges[idx] : null;
}

function insideSortedRanges(ranges, pos) {
  return Boolean(sortedRangeAt(ranges, pos));
}

function indexOfOutsideRanges(text, needle, from, to, ranges) {
  let idx = text.indexOf(needle, from);
  while (idx >= 0 && idx < to) {
    if (!isEscaped(text, idx) && !insideSortedRanges(ranges, idx)) return idx;
    idx = text.indexOf(needle, idx + 1);
  }
  return -1;
}

// 解析 pos 处的 Markdown 图片语法，同时返回目标/替代文本的源码范围。
function parseMarkdownImageAt(text, pos) {
  if (text[pos] !== '!' || text[pos + 1] !== '[') return null;
  let i = pos + 2;
  let depth = 0;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '`') {
      // inline token 已按段落切分，这里无需再为每个代码段搜索空行。
      const end = codeSpanEndAt(text, i, text.length - i, { checkBlank: false });
      if (end > 0) { i = end - 1; continue; }
      i += backtickRun(text, i) - 1;
      continue;
    }
    if (c === '\\') { i++; continue; }
    if (c === '[') depth++;
    else if (c === ']') {
      if (depth === 0) { i++; break; }
      depth--;
    }
  }
  if (text[i - 1] !== ']') return null;
  const altStart = pos + 2;
  const altEnd = i - 1;
  const alt = text.slice(altStart, altEnd);
  if (text[i] === '(') {
    const close = findClosingParen(text, i);
    if (close < 0) return null;
    let ts = i + 1;
    let te = close;
    while (ts < te && /\s/.test(text[ts])) ts++;
    while (te > ts && /\s/.test(text[te - 1])) te--;
    if (text[ts] === '<') {
      const gt = text.indexOf('>', ts + 1);
      if (gt >= 0 && gt < te) { ts += 1; te = gt; }
    } else {
      let end = ts;
      while (end < te && !/\s/.test(text[end])) end++;
      te = end;
    }
    const rawTarget = text.slice(ts, te);
    return {
      end: close + 1,
      alt,
      altStart,
      altEnd,
      targetStart: ts,
      targetEnd: te,
      rawTarget,
      target: normalizeImageSrc(decodeHtmlEntities(rawTarget)),
      ref: null,
    };
  }
  if (text[i] === '[') {
    const close = findClosingBracket(text, i);
    if (close < 0) return null;
    const refStart = i + 1;
    const refEnd = close;
    const label = text.slice(refStart, refEnd).trim();
    return { end: close + 1, alt, altStart, altEnd, target: null, ref: normRef(label || alt), refStart, refEnd };
  }
  return { end: i, alt, altStart, altEnd, target: null, ref: normRef(alt) };
}

function backtickRun(text, start, max = text.length) {
  let run = 0;
  while (start + run < max && text[start + run] === '`') run++;
  return run;
}

const scanStats = { blankLineSearches: 0 };

/** 测试用：重置内联图片扫描计数，验证性能回归不会重新引入长后缀扫描。 */
export function resetInlineImageScanStats() {
  scanStats.blankLineSearches = 0;
}

/** 测试用：读取内联图片扫描计数。 */
export function getInlineImageScanStats() {
  return { ...scanStats };
}

function codeSpanEndAt(text, start, limit = Infinity, { checkBlank = true, bounded = false } = {}) {
  const hardMax = Math.min(text.length, start + limit);
  const run = backtickRun(text, start, hardMax);
  if (!run) return -1;
  let max = hardMax;
  if (checkBlank) {
    scanStats.blankLineSearches += 1;
    const window = text.slice(start + run, hardMax);
    const blank = window.indexOf('\n\n');
    if (blank >= 0) max = start + run + blank;
  }
  let i = start + run;
  while (i < max) {
    let at;
    if (bounded) {
      // 有界窗口：只在当前窗口内查找，避免无闭合反引号时扫过窗口外的正文。
      const idx = text.slice(i, max).indexOf('`');
      if (idx < 0) return -1;
      at = i + idx;
    } else {
      // 无界 alt 文本按实际反引号位置顺序推进，整体仍为线性。
      const idx = text.indexOf('`', i);
      if (idx < 0 || idx >= max) return -1;
      at = idx;
    }
    const closeRun = backtickRun(text, at, max);
    if (closeRun === run) return at + run;
    i = at + closeRun;
  }
  return -1;
}

// 引用标签允许反斜杠转义 `]` 和行内代码；限制单次扫描长度，避免缺失闭合符时扫到文末。
function findClosingBracket(text, open, limit = 2000) {
  if (text[open] !== '[') return -1;
  const hardMax = Math.min(text.length, open + limit);
  const window = text.slice(open + 1, hardMax);
  const blank = window.indexOf('\n\n');
  const max = blank >= 0 ? open + 1 + blank : hardMax;
  for (let i = open + 1; i < max; i++) {
    if (text[i] === '`') {
      const end = codeSpanEndAt(text, i, max - i, { checkBlank: false, bounded: true });
      if (end > 0) { i = end - 1; continue; }
      i += backtickRun(text, i, max) - 1;
      continue;
    }
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === ']') return i;
  }
  return -1;
}

// 从链接起始的 `[` 找到与自身配对的 `]`，跳过行内代码、转义与嵌套图片/链接方括号。
function findLinkTextClose(text, start, codeRanges) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const hit = sortedRangeAt(codeRanges, i);
    if (hit) { i = hit[1] - 1; continue; }
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === '[') depth++;
    else if (text[i] === ']') {
      if (depth === 0) continue;
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function analyzeInlineToken(token, scopeText, starts, images, usedLabels, allCodeRanges, dataRefs) {
  const mapInfo = contentLineMap(scopeText, starts, token, token.map?.[0] ?? 0);
  const inner = String(token.content || '');
  const codeRanges = [];
  let cursor = 0;
  const linkStack = [];
  for (const child of token.children || []) {
    if (child.type === 'link_open') {
      linkStack.push({
        start: cursor,
        auto: child.markup === 'autolink' || child.info === 'auto',
        reference: Boolean(child.meta && child.meta.label),
        label: child.meta && child.meta.label ? normRef(child.meta.label) : '',
      });
      continue;
    }
    if (child.type === 'link_close') {
      const link = linkStack.pop();
      if (link && linkStack.length === 0) {
        if (link.auto) {
          // 自动链接源码为 <...>；不能把后面的图片 `](` 当作链接目标。
          const gt = inner.indexOf('>', link.start);
          if (gt >= 0) cursor = gt + 1;
        } else {
          const close = findLinkTextClose(inner, link.start, codeRanges);
          if (close >= 0) {
            let next = close + 1;
            if (link.reference) {
              if (inner[next] === '[') {
                const end = findClosingBracket(inner, next);
                const linkText = normRef(inner.slice(link.start + 1, close));
                const label = end >= 0 ? normRef(inner.slice(next + 1, end) || linkText) : '';
                // 只有标签与解析器给出的引用标签一致时才跳过第二个 [...]；
                // 未闭合或跨图片的方括号必须留给后续 image token 定位。
                next = end >= 0 && label === link.label ? end + 1 : close + 1;
              }
            } else if (inner[next] === '(') {
              const end = findClosingParen(inner, next);
              next = end >= 0 ? end + 1 : close + 1;
            }
            cursor = Math.max(cursor, next);
          }
        }
      }
      continue;
    }
    if (child.type === 'text') {
      const content = String(child.content || '');
      if (content) {
        const at = indexOfOutsideRanges(inner, content, cursor, inner.length, codeRanges);
        // 解码后的文本可能跳过转义/实体命中图片后的同名字符；跨越图片语法时不推进。
        if (at >= 0 && !/!\[|<img[\s/>]/i.test(inner.slice(cursor, at))) cursor = at + content.length;
      }
    } else if (child.type === 'code_inline') {
      const span = findCodeSpan(inner, cursor, child.markup);
      if (span) {
        codeRanges.push([span.start, span.end]);
        if (allCodeRanges) {
          allCodeRanges.push([mapInfo.mapPos(span.start), mapInfo.mapPos(span.end)]);
        }
        cursor = span.end;
      }
    } else if (child.type === 'html_inline') {
      const content = String(child.content || '');
      const idx = indexOfOutsideRanges(inner, content, cursor, inner.length, codeRanges);
      if (idx >= 0) {
        analyzeHtmlFragment(content, idx, mapInfo, images);
        cursor = idx + content.length;
      }
    } else if (child.type === 'image') {
      const src = child.attrGet('src');
      const wanted = normalizeImageSrc(src);
      const metaLabel = child.meta && child.meta.label ? normRef(child.meta.label) : '';
      let found = null;
      let search = cursor;
      while (search < inner.length) {
        const idx = indexOfOutsideRanges(inner, '![', search, inner.length, codeRanges);
        if (idx < 0) break;
        const img = parseMarkdownImageAt(inner, idx);
        if (img) {
          let matches = false;
          if (img.target !== null) {
            matches = normalizeImageSrc(img.target) === wanted;
          } else {
            const ref = img.ref || '';
            const refUri = ref ? dataRefs.get(ref) : '';
            matches = metaLabel
              ? ref === metaLabel
              : Boolean(refUri && normalizeImageSrc(refUri) === wanted);
          }
          if (matches) { found = { idx, img }; break; }
        }
        search = idx + 2;
      }
      const label = metaLabel || (found && found.img.ref) || '';
      if (label) usedLabels.add(label);
      if (found) {
        const { idx, img } = found;
        cursor = img.end;
        if (!isDataImageSrc(src)) continue;
        images.push({
          kind: 'markdown',
          start: mapInfo.mapPos(idx),
          end: mapInfo.mapPos(img.end),
          rawStart: idx,
          rawEnd: img.end,
          src,
          alt: img.alt,
          target: img.target,
          targetStart: img.targetStart === undefined ? null : mapInfo.mapPos(img.targetStart),
          targetEnd: img.targetEnd === undefined ? null : mapInfo.mapPos(img.targetEnd),
          ref: img.ref,
          label,
        });
      } else if (isDataImageSrc(src)) {
        // 解析器已确认这是图片 token；源码定位失败也不能在检测/策略阶段丢弃。
        images.push({
          kind: 'markdown', start: null, end: null, src, alt: child.content || '',
          target: null, targetStart: null, targetEnd: null, ref: null, label,
        });
      }
    }
  }
}

function referenceTokenLabel(token) {
  const meta = token?.meta && token.meta.label;
  if (meta) return normRef(meta);
  const match = /\[([^\]]+)\]:/.exec(String(token?.content || ''));
  return match ? normRef(match[1]) : '';
}

function parseDefinitionLine(line, dataRefs, tokenLabel = '') {
  // 引用标签允许转义 `]`；必须找到标签自身的闭合方括号，而不是标签内部的 `]:`。
  const open = line.indexOf('[');
  if (open < 0) return null;
  let close = -1;
  for (let j = open + 1; j < line.length; j++) {
    if (line[j] === '\\') { j++; continue; }
    if (line[j] === ']') { close = j; break; }
  }
  if (close < 0 || line[close + 1] !== ':') return null;
  let i = close + 2;
  // 引用块定义允许目标写在下一行，每行带 `> ` 前缀；跳过空白与续行引用标记。
  while (i < line.length && (/\s/.test(line[i]) || line[i] === '>')) i++;
  let hrefStart = i;
  let rawHref = '';
  if (line[i] === '<') {
    const end = line.indexOf('>', i + 1);
    if (end < 0) return null;
    hrefStart = i + 1;
    rawHref = line.slice(hrefStart, end);
  } else {
    while (i < line.length && !/\s/.test(line[i])) i++;
    rawHref = line.slice(hrefStart, i);
  }
  if (!rawHref) return null;
  const decodedHref = decodeHtmlEntities(rawHref);
  const label = normRef(tokenLabel) || (() => {
    const match = /\[([^\]]+)\]:/.exec(line.slice(0, close + 2));
    return match ? normRef(match[1]) : '';
  })();
  const known = label ? dataRefs.get(label) : null;
  if (!known && !isDataImageSrc(decodedHref)) return null;
  return {
    label,
    href: known || decodedHref,
    rawHref,
    decodedHref,
    hrefStart,
    hrefEnd: hrefStart + rawHref.length,
  };
}

function blockSkipRanges(tokens, text, starts) {
  const ranges = [];
  for (const token of tokens) {
    if (!token.map) continue;
    if (token.type === 'code_block' || token.type === 'fence' || token.type === 'html_block') {
      ranges.push([starts[token.map[0]] ?? 0, starts[token.map[1]] ?? text.length]);
    }
  }
  return mergeRanges(ranges);
}

// 在一个解析范围内收集图片、引用定义和双语围栏；围栏内部保持独立作用域。
function analyzeScope(text, parser = createInspector()) {
  const env = {};
  const tokens = parser.parse(text, env);
  const starts = lineStarts(text);
  const dataRefs = new Map();
  for (const [label, ref] of Object.entries(env.references || {})) {
    if (ref && isDataImageSrc(ref.href)) dataRefs.set(normRef(label), String(ref.href));
  }
  const images = [];
  const defs = [];
  const fences = [];
  const usedLabels = new Set();
  const codeRanges = [];
  const pairedZh = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'inline') {
      analyzeInlineToken(token, text, starts, images, usedLabels, codeRanges, dataRefs);
    } else if (token.type === 'html_block') {
      const mapInfo = contentLineMap(text, starts, token, token.map?.[0] ?? 0);
      analyzeHtmlFragment(String(token.content || ''), 0, mapInfo, images);
    } else if (token.type === 'reference_definition') {
      const start = starts[token.map?.[0] ?? 0] ?? 0;
      const end = starts[token.map?.[1] ?? 0] ?? text.length;
      const def = parseDefinitionLine(text.slice(start, end), dataRefs, referenceTokenLabel(token));
      if (def) defs.push({ start, end, ...def, hrefStart: start + def.hrefStart, hrefEnd: start + def.hrefEnd });
    } else if (token.type === 'fence' && !pairedZh.has(i)) {
      if (fenceKind(token) === 'en') {
        // 与 renderMarkdown 的默认 strip_references 行为对齐：引用定义不打断 en/zh 配对。
        let j = i + 1;
        while (j < tokens.length && tokens[j].type === 'reference_definition') j++;
        if (j < tokens.length && tokens[j].type === 'fence' && fenceKind(tokens[j]) === 'zh') {
          pairedZh.add(j);
          fences.push({ token, info: 'en' });
          fences.push({ token: tokens[j], info: 'zh' });
        }
      }
    }
  }

  defs.sort((a, b) => a.start - b.start);
  return { text, tokens, env, starts, dataRefs, images, defs, fences, usedLabels, codeRanges: mergeRanges(codeRanges) };
}

// 多行编辑按行拆分，保留引用块/列表前缀，避免剥图时把结构标记一起删掉。
function splitEditByLines(text, edit) {
  if (!edit || edit.end <= edit.start) return [];
  if (!text.slice(edit.start, edit.end).includes('\n')) return [edit];
  const out = [];
  let pos = edit.start;
  let first = true;
  while (pos < edit.end) {
    const newline = text.indexOf('\n', pos);
    const end = newline < 0 || newline > edit.end ? edit.end : newline;
    const prefix = /^[\s>]*(?:(?:[-+*]|\d+[.)])\s+)?/.exec(text.slice(pos, end))?.[0] ?? '';
    const contentStart = Math.min(end, pos + prefix.length);
    if (end > contentStart) {
      out.push({ start: contentStart, end, text: first ? (edit.text || '') : '' });
      first = false;
    }
    if (newline < 0 || newline >= edit.end) break;
    pos = newline + 1;
  }
  return out.length ? out : [edit];
}

function applyEdits(text, edits) {
  const sorted = edits
    .filter((edit) => edit && (edit.end > edit.start || edit.text))
    .flatMap((edit) => splitEditByLines(text, edit))
    .sort((a, b) => a.start - b.start || b.end - a.end);
  let out = '';
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.start < cursor) continue;
    out += text.slice(cursor, edit.start) + (edit.text || '');
    cursor = edit.end;
  }
  return out + text.slice(cursor);
}

// 把内层 content 的编辑映射回外层文本，逐行替换并保留引用块/列表前缀。
function translateInnerEdit(mapInfo, edit) {
  const out = [];
  let first = true;
  for (const seg of mapInfo.segments) {
    const start = Math.max(edit.start, seg.innerStart);
    const end = Math.min(edit.end, seg.innerEnd);
    if (start > end || (start === end && edit.start !== edit.end)) continue;
    if (start === end && edit.start === edit.end) continue;
    out.push({
      start: seg.bodyStart + (start - seg.innerStart),
      end: seg.bodyStart + (end - seg.innerStart),
      text: first ? edit.text : '',
    });
    first = false;
  }
  if (!out.length && edit.end > edit.start) {
    out.push({ start: mapInfo.mapPos(edit.start), end: mapInfo.mapPos(edit.end), text: edit.text });
  }
  return out;
}

function translateInnerRanges(mapInfo, ranges) {
  const out = [];
  for (const [start, end] of ranges) {
    for (const seg of mapInfo.segments) {
      const from = Math.max(start, seg.innerStart);
      const to = Math.min(end, seg.innerEnd);
      if (to <= from) continue;
      out.push([seg.bodyStart + (from - seg.innerStart), seg.bodyStart + (to - seg.innerStart)]);
    }
  }
  return mergeRanges(out);
}

function collectDataLinkEdits(text, dataRefs, blocked) {
  if (!dataRefs || dataRefs.size === 0) return [];
  const edits = [];
  const isBlocked = (pos) => insideSortedRanges(blocked, pos);
  for (let i = 0; i < text.length;) {
    const hit = sortedRangeAt(blocked, i);
    if (hit) { i = hit[1]; continue; }
    if (text[i] === '[' && text[i - 1] !== '!' && !isEscaped(text, i)) {
      const close = findClosingBracket(text, i);
      if (close > i) {
        const labelText = text.slice(i + 1, close);
        if (text[close + 1] === '[') {
          const labelClose = findClosingBracket(text, close + 1);
          if (labelClose > close) {
            const rawLabel = text.slice(close + 2, labelClose).trim();
            const label = normRef(rawLabel || labelText);
            if (dataRefs.has(label) && !isBlocked(labelClose)) {
              edits.push({ start: i, end: labelClose + 1, text: labelText.replace(/[\r\n]+/g, ' ') });
              i = labelClose + 1;
              continue;
            }
          }
        } else if (text[close + 1] !== '(' && dataRefs.has(normRef(labelText)) && !isBlocked(close)) {
          edits.push({ start: i, end: close + 1, text: labelText.replace(/[\r\n]+/g, ' ') });
          i = close + 1;
          continue;
        }
      }
    }
    i++;
  }
  return edits;
}

function stripScope(text, parser, depth = 0, options = {}) {
  const replaceImage = typeof options.replaceImage === 'function' ? options.replaceImage : (image) => image.alt || '';
  const extraRefs = options.extraRefs && options.extraRefs.size ? options.extraRefs : null;
  // 引用图所在章节与文末 data 引用定义分离时，临时补上整篇可见正文采集到的定义参与解析，
  // 原始正文偏移保持不变；合成定义区间不产生输出编辑，也不出现在结果文本中。
  let analyzedText = text;
  let syntheticStart = text.length;
  if (extraRefs) {
    const defs = [];
    for (const [label, href] of extraRefs) {
      const escaped = String(label).replace(/[\\\]]/g, '\\$&');
      defs.push(`[${escaped}]: ${href}`);
    }
    const lead = text.length === 0 ? '' : (text.endsWith('\n') ? '\n' : '\n\n');
    analyzedText = `${text}${lead}${defs.join('\n')}\n`;
  }
  const analysis = analyzeScope(analyzedText, parser);
  const edits = [];
  for (const image of analysis.images) {
    if (!Number.isInteger(image.start) || !Number.isInteger(image.end) || image.start >= syntheticStart || image.end > syntheticStart) continue;
    edits.push({ start: image.start, end: image.end, text: replaceImage(image) });
  }
  for (const def of analysis.defs) {
    if (def.start >= syntheticStart) continue;
    edits.push({ start: def.start, end: def.end, text: '' });
  }
  // 指向 data 定义的普通引用链接同样不可渲染；删除链接语法、保留可读文字。
  // 作用域仅限当前正文/围栏，避免围栏内同名 data 定义把正文外部链接降级。
  const blocked = mergeRanges([
    ...analysis.codeRanges,
    ...analysis.defs.map((def) => [def.start, def.end]),
    ...blockSkipRanges(analysis.tokens, analyzedText, analysis.starts),
  ]);
  edits.push(...collectDataLinkEdits(analyzedText, analysis.dataRefs, blocked)
    .filter((edit) => edit.start < syntheticStart && edit.end <= syntheticStart));
  let stripped = analysis.images.length + analysis.defs.length;
  if (depth < 8) {
    for (const fence of analysis.fences) {
      const inner = String(fence.token.content || '');
      const innerResult = stripScope(inner, parser, depth + 1, options);
      const mapInfo = contentLineMap(analyzedText, analysis.starts, fence.token, (fence.token.map?.[0] ?? 0) + 1);
      edits.push(...innerResult.edits.flatMap((edit) => translateInnerEdit(mapInfo, edit)));
      stripped += innerResult.stripped;
    }
  }
  const content = applyEdits(text, edits);
  return { content, stripped, edits };
}

function normalizeExtraDataRefs(extraDataRefs) {
  const out = new Map();
  const add = (label, href) => {
    const value = href && typeof href === 'object' ? (href.href ?? href.src ?? href.url) : href;
    const key = normRef(label);
    if (key && typeof value === 'string' && isDataImageSrc(value)) out.set(key, value.trim());
  };
  if (!extraDataRefs) return out;
  if (extraDataRefs instanceof Map) {
    for (const [label, href] of extraDataRefs) add(label, href);
  } else if (Array.isArray(extraDataRefs)) {
    for (const item of extraDataRefs) {
      if (Array.isArray(item)) add(item[0], item[1]);
      else if (item && typeof item === 'object') add(item.label ?? item.ref, item);
    }
  } else if (typeof extraDataRefs === 'object') {
    for (const [label, href] of Object.entries(extraDataRefs)) add(label, href);
  }
  return out;
}

function placeholderForAlt(alt) {
  const cleaned = String(alt ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? `[内联图片: ${cleaned}]` : '[内联图片]';
}

function stripInlineImagesInBody(body) {
  const parser = createInspector();
  const result = stripScope(body, parser);
  return result;
}

/**
 * 将正文中的真实内联 data 图片替换为保留替代文字的轻量占位符（`[内联图片: alt]`），
 * 并移除 data 引用定义行；普通代码围栏与行内代码中的示例保持原样。
 * extraDataRefs 可传入整篇可见正文采集的 data 引用定义（Map / 对象 / 条目数组），
 * 用于章节切片后仍能替换与文末定义分离的引用式图片。
 * @returns {string}
 */
export function replaceInlineImagesWithPlaceholder(markdown, { extraDataRefs, bodyOnly = false } = {}) {
  const source = String(markdown || '');
  let prefix = '';
  let body = source;
  if (!bodyOnly) {
    const parsed = parseFrontMatterSafe(source);
    body = parsed.content;
    prefix = source.slice(0, source.length - body.length);
  }
  const parser = createInspector();
  const result = stripScope(body, parser, 0, {
    replaceImage: (image) => placeholderForAlt(image.alt),
    extraRefs: normalizeExtraDataRefs(extraDataRefs),
  });
  return prefix + result.content;
}

/**
 * 从正文中剥离 data 图片（用于资格为 0 的旧版本恢复/补充脱敏）。
 * 保留替代文字、普通链接与代码示例（围栏、缩进代码与行内代码均不改写）。
 * @returns {{content:string, stripped:number, strippedImages:number}}
 */
export function stripInlineImages(markdown) {
  const source = String(markdown || '');
  const { content: body } = parseFrontMatterSafe(source);
  const prefix = source.slice(0, source.length - body.length);
  const result = stripInlineImagesInBody(body);
  return { content: prefix + result.content, stripped: result.stripped, strippedImages: result.stripped };
}

// 在原始区间中定位 base64 载荷：按实体解码逐字符比对，兼容分隔符/载荷中的字符实体。
function locateDecodedPayload(text, start, end, payload) {
  if (!payload || start < 0 || end <= start) return null;
  const raw = text.slice(start, end);
  const sep = /;\s*base64\s*(?:,|&#0*44;?|&#x0*2c;?|&comma;?)/i.exec(raw);
  if (!sep) return null;
  const payloadStart = start + sep.index + sep[0].length;
  let i = payloadStart;
  let pi = 0;
  while (i < end && pi < payload.length) {
    const c = text[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '&') {
      const entity = /^&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);?/i.exec(text.slice(i, end));
      if (entity) {
        const decoded = decodeHtmlEntities(entity[0]);
        if (decoded.length === 1 && decoded === payload[pi]) {
          i += entity[0].length;
          pi++;
          continue;
        }
      }
    }
    if (c === payload[pi]) { i++; pi++; continue; }
    return null;
  }
  return pi === payload.length ? [payloadStart, i] : null;
}

function imagePayloadRange(text, start, end, uri) {
  const parsed = parseDataImageUri(normalizeImageSrc(uri));
  // 非法/不可渲染的 data URI 不属于图片字节，不进入扫描保护区；
  // 合法但无法精确映射时回退保护完整属性/目标区间。
  if (!parsed.ok) return null;
  return locateDecodedPayload(text, start, end, base64Payload(normalizeImageSrc(uri))) || [start, end];
}

function collectProtectedRanges(text, parser, depth = 0) {
  const analysis = analyzeScope(text, parser);
  const ranges = [];
  for (const image of analysis.images) {
    if (image.kind === 'markdown') {
      if (!image.target || image.targetStart === null || image.targetEnd === null) continue;
      const found = imagePayloadRange(text, image.targetStart, image.targetEnd, image.target);
      if (found) ranges.push(found);
    } else if (image.srcStart !== null && image.srcEnd !== null) {
      const found = imagePayloadRange(text, image.srcStart, image.srcEnd, image.src);
      if (found) ranges.push(found);
    }
  }
  for (const def of analysis.defs) {
    const found = imagePayloadRange(text, def.hrefStart, def.hrefEnd, def.decodedHref || def.href);
    if (found) ranges.push(found);
  }
  if (depth < 8) {
    for (const fence of analysis.fences) {
      const inner = String(fence.token.content || '');
      const innerRanges = collectProtectedRanges(inner, parser, depth + 1);
      if (!innerRanges.length) continue;
      const mapInfo = contentLineMap(text, analysis.starts, fence.token, (fence.token.map?.[0] ?? 0) + 1);
      ranges.push(...translateInnerRanges(mapInfo, innerRanges));
    }
  }
  return mergeRanges(ranges);
}

/**
 * 扫描原文中真实图片的载荷区间，供敏感信息扫描屏蔽。
 * 区间由共享 Markdown/HTML 解析结果中的图片节点定位：代码示例、普通文本中的 data URI
 * 即使能通过魔数校验也不会被排除；仅保护实际 Markdown 图片、引用定义与真实 <img> 的 src 载荷。
 */
export function inlineImageProtectedRanges(text) {
  const src = String(text || '');
  const { content: body } = parseFrontMatterSafe(src);
  const prefix = src.length - body.length;
  return mergeRanges(collectProtectedRanges(body, createInspector()).map(([a, b]) => [a + prefix, b + prefix]));
}

function collectDataUriRanges(text, parser, depth = 0) {
  const analysis = analyzeScope(text, parser);
  const ranges = [];
  for (const image of analysis.images) {
    if (image.kind === 'markdown') {
      if (image.target && image.targetStart !== null && image.targetEnd !== null) {
        ranges.push([image.targetStart, image.targetEnd]);
      }
    } else if (image.srcStart !== null && image.srcEnd !== null) {
      ranges.push([image.srcStart, image.srcEnd]);
    }
  }
  for (const def of analysis.defs) {
    ranges.push([def.hrefStart, def.hrefEnd]);
  }
  if (depth < 8) {
    for (const fence of analysis.fences) {
      const inner = String(fence.token.content || '');
      const innerRanges = collectDataUriRanges(inner, parser, depth + 1);
      if (!innerRanges.length) continue;
      const mapInfo = contentLineMap(text, analysis.starts, fence.token, (fence.token.map?.[0] ?? 0) + 1);
      ranges.push(...translateInnerRanges(mapInfo, innerRanges));
    }
  }
  return mergeRanges(ranges);
}

/** 真实内联图片的完整 data URI 区间（用于阻止脱敏替换破坏图片前缀）。 */
export function inlineImageDataUriRanges(text) {
  const src = String(text ?? '');
  const { content: body } = parseFrontMatterSafe(src);
  const prefix = src.length - body.length;
  return mergeRanges(collectDataUriRanges(body, createInspector()).map(([a, b]) => [a + prefix, b + prefix]));
}

/** 判断区间是否与任一保护区间相交。 */
export function intersectsRanges(start, end, ranges) {
  for (const [a, b] of ranges) if (start < b && end > a) return true;
  return false;
}

function resultError(code, message) {
  return { ok: false, code, message };
}

function fmtBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${Math.max(0, Math.round(n / 1024))} KB`;
}

function fenceKind(token) {
  return (token?.info || '').trim().split(/\s+/)[0].toLowerCase();
}

// 仅用于入口检测/预算：直接遍历解析器 token，不做源码位置映射，可在首个超限 token 处停止。
function inspectScope(text, parser, addSrc, depth, allDefs) {
  const env = {};
  const tokens = parser.parse(text, env);
  const dataRefs = new Map();
  for (const [label, ref] of Object.entries(env.references || {})) {
    if (ref && isDataImageSrc(ref.href)) dataRefs.set(normRef(label), String(ref.href));
  }
  const usedLabels = new Set();
  const localDefs = [];
  const pairedZh = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'inline') {
      for (const child of token.children || []) {
        if (child.type === 'image') {
          const label = child.meta && child.meta.label ? normRef(child.meta.label) : '';
          if (label) usedLabels.add(label);
          if (addSrc(child.attrGet('src'))) return true;
        } else if (child.type === 'html_inline') {
          for (const tag of findHtmlImageTags(child.content)) {
            if (isDataImageSrc(tag.src) && addSrc(tag.src)) return true;
          }
        }
      }
    } else if (token.type === 'html_block') {
      for (const tag of findHtmlImageTags(token.content)) {
        if (isDataImageSrc(tag.src) && addSrc(tag.src)) return true;
      }
    } else if (token.type === 'reference_definition') {
      const label = referenceTokenLabel(token);
      const href = label ? dataRefs.get(label) : '';
      if (href) localDefs.push({ label, href });
    } else if (token.type === 'fence' && fenceKind(token) === 'en' && !pairedZh.has(i)) {
      let j = i + 1;
      while (j < tokens.length && tokens[j].type === 'reference_definition') j++;
      if (j < tokens.length && tokens[j].type === 'fence' && fenceKind(tokens[j]) === 'zh') {
        pairedZh.add(j);
        if (depth < 8) {
          if (inspectScope(String(token.content || ''), parser, addSrc, depth + 1, allDefs)) return true;
          if (inspectScope(String(tokens[j].content || ''), parser, addSrc, depth + 1, allDefs)) return true;
        }
      }
    }
  }
  for (const def of localDefs) {
    allDefs.push(def);
    if (!usedLabels.has(def.label) && addSrc(def.href)) return true;
  }
  return false;
}

function collectImageSources(markdown, { md = null, firstOnly = false, maxExpandedBytes = Infinity, visitLog = null } = {}) {
  const source = String(markdown || '');
  // 与 renderMarkdown 共用 front matter 提取与解析失败回退；docBytes 仍按完整原文计算。
  const { content: body } = parseFrontMatterSafe(source);
  const parser = md || createInspector();
  const srcs = [];
  const defs = [];
  const cache = new Map();
  const dataCache = new Map();
  let expandedImageBytes = 0;
  let stopped = false;

  const addSrc = (raw) => {
    if (stopped) return true;
    let isData = dataCache.get(raw);
    if (isData === undefined) {
      isData = isDataImageSrc(raw);
      dataCache.set(raw, isData);
    }
    if (!isData) return false;
    let parsed = cache.get(raw);
    if (!parsed) {
      parsed = parseDataImageUri(normalizeImageSrc(raw));
      cache.set(raw, parsed);
    }
    if (visitLog) visitLog.push(raw);
    srcs.push(raw);
    expandedImageBytes += parsed.ok ? (parsed.uriBytes || 0) : Buffer.byteLength(String(raw), 'utf8');
    if (firstOnly) { stopped = true; return true; }
    if (Number.isFinite(maxExpandedBytes) && expandedImageBytes > maxExpandedBytes) { stopped = true; return true; }
    return false;
  };

  inspectScope(body, parser, addSrc, 0, defs);
  return { source, body, srcs, defs, stopped, cache, expandedImageBytes };
}

/**
 * 检查 Markdown 中的内联图片，返回图片出现列表与体积统计。
 * 引用式定义的 data URI 若已被某个图片 token 使用，只按实际出现次数计费，
 * 避免重复计算定义行本身；未被引用的定义仍占用存储，计入展开体积。
 * 同一原始 URI 的规范化、类型与字节数按 URI 缓存复用，不随引用次数重复解码 base64。
 * firstOnly 为真时找到第一张实际图片就返回，供入口隔离快速拒绝。
 */
export function inspectMarkdownInlineImages(markdown, { md = null, firstOnly = false, maxExpandedBytes = Infinity, visitLog = null } = {}) {
  const { source, srcs, defs, stopped, cache, expandedImageBytes } = collectImageSources(markdown, {
    md, firstOnly, maxExpandedBytes, visitLog,
  });
  if (firstOnly && stopped) {
    return {
      hasImages: true, hasInlineImages: true, total: 1, images: [], references: defs,
      docBytes: Buffer.byteLength(source, 'utf8'), expandedImageBytes: 0,
    };
  }
  const images = [];
  let overflow = false;
  let total = 0;
  for (const raw of srcs) {
    let parsed = cache.get(raw);
    if (!parsed) {
      parsed = parseDataImageUri(normalizeImageSrc(raw));
      cache.set(raw, parsed);
    }
    images.push({
      isData: true, src: raw, parsed, ok: parsed.ok,
      ...(parsed.ok ? { mime: parsed.mime, bytes: parsed.bytes, uriBytes: parsed.uriBytes } : { code: parsed.code, message: parsed.message }),
    });
    total++;
    if (expandedImageBytes > maxExpandedBytes) overflow = true;
  }
  return {
    hasImages: total > 0,
    hasInlineImages: total > 0,
    total,
    images,
    references: defs,
    docBytes: Buffer.byteLength(source, 'utf8'),
    expandedImageBytes,
    overflow,
  };
}

/**
 * 校验内联图片策略。policy 可传 { maxImageBytes, maxDocBytes } 或 { maxImageKB, maxDocKB }。
 */
export function validateInlineImagePolicy(markdown, policy = {}) {
  const maxImageBytes = Number.isFinite(policy.maxImageBytes)
    ? policy.maxImageBytes : (Number.isFinite(policy.maxImageKB) ? policy.maxImageKB : INLINE_IMAGE_DEFAULTS.maxImageKB) * 1024;
  const maxDocBytes = Number.isFinite(policy.maxDocBytes)
    ? policy.maxDocBytes : (Number.isFinite(policy.maxDocKB) ? policy.maxDocKB : INLINE_IMAGE_DEFAULTS.maxDocKB) * 1024;
  const info = inspectMarkdownInlineImages(markdown, { maxExpandedBytes: maxDocBytes });
  if (!info.hasImages) return { ok: true, ...info };
  let index = 0;
  for (const item of info.images) {
    index++;
    const parsed = item.parsed || parseDataImageUri(item.src);
    if (!parsed.ok) return resultError(parsed.code, `第 ${index} 张内联图片无效：${parsed.message}`);
    if (parsed.bytes > maxImageBytes) {
      return resultError('inline_image_too_large', `第 ${index} 张内联图片 ${fmtBytes(parsed.bytes)}，超过单张上限 ${fmtBytes(maxImageBytes)}`);
    }
  }
  if (info.docBytes > maxDocBytes) {
    return resultError('document_too_large', `含内联图片的文档原文 ${fmtBytes(info.docBytes)}，超过文档总上限 ${fmtBytes(maxDocBytes)}`);
  }
  if (info.overflow || info.expandedImageBytes > maxDocBytes) {
    return resultError('expanded_images_too_large', `内联图片共出现 ${info.total} 次，展开后 ${fmtBytes(info.expandedImageBytes)}，超过文档总上限 ${fmtBytes(maxDocBytes)}`);
  }
  return { ok: true, ...info };
}
