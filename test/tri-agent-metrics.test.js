import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildEvent } from '../scripts/ci/tri-agent-lib.mjs';
import {
  aggregateMetrics,
  computePercentiles,
  deduplicateAndResolveReruns,
  formatMetricsMarkdown,
  loadEventsFromPaths,
} from '../scripts/ci/tri-agent-metrics.mjs';
import { emitDeployVerifyEvents } from '../scripts/ci/verify-deploy-issues.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const SHA_3 = '3'.repeat(40);

test('computePercentiles：空集与非数字/负值不按 0 参与计算', () => {
  assert.deepEqual(computePercentiles([]), { count: 0, total_ms: null, median_ms: null, p90_ms: null });
  assert.deepEqual(computePercentiles([null, undefined, -10, Number.NaN]), { count: 0, total_ms: null, median_ms: null, p90_ms: null });
  assert.deepEqual(computePercentiles([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]), {
    count: 10,
    total_ms: 5500,
    median_ms: 550,
    p90_ms: 900,
  });
});

test('deduplicateAndResolveReruns：重复导入去重且重跑只取代同 Job 旧尝试', () => {
  const buildA1 = buildEvent({
    ts_utc: '2026-12-23T01:00:00Z',
    event: 'stage_completed',
    issue: 304, pr: 306, head_sha: SHA_1,
    phase: 'code', stage: 'build', actor_type: 'bot', builder: 'opencode',
    run_id: 1000, run_attempt: 1, duration_ms: 60000, outcome: 'ok',
    detail: { job: 'build' },
  });
  const archiveA1 = buildEvent({
    ts_utc: '2026-12-23T01:10:00Z',
    event: 'review_paused',
    issue: 304, pr: 306, head_sha: SHA_1,
    phase: 'code', stage: 'archive', actor_type: 'bot', builder: 'opencode',
    run_id: 1000, run_attempt: 1, outcome: 'partial_receipt',
    detail: { job: 'archive', pause_reason: 'partial_receipt' },
  });
  const archiveA2 = buildEvent({
    ts_utc: '2026-12-23T01:20:00Z',
    event: 'review_paused',
    issue: 304, pr: 306, head_sha: SHA_1,
    phase: 'code', stage: 'archive', actor_type: 'bot', builder: 'opencode',
    run_id: 1000, run_attempt: 2, outcome: 'partial_receipt',
    detail: { job: 'archive', pause_reason: 'partial_receipt' },
  });
  // 重复导入一份 buildA1
  const res = deduplicateAndResolveReruns([buildA1, { ...buildA1 }, archiveA1, archiveA2]);
  assert.equal(res.duplicate_events_dropped, 1);
  assert.equal(res.superseded_rerun_events, 1);
  assert.deepEqual(res.rerun_run_ids, [1000]);
  assert.equal(res.effective.length, 2);
  assert.ok(res.effective.some((e) => e.stage === 'build' && e.run_attempt === 1));
  assert.ok(res.effective.some((e) => e.stage === 'archive' && e.run_attempt === 2));
});

test('aggregateMetrics：跨 Run 串联、暂停/排队/执行拆解、人工介入交叉表、多 PR 部署与缺值标缺', () => {
  const events = [
    // Issue #291 / PR #292：含额度暂停 7 小时、重新派发、人工介入推送、最终双批准、自动合入、共享部署 #900
    buildEvent({ ts_utc: '2026-12-20T01:00:00Z', event: 'run_prepared', issue: 291, pr: 292, head_sha: SHA_1, phase: 'code', stage: 'build', actor_type: 'bot', builder: 'opencode', run_id: 10, run_attempt: 1, outcome: 'ok', detail: { job: 'prepare' } }),
    buildEvent({
      ts_utc: '2026-12-20T01:05:00Z', event: 'builder_selftest_summary', issue: 291, pr: 292, head_sha: SHA_1, phase: 'code', stage: 'build', actor_type: 'bot', builder: 'opencode', run_id: 10, run_attempt: 1, duration_ms: 4500, outcome: 'ok',
      detail: { stats_status: 'ok', calls: 4, total_duration_ms: 4500, queue_wait_ms: 100, pass_count: 2, test_failed_count: 1, busy_count: 1, other_count: 0, by_op: { 'js-check': { calls: 2, pass: 1, test_failed: 0, busy: 1, other: 0, duration_ms: 500, queue_wait_ms: 100 }, 'test-file': { calls: 2, pass: 1, test_failed: 1, busy: 0, other: 0, duration_ms: 4000, queue_wait_ms: null } } },
    }),
    buildEvent({ ts_utc: '2026-12-20T01:06:00Z', event: 'stage_completed', issue: 291, pr: 292, head_sha: SHA_1, phase: 'code', stage: 'build', actor_type: 'bot', builder: 'opencode', run_id: 10, run_attempt: 1, duration_ms: 300000, outcome: 'ok', detail: { job: 'build' } }),
    buildEvent({ ts_utc: '2026-12-20T01:10:00Z', event: 'ci_wait_completed', issue: 291, pr: 292, head_sha: SHA_1, phase: 'code', stage: 'ci_wait', actor_type: 'bot', builder: 'opencode', run_id: 10, run_attempt: 1, ci_run_id: 501, duration_ms: 240000, outcome: 'ci_fix', detail: { decision: 'ci_fix', job: 'wait-ci' } }),
    buildEvent({ ts_utc: '2026-12-20T01:10:01Z', event: 'ci_fix_dispatched', issue: 291, pr: 292, head_sha: SHA_1, phase: 'code', stage: 'ci_fix', actor_type: 'bot', builder: 'opencode', run_id: 10, run_attempt: 1, ci_run_id: 501, outcome: 'ci_fix', detail: { ci_fix_number: 1, job: 'wait-ci' } }),
    buildEvent({ ts_utc: '2026-12-20T01:20:00Z', event: 'quota_paused', issue: 291, pr: 292, head_sha: SHA_1, phase: 'code', stage: 'review', actor_type: 'bot', builder: 'opencode', reviewer: 'codex', run_id: 10, run_attempt: 1, outcome: 'quota_exhausted', detail: { pause_reason: 'quota_exhausted', job: 'review' } }),
    // 7 小时后重新派发（run_id: 11）
    buildEvent({ ts_utc: '2026-12-20T08:20:00Z', event: 'run_prepared', issue: 291, pr: 292, head_sha: SHA_1, phase: 'code', stage: 'review', actor_type: 'human', builder: 'opencode', trigger_type: 'manual_review_pr', run_id: 11, run_attempt: 1, outcome: 'ok', detail: { job: 'prepare' } }),
    buildEvent({ ts_utc: '2026-12-20T08:20:01Z', event: 'human_intervention', issue: 291, pr: 292, head_sha: SHA_1, phase: 'code', stage: 'review', actor_type: 'human', trigger_type: 'manual_push', run_id: 11, run_attempt: 1, outcome: 'recorded', detail: { intervention_kind: 'manual_push', job: 'prepare' } }),
    buildEvent({ ts_utc: '2026-12-20T08:35:00Z', event: 'stage_completed', issue: 291, pr: 292, head_sha: SHA_1, phase: 'code', stage: 'review', actor_type: 'bot', builder: 'opencode', reviewer: 'codex', run_id: 11, run_attempt: 1, duration_ms: 900000, outcome: 'ok', detail: { job: 'review' } }),
    buildEvent({ ts_utc: '2026-12-20T08:40:00Z', event: 'review_archived', issue: 291, pr: 292, head_sha: SHA_1, phase: 'code', stage: 'archive', actor_type: 'bot', builder: 'opencode', reviewer: null, run_id: 11, run_attempt: 1, outcome: 'approved', detail: { job: 'archive' } }),
    buildEvent({ ts_utc: '2026-12-20T08:50:00Z', event: 'pr_merged', issue: 291, pr: 292, head_sha: SHA_1, phase: 'code', stage: 'auto_merge', actor_type: 'bot', builder: 'opencode', run_id: 12, run_attempt: 1, outcome: 'merged', detail: { merge_mode: 'auto', merge_commit_sha: SHA_2, job: 'merge-approved' } }),

    // Issue #293 / PR #294：零自测调用、首轮 CI 通过、纯机器人自动合入、与 #291 共享同一次部署 #900
    buildEvent({ ts_utc: '2026-12-20T02:00:00Z', event: 'run_prepared', issue: 293, pr: 294, head_sha: SHA_2, phase: 'code', stage: 'build', actor_type: 'bot', builder: 'opencode', run_id: 20, run_attempt: 1, outcome: 'ok', detail: { job: 'prepare' } }),
    buildEvent({ ts_utc: '2026-12-20T02:01:00Z', event: 'builder_selftest_summary', issue: 293, pr: 294, head_sha: SHA_2, phase: 'code', stage: 'build', actor_type: 'bot', builder: 'opencode', run_id: 20, run_attempt: 1, duration_ms: 0, outcome: 'ok', detail: { stats_status: 'no_calls', calls: 0, total_duration_ms: 0 } }),
    buildEvent({ ts_utc: '2026-12-20T02:10:00Z', event: 'ci_wait_completed', issue: 293, pr: 294, head_sha: SHA_2, phase: 'code', stage: 'ci_wait', actor_type: 'bot', builder: 'opencode', run_id: 20, run_attempt: 1, ci_run_id: 502, duration_ms: 180000, outcome: 'proceed_review', detail: { decision: 'proceed_review', job: 'wait-ci' } }),
    buildEvent({ ts_utc: '2026-12-20T02:30:00Z', event: 'review_archived', issue: 293, pr: 294, head_sha: SHA_2, phase: 'code', stage: 'archive', actor_type: 'bot', builder: 'opencode', reviewer: null, run_id: 20, run_attempt: 1, outcome: 'approved', detail: { job: 'archive' } }),
    buildEvent({ ts_utc: '2026-12-20T02:40:00Z', event: 'pr_merged', issue: 293, pr: 294, head_sha: SHA_2, phase: 'code', stage: 'auto_merge', actor_type: 'bot', builder: 'opencode', run_id: 21, run_attempt: 1, outcome: 'merged', detail: { merge_mode: 'auto', merge_commit_sha: SHA_3, job: 'merge-approved' } }),

    // 一次部署 #900 同时覆盖 PR #292 / Issue #291 与 PR #294 / Issue #293
    buildEvent({ ts_utc: '2026-12-20T10:00:00Z', event: 'deploy_accepted', issue: 291, pr: 292, head_sha: SHA_1, phase: 'deploy', stage: 'deploy', actor_type: 'bot', run_id: 900, run_attempt: 1, outcome: 'ok', detail: { deployed_sha: SHA_3, associated_prs: [292, 294], associated_issues: [291, 293], job: 'verify-issues' } }),
    buildEvent({ ts_utc: '2026-12-20T10:00:01Z', event: 'deploy_accepted', issue: 293, pr: 294, head_sha: SHA_2, phase: 'deploy', stage: 'deploy', actor_type: 'bot', run_id: 900, run_attempt: 1, outcome: 'ok', detail: { deployed_sha: SHA_3, associated_prs: [292, 294], associated_issues: [291, 293], job: 'verify-issues' } }),
    buildEvent({ ts_utc: '2026-12-20T10:00:02Z', event: 'issue_closed', issue: 291, pr: 292, head_sha: SHA_1, phase: 'deploy', stage: 'close', actor_type: 'bot', run_id: 900, run_attempt: 1, outcome: 'closed', detail: { close_mode: 'deploy_verified', job: 'verify-issues' } }),
    buildEvent({ ts_utc: '2026-12-20T10:00:02Z', event: 'issue_closed', issue: 293, pr: 294, head_sha: SHA_2, phase: 'deploy', stage: 'close', actor_type: 'bot', run_id: 900, run_attempt: 1, outcome: 'closed', detail: { close_mode: 'deploy_verified', job: 'verify-issues' } }),

    // Issue #299：采集失败 + 免部署关单（免部署不计入部署验收缺口）
    buildEvent({ ts_utc: '2026-12-21T01:00:00Z', event: 'builder_selftest_summary', issue: 299, pr: 300, head_sha: SHA_1, phase: 'code', stage: 'build', actor_type: 'bot', builder: 'opencode', run_id: 30, run_attempt: 1, duration_ms: null, outcome: 'collection_failed', detail: { stats_status: 'collection_failed', calls: null, total_duration_ms: null } }),
    buildEvent({ ts_utc: '2026-12-21T02:00:00Z', event: 'pr_merged', issue: 299, pr: 300, head_sha: SHA_1, phase: 'code', stage: 'auto_merge', actor_type: 'human', builder: 'opencode', run_id: 31, run_attempt: 1, outcome: 'merged', detail: { merge_mode: 'human', job: 'dispatch' } }),
    buildEvent({ ts_utc: '2026-12-21T02:01:00Z', event: 'issue_closed', issue: 299, pr: 300, head_sha: SHA_1, phase: 'deploy', stage: 'close', actor_type: 'bot', run_id: 31, run_attempt: 1, outcome: 'closed', detail: { close_mode: 'no_deploy', job: 'dispatch' } }),
  ];

  const metadata = {
    issues: [
      { number: 291, created_at: '2026-12-20T00:00:00Z', closed_at: '2026-12-20T10:00:02Z' },
      { number: 293, created_at: '2026-12-20T01:00:00Z', closed_at: '2026-12-20T10:00:02Z' },
      // Issue #299 刻意缺少 created_at，验证缺值标缺而不是按 0 参与计算
    ],
    workflow_runs: [
      { id: 11, created_at: '2026-12-20T08:17:00Z', run_started_at: '2026-12-20T08:20:00Z' }, // 3min 排队
    ],
  };

  const report = aggregateMetrics({ events, metadata });

  // 部署去重与多 PR 识别
  assert.equal(report.data_quality.deployments_total, 1);
  assert.equal(report.data_quality.multi_pr_deployments, 1);

  // 自测统计与缺值区分
  const st = report.selftest_and_shift_left;
  assert.equal(st.sessions_with_calls, 1);
  assert.equal(st.sessions_zero_calls, 1);
  assert.equal(st.sessions_collection_failed, 1);
  assert.equal(st.total_calls, 4);
  assert.equal(st.total_busy, 1);
  assert.equal(st.busy_rate, 0.25);
  assert.equal(st.queue_wait_ms_total, 100);
  assert.equal(st.session_duration_ms.count, 2); // 仅 4500ms 和 0ms（零调用），不含采集失败
  assert.equal(st.session_duration_ms.missing_count, 1);
  assert.equal(st.ci_first_round_pass_rate.passed, 1);
  assert.equal(st.ci_first_round_pass_rate.total, 2);
  assert.equal(st.ci_first_round_pass_rate.rate, 0.5);
  assert.equal(st.ci_fix_count, 1);

  // 暂停等待 vs 排队 vs 执行拆解
  assert.equal(report.timing_breakdown.pause_wait_ms.count, 1);
  assert.equal(report.timing_breakdown.pause_wait_ms.median_ms, 417 * 60_000); // 01:20 -> 08:17（run created_at）
  assert.equal(report.timing_breakdown.dispatch_queue_ms.count, 1);
  assert.equal(report.timing_breakdown.dispatch_queue_ms.median_ms, 3 * 60_000);
  assert.equal(report.timing_breakdown.execution_ms.by_reviewer.codex.median_ms, 900000);

  // 人工介入与合入交叉表
  assert.equal(report.human_intervention_and_merge.merge_modes.auto, 2);
  assert.equal(report.human_intervention_and_merge.merge_modes.human, 1);
  assert.equal(report.human_intervention_and_merge.cross_tab.auto_merged_with_human_intervention, 1);
  assert.equal(report.human_intervention_and_merge.cross_tab.auto_merged_pure_bot, 1);
  assert.equal(report.human_intervention_and_merge.cross_tab.human_merged_only_at_merge, 1);

  // 端到端与免部署豁免、缺失标缺
  assert.equal(report.end_to_end_latency.merge_to_deploy_accepted_ms.count, 2);
  assert.equal(report.end_to_end_latency.merge_to_deploy_accepted_ms.missing_count, 0); // #299 为免部署
  assert.equal(report.end_to_end_latency.issue_to_close_ms.count, 2);
  assert.equal(report.end_to_end_latency.issue_to_close_ms.missing_count, 1); // #299 缺 created_at

  const md = formatMetricsMarkdown(report);
  assert.match(md, /直接观测值/);
  assert.match(md, /多 PR 部署 1 次/);
  assert.match(md, /90 天/);
});

test('CLI：tri-agent-metrics.mjs 端到端读取目录并输出 Markdown/JSON', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-metrics-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ev = buildEvent({
    ts_utc: '2026-12-23T08:00:00Z',
    event: 'stage_completed',
    issue: 304, pr: 306, head_sha: SHA_1,
    phase: 'code', stage: 'build', actor_type: 'bot', builder: 'opencode',
    run_id: 42, run_attempt: 1, duration_ms: 5000, outcome: 'ok', detail: { job: 'build' },
  });
  writeFileSync(join(dir, 'a.jsonl'), `${JSON.stringify(ev)}\n{invalid-line}\n`);
  writeFileSync(join(dir, 'b.jsonl'), `${JSON.stringify(ev)}\n`); // 重复导入

  const loaded = loadEventsFromPaths({ dir });
  assert.equal(loaded.raw_lines, 3);
  assert.equal(loaded.invalid_lines, 1);

  const jsonOut = join(dir, 'report.json');
  const mdOut = join(dir, 'report.md');
  const run = spawnSync(process.execPath, [
    join(REPO_ROOT, 'scripts/ci/tri-agent-metrics.mjs'),
    '--events-dir', dir,
    '--format', 'markdown',
    '--out', mdOut,
    '--json-out', jsonOut,
  ], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(readFileSync(jsonOut, 'utf8'));
  assert.equal(parsed.data_quality.duplicate_events_dropped, 1);
  assert.equal(parsed.data_quality.invalid_lines, 1);
  assert.match(readFileSync(mdOut, 'utf8'), /三工具研发流水线效能聚合报告/);
});

test('P2 回归：同次暂停合并且严格按 PR/阶段/HEAD 匹配恢复（新提交替代则标失效缺失）', () => {
  // 场景 A：同一次 run/attempt/HEAD 的 quota_paused（0m）与 review_paused（1m）合并为 1 个周期，30m 同 HEAD 重派 → 1 样本 30min
  const merged = aggregateMetrics({
    events: [
      buildEvent({ ts_utc: '2026-12-23T01:00:00Z', event: 'quota_paused', issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'review', actor_type: 'bot', reviewer: 'codex', run_id: 100, run_attempt: 1, outcome: 'quota_exhausted', detail: { pause_reason: 'quota_exhausted', job: 'review' } }),
      buildEvent({ ts_utc: '2026-12-23T01:01:00Z', event: 'review_paused', issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'archive', actor_type: 'bot', run_id: 100, run_attempt: 1, outcome: 'partial_receipt', detail: { pause_reason: 'partial_receipt', job: 'archive' } }),
      buildEvent({ ts_utc: '2026-12-23T01:30:00Z', event: 'run_prepared', issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'review', actor_type: 'human', run_id: 101, run_attempt: 1, outcome: 'ok', detail: { workflow_action: 'review_pr', job: 'prepare' } }),
    ],
  });
  assert.equal(merged.timing_breakdown.pause_wait_ms.count, 1);
  assert.equal(merged.timing_breakdown.pause_wait_ms.total_ms, 30 * 60_000);
  assert.equal(merged.timing_breakdown.pause_wait_ms.missing_count, 0);
  assert.equal(merged.timing_breakdown.pause_wait_ms.superseded_count, 0);
  assert.equal(merged.timing_breakdown.pause_by_reason.quota_exhausted, 1);
  assert.equal(merged.timing_breakdown.pause_by_reason.partial_receipt, 1);
  assert.equal(merged.timing_breakdown.pause_by_reviewer.codex, 1);

  // 场景 B：同一 PR 的重派 HEAD 换成 SHA_2 → 不得计作恢复，标失效缺失
  const superseded = aggregateMetrics({
    events: [
      buildEvent({ ts_utc: '2026-12-23T01:00:00Z', event: 'quota_paused', issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'review', actor_type: 'bot', reviewer: 'codex', run_id: 100, run_attempt: 1, outcome: 'quota_exhausted', detail: { pause_reason: 'quota_exhausted', job: 'review' } }),
      buildEvent({ ts_utc: '2026-12-23T01:01:00Z', event: 'review_paused', issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'archive', actor_type: 'bot', run_id: 100, run_attempt: 1, outcome: 'partial_receipt', detail: { pause_reason: 'partial_receipt', job: 'archive' } }),
      buildEvent({ ts_utc: '2026-12-23T01:30:00Z', event: 'run_prepared', issue: 304, pr: 307, head_sha: SHA_2, phase: 'code', stage: 'review', actor_type: 'human', run_id: 102, run_attempt: 1, outcome: 'ok', detail: { workflow_action: 'review_pr', job: 'prepare' } }),
    ],
  });
  assert.equal(superseded.timing_breakdown.pause_wait_ms.count, 0);
  assert.equal(superseded.timing_breakdown.pause_wait_ms.missing_count, 1);
  assert.equal(superseded.timing_breakdown.pause_wait_ms.superseded_count, 1);
});

test('P2 回归：最终双批准严格匹配合入 PR HEAD，不使用旧提交批准或 squash merge SHA', () => {
  // 旧提交 SHA_1 已批准，10 分钟后合入 SHA_2（squash merge_commit_sha 为 SHA_3），SHA_2 缺少批准 → 标缺
  const missingApproval = aggregateMetrics({
    events: [
      buildEvent({ ts_utc: '2026-12-23T01:00:00Z', event: 'review_archived', issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'archive', actor_type: 'bot', reviewer: null, run_id: 200, run_attempt: 1, outcome: 'approved', detail: { job: 'archive' } }),
      buildEvent({ ts_utc: '2026-12-23T01:10:00Z', event: 'pr_merged', issue: 304, pr: 307, head_sha: SHA_2, phase: 'code', stage: 'auto_merge', actor_type: 'bot', run_id: 201, run_attempt: 1, outcome: 'merged', detail: { merge_mode: 'auto', merge_commit_sha: SHA_3, job: 'merge-approved' } }),
    ],
  });
  assert.equal(missingApproval.end_to_end_latency.final_dual_approve_to_merge_ms.count, 0);
  assert.equal(missingApproval.end_to_end_latency.final_dual_approve_to_merge_ms.missing_count, 1);
  assert.equal(missingApproval.end_to_end_latency.issue_to_final_dual_approve_ms.count, 0);

  // 补齐合入 PR HEAD（SHA_2）的双批准（1:05），且 squash merge SHA（SHA_3）另有记录也不影响匹配 → 样本为 5 分钟
  const matched = aggregateMetrics({
    events: [
      buildEvent({ ts_utc: '2026-12-23T01:00:00Z', event: 'review_archived', issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'archive', actor_type: 'bot', reviewer: null, run_id: 200, run_attempt: 1, outcome: 'approved', detail: { job: 'archive' } }),
      buildEvent({ ts_utc: '2026-12-23T01:05:00Z', event: 'review_archived', issue: 304, pr: 307, head_sha: SHA_2, phase: 'code', stage: 'archive', actor_type: 'bot', reviewer: null, run_id: 201, run_attempt: 1, outcome: 'approved', detail: { job: 'archive' } }),
      buildEvent({ ts_utc: '2026-12-23T01:10:00Z', event: 'pr_merged', issue: 304, pr: 307, head_sha: SHA_2, phase: 'code', stage: 'auto_merge', actor_type: 'bot', run_id: 202, run_attempt: 1, outcome: 'merged', detail: { merge_mode: 'auto', merge_commit_sha: SHA_3, job: 'merge-approved' } }),
    ],
  });
  assert.equal(matched.end_to_end_latency.final_dual_approve_to_merge_ms.count, 1);
  assert.equal(matched.end_to_end_latency.final_dual_approve_to_merge_ms.median_ms, 5 * 60_000);
});

test('P2 回归：部署执行与生产验收严格分离，失败/未完成/仅 created_at 均不计成功验收', () => {
  const mergeEv = buildEvent({ ts_utc: '2026-12-23T01:00:00Z', event: 'pr_merged', issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'auto_merge', actor_type: 'bot', run_id: 300, run_attempt: 1, outcome: 'merged', detail: { merge_mode: 'auto', merge_commit_sha: SHA_2, job: 'merge-approved' } });

  // 1) metadata.deployments 仅 state=failure + created_at
  const metaFailed = aggregateMetrics({
    events: [mergeEv],
    metadata: {
      deployments: [{ run_id: 400, state: 'failure', created_at: '2026-12-23T01:20:00Z', associated_issues: [304], associated_prs: [307] }],
    },
  });
  assert.equal(metaFailed.data_quality.deployments_total, 0);
  assert.equal(metaFailed.data_quality.failed_deployments, 1);
  assert.equal(metaFailed.end_to_end_latency.merge_to_deploy_accepted_ms.count, 0);
  assert.equal(metaFailed.end_to_end_latency.merge_to_deploy_accepted_ms.missing_count, 1);

  // 2) metadata.deployments state=success 但缺 accepted_at（只有 created_at）→ 绝不能用 created_at 补齐
  const metaNoAcceptedAt = aggregateMetrics({
    events: [mergeEv],
    metadata: {
      deployments: [{ run_id: 401, state: 'success', created_at: '2026-12-23T01:20:00Z', associated_issues: [304], associated_prs: [307] }],
    },
  });
  assert.equal(metaNoAcceptedAt.data_quality.deployments_total, 0);
  assert.equal(metaNoAcceptedAt.data_quality.unverified_deployments, 1);
  assert.equal(metaNoAcceptedAt.end_to_end_latency.merge_to_deploy_accepted_ms.count, 0);
  assert.equal(metaNoAcceptedAt.end_to_end_latency.merge_to_deploy_accepted_ms.missing_count, 1);

  // 3) 同一 Run 的 deploy 报 ok，但 verify-issues 报 failed → 0 次验收成功
  const deployOkVerifyFailed = aggregateMetrics({
    events: [
      mergeEv,
      buildEvent({ ts_utc: '2026-12-23T01:20:00Z', event: 'stage_completed', issue: 304, pr: 307, head_sha: SHA_2, phase: 'deploy', stage: 'deploy', actor_type: 'human', run_id: 402, run_attempt: 1, outcome: 'ok', detail: { deployed_sha: SHA_2, job: 'deploy' } }),
      buildEvent({ ts_utc: '2026-12-23T01:25:00Z', event: 'deploy_accepted', issue: 304, pr: 307, head_sha: SHA_2, phase: 'deploy', stage: 'deploy', actor_type: 'bot', run_id: 402, run_attempt: 1, outcome: 'failed', detail: { deployed_sha: SHA_2, job: 'verify-issues' } }),
    ],
  });
  assert.equal(deployOkVerifyFailed.data_quality.deployments_total, 0);
  assert.equal(deployOkVerifyFailed.data_quality.failed_deployments, 1);
  assert.equal(deployOkVerifyFailed.end_to_end_latency.merge_to_deploy_accepted_ms.count, 0);
  assert.equal(deployOkVerifyFailed.end_to_end_latency.merge_to_deploy_accepted_ms.missing_count, 1);

  // 4) 仅 deploy 执行 ok（或旧 deploy Job 的 deploy_accepted），无 verify-issues 验收 → 不得计作生产验收成功
  const deployOnly = aggregateMetrics({
    events: [
      mergeEv,
      buildEvent({ ts_utc: '2026-12-23T01:20:00Z', event: 'deploy_accepted', issue: 304, pr: 307, head_sha: SHA_2, phase: 'deploy', stage: 'deploy', actor_type: 'human', run_id: 403, run_attempt: 1, outcome: 'ok', detail: { deployed_sha: SHA_2, job: 'deploy' } }),
    ],
  });
  assert.equal(deployOnly.data_quality.deployments_total, 0);
  assert.equal(deployOnly.data_quality.unverified_deployments, 1);
  assert.equal(deployOnly.end_to_end_latency.merge_to_deploy_accepted_ms.count, 0);
  assert.equal(deployOnly.end_to_end_latency.merge_to_deploy_accepted_ms.missing_count, 1);
});

function runWithGithubRunEnv(runId, runAttempt, fn) {
  const prevRunId = process.env.GITHUB_RUN_ID;
  const prevAttempt = process.env.GITHUB_RUN_ATTEMPT;
  process.env.GITHUB_RUN_ID = String(runId);
  process.env.GITHUB_RUN_ATTEMPT = String(runAttempt);
  try {
    return fn();
  } finally {
    if (prevRunId === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = prevRunId;
    if (prevAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
    else process.env.GITHUB_RUN_ATTEMPT = prevAttempt;
  }
}

test('P2 回归：deploy verify-issues 重跑按 (run_id, detail.job) 取最新尝试（先失败后成功、先成功后失败、同尝试失败否决）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-metrics-rerun-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mergePr292 = buildEvent({
    ts_utc: '2026-12-23T01:00:00Z',
    event: 'pr_merged',
    issue: 291, pr: 292, head_sha: SHA_1,
    phase: 'code', stage: 'auto_merge', actor_type: 'bot',
    run_id: 801, run_attempt: 1, outcome: 'merged',
    detail: { merge_mode: 'auto', merge_commit_sha: SHA_3, job: 'merge-approved' },
  });
  const mergePr294 = buildEvent({
    ts_utc: '2026-12-23T01:05:00Z',
    event: 'pr_merged',
    issue: 293, pr: 294, head_sha: SHA_2,
    phase: 'code', stage: 'auto_merge', actor_type: 'bot',
    run_id: 802, run_attempt: 1, outcome: 'merged',
    detail: { merge_mode: 'auto', merge_commit_sha: SHA_3, job: 'merge-approved' },
  });
  const closedEntries = [
    {
      issueNumber: 291,
      closed: true,
      pr: { number: 292, head: { sha: SHA_1 }, merge_commit_sha: SHA_3 },
      includedPrs: [{ number: 292, head: { sha: SHA_1 }, merge_commit_sha: SHA_3 }],
    },
    {
      issueNumber: 293,
      closed: true,
      pr: { number: 294, head: { sha: SHA_2 }, merge_commit_sha: SHA_3 },
      includedPrs: [{ number: 294, head: { sha: SHA_2 }, merge_commit_sha: SHA_3 }],
    },
  ];

  // 1) attempt 1 核验失败（无 PR，head_sha=部署 SHA）→ attempt 2 核验成功关单多 PR（含 PR，head_sha=PR HEAD），且保留未重跑 deploy job
  const fileFailThenOk = join(dir, 'fail-then-ok.jsonl');
  runWithGithubRunEnv(910, 1, () => {
    emitDeployVerifyEvents({
      eventsFile: fileFailThenOk,
      deployedSha: SHA_3,
      version: '1.80.0',
      health: { http: { ok: false, status: 503 }, worker: { ok: true } },
      failed: true,
      issueNumbers: [291, 293],
    });
  });
  runWithGithubRunEnv(910, 2, () => {
    emitDeployVerifyEvents({
      eventsFile: fileFailThenOk,
      deployedSha: SHA_3,
      version: '1.80.0',
      health: { http: { ok: true, status: 200 }, worker: { ok: true } },
      closedEntries,
      failed: false,
      issueNumbers: [291, 293],
    });
  });
  const deploy910 = buildEvent({
    ts_utc: '2026-12-23T01:20:00Z',
    event: 'stage_completed',
    head_sha: SHA_3, phase: 'deploy', stage: 'deploy', actor_type: 'human',
    run_id: 910, run_attempt: 1, duration_ms: 120000, outcome: 'ok',
    detail: { deployed_sha: SHA_3, job: 'deploy' },
  });
  const resFailThenOk = aggregateMetrics({
    events: [mergePr292, mergePr294, deploy910, ...loadEventsFromPaths({ files: [fileFailThenOk] }).events],
  });
  assert.equal(resFailThenOk.data_quality.superseded_rerun_events, 1);
  assert.deepEqual(resFailThenOk.data_quality.rerun_run_ids, [910]);
  assert.equal(resFailThenOk.timing_breakdown.execution_ms.by_stage.deploy.count, 1);
  assert.equal(resFailThenOk.data_quality.deployments_total, 1);
  assert.equal(resFailThenOk.data_quality.failed_deployments, 0);
  assert.equal(resFailThenOk.data_quality.multi_pr_deployments, 1);
  assert.equal(resFailThenOk.end_to_end_latency.merge_to_deploy_accepted_ms.count, 2);
  assert.equal(resFailThenOk.end_to_end_latency.merge_to_deploy_accepted_ms.missing_count, 0);
  assert.equal(resFailThenOk.end_to_end_latency.merge_to_issue_closed_ms.count, 2);

  // 2) attempt 1 成功关单多 PR → attempt 2 失败：旧成功与旧关单事件全部被取代
  const fileOkThenFail = join(dir, 'ok-then-fail.jsonl');
  runWithGithubRunEnv(911, 1, () => {
    emitDeployVerifyEvents({
      eventsFile: fileOkThenFail,
      deployedSha: SHA_3,
      version: '1.80.0',
      health: { http: { ok: true, status: 200 }, worker: { ok: true } },
      closedEntries,
      failed: false,
      issueNumbers: [291, 293],
    });
  });
  runWithGithubRunEnv(911, 2, () => {
    emitDeployVerifyEvents({
      eventsFile: fileOkThenFail,
      deployedSha: SHA_3,
      version: '1.80.0',
      health: { http: { ok: false, status: 500 }, worker: { ok: true } },
      failed: true,
      issueNumbers: [291, 293],
    });
  });
  const deploy911 = buildEvent({
    ts_utc: '2026-12-23T01:20:00Z',
    event: 'stage_completed',
    head_sha: SHA_3, phase: 'deploy', stage: 'deploy', actor_type: 'human',
    run_id: 911, run_attempt: 1, duration_ms: 90000, outcome: 'ok',
    detail: { deployed_sha: SHA_3, job: 'deploy' },
  });
  const resOkThenFail = aggregateMetrics({
    events: [mergePr292, mergePr294, deploy911, ...loadEventsFromPaths({ files: [fileOkThenFail] }).events],
  });
  assert.equal(resOkThenFail.data_quality.superseded_rerun_events, 4);
  assert.deepEqual(resOkThenFail.data_quality.rerun_run_ids, [911]);
  assert.equal(resOkThenFail.data_quality.deployments_total, 0);
  assert.equal(resOkThenFail.data_quality.failed_deployments, 1);
  assert.equal(resOkThenFail.end_to_end_latency.merge_to_deploy_accepted_ms.count, 0);
  assert.equal(resOkThenFail.end_to_end_latency.merge_to_deploy_accepted_ms.missing_count, 2);
  assert.equal(resOkThenFail.end_to_end_latency.merge_to_issue_closed_ms.count, 0);

  // 3) 同一尝试内混合 ok 与 failed：失败仍阻止误判验收成功
  const resSameAttemptMixed = aggregateMetrics({
    events: [
      mergePr292,
      mergePr294,
      buildEvent({
        ts_utc: '2026-12-23T01:20:00Z', event: 'stage_completed',
        head_sha: SHA_3, phase: 'deploy', stage: 'deploy', actor_type: 'human',
        run_id: 912, run_attempt: 1, duration_ms: 60000, outcome: 'ok',
        detail: { deployed_sha: SHA_3, job: 'deploy' },
      }),
      buildEvent({
        ts_utc: '2026-12-23T01:25:00Z', event: 'deploy_accepted',
        issue: 291, pr: 292, head_sha: SHA_1, phase: 'deploy', stage: 'deploy', actor_type: 'bot',
        run_id: 912, run_attempt: 1, outcome: 'ok',
        detail: { deployed_sha: SHA_3, associated_prs: [292, 294], associated_issues: [291, 293], job: 'verify-issues' },
      }),
      buildEvent({
        ts_utc: '2026-12-23T01:26:00Z', event: 'deploy_accepted',
        issue: 293, pr: 294, head_sha: SHA_2, phase: 'deploy', stage: 'deploy', actor_type: 'bot',
        run_id: 912, run_attempt: 1, outcome: 'failed',
        detail: { deployed_sha: SHA_3, associated_prs: [292, 294], associated_issues: [291, 293], job: 'verify-issues' },
      }),
    ],
  });
  assert.equal(resSameAttemptMixed.data_quality.superseded_rerun_events, 0);
  assert.equal(resSameAttemptMixed.data_quality.deployments_total, 0);
  assert.equal(resSameAttemptMixed.data_quality.failed_deployments, 1);
  assert.equal(resSameAttemptMixed.end_to_end_latency.merge_to_deploy_accepted_ms.count, 0);
  assert.equal(resSameAttemptMixed.end_to_end_latency.merge_to_deploy_accepted_ms.missing_count, 2);

  // 4) 非部署 Job 跨事件名重跑：archive attempt 1 review_paused → attempt 2 review_archived，保留 build attempt 1
  const resArchiveRerun = aggregateMetrics({
    events: [
      buildEvent({
        ts_utc: '2026-12-23T02:00:00Z', event: 'stage_completed',
        issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'build', actor_type: 'bot', builder: 'opencode',
        run_id: 920, run_attempt: 1, duration_ms: 45000, outcome: 'ok',
        detail: { job: 'build' },
      }),
      buildEvent({
        ts_utc: '2026-12-23T02:10:00Z', event: 'review_paused',
        issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'archive', actor_type: 'bot',
        run_id: 920, run_attempt: 1, outcome: 'partial_receipt',
        detail: { job: 'archive', pause_reason: 'partial_receipt' },
      }),
      buildEvent({
        ts_utc: '2026-12-23T02:20:00Z', event: 'review_archived',
        issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'archive', actor_type: 'bot', reviewer: null,
        run_id: 920, run_attempt: 2, outcome: 'approved',
        detail: { job: 'archive' },
      }),
      buildEvent({
        ts_utc: '2026-12-23T02:30:00Z', event: 'pr_merged',
        issue: 304, pr: 307, head_sha: SHA_1, phase: 'code', stage: 'auto_merge', actor_type: 'bot',
        run_id: 921, run_attempt: 1, outcome: 'merged',
        detail: { merge_mode: 'auto', merge_commit_sha: SHA_2, job: 'merge-approved' },
      }),
    ],
  });
  assert.equal(resArchiveRerun.data_quality.superseded_rerun_events, 1);
  assert.deepEqual(resArchiveRerun.data_quality.rerun_run_ids, [920]);
  assert.equal(resArchiveRerun.timing_breakdown.execution_ms.by_stage.build.count, 1);
  assert.equal(resArchiveRerun.timing_breakdown.pause_wait_ms.count, 0);
  assert.equal(resArchiveRerun.timing_breakdown.pause_wait_ms.missing_count, 0);
  assert.equal(resArchiveRerun.end_to_end_latency.final_dual_approve_to_merge_ms.count, 1);
  assert.equal(resArchiveRerun.end_to_end_latency.final_dual_approve_to_merge_ms.median_ms, 10 * 60_000);
});
