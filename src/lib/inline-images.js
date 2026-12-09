// 报告内联图片（data URI）解析、校验与剥离。
//
// 安全边界：
// - 仅接受 data:<mime>;base64,<payload>，MIME 限 png/jpeg/webp/gif；
// - 解码文件头魔数必须与声明 MIME 一致，拒绝 MIME 伪造；
// - 单张按解码后字节数、文档按完整 Markdown（含 front matter）UTF-8 字节数、
//   按实际出现次数累计的展开图片 URI 总体积三重约束；
// - 只识别 Markdown 解析器产出的图片 token 与原文中真实书写的 <img>（含跨行标签），
//   代码围栏/行内代码/缩进代码保持原样；
// - 检查实例允许 data: 候选进入 token，便于把非法或超限图片也识别出来。
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';
import { parseFrontMatterSafe } from './front-matter.js';

export const ALLOWED_IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const INLINE_IMAGE_DEFAULTS = Object.freeze({ maxImageKB: 1024, maxDocKB: 5120, enabled: true });
export const INLINE_IMAGE_LIMITS = Object.freeze({ imageMinKB: 64, imageMaxKB: 10240, docMinKB: 256, docMaxKB: 15360 });

const REF_DEF_RE = /^\s{0,3}\[([^\]]+)\]:\s*<?([^\s>]+)>?(?:\s+["'(].*)?\s*$/i;

function createInspector() {
  const md = new MarkdownIt({ html: true, linkify: false, typographer: false, breaks: false });
  md.use(footnote);
  // 默认 validateLink 会拒绝非白名单 data:，这里放宽为“全部 data: 都进入 token”，
  // 使检查器能发现非法/超限候选；是否允许渲染由后续校验决定。
  const original = md.validateLink.bind(md);
  md.validateLink = (url) => (/^data:/i.test(String(url || '')) ? true : original(url));
  return md;
}

export function decodeHtmlEntities(value) {
  return String(value ?? '').replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi, (all, body) => {
    const lower = body.toLowerCase();
    if (lower[0] === '#') {
      const hex = lower[1] === 'x';
      const code = Number.parseInt(lower.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return all; }
      }
      return all;
    }
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', colon: ':', sol: '/', tab: '\t', newline: '\n' };
    return Object.prototype.hasOwnProperty.call(named, lower) ? named[lower] : all;
  });
}

// 浏览器会忽略 src 中的 ASCII 控制字符；检查时同样先剥离，避免控制字符绕过 ^data: 判断。
export function normalizeImageSrc(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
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

function imageFromSrc(src, cache) {
  const text = String(src ?? '');
  if (!/^data:/i.test(normalizeImageSrc(text))) return { isData: false, src: text };
  let parsed = cache?.get(text);
  if (!parsed) {
    parsed = parseDataImageUri(text);
    cache?.set(text, parsed);
  }
  return {
    isData: true, src: text, parsed, ok: parsed.ok,
    ...(parsed.ok ? { mime: parsed.mime, bytes: parsed.bytes, uriBytes: parsed.uriBytes } : { code: parsed.code, message: parsed.message }),
  };
}

// 直接扫描原文中的 <img ...>，而不是只依赖 html_block/html_inline token：
// markdown-it 不会把跨行书写的 <img\n ...\n> 识别为 HTML token，但渲染时仍可能作为
// 原始 HTML 出现在输出中。扫描时跳过围栏/缩进/行内代码，并正确处理引号内的 >、
// data-src 之类相似属性名、HTML 实体与大小写。
function rawHtmlImageSrcs(body) {
  const code = codeRanges(body);
  const out = [];
  let ci = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '<') continue;
    while (ci < code.length && code[ci][1] <= i) ci++;
    if (code[ci] && i >= code[ci][0]) { i = code[ci][1] - 1; continue; }
    if (body.slice(i, i + 4).toLowerCase() !== '<img') continue;
    if (/[A-Za-z0-9_-]/.test(body[i + 4] || '')) continue;
    // 反斜杠转义的 \<img 只是字面文本，不构成真实图片。
    let backslashes = 0;
    for (let k = i - 1; k >= 0 && body[k] === '\\'; k--) backslashes++;
    if (backslashes % 2 === 1) continue;
    const tag = findHtmlImgTag(body, i);
    if (!tag) continue;
    const src = htmlAttr(tag.tag, 'src');
    if (src !== null) {
      const normalized = normalizeImageSrc(src);
      if (/^data:/i.test(normalized)) out.push(normalized);
    }
    i = tag.end - 1;
  }
  return out;
}

function fencePairInfo(tokens) {
  const pairs = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'fence') continue;
    const info = (t.info || '').trim().split(/\s+/)[0].toLowerCase();
    const next = tokens[i + 1];
    const nextInfo = next && next.type === 'fence' ? (next.info || '').trim().split(/\s+/)[0].toLowerCase() : '';
    if (info === 'en' && nextInfo === 'zh') { pairs.add(i); pairs.add(i + 1); }
  }
  return pairs;
}

// add(src) 返回 true 表示已足够（非后台入口只需判断是否存在图片），立即停止遍历。
function walkTokenImages(tokens, add, md, depth = 0) {
  const paired = fencePairInfo(tokens);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'image') {
      const src = token.attrGet('src');
      if (/^data:/i.test(normalizeImageSrc(src)) && add(src, { kind: 'markdown' })) return true;
    } else if (token.type === 'fence' && paired.has(i) && depth < 8) {
      // en/zh 围栏内按普通 Markdown 渲染，图片同样真实可见，需要展开检查。
      for (const inner of [token.content, tokens[i + 1].content]) {
        const innerTokens = md.parse(String(inner || ''), {});
        if (walkTokenImages(innerTokens, add, md, depth + 1)) return true;
      }
      if ((token.info || '').trim().split(/\s+/)[0].toLowerCase() === 'en') i++;
    } else if (token.children && token.children.length) {
      if (walkTokenImages(token.children, add, md, depth)) return true;
    }
  }
  return false;
}

function resultError(code, message) {
  return { ok: false, code, message };
}

function fmtBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${Math.max(0, Math.round(n / 1024))} KB`;
}

/**
 * 检查 Markdown 中的内联图片，返回图片出现列表与体积统计。
 * 引用式定义的 data URI 若已被某个图片 token 使用，只按实际出现次数计费，
 * 避免重复计算定义行本身；未被引用的定义仍占用存储，计入展开体积。
 * 同一 URI 的格式/字节数按 URI 缓存复用，不随引用次数重复解码 base64。
 * firstOnly 为真时找到第一张实际图片就返回，供入口隔离快速拒绝。
 */
export function inspectMarkdownInlineImages(markdown, { md = null, firstOnly = false } = {}) {
  const source = String(markdown || '');
  // 与 renderMarkdown 共用 front matter 提取与解析失败回退；docBytes 仍按完整原文计算。
  const { content: body } = parseFrontMatterSafe(source);
  const parser = md || createInspector();
  const env = {};
  const tokens = parser.parse(body, env);
  const srcs = [];
  walkTokenImages(tokens, (src) => {
    srcs.push(src);
    return firstOnly;
  }, parser);
  // 原始 HTML 单独按原文扫描，覆盖 markdown-it 未识别为 token 的跨行 <img>。
  if (!(firstOnly && srcs.length)) {
    for (const src of rawHtmlImageSrcs(body)) srcs.push(src);
  }
  if (firstOnly && srcs.length) {
    return {
      hasImages: true, hasInlineImages: true, total: 1, images: [], references: [],
      docBytes: Buffer.byteLength(source, 'utf8'), expandedImageBytes: 0,
    };
  }
  // 用解析器实际登记的引用定义，代码围栏或行内代码里的相似文本不会被误当作定义。
  const defs = Object.entries(env.references || {})
    .map(([label, ref]) => ({ label, uri: ref && ref.href }))
    .filter((def) => def.uri && /^data:/i.test(def.uri));
  const usedUris = new Set(srcs);
  const unusedDefs = defs.filter((def) => !usedUris.has(def.uri));
  const cache = new Map();
  const images = [...srcs.map((src) => imageFromSrc(src, cache)), ...unusedDefs.map((def) => imageFromSrc(def.uri, cache))];
  let expandedImageBytes = 0;
  for (const item of images) expandedImageBytes += imageFromSrc(item.src, cache).uriBytes || Buffer.byteLength(item.src, 'utf8');
  return {
    hasImages: images.length > 0,
    hasInlineImages: images.length > 0,
    total: images.length,
    images,
    references: defs,
    docBytes: Buffer.byteLength(source, 'utf8'),
    expandedImageBytes,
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
  const info = inspectMarkdownInlineImages(markdown);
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
  if (info.expandedImageBytes > maxDocBytes) {
    return resultError('expanded_images_too_large', `内联图片共出现 ${info.images.length} 次，展开后 ${fmtBytes(info.expandedImageBytes)}，超过文档总上限 ${fmtBytes(maxDocBytes)}`);
  }
  return { ok: true, ...info };
}

// ---------- 剥离旧版本中的遗留内联图片 ----------
// 只在恢复/补充脱敏确需生成正文版本时使用：保留替代文字、普通链接与代码示例。
// 代码范围来自 markdown-it 的 fence/code_block token（含缩进代码），不靠逐行猜测。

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

function rangeEndAt(ranges, state, pos) {
  while (state.i < ranges.length && ranges[state.i][1] <= pos) state.i++;
  const r = ranges[state.i];
  return r && pos >= r[0] ? r[1] : -1;
}

function codeRanges(body) {
  const parser = createInspector();
  const tokens = parser.parse(body, {});
  const paired = fencePairInfo(tokens);
  const starts = [0];
  for (let i = 0; i < body.length; i++) if (body.charCodeAt(i) === 10) starts.push(i + 1);
  const ranges = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.map) continue;
    if (t.type === 'code_block' || (t.type === 'fence' && !paired.has(i))) {
      ranges.push([starts[t.map[0]] ?? 0, starts[t.map[1]] ?? body.length]);
    }
  }
  const merged = mergeRanges(ranges);
  const checker = { i: 0 };
  // 行内代码同样保留原样。
  for (let line = 0; line < starts.length; line++) {
    const start = starts[line];
    const end = line + 1 < starts.length ? starts[line + 1] : body.length;
    if (rangeEndAt(merged, checker, start) >= 0) continue;
    const text = body.slice(start, end);
    const re = /(`+)([\s\S]*?)\1/g;
    let m;
    while ((m = re.exec(text)) !== null) ranges.push([start + m.index, start + m.index + m[0].length]);
  }
  return mergeRanges(ranges);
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

// 解析 pos 处的 `![alt](...)` / `![alt][label]` / `![alt]`；只用于剥离，不参与决定是否存在图片。
function parseMarkdownImageAt(text, pos) {
  let i = pos + 2;
  let depth = 0;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '[') depth++;
    else if (c === ']') {
      if (depth === 0) { i++; break; }
      depth--;
    }
  }
  if (i > text.length || text[i - 1] !== ']') return null;
  const alt = text.slice(pos + 2, i - 1);
  if (text[i] === '(') {
    const close = findClosingParen(text, i);
    if (close < 0) return null;
    let target = text.slice(i + 1, close).trim();
    if (target.startsWith('<')) {
      const gt = target.indexOf('>');
      if (gt > 0) target = target.slice(1, gt);
    } else {
      target = target.split(/\s+/)[0];
    }
    return { end: close + 1, alt, target: normalizeImageSrc(target), ref: null };
  }
  if (text[i] === '[') {
    const close = text.indexOf(']', i + 1);
    if (close < 0) return null;
    const label = text.slice(i + 1, close).trim();
    return { end: close + 1, alt, target: null, ref: (label || alt).trim().toLowerCase() };
  }
  return { end: i, alt, target: null, ref: alt.trim().toLowerCase() };
}

function htmlAttr(tag, name) {
  const wanted = name.toLowerCase();
  let i = 4;
  while (i < tag.length) {
    while (i < tag.length && /[\s/]/.test(tag[i])) i++;
    const start = i;
    while (i < tag.length && !/[\s=/>]/.test(tag[i])) i++;
    const key = tag.slice(start, i).toLowerCase();
    while (i < tag.length && /\s/.test(tag[i])) i++;
    let value = null;
    if (tag[i] === '=') {
      i++;
      while (i < tag.length && /\s/.test(tag[i])) i++;
      if (tag[i] === '"' || tag[i] === "'") {
        const q = tag[i++];
        const vs = i;
        while (i < tag.length && tag[i] !== q) i++;
        value = tag.slice(vs, i);
        if (tag[i] === q) i++;
      } else {
        const vs = i;
        while (i < tag.length && !/[\s>]/.test(tag[i])) i++;
        value = tag.slice(vs, i);
      }
    }
    if (key === wanted) return value === null ? '' : decodeHtmlEntities(value);
    if (tag[i] === '>') break;
  }
  return null;
}

// 找到 pos 处的真实 HTML <img ...> 结束位置（尊重引号内的 >，支持跨行）。
function findHtmlImgTag(text, pos) {
  if (text.slice(pos, pos + 4).toLowerCase() !== '<img' || /[A-Za-z0-9_-]/.test(text[pos + 4] || '')) return null;
  let quote = null;
  for (let i = pos + 4; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '>') return { end: i + 1, tag: text.slice(pos, i + 1) };
  }
  return null;
}

/**
 * 从正文中剥离 data 图片（用于资格为 0 的旧版本恢复/补充脱敏）。
 * 保留替代文字、普通链接与代码示例（围栏、缩进代码与行内代码均不改写）。
 * @returns {{content:string, stripped:number}}
 */
export function stripInlineImages(markdown) {
  const source = String(markdown || '');
  const { content: body } = parseFrontMatterSafe(source);
  const prefix = source.slice(0, source.length - body.length);
  const code = codeRanges(body);
  const checker = { i: 0 };
  const dataRefs = new Set();
  const edits = [];

  // 引用式定义：删除定义行（含换行），并记录 data 目标标签。
  const starts = [0];
  for (let i = 0; i < body.length; i++) if (body.charCodeAt(i) === 10) starts.push(i + 1);
  for (let line = 0; line < starts.length; line++) {
    const start = starts[line];
    const end = line + 1 < starts.length ? starts[line + 1] : body.length;
    if (rangeEndAt(code, checker, start) >= 0) continue;
    const m = REF_DEF_RE.exec(body.slice(start, end));
    if (m && /^data:/i.test(m[2])) {
      dataRefs.add(m[1].trim().toLowerCase());
      edits.push([start, end, '']);
    }
  }

  let stripped = dataRefs.size;
  let ri = 0;
  const protectedEnd = (pos) => {
    while (ri < code.length && code[ri][1] <= pos) ri++;
    const r = code[ri];
    return r && pos >= r[0] ? r[1] : -1;
  };
  for (let i = 0; i < body.length;) {
    const skip = protectedEnd(i);
    if (skip >= 0) { i = skip; continue; }
    if (body[i] === '!' && body[i + 1] === '[') {
      const img = parseMarkdownImageAt(body, i);
      if (img && ((img.target && /^data:/i.test(img.target)) || (img.ref && dataRefs.has(img.ref)))) {
        edits.push([i, img.end, img.alt]);
        stripped++;
        i = img.end;
        continue;
      }
      i = img && img.end > i ? img.end : i + 1;
      continue;
    }
    if (body[i] === '<' && body.slice(i, i + 4).toLowerCase() === '<img') {
      const tag = findHtmlImgTag(body, i);
      if (tag) {
        const src = htmlAttr(tag.tag, 'src');
        if (src !== null && /^data:/i.test(normalizeImageSrc(src))) {
          // 保留替代文字，避免派生版本丢失图片说明。
          const alt = htmlAttr(tag.tag, 'alt');
          edits.push([i, tag.end, alt || '']);
          stripped++;
        }
        i = tag.end;
        continue;
      }
    }
    // 普通引用式链接若指向 data 定义，保留可读文字（data 链接本就不可用），避免留下悬空引用。
    if (body[i] === '[' && body[i - 1] !== '!') {
      const close = body.indexOf(']', i + 1);
      if (close > i && body[close + 1] === '[') {
        const labelClose = body.indexOf(']', close + 2);
        if (labelClose > close) {
          const label = body.slice(close + 2, labelClose).trim().toLowerCase();
          if (dataRefs.has(label)) {
            edits.push([i, labelClose + 1, body.slice(i + 1, close)]);
            i = labelClose + 1;
            continue;
          }
        }
      }
    }
    i++;
  }

  edits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let out = '';
  let cursor = 0;
  for (const [start, end, text] of edits) {
    if (start < cursor) continue;
    out += body.slice(cursor, start) + text;
    cursor = end;
  }
  out += body.slice(cursor);
  return { content: prefix + out, stripped, strippedImages: stripped };
}

/**
 * 扫描原文中合法 data 图片的载荷区间，供敏感信息扫描屏蔽。
 * 仅保护通过 MIME/魔数校验的真实图片，避免把正文或代码里的 data: 文本当作保护区。
 */
export function inlineImageProtectedRanges(text) {
  const src = String(text || '');
  const ranges = [];
  const re = /;base64,/gi;
  let m;
  while ((m = re.exec(src)) !== null) {
    // 从 ;base64, 向前识别 MIME 与 data: 前缀，兼容 HTML 实体混淆（如 &#100;ata:）。
    const before = src.slice(Math.max(0, m.index - 80), m.index);
    const mimeMatch = /([a-z0-9.+-]+\/[a-z0-9.+-]+)$/i.exec(before);
    if (!mimeMatch) continue;
    const mimeStart = m.index - mimeMatch[1].length;
    let start = -1;
    if (src.slice(Math.max(0, mimeStart - 5), mimeStart).toLowerCase() === 'data:') start = mimeStart - 5;
    else {
      const tail = src.slice(Math.max(0, mimeStart - 24), mimeStart);
      const scheme = /(?:&#\d+;|&#x[0-9a-f]+;|&[a-z]+;)ata:$/i.exec(tail);
      if (scheme) start = mimeStart - scheme[0].length;
    }
    if (start < 0) continue;
    let i = m.index + m[0].length;
    let lastBase64 = i;
    while (i < src.length) {
      const c = src[i];
      if (/[A-Za-z0-9+/=]/.test(c)) { i++; lastBase64 = i; continue; }
      if (c === ' ' || c === '\t') { i++; continue; }
      // 折行 base64：只有下一行整体都是 base64 字符才继续，避免把后续正文吞进保护区。
      if (c === '\n' || c === '\r') {
        let j = i;
        while (j < src.length && /[\r\n \t]/.test(src[j])) j++;
        let k = j;
        while (k < src.length && /[A-Za-z0-9+/=]/.test(src[k])) k++;
        if (k > j && (k === src.length || /[\r\n]/.test(src[k]))) {
          i = k;
          lastBase64 = k;
          continue;
        }
      }
      break;
    }
    if (lastBase64 > m.index) {
      const parsed = parseDataImageUri(decodeHtmlEntities(src.slice(start, lastBase64)));
      if (parsed.ok) ranges.push([start, lastBase64]);
    }
    re.lastIndex = Math.max(re.lastIndex, lastBase64);
  }
  return ranges;
}

/** 判断区间是否与任一保护区间相交。 */
export function intersectsRanges(start, end, ranges) {
  for (const [a, b] of ranges) if (start < b && end > a) return true;
  return false;
}
