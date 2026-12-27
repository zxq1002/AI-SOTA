#!/usr/bin/env node
/**
 * Code 阶段外部 CI 先行等待、失败分类与有界自修判定（零 npm 依赖）。
 *
 * 仅在 GitHub-hosted Runner 上运行，不执行待审 PR 代码：
 *   wait-ci  等待当前精确 head_sha 的 ci.yml 结论，决定进入双审、进入 CI 自修、静默中止或 Fail-Closed 阻塞。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import {
  CI_CONTEXT,
  GitHubApi,
  appendEventBestEffort,
  appendEventsStepSummaryBestEffort,
  isTransientError,
  parseArgs,
  truncate,
  writeGitHubOutput,
} from './tri-agent-lib.mjs';

export const BOT_COMMIT_NAME = 'tri-agent[bot]';
export const BOT_COMMIT_EMAIL = 'tri-agent[bot]@users.noreply.github.com';
export const MAX_CONSECUTIVE_CI_FIXES = 2;
export const CI_SUMMARY_BUDGET = 4000;
export const DEFAULT_CI_WAIT_TIMEOUT_MS = 20 * 60 * 1000;
export const DEFAULT_CI_POLL_INTERVAL_MS = 15 * 1000;
export const DEFAULT_CI_TRANSIENT_RETRIES = 4;

const SENSITIVE_STEP_RE = /敏感信息扫描|check:sensitive/i;
const FIXABLE_STEP_RE = /单元测试|回归|合并前三大自检|check:pre-merge|跨仓讨论组兼容测试|方案文档专项检查|npm test/i;
const INFRA_STEP_RE = /安装依赖|npm ci|检出|checkout|校验跨仓讨论组凭据|setup-node|解析目标|判定 PR 阶段|读取锁定提交/i;

// 只匹配测试框架的失败标记，成功用例名中的 Fail-Closed、failed 等不是诊断。
const IGNORED_LINE_RE = /^(?:✔|✓|ok \d+\b|﹣|ℹ|at .*node:(?:internal\/|async_hooks\b))/;
const CHECK_FAILURE_RE = /^(?:❌|✗|合并前自检未通过|(?:Design PR )?方案文档检查未通过)/;
const FAILURE_LINE_RE = /^(?:✖(?! failing tests:)|not ok \d+\b|FAIL(?:ED)?(?:\s|:|$)|ERROR:|[\w.]+(?:Error|Exception)\b|##\[error\](?!Process completed))/;
const DETAIL_LINE_RE = /^(?:test at |File ".+", line \d+|actual:|expected:)|(?:^|\s)(?:Command failed|syntax error|EACCES|ENOENT|SQLITE_ERROR|合并前自检失败|测试失败|line \d+:)/i;

const TEST_SKIP_LINE_RE = /(?:\.(?:skip)\s*\(|\{\s*skip\s*:\s*true\b|test\.todo\s*\(|@(?:unittest\.)?skip(?:If|Unless)?\b|@pytest\.mark\.skip\b|self\.skipTest\s*\()/;
const TEST_FILE_RE = /(?:^|\/)test\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$/;

/** 脱敏不可信文本（CI 日志、增量 commit 摘要等），去除控制符、凭据与敏感字段并截断。零外部模块依赖，可独立拷贝运行。 */
export function sanitizeUntrustedText(raw, maxChars = CI_SUMMARY_BUDGET) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : CI_SUMMARY_BUDGET;
  const content = stripVTControlCharacters(raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[私钥已脱敏]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, '[已脱敏]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}\b/g, '[已脱敏]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g, '[已脱敏]')
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/gi, '[含凭据链接已隐藏]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[邮箱已脱敏]')
    .replace(/(?:token|secret|password|passwd|api[_-]?key)\s*[:=]\s*['"]?[^\s'",;]{6,}['"]?/gi, '[敏感字段已脱敏]');
  if (content.length <= limit) return content.trim();
  const suffix = '\n…（超出长度预算已截断）';
  return `${content.slice(0, Math.max(0, limit - suffix.length)).trimEnd()}${suffix}`;
}

/**
 * 唯一机器人提交身份判定：
 * 仅当 author 与 committer 均严格匹配 tri-agent[bot] 固定身份时返回 true；
 * 提交信息中的 Tri-Agent-* trailer 单独不得作为依据。
 */
export function isBotCommit(commit) {
  const c = commit?.commit || commit;
  if (!c || typeof c !== 'object') return false;
  const authorName = String(c.author?.name || '').trim();
  const authorEmail = String(c.author?.email || '').trim().toLowerCase();
  const committerName = String(c.committer?.name || '').trim();
  const committerEmail = String(c.committer?.email || '').trim().toLowerCase();
  return authorName === BOT_COMMIT_NAME
    && authorEmail === BOT_COMMIT_EMAIL
    && committerName === BOT_COMMIT_NAME
    && committerEmail === BOT_COMMIT_EMAIL;
}

/** 在已核实机器人身份的前提下，判定该提交是否为 CI 自修提交。 */
export function isCiFixCommit(commit) {
  if (!isBotCommit(commit)) return false;
  const message = String(commit?.commit?.message ?? commit?.message ?? '').trimEnd();
  return /(?:^|\n)Tri-Agent-Action:[ \t]+ci-fix(?:[ \t]*$|\n)/.test(message);
}

/**
 * 统计自上次非 CI 自修提交以来的连续 CI 自修次数。
 * commits 按从新到旧（HEAD 优先）排列；遇到任一非 CI 自修提交（初始构建、业务修订、人工提交）立即停止计数。
 */
export function countConsecutiveCiFixes(commitsNewestFirst) {
  if (!Array.isArray(commitsNewestFirst) || !commitsNewestFirst.length) return 0;
  let count = 0;
  for (const commit of commitsNewestFirst) {
    if (isCiFixCommit(commit)) count += 1;
    else break;
  }
  return count;
}

/**
 * 反作弊确定性硬校验（仅用于 CI 自修补丁）：
 * 1. 禁止删除已有 test/ 文件或测试文件；
 * 2. 禁止增量 diff 新增 .skip( / skip: true / test.todo( / @unittest.skip / @pytest.mark.skip / skipTest(。
 */
export function validateCiFixAntiCheat(stagedChanges, diffText = '') {
  const errors = [];
  for (const change of Array.isArray(stagedChanges) ? stagedChanges : []) {
    if (change?.status === 'D' && TEST_FILE_RE.test(String(change.path || ''))) {
      errors.push(`CI 自修禁止删除已有测试文件：${change.path}`);
    }
  }
  const lines = String(diffText || '').split(/\r?\n/);
  let currentFile = '';
  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const added = line.slice(1);
    if (TEST_FILE_RE.test(currentFile) && TEST_SKIP_LINE_RE.test(added)) {
      errors.push(`CI 自修禁止在测试中新增跳过标记（${currentFile}）：${truncate(added, 100)}`);
    }
  }
  return errors;
}

/** 从 target_url 提取 GitHub Actions run_id。 */
export function extractRunIdFromUrl(url) {
  const m = /\/actions\/runs\/(\d+)/.exec(String(url || ''));
  return m ? Number(m[1]) : null;
}

/**
 * 分类 CI 失败：
 * - sensitive_failed：敏感信息扫描失败（硬停不自修）
 * - fixable_code_failure：代码/测试/合并前自检/跨仓测试失败（允许自修）
 * - non_fixable_infra_or_unknown：依赖/凭据/环境/取消/未知失败（硬停不自修）
 */
export function classifyCiFailure({ jobs = [], logsByJob = {} } = {}) {
  const failedJobs = (Array.isArray(jobs) ? jobs : []).filter(
    (job) => job && ['failure', 'timed_out', 'cancelled'].includes(job.conclusion) && job.name !== 'report-status',
  );
  if (!failedJobs.length) {
    return { category: 'non_fixable_infra_or_unknown', reason: '未定位到具体失败 Job（可能为未知或基础设施异常）', failedJobs: [] };
  }

  let hasFixable = false;
  let hasInfra = false;
  const infraNames = [];
  const fixableNames = [];

  for (const job of failedJobs) {
    const steps = Array.isArray(job.steps) ? job.steps : [];
    const failedSteps = steps.filter((s) => s && ['failure', 'timed_out', 'cancelled'].includes(s.conclusion));

    for (const step of failedSteps) {
      const name = String(step.name || '');
      if (SENSITIVE_STEP_RE.test(name)) {
        return {
          category: 'sensitive_failed',
          reason: `敏感信息扫描失败（${job.name} / ${name}），禁止自动自修`,
          failedJobs,
        };
      }
      if (INFRA_STEP_RE.test(name)) {
        hasInfra = true;
        infraNames.push(`${job.name}/${name}`);
      } else if (FIXABLE_STEP_RE.test(name)) {
        hasFixable = true;
        fixableNames.push(`${job.name}/${name}`);
      }
    }
  }

  if (hasInfra) {
    return {
      category: 'non_fixable_infra_or_unknown',
      reason: `基础设施/依赖/凭据步骤失败（${infraNames.join('、')}），禁止自动自修`,
      failedJobs,
    };
  }
  if (hasFixable) {
    return {
      category: 'fixable_code_failure',
      reason: `代码/测试/自检失败（${fixableNames.join('、')}）`,
      failedJobs,
    };
  }
  return {
    category: 'non_fixable_infra_or_unknown',
    reason: `未能确认可自修代码失败（失败 Job：${failedJobs.map((j) => j.name).join('、')}）`,
    failedJobs,
  };
}

/**
 * 提取脱敏、定长截断的 CI 失败摘要：
 * 保证包含失败 Job 名、失败步骤名以及失败用例名或首个关键错误行，且严格不超过 maxChars。
 */
export function extractCiFailureSummary({
  runId = null,
  runUrl = '',
  sha = '',
  jobs = [],
  logsByJob = {},
  maxChars = CI_SUMMARY_BUDGET,
} = {}) {
  const failedJobs = (Array.isArray(jobs) ? jobs : []).filter(
    (job) => job && ['failure', 'timed_out', 'cancelled'].includes(job.conclusion) && job.name !== 'report-status',
  );
  const parts = [
    `CI 失败摘要（不可信日志提取，SHA: ${String(sha || '').slice(0, 12) || '未知'}${runId ? `，Run #${runId}` : ''}）`,
  ];
  if (runUrl) parts.push(`- 运行链接：${runUrl}`);

  const seen = new Set();
  const lineBudget = 12;
  for (const job of failedJobs) {
    const failedSteps = (Array.isArray(job.steps) ? job.steps : [])
      .filter((s) => s && ['failure', 'timed_out', 'cancelled'].includes(s.conclusion))
      .map((s) => s.name);
    parts.push(`- 失败 Job：${job.name}${failedSteps.length ? `（失败步骤：${failedSteps.join('、')}）` : ''}`);

    const rawLog = String(logsByJob[job.id] ?? logsByJob[job.name] ?? '');
    if (rawLog) {
      // 先整段脱敏，避免筛选或截断拆开多行敏感内容。
      const cleaned = stripVTControlCharacters(rawLog).replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z[ \t]*/gm, '');
      const lines = sanitizeUntrustedText(cleaned, Number.MAX_SAFE_INTEGER)
        .split('\n').map((line) => line.trim()).filter((line) => line && !IGNORED_LINE_RE.test(line));
      const checks = [], failures = [], details = [], frames = [];
      for (const [i, line] of lines.entries()) {
        if (CHECK_FAILURE_RE.test(line)) {
          checks.push(line);
          if (/合并前自检未通过[：:]$/.test(line) && lines[i + 1]) checks.push(lines[i + 1]);
        } else if (FAILURE_LINE_RE.test(line)) failures.push(line);
        else if (DETAIL_LINE_RE.test(line)) details.push(line);
        else if (/^at .*:\d+:\d+\)?$/.test(line)) frames.push(line);
      }
      // 自检结论优先。用例和断言轮流取，普通栈帧只占剩余位置。
      const matches = [...checks];
      for (let i = 0; i < Math.max(failures.length, details.length); i++) {
        if (failures[i]) matches.push(failures[i]);
        if (details[i]) matches.push(details[i]);
      }
      const candidates = matches.concat(frames);
      const selected = [];
      for (const line of candidates.length ? candidates : lines.slice(-8)) {
        const key = line.replace(/ \(\d+(?:\.\d+)?ms\)$/, '');
        if (seen.has(key)) continue;
        seen.add(key);
        selected.push(truncate(line, 240));
        if (selected.length >= lineBudget) break;
      }
      if (selected.length) {
        parts.push(candidates.length ? '  关键错误行：' : '  日志尾部：');
        for (const line of selected) parts.push('  > ' + line);
      } else if (candidates.length) {
        parts.push('  错误行与前述任务重复。');
      }
    }
  }

  return sanitizeUntrustedText(parts.join('\n'), maxChars);
}

/** 格式化传入 review-code.md 的 CI_STATUS 摘要（至少包含精确 head_sha 与 ci.yml 运行链接）。 */
export function formatCiStatusSummary(ciStatus) {
  if (!ciStatus || typeof ciStatus !== 'object' || !ciStatus.sha) return '（无）';
  const lines = [
    `- 状态：\`${ciStatus.state || 'success'}\``,
    `- 精确提交 SHA：\`${ciStatus.sha}\``,
  ];
  if (ciStatus.run_url) lines.push(`- ci.yml 运行链接：${ciStatus.run_url}`);
  if (ciStatus.description) lines.push(`- 说明：${ciStatus.description}`);
  return lines.join('\n');
}

async function fetchLatestCiRunForSha(api, sha) {
  const runs = await api.listWorkflowRunsForSha('ci.yml', sha);
  if (!runs.length) return null;
  return [...runs].sort((a, b) => Number(b.id || 0) - Number(a.id || 0))[0];
}

async function collectFailureDetails(api, sha, targetUrl) {
  let runId = extractRunIdFromUrl(targetUrl);
  let runUrl = targetUrl || '';
  if (!runId) {
    const run = await fetchLatestCiRunForSha(api, sha).catch(() => null);
    if (run?.id) {
      runId = run.id;
      runUrl = run.html_url || runUrl;
    }
  }
  let jobs = [];
  const logsByJob = {};
  if (runId) {
    jobs = await api.listWorkflowRunJobs(runId).catch(() => []);
    const failedJobs = jobs.filter((j) => j && ['failure', 'timed_out', 'cancelled'].includes(j.conclusion) && j.name !== 'report-status');
    for (const job of failedJobs.slice(0, 3)) {
      try {
        logsByJob[job.id] = await api.downloadJobLogs(job.id);
      } catch {
        // 日志拉取失败时退回仅按步骤名分类
      }
    }
  }
  const classification = classifyCiFailure({ jobs, logsByJob });
  const summary = extractCiFailureSummary({ runId, runUrl, sha, jobs, logsByJob });
  return { runId, runUrl, jobs, logsByJob, classification, summary };
}

async function readHeadAndConsecutiveCiFixes(api, prNumber, sha) {
  const rows = await api.listPullCommits(prNumber).catch(() => null);
  if (!Array.isArray(rows) || !rows.length) {
    return { headCommit: null, consecutiveCiFixes: 0 };
  }
  const bySha = new Map(rows.filter((r) => r?.sha).map((r) => [r.sha, r]));
  if (!bySha.has(sha)) {
    return { headCommit: null, consecutiveCiFixes: 0 };
  }
  const chain = [];
  const visited = new Set();
  let cur = sha;
  while (cur && bySha.has(cur) && !visited.has(cur)) {
    visited.add(cur);
    const row = bySha.get(cur);
    chain.push(row);
    cur = Array.isArray(row.parents) && row.parents[0]?.sha ? row.parents[0].sha : '';
  }
  return {
    headCommit: chain[0] || null,
    consecutiveCiFixes: countConsecutiveCiFixes(chain),
  };
}

/** 先查已有 PR 评论中是否已存在指定 marker，避免同一红灯 SHA 重复刷屏。 */
export async function commentOnce(api, prNumber, marker, body) {
  const comments = await api.listIssueComments(prNumber).catch(() => null);
  if (Array.isArray(comments) && comments.some((c) => String(c?.body || '').startsWith(`${marker}\n`))) {
    return false;
  }
  await api.commentIssue(prNumber, `${marker}\n${body}`);
  return true;
}

/**
 * Code 阶段等待精确 head_sha 的外部 CI 结论并裁决下一步：
 * - decision = 'proceed_review'：CI 通过，允许进入双审
 * - decision = 'ci_fix'：自动发布链 + 机器人提交 + 可自修失败 + 连续次数 < 2，进入 CI 自修
 * - decision = 'superseded'：等待期间 PR head_sha 前进，静默非失败态中止
 * - decision = 'blocked'：Fail-Closed 阻塞（跳过双审，不产汇总、不刷门禁）
 */
export async function waitForCodeCi({
  api,
  prNumber,
  sha,
  entry = 'manual_review', // 'auto_publish' | 'manual_review'
  fullReview = false,
  timeoutMs = DEFAULT_CI_WAIT_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_CI_POLL_INTERVAL_MS,
  maxTransientErrors = DEFAULT_CI_TRANSIENT_RETRIES,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  const deadline = now() + Math.max(0, Number(timeoutMs) || 0);
  const startedMs = now();
  let transientErrors = 0;

  while (true) {
    let pr;
    let ciStatus;
    let latestRun = null;
    try {
      pr = await api.getPull(prNumber);
      if (pr?.head?.sha && pr.head.sha !== sha) {
        return {
          decision: 'superseded',
          reason: `等待 CI 期间 PR #${prNumber} 的 head 已前进为 ${pr.head.sha.slice(0, 7)}，静默中止旧 SHA 等待`,
          sha,
          new_sha: pr.head.sha,
        };
      }
      ciStatus = await api.getLatestCommitStatus(sha, CI_CONTEXT);
      if (!ciStatus || (ciStatus.state !== 'success' && ciStatus.state !== 'failure')) {
        latestRun = await fetchLatestCiRunForSha(api, sha);
      }
      transientErrors = 0;
    } catch (error) {
      transientErrors += 1;
      if (!isTransientError(error) || transientErrors >= maxTransientErrors || now() >= deadline) {
        return {
          decision: 'blocked',
          alert_kind: 'ci_wait_failed',
          reason: `查询 PR #${prNumber}（${sha.slice(0, 7)}）CI 状态失败：${error.message}`,
          sha,
        };
      }
      if (pollIntervalMs > 0) await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())));
      continue;
    }

    // 1. 精确 SHA 的 CI 已通过
    if (ciStatus?.state === 'success') {
      const runUrl = ciStatus.target_url || latestRun?.html_url || '';
      const ciRunId = extractRunIdFromUrl(runUrl) || latestRun?.id || null;
      return {
        decision: 'proceed_review',
        sha,
        ci_run_id: ciRunId,
        duration_ms: Math.max(0, now() - startedMs),
        ci_status: {
          sha,
          state: 'success',
          ci_run_id: ciRunId,
          run_url: runUrl,
          description: ciStatus.description || 'CI 通过',
        },
      };
    }

    // 2. 精确 SHA 的 CI 运行被取消 → 统一 Fail-Closed（先复核 head 是否已前进）
    if (latestRun?.status === 'completed' && latestRun?.conclusion === 'cancelled') {
      const recheckPr = await api.getPull(prNumber).catch(() => pr);
      if (recheckPr?.head?.sha && recheckPr.head.sha !== sha) {
        return {
          decision: 'superseded',
          reason: `CI 取消且 PR #${prNumber} 的 head 已前进为 ${recheckPr.head.sha.slice(0, 7)}，静默中止旧 SHA 等待`,
          sha,
          new_sha: recheckPr.head.sha,
          ci_run_id: extractRunIdFromUrl(latestRun.html_url || '') || latestRun?.id || null,
          duration_ms: Math.max(0, now() - startedMs),
        };
      }
      return {
        decision: 'blocked',
        alert_kind: 'ci_wait_failed',
        reason: `PR #${prNumber}（${sha.slice(0, 7)}）的 CI 运行已被取消，请重跑 CI 后再执行 review_pr`,
        run_url: latestRun.html_url || '',
        ci_run_id: extractRunIdFromUrl(latestRun.html_url || '') || latestRun?.id || null,
        duration_ms: Math.max(0, now() - startedMs),
        sha,
      };
    }

    // 3. 精确 SHA 的 CI 失败（Commit Status failure 或 ci.yml completed+failure）
    if (ciStatus?.state === 'failure' || (latestRun?.status === 'completed' && latestRun?.conclusion === 'failure')) {
      const targetUrl = ciStatus?.target_url || latestRun?.html_url || '';
      const details = await collectFailureDetails(api, sha, targetUrl);
      const { headCommit, consecutiveCiFixes } = await readHeadAndConsecutiveCiFixes(api, prNumber, sha);
      const botCommit = isBotCommit(headCommit);
      const ciRunId = details.runId || extractRunIdFromUrl(details.runUrl) || latestRun?.id || null;
      const durationMs = Math.max(0, now() - startedMs);

      // 维护者手动触发的 review_pr（含 full_review）一律直接拦截提示，不反向触发自动自修。
      if (entry !== 'auto_publish' || fullReview) {
        return {
          decision: 'blocked',
          alert_kind: null,
          post_hint: true,
          hint_message: `当前提交 \`${sha.slice(0, 7)}\` 的 CI 未通过（${details.classification.reason}），已跳过双审。请先修复 CI 至绿灯后再重新触发 \`review_pr\`。${details.runUrl ? ` [CI 运行记录](${details.runUrl})` : ''}`,
          reason: `手动 review_pr 遇红 CI，已拦截双审（${details.classification.reason}）`,
          category: details.classification.category,
          is_bot_commit: botCommit,
          consecutive_ci_fixes: consecutiveCiFixes,
          run_url: details.runUrl,
          ci_run_id: ciRunId,
          duration_ms: durationMs,
          sha,
        };
      }

      // 自动发布链：提交身份或提交链无法核实时统一 Fail-Closed 阻塞并告警，不误判为人工提交、不突破连续上限。
      if (!headCommit) {
        return {
          decision: 'blocked',
          alert_kind: 'ci_wait_failed',
          reason: `无法核实当前提交 \`${sha.slice(0, 7)}\` 的提交身份或提交链，已按 Fail-Closed 阻塞并跳过双审`,
          category: details.classification.category,
          is_bot_commit: null,
          consecutive_ci_fixes: consecutiveCiFixes,
          run_url: details.runUrl,
          ci_run_id: ciRunId,
          duration_ms: durationMs,
          sha,
        };
      }

      // 自动发布链：非机器人提交（人工提交）绝不自动修改分支。
      if (!botCommit) {
        return {
          decision: 'blocked',
          alert_kind: null,
          post_hint: true,
          hint_message: `当前提交 \`${sha.slice(0, 7)}\` 为维护者人工提交且 CI 未通过，已跳过双审且不会自动修改人工分支。请人工修复 CI 后再运行 \`review_pr\`。${details.runUrl ? ` [CI 运行记录](${details.runUrl})` : ''}`,
          reason: '当前 head 为人工提交且 CI 失败，已跳过双审并保留人工分支',
          category: details.classification.category,
          is_bot_commit: false,
          consecutive_ci_fixes: consecutiveCiFixes,
          run_url: details.runUrl,
          ci_run_id: ciRunId,
          duration_ms: durationMs,
          sha,
        };
      }

      // 不可自修失败类别（敏感信息扫描失败 / 基础设施 / 未知）→ 硬停并告警。
      if (details.classification.category !== 'fixable_code_failure') {
        const alertKind = details.classification.category === 'sensitive_failed' ? 'ci_sensitive_failed' : 'ci_non_fixable_failed';
        return {
          decision: 'blocked',
          alert_kind: alertKind,
          reason: details.classification.reason,
          category: details.classification.category,
          is_bot_commit: true,
          consecutive_ci_fixes: consecutiveCiFixes,
          run_url: details.runUrl,
          ci_run_id: ciRunId,
          duration_ms: durationMs,
          sha,
        };
      }

      // 本轮连续 CI 自修额度已用尽（>= 2）→ 硬停并告警。
      if (consecutiveCiFixes >= MAX_CONSECUTIVE_CI_FIXES) {
        return {
          decision: 'blocked',
          alert_kind: 'ci_fix_exhausted',
          reason: `本轮连续 CI 自修已达上限（${consecutiveCiFixes}/${MAX_CONSECUTIVE_CI_FIXES}）且 CI 仍失败，已停止自修并交由维护者处理`,
          category: details.classification.category,
          is_bot_commit: true,
          consecutive_ci_fixes: consecutiveCiFixes,
          run_url: details.runUrl,
          ci_run_id: ciRunId,
          duration_ms: durationMs,
          sha,
        };
      }

      // 满足全部自修条件 → 进入 CI 自修
      return {
        decision: 'ci_fix',
        ci_fix_number: consecutiveCiFixes + 1,
        max_ci_fixes: MAX_CONSECUTIVE_CI_FIXES,
        category: details.classification.category,
        reason: details.classification.reason,
        summary: details.summary,
        run_url: details.runUrl,
        ci_run_id: ciRunId,
        duration_ms: durationMs,
        sha,
      };
    }

    // 4. 仍在运行/排队中，检查是否超过总超时窗口
    if (now() >= deadline) {
      return {
        decision: 'blocked',
        alert_kind: 'ci_wait_failed',
        reason: `等待 PR #${prNumber}（${sha.slice(0, 7)}）CI 结论超时，已 Fail-Closed 阻塞并跳过双审`,
        run_url: latestRun?.html_url || '',
        ci_run_id: extractRunIdFromUrl(latestRun?.html_url || '') || latestRun?.id || null,
        duration_ms: Math.max(0, now() - startedMs),
        sha,
      };
    }
    if (pollIntervalMs > 0) {
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())));
    }
  }
}

async function main() {
  const args = parseArgs();
  const command = args._[0];
  if (command !== 'wait-ci') {
    throw new Error(`未知子命令：${command || '(空)'}`);
  }
  const prNumber = Number(args.pr);
  const sha = String(args.sha || '').trim();
  const entry = args.entry === 'auto_publish' ? 'auto_publish' : 'manual_review';
  const fullReview = String(args['full-review'] || '') === 'true';
  if (!Number.isInteger(prNumber) || prNumber <= 0 || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('wait-ci 缺少有效 --pr / --sha');
  }
  const api = new GitHubApi({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  const timeoutMs = Number(process.env.TRI_AGENT_CI_WAIT_TIMEOUT_MS || DEFAULT_CI_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Number(process.env.TRI_AGENT_CI_POLL_INTERVAL_MS || DEFAULT_CI_POLL_INTERVAL_MS);

  const result = await waitForCodeCi({ api, prNumber, sha, entry, fullReview, timeoutMs, pollIntervalMs });
  const eventsFile = args['events-out'] || process.env.TRI_AGENT_EVENTS_FILE || '';
  if (eventsFile) {
    const issueNum = Number(args.issue) || null;
    const builder = args.builder || null;
    const triggerType = args['trigger-type'] || (entry === 'auto_publish' ? 'auto_publish' : 'manual_review_pr');
    const ciRunId = result.ci_run_id || result.ci_status?.ci_run_id || extractRunIdFromUrl(result.run_url || result.ci_status?.run_url || '');
    appendEventBestEffort(eventsFile, {
      event: 'ci_wait_completed',
      issue: issueNum,
      pr: prNumber,
      head_sha: sha,
      phase: 'code',
      stage: 'ci_wait',
      actor_type: 'bot',
      builder,
      trigger_type: triggerType,
      ci_run_id: ciRunId,
      duration_ms: result.duration_ms ?? null,
      outcome: result.decision,
      detail: {
        decision: result.decision,
        ci_category: result.category ?? null,
        alert_kind: result.alert_kind ?? null,
        ci_fix_number: result.ci_fix_number ?? null,
        is_bot_commit: typeof result.is_bot_commit === 'boolean' ? result.is_bot_commit : null,
        job: 'wait-ci',
      },
    });
    if (result.decision === 'blocked' && result.is_bot_commit === false) {
      appendEventBestEffort(eventsFile, {
        event: 'human_intervention',
        issue: issueNum,
        pr: prNumber,
        head_sha: sha,
        phase: 'code',
        stage: 'ci_wait',
        actor_type: 'human',
        builder,
        trigger_type: 'manual_push',
        ci_run_id: ciRunId,
        outcome: 'recorded',
        detail: {
          intervention_kind: 'manual_push',
          is_bot_commit: false,
          job: 'wait-ci',
        },
      });
    }
    if (result.decision === 'ci_fix') {
      appendEventBestEffort(eventsFile, {
        event: 'ci_fix_dispatched',
        issue: issueNum,
        pr: prNumber,
        head_sha: sha,
        phase: 'code',
        stage: 'ci_fix',
        actor_type: 'bot',
        builder,
        trigger_type: 'auto_ci_fix',
        ci_run_id: ciRunId,
        outcome: 'ci_fix',
        detail: {
          ci_fix_number: result.ci_fix_number,
          max_ci_fixes: result.max_ci_fixes,
          ci_category: result.category ?? null,
          job: 'wait-ci',
        },
      });
    }
    appendEventsStepSummaryBestEffort(eventsFile, { title: 'CI 等待事件摘要' });
  }

  if (result.decision === 'proceed_review' && args['ci-status-out']) {
    mkdirSync(dirname(args['ci-status-out']), { recursive: true });
    writeFileSync(args['ci-status-out'], `${JSON.stringify(result.ci_status, null, 2)}\n`);
  }
  if (result.decision === 'ci_fix' && args['ci-fix-out']) {
    mkdirSync(dirname(args['ci-fix-out']), { recursive: true });
    writeFileSync(args['ci-fix-out'], `${JSON.stringify({
      pr_number: prNumber,
      checked_out_sha: sha,
      ci_fix_number: result.ci_fix_number,
      max_ci_fixes: result.max_ci_fixes,
      category: result.category,
      run_url: result.run_url,
      summary: result.summary,
    }, null, 2)}\n`);
    await commentOnce(
      api,
      prNumber,
      `<!-- tri-agent-ci-fix:${sha}:${result.ci_fix_number} -->`,
      `当前提交 \`${sha.slice(0, 7)}\` CI 未通过（${result.reason}），已跳过双审并启动本轮第 ${result.ci_fix_number}/${result.max_ci_fixes} 次 CI 自动修复（不消耗评审修订额度）。${result.run_url ? ` [CI 运行记录](${result.run_url})` : ''}`,
    );
  }
  if (result.decision === 'blocked' && result.post_hint && result.hint_message) {
    await commentOnce(api, prNumber, `<!-- tri-agent-ci-blocked:${sha} -->`, result.hint_message);
  }

  writeGitHubOutput({
    decision: result.decision,
    alert_kind: result.alert_kind || '',
    ci_fix_number: result.ci_fix_number ? String(result.ci_fix_number) : '',
    reason: result.reason || '',
  });
  console.log(JSON.stringify(result, null, 2));

  // 仅 Fail-Closed 阻塞（且需告警/失败态）以非零退出；head 前进静默中止必须为非失败态（exit 0）。
  if (result.decision === 'blocked' && result.alert_kind) {
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`❌ ${error.message}`);
    process.exitCode = 1;
  });
}
