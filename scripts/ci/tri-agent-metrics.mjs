#!/usr/bin/env node
/**
 * 三工具自动化研发流水线离线效能聚合脚本（纯 Node.js 标准库，零 npm 依赖）。
 *
 * 读取本地归档的 schema: 1 JSONL 事件目录/文件与可选 GitHub 元数据 JSON
 * （issues / pulls / workflow_runs / deployments），输出：
 *   1. Builder 本地自测成本与缺陷前移直接观测指标（归因留作复盘分析）；
 *   2. 暂停等待 / 派发排队 / 实际执行耗时拆解；
 *   3. 人工介入分类与合入方式分布交叉表；
 *   4. 立项 → 首次派发 → 最终提交双批准 → 合入 → 部署验收 → 关单各段中位/P90 耗时。
 *
 * 定期归档提示（GitHub Actions Artifact 默认保留 90 天）：
 *   gh api --paginate repos/<owner>/<repo>/actions/artifacts \
 *     --jq '.artifacts[] | select(.name | startswith("tri-agent-events-")) | [.id, .name] | @tsv'
 *   gh run download <run_id> -p 'tri-agent-events-*' -D ./metrics-archive/<YYYY-MM>
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AGENTS,
  EVENT_SCHEMA,
  SELFTEST_OP_KEYS,
  parseArgs,
  validateEvent,
} from './tri-agent-lib.mjs';

function parseMs(iso) {
  if (typeof iso !== 'string' || !iso.trim()) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function diffMs(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const d = endMs - startMs;
  return d >= 0 ? Math.round(d) : null;
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
}

function collectJsonlFiles(dir) {
  const out = [];
  if (!dir || !existsSync(dir)) return out;
  const walk = (current) => {
    const entries = readdirSync(current).sort();
    for (const entry of entries) {
      const full = join(current, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && entry.endsWith('.jsonl')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/**
 * 从目录与/或文件列表加载 schema: 1 JSONL 事件。
 */
export function loadEventsFromPaths({ dir = '', files = [] } = {}) {
  const targets = [
    ...(dir ? collectJsonlFiles(dir) : []),
    ...files.filter((f) => f && existsSync(f)),
  ];
  const uniqueTargets = [...new Set(targets)];
  const events = [];
  let rawLines = 0;
  let invalidLines = 0;
  for (const file of uniqueTargets) {
    const text = readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      rawLines += 1;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || parsed.schema !== EVENT_SCHEMA) {
          invalidLines += 1;
          continue;
        }
        const checked = validateEvent(parsed);
        if (!checked.ok) {
          invalidLines += 1;
          continue;
        }
        events.push(checked.event);
      } catch {
        invalidLines += 1;
      }
    }
  }
  return { events, files: uniqueTargets, raw_lines: rawLines, invalid_lines: invalidLines };
}

/**
 * 1. 重复导入去重（按规范化 JSON）；
 * 2. 工作流重跑取舍：按 (run_id, detail.job) 分组，仅保留该 Job 最高 run_attempt
 *    下的全部事件，避免重跑单个 Job 时保留旧尝试的失败/成功记录，同时保留同 Run
 *    下其他未重跑 Job 的有效结果与最新尝试内的全部 PR/Issue 明细。
 *    对缺少 detail.job 的历史事件回退至稳定维度分组（deploy_accepted 按 Run 归并）。
 */
export function deduplicateAndResolveReruns(events) {
  const seen = new Set();
  const deduped = [];
  let duplicateEventsDropped = 0;
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== 'object') continue;
    const key = canonicalize(ev);
    if (seen.has(key)) {
      duplicateEventsDropped += 1;
      continue;
    }
    seen.add(key);
    deduped.push(ev);
  }

  const maxAttemptByKey = new Map();
  const rerunRunIds = new Set();
  const groupKey = (ev) => {
    if (!Number.isSafeInteger(ev.run_id) || ev.run_id <= 0) return null;
    const job = typeof ev.detail?.job === 'string' ? ev.detail.job.trim() : '';
    if (job) return `${ev.run_id}|job:${job}`;
    if (ev.event === 'deploy_accepted') return `${ev.run_id}|fallback:deploy_verify`;
    return [
      ev.run_id,
      'fallback',
      ev.stage || '',
      ev.event || '',
      ev.reviewer || '',
    ].join('|');
  };

  for (const ev of deduped) {
    const gk = groupKey(ev);
    if (!gk) continue;
    const attempt = Number.isSafeInteger(ev.run_attempt) && ev.run_attempt > 0 ? ev.run_attempt : 1;
    const prev = maxAttemptByKey.get(gk);
    if (prev === undefined) {
      maxAttemptByKey.set(gk, attempt);
    } else if (prev !== attempt) {
      rerunRunIds.add(ev.run_id);
      if (attempt > prev) maxAttemptByKey.set(gk, attempt);
    }
  }

  const effective = [];
  let supersededRerunEvents = 0;
  for (const ev of deduped) {
    const gk = groupKey(ev);
    if (!gk) {
      effective.push(ev);
      continue;
    }
    const attempt = Number.isSafeInteger(ev.run_attempt) && ev.run_attempt > 0 ? ev.run_attempt : 1;
    if (attempt < maxAttemptByKey.get(gk)) {
      supersededRerunEvents += 1;
      continue;
    }
    effective.push(ev);
  }

  effective.sort((a, b) => {
    const ta = parseMs(a.ts_utc) ?? 0;
    const tb = parseMs(b.ts_utc) ?? 0;
    if (ta !== tb) return ta - tb;
    return canonicalize(a).localeCompare(canonicalize(b));
  });

  return {
    effective,
    duplicate_events_dropped: duplicateEventsDropped,
    superseded_rerun_events: supersededRerunEvents,
    rerun_run_ids: [...rerunRunIds].sort((a, b) => a - b),
  };
}

/**
 * 计算非负有限数值集合的中位数与 P90（nearest-rank）。
 * 空集合返回 null，绝不把缺失值按 0 参与计算。
 */
export function computePercentiles(values) {
  const clean = (Array.isArray(values) ? values : [])
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  const n = clean.length;
  if (!n) return { count: 0, total_ms: null, median_ms: null, p90_ms: null };
  const total = clean.reduce((s, v) => s + v, 0);
  const mid = Math.floor(n / 2);
  const median = n % 2 === 1 ? clean[mid] : Math.round((clean[mid - 1] + clean[mid]) / 2);
  const p90Idx = Math.min(n - 1, Math.max(0, Math.ceil(0.9 * n) - 1));
  return { count: n, total_ms: Math.round(total), median_ms: Math.round(median), p90_ms: Math.round(clean[p90Idx]) };
}

export function summarizeDuration(values, missingCount = 0) {
  const stats = computePercentiles(values);
  return {
    count: stats.count,
    missing_count: missingCount,
    total_ms: stats.total_ms,
    median_ms: stats.median_ms,
    p90_ms: stats.p90_ms,
  };
}

function emptyOpBucket() {
  return { calls: 0, pass: 0, test_failed: 0, busy: 0, other: 0, duration_ms: 0, queue_wait_ms: null };
}

function extractIssueFromPrBody(pr) {
  const body = String(pr?.body || '');
  const m = body.match(/<!--\s*tri-agent-managed\s*\r?\n([\s\S]*?)-->/);
  if (m) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (Number.isSafeInteger(parsed?.issue_number) && parsed.issue_number > 0) return parsed.issue_number;
    } catch {
      // 忽略无效标记。
    }
  }
  const ref = body.match(/\bRelates to\s+#([1-9]\d*)\b/i);
  return ref ? Number(ref[1]) : null;
}

function extractPhaseFromPr(pr) {
  const body = String(pr?.body || '');
  const m = body.match(/<!--\s*tri-agent-managed\s*\r?\n([\s\S]*?)-->/);
  if (m) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (parsed?.phase === 'design' || parsed?.phase === 'code') return parsed.phase;
    } catch {
      // 忽略。
    }
  }
  const ref = String(pr?.head?.ref || pr?.head_ref || '');
  if (/^design\/issue-\d+/.test(ref)) return 'design';
  if (/^(?:feat|fix)\/issue-\d+/.test(ref)) return 'code';
  return null;
}

function minTime(a, b) {
  if (a === null || a === undefined) return b ?? null;
  if (b === null || b === undefined) return a;
  return Math.min(a, b);
}

function maxTime(a, b) {
  if (a === null || a === undefined) return b ?? null;
  if (b === null || b === undefined) return a;
  return Math.max(a, b);
}

/**
 * 统一聚合 JSONL 事件与可选 GitHub 元数据。
 */
export function aggregateMetrics({ events = [], metadata = {}, invalidLines = 0 } = {}) {
  const rawEvents = Array.isArray(events) ? events.length : 0;
  const {
    effective,
    duplicate_events_dropped: duplicateEventsDropped,
    superseded_rerun_events: supersededRerunEvents,
    rerun_run_ids: rerunRunIds,
  } = deduplicateAndResolveReruns(events);

  const issues = new Map();
  const prs = new Map();
  const ensureIssue = (num) => {
    if (!Number.isSafeInteger(num) || num <= 0) return null;
    if (!issues.has(num)) {
      issues.set(num, {
        issue: num,
        created_ms: null,
        closed_ms: null,
        first_dispatch_ms: null,
        final_approve_ms: null,
        code_merge_ms: null,
        deploy_accepted_ms: null,
        close_mode: null,
        no_deploy: false,
        prs: new Set(),
      });
    }
    return issues.get(num);
  };
  const ensurePr = (num) => {
    if (!Number.isSafeInteger(num) || num <= 0) return null;
    if (!prs.has(num)) {
      prs.set(num, {
        pr: num,
        issue: null,
        phase: null,
        head_sha: null,
        latest_head_sha: null,
        merged_head_sha: null,
        merge_commit_sha: null,
        approvals_by_sha: new Map(),
        first_dispatch_ms: null,
        final_approve_ms: null,
        merged_ms: null,
        merge_mode: null,
        deploy_accepted_ms: null,
        no_deploy: false,
        ci_waits: [],
        ci_fix_count: 0,
        revisions: 0,
        interventions: [],
        mid_interventions: new Set(),
      });
    }
    return prs.get(num);
  };

  // 1. 注入 GitHub 元数据（Issue / PR / Workflow Run / Deployment）
  const metaIssues = Array.isArray(metadata?.issues) ? metadata.issues : [];
  for (const row of metaIssues) {
    const rec = ensureIssue(Number(row?.number));
    if (!rec) continue;
    rec.created_ms = minTime(rec.created_ms, parseMs(row.created_at));
    rec.closed_ms = maxTime(rec.closed_ms, parseMs(row.closed_at));
  }

  const metaPulls = Array.isArray(metadata?.pulls) ? metadata.pulls : [];
  for (const row of metaPulls) {
    const rec = ensurePr(Number(row?.number));
    if (!rec) continue;
    const issueNum = Number(row?.issue_number) || extractIssueFromPrBody(row);
    if (issueNum) {
      rec.issue = issueNum;
      const irec = ensureIssue(issueNum);
      if (irec) irec.prs.add(rec.pr);
    }
    rec.phase = row?.phase || extractPhaseFromPr(row) || rec.phase;
    if (typeof row?.head?.sha === 'string') {
      rec.head_sha = row.head.sha;
      rec.latest_head_sha = row.head.sha;
    }
    if (typeof row?.merge_commit_sha === 'string') rec.merge_commit_sha = row.merge_commit_sha;
    const mergedMs = parseMs(row?.merged_at);
    if (mergedMs !== null) {
      rec.merged_ms = maxTime(rec.merged_ms, mergedMs);
      if (typeof row?.head?.sha === 'string') rec.merged_head_sha = row.head.sha;
      if (row?.merged_by) {
        const isBot = row.merged_by?.type === 'Bot' && row.merged_by?.login === 'github-actions[bot]';
        rec.merge_mode = isBot ? 'auto' : 'human';
      }
      if (rec.phase === 'code' && rec.issue) {
        const irec = ensureIssue(rec.issue);
        if (irec) irec.code_merge_ms = maxTime(irec.code_merge_ms, mergedMs);
      }
    }
  }

  const workflowRuns = Array.isArray(metadata?.workflow_runs) ? metadata.workflow_runs : [];
  const runById = new Map();
  const queueDurations = [];
  let queueMissing = 0;
  for (const run of workflowRuns) {
    const id = Number(run?.id);
    if (Number.isSafeInteger(id) && id > 0) runById.set(id, run);
    const createdMs = parseMs(run?.created_at);
    const startedMs = parseMs(run?.run_started_at);
    const q = diffMs(createdMs, startedMs);
    if (q !== null) queueDurations.push(q);
    else if (createdMs !== null || startedMs !== null) queueMissing += 1;
  }

  // 若元数据中无 run_started_at/created_at，也从事件 detail 补充排队耗时。
  for (const ev of effective) {
    const q = diffMs(parseMs(ev.detail?.queued_at_utc), parseMs(ev.detail?.started_at_utc));
    if (q !== null) queueDurations.push(q);
  }

  // 2. 扫描有效事件，构建实体时间线与各项指标
  const selftest = {
    sessions_with_calls: 0,
    sessions_zero_calls: 0,
    sessions_collection_failed: 0,
    sessions_fallback_plain: 0,
    total_calls: 0,
    total_pass: 0,
    total_test_failed: 0,
    total_busy: 0,
    total_other: 0,
    queue_wait_ms_total: null,
    queue_wait_missing_sessions: 0,
    by_op: Object.fromEntries(SELFTEST_OP_KEYS.map((k) => [k, emptyOpBucket()])),
    durations: [],
    duration_missing: 0,
  };

  const executionAll = [];
  let executionMissing = 0;
  const executionByStage = new Map();
  const executionByStageMissing = new Map();
  const executionByReviewer = new Map();
  const executionByReviewerMissing = new Map();

  const interventionsByKind = {};
  const ciFeedbackDurations = [];
  let ciFeedbackMissing = 0;

  // 部署去重记录：key 为 run_id（或 deployed_sha）；严格区分发布执行与独立验收。
  const deployGroups = new Map();
  const getDeployGroup = (key) => {
    if (!deployGroups.has(key)) {
      deployGroups.set(key, {
        key,
        deploy_executed_ok: false,
        deploy_executed_failed: false,
        verify_accepted_ok: false,
        verify_accepted_failed: false,
        accepted_ts_ms: null,
        prs: new Set(),
        issues: new Set(),
      });
    }
    return deployGroups.get(key);
  };

  const pauseStageGroup = (stage) => (stage === 'review' || stage === 'archive' ? 'review' : (stage || 'unknown'));
  // 按评审运行、尝试、PR/Issue、阶段与 HEAD 合并同次暂停，保留原因与 Reviewer 明细。
  const pauseEpisodes = new Map();
  const commitTimeline = [];
  const ciRunSeen = new Set();
  let eventIndex = 0;

  for (const ev of effective) {
    eventIndex += 1;
    const evMs = parseMs(ev.ts_utc);
    const irec = ensureIssue(ev.issue);
    const prec = ensurePr(ev.pr);
    if (irec && prec) {
      prec.issue = irec.issue;
      irec.prs.add(prec.pr);
    }
    if (prec && ev.phase && ev.phase !== 'deploy' && !prec.phase) prec.phase = ev.phase;
    if (prec && ev.head_sha) {
      prec.head_sha = ev.head_sha;
      prec.latest_head_sha = ev.head_sha;
    }

    // 首次派发与提交时间线（用于严格匹配暂停恢复或识别旧基线被替代）
    if (ev.event === 'auto_handoff_dispatched' || ev.event === 'run_prepared') {
      if (irec) irec.first_dispatch_ms = minTime(irec.first_dispatch_ms, evMs);
      if (prec) prec.first_dispatch_ms = minTime(prec.first_dispatch_ms, evMs);
    }
    if (['run_prepared', 'pr_published', 'ci_fix_published', 'pr_merged'].includes(ev.event)) {
      const runMeta = ev.event === 'run_prepared' && ev.run_id ? runById.get(ev.run_id) : null;
      const timelineMs = (ev.event === 'run_prepared' ? parseMs(runMeta?.created_at) : null) ?? evMs;
      if (timelineMs !== null) {
        commitTimeline.push({
          ts_ms: timelineMs,
          event: ev.event,
          issue: ev.issue,
          pr: ev.pr,
          phase: ev.phase || null,
          stage: ev.stage || null,
          stage_group: pauseStageGroup(ev.stage),
          head_sha: ev.head_sha || null,
          run_id: ev.run_id || null,
          workflow_action: ev.detail?.workflow_action || null,
        });
      }
    }

    // 自测汇总
    if (ev.event === 'builder_selftest_summary') {
      const d = ev.detail || {};
      const status = d.stats_status || (ev.outcome === 'collection_failed' ? 'collection_failed' : 'fallback_plain');
      if (status === 'ok' && (d.calls ?? 0) > 0) {
        selftest.sessions_with_calls += 1;
        selftest.total_calls += d.calls ?? 0;
        selftest.total_pass += d.pass_count ?? 0;
        selftest.total_test_failed += d.test_failed_count ?? 0;
        selftest.total_busy += d.busy_count ?? 0;
        selftest.total_other += d.other_count ?? 0;
        const dur = typeof d.total_duration_ms === 'number' ? d.total_duration_ms : ev.duration_ms;
        if (typeof dur === 'number' && Number.isFinite(dur) && dur >= 0) selftest.durations.push(dur);
        else selftest.duration_missing += 1;
        if (typeof d.queue_wait_ms === 'number' && Number.isFinite(d.queue_wait_ms) && d.queue_wait_ms >= 0) {
          selftest.queue_wait_ms_total = (selftest.queue_wait_ms_total ?? 0) + d.queue_wait_ms;
        } else {
          selftest.queue_wait_missing_sessions += 1;
        }
        if (d.by_op && typeof d.by_op === 'object') {
          for (const [opKey, bucket] of Object.entries(d.by_op)) {
            const targetKey = SELFTEST_OP_KEYS.includes(opKey) ? opKey : 'other';
            const dst = selftest.by_op[targetKey];
            dst.calls += bucket?.calls ?? 0;
            dst.pass += bucket?.pass ?? 0;
            dst.test_failed += bucket?.test_failed ?? 0;
            dst.busy += bucket?.busy ?? 0;
            dst.other += bucket?.other ?? 0;
            dst.duration_ms += bucket?.duration_ms ?? 0;
            if (typeof bucket?.queue_wait_ms === 'number' && bucket.queue_wait_ms >= 0) {
              dst.queue_wait_ms = (dst.queue_wait_ms ?? 0) + bucket.queue_wait_ms;
            }
          }
        }
      } else if (status === 'no_calls' || (status === 'ok' && (d.calls ?? 0) === 0)) {
        selftest.sessions_zero_calls += 1;
        selftest.durations.push(0);
      } else if (status === 'collection_failed') {
        selftest.sessions_collection_failed += 1;
        selftest.duration_missing += 1;
      } else {
        selftest.sessions_fallback_plain += 1;
        selftest.duration_missing += 1;
      }
    }

    // 阶段实际执行耗时
    if (ev.event === 'stage_completed') {
      const stageKey = ev.stage || 'unknown';
      if (typeof ev.duration_ms === 'number' && Number.isFinite(ev.duration_ms) && ev.duration_ms >= 0) {
        executionAll.push(ev.duration_ms);
        if (!executionByStage.has(stageKey)) executionByStage.set(stageKey, []);
        executionByStage.get(stageKey).push(ev.duration_ms);
        if (ev.reviewer) {
          if (!executionByReviewer.has(ev.reviewer)) executionByReviewer.set(ev.reviewer, []);
          executionByReviewer.get(ev.reviewer).push(ev.duration_ms);
        }
      } else {
        executionMissing += 1;
        executionByStageMissing.set(stageKey, (executionByStageMissing.get(stageKey) || 0) + 1);
        if (ev.reviewer) {
          executionByReviewerMissing.set(ev.reviewer, (executionByReviewerMissing.get(ev.reviewer) || 0) + 1);
        }
      }
    }

    // CI 等待与反馈耗时
    if (ev.event === 'ci_wait_completed') {
      if (prec) prec.ci_waits.push({ ts_ms: evMs ?? 0, outcome: ev.outcome, ci_run_id: ev.ci_run_id });
      const ciKey = ev.ci_run_id ? `run:${ev.ci_run_id}` : `ev:${ev.pr || 0}:${ev.head_sha || ''}:${ev.ts_utc}`;
      if (!ciRunSeen.has(ciKey)) {
        ciRunSeen.add(ciKey);
        const ciRun = ev.ci_run_id ? runById.get(ev.ci_run_id) : null;
        const ciDur = ciRun
          ? diffMs(parseMs(ciRun.created_at), parseMs(ciRun.updated_at || ciRun.completed_at))
          : (typeof ev.duration_ms === 'number' && ev.duration_ms >= 0 ? ev.duration_ms : null);
        if (ciDur !== null) ciFeedbackDurations.push(ciDur);
        else ciFeedbackMissing += 1;
      }
    }

    if (ev.event === 'ci_fix_dispatched' && prec && ev.detail?.job === 'wait-ci') {
      prec.ci_fix_count += 1;
    }

    // 修订计数
    if (ev.event === 'revision_dispatched' && ev.detail?.job === 'dispatch-review' && prec) {
      prec.revisions += 1;
    }

    // 暂停事件合并（额度/登录/缺回执）：同次 run/attempt/PR/阶段/HEAD 合并为 1 个暂停周期。
    if (ev.event === 'quota_paused'
      || (ev.event === 'review_paused' && ev.detail?.pause_reason !== 'head_drifted')) {
      const stageGroup = pauseStageGroup(ev.stage);
      const epKey = Number.isSafeInteger(ev.run_id) && ev.run_id > 0
        ? `${ev.run_id}|${ev.run_attempt || 1}|${ev.pr ?? ''}|${ev.issue ?? ''}|${ev.phase || ''}|${stageGroup}|${ev.head_sha || ''}`
        : `ev:${eventIndex}`;
      if (!pauseEpisodes.has(epKey)) {
        pauseEpisodes.set(epKey, {
          ts_ms: evMs,
          issue: ev.issue,
          pr: ev.pr,
          phase: ev.phase || null,
          stage_group: stageGroup,
          head_sha: ev.head_sha || null,
          run_id: ev.run_id || null,
          reasons: new Set(),
          reviewers: new Set(),
        });
      }
      const ep = pauseEpisodes.get(epKey);
      ep.ts_ms = minTime(ep.ts_ms, evMs);
      const reason = ev.detail?.pause_reason || ev.outcome;
      if (reason) ep.reasons.add(reason);
      if (ev.reviewer) ep.reviewers.add(ev.reviewer);
    }

    // 最终提交双批准：按 (pr, head_sha) 存储，待合入 HEAD 确定后再精确匹配。
    if (ev.event === 'review_archived' && !ev.reviewer && ev.outcome === 'approved' && prec && ev.head_sha) {
      const prevApprove = prec.approvals_by_sha.get(ev.head_sha) ?? null;
      prec.approvals_by_sha.set(ev.head_sha, maxTime(prevApprove, evMs));
    }

    // 人工介入
    if (ev.event === 'human_intervention') {
      const kind = ev.detail?.intervention_kind || ev.trigger_type || 'unknown';
      interventionsByKind[kind] = (interventionsByKind[kind] || 0) + 1;
      if (prec) {
        prec.interventions.push(kind);
        if (kind !== 'manual_merge') prec.mid_interventions.add(kind);
      }
    }

    // PR 合入（记录合入时的 PR head_sha，不使用 squash 后的 merge_commit_sha 代替）
    if (ev.event === 'pr_merged' && prec) {
      prec.merged_ms = maxTime(prec.merged_ms, evMs);
      if (ev.head_sha) prec.merged_head_sha = ev.head_sha;
      if (ev.detail?.merge_mode) prec.merge_mode = ev.detail.merge_mode;
      if (ev.detail?.merge_commit_sha) prec.merge_commit_sha = ev.detail.merge_commit_sha;
      if (ev.phase === 'code' && irec) irec.code_merge_ms = maxTime(irec.code_merge_ms, evMs);
    }

    // 部署执行（仅标记 deploy 执行状态，不计作生产验收成功）
    if (ev.event === 'stage_completed' && ev.phase === 'deploy' && ev.stage === 'deploy') {
      const gKey = ev.run_id ? `run:${ev.run_id}` : `sha:${ev.detail?.deployed_sha || ev.head_sha || ev.ts_utc}`;
      const group = getDeployGroup(gKey);
      if (ev.outcome === 'ok') group.deploy_executed_ok = true;
      else group.deploy_executed_failed = true;
      if (ev.pr) group.prs.add(ev.pr);
      if (ev.issue) group.issues.add(ev.issue);
      for (const p of ev.detail?.associated_prs || []) group.prs.add(p);
      for (const i of ev.detail?.associated_issues || []) group.issues.add(i);
    }

    // 部署验收（兼容旧 deploy Job 事件将其仅视作执行状态；其余视为独立验收）
    if (ev.event === 'deploy_accepted') {
      const gKey = ev.run_id ? `run:${ev.run_id}` : `sha:${ev.detail?.deployed_sha || ev.head_sha || ev.ts_utc}`;
      const group = getDeployGroup(gKey);
      if (ev.detail?.job === 'deploy') {
        if (ev.outcome === 'ok') group.deploy_executed_ok = true;
        else group.deploy_executed_failed = true;
      } else if (ev.outcome === 'ok') {
        group.verify_accepted_ok = true;
        group.accepted_ts_ms = maxTime(group.accepted_ts_ms, evMs);
      } else {
        group.verify_accepted_failed = true;
      }
      if (ev.pr) group.prs.add(ev.pr);
      if (ev.issue) group.issues.add(ev.issue);
      for (const p of ev.detail?.associated_prs || []) group.prs.add(p);
      for (const i of ev.detail?.associated_issues || []) group.issues.add(i);
    }

    // 关单
    if (ev.event === 'issue_closed' && irec) {
      irec.closed_ms = maxTime(irec.closed_ms, evMs);
      if (ev.detail?.close_mode) irec.close_mode = ev.detail.close_mode;
      if (ev.detail?.close_mode === 'no_deploy') {
        irec.no_deploy = true;
        if (prec) prec.no_deploy = true;
      }
    }
  }

  // 合并 metadata.deployments（仅明确成功且含 accepted_at 才计为有效验收，绝不用 created_at 补齐）
  const FAILURE_STATES = new Set(['failure', 'failed', 'error', 'cancelled', 'timed_out']);
  const SUCCESS_STATES = new Set(['success', 'accepted']);
  const metaDeployments = Array.isArray(metadata?.deployments) ? metadata.deployments : [];
  for (const dep of metaDeployments) {
    const key = dep?.run_id ? `run:${dep.run_id}` : `sha:${dep?.sha || dep?.accepted_at || dep?.created_at}`;
    if (!key) continue;
    const group = getDeployGroup(key);
    for (const prNum of dep?.associated_prs || []) group.prs.add(prNum);
    for (const issueNum of dep?.associated_issues || []) group.issues.add(issueNum);
    const rawState = String(dep?.state ?? dep?.status ?? dep?.conclusion ?? '').trim().toLowerCase();
    if (dep?.accepted === false || FAILURE_STATES.has(rawState)) {
      group.verify_accepted_failed = true;
      continue;
    }
    const acceptedMs = parseMs(dep?.accepted_at);
    if ((dep?.accepted === true || SUCCESS_STATES.has(rawState)) && acceptedMs !== null) {
      group.verify_accepted_ok = true;
      group.accepted_ts_ms = maxTime(group.accepted_ts_ms, acceptedMs);
    }
  }

  // 仅向全部核验通过且未失败、且具备明确验收时间的部署传播验收时间
  const isDeployGroupAccepted = (group) => (
    group.verify_accepted_ok
    && !group.verify_accepted_failed
    && !group.deploy_executed_failed
    && group.accepted_ts_ms !== null
  );
  for (const group of deployGroups.values()) {
    if (!isDeployGroupAccepted(group)) continue;
    for (const prNum of group.prs) {
      const prec = ensurePr(prNum);
      if (prec) {
        prec.deploy_accepted_ms = minTime(prec.deploy_accepted_ms, group.accepted_ts_ms);
        if (prec.issue) group.issues.add(prec.issue);
      }
    }
    for (const issueNum of group.issues) {
      const irec = ensureIssue(issueNum);
      if (irec) irec.deploy_accepted_ms = minTime(irec.deploy_accepted_ms, group.accepted_ts_ms);
    }
  }

  // 按合入时的 PR HEAD 精确绑定最终双批准时间（严禁用旧提交批准或 squash merge SHA 代替）
  for (const prec of prs.values()) {
    const isMerged = prec.merged_ms !== null || prec.merge_mode !== null;
    if (isMerged) {
      prec.final_approve_ms = (prec.merged_head_sha && prec.approvals_by_sha.has(prec.merged_head_sha))
        ? prec.approvals_by_sha.get(prec.merged_head_sha)
        : null;
    } else {
      prec.final_approve_ms = (prec.latest_head_sha && prec.approvals_by_sha.has(prec.latest_head_sha))
        ? prec.approvals_by_sha.get(prec.latest_head_sha)
        : null;
    }
  }
  for (const irec of issues.values()) {
    const linkedPrs = [...irec.prs].map((n) => prs.get(n)).filter(Boolean);
    const codePrs = linkedPrs.filter((p) => p.phase === 'code');
    const targetPrs = codePrs.length ? codePrs : linkedPrs;
    const mergedPrs = targetPrs.filter((p) => p.merged_ms !== null || p.merge_mode !== null);
    if (mergedPrs.length) {
      // 若任一已合入目标 PR 缺少其合入 HEAD 的批准事件，则该 Issue 标缺（不以旧提交或部分 PR 冒充）。
      irec.final_approve_ms = mergedPrs.every((p) => p.final_approve_ms !== null)
        ? mergedPrs.reduce((acc, p) => maxTime(acc, p.final_approve_ms), null)
        : null;
    } else {
      irec.final_approve_ms = targetPrs.reduce((acc, p) => maxTime(acc, p.final_approve_ms), null);
    }
  }

  // 计算暂停等待时长（按合并后的暂停周期，严格匹配同 PR/阶段/HEAD 的后续补审；新提交取代旧基线则标失效缺失）
  commitTimeline.sort((a, b) => a.ts_ms - b.ts_ms);
  const pauseWaitDurations = [];
  let pauseWaitMissing = 0;
  let pauseWaitSuperseded = 0;
  const pauseByReason = {};
  const pauseByReviewer = {};
  for (const ep of pauseEpisodes.values()) {
    for (const reason of ep.reasons) {
      pauseByReason[reason] = (pauseByReason[reason] || 0) + 1;
    }
    for (const reviewer of ep.reviewers) {
      pauseByReviewer[reviewer] = (pauseByReviewer[reviewer] || 0) + 1;
    }
    if (ep.ts_ms === null) {
      pauseWaitMissing += 1;
      continue;
    }
    let matchedWait = null;
    let superseded = false;
    for (const cand of commitTimeline) {
      if (cand.ts_ms <= ep.ts_ms) continue;
      if (ep.run_id && cand.run_id && cand.run_id === ep.run_id) continue;
      const sameTarget = ep.pr
        ? cand.pr === ep.pr
        : (ep.issue && cand.issue === ep.issue && !cand.pr);
      if (!sameTarget) continue;
      if (ep.head_sha && cand.head_sha && cand.head_sha !== ep.head_sha) {
        superseded = true;
        break;
      }
      if (cand.event !== 'run_prepared') continue;
      if (ep.phase && cand.phase && cand.phase !== ep.phase) continue;
      if (ep.stage_group && cand.stage_group && cand.stage_group !== ep.stage_group) continue;
      if (ep.head_sha && cand.head_sha !== ep.head_sha) continue;
      matchedWait = diffMs(ep.ts_ms, cand.ts_ms);
      break;
    }
    if (matchedWait !== null) {
      pauseWaitDurations.push(matchedWait);
    } else {
      if (superseded) pauseWaitSuperseded += 1;
      pauseWaitMissing += 1;
    }
  }

  // 3. 汇总 CI 首轮通过率、修订统计、人工介入与合入交叉表
  let ciFirstPassed = 0;
  let ciFirstTotal = 0;
  let ciFirstMissing = 0;
  let ciFixTotal = 0;
  let prsWithCiFix = 0;
  let reviewRevisionsTotal = 0;
  const mergeModes = { auto: 0, human: 0, unknown: 0, by_phase: { design: { auto: 0, human: 0 }, code: { auto: 0, human: 0 } } };
  let prsWithMidHumanIntervention = 0;
  const crossTab = {
    auto_merged_pure_bot: 0,
    auto_merged_with_human_intervention: 0,
    human_merged_only_at_merge: 0,
    human_merged_with_human_intervention: 0,
  };

  for (const prec of prs.values()) {
    ciFixTotal += prec.ci_fix_count;
    if (prec.ci_fix_count > 0) prsWithCiFix += 1;
    reviewRevisionsTotal += prec.revisions;
    if (prec.ci_waits.length) {
      const first = [...prec.ci_waits].sort((a, b) => a.ts_ms - b.ts_ms)[0];
      if (first.outcome === 'proceed_review') {
        ciFirstPassed += 1;
        ciFirstTotal += 1;
      } else if (first.outcome === 'ci_fix' || first.outcome === 'blocked') {
        ciFirstTotal += 1;
      } else {
        ciFirstMissing += 1;
      }
    } else if (prec.phase === 'code') {
      ciFirstMissing += 1;
    }

    const hasMid = prec.mid_interventions.size > 0;
    if (hasMid) prsWithMidHumanIntervention += 1;

    if (prec.merged_ms !== null || prec.merge_mode) {
      const mode = prec.merge_mode || 'unknown';
      mergeModes[mode] = (mergeModes[mode] || 0) + 1;
      if (prec.phase === 'design' || prec.phase === 'code') {
        if (mode === 'auto' || mode === 'human') mergeModes.by_phase[prec.phase][mode] += 1;
      }
      if (mode === 'auto') {
        if (hasMid) crossTab.auto_merged_with_human_intervention += 1;
        else crossTab.auto_merged_pure_bot += 1;
      } else if (mode === 'human') {
        if (hasMid) crossTab.human_merged_with_human_intervention += 1;
        else crossTab.human_merged_only_at_merge += 1;
      }
    }
  }

  // 4. 汇总端到端各段耗时（缺失显式计入 missing_count，严禁按 0 参与）
  const e2eBuckets = {
    issue_to_first_dispatch_ms: { values: [], missing: 0 },
    dispatch_to_final_dual_approve_ms: { values: [], missing: 0 },
    issue_to_final_dual_approve_ms: { values: [], missing: 0 },
    final_dual_approve_to_merge_ms: { values: [], missing: 0 },
    merge_to_deploy_accepted_ms: { values: [], missing: 0 },
    merge_to_issue_closed_ms: { values: [], missing: 0 },
    issue_to_close_ms: { values: [], missing: 0 },
  };
  const pushPair = (bucketName, startMs, endMs, exempt = false) => {
    if (exempt) return;
    const d = diffMs(startMs, endMs);
    if (d !== null) e2eBuckets[bucketName].values.push(d);
    else e2eBuckets[bucketName].missing += 1;
  };

  for (const irec of issues.values()) {
    pushPair('issue_to_first_dispatch_ms', irec.created_ms, irec.first_dispatch_ms);
    pushPair('dispatch_to_final_dual_approve_ms', irec.first_dispatch_ms, irec.final_approve_ms);
    pushPair('issue_to_final_dual_approve_ms', irec.created_ms, irec.final_approve_ms);
    pushPair('merge_to_deploy_accepted_ms', irec.code_merge_ms, irec.deploy_accepted_ms, irec.no_deploy);
    pushPair('merge_to_issue_closed_ms', irec.code_merge_ms, irec.closed_ms);
    pushPair('issue_to_close_ms', irec.created_ms, irec.closed_ms);
  }
  for (const prec of prs.values()) {
    pushPair('final_dual_approve_to_merge_ms', prec.final_approve_ms, prec.merged_ms);
  }

  const stageExecSummary = {};
  for (const [k, vals] of executionByStage.entries()) {
    stageExecSummary[k] = summarizeDuration(vals, executionByStageMissing.get(k) || 0);
  }
  const reviewerExecSummary = {};
  for (const r of AGENTS) {
    const vals = executionByReviewer.get(r) || [];
    const miss = executionByReviewerMissing.get(r) || 0;
    if (vals.length || miss) reviewerExecSummary[r] = summarizeDuration(vals, miss);
  }

  const allDeployGroups = [...deployGroups.values()];
  const okDeployGroups = allDeployGroups.filter(isDeployGroupAccepted);
  const failedDeployments = allDeployGroups.filter((g) => g.verify_accepted_failed || g.deploy_executed_failed).length;
  const unverifiedDeployments = allDeployGroups.filter((g) => !isDeployGroupAccepted(g) && !g.verify_accepted_failed && !g.deploy_executed_failed).length;
  const multiPrDeployments = okDeployGroups.filter((g) => g.prs.size > 1).length;
  const missingNotes = [];
  if (selftest.sessions_collection_failed > 0) missingNotes.push(`自测统计采集失败 ${selftest.sessions_collection_failed} 次`);
  if (selftest.sessions_fallback_plain > 0) missingNotes.push(`自测回退原 CI 路径 ${selftest.sessions_fallback_plain} 次（不计入耗时）`);
  if (e2eBuckets.merge_to_deploy_accepted_ms.missing > 0) missingNotes.push(`部署验收缺失 ${e2eBuckets.merge_to_deploy_accepted_ms.missing} 个 Issue`);
  if (failedDeployments > 0) missingNotes.push(`部署或核验失败 ${failedDeployments} 次（未计入验收耗时）`);
  if (unverifiedDeployments > 0) missingNotes.push(`部署缺少独立验收记录 ${unverifiedDeployments} 次`);
  if (pauseWaitMissing > 0) missingNotes.push(`暂停等待未匹配到同基线重新派发 ${pauseWaitMissing} 次（其中被新提交替代 ${pauseWaitSuperseded} 次）`);
  if (queueMissing > 0) missingNotes.push(`派发排队时间戳缺失 ${queueMissing} 次`);

  return {
    schema: 1,
    generated_at: new Date().toISOString(),
    data_quality: {
      raw_events: rawEvents,
      effective_events: effective.length,
      duplicate_events_dropped: duplicateEventsDropped,
      superseded_rerun_events: supersededRerunEvents,
      rerun_run_ids: rerunRunIds,
      invalid_lines: invalidLines,
      issues_tracked: issues.size,
      prs_tracked: prs.size,
      deployments_total: okDeployGroups.length,
      failed_deployments: failedDeployments,
      unverified_deployments: unverifiedDeployments,
      multi_pr_deployments: multiPrDeployments,
      missing_notes: missingNotes,
    },
    selftest_and_shift_left: {
      note: '以下指标均为直接观测值；效率变化的净收益归因留作复盘分析结论，不将全部变化直接归因于本地自测。',
      sessions_with_calls: selftest.sessions_with_calls,
      sessions_zero_calls: selftest.sessions_zero_calls,
      sessions_collection_failed: selftest.sessions_collection_failed,
      sessions_fallback_plain: selftest.sessions_fallback_plain,
      total_calls: selftest.total_calls,
      total_pass: selftest.total_pass,
      total_test_failed: selftest.total_test_failed,
      total_busy: selftest.total_busy,
      total_other: selftest.total_other,
      busy_rate: selftest.total_calls > 0 ? Number((selftest.total_busy / selftest.total_calls).toFixed(4)) : null,
      queue_wait_ms_total: selftest.queue_wait_ms_total,
      queue_wait_missing_sessions: selftest.queue_wait_missing_sessions,
      by_op: selftest.by_op,
      session_duration_ms: summarizeDuration(selftest.durations, selftest.duration_missing),
      ci_first_round_pass_rate: {
        passed: ciFirstPassed,
        total: ciFirstTotal,
        rate: ciFirstTotal > 0 ? Number((ciFirstPassed / ciFirstTotal).toFixed(4)) : null,
        missing_count: ciFirstMissing,
      },
      ci_fix_count: ciFixTotal,
      prs_with_ci_fix: prsWithCiFix,
      review_revisions_total: reviewRevisionsTotal,
      revisions_per_pr: prs.size > 0 ? Number((reviewRevisionsTotal / prs.size).toFixed(2)) : null,
    },
    timing_breakdown: {
      pause_wait_ms: {
        ...summarizeDuration(pauseWaitDurations, pauseWaitMissing),
        superseded_count: pauseWaitSuperseded,
      },
      pause_by_reason: pauseByReason,
      pause_by_reviewer: pauseByReviewer,
      dispatch_queue_ms: summarizeDuration(queueDurations, queueMissing),
      execution_ms: {
        overall: summarizeDuration(executionAll, executionMissing),
        by_stage: stageExecSummary,
        by_reviewer: reviewerExecSummary,
      },
    },
    human_intervention_and_merge: {
      merge_modes: mergeModes,
      interventions_by_kind: interventionsByKind,
      prs_with_mid_pipeline_human_intervention: prsWithMidHumanIntervention,
      cross_tab: crossTab,
    },
    end_to_end_latency: {
      issue_to_first_dispatch_ms: summarizeDuration(e2eBuckets.issue_to_first_dispatch_ms.values, e2eBuckets.issue_to_first_dispatch_ms.missing),
      dispatch_to_final_dual_approve_ms: summarizeDuration(e2eBuckets.dispatch_to_final_dual_approve_ms.values, e2eBuckets.dispatch_to_final_dual_approve_ms.missing),
      issue_to_final_dual_approve_ms: summarizeDuration(e2eBuckets.issue_to_final_dual_approve_ms.values, e2eBuckets.issue_to_final_dual_approve_ms.missing),
      final_dual_approve_to_merge_ms: summarizeDuration(e2eBuckets.final_dual_approve_to_merge_ms.values, e2eBuckets.final_dual_approve_to_merge_ms.missing),
      merge_to_deploy_accepted_ms: summarizeDuration(e2eBuckets.merge_to_deploy_accepted_ms.values, e2eBuckets.merge_to_deploy_accepted_ms.missing),
      merge_to_issue_closed_ms: summarizeDuration(e2eBuckets.merge_to_issue_closed_ms.values, e2eBuckets.merge_to_issue_closed_ms.missing),
      issue_to_close_ms: summarizeDuration(e2eBuckets.issue_to_close_ms.values, e2eBuckets.issue_to_close_ms.missing),
      ci_feedback_ms: summarizeDuration(ciFeedbackDurations, ciFeedbackMissing),
    },
  };
}

function fmtDur(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '缺失';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}min`;
  return `${(ms / 3_600_000).toFixed(2)}h`;
}

function fmtStatRow(label, s) {
  if (!s || s.count === 0) {
    return `| ${label} | 0 | 缺失（缺口 ${s?.missing_count ?? 0}） | 缺失 | 缺失 |`;
  }
  return `| ${label} | ${s.count} | ${fmtDur(s.median_ms)} | ${fmtDur(s.p90_ms)} | ${s.missing_count} |`;
}

export function formatMetricsMarkdown(report) {
  const dq = report.data_quality;
  const st = report.selftest_and_shift_left;
  const tb = report.timing_breakdown;
  const hi = report.human_intervention_and_merge;
  const e2e = report.end_to_end_latency;

  const lines = [
    '# 三工具研发流水线效能聚合报告',
    '',
    `- 生成时间：\`${report.generated_at}\``,
    `- 原始事件：${dq.raw_events} 条｜有效事件：${dq.effective_events} 条｜重复去重：${dq.duplicate_events_dropped} 条｜重跑取代：${dq.superseded_rerun_events} 条｜损坏行：${dq.invalid_lines} 条`,
    `- 覆盖对象：${dq.issues_tracked} 个 Issue｜${dq.prs_tracked} 个 PR｜${dq.deployments_total} 次部署（其中多 PR 部署 ${dq.multi_pr_deployments} 次）`,
    ...(dq.missing_notes.length ? [`- 数据缺口提示：${dq.missing_notes.join('；')}`] : []),
    '',
    '## 1. Builder 本地自测成本与缺陷前移（直接观测值）',
    '',
    `> ${st.note}`,
    '',
    `- 会话分布：有调用 ${st.sessions_with_calls}｜零调用 ${st.sessions_zero_calls}｜采集失败 ${st.sessions_collection_failed}｜回退原路径 ${st.sessions_fallback_plain}`,
    `- 调用汇总：总调用 ${st.total_calls}｜PASS ${st.total_pass}｜TEST_FAILED ${st.total_test_failed}｜BUSY ${st.total_busy}（BUSY 率 ${st.busy_rate === null ? '缺失' : `${(st.busy_rate * 100).toFixed(1)}%`}）｜排队等待累计 ${st.queue_wait_ms_total === null ? '缺失' : fmtDur(st.queue_wait_ms_total)}`,
    `- CI 首轮通过率：${st.ci_first_round_pass_rate.rate === null ? `缺失（缺口 ${st.ci_first_round_pass_rate.missing_count}）` : `${(st.ci_first_round_pass_rate.rate * 100).toFixed(1)}%（${st.ci_first_round_pass_rate.passed}/${st.ci_first_round_pass_rate.total}，缺口 ${st.ci_first_round_pass_rate.missing_count}）`}`,
    `- 自动修复：CI 自修 ${st.ci_fix_count} 次（涉及 ${st.prs_with_ci_fix} 个 PR）｜评审修订 ${st.review_revisions_total} 次（均值 ${st.revisions_per_pr ?? '缺失'} 次/PR）`,
    '',
    '| op | 调用 | PASS | TEST_FAILED | BUSY | 其他 | 累计耗时 | 排队等待 |',
    '|---|---|---|---|---|---|---|---|',
    ...Object.entries(st.by_op).map(([op, b]) => (
      `| ${op} | ${b.calls} | ${b.pass} | ${b.test_failed} | ${b.busy} | ${b.other} | ${fmtDur(b.duration_ms)} | ${b.queue_wait_ms === null ? '缺失' : fmtDur(b.queue_wait_ms)} |`
    )),
    '',
    '## 2. 暂停等待、派发排队与实际执行耗时',
    '',
    '| 维度 | 样本数 | 中位数 | P90 | 缺失数 |',
    '|---|---|---|---|---|',
    fmtStatRow('暂停等待（额度/登录/缺回执 → 重新派发）', tb.pause_wait_ms),
    fmtStatRow('派发排队（created → started）', tb.dispatch_queue_ms),
    fmtStatRow('实际执行（全部阶段）', tb.execution_ms.overall),
    ...Object.entries(tb.execution_ms.by_stage).map(([k, s]) => fmtStatRow(`实际执行 · ${k}`, s)),
    ...Object.entries(tb.execution_ms.by_reviewer).map(([k, s]) => fmtStatRow(`实际评审 · ${k}`, s)),
    '',
    '## 3. 人工介入与合入方式分布',
    '',
    `- 合入方式：自动 ${hi.merge_modes.auto}｜人工 ${hi.merge_modes.human}｜未知 ${hi.merge_modes.unknown}`,
    `- 含中间环节人工介入 PR 数：${hi.prs_with_mid_pipeline_human_intervention}`,
    `- 交叉统计：纯机器人自动合入 ${hi.cross_tab.auto_merged_pure_bot}｜含人工介入后自动合入 ${hi.cross_tab.auto_merged_with_human_intervention}｜仅人工合入 ${hi.cross_tab.human_merged_only_at_merge}｜含人工介入且人工合入 ${hi.cross_tab.human_merged_with_human_intervention}`,
    '',
    ...(Object.keys(hi.interventions_by_kind).length
      ? [
        '| 介入类型 | 次数 |',
        '|---|---|',
        ...Object.entries(hi.interventions_by_kind).sort((a, b) => b[1] - a[1]).map(([k, v]) => `| ${k} | ${v} |`),
      ]
      : ['- 本期未记录人工介入事件。']),
    '',
    '## 4. 端到端交付各段耗时（缺失不按 0 计算）',
    '',
    '| 阶段区间 | 样本数 | 中位数 | P90 | 缺失数 |',
    '|---|---|---|---|---|',
    fmtStatRow('Issue 立项 → 首次派发', e2e.issue_to_first_dispatch_ms),
    fmtStatRow('首次派发 → 最终提交双批准', e2e.dispatch_to_final_dual_approve_ms),
    fmtStatRow('Issue 立项 → 最终提交双批准', e2e.issue_to_final_dual_approve_ms),
    fmtStatRow('最终提交双批准 → 合入', e2e.final_dual_approve_to_merge_ms),
    fmtStatRow('合入 → 部署验收（免部署除外）', e2e.merge_to_deploy_accepted_ms),
    fmtStatRow('合入 → 关单', e2e.merge_to_issue_closed_ms),
    fmtStatRow('Issue 立项 → 关单', e2e.issue_to_close_ms),
    fmtStatRow('CI 反馈耗时（Run 级）', e2e.ci_feedback_ms),
    fmtStatRow('Builder 自测会话总耗时', st.session_duration_ms),
    '',
    '---',
    '',
    '> 归档提示：GitHub Actions Artifact 默认保留 90 天，建议按月使用 `gh run download <run_id> -p "tri-agent-events-*" -D ./metrics-archive/<YYYY-MM>` 拉取本地归档后再执行本脚本。',
    '',
  ];
  return lines.join('\n');
}

function writeOut(filePath, content) {
  if (!filePath) return;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function main() {
  const args = parseArgs();
  if (args.help || args.h) {
    console.log([
      '用法：node scripts/ci/tri-agent-metrics.mjs [--events-dir <dir>] [--events-file <file>] [--metadata <json>] [--format markdown|json] [--out <file>] [--json-out <file>]',
      '',
      '定期归档 Actions Artifact（默认保留 90 天）：',
      '  gh api --paginate repos/<owner>/<repo>/actions/artifacts --jq \'.artifacts[] | select(.name | startswith("tri-agent-events-")) | [.id, .name] | @tsv\'',
      '  gh run download <run_id> -p "tri-agent-events-*" -D ./metrics-archive/<YYYY-MM>',
    ].join('\n'));
    return;
  }
  const files = args['events-file'] ? [String(args['events-file'])] : [];
  const loaded = loadEventsFromPaths({ dir: String(args['events-dir'] || ''), files });
  const metadata = args.metadata && existsSync(String(args.metadata))
    ? JSON.parse(readFileSync(String(args.metadata), 'utf8'))
    : {};
  const report = aggregateMetrics({
    events: loaded.events,
    metadata,
    invalidLines: loaded.invalid_lines,
  });
  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  if (args['json-out']) writeOut(String(args['json-out']), jsonText);
  const format = String(args.format || 'markdown').toLowerCase();
  const output = format === 'json' ? jsonText : formatMetricsMarkdown(report);
  if (args.out) {
    writeOut(String(args.out), output);
    console.log(`已输出聚合报告：${args.out}`);
  } else {
    process.stdout.write(output);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`❌ 聚合失败：${error.message}`);
    process.exitCode = 1;
  }
}
