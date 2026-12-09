// 报告内联图片（data URI）解析、校验与剥离。
//
// 安全边界：
// - 仅接受 data:<mime>;base64,<payload>，MIME 限 png/jpeg/webp/gif；
// - 解码文件头魔数必须与声明 MIME 一致，拒绝 MIME 伪造；
// - 单张按解码后字节数、文档按 Markdown UTF-8 字节数、按实际出现次数累计的
//   展开图片 URI 总体积三重约束；
// - 只识别 Markdown 图片 token 与原始 HTML <img>，代码围栏/行内代码保持原样；
// - 检查实例允许 data: 候选进入 token，便于把非法或超限图片也识别出来。
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';

export const ALLOWED_IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const INLINE_IMAGE_DEFAULTS = Object.freeze({ maxImageKB: 1024, maxDocKB: 5120, enabled: true });
export const INLINE_IMAGE_LIMITS = Object.freeze({ imageMinKB: 64, imageMaxKB: 10240, docMinKB: 256, docMaxKB: 15360 });

const DATA_IMAGE_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;
const REF_DEF_RE = /^\s{0,3}\[([^\]]+)\]:\s*<?([^\s>]+)>?(?:\s+["'(].*)?\s*$/i;
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/;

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

function attrValue(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const m = re.exec(tag);
  if (!m) return null;
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '').trim();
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

function imageFromSrc(src) {
  const text = String(src ?? '');
  if (!/^data:/i.test(text.trim())) return { isData: false, src: text };
  const parsed = parseDataImageUri(text);
  return {
    isData: true, src: text, parsed, ok: parsed.ok,
    ...(parsed.ok ? { mime: parsed.mime, bytes: parsed.bytes, uriBytes: parsed.uriBytes } : { code: parsed.code, message: parsed.message }),
  };
}

function collectRawHtmlImages(html, out) {
  const re = /<img\b[^>]*>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const src = attrValue(m[0], 'src');
    if (src && /^data:/i.test(src)) out.push(imageFromSrc(src));
  }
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

function walkTokenImages(tokens, out, md, depth = 0) {
  const paired = fencePairInfo(tokens);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'image') {
      const src = token.attrGet('src');
      if (src && /^data:/i.test(src.trim())) out.push(imageFromSrc(src));
    } else if (token.type === 'html_block' || token.type === 'html_inline') {
      collectRawHtmlImages(token.content, out);
    } else if (token.type === 'fence' && paired.has(i) && depth < 8) {
      // en/zh 围栏内按普通 Markdown 渲染，图片同样真实可见，需要展开检查。
      for (const inner of [token.content, tokens[i + 1].content]) {
        const innerTokens = md.parse(String(inner || ''), {});
        walkTokenImages(innerTokens, out, md, depth + 1);
      }
      if ((token.info || '').trim().split(/\s+/)[0].toLowerCase() === 'en') i++;
    } else if (token.children && token.children.length) {
      walkTokenImages(token.children, out, md, depth);
    }
  }
}

function stripFenceAware(markdown) {
  // 返回 [每一行是否位于“真实的 en/zh 成对围栏”之外]。无法可靠配对时按普通代码块处理，
  // 宁可保留代码示例，也不改写代码。
  const lines = String(markdown || '').split('\n');
  const allowed = new Array(lines.length).fill(true);
  const closeFor = (from, marker, minLen) => {
    for (let j = from + 1; j < lines.length; j++) {
      const close = FENCE_RE.exec(lines[j]);
      if (close && close[1][0] === marker && close[1].length >= minLen) return j;
    }
    return -1;
  };
  let i = 0;
  while (i < lines.length) {
    const m = FENCE_RE.exec(lines[i]);
    if (!m) { i++; continue; }
    const marker = m[1][0];
    const info = (m[2] || '').toLowerCase();
    const j = closeFor(i, marker, m[1].length);
    if (j < 0) { i++; continue; }
    let handled = false;
    if (info === 'en') {
      // 只允许中间空行，再紧跟 zh 围栏（与渲染器一致）
      let k = j + 1;
      while (k < lines.length && !lines[k].trim()) k++;
      const next = k < lines.length ? FENCE_RE.exec(lines[k]) : null;
      if (next && (next[2] || '').toLowerCase() === 'zh') {
        const k2 = closeFor(k, next[1][0], next[1].length);
        if (k2 >= 0) {
          for (let x = i + 1; x < j; x++) allowed[x] = true;
          for (let x = k + 1; x < k2; x++) allowed[x] = true;
          i = k2 + 1;
          handled = true;
        }
      }
    }
    if (!handled) {
      // 非成对围栏：内部是代码，保持原样。
      for (let x = i + 1; x < j; x++) allowed[x] = false;
      i = j + 1;
    }
  }
  return { lines, allowed };
}

function referenceDefinitions(markdown) {
  const { lines, allowed } = stripFenceAware(markdown);
  const defs = [];
  for (let i = 0; i < lines.length; i++) {
    if (!allowed[i]) continue;
    const m = REF_DEF_RE.exec(lines[i]);
    if (m && /^data:/i.test(m[2])) defs.push({ label: m[1].trim().toLowerCase(), uri: m[2], line: i });
  }
  return defs;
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
 */
export function inspectMarkdownInlineImages(markdown, { md = null } = {}) {
  const source = String(markdown || '');
  const parser = md || createInspector();
  const tokens = parser.parse(source, {});
  const occurrences = [];
  walkTokenImages(tokens, occurrences, parser);
  const defs = referenceDefinitions(source);
  const usedUris = new Set(occurrences.map((item) => item.src));
  const unusedDefs = defs.filter((def) => !usedUris.has(def.uri));
  const images = [...occurrences, ...unusedDefs.map((def) => imageFromSrc(def.uri))];
  let expandedImageBytes = 0;
  for (const item of images) expandedImageBytes += Buffer.byteLength(item.src, 'utf8');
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

/**
 * 从正文中剥离 data 图片（用于资格为 0 的旧版本恢复/补充脱敏）。
 * 保留替代文字、普通链接与代码示例（无法可靠识别成对 en/zh 围栏时按代码保留）。
 * @returns {{content:string, stripped:number}}
 */
export function stripInlineImages(markdown) {
  const source = String(markdown || '');
  const { lines, allowed } = stripFenceAware(source);
  const dataRefs = new Set(referenceDefinitions(source).map((def) => def.label));
  let stripped = 0;
  const out = [];
  const inlineImage = /!\[([^\]]*)\]\(\s*data:image\/[^)]*\)/gi;
  const htmlImage = /<img\b[^>]*>/gi;
  const outsideCode = (line, fn) => String(line).split(/(`+[^`]*`+)/g).map((part, i) => (i % 2 ? part : fn(part))).join('');
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (!allowed[i]) { out.push(line); continue; }
    const def = REF_DEF_RE.exec(line);
    if (def && /^data:/i.test(def[2])) { stripped++; continue; }
    line = outsideCode(line, (seg) => seg
      .replace(inlineImage, (all, alt) => { stripped++; return alt; })
      .replace(htmlImage, (tag) => {
        const src = attrValue(tag, 'src');
        if (!src || !/^data:/i.test(src)) return tag;
        stripped++;
        return '';
      })
      .replace(/!\[([^\]]*)\]\[([^\]]*)\]/g, (all, alt, label) => {
        const key = (label || alt || '').trim().toLowerCase();
        if (!dataRefs.has(key)) return all;
        stripped++;
        return alt;
      })
      .replace(/!\[([^\]]+)\](?!\()/g, (all, label) => {
        if (!dataRefs.has(label.trim().toLowerCase())) return all;
        stripped++;
        return label;
      })
      .replace(/\[([^\]]+)\]\[([^\]]*)\]/g, (all, text, label) => {
        if (!dataRefs.has((label || text).trim().toLowerCase())) return all;
        return text;
      }));
    out.push(line);
  }
  return { content: out.join('\n'), stripped, strippedImages: stripped };
}

/** 扫描原文中 data 图片载荷区间，供敏感信息扫描屏蔽。 */
export function inlineImageProtectedRanges(text) {
  const src = String(text || '');
  const ranges = [];
  DATA_IMAGE_RE.lastIndex = 0;
  let m;
  while ((m = DATA_IMAGE_RE.exec(src)) !== null) ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}

/** 判断区间是否与任一保护区间相交。 */
export function intersectsRanges(start, end, ranges) {
  for (const [a, b] of ranges) if (start < b && end > a) return true;
  return false;
}
