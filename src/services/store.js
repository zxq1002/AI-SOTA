// 业务核心：报告、版本、待审稿、脱敏规则、白名单、令牌、审计
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { now } from '../db.js';
import { BUILTIN_RULES } from '../lib/rules-builtin.js';
import { compileRulesDetailed, scan, applyDecisions, summarize, validatePattern, ACTIONS } from '../lib/scanner.js';
import { extractMeta, slugify, suggestTags } from '../lib/meta.js';
import { renderMarkdown, RENDER_REV, extractMarkdownSection } from '../lib/markdown.js';
import { parseTerms } from '../lib/doc-history.js';
import { sha256, hashPassword, newToken } from '../lib/auth.js';
import { setCategories, categories, getCategory, normCategory, fallbackCategory, KEY_RE } from '../lib/categories.js';
import { isIconKey, DEFAULT_ICON } from '../views/cat-icons.js';
import { newShortCode, isShortCode } from '../lib/short-code.js';
import { readVersionState, sameVersionState, reviewInputValid, headOf } from '../lib/version-state.js';
import { extractReportSourceUrl } from '../lib/source-url.js';
import {
  INLINE_IMAGE_DEFAULTS, INLINE_IMAGE_LIMITS, inspectMarkdownInlineImages,
  validateInlineImagePolicy, stripInlineImages,
} from '../lib/inline-images.js';
import { reportPublicPaths } from './cloudflare-cache.js';

export class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// 报告类型由数据库维护，见 lib/categories.js
export { normCategory } from '../lib/categories.js';
// 私密报告访问口令最短长度
export const REPORT_PASSWORD_MIN = 8;
export const ADMIN_PASSWORD_MIN = 10;
export const STATUS_LABEL = { draft: '未上架', published: '已上架', unpublished: '已下架' };

// 内部可见正文搜索的有界候选批次；供测试核对批量读取上限。
export const VISIBLE_SEARCH_BATCH_SIZE = 20;
// 当前页行对象上的不可枚举可见正文缓存，供 snippet 复用，避免再次解析 Markdown。
export const VISIBLE_SEARCH_TEXT = Symbol('visibleSearchText');
// 报告 MCP 的受控读取范围：仅接受这两个固定值，未知值 fail-closed。
export const MCP_REPORT_READ_SCOPES = Object.freeze({
  public: 'mcp-public',
  publicPrivate: 'mcp-public-private',
});
const MCP_READ_SCOPE_SQL = Object.freeze({
  [MCP_REPORT_READ_SCOPES.public]:
    "r.status = 'published' AND r.visibility = 'public' AND v.id = r.current_version_id AND v.report_id = r.id",
  [MCP_REPORT_READ_SCOPES.publicPrivate]:
    "r.status = 'published' AND r.visibility IN ('public', 'private') AND v.id = r.current_version_id AND v.report_id = r.id",
});
function mcpReadScopeOf(opts) {
  const value = opts?.mcpReadScope;
  if (value === undefined) return null;
  if (value === MCP_REPORT_READ_SCOPES.public || value === MCP_REPORT_READ_SCOPES.publicPrivate) return value;
  throw new Error('Invalid MCP report read scope');
}

// 操作记录分页：默认 50 条，存储层硬上限 200 条，避免无上限查询
export const AUDIT_DEFAULT_PAGE_SIZE = 50;
export const AUDIT_MAX_PAGE_SIZE = 200;
const AUDIT_INT_MAX_LEN = 32;
const AUDIT_INT_RE = /^[1-9]\d{0,14}$/;

// 严格解析十进制正整数：拒绝 Number() 的宽松形式（小数、十六进制、科学计数法、前导零、后缀与超长输入）
export function parseAuditPositiveInt(value, fallback) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 ? value : fallback;
  }
  if (typeof value === 'string') {
    if (value.length > AUDIT_INT_MAX_LEN) return fallback;
    const trimmed = value.trim();
    if (!AUDIT_INT_RE.test(trimmed)) return fallback;
    return Number(trimmed);
  }
  return fallback;
}

export function normTags(v) {
  const list = Array.isArray(v) ? v : String(v || '').split(/[,，、\n]/);
  return [...new Set(list.map((s) => String(s).trim()).filter(Boolean).map((s) => s.slice(0, 24)))].slice(0, 12).join(',');
}

function checkReportPassword(pw) {
  if (String(pw).length < REPORT_PASSWORD_MIN) throw new UserError(`访问口令至少 ${REPORT_PASSWORD_MIN} 个字符`);
  return String(pw);
}

function likeEscape(s) {
  return String(s).replace(/[\\%_]/g, (c) => '\\' + c);
}

// 与 report-read.js 的 parseToc 同口径解析持久化 versions.toc，用于版本目录校准。
function parseVisibleToc(raw) {
  let parsed;
  try { parsed = JSON.parse(raw || '[]'); } catch { parsed = []; }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((entry) => entry && typeof entry.id === 'string' && typeof entry.text === 'string' && Number.isInteger(entry.level))
    .map((entry) => ({ level: entry.level, id: entry.id, text: entry.text }));
}

function pageInteger(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n !== 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.trunc(n))) : fallback;
}

/**
 * @param {object} db
 * @param {object} [opts]
 * @param {object} [opts.localConfig] 本地配置（不入库）：{ keywordRules: [{name, pattern, replacement, action}], tags: [{tag, pattern}] }
 */
export function createStore(db, { localConfig = {}, maxUploadMB = 15, onReportMutated = null } = {}) {
  const extraTags = Array.isArray(localConfig.tags) ? localConfig.tags : [];
  let compiledCache = null;
  const invalidateRules = () => { compiledCache = null; };
  const notifyReportMutated = (event) => {
    if (typeof onReportMutated !== 'function') return;
    try { onReportMutated(event); } catch { /* 缓存刷新为落库后的非阻断副作用 */ }
  };
  const notifyReportChange = (reportId, slug, beforePaths, afterPaths, reason) => {
    if (!(beforePaths?.length || afterPaths?.length)) return;
    notifyReportMutated({ reportId, slug, beforePaths, afterPaths, reason });
  };

  // ---------- 内联图片策略 ----------
  const INLINE_IMAGE_POLICY_KEY = 'inline_image_policy';
  function inlineImageBounds() {
    const uploadKB = Math.floor(Number(maxUploadMB) * 1024);
    return {
      imageMin: INLINE_IMAGE_LIMITS.imageMinKB,
      imageMax: INLINE_IMAGE_LIMITS.imageMaxKB,
      docMin: INLINE_IMAGE_LIMITS.docMinKB,
      docMax: Math.max(INLINE_IMAGE_LIMITS.docMinKB, Math.min(INLINE_IMAGE_LIMITS.docMaxKB, uploadKB)),
    };
  }
  function inlineImagePolicyRaw() {
    try { return JSON.parse(db.getMeta(INLINE_IMAGE_POLICY_KEY) || '{}') || {}; } catch { return {}; }
  }
  // 实时读取设置：建稿、编辑、提交、上架与渲染均调用，无需重启。
  function inlineImagePolicy() {
    const raw = inlineImagePolicyRaw();
    const bounds = inlineImageBounds();
    const clamp = (v, min, max, fallback) => Math.min(max, Math.max(min, Number.isInteger(v) ? v : fallback));
    let maxImageKB = clamp(raw.maxImageKB, bounds.imageMin, bounds.imageMax, INLINE_IMAGE_DEFAULTS.maxImageKB);
    let maxDocKB = clamp(raw.maxDocKB, bounds.docMin, bounds.docMax, INLINE_IMAGE_DEFAULTS.maxDocKB);
    if (maxImageKB > maxDocKB) maxImageKB = maxDocKB;
    return { maxImageKB, maxDocKB, enabled: raw.enabled !== false };
  }
  function inlineImageLimits(policy = inlineImagePolicy()) {
    return { maxImageBytes: policy.maxImageKB * 1024, maxDocBytes: policy.maxDocKB * 1024 };
  }
  function saveInlineImagePolicy(input = {}, actor) {
    const bounds = inlineImageBounds();
    const parse = (value, name, min, max) => {
      const text = String(value ?? '').trim();
      const n = /^\d+$/.test(text) ? Number(text) : NaN;
      if (!Number.isInteger(n) || n < min || n > max) throw new UserError(`${name}须为 ${min}–${max} 之间的整数`);
      return n;
    };
    const maxImageKB = parse(input.maxImageKB, '单张图片上限（KB）', bounds.imageMin, bounds.imageMax);
    const maxDocKB = parse(input.maxDocKB, '文档总上限（KB）', bounds.docMin, bounds.docMax);
    if (maxImageKB > maxDocKB) throw new UserError('单张图片上限不能大于文档总上限');
    const previous = inlineImagePolicyRaw();
    // 紧急停用状态优先：设置页只调整上限，永远不会顺带重新启用图片。
    const enabled = previous.enabled === false ? false : (input.enabled === undefined ? true : !!input.enabled);
    const policy = { maxImageKB, maxDocKB, enabled };
    db.setMeta(INLINE_IMAGE_POLICY_KEY, JSON.stringify(policy));
    audit(actor, 'settings.inline-images', '', policy);
    return policy;
  }
  // 紧急禁图：首次由启用转禁用时持久化状态并把所有版本标记为待重渲染；
  // 已禁用时重复执行只续跑未完成的重渲染，避免全量重置语义。
  function disableInlineImages(actor) {
    const before = inlineImagePolicy();
    if (before.enabled) {
      db.tx(() => {
        db.setMeta(INLINE_IMAGE_POLICY_KEY, JSON.stringify({ ...before, enabled: false }));
        db.run('UPDATE versions SET render_rev = 0');
        audit(actor, 'settings.inline-images.disable', '', { maxImageKB: before.maxImageKB, maxDocKB: before.maxDocKB });
      });
    }
    const rerendered = rerenderStale();
    return { disabled: before.enabled, rerendered, policy: inlineImagePolicy() };
  }

  // 草稿资格 Fail-Closed：仅后台上传且显式标记的草稿允许内联图。
  function draftAllowsDataImages(row, savedMeta) {
    let meta = savedMeta;
    if (!meta) { try { meta = JSON.parse(row?.meta || '{}'); } catch { meta = {}; } }
    return row?.origin === 'web' && meta?.allowDataImages === true;
  }

  // 写入口统一校验：非后台/无资格入口拒绝，有资格的入口再校验 MIME、魔数与大小。
  function checkInlineImages(content, allowDataImages, { status = 400, label = '正文' } = {}) {
    const policy = inlineImagePolicy();
    // 非后台入口/全局禁图只需判断“是否含图”：找到第一张即可拒绝，避免对整篇 base64 做无谓解码。
    if (!allowDataImages || !policy.enabled) {
      const inspection = inspectMarkdownInlineImages(content, { firstOnly: true });
      if (!inspection.hasImages) return { ...inspection, allowDataImages: false };
      if (!allowDataImages) {
        const error = new UserError(`${label}包含内联 data 图片，当前入口不支持；请改用后台上传或移除图片`, status);
        error.code = 'INLINE_IMAGE_NOT_ALLOWED';
        throw error;
      }
      const error = new UserError('内联图片功能已停用，请移除图片后重试', status);
      error.code = 'INLINE_IMAGE_DISABLED';
      throw error;
    }
    // 有资格入口只做一次完整检查，结果复用于建稿/提交/上线。
    const result = validateInlineImagePolicy(content, inlineImageLimits(policy));
    if (!result.ok) {
      const tooLarge = ['inline_image_too_large', 'document_too_large', 'expanded_images_too_large'].includes(result.code);
      const error = new UserError(`${label}：${result.message}`, tooLarge && status === 400 ? 413 : status);
      error.code = result.code.toUpperCase();
      throw error;
    }
    return { ...result, allowDataImages: true };
  }

  // 报告首次/重新上架前复核随报告一起对读者可见的历史版本（按主键逐篇读取，首个失败即退出）。
  function assertVisibleHistory(reportId, { excludeVersionId = null, status = 409 } = {}) {
    const ids = db.all(`SELECT id FROM versions WHERE report_id = :rid AND staged = 0 AND public_visible = 1 AND allow_data_images = 1
      ${excludeVersionId ? 'AND id != :ex' : ''} ORDER BY seq`, { rid: Number(reportId), ...(excludeVersionId ? { ex: Number(excludeVersionId) } : {}) });
    for (const { id } of ids) {
      const v = db.get('SELECT id, seq, content FROM versions WHERE id = :id', { id });
      if (!v) continue;
      try {
        checkInlineImages(v.content, true, { status, label: `历史版本 r${v.seq}` });
      } catch (error) {
        if (error.code === 'INLINE_IMAGE_DISABLED') {
          const disabled = new UserError(`内联图片功能已停用，历史版本 r${v.seq} 暂不能随报告公开`, status);
          disabled.code = 'INLINE_IMAGE_DISABLED';
          throw disabled;
        }
        throw error;
      }
    }
  }

  // ---------- 报告类型 ----------
  function loadCategories() {
    setCategories(db.all('SELECT * FROM categories'));
  }

  function listCategories() {
    const counts = Object.fromEntries(db.all('SELECT category, COUNT(*) AS n FROM reports GROUP BY category').map((r) => [r.category, r.n]));
    return categories().map((c) => ({ ...c, reports: counts[c.key] || 0 }));
  }

  function saveCategory(input, actor) {
    const key = String(input.key || '').trim().toLowerCase();
    const existing = getCategory(key);
    const name = String(input.name || '').trim().slice(0, 20);
    if (!name) throw new UserError('类型名称不能为空');
    const dup = db.get('SELECT key FROM categories WHERE name = :name AND key != :key', { name, key });
    if (dup) throw new UserError(`已存在名为“${name}”的类型`);
    const row = {
      key, name,
      description: String(input.description || '').trim().slice(0, 300),
      style: input.style === 'consensus' ? 'consensus' : 'default',
      icon: isIconKey(input.icon) ? input.icon : (existing && existing.icon) || DEFAULT_ICON,
      sort: Number.isFinite(Number(input.sort)) ? Math.trunc(Number(input.sort)) : 0,
      t: now(),
    };
    if (input.isNew) {
      if (!KEY_RE.test(key)) throw new UserError('标识须以小写字母开头，只含小写字母、数字和短横线，2–32 个字符');
      if (existing || key === 'research') throw new UserError(`标识“${key}”已被使用`);
      db.run(`INSERT INTO categories(key, name, description, style, icon, sort, system, created_at, updated_at)
              VALUES(:key, :name, :description, :style, :icon, :sort, 0, :t, :t)`, row);
      audit(actor, 'category.create', key, { name });
    } else {
      if (!existing) throw new UserError('类型不存在', 404);
      db.run('UPDATE categories SET name = :name, description = :description, style = :style, icon = :icon, sort = :sort, updated_at = :t WHERE key = :key', row);
      audit(actor, 'category.update', key, { name });
    }
    loadCategories();
  }

  function deleteCategory(key, actor) {
    const c = getCategory(key);
    if (!c) throw new UserError('类型不存在', 404);
    if (c.system) throw new UserError(`“${c.name}”是系统类型，发布命令依赖它，不能删除`);
    const n = db.get('SELECT COUNT(*) AS n FROM reports WHERE category = :key', { key }).n;
    if (n) throw new UserError(`“${c.name}”下还有 ${n} 篇报告，请先把它们改到其他类型`);
    db.run('DELETE FROM categories WHERE key = :key', { key });
    audit(actor, 'category.delete', key, { name: c.name });
    loadCategories();
  }

  // ---------- 关联分组 ----------
  function listGroups() {
    return db.all(`SELECT g.*, (SELECT COUNT(*) FROM reports r WHERE r.group_id = g.id) AS members
      FROM report_groups g ORDER BY g.updated_at DESC`);
  }

  function getGroup(idOrSlug) {
    const g = typeof idOrSlug === 'number' || /^\d+$/.test(String(idOrSlug))
      ? db.get('SELECT * FROM report_groups WHERE id = :id', { id: Number(idOrSlug) })
      : db.get('SELECT * FROM report_groups WHERE slug = :slug', { slug: String(idOrSlug) });
    return g || null;
  }

  // 组内报告按 group_order 排序；publicOnly 时只含读者可见的，mcpReadScope 为受控 MCP 范围
  function groupMembers(groupId, { publicOnly = false, mcpReadScope } = {}) {
    const mcpScope = mcpReadScopeOf({ mcpReadScope });
    const visible = publicOnly
      ? "AND r.status = 'published' AND r.visibility = 'public'"
      : mcpScope ? `AND ${MCP_READ_SCOPE_SQL[mcpScope]}` : '';
    return db.all(`SELECT ${REPORT_COLS} FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id
      WHERE r.group_id = :id ${visible}
      ORDER BY r.group_order, r.id`, { id: Number(groupId) });
  }

  // 后台添加报告下拉框：完整读取本组之外的报告，只取选项所需字段
  function groupCandidates(groupId) {
    return db.all(`SELECT id, title, group_id FROM reports
      WHERE group_id IS NULL OR group_id != :id
      ORDER BY updated_at DESC, id DESC`, { id: Number(groupId) });
  }

  function saveGroup(input, actor) {
    const title = String(input.title || '').trim().slice(0, 80);
    if (!title) throw new UserError('分组名称不能为空');
    const description = String(input.description || '').trim().slice(0, 400);
    const t = now();
    if (input.id) {
      const g = getGroup(Number(input.id));
      if (!g) throw new UserError('分组不存在', 404);
      let slug = g.slug;
      if (input.slug !== undefined && String(input.slug).trim() && slugify(input.slug) !== g.slug) {
        slug = slugify(input.slug);
        const hit = db.get('SELECT id FROM report_groups WHERE slug = :slug AND id != :id', { slug, id: g.id });
        if (hit) throw new UserError(`分组标识“${slug}”已被使用`);
      }
      db.run('UPDATE report_groups SET title = :title, description = :description, slug = :slug, updated_at = :t WHERE id = :id', { title, description, slug, t, id: g.id });
      audit(actor, 'group.update', slug, { title });
      return g.id;
    }
    let slug = slugify(input.slug || title);
    for (let n = 2; db.get('SELECT id FROM report_groups WHERE slug = :slug', { slug }); n++) slug = `${slugify(input.slug || title)}-${n}`;
    const id = Number(db.run('INSERT INTO report_groups(slug, title, description, created_at, updated_at) VALUES(:slug, :title, :description, :t, :t)',
      { slug, title, description, t }).lastInsertRowid);
    audit(actor, 'group.create', slug, { title });
    return id;
  }

  function deleteGroup(id, actor) {
    const g = getGroup(Number(id));
    if (!g) throw new UserError('分组不存在', 404);
    db.tx(() => {
      db.run('UPDATE reports SET group_id = NULL, group_order = 0 WHERE group_id = :id', { id: g.id });
      db.run('DELETE FROM report_groups WHERE id = :id', { id: g.id });
    });
    audit(actor, 'group.delete', g.slug, { title: g.title });
  }

  // 事务内应用报告分组变更（不触发缓存刷新回调），返回是否实际改变了分组、顺序或主报告标记
  function applyReportGroup(reportId, groupId, order, actor, opts = {}) {
    const primary = typeof opts === 'boolean' ? opts : Boolean(opts?.primary);
    const r = db.get('SELECT id, slug, group_id, group_order FROM reports WHERE id = :id', { id: Number(reportId) });
    if (!r) throw new UserError('报告不存在', 404);
    const targetGid = groupId ? Number(groupId) : null;
    let g = null;
    if (targetGid) {
      g = getGroup(targetGid);
      if (!g) throw new UserError('分组不存在', 404);
    }
    let changed = false;
    if (r.group_id && targetGid !== r.group_id) {
      const old = getGroup(r.group_id);
      if (old && old.primary_report_id === r.id) {
        db.run('UPDATE report_groups SET primary_report_id = NULL WHERE id = :g AND primary_report_id = :rid', { g: r.group_id, rid: r.id });
        changed = true;
      }
    }
    if (!targetGid) {
      if (r.group_id != null || Number(r.group_order || 0) !== 0) changed = true;
      db.run('UPDATE reports SET group_id = NULL, group_order = 0 WHERE id = :id', { id: r.id });
      if (r.group_id) audit(actor, 'group.remove', r.slug);
      return changed;
    }
    let ord = Number(order);
    if (!Number.isFinite(ord) || ord <= 0) {
      ord = r.group_id === g.id
        ? Number(r.group_order || 0)
        : (db.get('SELECT MAX(group_order) AS m FROM reports WHERE group_id = :g', { g: g.id }).m || 0) + 1;
    }
    ord = Math.trunc(ord);
    if (r.group_id !== g.id || Number(r.group_order || 0) !== ord) changed = true;
    db.run('UPDATE reports SET group_id = :g, group_order = :o WHERE id = :id', { g: g.id, o: ord, id: r.id });
    db.run('UPDATE report_groups SET updated_at = :t WHERE id = :g', { t: now(), g: g.id });
    audit(actor, 'group.assign', r.slug, { group: g.slug, order: ord });
    if (primary && g.primary_report_id !== r.id) {
      db.run('UPDATE report_groups SET primary_report_id = :rid, updated_at = :t WHERE id = :g', { rid: r.id, t: now(), g: g.id });
      audit(actor, 'group.primary', g.slug, { report: r.id });
      changed = true;
    }
    return changed;
  }

  // 设置报告所属分组；order 缺省时排到组内最后；opts.primary 同时设为主报告（同一事务）
  function setReportGroup(reportId, groupId, order, actor, opts = {}) {
    const primaryOpts = typeof opts === 'boolean' ? { primary: opts } : (opts || {});
    let mutation = null;
    const result = db.tx(() => {
      const before = reportPublicPaths(db, Number(reportId));
      const changed = applyReportGroup(reportId, groupId, order, actor, primaryOpts);
      if (!changed) return { changed: false };
      const after = reportPublicPaths(db, Number(reportId));
      if (before.length || after.length) {
        const row = db.get('SELECT slug FROM reports WHERE id = :id', { id: Number(reportId) });
        mutation = {
          reportId: Number(reportId),
          slug: row?.slug || '',
          beforePaths: before,
          afterPaths: after,
          reason: 'report.group',
        };
      }
      return { changed: true };
    });
    if (mutation) notifyReportMutated(mutation);
    return result;
  }

  // 批量保存组内顺序：orders = { reportId: order }
  function reorderGroup(groupId, orders, actor, primaryId) {
    const g = getGroup(Number(groupId));
    if (!g) throw new UserError('分组不存在', 404);
    db.tx(() => {
      for (const [rid, o] of Object.entries(orders)) {
        db.run('UPDATE reports SET group_order = :o WHERE id = :id AND group_id = :g', { o: Math.trunc(Number(o) || 0), id: Number(rid), g: g.id });
      }
      db.run('UPDATE report_groups SET updated_at = :t WHERE id = :g', { t: now(), g: g.id });
      if (primaryId !== undefined) setGroupPrimary(g.id, primaryId, actor);
    });
    audit(actor, 'group.reorder', g.slug);
  }

  // 指定分组主报告；传空则恢复默认（组内顺序第一篇）
  function setGroupPrimary(groupId, reportId, actor) {
    const g = getGroup(Number(groupId));
    if (!g) throw new UserError('分组不存在', 404);
    let rid = reportId ? Number(reportId) : null;
    if (rid && !db.get('SELECT id FROM reports WHERE id = :id AND group_id = :g', { id: rid, g: g.id })) {
      throw new UserError('主报告必须是组内的报告');
    }
    if ((g.primary_report_id || null) === rid) return;
    db.run('UPDATE report_groups SET primary_report_id = :rid, updated_at = :t WHERE id = :g', { rid, t: now(), g: g.id });
    audit(actor, 'group.primary', g.slug, { report: rid });
  }

  // 实际生效的主报告：指定的主报告在候选中则用它，否则取组内顺序第一篇
  function pickPrimary(group, members) {
    return members.find((m) => m.id === group.primary_report_id)
      || [...members].sort((a, b) => a.group_order - b.group_order || a.id - b.id)[0];
  }

  // ---------- 备份策略 ----------
  const BACKUP_DEFAULTS = { enabled: 1, intervalHours: 24, keepCount: 14, keepDays: 30, maxMB: 1024 };
  function backupPolicy() {
    const raw = db.getMeta('backup_policy');
    let p = {};
    try { p = raw ? JSON.parse(raw) : {}; } catch { p = {}; }
    return { ...BACKUP_DEFAULTS, ...p };
  }

  function saveBackupPolicy(input, actor) {
    const int = (v, min, max, d) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
    const p = {
      enabled: input.enabled ? 1 : 0,
      intervalHours: int(input.intervalHours, 1, 24 * 30, BACKUP_DEFAULTS.intervalHours),
      keepCount: int(input.keepCount, 0, 1000, BACKUP_DEFAULTS.keepCount),
      keepDays: int(input.keepDays, 0, 3650, BACKUP_DEFAULTS.keepDays),
      maxMB: int(input.maxMB, 0, 1024 * 1024, BACKUP_DEFAULTS.maxMB),
    };
    db.setMeta('backup_policy', JSON.stringify(p));
    audit(actor, 'backup.policy', '', p);
    return p;
  }

  const BACKUP_RE = /^site-\d{8}-\d{6}\.db$/;
  function listBackupFiles(dir) {
    let names = [];
    try { names = readdirSync(dir).filter((f) => BACKUP_RE.test(f)); } catch { return []; }
    return names.map((name) => {
      const st = statSync(join(dir, name));
      return { name, size: st.size, mtime: st.mtimeMs };
    }).sort((a, b) => b.name.localeCompare(a.name));
  }

  // 按策略清理：始终保留最新一份；超出数量、超过天数、总量超过上限的从最旧开始删除
  function pruneBackups(dir, policy = backupPolicy()) {
    const files = listBackupFiles(dir);
    const removed = [];
    const keep = files.slice(0, 1);
    const rest = files.slice(1);
    const cutoff = Date.now() - policy.keepDays * 86400000;
    let total = files.reduce((n, f) => n + f.size, 0);
    const limit = policy.maxMB * 1024 * 1024;
    for (let i = rest.length - 1; i >= 0; i--) {
      const f = rest[i];
      const overCount = policy.keepCount > 0 && keep.length + i + 1 > policy.keepCount;
      const tooOld = policy.keepDays > 0 && f.mtime < cutoff;
      const overSize = policy.maxMB > 0 && total > limit;
      if (overCount || tooOld || overSize) {
        rmSync(join(dir, f.name), { force: true });
        total -= f.size;
        removed.push(f.name);
      }
    }
    return removed;
  }

  function backupStatus(dir) {
    const files = listBackupFiles(dir);
    let disk = null;
    try {
      const fs = statfsSync(files.length ? dir : join(dir, '..'));
      disk = { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
    } catch { disk = null; }
    const policy = backupPolicy();
    const last = files[0] ? files[0].mtime : null;
    return {
      policy, files, disk,
      totalSize: files.reduce((n, f) => n + f.size, 0),
      last,
      next: policy.enabled ? (last ? last + policy.intervalHours * 3600000 : Date.now()) : null,
    };
  }

  // 定时任务调用：到期才备份
  function backupIfDue(dir) {
    const st = backupStatus(dir);
    if (!st.policy.enabled) return null;
    if (st.last && Date.now() - st.last < st.policy.intervalHours * 3600000) return null;
    return backup(dir);
  }

  // ---------- 后台会话 ----------
  // Cookie 中只保存签名后的随机会话 ID，数据库只存其 SHA-256；退出、改密、退出所有设备即作废
  function createSession(user, { ip, userAgent, maxDays }) {
    const id = randomBytes(32).toString('base64url');
    const t = new Date();
    db.run(`INSERT INTO sessions(id_hash, user, created_at, last_seen_at, expires_at, ip, user_agent)
            VALUES(:h, :user, :t, :t, :exp, :ip, :ua)`, {
      h: sha256(id), user, t: t.toISOString(), exp: new Date(t.getTime() + maxDays * 86400000).toISOString(),
      ip: String(ip || '').slice(0, 64), ua: String(userAgent || '').slice(0, 200),
    });
    return id;
  }

  // 校验会话：过期或空闲超时即删除；最近活动时间每分钟最多更新一次
  function getSession(id, { idleHours }) {
    if (!id) return null;
    const h = sha256(id);
    const row = db.get('SELECT * FROM sessions WHERE id_hash = :h', { h });
    if (!row) return null;
    const now = Date.now();
    if (Date.parse(row.expires_at) < now || Date.parse(row.last_seen_at) < now - idleHours * 3600000) {
      db.run('DELETE FROM sessions WHERE id_hash = :h', { h });
      return null;
    }
    if (now - Date.parse(row.last_seen_at) > 60000) {
      db.run('UPDATE sessions SET last_seen_at = :t WHERE id_hash = :h', { t: new Date(now).toISOString(), h });
    }
    return { ...row, idHash: h };
  }

  function deleteSession(id) {
    if (id) db.run('DELETE FROM sessions WHERE id_hash = :h', { h: sha256(id) });
  }

  // 删除全部会话；keepId 为要保留的当前会话
  function deleteAllSessions(keepId = null) {
    return Number(db.run('DELETE FROM sessions WHERE id_hash != :keep', { keep: keepId ? sha256(keepId) : '' }).changes);
  }

  function listSessions() {
    return db.all('SELECT id_hash, user, created_at, last_seen_at, expires_at, ip, user_agent FROM sessions ORDER BY last_seen_at DESC');
  }

  function purgeSessions(idleHours) {
    const now = new Date();
    return Number(db.run('DELETE FROM sessions WHERE expires_at < :now OR last_seen_at < :idle', {
      now: now.toISOString(), idle: new Date(now.getTime() - idleHours * 3600000).toISOString(),
    }).changes);
  }

  function purgeAudit(days) {
    if (!days || days <= 0) return 0;
    return Number(db.run('DELETE FROM audit WHERE at < :cutoff', { cutoff: new Date(Date.now() - days * 86400000).toISOString() }).changes);
  }

  // ---------- 审计 ----------
  function audit(actor, action, target = '', detail = '') {
    db.run('INSERT INTO audit(at, actor, action, target, detail) VALUES(:at, :actor, :action, :target, :detail)', {
      at: now(), actor: actor || 'system', action, target: String(target || ''),
      detail: typeof detail === 'string' ? detail : JSON.stringify(detail),
    });
  }

  // 审计分页：在单次只读快照内完成 COUNT(*) 与 LIMIT/OFFSET 取页，保证 total、pages 与 rows 自洽。
  // 不使用 db.tx（BEGIN IMMEDIATE），避免与运维脚本等外部写连接争抢写锁；连接已在事务中时直接失败。
  function listAudit(opts = {}) {
    const input = typeof opts === 'number' ? { pageSize: opts } : (opts && typeof opts === 'object' ? opts : {});
    const parsedSize = parseAuditPositiveInt(input.pageSize, AUDIT_DEFAULT_PAGE_SIZE);
    const pageSize = Math.min(parsedSize, AUDIT_MAX_PAGE_SIZE);
    db.exec('BEGIN DEFERRED');
    try {
      const total = db.get('SELECT COUNT(*) AS n FROM audit').n;
      const pages = Math.max(1, Math.ceil(total / pageSize));
      const page = Math.min(parseAuditPositiveInt(input.page, 1), pages);
      const rows = db.all(
        'SELECT * FROM audit ORDER BY id DESC LIMIT :limit OFFSET :offset',
        { limit: pageSize, offset: (page - 1) * pageSize }
      );
      db.exec('COMMIT');
      return { rows, total, page, pageSize, pages };
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
      throw e;
    }
  }

  // ---------- 规则 ----------
  function seedBuiltinRules() {
    const t = now();
    for (const r of BUILTIN_RULES) {
      db.run(`INSERT INTO rules(builtin_key, kind, name, action, enabled, note, created_at, updated_at)
              VALUES(:key, 'builtin', :name, :action, 1, :note, :t, :t)
              ON CONFLICT(builtin_key) DO UPDATE SET name = excluded.name, note = excluded.note`,
      { key: r.key, name: r.name, action: r.action, note: r.note || '', t });
    }
  }

  // 一次性升级：每项只执行一次（记录在 meta），之后管理员的修改与删除都会被保留
  function seedDefaults() {
    const t = now();
    if (!db.getMeta('seed_ipv4_mask')) {
      // 仍为旧默认值“仅提示”的改为自动脱敏；管理员改过的保持不变
      db.run("UPDATE rules SET action = 'mask', updated_at = :t WHERE builtin_key = 'ipv4' AND action = 'warn'", { t });
      db.setMeta('seed_ipv4_mask', t);
    }
    // 本地配置中的关键词规则：每条只写入一次（记录在 meta），之后管理员修改或删除都会保留
    const rules = Array.isArray(localConfig.keywordRules) ? localConfig.keywordRules : [];
    let seeded = [];
    try { seeded = JSON.parse(db.getMeta('seeded_keywords') || '[]'); } catch { seeded = []; }
    let changed = false;
    for (const k of rules) {
      const pattern = String(k.pattern || '').trim();
      if (!pattern || seeded.includes(pattern.toLowerCase())) continue;
      const exists = db.get("SELECT id FROM rules WHERE kind = 'keyword' AND lower(pattern) = lower(:p)", { p: pattern });
      if (!exists) {
        db.run(`INSERT INTO rules(kind, name, pattern, ignore_case, action, replacement, enabled, note, created_at, updated_at)
                VALUES('keyword', :name, :pattern, 1, :action, :rep, 1, '本地配置', :t, :t)`, {
          name: String(k.name || `关键词：${pattern}`).slice(0, 60), pattern,
          action: ACTIONS.includes(k.action) ? k.action : 'mask', rep: String(k.replacement ?? '').slice(0, 60), t,
        });
      }
      seeded.push(pattern.toLowerCase());
      changed = true;
    }
    if (changed) db.setMeta('seeded_keywords', JSON.stringify(seeded));
  }

  function listRules() {
    return db.all("SELECT * FROM rules ORDER BY CASE kind WHEN 'builtin' THEN 0 ELSE 1 END, id");
  }

  function listWhitelist() {
    return db.all('SELECT * FROM whitelist ORDER BY id DESC');
  }

  function ruleContext() {
    if (!compiledCache) {
      const compiled = compileRulesDetailed(listRules());
      compiledCache = {
        rules: compiled.rules,
        errors: compiled.errors,
        whitelist: listWhitelist().map((w) => w.value),
      };
    }
    return compiledCache;
  }

  function assertRulesCompiled() {
    const { errors } = ruleContext();
    if (!errors.length) return;
    const labels = errors.map((e) => e.id != null
      ? `#${e.id}${e.name ? `（${e.name}）` : ''}`
      : (e.name || '未命名规则'));
    throw new UserError(`已启用的脱敏规则无法编译：${labels.join('、')}；请先在后台“规则”页修正或停用后再发布`, 409);
  }

  function scanText(text) {
    assertRulesCompiled();
    const { rules, whitelist } = ruleContext();
    const r = scan(text, rules, whitelist);
    return { ...r, summary: summarize(r.hits) };
  }

  // 标题、摘要、标签等元数据不经过正文审核界面，按默认处置（脱敏/人工确认项替换，提示项保留）直接脱敏
  function maskText(text) {
    const src = String(text ?? '');
    if (!src) return src;
    const r = scanText(src);
    return r.hits.length ? applyDecisions(src, r.hits, {}).content : src;
  }

  function saveRule(input, actor) {
    const id = input.id ? Number(input.id) : null;
    const existing = id ? db.get('SELECT * FROM rules WHERE id = :id', { id }) : null;
    if (id && !existing) throw new UserError('规则不存在', 404);
    const action = ACTIONS.includes(input.action) ? input.action : 'mask';
    const t = now();
    if (existing && existing.kind === 'builtin') {
      db.run('UPDATE rules SET action = :action, enabled = :enabled, updated_at = :t WHERE id = :id', {
        id, action, enabled: input.enabled ? 1 : 0, t,
      });
      audit(actor, 'rule.update', existing.name, { action, enabled: !!input.enabled });
      invalidateRules();
      return id;
    }
    const kind = input.kind === 'regex' ? 'regex' : 'keyword';
    const pattern = String(input.pattern || '').trim();
    const err = validatePattern(kind, pattern);
    if (err) throw new UserError(err);
    const name = String(input.name || '').trim() || (kind === 'keyword' ? `关键词：${pattern.slice(0, 20)}` : '自定义正则');
    const row = {
      kind, name: name.slice(0, 60), pattern, ignore_case: input.ignore_case ? 1 : 0, action,
      replacement: String(input.replacement ?? '').slice(0, 60), enabled: input.enabled ? 1 : 0,
      note: String(input.note || '').slice(0, 200), t,
    };
    let rid = id;
    if (existing) {
      db.run(`UPDATE rules SET kind=:kind, name=:name, pattern=:pattern, ignore_case=:ignore_case, action=:action,
              replacement=:replacement, enabled=:enabled, note=:note, updated_at=:t WHERE id=:id`, { ...row, id });
      audit(actor, 'rule.update', name, { kind, pattern, action });
    } else {
      rid = Number(db.run(`INSERT INTO rules(kind, name, pattern, ignore_case, action, replacement, enabled, note, created_at, updated_at)
              VALUES(:kind, :name, :pattern, :ignore_case, :action, :replacement, :enabled, :note, :t, :t)`, row).lastInsertRowid);
      audit(actor, 'rule.create', name, { kind, pattern, action });
    }
    invalidateRules();
    return rid;
  }

  function deleteRule(id, actor) {
    const r = db.get('SELECT * FROM rules WHERE id = :id', { id });
    if (!r) throw new UserError('规则不存在', 404);
    if (r.kind === 'builtin') throw new UserError('内置规则不能删除，可以停用');
    db.run('DELETE FROM rules WHERE id = :id', { id });
    audit(actor, 'rule.delete', r.name);
    invalidateRules();
  }

  function addWhitelist(value, note, actor) {
    const v = String(value || '').trim();
    if (!v) throw new UserError('白名单内容不能为空');
    if (v.length > 200) throw new UserError('白名单内容不能超过 200 个字符');
    db.run('INSERT INTO whitelist(value, note, created_at) VALUES(:v, :note, :t) ON CONFLICT(value) DO NOTHING', {
      v, note: String(note || '').slice(0, 200), t: now(),
    });
    audit(actor, 'whitelist.add', v);
    invalidateRules();
  }

  function removeWhitelist(id, actor) {
    const w = db.get('SELECT * FROM whitelist WHERE id = :id', { id });
    if (!w) return;
    db.run('DELETE FROM whitelist WHERE id = :id', { id });
    audit(actor, 'whitelist.remove', w.value);
    invalidateRules();
  }

  // ---------- 报告查询 ----------
  const REPORT_COLS = `r.*, v.seq AS cur_seq, v.label AS cur_label, v.doc_date AS cur_doc_date, v.words AS cur_words,
    v.created_at AS cur_created_at, v.source_sha256 AS cur_source_sha256, v.hidden_sections AS cur_hidden_sections,
    (SELECT COUNT(*) FROM versions x WHERE x.report_id = r.id) AS version_count,
    (SELECT x.id FROM versions x WHERE x.report_id = r.id AND x.staged = 1) AS staged_version_id,
    (SELECT x.seq FROM versions x WHERE x.report_id = r.id AND x.staged = 1) AS staged_seq`;

  function getReport(id) {
    return db.get(`SELECT ${REPORT_COLS} FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id WHERE r.id = :id`, { id: Number(id) }) || null;
  }

  function getReportBySlug(slug) {
    return db.get(`SELECT ${REPORT_COLS} FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id WHERE r.slug = :slug`, { slug: String(slug) }) || null;
  }

  // 短链接 /s/<短码> 解析；格式不符的直接返回 null，不查库
  function getReportByShortCode(code) {
    if (!isShortCode(code)) return null;
    return db.get(`SELECT ${REPORT_COLS} FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id WHERE r.short_code = :code`, { code }) || null;
  }

  // 分配一个未被占用的短码；组合约 3.1×10¹⁰ 种，碰撞概率极低，重试只为兜底
  function uniqueShortCode() {
    for (let i = 0; i < 20; i++) {
      const code = newShortCode();
      if (!db.get('SELECT 1 AS x FROM reports WHERE short_code = :code', { code })) return code;
    }
    throw new Error('无法分配短链接短码');
  }

  // 启动时为没有短码的报告补齐（v18 迁移前的存量报告）；短码一经分配不再变化，改链接标识不影响短链接
  function assignShortCodes() {
    const rows = db.all('SELECT id FROM reports WHERE short_code IS NULL');
    if (!rows.length) return 0;
    db.tx(() => {
      for (const r of rows) db.run('UPDATE reports SET short_code = :code WHERE id = :id AND short_code IS NULL', { code: uniqueShortCode(), id: r.id });
    });
    return rows.length;
  }

  function findBySourceKey(key) {
    return db.get('SELECT * FROM reports WHERE source_key = :key ORDER BY updated_at DESC LIMIT 1', { key }) || null;
  }

  // 分组和平铺查询共用筛选条件，避免搜索、标签与可见性范围不一致
  function reportFilter(opts) {
    const where = [];
    const p = {};
    const mcpScope = mcpReadScopeOf(opts);
    if (opts.publicOnly) where.push("r.status = 'published' AND r.visibility = 'public'");
    else if (mcpScope) where.push(MCP_READ_SCOPE_SQL[mcpScope]);
    if (opts.status) { where.push('r.status = :status'); p.status = opts.status; }
    if (Number.isSafeInteger(opts.excludeReportId) && opts.excludeReportId > 0) {
      where.push('r.id != :excludeReportId');
      p.excludeReportId = opts.excludeReportId;
    }
    const cat = normCategory(opts.category);
    if (cat) { where.push('r.category = :category'); p.category = cat; }
    if (opts.tag) { where.push("(',' || r.tags || ',') LIKE :tag ESCAPE '\\'"); p.tag = `%,${likeEscape(opts.tag)},%`; }
    if (opts.q) {
      const terms = String(opts.q).trim().split(/\s+/).filter(Boolean).slice(0, 5);
      terms.forEach((t, i) => {
        where.push(`(r.title LIKE :q${i} ESCAPE '\\' OR r.summary LIKE :q${i} ESCAPE '\\' OR r.tags LIKE :q${i} ESCAPE '\\' OR v.content LIKE :q${i} ESCAPE '\\')`);
        p[`q${i}`] = `%${likeEscape(t)}%`;
      });
    }
    if (opts.since) {
      // 时间窗口在当前版本创建时间或首次上架时间上过滤；条件在 COUNT(*) 与分页查询中共用，total 与页数据一致。
      const col = opts.timeBasis === 'published' ? 'r.published_at' : 'v.created_at';
      where.push(`${col} >= :since`);
      p.since = String(opts.since);
    }
    return { whereSql: where.length ? 'WHERE ' + where.join(' AND ') : '', params: p };
  }

  function reportOrder(opts) {
    const mcpScope = mcpReadScopeOf(opts);
    if (opts.timeBasis === 'published') return 'r.published_at DESC, r.id DESC';
    if (opts.timeBasis === 'updated' || opts.latest) return 'v.created_at DESC, r.id DESC';
    return opts.publicOnly || mcpScope
      // 文档未标注日期时按首次上架日期排序；不用 updated_at，否则补充脱敏、改标签都会让旧报告跳到最前
      ? 'r.pinned DESC, COALESCE(v.doc_date, substr(COALESCE(r.published_at, r.created_at), 1, 10)) DESC, r.created_at DESC, r.id DESC'
      : 'r.updated_at DESC, r.id DESC';
  }

  // 供内部执行器检索使用：只匹配前台可见正文（与 getReport 共用版本目录校准与更新历史隐藏规则），不改变原始 content。
  function visibleContentForSearch(report, content, toc, globalHistory = null) {
    const raw = String(content ?? '');
    if (!raw) return '';
    try {
      const visible = extractMarkdownSection(raw, {
        title: report?.title || '',
        hideHistory: true,
        history: historyOptions(report, globalHistory),
        expectedToc: parseVisibleToc(toc),
      }).content;
      return visible.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, ' ');
    } catch {
      // 解析失败时拒绝回退原文，避免隐藏历史或损坏文档绕过可见性规则。
      return '';
    }
  }

  function listReportsByVisibleContent(opts) {
    const terms = [...new Set(String(opts.q || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5))];
    // 保留 SQL 关键词条件作为候选预筛，但只执行一次并按既有顺序取得轻量候选 ID；
    // 随后按固定批次读取对应正文与目录，避免每批重复整库筛选/排序或一次性载入全部正文。
    const { whereSql, params } = reportFilter(opts);
    const pageSize = Math.min(pageInteger(opts.pageSize, 20), 2000);
    const requested = pageInteger(opts.page, 1);
    const clampPage = opts.clampPage !== false;
    const globalHistory = historyRules();
    const attachVisible = (row, visible) => {
      Object.defineProperty(row, VISIBLE_SEARCH_TEXT, { value: visible, enumerable: false, configurable: true });
    };
    const candidateIds = db.all(`SELECT r.id AS id
      FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id
      ${whereSql} ORDER BY ${reportOrder(opts)}`, params).map((row) => row.id);
    let total = 0;
    let currentPageRows = [];
    let lastPageRows = [];
    for (let offset = 0; offset < candidateIds.length; offset += VISIBLE_SEARCH_BATCH_SIZE) {
      const ids = candidateIds.slice(offset, offset + VISIBLE_SEARCH_BATCH_SIZE);
      const placeholders = ids.map((_, index) => `:id${index}`).join(', ');
      const idParams = Object.fromEntries(ids.map((id, index) => [`id${index}`, id]));
      const batch = db.all(`SELECT ${REPORT_COLS}, v.content AS search_content, v.toc AS search_toc
        FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id
        WHERE r.id IN (${placeholders})`, idParams);
      const rowsById = new Map(batch.map((row) => [row.id, row]));
      for (const id of ids) {
        const row = rowsById.get(id);
        if (!row) continue;
        const content = row.search_content;
        const toc = row.search_toc;
        delete row.search_content;
        delete row.search_toc;
        const metaText = [row.title || '', row.summary || '', row.tags || ''].join('\n').toLowerCase();
        const missing = terms.filter((term) => !metaText.includes(term));
        let visible = null;
        if (missing.length) {
          visible = visibleContentForSearch(row, content, toc, globalHistory);
          const haystack = metaText + '\n' + visible.toLowerCase();
          if (!terms.every((term) => haystack.includes(term))) continue;
          attachVisible(row, visible);
        }
        total += 1;
        if ((total - 1) % pageSize === 0) lastPageRows = [];
        const pageOfRow = Math.floor((total - 1) / pageSize) + 1;
        if (pageOfRow === requested) {
          if (visible === null) {
            visible = visibleContentForSearch(row, content, toc, globalHistory);
            attachVisible(row, visible);
          }
          currentPageRows.push(row);
        }
        lastPageRows.push(row);
      }
    }
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const page = clampPage ? Math.min(requested, pages) : requested;
    let rows;
    if (clampPage && requested > pages) {
      rows = lastPageRows;
      for (const row of rows) {
        if (row[VISIBLE_SEARCH_TEXT] === undefined) {
          const version = row.current_version_id ? getVersionById(row.current_version_id) : null;
          attachVisible(row, version ? visibleContentForSearch(row, version.content, version.toc, globalHistory) : '');
        }
      }
    } else if (!clampPage && (total === 0 || requested > pages)) {
      rows = [];
    } else {
      rows = currentPageRows;
    }
    return { rows, total, page, pageSize, pages };
  }

  /**
   * 报告列表
   * opts: { publicOnly, status, category, tag, q, page, pageSize, since, timeBasis, clampPage, visibleContentOnly }
   */
  function listReports(opts = {}) {
    if (opts.visibleContentOnly) return listReportsByVisibleContent(opts);
    const { whereSql, params } = reportFilter(opts);
    const pageSize = Math.min(pageInteger(opts.pageSize, 20), 2000);
    const total = db.get(`SELECT COUNT(*) AS n FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id ${whereSql}`, params).n;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const requested = pageInteger(opts.page, 1);
    const page = opts.clampPage === false ? requested : Math.min(requested, pages);
    const rows = opts.clampPage === false && (total === 0 || page > pages)
      ? []
      : db.all(`SELECT ${REPORT_COLS} FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id
          ${whereSql} ORDER BY ${reportOrder(opts)} LIMIT :limit OFFSET :offset`, { ...params, limit: pageSize, offset: (page - 1) * pageSize });
    return { rows, total, page, pageSize, pages };
  }

  // 当前页批量读取分组公开元数据，避免逐行查询；只返回 slug/title，不暴露主报告或成员统计。
  function getGroupsByIds(ids) {
    const list = [...new Set((Array.isArray(ids) ? ids : [])
      .map((id) => Number(id))
      .filter((id) => Number.isSafeInteger(id) && id > 0))];
    const map = new Map();
    if (!list.length) return map;
    const params = Object.fromEntries(list.map((id, i) => [`g${i}`, id]));
    const rows = db.all(`SELECT id, slug, title FROM report_groups WHERE id IN (${list.map((_, i) => `:g${i}`).join(',')})`, params);
    for (const row of rows) map.set(row.id, { slug: row.slug, title: row.title });
    return map;
  }

  // 若查询命中正文，优先选取能解释最多查询词的片段；内部检索可只使用前台可见正文
  function snippet(reportId, q, { visibleContentOnly = false, visibleText, mcpReadScope, currentVersionId } = {}) {
    const mcpScope = mcpReadScopeOf({ mcpReadScope });
    const terms = [...new Set(String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5))];
    if (!terms.length) return '';
    let text;
    if (visibleContentOnly) {
      if (typeof visibleText === 'string') {
        text = visibleText;
      } else {
        const report = getReport(reportId);
        const version = report ? getVersionById(report.current_version_id) : null;
        if (!version) return '';
        text = visibleContentForSearch(report, version.content, version.toc);
      }
    } else if (mcpScope) {
      if (!Number.isSafeInteger(currentVersionId) || currentVersionId <= 0) return '';
      const row = db.get(`SELECT v.content FROM reports r JOIN versions v ON v.id = r.current_version_id AND v.report_id = r.id
        WHERE r.id = :id AND v.id = :versionId AND ${MCP_READ_SCOPE_SQL[mcpScope]}`,
      { id: reportId, versionId: currentVersionId });
      if (!row) return '';
      text = String(row.content).replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, ' ');
    } else {
      const row = db.get('SELECT v.content FROM reports r JOIN versions v ON v.id = r.current_version_id WHERE r.id = :id', { id: reportId });
      if (!row) return '';
      // 内联图片载荷不参与检索与片段展示，避免 base64 乱码污染搜索结果。
      text = String(row.content).replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, ' ');
    }
    const content = text.toLowerCase();
    let best = null;
    for (const term of terms) {
      let from = 0;
      for (let n = 0; n < 4; n++) {
        const i = content.indexOf(term, from);
        if (i < 0) break;
        const start = Math.max(0, i - 45);
        const end = Math.min(content.length, start + 170);
        const window = content.slice(start, end);
        const score = terms.filter((t) => window.includes(t)).length;
        if (!best || score > best.score) best = { start, end, score };
        from = i + term.length;
      }
    }
    if (!best) return '';
    const s = text.slice(best.start, best.end).replace(/[#>*`|_\-\n\r]+/g, ' ').replace(/\s+/g, ' ').trim();
    return (best.start ? '…' : '') + s + (best.end < content.length ? '…' : '');
  }

  function publicTags(category) {
    const cat = normCategory(category);
    const rows = cat
      ? db.all("SELECT tags FROM reports WHERE status = 'published' AND visibility = 'public' AND tags != '' AND category = :cat", { cat })
      : db.all("SELECT tags FROM reports WHERE status = 'published' AND visibility = 'public' AND tags != ''");
    const count = {};
    for (const r of rows) for (const t of r.tags.split(',')) if (t) count[t] = (count[t] || 0) + 1;
    return Object.entries(count).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh')).map(([name, n]) => ({ name, n }));
  }

  // sitemap：只列读者无需口令即可访问的规范页面。lastmod 取公开报告当前版本的生成时间；
  // 分组取其中公开报告的最新时间。上限低于协议的 50 000 条，留出固定页面与分组的余量
  function sitemapEntries() {
    const pub = "r.status = 'published' AND r.visibility = 'public'";
    const reports = db.all(`SELECT r.slug, v.created_at AS lastmod FROM reports r JOIN versions v ON v.id = r.current_version_id
      WHERE ${pub} ORDER BY v.created_at DESC, r.id DESC LIMIT 49000`);
    const groups = db.all(`SELECT g.slug, MAX(v.created_at) AS lastmod FROM report_groups g
      JOIN reports r ON r.group_id = g.id JOIN versions v ON v.id = r.current_version_id
      WHERE ${pub} GROUP BY g.id ORDER BY lastmod DESC, g.id DESC`);
    return { reports, groups };
  }

  // 前台公开报告的分类计数
  function publicCounts() {
    const rows = db.all("SELECT category, COUNT(*) AS n FROM reports WHERE status = 'published' AND visibility = 'public' GROUP BY category");
    const byCat = {};
    let all = 0;
    for (const r of rows) { byCat[r.category] = r.n; all += r.n; }
    const last = db.get(`SELECT MAX(v.created_at) AS t FROM reports r JOIN versions v ON v.id = r.current_version_id
      WHERE r.status = 'published' AND r.visibility = 'public'`);
    return { all, byCat, lastUpdated: last ? last.t : null };
  }

  /**
   * 首页清单
   * 分组呈现（默认）：每组以主报告代表，放在主报告的排序位置；同组其他命中的报告依附其下
   * 平铺呈现（opts.flat）：逐篇列出，附带所属分组信息
   * 返回 { items: [{ type: 'report', report, group? } | { type: 'group', group, main, attached, total }], total, reports, page, pages }
   */
  function listFolded(opts = {}) {
    const { whereSql, params } = reportFilter(opts);
    const counts = db.get(`SELECT COUNT(*) AS reports,
      COUNT(DISTINCT r.group_id) + COALESCE(SUM(r.group_id IS NULL), 0) AS folded
      FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id ${whereSql}`, params);
    const total = opts.flat ? counts.reports : counts.folded;
    const pageSize = Math.min(pageInteger(opts.pageSize, 20), 200);
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(pageInteger(opts.page, 1), pages);
    const pageParams = { ...params, limit: pageSize, offset: (page - 1) * pageSize };

    // 先在完整筛选结果中选主报告，再按主报告位置分页；只读取当前页的报告详情
    // 主报告未命中或不可见时，与 pickPrimary 一样回退到组内顺序第一篇
    const rows = opts.flat
      ? db.all(`SELECT ${REPORT_COLS} FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id
          ${whereSql} ORDER BY ${reportOrder(opts)} LIMIT :limit OFFSET :offset`, pageParams)
      : db.all(`WITH candidates AS (
          SELECT r.id, r.group_id,
            ROW_NUMBER() OVER (PARTITION BY r.group_id ORDER BY
              CASE WHEN r.id = g.primary_report_id THEN 0 ELSE 1 END, r.group_order, r.id) AS group_rank
          FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id
          LEFT JOIN report_groups g ON g.id = r.group_id ${whereSql}
        )
        SELECT ${REPORT_COLS} FROM candidates c JOIN reports r ON r.id = c.id
        LEFT JOIN versions v ON v.id = r.current_version_id
        WHERE c.group_id IS NULL OR c.group_rank = 1
        ORDER BY ${reportOrder(opts)} LIMIT :limit OFFSET :offset`, pageParams);

    const gids = [...new Set(rows.map((r) => r.group_id).filter(Boolean))];
    const groupParams = Object.fromEntries(gids.map((id, i) => [`g${i}`, id]));
    const groupIdsSql = gids.map((_, i) => `:g${i}`).join(',');
    const groups = new Map();
    const matched = new Map();
    if (gids.length) {
      if (opts.flat) {
        for (const g of db.all(`SELECT * FROM report_groups WHERE id IN (${groupIdsSql})`, groupParams)) groups.set(g.id, g);
      } else {
        // 一次查询当前页所有分组及完整可见成员数量，数量不受搜索/标签/分类筛选影响
        const groupRows = db.all(`SELECT g.*, COUNT(r.id) AS member_count FROM report_groups g
          LEFT JOIN reports r ON r.group_id = g.id ${opts.publicOnly ? "AND r.status = 'published' AND r.visibility = 'public'" : ''}
          WHERE g.id IN (${groupIdsSql}) GROUP BY g.id`, groupParams);
        for (const { member_count, ...g } of groupRows) groups.set(g.id, { group: g, total: member_count });
        const members = db.all(`SELECT ${REPORT_COLS} FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id
          ${whereSql} ${whereSql ? 'AND' : 'WHERE'} r.group_id IN (${groupIdsSql})
          ORDER BY r.group_order, r.id`, { ...params, ...groupParams });
        for (const r of members) {
          if (!matched.has(r.group_id)) matched.set(r.group_id, []);
          matched.get(r.group_id).push(r);
        }
      }
    }
    const items = rows.map((r) => {
      if (opts.flat) return { type: 'report', report: r, group: groups.get(r.group_id) || null };
      if (!r.group_id) return { type: 'report', report: r };
      const { group, total } = groups.get(r.group_id);
      return { type: 'group', group, main: r, attached: matched.get(r.group_id).filter((m) => m.id !== r.id), total };
    });
    return { items, total, reports: counts.reports, page, pages, pageSize };
  }

  // 无标签报告的当前版本：仪表盘计数与一键补充共用同一口径（没有当前版本的报告无法按正文建议）。
  // 只返回轻量标识，正文按篇读取，避免首页一次性载入所有报告正文。
  function untaggedRows() {
    return db.all(`SELECT r.id, r.slug, r.title FROM reports r
      JOIN versions v ON v.id = r.current_version_id WHERE r.tags = '' ORDER BY r.updated_at DESC`);
  }
  function untaggedContent(id) {
    return db.get('SELECT v.content FROM reports r JOIN versions v ON v.id = r.current_version_id WHERE r.id = :id', { id })?.content || '';
  }
  function tagSuggestion(row) {
    return normTags(suggestTags(row.title, row.content ?? untaggedContent(row.id), { extra: extraTags }));
  }
  // 统计里区分“无标签”与“可按词表补充”：避免出现“显示 N 篇、点击补充 0 篇”的矛盾
  function untaggedSummary() {
    const items = untaggedRows().map((row) => ({ id: row.id, title: row.title, tags: tagSuggestion({ ...row, content: untaggedContent(row.id) }) }));
    return {
      total: items.length,
      taggable: items.filter((item) => item.tags).length,
      unmatched: items.filter((item) => !item.tags).map(({ id, title }) => ({ id, title })),
    };
  }

  function stats() {
    const untagged = untaggedSummary();
    return {
      ...db.get(`SELECT
        (SELECT COUNT(*) FROM reports) AS reports,
        (SELECT COUNT(*) FROM reports WHERE status = 'published') AS published,
        (SELECT COUNT(*) FROM versions) AS versions,
        (SELECT COUNT(*) FROM drafts) AS drafts`),
      untagged: untagged.total,
      taggable: untagged.taggable,
      untaggedUnmatched: untagged.unmatched,
    };
  }

  // ---------- 版本 ----------
  function listVersions(reportId) {
    return db.all(`SELECT id, report_id, seq, label, doc_date, words, source_name, source_sha256, content_sha256, redactions,
      scan_summary, note, public_visible, notify, staged, staged_meta, created_at, created_by FROM versions WHERE report_id = :id ORDER BY seq DESC`, { id: Number(reportId) });
  }

  function getVersion(reportId, seq) {
    return db.get('SELECT * FROM versions WHERE report_id = :id AND seq = :seq', { id: Number(reportId), seq: Number(seq) }) || null;
  }

  function getVersionById(id) {
    return db.get('SELECT * FROM versions WHERE id = :id', { id: Number(id) }) || null;
  }

  // 报告的最新版本：有暂存版本时为暂存版本，否则为当前版本。再审议与暂存修改都以它为输入
  function headVersionId(report) {
    return report ? headOf(readVersionState(db, report.id)) : null;
  }

  function publicVersions(reportId) {
    return db.all(`SELECT v.seq, v.label, v.doc_date, v.created_at FROM versions v JOIN reports r ON r.id = v.report_id
      WHERE v.report_id = :id AND (v.public_visible = 1 OR v.id = r.current_version_id) ORDER BY v.seq DESC`, { id: Number(reportId) });
  }

  // ---------- 前台隐藏版本与更新历史 ----------
  // 全局词表存于 meta：hide 为补充隐藏的标题词，keep 为例外词（不隐藏）；单篇设置存于 reports
  function historyRules() {
    try {
      const v = JSON.parse(db.getMeta('history_rules') || '{}');
      return { hide: Array.isArray(v.hide) ? v.hide : [], keep: Array.isArray(v.keep) ? v.keep : [] };
    } catch {
      return { hide: [], keep: [] };
    }
  }
  function reportHistoryHide(report) {
    try { const v = JSON.parse(report?.history_hide || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
  }
  // 某篇报告的识别规则：全局词表加本篇补充隐藏的标题；report 为空时只用全局词表（待审预览、议题结果）
  function historyOptions(report, rules = null) {
    const g = rules || historyRules();
    return { hide: [...g.hide, ...reportHistoryHide(report)], keep: g.keep, mode: report?.history_mode || 'auto' };
  }
  // 存储的 HTML 供前台阅读：按识别规则隐藏版本与更新历史章节，原文 content 保持不变。
  // 版本资格默认禁用（Fail-Closed），并受全局紧急禁图状态与当前大小上限约束。
  function renderForReader(content, report, { allowDataImages = false } = {}) {
    const policy = inlineImagePolicy();
    return renderMarkdown(content, {
      title: report.title, hideHistory: true, history: historyOptions(report),
      allowDataImages: !!allowDataImages && policy.enabled,
      imageLimits: inlineImageLimits(policy),
    });
  }
  // 标记需重渲染的版本并立即重渲染；reportId 为空时为全部报告
  function rerenderReports(reportId = null) {
    if (reportId == null) db.run('UPDATE versions SET render_rev = 0');
    else db.run('UPDATE versions SET render_rev = 0 WHERE report_id = :id', { id: Number(reportId) });
    return rerenderStale();
  }
  function termsOrFail(input, what) {
    const { terms, errors } = parseTerms(input);
    if (errors.length) throw new UserError(`${what}：${errors.slice(0, 3).join('；')}`);
    return terms;
  }
  function saveHistoryRules({ hide, keep }, actor) {
    const rules = { hide: termsOrFail(hide, '补充隐藏的标题词'), keep: termsOrFail(keep, '不隐藏的标题词') };
    db.setMeta('history_rules', JSON.stringify(rules));
    const n = rerenderReports();
    audit(actor, 'history.rules', '', { hide: rules.hide.length, keep: rules.keep.length, rerendered: n });
    return { ...rules, rerendered: n };
  }
  function setReportHistory(id, { mode, hide }, actor) {
    const r = getReport(id);
    if (!r) throw new UserError('报告不存在', 404);
    if (!['auto', 'keep'].includes(mode)) throw new UserError('隐藏方式无效');
    const terms = termsOrFail(hide, '本篇补充隐藏的章节标题');
    const beforePaths = reportPublicPaths(db, r.id);
    db.run('UPDATE reports SET history_mode = :mode, history_hide = :hide, updated_at = :t WHERE id = :id', {
      mode, hide: JSON.stringify(terms), t: now(), id: r.id,
    });
    const n = rerenderReports(r.id);
    const afterPaths = reportPublicPaths(db, r.id);
    audit(actor, 'report.history', r.slug, { mode, hide: terms.length, rerendered: n });
    notifyReportChange(r.id, r.slug, beforePaths, afterPaths, 'report.history');
    return { mode, hide: terms, rerendered: n };
  }
  // 后台核对：各报告当前版本在前台隐藏的章节
  function historyOverview() {
    return db.all(`SELECT r.id, r.slug, r.title, r.status, r.visibility, r.history_mode, r.history_hide, v.hidden_sections
      FROM reports r LEFT JOIN versions v ON v.id = r.current_version_id ORDER BY r.updated_at DESC`)
      .map((row) => ({ ...row, history_hide: reportHistoryHide(row), hidden_sections: parseList(row.hidden_sections) }));
  }
  const parseList = (v) => { try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch { return []; } };

  // notify：该版本是否通知订阅者（恢复旧版本、补充脱敏等对读者无实质变化的版本传 false）
  // stage 为真时生成暂存版本：不替换当前版本，取代该报告原有的暂存版本（原暂存版本转为普通归档版本）；
  // stageMeta 为随该版本提交的报告信息，上线时应用
  function insertVersion(report, { content, label, docDate, sourceName, sourceSha, redactions, scanSummary, note, actor, notify = true, stage = false, stageMeta = null, allowDataImages = false }) {
    const r = renderForReader(content, report, { allowDataImages });
    const seq = (db.get('SELECT MAX(seq) AS m FROM versions WHERE report_id = :id', { id: report.id }).m || 0) + 1;
    const t = now();
    if (stage) db.run('UPDATE versions SET staged = 0, staged_meta = NULL, stage_token = NULL WHERE report_id = :rid AND staged = 1', { rid: report.id });
    const vid = Number(db.run(`INSERT INTO versions(report_id, seq, label, doc_date, content, html, toc, render_rev, words,
        source_name, source_sha256, content_sha256, redactions, scan_summary, note, public_visible, created_at, created_by, hidden_sections, notify,
        staged, staged_meta, stage_token, allow_data_images)
      VALUES(:rid, :seq, :label, :docDate, :content, :html, :toc, :rev, :words, :sourceName, :sourceSha, :contentSha,
        :redactions, :scanSummary, :note, 0, :t, :actor, :hidden, :notify, :staged, :stagedMeta, :token, :allowDataImages)`, {
      rid: report.id, seq, label: label || null, docDate: docDate || null, content, html: r.html, toc: JSON.stringify(r.toc),
      hidden: JSON.stringify(r.hiddenSections),
      rev: RENDER_REV, words: r.words, sourceName: sourceName || null, sourceSha: sourceSha || null, contentSha: sha256(content),
      redactions: redactions || 0, scanSummary: JSON.stringify(scanSummary || {}), note: note || null, t, actor: actor || null,
      notify: notify ? 1 : 0, staged: stage ? 1 : 0, stagedMeta: stage && stageMeta ? JSON.stringify(stageMeta) : null,
      token: stage ? randomBytes(12).toString('base64url') : null, allowDataImages: allowDataImages ? 1 : 0,
    }).lastInsertRowid);
    if (stage) db.run('UPDATE reports SET updated_at = :t WHERE id = :rid', { t, rid: report.id });
    else db.run('UPDATE reports SET current_version_id = :vid, updated_at = :t WHERE id = :rid', { vid, t, rid: report.id });
    return { id: vid, seq };
  }

  function setVersionVisible(versionId, visible, actor) {
    const v = getVersionById(versionId);
    if (!v) throw new UserError('版本不存在', 404);
    if (v.staged && visible) throw new UserError('暂存版本上线前不能对读者公开');
    if (visible && v.allow_data_images === 1) {
      checkInlineImages(v.content, true, { status: 409, label: `r${v.seq}` });
    }
    const nextVisible = visible ? 1 : 0;
    const changed = Number(v.public_visible || 0) !== nextVisible;
    const beforePaths = changed ? reportPublicPaths(db, v.report_id) : [];
    db.run('UPDATE versions SET public_visible = :vis WHERE id = :id', { vis: nextVisible, id: v.id });
    audit(actor, visible ? 'version.show' : 'version.hide', `report#${v.report_id} r${v.seq}`);
    if (changed) {
      const r = getReport(v.report_id);
      const afterPaths = reportPublicPaths(db, v.report_id);
      notifyReportChange(v.report_id, r?.slug || '', beforePaths, afterPaths, 'version.visibility');
    }
  }

  function deleteVersion(versionId, actor) {
    const v = getVersionById(versionId);
    if (!v) throw new UserError('版本不存在', 404);
    const r = getReport(v.report_id);
    if (r.current_version_id === v.id) throw new UserError('当前版本不能删除；请先恢复其他版本或删除整篇报告');
    const publicVersion = !v.staged && Number(v.public_visible) === 1;
    const beforePaths = publicVersion ? reportPublicPaths(db, r.id) : [];
    db.run('UPDATE topics SET report_version_id = NULL WHERE report_version_id = :id', { id: v.id });
    db.run('DELETE FROM versions WHERE id = :id', { id: v.id });
    audit(actor, v.staged ? 'version.discard' : 'version.delete', `${r.slug} r${v.seq}`);
    if (publicVersion) {
      const afterPaths = reportPublicPaths(db, r.id);
      notifyReportChange(r.id, r.slug, beforePaths, afterPaths, 'version.delete');
    }
  }

  // 暂存版本上线：成为当前版本，并应用随它提交的报告信息。上线时间作为该版本的生成时间（页面修改时间、
  // 站点地图取此值）；暂存后又有新版本上线时，序号顺延到最新，保证当前版本序号最大，订阅通知按序号判断。
  // 暂存期间规则可能变化：上线前按最新规则复查，审核时明确保留的命中除外；有须人工确认的新命中时拒绝上线，
  // 其余新命中按默认处置补充脱敏
  function promoteVersion(versionId, { notify, publish = false } = {}, actor) {
    let mutation = null;
    const result = db.tx(() => {
      const v = getVersionById(versionId);
      if (!v) throw new UserError('版本不存在', 404);
      if (!v.staged) throw new UserError('该版本不是暂存版本，已上线的旧版本请使用“恢复”', 409);
      const report = getReport(v.report_id);
      const meta = stagedMeta(v);
      const kept = new Set(Array.isArray(meta.kept) ? meta.kept : []);
      const scanned = scanText(v.content);
      const fresh = scanned.hits.filter((h) => h.action !== 'warn' && !kept.has(h.text));
      const blocked = fresh.filter((h) => h.action === 'block').length;
      if (blocked) throw new UserError(`按最新脱敏规则，暂存版本有 ${blocked} 处须人工确认的敏感信息，请点“修改”在审核页处置后再上线`, 409);
      const keep = Object.fromEntries(scanned.hits.filter((h) => !fresh.includes(h)).map((h) => [h.fp, 'keep']));
      const { content, masked } = fresh.length ? applyDecisions(v.content, scanned.hits, keep) : { content: v.content, masked: 0 };
      // 暂存版本上线前按当前最新策略复核最终正文（含补充脱敏后的结果）。
      checkInlineImages(content, Boolean(v.allow_data_images), { status: 409, label: '暂存版本正文' });
      const beforePaths = reportPublicPaths(db, report.id);
      const t = now();
      db.run(`UPDATE reports SET title = :title, summary = :summary, category = :category, tags = :tags, updated_at = :t WHERE id = :id`, {
        title: maskText(String(meta.title || report.title).slice(0, 200)), summary: maskText(String(meta.summary ?? report.summary).slice(0, 400)),
        category: normCategory(meta.category) || report.category, tags: normTags(maskText(meta.tags !== undefined ? normTags(meta.tags) : report.tags)), t, id: report.id,
      });
      const updated = getReport(report.id);
      const max = db.get('SELECT MAX(seq) AS m FROM versions WHERE report_id = :id', { id: report.id }).m;
      const seq = v.seq === max ? v.seq : max + 1;
      // 上线时按报告当前的标题与前台隐藏设置重新渲染，与普通新版本一致
      const r = renderForReader(content, updated, { allowDataImages: Boolean(v.allow_data_images) });
      db.run(`UPDATE versions SET seq = :seq, staged = 0, staged_meta = NULL, stage_token = NULL, notify = :notify, created_at = :t, html = :html, toc = :toc,
        words = :words, hidden_sections = :hidden, render_rev = :rev, content = :content, content_sha256 = :sha,
        redactions = redactions + :masked WHERE id = :id`, {
        seq, notify: (notify ?? !!v.notify) ? 1 : 0, t, html: r.html, toc: JSON.stringify(r.toc), words: r.words,
        hidden: JSON.stringify(r.hiddenSections), rev: RENDER_REV, content, sha: sha256(content), masked, id: v.id,
      });
      db.run('UPDATE reports SET current_version_id = :vid, updated_at = :t WHERE id = :id', { vid: v.id, t, id: report.id });
      // 暂存版本上线切换当前版本的同一事务内，按实际生效正文首次补写来源键（仅解读报告，且不覆盖已有非空值）
      const promotedSourceNorm = updated.category === 'interpretation' ? extractReportSourceUrl(content) : '';
      if (promotedSourceNorm) {
        db.run('UPDATE reports SET source_url_norm = COALESCE(source_url_norm, :src) WHERE id = :id', { src: promotedSourceNorm, id: report.id });
      }
      const published = !!publish && updated.status !== 'published';
      if (published) {
        // 首次/重新上架：所有随报告对读者可见的历史版本都必须符合当前限制。
        assertVisibleHistory(report.id, { excludeVersionId: v.id, status: 409 });
        db.run("UPDATE reports SET status = 'published', published_at = COALESCE(published_at, :t) WHERE id = :id", { t, id: report.id });
      }
      const afterPaths = reportPublicPaths(db, report.id);
      mutation = { reportId: report.id, slug: updated.slug, beforePaths, afterPaths, reason: 'version.promote' };
      audit(actor, 'version.promote', updated.slug, { seq: seq === v.seq ? `r${seq}` : `r${v.seq} → r${seq}`, publish: published, masked: masked || undefined });
      return { report: getReport(report.id), version: { id: v.id, seq }, published, masked };
    });
    if (mutation) notifyReportChange(mutation.reportId, mutation.slug, mutation.beforePaths, mutation.afterPaths, mutation.reason);
    return result;
  }

  // 暂存版本随版本提交的报告信息（标题、摘要、分类、标签及审核时保留原文的命中）
  function stagedMeta(v) {
    try { return (v && JSON.parse(v.staged_meta || '{}')) || {}; } catch { return {}; }
  }

  // 修改暂存版本：以其内容生成待审稿（归入原报告、默认再次暂存），在审核页编辑后重新检查并提交。
  // 待审稿记录生成时的版本状态，提交时核对未变。只复用版本状态与当前完全一致的修改稿；
  // 状态已变的旧修改稿不再复用，生成新稿，旧稿保留在待审核列表供管理员参考或丢弃
  function draftFromStaged(versionId, actor) {
    const v = getVersionById(versionId);
    if (!v) throw new UserError('版本不存在', 404);
    if (!v.staged) throw new UserError('只有暂存版本可以这样修改', 409);
    const state = readVersionState(db, v.report_id);
    const reusable = db.all(`SELECT id, meta, origin FROM drafts WHERE target_report_id = :rid AND json_extract(meta, '$.stageOf') = :vid
      ORDER BY created_at DESC`, { rid: v.report_id, vid: v.id })
      .find((d) => {
        if (!sameVersionState(JSON.parse(d.meta).stageState, state)) return false;
        // 复用前核对草稿资格与源版本一致；升级前无标记草稿不可借复用提权。
        return draftAllowsDataImages(d) === Boolean(v.allow_data_images);
      });
    if (reusable) return getDraft(reusable.id);
    const report = getReport(v.report_id);
    const meta = stagedMeta(v);
    return createDraft({
      sourceName: v.source_name || `${report.slug}.md`, raw: v.content, origin: 'web', actor,
      overrides: { target: report.id, title: meta.title, summary: meta.summary, category: meta.category, tags: meta.tags,
        stage: true, stageOf: v.id, stageState: state, notify: v.notify ? undefined : false,
        allowDataImages: Boolean(v.allow_data_images), deferInlineImageCheck: true },
    });
  }

  // 恢复旧版本：以旧内容生成一个新版本，历史保持线性可追溯
  function restoreVersion(versionId, actor) {
    let mutation = null;
    const result = db.tx(() => {
      const v = getVersionById(versionId);
      if (!v) throw new UserError('版本不存在', 404);
      if (v.staged) throw new UserError('暂存版本请使用“上线”', 409);
      const r = getReport(v.report_id);
      if (r.current_version_id === v.id) throw new UserError('该版本已是当前版本');
      // 资格为 0 的存量正文（旧 CLI/历史版本）派生时剥离遗留内联图，保留替代文字与代码；
      // 资格为 1 的版本按当前策略复核。源版本原文与资格保持不变。
      const allowDataImages = Boolean(v.allow_data_images);
      let content = v.content;
      let strippedImages = 0;
      if (!allowDataImages) ({ content, stripped: strippedImages } = stripInlineImages(content));
      checkInlineImages(content, allowDataImages, { status: 409, label: '恢复的版本正文' });
      const beforePaths = reportPublicPaths(db, r.id);
      const nv = insertVersion(r, {
        content, label: v.label, docDate: v.doc_date, sourceName: v.source_name, sourceSha: v.source_sha256,
        redactions: v.redactions, scanSummary: JSON.parse(v.scan_summary || '{}'),
        note: `恢复自 r${v.seq}${strippedImages ? `，已剥离 ${strippedImages} 处内联图片` : ''}`,
        actor, notify: false, allowDataImages,
      });
      const afterPaths = reportPublicPaths(db, r.id);
      mutation = { reportId: r.id, slug: r.slug, beforePaths, afterPaths, reason: 'version.restore' };
      audit(actor, 'version.restore', r.slug, `r${v.seq} → r${nv.seq}${strippedImages ? `，剥离 ${strippedImages} 处内联图片` : ''}`);
      return { ...nv, strippedImages };
    });
    if (mutation) notifyReportChange(mutation.reportId, mutation.slug, mutation.beforePaths, mutation.afterPaths, mutation.reason);
    return result;
  }

  // ---------- 报告维护 ----------
  function uniqueSlug(base, exceptId = null) {
    let slug = slugify(base);
    let n = 2;
    while (true) {
      const hit = db.get('SELECT id FROM reports WHERE slug = :slug', { slug });
      if (!hit || hit.id === exceptId) return slug;
      slug = `${slugify(base)}-${n++}`;
    }
  }

  function updateReport(id, patch, actor) {
    const r = getReport(id);
    if (!r) throw new UserError('报告不存在', 404);
    const next = {
      title: patch.title !== undefined ? maskText(String(patch.title).trim().slice(0, 200)) || r.title : r.title,
      summary: patch.summary !== undefined ? maskText(String(patch.summary).trim().slice(0, 400)) : r.summary,
      category: normCategory(patch.category) || r.category,
      tags: patch.tags !== undefined ? normTags(maskText(normTags(patch.tags))) : r.tags,
      visibility: ['public', 'private'].includes(patch.visibility) ? patch.visibility : r.visibility,
      pinned: patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : r.pinned,
      slug: r.slug,
      password_hash: r.password_hash,
    };
    if (patch.slug !== undefined && String(patch.slug).trim() && slugify(patch.slug) !== r.slug) {
      const s = slugify(patch.slug);
      const hit = db.get('SELECT id FROM reports WHERE slug = :s', { s });
      if (hit && hit.id !== r.id) throw new UserError(`链接标识“${s}”已被其他报告使用`);
      next.slug = s;
    }
    if (patch.password) {
      if (String(patch.password).length < REPORT_PASSWORD_MIN) throw new UserError(`访问口令至少 ${REPORT_PASSWORD_MIN} 个字符`);
      next.password_hash = hashPassword(patch.password);
    }
    if (patch.clearPassword) next.password_hash = null;
    const beforePaths = reportPublicPaths(db, r.id);
    db.run(`UPDATE reports SET title=:title, summary=:summary, category=:category, tags=:tags, visibility=:visibility,
      pinned=:pinned, slug=:slug, password_hash=:password_hash, updated_at=:t WHERE id=:id`, { ...next, t: now(), id: r.id });
    const afterPaths = reportPublicPaths(db, r.id);
    audit(actor, 'report.update', next.slug, {
      fields: Object.keys(patch).filter((k) => k !== 'password'), password: patch.password ? 'changed' : undefined,
    });
    notifyReportChange(r.id, next.slug, beforePaths, afterPaths, 'report.update');
    return getReport(r.id);
  }

  function setStatus(id, status, actor) {
    const r = getReport(id);
    if (!r) throw new UserError('报告不存在', 404);
    if (!['published', 'unpublished'].includes(status)) throw new UserError('无效状态');
    if (!r.current_version_id) throw new UserError('报告没有可发布的版本');
    // 首次上架或下架后重新上架：当前版本与所有可见历史版本都必须符合当前内联图片限制。
    if (status === 'published' && r.status !== 'published') {
      const current = getVersionById(r.current_version_id);
      if (current?.allow_data_images === 1) {
        checkInlineImages(current.content, true, { status: 409, label: `当前版本 r${current.seq}` });
      }
      assertVisibleHistory(r.id, { status: 409 });
    }
    const changed = r.status !== status;
    const beforePaths = changed ? reportPublicPaths(db, r.id) : [];
    const t = now();
    db.run(`UPDATE reports SET status = :status, published_at = COALESCE(published_at, :pub), updated_at = :t,
      hot = CASE WHEN :status = 'published' AND status = 'published' THEN hot ELSE 0 END WHERE id = :id`, {
      status, pub: status === 'published' ? t : null, t, id: r.id,
    });
    audit(actor, status === 'published' ? 'report.publish' : 'report.unpublish', r.slug);
    if (changed) {
      const afterPaths = reportPublicPaths(db, r.id);
      notifyReportChange(r.id, r.slug, beforePaths, afterPaths, 'report.status');
    }
    return getReport(r.id);
  }

  function setHot(id, hot, actor) {
    if (!(typeof hot === 'boolean' || hot === 1 || hot === 0)) throw new UserError('无效的热点标记参数', 400);
    const reportId = Number(id);
    if (!Number.isSafeInteger(reportId) || reportId <= 0) throw new UserError('报告不存在', 404);
    const nextHot = hot ? 1 : 0;
    return db.tx(() => {
      const r = getReport(reportId);
      if (!r) throw new UserError('报告不存在', 404);
      if (r.status !== 'published') throw new UserError('只有已上架的报告才能标记或取消热点', 409);
      if (Number(r.hot) !== nextHot) {
        // 仅更新 hot，不触碰 updated_at / published_at，避免改变后台列表排序与 NEW 首次上架口径
        db.run('UPDATE reports SET hot = :hot WHERE id = :id', { hot: nextHot, id: r.id });
        audit(actor, 'report.hot', r.slug, { hot: Boolean(nextHot) });
      }
      return getReport(r.id);
    });
  }

  function deleteReport(id, actor) {
    const r = getReport(id);
    if (!r) throw new UserError('报告不存在', 404);
    const beforePaths = reportPublicPaths(db, r.id);
    db.tx(() => {
      db.run('UPDATE reports SET current_version_id = NULL WHERE id = :id', { id: r.id });
      db.run('UPDATE topics SET report_version_id = NULL WHERE report_version_id IN (SELECT id FROM versions WHERE report_id = :id)', { id: r.id });
      db.run('DELETE FROM versions WHERE report_id = :id', { id: r.id });
      db.run('DELETE FROM reports WHERE id = :id', { id: r.id });
      db.run('UPDATE drafts SET target_report_id = NULL WHERE target_report_id = :id', { id: r.id });
    });
    notifyReportChange(r.id, r.slug, beforePaths, [], 'report.delete');
    audit(actor, 'report.delete', r.slug, { title: r.title, versions: r.version_count });
  }

  // ---------- 待审稿 ----------
  // 草稿 meta 中的议题关联身份：仅接受非再审议草稿，且同时具备有效正整数 topicId 与非空 topicPublicId；
  // 存在 topicKind 时只允许 discussion / interpretation，缺失时由 SQL 的 kind 条件兜底，绝不猜测 report_review。
  const DRAFT_TOPIC_KINDS = new Set(['discussion', 'interpretation']);
  function draftTopicRef(meta) {
    if (!meta || typeof meta !== 'object' || meta.reportReview) return null;
    const rawId = meta.topicId;
    const id = typeof rawId === 'number' ? rawId
      : (typeof rawId === 'string' && /^\d+$/.test(rawId) ? Number(rawId) : NaN);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    if (typeof meta.topicPublicId !== 'string' || !meta.topicPublicId) return null;
    if (meta.topicKind === undefined || meta.topicKind === null || meta.topicKind === '') {
      return { id, pid: meta.topicPublicId, kind: null };
    }
    if (typeof meta.topicKind !== 'string' || !DRAFT_TOPIC_KINDS.has(meta.topicKind)) return null;
    return { id, pid: meta.topicPublicId, kind: meta.topicKind };
  }

  function draftView(row) {
    if (!row) return null;
    const meta = JSON.parse(row.meta);
    const target = row.target_report_id ? getReport(row.target_report_id) : null;
    const result = scanText(row.raw);
    return { ...row, meta, target, scan: result };
  }

  /**
   * 新建待审稿
   * overrides: { slug, category, tags, title, summary, visibility, target: 'new' | reportId }
   */
  function createDraft({ sourceName, raw, origin = 'web', actor, overrides = {}, mcp }) {
    const text = String(raw || '').replace(/^﻿/, '').replace(/\r\n/g, '\n');
    if (!text.trim()) throw new UserError(`${sourceName || '内容'} 为空`);
    if (text.includes('\u0000')) throw new UserError(`${sourceName || '内容'} 不是文本文件`);
    if (mcp !== undefined && origin !== 'mcp') throw new UserError('mcp 元数据仅随 MCP 通道草稿保存');
    // 内联图片入口隔离：只有后台上传/粘贴（origin=web）可通过校验后携带图片；
    // 内部 draftFromStaged 拉取既有暂存正文时延后到保存/提交，避免升级前暂存无法修改。
    const deferInlineCheck = overrides.deferInlineImageCheck === true;
    const allowInlineImages = origin === 'web';
    if (!deferInlineCheck) {
      checkInlineImages(text, allowInlineImages, { label: sourceName || '内容' });
    }
    let m = extractMeta(text, sourceName || '', { history: historyOptions(null) });
    let target = null;
    if (overrides.target && overrides.target !== 'new') target = getReport(overrides.target);
    else if (overrides.target !== 'new') {
      target = overrides.slug ? getReportBySlug(slugify(overrides.slug)) : null;
      if (!target) target = findBySourceKey(m.sourceKey);
    }
    // 更新已有报告时，版本号、日期与摘要按该报告的单篇识别设置重新提取，与前台渲染一致
    if (target) {
      const t2 = extractMeta(text, sourceName || '', { history: historyOptions(target) });
      m = { ...m, label: t2.label, docDate: t2.docDate, summary: t2.summary };
    }
    // 数据库写入阶段纳入事务：新草稿、关联议题清标与审计原子提交，任一步失败整体回滚。
    return db.tx(() => {
      const meta = {
        title: maskText(overrides.title || m.title),
        summary: maskText(overrides.summary || m.summary),
        label: m.label,
        docDate: m.docDate,
        sourceKey: target ? target.source_key : m.sourceKey,
        slug: target ? target.slug : (overrides.slug ? slugify(overrides.slug) : m.slug),
        category: normCategory(overrides.category) || (target ? target.category : (normCategory(m.category) || fallbackCategory())),
        // 标签优先级：上传时指定 > 已有报告的标签 > 正文 front matter > 按内容建议
        tags: overrides.tags !== undefined ? normTags(overrides.tags)
          : (target && target.tags ? target.tags : normTags(m.tags.length ? m.tags : suggestTags(m.title, text, { extra: extraTags }))),
        visibility: ['public', 'private'].includes(overrides.visibility) ? overrides.visibility : (target ? target.visibility : 'public'),
        sourceSha: sha256(text),
        // 发布时指定的关联分组（名称或标识），提交时加入；没有则新建
        group: overrides.group ? String(overrides.group).trim().slice(0, 80) : undefined,
        groupOrder: overrides.groupOrder ? Number(overrides.groupOrder) : undefined,
        groupPrimary: overrides.groupPrimary ? true : undefined,
        topicId: overrides.topicId ? Number(overrides.topicId) : undefined,
        reportReview: overrides.reportReview ? true : undefined,
        topicPublicId: overrides.topicPublicId || undefined,
        topicKind: overrides.topicKind ? String(overrides.topicKind).slice(0, 40) : undefined,
        interpretationSourceUrlNorm: overrides.interpretationSourceUrlNorm
          ? String(overrides.interpretationSourceUrlNorm).slice(0, 2048) : undefined,
        formatCheck: overrides.formatCheck && typeof overrides.formatCheck === 'object' ? overrides.formatCheck : undefined,
        // 命令行 --no-notify：转入审核时作为审核页“通知订阅者”勾选框的默认值
        notify: overrides.notify === false ? false : undefined,
        // 审核页“提交方式”默认选暂存；stageOf 为修改来源的暂存版本，提交时核对它仍是最新版本
        stage: overrides.stage ? true : undefined,
        stageOf: overrides.stageOf ? Number(overrides.stageOf) : undefined,
        stageState: overrides.stageState || undefined,
        // 内联图渲染资格：默认禁用；仅后台上传/粘贴经校验后显式授予，派生草稿按源版本继承。
        allowDataImages: origin === 'web'
          ? (deferInlineCheck ? overrides.allowDataImages === true : true)
          : false,
        // MCP 通道草稿：待审查重去重键与待审原因（PR3 的发布工具写入，终态记录于 report_mcp_draft_outcomes）
        mcpClientId: mcp?.clientId ? String(mcp.clientId).slice(0, 256) : undefined,
        mcpSourceSha: mcp ? sha256(text) : undefined,
        mcpReason: mcp?.reason ? String(mcp.reason).slice(0, 40) : undefined,
      };
      const id = randomBytes(9).toString('base64url');
      const t = now();
      // 查重键与写入列同源：MCP 草稿的 created_by 固定为客户端标识（与 dedup 查询列一致，避免 PR3 传不同 actor 时查重失效）
      const createdBy = mcp?.clientId ? String(mcp.clientId).slice(0, 256) : (actor || null);
      // MCP 待审查重：同一客户端提交相同内容且仍有待审草稿时，返回原草稿（幂等回执，不重复建稿、不重复通知）
      if (mcp?.clientId) {
        for (const row of db.all(
          "SELECT * FROM drafts WHERE origin = 'mcp' AND created_by = :client ORDER BY created_at DESC LIMIT 50",
          { client: createdBy },
        )) {
          const rowMeta = JSON.parse(row.meta);
          if (rowMeta.mcpSourceSha === meta.mcpSourceSha) {
            const existing = draftView(row);
            return { ...existing, duplicate: true, mcp_reason: rowMeta.mcpReason || null };
          }
        }
      }
      db.run(`INSERT INTO drafts(id, source_name, raw, meta, target_report_id, origin, created_at, updated_at, created_by)
        VALUES(:id, :sourceName, :raw, :meta, :target, :origin, :t, :t, :actor)`, {
        id, sourceName: sourceName || null, raw: text, meta: JSON.stringify(meta), target: target ? target.id : null, origin, t, actor: createdBy,
      });
      // 新建关联草稿（含管理员重新送审、执行器完成建稿等路径）清除该议题的待审稿废弃标记；
      // 无关联议题、report_review 或身份/类型不匹配时不影响任何议题。
      const ref = draftTopicRef(meta);
      if (ref) {
        db.run(`UPDATE topics SET draft_discarded_at = NULL, updated_at = :t
          WHERE id = :id AND public_id = :pid
            AND kind IN ('discussion', 'interpretation')
            AND (:kind IS NULL OR kind = :kind)
            AND draft_discarded_at IS NOT NULL`, { t, id: ref.id, pid: ref.pid, kind: ref.kind });
      }
      audit(actor, 'draft.create', sourceName || id, { origin, target: target ? target.slug : null });
      return draftView(db.get('SELECT * FROM drafts WHERE id = :id', { id }));
    });
  }

  function getDraft(id) {
    return draftView(db.get('SELECT * FROM drafts WHERE id = :id', { id: String(id) }));
  }

  function listDrafts() {
    return db.all('SELECT id, source_name, meta, target_report_id, origin, created_at, updated_at, created_by FROM drafts ORDER BY created_at DESC')
      .map((d) => ({ ...d, meta: JSON.parse(d.meta), target: d.target_report_id ? getReport(d.target_report_id) : null }));
  }

  function updateDraftContent(id, raw, actor) {
    const d = db.get('SELECT * FROM drafts WHERE id = :id', { id });
    if (!d) throw new UserError('待审稿不存在或已处理', 404);
    const savedMeta = JSON.parse(d.meta);
    if (savedMeta.reportReview) throw new UserError('审议终稿不能直接改写，请从原报告重新提交审议', 409);
    const text = String(raw || '').replace(/\r\n/g, '\n');
    if (!text.trim()) throw new UserError('内容不能为空');
    // 编辑同样复核草稿资格与当前策略：无资格草稿不能通过编辑保存含图正文。
    checkInlineImages(text, draftAllowsDataImages(d, savedMeta), { label: d.source_name || '待审稿' });
    db.run('UPDATE drafts SET raw = :raw, updated_at = :t WHERE id = :id', { raw: text, t: now(), id });
    audit(actor, 'draft.edit', d.source_name || id);
  }

  function deleteDraft(id, actor) {
    // 读取、删除、审计、MCP 终态与议题废弃标记在同一事务内原子提交，任一步失败全部回滚。
    db.tx(() => {
      const d = db.get('SELECT source_name, meta, origin FROM drafts WHERE id = :id', { id });
      if (!d) return;
      db.run('DELETE FROM drafts WHERE id = :id', { id });
      let meta = null;
      let mcpClient = null;
      try {
        const parsed = JSON.parse(d.meta);
        if (parsed && typeof parsed === 'object') meta = parsed;
        mcpClient = d.origin === 'mcp' ? (meta?.mcpClientId || null) : null;
      } catch { meta = null; mcpClient = null; }
      audit(actor, 'draft.discard', d.source_name || id);
      // MCP 待审草稿终态：丢弃与发布一样留痕，轮询方据此区分两种结局而不是 404
      if (mcpClient)
        db.run(`INSERT OR REPLACE INTO report_mcp_draft_outcomes(draft_id, state, report_id, slug, at, client)
          VALUES(:id, 'discarded', NULL, NULL, :t, :client)`, { id: String(id), t: now(), client: mcpClient });
      const ref = draftTopicRef(meta);
      if (!ref) return;
      const t = now();
      // 仅对满足身份（id + public_id）、类型、已完成且未关联报告的议题标记废弃；
      // 剩余关联待审稿检查与 v30 历史回填口径一致，避免同一议题仍有多份草稿时误显示“已废弃”。
      db.run(`UPDATE topics SET draft_discarded_at = :t, updated_at = :t
        WHERE id = :id AND public_id = :pid
          AND kind IN ('discussion', 'interpretation')
          AND (:kind IS NULL OR kind = :kind)
          AND status = 'completed' AND report_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM drafts r
            WHERE CASE WHEN json_valid(r.meta) THEN CAST(json_extract(r.meta, '$.topicId') AS INTEGER) END = topics.id
              AND CASE WHEN json_valid(r.meta) THEN json_extract(r.meta, '$.topicPublicId') END = topics.public_id
          )`, { t, id: ref.id, pid: ref.pid, kind: ref.kind });
    });
  }

  /**
   * 提交待审稿：按处置决定脱敏，生成新报告或新版本
   * input: { meta: {...}, decisions: {fp: 'mask'|'keep'|'allow'}, publish: boolean, note, requireDecisions, password, notify, stage }
   * notify 为 false 时新版本不通知订阅者（默认通知）
   * stage 为真时生成暂存版本：当前版本、报告信息与上架状态均不变，publish 不生效；只能用于已有报告
   */
  function commitDraft(id, input = {}, actor) {
    let mutation = null;
    const res = db.tx(() => {
      const row = db.get('SELECT * FROM drafts WHERE id = :id', { id: String(id) });
      if (!row) throw new UserError('待审稿不存在或已处理', 404);
      const savedMeta = JSON.parse(row.meta);
      const meta = { ...savedMeta, ...(input.meta || {}) };
      // 关联身份只取创建待审稿时保存的值，不能按可重用的整数编号猜测来源。
      const topic = savedMeta.topicId ? db.get('SELECT * FROM topics WHERE id = :id', { id: Number(savedMeta.topicId) }) : null;
      const expectedKind = savedMeta.topicKind || (savedMeta.reportReview ? 'report_review' : 'discussion');
      if (savedMeta.topicId) {
        if (!savedMeta.topicPublicId) throw new UserError('待审终稿缺少议题身份信息，请回原议题详情重新生成待审稿', 409);
        if (!topic || topic.public_id !== savedMeta.topicPublicId || topic.kind !== expectedKind) {
          throw new UserError(savedMeta.reportReview ? '原审议已删除，不能提交该终稿' : '原议题已删除或身份已变更，不能提交该终稿', 409);
        }
        if (topic.status !== 'completed') throw new UserError('议题尚未完成，不能提交该终稿', 409);
      }
      meta.topicId = savedMeta.topicId;
      meta.topicPublicId = savedMeta.topicPublicId;
      // 科技资讯翻译解读草稿只能作为新报告提交；目标在创建草稿时即确定，审核页不提供改选入口。
      const interpretationTopic = savedMeta.topicKind === 'interpretation' && savedMeta.topicId ? topic : null;
      if (interpretationTopic) {
        if (input.meta?.target !== undefined && input.meta.target !== null && input.meta.target !== ''
          && input.meta.target !== 'new') {
          throw new UserError('科技资讯翻译解读草稿只能作为新报告提交，不能归入或覆盖已有报告', 409);
        }
        if (row.target_report_id) throw new UserError('科技资讯翻译解读草稿只能作为新报告提交，不能归入或覆盖已有报告', 409);
        if (topic.report_id) throw new UserError('该翻译解读任务已提交过报告，不能重复提交', 409);
        if (input.stage) throw new UserError('科技资讯翻译解读草稿只能作为新报告提交，不能进入暂存', 409);
        meta.target = 'new';
      }
      // 再审议终稿只能写回原报告，且不得覆盖审议期间产生的新版本（含暂存版本）。
      const review = savedMeta.reportReview ? topic : null;
      if (savedMeta.reportReview && !review) throw new UserError('待审终稿缺少审议身份信息，不能提交该终稿', 409);
      if (review) {
        if (review.status !== 'completed' || review.report_id) throw new UserError('审议尚未通过或终稿已提交', 409);
        const source = review.source_report_id ? getReport(review.source_report_id) : null;
        if (!source) throw new UserError('原报告已删除，不能更新版本', 409);
        if (!reviewInputValid(db, review)) throw new UserError('原报告版本已变更，请从报告重新提交审议', 409);
        if (meta.target && Number(meta.target) !== source.id) throw new UserError('审议终稿只能更新原报告', 409);
        meta.target = source.id;
        meta.topicId = review.id;
      }
      // 由暂存版本修改而来的待审稿：报告的版本状态须与生成时一致（期间没有新版本上线，暂存版本未被取代、丢弃或上线），
      // 避免覆盖期间产生的新内容；暂存版本 ID 可能被复用，按随机标识一并核对
      if (savedMeta.stageOf) {
        const owner = row.target_report_id ? getReport(row.target_report_id) : null;
        const state = owner ? readVersionState(db, owner.id) : null;
        if (!owner || !sameVersionState(state, savedMeta.stageState) || state.staged !== Number(savedMeta.stageOf)) {
          throw new UserError('暂存版本已变化，请从报告重新点“修改”', 409);
        }
        if (meta.target && Number(meta.target) !== owner.id) throw new UserError('暂存版本的修改只能归入原报告', 409);
        meta.target = owner.id;
      }
      const stage = !!input.stage;
      // 待审稿来源版本：再审议输入或被修改的暂存版本；以立即生效提交时，它若仍是暂存版本即被本次结果取代
      const derivedFrom = savedMeta.stageOf || review?.source_version_id || null;
      meta.title = maskText(meta.title);
      meta.summary = maskText(meta.summary);
      if (meta.tags !== undefined) meta.tags = normTags(maskText(normTags(meta.tags)));
      const decisions = { ...(input.decisions || {}) };

      // “加入白名单”先入库，再以最新规则重新扫描
      const pre = scanText(row.raw);
      const allowed = pre.hits.filter((h) => decisions[h.fp] === 'allow');
      for (const h of allowed) addWhitelist(h.text, `审核 ${row.source_name || id} 时加入`, actor);
      const result = allowed.length ? scanText(row.raw) : pre;
      for (const k of Object.keys(decisions)) if (decisions[k] === 'allow') decisions[k] = 'keep';

      if (input.requireDecisions) {
        const pending = result.hits.filter((h) => h.action === 'block' && !decisions[h.fp]);
        if (pending.length) throw new UserError(`还有 ${pending.length} 处须人工确认的敏感信息未处理`, 409);
      }
      const { content, masked } = applyDecisions(row.raw, result.hits, decisions);
      const inlineCheck = checkInlineImages(content, draftAllowsDataImages(row, savedMeta), { label: '待审稿' });
      const contentSha = sha256(content);
      // 来源键：站内翻译解读使用任务冻结值（权威）；MCP 仅在版本正式生效时从实际正文提取。
      // 暂存版本不写来源键，避免暂存后丢弃占用去重键。
      const isInterpretationReport = savedMeta.topicKind === 'interpretation'
        || normCategory(meta.category) === 'interpretation';
      const frozenSourceNorm = savedMeta.topicKind === 'interpretation'
        ? String(savedMeta.interpretationSourceUrlNorm || '').slice(0, 2048) : '';
      // 只有解读报告维护来源键；Council/普通报告不写入，避免误占前台去重键
      const effectiveSourceNorm = isInterpretationReport
        ? (frozenSourceNorm || (!stage ? extractReportSourceUrl(content) : '')) : '';

      let targetId = row.target_report_id;
      if (meta.target === 'new') targetId = null;
      else if (meta.target) targetId = Number(meta.target);
      let report = targetId ? getReport(targetId) : null;
      if (targetId && !report) throw new UserError('目标报告不存在', 404);
      if (stage && !report) throw new UserError('新报告不能暂存；提交时不勾选“提交后上架”即保持未上架', 409);
      const beforePaths = report ? reportPublicPaths(db, report.id) : [];

      const t = now();
      let created = false;
      if (!report) {
        const slug = uniqueSlug(meta.slug || meta.sourceKey || meta.title);
        const rid = Number(db.run(`INSERT INTO reports(slug, short_code, source_key, title, summary, category, tags, status, visibility,
            password_hash, source_url_norm, created_at, updated_at) VALUES(:slug, :code, :key, :title, :summary, :category, :tags, 'draft', :vis, :pw, :src, :t, :t)`, {
          slug, code: uniqueShortCode(), key: meta.sourceKey || slug, title: String(meta.title || '未命名报告').slice(0, 200), summary: String(meta.summary || '').slice(0, 400),
          category: normCategory(meta.category) || fallbackCategory(), tags: normTags(meta.tags),
          vis: meta.visibility === 'private' ? 'private' : 'public', pw: input.password ? hashPassword(checkReportPassword(input.password)) : null,
          src: effectiveSourceNorm || null, t,
        }).lastInsertRowid);
        report = getReport(rid);
        created = true;
      } else if (!stage) {
        // 版本立即生效：仅在来源键空缺时按本次实际正文补写，绝不覆盖已有非空值
        if (effectiveSourceNorm) {
          db.run('UPDATE reports SET source_url_norm = COALESCE(source_url_norm, :src) WHERE id = :id', { src: effectiveSourceNorm, id: report.id });
        }
        db.run(`UPDATE reports SET title = :title, summary = :summary, category = :category, tags = :tags, updated_at = :t WHERE id = :id`, {
          title: String(meta.title || report.title).slice(0, 200), summary: String(meta.summary ?? report.summary).slice(0, 400),
          category: normCategory(meta.category) || report.category,
          tags: meta.tags !== undefined ? normTags(meta.tags) : report.tags, t, id: report.id,
        });
        report = getReport(report.id);
      }
      // 暂存时报告信息随版本保存，上线时才应用。kept 记录本次审核明确保留原文的命中，
      // 上线复查时不再拦截（命中位置会因脱敏变化，按命中文字识别）
      const kept = [...new Set(result.hits.filter((h) => h.action !== 'warn' && decisions[h.fp] === 'keep').map((h) => h.text))];
      const stageMeta = stage ? {
        title: String(meta.title || report.title).slice(0, 200), summary: String(meta.summary ?? report.summary).slice(0, 400),
        category: normCategory(meta.category) || report.category, tags: meta.tags !== undefined ? normTags(meta.tags) : report.tags,
        ...(kept.length ? { kept } : {}),
      } : null;

      // 去重：暂存与最新版本（有暂存版本时为暂存版本）比较，立即生效与当前版本比较
      const baseId = stage ? headVersionId(report) : report.current_version_id;
      const current = baseId ? getVersionById(baseId) : null;
      // 首次暂存时正文与当前版本相同、只改了报告信息，也要生成暂存版本保存这些信息，上线时生效
      const metaChanged = stage && current && !current.staged
        && ['title', 'summary', 'category', 'tags'].some((k) => String(stageMeta[k] ?? '') !== String(report[k] ?? ''));
      let version;
      let unchanged = false;
      const allowDataImages = draftAllowsDataImages(row, savedMeta);
      // 正文相同但旧版本资格为 0、本次为有资格且含图时不能跳过建版，否则资格无法随内容升级。
      const allowUpgrade = !!current && !!allowDataImages && current.allow_data_images !== 1 && inlineCheck.hasImages;
      if (current && current.content_sha256 === contentSha && !metaChanged && !allowUpgrade) {
        unchanged = true;
        version = { id: current.id, seq: current.seq };
        // 正文相同、只更新随暂存版本上线的报告信息：信息有变化时换新随机标识，使基于旧信息的审议与修改稿失效
        if (stage && current.staged && JSON.stringify(stageMeta) !== (current.staged_meta || 'null')) {
          db.run('UPDATE versions SET staged_meta = :m, stage_token = :token WHERE id = :id',
            { m: JSON.stringify(stageMeta), token: randomBytes(12).toString('base64url'), id: current.id });
        }
      } else {
        version = insertVersion(report, {
          content, label: meta.label, docDate: meta.docDate, sourceName: row.source_name, sourceSha: meta.sourceSha,
          // 提交时未明确选择则沿用上传时的选择（命令行 --draft --no-notify 记在待审稿元数据中）
          redactions: masked, scanSummary: result.summary, note: input.note, actor, notify: (input.notify ?? savedMeta.notify) !== false,
          stage, stageMeta, allowDataImages,
        });
      }
      if (!stage && derivedFrom) db.run('UPDATE versions SET staged = 0, staged_meta = NULL, stage_token = NULL WHERE id = :id AND staged = 1', { id: derivedFrom });
      if (input.publish && !stage) {
        if (report.status !== 'published') assertVisibleHistory(report.id, { excludeVersionId: version?.id, status: 409 });
        db.run("UPDATE reports SET status = 'published', published_at = COALESCE(published_at, :t), updated_at = :t WHERE id = :id", { t, id: report.id });
      }
      let groupChanged = false;
      if (meta.group) {
        const g = db.get('SELECT id FROM report_groups WHERE slug = :slug OR title = :title', { slug: slugify(meta.group), title: meta.group });
        const gid = g ? g.id : saveGroup({ title: meta.group }, actor);
        groupChanged = applyReportGroup(report.id, gid, meta.groupOrder, actor, { primary: !!meta.groupPrimary });
      }
      // 来自讨论议题的终稿：关联议题与产出的具体版本，并在同一事务内清除待审稿废弃标记
      if (topic) db.run('UPDATE topics SET report_id = :rid, report_version_id = :vid, draft_discarded_at = NULL, updated_at = :t WHERE id = :id AND public_id = :pid',
        { rid: report.id, vid: version.id, t, id: topic.id, pid: savedMeta.topicPublicId });
      db.run('DELETE FROM drafts WHERE id = :id', { id: row.id });
      // MCP 待审草稿终态：审核结束后 drafts 行删除，凭 draft_id 轮询的 Agent 仍可查到归属。
      // 仅当内容真正上线（非暂存，且直发使状态为已上架，或原报告本已上架）才记 published。
      if (row.origin === 'mcp' && savedMeta.mcpClientId) {
        const outcomeState = !stage && (input.publish || report.status === 'published') ? 'published' : 'unpublished';
        db.run(`INSERT OR REPLACE INTO report_mcp_draft_outcomes(draft_id, state, report_id, slug, at, client)
          VALUES(:id, :state, :report, :slug, :t, :client)`, { id: row.id, state: outcomeState, report: report.id, slug: report.slug, t, client: savedMeta.mcpClientId });
      }
      audit(actor, created ? 'report.create' : 'version.create', report.slug, {
        seq: version.seq, label: meta.label, masked, unchanged, publish: !!input.publish && !stage, stage: stage || undefined,
      });
      // stagedSkipped：选择暂存，但正文与报告信息都与当前版本相同，没有可暂存的内容
      const stagedSkipped = stage && unchanged && !current.staged;
      const outcome = { report: getReport(report.id), version, unchanged, created, masked, staged: stage && !stagedSkipped, stagedSkipped };
      if ((!outcome.staged && !outcome.stagedSkipped) || groupChanged) {
        const afterPaths = reportPublicPaths(db, report.id);
        mutation = {
          reportId: report.id,
          slug: outcome.report.slug,
          beforePaths,
          afterPaths,
          reason: 'report.commit',
        };
      }
      return outcome;
    });
    if (mutation) notifyReportChange(mutation.reportId, mutation.slug, mutation.beforePaths, mutation.afterPaths, mutation.reason);
    return res;
  }

  // 为没有标签的报告按当前版本内容补充建议标签
  function autoTagReports(actor) {
    const rows = untaggedRows();
    let n = 0;
    for (const r of rows) {
      const tags = tagSuggestion({ ...r, content: untaggedContent(r.id) });
      if (!tags) continue;
      db.run('UPDATE reports SET tags = :tags, updated_at = :t WHERE id = :id', { tags, t: now(), id: r.id });
      audit(actor, 'report.update', r.slug, { fields: ['tags'], tags, reason: 'auto-tag' });
      n++;
    }
    return { updated: n, scanned: rows.length };
  }

  // ---------- 全量脱敏复查：用当前规则扫描所有报告的当前版本 ----------
  function rescanAll() {
    const ids = db.all('SELECT id FROM reports WHERE current_version_id IS NOT NULL ORDER BY updated_at DESC, id DESC');
    const out = [];
    for (const { id } of ids) {
      const r = db.get(`SELECT r.id, r.slug, r.title, r.summary AS abstract, r.tags, r.status, v.content
        FROM reports r JOIN versions v ON v.id = r.current_version_id WHERE r.id = :id`, { id });
      if (!r) continue;
      const res = scanText(r.content);
      const metaHits = scanText(`${r.title}\n${r.abstract}\n${r.tags}`).hits.filter((h) => h.action !== 'warn');
      if (res.hits.length || metaHits.length) {
        out.push({ id: r.id, slug: r.slug, title: r.title, status: r.status, hits: res.hits, metaHits: metaHits.length, summary: res.summary });
      }
    }
    return out;
  }

  // 对某报告当前版本按默认处置脱敏，生成新版本
  function applyRescan(reportId, actor) {
    let mutation = null;
    const result = db.tx(() => {
      const r = getReport(reportId);
      if (!r || !r.current_version_id) throw new UserError('报告不存在', 404);
      const v = getVersionById(r.current_version_id);
      const res = scanText(v.content);
      const allowDataImages = Boolean(v.allow_data_images);
      const applied = applyDecisions(v.content, res.hits, {});
      const masked = applied.masked;
      const title = maskText(r.title), summary = maskText(r.summary), tags = normTags(maskText(r.tags));
      const metaChanged = title !== r.title || summary !== r.summary || tags !== r.tags;
      const beforePaths = reportPublicPaths(db, r.id);
      if (metaChanged) {
        db.run('UPDATE reports SET title = :title, summary = :summary, tags = :tags, updated_at = :t WHERE id = :id', { title, summary, tags, t: now(), id: r.id });
        audit(actor, 'report.update', r.slug, { fields: ['title', 'summary', 'tags'], reason: 'rescan' });
      }
      // 仅在正文确有脱敏替换、需要生成新版本时，才处理旧版本遗留的内联图片；
      // 只改元数据的复查不得仅因剥图而生成新版本。
      if (!masked) {
        if (metaChanged) {
          const afterPaths = reportPublicPaths(db, r.id);
          mutation = { reportId: r.id, slug: r.slug, beforePaths, afterPaths, reason: 'report.rescan' };
        }
        return { masked: 0, metaChanged };
      }
      let content = applied.content;
      let strippedImages = 0;
      if (!allowDataImages) ({ content, stripped: strippedImages } = stripInlineImages(content));
      // 写入新版本前按当前策略复核最终正文（资格为 0 时已剥离遗留内联图）。
      checkInlineImages(content, allowDataImages, { status: 409, label: '补充脱敏后的正文' });
      const nv = insertVersion(r, {
        content, label: v.label, docDate: v.doc_date, sourceName: v.source_name, sourceSha: v.source_sha256,
        redactions: v.redactions + masked, scanSummary: res.summary,
        note: `按新规则补充脱敏 ${masked} 处${strippedImages ? `，已剥离 ${strippedImages} 处内联图片` : ''}`,
        actor, notify: false, allowDataImages,
      });
      const afterPaths = reportPublicPaths(db, r.id);
      mutation = { reportId: r.id, slug: r.slug, beforePaths, afterPaths, reason: 'report.rescan' };
      audit(actor, 'version.redact', r.slug, { seq: nv.seq, masked, strippedImages: strippedImages || undefined });
      return { masked, seq: nv.seq, metaChanged, strippedImages };
    });
    if (mutation) notifyReportChange(mutation.reportId, mutation.slug, mutation.beforePaths, mutation.afterPaths, mutation.reason);
    return result;
  }

  // ---------- 发布令牌 ----------
  function listTokens() {
    return db.all('SELECT id, name, prefix, created_at, last_used_at FROM tokens ORDER BY id DESC');
  }

  function createToken(name, actor) {
    const token = newToken('rs');
    db.run('INSERT INTO tokens(name, token_hash, prefix, created_at) VALUES(:name, :hash, :prefix, :t)', {
      name: String(name || '未命名').slice(0, 60), hash: sha256(token), prefix: token.slice(0, 7), t: now(),
    });
    audit(actor, 'token.create', name);
    return token;
  }

  function deleteToken(id, actor) {
    const t = db.get('SELECT name FROM tokens WHERE id = :id', { id });
    db.run('DELETE FROM tokens WHERE id = :id', { id });
    if (t) audit(actor, 'token.delete', t.name);
  }

  function verifyToken(token) {
    if (!token) return null;
    const row = db.get('SELECT id, name FROM tokens WHERE token_hash = :h', { h: sha256(token) });
    if (row) db.run('UPDATE tokens SET last_used_at = :t WHERE id = :id', { t: now(), id: row.id });
    return row || null;
  }

  // ---------- 报告发布 MCP ----------
  // 「MCP 发布自动上架」站点开关（默认开）：开 = 干净扫描且未显式待审 → 直发；关 = 全部转人工审核
  function reportMcpAutoPublish() {
    return db.getMeta('report_mcp_auto_publish') !== '0';
  }
  function setReportMcpAutoPublish(active, actor) {
    db.setMeta('report_mcp_auto_publish', active ? '1' : '0');
    audit(actor, 'report.mcp.auto_publish', '', { enabled: !!active });
    return reportMcpAutoPublish();
  }
  // MCP 待审草稿终态（drafts 行已删除）：published 附 report 归属，discarded 无归属
  function reportMcpDraftOutcome(draftId) {
    return db.get('SELECT * FROM report_mcp_draft_outcomes WHERE draft_id = :id', { id: String(draftId) }) || null;
  }

  // ---------- 维护 ----------
  function rerenderStale() {
    // 先取轻量主键列表，再逐条读取正文并立即释放：避免启动/紧急禁图时把多 MiB 正文一次性载入内存。
    const ids = db.all('SELECT id FROM versions WHERE render_rev < :rev ORDER BY id', { rev: RENDER_REV });
    let rerendered = 0;
    for (const { id } of ids) {
      const row = db.get(`SELECT v.id, v.content, v.render_rev, v.allow_data_images, r.title, r.history_mode, r.history_hide
        FROM versions v JOIN reports r ON r.id = v.report_id WHERE v.id = :id`, { id });
      if (!row || row.render_rev >= RENDER_REV) continue;
      const r = renderForReader(row.content, row, { allowDataImages: !!row.allow_data_images });
      db.run('UPDATE versions SET html = :html, toc = :toc, words = :words, hidden_sections = :hidden, render_rev = :rev WHERE id = :id', {
        html: r.html, toc: JSON.stringify(r.toc), words: r.words, hidden: JSON.stringify(r.hiddenSections), rev: RENDER_REV, id: row.id,
      });
      rerendered++;
    }
    return rerendered;
  }

  // 只补空的文档日期：日期解析规则放宽后（如带空格的中文日期），已存版本按原文重新识别一次；已有日期与正文不变
  function fillMissingDocDates() {
    let filled = 0;
    const ids = db.all('SELECT id FROM versions WHERE doc_date IS NULL ORDER BY id');
    for (const { id } of ids) {
      const row = db.get('SELECT id, content FROM versions WHERE id = :id AND doc_date IS NULL', { id });
      if (!row) continue;
      const date = extractMeta(row.content).docDate;
      if (date) filled += Number(db.run('UPDATE versions SET doc_date = :date WHERE id = :id AND doc_date IS NULL', { date, id: row.id }).changes);
    }
    return filled;
  }

  function purgeExpiredDrafts(days) {
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    return Number(db.run('DELETE FROM drafts WHERE updated_at < :cutoff', { cutoff }).changes);
  }

  // 在线备份：VACUUM INTO 生成一致性快照，之后按保留策略清理
  function backup(dir) {
    mkdirSync(dir, { recursive: true });
    // 文件名使用本地时间（容器时区由 TZ 指定）
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
    const file = join(dir, `site-${stamp}.db`);
    rmSync(file, { force: true });
    db.raw.prepare('VACUUM INTO ?').run(file);
    pruneBackups(dir);
    return file;
  }

  function deleteBackup(dir, name, actor) {
    if (!BACKUP_RE.test(name)) throw new UserError('文件名无效');
    const files = listBackupFiles(dir);
    if (!files.some((f) => f.name === name)) throw new UserError('备份不存在', 404);
    rmSync(join(dir, name), { force: true });
    audit(actor, 'backup.delete', name);
  }

  loadCategories();
  seedBuiltinRules();
  seedDefaults();
  assignShortCodes();

  return {
    db, audit, listAudit, purgeAudit,
    inlineImagePolicy, inlineImageLimits, saveInlineImagePolicy, disableInlineImages, draftAllowsDataImages,
    createSession, getSession, deleteSession, deleteAllSessions, listSessions, purgeSessions,
    listRules, saveRule, deleteRule, listWhitelist, addWhitelist, removeWhitelist, scanText,
    getReport, getReportBySlug, getReportByShortCode, assignShortCodes, listReports, listFolded, snippet, publicTags, publicCounts, sitemapEntries, stats,
    listVersions, getVersion, getVersionById, headVersionId, publicVersions, setVersionVisible, deleteVersion, restoreVersion,
    promoteVersion, draftFromStaged, stagedMeta,
    updateReport, setStatus, setHot, deleteReport,
    createDraft, getDraft, listDrafts, updateDraftContent, deleteDraft, commitDraft,
    rescanAll, applyRescan, autoTagReports,
    listTokens, createToken, deleteToken, verifyToken,
    // 报告发布 MCP（PR2：内核守卫；端点在 PR3）
    reportMcpAutoPublish, setReportMcpAutoPublish, reportMcpDraftOutcome,
    rerenderStale, fillMissingDocDates, historyRules, historyOptions, saveHistoryRules, setReportHistory, historyOverview,
    purgeExpiredDrafts, backup, deleteBackup, pruneBackups, backupStatus, backupIfDue, backupPolicy, saveBackupPolicy, listBackupFiles,
    listCategories, saveCategory, deleteCategory,
    listGroups, getGroup, groupMembers, groupCandidates, getGroupsByIds, saveGroup, deleteGroup, setReportGroup, reorderGroup, setGroupPrimary, pickPrimary,
  };
}
