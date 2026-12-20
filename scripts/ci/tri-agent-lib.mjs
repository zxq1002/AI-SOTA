#!/usr/bin/env node
/**
 * 三工具自动化研发流水线共享库（零 npm 依赖）。
 *
 * 统一处理：
 * - PR 正文中的持久纳管标记（仅可信发布 Job 写入）；
 * - 审核回执 Schema 校验与 JSON 提取；
 * - GitHub API（PR / Issue / Artifact / Commit Status）；
 * - Actions Artifact ZIP 读取（回执只存 Artifact，不依赖 PR 评论或标签）。
 *
 * 命令行子命令：
 *   inspect         读取 PR 并判断纳管身份/阶段/Builder
 *   validate-review 从 Reviewer 原始输出提取并校验结构化回执
 *   post-status     仅在目标 SHA 仍是 PR 当前 head 时写入 Commit Status
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';

export const AGENTS = ['codex', 'antigravity', 'opencode'];
export const PHASES = ['design', 'code'];
export const REQUIRE_DEPLOY_LABEL = 'tri-agent:require-deploy';
export const MANUAL_VERIFICATION_HEADING = '维护者预核验';
const MANUAL_VERIFICATION_HEADING_RE = new RegExp(`^${MANUAL_VERIFICATION_HEADING}(?:$|[（(:：\\s])`);

function leadingIndentWidth(line) {
  let width = 0;
  for (const char of line) {
    if (char === ' ') width += 1;
    else if (char === '\t') width += 4 - (width % 4);
    else break;
  }
  return width;
}

/**
 * 判断一行缩进 ≥4 的内容是否属于缩进代码块。
 * 列表项下的嵌套复选框（上一行是父项/正文）仍应计数；仅缩进块前为空行（或同一缩进块延续）时视为代码块示例。
 */
function isIndentedCodeLine(lines, index) {
  if (leadingIndentWidth(lines[index]) < 4) return false;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const previous = lines[cursor];
    if (/^\s*$/.test(previous)) return true;
    if (leadingIndentWidth(previous) >= 4) continue;
    return false;
  }
  return true;
}

/**
 * 解析 Issue「维护者预核验」段落中的 Markdown 复选框。
 *
 * 唯一结构化确认信号：段落内存在未勾选 `- [ ]` 即视为存在待人工核验项；
 * 无该段、段落内无复选框或自由文本“无”均视为无待人工核验项（不解析自由文本）。
 * 忽略围栏代码块、缩进代码块、HTML 注释与其他段落（例如验收条件清单）中的复选框。
 */
export function parseManualVerification(body) {
  const lines = String(typeof body === 'string' ? body : '').replace(/\r\n?/g, '\n').split('\n');
  let sectionLevel = null;
  let sectionFound = false;
  let fence = null;
  let inComment = false;
  const pendingItems = [];
  const confirmedItems = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const char = fenceMatch[1][0];
      if (!fence) {
        fence = { char, len: fenceMatch[1].length };
        continue;
      }
      if (char === fence.char && fenceMatch[1].length >= fence.len && fenceMatch[2].trim() === '') {
        fence = null;
        continue;
      }
      continue;
    }
    if (fence) continue;
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    if (/^\s*<!--/.test(line) && !line.includes('-->')) {
      // 未闭合注释只忽略标记行本身，不吞掉其后可能存在的段落与复选框（Fail-Safe）。
      if (lines.slice(index + 1).some((rest) => rest.includes('-->'))) inComment = true;
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (heading) {
      if (sectionLevel !== null && heading[1].length <= sectionLevel) sectionLevel = null;
      const text = heading[2].trim();
      if (MANUAL_VERIFICATION_HEADING_RE.test(text)) {
        sectionFound = true;
        sectionLevel = heading[1].length;
      }
      continue;
    }
    // 独立加粗标题“**维护者预核验**”按最低级标题识别，支持手工撰写的 Issue（允许标题与括号间有空格）。
    const boldHeading = /^\s{0,3}\*\*([^*]+)\*\*\s*$/.exec(line);
    if (boldHeading && MANUAL_VERIFICATION_HEADING_RE.test(boldHeading[1].trim())) {
      sectionFound = true;
      sectionLevel = 6;
      continue;
    }
    if (sectionLevel === null) continue;
    if (isIndentedCodeLine(lines, index)) continue;
    // 任意缩进（含列表子项与 Tab）均计数；缩进代码块已由 isIndentedCodeLine 排除。
    const item = /^\s*[-*+][ \t]+\[([ xX])\](?:[ \t]+(.*))?$/.exec(line);
    if (!item) continue;
    const detail = String(item[2] || '').trim();
    if (item[1] === ' ') pendingItems.push(detail);
    else confirmedItems.push(detail);
  }
  return { sectionFound, pending: pendingItems.length > 0, pendingItems, confirmedItems };
}

export const GATE_CONTEXT = 'tri-agent-gate';
export const CI_CONTEXT = 'ci';
export const MANAGED_SCHEMA = 1;
export const RECEIPT_SCHEMA = 2;
export const DEFAULT_PATCH_CONFIRM_GRACE_MS = 15000;
export const DEFAULT_STATUS_CLOSE_RETRIES = 3;
export const DEFAULT_STATUS_CLOSE_RETRY_DELAY_MS = 200;
export const DEFAULT_TRANSIENT_RETRIES = 3;
export const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 200;
const MARKER_RE = /<!--\s*tri-agent-managed\s*\r?\n([\s\S]*?)-->/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

export function parseArgs(argv = process.argv.slice(2)) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      out._.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq > 2) {
      out[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

export function legalReviewers(builder) {
  return AGENTS.filter((agent) => agent !== builder);
}

export function normalizeAgent(value) {
  const v = String(value || '').trim().toLowerCase();
  return AGENTS.includes(v) ? v : null;
}

export function parsePipelineBranch(branch) {
  const m = /^(design|feat|fix)\/issue-(\d+)(?:-|$)/.exec(String(branch || ''));
  if (!m) return null;
  return {
    phase: m[1] === 'design' ? 'design' : 'code',
    issue_number: Number(m[2]),
    ...(m[1] === 'fix' ? { mode: 'lite' } : {}),
  };
}

/** 解析 PR 正文中的持久纳管标记；present 表示出现了标记片段，但可能无效。 */
export function parseManagedMarker(body) {
  const text = String(body || '');
  if (!text.includes('tri-agent-managed')) return { present: false, marker: null, error: null };
  const match = text.match(MARKER_RE);
  if (!match) return { present: true, marker: null, error: '纳管标记格式不完整' };
  let marker;
  try {
    marker = JSON.parse(match[1].trim());
  } catch {
    return { present: true, marker: null, error: '纳管标记不是有效 JSON' };
  }
  const errors = [];
  if (!marker || typeof marker !== 'object') {
    return { present: true, marker: null, error: '纳管标记不是 JSON 对象' };
  }
  if (marker.schema !== MANAGED_SCHEMA) errors.push(`schema 必须为 ${MANAGED_SCHEMA}`);
  for (const key of ['pr_number', 'issue_number']) {
    if (!Number.isInteger(marker[key]) || marker[key] <= 0) errors.push(`${key} 无效`);
  }
  if (!PHASES.includes(marker.phase)) errors.push('phase 无效');
  if (!AGENTS.includes(marker.builder)) errors.push('builder 无效');
  if (typeof marker.branch !== 'string' || !marker.branch.trim()) errors.push('branch 无效');
  if (parsePipelineBranch(marker.branch)?.mode === 'lite' && marker.plan_path !== null) {
    errors.push('轻量通道的 plan_path 必须为 null');
  }
  if (marker.revision_base_sha !== undefined
      && (typeof marker.revision_base_sha !== 'string' || !COMMIT_SHA_RE.test(marker.revision_base_sha))) {
    errors.push('revision_base_sha 无效');
  }
  if (marker.review_min_run_id !== undefined
      && (!Number.isInteger(marker.review_min_run_id) || marker.review_min_run_id < 0)) {
    errors.push('review_min_run_id 无效');
  }
  if (marker.review_min_run_attempt !== undefined) {
    if (!Number.isInteger(marker.review_min_run_attempt) || marker.review_min_run_attempt <= 0) {
      errors.push('review_min_run_attempt 无效');
    } else if (!Number.isInteger(marker.review_min_run_id) || marker.review_min_run_id <= 0) {
      errors.push('review_min_run_attempt 缺少有效的 review_min_run_id');
    }
  }
  if (errors.length) return { present: true, marker: null, error: `纳管标记无效：${errors.join('；')}` };
  return { present: true, marker, error: null };
}

export function stripManagedMarker(body) {
  return String(body || '').replace(/<!--\s*tri-agent-managed[\s\S]*?-->/g, '').trim();
}

/**
 * 解析 Design PR 维护者收敛放行指令：
 * 评论必须从开头直接以 `/tri-agent converge <7-40位hex SHA> <放行理由>` 起首（指令前缀忽略大小写，
 * 与 `.github/workflows/tri-agent-gate.yml` 的 `startsWith` 前缀预筛保持一致；单空格分隔、无前导空行/空格）。
 */
export function parseDesignConvergeCommand(body) {
  if (typeof body !== 'string') return null;
  const firstLine = body.split(/\r?\n/, 1)[0];
  const match = /^\/tri-agent converge ([0-9a-f]{7,40}) (.+)$/i.exec(firstLine);
  if (!match) return null;
  const reason = match[2].trim();
  if (!reason) return null;
  return { sha: match[1].toLowerCase(), reason };
}

/** 在评论列表中匹配当前 headSha 且时间严格晚于 latestBlockingMs 的合法维护者 converge 指令。 */
export function findValidDesignConvergeComment({ comments, headSha, approvers, latestBlockingMs }) {
  if (!headSha || !Array.isArray(approvers) || !approvers.length || !Number.isFinite(latestBlockingMs)) {
    return null;
  }
  const headLower = String(headSha).toLowerCase();
  const ordered = [...(Array.isArray(comments) ? comments : [])]
    .sort((a, b) => Number(b?.id || 0) - Number(a?.id || 0));
  for (const comment of ordered) {
    if (comment?.user?.type !== 'User') continue;
    const login = String(comment.user.login || '');
    if (!approvers.some((name) => name.toLowerCase() === login.toLowerCase())) continue;
    const parsed = parseDesignConvergeCommand(comment.body);
    if (!parsed || !headLower.startsWith(parsed.sha)) continue;
    const commentMs = Date.parse(comment.created_at || '');
    if (!Number.isFinite(commentMs) || commentMs <= latestBlockingMs) continue;
    return {
      approver: login,
      sha: parsed.sha,
      comment_id: comment.id ?? null,
      created_at: comment.created_at,
      reason: parsed.reason,
    };
  }
  return null;
}

/** 检测当前 headSha 是否存在白名单人类维护者发表的 converge 候选命令（不要求完整时间戳）。 */
export function hasDesignConvergeCandidate({ comments, headSha, approvers }) {
  if (!headSha || !Array.isArray(approvers) || !approvers.length || !Array.isArray(comments)) {
    return false;
  }
  const headLower = String(headSha).toLowerCase();
  return comments.some((comment) => {
    if (comment?.user?.type !== 'User') return false;
    const login = String(comment.user.login || '');
    if (!approvers.some((name) => name.toLowerCase() === login.toLowerCase())) return false;
    const parsed = parseDesignConvergeCommand(comment.body);
    return Boolean(parsed && headLower.startsWith(parsed.sha));
  });
}

export function isActionsBot(user) {
  return Boolean(user && user.type === 'Bot' && user.login === 'github-actions[bot]');
}

export const UPSTREAM_DISPATCH_PREFIX = '<!-- tri-agent-dispatch-review:';
const UPSTREAM_DISPATCH_MARKER_RE = /<!-- tri-agent-dispatch-review:([^\n]*?) -->/g;
const UPSTREAM_DISPATCH_KEYS = ['upstream_run_id', 'upstream_run_attempt', 'source', 'pr_number', 'head_sha'];

function isValidUpstreamDispatchPayload(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  if (keys.length !== UPSTREAM_DISPATCH_KEYS.length || !UPSTREAM_DISPATCH_KEYS.every((key) => Object.hasOwn(obj, key))) {
    return false;
  }
  return Number.isSafeInteger(obj.upstream_run_id) && obj.upstream_run_id > 0
    && Number.isSafeInteger(obj.upstream_run_attempt) && obj.upstream_run_attempt > 0
    && (obj.source === 'revision' || obj.source === 'ci-fix')
    && Number.isSafeInteger(obj.pr_number) && obj.pr_number > 0
    && typeof obj.head_sha === 'string' && COMMIT_SHA_RE.test(obj.head_sha);
}

/** 渲染上游发布触发 review_pr 的唯一结构化登记标记。 */
export function renderUpstreamDispatchMarker(payload) {
  if (!isValidUpstreamDispatchPayload(payload)) {
    throw new Error('上游接力登记标记字段无效');
  }
  const ordered = {
    upstream_run_id: payload.upstream_run_id,
    upstream_run_attempt: payload.upstream_run_attempt,
    source: payload.source,
    pr_number: payload.pr_number,
    head_sha: payload.head_sha,
  };
  return `${UPSTREAM_DISPATCH_PREFIX}${JSON.stringify(ordered)} -->`;
}

/** 解析评论正文中的上游发布接力登记标记，区分合法标记与损坏标记数量。 */
export function parseUpstreamDispatchMarkers(body) {
  const text = String(body || '');
  const markers = [];
  let invalidCount = 0;
  let matchedCount = 0;
  for (const match of text.matchAll(UPSTREAM_DISPATCH_MARKER_RE)) {
    matchedCount += 1;
    let parsed;
    try {
      parsed = JSON.parse(match[1].trim());
    } catch {
      invalidCount += 1;
      continue;
    }
    if (!isValidUpstreamDispatchPayload(parsed)) {
      invalidCount += 1;
      continue;
    }
    markers.push(parsed);
  }
  const prefixCount = text.split(UPSTREAM_DISPATCH_PREFIX).length - 1;
  if (prefixCount > matchedCount) {
    invalidCount += prefixCount - matchedCount;
  }
  return { markers, invalidCount };
}

export function renderManagedMarker(marker) {
  const ordered = {
    schema: MANAGED_SCHEMA,
    pr_number: marker.pr_number,
    issue_number: marker.issue_number,
    phase: marker.phase,
    builder: marker.builder,
    branch: marker.branch,
    plan_path: marker.plan_path || null,
  };
  if (marker.revision_base_sha !== undefined) ordered.revision_base_sha = marker.revision_base_sha;
  if (Number.isInteger(marker.review_min_run_id)) ordered.review_min_run_id = marker.review_min_run_id;
  if (Number.isInteger(marker.review_min_run_attempt)) ordered.review_min_run_attempt = marker.review_min_run_attempt;
  return `<!-- tri-agent-managed\n${JSON.stringify(ordered, null, 2)}\n-->`;
}

/** 生成统一的复审轮次标识 `<run_id>.<run_attempt>`；无有效 run_id 时返回 null。 */
export function formatReviewEpoch(runId, runAttempt = 1) {
  if (!Number.isInteger(runId) || runId <= 0) return null;
  const attempt = Number.isInteger(runAttempt) && runAttempt > 0 ? runAttempt : 1;
  return `${runId}.${attempt}`;
}

/** 归一化复审轮次；避免直接转数字把 `500.10` 折叠成 `500.1`。 */
export function normalizeReviewEpoch(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0) throw new Error(`复审轮次无效：${value}`);
    return value === 0 ? null : `${value}.1`;
  }
  if (typeof value === 'object') {
    const rawId = value.run_id ?? value.runId;
    const rawAttempt = value.run_attempt ?? value.runAttempt ?? 1;
    if (rawId === undefined || rawId === null || rawId === 0) return null;
    if (!Number.isInteger(rawId) || rawId < 0 || !Number.isInteger(rawAttempt) || rawAttempt <= 0) {
      throw new Error(`复审轮次无效：${JSON.stringify(value)}`);
    }
    return `${rawId}.${rawAttempt}`;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (/^\d+$/.test(text)) {
      const runId = Number(text);
      if (!Number.isSafeInteger(runId) || runId < 0) throw new Error(`复审轮次无效：${value}`);
      return runId === 0 ? null : `${runId}.1`;
    }
    const pair = /^(\d+)\.(\d+)$/.exec(text);
    if (pair) {
      const runId = Number(pair[1]);
      const attempt = Number(pair[2]);
      if (!Number.isSafeInteger(runId) || runId <= 0 || !Number.isSafeInteger(attempt) || attempt <= 0) {
        throw new Error(`复审轮次无效：${value}`);
      }
      return `${runId}.${attempt}`;
    }
  }
  throw new Error(`复审轮次无效：${value}`);
}

export function parseReviewEpoch(value) {
  const normalized = normalizeReviewEpoch(value);
  if (!normalized) return null;
  const [runIdStr, attemptStr] = normalized.split('.');
  return {
    run_id: Number(runIdStr),
    run_attempt: Number(attemptStr),
    epoch: normalized,
  };
}

/** 数值比较两个复审轮次 `(run_id, run_attempt)`；null 视为最小。 */
export function compareReviewEpochs(a, b) {
  const pa = parseReviewEpoch(a);
  const pb = parseReviewEpoch(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.run_id !== pb.run_id) return pa.run_id < pb.run_id ? -1 : 1;
  if (pa.run_attempt !== pb.run_attempt) return pa.run_attempt < pb.run_attempt ? -1 : 1;
  return 0;
}

export function formatPendingDescription(reviewEpoch) {
  const normalized = normalizeReviewEpoch(reviewEpoch);
  if (!normalized) throw new Error(`全量复审轮次无效：${reviewEpoch}`);
  return `全量复审占位 #${normalized}`;
}

export function formatAcceptedDescription(reviewEpoch) {
  const normalized = normalizeReviewEpoch(reviewEpoch);
  if (!normalized) throw new Error(`全量复审轮次无效：${reviewEpoch}`);
  return `全量复审已受理 #${normalized}`;
}

export function isExpectedPendingStatus(statusRow, expectedEpoch) {
  if (!statusRow || typeof statusRow !== 'object') return false;
  if (statusRow.context !== GATE_CONTEXT || statusRow.state !== 'pending') return false;
  return String(statusRow.description || '').trim() === formatPendingDescription(expectedEpoch);
}

export function isExpectedAcceptedStatus(statusRow, expectedEpoch) {
  if (!statusRow || typeof statusRow !== 'object') return false;
  if (statusRow.context !== GATE_CONTEXT || statusRow.state !== 'pending') return false;
  return String(statusRow.description || '').trim() === formatAcceptedDescription(expectedEpoch);
}

/**
 * 以状态在 GitHub 的可见时间（created_at/updated_at）判断是否在截止前生效；
 * 旧测试/极少数缺少时间字段的响应回退到调用方提供的本地时间，真实 API 始终携带 created_at。
 */
export function isStatusVisibleBefore(statusRow, deadlineMs, fallbackNow = null) {
  if (!Number.isFinite(deadlineMs)) return true;
  const raw = statusRow?.created_at || statusRow?.updated_at;
  const visibleAt = raw ? Date.parse(raw) : NaN;
  if (Number.isFinite(visibleAt)) {
    // GitHub 状态时间为秒级；把截止对齐到整秒，严格早于截止才受理，同一秒内迟到按超时。
    return visibleAt < Math.floor(deadlineMs / 1000) * 1000;
  }
  if (Number.isFinite(fallbackNow)) return fallbackNow < deadlineMs;
  return false;
}

/**
 * 门禁判定顺序：先判持久纳管身份，再查审核产物。
 * - 有有效标记：纳管；
 * - 标记损坏/缺失但分支命中 design/issue-<N>、feat/issue-<N> 或 fix/issue-<N>：仍按纳管处理并阻塞（Fail-Closed）；
 * - 两者都不命中：普通人工 PR，豁免双审。
 */
export function classifyManagement(pr) {
  const body = pr?.body || '';
  const branch = pr?.head?.ref || '';
  const branchInfo = parsePipelineBranch(branch);
  const parsed = parseManagedMarker(body);
  const base = {
    managed: false,
    branch,
    phase: branchInfo?.phase || null,
    issue_number: branchInfo?.issue_number || null,
    builder: null,
    plan_path: null,
    review_min_run_id: null,
    review_min_run_attempt: null,
    review_epoch: null,
    marker: null,
    error: null,
    branch_rule: branchInfo,
  };
  if (parsed.error) {
    return { ...base, managed: true, error: parsed.error };
  }
  if (parsed.marker) {
    const marker = parsed.marker;
    if (pr?.number && marker.pr_number !== pr.number) {
      return { ...base, managed: true, error: `纳管标记 PR 编号（${marker.pr_number}）与当前 PR（${pr.number}）不一致` };
    }
    if (marker.branch !== branch) {
      return { ...base, managed: true, error: `纳管标记分支（${marker.branch}）与 PR 分支（${branch}）不一致` };
    }
    if (branchInfo && (branchInfo.phase !== marker.phase || branchInfo.issue_number !== marker.issue_number)) {
      return {
        ...base,
        managed: true,
        error: `纳管标记阶段/议题（${marker.phase} #${marker.issue_number}）与分支规约（${branchInfo.phase} #${branchInfo.issue_number}）不一致`,
      };
    }
    const reviewMinRunId = Number.isInteger(marker.review_min_run_id) ? marker.review_min_run_id : null;
    const reviewMinRunAttempt = reviewMinRunId !== null && reviewMinRunId > 0
      ? (Number.isInteger(marker.review_min_run_attempt) ? marker.review_min_run_attempt : 1)
      : null;
    const reviewEpoch = reviewMinRunId !== null && reviewMinRunId > 0
      ? formatReviewEpoch(reviewMinRunId, reviewMinRunAttempt)
      : null;
    return {
      ...base,
      managed: true,
      phase: marker.phase,
      issue_number: marker.issue_number,
      builder: marker.builder,
      plan_path: marker.plan_path || null,
      review_min_run_id: reviewMinRunId,
      review_min_run_attempt: reviewMinRunAttempt,
      review_epoch: reviewEpoch,
      marker,
    };
  }
  if (branchInfo) {
    return {
      ...base,
      managed: true,
      error: '缺失持久纳管标记（仅可信发布步骤可写入）',
    };
  }
  return base;
}

/** 从模型输出中提取最后一个可解析的 JSON 对象（优先 ```json 代码块）。 */
export function extractJsonObject(text) {
  if (typeof text !== 'string') return null;
  const fences = [...text.matchAll(/```(?:json)?\s*\r?\n([\s\S]*?)```/gi)];
  for (let i = fences.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(fences[i][1].trim());
    } catch {
      // 继续尝试其他代码块
    }
  }
  try {
    return JSON.parse(text.trim());
  } catch {
    // 输出前后可能带日志，继续扫描
  }
  // 无代码块时取最后一个可解析的平衡 JSON 对象（CLI 可能先输出 JSON 事件日志）。
  let last = null;
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf('{', cursor);
    if (start === -1) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) break;
    try {
      last = JSON.parse(text.slice(start, end + 1));
      cursor = end + 1;
    } catch {
      cursor = start + 1;
    }
  }
  return last;
}

const clip = (value, max = 4000) => String(value ?? '').slice(0, max);

function normalizeItems(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 100).map((item) => ({
    location: clip(item?.location, 300),
    detail: clip(item?.detail ?? item?.message, 4000),
  }));
}

/**
 * 校验结构性审核回执。
 * expected 中的 pr_number / issue_number / phase / checked_out_sha / builder / reviewer 必须严格匹配。
 * requireRunId=false 用于模型原始输出；最终归档回执必须带可信 run_id。
 */
export function validateReceipt(raw, expected = {}, { requireRunId = true } = {}) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['回执不是 JSON 对象'], receipt: null };
  }
  if (raw.schema !== RECEIPT_SCHEMA) errors.push(`schema 必须为 ${RECEIPT_SCHEMA}`);
  for (const key of ['pr_number', 'issue_number']) {
    if (!Number.isInteger(raw[key]) || raw[key] <= 0) errors.push(`${key} 无效`);
  }
  if (!PHASES.includes(raw.phase)) errors.push('phase 无效');
  if (!/^[0-9a-f]{40}$/.test(String(raw.checked_out_sha || ''))) errors.push('checked_out_sha 必须是 40 位小写十六进制');
  if (!AGENTS.includes(raw.builder)) errors.push('builder 无效');
  if (!AGENTS.includes(raw.reviewer)) errors.push('reviewer 无效');
  if (!['APPROVE', 'REQUEST_CHANGES'].includes(raw.verdict)) errors.push('verdict 无效');
  if (!Array.isArray(raw.blocking)) errors.push('blocking 必须是数组');
  if (!Array.isArray(raw.suggestions)) errors.push('suggestions 必须是数组');
  if (requireRunId && (!Number.isInteger(raw.run_id) || raw.run_id <= 0)) errors.push('run_id 无效');
  if (raw.run_attempt !== undefined && (!Number.isInteger(raw.run_attempt) || raw.run_attempt <= 0)) {
    errors.push('run_attempt 无效');
  }

  const checks = [
    ['pr_number', expected.pr_number],
    ['issue_number', expected.issue_number],
    ['phase', expected.phase],
    ['checked_out_sha', expected.checked_out_sha],
    ['builder', expected.builder],
    ['reviewer', expected.reviewer],
  ];
  for (const [key, want] of checks) {
    if (want !== undefined && want !== null && raw[key] !== want) {
      errors.push(`${key} 期望 ${want}，实际 ${raw[key]}`);
    }
  }
  if (expected.run_id !== undefined && raw.run_id !== expected.run_id) {
    errors.push(`run_id 期望 ${expected.run_id}，实际 ${raw.run_id}`);
  }
  if (expected.run_attempt !== undefined && (Number.isInteger(raw.run_attempt) ? raw.run_attempt : 1) !== expected.run_attempt) {
    errors.push(`run_attempt 期望 ${expected.run_attempt}，实际 ${raw.run_attempt}`);
  }
  if (raw.reviewer && raw.builder && raw.reviewer === raw.builder) errors.push('reviewer 不能与 builder 相同');
  if (Array.isArray(raw.blocking) && Array.isArray(raw.suggestions)) {
    const items = [...raw.blocking, ...raw.suggestions];
    if (items.length > 200) errors.push('回执条目过多');
    if (raw.verdict === 'APPROVE' && raw.blocking.length > 0) errors.push('存在阻塞意见时 verdict 必须为 REQUEST_CHANGES');
    if (raw.verdict === 'REQUEST_CHANGES' && raw.blocking.length === 0) errors.push('REQUEST_CHANGES 必须至少包含一条阻塞意见');
    for (const item of raw.blocking) {
      if (!item || typeof item !== 'object' || !String(item.detail || '').trim()) errors.push('blocking 项缺少 detail');
    }
  }
  if (errors.length) return { ok: false, errors, receipt: null };

  const normalizedAttempt = Number.isInteger(raw.run_attempt) ? raw.run_attempt : undefined;
  return {
    ok: true,
    errors: [],
    receipt: {
      schema: RECEIPT_SCHEMA,
      pr_number: raw.pr_number,
      issue_number: raw.issue_number,
      phase: raw.phase,
      checked_out_sha: raw.checked_out_sha,
      builder: raw.builder,
      reviewer: raw.reviewer,
      verdict: raw.verdict,
      blocking: normalizeItems(raw.blocking),
      suggestions: normalizeItems(raw.suggestions),
      run_id: requireRunId ? raw.run_id : (Number.isInteger(raw.run_id) ? raw.run_id : undefined),
      ...(normalizedAttempt ? { run_attempt: normalizedAttempt } : {}),
      ...(Number.isInteger(raw.review_run_id) && raw.review_run_id > 0 ? { review_run_id: raw.review_run_id } : {}),
      ...(Number.isInteger(raw.review_run_attempt) && raw.review_run_attempt > 0 ? { review_run_attempt: raw.review_run_attempt } : {}),
    },
  };
}

export function artifactName(prNumber, sha, reviewer) {
  return `tri-agent-receipt-pr${prNumber}-${sha}-${reviewer}`;
}

export function rawArtifactName(round, sha, reviewer) {
  return `tri-agent-raw-r${round}-${sha}-${reviewer}`;
}

export function truncate(value, max = 140) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * 读取 ZIP 中的指定文件（GitHub Actions Artifact 即 ZIP）。
 * 仅支持 stored/deflate，足够读取小型 JSON 回执。
 */
export function readZipEntry(buffer, wanted = 'receipt.json') {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 22) throw new Error('不是有效的 ZIP 文件');
  let eocd = -1;
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= stop; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP 缺少中央目录');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('不支持 ZIP64 格式');
  if (cdOffset >= buf.length) throw new Error('ZIP 中央目录偏移无效');
  let offset = cdOffset;
  let fallback = null;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buf.length) throw new Error('ZIP 中央目录越界');
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error('ZIP 中央目录条目损坏');
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    if (compSize === 0xffffffff || localOffset === 0xffffffff) throw new Error('不支持 ZIP64 格式');
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    if (flags & 0x1) throw new Error('不支持加密 ZIP');
    if (name === wanted || (!fallback && !name.endsWith('/') && name.endsWith('.json'))) {
      if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
        throw new Error('ZIP 本地文件头损坏');
      }
      const localNameLen = buf.readUInt16LE(localOffset + 26);
      const localExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      if (dataStart + compSize > buf.length) throw new Error('ZIP 数据区越界');
      const compressed = buf.subarray(dataStart, dataStart + compSize);
      let data;
      if (method === 0) data = Buffer.from(compressed);
      else if (method === 8) data = inflateRawSync(compressed);
      else throw new Error(`不支持的 ZIP 压缩方法 ${method}`);
      if (name === wanted) return { name, data };
      fallback = { name, data };
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return fallback;
}

export class GitHubApiError extends Error {
  constructor(status, message, body) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.body = body;
  }
}

export function isTransientError(error) {
  return Boolean(
    error
    && error.name !== 'SyntaxError'
    && error.code !== 'DESIGN_HANDOFF_BLOCKED'
    && (!error.status || error.status >= 500 || error.status === 429),
  );
}

export async function withTransientRetry(fn, {
  maxAttempts = DEFAULT_TRANSIENT_RETRIES,
  delayMs = DEFAULT_TRANSIENT_RETRY_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  shouldRetry = isTransientError,
} = {}) {
  const attempts = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 1;
  const waitMs = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 0;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !shouldRetry(error)) {
        throw error;
      }
      if (waitMs > 0) await sleep(waitMs);
    }
  }
  throw lastError;
}

export class GitHubApi {
  constructor({ repo, token, fetchImpl = globalThis.fetch, apiBase = process.env.GITHUB_API_URL || 'https://api.github.com' } = {}) {
    if (!repo || !/^[^/]+\/[^/]+$/.test(repo)) throw new Error(`仓库名无效：${repo}`);
    if (!token) throw new Error('缺少 GITHUB_TOKEN');
    if (typeof fetchImpl !== 'function') throw new Error('当前 Node 环境缺少 fetch');
    this.repo = repo;
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.apiBase = apiBase.replace(/\/$/, '');
    this.workflowRunCache = new Map();
  }

  authHeaders(extra = {}) {
    return {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${this.token}`,
      'user-agent': 'ai-sota-tri-agent',
      'x-github-api-version': '2022-11-28',
      ...extra,
    };
  }

  async request(method, path, { body, accept } = {}) {
    const res = await this.fetchImpl(`${this.apiBase}${path}`, {
      method,
      headers: this.authHeaders({
        ...(accept ? { accept } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      }),
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'follow',
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const message = data?.message || `${method} ${path} 返回 HTTP ${res.status}`;
      throw new GitHubApiError(res.status, message, data);
    }
    return data;
  }

  async getPull(number) {
    return this.request('GET', `/repos/${this.repo}/pulls/${number}`);
  }

  async getBranchHead(branch) {
    const encoded = String(branch || '').split('/').map(encodeURIComponent).join('/');
    const ref = await this.request('GET', `/repos/${this.repo}/git/ref/heads/${encoded}`);
    return ref?.ref === `refs/heads/${branch}` && ref.object?.type === 'commit'
      && /^[0-9a-f]{40}$/.test(ref.object.sha || '') ? ref.object.sha : null;
  }

  async getWorkflowRun(id) {
    const key = String(id);
    if (this.workflowRunCache.has(key)) return this.workflowRunCache.get(key);
    const run = await this.request('GET', `/repos/${this.repo}/actions/runs/${id}`);
    this.workflowRunCache.set(key, run);
    return run;
  }

  async getWorkflowRunFresh(id) {
    const run = await this.request('GET', `/repos/${this.repo}/actions/runs/${id}`);
    this.workflowRunCache.set(String(id), run);
    return run;
  }

  async getIssue(number) {
    return this.request('GET', `/repos/${this.repo}/issues/${number}`);
  }

  async getIssueComment(commentId) {
    return this.request('GET', `/repos/${this.repo}/issues/comments/${commentId}`);
  }

  async getCommit(sha) {
    return this.request('GET', `/repos/${this.repo}/commits/${sha}`);
  }

  async listCommitStatuses(sha) {
    const out = [];
    for (let page = 1; page <= 10; page++) {
      const rows = await this.request('GET', `/repos/${this.repo}/commits/${sha}/statuses?per_page=100&page=${page}`);
      out.push(...rows);
      if (rows.length < 100) break;
    }
    return out;
  }

  /** 读取 GitHub 组合状态接口；statuses 中每个 context 至多一条，即当前最新生效记录。 */
  async getCombinedStatus(sha) {
    return this.request('GET', `/repos/${this.repo}/commits/${sha}/status`);
  }

  /** 按 GitHub 判定口径读取指定 context 在目标 SHA 上的当前最新生效状态。 */
  async getLatestCommitStatus(sha, context) {
    const combined = await this.getCombinedStatus(sha);
    const rows = Array.isArray(combined?.statuses) ? combined.statuses : [];
    return rows.find((row) => row.context === context) || null;
  }

  async listPullCommits(number) {
    const out = [];
    for (let page = 1; page <= 30; page++) {
      const rows = await this.request('GET', `/repos/${this.repo}/pulls/${number}/commits?per_page=100&page=${page}`);
      out.push(...rows);
      if (rows.length < 100) break;
    }
    return out;
  }

  async getPullFiles(number) {
    const out = [];
    for (let page = 1; page <= 30; page++) {
      const rows = await this.request('GET', `/repos/${this.repo}/pulls/${number}/files?per_page=100&page=${page}`);
      out.push(...rows);
      if (rows.length < 100) break;
    }
    return out;
  }

  async hasNormalFile(path, commitSha) {
    return (await this.nonNormalFiles([path], commitSha)).length === 0;
  }

  async nonNormalFiles(paths, commitSha) {
    const commit = await this.request('GET', `/repos/${this.repo}/git/commits/${commitSha}`);
    if (!/^[0-9a-f]{40}$/.test(commit?.tree?.sha || '')) return paths;
    const tree = await this.request('GET', `/repos/${this.repo}/git/trees/${commit.tree.sha}?recursive=1`);
    if (tree?.truncated !== false || !Array.isArray(tree.tree)) return paths;
    const normal = new Set(tree.tree.filter((entry) => entry.type === 'blob' && entry.mode === '100644').map((entry) => entry.path));
    return paths.filter((path) => !normal.has(path));
  }

  async hasClosingIssueLinks(number) {
    const [owner, name] = this.repo.split('/');
    const data = await this.request('POST', '/graphql', {
      body: {
        query: 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){closingIssuesReferences(first:1){totalCount}}}}',
        variables: { owner, name, number },
      },
    });
    if (data?.errors?.length) throw new Error('无法核实 PR 的 GitHub 自动关单关联');
    return data?.data?.repository?.pullRequest?.closingIssuesReferences?.totalCount !== 0;
  }

  async squashPull(number, sha, issueNumber, phase = 'design') {
    return this.request('PUT', `/repos/${this.repo}/pulls/${number}/merge`, {
      body: {
        sha,
        merge_method: 'squash',
        commit_title: phase === 'design' ? `[Design] #${issueNumber} Add proposal (#${number})` : `[Code] #${issueNumber} Implement change (#${number})`,
        commit_message: `Relates to #${issueNumber}`,
      },
    });
  }

  async findOpenPullByHead(branch) {
    const owner = this.repo.split('/')[0];
    const rows = await this.request('GET', `/repos/${this.repo}/pulls?head=${owner}:${encodeURIComponent(branch)}&state=open&per_page=20`);
    return rows.find((row) => row.head?.ref === branch) || null;
  }

  async createPull({ title, head, base = 'main', body }) {
    return this.request('POST', `/repos/${this.repo}/pulls`, { body: { title, head, base, body } });
  }

  async updatePull(number, patch) {
    return this.request('PATCH', `/repos/${this.repo}/pulls/${number}`, { body: patch });
  }

  async listIssueComments(number, { requireComplete = false } = {}) {
    const out = [];
    const seen = new Set();
    for (let page = 1; page <= 30; page++) {
      const rows = await this.request('GET', `/repos/${this.repo}/issues/${number}/comments?per_page=100&page=${page}`);
      if (!Array.isArray(rows) || rows.length > 100) throw new Error('Issue 留言分页响应无效');
      if (requireComplete) {
        for (const { id } of rows) {
          if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) throw new Error('Issue 留言分页包含无效或重复记录');
          seen.add(id);
        }
      }
      out.push(...rows);
      if (rows.length < 100) return out;
    }
    if (requireComplete) throw new Error('无法在分页上限内确认当前授权');
    return out;
  }

  async commentIssue(number, body) {
    return this.request('POST', `/repos/${this.repo}/issues/${number}/comments`, { body: { body } });
  }

  async closeIssue(number) {
    return this.request('PATCH', `/repos/${this.repo}/issues/${number}`, { body: { state: 'closed', state_reason: 'completed' } });
  }

  async postStatus(sha, { state, context, description, target_url }) {
    return this.request('POST', `/repos/${this.repo}/statuses/${sha}`, {
      body: { state, context, description: truncate(description, 140), target_url },
    });
  }

  async dispatchWorkflow(workflow, ref, inputs) {
    return this.request('POST', `/repos/${this.repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
      body: { ref, inputs },
    });
  }

  async listArtifacts(name) {
    const data = await this.request('GET', `/repos/${this.repo}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`);
    return (data?.artifacts || []).filter((row) => row.name === name);
  }

  async listPullsForCommit(sha) {
    return this.request('GET', `/repos/${this.repo}/commits/${sha}/pulls?per_page=20`);
  }

  async listClosedPulls({ base = 'main', maxPages = 20 } = {}) {
    const out = [];
    const pages = Number.isInteger(maxPages) && maxPages > 0 ? maxPages : 20;
    for (let page = 1; page <= pages; page++) {
      const rows = await this.request(
        'GET',
        `/repos/${this.repo}/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=100&page=${page}`,
      );
      if (!Array.isArray(rows)) break;
      out.push(...rows);
      if (rows.length < 100) break;
    }
    return out;
  }

  async deleteArtifact(id) {
    await this.request('DELETE', `/repos/${this.repo}/actions/artifacts/${id}`);
  }

  async listWorkflowRunsForSha(workflow, sha, { perPage = 20 } = {}) {
    const data = await this.request(
      'GET',
      `/repos/${this.repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?head_sha=${encodeURIComponent(sha)}&per_page=${perPage}`,
    );
    return Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
  }

  async listWorkflowRunJobs(runId) {
    const out = [];
    for (let page = 1; page <= 5; page++) {
      const data = await this.request('GET', `/repos/${this.repo}/actions/runs/${runId}/jobs?per_page=100&page=${page}`);
      const rows = Array.isArray(data?.jobs) ? data.jobs : [];
      out.push(...rows);
      if (rows.length < 100) return out;
    }
    throw new Error(`工作流运行 ${runId} 的 Job 列表超出分页上限`);
  }

  async listWorkflowRunAttemptJobs(runId, attempt) {
    const out = [];
    for (let page = 1; page <= 5; page++) {
      const data = await this.request('GET', `/repos/${this.repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`);
      const rows = Array.isArray(data?.jobs) ? data.jobs : [];
      out.push(...rows);
      if (rows.length < 100) {
        if (Number.isInteger(data?.total_count) && data.total_count > out.length) {
          throw new Error(`工作流运行 ${runId}#${attempt} 的 Job 列表不完整`);
        }
        return out;
      }
    }
    throw new Error(`工作流运行 ${runId}#${attempt} 的 Job 列表超出分页上限`);
  }

  async downloadJobLogs(jobId) {
    const url = `${this.apiBase}/repos/${this.repo}/actions/jobs/${jobId}/logs`;
    let res = await this.fetchImpl(url, { headers: this.authHeaders(), redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new GitHubApiError(res.status, '日志下载重定向缺少 Location');
      // 不向对象存储转发 Authorization 头
      res = await this.fetchImpl(location, { redirect: 'follow' });
    }
    if (!res.ok) throw new GitHubApiError(res.status, `下载 Job 日志失败（HTTP ${res.status}）`);
    return res.text();
  }

  async downloadArtifactZip(id) {
    const url = `${this.apiBase}/repos/${this.repo}/actions/artifacts/${id}/zip`;
    let res = await this.fetchImpl(url, { headers: this.authHeaders(), redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new GitHubApiError(res.status, '回执下载重定向缺少 Location');
      // 不向对象存储转发 Authorization 头
      res = await this.fetchImpl(location, { redirect: 'follow' });
    }
    if (!res.ok) throw new GitHubApiError(res.status, `下载回执 Artifact 失败（HTTP ${res.status}）`);
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * 查找某 PR/SHA/reviewer 最新的一份回执。
   * 只采信最新 Artifact：较新产物过期、不可读或无效时直接阻塞，不回退到更早的旧批准，
   * 避免全量复审/失败重跑时沿用历史 APPROVE。
   */
  async findReceipt({ prNumber, sha, phase, builder, reviewer, issueNumber, minRunId = null, minRunAttempt = null }) {
    const name = artifactName(prNumber, sha, reviewer);
    let artifacts;
    try {
      artifacts = await this.listArtifacts(name);
    } catch (error) {
      return { ok: false, reason: `读取回执失败：${error.message}`, transient: isTransientError(error) };
    }
    if (!artifacts.length) return { ok: false, reason: `${reviewer} 回执缺失`, transient: false };
    const artifact = [...artifacts].sort((a, b) => Number(b.id) - Number(a.id))[0];
    if (artifact.expired) return { ok: false, reason: `${reviewer} 回执 Artifact 已过期`, transient: false };
    const run = artifact.workflow_run || {};
    if (!Number.isInteger(run.id) || run.id <= 0) {
      return { ok: false, reason: `${reviewer} 回执缺少来源运行 id`, transient: false };
    }
    // 不能用归档运行编号提前判定下限：较早的普通补审运行可能刚刷新了合法审核的封装，
    // 真实下限在解析回执后按原审核身份 review_run_id/review_run_attempt 判定。
    if (run.head_branch !== 'main') {
      return { ok: false, reason: `${reviewer} 回执来源分支非 main`, transient: false };
    }
    let workflowRun;
    try {
      workflowRun = await this.getWorkflowRun(run.id);
    } catch (error) {
      return { ok: false, reason: `${reviewer} 回执来源运行读取失败：${error.message}`, transient: isTransientError(error) };
    }
    if (workflowRun?.path !== '.github/workflows/tri-agent-dev.yml') {
      return { ok: false, reason: `${reviewer} 回执来源工作流不符`, transient: false };
    }
    let zip;
    try {
      zip = await this.downloadArtifactZip(artifact.id);
    } catch (error) {
      return { ok: false, reason: `${reviewer} 回执读取失败：${error.message}`, transient: isTransientError(error) };
    }
    let parsed;
    try {
      const entry = readZipEntry(zip, 'receipt.json');
      if (!entry) throw new Error('Artifact 内缺少 receipt.json');
      parsed = JSON.parse(entry.data.toString('utf8'));
    } catch (error) {
      return { ok: false, reason: `${reviewer} 回执读取失败：${error.message}`, transient: false };
    }
    const validated = validateReceipt(parsed, { pr_number: prNumber, checked_out_sha: sha, phase, builder, reviewer, issue_number: issueNumber });
    if (!validated.ok) return { ok: false, reason: `${reviewer} 回执无效：${validated.errors[0]}`, transient: false };
    if (validated.receipt.run_id !== run.id) {
      return { ok: false, reason: `${reviewer} 回执 run_id 与来源运行不一致`, transient: false };
    }
    // 轮次下限按原始审核身份判定：仅重跑归档时封装运行/尝试会更新，
    // 必须回看 review_run_id/review_run_attempt；旧格式缺失时回填原 run_id/run_attempt。
    const reviewIdentityId = Number.isInteger(validated.receipt.review_run_id) && validated.receipt.review_run_id > 0
      ? validated.receipt.review_run_id
      : validated.receipt.run_id;
    const reviewIdentityAttempt = Number.isInteger(validated.receipt.review_run_attempt) && validated.receipt.review_run_attempt > 0
      ? validated.receipt.review_run_attempt
      : (Number.isInteger(validated.receipt.run_attempt) ? validated.receipt.run_attempt : 1);
    if (minRunId !== null) {
      const minAttempt = Number.isInteger(minRunAttempt) && minRunAttempt > 0 ? minRunAttempt : 1;
      if (reviewIdentityId < minRunId) {
        return { ok: false, reason: `${reviewer} 回执来源运行早于全量复审基线`, transient: false };
      }
      if (reviewIdentityId === minRunId && reviewIdentityAttempt < minAttempt) {
        return { ok: false, reason: `${reviewer} 回执来源尝试早于全量复审基线`, transient: false };
      }
    }
    return { ok: true, receipt: validated.receipt, artifact };
  }
}

/** 仅在 PR 仍处于打开状态（默认要求）且目标 SHA 仍是当前 head 时写入 Commit Status，避免竞态覆盖已关闭/合并 PR 或新提交。 */
export async function postStatusIfCurrent({ api, prNumber, sha, state, context, description, targetUrl, expectedReviewEpoch, requireOpen = true }) {
  const pr = await api.getPull(prNumber);
  if (requireOpen && pr.state !== 'open') {
    return { posted: false, reason: `PR 当前状态为 ${pr.state || '未知'}（非 open），跳过状态写入` };
  }
  if (pr.head?.sha !== sha) {
    return { posted: false, reason: `PR 当前 head 已变化为 ${pr.head?.sha || '未知'}，跳过写入旧 SHA 状态` };
  }
  if (expectedReviewEpoch !== undefined) {
    const expected = normalizeReviewEpoch(expectedReviewEpoch);
    const classification = classifyManagement(pr);
    if (classification.error) {
      return { posted: false, reason: '纳管标记在写入前失效，跳过状态写入' };
    }
    if (classification.managed && classification.review_epoch !== expected) {
      return {
        posted: false,
        reason: `复审轮次已变化（计算时 ${expected ?? '无'}，当前 ${classification.review_epoch ?? '无'}），跳过旧结论写入`,
      };
    }
  }
  await api.postStatus(sha, { state, context, description, target_url: targetUrl });
  return { posted: true };
}

/** 在串行门禁入口内为失败路径补写可重试 failure，返回真实落盘状态。 */
async function closePendingWithRetry({
  api,
  prNumber,
  sha,
  description,
  targetUrl,
  expectedReviewEpoch,
  maxAttempts = DEFAULT_STATUS_CLOSE_RETRIES,
  retryDelayMs = DEFAULT_STATUS_CLOSE_RETRY_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const limit = Math.max(1, Number(maxAttempts) || 1);
  const delay = Math.max(0, Number(retryDelayMs) || 0);
  let lastError = null;
  for (let attempt = 1; attempt <= limit; attempt++) {
    try {
      const res = await postStatusIfCurrent({
        api,
        prNumber,
        sha,
        state: 'failure',
        context: GATE_CONTEXT,
        description: truncate(description),
        targetUrl,
        expectedReviewEpoch,
      });
      if (res.posted) {
        return { closed: true, posted: true, attempts: attempt, reason: null, error: null };
      }
      return {
        closed: false,
        posted: false,
        attempts: attempt,
        reason: res.reason || '状态写入被跳过',
        error: null,
      };
    } catch (error) {
      lastError = error;
      const retryable = !error?.status || error.status >= 500 || error.status === 429;
      if (!retryable || attempt >= limit) {
        console.error(`⚠️ 全量复审补写 failure 第 ${attempt}/${limit} 次失败：${error.message}`);
        return {
          closed: false,
          posted: false,
          attempts: attempt,
          reason: null,
          error: lastError?.message || String(lastError),
        };
      }
      if (delay > 0) await sleep(delay);
    }
  }
  return {
    closed: false,
    posted: false,
    attempts: limit,
    reason: null,
    error: lastError?.message || '未知写入异常',
  };
}

function formatCloseOutcomeNote(closeResult, retainedEpoch) {
  if (closeResult.closed) {
    return retainedEpoch
      ? `已保留单调轮次 ${retainedEpoch} 并补写可重试失败以关闭待决状态`
      : '已保留原轮次并补写可重试失败以关闭待决状态';
  }
  if (closeResult.error) {
    return `补写失败重试 ${closeResult.attempts} 次后仍出错（${closeResult.error}），当前 pending 占位可能仍残留；已保留当前轮次 ${retainedEpoch ?? '原值'}，请触发新的复审尝试重试`;
  }
  return `未覆盖门禁状态（${closeResult.reason}），已保留当前轮次 ${retainedEpoch ?? '原值'}`;
}

/**
 * 在按 PR 串行的可信门禁入口中原子受理全量复审：
 * 1. 按 (run_id, run_attempt) 单调递增校验，拒绝早于/等于当前轮次的回退请求；
 * 2. 先写入临时占位 pending 并确认成为最新状态，复核受理截止时间后再推进 PR 纳管标记；
 * 3. 若写占位、确认或截止复核失败，纳管标记保持不变并对已写入的占位做有界重试补写 failure；
 * 4. 推进纳管标记后复核 SHA/轮次与确认截止时间，超限则保留单调轮次并补写 failure（如实反馈是否关闭）；
 * 5. 全部核验通过且仍在确认窗口内时，发布显式受理确认状态，供发起方核对后启动重审。
 */
export async function beginFullReview({
  api,
  prNumber,
  sha,
  reviewEpoch,
  targetUrl,
  deadlineMs = null,
  confirmDeadlineMs = null,
  patchConfirmGraceMs = DEFAULT_PATCH_CONFIRM_GRACE_MS,
  statusCloseRetries = DEFAULT_STATUS_CLOSE_RETRIES,
  statusCloseRetryDelayMs = DEFAULT_STATUS_CLOSE_RETRY_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
}) {
  const target = parseReviewEpoch(reviewEpoch);
  if (!target) throw new Error(`全量复审轮次无效：${reviewEpoch}`);

  let parsedDeadline = null;
  if (deadlineMs !== undefined && deadlineMs !== null && deadlineMs !== '') {
    parsedDeadline = Number(deadlineMs);
    if (!Number.isSafeInteger(parsedDeadline) || parsedDeadline <= 0) {
      throw new Error(`全量复审受理截止时间无效：${deadlineMs}`);
    }
  }
  let parsedConfirmDeadline = null;
  if (confirmDeadlineMs !== undefined && confirmDeadlineMs !== null && confirmDeadlineMs !== '') {
    parsedConfirmDeadline = Number(confirmDeadlineMs);
    if (!Number.isSafeInteger(parsedConfirmDeadline) || parsedConfirmDeadline <= 0) {
      throw new Error(`全量复审确认截止时间无效：${confirmDeadlineMs}`);
    }
    if (parsedDeadline !== null && parsedConfirmDeadline < parsedDeadline) {
      throw new Error(`全量复审确认截止时间早于受理截止时间：${confirmDeadlineMs} < ${parsedDeadline}`);
    }
  } else if (parsedDeadline !== null) {
    const grace = Number(patchConfirmGraceMs);
    parsedConfirmDeadline = parsedDeadline + (Number.isFinite(grace) && grace >= 0 ? grace : 0);
  }
  const checkDeadline = () => {
    if (parsedDeadline !== null && now() >= parsedDeadline) {
      return {
        accepted: false,
        reason: `全量复审受理请求已超过截止时间（${new Date(parsedDeadline).toISOString()}），拒绝迟到占位`,
      };
    }
    return null;
  };
  const expiredBeforeFetch = checkDeadline();
  if (expiredBeforeFetch) return expiredBeforeFetch;

  const pr = await api.getPull(prNumber);
  if (pr.state !== 'open') {
    return { accepted: false, reason: 'PR 非打开状态，拒绝受理全量复审' };
  }
  if (pr.head?.sha !== sha) {
    return { accepted: false, reason: `PR 当前 head 已变化为 ${pr.head?.sha || '未知'}，跳过旧 SHA 全量复审` };
  }
  const classification = classifyManagement(pr);
  if (!classification.managed || classification.error || !classification.builder || !classification.marker) {
    return { accepted: false, reason: classification.error || '非有效纳管 PR，拒绝受理全量复审' };
  }

  const currentEpoch = classification.review_epoch;
  if (currentEpoch !== null && compareReviewEpochs(target.epoch, currentEpoch) <= 0) {
    return {
      accepted: false,
      reason: `复审轮次早于或等于当前轮次（当前 ${currentEpoch}，请求 ${target.epoch}），拒绝回退`,
    };
  }

  const expiredBeforeWrite = checkDeadline();
  if (expiredBeforeWrite) return expiredBeforeWrite;

  await api.postStatus(sha, {
    state: 'pending',
    context: GATE_CONTEXT,
    description: formatPendingDescription(target.epoch),
    target_url: targetUrl,
  });

  const latestBefore = await api.getLatestCommitStatus(sha, GATE_CONTEXT);
  if (!isExpectedPendingStatus(latestBefore, target.epoch)) {
    throw new Error(`全量复审 pending 未成为 ${sha.slice(0, 7)} 当前最新状态，保持本次申请未受理`);
  }

  const expiredBeforeMarker = checkDeadline();
  if (expiredBeforeMarker) {
    const closeResult = await closePendingWithRetry({
      api,
      prNumber,
      sha,
      description: `全量复审受理超时 #${target.epoch}，已取消本次占位`,
      targetUrl,
      expectedReviewEpoch: currentEpoch,
      maxAttempts: statusCloseRetries,
      retryDelayMs: statusCloseRetryDelayMs,
      sleep,
    });
    return {
      accepted: false,
      review_epoch: currentEpoch,
      status_closed: closeResult.closed,
      cleanup_posted: closeResult.posted,
      ...(closeResult.error ? { cleanup_error: closeResult.error } : {}),
      reason: `${expiredBeforeMarker.reason}；${formatCloseOutcomeNote(closeResult, currentEpoch)}`,
    };
  }

  const nextMarker = {
    ...classification.marker,
    review_min_run_id: target.run_id,
    review_min_run_attempt: target.run_attempt,
  };
  const rest = stripManagedMarker(pr.body);
  const nextBody = rest
    ? `${renderManagedMarker(nextMarker)}\n\n${rest}\n`
    : `${renderManagedMarker(nextMarker)}\n`;

  try {
    await api.updatePull(prNumber, { body: nextBody });
  } catch (error) {
    await closePendingWithRetry({
      api,
      prNumber,
      sha,
      description: `全量复审受理失败 #${target.epoch}：更新纳管标记失败`,
      targetUrl,
      expectedReviewEpoch: currentEpoch,
      maxAttempts: statusCloseRetries,
      retryDelayMs: statusCloseRetryDelayMs,
      sleep,
    });
    throw error;
  }

  const closeLateConfirm = async (reasonPrefix) => {
    const closeResult = await closePendingWithRetry({
      api,
      prNumber,
      sha,
      description: `全量复审轮次确认超时 #${target.epoch}，请重试`,
      targetUrl,
      expectedReviewEpoch: target.epoch,
      maxAttempts: statusCloseRetries,
      retryDelayMs: statusCloseRetryDelayMs,
      sleep,
    });
    return {
      accepted: false,
      review_epoch: target.epoch,
      status_closed: closeResult.closed,
      cleanup_posted: closeResult.posted,
      ...(closeResult.error ? { cleanup_error: closeResult.error } : {}),
      reason: `${reasonPrefix}；${formatCloseOutcomeNote(closeResult, target.epoch)}`,
    };
  };

  if (parsedConfirmDeadline !== null && now() >= parsedConfirmDeadline) {
    return closeLateConfirm(`全量复审轮次确认已超过截止时间（${new Date(parsedConfirmDeadline).toISOString()}）`);
  }

  const latestAfter = await api.getLatestCommitStatus(sha, GATE_CONTEXT);
  if (!isExpectedPendingStatus(latestAfter, target.epoch)) {
    await closePendingWithRetry({
      api,
      prNumber,
      sha,
      description: `全量复审 pending 已被覆盖 #${target.epoch}，旧批准已作废`,
      targetUrl,
      expectedReviewEpoch: target.epoch,
      maxAttempts: statusCloseRetries,
      retryDelayMs: statusCloseRetryDelayMs,
      sleep,
    });
    throw new Error(`全量复审 pending 在更新轮次后已被覆盖（${sha.slice(0, 7)} / ${target.epoch}）`);
  }

  // 发布确认信号前再次核验 PR 状态、head SHA 与纳管轮次，避免 PATCH 返回期间发生提交变更或高轮次接管。
  const confirmPr = await api.getPull(prNumber);
  if (confirmPr.state !== 'open') {
    const closeResult = await closePendingWithRetry({
      api,
      prNumber,
      sha,
      description: `全量复审中止 #${target.epoch}：PR 已非打开状态`,
      targetUrl,
      expectedReviewEpoch: target.epoch,
      maxAttempts: statusCloseRetries,
      retryDelayMs: statusCloseRetryDelayMs,
      sleep,
    });
    return {
      accepted: false,
      review_epoch: target.epoch,
      status_closed: closeResult.closed,
      cleanup_posted: closeResult.posted,
      ...(closeResult.error ? { cleanup_error: closeResult.error } : {}),
      reason: `PR 已非打开状态，终止确认；${formatCloseOutcomeNote(closeResult, target.epoch)}`,
    };
  }
  if (confirmPr.head?.sha !== sha) {
    return {
      accepted: false,
      review_epoch: target.epoch,
      status_closed: false,
      cleanup_posted: false,
      reason: `PR 当前 head 已变化为 ${confirmPr.head?.sha || '未知'}，跳过旧 SHA 确认`,
    };
  }
  const confirmClass = classifyManagement(confirmPr);
  if (confirmClass.error || confirmClass.review_epoch !== target.epoch) {
    return {
      accepted: false,
      review_epoch: target.epoch,
      status_closed: false,
      cleanup_posted: false,
      reason: confirmClass.error
        ? `纳管标记校验失败：${confirmClass.error}`
        : `PR 纳管轮次已变化为 ${confirmClass.review_epoch ?? '无'}，跳过过时确认`,
    };
  }

  if (parsedConfirmDeadline !== null && now() >= parsedConfirmDeadline) {
    return closeLateConfirm(`全量复审轮次确认已超过截止时间（${new Date(parsedConfirmDeadline).toISOString()}）`);
  }

  let createdStatus;
  try {
    createdStatus = await api.postStatus(sha, {
      state: 'pending',
      context: GATE_CONTEXT,
      description: formatAcceptedDescription(target.epoch),
      target_url: targetUrl,
    });
  } catch (error) {
    await closePendingWithRetry({
      api,
      prNumber,
      sha,
      description: `全量复审受理失败 #${target.epoch}：写入确认信号失败`,
      targetUrl,
      expectedReviewEpoch: target.epoch,
      maxAttempts: statusCloseRetries,
      retryDelayMs: statusCloseRetryDelayMs,
      sleep,
    });
    throw error;
  }

  // 优先使用 POST 201 返回的状态记录（真实 API 携带 context/description/created_at）；
  // 只有返回信息不足时才回读，避免回读临时 503 撤销已被发起方采纳的确认。
  let acceptedStatus = createdStatus && isExpectedAcceptedStatus(createdStatus, target.epoch) ? createdStatus : null;
  if (!acceptedStatus) {
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        acceptedStatus = await api.getLatestCommitStatus(sha, GATE_CONTEXT);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 3) await sleep(200);
      }
    }
    if (!acceptedStatus) {
      return {
        accepted: false,
        review_epoch: target.epoch,
        status_closed: false,
        cleanup_posted: false,
        reason: `确认写入已返回，但回读状态失败（${lastError?.message || '未知'}）；未改写确认状态，请检查实际状态或触发新的复审尝试`,
      };
    }
  }
  if (!isExpectedAcceptedStatus(acceptedStatus, target.epoch)) {
    return closeLateConfirm(`确认状态未保持为受理 #${target.epoch}`);
  }
  if (!isStatusVisibleBefore(acceptedStatus, parsedConfirmDeadline, now())) {
    return closeLateConfirm(`确认状态在截止后生效（${acceptedStatus?.created_at || '无可见时间'}）`);
  }
  return { accepted: true, review_epoch: target.epoch };
}

function extractPreservedMarkerFields(pr, classification) {
  let marker = classification.marker;
  if (!marker) {
    try {
      marker = JSON.parse(String(pr.body || '').match(MARKER_RE)?.[1] ?? 'null');
    } catch {
      return {};
    }
  }
  const revisionBase = marker?.revision_base_sha;
  if (revisionBase !== undefined && (typeof revisionBase !== 'string' || !COMMIT_SHA_RE.test(revisionBase)
      || ![0, pr.number].includes(marker.pr_number))) {
    throw new Error('现有修订计数起点无效或不属于本 PR，已停止同步纳管标记');
  }
  const id = marker?.review_min_run_id;
  const attempt = marker?.review_min_run_attempt;
  const hasReviewId = Number.isInteger(id) && id > 0;
  return {
    revision_base_sha: revisionBase,
    review_min_run_id: hasReviewId ? id : undefined,
    review_min_run_attempt: hasReviewId && Number.isInteger(attempt) && attempt > 0 ? attempt : undefined,
  };
}

/**
 * 在按 PR 串行的门禁入口同步发布侧纳管元数据（例如修复 pr_number 或更新 plan_path），
 * 从最新 PR 正文保留修订计数起点和复审轮次。
 */
export async function syncManagedMarker({ api, prNumber, sha, issueNumber, phase, builder, branch, planPath = null }) {
  if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error('syncManagedMarker 缺少有效 prNumber');
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) throw new Error('syncManagedMarker 缺少有效 issueNumber');
  if (!PHASES.includes(phase)) throw new Error(`phase 无效：${phase}`);
  if (!AGENTS.includes(builder)) throw new Error(`builder 无效：${builder}`);
  if (typeof branch !== 'string' || !branch.trim()) throw new Error('syncManagedMarker 缺少有效 branch');

  const pr = await api.getPull(prNumber);
  if (pr.state !== 'open') {
    return { updated: false, skipped: true, reason: 'PR 非打开状态，跳过纳管标记更新' };
  }
  if (sha && pr.head?.sha !== sha) {
    return {
      updated: false,
      skipped: true,
      reason: `PR 当前 head 已变化为 ${pr.head?.sha || '未知'}，跳过旧 SHA 纳管标记更新`,
    };
  }
  if (pr.head?.ref !== branch) {
    throw new Error(`PR 分支（${pr.head?.ref || '未知'}）与目标分支（${branch}）不一致`);
  }

  const classification = classifyManagement(pr);
  const branchInfo = parsePipelineBranch(branch);
  const ownsBranch = Boolean(branchInfo && branchInfo.phase === phase && branchInfo.issue_number === issueNumber);
  if (!classification.managed || (classification.error && !ownsBranch)) {
    throw new Error(`分支 ${branch} 已被非纳管 PR #${pr.number} 占用（${classification.error || '非流水线分支'}）`);
  }
  if (classification.builder && classification.builder !== builder) {
    throw new Error(`PR #${pr.number} 已绑定 Builder ${classification.builder}，本次为 ${builder}`);
  }

  const normalizedPlanPath = planPath || null;
  if (branchInfo?.mode === 'lite' && (!ownsBranch || normalizedPlanPath !== null)) {
    throw new Error('轻量通道纳管标记必须匹配代码阶段、分支议题，且 plan_path 为 null');
  }
  if (!classification.error && classification.marker) {
    const m = classification.marker;
    if (m.pr_number === pr.number
        && m.issue_number === issueNumber
        && m.phase === phase
        && m.builder === builder
        && m.branch === branch
        && (m.plan_path || null) === normalizedPlanPath) {
      return { updated: false, skipped: true, marker: m, reason: '纳管标记元数据无变化' };
    }
  }

  const nextMarker = {
    schema: MANAGED_SCHEMA,
    pr_number: pr.number,
    issue_number: issueNumber,
    phase,
    builder,
    branch,
    plan_path: normalizedPlanPath,
    ...extractPreservedMarkerFields(pr, classification),
  };
  const rest = stripManagedMarker(pr.body);
  const nextBody = rest
    ? `${renderManagedMarker(nextMarker)}\n\n${rest}\n`
    : `${renderManagedMarker(nextMarker)}\n`;
  await api.updatePull(pr.number, { body: nextBody });
  return { updated: true, skipped: false, marker: nextMarker };
}

export function writeGitHubOutput(values, file = process.env.GITHUB_OUTPUT) {
  if (!file) return;
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null) continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    const delimiter = `ghadelim_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    writeFileSync(file, `${key}<<${delimiter}\n${text}\n${delimiter}\n`, { flag: 'a' });
  }
}

export function runGit(args, { cwd = process.cwd(), allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  } catch (error) {
    if (allowFailure) return null;
    const stderr = error.stderr ? String(error.stderr).trim() : '';
    throw new Error(`git ${args.join(' ')} 失败${stderr ? `：${stderr}` : ''}`);
  }
}

export function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function fileExists(file) {
  return existsSync(file);
}

export function businessDate(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function slugifyTitle(title) {
  const ascii = String(title || '')
    .normalize('NFKD')
    .replace(/[^\x00-\x7f]/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return ascii || 'plan';
}

async function inspectPull(api, prNumber) {
  const pr = await api.getPull(prNumber);
  const classification = classifyManagement(pr);
  return {
    pr_number: pr.number,
    state: pr.state,
    head_sha: pr.head?.sha || null,
    base_sha: pr.base?.sha || null,
    base_ref: pr.base?.ref || null,
    branch: pr.head?.ref || null,
    managed: classification.managed,
    phase: classification.phase,
    builder: classification.builder,
    issue_number: classification.issue_number,
    plan_path: classification.plan_path,
    error: classification.error,
  };
}

function defaultApi() {
  return new GitHubApi({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
}

async function main() {
  const args = parseArgs();
  const command = args._[0];
  if (!command || command === 'help') {
    console.log('用法：tri-agent-lib.mjs <inspect|validate-review|post-status|begin-full-review|sync-managed-marker> [参数]');
    return;
  }
  if (command === 'inspect') {
    const prNumber = Number(args.pr);
    if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error('缺少 --pr');
    const result = await inspectPull(defaultApi(), prNumber);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'validate-review') {
    const rawFile = args.raw;
    const outFile = args.out;
    if (!rawFile || !outFile) throw new Error('缺少 --raw / --out');
    if (!existsSync(rawFile)) throw new Error(`原始输出不存在：${rawFile}`);
    const raw = readFileSync(rawFile, 'utf8');
    const parsed = extractJsonObject(raw);
    if (!parsed) throw new Error('未能从 Reviewer 输出中提取 JSON 回执');
    const expected = {
      pr_number: Number(args.pr),
      issue_number: Number(args.issue),
      phase: args.phase,
      checked_out_sha: args.sha,
      builder: args.builder,
      reviewer: args.reviewer,
    };
    const validated = validateReceipt(parsed, expected, { requireRunId: false });
    if (!validated.ok) throw new Error(`回执校验失败：${validated.errors.join('；')}`);
    const runAttempt = Number(args['run-attempt'] || process.env.GITHUB_RUN_ATTEMPT || 1);
    const receipt = {
      ...validated.receipt,
      run_id: Number(args['run-id'] || process.env.GITHUB_RUN_ID),
      run_attempt: runAttempt,
    };
    const again = validateReceipt(receipt, expected);
    if (!again.ok) throw new Error(`回执校验失败：${again.errors.join('；')}`);
    writeFileSync(outFile, `${JSON.stringify(again.receipt, null, 2)}\n`);
    console.log(`回执有效：${again.receipt.reviewer} ${again.receipt.verdict}（blocking ${again.receipt.blocking.length}）`);
    return;
  }
  if (command === 'post-status') {
    const prNumber = Number(args.pr);
    const sha = args.sha;
    const state = args.state;
    const context = args.context;
    if (!Number.isInteger(prNumber) || !sha || !state || !context) throw new Error('缺少 --pr / --sha / --state / --context');
    if (!['success', 'failure', 'pending', 'error'].includes(state)) throw new Error(`状态无效：${state}`);
    const repo = process.env.GITHUB_REPOSITORY;
    const runId = process.env.GITHUB_RUN_ID;
    const targetUrl = args['target-url'] || (repo && runId ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}/actions/runs/${runId}` : undefined);
    const expectedReviewEpoch = args['review-epoch'] === undefined
      ? undefined
      : normalizeReviewEpoch(args['review-epoch']);
    const result = await postStatusIfCurrent({
      api: defaultApi(),
      prNumber,
      sha,
      state,
      context,
      description: args.description || '',
      targetUrl,
      expectedReviewEpoch,
    });
    console.log(JSON.stringify(result));
    return;
  }
  if (command === 'begin-full-review') {
    const prNumber = Number(args.pr);
    const sha = args.sha;
    const reviewEpoch = args['review-epoch'];
    if (!Number.isInteger(prNumber) || prNumber <= 0 || !sha || !reviewEpoch) {
      throw new Error('缺少 --pr / --sha / --review-epoch');
    }
    const repo = process.env.GITHUB_REPOSITORY;
    const runId = process.env.GITHUB_RUN_ID;
    const targetUrl = args['target-url'] || (repo && runId ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}/actions/runs/${runId}` : undefined);
    const result = await beginFullReview({
      api: defaultApi(),
      prNumber,
      sha,
      reviewEpoch,
      targetUrl,
      deadlineMs: args['deadline-ms'],
      confirmDeadlineMs: args['confirm-deadline-ms'],
    });
    console.log(JSON.stringify(result));
    if (!result.accepted) throw new Error(result.reason || '全量复审未获受理');
    return;
  }
  if (command === 'sync-managed-marker') {
    const prNumber = Number(args.pr);
    const sha = args.sha;
    const rawMeta = args['marker-json'];
    if (!Number.isInteger(prNumber) || prNumber <= 0 || !rawMeta) {
      throw new Error('缺少 --pr / --marker-json');
    }
    const meta = JSON.parse(rawMeta);
    const result = await syncManagedMarker({
      api: defaultApi(),
      prNumber,
      sha: sha || null,
      issueNumber: Number(meta.issue_number),
      phase: meta.phase,
      builder: meta.builder,
      branch: meta.branch,
      planPath: meta.plan_path || null,
    });
    console.log(JSON.stringify(result));
    return;
  }
  throw new Error(`未知子命令：${command}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`❌ ${error.message}`);
    process.exitCode = 1;
  });
}
