// 公开内容页缓存策略：短期共享缓存 + 基于最终响应体的弱 ETag。
// 访问控制响应（private / no-store / 管理员会话）绝不参与公共缓存与条件校验。
import { createHash } from 'node:crypto';

export const PUBLIC_CONTENT_MAX_AGE = 300;
export const PUBLIC_CONTENT_CACHE_CONTROL = `public, max-age=${PUBLIC_CONTENT_MAX_AGE}, must-revalidate`;
export const PRIVATE_NO_STORE = 'private, no-store';
export const NO_STORE = 'no-store';

const MAX_IF_NONE_MATCH_LENGTH = 4096;
const MAX_IF_NONE_MATCH_TAGS = 32;
// RFC 9110 §8.8.3：opaque-tag = DQUOTE *etagc DQUOTE，etagc = %x21 / %x23-7E / obs-text
const OPAQUE_TAG = /^"[\x21\x23-\x7e\x80-\xff]*"$/;
const ENTITY_TAG = /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/;

const normalizeMediaType = (value) => String(value || '').split(';')[0].trim().toLowerCase();

/** 基于表示媒体类型与最终 UTF-8 响应体计算弱 ETag，保证同一路径的 HTML 与 Markdown 互相隔离。 */
export function computeWeakEtag(mediaType, body) {
  const type = normalizeMediaType(mediaType);
  const hash = createHash('sha256').update(`${type}\0`);
  if (Buffer.isBuffer(body)) hash.update(body);
  else hash.update(String(body ?? ''), 'utf8');
  return `W/"${hash.digest('hex').slice(0, 32)}"`;
}

/** 按逗号切分 If-None-Match，保持引号内逗号；超过长度或标签数上限时返回 null。 */
function parseIfNoneMatch(header) {
  const tokens = [];
  let i = 0;
  while (i < header.length) {
    while (i < header.length && (header[i] === ' ' || header[i] === '\t' || header[i] === ',')) i++;
    if (i >= header.length) break;
    if (tokens.length >= MAX_IF_NONE_MATCH_TAGS) return null;
    let j = i;
    let quoted = false;
    while (j < header.length) {
      const ch = header[j];
      if (ch === '"') quoted = !quoted;
      else if (ch === ',' && !quoted) break;
      j++;
    }
    tokens.push(header.slice(i, j).trim());
    if (j >= header.length) break;
    i = j + 1;
  }
  return tokens;
}

/** RFC 9110 弱比较：仅 GET/HEAD，剥离区分大小写的 W/ 前缀后比较带引号的 opaque-tag。 */
export function matchesIfNoneMatch(ifNoneMatch, etag, method = 'GET') {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  if (typeof header !== 'string' || typeof etag !== 'string') return false;
  if (!header || header.length > MAX_IF_NONE_MATCH_LENGTH) return false;
  let target = etag.trim();
  if (target.startsWith('W/')) target = target.slice(2);
  if (!OPAQUE_TAG.test(target)) return false;

  const trimmed = header.trim();
  // 通配符只能单独出现（RFC 9110 §13.1.2），仅整字段等于 * 时生效
  if (trimmed === '*') return true;

  const tokens = parseIfNoneMatch(trimmed);
  if (!tokens || tokens.length === 0) return false;
  // 先校验列表内全部实体标签合法，任一异常（含通配符混入列表）即整体降级为不匹配
  const tags = [];
  for (const raw of tokens) {
    if (!ENTITY_TAG.test(raw)) return false;
    tags.push(raw.startsWith('W/') ? raw.slice(2) : raw);
  }
  for (const tag of tags) {
    if (tag === target) return true;
  }
  return false;
}

/** 按大小写不敏感去重合并 Vary，保持已有顺序。 */
export function appendVary(reply, values) {
  const existing = String(reply.getHeader('Vary') || '');
  const tokens = existing.split(',').map((part) => part.trim()).filter(Boolean);
  const seen = new Set(tokens.map((token) => token.toLowerCase()));
  for (const value of values) {
    const token = String(value || '').trim();
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    tokens.push(token);
    seen.add(key);
  }
  if (tokens.length) reply.header('Vary', tokens.join(', '));
}

/**
 * 统一发送可公开缓存的内容响应（200/304）。
 * 防降级守卫：管理员会话或已设置 private/no-store 的响应保持私有，不输出 ETag、不追加 Vary: Cookie、不评估条件请求。
 */
export function sendPublicCacheable(reply, req, { contentType, body }) {
  const content = String(body ?? '');
  const existing = String(reply.getHeader('Cache-Control') || '');
  const hasPrivate = /(?:^|,)\s*private\b/i.test(existing);
  const hasNoStore = /(?:^|,)\s*no-store\b/i.test(existing);

  if (req.admin) {
    if (!(hasPrivate && hasNoStore)) reply.header('Cache-Control', PRIVATE_NO_STORE);
    reply.type(contentType);
    return reply.code(200).send(content);
  }
  if (hasPrivate || hasNoStore) {
    reply.type(contentType);
    return reply.code(200).send(content);
  }

  const etag = computeWeakEtag(contentType, content);
  reply.header('Cache-Control', PUBLIC_CONTENT_CACHE_CONTROL);
  reply.header('ETag', etag);
  appendVary(reply, req.negotiated ? ['Accept', 'Cookie'] : ['Cookie']);
  reply.type(contentType);
  if (matchesIfNoneMatch(req.headers?.['if-none-match'], etag, req.method)) {
    return reply.code(304).send();
  }
  return reply.code(200).send(content);
}
