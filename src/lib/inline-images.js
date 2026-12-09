// 报告内联图片（data URI）解析、校验与剥离。
//
// 安全边界：
// - 仅接受 data:<mime>;base64,<payload>，MIME 限 png/jpeg/webp/gif；
// - 解码文件头魔数必须与声明 MIME 一致，拒绝 MIME 伪造；
// - 单张按解码后字节数、文档按完整 Markdown（含 front matter）UTF-8 字节数、
//   按实际出现次数累计的展开图片 URI 总体积三重约束；
// - 图片识别统一来自 Markdown 解析结果：image token 与 html_block/html_inline token，
//   原始 HTML 再用与渲染消毒器相同的 sanitize-html 解析属性，代码围栏/行内代码保持原样；
// - 检查实例允许 data: 候选进入 token，便于把非法或超限图片也识别出来。
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';
import sanitizeHtml from 'sanitize-html';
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
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', colon: ':', sol: '/', tab: '\t', newline: '\n' };
    return Object.prototype.hasOwnProperty.call(named, lower) ? named[lower] : all;
  });
}

// 浏览器会忽略 src 中的 ASCII 控制字符；检查时同样先剥离，避免控制字符绕过 ^data: 判断。
export function normalizeImageSrc(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

// 廉价前缀判断：避免对每个图片 token 的完整 data URI 重复执行正则与内存分配。
function isDataImageSrc(value) {
  return /^[\s\u0000-\u001f\u007f]*data:/i.test(String(value ?? ''));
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

// 用与渲染消毒器一致的 HTML 解析识别真实 <img src>：注释会被丢弃，
// 实体（含省略分号的数字字符引用）与引号/无引号属性按 HTML 规则解析。
function extractHtmlImageSrcs(text) {
  const srcs = [];
  sanitizeHtml(text, {
    allowedTags: ['img'],
    allowedAttributes: { img: ['src'] },
    allowedSchemes: ['http', 'https', 'data'],
    allowedSchemesAppliedToAttributes: ['src'],
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    transformTags: {
      img: (tagName, attribs) => {
        if (attribs.src !== undefined) srcs.push(attribs.src);
        return { tagName, attribs: attribs.src !== undefined ? { src: attribs.src } : {} };
      },
    },
  });
  return srcs;
}

// 与消毒器无关的手工兜底：按 HTML 属性规则遍历真实标签，兼容跨行标签、
// 引号内的 >、data-src 等属性顺序，以及实体编码。仅在消毒器没有识别出图片时使用，
// 因此不会改变既有对注释/脚本等上下文的判定。
function manualHtmlImageSrcs(text) {
  const src = String(text ?? '');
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
    if (name === 'img') {
      const attrs = parseTagAttrs(src.slice(lt, end));
      if (attrs.src !== undefined) out.push(attrs.src);
      i = end;
      continue;
    }
    // script/style/textarea/title 是原始文本或 RCDATA，内部 <img 不会成为图片。
    if (name === 'script' || name === 'style' || name === 'textarea' || name === 'title') {
      const close = src.toLowerCase().indexOf(`</${name}`, end);
      i = close < 0 ? src.length : close;
      continue;
    }
    i = end;
  }
  return out;
}

function htmlImageSrcs(fragment) {
  const text = String(fragment ?? '');
  if (!/<img[\s/>]/i.test(text)) return [];
  const hasData = (list) => list.some((src) => /^data:/i.test(normalizeImageSrc(src)));
  // 同一片段内的重复图片是多次真实出现，必须保留重复项用于按次数计费；
  // 仅在消毒器没有识别出任何 data 图片时才回退到手工解析（跨行标签等）。
  const pick = (value) => {
    let found = [];
    try { found = extractHtmlImageSrcs(value); } catch { found = []; }
    if (hasData(found)) return found;
    const manual = manualHtmlImageSrcs(value);
    return hasData(manual) ? manual : found;
  };
  try {
    const srcs = pick(text);
    const decoded = decodeHtmlEntities(text);
    // 部分无分号数字字符引用（如 &#100ata:）由 HTML 解析器按浏览器规则解码；
    // 若消毒器未识别，再用同一实体规则复核一次。仅在解码没有引入新的 <img> 时使用，
    // 避免把正文里转义展示的 &lt;img&gt; 示例误判为真实图片；只补充此前未出现的 URI。
    if (decoded !== text) {
      const count = (s) => (s.match(/<img[\s/>]/gi) || []).length;
      if (count(decoded) === count(text)) {
        for (const src of pick(decoded)) {
          if (!srcs.includes(src)) srcs.push(src);
        }
      }
    }
    return srcs;
  } catch {
    try { return manualHtmlImageSrcs(text); } catch { return []; }
  }
}

// markdown-it 的 HTML open tag 语法：用于兜底识别渲染器视为 HTML、但未产出 html token 的多行标签。
// 无引号属性值不允许单引号，因此 `<img alt=a'b src=...>` 这类正文（渲染器按文本处理）不会被误判为图片。
const HTML_OPEN_TAG_RE = (() => {
  const attrValue = `(?:[^"'=<>\`\\x00-\\x20]+|'[^']*'|"[^"]*")`;
  const attribute = `(?:\\s+[a-zA-Z_:][a-zA-Z0-9:._-]*(?:\\s*=\\s*${attrValue})?)`;
  return new RegExp(`^<[A-Za-z][A-Za-z0-9-]*${attribute}*\\s*/?>$`);
})();

// 兜底扫描多行 <img>：只处理代码区间之外、且未被 html token 覆盖（避免重复计次）的真实标签。
function collectRawHtmlImageTags(body, skipRanges, coveredRanges) {
  const out = [];
  const inside = (ranges, pos) => ranges.some(([a, b]) => pos >= a && pos < b);
  let i = 0;
  while (i < body.length) {
    const lt = body.indexOf('<', i);
    if (lt < 0) break;
    if (inside(skipRanges, lt) || inside(coveredRanges, lt)) { i = lt + 1; continue; }
    if (body.startsWith('<!--', lt)) {
      const end = body.indexOf('-->', lt + 4);
      i = end < 0 ? body.length : end + 3;
      continue;
    }
    const match = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(body.slice(lt));
    if (!match) { i = lt + 1; continue; }
    const name = match[1].toLowerCase();
    const end = findTagEnd(body, lt + 1);
    if (end < 0) { i = lt + 1; continue; }
    // script/style/textarea/title 是原始文本或 RCDATA，内部 <img 不会成为图片。
    if (name === 'script' || name === 'style' || name === 'textarea' || name === 'title') {
      const close = body.toLowerCase().indexOf(`</${name}`, end);
      i = close < 0 ? body.length : close;
      continue;
    }
    if (name === 'img') {
      const tag = body.slice(lt, end);
      // 反斜杠转义的标签在 Markdown 中渲染为文本，不应计为图片。
      if (isEscaped(body, lt)) { i = lt + 1; continue; }
      // CommonMark 在空行或 ATX 标题处拆段，这些片段不会渲染为真实 <img>。
      if (/\n[ \t]*(?:\n|#)/.test(tag)) { i = lt + 1; continue; }
      if (tag.includes('\n') && HTML_OPEN_TAG_RE.test(tag)) {
        const attrs = parseTagAttrs(tag);
        out.push({ start: lt, end, src: attrs.src ?? '', alt: attrs.alt || '' });
      }
    }
    i = end;
  }
  return out;
}

// 从解析器登记的真实引用定义中取出 data 引用：不依赖 reference_definition token 的 meta 形状，
// 同时兼容解析器未保留该 token 的版本（按行补充），并覆盖引用块内的 `> [ref]: ...`。
function referenceTokenLabel(token) {
  const metaLabel = token.meta && token.meta.label;
  if (metaLabel) return normRef(metaLabel);
  const match = /^\s{0,3}(?:>\s*)*\[([^\]]+)\]:/.exec(String(token.content || ''));
  return match ? normRef(match[1]) : '';
}

// 解析器可能对引用目标做归一化（如百分号编码）；行内仍以原始 data: 标记为准。
function definitionLineHasData(line, href) {
  if (line.includes(href)) return true;
  return /^data:/i.test(href) && /\]:\s*(?:<)?data:/i.test(line);
}

function collectDataDefinitionRanges(tokens, body, starts, dataRefs, skipRanges, depth = 0) {
  const found = [];
  const covered = new Set();
  for (const token of tokens) {
    if (token.type !== 'reference_definition' || !token.map) continue;
    const start = starts[token.map[0]] ?? 0;
    const end = starts[token.map[1]] ?? body.length;
    const line = body.slice(start, end);
    const match = /^\s{0,3}(?:>\s*)*\[([^\]]+)\]:/.exec(line);
    const label = match ? normRef(match[1]) : referenceTokenLabel(token);
    const href = dataRefs.get(label);
    if (!href || covered.has(label) || !definitionLineHasData(line, href)) continue;
    covered.add(label);
    found.push({ start, end, label });
  }
  // 解析器未产出 reference_definition token 时，按行定位真实定义。
  const inside = (pos) => skipRanges.some(([a, b]) => pos >= a && pos < b);
  for (let li = 0; li < starts.length; li++) {
    if (inside(starts[li])) continue;
    const start = starts[li];
    const end = li + 1 < starts.length ? starts[li + 1] : body.length;
    const line = body.slice(start, end);
    const match = /^\s{0,3}(?:>\s*)*\[([^\]]+)\]:/.exec(line);
    if (!match) continue;
    const label = normRef(match[1]);
    const href = dataRefs.get(label);
    if (!href || covered.has(label) || !definitionLineHasData(line, href)) continue;
    covered.add(label);
    found.push({ start, end, label });
  }
  // 成对 en/zh 围栏内的局部引用定义与用法同样需要剥离/保护。
  if (depth < 8) {
    const paired = fencePairInfo(tokens);
    const parser = createInspector();
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.type !== 'fence' || !paired.has(i)) continue;
      for (const innerToken of [tokens[i], tokens[i + 1]]) {
        const inner = String(innerToken.content || '');
        const searchFrom = starts[innerToken.map[0]] ?? 0;
        const contentStart = body.indexOf(inner, searchFrom);
        if (contentStart < 0) continue;
        const innerTokens = parser.parse(inner, {});
        const innerStarts = lineStarts(inner);
        const innerSkip = blockSkipRanges(innerTokens, inner, innerStarts, { includeHtml: false });
        const innerEnv = {};
        parser.parse(inner, innerEnv);
        const innerMap = new Map(dataRefs);
        for (const [label, ref] of Object.entries(innerEnv.references || {})) {
          if (ref && /^data:/i.test(ref.href)) innerMap.set(normRef(label), ref.href);
        }
        const innerDefs = collectDataDefinitionRanges(innerTokens, inner, innerStarts, innerMap, innerSkip, depth + 1);
        for (const def of innerDefs) {
          found.push({ start: def.start + contentStart, end: def.end + contentStart, label: def.label });
        }
      }
      if ((t.info || '').trim().split(/\s+/)[0].toLowerCase() === 'en') i++;
    }
  }
  return found;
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
      if (add(src, { kind: 'markdown' })) return true;
    } else if (token.type === 'html_block' || token.type === 'html_inline') {
      for (const src of htmlImageSrcs(token.content)) {
        if (add(src, { kind: 'html' })) return true;
      }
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

function collectImageSources(markdown, { md = null, firstOnly = false, maxExpandedBytes = Infinity } = {}) {
  const source = String(markdown || '');
  // 与 renderMarkdown 共用 front matter 提取与解析失败回退；docBytes 仍按完整原文计算。
  const { content: body } = parseFrontMatterSafe(source);
  const parser = md || createInspector();
  const env = {};
  const tokens = parser.parse(body, env);
  const starts = lineStarts(body);
  const srcs = [];
  const cache = new Map();
  const dataCache = new Map();
  let stopped = false;
  let expandedImageBytes = 0;
  const addSrc = (src) => {
    if (stopped) return true;
    let isData = dataCache.get(src);
    if (isData === undefined) {
      isData = /^data:/i.test(normalizeImageSrc(src));
      dataCache.set(src, isData);
    }
    if (!isData) return false;
    let parsed = cache.get(src);
    if (!parsed) {
      parsed = parseDataImageUri(normalizeImageSrc(src));
      cache.set(src, parsed);
    }
    const uriBytes = parsed.ok ? (parsed.uriBytes || 0) : Buffer.byteLength(String(src), 'utf8');
    srcs.push(src);
    expandedImageBytes += uriBytes;
    if (firstOnly) { stopped = true; return true; }
    if (Number.isFinite(maxExpandedBytes) && expandedImageBytes > maxExpandedBytes) { stopped = true; return true; }
    return false;
  };
  walkTokenImages(tokens, addSrc, parser);
  // 多行 <img> 可能未被解析器产成 html token：在代码区间之外、且未被 html token 覆盖处兜底补扫。
  if (!stopped) {
    const covered = [];
    collectHtmlTokenRanges(tokens, body, starts, covered, { cursor: 0 });
    const codeRanges = blockSkipRanges(tokens, body, starts, { includeHtml: false });
    for (const img of collectRawHtmlImageTags(body, codeRanges, covered)) {
      if (addSrc(img.src)) break;
    }
  }
  // 用解析器实际登记的引用定义，代码围栏或行内代码里的相似文本不会被误当作定义。
  const defs = Object.entries(env.references || {})
    .map(([label, ref]) => ({ label, uri: ref && ref.href }))
    .filter((def) => def.uri && isDataImageSrc(def.uri));
  return { source, body, tokens, env, srcs, defs, stopped, cache, expandedImageBytes };
}

/**
 * 检查 Markdown 中的内联图片，返回图片出现列表与体积统计。
 * 引用式定义的 data URI 若已被某个图片 token 使用，只按实际出现次数计费，
 * 避免重复计算定义行本身；未被引用的定义仍占用存储，计入展开体积。
 * 同一原始 URI 的规范化、类型与字节数按 URI 缓存复用，不随引用次数重复解码 base64。
 * firstOnly 为真时找到第一张实际图片就返回，供入口隔离快速拒绝。
 */
export function inspectMarkdownInlineImages(markdown, { md = null, firstOnly = false, maxExpandedBytes = Infinity } = {}) {
  const { source, srcs, defs, stopped, cache: sourceCache } = collectImageSources(markdown, { md, firstOnly, maxExpandedBytes });
  if (firstOnly && stopped) {
    return {
      hasImages: true, hasInlineImages: true, total: 1, images: [], references: defs,
      docBytes: Buffer.byteLength(source, 'utf8'), expandedImageBytes: 0,
    };
  }
  const usedUris = new Set(srcs);
  const unusedDefs = defs.filter((def) => !usedUris.has(def.uri));
  const cache = sourceCache || new Map();
  const images = [];
  let expandedImageBytes = 0;
  let overflow = false;
  const addSrc = (raw) => {
    if (overflow) return;
    let parsed = cache.get(raw);
    if (!parsed) {
      parsed = parseDataImageUri(normalizeImageSrc(raw));
      cache.set(raw, parsed);
    }
    images.push({
      isData: true, src: raw, parsed, ok: parsed.ok,
      ...(parsed.ok ? { mime: parsed.mime, bytes: parsed.bytes, uriBytes: parsed.uriBytes } : { code: parsed.code, message: parsed.message }),
    });
    expandedImageBytes += parsed.uriBytes || Buffer.byteLength(String(raw), 'utf8');
    if (expandedImageBytes > maxExpandedBytes) overflow = true;
  };
  for (const raw of srcs) {
    addSrc(raw);
    if (overflow) break;
  }
  if (!overflow) {
    for (const def of unusedDefs) {
      addSrc(def.uri);
      if (overflow) break;
    }
  }
  const total = srcs.length + unusedDefs.length;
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

// ---------- 剥离旧版本中的遗留内联图片 ----------
// 只在恢复/补充脱敏确需生成正文版本时使用：保留替代文字、普通链接与代码示例。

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

function lineStarts(body) {
  const starts = [0];
  for (let i = 0; i < body.length; i++) if (body.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

// 行内代码同样保留原样；位置来自解析器实际产出的 code_inline token。
function collectInlineCodeRanges(tokens, body, starts, out, state, range = null) {
  for (const t of tokens) {
    if (t.type === 'code_inline') {
      const content = String(t.content || '');
      if (!content) continue;
      const from = range ? Math.max(range[0], state.cursor) : state.cursor;
      const to = range ? range[1] : body.length;
      const idx = body.indexOf(content, from);
      if (idx >= 0 && idx < to) {
        let start = idx;
        while (start > 0 && body[start - 1] === '`') start--;
        let end = idx + content.length;
        while (end < body.length && body[end] === '`') end++;
        state.cursor = end;
        out.push([start, end]);
      }
    } else if (t.type !== 'image' && t.children && t.children.length) {
      const childRange = t.map ? [starts[t.map[0]] ?? 0, starts[t.map[1]] ?? body.length] : range;
      collectInlineCodeRanges(t.children, body, starts, out, state, childRange);
    }
  }
}

// 代码块、行内代码与原始 HTML 块不参与 Markdown 图片扫描：前者是示例，后者不解析 Markdown。
function blockSkipRanges(tokens, body, starts, { includeHtml = true } = {}) {
  const paired = fencePairInfo(tokens);
  const ranges = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.map) continue;
    if (t.type === 'code_block' || (t.type === 'fence' && !paired.has(i)) || (includeHtml && t.type === 'html_block')) {
      ranges.push([starts[t.map[0]] ?? 0, starts[t.map[1]] ?? body.length]);
    }
  }
  const inlineCode = [];
  collectInlineCodeRanges(tokens, body, starts, inlineCode, { cursor: 0 });
  return mergeRanges([...ranges, ...inlineCode]);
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
    return { end: close + 1, alt, target: normalizeImageSrc(decodeHtmlEntities(target)), ref: null };
  }
  if (text[i] === '[') {
    const close = text.indexOf(']', i + 1);
    if (close < 0) return null;
    const label = text.slice(i + 1, close).trim();
    return { end: close + 1, alt, target: null, ref: normRef(label || alt) };
  }
  return { end: i, alt, target: null, ref: normRef(alt) };
}

function isEscaped(text, pos) {
  let n = 0;
  for (let i = pos - 1; i >= 0 && text[i] === '\\'; i--) n++;
  return n % 2 === 1;
}

function normRef(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function collectImageTokens(tokens, out, md, depth = 0) {
  const paired = fencePairInfo(tokens);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'image' && /^data:/i.test(normalizeImageSrc(t.attrGet('src')))) {
      out.push(t);
    } else if (t.type === 'fence' && paired.has(i) && depth < 8) {
      for (const inner of [t.content, tokens[i + 1].content]) {
        const innerTokens = md.parse(String(inner || ''), {});
        collectImageTokens(innerTokens, out, md, depth + 1);
      }
      if ((t.info || '').trim().split(/\s+/)[0].toLowerCase() === 'en') i++;
    } else if (t.children && t.children.length) {
      collectImageTokens(t.children, out, md, depth);
    }
  }
}

function imageMatchesToken(img, token, dataRefs = null) {
  const src = normalizeImageSrc(token.attrGet('src'));
  if (img.target) {
    if (img.target === src) return true;
    // 同一 data 目标可能因解析器归一化（如百分号编码）出现差异，按 data 前缀兜底，
    // 避免合法内联图片在剥离时漏网；非 data 目标仍要求逐字一致。
    return /^data:/i.test(img.target) && /^data:/i.test(src);
  }
  const label = normRef(img.ref);
  // 引用式图片的 label 由解析器解析后不保证保留在 token.meta；直接按已登记的 data 引用判断，
  // 同时确认该 token 的 src 确实解析为 data URI，避免把普通链接误当图片剥离。
  if (dataRefs && label && dataRefs.has(label) && /^data:/i.test(src)) return true;
  const tokenLabel = token.meta && normRef(token.meta.label);
  return Boolean(tokenLabel && label === tokenLabel);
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

function parseTagAttrs(tag) {
  const attrs = {};
  let i = 4;
  while (i < tag.length) {
    while (i < tag.length && /[\s/]/.test(tag[i])) i++;
    if (i >= tag.length || tag[i] === '>') break;
    const nameStart = i;
    while (i < tag.length && !/[\s=/>]/.test(tag[i])) i++;
    const name = tag.slice(nameStart, i).toLowerCase();
    while (i < tag.length && /\s/.test(tag[i])) i++;
    let value = '';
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
    if (!(name in attrs)) attrs[name] = decodeHtmlEntities(value);
  }
  return attrs;
}

// 仅在已由 sanitize-html 判定为真实 HTML 图片的片段上执行：按 HTML 属性规则移除 data 图片，
// 保留 alt 文本；注释与代码中的相似文本不会被当作标签。
function stripHtmlDataImages(text) {
  const src = String(text ?? '');
  let out = '';
  let cursor = 0;
  let stripped = 0;
  let i = 0;
  while (i < src.length) {
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (src[i] !== '<' || src.slice(i, i + 4).toLowerCase() !== '<img' || /[A-Za-z0-9_-]/.test(src[i + 4] || '')) {
      i++;
      continue;
    }
    const end = findTagEnd(src, i + 4);
    if (end < 0) { i++; continue; }
    const attrs = parseTagAttrs(src.slice(i, end));
    if (/^data:/i.test(normalizeImageSrc(attrs.src))) {
      out += src.slice(cursor, i) + (attrs.alt || '');
      cursor = end;
      stripped++;
    }
    i = end;
  }
  out += src.slice(cursor);
  return { content: out, stripped };
}

function indexOfOutsideCodeRanges(text, needle, from, to, codeRanges) {
  let idx = text.indexOf(needle, from);
  while (idx >= 0 && (to === undefined || idx < to)) {
    if (!(codeRanges || []).some(([a, b]) => idx >= a && idx < b)) return idx;
    idx = text.indexOf(needle, idx + 1);
  }
  return -1;
}

function collectHtmlStripEdits(tokens, body, starts, edits, state, range = null, depth = 0) {
  const paired = fencePairInfo(tokens);
  const parser = createInspector();
  const codeRanges = blockSkipRanges(tokens, body, starts, { includeHtml: false });
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'html_block' || t.type === 'html_inline') {
      const content = String(t.content || '');
      if (htmlImageSrcs(content).some((src) => /^data:/i.test(normalizeImageSrc(src)))) {
        if (t.map) {
          const start = starts[t.map[0]] ?? 0;
          const end = starts[t.map[1]] ?? body.length;
          const segment = body.slice(start, end);
          const stripped = stripHtmlDataImages(segment);
          if (stripped.stripped) {
            state.stripped += stripped.stripped;
            edits.push([start, end, stripped.content]);
          }
        } else {
          // html_inline 没有自身行号，只在所属 inline token 的源码范围内查找，避免命中代码示例。
          const from = range ? Math.max(range[0], state.cursor) : state.cursor;
          const to = range ? range[1] : body.length;
          const idx = indexOfOutsideCodeRanges(body, content, from, to, codeRanges);
          if (idx >= 0 && idx < to) {
            state.cursor = idx + content.length;
            const stripped = stripHtmlDataImages(content);
            if (stripped.stripped) {
              state.stripped += stripped.stripped;
              edits.push([idx, idx + content.length, stripped.content]);
            }
          }
        }
      }
    } else if (t.type === 'fence' && paired.has(i) && depth < 8) {
      const fenceEnd = starts[tokens[i + 1].map[1]] ?? body.length;
      for (const innerToken of [tokens[i], tokens[i + 1]]) {
        const inner = String(innerToken.content || '');
        const searchFrom = starts[innerToken.map[0]] ?? 0;
        const contentStart = body.indexOf(inner, searchFrom);
        if (contentStart < 0) continue;
        const innerTokens = parser.parse(inner, {});
        const innerStarts = lineStarts(inner);
        const innerState = { cursor: 0, stripped: 0 };
        const before = edits.length;
        collectHtmlStripEdits(innerTokens, inner, innerStarts, edits, innerState, null, depth + 1);
        for (let j = before; j < edits.length; j++) {
          edits[j][0] += contentStart;
          edits[j][1] += contentStart;
        }
        state.stripped += innerState.stripped;
      }
      state.cursor = Math.max(state.cursor, fenceEnd);
      if ((t.info || '').trim().split(/\s+/)[0].toLowerCase() === 'en') i++;
    } else if (t.type !== 'image' && t.children && t.children.length) {
      const childRange = t.map ? [starts[t.map[0]] ?? 0, starts[t.map[1]] ?? body.length] : range;
      collectHtmlStripEdits(t.children, body, starts, edits, state, childRange, depth);
    }
  }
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
  const parser = createInspector();
  const env = {};
  const tokens = parser.parse(body, env);
  const starts = lineStarts(body);
  const edits = [];
  const dataRefs = new Map();
  for (const [label, ref] of Object.entries(env.references || {})) {
    if (ref && /^data:/i.test(ref.href)) dataRefs.set(normRef(label), ref.href);
  }
  const pairedForRefs = fencePairInfo(tokens);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'fence' || !pairedForRefs.has(i)) continue;
    for (const innerToken of [tokens[i], tokens[i + 1]]) {
      const inner = String(innerToken.content || '');
      const innerEnv = {};
      parser.parse(inner, innerEnv);
      for (const [label, ref] of Object.entries(innerEnv.references || {})) {
        if (ref && /^data:/i.test(ref.href)) dataRefs.set(normRef(label), ref.href);
      }
    }
    if ((t.info || '').trim().split(/\s+/)[0].toLowerCase() === 'en') i++;
  }

  // 引用式定义：直接使用解析器登记的 token.map，覆盖引用块内的 `> [ref]: ...`；
  // 解析器未保留 reference_definition token 时按行补充，且不依赖 token.meta 的形状。
  const skipWithHtml = blockSkipRanges(tokens, body, starts);
  const defs = collectDataDefinitionRanges(tokens, body, starts, dataRefs, skipWithHtml);
  const defRanges = [];
  for (const def of defs) {
    defRanges.push([def.start, def.end]);
    edits.push([def.start, def.end, '']);
  }
  // 定义行内的 `[r]` 会被下面的快捷引用逻辑误认为一次链接用法；跳过整段定义，
  // 否则较小的替换会先于整行删除生效，遗留 `: data:...` 载荷。
  const sortedDefRanges = mergeRanges(defRanges.map(([a, b]) => [a, b]));
  const defChecker = { i: 0 };

  // 原始 HTML 图片：由 html_block/html_inline token 定位，保留 alt。
  const htmlState = { cursor: 0, stripped: 0 };
  collectHtmlStripEdits(tokens, body, starts, edits, htmlState);

  // 多行 <img> 未被解析器产成 html token 时兜底剥离（代码与引用定义区间除外）。
  const coveredHtml = [];
  collectHtmlTokenRanges(tokens, body, starts, coveredHtml, { cursor: 0 });
  const codeOnly = blockSkipRanges(tokens, body, starts, { includeHtml: false });
  const blockedForRaw = mergeRanges([
    ...codeOnly.map(([a, b]) => [a, b]),
    ...defRanges.map(([a, b]) => [a, b]),
  ]);
  let stripped = defs.length + htmlState.stripped;
  for (const img of collectRawHtmlImageTags(body, blockedForRaw, coveredHtml)) {
    if (!/^data:/i.test(normalizeImageSrc(img.src))) continue;
    // 已被 token 编辑覆盖则跳过，避免同一张图片重复计次。
    if (edits.some(([start, end]) => img.start < end && img.end > start)) continue;
    edits.push([img.start, img.end, img.alt]);
    stripped++;
  }

  // Markdown 图片与指向 data 定义的普通引用链接。
  const imageTokens = [];
  collectImageTokens(tokens, imageTokens, parser);
  const skip = skipWithHtml;
  const checker = { i: 0 };
  let imgIndex = 0;
  const dataLabels = new Set(dataRefs.keys());
  for (let i = 0; i < body.length;) {
    const defEnd = rangeEndAt(sortedDefRanges, defChecker, i);
    if (defEnd >= 0) { i = defEnd; continue; }
    const protectedEnd = rangeEndAt(skip, checker, i);
    if (protectedEnd >= 0) { i = protectedEnd; continue; }
    if (body[i] === '!' && body[i + 1] === '[' && !isEscaped(body, i)) {
      const img = parseMarkdownImageAt(body, i);
      if (img) {
        const expected = imageTokens[imgIndex];
        if (expected && imageMatchesToken(img, expected, dataLabels)) {
          edits.push([i, img.end, img.alt]);
          stripped++;
          imgIndex++;
        }
        i = img.end;
        continue;
      }
    }
    if (body[i] === '[' && body[i - 1] !== '!' && !isEscaped(body, i)) {
      const close = body.indexOf(']', i + 1);
      if (close > i) {
        const text = body.slice(i + 1, close);
        if (body[close + 1] === '[') {
          const labelClose = body.indexOf(']', close + 2);
          if (labelClose > close) {
            const rawLabel = body.slice(close + 2, labelClose).trim();
            const label = normRef(rawLabel || text);
            if (dataRefs.has(label)) {
              edits.push([i, labelClose + 1, text]);
              i = labelClose + 1;
              continue;
            }
          }
        } else if (body[close + 1] !== '(' && dataRefs.has(normRef(text))) {
          // 快捷引用 [label]：删除 data 定义后保留可读文字，避免留下悬空引用。
          edits.push([i, close + 1, text]);
          i = close + 1;
          continue;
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

// 在片段中按已知载荷精确定位 `;base64,` 之后的载荷区间，允许 base64 折行空白。
function locatePayloadInSegment(segment, payload) {
  const idx = /;base64,/i.exec(segment);
  if (!idx || !payload) return null;
  let i = idx.index + idx[0].length;
  let pi = 0;
  let end = -1;
  while (i < segment.length && pi < payload.length) {
    const c = segment[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c !== payload[pi]) return null;
    pi++;
    i++;
    end = i;
  }
  return pi === payload.length ? [idx.index + idx[0].length, end] : null;
}

function findAttrRange(tag, name) {
  const wanted = name.toLowerCase();
  let i = 4;
  while (i < tag.length) {
    while (i < tag.length && /[\s/]/.test(tag[i])) i++;
    if (i >= tag.length || tag[i] === '>') break;
    const nameStart = i;
    while (i < tag.length && !/[\s=/>]/.test(tag[i])) i++;
    const key = tag.slice(nameStart, i).toLowerCase();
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
    if (key === wanted) return vs >= 0 ? [vs, ve] : null;
  }
  return null;
}

function htmlPayloadRanges(text, base) {
  const src = String(text ?? '');
  const ranges = [];
  let i = 0;
  while (i < src.length) {
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (src[i] !== '<' || src.slice(i, i + 4).toLowerCase() !== '<img' || /[A-Za-z0-9_-]/.test(src[i + 4] || '')) {
      i++;
      continue;
    }
    const end = findTagEnd(src, i + 4);
    if (end < 0) { i++; continue; }
    const tag = src.slice(i, end);
    const attr = findAttrRange(tag, 'src');
    if (attr) {
      const raw = tag.slice(attr[0], attr[1]);
      const decoded = decodeHtmlEntities(raw);
      const parsed = parseDataImageUri(normalizeImageSrc(decoded));
      if (parsed.ok) {
        // 兼容把分隔符中的逗号写成字符实体（如 &#44;）的合法图片：按解码后的分隔符定位原始起始偏移。
        const sep = /;base64\s*(?:,|&#0*44;?|&#x0*2c;?|&comma;?)/i.exec(raw);
        if (sep) {
          const start = sep.index + sep[0].length;
          ranges.push([base + i + attr[0] + start, base + i + attr[0] + raw.length]);
        } else {
          // 兜底：保护整个属性值，避免载荷进入扫描。
          ranges.push([base + i + attr[0], base + i + attr[1]]);
        }
      }
    }
    i = end;
  }
  return ranges;
}

function collectHtmlTokenRanges(tokens, body, starts, out, state, range = null, depth = 0) {
  const paired = fencePairInfo(tokens);
  const parser = createInspector();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'html_block' || t.type === 'html_inline') {
      if (t.map) {
        out.push([starts[t.map[0]] ?? 0, starts[t.map[1]] ?? body.length]);
      } else {
        const content = String(t.content || '');
        const from = range ? Math.max(range[0], state.cursor) : state.cursor;
        const to = range ? range[1] : body.length;
        const idx = body.indexOf(content, from);
        if (idx >= 0 && idx < to) {
          state.cursor = idx + content.length;
          out.push([idx, idx + content.length]);
        }
      }
    } else if (t.type === 'fence' && paired.has(i) && depth < 8) {
      const fenceEnd = starts[tokens[i + 1].map[1]] ?? body.length;
      for (const innerToken of [tokens[i], tokens[i + 1]]) {
        const inner = String(innerToken.content || '');
        const searchFrom = starts[innerToken.map[0]] ?? 0;
        const contentStart = body.indexOf(inner, searchFrom);
        if (contentStart < 0) continue;
        const innerTokens = parser.parse(inner, {});
        const innerStarts = lineStarts(inner);
        const innerState = { cursor: 0 };
        const before = out.length;
        collectHtmlTokenRanges(innerTokens, inner, innerStarts, out, innerState, null, depth + 1);
        for (let j = before; j < out.length; j++) {
          out[j][0] += contentStart;
          out[j][1] += contentStart;
        }
      }
      state.cursor = Math.max(state.cursor, fenceEnd);
      if ((t.info || '').trim().split(/\s+/)[0].toLowerCase() === 'en') i++;
    } else if (t.type !== 'image' && t.children && t.children.length) {
      const childRange = t.map ? [starts[t.map[0]] ?? 0, starts[t.map[1]] ?? body.length] : range;
      collectHtmlTokenRanges(t.children, body, starts, out, state, childRange, depth);
    }
  }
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
  const parser = createInspector();
  const env = {};
  const tokens = parser.parse(body, env);
  const starts = lineStarts(body);
  const ranges = [];
  const dataRefs = new Map();
  for (const [label, ref] of Object.entries(env.references || {})) {
    if (ref && /^data:/i.test(ref.href)) dataRefs.set(normRef(label), ref.href);
  }
  const pairedForRefs = fencePairInfo(tokens);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'fence' || !pairedForRefs.has(i)) continue;
    for (const innerToken of [tokens[i], tokens[i + 1]]) {
      const inner = String(innerToken.content || '');
      const innerEnv = {};
      parser.parse(inner, innerEnv);
      for (const [label, ref] of Object.entries(innerEnv.references || {})) {
        if (ref && /^data:/i.test(ref.href)) dataRefs.set(normRef(label), ref.href);
      }
    }
    if ((t.info || '').trim().split(/\s+/)[0].toLowerCase() === 'en') i++;
  }

  // Markdown 图片：只按实际 image token 定位，代码块与 HTML 块不参与。
  const imageTokens = [];
  collectImageTokens(tokens, imageTokens, parser);
  const skip = blockSkipRanges(tokens, body, starts);
  const checker = { i: 0 };
  let imgIndex = 0;
  const dataLabels = new Set(dataRefs.keys());
  for (let i = 0; i < body.length;) {
    const protectedEnd = rangeEndAt(skip, checker, i);
    if (protectedEnd >= 0) { i = protectedEnd; continue; }
    if (body[i] === '!' && body[i + 1] === '[' && !isEscaped(body, i)) {
      const img = parseMarkdownImageAt(body, i);
      if (img) {
        const expected = imageTokens[imgIndex];
        if (expected && imageMatchesToken(img, expected, dataLabels)) {
          imgIndex++;
          if (img.target && parseDataImageUri(normalizeImageSrc(img.target)).ok) {
            const payload = base64Payload(img.target);
            const loc = locatePayloadInSegment(body.slice(i, img.end), payload);
            if (loc) ranges.push([i + loc[0], i + loc[1]]);
          }
        }
        i = img.end;
        continue;
      }
    }
    i++;
  }

  // 引用定义：覆盖引用块内的定义，无论是否被引用都保护其真实 data 图片载荷。
  for (const def of collectDataDefinitionRanges(tokens, body, starts, dataRefs, skip)) {
    const href = dataRefs.get(def.label);
    if (!parseDataImageUri(normalizeImageSrc(href)).ok) continue;
    const payload = base64Payload(href);
    const loc = locatePayloadInSegment(body.slice(def.start, def.end), payload);
    if (loc) ranges.push([def.start + loc[0], def.start + loc[1]]);
  }

  // 原始 HTML：只在 html_block/html_inline token 的真实范围内定位 <img src>。
  const htmlRanges = [];
  collectHtmlTokenRanges(tokens, body, starts, htmlRanges, { cursor: 0 });
  for (const [start, end] of htmlRanges) {
    ranges.push(...htmlPayloadRanges(body.slice(start, end), start));
  }

  return mergeRanges(ranges.map(([a, b]) => [a + prefix, b + prefix]));
}

// 把载荷区间向前扩展到完整 data URI（含 `data:` 前缀，实体编码时含实体起点）。
// 脱敏替换若触碰 URI 前缀同样会破坏图片，因此写回时按完整 URI 判定。
function expandDataUriStart(text, payloadStart) {
  const lower = text.toLowerCase();
  // 兼容把分隔符写成字符实体（如 &#44; / &#x2c; / &comma;）的合法图片。
  const sepRe = /;base64\s*(?:,|&#0*44;?|&#x0*2c;?|&comma;?)/gi;
  let sep = -1;
  let m;
  while ((m = sepRe.exec(lower)) !== null) {
    if (m.index <= payloadStart && payloadStart - m.index <= 32) { sep = m.index; break; }
    if (m.index > payloadStart) break;
  }
  if (sep < 0) {
    // 回退到字面量查找
    const idx = lower.lastIndexOf(';base64,', Math.max(0, payloadStart));
    if (idx >= 0 && payloadStart - idx <= 16) sep = idx;
  }
  if (sep < 0 || payloadStart - sep > 32) return payloadStart;
  const data = lower.lastIndexOf('data:', sep);
  if (data >= 0 && sep - data <= 128) return data;
  // 实体编码（如 &#100;ata:）在原文里没有字面 data:，回退到属性值/目标起点。
  let j = sep;
  while (j > 0 && !/[\s"'<(]/.test(text[j - 1]) && sep - j < 256) j--;
  return j;
}

/** 真实内联图片的完整 data URI 区间（用于阻止脱敏替换破坏图片前缀）。 */
export function inlineImageDataUriRanges(text) {
  const src = String(text ?? '');
  return inlineImageProtectedRanges(src).map(([start, end]) => [expandDataUriStart(src, start), end]);
}

/** 判断区间是否与任一保护区间相交。 */
export function intersectsRanges(start, end, ranges) {
  for (const [a, b] of ranges) if (start < b && end > a) return true;
  return false;
}
