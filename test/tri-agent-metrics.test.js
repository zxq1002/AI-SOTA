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
