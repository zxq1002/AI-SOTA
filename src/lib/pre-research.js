// 人工预研材料的校验、规范化与后台脱敏预览（站点侧；执行器契约见 discuss/worker.py）
import { createHash } from 'node:crypto';
import { UserError } from '../services/store.js';
import { applyDecisions, scan } from './scanner.js';
import { BUILTIN_RULES } from './rules-builtin.js';

export const PRE_RESEARCH_MODES = ['none', 'manual'];
export const PRE_RESEARCH_MAX_BYTES = 128 * 1024;
export const PRE_RESEARCH_PREVIEW_CHARS = 300;
// 4xx 重渲染时允许回显的表单正文阈值：避免恶意提交数 MB 文本放大错误页响应。
export const PRE_RESEARCH_ECHO_MAX_BYTES = PRE_RESEARCH_MAX_BYTES;

const INVALID_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const BUILTIN_SCAN_RULES = BUILTIN_RULES.map((rule) => ({
  key: rule.key, name: rule.name, action: rule.action, re: rule.re,
  validate: rule.validate, span: rule.span, replace: rule.replace,
}));

function preResearchError(message, status, code) {
  const error = new UserError(message, status);
  error.code = code;
  return error;
}

function isWellFormedString(value) {
  if (typeof value.isWellFormed === 'function') return value.isWellFormed();
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      i += 1;
      if (i >= value.length) return false;
      const next = value.charCodeAt(i);
      if (next < 0xDC00 || next > 0xDFFF) return false;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return false;
    }
  }
  return true;
}

/** 去除开头 BOM 并把 CRLF / 孤立 CR 统一为 LF（与浏览器表单提交、前端计数口径一致）。 */
export function normalizePreResearchText(value) {
  return String(value ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

export function preResearchByteLength(value) {
  return Buffer.byteLength(normalizePreResearchText(value), 'utf8');
}

/**
 * 校验入口携带的预研参数。
 * - allowedKinds 仅由服务端调用位置指定，默认仅允许常规讨论；未获允许的类型显式携带任一字段（值不为 undefined）即拒绝 400；
 * - 未携参或显式 none 时忽略残留正文，返回 { mode: 'none' }；
 * - manual 返回按最终持久化 UTF-8 正文计算的 content / bytes / sha256。
 */
/**
 * 校验已冻结到 topic_pre_research 的持久化正文，不再做 BOM/换行规范化：
 * 入库时已按最终正文计算 bytes/sha256，领取阶段只核对原文合法性、字节数与摘要，
 * 避免合法内容（例如以双 BOM 的第二个 U+FEFF 开头）被二次规范化误判为损坏。
 */
export function isValidStoredPreResearch(content, bytes, sha256) {
  if (typeof content !== 'string' || !isWellFormedString(content)) return false;
  if (INVALID_CHARS_RE.test(content) || !content.trim()) return false;
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > PRE_RESEARCH_MAX_BYTES) return false;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return false;
  const actualBytes = Buffer.byteLength(content, 'utf8');
  if (actualBytes !== bytes || actualBytes > PRE_RESEARCH_MAX_BYTES) return false;
  return createHash('sha256').update(content, 'utf8').digest('hex') === sha256;
}

export function validatePreResearchInput({ kind, preResearchMode, preResearchContent } = {}, { allowedKinds = ['discussion'] } = {}) {
  const modeProvided = preResearchMode !== undefined;
  const contentProvided = preResearchContent !== undefined;
  const allowed = Array.isArray(allowedKinds) && allowedKinds.length ? allowedKinds : ['discussion'];
  if (!allowed.includes(kind)) {
    if (modeProvided || contentProvided) {
      throw preResearchError('仅常规讨论议题支持预研材料设置', 400, 'PRE_RESEARCH_NOT_ALLOWED');
    }
    return { mode: 'none' };
  }
  if (!modeProvided) return { mode: 'none' };
  if (typeof preResearchMode !== 'string' || !PRE_RESEARCH_MODES.includes(preResearchMode)) {
    throw preResearchError('预研模式无效，仅支持不启用或人工预研材料', 400, 'PRE_RESEARCH_INVALID_MODE');
  }
  if (preResearchMode === 'none') return { mode: 'none' };
  const content = preResearchContent;
  if (typeof content !== 'string' || !isWellFormedString(content)) {
    throw preResearchError('人工预研材料正文无效（须为合法 UTF-8 文本）', 400, 'PRE_RESEARCH_INVALID_CONTENT');
  }
  const normalized = normalizePreResearchText(content);
  if (INVALID_CHARS_RE.test(normalized)) {
    throw preResearchError('人工预研材料正文包含 NUL 或非法控制字符', 400, 'PRE_RESEARCH_INVALID_CHARS');
  }
  if (!normalized.trim()) {
    throw preResearchError('人工预研材料正文不能为空或仅含空白', 400, 'PRE_RESEARCH_EMPTY');
  }
  const bytes = Buffer.byteLength(normalized, 'utf8');
  if (bytes > PRE_RESEARCH_MAX_BYTES) {
    throw preResearchError('人工预研材料正文超过 128 KiB（131,072 字节）上限', 413, 'PRE_RESEARCH_TOO_LARGE');
  }
  const sha256 = createHash('sha256').update(normalized, 'utf8').digest('hex');
  return { mode: 'manual', content: normalized, bytes, sha256 };
}

/**
 * 生成后台详情页脱敏预览：优先复用站点规则与白名单，规则异常时回退仅内置规则；
 * 结果截取前 300 个 Unicode 码点并追加省略号，视图层统一按纯文本转义。
 */
export function buildPreResearchPreview(content, scanTextFn) {
  const source = String(content ?? '');
  let sanitized = null;
  if (typeof scanTextFn === 'function') {
    try {
      const result = scanTextFn(source);
      if (result && Array.isArray(result.hits)) sanitized = applyDecisions(source, result.hits, {}).content;
    } catch {
      sanitized = null;
    }
  }
  if (sanitized === null) {
    try {
      const result = scan(source, BUILTIN_SCAN_RULES, []);
      sanitized = applyDecisions(source, result.hits, {}).content;
    } catch {
      sanitized = '[脱敏预览暂不可用]';
    }
  }
  const chars = Array.from(sanitized);
  return chars.length > PRE_RESEARCH_PREVIEW_CHARS
    ? `${chars.slice(0, PRE_RESEARCH_PREVIEW_CHARS).join('')}…`
    : sanitized;
}
