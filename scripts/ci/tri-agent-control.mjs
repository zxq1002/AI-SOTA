#!/usr/bin/env node
/**
 * 三工具自动化研发流水线的可信控制逻辑（纯 Node.js 零 npm 依赖）。
 *
 * 只运行在 GitHub-hosted Runner 上，从 main 加载，不执行待审代码：
 *   prepare          解析 Issue/PR、默认分工、法定 Reviewer 与已有回执
 *   render-prompt    用上下文渲染提示词（禁止残留 {{占位符}}）
 *   publish          校验补丁 → 建/复用分支 → 提交推送 → 开/更新 PR → 显式接力 CI 与门禁
 *   archive          校验两家回执 → 生成归档回执/汇总结论/修订请求
 *   dispatch-review  自动修订后显式触发 review_pr 重审
 *
 * 持久纳管标记只写 PR 正文；权威审核回执只由 archive 子命令在可信 Job 中生成。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AGENTS,
  ARCHIVE_STATE_SCHEMA,
  CI_CONTEXT,
  DEFAULT_PATCH_CONFIRM_GRACE_MS,
  ENV_COMMENT_ONLY_PATH,
  GATE_CONTEXT,
  GitHubApi,
  PHASES,
  RETRYABLE_REVIEWER_ERRORS,
  REVIEWER_ERROR_CATEGORIES,
  appendEventBestEffort,
  appendEventsStepSummaryBestEffort,
  artifactName,
  businessDate,
  classifyManagement,
  classifyReviewerFailure,
  compareReviewEpochs,
  computeReviewPauseState,
  decodeStrictUtf8Bytes,
  extractJsonObject,
  findLatestArchiveState,
  findValidDesignConvergeComment,
  formatReviewEpoch,
  hasDesignConvergeCandidate,
  isActionsBot,
  isEnvCommentOnlyText,
  isExpectedAcceptedStatus,
  isStatusVisibleBefore,
  isExpectedPendingStatus,
  legalReviewers,
  normalizeAgent,
  normalizeReviewEpoch,
  parseArgs,
  parsePipelineBranch,
  parseUpstreamDispatchMarkers,
  readJson,
  renderArchiveStateMarker,
  renderManagedMarker,
  renderUpstreamDispatchMarker,
  resolveReviewAutoResumeConfig,
  runGit,
  slugifyTitle,
  stripManagedMarker,
  truncate,
  validateReceipt,
  withTransientRetry,
  writeGitHubOutput,
} from './tri-agent-lib.mjs';
import {
  formatCiStatusSummary,
  isBotCommit,
  sanitizeUntrustedText,
  validateCiFixAntiCheat,
} from './tri-agent-ci-gate.mjs';

function resolveTriggerMeta(action, { isBot = false, lite = false, fullReview = false, ciRecheck = false, resumeHeadSha = '', upstreamSource = '' } = {}) {
  if (isBot) {
    if (action === 'draft_design' || (action === 'implement_code' && lite)) {
      return { actor_type: 'bot', trigger_type: 'auto_issue', intervention_kind: null };
    }
    if (action === 'implement_code') {
      return { actor_type: 'bot', trigger_type: 'auto_design_handoff', intervention_kind: null };
    }
    if (action === 'review_pr' && upstreamSource === 'review-resume') {
      return { actor_type: 'bot', trigger_type: 'auto_review_resume', intervention_kind: null };
    }
    if (action === 'review_pr' && ciRecheck) {
      return { actor_type: 'bot', trigger_type: 'auto_ci_fix', intervention_kind: null };
    }
    return { actor_type: 'bot', trigger_type: 'auto_revision', intervention_kind: null };
  }
  if (action === DESIGN_SUPPLEMENT) {
    return { actor_type: 'human', trigger_type: 'manual_supplement_design', intervention_kind: 'supplement_design' };
  }
  if (resumeHeadSha) {
    return { actor_type: 'human', trigger_type: 'manual_resume_head_sha', intervention_kind: 'resume_head_sha' };
  }
  if (action === 'review_pr' && fullReview) {
    return { actor_type: 'human', trigger_type: 'manual_full_review', intervention_kind: 'manual_full_review' };
  }
  if (action === 'review_pr') {
    return { actor_type: 'human', trigger_type: 'manual_review_pr', intervention_kind: 'manual_review_pr' };
  }
  return { actor_type: 'human', trigger_type: 'manual_dispatch', intervention_kind: null };
}

// 四份提示词共用。规则变更时对照 scripts/check-pre-merge.mjs 与 docs/security.md。
const PROJECT_RULES = [
  '- 合并前同步 x.y.z 版本。重大架构变动（底层协议重构或破坏性升级）升 major，向下兼容的功能新增升 minor，缺陷修复或文档/界面等微小改动升 patch。同步 `package.json`、`package-lock.json`、`README.md` 和 `CHANGELOG.md`。',
  '- 仅为有内容变更的 `docs/*.md` 更新项目版本基线和日期。改动 `discuss/worker.py` 时提升其 `VERSION` 并同步 `CHANGELOG.md`。',
  '- 核心代码改动同步相关文档，清除未完成的占位符。改动 `discuss/` 时核对锁定提交与契约样本。',
  '- CSP 默认禁止内联脚本、第三方脚本和外链图片。仅在 `CF_WEB_ANALYTICS=true` 时放行 Cloudflare Web Analytics 统计脚本。Markdown 按标签和属性白名单过滤，front matter 仅作 YAML/JSON 数据解析，禁止执行代码。',
  '- 后台写操作校验与会话绑定的 CSRF 令牌及 Origin。议题与报告订阅邮件链接只使用有效的 `PUBLIC_URL`。敏感凭据禁止入库。',
].join('\n');

const DESIGN_SUPPLEMENT = 'supplement_design';
const MAX_PATCH_BYTES = 5 * 1024 * 1024;
const MAX_PATCH_FILES = 300;
export const MAX_PR_COMMENT_CHARS = 60000;
export const SUGGESTIONS_COMMENT_BUDGET = 8000;
export const DESIGN_HANDOFF_BUDGET = 8000;
const WORKSPACE = () => process.env.GITHUB_WORKSPACE || process.cwd();

export class DesignHandoffError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DesignHandoffError';
    this.code = 'DESIGN_HANDOFF_BLOCKED';
  }
}

const FORBIDDEN_CODE_PATHS = [
  '.github/',
  'scripts/ci/',
  'deploy/deploy.env',
  'deploy/site.local.json',
  'site.local.json',
  '.sensitive-words',
  '.git/',
  '.githooks/',
  '.tri-agent/',
  '.tri-agent-artifacts/',
  'node_modules/',
  'public/vendor/',
  'dist/',
  'data/',
  'backups/',
  'reports/',
];

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

function readText(file, fallback = '') {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
}

function loadConfig() {
  const file = join(WORKSPACE(), '.github/tri-agent.json');
  if (!existsSync(file)) throw new Error('缺少 .github/tri-agent.json');
  const config = readJson(file);
  if (!Array.isArray(config.agents) || config.agents.length !== AGENTS.length) {
    throw new Error('tri-agent.json 的 agents 必须恰好包含三家工具');
  }
  for (const agent of AGENTS) {
    if (!config.agents.includes(agent)) throw new Error(`tri-agent.json 缺少 agent：${agent}`);
  }
  for (const key of ['design_builder', 'code_builder']) {
    if (!AGENTS.includes(config.defaults?.[key])) throw new Error(`tri-agent.json defaults.${key} 无效`);
  }
  const revisions = config.max_auto_revisions;
  if (!Number.isInteger(revisions) || revisions < 0 || revisions > 2) {
    throw new Error('tri-agent.json max_auto_revisions 只允许 0、1 或 2');
  }
  return config;
}

function recordedRevisionKind(message) {
  const text = String(message || '').trimEnd();
  if (/\n\n(?:[^\n]+\n)*Tri-Agent-Design-Supplement:[ \t]+1$/.test(text)) return 'supplement';
  if (/\n\n(?:[^\n]+\n)*Tri-Agent-Revision:[ \t]+[12]$/.test(text)) return 'auto';
  return '';
}

function countRevisionKinds(messages) {
  const kinds = { auto: 0, supplement: 0, total: 0 };
  for (const message of messages) {
    const kind = recordedRevisionKind(message);
    if (!kind) continue;
    kinds[kind] += 1;
    kinds.total += 1;
  }
  return kinds;
}

function countRevisions(messages) {
  return countRevisionKinds(messages).total;
}

function hasLocalCommit(sha, cwd) {
  if (!sha) return false;
  return runGit(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { cwd, allowFailure: true }) === sha;
}

function firstParentSha(commitRow) {
  return Array.isArray(commitRow?.parents) && commitRow.parents[0]?.sha ? String(commitRow.parents[0].sha) : '';
}

function ensureCommitsLocal(pr, shas, cwd) {
  const missing = [...new Set(shas.filter(Boolean))].filter((sha) => !hasLocalCommit(sha, cwd));
  if (!missing.length) return;
  const hasOrigin = runGit(['remote', 'get-url', 'origin'], { cwd, allowFailure: true });
  if (!hasOrigin) return;
  for (const sha of missing) {
    runGit(['fetch', '--no-tags', 'origin', sha], { cwd, allowFailure: true });
  }
  if (pr?.head?.sha && !hasLocalCommit(pr.head.sha, cwd) && pr?.number) {
    runGit(['fetch', '--no-tags', 'origin', `refs/pull/${pr.number}/head`], { cwd, allowFailure: true });
  }
}

async function fetchPullCommitsOnce(api, pr, cache) {
  if (cache?.loaded) return cache.rows;
  if (typeof api?.listPullCommits !== 'function') {
    if (cache) { cache.loaded = true; cache.rows = null; }
    return null;
  }
  const rows = await api.listPullCommits(pr.number);
  const normalized = Array.isArray(rows) ? rows : null;
  if (cache) { cache.loaded = true; cache.rows = normalized; }
  return normalized;
}

async function countPullRevisions(api, pr, marker, commitCache, count = countRevisions) {
  const base = marker.revision_base_sha;
  if (base) {
    const head = pr.head.sha;
    const cwd = WORKSPACE();
    if (base === head) return count([]);
    ensureCommitsLocal(pr, [head, base], cwd);
    if (hasLocalCommit(head, cwd)) {
      if (!hasLocalCommit(base, cwd)) {
        throw new Error(`PR #${pr.number} 的当前提交无法追溯到初始 SHA ${base}，请检查分支历史后重试`);
      }
      const ancestor = runGit(['merge-base', base, head], { cwd, allowFailure: true });
      if (ancestor !== base) {
        throw new Error(`PR #${pr.number} 的当前提交无法追溯到初始 SHA ${base}，请检查分支历史后重试`);
      }
      const commits = runGit(['log', '--first-parent', '--ancestry-path', '--format=%B%x00', `${base}..${head}`], { cwd });
      return count(commits.split('\0'));
    }
    const rows = await fetchPullCommitsOnce(api, pr, commitCache);
    if (rows) {
      const bySha = new Map(rows.filter((row) => row?.sha).map((row) => [row.sha, row]));
      if (bySha.has(head)) {
        const messages = [];
        const visited = new Set();
        let cur = head;
        while (cur && cur !== base && bySha.has(cur) && !visited.has(cur)) {
          visited.add(cur);
          const row = bySha.get(cur);
          messages.push(row.commit?.message || '');
          cur = firstParentSha(row);
        }
        if (cur === base) return count(messages);
      }
    }
    throw new Error(`PR #${pr.number} 的当前提交无法追溯到初始 SHA ${base}，请检查分支历史后重试`);
  }
  // 已有 PR 没有创建时的 SHA，沿用原提交记录，避免升级时重置额度。
  const commits = (await fetchPullCommitsOnce(api, pr, commitCache)) || [];
  const messages = new Map(commits.map(({ sha, commit }) => [sha, commit?.message || '']));
  return count([...messages.values()]);
}

async function countPullRevisionKinds(api, pr, marker, commitCache) {
  return countPullRevisions(api, pr, marker, commitCache, countRevisionKinds);
}

export const PREVIOUS_COMMIT_LOOKUP_LIMIT = 50;

async function collectPreviousCommits(api, pr, marker, commitCache) {
  const headSha = pr.head.sha;
  const baseSha = pr.base?.sha;
  const revisionBaseSha = marker?.revision_base_sha;
  if (!headSha || headSha === baseSha || headSha === revisionBaseSha) return [];
  const cwd = WORKSPACE();
  const limit = PREVIOUS_COMMIT_LOOKUP_LIMIT;
  ensureCommitsLocal(pr, [headSha], cwd);
  if (hasLocalCommit(headSha, cwd)) {
    const localRaw = runGit(['rev-list', '--first-parent', '-n', String(limit * 2), `${headSha}^`], { cwd, allowFailure: true });
    if (localRaw) {
      const out = [];
      for (const sha of localRaw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
        if (sha === baseSha) break;
        out.push(sha);
        if (sha === revisionBaseSha || out.length >= limit) break;
      }
      if (out.length) return out;
    }
  }
  let rows = null;
  try {
    rows = await fetchPullCommitsOnce(api, pr, commitCache);
  } catch {
    return [];
  }
  if (!rows) return [];
  const bySha = new Map(rows.filter((row) => row?.sha).map((row) => [row.sha, row]));
  // 提交列表缺少固定 head 时跳过历史线索恢复；存在时严格沿第一父链收集，排除合并旁支。
  if (!bySha.has(headSha)) return [];
  const out = [];
  const visited = new Set([headSha]);
  let cur = firstParentSha(bySha.get(headSha));
  while (cur && bySha.has(cur) && !visited.has(cur) && cur !== baseSha && out.length < limit) {
    visited.add(cur);
    out.push(cur);
    if (cur === revisionBaseSha) break;
    cur = firstParentSha(bySha.get(cur));
  }
  return out;
}

async function readPreviousBlocking(api, pr, classification, reviewers, commitCache) {
  const candidates = await collectPreviousCommits(api, pr, classification.marker, commitCache);
  const pending = new Set(reviewers);
  let latestSha = null;
  const sources = {};
  const verdicts = {};
  const blocking = [];
  for (const sha of candidates) {
    if (pending.size === 0) break;
    for (const reviewer of [...pending]) {
      try {
        const found = await api.findReceipt({
          prNumber: pr.number,
          sha,
          phase: classification.phase,
          builder: classification.builder,
          reviewer,
          issueNumber: classification.issue_number,
          minRunId: classification.review_min_run_id,
          minRunAttempt: classification.review_min_run_attempt,
        });
        if (found.ok) {
          pending.delete(reviewer);
          if (!latestSha) latestSha = sha;
          sources[reviewer] = sha;
          verdicts[reviewer] = found.receipt.verdict;
          for (const item of found.receipt.blocking) {
            blocking.push({ reviewer, ...item, ...(sha !== latestSha ? { sha } : {}) });
          }
        }
      } catch {
        // 历史回执只提供复审线索；当前 SHA 的双审仍照常执行。
        console.warn(`未能读取 PR #${pr.number} 上轮 ${reviewer} 的审核意见`);
      }
    }
  }
  if (!latestSha) return null;
  return { sha: latestSha, sources, blocking, verdicts };
}

function projectVersion() {
  return JSON.parse(readText(join(WORKSPACE(), 'package.json'), '{"version":"0.0.0"}')).version;
}

function latestChangelogDate() {
  const text = readText(join(WORKSPACE(), 'CHANGELOG.md'));
  const match = [...text.matchAll(/^\| (v\d+\.\d+\.\d+) \| (\d{4}-\d{2}-\d{2}) \|/gm)][0];
  return match ? match[2] : businessDate();
}

export function findPlanFile(issueNumber) {
  const dir = join(WORKSPACE(), 'docs/plans');
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.md') && name.startsWith(`issue-${issueNumber}-`))
    .sort();
  return files.length ? `docs/plans/${files[0]}` : null;
}

function findChangedPlanFile(files, issueNumber) {
  const matched = files.filter((file) => new RegExp(`^docs/plans/issue-${issueNumber}-[^/]+\\.md$`).test(file));
  return matched.length === 1 ? matched[0] : null;
}

function markerFor({ prNumber, issueNumber, phase, builder, branch, planPath, revisionBaseSha }) {
  return {
    schema: 1,
    pr_number: prNumber,
    issue_number: issueNumber,
    phase,
    builder,
    branch,
    plan_path: planPath || null,
    revision_base_sha: revisionBaseSha,
  };
}

function prBody({ marker, phase, builder, reviewers, issueNumber, planPath }) {
  const lines = [
    renderManagedMarker(marker),
    '',
    '## 三工具自动化研发',
    '',
    `- 阶段：${phase === 'design' ? '方案设计' : '代码开发'}`,
    `- Builder：\`${builder}\``,
    `- Reviewer：${reviewers.map((reviewer) => `\`${reviewer}\``).join('、')}`,
    `- 关联议题：Relates to #${issueNumber}`,
  ];
  if (parsePipelineBranch(marker.branch)?.mode === 'lite') {
    lines.push('- 通道：轻量（以 Issue 正文为验收基线）');
  }
  if (planPath) lines.push(`- 方案文档：\`${planPath}\``);
  lines.push(
    '',
    '> 本 PR 由 `.github/workflows/tri-agent-dev.yml` 创建或纳管；两家 Reviewer 针对当前 head_sha 的独立回执与 `tri-agent-gate` 状态以 PR 检查为准。',
  );
  return `${lines.join('\n')}\n`;
}

export function parseRawDiff(raw) {
  const tokens = String(raw || '').split('\0');
  const changes = [];
  for (let i = 0; i < tokens.length; i++) {
    const header = tokens[i];
    if (!header || !header.startsWith(':')) continue;
    const fields = header.slice(1).split(' ');
    if (fields.length < 5) continue;
    const [oldMode, newMode, , , status] = fields;
    const path = tokens[++i];
    if (!path) continue;
    changes.push({ oldMode, newMode, status: status[0], path });
  }
  return changes;
}

export function readIndexChanges(cwd = WORKSPACE(), base = null) {
  const args = ['-c', 'core.quotePath=false', 'diff', '--cached', '--raw', '--no-renames', '-z'];
  if (base) args.push(base);
  const raw = execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  return parseRawDiff(raw);
}

export function validateChanges(phase, issueNumber, changes) {
  const errors = [];
  if (!changes.length) errors.push('补丁没有产生任何文件变更');
  if (changes.length > MAX_PATCH_FILES) errors.push(`变更文件过多（${changes.length} > ${MAX_PATCH_FILES}）`);
  const paths = [];
  for (const change of changes) {
    const file = change.path;
    paths.push(file);
    if (!file || file.startsWith('/') || file.includes('..')) {
      errors.push(`文件路径非法：${file}`);
      continue;
    }
    if (change.oldMode === '120000' || change.newMode === '120000') errors.push(`补丁包含符号链接：${file}`);
    if (change.oldMode === '160000' || change.newMode === '160000') errors.push(`补丁包含子模块：${file}`);
    if (/(^|\/)\.env($|\.)/.test(file)) errors.push(`禁止提交环境变量文件：${file}`);
    if (phase === 'design') {
      const planPattern = issueNumber
        ? new RegExp(`^docs/plans/issue-${issueNumber}-[^/]+\\.md$`)
        : /^docs\/plans\/issue-\d+-[^/]+\.md$/;
      if (!planPattern.test(file)) {
        errors.push(`方案 PR 只允许修改本 Issue 的 docs/plans/issue-<N>-*.md：${file}`);
      }
      if (!['A', 'M'].includes(change.status)) errors.push(`方案 PR 不允许删除或重命名文件：${file}`);
      continue;
    }
    for (const forbidden of FORBIDDEN_CODE_PATHS) {
      // 允许发布带占位值的部署模板，实际配置及相似路径继续受保护。
      if (forbidden === 'deploy/deploy.env' && file === 'deploy/deploy.env.example') continue;
      // 目录规则同时拦截目录名本身（同名普通文件）及其子路径。
      const bare = forbidden.replace(/\/$/, '');
      if (file === forbidden || file === bare || file.startsWith(forbidden)) {
        errors.push(`禁止自动修改控制面或敏感路径：${file}`);
      }
    }
    if (/\.(db|db-wal|db-shm|sqlite3?)$/i.test(file)) errors.push(`禁止提交数据库文件：${file}`);
  }
  if (phase === 'design' && changes.length !== 1) {
    errors.push(`方案 PR 必须且只能包含 1 个文件变更，实际 ${changes.length} 个`);
  }
  return { errors, paths };
}

export function validateChangedPaths(phase, files, issueNumber = null) {
  return validateChanges(phase, issueNumber, files.map((path) => ({ path, oldMode: '100644', newMode: '100644', status: 'M' }))).errors;
}

function readRemoteHead(branch) {
  runGit(['fetch', '--no-tags', '--prune', 'origin'], { cwd: WORKSPACE() });
  return runGit(['rev-parse', '--verify', `origin/${branch}`], { cwd: WORKSPACE(), allowFailure: true });
}

const GLOB_META = /[*?[\]{}!]/;
const DOT_SEGMENT = /(^|\/)\.(\/|$)/;

/**
 * 校验 require_design_paths 的字面路径契约。
 * 派发侧（tri-agent-auto）与可信发布侧（checkLitePaths）共用，避免一侧放行、另一侧拒绝。
 * options.getPathType(path) 可返回 'dir'、'file' 或 null；null 表示主分支尚不存在。
 */
export function isValidRequireDesignPaths(rules, { getPathType } = {}) {
  if (!Array.isArray(rules) || rules.length === 0) return false;
  for (const rule of rules) {
    if (typeof rule !== 'string' || !rule || rule !== rule.trim()
        || rule.startsWith('/') || rule.includes('\\') || rule.includes('..')
        || rule.includes('//') || DOT_SEGMENT.test(rule) || GLOB_META.test(rule)) {
      return false;
    }
    const isDir = rule.endsWith('/');
    const bare = isDir ? rule.slice(0, -1) : rule;
    if (!bare) return false;
    const type = typeof getPathType === 'function' ? getPathType(bare) : null;
    if (type !== null && type !== undefined) {
      if (type !== 'dir' && type !== 'file') return false;
      if (isDir ? type !== 'dir' : type !== 'file') return false;
    } else if (!isDir && !/^[^.].*\.[^.]+$/.test(rule)) {
      // 尚不存在的精确路径必须是带扩展名的文件名，避免把裸目录名误当文件规则。
      return false;
    }
  }
  return true;
}

function readGitUtf8Blob(cwd, spec) {
  try {
    const buf = execFileSync('git', ['show', spec], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
    return decodeStrictUtf8Bytes(buf);
  } catch {
    return null;
  }
}

function isLiteEnvCommentOnlyExempt(cwd, mergeBase, rules, cumulativeChanges, stagedChanges) {
  if (rules.includes(ENV_COMMENT_ONLY_PATH)) return false;
  const records = [...cumulativeChanges, ...(stagedChanges || [])].filter((item) => item?.path === ENV_COMMENT_ONLY_PATH);
  if (!records.length || records.some((item) => item.status !== 'M' || item.oldMode !== '100644' || item.newMode !== '100644')) {
    return false;
  }
  const before = readGitUtf8Blob(cwd, `${mergeBase}:${ENV_COMMENT_ONLY_PATH}`);
  const after = readGitUtf8Blob(cwd, `:${ENV_COMMENT_ONLY_PATH}`);
  return isEnvCommentOnlyText(before, after);
}

export function checkLitePaths(cwd, baseBranch, stagedChanges) {
  const baseRef = `origin/${baseBranch}`;
  // 发布已获取远端 main，规则不能从候选分支或补丁读取。
  const { require_design_paths: rules } = JSON.parse(runGit(['show', `${baseRef}:.github/tri-agent.json`], { cwd }));
  const getPathType = (path) => {
    const type = String(runGit(['cat-file', '-t', `${baseRef}:${path}`], { cwd, allowFailure: true }) || '').trim();
    if (type === 'tree') return 'dir';
    if (type === 'blob') return 'file';
    return null;
  };
  if (!isValidRequireDesignPaths(rules, { getPathType })) {
    throw new Error('main 的 tri-agent.json 缺少有效或统一的 require_design_paths，已停止轻量通道发布');
  }
  const mergeBase = runGit(['merge-base', baseRef, 'HEAD'], { cwd });
  const cumulativeChanges = readIndexChanges(cwd, mergeBase);
  const paths = new Set([...cumulativeChanges, ...stagedChanges].map(({ path }) => path));
  const blocked = [...paths].filter((path) => {
    const hit = rules.some((rule) =>
      path === rule || (rule.endsWith('/') && (path === rule.slice(0, -1) || path.startsWith(rule))));
    if (!hit) return false;
    return !(path === ENV_COMMENT_ONLY_PATH
      && isLiteEnvCommentOnlyExempt(cwd, mergeBase, rules, cumulativeChanges, stagedChanges));
  });
  if (blocked.length) {
    throw new Error(`轻量通道命中高风险路径，已拒绝发布：${blocked.join('、')}。请先走标准 Design PR 流程；自动化禁止修改的控制面或敏感路径须由维护者处理。`);
  }
}

function checkPatchFile(patchFile) {
  if (!existsSync(patchFile)) throw new Error(`补丁不存在：${patchFile}`);
  const size = statSync(patchFile).size;
  if (size > MAX_PATCH_BYTES) throw new Error(`补丁过大（${size} 字节）`);
}

function normalizeHandoffItems(items, reviewer) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => ({
    reviewer,
    location: String(item?.location || ''),
    detail: String(item?.detail || ''),
  }));
}

export async function readDesignHandoff({
  api,
  issueNumber,
  planPath,
  config = undefined,
  handoffDir = null,
  retryOptions = {},
  includeDesignPr = false,
} = {}) {
  if (!issueNumber || !planPath) {
    return { status: 'none', mode: 'none', reason: '无标准方案文档', converge_blocking: [], suggestions: [] };
  }
  if (typeof api?.listPullsForCommit !== 'function' && typeof api?.listClosedPulls !== 'function') {
    return { status: 'skipped', mode: 'none', reason: 'API 客户端未提供 Design PR 查询能力', converge_blocking: [], suggestions: [] };
  }

  let effectiveConfig = config;
  if (effectiveConfig === undefined) {
    try { effectiveConfig = loadConfig(); } catch { effectiveConfig = null; }
  }

  const isMatchingMergedDesignPr = (pull) => {
    if (!pull || !pull.merged_at) return false;
    if (pull.base?.ref && pull.base.ref !== 'main') return false;
    const cls = classifyManagement(pull);
    return Boolean(cls.managed && !cls.error && cls.phase === 'design' && cls.issue_number === issueNumber);
  };

  const parseShaLines = (raw) => (raw
    ? raw.split(/\r?\n/).map((line) => line.trim()).filter((sha) => /^[0-9a-f]{40}$/.test(sha))
    : []);
  const addedLog = runGit(['log', '--follow', '--diff-filter=A', '--format=%H', '--', planPath], { cwd: WORKSPACE(), allowFailure: true });
  const recentLog = runGit(['log', '--follow', '-n', '50', '--format=%H', '--', planPath], { cwd: WORKSPACE(), allowFailure: true });
  // 优先核对引入方案文件的提交（含重命名追溯），再回查最近修订提交，避免后续编辑超过 10 次时漏掉来源 PR。
  const commitShas = [...new Set([...parseShaLines(addedLog), ...parseShaLines(recentLog)])];

  let designPr = null;
  if (commitShas.length && typeof api.listPullsForCommit === 'function') {
    for (const sha of commitShas) {
      let pulls;
      try {
        pulls = await withTransientRetry(() => api.listPullsForCommit(sha), retryOptions);
      } catch (error) {
        throw new DesignHandoffError(`无法查询提交 ${sha.slice(0, 7)} 关联的 Design PR，已保持阻塞：${error.message}`);
      }
      const hit = (Array.isArray(pulls) ? pulls : []).find(isMatchingMergedDesignPr);
      if (hit) {
        designPr = hit;
        break;
      }
    }
  }
  if (!designPr && typeof api.listClosedPulls === 'function') {
    let closedPulls;
    try {
      closedPulls = await withTransientRetry(() => api.listClosedPulls({ base: 'main', maxPages: 20 }), retryOptions);
    } catch (error) {
      throw new DesignHandoffError(`无法查询 Issue #${issueNumber} 的已合并 Design PR，已保持阻塞：${error.message}`);
    }
    const candidates = (Array.isArray(closedPulls) ? closedPulls : [])
      .filter(isMatchingMergedDesignPr)
      .sort((a, b) => Date.parse(b.merged_at || 0) - Date.parse(a.merged_at || 0));
    designPr = candidates[0] || null;
  }

  if (!designPr) {
    throw new DesignHandoffError(
      `未找到 Issue #${issueNumber}（${planPath}）对应的已合并纳管 Design PR，无法确认是否存在 converge 放行遗留项（交接状态未知），已保持阻塞`,
    );
  }

  if ((!designPr.body || !designPr.head?.sha
      || (includeDesignPr && (!designPr.merged_by || !designPr.merge_commit_sha)))
      && typeof api.getPull === 'function') {
    try {
      designPr = await withTransientRetry(() => api.getPull(designPr.number), retryOptions);
    } catch (error) {
      throw new DesignHandoffError(`读取 Design PR #${designPr.number} 详情失败，已保持阻塞：${error.message}`);
    }
  }
  const designCls = classifyManagement(designPr);
  if (!designCls.managed || designCls.error || !designCls.builder || !designPr.head?.sha) {
    throw new DesignHandoffError(`Design PR #${designPr.number} 纳管信息无效，已保持阻塞`);
  }
  const designSha = designPr.head.sha;
  const designReviewers = legalReviewers(designCls.builder);

  const cleanHandoffFile = () => {
    if (handoffDir) rmSync(join(handoffDir, 'converge-blocking.json'), { force: true });
  };

  // 先读取权威回执；双审直接通过且无阻塞时直接交接 suggestions，不受评论接口故障影响。
  const approved = [];
  const blockingItems = [];
  const blockingArtifactTimes = [];
  let blockingTimestampMissing = false;
  const suggestionItems = [];
  const failureReasons = [];

  for (const reviewer of designReviewers) {
    let found;
    try {
      found = await withTransientRetry(async () => {
        const res = await api.findReceipt({
          prNumber: designPr.number,
          sha: designSha,
          phase: 'design',
          builder: designCls.builder,
          reviewer,
          issueNumber,
          minRunId: designCls.review_min_run_id,
          minRunAttempt: designCls.review_min_run_attempt,
        });
        if (!res?.ok && res?.transient) {
          const err = new Error(res.reason || `${reviewer} 回执瞬态读取失败`);
          err.status = 503;
          throw err;
        }
        return res;
      }, retryOptions);
    } catch (error) {
      failureReasons.push(`${reviewer} 回执读取失败：${error.message}`);
      continue;
    }
    if (!found?.ok) {
      failureReasons.push(found?.reason || `${reviewer} 回执无效`);
      continue;
    }
    suggestionItems.push(...normalizeHandoffItems(found.receipt.suggestions, reviewer));
    if (found.receipt.verdict === 'APPROVE' && found.receipt.blocking.length === 0) {
      approved.push(reviewer);
    } else {
      blockingItems.push(...normalizeHandoffItems(found.receipt.blocking, reviewer));
      const ts = Date.parse(found.artifact?.created_at || '');
      if (Number.isFinite(ts)) blockingArtifactTimes.push(ts);
      else blockingTimestampMissing = true;
    }
  }

  if (!failureReasons.length && blockingItems.length === 0) {
    cleanHandoffFile();
    return {
      status: 'ok',
      mode: 'approved',
      design_pr: designPr.number,
      design_sha: designSha,
      converge_blocking: [],
      suggestions: suggestionItems,
      ...(includeDesignPr ? { design_pr_detail: designPr } : {}),
    };
  }

  // 仅当存在未关闭阻塞或回执读取失败时，才查询 PR 评论核对是否存在/有效 converge 放行记录。
  if (typeof api.listIssueComments !== 'function') {
    throw new DesignHandoffError(`API 客户端缺少 listIssueComments，无法确认 Design PR #${designPr.number} 放行状态`);
  }
  let comments;
  try {
    comments = await withTransientRetry(() => api.listIssueComments(designPr.number, { requireComplete: true }), retryOptions);
  } catch (error) {
    throw new DesignHandoffError(`读取 Design PR #${designPr.number} 评论失败，无法确认放行状态：${error.message}`);
  }

  const overrideCfg = effectiveConfig?.gate?.design_maintainer_override;
  const approvers = Array.isArray(overrideCfg?.allowed_approvers)
    ? overrideCfg.allowed_approvers.filter((name) => typeof name === 'string' && name.trim())
    : [];
  const requireApprove = overrideCfg?.require_at_least_one_approve !== false;
  const hasConvergeCandidateFlag = hasDesignConvergeCandidate({ comments, headSha: designSha, approvers });

  if (failureReasons.length) {
    if (hasConvergeCandidateFlag) {
      throw new DesignHandoffError(
        `Design PR #${designPr.number} 存在 converge 放行记录但无法取得完整权威回执（${failureReasons.join('；')}），已保持阻塞`,
      );
    }
    if (typeof api.getLatestCommitStatus !== 'function') {
      throw new DesignHandoffError(
        `Design PR #${designPr.number} 回执读取失败且无法核验门禁状态（${failureReasons.join('；')}），已保持阻塞`,
      );
    }
    let gateStatus;
    try {
      gateStatus = await withTransientRetry(() => api.getLatestCommitStatus(designSha, GATE_CONTEXT), retryOptions);
    } catch (error) {
      throw new DesignHandoffError(
        `Design PR #${designPr.number} 回执与门禁状态均读取失败（${failureReasons.join('；')}；${error.message}），已保持阻塞`,
      );
    }
    const gateDesc = String(gateStatus?.description || '');
    if (gateStatus?.state !== 'success' || gateDesc.includes('收敛放行')) {
      throw new DesignHandoffError(
        `Design PR #${designPr.number} 无法确认双审通过状态（${failureReasons.join('；')}），已保持阻塞`,
      );
    }
    cleanHandoffFile();
    console.warn(`⚠️ Design PR #${designPr.number}（${designSha.slice(0, 7)}）普通 suggestions 读取失败：${failureReasons.join('；')}`);
    return {
      status: 'degraded',
      mode: 'approved',
      design_pr: designPr.number,
      design_sha: designSha,
      reason: failureReasons.join('；'),
      converge_blocking: [],
      suggestions: [],
      ...(includeDesignPr ? { design_pr_detail: designPr } : {}),
    };
  }

  if (overrideCfg?.enabled !== true || !approvers.length) {
    throw new DesignHandoffError(`Design PR #${designPr.number} 存在未关闭阻塞且未启用 converge 放行，已保持阻塞`);
  }
  if (requireApprove && approved.length < 1) {
    throw new DesignHandoffError(`Design PR #${designPr.number} 未满足至少一方 APPROVE 的放行条件，已保持阻塞`);
  }
  if (blockingTimestampMissing || !blockingArtifactTimes.length) {
    throw new DesignHandoffError(`Design PR #${designPr.number} 阻塞回执缺少创建时间，无法确认 converge 放行有效性，已保持阻塞`);
  }
  const override = findValidDesignConvergeComment({
    comments,
    headSha: designSha,
    approvers,
    latestBlockingMs: Math.max(...blockingArtifactTimes),
  });
  if (!override) {
    throw new DesignHandoffError(
      `Design PR #${designPr.number}（${designSha.slice(0, 7)}）存在未关闭阻塞且无当前有效的 converge 放行记录（可能已被重新全量复审作废），已保持阻塞`,
    );
  }

  let fullListPath = '.tri-agent/design-handoff/converge-blocking.json';
  if (handoffDir) {
    ensureDir(handoffDir);
    const fullFile = join(handoffDir, 'converge-blocking.json');
    writeFileSync(fullFile, `${JSON.stringify({
      schema: 1,
      design_pr: designPr.number,
      design_sha: designSha,
      override,
      blocking: blockingItems,
    }, null, 2)}\n`);
    const relFull = relative(WORKSPACE(), fullFile);
    fullListPath = relFull && !relFull.startsWith('..') ? relFull.replace(/\\/g, '/') : fullFile;
  }

  return {
    status: 'ok',
    mode: 'converged',
    design_pr: designPr.number,
    design_sha: designSha,
    override,
    converge_blocking_count: blockingItems.length,
    ...(handoffDir ? {} : { converge_blocking: blockingItems }),
    suggestions: suggestionItems,
    full_list_path: fullListPath,
    ...(includeDesignPr ? { design_pr_detail: designPr } : {}),
  };
}

function resolveHandoffBlockingItems(handoff) {
  if (Array.isArray(handoff?.converge_blocking) && handoff.converge_blocking.length) {
    return handoff.converge_blocking;
  }
  const fullPath = handoff?.full_list_path;
  if (!fullPath) return [];
  const resolved = isAbsolute(fullPath) ? fullPath : join(WORKSPACE(), fullPath);
  if (!existsSync(resolved)) return [];
  try {
    const parsed = readJson(resolved);
    return Array.isArray(parsed?.blocking) ? parsed.blocking : [];
  } catch {
    return [];
  }
}

export function formatDesignHandoffNotes(handoff, { budget = DESIGN_HANDOFF_BUDGET } = {}) {
  if (!handoff || handoff.status === 'none' || handoff.status === 'skipped') return '（无）';
  if (handoff.status === 'degraded') {
    const shortSha = String(handoff.design_sha || '').slice(0, 7) || '未知';
    return `读取已合并 Design PR #${handoff.design_pr}（${shortSha}）的普通 suggestions 失败（${handoff.reason || '未知原因'}）；本次继续派发，请结合已合并方案与验收条件完整核验。`;
  }
  if (handoff.status !== 'ok') return '（无）';

  const blocking = resolveHandoffBlockingItems(handoff);
  const blockingTotal = Math.max(blocking.length, Number.isInteger(handoff.converge_blocking_count) ? handoff.converge_blocking_count : 0);
  const suggestions = Array.isArray(handoff.suggestions) ? handoff.suggestions : [];
  if (!blockingTotal && !suggestions.length) return '（无）';

  const shortSha = String(handoff.design_sha || '').slice(0, 7) || '未知';
  const blocks = [];
  let used = 0;

  if (blockingTotal > 0) {
    const fullPath = handoff.full_list_path || '.tri-agent/design-handoff/converge-blocking.json';
    const header = [
      `### Design 阶段 /tri-agent converge 放行未关闭阻塞项（来源 Design PR #${handoff.design_pr} @ ${shortSha}，共 ${blockingTotal} 条，Code 阶段须逐项核验闭环）`,
      `- 放行人：\`${handoff.override?.approver || '未知'}\` · 理由：${handoff.override?.reason || '无'}`,
      `- 完整权威清单：\`${fullPath}\``,
    ];
    blocks.push(...header);
    used += header.join('\n').length;

    let shown = 0;
    for (const item of blocking) {
      const line = `- [${item.reviewer}] \`${item.location || '未标注位置'}\`：${item.detail}`;
      if (used + 1 + line.length > budget) break;
      blocks.push(line);
      used += 1 + line.length;
      shown += 1;
    }
    const omitted = blockingTotal - shown;
    if (omitted > 0) {
      blocks.push(
        `…（提示词展示超限已省略 ${omitted} 条；截断只影响展示，请直接从随上下文下发的 \`${fullPath}\` 读取完整清单并逐项核验，无法取得完整清单时沿用阻塞处理）`,
      );
      used = budget + 1;
    }
  }

  if (suggestions.length && used < budget) {
    if (blocks.length) {
      blocks.push('');
      used += 1;
    }
    const sHeader = `### Design 阶段改进建议（suggestions，来源 Design PR #${handoff.design_pr} @ ${shortSha}，共 ${suggestions.length} 条）`;
    blocks.push(sHeader);
    used += sHeader.length;
    let shown = 0;
    for (const item of suggestions) {
      const line = `- [${item.reviewer}] \`${item.location || '未标注位置'}\`：${item.detail}`;
      if (used + 1 + line.length > budget) break;
      blocks.push(line);
      used += 1 + line.length;
      shown += 1;
    }
    const omitted = suggestions.length - shown;
    if (omitted > 0) {
      blocks.push(`…（另有 ${omitted} 条建议因长度预算已省略）`);
    }
  }

  return blocks.join('\n');
}

export function formatBlockingCommentSection(blockingItems, budget = MAX_PR_COMMENT_CHARS) {
  if (!Array.isArray(blockingItems) || !blockingItems.length) return [];
  const limit = Number.isFinite(budget) && budget >= 0 ? budget : MAX_PR_COMMENT_CHARS;
  const header = ['', '<details><summary>阻塞意见明细</summary>', ''];
  const footer = ['', '</details>'];
  const wrapperLen = header.join('\n').length + 1 + footer.join('\n').length;
  const maxOmissionNotice = `\n…（另有 ${blockingItems.length} 条阻塞意见因总长度预算已省略；完整回执见 Actions Artifact）`;
  if (limit < wrapperLen + maxOmissionNotice.length) {
    const shortNote = `> 阻塞意见共 ${blockingItems.length} 条（主评论长度受限，完整明细见 Actions Artifact）。`;
    return shortNote.length + 1 <= limit ? ['', shortNote] : [];
  }
  const itemBudget = limit - wrapperLen - maxOmissionNotice.length;
  const included = [];
  let used = 0;
  for (const item of blockingItems) {
    const line = `- **${item.reviewer}** · \`${item.location || '未标注位置'}\`：${item.detail}`;
    const nextUsed = used + (included.length ? 1 : 0) + line.length;
    if (nextUsed > itemBudget) break;
    included.push(line);
    used = nextUsed;
  }
  const omitted = blockingItems.length - included.length;
  const out = [...header, ...included];
  if (omitted > 0) {
    out.push(`…（另有 ${omitted} 条阻塞意见因总长度预算已省略；完整回执见 Actions Artifact）`);
  }
  out.push(...footer);
  return out;
}

export function formatSuggestionsCommentSection(
  suggestionItems,
  budget = SUGGESTIONS_COMMENT_BUDGET,
  { maxTotalChars = Infinity } = {},
) {
  if (!Array.isArray(suggestionItems) || !suggestionItems.length) return [];
  const baseLimit = Number.isFinite(budget) && budget >= 0 ? budget : SUGGESTIONS_COMMENT_BUDGET;
  const header = ['', `<details><summary>改进建议与代码阶段注意事项（suggestions，共 ${suggestionItems.length} 条）</summary>`, ''];
  const footer = ['', '</details>'];
  const wrapperLen = header.join('\n').length + 1 + footer.join('\n').length;
  const maxOmissionNotice = `\n…（另有 ${suggestionItems.length} 条建议因长度预算已省略；完整回执见 Actions Artifact）`;
  let limit = baseLimit;
  if (Number.isFinite(maxTotalChars)) {
    const minSectionLen = wrapperLen + maxOmissionNotice.length;
    if (maxTotalChars < minSectionLen) {
      const shortNote = `> 改进建议（suggestions，共 ${suggestionItems.length} 条）因主评论长度预算已省略；完整回执见 Actions Artifact。`;
      return shortNote.length + 1 <= maxTotalChars ? ['', shortNote] : [];
    }
    limit = Math.min(baseLimit, maxTotalChars - minSectionLen);
  }
  const included = [];
  let used = 0;
  for (const item of suggestionItems) {
    const line = `- **${item.reviewer}** · \`${item.location || '未标注位置'}\`：${item.detail}`;
    const nextUsed = used + (included.length ? 1 : 0) + line.length;
    if (nextUsed > limit) break;
    included.push(line);
    used = nextUsed;
  }
  const omitted = suggestionItems.length - included.length;
  const out = [...header, ...included];
  if (omitted > 0) {
    out.push(`…（另有 ${omitted} 条建议因长度预算已省略；完整回执见 Actions Artifact）`);
  }
  out.push(...footer);
  return out;
}

function allowedMaintainers(config) {
  const allowlist = config?.gate?.design_maintainer_override?.allowed_approvers ?? [];
  return new Set(
    (Array.isArray(allowlist) ? allowlist : [])
      .filter((login) => typeof login === 'string' && login.trim())
      .map((login) => login.trim().toLowerCase()),
  );
}

function isAllowedLogin(list, login) {
  const normalized = typeof login === 'string' ? login.trim().toLowerCase() : '';
  return Boolean(normalized && Array.isArray(list)
    && list.some((name) => typeof name === 'string' && name.trim().toLowerCase() === normalized));
}

function workspacePathType(relPath) {
  try {
    const stat = statSync(join(WORKSPACE(), relPath));
    return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

function authorizeDispatchActor(config, { allowBot = true } = {}) {
  const allowed = allowedMaintainers(config);
  if (!allowed.size) {
    throw new Error('缺少白名单维护者配置，拒绝派发三工具流水线');
  }
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || process.env.GITHUB_REF !== 'refs/heads/main') {
    throw new Error('仅允许从 main 分支通过 workflow_dispatch 启动三工具流水线');
  }
  const repo = String(process.env.GITHUB_REPOSITORY || '').trim();
  if (!/^[^/]+\/[^/]+$/.test(repo)) {
    throw new Error('缺少有效的 GITHUB_REPOSITORY，无法核验托管准入');
  }
  const actor = String(process.env.GITHUB_ACTOR || '').trim();
  const triggering = String(process.env.GITHUB_TRIGGERING_ACTOR || '').trim();
  if (!actor || !triggering) {
    throw new Error('缺少触发身份，只允许白名单维护者或合法机器人派发');
  }
  if (actor.toLowerCase() === 'github-actions[bot]') {
    if (!allowBot) {
      throw new Error('设计补修只能由白名单维护者手动触发');
    }
    if (triggering.toLowerCase() !== 'github-actions[bot]' && !allowed.has(triggering.toLowerCase())) {
      throw new Error(`未授权的重跑触发身份：${triggering}`);
    }
    return { isBot: true, actor, triggering };
  }
  if (!allowed.has(actor.toLowerCase()) || !allowed.has(triggering.toLowerCase())) {
    throw new Error('触发或重跑身份不在白名单维护者列表内');
  }
  return { isBot: false, actor, triggering };
}

function authorizeDesignSupplement(config) {
  return authorizeDispatchActor(config, { allowBot: false });
}

async function hasBotCommentReceipt(api, number, markerPrefix) {
  if (typeof api?.listIssueComments !== 'function') {
    throw new Error(`API 客户端缺少 listIssueComments，无法核验机器人登记 ${markerPrefix}`);
  }
  const comments = await api.listIssueComments(number, { requireComplete: true });
  return comments.some((row) => isActionsBot(row?.user)
    && String(row?.body || '').startsWith(`${markerPrefix}\n`));
}

async function hasGreenRepoChecks(api, sha) {
  if (typeof api?.getCombinedStatus !== 'function') {
    throw new Error('API 客户端缺少 getCombinedStatus，无法核验原提交 CI 与门禁双绿');
  }
  const combined = await api.getCombinedStatus(sha);
  const statuses = Array.isArray(combined?.statuses) ? combined.statuses : [];
  return [CI_CONTEXT, GATE_CONTEXT].every((ctx) => statuses.find((row) => row?.context === ctx)?.state === 'success');
}

function ensureIssueStartLabels(issue, { requireLite = false, forbidLite = false } = {}) {
  if (!Array.isArray(issue?.labels) || issue.labels.some((item) => !item || typeof item.name !== 'string')) {
    throw new Error(`Issue #${issue?.number || '?'} 标签列表无效，已停止准入`);
  }
  const hasStart = issue.labels.some((item) => item.name === 'tri-agent:start');
  const hasLite = issue.labels.some((item) => item.name === 'tri-agent:lite');
  if (!hasStart) {
    throw new Error(`Issue #${issue.number} 缺少 tri-agent:start 标签`);
  }
  if (requireLite && !hasLite) {
    throw new Error(`Issue #${issue.number} 缺少 tri-agent:lite 轻量通道标签`);
  }
  if (forbidLite && hasLite) {
    throw new Error(`Issue #${issue.number} 带有 tri-agent:lite 标签，禁止进入标准方案接力`);
  }
}

async function authorizeBotStandardCode({ api, config, issueNumber, planPath, designPr, expectedRepo }) {
  const repo = expectedRepo || api?.repo || String(process.env.GITHUB_REPOSITORY || '').trim();
  const handoffRule = config.automation?.design_merge_to_code;
  if (handoffRule?.enabled !== true) {
    throw new Error('design_merge_to_code 未启用，拒绝机器人自动开发接力');
  }
  if (!designPr || !designPr.number) {
    throw new Error(`未找到 Issue #${issueNumber} 对应的已合并同仓 Design PR`);
  }
  if (designPr.base?.ref !== 'main'
      || designPr.base?.repo?.full_name !== repo
      || designPr.head?.repo?.full_name !== repo
      || !designPr.merged_at
      || !/^[0-9a-f]{40}$/.test(designPr.merge_commit_sha || '')
      || !/^[0-9a-f]{40}$/.test(designPr.head?.sha || '')) {
    throw new Error(`Design PR #${designPr.number} 不满足本仓 main 合并身份条件`);
  }
  if (typeof api.hasNormalFile !== 'function' || !await api.hasNormalFile(planPath, designPr.merge_commit_sha)) {
    throw new Error(`Design PR #${designPr.number} 合并提交缺少方案普通文件 ${planPath}`);
  }
  if (!existsSync(join(WORKSPACE(), planPath))) {
    throw new Error(`当前 main 缺少登记方案文件 ${planPath}`);
  }
  if (!await hasGreenRepoChecks(api, designPr.head.sha)) {
    throw new Error(`Design PR #${designPr.number} 原 head ${designPr.head.sha.slice(0, 7)} 未取得 CI 与门禁双绿`);
  }
  if (!await hasBotCommentReceipt(api, designPr.number, '<!-- tri-agent-auto:design_merge_to_code -->')) {
    throw new Error(`Design PR #${designPr.number} 缺少机器人自动开发接力登记`);
  }
  const merger = designPr.merged_by;
  if (merger?.type === 'User' && isAllowedLogin(handoffRule.allowed_mergers, merger.login)) {
    return;
  }
  if (!isActionsBot(merger)) {
    throw new Error(`Design PR #${designPr.number} 合并者未获授权：${merger?.login || '未知'}`);
  }
  const autoMerge = config.automation?.design_auto_merge;
  if (autoMerge?.enabled !== true) {
    throw new Error(`Design PR #${designPr.number} 为机器人合并，但 design_auto_merge 未启用`);
  }
  const autoMergeMarker = `<!-- tri-agent-auto:design_auto_merge:${designPr.head.sha} -->`;
  if (!await hasBotCommentReceipt(api, designPr.number, autoMergeMarker)) {
    throw new Error(`Design PR #${designPr.number} 缺少与原 head 匹配的机器人合并登记`);
  }
  const comments = await api.listIssueComments(issueNumber, { requireComplete: true });
  const mergeCommands = ['/tri-agent auto-merge-design', '/tri-agent hold-design'];
  const latest = comments
    .filter((comment) => comment?.user?.type === 'User'
      && isAllowedLogin(autoMerge.allowed_approvers, comment.user.login)
      && Number.isSafeInteger(comment.id) && comment.id > 0
      && mergeCommands.includes(String(comment.body || '').trim()))
    .sort((a, b) => b.id - a.id)[0];
  if (!latest || String(latest.body || '').trim() !== '/tri-agent auto-merge-design') {
    throw new Error(`Issue #${issueNumber} 缺少有效的最新 /tri-agent auto-merge-design 授权（或已被 hold-design 撤回）`);
  }
}

const UPSTREAM_FAIL_CONCLUSIONS = new Set(['cancelled', 'failure', 'timed_out', 'action_required', 'startup_failure']);
const CI_FIX_PUBLISH_STEP_NAME = '校验反作弊红线、推送 CI 自修并刷新 CI';
const REVIEW_RESUME_JOB_NAME = 'resume paused reviews';

async function verifyUpstreamReviewDispatch({
  api,
  config,
  pr,
  classification,
  commentId,
  ciRecheck,
  expectedRepo,
  retryAttempts = 3,
  retryDelayMs = 2000,
  sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
}) {
  const repo = expectedRepo || api?.repo || String(process.env.GITHUB_REPOSITORY || '').trim();
  const comment = await api.getIssueComment(commentId);
  if (!comment || !isActionsBot(comment.user)) {
    throw new Error(`上游接力评论 #${commentId} 不是 github-actions[bot] 所写`);
  }
  const expectedIssueSuffix = `/repos/${repo.toLowerCase()}/issues/${pr.number}`;
  const issueUrl = String(comment.issue_url || '').toLowerCase();
  if (!issueUrl.endsWith(expectedIssueSuffix)) {
    throw new Error(`上游接力评论 #${commentId} 不属于本仓 PR #${pr.number}`);
  }
  const { markers, invalidCount } = parseUpstreamDispatchMarkers(comment.body);
  if (invalidCount > 0 || markers.length !== 1) {
    throw new Error(`上游接力评论 #${commentId} 未包含唯一合法的接力标记`);
  }
  const marker = markers[0];
  if (marker.pr_number !== pr.number || marker.head_sha !== pr.head.sha) {
    throw new Error(`上游接力评论 #${commentId} 登记的 PR/head_sha 与当前 PR #${pr.number} 不一致`);
  }

  const maintainers = allowedMaintainers(config);
  const attempts = Number.isInteger(retryAttempts) && retryAttempts > 0 ? retryAttempts : 3;
  const delayMs = Number.isFinite(retryDelayMs) && retryDelayMs >= 0 ? retryDelayMs : 2000;
  let lastDelayReason = '上游发布步骤状态尚未完成传播';

  if (marker.source === 'review-resume') {
    const resumeConfig = resolveReviewAutoResumeConfig(config);
    if (!resumeConfig.enabled) {
      throw new Error('review_auto_resume 未启用，拒绝自动续跑派发');
    }
    if (ciRecheck) {
      throw new Error('review-resume 上游接力禁止启用 ci_recheck');
    }
    const currentEpoch = classification.review_epoch ?? null;
    if (marker.review_epoch !== currentEpoch) {
      throw new Error(`review-resume 登记的 review_epoch（${marker.review_epoch ?? '无'}）与当前 PR 轮次（${currentEpoch ?? '无'}）不一致`);
    }
    if (marker.retry_count < 1 || marker.retry_count > resumeConfig.max_retries) {
      throw new Error(`review-resume 重试序号 ${marker.retry_count} 超出上限 ${resumeConfig.max_retries}`);
    }
    const prComments = await api.listIssueComments(pr.number, { requireComplete: true });
    const latestArchive = findLatestArchiveState(prComments);
    if (!latestArchive.found || latestArchive.invalid || latestArchive.legacy || latestArchive.marker?.status !== 'paused') {
      throw new Error(`PR #${pr.number} 最新归档状态不是合法 paused，拒绝自动续跑`);
    }
    const pauseMarker = latestArchive.marker;
    if (pauseMarker.pr_number !== pr.number || pauseMarker.head_sha !== pr.head.sha || pauseMarker.review_epoch !== currentEpoch) {
      throw new Error(`PR #${pr.number} 最新 paused 记录与当前提交或复审轮次不一致，拒绝自动续跑`);
    }
    if (pauseMarker.auto_retry_count !== marker.retry_count - 1) {
      throw new Error(`PR #${pr.number} 自动续跑序号不匹配（当前暂停计数 ${pauseMarker.auto_retry_count}，派发序号 ${marker.retry_count}）`);
    }
    if (!pauseMarker.missing_reviewers.every((r) => RETRYABLE_REVIEWER_ERRORS.has(pauseMarker.reviewer_errors[r]))) {
      throw new Error(`PR #${pr.number} 存在不可自动重试的缺失 Reviewer 错误分类，拒绝自动续跑`);
    }
    const allowedReviewers = legalReviewers(classification.builder);
    if (!pauseMarker.missing_reviewers.length
        || !pauseMarker.missing_reviewers.every((r) => allowedReviewers.includes(r))) {
      throw new Error(`PR #${pr.number} 暂停记录的 missing_reviewers 与法定 Reviewer 不匹配，拒绝自动续跑`);
    }
    const commentMs = Date.parse(comment.created_at || '');
    const pauseMs = Date.parse(latestArchive.comment?.created_at || '');
    if (!Number.isFinite(commentMs) || !Number.isFinite(pauseMs) || commentMs < pauseMs) {
      throw new Error(`自动续跑登记评论 #${commentId} 早于当前暂停归档记录，拒绝续跑`);
    }

    for (let i = 0; i < attempts; i++) {
      const run = await (typeof api.getWorkflowRunFresh === 'function'
        ? api.getWorkflowRunFresh(marker.upstream_run_id)
        : api.getWorkflowRun(marker.upstream_run_id));
      if (!run || Number(run.id) !== marker.upstream_run_id) {
        throw new Error(`未找到上游运行 #${marker.upstream_run_id}`);
      }
      const runRepo = String(run.repository?.full_name || '').trim();
      if (!runRepo || runRepo !== repo) {
        throw new Error(`上游运行 #${marker.upstream_run_id} 缺少或不匹配所属仓库 ${repo}`);
      }
      if (run.path !== '.github/workflows/tri-agent-auto.yml'
          || run.event !== 'schedule'
          || run.head_branch !== 'main') {
        throw new Error(`上游运行 #${marker.upstream_run_id} 不是 main 上的受信 tri-agent-auto schedule`);
      }
      if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt <= 0) {
        throw new Error(`上游运行 #${marker.upstream_run_id} 缺少有效的 run_attempt`);
      }
      if (run.run_attempt !== marker.upstream_run_attempt) {
        throw new Error(`上游运行 #${marker.upstream_run_id} 尝试号已变更为 ${run.run_attempt}，拒绝旧 attempt #${marker.upstream_run_attempt} 的登记`);
      }
      const runActor = String(run.actor?.login || '').trim().toLowerCase();
      const runTrig = String(run.triggering_actor?.login || '').trim().toLowerCase();
      if (!runActor || !runTrig) {
        throw new Error(`上游运行 #${marker.upstream_run_id} 缺少 actor 或 triggering_actor 身份字段`);
      }
      if (runActor === 'github-actions[bot]') {
        if (runTrig !== 'github-actions[bot]' && !maintainers.has(runTrig)) {
          throw new Error(`上游运行 #${marker.upstream_run_id} 重跑触发者未获授权：${run.triggering_actor.login}`);
        }
      } else if (!maintainers.has(runActor) || !maintainers.has(runTrig)) {
        throw new Error(`上游运行 #${marker.upstream_run_id} 触发身份未获授权`);
      }
      if (UPSTREAM_FAIL_CONCLUSIONS.has(run.conclusion)) {
        throw new Error(`上游运行 #${marker.upstream_run_id} 已以 ${run.conclusion} 结束`);
      }
      const runMs = Date.parse(run.created_at || '');
      if (!Number.isFinite(runMs) || commentMs < runMs) {
        throw new Error(`上游接力评论 #${commentId} 与运行 #${marker.upstream_run_id} 时间顺序不合法`);
      }

      const jobs = await api.listWorkflowRunAttemptJobs(marker.upstream_run_id, marker.upstream_run_attempt);
      const targetJobs = jobs.filter((job) => job?.name === REVIEW_RESUME_JOB_NAME);
      if (targetJobs.length > 1) throw new Error(`上游运行 #${marker.upstream_run_id} 存在重复 ${REVIEW_RESUME_JOB_NAME} Job`);
      if (targetJobs.length === 0) {
        lastDelayReason = `尚未查询到上游 ${REVIEW_RESUME_JOB_NAME} Job`;
      } else {
        const targetJob = targetJobs[0];
        if (UPSTREAM_FAIL_CONCLUSIONS.has(targetJob.conclusion)) {
          throw new Error(`上游 ${REVIEW_RESUME_JOB_NAME} 结论为 ${targetJob.conclusion}`);
        }
        if (targetJob.status === 'in_progress'
            || (targetJob.status === 'completed' && targetJob.conclusion === 'success')) {
          return {
            source: 'review-resume',
            retry_count: marker.retry_count,
            review_epoch: currentEpoch,
            allowed_reviewers: [...pauseMarker.missing_reviewers],
          };
        }
        if (targetJob.status === 'completed') {
          throw new Error(`上游 ${REVIEW_RESUME_JOB_NAME} 结论为 ${targetJob.conclusion}`);
        }
        lastDelayReason = `上游 ${REVIEW_RESUME_JOB_NAME} 当前状态为 ${targetJob.status || '未知'}`;
      }
      if (i + 1 < attempts && delayMs > 0) {
        await sleep(delayMs);
      }
    }
    throw new Error(`上游运行 #${marker.upstream_run_id}#${marker.upstream_run_attempt} 未通过自动续跑核验：${lastDelayReason}`);
  }

  if (marker.source === 'ci-fix') {
    if (classification.phase !== 'code' || !ciRecheck) {
      throw new Error('ci-fix 上游接力必须对应代码阶段且启用 ci_recheck');
    }
  } else if (ciRecheck !== (classification.phase === 'code')) {
    throw new Error(`revision 上游接力的 ci_recheck 状态与阶段 ${classification.phase} 不一致`);
  }

  const commit = await api.getCommit(pr.head.sha);
  if (commit?.commit?.author?.name !== 'tri-agent[bot]'
      || commit?.commit?.author?.email !== 'tri-agent[bot]@users.noreply.github.com') {
    throw new Error(`PR #${pr.number} 当前提交 ${pr.head.sha.slice(0, 7)} 的作者不是 tri-agent[bot]`);
  }

  for (let i = 0; i < attempts; i++) {
    const run = await (typeof api.getWorkflowRunFresh === 'function'
      ? api.getWorkflowRunFresh(marker.upstream_run_id)
      : api.getWorkflowRun(marker.upstream_run_id));
    if (!run || Number(run.id) !== marker.upstream_run_id) {
      throw new Error(`未找到上游运行 #${marker.upstream_run_id}`);
    }
    const runRepo = String(run.repository?.full_name || '').trim();
    if (!runRepo || runRepo !== repo) {
      throw new Error(`上游运行 #${marker.upstream_run_id} 缺少或不匹配所属仓库 ${repo}`);
    }
    if (run.path !== '.github/workflows/tri-agent-dev.yml'
        || run.event !== 'workflow_dispatch'
        || run.head_branch !== 'main') {
      throw new Error(`上游运行 #${marker.upstream_run_id} 不是 main 上的受信 tri-agent-dev workflow_dispatch`);
    }
    if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt <= 0) {
      throw new Error(`上游运行 #${marker.upstream_run_id} 缺少有效的 run_attempt`);
    }
    if (run.run_attempt !== marker.upstream_run_attempt) {
      throw new Error(`上游运行 #${marker.upstream_run_id} 尝试号已变更为 ${run.run_attempt}，拒绝旧 attempt #${marker.upstream_run_attempt} 的登记`);
    }
    const runActor = String(run.actor?.login || '').trim().toLowerCase();
    const runTrig = String(run.triggering_actor?.login || '').trim().toLowerCase();
    if (!runActor || !runTrig) {
      throw new Error(`上游运行 #${marker.upstream_run_id} 缺少 actor 或 triggering_actor 身份字段`);
    }
    if (runActor === 'github-actions[bot]') {
      if (runTrig !== 'github-actions[bot]' && !maintainers.has(runTrig)) {
        throw new Error(`上游运行 #${marker.upstream_run_id} 重跑触发者未获授权：${run.triggering_actor.login}`);
      }
    } else if (!maintainers.has(runActor) || !maintainers.has(runTrig)) {
      throw new Error(`上游运行 #${marker.upstream_run_id} 触发身份未获授权`);
    }
    if (UPSTREAM_FAIL_CONCLUSIONS.has(run.conclusion)) {
      throw new Error(`上游运行 #${marker.upstream_run_id} 已以 ${run.conclusion} 结束`);
    }
    const commentMs = Date.parse(comment.created_at || '');
    const runMs = Date.parse(run.created_at || '');
    if (!Number.isFinite(commentMs) || !Number.isFinite(runMs) || commentMs < runMs) {
      throw new Error(`上游接力评论 #${commentId} 与运行 #${marker.upstream_run_id} 时间顺序不合法`);
    }

    const jobs = await api.listWorkflowRunAttemptJobs(marker.upstream_run_id, marker.upstream_run_attempt);
    const prepareJobs = jobs.filter((job) => job?.name === 'prepare');
    if (prepareJobs.length > 1) throw new Error(`上游运行 #${marker.upstream_run_id} 存在重复 prepare Job`);
    if (prepareJobs.length === 1 && prepareJobs[0].status === 'completed' && prepareJobs[0].conclusion !== 'success') {
      throw new Error(`上游运行 #${marker.upstream_run_id} 的 prepare 结论为 ${prepareJobs[0].conclusion}`);
    }
    const prepareReady = prepareJobs.length === 1 && prepareJobs[0].status === 'completed' && prepareJobs[0].conclusion === 'success';

    const targetJobName = marker.source === 'revision' ? 'publish revision' : 'publish CI fix';
    const targetJobs = jobs.filter((job) => job?.name === targetJobName);
    if (targetJobs.length > 1) throw new Error(`上游运行 #${marker.upstream_run_id} 存在重复 ${targetJobName} Job`);

    let targetReady = false;
    if (targetJobs.length === 0) {
      lastDelayReason = `尚未查询到上游 ${targetJobName} Job`;
    } else {
      const targetJob = targetJobs[0];
      if (UPSTREAM_FAIL_CONCLUSIONS.has(targetJob.conclusion)) {
        throw new Error(`上游 ${targetJobName} 结论为 ${targetJob.conclusion}`);
      }
      if (marker.source === 'revision') {
        if (targetJob.status === 'completed') {
          if (targetJob.conclusion !== 'success') {
            throw new Error(`上游 publish revision 结论为 ${targetJob.conclusion}`);
          }
          targetReady = true;
        } else {
          lastDelayReason = `上游 publish revision 当前状态为 ${targetJob.status || '未知'}`;
        }
      } else {
        const steps = Array.isArray(targetJob.steps)
          ? targetJob.steps.filter((step) => step?.name === CI_FIX_PUBLISH_STEP_NAME)
          : [];
        if (steps.length > 1) throw new Error(`上游 publish CI fix 存在重复发布步骤`);
        if (steps.length === 0) {
          if (targetJob.status === 'completed') {
            throw new Error(`上游 publish CI fix 已结束但缺少「${CI_FIX_PUBLISH_STEP_NAME}」步骤`);
          }
          lastDelayReason = `尚未查询到「${CI_FIX_PUBLISH_STEP_NAME}」步骤`;
        } else {
          const step = steps[0];
          if (UPSTREAM_FAIL_CONCLUSIONS.has(step.conclusion)) {
            throw new Error(`上游 CI 自修发布步骤结论为 ${step.conclusion}`);
          }
          if (step.status === 'completed') {
            if (step.conclusion !== 'success') {
              throw new Error(`上游 CI 自修发布步骤结论为 ${step.conclusion}`);
            }
            targetReady = true;
          } else if (targetJob.status === 'completed') {
            throw new Error(`上游 publish CI fix 已结束但目标步骤未完成`);
          } else {
            lastDelayReason = `上游 CI 自修发布步骤状态为 ${step.status || '未知'}`;
          }
        }
      }
    }

    if (prepareReady && targetReady) return { source: marker.source, retry_count: 0, review_epoch: classification.review_epoch ?? null };
    if (!prepareJobs.length) lastDelayReason = `尚未查询到上游 prepare Job`;
    else if (!prepareReady) lastDelayReason = `上游 prepare 状态为 ${prepareJobs[0].status || '未知'}`;
    if (i + 1 < attempts && delayMs > 0) {
      await sleep(delayMs);
    }
  }
  throw new Error(`上游运行 #${marker.upstream_run_id}#${marker.upstream_run_attempt} 未通过接力状态核验：${lastDelayReason}`);
}

async function designSupplementRequest({ api, config, pr, headSha, contract }) {
  authorizeDesignSupplement(config);
  if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/.test(headSha) || pr?.head?.sha !== headSha) {
    throw new Error('设计补修须指定当前 PR 的完整 head SHA');
  }
  if (typeof contract !== 'string' || !contract.trim() || contract.length > 500 || /[\r\n]/.test(contract)) {
    throw new Error('设计补修须用一行说明所有剩余阻塞所属的同一条契约（最多 500 字符）');
  }
  const management = classifyManagement(pr);
  if (pr.state !== 'open' || !management.managed || management.error || management.phase !== 'design'
      || !management.builder || !management.plan_path || pr.base?.ref !== 'main'
      || pr.head?.repo?.full_name !== process.env.GITHUB_REPOSITORY) {
    throw new Error('设计补修只支持本仓以 main 为基线的开放纳管设计 PR');
  }
  const revisionKinds = await countPullRevisionKinds(api, pr, management.marker);
  if (config.max_auto_revisions !== 2 || revisionKinds.auto !== 2 || revisionKinds.supplement !== 0) {
    throw new Error(`设计补修须已用完两次自动修订且尚未发布补修（自动 ${revisionKinds.auto}/2，补修 ${revisionKinds.supplement}/1）`);
  }
  const reviewers = legalReviewers(management.builder);
  const blocking = [];
  const sources = {};
  const verdicts = {};
  let approved = false;
  for (const reviewer of reviewers) {
    const found = await api.findReceipt({
      prNumber: pr.number,
      sha: headSha,
      phase: 'design',
      builder: management.builder,
      reviewer,
      issueNumber: management.issue_number,
      minRunId: management.review_min_run_id,
      minRunAttempt: management.review_min_run_attempt,
    });
    if (!found.ok) throw new Error(`设计补修尚缺 ${reviewer} 对当前提交的有效回执`);
    const receipt = found.receipt;
    sources[reviewer] = headSha;
    verdicts[reviewer] = receipt.verdict;
    if (receipt.verdict === 'APPROVE' && receipt.blocking.length === 0) approved = true;
    blocking.push(...receipt.blocking.map((item) => ({ reviewer, ...item })));
  }
  if (!approved || !blocking.length) throw new Error('设计补修须至少一方批准且仍有阻塞');
  return {
    management,
    reviewers,
    revisionsUsed: revisionKinds.total,
    blocking,
    previousReview: { sha: headSha, sources, blocking, verdicts },
  };
}

const BOT_COMMIT_AUTHOR_NAME = 'tri-agent[bot]';
const BOT_COMMIT_AUTHOR_EMAIL = 'tri-agent[bot]@users.noreply.github.com';

function extractUniqueTrailer(lines, key) {
  const prefix = `${key}:`;
  const matched = lines
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).trim());
  if (matched.length !== 1 || !matched[0]) return null;
  return matched[0];
}

function verifyResumableBranchCommit({ commit, branch, phase, issueNumber, lite }) {
  const branchInfo = parsePipelineBranch(branch);
  if (!branchInfo
      || branchInfo.phase !== phase
      || branchInfo.issue_number !== issueNumber
      || (branchInfo.mode === 'lite') !== Boolean(lite)) {
    throw new Error(`分支 ${branch} 不符合当前阶段与通道的流水线命名规范，拒绝复用`);
  }
  const author = commit?.commit?.author;
  const committer = commit?.commit?.committer;
  if (author?.name !== BOT_COMMIT_AUTHOR_NAME
      || author?.email !== BOT_COMMIT_AUTHOR_EMAIL
      || committer?.name !== BOT_COMMIT_AUTHOR_NAME
      || committer?.email !== BOT_COMMIT_AUTHOR_EMAIL) {
    throw new Error(`已有分支 ${branch} 的尖端提交不是 ${BOT_COMMIT_AUTHOR_NAME} 所提交，拒绝续做`);
  }
  const lines = String(commit?.commit?.message || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.includes(`Relates to #${issueNumber}`)) {
    throw new Error(`已有分支 ${branch} 缺少 Relates to #${issueNumber} 关联标记，拒绝续做`);
  }
  const recordedPhase = extractUniqueTrailer(lines, 'Tri-Agent-Phase');
  const recordedIssue = extractUniqueTrailer(lines, 'Tri-Agent-Issue');
  const recordedBuilder = normalizeAgent(extractUniqueTrailer(lines, 'Tri-Agent-Builder') || '');
  if (recordedPhase !== phase || recordedIssue !== String(issueNumber) || !recordedBuilder) {
    throw new Error(`已有分支 ${branch} 缺少有效或匹配的 Tri-Agent-* 归属标记，拒绝续做`);
  }
  return { builder: recordedBuilder };
}

export async function prepare(args, options = {}) {
  const config = loadConfig();
  const action = args.action;
  if (!['draft_design', 'implement_code', 'review_pr', DESIGN_SUPPLEMENT].includes(action)) {
    throw new Error(`action 无效：${action}`);
  }
  const dispatchAuth = authorizeDispatchActor(config, { allowBot: action !== DESIGN_SUPPLEMENT });
  const resumeHeadSha = String(args['resume-head-sha'] || '').trim();
  if (resumeHeadSha) {
    if (dispatchAuth.isBot) {
      throw new Error('机器人自动派发禁止传入 resume_head_sha；PR 创建前断点恢复必须由白名单维护者人工核准完整 SHA');
    }
    if (action !== 'draft_design' && action !== 'implement_code') {
      throw new Error(`${action} 禁止传入 resume_head_sha（仅 draft_design / implement_code 支持断点恢复）`);
    }
    if (!/^[0-9a-f]{40}$/.test(resumeHeadSha)) {
      throw new Error('resume_head_sha 必须是 40 位完整小写十六进制提交 SHA');
    }
  }
  const api = options.api || new GitHubApi({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  const expectedRepo = api?.repo || String(process.env.GITHUB_REPOSITORY || '').trim();
  const rawPollAttempts = options.pollAttempts ?? Number(process.env.TRI_AGENT_PENDING_POLL_ATTEMPTS || 20);
  const rawPollInterval = options.pollIntervalMs ?? Number(process.env.TRI_AGENT_PENDING_POLL_MS || 3000);
  const pollAttempts = Number.isInteger(rawPollAttempts) && rawPollAttempts > 0 ? rawPollAttempts : 20;
  const pollIntervalMs = Number.isFinite(rawPollInterval) && rawPollInterval >= 0 ? rawPollInterval : 3000;
  const sleep = options.sleep || ((ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)));
  const now = options.now || (() => Date.now());
  const runId = Number(process.env.GITHUB_RUN_ID || 0);
  const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || 1);
  const context = {
    schema: 1,
    action,
    repo: process.env.GITHUB_REPOSITORY,
    run_id: runId,
    run_attempt: runAttempt,
    run_url: `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${runId}`,
    project_version: projectVersion(),
    changelog_date: latestChangelogDate(),
    today: businessDate(),
    max_auto_revisions: config.max_auto_revisions,
    config,
  };
  const contextOut = args['context-out'] || join(WORKSPACE(), '.tri-agent/context.json');
  const handoffDir = join(dirname(contextOut), 'design-handoff');
  const runHandoff = async ({ issueNumber, planPath, phase, prNumber = null, headSha = '', branch = '', includeDesignPr = false }) => {
    try {
      return await readDesignHandoff({
        api,
        issueNumber,
        planPath,
        config,
        handoffDir,
        retryOptions: options.handoffRetryOptions,
        includeDesignPr,
      });
    } catch (error) {
      if (error instanceof DesignHandoffError) {
        writeGitHubOutput({
          handoff_blocked: 'true',
          action: context.action,
          phase: phase || '',
          issue_number: issueNumber ? String(issueNumber) : '',
          pr_number: prNumber ? String(prNumber) : '',
          head_sha: headSha || '',
          branch: branch || '',
        });
      }
      throw error;
    }
  };
  const existingDir = ensureDir(args['existing-dir'] || join(WORKSPACE(), '.tri-agent/existing'));

  if (action === DESIGN_SUPPLEMENT) {
    authorizeDesignSupplement(config);
    const prNumber = Number(args.pr);
    if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error('设计补修缺少有效 PR 编号');
    if (args.builder || args['full-review']) throw new Error('设计补修沿用原 Builder 与当前回执');
    const pr = await api.getPull(prNumber);
    const contract = String(args.contract || '').trim();
    const { management, reviewers, revisionsUsed, blocking, previousReview } = await designSupplementRequest({
      api, config, pr, headSha: args['head-sha'], contract,
    });
    const issue = await api.getIssue(management.issue_number);
    const { verdicts: previousReviewVerdicts, ...publicPreviousReview } = previousReview;
    Object.assign(context, {
      phase: 'design',
      builder: management.builder,
      issue_number: management.issue_number,
      issue_title: issue.title || '',
      issue_body: String(issue.body || ''),
      pr_number: pr.number,
      head_sha: pr.head.sha,
      retry_sha: pr.head.sha,
      base_sha: pr.base.sha,
      branch: pr.head.ref,
      plan_path: management.plan_path,
      reviewers,
      existing_reviewers: [],
      revisions_used: revisionsUsed,
      previous_review: publicPreviousReview,
      previous_review_verdicts: previousReviewVerdicts,
      design_supplement: { contract, blocking },
    });
    writeFileSync(join(ensureDir(dirname(contextOut)), 'revision-request.json'), `${JSON.stringify({
      pr_number: pr.number,
      issue_number: context.issue_number,
      checked_out_sha: pr.head.sha,
      phase: 'design',
      builder: context.builder,
      revision_number: revisionsUsed + 1,
      maintainer_contract: contract,
      blocking,
    }, null, 2)}\n`);
  } else if (action === 'review_pr') {
    const prNumber = Number(args.pr);
    if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error('review_pr 缺少 --pr');
    const pr = await api.getPull(prNumber);
    if (pr.state !== 'open') throw new Error('review_pr 只支持打开状态的 PR');
    if (pr.base?.ref !== 'main' || pr.base?.repo?.full_name !== expectedRepo || pr.head?.repo?.full_name !== expectedRepo) {
      throw new Error(`review_pr 只支持本仓以 main 为目标的同仓 PR（PR #${prNumber}）`);
    }
    const classification = classifyManagement(pr);
    if (!classification.managed) throw new Error('该 PR 不是三工具纳管 PR，拒绝 review_pr');
    if (classification.error) throw new Error(classification.error);
    if (!classification.branch_rule || !Number.isInteger(classification.issue_number) || classification.issue_number <= 0) {
      throw new Error('PR 纳管分支规则或关联议题无效，拒绝 review_pr');
    }
    if (!classification.builder) throw new Error('纳管标记缺少有效 Builder');
    const rawUpstreamCommentId = args['upstream-comment-id'];
    if (rawUpstreamCommentId === true) throw new Error('upstream_comment_id 不能为空标记');
    const upstreamCommentId = String(rawUpstreamCommentId ?? '').trim();
    const ciRecheck = String(args['ci-recheck'] ?? '') === 'true';
    const fullReview = String(args['full-review'] ?? '') === 'true';
    let upstreamMeta = null;
    if (!dispatchAuth.isBot) {
      if (upstreamCommentId) throw new Error('人工触发 review_pr 时禁止传入 upstream_comment_id');
      if (ciRecheck) throw new Error('人工触发 review_pr 时禁止启用 ci_recheck');
    } else {
      if (fullReview) throw new Error('自动化机器人触发 review_pr 禁止启用 full_review');
      if (!/^[1-9][0-9]*$/.test(upstreamCommentId)) {
        throw new Error('自动化机器人触发 review_pr 必须提供正整数 upstream_comment_id');
      }
      upstreamMeta = await verifyUpstreamReviewDispatch({
        api,
        config,
        pr,
        classification,
        commentId: Number(upstreamCommentId),
        ciRecheck,
        expectedRepo,
        retryAttempts: options.upstreamRetryAttempts,
        retryDelayMs: options.upstreamRetryMs,
        sleep,
      });
    }
    const commitCache = { loaded: false, rows: null };
    const revisionsUsed = await countPullRevisions(api, pr, classification.marker, commitCache);
    const reviewers = legalReviewers(classification.builder);
    const toRun = [];
    if (fullReview) {
      if (!Number.isInteger(context.run_id) || context.run_id <= 0) {
        throw new Error('full_review 缺少有效的 GITHUB_RUN_ID');
      }
      if (!Number.isInteger(context.run_attempt) || context.run_attempt <= 0) {
        throw new Error('full_review 缺少有效的 GITHUB_RUN_ATTEMPT');
      }
      const reviewEpoch = formatReviewEpoch(context.run_id, context.run_attempt);
      if (classification.review_epoch !== null && compareReviewEpochs(reviewEpoch, classification.review_epoch) <= 0) {
        throw new Error(`全量复审轮次早于或等于当前轮次（当前 ${classification.review_epoch}，本次 ${reviewEpoch}），拒绝回退`);
      }

      const acceptWindowMs = options.acceptWindowMs !== undefined
        ? Number(options.acceptWindowMs)
        : (process.env.TRI_AGENT_ACCEPT_WINDOW_MS !== undefined
          ? Number(process.env.TRI_AGENT_ACCEPT_WINDOW_MS)
          : Math.max(0, (pollAttempts - 1) * pollIntervalMs));
      const deadlineMs = options.deadlineMs !== undefined
        ? Number(options.deadlineMs)
        : (now() + Math.max(0, acceptWindowMs));
      const patchConfirmGraceMs = options.patchConfirmGraceMs !== undefined
        ? Number(options.patchConfirmGraceMs)
        : (process.env.TRI_AGENT_PATCH_CONFIRM_GRACE_MS !== undefined
          ? Number(process.env.TRI_AGENT_PATCH_CONFIRM_GRACE_MS)
          : DEFAULT_PATCH_CONFIRM_GRACE_MS);
      if (!Number.isFinite(patchConfirmGraceMs) || patchConfirmGraceMs < 0) {
        throw new Error(`全量复审确认宽限期无效：${patchConfirmGraceMs}`);
      }
      const confirmDeadlineMs = options.confirmDeadlineMs !== undefined
        ? Number(options.confirmDeadlineMs)
        : (deadlineMs + patchConfirmGraceMs);
      if (!Number.isFinite(confirmDeadlineMs) || confirmDeadlineMs < deadlineMs) {
        throw new Error(`全量复审确认截止时间无效：${confirmDeadlineMs}`);
      }

      // 全量复审的轮次推进与 pending 写入收敛到 PR 级串行的 tri-agent-gate 入口；
      // prepare 保持只读，不直接修改纳管标记或写入 Commit Status。
      try {
        await api.dispatchWorkflow('tri-agent-gate.yml', 'main', {
          pr_number: String(pr.number),
          head_sha: pr.head.sha,
          mode: 'pending',
          review_epoch: reviewEpoch,
          deadline_ms: String(deadlineMs),
          confirm_deadline_ms: String(confirmDeadlineMs),
        });
      } catch (error) {
        throw new Error(`全量复审派发 tri-agent-gate 失败：${error.message}`);
      }

      let accepted = false;
      let sawPending = false;
      let lastStatus = null;
      let lastReason = '尚未生效';
      // 主窗口末次查询若因临时错误失败，即使此前未观测到占位，也允许在剩余确认窗口内继续有界重试。
      let lastQueryFailed = false;
      const checkAcceptedOnce = async () => {
        let latestPr;
        let latestStatus;
        try {
          latestPr = await api.getPull(pr.number);
          latestStatus = await api.getLatestCommitStatus(pr.head.sha, GATE_CONTEXT);
        } catch (error) {
          // 窗口内对网络/5xx/429 查询失败继续轮询；窗口耗尽后由最终错误报告未读取。
          lastQueryFailed = true;
          lastReason = `全量复审查询门禁受理状态失败：${error.message}`;
          return false;
        }
        lastQueryFailed = false;
        lastStatus = latestStatus;
        if (latestPr.head?.sha !== pr.head.sha) {
          throw new Error(`全量复审已中止：PR 当前 head 已变化为 ${latestPr.head?.sha || '未知'}`);
        }
        const latestClass = classifyManagement(latestPr);
        if (latestClass.error) {
          throw new Error(`全量复审已中止：${latestClass.error}`);
        }
        if (latestClass.review_epoch && compareReviewEpochs(latestClass.review_epoch, reviewEpoch) > 0) {
          throw new Error(`全量复审已中止：已有更高轮次 ${latestClass.review_epoch} 接管`);
        }
        const isHold = isExpectedPendingStatus(latestStatus, reviewEpoch);
        const isConfirmed = isExpectedAcceptedStatus(latestStatus, reviewEpoch);
        if (isHold || isConfirmed) {
          sawPending = true;
        }
        if (latestClass.review_epoch === reviewEpoch && isConfirmed) {
          // 以状态在 GitHub 的可见时间为准：截止前已生效、仅查询响应晚到仍应受理；截止后才生效则拒绝。
          if (!isStatusVisibleBefore(latestStatus, confirmDeadlineMs, now())) {
            lastReason = `确认状态在截止后生效（${latestStatus?.created_at || '无可见时间'}）`;
            return false;
          }
          accepted = true;
          return true;
        }
        if (latestClass.review_epoch !== reviewEpoch) {
          lastReason = `纳管标记轮次仍为 ${latestClass.review_epoch ?? '无'}`;
        } else if (isHold) {
          lastReason = `已写入占位但尚未收到门禁受理确认（${latestStatus.description || ''}）`;
        } else {
          lastReason = `门禁最新状态为 ${latestStatus ? `${latestStatus.state}:${latestStatus.description || ''}` : '无'}`;
        }
        return false;
      };

      for (let attempt = 0; attempt < pollAttempts; attempt++) {
        if (await checkAcceptedOnce()) break;
        if (attempt + 1 < pollAttempts && pollIntervalMs > 0) {
          await sleep(pollIntervalMs);
        }
      }
      if (!accepted && now() < deadlineMs && pollIntervalMs > 0) {
        if (deadlineMs - now() > 1) {
          await sleep(deadlineMs - now() - 1);
          await checkAcceptedOnce();
        }
        if (!accepted && now() < deadlineMs) {
          await sleep(deadlineMs - now());
        }
      }
      // 若已观测到本轮占位且仍在等待门禁发布显式受理确认，
      // 在有界的确认窗口 [deadlineMs, confirmDeadlineMs) 内继续轮询，且每次查询均不得跨越 confirmDeadlineMs。
      const confirmStepMs = pollIntervalMs > 0 ? Math.min(pollIntervalMs, 3000) : 0;
      // 末次查询失败时即使尚未读到占位也继续重试；查询成功后会重新按占位/受理状态收敛。
      const keepConfirming = () => lastQueryFailed || (sawPending && isExpectedPendingStatus(lastStatus, reviewEpoch));
      while (!accepted && keepConfirming() && now() < confirmDeadlineMs && confirmStepMs > 0) {
        const remaining = confirmDeadlineMs - now();
        const waitMs = remaining > confirmStepMs
          ? confirmStepMs
          : (remaining > 1 ? remaining - 1 : remaining);
        if (waitMs <= 0) break;
        await sleep(waitMs);
        if (await checkAcceptedOnce()) break;
      }
      if (!accepted) {
        throw new Error(`全量复审未被门禁入口受理（${pr.head.sha.slice(0, 7)} / ${reviewEpoch}，${lastReason}），已停止启动；如确认已受理但查询失败，请触发新的复审尝试恢复`);
      }
      for (const reviewer of reviewers) {
        const artifacts = await api.listArtifacts(artifactName(pr.number, pr.head.sha, reviewer));
        for (const artifact of artifacts) {
          try {
            await api.deleteArtifact(artifact.id);
          } catch (error) {
            if (error?.status !== 404) throw error;
          }
        }
      }
      context.review_epoch = reviewEpoch;
      context.accept_deadline_ms = deadlineMs;
      context.confirm_deadline_ms = confirmDeadlineMs;
      toRun.push(...reviewers);
      console.log(`ℹ️ 全量复审（${reviewEpoch}）：已确认门禁串行入口受理并作废 PR #${pr.number} 在 ${pr.head.sha.slice(0, 7)} 上的历史回执`);
    } else {
      const foundByReviewer = {};
      for (const reviewer of reviewers) {
        foundByReviewer[reviewer] = await api.findReceipt({
          prNumber: pr.number,
          sha: pr.head.sha,
          phase: classification.phase,
          builder: classification.builder,
          reviewer,
          issueNumber: classification.issue_number,
          minRunId: classification.review_min_run_id,
          minRunAttempt: classification.review_min_run_attempt,
        });
      }
      const validCount = reviewers.filter((reviewer) => foundByReviewer[reviewer]?.ok).length;
      if (upstreamMeta?.source === 'review-resume') {
        // 自动续跑严格限定补跑范围为可信暂停记录中的 missing_reviewers；
        // 读取瞬态失败或集合外既有回执无法核实时直接中止，绝不扩大自动重跑范围。
        const allowedSet = new Set(upstreamMeta.allowed_reviewers || []);
        for (const reviewer of reviewers) {
          const found = foundByReviewer[reviewer];
          if (found?.transient === true) {
            throw new Error(`自动续跑读取 ${reviewer} 既有回执发生瞬态异常（${found.reason || '临时失败'}），已中止本次续跑以防扩大重跑范围`);
          }
          if (!allowedSet.has(reviewer) && !found?.ok) {
            throw new Error(`自动续跑无法核实非缺失方 ${reviewer} 的既有有效回执（${found?.reason || '回执不可用'}），禁止扩大重跑范围，已中止等待核查`);
          }
          if (found?.ok) {
            writeFileSync(join(existingDir, `${reviewer}.json`), `${JSON.stringify(found.receipt, null, 2)}\n`);
          } else {
            toRun.push(reviewer);
          }
        }
      } else {
        // 部分回执补审场景下，保留已有有效回执（含 blocking > 0 的 REQUEST_CHANGES）并仅补跑缺失方；
        // 双方回执均已齐全且由维护者手动触发 review_pr 时，保持既有语义仅复用无阻塞 APPROVE。
        const preserveBlockingReceipt = validCount > 0 && validCount < reviewers.length;
        for (const reviewer of reviewers) {
          const found = foundByReviewer[reviewer];
          const canReuse = found?.ok && (
            preserveBlockingReceipt
              ? true
              : (found.receipt.verdict === 'APPROVE' && found.receipt.blocking.length === 0)
          );
          if (canReuse) {
            writeFileSync(join(existingDir, `${reviewer}.json`), `${JSON.stringify(found.receipt, null, 2)}\n`);
          } else {
            toRun.push(reviewer);
          }
        }
      }
    }
    let autoRetryCount = 0;
    if (upstreamMeta?.source === 'review-resume') {
      autoRetryCount = upstreamMeta.retry_count;
    } else if (!dispatchAuth.isBot && !fullReview && typeof api.listIssueComments === 'function') {
      // 维护者手动触发 review_pr 不受退避冷却窗限制；若同 SHA/epoch 当前处于暂停态，沿用原计数以便刷新暂停记录而不撞幂等键。
      try {
        const comments = await api.listIssueComments(pr.number, { requireComplete: true });
        const latestArchive = findLatestArchiveState(comments);
        const currentEpoch = classification.review_epoch ?? null;
        if (latestArchive.found && !latestArchive.invalid && !latestArchive.legacy
            && latestArchive.marker?.status === 'paused'
            && latestArchive.marker.pr_number === pr.number
            && latestArchive.marker.head_sha === pr.head.sha
            && latestArchive.marker.review_epoch === currentEpoch) {
          autoRetryCount = latestArchive.marker.auto_retry_count;
        }
      } catch {
        // 读评论失败不阻断人工优先补审，回退 0。
        autoRetryCount = 0;
      }
    }
    let planPath = classification.plan_path;
    if (!planPath && classification.branch_rule?.mode !== 'lite') {
      const files = (await api.getPullFiles(pr.number)).map((row) => row.filename);
      planPath = findChangedPlanFile(files, classification.issue_number);
    }
    if (!planPath && classification.phase === 'code' && classification.branch_rule?.mode !== 'lite' && classification.issue_number) {
      planPath = findPlanFile(classification.issue_number);
    }
    const issue = classification.issue_number ? await api.getIssue(classification.issue_number) : null;
    Object.assign(context, {
      phase: classification.phase,
      builder: classification.builder,
      issue_number: classification.issue_number,
      issue_title: issue?.title || '',
      issue_body: String(issue?.body || ''),
      pr_number: pr.number,
      head_sha: pr.head.sha,
      base_sha: pr.base.sha,
      branch: pr.head.ref,
      plan_path: planPath,
      reviewers: toRun,
      existing_reviewers: reviewers.filter((reviewer) => !toRun.includes(reviewer)),
      revisions_used: revisionsUsed,
      full_review: fullReview,
      review_epoch: fullReview ? context.review_epoch : (classification.review_epoch ?? null),
      auto_retry_count: autoRetryCount,
      _upstream_source: upstreamMeta?.source || '',
    });
    if (!fullReview && toRun.length) {
      const prevReview = await readPreviousBlocking(api, pr, classification, reviewers, commitCache);
      if (prevReview) {
        const { verdicts, ...publicPrev } = prevReview;
        context.previous_review = publicPrev;
        context.previous_review_verdicts = verdicts;
      } else {
        context.previous_review = null;
      }
    }
    // 复用已加载的提交缓存判断是否人工推送，避免对首轮/本地可追溯 PR 产生额外 listPullCommits 请求。
    if (commitCache.loaded && Array.isArray(commitCache.rows)) {
      const headRow = commitCache.rows.find((row) => row?.sha === pr.head.sha);
      if (headRow && !isBotCommit(headRow)) context._manual_push_head = true;
    }
    if (!context._manual_push_head && /^[0-9a-f]{40}$/.test(pr.head?.sha || '')) {
      const localIdentity = runGit(['show', '-s', '--format=%an%n%ae%n%cn%n%ce', pr.head.sha], { cwd: WORKSPACE(), allowFailure: true });
      if (localIdentity) {
        const lines = localIdentity.split(/\r?\n/);
        if (lines.length >= 4 && !isBotCommit({
          author: { name: lines[0], email: lines[1] },
          committer: { name: lines[2], email: lines[3] },
        })) {
          context._manual_push_head = true;
        }
      }
    }
    if (fullReview) {
      // 全量复审在门禁受理后才推进轮次，以本次运行/尝试作为归档读取原始回执的轮次下限。
      context.review_min_run_id = context.run_id;
      context.review_min_run_attempt = context.run_attempt;
    } else {
      context.review_min_run_id = classification.review_min_run_id ?? undefined;
      context.review_min_run_attempt = classification.review_min_run_attempt ?? undefined;
    }
    if (classification.phase === 'code' && classification.branch_rule?.mode !== 'lite') {
      context.design_handoff = await runHandoff({
        issueNumber: classification.issue_number,
        planPath,
        phase: classification.phase,
        prNumber: pr.number,
        headSha: pr.head.sha,
        branch: pr.head.ref,
      });
    }
  } else {
    const issueNumber = Number(args.issue);
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) throw new Error(`${action} 缺少 --issue`);
    const issue = await api.getIssue(issueNumber);
    if (issue.pull_request) throw new Error(`#${issueNumber} 是 PR，不是需求 Issue`);
    if (issue.state !== 'open') throw new Error(`Issue #${issueNumber} 不是打开状态`);
    const phase = action === 'draft_design' ? 'design' : 'code';
    const lite = action === 'implement_code' && String(args['skip-design']) === 'true';
    if (phase === 'design' && dispatchAuth.isBot) {
      const issueRule = config.automation?.issue_to_design;
      if (issueRule?.enabled !== true) {
        throw new Error('issue_to_design 未启用，拒绝机器人自动方案派发');
      }
      if (!isAllowedLogin(issueRule.allowed_authors, issue.user?.login)) {
        throw new Error(`Issue #${issueNumber} 作者 ${issue.user?.login || '未知'} 不在 allowed_authors 白名单`);
      }
      ensureIssueStartLabels(issue, { forbidLite: true });
      if (!await hasBotCommentReceipt(api, issueNumber, '<!-- tri-agent-auto:issue_to_design -->')) {
        throw new Error(`Issue #${issueNumber} 缺少机器人自动接力登记`);
      }
    } else if (lite) {
      const issueRule = config.automation?.issue_to_design;
      if (!isAllowedLogin(issueRule?.allowed_authors, issue.user?.login)) {
        throw new Error(`轻量通道 Issue #${issueNumber} 作者 ${issue.user?.login || '未知'} 不在 allowed_authors 白名单`);
      }
      ensureIssueStartLabels(issue, { requireLite: true });
      if (!isValidRequireDesignPaths(config.require_design_paths, { getPathType: workspacePathType })) {
        throw new Error('main 的 tri-agent.json 缺少有效的 require_design_paths，已停止轻量通道准入');
      }
      if (dispatchAuth.isBot) {
        if (issueRule?.enabled !== true) {
          throw new Error('issue_to_design 未启用，拒绝机器人轻量通道派发');
        }
        if (!await hasBotCommentReceipt(api, issueNumber, '<!-- tri-agent-auto:issue_to_design -->')) {
          throw new Error(`Issue #${issueNumber} 缺少机器人自动接力登记`);
        }
      }
    }
    const requestedBuilder = String(args.builder || '').trim();
    let builder = requestedBuilder
      ? normalizeAgent(requestedBuilder)
      : config.defaults[phase === 'design' ? 'design_builder' : 'code_builder'];
    if (!builder) throw new Error(`Builder 无效：${requestedBuilder}（只允许 ${AGENTS.join(' / ')}）`);
    const slug = slugifyTitle(issue.title);
    let planPath = null;
    if (phase === 'design') {
      const merged = findPlanFile(issueNumber);
      if (merged) throw new Error(`方案文档已存在（${merged}），请改用 implement_code 或 review_pr`);
      planPath = `docs/plans/issue-${issueNumber}-${slug}.md`;
    } else if (!lite) {
      planPath = findPlanFile(issueNumber);
      if (!planPath) throw new Error(`未找到 Issue #${issueNumber} 已合并的方案文档 docs/plans/issue-${issueNumber}-*.md`);
    }
    const baseSha = runGit(['rev-parse', 'HEAD'], { cwd: WORKSPACE() });
    Object.assign(context, {
      phase,
      builder,
      issue_number: issueNumber,
      issue_title: issue.title,
      issue_body: String(issue.body || ''),
      pr_number: null,
      head_sha: null,
      base_sha: baseSha,
      expected_start_sha: baseSha,
      branch: `${phase === 'design' ? 'design' : lite ? 'fix' : 'feat'}/issue-${issueNumber}-${slug}`,
      plan_path: planPath,
      reviewers: legalReviewers(builder),
      existing_reviewers: [],
      revisions_used: 0,
    });

    // 断点续做：若同一工作分支已存在纳管 PR 且有阻塞回执，把阻塞意见带给 Builder，
    // 避免维护者在额度恢复后重跑原入口时丢失上一轮的审查上下文。
    const existingPr = await api.findOpenPullByHead(context.branch);
    if (existingPr) {
      if (resumeHeadSha) {
        throw new Error(`分支 ${context.branch} 已存在开放 PR #${existingPr.number}，禁止使用 resume_head_sha；请直接重跑原入口或 review_pr`);
      }
      if (existingPr.base?.ref !== 'main'
          || existingPr.base?.repo?.full_name !== expectedRepo
          || existingPr.head?.repo?.full_name !== expectedRepo) {
        throw new Error(`分支 ${context.branch} 上的既有 PR #${existingPr.number} 不属于本仓 main 目标分支，拒绝续做`);
      }
      const classification = classifyManagement(existingPr);
      if (classification.managed && !classification.error
          && classification.issue_number === issueNumber && classification.phase === phase) {
        // 续做必须沿用原 Builder，避免跑完自托管 build 后才在 publish 阶段失败。
        if (requestedBuilder && classification.builder !== builder) {
          throw new Error(`已有纳管 PR #${existingPr.number} 的 Builder 为 ${classification.builder}，与本次 ${builder} 不一致；请使用原 Builder 续做`);
        }
        builder = classification.builder;
        const reviewers = legalReviewers(builder);
        const revisionsUsed = await countPullRevisions(api, existingPr, classification.marker);
        if (revisionsUsed >= config.max_auto_revisions) {
          throw new Error(`PR #${existingPr.number} 已无自动修订额度（${revisionsUsed}/${config.max_auto_revisions}），请维护者处理阻塞意见并运行 review_pr`);
        }
        const blocking = [];
        for (const reviewer of reviewers) {
          const found = await api.findReceipt({
            prNumber: existingPr.number,
            sha: existingPr.head.sha,
            phase,
            builder,
            reviewer,
            issueNumber,
            minRunId: classification.review_min_run_id,
            minRunAttempt: classification.review_min_run_attempt,
          });
          if (!found.ok) {
            throw new Error(`PR #${existingPr.number} 尚缺 ${reviewer} 的有效回执，请先运行 review_pr`);
          }
          blocking.push(...found.receipt.blocking.map((item) => ({ reviewer, ...item })));
        }
        if (!blocking.length) {
          throw new Error(`PR #${existingPr.number} 没有待自动修订的阻塞意见，如需复审请运行 review_pr`);
        }
        Object.assign(context, {
          builder, reviewers, revisions_used: revisionsUsed,
          retry_pr_number: existingPr.number, retry_sha: existingPr.head.sha,
          expected_start_sha: existingPr.head.sha,
        });
        ensureDir(join(WORKSPACE(), '.tri-agent'));
        writeFileSync(
          join(WORKSPACE(), '.tri-agent/revision-request.json'),
          `${JSON.stringify({
            pr_number: existingPr.number,
            issue_number: issueNumber,
            checked_out_sha: existingPr.head.sha,
            phase,
            builder,
            revision_number: revisionsUsed + 1,
            blocking,
          }, null, 2)}\n`,
        );
        console.log(`ℹ️ 检测到 PR #${existingPr.number} 的 ${blocking.length} 条阻塞意见，准备续做第 ${revisionsUsed + 1} 次自动修订`);
      } else {
        throw new Error(`分支 ${context.branch} 已被不兼容或非法的 PR #${existingPr.number} 占用，拒绝续做`);
      }
    } else if (typeof api.getBranchHead === 'function') {
      // PR 创建前失败的断点续做：仅凭 Git 提交元数据不足以证明推送来源，
      // 须由白名单维护者人工核对完整 SHA 后经 resume_head_sha 显式放行，再复核提交归属与原 Builder。
      let existingBranchSha = null;
      try {
        existingBranchSha = await api.getBranchHead(context.branch);
      } catch (error) {
        if (error?.status !== 404) throw error;
      }
      if (existingBranchSha && existingBranchSha !== baseSha) {
        if (dispatchAuth.isBot) {
          throw new Error(`分支 ${context.branch} 已存在（${existingBranchSha.slice(0, 7)}）且无开放 PR，机器人自动派发缺少独立托管发布凭据，拒绝续做；请由维护者核验后手动传入 resume_head_sha=${existingBranchSha} 或清理旧分支`);
        }
        if (!resumeHeadSha) {
          throw new Error(`分支 ${context.branch} 已存在（${existingBranchSha.slice(0, 7)}）且无开放 PR，仅凭提交元数据不能证明推送来源；请维护者核验该提交后传入 resume_head_sha=${existingBranchSha}（或清理旧分支）`);
        }
        if (resumeHeadSha !== existingBranchSha) {
          throw new Error(`传入的 resume_head_sha（${resumeHeadSha}）与远端分支 ${context.branch} 当前头（${existingBranchSha}）不一致，拒绝续做`);
        }
        if (typeof api.getCommit !== 'function') {
          throw new Error(`无法核验已有分支 ${context.branch}（${existingBranchSha.slice(0, 7)}）的提交归属，拒绝续做`);
        }
        const tipCommit = await api.getCommit(existingBranchSha);
        const { builder: recordedBuilder } = verifyResumableBranchCommit({
          commit: tipCommit,
          branch: context.branch,
          phase,
          issueNumber,
          lite,
        });
        if (requestedBuilder && recordedBuilder !== builder) {
          throw new Error(`已有待恢复分支 ${context.branch} 的 Builder 为 ${recordedBuilder}，与本次 ${builder} 不一致；请使用原 Builder 续做`);
        }
        builder = recordedBuilder;
        const reviewers = legalReviewers(builder);
        Object.assign(context, {
          builder,
          reviewers,
          expected_start_sha: existingBranchSha,
          resume_branch_sha: existingBranchSha,
        });
        console.log(`ℹ️ 检测到 PR 尚未创建的已有工作分支 ${context.branch}（${existingBranchSha.slice(0, 7)}），已按维护者核准 SHA 锁定断点恢复起点与 Builder ${builder}`);
      } else if (resumeHeadSha) {
        throw new Error(`远端分支 ${context.branch} 不存在或未领先 main，拒绝使用 resume_head_sha=${resumeHeadSha}`);
      }
    } else if (resumeHeadSha) {
      throw new Error('当前上下文缺少分支查询能力，无法核验 resume_head_sha');
    }
    if (phase === 'code' && !lite) {
      const rawHandoff = await runHandoff({
        issueNumber,
        planPath,
        phase,
        prNumber: context.retry_pr_number || null,
        headSha: context.retry_sha || '',
        branch: context.branch,
        includeDesignPr: dispatchAuth.isBot,
      });
      const designPrDetail = rawHandoff?.design_pr_detail || null;
      if (rawHandoff && Object.hasOwn(rawHandoff, 'design_pr_detail')) {
        delete rawHandoff.design_pr_detail;
      }
      if (dispatchAuth.isBot) {
        await authorizeBotStandardCode({
          api,
          config,
          issueNumber,
          planPath,
          designPr: designPrDetail,
          expectedRepo,
        });
      }
      context.design_handoff = rawHandoff;
    }
  }

  const eventsFile = options.eventsFile ?? args['events-out'] ?? process.env.TRI_AGENT_EVENTS_FILE ?? '';
  const liteFlag = action === 'implement_code' && String(args['skip-design']) === 'true';
  const fullReviewFlag = String(args['full-review'] ?? '') === 'true';
  const ciRecheckFlag = String(args['ci-recheck'] ?? '') === 'true';
  const upstreamSource = String(context._upstream_source || '');
  delete context._upstream_source;
  const triggerMeta = resolveTriggerMeta(action, {
    isBot: dispatchAuth.isBot,
    lite: liteFlag,
    fullReview: fullReviewFlag,
    ciRecheck: ciRecheckFlag,
    resumeHeadSha,
    upstreamSource,
  });
  context.trigger_type = triggerMeta.trigger_type;
  context.actor_type = triggerMeta.actor_type;



  const manualPushHead = Boolean(context._manual_push_head);
  delete context._manual_push_head;
  ensureDir(dirname(contextOut));
  writeFileSync(contextOut, `${JSON.stringify(context, null, 2)}\n`);
  if (eventsFile) {
    appendEventBestEffort(eventsFile, {
      event: 'run_prepared',
      issue: context.issue_number,
      pr: context.pr_number,
      head_sha: context.head_sha || context.retry_sha || null,
      phase: context.phase,
      stage: action === 'review_pr' ? 'review' : 'build',
      actor_type: triggerMeta.actor_type,
      builder: context.builder,
      reviewer: null,
      trigger_type: triggerMeta.trigger_type,
      run_id: context.run_id,
      run_attempt: context.run_attempt,
      outcome: 'ok',
      detail: {
        workflow_action: action,
        full_review: Boolean(context.full_review),
        revisions_used: context.revisions_used || 0,
        job: 'prepare',
      },
    });
    if (triggerMeta.intervention_kind) {
      appendEventBestEffort(eventsFile, {
        event: 'human_intervention',
        issue: context.issue_number,
        pr: context.pr_number,
        head_sha: context.head_sha || context.retry_sha || null,
        phase: context.phase,
        stage: action === 'review_pr' ? 'review' : 'build',
        actor_type: 'human',
        builder: context.builder,
        trigger_type: triggerMeta.trigger_type,
        run_id: context.run_id,
        run_attempt: context.run_attempt,
        outcome: 'recorded',
        detail: {
          intervention_kind: triggerMeta.intervention_kind,
          workflow_action: action,
          job: 'prepare',
        },
      });
    }
    if (manualPushHead) {
      appendEventBestEffort(eventsFile, {
        event: 'human_intervention',
        issue: context.issue_number,
        pr: context.pr_number,
        head_sha: context.head_sha,
        phase: context.phase,
        stage: 'review',
        actor_type: 'human',
        builder: context.builder,
        trigger_type: 'manual_push',
        run_id: context.run_id,
        run_attempt: context.run_attempt,
        outcome: 'recorded',
        detail: {
          intervention_kind: 'manual_push',
          is_bot_commit: false,
          job: 'prepare',
        },
      });
    }
  }
  writeGitHubOutput({
    action: context.action,
    phase: context.phase,
    builder: context.builder,
    reviewers: JSON.stringify(context.reviewers),
    issue_number: String(context.issue_number),
    pr_number: context.pr_number ? String(context.pr_number) : '',
    head_sha: context.head_sha || '',
    expected_start_sha: context.expected_start_sha || '',
    branch: context.branch,
    plan_path: context.plan_path || '',
    max_auto_revisions: String(context.max_auto_revisions),
    revisions_used: String(context.revisions_used || 0),
    full_review: String(Boolean(context.full_review)),
    trigger_type: context.trigger_type,
    review_min_run_id: Number.isInteger(context.review_min_run_id) ? String(context.review_min_run_id) : undefined,
    review_min_run_attempt: Number.isInteger(context.review_min_run_attempt) ? String(context.review_min_run_attempt) : undefined,
    review_epoch: context.review_epoch || '',
    auto_retry_count: String(context.auto_retry_count || 0),
    handoff_blocked: 'false',
  });
  console.log(JSON.stringify(context, null, 2));
}

export const INCREMENTAL_SUMMARY_BUDGET = 2500;

export function buildIncrementalDiffSummary(selfPrevSha, headSha, cwd = WORKSPACE(), maxChars = INCREMENTAL_SUMMARY_BUDGET) {
  if (!selfPrevSha || !headSha || selfPrevSha === headSha) return '（无）';
  try {
    const log = runGit(['log', '--oneline', '-n', '20', `${selfPrevSha}..${headSha}`], { cwd, allowFailure: true });
    const stat = runGit(['diff', '--stat', `${selfPrevSha}..${headSha}`], { cwd, allowFailure: true });
    if (!log && !stat) {
      console.warn(`未能生成 ${selfPrevSha.slice(0, 7)}..${headSha.slice(0, 7)} 的增量摘要，已降级为（无）`);
      return '（无）';
    }
    const blocks = ['（不可信增量摘要，仅供复审定位改动范围）'];
    if (log) blocks.push('### 增量提交（git log --oneline）', log);
    if (stat) blocks.push('### 变更文件统计（git diff --stat）', stat);
    const sanitized = sanitizeUntrustedText(blocks.join('\n'), maxChars);
    return sanitized || '（无）';
  } catch (error) {
    console.warn(`生成增量摘要异常，已降级为（无）：${error.message}`);
    return '（无）';
  }
}

export function renderPrompt(args) {
  const templateFile = args.template;
  const contextFile = args.context;
  const outFile = args.out;
  if (!templateFile || !contextFile || !outFile) throw new Error('render-prompt 缺少 --template / --context / --out');
  const context = readJson(contextFile);
  const vars = {};
  for (const [key, value] of Object.entries(context)) {
    if (value === null || value === undefined) continue;
    vars[String(key).toUpperCase()] = typeof value === 'string' ? value : JSON.stringify(value);
  }
  const revision = args.revision && existsSync(args.revision);
  const ciFix = args['ci-fix'] && existsSync(args['ci-fix']);
  vars.REVISION_REQUEST = revision ? readText(args.revision) : '（无）';
  vars.CI_FIX_REQUEST = ciFix ? readText(args['ci-fix']) : '（无）';
  vars.ROUND = String(revision ? (readJson(args.revision).revision_number ?? 1) : (args.round ?? 0));
  if (args.reviewer) vars.REVIEWER = String(args.reviewer);
  // 先合入 --extra，再按最终 PLAN_PATH 读取正文，避免 publish 采纳自定义文件名后仍读旧路径。
  if (args.extra) {
    for (const pair of String(args.extra).split(',')) {
      const eq = pair.indexOf('=');
      if (eq > 0) vars[pair.slice(0, eq).toUpperCase()] = pair.slice(eq + 1);
    }
  }
  const lite = parsePipelineBranch(context.branch)?.mode === 'lite';
  const rawBuilderTestMode = args['builder-test-mode'];
  const builderTestMode = rawBuilderTestMode === undefined ? 'disabled' : String(rawBuilderTestMode).trim();
  if (builderTestMode !== 'disabled' && builderTestMode !== 'enabled') {
    throw new Error(`render-prompt 的 --builder-test-mode 无效：${rawBuilderTestMode}`);
  }
  const planPath = lite ? '' : (vars.PLAN_PATH || context.plan_path || '');
  vars.WORKFLOW_MODE = lite ? '轻量通道' : '标准通道';
  vars.PROJECT_RULES = PROJECT_RULES;
  vars.SELF_CHECK_INSTRUCTIONS = builderTestMode === 'enabled'
    ? [
      '代码首次实现、CI 自修与评审修订时，宿主 Runner 仍**严禁**直接运行 `npm test`、`npm run check:*`、`node`、`python3` 或任何仓库命令。必须使用隔离容器工具 `builder_test`（客户端可能显示 MCP 服务器前缀）先对相关改动运行检查。',
      '- 围绕核心验收契约，从真实入口验证成功、失败及应有和禁止的副作用。断言应能检出目标行为缺失或错误，异步场景用可控等待或故障验证。',
      '- 优先用 `test-file` 跑新增、修改及直接受影响的测试（支持 `test/` 直属 `*.test.js` 与本仓 `discuss/` 直属 `test_*.py`，后者走 `python3 -m unittest`），通常选 1～5 个不同文件（建议，非上限）。`discuss/test_discussion_compat.py` 在离线沙箱仅执行本仓 fixture 用例，真实跨仓兼容校验（`DISCUSSION_GROUP_DIR`）已跳过，以正式 `ci.yml` 为准。执行器端到端按主题选择：阶段推进、终审与翻译用 `test/worker.test.js`，额度、预检与冻结宿主用 `test/worker-quota.test.js`，报告再审议、站内检索与预研用 `test/worker-research.test.js`，Python 逻辑选对应 `discuss/test_*.py` 或整组 `test/worker-python.test.js`。评审修订聚焦阻塞项和直接影响。语法检查 `js-check`、`py-check` 不能代替行为测试。',
      '- 导出补丁前强制核验：所有修改或新增的 discuss/test_*.py 必须逐个在最终快照用 test-file 跑通，修改 discuss/worker.py 还必须跑通 test-file discuss/test_worker.py。整组、全量与语法检查不能替代这些回执。CI 自修先复跑失败用例，再核验受影响的回归测试。缺工具时报告阻塞，禁止在宿主执行。',
      '- 通用“`npm test` 通过”由正式 CI 验收。仅在改动影响全局行为或明确要求 Builder 本地全量时，核心测试通过后停止外围逐文件扫测，在最终快照按需运行一次 `test-all`。普通跨模块改动、评审修订不默认跑全量。',
      '- 必须串行调用 `builder_test`，避免在单轮中并行发起多个 `js-check`/`py-check`，等到终态再发下一项（轻量快检并发仅在会话层有界排队 ≤15 秒，超时或取消返回 `BUSY`；`test-file`/`test-all` 并发仍立即返回 `BUSY`）。`BUSY` 表示本次未执行，`RUNNING` 按回执续等原任务。同一快照已通过的同项不重复，修改后只复测受影响项。',
      '- 断言失败先定位并修复，再在同一会话复测。仅有环境或时序不稳定证据时可原样做一次诊断性复跑并记录两次结果。同一快照全量测试超时后禁止原样重跑，记录超时与哈希交正式 CI。',
      '- 缺工具、空结果、旧快照均不得冒充当前通过。外仓契约与最终裁决由正式 `ci.yml` 给出，最终总结逐项列出执行项、当前快照、结果及仍待正式 CI 核验项。若当前会话未实际挂载 `builder_test`（例如宿主准入未放行而降级），严禁改在宿主直接运行仓库命令，必测补丁请报告阻塞，其他补丁沿用 CI 路径并在最终总结如实注明。',
    ].join('\n')
    : '提交前的单元测试、敏感扫描与合并前自检由 GitHub Actions 的 `ci.yml` 在隔离环境执行；**不要**在 Builder 环境运行 `npm test`、`npm run check:*` 等会执行仓库代码的命令。修改 discuss/worker.py 或新增、修改 discuss/test_*.py 缺少隔离回执会阻止导出，请报告阻塞。其他补丁无本地受控工具或入口未就绪时沿用 CI 路径，最终总结中说明“测试由 CI 执行”即可。';
  vars.FINAL_SUMMARY_TEST_LINE = builderTestMode === 'enabled'
    ? '本地受控自测明细（逐次简记 `builder_test` 的 op 与目标、快照 SHA-256、结果类别、退出码和耗时，注明仍待正式 CI 核验项；未完整运行或失败须如实注明，不得虚报通过）；'
    : '新增/更新的测试与静态核对结果（声明“测试由 CI 执行”，不得声称已运行旧新版本）；';
  vars.PLAN_PATH = planPath || '（无）';
  vars.PLAN_CONTENT = planPath ? readText(join(WORKSPACE(), planPath)) : '（无）';
  const reviewer = args.reviewer ? String(args.reviewer) : '';
  const isFullReview = Boolean(context.full_review);
  const prev = !isFullReview && context.previous_review && typeof context.previous_review === 'object' ? context.previous_review : null;
  const rawSelfSha = reviewer && prev?.sources && typeof prev.sources === 'object'
    ? prev.sources[reviewer]
    : null;
  const selfPrevSha = typeof rawSelfSha === 'string' && /^[0-9a-f]{40}$/i.test(rawSelfSha)
    ? rawSelfSha
    : null;
  const rawSelfVerdict = selfPrevSha
    ? (prev?.verdicts?.[reviewer] ?? context.previous_review_verdicts?.[reviewer] ?? null)
    : null;
  const selfPrevVerdict = ['APPROVE', 'REQUEST_CHANGES'].includes(rawSelfVerdict) ? rawSelfVerdict : '无（首审）';
  const revisionsUsedNum = Number.isInteger(context.revisions_used) ? context.revisions_used : 0;
  const maxAutoRevisionsNum = Number.isInteger(context.max_auto_revisions)
    ? context.max_auto_revisions
    : (Number.isInteger(context.config?.max_auto_revisions) ? context.config.max_auto_revisions : 1);
  vars.REVISIONS_USED = String(revisionsUsedNum);
  vars.MAX_AUTO_REVISIONS = String(maxAutoRevisionsNum);
  vars.SELF_PREVIOUS_SHA = selfPrevSha ? `\`${selfPrevSha}\`` : '无（首审）';
  vars.SELF_PREVIOUS_VERDICT = selfPrevVerdict;
  vars.REVIEW_TYPE = selfPrevSha ? '复审（聚焦上轮阻塞与增量改动）' : '首审（完整独立审核）';
  vars.DESIGN_HANDOFF_NOTES = formatDesignHandoffNotes(context.design_handoff);
  const headShaForDiff = vars.HEAD_SHA || context.head_sha || '';
  vars.INCREMENTAL_DIFF_SUMMARY = !isFullReview && selfPrevSha
    ? buildIncrementalDiffSummary(selfPrevSha, headShaForDiff, args.cwd || WORKSPACE())
    : '（无）';
  const ciStatusObj = args['ci-status'] && existsSync(args['ci-status'])
    ? readJson(args['ci-status'])
    : (context.ci_status || null);
  vars.CI_STATUS = formatCiStatusSummary(ciStatusObj);
  if (prev) {
    const renderedPrev = reviewer
      ? {
        ...prev,
        self_previous_sha: selfPrevSha,
        self_previous_verdict: selfPrevVerdict,
      }
      : prev;
    vars.PREVIOUS_REVIEW = JSON.stringify(renderedPrev, null, 2);
  } else {
    vars.PREVIOUS_REVIEW = '（无）';
  }
  let text = readText(templateFile);
  if (!text) throw new Error(`提示词模板为空或不存在：${templateFile}`);
  // 只检查模板自身的占位符；展开后的正文（Issue/方案/修订输入）可能包含 {{示例}}，不得二次扫描。
  const missing = new Set();
  text = text.replace(/\{\{([A-Z0-9_]+)\}\}/g, (whole, key) => {
    if (key in vars) return vars[key];
    missing.add(key);
    return whole;
  });
  if (missing.size) throw new Error(`提示词仍有未绑定占位符：${[...missing].join(', ')}`);
  if (revision || ciFix) {
    text += '\n\n若本次修订没有改动文件，请在最终回复另起一行，以 NO_CHANGES_REASON: 开头，简述原因。不要包含凭据或其他敏感信息。\n';
  }
  writeFileSync(outFile, text);
  console.log(`提示词已渲染：${outFile}（${text.length} 字符）`);
}

function publishMetadataMatches(classification, { prNumber, issueNumber, phase, builder, branch, planPath }) {
  if (classification.error || !classification.marker) return false;
  const m = classification.marker;
  return m.pr_number === prNumber
    && m.issue_number === issueNumber
    && m.phase === phase
    && m.builder === builder
    && m.branch === branch
    && (m.plan_path || null) === (planPath || null);
}

export async function publish(args, options = {}) {
  const rawPollAttempts = options.pollAttempts ?? Number(process.env.TRI_AGENT_PENDING_POLL_ATTEMPTS || 20);
  const rawPollInterval = options.pollIntervalMs ?? Number(process.env.TRI_AGENT_PENDING_POLL_MS || 3000);
  const pollAttempts = Number.isInteger(rawPollAttempts) && rawPollAttempts > 0 ? rawPollAttempts : 20;
  const pollIntervalMs = Number.isFinite(rawPollInterval) && rawPollInterval >= 0 ? rawPollInterval : 3000;
  const sleep = options.sleep || ((ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)));

  const context = readJson(args.context);
  const phase = args.phase || context.phase;
  const issueNumber = Number(args.issue || context.issue_number);
  const builder = args.builder || context.builder;
  const patchFile = args.patch;
  if (!PHASES.includes(phase)) throw new Error(`phase 无效：${phase}`);
  if (!AGENTS.includes(builder)) throw new Error(`builder 无效：${builder}`);
  if (!patchFile) throw new Error('publish 缺少 --patch');
  checkPatchFile(patchFile);
  const patchBytes = statSync(patchFile).size;

  const branch = args.branch || context.branch;
  if (!branch) throw new Error('缺少目标分支');
  const branchInfo = parsePipelineBranch(branch);
  const lite = branchInfo?.mode === 'lite';
  if (lite && (phase !== 'code' || branchInfo.issue_number !== issueNumber || context.plan_path !== null)) {
    throw new Error('轻量通道发布须匹配代码阶段、分支议题，且 plan_path 为 null');
  }
  const baseBranch = 'main';
  const remoteHead = readRemoteHead(branch);
  if (!remoteHead && patchBytes === 0) throw new Error('补丁为空，且目标分支不存在，无法继续');
  const api = options.api || new GitHubApi({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  let pr = await api.findOpenPullByHead(branch);
  const ciFix = Boolean(args['ci-fix']);
  const supplement = context.action === DESIGN_SUPPLEMENT;
  const revision = !ciFix && Boolean(args.revision || context.retry_sha);
  if (supplement && (!revision || phase !== 'design' || !context.retry_sha)) {
    throw new Error('设计补修发布须匹配原设计 PR 与评审基线');
  }
  let revisionsUsed = 0;
  if (ciFix) {
    const baseSha = args['base-sha'];
    if (!baseSha || !pr || remoteHead !== baseSha || pr.head.sha !== baseSha) {
      throw new Error(`分支 ${branch} 或 PR 已偏离 CI 自修基线，已停止发布`);
    }
    const classification = classifyManagement(pr);
    if (!classification.managed || classification.error || classification.phase !== 'code'
        || classification.issue_number !== issueNumber || classification.builder !== builder) {
      throw new Error(`PR #${pr.number} 的纳管身份与 CI 自修请求不一致，已停止发布`);
    }
    revisionsUsed = await countPullRevisions(api, pr, classification.marker);
  } else if (revision) {
    const baseSha = args['base-sha'] || context.retry_sha;
    if (!baseSha || !pr || remoteHead !== baseSha || pr.head.sha !== baseSha) {
      throw new Error(`分支 ${branch} 或 PR 已偏离评审基线，请核对当前提交的 CI，并重新触发 review_pr`);
    }
    const classification = classifyManagement(pr);
    if (!classification.managed || classification.error || classification.phase !== phase
        || classification.issue_number !== issueNumber || classification.builder !== builder) {
      throw new Error(`PR #${pr.number} 的纳管身份与修订请求不一致，已停止发布`);
    }
    if (supplement) {
      if (pr.number !== context.pr_number || baseSha !== context.retry_sha || classification.plan_path !== context.plan_path) {
        throw new Error('设计补修发布目标与原请求不一致');
      }
      const { revisionsUsed: used, blocking } = await designSupplementRequest({
        api, config: loadConfig(), pr, headSha: baseSha, contract: context.design_supplement?.contract,
      });
      if (JSON.stringify(blocking) !== JSON.stringify(context.design_supplement.blocking)) {
        throw new Error('当前提交的阻塞回执已变化，请维护者重新确认补修范围');
      }
      revisionsUsed = used;
    } else {
      revisionsUsed = await countPullRevisions(api, pr, classification.marker);
      const maxRevisions = context.max_auto_revisions ?? 1;
      if (revisionsUsed >= maxRevisions) {
        throw new Error(`PR #${pr.number} 已无自动修订额度（${revisionsUsed}/${maxRevisions}），请维护者处理阻塞意见并运行 review_pr`);
      }
    }
  } else if (context.resume_branch_sha) {
    if (!/^[0-9a-f]{40}$/.test(context.resume_branch_sha)) {
      throw new Error(`恢复基线 resume_branch_sha 格式无效：${context.resume_branch_sha}`);
    }
    if (pr) {
      throw new Error(`分支 ${branch} 已存在 PR #${pr.number}，无法按 PR 创建前恢复路径发布，请对当前提交运行 review_pr`);
    }
    if (!remoteHead || remoteHead !== context.resume_branch_sha) {
      throw new Error(`待恢复分支 ${branch} 远端提交已偏离锁定基线 ${context.resume_branch_sha}（当前为 ${remoteHead || '不存在'}），已停止发布`);
    }
  } else if (pr && patchBytes > 0) {
    throw new Error(`分支已有 PR #${pr.number}，旧构建不能覆盖其提交，请对当前提交运行 review_pr`);
  } else if (!pr && remoteHead && context.expected_start_sha && remoteHead !== context.expected_start_sha) {
    throw new Error(`分支 ${branch} 在发布前已出现未核准远端提交 ${remoteHead}（预期起点 ${context.expected_start_sha}），已停止发布`);
  }
  runGit(['checkout', '-B', branch, remoteHead || `origin/${baseBranch}`], { cwd: WORKSPACE() });

  let stagedChanges = [];
  if (patchBytes > 0) {
    try {
      runGit(['apply', '--index', '--binary', patchFile], { cwd: WORKSPACE() });
    } catch (error) {
      throw new Error(`补丁无法应用到 ${branch}：${error.message}`);
    }
    // 以真实索引为准，覆盖非 ASCII 路径、重命名和删除。
    stagedChanges = readIndexChanges();
  }
  // 累计校验候选分支和本次暂存补丁，空补丁续做也不能复用含红线改动的分支。
  if (lite) checkLitePaths(WORKSPACE(), baseBranch, stagedChanges);
  let changed = [];
  if (patchBytes > 0) {
    const { errors, paths } = validateChanges(phase, issueNumber, stagedChanges);
    if (ciFix) {
      const cachedDiff = runGit(['diff', '--cached', '-U0'], { cwd: WORKSPACE(), allowFailure: true }) || '';
      errors.push(...validateCiFixAntiCheat(stagedChanges, cachedDiff));
    }
    if (errors.length) throw new Error(`补丁路径校验失败：\n- ${errors.join('\n- ')}`);
    changed = [...new Set(paths)];
  }
  if (supplement && stagedChanges.some(({ status, path }) => status !== 'M' || path !== context.plan_path)) {
    throw new Error('设计补修只允许修改原方案文档');
  }
  if ((revision || ciFix) && !changed.length) {
    const eventsFile = options.eventsFile ?? args['events-out'] ?? process.env.TRI_AGENT_EVENTS_FILE ?? '';
    if (eventsFile) {
      appendEventBestEffort(eventsFile, {
        event: ciFix ? 'ci_fix_published' : 'pr_published',
        issue: issueNumber,
        pr: pr.number,
        head_sha: remoteHead,
        phase,
        stage: ciFix ? 'ci_fix' : 'revise',
        actor_type: 'bot',
        builder,
        trigger_type: context.trigger_type || (ciFix ? 'auto_ci_fix' : 'auto_revision'),
        outcome: 'no_changes',
        detail: {
          revisions_used: revisionsUsed,
          job: ciFix ? 'publish-ci-fix' : 'publish-revision',
        },
      });
    }
    writeGitHubOutput({
      publish_result: 'no_changes',
      pr_number: String(pr.number),
      head_sha: remoteHead,
      revisions_used: String(revisionsUsed),
    });
    console.log('待维护者裁定 · 无可发布变更');
    return;
  }

  const planPath = phase === 'design'
    ? (findChangedPlanFile(changed, issueNumber) || findPlanFile(issueNumber) || context.plan_path)
    : context.plan_path;
  if (phase === 'design' && !planPath) throw new Error('方案 PR 缺少 docs/plans 目标文件');

  let headSha;
  if (changed.length) {
    const subject = ciFix
      ? `fix(#${issueNumber}): CI 自动修复 - ${context.issue_title || `议题 ${issueNumber}`}`
      : `${phase === 'design' ? 'docs' : 'feat'}(#${issueNumber}): ${context.issue_title || `议题 ${issueNumber}`}`;
    const trailers = [
      `Relates to #${issueNumber}`,
      '',
      `Tri-Agent-Phase: ${phase}`,
      `Tri-Agent-Builder: ${builder}`,
      `Tri-Agent-Issue: ${issueNumber}`,
      ...(ciFix ? ['Tri-Agent-Action: ci-fix'] : []),
      ...(supplement ? ['Tri-Agent-Design-Supplement: 1']
        : revision ? [`Tri-Agent-Revision: ${revisionsUsed + 1}`] : []),
    ].join('\n');
    const commitArgs = [
      '-c', 'user.name=tri-agent[bot]',
      '-c', 'user.email=tri-agent[bot]@users.noreply.github.com',
      'commit', '-m', subject, '-m', trailers,
    ];
    runGit(commitArgs, { cwd: WORKSPACE() });
    runGit(['push', 'origin', `HEAD:refs/heads/${branch}`], { cwd: WORKSPACE() });
    if (revision) revisionsUsed += 1;
    headSha = runGit(['rev-parse', 'HEAD'], { cwd: WORKSPACE() });
  } else {
    // 断点续做：补丁没有新增变更时，复用已有分支/提交（仅在分支确实领先 main 时继续）
    const ahead = Number(runGit(['rev-list', '--count', `origin/${baseBranch}..HEAD`], { cwd: WORKSPACE() }));
    if (!ahead) throw new Error('分支没有领先 main 的提交，无法开 PR');
    headSha = runGit(['rev-parse', 'HEAD'], { cwd: WORKSPACE() });
    console.log(`ℹ️ 补丁无新增变更，复用分支 ${branch} 的已有提交 ${headSha}`);
  }

  const reviewers = legalReviewers(builder);
  if (pr) {
    let classification = classifyManagement(pr);
    const ownsBranch = Boolean(branchInfo && branchInfo.phase === phase && branchInfo.issue_number === issueNumber);
    if (!classification.managed || (classification.error && !ownsBranch)) {
      throw new Error(`分支 ${branch} 已被非纳管 PR #${pr.number} 占用（${classification.error || '非流水线分支'}）`);
    }
    if (classification.builder && classification.builder !== builder) {
      throw new Error(`PR #${pr.number} 已绑定 Builder ${classification.builder}，本次为 ${builder}`);
    }
    const desiredMeta = {
      prNumber: pr.number,
      issueNumber,
      phase,
      builder,
      branch,
      planPath,
    };
    if (publishMetadataMatches(classification, desiredMeta)) {
      console.log(`ℹ️ PR #${pr.number} 纳管标记元数据无变化，跳过正文更新（避免回退复审轮次）`);
    } else {
      // 需要修复或更新纳管元数据时，委派到同一个按 PR 串行的门禁入口读取最新正文并保留当前复审轮次。
      console.log(`ℹ️ 同步 PR #${pr.number} 的纳管标记元数据：${classification.error || '更新方案路径'}`);
      await api.dispatchWorkflow('tri-agent-gate.yml', 'main', {
        pr_number: String(pr.number),
        head_sha: headSha,
        mode: 'sync-marker',
        marker_json: JSON.stringify({
          issue_number: issueNumber,
          phase,
          builder,
          branch,
          plan_path: planPath || null,
        }),
      });
      let synced = false;
      for (let attempt = 0; attempt < pollAttempts; attempt++) {
        const latestPr = await api.getPull(pr.number);
        if (latestPr.head?.sha !== headSha) {
          throw new Error(`PR #${pr.number} head 已变化为 ${latestPr.head?.sha || '未知'}，中止旧 SHA 标记同步`);
        }
        const latestClass = classifyManagement(latestPr);
        if (publishMetadataMatches(latestClass, desiredMeta)) {
          pr = latestPr;
          classification = latestClass;
          synced = true;
          break;
        }
        if (attempt + 1 < pollAttempts && pollIntervalMs > 0) {
          await sleep(pollIntervalMs);
        }
      }
      if (!synced) {
        throw new Error(`PR #${pr.number} 纳管标记未在门禁串行入口同步完成`);
      }
    }
    if (!revision && !ciFix) {
      if (pr.head.sha !== headSha) {
        throw new Error(`PR #${pr.number} head 已变化，请对当前提交重新触发 review_pr`);
      }
      revisionsUsed = await countPullRevisions(api, pr, classification.marker);
    }
  } else {
    pr = await api.createPull({
      title: `${phase === 'design' ? '[设计]' : '[开发]'} #${issueNumber} ${context.issue_title || ''}`.trim(),
      head: branch,
      base: baseBranch,
      body: prBody({
        marker: markerFor({ prNumber: 0, issueNumber, phase, builder, branch, planPath, revisionBaseSha: headSha }),
        phase,
        builder,
        reviewers,
        issueNumber,
        planPath,
      }),
    });
    const initialSha = pr.head.sha;
    await api.updatePull(pr.number, {
      body: prBody({
        marker: markerFor({ prNumber: pr.number, issueNumber, phase, builder, branch, planPath, revisionBaseSha: initialSha }),
        phase,
        builder,
        reviewers,
        issueNumber,
        planPath,
      }),
    });
    if (initialSha !== headSha) {
      throw new Error(`PR #${pr.number} 创建时 head 已变化，请核对当前提交并重新触发 CI 和 review_pr`);
    }
  }

  // 推送由 GITHUB_TOKEN 完成，不会自动触发新的 workflow；必须显式接力。
  // ci 在推送后立即接力；tri-agent-gate 由 archive 在权威回执归档后再接力，
  // 避免「无回执的早期运行」与「回执齐全后的成功状态」互相覆盖。
  await api.dispatchWorkflow('ci.yml', 'main', { pr_number: String(pr.number), head_sha: headSha });

  const eventsFile = options.eventsFile ?? args['events-out'] ?? process.env.TRI_AGENT_EVENTS_FILE ?? '';
  if (eventsFile) {
    appendEventBestEffort(eventsFile, {
      event: ciFix ? 'ci_fix_published' : 'pr_published',
      issue: issueNumber,
      pr: pr.number,
      head_sha: headSha,
      phase,
      stage: ciFix ? 'ci_fix' : (revision ? 'revise' : 'build'),
      actor_type: 'bot',
      builder,
      trigger_type: context.trigger_type || (ciFix ? 'auto_ci_fix' : (revision ? 'auto_revision' : 'auto_publish')),
      outcome: 'published',
      detail: {
        revisions_used: revisionsUsed,
        ...(revision ? { revision_number: revisionsUsed } : {}),
        job: ciFix ? 'publish-ci-fix' : (revision ? 'publish-revision' : 'publish'),
      },
    });
  }

  writeGitHubOutput({
    publish_result: 'published',
    pr_number: String(pr.number),
    head_sha: headSha,
    branch,
    reviewers: JSON.stringify(reviewers),
    plan_path: planPath || '',
    revisions_used: String(revisionsUsed),
  });
  console.log(`已发布 PR #${pr.number}（${headSha}），已接力 ci；门禁将在回执归档后刷新。`);
}

function parseReceiptFile(file) {
  try {
    if (!existsSync(file)) return null;
    const parsed = extractJsonObject(readText(file));
    return parsed;
  } catch {
    return null;
  }
}

function readReviewerFailureForArchive({
  rawDir,
  reviewer,
  prNumber,
  sha,
  expectedRunId,
  expectedRunAttempt,
  nowMs,
}) {
  const errFile = join(rawDir, `review-error-${reviewer}.json`);
  if (existsSync(errFile)) {
    try {
      const parsed = JSON.parse(readText(errFile));
      const attempt = Number.isInteger(parsed?.run_attempt) ? parsed.run_attempt : 1;
      if (parsed && parsed.schema === 1
          && parsed.pr_number === prNumber
          && parsed.checked_out_sha === sha
          && parsed.run_id === expectedRunId
          && attempt === expectedRunAttempt
          && parsed.reviewer === reviewer
          && REVIEWER_ERROR_CATEGORIES.includes(parsed.category)) {
        return {
          category: parsed.category,
          reset_at_utc: typeof parsed.reset_at_utc === 'string' ? parsed.reset_at_utc : null,
        };
      }
    } catch {
      // 分类产物损坏时回退日志重分类，无法判断则归入 other。
    }
  }
  const logFile = join(rawDir, `raw-${reviewer}.txt.log`);
  if (existsSync(logFile)) {
    try {
      const logText = readText(logFile);
      const classified = classifyReviewerFailure({ agent: reviewer, exitCode: null, logText, nowMs });
      return { category: classified.category, reset_at_utc: classified.reset_at_utc };
    } catch {
      // 忽略日志读取失败，保守回退 other。
    }
  }
  return { category: 'other', reset_at_utc: null };
}

export function archive(args, options = {}) {
  const action = args.action;
  const phase = args.phase;
  const builder = args.builder;
  const prNumber = Number(args.pr);
  const sha = args.sha;
  const issueNumber = Number(args.issue);
  if (!PHASES.includes(phase)) throw new Error(`phase 无效：${phase}`);
  if (!AGENTS.includes(builder)) throw new Error(`builder 无效：${builder}`);
  if (!Number.isInteger(prNumber) || !sha || !Number.isInteger(issueNumber)) throw new Error('archive 缺少 --pr / --sha / --issue');
  const rawDir = args['raw-dir'] || join(WORKSPACE(), '.tri-agent/raw');
  const existingDir = args['existing-dir'] || join(WORKSPACE(), '.tri-agent/existing');
  const outDir = ensureDir(args['out-dir'] || join(WORKSPACE(), '.tri-agent/receipts'));
  const runId = Number(process.env.GITHUB_RUN_ID || 0);
  const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || 1);
  // review Job 通过依赖输出提供原始回执的确切生产运行/尝试；缺省时回退到当前运行（兼容手工调用）。
  // 仅重跑归档时当前尝试会递增，因此绝不能再用归档自身尝试去要求原始回执。
  const rawReviewRunId = Number(args['review-run-id'] || 0);
  const rawReviewRunAttempt = Number(args['review-run-attempt'] || 0);
  const expectedReviewRunId = Number.isInteger(rawReviewRunId) && rawReviewRunId > 0 ? rawReviewRunId : runId;
  const expectedReviewRunAttempt = Number.isInteger(rawReviewRunAttempt) && rawReviewRunAttempt > 0
    ? rawReviewRunAttempt
    : runAttempt;
  const minReviewRunId = Number(args['review-min-run-id'] || 0);
  const minReviewRunAttempt = Number(args['review-min-run-attempt'] || 0);
  const reviewMin = Number.isInteger(minReviewRunId) && minReviewRunId > 0
    ? {
      run_id: minReviewRunId,
      attempt: Number.isInteger(minReviewRunAttempt) && minReviewRunAttempt > 0 ? minReviewRunAttempt : 1,
    }
    : null;
  const belowReviewMin = (id, attempt) => reviewMin !== null
    && (id < reviewMin.run_id || (id === reviewMin.run_id && attempt < reviewMin.attempt));
  const revisionsUsed = Number(args['revisions-used'] || 0);
  const round = revisionsUsed + 1;
  const rawEpochArg = typeof args['review-epoch'] === 'string' ? args['review-epoch'].trim() : '';
  let reviewEpoch = null;
  if (rawEpochArg) {
    reviewEpoch = normalizeReviewEpoch(rawEpochArg);
  } else if (reviewMin) {
    reviewEpoch = formatReviewEpoch(reviewMin.run_id, reviewMin.attempt);
  }
  const rawAutoRetryCount = Number(args['auto-retry-count'] ?? 0);
  const autoRetryCount = Number.isSafeInteger(rawAutoRetryCount) && rawAutoRetryCount >= 0 ? rawAutoRetryCount : 0;
  const nowMs = options.now !== undefined ? Number(options.now) : Date.now();
  let archiveConfig = options.config ?? null;
  if (!archiveConfig && args['max-auto-retries'] !== undefined && args['max-auto-retries'] !== '') {
    const overrideMax = Number(args['max-auto-retries']);
    if (Number.isSafeInteger(overrideMax) && overrideMax >= 1 && overrideMax <= 10) {
      archiveConfig = { automation: { review_auto_resume: { enabled: true, max_retries: overrideMax } } };
    }
  }
  if (!archiveConfig) {
    try {
      archiveConfig = loadConfig();
    } catch {
      archiveConfig = null;
    }
  }
  const reviewers = legalReviewers(builder);
  const records = {};
  const rawSourceBelowMin = belowReviewMin(expectedReviewRunId, expectedReviewRunAttempt);

  for (const reviewer of reviewers) {
    const expected = { pr_number: prNumber, issue_number: issueNumber, phase, checked_out_sha: sha, builder, reviewer };
    const rawFile = join(rawDir, `review-${reviewer}.json`);
    const existingFile = join(existingDir, `${reviewer}.json`);
    let receipt = null;
    let source = null;
    const errors = [];
    if (existsSync(rawFile)) {
      const parsed = parseReceiptFile(rawFile);
      if (!parsed) errors.push(`${reviewer}：本轮原始回执不是有效 JSON`);
      else if (rawSourceBelowMin) {
        errors.push(`${reviewer}：原始回执来源轮次早于当前复审基线`);
      } else {
        // 原始回执必须来自 review Job 声明的确切运行/尝试，绝不把旧原始产物改写成当前运行后放行。
        const checked = validateReceipt(parsed, {
          ...expected,
          run_id: expectedReviewRunId,
          run_attempt: expectedReviewRunAttempt,
        });
        if (checked.ok) {
          // 权威回执的 run_id 绑定当前归档运行，原始审核身份保留在 review_run_id/review_run_attempt。
          const authoritative = validateReceipt({
            ...checked.receipt,
            run_id: runId,
            run_attempt: runAttempt,
            review_run_id: expectedReviewRunId,
            review_run_attempt: expectedReviewRunAttempt,
          }, expected);
          if (authoritative.ok) {
            receipt = authoritative.receipt;
            source = '本轮';
          } else {
            errors.push(`${reviewer}：${authoritative.errors[0]}`);
          }
        } else {
          errors.push(`${reviewer}：${checked.errors[0]}`);
        }
      }
    }
    if (!receipt && existsSync(existingFile)) {
      const parsed = parseReceiptFile(existingFile);
      const checked = parsed ? validateReceipt(parsed, expected) : { ok: false, errors: ['已有回执不是有效 JSON'] };
      if (checked.ok) {
        // 连续补审保留已有原始审核身份；仅在旧格式缺失时从 run_id/run_attempt 回填。
        const reviewIdentityId = Number.isInteger(checked.receipt.review_run_id) && checked.receipt.review_run_id > 0
          ? checked.receipt.review_run_id
          : checked.receipt.run_id;
        const reviewIdentityAttempt = Number.isInteger(checked.receipt.review_run_attempt) && checked.receipt.review_run_attempt > 0
          ? checked.receipt.review_run_attempt
          : (checked.receipt.run_attempt ?? 1);
        if (belowReviewMin(reviewIdentityId, reviewIdentityAttempt)) {
          errors.push(`${reviewer}：已有回执来源轮次早于当前复审基线`);
        } else {
          // 既有回执由本次可信 archive 重新认证并刷新保留期；run_id/run_attempt 绑定当前归档运行，
          // 保证门禁读取该 Artifact 时 run_id 与来源 workflow_run 一致。
          const refreshed = validateReceipt({
            ...checked.receipt,
            review_run_id: reviewIdentityId,
            review_run_attempt: reviewIdentityAttempt,
            run_id: runId,
            run_attempt: runAttempt,
          }, expected);
          if (refreshed.ok) {
            receipt = refreshed.receipt;
            source = '既有';
          } else {
            errors.push(`${reviewer}：${refreshed.errors[0]}`);
          }
        }
      } else {
        errors.push(`${reviewer}：${checked.errors[0]}`);
      }
    }
    if (!receipt) {
      records[reviewer] = { valid: false, errors };
      continue;
    }
    ensureDir(join(outDir, reviewer));
    writeFileSync(join(outDir, reviewer, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`);
    records[reviewer] = { valid: true, source, receipt };
  }

  const valid = reviewers.filter((reviewer) => records[reviewer]?.valid);
  const blockingTotal = valid.reduce((sum, reviewer) => sum + records[reviewer].receipt.blocking.length, 0);
  const approvedCount = valid.filter((reviewer) => records[reviewer].receipt.verdict === 'APPROVE' && records[reviewer].receipt.blocking.length === 0).length;
  const approved = valid.length === reviewers.length && approvedCount === reviewers.length;
  const paused = valid.length < reviewers.length;
  const missingReviewers = paused ? reviewers.filter((reviewer) => !records[reviewer]?.valid) : [];
  let pauseState = null;
  if (paused) {
    const reviewerErrors = {};
    const resetAtByReviewer = {};
    for (const reviewer of missingReviewers) {
      const failure = readReviewerFailureForArchive({
        rawDir,
        reviewer,
        prNumber,
        sha,
        expectedRunId: expectedReviewRunId,
        expectedRunAttempt: expectedReviewRunAttempt,
        nowMs,
      });
      reviewerErrors[reviewer] = failure.category;
      if (failure.reset_at_utc) resetAtByReviewer[reviewer] = failure.reset_at_utc;
    }
    pauseState = computeReviewPauseState({
      prNumber,
      headSha: sha,
      reviewEpoch,
      missingReviewers,
      reviewerErrors,
      resetAtByReviewer,
      autoRetryCount,
      config: archiveConfig,
      nowMs,
    });
  }
  const maxRevisions = args['max-revisions'] === undefined ? 1 : Number(args['max-revisions']);
  let canRevise = !paused && !approved && revisionsUsed < maxRevisions && blockingTotal > 0;
  let escalated = !paused && !approved && !canRevise;
  const publishedSha = typeof args['published-sha'] === 'string' ? args['published-sha'].trim() : '';
  const livePr = options.livePr || null;
  const livePrError = options.livePrError || null;
  let headDrifted = false;
  let headDriftReason = '';
  if (canRevise) {
    if (publishedSha && publishedSha !== sha) {
      headDrifted = true;
      headDriftReason = `归档提交（${sha}）与本次 publish 输出（${publishedSha}）不一致`;
    } else if (livePrError) {
      headDrifted = true;
      headDriftReason = `无法读取 PR #${prNumber} 实时状态（${livePrError.message || livePrError}）`;
    } else if (livePr) {
      if (livePr.state !== 'open') {
        headDrifted = true;
        headDriftReason = `PR #${prNumber} 当前状态为 ${livePr.state || '未知'}（非 open）`;
      } else if (livePr.head?.sha !== sha) {
        headDrifted = true;
        headDriftReason = `PR #${prNumber} 实时 head 已漂移为 ${livePr.head?.sha || '未知'}`;
      }
    }
    if (headDrifted) {
      canRevise = false;
      escalated = false;
    }
  }
  const summary = {
    schema: 1,
    action,
    phase,
    builder,
    pr_number: prNumber,
    issue_number: issueNumber,
    checked_out_sha: sha,
    round,
    revisions_used: revisionsUsed,
    review_epoch: reviewEpoch,
    auto_retry_count: autoRetryCount,
    auto_resume_exhausted: Boolean(pauseState?.exhausted),
    reviewers: records,
    valid_count: valid.length,
    blocking_count: blockingTotal,
    approved,
    paused,
    revise: canRevise,
    escalated,
    ...(pauseState ? { pause_state: pauseState.markerPayload } : {}),
    ...(headDrifted ? { head_drifted: true } : {}),
  };
  writeFileSync(args['summary-out'] || join(WORKSPACE(), '.tri-agent/summary.json'), `${JSON.stringify(summary, null, 2)}\n`);

  const archiveStatus = approved ? 'approved' : (paused ? 'paused' : (headDrifted ? 'head_drifted' : (canRevise ? 'revise' : 'escalated')));
  const archiveStateMarker = renderArchiveStateMarker(
    pauseState
      ? pauseState.markerPayload
      : {
        schema: ARCHIVE_STATE_SCHEMA,
        status: archiveStatus,
        pr_number: prNumber,
        head_sha: sha,
        review_epoch: reviewEpoch,
        blocking_count: blockingTotal,
      },
  );

  const headerLines = [
    archiveStateMarker,
    `## 三工具双审汇总（第 ${round} 轮）`,
    '',
    `- 目标提交：\`${sha}\``,
    `- 阶段：${phase === 'design' ? '方案设计' : '代码开发'}`,
    `- Builder：\`${builder}\``,
    `- 自动修订已用：${phase === 'design' ? Math.min(revisionsUsed, maxRevisions) : revisionsUsed}/${maxRevisions}`,
    ...(phase === 'design' && maxRevisions === 2 && revisionsUsed === 3 ? ['- 维护者补修已发布：1/1'] : []),
    '',
    '| Reviewer | 结论 | 阻塞 | 建议 | 来源 |',
    '|---|---|---|---|---|',
  ];
  for (const reviewer of reviewers) {
    const record = records[reviewer];
    if (!record?.valid) {
      headerLines.push(`| ${reviewer} | 未取得有效回执 | — | — | — |`);
    } else {
      const receipt = record.receipt;
      headerLines.push(`| ${reviewer} | ${receipt.verdict} | ${receipt.blocking.length} | ${receipt.suggestions.length} | ${record.source} |`);
    }
  }
  const footerLines = [];
  const invalidReasons = reviewers.flatMap((reviewer) => records[reviewer]?.errors || []);
  if (invalidReasons.length) {
    footerLines.push('', '### 未收齐原因', '');
    for (const reason of invalidReasons) footerLines.push(`- ${reason}`);
  }
  footerLines.push('');
  if (approved) {
    footerLines.push('**双审通过**：两家 Reviewer 均对当前 head_sha 给出 APPROVE 且无阻塞意见。请维护者核对后进行人工合并。');
  } else if (paused) {
    footerLines.push('**暂停**：尚未收齐两位法定 Reviewer 的有效回执，本次不消耗自动修订额度。恢复后执行 `review_pr` 仅补跑缺席或失败方。');
    if (pauseState) {
      const errorDesc = pauseState.markerPayload.missing_reviewers
        .map((r) => `${r}=\`${pauseState.markerPayload.reviewer_errors[r]}\``)
        .join('、');
      footerLines.push(`- 缺失方异常分类：${errorDesc}`);
      if (!pauseState.retryable) {
        footerLines.push(`- **直转人工**：${pauseState.nonRetryableReviewers.join('、')} 属于不可自动重试错误，已停止自动续跑；请排查后由维护者手动执行 \`review_pr\`。`);
      } else if (pauseState.exhausted) {
        footerLines.push(`- **自动续跑已达上限（${pauseState.markerPayload.auto_retry_count}/${pauseState.maxRetries}）**：已停止自动重试并触发去重人工告警；请核查后手动执行 \`review_pr\`。`);
      } else {
        footerLines.push(`- **自动续跑计划（已用 ${pauseState.markerPayload.auto_retry_count}/${pauseState.maxRetries}）**：不早于 \`${pauseState.markerPayload.next_retry_after_utc}\` 由定时巡检自动派发 \`review_pr\` 仅补跑缺失方；维护者随时可手动触发 \`review_pr\`（不受冷却窗限制）。`);
      }
    }
  } else if (headDrifted) {
    footerLines.push(`**已停止自动修订（HEAD 漂移）**：${headDriftReason}，已跳过向旧基线派发自动修订并拒绝生成 \`revision-request.json\`。请核对 PR 当前提交后运行 \`review_pr\`。`);
  } else if (canRevise) {
    footerLines.push(`**自动修订**：存在阻塞意见，将进行第 ${round} 次自动修订。成功推送后计数，并触发新提交的 CI 和两家重新审核。`);
  } else {
    footerLines.push('**停止自动修订**：已达自动修订上限，仍有阻塞意见。请维护者在当前 PR 分支修正后执行 `review_pr`，核对新提交的两项检查。');
    if (phase === 'design' && maxRevisions === 2 && revisionsUsed === 2 && approvedCount > 0) {
      footerLines.push('- **一次设计补修**：若维护者确认所有剩余阻塞属于同一条设计契约，可用当前完整 SHA 和契约说明手动派发 `supplement_design`。新提交仍须通过双审、CI 和合并门禁。');
    }
    if (phase === 'design' && !paused && approvedCount >= 1) {
      footerLines.push(
        `- **收敛止损提示**：当前方案提交已收齐双审有效回执且至少一方给出 \`APPROVE\`；若核实剩余阻塞属实现细节或范围分歧且当前方案方向已收敛，维护者可回复 \`/tri-agent converge ${sha.slice(0, 7)} <理由>\` 放行，并在后续 Code 阶段自动带入未关闭阻塞项逐项核验。`,
      );
    }
  }
  footerLines.push('', `- 关联议题：Relates to #${issueNumber}`, `- 运行：${args['run-url'] || ''}`);

  const commentLimit = Number.isFinite(options.maxCommentChars) && options.maxCommentChars > 0
    ? options.maxCommentChars
    : MAX_PR_COMMENT_CHARS;
  const fixedChars = headerLines.join('\n').length + footerLines.join('\n').length + 4;
  const detailBudget = Math.max(0, commentLimit - fixedChars);

  const blockingItems = valid.flatMap((reviewer) => records[reviewer].receipt.blocking.map((item) => ({ reviewer, ...item })));
  const blockingSection = formatBlockingCommentSection(blockingItems, detailBudget);
  const blockingLen = blockingSection.length ? blockingSection.join('\n').length + 1 : 0;
  const remainingForSuggestions = Math.max(0, detailBudget - blockingLen);

  const suggestionItems = valid.flatMap((reviewer) => (records[reviewer].receipt.suggestions || []).map((item) => ({ reviewer, ...item })));
  const suggestionSection = formatSuggestionsCommentSection(
    suggestionItems,
    options.suggestionsCommentBudget ?? SUGGESTIONS_COMMENT_BUDGET,
    { maxTotalChars: remainingForSuggestions },
  );

  const lines = [...headerLines, ...blockingSection, ...suggestionSection, ...footerLines];
  const comment = `${lines.join('\n')}\n`;
  const safeComment = comment.length > commentLimit
    ? `${comment.slice(0, Math.max(0, commentLimit - 80))}\n\n…（汇总过长已截断；完整回执见 Actions Artifact）\n`
    : comment;
  writeFileSync(args['comment-out'] || join(WORKSPACE(), '.tri-agent/comment.md'), safeComment);

  if (canRevise) {
    const request = {
      pr_number: prNumber,
      issue_number: issueNumber,
      checked_out_sha: sha,
      phase,
      builder,
      revision_number: round,
      blocking: blockingItems,
    };
    writeFileSync(args['revision-out'] || join(WORKSPACE(), '.tri-agent/revision-request.json'), `${JSON.stringify(request, null, 2)}\n`);
  }

  const eventsFile = options.eventsFile ?? args['events-out'] ?? process.env.TRI_AGENT_EVENTS_FILE ?? '';
  if (eventsFile) {
    const triggerType = args['trigger-type'] || null;
    for (const reviewer of reviewers) {
      const record = records[reviewer];
      appendEventBestEffort(eventsFile, {
        event: 'review_archived',
        issue: issueNumber,
        pr: prNumber,
        head_sha: sha,
        phase,
        stage: 'archive',
        actor_type: 'bot',
        builder,
        reviewer,
        trigger_type: triggerType,
        run_id: runId || null,
        run_attempt: runAttempt || null,
        outcome: record?.valid
          ? (record.receipt.verdict === 'APPROVE' ? 'approved' : 'changes_requested')
          : 'partial_receipt',
        detail: {
          round,
          revisions_used: revisionsUsed,
          verdict: record?.valid ? record.receipt.verdict : 'MISSING',
          blocking_count: record?.valid ? record.receipt.blocking.length : null,
          ...(record?.source ? { receipt_source: record.source } : {}),
          job: 'archive',
        },
      });
    }
    const missingReviewers = reviewers.filter((r) => !records[r]?.valid);
    if (approved) {
      appendEventBestEffort(eventsFile, {
        event: 'review_archived',
        issue: issueNumber,
        pr: prNumber,
        head_sha: sha,
        phase,
        stage: 'archive',
        actor_type: 'bot',
        builder,
        reviewer: null,
        trigger_type: triggerType,
        run_id: runId || null,
        run_attempt: runAttempt || null,
        outcome: 'approved',
        detail: { round, revisions_used: revisionsUsed, max_revisions: maxRevisions, valid_count: valid.length, approved_count: approvedCount, blocking_count: blockingTotal, job: 'archive' },
      });
    } else if (paused) {
      appendEventBestEffort(eventsFile, {
        event: 'review_paused',
        issue: issueNumber,
        pr: prNumber,
        head_sha: sha,
        phase,
        stage: 'archive',
        actor_type: 'bot',
        builder,
        reviewer: null,
        trigger_type: triggerType,
        run_id: runId || null,
        run_attempt: runAttempt || null,
        outcome: 'partial_receipt',
        detail: {
          round,
          revisions_used: revisionsUsed,
          valid_count: valid.length,
          missing_reviewers: missingReviewers,
          reviewer_errors: pauseState?.markerPayload.reviewer_errors || {},
          auto_retry_count: autoRetryCount,
          next_retry_after_utc: pauseState?.markerPayload.next_retry_after_utc || null,
          auto_resume_exhausted: Boolean(pauseState?.exhausted),
          pause_reason: 'partial_receipt',
          job: 'archive',
        },
      });
    } else if (headDrifted) {
      appendEventBestEffort(eventsFile, {
        event: 'review_paused',
        issue: issueNumber,
        pr: prNumber,
        head_sha: sha,
        phase,
        stage: 'archive',
        actor_type: 'bot',
        builder,
        reviewer: null,
        trigger_type: triggerType,
        run_id: runId || null,
        run_attempt: runAttempt || null,
        outcome: 'head_drifted',
        detail: { round, revisions_used: revisionsUsed, pause_reason: 'head_drifted', job: 'archive' },
      });
    } else if (canRevise) {
      appendEventBestEffort(eventsFile, {
        event: 'revision_dispatched',
        issue: issueNumber,
        pr: prNumber,
        head_sha: sha,
        phase,
        stage: 'archive',
        actor_type: 'bot',
        builder,
        reviewer: null,
        trigger_type: triggerType,
        run_id: runId || null,
        run_attempt: runAttempt || null,
        outcome: 'revise',
        detail: { round, revisions_used: revisionsUsed, max_revisions: maxRevisions, blocking_count: blockingTotal, revision_number: round, job: 'archive' },
      });
    } else {
      appendEventBestEffort(eventsFile, {
        event: 'review_archived',
        issue: issueNumber,
        pr: prNumber,
        head_sha: sha,
        phase,
        stage: 'archive',
        actor_type: 'bot',
        builder,
        reviewer: null,
        trigger_type: triggerType,
        run_id: runId || null,
        run_attempt: runAttempt || null,
        outcome: 'escalated',
        detail: { round, revisions_used: revisionsUsed, max_revisions: maxRevisions, blocking_count: blockingTotal, job: 'archive' },
      });
    }
  }

  writeGitHubOutput({
    approved: String(approved),
    paused: String(paused),
    revise: String(canRevise),
    escalated: String(escalated),
    head_drifted: String(headDrifted),
    auto_resume_exhausted: String(Boolean(pauseState?.exhausted)),
    valid_count: String(valid.length),
    blocking_count: String(blockingTotal),
  });
  console.log(comment);
}

export async function dispatchReview(args, options = {}) {
  const prNumber = Number(args.pr);
  const sha = String(args.sha || '').trim();
  if (!Number.isInteger(prNumber) || prNumber <= 0 || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('dispatch-review 缺少有效的 --pr / --sha');
  }
  const runId = Number(args['run-id'] || process.env.GITHUB_RUN_ID || 0);
  const runAttempt = Number(args['run-attempt'] || process.env.GITHUB_RUN_ATTEMPT || 1);
  if (!Number.isSafeInteger(runId) || runId <= 0 || !Number.isSafeInteger(runAttempt) || runAttempt <= 0) {
    throw new Error('dispatch-review 缺少有效的 run_id / run_attempt');
  }
  const ciRecheck = Boolean(args['ci-recheck']);
  const isCiFix = Boolean(args['ci-fix']);
  const source = isCiFix ? 'ci-fix' : 'revision';
  const marker = renderUpstreamDispatchMarker({
    upstream_run_id: runId,
    upstream_run_attempt: runAttempt,
    source,
    pr_number: prNumber,
    head_sha: sha,
  });
  const api = options.api || new GitHubApi({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  const intro = isCiFix
    ? `已推送 CI 自动修复提交（\`${sha}\`），正在重新等待精确 head_sha 的外部 CI 结论。`
    : `已推送第 ${args['revision-number'] || 1} 次自动修订（\`${sha}\`）。`;
  const detail = isCiFix
    ? 'CI 转绿后将自动进入两家独立双审；若仍红且仍有本轮额度将继续自修，用尽后硬停交人工。'
    : '正在显式触发两家 Reviewer 对新的 head_sha 重新审核；旧提交上的批准已自动失效。';
  const comment = await api.commentIssue(prNumber, [
    intro,
    '',
    detail,
    '',
    `Relates to #${args.issue || ''}`.trim(),
    '',
    marker,
  ].join('\n'));
  const commentId = Number(comment?.id);
  if (!Number.isSafeInteger(commentId) || commentId <= 0) {
    throw new Error(`PR #${prNumber} 接力评论未返回有效 comment_id，已取消触发 review_pr`);
  }
  await api.dispatchWorkflow('tri-agent-dev.yml', 'main', {
    action: 'review_pr',
    pr_number: String(prNumber),
    upstream_comment_id: String(commentId),
    ...(ciRecheck ? { ci_recheck: 'true' } : {}),
  });
  const eventsFile = options.eventsFile ?? args['events-out'] ?? process.env.TRI_AGENT_EVENTS_FILE ?? '';
  if (eventsFile) {
    appendEventBestEffort(eventsFile, {
      event: isCiFix ? 'ci_fix_dispatched' : 'revision_dispatched',
      issue: Number(args.issue) || null,
      pr: prNumber,
      head_sha: sha,
      phase: args.phase || null,
      stage: isCiFix ? 'ci_fix' : 'revise',
      actor_type: 'bot',
      trigger_type: isCiFix ? 'auto_ci_fix' : 'auto_revision',
      run_id: runId,
      run_attempt: runAttempt,
      outcome: 'dispatched',
      detail: {
        dispatch_source: source,
        ci_recheck: ciRecheck,
        ...(args['revision-number'] ? { revision_number: Number(args['revision-number']) } : {}),
        job: isCiFix ? 'publish-ci-fix' : 'dispatch-review',
      },
    });
  }
  console.log(`已触发 tri-agent-dev review_pr（PR #${prNumber} @ ${sha}，comment_id=${commentId}${ciRecheck ? '，ci_recheck=true' : ''}）`);
}

async function main() {
  const args = parseArgs();
  const command = args._[0];
  if (!command || command === 'help') {
    console.log('用法：tri-agent-control.mjs <prepare|render-prompt|publish|archive|dispatch-review> [参数]');
    return;
  }
  if (command === 'prepare') return prepare(args);
  if (command === 'render-prompt') return renderPrompt(args);
  if (command === 'publish') return publish(args);
  if (command === 'archive') {
    let livePr = null;
    let livePrError = null;
    if (args['verify-head']) {
      try {
        const api = new GitHubApi({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
        livePr = await api.getPull(Number(args.pr));
      } catch (error) {
        livePrError = error;
      }
    }
    return archive(args, { livePr, livePrError });
  }
  if (command === 'dispatch-review') return dispatchReview(args);
  throw new Error(`未知子命令：${command}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`❌ ${error.message}`);
    process.exitCode = 1;
  });
}
