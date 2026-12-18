// 报告解读（interpretation 分类）站内共用发布服务：
// MCP 发布工具与站内执行器 complete / 重新送审同源调用，保证敏感扫描、草稿创建、
// 围栏配对检查与待审通知口径永远一致。
import { trustedSiteOrigin } from '../lib/site-url.js';
import { slugify } from '../lib/meta.js';
import { analyzeFencePairs } from '../lib/report-format-check.js';
import { UserError } from './store.js';
import { extractReportSourceUrl } from '../lib/source-url.js';
import { inspectMarkdownInlineImages } from '../lib/inline-images.js';
import {
  REPORT_FORMAT_SPEC_DIGEST, REPORT_FORMAT_SPEC_MARKDOWN, REPORT_FORMAT_MACHINE_RULES,
} from '../content/report-format-spec.js';
import packageInfo from '../../package.json' with { type: 'json' };

const CATEGORY = 'interpretation';
const MAX_CONTENT_BYTES = 1024 * 1024;
export const SCAN_NOTE = '只返回计数与命中行号，不含命中原文与内部规则名（原文留在后台审核页）';

export function getInterpretationFormatSpec(version = packageInfo.version) {
  return {
    category: CATEGORY,
    spec_version: version,
    digest: REPORT_FORMAT_SPEC_DIGEST,
    spec_markdown: REPORT_FORMAT_SPEC_MARKDOWN,
    machine_rules: REPORT_FORMAT_MACHINE_RULES,
  };
}

export function summarizeScan(scan) {
  const summary = scan?.summary || {};
  return {
    total: summary.total || 0,
    block: summary.byAction?.block || 0,
    warn: summary.byAction?.warn || 0,
    mask: summary.byAction?.mask || 0,
    truncated: Boolean(scan?.truncated),
    hit_lines: (scan?.hits || []).map((hit) => hit.line).slice(0, 50),
  };
}

function stripForLanguage(markdown) {
  let text = String(markdown ?? '');
  text = text.replace(/^---\n[\s\S]*?\n---\n?/, ' ');
  text = text.replace(/```[\s\S]*?```/g, ' ').replace(/~~~[\s\S]*?~~~/g, ' ');
  text = text.replace(/`[^`]*`/g, ' ');
  text = text.replace(/https?:\/\/\S+/gi, ' ');
  text = text.replace(/<[^>]+>/g, ' ');
  text = text.replace(/[#>*_~\-[\]()!|]/g, ' ');
  return text;
}

/** 统计剥离 front matter、围栏与 Markdown 标记后的汉字与拉丁字母数量。 */
export function languageProfile(markdown) {
  const text = stripForLanguage(markdown);
  const han = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  return { han, latin, ratio: han + latin ? han / (han + latin) : 0 };
}

/**
 * 站内解读成稿的权威最终校验（仅由执行器 complete / 重新送审强制调用，不影响 MCP 非阻断 format_check）。
 * 英文原文：要求 en/zh 围栏严格配对；中文原文：禁止双语围栏且须有实质中文正文。
 */
export function validateInterpretationOutput(markdown, sourceLang) {
  const formatCheck = analyzeFencePairs(String(markdown ?? ''));
  if (sourceLang !== 'en' && sourceLang !== 'zh') {
    return { ok: false, error: '无法识别原文语种，拒绝生成解读报告', diagnostics: { sourceLang: sourceLang ?? null }, formatCheck };
  }
  if (sourceLang === 'en') {
    const ok = formatCheck.pairs >= 1 && formatCheck.unpaired === 0 && formatCheck.strictly_alternating === true;
    return ok ? { ok: true, formatCheck } : {
      ok: false,
      error: '英文原文的双语对照报告未通过 en/zh 围栏严格配对检查',
      diagnostics: { ...formatCheck }, formatCheck,
    };
  }
  if (formatCheck.en_fences !== 0 || formatCheck.zh_fences !== 0) {
    return { ok: false, error: '中文原文的解读报告不得包含 en/zh 双语围栏', diagnostics: { ...formatCheck }, formatCheck };
  }
  const profile = languageProfile(markdown);
  if (profile.han < 80 || profile.ratio < 0.15) {
    return { ok: false, error: '中文原文的解读报告缺少实质中文正文', diagnostics: { ...formatCheck, ...profile }, formatCheck };
  }
  return { ok: true, formatCheck, language: profile };
}

function defaultFail(status, code, message) {
  const error = new UserError(message, status);
  error.code = code;
  throw error;
}

function optionalString(value, name, max, fail) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(400, 'invalid_arguments', `Invalid ${name}`);
  return value;
}

/**
 * 统一的发布/建稿入口。
 * deps: { store, config, fail?, onPendingReview?, onPublished? }
 * input: { content, filename, slug, title, summary, tags, note, notify, draft, forceDraft,
 *          origin, actor, mcp, topicMeta, deferNotify }
 */
export function publishInterpretationReport(deps, input = {}) {
  const { store, config = {}, onPendingReview, onPublished } = deps;
  const fail = deps.fail || defaultFail;
  const origin = trustedSiteOrigin(config.publicUrl) || '';
  const reviewUrlFor = (draftId) => (origin ? `${origin}/admin/drafts/${encodeURIComponent(draftId)}` : '');
  const publicUrlFor = (slug) => (origin ? `${origin}/r/${encodeURIComponent(slug)}` : '');

  const content = typeof input.content === 'string' ? input.content : '';
  if (!content.trim()) fail(400, 'invalid_arguments', 'content is required');
  if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) fail(413, 'payload_too_large', 'content exceeds 1 MiB of UTF-8');
  if (content.includes('\u0000')) fail(400, 'invalid_arguments', 'content is not text');
  // MCP 与执行器回传入口不接受内联 data 图片：只允许后台上传/粘贴链路。
  if (inspectMarkdownInlineImages(content, { firstOnly: true }).hasImages) {
    fail(400, 'inline_image_not_allowed', 'Inline data images are not accepted on this channel; upload the report through the admin console instead');
  }
  const filename = optionalString(input.filename, 'filename', 200, fail);
  const slug = optionalString(input.slug, 'slug', 200, fail);
  const title = optionalString(input.title, 'title', 200, fail);
  const summary = typeof input.summary === 'string' && input.summary.trim()
    ? optionalString(input.summary, 'summary', 400, fail) : undefined;
  const note = optionalString(input.note, 'note', 200, fail);
  if (input.notify !== undefined && typeof input.notify !== 'boolean') fail(400, 'invalid_arguments', 'Invalid notify');
  if (input.draft !== undefined && typeof input.draft !== 'boolean') fail(400, 'invalid_arguments', 'Invalid draft');
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.length > 10 || input.tags.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.length > 24))
      fail(400, 'invalid_arguments', 'Invalid tags');
  }

  // 目标校验先于一切写操作（仅可追加到报告解读且非私密的报告；错误回显零目标元数据）
  let target = null;
  if (slug) {
    target = store.getReportBySlug(slugify(slug));
    if (target && (target.category !== CATEGORY || target.visibility === 'private'))
      fail(409, 'target_not_allowed', 'The target report cannot be updated through this tool');
  }

  const mcp = input.mcp;
  const topicMeta = input.topicMeta || {};
  const forceDraft = input.forceDraft === true;
  const switchOn = forceDraft ? false : store.reportMcpAutoPublish();
  const explicitDraft = input.draft === true;
  let preScan;
  try {
    preScan = store.scanText(content);
  } catch (error) {
    if (error instanceof UserError) fail(error.status || 400, 'invalid_request', error.message);
    throw error;
  }
  const blocked = (preScan.summary.byAction?.block || 0) > 0 || preScan.truncated;
  const pending = forceDraft || explicitDraft || !switchOn || blocked;
  const reason = pending
    ? (forceDraft ? (blocked ? 'interpretation-needs-review' : 'interpretation-draft')
      : (explicitDraft || !switchOn ? 'manual-only' : 'needs-review'))
    : undefined;
  const draftMcp = mcp ? { ...mcp, reason: mcp.reason ?? reason } : undefined;

  // 站内路径的任务冻结键是权威值；仅 MCP 路径从正文推断（无法唯一识别时省略）
  const sourceUrlNorm = topicMeta.interpretationSourceUrlNorm
    || (mcp ? extractReportSourceUrl(content) : '');

  let draft;
  try {
    draft = store.createDraft({
      sourceName: filename || input.sourceName || 'report.md', raw: content,
      origin: input.origin || (mcp ? 'mcp' : 'topic'),
      actor: input.actor || (mcp ? mcp.clientId : undefined),
      overrides: {
        category: CATEGORY,
        title, summary, tags: input.tags, note, notify: input.notify === false ? false : undefined,
        target: target ? String(target.id) : 'new',
        ...(slug ? { slug } : {}),
        ...(sourceUrlNorm ? { interpretationSourceUrlNorm: sourceUrlNorm } : {}),
        ...topicMeta,
        // 围栏配对检查结果随草稿保存，便于审核页直接展示
        formatCheck: analyzeFencePairs(content),
      },
      ...(draftMcp ? { mcp: draftMcp } : {}),
    });
  } catch (error) {
    if (error instanceof UserError) fail(error.status || 400, 'invalid_request', error.message);
    throw error;
  }
  const formatCheck = analyzeFencePairs(content);
  if (draft.duplicate) {
    return {
      status: 'duplicate_pending', duplicate: true,
      draft_id: draft.id, mcp_reason: draft.mcp_reason || null,
      title: draft.meta?.title || null, review_url: reviewUrlFor(draft.id),
    };
  }
  if (pending) {
    const receipt = {
      status: 'pending_review', published: false,
      draft_id: draft.id, mcp_reason: reason,
      title: draft.meta?.title || null, review_url: reviewUrlFor(draft.id),
      scan_summary: summarizeScan(draft.scan), format_check: formatCheck,
      scan_note: SCAN_NOTE,
    };
    const emitNotice = () => Promise.resolve().then(() => onPendingReview?.({ receipt })).catch(() => {});
    if (input.deferNotify) return { ...receipt, emitNotice };
    emitNotice();
    return receipt;
  }
  let result;
  try {
    result = store.commitDraft(draft.id, {
      publish: true,
      note: note || null,
      notify: input.notify !== false,
      ...(topicMeta.topicKind === 'interpretation' ? { meta: { target: 'new' } } : {}),
    }, input.actor || (mcp ? mcp.clientId : undefined));
  } catch (error) {
    if (error instanceof UserError) fail(error.status || 400, 'invalid_request', error.message);
    throw error;
  }
  if (result.report.status === 'published') Promise.resolve().then(() => onPublished?.(result.report.id)).catch(() => {});
  return {
    status: result.unchanged ? 'unchanged' : result.created ? 'created' : 'updated',
    report_id: result.report.id, slug: result.report.slug, title: result.report.title,
    published: result.report.status === 'published',
    version: { seq: result.version.seq, label: result.version.label || result.report.cur_label || null },
    url: publicUrlFor(result.report.slug),
    scan_summary: summarizeScan(draft.scan), format_check: formatCheck,
    scan_note: SCAN_NOTE,
  };
}
