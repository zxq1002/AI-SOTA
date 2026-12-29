// 报告只读检索服务（报告 MCP 与执行器内部只读路由共用）：
// 复用 store 的受控过滤、搜索、分组与片段能力，以及 markdown.js / inline-images.js 的
// 同一解析链路，统一完成参数校验、白名单 DTO、版本一致性、紧急禁图、章节截取与字符续读。
// 报告 MCP 通过受控 readScope 选择公开或公开+已上架私有；其他调用缺省维持公开范围。
import { normCategory, VISIBLE_SEARCH_TEXT, MCP_REPORT_READ_SCOPES } from './store.js';
import { extractMarkdownSection } from '../lib/markdown.js';
import { inspectMarkdownInlineImages } from '../lib/inline-images.js';

export { MCP_REPORT_READ_SCOPES };

const MAX_QUERY_LENGTH = 80;
const MAX_SLUG_LENGTH = 200;
const MAX_CATEGORY_LENGTH = 32;
const MAX_TAG_LENGTH = 24;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
const DEFAULT_DAYS = 14;
const MIN_DAYS = 1;
const MAX_DAYS = 365;
const DEFAULT_MAX_CHARS = 12000;
const HARD_MAX_CHARS = 50000;
const DAY_MS = 86400000;

function defaultFail(status, code, message, rpcCode = -32000, data) {
  const error = new Error(message);
  Object.assign(error, { status, code, rpcCode, data });
  throw error;
}

function failer(deps) {
  return typeof deps?.fail === 'function' ? deps.fail : defaultFail;
}

function excludeReportIdOf(deps) {
  const value = deps?.excludeReportId;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function readScopeOf(deps) {
  const value = deps?.readScope;
  if (value === undefined) return undefined;
  if (value === MCP_REPORT_READ_SCOPES.public || value === MCP_REPORT_READ_SCOPES.publicPrivate) return value;
  throw new Error('Invalid report read scope');
}

function allowsPrivate(scope) {
  return scope === MCP_REPORT_READ_SCOPES.publicPrivate;
}

function visibilityAllowed(row, scope) {
  if (!row) return false;
  if (row.visibility === 'public') return true;
  return allowsPrivate(scope) && row.visibility === 'private';
}

function visibilityOf(row) {
  return row.visibility === 'private' ? 'private' : 'public';
}

function asArgs(args, fail) {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) fail(400, 'invalid_arguments', 'Arguments must be an object');
  return args;
}

function rejectUnknown(input, allowed, fail) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) fail(400, 'invalid_arguments', `Unknown argument: ${key}`);
  }
}

function requiredString(input, name, max, fail) {
  const value = input[name];
  if (typeof value !== 'string') fail(400, 'invalid_arguments', `Invalid ${name}`);
  if (value.length > max) fail(400, 'invalid_arguments', `Invalid ${name}`);
  const trimmed = value.trim();
  if (!trimmed) fail(400, 'invalid_arguments', `Invalid ${name}`);
  return trimmed;
}

function optionalString(input, name, max, fail) {
  if (input[name] === undefined) return undefined;
  const value = input[name];
  if (typeof value !== 'string' || value.length > max) fail(400, 'invalid_arguments', `Invalid ${name}`);
  const trimmed = value.trim();
  return trimmed || undefined;
}

function integerArg(input, name, { min, max = Number.MAX_SAFE_INTEGER, fallback, clamp = false }, fail) {
  const value = input[name];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || (!clamp && value > max)) {
    fail(400, 'invalid_arguments', `Invalid ${name}`);
  }
  return clamp ? Math.min(value, max) : value;
}

function categoryArg(input, fail) {
  const raw = optionalString(input, 'category', MAX_CATEGORY_LENGTH, fail);
  if (!raw) return undefined;
  const category = normCategory(raw);
  if (!category) fail(400, 'invalid_arguments', 'Invalid category');
  return category;
}

function tagArg(input, fail) {
  return optionalString(input, 'tag', MAX_TAG_LENGTH, fail);
}

function pageArgs(input, fail) {
  return {
    page: integerArg(input, 'page', { min: 1, fallback: 1 }, fail),
    limit: integerArg(input, 'limit', { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT }, fail),
  };
}

function publicUrl(origin, slug) {
  return origin ? `${origin}/r/${encodeURIComponent(slug)}` : '';
}

function groupUrl(origin, slug) {
  return origin ? `${origin}/g/${encodeURIComponent(slug)}` : '';
}

function tagList(value) {
  return [...new Set(String(value || '').split(',').map((tag) => tag.trim()).filter(Boolean))];
}

function currentVersion(row, version = null) {
  const seq = row.cur_seq ?? version?.seq ?? null;
  return {
    seq,
    label: row.cur_label ?? version?.label ?? null,
    updated_at: row.cur_created_at || version?.created_at || row.updated_at || '',
  };
}

function groupView(origin, group) {
  if (!group) return null;
  return { slug: group.slug, title: group.title, url: groupUrl(origin, group.slug) };
}

function summaryItem(store, row, origin, groupMap, { query, includeSnippet = false, visibleContentOnly = false, readScope, includeVisibility = false } = {}) {
  const group = row.group_id ? groupMap.get(row.group_id) : null;
  return {
    slug: row.slug,
    title: row.title,
    category: row.category,
    tags: tagList(row.tags),
    summary: row.summary || '',
    ...(includeVisibility ? { visibility: visibilityOf(row) } : {}),
    published_at: row.published_at || null,
    updated_at: row.cur_created_at || row.updated_at || '',
    current_version: currentVersion(row),
    words: row.cur_words ?? 0,
    ...(group ? { group: groupView(origin, group) } : {}),
    ...(includeSnippet ? {
      snippet: store.snippet(row.id, query, {
        visibleContentOnly,
        ...(visibleContentOnly && row[VISIBLE_SEARCH_TEXT] !== undefined ? { visibleText: row[VISIBLE_SEARCH_TEXT] } : {}),
        ...(readScope !== undefined ? { mcpReadScope: readScope, currentVersionId: row.current_version_id } : {}),
      }),
    } : {}),
    url: publicUrl(origin, row.slug),
  };
}

function pageResult(result, limit, items) {
  const pages = Math.max(1, Math.ceil(result.total / limit));
  return {
    total: result.total,
    page: result.page,
    limit,
    has_more: result.page < pages,
    items,
  };
}

function parseToc(raw) {
  let parsed;
  try { parsed = JSON.parse(raw || '[]'); } catch { parsed = []; }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((entry) => entry && typeof entry.id === 'string' && typeof entry.text === 'string' && Number.isInteger(entry.level))
    .map((entry) => ({ level: entry.level, id: entry.id, text: entry.text }));
}

export function searchReports(deps, args = {}) {
  const fail = failer(deps);
  const { store } = deps;
  const origin = deps.origin || '';
  const readScope = readScopeOf(deps);
  const input = asArgs(args, fail);
  rejectUnknown(input, ['query', 'category', 'tag', 'page', 'limit'], fail);
  const query = requiredString(input, 'query', MAX_QUERY_LENGTH, fail);
  const category = categoryArg(input, fail);
  const tag = tagArg(input, fail);
  const { page, limit } = pageArgs(input, fail);
  const excludeReportId = excludeReportIdOf(deps);
  const visibleContentOnly = deps?.visibleContentOnly === true;
  const result = store.listReports({
    ...(readScope !== undefined ? { mcpReadScope: readScope } : { publicOnly: true }),
    q: query, category, tag, page, pageSize: limit, clampPage: false,
    ...(excludeReportId !== null ? { excludeReportId } : {}),
    ...(visibleContentOnly ? { visibleContentOnly: true } : {}),
  });
  const groupMap = store.getGroupsByIds(result.rows.map((row) => row.group_id).filter(Boolean));
  const items = result.rows.map((row) => summaryItem(store, row, origin, groupMap, {
    query, includeSnippet: true, visibleContentOnly, readScope, includeVisibility: readScope !== undefined,
  }));
  return pageResult(result, limit, items);
}

export function listRecentReports(deps, args = {}) {
  const fail = failer(deps);
  const { store } = deps;
  const origin = deps.origin || '';
  const clock = typeof deps.clock === 'function' ? deps.clock : Date.now;
  const readScope = readScopeOf(deps);
  const input = asArgs(args, fail);
  rejectUnknown(input, ['days', 'time_basis', 'category', 'tag', 'page', 'limit'], fail);
  const days = integerArg(input, 'days', { min: MIN_DAYS, max: MAX_DAYS, fallback: DEFAULT_DAYS }, fail);
  const timeBasis = input.time_basis === undefined ? 'updated' : input.time_basis;
  if (timeBasis !== 'updated' && timeBasis !== 'published') fail(400, 'invalid_arguments', 'Invalid time_basis');
  const category = categoryArg(input, fail);
  const tag = tagArg(input, fail);
  const { page, limit } = pageArgs(input, fail);
  const since = new Date(Number(clock()) - days * DAY_MS).toISOString();
  const result = store.listReports({
    ...(readScope !== undefined ? { mcpReadScope: readScope } : { publicOnly: true }),
    since, timeBasis, category, tag, page, pageSize: limit, clampPage: false,
  });
  const groupMap = store.getGroupsByIds(result.rows.map((row) => row.group_id).filter(Boolean));
  const items = result.rows.map((row) => summaryItem(store, row, origin, groupMap, {
    readScope, includeVisibility: readScope !== undefined,
  }));
  return pageResult(result, limit, items);
}

export function getReportOutline(deps, args = {}) {
  const fail = failer(deps);
  const { store } = deps;
  const origin = deps.origin || '';
  const readScope = readScopeOf(deps);
  const includeVisibility = readScope !== undefined;
  const input = asArgs(args, fail);
  rejectUnknown(input, ['slug'], fail);
  const slug = requiredString(input, 'slug', MAX_SLUG_LENGTH, fail);
  const excludeReportId = excludeReportIdOf(deps);
  const row = store.getReportBySlug(slug);
  if (!row || row.status !== 'published' || !visibilityAllowed(row, readScope) || !row.current_version_id) {
    fail(404, 'not_found', 'Report not found');
  }
  if (excludeReportId !== null && row.id === excludeReportId) {
    fail(404, 'not_found', 'Report not found');
  }
  const version = store.getVersionById(row.current_version_id);
  if (!version || version.report_id !== row.id) fail(404, 'not_found', 'Report not found');
  const groupMap = row.group_id ? store.getGroupsByIds([row.group_id]) : new Map();
  const group = row.group_id ? groupMap.get(row.group_id) : null;
  const related = row.group_id
    ? store.groupMembers(row.group_id, readScope !== undefined ? { mcpReadScope: readScope } : { publicOnly: true })
      .filter((member) => member.id !== row.id && member.id !== excludeReportId
        && member.status === 'published' && visibilityAllowed(member, readScope))
      .map((member) => ({
        slug: member.slug,
        title: member.title,
        category: member.category,
        ...(includeVisibility ? { visibility: visibilityOf(member) } : {}),
        published_at: member.published_at || null,
        updated_at: member.cur_created_at || member.updated_at || '',
        url: publicUrl(origin, member.slug),
      }))
    : [];
  return {
    slug: row.slug,
    title: row.title,
    category: row.category,
    tags: tagList(row.tags),
    summary: row.summary || '',
    ...(includeVisibility ? { visibility: visibilityOf(row) } : {}),
    published_at: row.published_at || null,
    updated_at: row.cur_created_at || row.updated_at || '',
    current_version: currentVersion(row, version),
    words: row.cur_words ?? version.words ?? 0,
    url: publicUrl(origin, row.slug),
    ...(group ? { group: groupView(origin, group) } : {}),
    toc: parseToc(version.toc),
    related_reports: related,
  };
}

export function getReport(deps, args = {}) {
  const fail = failer(deps);
  const { store } = deps;
  const origin = deps.origin || '';
  const readScope = readScopeOf(deps);
  const includeVisibility = readScope !== undefined;
  const input = asArgs(args, fail);
  rejectUnknown(input, ['slug', 'section', 'expected_version', 'offset', 'max_chars'], fail);
  const slug = requiredString(input, 'slug', MAX_SLUG_LENGTH, fail);
  let section;
  if (input.section !== undefined) {
    if (typeof input.section !== 'string') fail(400, 'invalid_arguments', 'Invalid section');
    section = input.section.trim();
    if (!section) fail(400, 'invalid_arguments', 'Invalid section');
  }
  const expectedVersion = integerArg(input, 'expected_version', { min: 1, fallback: undefined }, fail);
  const offset = integerArg(input, 'offset', { min: 0, fallback: 0 }, fail);
  const maxChars = integerArg(input, 'max_chars', {
    min: 1, max: HARD_MAX_CHARS, fallback: DEFAULT_MAX_CHARS, clamp: true,
  }, fail);

  const excludeReportId = excludeReportIdOf(deps);
  const row = store.getReportBySlug(slug);
  if (!row || row.status !== 'published' || !visibilityAllowed(row, readScope) || !row.current_version_id) {
    fail(404, 'not_found', 'Report not found');
  }
  if (excludeReportId !== null && row.id === excludeReportId) {
    fail(404, 'not_found', 'Report not found');
  }
  const version = store.getVersionById(row.current_version_id);
  if (!version || version.report_id !== row.id) fail(404, 'not_found', 'Report not found');
  const current = currentVersion(row, version);
  if (expectedVersion !== undefined && expectedVersion !== version.seq) {
    fail(409, 'version_changed', 'Report version changed; call get_report_outline again', -32000, { current_version: current });
  }

  const policy = store.inlineImagePolicy();
  if (!policy.enabled && inspectMarkdownInlineImages(version.content, { firstOnly: true }).hasImages) {
    fail(409, 'inline_images_disabled', 'Inline images are disabled; report body is unavailable');
  }

  const history = store.historyOptions(row);
  const expectedToc = parseToc(version.toc);
  let extracted;
  try {
    extracted = extractMarkdownSection(version.content, {
      title: row.title, hideHistory: true, history, section, expectedToc, imagePlaceholders: true,
    });
  } catch (error) {
    if (error?.code === 'ambiguous_section') {
      fail(400, 'ambiguous_section', error.message || 'Section title is ambiguous', -32000, { candidates: error.candidates || [] });
    }
    if (error?.code === 'section_not_found') fail(404, 'section_not_found', error.message || 'Section not found');
    throw error;
  }

  const content = extracted.content;
  const codePoints = Array.from(content);
  const totalChars = codePoints.length;
  let slice = '';
  let truncated = false;
  let nextOffset = null;
  if (offset < totalChars) {
    const end = Math.min(offset + maxChars, totalChars);
    slice = codePoints.slice(offset, end).join('');
    truncated = end < totalChars;
    nextOffset = truncated ? end : null;
  }
  const matched = extracted.section;
  return {
    slug: row.slug,
    title: row.title,
    ...(includeVisibility ? { visibility: visibilityOf(row) } : {}),
    current_version: current,
    url: publicUrl(origin, row.slug),
    ...(matched ? {
      section: { id: matched.id, title: matched.title },
      section_url: `${origin}/r/${encodeURIComponent(row.slug)}#${encodeURIComponent(matched.id)}`,
    } : {}),
    total_chars: totalChars,
    offset,
    truncated,
    next_offset: nextOffset,
    content: slice,
  };
}
